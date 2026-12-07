import app, { AgentDO as RuntimeAgentDO } from "../../worker/src/index.ts";
export { TenantDO, VoiceCallDO } from "../../worker/src/index.ts";
export { CodemodeSandbox } from "../../codemode-sandbox/src/index.ts";
import type { Env } from "../../worker/src/types.ts";

/** AgentDO with the hooks the signal-wait tests need: evict the isolate, read the park state, call the RPC doors. */
export class AgentDO extends RuntimeAgentDO {
  async wakeForTest(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now());
  }

  resetForTest(): void {
    this.ctx.abort("test isolate eviction");
  }

  peek() {
    const sql = this.ctx.storage.sql;
    const rows = <T extends Record<string, SqlStorageValue>>(query: string) => sql.exec<T>(query).toArray();
    return {
      parked: rows("SELECT task_id, run_id, kind FROM parked_waits WHERE until_at > 0"),
      answered: rows("SELECT call_id FROM parked_waits WHERE until_at < 0").map((r) => String(r.call_id)),
      notifications: rows("SELECT run_id, parent_task_id, parent_agent_id, attempts FROM parent_notifications"),
      runs: rows("SELECT id, status, agent_seg_started_at FROM runs ORDER BY started_at"),
      jobs: rows("SELECT id FROM camelrun_alarm_jobs").map((r) => String(r.id)),
      jobTimes: Object.fromEntries(rows("SELECT id, time FROM camelrun_alarm_jobs").map((r) => [String(r.id), Number(r.time)])),
      alarm: null as number | null,
    };
  }

  async peekWithAlarm() {
    return { ...this.peek(), alarm: await this.ctx.storage.getAlarm() };
  }
}

export default {
  ...app,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const match = /^\/test-sw\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (!match) return app.fetch(request, env, ctx);
    const stub = env.AGENT_DO.getByName(match[1]!) as unknown as AgentDO;
    switch (match[2]) {
      case "peek":
        return Response.json(await stub.peekWithAlarm());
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
      case "deliver": // the parent's door for a child's settled run
        return Response.json(await stub.deliverChildRunSettled(await request.json()));
      case "start-delegated": { // the child's door
        const { body, parent } = (await request.json()) as { body: never; parent: never };
        try {
          return Response.json(await stub.startDelegatedRun(body, parent));
        } catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
        }
      }
      default:
        return new Response(null, { status: 404 });
    }
  },
};
