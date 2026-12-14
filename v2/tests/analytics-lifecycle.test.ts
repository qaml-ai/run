import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";

interface Result {
  created?: boolean[];
  points: Array<{ indexes: string[]; blobs: string[]; doubles: number[] }>;
  calls: number;
  failure: string | null;
  expired?: boolean[];
  inputStatus?: string;
  row: { status: string; started_at: number; ended_at: number | null; usage_json: string };
}

test("agent and terminal analytics follow committed lifecycle changes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-analytics-lifecycle-"));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "analytics-lifecycle-test",
    main: fileURLToPath(new URL("./fixtures/analytics-lifecycle-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    durable_objects: { bindings: [{ name: "TEST_AGENT", class_name: "AnalyticsLifecycleAgent" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["AnalyticsLifecycleAgent"] }],
  }));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const exercise = async (mode: string): Promise<Result> => {
    const response = await worker.fetch(`https://analytics.test/${mode}`, { signal: AbortSignal.timeout(15_000) });
    assert.equal(response.status, 200);
    return await response.json() as Result;
  };

  await t.test("updating an existing agent does not repeat agent_created", async () => {
    const result = await exercise("creation");
    assert.deepEqual(result.created, [true, false]);
    assert.equal(result.points.length, 1);
    assert.match(result.points[0]!.blobs[18]!, /^[a-f0-9]{16}$/);
    assert.deepEqual(result.points[0]!.blobs.slice(0, 18), [
      "agent_created", "tenant", "agent", "", "created", "azure/gpt-6-luna", "", "", "test-definition", "", ...Array(8).fill(""),
    ]);
    assert.deepEqual(result.points[0]!.doubles, Array(11).fill(0));
  });

  for (const status of ["completed", "failed", "cancelled"]) {
    await t.test(`${status} includes committed duration and tracked usage`, async () => {
      const result = await exercise(status);
      assert.equal(result.row.status, status);
      assert.equal(result.points.length, 1);
      const point = result.points[0]!;
      assert.deepEqual(point.indexes, ["tenant"]);
      assert.deepEqual(point.blobs.slice(0, 6), [
        `run_${status}`, "tenant", "agent", "run", status, "azure/gpt-6-luna",
      ]);
      assert.deepEqual(point.blobs.slice(8, 10), ["test-definition", "byok"]);
      // The speed columns (analytics.ts SPEED_EVENTS): no command ran, so no boot source and no size.
      assert.deepEqual(point.blobs.slice(10), ["", "", "", "", "none", ""]);
      assert.equal(point.doubles.length, 15);
      assert.equal(point.blobs[6], status === "completed" ? "" : status === "failed" ? "model_error" : "cancelled");
      assert.ok(!point.blobs[7]!.includes("private-token"));
      assert.ok(!point.blobs[7]!.includes("person@example.com"));
      assert.equal(point.doubles[0], result.row.ended_at! - result.row.started_at);
      assert.ok(point.doubles[0]! >= 1_500);
      assert.deepEqual(point.doubles.slice(1, 11), [101, 52, 23, 17, 0.123, 3_000, 2, 2, 0, 0]);
    });
  }

  await t.test("replaying a terminal transition does not emit twice", async () => {
    const result = await exercise("replay");
    assert.equal(result.row.status, "completed");
    assert.equal(result.points.length, 1);
    assert.equal(result.calls, 1);
  });

  await t.test("a rolled-back transaction emits no terminal analytics", async () => {
    const result = await exercise("rollback");
    assert.match(result.failure!, /Rollback fixture/);
    assert.equal(result.row.status, "running");
    assert.equal(result.row.ended_at, null);
    assert.deepEqual(result.points, []);
    assert.equal(result.calls, 0);
  });

  await t.test("a failing analytics sink cannot roll back a terminal run", async () => {
    const result = await exercise("throwing-sink");
    assert.equal(result.row.status, "completed");
    assert.equal(JSON.parse(result.row.usage_json).cacheWriteTokens, 17);
    assert.equal(result.calls, 1);
    assert.deepEqual(result.points, []);
  });

  await t.test("input expiry marks the input expired once and leaves the run to pi", async () => {
    // pi owns expiry: the parked tool wakes with an expired answer and the run goes on, so the safety net
    // that catches an overdue row only resolves the input; it never fails the run or records a terminal point.
    const result = await exercise("expiry");
    assert.deepEqual(result.expired, [true, false]);
    assert.equal(result.inputStatus, "expired");
    assert.equal(result.row.status, "input_required");
    assert.equal(result.points.length, 0);
  });

  await t.test("expiring a leftover input does not recount an already cancelled run", async () => {
    const result = await exercise("expiry-after-cancellation");
    assert.deepEqual(result.expired, [true, false]);
    assert.equal(result.inputStatus, "expired");
    assert.equal(result.row.status, "cancelled");
    assert.equal(result.points.length, 1);
    assert.equal(result.calls, 1);
    assert.equal(result.points[0]!.blobs[0], "run_cancelled");
  });

  await t.test("stored terminal analytics excludes batched followers", async () => {
    const result = await exercise("stored-follower");
    assert.equal(result.points.length, 1);
    assert.equal(result.calls, 1);
    const point = result.points[0]!;
    assert.equal(point.blobs[0], "run_failed");
    assert.equal(point.blobs[3], "run");
    assert.equal(point.blobs[6], "missing_provider_key");
    assert.deepEqual(point.doubles.slice(0, 11), [
      result.row.ended_at! - result.row.started_at, 101, 52, 23, 17, 0.123, 3_000, 2, 2, 0, 0,
    ]);
    assert.equal(point.doubles.length, 15);
  });
});
