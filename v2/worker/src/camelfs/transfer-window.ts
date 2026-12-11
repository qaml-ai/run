// DO transfer-window guards for CamelfsLineageDO and CamelfsContainerDO (docs/operations/do-script-split-runbook.md).
import {
  isTransferBindingPending,
  refuseTransferBindingPending,
  retryWhileTransferBindingPending,
  TRANSFER_ABORT_DELAY_MS,
  transferBindingDelayMs,
  type TransferRetryOptions,
} from "../lib/transfer-window.ts";
import { ApiError, type Env } from "../types.ts";

export const BINDING_PENDING_CODE = "camelfs_binding_pending";
export const ABORT_DELAY_MS = TRANSFER_ABORT_DELAY_MS;
export const BINDING_PENDING_RETRY_BUDGET_MS = 60_000;
const CAMELFS_SPEC = { code: BINDING_PENDING_CODE, subject: "camelFS", defaultBudgetMs: BINDING_PENDING_RETRY_BUDGET_MS, baseDelayMs: 500, maxDelayMs: 8_000 };

type BindingEnv = Pick<Env, "CAMELFS_CONTAINER_URL" | "CAMELFS_LINEAGE_DO" | "CAMELFS_CONTAINER_DO">;
export const lineageBindingPending = (env: BindingEnv): boolean => !env.CAMELFS_CONTAINER_URL && !env.CAMELFS_LINEAGE_DO;
export const containerBindingPending = (env: BindingEnv): boolean => !env.CAMELFS_CONTAINER_URL && !env.CAMELFS_CONTAINER_DO;
export const isBindingPending = (err: unknown): boolean => isTransferBindingPending(err, BINDING_PENDING_CODE);
export const bindingPendingDelayMs = (attempt: number): number => transferBindingDelayMs(attempt, 500, 8_000);

export function bindingPendingError(kind: "lineage" | "container"): ApiError {
  return new ApiError(
    503,
    BINDING_PENDING_CODE,
    `This camelFS ${kind} object runs a Worker version without its Durable Object bindings (a script transfer in progress); retry in a few seconds`,
  );
}

export function refuseBindingPending(
  ctx: Pick<DurableObjectState, "abort" | "waitUntil">,
  kind: "lineage" | "container",
  state: { abortScheduled?: boolean },
  where: string,
  schedule: (fn: () => void, ms: number) => unknown = setTimeout,
): never {
  return refuseTransferBindingPending(ctx, state, {
    event: BINDING_PENDING_CODE,
    fields: { kind, where },
    abortReason: `${BINDING_PENDING_CODE}: ${kind} object reset to pick up the newest Worker version`,
    error: () => bindingPendingError(kind),
  }, schedule);
}

export const retryWhileBindingPending = <T>(work: () => Promise<T>, opts?: TransferRetryOptions): Promise<T> =>
  retryWhileTransferBindingPending(() => work(), CAMELFS_SPEC, opts);
