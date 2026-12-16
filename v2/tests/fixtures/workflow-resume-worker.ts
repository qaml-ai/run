import app, { AgentDO as RuntimeAgentDO, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
export { CamelfsLineageDO, VoiceCallDO } from "../../worker/src/index.ts";
export { CodemodeSandbox } from "../../codemode-sandbox/src/index.ts";
import type { Env } from "../../worker/src/types.ts";
import type { Agent } from "../../worker/src/agent/context.ts";

export class TenantDO extends RuntimeTenantDO {
  private failInspection = false;

  failNextInspection() {
    this.failInspection = true;
  }

  override async inspectApiKeyById(keyId: string) {
    if (this.failInspection) {
      this.failInspection = false;
      throw new Error("Temporary inspection failure");
    }
    return super.inspectApiKeyById(keyId);
  }

  setKeyScopesForTest(keyId: string, scopes: string[]): { keyId: string; scopes: string[] } {
    const res = this.ctx.storage.sql.exec(
      `UPDATE api_keys SET scopes_json = ?1 WHERE id = ?2`,
      JSON.stringify(scopes),
      keyId,
    );
    if (res.rowsWritten === 0) throw new Error(`API key ${keyId} not found`);
    return { keyId, scopes };
  }

  rotateAgentTokenForTest(agentId: string): { agentId: string } {
    const res = this.ctx.storage.sql.exec(
      `UPDATE agents_index SET token_hash = 'rotated_' || ?1 WHERE id = ?1`,
      agentId,
    );
    if (res.rowsWritten === 0) throw new Error(`Agent ${agentId} not found`);
    return { agentId };
  }
}

type DataPoint = NonNullable<Parameters<AnalyticsEngineDataset["writeDataPoint"]>[0]>;
const capturedAnalyticsPoints: DataPoint[] = [];
const bootCounts = new Map<string, number>();

/**
 * AgentDO subclass for `tests/workflow-resume.test.ts`, `tests/workflow-park.test.ts`, and
 * `tests/workflow-start.test.ts`: exposes genuine DO isolate eviction (`ctx.abort`), alarm
 * triggering (`setAlarm(Date.now())`), SQL inspection, analytics capture, and start metadata helpers.
 */
export class AgentDO extends RuntimeAgentDO {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, {
      ...env,
      ANALYTICS: {
        writeDataPoint(point) {
          env.ANALYTICS?.writeDataPoint?.(point);
          if (point) capturedAnalyticsPoints.push(point);
        },
      },
    });
    const doKey = ctx.id.toString();
    bootCounts.set(doKey, (bootCounts.get(doKey) ?? 0) + 1);
  }

  getAnalyticsPointsForTest(): DataPoint[] {
    return [...capturedAnalyticsPoints];
  }

  clearAnalyticsPointsForTest(): void {
    capturedAnalyticsPoints.length = 0;
  }
  async wakeForTest(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now());
  }

  async backdateSchedules(): Promise<void> {
    const agent = this as unknown as Agent;
    agent.ensureSql();
    this.ctx.storage.sql.exec("UPDATE schedules SET next_due_at = 1 WHERE enabled = 1");
    await agent.scheduleNextAlarm();
  }

  resetForTest(): void {
    this.ctx.abort("test workflow isolate eviction");
  }

  async peekWorkflows() {
    const sql = this.ctx.storage.sql;
    const hasTable = (name: string) =>
      sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1`, name).toArray().length > 0;
    const hasCol = (table: string, col: string) =>
      sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().some((c) => c.name === col);
    const rows = <T extends Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]) =>
      sql.exec<T>(query, ...args).toArray();
    const hasParkCols = hasTable("workflow_runs") && hasCol("workflow_runs", "attempt_epoch");
    const wfExtra = [
      hasParkCols ? `park_count, attempt_epoch, active_elapsed_ms, prelude_hash` : "",
      `started_at_virtual, seed, sandbox_fingerprint`,
    ]
      .filter(Boolean)
      .join(", ");
    const wfExtraSql = wfExtra ? `, ${wfExtra}` : "";
    return {
      workflows: hasTable("workflow_runs")
        ? rows(
            `SELECT id, scope, status, started_at, ended_at, resume_count, resumed_at, code_hash,
                    CASE WHEN code IS NULL THEN 0 ELSE 1 END AS has_code, record_json, state_json${wfExtraSql}
               FROM workflow_runs ORDER BY started_at ASC`,
          )
        : [],
      waits: hasTable("workflow_waits")
        ? rows(`SELECT * FROM workflow_waits ORDER BY created_at ASC, rowid ASC`)
        : [],
      runs: hasTable("runs")
        ? rows(`SELECT id, idempotency_key, status, prompt, started_at, ended_at FROM runs ORDER BY started_at ASC`)
        : [],
      children: hasTable("children")
        ? rows(`SELECT id, child_agent_id, child_agent_key, status FROM children`)
        : [],
      delegateSlots: hasTable("delegate_slots")
        ? rows(`SELECT slot_id, task_id, state FROM delegate_slots`)
        : [],
      stepCacheCount: hasTable("step_cache")
        ? Number(sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM step_cache`).one().n)
        : 0,
      stepCache: hasTable("step_cache")
        ? rows(`SELECT scope, step_key, call_id, delivery_seq, delivered_at, result_json FROM step_cache ORDER BY delivery_seq ASC, rowid ASC`)
        : [],
      runtimeKv: hasTable("runtime_kv")
        ? rows<{ k: string; v: string }>(`SELECT k, v FROM runtime_kv`)
        : [],
      jobs: hasTable("camelrun_alarm_jobs")
        ? rows<{ id: string }>(`SELECT id FROM camelrun_alarm_jobs`).map((r) => String(r.id))
        : [],
      alarm: await this.ctx.storage.getAlarm(),
      bootCount: bootCounts.get(this.ctx.id.toString()) ?? 1,
      heldCallsCount: (this as unknown as { heldCalls?: Map<string, unknown> }).heldCalls?.size ?? 0,
      heldCallIds: [...((this as unknown as { heldCalls?: Map<string, unknown> }).heldCalls?.keys() ?? [])],
      liveChildWaiterIds: [...((this as unknown as { liveChildWaiters?: Map<string, unknown> }).liveChildWaiters?.keys() ?? [])],
    };
  }

  backdateWorkflow(workflowId: string, startedAt: number): void {
    const sql = this.ctx.storage.sql;
    const row = sql
      .exec<{ record_json: string }>(`SELECT record_json FROM workflow_runs WHERE id = ?1`, workflowId)
      .toArray()[0];
    if (!row) throw new Error(`workflow ${workflowId} not found`);
    const record = JSON.parse(row.record_json) as Record<string, unknown>;
    record.startedAt = startedAt;
    sql.exec(
      `UPDATE workflow_runs SET started_at = ?1, record_json = ?2 WHERE id = ?3`,
      startedAt,
      JSON.stringify(record),
      workflowId,
    );
  }

  setPreludeHash(workflowId: string, preludeHash: string): void {
    const res = this.ctx.storage.sql.exec(
      `UPDATE workflow_runs SET prelude_hash = ?1 WHERE id = ?2`,
      preludeHash,
      workflowId,
    );
    if (res.rowsWritten === 0) throw new Error(`workflow ${workflowId} not found`);
  }

  setSandboxFingerprint(workflowId: string, fingerprint: string | null): void {
    const res = this.ctx.storage.sql.exec(
      `UPDATE workflow_runs SET sandbox_fingerprint = ?1 WHERE id = ?2`,
      fingerprint,
      workflowId,
    );
    if (res.rowsWritten === 0) throw new Error(`workflow ${workflowId} not found`);
  }

  setCodeHash(workflowId: string, codeHash: string): void {
    const res = this.ctx.storage.sql.exec(
      `UPDATE workflow_runs SET code_hash = ?1 WHERE id = ?2`,
      codeHash,
      workflowId,
    );
    if (res.rowsWritten === 0) throw new Error(`workflow ${workflowId} not found`);
  }

  stripStartMeta(workflowId: string, opts?: { preludeHash?: string }): void {
    const sql = this.ctx.storage.sql;
    const wf = sql
      .exec<{ scope: string }>(`SELECT scope FROM workflow_runs WHERE id = ?1 LIMIT 1`, workflowId)
      .toArray()[0];
    if (!wf) throw new Error(`workflow ${workflowId} not found`);
    if (opts?.preludeHash !== undefined) {
      sql.exec(
        `UPDATE workflow_runs
            SET started_at_virtual = NULL,
                seed = NULL,
                sandbox_fingerprint = NULL,
                prelude_hash = ?2
          WHERE id = ?1`,
        workflowId,
        opts.preludeHash,
      );
    } else {
      sql.exec(
        `UPDATE workflow_runs
            SET started_at_virtual = NULL,
                seed = NULL,
                sandbox_fingerprint = NULL
          WHERE id = ?1`,
        workflowId,
      );
    }
    sql.exec(`UPDATE workflow_waits SET call_id = NULL WHERE workflow_id = ?1`, workflowId);
    sql.exec(`DELETE FROM step_cache WHERE scope = ?1 AND step_key LIKE '__ctrl:%'`, wf.scope);
    sql.exec(
      `UPDATE step_cache SET call_id = NULL, delivery_seq = NULL, delivered_at = NULL WHERE scope = ?1`,
      wf.scope,
    );
  }

  async setWaitExpiry(waitId: string, expiresAt: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    const res = sql.exec(`UPDATE workflow_waits SET expires_at = ?1 WHERE wait_id = ?2`, expiresAt, waitId);
    if (res.rowsWritten === 0) throw new Error(`wait ${waitId} not found`);
    const hasJobs =
      sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'camelrun_alarm_jobs' LIMIT 1`).toArray().length > 0;
    if (hasJobs) {
      sql.exec(
        `UPDATE camelrun_alarm_jobs SET time = ?1 WHERE id = 'camelrun:workflow_wait_expiry'`,
        expiresAt,
      );
    }
    await this.ctx.storage.setAlarm(Math.max(Date.now(), expiresAt));
  }

  seedLegacyRunningWorkflow(workflowId: string, scope: string): void {
    const sql = this.ctx.storage.sql;
    const startedAt = Date.now() - 5_000;
    const record = {
      workflowId,
      scope,
      status: "running",
      result: null,
      output: null,
      logs: [],
      stepsExecuted: 0,
      cachedSteps: 0,
      error: null,
      startedAt,
      endedAt: null,
    };
    sql.exec(
      `INSERT INTO workflow_runs (id, scope, status, record_json, started_at, ended_at, code, resume_count, resumed_at)
         VALUES (?1, ?2, 'running', ?3, ?4, NULL, NULL, 0, NULL)`,
      workflowId,
      scope,
      JSON.stringify(record),
      startedAt,
    );
  }

  forceWorkflowRunning(workflowId: string): void {
    const res = this.ctx.storage.sql.exec(
      `UPDATE workflow_runs SET status = 'running' WHERE id = ?1`,
      workflowId,
    );
    if (res.rowsWritten === 0) throw new Error(`workflow ${workflowId} not found`);
  }

  corruptWorkflowStateJson(workflowId: string, stateJson: string): void {
    const res = this.ctx.storage.sql.exec(
      `UPDATE workflow_runs SET state_json = ?1 WHERE id = ?2`,
      stateJson,
      workflowId,
    );
    if (res.rowsWritten === 0) throw new Error(`workflow ${workflowId} not found`);
  }

  seedOpenAsyncToolCall(callId: string): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS async_tool_calls (
        call_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'client',
        status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'delivered')),
        closed_by TEXT CHECK (closed_by IN ('client', 'interrupt', 'tool_removed')),
        result_json TEXT,
        delivery_key TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO async_tool_calls (call_id, run_id, tool_name, kind, status, closed_by, result_json, delivery_key, created_at, updated_at)
       VALUES (?1, 'run_legacy', 'legacy_client_tool', 'client', 'open', NULL, NULL, NULL, ?2, ?2)`,
      callId,
      now,
    );
  }

  peekAsyncToolCalls() {
    return this.ctx.storage.sql
      .exec<{ call_id: string; status: string; closed_by: string | null; result_json: string | null }>(
        `SELECT call_id, status, closed_by, result_json FROM async_tool_calls`,
      )
      .toArray();
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/test-oauth-code" && request.method === "POST") {
      const record = (await request.json()) as { codeHash: string };
      await env.MEDIA_BUCKET!.put(`oauth/codes/${record.codeHash}.json`, JSON.stringify(record), {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
      });
      return new Response(null, { status: 204 });
    }
    const tenantMatch = /^\/test-wf-tenant\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (tenantMatch) {
      const stub = env.TENANT_DO.getByName(tenantMatch[1]!) as unknown as TenantDO;
      switch (tenantMatch[2]) {
        case "fail-next-inspection":
          await stub.failNextInspection();
          return new Response(null, { status: 204 });
        case "set-key-scopes": {
          const body = (await request.json()) as { keyId: string; scopes: string[] };
          return Response.json(await stub.setKeyScopesForTest(body.keyId, body.scopes));
        }
        case "rotate-agent-token": {
          const body = (await request.json()) as { agentId: string };
          return Response.json(await stub.rotateAgentTokenForTest(body.agentId));
        }
        default:
          return new Response(null, { status: 404 });
      }
    }
    const match = /^\/test-wf\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (!match) return app.fetch(request, env, ctx);
    const stub = env.AGENT_DO.getByName(match[1]!) as unknown as AgentDO;
    switch (match[2]) {
      case "peek":
        return Response.json(await stub.peekWorkflows());
      case "wake":
        await stub.wakeForTest();
        return new Response(null, { status: 204 });
      case "backdate-schedules":
        await stub.backdateSchedules();
        return new Response(null, { status: 204 });
      case "reset":
        try {
          await stub.resetForTest();
        } catch {
          return new Response(null, { status: 204 });
        }
        throw new Error("Fixture did not reset");
      case "backdate": {
        const body = (await request.json()) as { workflowId: string; startedAt: number };
        await stub.backdateWorkflow(body.workflowId, body.startedAt);
        return new Response(null, { status: 204 });
      }
      case "set-prelude-hash": {
        const body = (await request.json()) as { workflowId: string; preludeHash: string };
        await stub.setPreludeHash(body.workflowId, body.preludeHash);
        return new Response(null, { status: 204 });
      }
      case "set-sandbox-fingerprint": {
        const body = (await request.json()) as { workflowId: string; fingerprint: string | null };
        await stub.setSandboxFingerprint(body.workflowId, body.fingerprint);
        return new Response(null, { status: 204 });
      }
      case "set-code-hash": {
        const body = (await request.json()) as { workflowId: string; codeHash: string };
        await stub.setCodeHash(body.workflowId, body.codeHash);
        return new Response(null, { status: 204 });
      }
      case "strip-start-meta": {
        const body = (await request.json()) as { workflowId: string; preludeHash?: string };
        await stub.stripStartMeta(body.workflowId, body.preludeHash ? { preludeHash: body.preludeHash } : undefined);
        return new Response(null, { status: 204 });
      }
      case "analytics":
        return Response.json({ points: await stub.getAnalyticsPointsForTest() });
      case "analytics-clear":
        await stub.clearAnalyticsPointsForTest();
        return new Response(null, { status: 204 });
      case "set-wait-expiry": {
        const body = (await request.json()) as { waitId: string; expiresAt: number };
        await stub.setWaitExpiry(body.waitId, body.expiresAt);
        return new Response(null, { status: 204 });
      }
      case "seed-legacy": {
        const body = (await request.json()) as { workflowId: string; scope: string };
        await stub.seedLegacyRunningWorkflow(body.workflowId, body.scope);
        return new Response(null, { status: 204 });
      }
      case "begin-delete": {
        const body = (await request.json()) as { tenantId: string; agentId: string };
        const rec = await stub.beginDeletion({
          v: 1,
          tenantId: body.tenantId,
          agentId: body.agentId,
          instanceId: `del_${body.agentId}`,
          requestedAt: Date.now(),
        });
        return Response.json(rec);
      }
      case "force-running": {
        const body = (await request.json()) as { workflowId: string };
        await stub.forceWorkflowRunning(body.workflowId);
        return new Response(null, { status: 204 });
      }
      case "corrupt-state": {
        const body = (await request.json()) as { workflowId: string; stateJson: string };
        await stub.corruptWorkflowStateJson(body.workflowId, body.stateJson);
        return new Response(null, { status: 204 });
      }
      case "seed-async-tool-call": {
        const body = (await request.json()) as { callId: string };
        await stub.seedOpenAsyncToolCall(body.callId);
        return new Response(null, { status: 204 });
      }
      case "peek-async-tool-calls":
        return Response.json(await stub.peekAsyncToolCalls());
      default:
        return new Response(null, { status: 404 });
    }
  },
};
