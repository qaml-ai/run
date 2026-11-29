import type { TenantDO } from "./tenant-do.ts";
import { ApiError, type Env, type RpcStub } from "./types.ts";

/** The stub factory is importable outside workerd; TenantDO is a type-only dependency. */
export function getTenantStub(env: Pick<Env, "TENANT_DO">, tenantId: string): RpcStub<TenantDO> {
  if (!tenantId) throw new ApiError(400, "missing_tenant", "Missing tenant identifier");
  return env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as RpcStub<TenantDO>;
}
