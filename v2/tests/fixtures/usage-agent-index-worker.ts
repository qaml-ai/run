import { TenantDO } from "../../worker/src/tenant-do.ts";
import type { Env } from "../../worker/src/types.ts";

const indexName = "idx_usage_agent_daily_agent_day";

interface MeteredCursor {
  sql: string;
  bindings: SqlStorageValue[];
  cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
}

export class UsageAgentIndexTestTenant extends TenantDO {
  private cursors?: MeteredCursor[];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    const exec = sql.exec.bind(sql);
    sql.exec = <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) => {
      const cursor = exec<T>(query, ...bindings);
      this.cursors?.push({ sql: query, bindings, cursor });
      return cursor;
    };
  }

  private async measure<T>(call: () => Promise<T>) {
    const cursors: MeteredCursor[] = [];
    this.cursors = cursors;
    let result: T;
    try {
      result = await call();
    } finally {
      this.cursors = undefined;
    }
    // Read the counters after the real method has consumed its cursors and before running EXPLAIN.
    const stats = cursors.map(({ sql, bindings, cursor }) => ({
      sql, bindings, rowsRead: cursor.rowsRead, rowsWritten: cursor.rowsWritten,
    }));
    const statements = stats.filter(({ sql }) => /\busage_agent_daily\b/i.test(sql)).map(statement => ({
      ...statement,
      plan: this.ctx.storage.sql.exec<{ detail: string }>(
        `EXPLAIN QUERY PLAN ${statement.sql}`, ...statement.bindings,
      ).toArray().map(({ detail }) => detail),
    }));
    return { result, statements, rowsRead: stats.reduce((total, statement) => total + statement.rowsRead, 0) };
  }

  async seed(agents: number, days: number) {
    const sql = this.ctx.storage.sql;
    sql.exec(`WITH RECURSIVE agents(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM agents WHERE id < ?1),
        days(age) AS (SELECT 0 UNION ALL SELECT age + 1 FROM days WHERE age + 1 < ?2),
        models(model, second) AS (VALUES ('fixture/primary', 0), ('fixture/secondary', 1))
      INSERT INTO usage_agent_daily (day, agent_id, model, runs_count, cost_usd)
      SELECT date(?3, '-' || age || ' days'), 'agt_' || id, model, 1, id * 0.25
      FROM agents CROSS JOIN days CROSS JOIN models WHERE second = 0 OR id % 2 = 0`,
      agents, days, new Date().toISOString().slice(0, 10),
    );
    sql.exec(`INSERT INTO usage_daily (day, model, runs_count, cost_usd)
      SELECT day, model, SUM(runs_count), SUM(cost_usd) FROM usage_agent_daily GROUP BY day, model`);
    return null;
  }

  async agentDays(agentId: string, days: number) {
    return this.measure(() => this.getAgentUsageDays(agentId, days));
  }

  async byAgent(days: number, limit: number) {
    return this.measure(() => this.getUsageByAgent(days, limit));
  }

  async settleTwice(agentId: string) {
    const charge = (sequence: number) => this.measure(() => this.settleUsage({
      refId: `${agentId}:${sequence}`, agentId, model: "fixture/settlement", costUsd: 0.5,
      inputTokens: 10, outputTokens: 20, vmMs: 0,
    }));
    const first = await charge(1);
    const second = await charge(2);
    return { first, second };
  }

  async dropIndex() {
    this.ctx.storage.sql.exec(`DROP INDEX ${indexName}`);
    return this.hasIndex();
  }

  private hasIndex() {
    return this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?", indexName)
      .toArray().length === 1;
  }

  async schemaWake() {
    const changes = () => this.ctx.storage.sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
    const before = changes();
    (this as unknown as { schemaReady: boolean }).schemaReady = false;
    const { statements } = await this.measure(() => this.getUsageDays(1));
    const build = statements.find(({ sql }) => sql.startsWith(`CREATE INDEX IF NOT EXISTS ${indexName} `));
    return {
      hasIndex: this.hasIndex(), rowsChanged: changes() - before,
      build: build ? { rowsRead: build.rowsRead, rowsWritten: build.rowsWritten } : null,
      tableRows: this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM usage_agent_daily").one().n,
    };
  }

  async pruneRetentionBoundary() {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    for (const age of [400, 401]) {
      const day = new Date(now - age * 86_400_000).toISOString().slice(0, 10);
      sql.exec("INSERT INTO usage_agent_daily (day, agent_id, model) VALUES (?, 'agt_old', ?)", day, `age-${age}`);
    }
    const read = () => sql.exec<{ model: string }>(`SELECT model FROM usage_agent_daily INDEXED BY ${indexName}
      WHERE agent_id = ? ORDER BY day`, "agt_old").toArray().map(({ model }) => model);
    const before = read();
    await this.getOpsSnapshot(30);
    const after = read();
    let integrity: string[] | undefined;
    try {
      integrity = sql.exec<{ quick_check: string }>("PRAGMA quick_check").toArray().map(row => row.quick_check);
    } catch (error) {
      if (!(error instanceof Error) || !/not authorized|SQLITE_AUTH/i.test(error.message)) throw error;
    }
    return { before, after, integrity };
  }
}

export default {
  async fetch(request: Request, env: { TEST_TENANT: DurableObjectNamespace<UsageAgentIndexTestTenant> }) {
    const mode = new URL(request.url).pathname;
    const tenant = env.TEST_TENANT.getByName("usage-index");
    const input = await request.json<{ agents: number; days: number; agentId: string; limit: number }>();
    switch (mode) {
      case "/init":
        return Response.json(await tenant.initTenant({
          tenantId: "usage-index", name: "Usage index test", initialCreditsUsd: 100,
          keyId: "fixture", keyPrefix: "fixture", keyHash: "hash",
        }));
      case "/seed": return Response.json(await tenant.seed(input.agents, input.days));
      case "/agent-days": return Response.json(await tenant.agentDays(input.agentId, input.days));
      case "/by-agent": return Response.json(await tenant.byAgent(input.days, input.limit));
      case "/settle": return Response.json(await tenant.settleTwice(input.agentId));
      case "/drop-index": return Response.json(await tenant.dropIndex());
      case "/schema-wake": return Response.json(await tenant.schemaWake());
      case "/prune": return Response.json(await tenant.pruneRetentionBoundary());
      default: return new Response(null, { status: 404 });
    }
  },
};
