import type { TenantDO } from "./tenant-do.ts";
import { ApiError, extractApiError, type Env, type RpcStub } from "./types.ts";

/** Workerd names the absent method when a deferred object is still on an older release. */
export function isMissingRpcMethod(error: unknown, method?: string): boolean {
  const api = extractApiError(error);
  if (api) return api.code === "method_not_found" || api.code === "rpc_method_not_found";
  const match = error instanceof Error
    ? /RPC receiver does not implement the method ["']([^"']+)["']/i.exec(error.message)
    : null;
  return match !== null && (!method || match[1] === method);
}

/** The stub factory is importable outside workerd; TenantDO is a type-only dependency. */
export function getTenantStub(env: Pick<Env, "TENANT_DO">, tenantId: string): RpcStub<TenantDO> {
  if (!tenantId) throw new ApiError(400, "missing_tenant", "Missing tenant identifier");
  return env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as RpcStub<TenantDO>;
}
