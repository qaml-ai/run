import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeVariant } from "../worker/src/evals/aggregate.ts";
import { rankImprovements } from "../worker/src/evals/improvement-ranking.ts";
import type { CaseResult, EvalCase } from "../worker/src/evals/types.ts";

const cases: EvalCase[] = Array.from({ length: 8 }, (_, i) => ({
  id: String(i), input: { prompt: String(i) }, tags: i ? [] : ["protected"],
}));

function arm(variant: string, passed: number[], costUsd = 1, durationMs = 10, trials = 1): CaseResult[] {
  return passed.flatMap((n, i) => Array.from({ length: trials }, (_, trial): CaseResult => ({
    variant, caseId: String(i), trial, status: trial < n ? "pass" : "fail",
    score: Number(trial < n), graders: [], outputExcerpt: null, runRef: null,
    metrics: { costUsd, durationMs, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
  })));
}

function rank(arms: CaseResult[][], set = cases, trials = 1) {
  const summary = arms.map(rows => summarizeVariant(rows[0].variant, null, set.length * trials, rows));
  return rankImprovements({ status: "completed", summary, trials }, arms.flat(), set);
}

test("protected case regression vetoes higher lift, then rank by lift, mean agent cost and median latency", () => {
  const passes = [1, 1, 1, 1, 1, 1, 1, 0];
  const rows = rank([
    arm("baseline", [1, 0, 0, 0, 0, 0, 0, 0]),
    arm("unsafe", [0, 1, 1, 1, 1, 1, 1, 1], 0),
    arm("expensive", passes, 2),
    arm("slow", passes, 1, 50),
    arm("fast", passes),
  ]);
  assert.deepEqual(rows.map(r => r.name), ["fast", "slow", "expensive", "baseline", "unsafe"]);
  assert.equal(rows[0].lift, 0.75);
  assert.equal(rows[0].verdict, "inconclusive"); // six wins across four comparisons
  assert.deepEqual(rows[4].protectedRegressions, ["0"]);
  assert.equal(rows[4].verdict, "regressed");
});

test("many independent wins can show lift. Repeated trials and cases from one agent cannot inflate the sample", () => {
  const arms = [arm("baseline", Array(8).fill(0)), arm("candidate", Array(8).fill(1))];
  assert.equal(rank(arms)[0].verdict, "improved");
  const sourced = cases.map(c => ({ ...c, source: { agentId: "a", runId: c.id, turn: 1 } }));
  assert.equal(rank(arms, sourced)[0].verdict, "inconclusive");
  const repeated = rank([arm("baseline", [0], 1, 10, 10), arm("candidate", [10], 1, 10, 10)], cases.slice(0, 1), 10);
  assert.equal(repeated[0].lift, 1);
  assert.equal(repeated[0].verdict, "inconclusive");
});

test("partial results do not inflate lift and pending costs cannot claim a win", () => {
  const base = arm("baseline", Array(8).fill(0));
  const candidate = arm("candidate", Array(8).fill(1));
  candidate[0].metrics.costPending = true;
  const [pending] = rank([base, candidate]);
  assert.equal(pending.costUsd, null);
  assert.equal(pending.verdict, "inconclusive");
  candidate[0].metrics.costPending = false;
  candidate[0].status = "diverged";
  candidate[1].status = "grader_error";
  candidate[2].status = "run_error";
  candidate[3].status = "skipped";
  const [, partial] = rank([base, candidate]);
  assert.deepEqual([partial.passed, partial.planned, partial.diverged, partial.errored, partial.skipped], [4, 8, 1, 2, 1]);
  assert.equal(partial.lift, null);
  assert.equal(partial.verdict, "inconclusive");
});
