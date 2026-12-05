import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, it } from "node:test";
import {
  addToTally,
  classifyRunFollowups,
  emptyTally,
  isCorrection,
  jaccard,
  promptTokens,
  runFollowupAllowlist,
  runFollowupEnabled,
  TERMINAL_AFTER_MS,
  type FollowupRun,
} from "../worker/src/run-followup.ts";
import { emitRunFollowups, FOLLOWUP_CURSOR_KEY, noteConfigEdit } from "../worker/src/agent/followup.ts";
import type { Agent } from "../worker/src/agent/context.ts";

// Run follow-up signals: the pure classifier, and the AgentDO pass over a real SQLite runs table.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-11-01T00:00:00Z");
const NOW = T0 + 30 * DAY;

const run = (id: string, startedAt: number, prompt: string, extra: Partial<FollowupRun> = {}): FollowupRun => ({
  id, status: "completed", prompt, startedAt, endedAt: startedAt + MIN, automated: false, steered: false, ...extra,
});
const ctx = (extra: Partial<{ now: number; configEdits: number[]; deletedAt: number | null }> = {}) =>
  ({ now: NOW, configEdits: [], deletedAt: null, ...extra });

describe("run-followup classifier", () => {
  it("tokenizes words of two or more characters, any script, lowercased", () => {
    assert.deepEqual([...promptTokens("Build a Chart, from SALES.csv — 売上 a 1")].sort(), ["build", "chart", "csv", "from", "sales", "売上"].sort());
    assert.equal(jaccard(new Set(["a", "b"]), new Set(["b", "c"])), 1 / 3);
    assert.equal(jaccard(new Set(), new Set()), 0);
  });

  it("recognises corrections only at the start of the prompt", () => {
    for (const p of ["No, use the other file", "no.", "Still failing", "That's wrong", "thats wrong", "try again please",
      "You forgot the header", "It doesn't work", "didn't work", "Not what I asked", "same error", "> still broken?",
      "this is not right", "why didn't you push"]) {
      assert.equal(isCorrection(p), true, p);
    }
    for (const p of ["Now add a chart", "Note: the file moved", "no problem, next task", "No worries — build the API",
      "Please add tests", "Is it still running?", "Nothing else"]) {
      assert.equal(isCorrection(p), false, p);
    }
  });

  it("accepted: a new, different task follows", () => {
    const { results, consumed } = classifyRunFollowups([
      run("r1", T0, "build a landing page for the bakery"),
      run("r2", T0 + HOUR, "now write the quarterly tax summary"),
    ], ctx({ now: T0 + 2 * HOUR }), true);
    assert.equal(consumed, 1, "the newest run waits: nothing after it, window open");
    assert.equal(results[0]!.class, "accepted");
    assert.equal(results[0]!.gapMs, HOUR - MIN);
    assert.equal(results[0]!.reask, false);
    assert.equal(results[0]!.terminal, false);
  });

  it("regretted: a re-ask, a correction, a steer, a cancel, a config edit", () => {
    const reask = classifyRunFollowups([
      run("r1", T0, "summarize the sales csv by region"),
      run("r2", T0 + 10 * MIN, "summarize the sales csv by region please"),
    ], ctx(), false).results[0]!;
    assert.equal(reask.class, "regretted");
    assert.equal(reask.reask, true);
    assert.ok(reask.similarity! >= 0.6);

    const correction = classifyRunFollowups([run("r1", T0, "deploy it"), run("r2", T0 + MIN * 5, "no, the staging one")], ctx(), false).results[0]!;
    assert.deepEqual([correction.class, correction.correction, correction.reask], ["regretted", true, false]);

    const steered = classifyRunFollowups([run("r1", T0, "a b c", { steered: true }), run("r2", T0 + DAY, "x y z")], ctx(), false).results[0]!;
    assert.deepEqual([steered.class, steered.steered], ["regretted", true]);

    const cancelled = classifyRunFollowups([run("r1", T0, "abc", { status: "cancelled" }), run("r2", T0 + DAY, "xyz")], ctx(), false).results[0]!;
    assert.deepEqual([cancelled.class, cancelled.cancelled, cancelled.runStatus], ["regretted", true, "cancelled"]);

    const edited = classifyRunFollowups([run("r1", T0, "write the report"), run("r2", T0 + 2 * HOUR, "new topic entirely here")],
      ctx({ configEdits: [T0 + 20 * MIN] }), false).results[0]!;
    assert.deepEqual([edited.class, edited.configEdit], ["regretted", true]);
    const lateEdit = classifyRunFollowups([run("r1", T0, "write the report"), run("r2", T0 + 2 * HOUR, "new topic entirely here")],
      ctx({ configEdits: [T0 + 40 * MIN] }), false).results[0]!;
    assert.deepEqual([lateEdit.class, lateEdit.configEdit], ["accepted", false]);
  });

  it("does not count a re-ask after a day, with too few words, or between automated identical prompts", () => {
    const late = classifyRunFollowups([run("r1", T0, "check the inbox for invoices"), run("r2", T0 + 2 * DAY, "check the inbox for invoices")], ctx(), false).results[0]!;
    assert.deepEqual([late.class, late.reask], ["accepted", false]);
    const short = classifyRunFollowups([run("r1", T0, "yes ok"), run("r2", T0 + MIN * 2, "yes ok")], ctx(), false).results[0]!;
    assert.deepEqual([short.similarity, short.reask], [null, false]);
    const scheduled = classifyRunFollowups([
      run("r1", T0, "check the inbox for invoices", { automated: true }),
      run("r2", T0 + HOUR, "check the inbox for invoices", { automated: true }),
    ], ctx(), false).results[0]!;
    assert.deepEqual([scheduled.class, scheduled.reask, scheduled.automated, scheduled.similarity], ["accepted", false, true, 1]);
  });

  it("abandoned: seven days of silence, or a delete soon after", () => {
    const silent = classifyRunFollowups([run("r1", T0, "abc def ghi")], ctx(), true);
    assert.deepEqual([silent.consumed, silent.results[0]!.class, silent.results[0]!.terminal], [1, "abandoned", true]);
    const gap = classifyRunFollowups([run("r1", T0, "abc"), run("r2", T0 + TERMINAL_AFTER_MS + DAY, "abc")], ctx(), false).results[0]!;
    assert.deepEqual([gap.class, gap.terminal, gap.reask], ["abandoned", true, false]);
    const deleted = classifyRunFollowups([run("r1", NOW - HOUR, "abc")], ctx({ deletedAt: NOW - HOUR + 10 * MIN }), true).results[0]!;
    assert.deepEqual([deleted.class, deleted.deleted, deleted.terminal], ["abandoned", true, false]);
    const deletedLater = classifyRunFollowups([run("r1", NOW - 3 * HOUR, "abc")], ctx({ deletedAt: NOW }), true).results[0]!;
    assert.deepEqual([deletedLater.deleted, deletedLater.terminal], [false, true]);
  });

  it("waits on open runs, and passes over open runs older than the window", () => {
    const open = classifyRunFollowups([run("r1", NOW - HOUR, "abc", { status: "running", endedAt: null }), run("r2", NOW, "x")], ctx(), true);
    assert.deepEqual([open.consumed, open.results.length], [0, 0]);
    const stale = classifyRunFollowups([
      run("r1", T0, "abc", { status: "input_required", endedAt: null }), run("r2", T0 + DAY, "one two three"), run("r3", T0 + 2 * DAY, "four five six"),
    ], ctx(), true);
    assert.deepEqual([stale.consumed, stale.results.map((r) => r.runId)], [3, ["r2", "r3"]]);
  });

  it("tallies coverage and classes over completed runs", () => {
    const { results } = classifyRunFollowups([
      run("r1", T0, "aaa bbb ccc"), run("r2", T0 + MIN * 3, "no that is wrong"), run("r3", T0 + DAY, "different thing to do"),
      run("r4", T0 + 20 * DAY, "zzz"),
    ], ctx(), true);
    const tally = results.reduce(addToTally, emptyTally());
    assert.deepEqual(tally.completedByClass, { accepted: 1, regretted: 1, abandoned: 2 });
    assert.equal(tally.completedWithSignal, 2);
    assert.equal(tally.signals.correction, 1);
  });

  it("is off unless the tenant is allowlisted", () => {
    assert.equal(runFollowupAllowlist({}).size, 0);
    assert.equal(runFollowupEnabled({}, "tnt_a"), false);
    assert.equal(runFollowupEnabled({ RUN_FOLLOWUP_TENANT_IDS: " tnt_a , tnt_b," }, "tnt_b"), true);
    assert.equal(runFollowupEnabled({ RUN_FOLLOWUP_TENANT_IDS: "tnt_a" }, "tnt_c"), false);
    assert.equal(runFollowupEnabled({ RUN_FOLLOWUP_TENANT_IDS: "tnt_a" }, ""), false);
  });
});

// ---- The AgentDO pass over SQLite ----

function fakeAgent(tenantId: string, allow: string) {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE config (id INTEGER PRIMARY KEY, config_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE runs (id TEXT PRIMARY KEY, idempotency_key TEXT, status TEXT NOT NULL, while_running TEXT NOT NULL DEFAULT 'queue',
      prompt TEXT NOT NULL, batched_into TEXT, started_at INTEGER NOT NULL, ended_at INTEGER, origin_json TEXT);
    CREATE TABLE schedules (id TEXT PRIMARY KEY, prompt TEXT NOT NULL);
    CREATE TABLE runtime_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `);
  const sql = {
    exec(query: string, ...params: SQLInputValue[]) {
      const stmt = db.prepare(query);
      const rows = /\?\d+/.test(query)
        ? stmt.all(Object.fromEntries(params.map((value, i) => [String(i + 1), value])))
        : stmt.all(...params);
      return { [Symbol.iterator]: () => rows.values(), toArray: () => rows };
    },
  };
  const points: Array<{ blobs: string[]; doubles: number[] }> = [];
  const cfg = { id: "agt_1", tenantId, createdAt: T0 - DAY };
  db.prepare("INSERT INTO config (id, config_json, updated_at) VALUES (1, ?, ?)").run(JSON.stringify(cfg), T0 - DAY);
  const t = {
    env: { RUN_FOLLOWUP_TENANT_IDS: allow, ANALYTICS: { writeDataPoint: (p: { blobs: string[]; doubles: number[] }) => points.push(p) } },
    ctx: { storage: { sql } },
    readConfigOrNull: () => cfg,
    ensureSql: () => {},
  } as unknown as Agent;
  const insert = (id: string, startedAt: number, prompt: string, extra: Record<string, SQLInputValue> = {}) => {
    const row: Record<string, SQLInputValue> = { id, status: "completed", while_running: "queue", prompt, batched_into: null,
      started_at: startedAt, ended_at: startedAt + MIN, idempotency_key: null, origin_json: null, ...extra };
    const keys = Object.keys(row);
    db.prepare(`INSERT INTO runs (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...keys.map((k) => row[k]!));
  };
  return { db, t, points, insert };
}

describe("AgentDO run follow-up pass", () => {
  it("does nothing for a tenant outside the allowlist", () => {
    const { t, points, insert } = fakeAgent("tnt_x", "tnt_other");
    insert("r1", T0, "abc def ghi");
    insert("r2", T0 + HOUR, "no, that is wrong");
    assert.equal(emitRunFollowups(t, { source: "live", now: NOW }), null);
    noteConfigEdit(t, { a: 1 }, { tenantId: "tnt_x" });
    assert.equal(points.length, 0);
  });

  it("records each finished primary run once, counts only, and skips followers and steer rows", () => {
    const { t, points, insert, db } = fakeAgent("tnt_a", "tnt_a");
    insert("r1", T0, "summarize the sales csv by region");
    insert("r1s", T0 + 30_000, "SECRET steer text", { while_running: "steer", batched_into: "r1" });
    insert("r2", T0 + 5 * MIN, "summarize the sales csv by region again");
    insert("r2f", T0 + 5 * MIN + 1, "batched follower", { batched_into: "r2" });
    insert("r3", T0 + DAY, "draft an email to the landlord");
    const first = emitRunFollowups(t, { source: "live", now: NOW, sample: 5 })!;
    // r3 is the newest: nothing after it but the 7-day window closed long ago at NOW, so it is terminal.
    assert.deepEqual(points.map((p) => [p.blobs[3], p.blobs[4]]), [["r1", "regretted"], ["r2", "accepted"], ["r3", "abandoned"]]);
    assert.equal(first.tally.signals.steered, 1);
    assert.equal(first.tally.signals.reask, 1);
    assert.deepEqual(first.samples.regretted, ["r1"]);
    for (const p of points) {
      assert.equal(p.blobs[0], "run_followup");
      assert.equal(p.blobs[6], "completed");
      assert.equal(p.blobs[8], "live");
      assert.equal(p.doubles.length, 20);
      for (const b of p.blobs) assert.ok(!/sales|landlord|SECRET|region/i.test(b), "no prompt text in a point");
    }
    assert.ok(JSON.parse((db.prepare("SELECT v FROM runtime_kv WHERE k = ?").get(FOLLOWUP_CURSOR_KEY) as { v: string }).v).id === "r3");
    // Repeating writes nothing new.
    const again = emitRunFollowups(t, { source: "backfill", now: NOW })!;
    assert.equal(again.tally.runs, 0);
    assert.equal(points.length, 3);
  });

  it("waits for the next run while the window is open, then classifies on admission", () => {
    const { t, points, insert } = fakeAgent("tnt_a", "tnt_a");
    insert("r1", NOW - HOUR, "build the invoice parser for pdfs");
    emitRunFollowups(t, { source: "live", now: NOW });
    assert.equal(points.length, 0);
    insert("r2", NOW, "still failing on the second page");
    emitRunFollowups(t, { source: "live", now: NOW });
    assert.equal(points.length, 1);
    assert.equal(points[0]!.blobs[4], "regretted");
    assert.equal(points[0]!.doubles[13], 1, "correction");
  });

  it("treats schedule prompts and HTTP webhook deliveries as automated", () => {
    const { t, points, insert, db } = fakeAgent("tnt_a", "tnt_a");
    db.prepare("INSERT INTO schedules (id, prompt) VALUES ('s1', 'check the inbox for new invoices')").run();
    insert("r1", T0, "check the inbox for new invoices");
    insert("r2", T0 + HOUR, "check the inbox for new invoices");
    insert("r3", T0 + 2 * HOUR, "process this order payload now", { idempotency_key: "channel:ch_1:d1" });
    insert("r4", T0 + 3 * HOUR, "process this order payload now", { idempotency_key: "channel:ch_1:d2" });
    insert("r5", T0 + 4 * HOUR, "something else for the next run");
    emitRunFollowups(t, { source: "backfill", now: NOW });
    const byRun = Object.fromEntries(points.map((p) => [p.blobs[3], p]));
    assert.equal(byRun.r1!.blobs[4], "accepted");
    assert.equal(byRun.r1!.doubles[19], 1, "automated");
    assert.equal(byRun.r3!.blobs[4], "accepted");
    assert.equal(byRun.r3!.doubles[12], 0, "not a reask");
    assert.equal(byRun.r3!.blobs[8], "backfill");
  });

  it("records an owner's config edit only when the config changed, and uses it", () => {
    const { t, points, insert } = fakeAgent("tnt_a", "tnt_a");
    noteConfigEdit(t, { tenantId: "tnt_a", b: 1, a: 2, updatedAt: 1 }, { tenantId: "tnt_a", a: 2, b: 1, updatedAt: 5 }, T0 + 2 * MIN);
    noteConfigEdit(t, { tenantId: "tnt_a", instructions: "x" }, { tenantId: "tnt_a", instructions: "y" }, T0 + 10 * MIN);
    insert("r1", T0, "write the weekly report from notes");
    insert("r2", T0 + HOUR, "an unrelated new request here");
    emitRunFollowups(t, { source: "live", now: NOW });
    assert.equal(points[0]!.blobs[4], "regretted");
    assert.equal(points[0]!.doubles[16], 1, "config edit");
  });

  it("marks the last run deleted when the agent goes soon after it", () => {
    const { t, points, insert } = fakeAgent("tnt_a", "tnt_a");
    insert("r1", NOW - 20 * MIN, "make the slides for monday");
    emitRunFollowups(t, { source: "live", now: NOW, deletedAt: NOW });
    assert.equal(points.length, 1);
    assert.equal(points[0]!.blobs[4], "abandoned");
    assert.equal(points[0]!.doubles[17], 1, "deleted");
    assert.equal(points[0]!.doubles[0], -1, "no next run");
  });
});

// ---- Customer health's silent_failure_rate ----

describe("silent_failure_rate", async () => {
  const { registerHooks } = await import("node:module");
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "cloudflare:workflows") {
        return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
      }
      if (specifier === "cloudflare:workers") {
        return { shortCircuit: true, url: "data:text/javascript,export class WorkflowEntrypoint {} export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } } export class WorkerEntrypoint {} export class RpcTarget {}" };
      }
      return nextResolve(specifier, context);
    },
  });
  const ops = await import("../worker/src/run-followup-ops.ts");
  hooks.deregister();
  const env = (allow?: string) => ({ RUN_FOLLOWUP_TENANT_IDS: allow, CF_ANALYTICS_API_TOKEN: "t" }) as never;
  const answer = (data: unknown[]) => (async () => new Response(JSON.stringify({ data }))) as unknown as typeof fetch;

  it("is hidden while the allowlist is empty, and null outside it", async () => {
    assert.equal(await ops.readSilentFailureRate(env(undefined), "tnt_a", 30, answer([])), undefined);
    assert.equal(await ops.readSilentFailureRate(env(""), "tnt_a", 30, answer([])), undefined);
    assert.equal(await ops.readSilentFailureRate(env("tnt_b"), "tnt_a", 30, answer([])), null);
  });

  it("reads regretted and covered shares of completed runs", async () => {
    const out = await ops.readSilentFailureRate(env("tnt_a"), "tnt_a", 30, answer([
      { class: "accepted", runs: 6, with_signal: 6 }, { class: "regretted", runs: 3, with_signal: 3 },
      { class: "abandoned", runs: 1, with_signal: 0 }, { class: "bogus", runs: 9, with_signal: 9 },
    ]));
    assert.deepEqual(out, { rate: 0.3, coverage: 0.9, completed: 10, with_signal: 9, accepted: 6, regretted: 3, abandoned: 1 });
    assert.match(ops.silentFailureSql("tnt_a", 30), /blob1 = 'run_followup'[\s\S]*index1 = 'tnt_a'[\s\S]*blob7 = 'completed'/);
    assert.throws(() => ops.silentFailureSql("x' OR 1=1 --", 30));
  });
});
