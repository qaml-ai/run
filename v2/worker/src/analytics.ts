export type CamelRunAnalyticsEventName =
  | "run_completed"
  | "run_failed"
  | "run_cancelled"
  | "run_report_flush"
  | "model_stream_error"
  | "poisoned_image_quarantined"
  | "model_reasoning_retry"
  | "model_cost_unresolved"
  | "agent_created"
  | "pi_recovery_crash_loop"
  | "alarm_job_failing"
  | "alarm_job_dropped"
  | "browser_ms_unreported"
  | "canary_check"
  /** A 402 monthly_cap_exceeded or insufficient_credits: agentId is `funding:<surface>`, errorCode the code. */
  | "funding_blocked"
  /** A workspace VM boot: status is its warm-pool result (hit, miss, off) or `reused`; durationMs is the boot's total. */
  | "vm_boot";

export type CamelRunAnalyticsStatus =
  | "completed" | "failed" | "cancelled" | "error" | "quarantined" | "created"
  | "hit" | "miss" | "off" | "reused" | "limited" | "environment" | "sized" | "blocked";

export interface CamelRunAnalyticsEvent {
  event: CamelRunAnalyticsEventName;
  tenantId: string;
  agentId: string;
  runId?: string;
  status?: CamelRunAnalyticsStatus;
  model?: string;
  errorCode?: string;
  errorSummary?: string;
  definitionSlug?: string;
  billingMode?: "byok" | "platform" | "";
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  vmMs?: number;
  agentMs?: number;
  toolCallCount?: number;
  filesChangedCount?: number;
  imageCount?: number;
  /** run_report_flush: the reports in the call, in double12. An event has this or phaseMs, not both. */
  itemCount?: number;
  /** Extra doubles after double11, for events with their own phase split (vm_boot; see logVmBoot). At most 9. */
  phaseMs?: number[];
}

const STATUS_BY_EVENT: Record<CamelRunAnalyticsEventName, CamelRunAnalyticsStatus> = {
  run_completed: "completed",
  run_failed: "failed",
  run_cancelled: "cancelled",
  run_report_flush: "completed",
  model_stream_error: "error",
  poisoned_image_quarantined: "quarantined",
  model_reasoning_retry: "error",
  model_cost_unresolved: "error",
  agent_created: "created",
  pi_recovery_crash_loop: "error",
  alarm_job_failing: "error",
  alarm_job_dropped: "error",
  browser_ms_unreported: "error",
  canary_check: "completed",
  funding_blocked: "blocked",
  vm_boot: "miss",
};

/** Clip complete Unicode characters to a UTF-8 byte budget, including the 96-byte index limit. */
function clipUtf8(value: string | undefined, maxBytes: number): string {
  let clipped = "";
  let bytes = 0;
  for (const character of value ?? "") {
    const codePoint = character.codePointAt(0)!;
    const size = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes + size > maxBytes) break;
    bytes += size;
    clipped += character;
  }
  return clipped;
}

/** Bearer tokens, database URLs, URL credentials, `sk-` keys and email addresses. Shared with ops transcript reads. */
export function redactSecretText(msg: string): string {
  return msg
    .replace(/\bBearer\s+[^\s,;"'<>]+/gi, "Bearer [redacted]")
    .replace(/\bpostgres(?:ql)?:\/\/[^\s"'<>]+/gi, "[redacted]")
    .replace(/\bhttps?:\/\/[^\s/?#]*:[^\s/?#]*@[^\s"'<>]+/gi, "[redacted]")
    .replace(/\bsk-[a-z0-9_-]+/gi, "[redacted]")
    .replace(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, "[redacted]");
}

/** Redact before clipping so a truncated credential can never escape redaction. */
export function sanitizeAnalyticsError(msg: string | undefined): string {
  const redacted = redactSecretText(msg ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ");
  let summary = "";
  let characters = 0;
  for (const character of redacted) {
    if (characters++ === 240) break;
    summary += character;
  }
  return summary;
}

function finite(value: number | undefined): number {
  return Number.isFinite(value) ? value! : 0;
}

/**
 * Fixed Analytics Engine schema. Keep these positions stable for SQL queries.
 * index1: tenantId (96 UTF-8 bytes).
 * blob1..10: event, tenantId, agentId, runId, status, model, errorCode,
 *            sanitized errorSummary, definitionSlug, billingMode.
 * double1..11: durationMs, inputTokens, outputTokens, cacheReadTokens,
 *              cacheWriteTokens, costUsd, vmMs, toolCallCount,
 *              filesChangedCount, imageCount, agentMs.
 * double12..20: event-specific. run_report_flush: double12 = itemCount (reports in the call). vm_boot: phaseMs
 *               (see logVmBoot).
 * String limits below are UTF-8 bytes except errorSummary (240 Unicode
 * characters, at most 960 bytes). The full blob payload is under 1.8 KiB.
 */
export function recordCamelRunAnalytics(
  analytics: AnalyticsEngineDataset | undefined,
  input: CamelRunAnalyticsEvent,
): void {
  if (!analytics) return;
  try {
    const tenantId = clipUtf8(input.tenantId, 96);
    analytics.writeDataPoint({
      indexes: [tenantId],
      blobs: [
        input.event,
        tenantId,
        clipUtf8(input.agentId, 96),
        clipUtf8(input.runId, 96),
        clipUtf8(input.status ?? STATUS_BY_EVENT[input.event], 32),
        clipUtf8(input.model, 128),
        clipUtf8(input.errorCode, 64),
        sanitizeAnalyticsError(input.errorSummary),
        clipUtf8(input.definitionSlug, 96),
        clipUtf8(input.billingMode, 32),
      ],
      doubles: [
        finite(input.durationMs),
        finite(input.inputTokens),
        finite(input.outputTokens),
        finite(input.cacheReadTokens),
        finite(input.cacheWriteTokens),
        finite(input.costUsd),
        finite(input.vmMs),
        finite(input.toolCallCount),
        finite(input.filesChangedCount),
        finite(input.imageCount),
        finite(input.agentMs),
        ...(input.itemCount !== undefined
          ? [finite(input.itemCount)]
          : (input.phaseMs ?? []).slice(0, 9).map((v) => finite(v))),
      ],
    });
  } catch {
    // Analytics is best-effort and must never affect execution or settlement.
  }
}
