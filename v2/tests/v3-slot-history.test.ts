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
hooks.deregister();

async function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const { ctx } = agentContext(agentStorage(db, new Map()));
  const tenant = new TenantDO(ctx, {} as Env);
  await tenant.initTenant({ tenantId: "team", name: "Team", keyId: "key", keyPrefix: "test", keyHash: "test", concurrencyLimit: 2 });
  const sql = ctx.storage.sql;
  const base = Date.now() - 100_000;
  sql.exec("UPDATE tenant_profile SET created_at=?", base);
  sql.exec("UPDATE tenant_kv SET v=? WHERE k='slot_history_since'", base);
  const hold = (run: string, session: string, start: number, end: number) =>
    upsertActiveLeaseSync(tenant as unknown as Tenant, run, session, base + start, base + end);
  const enqueue = (run: string, session: string, start: number, end: number, cause = "concurrency") =>
    sql.exec("INSERT INTO admission_queue(run_id,agent_id,enqueued_at,expires_at,reason) VALUES(?,?,?,?,?)",
      run, session, base + start, base + end, cause);
  const read = (since: number, until: number, options = {}) => tenant.getSlotHistory({
    since: String(base + since), until: String(base + until), bucketMs: "100", ...options,
  });
  const setLimit = (at: number, n: number) => sql.exec("UPDATE tenant_profile SET concurrency_limit=?,limits_updated_at=?", n, base + at);
  return { sql, base, hold, enqueue, read, setLimit };
}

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
  const nextTrim = Math.ceil((SLOT_HISTORY_ROWS + 128) / 128) * 128;
  sql.exec("INSERT INTO slot_history(id,start,end,session) VALUES(?,?,?,'new')", nextTrim, base + 170, base + 200);
  const clipped = await read(0, 149);
  assert.equal(clipped.coverage.availableSince, base + 40);
  assert.equal(clipped.coverage.truncated, true);
  assert.deepEqual(clipped.buckets.map(b => [b.start - base, b.end - base, b.running]), [[40, 100, 1], [100, 150, 1]]);
  assert.deepEqual((await read(0, 39)).buckets, []);
  assert.equal((await read(500, 599)).buckets[0].running, 0);
});
