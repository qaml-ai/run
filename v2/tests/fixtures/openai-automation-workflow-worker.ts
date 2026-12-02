import app, { AgentDO as RuntimeAgentDO, OpenAIAutomationWorkflow as RuntimeAutomationWorkflow, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
import { registerAutomationInternalFetch } from "../../worker/src/compat/openai/automation-workflow.ts";
import { automationOccurrenceId, fireOpenAIAutomation } from "../../worker/src/compat/openai/routes.ts";
import { registerCompatTimer } from "../../worker/src/lib/compat-timers.ts";
import { durableTask, registerDurableWorkflow } from "../../worker/src/lib/durable-task.ts";
import { toApiErrorResponse, type Env, type StartRunInput } from "../../worker/src/types.ts";
import { EvictableDurableTaskDO, evictBeforeStep, evictionCount, stepAttempts } from "../helpers/evictable-durable-task-do.ts";

export { AgentDeletionWorkflow } from "../../worker/src/index.ts";

/** Every run start an agent saw (its idempotency key and spend limit), in this isolate. */
const runStarts: Array<{ idempotencyKey: string | null; spendLimitUsd: number | null }> = [];

export class AgentDO extends RuntimeAgentDO {
  override async startRun(...args: Parameters<RuntimeAgentDO["startRun"]>) {
    const body = args[0] as StartRunInput;
    runStarts.push({ idempotencyKey: body.idempotencyKey ?? null, spendLimitUsd: body.spendLimitUsd ?? null });
    return super.startRun(...args);
  }
}

/** Invocation records that fail as a permanent storage error would (the `queued` one only). */
let failInvocationRecords = false;

/** The durable_object engine's object, when the test selects that engine (DURABLE_TASK_ENGINE=durable_object). */
export class DurableTaskDO extends EvictableDurableTaskDO<Env> {}

/** TenantDO that can answer as code from before the facade's documents (deferred updates) would. */
export class TenantDO extends RuntimeTenantDO {
  private onOldCode = false;
  simulateOldCode(on: boolean): void {
    this.onOldCode = on;
  }
  override async compatGet(...args: Parameters<RuntimeTenantDO["compatGet"]>) {
    if (this.onOldCode) throw new Error('RPC receiver does not implement the method "compatGet".');
    return super.compatGet(...args);
  }
  failInvocationRecords(on: boolean): void {
    failInvocationRecords = on;
  }
  override async compatPut(...args: Parameters<RuntimeTenantDO["compatPut"]>) {
    const [namespace, , doc] = args;
    if (failInvocationRecords && namespace === "oai.automation_invocation" && doc.status === "queued") {
      throw new Error("synthetic permanent storage failure");
    }
    return super.compatPut(...args);
  }
  /** Fires one automation's facade timer now, as the alarm would at its time (a pending retry included). */
  async fireTimerNow(id: string): Promise<number | null> {
    this.ctx.storage.sql.exec(`UPDATE compat_timers SET retry_at = 0 WHERE namespace = 'oai.automation' AND id = ?1`, id);
    await (this as unknown as { fireCompatTimers(): Promise<number | null> }).fireCompatTimers();
    return this.compatTimerGet("oai.automation", id);
  }
}

/** The automation Workflow with one-second retries. */
export class OpenAIAutomationWorkflow extends RuntimeAutomationWorkflow {
  protected override readonly retries = {
    record: { retries: { limit: 8, delay: "1 second" as const, backoff: "constant" as const } },
    deliver: { retries: { limit: 4, delay: "1 second" as const, backoff: "constant" as const } },
  };
}
registerDurableWorkflow("openai_automation", OpenAIAutomationWorkflow as never);

/**
 * Session creations answered 503 before the real route sees them (`failSessions`), or after it created the session and
 * started its run (`loseSessions`: the response is lost), and every attempt counted.
 */
let failSessions = 0;
let loseSessions = 0;
let sessionAttempts = 0;
/** Timer fires whose Workflow start is not acknowledged: the handler starts it, then throws. */
let loseStarts = 0;

registerCompatTimer("oai.automation", async (env, _exec, tenantId, id, dueAt) => {
  const next = await fireOpenAIAutomation(env, tenantId, id, dueAt);
  if (loseStarts > 0) {
    loseStarts--;
    throw new Error("synthetic lost acknowledgement of the task start");
  }
  return next;
});

async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "POST" && url.pathname === "/openai/v1/agents/sessions" && request.headers.has("idempotency-key")) {
    sessionAttempts++;
    if (failSessions > 0) {
      failSessions--;
      return Response.json({ error: { message: "synthetic outage", code: "unavailable" } }, { status: 503 });
    }
    if (loseSessions > 0) {
      loseSessions--;
      const res = await app.fetch(request, env, ctx);
      await res.text();
      return Response.json({ error: { message: `synthetic lost response (was ${res.status})`, code: "unavailable" } }, { status: 503 });
    }
  }
  const fixture = /^\/_fixture\/([a-z-]+)$/.exec(url.pathname);
  if (!fixture) return app.fetch(request, env, ctx);
  try {
    const q = url.searchParams;
    const tenantId = q.get("tenant") ?? "";
    switch (fixture[1]) {
      case "fail-sessions": failSessions = Number(q.get("count") ?? "1"); return Response.json({ ok: true });
      case "session-attempts": return Response.json(sessionAttempts);
      case "lose-sessions": loseSessions = Number(q.get("count") ?? "1"); return Response.json({ ok: true });
      case "lose-starts": loseStarts = Number(q.get("count") ?? "1"); return Response.json({ ok: true });
      case "lose-starts-left": return Response.json(loseStarts);
      case "timer": {
        const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as RuntimeTenantDO;
        return Response.json({ timer: await stub.compatTimerGet("oai.automation", q.get("id")!) });
      }
      case "run-starts": return Response.json(runStarts);
      case "fail-invocation-records": {
        await (env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as TenantDO).failInvocationRecords(q.get("on") === "1");
        return Response.json({ ok: true });
      }
      case "fire-timer": {
        const timer = await (env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as TenantDO).fireTimerNow(q.get("id")!);
        return Response.json({ timer });
      }
      case "spend": {
        // A session that already spent `usd` on turns that ended (as the facade records them).
        const stub = env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as RuntimeTenantDO;
        const doc = (await stub.compatGet("oai.session", q.get("id")!)) as Record<string, unknown> & { costs: Record<string, number>; agent_id: string; created_at: number };
        doc.costs = { ...doc.costs, run_fixture_spent: Number(q.get("usd")) };
        await stub.compatPut("oai.session", q.get("id")!, doc, doc.agent_id, { createdAt: doc.created_at });
        return Response.json({ ok: true });
      }
      case "old-tenant": {
        await (env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as TenantDO).simulateOldCode(q.get("on") === "1");
        return Response.json({ ok: true });
      }
      case "fire": {
        // The timer handler, as TenantDO's alarm calls it, for one occurrence.
        const next = await fireOpenAIAutomation(env, tenantId, q.get("id")!, Number(q.get("dueAt")));
        return Response.json({ next });
      }
      case "start": {
        // The occurrence's Workflow alone (the alarm's half skipped), for a TenantDO that is on old code.
        const o = { v: 1 as const, tenantId, automationId: q.get("id")!, dueAt: Number(q.get("dueAt")) };
        return Response.json(await durableTask(env, "openai_automation").start(await automationOccurrenceId(o.tenantId, o.automationId, o.dueAt), o));
      }
      case "status": {
        const id = await automationOccurrenceId(tenantId, q.get("id")!, Number(q.get("dueAt")));
        return Response.json(await durableTask(env, "openai_automation").status(id));
      }
      // The durable_object engine's instrumentation (tests/helpers/evictable-durable-task-do.ts).
      case "evict": {
        const id = await automationOccurrenceId(tenantId, q.get("id")!, Number(q.get("dueAt")));
        evictBeforeStep("openai_automation", id, q.get("step") ?? "");
        return Response.json({ ok: true });
      }
      case "attempts": {
        const id = await automationOccurrenceId(tenantId, q.get("id")!, Number(q.get("dueAt")));
        return Response.json({ attempts: stepAttempts("openai_automation", id), evictions: evictionCount("openai_automation", id) });
      }
    }
    return new Response(null, { status: 404 });
  } catch (error) {
    return toApiErrorResponse(error);
  }
}

// The Workflow creates sessions through the Worker's own fetch: this one, so the outage above applies to it.
registerAutomationInternalFetch(handle);

export default { ...app, fetch: handle };
