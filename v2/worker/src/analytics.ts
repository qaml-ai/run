import type { Pipeline } from "cloudflare:pipelines";
import { redactSecretPatterns } from "./lib/secret-patterns.ts";
import { buildErrorRecord } from "./observability/records.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import type { VmBootSource } from "./types.ts";

export type CamelRunAnalyticsEventName =
  | "admission_event"
  | "run_indexed" | "goal_hit" | "customer_event"
  | "run_completed"
  | "run_failed"
  | "run_cancelled"
  | "run_report_flush"
  | "model_stream_error"
  | "blank_stop_decision"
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
  | "stripe_reversal_unmatched"
  | "stripe_dispute_reinstated"
  /** An events-queue message ran out of retries and reached the dead-letter queue: errorCode is its kind or event type. */
  | "event_dead_lettered"
  /** A money, abuse or delivery failure that must not depend on log sampling (critical-signal.ts): errorCode names it. */
  | "critical_signal"
  /**
   * A workspace VM boot (not a reuse): status cold, limited or environment, or failed (errorCode the error's code);
   * durationMs is the boot's total; model (blob6) what the container started from: image or environment (an
   * environment's snapshot). Points from 2026-12-03 until the base snapshot's removal could also say base_snapshot.
   */
  | "vm_boot"
  /** A Basin Pipelines send of the long-term copy failed (`ANALYTICS_PIPELINE`); errorSummary is the error. */
  | "analytics_pipeline_failed"
  /**
   * One request to a vendor facade (`compat/request-analytics.ts`): agentId is the vendor (anthropic, openai), runId
   * the method, status the HTTP status, model the route template, errorCode and errorSummary the error code and a
   * not-supported reason, durationMs the latency to the response's headers, httpStatus (double12) the status again.
   */
  | "compat_request"
  /**
   * What a Managed Agents import dry run found not ready (`compat/anthropic/import-report.ts`), one point per kind:
   * agentId the vendor, model the kind (`item:<kind>`, `tool:<kind>`, `model:<anthropic model>`), status
   * needs_action, skipped or dropped, itemCount (double12) how many.
   */
  | "compat_import_gap"
  /**
   * What the customer did after a finished run (`run-followup.ts`, allowlisted tenants only): status the class
   * (accepted, regretted, abandoned), errorCode the run's own status, definitionSlug live or backfill, durationMs the
   * gap to the next run (-1: none), phaseMs similarity (-1: none) then reask, correction, steered, cancelled,
   * config_edit, deleted, terminal, automated as 0 or 1. Counts only: no prompt or answer text.
   */
  | "run_followup"
  /**
   * A camelFS Durable Object constructed (`lib/isolate-first.ts`): agentId is the class (`lineage` or `container`),
   * blob17 isolateFirst (`true` when it was the first camelFS object this isolate constructed: its first call loaded the script).
   * One point per object activation; the share of a class's calls that hit a cold object is these points over the
   * class's requests (Durable Object invocations in GraphQL Analytics). No tenant, lineage or object id.
   */
  | "camelfs_do_activation"
  /**
   * A TenantDO or SignupGuardDO Durable Object constructed (`lib/isolate-first.ts`): agentId is the class (`tenant` or
   * `signup_guard`), blob17 isolateFirst (`true` when it was the first split DO this isolate constructed: its first
   * call loaded the script), blob18 `true`. One point per object activation; no tenant or object id.
   */
  | "tenant_do_activation"
  /**
   * New-account funnel (`funnel-analytics.ts`). account_signed_up: a new self-serve account, agentId
   * `signup:<google|github|email>`, errorCode the starter-credit outcome, definitionSlug the signup ref slug.
   * signup_refused: a console signup refused before an account existed (tenantId ""), errorCode the API error code,
   * status and double12 the HTTP status.
   */
  | "team_invite_created"
  | "team_member_removed"
  | "team_member_joined"
  /**
   * A proxied credential's placeholder on an HTTPS request through the egress gateway (credentials/resolver.ts):
   * agentId the credential key (or record id), runId the record id, status injected / host_not_allowed /
   * location_not_allowed, model the host (`<disallowed>` when the credential does not allow it), errorCode the
   * location (header, basic, query, body), definitionSlug the HTTP method. Never a value or a URL query.
   */
  | "credential_injection"
  | "account_signed_up"
  | "signup_refused"
  /** First run with the tenant's own key: agentId `credential:api_key` or `credential:agent_token`, durationMs since signup (-1 if unknown). */
  | "first_api_key_run"
  /**
   * Console onboarding: tenantId and agentId (member account id or "") from auth, runId the visit, status the
   * event type, model the target, errorCode the option, definitionSlug the flow. durationMs since signup (-1 if
   * unknown), phaseMs (double12..14) the numeric value, ms since the first event in the visit and progress.
   */
  | "onboarding_event"
  /** Tokens issued at /oauth/token: agentId `mcp_client:<kind>`, runId the grant ID, errorCode the grant_type. */
  | "oauth_token_issued"
  /**
   * One hosted MCP JSON-RPC message (`/mcp`, `/v2/mcp`, `/v2/agents/:id/mcp`): agentId `mcp:tenant` or `mcp:agent`,
   * runId the method ("" when authentication failed before the body was read), model the tool name of a tools/call,
   * status and double12 the HTTP status, errorCode the credential (oauth, api_key, agent_token, bearer, none),
   * definitionSlug the OAuth client kind. tenantId "" when unauthenticated. No arguments or results.
   */
  | "mcp_request"
  /**
   * Short-lived repository token lifecycle: agentId `repo:<repoId>`, runId the token id (`rtok_...`, never the secret),
   * model the token mode (`read` or `write`) on mint, durationMs the requested TTL in ms on mint.
   */
  | "repo_token_minted"
  | "repo_token_revoked"
  /** Deterministic codemode workflow/tool replay refused after runtime or prelude skew (`A-H2`). */
  | "codemode_resume_incompatible_total";

export type CamelRunAnalyticsStatus =
  | (typeof import("../../shared/onboarding-events.ts").ONBOARDING_TYPES)[number]
  | import("./admission-events.ts").AdmissionKind | "recorded" | "hit"
  | "completed" | "failed" | "cancelled" | "error" | "quarantined" | "created"
  | "cold" | "limited" | "environment" | "blocked"
  /** compat_request: the HTTP status. */
  | `${number}`
  /** compat_import_gap: the not-ready items' status. */
  | "needs_action" | "skipped" | "dropped"
  /** run_followup: the run's class. */
  | "accepted" | "regretted" | "abandoned"
  /** credential_injection: what the gateway did with the placeholder. */
  | "injected" | "host_not_allowed" | "location_not_allowed";

export interface CamelRunAnalyticsEvent {
  event: CamelRunAnalyticsEventName;
  tenantId: string;
  agentId: string;
  runId?: string;
  status?: CamelRunAnalyticsStatus;
  model?: string;
  errorCode?: string;
  errorSummary?: string;
  configHash?: string;
  definitionSlug?: string;
  billingMode?: "byok" | "platform" | "";
  /** mcp_request only: the MCP protocol version, in blob10 (where run events keep billingMode). */
  protocolVersion?: string;
  /** Stripe reconciliation points use AE blobs 11–14 for the event ID, type, PaymentIntent ID and refund/dispute ID. */
  stripeWebhook?: { eventId?: string; eventType: string; paymentIntentId?: string; objectId?: string };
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
  /** compat_request: the HTTP status, in double12. */
  httpStatus?: number;
  /** Extra doubles after double11, for events with their own phase split (vm_boot; see logVmBoot). At most 9. */
  phaseMs?: number[];
  /**
   * Speed (`SPEED_EVENTS` only; RunUsage spreads them in): double12..15 and blob15..16, see recordCamelRunAnalytics.
   * firstToolMs and firstTokenMs absent: the run never got there (written as -1).
   */
  vmBootMs?: number;
  environmentWaitMs?: number;
  firstToolMs?: number;
  firstTokenMs?: number;
  vmBootSource?: VmBootSource;
  vmMsByInstanceType?: Partial<Record<string, number>>;
  /**
   * camelFS Durable Object points (camelfs_do_activation, vm_boot): blob17 isolateFirst, blob18 objectFirst, as
   * `true` or `false` (blob11..16 are "" on these points). See lib/isolate-first.ts.
   */
  isolateFirst?: boolean;
  objectFirst?: boolean;
  /** Iceberg only. Never appended to Analytics Engine blobs. */
  actor?: string;
  userId?: string;
  goalSlug?: string;
  goalSource?: string;
  goalHits?: string;
  eventName?: string;
  eventId?: string;
  eventProperties?: string;
}

/** Terminal run events, which carry the speed columns (double12..15, blob15..16). */
export const SPEED_EVENTS: ReadonlySet<CamelRunAnalyticsEventName> = new Set(["run_completed", "run_failed", "run_cancelled"]);

/** blob15 of a run event that ran no command. Never empty, so `blob15 != ''` selects rows with the speed columns. */
export const NO_VM_BOOT_SOURCE = "none";

/** The instance type that ran most of the run's VM time (blob16), or "" when it ran none. */
export function runSandboxSize(vmMsByInstanceType: Partial<Record<string, number>> | undefined): string {
  let best = "";
  let bestMs = 0;
  for (const [size, ms] of Object.entries(vmMsByInstanceType ?? {})) {
    if (typeof ms === "number" && ms > bestMs) {
      best = size;
      bestMs = ms;
    }
  }
  return best;
}

function msOrNone(value: number | undefined): number {
  return Number.isFinite(value) && value! >= 0 ? value! : -1;
}

const STATUS_BY_EVENT: Record<CamelRunAnalyticsEventName, CamelRunAnalyticsStatus> = {
  admission_event: "recorded",
  run_indexed: "completed",
  goal_hit: "hit",
  customer_event: "recorded",
  run_completed: "completed",
  run_failed: "failed",
  run_cancelled: "cancelled",
  run_report_flush: "completed",
  model_stream_error: "error",
  blank_stop_decision: "recorded",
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
  stripe_reversal_unmatched: "error",
  stripe_dispute_reinstated: "completed",
  vm_boot: "cold",
  analytics_pipeline_failed: "error",
  event_dead_lettered: "error",
  critical_signal: "error",
  compat_request: "200",
  compat_import_gap: "needs_action",
  run_followup: "accepted",
  camelfs_do_activation: "created",
  tenant_do_activation: "created",
  team_invite_created: "created",
  team_member_removed: "completed",
  team_member_joined: "accepted",
  credential_injection: "injected",
  account_signed_up: "created",
  first_api_key_run: "created",
  onboarding_event: "view",
  signup_refused: "blocked",
  oauth_token_issued: "created",
  mcp_request: "200",
  repo_token_minted: "created",
  repo_token_revoked: "completed",
  codemode_resume_incompatible_total: "error",
};

/** Clip complete Unicode characters to a UTF-8 byte budget, including the 96-byte index limit. */
function clipUtf8(value: string | undefined, maxBytes: number): string {
  if (!value) return "";
  if (value.length * 3 <= maxBytes) return value;
  let bytes = 0;
  let end = 0;
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    const size = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += character.length;
  }
  return end === value.length ? value : value.slice(0, end);
}

/** Bearer tokens, database URLs, URL credentials, `sk-` keys and email addresses. Shared with ops transcript reads. */
export function redactSecretText(msg: string): string {
  return redactSecretPatterns(msg, { preserveCrLive: true }).replace(
    /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/gi,
    "[redacted]",
  );
}

/** Redact before clipping so a truncated credential can never escape redaction. */
export function sanitizeAnalyticsError(msg: string | undefined): string {
  if (!msg) return "";
  const redacted = scrubAnalyticsText(msg);
  if (redacted.length <= 240) return redacted;
  let characters = 0;
  let end = 0;
  for (const character of redacted) {
    if (characters++ === 240) break;
    end += character.length;
  }
  return end === redacted.length ? redacted : redacted.slice(0, end);
}

function scrubAnalyticsText(msg: string): string {
  return redactSecretText(msg)
    .replace(/\bcr_live_[A-Za-z0-9_.-]+\b/g, "[redacted]")
    .replace(/[\u0000-\u001f\u007f]/g, " ");
}

function boolBlob(value: boolean | undefined): string {
  return value === undefined ? "" : value ? "true" : "false";
}

function finite(value: number | undefined): number {
  return Number.isFinite(value) ? value! : 0;
}

/**
 * Where a point goes: the Analytics Engine dataset (`ANALYTICS`, 3 months of retention) and, when
 * `ANALYTICS_PIPELINE_ENABLED=true` and the stream is bound, the same point to Basin Pipelines (`ANALYTICS_PIPELINE`),
 * which a pipeline writes into an Iceberg table in R2 (Basin Catalog) for as long as we keep it. Callers pass their
 * `env`; passing the dataset alone (older callers, tests) writes Analytics Engine only.
 */
export interface AnalyticsSinks {
  ANALYTICS?: AnalyticsEngineDataset;
  ANALYTICS_PIPELINE?: Pipeline<CamelRunAnalyticsRecord>;
  ANALYTICS_CALLS_PIPELINE?: Pipeline<import("./observability/records.ts").CallAnalyticsRecord>;
  ANALYTICS_ERRORS_PIPELINE?: Pipeline<import("./observability/records.ts").ErrorAnalyticsRecord>;
  ANALYTICS_PIPELINE_ENABLED?: string;
  TENANT_DO?: DurableObjectNamespace<import("./tenant-do.ts").TenantDO>;
}
export type AnalyticsTarget = AnalyticsSinks | AnalyticsEngineDataset | undefined;

/**
 * One point as a Basin Pipelines record: the Analytics Engine blobs and doubles under names, with the time it was
 * written. The stream's schema is `v2/config/analytics-pipeline-schema.json`; keep the two in step (and the AE
 * positions below stable). A type, not an interface: `Pipeline<T>` needs T assignable to `PipelineRecord`.
 */
export type CamelRunAnalyticsRecord = {
  schema_version: number;
  ts: string;
  event: string;
  tenant_id: string;
  agent_id: string;
  run_id: string;
  status: string;
  model: string;
  error_code: string;
  error_summary: string;
  definition_slug: string;
  billing_mode: string;
  stripe_event_id: string;
  stripe_event_type: string;
  stripe_payment_intent_id: string;
  stripe_object_id: string;
  /** blob15..16: run events (and canary first_command) from schema version 3; "" elsewhere. */
  boot_source: string;
  sandbox_size: string;
  /** blob17..18: camelFS Durable Object points from schema version 4 ("true", "false" or ""); "" elsewhere. */
  isolate_first: string;
  object_first: string;
  config_hash: string;
  duration_ms: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  vm_ms: number;
  tool_call_count: number;
  files_changed_count: number;
  image_count: number;
  agent_ms: number;
  /** double12..double20 in order (event-specific: run_report_flush itemCount, vm_boot phaseMs, run events' speed). */
  extra: number[];
  actor: string;
  user_id: string;
  goal_slug: string;
  goal_source: string;
  goal_hits: string;
  event_name: string;
  event_id: string;
  event_properties: string;
};

export const ANALYTICS_RECORD_SCHEMA_VERSION = 7;

/** This isolate's long-term copy sends (`analyticsPipelineStats`); failures are also written to Analytics Engine. */
const pipelineStats = { sent: 0, failed: 0, lastError: "" as string };
let warnedUnbound = false;

export function analyticsPipelineStats(): { sent: number; failed: number; lastError: string } {
  return { ...pipelineStats };
}

export function resetAnalyticsPipelineStatsForTest(): void {
  pipelineStats.sent = 0;
  pipelineStats.failed = 0;
  pipelineStats.lastError = "";
  warnedUnbound = false;
}

function isDataset(target: AnalyticsTarget): target is AnalyticsEngineDataset {
  return !!target && typeof (target as AnalyticsEngineDataset).writeDataPoint === "function";
}

/** The pipeline when the setting turns it on; a setting without a binding is logged once, never an error. */
function pipelineOf(target: AnalyticsTarget): Pipeline<CamelRunAnalyticsRecord> | undefined {
  if (!target || isDataset(target)) return undefined;
  if ((target.ANALYTICS_PIPELINE_ENABLED ?? "").trim().toLowerCase() !== "true") return undefined;
  if (!target.ANALYTICS_PIPELINE) {
    if (!warnedUnbound) {
      warnedUnbound = true;
      console.warn(JSON.stringify({ event: "analytics_pipeline_unbound", message: "ANALYTICS_PIPELINE_ENABLED=true without an ANALYTICS_PIPELINE binding: only Analytics Engine is written" }));
    }
    return undefined;
  }
  return target.ANALYTICS_PIPELINE;
}

/**
 * Fixed Analytics Engine schema. Keep these positions stable for SQL queries.
 * index1: tenantId (96 UTF-8 bytes).
 * blob1..10: event, tenantId, agentId, runId, status, model, errorCode,
 *            sanitized errorSummary, definitionSlug, billingMode (mcp_request: the protocol version).
 * blob11..14 (Stripe webhooks only): event ID, event type, PaymentIntent ID, refund or dispute ID.
 * double1..11: durationMs, inputTokens, outputTokens, cacheReadTokens,
 *              cacheWriteTokens, costUsd, vmMs, toolCallCount,
 *              filesChangedCount, imageCount, agentMs.
 * double12..20: event-specific. run_report_flush: double12 = itemCount (reports in the call). vm_boot: phaseMs
 *               (see logVmBoot). canary_check first_command: phaseMs (see canary.ts firstCommandCheck).
 *               compat_request, mcp_request, signup_refused: double12 = HTTP status. compat_import_gap: double12 = itemCount.
 *               run_followup: phaseMs (similarity, then 0/1 flags; see agent/followup.ts).
 *               run_completed, run_failed, run_cancelled (from 2026-12-04, `SPEED_EVENTS`): double12 = vmBootMs,
 *               double13 = environmentWaitMs, double14 = firstToolMs, double15 = firstTokenMs (ms from the run's
 *               start; -1 = never reached).
 * blob15..16 (run events from 2026-12-04, and canary first_command): blob15 = boot source of the run's first command
 *               (image, snapshot, warm, unknown, or none when it ran no command; never empty, so `blob15 != ''`
 *               selects the rows that have these columns), blob16 = sandbox size (instance type, "" without a VM).
 *               blob11..14 are "" on these rows.
 * blob17..18 (camelFS Durable Object points from 2026-12-06: camelfs_do_activation, vm_boot): blob17 = isolateFirst,
 *               blob18 = objectFirst, `true` or `false` ("" when not known); blob11..16 are "" on these rows.
 * blob19 = configHash when supplied (padded through blob18).
 * String limits below are UTF-8 bytes except errorSummary (240 Unicode
 * characters, at most 960 bytes). The first ten blobs total under 1.8 KiB.
 *
 * The Basin Pipelines copy (`AnalyticsSinks`) is the same point. Its send is not awaited: it never delays or fails
 * the caller, and a failure is counted, logged (the first, then every 100th) and written to Analytics Engine as
 * `analytics_pipeline_failed`.
 */
export function recordCamelRunAnalytics(target: AnalyticsTarget, input: CamelRunAnalyticsEvent): void {
  const analytics = isDataset(target) ? target : target?.ANALYTICS;
  const tenantDo = isDataset(target) ? undefined : target?.TENANT_DO;
  let pipeline: Pipeline<CamelRunAnalyticsRecord> | undefined;
  try {
    pipeline = pipelineOf(target);
  } catch {
    pipeline = undefined;
  }
  if (!analytics && !pipeline) return;
  let point: { indexes: string[]; blobs: string[]; doubles: number[] };
  try {
    const tenantId = clipUtf8(input.tenantId, 96);
    const runSpeed = SPEED_EVENTS.has(input.event);
    const speed = runSpeed || input.vmBootSource !== undefined;
    point = {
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
        clipUtf8(input.billingMode ?? input.protocolVersion, 32),
        ...(input.stripeWebhook ? [
          clipUtf8(input.stripeWebhook.eventId, 255),
          clipUtf8(input.stripeWebhook.eventType, 64),
          clipUtf8(input.stripeWebhook.paymentIntentId, 255),
          clipUtf8(input.stripeWebhook.objectId, 255),
        ] : speed ? ["", "", "", ""] : []),
        ...(speed ? [clipUtf8(input.vmBootSource || NO_VM_BOOT_SOURCE, 32), clipUtf8(runSandboxSize(input.vmMsByInstanceType), 40)] : []),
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
        ...(input.httpStatus !== undefined
          ? [finite(input.httpStatus)]
          : input.itemCount !== undefined
          ? [finite(input.itemCount)]
          : runSpeed
            ? [finite(input.vmBootMs), finite(input.environmentWaitMs), msOrNone(input.firstToolMs), msOrNone(input.firstTokenMs)]
            : (input.phaseMs ?? []).slice(0, 9).map((v) => finite(v))),
      ],
    };
    if (input.isolateFirst !== undefined || input.objectFirst !== undefined) {
      // Appended after blob16: the positions before it never move.
      while (point.blobs.length < 16) point.blobs.push("");
      point.blobs.push(boolBlob(input.isolateFirst), boolBlob(input.objectFirst));
    }
    if (input.configHash) {
      while (point.blobs.length < 18) point.blobs.push("");
      point.blobs.push(clipUtf8(input.configHash, 32));
    }
  } catch {
    return;
  }
  try {
    analytics?.writeDataPoint(point);
  } catch {
    // Analytics is best-effort and must never affect execution or settlement.
  }
  if (pipeline && input.event !== "analytics_pipeline_failed") sendToPipeline(pipeline, analytics, point, input, tenantDo);
}

/** The Analytics Engine point as a named record (`CamelRunAnalyticsRecord`). */
export function analyticsRecordOf(point: { blobs: string[]; doubles: number[] }, now = Date.now(), input?: CamelRunAnalyticsEvent): CamelRunAnalyticsRecord {
  const [event, tenant, agent, run, status, model, code, summary, slug, billing,
    stripeEventId, stripeEventType, stripePaymentIntentId, stripeObjectId, bootSource, sandboxSize, isolateFirst, objectFirst] = point.blobs;
  const d = point.doubles;
  // Older runs may have stored titles with directional overrides or C1 controls.
  const properties = input?.eventProperties ? scrubAnalyticsText(input.eventProperties) : "";
  return {
    schema_version: ANALYTICS_RECORD_SCHEMA_VERSION,
    ts: new Date(now).toISOString(),
    event: event ?? "",
    tenant_id: tenant ?? "",
    agent_id: agent ?? "",
    run_id: run ?? "",
    status: status ?? "",
    model: model ?? "",
    error_code: code ?? "",
    error_summary: summary ?? "",
    definition_slug: slug ?? "",
    billing_mode: billing ?? "",
    stripe_event_id: stripeEventId ?? "",
    stripe_event_type: stripeEventType ?? "",
    stripe_payment_intent_id: stripePaymentIntentId ?? "",
    stripe_object_id: stripeObjectId ?? "",
    boot_source: bootSource ?? "",
    sandbox_size: sandboxSize ?? "",
    isolate_first: isolateFirst ?? "",
    object_first: objectFirst ?? "",
    config_hash: point.blobs[18] ?? "",
    duration_ms: d[0] ?? 0,
    input_tokens: d[1] ?? 0,
    output_tokens: d[2] ?? 0,
    cache_read_tokens: d[3] ?? 0,
    cache_write_tokens: d[4] ?? 0,
    cost_usd: d[5] ?? 0,
    vm_ms: d[6] ?? 0,
    tool_call_count: d[7] ?? 0,
    files_changed_count: d[8] ?? 0,
    image_count: d[9] ?? 0,
    agent_ms: d[10] ?? 0,
    extra: d.slice(11),
    actor: input?.actor ?? "",
    user_id: input?.userId ?? "",
    goal_slug: input?.goalSlug ?? "",
    goal_source: input?.goalSource ?? "",
    goal_hits: clipUtf8(input?.goalHits, 1024),
    event_name: input?.eventName ?? "",
    event_id: input?.eventId ?? "",
    event_properties: clipUtf8(input?.event === "run_indexed"
      ? properties.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ") : properties, 2048),
  };
}

function sendToPipeline(
  pipeline: Pipeline<CamelRunAnalyticsRecord>,
  analytics: AnalyticsEngineDataset | undefined,
  point: { blobs: string[]; doubles: number[] },
  input: CamelRunAnalyticsEvent,
  tenantDo?: AnalyticsSinks["TENANT_DO"],
): void {
  const record = analyticsRecordOf(point, Date.now(), input);
  const failed = (error: unknown) => {
    pipelineStats.failed++;
    const message = sanitizeAnalyticsError(error instanceof Error ? error.message : String(error));
    pipelineStats.lastError = message;
    if (pipelineStats.failed === 1 || pipelineStats.failed % 100 === 0) {
      console.error(JSON.stringify({ event: "analytics_pipeline_failed", failures: pipelineStats.failed, error: message }));
    }
    recordCamelRunAnalytics(analytics, {
      event: "analytics_pipeline_failed", tenantId: point.blobs[1] ?? "", agentId: point.blobs[2] ?? "",
      runId: point.blobs[3], errorCode: point.blobs[0], errorSummary: message,
    });
    if (tenantDo && record.tenant_id && record.event !== "analytics_pipeline_failed") {
      void enqueueRunPipelineFallback(tenantDo, record, message);
    }
  };
  try {
    pipeline.send([record]).then(() => { pipelineStats.sent++; }, failed);
  } catch (error) {
    failed(error);
  }
}

async function enqueueRunPipelineFallback(
  tenantDo: DurableObjectNamespace<import("./tenant-do.ts").TenantDO>,
  record: CamelRunAnalyticsRecord,
  errorMessage: string,
): Promise<void> {
  try {
    const stub = getTenantStub({ TENANT_DO: tenantDo }, record.tenant_id) as {
      enqueueObsRecords?: (envelopes: unknown[]) => Promise<unknown>;
    };
    if (typeof stub?.enqueueObsRecords !== "function") return;
    // A run can hit several goals or receive several events in the same millisecond.
    // TenantDO keeps this key in SQLite only, outside the runs stream schema.
    const id = record.goal_slug || record.event_id
      ? JSON.stringify([record.run_id, record.event, record.ts, record.goal_slug, record.event_id])
      : undefined;
    await stub.enqueueObsRecords([
      { stream: "runs", record: id ? { ...record, record_id: id } : record },
      {
        stream: "errors",
        record: buildErrorRecord({
          source: "analytics_pipeline",
          source_id: id ?? `${record.run_id}:${record.event}:${record.ts}`,
          ts: record.ts,
          tenant_id: record.tenant_id,
          agent_id: record.agent_id,
          run_id: record.run_id,
          actor: record.actor,
          user_id: record.user_id,
          issue_key: "delivery:delivery_failed",
          layer: "delivery",
          category: "delivery_failed",
          retryable: true,
          raw_code: "analytics_pipeline_failed",
          error_summary: errorMessage,
          config_hash: record.config_hash,
          definition_slug: record.definition_slug,
        }),
      },
    ]);
  } catch {
    // Best-effort fallback must never surface an unhandled rejection.
  }
}
