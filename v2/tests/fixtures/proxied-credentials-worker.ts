/**
 * The production Worker with two test hooks for `tests/proxied-credentials.test.ts`, which stand in for the parts of
 * the platform a Miniflare run has no container for:
 *
 * - `POST /__sandbox/gateway`: a request as the sandbox makes it, sent through `CamelfsEgressGateway` (through
 *   `ctx.exports`, with the VM's props, exactly as the container's outbound intercept calls it).
 * - `POST /__sandbox/env`: the variables the shell gets for the VM's bindings at `/mount` (`egressSecretsShellEnv`).
 *
 * The internet is faked: `fetch` to `*.proxied-example.com` / `*.proxied-example.net` is answered here like httpbin
 * (an echo of the request), and every request that reached "upstream" is recorded (`GET /__sandbox/upstream`).
 */
import worker from "../../worker/src/index.ts";
import { egressSecretsShellEnv, type EgressSecretBinding } from "../../worker/src/lib/egress-secrets.ts";

export * from "../../worker/src/index.ts";

type Seen = { url: string; method: string; headers: Record<string, string>; body: string };
const upstream: Seen[] = [];
const realFetch = globalThis.fetch;

async function echo(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const headers = Object.fromEntries(request.headers);
  const body = request.body ? await request.text() : "";
  upstream.push({ url: request.url, method: request.method, headers, body });
  if (url.pathname === "/redirect") {
    return new Response(null, { status: 302, headers: { location: `https://elsewhere.proxied-example.net/?k=${encodeURIComponent(headers["x-key"] ?? "")}` } });
  }
  if (url.pathname === "/stored") return Response.json({ stored: "nothing echoed here" });
  if (url.pathname === "/chunked") {
    // No Content-Length (chunked, as HTTP/2 and compressed responses are): still masked whole, with the header.
    const text = JSON.stringify({ headers, url: request.url, data: body });
    const bytes = new TextEncoder().encode(text);
    const cut = Math.floor(bytes.length / 2);
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(bytes.subarray(0, cut)); c.enqueue(bytes.subarray(cut)); c.close(); } });
    return new Response(stream, { headers: { "content-type": "application/json" } });
  }
  const json = JSON.stringify({ headers, url: request.url, args: Object.fromEntries(url.searchParams), data: body });
  return new Response(json, { headers: { "content-type": "application/json", "content-length": String(new TextEncoder().encode(json).length), etag: '"upstream"' } });
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input as RequestInfo, init);
  const host = new URL(request.url).hostname;
  // A connection failure whose message holds the URL (as runtime fetch errors can): the gateway must not pass it on.
  if (host === "down.proxied-example.com") throw new TypeError(`fetch failed: ${request.url}`);
  if (host.endsWith(".proxied-example.com") || host.endsWith(".proxied-example.net")) return echo(request);
  return realFetch(request);
}) as typeof fetch;

interface GatewayCall {
  tenantId: string;
  bindings: EgressSecretBinding[];
  allowedHosts: string[] | null;
  request: { url: string; method?: string; headers?: Record<string, string>; body?: string };
}

export default {
  async fetch(request: Request, env: never, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/__sandbox/gateway") {
      const call = (await request.json()) as GatewayCall;
      const exports = (ctx as unknown as { exports: { CamelfsEgressGateway: (o: { props: unknown }) => Fetcher } }).exports;
      const gateway = exports.CamelfsEgressGateway({ props: { allowedHosts: call.allowedHosts, secrets: { tenantId: call.tenantId, bindings: call.bindings } } });
      // The container gets redirects as they are (it follows them itself, each hop through the gateway again).
      const res = await gateway.fetch(new Request(call.request.url, { method: call.request.method ?? "GET", headers: call.request.headers ?? {}, body: call.request.body, redirect: "manual" }));
      return Response.json({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() });
    }
    if (url.pathname === "/__sandbox/env") {
      const { bindings } = (await request.json()) as { bindings: EgressSecretBinding[] };
      return Response.json(egressSecretsShellEnv(bindings));
    }
    if (url.pathname === "/__sandbox/upstream") {
      const out = [...upstream];
      upstream.length = 0;
      return Response.json(out);
    }
    return (worker as unknown as { fetch(r: Request, e: never, c: ExecutionContext): Promise<Response> }).fetch(request, env, ctx);
  },
};
