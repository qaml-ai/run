/**
 * One occurrence of an OpenAI Agents automation, as a durable task (`lib/durable-task.ts`, either engine). TenantDO's
 * alarm keeps the timer (`compat_timers`) and only starts this Workflow, `auto-<tenant>-<automation>-<dueAt>`
 * (`fireOpenAIAutomation`); the instance id makes each occurrence run once. The Workflow then, in retried steps:
 *
 * 1. records the invocation `queued` (idempotent by its id); if that cannot be done, records a failed invocation
 *    instead and stops (a one-time automation is completed);
 * 2. delivers, idempotent by the invocation id, retried on a 429 or 5xx: `new_session` creates the session from the
 *    saved request (the id names the session, so a retry finds it) and starts its run; `existing_session` starts a turn
 *    on the target session within its spend limit;
 * 3. records the outcome (and completes a one-time automation).
 *
 * The steps call TenantDO's `compatGet`/`compatPut`, which a deferred object on code from before the facade lacks:
 * such a step refuses retryably until it updates.
 */
import type { WorkflowEvent, WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { DurableWorkflow } from "../../lib/durable-workflow.ts";
import { isMissingRpcMethod } from "../../tenant-rpc.ts";
import type { Env } from "../../types.ts";
import type { AutomationOccurrence, InternalFetch } from "./routes.ts";

/**
 * The facade's routes module, loaded by the first step that needs it. This class is exported by the Worker's entry,
 * so a static import put the whole OpenAI Agents facade (about 140 KiB) on every cold isolate's startup
 * (v2/docs/COLD_BOOT.md, docs/perf/worker-profile-2026-12-05.md).
 */
const routes = () => import("./routes.ts");

let internalFetch: InternalFetch | null = null;

/** The Worker's own fetch (`app.fetch`), registered by `index.ts` at module load: session creation goes through it. */
export function registerAutomationInternalFetch(fetcher: InternalFetch): void {
  internalFetch = fetcher;
}

/** A TenantDO without the facade's documents is on old code: retry until it updates. */
async function capable<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    for (const method of ["compatGet", "compatPut"]) {
      if (isMissingRpcMethod(error, method)) throw new Error(`TenantDO has no ${method} yet (deferred update); retrying`);
    }
    throw error;
  }
}

export class OpenAIAutomationWorkflow extends DurableWorkflow<Env, AutomationOccurrence> {
  protected readonly retries: Record<"record" | "deliver", WorkflowStepConfig> = {
    record: { retries: { limit: 10, delay: "5 seconds", backoff: "exponential" }, timeout: "1 minute" },
    deliver: { retries: { limit: 5, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" },
  };

  async run(event: WorkflowEvent<AutomationOccurrence>, step: WorkflowStep): Promise<{ v: 1; invocationId: string | null; status: string }> {
    const o = event.payload;
    if (o?.v !== 1 || !o.tenantId || !o.automationId || !Number.isFinite(o.dueAt)) {
      throw new NonRetryableError(`automation occurrence params v${String(o?.v)} are not understood by this code`);
    }
    const internal = internalFetch;
    if (!internal) throw new NonRetryableError("the Worker's fetch is not registered (registerAutomationInternalFetch)");
    let invocationId: string | null;
    try {
      ({ invocationId } = await step.do("record invocation", this.retries.record, () => capable(async () => (await routes()).recordAutomationQueued(this.env, o))));
    } catch (error) {
      // Retries ran out: the occurrence fails visibly rather than leaving nothing behind.
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      const failed = await step.do("record invocation failure", this.retries.record, () => capable(async () => (await routes()).recordAutomationRecordFailure(this.env, o, message)));
      return { v: 1, invocationId: failed.invocationId, status: "failed" };
    }
    if (!invocationId) return { v: 1, invocationId: null, status: "skipped" };
    const exec = this.ctx as unknown as ExecutionContext;
    type Outcome = { v: 1; status: "completed" | "failed"; session_id: string | null; error: Record<string, unknown> | null };
    let outcome: Outcome;
    try {
      // The step's result is the outcome as JSON text (its `error` is free-form JSON, which a step result type cannot name).
      outcome = JSON.parse(await step.do("create session and start run", this.retries.deliver, async () =>
        JSON.stringify(await capable(async () => (await routes()).deliverAutomationSession(this.env, exec, internal, o, invocationId))))) as Outcome;
    } catch (error) {
      // Retries ran out: the invocation fails with the last error rather than staying queued.
      outcome = {
        v: 1, status: "failed", session_id: null,
        error: { code: "delivery_failed", message: (error instanceof Error ? error.message : String(error)).slice(0, 500) },
      };
    }
    const { v: _v, ...result } = outcome;
    await step.do("record outcome", this.retries.record, () =>
      capable(async () => {
        const { recordAutomationOutcome } = await routes();
        return recordAutomationOutcome(this.env, o, invocationId, result as Parameters<typeof recordAutomationOutcome>[3]);
      }));
    return { v: 1, invocationId, status: outcome.status };
  }
}
