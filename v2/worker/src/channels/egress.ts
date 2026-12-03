import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { EgressHttpClient } from "../effect/egress.ts";
import type { AdapterManifest } from "./contract.ts";

/**
 * The egress gateway every adapter's `ctx.fetch` goes through. First-party adapters run in-process, but they get the
 * same gateway uploaded adapters will: only the manifest's hosts, https only (a configured test base may be http on
 * loopback), no redirects, a deadline per call, and `{{secret.name}}` placeholders substituted only in requests to
 * the hosts declared for that secret. An adapter never holds a token; it holds a placeholder.
 */

const PLACEHOLDER = /\{\{secret\.([A-Za-z0-9_]+)\}\}/g;
const DEFAULT_DEADLINE_MS = 15_000;

export class EgressBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EgressBlockedError";
  }
}

export interface EgressOptions {
  manifest: AdapterManifest;
  secrets: Record<string, string>;
  /** Extra hosts allowed for this deployment (a test stub's host), from operator config, never tenant input. */
  extraHosts?: string[];
  fetcher?: typeof fetch;
  deadlineMs?: number;
}

function hostAllowed(host: string, allowed: string[]): boolean {
  return allowed.some(entry => entry === host);
}

function substitute(value: string, secrets: Record<string, string>, host: string, manifest: AdapterManifest, extraHosts: string[]): string {
  return value.replace(PLACEHOLDER, (_match, name: string) => {
    const declared = manifest.secrets.find(entry => entry.name === name);
    if (!declared) throw new EgressBlockedError(`Adapter ${manifest.id} used undeclared secret '${name}'`);
    const hosts = [...(declared.hosts ?? manifest.egressHosts), ...extraHosts];
    if (!hostAllowed(host, hosts)) throw new EgressBlockedError(`Secret '${name}' may not be sent to ${host}`);
    const secret = secrets[name];
    if (secret === undefined) throw new EgressBlockedError(`Secret '${name}' is not configured on this channel`);
    return secret;
  });
}

function outgoingRequest(options: EgressOptions, request: Request) {
  const extraHosts = options.extraHosts ?? [];
  const allowed = [...options.manifest.egressHosts, ...extraHosts];
  const rawUrl = request.url;
  let url: URL;
  try {
    // The host is read before substitution, so a secret can never choose where it goes.
    url = new URL(rawUrl.replace(PLACEHOLDER, "x").replace(/%7B%7Bsecret\.[A-Za-z0-9_]+%7D%7D/g, "x"));
  } catch {
    throw new EgressBlockedError("Adapter request URL is invalid");
  }
  if (!hostAllowed(url.host, allowed)) {
    throw new EgressBlockedError(`Adapter ${options.manifest.id} may not reach ${url.host}`);
  }
  const loopbackTest = extraHosts.includes(url.host) && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  if (url.protocol !== "https:" && !loopbackTest) {
    throw new EgressBlockedError("Adapter requests must use https");
  }
  // The URL parser percent-encodes `{` and `}` in a path, so both spellings of a placeholder are substituted.
  const expand = (value: string) => substitute(value, options.secrets, url.host, options.manifest, extraHosts);
  const finalUrl = expand(rawUrl).replace(/%7B%7Bsecret\.([A-Za-z0-9_]+)%7D%7D/g, (_m, name: string) => expand(`{{secret.${name}}}`));
  if (URL.parse(finalUrl)?.origin !== url.origin) throw new EgressBlockedError("Adapter credentials may not change the request origin");
  const headers = new Headers();
  request.headers.forEach((value, key) => headers.set(key, expand(value)));
  return HttpClientRequest.make(request.method as HttpClientRequest.HttpClientRequest["method"])(finalUrl, {
    headers: Object.fromEntries(headers),
  });
}

const requestError = (error: unknown) => error instanceof Error ? error : new TypeError("Adapter request failed");
const redirected = (status: number) => status >= 300 && status < 400;

export const channelEgressRequest = Effect.fn("ChannelEgress.request")(function*(
  options: EgressOptions, input: RequestInfo | URL, init?: RequestInit,
) {
  const request = yield* Effect.try({ try: () => new Request(input, init), catch: requestError });
  const outgoing = yield* Effect.try({ try: () => outgoingRequest(options, request), catch: requestError });
  const body = request.body ? yield* Effect.tryPromise({ try: () => request.arrayBuffer(), catch: requestError }) : undefined;
  const egress = yield* EgressHttpClient;
  const fetch = yield* FetchHttpClient.Fetch;
  const deadline = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const files = options.manifest.capabilities.files;
  const maxResponseBytes = request.method === "GET" && files.in ? files.maxInBytes : Infinity;
  const { response, bytes } = yield* egress.fetchWithPolicy(body === undefined ? outgoing : outgoing.pipe(
    HttpClientRequest.setBody(HttpBody.raw(body, { contentType: outgoing.headers["content-type"] })),
  ), {
    attemptTimeoutMs: deadline, totalTimeoutMs: deadline, maxResponseBytes,
  }).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
      const response = await fetch(input, init);
      if (!redirected(response.status) || !response.body) return response;
      void response.body.cancel().catch(() => undefined);
      return new Response(null, { status: response.status, headers: response.headers });
    }),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.mapError((error) => {
      switch (error._tag) {
        case "UpstreamTimeoutError": return new DOMException(error.message, "TimeoutError");
        case "PayloadTooLargeError": return new Error(`over the ${Math.round(maxResponseBytes / 1e6)} MB limit`);
        case "ProviderError": return new TypeError(error.message);
      }
    }),
  );
  if (redirected(response.status)) {
    return yield* Effect.fail(new EgressBlockedError(`Adapter request was redirected (HTTP ${response.status}); redirects are not followed`));
  }
  const web = Option.getOrThrow(HttpClientResponse.toWeb(response));
  return new Response(web.body ? bytes : null, { status: web.status, statusText: web.statusText, headers: web.headers });
});

export function createEgressFetch(options: EgressOptions): typeof fetch {
  const layer = options.fetcher ? EgressHttpClient.testLayer(options.fetcher) : EgressHttpClient.layer;
  return async (input, init) => {
    const signal = init?.signal ?? undefined;
    try {
      return await Effect.runPromise(channelEgressRequest(options, input, init).pipe(Effect.provide(layer)), { signal });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw error;
    }
  };
}

/** Scrub a URL for logs: no path segment that could carry a token (Telegram puts the token in the path). */
export function safeUrlForLog(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "(invalid url)";
  }
}
