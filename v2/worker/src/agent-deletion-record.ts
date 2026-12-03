/**
 * The deletion marker an AgentDO keeps from the moment its deletion begins (`agent-deletion.ts`). After the wipe it is
 * the only row left: a tombstone that answers status reads and keeps the id refused.
 */
export const AGENT_DELETION_VERSION = 1;

export interface AgentDeletionRecord {
  v: 1;
  tenantId: string;
  agentId: string;
  agentKey: string | null;
  /** The deletion Workflow's instance id (`delete-agent-<agentId>`). */
  instanceId: string;
  /** deleting: steps 1-3; wiped: storage gone, tenant index entry not yet; deleted: done. */
  state: "deleting" | "wiped" | "deleted";
  requestedAt: number;
  wipedAt: number | null;
  completedAt: number | null;
  /** `DELETE ...?keepRepo=true`: the repo provisioned for the agent is kept. Absent on records from before it. */
  keepRepo?: boolean;
}
