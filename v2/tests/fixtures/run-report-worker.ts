import app, { AgentDO as RuntimeAgentDO, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
import type { RunReport } from "../../worker/src/pi/run-report-outbox.ts";
import { ApiError, type Env } from "../../worker/src/types.ts";

type Page = Awaited<ReturnType<RuntimeTenantDO["listAgents"]>>;
type UnpagedEntries = Array<Omit<Page["agents"][number], "failedRuns24h">>;
type Options = Parameters<RuntimeTenantDO["listAgents"]>[0];
type Mode = "healthy" | "old" | "failure" | "replace-on-ack" | "view-error" | "lost-release-ack";

export class TenantDO extends RuntimeTenantDO {
  private readonly stats = { reportRunStatesTerminal: 0, releaseSlotWithReport: 0 };
  setReportMode(mode: Mode) { return this.ctx.storage.put("report-mode", mode); }
  reportStats() { return { ...this.stats }; }

  override async releaseSlot(runId: string, reportOpts?: Parameters<RuntimeTenantDO["releaseSlot"]>[1]) {
    const mode = await this.ctx.storage.get<Mode>("report-mode");
    if (mode === "old") {
      await super.releaseSlot(runId);
      return undefined as never;
    }
    if (mode === "failure") {
      // Simulate RPC outage preventing combined report delivery so outbox fallback exercises retry/backoff.
      return super.releaseSlot(runId);
    }
    if (reportOpts) this.stats.releaseSlotWithReport += 1;
    if (mode === "lost-release-ack") {
      await super.releaseSlot(runId, reportOpts);
      return undefined as never;
    }
    return super.releaseSlot(runId, reportOpts);
  }

  override async reportRunStates(agentId: string, reports: RunReport[]) {
    const mode = await this.ctx.storage.get<Mode>("report-mode");
    if (mode === "old") throw new TypeError('The RPC receiver does not implement the method "reportRunStates".');
    if (mode === "failure") throw new ApiError(503, "report_unavailable", "Fixture outage");
    for (const r of reports) {
      if (r && typeof r === "object" && (r.status === "completed" || r.status === "failed" || r.status === "cancelled")) {
        this.stats.reportRunStatesTerminal += 1;
      }
    }
    await super.reportRunStates(agentId, reports);
    if (mode === "replace-on-ack") {
      // A newer event commits before this RPC's acknowledgement returns to the AgentDO.
      await this.setReportMode("failure");
      const agent = this.env.AGENT_DO.getByName(agentId) as unknown as AgentDO;
      await agent.finishFixtureRun(reports[0]!.runId);
    }
  }

  override async listAgentsView() {
    const mode = await this.ctx.storage.get<Mode>("report-mode");
    if (mode === "old") throw new TypeError('The RPC receiver does not implement the method "listAgentsView".');
    if (mode === "view-error") throw new ApiError(503, "view_unavailable", "Fixture outage");
    return super.listAgentsView();
  }

  override listAgents(): Promise<UnpagedEntries>;
  override listAgents(options: Options): Promise<Page>;
  override async listAgents(options?: Options): Promise<Page | UnpagedEntries> {
    const result = options ? await super.listAgents(options) : await super.listAgents();
    if (await this.ctx.storage.get("report-mode") === "old") {
      for (const entry of Array.isArray(result) ? result : result.agents) {
        Reflect.deleteProperty(entry, "effectiveModel");
        Reflect.deleteProperty(entry, "keyScope");
        Reflect.deleteProperty(entry, "latestRun");
        Reflect.deleteProperty(entry, "needsInput");
        Reflect.deleteProperty(entry, "failedRuns24h");
      }
      if (!Array.isArray(result)) Reflect.deleteProperty(result, "failures24h");
    }
    return result;
  }

  // Seed old directory rows to exercise the default page limit and the tenant-wide aggregate.
  seedOlderAgents() {
    const sql = this.ctx.storage.sql;
    sql.exec(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < 201)
      INSERT INTO agents_index(id, agent_key, token_hash, sealed_token, model, created_at, updated_at)
      SELECT 'seed-'||n, 'key-'||n, 'hash-'||n, '', 'mock/default', 0, CASE WHEN n = 1 THEN 0 ELSE ? END FROM ids`, Date.now());
  }
  seedExpiredFailures(at: number) {
    this.ctx.storage.sql.exec(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < 505)
      INSERT INTO agent_run_failures SELECT 'expired-'||n, 'seed-1', ?, NULL FROM ids`, at);
  }
  // `n` agents whose latest runs cycle through the statuses, a live lease on one failed agent, and channel agents.
  seedStatusAgents(n: number) {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n < ?1)
      INSERT INTO agents_index(id, agent_key, token_hash, sealed_token, model, created_at, updated_at, last_run_id, last_run_status, last_run_at)
      SELECT 'bulk-'||n, 'bulk-'||n, 'bulk-hash-'||n, '', 'mock/default', 0, ?2, 'run-'||n,
        CASE n % 10 WHEN 0 THEN 'input_required' WHEN 1 THEN 'failed' WHEN 2 THEN 'cancelled' WHEN 3 THEN 'running' ELSE 'completed' END, ?2
      FROM ids`, n, now);
    sql.exec("INSERT INTO active_leases (run_id, agent_id, acquired_at, expires_at) VALUES ('lease-1', 'bulk-1', ?1, ?2)", now, now + 60_000);
    sql.exec("INSERT INTO active_leases (run_id, agent_id, acquired_at, expires_at) VALUES ('lease-11', 'bulk-11', ?1, ?2)", now - 120_000, now - 60_000);
    for (const [key, status] of [
      ["ch_ch_x_console-test_0123456789", "input_required"], ["ch_ch_x_console-test", "failed"],
      ["ch_ch_x_C0FFEE_0123456789", "input_required"], ["ch_ch_x_console-test_ABCDEF0123", "failed"],
    ]) {
      sql.exec(`INSERT INTO agents_index(id, agent_key, token_hash, sealed_token, model, created_at, updated_at, last_run_id, last_run_status, last_run_at)
        VALUES (?1, ?1, ?1, '', 'mock/default', 0, ?2, 'run-'||?1, ?3, ?2)`, key, now, status);
    }
  }
  // listAgentsView with each statement's rows read, as Cloudflare bills them.
  async meteredView() {
    const sql = this.ctx.storage.sql;
    const exec = sql.exec.bind(sql);
    const cursors: Array<{ sql: string; cursor: { rowsRead: number } }> = [];
    sql.exec = <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) => {
      const cursor = exec<T>(query, ...bindings);
      cursors.push({ sql: query.replace(/\s+/g, " ").trim(), cursor });
      return cursor;
    };
    try {
      const view = await this.listAgentsView();
      return { view, reads: cursors.map(({ sql, cursor }) => ({ sql, rowsRead: cursor.rowsRead })) };
    } finally {
      sql.exec = exec;
    }
  }
  expiredCount() {
    return this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM agent_run_failures WHERE run_id LIKE 'expired-%'").one().n;
  }
}

export class AgentDO extends RuntimeAgentDO {
  reports() {
    return this.ctx.storage.sql.exec<{
      run_id: string; status: string; seq: number; attempts: number; next_attempt_at: number; created_at: number;
    }>("SELECT run_id, status, seq, attempts, next_attempt_at, created_at FROM run_reports ORDER BY seq").toArray();
  }
  async periodic(attempts?: number, expired = false) {
    if (attempts !== undefined) {
      this.ctx.storage.sql.exec("UPDATE run_reports SET next_attempt_at = 0, attempts = ?", attempts);
    }
    if (expired) this.ctx.storage.sql.exec("UPDATE run_reports SET created_at = 0");
    await (this as unknown as { runPeriodicTasks(): Promise<void> }).runPeriodicTasks();
  }

  startFixtureRun(id: string) {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("INSERT INTO runs (id, status, prompt, started_at) VALUES (?, 'running', '', ?)", id, Date.now());
      this.recordFixtureEvent(id, "run_started");
    });
  }
  finishFixtureRun(id: string) {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("UPDATE runs SET status = 'completed', ended_at = ? WHERE id = ?", Date.now(), id);
      this.recordFixtureEvent(id, "run_completed");
    });
  }
  private recordFixtureEvent(id: string, type: string) {
    (this as unknown as { recordAndBroadcastEvent(id: string, type: string, data: object): void })
      .recordAndBroadcastEvent(id, type, { runId: id });
  }
}

// A pre-report AgentDO still runs, bills, and acquires and releases slots normally.
export class OldAgentDO extends AgentDO {
  protected override queueRunReport() {}
  protected override async flushRunReports() {}
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const match = /^\/_reports\/(tenant|agent)\/([^/]+)\/([a-z-]+)$/.exec(new URL(request.url).pathname);
    if (!match) return app.fetch(request, env, ctx);
    const [, kind, id, action] = match;
    const body = request.method === "POST" ? await request.json<{
      mode: Mode; agentId: string; runId: string; reports: RunReport[]; attempts?: number; expired?: boolean; count?: number;
    }>() : undefined;
    if (kind === "tenant") {
      const t = env.TENANT_DO.getByName(id!) as unknown as TenantDO;
      switch (action) {
        case "mode": await t.setReportMode(body!.mode); break;
        case "report": await t.reportRunStates(body!.agentId, body!.reports); break;
        case "list": return Response.json(await t.listAgents());
        case "seed-agents": await t.seedOlderAgents(); break;
        case "seed-status-agents": await t.seedStatusAgents(body!.count!); break;
        case "metered-view": return Response.json(await t.meteredView());
        case "seed-expired": await t.seedExpiredFailures(Date.now() - 3 * 86_400_000); break;
        case "expired": return Response.json(await t.expiredCount());
        case "delete": await t.deleteAgentIndex(body!.agentId); break;
        case "acquire": await t.acquireSlot(body!.runId, body!.agentId); break;
        case "release": await t.releaseSlot(body!.runId); break;
        case "stats": return Response.json(await t.reportStats());
        default: return new Response(null, { status: 404 });
      }
    } else {
      const agent = env.AGENT_DO.getByName(id!) as unknown as AgentDO;
      switch (action) {
        case "rows": return Response.json(await agent.reports());
        case "periodic": await agent.periodic(body?.attempts, body?.expired); break;
        case "start": await agent.startFixtureRun(body!.runId); break;
        default: return new Response(null, { status: 404 });
      }
    }
    return new Response(null, { status: 204 });
  },
};
