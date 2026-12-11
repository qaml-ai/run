import { extractApiError } from "../../types.ts";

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
  readonly extra?: Record<string, string>;
  /** OpenAI answers this error with `code: null`: send it so, not defaulted to the type (`openAIError`). */
  nullCode = false;

  constructor(
    status: number,
    type: OpenAIErrorType,
    message: string,
    code: string | null = null,
    param: string | null = null,
    extra?: Record<string, string>,
  ) {
    super(message);
    this.name = "OpenAICompatError";
    this.status = status;
    this.type = type;
    this.code = code;
    this.param = param;
    if (extra) this.extra = extra;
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

export const UNSUPPORTED_CODE = "unsupported_parameter";
export const UNSUPPORTED_SUFFIX = " is not supported by camelRun's OpenAI Agents API compatibility layer.";

/** A field or endpoint camelRun does not implement. Always a clear 400, never a silent no-op. */
export function unsupported(what: string, param: string | null = null): OpenAICompatError {
  return new OpenAICompatError(400, "invalid_request_error", `${what}${UNSUPPORTED_SUFFIX}`, UNSUPPORTED_CODE, param);
}

function errorBody(type: OpenAIErrorType, message: string, code: string | null, param: string | null, extra?: Record<string, string>) {
  return { error: { message, type, code, param, ...extra } };
}

export function errorResponse(err: unknown): Response {
  if (err instanceof OpenAICompatError) {
    return Response.json(errorBody(err.type, err.message, err.nullCode ? null : (err.code ?? err.type), err.param, err.extra), { status: err.status });
  }
  // camelRun's own ApiError (status + code), also when it comes back from a TenantDO/AgentDO RPC.
  const api = extractApiError(err);
  if (api && api.status >= 400 && api.status < 600) {
    const extra = api.starterCreditModel ? { starter_credit_model: api.starterCreditModel } : undefined;
    return Response.json(errorBody(typeForStatus(api.status), api.message, api.code, null, extra), { status: api.status });
  }
  console.error({ message: "openai compat: unhandled error", error: err instanceof Error ? err.message : String(err) });
  return Response.json(errorBody("server_error", "The server had an error while processing your request.", "server_error", null), { status: 500 });
}
