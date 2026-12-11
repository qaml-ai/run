// DO transfer-window guards for TenantDO (docs/operations/tenant-do-split-runbook.md).
import {
  isTransferBindingPending,
  refuseTransferBindingPending,
  retryWhileTransferBindingPending,
  TRANSFER_ABORT_DELAY_MS,
  transferBindingDelayMs,
  type TransferRetryOptions,
} from "../lib/transfer-window.ts";
import { ApiError, type Env } from "../types.ts";

export const TENANT_BINDING_PENDING_CODE = "tenant_binding_pending";
export const TENANT_ABORT_DELAY_MS = TRANSFER_ABORT_DELAY_MS;
export const TENANT_BINDING_PENDING_RETRY_BUDGET_MS = 30_000;
const TENANT_SPEC = { code: TENANT_BINDING_PENDING_CODE, subject: "TenantDO", defaultBudgetMs: TENANT_BINDING_PENDING_RETRY_BUDGET_MS, baseDelayMs: 250, maxDelayMs: 4_000 };

export const tenantBindingPending = (env: Pick<Env, "TENANT_DO">): boolean => !env.TENANT_DO;
export const isTenantBindingPending = (err: unknown): boolean => isTransferBindingPending(err, TENANT_BINDING_PENDING_CODE);
export const tenantBindingPendingDelayMs = (attempt: number): number => transferBindingDelayMs(attempt, 250, 4_000);

export function tenantBindingPendingError(): ApiError {
  return new ApiError(
    503,
    TENANT_BINDING_PENDING_CODE,
    "This TenantDO object runs a Worker version without its TENANT_DO binding (a script transfer in progress); retry in a few seconds",
  );
}

export function refuseTenantBindingPending(
  ctx: Pick<DurableObjectState, "abort" | "waitUntil">,
  state: { abortScheduled?: boolean },
  where: string,
  schedule: (fn: () => void, ms: number) => unknown = setTimeout,
): never {
  return refuseTransferBindingPending(ctx, state, {
    event: TENANT_BINDING_PENDING_CODE,
    fields: { where },
    abortReason: `${TENANT_BINDING_PENDING_CODE}: tenant object reset to pick up the newest Worker version`,
    error: tenantBindingPendingError,
  }, schedule);
}

export const retryWhileTenantBindingPending = <T>(work: (attempt: number) => Promise<T>, opts?: TransferRetryOptions): Promise<T> =>
  retryWhileTransferBindingPending(work, TENANT_SPEC, opts);
