import assert from "node:assert/strict";
import test from "node:test";
import type { Agent } from "../worker/src/agent/context.ts";
import { workerHooks } from "./helpers/worker-hooks.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

test("delayed generation receipts replace replay estimates once, even on concurrent reads", async t => {
  const hooks = workerHooks();
  t.after(() => hooks.deregister());
  const { readEvalRun } = await import("../worker/src/evals/store.ts");
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  const costs: Record<string, number> = {};
  const requests: string[][] = [];
  const tenant = {
    runGenerationCosts(refs: string[]) {
      requests.push(refs);
      return costs;
    },
  };
  const agent = {
    ensureSql() {},
    ctx: { storage: { sql } },
    env: { TENANT_DO: { idFromName: (id: string) => id, get: () => tenant } },
  } as unknown as Agent;
  const read = () => readEvalRun(agent, "id", { results: true });
  assert.equal(await read(), null);
  sql.exec(`INSERT INTO eval_runs (id, tenant_id, set_slug, set_version, status, phase, trials, max_concurrency,
    max_spend_usd, variants_json, created_at, ended_at, agent_spend_usd)
    VALUES ('id', 'tenant', '@replay', 0, 'completed', 'done', 1, 1, 10, '[]', 1, 2, 3)`);
  sql.exec(`INSERT INTO eval_results (run_id, variant, case_id, trial, status, graders_json, metrics_json)
    VALUES ('id', 'replay', 'source', 1, 'completed', '[]', ?)`,
    JSON.stringify({ costUsd: 3, costPending: true, estimates: { first: 1, second: 2 } }));
  const initial = await read();
  assert.deepEqual(initial?.results?.[0]?.metrics, { costUsd: 3, costPending: true });
  costs.first = 0.5;
  await Promise.all([read(), read()]);
  assert.equal((await read())?.spend.totalUsd, 2.5);
  assert.deepEqual(requests.at(-1), ["second"]);
  costs.second = 3;
  const final = await read();
  assert.deepEqual(final?.results?.[0]?.metrics, { costUsd: 3.5, costPending: false });
  assert.equal(final?.spend.totalUsd, 3.5);
  const count = requests.length;
  assert.deepEqual(await read(), final);
  assert.equal(requests.length, count);

  // Multiple variants have the same trial number. Refresh both the graded summary and its comparison.
  const summary = ["a", "b"].map(name => ({ name, planned: 1, diverged: 0 }));
  sql.exec("UPDATE eval_runs SET set_slug = 'mixed', summary_json = ?, agent_spend_usd = 2", JSON.stringify(summary));
  sql.exec("DELETE FROM eval_results");
  for (const { name } of summary) {
    sql.exec(`INSERT INTO eval_results (run_id, variant, case_id, trial, status, score, graders_json, metrics_json)
      VALUES ('id', ?, 'case', 1, 'pass', 1, '[]', ?)`, name, JSON.stringify({
      source: { agentId: "agt_1", runId: "run_1", turn: 1 }, replay: { calls: [] },
      durationMs: 10, inputTokens: 2, outputTokens: 1, costUsd: 1, costPending: true, estimates: { [name]: 1 },
    }));
  }
  costs.a = 0.4;
  costs.b = 1.6;
  await Promise.all([read(), read()]);
  const settled = await read();
  assert.deepEqual(settled?.summary.map(s => s.costUsd.total), [0.4, 1.6]);
  assert.equal(settled?.comparison?.deltas[0].costUsdMean, 1.2);
  assert.deepEqual(settled?.results?.map(r => r.metrics.costPending), [false, false]);
  assert.equal(settled?.spend.totalUsd, 2);
});
