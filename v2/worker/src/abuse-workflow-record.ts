/** Params, results and records of the abuse Workflows (`abuse-workflows.ts`), shared with TenantDO. */
import * as Schema from "effect/Schema";
import { DURABLE_TASK_ENGINES } from "./lib/durable-task.ts";

export const ABUSE_WORKFLOW_VERSION = 1;

export const AbuseWorkflowVm = Schema.Struct({
  vmId: Schema.mutableKey(Schema.String),
  lineage: Schema.mutableKey(Schema.String),
});
export type AbuseWorkflowVm = typeof AbuseWorkflowVm.Type;
export const AbuseWorkflowVms = Schema.mutable(Schema.Array(AbuseWorkflowVm));

const workflowParams = {
  v: Schema.mutableKey(Schema.Literal(ABUSE_WORKFLOW_VERSION)),
  tenantId: Schema.mutableKey(Schema.String),
  vms: Schema.mutableKey(AbuseWorkflowVms),
};

/** `abuse-stop-<tenant>-<eventId>`: the VMs to stop for one suspension (or quota) event. */
export const AbuseStopParams = Schema.Struct({ ...workflowParams, eventId: Schema.mutableKey(Schema.String) });
export type AbuseStopParams = typeof AbuseStopParams.Type;

/** `abuse-unsuspend-<tenant>-<n>`: the n-th recovery of the tenant, the VMs to resume, and who asked. */
export const AbuseUnsuspendParams = Schema.Struct({ ...workflowParams, n: Schema.mutableKey(Schema.Number) });
export type AbuseUnsuspendParams = typeof AbuseUnsuspendParams.Type;

export const AbuseVmOutcome = Schema.Struct({
  ...AbuseWorkflowVm.fields,
  ok: Schema.mutableKey(Schema.Boolean),
  error: Schema.mutableKey(Schema.optionalKey(Schema.Struct({
    code: Schema.mutableKey(Schema.String),
    message: Schema.mutableKey(Schema.String),
  }))),
});
export type AbuseVmOutcome = typeof AbuseVmOutcome.Type;
export const AbuseVmOutcomes = Schema.mutable(Schema.Array(AbuseVmOutcome));

/** What `GET /v2/admin/ops/account/abuse-workflow` and the ops tools show. */
export const AbuseWorkflowRecord = Schema.Struct({
  instanceId: Schema.mutableKey(Schema.String),
  kind: Schema.mutableKey(Schema.Literals(["stop", "unsuspend"])),
  eventId: Schema.mutableKey(Schema.NullOr(Schema.String)),
  vms: Schema.mutableKey(AbuseWorkflowVms),
  startedAt: Schema.mutableKey(Schema.Number),
  finishedAt: Schema.mutableKey(Schema.NullOr(Schema.Number)),
  /** Per VM once the Workflow finished; null while it runs. */
  outcomes: Schema.mutableKey(Schema.NullOr(AbuseVmOutcomes)),
  /** The engine that runs it (`cloudflare_workflows`, `durable_object`), or why none does: nothing runs then. */
  engine: Schema.mutableKey(Schema.Literals([
    ...DURABLE_TASK_ENGINES, "engine_not_selected", "engine_unknown", "engine_mismatch", "not_configured", "class_not_registered",
  ])),
});
export type AbuseWorkflowRecord = typeof AbuseWorkflowRecord.Type;
