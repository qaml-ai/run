import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Schedule from "effect/Schedule";
import { FetchHttpClient, HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http";
import { readResponseBytesBounded, ResponseTooLargeError } from "../lib/egress.ts";
import { PayloadTooLargeError, ProviderError, UpstreamTimeoutError } from "./errors.ts";

type EgressError = PayloadTooLargeError | ProviderError | UpstreamTimeoutError;

export interface EgressPolicy {
  readonly attemptTimeoutMs: number;
  readonly totalTimeoutMs: number;
  readonly maxResponseBytes: number;
  readonly retrySchedule?: Schedule.Schedule<unknown, EgressError>;
}

const upstreamTimeout = () => Effect.fail(new UpstreamTimeoutError({
  code: "upstream_timeout",
  message: "Upstream request timed out",
}));

const providerError = () => new ProviderError({ code: "upstream_error", message: "Upstream request failed" });

function egressService(base: HttpClient.HttpClient) {
  const client = HttpClient.withScope(base);
  return {
    fetchWithPolicy: Effect.fn("EgressHttpClient.fetchWithPolicy")(function*(
      request: HttpClientRequest.HttpClientRequest, policy: EgressPolicy,
    ) {
      const attempt = Effect.gen(function*() {
        const response = yield* client.execute(request).pipe(Effect.mapError(providerError));
        const web = Option.getOrUndefined(HttpClientResponse.toWeb(response));
        if (web === undefined) return yield* Effect.fail(providerError());
        const bytes = yield* Effect.tryPromise({
          try: (signal) => {
            const body = web.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal });
            return readResponseBytesBounded(body ? new Response(body, { headers: web.headers }) : web, policy.maxResponseBytes);
          },
          catch: (cause) => cause instanceof ResponseTooLargeError
            ? new PayloadTooLargeError({ code: "payload_too_large", message: cause.message })
            : providerError(),
        });
        return { response, bytes };
      }).pipe(
        Effect.scoped,
        Effect.timeout(policy.attemptTimeoutMs),
        Effect.catchTag("TimeoutError", upstreamTimeout),
      );
      const fetch = policy.retrySchedule
        ? attempt.pipe(Effect.retry({ schedule: policy.retrySchedule, until: (error) => error._tag === "PayloadTooLargeError" }))
        : attempt;
      return yield* fetch.pipe(Effect.timeout(policy.totalTimeoutMs), Effect.catchTag("TimeoutError", upstreamTimeout));
    }),
  };
}

export class EgressHttpClient extends Context.Service<EgressHttpClient, ReturnType<typeof egressService>>()("camelrun/EgressHttpClient") {
  static readonly layer = Layer.effect(EgressHttpClient, Effect.map(HttpClient.HttpClient, egressService)).pipe(
    Layer.provide(FetchHttpClient.layer),
  );

  static testLayer(fetch: typeof globalThis.fetch): Layer.Layer<EgressHttpClient> {
    return EgressHttpClient.layer.pipe(Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, fetch)));
  }
}
