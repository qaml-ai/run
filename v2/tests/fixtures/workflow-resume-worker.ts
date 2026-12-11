import app, { AgentDO as RuntimeAgentDO, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
export { CamelfsLineageDO, VoiceCallDO } from "../../worker/src/index.ts";
export { CodemodeSandbox } from "../../codemode-sandbox/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

export class TenantDO extends RuntimeTenantDO {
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

/**
 * AgentDO subclass for `tests/workflow-resume.test.ts` and `tests/workflow-park.test.ts`: exposes genuine DO isolate
 * eviction (`ctx.abort`), alarm triggering (`setAlarm(Date.now())`), SQL inspection, prelude/wait helpers, and backdating.
 */
export class AgentDO extends RuntimeAgentDO {
  async wakeForTest(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now());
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
    const wfExtra =
      hasTable("workflow_runs") && hasCol("workflow_runs", "attempt_epoch")
        ? `, park_count, attempt_epoch, active_elapsed_ms, prelude_hash`
        : "";
    return {
      workflows: hasTable("workflow_runs")
        ? rows(
            `SELECT id, scope, status, started_at, ended_at, resume_count, resumed_at,
                    CASE WHEN code IS NULL THEN 0 ELSE 1 END AS has_code, record_json, state_json${wfExtra}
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
        ? rows<{ scope: string; step_key: string; result_json: string }>(`SELECT scope, step_key, result_json FROM step_cache`)
        : [],
      runtimeKv: hasTable("runtime_kv")
        ? rows<{ k: string; v: string }>(`SELECT k, v FROM runtime_kv`)
        : [],
      jobs: hasTable("camelrun_alarm_jobs")
        ? rows<{ id: string }>(`SELECT id FROM camelrun_alarm_jobs`).map((r) => String(r.id))
        : [],
      alarm: await this.ctx.storage.getAlarm(),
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
