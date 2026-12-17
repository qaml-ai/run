import assert from "node:assert/strict";
import test from "node:test";
import { ackRunReport, deliverRunReports, enqueueRunReport, peekRunReport, RUN_REPORT_SCHEMA, runReportDueAt, type RunReport } from "../worker/src/pi/run-report-outbox.ts";
import type { Env } from "../worker/src/types.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

function setup(send: (id: string, reports: RunReport[]) => Promise<void>) {
  const sql = nodeSqlStorage();
  sql.exec(`CREATE TABLE config (id INTEGER PRIMARY KEY, config_json TEXT);
    CREATE TABLE runs (id TEXT PRIMARY KEY, batched_into TEXT, error_json TEXT, started_at INTEGER,
      ended_at INTEGER, handoff_json TEXT, config_hash TEXT, billing_model TEXT, usage_json TEXT, tool_calls_json TEXT, files_changed_json TEXT)`);
  sql.exec(RUN_REPORT_SCHEMA);
  const points: Array<{ blobs: string[]; doubles: number[] }> = [];
  const env = {
    ANALYTICS: { writeDataPoint: (p: typeof points[number]) => points.push(p) },
    TENANT_DO: { get: () => ({ reportRunStates: send }), idFromName: (name: string) => name },
  } as unknown as Env;
  return {
    sql, points,
    flush: (seq: number | null, now = Date.now()) => deliverRunReports(env, sql, { tenantId: "tenant", id: "agent" }, seq, () => false, now),
    add: (id: string, leader: string | null = null, error: unknown = null) =>
      sql.exec("INSERT INTO runs (id, batched_into, error_json) VALUES (?, ?, ?)", id, leader, error === null ? null : JSON.stringify(error)),
    write: (id: string, seq: number, type: string, at = Date.now(), error?: unknown) => enqueueRunReport(sql, id, seq, type, at, error),
  };
}

test("terminal receipts require success and deduplicate retries within each run", t => {
  const f = setup(async () => {});
  t.after(() => f.sql.db.close());
  const call = { name: "transfer", id: "same-call", ok: true };
  for (const [id, calls] of Object.entries({
    attempt: [], unrelated: [call], timeout: [{ ...call, ok: false }], first: [call], second: [call],
  })) {
    f.add(id);
    f.sql.exec("UPDATE runs SET tool_calls_json=?, ended_at=42 WHERE id=?", JSON.stringify(calls), id);
    if (id === "first" || id === "second") {
      f.sql.exec("UPDATE runs SET handoff_json=? WHERE id=?", JSON.stringify({ tool: call.name, callId: call.id, at: 42 }), id);
    }
    assert.ok(f.write(id, 1, "run_failed"));
    assert.equal(f.write(id, 1, "run_failed"), false);
    assert.deepEqual(peekRunReport(f.sql, id)?.terminalHandoff,
      id === "first" || id === "second" ? { tool: "transfer", callId: call.id, at: 42 } : undefined);
  }
});

test("only leader lifecycle events report; two healthy deliveries take four outbox writes", async t => {
  const sent: RunReport[] = [];
  const f = setup(async (_, reports) => { sent.push(...reports); });
  t.after(() => f.sql.db.close());
  f.add("leader");
  f.add("follower", "leader");
  const changes = () => Number(f.sql.db.prepare("SELECT total_changes() AS n").get()!.n);
  const before = changes();
  const at = Date.now();
  assert.equal(f.write("leader", 1, "run_queued", at), false);
  assert.equal(f.write("missing", 2, "run_started", at), false);
  assert.equal(f.write("follower", 3, "run_started", at), false);
  assert.equal(f.write("leader", 4, "run_started", at), true);
  assert.equal(runReportDueAt(f.sql), at + 60_000);
  await f.flush(null, at); // an isolate without the first claim must respect its lease
  assert.deepEqual(sent, []);
  await f.flush(4, at);
  f.write("leader", 5, "run_failed", at, { code: "model_error", providerError: "quota", message: "private detail" });
  await f.flush(4, at);
  assert.equal(changes() - before, 4);
  assert.deepEqual(sent, [
    { runId: "leader", seq: 4, at, status: "running", billingMode: "platform", toolErrorCount: 0 },
    { runId: "leader", seq: 5, at, status: "failed", billingMode: "platform", toolErrorCount: 0, errorCode: "model_error", providerError: "quota" },
  ]);
  assert.equal(runReportDueAt(f.sql), null);
  assert.deepEqual(f.points.map(p => [p.blobs[0], p.blobs[4], p.doubles[11]]),
    [["run_report_flush", "completed", 1], ["run_report_flush", "completed", 1]]);
});

test("a fresh isolate retries expired claims in sequence, up to twenty reports per RPC", async t => {
  const calls: RunReport[][] = [];
  const f = setup(async (_, reports) => { calls.push(reports); });
  t.after(() => f.sql.db.close());
  const at = Date.now();
  for (let seq = 21; seq >= 1; seq--) {
    f.add(String(seq));
    f.write(String(seq), seq, "run_resumed", at);
  }
  const now = at + 60_000;
  assert.equal((await f.flush(null, now)).full, true);
  await f.flush(null, now);
  assert.deepEqual(calls.map(batch => batch.map(r => r.seq)), [Array.from({ length: 20 }, (_, i) => i + 1), [21]]);
  assert.deepEqual(f.points.map(p => p.doubles[11]), [20, 1]);
});

test("a newer seq survives an older ack or failure, and retry records only the error code", async t => {
  const at = Date.now();
  t.mock.method(Date, "now", () => at);
  for (const oldFails of [false, true]) {
    const f = setup(async (_, [sent]) => {
      if (sent.seq === 1) {
        f.write("run", 2, "input_required", at);
        assert.equal(f.write("run", 1, "run_started", at), false);
        if (oldFails) throw Object.assign(new Error("private detail"), { code: "unavailable" });
      } else {
        throw Object.assign(new Error("outage"), { code: "report_unavailable" });
      }
    });
    t.after(() => f.sql.db.close());
    f.add("run");
    f.write("run", 1, "run_started", at);
    await f.flush(1, at);
    const row = () => f.sql.exec<{ seq: number; attempts: number; next_attempt_at: number }>("SELECT seq, attempts, next_attempt_at FROM run_reports").one();
    assert.deepEqual({ ...row() }, { seq: 2, attempts: 0, next_attempt_at: at + 60_000 });
    await f.flush(1, at);
    assert.equal(row().attempts, 1);
    assert.equal(row().next_attempt_at, at + 1000);
    await f.flush(1, at + 999);
    assert.equal(f.points.length, 2);
    await f.flush(1, at + 1000);
    assert.equal(row().attempts, 2);
    assert.equal(row().next_attempt_at, at + 2000);
    const [first, second] = f.points;
    assert.equal(first.blobs[6], oldFails ? "unavailable" : "");
    assert.equal(second.blobs[4], "error");
    assert.equal(second.blobs[6], "report_unavailable");
    assert.equal(second.blobs[7], "");
    assert.equal(second.doubles[11], 1);
  }
});

test("rolled-back reports are invisible and expired reports log only their identity and status", async t => {
  const f = setup(async () => assert.fail("empty or expired outbox must not make an RPC"));
  t.after(() => f.sql.db.close());
  f.add("run");
  const warn = t.mock.method(console, "warn", () => {});
  const at = Date.now() - 8 * 86_400_000;
  f.sql.db.exec("BEGIN");
  f.write("run", 1, "run_started", at);
  f.sql.db.exec("ROLLBACK");
  await f.flush(1, at);
  assert.equal(runReportDueAt(f.sql), null);
  f.write("run", 2, "run_failed", at, { code: "model_error", message: "private detail" });
  await f.flush(2);
  assert.equal(runReportDueAt(f.sql), null);
  assert.deepEqual(warn.mock.calls.map(c => c.arguments), [[{ event: "run_report_dropped", agentId: "agent", runId: "run", status: "failed" }]]);
  assert.deepEqual(f.points, []);
});

test("a cancelled run reports the code on its run row; the event's own code wins", async t => {
  const sent: RunReport[] = [];
  const f = setup(async (_, reports) => { sent.push(...reports); });
  t.after(() => f.sql.db.close());
  const at = Date.now();
  f.add("aborted", null, { code: "cancelled", message: "Cancelled via abort" });
  f.add("superseded", null, { code: "superseded", message: "Superseded by a new message" });
  f.add("failed", null, { code: "internal_error" });
  f.add("odd", null, { code: 7 });
  f.write("aborted", 1, "run_cancelled", at);
  f.write("superseded", 2, "run_cancelled", at);
  f.write("failed", 3, "run_failed", at, { code: "model_error" });
  f.write("odd", 4, "run_cancelled", at);
  await f.flush(1, at);
  assert.deepEqual(sent.map(r => [r.runId, r.errorCode]),
    [["aborted", "cancelled"], ["superseded", "superseded"], ["failed", "model_error"], ["odd", undefined]]);
});

test("a long outage retries the whole backlog together, and a success sends it at once", async t => {
  const at = Date.now();
  let clock = at;
  t.mock.method(Date, "now", () => clock);
  let healthy = false;
  const calls: string[][] = [];
  const f = setup(async (_, reports) => {
    calls.push(reports.map(r => r.runId));
    if (!healthy) throw new Error("report unavailable");
  });
  t.after(() => f.sql.db.close());
  const due = () => f.sql.exec<{ run_id: string; next_attempt_at: number }>(
    "SELECT run_id, next_attempt_at FROM run_reports ORDER BY run_id").toArray().map(r => [r.run_id, r.next_attempt_at]);
  const flushAt = (ms: number, seq: number) => { clock = at + ms; return f.flush(seq, clock); };
  f.add("a");
  f.write("a", 1, "run_started", at);
  await flushAt(0, 1);
  await flushAt(1000, 1);
  await flushAt(3000, 1);
  assert.deepEqual(due(), [["a", at + 7000]], "a: three failures, the next 4 s later");
  f.add("b");
  f.write("b", 2, "run_started", at + 4000);
  await flushAt(4000, 2);
  assert.deepEqual(calls.at(-1), ["b"]);
  assert.deepEqual(due(), [["a", at + 7000], ["b", at + 7000]], "b's failure joins a's retry instead of its own 1 s");
  assert.equal(runReportDueAt(f.sql), at + 7000);
  healthy = true;
  f.add("c");
  f.write("c", 3, "run_started", at + 5000);
  assert.equal((await flushAt(5000, 3)).full, true, "the caller re-arms the alarm for the backlog");
  assert.deepEqual(calls.at(-1), ["c"]);
  assert.deepEqual(due(), [["a", at + 5000], ["b", at + 5000]], "a success makes the waiting reports due now");
  assert.equal((await flushAt(5000, 3)).full, false);
  assert.deepEqual(calls.at(-1), ["a", "b"]);
  assert.deepEqual(due(), []);
});

test("peekRunReport and ackRunReport inspect and acknowledge matching sequence only", async t => {
  const f = setup(async () => {});
  t.after(() => f.sql.db.close());
  f.add("run-1");
  const at = Date.now();
  assert.equal(peekRunReport(f.sql, "run-1"), null);
  assert.equal(f.write("run-1", 4, "run_failed", at, { code: "model_error", providerError: "rate_limit" }), true);
  assert.deepEqual(peekRunReport(f.sql, "run-1"), {
    runId: "run-1",
    seq: 4,
    billingMode: "platform",
    toolErrorCount: 0,
    status: "failed",
    at,
    errorCode: "model_error",
    providerError: "rate_limit",
  });
  assert.equal(ackRunReport(f.sql, "run-1", 3), false, "mismatched seq must not delete outbox row");
  assert.ok(peekRunReport(f.sql, "run-1"));
  assert.equal(ackRunReport(f.sql, "run-1", 4), true, "matching seq deletes outbox row");
  assert.equal(peekRunReport(f.sql, "run-1"), null);
  assert.equal(runReportDueAt(f.sql), null);
});

test("a paused report snapshots only dimensions and measurements, including zero latency", async t => {
  const sent: RunReport[] = [];
  const f = setup(async (_, reports) => { sent.push(...reports); });
  t.after(() => f.sql.db.close());
  f.add("paused");
  const at = Date.now();
  f.sql.exec("INSERT INTO config VALUES (1, ?)", JSON.stringify({ definition: "demo", instructions: "private" }));
  f.sql.exec(`UPDATE runs SET billing_model = 'mock/default', started_at = ?, config_hash = '1234567890abcdef',
    usage_json = ?, tool_calls_json = ?, files_changed_json = ?`, at - 50,
    JSON.stringify({ byok: true, firstTokenMs: 0, firstToolMs: 10, costUsd: 0.2, inputTokens: 9, outputTokens: 3,
      cacheReadTokens: 5, cacheWriteTokens: 1, agentMs: 30, vmMs: 4, extra: "private" }),
    JSON.stringify([{ ok: false, name: "private" }]), JSON.stringify(["private"]));
  f.write("paused", 1, "input_required", at);
  f.sql.exec("UPDATE runs SET usage_json = '{}'");
  await f.flush(1, at);
  assert.deepEqual(sent, [{
    runId: "paused", seq: 1, status: "input_required", at, startedAt: at - 50, configHash: "1234567890abcdef",
    model: "mock/default", definitionSlug: "demo", billingMode: "byok", firstTokenMs: 0, firstToolMs: 10,
    costUsd: 0.2, inputTokens: 9, outputTokens: 3, cacheReadTokens: 5, cacheWriteTokens: 1, agentMs: 30, vmMs: 4,
    toolCallCount: 1, toolErrorCount: 1, filesChangedCount: 1,
  }]);
});
