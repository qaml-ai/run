/**
 * Money, abuse and delivery failures that must never depend on Workers Logs sampling (production keeps 10% of
 * invocations' logs). Each also writes one Analytics Engine point (`critical_signal`, errorCode = the signal), which
 * is not sampled at these volumes. The 15-minute analytics alert (`canary.ts`) pages on one of them with
 * `ops.analytics_alert`. The structured `console.error` line each call site already writes stays as it is.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { recordCamelRunAnalyticsEffect } from "./analytics.ts";

export const CRITICAL_SIGNALS = [
  "settlement_stuck",
  "settlement_dropped",
  "auto_top_up_unconfirmed",
  "auto_top_up_disputed",
  "stripe_credit_conflict",
  "abuse_alert_delivery_failed",
  "outbound_delivery_dropped",
  "auth_limiter_fail_open",
  "ops_alert_delivery_failed",
] as const;
export type CriticalSignal = (typeof CRITICAL_SIGNALS)[number];

const isCriticalSignalValue = Schema.is(Schema.Literals(CRITICAL_SIGNALS));

export function isCriticalSignal(code: string): code is CriticalSignal {
  return isCriticalSignalValue(code);
}

const recordCriticalSignalEffect = Effect.fn("CriticalSignal.record")(function*(
  analytics: AnalyticsEngineDataset | undefined,
  signal: CriticalSignal,
  fields: { tenantId?: string; agentId?: string; runId?: string; detail?: string; costUsd?: number } = {},
): Effect.fn.Return<void> {
  yield* Effect.suspend(() => recordCamelRunAnalyticsEffect(analytics, {
      event: "critical_signal",
      tenantId: fields.tenantId ?? "",
      agentId: fields.agentId ?? "",
      ...(fields.runId ? { runId: fields.runId } : {}),
      errorCode: signal,
      errorSummary: fields.detail ?? "",
      ...(fields.costUsd !== undefined ? { costUsd: fields.costUsd } : {}),
  })).pipe(Effect.catchDefect(() => {
    // recordCamelRunAnalytics already swallows write errors; this guards a bad argument.
    return Effect.void;
  }));
});

/** Never throws: a failed write must not change what the caller does. */
export function recordCriticalSignal(
  analytics: AnalyticsEngineDataset | undefined,
  signal: CriticalSignal,
  fields: { tenantId?: string; agentId?: string; runId?: string; detail?: string; costUsd?: number } = {},
): void {
  Effect.runSync(recordCriticalSignalEffect(analytics, signal, fields));
}
