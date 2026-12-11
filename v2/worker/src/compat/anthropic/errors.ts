/** Anthropic API error envelope: `{ type: "error", error: { type, message }, request_id }`. */

export type AnthropicErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "billing_error"
  | "permission_error"
  | "not_found_error"
  | "request_too_large"
  | "rate_limit_error"
  | "api_error"
  | "overloaded_error"
  // Memory stores (`memory.ts`): 409s with their own error types, as Managed Agents returns them.
  | "conflict_error"
  | "memory_path_conflict_error"
  | "memory_precondition_failed_error";

export class CompatError extends Error {
  readonly status: number;
  readonly type: AnthropicErrorType;
  /** More fields of the error object (`conflicting_memory_id`, `conflicting_path`). */
  readonly extra?: Record<string, string>;

  constructor(status: number, type: AnthropicErrorType, message: string, extra?: Record<string, string>) {
    super(message);
    this.name = "CompatError";
    this.status = status;
    this.type = type;
    if (extra) this.extra = extra;
  }
}

export function invalid(message: string): CompatError {
  return new CompatError(400, "invalid_request_error", message);
}

export const NOT_SUPPORTED_PREFIX = "Not supported by the camelRun Managed Agents compatibility API: ";

export function notSupported(what: string): CompatError {
  return new CompatError(400, "invalid_request_error", `${NOT_SUPPORTED_PREFIX}${what}`);
}

export function notFound(kind: string, id: string): CompatError {
  return new CompatError(404, "not_found_error", `${kind} '${id.slice(0, 128)}' not found`);
}

export function typeForStatus(status: number): AnthropicErrorType {
  if (status === 400 || status === 409 || status === 410 || status === 422) return "invalid_request_error";
  if (status === 401) return "authentication_error";
  if (status === 402) return "billing_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 413) return "request_too_large";
  if (status === 429) return "rate_limit_error";
  if (status === 503 || status === 529) return "overloaded_error";
  return "api_error";
}

/** A request id in the form the SDK reads from the `request-id` header (`req_…`). */
export function newRequestId(): string {
  return `req_cr_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

export function errorResponse(
  status: number,
  type: AnthropicErrorType,
  message: string,
  requestId = newRequestId(),
  extra?: Record<string, string>,
): Response {
  return Response.json(
    { type: "error", error: { type, message, ...extra }, request_id: requestId },
    { status, headers: { "request-id": requestId } },
  );
}

/**
 * Any thrown value (CompatError, camelRun ApiError, or unknown) to an Anthropic-shaped error response. Unknown errors
 * are logged by name only and answered with a generic message: their text may carry request data.
 */
export function toErrorResponse(err: unknown, requestId?: string): Response {
  if (err instanceof CompatError) return errorResponse(err.status, err.type, err.message, requestId, err.extra);
  const e = err as { status?: unknown; code?: unknown; message?: unknown; starterCreditModel?: unknown } | null;
  if (e && typeof e.status === "number" && e.status >= 400 && e.status < 600) {
    const code = typeof e.code === "string" ? `${e.code}: ` : "";
    const extra = typeof e.starterCreditModel === "string" ? { starter_credit_model: e.starterCreditModel } : undefined;
    return errorResponse(e.status, typeForStatus(e.status), `${code}${typeof e.message === "string" ? e.message : "Request failed"}`, requestId, extra);
  }
  console.error({ message: "anthropic compat: unhandled error", error: err instanceof Error ? err.name : typeof err });
  return errorResponse(500, "api_error", "Internal error", requestId);
}
