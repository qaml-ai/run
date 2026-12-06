import assert from "node:assert/strict";
import test from "node:test";
import {
  mcpCredentialOf,
  recordAccountSignedUp,
  recordMcpRequest,
  recordOAuthTokenIssued,
  recordSignupRefused,
} from "../worker/src/funnel-analytics.ts";
import { ApiError } from "../worker/src/types.ts";

/**
 * New-account funnel points (camelrun_runs_prod): signup, signup refusal, OAuth token issuance and one point per
 * hosted MCP JSON-RPC message. IDs, codes and our own method and tool names only: never an email, token or argument.
 */

type DataPoint = Parameters<AnalyticsEngineDataset["writeDataPoint"]>[0];

function collector() {
  const points: DataPoint[] = [];
  const analytics: AnalyticsEngineDataset = { writeDataPoint: (point) => { points.push(point); } };
  return { analytics, points };
}

const blobs = (p: DataPoint) => p!.blobs!.slice(0, 10);

test("account_signed_up: provider, credit outcome and ref slug", () => {
  const { analytics, points } = collector();
  recordAccountSignedUp(analytics, { tenantId: "tnt_1", provider: "google", credit: "starter_credit", ref: "run/telegram" });
  assert.equal(points.length, 1);
  assert.deepEqual(points[0]!.indexes, ["tnt_1"]);
  assert.deepEqual(blobs(points[0]), ["account_signed_up", "tnt_1", "signup:google", "", "created", "", "starter_credit", "", "run/telegram", ""]);
});

test("signup_refused: no tenant, the API error's code and status", () => {
  const { analytics, points } = collector();
  recordSignupRefused(analytics, "email", new ApiError(429, "rate_limited", "Too many sign-ups from user@example.com"));
  recordSignupRefused(analytics, "github", new Error("boom"));
  assert.deepEqual(blobs(points[0]), ["signup_refused", "", "signup:email", "", "429", "", "rate_limited", "", "", ""]);
  assert.equal(points[0]!.doubles![11], 429);
  assert.deepEqual(blobs(points[1]), ["signup_refused", "", "signup:github", "", "500", "", "internal_error", "", "", ""]);
  assert.ok(!JSON.stringify(points).includes("example.com"), "the error message is never written");
});

test("oauth_token_issued: client kind, grant and grant_type", () => {
  const { analytics, points } = collector();
  recordOAuthTokenIssued(analytics, { tenantId: "tnt_1", grantId: "grt_abc", clientKind: "chatgpt", grantType: "authorization_code" });
  assert.deepEqual(blobs(points[0]), ["oauth_token_issued", "tnt_1", "mcp_client:chatgpt", "grt_abc", "created", "", "authorization_code", "", "", ""]);
});

test("mcp_request: one point per message, method and tool name, never arguments", () => {
  const { analytics, points } = collector();
  recordMcpRequest(analytics, {
    tenantId: "tnt_1",
    surface: "tenant",
    credential: "oauth",
    clientKind: "codex",
    status: 200,
    messages: [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "x" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "create_agent", arguments: { instructions: "secret prompt" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "Not A Tool! user@example.com" } },
      { jsonrpc: "2.0", id: 5, method: "vendor/custom" },
    ],
  });
  assert.deepEqual(points.map((p) => [p!.blobs![3], p!.blobs![5]]), [
    ["initialize", ""], ["notifications/initialized", ""], ["tools/list", ""], ["tools/call", "create_agent"], ["tools/call", "other"], ["other", ""],
  ]);
  assert.deepEqual(blobs(points[0]), ["mcp_request", "tnt_1", "mcp:tenant", "initialize", "200", "", "oauth", "", "codex", ""]);
  const all = JSON.stringify(points);
  assert.ok(!all.includes("secret prompt") && !all.includes("example.com"));
});

test("mcp_request: a refused request is one point with no tenant and no method", () => {
  const { analytics, points } = collector();
  recordMcpRequest(analytics, { tenantId: "", surface: "agent", credential: "none", messages: [], status: 401 });
  assert.equal(points.length, 1);
  assert.deepEqual(blobs(points[0]), ["mcp_request", "", "mcp:agent", "", "401", "", "none", "", "", ""]);
  assert.equal(points[0]!.doubles![11], 401);
});

test("mcp_request: a batch writes at most 20 points", () => {
  const { analytics, points } = collector();
  const messages = Array.from({ length: 50 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" }));
  recordMcpRequest(analytics, { tenantId: "tnt_1", surface: "tenant", credential: "api_key", messages, status: 200 });
  assert.equal(points.length, 20);
});

test("mcpCredentialOf: OAuth, other bearer or none, never the token", () => {
  const req = (auth?: string) => new Request("https://x/mcp", { headers: auth ? { authorization: auth } : {} });
  assert.equal(mcpCredentialOf(req("Bearer aro_abc"), "aro_"), "oauth");
  assert.equal(mcpCredentialOf(req("Bearer crk_abc"), "aro_"), "bearer");
  assert.equal(mcpCredentialOf(req(), "aro_"), "none");
});
