/**
 * The agent-deletion durable task (`agent-deletion.ts` describes the steps), on either engine (`lib/durable-task.ts`). Its
 * own module, so code that imports AgentDO (and `startAgentDeletion`) does not load `cloudflare:workflows`.
 */
import type { WorkflowEvent, WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import * as Schema from "effect/Schema";
import { getAgentStub, requireDeletionSupport, type AgentDeletionParams } from "./agent-deletion.ts";
import { runTaskWithTelemetry } from "./effect/telemetry.ts";
import { DurableWorkflow } from "./lib/durable-workflow.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import type { Env } from "./types.ts";

/** Plain data out of an RPC result (a step returns only serializable values). */
async function plain<T>(result: Promise<T>): Promise<T> {
  return structuredClone(await result) as T;
}

type DeletionRetries = Record<"step" | "flush" | "vm" | "repos", WorkflowStepConfig>;
const isDeletionPayload = Schema.is(Schema.Struct({
  v: Schema.Literal(1),
  agentId: Schema.NonEmptyString,
  tenantId: Schema.NonEmptyString,
  keepRepo: Schema.optional(Schema.Boolean),
}));

async function runDeletionWorkflow(
  env: Env, event: WorkflowEvent<AgentDeletionParams>, step: WorkflowStep, retries: DeletionRetries,
) {
  const p = event.payload;
  const version = p?.v;
  if (!isDeletionPayload(p)) {
    throw new NonRetryableError(`agent deletion params v${String(version)} are not understood by this code`);
  }
  const agent = async () => {
    await requireDeletionSupport(env, p.agentId);
    return getAgentStub(env, p.agentId);
  };
  await step.do("close sessions", retries.step, async () => plain((await agent()).deletionCloseSessions()));
  await step.do("flush settlements", retries.flush, async () => plain((await agent()).deletionFlushSettlements()));
  const { vmIds } = await step.do("list vms", retries.step, async () => plain((await agent()).deletionListVms()));
  for (const vmId of vmIds) {
    await step.do(`stop vm ${vmId}`, retries.vm, async () => plain((await agent()).deletionStopVm(vmId)));
  }
  await step.do("wipe storage", retries.flush, async () => plain((await agent()).deletionWipe()));
  await step.do("remove tenant index entry", retries.step, async () => {
    // deleteAgentIndex predates this Workflow, so every deployed TenantDO has it; a missing one is still refused.
    try {
      await getTenantStub(env, p.tenantId).deleteAgentIndex(p.agentId);
    } catch (error) {
      if (isMissingRpcMethod(error, "deleteAgentIndex")) throw new Error("TenantDO has no deleteAgentIndex: retrying until it updates");
      throw error;
    }
    return { v: 1 as const };
  });
  // After the index entry is gone: the repos provisioned for this agent that nothing else uses (tenant/repos.ts), unless
  // the caller kept them (`keepRepo`, fixed in the params when the deletion started).
  if (!p.keepRepo) await step.do("delete owned repos", retries.repos, async () => {
    try {
      return await plain(getTenantStub(env, p.tenantId).deleteAgentOwnedRepos(p.agentId));
    } catch (error) {
      // A TenantDO still on code from before owned repos: retried until it updates, never skipped (a skipped step
      // would leave the repo behind for good, since the agent's index entry is already gone).
      if (isMissingRpcMethod(error, "deleteAgentOwnedRepos")) {
        throw new Error("TenantDO has no deleteAgentOwnedRepos: retrying until it updates");
      }
      throw error;
    }
  });
  const { completedAt } = await step.do("record outcome", retries.step, async () => plain((await agent()).deletionFinish()));
  return { v: 1 as const, agentId: p.agentId, deletedAt: completedAt };
}

export class AgentDeletionWorkflow extends DurableWorkflow<Env, AgentDeletionParams> {
  /** Step retries; a test fixture shortens the delays. */
  protected readonly retries: DeletionRetries = {
    step: { retries: { limit: 10, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" },
    // Until every settlement is delivered: once a minute for a week, then the instance errors and DELETE restarts it.
    flush: { retries: { limit: 10_080, delay: "1 minute", backoff: "constant" }, timeout: "5 minutes" },
    vm: { retries: { limit: 10, delay: "15 seconds", backoff: "exponential" }, timeout: "10 minutes" },
    // Through a TenantDO update (deferred up to 24 hours): once a minute for 26 hours.
    repos: { retries: { limit: 1_560, delay: "1 minute", backoff: "constant" }, timeout: "5 minutes" },
  };

  async run(event: WorkflowEvent<AgentDeletionParams>, step: WorkflowStep): Promise<{ v: 1; agentId: string; deletedAt: number }> {
    return runTaskWithTelemetry(this.env, "AgentDeletionWorkflow.run", () => runDeletionWorkflow(this.env, event, step, this.retries));
  }
}
