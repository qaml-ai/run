import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HttpServerResponse } from "effect/http";
import { json } from "../../api/support.ts";

/** Anthropic API error envelope: `{ type: "error", error: { type, message }, request_id }`. */

const AnthropicErrorType = Schema.Literals([
  "invalid_request_error",
  "authentication_error",
  "billing_error",
  "permission_error",
  "not_found_error",
  "request_too_large",
  "rate_limit_error",
  "api_error",
  "overloaded_error",
  // Memory stores (`memory.ts`): 409s with their own error types, as Managed Agents returns them.
  "conflict_error",
  "memory_path_conflict_error",
  "memory_precondition_failed_error",
]);
export type AnthropicErrorType = typeof AnthropicErrorType.Type;

const CompatErrorFields = Schema.Struct({
  status: Schema.Number,
  type: AnthropicErrorType,
  message: Schema.String,
  /** More fields of the error object (`conflicting_memory_id`, `conflicting_path`). */
  extra: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
type CompatErrorFields = typeof CompatErrorFields.Type;

export class CompatError extends Schema.TaggedError<CompatError>()("CompatError", CompatErrorFields) {
  constructor(fields: CompatErrorFields, options?: Schema.MakeOptions);
  constructor(status: number, type: AnthropicErrorType, message: string, extra?: Record<string, string>);
  constructor(
    fields: CompatErrorFields | number,
    typeOrOptions?: AnthropicErrorType | Schema.MakeOptions,
    message?: string,
    extra?: Record<string, string>,
  ) {
    if (typeof fields === "object") {
      super(fields, typeof typeOrOptions === "object" ? typeOrOptions : undefined);
    } else {
      super({ status: fields, type: typeOrOptions as AnthropicErrorType, message: message!, ...(extra ? { extra } : {}) });
    }
  }
}

export class CompatOperationError extends Schema.TaggedError<CompatOperationError>()("CompatOperationError", {
  cause: Schema.Unknown,
}) {}

export type CompatFailure = CompatError | CompatOperationError;

export function toCompatFailure(cause: unknown): CompatFailure {
  return cause instanceof CompatError || cause instanceof CompatOperationError ? cause : new CompatOperationError({ cause });
}

export function compatFailureCause(error: unknown): unknown {
  return error instanceof CompatOperationError ? error.cause : error;
}

export function compatIO<A>(run: () => PromiseLike<A>): Effect.Effect<A, CompatFailure> {
  return Effect.tryPromise({ try: run, catch: toCompatFailure });
}

export function compatSync<A>(run: () => A): Effect.Effect<A, CompatFailure> {
  return Effect.try({ try: run, catch: toCompatFailure });
}

export function runCompat<A>(effect: Effect.Effect<A, CompatFailure>): Promise<A> {
  return Effect.runPromise(Effect.mapError(effect, compatFailureCause));
}

export function invalid(message: string): CompatError {
  return new CompatError(400, "invalid_request_error", message);
}

export function notSupported(what: string): CompatError {
  return new CompatError(400, "invalid_request_error", `Not supported by the camelRun Managed Agents compatibility API: ${what}`);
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
): HttpServerResponse.HttpServerResponse {
  return respond(status, envelope(type, message, requestId, extra));
}

function envelope(type: AnthropicErrorType, message: string, requestId: string, extra?: Record<string, string>) {
  return { type: "error", error: { type, message, ...extra }, request_id: requestId } as const;
}

/**
 * Any thrown value (CompatError, camelRun ApiError, or unknown) to an Anthropic-shaped error response. Unknown errors
 * are logged by name only and answered with a generic message: their text may carry request data.
 */
export function errorEnvelope(error: unknown, requestId = newRequestId()): { status: number; body: ReturnType<typeof envelope> } {
  const err = compatFailureCause(error);
  if (err instanceof CompatError) return { status: err.status, body: envelope(err.type, err.message, requestId, err.extra) };
  const e = err as { status?: unknown; code?: unknown; message?: unknown } | null;
  if (e && typeof e.status === "number" && e.status >= 400 && e.status < 600) {
    const code = typeof e.code === "string" ? `${e.code}: ` : "";
    return { status: e.status, body: envelope(typeForStatus(e.status), `${code}${typeof e.message === "string" ? e.message : "Request failed"}`, requestId) };
  }
  console.error({ message: "anthropic compat: unhandled error", error: err instanceof Error ? err.name : typeof err });
  return { status: 500, body: envelope("api_error", "Internal error", requestId) };
}

export function toErrorResponse(err: unknown, requestId?: string): HttpServerResponse.HttpServerResponse {
  const { status, body } = errorEnvelope(err, requestId);
  return respond(status, body);
}

function respond(status: number, body: ReturnType<typeof envelope>): HttpServerResponse.HttpServerResponse {
  return json(body, status, { "request-id": body.request_id });
}
