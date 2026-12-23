import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { doStubUrl } from "./helpers/do-stub-hooks.ts";
import { test } from "node:test";
import type { Env } from "../worker/src/types.ts";

// webhooks.ts reaches TenantDO only to deliver without a queue; these tests always give a queue.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const tenant = doStubUrl("tenant", specifier, context.parentURL, "export function getTenantStub() { throw new Error('no DO in this test'); }");
    if (tenant) return { url: tenant, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const canary = await import("../worker/src/canary.ts");
hooks.deregister();

const KEY = "cr_live_tnt_canary01.k1_secretsecret";
const ON_THE_HOUR = Date.parse("2026-12-01T10:00:00Z");
const QUARTER_PAST = Date.parse("2026-12-01T10:15:00Z");

function harness(overrides: Partial<Env> = {}) {
  const points: Array<{ blobs: string[]; doubles: number[] }> = [];
  const sent: unknown[] = [];
  const env = {
    CANARY_TENANT_KEY: KEY,
    OPS_ABUSE_ALERT_TENANT_ID: "tnt_ops",
    // The fresh-agent check has its own tests below.
    CANARY_FIRST_COMMAND_MINUTES: "off",
    ANALYTICS: { writeDataPoint: (p: { blobs: string[]; doubles: number[] }) => points.push(p) },
    EVENTS_QUEUE: { send: async (m: unknown) => void sent.push(m) },
    ...overrides,
  } as unknown as Env;
  return { env, points, sent };
}

/** A fake production Worker: every route the canary calls, answering like the real one. */
function worker(fail: Record<string, () => Response> = {}) {
  const requests: Array<{ method: string; path: string; body: Record<string, unknown> | null; auth: string | null }> = [];
  let eventsPolls = 0;
  const outputs = new Map<string, string>();
  const call = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const body = request.method === "GET" || request.method === "DELETE" ? null : await request.json() as Record<string, unknown>;
    requests.push({ method: request.method, path: url.pathname, body, auth: request.headers.get("authorization") });
    const route = `${request.method} ${url.pathname}`.replace(/(canary-(?:web-search|bash))-a[0-9a-f]{12}(?=\/|$)/, "$1");
    const failing = fail[route] ?? (body?.model ? fail[`${route} ${String(body.model)}`] : undefined);
    if (failing) return failing();
    if (route === "POST /v2/runs") return Response.json({ status: "completed", text: "OK", usage: { costUsd: 0.0001 } });
    if (route === "POST /v2/decisions") return Response.json({ choice: "billing", costUsd: 0.00005 });
    if (request.method === "PUT" && url.pathname.startsWith("/v2/agents/")) {
      assert.equal(request.headers.get("If-None-Match"), "*");
      return Response.json({ id: "agt_1", created: true });
    }
    if (route === "POST /v2/agents/canary-web-search/runs") {
      return Response.json({ status: "completed", text: "https://developers.cloudflare.com/workers/", toolCalls: [{ name: "web_search", ok: true }], usage: { costUsd: 0.006 } });
    }
    if (request.method === "GET" && url.pathname.endsWith("/history")) {
      const text = outputs.get(url.pathname.replace(/history$/, "runs"));
      return Response.json({ messages: [
        { runId: "run", role: "assistant", content: { toolCalls: [{ id: "a", name: "bash" }] } },
        { runId: "run", role: "tool", content: { toolCallId: "a", toolName: "bash", text } },
      ] });
    }
    if (route === "POST /v2/agents/canary-bash/runs") {
      const nonce = /echo (\S+)`/.exec(String(body!.prompt))![1]!;
      outputs.set(url.pathname, nonce);
      return Response.json({ id: "run", status: "completed", text: nonce, toolCalls: [{ id: "a", name: "bash", ok: true }], usage: { costUsd: 0.004 } });
    }
    if (request.method === "POST" && /^\/v2\/agents\/canary-first-command-a[0-9a-f]{12}\/runs$/.test(url.pathname)) {
      const nonce = /echo (\S+)`/.exec(String(body!.prompt))![1]!;
      outputs.set(url.pathname, nonce);
      return Response.json({
        id: "run", status: "completed", text: nonce, toolCalls: [{ id: "a", name: "bash", ok: true }], startedAt: Date.now() + 1_000,
        usage: { costUsd: 0.004, firstToolMs: 4_000, firstTokenMs: 900, vmBootMs: 2_500, vmBootSource: "image", vmMsByInstanceType: { "standard-2": 300 } },
      });
    }
    if (request.method === "DELETE" && url.pathname.startsWith("/v2/agents/canary-")) return Response.json({ deleted: true });
    if (route === "GET /anthropic/v1/environments") return Response.json({ data: [{ id: "env_1", name: "camelrun-canary" }] });
    if (route === "GET /anthropic/v1/agents") return Response.json({ data: [] });
    if (route === "POST /anthropic/v1/agents") return Response.json({ id: "agent_1", name: "camelrun-canary" });
    if (route === "POST /anthropic/v1/sessions") return Response.json({ id: "sesn_1" });
    if (route === "POST /anthropic/v1/sessions/sesn_1/events") return Response.json({ data: [] });
    if (route === "GET /anthropic/v1/sessions/sesn_1/events") {
      eventsPolls++;
      return Response.json({ data: [{ type: "user.message" }, { type: "agent.message" }, { type: "session.status_idle" }] });
    }
    if (route === "DELETE /anthropic/v1/sessions/sesn_1") return Response.json({ type: "session_deleted" });
    return Response.json({ error: { code: "not_found", message: route } }, { status: 404 });
  };
  return { call, requests, polls: () => eventsPolls };
}

test("every tick: one tiny run per model alias and provider family plus a decision, recorded to Analytics Engine", async () => {
  const { env, points, sent } = harness();
  const w = worker();
  const results = await canary.runCanary(env, w.call, QUARTER_PAST);
  assert.deepEqual(results.map((r) => r.check), [...canary.CANARY_MODELS.map((m) => `model:${m}`), "decisions"]);
  assert.ok(results.every((r) => r.ok));
  assert.ok(w.requests.every((r) => r.auth === `Bearer ${KEY}`), "as the canary tenant");
  for (const r of w.requests.filter((r) => r.path === "/v2/runs")) {
    assert.equal(r.body!.maxSteps, 1);
    assert.ok(Number(r.body!.spendLimitUsd) <= 0.02, "each call is bounded");
  }
  assert.equal(points.length, results.length);
  assert.deepEqual(points[0]!.blobs.slice(0, 7), ["canary_check", "tnt_canary01", "canary:model:camelrun/default", "", "completed", "camelrun/default", ""]);
  assert.equal(points[0]!.doubles[5], 0.0001, "costUsd");
  assert.deepEqual(sent, [], "a passing tick sends no alert");
});

test("the first tick of each hour adds web_search, bash and a Managed Agents turn", async () => {
  const { env } = harness();
  const w = worker();
  const results = await canary.runCanary(env, w.call, ON_THE_HOUR);
  const by = Object.fromEntries(results.map((r) => [r.check, r]));
  assert.ok(by.web_search?.ok && by.bash?.ok && by.managed_agents?.ok, JSON.stringify(results));
  const put = w.requests.find((r) => r.method === "PUT" && r.path.startsWith("/v2/agents/canary-bash-"))!;
  assert.deepEqual(put.body!.builtins, ["bash"]);
  assert.ok(w.requests.some((r) => r.path === `${put.path}/history`));
  assert.equal(put.body!.model, canary.CANARY_AGENT_MODEL);
  const run = w.requests.find((r) => r.path === `${put.path}/runs`)!;
  assert.equal(run.body!.wait, true);
  assert.ok(Number(run.body!.spendLimitUsd) <= 0.05);
  assert.deepEqual(w.requests.find((r) => r.method === "POST" && r.path === "/anthropic/v1/agents")!.body!.model, canary.CANARY_CLAUDE_MODEL);
  assert.ok(!w.requests.some((r) => r.method === "POST" && r.path === "/anthropic/v1/environments"), "the environment is reused");
  assert.ok(w.requests.some((r) => r.method === "DELETE" && r.path === "/anthropic/v1/sessions/sesn_1"), "the session is cleaned up");
});

test("hourly tool checks use a fresh agent each hour and delete it after verification", async () => {
  const { env } = harness();
  const w = worker();
  for (const tick of [ON_THE_HOUR, ON_THE_HOUR + 3_600_000]) {
    const results = await canary.runCanary(env, w.call, tick);
    assert.ok(results.every(r => r.ok), JSON.stringify(results));
  }
  for (const tool of ["web_search", "bash"]) {
    const puts = w.requests.filter(r => r.method === "PUT" && Array.isArray(r.body?.builtins) && r.body.builtins[0] === tool);
    assert.equal(puts.length, 2);
    assert.notEqual(puts[0]!.path, puts[1]!.path, tool);
    for (const { path } of puts) {
      const requests = w.requests.filter(r => r.path === path || r.path.startsWith(path + "/"));
      assert.deepEqual(requests.map(r => r.method + r.path.slice(path.length)),
        tool === "bash" ? ["PUT", "POST/runs", "GET/history", "DELETE"] : ["PUT", "POST/runs", "DELETE"]);
      assert.equal(requests[1]!.body!.spendLimitUsd, 0.05);
      assert.equal(requests[1]!.body!.maxSteps, 4);
    }
  }
});

test("a failed run is cleaned up, but a conflicting agent is never run or deleted", async () => {
  const { env } = harness();
  const w = worker({
    "PUT /v2/agents/canary-bash": () => Response.json({ error: { code: "agent_exists" } }, { status: 412 }),
    "POST /v2/agents/canary-web-search/runs": () => Response.json({ error: { code: "run_failed" } }, { status: 503 }),
  });
  const results = await canary.runCanary(env, w.call, ON_THE_HOUR);
  assert.equal(results.find(r => r.check === "bash")?.code, "agent_exists");
  assert.equal(results.find(r => r.check === "web_search")?.code, "run_failed");
  const methods = (prefix: string) => w.requests.filter(r => r.path.startsWith(`/v2/agents/${prefix}-`)).map(r => r.method);
  assert.deepEqual(methods("canary-bash"), ["PUT"]);
  assert.deepEqual(methods("canary-web-search"), ["PUT", "POST", "DELETE"]);
});

test("a failing check is recorded with its code and sends one ops.canary_failed alert to the ops tenant", async () => {
  const { env, points, sent } = harness();
  const w = worker({
    "POST /v2/runs openrouter/anthropic/claude-haiku-5.5": () =>
      Response.json({ error: { code: "missing_provider_key", message: "OpenRouter is not configured" } }, { status: 503 }),
    "POST /v2/agents/canary-web-search/runs": () => Response.json({ status: "completed", text: "I could not find anything.", toolCalls: [{ name: "web_search", ok: true }] }),
  });
  const results = await canary.runCanary(env, w.call, ON_THE_HOUR);
  const failed = results.filter((r) => !r.ok);
  assert.deepEqual(failed.map((r) => [r.check, r.code, r.httpStatus]), [
    ["model:openrouter/anthropic/claude-haiku-5.5", "missing_provider_key", 503],
    ["web_search", "no_results", undefined],
  ]);
  const point = points.find((p) => p.blobs[2] === "canary:model:openrouter/anthropic/claude-haiku-5.5")!;
  assert.equal(point.blobs[4], "failed");
  assert.equal(point.blobs[6], "missing_provider_key");
  assert.equal(sent.length, 1);
  const alert = sent[0] as { kind: string; tenantId: string; eventType: string; eventId: string; payload: { failed: unknown[]; passed: number } };
  assert.equal(alert.kind, "webhook");
  assert.equal(alert.tenantId, "tnt_ops");
  assert.equal(alert.eventType, "ops.canary_failed");
  assert.equal(alert.eventId, "canary:2026-12-01T10:00");
  assert.equal(alert.payload.failed.length, 2);
  assert.equal(alert.payload.passed, results.length - 2);
  assert.ok(!JSON.stringify(alert).includes("secretsecret"), "the key never reaches an alert");
});

test("without CANARY_TENANT_KEY the canary does nothing; without the ops tenant an alert is logged and its loss is an error line", async () => {
  const w = worker();
  assert.deepEqual(await canary.runCanary(harness({ CANARY_TENANT_KEY: undefined }).env, w.call, ON_THE_HOUR), []);
  assert.equal(w.requests.length, 0);
  const { env, sent } = harness({ OPS_ABUSE_ALERT_TENANT_ID: undefined });
  const logged: string[] = [];
  const original = console.error;
  console.error = (line: string) => void logged.push(line);
  try {
    await canary.sendOpsAlert(env, "ops.canary_failed", "canary:x", { tick: "x" });
  } finally {
    console.error = original;
  }
  assert.deepEqual(sent, []);
  assert.deepEqual(JSON.parse(logged[0]!), { event: "ops_alert", eventType: "ops.canary_failed", eventId: "canary:x", tick: "x" });
  assert.deepEqual(JSON.parse(logged[1]!), { event: "ops_alert_undelivered", eventType: "ops.canary_failed", eventId: "canary:x", reason: canary.OPS_ALERT_NOT_CONFIGURED });
  assert.equal(canary.opsAlertDestination({ OPS_ABUSE_ALERT_TENANT_ID: "  " }), null, "blank is not configured");
  assert.equal(canary.opsAlertDestination({ OPS_ABUSE_ALERT_TENANT_ID: " tnt_ops " }), "tnt_ops");
});

test("analytics alerts classify platform-key failures and page on spikes only", () => {
  const c = canary.classifyFailure;
  assert.equal(c("missing_provider_key", ""), "missing_provider_key");
  assert.equal(c("model_price_unknown", ""), "model_price_unknown");
  assert.equal(c("provider_error", "404 {\"error\":{\"code\":\"DeploymentNotFound\"}}"), "deployment_not_found");
  assert.equal(c("model_error", "402 Insufficient credits. Add more using https://openrouter.ai/settings/credits"), "provider_credit");
  assert.equal(c("model_error", "401 Incorrect API key provided"), "provider_auth");
  assert.equal(c("insufficient_credits", "Tenant balance is exhausted"), null, "a tenant's own balance is not a provider problem");
  assert.equal(c("tool_failed", "timeout"), null);

  const spikes = canary.analyticsSpikes([
    { code: "missing_provider_key", summary: "", model: "openrouter/anthropic/claude-sonnet-5.5", n: "2" },
    { code: "missing_provider_key", summary: "", model: "camelrun/fast", n: 4 },
    { code: "model_price_unknown", summary: "", model: "openrouter/x/y", n: 1 },
    { code: "model_error", summary: "401 Unauthorized", model: "anthropic/claude-haiku-5-5", n: 2 },
  ]);
  assert.deepEqual(spikes, [{ class: "missing_provider_key", count: 6, threshold: 3, models: ["camelrun/fast", "openrouter/anthropic/claude-sonnet-5.5"] }]);

  const sql = canary.analyticsAlertSql("tnt_canary01");
  assert.match(sql, /FROM camelrun_runs_prod/);
  assert.match(sql, /INTERVAL '15' MINUTE/);
  assert.match(sql, /blob10 != 'byok'/);
  assert.match(sql, /index1 != 'tnt_canary01'/);
  assert.doesNotMatch(canary.analyticsAlertSql("x' OR '1'='1"), /OR '1'/, "no injection through the tenant id");
});

test("checkAnalyticsAlerts queries the WAE SQL API with the analytics token and alerts once per tick", async () => {
  const { env, sent } = harness({ CF_ANALYTICS_API_TOKEN: "cf-analytics-token" });
  const seen: Array<{ url: string; auth: string | null; body: string }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), body: String(init?.body) });
    return Response.json({ data: [{ code: "", summary: "404 DeploymentNotFound", model: "azure/gpt-6.1-terra", n: 1 }] });
  }) as typeof fetch;
  const spikes = await canary.checkAnalyticsAlerts(env, QUARTER_PAST, fetchImpl);
  assert.equal(seen[0]!.url, "https://api.cloudflare.com/client/v4/accounts/85bbd288051330fb51ee1c86031a299b/analytics_engine/sql");
  assert.equal(seen[0]!.auth, "Bearer cf-analytics-token");
  assert.match(seen[0]!.body, /index1 != 'tnt_canary01'/, "the canary's own failures alert through the canary");
  assert.deepEqual(spikes.map((s) => s.class), ["deployment_not_found"]);
  assert.equal(sent.length, 1);
  assert.equal((sent[0] as { eventType: string }).eventType, "ops.analytics_alert");
  assert.deepEqual(await canary.checkAnalyticsAlerts(harness().env, QUARTER_PAST, fetchImpl), [], "no token, no query");
  assert.equal(seen.length, 1);
});

test("critical signals page on the first one, whatever log sampling kept", async () => {
  const c = canary.classifyFailure;
  assert.equal(c("settlement_stuck", "agent:run run:1: tenant_unavailable", "critical_signal"), "settlement_stuck");
  assert.equal(c("outbound_delivery_dropped", "", "critical_signal"), "outbound_delivery_dropped");
  assert.equal(c("not_a_signal", "", "critical_signal"), null);
  assert.equal(c("model_cost_unresolved", "cost:run_1:0: no generation id", "model_cost_unresolved"), "model_cost_unresolved");
  assert.equal(c("model_cost_unresolved", "Model is paused", "run_failed"), null, "a run refused while a model is paused does not page again");
  const spikes = canary.analyticsSpikes([
    { event: "critical_signal", code: "settlement_stuck", summary: "agent:run run:1: tenant_unavailable", model: "", n: 1 },
    { event: "critical_signal", code: "auth_limiter_fail_open", summary: "signup ip", model: "", n: 2 },
    { event: "run_failed", code: "missing_provider_key", summary: "", model: "m", n: 1 },
  ]);
  assert.deepEqual(spikes, [
    { class: "settlement_stuck", count: 1, threshold: 1, models: [], examples: ["agent:run run:1: tenant_unavailable"] },
    { class: "auth_limiter_fail_open", count: 2, threshold: 1, models: [], examples: ["signup ip"] },
  ]);
  const sql = canary.analyticsAlertSql("tnt_canary01");
  assert.match(sql, /OR blob1 IN \('critical_signal', 'model_cost_unresolved'\)/);
  assert.match(sql, /AND index1 != 'tnt_canary01'\)/, "the canary exclusion applies to run failures only");
  assert.match(sql, /GROUP BY event, code, summary, model/);

  // The write side: a stuck settlement and a failed ops alert hand-off each leave one point.
  const { logSettlementFailure } = await import("../worker/src/settlement.ts").catch(() => ({ logSettlementFailure: undefined }));
  const { recordCriticalSignal } = await import("../worker/src/critical-signal.ts");
  const points: Array<{ blobs: string[] }> = [];
  const analytics = { writeDataPoint: (p: { blobs: string[] }) => points.push(p) } as unknown as AnalyticsEngineDataset;
  recordCriticalSignal(analytics, "outbound_delivery_dropped", { tenantId: "tnt_a", detail: "app delivery d1 after 8 attempts" });
  assert.deepEqual([points[0]!.blobs[0], points[0]!.blobs[1], points[0]!.blobs[6], points[0]!.blobs[7]], ["critical_signal", "tnt_a", "outbound_delivery_dropped", "app delivery d1 after 8 attempts"]);
  recordCriticalSignal(undefined, "settlement_stuck");
  recordCriticalSignal({ writeDataPoint() { throw new Error("down"); } } as unknown as AnalyticsEngineDataset, "settlement_stuck");
  if (logSettlementFailure) {
    const errors = console.error;
    console.error = () => {};
    try {
      logSettlementFailure({ event: "settlement_retry_scheduled", source: "agent:run", tenantId: "tnt_a", refId: "run:1", costUsd: 1, error: new Error("x"), analytics });
      logSettlementFailure({ event: "settlement_stuck", source: "agent:run", tenantId: "tnt_a", refId: "run:1", costUsd: 1, error: new Error("x"), analytics });
    } finally { console.error = errors; }
    assert.equal(points.length, 2, "only the stuck settlement is a critical signal");
    assert.equal(points[1]!.blobs[6], "settlement_stuck");
  }
  const { env, points: opsPoints } = harness({ EVENTS_QUEUE: { send: async () => { throw new Error("queue down"); } } as unknown as Env["EVENTS_QUEUE"] });
  const errors = console.error;
  console.error = () => {};
  try { await canary.sendOpsAlert(env, "ops.canary_failed", "canary:x", {}); } finally { console.error = errors; }
  assert.deepEqual(opsPoints.map((p) => [p.blobs[0], p.blobs[6]]), [["critical_signal", "ops_alert_delivery_failed"]]);
});

test("the fresh-agent check times create to first command, records the speed columns and deletes the agent", async () => {
  const { env, points } = harness({ CANARY_FIRST_COMMAND_MINUTES: undefined });
  const w = worker();
  const results = await canary.runCanary(env, w.call, QUARTER_PAST);
  const check = results.find((r) => r.check === "first_command")!;
  assert.ok(check?.ok, JSON.stringify(check));
  assert.ok(check.speed!.createToFirstCommandMs >= 5_000 && check.speed!.createToFirstCommandMs < 6_000, `${check.speed!.createToFirstCommandMs}`);
  const put = w.requests.find((r) => r.method === "PUT" && r.path.startsWith("/v2/agents/canary-first-command-"))!;
  assert.deepEqual(put.body!.builtins, ["bash"]);
  assert.ok(w.requests.some((r) => r.path === `${put.path}/history`));
  assert.ok(w.requests.some((r) => r.method === "DELETE" && r.path === put.path), "the fresh agent is deleted");
  const point = points.find((p) => p.blobs[2] === "canary:first_command")!;
  assert.equal(point.blobs.length, 16);
  assert.deepEqual(point.blobs.slice(10), ["", "", "", "", "image", "standard-2"]);
  assert.equal(point.doubles[11], check.speed!.createToFirstCommandMs);
  assert.deepEqual(point.doubles.slice(12), [4_000, 2_500, 900]);
});

for (const [stopReason, dispatched, passes] of [
  ["aborted", false, true],
  ["error", false, true],
  ["aborted", true, false],
  ["error", true, false],
  ["toolUse", false, false],
] as const) {
  test(`first_command retry after ${stopReason} with ${dispatched ? "failed" : "missing"} first result`, async () => {
    const { env, sent } = harness({ CANARY_FIRST_COMMAND_MINUTES: "15" });
    const w = worker();
    const first = { id: "partial", name: "bash" };
    const call = async (request: Request) => {
      const path = new URL(request.url).pathname;
      const response = await w.call(request);
      if (!path.startsWith("/v2/agents/canary-first-command-")) return response;
      if (path.endsWith("/history")) {
        const { messages } = await response.json() as { messages: unknown[] };
        return Response.json({ messages: [
          { runId: "run", role: "assistant", content: { stopReason, toolCalls: [first] } },
          ...(dispatched ? [{ runId: "run", role: "tool", content: {
            toolCallId: first.id, toolName: first.name, isError: true, text: "command failed",
          } }] : []),
          ...messages,
        ] });
      }
      if (dispatched && path.endsWith("/runs")) {
        const run = await response.json() as { toolCalls: unknown[] };
        return Response.json({ ...run, toolCalls: [{ ...first, ok: false }, ...run.toolCalls] });
      }
      return response;
    };
    const results = await canary.runCanary(env, call, QUARTER_PAST);
    const check = results.find(r => r.check === "first_command")!;
    assert.equal(check.ok, passes);
    assert.equal(check.code, passes ? undefined : "tool_failed");
    assert.equal(sent.length, passes ? 0 : 1);
    if (passes) assert.equal(check.speed?.firstToolMs, 4_000);
    if (dispatched) assert.equal(check.diagnostics?.toolCalls[0]?.output, "command failed");
  });
}

for (const [scenario, code] of [
  ["nested bash", undefined],
  ["nested bash after retry", undefined],
  ["nested completion first", undefined],
  ["overlapping calls", undefined],
  ["isolate only", "tool_failed"],
  ["other parent", "tool_failed"],
  ["failed codemode", "tool_failed"],
  ["failed nested bash", "tool_failed"],
  ["wrong nested output", "tool_failed"],
  ["missing boot", "speed_missing"],
  ["formatted answer", undefined],
  ["wrong answer", "bad_answer"],
  ["failed direct bash", "tool_failed"],
  ["wrong direct output", "tool_failed"],
  ["timeout", "timeout"],
  ["history unavailable", "history_failed"],
  ["hourly wrapped bash", undefined],
  ["hourly stale result", "tool_failed"],
] as const) {
  test(`command verification: ${scenario}`, async () => {
    const hourly = scenario.startsWith("hourly");
    const { env, sent } = harness({ CANARY_FIRST_COMMAND_MINUTES: hourly ? "off" : "15" });
    const w = worker();
    let nonce = "";
    let reads = 0;
    const name = scenario.includes("direct") || scenario === "formatted answer" ? "bash" : "codemode";
    const ok = scenario !== "failed codemode" && scenario !== "failed direct bash";
    const parent = { id: "a", name, ok };
    const nested = { id: "inner", name: "bash", ok: scenario !== "failed nested bash" };
    const call = async (request: Request) => {
      const { pathname, search } = new URL(request.url);
      if (!pathname.startsWith(hourly ? "/v2/agents/canary-bash-" : "/v2/agents/canary-first-command-")) return w.call(request);
      if (pathname.endsWith("/history")) {
        assert.equal(search, hourly ? "?before=latest" : "");
        if (++reads === 1 && scenario === "history unavailable") {
          return Response.json({ error: { message: "history offline" } }, { status: 503 });
        }
        const bash = { name: "bash", status: "done", isError: !nested.ok,
          text: !nested.ok ? `error: ${KEY} ${"x".repeat(400)}` : scenario === "wrong nested output" ? "wrong" : nonce + "\n" };
        const nestedCalls = scenario === "isolate only" ? [] : scenario === "nested bash after retry"
          ? [{ ...bash, isError: true }, bash] : [bash];
        const overlap = scenario === "overlapping calls";
        return Response.json({ messages: [
          { runId: "run", role: "assistant", content: { toolCalls: overlap ? [parent, { id: "b", name: "read" }] : [parent] } },
          ...(overlap ? [{ runId: "run", role: "tool", content: { toolCallId: "b", toolName: "read" } }] : []),
          { runId: scenario === "hourly stale result" ? "old" : "run", role: "tool", content: {
            toolCallId: scenario === "other parent" ? "other" : "a", toolName: name, isError: !ok,
            text: scenario === "wrong direct output" ? "wrong" : nonce, nestedCalls,
          } },
        ] });
      }
      const response = await w.call(request);
      if (!pathname.endsWith("/runs")) return response;
      const run = await response.json() as { text: string; usage: { vmBootSource?: string } };
      nonce = run.text;
      if (scenario === "missing boot") delete run.usage.vmBootSource;
      const toolCalls = scenario === "overlapping calls" ? [{ id: "b", name: "read", ok: true }, parent]
        : ["nested completion first", "wrong nested output", "failed codemode"].includes(scenario) ? [nested, parent] : [parent];
      return Response.json({
        ...run, status: scenario === "timeout" ? "timeout" : "completed", toolCalls,
        text: scenario === "wrong answer" ? "wrong" : scenario === "formatted answer" ? "Output: `" + nonce + "`" : nonce,
      });
    };
    const results = await canary.runCanary(env, call, hourly ? ON_THE_HOUR : QUARTER_PAST);
    const check = results.find(r => r.check === (hourly ? "bash" : "first_command"))!;
    assert.equal(check.ok, !code, JSON.stringify(check));
    assert.equal(check.code, code);
    assert.equal(sent.length, code ? 1 : 0);
    if (!code && !hourly) assert.equal(check.speed!.firstToolMs, 4_000);
    const children = check.diagnostics?.toolCalls[0]?.nestedCalls;
    if (scenario === "history unavailable") {
      assert.equal(check.httpStatus, 503);
      assert.equal(reads, 2);
      assert.equal(children?.[0]?.output, nonce + "\n");
    }
    if (scenario === "isolate only") assert.deepEqual(children, []);
    if (scenario === "wrong nested output") assert.equal(children?.[0]?.output, "wrong");
    if (scenario === "failed nested bash") {
      assert.equal(children?.[0]?.name, "bash");
      assert.equal(children?.[0]?.status, "done");
      assert.equal(children?.[0]?.isError, true);
      assert.equal(children?.[0]?.output?.length, 300);
      assert.ok(!JSON.stringify(sent).includes("secretsecret"));
    }
  });
}

test("a failed first command alerts with redacted tool results and final text before cleanup", async () => {
  const { env, sent } = harness({ CANARY_FIRST_COMMAND_MINUTES: "15" });
  const w = worker();
  const methods: string[] = [];
  const call = async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (!path.startsWith("/v2/agents/canary-first-command-")) return w.call(request);
    methods.push(request.method);
    if (path.endsWith("/runs")) return Response.json({
      id: "run", status: "completed", text: `Failed. Bearer ${KEY}`,
      toolCalls: [{ id: "a", name: "bash", ok: false }, { id: "b", name: "tool_search", ok: true }],
    });
    if (path.endsWith("/history")) return Response.json({ messages: [
      { runId: "run", role: "assistant", content: { toolCalls: [{ id: "a", name: "bash" }, { id: "b", name: "tool_search" }] } },
      { runId: "run", role: "tool", content: { toolCallId: "b", toolName: "tool_search", text: "found bash" } },
      { runId: "run", role: "tool", content: { toolCallId: "a", toolName: "bash", isError: true, text: `error: ${KEY} ${"x".repeat(400)}` } },
    ] });
    return w.call(request);
  };
  const logged: string[] = [];
  const errors = console.error;
  console.error = (line: string) => logged.push(line);
  try { await canary.runCanary(env, call, QUARTER_PAST); } finally { console.error = errors; }
  assert.deepEqual(methods, ["PUT", "POST", "GET", "DELETE"]);
  const log = JSON.parse(logged[0]!);
  assert.equal(log.event, "ops_alert");
  assert.equal(log.eventType, "ops.canary_failed");
  assert.deepEqual(log.failed, JSON.parse(JSON.stringify(sent[0])).payload.failed);
  assert.equal(log.failed[0].code, "tool_failed");
  const { finalText, toolCalls } = log.failed[0].diagnostics;
  assert.match(finalText, /^Failed/);
  assert.match(toolCalls[0].output, /^error:/);
  assert.equal(toolCalls[0].output.length, 300);
  assert.equal(toolCalls[0].name, "bash");
  assert.equal(toolCalls[0].ok, false);
  assert.deepEqual(toolCalls[1], { name: "tool_search", ok: true, output: "found bash" });
  assert.ok(!JSON.stringify([sent, logged]).includes("secretsecret"));
});

test("the fresh-agent check runs every CANARY_FIRST_COMMAND_MINUTES; a bad value fails the check instead of being ignored", async () => {
  const due = canary.firstCommandDue;
  assert.equal(due(undefined, QUARTER_PAST), true, "every tick by default");
  assert.equal(due("30", QUARTER_PAST), false);
  assert.equal(due("30", Date.parse("2026-12-01T10:30:00Z")), true);
  assert.equal(due("60", ON_THE_HOUR), true);
  assert.equal(due("60", QUARTER_PAST), false);
  assert.equal(due("off", ON_THE_HOUR), false);
  assert.throws(() => due("10", ON_THE_HOUR), /must be 15, 30, 60 or off/);

  const { env, sent } = harness({ CANARY_FIRST_COMMAND_MINUTES: "5" });
  const results = await canary.runCanary(env, worker().call, QUARTER_PAST);
  const check = results.find((r) => r.check === "first_command")!;
  assert.equal(check.ok, false);
  assert.equal(check.code, "config_invalid");
  assert.equal(sent.length, 1, "it alerts");
});

test("the fresh-agent check fails when the run has no speed numbers, and still deletes the agent", async () => {
  const { env } = harness({ CANARY_FIRST_COMMAND_MINUTES: "15" });
  const requests: string[] = [];
  const w = worker();
  const call = async (request: Request) => {
    const url = new URL(request.url);
    requests.push(`${request.method} ${url.pathname}`);
    if (request.method === "POST" && url.pathname.startsWith("/v2/agents/canary-first-command-")) {
      const run = await (await w.call(request)).json() as object;
      return Response.json({ ...run, usage: { costUsd: 0.004 } });
    }
    return w.call(request);
  };
  const results = await canary.runCanary(env, call, QUARTER_PAST);
  const check = results.find((r) => r.check === "first_command")!;
  assert.equal(check.ok, false);
  assert.equal(check.code, "speed_missing");
  assert.ok(requests.some((r) => r.startsWith("DELETE /v2/agents/canary-first-command-")));
});
