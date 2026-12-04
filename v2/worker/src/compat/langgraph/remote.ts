/**
 * A read-only client for the customer's LangGraph Agent Server / LangSmith Deployment.
 *
 * The URL is customer-supplied, so every request goes through camelRun's outbound SSRF guard
 * (`assertSafeWebhookUrl`: https only, no credentials in the URL, no private, loopback, link-local or metadata
 * addresses or internal hostnames), never follows a redirect, has a deadline and a bounded response, and counts
 * against a per-import request budget. The API key lives only in this object for the length of one request: it
 * is sent as `x-api-key` and scrubbed from any error text.
 */

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest } from "effect/http";
import { runLegacy } from "../../api/support.ts";
import { JsonText } from "../schema.ts";
import { EgressHttpClient } from "../../effect/egress.ts";
import { BadRequestError, InternalDefectError, ProviderError, RateLimitError, toApiError } from "../../effect/errors.ts";
import { assertSafeWebhookUrl, assertSafeWebhookUrlEffect, type WebhookUrlEnv } from "../../lib/webhook-url.ts";

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const decodeJson = Schema.decodeUnknownEffect(JsonText);

export class AgentServerClient {
  readonly origin: string;
  private readonly basePath: string;
  private requests = 0;
  private readonly apiKey: string;
  private readonly env: WebhookUrlEnv;
  private readonly maxRequests: number;

  // No parameter properties: tests load this file under Node's strip-only TypeScript.
  constructor(rawUrl: unknown, apiKey: string, env: WebhookUrlEnv, maxRequests: number) {
    this.apiKey = apiKey;
    this.env = env;
    this.maxRequests = maxRequests;
    let base: URL;
    try {
      base = assertSafeWebhookUrl(rawUrl, env);
    } catch (error) {
      const message = error instanceof Error ? error.message.replace(/^Webhook URL/, "The Agent Server URL") : "invalid URL";
      throw toApiError(new BadRequestError({ code: "invalid_source_url", message }));
    }
    if (base.search || base.hash) {
      throw toApiError(new BadRequestError({ code: "invalid_source_url", message: "The Agent Server URL must not have a query string or fragment" }));
    }
    this.origin = base.origin;
    this.basePath = base.pathname.replace(/\/+$/, "");
  }

  get requestCount(): number {
    return this.requests;
  }

  /** Scrub the key from text that may echo it (an error body, an exception message). */
  scrub(text: string): string {
    return this.apiKey ? text.split(this.apiKey).join("[redacted]") : text;
  }

  async request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    return runLegacy(this.requestEffect<T>(method, path, body).pipe(Effect.provide(EgressHttpClient.layer)));
  }

  requestEffect<T>(method: "GET" | "POST", path: string, body?: unknown) {
    return AgentServerClient.sourceRequestEffect<T>(this, method, path, body);
  }

  private static readonly sourceRequestEffect = Effect.fn("LangGraph.sourceRequest")(function*<T>(
    client: AgentServerClient, method: "GET" | "POST", path: string, body?: unknown,
  ) {
    if (client.requests >= client.maxRequests) {
      return yield* new RateLimitError({
        code: "import_budget_exhausted",
        message: `This import call reached its budget of ${client.maxRequests} source requests`,
      });
    }
    client.requests++;
    const url = yield* assertSafeWebhookUrlEffect(`${client.origin}${client.basePath}${path}`, client.env);
    const outgoing = HttpClientRequest.make(method)(url, {
      headers: { "x-api-key": client.apiKey, accept: "application/json" },
    });
    const sourceUnreachable = (message: string) => new ProviderError({
      code: "source_unreachable",
      message: client.scrub(`${method} ${path} failed: ${message}`).slice(0, 300),
    });
    const request = body === undefined ? outgoing : yield* Effect.try({
      try: () => HttpClientRequest.setBody(outgoing, HttpBody.raw(JSON.stringify(body), { contentType: "application/json" })),
      catch: (error) => sourceUnreachable(error instanceof Error ? error.message : String(error)),
    });
    const baseFetch = yield* FetchHttpClient.Fetch;
    let transportMessage: string | undefined;
    let receivedHeaders = false;
    const fetchSource: typeof globalThis.fetch = async (input, init) => {
      try {
        const res = await baseFetch(String(input), { ...init, redirect: "manual" });
        receivedHeaders = true;
        if (res.status < 300 || res.status >= 400) return res;
        // Refuse redirects from the response status, before considering their body size.
        await res.body?.cancel();
        return new Response(null, { status: res.status });
      } catch (error) {
        transportMessage = error instanceof Error ? error.message : String(error);
        throw error;
      }
    };
    const egress = yield* EgressHttpClient;
    const { response, bytes } = yield* egress.fetchWithPolicy(request, {
      attemptTimeoutMs: REQUEST_TIMEOUT_MS,
      totalTimeoutMs: REQUEST_TIMEOUT_MS,
      maxResponseBytes: MAX_RESPONSE_BYTES,
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetchSource),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.mapError((error) => {
        if (error._tag === "PayloadTooLargeError") {
          return new ProviderError({ code: "source_response_too_large", message: `A source response exceeded ${MAX_RESPONSE_BYTES} bytes` });
        }
        const message = transportMessage ?? error.message;
        if (!receivedHeaders) return sourceUnreachable(message);
        const sanitized = client.scrub(message).slice(0, 300);
        return new InternalDefectError({ code: "internal_error", message: sanitized, cause: new Error(sanitized) });
      }),
    );
    const { status } = response;
    if (status >= 300 && status < 400) {
      return yield* new ProviderError({
        code: "source_redirect_refused",
        message: `${method} ${path} answered with a redirect (${status}); redirects are not followed`,
      });
    }
    if (status === 401 || status === 403) {
      return yield* new BadRequestError({
        code: "source_unauthorized",
        message: `The Agent Server refused the API key (${status})`,
      });
    }
    const text = new TextDecoder().decode(bytes);
    if (status < 200 || status >= 300) {
      return yield* new ProviderError({
        code: "source_error",
        message: client.scrub(`${method} ${path} returned ${status}: ${text}`).slice(0, 300),
      });
    }
    return (yield* decodeJson(text).pipe(Effect.mapError(() => new ProviderError({
      code: "source_error",
      message: `${method} ${path} did not return JSON`,
    })))) as T;
  });
}
