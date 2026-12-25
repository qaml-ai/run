import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { classifyProviderError, scrubProviderError, type ProviderErrorKind } from "./provider-errors.ts";

/** pi-ai's fallback for response.failed without error or incomplete_details.reason. */
export const NO_ERROR_DETAILS = "Unknown error (no error details in response)";

// V2-L101. AzureContentFilterForResponsesAPI can also carry prompt excerpts, redacted
// text, custom blocklist names and citations. Copy only known enums and booleans.
const categories = new Set([
  "hate", "sexual", "violence", "self_harm", "jailbreak", "indirect_attack", "profanity",
  "custom_blocklists", "custom_topics", "personally_identifiable_information", "protected_material_code",
  "protected_material_text", "task_adherence", "ungrounded_material",
]);
const codes = new Set([
  "content_filter", "content_policy_violation", "content_management_policy", "ResponsibleAIPolicyViolation",
  "server_error", "rate_limit_exceeded", "invalid_prompt", "vector_store_timeout", "invalid_request_error",
  "context_length_exceeded", "invalid_api_key", "model_not_found", "insufficient_quota", "bad_request",
  "invalid_image", "invalid_image_format", "invalid_base64_image", "invalid_image_url", "image_too_large",
  "image_too_small", "image_parse_error", "image_content_policy_violation", "invalid_image_mode",
  "image_file_too_large", "unsupported_image_media_type", "empty_image_file", "failed_to_download_image",
  "image_file_not_found",
]);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function filterDetail(value: unknown) {
  const filter = record(value);
  const source = filter.source_type ?? filter.source;
  const fields: string[] = [];
  if (source === "prompt" || source === "completion") fields.push(`source=${source}`);
  if (typeof filter.blocked === "boolean") fields.push(`blocked=${filter.blocked}`);
  let blocked = filter.blocked === true;
  const hits: string[] = [];
  const annotations: string[] = [];
  for (const [key, result] of Object.entries(record(filter.content_filter_results))) {
    const { filtered, severity } = record(result);
    if (filtered === true) blocked = true;
    if (!categories.has(key)) continue;
    const flags = [];
    if (typeof filtered === "boolean") flags.push(`filtered=${filtered}`);
    if (typeof severity === "string" && ["safe", "low", "medium", "high"].includes(severity)) flags.push(`severity=${severity}`);
    // "jailbreak" on its own triggers the image quarantine retry, even for a negative annotation.
    if (flags.length && (key !== "jailbreak" || filtered === true)) {
      (filtered === true ? hits : annotations).push(`${key} ${flags.join(" ")}`);
    }
  }
  return { blocked, detail: [...fields, ...hits, ...annotations].join(", ") };
}

function responseFailure(event: unknown) {
  const { type, response } = record(event);
  if ((type !== "response.failed" && type !== "response.incomplete") || !response || typeof response !== "object") return;
  const r = record(response);
  const parts: string[] = [];
  if (typeof r.id === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(r.id) && scrubProviderError(r.id) === r.id) parts.push(`response ${r.id}`);
  if (r.status === "failed" || r.status === "incomplete" || r.status === "cancelled") parts.push(`status ${r.status}`);
  const output = Array.isArray(r.output) ? r.output : [];
  parts.push(`${output.length} output items`);
  const statuses = new Set(output.map(item => record(item).status).filter(s =>
    s === "incomplete" || s === "completed" || s === "in_progress" || s === "failed" || s === "cancelled"));
  if (statuses.size) parts.push(`output status=${[...statuses].join("/")}`);
  const { reason } = record(r.incomplete_details);
  if (typeof reason === "string" && ["content_filter", "max_output_tokens", "max_messages", "steered"].includes(reason)) {
    parts.push(`reason=${reason}`);
  }
  const error = record(r.error);
  const inner = record(error.innererror ?? error.inner_error);
  const filters = Array.isArray(r.content_filters) ? r.content_filters.map(filterDetail) : [];
  let blocked = reason === "content_filter" || filters.some(f => f.blocked);
  for (const [name, code] of Object.entries({ code: error.code, type: error.type, innerCode: inner.code })) {
    if (typeof code !== "string" || !codes.has(code)) continue;
    parts.push(`${name}=${code}`);
    if (classifyProviderError(code) === "content_filter") blocked = true;
  }
  const tokens = record(r.usage).output_tokens;
  // A bare token count such as 429 or 503 looks like a transient HTTP error to Pi.
  if (typeof tokens === "number" && Number.isSafeInteger(tokens)) {
    parts.push(tokens >= 400 && tokens < 600 ? `output=${tokens}t` : `${tokens} output tokens`);
  }
  // Put positive results first so they survive the run error's 500 character limit.
  for (const filter of filters.sort((a, b) => Number(b.blocked) - Number(a.blocked))) {
    if (filter.detail) parts.push(filter.detail);
  }
  return { detail: parts.join(", "), blocked };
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
  return responseFailure(event)?.detail;
}

export function formatResponseFailure(event: unknown, message: AssistantMessage): string | undefined {
  const info = responseFailure(event);
  if (!info) return;
  const opaque = message.errorMessage?.includes(NO_ERROR_DETAILS);
  if (!info.blocked && !opaque && message.provider !== "azure") return;
  const kind = info.blocked ? "content_filter" : isContextOverflow(message) ? "context_length"
    : classifyProviderError(message.errorMessage);
  const label = kind ? labels[kind] : opaque ? NO_ERROR_DETAILS : "Provider response failed";
  return scrubProviderError(`${label} (${info.detail})`);
}
