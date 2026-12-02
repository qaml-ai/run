import app, { OpenAIAutomationWorkflow as RuntimeAutomationWorkflow, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
import { registerAutomationInternalFetch } from "../../worker/src/compat/openai/automation-workflow.ts";
import { automationOccurrenceId, fireOpenAIAutomation } from "../../worker/src/compat/openai/routes.ts";
import { durableTask, registerDurableWorkflow } from "../../worker/src/lib/durable-task.ts";
import { toApiErrorResponse, type Env } from "../../worker/src/types.ts";
import { EvictableDurableTaskDO, evictBeforeStep, evictionCount, stepAttempts } from "../helpers/evictable-durable-task-do.ts";

export { AgentDO, AgentDeletionWorkflow } from "../../worker/src/index.ts";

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
}

/** The automation Workflow with one-second retries. */
export class OpenAIAutomationWorkflow extends RuntimeAutomationWorkflow {
  protected override readonly retries = {
    record: { retries: { limit: 30, delay: "1 second" as const, backoff: "constant" as const } },
    deliver: { retries: { limit: 4, delay: "1 second" as const, backoff: "constant" as const } },
  };
}
registerDurableWorkflow("openai_automation", OpenAIAutomationWorkflow as never);

/** Session creations answered 503 before the real route sees them, and every attempt counted. */
let failSessions = 0;
let sessionAttempts = 0;

async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "POST" && url.pathname === "/openai/v1/agents/sessions" && request.headers.has("idempotency-key")) {
    sessionAttempts++;
    if (failSessions > 0) {
      failSessions--;
      return Response.json({ error: { message: "synthetic outage", code: "unavailable" } }, { status: 503 });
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
