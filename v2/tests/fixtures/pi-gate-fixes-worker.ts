import base, { AgentDO as BaseAgentDO } from "./alarm-jobs-worker.ts";
import type { Env } from "../../worker/src/types.ts";
export * from "./alarm-jobs-worker.ts";

// A clock the tests can move: pi reads `Date.now` through `api.now()`, and the alarm scheduler captures it at
// construction, so patching it before any object is built moves both.
let clockOffset = 0;
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + clockOffset;

export class AgentDO extends BaseAgentDO {
  advanceClock(ms: number): void { clockOffset += ms; }

  /**
   * Kill the isolate as an out-of-memory recovery would: pi:active due and armed (as when pi works), the
   * alarm shortly after, and no clean shutdown.
   */
  async crashWithActiveRow(): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO camelrun_alarm_jobs (id, fn, time, payload, interval_ms, errors) VALUES ('pi:active', 'pi_wake', ?, NULL, 60000, 0)
       ON CONFLICT(id) DO UPDATE SET time = excluded.time`,
      Date.now() - 1,
    );
    await this.ctx.storage.setAlarm(Date.now() + 200);
    await this.ctx.storage.sync();
    this.ctx.abort("test: recovery ran out of memory");
  }

  /** camelRun's own rows, never pi's tables. */
  gateState(runId: string) {
    const sql = this.ctx.storage.sql;
    return {
      inputs: sql.exec<{ id: string; status: string; expires_at: number }>(
        "SELECT id, status, expires_at FROM inputs WHERE run_id = ? ORDER BY rowid", runId,
      ).toArray(),
      run: sql.exec<{ status: string; error_json: string | null }>(
        "SELECT status, error_json FROM runs WHERE id = ?", runId,
      ).toArray()[0] ?? null,
      events: sql.exec<{ type: string }>(
        "SELECT type FROM events WHERE run_id = ? ORDER BY seq", runId,
      ).toArray().map((r) => r.type),
      kv: sql.exec<{ k: string; v: string }>("SELECT k, v FROM runtime_kv WHERE k LIKE 'pi_%'").toArray(),
    };
  }
}

export default {
  ...base,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const match = /^\/test-gate\/([^/]+)\/([A-Za-z]+)$/.exec(url.pathname);
    if (!match) return base.fetch(request, env, ctx);
    const stub = env.AGENT_DO.getByName(match[1]!) as unknown as AgentDO;
    const { args = [] } = (request.method === "POST" ? await request.json() : {}) as { args?: unknown[] };
    const result = await (stub as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[match[2]!]!(...args);
    return Response.json(result ?? null);
  },
};
