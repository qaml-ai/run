import assert from "node:assert/strict";
import test from "node:test";
import { reportFixture, until, type AgentListView } from "./helpers/run-report.ts";

test("new AgentDO retains reports until the old TenantDO upgrades", { timeout: 90_000 }, async t => {
  const f = await reportFixture(t);
  const fresh = (await f.call<AgentListView["agents"]>("tenant", "list"))[0]!;
  const { latestRun, needsInput, effectiveModel, keyScope, ...oldFields } = fresh;
  assert.equal(effectiveModel, fresh.model);
  assert.equal(keyScope, null);
  assert.equal(latestRun, null);
  assert.equal(needsInput, false);
  await f.mode("old");
  assert.deepEqual((await f.view()).agents, [oldFields], "every legacy field has the same value on the same state");
  const run = await f.agent.run("during rollout");
  assert.equal(run.status, "completed");
  const [row] = await until(f.rows, rows => rows.some(r => r.run_id === run.id && r.status === "completed" && r.attempts > 0),
    "missing reportRunStates to back off");
  const old = await f.view();
  assert.deepEqual(Object.keys(old), ["agents"]);
  const previous = old.agents[0]!;
  assert.deepEqual(Object.keys(previous).sort(),
    ["id", "key", "model", "repoId", "branch", "definition", "running", "createdAt", "updatedAt"].sort());
  assert.equal(previous.id, f.agent.id);
  assert.equal(previous.running, false);
  const oldPage = await f.page("limit=5");
  assert.deepEqual(Object.keys(oldPage), ["agents", "total"]);
  assert.deepEqual(Object.keys(oldPage.agents[0]!).sort(), Object.keys(previous).sort());

  await f.mode("healthy");
  // Only the list is polled. The periodic job must wake the agent and deliver its retained terminal event.
  const current = await until(f.view, v => v.agents[0]?.latestRun?.id === row.run_id, "delivery after upgrade");
  assert.equal(current.agents[0]?.latestRun?.status, "completed");
  assert.deepEqual(current.failures24h, { runs: 0, agents: 0 });
  await until(f.rows, rows => rows.length === 0, "acknowledgement after upgrade");
  const page = await f.page("limit=5");
  assert.deepEqual(page.failures24h, { runs: 0, agents: 0 });
  assert.equal(page.agents[0]?.failedRuns24h, 0);
  assert.deepEqual(page.agents, current.agents);

  const legacyRpc = await f.call<AgentListView["agents"]>("tenant", "list");
  const { failedRuns24h: _count, ...expected } = current.agents[0]!;
  assert.deepEqual(legacyRpc, [expected], "an old Worker can keep using listAgents()");
  for (const key of Object.keys(previous) as Array<keyof typeof previous>) {
    if (key !== "updatedAt") assert.deepEqual(legacyRpc[0]![key], previous[key]);
  }
  assert.ok(legacyRpc[0]!.updatedAt! >= previous.updatedAt!);

  await f.mode("view-error");
  assert.equal((await f.response()).status, 503, "ordinary RPC failures propagate");
});

test("old AgentDO still exposes lease activity through the new TenantDO", { timeout: 90_000 }, async t => {
  const f = await reportFixture(t, true);
  const run = await f.agent.run("before reports");
  assert.equal(run.status, "completed");
  await f.call("tenant", "acquire", { agentId: f.agent.id, runId: "old-lease" });
  const view = await f.view();
  const agent = view.agents[0]!;
  assert.equal(agent.latestRun, null);
  assert.equal(agent.needsInput, false);
  assert.equal(agent.running, true);
  assert.equal(agent.failedRuns24h, 0);
  assert.deepEqual(view.failures24h, { runs: 0, agents: 0 });
  await f.call("tenant", "release", { runId: "old-lease" });
  assert.equal((await f.view()).agents[0]?.running, false);
  assert.deepEqual(await f.rows(), []);
});
