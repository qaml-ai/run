import assert from "node:assert/strict";
import test from "node:test";
import { reportFixture } from "./helpers/run-report.ts";

type Counts = { total: number; needsInput: number; latestFailed: number };

test("GET /v2/agents counts waiting and failed agents across the account (V2-L26)", { timeout: 90_000 }, async t => {
  const f = await reportFixture(t);
  await f.call("tenant", "seed-status-agents", { count: 1_000 });

  const view = await f.view() as Awaited<ReturnType<typeof f.view>> & { counts?: Counts };
  assert.equal(view.agents.length, 200, "the list still holds 200 agents");
  // 1,000 seeded, the fixture's own agent and two channel agents; the two console test agents are left out.
  // needsInput: every tenth seeded agent and one channel agent. latestFailed: every tenth plus one seeded agent but
  // bulk-1, which holds a live lease (bulk-11's lease expired), and the channel agent whose key isn't a test key.
  assert.deepEqual(view.counts, { total: 1_003, needsInput: 101, latestFailed: 100 });
  const listedNeedsYou = view.agents.filter(a => a.latestRun?.status === "input_required"
    || (a.latestRun?.status === "failed" && !a.running)).length;
  assert.ok(listedNeedsYou < view.counts!.needsInput + view.counts!.latestFailed, "counts reach past the listed agents");

  // The counts cost one scan of agents_index (about a row read per agent) and two rows per live lease.
  const metered = await f.call<{ view: { counts: Counts }; reads: Array<{ sql: string; rowsRead: number }> }>("tenant", "metered-view");
  assert.deepEqual(metered.view.counts, view.counts);
  const countsRead = metered.reads.find(r => r.sql.startsWith("SELECT COUNT(*) AS total, SUM(last_run_status"));
  assert.ok(countsRead, "the counts statement ran");
  const agentRows = 1_005;
  assert.ok(countsRead.rowsRead <= agentRows + 5, `counts rows read: ${countsRead.rowsRead}`);
  const totalRead = metered.reads.reduce((n, r) => n + r.rowsRead, 0);
  console.log(`AGENT_COUNTS rows=${agentRows} countsRead=${countsRead.rowsRead} viewRead=${totalRead} viewReadWithoutCounts=${totalRead - countsRead.rowsRead}`);

  // Pages carry no counts.
  const page = await f.page("limit=5") as Awaited<ReturnType<typeof f.page>> & { counts?: Counts };
  assert.equal(page.counts, undefined);
  assert.equal(page.agents.length, 5);

  // An account object from before V2-L26 (no listAgentsView here) answers without counts: unknown, not 0.
  await f.mode("old");
  const old = await f.view() as Awaited<ReturnType<typeof f.view>> & { counts?: Counts };
  assert.equal(old.counts, undefined);
  assert.equal(old.agents.length, 200);
});
