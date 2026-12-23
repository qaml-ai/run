/**
 * Judge planning (worker/src/evals/judging.ts): judge items are rebuilt from stored pending rows in a fixed order and
 * matched back by (variant, case, trial, grader), so a grading tick that stopped part way, or a judge start that
 * failed, produces the same judges on retry and never applies one trial's verdict to another.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeEvalSetInput } from "../worker/src/evals/graders.ts";
import { buildJudgeItems, chunkJudgeItems, judgeKey, judgeMetadataOf, type PendingJudgeRow } from "../worker/src/evals/judging.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";
import { workerHooks } from "./helpers/worker-hooks.ts";

const set = normalizeEvalSetInput({
  defaults: { graders: [{ type: "llm", rubric: "Polite", judge: { model: "mock/echo" } }] },
  cases: [
    { id: "a", input: { prompt: "Prompt A" } },
    {
      id: "b",
      input: { prompt: "Prompt B" },
      graders: [
        { type: "contains", value: "x" },
        { type: "llm", id: "tone", rubric: "Tone", judge: { model: "mock/judge-1" } },
        { type: "llm", id: "facts", rubric: "Facts", judge: { model: "mock/judge-2" } },
      ],
    },
  ],
}) as Parameters<typeof buildJudgeItems>[0];

const rows: PendingJudgeRow[] = [
  { variant: "v2", caseId: "b", trial: 1, graderIds: ["tone", "facts"], answer: "answer v2 b1" },
  { variant: "v1", caseId: "a", trial: 2, graderIds: ["llm"], answer: "answer v1 a2" },
  { variant: "v1", caseId: "a", trial: 1, graderIds: ["llm"], answer: "answer v1 a1" },
];

describe("evals judge planning", () => {
  it("adds replay evidence storage without rewriting answers pending from an older worker", async t => {
    const hooks = workerHooks();
    t.after(() => hooks.deregister());
    const { listEvalSets } = await import("../worker/src/evals/store.ts");
    const sql = nodeSqlStorage();
    t.after(() => sql.db.close());
    const agent = { ensureSql() {}, ctx: { storage: { sql } } } as unknown as Parameters<typeof listEvalSets>[0];
    sql.exec("CREATE TABLE eval_results (answer_text TEXT, pending_json TEXT)");
    sql.exec(`INSERT INTO eval_results VALUES ('previous answer', '["llm"]')`);
    listEvalSets(agent);
    listEvalSets(agent);
    const row = sql.exec("SELECT judge_work, answer_text FROM eval_results").one();
    assert.equal(row.judge_work, null);
    assert.equal(row.answer_text, "previous answer");
  });

  it("refuses a new retired judge and resolves old judge choices without rewriting the eval set", () => {
    const judge = { model: "openai/gpt-5-nano" };
    const grader = { type: "llm" as const, id: "llm", rubric: "Polite", judge };
    const saved = { ...set, defaults: { graders: [grader] } };
    assert.throws(() => normalizeEvalSetInput(saved), { code: "model_retired", replacement: "openai/gpt-6-luna" });
    const items = buildJudgeItems(saved, rows.filter(r => r.caseId === "a"));
    assert.deepEqual(items.map(item => item.target.config.model), ["openai/gpt-6-luna", "openai/gpt-6-luna"]);
    assert.equal(judge.model, "openai/gpt-5-nano");
  });

  it("builds one item per pending judge, with its own model, prompt and metadata", () => {
    const items = buildJudgeItems(set, rows);
    assert.equal(items.length, 4);
    const tone = items.find((i) => i.metadata.graderId === "tone")!;
    assert.equal(tone.target.config.model, "mock/judge-1");
    assert.deepEqual(tone.target.config.builtins, []);
    assert.match(tone.prompt, /Prompt B/);
    assert.match(tone.prompt, /answer v2 b1/);
    assert.match(tone.prompt, /Tone/);
    const a1 = items.find((i) => i.metadata.caseId === "a" && i.metadata.trial === 1)!;
    assert.match(a1.prompt, /answer v1 a1/);
    assert.doesNotMatch(a1.prompt, /answer v1 a2/);
  });

  it("is the same whatever order the stored rows come back in (a retry rebuilds identical chunks)", () => {
    const first = buildJudgeItems(set, rows);
    const again = buildJudgeItems(set, [...rows].reverse());
    assert.deepEqual(again, first);
    assert.deepEqual(chunkJudgeItems(again, 3), chunkJudgeItems(first, 3));
    assert.deepEqual(first.map((i) => judgeKey(i.metadata)), [...first.map((i) => judgeKey(i.metadata))].sort());
  });

  it("keeps replay evidence on its own trial when rebuilding pending judge prompts", () => {
    const work = "Tool calls replayed from the recording in this trial. lookup failed";
    const [first, second] = buildJudgeItems(set, [rows[1], { ...rows[2], work }]);
    assert.match(first.prompt, /<work_log[^>]*>\nTool calls replayed.*lookup failed\n<\/work_log>/);
    assert.doesNotMatch(first.prompt, /no tool calls/);
    assert.match(second.prompt, /no tool calls/);
    assert.doesNotMatch(second.prompt, /lookup/);
  });

  it("matches verdicts by trial and grader from item metadata, never by position", () => {
    const items = buildJudgeItems(set, rows);
    // Judge swarm items as they come back (any order, positions meaningless): keys still point at their own trial.
    const shuffled = [items[2]!, items[0]!, items[3]!, items[1]!].map((i, index) => ({ index, metadata: { ...i.metadata } }));
    const byKey = new Map(shuffled.map((s) => [judgeKey(judgeMetadataOf(s.metadata)!), s]));
    for (const item of items) assert.deepEqual(byKey.get(judgeKey(item.metadata))!.metadata, item.metadata);
    assert.equal(judgeMetadataOf({ variant: "v", caseId: "c" }), null);
    assert.equal(judgeMetadataOf(null), null);
  });

  it("skips graders that are gone or not LLM judges, and chunks by size", () => {
    const items = buildJudgeItems(set, [{ variant: "v", caseId: "b", trial: 1, graderIds: ["contains", "nope", "facts"], answer: "" }]);
    assert.deepEqual(items.map((i) => i.metadata.graderId), ["facts"]);
    assert.deepEqual(buildJudgeItems(set, [{ variant: "v", caseId: "missing", trial: 1, graderIds: ["llm"], answer: "" }]), []);
    assert.deepEqual(chunkJudgeItems([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
    assert.deepEqual(chunkJudgeItems([], 2), []);
  });
});
