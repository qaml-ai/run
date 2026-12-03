/**
 * Outcomes (`user.define_outcome`) on camelRun's outcome grader (`pi/outcome-grader.ts`).
 *
 * An outcome is one camelRun run started with `outcome: { id, description, rubric, maxIterations }`. The agent's prompt
 * is the description and the rubric (`outcomePrompt`); each final answer is graded by a separate request to the
 * session's model, and the agent revises until the grader is satisfied, says the rubric cannot apply, or the
 * iterations run out. The run record carries the evaluations; this module turns them into Managed Agents'
 * `span.outcome_evaluation_start` / `span.outcome_evaluation_end` events and the session's `outcome_evaluations`.
 *
 * The description and the rubric are kept in a facade document per outcome (`cma.outcome`, child of the session), not
 * in the session document (which holds at most 512 KB) and not in run records (read in bulk on every stream read).
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { MAX_OUTCOME_DESCRIPTION_CHARS, MAX_OUTCOME_ITERATIONS, MAX_OUTCOME_RUBRIC_CHARS, OUTCOME_MARKER, type OutcomeEvaluation } from "../../pi/outcome-grader.ts";
import type { Env, RunRecord } from "../../types.ts";
import { compatIO, invalid, notSupported, runCompat } from "./errors.ts";
import { readFileBytesEffect } from "./files.ts";
import { iso, isObj, type Json } from "./mapping.ts";

export const NS_OUTCOME = "cma.outcome";
/** Managed Agents' default `max_iterations`. */
export const DEFAULT_MAX_ITERATIONS = 3;

export type RubricParam = { type: "text"; content: string } | { type: "file"; file_id: string };

export interface DefineOutcome {
  description: string;
  rubric: RubricParam;
  /** As sent (null when left out); the run uses `DEFAULT_MAX_ITERATIONS` then. */
  maxIterations: number | null;
}

/** The facade document of one outcome. */
export interface OutcomeDoc extends Json {
  outcome_id: string;
  session_id: string;
  description: string;
  rubric: RubricParam;
  max_iterations: number | null;
  processed_at: string;
}

type Tenant = {
  compatGet(namespace: string, id: string): Promise<Record<string, unknown> | null>;
  compatPut(namespace: string, id: string, doc: Record<string, unknown>, parent?: string | null): Promise<unknown>;
  compatDelete(namespace: string, id: string): Promise<boolean>;
  compatList(namespace: string, opts?: { parent?: string | null; limit?: number; after?: string; order?: "asc" | "desc" }): Promise<{ docs: Array<Record<string, unknown>>; next: string | null }>;
};

const EVENT_FIELDS = new Set(["type", "description", "rubric", "max_iterations"]);
const isOutcomeIterations = Schema.is(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_OUTCOME_ITERATIONS })));

/** Validates a `user.define_outcome` event. Every refusal is a 400 naming the field. */
export function parseDefineOutcome(ev: Json): DefineOutcome {
  for (const k of Object.keys(ev)) if (!EVENT_FIELDS.has(k)) throw invalid(`user.define_outcome: unknown field "${k}"`);
  if (typeof ev.description !== "string" || !ev.description.trim()) throw invalid("user.define_outcome: description is required");
  if (ev.description.length > MAX_OUTCOME_DESCRIPTION_CHARS) {
    throw invalid(`user.define_outcome: description is longer than camelRun's limit of ${MAX_OUTCOME_DESCRIPTION_CHARS} characters`);
  }
  const r = ev.rubric;
  if (!isObj(r)) throw invalid("user.define_outcome: rubric is required ({type: \"text\", content} or {type: \"file\", file_id})");
  let rubric: RubricParam;
  if (r.type === "text") {
    if (typeof r.content !== "string" || !r.content.trim()) throw invalid("user.define_outcome: rubric.content must be a non-empty string");
    if (r.content.length > MAX_OUTCOME_RUBRIC_CHARS) throw invalid(`user.define_outcome: rubric.content is longer than camelRun's limit of ${MAX_OUTCOME_RUBRIC_CHARS} characters`);
    for (const k of Object.keys(r)) if (k !== "type" && k !== "content") throw invalid(`user.define_outcome: unknown field "rubric.${k}"`);
    rubric = { type: "text", content: r.content };
  } else if (r.type === "file") {
    if (typeof r.file_id !== "string" || !r.file_id) throw invalid("user.define_outcome: rubric.file_id must be a file id");
    for (const k of Object.keys(r)) if (k !== "type" && k !== "file_id") throw invalid(`user.define_outcome: unknown field "rubric.${k}"`);
    rubric = { type: "file", file_id: r.file_id };
  } else {
    throw invalid(`user.define_outcome: rubric.type must be 'text' or 'file', not '${String(r.type).slice(0, 64)}'`);
  }
  const max = ev.max_iterations;
  if (max !== undefined && max !== null && !isOutcomeIterations(max)) {
    throw invalid(`user.define_outcome: max_iterations must be an integer from 1 to ${MAX_OUTCOME_ITERATIONS}`);
  }
  return { description: ev.description, rubric, maxIterations: typeof max === "number" ? max : null };
}

/**
 * `initial_events` on session create: Managed Agents rejects the whole create when it has more than one
 * `user.define_outcome` or one that is invalid, so these are checked before the session exists.
 */
export function checkInitialOutcomes(events: unknown): void {
  if (!Array.isArray(events)) return;
  const outcomes = events.filter((e) => isObj(e) && e.type === "user.define_outcome") as Json[];
  if (outcomes.length > 1) throw invalid("initial_events may hold at most one user.define_outcome");
  for (const ev of outcomes) parseDefineOutcome(ev);
}

/** The rubric's text: inline, or a Files API file that must be UTF-8 text. */
export const rubricTextEffect = Effect.fn("AnthropicOutcomes.rubricText")(function*(env: Env, tenant: Pick<Tenant, "compatGet">, tenantId: string, rubric: RubricParam) {
  if (rubric.type === "text") return rubric.content;
  const { bytes } = yield* readFileBytesEffect(env, tenant, tenantId, rubric.file_id);
  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    catch: () => notSupported(`rubric file '${rubric.file_id}' is not UTF-8 text (send a Markdown or plain-text rubric)`),
  });
  if (!text.trim()) return yield* Effect.fail(invalid(`user.define_outcome: rubric file '${rubric.file_id}' is empty`));
  if (text.length > MAX_OUTCOME_RUBRIC_CHARS) {
    return yield* Effect.fail(invalid(`user.define_outcome: rubric file '${rubric.file_id}' is longer than camelRun's limit of ${MAX_OUTCOME_RUBRIC_CHARS} characters`));
  }
  return text;
});

export function rubricText(env: Env, tenant: Pick<Tenant, "compatGet">, tenantId: string, rubric: RubricParam): Promise<string> {
  return runCompat(rubricTextEffect(env, tenant, tenantId, rubric));
}

/** The agent's prompt for an outcome: the task, and the rubric it will be graded on. */
export function outcomePrompt(description: string, rubric: string): string {
  return [
    description,
    "",
    "When you give your final answer, a separate grader evaluates your work against the rubric below. If a criterion is not met, you get the grader's feedback and revise.",
    "",
    "<rubric>",
    rubric,
    "</rubric>",
  ].join("\n");
}

/** Whether a history user message is an outcome grader's input (revision feedback), not the caller's. */
export function isOutcomeInput(text: unknown): boolean {
  return typeof text === "string" && text.startsWith(OUTCOME_MARKER);
}

/**
 * The run a history message belongs to. camelRun's history names the run on the messages its prompt starts; the
 * grader's inputs (and the answers after them) carry none, so a message without a run that falls inside an outcome
 * run's time is that run's. Imported transcripts predate every run and keep none.
 */
export function attributeOutcomeRun<M extends { runId: string | null; createdAt: number }>(msg: M, runs: RunRecord[]): M {
  if (msg.runId !== null) return msg;
  const run = runs.find((r) => r.outcome && !r.batchedInto && r.startedAt <= msg.createdAt && (r.endedAt === undefined || msg.createdAt <= r.endedAt));
  return run ? { ...msg, runId: run.id } : msg;
}

/** The 0-based iteration whose evaluation a grader input follows (`[outcome grader] iteration N of M` follows N-1). */
export function outcomeInputIteration(text: string): number | null {
  const m = /^\[outcome grader\] iteration (\d+) of \d+/.exec(text);
  return m ? Number(m[1]) - 1 : null;
}

export const saveOutcomeEffect = Effect.fn("AnthropicOutcomes.saveOutcome")(function*(tenant: Tenant, doc: OutcomeDoc) {
  yield* compatIO(() => tenant.compatPut(NS_OUTCOME, doc.outcome_id, doc, doc.session_id));
});

export function saveOutcome(tenant: Tenant, doc: OutcomeDoc): Promise<void> {
  return runCompat(saveOutcomeEffect(tenant, doc));
}

/** The session's outcome documents by outcome id (only read when its runs have outcomes). */
export const loadOutcomesEffect = Effect.fn("AnthropicOutcomes.loadOutcomes")(function*(tenant: Tenant, sessionId: string) {
  const out = new Map<string, OutcomeDoc>();
  let after: string | undefined;
  for (let page = 0; page < 50; page++) {
    const res = yield* compatIO(() => tenant.compatList(NS_OUTCOME, { parent: sessionId, limit: 200, order: "asc", ...(after ? { after } : {}) }));
    for (const d of res.docs as OutcomeDoc[]) out.set(d.outcome_id, d);
    if (!res.next) break;
    after = res.next;
  }
  return out;
});

export function loadOutcomes(tenant: Tenant, sessionId: string): Promise<Map<string, OutcomeDoc>> {
  return runCompat(loadOutcomesEffect(tenant, sessionId));
}

export const deleteOutcomesEffect = Effect.fn("AnthropicOutcomes.deleteOutcomes")(function*(tenant: Tenant, sessionId: string) {
  const outcomes = yield* loadOutcomesEffect(tenant, sessionId);
  for (const id of outcomes.keys()) yield* compatIO(() => tenant.compatDelete(NS_OUTCOME, id));
});

export function deleteOutcomes(tenant: Tenant, sessionId: string): Promise<void> {
  return runCompat(deleteOutcomesEffect(tenant, sessionId));
}

/** Fills the description, rubric and `max_iterations` of `user.define_outcome` events built from run records. */
export function fillDefineOutcomes(events: Json[], outcomes: Map<string, OutcomeDoc>): Json[] {
  return events.map((e) => {
    if (e.type !== "user.define_outcome") return e;
    const d = outcomes.get(e.outcome_id as string);
    return d ? { ...e, description: d.description, max_iterations: d.max_iterations, rubric: d.rubric } : e;
  });
}

const TERMINAL = new Set(["satisfied", "failed", "max_iterations_reached"]);

/** An evaluation the grader could not make reads as `failed`, with why (the run fails with `outcome_grader_failed`). */
function endResult(e: OutcomeEvaluation): { result: string; explanation: string } {
  if (e.error) return { result: "failed", explanation: `The grader could not evaluate this iteration: ${e.error}` };
  return { result: e.result ?? "failed", explanation: e.explanation ?? "" };
}

export const evaluationStartId = (runId: string, iteration: number) => `sevt_os${iteration}_${runId}`;
export const evaluationEndId = (runId: string, iteration: number) => `sevt_oe${iteration}_${runId}`;

/**
 * The outcome events of one run's evaluations up to `upTo` (inclusive; all when left out), skipping ids in `emitted`.
 * A run that ended cancelled while its outcome was still open gets Managed Agents' `interrupted` end: for the
 * evaluation in progress, or with an empty `outcome_evaluation_start_id` when none had started.
 */
export function outcomeEvents(run: RunRecord, emitted: Set<string>, upTo?: number): Json[] {
  const outcome = run.outcome;
  if (!outcome) return [];
  const out: Json[] = [];
  const push = (ev: Json) => {
    if (emitted.has(ev.id as string)) return;
    emitted.add(ev.id as string);
    out.push(ev);
  };
  for (const e of outcome.evaluations) {
    if (upTo !== undefined && e.iteration > upTo) break;
    const startId = evaluationStartId(run.id, e.iteration);
    push({ id: startId, iteration: e.iteration, outcome_id: outcome.id, processed_at: iso(e.startedAt), type: "span.outcome_evaluation_start" });
    if (e.endedAt === undefined) continue;
    const u = e.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    push({
      id: evaluationEndId(run.id, e.iteration),
      ...endResult(e),
      iteration: e.iteration,
      outcome_evaluation_start_id: startId,
      outcome_id: outcome.id,
      processed_at: iso(e.endedAt),
      type: "span.outcome_evaluation_end",
      usage: { cache_creation_input_tokens: u.cacheWrite, cache_read_input_tokens: u.cacheRead, input_tokens: u.input, output_tokens: u.output },
    });
  }
  if (upTo === undefined && run.status === "cancelled") {
    const last = outcome.evaluations.at(-1);
    const terminal = last && last.endedAt !== undefined && (last.error || TERMINAL.has(last.result ?? ""));
    if (!terminal) {
      const open = last && last.endedAt === undefined ? last : null;
      const iteration = open ? open.iteration : last ? last.iteration + 1 : 0;
      push({
        id: evaluationEndId(run.id, iteration),
        explanation: "The session was interrupted.",
        iteration,
        outcome_evaluation_start_id: open ? evaluationStartId(run.id, iteration) : "",
        outcome_id: outcome.id,
        processed_at: iso(run.endedAt ?? run.startedAt),
        result: "interrupted",
        type: "span.outcome_evaluation_end",
        usage: { cache_creation_input_tokens: 0, cache_read_input_tokens: 0, input_tokens: 0, output_tokens: 0 },
      });
    }
  }
  return out;
}

/**
 * The session's `outcome_evaluations`: one entry per outcome in camelRun's recent-run window, oldest first. `result`
 * while it runs: `pending` (queued), `evaluating` (the grader is working), `running` (the agent is); then the last
 * evaluation's result, `interrupted`, or `failed` for a run that failed.
 */
export function outcomeEvaluationsField(runs: RunRecord[], outcomes: Map<string, OutcomeDoc>): Json[] {
  return runs
    .filter((r) => r.outcome && !r.batchedInto)
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((r) => {
      const o = r.outcome!;
      const last = o.evaluations.at(-1);
      const ended = r.status === "completed" || r.status === "failed" || r.status === "cancelled";
      let result: string;
      if (r.status === "queued") result = "pending";
      else if (!ended) result = last && last.endedAt === undefined ? "evaluating" : "running";
      else if (last?.error) result = "failed";
      else if (last?.endedAt !== undefined && TERMINAL.has(last.result ?? "")) result = last.result!;
      else if (r.status === "cancelled") result = "interrupted";
      else result = "failed";
      const explanation = last?.error ? endResult(last).explanation : (last?.explanation ?? (r.status === "failed" ? (r.error?.message ?? null) : null));
      return {
        completed_at: ended ? iso(r.endedAt ?? r.startedAt) : null,
        description: outcomes.get(o.id)?.description ?? "",
        explanation,
        iteration: last?.iteration ?? 0,
        outcome_id: o.id,
        result,
        type: "outcome_evaluation",
      };
    });
}
