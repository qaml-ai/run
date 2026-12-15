import type { TenantDO } from "./tenant-do.ts";
import { apiError } from "./lib/error-codes.ts";
import { retryWhileTenantBindingPending, tenantBindingPendingError } from "./lib/transfer-window.ts";
import { ApiError, isMissingRpcMethod, type Env, type RpcStub } from "./types.ts";

export { isMissingRpcMethod };

/** Runs a TenantDO RPC and converts a missing-method error during deferred rollout into `do_update_pending`. */
export async function callTenantRpcOrPending<T>(
  method: string,
  fn: () => Promise<T>,
  label = "Tenant service",
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isMissingRpcMethod(err, method)) {
      throw apiError("do_update_pending", `${label} is updating; retry in a moment`);
    }
    throw err;
  }
}

/** Direct TenantDO stub without transfer-window retry (for tests and rehearsal A/B comparisons). */
export function getRawTenantStub(env: Pick<Env, "TENANT_DO">, tenantId: string): RpcStub<TenantDO> {
  if (!tenantId) throw new ApiError(400, "missing_tenant", "Missing tenant identifier");
  if (!env.TENANT_DO) throw tenantBindingPendingError();
  return env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as RpcStub<TenantDO>;
}

/**
 * TenantDO RPC stub with transfer-window resilience (`lib/transfer-window.ts`): if a TenantDO wakes during a
 * script transfer on a version missing its TENANT_DO binding (or aborts itself via `ctx.abort` to pick up the newest
 * version), each RPC method call retries with a fresh stub and bounded backoff (up to 30 s).
 *
 * The stub factory is importable outside workerd; TenantDO is a type-only dependency.
 */
export function getTenantStub(env: Pick<Env, "TENANT_DO">, tenantId: string): RpcStub<TenantDO> {
  if (!tenantId) throw new ApiError(400, "missing_tenant", "Missing tenant identifier");
  if (!env.TENANT_DO) throw tenantBindingPendingError();
  const id = env.TENANT_DO.idFromName(tenantId);
  let stub = env.TENANT_DO.get(id);
  return new Proxy({} as RpcStub<TenantDO>, {
    get(_target, prop) {
      if (prop === "then" || prop === "catch" || prop === "finally" || typeof prop === "symbol") return undefined;
      const value = (stub as unknown as Record<string, unknown>)[prop];
      if (typeof value !== "function") return value;
      return (...args: unknown[]) =>
        retryWhileTenantBindingPending(
          (attempt) => {
            if (attempt > 1) stub = env.TENANT_DO.get(id);
            return Promise.resolve(
              (stub as unknown as Record<string, (...a: unknown[]) => unknown>)[prop]!(...args),
            );
          },
          { label: prop },
        );
    },
  });
}
