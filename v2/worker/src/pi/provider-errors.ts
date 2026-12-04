/**
 * The model provider's own error, made safe to show: scrubbed of anything secret-shaped, truncated, and classified.
 *
 * Agent runs, `/v2/runs`, `/v2/decisions` and the Managed Agents and OpenAI facades report a failed model call as code
 * `model_error`, with this message and, where it is recognisable, a `providerError` subtype. Before, an agent run said
 * only "Run ended unanswered (model_error)" (216 of 458 failed runs in the week to 2026-12-01).
 */

import * as Schema from "effect/Schema";
import { ProviderError } from "../effect/errors.ts";

export const ProviderErrorKind = Schema.Literals([
  "rate_limited",
  "context_length",
  "content_filter",
  "model_not_found",
  "reasoning_required",
  "auth",
]);
export type ProviderErrorKind = typeof ProviderErrorKind.Type;

export const PROVIDER_ERROR_MAX_CHARS = 500;

/** Redact secret-shaped substrings, then truncate to `max` characters (redacting first, so a cut key never leaks). */
export function scrubProviderError(message: string, max = PROVIDER_ERROR_MAX_CHARS): string {
  const redacted = message
    .replace(/\bBearer\s+[^\s,;"'<>]+/gi, "Bearer [redacted]")
    .replace(/\b(sk|rk|pk)-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, "[redacted]")
    .replace(/\b(cr_live|cr_test)_[A-Za-z0-9._-]+/g, "[redacted]")
    .replace(
      /\b(api[_-]?key|x-api-key|key|token|secret|password|authorization|access_token)(["']?\s*[:=]\s*["']?)[^\s"'&,;]+/gi,
      "$1$2[redacted]",
    )
    .replace(/\bhttps?:\/\/[^\s/?#]*:[^\s/?#]*@[^\s"'<>]+/gi, "[redacted]")
    .replace(/\bpostgres(?:ql)?:\/\/[^\s"'<>]+/gi, "[redacted]")
    .replace(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, "[redacted]")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ")
    .trim();
  const chars = [...redacted];
  return chars.length <= max ? redacted : `${chars.slice(0, max - 1).join("")}…`;
}

const requiredReasoning = [
  /reasoning[^.]{0,60}\b(mandatory|required|cannot be disabled)/i,
  /reasoning[._ ]effort[^.]{0,80}(does not support|not supported|unsupported)[^.]{0,40}none/i,
  /only works in thinking mode/i,
];

const retryableReasoning = [
  ...requiredReasoning,
  /reasoning[^.]{0,60}\bcan ?not be turned off/i,
  /unsupported value[^.]{0,40}reasoning/i,
  /thinking[^.]{0,60}\b(mandatory|is required|must be enabled|cannot be disabled)/i,
];

/** A provider refused a request that tried to turn reasoning or thinking off. */
export function isReasoningRequiredError(message: string | undefined): boolean {
  return Boolean(message && retryableReasoning.some((pattern) => pattern.test(message)));
}

const providerErrorPatterns: ReadonlyArray<readonly [ProviderErrorKind, RegExp]> = [
  ["auth", /\b(401|403)\b|unauthori[sz]ed|invalid[ _-]?api[ _-]?key|incorrect api key|authentication|permission[ _-]denied|forbidden|no auth credentials/i],
  ["rate_limited", /\b429\b|rate[ _-]?limit|too many requests|resource[ _-]?exhausted|quota|overloaded/i],
  ["context_length", /context[ _-]?(length|window)|maximum context|too many tokens|prompt is too long|input is too long|exceeds the (maximum|context)|max_tokens.{0,40}(exceed|too large)/i],
  ["content_filter", /content[ _-]?(filter|policy|management)|responsibleaipolicy|safety|moderation|flagged|prohibited_content/i],
  ["model_not_found", /\b404\b|model[^.]{0,60}(not found|does not exist|not available|no longer available|is not supported|unknown)|no endpoints found|not a valid model|invalid model|no longer available|is not found for api version/i],
];

/** The subtype of a provider error message, when it is recognisable. */
export function classifyProviderError(message: string | undefined): ProviderErrorKind | undefined {
  if (!message) return undefined;
  if (requiredReasoning.some((pattern) => pattern.test(message))) return "reasoning_required";
  return providerErrorPatterns.find(([, pattern]) => pattern.test(message))?.[0];
}

export interface ModelErrorShape {
  code: "model_error";
  message: string;
  providerError?: ProviderErrorKind;
}

/** The run error for a failed model call; `raw` is the provider's message (pi's `model_error` detail). */
export function modelErrorFromProvider(raw: string | undefined): ModelErrorShape {
  const text = raw?.trim() ?? "";
  if (!text) return { code: "model_error", message: "The model provider returned an error without a message" };
  const providerError = classifyProviderError(text);
  return { code: "model_error", message: scrubProviderError(text), ...(providerError ? { providerError } : {}) };
}

export function modelFailure(raw: string | undefined): ProviderError {
  return new ProviderError(modelErrorFromProvider(raw));
}
