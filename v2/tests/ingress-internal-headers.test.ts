/**
 * Security review R1 (2026-12-08): the admin key and the headers that ride on it (impersonated tenant, console OAuth
 * session, ops viewer, any x-internal-*) are set only by the ingress itself. A public request's copies are dropped on
 * every path the ingress forwards to the API Worker, not only on /oauth.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../ingress/index.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";

const ADMIN_SECRET = "ingress-strip-admin-secret-0123456789";
const SPOOFED = {
  "X-Admin-Key": ADMIN_SECRET,
  "X-Tenant-Id": "tnt_victim",
  "X-OAuth-Session": JSON.stringify({ tenantId: "tnt_victim", opsAuthorized: true }),
  "X-Ops-Viewer": "ceo@camelai.com",
  "X-Internal-Anything": "1",
};
const KEPT = {
  Authorization: "Bearer cr_live_tnt_caller.secret",
  "Content-Type": "application/json",
  "X-Api-Key": "sk-ant-caller",
  "Anthropic-Version": "2023-06-01",
  "X-Amz-Date": "20261208T000000Z",
  "Idempotency-Key": "idem-1",
};

test("every forwarded path drops internal headers and keeps the caller's own", async () => {
  const seen: Array<{ path: string; headers: Record<string, string>; body: string }> = [];
  const env = {
    ...CAMELAI_INGRESS, ADMIN_SECRET,
    V2: {
      async fetch(request: Request) {
        const headers: Record<string, string> = {};
        request.headers.forEach((value, name) => { headers[name] = value; });
        seen.push({ path: new URL(request.url).pathname, headers, body: await request.text() });
        return Response.json({ ok: true });
      },
    },
  };
  const cases: Array<[string, string]> = [
    // The admin-only routes the review names, through the ingress on both hostnames.
    ["POST", "https://run.camelai.com/v2/tokens"],
    ["POST", "https://run.camelai.com/v2/billing/credits"],
    ["POST", "https://run.camelai.com/v2/admin/console/oauth-login"],
    ["POST", "https://agents.camelai.dev/v2/tenants"],
    ["GET", "https://run.camelai.com/v2/agents/agt_x/history"],
    ["GET", "https://run.camelai.com/v2"],
    // The compatibility APIs, channel webhooks, hosted MCP and OAuth discovery.
    ["POST", "https://run.camelai.com/anthropic/v1/messages"],
    ["POST", "https://run.camelai.com/openai/v1/responses"],
    ["POST", "https://run.camelai.com/agentcore/runtimes/x/invocations"],
    ["POST", "https://run.camelai.com/channels/webhook/ch_1"],
    ["POST", "https://run.camelai.com/mcp"],
    ["GET", "https://run.camelai.com/.well-known/oauth-authorization-server"],
    ["GET", "https://run.camelai.com/.well-known/oauth-protected-resource/mcp"],
    // Workload authorization grant issuers' metadata at its RFC 8414 §3 location (both suffixes).
    ["GET", "https://run.camelai.com/.well-known/openid-configuration/v2/issuers/iss_0123456789abcdefghijklmnop"],
    ["GET", "https://run.camelai.com/.well-known/oauth-authorization-server/v2/issuers/iss_0123456789abcdefghijklmnop"],
    ["POST", "https://run.camelai.com/oauth/token"],
    ["GET", "https://run.camelai.com/health"],
  ];
  for (const [method, url] of cases) {
    const body = method === "POST" ? JSON.stringify({ tenantId: "tnt_victim", amountUsd: 1000 }) : undefined;
    const response = await worker.fetch(new Request(url, { method, headers: { ...SPOOFED, ...KEPT }, body }), env);
    assert.equal(response.status, 200, `${method} ${url}`);
    const forwarded = seen.at(-1)!;
    for (const name of Object.keys(SPOOFED)) {
      assert.equal(forwarded.headers[name.toLowerCase()], undefined, `${method} ${url} forwarded ${name}`);
    }
    for (const [name, value] of Object.entries(KEPT)) {
      assert.equal(forwarded.headers[name.toLowerCase()], value, `${method} ${url} dropped ${name}`);
    }
    if (body) assert.equal(forwarded.body, body, `${method} ${url} changed the body`);
  }
  assert.equal(seen.length, cases.length);
});

test("the admin key matching ADMIN_SECRET is still dropped: the ingress never forwards a caller's admin claim", async () => {
  let forwardedAdmin: string | null = "unset";
  const env = {
    ...CAMELAI_INGRESS, ADMIN_SECRET,
    V2: { async fetch(request: Request) { forwardedAdmin = request.headers.get("x-admin-key"); return new Response(null, { status: 204 }); } },
  };
  // Lower-case, mixed case and a repeated header all go.
  const headers = new Headers({ "x-admin-key": ADMIN_SECRET });
  headers.append("X-ADMIN-KEY", ADMIN_SECRET);
  await worker.fetch(new Request("https://run.camelai.com/v2/billing/credits", { method: "POST", headers, body: "{}" }), env);
  assert.equal(forwardedAdmin, null);
});

test("a request without internal headers is forwarded as the very same request (streams and upgrades untouched)", async () => {
  let received: Request | undefined;
  const env = { ...CAMELAI_INGRESS, ADMIN_SECRET, V2: { async fetch(request: Request) { received = request; return new Response(null, { status: 204 }); } } };
  const request = new Request("https://run.camelai.com/v2/agents/agt_x/ws", { headers: { Upgrade: "websocket", Authorization: "Bearer cr_live_t.k" } });
  await worker.fetch(request, env);
  assert.equal(received, request);
});
