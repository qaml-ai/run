/**
 * AWS rest-json errors, the way the AgentCore SDKs parse them: the `X-Amzn-ErrorType` header plus a JSON body with
 * `__type` and `message` (botocore and the JS v3 SDK read either). `ValidationException` also carries `reason`,
 * which the service model marks required.
 */
import {
  fromApiError, InternalDefectError, isDomainError, toApiError, type DomainError,
} from "../../effect/errors.ts";
import * as Effect from "effect/Effect";
import { extractApiError } from "../../types.ts";

export type AwsErrorType =
  | "AccessDeniedException"
  | "UnrecognizedClientException"
  | "InvalidSignatureException"
  | "ValidationException"
  | "ResourceNotFoundException"
  | "ConflictException"
  | "ServiceQuotaExceededException"
  | "ThrottlingException"
  | "RuntimeClientError"
  | "InternalServerException"
  | "NotImplementedException"
  | "UnknownOperationException"
  | "PayloadTooLargeException";

export class AwsError extends Error {
  readonly status: number;
  readonly type: AwsErrorType;
  readonly reason?: string;
  constructor(status: number, type: AwsErrorType, message: string, reason?: string) {
    super(message);
    this.status = status;
    this.type = type;
    this.reason = reason;
  }
}

export const validation = (message: string, reason = "FieldValidationFailed") =>
  new AwsError(400, "ValidationException", message, reason);
export const notFound = (message: string) => new AwsError(404, "ResourceNotFoundException", message);
export const denied = (message: string) => new AwsError(403, "AccessDeniedException", message);

export function awsErrorResponse(err: AwsError, requestId: string): Response {
  const body: Record<string, unknown> = { __type: err.type, message: err.message };
  if (err.type === "ValidationException") body.reason = err.reason ?? "FieldValidationFailed";
  return new Response(JSON.stringify(body), {
    status: err.status,
    headers: {
      "content-type": "application/json",
      "x-amzn-errortype": err.type,
      "x-amzn-requestid": requestId,
    },
  });
}

/** Map camelRun `ApiError`s (from internal `/v2` calls or DO RPC) to the nearest AWS error type. */
export function fromCamelRun(status: number, code: string, message: string): AwsError {
  const text = `${message} (camelRun ${code})`;
  if (status === 400 || status === 422) return validation(text);
  if (status === 401) return new AwsError(403, "UnrecognizedClientException", text);
  if (status === 402) return new AwsError(402, "ServiceQuotaExceededException", text);
  if (status === 403) return denied(text);
  if (status === 404) return notFound(text);
  if (status === 409) return new AwsError(409, "ConflictException", text);
  if (status === 413) return new AwsError(413, "PayloadTooLargeException", text);
  if (status === 429) return new AwsError(429, "ThrottlingException", text);
  if (status >= 500) return new AwsError(500, "InternalServerException", text);
  return new AwsError(status, "ValidationException", text, "CannotParse");
}

export function compatFailure(cause: unknown): AwsError | DomainError {
  if (cause instanceof AwsError || isDomainError(cause)) return cause;
  const api = extractApiError(cause);
  if (api) return fromApiError(api);
  return new InternalDefectError({ code: "agentcore_internal_defect", message: "Internal error", cause });
}

export function agentCoreCall<A>(run: () => PromiseLike<A>, mapError = compatFailure) {
  return Effect.tryPromise({ try: run, catch: mapError });
}

export function extractCompatError(err: unknown): ReturnType<typeof extractApiError> {
  if (err instanceof InternalDefectError && err.code === "agentcore_internal_defect") return null;
  return extractApiError(isDomainError(err) ? toApiError(err) : err);
}

export function toAwsError(err: unknown): AwsError {
  if (err instanceof AwsError) return err;
  const api = extractCompatError(err);
  if (api) return fromCamelRun(api.status, api.code, api.message);
  return new AwsError(500, "InternalServerException", "Internal error");
}
