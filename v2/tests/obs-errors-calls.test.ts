import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { z } from "zod";
import { CamelRun } from "../sdk/src/index.ts";
import { recordCamelRunAnalytics } from "../worker/src/analytics.ts";
import { observabilityToolSchemas } from "../worker/src/hosted-mcp-observability.ts";
import { OBS_FLUSH_BATCH_SIZE, ObsCaptureCoordinator, drainAgentObsRecords, ensureObsPendingSchema, finalizeRunObsRecords } from "../worker/src/observability/call-capture.ts";
import { buildIssueKey, extractToolErrorCode, normalizeError } from "../worker/src/observability/error-normalizer.ts";
import { parseIssuesQuery, queryIssues, type IssuesQueryInput } from "../worker/src/observability/issues.ts";
import { buildCallRecord, buildErrorRecord, callRecordId, errorRecordId, type CallAnalyticsRecord, type ErrorAnalyticsRecord, type ObsOutboxEnvelope } from "../worker/src/observability/records.ts";
import { drainObsOutbox, enqueueObsRecords, ensureObsOutboxSchema, readObsDeliveryCoverage, resolveActorUserIdSync } from "../worker/src/tenant/obs-outbox.ts";
import type { Tenant } from "../worker/src/tenant/context.ts";
import { until } from "./helpers/run-report.ts";
import { startBasinSqlStandin } from "./helpers/basin-sql-standin.ts";
import { createMcpClient } from "./helpers/mcp-client.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";
import { startTestWorker, waitForWorkerHealth } from "./helpers/test-worker.ts";

type Tools = typeof import("../worker/src/pi/codemode.d.ts").tools;
type Exact<A, B> = [A, keyof A] extends [B, keyof B] ? [B, keyof B] extends [A, keyof A] ? true : false : false;
const _issuesParity: Exact<z.input<typeof observabilityToolSchemas.query_issues>, IssuesQueryInput> = true;
const _issuesCodemodeArg: Exact<Parameters<Tools["query_issues"]>[0], IssuesQueryInput> = true;
void _issuesParity;
void _issuesCodemodeArg;

function makeTenantContext(sql: SqlStorage, overrides: Partial<Tenant["env"]> = {}): Tenant {
  const scheduled: Array<{ id: string; at: number }> = [];
  return {
    ctx: {
      storage: { sql },
      waitUntil() {},
      id: { toString: () => "do_t1" },
    } as unknown as DurableObjectState,
    env: {
      ANALYTICS_PIPELINE_ENABLED: "true",
      ...overrides,
    } as Tenant["env"],
    alarmJobs: {
      push: async (job: { id: string; time: number }) => { scheduled.push({ id: job.id, at: job.time }); },
      get: () => undefined,
      dueAt: () => undefined,
      rearm: async () => {},
    } as unknown as Tenant["alarmJobs"],
    schemaReady: true,
    mayHaveAdmissionQueue: false,
    runningJobs: new Map(),
    profileLoaded: false,
    profile: null,
    statelessAdmissionWaiters: new Map(),
    statelessAdmissionFailures: new Map(),
  } as unknown as Tenant;
}

test("normalizeError classifies all six layers without misrouting model/tool rate limits", () => {
  const api = normalizeError({ code: "invalid_request", message: "bad input", httpStatus: 400 });
  assert.deepEqual({ layer: api.layer, category: api.category, retryable: api.retryable }, { layer: "api", category: "validation", retryable: false });

  const adm = normalizeError({ code: "admission_queue_full", message: "queue full" });
  assert.equal(adm.layer, "admission");
  assert.equal(adm.category, "admission_queue");
  assert.equal(adm.retryable, true);

  const budget = normalizeError({ code: "insufficient_credits", message: "no funds" });
  assert.equal(budget.layer, "admission");
  assert.equal(budget.category, "quota_or_budget");

  const modelRate = normalizeError({ source: "model", code: "rate_limited", message: "429 too many requests" });
  assert.equal(modelRate.layer, "model");
  assert.equal(modelRate.category, "rate_limit");
  assert.equal(modelRate.retryable, true);

  const modelCtx = normalizeError({ source: "model", message: "maximum context length exceeded" });
  assert.equal(modelCtx.layer, "model");
  assert.equal(modelCtx.category, "context_length");

  const tool = normalizeError({ source: "tool", toolName: "bash", message: "camelfs_timeout: command timed out" });
  assert.equal(tool.layer, "tool");
  assert.equal(tool.rawCode, "camelfs_timeout");
  assert.equal(buildIssueKey(tool, "bash"), "tool:timeout:bash");
  assert.equal(extractToolErrorCode("browser_not_configured: no browser"), "browser_not_configured");

  const harness = normalizeError({ source: "harness", code: "output_schema_invalid", message: "schema failed" });
  assert.equal(harness.layer, "harness");
  assert.equal(harness.category, "validation");

  const delivery = normalizeError({ code: "event_dead_lettered", message: "dlq" });
  assert.equal(delivery.layer, "delivery");
  assert.equal(delivery.category, "delivery_failed");
});

test("record builders default attempt=1, avoid ID collisions, and respect cost_status", () => {
  const id1 = callRecordId("t:1", "r", "c");
  const id2 = callRecordId("t", "1:r", "c");
  assert.notEqual(id1, id2);
  assert.notEqual(errorRecordId("t:1", "call", "c"), errorRecordId("t", "1:call", "c"));

  const call = buildCallRecord({ call_kind: "model", tenant_id: "t1", run_id: "r1", call_id: "r1:m:1", cost_status: "pending", cost_usd: 0, cost_estimate_usd: 0.02 });
  assert.equal(call.attempt, 1);
  assert.equal(call.cost_status, "pending");
  assert.equal(call.cost_estimate_usd, 0.02);

  const err = buildErrorRecord({ source: "run", source_id: "r1", tenant_id: "t1", run_id: "r1", recovered: true, run_status: "completed" });
  assert.equal(err.recovered, true);
  assert.equal(err.run_status, "completed");
});

function captureFixture(calls: boolean, errors: boolean, enabled = true) {
  const sql = nodeSqlStorage();
  ensureObsPendingSchema(sql);
  const delivered: string[] = [];
  const pipeline = { async send(batch: { record_id: string }[]) { delivered.push(...batch.map(r => r.record_id)); } };
  const tenant = makeTenantContext(nodeSqlStorage(), {
    ANALYTICS_PIPELINE_ENABLED: String(enabled),
    ANALYTICS_CALLS_PIPELINE: calls ? pipeline : undefined,
    ANALYTICS_ERRORS_PIPELINE: errors ? pipeline : undefined,
  });
  const env = { ...tenant.env, TENANT_DO: {
    idFromName: (id: string) => id,
    get: () => ({ enqueueObsRecords: (rows: ObsOutboxEnvelope[]) => enqueueObsRecords(tenant, rows, { flushNow: true }) }),
  } as unknown as Tenant["env"]["TENANT_DO"] };
  const ctx = { tenantId: "t1", agentId: "a1", runId: "r1", actor: "", configHash: "", definitionSlug: "", billingMode: "byok", byok: true };
  const coordinator = new ObsCaptureCoordinator({ sql, env, getRunContext: () => ctx });
  coordinator.onBeforeRequest(1);
  coordinator.onAfterResponse({ stopReason: "error", errorMessage: "model error" } as AssistantMessage, 1);
  finalizeRunObsRecords(sql, env, { ...ctx, status: "completed" });
  // Terminal failures without a matching call also go through the errors gate.
  finalizeRunObsRecords(sql, env, { ...ctx, runId: "r2", status: "failed", errorCode: "run_failed" });
  const pending = () => sql.exec<{ stream: string; record_id: string }>(
    "SELECT stream, record_id FROM obs_pending_records ORDER BY id").toArray();
  const drain = (now?: number) => drainAgentObsRecords({ sql, env, tenantId: ctx.tenantId, now });
  return { pending, drain, delivered, tenant, sql, env };
}

test("AgentDO stages and delivers only bound streams, including call and terminal errors", async () => {
  for (const [calls, errors, enabled] of [
    [false, false, true], [true, false, true], [false, true, true], [true, true, true], [true, true, false],
  ]) {
    const { pending, drain, delivered } = captureFixture(calls, errors, enabled);
    const staged = pending();
    assert.deepEqual(staged.map(r => r.stream), [
      ...(enabled && calls ? ["calls"] : []), ...(enabled && errors ? ["errors", "errors"] : []),
    ]);
    assert.equal(await drain(), null);
    assert.deepEqual(delivered, staged.map(r => r.record_id));
    assert.deepEqual(pending(), []);
  }
});

test("AgentDO retries only the stream an older TenantDO skipped", async () => {
  const { pending, drain, delivered, tenant } = captureFixture(true, true);
  const staged = pending();
  const errors = tenant.env.ANALYTICS_ERRORS_PIPELINE;
  tenant.env.ANALYTICS_ERRORS_PIPELINE = undefined;
  const retry = await drain();
  assert.ok(retry !== null);
  assert.deepEqual(pending(), staged.filter(r => r.stream === "errors"));
  assert.deepEqual(delivered, [staged[0]!.record_id]);
  tenant.env.ANALYTICS_ERRORS_PIPELINE = errors;
  assert.equal(await drain(retry), null);
  assert.deepEqual(delivered, staged.map(r => r.record_id));
  assert.deepEqual(pending(), []);
});

test("V2-L79: an unbound TenantDO can skip both streams for two hours without losing a record", async () => {
  const { pending, drain, delivered, tenant, sql, env } = captureFixture(true, true);
  const start = Date.now();
  tenant.env.ANALYTICS_CALLS_PIPELINE = tenant.env.ANALYTICS_ERRORS_PIPELINE = undefined;
  const staged = pending();
  const changes = () => sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
  const interval = 10 * 60_000;
  for (let i = 0; i < 12; i++) {
    const now = start + i * interval;
    const before = changes();
    assert.equal(await drain(now), now + interval);
    assert.equal(changes() - before, 2, "one deadline per skipped stream");
    assert.equal(await drain(now + 1), now + interval);
    assert.equal(changes() - before, 2, "an early wake writes nothing");
    assert.deepEqual(pending(), staged);
    assert.equal(sql.exec("SELECT attempts FROM obs_pending_records WHERE attempts != 0").toArray().length, 0);
  }
  assert.deepEqual(delivered, []);
  tenant.env.ANALYTICS_CALLS_PIPELINE = env.ANALYTICS_CALLS_PIPELINE;
  tenant.env.ANALYTICS_ERRORS_PIPELINE = env.ANALYTICS_ERRORS_PIPELINE;
  assert.equal(await drain(start + 2 * 3600_000), null);
  assert.deepEqual(delivered, staged.map(r => r.record_id));
  assert.deepEqual(pending(), []);
});

test("a full batch of skipped calls does not delay errors or rewrite the backlog", async () => {
  const { pending, drain, delivered, tenant, sql, env } = captureFixture(true, true);
  const now = Date.now();
  tenant.env.ANALYTICS_CALLS_PIPELINE = undefined;
  for (let i = 0; i < OBS_FLUSH_BATCH_SIZE; i++) {
    const call = buildCallRecord({ tenant_id: "t1", call_id: String(i), call_kind: "model" });
    sql.exec(`INSERT INTO obs_pending_records (stream, record_id, payload_json, created_at, next_attempt_at)
      VALUES ('calls', ?, ?, ?, 0)`, call.record_id, JSON.stringify(call), now);
  }
  const changes = () => sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
  const before = changes();
  const next = await drain(now);
  assert.ok(next !== null && next <= now, "the healthy stream is due immediately");
  assert.equal(changes() - before, 1);
  assert.deepEqual(delivered, []);
  const retry = await drain(now + 1000);
  assert.ok(retry !== null && retry > now + 1000);
  assert.equal(delivered.length, 2);
  assert.equal(pending().length, OBS_FLUSH_BATCH_SIZE + 1);
  tenant.env.ANALYTICS_CALLS_PIPELINE = env.ANALYTICS_CALLS_PIPELINE;
  const remaining = await drain(retry);
  assert.ok(remaining !== null && remaining <= retry);
  assert.equal(await drain(retry + 1000), null);
  assert.equal(delivered.length, OBS_FLUSH_BATCH_SIZE + 3);
  assert.equal(new Set(delivered).size, OBS_FLUSH_BATCH_SIZE + 3);
});

test("a skipped stream shares its deadline with new records and expires only week-old skips", async () => {
  const { pending, drain, tenant, sql } = captureFixture(true, false);
  const now = Date.now();
  tenant.env.ANALYTICS_CALLS_PIPELINE = undefined;
  const retry = await drain(now);
  assert.ok(retry !== null);
  const later = buildCallRecord({ tenant_id: "t1", call_id: "later", call_kind: "model" });
  const week = 7 * 86_400_000;
  sql.exec(`INSERT INTO obs_pending_records (stream, record_id, payload_json, created_at, next_attempt_at)
    VALUES ('calls', ?, ?, ?, ?)`, later.record_id, JSON.stringify(later), now + 1, now + 1);
  assert.equal(await drain(now + 1), retry);
  assert.equal(pending().length, 2);
  assert.ok(await drain(now + week));
  assert.deepEqual(pending().map(r => r.record_id), [later.record_id]);
  assert.equal(await drain(now + week + 10 * 60_000), null);
  assert.deepEqual(pending(), []);
});

test("AgentDO drops after 12 genuine RPC failures even with intervening skips", async () => {
  const { pending, drain, tenant, env } = captureFixture(true, false);
  const original = env.TENANT_DO;
  const failing = { ...original, get: () => ({
    async enqueueObsRecords() { throw new Error("tenant unavailable"); },
  }) } as unknown as typeof original;
  let now = Date.now();
  env.TENANT_DO = failing;
  for (let i = 1; i <= 11; i++) {
    const next = await drain(now);
    assert.ok(next !== null && next > now);
    assert.equal(pending().length, 1);
    now = next;
  }
  env.TENANT_DO = original;
  tenant.env.ANALYTICS_CALLS_PIPELINE = undefined;
  const retry = await drain(now);
  assert.ok(retry !== null && retry > now);
  assert.equal(pending().length, 1);
  env.TENANT_DO = failing;
  assert.equal(await drain(retry), null);
  assert.deepEqual(pending(), []);
});

test("TenantDO still counts and drops a pipeline send that fails 12 times", async () => {
  const { drain, tenant, pending } = captureFixture(true, false);
  tenant.env.ANALYTICS_CALLS_PIPELINE = { async send() { throw new Error("pipeline unavailable"); } };
  assert.equal(await drain(), null);
  assert.deepEqual(pending(), [], "TenantDO accepted the handoff");
  for (let attempt = 2; attempt <= 12; attempt++) {
    const { streams: { calls } } = readObsDeliveryCoverage(tenant);
    assert.equal(calls.failedCount, attempt - 1);
    assert.equal(calls.queueDepth, 1);
    assert.equal(calls.droppedCount, 0);
    await drainObsOutbox(tenant, { now: Date.now() + attempt * 3600_000 });
  }
  const { streams: { calls } } = readObsDeliveryCoverage(tenant);
  assert.equal(calls.failedCount, 12);
  assert.equal(calls.queueDepth, 0);
  assert.equal(calls.droppedCount, 1);
});

test("overlapping AgentDO drains hand each record to TenantDO once", async () => {
  const { pending, drain, delivered } = captureFixture(true, true);
  const staged = pending();
  assert.deepEqual(await Promise.all([drain(), drain()]), [null, null]);
  assert.deepEqual(delivered, staged.map(r => r.record_id));
  assert.deepEqual(pending(), []);
});

test("ObsCaptureCoordinator captures inner retries, nested tools, billing status, and recovery finalization", () => {
  const sql = nodeSqlStorage();
  ensureObsPendingSchema(sql);
  let byok = false;
  const ctx = () => ({
    runId: "run_1",
    tenantId: "t_1",
    agentId: "agt_1",
    actor: "alice",
    definitionSlug: "helper",
    configHash: "abc123",
    billingMode: byok ? "byok" : "platform",
    byok,
  });
  const env = { ANALYTICS_PIPELINE_ENABLED: "true", ANALYTICS_CALLS_PIPELINE: { async send() {} }, ANALYTICS_ERRORS_PIPELINE: { async send() {} } };
  const coord = new ObsCaptureCoordinator({ sql, env, getRunContext: ctx });

  // Inner retry attempt 1 fails with carried cost $0.01 and 100 input tokens, then final response reports carried totals (250 in, $0.03 total -> delta 150 in, $0.02).
  coord.onBeforeRequest(1, 1000);
  coord.recordModelRetryAttempt({
    reason: "poisoned_image",
    provider: "openrouter",
    model: "anthropic/claude-sonnet",
    attempt: 1,
    startedAt: 1000,
    endedAt: 1100,
    errorMessage: "invalid image data",
    inputTokens: 100,
    outputTokens: 5,
    costUsd: 0.01,
    costEstimateUsd: 0.01,
    costStatus: "estimated",
  });
  const msg = {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: "openai-completions",
    provider: "openrouter",
    model: "anthropic/claude-sonnet",
    usage: { input: 250, output: 25, cacheRead: 0, cacheWrite: 0, totalTokens: 275, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.03 } },
    stopReason: "stop",
    timestamp: 1200,
  } as unknown as AssistantMessage;
  coord.onAfterResponse(msg, 1, 1200);
  coord.recordModelBilling({ costUsd: 0, costEstimateUsd: 0.03, costStatus: "pending" });

  // Nested codemode tool call failing and then run still completing -> recovered error!
  coord.onBeforeTool({ id: "tc_child", name: "web_search", arguments: {}, parent: { callId: "tc_codemode", name: "codemode" } } as never, 1210);
  coord.onToolCost("tc_child", 0.005);
  coord.onAfterTool(
    { id: "tc_child", name: "web_search", arguments: {}, parent: { callId: "tc_codemode", name: "codemode" } } as never,
    { output: [{ type: "text", text: "search_timeout: timed out" }], isError: true },
    1250,
  );

  finalizeRunObsRecords(sql, env, {
    tenantId: "t_1", agentId: "agt_1", runId: "run_1", status: "completed", model: "openrouter/anthropic/claude-sonnet", actor: "alice",
  });

  const rows = sql.exec<{ stream: string; payload_json: string; ready: number }>("SELECT stream, payload_json, ready FROM obs_pending_records ORDER BY id").toArray();
  const calls = rows.filter((r) => r.stream === "calls").map((r) => JSON.parse(r.payload_json) as CallAnalyticsRecord);
  const errors = rows.filter((r) => r.stream === "errors").map((r) => JSON.parse(r.payload_json) as ErrorAnalyticsRecord);
  assert.equal(calls.length, 3);
  assert.equal(calls[0]!.attempt, 1);
  assert.equal(calls[0]!.ok, false);
  assert.equal(calls[1]!.attempt, 2);
  assert.equal(calls[1]!.retry_of, calls[0]!.call_id);
  assert.equal(calls[1]!.input_tokens, 150);
  assert.equal(calls[1]!.cost_status, "pending");
  assert.equal(calls[1]!.cost_usd, 0);
  assert.ok(Math.abs(calls[1]!.cost_estimate_usd - 0.02) < 1e-6);
  assert.equal(calls[2]!.parent_call_id, "tc_codemode");
  assert.equal(calls[2]!.cost_usd, 0.005);
  assert.equal(calls[2]!.cost_status, "billed");
  assert.equal(errors.length, 2);
  assert.ok(errors.every((e) => e.recovered === true && e.run_status === "completed"));
  assert.ok(rows.filter((r) => r.stream === "errors").every((r) => r.ready === 1));

  // Sequence avoids ID collision even if drained before another run call.
  sql.exec("DELETE FROM obs_pending_records");
  byok = true;
  coord.onBeforeRequest(2, 2000);
  coord.onAfterResponse({ ...msg, usage: { ...msg.usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } } } as AssistantMessage, 2, 2050);
  const nextCall = JSON.parse(sql.exec<{ payload_json: string }>("SELECT payload_json FROM obs_pending_records").one().payload_json) as CallAnalyticsRecord;
  assert.notEqual(nextCall.call_id, calls[0]!.call_id);
  assert.equal(nextCall.cost_usd, 0);
  assert.equal(nextCall.cost_status, "free");
});

test("Tenant obs-outbox resolves user_id aliases, deduplicates, retries with backoff, tracks drops & coverage", async () => {
  const sql = nodeSqlStorage();
  ensureObsOutboxSchema(sql);
  sql.exec("INSERT INTO obs_user_aliases (actor, user_id, linked_at) VALUES (?, ?, ?)", "actor-1", "user-canonical-1", 100);
  assert.equal(resolveActorUserIdSync(sql, "actor-1"), "user-canonical-1");
  assert.equal(resolveActorUserIdSync(sql, "actor-2"), "actor-2");

  const sentCalls: CallAnalyticsRecord[] = [];
  let shouldFail = true;
  const tenant = makeTenantContext(sql, {
    ANALYTICS_CALLS_PIPELINE: {
      async send(batch: CallAnalyticsRecord[]) {
        if (shouldFail) throw new Error("pipeline temporarily down");
        sentCalls.push(...batch);
      },
    } as never,
    ANALYTICS_ERRORS_PIPELINE: { async send() {} } as never,
    ANALYTICS_PIPELINE: { async send() {} } as never,
  });

  const rec = buildCallRecord({ call_kind: "tool", tenant_id: "t1", run_id: "r1", call_id: "c1", tool_name: "bash", actor: "actor-1", ok: true, cost_status: "free" });
  const res1 = await enqueueObsRecords(tenant, [{ stream: "calls", record: rec }], { now: 1_000 });
  assert.deepEqual(res1, { enqueued: 1, deduplicated: 0, dropped: 0 });
  // Input record wasn't mutated in place.
  assert.equal(rec.user_id, "");
  // Duplicate record_id is deduplicated cleanly.
  const res2 = await enqueueObsRecords(tenant, [{ stream: "calls", record: rec }], { now: 1_005 });
  assert.deepEqual(res2, { enqueued: 0, deduplicated: 1, dropped: 0 });

  // Attempt 1 fails -> schedules backoff in the future.
  const nextAt = await drainObsOutbox(tenant, { now: 1_010 });
  assert.ok(nextAt !== null && nextAt > 1_010);
  assert.equal(sentCalls.length, 0);
  const midCov = readObsDeliveryCoverage(tenant, { now: 2_000 });
  assert.equal(midCov.failedCount, 1);
  assert.equal(midCov.queueDepth, 1);
  assert.equal(midCov.freshnessLagMs, 1_000);

  // Recovery delivers batch with resolved user_id.
  shouldFail = false;
  const doneAt = await drainObsOutbox(tenant, { now: nextAt + 1 });
  assert.equal(doneAt, null);
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0]!.user_id, "user-canonical-1");
  const endCov = readObsDeliveryCoverage(tenant, { now: nextAt + 10 });
  assert.equal(endCov.sentCount, 1);
  assert.equal(endCov.queueDepth, 0);
  assert.equal(endCov.freshnessLagMs, 0);
});

test("analytics.ts sends failed ANALYTICS_PIPELINE run points to TenantDO outbox fallback", async () => {
  const enqueued: unknown[] = [];
  const sinks = {
    ANALYTICS: { writeDataPoint() {} },
    ANALYTICS_PIPELINE_ENABLED: "true",
    ANALYTICS_PIPELINE: {
      send() {
        return Promise.reject(new Error("stream failure for Bearer tok_secret"));
      },
    },
    TENANT_DO: {
      idFromName: (name: string) => name,
      get: () => ({
        async enqueueObsRecords(records: unknown[]) {
          enqueued.push(...records);
          return { enqueued: records.length, deduplicated: 0, dropped: 0 };
        },
      }),
    },
  };
  recordCamelRunAnalytics(sinks as never, {
    event: "run_failed",
    tenantId: "t_fallback",
    agentId: "a1",
    runId: "r1",
    errorCode: "model_error",
    model: "mock/default",
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(enqueued.length, 2);
});

test("parseIssuesQuery enforces half-open bounds and strict enum/integer validation", () => {
  const parsed = parseIssuesQuery({ layer: "tool", tool: "bash", recovered: "false", since: "2026-12-01", until: "2026-12-08", limit: 25 }, Date.UTC(2026, 11, 10));
  assert.equal(parsed.limit, 25);
  assert.equal(parsed.recovered, "false");
  for (const bad of [
    { layer: "bogus" },
    { actor: "\\' OR TRUE --" },
    { userId: "bob\\" },
    { model: "a\0b" },
    { recovered: "yes" },
    { since: "2026-12-08", until: "2026-12-08" },
    { since: "2026-12-09", until: "2026-12-08" },
    { limit: 201 },
    { offset: -1 },
    { unknownKey: "x" },
  ] as Array<Record<string, string | number | undefined>>) {
    assert.throws(() => parseIssuesQuery(bad));
  }
});

test("issue coverage uses tenant Iceberg history, counts distinct failed runs and keeps OAuth summaries private", async t => {
  const authToken = crypto.randomUUID();
  const basin = await startBasinSqlStandin({ authToken });
  t.after(() => basin.close());
  const env = { BASIN_SQL_ENDPOINT: basin.url, BASIN_SQL_WAREHOUSE: basin.warehouse, BASIN_SQL_AUTH_TOKEN: authToken };
  const ts = new Date(1000).toISOString();
  const actor = "O'Hare";
  const record = {
    tenant_id: "tenant_a", issue_key: "admission:quota_or_budget", layer: "admission",
    category: "quota_or_budget", actor, run_id: "r", run_status: "failed", ts, error_summary: "Spend exceeded ($1.50)",
  };
  basin.ingestErrors([
    buildErrorRecord({ ...record, record_id: "first" }),
    buildErrorRecord({ ...record, record_id: "retry" }),
    buildErrorRecord({ ...record, record_id: "refusal", run_id: "other", run_status: "" }),
    buildErrorRecord({ ...record, record_id: "older", actor: "someone else", ts: new Date(500).toISOString() }),
    buildErrorRecord({ ...record, record_id: "foreign", tenant_id: "tenant_b", ts: new Date(0).toISOString() }),
  ]);
  const query = { since: 0, until: 2000, actor };
  const result = await queryIssues(env, "tenant_a", query, { oauth: true });
  assert.equal(result.coverage.dataStartAt, new Date(500).toISOString());
  assert.equal(basin.recordedQueries.length, 2);
  assert.equal(result.totalErrors, 3);
  assert.equal(result.issues[0].failedRunCount, 1);
  assert.ok(!("sampleSummary" in result.issues[0]));
  assert.doesNotMatch(JSON.stringify(result), /Spend exceeded/);
  assert.ok(basin.recordedQueries.every(sql => sql.includes("tenant_id = 'tenant_a'")));
  const regular = await queryIssues(env, "tenant_a", query);
  assert.equal(regular.issues[0].sampleSummary, record.error_summary);
  const injected = await queryIssues(env, "tenant_a", { ...query, actor: "' OR TRUE --" });
  assert.equal(injected.count, 0);
  assert.equal(injected.coverage.dataStartAt, result.coverage.dataStartAt);
});

test("E2E Worker -> AgentDO/TenantDO outbox -> Basin SQL stand-in -> GET /v2/issues and MCP query_issues", { timeout: 60_000 }, async (t) => {
  const standin = await startBasinSqlStandin({ authToken: "basin-secret", warehouse: "testacc_camelrun-v2-analytics" });
  let failIngest = false;
  // Count actual deliveries before the stand-in's record_id primary key collapses duplicates.
  const received: Record<"calls" | "errors", Record<string, unknown>[]> = { calls: [], errors: [] };
  const ingestServer = createServer(async (req, res) => {
    if (req.url?.includes("/responses")) {
      // Hold the Azure response open after partial output, without a final usage event.
      res.writeHead(200, { "content-type": "text/event-stream" });
      const item = { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] };
      const event = (type: string, body: object) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, output_index: 0, ...body })}\n\n`);
      event("response.output_item.added", { item });
      event("response.output_text.delta", { content_index: 0, delta: "Partial answer. " });
      const ticker = setInterval(() => event("response.output_text.delta", { content_index: 0, delta: "." }), 250);
      const fallback = setTimeout(() => res.end(), 15_000);
      res.once("close", () => { clearInterval(ticker); clearTimeout(fallback); });
      return;
    }
    const match = /^\/ingest\/(runs|calls|errors)$/.exec(req.url ?? "");
    if (req.method !== "POST" || !match) { res.writeHead(404).end(); return; }
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    if (failIngest) { res.writeHead(500).end("ingest_down"); return; }
    const rows = JSON.parse(raw) as Array<Record<string, unknown>>;
    const stream = match[1] as "runs" | "calls" | "errors";
    if (stream !== "runs") received[stream].push(...rows);
    if (stream === "runs") standin.ingestRuns(rows);
    else if (stream === "calls") standin.ingestCalls(rows);
    else standin.ingestErrors(rows);
    res.writeHead(200).end("ok");
  });
  ingestServer.listen(0, "127.0.0.1");
  await once(ingestServer, "listening");
  const ingestAddr = ingestServer.address() as { port: number };
  const ingestUrl = `http://127.0.0.1:${ingestAddr.port}`;

  const tempDir = mkdtempSync(join(tmpdir(), "camelrun-oec-"));
  writeFileSync(join(tempDir, "wrangler.json"), JSON.stringify({
    name: "obs-errors-calls-test",
    main: fileURLToPath(new URL("./fixtures/obs-errors-calls-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: {
      AZURE_OPENAI_SOL_ENDPOINT: ingestUrl,
      AZURE_OPENAI_SOL_API_KEY: "fixture-sol",
      ALLOW_MOCK_MODELS: "1",
      DEFAULT_MODEL: "mock/default",
      DURABLE_TASK_ENGINE: "cloudflare_workflows",
      CAMELFS_URL: "",
      VAULT_SECRET: "vault-secret-for-test",
      PUBLIC_HOSTNAMES: "agents.example.test",
      ANALYTICS_PIPELINE_ENABLED: "true",
      OBS_INGEST_URL: ingestUrl,
      BASIN_SQL_ENDPOINT: standin.url,
      BASIN_SQL_WAREHOUSE: standin.warehouse,
      BASIN_SQL_AUTH_TOKEN: "basin-secret",
    },
    r2_buckets: [
      { binding: "MEDIA_BUCKET", bucket_name: "camelrun-media-v2" },
      { binding: "CAMELFS_BUCKET", bucket_name: "camelrun-camelfs-v2" },
    ],
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
        { name: "CAMELFS_LINEAGE_DO", class_name: "CamelfsLineageDO" },
        { name: "CODEMODE_SANDBOX", class_name: "CodemodeSandbox" },
      ],
    },
    workflows: [{ name: "oec-agent-deletion", binding: "AGENT_DELETION_WORKFLOW", class_name: "AgentDeletionWorkflow" }],
    migrations: [
      { tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO"] },
      { tag: "v2", new_sqlite_classes: ["VoiceCallDO", "CamelfsLineageDO"] },
      { tag: "codemode-sandbox-v1", new_classes: ["CodemodeSandbox"] },
    ],
  }));

  const worker = await startTestWorker({ config: join(tempDir, "wrangler.json"), dev: { persist: false, inspector: false, logLevel: "none" } });
  try {
    const origin = (await worker.url).origin;
    await waitForWorkerHealth(origin);

    const created = await (await fetch(origin + "/__obs-test/init", { method: "POST" })).json() as { apiKey: string; tenantId: string };
    const headers = { "content-type": "application/json", authorization: `Bearer ${created.apiKey}` };
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: (await res.json()) as Record<string, any> };
    };

    const linkRes = await api("POST", "/v2/users/usr_canonical_alice/aliases", { aliases: ["enduser-alice"] });
    assert.equal(linkRes.status, 200);

    const putAgent = await api("PUT", "/v2/agents/e2e-obs", { model: "mock/default", instructions: "test agent" });
    assert.ok(putAgent.status === 200 || putAgent.status === 201);
    const agentId = putAgent.json.id as string;

    // 1. Run with failing history_read call that recovers and completes!
    const recoveredRun = await api("POST", `/v2/agents/${agentId}/runs`, {
      prompt: "[CALL:history_read({\"storeId\":\"missing_store\",\"entryId\":1})] recovered scenario",
      actor: "enduser-alice",
      wait: true,
    });
    assert.equal(recoveredRun.status, 200);
    assert.equal(recoveredRun.json.status, "completed");

    // Flush run 1 cleanly while ingest is healthy.
    await fetch(`${origin}/__obs-test/flush`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId: created.tenantId, agentIds: [agentId] }),
    });

    // 2. Run hitting transient ingest failure (durable outbox retry), then maxSteps=1 failure!
    failIngest = true;
    const failedRun = await api("POST", `/v2/agents/${agentId}/runs`, {
      prompt: "[CALL:history_read({\"storeId\":\"missing_store\",\"entryId\":2})] unrecovered scenario",
      actor: "enduser-alice",
      maxSteps: 1,
      wait: true,
    });
    assert.equal(failedRun.status, 200);
    assert.equal(failedRun.json.status, "failed");

    // First flush while ingest is down -> rows enqueue in TenantDO outbox and fail cleanly without data loss.
    const flush1 = await (await fetch(`${origin}/__obs-test/flush`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId: created.tenantId, agentIds: [agentId] }),
    })).json() as { coverage: { failedCount: number; queueDepth: number } };
    assert.ok(flush1.coverage.failedCount > 0 || flush1.coverage.queueDepth > 0);

    // Recover ingest & flush remaining retries past backoff window!
    failIngest = false;
    const flush2 = await (await fetch(`${origin}/__obs-test/flush`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId: created.tenantId, agentIds: [agentId], now: Date.now() + 120_000 }),
    })).json() as { coverage: { queueDepth: number; sentCount: number } };
    assert.equal(flush2.coverage.queueDepth, 0);
    assert.ok(flush2.coverage.sentCount > 0);

    // Check calls in Iceberg stand-in (both model calls and tool calls, with canonical user_id!).
    const iceCalls = standin.getCalls();
    assert.ok(iceCalls.some((c) => c.call_kind === "model" && c.ok === true && c.user_id === "usr_canonical_alice"));
    assert.ok(iceCalls.some((c) => c.call_kind === "tool" && c.tool_name === "history_read" && c.ok === false && c.actor === "enduser-alice" && c.user_id === "usr_canonical_alice"));
    const sample = await api("POST", "/v2/analytics/sql", { sql: "SELECT * FROM calls LIMIT 1" });
    assert.equal(sample.status, 200);
    assert.equal(sample.json.rows.length, 1);
    assert.ok(iceCalls.some(c => c.record_id === sample.json.rows[0].record_id));
    assert.equal((await api("GET", "/v2/issues")).status, 200);

    // Retries of the observability outbox must neither consume nor duplicate the run's own receipts.
    for (const { json: run } of [recoveredRun, failedRun]) {
      const calls = iceCalls.filter(c => c.run_id === run.id && c.call_kind === "model");
      assert.ok(calls.length > 0);
      const detail = await api("GET", `/v2/agents/${agentId}/runs/${run.id}?include=responses`);
      assert.equal(detail.status, 200);
      assert.equal(detail.json.responses.length, calls.length);
      assert.equal(detail.json.totals.reconciles, true);
      assert.equal(detail.json.totals.outputTokens, calls.reduce((n, c) => n + Number(c.output_tokens), 0));
    }

    // Check GET /v2/runs carries failedTools and normalized error, plus tool filter.
    await new Promise((r) => setTimeout(r, 150));
    const runsList = await api("GET", `/v2/runs?agent=${agentId}`);
    assert.equal(runsList.status, 200);
    const failedSummary = (runsList.json.runs as Array<Record<string, any>>).find((r) => r.runId === failedRun.json.id);
    assert.ok(failedSummary);
    assert.ok(Array.isArray(failedSummary.failedTools) && failedSummary.failedTools.includes("history_read"),
      `expected history_read in failedTools: ${JSON.stringify(failedSummary.failedTools)}`);
    assert.equal(failedSummary.error?.layer, "harness");
    assert.equal(failedSummary.actor, "enduser-alice");
    assert.equal(failedSummary.userId, "usr_canonical_alice");
    const scoped = await api("GET", "/v2/runs?tool=history_read&errorLayer=harness&userId=usr_canonical_alice");
    assert.deepEqual(scoped.json.runs.map((r: { runId: string }) => r.runId), [failedRun.json.id]);
    const byTool = await api("GET", "/v2/runs?tool=history_read");
    assert.ok((byTool.json.runs as Array<unknown>).length >= 1);

    // Check GET /v2/issues groups errors with recoveredCount vs failedRunCount and consoleUrl.
    const issuesRes = await api("GET", "/v2/issues?tool=history_read");
    assert.equal(issuesRes.status, 200);
    assert.equal(issuesRes.json.countName, "issues");
    assert.equal(issuesRes.json.scope.halfOpen, true);
    const historyIssue = (issuesRes.json.issues as Array<Record<string, any>>)[0];
    assert.ok(historyIssue, "expected grouped history_read issue");
    assert.equal(historyIssue.layer, "tool");
    assert.equal(historyIssue.toolName, "history_read");
    assert.ok(historyIssue.recoveredCount >= 1);
    assert.ok(historyIssue.affectedUsers === 1);
    assert.match(historyIssue.consoleUrl, /\/console\/agents\/.+\/runs\?run=/);
    const recovered = historyIssue.exampleRuns.find((r: { runId: string }) => r.runId === recoveredRun.json.id);
    const params = new URL(recovered.consoleUrl).searchParams;
    assert.equal(recovered.callId, iceCalls.find(c => c.run_id === recovered.runId && c.call_kind === "tool")!.call_id);
    assert.equal(params.get("call"), recovered.callId);
    assert.equal(params.get("issueAt"), String(Date.parse(recovered.ts)));
    assert.ok(standin.recordedQueries.every((q) => q.includes("tenant_id = '")));

    // Check MCP query_issues tool returns the same grouped result.
    const { call } = createMcpClient({
      send: (init) => fetch(`${origin}/mcp`, { method: "POST", ...init }),
      defaultBearer: () => created.apiKey,
    });
    const parsedMcp = await call("query_issues", { tool: "history_read" });
    assert.equal(parsedMcp.isError, false);
    assert.equal(parsedMcp.json.countName, "issues");
    assert.ok((parsedMcp.json.issues as Array<unknown>).length >= 1);

    assert.deepEqual(parsedMcp.json.issues[0].exampleRuns, historyIssue.exampleRuns);

    // Seek directly to the second run and match the failed call on both surfaces.
    const base = `/v2/agents/${agentId}`;
    const after = (await api("GET", `${base}/runs/${failedRun.json.id}`)).json.historyAfter;
    assert.ok(Number.isSafeInteger(after) && after > 0);
    const listed = (await api("GET", `${base}/runs`)).json.runs;
    assert.equal(listed.find((r: { id: string }) => r.id === failedRun.json.id).historyAfter, after);
    const detail = await call("get_run", { agent: agentId, runId: failedRun.json.id });
    assert.equal(detail.json.historyAfter, after);
    const messages = (await api("GET", `${base}/history?after=${after}`)).json.messages;
    assert.equal(messages[0].runId, failedRun.json.id);
    assert.equal(messages[0].role, "user");
    const failedCall = messages.find((m: { role: string }) => m.role === "tool");
    assert.equal(failedCall.content.isError, true);
    const history = await call("get_history", { agent: agentId, after });
    assert.equal(history.json.messages[0].seq, messages[0].seq);
    assert.equal(history.json.messages.find((m: { seq: number }) => m.seq === failedCall.seq).toolCallId, failedCall.content.toolCallId);

    const modelFailure = await api("POST", `${base}/runs`, { prompt: "[FAIL:deliberate failure]", wait: true });
    assert.equal(modelFailure.json.status, "failed");
    const stopped = await call("get_history", { agent: agentId, after: modelFailure.json.historyAfter });
    assert.equal(stopped.json.messages.at(-1).stopReason, "error");

    // V2-L80. No forced flush or subsequent completion may rescue a cancelled run.
    const camel = new CamelRun({ baseUrl: origin, apiKey: created.apiKey });
    t.after(() => camel.close());
    const delivered = async (id: string) => {
      return until(async () => ({
        calls: received.calls.filter(row => row.run_id === id),
        errors: received.errors.filter(row => row.run_id === id),
      }), rows => rows.calls.length > 0 && rows.errors.length > 0, "cancelled calls and errors");
    };
    for (const mode of ["abort", "supersede"]) await t.test(`${mode} flushes a parked run`, async () => {
      const agent = await camel.agents.upsert("park-" + mode, { model: "mock/default", builtins: ["human"] });
      const question = '[CALL:ask_human {"question":"Proceed?"}]';
      const parked = await agent.run('[CALL:history_read({"storeId":"missing_store","entryId":1})] ' + question);
      assert.equal(parked.status, "input_required");
      if (mode === "abort") await agent.abort();
      else assert.equal((await agent.run("New question " + question)).status, "input_required");
      const closed = await agent.getRun(parked.id);
      assert.equal(closed.status, "cancelled");
      assert.ok(closed.error && typeof closed.error !== "string");
      assert.equal(closed.error.code, mode === "abort" ? "cancelled" : "superseded");
      const { calls, errors } = await delivered(parked.id);
      assert.equal(calls.filter(c => c.call_kind === "model").length, 2);
      const failed = calls.find(c => c.tool_name === "history_read" && !c.ok);
      assert.ok(failed);
      assert.ok(errors.some(e => e.call_id === failed.call_id && e.run_status === "cancelled" && !e.recovered));
    });
    await t.test("caller abort captures the interrupted generation exactly once", async () => {
      const agent = await camel.agents.upsert("abort-stream", { model: "azure/gpt-6.2-sol" });
      const events = agent.stream("generate");
      let interrupted = false;
      for await (const event of events) {
        if (event.type !== "text_delta" || interrupted) continue;
        interrupted = true;
        assert.ok(event.runId);
        await agent.cancelRun(event.runId);
      }
      const run = await events.result;
      assert.equal(run.status, "cancelled");
      assert.ok(run.usage.outputTokens > 0);
      const { calls, errors } = await delivered(run.id);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].call_kind, "model");
      assert.equal(calls[0].ok, false);
      assert.equal(calls[0].stop_reason, "aborted");
      assert.equal(calls[0].input_tokens, run.usage.inputTokens);
      assert.equal(calls[0].output_tokens, run.usage.outputTokens);
      assert.equal(errors.length, 1);
      assert.equal(errors[0].call_id, calls[0].call_id);
      assert.equal(errors[0].category, "cancelled");
      assert.equal(errors[0].retryable, false);
      assert.equal(errors[0].run_status, "cancelled");
    });

    // The admission transaction rolls back. Both telemetry records must survive it.
    const runId = crypto.randomUUID();
    const model = "mock/default";
    const refusal = await api("POST", "/__obs-test/refuse", { tenantId: created.tenantId, agentId, runId, model, actor: "enduser-alice" });
    assert.equal(refusal.status, 429);
    assert.equal(refusal.json.code, "rate_limited");
    const events = await api("GET", "/v2/admission-events?kind=rate_limited");
    assert.equal(events.status, 200);
    assert.equal(events.json.events.filter((e: { runId: string }) => e.runId === runId).length, 1);
    await api("POST", "/__obs-test/flush", { tenantId: created.tenantId });
    const errors = standin.getErrors().filter(e => e.run_id === runId);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].layer, "admission");
    assert.equal(errors[0].issue_key, "admission:rate_limit");
    assert.equal(errors[0].raw_code, "rate_limited");
    assert.equal(errors[0].model, model);
    assert.equal(errors[0].actor, "enduser-alice");
    assert.equal(errors[0].user_id, "usr_canonical_alice");
    const admissions = await api("POST", "/v2/analytics/sql", {
      sql: `SELECT actor, user_id, status FROM admission_events WHERE run_id = '${runId}'`,
    });
    assert.equal(admissions.status, 200);
    assert.equal(admissions.json.count, 1);
    assert.equal(admissions.json.rows[0].actor, "enduser-alice");
    assert.equal(admissions.json.rows[0].user_id, "usr_canonical_alice");
    assert.equal(admissions.json.rows[0].status, "rate_limited");

    // Check Basin SQL 80013 Unauthorized and 503 Unavailable return strict 503 analytics_backend_unavailable (never silent fallback).
    standin.setFailMode("unauthorized");
    const unauthIssues = await api("GET", "/v2/issues");
    assert.equal(unauthIssues.status, 503);
    assert.equal(unauthIssues.json.error.code, "analytics_backend_unavailable");

    standin.setFailMode("unavailable");
    const unavailIssues = await api("GET", "/v2/issues");
    assert.equal(unavailIssues.status, 503);
    assert.equal(unavailIssues.json.error.code, "analytics_backend_unavailable");
  } finally {
    ingestServer.closeAllConnections();
    await worker.dispose();
    await new Promise<void>((resolve) => ingestServer.close(() => resolve()));
    await standin.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("structured streams cover every record field and use Basin scalar types", () => {
  const records = {
    calls: buildCallRecord({ call_kind: "model" }),
    errors: buildErrorRecord({ source: "run", source_id: "r1" }),
  };
  for (const [stream, record] of Object.entries(records)) {
    const { fields } = JSON.parse(readFileSync(new URL(`../config/analytics-${stream}-schema.json`, import.meta.url), "utf8"));
    const expected = Object.entries(record).map(([name, value]) => ({
      name, type: typeof value === "boolean" ? "bool" : typeof value === "number"
        ? ["schema_version", "attempt"].includes(name) ? "int32" : "float64"
        : ["ts", "started_at", "ended_at"].includes(name) ? "timestamp" : "string",
    }));
    assert.deepEqual(fields.map(({ name, type }: { name: string; type: string }) => ({ name, type })), expected);
  }
});
