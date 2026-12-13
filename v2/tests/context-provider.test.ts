import assert from "node:assert/strict";
import { test } from "node:test";
import { handleConsoleRequest, sealConsoleSession } from "../ingress/console.ts";
import { ADMIN_SECRET, AgentCoreWorld, createTenant } from "./helpers/agentcore-harness.ts";
import { ContextConnection, contextTenant } from "../worker/src/context-oauth.ts";
import { executeWebFetch } from "../worker/src/pi/tool-guards.ts";
import type { Env } from "../worker/src/types.ts";

const url = "https://example.org/page";
function fixture() {
  const env = {
    ALLOW_DEV_VAULT_SECRET: "1", VOICE_PUBLIC_URL: "https://runtime.example",
    CONTEXT_OAUTH_CLIENT_ID: "fixture", CONTEXT_OAUTH_CLIENT_SECRET: crypto.randomUUID(),
  } as Env;
  const data = new Map<string, any>();
  const kv = { list: ({ prefix }: { prefix: string }) => [...data].filter(([k]) => k.startsWith(prefix)), get: data.get.bind(data), put: data.set.bind(data), delete: data.delete.bind(data) } as unknown as DurableObjectStorage["kv"];
  const calls: { endpoint: string; form: URLSearchParams }[] = [];
  let fail: (() => Promise<Response>) | undefined;
  const conn = new ContextConnection(env, kv, async (input, init) => {
    calls.push({ endpoint: String(input), form: init!.body as URLSearchParams });
    if (fail) return fail();
    return Response.json({ access_token: "access" + calls.length, refresh_token: "refresh" + calls.length, expires_in: 3600 });
  });
  const start = async () => new URL((await conn.start("tenant", "browser")).authorizeUrl).searchParams;
  return { env, data, calls, conn, start, fail: (fn = async () => new Response("private diagnostic", { status: 400 })) => { fail = fn; } };
}

test("Context.dev PKCE binds the tenant, consumes state once, seals credentials and revokes on disconnect", async () => {
  const { env, data, calls, conn, start } = fixture();
  const params = await start();
  const state = params.get("state")!;
  assert.equal(await contextTenant(env, state), "tenant");
  await assert.rejects(contextTenant(env, state + "x"));
  assert.equal(params.get("redirect_uri"), "https://runtime.example/v2/providers/context/oauth/callback");
  assert.equal(params.get("scope"), "data:execute");
  assert.equal(params.get("code_challenge_method"), "S256");
  assert.ok(!params.has("client_secret") && !params.has("code_verifier"));
  await assert.rejects(conn.finish("other", "code", "browser"));
  await conn.finish(state, "code", "browser");
  await assert.rejects(conn.finish(state, "code", "browser"));
  const verifier = calls[0]!.form.get("code_verifier")!;
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  assert.equal(Buffer.from(hash).toString("base64url"), params.get("code_challenge"));
  assert.equal(calls[0]!.form.get("redirect_uri"), params.get("redirect_uri"));
  assert.equal(calls[0]!.endpoint, "https://www.context.dev/oauth2/token");
  assert.doesNotMatch(JSON.stringify([...data]), /access1|refresh1/);
  assert.equal(await conn.access(), "access1");
  assert.equal((await conn.disconnect()).revoked, true);
  assert.equal(calls[1]!.endpoint, "https://www.context.dev/oauth2/revoke");
  assert.equal(calls[1]!.form.get("token"), "refresh1");
  assert.equal(await conn.access(), null);
});

test("expired or incomplete state, denied consent and failed exchanges never install credentials", async () => {
  const { conn, data, calls, start, fail } = fixture();
  for (const problem of ["expired", "missing", "denied", "exchange"]) {
    const state = (await start()).get("state")!;
    const pending = data.get("context_pending");
    if (problem === "expired") pending.expiresAt = Date.now() - 1;
    if (problem === "missing") delete pending.verifier;
    if (problem === "exchange") fail();
    await assert.rejects(conn.finish(state, problem === "denied" ? "" : "code", "browser"), error => !String(error).includes("private diagnostic"));
    await assert.rejects(conn.finish(state, "code", "browser"));
    assert.equal(conn.status().connected, false);
  }
  assert.equal(calls.length, 1);
});

test("concurrent pre-expiry refresh rotates once, then a 401 retries once with fresh OAuth", async () => {
  const { conn, data, calls, start } = fixture();
  await conn.finish((await start()).get("state")!, "code", "browser");
  data.get("context_oauth").expiresAt = Date.now() + 1000;
  assert.deepEqual(await Promise.all([conn.access(), conn.access()]), ["access2", "access2"]);
  assert.equal(calls[1]!.form.get("refresh_token"), "refresh1");
  const sent: string[] = [];
  const page = await executeWebFetch({ url, maxChars: 4 }, {
    credential: async (_, rejected) => ({ token: (await conn.access(rejected))!, oauth: true }),
    fetcher: async (_, init) => {
      sent.push(new Headers(init?.headers).get("Authorization")!);
      return sent.length === 1 ? new Response(null, { status: 401 }) : Response.json({ url: "https://example.org/final", markdown: { success: true, data: "hello" } });
    },
  });
  assert.deepEqual(sent, ["Bearer access2", "Bearer access3"]);
  assert.equal(calls[2]!.form.get("refresh_token"), "refresh2");
  assert.equal(page.body, "hell");
  assert.equal(page.url, "https://example.org/final");
  assert.equal(await conn.access("access2"), "access3");
  assert.equal(calls.length, 3);
});

test("web_fetch uses Context.dev, Firecrawl then direct, enforcing URL guards and domain rules first", async () => {
  const requests: string[] = [];
  const credential = async () => ({ token: "fixture", oauth: false });
  const fetcher = async (input: RequestInfo | URL) => {
    const host = new URL(String(input)).hostname;
    requests.push(host);
    if (host === "api.context.dev") return Response.json({ metadata: { statusCode: 403 }, markdown: { data: "blocked" } });
    if (host === "api.firecrawl.dev") return requests.length === 2 ? Response.json({ success: true, data: { markdown: "render" } }) : new Response(null, { status: 429 });
    return new Response("direct");
  };
  await assert.rejects(executeWebFetch({ url: "http://127.0.0.1/" }, { credential, fetcher }));
  assert.deepEqual(requests, []);
  assert.equal((await executeWebFetch({ url }, { credential, fetcher })).body, "render");
  assert.equal((await executeWebFetch({ url }, { credential, fetcher })).body, "direct");
  assert.deepEqual(requests, ["api.context.dev", "api.firecrawl.dev", "api.context.dev", "api.firecrawl.dev", "example.org"]);
  requests.length = 0;
  const unsafe = await executeWebFetch({ url }, {
    credential, fetcher: async (input) => String(input) === url ? new Response("direct")
      : Response.json({ url: "http://127.0.0.1", markdown: { data: "private" } }),
  });
  assert.equal(unsafe.body, "direct");
  await executeWebFetch({ url }, { credential, fetcher, webTools: { allowedDomains: ["example.org"] } });
  assert.deepEqual(requests, ["example.org"]);
});

test("the public callback connects only the initiating TenantDO and never overrides an explicit key or scope", async t => {
  const world = new AgentCoreWorld();
  t.after(() => world.dispose());
  const endpoints: string[] = [];
  const h = await world.start({
    CONTEXT_OAUTH_CLIENT_ID: "fixture", CONTEXT_OAUTH_CLIENT_SECRET: crypto.randomUUID(),
    VOICE_PUBLIC_URL: "https://runtime.example",
  }, async req => {
    endpoints.push(req.url);
    return Response.json({ access_token: "connected", refresh_token: "rotatable", expires_in: 3600 });
  });
  const { tenantId, apiKey: bearer } = await createTenant(h, "Context");
  const path = "/v2/providers/context";
  const start = await h.fetch(path + "/oauth/start", { method: "POST", bearer });
  assert.equal(start.status, 200);
  assert.deepEqual(await start.json(), { authorizeUrl: "https://runtime.example/console/models#context-dev" });
  const secret = crypto.randomUUID();
  const session = await sealConsoleSession({ accountId: "user", apiKey: bearer, tenantId, exp: Date.now() + 60_000 }, secret);
  const navigate = (site: string) => handleConsoleRequest(new Request("https://runtime.example/console/auth/context/start", {
    headers: { "sec-fetch-site": site, "sec-fetch-user": "?1", "sec-fetch-dest": "document", cookie: "cr_console=" + session },
  }), {
    ADMIN_SECRET, CONSOLE_SESSION_SECRET: secret, ASSETS: { fetch: async () => new Response() },
    V2: { fetch: req => h.fetch(new URL(req.url).pathname, { headers: req.headers, method: req.method, redirect: "manual" }) },
  });
  assert.equal((await navigate("cross-site"))?.status, 403);
  const redirect = (await navigate("same-origin"))!;
  assert.equal(redirect.status, 303);
  const header = redirect.headers.get("set-cookie")!;
  for (const attribute of ["HttpOnly", "Secure", "SameSite=Lax", "Max-Age=600", "Path=/"]) assert.ok(header.includes(attribute));
  const cookie = header.split(";")[0]!;
  const authorize = new URL(redirect.headers.get("location")!);
  const callback = path + "/oauth/callback?code=fixture&state=" + encodeURIComponent(authorize.searchParams.get("state")!);
  for (const bad of ["", "__Host-context-oauth=wrong"]) {
    const denied = await h.fetch(callback, { redirect: "manual", headers: { cookie: bad } });
    assert.equal(denied.status, 400);
    assert.ok(denied.headers.get("set-cookie")?.includes("Max-Age=0"));
  }
  assert.equal(endpoints.length, 0);
  const completed = await h.fetch(callback, { redirect: "manual", headers: { cookie } });
  assert.ok(completed.headers.get("set-cookie")?.includes("Max-Age=0"));
  assert.equal(completed.status, 303, `callback returned ${completed.status} after ${endpoints.length} outbound calls`);
  assert.equal((await h.fetch(callback, { redirect: "manual", headers: { cookie } })).status, 400);
  const ns = await h.mf.getDurableObjectNamespace("TENANT_DO");
  const tenant = ns.get(ns.idFromName(tenantId)) as any;
  assert.equal((await tenant.scrapeCredential("context", null)).oauth, true);
  assert.equal(await tenant.scrapeCredential("context", "isolated"), null);
  assert.equal((await h.fetch(path, { method: "PUT", bearer, body: JSON.stringify({ apiKey: "explicit" }) })).status, 200);
  assert.equal((await tenant.scrapeCredential("context", null)).oauth, false);
  assert.equal((await h.fetch(path, { method: "DELETE", bearer })).status, 200);
  assert.equal((await tenant.scrapeCredential("context", null)).oauth, true);
  assert.equal((await h.fetch(path + "/oauth", { method: "DELETE", bearer })).status, 200);
  assert.equal(await tenant.scrapeCredential("context", null), null);
  assert.deepEqual(endpoints, ["https://www.context.dev/oauth2/token", "https://www.context.dev/oauth2/revoke"]);
});

test("disconnect retries failed revocation and never exposes pending tokens", async () => {
  const { conn, start, fail, calls, data } = fixture();
  await conn.finish((await start()).get("state")!, "code", "browser");
  fail();
  assert.equal((await conn.disconnect()).revoked, false);
  assert.equal(conn.status().status, "pending_revocation");
  assert.equal(await conn.access(), null);
  assert.doesNotMatch(JSON.stringify([...data]), /access1|refresh1/);
  fail(async () => new Response());
  assert.equal((await conn.disconnect()).revoked, true);
  assert.equal(calls.at(-1)!.form.get("token"), "refresh1");
  assert.equal(conn.status().status, "disconnected");
});

test("a callback overtaken by disconnect revokes its late grant", async () => {
  const { conn, start, fail, calls } = fixture();
  const exchange = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<void>();
  fail(async () => { entered.resolve(); return exchange.promise; });
  const finishing = conn.finish((await start()).get("state")!, "code", "browser");
  await entered.promise;
  await conn.disconnect();
  fail(async () => new Response());
  exchange.resolve(Response.json({ access_token: "late", refresh_token: "late-refresh", expires_in: 3600 }));
  await assert.rejects(finishing);
  assert.equal(calls.at(-1)!.form.get("token"), "late-refresh");
  assert.equal(await conn.access(), null);
});

test("only definitive OAuth refresh rejection requires reconnect", async () => {
  for (const [status, error, expected] of [
    [400, "invalid_grant", "reconnect_required"], [401, "invalid_client", "connected"], [400, "invalid_client", "connected"],
    [500, "invalid_grant", "connected"], [400, "other", "connected"], [0, "network", "connected"],
  ] as const) {
    const { conn, start, fail } = fixture();
    await conn.finish((await start()).get("state")!, "code", "browser");
    fail(async () => {
      if (!status) throw new Error("network");
      return Response.json({ error }, { status });
    });
    await assert.rejects(conn.access("access1"), {
      code: error === "invalid_client" ? "context_oauth_not_configured" : "context_oauth_exchange_failed",
    });
    assert.equal(conn.status().status, expected);
    assert.equal(await conn.access(), expected === "connected" ? "access1" : null);
  }
});

test("reconnect queues the displaced grant and retries failed revocation without losing the replacement", async () => {
  const { conn, start, fail, calls } = fixture();
  await conn.finish((await start()).get("state")!, "code", "browser");
  fail(async () => calls.at(-1)!.endpoint.endsWith("/revoke")
    ? new Response(null, { status: 503 })
    : Response.json({ access_token: "new", refresh_token: "new-refresh", expires_in: 3600 }));
  await conn.finish((await start()).get("state")!, "code", "browser");
  assert.equal(calls.at(-1)!.form.get("token"), "refresh1");
  assert.equal(await conn.access(), "new");
  fail(async () => new Response());
  assert.equal((await conn.disconnect()).revoked, true);
  assert.deepEqual(calls.slice(-2).map(call => call.form.get("token")).sort(), ["new-refresh", "refresh1"]);
});

test("a stale invalid_grant cannot invalidate a newer connection", async t => {
  const { conn, start, fail } = fixture();
  await conn.finish((await start()).get("state")!, "code", "browser");
  const response = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<void>();
  fail(async () => { entered.resolve(); return response.promise; });
  const refresh = conn.access("access1");
  await entered.promise;
  fail(async () => Response.json({ access_token: "new", refresh_token: "new-refresh", expires_in: 3600 }));
  const reconnect = conn.finish((await start()).get("state")!, "code", "browser");
  // Revocation joins the outstanding refresh to pick up any rotated token.
  await t.waitFor(async () => assert.equal(await conn.access(), "new"));
  response.resolve(Response.json({ error: "invalid_grant" }, { status: 400 }));
  await assert.rejects(refresh);
  await reconnect;
  assert.equal(await conn.access(), "new");
});
