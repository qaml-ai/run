import * as Schema from "effect/Schema";

/**
 * The deletion marker an AgentDO keeps from the moment its deletion begins (`agent-deletion.ts`). After the wipe it is
 * the only row left: a tombstone that answers status reads and keeps the id refused.
 */
export const AGENT_DELETION_VERSION = 1;

export const AgentDeletionRecordSchema = Schema.Struct({
  v: Schema.mutableKey(Schema.Literal(1)),
  tenantId: Schema.mutableKey(Schema.String),
  agentId: Schema.mutableKey(Schema.String),
  agentKey: Schema.mutableKey(Schema.NullOr(Schema.String)),
  /** The deletion Workflow's instance id (`delete-agent-<agentId>`). */
  instanceId: Schema.mutableKey(Schema.String),
  /** deleting: steps 1-3; wiped: storage gone, tenant index entry not yet; deleted: done. */
  state: Schema.mutableKey(Schema.Literals(["deleting", "wiped", "deleted"])),
  requestedAt: Schema.mutableKey(Schema.Number),
  wipedAt: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  completedAt: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  /** `DELETE ...?keepRepo=true`: the repo provisioned for the agent is kept. Absent on records from before it. */
  keepRepo: Schema.optionalKey(Schema.Boolean),
});

export type AgentDeletionRecord = typeof AgentDeletionRecordSchema.Type;
