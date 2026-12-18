import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  analyticsPipelineStats,
  recordCamelRunAnalytics,
  resetAnalyticsPipelineStatsForTest,
  type CamelRunAnalyticsRecord,
  sanitizeAnalyticsError,
  type CamelRunAnalyticsEventName,
  type CamelRunAnalyticsStatus,
} from "../worker/src/analytics.ts";

type DataPoint = Parameters<AnalyticsEngineDataset["writeDataPoint"]>[0];

function collector() {
  const points: DataPoint[] = [];
  const analytics: AnalyticsEngineDataset = { writeDataPoint: (point) => { points.push(point); } };
  return { analytics, points };
}

const EVENTS: Array<[CamelRunAnalyticsEventName, CamelRunAnalyticsStatus]> = [
  ["run_completed", "completed"],
  ["run_failed", "failed"],
  ["run_cancelled", "cancelled"],
  ["model_stream_error", "error"],
  ["poisoned_image_quarantined", "quarantined"],
  ["agent_created", "created"],
];

for (const [event, status] of EVENTS) {
  test(`${event} preserves every SQL column position`, () => {
    const { analytics, points } = collector();
    const errorCode = status === "completed" || status === "created" ? "" : "model_error";
    const errorSummary = errorCode ? "Provider rejected the request" : "";
    const runId = event === "agent_created" ? "" : "run_123";
    const imageCount = event === "model_stream_error" || event === "poisoned_image_quarantined" ? 9 : 0;
    recordCamelRunAnalytics(analytics, {
      event,
      tenantId: "ten_123",
      agentId: "agt_123",
      runId,
      model: "azure/gpt-6-luna",
      errorCode,
      errorSummary,
      definitionSlug: "assistant",
      billingMode: "byok",
      durationMs: 1234,
      inputTokens: 11,
      outputTokens: 12,
      cacheReadTokens: 13,
      cacheWriteTokens: 14,
      costUsd: 0.015,
      vmMs: 16,
      toolCallCount: 17,
      filesChangedCount: 18,
      imageCount,
      agentMs: 19,
    });
    assert.equal(points.length, 1);
    const point = points[0]!;
    assert.equal(point.indexes?.length, 1);
    // Terminal run events append the speed columns (blob15..16, double12..15); the first positions never move.
    const run = event === "run_completed" || event === "run_failed" || event === "run_cancelled";
    assert.equal(point.blobs?.length, run ? 16 : 10);
    assert.equal(point.doubles?.length, run ? 15 : 11);
    assert.deepEqual(point.indexes, ["ten_123"]);
    assert.deepEqual(point.blobs, [
      event, "ten_123", "agt_123", runId, status, "azure/gpt-6-luna", errorCode,
      errorSummary, "assistant", "byok", ...(run ? ["", "", "", "", "none", ""] : []),
    ]);
    assert.deepEqual(point.doubles, [1234, 11, 12, 13, 14, 0.015, 16, 17, 18, imageCount, 19, ...(run ? [0, 0, -1, -1] : [])]);
  });
}

test("omitted fields default to empty strings and finite zeroes", () => {
  const { analytics, points } = collector();
  recordCamelRunAnalytics(analytics, { event: "agent_created", tenantId: "ten", agentId: "agt" });
  assert.deepEqual(points[0]?.blobs, ["agent_created", "ten", "agt", "", "created", "", "", "", "", ""]);
  assert.deepEqual(points[0]?.doubles, Array(11).fill(0));
});

test("non-finite values in every numeric column become zero", () => {
  const { analytics, points } = collector();
  recordCamelRunAnalytics(analytics, {
    event: "run_failed", tenantId: "ten", agentId: "agt", status: "failed",
    durationMs: Infinity, inputTokens: NaN, outputTokens: -Infinity, cacheReadTokens: Infinity,
    cacheWriteTokens: NaN, costUsd: -Infinity, vmMs: Infinity, toolCallCount: NaN,
    filesChangedCount: -Infinity, imageCount: NaN, vmBootMs: Infinity, environmentWaitMs: NaN, firstToolMs: Infinity, firstTokenMs: NaN,
  });
  assert.deepEqual(points[0]?.doubles, [...Array(13).fill(0), -1, -1], "a run's non-finite first tool and token are -1 (never reached)");
});

test("string columns and the tenant index stay within UTF-8 byte limits", () => {
  const { analytics, points } = collector();
  const unicode = "界🙂".repeat(300);
  recordCamelRunAnalytics(analytics, {
    event: "model_stream_error", tenantId: unicode, agentId: unicode, runId: unicode,
    model: unicode, errorCode: unicode, errorSummary: unicode, definitionSlug: unicode,
  });
  const point = points[0]!;
  const blobs = point.blobs as string[];
  assert.equal(point.indexes?.[0], blobs[1]);
  assert.ok(Buffer.byteLength(point.indexes![0] as string) <= 96);
  for (const [index, limit] of [[1, 96], [2, 96], [3, 96], [4, 32], [5, 128], [6, 64], [8, 96], [9, 32]]) {
    assert.ok(Buffer.byteLength(blobs[index]!) <= limit!);
    assert.equal(blobs[index], Buffer.from(blobs[index]!).toString("utf8"));
  }
  assert.equal(Array.from(blobs[7]!).length, 240);
  assert.ok(Buffer.byteLength(blobs[7]!) <= 960);
  assert.ok(blobs.reduce((total, blob) => total + Buffer.byteLength(blob), 0) < 1800);
});

test("error summaries redact credentials, tokens and email addresses before clipping", () => {
  const summary = sanitizeAnalyticsError(
    "Bearer bearer-secret BEARER second-secret postgres://user:pass@db.example/test " +
    "postgresql://user:pass@db.example/test https://user:password@example.com/private " +
    "http://user:password@example.com/private sk-proj-test-secret first.last+tag@example.com",
  );
  for (const secret of ["bearer-secret", "second-secret", "user:pass", "password", "sk-proj", "first.last", "@", "db.example"]) {
    assert.ok(!summary.includes(secret), `${secret} was not redacted`);
  }
  assert.ok(summary.includes("[redacted]"));
  assert.equal(sanitizeAnalyticsError(`Bearer ${"x".repeat(1000)}`), "Bearer [redacted]");
  assert.equal(sanitizeAnalyticsError(`postgres://${"x".repeat(1000)}`), "[redacted]");
  assert.equal(sanitizeAnalyticsError(`https://user:${"x".repeat(1000)}@example.com/path`), "[redacted]");
  assert.equal(sanitizeAnalyticsError(`sk-${"x".repeat(1000)}`), "[redacted]");
  assert.equal(sanitizeAnalyticsError(`${"x".repeat(1000)}@example.com`), "[redacted]");
  assert.equal(sanitizeAnalyticsError(undefined), "");
  assert.equal(sanitizeAnalyticsError("x".repeat(1000)), "x".repeat(240));
});

test("recorded error summaries use the sanitizer", () => {
  const { analytics, points } = collector();
  recordCamelRunAnalytics(analytics, {
    event: "run_failed", tenantId: "ten", agentId: "agt", errorSummary: "request failed: Bearer private-token",
  });
  assert.equal(points[0]?.blobs?.[7], "request failed: Bearer [redacted]");
});

test("analytics failures are swallowed and an absent binding is a no-op", () => {
  let calls = 0;
  const analytics: AnalyticsEngineDataset = {
    writeDataPoint: () => { calls += 1; throw new Error("unavailable"); },
  };
  const input = { event: "run_completed" as const, tenantId: "ten", agentId: "agt" };
  assert.doesNotThrow(() => recordCamelRunAnalytics(analytics, input));
  assert.equal(calls, 1);
  assert.doesNotThrow(() => recordCamelRunAnalytics(undefined, input));
});

// ---- The long-term copy to Basin Pipelines (ANALYTICS_PIPELINE) ----

function pipeline(behaviour: "ok" | "reject" | "throw" | "hang" = "ok") {
  const sent: CamelRunAnalyticsRecord[] = [];
  return {
    sent,
    binding: {
      send(records: CamelRunAnalyticsRecord[]): Promise<void> {
        if (behaviour === "throw") throw new Error("binding broke");
        sent.push(...records);
        if (behaviour === "reject") return Promise.reject(new Error("stream unavailable for sk-live-secret"));
        if (behaviour === "hang") return new Promise<void>(() => {});
        return Promise.resolve();
      },
    },
  };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));
const RUN = {
  event: "run_completed" as const, tenantId: "ten_9", agentId: "agt_9", runId: "run_9", model: "azure/gpt-6.1-terra",
  durationMs: 1200, inputTokens: 10, outputTokens: 20, costUsd: 0.002, agentMs: 1100,
};

test("pipeline: off unless ANALYTICS_PIPELINE_ENABLED=true and the stream is bound", async () => {
  resetAnalyticsPipelineStatsForTest();
  const { analytics, points } = collector();
  const p = pipeline();
  recordCamelRunAnalytics({ ANALYTICS: analytics, ANALYTICS_PIPELINE: p.binding }, RUN);
  recordCamelRunAnalytics({ ANALYTICS: analytics, ANALYTICS_PIPELINE: p.binding, ANALYTICS_PIPELINE_ENABLED: "false" }, RUN);
  recordCamelRunAnalytics({ ANALYTICS: analytics, ANALYTICS_PIPELINE_ENABLED: "true" }, RUN);
  recordCamelRunAnalytics(analytics, RUN);
  await flush();
  assert.equal(points.length, 4, "Analytics Engine is written either way");
  assert.equal(p.sent.length, 0);
});

test("pipeline: the same point, named, with the stream schema's fields", async () => {
  resetAnalyticsPipelineStatsForTest();
  const { analytics, points } = collector();
  const p = pipeline();
  recordCamelRunAnalytics({ ANALYTICS: analytics, ANALYTICS_PIPELINE: p.binding, ANALYTICS_PIPELINE_ENABLED: "true" },
    { event: "run_report_flush", tenantId: "ten_9", agentId: "agt_9", itemCount: 4, durationMs: 3 });
  recordCamelRunAnalytics({ ANALYTICS: analytics, ANALYTICS_PIPELINE: p.binding, ANALYTICS_PIPELINE_ENABLED: "true" }, RUN);
  await flush();
  assert.equal(p.sent.length, 2);
  const [flushRecord, run] = p.sent;
  assert.deepEqual(flushRecord!.extra, [4]);
  const point = points[1]!;
  assert.deepEqual(
    [run!.event, run!.tenant_id, run!.agent_id, run!.run_id, run!.status, run!.model, run!.error_code, run!.error_summary, run!.definition_slug, run!.billing_mode,
      run!.stripe_event_id, run!.stripe_event_type, run!.stripe_payment_intent_id, run!.stripe_object_id, run!.boot_source, run!.sandbox_size],
    point.blobs,
  );
  assert.deepEqual(
    [run!.duration_ms, run!.input_tokens, run!.output_tokens, run!.cache_read_tokens, run!.cache_write_tokens, run!.cost_usd, run!.vm_ms,
      run!.tool_call_count, run!.files_changed_count, run!.image_count, run!.agent_ms, ...run!.extra],
    point.doubles,
  );
  assert.equal(run!.schema_version, 7);
  assert.ok(!Number.isNaN(Date.parse(run!.ts)));
  const schema = JSON.parse(readFileSync(new URL("../config/analytics-pipeline-schema.json", import.meta.url), "utf8")) as { fields: Array<{ name: string }> };
  assert.deepEqual(schema.fields.map((f) => f.name).sort(), Object.keys(run!).sort(), "the stream schema and the record have the same fields");
  assert.deepEqual(schema.fields.slice(-9).map(f => f.name), [
    "extra", "actor", "user_id", "goal_slug", "goal_source", "goal_hits", "event_name", "event_id", "event_properties",
  ]);
  assert.equal(analyticsPipelineStats().sent, 2);
});

test("pipeline fallback preserves attribution and separates simultaneous goal hits for one run", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 123456 });
  const p = pipeline("reject");
  const queued: Array<{ stream: string; record: Record<string, string> }> = [];
  const tenant = { async enqueueObsRecords(records: typeof queued) { queued.push(...records); } };
  const sinks = {
    ANALYTICS_PIPELINE: p.binding, ANALYTICS_PIPELINE_ENABLED: "true",
    TENANT_DO: { idFromName: (name: string) => name, get: () => tenant },
  };
  for (const goalSlug of ["joined", "activated"]) {
    recordCamelRunAnalytics(sinks as never, {
      ...RUN, event: "goal_hit", actor: "chat-7", userId: "customer-2", goalSlug, goalSource: "customer", eventId: "evt_1",
    });
  }
  await flush();
  for (const stream of ["runs", "errors"]) {
    const records = queued.filter(q => q.stream === stream).map(q => q.record);
    assert.equal(records.length, 2);
    assert.equal(records[0]!.ts, records[1]!.ts);
    assert.notEqual(records[0]!.record_id, records[1]!.record_id);
    for (const record of records) {
      assert.equal(record.actor, "chat-7");
      assert.equal(record.user_id, "customer-2");
    }
    if (stream === "runs") assert.deepEqual(records.map(({ record_id, ...r }) => r), p.sent);
  }
});

test("pipeline: a failed or hung send never blocks or throws; it is counted and written to Analytics Engine", async () => {
  for (const behaviour of ["reject", "throw"] as const) {
    resetAnalyticsPipelineStatsForTest();
    const { analytics, points } = collector();
    const p = pipeline(behaviour);
    assert.doesNotThrow(() => recordCamelRunAnalytics({ ANALYTICS: analytics, ANALYTICS_PIPELINE: p.binding, ANALYTICS_PIPELINE_ENABLED: "true" }, RUN));
    await flush();
    assert.equal(analyticsPipelineStats().failed, 1, behaviour);
    assert.equal(points.length, 2, `${behaviour}: the point and the failure`);
    assert.equal(points[1]!.blobs![0], "analytics_pipeline_failed");
    assert.equal(points[1]!.blobs![6], "run_completed");
    assert.ok(!String(points[1]!.blobs![7]).includes("sk-live-secret"), "the error is redacted");
  }
  resetAnalyticsPipelineStatsForTest();
  const p = pipeline("hang");
  const started = Date.now();
  recordCamelRunAnalytics({ ANALYTICS: collector().analytics, ANALYTICS_PIPELINE: p.binding, ANALYTICS_PIPELINE_ENABLED: "true" }, RUN);
  assert.ok(Date.now() - started < 50, "the caller does not wait for the send");
  assert.equal(p.sent.length, 1);
});

test("camelFS and Tenant Durable Object points append isolateFirst and objectFirst as blob17..18", () => {
  const { analytics, points } = collector();
  recordCamelRunAnalytics(analytics, { event: "camelfs_do_activation", tenantId: "", agentId: "lineage", isolateFirst: true, objectFirst: true });
  recordCamelRunAnalytics(analytics, { event: "tenant_do_activation", tenantId: "", agentId: "tenant", isolateFirst: true, objectFirst: true });
  recordCamelRunAnalytics(analytics, {
    event: "vm_boot", tenantId: "ten_1", agentId: "holder", runId: "vm_1", status: "cold", model: "image", durationMs: 900,
    phaseMs: [1, 2, 3, 4, 5, 0, 7, 8, 9], isolateFirst: false, objectFirst: true,
  });
  recordCamelRunAnalytics(analytics, { event: "vm_boot", tenantId: "ten_1", agentId: "holder", runId: "vm_2", status: "cold", durationMs: 1 });
  assert.deepEqual(points[0]!.blobs, ["camelfs_do_activation", "", "lineage", "", "created", "", "", "", "", "", "", "", "", "", "", "", "true", "true"]);
  assert.deepEqual(points[1]!.blobs, ["tenant_do_activation", "", "tenant", "", "created", "", "", "", "", "", "", "", "", "", "", "", "true", "true"]);
  // The first sixteen positions never move, and the doubles are unchanged (vm_boot keeps its phases in double12..20).
  assert.deepEqual((points[2]!.blobs as string[]).slice(0, 10), ["vm_boot", "ten_1", "holder", "vm_1", "cold", "image", "", "", "", ""]);
  assert.deepEqual((points[2]!.blobs as string[]).slice(10), ["", "", "", "", "", "", "false", "true"]);
  assert.equal(points[2]!.doubles?.length, 20);
  assert.equal(points[3]!.blobs?.length, 10, "a point without them is as before");
});

test("the long-term record names blob17..18 isolate_first and object_first", async () => {
  resetAnalyticsPipelineStatsForTest();
  const p = pipeline();
  recordCamelRunAnalytics({ ANALYTICS: collector().analytics, ANALYTICS_PIPELINE: p.binding, ANALYTICS_PIPELINE_ENABLED: "true" },
    { event: "camelfs_do_activation", tenantId: "", agentId: "container", isolateFirst: false, objectFirst: true });
  recordCamelRunAnalytics({ ANALYTICS: collector().analytics, ANALYTICS_PIPELINE: p.binding, ANALYTICS_PIPELINE_ENABLED: "true" }, RUN);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual([p.sent[0]?.isolate_first, p.sent[0]?.object_first, p.sent[0]?.boot_source], ["false", "true", ""]);
  assert.deepEqual([p.sent[1]?.isolate_first, p.sent[1]?.object_first], ["", ""]);
});

test("configHash occupies blob19 and config_hash only when supplied", async () => {
  const { analytics, points } = collector();
  const p = pipeline();
  const env = { ANALYTICS: analytics, ANALYTICS_PIPELINE: p.binding, ANALYTICS_PIPELINE_ENABLED: "true" };
  const configHash = "0123456789abcdef";
  recordCamelRunAnalytics(env, { ...RUN, configHash });
  recordCamelRunAnalytics(env, { ...RUN, configHash: "" });
  await flush();
  assert.deepEqual(points[0]!.blobs!.slice(16), ["", "", configHash]);
  assert.equal(p.sent[0]!.config_hash, configHash);
  assert.equal(points[1]!.blobs!.length, 16);
  assert.equal(p.sent[1]!.config_hash, "");
});

test("v7 identity, goals and customer properties reach only Iceberg", () => {
  const { analytics, points } = collector();
  const p = pipeline();
  const env = { ANALYTICS: analytics, ANALYTICS_PIPELINE: p.binding, ANALYTICS_PIPELINE_ENABLED: "true" };
  const fields = {
    actor: "chat-7", userId: "customer-2", goalSlug: "upgrade", goalSource: "customer",
    goalHits: '[{"goal":"upgrade","source":"customer","at":123}]', eventName: "paid", eventId: "evt_1",
    eventProperties: '{"plan":"pro"}',
  };
  for (const [event, status] of [
    ["run_completed", "completed"], ["run_indexed", "completed"], ["goal_hit", "hit"], ["customer_event", "recorded"],
    ["admission_event", "recorded"],
  ] as const) {
    const base = { ...RUN, event, configHash: event === "run_indexed" ? "hash" : undefined };
    recordCamelRunAnalytics(analytics, base);
    recordCamelRunAnalytics(env, { ...base, ...fields });
    assert.deepEqual(points.at(-1), points.at(-2));
    assert.equal(points.at(-1)!.blobs!.length, base.configHash ? 19 : event === "run_completed" ? 16 : 10);
    const r = p.sent.at(-1)!;
    assert.deepEqual([r.event, r.status, r.actor, r.user_id, r.goal_slug, r.goal_source, r.goal_hits,
      r.event_name, r.event_id, r.event_properties], [event, status, ...Object.values(fields)]);
  }
});

test("pipeline alone scrubs event properties before clipping complete UTF-8 characters", () => {
  const p = pipeline();
  const env = { ANALYTICS_PIPELINE: p.binding, ANALYTICS_PIPELINE_ENABLED: "true" };
  const input = { ...RUN, event: "customer_event" as const };
  recordCamelRunAnalytics(env, { ...input,
    eventProperties: '{"email":"a@example.org","key":"cr_live_dummy","auth":"Bearer dummy","other":"sk-dummy"}\n\u007f',
  });
  assert.equal(p.sent[0]!.event_properties,
    '{"email":"[redacted]","key":"[redacted]","auth":"Bearer [redacted]","other":"[redacted]"}  ');
  recordCamelRunAnalytics(env, { ...input, goalHits: "x" + "😀".repeat(256),
    eventProperties: "😀".repeat(510) + " a@example.org" });
  assert.equal(p.sent[1]!.goal_hits, "x" + "😀".repeat(255));
  assert.equal(p.sent[1]!.event_properties, "😀".repeat(510) + " [redact");
  const json = JSON.stringify({ text: "keep\u009b\u202e" });
  recordCamelRunAnalytics(env, { ...input, eventProperties: json });
  assert.equal(p.sent[2]!.event_properties, json);
});
