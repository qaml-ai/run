import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Cause, Effect, Layer, Option, Result, Schema } from "effect";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientError, HttpClientRequest, type HttpMethod } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { useCallback, useContext, useEffect, useMemo, useRef } from "react";

export class ApiError extends Error {
  status: number;
  code?: string;
  retryAfter?: number;
  declare readonly payload?: unknown;

  constructor(status: number, message: string, code?: string, retryAfter?: number, payload?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    Object.defineProperty(this, "payload", { value: payload });
  }

  get retryAfterSeconds() { return this.retryAfter; }
  get isForbidden() { return this.status === 403; }
}

export class ConsoleApiError extends Schema.TaggedError<ConsoleApiError>()("ConsoleApiError", {
  status: Schema.Number,
  message: Schema.String,
  code: Schema.optionalKey(Schema.String),
  retryAfter: Schema.optionalKey(Schema.Number),
  payload: Schema.Unknown,
}) {
  toApiError() {
    return new ApiError(this.status, this.message, this.code, this.retryAfter, this.payload);
  }
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  cache?: RequestCache;
  response?: "json" | "json-or-null";
  errorMessage?: (status: number) => string;
}

const consoleHeader = "X-Agent-Runtime-Console";
const consoleFetch: typeof globalThis.fetch = async (input, init) => {
  const target = input instanceof URL && input.origin === globalThis.location?.origin && !input.pathname.startsWith("//")
    ? input.pathname + input.search + input.hash
    : input;
  const { "x-agent-runtime-console": csrf, "content-type": contentType, ...headers } =
    Object.fromEntries(new Headers(init?.headers));
  return globalThis.fetch(target, {
    ...init,
    headers: {
      ...headers,
      ...(contentType === undefined ? {} : { "Content-Type": contentType }),
      ...(csrf === undefined ? {} : { [consoleHeader]: csrf }),
    },
  });
};

const httpLayer = FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, consoleFetch)));
export const consoleRuntime = Atom.runtime(httpLayer);

const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));
const errorFields = Schema.decodeUnknownOption(Schema.Struct({
  error: Schema.optionalKey(Schema.Unknown),
  message: Schema.optionalKey(Schema.Unknown),
  code: Schema.optionalKey(Schema.Unknown),
}));
const stringValue = (value: unknown) => typeof value === "string" ? value : undefined;

function httpError(status: number, headers: Headers, payload: unknown, fallback?: string) {
  const outer = Option.getOrUndefined(errorFields(payload));
  const detail = Option.getOrUndefined(errorFields(outer?.error));
  const message = stringValue(outer?.error) ?? stringValue(detail?.message) ?? fallback ?? `HTTP ${status}`;
  const code = stringValue(detail?.code) ?? stringValue(outer?.code);
  const retryAfter = Number(headers.get("Retry-After"));
  return new ConsoleApiError({
    status, message, payload,
    ...(code === undefined ? {} : { code }),
    ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfter } : {}),
  });
}

const requestEffect = Effect.fn("Console.request")(function*<T>(target: string, init: RequestOptions, schema?: Schema.Decoder<T>) {
  const method = init.method ?? (init.body === undefined ? "GET" : "POST");
  const httpRequest = HttpClientRequest.make(method as HttpMethod.HttpMethod)(target, {
    headers: {
      ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(method === "GET" || method === "HEAD" ? {} : { [consoleHeader]: "1" }),
      ...init.headers,
    },
  });
  const response = yield* HttpClient.execute(init.body === undefined ? httpRequest
    : HttpClientRequest.setBody(httpRequest, HttpBody.raw(JSON.stringify(init.body), {
      contentType: httpRequest.headers["content-type"],
    }))).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { credentials: "same-origin", cache: init.cache }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  );
  const headers = new Headers(response.headers);
  const body = yield* response.text;
  const json = decodeJson(body);
  if (response.status < 200 || response.status >= 300) {
    const payload = Result.isSuccess(json) ? json.success : body || undefined;
    return yield* httpError(response.status, headers, payload, init.errorMessage?.(response.status));
  }
  if (init.response === "json" && Result.isFailure(json)) return yield* Effect.fail(json.failure);
  const value = Result.isSuccess(json) ? json.success : init.response === "json-or-null" ? null : body || undefined;
  // Older servers can return partial or extended payloads. Keep the wire value when the codec does not match.
  const decoded = schema && Schema.decodeUnknownResult(schema, { onExcessProperty: "error" })(value);
  return { value: decoded && Result.isSuccess(decoded) ? decoded.success : value as T, headers };
});

function publicError(error: unknown): unknown {
  if (error instanceof ConsoleApiError) return error.toApiError();
  if (HttpClientError.isHttpClientError(error) && "cause" in error.reason) return error.reason.cause;
  return error;
}

export async function request<T>(target: string, init: RequestOptions = {}, schema?: Schema.Decoder<T>) {
  init.signal?.throwIfAborted();
  try {
    return await Effect.runPromise(requestEffect(target, init, schema).pipe(Effect.provide(httpLayer)), { signal: init.signal });
  } catch (error) {
    throw init.signal?.aborted ? init.signal.reason : publicError(error);
  }
}

/** A hidden tab catches up once after a skipped tick, then waits a full interval. */
export function pollWhileVisible(reload: () => void, ms: number) {
  let skipped = false;
  const tick = () => {
    skipped = document.visibilityState === "hidden";
    if (!skipped) reload();
  };
  let timer = setInterval(tick, ms);
  const onVisibilityChange = () => {
    if (!skipped || document.visibilityState !== "visible") return;
    clearInterval(timer);
    timer = setInterval(tick, ms);
    tick();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

interface Read<T> {
  target: string;
  schema?: Schema.Decoder<T>;
  intervalMs?: number;
}

interface ReadState<T> {
  read: Read<T>;
  data?: T;
  error?: ApiError;
}

function readAtom<T>() {
  return consoleRuntime.fn((read: Read<T>, get) => requestEffect<T>(read.target, {}, read.schema).pipe(
    Effect.matchCause({
      onSuccess: ({ value }): ReadState<T> => ({ read, data: value }),
      onFailure: (cause): ReadState<T> => {
        const previous = Option.flatMap(get.self<AsyncResult.AsyncResult<ReadState<T>, never>>(), AsyncResult.value);
        const error = publicError(Cause.squash(cause));
        return { read, data: Option.getOrUndefined(previous)?.data, error: error instanceof ApiError ? error : new ApiError(0, String(error)) };
      },
    }),
  ));
}

export function useConsoleApi<T>(target: string | undefined, intervalMs?: number, schema?: Schema.Decoder<T>) {
  const registry = useContext(RegistryContext);
  const atom = useMemo(readAtom<T>, []);
  const read = useMemo(() => target ? { target, intervalMs, schema } : undefined, [target, intervalMs, schema]);
  const active = useRef<Read<T> | undefined>(undefined);
  const state = Option.getOrUndefined(AsyncResult.value(useAtomValue(atom)));
  const start = useCallback(() => {
    if (!read || active.current !== read) return false;
    registry.set(atom, read);
    return true;
  }, [registry, atom, read]);
  const reload = useCallback(async () => {
    if (start()) await Effect.runPromiseExit(AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }));
  }, [start, registry, atom]);

  useEffect(() => {
    if (!read) return;
    active.current = read;
    start();
    const stop = read.intervalMs ? pollWhileVisible(start, read.intervalMs) : undefined;
    return () => {
      active.current = undefined;
      stop?.();
      // The registry may keep idle atoms around. End the request as soon as the view stops using it.
      registry.set(atom, Atom.Interrupt);
    };
  }, [registry, atom, read, start]);

  return { data: state?.data, error: state?.error, loading: !!read && state?.read !== read, reload };
}
