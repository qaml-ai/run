import assert from "node:assert/strict";
import { test } from "node:test";
import { gradeDeterministic, normalizeEvalSetInput } from "../worker/src/evals/graders.ts";
import { mine, readSamples, type Coverage, type Sample } from "../worker/src/evals/mine.ts";
import type { GoalDefinition } from "../worker/src/lib/goal-matcher.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

const target = { definitionSlug: "support" };
const coverage: Coverage = { since: 0, until: 1, scanned: 3, analyzed: 3, truncated: true, issues: "available" };
const run = {
  agentId: "a", agentKey: "desk", runId: "one", startedAt: 10, endedAt: 20, goals: [], configHash: "hash", status: "completed" as const,
  failedTools: [], toolCallCount: 0, toolErrorCount: 0, errorCode: null,
};
const sample: Sample = {
  id: run.runId, prompt: "Was my order refunded?", answer: "Your refund was processed.",
  responses: 2, outputTokens: 100,
};

test("suggestions grade the recorded tool outcome, including retries, without copying call details", t => {
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  sql.db.exec(`
    CREATE TABLE runs(id, prompt, text, status, admission_origin, tool_calls_json, output_json,
      output_schema_json, output_grade_json, outcome_json, records_responses, batched_into);
    CREATE TABLE run_responses(run_id, usage_json);
    INSERT INTO runs(id,prompt,text,status,admission_origin) VALUES ('one','Find order','Order found','completed','api');
  `);
  const agent = {
    ensureSql() {}, readConfigOrNull: () => ({ tenantId: "tenant" }), ctx: { storage: { sql } },
  } as unknown as Parameters<typeof readSamples>[0];
  function draft(calls: { name: string; ok: boolean }[], goal?: string) {
    sql.exec("UPDATE runs SET tool_calls_json = ?", JSON.stringify(calls.map(c => ({ ...c, id: "private-call-id" }))));
    const samples = readSamples(agent, "tenant", ["one"]);
    assert.ok(!JSON.stringify(samples).includes("private-call-id"));
    const failed = calls.filter(c => !c.ok);
    const [d] = mine(target, goal, [{
      ...run, toolCallCount: calls.length, toolErrorCount: failed.length, failedTools: failed.map(c => c.name),
    }], samples, new Map(), coverage, "");
    normalizeEvalSetInput({ cases: [d.case] });
    return d.case.graders!;
  }
  const failure = { name: "lookup", ok: false };
  const success = { name: "lookup", ok: true };
  const check = { type: "tool_call", name: "lookup", status: "ok" };
  assert.deepEqual(draft([success]), [check]);
  assert.deepEqual(draft([failure]), [{ ...check, status: "failed" }]);
  assert.deepEqual(draft([failure, success]), [check]);
  assert.deepEqual(draft([{ name: "codemode", ok: true }, success]), [{ ...check, name: "codemode" }]);
  const goal = "Explain the refund policy.";
  assert.deepEqual(draft([success], goal), [check, { type: "llm", rubric: goal, judge: { model: "camelrun/default" } }]);
  assert.deepEqual(draft([{ name: "owner@example.org", ok: true }]), [{ type: "exact", value: "Order found" }]);
});

test("definition scans separate a missed goal from a hit and keep failures ahead of hits", () => {
  const lookup: GoalDefinition = {
    slug: "verify", agent: "desk", enabled: true, name: "Verify", description: "", createdAt: 1, updatedAt: 1,
    source: "runtime", matcher: { kind: "tool_call", tool: "lookup" },
  };
  const hit = { ...run, runId: "hit", goals: [{ goal: "verify", at: 20, source: "runtime" as const }] };
  const [good, bad] = mine(target, undefined, [run, hit], [sample, { ...sample, id: "hit" }], new Map(), coverage, "", [lookup]);
  assert.equal(good.direction, "preserve");
  assert.match(good.reason, /hit goal verify/);
  assert.equal(good.case.graders![0].type, "exact");
  assert.equal(bad.direction, "prevent");
  assert.match(bad.reason, /Missed goal verify/);
  assert.equal(bad.case.graders![0].type, "llm");
  assert.equal(bad.sampleSize, 1);
  const [structured] = mine(target, undefined, [run], [{ ...sample, schema: { type: "object" } }], new Map(), coverage, "", [lookup]);
  const [schema, check] = structured.case.graders!;
  assert.equal(schema.type, "output_schema");
  assert.ok(check.type === "llm" && check.rubric.includes("verify"));
  const [recovery] = mine(target, undefined, [hit], [{ ...sample, id: "hit", corrected: true }], new Map(), coverage, "", [lookup]);
  assert.equal(recovery.direction, "prevent");
  assert.match(recovery.reason, /correction/);
});

test("ignore out-of-scope, changed, pending and failure-counting goals when inferring misses", () => {
  const paid: GoalDefinition = {
    slug: "paid", agent: null, enabled: true, name: "Paid", description: "", createdAt: 1, updatedAt: 1,
    source: "customer", matcher: { kind: "customer_event", event: "paid", windowMs: 60_000 },
  };
  const goals: GoalDefinition[] = [
    paid, { ...paid, agent: "other", slug: "other" }, { ...paid, updatedAt: 11, slug: "new" },
    { ...paid, slug: "disabled", enabled: false },
    { ...paid, slug: "review", matcher: { kind: "rubric_outcome", outcomeId: "unrelated" } },
    { ...paid, slug: "fail", matcher: { kind: "run_status", status: "failed" } },
    { ...paid, slug: "async", matcher: { kind: "tool_call", tool: "buy", argConditions: [{ path: "item", op: "exists" }] } },
  ];
  const scan = (until: number, hits: string[] = []) => mine(target, undefined,
    [{ ...run, goals: hits.map(goal => ({ goal, source: paid.source, at: 30 })) }], [sample], new Map(), { ...coverage, until }, "", goals)[0];
  const pending = scan(50);
  assert.equal(pending.direction, "preserve");
  const hit = scan(100, ["paid"]);
  assert.equal(hit.id, pending.id, "a late event cannot reopen a dismissed completion");
  assert.match(hit.reason, /hit goal paid/);
  const missed = scan(60_021);
  assert.equal(missed.reason, "Missed goal paid");
  assert.equal(missed.id, pending.id);
  assert.equal(missed.eventMissOnly, true);
  const direct = scan(70_000, ["paid"]);
  assert.equal(direct.id, missed.id);
  assert.equal(direct.direction, "preserve");
});

test("an unsupported success claim and a confirmed refund score in opposite directions", () => {
  const failed = { ...run, failedTools: ["lookup"], toolCallCount: 2, toolErrorCount: 2 };
  const confirmed = { ...run, runId: "two" };
  const consoleUrl = "/console/agents/a/runs?run=one&issueAt=12&call=tc";
  const [bad, good] = mine(target, undefined, [failed, failed, confirmed],
    [sample, { ...sample, id: "two" }], new Map([["one", { key: "tool:timeout:lookup", recovered: true, consoleUrl }]]), coverage, "");
  assert.equal(bad.direction, "prevent");
  const [indexOnly] = mine(target, undefined, [failed], [sample], new Map(), coverage, "");
  assert.equal(bad.evidence[0].url, consoleUrl);
  assert.equal(indexOnly.evidence[0].url, "/console/agents/a/runs?run=one&failedTool=lookup");
  const [redacted] = mine(target, undefined, [{ ...failed, failedTools: ["owner@example.org"] }], [sample], new Map(), coverage, "");
  assert.equal(redacted.evidence[0].url, "/console/agents/a/runs?run=one&issueAt=20");
  const [terminal] = mine(target, undefined, [{ ...run, status: "failed", toolCallCount: 2 }], [sample], new Map(), coverage, "");
  assert.equal(terminal.evidence[0].url, "/console/agents/a/runs?run=one&issueAt=20");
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
