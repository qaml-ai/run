import { TimerTenant } from "../helpers/timer-tenant.ts";
import app, { AgentDO, AnthropicDeploymentWorkflow as RuntimeDeploymentWorkflow, TenantDO as RuntimeTenantDO } from "../../worker/src/index.ts";
import { registerDeploymentInternalFetch } from "../../worker/src/compat/anthropic/deployment-workflow.ts";
import { onDeploymentEvent, type DeploymentEvent } from "../../worker/src/compat/anthropic/deployment-events.ts";
import { deploymentSlotTaskId, fireAnthropicDeployment } from "../../worker/src/compat/anthropic/deployments.ts";
import { durableTask, registerDurableWorkflow } from "../../worker/src/lib/durable-task.ts";
import { toApiErrorResponse } from "../../worker/src/lib/api-error-response.ts";
import type { Env } from "../../worker/src/types.ts";
import { EvictableDurableTaskDO, evictBeforeStep, evictionCount, stepAttempts } from "../helpers/evictable-durable-task-do.ts";

export { AgentDO };
export { AgentDeletionWorkflow } from "../../worker/src/index.ts";

/** The durable_object engine's object, when the test selects that engine (DURABLE_TASK_ENGINE=durable_object). */
export class DurableTaskDO extends EvictableDurableTaskDO<Env> {}

/** Every Managed Agents webhook event raised (`emitCmaWebhooks`), in this isolate. */
const webhooks: Array<{ type: string; id: string; key: string | null }> = [];

/** TenantDO that can answer as code from before the facade's documents would (deferred updates), and fire timers now. */
export class TenantDO extends TimerTenant {
  override async emitCmaWebhooks(...args: Parameters<RuntimeTenantDO["emitCmaWebhooks"]>) {
    for (const e of args[0]) webhooks.push({ type: e.type, id: e.id, key: e.key ?? null });
    return super.emitCmaWebhooks(...args);
  }
  private onOldCode = false;
  simulateOldCode(on: boolean): void {
    this.onOldCode = on;
  }
  override async compatGet(...args: Parameters<RuntimeTenantDO["compatGet"]>) {
    if (this.onOldCode) throw new Error('RPC receiver does not implement the method "compatGet".');
    return super.compatGet(...args);
  }
  /** The controllable clock: the deployment's timer fires now, as the alarm would at its due time. */
  async fireTimerNow(id: string): Promise<number | null> {
    this.ctx.storage.sql.exec(`UPDATE compat_timers SET retry_at = 0 WHERE namespace = 'cma.deployment' AND id = ?1`, id);
    await this.fireTimers();
    return this.compatTimerGet("cma.deployment", id);
  }
}

/** The deployment Workflow with one-second retries. */
export class AnthropicDeploymentWorkflow extends RuntimeDeploymentWorkflow {
  protected override readonly retries = {
    record: { retries: { limit: 8, delay: "1 second" as const, backoff: "constant" as const } },
    deliver: { retries: { limit: 4, delay: "1 second" as const, backoff: "constant" as const } },
  };
}
registerDurableWorkflow("anthropic_deployment", AnthropicDeploymentWorkflow as never);

/** Every deployment event emitted in this isolate, for the hook webhooks use. */
const events: DeploymentEvent[] = [];
onDeploymentEvent((_env, e) => {
  events.push(e);
});

/** Session creations with an idempotency key answered 503 before the route (`failSessions`) or after it (`loseSessions`). */
let failSessions = 0;
let loseSessions = 0;
let sessionAttempts = 0;

const tenantStub = (env: Env, id: string) => env.TENANT_DO.get(env.TENANT_DO.idFromName(id)) as unknown as TenantDO;

async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "POST" && url.pathname === "/anthropic/v1/sessions" && request.headers.has("idempotency-key")) {
    sessionAttempts++;
    if (failSessions > 0) {
      failSessions--;
      return Response.json({ type: "error", error: { type: "overloaded_error", message: "synthetic outage" } }, { status: 503 });
    }
    if (loseSessions > 0) {
      loseSessions--;
      const res = await app.fetch(request, env, ctx);
      await res.text();
      return Response.json({ type: "error", error: { type: "api_error", message: `synthetic lost response (was ${res.status})` } }, { status: 503 });
    }
  }
  const fixture = /^\/_fixture\/([a-z-]+)$/.exec(url.pathname);
  if (!fixture) return app.fetch(request, env, ctx);
  try {
    const q = url.searchParams;
    const tenantId = q.get("tenant") ?? "";
    const id = q.get("id") ?? "";
    const dueAt = Number(q.get("dueAt"));
    switch (fixture[1]) {
      case "fail-sessions": failSessions = Number(q.get("count") ?? "1"); return Response.json({ ok: true });
      case "lose-sessions": loseSessions = Number(q.get("count") ?? "1"); return Response.json({ ok: true });
      case "session-attempts": return Response.json(sessionAttempts);
      case "webhooks": return Response.json(webhooks.filter((w) => w.id === id));
      case "events": return Response.json(events.filter((e) => !id || e.data.id === id || (e.data as { deployment_id?: string }).deployment_id === id));
      case "timer": return Response.json({ timer: await tenantStub(env, tenantId).compatTimerGet("cma.deployment", id) });
      case "fire-timer": return Response.json({ timer: await tenantStub(env, tenantId).fireTimerNow(id) });
      // The timer's handler, as TenantDO's alarm calls it, for one slot.
      case "fire": {
        const next = await fireAnthropicDeployment(env, tenantId, id, dueAt);
        const task = await durableTask(env, "anthropic_deployment").status(await deploymentSlotTaskId(tenantId, id, dueAt));
        return Response.json({ next, task: task ? task.id : null });
      }
      case "start": {
        const slot = { v: 1 as const, tenantId, deploymentId: id, scheduledAt: dueAt };
        return Response.json(await durableTask(env, "anthropic_deployment").start(await deploymentSlotTaskId(tenantId, id, dueAt), slot));
      }
      case "status": return Response.json(await durableTask(env, "anthropic_deployment").status(await deploymentSlotTaskId(tenantId, id, dueAt)));
      case "runs": {
        const page = await tenantStub(env, tenantId).compatList("cma.deployment_run", { parent: id, limit: 100, order: "desc" });
        return Response.json(page.docs);
      }
      case "deployment": return Response.json(await tenantStub(env, tenantId).compatGet("cma.deployment", id));
      case "old-tenant": tenantStub(env, tenantId).simulateOldCode(q.get("on") === "1"); return Response.json({ ok: true });
      case "cap": {
        // The month's spend reaches the monthly cap (or the cap is lifted again).
        const tenant = tenantStub(env, tenantId);
        if (q.get("on") === "1") {
          await tenant.updateTenantLimits({ monthlyCapUsd: 0.25 });
          await tenant.settleUsage({ refId: `cap-${crypto.randomUUID()}`, model: "mock/echo", inputTokens: 1, outputTokens: 1, vmMs: 0, costUsd: 0.25 });
        } else {
          await tenant.updateTenantLimits({ monthlyCapUsd: 1000 });
        }
        return Response.json({ ok: true });
      }
      case "suspend": {
        const tenant = tenantStub(env, tenantId);
        return Response.json(q.get("on") === "1" ? await tenant.suspendAbuse("deployment test") : await tenant.unsuspendAbuse("deployment test"));
      }
      case "evict": {
        evictBeforeStep("anthropic_deployment", await deploymentSlotTaskId(tenantId, id, dueAt), q.get("step") ?? "");
        return Response.json({ ok: true });
      }
      case "attempts": {
        const task = await deploymentSlotTaskId(tenantId, id, dueAt);
        return Response.json({ attempts: stepAttempts("anthropic_deployment", task), evictions: evictionCount("anthropic_deployment", task) });
      }
    }
    return new Response(null, { status: 404 });
  } catch (error) {
    return toApiErrorResponse(error);
  }
}

// The Workflow creates sessions through the Worker's own fetch: this one, so the outages above apply to it.
registerDeploymentInternalFetch(handle);

export default { ...app, fetch: handle };
