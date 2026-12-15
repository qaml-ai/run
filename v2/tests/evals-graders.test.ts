/** Unit tests for eval input validation, trial grading, and offline comparisons. */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { compareRuns, compareVariants, percentile, summarizeVariant } from "../worker/src/evals/aggregate.ts";
import {
  JUDGE_INSTRUCTIONS,
  codeVerifySpec,
  combineCase,
  effectiveGraders,
  gradeDeterministic,
  graderError,
  judgePrompt,
  judgeResult,
  normalizeEvalSetInput,
  normalizeGraders,
  type TrialAnswer,
} from "../worker/src/evals/graders.ts";
import {
  EVAL_JUDGE_MAX_ANSWER_CHARS,
  EVAL_MAX_CASE_BYTES,
  EVAL_MAX_CASES,
  EVAL_MAX_GRADERS,
  type CaseResult,
  type EvalCaseExpected,
  type GraderSpec,
  type LlmGrader,
} from "../worker/src/evals/types.ts";

function rejects(fn: () => unknown, message: RegExp): void {
  assert.throws(fn, { code: "invalid_request", status: 400, message });
}

describe("normalizeGraders", () => {
  it("assigns unique IDs and defaults while preserving explicit IDs, weights and required flags", () => {
    const graders = normalizeGraders([
      { type: "exact" },
      { type: "exact", value: "", required: false, weight: 0 },
      { type: "contains", id: "find.text-1", value: "x" },
      { type: "regex", id: "exact-2", pattern: "x", flags: "gimsuy" },
    ], "graders");
    assert.deepEqual(graders, [
      { type: "exact", id: "exact", required: true, weight: 1 },
      { type: "exact", id: "exact-3", value: "", required: false, weight: 0 },
      { type: "contains", id: "find.text-1", value: "x", required: true, weight: 1 },
      { type: "regex", id: "exact-2", pattern: "x", flags: "gimsuy", required: true, weight: 1 },
    ]);
    const repeated = normalizeGraders([{ type: "exact" }, { type: "exact" }, { type: "exact" }], "graders");
    assert.deepEqual(repeated.map((g) => g.id), ["exact", "exact-2", "exact-3"]);
    rejects(() => normalizeGraders([
      { type: "exact", id: "duplicate" }, { type: "contains", id: "duplicate", value: "x" },
    ], "graders"), /graders\[1\]\.id.*unique/);
  });

  it("validates common and type-specific fields at their field paths", () => {
    rejects(() => normalizeGraders({}, "graders"), /graders.*array/);
    rejects(() => normalizeGraders(Array(EVAL_MAX_GRADERS + 1).fill({ type: "exact" }), "graders"), /graders.*at most/);
    for (const [spec, path] of [
      [{ type: "unknown" }, "type"],
      [{ type: "exact", id: "with spaces" }, "id"],
      [{ type: "exact", weight: NaN }, "weight"],
      [{ type: "exact", weight: 101 }, "weight"],
      [{ type: "exact", required: 1 }, "required"],
      [{ type: "exact", value: null }, "value"],
      [{ type: "exact", trim: "yes" }, "trim"],
      [{ type: "contains", value: "" }, "value"],
      [{ type: "not_contains", value: "x", caseSensitive: 0 }, "caseSensitive"],
      [{ type: "regex", pattern: "[" }, "pattern"],
      [{ type: "regex", pattern: "x", flags: "d" }, "flags"],
      [{ type: "regex", pattern: "x", flags: "gg" }, "flags"],
      [{ type: "json_match", path: "a..b" }, "path"],
      [{ type: "json_match", path: "a[x]" }, "path"],
      [{ type: "output_schema", schema: [] }, "schema"],
      [{ type: "output_schema", schema: new Date() }, "schema"],
      [{ type: "tool_call", name: " ", status: "ok" }, "name"],
      [{ type: "tool_call", name: "lookup" }, "status"],
      [{ type: "tool_call", name: "lookup", status: "unknown" }, "status"],
      [{ type: "code", command: "" }, "command"],
      [{ type: "code", command: "é".repeat(32 * 1024 + 1) }, "command"],
      [{ type: "code", command: "true", timeoutSeconds: 1.5 }, "timeoutSeconds"],
      [{ type: "code", command: "true", timeoutSeconds: 1171 }, "timeoutSeconds"],
      [{ type: "code", command: "true", env: { "BAD-NAME": "1" } }, "env.BAD-NAME"],
      [{ type: "code", command: "true", env: { FLAG: 1 } }, "env.FLAG"],
      [{ type: "code", command: "true", env: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`V${i}`, "1"])) }, "env"],
      [{ type: "code", command: "true", cwd: "relative" }, "cwd"],
      [{ type: "llm", rubric: "r".repeat(100_001), judge: { model: "model" } }, "rubric"],
      [{ type: "llm", rubric: "r", judge: { model: "model" }, passThreshold: 1.1 }, "passThreshold"],
    ] as const) {
      rejects(() => normalizeGraders([spec], "cases[2].graders"), new RegExp(
        `^cases\\[2\\]\\.graders\\[0\\]\\.${path.replaceAll(".", "\\.")} `,
      ));
    }
  });

  it("rejects unknown keys, an implied judge model and a second verify command", () => {
    rejects(() => normalizeGraders([{ type: "exact", pattern: "x" }], "graders"), /graders\[0\]\.pattern/);
    rejects(() => normalizeGraders([
      { type: "llm", rubric: "r", judge: { model: "model", temperature: 0 } },
    ], "graders"), /graders\[0\]\.judge\.temperature/);
    for (const judge of [undefined, {}, { model: " " }]) {
      rejects(() => normalizeGraders([{ type: "llm", rubric: "r", judge }], "cases[2].graders"),
        /cases\[2\]\.graders\[0\]\.judge\.model.*judge model is required and never implied/);
    }
    rejects(() => normalizeGraders([
      { type: "code", command: "true" }, { type: "code", command: "false" },
    ], "graders"), /graders\[1\].*Only one code grader/);
  });

  it("extracts only the run verify fields", () => {
    const spec = { command: "true", timeoutSeconds: 1170, env: { FLAG: "1" }, cwd: "/workspace" };
    const graders = normalizeGraders([{ type: "exact" }, { type: "code", ...spec, required: false }], "graders");
    assert.deepEqual(codeVerifySpec(graders), spec);
    assert.deepEqual(codeVerifySpec([{ type: "code", command: "true" }]), { command: "true" });
    assert.equal(codeVerifySpec([graders[0]!]), null);
  });
});

describe("normalizeEvalSetInput", () => {
  const c = { id: "example", input: { prompt: "  Answer this  " }, tags: ["quick"], expected: { text: "yes", output: null } };

  it("uses default graders only when the case has no graders of its own", () => {
    const parsed = normalizeEvalSetInput({
      name: "Cases",
      description: "Checks",
      defaults: { graders: [{ type: "exact" }] },
      cases: [c, { ...c, id: "empty", graders: [] }, { ...c, id: "override", graders: [{ type: "regex", pattern: "yes" }] }],
    });
    const defaults = { graders: [{ type: "exact", id: "exact", required: true, weight: 1 }] } satisfies typeof parsed.defaults;
    assert.deepEqual(parsed.defaults, defaults);
    assert.deepEqual(parsed.cases[0], c);
    assert.deepEqual(parsed.cases.map((entry) => effectiveGraders(defaults, entry)[0]!.type), ["exact", "exact", "regex"]);
    assert.deepEqual(normalizeEvalSetInput({ cases: [{ ...c, graders: [{ type: "exact" }] }] }).defaults, { graders: [] });
  });

  it("rejects duplicate or ungradable cases, invalid bodies and oversized JSON cases", () => {
    const defaults = { graders: [{ type: "exact" }] };
    rejects(() => normalizeEvalSetInput({ defaults, cases: [c, c] }), /cases\[1\]\.id.*unique/);
    rejects(() => normalizeEvalSetInput({ cases: [c] }), /cases\[0\]\.graders.*example/);
    rejects(() => normalizeEvalSetInput({ cases: [] }), /^cases /);
    rejects(() => normalizeEvalSetInput({ cases: Array(EVAL_MAX_CASES + 1).fill(c) }), /^cases /);
    rejects(() => normalizeEvalSetInput({ description: "x".repeat(2001), cases: [c] }), /^description /);
    rejects(() => normalizeEvalSetInput({ cases: [c], unknown: true }), /^unknown /);
    rejects(() => normalizeEvalSetInput({ defaults, cases: [{ ...c, unknown: true }] }), /cases\[0\]\.unknown/);
    rejects(() => normalizeEvalSetInput({ defaults, cases: [{ ...c, input: { prompt: " " } }] }), /cases\[0\]\.input\.prompt/);
    rejects(() => normalizeEvalSetInput({ defaults, cases: [{ ...c, expected: { text: null } }] }), /cases\[0\]\.expected\.text/);
    rejects(() => normalizeEvalSetInput({ defaults, cases: [{ ...c, tags: ["t".repeat(65)] }] }), /cases\[0\]\.tags\[0\]/);
    rejects(() => normalizeEvalSetInput({
      defaults, cases: [{ ...c, input: { prompt: "é".repeat(EVAL_MAX_CASE_BYTES / 2) } }],
    }), /cases\[0\].*bytes as JSON/);
  });
});

function grade(
  grader: Exclude<GraderSpec, LlmGrader>,
  text: string,
  expected?: EvalCaseExpected,
  details: Partial<Omit<TrialAnswer, "text">> = {},
) {
  return gradeDeterministic(grader, { text, output: null, ...details }, expected);
}

describe("gradeDeterministic", () => {
  it("grades matched replay calls by name and outcome, independently of answer claims", () => {
    const calls = [{ name: "lookup", ok: false }, { name: "retry", ok: true }];
    const check = (name: string, status: "ok" | "failed" | "absent") =>
      grade({ type: "tool_call", name, status }, "lookup succeeded", undefined, { calls }).status;
    assert.equal(check("lookup", "ok"), "fail");
    assert.equal(check("lookup", "failed"), "pass");
    assert.equal(check("lookup", "absent"), "fail");
    assert.equal(check("retry", "ok"), "pass");
    assert.equal(check("retry", "failed"), "fail");
    assert.equal(check("handoff", "absent"), "pass");
    assert.equal(check("handoff", "failed"), "fail");
    const absent = { type: "tool_call", name: "lookup", status: "absent" } as const;
    assert.equal(grade(absent, "", undefined, { calls: [] }).status, "pass");
    assert.equal(grade(absent, "").status, "error");
  });

  it("grades exact matches with the configured text normalization and expected.text fallback", () => {
    assert.equal(grade({ type: "exact" }, " yes \n", { text: "yes" }).status, "pass");
    assert.equal(grade({ type: "exact", value: "yes", caseSensitive: false }, "YES", { text: "no" }).status, "pass");
    assert.equal(grade({ type: "exact", value: "" }, " ", { text: "no" }).status, "pass");
    assert.equal(grade({ type: "exact", value: "yes", trim: false }, " yes ").status, "fail");
    assert.equal(grade({ type: "exact", value: "yes" }, "YES").status, "fail");
    assert.deepEqual(grade({ type: "exact" }, "yes"), {
      id: "exact", type: "exact", status: "error", score: 0, required: true, weight: 1,
      explanation: "no value and no expected.text",
    });
  });

  it("grades contains and not_contains with case sensitivity on by default", () => {
    assert.equal(grade({ type: "contains", value: "YES", caseSensitive: false }, "said yes").status, "pass");
    assert.equal(grade({ type: "contains", value: "YES" }, "said yes").status, "fail");
    assert.equal(grade({ type: "not_contains", value: "YES" }, "said yes").status, "pass");
    assert.equal(grade({ type: "not_contains", value: "YES", caseSensitive: false }, "said yes").status, "fail");
  });

  it("reports an error when the substring graders cannot read the answer text", () => {
    const answer: TrialAnswer = {
      output: null,
      get text(): string { throw new Error("answer unavailable"); },
    };
    for (const type of ["contains", "not_contains"] as const) {
      const graded = gradeDeterministic({ type, value: "yes" }, answer, undefined);
      assert.equal(graded.status, "error");
      assert.equal(graded.score, 0);
    }
  });

  it("grades regex matches independently on each call and reports an invalid expression as an error", () => {
    const grader = { type: "regex", pattern: "^yes", flags: "gi" } as const;
    assert.equal(grade(grader, "YES").status, "pass");
    assert.equal(grade(grader, "YES").status, "pass");
    assert.equal(grade(grader, "no").status, "fail");
    assert.equal(grade({ ...grader, pattern: "[" }, "yes").status, "error");
  });

  it("grades JSON paths and deep equality, with structured output taking precedence", () => {
    const grader = { type: "json_match", path: "a.b[0].c" } as const;
    const expected = { output: { a: { b: [{ c: { y: [1, 2], x: 1 } }] } } };
    const text = "\x60\x60\x60json\n{\"a\":{\"b\":[{\"c\":{\"x\":1,\"y\":[1,2]}}]}}\n\x60\x60\x60";
    assert.equal(grade(grader, text, expected).status, "pass");
    assert.equal(grade(grader, text, expected, { output: { a: { b: [{ c: { y: [2, 1], x: 1 } }] } } }).status, "fail");
    assert.equal(grade(grader, "{}", expected).explanation, "JSON path was missing");
    assert.equal(grade(grader, "invalid", expected).explanation, "answer was not valid JSON");
    assert.equal(grade(grader, text).status, "error");
    assert.equal(grade({ type: "json_match", equals: null }, "null", { output: true }).status, "pass");
    assert.equal(grade({ type: "json_match", equals: undefined }, "null", { output: null }).status, "fail");
    assert.equal(grade({ type: "json_match", path: "[0]", equals: false }, "[false]").status, "pass");
    assert.equal(grade({ type: "json_match", path: "constructor.name", equals: "Object" }, "{}").status, "fail");
  });

  it("distinguishes schema validation failures from schemas that could not be compiled", () => {
    const schema = { type: "object", required: ["count"], properties: { count: { type: "integer" } } };
    const grader = { type: "output_schema", schema } as const;
    assert.equal(grade(grader, "not JSON", undefined, { output: { count: 2 } }).status, "pass");
    assert.equal(grade(grader, "{\"count\":2}").status, "pass");
    const wrongType = grade(grader, "{\"count\":\"two\"}");
    assert.equal(wrongType.status, "fail");
    assert.match(wrongType.explanation!, /count/);
    assert.equal(grade(grader, "invalid").status, "fail");
    assert.equal(grade(grader, "{}", undefined, { output: 1n }).status, "error");
    assert.equal(grade({ ...grader, schema: { $ref: "#/definitions/missing" } }, "{}").status, "error");
  });

  it("uses the verify status and the score on the last non-empty stdout line", () => {
    const command = "check";
    const grader = { type: "code", command } as const;
    const verify = (status: NonNullable<TrialAnswer["verification"]>["status"], stdout?: string, message?: string) => (
      grade(grader, "the answer", undefined, {
        verification: { status, command, startedAt: 0, stdout, error: message ? { code: "verify_error", message } : undefined },
      })
    );
    const passed = verify("passed", "details\n{\"score\":0.25}\r\n  \n");
    assert.equal(passed.status, "pass");
    assert.equal(passed.score, 0.25);
    assert.equal(verify("passed", "{\"score\":0.25}\nfinished").score, 1);
    const failed = verify("failed", "{\"score\":0.75}");
    assert.equal(failed.status, "fail");
    assert.equal(failed.score, 0.75);
    assert.equal(verify("failed", "{\"score\":2}").score, 0);
    assert.equal(verify("timed_out").status, "fail");
    assert.equal(verify("timed_out").explanation, "timed out");
    assert.equal(verify("running", undefined, "still running").status, "error");
    assert.equal(verify("running", undefined, "still running").explanation, "still running");
    const error = verify("error", "{\"score\":0.9}", "e".repeat(1_000));
    assert.equal(error.status, "error");
    assert.equal(error.score, 0);
    assert.equal(error.explanation?.length, 500);
    assert.equal(grade(grader, "").explanation, "no verification result");
  });
});

describe("the LLM judge", () => {
  const grader = { type: "llm", id: "judge", rubric: "Check the answer", judge: { model: "judge/model" } } as const;
  const cost = 0.012;
  const verdict = (result: string, score?: unknown) => JSON.stringify({ result, score, explanation: "Because" });

  it("uses the outcome prompt and limits the supplied answer", () => {
    const answer = "a".repeat(EVAL_JUDGE_MAX_ANSWER_CHARS);
    const prompt = judgePrompt(grader, "Do the task", answer + "CUT");
    assert.match(prompt, /<task>\nDo the task\n<\/task>/);
    assert.match(prompt, /<rubric>\nCheck the answer\n<\/rubric>/);
    assert.ok(prompt.includes(`<final_answer>\n${answer}\n</final_answer>`));
    assert.ok(!prompt.includes("CUT"));
    assert.match(JUDGE_INSTRUCTIONS, /"score": <number from 0 to 1>/);
  });

  it("records the verdict, valid or fallback score, explanation and cost", () => {
    assert.deepEqual(judgeResult(grader, verdict("satisfied", 0.8), cost), {
      id: "judge", type: "llm", status: "pass", required: true, weight: 1, score: 0.8, explanation: "Because", costUsd: cost,
    });
    const revised = judgeResult(grader, verdict("needs_revision", 0.7), cost);
    assert.equal(revised.status, "fail");
    assert.equal(revised.score, 0.7);
    assert.equal(judgeResult(grader, verdict("satisfied", 2), cost).score, 1);
    assert.equal(judgeResult(grader, verdict("needs_revision", "0.5"), cost).score, 0);
    assert.equal(judgeResult(grader, verdict("needs_revision"), cost).score, 0);
    assert.equal(judgeResult(grader, verdict("failed", 1), cost).status, "error");
    assert.equal(judgeResult(grader, verdict("failed"), cost).explanation, "Because");
    assert.deepEqual(judgeResult(grader, "garbage", cost), graderError(grader, "judge answer was not a verdict", cost));
  });

  it("lets an explicit passThreshold override the satisfied verdict", () => {
    const threshold = { ...grader, passThreshold: 0.7 };
    assert.equal(judgeResult(threshold, verdict("needs_revision", 0.7), cost).status, "pass");
    assert.equal(judgeResult(threshold, verdict("satisfied", 0.69), cost).status, "fail");
    assert.equal(judgeResult(threshold, verdict("failed", 1), cost).status, "error");
  });
});

describe("combineCase", () => {
  const pass = grade({ type: "exact", value: "yes", weight: 3 }, "yes");
  const fail = grade({ type: "exact", value: "yes" }, "no");

  it("gates on required verdicts and includes optional scores in the weighted mean", () => {
    assert.deepEqual(combineCase([pass, fail]), { status: "fail", score: 0.75 });
    assert.deepEqual(combineCase([pass, { ...fail, required: false }]), { status: "pass", score: 0.75 });
    assert.deepEqual(combineCase([{ ...pass, weight: 0 }, { ...fail, weight: 0 }]), { status: "fail", score: 0.5 });
  });

  it("reports an error for any grader error or no verdicts", () => {
    const error = graderError({ type: "exact", required: false }, "no expected text");
    assert.deepEqual(combineCase([pass, error]), { status: "grader_error", score: null });
    assert.deepEqual(combineCase([]), { status: "grader_error", score: null });
  });
});

function trial(
  variant: string,
  caseId: string,
  status: CaseResult["status"],
  score: number | null = status === "pass" ? 1 : status === "fail" ? 0 : null,
  metrics: Partial<CaseResult["metrics"]> = {},
  graders: CaseResult["graders"] = [],
): CaseResult {
  return {
    variant, caseId, trial: 1, status, score, graders, outputExcerpt: null, runRef: null,
    metrics: { durationMs: null, costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, ...metrics },
  };
}

describe("eval aggregation", () => {
  it("uses nearest-rank percentiles on a sorted copy", () => {
    const values = [40, 10, 30, 20];
    assert.equal(percentile([], 0.5), null);
    assert.equal(percentile(values, 0.5), 20);
    assert.equal(percentile(values, 0.9), 40);
    assert.equal(percentile(values, 0), 10);
    assert.deepEqual(values, [40, 10, 30, 20]);
  });

  it("separates grading, agent cost, judge cost and latency denominators", () => {
    const judge = graderError({ type: "llm", rubric: "r", judge: { model: "m" } }, "unavailable", 0.12345678);
    const results = [
      trial("a", "one", "pass", 0.9, { costUsd: 0.1100001, durationMs: 300, inputTokens: 12, outputTokens: 3 }),
      trial("a", "two", "fail", 0.4, { costUsd: 0.02, durationMs: 100, inputTokens: 8, outputTokens: 2 }),
      trial("a", "three", "fail", 0.1, { costUsd: 0.03, inputTokens: 6, outputTokens: 4 }),
      trial("a", "four", "grader_error", null, { costUsd: 0.01, durationMs: 200, inputTokens: 7 }, [judge]),
      trial("a", "five", "run_error", null, { costUsd: 0.04, durationMs: 400, inputTokens: 10, outputTokens: 1 }),
      trial("a", "six", "skipped", null, { costUsd: 0.001, durationMs: 5 }),
    ];
    assert.deepEqual(summarizeVariant("a", "model", 7, results), {
      name: "a", model: "model", planned: 7, n: 3, passed: 1, failed: 2, graderErrors: 1, runErrors: 1, skipped: 1,
      passRate: 0.3333, meanScore: 0.4667, costUsd: { total: 0.211, mean: 0.042 }, judgeCostUsd: 0.123457,
      inputTokens: 43, outputTokens: 10, latencyMs: { p50: 200, p90: 400 },
    });
    const skipped = summarizeVariant("a", null, 1, [trial("a", "one", "skipped")]);
    assert.equal(skipped.passRate, null);
    assert.equal(skipped.meanScore, null);
    assert.deepEqual(skipped.costUsd, { total: 0, mean: null });
    assert.deepEqual(skipped.latencyMs, { p50: null, p90: null });
  });

  it("computes deltas, sorted disagreements and cases without a grade in each variant", () => {
    const a = [
      trial("a", "z-diff", "pass", 0.8, { costUsd: 0.1, durationMs: 100 }),
      trial("a", "a-diff", "fail", 0.3),
      trial("a", "a-diff", "pass", 0.7),
      trial("a", "missing", "pass"),
      trial("a", "skipped", "pass"),
      trial("a", "same", "pass", 0.9),
    ];
    const b = [
      trial("b", "z-diff", "fail", 0.2, { costUsd: 0.2, durationMs: 200 }),
      trial("b", "a-diff", "pass", 0.8),
      trial("b", "a-diff", "grader_error"),
      trial("b", "skipped", "skipped"),
      trial("b", "same", "pass", 0.5),
    ];
    const sa = summarizeVariant("a", null, 6, a);
    const sb = summarizeVariant("b", null, 6, b);
    assert.equal(compareVariants([sa], a), null);
    const comparison = compareVariants([sa, sb], [...a, ...b])!;
    assert.equal(comparison.baseline, "a");
    assert.deepEqual(comparison.deltas, [{
      variant: "b", baseline: "a", passRate: -0.1666, meanScore: -0.2833,
      costUsdMean: 0.033333, latencyP50Ms: 100, latencyP90Ms: 100,
    }]);
    assert.deepEqual(comparison.disagreements, [
      { caseId: "a-diff", variants: {
        a: { passRate: 0.5, meanScore: 0.5, statuses: ["fail", "pass"] },
        b: { passRate: 1, meanScore: 0.8, statuses: ["pass", "grader_error"] },
      } },
      { caseId: "z-diff", variants: {
        a: { passRate: 1, meanScore: 0.8, statuses: ["pass"] },
        b: { passRate: 0, meanScore: 0.2, statuses: ["fail"] },
      } },
    ]);
    assert.deepEqual(comparison.ungradedCases, ["missing", "skipped"]);
    const empty = summarizeVariant("empty", null, 0, []);
    assert.deepEqual(compareVariants([sa, empty], a)?.deltas[0], {
      variant: "empty", baseline: "a", passRate: null, meanScore: null, costUsdMean: null, latencyP50Ms: null, latencyP90Ms: null,
    });
  });

  it("selects and relabels variants when comparing runs", () => {
    const a = [trial("base", "shared", "pass"), trial("alt", "shared", "fail"), trial("alt", "other", "pass")];
    const b = [trial("base", "shared", "fail"), trial("alt", "shared", "pass")];
    const toRun = (id: string, results: CaseResult[]) => ({
      id, results, summary: ["base", "alt"].map((name) => summarizeVariant(name, null, 2, results.filter((r) => r.variant === name))),
    });
    const left = toRun("run-a", a);
    const right = toRun("run-b", b);
    const defaults = compareRuns(left, right);
    assert.equal(defaults.baseline, "run-a:base");
    assert.deepEqual(defaults.ungradedCases, []);
    assert.deepEqual(Object.keys(defaults.disagreements[0]!.variants), ["run-a:base", "run-b:base"]);
    const selected = compareRuns(left, right, { variantA: "alt", variantB: "alt" });
    assert.equal(selected.baseline, "run-a:alt");
    assert.equal(selected.deltas[0]?.variant, "run-b:alt");
    assert.deepEqual(Object.keys(selected.disagreements[0]!.variants), ["run-a:alt", "run-b:alt"]);
    assert.deepEqual(selected.ungradedCases, ["other"]);
    rejects(() => compareRuns(left, right, { variantB: "missing" }), /run-b.*missing/);
  });
});
