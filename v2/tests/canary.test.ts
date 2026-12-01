import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { Env } from "../worker/src/types.ts";

// webhooks.ts reaches TenantDO only to deliver without a queue; these tests always give a queue.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./tenant-do.ts" && context.parentURL?.includes("/worker/src/")) {
      return { url: `data:text/javascript,${encodeURIComponent("export function getTenantStub() { throw new Error('no DO in this test'); }")}`, shortCircuit: true };
    }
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
  const call = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const body = request.method === "GET" || request.method === "DELETE" ? null : await request.json() as Record<string, unknown>;
    requests.push({ method: request.method, path: url.pathname, body, auth: request.headers.get("authorization") });
    const route = `${request.method} ${url.pathname}`;
    const failing = fail[route] ?? (body?.model ? fail[`${route} ${String(body.model)}`] : undefined);
    if (failing) return failing();
    if (route === "POST /v2/runs") return Response.json({ status: "completed", text: "OK", usage: { costUsd: 0.0001 } });
    if (route === "POST /v2/decisions") return Response.json({ choice: "billing", costUsd: 0.00005 });
    if (request.method === "PUT" && url.pathname.startsWith("/v2/agents/")) return Response.json({ id: "agt_1", created: false });
    if (route === "POST /v2/agents/canary-web-search/runs") {
      return Response.json({ status: "completed", text: "https://developers.cloudflare.com/workers/", toolCalls: [{ name: "web_search", ok: true }], usage: { costUsd: 0.006 } });
    }
    if (route === "POST /v2/agents/canary-bash/runs") {
      const nonce = /echo (\S+)`/.exec(String(body!.prompt))![1];
      return Response.json({ status: "completed", text: nonce, toolCalls: [{ name: "bash", ok: true }], usage: { costUsd: 0.004 } });
    }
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
  const put = w.requests.find((r) => r.method === "PUT" && r.path === "/v2/agents/canary-bash")!;
  assert.deepEqual(put.body!.builtins, ["bash"]);
  assert.equal(put.body!.model, canary.CANARY_AGENT_MODEL);
  const run = w.requests.find((r) => r.path === "/v2/agents/canary-bash/runs")!;
  assert.equal(run.body!.wait, true);
  assert.ok(Number(run.body!.spendLimitUsd) <= 0.05);
  assert.deepEqual(w.requests.find((r) => r.method === "POST" && r.path === "/anthropic/v1/agents")!.body!.model, canary.CANARY_CLAUDE_MODEL);
  assert.ok(!w.requests.some((r) => r.method === "POST" && r.path === "/anthropic/v1/environments"), "the environment is reused");
  assert.ok(w.requests.some((r) => r.method === "DELETE" && r.path === "/anthropic/v1/sessions/sesn_1"), "the session is cleaned up");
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

test("without CANARY_TENANT_KEY the canary does nothing; without the ops tenant an alert is only logged", async () => {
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
