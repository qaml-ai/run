/**
 * The agent-deletion durable task (`agent-deletion.ts` describes the steps), on either engine (`lib/durable-task.ts`). Its
 * own module, so code that imports AgentDO (and `startAgentDeletion`) does not load `cloudflare:workflows`.
 */
import type { WorkflowEvent, WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { getAgentStub, requireDeletionSupport, type AgentDeletionParams } from "./agent-deletion.ts";
import { withTelemetry } from "./effect/telemetry.ts";
import { DurableWorkflow } from "./lib/durable-workflow.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import type { Env } from "./types.ts";

/** Plain data out of an RPC result (a step returns only serializable values). */
async function plain<T>(result: Promise<T>): Promise<T> {
  return structuredClone(await result) as T;
}

type DeletionRetries = Record<"step" | "flush" | "vm", WorkflowStepConfig>;
const isDeletionPayload = Schema.is(Schema.Struct({
  v: Schema.Literal(1),
  agentId: Schema.NonEmptyString,
  tenantId: Schema.NonEmptyString,
}));

const runDeletionWorkflow = Effect.fn("AgentDeletionWorkflow.run")(function*(
  env: Env, event: WorkflowEvent<AgentDeletionParams>, step: WorkflowStep, retries: DeletionRetries,
) {
  const p = event.payload;
  const version = p?.v;
  if (!isDeletionPayload(p)) {
    return yield* Effect.fail(new NonRetryableError(`agent deletion params v${String(version)} are not understood by this code`));
  }
  const agent = async () => {
    await requireDeletionSupport(env, p.agentId);
    return getAgentStub(env, p.agentId);
  };
  yield* Effect.promise(() => step.do("close sessions", retries.step, async () => plain((await agent()).deletionCloseSessions())));
  yield* Effect.promise(() => step.do("flush settlements", retries.flush, async () => plain((await agent()).deletionFlushSettlements())));
  const { vmIds } = yield* Effect.promise(() =>
    step.do("list vms", retries.step, async () => plain((await agent()).deletionListVms())));
  for (const vmId of vmIds) {
    yield* Effect.promise(() => step.do(`stop vm ${vmId}`, retries.vm, async () => plain((await agent()).deletionStopVm(vmId))));
  }
  yield* Effect.promise(() => step.do("wipe storage", retries.flush, async () => plain((await agent()).deletionWipe())));
  yield* Effect.promise(() => step.do("remove tenant index entry", retries.step, async () => {
    // deleteAgentIndex predates this Workflow, so every deployed TenantDO has it; a missing one is still refused.
    try {
      await getTenantStub(env, p.tenantId).deleteAgentIndex(p.agentId);
    } catch (error) {
      if (isMissingRpcMethod(error, "deleteAgentIndex")) throw new Error("TenantDO has no deleteAgentIndex: retrying until it updates");
      throw error;
    }
    return { v: 1 as const };
  }));
  const { completedAt } = yield* Effect.promise(() =>
    step.do("record outcome", retries.step, async () => plain((await agent()).deletionFinish())));
  return { v: 1 as const, agentId: p.agentId, deletedAt: completedAt };
});

export class AgentDeletionWorkflow extends DurableWorkflow<Env, AgentDeletionParams> {
  /** Step retries; a test fixture shortens the delays. */
  protected readonly retries: DeletionRetries = {
    step: { retries: { limit: 10, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" },
    // Until every settlement is delivered: once a minute for a week, then the instance errors and DELETE restarts it.
    flush: { retries: { limit: 10_080, delay: "1 minute", backoff: "constant" }, timeout: "5 minutes" },
    vm: { retries: { limit: 10, delay: "15 seconds", backoff: "exponential" }, timeout: "10 minutes" },
  };

  async run(event: WorkflowEvent<AgentDeletionParams>, step: WorkflowStep): Promise<{ v: 1; agentId: string; deletedAt: number }> {
    return Effect.runPromise(withTelemetry(this.env, runDeletionWorkflow(this.env, event, step, this.retries)));
  }
}
