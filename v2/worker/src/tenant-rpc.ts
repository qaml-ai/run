import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { BadRequestError, ConflictError, ServiceUnavailableError, fromApiError, toApiError, type DomainError } from "./effect/errors.ts";
import type { TenantDO } from "./tenant-do.ts";
import { ApiError, extractApiError, type AgentConfig, type Env, type RpcStub } from "./types.ts";
import type { AbuseStatus } from "./abuse-controls.ts";

const abuseMethods = new Set([
  "configureAbuseIdentity", "getAbuseRegistration", "getAbuseStatus", "assertAbuseAdmission", "assertAccountAccess", "admitAbuseRun",
  "admitAbuseStorage", "preserveAbuseStorage", "beginAbuseStorageWrite", "beginAbuseStorageDelete",
  "getAbuseStorageReconciliation", "reconcileAbuseStorage", "finishAbuseStorageWrite", "cancelAbuseStorageWrite",
  "beginAbuseStorageWrites", "finishAbuseStorageWrites", "cancelAbuseStorageWrites",
  "failAbuseStorageWrite", "recordAbuseStorageSize", "admitAbuseVm", "finishAbuseVm", "sampleAbuseVm",
  "suspendAbuse", "unsuspendAbuse", "raiseAbuseQuota", "resetAbuseUsage", "inventoryAbuseStorage", "consoleIdentityInventory", "forceRetireAbuseVm", "markAbuseOperator",
]);
const operatorAbuseMethods = new Set(["suspendAbuse", "unsuspendAbuse", "raiseAbuseQuota", "resetAbuseUsage", "inventoryAbuseStorage", "consoleIdentityInventory", "forceRetireAbuseVm", "markAbuseOperator"]);

/** Workerd names the absent method when a deferred object is still on an older release. */
export function isMissingRpcMethod(error: unknown, method: string): boolean {
  const api = extractApiError(error);
  if (api) return api.code === "method_not_found" || api.code === "rpc_method_not_found";
  return error instanceof Error && new RegExp(`RPC receiver does not implement the method ["']${method}["']`, "i").test(error.message);
}

export function unavailableAbuseStatus(): AbuseStatus {
  return {
    verified: null, provider: null, eligible: false, exemption: "unavailable", anomalyEligible: false, suspended: false,
    suspensionKind: null, suspensionEnforced: false, reason: null, suspendedAt: null, autoSuspendMode: "log",
    usage: { day: new Date().toISOString().slice(0, 10), runs: 0, vmMinutes: 0, r2Bytes: 0 },
    quotas: { runsPerDay: 200, vmMinutesPerDay: 60, r2Bytes: 1024 ** 3 }, overrides: null, alerts: [],
  };
}

class TenantRpcFailure extends Schema.TaggedError<TenantRpcFailure>()("TenantRpcFailure", {
  cause: Schema.Unknown,
  absent: Schema.Boolean,
}) {}

const run = <A>(effect: Effect.Effect<A, DomainError | TenantRpcFailure>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.mapError((error) =>
    error._tag === "TenantRpcFailure" ? error.cause : toApiError(error))));

const recoverTenantRpc = Effect.fn("TenantRpc.recover")(function*(
  failure: TenantRpcFailure, tenantId: string, property: string, agentUsage: boolean,
) {
  const api = extractApiError(failure.cause);
  const message = api?.message ?? (failure.cause instanceof Error ? failure.cause.message : "");
  const knownMissing = failure.absent || api?.code === "method_not_found" || api?.code === "rpc_method_not_found";
  const namedRpcMissing = new RegExp(`RPC receiver does not implement the method ["']${property}["']`, "i").test(message);
  if (agentUsage) {
    if (knownMissing || (!api && namedRpcMissing)) {
      return yield* new ServiceUnavailableError({
        code: "usage_by_agent_unavailable",
        message: "Spend by agent isn't available on this account yet. Try again later today.",
      });
    }
    return yield* failure;
  }
  // Structured backend failures are not evidence of an old TenantDO.
  // Workerd's native missing-RPC error names the requested method.
  const operator = operatorAbuseMethods.has(property);
  const missing = knownMissing || (operator
    ? !api && namedRpcMissing
    : /no such method|unknown method|not a function|not implemented|does not implement|method.*(?:not found|does not exist)/i.test(message));
  if (!missing && api && (operator || (api.status >= 400 && api.status < 500))) {
    return yield* fromApiError(new ApiError(api.status, api.code, api.message));
  }
  if (operator && !missing) return yield* failure;
  console.warn({ event: "abuse_rpc_fail_open", tenantId, method: property });
  if (operator) {
    return yield* new ConflictError({
      code: "abuse_upgrade_pending",
      message: "Abuse controls are temporarily unavailable for this account. Retry after its Durable Object upgrades.",
    });
  }
  if (property === "getAbuseStatus" || property === "sampleAbuseVm") return unavailableAbuseStatus();
  if (property === "beginAbuseStorageWrite" || property === "beginAbuseStorageDelete") return "";
  if (property === "beginAbuseStorageWrites") return [];
  if (property === "getAbuseStorageReconciliation") return { revision: 0, pending: true };
  if (property === "reconcileAbuseStorage") return false;
  return undefined;
});

const callTenantRpc = Effect.fn("TenantRpc.call")(function*(
  target: RpcStub<TenantDO>, property: string, args: unknown[],
) {
  let absent = false;
  return yield* Effect.tryPromise({
    try: async () => {
      const method = Reflect.get(target, property, target);
      if (typeof method !== "function") {
        absent = true;
        throw new Error("Tenant method unavailable");
      }
      return Reflect.apply(method, target, args);
    },
    catch: (cause) => new TenantRpcFailure({ cause, absent }),
  });
});

/** Deferred DO updates may serve old code. Admission and metering fail open
 * through that skew; explicit operator mutations never pretend to succeed. */
export function compatibleTenantStub(stub: RpcStub<TenantDO>, tenantId: string): RpcStub<TenantDO> {
  return new Proxy(stub, {
    get(target, property) {
      const agentUsage = property === "getUsageByAgent" || property === "getAgentUsageDays";
      if (typeof property !== "string" || (!agentUsage && !abuseMethods.has(property))) {
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, target, args) : value;
      }
      return (...args: unknown[]) => run(callTenantRpc(target, property, args).pipe(
        Effect.catchTag("TenantRpcFailure", (failure) => recoverTenantRpc(failure, tenantId, property, agentUsage)),
      ));
    },
  });
}

/** The stub factory is importable outside workerd; TenantDO is a type-only dependency. */
export function getTenantStub(env: Pick<Env, "TENANT_DO">, tenantId: string): RpcStub<TenantDO> {
  if (!tenantId) throw toApiError(new BadRequestError({ code: "missing_tenant", message: "Missing tenant identifier" }));
  return compatibleTenantStub(env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as RpcStub<TenantDO>,tenantId);
}

const correctSnapshot = Effect.fn("TenantRpc.correctDefaultModelSnapshot")(function*(tenant: RpcStub<TenantDO>, stored: AgentConfig) {
  if (stored.model === "camelrun/default") return undefined;
  yield* Effect.tryPromise({
    try: () => tenant.updateAgentModel(stored.id, stored.model, stored.updatedAt, stored.keyScope ?? null),
    catch: (cause) => new TenantRpcFailure({ cause, absent: false }),
  });
  return stored.model;
});

/** An older AgentDO ignores followsDefault and stores the concrete fallback. Keep its index entry in sync. */
export function correctDefaultModelSnapshot(tenant: RpcStub<TenantDO>, stored: AgentConfig) {
  return run(correctSnapshot(tenant, stored));
}
