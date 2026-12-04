import { Effect, Layer, Option, Schedule, Schema } from "effect";
import * as Context from "effect/Context";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest, HttpClientResponse, HttpMethod as HttpMethods, type HttpMethod } from "effect/http";
import { CamelRunFailure, runCamelRun } from "./errors.ts";
import type { CamelRunOptions, FetchLike, ResponseLike } from "./types.ts";

export const DEFAULT_BASE_URL = "https://run.camelai.com";

export const HttpErrorEnvelopeSchema = Schema.Struct({
  error: Schema.optionalKey(Schema.Union([Schema.Null, Schema.String, Schema.Struct({
    code: Schema.optionalKey(Schema.String),
    message: Schema.optionalKey(Schema.String),
  })])),
  message: Schema.optionalKey(Schema.Unknown),
});

const decodeHttpError = Schema.decodeUnknownOption(Schema.fromJsonString(HttpErrorEnvelopeSchema));
const backoff = Schedule.exponential("100 millis");

export interface CamelRunRequestOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Apply up to two retries to transient GET and HEAD failures. */
  retry?: boolean;
}

type RawOptions = CamelRunRequestOptions & { body?: string };

export function resolveClientOptions(options: CamelRunOptions) {
  /** `process.env` where there is one (Node, Bun, Deno); nothing in browsers and Workers. */
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return {
    apiKey: options.apiKey ?? env?.CAMELRUN_API_KEY,
    baseUrl: (options.baseUrl ?? env?.CAMELRUN_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, ""),
  };
}

export function missingApiKey() {
  return new CamelRunFailure({ message: "No API key: pass apiKey, or set CAMELRUN_API_KEY", code: "missing_api_key" });
}

function requestFailure(cause: unknown, code = "http_transport") {
  return new CamelRunFailure({
    message: cause instanceof Error ? cause.message : String(cause), code, cause,
  });
}

// A supplied fetch keeps the public FetchLike contract, including structural responses and header casing.
export function makeTransport(baseUrl: string, defaults: Record<string, string>, fetch?: FetchLike) {
  const request = Effect.fn("CamelRun.request")(function*(method: string, path: string, init?: RawOptions) {
    if (init?.retry && init.signal?.aborted) return yield* requestFailure(init.signal.reason);
    const url = `${baseUrl}${path}`;
    const headers = { ...defaults, ...init?.headers };
    const response: ResponseLike = fetch
      ? yield* Effect.tryPromise({
        try: () => fetch(url, {
          method, headers,
          ...(init?.body !== undefined ? { body: init.body } : {}),
          ...(init?.signal ? { signal: init.signal } : {}),
        }),
        catch: requestFailure,
      })
      : yield* fetchWeb(method, url, headers, init);
    if (response.ok) return response;

    const raw = yield* Effect.tryPromise(() => response.text()).pipe(Effect.orElseSucceed(() => ""));
    const parsed = Option.getOrUndefined(decodeHttpError(raw));
    const error = parsed?.error ?? (typeof parsed?.message === "string" ? parsed.message : undefined);
    const fallback = raw || `Request to ${path} failed with status ${response.status}`;
    return yield* new CamelRunFailure({
      status: response.status,
      code: (typeof error === "object" && error.code) || `http_${response.status}`,
      message: typeof error === "object" ? error.message || fallback : error ?? fallback,
    });
  });

  function requestRaw(method: string, path: string, init?: RawOptions) {
    const effect = request(method, path, init);
    if (!init?.retry || !["GET", "HEAD"].includes(method.toUpperCase())) return effect;
    return Effect.retry(effect, {
      schedule: backoff, times: 2,
      while: ({ status, code }) => !init.signal?.aborted && (status === undefined
        ? code === "http_transport" : status === 408 || status === 429 || status >= 500),
    });
  }

  const requestJson = Effect.fn("CamelRun.requestJson")(function*(method: string, path: string, body?: unknown, init?: CamelRunRequestOptions) {
    const headers = { ...init?.headers };
    const encoded = body === undefined ? undefined : yield* Effect.try({
      try: () => JSON.stringify(body),
      catch: (cause) => requestFailure(cause, "http_request_invalid"),
    });
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = yield* requestRaw(method, path, { ...init, headers, body: encoded });
    return yield* Effect.tryPromise({
      try: async (): Promise<unknown> => {
        const text = await response.text();
        return text ? JSON.parse(text) : {};
      },
      catch: (cause) => requestFailure(cause, "http_response_invalid"),
    });
  });

  return { requestRaw, requestJson };
}

function fetchWeb(method: string, url: string, headers: Record<string, string>, init?: RawOptions) {
  const normalized = method.toUpperCase();
  if (!HttpMethods.isHttpMethod(normalized)) {
    return Effect.fail(requestFailure(new TypeError(`Unsupported HTTP method: ${method}`), "http_request_invalid"));
  }
  const request = HttpClientRequest.make<HttpMethod.HttpMethod>(normalized)(url, { headers });
  const withBody = init?.body === undefined ? request : HttpClientRequest.setBody(request,
    HttpBody.raw(init.body, { contentType: request.headers["content-type"] }));
  const signal = init?.signal;
  const send = HttpClient.execute(withBody).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  );
  const requestEffect = signal ? Effect.provideService(send, FetchHttpClient.Fetch, (input, options) => {
    const combined = options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
    return globalThis.fetch(input, { ...options, signal: combined });
  }) : send;
  return requestEffect.pipe(
    Effect.map((response) => Option.getOrThrow(HttpClientResponse.toWeb(response))),
    Effect.mapError((error) => requestFailure(error.cause ?? error, error.reason._tag === "TransportError" ? "http_transport" : "http_request_invalid")),
  );
}

// Keep native fetch and JSON parse rejections on the Promise API.
export function runRequest<A>(effect: Effect.Effect<A, CamelRunFailure>): Promise<A> {
  return runCamelRun(effect, (error) => error.status !== undefined ? error.toCamelRunError() : error.cause);
}

export class CamelRunService extends Context.Service<CamelRunService, ReturnType<typeof makeTransport>>()(
  "@camelai/run/CamelRunService",
) {
  static layer(options: CamelRunOptions = {}) {
    return Layer.effect(CamelRunService, Effect.gen(function*() {
      const { apiKey, baseUrl } = resolveClientOptions(options);
      if (apiKey === undefined) return yield* missingApiKey();
      return makeTransport(baseUrl, { Authorization: `Bearer ${apiKey}` }, options.fetch);
    }));
  }
}

export const CamelRunEffect = {
  requestRaw: (method: string, path: string, options?: RawOptions) =>
    CamelRunService.use((transport) => transport.requestRaw(method, path, options)),
  requestJson: <S extends Schema.Constraint>(method: string, path: string, schema: S, options?: CamelRunRequestOptions & { body?: unknown }) =>
    CamelRunService.use((transport) => transport.requestJson(method, path, options?.body, options)).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(schema)),
    ),
};
