import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { agentContext, agentStorage } from "./helpers/agent-storage.ts";
import { workerHooks } from "./helpers/worker-hooks.ts";
import { SLOT_HISTORY_ROWS, SLOT_RETENTION_MS } from "../worker/src/tenant/slot-ledger.ts";
import type { Env } from "../worker/src/types.ts";
import type { Tenant } from "../worker/src/tenant/context.ts";

const hooks = workerHooks();
const { TenantDO } = await import("../worker/src/tenant-do.ts");
const { upsertActiveLeaseSync } = await import("../worker/src/tenant/agents.ts");
const { ADMISSION_QUEUE_DISPATCH_RETRY_MS, ADMISSION_QUEUE_MAX_DISPATCH_ATTEMPTS, claimAndScheduleAdmissionDrainSync } =
  await import("../worker/src/tenant/admission-queue.ts");
hooks.deregister();

async function fixture(t: TestContext, ageMs = 100_000) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const { ctx } = agentContext(agentStorage(db, new Map()));
  const tenant = new TenantDO(ctx, {} as Env);
  await tenant.initTenant({ tenantId: "team", name: "Team", keyId: "key", keyPrefix: "test", keyHash: "test", concurrencyLimit: 2 });
  const sql = ctx.storage.sql;
  const base = Date.now() - ageMs;
  sql.exec("UPDATE tenant_profile SET created_at=?", base);
  sql.exec("UPDATE tenant_kv SET v=? WHERE k='slot_history_since'", base - 1);
  const hold = (run: string, session: string, start: number, end: number) =>
    upsertActiveLeaseSync(tenant as unknown as Tenant, run, session, base + start, base + end);
  const enqueue = (run: string, session: string, start: number, end: number, cause = "concurrency") =>
    sql.exec("INSERT INTO admission_queue(run_id,agent_id,enqueued_at,expires_at,reason) VALUES(?,?,?,?,?)",
      run, session, base + start, base + end, cause);
  const read = (since: number, until: number, options = {}) => tenant.getSlotHistory({
    since: String(base + since), until: String(base + until), bucketMs: "100", ...options,
  });
  const setLimit = (at: number, n: number) => sql.exec("UPDATE tenant_profile SET concurrency_limit=?,limits_updated_at=?", n, base + at);
  const drain = (at: number) => ctx.storage.transactionSync(() =>
    claimAndScheduleAdmissionDrainSync(tenant as unknown as Tenant, base + at));
  return { tenant, sql, base, hold, enqueue, read, setLimit, drain };
}

test("relative slot ranges fill exactly the requested buckets through the exclusive end", async t => {
  const hour = 3_600_000;
  const { tenant } = await fixture(t, 48 * hour);
  for (const [query, count, width] of [
    [{ since: "24h", bucketMs: "300000" }, 288, 300_000],
    [{ since: "24h" }, 24, hour],
    [{ since: "6h", until: "1h" }, 5, hour],
  ] as const) {
    const { buckets, scope, coverage } = await tenant.getSlotHistory(query);
    assert.equal(coverage.truncated, false);
    assert.equal(scope.timeRange.untilExclusive - scope.timeRange.since, count * width);
    assert.equal(buckets.length, count);
    assert.ok(buckets.every(b => b.end - b.start === width));
  }
});

test("a limit update without an explicit timestamp records the previous limit at statement time", async t => {
  const { sql } = await fixture(t);
  const before = Date.now();
  sql.exec("UPDATE tenant_profile SET concurrency_limit=3, limits_updated_at=NULL");
  const row = sql.exec<{ end: number; previous_limit: number }>("SELECT end, previous_limit FROM slot_history").one();
  assert.equal(row.previous_limit, 2);
  assert.ok(row.end >= before && row.end <= Date.now());
});

test("grouping an idle range stops after looking for active owners", async t => {
  const { sql, read } = await fixture(t);
  const exec = t.mock.method(sql, "exec");
  const page = await read(0, 99, { groupBy: "agent" });
  assert.deepEqual(page.buckets, []);
  assert.equal(page.nextCursor, null);
  assert.equal(page.coverage.truncated, false);
  assert.equal(exec.mock.calls.filter(c => /FROM active_leases/i.test(c.arguments[0])).length, 1);
});

test("buckets replay the same instant, carry prior state, and split saturation at boundaries and cap changes", async t => {
  const { sql, base, hold, enqueue, read, setLimit } = await fixture(t);
  hold("a", "one", -1000, 190);
  hold("a", "one", -500, 325); // renewed before expiry
  hold("b", "two", 25, 175);
  hold("c", "two", 50, 240); // one busy session despite two leases
  enqueue("d", "three", 50, 500);
  enqueue("e", "four", 60, 90, "rate_limit");
  assert.equal(sql.exec("SELECT count(*) n FROM slot_history").one().n, 0);
  sql.exec("UPDATE admission_queue SET state='dispatching',last_dispatch_at=? WHERE run_id='d'", base + 90);
  hold("d", "three", 90, 125);
  setLimit(130, 3);
  setLimit(150, 3);
  setLimit(210, 1);
  setLimit(600, 5); // outside the query
  const result = await read(0, 399);
  assert.equal(result.coverage.truncated, false);
  assert.equal(result.nextCursor, null);
  assert.deepEqual(result.buckets[0], {
    start: base, end: base + 100, agentId: null, peakAt: base + 60, running: 2,
    queued: 2, queuedByCause: { concurrency: 1, rate_limit: 1 },
    limitScope: "tenant", limit: 2, atLimitMs: 75, transitions: 4,
  });
  assert.deepEqual(result.buckets.map(b => [b.running, b.limit, b.atLimitMs, b.transitions]), [
    [2, 2, 75, 4], [3, 2, 30, 2], [2, 3, 90, 2], [1, 1, 25, 1],
  ]);
  const [carried] = (await read(250, 299)).buckets;
  assert.deepEqual([carried.peakAt, carried.running, carried.atLimitMs, carried.transitions], [base + 250, 1, 50, 0]);
  // A late sweep, a failed wait and a dispatch ACK must not change the past.
  sql.exec("DELETE FROM active_leases");
  sql.exec("UPDATE admission_queue SET state='failing',last_dispatch_at=? WHERE run_id='e'", base + 400);
  sql.exec("DELETE FROM admission_queue");
  assert.deepEqual((await read(0, 399)).buckets, result.buckets);
});

test("one drain closes exhausted dispatches and abandoned waits at the instant it admits a successor", async t => {
  const { sql, base, hold, enqueue, drain, read } = await fixture(t);
  // Use a drain time well before the SQLite clock. Both deadlines are still live at deletion.
  const at = 100 + ADMISSION_QUEUE_DISPATCH_RETRY_MS;
  enqueue("stuck", "one", 0, 600_000);
  sql.exec(`UPDATE admission_queue SET state='dispatching', last_dispatch_at=?, dispatch_attempts=? WHERE run_id='stuck'`,
    base + 100, ADMISSION_QUEUE_MAX_DISPATCH_ATTEMPTS);
  hold("stuck", "one", 100, 600_000);
  enqueue("gone", "two", 200, 600_000, "rate_limit");
  sql.exec("UPDATE admission_queue SET kind='stateless', waiter_expires_at=? WHERE run_id='gone'", base + at);
  enqueue("next", "three", 300, 600_000, "rate_limit");
  sql.exec("UPDATE admission_queue SET model='mock/default' WHERE run_id='next'");

  const plan = drain(at);
  assert.deepEqual(plan.toFail.map(f => f.row.run_id), ["stuck"]);
  assert.deepEqual(plan.toWakeStateless.map(w => [w.row.run_id, w.outcome.status]), [["gone", "failed"]]);
  assert.deepEqual(plan.toDispatch.map(row => row.run_id), ["next"]);
  const history = () => read(at - 1, at, { bucketMs: "1" });
  const { buckets } = await history();
  assert.deepEqual(buckets.map(b => [b.peakAt, b.running, b.queued, b.atLimitMs, b.transitions]), [
    [base + at - 1, 1, 2, 0, 0],
    [base + at, 1, 0, 0, 1],
  ]);
  sql.exec("DELETE FROM admission_queue; DELETE FROM active_leases");
  assert.deepEqual((await history()).buckets, buckets);
});

test("agent series use stable ownership and compare their own busy sessions with the shared tenant limit", async t => {
  const { sql, hold, enqueue, read } = await fixture(t);
  const a = "agent_" + "a".repeat(32), b = "agent_" + "b".repeat(32);
  for (const [id, owner] of [["one", a], ["two", b], ["three", a]]) {
    sql.exec(`INSERT INTO agents_index(id,agent_key,token_hash,sealed_token,model,created_at,updated_at,v3_agent_id)
      VALUES (?1,?1,?1,'','mock/default',1,1,?2)`, id, owner);
  }
  sql.exec("INSERT INTO definitions(slug,config_json,created_at,updated_at,v3_id) VALUES('cart','{}',1,1,?)", a);
  hold("x", "one", -10, 500);
  hold("y", "two", -10, 50);
  enqueue("wait", "three", 10, 50);
  hold("wait", "three", 50, 80);
  hold("import", "holder", 90, 100);
  assert.equal((await read(0, 99)).buckets[0].atLimitMs, 90);
  const filtered = await read(0, 99, { agent: "cart" });
  assert.equal(filtered.scope.groupBy, "agent");
  assert.deepEqual(filtered.buckets.map(r => [r.agentId, r.running, r.queued, r.atLimitMs]), [[a, 1, 1, 30]]);
  sql.exec("DELETE FROM admission_queue; DELETE FROM active_leases; DELETE FROM agents_index; DELETE FROM definitions;");
  assert.deepEqual((await read(0, 99, { agent: a })).buckets, filtered.buckets);
  const grouped = await read(0, 99, { groupBy: "agent" });
  assert.deepEqual(grouped.buckets.map(r => [r.agentId, r.atLimitMs]), [[a, 30], [b, 0], [null, 0]]);
  assert.deepEqual((await read(0, 99, { agent: "unassigned" })).buckets, [grouped.buckets[2]]);
  const first = await read(0, 199, { groupBy: "agent", bucketMs: "1" });
  assert.equal(first.nextCursor, a);
  assert.equal(first.buckets.length, 200);
  const second = await read(0, 199, { groupBy: "agent", bucketMs: "1", cursor: first.nextCursor });
  assert.equal(second.nextCursor, b);
  const last = await read(0, 199, { groupBy: "agent", bucketMs: "1", cursor: second.nextCursor });
  assert.equal(last.nextCursor, null);
  assert.equal(last.buckets[0].agentId, null);
});

test("a lapsed renewal preserves the gap and a release exactly on a boundary gives back the slot", async t => {
  const { hold, read, sql, setLimit } = await fixture(t);
  setLimit(0, 1);
  hold("run", "s", 20, 100);
  hold("run", "s", 200, 275);
  assert.deepEqual((await read(0, 299)).buckets.map(r => [r.running, r.atLimitMs]), [[1, 80], [0, 0], [1, 75]]);
  sql.exec("DELETE FROM active_leases");
  sql.exec("DELETE FROM active_leases");
  assert.equal(sql.exec("SELECT count(*) n FROM slot_history WHERE session='s'").one().n, 2);
});

test("trim advances coverage without losing long occupancy or inventing unrecorded idle buckets", async t => {
  const { base, hold, sql, read } = await fixture(t);
  hold("long", "s", -200, 500);
  const old = base - SLOT_RETENTION_MS - 100;
  sql.exec("INSERT INTO slot_history(start,end,session) VALUES(?,?,'old')", old - 20, old);
  // Jump to the end of a cleanup batch without manufacturing a storm of runs.
  sql.exec("INSERT INTO slot_history(id,start,end,session) VALUES(127,?,?,'later')", base, base + 40);
  sql.exec("INSERT INTO slot_history(start,end,session) VALUES(?,?,'last')", base + 20, base + 30);
  assert.equal(sql.exec("SELECT count(*) n FROM slot_history WHERE session='old'").one().n, 0);
  assert.equal((await read(40, 40)).buckets[0].transitions, 1);
  const retained = await read(41, 41);
  const nextTrim = Math.ceil((SLOT_HISTORY_ROWS + 128) / 128) * 128;
  sql.exec("INSERT INTO slot_history(id,start,end,session) VALUES(?,?,?,'new')", nextTrim, base + 170, base + 200);
  // The discarded decrement at +40 can no longer be reported. Coverage resumes at +41.
  assert.deepEqual((await read(40, 40)).buckets, []);
  assert.deepEqual((await read(41, 41)).buckets, retained.buckets);
  const clipped = await read(0, 149);
  assert.equal(clipped.coverage.availableSince, base + 41);
  assert.equal(clipped.coverage.truncated, true);
  assert.deepEqual(clipped.buckets.map(b => [b.start - base, b.end - base, b.running]), [[41, 100, 1], [100, 150, 1]]);
  assert.deepEqual((await read(0, 39)).buckets, []);
  assert.equal((await read(500, 599)).buckets[0].running, 0);
});
