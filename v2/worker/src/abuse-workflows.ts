/**
 * Abuse stops and recoveries as durable tasks (`lib/durable-task.ts`, either engine; steps described in
 * `abuse-workflow-record.ts`).
 *
 * - `AbuseStopWorkflow`, instance `abuse-stop-<tenant>-<eventId>`: one step per VM, each stopped with its final
 *   checkpoint (`stopVmForAbuse`) and released from the tenant's tracking; a VM whose checkpoint keeps failing
 *   (`vm_recovery_required`) is not retried (`NonRetryableError`) and is marked for operator recovery.
 * - `AbuseUnsuspendWorkflow`, instance `abuse-unsuspend-<tenant>-<n>`: one step per VM, each resumed
 *   (`resumeVmAfterAbuse`); then the suspension is lifted.
 *
 * Both end with a step that records the outcome on the tenant and sends the ops alert. TenantDO keeps the periodic
 * per-VM anomaly sampling and decides when a stop is needed; these only carry it out.
 */
import type { WorkflowEvent, WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { AbuseStopParams, AbuseUnsuspendParams, AbuseVmOutcome } from "./abuse-workflow-record.ts";
import { DurableWorkflow } from "./lib/durable-workflow.ts";
import type { TenantDO } from "./tenant-do.ts";
import { extractApiError, type Env, type RpcStub } from "./types.ts";

/** The tenant's object: a workflow step retries on transient or missing-RPC errors. */
function tenantOf(env: Env, tenantId: string): RpcStub<TenantDO> {
  return env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as RpcStub<TenantDO>;
}

function lineageOf(env: Env, lineage: string) {
  const ns = env.CAMELFS_LINEAGE_DO;
  if (!ns) throw new NonRetryableError("CAMELFS_LINEAGE_DO is not bound: VMs cannot be stopped or resumed here");
  return ns.get(ns.idFromName(lineage));
}

/** `vm_recovery_required` is final for this run (an operator resumes or force-retires the VM); anything else retries. */
function finalOrRetry(error: unknown): never {
  const api = extractApiError(error);
  if (api?.code === "vm_recovery_required") throw new NonRetryableError(`vm_recovery_required: ${api.message}`);
  // The code survives the step's retries in the message: the outcome names it.
  if (api) throw new Error(`${api.code}: ${api.message}`);
  throw error;
}

const failure = (error: unknown): { code: string; message: string } => {
  const text = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  const coded = /^(?:\w*Error: )?([a-z][a-z0-9_]+): (.*)$/s.exec(text);
  return coded ? { code: coded[1]!, message: coded[2] || text } : { code: "vm_step_failed", message: text };
};

const RETRIES: Record<"vm" | "record", WorkflowStepConfig> = {
  vm: { retries: { limit: 6, delay: "15 seconds", backoff: "exponential" }, timeout: "10 minutes" },
  // Recording and the capability check: once a minute for a day (a deferred update lands within a day).
  record: { retries: { limit: 1_440, delay: "1 minute", backoff: "constant" }, timeout: "1 minute" },
};

function checkParams(p: { v?: unknown; tenantId?: unknown; vms?: unknown }): void {
  if (p?.v !== 1 || typeof p.tenantId !== "string" || !Array.isArray(p.vms)) {
    throw new NonRetryableError(`abuse workflow params v${String(p?.v)} are not understood by this code`);
  }
}

export class AbuseStopWorkflow extends DurableWorkflow<Env, AbuseStopParams> {
  protected readonly retries = RETRIES;

  async run(event: WorkflowEvent<AbuseStopParams>, step: WorkflowStep): Promise<{ v: 1; vms: AbuseVmOutcome[] }> {
    const p = event.payload;
    checkParams(p);
    const tenant = tenantOf(this.env, p.tenantId);
    const outcomes: AbuseVmOutcome[] = [];
    for (const vm of p.vms) {
      try {
        await step.do(`stop vm ${vm.vmId}`, this.retries.vm, async () => {
          try {
            await lineageOf(this.env, vm.lineage).stopVmForAbuse(vm.vmId);
          } catch (error) {
            finalOrRetry(error);
          }
          await tenant.abuseWorkflowVmStopped(vm.vmId);
          return { v: 1 as const, vmId: vm.vmId };
        });
        outcomes.push({ vmId: vm.vmId, lineage: vm.lineage, ok: true });
      } catch (error) {
        const err = failure(error);
        outcomes.push({ vmId: vm.vmId, lineage: vm.lineage, ok: false, error: err });
        await step.do(`mark vm ${vm.vmId} for recovery`, this.retries.record, async () => {
          await tenant.abuseWorkflowVmNeedsRecovery(vm.vmId, err.message);
          return { v: 1 as const };
        });
      }
    }
    await step.do("record outcome and alert", this.retries.record, async () => {
      await tenant.abuseWorkflowFinished(event.instanceId, outcomes);
      return { v: 1 as const };
    });
    return { v: 1, vms: outcomes };
  }
}

export class AbuseUnsuspendWorkflow extends DurableWorkflow<Env, AbuseUnsuspendParams> {
  protected readonly retries: Record<"vm" | "record", WorkflowStepConfig> = {
    ...RETRIES,
    vm: { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "10 minutes" },
  };

  async run(event: WorkflowEvent<AbuseUnsuspendParams>, step: WorkflowStep): Promise<{ v: 1; vms: AbuseVmOutcome[] }> {
    const p = event.payload;
    checkParams(p);
    const tenant = tenantOf(this.env, p.tenantId);
    const outcomes: AbuseVmOutcome[] = [];
    for (const vm of p.vms) {
      try {
        await step.do(`resume vm ${vm.vmId}`, this.retries.vm, async () => {
          try {
            await lineageOf(this.env, vm.lineage).resumeVmAfterAbuse(vm.vmId);
          } catch (error) {
            finalOrRetry(error);
          }
          await tenant.abuseWorkflowVmResumed(vm.vmId);
          return { v: 1 as const, vmId: vm.vmId };
        });
        outcomes.push({ vmId: vm.vmId, lineage: vm.lineage, ok: true });
      } catch (error) {
        const err = failure(error);
        outcomes.push({ vmId: vm.vmId, lineage: vm.lineage, ok: false, error: err });
        await step.do(`mark vm ${vm.vmId} for recovery`, this.retries.record, async () => {
          await tenant.abuseWorkflowVmNeedsRecovery(vm.vmId, err.message);
          return { v: 1 as const };
        });
      }
    }
    // Last: the suspension lifts once every VM was tried, as the inline recovery did.
    await step.do("record outcome and alert", this.retries.record, async () => {
      await tenant.abuseWorkflowFinished(event.instanceId, outcomes);
      return { v: 1 as const };
    });
    return { v: 1, vms: outcomes };
  }
}
