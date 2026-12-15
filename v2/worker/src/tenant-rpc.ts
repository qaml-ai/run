import type { TenantDO } from "./tenant-do.ts";
import { apiError } from "./lib/error-codes.ts";
import { retryWhileTenantBindingPending, tenantBindingPendingError } from "./lib/transfer-window.ts";
import { ApiError, extractApiError, type Env, type RpcStub } from "./types.ts";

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

/** For optional reads only, after callTenantRpcOrPending has matched the missing method. */
export function omitWhileUpdating(error: unknown): undefined {
  const api = extractApiError(error);
  if (api?.status === 503 && (api.code === "do_update_pending" || api.code === "updating")) return undefined;
  throw error;
}

/** Workerd names the absent method when a deferred object is still on an older release. */
export function isMissingRpcMethod(error: unknown, method?: string): boolean {
  const api = extractApiError(error);
  if (api) return api.code === "method_not_found" || api.code === "rpc_method_not_found";
  const match = error instanceof Error
    ? /RPC receiver does not implement the method ["']([^"']+)["']/i.exec(error.message)
    : null;
  return match !== null && (!method || match[1] === method);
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
