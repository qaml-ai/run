/** Params, results and records of the abuse Workflows (`abuse-workflows.ts`), shared with TenantDO. */
export const ABUSE_WORKFLOW_VERSION = 1;

export interface AbuseWorkflowVm { vmId: string; lineage: string }

/** `abuse-stop-<tenant>-<eventId>`: the VMs to stop for one suspension (or quota) event. */
export interface AbuseStopParams { v: 1; tenantId: string; eventId: string; vms: AbuseWorkflowVm[] }

/** `abuse-unsuspend-<tenant>-<n>`: the n-th recovery of the tenant, the VMs to resume, and who asked. */
export interface AbuseUnsuspendParams { v: 1; tenantId: string; n: number; vms: AbuseWorkflowVm[] }

export interface AbuseVmOutcome { vmId: string; lineage: string; ok: boolean; error?: { code: string; message: string } }

/** What `GET /v2/admin/ops/account/abuse-workflow` and the ops tools show. */
export interface AbuseWorkflowRecord {
  instanceId: string;
  kind: "stop" | "unsuspend";
  eventId: string | null;
  vms: AbuseWorkflowVm[];
  startedAt: number;
  finishedAt: number | null;
  /** Per VM once the Workflow finished; null while it runs. */
  outcomes: AbuseVmOutcome[] | null;
  /** The engine that runs it (`cloudflare_workflows`, `durable_object`), or why none does: nothing runs then. */
  engine: import("./lib/durable-task.ts").DurableTaskEngineReport;
}
