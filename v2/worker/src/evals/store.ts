/**
 * The tenant's eval store and runner, hosted on an unconfigured `AgentDO` instance named `evals:<tenantId>` (the same
 * pattern as swarms, `swarm:<tenantId>:<id>`, and the dream runner): eval sets with their versions, eval runs, and
 * per-trial results, in that object's SQLite. Recorded replays use stateless run admission and no swarm.
 *
 * A run's trials execute as one swarm per variant (started by the route, evals/routes.ts, through swarm/service.ts so
 * funding, abuse admission and validation are the swarm core's). While any run is active, an `AlarmJobs` job
 * (`camelrun_eval_tick`) drives each run through its phases:
 *   trials   → every variant's swarm settles; each trial is graded once (deterministic graders; `code` graders from the
 *              run's verify step on a kept worker, deleted afterwards) and stored with its pending LLM graders;
 *   replay   → sourced cases run serially against the remaining variant budgets, using the same graders;
 *   judging  → judge swarms of at most `EVAL_JUDGE_CHUNK_ITEMS` items, rebuilt from the stored pending rows in a fixed
 *              order (evals/judging.ts), each started idempotently; verdicts are matched back by (trial, grader);
 *   finalize → status, per-variant summary and comparison are written once; old runs past the retention cap go.
 * Every step is idempotent on the stored state, so an eviction, deploy or failed call resumes where it stopped. A run
 * that keeps failing (or fails permanently) is failed on its own; other runs keep advancing.
 */
import { createHash } from "node:crypto";
import type { Agent } from "../agent/context.ts";
import { getAgentStub } from "../agent/shared.ts";
import { sha256Hex } from "../crypto.ts";
import type { AlarmJobOutcome } from "../lib/alarm-jobs.ts";
import { apiError } from "../lib/error-codes.ts";
import { logEvent } from "../lib/reliable.ts";
import { validateSwarmCreateInput } from "../swarm/batch-engine.ts";
import { cleanupEphemeralAgent } from "../swarm/child-runner.ts";
import { isTerminalSwarmStatus, swarmDoName, type SwarmCreateInput, type SwarmItemRecord, type SwarmSummary } from "../swarm/types.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { extractApiError, type Env, type RunRecord } from "../types.ts";
import { linkTest, type Ref } from "./improvement-store.ts";
import { compareVariants, summarizeVariant } from "./aggregate.ts";
import { combineCase, effectiveGraders, gradeDeterministic, graderError, judgeResult, type TrialAnswer } from "./graders.ts";
import { buildJudgeItems, chunkJudgeItems, judgeKey, judgeMetadataOf, planJudges, type PendingJudgeRow } from "./judging.ts";
import { emptyTrial, replayWorkLog, runRecordedTrial, type RecordedCase, type ReplayOverrides, type ReplayTrial } from "./replay.ts";
import {
  EVAL_DEFAULT_TRIAL_TIMEOUT_S,
  EVAL_JUDGE_MAX_ANSWER_CHARS,
  EVAL_MAX_KEPT_VERSIONS,
  EVAL_MAX_RETAINED_RUNS,
  EVAL_MAX_SETS,
  EVAL_MAX_TICK_FAILURES,
  EVAL_OUTPUT_EXCERPT_CHARS,
  EVAL_RESULTS_PAGE_DEFAULT,
  type CaseResult,
  type EvalCase,
  type EvalComparison,
  type EvalRunStatus,
  type EvalRunView,
  type EvalSet,
  type EvalSetInput,
  type EvalSetSummary,
  type GraderResult,
  type LlmGrader,
  type VariantSummary,
} from "./types.ts";

export const EVAL_TICK_JOB = "camelrun:eval_tick";
export const EVAL_TICK_JOB_FN = "camelrun_eval_tick";
/** Between polls of a run's swarms: trials take seconds to minutes, and each poll is one DO call per swarm. */
const EVAL_TICK_INTERVAL_MS = 5_000;
const SWARM_PAGE = 500;
/** A run stuck in `queued` (its route died before the swarms started) fails after this long. */
const QUEUED_TIMEOUT_MS = 10 * 60_000;

export function evalsDoName(tenantId: string): string {
  return `evals:${tenantId}`;
}

export function evalsStub(env: Env, tenantId: string) {
  return getAgentStub(env, evalsDoName(tenantId));
}

/** A variant as the runner keeps it. */
export interface StoredVariant {
  replay?: RecordedCase["source"];
  name: string;
  agent?: string;
  model: string | null;
  swarmId: string | null;
  /** Share of the budget for its trials (USD). */
  budgetUsd: number;
}

export interface RegisterRunInput {
  improvements?: Ref[];
  recorded?: RecordedCase;
  replays?: ReplayOverrides[];
  trialSpendLimitUsd?: number;
  id: string;
  tenantId: string;
  evalSet: string;
  evalSetVersion: number;
  trials: number;
  maxConcurrency: number;
  maxSpendUsd: number;
  trialTimeoutSeconds?: number;
  label: string | null;
  variants: StoredVariant[];
}

type Phase = "trials" | "replay" | "judging" | "done";

interface ReplayPlan {
  overrides: ReplayOverrides[];
  trialSpendLimitUsd?: number;
  remaining: number[];
  next: number;
}

type RunRow = {
  id: string;
  tenant_id: string;
  set_slug: string;
  set_version: number;
  status: EvalRunStatus;
  phase: Phase;
  label: string | null;
  trials: number;
  max_concurrency: number;
  max_spend_usd: number;
  trial_timeout_s: number;
  variants_json: string;
  judge_swarms_json: string | null;
  judge_chunks: number | null;
  agent_spend_usd: number;
  judge_spend_usd: number;
  budget_hit: number;
  tick_failures: number;
  summary_json: string | null;
  comparison_json: string | null;
  error_json: string | null;
  cancelled_at: number | null;
  created_at: number;
  ended_at: number | null;
};

type ResultRow = {
  run_id: string;
  variant: string;
  case_id: string;
  trial: number;
  status: CaseResult["status"];
  score: number | null;
  graders_json: string;
  excerpt: string | null;
  metrics_json: string;
  run_ref_json: string | null;
  error_json: string | null;
  pending_json: string | null;
  answer_text: string | null;
};

type SetVersionRow = {
  tested: number;
  slug: string;
  version: number;
  content_hash: string;
  body_json: string;
  created_at: number;
};

function ensureEvalSql(t: Agent): void {
  t.ensureSql();
  t.ctx.storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS eval_sets (
      slug TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      name TEXT,
      description TEXT,
      case_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS eval_set_versions (
      slug TEXT NOT NULL,
      version INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      body_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (slug, version)
    );
    CREATE TABLE IF NOT EXISTS eval_runs (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      set_slug TEXT NOT NULL,
      set_version INTEGER NOT NULL,
      status TEXT NOT NULL,
      phase TEXT NOT NULL,
      label TEXT,
      trials INTEGER NOT NULL,
      max_concurrency INTEGER NOT NULL,
      max_spend_usd REAL NOT NULL,
      trial_timeout_s INTEGER NOT NULL DEFAULT ${EVAL_DEFAULT_TRIAL_TIMEOUT_S},
      variants_json TEXT NOT NULL,
      judge_swarms_json TEXT,
      judge_chunks INTEGER,
      agent_spend_usd REAL NOT NULL DEFAULT 0,
      judge_spend_usd REAL NOT NULL DEFAULT 0,
      budget_hit INTEGER NOT NULL DEFAULT 0,
      tick_failures INTEGER NOT NULL DEFAULT 0,
      summary_json TEXT,
      comparison_json TEXT,
      error_json TEXT,
      cancelled_at INTEGER,
      created_at INTEGER NOT NULL,
      ended_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS eval_runs_by_set ON eval_runs (set_slug, created_at, id);
    CREATE INDEX IF NOT EXISTS eval_runs_by_time ON eval_runs (created_at, id);
    CREATE INDEX IF NOT EXISTS eval_runs_by_phase ON eval_runs (phase);
    CREATE TABLE IF NOT EXISTS eval_replays (
      id TEXT PRIMARY KEY,
      input TEXT NOT NULL,
      claimed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS eval_results (
      run_id TEXT NOT NULL,
      variant TEXT NOT NULL,
      case_id TEXT NOT NULL,
      trial INTEGER NOT NULL,
      status TEXT NOT NULL,
      score REAL,
      graders_json TEXT NOT NULL,
      excerpt TEXT,
      metrics_json TEXT NOT NULL,
      run_ref_json TEXT,
      error_json TEXT,
      pending_json TEXT,
      answer_text TEXT,
      judge_work TEXT,
      PRIMARY KEY (run_id, variant, case_id, trial)
    );
  `);
  const columns = t.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(eval_results)").toArray();
  if (!columns.some(c => c.name === "judge_work")) t.ctx.storage.sql.exec("ALTER TABLE eval_results ADD COLUMN judge_work TEXT");
}

const parse = <T>(json: string | null): T | null => (json ? (JSON.parse(json) as T) : null);

// ---- Eval sets ----

// A completed run is evidence only for its exact, immutable version.
export function completedRuns(t: Agent, ids: string[]) {
  ensureEvalSql(t);
  return t.ctx.storage.sql.exec<{ id: string }>(
    "SELECT id FROM eval_runs WHERE status = 'completed' AND id IN (SELECT value FROM json_each(?))",
    JSON.stringify(ids)).toArray().map(r => r.id);
}

const testedVersion = `EXISTS (SELECT 1 FROM eval_runs
  WHERE set_slug = slug AND set_version = version AND status = 'completed') AS tested`;

export function setLifecycle(t: Agent, slug: string, version: number) {
  ensureEvalSql(t);
  return t.ctx.storage.sql.exec(
    "SELECT 1 FROM eval_runs WHERE set_slug = ? AND set_version = ? AND status = 'completed' LIMIT 1",
    slug, version).toArray().length ? "Tested" as const : "Draft" as const;
}

function setFromVersion(row: SetVersionRow, head: { created_at: number; updated_at: number }): EvalSet {
  const body = JSON.parse(row.body_json) as EvalSetInput;
  return {
    lifecycle: row.tested ? "Tested" : "Draft",
    slug: row.slug,
    name: body.name ?? null,
    description: body.description ?? null,
    version: row.version,
    contentHash: row.content_hash,
    defaults: { graders: body.defaults?.graders ?? [] },
    cases: body.cases,
    createdAt: head.created_at,
    updatedAt: head.updated_at,
  };
}

/** Upserts a set (validated, secrets restored, by the route). Same content keeps the version; changes bump it. */
export function putEvalSet(t: Agent, slug: string, input: EvalSetInput, onVersion?: (version: number) => void, expectedVersion?: number): { set: EvalSet; created: boolean } {
  ensureEvalSql(t);
  const body = JSON.stringify(input);
  // Stay synchronous from a suggestion's revision checks through its receipt and the set write.
  const hash = createHash("sha256").update(body).digest("hex").slice(0, 32);
  const sql = t.ctx.storage.sql;
  const now = Date.now();
  const created = t.ctx.storage.transactionSync(() => {
    const head = sql.exec<{ version: number; content_hash: string; deleted_at: number | null }>(
      `SELECT version, content_hash, deleted_at FROM eval_sets WHERE slug = ?1`, slug).toArray()[0];
    if (expectedVersion !== undefined && expectedVersion !== (head?.deleted_at === null ? head.version : 0)) {
      throw apiError("eval_set_version_mismatch", "Set changed. Review the current version before saving.");
    }
    if (head && head.deleted_at === null && head.content_hash === hash) return false;
    if (!head || head.deleted_at !== null) {
      const live = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM eval_sets WHERE deleted_at IS NULL`).toArray()[0]?.n ?? 0;
      if (live >= EVAL_MAX_SETS) {
        throw apiError("invalid_request", `An account holds at most ${EVAL_MAX_SETS} eval sets; delete one first`);
      }
    }
    // Deletion may have pruned every version. Never reuse a stale reviewer's version number.
    const version = (head?.version ?? 0) + 1;
    onVersion?.(version);
    sql.exec(`INSERT INTO eval_set_versions (slug, version, content_hash, body_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`,
      slug, version, hash, body, now);
    const cols = [input.name ?? null, input.description ?? null, input.cases.length] as const;
    if (head) {
      sql.exec(
        `UPDATE eval_sets SET version = ?2, content_hash = ?3, updated_at = ?4, name = ?5, description = ?6, case_count = ?7,
           created_at = CASE WHEN deleted_at IS NULL THEN created_at ELSE ?4 END, deleted_at = NULL WHERE slug = ?1`,
        slug, version, hash, now, ...cols);
    } else {
      sql.exec(
        `INSERT INTO eval_sets (slug, version, content_hash, name, description, case_count, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)`,
        slug, version, hash, ...cols, now);
    }
    pruneSetVersions(t, slug, version);
    return !head || head.deleted_at !== null;
  });
  const set = getEvalSet(t, slug);
  if (!set) throw new Error("Eval set vanished after write");
  return { set, created };
}

/** Keeps the newest `EVAL_MAX_KEPT_VERSIONS` versions of a set (all when `keepNewest` is 0) plus any a kept run used. */
function pruneSetVersions(t: Agent, slug: string, current: number, keepNewest = EVAL_MAX_KEPT_VERSIONS): void {
  t.ctx.storage.sql.exec(
    `DELETE FROM eval_set_versions WHERE slug = ?1 AND version <= ?2
       AND version NOT IN (SELECT set_version FROM eval_runs WHERE set_slug = ?1)`,
    slug, current - keepNewest);
}

/** The set at `version` (default: its current one). */
export function getEvalSet(t: Agent, slug: string, version?: number, opts: { includeDeleted?: boolean } = {}): EvalSet | null {
  ensureEvalSql(t);
  const sql = t.ctx.storage.sql;
  const head = sql.exec<{ version: number; created_at: number; updated_at: number; deleted_at: number | null }>(
    `SELECT version, created_at, updated_at, deleted_at FROM eval_sets WHERE slug = ?1`, slug).toArray()[0];
  if (!head || (head.deleted_at !== null && !opts.includeDeleted)) return null;
  const row = sql.exec<SetVersionRow>(`SELECT *, ${testedVersion} FROM eval_set_versions WHERE slug = ?1 AND version = ?2`, slug, version ?? head.version)
    .toArray()[0];
  return row ? setFromVersion(row, head) : null;
}

/** Set summaries from their own columns: no case bodies are read. */
export function listEvalSets(t: Agent): EvalSetSummary[] {
  ensureEvalSql(t);
  return t.ctx.storage.sql.exec<{ tested: number; slug: string; version: number; name: string | null; description: string | null; case_count: number; created_at: number; updated_at: number }>(
    `SELECT slug, version, name, description, case_count, created_at, updated_at,
      ${testedVersion}
      FROM eval_sets WHERE deleted_at IS NULL ORDER BY slug`,
  ).toArray().map((r) => ({
    lifecycle: r.tested ? "Tested" : "Draft", slug: r.slug, name: r.name, description: r.description, version: r.version,
    caseCount: r.case_count, createdAt: r.created_at, updatedAt: r.updated_at,
  }));
}

/** Deletes a set: versions no kept run uses go now; the others go with those runs. */
export function deleteEvalSet(t: Agent, slug: string): boolean {
  ensureEvalSql(t);
  return t.ctx.storage.transactionSync(() => {
    const deleted = t.ctx.storage.sql.exec(`UPDATE eval_sets SET deleted_at = ?2 WHERE slug = ?1 AND deleted_at IS NULL`, slug, Date.now())
      .rowsWritten > 0;
    if (deleted) pruneSetVersions(t, slug, Number.MAX_SAFE_INTEGER, 0);
    return deleted;
  });
}

// ---- Eval runs ----

export async function registerEvalRun(t: Agent, input: RegisterRunInput): Promise<EvalRunView> {
  ensureEvalSql(t);
  if (!input.recorded) {
    const set = getEvalSet(t, input.evalSet, input.evalSetVersion);
    if (!set) throw apiError("eval_set_not_found", `Eval set '${input.evalSet}' version ${input.evalSetVersion} not found`);
    if (!input.replays && set.cases.some(c => c.source)) throw apiError("do_update_pending", "Eval replay is updating. Retry in a moment.");
  }
  t.ctx.storage.transactionSync(() => {
    if (input.improvements) linkTest(t, input.improvements, input.id);
    if (input.replays) {
      const plan: ReplayPlan = {
        overrides: input.replays, trialSpendLimitUsd: input.trialSpendLimitUsd,
        remaining: input.variants.map(v => v.budgetUsd), next: 0,
      };
      const json = JSON.stringify(plan);
      if (new TextEncoder().encode(json).length > 1_900_000) throw apiError("payload_too_large", "Replay overrides exceed the SQLite row limit");
      t.ctx.storage.sql.exec("INSERT INTO eval_replays (id, input) VALUES (?, ?)", input.id, json);
    }
    t.ctx.storage.sql.exec(
      `INSERT INTO eval_runs (id, tenant_id, set_slug, set_version, status, phase, label, trials, max_concurrency, max_spend_usd,
         trial_timeout_s, variants_json, created_at) VALUES (?1, ?2, ?3, ?4, 'queued', 'trials', ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
      input.id, input.tenantId, input.evalSet, input.evalSetVersion, input.label, input.trials, input.maxConcurrency,
      input.maxSpendUsd, input.trialTimeoutSeconds ?? EVAL_DEFAULT_TRIAL_TIMEOUT_S, JSON.stringify(input.variants), Date.now());
  });
  if (input.recorded) {
    t.ctx.storage.sql.exec("INSERT INTO eval_replays (id, input) VALUES (?, ?)", input.id, JSON.stringify(input.recorded));
    return startEvalRun(t, input.id, {});
  }
  // The tick also fails a run whose route never got to start it.
  await armTick(t, QUEUED_TIMEOUT_MS + 1_000);
  return getEvalRun(t, input.id, { results: false })!;
}

/** Records the variants' swarms once they started; the run is `running` and the tick is armed. */
export async function startEvalRun(t: Agent, runId: string, swarmIds: Record<string, string>): Promise<EvalRunView> {
  ensureEvalSql(t);
  const row = readRun(t, runId);
  if (!row) throw apiError("eval_run_not_found", `Eval run '${runId}' not found`);
  const variants = (JSON.parse(row.variants_json) as StoredVariant[]).map((v) => ({ ...v, swarmId: swarmIds[v.name] ?? v.swarmId }));
  t.ctx.storage.sql.exec(`UPDATE eval_runs SET variants_json = ?2, status = CASE WHEN status = 'queued' THEN 'running' ELSE status END WHERE id = ?1`,
    runId, JSON.stringify(variants));
  // Cancelled while its swarms were starting: stop them now.
  if (row.cancelled_at !== null) await cancelEvalRun(t, runId);
  await armTick(t, 1_000);
  return getEvalRun(t, runId, { results: false })!;
}

/** A run that could not start (a swarm refused): cancels what started and records the error. */
export async function failEvalRun(t: Agent, runId: string, error: { code: string; message: string }, swarmIds: string[]): Promise<void> {
  ensureEvalSql(t);
  const row = readRun(t, runId);
  if (!row) return;
  for (const id of swarmIds) {
    await getAgentStub(t.env, swarmDoName(row.tenant_id, id)).cancelSwarm(row.tenant_id).catch(() => {});
  }
  failRun(t, runId, error);
}

function runSwarmIds(row: RunRow): string[] {
  const variants = JSON.parse(row.variants_json) as StoredVariant[];
  return [...variants.map((v) => v.swarmId), ...(parse<string[]>(row.judge_swarms_json) ?? [])].filter((x): x is string => Boolean(x));
}

export async function cancelEvalRun(t: Agent, runId: string): Promise<EvalRunView> {
  ensureEvalSql(t);
  const row = readRun(t, runId);
  if (!row) throw apiError("eval_run_not_found", `Eval run '${runId}' not found`);
  if (row.phase === "done") return getEvalRun(t, runId, { results: false })!;
  t.ctx.storage.sql.exec(`UPDATE eval_runs SET cancelled_at = COALESCE(cancelled_at, ?2) WHERE id = ?1`, runId, Date.now());
  activeReplays.get(t)?.get(runId)?.abort();
  for (const id of runSwarmIds(row)) {
    await getAgentStub(t.env, swarmDoName(row.tenant_id, id)).cancelSwarm(row.tenant_id).catch((err: unknown) => {
      logEvent("eval_cancel_swarm_failed", { runId, swarmId: id, error: err }, { level: "warn" });
    });
  }
  await armTick(t, 500);
  return getEvalRun(t, runId, { results: false })!;
}

function readRun(t: Agent, runId: string): RunRow | null {
  return t.ctx.storage.sql.exec<RunRow>(`SELECT * FROM eval_runs WHERE id = ?1`, runId).toArray()[0] ?? null;
}

const RESULT_COLUMNS = `run_id, variant, case_id, trial, status, score, graders_json, excerpt, metrics_json, run_ref_json, error_json`;

type StoredMetrics = Pick<ReplayTrial, "source" | "replay" | "estimates"> & CaseResult["metrics"];

/** MONEY: update provisional replay costs from billed generation receipts. A concurrent read can win the update. */
export async function readEvalRun(t: Agent, id: string, opts: Parameters<typeof getEvalRun>[2]) {
  const run = getEvalRun(t, id, opts);
  if (run && run.endedAt !== null && (run.evalSet === "@replay" || run.status === "failed" || run.summary.some(s => s.diverged !== undefined))) {
    const sql = t.ctx.storage.sql;
    const pending = sql.exec<Pick<ResultRow, "variant" | "case_id" | "trial" | "metrics_json">>(
      "SELECT variant, case_id, trial, metrics_json FROM eval_results WHERE run_id = ? AND json_extract(metrics_json, '$.costPending') = 1", id,
    ).toArray().map(r => ({ ...r, metrics: JSON.parse(r.metrics_json) as StoredMetrics }));
    if (pending.length) {
      const refs = pending.flatMap(p => Object.keys(p.metrics.estimates ?? {}));
      const costs = await getTenantStub(t.env, readRun(t, id)!.tenant_id).runGenerationCosts(refs).catch(() => null);
      let changed = false;
      if (costs) for (const { variant, case_id, trial, metrics_json, metrics } of pending) {
        const estimates = metrics.estimates!;
        const previous = metrics.costUsd;
        for (const ref of Object.keys(estimates)) {
          if (!Object.hasOwn(costs, ref)) continue;
          metrics.costUsd += costs[ref]! - estimates[ref]!;
          delete estimates[ref];
        }
        metrics.costPending = Object.keys(estimates).length > 0;
        const next = JSON.stringify(metrics);
        if (next !== metrics_json && sql.exec(
          "UPDATE eval_results SET metrics_json = ? WHERE run_id = ? AND variant = ? AND case_id = ? AND trial = ? AND metrics_json = ?",
          next, id, variant, case_id, trial, metrics_json,
        ).rowsWritten) {
          changed = true;
          sql.exec("UPDATE eval_runs SET agent_spend_usd = agent_spend_usd + ? WHERE id = ?", metrics.costUsd - previous, id);
        }
      }
      if (changed && run.summary.length) {
        const { summary, comparison } = aggregate(run.summary, run.summary[0].planned, readSlimResults(t, id));
        sql.exec("UPDATE eval_runs SET summary_json = ?, comparison_json = ? WHERE id = ?", summary, comparison, id);
      }
      if (costs) return getEvalRun(t, id, opts);
    }
  }
  return run;
}

function toCaseResult(r: Omit<ResultRow, "pending_json" | "answer_text">, opts: { excerpt: boolean } = { excerpt: true }): CaseResult {
  const { source, replay, estimates: _pending, ...metrics } = JSON.parse(r.metrics_json) as StoredMetrics;
  return {
    variant: r.variant,
    caseId: r.case_id,
    trial: r.trial,
    status: r.status,
    score: r.score,
    graders: JSON.parse(r.graders_json) as GraderResult[],
    outputExcerpt: opts.excerpt ? r.excerpt : null,
    metrics, ...(source && { source }), ...(replay && { replay }),
    runRef: parse(r.run_ref_json),
    ...(r.error_json ? { error: parse(r.error_json) } : {}),
  };
}

/** A page of a run's results in (variant, case, trial) order; the cursor is the offset of the next row. */
function readResultsPage(t: Agent, runId: string, limit: number, cursor?: string): { results: CaseResult[]; nextCursor: string | null } {
  const offset = cursor ? Number(cursor) : 0;
  if (!Number.isInteger(offset) || offset < 0) throw apiError("invalid_request", "Invalid results cursor");
  const rows = t.ctx.storage.sql.exec<ResultRow>(
    `SELECT ${RESULT_COLUMNS} FROM eval_results WHERE run_id = ?1 ORDER BY variant, case_id, trial LIMIT ?2 OFFSET ?3`,
    runId, limit + 1, offset).toArray();
  return {
    results: rows.slice(0, limit).map((r) => toCaseResult(r)),
    nextCursor: rows.length > limit ? String(offset + limit) : null,
  };
}

/** Every result of a run (or one variant) without output excerpts: what aggregation and comparison read. */
export function readSlimResults(t: Agent, runId: string, variant?: string): CaseResult[] {
  const slim = RESULT_COLUMNS.replace("excerpt", "NULL AS excerpt")
    .replace("metrics_json", "json_remove(metrics_json, '$.replay', '$.estimates') AS metrics_json");
  return t.ctx.storage.sql.exec<ResultRow>(
    `SELECT ${slim} FROM eval_results
      WHERE run_id = ?1 AND (?2 IS NULL OR variant = ?2) ORDER BY variant, case_id, trial`,
    runId, variant ?? null).toArray().map((r) => toCaseResult(r, { excerpt: false }));
}

function view(row: RunRow): EvalRunView {
  const variants = JSON.parse(row.variants_json) as StoredVariant[];
  return {
    id: row.id,
    ...(variants[0]?.replay && { replay: variants[0].replay }),
    evalSet: row.set_slug,
    evalSetVersion: row.set_version,
    lifecycle: row.status === "completed" ? "Tested" : "Draft",
    status: row.status,
    partial: row.status === "budget_exhausted" || row.status === "cancelled",
    label: row.label,
    trials: row.trials,
    maxConcurrency: row.max_concurrency,
    budget: { maxSpendUsd: row.max_spend_usd },
    spend: {
      agentUsd: round6(row.agent_spend_usd),
      judgeUsd: round6(row.judge_spend_usd),
      totalUsd: round6(row.agent_spend_usd + row.judge_spend_usd),
    },
    variants: variants.map((v) => ({ name: v.name, ...(v.agent ? { agent: v.agent } : {}), model: v.model, swarmId: v.swarmId })),
    summary: parse<VariantSummary[]>(row.summary_json) ?? [],
    comparison: parse<EvalComparison>(row.comparison_json),
    error: parse(row.error_json),
    createdAt: row.created_at,
    endedAt: row.ended_at,
    ...(row.cancelled_at !== null && row.phase !== "done" ? { cancelling: true } : {}),
  } as EvalRunView;
}

export function getEvalRun(
  t: Agent, runId: string, opts: { results: boolean; limit?: number; cursor?: string },
): EvalRunView | null {
  ensureEvalSql(t);
  const row = readRun(t, runId);
  if (!row) return null;
  const out = view(row);
  if (opts.results) {
    const page = readResultsPage(t, runId, opts.limit ?? EVAL_RESULTS_PAGE_DEFAULT, opts.cursor);
    out.results = page.results;
    out.resultsNextCursor = page.nextCursor;
  }
  return out;
}

/** Runs newest first, optionally of one set; the cursor is `<createdAt>:<id>` of the last row. */
export function listEvalRuns(t: Agent, opts: { evalSet?: string; limit: number; cursor?: string }): { runs: EvalRunView[]; nextCursor: string | null } {
  ensureEvalSql(t);
  let beforeAt = Number.MAX_SAFE_INTEGER;
  let beforeId = "￿";
  if (opts.cursor) {
    const i = opts.cursor.indexOf(":");
    const at = Number(opts.cursor.slice(0, i));
    if (i < 0 || !Number.isFinite(at)) throw apiError("invalid_request", "Invalid cursor");
    beforeAt = at;
    beforeId = opts.cursor.slice(i + 1);
  }
  const rows = t.ctx.storage.sql.exec<RunRow>(
    `SELECT * FROM eval_runs WHERE (?1 IS NULL OR set_slug = ?1) AND (created_at < ?2 OR (created_at = ?2 AND id < ?3))
      ORDER BY created_at DESC, id DESC LIMIT ?4`,
    opts.evalSet ?? null, beforeAt, beforeId, opts.limit + 1).toArray();
  const page = rows.slice(0, opts.limit);
  const last = page[page.length - 1];
  return {
    runs: page.map((r) => view(r)),
    nextCursor: rows.length > opts.limit && last ? `${last.created_at}:${last.id}` : null,
  };
}

/** One variant's results of a run (no excerpts), for comparisons between runs (POST /v2/evals/compare). */
export function getEvalRunVariantResults(t: Agent, runId: string, variant: string): CaseResult[] {
  ensureEvalSql(t);
  return readSlimResults(t, runId, variant);
}

// ---- The runner ----

async function armTick(t: Agent, delayMs: number): Promise<void> {
  const at = Date.now() + delayMs;
  t.alarmJobs.pushSync({ id: EVAL_TICK_JOB, fn: EVAL_TICK_JOB_FN, time: at, retry: "retry" });
  await t.alarmJobs.rearm().catch(() => {});
}

/** True when an error will not go away by retrying (a 4xx from our own API, such as a deleted swarm). */
function isPermanent(err: unknown): boolean {
  const api = extractApiError(err);
  return api !== null && api.status >= 400 && api.status < 500 && api.status !== 408 && api.status !== 429;
}

function failRun(t: Agent, runId: string, error: { code: string; message: string }): void {
  t.ctx.storage.sql.exec(
    `UPDATE eval_runs SET status = 'failed', phase = 'done', error_json = ?2, ended_at = ?3 WHERE id = ?1 AND phase != 'done'`,
    runId, JSON.stringify(error), Date.now());
  t.ctx.storage.sql.exec("DELETE FROM eval_replays WHERE id = ?", runId);
  t.ctx.storage.sql.exec(`UPDATE eval_results SET answer_text = NULL, judge_work = NULL WHERE run_id = ?1 AND answer_text IS NOT NULL`, runId);
}

export async function runEvalTickAlarm(t: Agent): Promise<AlarmJobOutcome> {
  ensureEvalSql(t);
  const now = Date.now();
  const expired = t.ctx.storage.sql.exec(
    `UPDATE eval_runs SET status = 'failed', phase = 'done', ended_at = ?1, error_json = ?2 WHERE status = 'queued' AND created_at < ?3`,
    now, JSON.stringify({ code: "eval_run_not_started", message: "The run's trials never started" }), now - QUEUED_TIMEOUT_MS);
  if (expired.rowsWritten) t.ctx.storage.sql.exec("DELETE FROM eval_replays WHERE id IN (SELECT id FROM eval_runs WHERE phase = 'done')");
  const active = t.ctx.storage.sql.exec<RunRow>(`SELECT * FROM eval_runs WHERE phase != 'done' AND status != 'queued'`).toArray();
  // Each run advances on its own: one run's error never holds up another's.
  for (const row of active) {
    try {
      await advanceRun(t, row);
      if (row.tick_failures > 0) t.ctx.storage.sql.exec(`UPDATE eval_runs SET tick_failures = 0 WHERE id = ?1`, row.id);
    } catch (err) {
      const failures = row.tick_failures + 1;
      const api = extractApiError(err);
      logEvent("eval_run_tick_failed", { runId: row.id, failures, error: err }, { level: "error" });
      if (isPermanent(err) || failures >= EVAL_MAX_TICK_FAILURES) {
        failRun(t, row.id, { code: api?.code ?? "eval_run_failed", message: (api?.message ?? String(err)).slice(0, 500) });
      } else {
        t.ctx.storage.sql.exec(`UPDATE eval_runs SET tick_failures = ?2 WHERE id = ?1`, row.id, failures);
      }
    }
  }
  const remaining = t.ctx.storage.sql.exec<{ running: number; queued: number }>(
    `SELECT SUM(CASE WHEN status != 'queued' THEN 1 ELSE 0 END) AS running, SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued
       FROM eval_runs WHERE phase != 'done'`).toArray()[0];
  if ((remaining?.running ?? 0) > 0) return { rescheduleAt: Date.now() + EVAL_TICK_INTERVAL_MS };
  if ((remaining?.queued ?? 0) > 0) return { rescheduleAt: Date.now() + QUEUED_TIMEOUT_MS / 4 };
  return undefined;
}

function swarmStub(t: Agent, tenantId: string, swarmId: string) {
  return getAgentStub(t.env, swarmDoName(tenantId, swarmId));
}

async function swarmSummary(t: Agent, tenantId: string, swarmId: string): Promise<SwarmSummary> {
  const { items: _items, nextCursor: _n, ...summary } = await swarmStub(t, tenantId, swarmId).getSwarm({ tenantId, includeItems: false });
  return summary;
}

async function swarmItems(t: Agent, tenantId: string, swarmId: string): Promise<SwarmItemRecord[]> {
  const out: SwarmItemRecord[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await swarmStub(t, tenantId, swarmId).getSwarm({ tenantId, includeItems: true, limit: SWARM_PAGE, ...(cursor ? { cursor } : {}) });
    out.push(...page.items);
    if (!page.nextCursor) return out;
    cursor = page.nextCursor;
  }
}

// Recorded trials share the eval lifecycle, without creating live workers. Keep polling other runs
// during inference. A lost in-flight trial is never automatically resubmitted for another charge.
const activeReplays = new WeakMap<Agent, Map<string, AbortController>>();

// Match stateless-run's spentUsd precision when a trial lands exactly on the limit.
function remainingUsd(budget: number, spent: number) {
  return spent ? Number((budget - spent).toFixed(8)) : budget;
}

// V2-L53. A standalone replay holds a prepared fixture. A set keeps only a cursor and the
// variant overrides. Load one recording at a time, checking that the source is still live.
function advanceReplay(t: Agent, id: string, variants: StoredVariant[]) {
  const row = readRun(t, id);
  if (!row || row.phase === "done") return;
  const sql = t.ctx.storage.sql;
  const active = activeReplays.get(t) ?? new Map<string, AbortController>();
  if (active.has(id)) return;
  const claim = sql.exec<{ input: string }>("UPDATE eval_replays SET claimed = 1 WHERE id = ? AND claimed = 0 RETURNING input", id).toArray()[0];
  if (!claim) {
    failRun(t, id, { code: "replay_interrupted", message: "Replay interrupted during inference" });
    return;
  }

  const set = row.phase === "replay" ? getEvalSet(t, row.set_slug, row.set_version, { includeDeleted: true }) : null;
  if (!set && row.phase === "replay") throw apiError("eval_set_not_found", "Replay set version is gone");
  const plan: ReplayPlan | null = set ? JSON.parse(claim.input) : null;
  const cases = set?.cases.filter(c => c.source) ?? [];
  const remaining = remainingUsd(row.max_spend_usd, row.agent_spend_usd);
  let trial: number;
  let limit = remaining;
  let input: Parameters<typeof runRecordedTrial>[2];
  let c: EvalCase | undefined;
  let variant = 0;
  if (plan) {
    // Case first so each variant gets the same cut before moving on to the next case.
    for (;;) {
      variant = plan.next % variants.length;
      const index = Math.floor(plan.next / variants.length);
      c = cases[Math.floor(index / row.trials)];
      if (!c) {
        sql.exec("DELETE FROM eval_replays WHERE id = ?", id);
        sql.exec("UPDATE eval_runs SET phase = 'judging' WHERE id = ?", id);
        return startJudges(t, row);
      }
      trial = index % row.trials + 1;
      plan.next++;
      limit = Math.min(remaining, plan.remaining[variant], plan.trialSpendLimitUsd ?? Infinity);
      if (row.cancelled_at === null && limit > 0) break;
      saveTrial(t, id, { ...emptyTrial(variants[variant].name, c.id, trial), source: c.source });
    }
    input = { source: c.source!, overrides: plan.overrides[variant] };
  } else {
    trial = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM eval_results WHERE run_id = ?", id).one().n + 1;
    if (row.cancelled_at !== null || trial > row.trials || remaining <= 0 || row.budget_hit) {
      sql.exec("DELETE FROM eval_replays WHERE id = ?", id);
      finalizeRun(t, id);
      return;
    }
    input = JSON.parse(claim.input);
  }

  activeReplays.set(t, active);
  const controller = new AbortController();
  active.set(id, controller);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(row.trial_timeout_s * 1000)]);
  t.ctx.waitUntil(runRecordedTrial(t.env, row.tenant_id, input, trial, limit, signal).then(result => {
    t.ctx.storage.transactionSync(() => {
      const cost = result.metrics.costUsd;
      if (plan && c && set) {
        result.variant = variants[variant].name;
        result.caseId = c.id;
        result.source = c.source;
        plan.remaining[variant] = remainingUsd(plan.remaining[variant], cost);
        saveTrial(t, id, result, set, c, { text: result.answer ?? "", output: null, calls: result.calls });
        sql.exec("UPDATE eval_replays SET claimed = 0, input = ? WHERE id = ?", JSON.stringify(plan), id);
      } else {
        saveTrial(t, id, result);
        sql.exec("UPDATE eval_replays SET claimed = 0 WHERE id = ?", id);
      }
      const exhausted = cost >= remaining || (plan ? plan.remaining[variant] <= 0 : result.error?.code === "spend_limit_exceeded");
      sql.exec("UPDATE eval_runs SET agent_spend_usd = agent_spend_usd + ?, budget_hit = MAX(budget_hit, ?) WHERE id = ?",
        cost, Number(exhausted), id);
    });
  }).finally(() => {
    active.delete(id);
    return armTick(t, 1);
  }));
}

async function advanceRun(t: Agent, row: RunRow): Promise<void> {
  const variants = JSON.parse(row.variants_json) as StoredVariant[];
  if (row.set_slug === "@replay" || row.phase === "replay") return advanceReplay(t, row.id, variants);
  if (row.phase === "trials") {
    const summaries: SwarmSummary[] = [];
    for (const v of variants) if (v.swarmId) summaries.push(await swarmSummary(t, row.tenant_id, v.swarmId));
    const agentSpend = summaries.reduce((s, x) => s + (x.costUsd || 0), 0);
    t.ctx.storage.sql.exec(`UPDATE eval_runs SET agent_spend_usd = ?2 WHERE id = ?1`, row.id, agentSpend);
    row.agent_spend_usd = agentSpend;
    if (!summaries.every((s) => isTerminalSwarmStatus(s.status))) return;
    const budgetHit = summaries.some((s) => s.budgetExceeded || s.progress.skipped > 0) || agentSpend >= row.max_spend_usd;
    if (budgetHit) t.ctx.storage.sql.exec(`UPDATE eval_runs SET budget_hit = 1 WHERE id = ?1`, row.id);
    await gradeTrials(t, row, variants);
    const sql = t.ctx.storage.sql;
    const pending = sql.exec<{ input: string }>("SELECT input FROM eval_replays WHERE id = ?", row.id).toArray()[0];
    if (pending) {
      const plan = JSON.parse(pending.input) as ReplayPlan;
      summaries.forEach((s, i) => { plan.remaining[i] = s.budgetExceeded ? 0 : remainingUsd(plan.remaining[i], s.costUsd); });
      sql.exec("UPDATE eval_replays SET input = ? WHERE id = ?", JSON.stringify(plan), row.id);
      sql.exec("UPDATE eval_runs SET phase = 'replay' WHERE id = ?", row.id);
      return advanceReplay(t, row.id, variants);
    }
    sql.exec("UPDATE eval_runs SET phase = 'judging' WHERE id = ?", row.id);
    return startJudges(t, row);
  }
  if (row.phase === "judging") {
    // Resumes a start that stopped part way (idempotent per chunk), then waits for every judge swarm to settle.
    await startJudges(t, row);
    const fresh = readRun(t, row.id)!;
    if (fresh.phase !== "judging") return;
    const ids = parse<string[]>(fresh.judge_swarms_json) ?? [];
    if (fresh.cancelled_at === null && fresh.judge_chunks !== null && ids.length < fresh.judge_chunks) return;
    const summaries: SwarmSummary[] = [];
    for (const id of ids) summaries.push(await swarmSummary(t, row.tenant_id, id));
    t.ctx.storage.sql.exec(`UPDATE eval_runs SET judge_spend_usd = ?2 WHERE id = ?1`, row.id, summaries.reduce((s, x) => s + (x.costUsd || 0), 0));
    if (!summaries.every((s) => isTerminalSwarmStatus(s.status))) return;
    if (summaries.some((s) => s.budgetExceeded || s.progress.skipped > 0)) t.ctx.storage.sql.exec(`UPDATE eval_runs SET budget_hit = 1 WHERE id = ?1`, row.id);
    const items: SwarmItemRecord[] = [];
    for (const id of ids) items.push(...await swarmItems(t, row.tenant_id, id));
    applyJudgements(t, row, items);
    finalizeRun(t, row.id);
  }
}

function metricsOf(item: SwarmItemRecord): CaseResult["metrics"] {
  const u = item.usage;
  return {
    durationMs: item.startedAt !== null && item.endedAt !== null ? Math.max(0, item.endedAt - item.startedAt) : null,
    costUsd: item.costUsd || 0,
    inputTokens: u?.inputTokens ?? 0,
    outputTokens: u?.outputTokens ?? 0,
    cacheReadTokens: u?.cacheReadTokens ?? 0,
  };
}

/** Grade the full continuation before clipping the excerpt. Keep judge inputs only while pending. */
function saveTrial(t: Agent, id: string, result: ReplayTrial, set?: EvalSet, c?: EvalCase, answer?: TrialAnswer) {
  const { variant, caseId, trial, metrics, source, replay, estimates, runRef, error, graders } = result;
  const pending: string[] = [];
  if (result.status === "completed" && set && c && answer) {
    for (const g of effectiveGraders(set.defaults, c)) {
      if (g.type === "llm") pending.push(g.id!);
      else if (source && g.type === "code") graders.push(graderError(g, "Recorded replay has no sandbox for code graders"));
      else graders.push(gradeDeterministic(g, answer, c.expected));
    }
    if (pending.length) result.status = "grader_error";
    else Object.assign(result, combineCase(graders));
  }
  t.ctx.storage.sql.exec(
    `INSERT OR IGNORE INTO eval_results (run_id, variant, case_id, trial, status, score, graders_json, excerpt, metrics_json,
       run_ref_json, error_json, pending_json, answer_text, judge_work) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, variant, caseId, trial, result.status, result.score, JSON.stringify(graders), result.outputExcerpt,
    JSON.stringify({ ...metrics, source, replay, estimates }), runRef ? JSON.stringify(runRef) : null, error ? JSON.stringify(error) : null,
    pending.length ? JSON.stringify(pending) : null, pending.length ? answer!.text.slice(0, EVAL_JUDGE_MAX_ANSWER_CHARS) : null,
    pending.length && result.calls ? replayWorkLog(result.calls) : null);
}

/**
 * Grades every trial of a run whose trial swarms all settled, once: a trial already stored is skipped, so a tick that
 * stopped part way continues where it was. LLM graders are stored as pending with bounded judge inputs.
 */
async function gradeTrials(t: Agent, row: RunRow, variants: StoredVariant[]): Promise<void> {
  const set = getEvalSet(t, row.set_slug, row.set_version, { includeDeleted: true });
  if (!set) throw apiError("eval_set_not_found", `Eval set '${row.set_slug}' version ${row.set_version} is gone`);
  const cases = new Map<string, EvalCase>(set.cases.map((c) => [c.id, c]));
  const sql = t.ctx.storage.sql;

  for (const v of variants) {
    if (!v.swarmId) continue;
    const items = await swarmItems(t, row.tenant_id, v.swarmId);
    const stored = new Set(sql.exec<{ case_id: string; trial: number }>(
      `SELECT case_id, trial FROM eval_results WHERE run_id = ?1 AND variant = ?2`, row.id, v.name).toArray().map((r) => `${r.case_id}\0${r.trial}`));
    for (const item of items) {
      const caseId = String(item.metadata?.caseId ?? "");
      const trial = Number(item.metadata?.trial ?? 0);
      const c = cases.get(caseId);
      if (!c || stored.has(`${caseId}\0${trial}`)) continue;
      const specs = effectiveGraders(set.defaults, c);
      const hasCode = specs.some((g) => g.type === "code");
      const result = emptyTrial(v.name, caseId, trial);
      result.metrics = metricsOf(item);
      result.runRef = item.runId || item.agentId ? { agentId: item.agentId, agentKey: item.agentKey, runId: item.runId } : null;
      result.outputExcerpt = item.text !== null ? item.text.slice(0, EVAL_OUTPUT_EXCERPT_CHARS) : null;
      if (item.status !== "completed") {
        const skipped = item.status === "skipped" || item.status === "cancelled" || item.status === "pending";
        result.status = skipped ? "skipped" : "run_error";
        result.error = item.error ?? { code: `trial_${item.status}`, message: `The trial ${item.status}` };
        saveTrial(t, row.id, result);
      } else {
        let verification: RunRecord["verification"] | null = null;
        if (hasCode && item.agentId && item.runId) {
          try {
            verification = (await getAgentStub(t.env, item.agentId).getRun(item.runId)).verification ?? null;
          } catch (err) {
            logEvent("eval_verification_read_failed", { runId: row.id, error: err }, { level: "warn" });
          }
        }
        result.status = "completed";
        saveTrial(t, row.id, result, set, c, { text: item.text ?? "", output: item.output ?? null, verification });
      }
      if (hasCode && item.agentId && item.agentKey) await cleanupEphemeralAgent(t.env, row.tenant_id, item.agentId, item.agentKey);
    }
  }
}

/** The pending judges' trials and grader ids, without their answers. */
function pendingKeys(t: Agent, runId: string): Array<Omit<PendingJudgeRow, "answer">> {
  return t.ctx.storage.sql.exec<{ variant: string; case_id: string; trial: number; pending_json: string }>(
    `SELECT variant, case_id, trial, pending_json FROM eval_results WHERE run_id = ?1 AND pending_json IS NOT NULL`, runId,
  ).toArray().map((r) => ({ variant: r.variant, caseId: r.case_id, trial: r.trial, graderIds: JSON.parse(r.pending_json) as string[] }));
}

/** The pending rows (with answers) of just the trials one judge chunk covers. */
function pendingRowsFor(t: Agent, runId: string, trials: Array<{ variant: string; caseId: string; trial: number }>): PendingJudgeRow[] {
  const seen = new Set<string>();
  const out: PendingJudgeRow[] = [];
  for (const k of trials) {
    const id = JSON.stringify([k.variant, k.caseId, k.trial]);
    if (seen.has(id)) continue;
    seen.add(id);
    const r = t.ctx.storage.sql.exec<{ pending_json: string | null; answer_text: string | null; judge_work: string | null }>(
      `SELECT pending_json, answer_text, judge_work FROM eval_results WHERE run_id = ?1 AND variant = ?2 AND case_id = ?3 AND trial = ?4`,
      runId, k.variant, k.caseId, k.trial).toArray()[0];
    if (r?.pending_json) out.push({ ...k, graderIds: JSON.parse(r.pending_json) as string[], answer: r.answer_text ?? "", work: r.judge_work ?? undefined });
  }
  return out;
}

/**
 * Starts the run's judge swarms, one per chunk of the pending judges, each idempotent by key (a retry finds the same
 * swarm). With nothing to judge, no budget left or a cancel, the pending judges become grader errors and the run ends.
 */
async function startJudges(t: Agent, row: RunRow): Promise<void> {
  const fresh = readRun(t, row.id)!;
  if (fresh.phase !== "judging") return;
  const existing = parse<string[]>(fresh.judge_swarms_json) ?? [];
  // Judges already started: the tick polls them, keeping their verdicts and spend (also after a cancel).
  if (existing.length > 0 && fresh.cancelled_at !== null) return;
  if (fresh.judge_chunks !== null && existing.length >= fresh.judge_chunks) return;
  const set = getEvalSet(t, row.set_slug, row.set_version, { includeDeleted: true });
  if (!set) throw apiError("eval_set_not_found", `Eval set '${row.set_slug}' version ${row.set_version} is gone`);
  const plan = planJudges(set, pendingKeys(t, row.id));
  const budget = fresh.max_spend_usd - fresh.agent_spend_usd;
  if (existing.length === 0 && (plan.length === 0 || fresh.cancelled_at !== null || budget <= 0)) {
    const reason = fresh.cancelled_at !== null ? "The run was cancelled before the judge ran" : "The run's budget was spent before the judge ran";
    if (plan.length > 0 && fresh.cancelled_at === null) t.ctx.storage.sql.exec(`UPDATE eval_runs SET budget_hit = 1 WHERE id = ?1`, row.id);
    applyJudgements(t, row, [], reason);
    finalizeRun(t, row.id);
    return;
  }
  const chunks = chunkJudgeItems(plan);
  t.ctx.storage.sql.exec(`UPDATE eval_runs SET judge_chunks = ?2 WHERE id = ?1`, row.id, chunks.length);
  const tenant = getTenantStub(t.env, row.tenant_id);
  const perChunk = budget / chunks.length;
  const concurrency = Math.max(1, Math.floor(fresh.max_concurrency / chunks.length));
  const ids = [...existing];
  for (let i = existing.length; i < chunks.length; i++) {
    if (readRun(t, row.id)?.cancelled_at != null) break;
    // Only this chunk's answers are read: at most `EVAL_JUDGE_CHUNK_ITEMS` prompts are in memory at once.
    const keys = new Set(chunks[i]!.map(judgeKey));
    const items = buildJudgeItems(set, pendingRowsFor(t, row.id, chunks[i]!)).filter((it) => keys.has(judgeKey(it.metadata)));
    const idempotencyKey = `eval:${row.id}:judges:${i}`;
    const input: SwarmCreateInput = {
      items,
      concurrency,
      spendLimitUsd: perChunk,
      itemSpendLimitUsd: perChunk,
      timeoutSeconds: fresh.trial_timeout_s,
      idempotencyKey,
      metadata: { evalRunId: row.id, role: "judge", chunk: i },
    };
    // Validated before the index row is written, so a refusal never leaves a phantom swarm behind.
    validateSwarmCreateInput(t.env, input);
    const { entry } = await tenant.registerSwarm({ id: `swm_${(await sha256Hex(idempotencyKey)).slice(0, 16)}`, idempotencyKey, totalItems: items.length });
    await swarmStub(t, row.tenant_id, entry.id).startSwarm({ swarmId: entry.id, tenantId: row.tenant_id, input });
    ids.push(entry.id);
    t.ctx.storage.sql.exec(`UPDATE eval_runs SET judge_swarms_json = ?2 WHERE id = ?1`, row.id, JSON.stringify(ids));
  }
}

/** Fills each pending LLM grader from the judge items whose metadata names its trial and grader. */
function applyJudgements(t: Agent, row: RunRow, judgeItems: SwarmItemRecord[], missing = "The judge did not run"): void {
  const byKey = new Map<string, SwarmItemRecord>();
  for (const item of judgeItems) {
    const meta = judgeMetadataOf(item.metadata);
    if (meta) byKey.set(judgeKey(meta), item);
  }
  const set = getEvalSet(t, row.set_slug, row.set_version, { includeDeleted: true });
  const cases = new Map<string, EvalCase>((set?.cases ?? []).map((c) => [c.id, c]));
  const sql = t.ctx.storage.sql;
  for (const p of pendingKeys(t, row.id)) {
    const c = cases.get(p.caseId);
    const specs = c && set ? effectiveGraders(set.defaults, c) : [];
    const r = sql.exec<{ graders_json: string }>(
      `SELECT graders_json FROM eval_results WHERE run_id = ?1 AND variant = ?2 AND case_id = ?3 AND trial = ?4`,
      row.id, p.variant, p.caseId, p.trial).toArray()[0];
    const graded = r ? (JSON.parse(r.graders_json) as GraderResult[]) : [];
    for (const graderId of p.graderIds) {
      const g = specs.find((s) => s.id === graderId) as (LlmGrader & { id: string }) | undefined;
      if (!g) continue;
      const item = byKey.get(judgeKey({ variant: p.variant, caseId: p.caseId, trial: p.trial, graderId }));
      if (!item) graded.push(graderError(g, missing));
      else if (item.status !== "completed") graded.push(graderError(g, `Judge ${item.status}: ${item.error?.message ?? "no verdict"}`.slice(0, 500), item.costUsd || 0));
      else graded.push(judgeResult(g, item.text ?? "", item.costUsd || 0));
    }
    const order = new Map(specs.map((s, i) => [s.id!, i]));
    graded.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    const combined = combineCase(graded);
    sql.exec(`UPDATE eval_results SET status = ?5, score = ?6, graders_json = ?7, pending_json = NULL, answer_text = NULL, judge_work = NULL
                WHERE run_id = ?1 AND variant = ?2 AND case_id = ?3 AND trial = ?4`,
      row.id, p.variant, p.caseId, p.trial, combined.status, combined.score, JSON.stringify(graded));
  }
}

function aggregate(variants: Pick<StoredVariant, "name" | "model">[], planned: number, results: CaseResult[]) {
  const summary = variants.map(v => summarizeVariant(v.name, v.model, planned, results.filter(r => r.variant === v.name)));
  const comparison = compareVariants(summary, results);
  return { summary: JSON.stringify(summary), comparison: comparison ? JSON.stringify(comparison) : null };
}

function finalizeRun(t: Agent, runId: string): void {
  const row = readRun(t, runId);
  if (!row || row.phase === "done") return;
  const variants = JSON.parse(row.variants_json) as StoredVariant[];
  const results = readSlimResults(t, runId);
  const set = getEvalSet(t, row.set_slug, row.set_version, { includeDeleted: true });
  const planned = (set?.cases.length ?? 0) * row.trials;
  const { summary, comparison } = aggregate(row.set_slug === "@replay" ? [] : variants, planned, results);
  const anyErrors = results.some((r) => r.status === "grader_error" || r.status === "run_error");
  const status: EvalRunStatus = row.cancelled_at !== null
    ? "cancelled"
    : row.budget_hit
      ? "budget_exhausted"
      : anyErrors
        ? "completed_with_errors"
        : "completed";
  t.ctx.storage.sql.exec(
    `UPDATE eval_runs SET status = ?2, phase = 'done', summary_json = ?3, comparison_json = ?4, ended_at = ?5 WHERE id = ?1`,
    runId, status, summary, comparison, Date.now());
  logEvent("eval_run_finished", { runId, status, variants: variants.length, trials: results.length });
  pruneRuns(t);
}

/** Keeps the newest `EVAL_MAX_RETAINED_RUNS` finished runs; older ones go with their results. */
function pruneRuns(t: Agent): void {
  const sql = t.ctx.storage.sql;
  const old = sql.exec<{ id: string; set_slug: string }>(
    `SELECT id, set_slug FROM eval_runs WHERE phase = 'done' ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?1`,
    EVAL_MAX_RETAINED_RUNS).toArray();
  for (const r of old) {
    sql.exec(`DELETE FROM eval_results WHERE run_id = ?1`, r.id);
    sql.exec(`DELETE FROM eval_runs WHERE id = ?1`, r.id);
  }
  // Versions only those runs used: deleted sets lose them all, live sets keep their newest.
  for (const slug of new Set(old.map((r) => r.set_slug))) {
    const head = sql.exec<{ version: number; deleted_at: number | null }>(`SELECT version, deleted_at FROM eval_sets WHERE slug = ?1`, slug).toArray()[0];
    if (!head) continue;
    if (head.deleted_at !== null) pruneSetVersions(t, slug, Number.MAX_SAFE_INTEGER, 0);
    else pruneSetVersions(t, slug, head.version);
  }
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
