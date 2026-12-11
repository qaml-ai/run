import { ApiError, type RunOutcomeView } from "../types.ts";
import {
  DEFAULT_OUTCOME_ITERATIONS,
  MAX_OUTCOME_DESCRIPTION_CHARS,
  MAX_OUTCOME_ITERATIONS,
  MAX_OUTCOME_RUBRIC_CHARS,
  type OutcomeEvaluation,
  type OutcomeSpec,
} from "./outcome-grader.ts";

/**
 * A run's outcome in `runs.outcome_json`: the spec it was started with and its evaluations so far (`outcome-grader.ts`).
 * The run record shows the evaluations and the spec's id and iterations, not the description or rubric (they can be
 * large, and run records are read in bulk).
 */
export interface StoredRunOutcome extends OutcomeSpec {
  evaluations: OutcomeEvaluation[];
}

const ALLOWED_OUTCOME_KEYS = new Set(["id", "description", "rubric", "maxIterations"]);
const OUTCOME_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** Validates `StartRunInput.outcome`. Every bad field is a 400; nothing is defaulted but `maxIterations`. */
export function normalizeRunOutcome(raw: unknown): OutcomeSpec | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ApiError(400, "invalid_outcome", "outcome must be an object");
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!ALLOWED_OUTCOME_KEYS.has(k)) throw new ApiError(400, "invalid_outcome", `outcome.${k} is not a field (id, description, rubric, maxIterations)`);
  if (typeof o.id !== "string" || !OUTCOME_ID_RE.test(o.id)) throw new ApiError(400, "invalid_outcome", "outcome.id must be 1-128 letters, digits, '_' or '-'");
  if (typeof o.description !== "string" || !o.description.trim() || o.description.length > MAX_OUTCOME_DESCRIPTION_CHARS) {
    throw new ApiError(400, "invalid_outcome", `outcome.description must be a non-empty string of at most ${MAX_OUTCOME_DESCRIPTION_CHARS} characters`);
  }
  if (typeof o.rubric !== "string" || !o.rubric.trim() || o.rubric.length > MAX_OUTCOME_RUBRIC_CHARS) {
    throw new ApiError(400, "invalid_outcome", `outcome.rubric must be a non-empty string of at most ${MAX_OUTCOME_RUBRIC_CHARS} characters`);
  }
  const max = o.maxIterations ?? DEFAULT_OUTCOME_ITERATIONS;
  if (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > MAX_OUTCOME_ITERATIONS) {
    throw new ApiError(400, "invalid_outcome", `outcome.maxIterations must be an integer from 1 to ${MAX_OUTCOME_ITERATIONS}`);
  }
  return { id: o.id, description: o.description, rubric: o.rubric, maxIterations: max };
}

export function readRunOutcome(sql: SqlStorage, runId: string): StoredRunOutcome | null {
  const row = sql.exec<{ outcome_json: string | null }>("SELECT outcome_json FROM runs WHERE id = ?1", runId).toArray()[0];
  return row?.outcome_json ? (JSON.parse(row.outcome_json) as StoredRunOutcome) : null;
}

/** Writes one evaluation: a later write for the same iteration (its end, or a re-grade after a crash) replaces it. */
export function recordOutcomeEvaluation(sql: SqlStorage, runId: string, evaluation: OutcomeEvaluation): void {
  const outcome = readRunOutcome(sql, runId);
  if (!outcome) return;
  outcome.evaluations = [...outcome.evaluations.filter((e) => e.iteration !== evaluation.iteration), evaluation].sort((a, b) => a.iteration - b.iteration);
  sql.exec("UPDATE runs SET outcome_json = ?1 WHERE id = ?2", JSON.stringify(outcome), runId);
}

/** What a run record shows of its outcome. */
export function runOutcomeView(json: string | null): RunOutcomeView | undefined {
  if (!json) return undefined;
  const o = JSON.parse(json) as StoredRunOutcome;
  return { id: o.id, maxIterations: o.maxIterations, evaluations: o.evaluations };
}
