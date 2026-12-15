import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { experimentResults } from "../worker/src/tenant/experiment-results.ts";
import { indexRunReport, listRuns } from "../worker/src/tenant/runs-index.ts";
import { parseRunsList } from "../worker/src/runs-observability.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

test("experiment samples survive report replay and count terminal runs once, including multiple goals", t => {
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  const runtime = readFileSync(new URL("../worker/src/tenant/runtime.ts", import.meta.url), "utf8");
  sql.exec(runtime.match(/CREATE TABLE IF NOT EXISTS runs_index [\s\S]+?WITHOUT ROWID/)![0]);
  for (const table of ["credit_ledger", "starter_credit_refs", "infra_credit_refs"]) {
    sql.exec(`CREATE TABLE ${table} (ref_id TEXT PRIMARY KEY, kind TEXT, amount_usd REAL)`);
  }
  sql.exec("CREATE TABLE agents_index (id TEXT PRIMARY KEY, agent_key TEXT)");
  sql.exec("ALTER TABLE runs_index ADD COLUMN goal_hits_json TEXT NOT NULL DEFAULT '[]'");
  const report = { runId: "r", seq: 1, status: "running" as const, at: 1 };
  const stamp = { experimentId: "e", experimentArm: "candidate" as const };
  indexRunReport(sql, "a", { ...report, ...stamp }, null, null, 1);
  const empty = experimentResults(sql, "e");
  assert.deepEqual(empty.candidate, empty.control);
  assert.deepEqual(empty.control.completionRate, { rate: null, low: null, high: null });
  assert.equal(empty.control.p50Ms, null);
  const done = { ...report, seq: 2, status: "completed" as const, costUsd: 0.125 };
  indexRunReport(sql, "a", { ...done, durationMs: 0 }, null, null, 2);
  indexRunReport(sql, "a", done, null, null, 3);
  const [item] = listRuns(sql, parseRunsList({})).runs;
  assert.equal(item.experimentId, "e");
  assert.equal(item.experimentArm, "candidate");
  sql.exec(`UPDATE runs_index SET goal_hits_json = '[{"goal":"a"},{"goal":"b"}]'`);
  indexRunReport(sql, "a", { ...done, runId: "elsewhere", ...stamp, experimentId: "other" }, null, null, 3);
  for (let i = 1; i <= 9; i++) {
    indexRunReport(sql, "a", { ...done, ...stamp, runId: String(i), durationMs: i,
      status: i <= 4 ? "completed" : i === 9 ? "cancelled" : "failed" }, null, null, 3);
  }
  const { control, candidate, significance } = experimentResults(sql, "e");
  assert.deepEqual(control, empty.control);
  assert.deepEqual([candidate.runs, candidate.completed, candidate.failed, candidate.goalHits, candidate.costUsd],
    [10, 5, 4, 1, 1.25]);
  assert.deepEqual([candidate.p50Ms, candidate.p90Ms], [4, 8]);
  assert.equal(candidate.goalRate.rate, 0.1);
  assert.equal(candidate.failureRate.rate, 0.4);
  assert.equal(candidate.completionRate.rate, 0.5);
  assert.equal(candidate.completionRate.low?.toFixed(4), "0.2366");
  assert.equal(candidate.completionRate.high?.toFixed(4), "0.7634");
  assert.equal(significance, "Not significant yet");
  // One provider receipt posts later. A similar prefix and a grant must not enter this arm's cost.
  sql.exec(`INSERT INTO credit_ledger VALUES
    ('cost:a:r:1','usage',-0.25), ('cost:a:r2:1','usage',-1), ('cost:a:r:2','grant',1)`);
  assert.equal(experimentResults(sql, "e").candidate.costUsd, 1.5);
  indexRunReport(sql, "a", { ...done, ...stamp, runId: "own", billingMode: "byok", costUsd: 40 }, null, null, 4);
  sql.exec("INSERT INTO credit_ledger VALUES ('run:own','usage',-0.25), ('search:a:own:1','usage',-0.125)");
  sql.exec("INSERT INTO starter_credit_refs VALUES ('run:own','usage',0.125)");
  assert.equal(experimentResults(sql, "e").candidate.costUsd, 2);
  for (let i = 0; i < 20; i++) {
    indexRunReport(sql, "a", { ...done, ...stamp, runId: "c" + i, experimentArm: "control" }, null, null, 3);
  }
  const final = experimentResults(sql, "e");
  assert.equal(final.control.p90Ms, null);
  assert.equal(final.control.failureRate.low, 0);
  assert.equal(final.control.completionRate.high, 1);
  assert.equal(final.significance, "Completion intervals do not overlap");
});
