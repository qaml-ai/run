import assert from "node:assert/strict";
import { test } from "node:test";
import ingressWorker, { type Env } from "../ingress/index.ts";
import { handleScanLoginEdge } from "../scan-login-edge/worker.ts";
import { createConsoleSessionCookie } from "../shared/console-session.ts";
import { ADMIN_SECRET, AgentCoreWorld } from "./helpers/agentcore-harness.ts";
import { approveConsent, cookieJar, MCP_CLIENTS, pkce, tokenRequest } from "./helpers/onboarding.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";
import { withOpsMcp } from "./helpers/ops-mcp.ts";

// The ingress with OPS_MCP bound to the ops-mcp Worker's handlers (tests/ops-mcp-worker.test.ts: the real binding).
const worker = { fetch: (request: Request, env: Env) => ingressWorker.fetch(request, withOpsMcp(env)) };

const origin = "https://run.camelai.com";
const admin = "test-scan-admin-bearer";
const opsKey = "test-general-admin-key";
const scanToken = "A".repeat(43);
const tokenId = "a".repeat(32);
const accountId = `tnt_scan_${"b".repeat(32)}`;
const account = { id: accountId, name: "Scan account", createdAt: 1000 };
const mcpPath = "/ops/scan-login/mcp";

function environment() {
  const calls: Request[] = [];
  const env: Env = {
    SCAN_LOGIN_ADMIN_TOKEN: admin,
    ADMIN_SECRET: opsKey,
    ...CAMELAI_INGRESS, V2: {
      async fetch(request: Request) {
        calls.push(request.clone());
        const payload = await request.json() as { action: string };
        switch (payload.action) {
          case "account_list": return Response.json({ accounts: [account] });
          case "account_create": return Response.json({ account, created: true });
          case "account_remove": return Response.json({ removed: true });
          case "token_mint": return Response.json({ id: tokenId, token: scanToken, expiresAt: 100_000 });
          case "token_revoke": return Response.json({ revoked: true });
          default: return Response.json({ error: scanToken }, { status: 500 });
        }
      },
    },
  };
  return { calls, env };
}

function rpc(env: Env, method: string, params: unknown = {}, options: { path?: string; headers?: Record<string, string> } = {}) {
  return worker.fetch(new Request(new URL(options.path ?? mcpPath, origin), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(options.headers ?? { Authorization: `Bearer ${admin}` }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), env);
}

test("the configured scan login can consent to hosted MCP and receive tokens with Teams enabled", async t => {
  const world = new AgentCoreWorld();
  t.after(() => world.dispose());
  const ip = "192.0.2.1";
  const vars = { ...CAMELAI_INGRESS, TEAMS_ENABLED: "true", SCAN_LOGIN_USER: accountId, SCAN_LOGIN_IPS: ip + "/32",
    SCAN_LOGIN_SECRET: "scan-login-test", SCAN_LOGIN_ADMIN_TOKEN: admin, CONSOLE_SESSION_SECRET: "scan-session-test" };
  const { mf } = await world.start(vars);
  const V2 = { fetch: async (req: Request) => mf.dispatchFetch(req.url, {
    method: req.method, headers: [...req.headers], body: req.body ? await req.arrayBuffer() : undefined, redirect: "manual",
  }) as unknown as Promise<Response> };
  const env = { ...vars, V2, ADMIN_SECRET };
  const stack = { ingress: (path: string, init?: RequestInit) => ingressWorker.fetch(new Request(origin + path, init), env) };
  const scanAdmin = (action: string) => V2.fetch(new Request(origin + "/__scan/admin", { method: "POST",
    headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json" }, body: JSON.stringify({ action }) }));
  assert.equal((await scanAdmin("account_create")).status, 200);
  const mint = await scanAdmin("token_mint");
  assert.equal(mint.status, 200);
  const { token } = await mint.json() as { token: string };
  const jar = cookieJar();
  const login = jar.take(await handleScanLoginEdge(new Request(origin + "/__scan/login?t=" + token,
    { headers: { "CF-Connecting-IP": ip } }), env));
  assert.equal(login.status, 303);

  const registration = await stack.ingress("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(MCP_CLIENTS.codex) });
  assert.equal(registration.status, 201);
  const { client_id } = await registration.json() as { client_id: string };
  const { challenge, verifier } = pkce();
  const redirect_uri = MCP_CLIENTS.codex.redirect_uris[0];
  const path = "/oauth/authorize?" + new URLSearchParams({ client_id, redirect_uri, response_type: "code",
    code_challenge: challenge, code_challenge_method: "S256", resource: origin + "/mcp" });
  const other = "tnt_scan_" + "c".repeat(32);
  const otherCookie = await createConsoleSessionCookie({ tenantId: other, apiKey: `cr_live_${other}.fixture` },
    vars.CONSOLE_SESSION_SECRET, new URL(origin));
  const signedOut = await stack.ingress(path, { headers: { Cookie: otherCookie.split(";")[0]! } });
  assert.equal(signedOut.status, 302);
  assert.equal(new URL(signedOut.headers.get("location")!, origin).pathname, "/console/sign-in");
  const code = (await approveConsent(stack, jar, path)).searchParams.get("code");
  assert.ok(code);
  const tokens = await tokenRequest(stack, { client_id, redirect_uri, grant_type: "authorization_code", code, code_verifier: verifier });
  assert.equal(tokens.status, 200);
  assert.ok(tokens.body.access_token && tokens.body.refresh_token);
});

test("scan admin MCP is disabled by default and requires its own bearer", async () => {
  const { env, calls } = environment();
  const { SCAN_LOGIN_ADMIN_TOKEN: _, ...disabled } = env;
  assert.equal((await rpc(disabled, "tools/list")).status, 404);
  assert.equal((await rpc({ ...env, ADMIN_SECRET: admin }, "tools/list")).status, 404);
  assert.equal((await rpc({ ...env, CONSOLE_SESSION_SECRET: admin }, "tools/list")).status, 404);
  const attempts: Array<Record<string, string>> = [{}, { "X-Admin-Key": opsKey }, { Authorization: `Bearer ${opsKey}` }];
  for (const headers of attempts) {
    const response = await rpc(env, "tools/list", {}, { headers });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
  }
  assert.equal((await rpc(env, "tools/list", {}, {
    headers: { Authorization: `Bearer ${admin}`, Origin: "https://unrelated.invalid" },
  })).status, 403);
  assert.equal(calls.length, 0);
});

test("scan admin MCP keeps scan tools separate from general operations MCP", async () => {
  const { env, calls } = environment();
  const response = await rpc(env, "tools/list");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const json = await response.json() as { result: { tools: Array<{ name: string }> } };
  assert.deepEqual(json.result.tools.map(({ name }) => name).sort(), [
    "scan_account_create", "scan_account_list", "scan_account_remove", "scan_login_mint", "scan_login_revoke",
  ]);

  const report = await rpc(env, "tools/list", {}, { path: "/ops/mcp", headers: { "X-Admin-Key": opsKey } });
  assert.equal(report.status, 200);
  const reports = await report.json() as { result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> } };
  assert.ok(reports.result.tools.every(({ name }) => !name.startsWith("scan_")));
  assert.equal(reports.result.tools.find(({ name }) => name === "revenue")?.annotations.readOnlyHint, true);
  assert.equal(reports.result.tools.find(({ name }) => name === "mint_signup_invite")?.annotations.readOnlyHint, false);
  assert.equal(calls.length, 0);
});

test("scan admin MCP forwards the five bounded operations and returns the mint credential once", async () => {
  const { env, calls } = environment();
  const cases = [
    { name: "scan_account_list", action: "account_list", args: {}, result: { accounts: [account] } },
    { name: "scan_account_create", action: "account_create", args: {}, result: { account, created: true } },
    { name: "scan_account_remove", action: "account_remove", args: {}, result: { removed: true } },
    { name: "scan_login_mint", action: "token_mint", args: {}, result: { id: tokenId, token: scanToken, expiresAt: 100_000 } },
    { name: "scan_login_revoke", action: "token_revoke", args: { id: tokenId }, result: { revoked: true } },
  ];
  for (const { name, action, args, result } of cases) {
    const response = await rpc(env, "tools/call", { name, arguments: args }, {
      headers: { Authorization: `Bearer ${admin}`, Cookie: "untrusted=1", "X-Admin-Key": opsKey },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    const body = await response.text();
    assert.deepEqual(JSON.parse(body).result.structuredContent, result);
    assert.equal(body.split(scanToken).length - 1, action === "token_mint" ? 1 : 0);
    assert.ok(!body.includes(admin));
    for (const [, value] of response.headers) assert.ok(!value.includes(scanToken));
    const forwarded = calls.at(-1)!;
    assert.equal(new URL(forwarded.url).pathname, "/__scan/admin");
    assert.equal(forwarded.method, "POST");
    assert.equal(forwarded.redirect, "manual");
    assert.equal(forwarded.headers.get("Authorization"), `Bearer ${admin}`);
    assert.equal(forwarded.headers.get("Cookie"), null);
    assert.equal(forwarded.headers.get("X-Admin-Key"), null);
    assert.deepEqual(await forwarded.json(), { action, ...args });
  }

  const arbitraryAccount = await rpc(env, "tools/call", { name: "scan_login_mint", arguments: { id: accountId } });
  assert.equal((await arbitraryAccount.json() as { result: { isError?: boolean } }).result.isError, true);
  assert.equal(calls.length, cases.length);
});

test("scan admin MCP checks the bearer in the ingress before calling the ops-mcp Worker", async () => {
  const { env } = environment();
  const seen: Array<{ url: string; adminToken: string }> = [];
  const binding = {
    async opsMcp(): Promise<Response> { throw new Error("not used"); },
    async scanLoginMcp(request: Request, context: { adminToken: string }) {
      seen.push({ url: request.url, adminToken: context.adminToken });
      return new Response("{}", { status: 200 });
    },
  };
  const direct = (environment: Env, headers: Record<string, string>, method = "POST") => ingressWorker.fetch(new Request(new URL(mcpPath, origin), {
    method, headers, ...(method === "POST" ? { body: "{}" } : {}),
  }), environment);
  // Rejected in the ingress: wrong bearer, other origin, wrong method. The binding is never called.
  assert.equal((await direct({ ...env, OPS_MCP: binding }, { Authorization: `Bearer ${opsKey}` })).status, 401);
  assert.equal((await direct({ ...env, OPS_MCP: binding }, { Authorization: `Bearer ${admin}`, Origin: "https://unrelated.invalid" })).status, 403);
  assert.equal((await direct({ ...env, OPS_MCP: binding }, { Authorization: `Bearer ${admin}` }, "GET")).status, 405);
  assert.equal(seen.length, 0);
  // Accepted: the binding gets the request and the verified bearer.
  assert.equal((await direct({ ...env, OPS_MCP: binding }, { Authorization: `Bearer ${admin}` })).status, 200);
  assert.deepEqual(seen, [{ url: `${origin}${mcpPath}`, adminToken: admin }]);

  // No binding: a specific 503, not a fallback. A failing binding: 503 without its message (it may carry the bearer).
  const missing = await direct(env, { Authorization: `Bearer ${admin}` });
  assert.equal(missing.status, 503);
  assert.deepEqual(await missing.json(), { error: "ops_mcp_unconfigured" });
  const failing = await direct({ ...env, OPS_MCP: { ...binding, async scanLoginMcp() { throw new Error(`boom ${admin}`); } } }, { Authorization: `Bearer ${admin}` });
  assert.equal(failing.status, 503);
  assert.equal(failing.headers.get("Cache-Control"), "no-store");
  assert.equal(await failing.text(), "");
});
