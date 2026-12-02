import type { AgentDO } from "../../worker/src/agent-do.ts";

type DeletionSteps = Pick<AgentDO, "beginDeletion" | "deletionCloseSessions" | "deletionFlushSettlements" | "deletionListVms" | "deletionStopVm" | "deletionWipe">;

/**
 * The agent-deletion Workflow's steps (worker/src/agent-deletion.ts) run in order inside one object, for fixtures that
 * race a deletion against the object's own work. `beginDeletion` runs synchronously up to its marker, as the Worker's
 * call does, so work started right after it is refused.
 */
export async function runDeletionSteps(agent: DeletionSteps, tenantId: string, agentId: string): Promise<{ deleted: true }> {
  await agent.beginDeletion({ v: 1, tenantId, agentId, instanceId: `delete-agent-${agentId}`, requestedAt: Date.now() });
  await agent.deletionCloseSessions();
  await agent.deletionFlushSettlements();
  for (const vmId of (await agent.deletionListVms()).vmIds) await agent.deletionStopVm(vmId);
  await agent.deletionWipe();
  return { deleted: true };
}
