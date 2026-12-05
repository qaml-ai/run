import assert from "node:assert/strict";
import test from "node:test";
import { reportFixture, until } from "./helpers/run-report.ts";

test("run report delivery across AgentDO and TenantDO", { timeout: 90_000 }, async t => {
  const f = await reportFixture(t);
  const indexed = async () => (await f.view()).agents[0]!;
  const report = (reports: unknown, agentId = f.agent.id) => f.call("tenant", "report", { agentId, reports });

  await t.test("an RPC error leaves the report beside the terminal run until the periodic alarm delivers", async () => {
    await f.mode("failure");
    const run = await f.agent.run("tenant unavailable");
    const [pending] = await until(f.rows, rows => rows.some(r => r.run_id === run.id && r.status === "completed" && r.attempts > 0),
      "terminal report with backoff");
    assert.equal((await f.agent.getRun(run.id)).status, "completed");
    assert.ok(pending.next_attempt_at > Date.now() - 1000);
    assert.equal((await indexed()).latestRun, null);
    await f.mode("healthy");
    const row = await until(indexed, a => a.latestRun?.id === run.id, "periodic delivery");
    assert.equal(row.latestRun?.status, "completed");
    await until(f.rows, rows => rows.length === 0, "acknowledged report removed");
  });

  await t.test("old acknowledgement leaves a newer sequence queued and triggers another flush", async () => {
    await f.mode("replace-on-ack");
    await f.call("agent", "start", { runId: "ack-race" });
    const [newer] = await until(f.rows, rows => rows.some(r => r.run_id === "ack-race" && r.status === "completed" && r.attempts > 0),
      "newer report after the old ack");
    assert.equal((await indexed()).latestRun?.status, "running");
    // Simulate a long outage and force the next alarm attempt due.
    const before = Date.now();
    await f.call("agent", "periodic", { attempts: 12 });
    const [backedOff] = await f.rows();
    assert.equal(backedOff.seq, newer.seq);
    assert.equal(backedOff.attempts, 13);
    assert.ok(backedOff.next_attempt_at >= before + 3_600_000 && backedOff.next_attempt_at <= Date.now() + 3_600_000);
    await f.mode("healthy");
    await f.call("agent", "periodic", { attempts: 13, expired: true });
    assert.deepEqual(await f.rows(), []);
    assert.equal((await indexed()).latestRun?.status, "running", "seven-day-old report was dropped before sending");
  });

  await t.test("out-of-order and duplicate failures count once, and malformed reports are skipped", async () => {
    const at = Date.now();
    const terminal = { runId: "newest", seq: 10_002, status: "failed", at, errorCode: "model_error", providerError: "x".repeat(100) };
    const earlier = { runId: "earlier", seq: 10_001, status: "failed", at: at - 1, errorCode: "insufficient_credits" };
    await report([terminal, { ...terminal, seq: 10_004, at: 1.1 }, { ...terminal, seq: 10_005, providerError: 3 }]);
    await report([terminal, earlier, null]);
    await report(Array(51).fill({ ...terminal, runId: "oversize", seq: 10_099 }));
    await report([{ ...earlier, seq: 9999, runId: "yesterday", at: at - 25 * 3_600_000 }]);
    const v = await f.view();
    assert.deepEqual(v.agents[0]!.latestRun, { id: "newest", status: "failed", at, error: { code: "model_error", providerError: "x".repeat(64) } });
    assert.equal(v.agents[0]!.failedRuns24h, 2);
    assert.deepEqual(v.failures24h, { runs: 2, agents: 1 });

    await report([{ ...terminal, status: "cancelled", errorCode: "cancelled", seq: 10_003 }]);
    assert.deepEqual((await indexed()).latestRun?.error, { code: "cancelled" });
    assert.deepEqual((await f.view()).failures24h, v.failures24h);
  });

  await t.test("a report more than a minute newer wins over a higher seq: the agent was recreated", async () => {
    const stored = (await indexed()).latestRun!;
    await report([{ runId: "same-minute", seq: 5, status: "running", at: stored.at + 60_000 }]);
    assert.equal((await indexed()).latestRun?.id, stored.id, "within a minute the seq decides");
    await report([{ runId: "next-life", seq: 1, status: "running", at: stored.at + 60_001 }]);
    assert.equal((await indexed()).latestRun?.id, "next-life");
    await report([{ runId: "next-life", seq: 2, status: "completed", at: stored.at + 60_002 }]);
    assert.deepEqual((await indexed()).latestRun, { id: "next-life", status: "completed", at: stored.at + 60_002 });
  });

  await t.test("counts include agents outside the first 200, retention is bounded, and deletion survives redelivery", async () => {
    await f.call("tenant", "seed-agents");
    await f.call("tenant", "seed-expired");
    const at = Date.now();
    const old = { runId: "outside-page", seq: 1, at: at - 3_600_000, status: "failed" };
    await report([old], "seed-1");
    assert.equal(await f.call("tenant", "expired"), 5, "at most 500 expired failures pruned");
    await report([old], "seed-1");
    assert.equal(await f.call("tenant", "expired"), 5, "duplicate delivery does no pruning");
    const view = await f.view();
    assert.equal(view.agents.length, 200);
    assert.ok(!view.agents.some(a => a.id === "seed-1"));
    assert.deepEqual(view.failures24h, { runs: 3, agents: 2 });

    const expectedFailures = new Map([
      ["seed-1", 1],
      [f.agent.id, view.agents.find(a => a.id === f.agent.id)!.failedRuns24h],
    ]);
    const expectedIds = new Set([f.agent.id, ...Array.from({ length: 201 }, (_, i) => `seed-${i + 1}`)]);
    for (const order of ["recent", "id"]) {
      const query = new URLSearchParams({ limit: "200" });
      if (order === "id") query.set("order", order);
      const paged = new Map<string, (typeof view.agents)[number]>();
      let cursor: string | undefined;
      do {
        if (cursor !== undefined) query.set("cursor", cursor);
        const page = await f.page(query.toString());
        assert.deepEqual(page.failures24h, view.failures24h);
        assert.equal(page.total, 202);
        assert.ok(page.agents.length > 0);
        for (const agent of page.agents) {
          assert.ok(!paged.has(agent.id), `${agent.id} appeared twice in ${order} order`);
          assert.equal(agent.failedRuns24h, expectedFailures.get(agent.id) ?? 0, agent.id);
          paged.set(agent.id, agent);
        }
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      assert.deepEqual(new Set(paged.keys()), expectedIds);
      for (const agent of view.agents) assert.deepEqual(paged.get(agent.id), agent);
    }
    const filtered = await f.page("limit=1&prefix=seed-1");
    assert.equal(filtered.agents.length, 1);
    assert.deepEqual(filtered.failures24h, view.failures24h);
    const noAgents = await f.page("limit=5&definitionId=no-such-definition");
    assert.deepEqual(noAgents.agents, []);
    assert.deepEqual(noAgents.failures24h, view.failures24h);

    await f.call("tenant", "delete", { agentId: "seed-1" });
    await report([old], "seed-1");
    assert.deepEqual((await f.view()).failures24h, { runs: 2, agents: 1 });
    assert.deepEqual((await f.page("limit=200")).failures24h, { runs: 2, agents: 1 });
  });

  await t.test("healthy releaseSlot piggybacks terminal report without extra reportRunStates terminal RPC", async () => {
    await f.mode("healthy");
    const before = await f.call<{ releaseSlotWithReport: number; reportRunStatesTerminal: number }>("tenant", "stats");
    const run = await f.agent.run("piggyback terminal report");
    assert.equal(run.status, "completed");
    await until(indexed, a => a.latestRun?.id === run.id && a.latestRun?.status === "completed", "piggybacked terminal report");
    await until(f.rows, rows => rows.length === 0, "acked outbox row removed");
    const after = await f.call<{ releaseSlotWithReport: number; reportRunStatesTerminal: number }>("tenant", "stats");
    assert.equal(after.releaseSlotWithReport, before.releaseSlotWithReport + 1);
    assert.equal(after.reportRunStatesTerminal, before.reportRunStatesTerminal);
  });

  await t.test("lost releaseSlot reply retains report and falls back to reportRunStates outbox delivery", async () => {
    await f.mode("lost-release-ack");
    const before = await f.call<{ releaseSlotWithReport: number; reportRunStatesTerminal: number }>("tenant", "stats");
    const run = await f.agent.run("lost release reply");
    assert.equal(run.status, "completed");
    const row = await until(indexed, a => a.latestRun?.id === run.id && a.latestRun?.status === "completed", "fallback reportRunStates delivery");
    assert.equal(row.latestRun?.status, "completed");
    await until(f.rows, rows => rows.length === 0, "fallback cleared outbox");
    const after = await f.call<{ releaseSlotWithReport: number; reportRunStatesTerminal: number }>("tenant", "stats");
    assert.equal(after.releaseSlotWithReport, before.releaseSlotWithReport + 1);
    assert.ok(after.reportRunStatesTerminal > before.reportRunStatesTerminal, "fallback reportRunStates delivers unacked terminal report");
    await f.mode("healthy");
  });
});
