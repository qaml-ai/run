import assert from "node:assert/strict";
import test from "node:test";
import {
  recordCamelRunAnalytics,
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
    assert.equal(point.blobs?.length, 10);
    assert.equal(point.doubles?.length, 11);
    assert.deepEqual(point.indexes, ["ten_123"]);
    assert.deepEqual(point.blobs, [
      event, "ten_123", "agt_123", runId, status, "azure/gpt-6-luna", errorCode,
      errorSummary, "assistant", "byok",
    ]);
    assert.deepEqual(point.doubles, [1234, 11, 12, 13, 14, 0.015, 16, 17, 18, imageCount, 19]);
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
    filesChangedCount: -Infinity, imageCount: NaN,
  });
  assert.deepEqual(points[0]?.doubles, Array(11).fill(0));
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
