import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import type { UsageAgentIndexTestTenant } from "./fixtures/usage-agent-index-worker.ts";

type AgentDays = Awaited<ReturnType<UsageAgentIndexTestTenant["agentDays"]>>;
type ByAgent = Awaited<ReturnType<UsageAgentIndexTestTenant["byAgent"]>>;
type Settlement = Awaited<ReturnType<UsageAgentIndexTestTenant["settleTwice"]>>;
type SchemaWake = Awaited<ReturnType<UsageAgentIndexTestTenant["schemaWake"]>>;
type Prune = Awaited<ReturnType<UsageAgentIndexTestTenant["pruneRetentionBoundary"]>>;

test("TenantDO agent usage index bounds reads, survives schema wake, and is maintained on writes", { timeout: 120_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "camelrun-usage-agent-index-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "wrangler.json");
  writeFileSync(config, JSON.stringify({
    name: "usage-agent-index-test",
    main: fileURLToPath(new URL("./fixtures/usage-agent-index-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    durable_objects: { bindings: [{ name: "TEST_TENANT", class_name: "UsageAgentIndexTestTenant" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["UsageAgentIndexTestTenant"] }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none", inspector: false } });
  t.after(() => worker.dispose());
  const send = async <T>(mode: string, body: Record<string, unknown> = {}): Promise<T> => {
    const res = await worker.fetch(`https://usage-index.test/${mode}`, {
      method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return res.json() as Promise<T>;
  };

  const agents = 40;
  const days = 30;
  const agentId = "agt_2";
  const limits = [100, 5];
  await send("init");
  await send("seed", { agents, days: 90 });
  assert.equal(await send<boolean>("drop-index"), false);

  const agentBefore = await send<AgentDays>("agent-days", { agentId, days });
  const listsBefore: ByAgent[] = [];
  for (const limit of limits) listsBefore.push(await send<ByAgent>("by-agent", { days, limit }));

  const firstWake = await send<SchemaWake>("schema-wake");
  assert.equal(firstWake.hasIndex, true, "schema wake creates the index on the seeded table");
  assert.ok(firstWake.build, "the schema step ran the CREATE INDEX");
  console.log(`USAGE_INDEX build: tableRows=${firstWake.tableRows} rowsRead=${firstWake.build.rowsRead} rowsWritten=${firstWake.build.rowsWritten}`);
  // Building the index on an existing table writes one entry per row, plus its sqlite_master row, once.
  assert.equal(firstWake.build.rowsWritten, firstWake.tableRows + 1);
  const secondWake = await send<SchemaWake>("schema-wake");
  assert.deepEqual({ hasIndex: secondWake.hasIndex, rowsChanged: secondWake.rowsChanged, written: secondWake.build?.rowsWritten },
    { hasIndex: true, rowsChanged: 0, written: 0 });

  const agentAfter = await send<AgentDays>("agent-days", { agentId, days });
  await t.test("agent days use an agent and date range search", () => {
    assert.equal(agentBefore.statements.length, 1);
    assert.equal(agentAfter.statements.length, 1);
    const [before] = agentBefore.statements;
    const [after] = agentAfter.statements;
    const rows = agentAfter.result.length;
    console.log(`USAGE_INDEX agent-days: before=${before.rowsRead} after=${after.rowsRead} rows=${rows}`);
    t.diagnostic(`agent-days before plan=${JSON.stringify(before.plan)}`);
    t.diagnostic(`agent-days after plan=${JSON.stringify(after.plan)}`);
    assert.match(after.plan.join("\n"), /SEARCH usage_agent_daily USING INDEX idx_usage_agent_daily_agent_day \(agent_id=\? AND day>\?\)/);
    assert.deepEqual(agentAfter.result, agentBefore.result);
    assert.equal(rows, 2 * days);
    assert.ok(before.rowsRead >= days * (agents + agents / 2), "the old plan reads every agent's rows in range");
    // With the query's sort, workerd counted two reads per result plus one extra range read.
    assert.ok(after.rowsRead <= 2 * rows + 1, "the new plan reads only the selected agent's range");
  });

  for (const [i, limit] of limits.entries()) {
    const before = listsBefore[i];
    const after = await send<ByAgent>("by-agent", { days, limit });
    await t.test(`by-agent limit ${limit} keeps bounded searches`, () => {
      assert.equal(before.statements.length, 2);
      assert.equal(after.statements.length, before.statements.length);
      for (const [phase, measured] of [["before", before], ["after", after]] as const) {
        for (const [j, { rowsRead, plan }] of measured.statements.entries()) {
          console.log(`USAGE_INDEX by-agent limit=${limit} ${phase} statement=${j + 1} rowsRead=${rowsRead} plan=${JSON.stringify(plan)}`);
        }
        for (const { plan } of measured.statements) {
          assert.ok(plan.length > 0);
          // SQLite prints constraints only on SEARCH lines: any SCAN of the table or its indexes reads every day kept.
          for (const detail of plan) {
            assert.doesNotMatch(detail, /^SCAN\b.*\busage_agent_daily\b/, `unbounded scan: ${detail}`);
          }
        }
      }
      assert.deepEqual(after.result, before.result);
      const ranked = Math.min(agents, limit);
      assert.equal(after.result.agents.length, ranked);
      assert.equal(after.result.otherAgents?.count ?? 0, Math.max(0, agents - limit));
      // The top agents' rows are read with one index seek per ranked agent. Each seek costs two reads the range
      // scan doesn't (its entry in the ranked list and the index entry past its last day), and skips every row of
      // the agents that aren't ranked.
      const seekOverhead = 2 * ranked;
      for (const [j, statement] of after.statements.entries()) {
        assert.ok(statement.rowsRead <= before.statements[j].rowsRead + seekOverhead,
          `statement ${j + 1} reads ${statement.rowsRead} rows with the index, ${before.statements[j].rowsRead} without`);
      }
      if (limit < agents) {
        assert.ok(after.statements[0].rowsRead < before.statements[0].rowsRead, "unranked agents' rows are skipped");
      }
      assert.ok(after.rowsRead <= before.rowsRead + seekOverhead, "the full call reads no more than the seeks add");
    });
  }

  await t.test("settlement adds one index write for a new row and none for an update", async () => {
    const after = await send<Settlement>("settle", { agentId: "agt_settle_indexed" });
    assert.equal(await send<boolean>("drop-index"), false);
    const before = await send<Settlement>("settle", { agentId: "agt_settle_unindexed" });
    for (const [phase, pair] of [["before", before], ["after", after]] as const) {
      for (const [kind, measurement] of [["new", pair.first], ["update", pair.second]] as const) {
        assert.equal(measurement.result.settled, true);
        assert.equal(measurement.statements.length, 1);
        assert.match(measurement.statements[0].sql, /^INSERT INTO usage_agent_daily\b/);
        t.diagnostic(`settle ${kind} ${phase} plan=${JSON.stringify(measurement.statements[0].plan)}`);
      }
    }
    const newBefore = before.first.statements[0].rowsWritten;
    const newAfter = after.first.statements[0].rowsWritten;
    const updateBefore = before.second.statements[0].rowsWritten;
    const updateAfter = after.second.statements[0].rowsWritten;
    console.log(`USAGE_INDEX settle: new before=${newBefore} after=${newAfter} update before=${updateBefore} after=${updateAfter}`);
    assert.equal(newAfter, newBefore + 1);
    assert.equal(updateAfter, updateBefore);
  });

  await t.test("ops pruning removes the expired row from the index", async () => {
    assert.equal((await send<SchemaWake>("schema-wake")).hasIndex, true);
    const pruned = await send<Prune>("prune");
    assert.deepEqual(pruned.before, ["age-401", "age-400"]);
    assert.deepEqual(pruned.after, ["age-400"]);
    if (pruned.integrity !== undefined) {
      assert.deepEqual(pruned.integrity, ["ok"]);
      t.diagnostic("PRAGMA quick_check returned ok");
    }
  });
});
