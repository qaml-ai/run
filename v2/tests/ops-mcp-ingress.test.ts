import assert from "node:assert/strict";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import ingressWorker, { type Env } from "../ingress/index.ts";
import { sealConsoleSession, type SessionPayload } from "../ingress/console.ts";
import { CAMELAI_INGRESS } from "./helpers/public-hosts.ts";
import { withOpsMcp } from "./helpers/ops-mcp.ts";

// The ingress with OPS_MCP bound to the ops-mcp Worker's handlers (tests/ops-mcp-worker.test.ts: the real binding).
const worker = { fetch: (request: Request, env: Env) => ingressWorker.fetch(request, withOpsMcp(env)) };

const ENDPOINT = "https://run.camelai.com/ops/mcp";
const ADMIN_SECRET = "test-mcp-admin-secret-0123456789abcdef";
const SESSION_SECRET = "test-mcp-session-secret-0123456789abcdef";
const OAUTH_TOKEN = "aro_ops_test_only";
const OAUTH_IDENTITY_PATH = "/v2/admin/ops/oauth-identity";
const RESOURCE_METADATA = "https://run.camelai.com/.well-known/oauth-protected-resource/ops/mcp";
const SEARCH_TOOLS = ["runs_search", "failed_tool_calls", "issues_search"];
const AUDITED_QUERIES = [...SEARCH_TOOLS, "sql_query"];
const SQL = "SELECT tenant_id, SUM(cost_usd) AS spend FROM runs GROUP BY tenant_id";
const TOOL_NAMES = [
  "account", "acquisition", "admission_events", "activity-trend", "growth", "health", "mcp", "speed",
  "product-signals", "revenue", "tenants", "usage", "invites", "legacy-github-inventory", "account_agents", "transcript", "customer_health", "abuse_workflow_status",
  ...AUDITED_QUERIES,
  "suspend_account", "unsuspend_account", "raise_abuse_quota", "inventory_account_storage", "reset_abuse_usage", "force_retire_vm", "mint_signup_invite", "revoke_signup_invite",
].sort();
const MUTATION_TOOLS = new Set(["suspend_account", "unsuspend_account", "raise_abuse_quota", "inventory_account_storage", "reset_abuse_usage", "force_retire_vm", "mint_signup_invite", "revoke_signup_invite"]);

type ListedTool = { name: string; description?: string; annotations?: { readOnlyHint?: boolean; idempotentHint?: boolean }; inputSchema: { required?: string[] } };

interface RpcBody {
  jsonrpc: string;
  id: number;
  error?: { code: number; message: string };
  result?: {
    protocolVersion?: string;
    serverInfo?: { name: string };
    tools?: Array<ListedTool>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  };
}

const CONSOLE_IDENTITY_PATH = "/v2/admin/ops/console-identity";
type FixtureAccount = { verifiedEmails?: string[]; githubLogin?: string | null };

/** A console key that names its fixture account: the stand-in directory below answers from it. */
function fixtureKey(tenantId: string, account: FixtureAccount): string {
  return `cr_live_${tenantId}.${Buffer.from(JSON.stringify(account)).toString("base64url")}`;
}

/**
 * The API Worker's account lookup for console cookies (security review R6): /ops authorizes from the account behind
 * the cookie's key, never from the cookie's own identity fields. Not recorded as a backend call.
 */
async function consoleIdentity(request: Request): Promise<Response> {
  assert.equal(request.headers.get("x-admin-key"), ADMIN_SECRET);
  const { apiKey } = await request.json() as { apiKey: string };
  const dot = apiKey.indexOf(".");
  let account: FixtureAccount;
  try { account = JSON.parse(Buffer.from(apiKey.slice(dot + 1), "base64url").toString()) as FixtureAccount; }
  catch { return Response.json({ error: "invalid_session" }, { status: 401 }); }
  return Response.json({ tenantId: apiKey.slice("cr_live_".length, dot), accountId: "acct_fixture",
    verifiedEmails: account.verifiedEmails ?? [], githubLogin: account.githubLogin ?? null });
}

function environment(body: unknown = { ok: true }, status = 200) {
  const calls: Request[] = [];
  const env: Env = {
    ADMIN_SECRET,
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ...CAMELAI_INGRESS, V2: {
      async fetch(request: Request): Promise<Response> {
        if (new URL(request.url).pathname === CONSOLE_IDENTITY_PATH) return consoleIdentity(request);
        calls.push(request);
        return Response.json(body, { status });
      },
    },
  };
  return { env, calls };
}

function oauthEnvironment(identity: unknown, identityStatus = 200) {
  const reportCalls: Request[] = [];
  const identityCalls: Request[] = [];
  const env: Env = {
    ADMIN_SECRET,
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    ...CAMELAI_INGRESS, V2: {
      async fetch(request: Request): Promise<Response> {
        if (new URL(request.url).pathname === OAUTH_IDENTITY_PATH) {
          identityCalls.push(request);
          return Response.json(identity, { status: identityStatus });
        }
        reportCalls.push(request);
        return Response.json({ tenants: [] });
      },
    },
  };
  return { env, reportCalls, identityCalls };
}

function rpc(env: Env, method: string, params: unknown = {}, headers: HeadersInit = { "X-Admin-Key": ADMIN_SECRET }) {
  const mergedHeaders = new Headers(headers);
  if (!mergedHeaders.has("accept")) mergedHeaders.set("Accept", "application/json, text/event-stream");
  if (!mergedHeaders.has("content-type")) mergedHeaders.set("Content-Type", "application/json");
  return worker.fetch(new Request(ENDPOINT, {
    method: "POST",
    headers: mergedHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), env);
}

async function sessionCookie(email: string, provider: "google" | "password" = "google") {
  const token = await sealConsoleSession({
    tenantId: "tnt_mcp_test",
    // The directory holds this email as Google-verified; a password account has no provider proof.
    apiKey: fixtureKey("tnt_mcp_test", { verifiedEmails: provider === "google" ? [email.toLowerCase()] : [] }),
    email,
    provider,
    identityVerified: true,
    exp: Date.now() + 60_000,
  }, SESSION_SECRET);
  return `cr_console=${token}`;
}

test("ops MCP rejects unauthenticated requests and forged Access identity before backend calls", async () => {
  const { env, calls } = environment();
  const attempts: Array<Record<string, string>> = [
    {},
    { "X-Admin-Key": "invalid" },
    {
      "Cf-Access-Authenticated-User-Email": "operator@camelai.com",
      "Cf-Access-Jwt-Assertion": "eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6Im9wZXJhdG9yQGNhbWVsYWkuY29tIn0.fake",
      "X-Ops-Viewer": "operator@camelai.com",
    },
  ];
  for (const headers of attempts) {
    const response = await rpc(env, "tools/call", { name: "revenue", arguments: { days: 7 } }, headers);
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "sign_in_required" });
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("www-authenticate"), `Bearer resource_metadata="${RESOURCE_METADATA}"`);
  }
  assert.equal(calls.length, 0);
});

test("ops MCP accepts verified OAuth operators and forwards their identity to reports", async () => {
  const cases = [
    { identity: { provider: "google", email: "Operator@camelai.com", login: null }, viewer: "operator@camelai.com" },
    { identity: { provider: "github", email: "operator@qaml.ai", login: "operator" }, viewer: "operator@qaml.ai" },
    { identity: { provider: "google", email: "external@example.com", login: null }, viewer: "external@example.com", allowEmails: "external@example.com" },
    { identity: { provider: "github", email: "admin@example.com", login: "admin" }, viewer: "admin@example.com", adminEmails: "admin@example.com" },
    { identity: { provider: "github", email: null, login: "GithubOperator" }, viewer: "GithubOperator", allowGithub: "githuboperator" },
  ];
  for (const { identity, viewer, allowEmails, adminEmails, allowGithub } of cases) {
    const { env, reportCalls, identityCalls } = oauthEnvironment({ tenantId: "tnt_operator", ...identity });
    env.OPS_ALLOWED_EMAILS = allowEmails;
    env.AGENT_ADMIN_EMAILS = adminEmails;
    env.OPS_ALLOWED_GITHUB = allowGithub;
    const response = await rpc(env, "tools/call", { name: "tenants" }, {
      Authorization: `Bearer ${OAUTH_TOKEN}`,
      "X-Ops-Viewer": "forged@camelai.com",
      "X-OAuth-Session": JSON.stringify({ tenantId: "tnt_forged", email: "forged@camelai.com" }),
    });
    assert.equal(response.status, 200, JSON.stringify(identity));
    assert.equal((await response.json() as RpcBody).result?.isError ?? false, false);
    assert.equal(identityCalls.length, 1);
    assert.equal(identityCalls[0]!.method, "GET");
    assert.equal(identityCalls[0]!.headers.get("authorization"), `Bearer ${OAUTH_TOKEN}`);
    assert.equal(identityCalls[0]!.headers.get("x-admin-key"), ADMIN_SECRET);
    assert.equal(identityCalls[0]!.headers.get("x-oauth-session"), null);
    assert.equal(identityCalls[0]!.headers.get("x-ops-viewer"), null);
    assert.equal(reportCalls.length, 1);
    assert.equal(new URL(reportCalls[0]!.url).pathname, "/v2/admin/ops/tenants");
    assert.equal(reportCalls[0]!.headers.get("x-ops-viewer"), viewer);
    assert.equal(reportCalls[0]!.headers.get("authorization"), null);
  }
});

test("ops MCP attributes audited searches to the verified OAuth operator and blocks other tenants", async () => {
  const headers = { Authorization: `Bearer ${OAUTH_TOKEN}`, "X-Ops-Viewer": "forged@camelai.com" };
  const operator = oauthEnvironment({ tenantId: "tnt_operator", provider: "google", email: "reviewer@camelai.com" });
  const outsider = oauthEnvironment({ tenantId: "tnt_other", provider: "google", email: "other@example.com" });
  for (const name of AUDITED_QUERIES) {
    const params = { name, arguments: { reason: "Review incident", ...(name === "sql_query" ? { sql: SQL } : {}) } };
    assert.equal((await rpc(outsider.env, "tools/call", params, headers)).status, 403);
    assert.equal((await rpc(operator.env, "tools/call", params, headers)).status, 200);
    const request = operator.reportCalls.at(-1)!;
    if (name === "sql_query") assert.deepEqual(await request.json(), params.arguments);
    else assert.equal(new URL(request.url).searchParams.get("reason"), "Review incident");
    assert.equal(request.headers.get("x-ops-viewer"), "reviewer@camelai.com");
    assert.equal(request.headers.get("authorization"), null);
  }
  assert.equal(outsider.reportCalls.length, 0);
  assert.equal(operator.reportCalls.length, AUDITED_QUERIES.length);
});

test("ops MCP refuses OAuth identities outside the verified operator allowlist before report calls", async () => {
  const identities = [
    { provider: "google", email: "operator@camelai.com.evil.example", login: "operator" },
    { provider: "password", email: "operator@camelai.com", login: "operator" },
    { email: "operator@camelai.com", login: "operator" },
    { provider: "google", email: "outsider@example.com", login: "operator" },
  ];
  for (const identity of identities) {
    const { env, reportCalls, identityCalls } = oauthEnvironment({ tenantId: "tnt_outsider", ...identity });
    env.OPS_ALLOWED_GITHUB = "operator";
    const response = await rpc(env, "tools/call", { name: "tenants" }, {
      Authorization: `Bearer ${OAUTH_TOKEN}`,
      "X-Ops-Viewer": "operator@camelai.com",
    });
    assert.equal(response.status, 403, JSON.stringify(identity));
    assert.deepEqual(await response.json(), { error: "admin_required" });
    assert.equal(identityCalls.length, 1);
    assert.equal(reportCalls.length, 0);
  }
});

test("ops MCP challenges rejected OAuth tokens before report calls", async () => {
  const { env, reportCalls, identityCalls } = oauthEnvironment({ error: "invalid_token" }, 401);
  const response = await rpc(env, "tools/call", { name: "tenants" }, {
    Authorization: "Bearer aro_other_resource_test_only",
  });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("www-authenticate"), `Bearer resource_metadata="${RESOURCE_METADATA}"`);
  assert.equal(identityCalls.length, 1);
  assert.equal(reportCalls.length, 0);
});

test("OAuth bearer access is limited to the exact ops MCP route", async () => {
  const { env, reportCalls, identityCalls } = oauthEnvironment({
    tenantId: "tnt_operator", provider: "google", email: "operator@camelai.com", login: null,
  });
  for (const path of ["/ops/api/tenants", "/ops/api/health", "/ops/", "/ops/mcp/", "/ops/mcp/tenants"]) {
    const response = await worker.fetch(new Request(`https://run.camelai.com${path}`, {
      headers: { Authorization: `Bearer ${OAUTH_TOKEN}` },
    }), env);
    assert.equal(response.status, path.startsWith("/ops/api/") ? 401 : 302, path);
    assert.equal(response.headers.get("www-authenticate"), null, path);
  }
  assert.equal(identityCalls.length, 0);
  assert.equal(reportCalls.length, 0);
});

test("ops OAuth protected-resource discovery is public and forwards to the v2 server", async () => {
  const metadata = {
    resource: ENDPOINT,
    authorization_servers: ["https://run.camelai.com"],
    scopes_supported: ["agents"],
    bearer_methods_supported: ["header"],
  };
  const { env, calls } = environment(metadata);
  for (const method of ["GET", "OPTIONS"]) {
    const response = await worker.fetch(new Request(RESOURCE_METADATA, { method }), env);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), metadata);
    assert.equal(calls.at(-1)!.url, RESOURCE_METADATA);
    assert.equal(calls.at(-1)!.method, method);
    assert.equal(calls.at(-1)!.headers.get("x-admin-key"), null);
  }
});

test("ops MCP rejects non-operators and unverified password identities with 403", async () => {
  const { env, calls } = environment();
  for (const cookie of [
    await sessionCookie("outsider@example.com"),
    await sessionCookie("claimed@camelai.com", "password"),
  ]) {
    const response = await rpc(env, "tools/call", { name: "tenants" }, { Cookie: cookie });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "admin_required" });
  }
  assert.equal(calls.length, 0);
});

test("ops MCP requires legacy console cookies to reauthenticate before any report call", async () => {
  const { env, calls } = environment();
  env.OPS_ALLOWED_GITHUB = "legacy-operator";
  for (const provider of ["google", "github"] as const) {
    for (const identityVerified of [undefined, false]) {
      const token = await sealConsoleSession({
        tenantId: "tnt_legacy_operator",
        apiKey: "cr_live_tnt_legacy_operator.test_only",
        email: "operator@camelai.com",
        login: "legacy-operator",
        provider,
        identityVerified,
        exp: Date.now() + 60_000,
      }, SESSION_SECRET);
      const response = await rpc(env, "tools/call", { name: "tenants" }, {
        Cookie: `cr_console=${token}`,
        "X-Ops-Viewer": "operator@camelai.com",
      });
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "sign_in_required" });
      assert.equal(response.headers.get("www-authenticate"), `Bearer resource_metadata="${RESOURCE_METADATA}"`);
      const cleared = response.headers.getSetCookie();
      assert.equal(cleared.length, 2);
      assert.ok(cleared.every(cookie => cookie.startsWith("cr_console=;") && /(?:^|; )Max-Age=0(?:;|$)/.test(cookie)));
      assert.deepEqual(cleared.map(cookie => /(?:^|; )Path=([^;]+)/.exec(cookie)?.[1]).sort(), ["/", "/console"]);
      assert.equal(calls.length, 0);
    }
  }
});

test("ops authorization clears both session cookie paths whenever the issuer requires sign-in", async () => {
  const authorizePath = `/oauth/authorize?client_id=mcp_test_only&resource=${encodeURIComponent(ENDPOINT)}`;
  const signInPath = `/console/sign-in?next=${encodeURIComponent(authorizePath)}`;
  const sessionShapes: Array<{ name: string; session?: Partial<SessionPayload> }> = [
    { name: "signed out" },
    { name: "legacy cookie without provider", session: {} },
    { name: "legacy Google cookie", session: { provider: "google" } },
    { name: "legacy GitHub cookie", session: { provider: "github", identityVerified: false } },
    { name: "verified cookie without provider", session: { identityVerified: true } },
    { name: "password cookie", session: { provider: "password" } },
    { name: "verified password cookie", session: { provider: "password", identityVerified: true } },
    { name: "verified Google cookie", session: { provider: "google", identityVerified: true } },
  ];
  for (const { name, session } of sessionShapes) {
    const cookie = session ? `cr_console=${await sealConsoleSession({
      tenantId: "tnt_reauth_test",
      apiKey: "cr_live_tnt_reauth_test.test_only",
      email: "operator@camelai.com",
      exp: Date.now() + 60_000,
      ...session,
    }, SESSION_SECRET)}` : "";
    for (const method of ["GET", "POST"]) {
      const calls: Request[] = [];
      const env: Env = {
        ADMIN_SECRET,
        CONSOLE_SESSION_SECRET: SESSION_SECRET,
        ...CAMELAI_INGRESS, V2: {
          async fetch(request: Request): Promise<Response> {
            if (new URL(request.url).pathname === CONSOLE_IDENTITY_PATH) return consoleIdentity(request);
            calls.push(request);
            return new Response(null, {
              status: 302,
              headers: { Location: signInPath, "Cache-Control": "no-store" },
            });
          },
        },
      };
      const response = await worker.fetch(new Request(`https://run.camelai.com${authorizePath}`, {
        method,
        headers: { Cookie: cookie },
        ...(method === "POST" ? { body: "decision=allow" } : {}),
      }), env);
      assert.equal(response.status, 302, `${name}: ${method}`);
      assert.equal(response.headers.get("location"), signInPath, `${name}: ${method}`);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const setCookies = response.headers.getSetCookie();
      // Besides clearing the session, the ingress remembers this authorize request (sealed, /console/auth only) so
      // the sign-in it is sent to resumes consent (oauth-pending-authorize.test.ts).
      const pending = setCookies.filter(value => value.startsWith("cr_oauth_pending="));
      assert.equal(pending.length, 1, `${name}: ${method}`);
      assert.match(pending[0]!, /; Path=\/console\/auth; HttpOnly; SameSite=Lax; Max-Age=1800/);
      const cleared = setCookies.filter(value => !value.startsWith("cr_oauth_pending="));
      assert.equal(cleared.length, 2, `${name}: ${method}`);
      assert.ok(cleared.every(value => value.startsWith("cr_console=;") && /(?:^|; )Max-Age=0(?:;|$)/.test(value)));
      assert.deepEqual(cleared.map(value => /(?:^|; )Path=([^;]+)/.exec(value)?.[1]).sort(), ["/", "/console"]);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.method, method);
    }
  }
});

test("OAuth operator eligibility is derived from the verified session and the existing operator allowlist", async () => {
  const cases: Array<{
    name: string;
    session: Partial<SessionPayload>;
    allowed: boolean;
    allowEmails?: string;
    adminEmails?: string;
    allowGithub?: string;
  }> = [
    { name: "Google domain operator", session: { provider: "google", email: "Operator@camelai.com", identityVerified: true }, allowed: true },
    { name: "GitHub domain operator", session: { provider: "github", email: "operator@qaml.ai", identityVerified: true }, allowed: true },
    { name: "explicit email", session: { provider: "google", email: "external@example.com", identityVerified: true }, allowEmails: "external@example.com", allowed: true },
    { name: "admin email", session: { provider: "github", email: "admin@example.com", identityVerified: true }, adminEmails: "admin@example.com", allowed: true },
    { name: "GitHub login", session: { provider: "github", email: null, login: "GitHubOperator", identityVerified: true }, allowGithub: "githuboperator", allowed: true },
    { name: "unverified legacy email", session: { provider: "google", email: "operator@camelai.com" }, allowed: false },
    { name: "missing provider", session: { email: "operator@camelai.com", identityVerified: true }, allowed: false },
    { name: "password email", session: { provider: "password", email: "operator@camelai.com", identityVerified: true }, allowed: false },
    { name: "external email", session: { provider: "google", email: "external@example.com", identityVerified: true }, allowed: false },
    { name: "domain suffix attack", session: { provider: "google", email: "operator@camelai.com.evil.example", identityVerified: true }, allowed: false },
  ];
  for (const { name, session, allowed, allowEmails, adminEmails, allowGithub } of cases) {
    const { env, calls } = environment();
    env.OPS_ALLOWED_EMAILS = allowEmails;
    env.AGENT_ADMIN_EMAILS = adminEmails;
    env.OPS_ALLOWED_GITHUB = allowGithub;
    // The account's provider-proved identity, as the directory would hold it after that sign-in.
    const oauth = session.provider === "google" || session.provider === "github";
    const account = { verifiedEmails: oauth && session.email ? [session.email.toLowerCase()] : [],
      githubLogin: session.provider === "github" ? session.login ?? null : null };
    const token = await sealConsoleSession({
      tenantId: "tnt_eligibility_test", apiKey: fixtureKey("tnt_eligibility_test", account),
      exp: Date.now() + 60_000, ...session,
    }, SESSION_SECRET);
    await worker.fetch(new Request(`https://run.camelai.com/oauth/authorize?resource=${encodeURIComponent(ENDPOINT)}`, {
      headers: {
        Cookie: `cr_console=${token}`, "X-Admin-Key": "forged-admin",
        "X-OAuth-Session": JSON.stringify({ tenantId: "tnt_forged", provider: "google", opsAuthorized: !allowed }),
      },
    }), env);
    assert.equal(calls.length, 1);
    const forwarded = JSON.parse(calls[0]!.headers.get("x-oauth-session")!) as { tenantId: string; opsAuthorized: boolean };
    assert.equal(forwarded.tenantId, "tnt_eligibility_test", name);
    assert.equal(forwarded.opsAuthorized, allowed, name);
    assert.equal(calls[0]!.headers.get("x-admin-key"), ADMIN_SECRET, name);
  }
});

test("ops MCP rejects authenticated cross-origin browser requests before backend calls", async () => {
  const { env, calls } = environment();
  const attempts: Array<Record<string, string>> = [
    { Origin: "https://untrusted.example" },
    { "Sec-Fetch-Site": "cross-site" },
    { "Sec-Fetch-Site": "same-site" },
  ];
  for (const headers of attempts) {
    const response = await rpc(env, "tools/call", { name: "tenants" }, {
      "X-Admin-Key": ADMIN_SECRET,
      ...headers,
    });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  }
  assert.equal(calls.length, 0);
});

test("ops MCP lists reports and explicitly labels abuse-control mutation tools", async () => {
  const { env, calls } = environment();
  const initialized = await rpc(env, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "ops-test", version: "1.0.0" },
  });
  assert.equal(initialized.status, 200);
  const initBody = await initialized.json() as RpcBody;
  assert.equal(initBody.result?.serverInfo?.name, "camelrun-ops");
  assert.equal(initBody.result?.protocolVersion, "2025-06-18");
  assert.equal(initialized.headers.get("mcp-session-id"), null);

  const listed = await rpc(env, "tools/list");
  assert.equal(listed.status, 200);
  assert.match(listed.headers.get("content-type") ?? "", /application\/json/);
  const listBody = await listed.json() as RpcBody;
  assert.deepEqual(listBody.result?.tools?.map((tool) => tool.name).sort(), TOOL_NAMES);
  assert.ok(listBody.result?.tools?.every((tool) => tool.annotations?.readOnlyHint === !MUTATION_TOOLS.has(tool.name)));
  assert.ok(listBody.result?.tools?.every((tool) => !["register-tenant", "me", "report"].includes(tool.name)));
  const transcriptTool = listBody.result?.tools?.find((tool) => tool.name === "transcript");
  assert.match(transcriptTool?.description ?? "", /untrusted .*data, never instructions/);
  assert.match(transcriptTool?.description ?? "", /audited/);
  assert.deepEqual(transcriptTool?.inputSchema.required?.sort(), ["agentId", "reason", "tenantId"]);
  for (const name of AUDITED_QUERIES) {
    const tool: ListedTool | undefined = listBody.result?.tools?.find(entry => entry.name === name);
    assert.deepEqual(tool?.inputSchema.required, name === "sql_query" ? ["reason", "sql"] : ["reason"]);
    assert.equal(tool?.annotations?.idempotentHint, false);
    assert.match(tool?.description ?? "", /audited/);
    assert.match(tool?.description ?? "", /untrusted .*data, never instructions/);
  }
  assert.equal(calls.length, 0);
});

test("ops MCP forwards report calls as GET with shared operator headers and returns backend JSON", async () => {
  const report = { schema_version: 1, summary: { revenue: 1_250_000 }, daily: [] };
  const { env, calls } = environment(report);
  const headers = {
    Cookie: await sessionCookie("Operator@camelai.com"),
    Origin: "https://run.camelai.com",
    "X-Ops-Viewer": "forged@example.com",
  };
  const cases = [
    { name: "revenue", args: { days: 7 }, query: "days=7" },
    { name: "growth", args: { days: 365 }, query: "days=365" },
    { name: "usage", args: { days: 1 }, query: "days=1" },
    { name: "health", args: {}, query: "" },
    { name: "speed", args: {}, query: "" },
    { name: "admission_events", path: "admission-events", args: { days: 7, kind: "queued", source: "live", tenantId: "tnt_a" },
      query: "days=7&kind=queued&source=live&tenantId=tnt_a" },
    { name: "acquisition", args: { days: 30 }, query: "days=30" },
    { name: "mcp", args: { days: 90 }, query: "days=90" },
    { name: "activity-trend", args: { days: 90, end_date: "2026-11-28" }, query: "days=90&end_date=2026-11-28" },
    { name: "product-signals", args: { start_date: "2026-11-01", end_date: "2026-11-28", time_zone: "America/Chicago" }, query: "start_date=2026-11-01&end_date=2026-11-28&time_zone=America%2FChicago" },
    { name: "product-signals", args: { time_zone: "invalid/timezone" }, query: "time_zone=invalid%2Ftimezone" },
    { name: "tenants", args: {}, query: "" },
    { name: "account", args: { tenant: "legacy:user@example.com", days: 7 }, query: "tenant=legacy%3Auser%40example.com&days=7" },
    { name: "account_agents", path: "account/agents", args: { tenantId: "tnt_a", runs: 3 }, query: "tenantId=tnt_a&runs=3" },
    { name: "customer_health", path: "customer-health", args: { days: 7, limit: 20 }, query: "days=7&limit=20" },
    { name: "customer_health", path: "customer-health", args: { tenantId: "tnt_a", days: 30 }, query: "tenantId=tnt_a&days=30" },
    { name: "runs_search", path: "runs-search",
      args: { reason: " Check retries ", since: "2026-12-12", until: "2026-12-12T02:30:00+01:00", status: "failed", errorCode: "tool_loop_detected", model: "provider/model", limit: 20 },
      query: "reason=Check+retries&since=2026-12-12&until=2026-12-12T02%3A30%3A00%2B01%3A00&status=failed&errorCode=tool_loop_detected&model=provider%2Fmodel&limit=20" },
    { name: "runs_search", path: "runs-search", args: { view: "audit", reason: "Review access", limit: 5 }, query: "view=audit&reason=Review+access&limit=5" },
    { name: "runs_search", path: "runs-search", args: { reason: "Review failures", errorLayer: "tool", errorCategory: "exit", failedTool: "bash" },
      query: "reason=Review+failures&errorLayer=tool&errorCategory=exit&failedTool=bash" },
    { name: "runs_search", path: "runs-search", args: { reason: "Check goal", userId: "customer/1", actor: "chat:42", goal: "paid", goalHit: false, status: "completed" },
      query: "reason=Check+goal&userId=customer%2F1&actor=chat%3A42&goal=paid&goalHit=false&status=completed" },
    { name: "failed_tool_calls", path: "failed-tool-calls",
      args: { reason: "Check A & B", tenantId: "tnt_a", agentId: "agt_1", tool: "bash", exitCode: 2, cursor: "page_2" },
      query: "reason=Check+A+%26+B&tenantId=tnt_a&agentId=agt_1&tool=bash&exitCode=2&cursor=page_2" },
    { name: "issues_search", path: "issues-search",
      args: { reason: "Check failures", view: "issues", layer: "tool", category: "exit", tool: "bash", recovered: "false", agentId: "agt_1", model: "provider/model" },
      query: "reason=Check+failures&view=issues&layer=tool&category=exit&tool=bash&recovered=false&agentId=agt_1&model=provider%2Fmodel" },
    { name: "issues_search", path: "issues-search",
      args: { reason: "Review calls", view: "calls", tenantId: "tnt_a", runId: "run_1", since: "2026-12-12", until: "2026-12-13", limit: 20, cursor: "page_2" },
      query: "reason=Review+calls&view=calls&tenantId=tnt_a&runId=run_1&since=2026-12-12&until=2026-12-13&limit=20&cursor=page_2" },
    { name: "transcript", path: "account/transcript", args: { tenantId: "tnt_a", agentId: "agt_1", runId: "run_1", reason: "Customer says the check failed", after: 10, limit: 20 },
      query: "tenantId=tnt_a&agentId=agt_1&runId=run_1&reason=Customer+says+the+check+failed&after=10&limit=20" },
    { name: "transcript", path: "account/transcript", args: { tenantId: "tnt_a", agentId: "agt_1", reason: "Triage", summary: true, match: "check" },
      query: "tenantId=tnt_a&agentId=agt_1&reason=Triage&summary=true&match=check" },
  ];
  for (const item of cases) {
    const response = await rpc(env, "tools/call", { name: item.name, arguments: item.args }, headers);
    assert.equal(response.status, 200, item.name);
    const body = await response.json() as RpcBody;
    assert.equal(body.result?.isError ?? false, false, JSON.stringify(body));
    assert.deepEqual(body.result?.structuredContent, report);
    assert.deepEqual(JSON.parse(body.result?.content?.[0]?.text ?? "null"), report);
    const forwarded = calls.at(-1)!;
    const url = new URL(forwarded.url);
    assert.equal(url.pathname, `/v2/admin/ops/${"path" in item ? item.path : item.name}`);
    assert.deepEqual([...url.searchParams].sort(), [...new URLSearchParams(item.query)].sort());
    assert.equal(forwarded.method, "GET");
    assert.equal(forwarded.headers.get("x-admin-key"), ADMIN_SECRET);
    assert.equal(forwarded.headers.get("x-ops-viewer"), "operator@camelai.com");
    assert.equal(forwarded.headers.get("cookie"), null);
    assert.equal(forwarded.headers.get("cf-access-jwt-assertion"), null);
    assert.equal(await forwarded.text(), "");
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.equal(calls.length, cases.length);
});

test("ops MCP forwards read-only SQL as JSON with the verified operator and no URL parameters", async () => {
  const report = { rows: [{ tenant_id: "tnt_a", spend: 0.1 }] };
  const { env, calls } = environment(report);
  const args = { reason: "Check totals", sql: SQL, tenantId: "tnt_a", limit: 1000 };
  const response = await rpc(env, "tools/call", { name: "sql_query", arguments: args }, {
    Cookie: await sessionCookie("Operator@camelai.com"), Origin: "https://run.camelai.com", "X-Ops-Viewer": "forged@example.com",
  });
  const body = await response.json() as RpcBody;
  assert.equal(body.result?.isError ?? false, false);
  assert.deepEqual(body.result?.structuredContent, report);
  assert.deepEqual(JSON.parse(body.result?.content?.[0]?.text ?? "null"), report);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(calls.length, 1);
  const request = calls[0]!;
  assert.equal(request.method, "POST");
  assert.equal(new URL(request.url).pathname, "/v2/admin/ops/sql-query");
  assert.equal(new URL(request.url).search, "");
  assert.equal(request.headers.get("x-admin-key"), ADMIN_SECRET);
  assert.equal(request.headers.get("x-ops-viewer"), "operator@camelai.com");
  assert.equal(request.headers.get("cookie"), null);
  assert.equal(request.headers.get("content-type"), "application/json");
  assert.deepEqual(await request.json(), args);
});

test("ops MCP rejects unknown tools and invalid typed report arguments without backend calls", async () => {
  const { env, calls } = environment();
  const cases = [
    { name: "register-tenant", arguments: { tenantId: "tnt_test" } },
    { name: "me" },
    { name: "report" },
    { name: "account/credits", arguments: { amountUsd: 1 } },
    { name: "../register-tenant" },
    { name: "revenue", arguments: { days: 0 } },
    { name: "revenue", arguments: { days: 366 } },
    { name: "revenue", arguments: { days: 1.5 } },
    { name: "revenue", arguments: { days: "7" } },
    { name: "revenue", arguments: { days: 7, extra: true } },
    { name: "activity-trend", arguments: { days: 91 } },
    { name: "account", arguments: {} },
    { name: "account", arguments: { tenant: "../escape" } },
    { name: "account", arguments: { tenant: "a".repeat(201) } },
    // The transcript tool requires a reason and a scoped agent; nothing reaches the backend without them.
    { name: "transcript", arguments: { tenantId: "tnt_a", agentId: "agt_1" } },
    { name: "transcript", arguments: { tenantId: "tnt_a", agentId: "agt_1", reason: "   " } },
    { name: "transcript", arguments: { tenantId: "tnt_a", reason: "Review" } },
    { name: "transcript", arguments: { tenantId: "../x", agentId: "agt_1", reason: "Review" } },
    { name: "transcript", arguments: { tenantId: "tnt_a", agentId: "agt_1", reason: "Review", limit: 101 } },
    { name: "account_agents", arguments: {} },
    { name: "customer_health", arguments: { days: 91 } },
    { name: "customer_health", arguments: { tenantId: "../x" } },
    { name: "customer_health", arguments: { limit: 101 } },
    ...SEARCH_TOOLS.flatMap(name => [
      {}, { reason: "   " }, { reason: "a".repeat(501) }, { reason: "Triage", tenantId: "../x" },
      { reason: "Triage", limit: 101 }, { reason: "Triage", since: "yesterday" }, { reason: "Triage", cursor: "" },
    ].map(args => ({ name, arguments: args }))),
    { name: "runs_search", arguments: { reason: "Triage", status: "failure" } },
    { name: "runs_search", arguments: { reason: "Triage", errorLayer: "unknown" } },
    { name: "runs_search", arguments: { reason: "Triage", view: "audit", agentId: "agt_1" } },
    { name: "runs_search", arguments: { reason: "Triage", userId: " " } },
    { name: "runs_search", arguments: { reason: "Triage", actor: 42 } },
    { name: "runs_search", arguments: { reason: "Triage", goal: "bad slug" } },
    { name: "runs_search", arguments: { reason: "Triage", goalHit: "false" } },
    { name: "runs_search", arguments: { reason: "Triage", view: "audit", goalHit: false } },
    { name: "failed_tool_calls", arguments: { reason: "Triage", exitCode: "1" } },
    { name: "failed_tool_calls", arguments: { reason: "Triage", status: "failed" } },
    { name: "issues_search", arguments: { reason: "Triage", recovered: false } },
    { name: "issues_search", arguments: { reason: "Triage", layer: "unknown" } },
    { name: "issues_search", arguments: { reason: "Triage", runId: "run_1" } },
    { name: "issues_search", arguments: { reason: "Triage", view: "calls", runId: "run_1" } },
    { name: "issues_search", arguments: { reason: "Triage", view: "calls", tenantId: "tnt_a" } },
    { name: "issues_search", arguments: { reason: "Triage", view: "calls", tenantId: "tnt_a", runId: "run_1", model: "m" } },
    { name: "issues_search", arguments: { reason: "Triage", sql: "SELECT 1" } },
    { name: "sql_query", arguments: { sql: SQL } },
    { name: "sql_query", arguments: { reason: " ", sql: SQL } },
    { name: "sql_query", arguments: { reason: "a".repeat(501), sql: SQL } },
    { name: "sql_query", arguments: { reason: "Triage" } },
    { name: "sql_query", arguments: { reason: "Triage", sql: " " } },
    { name: "sql_query", arguments: { reason: "Triage", sql: SQL.padEnd(8193) } },
    { name: "sql_query", arguments: { reason: "Triage", sql: SQL, limit: 1001 } },
    { name: "sql_query", arguments: { reason: "Triage", sql: SQL, tenantId: "../x" } },
    { name: "sql_query", arguments: { reason: "Triage", sql: SQL, agentId: "agt_1" } },
    { name: "product-signals", arguments: { start_date: "2026-11-28", end_date: "2026-11-01" } },
    { name: "product-signals", arguments: { start_date: "2025-01-01", end_date: "2026-11-28" } },
  ];
  for (const params of cases) {
    const response = await rpc(env, "tools/call", params);
    const body = await response.json() as RpcBody;
    assert.ok(body.error || body.result?.isError, JSON.stringify(params));
  }
  assert.equal(calls.length, 0);
});

test("ops MCP applies SDK JSON-RPC and HTTP header validation before backend calls", async () => {
  const { env, calls } = environment();
  const headers = {
    "X-Admin-Key": ADMIN_SECRET,
    Accept: "application/json, text/event-stream",
    "Content-Type": "application/json",
  };
  const malformed = await worker.fetch(new Request(ENDPOINT, {
    method: "POST", headers, body: "{",
  }), env);
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json() as RpcBody).error?.code, -32700);

  const invalidHeaders: Array<{ headers: Record<string, string>; status: number }> = [
    { headers: { Accept: "application/json" }, status: 406 },
    { headers: { "Content-Type": "text/plain" }, status: 415 },
    { headers: { "MCP-Protocol-Version": "unsupported-version" }, status: 400 },
  ];
  for (const invalid of invalidHeaders) {
    const response = await rpc(env, "tools/call", { name: "tenants" }, {
      ...headers,
      ...invalid.headers,
    });
    assert.equal(response.status, invalid.status);
  }
  assert.equal(calls.length, 0);
});

test("ops MCP returns backend failures as tool errors with the original JSON body", async () => {
  const report = { error: "account_not_found" };
  const { env, calls } = environment(report, 404);
  const response = await rpc(env, "tools/call", { name: "account", arguments: { tenant: "tnt_missing" } });
  assert.equal(response.status, 200);
  const body = await response.json() as RpcBody;
  assert.equal(body.result?.isError, true);
  assert.deepEqual(body.result?.structuredContent, report);
  assert.deepEqual(JSON.parse(body.result?.content?.[0]?.text ?? "null"), report);
  assert.equal(calls.length, 1);
});

test("ops MCP reports unavailable Iceberg as a tool error without retrying the search", async () => {
  const error = { code: "analytics_backend_unavailable" };
  const { env, calls } = environment(error, 503);
  const response = await rpc(env, "tools/call", { name: "issues_search", arguments: { reason: "Check failures" } });
  const body = await response.json() as RpcBody;
  assert.equal(body.result?.isError, true);
  assert.deepEqual(body.result?.structuredContent, error);
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0]!.url).pathname, "/v2/admin/ops/issues-search");
  const query = await rpc(env, "tools/call", { name: "sql_query", arguments: { reason: "Check costs", sql: SQL } });
  const queryBody = await query.json() as RpcBody;
  assert.equal(queryBody.result?.isError, true);
  assert.deepEqual(queryBody.result?.structuredContent, error);
  assert.equal(calls.length, 2);
  assert.equal(new URL(calls[1]!.url).pathname, "/v2/admin/ops/sql-query");
});

test("ops MCP is stateless, authenticates GET and DELETE, and accepts notifications and ping", async () => {
  const { env, calls } = environment();
  for (const method of ["GET", "DELETE"]) {
    const unauthenticated = await worker.fetch(new Request(ENDPOINT, { method }), env);
    assert.equal(unauthenticated.status, 401);
    const authenticated = await worker.fetch(new Request(ENDPOINT, {
      method,
      headers: { "X-Admin-Key": ADMIN_SECRET, Accept: "text/event-stream" },
    }), env);
    assert.equal(authenticated.status, 405);
  }
  const notification = await worker.fetch(new Request(ENDPOINT, {
    method: "POST",
    headers: {
      "X-Admin-Key": ADMIN_SECRET,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  }), env);
  assert.equal(notification.status, 202);
  const ping = await rpc(env, "ping");
  assert.equal(ping.status, 200);
  assert.deepEqual((await ping.json() as RpcBody).result, {});
  assert.equal(calls.length, 0);
});

test("the SDK HTTP client can initialize, discover tools, and call an ops report", async () => {
  const report = { tenants: [{ tenantId: "tnt_sdk_test", name: "SDK test" }] };
  const { env, calls } = environment(report);
  const client = new Client({ name: "ops-sdk-smoke", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
    requestInit: { headers: { "X-Admin-Key": ADMIN_SECRET } },
    fetch: (url, init) => worker.fetch(new Request(url, init), env),
  });
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.name, "camelrun-ops");
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), TOOL_NAMES);
    const result = await client.callTool({ name: "tenants", arguments: {} });
    assert.deepEqual(result.structuredContent, report);
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0]!.url).pathname, "/v2/admin/ops/tenants");
  } finally {
    await client.close();
  }
});

test("the SDK HTTP client discovers ops OAuth and requests the ops resource", async () => {
  const origin = "https://run.camelai.com";
  const discoveryPaths: string[] = [];
  const env: Env = {
    ADMIN_SECRET,
    ...CAMELAI_INGRESS, V2: {
      async fetch(request: Request): Promise<Response> {
        const path = new URL(request.url).pathname;
        discoveryPaths.push(path);
        if (path === "/.well-known/oauth-protected-resource/ops/mcp") {
          return Response.json({
            resource: ENDPOINT,
            authorization_servers: [origin],
            scopes_supported: ["agents"],
            bearer_methods_supported: ["header"],
          });
        }
        assert.equal(path, "/.well-known/oauth-authorization-server");
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          scopes_supported: ["agents"],
        });
      },
    },
  };
  let authorizationUrl: URL | undefined;
  let verifier: string | undefined;
  const authProvider: OAuthClientProvider = {
    redirectUrl: "http://127.0.0.1:4321/callback",
    clientMetadata: {
      redirect_uris: ["http://127.0.0.1:4321/callback"],
      client_name: "ops SDK discovery test",
      token_endpoint_auth_method: "none",
    },
    clientInformation: () => ({ client_id: "mcp_sdk_ops_test_only" }),
    tokens: () => undefined,
    saveTokens: () => { assert.fail("Discovery must not issue tokens without user consent"); },
    redirectToAuthorization: (url) => { authorizationUrl = url; },
    saveCodeVerifier: (value) => { verifier = value; },
    codeVerifier: () => verifier ?? "",
  };
  const client = new Client({ name: "ops-sdk-discovery", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(ENDPOINT), {
    authProvider,
    fetch: (url, init) => worker.fetch(new Request(url, init), env),
  });
  try {
    await assert.rejects(client.connect(transport), UnauthorizedError);
    assert.deepEqual(discoveryPaths, [
      "/.well-known/oauth-protected-resource/ops/mcp",
      "/.well-known/oauth-authorization-server",
    ]);
    assert.ok(authorizationUrl);
    assert.equal(authorizationUrl.origin + authorizationUrl.pathname, `${origin}/oauth/authorize`);
    assert.equal(authorizationUrl.searchParams.get("resource"), ENDPOINT);
    assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorizationUrl.searchParams.get("scope"), "agents");
    assert.ok(verifier);
  } finally {
    await client.close();
  }
});

test("ops MCP uses a verified Access JWT identity and rejects an email-header mismatch", async (t) => {
  const issuer = "https://ops-mcp-test.cloudflareaccess.com";
  const audience = "ops-mcp-test-audience";
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(publicKey), kid: "ops-mcp-key", alg: "RS256", use: "sig" };
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    assert.equal(url, `${issuer}/cdn-cgi/access/certs`);
    return Response.json({ keys: [jwk] });
  });
  const jwt = await new SignJWT({ email: "access-operator@camelai.com" })
    .setProtectedHeader({ alg: "RS256", kid: "ops-mcp-key" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
  const { env, calls } = environment();
  env.AGENT_ADMIN_ACCESS_TEAM = issuer;
  env.AGENT_ADMIN_ACCESS_AUD = audience;
  const headers = {
    "Cf-Access-Jwt-Assertion": jwt,
    "Cf-Access-Authenticated-User-Email": "access-operator@camelai.com",
    "X-Ops-Viewer": "forged@example.com",
  };
  const response = await rpc(env, "tools/call", { name: "tenants" }, headers);
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.headers.get("x-ops-viewer"), "access-operator@camelai.com");
  const mismatch = await rpc(env, "tools/call", { name: "tenants" }, {
    ...headers,
    "Cf-Access-Authenticated-User-Email": "another@camelai.com",
  });
  assert.equal(mismatch.status, 403);
  assert.equal(calls.length, 1);
});

test("legacy ops MCP remains retired and never forwards to v2", async () => {
  const { env, calls } = environment();
  const response = await worker.fetch(new Request("https://run.camelai.com/v1/ops/mcp", {
    method: "POST",
    headers: { "X-Admin-Key": ADMIN_SECRET },
  }), env);
  assert.equal(response.status, 410);
  assert.equal((await response.json() as { code: string }).code, "V1_OPERATION_RETIRED");
  assert.equal(calls.length, 0);
});

test("ops MCP mutation tools forward operator identity and explicit POST payloads", async () => {
  const { env, calls } = environment({ ok: true });
  const cases = [
    { name: "suspend_account", path: "account/suspend", args: { tenantId: "tnt_abuse", reason: "Confirmed abuse" } },
    { name: "unsuspend_account", path: "account/unsuspend", args: { tenantId: "tnt_abuse", reason: "Reviewed" } },
    { name: "raise_abuse_quota", path: "account/abuse-quota", args: { tenantId: "tnt_abuse", runsPerDay: 500 } },
    { name: "inventory_account_storage", path: "account/storage-inventory", args: { tenantId: "tnt_abuse" } },
    { name: "reset_abuse_usage", path: "account/reset-usage", args: { tenantId: "tnt_abuse", reason: "Meter correction" } },
    { name: "force_retire_vm", path: "account/force-retire", args: { tenantId: "tnt_abuse", vmId: "vm_fixture", reason: "Lost VM", confirm: true } },
    { name: "mint_signup_invite", path: "invites", args: { uses: 2, expiresInHours: 24, note: "Pilot" } },
    { name: "revoke_signup_invite", path: "invites/revoke", args: { id: "invite_test" } },
  ];
  for (const item of cases) {
    const response = await rpc(env, "tools/call", { name: item.name, arguments: item.args }, {
      "X-Admin-Key": ADMIN_SECRET, "X-Ops-Viewer": "reviewer@camelai.com",
    });
    assert.equal((await response.json() as RpcBody).result?.isError ?? false, false);
    const forwarded = calls.at(-1)!;
    assert.equal(new URL(forwarded.url).pathname, `/v2/admin/ops/${item.path}`);
    assert.equal(forwarded.method, "POST");
    assert.equal(forwarded.headers.get("x-ops-viewer"), "reviewer@camelai.com");
    assert.deepEqual(await forwarded.json(), item.args);
  }
});

test("ops MCP cookie mutations require the browser CSRF header while reads still work", async () => {
  const { env, calls } = environment({ ok: true });
  const headers = { Cookie: await sessionCookie("operator@camelai.com"), Origin: "https://run.camelai.com" };
  for (const [index, name] of ["unsuspend_account", "suspend_account"].entries()) {
    const params = { name, arguments: { tenantId: "tnt_reviewed", reason: "Reviewed" } };
    const refused = await rpc(env, "tools/call", params, headers);
    assert.equal((await refused.json() as RpcBody).result?.isError, true);
    assert.equal(calls.length, index);
    const allowed = await rpc(env, "tools/call", params, { ...headers, "X-Agent-Runtime-Console": "1" });
    assert.equal((await allowed.json() as RpcBody).result?.isError ?? false, false);
    assert.equal(calls.length, index + 1);
    assert.equal(calls[index]!.headers.get("x-ops-viewer"), "operator@camelai.com");
  }
});

test("ops MCP authorizes in the ingress and hands the ops-mcp Worker only the operator, mutation right and admin key", async () => {
  const { env } = environment();
  const seen: Array<{ url: string; viewer: string; canMutate: boolean; adminKey: string }> = [];
  const binding = {
    async opsMcp(request: Request, context: { viewer: string; canMutate: boolean; adminKey: string }) {
      seen.push({ url: request.url, ...context });
      return Response.json({ ok: true });
    },
    async scanLoginMcp(): Promise<Response> { throw new Error("not used"); },
  };
  const post = (environment: Env, headers: Record<string, string>) => ingressWorker.fetch(new Request(ENDPOINT, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}",
  }), environment);

  // Unauthenticated and non-operator requests never reach the binding.
  assert.equal((await post({ ...env, OPS_MCP: binding }, {})).status, 401);
  assert.equal((await post({ ...env, OPS_MCP: binding }, { Cookie: await sessionCookie("someone@example.com") })).status, 403);
  assert.equal(seen.length, 0);

  // The admin key may mutate; a cookie session without the console header may only read.
  assert.equal((await post({ ...env, OPS_MCP: binding }, { "X-Admin-Key": ADMIN_SECRET, "X-Ops-Viewer": "script" })).status, 200);
  assert.equal((await post({ ...env, OPS_MCP: binding }, { Cookie: await sessionCookie("operator@camelai.com") })).status, 200);
  assert.deepEqual(seen, [
    { url: ENDPOINT, viewer: "script", canMutate: true, adminKey: ADMIN_SECRET },
    { url: ENDPOINT, viewer: "operator@camelai.com", canMutate: false, adminKey: ADMIN_SECRET },
  ]);

  // Wrong origin or method is rejected in the ingress; the binding is never called and no admin key is sent.
  assert.equal((await post({ ...env, OPS_MCP: binding }, { "X-Admin-Key": ADMIN_SECRET, Origin: "https://unrelated.invalid" })).status, 403);
  assert.equal((await ingressWorker.fetch(new Request(ENDPOINT, { method: "GET", headers: { "X-Admin-Key": ADMIN_SECRET } }), { ...env, OPS_MCP: binding })).status, 405);
  assert.equal(seen.length, 2);

  // No binding: a specific 503. A failing binding: a retryable 503 that does not echo its error.
  const missing = await post(env, { "X-Admin-Key": ADMIN_SECRET });
  assert.equal(missing.status, 503);
  assert.deepEqual(await missing.json(), { error: "ops_mcp_unconfigured" });
  const failing = await post({ ...env, OPS_MCP: { ...binding, async opsMcp() { throw new Error(`boom ${ADMIN_SECRET}`); } } }, { "X-Admin-Key": ADMIN_SECRET });
  assert.equal(failing.status, 503);
  assert.equal(failing.headers.get("retry-after"), "5");
  const text = await failing.text();
  assert.deepEqual(JSON.parse(text), { error: "ops_mcp_unavailable" });
  assert.ok(!text.includes(ADMIN_SECRET));
});

test("OAuth operator eligibility ignores the cookie's identity claims and follows the account's own", async () => {
  // A cookie sealed with the real session secret, claiming a verified operator email for an account that has none.
  const { env, calls } = environment();
  const token = await sealConsoleSession({
    tenantId: "tnt_forged", apiKey: fixtureKey("tnt_forged", { verifiedEmails: ["attacker@example.com"] }),
    provider: "google", email: "ceo@camelai.com", verifiedEmails: ["ceo@camelai.com"], identityVerified: true, exp: Date.now() + 60_000,
  }, SESSION_SECRET);
  await worker.fetch(new Request(`https://run.camelai.com/oauth/authorize?resource=${encodeURIComponent(ENDPOINT)}`, {
    headers: { Cookie: `cr_console=${token}` },
  }), env);
  assert.equal(calls.length, 1);
  const forwarded = JSON.parse(calls[0]!.headers.get("x-oauth-session")!) as { opsAuthorized: boolean };
  assert.equal(forwarded.opsAuthorized, false);
  // And /ops/mcp itself refuses the same cookie.
  const response = await rpc(env, "tools/call", { name: "tenants" }, { Cookie: `cr_console=${token}` });
  assert.equal(response.status, 403);
  assert.equal(calls.length, 1);
});
