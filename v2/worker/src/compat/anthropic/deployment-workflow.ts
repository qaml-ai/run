/**
 * One scheduled slot of a Managed Agents deployment, as a durable task (`lib/durable-task.ts`, either engine). The
 * deployment's TenantDO facade timer only starts it (`fireAnthropicDeployment`), as `cmad-<tenant>-<deployment>-<slot>`,
 * so each slot runs once. In retried steps:
 *
 * 1. plan: the deployment as it is now (deleted, archived, paused or manual-only: nothing), the resources it names
 *    (an archived or deleted agent archives it and records no run; a missing environment, vault, file or memory store
 *    is a failed run that pauses it), and `deployment_run.started`;
 * 2. create the session through the facade as the deployment's key, idempotent by the run id; an outage is retried,
 *    a refusal is the run's error;
 * 3. send the initial events once (a session that has a turn already got them); a refused first turn (monthly cap,
 *    credits, suspension, rate limit) removes the session, so the run has a session or an error, never both;
 * 4. record the run (once), `last_run_at`, a pause, and `deployment_run.succeeded` or `.failed`.
 *
 * The steps call TenantDO's `compatGet`/`compatPut`; a deferred object on code without them refuses retryably until it
 * updates.
 */
import type { WorkflowEvent, WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { DurableWorkflow } from "../../lib/durable-workflow.ts";
import { getTenantStub } from "../../tenant-rpc.ts";
import { isMissingRpcMethod } from "../../tenant-rpc.ts";
import type { Env } from "../../types.ts";
import {
  createRunSession,
  discardRunSession,
  loadDeploymentDoc,
  planSlot,
  recordRun,
  runEvent,
  sendRunEvents,
  type DeliveryOutcome,
  type DeploymentSlot,
  type InternalFetch,
  type RunError,
  type SlotPlan,
} from "./deployments.ts";

let internalFetch: InternalFetch | null = null;

/** The Worker's own fetch (`app.fetch`), registered by `index.ts` at module load: sessions are created through it. */
export function registerDeploymentInternalFetch(fetcher: InternalFetch): void {
  internalFetch = fetcher;
}

async function capable<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    for (const method of ["compatGet", "compatPut", "compatGetMany", "compatTimerSet"]) {
      if (isMissingRpcMethod(error, method)) throw new Error(`TenantDO has no ${method} yet (deferred update); retrying`);
    }
    throw error;
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);

export class AnthropicDeploymentWorkflow extends DurableWorkflow<Env, DeploymentSlot> {
  protected readonly retries: Record<"record" | "deliver", WorkflowStepConfig> = {
    record: { retries: { limit: 10, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" },
    deliver: { retries: { limit: 5, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" },
  };

  async run(event: WorkflowEvent<DeploymentSlot>, step: WorkflowStep): Promise<{ v: 1; runId: string | null; status: string }> {
    const o = event.payload;
    if (o?.v !== 1 || !o.tenantId || !o.deploymentId || !Number.isFinite(o.scheduledAt)) {
      throw new NonRetryableError(`deployment slot params v${String(o?.v)} are not understood by this code`);
    }
    const internal = internalFetch;
    if (!internal) throw new NonRetryableError("the Worker's fetch is not registered (registerDeploymentInternalFetch)");
    const exec = this.ctx as unknown as ExecutionContext;
    // Step results are JSON text: the plan and outcomes hold free-form JSON, which a step result type cannot name.
    const plan = JSON.parse(await step.do("plan", this.retries.record, async () => JSON.stringify(await capable(() => planSlot(this.env, o))))) as SlotPlan;
    if (plan.action === "skip") return { v: 1, runId: null, status: `skipped: ${plan.reason}` };
    // Each run event is a step of its own: a completed step is never run again, so a retried plan, delivery or record
    // raises no second event (and a repeat after a crash mid-step carries the same event id).
    const runRef = { id: plan.runId, deployment_id: o.deploymentId, session_id: null, error: null };
    await step.do("event deployment_run.started", this.retries.record, async () => {
      await runEvent(this.env, o.tenantId, runRef, "deployment_run.started");
      return { v: 1 };
    });

    let outcome: DeliveryOutcome = { session_id: null, error: plan.error, pause: plan.pause };
    if (plan.action === "run") {
      const doc = async () => {
        const d = await loadDeploymentDoc(this.env, o.tenantId, o.deploymentId);
        if (!d) throw new NonRetryableError("the deployment was deleted");
        return d;
      };
      try {
        outcome = JSON.parse(await step.do("create session", this.retries.deliver, async () =>
          JSON.stringify(await capable(async () =>
            createRunSession(this.env, exec, internal, getTenantStub(this.env, o.tenantId), await doc(), plan.runId, true))))) as DeliveryOutcome;
      } catch (error) {
        outcome = { session_id: null, error: { type: "unknown_error", message: `Session creation failed: ${messageOf(error)}` }, pause: false };
      }
      const sessionId = outcome.session_id;
      if (sessionId) {
        let sent: { error: RunError | null; pause: boolean };
        try {
          sent = JSON.parse(await step.do("send initial events", this.retries.deliver, async () =>
            JSON.stringify(await capable(async () =>
              sendRunEvents(this.env, exec, internal, getTenantStub(this.env, o.tenantId), await doc(), sessionId, true))))) as typeof sent;
        } catch (error) {
          sent = { error: { type: "unknown_error", message: `Sending the initial events failed: ${messageOf(error)}` }, pause: false };
        }
        if (sent.error) {
          await step.do("discard session", this.retries.deliver, async () => {
            const d = await loadDeploymentDoc(this.env, o.tenantId, o.deploymentId);
            if (d) await discardRunSession(this.env, exec, internal, d, sessionId);
            return { v: 1 };
          }).catch((error) => console.error(JSON.stringify({ event: "deployment_session_discard_failed", session: sessionId, error: messageOf(error) })));
          outcome = { session_id: null, error: sent.error, pause: sent.pause };
        }
      }
    }
    const recorded = await step.do("record run", this.retries.record, async () => {
      const run = await capable(() => recordRun(this.env, o.tenantId, {
        runId: plan.runId,
        deploymentId: o.deploymentId,
        agent: plan.agent,
        trigger: { type: "schedule", scheduled_at: new Date(o.scheduledAt).toISOString() },
        startedAt: plan.startedAt,
        outcome,
      }));
      return { v: 1, failed: Boolean(run.error), session_id: (run.session_id as string | null) ?? null, error: (run.error as RunError | null) ?? null };
    });
    const ended = recorded.failed ? "deployment_run.failed" : "deployment_run.succeeded";
    await step.do(`event ${ended}`, this.retries.record, async () => {
      await runEvent(this.env, o.tenantId, { ...runRef, session_id: recorded.session_id, error: recorded.error }, ended);
      return { v: 1 };
    });
    return { v: 1, runId: plan.runId, status: recorded.failed ? "failed" : "succeeded" };
  }
}
