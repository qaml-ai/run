import base, { AgentDO as BaseAgentDO } from "./alarm-jobs-worker.ts";
import { deliverLateResults, settleAsyncDeliveries } from "../../worker/src/agent/async-tools.ts";
import { CamelRunUserEntry } from "../../worker/src/pi/migrate.ts";
import { ApiError, type Env, type StartRunHints, type StartRunInput } from "../../worker/src/types.ts";
export * from "./alarm-jobs-worker.ts";

type FailMode = "off" | "once" | "always";

/** The AgentDO with test hooks for async client tool calls (agent/async-tools.ts), driven over `/test-async`. */
export class AgentDO extends BaseAgentDO {
  private failDelivery: FailMode = "off";
  private periodicAtDelivery: number | null = null;
  private refusedScope: string | null = null;

  /** An async delivery for this key scope is refused for good (402), as an unfunded scope's would be. */
  testRefuseScope(scope: string | null): void {
    this.refusedScope = scope;
  }

  testAsyncRows() {
    return this.ctx.storage.sql.exec(`SELECT * FROM async_tool_calls ORDER BY rowid`).toArray();
  }

  testRuns() {
    return this.ctx.storage.sql
      .exec(`SELECT id, status, while_running, prompt, batched_into, idempotency_key, usage_json, text, actor, billing_model,
                    billing_key_scope, spend_limit_usd, session_budget_usd, settlement_enqueued_at, error_json
               FROM runs ORDER BY rowid`)
      .toArray();
  }

  /** An async delivery's `startRun` (a queued delivery) throws: once, every time, or not. */
  testFailDelivery(mode: FailMode): void {
    this.failDelivery = mode;
  }

  /** When `camelrun:periodic` was due at the moment the last async delivery called `startRun`. */
  testPeriodicAtDelivery(): number | null {
    return this.periodicAtDelivery;
  }

  override async startRun(body: StartRunInput, hints?: StartRunHints, sessionBudgetUsd?: number) {
    if (body.idempotencyKey?.startsWith("async:")) {
      this.periodicAtDelivery = this.testPeriodicAt();
      if (this.refusedScope !== null && body.keyScope === this.refusedScope) {
        throw new ApiError(402, "insufficient_credits", "test: this key scope cannot pay");
      }
      if (this.failDelivery !== "off") {
        if (this.failDelivery === "once") this.failDelivery = "off";
        throw new Error("test: delivery interrupted");
      }
    }
    return super.startRun(body, hints, sessionBudgetUsd);
  }

  override async startSessionRun(body: StartRunInput, hints: StartRunHints | undefined, sessionBudgetUsd: number) {
    if (body.idempotencyKey?.startsWith("async:") && this.failDelivery !== "off") {
      if (this.failDelivery === "once") this.failDelivery = "off";
      throw new Error("test: delivery interrupted");
    }
    return super.startSessionRun(body, hints, sessionBudgetUsd);
  }

  /** The maintenance sweep, at a clock `aheadMs` from now. */
  async testSweep(aheadMs: number): Promise<void> {
    await settleAsyncDeliveries(this as never, { sweep: true, now: Date.now() + aheadMs });
  }

  testPeriodicAt(): number | null {
    return (this as unknown as { alarmJobs: { get(id: string): { time: number } | undefined } }).alarmJobs.get("camelrun:periodic")?.time ?? null;
  }

  /** An early answer, as `respondEarlyToAsyncToolCall` stores it when it wins the race with `execute`. */
  testInsertEarly(callId: string, runId: string, toolName: string, text: string): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO async_tool_calls (call_id, run_id, tool_name, kind, status, closed_by, result_json, delivery_key, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'client', 'answered', 'client', ?4, 'early', ?5, ?5)`,
      callId, runId, toolName, JSON.stringify({ answer: { content: [{ type: "text", text }] } }), Date.now(),
    );
    (this as unknown as { mayHaveAsyncToolCalls: boolean }).mayHaveAsyncToolCalls = true;
  }

  /** Every claimed, undelivered batch back to unclaimed (as a refused delivery leaves it). */
  testReleaseAll(): void {
    this.ctx.storage.sql.exec(`UPDATE async_tool_calls SET delivery_key = NULL WHERE status = 'answered' AND delivery_key LIKE 'async:%'`);
  }

  /** `deliverLateResults` now, as an answer calls it. */
  async testDeliver(): Promise<string | null> {
    return (await deliverLateResults(this as never, { owner: { actor: null, keyScope: null } }))?.id ?? null;
  }

  /** `CamelRunUserEntry.data` of every input in pi's transcript, oldest first. */
  async testUserEntries() {
    const engine = (this as unknown as { ensurePiEngine(): { ensureStarted(): Promise<void>; getRootConversation(): Promise<{ entries(q: object, n: number, c: unknown, ctx: unknown): Promise<{ items: Array<{ kind: string; data: unknown }>; next?: unknown }> } | undefined> } }).ensurePiEngine();
    await engine.ensureStarted();
    const conv = await engine.getRootConversation();
    const out: unknown[] = [];
    let cursor: unknown;
    const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
    do {
      const page = await conv!.entries({ order: "ascending" }, 64, cursor, BACKGROUND_CONTEXT);
      for (const e of page.items) if (e.kind === CamelRunUserEntry.kind) out.push(e.data);
      cursor = page.next;
    } while (cursor);
    return out;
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
