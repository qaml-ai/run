import base, { AgentDO as BaseAgentDO } from "./alarm-jobs-worker.ts";
import { sweepAsyncDeliveries } from "../../worker/src/agent/async-tools.ts";
import type { Env, StartRunHints, StartRunInput } from "../../worker/src/types.ts";
export * from "./alarm-jobs-worker.ts";

/** The AgentDO with test hooks for async client tool calls (agent/async-tools.ts), driven over `/test-async`. */
export class AgentDO extends BaseAgentDO {
  private failNextDelivery = false;

  /** Turns `asyncTools` on or off through initAgent, as the facades will. */
  async testSetAsync(value: unknown): Promise<unknown> {
    const self = this as unknown as { requireConfig(): { id: string; tenantId: string; key: string } };
    const cfg = self.requireConfig();
    const res = await this.initAgent({ id: cfg.id, tenantId: cfg.tenantId, key: cfg.key, asyncTools: value as { enabled: boolean } });
    return res.config.asyncTools ?? null;
  }

  testAsyncRows() {
    return this.ctx.storage.sql.exec(`SELECT * FROM async_tool_calls ORDER BY rowid`).toArray();
  }

  testRuns() {
    return this.ctx.storage.sql
      .exec(`SELECT id, status, while_running, prompt, batched_into, idempotency_key, usage_json, text FROM runs ORDER BY rowid`)
      .toArray();
  }

  /** The next async delivery's `startRun` throws, as an eviction between the claim and the run would leave it. */
  testFailNextDelivery(): void {
    this.failNextDelivery = true;
  }

  override async startRun(body: StartRunInput, hints?: StartRunHints, sessionBudgetUsd?: number) {
    if (this.failNextDelivery && body.idempotencyKey?.startsWith("async:")) {
      this.failNextDelivery = false;
      throw new Error("test: delivery interrupted");
    }
    return super.startRun(body, hints, sessionBudgetUsd);
  }

  /** The maintenance sweep, at a clock `aheadMs` from now. */
  async testSweep(aheadMs: number): Promise<void> {
    await sweepAsyncDeliveries(this as never, Date.now() + aheadMs);
  }

  testPeriodicAt(): number | null {
    return (this as unknown as { alarmJobs: { get(id: string): { time: number } | undefined } }).alarmJobs.get("camelrun:periodic")?.time ?? null;
  }
}

export default {
  ...base,
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const match = /^\/test-async\/([^/]+)\/([A-Za-z]+)$/.exec(url.pathname);
    if (!match) return base.fetch(request, env, ctx);
    const stub = env.AGENT_DO.getByName(match[1]!) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const { args = [] } = (request.method === "POST" ? await request.json() : {}) as { args?: unknown[] };
    try {
      return Response.json({ result: (await stub[match[2]!]!(...args)) ?? null });
    } catch (err) {
      const e = err as { status?: number; code?: string; message?: string };
      return Response.json({ error: { status: e.status ?? null, code: e.code ?? null, message: e.message ?? String(err) } });
    }
  },
};
