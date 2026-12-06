import { getTenantStub } from "./tenant-rpc.ts";
import type { TenantDO } from "./tenant-do.ts";
import { ApiError, extractApiError, type Env } from "./types.ts";
import { recordCriticalSignal } from "./critical-signal.ts";
import { retry, RetryError } from "./lib/reliable.ts";

/** The input of `TenantDO.settleUsage`. `refId` is the idempotency key: TenantDO records one ledger row per refId. */
export type SettleUsageInput = Parameters<TenantDO["settleUsage"]>[0];

export const SETTLEMENT_INLINE_ATTEMPTS = 3;
const SETTLEMENT_INLINE_BACKOFF_MS = 100;

/**
 * One structured line per failed settlement attempt. Diagnostic only: ids, amounts, attempt counts and the error
 * code/message, never request bodies or transcript text.
 */
export function logSettlementFailure(fields: {
  event: "settlement_failed" | "settlement_retry_scheduled" | "settlement_stuck" | "settlement_dropped";
  source: string;
  tenantId: string;
  refId: string;
  costUsd: number;
  attempt?: number;
  nextAttemptAt?: number;
  error: unknown;
  /** Where `settlement_stuck` and `settlement_dropped` also write their unsampled point (critical-signal.ts). */
  analytics?: AnalyticsEngineDataset;
}): void {
  const api = extractApiError(fields.error);
  if (fields.event === "settlement_stuck" || fields.event === "settlement_dropped") {
    recordCriticalSignal(fields.analytics, fields.event, {
      tenantId: fields.tenantId, costUsd: fields.costUsd, detail: `${fields.source} ${fields.refId}: ${api?.code ?? (fields.error instanceof Error ? fields.error.message : String(fields.error))}`,
    });
  }
  console.error(
    JSON.stringify({
      event: fields.event,
      source: fields.source,
      tenantId: fields.tenantId,
      refId: fields.refId,
      costUsd: fields.costUsd,
      ...(fields.attempt !== undefined ? { attempt: fields.attempt } : {}),
      ...(fields.nextAttemptAt !== undefined ? { nextAttemptAt: fields.nextAttemptAt } : {}),
      errorCode: api?.code ?? (fields.error instanceof Error ? fields.error.name : "error"),
      errorMessage: (api?.message ?? (fields.error instanceof Error ? fields.error.message : String(fields.error))).slice(0, 300),
    }),
  );
}

/**
 * Settle a charge from a stateless request handler (media, decisions, `POST /v2/runs`). These handlers have no
 * Durable Object storage of their own, so the HTTP response is the terminal state: the charge is retried inline
 * with a short backoff and the request fails with `settlement_failed` (503) when TenantDO never acknowledged it.
 * The same `refId` is used on every attempt, so a late success of an earlier attempt cannot double charge.
 */
export async function settleUsageNow(
  env: Env,
  tenantId: string,
  input: SettleUsageInput,
  source: string,
  attempts = SETTLEMENT_INLINE_ATTEMPTS,
): Promise<void> {
  const tenantStub = getTenantStub(env, tenantId);
  let lastError: unknown;
  try {
    // Every error is retried, after 100 ms, then 200 ms (no jitter), with the same refId each time.
    await retry(
      async () => {
        try {
          await tenantStub.settleUsage(input);
        } catch (error) {
          lastError = error;
          throw error;
        }
      },
      {
        attempts,
        baseMs: SETTLEMENT_INLINE_BACKOFF_MS,
        maxMs: Number.MAX_SAFE_INTEGER,
        jitter: false,
        retryOn: () => true,
        label: `settle ${input.refId}`,
        onRetry: ({ attempt, error }) =>
          logSettlementFailure({ event: "settlement_retry_scheduled", source, tenantId, refId: input.refId, costUsd: input.costUsd, attempt, error }),
      },
    );
    return;
  } catch (error) {
    if (!(error instanceof RetryError)) throw error;
    logSettlementFailure({ event: "settlement_failed", source, tenantId, refId: input.refId, costUsd: input.costUsd, attempt: error.attempts, error: lastError });
  }
  const api = extractApiError(lastError);
  throw new ApiError(
    503,
    "settlement_failed",
    `Usage could not be recorded for ${input.refId}${api ? ` (${api.code})` : ""}`,
  );
}
