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
 * per-VM anomaly sampling and decides when a stop is needed; these only carry it out. Every step first asks the
 * tenant's object for `abuseWorkflowSupport` (deferred updates: an object on older code has no such method and is
 * refused, retryably), and calls the lineage's abuse methods, which every deployed lineage has.
 */
import type { WorkflowEvent, WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ABUSE_WORKFLOW_VERSION, type AbuseStopParams, type AbuseUnsuspendParams, type AbuseVmOutcome, type AbuseWorkflowVm } from "./abuse-workflow-record.ts";
import { runTaskWithTelemetry } from "./effect/telemetry.ts";
import { DurableWorkflow } from "./lib/durable-workflow.ts";
import type { TenantDO } from "./tenant-do.ts";
import { isMissingRpcMethod } from "./tenant-rpc.ts";
import { extractApiError, type Env, type RpcStub } from "./types.ts";

/** The tenant's object without the fail-open wrapper of `getTenantStub`: a workflow step must see a missing method. */
function tenantOf(env: Env, tenantId: string): RpcStub<TenantDO> {
  return env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as RpcStub<TenantDO>;
}

const rpc = <A>(call: () => PromiseLike<A>) => Effect.tryPromise({ try: call, catch: (error) => error });

const capableTenant = Effect.fn("AbuseWorkflow.capableTenant")(function*(env: Env, tenantId: string) {
  const tenant = yield* Effect.sync(() => tenantOf(env, tenantId));
  const { version } = yield* rpc(() => tenant.abuseWorkflowSupport()).pipe(Effect.mapError((error) =>
    isMissingRpcMethod(error, "abuseWorkflowSupport")
      ? new Error("The tenant's object runs code from before abuse workflows (deferred update); retrying")
      : error,
  ));
  if (!(version >= ABUSE_WORKFLOW_VERSION)) {
    return yield* Effect.fail(new Error(`The tenant's object runs abuse workflow steps v${version}; retrying`));
  }
  return tenant;
});

function lineageOf(env: Env, lineage: string) {
  const ns = env.CAMELFS_LINEAGE_DO;
  if (!ns) throw new NonRetryableError("CAMELFS_LINEAGE_DO is not bound: VMs cannot be stopped or resumed here");
  return ns.get(ns.idFromName(lineage));
}

/** `vm_recovery_required` is final for this run (an operator resumes or force-retires the VM); anything else retries. */
function finalOrRetry(error: unknown): unknown {
  const api = extractApiError(error);
  if (api?.code === "vm_recovery_required") return new NonRetryableError(`vm_recovery_required: ${api.message}`);
  if (isMissingRpcMethod(error, "stopVmForAbuse") || isMissingRpcMethod(error, "resumeVmAfterAbuse")) {
    return new Error("The VM's lineage runs older code (deferred update); retrying");
  }
  // The code survives the step's retries in the message: the outcome names it.
  return api ? new Error(`${api.code}: ${api.message}`) : error;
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

const understoodParams = Schema.is(Schema.Struct({
  v: Schema.Literal(ABUSE_WORKFLOW_VERSION),
  tenantId: Schema.String,
  vms: Schema.Array(Schema.Unknown),
}));

const tenantStep = Effect.fn("AbuseWorkflow.tenantStep")(function*<A>(
  env: Env, tenantId: string, call: (tenant: RpcStub<TenantDO>) => PromiseLike<A>,
) {
  const tenant = yield* capableTenant(env, tenantId);
  yield* rpc(() => call(tenant));
  return { v: 1 as const };
});

const vmStep = Effect.fn("AbuseWorkflow.vmStep")(function*(
  env: Env, tenantId: string, action: "stop" | "resume", vm: AbuseWorkflowVm,
) {
  const tenant = yield* capableTenant(env, tenantId);
  yield* rpc(async () => {
    const lineage = lineageOf(env, vm.lineage);
    if (action === "stop") await lineage.stopVmForAbuse(vm.vmId);
    else await lineage.resumeVmAfterAbuse(vm.vmId);
  }).pipe(Effect.mapError(finalOrRetry));
  yield* rpc(() => action === "stop" ? tenant.abuseWorkflowVmStopped(vm.vmId) : tenant.abuseWorkflowVmResumed(vm.vmId));
  return { v: 1 as const, vmId: vm.vmId };
});

async function runAbuseWorkflow(
  env: Env, event: WorkflowEvent<AbuseStopParams | AbuseUnsuspendParams>, step: WorkflowStep,
  retries: Record<"vm" | "record", WorkflowStepConfig>, action: "stop" | "resume",
): Promise<{ v: 1; vms: AbuseVmOutcome[] }> {
  const p = event.payload;
  if (!understoodParams(p)) {
    const raw = p as { v?: unknown } | null;
    throw new NonRetryableError(`abuse workflow params v${String(raw?.v)} are not understood by this code`);
  }
  // First, as long as it takes: the tenant's object has these steps (deferred updates), so no VM step fails on that.
  await step.do("tenant capability", retries.record, () => Effect.runPromise(
    capableTenant(env, p.tenantId).pipe(Effect.as({ v: 1 as const })),
  ));
  const outcomes: AbuseVmOutcome[] = [];
  for (const vm of p.vms) {
    try {
      await step.do(`${action} vm ${vm.vmId}`, retries.vm, () => Effect.runPromise(vmStep(env, p.tenantId, action, vm)));
      outcomes.push({ vmId: vm.vmId, lineage: vm.lineage, ok: true });
    } catch (error) {
      const err = failure(error);
      outcomes.push({ vmId: vm.vmId, lineage: vm.lineage, ok: false, error: err });
      await step.do(`mark vm ${vm.vmId} for recovery`, retries.record, () => Effect.runPromise(
        tenantStep(env, p.tenantId, (tenant) => tenant.abuseWorkflowVmNeedsRecovery(vm.vmId, err.message)),
      ));
    }
  }
  // Last: the suspension lifts once every VM was tried, as the inline recovery did.
  await step.do("record outcome and alert", retries.record, () => Effect.runPromise(
    tenantStep(env, p.tenantId, (tenant) => tenant.abuseWorkflowFinished(event.instanceId, outcomes)),
  ));
  return { v: 1, vms: outcomes };
}

export class AbuseStopWorkflow extends DurableWorkflow<Env, AbuseStopParams> {
  protected readonly retries = RETRIES;

  async run(event: WorkflowEvent<AbuseStopParams>, step: WorkflowStep): Promise<{ v: 1; vms: AbuseVmOutcome[] }> {
    return runTaskWithTelemetry(this.env, "AbuseStopWorkflow.run", () =>
      runAbuseWorkflow(this.env, event, step, this.retries, "stop"));
  }
}

export class AbuseUnsuspendWorkflow extends DurableWorkflow<Env, AbuseUnsuspendParams> {
  protected readonly retries: Record<"vm" | "record", WorkflowStepConfig> = {
    ...RETRIES,
    vm: { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "10 minutes" },
  };

  async run(event: WorkflowEvent<AbuseUnsuspendParams>, step: WorkflowStep): Promise<{ v: 1; vms: AbuseVmOutcome[] }> {
    return runTaskWithTelemetry(this.env, "AbuseUnsuspendWorkflow.run", () =>
      runAbuseWorkflow(this.env, event, step, this.retries, "resume"));
  }
}
