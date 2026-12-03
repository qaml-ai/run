/**
 * The agent-deletion durable task (`agent-deletion.ts` describes the steps), on either engine (`lib/durable-task.ts`). Its
 * own module, so code that imports AgentDO (and `startAgentDeletion`) does not load `cloudflare:workflows`.
 */
import type { WorkflowEvent, WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { getAgentStub, requireDeletionSupport, type AgentDeletionParams } from "./agent-deletion.ts";
import { DurableWorkflow } from "./lib/durable-workflow.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import type { Env } from "./types.ts";

/** Plain data out of an RPC result (a step returns only serializable values). */
async function plain<T>(result: Promise<T>): Promise<T> {
  return structuredClone(await result) as T;
}

export class AgentDeletionWorkflow extends DurableWorkflow<Env, AgentDeletionParams> {
  /** Step retries; a test fixture shortens the delays. */
  protected readonly retries: Record<"step" | "flush" | "vm" | "repos", WorkflowStepConfig> = {
    step: { retries: { limit: 10, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" },
    // Until every settlement is delivered: once a minute for a week, then the instance errors and DELETE restarts it.
    flush: { retries: { limit: 10_080, delay: "1 minute", backoff: "constant" }, timeout: "5 minutes" },
    vm: { retries: { limit: 10, delay: "15 seconds", backoff: "exponential" }, timeout: "10 minutes" },
    // Through a TenantDO update (deferred up to 24 hours): once a minute for 26 hours.
    repos: { retries: { limit: 1_560, delay: "1 minute", backoff: "constant" }, timeout: "5 minutes" },
  };

  async run(event: WorkflowEvent<AgentDeletionParams>, step: WorkflowStep): Promise<{ v: 1; agentId: string; deletedAt: number }> {
    const p = event.payload;
    if (p?.v !== 1 || !p.agentId || !p.tenantId) {
      throw new NonRetryableError(`agent deletion params v${String(p?.v)} are not understood by this code`);
    }
    const agent = async () => {
      await requireDeletionSupport(this.env, p.agentId);
      return getAgentStub(this.env, p.agentId);
    };
    await step.do("close sessions", this.retries.step, async () => plain((await agent()).deletionCloseSessions()));
    await step.do("flush settlements", this.retries.flush, async () => plain((await agent()).deletionFlushSettlements()));
    const { vmIds } = await step.do("list vms", this.retries.step, async () => plain((await agent()).deletionListVms()));
    for (const vmId of vmIds) {
      await step.do(`stop vm ${vmId}`, this.retries.vm, async () => plain((await agent()).deletionStopVm(vmId)));
    }
    await step.do("wipe storage", this.retries.flush, async () => plain((await agent()).deletionWipe()));
    await step.do("remove tenant index entry", this.retries.step, async () => {
      // deleteAgentIndex predates this Workflow, so every deployed TenantDO has it; a missing one is still refused.
      try {
        await getTenantStub(this.env, p.tenantId).deleteAgentIndex(p.agentId);
      } catch (error) {
        if (isMissingRpcMethod(error, "deleteAgentIndex")) throw new Error("TenantDO has no deleteAgentIndex: retrying until it updates");
        throw error;
      }
      return { v: 1 as const };
    });
    // After the index entry is gone: the repos provisioned for this agent that nothing else uses (tenant-do.ts), unless
    // the caller kept them (`keepRepo`, fixed in the params when the deletion started).
    if (!p.keepRepo) await step.do("delete owned repos", this.retries.repos, async () => {
      try {
        return await plain(getTenantStub(this.env, p.tenantId).deleteAgentOwnedRepos(p.agentId));
      } catch (error) {
        // A TenantDO still on code from before owned repos: retried until it updates, never skipped (a skipped step
        // would leave the repo behind for good, since the agent's index entry is already gone).
        if (isMissingRpcMethod(error, "deleteAgentOwnedRepos")) {
          throw new Error("TenantDO has no deleteAgentOwnedRepos: retrying until it updates");
        }
        throw error;
      }
    });
    const { completedAt } = await step.do("record outcome", this.retries.step, async () => plain((await agent()).deletionFinish()));
    return { v: 1, agentId: p.agentId, deletedAt: completedAt };
  }
}
