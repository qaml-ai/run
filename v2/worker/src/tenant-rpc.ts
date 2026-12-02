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

/** Deferred DO updates may serve old code. Admission and metering fail open
 * through that skew; explicit operator mutations never pretend to succeed. */
export function compatibleTenantStub(stub: RpcStub<TenantDO>, tenantId: string): RpcStub<TenantDO> {
  return new Proxy(stub, {
    get(target, property, receiver) {
      const agentUsage = property === "getUsageByAgent" || property === "getAgentUsageDays";
      if(typeof property!=="string" || (!agentUsage && !abuseMethods.has(property))) {
        const value=Reflect.get(target,property,target);
        return typeof value==="function"?(...args:unknown[])=>Reflect.apply(value,target,args):value;
      }
      return async (...args:unknown[])=>{
        let absent=false;
        try {
          const method=Reflect.get(target,property,target);
          if(typeof method!=="function") { absent=true; throw new Error("Tenant method unavailable"); }
          return await Reflect.apply(method,target,args);
        } catch(error) {
          const api=extractApiError(error);
          const message=api?.message??(error instanceof Error?error.message:"");
          const knownMissing=absent || api?.code==="method_not_found" || api?.code==="rpc_method_not_found";
          const namedRpcMissing=new RegExp(`RPC receiver does not implement the method ["']${property}["']`,"i").test(message);
          if (agentUsage) {
            if (knownMissing || (!api && namedRpcMissing)) {
              throw new ApiError(503, "usage_by_agent_unavailable", "Spend by agent isn't available on this account yet. Try again later today.");
            }
            throw error;
          }
          // Structured backend failures are not evidence of an old TenantDO.
          // Workerd's native missing-RPC error names the requested method.
          const missing=knownMissing || (operatorAbuseMethods.has(property)
            ? !api && namedRpcMissing
            : /no such method|unknown method|not a function|not implemented|does not implement|method.*(?:not found|does not exist)/i.test(message));
          if(operatorAbuseMethods.has(property) && !missing) {
            if(api) throw new ApiError(api.status,api.code,api.message);
            throw error;
          }
          if(api && api.status>=400 && api.status<500 && !missing) throw new ApiError(api.status,api.code,api.message);
          console.warn({event:"abuse_rpc_fail_open",tenantId,method:property});
          if(operatorAbuseMethods.has(property)) throw new ApiError(409,"abuse_upgrade_pending","Abuse controls are temporarily unavailable for this account. Retry after its Durable Object upgrades.");
          if(property==="getAbuseStatus" || property==="sampleAbuseVm") return unavailableAbuseStatus();
          if(property==="getAbuseRegistration") return undefined;
          if(property==="beginAbuseStorageWrite" || property==="beginAbuseStorageDelete") return "";
          if(property==="beginAbuseStorageWrites") return [];
          if(property==="getAbuseStorageReconciliation") return {revision:0,pending:true};
          if(property==="reconcileAbuseStorage") return false;
          return undefined;
        }
      };
    },
  });
}

/** The stub factory is importable outside workerd; TenantDO is a type-only dependency. */
export function getTenantStub(env: Pick<Env, "TENANT_DO">, tenantId: string): RpcStub<TenantDO> {
  if (!tenantId) throw new ApiError(400, "missing_tenant", "Missing tenant identifier");
  return compatibleTenantStub(env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as RpcStub<TenantDO>,tenantId);
}

/** An older AgentDO ignores followsDefault and stores the concrete fallback. Keep its index entry in sync. */
export async function correctDefaultModelSnapshot(tenant: RpcStub<TenantDO>, indexedModel: string, stored: AgentConfig) {
  if (indexedModel === "camelrun/default" && stored.model !== indexedModel) {
    await tenant.updateAgentModel(stored.id, stored.model, stored.updatedAt, stored.keyScope ?? null);
    return stored.model;
  }
}
