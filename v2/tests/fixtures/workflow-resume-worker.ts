import app, { AgentDO as RuntimeAgentDO } from "../../worker/src/index.ts";
export { TenantDO, VoiceCallDO } from "../../worker/src/index.ts";
export { CodemodeSandbox } from "../../codemode-sandbox/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

/**
 * AgentDO subclass for `tests/workflow-resume.test.ts`: exposes genuine DO isolate eviction
 * (`ctx.abort`), alarm triggering (`setAlarm(Date.now())`), SQL inspection, and time backdating.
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
    const rows = <T extends Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]) =>
      sql.exec<T>(query, ...args).toArray();
    return {
      workflows: hasTable("workflow_runs")
        ? rows(
            `SELECT id, scope, status, started_at, ended_at, resume_count, resumed_at,
                    CASE WHEN code IS NULL THEN 0 ELSE 1 END AS has_code, record_json
               FROM workflow_runs ORDER BY started_at ASC`,
          )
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
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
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
      default:
        return new Response(null, { status: 404 });
    }
  },
};
