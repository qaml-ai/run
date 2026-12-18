/**
 * The production Worker with two test hooks for `tests/proxied-credentials.test.ts`, which stand in for the parts of
 * the platform a Miniflare run has no container for:
 *
 * - `POST /__sandbox/gateway`: a request as the sandbox makes it, sent through `CamelfsEgressGateway` (through
 *   `ctx.exports`, with the VM's props, exactly as the container's outbound intercept calls it). A WebSocket upgrade
 *   is answered with one message exchanged over the socket the gateway handed back.
 * - `POST /__sandbox/env`: the variables the shell gets for the VM's bindings at `/mount` (`egressSecretsShellEnv`).
 * - `POST /__sandbox/channel-agent`: a channel delivery's agent upsert (`ensureChannelAgent`), without the delivery.
 * - `POST /__sandbox/init-agent`: an AgentDO `initAgent` call as a delegating parent makes it (inherited bindings).
 *
 * The internet is faked: `fetch` to `*.proxied-example.com` / `*.proxied-example.net` is answered here like httpbin
 * (an echo of the request), and every request that reached "upstream" is recorded (`GET /__sandbox/upstream`).
 */
import { decodeJwt } from "jose";
import worker from "../../worker/src/index.ts";
import { egressSecretsShellEnv, githubTokenAliasEnv, type EgressSecretBinding } from "../../worker/src/lib/egress-secrets.ts";
import { ensureChannelAgent, type ChannelAgentSource } from "../../worker/src/channels/agents.ts";
import { getAgentStub } from "../../worker/src/agent/shared.ts";

export * from "../../worker/src/index.ts";

/** `responseSha256`: of the bytes the upstream answered, so a test can prove the sandbox got exactly those. */
type Seen = { url: string; method: string; headers: Record<string, string>; body: string; responseSha256?: string };
const upstream: Seen[] = [];
const realFetch = globalThis.fetch;
let exchanges = 0;
let claims: unknown;
// Only public trust details and counts go back to the test. Never echo the JWT or signed headers.
async function fakeAws(request: Request, url: URL): Promise<Response> {
  if (url.hostname === "sts.us-east-1.amazonaws.com") {
    const form = new URLSearchParams(await request.text());
    if (request.method !== "POST" || form.get("Action") !== "AssumeRoleWithWebIdentity" ||
        form.get("DurationSeconds") !== "900" || request.headers.has("authorization")) return new Response(null, { status: 400 });
    const { iss, sub, aud } = decodeJwt(form.get("WebIdentityToken")!);
    claims = { issuer: iss, subject: sub, audience: aud, role: form.get("RoleArn") };
    exchanges++;
    if (form.get("RoleArn")?.endsWith("/Denied")) return new Response("private-sts-diagnostic", { status: 403 });
    return new Response(`<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials>
      <AccessKeyId>FAKEID</AccessKeyId><SecretAccessKey>test-only</SecretAccessKey>
      <SessionToken>test-session</SessionToken><Expiration>${new Date(Date.now() + 900_000).toISOString()}</Expiration>
      </Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`);
  }
  const signed = request.headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 Credential=FAKEID/") &&
    request.headers.get("x-amz-security-token") === "test-session";
  if (signed && url.pathname === "/error") return new Response("private-aws-diagnostic", { status: 403 });
  return Response.json({ signed: !!signed, exchanges, claims });
}

async function echo(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const headers = Object.fromEntries(request.headers);
  const body = request.body ? await request.text() : "";
  upstream.push({ url: request.url, method: request.method, headers, body });
  if (url.pathname === "/redirect") {
    return new Response(null, { status: 302, headers: { location: `https://elsewhere.proxied-example.net/?k=${encodeURIComponent(headers["x-key"] ?? "")}` } });
  }
  if (url.pathname === "/stored") return Response.json({ stored: "nothing echoed here" });
  if (url.pathname === "/as-zip") {
    // An echo labelled as a binary type: passed on as it is.
    return new Response(JSON.stringify({ headers, data: body }), { headers: { "content-type": "application/zip" } });
  }
  if (url.pathname === "/as-base64") {
    // An echo of the request encoded as base64 and hex (as some APIs return payloads).
    const raw = new TextEncoder().encode(JSON.stringify({ headers }));
    const hex = Array.from(raw, (b) => b.toString(16).padStart(2, "0")).join("");
    return Response.json({ b64: btoa(String.fromCharCode(...raw)), hex });
  }
  if (url.pathname === "/pack") {
    // A git pack-like binary body.
    const pack = new Uint8Array(70_000);
    for (let i = 0; i < pack.length; i++) pack[i] = (i * 2654435761) >>> 24;
    return new Response(pack, { headers: { "content-type": "application/x-git-upload-pack-result" } });
  }
  if (url.pathname === "/zstd") {
    // An answer labelled zstd (opaque bytes, sent as they are): its framing headers must reach the sandbox unmodified.
    const bytes = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, ...new TextEncoder().encode(`opaque ${headers["x-key"] ?? ""}`)]);
    return new Response(bytes, {
      encodeBody: "manual",
      headers: { "content-type": "application/json", "content-encoding": "zstd", "content-length": String(bytes.length), vary: "Accept-Encoding" },
    } as ResponseInit);
  }
  if (url.pathname === "/ws") {
    // A WebSocket upgrade: the upstream end answers each message with "echo:<message>".
    const pair = new WebSocketPair();
    const server = pair[1];
    server.accept();
    server.addEventListener("message", (e) => server.send(`echo:${String(e.data)}`));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  if (url.pathname === "/chunked") {
    // No Content-Length (chunked, as HTTP/2 and compressed responses are), in two chunks that split the echo.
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
  const url = new URL(request.url);
  const host = url.hostname.toLowerCase();
  if (host.endsWith(".amazonaws.com")) return fakeAws(request, url);
  // A connection failure whose message holds the URL (as runtime fetch errors can): the gateway must not pass it on.
  if (host === "down.proxied-example.com") throw new TypeError(`fetch failed: ${request.url}`);
  if (host === "github.com" || host === "api.github.com") {
    if (host === "github.com" && url.pathname.endsWith("/info/refs") && !request.headers.has("authorization")) {
      const lower = url.pathname.toLowerCase();
      const isPrivate = lower.startsWith("/acme/private") || lower.startsWith("/other/private") || lower.startsWith("/private/");
      if (isPrivate) return new Response("Unauthorized\n", { status: 401 });
      return new Response("001e# service=git-upload-pack\n0000", {
        status: 200,
        headers: { "content-type": "application/x-git-upload-pack-advertisement" },
      });
    }
    const res = await echo(request);
    if (res.webSocket) return res;
    const bytes = new Uint8Array(await res.clone().arrayBuffer());
    upstream.at(-1)!.responseSha256 = await sha256Hex(bytes);
    return res;
  }
  if (host.endsWith(".proxied-example.com") || host.endsWith(".proxied-example.net")) {
    const res = await echo(request);
    if (res.webSocket) return res;
    // A tee: the original still streams in its own chunks.
    const bytes = new Uint8Array(await res.clone().arrayBuffer());
    upstream.at(-1)!.responseSha256 = await sha256Hex(bytes);
    return res;
  }
  return realFetch(request);
}) as typeof fetch;

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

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
      if (res.webSocket) {
        // An upgrade: one message through the socket the sandbox got, to show it is the upstream's, untouched.
        const ws = res.webSocket;
        ws.accept();
        const reply = new Promise<string>((resolve) => ws.addEventListener("message", (e) => resolve(String(e.data))));
        ws.send("ping");
        const message = await reply;
        ws.close(1000, "done");
        return Response.json({ status: res.status, headers: Object.fromEntries(res.headers), body: "", sha256: "", webSocket: true, message });
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      const sha256 = await sha256Hex(bytes);
      return Response.json({ status: res.status, headers: Object.fromEntries(res.headers), body: new TextDecoder().decode(bytes), sha256 });
    }
    if (url.pathname === "/__sandbox/env") {
      const { bindings } = (await request.json()) as { bindings: EgressSecretBinding[] };
      return Response.json({ ...githubTokenAliasEnv(bindings), ...egressSecretsShellEnv(bindings) });
    }
    if (url.pathname === "/__sandbox/channel-agent") {
      const { source, agentKey } = (await request.json()) as { source: ChannelAgentSource; agentKey: string };
      try {
        return Response.json(await ensureChannelAgent(env as never, source, agentKey));
      } catch (err) {
        const e = err as { status?: number; code?: string; message?: string };
        return Response.json({ error: { code: e.code ?? "error", message: e.message ?? String(err) } }, { status: e.status ?? 500 });
      }
    }
    if (url.pathname === "/__sandbox/init-agent") {
      const { agentId, incoming } = (await request.json()) as { agentId: string; incoming: Record<string, unknown> };
      const result = await getAgentStub(env as never, agentId).initAgent(incoming as never);
      return Response.json({ egressSecrets: (result as { config: { egressSecrets?: unknown } }).config.egressSecrets ?? [] });
    }
    if (url.pathname === "/__sandbox/upstream") {
      const out = [...upstream];
      upstream.length = 0;
      return Response.json(out);
    }
    return (worker as unknown as { fetch(r: Request, e: never, c: ExecutionContext): Promise<Response> }).fetch(request, env, ctx);
  },
};
