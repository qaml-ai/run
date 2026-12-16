import { API_ERROR_CODES, isRetryableApiCode } from "../lib/error-codes.ts";
import { classifyProviderError } from "../pi/provider-errors.ts";

export type ErrorLayer = "api" | "admission" | "model" | "tool" | "harness" | "delivery";
export type ErrorCategory =
  | "auth" | "rate_limit" | "quota_or_budget" | "validation" | "not_found" | "conflict" | "timeout"
  | "context_length" | "content_filter" | "reasoning_required" | "runaway_output" | "output_limit"
  | "model_unavailable" | "provider_error" | "tool_execution" | "tool_denied" | "sandbox_or_vm"
  | "mcp_error" | "browser_error" | "admission_queue" | "concurrency_limit" | "crash_or_recovery"
  | "cancelled" | "delivery_failed" | "upstream_unavailable" | "internal" | "unknown";

export type NormalizedCause = {
  layer: ErrorLayer;
  category: ErrorCategory;
  retryable: boolean;
  rawCode: string;
  providerError?: string;
};

export function extractToolErrorCode(message: string | undefined): string | undefined {
  return message?.match(/^([a-z][a-z0-9_]{2,63}):/)?.[1];
}

export function buildIssueKey(cause: Pick<NormalizedCause, "layer" | "category">, toolName?: string | null): string {
  const key = `${cause.layer}:${cause.category}`;
  const tool = toolName?.trim();
  return tool ? `${key}:${tool}` : key;
}

const statusCategories: Partial<Record<number, ErrorCategory>> = {
  400: "validation", 401: "auth", 402: "quota_or_budget", 403: "auth", 404: "not_found",
  408: "timeout", 409: "conflict", 412: "conflict", 413: "validation", 422: "validation",
  429: "rate_limit", 500: "internal", 502: "upstream_unavailable", 503: "upstream_unavailable", 504: "timeout",
};

const providerCategories: Record<NonNullable<ReturnType<typeof classifyProviderError>>, ErrorCategory> = {
  rate_limited: "rate_limit",
  context_length: "context_length",
  content_filter: "content_filter",
  model_not_found: "model_unavailable",
  reasoning_required: "reasoning_required",
  auth: "auth",
};

function admissionCategory(code: string): ErrorCategory | undefined {
  if (/^(auth_)?rate_limited$/.test(code)) return "rate_limit";
  if (/^admission_queue_/.test(code)) return "admission_queue";
  if (/^(concurrency_limit_exceeded|agent_busy|browser_session_limit)$/.test(code)) return "concurrency_limit";
  if (code.startsWith("spend_limit") || /^new_tenant_.*_quota$/.test(code) ||
    /^(insufficient_credits|monthly_cap_(exceeded|required)|tenant_suspended|proactive_limit)$/.test(code) ||
    /^(import_budget_exhausted|(swarm|workflow)_budget_exceeded)$/.test(code)) {
    return "quota_or_budget";
  }
}

function inferLayer(code: string): ErrorLayer {
  if (/^(webhook|channel)_/.test(code) ||
    /^(event_dead_lettered|outbound_delivery_dropped|email_send_failed|analytics_pipeline_failed)$/.test(code)) return "delivery";
  if (/^(model|provider)_/.test(code) || /^(reasoning_required|runaway_output|max_output_tokens)$/.test(code) ||
    /^(missing_provider_key|anthropic_key_required|DeploymentNotFound)$/.test(code)) return "model";
  if (/^(workflow|swarm)_/.test(code) || /^(recovery_crash_loop|max_steps|max_turns|outcome_grader_failed)$/.test(code) ||
    /^(output_schema_invalid|cancelled|superseded|run_failed|deadline_exceeded)$/.test(code)) return "harness";
  if (code === "url_not_allowed" ||
    /^(tool|mcp|browser|camelfs|container|vm|sandbox|codemode|exec|diff|file)_/.test(code)) return "tool";
  return "api";
}

export function normalizeError(input: {
  code?: string | null;
  message?: string | null;
  providerError?: string | null;
  source?: ErrorLayer;
  toolName?: string | null;
  httpStatus?: number | null;
}): NormalizedCause {
  const message = input.message ?? "";
  const rawCode = input.code?.trim().slice(0, 64) || extractToolErrorCode(message) || "unknown";
  const info = Object.hasOwn(API_ERROR_CODES, rawCode) ? API_ERROR_CODES[rawCode as keyof typeof API_ERROR_CODES] : undefined;
  const status = input.httpStatus ?? info?.status ?? 0;
  const admission = admissionCategory(rawCode);
  const explicitCallLayer = input.toolName?.trim()
    ? "tool"
    : input.source === "model" || input.source === "tool" || input.source === "delivery"
      ? input.source
      : undefined;
  const budgetAdmission = admission === "quota_or_budget" || admission === "admission_queue" || admission === "concurrency_limit";
  const layer: ErrorLayer = explicitCallLayer && !budgetAdmission
    ? explicitCallLayer
    : admission
      ? "admission"
      : input.source ?? inferLayer(rawCode);
  const timeout = /(?:^|_)timeout$|deadline_exceeded$/.test(rawCode) || /timed?[- _]?out|deadline exceeded|ETIMEDOUT/i.test(message);
  const result = (category: ErrorCategory, retryable = isRetryableApiCode(rawCode)): NormalizedCause => ({
    layer, category, rawCode,
    retryable: retryable || /^(rate_limit|timeout|admission_queue|concurrency_limit|upstream_unavailable)$/.test(category),
  });

  if (layer === "admission" && admission) return result(admission);
  if (layer === "delivery") return result("delivery_failed");
  if (layer === "tool") {
    if (/^(tool_denied|tool_not_enabled|url_not_allowed)$/.test(rawCode)) return result("tool_denied");
    if (timeout || status === 408 || status === 504) return result("timeout");
    if (rawCode.startsWith("browser_")) return result("browser_error");
    if (rawCode.startsWith("mcp_")) return result("mcp_error");
    if (/^(camelfs|container|vm|sandbox)_/.test(rawCode)) return result("sandbox_or_vm");
    return result("tool_execution");
  }
  if (layer === "model") {
    if (rawCode === "cancelled") return result("cancelled", false);
    const kind = classifyProviderError(input.message ?? undefined) ?? input.providerError;
    if (rawCode === "runaway_output") return result("runaway_output");
    if (rawCode === "max_output_tokens") return result("output_limit");
    if (status === 402 || /credit/.test(rawCode) ||
      /\b402\b|insufficient[ _-]credit|credit balance|out of credits|more credits|credits? (exhausted|required)/i.test(message)) {
      return result("quota_or_budget", false);
    }
    if (kind && Object.hasOwn(providerCategories, kind)) {
      return { ...result(providerCategories[kind as keyof typeof providerCategories], false), providerError: kind };
    }
    if (rawCode === "reasoning_required") return result("reasoning_required", false);
    if (status === 401 || status === 403 ||
      /^(missing_provider_key|anthropic_key_required|model_key_missing)$/.test(rawCode)) return result("auth", false);
    if (status === 404 || /DeploymentNotFound/i.test(message) ||
      /^(model_(not_found|unavailable|retired)|DeploymentNotFound)$/.test(rawCode)) return result("model_unavailable", false);
    if (status === 429) return result("rate_limit");
    // The registry's model_error 502 wraps every provider failure, including permanent ones.
    const upstream = input.httpStatus ?? (rawCode === "model_error" ? 0 : status);
    if (timeout || upstream === 408 || (upstream >= 500 && upstream < 600) || rawCode.includes("network") ||
      /\b5\d\d\b|network|fetch failed|ECONN|ENOTFOUND|socket hang up|connection reset/i.test(message)) {
      return result("upstream_unavailable");
    }
    return result("provider_error");
  }
  if (layer === "harness") {
    if (rawCode === "recovery_crash_loop") return result("crash_or_recovery");
    if (/(^|_)(cancelled|superseded|stopped)$/.test(rawCode)) return result("cancelled");
    if (/^max_(steps|turns)$/.test(rawCode)) return result("output_limit");
    if (rawCode === "output_schema_invalid") return result("validation");
    if (timeout) return result("timeout");
    return result(rawCode === "unknown" ? "unknown" : "internal");
  }
  return result(statusCategories[status] ?? "unknown");
}
