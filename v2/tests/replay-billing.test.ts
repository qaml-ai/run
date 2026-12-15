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
});
