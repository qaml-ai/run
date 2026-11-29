import assert from "node:assert/strict";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import worker, { type Env } from "../ingress/index.ts";
import { sealConsoleSession } from "../ingress/console.ts";

const ENDPOINT = "https://run.camelai.com/ops/mcp";
const ADMIN_SECRET = "test-mcp-admin-secret-0123456789abcdef";
const SESSION_SECRET = "test-mcp-session-secret-0123456789abcdef";
const TOOL_NAMES = [
  "account", "acquisition", "activity-trend", "growth", "health", "mcp",
  "product-signals", "revenue", "tenants", "usage",
];

interface RpcBody {
  jsonrpc: string;
  id: number;
  error?: { code: number; message: string };
  result?: {
    protocolVersion?: string;
    serverInfo?: { name: string };
    tools?: Array<{ name: string; annotations?: { readOnlyHint?: boolean }; inputSchema: object }>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  };
}

function environment(body: unknown = { ok: true }, status = 200) {
  const calls: Request[] = [];
  const env: Env = {
    ADMIN_SECRET,
    CONSOLE_SESSION_SECRET: SESSION_SECRET,
    V2: {
      async fetch(request: Request): Promise<Response> {
        calls.push(request);
        return Response.json(body, { status });
      },
    },
  };
  return { env, calls };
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
    apiKey: "cr_live_tnt_mcp_test.test_only",
    email,
    provider,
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
  }
  assert.equal(calls.length, 0);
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

test("ops MCP initializes and lists exactly the read-only GET reports", async () => {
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
  assert.ok(listBody.result?.tools?.every((tool) => tool.annotations?.readOnlyHint === true));
  assert.ok(listBody.result?.tools?.every((tool) => !["register-tenant", "me", "report"].includes(tool.name)));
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
    { name: "acquisition", args: { days: 30 }, query: "days=30" },
    { name: "mcp", args: { days: 90 }, query: "days=90" },
    { name: "activity-trend", args: { days: 90, end_date: "2026-11-28" }, query: "days=90&end_date=2026-11-28" },
    { name: "product-signals", args: { start_date: "2026-11-01", end_date: "2026-11-28", time_zone: "America/Chicago" }, query: "start_date=2026-11-01&end_date=2026-11-28&time_zone=America%2FChicago" },
    { name: "product-signals", args: { time_zone: "invalid/timezone" }, query: "time_zone=invalid%2Ftimezone" },
    { name: "tenants", args: {}, query: "" },
    { name: "account", args: { tenant: "legacy:user@example.com", days: 7 }, query: "tenant=legacy%3Auser%40example.com&days=7" },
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
    assert.equal(url.pathname, `/v2/admin/ops/${item.name}`);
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
