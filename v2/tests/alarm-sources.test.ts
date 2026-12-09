/**
 * scheduleNextAlarm reads its seven SQL sources in one statement (agent/alarm-sources.ts). Each part must answer what
 * the statement it replaced answered, on any data: compared here against those statements, verbatim, over random
 * tables.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readAlarmSources, readWatchableRuns } from "../worker/src/agent/alarm-sources.ts";
import { RUN_REPORT_SCHEMA, runReportDueAt } from "../worker/src/pi/run-report-outbox.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

const SCHEMA = `
  CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT NOT NULL, batched_into TEXT, settlement_enqueued_at INTEGER, started_at INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE app_webhook_deliveries (id TEXT PRIMARY KEY, next_attempt_at INTEGER NOT NULL);
  CREATE TABLE pending_channel_replies (run_id TEXT PRIMARY KEY);
  CREATE TABLE settlements (run_id TEXT PRIMARY KEY, next_attempt_at INTEGER NOT NULL);
  CREATE TABLE schedules (id TEXT PRIMARY KEY, next_due_at INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE vm_session (branch TEXT PRIMARY KEY, vm_id TEXT NOT NULL, lease_expires_at INTEGER NOT NULL);
`;

/** The statements scheduleNextAlarm ran before, as they were. */
function separately(sql: SqlStorage) {
  const delivery = sql.exec<{ due: number | null }>("SELECT MIN(next_attempt_at) AS due FROM app_webhook_deliveries").one();
  const pending = sql.exec(`SELECT 1
           FROM pending_channel_replies p
           LEFT JOIN runs r ON r.id = p.run_id
           LEFT JOIN runs pr ON pr.id = r.batched_into
           WHERE r.id IS NULL
              OR r.status IN ('completed', 'failed', 'cancelled')
              OR pr.status IN ('completed', 'failed', 'cancelled')
           LIMIT 1`).toArray().length > 0;
  const settlement = sql.exec<{ due: number | null }>("SELECT MIN(next_attempt_at) AS due FROM settlements").one().due;
  const unreconciled = sql.exec("SELECT 1 FROM runs WHERE status IN ('completed', 'failed', 'cancelled') AND settlement_enqueued_at IS NULL LIMIT 1").toArray().length > 0;
  const sched = sql.exec<{ next_due_at: number }>(`SELECT MIN(next_due_at) AS next_due_at FROM schedules WHERE enabled = 1`).toArray();
  const vm = sql.exec<{ lease_expires_at: number }>(`SELECT MIN(lease_expires_at) AS lease_expires_at FROM vm_session`).toArray();
  return {
    deliveryDue: delivery.due,
    pendingChannelReplies: pending,
    reportDue: runReportDueAt(sql),
    settlementDue: settlement,
    unreconciledRuns: unreconciled,
    scheduleDue: sched[0]?.next_due_at ? Number(sched[0].next_due_at) : null,
    vmLeaseDue: vm[0]?.lease_expires_at ? Number(vm[0].lease_expires_at) : null,
  };
}

test("readAlarmSources answers what the seven statements did, on empty and random tables", () => {
  let seed = 42;
  const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
  const statuses = ["queued", "running", "input_required", "completed", "failed", "cancelled"];
  for (let round = 0; round < 300; round++) {
    const sql = nodeSqlStorage();
    sql.exec(SCHEMA);
    sql.exec(RUN_REPORT_SCHEMA);
    const runs = rand(6);
    for (let i = 0; i < runs; i++) {
      sql.exec("INSERT INTO runs (id, status, batched_into, settlement_enqueued_at) VALUES (?, ?, ?, ?)",
        `r${i}`, statuses[rand(6)]!, rand(3) === 0 && i > 0 ? `r${rand(i)}` : null, rand(2) ? 1 : null);
    }
    for (let i = 0; i < rand(3); i++) sql.exec("INSERT OR IGNORE INTO pending_channel_replies (run_id) VALUES (?)", `r${rand(runs + 2)}`);
    for (let i = 0; i < rand(3); i++) sql.exec("INSERT INTO app_webhook_deliveries (id, next_attempt_at) VALUES (?, ?)", `d${i}`, 1000 + rand(1000));
    for (let i = 0; i < rand(3); i++) sql.exec("INSERT INTO settlements (run_id, next_attempt_at) VALUES (?, ?)", `s${i}`, 2000 + rand(1000));
    for (let i = 0; i < rand(4); i++) sql.exec("INSERT INTO schedules (id, next_due_at, enabled) VALUES (?, ?, ?)", `c${i}`, rand(4) === 0 ? 0 : 3000 + rand(1000), rand(2));
    for (let i = 0; i < rand(3); i++) sql.exec("INSERT INTO vm_session (branch, vm_id, lease_expires_at) VALUES (?, 'vm', ?)", `b${i}`, rand(4) === 0 ? 0 : 4000 + rand(1000));
    if (rand(2)) {
      sql.exec(`INSERT INTO run_reports (run_id, seq, status, at, error_code, provider_error, created_at, next_attempt_at, attempts)
        VALUES ('r0', 1, 'completed', 1, NULL, NULL, 1, ?, 0)`, 5000 + rand(1000));
    }
    const one = readAlarmSources(sql);
    const old = separately(sql);
    // A schedule or lease due at 0 counted as none before (falsy); keep that.
    assert.deepEqual({ ...one, scheduleDue: one.scheduleDue || null, vmLeaseDue: one.vmLeaseDue || null }, old, `round ${round}`);
  }
});

/** watchableRuns as it was: up to three statements. */
function watchableSeparately(sql: SqlStorage, parked: boolean, parkedUntil: number) {
  const oldest = (status: string) =>
    parked
      ? sql.exec<{ id: string; status: string; started_at: number }>(
          `SELECT id, status, started_at FROM runs
               WHERE status = ? AND batched_into IS NULL
                 AND NOT EXISTS (SELECT 1 FROM parked_waits p WHERE p.run_id = runs.id AND p.until_at > ?)
               ORDER BY started_at LIMIT 1`, status, parkedUntil).toArray()
      : sql.exec<{ id: string; status: string; started_at: number }>(
          "SELECT id, status, started_at FROM runs WHERE status = ? AND batched_into IS NULL ORDER BY started_at LIMIT 1", status).toArray();
  const running = oldest("running");
  return oldest("input_required").length > 0 ? running : [...running, ...oldest("queued")];
}

test("readWatchableRuns answers what watchableRuns' statements did, parked waits or not", () => {
  let seed = 7;
  const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
  const statuses = ["queued", "running", "input_required", "completed"];
  for (let round = 0; round < 300; round++) {
    const sql = nodeSqlStorage();
    sql.exec(SCHEMA);
    sql.exec("CREATE TABLE parked_waits (task_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, until_at INTEGER NOT NULL)");
    const runs = rand(7);
    for (let i = 0; i < runs; i++) {
      sql.exec("INSERT INTO runs (id, status, batched_into, started_at) VALUES (?, ?, ?, ?)",
        `r${i}`, statuses[rand(4)]!, rand(4) === 0 ? "rX" : null, 100 + rand(50));
    }
    for (let i = 0; i < rand(3); i++) sql.exec("INSERT OR IGNORE INTO parked_waits (task_id, run_id, until_at) VALUES (?, ?, ?)", `t${i}`, `r${rand(runs + 1)}`, rand(3) * 1000);
    for (const parked of [false, true]) {
      const until = 1000;
      // Rows only: started_at ties may order differently, so compare as the callers use them (ids and fields).
      const a = readWatchableRuns(sql, parked, until).map((r) => ({ ...r }));
      const b = watchableSeparately(sql, parked, until).map((r) => ({ ...r }));
      assert.deepEqual(a.map((r) => r.status), b.map((r) => r.status), `round ${round} parked=${parked}`);
      assert.deepEqual(a.map((r) => r.started_at), b.map((r) => r.started_at), `round ${round} parked=${parked}`);
    }
  }
});

test("readWatchableRuns excludes admission-queued waiting_slot runs when excludeWaitingSlot is true", () => {
  const sql = nodeSqlStorage();
  sql.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT NOT NULL, batched_into TEXT, started_at INTEGER NOT NULL DEFAULT 0, admission_state TEXT)`);
  sql.exec("INSERT INTO runs (id, status, started_at, admission_state) VALUES ('r_wait', 'queued', 100, 'waiting_slot')");
  sql.exec("INSERT INTO runs (id, status, started_at, admission_state) VALUES ('r_admit', 'queued', 200, 'admitted')");
  const filtered = readWatchableRuns(sql, false, 0, true);
  assert.deepEqual(filtered.map((r) => r.id), ["r_admit"]);
});
