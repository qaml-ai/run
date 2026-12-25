import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { classifyProviderError, scrubProviderError, type ProviderErrorKind } from "./provider-errors.ts";

/** pi-ai's fallback for response.failed without error or incomplete_details.reason. */
export const NO_ERROR_DETAILS = "Unknown error (no error details in response)";

// V2-L101, V2-L102. AzureContentFilterForResponsesAPI can also carry prompt excerpts,
// redacted text, blocklist names and citations. Never interpolate arbitrary keys or text.
const categories = new Set([
  "hate", "sexual", "violence", "self_harm", "jailbreak", "indirect_attack", "profanity",
  "custom_blocklists", "custom_topics", "personally_identifiable_information", "protected_material_code",
  "protected_material_text", "task_adherence", "ungrounded_material", "ungroundedness",
]);
const policyCodes = new Set([
  "content_filter", "content_policy_violation", "content_management_policy", "ResponsibleAIPolicyViolation",
  "image_content_policy_violation", "bio_policy", "misalignment_policy_violation",
]);
const serviceCodes = new Set([
  "server_error", "internal_error", "service_unavailable", "timeout", "request_timeout", "vector_store_timeout",
  "rate_limit_exceeded", "insufficient_quota", "invalid_api_key", "authentication_error", "permission_denied",
  "model_not_found", "context_length_exceeded", "401", "403", "404", "429", "500", "502", "503", "504",
]);
const codes = new Set([
  ...policyCodes, ...serviceCodes, "invalid_prompt", "invalid_request_error", "bad_request", "data_residency_mismatch",
  "invalid_image", "invalid_image_format", "invalid_base64_image", "invalid_image_url", "image_too_large",
  "image_too_small", "image_parse_error", "invalid_image_mode", "image_file_too_large",
  "unsupported_image_media_type", "empty_image_file", "failed_to_download_image", "image_file_not_found",
]);
const params = new Set([
  "input", "instructions", "model", "prompt", "messages", "tools", "tool_choice", "max_output_tokens",
  "temperature", "top_p", "reasoning", "reasoning.effort", "text", "text.format", "previous_response_id",
]);
const outputTypes = new Set([
  "reasoning", "message", "output_message", "refusal", "function_call", "function_call_output",
  "custom_tool_call", "custom_tool_call_output", "web_search_call", "file_search_call", "computer_call",
  "computer_call_output", "code_interpreter_call", "image_generation_call", "mcp_call", "mcp_list_tools",
  "mcp_approval_request", "mcp_approval_response", "local_shell_call", "local_shell_call_output", "shell_call",
  "shell_call_output", "apply_patch_call", "apply_patch_call_output", "tool_search_call", "tool_search_output",
  "compaction", "additional_tools", "program", "program_output",
]);
const refusalStatuses = new Set(["content_filter", "content_filtered", "filtered", "blocked", "refusal", "refused"]);
const statuses = new Set(["incomplete", "completed", "in_progress", "failed", "cancelled", "queued", ...refusalStatuses]);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function flags(result: Record<string, unknown>) {
  const fields: string[] = [];
  for (const key of ["blocked", "filtered", "detected"]) {
    if (typeof result[key] === "boolean") fields.push(`${key}=${result[key]}`);
  }
  const { severity, action } = result;
  if (typeof severity === "string" && ["safe", "low", "medium", "high"].includes(severity)) fields.push(`severity=${severity}`);
  if (typeof action === "string" && ["block", "annotate", "allow", "warn", "redact", "none"].includes(action)) fields.push(`action=${action}`);
  return fields.join(" ");
}

function categoryResult(name: string, value: unknown) {
  const raw = record(value);
  const { blocked, filtered, detected, severity, action } = raw;
  const result = { blocked, filtered, detected, severity, action };
  // Only aggregate the verdicts, never blocklist, topic or PII identifiers.
  if (name === "custom_blocklists" || name === "custom_topics" || name === "personally_identifiable_information") {
    for (const detail of list(raw.details ?? raw.sub_categories ?? value)) {
      for (const key of ["filtered", "detected"] as const) {
        const flag = record(detail)[key];
        if (flag === true || (flag === false && result[key] == null)) result[key] = flag;
      }
    }
  }
  return result;
}

function filterDetails(filters: unknown[]) {
  let blocked = false;
  let detected = false;
  const hits = new Set<string>();
  const names = new Set<string>();
  const annotations = new Set<string>();
  for (const value of filters) {
    const filter = record(value);
    const source = filter.source_type ?? filter.source;
    const header = [source === "prompt" || source === "completion" ? `source=${source}` : "", flags(filter)].filter(Boolean);
    const positive = [filter.blocked, filter.filtered, filter.detected].includes(true);
    blocked ||= filter.blocked === true || filter.filtered === true;
    detected ||= filter.detected === true;
    const matches: string[] = [];
    const clean: string[] = [];
    for (const [name, raw] of Object.entries(record(filter.content_filter_results))) {
      if (name === "error") {
        const code = record(raw).code;
        if (typeof code === "number" && Number.isSafeInteger(code) && code >= 0) clean.push(`filterError=E${code}`);
        continue;
      }
      const result = categoryResult(name, raw);
      const hit = result.filtered === true || result.blocked === true || result.detected === true;
      blocked ||= result.filtered === true || result.blocked === true;
      detected ||= result.detected === true;
      if (!hit && !categories.has(name)) continue;
      const category = categories.has(name) ? name : "other";
      if (hit) names.add(category);
      const detail = flags(result);
      if (detail) (hit ? matches : clean).push(`${category} ${detail}`);
    }
    // Keep every source's positive results ahead of even the first source's
    // negative annotations. Collapse identical repeats from chunked filtering.
    if (positive || matches.length) hits.add([...header, ...matches].join(", "));
    if (clean.length || (!positive && !matches.length && header.length)) annotations.add([...header, ...clean].join(", "));
  }
  return { blocked, detected, names, hits: [...hits].join(", "), annotations: [...annotations].join(", ") };
}

function outputDetails(output: unknown[]) {
  const items = new Set<string>();
  const content = new Set<string>();
  let refusal = false;
  for (const value of output) {
    const { type, status, content: parts } = record(value);
    const name = typeof type === "string" && outputTypes.has(type) ? type : "unknown";
    items.add(typeof status === "string" && statuses.has(status) ? `${name}:${status}` : name);
    refusal ||= name === "refusal" || (typeof status === "string" && refusalStatuses.has(status));
    for (const part of list(parts)) {
      const kind = record(part).type;
      if (kind === "refusal" || kind === "output_text" || kind === "reasoning_text") content.add(kind);
      refusal ||= kind === "refusal";
    }
  }
  const detail: string[] = [];
  if (items.size) detail.push(`output=[${[...items].join(",")}]`);
  if (content.size) detail.push(`content=[${[...content].join(",")}]`);
  return { detail, refusal };
}

function usageDetail(usage: Record<string, unknown>) {
  const fields = {
    input: usage.input_tokens, output: usage.output_tokens, total: usage.total_tokens,
    cached: record(usage.input_tokens_details).cached_tokens, cacheWrite: record(usage.input_tokens_details).cache_write_tokens,
    reasoning: record(usage.output_tokens_details).reasoning_tokens,
  };
  // Pi interprets bare 429/5xx counts as retryable HTTP errors.
  return Object.entries(fields).flatMap(([key, n]) =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? [`${key}=${n}t`] : []);
}

function responseFailure(event: unknown, azure = true) {
  const { type, response } = record(event);
  if ((type !== "response.failed" && type !== "response.incomplete") || !response || typeof response !== "object") return;
  const r = record(response);
  const parts: string[] = [];
  if (typeof r.id === "string" && /^resp_(?![45]\d\d$)[A-Za-z0-9]{1,95}$/.test(r.id) && scrubProviderError(r.id) === r.id) {
    parts.push(`response ${r.id}`);
  }
  if (r.status === "failed" || r.status === "incomplete" || r.status === "cancelled") parts.push(`status ${r.status}`);
  const output = list(r.output);
  parts.push(`${output.length}${output.length >= 400 && output.length < 600 ? "x" : ""} output items`);
  const items = outputDetails(output);
  const { reason } = record(r.incomplete_details);
  const error = record(r.error);
  const inner = record(error.innererror ?? error.inner_error);
  const nested = inner.content_filter_result ?? inner.content_filter_results;
  const filters = filterDetails(nested ? [...list(r.content_filters), { content_filter_results: nested }] : list(r.content_filters));
  const code = typeof error.code === "number" ? String(error.code) : error.code;
  const fields = Object.entries({ code, type: error.type, innerCode: inner.code })
    .filter((pair): pair is [string, string] => typeof pair[1] === "string" && codes.has(pair[1]));
  // Detections can be annotation-only. Use them on unexplained failures, but
  // preserve an explicit service error unless Azure also reports enforcement.
  const policy = reason === "content_filter" || items.refusal || filters.blocked ||
    fields.some(([, code]) => policyCodes.has(code)) ||
    (filters.detected && !fields.some(([, code]) => serviceCodes.has(code)));
  // Pi scans the whole message for retryable codes. A conflicting service
  // code must not cause it to resubmit an explicitly blocked request.
  const errors = fields.filter(([, code]) => !policy || !serviceCodes.has(code)).map(([key, code]) => `${key}=${code}`);
  if (typeof error.param === "string" && params.has(error.param)) errors.push(`param=${error.param}`);
  if (!policy) parts.push(...errors);
  // sanitizeAnalyticsError keeps 240 characters. List the categories first
  // when a verbose verdict could crowd out a later hit in that summary.
  if (policy && filters.names.size > 1 && `${labels.content_filter} (${parts.join(", ")}, ${filters.hits})`.length > 240) {
    parts.push(`matches=[${[...filters.names].join(",")}]`);
  }
  if (filters.hits) parts.push(filters.hits);
  if (typeof reason === "string" && ["content_filter", "max_output_tokens", "max_messages", "steered"].includes(reason)) {
    parts.push(`reason=${reason}`);
  }
  if (policy) parts.push(...errors);
  const usage = record(r.usage);
  if (azure) {
    parts.push(...items.detail, ...usageDetail(usage));
  } else {
    // Preserve the existing OpenAI fallback format.
    const states = new Set(output.map(item => record(item).status).filter(s => typeof s === "string" && statuses.has(s)));
    if (states.size) parts.push(`output status=${[...states].join("/")}`);
    const tokens = usage.output_tokens;
    if (typeof tokens === "number" && Number.isSafeInteger(tokens)) {
      parts.push(tokens >= 400 && tokens < 600 ? `output=${tokens}t` : `${tokens} output tokens`);
    }
  }
  if (filters.annotations) parts.push(filters.annotations);
  return { detail: parts.join(", "), policy };
}

// Pi recognizes overflow and retry conditions in prose. Preserve the meaning
// without forwarding Azure's free-text error.message, which can echo the input.
const labels: Record<ProviderErrorKind, string> = {
  content_filter: "Provider content_filter",
  context_length: "Prompt is too long",
  rate_limited: "Provider rate limit",
  model_not_found: "Model not found",
  reasoning_required: "Reasoning is required",
  auth: "Provider authentication failed",
};

export function describeFailedResponse(event: unknown): string | undefined {
  const info = responseFailure(event);
  return info && scrubProviderError(info.detail);
}

export function formatResponseFailure(event: unknown, message: AssistantMessage): string | undefined {
  const info = responseFailure(event, message.provider === "azure");
  if (!info) return;
  const opaque = message.errorMessage?.startsWith(NO_ERROR_DETAILS);
  if (!info.policy && (message.stopReason !== "error" || (!opaque && message.provider !== "azure"))) return;
  const kind = info.policy ? "content_filter" : isContextOverflow(message) ? "context_length"
    : classifyProviderError(message.errorMessage);
  const label = kind ? labels[kind] : opaque ? NO_ERROR_DETAILS : "Provider response failed";
  return scrubProviderError(`${label} (${info.detail})`);
}
