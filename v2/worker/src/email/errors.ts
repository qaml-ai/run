import { DeadlineError } from "../lib/reliable.ts";
import type { SendResult } from "./index.ts";

const permanent = new Set([
  "E_VALIDATION_ERROR", "E_FIELD_MISSING", "E_TOO_MANY_RECIPIENTS", "E_TOO_MANY_ATTACHMENTS",
  "E_SENDER_NOT_VERIFIED", "E_SENDER_NOT_ALLOWED", "E_SENDER_DOMAIN_NOT_AVAILABLE", "E_SENDER_DOMAIN_NOT_CONFIGURED",
  "E_RECIPIENT_NOT_ALLOWED", "E_RECIPIENT_PLAN_RESTRICTED", "E_RECIPIENT_SUPPRESSED", "E_ACCOUNT_SUSPENDED",
  "E_CONTENT_TOO_LARGE", "E_MESSAGE_TOO_LARGE", "E_PERMISSION_DENIED", "E_HEADER_NOT_ALLOWED", "E_HEADER_USE_API_FIELD",
  "E_HEADER_VALUE_INVALID", "E_HEADER_VALUE_TOO_LONG", "E_HEADER_NAME_INVALID", "E_HEADERS_TOO_LARGE", "E_HEADERS_TOO_MANY",
  "E_INVALID_ADDRESS", "E_UNVERIFIED_DOMAIN",
]);
const transient = new Set([
  "E_DELIVERY_FAILED", "E_RATE_LIMIT_EXCEEDED", "E_DAILY_LIMIT_EXCEEDED", "E_EMAIL_SENDING_NOT_READY",
  "E_INTERNAL_SERVER_ERROR", "E_TEMPORARY_AUTHENTICATION_ERROR",
]);

/** Return only known codes or stable kinds. Provider error text can include the envelope and message. */
export function classifyEmailError(cause: unknown): Extract<SendResult, { status: "failed" }> {
  const e = cause as { code?: unknown; message?: unknown; name?: unknown; status?: unknown } | null;
  const message = typeof cause === "string" ? cause : typeof e?.message === "string" ? e.message : "";
  // A mailbox (for example user@example.invalid) is never a diagnostic.
  const description = message.split(/\s+/).filter(word => !word.includes("@")).join(" ");
  const code = typeof e?.code === "string" ? e.code : description.match(/\bE_[A-Z_]+\b/)?.[0];
  const failed = (error: string, retryable: boolean) => ({ status: "failed" as const, error, retryable });
  if (code && permanent.has(code)) return failed(code, false);
  if (code && transient.has(code)) return failed(code, true);
  if (cause instanceof DeadlineError || e?.name === "TimeoutError" || /time[ -]?out|timed out/i.test(description)) return failed("timeout", true);
  if (e?.name === "AbortError") return failed("aborted", true);
  if (e?.status === 429 || /rate limit/i.test(description)) return failed("rate_limited", true);
  if (typeof e?.status === "number" && e.status >= 500) return failed("upstream_error", true);
  if (e?.status === 401 || e?.status === 403 || /permission|forbidden|unauthori[sz]ed|access denied/i.test(description)) return failed("permission_denied", false);
  if (e?.status === 413 || /too (?:large|big)/i.test(description)) return failed("message_too_large", false);
  if (/network|connection|fetch failed|failed to fetch/i.test(description)) return failed("network", true);
  if (e?.status === 400 || e?.status === 422 ||
    /invalid|validation|malformed|incorrect type|not of type|bad (?:email )?address|not allowed|not verified|unverified/i.test(description)) {
    return failed("validation", false);
  }
  return failed("unknown", true);
}
