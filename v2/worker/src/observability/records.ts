import { sanitizeAnalyticsError, type CamelRunAnalyticsRecord } from "../analytics.ts";

export const ANALYTICS_CALLS_SCHEMA_VERSION = 1;
export const ANALYTICS_ERRORS_SCHEMA_VERSION = 1;
export type CostStatus = "billed" | "estimated" | "pending" | "unpriced" | "free";
export type ObsPipelineStream = "runs" | "calls" | "errors";

export type CallAnalyticsRecord = {
  schema_version: number;
  record_id: string;
  ts: string;
  tenant_id: string;
  agent_id: string;
  run_id: string;
  call_id: string;
  parent_call_id: string;
  retry_of: string;
  attempt: number;
  call_kind: "model" | "tool";
  provider: string;
  model: string;
  tool_name: string;
  started_at: string;
  ended_at: string;
  duration_ms: number;
  ok: boolean;
  error_layer: string;
  error_category: string;
  error_retryable: boolean;
  error_raw_code: string;
  error_summary: string;
  stop_reason: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  cost_estimate_usd: number;
  cost_status: CostStatus;
  billing_mode: string;
  actor: string;
  user_id: string;
  config_hash: string;
  definition_slug: string;
};

export type ErrorAnalyticsRecord = {
  schema_version: number;
  record_id: string;
  ts: string;
  tenant_id: string;
  agent_id: string;
  run_id: string;
  call_id: string;
  issue_key: string;
  layer: string;
  category: string;
  retryable: boolean;
  raw_code: string;
  provider_error: string;
  error_summary: string;
  tool_name: string;
  provider: string;
  model: string;
  recovered: boolean;
  run_status: string;
  actor: string;
  user_id: string;
  config_hash: string;
  definition_slug: string;
};

export type ObsOutboxEnvelope =
  | { stream: "calls"; record: CallAnalyticsRecord }
  | { stream: "errors"; record: ErrorAnalyticsRecord }
  | { stream: "runs"; record: CamelRunAnalyticsRecord & { record_id?: string } };

// Encode the tuple so delimiters inside an ID cannot create collisions.
export function callRecordId(tenantId: string, runId: string, callId: string): string {
  return JSON.stringify(["call", tenantId, runId, callId]);
}

export function errorRecordId(tenantId: string, source: string, sourceId: string): string {
  return JSON.stringify(["error", tenantId, source, sourceId]);
}

function finite(value?: number): number {
  return value !== undefined && Number.isFinite(value) ? value : 0;
}

function timestamp(value?: string, fallback = Date.now()): string {
  const ms = Date.parse(value ?? "");
  return new Date(Number.isFinite(ms) ? ms : fallback).toISOString();
}

export function buildCallRecord(input: Partial<CallAnalyticsRecord> & Pick<CallAnalyticsRecord, "call_kind">): CallAnalyticsRecord {
  const ts = timestamp(input.ts ?? input.ended_at);
  const ended = timestamp(input.ended_at, Date.parse(ts));
  return {
    schema_version: ANALYTICS_CALLS_SCHEMA_VERSION,
    record_id: input.record_id || callRecordId(input.tenant_id ?? "", input.run_id ?? "", input.call_id ?? ""),
    ts,
    tenant_id: input.tenant_id ?? "",
    agent_id: input.agent_id ?? "",
    run_id: input.run_id ?? "",
    call_id: input.call_id ?? "",
    parent_call_id: input.parent_call_id ?? "",
    retry_of: input.retry_of ?? "",
    attempt: input.attempt === undefined ? 1 : Math.max(1, Math.trunc(finite(input.attempt))),
    call_kind: input.call_kind,
    provider: input.provider ?? "",
    model: input.model ?? "",
    tool_name: input.tool_name ?? "",
    started_at: timestamp(input.started_at, Date.parse(ended)),
    ended_at: ended,
    duration_ms: finite(input.duration_ms),
    ok: input.ok ?? false,
    error_layer: input.error_layer ?? "",
    error_category: input.error_category ?? "",
    error_retryable: input.error_retryable ?? false,
    error_raw_code: input.error_raw_code ?? "",
    error_summary: sanitizeAnalyticsError(input.error_summary),
    stop_reason: input.stop_reason ?? "",
    input_tokens: finite(input.input_tokens),
    output_tokens: finite(input.output_tokens),
    cache_read_tokens: finite(input.cache_read_tokens),
    cache_write_tokens: finite(input.cache_write_tokens),
    cost_usd: finite(input.cost_usd),
    cost_estimate_usd: finite(input.cost_estimate_usd),
    cost_status: input.cost_status ?? "unpriced",
    billing_mode: input.billing_mode ?? "",
    actor: input.actor ?? "",
    user_id: input.user_id ?? "",
    config_hash: input.config_hash ?? "",
    definition_slug: input.definition_slug ?? "",
  };
}

type ErrorInput = Partial<ErrorAnalyticsRecord> & (
  | { record_id: string }
  | { source: string; source_id: string }
);

export function buildErrorRecord(input: ErrorInput): ErrorAnalyticsRecord {
  return {
    schema_version: ANALYTICS_ERRORS_SCHEMA_VERSION,
    record_id: input.record_id || ("source" in input ? errorRecordId(input.tenant_id ?? "", input.source, input.source_id) : ""),
    ts: timestamp(input.ts),
    tenant_id: input.tenant_id ?? "",
    agent_id: input.agent_id ?? "",
    run_id: input.run_id ?? "",
    call_id: input.call_id ?? "",
    issue_key: input.issue_key ?? "",
    layer: input.layer ?? "",
    category: input.category ?? "",
    retryable: input.retryable ?? false,
    raw_code: input.raw_code ?? "",
    provider_error: input.provider_error ?? "",
    error_summary: sanitizeAnalyticsError(input.error_summary),
    tool_name: input.tool_name ?? "",
    provider: input.provider ?? "",
    model: input.model ?? "",
    recovered: input.recovered ?? false,
    run_status: input.run_status ?? "",
    actor: input.actor ?? "",
    user_id: input.user_id ?? "",
    config_hash: input.config_hash ?? "",
    definition_slug: input.definition_slug ?? "",
  };
}
