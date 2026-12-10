/**
 * The tenant's eval store and runner, hosted on an unconfigured `AgentDO` instance named `evals:<tenantId>` (the same
 * pattern as swarms, `swarm:<tenantId>:<id>`, and the dream runner): eval sets with every version kept, eval runs, and
 * per-trial results, in that object's SQLite. Evals never touch TenantDO's admission path (design §5.1).
 *
 * A run's trials execute as one swarm per variant (started by the route, evals/routes.ts, through swarm/service.ts so
 * funding, abuse admission and validation are the swarm core's). While any run is active, an `AlarmJobs` job
 * (`camelrun_eval_tick`) drives each run through its phases:
 *   trials   → every variant's swarm settles; each trial is graded (deterministic graders here; `code` graders from the
 *              run's verify step on a kept worker, deleted afterwards); LLM judges are collected;
 *   judging  → one judge swarm (inline workers on each judge's model) grades them, within what is left of the budget;
 *   finalize → status, per-variant summary and comparison are written once.
 * Every step is idempotent on the stored state, so an eviction or deploy resumes where it stopped.
 */
import type { Agent } from "../agent/context.ts";
import { getAgentStub } from "../agent/shared.ts";
import { sha256Hex } from "../crypto.ts";
import type { AlarmJobOutcome } from "../lib/alarm-jobs.ts";
import { apiError } from "../lib/error-codes.ts";
import { logEvent } from "../lib/reliable.ts";
import { cleanupEphemeralAgent } from "../swarm/child-runner.ts";
import { isTerminalSwarmStatus, swarmDoName, type SwarmItemRecord, type SwarmSummary } from "../swarm/types.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import type { RunRecord } from "../types.ts";
import { compareVariants, summarizeVariant } from "./aggregate.ts";
import {
  combineCase, effectiveGraders, gradeDeterministic, graderError, JUDGE_INSTRUCTIONS, judgePrompt, judgeResult,
} from "./graders.ts";
import {
  EVAL_OUTPUT_EXCERPT_CHARS,
  type CaseResult,
  type EvalCase,
  type EvalComparison,
  type EvalRunStatus,
  type EvalRunView,
  type EvalSet,
  type EvalSetInput,
  type EvalSetSummary,
  type GraderResult,
  type GraderSpec,
  type LlmGrader,
  type VariantSummary,
} from "./types.ts";

export const EVAL_TICK_JOB = "camelrun:eval_tick";
export const EVAL_TICK_JOB_FN = "camelrun_eval_tick";
/** Between polls of a run's swarms: trials take seconds to minutes, and each poll is one DO call per swarm. */
const EVAL_TICK_INTERVAL_MS = 5_000;
const SWARM_PAGE = 500;

export function evalsDoName(tenantId: string): string {
  return `evals:${tenantId}`;
}

/** A variant as the runner keeps it: the resolved worker config its swarm runs. */
export interface StoredVariant {
  name: string;
  agent?: string;
  model: string | null;
  swarmId: string | null;
  /** Share of the budget for its trials (USD). */
  budgetUsd: number;
}

export interface RegisterRunInput {
  id: string;
  tenantId: string;
  evalSet: string;
  evalSetVersion: number;
  trials: number;
  maxConcurrency: number;
  maxSpendUsd: number;
  label: string | null;
  variants: StoredVariant[];
}

type Phase = "trials" | "judging" | "done";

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
  variants_json: string;
  judge_swarm_id: string | null;
  agent_spend_usd: number;
  judge_spend_usd: number;
  budget_hit: number;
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
};

type SetVersionRow = {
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
      variants_json TEXT NOT NULL,
      judge_swarm_id TEXT,
      agent_spend_usd REAL NOT NULL DEFAULT 0,
      judge_spend_usd REAL NOT NULL DEFAULT 0,
      budget_hit INTEGER NOT NULL DEFAULT 0,
      summary_json TEXT,
      comparison_json TEXT,
      error_json TEXT,
      cancelled_at INTEGER,
      created_at INTEGER NOT NULL,
      ended_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS eval_runs_by_set ON eval_runs (set_slug, created_at);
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
      PRIMARY KEY (run_id, variant, case_id, trial)
    );
  `);
}

const parse = <T>(json: string | null): T | null => (json ? (JSON.parse(json) as T) : null);

// ---- Eval sets ----

function setFromVersion(row: SetVersionRow, head: { created_at: number; updated_at: number }): EvalSet {
  const body = JSON.parse(row.body_json) as EvalSetInput;
  return {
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

/** Upserts a set (already validated by the route). Same content keeps the version; changed content bumps it. */
export async function putEvalSet(t: Agent, slug: string, input: EvalSetInput): Promise<{ set: EvalSet; created: boolean }> {
  ensureEvalSql(t);
  const body = JSON.stringify(input);
  const hash = (await sha256Hex(body)).slice(0, 32);
  const sql = t.ctx.storage.sql;
  const now = Date.now();
  const created = t.ctx.storage.transactionSync(() => {
    const head = sql.exec<{ version: number; content_hash: string; deleted_at: number | null }>(
      `SELECT version, content_hash, deleted_at FROM eval_sets WHERE slug = ?1`, slug).toArray()[0];
    if (head && head.deleted_at === null && head.content_hash === hash) return false;
    const lastVersion = sql.exec<{ v: number | null }>(`SELECT MAX(version) AS v FROM eval_set_versions WHERE slug = ?1`, slug)
      .toArray()[0]?.v ?? 0;
    const version = lastVersion + 1;
    sql.exec(`INSERT INTO eval_set_versions (slug, version, content_hash, body_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`,
      slug, version, hash, body, now);
    if (head) {
      sql.exec(
        `UPDATE eval_sets SET version = ?2, content_hash = ?3, updated_at = ?4, deleted_at = NULL,
           created_at = CASE WHEN deleted_at IS NULL THEN created_at ELSE ?4 END WHERE slug = ?1`,
        slug, version, hash, now);
      return head.deleted_at !== null;
    }
    sql.exec(`INSERT INTO eval_sets (slug, version, content_hash, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)`,
      slug, version, hash, now);
    return true;
  });
  const set = getEvalSet(t, slug);
  if (!set) throw new Error("Eval set vanished after write");
  return { set, created };
}

/** The set at `version` (default: its current one). Old versions stay readable after edits and deletes. */
export function getEvalSet(t: Agent, slug: string, version?: number, opts: { includeDeleted?: boolean } = {}): EvalSet | null {
  ensureEvalSql(t);
  const sql = t.ctx.storage.sql;
  const head = sql.exec<{ version: number; created_at: number; updated_at: number; deleted_at: number | null }>(
    `SELECT version, created_at, updated_at, deleted_at FROM eval_sets WHERE slug = ?1`, slug).toArray()[0];
  if (!head || (head.deleted_at !== null && !opts.includeDeleted && version === undefined)) return null;
  const row = sql.exec<SetVersionRow>(`SELECT * FROM eval_set_versions WHERE slug = ?1 AND version = ?2`, slug, version ?? head.version)
    .toArray()[0];
  return row ? setFromVersion(row, head) : null;
}

export function listEvalSets(t: Agent): EvalSetSummary[] {
  ensureEvalSql(t);
  const rows = t.ctx.storage.sql.exec<{ slug: string; version: number; created_at: number; updated_at: number; body_json: string }>(
    `SELECT s.slug, s.version, s.created_at, s.updated_at, v.body_json FROM eval_sets s
       JOIN eval_set_versions v ON v.slug = s.slug AND v.version = s.version
      WHERE s.deleted_at IS NULL ORDER BY s.slug`).toArray();
  return rows.map((r) => {
    const body = JSON.parse(r.body_json) as EvalSetInput;
    return {
      slug: r.slug, name: body.name ?? null, description: body.description ?? null, version: r.version,
      caseCount: body.cases.length, createdAt: r.created_at, updatedAt: r.updated_at,
    };
  });
}

export function deleteEvalSet(t: Agent, slug: string): boolean {
  ensureEvalSql(t);
  return t.ctx.storage.sql.exec(`UPDATE eval_sets SET deleted_at = ?2 WHERE slug = ?1 AND deleted_at IS NULL`, slug, Date.now())
    .rowsWritten > 0;
}

// ---- Eval runs ----

export async function registerEvalRun(t: Agent, input: RegisterRunInput): Promise<EvalRunView> {
  ensureEvalSql(t);
  const set = getEvalSet(t, input.evalSet, input.evalSetVersion, { includeDeleted: true });
  if (!set) throw apiError("eval_set_not_found", `Eval set '${input.evalSet}' version ${input.evalSetVersion} not found`);
  t.ctx.storage.sql.exec(
    `INSERT INTO eval_runs (id, tenant_id, set_slug, set_version, status, phase, label, trials, max_concurrency, max_spend_usd,
       variants_json, created_at) VALUES (?1, ?2, ?3, ?4, 'queued', 'trials', ?5, ?6, ?7, ?8, ?9, ?10)`,
    input.id, input.tenantId, input.evalSet, input.evalSetVersion, input.label, input.trials, input.maxConcurrency,
    input.maxSpendUsd, JSON.stringify(input.variants), Date.now());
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
  t.ctx.storage.sql.exec(`UPDATE eval_runs SET status = 'failed', phase = 'done', error_json = ?2, ended_at = ?3 WHERE id = ?1`,
    runId, JSON.stringify(error), Date.now());
}

export async function cancelEvalRun(t: Agent, runId: string): Promise<EvalRunView> {
  ensureEvalSql(t);
  const row = readRun(t, runId);
  if (!row) throw apiError("eval_run_not_found", `Eval run '${runId}' not found`);
  if (row.phase === "done") return getEvalRun(t, runId, { results: false })!;
  t.ctx.storage.sql.exec(`UPDATE eval_runs SET cancelled_at = COALESCE(cancelled_at, ?2) WHERE id = ?1`, runId, Date.now());
  const variants = JSON.parse(row.variants_json) as StoredVariant[];
  const ids = [...variants.map((v) => v.swarmId), row.judge_swarm_id].filter((x): x is string => Boolean(x));
  for (const id of ids) {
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

function readResults(t: Agent, runId: string): ResultRow[] {
  return t.ctx.storage.sql.exec<ResultRow>(
    `SELECT * FROM eval_results WHERE run_id = ?1 ORDER BY variant, case_id, trial`, runId).toArray();
}

function toCaseResult(r: ResultRow): CaseResult {
  return {
    variant: r.variant,
    caseId: r.case_id,
    trial: r.trial,
    status: r.status,
    score: r.score,
    graders: JSON.parse(r.graders_json) as GraderResult[],
    outputExcerpt: r.excerpt,
    metrics: JSON.parse(r.metrics_json) as CaseResult["metrics"],
    runRef: parse(r.run_ref_json),
    ...(r.error_json ? { error: parse(r.error_json) } : {}),
  };
}

function view(t: Agent, row: RunRow, opts: { results: boolean }): EvalRunView {
  const variants = JSON.parse(row.variants_json) as StoredVariant[];
  const status: EvalRunStatus = row.phase !== "done" && row.cancelled_at !== null ? "cancelled" : row.status;
  const results = opts.results ? readResults(t, row.id).map(toCaseResult) : undefined;
  return {
    id: row.id,
    evalSet: row.set_slug,
    evalSetVersion: row.set_version,
    status,
    partial: status === "budget_exhausted" || status === "cancelled" || (status === "failed" && row.phase !== "done"),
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
    ...(results ? { results } : {}),
    error: parse(row.error_json),
    createdAt: row.created_at,
    endedAt: row.ended_at,
  };
}

export function getEvalRun(t: Agent, runId: string, opts: { results: boolean }): EvalRunView | null {
  ensureEvalSql(t);
  const row = readRun(t, runId);
  return row ? view(t, row, opts) : null;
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
    runs: page.map((r) => view(t, r, { results: false })),
    nextCursor: rows.length > opts.limit && last ? `${last.created_at}:${last.id}` : null,
  };
}

/** Results of one run, for comparisons between runs (POST /v2/evals/compare). */
export function getEvalRunResults(t: Agent, runId: string): CaseResult[] {
  ensureEvalSql(t);
  return readResults(t, runId).map(toCaseResult);
}

// ---- The runner ----

async function armTick(t: Agent, delayMs: number): Promise<void> {
  t.alarmJobs.pushSync({ id: EVAL_TICK_JOB, fn: EVAL_TICK_JOB_FN, time: Date.now() + delayMs, retry: "retry" });
  await t.alarmJobs.rearm().catch(() => {});
}

export async function runEvalTickAlarm(t: Agent): Promise<AlarmJobOutcome> {
  ensureEvalSql(t);
  const active = t.ctx.storage.sql.exec<RunRow>(`SELECT * FROM eval_runs WHERE phase != 'done' AND status != 'queued'`).toArray();
  // A run stuck in `queued` (its route died before the swarms started) fails after 10 minutes.
  t.ctx.storage.sql.exec(
    `UPDATE eval_runs SET status = 'failed', phase = 'done', ended_at = ?1, error_json = ?2 WHERE status = 'queued' AND created_at < ?3`,
    Date.now(), JSON.stringify({ code: "eval_run_not_started", message: "The run's trials never started" }), Date.now() - 10 * 60_000);
  for (const row of active) {
    try {
      await advanceRun(t, row);
    } catch (err) {
      logEvent("eval_run_tick_failed", { runId: row.id, error: err }, { level: "error" });
      throw err;
    }
  }
  const remaining = t.ctx.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM eval_runs WHERE phase != 'done'`).toArray()[0]?.n ?? 0;
  return remaining > 0 ? { rescheduleAt: Date.now() + EVAL_TICK_INTERVAL_MS } : undefined;
}

function swarmStub(t: Agent, tenantId: string, swarmId: string) {
  return getAgentStub(t.env, swarmDoName(tenantId, swarmId));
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

async function advanceRun(t: Agent, row: RunRow): Promise<void> {
  const variants = JSON.parse(row.variants_json) as StoredVariant[];
  if (row.phase === "trials") {
    const summaries: SwarmSummary[] = [];
    for (const v of variants) {
      if (!v.swarmId) continue;
      const { items: _items, nextCursor: _n, ...summary } = await swarmStub(t, row.tenant_id, v.swarmId).getSwarm({ tenantId: row.tenant_id, includeItems: false });
      summaries.push(summary);
    }
    const agentSpend = summaries.reduce((s, x) => s + (x.costUsd || 0), 0);
    t.ctx.storage.sql.exec(`UPDATE eval_runs SET agent_spend_usd = ?2 WHERE id = ?1`, row.id, agentSpend);
    row.agent_spend_usd = agentSpend;
    if (!summaries.every((s) => isTerminalSwarmStatus(s.status))) return;
    const budgetHit = summaries.some((s) => s.budgetExceeded || s.progress.skipped > 0) || agentSpend >= row.max_spend_usd;
    await gradeTrials(t, row, variants, budgetHit);
    return;
  }
  if (row.phase === "judging" && row.judge_swarm_id) {
    const stub = swarmStub(t, row.tenant_id, row.judge_swarm_id);
    const { items: _i, nextCursor: _n, ...summary } = await stub.getSwarm({ tenantId: row.tenant_id, includeItems: false });
    t.ctx.storage.sql.exec(`UPDATE eval_runs SET judge_spend_usd = ?2 WHERE id = ?1`, row.id, summary.costUsd || 0);
    if (!isTerminalSwarmStatus(summary.status)) return;
    if (summary.budgetExceeded || summary.progress.skipped > 0) t.ctx.storage.sql.exec(`UPDATE eval_runs SET budget_hit = 1 WHERE id = ?1`, row.id);
    await applyJudgements(t, row, await swarmItems(t, row.tenant_id, row.judge_swarm_id));
    finalizeRun(t, row.id);
  }
}

interface PendingJudge {
  graderId: string;
  /** Index of the judge swarm item. */
  item: number;
}

interface JudgeItem {
  prompt: string;
  target: { config: { model: string; builtins: never[]; instructions: string } };
  metadata: { variant: string; caseId: string; trial: number; graderId: string };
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

/** Grades every trial of a run whose trial swarms all settled, then starts the judges or finalizes. */
async function gradeTrials(t: Agent, row: RunRow, variants: StoredVariant[], budgetHit: boolean): Promise<void> {
  const set = getEvalSet(t, row.set_slug, row.set_version, { includeDeleted: true });
  if (!set) {
    t.ctx.storage.sql.exec(`UPDATE eval_runs SET status = 'failed', phase = 'done', ended_at = ?2, error_json = ?3 WHERE id = ?1`,
      row.id, Date.now(), JSON.stringify({ code: "eval_set_not_found", message: `Eval set version ${row.set_version} is gone` }));
    return;
  }
  const cases = new Map<string, EvalCase>(set.cases.map((c) => [c.id, c]));
  const judgeItems: JudgeItem[] = [];
  const cancelled = row.cancelled_at !== null;
  const sql = t.ctx.storage.sql;

  for (const v of variants) {
    if (!v.swarmId) continue;
    const items = await swarmItems(t, row.tenant_id, v.swarmId);
    for (const item of items) {
      const caseId = String(item.metadata?.caseId ?? "");
      const trial = Number(item.metadata?.trial ?? 0);
      const c = cases.get(caseId);
      if (!c) continue;
      const done = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM eval_results WHERE run_id = ?1 AND variant = ?2 AND case_id = ?3 AND trial = ?4`,
        row.id, v.name, caseId, trial).toArray()[0]?.n ?? 0;
      if (done > 0) continue;
      const specs = withIds(effectiveGraders(set.defaults, c));
      const metrics = metricsOf(item);
      const runRef = item.runId || item.agentId ? { agentId: item.agentId, agentKey: item.agentKey, runId: item.runId } : null;
      const excerpt = item.text !== null ? item.text.slice(0, EVAL_OUTPUT_EXCERPT_CHARS) : null;
      const insert = (status: CaseResult["status"], score: number | null, graders: GraderResult[], error: unknown, pending: PendingJudge[] | null) =>
        sql.exec(
          `INSERT OR REPLACE INTO eval_results (run_id, variant, case_id, trial, status, score, graders_json, excerpt, metrics_json, run_ref_json, error_json, pending_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
          row.id, v.name, caseId, trial, status, score, JSON.stringify(graders), excerpt, JSON.stringify(metrics),
          runRef ? JSON.stringify(runRef) : null, error ? JSON.stringify(error) : null, pending ? JSON.stringify(pending) : null);

      const hasCode = specs.some((g) => g.type === "code");
      if (item.status !== "completed") {
        const skipped = item.status === "skipped" || item.status === "cancelled" || item.status === "pending";
        insert(skipped ? "skipped" : "run_error", null, [], item.error ?? { code: `trial_${item.status}`, message: `The trial ${item.status}` }, null);
        if (hasCode && item.agentId && item.agentKey) await cleanupEphemeralAgent(t.env, row.tenant_id, item.agentId, item.agentKey);
        continue;
      }
      let verification: RunRecord["verification"] | null = null;
      if (hasCode && item.agentId && item.runId) {
        try {
          const run = await getAgentStub(t.env, item.agentId).getRun(item.runId);
          verification = run.verification ?? null;
        } catch (err) {
          logEvent("eval_verification_read_failed", { runId: row.id, error: err }, { level: "warn" });
        }
      }
      const answer = { text: item.text ?? "", output: item.output ?? null, verification };
      const graded: GraderResult[] = [];
      const pending: PendingJudge[] = [];
      for (const g of specs) {
        if (g.type !== "llm") {
          graded.push(gradeDeterministic(g, answer, c.expected));
          continue;
        }
        if (cancelled) {
          graded.push(graderError(g, "The run was cancelled before the judge ran"));
          continue;
        }
        pending.push({ graderId: g.id!, item: judgeItems.length });
        judgeItems.push({
          prompt: judgePrompt(g, c.input.prompt, item.text ?? ""),
          target: { config: { model: g.judge.model, builtins: [], instructions: JUDGE_INSTRUCTIONS } },
          metadata: { variant: v.name, caseId, trial, graderId: g.id! },
        });
      }
      if (pending.length > 0) {
        insert("grader_error", null, graded, null, pending);
      } else {
        const combined = combineCase(graded);
        insert(combined.status, combined.score, graded, null, null);
      }
      if (hasCode && item.agentId && item.agentKey) await cleanupEphemeralAgent(t.env, row.tenant_id, item.agentId, item.agentKey);
    }
  }

  const agentSpend = row.agent_spend_usd;
  const judgeBudget = row.max_spend_usd - agentSpend;
  if (judgeItems.length > 0 && judgeBudget > 0 && !cancelled) {
    const swarmId = await startJudgeSwarm(t, row, judgeItems, judgeBudget);
    sql.exec(`UPDATE eval_runs SET phase = 'judging', judge_swarm_id = ?2, budget_hit = ?3 WHERE id = ?1`, row.id, swarmId, budgetHit ? 1 : 0);
    return;
  }
  if (judgeItems.length > 0) {
    // No budget left for judges: every pending judge is a grader error, and the run is labelled partial.
    await applyJudgements(t, row, [], judgeBudget > 0 ? "The run was cancelled before the judge ran" : "The run's budget was spent before the judge ran");
    if (judgeBudget <= 0) budgetHit = true;
  }
  sql.exec(`UPDATE eval_runs SET budget_hit = ?2 WHERE id = ?1`, row.id, budgetHit ? 1 : 0);
  finalizeRun(t, row.id);
}

function withIds(specs: GraderSpec[]): GraderSpec[] {
  const seen = new Map<string, number>();
  return specs.map((g) => {
    if (g.id) return g;
    const n = (seen.get(g.type) ?? 0) + 1;
    seen.set(g.type, n);
    return { ...g, id: n === 1 ? g.type : `${g.type}-${n}` };
  });
}

async function startJudgeSwarm(t: Agent, row: RunRow, items: JudgeItem[], budgetUsd: number): Promise<string> {
  const tenant = getTenantStub(t.env, row.tenant_id);
  const idempotencyKey = `eval:${row.id}:judges`;
  const { entry } = await tenant.registerSwarm({ id: `swm_${(await sha256Hex(idempotencyKey)).slice(0, 16)}`, idempotencyKey, totalItems: items.length });
  await getAgentStub(t.env, swarmDoName(row.tenant_id, entry.id)).startSwarm({
    swarmId: entry.id,
    tenantId: row.tenant_id,
    input: {
      items,
      concurrency: Math.max(1, row.max_concurrency),
      spendLimitUsd: budgetUsd,
      idempotencyKey,
      metadata: { evalRunId: row.id, role: "judge" },
    },
  });
  return entry.id;
}

/** Fills each pending LLM grader from the judge swarm's items (or as an error with `missing` when none ran). */
async function applyJudgements(t: Agent, row: RunRow, judgeItems: SwarmItemRecord[], missing = "The judge did not run"): Promise<void> {
  const byIndex = new Map(judgeItems.map((i) => [i.index, i]));
  const set = getEvalSet(t, row.set_slug, row.set_version, { includeDeleted: true });
  const cases = new Map<string, EvalCase>((set?.cases ?? []).map((c) => [c.id, c]));
  const sql = t.ctx.storage.sql;
  const rows = sql.exec<ResultRow>(`SELECT * FROM eval_results WHERE run_id = ?1 AND pending_json IS NOT NULL`, row.id).toArray();
  for (const r of rows) {
    const pending = JSON.parse(r.pending_json!) as PendingJudge[];
    const c = cases.get(r.case_id);
    const specs = c && set ? withIds(effectiveGraders(set.defaults, c)) : [];
    const graded = JSON.parse(r.graders_json) as GraderResult[];
    for (const p of pending) {
      const g = specs.find((s) => s.id === p.graderId) as (LlmGrader & { id: string }) | undefined;
      if (!g) continue;
      const item = byIndex.get(p.item);
      if (!item) {
        graded.push(graderError(g, missing));
      } else if (item.status !== "completed") {
        graded.push(graderError(g, `Judge ${item.status}: ${item.error?.message ?? "no verdict"}`.slice(0, 500), item.costUsd || 0));
      } else {
        graded.push(judgeResult(g, item.text ?? "", item.costUsd || 0));
      }
    }
    // Keep the set's grader order in the result.
    const order = new Map(specs.map((s, i) => [s.id!, i]));
    graded.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    const combined = combineCase(graded);
    sql.exec(`UPDATE eval_results SET status = ?5, score = ?6, graders_json = ?7, pending_json = NULL
                WHERE run_id = ?1 AND variant = ?2 AND case_id = ?3 AND trial = ?4`,
      r.run_id, r.variant, r.case_id, r.trial, combined.status, combined.score, JSON.stringify(graded));
  }
}

function finalizeRun(t: Agent, runId: string): void {
  const row = readRun(t, runId);
  if (!row || row.phase === "done") return;
  const variants = JSON.parse(row.variants_json) as StoredVariant[];
  const results = readResults(t, runId).map(toCaseResult);
  const set = getEvalSet(t, row.set_slug, row.set_version, { includeDeleted: true });
  const planned = (set?.cases.length ?? 0) * row.trials;
  const summary = variants.map((v) => summarizeVariant(v.name, v.model, planned, results.filter((r) => r.variant === v.name)));
  const comparison = compareVariants(summary, results);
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
    runId, status, JSON.stringify(summary), comparison ? JSON.stringify(comparison) : null, Date.now());
  logEvent("eval_run_finished", { runId, status, variants: variants.length, trials: results.length });
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
