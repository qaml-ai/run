import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpServerResponse } from "effect/http";
import { ApiError, apiErrorDetails, extractApiError } from "../types.ts";

const wireFields = {
  code: Schema.String,
  message: Schema.String,
  providerError: Schema.optionalKey(Schema.String),
  unavailableReason: Schema.optionalKey(Schema.String),
  replacement: Schema.optionalKey(Schema.String),
};

export class BadRequestError extends Schema.TaggedError<BadRequestError>()("BadRequestError", wireFields, { httpApiStatus: 400 }) {}
export class ValidationError extends Schema.TaggedError<ValidationError>()("ValidationError", wireFields, { httpApiStatus: 400 }) {}
export class UnauthorizedError extends Schema.TaggedError<UnauthorizedError>()("UnauthorizedError", wireFields, { httpApiStatus: 401 }) {}
export class InsufficientCreditsError extends Schema.TaggedError<InsufficientCreditsError>()("InsufficientCreditsError", wireFields, { httpApiStatus: 402 }) {}
export class MonthlyCapExceededError extends Schema.TaggedError<MonthlyCapExceededError>()("MonthlyCapExceededError", wireFields, { httpApiStatus: 402 }) {}
export class SpendLimitExceededError extends Schema.TaggedError<SpendLimitExceededError>()("SpendLimitExceededError", wireFields, { httpApiStatus: 402 }) {}
export class ForbiddenError extends Schema.TaggedError<ForbiddenError>()("ForbiddenError", wireFields, { httpApiStatus: 403 }) {}
export class NotFoundError extends Schema.TaggedError<NotFoundError>()("NotFoundError", wireFields, { httpApiStatus: 404 }) {}
export class ConflictError extends Schema.TaggedError<ConflictError>()("ConflictError", wireFields, { httpApiStatus: 409 }) {}
export class PayloadTooLargeError extends Schema.TaggedError<PayloadTooLargeError>()("PayloadTooLargeError", wireFields, { httpApiStatus: 413 }) {}
export class RateLimitError extends Schema.TaggedError<RateLimitError>()("RateLimitError", {
  ...wireFields,
  retryAfterSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
}, { httpApiStatus: 429 }) {}
export class UpstreamTimeoutError extends Schema.TaggedError<UpstreamTimeoutError>()("UpstreamTimeoutError", wireFields, { httpApiStatus: 504 }) {}
export class ProviderError extends Schema.TaggedError<ProviderError>()("ProviderError", wireFields, { httpApiStatus: 502 }) {}
export class ServiceUnavailableError extends Schema.TaggedError<ServiceUnavailableError>()("ServiceUnavailableError", wireFields, { httpApiStatus: 503 }) {}
export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", wireFields, { httpApiStatus: 500 }) {}
export class InternalDefectError extends Schema.TaggedError<InternalDefectError>()("InternalDefectError", {
  ...wireFields,
  cause: Schema.Defect(),
  legacyStatus: Schema.optionalKey(Schema.Number),
}, { httpApiStatus: 500 }) {}

const errors = {
  BadRequestError, ValidationError, UnauthorizedError, InsufficientCreditsError, MonthlyCapExceededError,
  SpendLimitExceededError, ForbiddenError, NotFoundError, ConflictError, PayloadTooLargeError, RateLimitError,
  UpstreamTimeoutError, ProviderError, ServiceUnavailableError, ConfigError, InternalDefectError,
};

export const DomainError = Schema.Union(Object.values(errors));
export type DomainError = typeof DomainError.Type;
export const isDomainError = Schema.is(DomainError);

const errorStatus: Record<DomainError["_tag"], number> = {
  BadRequestError: 400,
  ValidationError: 400,
  UnauthorizedError: 401,
  InsufficientCreditsError: 402,
  MonthlyCapExceededError: 402,
  SpendLimitExceededError: 402,
  ForbiddenError: 403,
  NotFoundError: 404,
  ConflictError: 409,
  PayloadTooLargeError: 413,
  RateLimitError: 429,
  UpstreamTimeoutError: 504,
  ProviderError: 502,
  ServiceUnavailableError: 503,
  ConfigError: 500,
  InternalDefectError: 500,
};

export function toApiError(error: DomainError): ApiError {
  return new ApiError(domainStatus(error), error.code, error.message, error);
}

function domainStatus(error: DomainError): number {
  return (error._tag === "InternalDefectError" ? error.legacyStatus : undefined) ?? errorStatus[error._tag];
}

/** Runs a domain Effect and constructs ApiError outside the fiber loop so RPC error stacks stay shallow. */
export async function runApiEffect<A, E extends DomainError>(effect: Effect.Effect<A, E>): Promise<A> {
  const result = await Effect.runPromise(Effect.result(effect));
  if (result._tag === "Failure") throw toApiError(result.failure);
  return result.success;
}

export function runApiSync<A>(effect: Effect.Effect<A, DomainError>): A {
  return Effect.runSync(Effect.mapError(effect, toApiError));
}

export function fromApiError(error: NonNullable<ReturnType<typeof extractApiError>> & { cause?: unknown }): DomainError {
  const { status, code, message, providerError, unavailableReason, replacement } = error;
  const fields = {
    code,
    message,
    ...(providerError ? { providerError } : {}),
    ...(unavailableReason ? { unavailableReason } : {}),
    ...(replacement ? { replacement } : {}),
  };
  switch (status) {
    case 400: return code === "validation_error" ? new ValidationError(fields) : new BadRequestError(fields);
    case 401: return new UnauthorizedError(fields);
    case 402:
      if (code === "monthly_cap_exceeded") return new MonthlyCapExceededError(fields);
      if (code === "spend_limit" || code === "spend_limit_exceeded" || code === "run_spend_limit_exceeded") {
        return new SpendLimitExceededError(fields);
      }
      return new InsufficientCreditsError(fields);
    case 403: return new ForbiddenError(fields);
    case 404: return new NotFoundError(fields);
    case 409: return new ConflictError(fields);
    case 413: return new PayloadTooLargeError(fields);
    case 429: return new RateLimitError(fields);
    case 500: return code === "config_error"
      ? new ConfigError(fields)
      : new InternalDefectError({ ...fields, cause: error.cause ?? error });
    case 502: return new ProviderError(fields);
    case 503: return new ServiceUnavailableError(fields);
    case 504: return new UpstreamTimeoutError(fields);
    // Legacy routes also use statuses without a domain error class.
    default: return new InternalDefectError({ ...fields, cause: error.cause ?? error, legacyStatus: status });
  }
}

export function domainFailure(cause: unknown): DomainError {
  if (isDomainError(cause)) return cause;
  if (cause instanceof ApiError) return fromApiError(cause);
  const wireError = extractApiError(cause);
  return wireError
    ? fromApiError({ ...wireError, cause })
    : new InternalDefectError({
      code: "internal_error",
      message: cause instanceof Error ? cause.message : String(cause),
      cause,
    });
}

/** Lift a Promise boundary (such as a DO RPC) and retain its structured failures. */
export function fromPromise<A>(run: () => PromiseLike<A> | A): Effect.Effect<A, DomainError> {
  return Effect.tryPromise({ try: async () => run(), catch: domainFailure });
}

export function fromSync<A>(run: () => A): Effect.Effect<A, DomainError> {
  return Effect.try({ try: run, catch: domainFailure });
}

/** Keep the original rejection for unstructured failures at a Promise boundary. */
export function unwrapDomainError(error: DomainError): unknown {
  return error._tag === "InternalDefectError" && error.code === "internal_error" && error.legacyStatus === undefined
    ? error.cause
    : toApiError(error);
}

export function runLegacy<A>(effect: Effect.Effect<A, DomainError>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.mapError(unwrapDomainError)));
}

export function domainErrorResponse(error: DomainError): HttpServerResponse.HttpServerResponse {
  const retryAfterSeconds = error._tag === "RateLimitError" ? error.retryAfterSeconds : undefined;
  return HttpServerResponse.jsonUnsafe({ error: apiErrorDetails(error) }, {
    status: domainStatus(error),
    contentType: "application/json; charset=utf-8",
    headers: retryAfterSeconds === undefined ? undefined : { "retry-after": String(retryAfterSeconds) },
  });
}
