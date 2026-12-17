import assert from "node:assert/strict";
import test from "node:test";
import {
  mcpAnswerDetails,
  mcpCredentialOf,
  mcpProtocolVersionOf,
  recordAccountSignedUp,
  recordFirstApiKeyRunAnalytics,
  recordMcpAnswer,
  recordMcpRequest,
  recordOAuthTokenIssued,
  recordSignupRefused,
} from "../worker/src/funnel-analytics.ts";
import { parseOnboardingEvents, recordOnboardingEvents } from "../worker/src/onboarding-analytics.ts";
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

test("first_api_key_run: missing signup time records unknown age", () => {
  const { analytics, points } = collector();
  recordFirstApiKeyRunAnalytics(analytics, { tenantId: "tnt_1", credential: "agent_token", at: Date.now() });
  assert.equal(points[0]!.doubles![0], -1);
});

test("onboarding_event: verified identity, visit, IDs, account age and bounded measurements only", () => {
  const { analytics, points } = collector();
  const visit = "a1b2c3d4";
  const flow = "get_started_v1";
  const createdAt = Date.now() - 9000;
  const batch = parseOnboardingEvents({
    visit, accountId: "ignored", tenantId: "ignored",
    events: [
      { flow, type: "action", target: "snippet_copied", option: "curl", value: 1.6, ms: 12.5, progress: 2,
        agentId: "ignored", model: "ignored", errorSummary: "secret prompt", costUsd: 99 },
      { flow, type: "text", target: "notes", value: 1e9, ms: 1e9, text: "user@example.com" },
      { flow, type: "step_done", target: "try", value: -1, ms: -50, progress: 0 },
    ],
  });
  recordOnboardingEvents(analytics, { tenantId: "tnt_1", accountId: "acct_2" }, batch, createdAt);
  assert.equal(points.length, 3);
  const age = points[0]!.doubles![0];
  assert.ok(age >= 9000 && age <= Date.now() - createdAt);
  assert.deepEqual(points[0], {
    indexes: ["tnt_1"],
    blobs: ["onboarding_event", "tnt_1", "acct_2", visit, "action", "snippet_copied", "curl", "", flow, ""],
    doubles: [age, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 12.5, 2],
  });
  assert.equal(points[1]!.doubles![0], age);
  assert.deepEqual(points[1]!.doubles!.slice(11), [1_000_000, 604_800_000, -1]);
  assert.deepEqual(points[2]!.doubles!.slice(11), [0, 0, 0]);
  assert.doesNotMatch(JSON.stringify(points), /ignored|secret prompt|example.com/);

  recordOnboardingEvents(analytics, { tenantId: "tnt_3" }, { visit, events: [{ flow, type: "view", target: "get_started" }] });
  assert.deepEqual(blobs(points[3]), ["onboarding_event", "tnt_3", "", visit, "view", "get_started", "", "", flow, ""]);
  assert.equal(points[3]!.doubles![0], -1);
  assert.deepEqual(points[3]!.doubles!.slice(11), [0, 0, -1]);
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

test("mcp_request diagnostics: an SDK 400 puts its code and sentence in blob8 and the protocol version in blob10", async () => {
  const { analytics, points } = collector();
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
  const request = new Request("https://run.camelai.com/mcp", {
    method: "POST",
    headers: { "mcp-protocol-version": "2099-01-01", "user-agent": "openai-mcp/1.0.0" },
    body: "{}",
  });
  const answer = Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message: "Bad Request: Unsupported protocol version: 2099-01-01" }, id: null },
    { status: 400 },
  );
  recordMcpAnswer(analytics, ctx, request, answer, {
    tenantId: "tnt_1", surface: "tenant", credential: "oauth", clientKind: "chatgpt",
    messages: [{ jsonrpc: "2.0", id: 2, method: "tools/list" }],
  });
  assert.equal((await answer.json() as { error: { code: number } }).error.code, -32000, "the answer is untouched");
  await Promise.all(pending);
  assert.equal(points.length, 1);
  assert.deepEqual(blobs(points[0]), [
    "mcp_request", "tnt_1", "mcp:tenant", "tools/list", "400", "", "oauth",
    "-32000 Bad Request: Unsupported protocol version: 2099-01-01", "chatgpt", "2099-01-01",
  ]);
});

test("mcp_request diagnostics: a tool error keeps only its code, per message id; a 401 its OAuth error", () => {
  const body = JSON.stringify([
    { jsonrpc: "2.0", id: 3, result: { isError: true, content: [{ type: "text", text: "402 (insufficient_credits): secret prompt" }] } },
    { jsonrpc: "2.0", id: 4, result: { content: [{ type: "text", text: "ok" }] } },
  ]);
  const details = mcpAnswerDetails(200, body);
  assert.equal(details.all, "");
  assert.equal(details.byId.get("3"), "tool:insufficient_credits");
  assert.equal(details.byId.get("4"), undefined);
  assert.ok(!JSON.stringify([...details.byId]).includes("secret prompt"));

  const { analytics, points } = collector();
  recordMcpRequest(analytics, {
    tenantId: "tnt_1", surface: "tenant", credential: "api_key", status: 200, details,
    messages: [
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "upsert_agent" } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "whoami" } },
    ],
  });
  assert.deepEqual(points.map((p) => p!.blobs![7]), ["tool:insufficient_credits", ""]);

  assert.equal(
    mcpAnswerDetails(401, JSON.stringify({ error: "invalid_token", error_description: "The token is invalid, expired or revoked" })).all,
    "invalid_token The token is invalid, expired or revoked",
  );
  assert.equal(mcpAnswerDetails(502, null).all, "http_502");
  assert.equal(mcpAnswerDetails(202, null).all, "");
});

test("mcp_request diagnostics: protocol version from the header, else what initialize asked for", () => {
  const req = (headers: Record<string, string> = {}) => new Request("https://x/mcp", { headers });
  assert.equal(mcpProtocolVersionOf(req({ "mcp-protocol-version": "2025-06-18" }), []), "2025-06-18");
  assert.equal(
    mcpProtocolVersionOf(req(), [{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }]),
    "init:2025-11-25",
  );
  assert.equal(mcpProtocolVersionOf(req(), []), "");
});

test("mcp_request diagnostics: a streamed answer is passed through unread and still recorded", async () => {
  const { analytics, points } = collector();
  const stream = new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } });
  recordMcpAnswer(analytics, { waitUntil: () => assert.fail("a stream is never read") }, new Request("https://x/mcp", { method: "POST", body: "{}" }), stream, {
    tenantId: "tnt_1", surface: "agent", credential: "agent_token", messages: [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "message" } }],
  });
  assert.equal(await stream.text(), "data: {}\n\n");
  assert.equal(points.length, 1);
  assert.equal(points[0]!.blobs![7], "");
});
