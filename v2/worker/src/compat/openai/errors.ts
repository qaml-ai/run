import { extractApiError } from "../../types.ts";
import { isDomainError, toApiError } from "../../effect/errors.ts";
import { HttpServerResponse } from "effect/http";

/**
 * OpenAI-style errors for the `/openai/v1/*` facade: `{ "error": { "message", "type", "code", "param" } }`.
 *
 * The official SDK reads `error.code` and `error.message` (its tool dispatcher retries a tool result only on
 * `400 invalid_request_error "Unknown pending tool call: <call_id>"`), so both are always present, except where
 * OpenAI's own answer has `code: null` (`openAIError`).
 */

export type OpenAIErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "permission_error"
  | "not_found_error"
  | "conflict_error"
  | "rate_limit_error"
  | "server_error";

export class OpenAICompatError extends Error {
  readonly status: number;
  readonly type: OpenAIErrorType;
  readonly code: string | null;
  readonly param: string | null;
  /** OpenAI answers this error with `code: null`: send it so, not defaulted to the type (`openAIError`). */
  nullCode = false;

  constructor(status: number, type: OpenAIErrorType, message: string, code: string | null = null, param: string | null = null) {
    super(message);
    this.name = "OpenAICompatError";
    this.status = status;
    this.type = type;
    this.code = code;
    this.param = param;
  }
}

/** An error OpenAI itself returns with `code: null` and `param: null`, reproduced exactly. */
export function openAIError(status: number, type: OpenAIErrorType, message: string): OpenAICompatError {
  const err = new OpenAICompatError(status, type, message);
  err.nullCode = true;
  return err;
}

export function typeForStatus(status: number): OpenAIErrorType {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404 || status === 410) return "not_found_error";
  if (status === 409) return "conflict_error";
  if (status === 429) return "rate_limit_error";
  if (status >= 500) return "server_error";
  return "invalid_request_error";
}

export function invalid(message: string, param: string | null = null, code = "invalid_request_error"): OpenAICompatError {
  return new OpenAICompatError(400, "invalid_request_error", message, code, param);
}

export function notFound(what: string, id: string): OpenAICompatError {
  return new OpenAICompatError(404, "not_found_error", `No ${what} found with id '${id}'.`, "not_found");
}

/** A field or endpoint camelRun does not implement. Always a clear 400, never a silent no-op. */
export function unsupported(what: string, param: string | null = null): OpenAICompatError {
  return new OpenAICompatError(400, "invalid_request_error", `${what} is not supported by camelRun's OpenAI Agents API compatibility layer.`, "unsupported_parameter", param);
}

export function errorBody(status: number, type: OpenAIErrorType, message: string, code: string | null, param: string | null) {
  return { error: { message, type, code, param } };
}

function renderError(err: unknown) {
  if (err instanceof OpenAICompatError) {
    return { status: err.status, body: errorBody(err.status, err.type, err.message, err.nullCode ? null : (err.code ?? err.type), err.param) };
  }
  // camelRun's own ApiError (status + code), also when it comes back from a TenantDO/AgentDO RPC.
  const api = extractApiError(isDomainError(err) ? toApiError(err) : err);
  if (api && api.status >= 400 && api.status < 600) {
    return { status: api.status, body: errorBody(api.status, typeForStatus(api.status), api.message, api.code, null) };
  }
  console.error({ message: "openai compat: unhandled error", error: err instanceof Error ? err.message : String(err) });
  return { status: 500, body: errorBody(500, "server_error", "The server had an error while processing your request.", "server_error", null) };
}

export function errorResponse(err: unknown): Response {
  const { status, body } = renderError(err);
  return Response.json(body, { status });
}

export function errorHttpResponse(err: unknown): HttpServerResponse.HttpServerResponse {
  const { status, body } = renderError(err);
  return HttpServerResponse.jsonUnsafe(body, { status, contentType: "application/json" });
}
