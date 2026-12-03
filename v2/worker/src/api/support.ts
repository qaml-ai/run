import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiSchema } from "effect/http-api";
import { fromApiError, InternalDefectError, isDomainError, toApiError, type DomainError } from "../effect/errors.ts";
import { ApiError, extractApiError } from "../types.ts";

export function domainFailure(cause: unknown): DomainError {
  if (isDomainError(cause)) return cause;
  if (cause instanceof ApiError) return fromApiError(cause);
  const error = extractApiError(cause);
  return error
    ? fromApiError(Object.assign(new ApiError(error.status, error.code, error.message, error), { cause }))
    : new InternalDefectError({
      code: "internal_error",
      message: cause instanceof Error ? cause.message : String(cause),
      cause,
    });
}

export function legacy<A>(run: () => PromiseLike<A> | A): Effect.Effect<A, DomainError> {
  return Effect.tryPromise({ try: async () => run(), catch: domainFailure });
}

export function runLegacy<A>(effect: Effect.Effect<A, DomainError>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.mapError((error) =>
    error._tag === "InternalDefectError" && error.code === "internal_error" && error.legacyStatus === undefined
      ? error.cause
      : toApiError(error))));
}

export function json(data: unknown, status = 200, headers?: Record<string, string>) {
  return HttpServerResponse.raw(JSON.stringify(data), {
    status, contentType: "application/json", headers,
  });
}

export function webJson(data: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function webRequest(request: HttpServerRequest.HttpServerRequest): Request {
  if (request.source instanceof Request) return request.source;
  throw new TypeError("CamelRun API requires a Web Request");
}

export function query(request: HttpServerRequest.HttpServerRequest, name: string): string | undefined {
  return new URL(webRequest(request).url).searchParams.get(name) ?? undefined;
}

export function readJson<A = unknown>(request: HttpServerRequest.HttpServerRequest | Request): Promise<A> {
  const raw = request instanceof Request ? request : webRequest(request);
  return raw.text().then(JSON.parse);
}

const queryParam = Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)]));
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
      decode: SchemaGetter.transform(({ error }) => fromApiError(new ApiError(status, error.code, error.message, error))),
      encode: SchemaGetter.transform((error) => {
        const { status: _, ...fields } = extractApiError(toApiError(error))!;
        return { error: fields };
      }),
    }),
    HttpApiSchema.status(status),
  ));
}

export async function readBoundedRequestText(request: Request, maxBytes: number): Promise<string> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ApiError(413, "payload_too_large", `Request body exceeds ${maxBytes} bytes`);
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ApiError(413, "payload_too_large", `Request body exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}
