import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { nodeSqlStorage } from "./helpers/node-sql.ts";
import { doStubUrl } from "./helpers/do-stub-hooks.ts";
import { test } from "node:test";
import { NO_VM_BOOT_SOURCE, recordCamelRunAnalytics, runSandboxSize } from "../worker/src/analytics.ts";
import { hasModelOutput, markFirstOutput, vmBootSourceOf } from "../worker/src/pi/run-speed.ts";
import type { Env } from "../worker/src/types.ts";

// canary.ts (sendOpsAlert) reaches TenantDO only to deliver without a queue; these tests always give a queue.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const tenant = doStubUrl("tenant", specifier, context.parentURL, "export function getTenantStub() { throw new Error('no DO in this test'); }");
    if (tenant) return { url: tenant, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const speed = await import("../worker/src/speed.ts");
hooks.deregister();

type DataPoint = { indexes: string[]; blobs: string[]; doubles: number[] };
const fixture = JSON.parse(readFileSync(new URL("./fixtures/speed/analytics-engine.json", import.meta.url), "utf8")) as {
  overall: Record<string, Record<string, string>>;
  grouped: Record<string, Array<Record<string, string>>>;
  canary: Array<Record<string, string>>;
};

function collector() {
  const points: DataPoint[] = [];
  return { analytics: { writeDataPoint: (p: DataPoint) => void points.push(p) } as unknown as AnalyticsEngineDataset, points };
}

/** A fake WAE SQL API answering from the fixture by the query's metric column and shape. */
function analyticsEngine(overrides: { status?: number } = {}) {
  const queries: Array<{ sql: string; auth: string | null; url: string }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const sql = String(init?.body);
    queries.push({ sql, auth: new Headers(init?.headers).get("authorization"), url: String(url) });
    if (overrides.status) return new Response("{\"errors\":[{\"message\":\"nope\"}]}", { status: overrides.status });
    if (sql.includes("canary_check")) return Response.json({ data: fixture.canary });
    const column = /quantileExactWeighted\(0\.5\)\((double\d+)/.exec(sql)![1]!;
    return Response.json({ data: sql.includes("GROUP BY") ? fixture.grouped[column] : [fixture.overall[column]] });
  }) as typeof fetch;
  return { fetchImpl, queries };
}

const baseEnv = (extra: Partial<Env> = {}) => ({ CF_ANALYTICS_API_TOKEN: "cf-analytics-token", ...extra }) as unknown as Env;

test("a fractional custom vCPU keeps its full size key in the speed breakdown", () => {
  const { analytics, points } = collector();
  const key = "custom:1.2345678901234567:24576:40000";
  recordCamelRunAnalytics(analytics, {
    event: "run_completed", tenantId: "tnt_1", agentId: "agt_1", runId: "run_1",
    vmMsByInstanceType: { [key]: 100 },
  });
  assert.equal(points[0]!.blobs[15], key);
});

test("a run event appends the speed columns after the existing layout", () => {
  const { analytics, points } = collector();
  recordCamelRunAnalytics(analytics, {
    event: "run_completed", tenantId: "tnt_1", agentId: "agt_1", runId: "run_1", model: "azure/gpt-6-luna",
    durationMs: 9_000, inputTokens: 10, outputTokens: 5, costUsd: 0.001, vmMs: 1_200, toolCallCount: 1, agentMs: 9_000,
    vmBootMs: 2_500, environmentWaitMs: 0, firstToolMs: 4_000, firstTokenMs: 900, vmBootSource: "image",
    vmMsByInstanceType: { "standard-1": 100, "standard-2": 1_100 },
  });
  const p = points[0]!;
  assert.equal(p.blobs.length, 16);
  assert.deepEqual(p.blobs.slice(0, 6), ["run_completed", "tnt_1", "agt_1", "run_1", "completed", "azure/gpt-6-luna"]);
  assert.deepEqual(p.blobs.slice(10), ["", "", "", "", "image", "standard-2"]);
  assert.equal(p.doubles.length, 15);
  assert.deepEqual(p.doubles.slice(0, 11), [9_000, 10, 5, 0, 0, 0.001, 1_200, 1, 0, 0, 9_000], "double1..11 unchanged");
  assert.deepEqual(p.doubles.slice(11), [2_500, 0, 4_000, 900]);
});

test("a run that never reached a tool or a token writes -1, and one with no command says none", () => {
  const { analytics, points } = collector();
  recordCamelRunAnalytics(analytics, { event: "run_failed", tenantId: "t", agentId: "a", runId: "r", errorCode: "model_error" });
  const p = points[0]!;
  assert.deepEqual(p.blobs.slice(14), [NO_VM_BOOT_SOURCE, ""]);
  assert.deepEqual(p.doubles.slice(11), [0, 0, -1, -1]);
});

test("other events keep their layout: stripe blobs, vm_boot phases, report flush counts", () => {
  const { analytics, points } = collector();
  recordCamelRunAnalytics(analytics, { event: "vm_boot", tenantId: "t", agentId: "a", runId: "vm", status: "cold", model: "image", durationMs: 1_000, phaseMs: [1, 2, 3] });
  recordCamelRunAnalytics(analytics, { event: "run_report_flush", tenantId: "t", agentId: "a", itemCount: 7 });
  recordCamelRunAnalytics(analytics, { event: "stripe_reversal_unmatched", tenantId: "t", agentId: "a", stripeWebhook: { eventType: "charge.refunded" } });
  assert.equal(points[0]!.blobs.length, 10);
  assert.deepEqual(points[0]!.doubles.slice(11), [1, 2, 3]);
  assert.deepEqual(points[1]!.doubles.slice(11), [7]);
  assert.equal(points[2]!.blobs.length, 14);
});

test("runSandboxSize is the size with the most VM time", () => {
  assert.equal(runSandboxSize(undefined), "");
  assert.equal(runSandboxSize({}), "");
  assert.equal(runSandboxSize({ "standard-2": 10, "standard-4": 50 }), "standard-4");
});

test("vmBootSourceOf: a cached session or a reused VM is warm, a fresh boot is image or snapshot, an unknown backend says so", () => {
  assert.equal(vmBootSourceOf(null, null), "warm");
  assert.equal(vmBootSourceOf({ reused: true }, { envKey: "e" }), "warm");
  assert.equal(vmBootSourceOf({ reused: false }, null), "image");
  assert.equal(vmBootSourceOf({ reused: false }, { envKey: "e", snapshotId: "s" }), "snapshot");
  assert.equal(vmBootSourceOf({}, null), "unknown");
});

test("markFirstOutput keeps the first mark and saves it immediately", () => {
  const sql = nodeSqlStorage();
  sql.exec("CREATE TABLE runs (id, status, usage_json); INSERT INTO runs VALUES ('r', 'running', '{}')");
  const saved = () => JSON.parse(sql.exec<{ usage_json: string }>("SELECT usage_json FROM runs").one().usage_json);
  const tracker = { runId: "r", agentSegStartedAt: 1_000, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0 } } as Parameters<typeof markFirstOutput>[1];
  markFirstOutput(sql, tracker, 1_900);
  assert.deepEqual(saved(), { firstTokenMs: 900 });
  markFirstOutput(sql, tracker, 5_000);
  assert.equal(tracker.usage.firstTokenMs, 900);
  delete tracker.usage.firstTokenMs;
  markFirstOutput(sql, tracker, 9_000);
  assert.equal(tracker.usage.firstTokenMs, 900, "the stored first mark wins even with a stale tracker");
  sql.db.close();
  assert.equal(hasModelOutput({ content: [] } as never), false);
  assert.equal(hasModelOutput({ content: [{ type: "text", text: "" }] } as never), false);
  assert.equal(hasModelOutput({ content: [{ type: "text", text: "h" }] } as never), true);
  assert.equal(hasModelOutput({ content: [{ type: "thinking", thinking: "", thinkingSignature: "sig" }] } as never), true);
  assert.equal(hasModelOutput({ content: [{ type: "toolCall", id: "c", name: "bash", arguments: {} }] } as never), true);
});

test("speedSql reads only rows with the speed columns, per metric", () => {
  const sql = speed.speedSql("first_tool", "'1' HOUR", true);
  assert.match(sql, /blob15 != ''/);
  assert.match(sql, /double14 >= 0/);
  assert.match(sql, /quantileExactWeighted\(0\.9\)\(double14, _sample_interval\)/);
  assert.match(sql, /GROUP BY boot_source, sandbox_size/);
  assert.match(sql, /INTERVAL '1' HOUR/);
  assert.match(speed.speedSql("boot", "'7' DAY", false), /blob15 IN \('image', 'snapshot', 'warm', 'unknown'\)/);
  assert.doesNotMatch(speed.speedSql("boot", "'7' DAY", false), /GROUP BY/);
});

test("the speed report: 1 h, 24 h and 7 d of boot, first tool and first token, overall and split, plus the canary", async () => {
  const ae = analyticsEngine();
  const report = await speed.buildSpeedReport(baseEnv(), ae.fetchImpl);
  assert.equal(report.available, true);
  if (!report.available) return;
  assert.equal(ae.queries.length, 21);
  assert.ok(ae.queries.every((q) => q.auth === "Bearer cf-analytics-token"));
  assert.deepEqual(Object.keys(report.windows), ["1h", "24h", "7d"]);
  const w = report.windows["24h"];
  assert.deepEqual(w.first_tool.all, { runs: 52, p50_ms: 4_200, p90_ms: 24_000, p99_ms: 61_000 });
  assert.deepEqual(w.boot.by_boot_source_and_size.map((g) => [g.boot_source, g.sandbox_size, g.runs, g.p90_ms]), [
    ["image", "standard-2", 22, 8_784], ["warm", "standard-2", 15, 0], ["snapshot", "standard-4", 3, 1_364],
  ]);
  assert.equal(w.first_token.all.p50_ms, 900);
  assert.deepEqual(w.canary_create_to_first_command, { runs: 4, p50_ms: 9_100, p90_ms: 12_000, p99_ms: 12_000, failed: 1 });
  assert.deepEqual(report.alert, { first_tool_p90_threshold_ms: 20_000, min_runs: 5 });
});

test("without the token, or when Analytics Engine fails, the report says why; the endpoint answers 503 analytics_unavailable", async () => {
  const none = await speed.buildSpeedReport({} as Env, analyticsEngine().fetchImpl);
  assert.deepEqual(none, { available: false, reason: "CF_ANALYTICS_API_TOKEN is not set" });
  const failing = await speed.buildSpeedReport(baseEnv(), analyticsEngine({ status: 401 }).fetchImpl);
  assert.deepEqual(failing, { available: false, reason: "Analytics Engine answered HTTP 401" });
  await assert.rejects(speed.speedReportOrThrow({} as Env), (err: { status?: number; code?: string }) => err.status === 503 && err.code === "analytics_unavailable");
  const bad = await speed.buildSpeedReport(baseEnv({ SPEED_ALERT_FIRST_TOOL_P90_MS: "fast" }), analyticsEngine().fetchImpl);
  assert.equal(bad.available, false, "a bad setting is reported, not replaced by the default");
});

test("the health check judges the last hour's p90 against the threshold", async () => {
  const report = await speed.buildSpeedReport(baseEnv(), analyticsEngine().fetchImpl);
  const over = speed.speedCheck(report);
  assert.equal(over.status, "bad");
  assert.equal(over.value, "24.0 s");
  const calm = speed.speedCheck(await speed.buildSpeedReport(baseEnv({ SPEED_ALERT_FIRST_TOOL_P90_MS: "30000" }), analyticsEngine().fetchImpl));
  assert.equal(calm.status, "ok");
  const few = speed.speedCheck(await speed.buildSpeedReport(baseEnv({ SPEED_ALERT_MIN_RUNS: "100" }), analyticsEngine().fetchImpl));
  assert.equal(few.status, "info");
  assert.equal(speed.speedCheck({ available: false, reason: "CF_ANALYTICS_API_TOKEN is not set" }).status, "warn");
});

test("the hourly alert pages once when p90 time to first tool is over the threshold, with the split", async () => {
  const sent: Array<{ eventType: string; eventId: string; payload: Record<string, unknown> }> = [];
  const env = baseEnv({ OPS_ABUSE_ALERT_TENANT_ID: "tnt_ops", EVENTS_QUEUE: { send: async (m: never) => void sent.push(m) } as never });
  const errors: string[] = [];
  const original = console.error;
  console.error = (line: string) => void errors.push(line);
  try {
    const ae = analyticsEngine();
    const out = await speed.checkSpeedAlert(env, Date.parse("2026-12-04T10:00:00Z"), ae.fetchImpl);
    assert.deepEqual(out, { status: "alerted", runs: 52, p90Ms: 24_000, thresholdMs: 20_000 });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.eventType, "ops.speed_alert");
    assert.equal(sent[0]!.eventId, "speed:2026-12-04T10");
    assert.equal(sent[0]!.payload.threshold_ms, 20_000);
    assert.equal((sent[0]!.payload.by_boot_source_and_size as unknown[]).length, 3);
    assert.ok(ae.queries.every((q) => /INTERVAL '1' HOUR/.test(q.sql)));

    assert.equal((await speed.checkSpeedAlert(baseEnv({ SPEED_ALERT_FIRST_TOOL_P90_MS: "30000" }), 0, analyticsEngine().fetchImpl)).status, "ok");
    assert.equal((await speed.checkSpeedAlert(baseEnv({ SPEED_ALERT_MIN_RUNS: "60" }), 0, analyticsEngine().fetchImpl)).status, "too_few_runs");
    assert.deepEqual(await speed.checkSpeedAlert({} as Env, 0, analyticsEngine().fetchImpl), { status: "skipped", reason: "CF_ANALYTICS_API_TOKEN is not set" });
    const bad = await speed.checkSpeedAlert(baseEnv({ SPEED_ALERT_MIN_RUNS: "0" }), 0, analyticsEngine().fetchImpl);
    assert.equal(bad.status, "skipped");
    assert.match(errors.join("\n"), /speed_alert_failed.*SPEED_ALERT_MIN_RUNS/);
  } finally {
    console.error = original;
  }
  assert.equal(sent.length, 1, "only the over-threshold hour paged");
});

test("first output excludes parked time without changing metering", () => {
  const sql = nodeSqlStorage();
  sql.exec("CREATE TABLE runs (id, status, usage_json); INSERT INTO runs VALUES ('r', 'running', '{}')");
  const resumed = 28 * 86400000;
  const tracker = { runId: "r", agentSegStartedAt: resumed,
    usage: { agentMs: 1571, inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0 } } as Parameters<typeof markFirstOutput>[1];
  markFirstOutput(sql, tracker, resumed + 29);
  assert.equal(tracker.usage.firstTokenMs, 1600);
  assert.equal(tracker.usage.agentMs, 1571);
  sql.db.close();
});
