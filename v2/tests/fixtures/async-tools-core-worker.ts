import base, { AgentDO as BaseAgentDO } from "./alarm-jobs-worker.ts";
import { settleAsyncDeliveries } from "../../worker/src/agent/async-tools.ts";
import { adoptInTx } from "../../worker/src/pi/engine-run-tracker.ts";
import { CamelRunUserEntry } from "../../worker/src/pi/migrate.ts";
import { emptyUsage, type Env, type StartRunHints, type StartRunInput } from "../../worker/src/types.ts";
export * from "./alarm-jobs-worker.ts";

type FailMode = "off" | "once" | "always";

/** The AgentDO with test hooks for async client tool calls (agent/async-tools.ts), driven over `/test-async`. */
export class AgentDO extends BaseAgentDO {
  private failDelivery: FailMode = "off";
  private failSteer: FailMode = "off";
  private periodicAtDelivery: number | null = null;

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

  /** An async delivery's steer throws before pi takes it: once, every time, or not. */
  testFailSteer(mode: FailMode): void {
    this.failSteer = mode;
    const engine = (this as unknown as { ensurePiEngine(): { steerActiveRun: (...a: unknown[]) => Promise<void>; __steer?: (...a: unknown[]) => Promise<void> } }).ensurePiEngine();
    engine.__steer ??= engine.steerActiveRun.bind(engine);
    engine.steerActiveRun = async (...a: unknown[]) => {
      if (this.failSteer !== "off" && a[3] !== undefined) {
        if (this.failSteer === "once") this.failSteer = "off";
        throw new Error("test: steer cut off");
      }
      return engine.__steer!(...a);
    };
  }

  /** When `camelrun:periodic` was due at the moment the last async delivery called `startRun`. */
  testPeriodicAtDelivery(): number | null {
    return this.periodicAtDelivery;
  }

  override async startRun(body: StartRunInput, hints?: StartRunHints, sessionBudgetUsd?: number) {
    if (body.idempotencyKey?.startsWith("async:")) {
      this.periodicAtDelivery = this.testPeriodicAt();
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

  /**
   * The takeover's SQL on its own (pi/engine-run-tracker.ts adoptInTx), against two rows made here: a settling run
   * with a model, key scope, session budget, spend limit and BYOK usage, and the steer row that takes over.
   */
  testAdoptInTx(steerStatus: string) {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec(
      `INSERT INTO runs (id, status, prompt, usage_json, started_at, billing_model, billing_key_scope, spend_limit_usd, session_budget_usd)
         VALUES ('run_settle', 'running', 'p', '{}', ?1, 'mock/strong', 'scope-x', 2, 7)`,
      now,
    );
    sql.exec(
      `INSERT INTO runs (id, idempotency_key, status, while_running, prompt, batched_into, usage_json, started_at, ended_at, settlement_enqueued_at)
         VALUES ('run_steer', 'async:dt', ?1, 'steer', 'r', 'run_settle', '{}', ?2, ?2, ?2)`,
      steerStatus, now,
    );
    const settling = {
      runId: "run_settle",
      adoptRunId: "run_steer",
      followOnUsage: { ...emptyUsage(), byok: true, costUsd: 0.25, outputTokens: 9 },
      nextRunEntryId: 42 as never,
      billingModel: "mock/strong",
      billingKeyScope: "scope-x",
      spendLimitUsd: 2,
      usage: { ...emptyUsage(), byok: true, costUsd: 0.5 },
      delegatedCostUsd: 0.25,
    };
    const adopted = this.ctx.storage.transactionSync(() => adoptInTx(sql, settling, now));
    const row = sql.exec(`SELECT * FROM runs WHERE id = 'run_steer'`).toArray()[0];
    sql.exec(`DELETE FROM runs WHERE id IN ('run_settle', 'run_steer')`);
    return { adopted, row };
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
