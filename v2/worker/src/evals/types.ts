/**
 * User-defined evals and offline A/B tests of agent configs (v1 of docs/design/evals-ab-optimization.md):
 * the shapes shared by the routes (evals/routes.ts), the store and runner (evals/store.ts), the graders
 * (evals/graders.ts) and the aggregation (evals/aggregate.ts).
 *
 * An eval set is a named, versioned list of cases. An eval run runs every case × variant × trial as its own ephemeral
 * agent run (one swarm per variant, swarm/*), grades each trial, and reports per-variant metrics. One variant is a
 * plain eval; two or more are an A/B test, compared against the first (the baseline).
 */

// ---- Graders ----

interface GraderCommon {
  /** Names the grader in results (default: `<type>` or `<type>-<n>` when a type repeats). 1-64 of [A-Za-z0-9_.-]. */
  id?: string;
  /** Weight in the case's score (a weighted mean over its graders). Default 1, 0-100. */
  weight?: number;
  /** A required grader must pass for the case to pass (default true). An optional one only moves the score. */
  required?: boolean;
}

/** The final text equals `value` (default: the case's `expected.text`). Trimmed unless `trim: false`. */
export interface ExactGrader extends GraderCommon { type: "exact"; value?: string; caseSensitive?: boolean; trim?: boolean }
/** The final text contains `value`. */
export interface ContainsGrader extends GraderCommon { type: "contains"; value: string; caseSensitive?: boolean }
/** The final text does not contain `value`. */
export interface NotContainsGrader extends GraderCommon { type: "not_contains"; value: string; caseSensitive?: boolean }
/** The final text matches `pattern` (JavaScript RegExp syntax, `flags` from "gimsuy"). */
export interface RegexGrader extends GraderCommon { type: "regex"; pattern: string; flags?: string }
/**
 * The answer as JSON (the run's structured `output`, else the final text parsed as JSON) at `path` (dot path such as
 * `order.items[0].id`; absent = the whole value) deep-equals `equals` (default: the case's `expected.output` at the
 * same path).
 */
export interface JsonMatchGrader extends GraderCommon { type: "json_match"; path?: string; equals?: unknown }
/** The answer as JSON validates against a JSON Schema (pi/output-grader.ts `gradeAnswer`). */
export interface OutputSchemaGrader extends GraderCommon { type: "output_schema"; schema: Record<string, unknown> }
/** Check a matched call after the replay cut, or require that the trial never called this tool. */
export interface ToolCallGrader extends GraderCommon { type: "tool_call"; name: string; status: "ok" | "failed" | "absent" }
/**
 * A command run in the trial's own sandbox after the agent finishes (the run's `verify` step, lib/run-verify.ts).
 * Exit 0 passes. A last stdout line of `{"score": 0.7}` sets the score (else 1 on pass, 0 on fail).
 */
export interface CodeGrader extends GraderCommon {
  type: "code";
  command: string;
  timeoutSeconds?: number;
  env?: Record<string, string>;
  cwd?: string;
}
/**
 * An LLM judge: the rubric graded by `judge.model` (required, never implied) with the in-run outcome grader's prompt
 * and verdict parser (pi/outcome-grader.ts), plus a 0..1 score. Passes on a `satisfied` verdict, or, with
 * `passThreshold`, when the score is at least it.
 */
export interface LlmGrader extends GraderCommon {
  type: "llm";
  rubric: string;
  judge: { model: string };
  passThreshold?: number;
}

export type GraderSpec =
  | ExactGrader
  | ContainsGrader
  | NotContainsGrader
  | RegexGrader
  | JsonMatchGrader
  | OutputSchemaGrader
  | ToolCallGrader
  | CodeGrader
  | LlmGrader;

export type GraderType = GraderSpec["type"];

export const GRADER_TYPES: readonly GraderType[] = [
  "exact", "contains", "not_contains", "regex", "json_match", "output_schema", "tool_call", "code", "llm",
];

/** One grader's verdict on one trial. `error` means it could not grade: never a pass or a fail. */
export interface GraderResult {
  id: string;
  type: GraderType;
  status: "pass" | "fail" | "error";
  /** First recorded turn with a call that failed this tool_call check. */
  turn?: number;
  /** 0..1 (0 on error). */
  score: number;
  required: boolean;
  weight: number;
  explanation?: string;
  /** What the grader itself cost (LLM judges), in USD; reported apart from the agent's cost. */
  costUsd?: number;
}

// ---- Eval sets ----

export interface EvalCaseInput {
  prompt: string;
}

export interface EvalCaseExpected {
  /** The expected final text (`exact` graders without a `value` compare against it). */
  text?: string;
  /** The expected structured answer (`json_match` graders without `equals` compare against it). */
  output?: unknown;
}

export interface EvalCase {
  /** 1-128 of [A-Za-z0-9_.-], unique in the set. */
  id: string;
  input: EvalCaseInput;
  /** Replay from this recorded turn. The prompt remains the task description for judges. */
  source?: { agentId: string; runId: string; turn: number };
  expected?: EvalCaseExpected;
  /** This case's graders; replace the set's `defaults.graders` when given. */
  graders?: GraderSpec[];
  tags?: string[];
}

export interface EvalSetInput {
  name?: string;
  description?: string;
  defaults?: { graders?: GraderSpec[] };
  cases: EvalCase[];
}

export interface EvalSet {
  lifecycle?: "Draft" | "Tested";
  slug: string;
  name: string | null;
  description: string | null;
  /** Bumps on every change of content (a PUT with the same content keeps it). */
  version: number;
  contentHash: string;
  defaults: { graders: GraderSpec[] };
  cases: EvalCase[];
  createdAt: number;
  updatedAt: number;
}

export interface EvalSetSummary {
  lifecycle?: "Draft" | "Tested";
  slug: string;
  name: string | null;
  description: string | null;
  version: number;
  caseCount: number;
  createdAt: number;
  updatedAt: number;
}

// ---- Eval runs ----

/** Fields a variant may set or override on the agent config it runs (a subset of PUT /v2/agents/:key). */
export interface EvalVariantConfig {
  model?: string;
  instructions?: string;
  builtins?: string[];
  builtinTools?: string[];
  skills?: string[];
  tools?: unknown[];
  mcpServers?: unknown[];
  thinkingLevel?: string;
  network?: unknown;
  webTools?: unknown;
  webProviders?: unknown;
  sandbox?: unknown;
  instanceType?: import("../../../shared/vm-size.ts").VmSize;
  keyScope?: string | null;
  language?: string | null;
  browser?: unknown;
  search?: unknown;
}

export type EvalVariantInput =
  | { name: string; agent: string; overrides?: EvalVariantConfig }
  | { name: string; config: EvalVariantConfig };

export interface EvalRunInput {
  evalSet: string;
  /** The set version to run (default: the latest). The run records the exact version either way. */
  version?: number;
  variants: EvalVariantInput[];
  /** Trials per case and variant (default 1, max 10). */
  trials?: number;
  /** Trials running at once across all variants (default 4). */
  maxConcurrency?: number;
  /** Required. The whole run's spend cap: agent runs plus LLM judges. */
  budget: { maxSpendUsd: number };
  /** Optional per-trial spend limit (default: the variant's share of the budget). */
  trialSpendLimitUsd?: number;
  /** Per-trial timeout in seconds (default 600). */
  trialTimeoutSeconds?: number;
  label?: string;
}

export type EvalRunStatus =
  | "queued"
  | "running"
  | "completed"
  | "completed_with_errors"
  | "budget_exhausted"
  | "cancelled"
  | "failed";

/**
 * A trial's status: `pass` / `fail` from its graders; `grader_error` when a grader could not grade; `run_error` when
 * the agent run itself failed (or timed out); `skipped` when it never ran (budget reached or cancelled).
 */
export type CaseStatus = "pass" | "fail" | "grader_error" | "run_error" | "skipped" | "completed" | "diverged";

export const REPLAY_FIELDS = ["turn", "atSeq", "tools", "overrides", "trials", "budget"] as const;

export interface ReplaySource {
  agentId: string;
  runId: string;
  turn: number;
  atSeq: number;
  original: { text: string; calls: string[] };
}

export interface TrialMetrics {
  costPending?: boolean;
  durationMs: number | null;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export interface CaseResult {
  source?: EvalCase["source"];
  replay?: { calls: string[]; lastTurn?: number; divergence?: { turn: number; expected: string[]; actual: string[]; reason?: string } };
  variant: string;
  caseId: string;
  trial: number;
  status: CaseStatus;
  /** Weighted mean of grader scores (null unless pass or fail). */
  score: number | null;
  graders: GraderResult[];
  /** The first 2,000 characters of the final text. */
  outputExcerpt: string | null;
  metrics: TrialMetrics;
  runRef: { agentId: string | null; agentKey: string | null; runId: string | null } | null;
  error?: { code: string; message: string } | null;
}

export interface VariantSummary {
  name: string;
  /** The model the variant ran (resolved, e.g. `camelrun/default` stays named as given plus `effectiveModel`). */
  model: string | null;
  /** Trials planned (cases × trials). */
  planned: number;
  /** Trials graded pass or fail. */
  n: number;
  passed: number;
  failed: number;
  graderErrors: number;
  runErrors: number;
  /** Unmatched recorded calls, excluded from n. Present for replay-backed sets. */
  diverged?: number;
  skipped: number;
  /** passed / n (null when n is 0). */
  passRate: number | null;
  /** Mean score over graded trials (null when n is 0). */
  meanScore: number | null;
  /** Agent spend (excludes judges); mean over trials that ran. */
  costUsd: { total: number; mean: number | null };
  /** LLM judge spend for this variant's trials. */
  judgeCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  latencyMs: { p50: number | null; p90: number | null };
}

export interface VariantDelta {
  variant: string;
  baseline: string;
  passRate: number | null;
  meanScore: number | null;
  costUsdMean: number | null;
  latencyP50Ms: number | null;
  latencyP90Ms: number | null;
}

export interface CaseDiff {
  caseId: string;
  /** Per variant: pass rate over its graded trials of this case (null when none was graded), and mean score. */
  variants: Record<string, { passRate: number | null; meanScore: number | null; statuses: CaseStatus[] }>;
}

export interface EvalComparison {
  baseline: string;
  deltas: VariantDelta[];
  /** Cases whose variants' pass rates differ (graded in every variant). */
  disagreements: CaseDiff[];
  /** Cases left out because some variant has no graded trial of them. */
  ungradedCases: string[];
}

export interface EvalRunView {
  lifecycle?: "Draft" | "Tested";
  replay?: ReplaySource;
  id: string;
  evalSet: string;
  evalSetVersion: number;
  status: EvalRunStatus;
  /** Set while a cancel is being applied (swarms stopping, finished trials being graded); status follows when done. */
  cancelling?: boolean;
  partial: boolean;
  label: string | null;
  trials: number;
  maxConcurrency: number;
  budget: { maxSpendUsd: number };
  spend: { agentUsd: number; judgeUsd: number; totalUsd: number };
  variants: Array<{ name: string; agent?: string; model: string | null; swarmId: string | null }>;
  summary: VariantSummary[];
  comparison: EvalComparison | null;
  /** A page of per-trial results (`?results=false` leaves them out); more with `resultsCursor`. */
  results?: CaseResult[];
  resultsNextCursor?: string | null;
  error: { code: string; message: string } | null;
  createdAt: number;
  endedAt: number | null;
}

// ---- Limits (and our reasons) ----

/** Cases per set: one swarm per variant takes cases × trials items, and swarms hold at most 2,000 (swarm/types.ts). */
export const EVAL_MAX_CASES = 200;
/** Trials per case: agent runs are nondeterministic; 10 is the design's cap (§1.4), past it cost grows faster than signal. */
export const EVAL_MAX_TRIALS = 10;
/** Variants per run: an A/B/n of 5 keeps 5 × 200 × 10 = 10,000 trials, within one day's budget-capped run. */
export const EVAL_MAX_VARIANTS = 5;
/** One case as JSON (design §1.2): larger fixtures belong in a workspace or files. */
export const EVAL_MAX_CASE_BYTES = 64 * 1024;
/** Graders per case: more than 20 checks on one answer is a sign the case should be split. */
export const EVAL_MAX_GRADERS = 20;
export const EVAL_DEFAULT_CONCURRENCY = 4;
/** Matches the swarm core's own cap (`SWARM_MAX_CONCURRENCY`). */
export const EVAL_MAX_CONCURRENCY = 100;
export const EVAL_DEFAULT_TRIAL_TIMEOUT_S = 600;
/** The judge prompt carries at most this much of the agent's answer. */
export const EVAL_JUDGE_MAX_ANSWER_CHARS = 60_000;
export const EVAL_OUTPUT_EXCERPT_CHARS = 2_000;
/**
 * Trials per run (cases × trials × variants). One swarm holds at most 2,000 items (`SWARM_MAX_ITEMS`), and the whole
 * run's results are aggregated in one Durable Object: 2,000 rows of a few KiB stay well inside its memory and the
 * 32 MiB RPC limit. A bigger study is several runs.
 */
export const EVAL_MAX_TOTAL_TRIALS = 2_000;
/** LLM judgements per run (trials × LLM graders), for the same reasons. */
export const EVAL_MAX_JUDGEMENTS = 2_000;
/** Judge items per swarm. Load only one chunk of bounded answers and replay logs at a time. */
export const EVAL_JUDGE_CHUNK_ITEMS = 100;
/** Per-trial results per page of `GET /v2/evals/runs/:id` (default and max). */
export const EVAL_RESULTS_PAGE_DEFAULT = 200;
export const EVAL_RESULTS_PAGE_MAX = 1_000;
/** Finished runs kept per account; older ones (and their results) are deleted when a run finishes. */
export const EVAL_MAX_RETAINED_RUNS = 200;
/** Eval sets per account, and versions kept per set beyond those a retained run uses. */
export const EVAL_MAX_SETS = 200;
export const EVAL_MAX_KEPT_VERSIONS = 20;
/** Consecutive failed ticks before a run is failed (a permanent error fails it at once). */
export const EVAL_MAX_TICK_FAILURES = 10;
