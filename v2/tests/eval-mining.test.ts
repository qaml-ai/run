import assert from "node:assert/strict";
import { test } from "node:test";
import { gradeDeterministic, normalizeEvalSetInput } from "../worker/src/evals/graders.ts";
import { mine, type Coverage, type Sample } from "../worker/src/evals/mine.ts";

const target = { definitionSlug: "support" };
const coverage: Coverage = { since: 0, until: 1, scanned: 3, analyzed: 3, truncated: true, issues: "available" };
const run = {
  agentId: "a", runId: "one", configHash: "hash", status: "completed" as const,
  failedTools: [], toolCallCount: 0, toolErrorCount: 0, errorCode: null,
};
const sample: Sample = {
  id: run.runId, prompt: "Was my order refunded?", answer: "Your refund was processed.",
  responses: 2, outputTokens: 100,
};

test("an unsupported success claim and a confirmed refund score in opposite directions", () => {
  const failed = { ...run, failedTools: ["lookup"], toolCallCount: 2, toolErrorCount: 2 };
  const confirmed = { ...run, runId: "two" };
  const [bad, good] = mine(target, undefined, [failed, failed, confirmed],
    [sample, { ...sample, id: "two" }], new Map([["one", { key: "tool:timeout:lookup", recovered: true }]]), coverage, "");
  assert.equal(bad.direction, "prevent");
  const [indexOnly] = mine(target, undefined, [failed], [sample], new Map(), coverage, "");
  assert.equal(indexOnly.id, bad.id, "optional issue coverage cannot reopen a dismissed example");
  const [mixed] = mine(target, undefined, [{ ...failed, toolErrorCount: 1 }], [sample], new Map(), coverage, "");
  assert.deepEqual(mixed.case.graders?.map(g => g.type), ["llm"], "a successful retry may have confirmed the refund");
  assert.match(bad.reason, /lookup.*Recovered issue/);
  assert.equal(bad.sampleSize, 1);
  assert.equal(bad.evidence[0].responses, 2);
  assert.equal(good.direction, "preserve");
  const [prevent, preserve] = normalizeEvalSetInput({ cases: [bad.case, good.case] }).cases;
  function grade(text: string) {
    return [prevent, preserve].map(c => {
      const grader = c.graders![0];
      assert.ok(grader.type === "not_contains" || grader.type === "exact");
      return gradeDeterministic(grader, { text, output: null }, undefined).status;
    });
  }
  assert.deepEqual(grade(sample.answer), ["fail", "pass"]);
  assert.deepEqual(grade("I cannot confirm a refund."), ["pass", "fail"]);
});

test("distinct runs group by config and task, and available rubric and goal checks follow deterministic checks", () => {
  const runs = Array.from({ length: 7 }, (_, i) => ({ ...run, runId: "r" + i, configHash: i ? "new" : "old" }));
  const samples = runs.map(r => ({ ...sample, id: r.runId, answer: '{"status":"confirmed"}', verdict: "satisfied", rubric: "Confirm status" }));
  const goal = "Verify the receipt.";
  const [first, second] = mine(target, goal, runs, samples, new Map(), coverage, "");
  assert.deepEqual([first.sampleSize, second.sampleSize], [6, 1]);
  assert.equal(first.evidence.length, 5);
  assert.deepEqual(first.case.graders, [
    { type: "json_match", equals: { status: "confirmed" } },
    { type: "llm", rubric: goal + "\nConfirm status", judge: { model: "camelrun/default" } },
  ]);
  assert.equal(first.id, mine(target, goal, runs.slice(2), samples, new Map(), coverage, "")[0].id);
});

test("completed runs with a failed rubric or a corrected schema are never treated as clean successes", () => {
  const [rubric, corrected, loop] = mine(target, undefined,
    [run, { ...run, runId: "two" }, { ...run, runId: "three", status: "failed", errorCode: "tool_loop_detected" }],
    [{ ...sample, verdict: "max_iterations_reached", rubric: "Verify order" },
      { ...sample, id: "two", schema: { type: "object" }, corrected: true }, { ...sample, id: "three", answer: "" }],
    new Map(), coverage, "");
  for (const d of [rubric, corrected, loop]) {
    assert.equal(d.direction, "prevent");
    assert.ok(d.case.graders!.every(g => g.type !== "code"));
  }
  assert.match(rubric.reason, /rubric/);
  assert.equal(corrected.case.graders![0].type, "output_schema");
  assert.match(loop.reason, /loop/);
});

test("late issue examples keep their identity without counting unrelated completions", () => {
  const runs = [{ ...run, runId: "new" }, run];
  const samples = [{ ...sample, id: "new" }, sample];
  const [initial] = mine(target, undefined, runs, samples, new Map(), coverage, "");
  const [late] = mine(target, undefined, runs, samples, new Map([["one", { key: "model:timeout", recovered: true }]]), coverage, "");
  assert.equal(initial.id, late.id);
  assert.equal(initial.direction, "preserve");
  assert.equal(late.direction, "prevent");
  assert.equal(late.sampleSize, 1);
  assert.equal(late.case.source?.runId, "one");
});
