import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import { Result } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiSchema } from "effect/http-api";
import { BadRequestError, fromApiError, isDomainError } from "../effect/errors.ts";
import { readBoundedBytes } from "../lib/egress.ts";
import { isMissingRpcMethod } from "../tenant-rpc.ts";
import { ApiError, apiErrorDetails, jsonResponse } from "../types.ts";

export { domainFailure, fromPromise as legacy, runLegacy } from "../effect/errors.ts";

export function json(data: unknown, status = 200, headers?: Record<string, string>, contentType = "application/json") {
  return HttpServerResponse.raw(JSON.stringify(data), {
    status, contentType, headers,
  });
}

export function webJson(data: unknown, status = 200, headers?: Record<string, string>): Response {
  return jsonResponse(data, status, { "content-type": "application/json", ...headers });
}

export function webRequest(request: HttpServerRequest.HttpServerRequest): Request {
  if (request.source instanceof Request) return request.source;
  throw new TypeError("CamelRun API requires a Web Request");
}

export function query(request: HttpServerRequest.HttpServerRequest, name: string): string | undefined {
  return requestQuery(request).get(name) ?? undefined;
}

export function requestQuery(request: HttpServerRequest.HttpServerRequest | Request): URLSearchParams {
  return new URL((request instanceof Request ? request : webRequest(request)).url).searchParams;
}

export function readJson<A = unknown>(request: HttpServerRequest.HttpServerRequest | Request): Promise<A> {
  const raw = request instanceof Request ? request : webRequest(request);
  return raw.text().then(JSON.parse);
}

export function decodeOrBadRequest<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S, input: unknown, message: string, code = "invalid_request",
): S["Type"] {
  const result = Schema.decodeUnknownResult(schema)(input);
  if (Result.isFailure(result)) throw new ApiError(400, code, message);
  return result.success;
}

export function decodeRequest<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S, input: unknown, message: string, code = "invalid_request",
): Effect.Effect<S["Type"], BadRequestError> {
  return Schema.decodeUnknownEffect(schema)(input).pipe(
    Effect.mapError(() => new BadRequestError({ code, message })),
  );
}

export function createOnlyRequested(value: string | null | undefined): boolean {
  if (value == null) return false;
  if (value.trim() === "*") return true;
  throw new ApiError(400, "invalid_request", "`If-None-Match` must be `*` (create only); this API has no ETags");
}

export function createOnlyRpcError(error: unknown, method: string): never {
  if (isMissingRpcMethod(error, method)) {
    throw new ApiError(503, "create_only_unavailable", "Create-only writes aren't available on this account yet, so nothing was saved. Try again later today.");
  }
  throw error;
}

const queryParam = Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)]));
export const positiveIntegerParam = Schema.String.check(Schema.isPattern(/^\d+$/)).pipe(
  Schema.decodeTo(Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))),
);

export function optionalQuery<K extends string>(...names: K[]): Record<K, typeof queryParam> {
  return Object.fromEntries(names.map((name) => [name, queryParam])) as Record<K, typeof queryParam>;
}

const wireError = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
    providerError: Schema.optionalKey(Schema.String),
    unavailableReason: Schema.optionalKey(Schema.String),
    replacement: Schema.optionalKey(Schema.String),
  }),
});
const domain = Schema.declare(isDomainError);

export function apiErrors(...statuses: number[]) {
  return statuses.map((status) => wireError.pipe(
    Schema.decodeTo(domain, {
      decode: SchemaGetter.transform(({ error }) => fromApiError({ status, ...error })),
      encode: SchemaGetter.transform((error) => ({ error: apiErrorDetails(error) })),
    }),
    HttpApiSchema.status(status),
  ));
}

interface BoundedRequestOptions {
  /** Match OAuth and MCP's handling of infinite declared lengths and failed stream cancellation. */
  strict?: boolean;
  overflowError?: () => Error;
}

export async function readBoundedRequestText(request: Request, maxBytes: number, options?: BoundedRequestOptions): Promise<string> {
  return (await readBoundedRequestTextWithSize(request, maxBytes, options)).body;
}

export async function readBoundedRequestTextWithSize(request: Request, maxBytes: number, options?: BoundedRequestOptions) {
  const overflow = options?.overflowError ??
    (() => new ApiError(413, "payload_too_large", `Request body exceeds ${maxBytes} bytes`));
  const declared = Number(request.headers.get("content-length"));
  if ((options?.strict || Number.isFinite(declared)) && declared > maxBytes) throw overflow();
  if (!request.body) return { body: "", bytes: 0 };
  const bytes = await readBoundedBytes(request.body, maxBytes, overflow, options?.strict);
  return { body: new TextDecoder().decode(bytes), bytes: bytes.byteLength };
}
