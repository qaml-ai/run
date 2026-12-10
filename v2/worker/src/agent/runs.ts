// AgentDO runs: rows and records, the run queue and execution, run starts, pending inputs and aborts.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import { normalizeRunVerify, scrubRunVerification, type RunVerification, type RunVerifySpec } from "../lib/run-verify.ts";
import { redactVerifySpec, restoreVerifySpec } from "../lib/redact.ts";
import type { Agent } from "./context.ts";
import { scheduleKeepResident } from "./maintenance.ts";
import { emitRunFollowups } from "./followup.ts";
import { runFollowupEnabled } from "../run-followup.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { parseRunBrowserCredentials } from "../browser-session/origin-credentials.ts";
import { browserLoopbackAllowed } from "../browser-session/engine.ts";
import { randomId } from "../crypto.ts";
import { MAX_OUTPUT_SCHEMA_RETRIES, type OutputGrade } from "../pi/output-grader.ts";
import { normalizeRunOutcome, runOutcomeView } from "../pi/run-outcome.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { concreteModelId } from "../model-ids.ts";
import { SLOT_RELEASE_JOB_FN } from "../pi/agent-engine.ts";
import { DEFAULT_OUTBOX_CLAIM_MS } from "../lib/sql-outbox.ts";
import { closeRunAgentSegmentSql } from "../pi/settlement-outbox.ts";
import { PI_ACTIVE_JOB } from "../pi/harness-host.ts";
import { deliverRunReports, enqueueRunReport } from "../pi/run-report-outbox.ts";
import { parseRunFiles } from "../run-files.ts";
import { getTenantStub, isMissingRpcMethod } from "../tenant-rpc.ts";
import { assertByokInfraFunds, platformCreditReserve } from "../tenant/shared.ts";
import { isMockModel } from "../lib/runtime-env.ts";
import { apiError, withTimeout } from "../lib/reliable.ts";
import { resolveTenantByokProvider } from "../pi/models.ts";
import { ApiError, emptyUsage, extractApiError, type AgentConfig, type Env, type PendingInputView, type ProviderCredentials, type RunFile, type RunRecord, type RunStatus, type RunUsage, type StartRunHints, type StartRunInput, type ToolCallSummary } from "../types.ts";
import { needsHeaderSealing } from "../lib/tool-header-seal.ts";
import { readWatchableRuns } from "./alarm-sources.ts";
import { PARK_WATCH_GRACE_MS, RUN_STALL_AFTER_MS, isParentWaitSettled } from "./shared.ts";
import { drainParentNotifications, parentNotificationsExist, parkedWaitsExist, watchRunForParent } from "./delegation.ts";
import { broadcastEphemeralEvent } from "./events.ts";
import { registerRunTaskNotify } from "./delivery.ts";
import { normalizeTaskNotify } from "../lib/task-notify.ts";
import { assertNotForkSeeding, sealStoredHeaders } from "./storage.ts";
import { readMemoryMounts } from "./workspace.ts";
import { asyncCallsExist, respondEarlyToAsyncToolCall, respondToAsyncToolCall, settleAsyncDeliveries } from "./async-tools.ts";
import { DELIVERY_KEY_PREFIX, formatLateResults, releaseKey, releaseRunKeys, RUN_KEY_PREFIX, takeForRun, withLateResults } from "../pi/async-tool-calls.ts";
import { formatCustomToolOutput } from "../pi/engine-extensions.ts";

export const EXPECTED_RUN_FAILURES = new Set([
  "insufficient_credits", "monthly_cap_exceeded", "run_spend_limit_exceeded", "spend_limit_exceeded", "input_expired",
  "attachment_invalid", "attachment_size", "model_price_unknown", "recovery_crash_loop", "model_retired",
  "admission_queue_timeout",
]);

export function readRunRowOrNull(t: Agent, runId: string) {
  const rows = t.ctx.storage.sql
    .exec<{
      id: string;
      actor: string | null;
      idempotency_key: string | null;
      status: string;
      while_running: string;
      prompt: string;
      output_schema_json: string | null;
      batched_into: string | null;
      text: string;
      output_json: string | null;
      output_grade_json: string | null;
      outcome_json: string | null;
      verify_json?: string | null;
      verification_json?: string | null;
      tool_calls_json: string;
      files_changed_json: string;
      usage_json: string;
      error_json: string | null;
      max_steps: number;
      spend_limit_usd?: number | null;
      started_at: number;
      ended_at: number | null;
      admission_state?: string | null;
      queued_at?: number | null;
    }>(`SELECT * FROM runs WHERE id = ?1 LIMIT 1`, runId)
    .toArray();
  return rows[0] ?? null;
}

export function readRunRowOrThrow(t: Agent, runId: string) {
  const row = readRunRowOrNull(t, runId);
  if (!row) {
    throw new ApiError(404, "run_not_found", `Run '${runId}' not found`);
  }
  return row;
}

export function materializeRunRecordOrNull(t: Agent, runId: string): RunRecord | null {
  const row = readRunRowOrNull(t, runId);
  if (!row) return null;
  const cfg = t.readConfigOrNull();
  if (!cfg) return null;
  return materializeRunRecordFromRow(t, row, cfg);
}

export function materializeRunRecord(t: Agent, runId: string): RunRecord {
  const row = readRunRowOrThrow(t, runId);
  const cfg = t.requireConfig();
  return materializeRunRecordFromRow(t, row, cfg);
}

/** Admission failures and explicit cancellations can finish without a live Pi tracker. */
export function recordTerminalRunAnalytics(t: Agent, runId: string, defaultModel?: string): void {
  // Terminal paths outside pi's run settlement (admission failures, cancellations) also keep the object resident while
  // the agent's VM is up (maintenance.ts); pi's settled runs do it in onRunSettled.
  scheduleKeepResident(t);
  if (!t.env.ANALYTICS) return;
  const pending = emitTerminalRunAnalytics(t, runId, defaultModel);
  if (pending) t.ctx.waitUntil(pending);
}

/** Records at once when the run's concrete model is known; returns a promise only when it must be resolved. */
export function emitTerminalRunAnalytics(t: Agent, runId: string, defaultModel?: string): Promise<void> | void {
  try {
    const cfg = t.readConfigOrNull();
    if (!cfg) return;
    // Followers mirror another run's usage. Count only the run that executed it.
    const row = t.ctx.storage.sql.exec<{
      status: string;
      started_at: number;
      ended_at: number | null;
      usage_json: string;
      error_json: string | null;
      tool_call_count: number;
      files_changed_count: number;
      billing_model: string | null;
    }>(
      `SELECT status, billing_model, started_at, ended_at, usage_json, error_json,
                json_array_length(tool_calls_json) AS tool_call_count,
                json_array_length(files_changed_json) AS files_changed_count
         FROM runs WHERE id = ?1 AND batched_into IS NULL LIMIT 1`,
      runId,
    ).toArray()[0];
    if (!row || (row.status !== "completed" && row.status !== "failed" && row.status !== "cancelled")) return;
    const usage = JSON.parse(row.usage_json) as RunUsage;
    const error = row.error_json ? JSON.parse(row.error_json) as { code?: string; message?: string } : null;
    const status = row.status;
    const record = (model: string) => recordCamelRunAnalytics(t.env, {
      event: status === "completed" ? "run_completed" : status === "failed" ? "run_failed" : "run_cancelled",
      tenantId: cfg.tenantId,
      agentId: cfg.id,
      runId,
      status,
      model,
      definitionSlug: cfg.definition ?? "",
      billingMode: usage.byok ? "byok" : "platform",
      errorCode: error?.code,
      errorSummary: error?.message,
      durationMs: Math.max(0, (row.ended_at ?? row.started_at) - row.started_at),
      ...usage,
      toolCallCount: row.tool_call_count,
      filesChangedCount: row.files_changed_count,
    });
    const known = !requestsDefaultModel(row.billing_model) ? row.billing_model!
      : !requestsDefaultModel(cfg.model) ? cfg.model
        : defaultModel?.trim() || null;
    if (known) return void record(concreteModelId(known, t.env));
    return t.ensurePiEngine().resolveDefaultConfig(cfg).then(({ model }) => record(model)).catch(() => {});
  } catch {
    // Optional analytics must never affect run state or delivery.
  }
}

type InputRow = {
  id: string;
  run_id: string;
  tool_call_id: string;
  kind: "approval" | "question";
  prompt_json: string;
  status: PendingInputView["status"];
  expires_at: number;
};

const INPUT_COLUMNS = "id, run_id, tool_call_id, kind, prompt_json, status, expires_at";

/**
 * The inputs of many runs in one query, each run's in rowid order (as `materializeRunRecordFromRow` reads one run's),
 * so a list of runs is two queries instead of two per run.
 */
function readInputRowsByRun(t: Agent, runIds: readonly string[]): Map<string, InputRow[]> {
  const byRun = new Map<string, InputRow[]>(runIds.map((id) => [id, []]));
  if (runIds.length === 0) return byRun;
  const rows = t.ctx.storage.sql
    .exec<InputRow>(`SELECT ${INPUT_COLUMNS} FROM inputs WHERE run_id IN (SELECT value FROM json_each(?1)) ORDER BY rowid ASC`, JSON.stringify(runIds))
    .toArray();
  for (const row of rows) byRun.get(row.run_id)?.push(row);
  return byRun;
}

/** `inputRows`: the run's inputs when the caller read them already (`readInputRowsByRun`), else they are read here. */
export function materializeRunRecordFromRow(t: Agent, row: NonNullable<ReturnType<typeof readRunRowOrNull>>, cfg: AgentConfig, inputRows?: InputRow[], queuePosition?: number): RunRecord {
  const runId = row.id;

  inputRows ??= t.ctx.storage.sql
    .exec<InputRow>(`SELECT ${INPUT_COLUMNS} FROM inputs WHERE run_id = ?1 ORDER BY rowid ASC`, runId)
    .toArray();

  const inputs: PendingInputView[] = inputRows.map((ir) => ({
    id: ir.id,
    runId: ir.run_id,
    toolCallId: ir.tool_call_id,
    kind: ir.kind,
    prompt: JSON.parse(ir.prompt_json) as Record<string, unknown>,
    status: ir.status,
    expiresAt: ir.expires_at,
  }));

  const liveOverlay =
    row.status === "running" || row.status === "input_required"
      ? t.piEngine?.getActiveRunOverlay(runId) ?? null
      : null;

  const rawVerify = row.verify_json ? (JSON.parse(row.verify_json) as RunVerifySpec) : undefined;
  const rawVerification = row.verification_json ? (JSON.parse(row.verification_json) as RunVerification) : undefined;
  const queuedAt = row.queued_at !== undefined && row.queued_at !== null ? Number(row.queued_at) : undefined;

  return {
    id: row.id,
    agentId: cfg.id,
    ...(row.actor ? { actor: row.actor } : {}),
    idempotencyKey: row.idempotency_key,
    startedAt: row.started_at,
    ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
    ...(queuedAt !== undefined ? { queuedAt } : {}),
    ...(row.status === "queued" && queuePosition !== undefined ? { queuePosition } : {}),
    status: row.status as RunStatus,
    text: liveOverlay ? liveOverlay.text : row.text,
    output: row.output_json ? JSON.parse(row.output_json) : null,
    ...(row.output_grade_json ? { outputGrade: JSON.parse(row.output_grade_json) as OutputGrade } : {}),
    ...(row.outcome_json ? { outcome: runOutcomeView(row.outcome_json) } : {}),
    ...(rawVerify ? { verify: redactVerifySpec(rawVerify, { scrubCommand: true }) } : {}),
    ...(rawVerification ? { verification: scrubRunVerification(rawVerification, rawVerify?.env) } : {}),
    batchedInto: row.batched_into,
    inputs,
    toolCalls: liveOverlay ? liveOverlay.toolCalls : (JSON.parse(row.tool_calls_json) as ToolCallSummary[]),
    filesChanged: liveOverlay ? liveOverlay.filesChanged : (JSON.parse(row.files_changed_json) as string[]),
    usage: liveOverlay ? liveOverlay.usage : (JSON.parse(row.usage_json) as RunUsage),
    error: row.error_json ? JSON.parse(row.error_json) : null,
  };
}

/**
 * The run the agent reports as active (`activeRunId`, `status: "running"`). `t.activeRunId` is set in memory when a
 * run starts here and when pi rehydrates its tracker; after the object restarts mid-run (a deploy, an eviction while a
 * tool call parks) it stays null until pi next touches the run, while the run's row still says `running`. Readers
 * (camelAI's chat view among them) took that window for the run having ended, so the stored row answers too.
 */
export function reportedActiveRunId(t: Agent): string | null {
  if (t.activeRunId) return t.activeRunId;
  const row = t.ctx.storage.sql
    .exec<{ id: string }>(
      `SELECT id FROM runs WHERE status = 'running' AND batched_into IS NULL ORDER BY started_at DESC LIMIT 1`,
    )
    .toArray()[0];
  return row?.id ?? null;
}

export function waitForRunSettlement(t: Agent, runId: string): Promise<RunRecord> {
  const current = materializeRunRecord(t, runId);
  if (
    current.status === "completed" ||
    current.status === "failed" ||
    current.status === "cancelled" ||
    current.status === "input_required"
  ) {
    return Promise.resolve(current);
  }
  return new Promise<RunRecord>((resolve) => {
    const list = t.runWaiters.get(runId) ?? [];
    list.push(resolve);
    t.runWaiters.set(runId, list);
  });
}

export function notifyRunWaiters(t: Agent, runId: string): void {
  const waiters = t.runWaiters.get(runId);
  if (!waiters || waiters.length === 0) return;
  t.runWaiters.delete(runId);
  const rec = materializeRunRecord(t, runId);
  for (const w of waiters) {
    w(rec);
  }
}

const UNUSED_SLOT_RELEASE_ALARM_FALLBACK_MS = 5_000;

export function releaseUnusedPreacquiredHint(t: Agent, tenantId: string, hints?: StartRunHints): void {
  if (!hints?.preacquiredSlot || !hints.runId) return;
  const runId = hints.runId;
  const jobId = `${SLOT_RELEASE_JOB_FN}:${runId}`;
  // Record the release durably in alarmJobs before attempting an eager release: if this isolate is
  // evicted or TenantDO fails transiently, AgentDO.alarm() retries SLOT_RELEASE_JOB_FN until it lands (#1444).
  t.alarmJobs.pushSync({
    id: jobId,
    fn: SLOT_RELEASE_JOB_FN,
    time: Date.now() + UNUSED_SLOT_RELEASE_ALARM_FALLBACK_MS,
    payload: { runId },
    retry: "retry",
  });
  t.ctx.waitUntil(
    (async () => {
      await t.alarmJobs.rearm().catch((err: unknown) => {
        console.warn("concurrency slot release alarm arm failed", runId, err instanceof Error ? err.message : String(err));
      });
      try {
        await getTenantStub(t.env, tenantId).releaseSlot(runId);
        await t.alarmJobs.cancel(jobId).catch(() => {});
      } catch (err: unknown) {
        console.warn("concurrency slot release failed; alarm will retry", runId, err instanceof Error ? err.message : String(err));
      }
    })(),
  );
}

/**
 * The spend limit a run starts with. A run of a session with a cumulative budget (`session_budget_usd`) gets what the
 * budget leaves after every earlier run of this agent, read when the run starts rather than when it was queued, and
 * never more than it was queued with. The limit is written back so a run recovered after a restart keeps it.
 */
export function runSpendLimit(t: Agent, runId: string): number | null {
  const sql = t.ctx.storage.sql;
  const row = sql
    .exec<{ spend_limit_usd: number | null; session_budget_usd: number | null }>(
      "SELECT spend_limit_usd, session_budget_usd FROM runs WHERE id = ?1",
      runId,
    )
    .one();
  if (row.session_budget_usd === null) return row.spend_limit_usd;
  const left = Math.max(0, row.session_budget_usd - lifetimeRunSpendUsd(t, runId));
  const limit = row.spend_limit_usd === null ? left : Math.min(row.spend_limit_usd, left);
  if (limit !== row.spend_limit_usd) sql.exec("UPDATE runs SET spend_limit_usd = ?1 WHERE id = ?2", limit, runId);
  return limit;
}

/**
 * What every run of this agent has cost so far (`usage_json.costUsd`), apart from `exceptRunId`. All runs, not the
 * 64 `getRunState` lists; followers (`batched_into`) mirror their primary's usage and are not counted twice.
 */
export function lifetimeRunSpendUsd(t: Agent, exceptRunId?: string): number {
  return Number(
    t.ctx.storage.sql
      .exec<{ cost: number | null }>(
        `SELECT SUM(COALESCE(json_extract(usage_json, '$.costUsd'), 0)) AS cost FROM runs
           WHERE batched_into IS NULL AND id IS NOT ?1`,
        exceptRunId ?? null,
      )
      .one().cost ?? 0,
  );
}

export function runOutputSchemaRetries(t: Agent, runId: string): number | null {
  return t.ctx.storage.sql
    .exec<{ output_schema_retries: number | null }>("SELECT output_schema_retries FROM runs WHERE id = ?1", runId)
    .toArray()[0]?.output_schema_retries ?? null;
}

/** A channel turn's origin (who wrote, from which channel, verified or not), for the run's tool calls. */
export function runOrigin(t: Agent, runId: string): Record<string, unknown> | undefined {
  if (!runId) return undefined;
  const raw = t.ctx.storage.sql
    .exec<{ origin_json: string | null }>("SELECT origin_json FROM runs WHERE id = ?1", runId)
    .toArray()[0]?.origin_json;
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
}

export function runActor(t: Agent, runId: string): string | undefined {
  return t.ctx.storage.sql
    .exec<{ actor: string | null }>("SELECT actor FROM runs WHERE id = ?1", runId)
    .toArray()[0]?.actor ?? undefined;
}

export function followerIdsFor(t: Agent, runId: string): string[] {
  return t.ctx.storage.sql
    .exec<{ id: string }>(
      "SELECT id FROM runs WHERE batched_into = ?1 AND status IN ('running', 'input_required')",
      runId,
    )
    .toArray()
    .map(({ id }) => id);
}

export function finalizeFollowers(t: Agent, primaryRecord: RunRecord, followerIds: string[]): void {
  const isPaused = primaryRecord.status === "input_required";
  const statusGuard = isPaused ? "('queued', 'running')" : "('queued', 'running', 'input_required')";
  for (const fid of followerIds) {
    const updated = t.ctx.storage.sql.exec(
      `UPDATE runs
         SET status = ?1, batched_into = ?2, text = ?3, output_json = ?4, error_json = ?5, ended_at = ?6
         WHERE id = ?7 AND status IN ${statusGuard}`,
      primaryRecord.status,
      primaryRecord.id,
      primaryRecord.text,
      JSON.stringify(primaryRecord.output),
      primaryRecord.error ? JSON.stringify(primaryRecord.error) : null,
      isPaused ? null : Date.now(),
      fid,
    );
    if (updated.rowsWritten > 0 && !isPaused) {
      logRunLifecycle(t, fid, `run_${primaryRecord.status}`, primaryRecord.error?.code);
    }
  }
}

/**
 * Safety net for an input row that is past its deadline while pi has not woken its parked call yet (a late
 * alarm, or an answer that arrived after the deadline). pi owns expiry: the call wakes at its `until`,
 * returns the expired result and the run continues (see `PiAgentEngine.handleInputExpired`). This only
 * marks the row expired and says so, once; it never fails or aborts the run.
 */
export function expirePendingInputRow(t: Agent, inp: { id: string; run_id: string }): boolean {
  const updatedInput = t.ctx.storage.sql.exec(
    `UPDATE inputs SET status = 'expired', pending_turn_json = NULL WHERE id = ?1 AND status = 'pending'`,
    inp.id,
  );
  if (!updatedInput.rowsWritten) return false;
  t.recordAndBroadcastEvent(inp.run_id, "input_resolved", {
    id: inp.id,
    status: "expired",
  });
  return true;
}

// ---- Serialized Queue, Batching & Steering over PiAgentEngine ----

/**
 * Stores pre-run hints for `runId`, stripping prefetched billing / balance whenever another open run is
 * already ahead on this agent (or a batch window will delay start) so a delayed run always re-checks live
 * credits before calling a model.
 */
function storePreRunHints(
  t: Agent,
  cfg: AgentConfig,
  runId: string,
  hints: StartRunHints,
  opts: {
    spendLimitUsd: number | null;
    actor: string | null;
    hasOutcome: boolean;
    hasVerify: boolean;
  },
): void {
  const batchWindow =
    cfg.queue.mode === "batch" &&
    cfg.queue.windowMs > 0 &&
    opts.spendLimitUsd == null &&
    opts.actor == null &&
    !opts.hasOutcome &&
    !opts.hasVerify;
  const queuedBehind =
    batchWindow ||
    t.activeRunId !== null ||
    t.ctx.storage.sql
      .exec(
        `SELECT 1 FROM runs
           WHERE id <> ?1
             AND status IN ('queued', 'running', 'input_required')
             AND batched_into IS NULL
           LIMIT 1`,
        runId,
      )
      .toArray().length > 0;
  if (queuedBehind && requestsDefaultModel(cfg.model)) {
    t.preRunHints.set(runId, { runId, preacquiredSlot: hints.preacquiredSlot, refreshSlot: true });
  } else if (queuedBehind) {
    const { prefetchedBilling: _b, prefetchedBalanceUsd: _bal, ...freshBillingHints } = hints;
    t.preRunHints.set(runId, freshBillingHints);
  } else {
    t.preRunHints.set(runId, hints);
  }
}

/** `respondToInput` for an async call id: null when it is no async call (still waiting or early). */
async function respondToAsyncInput(t: Agent, callId: string, body: Parameters<typeof respondToInput>[2], trusted: boolean, onBehalfOf?: string): Promise<RunRecord | null> {
  const responder = { trusted, ...(onBehalfOf !== undefined ? { onBehalfOf } : {}) };
  const res = (await respondToAsyncToolCall(t, callId, body, responder)) ?? (await respondEarlyToAsyncToolCall(t, callId, body, responder));
  if (!res) return null;
  if (res.ok) return res.run;
  if (res.reason === "refused") throw new ApiError(400, "invalid_request", "The result of a tool call needs a body like { \"answer\": ... }");
  throw new ApiError(409, "input_already_resolved", `Tool call '${callId}' already has a different result`);
}

/**
 * In a new run's insert transaction: answered async tool results that no delivery holds (an interrupt closed their
 * calls, or a spent budget refused their delivery) go in front of the run's prompt, results before the user's text.
 * They are marked delivered once pi takes the prompt (`executeRun`). Writes nothing when there are none.
 */
function promptWithLateResults(t: Agent, runId: string, prompt: string, owner: { actor: string | null; keyScope: string | null }, idempotencyKey: string | null): string {
  // A delivery run carries its own batch, bounded and in answer order (agent/async-tools.ts): it takes no more.
  if (idempotencyKey?.startsWith(DELIVERY_KEY_PREFIX) || !asyncCallsExist(t)) return prompt;
  // Only results of the run's own actor and key scope (agent/async-tools.ts delivers the others in runs of theirs).
  const taken = takeForRun(t.ctx.storage.sql, runId, owner);
  return taken.length > 0 ? withLateResults(prompt, formatLateResults(taken, formatCustomToolOutput)) : prompt;
}

export async function enqueueOrRunPi(t: Agent, body: StartRunInput, hints?: StartRunHints, sessionBudgetUsd?: number): Promise<RunRecord> {
  assertNotForkSeeding(t);
  if (t.destroying) {
    throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
  }
  // A run is the read that seals a config from before header sealing (awaited only when there is something to seal).
  const unsealed = t.readConfigOrNull();
  if (unsealed && needsHeaderSealing(t.env, unsealed)) await sealStoredHeaders(t);
  const cfg = t.requireConfig();
  const prompt = String(body.prompt ?? "");
  const whileRunning = body.whileRunning === "steer" ? "steer" : "queue";
  if (body.admission !== undefined && body.admission !== "reject" && body.admission !== "queue") {
    throw new ApiError(400, "invalid_request", '`admission` must be "reject" or "queue"');
  }
  const admission = body.admission ?? "reject";
  const wait = body.wait !== undefined ? Boolean(body.wait) : true;
  // 0 = unlimited turns (stored in NOT NULL max_steps column for backwards-compatible DO SQLite schema);
  // explicit positive maxSteps still enforces a per-run turn cap (any positive integer).
  const parsedMaxSteps =
    body.maxSteps !== undefined && body.maxSteps !== null ? Number(body.maxSteps) : Number.NaN;
  const maxSteps = Number.isFinite(parsedMaxSteps)
    ? Math.max(1, Math.trunc(parsedMaxSteps))
    : 0;
  const spendLimitUsd = body.spendLimitUsd;
  if (spendLimitUsd !== undefined && (!Number.isFinite(spendLimitUsd) || spendLimitUsd < 0)) {
    throw new ApiError(400, "invalid_spend_limit", "spendLimitUsd must be a finite non-negative number");
  }
  if (spendLimitUsd !== undefined && whileRunning === "steer") {
    throw new ApiError(400, "invalid_spend_limit", "A run with a spend limit must use whileRunning: queue");
  }
  const actor = body.actor;
  if (actor !== undefined && (typeof actor !== "string" || !actor.trim() || actor.length > 200)) {
    throw new ApiError(400, "invalid_actor", "actor must be a non-empty string of at most 200 characters");
  }
  const rawRetries = body.outputSchemaRetries;
  if (
    rawRetries !== undefined &&
    rawRetries !== null &&
    (typeof rawRetries !== "number" || !Number.isInteger(rawRetries) || rawRetries < 0 || rawRetries > MAX_OUTPUT_SCHEMA_RETRIES)
  ) {
    throw new ApiError(
      400,
      "invalid_output_schema_retries",
      `outputSchemaRetries must be an integer from 0 to ${MAX_OUTPUT_SCHEMA_RETRIES}`,
    );
  }
  const outputSchemaRetries = rawRetries ?? null;
  const outcome = normalizeRunOutcome(body.outcome);
  if (outcome && whileRunning === "steer") {
    throw new ApiError(400, "invalid_outcome", "A run with an outcome must use whileRunning: queue");
  }
  // The run's own verify step, else the agent's default; `null` turns the default off (lib/run-verify.ts).
  const normalizedVerify = body.verify !== undefined ? normalizeRunVerify(body.verify) : undefined;
  if (normalizedVerify && whileRunning === "steer") {
    throw new ApiError(400, "invalid_verify", "A run with a verify step must use whileRunning: queue");
  }
  const verify = normalizedVerify !== undefined
    ? restoreVerifySpec(normalizedVerify, [cfg.verify], { requireSameCommandAndCwd: true })
    : (cfg.verify ?? null);
  if (verify && whileRunning === "steer") {
    throw new ApiError(400, "invalid_verify", "A run with a verify step must use whileRunning: queue");
  }
  const idempotencyKey = body.idempotencyKey?.trim() || null;
  // The run's own completion notification (lib/task-notify.ts): SSRF-checked before anything is written.
  const notify = normalizeTaskNotify(t.env, body.notify);
  if (notify && whileRunning === "steer") {
    throw new ApiError(400, "invalid_request", "A run with notify must use whileRunning: queue");
  }

  if (idempotencyKey) {
    const existing = t.ctx.storage.sql
      .exec<{ id: string; status: string; admission_state: string | null }>(
        `SELECT id, status, admission_state FROM runs WHERE idempotency_key = ?1 LIMIT 1`,
        idempotencyKey,
      )
      .toArray();
    if (existing[0]) {
      releaseUnusedPreacquiredHint(t, cfg.tenantId, hints);
      if (
        (!wait || (admission === "queue" && !hints?.waitForQueued)) &&
        existing[0].status === "queued" &&
        (existing[0].admission_state === "waiting_slot" || existing[0].admission_state === "enqueuing")
      ) {
        return getRun(t, existing[0].id);
      }
      if (wait) {
        const rec = materializeRunRecord(t, existing[0].id);
        if (rec.status === "running" && !t.activeRunId) {
          t.ctx.waitUntil(t.ensurePiEngine().ensureStarted().catch(() => {}));
        }
        return waitForRunSettlement(t, existing[0].id);
      }
      return materializeRunRecord(t, existing[0].id);
    }
  }

  const files = parseRunFiles(body.files);
  if (files.length > 0 && (whileRunning === "steer" || !cfg.lineage)) {
    throw new ApiError(400, "invalid_attachments", "Attachments require a queued turn and a configured repository");
  }

  const engine = t.ensurePiEngine();
  const keyScope = (body.keyScope !== undefined ? body.keyScope : cfg.keyScope)?.trim() || null;
  try {
    await engine.assertRunAdmission(cfg, keyScope, hints);
  } catch (error) {
    releaseUnusedPreacquiredHint(t, cfg.tenantId, hints);
    throw error;
  }

  // A steer with `supersedeInputs: false` while the turn is parked on a pending input (a client tool call or an
  // approval) joins that turn instead of superseding it: pi places it after the current tool round, so the model
  // reads it after the tool result, in the same run.
  const parked =
    whileRunning === "steer" && body.supersedeInputs === false && !engine.hasActiveRunningTurn() ? engine.pausedInputRun() : null;
  const steerTarget =
    whileRunning === "steer" &&
    t.activeRunId &&
    engine.hasActiveRunningTurn() &&
    keyScope === engine.getActiveKeyScope() &&
    actor === engine.getActiveActor()
      ? t.activeRunId
      : parked && keyScope === parked.keyScope && actor === parked.actor
        ? parked.runId
        : null;
  // Mid-turn steer into an active (or parked) Pi turn
  if (steerTarget) {
    releaseUnusedPreacquiredHint(t, cfg.tenantId, hints);
    const targetRunId = steerTarget;
    const steerRunId = randomId("run", 8);
    await getTenantStub(t.env, cfg.tenantId).admitAbuseRun(steerRunId);
    const now = Date.now();

    t.ctx.storage.sql.exec(
      `INSERT INTO runs (id, idempotency_key, status, while_running, prompt, batched_into, text, usage_json, max_steps, started_at, ended_at, spend_limit_usd, actor)
         VALUES (?1, ?2, ?3, 'steer', ?4, ?5, '', ?6, ?7, ?8, ?9, ?10, ?11)`,
      steerRunId,
      idempotencyKey,
      wait ? "running" : "completed",
      prompt,
      targetRunId,
      JSON.stringify(emptyUsage()),
      maxSteps,
      now,
      wait ? null : now,
      null,
      actor ?? null,
    );
    logRunLifecycle(t, steerRunId, "run_queued");

    await engine.steerActiveRun(prompt, steerRunId, actor);

    if (!wait) {
      logRunLifecycle(t, steerRunId, "run_completed");
      return materializeRunRecord(t, steerRunId);
    }

    const settledTarget = await waitForRunSettlement(t, targetRunId);
    t.ctx.storage.sql.exec(
      `UPDATE runs SET status = ?1, text = ?2, output_json = ?3, ended_at = ?4 WHERE id = ?5`,
      settledTarget.status,
      settledTarget.text,
      JSON.stringify(settledTarget.output),
      Date.now(),
      steerRunId,
    );
    logRunLifecycle(t, steerRunId, `run_${settledTarget.status}`, settledTarget.error?.code);
    return materializeRunRecord(t, steerRunId);
  }

  const runId = hints?.runId ?? randomId("run", 8);
  const useTenantQueue = admission === "queue" && !hints?.preacquiredSlot;

  if (useTenantQueue) {
    // Also guard BYOK runs with zero funds so an unfunded BYOK tenant cannot queue unbounded runs.
    const resolvedCfg = await engine.resolveDefaultConfig(cfg, hints?.defaultModel);
    if (!isMockModel(resolvedCfg.model) && !platformCreditReserve(t.env, cfg.tenantId)) {
      const provider = await resolveTenantByokProvider(t.env, cfg.tenantId, resolvedCfg.model, hints?.prefetchedProvider, keyScope);
      if (provider.isByok) {
        await assertByokInfraFunds(t.env, cfg.tenantId, hints?.prefetchedBalanceUsd);
      }
    }

    const now = Date.now();
    t.ctx.storage.transactionSync(() => {
      t.ctx.storage.sql.exec(
        `INSERT INTO runs (id, idempotency_key, status, while_running, prompt, output_schema_json, text, usage_json, max_steps, started_at, spend_limit_usd, actor, output_schema_retries, billing_key_scope, origin_json, outcome_json, session_budget_usd, supersedes_inputs, verify_json, admission_state, queued_at)
           VALUES (?1, ?2, 'queued', ?3, ?4, ?5, '', ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, 'enqueuing', ?8)`,
        runId,
        idempotencyKey,
        whileRunning,
        promptWithLateResults(t, runId, prompt, { actor: actor ?? null, keyScope }, idempotencyKey),
        body.outputSchema ? JSON.stringify(body.outputSchema) : null,
        JSON.stringify(emptyUsage()),
        maxSteps,
        now,
        spendLimitUsd ?? null,
        actor ?? null,
        outputSchemaRetries,
        keyScope,
        body.origin ? JSON.stringify(body.origin) : null,
        outcome ? JSON.stringify({ ...outcome, evaluations: [] }) : null,
        sessionBudgetUsd ?? null,
        body.supersedeInputs !== false ? 1 : 0,
        verify ? JSON.stringify(verify) : null,
      );
      if (body.channelWatch) {
        if (body.channelWatch.tenantId !== cfg.tenantId) throw new ApiError(403, "forbidden", "A channel may only watch its own tenant's runs");
        t.mayHaveChannelWatches = true;
        t.ctx.storage.sql.exec(
          `INSERT INTO channel_run_watches (run_id, channel_id, tenant_id, created_at, stream) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(run_id) DO NOTHING`,
          runId, body.channelWatch.channelId, body.channelWatch.tenantId, now, body.channelWatch.stream ? 1 : 0,
        );
      }
      if (notify) registerRunTaskNotify(t, runId, notify.webhook, now);
      if (files.length > 0) {
        t.ctx.storage.sql.exec(
          `INSERT INTO run_files (run_id, files_json) VALUES (?1, ?2)`,
          runId,
          JSON.stringify({ lineage: cfg.lineage, files }),
        );
      }
    });

    let adm: Awaited<ReturnType<ReturnType<typeof getTenantStub>["acquireOrEnqueueRun"]>>;
    t.enqueuingRuns.add(runId);
    try {
      adm = await getTenantStub(t.env, cfg.tenantId).acquireOrEnqueueRun({
        runId,
        agentId: cfg.id,
        keyScope,
        model: resolvedCfg.model,
        skipAbuseAdmit: Boolean(hints?.runAdmitted && hints.runId === runId),
        includeProviderCredentials: !hints?.prefetchedProvider,
      });
    } catch (err) {
      if (isMissingRpcMethod(err, "acquireOrEnqueueRun")) {
        // Deferred DO rollout fallback: TenantDO is still on an older release without the admission queue.
        // Clear admission_state so this run proceeds on the legacy admitAbuseRun + local queue + acquireSlot path.
        const cleared = t.ctx.storage.sql.exec(
          `UPDATE runs SET admission_state = NULL, queued_at = NULL
             WHERE id = ?1 AND status = 'queued' AND admission_state = 'enqueuing'`,
          runId,
        );
        if (cleared.rowsWritten === 0) {
          return materializeRunRecord(t, runId);
        }
        if (!(hints?.runAdmitted && hints.runId === runId)) {
          try {
            await getTenantStub(t.env, cfg.tenantId).admitAbuseRun(runId);
          } catch (abuseErr) {
            t.ctx.storage.transactionSync(() => {
              t.ctx.storage.sql.exec(`DELETE FROM run_files WHERE run_id = ?1`, runId);
              t.ctx.storage.sql.exec(`DELETE FROM channel_run_watches WHERE run_id = ?1`, runId);
              t.ctx.storage.sql.exec(`DELETE FROM run_task_notifies WHERE run_id = ?1`, runId);
              t.ctx.storage.sql.exec(`DELETE FROM runs WHERE id = ?1 AND status = 'queued'`, runId);
              releaseKey(t.ctx.storage.sql, RUN_KEY_PREFIX + runId);
            });
            throw abuseErr;
          }
        }
        if (body.supersedeInputs !== false) {
          const closedIds = await engine.supersedePendingInputRuns(actor);
          for (const closedId of closedIds) {
            const followers = followerIdsFor(t, closedId);
            if (followers.length > 0) {
              finalizeFollowers(t, materializeRunRecord(t, closedId), followers);
              for (const fid of followers) notifyRunWaiters(t, fid);
            }
          }
        }
        if (hints) {
          storePreRunHints(t, cfg, runId, hints, {
            spendLimitUsd: spendLimitUsd ?? null,
            actor: actor ?? null,
            hasOutcome: Boolean(outcome),
            hasVerify: Boolean(verify),
          });
        }
        broadcastEphemeralEvent(t, runId, "run_queued", {
          runId,
          queueMode: cfg.queue.mode,
        });
        if (runFollowupEnabled(t.env, cfg.tenantId)) emitRunFollowups(t, { source: "live" });
        const generation = t.storageGeneration;
        const settlement = wait ? waitForRunSettlement(t, runId) : undefined;
        await t.scheduleNextAlarm();
        if (t.storageGeneration !== generation) {
          if (settlement) return settlement;
          throw new ApiError(409, "agent_deleting", "The agent was deleted while queuing the run");
        }
        t.ctx.waitUntil(t.drainRunQueue());
        return settlement ?? materializeRunRecord(t, runId);
      }

      t.ctx.storage.transactionSync(() => {
        t.ctx.storage.sql.exec(`DELETE FROM run_files WHERE run_id = ?1`, runId);
        t.ctx.storage.sql.exec(`DELETE FROM channel_run_watches WHERE run_id = ?1`, runId);
        t.ctx.storage.sql.exec(`DELETE FROM run_task_notifies WHERE run_id = ?1`, runId);
        t.ctx.storage.sql.exec(`DELETE FROM runs WHERE id = ?1 AND status = 'queued' AND admission_state = 'enqueuing'`, runId);
        releaseKey(t.ctx.storage.sql, RUN_KEY_PREFIX + runId);
      });
      throw err;
    } finally {
      t.enqueuingRuns.delete(runId);
    }

    if (adm.status === "cancelled") {
      if (asyncCallsExist(t)) releaseRunKeys(t.ctx.storage.sql, runId);
      return materializeRunRecord(t, runId);
    }

    if (adm.status === "queued") {
      const updated = t.ctx.storage.sql.exec(
        `UPDATE runs SET admission_state = 'waiting_slot', queued_at = ?1
           WHERE id = ?2 AND status = 'queued' AND admission_state = 'enqueuing'`,
        adm.queuedAt,
        runId,
      );
      if (updated.rowsWritten === 0) {
        const current = readRunRowOrNull(t, runId);
        if (!current || current.status === "cancelled" || current.status === "completed" || current.status === "failed") {
          releaseUnusedPreacquiredHint(t, cfg.tenantId, { runId, preacquiredSlot: true });
          if (asyncCallsExist(t)) releaseRunKeys(t.ctx.storage.sql, runId);
        } else if (wait && hints?.waitForQueued) {
          return waitForRunSettlement(t, runId);
        }
        return current ? materializeRunRecordFromRow(t, current, cfg) : materializeRunRecord(t, runId);
      }
      broadcastEphemeralEvent(t, runId, "run_queued", {
        runId,
        queueMode: cfg.queue.mode,
        queuedAt: adm.queuedAt,
        queuePosition: adm.queuePosition,
      });
      // A run waiting for a tenant slot may hold async results (its own prompt's or a delivery's): the sweep stays
      // armed while it waits.
      if (asyncCallsExist(t)) await t.scheduleNextAlarm().catch(() => {});
      if (runFollowupEnabled(t.env, cfg.tenantId)) emitRunFollowups(t, { source: "live" });
      if (wait && hints?.waitForQueued) {
        return waitForRunSettlement(t, runId);
      }
      const row = readRunRowOrThrow(t, runId);
      return materializeRunRecordFromRow(
        t,
        row,
        cfg,
        undefined,
        row.status === "queued" && row.admission_state === "waiting_slot" ? adm.queuePosition : undefined,
      );
    }

    // Slot was immediately available: verify the run was not cancelled while acquireOrEnqueueRun was in flight.
    const admittedUpdate = t.ctx.storage.sql.exec(
      `UPDATE runs SET admission_state = 'admitted', queued_at = NULL
         WHERE id = ?1 AND status = 'queued' AND admission_state = 'enqueuing'`,
      runId,
    );
    if (admittedUpdate.rowsWritten === 0) {
      const current = readRunRowOrNull(t, runId);
      if (!current || current.status === "cancelled" || current.status === "completed" || current.status === "failed") {
        releaseUnusedPreacquiredHint(t, cfg.tenantId, { runId, preacquiredSlot: true });
        if (asyncCallsExist(t)) releaseRunKeys(t.ctx.storage.sql, runId);
      }
      return current ? materializeRunRecordFromRow(t, current, cfg) : materializeRunRecord(t, runId);
    }

    if (body.supersedeInputs !== false) {
      const closedIds = await engine.supersedePendingInputRuns(actor);
      for (const closedId of closedIds) {
        const followers = followerIdsFor(t, closedId);
        if (followers.length > 0) {
          finalizeFollowers(t, materializeRunRecord(t, closedId), followers);
          for (const fid of followers) notifyRunWaiters(t, fid);
        }
      }
    }
    storePreRunHints(
      t,
      cfg,
      runId,
      {
        ...(hints ?? {}),
        runId,
        preacquiredSlot: true,
        defaultModel: adm.defaultModel,
        prefetchedBalanceUsd: adm.balanceUsd,
        prefetchedProvider: adm.prefetchedProvider ?? hints?.prefetchedProvider,
      },
      {
        spendLimitUsd: spendLimitUsd ?? null,
        actor: actor ?? null,
        hasOutcome: Boolean(outcome),
        hasVerify: Boolean(verify),
      },
    );
    broadcastEphemeralEvent(t, runId, "run_queued", {
      runId,
      queueMode: cfg.queue.mode,
    });
    if (runFollowupEnabled(t.env, cfg.tenantId)) emitRunFollowups(t, { source: "live" });
    const generation = t.storageGeneration;
    const settlement = wait ? waitForRunSettlement(t, runId) : undefined;
    await t.scheduleNextAlarm();
    if (t.storageGeneration !== generation) {
      if (settlement) return settlement;
      throw new ApiError(409, "agent_deleting", "The agent was deleted while queuing the run");
    }
    t.ctx.waitUntil(t.drainRunQueue());
    return settlement ?? materializeRunRecord(t, runId);
  }

  // The Worker's authorizeAndPrepareRun admits a run it prepared; anything else is admitted here.
  if (!(hints?.runAdmitted && hints.runId === runId)) await getTenantStub(t.env, cfg.tenantId).admitAbuseRun(runId);

  // Supersede parked input_required runs unless explicitly suppressed
  if (body.supersedeInputs !== false) {
    const closedIds = await engine.supersedePendingInputRuns(actor);
    for (const closedId of closedIds) {
      const followers = followerIdsFor(t, closedId);
      if (followers.length > 0) {
        finalizeFollowers(t, materializeRunRecord(t, closedId), followers);
        for (const fid of followers) notifyRunWaiters(t, fid);
      }
    }
  }

  if (hints) {
    storePreRunHints(t, cfg, runId, hints, {
      spendLimitUsd: spendLimitUsd ?? null,
      actor: actor ?? null,
      hasOutcome: Boolean(outcome),
      hasVerify: Boolean(verify),
    });
  }

  const now = Date.now();
  t.ctx.storage.transactionSync(() => {
    t.ctx.storage.sql.exec(
      `INSERT INTO runs (id, idempotency_key, status, while_running, prompt, output_schema_json, text, usage_json, max_steps, started_at, spend_limit_usd, actor, output_schema_retries, billing_key_scope, origin_json, outcome_json, session_budget_usd, supersedes_inputs, verify_json)
         VALUES (?1, ?2, 'queued', ?3, ?4, ?5, '', ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)`,
      runId,
      idempotencyKey,
      whileRunning,
      promptWithLateResults(t, runId, prompt, { actor: actor ?? null, keyScope }, idempotencyKey),
      body.outputSchema ? JSON.stringify(body.outputSchema) : null,
      JSON.stringify(emptyUsage()),
      maxSteps,
      now,
      spendLimitUsd ?? null,
      actor ?? null,
      outputSchemaRetries,
      keyScope,
      body.origin ? JSON.stringify(body.origin) : null,
      outcome ? JSON.stringify({ ...outcome, evaluations: [] }) : null,
      sessionBudgetUsd ?? null,
      body.supersedeInputs !== false ? 1 : 0,
      verify ? JSON.stringify(verify) : null,
    );
    if (body.channelWatch) {
      if (body.channelWatch.tenantId !== cfg.tenantId) throw new ApiError(403, "forbidden", "A channel may only watch its own tenant's runs");
      t.mayHaveChannelWatches = true;
      t.ctx.storage.sql.exec(
        `INSERT INTO channel_run_watches (run_id, channel_id, tenant_id, created_at, stream) VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(run_id) DO NOTHING`,
        runId, body.channelWatch.channelId, body.channelWatch.tenantId, now, body.channelWatch.stream ? 1 : 0,
      );
    }
    if (notify) registerRunTaskNotify(t, runId, notify.webhook, now);
    if (files.length > 0) {
      t.ctx.storage.sql.exec(
        `INSERT INTO run_files (run_id, files_json) VALUES (?1, ?2)`,
        runId,
        JSON.stringify({ lineage: cfg.lineage, files }),
      );
    }
  });

  broadcastEphemeralEvent(t, runId, "run_queued", {
    runId,
    queueMode: cfg.queue.mode,
  });
  // Allowlisted tenants only (RUN_FOLLOWUP_TENANT_IDS): the runs before this one are classified by what came next.
  if (runFollowupEnabled(t.env, cfg.tenantId)) emitRunFollowups(t, { source: "live" });

  const generation = t.storageGeneration;
  const settlement = wait ? waitForRunSettlement(t, runId) : undefined;
  await t.scheduleNextAlarm();
  if (t.storageGeneration !== generation) {
    if (settlement) return settlement;
    throw new ApiError(409, "agent_deleting", "The agent was deleted while queuing the run");
  }
  t.ctx.waitUntil(t.drainRunQueue());
  return settlement ?? materializeRunRecord(t, runId);
}

/**
 * The oldest queued run that supersedes an open question (`input_required`) of the same actor: one queued while that
 * run was still working, before it asked. Its submit found no question to supersede, and the queue starts no run while
 * a question is open, so it waited for an answer the user, having moved on, never gave (production, Dec 2026: a run
 * superseded by a message, a second message queued while the new run worked, the new run asked again, and neither
 * message was ever answered, across deploys).
 *
 * A row from before `supersedes_inputs` (NULL) counts only with the question's own actor and queued after that run
 * started: scheduled runs, which never supersede, have no actor.
 */
export function queuedRunSupersedingInput(t: Agent): { runId: string; actor: string | null } | null {
  const row = t.ctx.storage.sql
    .exec<{ id: string; actor: string | null }>(
      `SELECT q.id, q.actor FROM runs q
         WHERE q.status = 'queued'
           AND (q.admission_state IS NULL OR q.admission_state = 'admitted')
           AND EXISTS (
             SELECT 1 FROM runs r WHERE r.status = 'input_required' AND r.batched_into IS NULL AND (
               (q.supersedes_inputs = 1 AND (q.actor IS NULL OR r.actor IS NULL OR q.actor = r.actor))
               OR (q.supersedes_inputs IS NULL AND q.actor IS NOT NULL AND q.actor = r.actor AND q.started_at >= r.started_at)))
         ORDER BY q.started_at ASC, q.rowid ASC LIMIT 1`,
    )
    .toArray()[0];
  return row ? { runId: row.id, actor: row.actor } : null;
}

/** Supersede the questions a queued run would have superseded at its submit, as `startRun` does. False: none left. */
async function supersedeInputsFor(t: Agent, queued: { runId: string; actor: string | null }): Promise<boolean> {
  const closedIds = await t.ensurePiEngine().supersedePendingInputRuns(queued.actor ?? undefined);
  console.warn({
    message: "Queued run superseded an open question",
    event: "queued_run_superseded_input",
    agentId: t.readConfigOrNull()?.id,
    runId: queued.runId,
    closedRunIds: closedIds,
  });
  for (const closedId of closedIds) {
    const followers = followerIdsFor(t, closedId);
    if (followers.length > 0) {
      finalizeFollowers(t, materializeRunRecord(t, closedId), followers);
      for (const fid of followers) notifyRunWaiters(t, fid);
    }
  }
  return closedIds.length > 0;
}

export async function drainRunQueue(t: Agent): Promise<void> {
  if (t.destroying || !t.sqlReady || t.queueDrain || t.activeRunId) return;
  const drain = (async () => {
    while (!t.destroying && t.sqlReady) {
      const openRun = t.ctx.storage.sql
        .exec<{ status: string }>(
          `SELECT status FROM runs WHERE status IN ('running', 'input_required') AND batched_into IS NULL LIMIT 1`,
        )
        .toArray()[0];
      if (openRun) {
        if (openRun.status === "input_required") {
          // A message queued while the run was working, which then asked a question: had the message arrived after the
          // question it would have superseded it at submit. It does so now, so it never waits on the answer forever.
          const superseding = queuedRunSupersedingInput(t);
          if (superseding && (await supersedeInputsFor(t, superseding))) continue;
        }
        if (openRun.status === "running" && !t.activeRunId) await t.ensurePiEngine().ensureStarted();
        break;
      }

      const cfg = t.readConfigOrNull();
      if (!cfg) break;

      // Read only on an agent that holds async tool call rows: otherwise the column is a constant.
      const asyncRunsSql = asyncCallsExist(t)
        ? `(idempotency_key LIKE '${DELIVERY_KEY_PREFIX}%' OR EXISTS (SELECT 1 FROM async_tool_calls a WHERE a.delivery_key = '${RUN_KEY_PREFIX}' || runs.id))`
        : "0";
      const readQueued = () =>
        t.ctx.storage.sql
          .exec<{
            id: string;
            prompt: string;
            output_schema_json: string | null;
            max_steps: number;
            billing_key_scope: string | null;
            spend_limit_usd: number | null;
            actor: string | null;
            has_outcome: number;
            has_verify: number;
            admission_state: string | null;
            has_async: number;
          }>(
            `SELECT id, prompt, output_schema_json, max_steps, spend_limit_usd, actor, billing_key_scope, outcome_json IS NOT NULL AS has_outcome, verify_json IS NOT NULL AS has_verify, admission_state, ${asyncRunsSql} AS has_async FROM runs WHERE status = 'queued' AND (admission_state IS NULL OR admission_state = 'admitted') ORDER BY started_at ASC`,
          )
          .toArray();
      let queued = readQueued();
      if (queued.length === 0) break;

      // A run that carries async tool results (agent/async-tools.ts) is never batched: its results come before any
      // user text, and its own submission marks them delivered.
      const canBatch = (run: (typeof queued)[number]) =>
        run.spend_limit_usd === null && run.actor === null && !run.has_outcome && !run.has_verify && !run.has_async;
      if (canBatch(queued[0]!) && cfg.queue.mode === "batch" && cfg.queue.windowMs > 0) {
        await new Promise((r) => setTimeout(r, Math.min(cfg.queue.windowMs, 5_000)));
        if (t.destroying || !t.sqlReady) break;
        queued = readQueued();
        if (queued.length === 0) break;
      }

      const primary = queued[0]!;
      const firstIndividual = queued.findIndex((run) => !canBatch(run) || run.billing_key_scope !== primary.billing_key_scope);
      const joining =
        cfg.queue.mode === "batch" && firstIndividual !== 0
          ? queued.slice(1, firstIndividual === -1 ? undefined : firstIndividual)
          : [];

      if (joining.length > 0) {
        for (const f of joining) {
          const followerHints = t.preRunHints.get(f.id);
          if (followerHints) {
            t.preRunHints.delete(f.id);
            releaseUnusedPreacquiredHint(t, cfg.tenantId, followerHints);
          } else if (f.admission_state === "admitted") {
            // AgentDO may have restarted between admitQueuedRun and drainRunQueue, wiping in-memory preRunHints.
            // Release the durable TenantDO lease unconditionally so the follower's slot never leaks for 600 s.
            releaseUnusedPreacquiredHint(t, cfg.tenantId, { runId: f.id, preacquiredSlot: true });
          }
        }
        t.ctx.storage.transactionSync(() => {
          for (const f of joining) {
            t.ctx.storage.sql.exec(
              `UPDATE runs SET status = 'running', batched_into = ?1, admission_state = NULL WHERE id = ?2`,
              primary.id,
              f.id,
            );
          }
        });
      }
      // The batch is what is stored, not what this isolate gathered (#1444): a leader still queued after a restart
      // (one during its slot acquisition) keeps the followers assigned to it then, with their prompts and files.
      const followers = t.ctx.storage.sql
        .exec<{ id: string; prompt: string }>(
          `SELECT id, prompt FROM runs WHERE batched_into = ?1 AND status = 'running' AND coalesce(while_running, '') <> 'steer' ORDER BY started_at ASC, rowid ASC`,
          primary.id,
        )
        .toArray();

      const combinedPrompt =
        followers.length > 0
          ? [primary.prompt, ...followers.map((f) => f.prompt)].join("\n\n")
          : primary.prompt;

      await t.executeSingleRunWithLease(
        primary.id,
        combinedPrompt,
        primary.output_schema_json
          ? (JSON.parse(primary.output_schema_json) as Record<string, unknown>)
          : null,
        primary.max_steps,
        primary.billing_key_scope,
        followers.map((f) => f.id),
      );
    }
  })();
  t.queueDrain = drain;
  try {
    await drain;
  } finally {
    t.queueDrain = null;
    if (!t.destroying && t.sqlReady) {
      await t.scheduleNextAlarm().catch(() => {});
    }
  }
}

export async function executeSingleRunWithLease(t: Agent, runId: string, prompt: string, outputSchema: Record<string, unknown> | null, maxSteps: number, keyScope: string | null, batchedFollowerIds: string[]): Promise<void> {
  const cfg = t.requireConfig();
  const tenantStub = getTenantStub(t.env, cfg.tenantId);

  let slotAcquired = false;
  let parked = false;
  // Sync mounted memory stores (including /workspace/MEMORY.md view) before the turn starts when mounts exist.
  if (readMemoryMounts(t)) {
    await t.syncMemoryMounts("turn_start");
  }
  t.activeRunId = runId;
  let hints = t.preRunHints.get(runId);
  t.preRunHints.delete(runId);

  try {
    slotAcquired = hints?.preacquiredSlot ?? false;
    if (!slotAcquired || hints?.refreshSlot) {
      try {
        const slot = hints?.refreshSlot
          ? await tenantStub.acquireSlot(runId, cfg.id, undefined, { keyScope })
          : await tenantStub.acquireSlot(runId, cfg.id);
        hints = {
          ...hints,
          defaultModel: slot.defaultModel,
          prefetchedBalanceUsd: slot.balanceUsd,
          prefetchedProvider: slot.prefetchedProvider ?? hints?.prefetchedProvider,
          activeBusyAgents: slot.active,
        };
        slotAcquired = true;
      } catch (error) {
        if (!slotAcquired || extractApiError(error)?.status !== 429) throw error;
        // This turn was admitted before it queued. Its lease can expire while waiting.
        hints = undefined;
      }
    }

    const files: Array<{ lineage: string; file: RunFile }> = [];
    for (const id of [runId, ...batchedFollowerIds]) {
      const row = t.ctx.storage.sql
        .exec<{ files_json: string }>(`SELECT files_json FROM run_files WHERE run_id = ?1`, id)
        .toArray()[0];
      if (!row) continue;
      const queued = JSON.parse(row.files_json) as { lineage: string; files: RunFile[] };
      for (const file of queued.files) files.push({ lineage: queued.lineage, file });
    }

    const handedOffSlot = slotAcquired;
    slotAcquired = false; // Ownership transferred to PiAgentEngine.executeRun
    const result = await t.ensurePiEngine().executeRun({
      runId,
      prompt,
      actor: runActor(t, runId),
      files,
      outputSchema,
      maxSteps: maxSteps > 0 ? maxSteps : undefined,
      spendLimitUsd: runSpendLimit(t, runId),
      outputSchemaRetries: runOutputSchemaRetries(t, runId),
      keyScope,
      hints,
      slotAcquired: handedOffSlot,
    });
    parked = result.parked;
    if (parked) {
      // Run parked (delegate, webhook, client tool, or retry sleep) and unpinned the isolate.
      // `onRunSettled` will finalize followers and re-drain the queue later.
      return;
    }

    finalizeFollowers(t, result.record, batchedFollowerIds);
  } catch (err) {
    if (slotAcquired) {
      await tenantStub.releaseSlot(runId).catch((releaseErr: unknown) => {
        console.warn("concurrency slot release failed", runId, releaseErr instanceof Error ? releaseErr.message : String(releaseErr));
      });
    }
    const apiErr = extractApiError(err);
    const code = apiErr ? apiErr.code : "run_failed";
    const message = apiErr ? apiErr.message : err instanceof Error ? err.message : String(err);
    let didFinish = false;
    t.ctx.storage.transactionSync(() => {
      closeRunAgentSegmentSql(t.ctx.storage.sql, runId);
      const updated = t.ctx.storage.sql.exec(
        `UPDATE runs SET status = 'failed', error_json = ?1, ended_at = ?2
           WHERE id = ?3 AND status IN ('queued', 'running')`,
        JSON.stringify({ code, message }),
        Date.now(),
        runId,
      );
      if (updated.rowsWritten > 0) {
        didFinish = true;
        // executeRun handles its own errors (and releases only before its submit): this one ended the run before
        // pi had its prompt.
        if (asyncCallsExist(t)) releaseRunKeys(t.ctx.storage.sql, runId);
        t.recordAndBroadcastEvent(runId, "run_failed", { runId, error: { code, message } });
      }
    });
    if (didFinish) t.recordTerminalRunAnalytics(runId, hints?.defaultModel);
    const failedRecord = materializeRunRecord(t, runId);
    finalizeFollowers(t, failedRecord, batchedFollowerIds);
  } finally {
    if (!parked) {
      if (t.activeRunId === runId) {
        t.activeRunId = null;
      }
      notifyRunWaiters(t, runId);
      for (const fid of batchedFollowerIds) {
        notifyRunWaiters(t, fid);
      }
    }
  }
}

export function logRunLifecycle(t: Agent, runId: string, event: string, code?: string): void {
  const fields = { event, runId, agentId: t.readConfigOrNull()?.id, code };
  if (event === "run_failed" && !EXPECTED_RUN_FAILURES.has(code ?? "")) {
    console.error({ message: "Agent turn failed", ...fields });
  } else {
    console.info({ message: "Agent turn lifecycle", ...fields });
  }
}

export function watchableRuns(t: Agent, now = Date.now()): Array<{ id: string; status: string; started_at: number }> {
  return readWatchableRuns(t.ctx.storage.sql, parkedWaitsExist(t), now - PARK_WATCH_GRACE_MS, true);
}

const TERMINAL_RUN_REPORT_EVENTS = new Set(["run_completed", "run_failed", "run_cancelled"]);

/** The newest timestamp pi wrote (an entry or a task update), from its tables. */
function readPiProgressAtSql(t: Agent): number {
  const sql = t.ctx.storage.sql;
  const tables = new Set(
    sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('pi_entries', 'pi_tasks')")
      .toArray()
      .map((r) => r.name),
  );
  const entriesTs = tables.has("pi_entries")
    ? sql
        .exec<{ ts: number | null }>(
          "SELECT MAX(COALESCE(CAST(json_extract(record, '$.model[0].timestamp') AS INTEGER), CAST(json_extract(record, '$.timestamp') AS INTEGER), 0)) AS ts FROM pi_entries",
        )
        .one().ts ?? 0
    : 0;
  const tasksTs = tables.has("pi_tasks")
    ? sql
        .exec<{ ts: number | null }>(
          "SELECT MAX(MAX(COALESCE(CAST(json_extract(record, '$.startedAt') AS INTEGER), 0), COALESCE(CAST(json_extract(record, '$.updatedAt') AS INTEGER), 0))) AS ts FROM pi_tasks",
        )
        .one().ts ?? 0
    : 0;
  return Math.max(entriesTs, tasksTs);
}

/** When a run last made progress: its newest event, activity this isolate saw, or (running, quiet) pi's newest write. */
function runLastProgressAt(t: Agent, run: { id: string; status: string; started_at: number }, now: number, readPiProgressAt: () => number): number {
  const lastEvent = t.ctx.storage.sql
    .exec<{ created_at: number }>(
      "SELECT created_at FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT 1",
      run.id,
    )
    .toArray()[0];
  let lastAt = Math.max(lastEvent?.created_at ?? run.started_at, t.lastRunActivityAt.get(run.id) ?? 0);
  if (run.status === "running" && now - lastAt >= RUN_STALL_AFTER_MS) {
    lastAt = Math.max(lastAt, readPiProgressAt());
  }
  return lastAt;
}

function hasActiveParkOrPendingInput(t: Agent, runId: string, now: number): boolean {
  const sql = t.ctx.storage.sql;
  if (
    parkedWaitsExist(t) &&
    sql
      .exec(
        "SELECT 1 FROM parked_waits WHERE run_id = ?1 AND until_at > ?2 LIMIT 1",
        runId,
        now - PARK_WATCH_GRACE_MS,
      )
      .toArray().length > 0
  ) {
    return true;
  }
  return (
    sql
      .exec(
        "SELECT 1 FROM inputs WHERE run_id = ?1 AND status = 'pending' AND expires_at > ?2 LIMIT 1",
        runId,
        now - PARK_WATCH_GRACE_MS,
      )
      .toArray().length > 0
  );
}

export function reportStalledRuns(t: Agent, now: number): void {
  const sql = t.ctx.storage.sql;
  const watchable = watchableRuns(t, now);
  if (!watchable.some((run) => now - run.started_at >= RUN_STALL_AFTER_MS)) return;

  let piProgressAt: number | undefined;
  const readPiProgressAt = (): number => (piProgressAt ??= readPiProgressAtSql(t));

  const lastProgressAtFor = (run: { id: string; status: string; started_at: number }): number =>
    runLastProgressAt(t, run, now, readPiProgressAt);

  const hasOldQueued = watchable.some((r) => r.status === "queued" && now - r.started_at >= RUN_STALL_AFTER_MS);
  const runningPrimary = hasOldQueued
    ? sql
        .exec<{ id: string; started_at: number }>(
          "SELECT id, started_at FROM runs WHERE status = 'running' AND batched_into IS NULL ORDER BY started_at LIMIT 1",
        )
        .toArray()[0]
    : undefined;
  const runningProgress =
    runningPrimary && now - runningPrimary.started_at >= RUN_STALL_AFTER_MS
      ? hasActiveParkOrPendingInput(t, runningPrimary.id, now)
        ? now
        : lastProgressAtFor({ ...runningPrimary, status: "running" })
      : runningPrimary?.started_at ?? 0;
  const activeRunningHealthy = Boolean(runningPrimary && now - runningProgress < RUN_STALL_AFTER_MS);

  for (const run of watchable) {
    if (run.status === "queued" && activeRunningHealthy) continue;
    if (now - run.started_at < RUN_STALL_AFTER_MS) continue;
    if (run.status === "running" && hasActiveParkOrPendingInput(t, run.id, now)) continue;
    const lastProgressAt = run.id === runningPrimary?.id ? runningProgress : lastProgressAtFor(run);
    if (now - lastProgressAt < RUN_STALL_AFTER_MS) continue;
    const key = `last_stall_${run.status}`;
    const marker = `${run.id}:${lastProgressAt}`;
    const previous = sql.exec<{ v: string }>("SELECT v FROM runtime_kv WHERE k = ?", key).toArray()[0];
    if (previous?.v === marker) continue;
    console.error({
      message: "Agent turn stalled",
      event: "run_stalled",
      agentId: t.requireConfig().id,
      runId: run.id,
      status: run.status,
      ageMs: now - run.started_at,
      noProgressMs: now - lastProgressAt,
    });
    sql.exec("INSERT OR REPLACE INTO runtime_kv (k, v) VALUES (?, ?)", key, marker);
  }
}

/**
 * A running run with no progress for this long is failed (`run_stalled`). Above every bounded unparked wait a healthy
 * run has without an event, an entry or a task update (such as a command's 19.5 min lease or an explicit `// @options`
 * 15 min codemode cap). Parked waits (delegation, webhooks, client tools, including parked codemode scripts) and
 * questions are never counted as stalled.
 */
export const STALLED_RUN_FAIL_AFTER_MS = 25 * 60_000;

/**
 * Backstop for runs and queues that stopped moving, run by the periodic tick. Each case ends in a drain or an error on
 * the run, never in a silent skip:
 * - a question with a queued message that supersedes it: the drain supersedes it (`queuedRunSupersedingInput`);
 * - this isolate's active run id names a run that is no longer open: the id is cleared and the queue drains;
 * - the oldest running run made no progress for `STALLED_RUN_FAIL_AFTER_MS`: it fails with `run_stalled`, pi's work for
 *   it is aborted, and the queue drains (production, Dec 2026: runs that started and never ended, across deploys).
 * Returns the run it failed, if any.
 */
export async function unstickRunQueue(t: Agent, now: number): Promise<string | null> {
  if (t.destroying || !t.sqlReady) return null;
  const sql = t.ctx.storage.sql;
  if (t.activeRunId) {
    const open = sql
      .exec("SELECT 1 FROM runs WHERE id = ?1 AND status IN ('queued', 'running')", t.activeRunId)
      .toArray().length > 0;
    if (!open) {
      console.error({ message: "Active run id named a finished run; cleared", event: "run_queue_unstuck", reason: "stale_active_run", agentId: t.readConfigOrNull()?.id, runId: t.activeRunId });
      t.activeRunId = null;
    }
  }
  if (queuedRunSupersedingInput(t)) {
    t.ctx.waitUntil(t.drainRunQueue());
    return null;
  }
  const running = sql
    .exec<{ id: string; status: string; started_at: number }>(
      "SELECT id, status, started_at FROM runs WHERE status = 'running' AND batched_into IS NULL ORDER BY started_at LIMIT 1",
    )
    .toArray()[0];
  if (!running || now - running.started_at < STALLED_RUN_FAIL_AFTER_MS) return null;
  if (hasActiveParkOrPendingInput(t, running.id, now)) {
    return null;
  }
  const lastProgressAt = runLastProgressAt(t, running, now, () => readPiProgressAtSql(t));
  if (now - lastProgressAt < STALLED_RUN_FAIL_AFTER_MS) return null;
  const fields = { agentId: t.readConfigOrNull()?.id, runId: running.id, noProgressMs: now - lastProgressAt };
  // Aborting ends every open run; an open question beside it (another actor's) is left to its answer, and reported.
  if (sql.exec("SELECT 1 FROM runs WHERE status = 'input_required' AND batched_into IS NULL LIMIT 1").toArray().length > 0) {
    console.error({ message: "Stalled run left open beside a question", event: "run_queue_stuck", reason: "stalled_run_beside_question", ...fields });
    return null;
  }
  const minutes = Math.round((now - lastProgressAt) / 60_000);
  console.error({ message: "Stalled run failed so the agent can move on", event: "run_queue_unstuck", reason: "stalled_run", ...fields });
  await abortRuns(t, {
    keepQueued: true,
    failWith: {
      code: "run_stalled",
      message: `The run made no progress for ${minutes} minutes and was stopped. Send the message again to retry.`,
    },
  });
  return running.id;
}

export function queueRunReport(t: Agent, runId: string, seq: number, event: string, at: number, error: unknown): void {
  if (!enqueueRunReport(t.ctx.storage.sql, runId, seq, event, at, error)) return;
  t.firstRunReportSeq ??= seq;
  // Terminal reports for a run holding a concurrency slot piggyback on TenantDO.releaseSlot().
  if (TERMINAL_RUN_REPORT_EVENTS.has(event) && t.piEngine?.willPiggybackSlotRelease?.(runId)) return;
  // The event can be inside transactionSync. Pre-arm the alarm on the next tick before reading the
  // committed outbox so eviction mid-flush does not strand the report unarmed.
  t.ctx.waitUntil(
    Promise.resolve().then(async () => {
      if (!t.destroying && t.sqlReady) {
        const now = Date.now();
        const activeWake = t.alarmJobs?.get(PI_ACTIVE_JOB);
        const periodic = t.alarmJobs?.get("camelrun:periodic");
        const hasNearAlarm =
          Boolean(activeWake) ||
          (periodic !== undefined && periodic.time > now && periodic.time <= now + DEFAULT_OUTBOX_CLAIM_MS);
        if (hasNearAlarm) {
          await t.alarmJobs.rearm().catch((err: unknown) => {
            console.error("alarmJobs.rearm failed before run report flush", runId, err instanceof Error ? err.message : String(err));
          });
        } else {
          await t.scheduleNextAlarm().catch((err: unknown) => {
            console.error("scheduleNextAlarm failed before run report flush", runId, err instanceof Error ? err.message : String(err));
          });
        }
      }
      await t.flushRunReports();
    }),
  );
}

export function flushRunReports(t: Agent): Promise<void> {
  if (t.destroying || !t.sqlReady) return Promise.resolve();
  if (t.runReportDrain) {
    t.runReportAgain = true;
    return t.runReportDrain;
  }
  const cfg = t.readConfigOrNull();
  if (!cfg) return Promise.resolve();
  const generation = t.storageGeneration;
  const stopping = () => t.destroying || t.storageGeneration !== generation;
  t.runReportDrain = (async () => {
    try {
      do {
        t.runReportAgain = false;
        const { full, retry } = await deliverRunReports(t.env, t.ctx.storage.sql, cfg, t.firstRunReportSeq, stopping);
        if (stopping()) return;
        // Leave a backlog to the alarm so one batch cannot hold up other periodic jobs. (After a healthy send the
        // alarm may still wake once for the claim it no longer needs: cheaper than re-arming on every send.)
        if (full || retry) await t.scheduleNextAlarm();
      } while (t.runReportAgain && !stopping());
    } finally {
      t.runReportDrain = null;
    }
  })();
  return t.runReportDrain;
}

/**
 * `startRun` for a Managed Agents session with a cumulative budget. The run is queued with what the budget leaves
 * after every run of this agent so far, and keeps the budget: when it starts, `runSpendLimit` takes off what the
 * turns ahead of it spent while it waited (#1439).
 */
export async function startSessionRun(t: Agent, body: StartRunInput, hints: StartRunHints | undefined, sessionBudgetUsd: number): Promise<RunRecord> {
  t.ensureSql();
  if (!Number.isFinite(sessionBudgetUsd) || sessionBudgetUsd < 0) {
    throw new ApiError(400, "invalid_spend_limit", "The session budget must be a finite non-negative amount");
  }
  const spendLimitUsd = Math.max(0, sessionBudgetUsd - lifetimeRunSpendUsd(t));
  return t.startRun({ ...body, spendLimitUsd }, hints, sessionBudgetUsd);
}

/**
 * Answers the pending input of tool call `toolCallId` in one call (the Managed Agents facade's custom tool results and
 * tool confirmations). `expect` says which kind the caller has; a mismatch answers nothing and says why. `refused`
 * is the caller's own validation failure (an oversized result, a bad confirmation), reported in the order the facade
 * checked it when these were separate calls: after "not waiting", and for a result after "not a custom tool".
 */
export async function respondToToolCall(t: Agent, toolCallId: string, expect: "client_result" | "approval", body: { approved?: boolean; answer?: unknown; wait?: boolean; message?: string } | null): Promise<{ ok: true; run: RunRecord } | { ok: false; reason: "not_waiting" | "not_client" | "no_confirmation" | "refused" }> {
  t.ensureSql();
  // An async client tool call (pi/async-tool-calls.ts) has a row, and never an input: answered there, whatever the
  // agent's flag says now.
  const responder = { trusted: true };
  const asyncAnswer = expect === "client_result" ? await respondToAsyncToolCall(t, toolCallId, body, responder) : null;
  if (asyncAnswer) return asyncAnswer;
  const pending = (await t.getRunsWithPendingInputs()).flatMap((r) => r.inputs ?? []);
  const input = pending.find((i) => i.toolCallId === toolCallId && i.status === "pending");
  if (!input && expect === "client_result") {
    // A result for an async call whose `execute` has not run yet. Never while the call waits on an input (its
    // approval): a result comes after its confirmation.
    const early = await respondEarlyToAsyncToolCall(t, toolCallId, body, responder);
    if (early) return early;
  }
  const isClient = (input?.prompt as { clientTool?: unknown } | undefined)?.clientTool === true;
  if (!input) return { ok: false, reason: "not_waiting" };
  if (expect === "client_result" && !isClient) return { ok: false, reason: "not_client" };
  if (!body) return { ok: false, reason: "refused" };
  if (expect === "approval" && (isClient || input.kind !== "approval")) return { ok: false, reason: "no_confirmation" };
  return { ok: true, run: await t.respondToInput(input.id, body, true) };
}

export async function startRun(t: Agent, body: StartRunInput, hints?: StartRunHints, sessionBudgetUsd?: number): Promise<RunRecord> {
  t.ensureSql();
  if (typeof body.prompt !== "string") {
    throw new ApiError(400, "invalid_request", "`prompt` must be a string");
  }
  // A new request lifts the crash-loop seal (queue drains do not): it is the caller's retry.
  t.ensurePiEngine().harness.clearCrashLoop();
  if (body.browserCredentials !== undefined && body.browserCredentials !== null) {
    // Per-run browser tokens: validated, sealed in this object for the run, removed when it ends (browser-session/).
    if (body.whileRunning === "steer") {
      throw new ApiError(400, "invalid_request", "`browserCredentials` belong to a run of their own; they cannot be passed with whileRunning: \"steer\"");
    }
    const creds = parseRunBrowserCredentials(body.browserCredentials, browserLoopbackAllowed(t.env as Env & { BROWSER_ALLOW_LOOPBACK?: string }));
    const runId = hints?.runId ?? randomId("run", 8);
    hints = { ...(hints ?? {}), runId };
    await t.ensurePiEngine().browserSessions().putRunCredentials(runId, creds);
    body = { ...body, browserCredentials: undefined };
  }
  return t.enqueueOrRunPi(body, hints, sessionBudgetUsd);
}

// ---- Delegation: a child run tells the parked parent task when it settles ----

/**
 * `startRun` for a parent agent that parks its tool call on the run. The run always starts without waiting; when it
 * settles (or needs input) this object delivers `ChildRunSettled` to the parent task through the durable outbox in
 * `pi/parent-notify-outbox.ts`. Only callable by a Worker holding the object's stub, never from the HTTP API.
 */
export async function startDelegatedRun(t: Agent, body: StartRunInput, parent: { agentId: string; taskId: number; tenantId: string }): Promise<RunRecord> {
  t.ensureSql();
  const cfg = t.requireConfig();
  if (parent.tenantId !== cfg.tenantId) {
    throw new ApiError(403, "cross_tenant_delegation", "A parent agent may only delegate within its own tenant");
  }
  const rec = await t.startRun({ ...body, wait: false, admission: body.admission ?? "queue" });
  if (!isParentWaitSettled(rec.status)) watchRunForParent(t, rec.id, parent, cfg.tenantId);
  return rec;
}

export async function appendPassiveNote(t: Agent, text: string, meta?: Record<string, unknown>): Promise<{ ok: true }> {
  t.ensureSql();
  t.requireConfig();
  await t.ensurePiEngine().appendPassiveNote(text, meta);
  return { ok: true };
}

export async function getRun(t: Agent, runId: string, byIdempotencyKey = false): Promise<RunRecord> {
  t.ensureSql();
  let targetId = runId;
  if (byIdempotencyKey) {
    const row = t.ctx.storage.sql
      .exec<{ id: string }>("SELECT id FROM runs WHERE idempotency_key = ?1", runId)
      .toArray()[0];
    if (!row) throw new ApiError(404, "run_not_found", "No run for that idempotency key");
    targetId = row.id;
  }
  const row = readRunRowOrThrow(t, targetId);
  const cfg = t.requireConfig();
  let queuePosition: number | undefined;
  if (row.status === "queued" && row.admission_state === "waiting_slot") {
    const pos = await withTimeout(
      () => getTenantStub(t.env, cfg.tenantId).getAdmissionQueuePosition(row.id),
      2_000,
      "get admission queue position",
    ).catch(() => null);
    if (pos) queuePosition = pos.queuePosition;
  }
  return materializeRunRecordFromRow(t, row, cfg, undefined, queuePosition);
}

/** What getRunState answers. With `since`: `runs` holds only the window's runs changed since that version (and every
 * open run, whose live text is not in its row), and `ids` the whole window in order, for the caller to merge. */
export interface RunStateRead {
  cursor: number;
  activeRunId: string | null;
  runs: RunRecord[];
  /** This object's run version now, `<generation>:<counter>` (absent from older code: treat the answer as full). */
  version?: string;
  /** With a `since` of this generation: the window's run ids, oldest first, open runs last. */
  ids?: string[];
}

/**
 * Change detection for getRunState's `since`, in memory: each window run's row and inputs as last seen (`sig`) and
 * the counter value when they last differed. Nothing is written to SQLite. A new object (an eviction, a deploy) has a
 * new generation, so a `since` from before it is answered in full. A run whose row is larger than
 * RUN_SIG_MAX_CHARS is not kept and counts as changed on every read (sent, as before).
 */
export interface RunChangeTracker {
  generation: string;
  counter: number;
  runs: Map<string, { sig: string | null; v: number }>;
}

export function newRunChangeTracker(): RunChangeTracker {
  return { generation: crypto.randomUUID().slice(0, 8), counter: 0, runs: new Map() };
}

const RUN_SIG_MAX_CHARS = 32 * 1024;
const OPEN_STATUSES = new Set(["queued", "running", "input_required"]);

/**
 * The run window: the 64 latest ended runs, oldest first, then the open ones. `since` (a `version` this returned
 * before) returns only runs that changed after it: the OpenAI Agents and Managed Agents streams re-read this on every
 * lifecycle event, and shipping, parsing and materializing the whole window each time was most of their cost
 * (docs/perf/worker-profile-2026-12-05.md). Each read still reads every window row and its inputs, and compares them
 * with what this object saw last; only the comparison is new, so the answer is exact whatever code wrote the rows.
 */
export async function getRunState(t: Agent, opts?: { since?: string }): Promise<RunStateRead> {
  t.ensureSql();
  const sql = t.ctx.storage.sql;
  type RunRow = NonNullable<ReturnType<typeof readRunRowOrNull>>;
  const open = sql
    .exec<RunRow>("SELECT * FROM runs WHERE status IN ('queued', 'running', 'input_required') ORDER BY started_at, rowid")
    .toArray();
  const recent = sql
    .exec<RunRow>(
      `SELECT * FROM runs WHERE status IN ('completed', 'failed', 'cancelled')
         ORDER BY started_at DESC, rowid DESC LIMIT 64`,
    )
    .toArray();
  const sqlCursor = sql.exec<{ seq: number }>("SELECT coalesce(max(seq), 0) AS seq FROM events").one().seq;
  const ephemeralCursor = t.ephemeralEvents.length > 0 ? t.ephemeralEvents[t.ephemeralEvents.length - 1]!.seq : 0;
  const cursor = Math.max(sqlCursor, ephemeralCursor);
  const rows = [...recent.reverse(), ...open];
  const inputs = readInputRowsByRun(t, rows.map((row) => row.id));
  const tracker = t.runChanges;
  const seen = new Map<string, { sig: string | null; v: number }>();
  for (const row of rows) {
    const rowInputs = inputs.get(row.id) ?? [];
    let sig: string | null = JSON.stringify(row) + JSON.stringify(rowInputs);
    if (sig.length > RUN_SIG_MAX_CHARS) sig = null;
    const prev = tracker.runs.get(row.id);
    seen.set(row.id, prev && sig !== null && prev.sig === sig ? prev : { sig, v: ++tracker.counter });
  }
  tracker.runs = seen;
  const version = `${tracker.generation}:${tracker.counter}`;
  const [gen, at] = typeof opts?.since === "string" ? opts.since.split(":") : [];
  const sinceCounter = Number(at);
  const delta = gen === tracker.generation && Number.isSafeInteger(sinceCounter);
  const wanted = delta
    ? rows.filter((row) => OPEN_STATUSES.has(row.status) || seen.get(row.id)!.v > sinceCounter)
    : rows;
  let runs: RunRecord[] = [];
  if (wanted.length) {
    const cfg = t.requireConfig();
    const positions = new Map<string, number>();
    const waitingSlotRows = wanted.filter((row) => row.status === "queued" && row.admission_state === "waiting_slot");
    if (waitingSlotRows.length > 0) {
      const tenantStub = getTenantStub(t.env, cfg.tenantId);
      await Promise.all(
        waitingSlotRows.map(async (row) => {
          const pos = await withTimeout(
            () => tenantStub.getAdmissionQueuePosition(row.id),
            2_000,
            "get admission queue position",
          ).catch(() => null);
          if (pos) positions.set(row.id, pos.queuePosition);
        }),
      );
    }
    runs = wanted.map((row) => materializeRunRecordFromRow(t, row, cfg, inputs.get(row.id), positions.get(row.id)));
  }
  return { cursor, activeRunId: reportedActiveRunId(t), runs, version, ...(delta ? { ids: rows.map((row) => row.id) } : {}) };
}

/**
 * The workspace commit each run ended at (`recordRunRepoCommit`, written before the run's terminal status), for the
 * runs that have one. Compatibility layers snapshot a turn's files at it (OpenAI artifacts).
 */
export async function getRunRepoCommits(t: Agent, runIds: string[]): Promise<Record<string, string>> {
  t.ensureSql();
  if (runIds.length === 0) return {};
  const out: Record<string, string> = {};
  const rows = t.ctx.storage.sql
    .exec<{ run_id: string; repo_commit: string }>(
      `SELECT run_id, repo_commit FROM pi_entry_meta
         WHERE run_id IN (SELECT value FROM json_each(?1)) AND repo_commit IS NOT NULL
         ORDER BY entry_id DESC`,
      JSON.stringify(runIds.slice(0, 500)),
    )
    .toArray();
  for (const r of rows) if (!(r.run_id in out)) out[r.run_id] = r.repo_commit;
  return out;
}

export async function getRunsWithPendingInputs(t: Agent): Promise<RunRecord[]> {
  t.ensureSql();
  const rows = t.ctx.storage.sql
    .exec<{ run_id: string }>(
      "SELECT DISTINCT run_id FROM inputs WHERE status = 'pending' AND expires_at > ?1",
      Date.now(),
    )
    .toArray();
  return rows.map((row) => materializeRunRecord(t, row.run_id));
}

export async function abortRuns(t: Agent, body?: { keepQueued?: boolean; supersedeInputs?: boolean; failWith?: { code: string; message: string } }): Promise<{
    aborted: true;
    cancelledRunIds: string[];
  }> {
  t.ensureSql();
  const res = await t.ensurePiEngine().abortRuns(body);
  // A cancelled turn's admission hint goes too; its lease release is an alarm job (SLOT_RELEASE_JOB_FN).
  for (const runId of res.cancelledRunIds) t.preRunHints.delete(runId);
  for (const runId of res.cancelledRunIds) {
    const followers = followerIdsFor(t, runId);
    if (followers.length > 0) {
      finalizeFollowers(t, materializeRunRecord(t, runId), followers);
      for (const fid of followers) notifyRunWaiters(t, fid);
    }
  }
  const hasParentNotifications = parentNotificationsExist(t);
  if (!body?.keepQueued && res.cancelledRunIds.length > 0) {
    const cfg = t.readConfigOrNull();
    if (cfg) {
      const tenantStub = getTenantStub(t.env, cfg.tenantId);
      t.ctx.waitUntil(
        Promise.allSettled(
          res.cancelledRunIds.map(async (runId) => {
            await tenantStub.releaseSlot(runId);
            await t.alarmJobs.cancel(`${SLOT_RELEASE_JOB_FN}:${runId}`).catch(() => {});
          }),
        ),
      );
    }
  }
  if (!t.destroying && (body?.keepQueued || hasParentNotifications)) {
    await t.scheduleNextAlarm().catch((error: unknown) => {
      console.error("scheduleNextAlarm failed in abortRuns", error instanceof Error ? error.message : String(error));
    });
  }
  if (!t.destroying) {
    await t.alarmJobs.rearm().catch((error: unknown) => {
      console.error("alarmJobs.rearm failed in abortRuns", error instanceof Error ? error.message : String(error));
    });
  }
  if (hasParentNotifications) {
    t.ctx.waitUntil(drainParentNotifications(t));
  }
  if (body?.keepQueued && !t.destroying) {
    t.ctx.waitUntil(t.drainRunQueue());
  }
  // Async results whose queued run the abort cancelled go back to waiting for the next run's prompt. After the alarm
  // work above (a batch left claimed is swept by that alarm), and not even awaited on an agent that never had an
  // async call.
  if (!t.destroying && asyncCallsExist(t)) await settleAsyncDeliveries(t, { sweep: false }).catch(() => {});
  return res;
}

export function ensureWatchingActiveRun(t: Agent): void {
  if (t.piEngine?.harness.isOpen()) {
    t.piEngine.ensureWatchingActiveRun();
    return;
  }
  const running = t.ctx.storage.sql.exec(
    `SELECT 1 FROM runs WHERE status = 'running' AND batched_into IS NULL LIMIT 1`,
  ).toArray();
  if (running.length > 0) {
    const engine = t.ensurePiEngine();
    t.ctx.waitUntil(engine.ensureStarted().then(() => engine.ensureWatchingActiveRun()));
  }
}

/**
 * Who may answer an input of a run started with an `actor`: a trusted caller (a tenant credential, or the runtime)
 * that names that actor. Two more for a channel turn (its origin is a channel), recorded as who answered:
 * - the channel itself, for its owner or an `access.approvers` entry. It checks who may answer (`mayAnswer`), then
 *   answers `onBehalfOf` the turn's actor with the responder's own as `actor`. `onBehalfOf` is RPC only.
 * - the account, from the console or the API: a tenant credential that names no actor, recorded as `account`. The
 *   people who write to a channel are not the account's app users, and the customer is never recorded as approving.
 */
export async function respondToInput(t: Agent, inputId: string, body?: { approved?: boolean; answer?: unknown; wait?: boolean; actor?: string; message?: string }, trustedResponder = false, onBehalfOf?: string): Promise<RunRecord> {
  if (t.destroying) {
    throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
  }
  t.ensureSql();
  const rows = t.ctx.storage.sql
    .exec<{
      id: string;
      run_id: string;
      tool_call_id: string;
      kind: "approval" | "question";
      status: string;
      prompt_json: string | null;
      pending_turn_json: string | null;
      expires_at: number;
    }>(
      `SELECT id, run_id, tool_call_id, kind, status, prompt_json, pending_turn_json, expires_at FROM inputs WHERE id = ?1 LIMIT 1`,
      inputId,
    )
    .toArray();

  const inp = rows[0];
  if (!inp) {
    // `POST /v2/agents/:idOrKey/inputs/:toolCallId`: the result of an async client tool call (agent/async-tools.ts)
    // has no input; its tool call id stands in for one.
    const asyncRun = await respondToAsyncInput(t, inputId, body, trustedResponder, onBehalfOf);
    if (asyncRun) return asyncRun;
    throw new ApiError(404, "input_not_found", `Input '${inputId}' not found`);
  }
  const actor = runActor(t, inp.run_id);
  if (actor) {
    const channelTurn = () => runOrigin(t, inp.run_id)?.channel !== undefined;
    const allowed = trustedResponder && (
      body?.actor === actor
      || (onBehalfOf === actor && typeof body?.actor === "string" && channelTurn())
      || (body?.actor === undefined && onBehalfOf === undefined && channelTurn())
    );
    if (!allowed) throw new ApiError(403, "input_actor_mismatch", "Only the run's actor can respond to its inputs");
    if (body?.actor === undefined) body = { ...body, actor: "account" };
  }
  if (inp.status !== "pending") {
    throw new ApiError(
      409,
      "input_already_resolved",
      `Input '${inputId}' is already ${inp.status}`,
    );
  }
  if (inp.expires_at <= Date.now()) {
    t.expirePendingInputRow(inp);
    throw new ApiError(410, "input_expired", `Input '${inputId}' has expired`);
  }

  const work = t.ensurePiEngine().respondToInput(inp, body, trustedResponder);
  t.inputResumeWork = work;
  try {
    return await work;
  } finally {
    if (t.inputResumeWork === work) {
      t.inputResumeWork = null;
    }
  }
}

// ---- Tenant Admission Queue callbacks & per-run cancel ----

/**
 * Called by `TenantDO` when a busy-agent slot has been atomically claimed for `runId`.
 * Idempotent: returns `{ ok: true, status: "already_started" }` if the run already began,
 * or `{ ok: false, reason }` if the agent is deleting or the run was already cancelled/finished.
 */
export async function admitQueuedRun(
  t: Agent,
  runId: string,
  hints?: {
    defaultModel?: string;
    balanceUsd?: number;
    prefetchedProvider?: { model: string; keyScope?: string | null; credentials: ProviderCredentials | null };
  },
): Promise<{ ok: true; status: "started" | "already_started" } | { ok: false; reason: "gone" | "already_terminal" }> {
  if (t.destroying) return { ok: false, reason: "gone" };
  t.ensureSql();
  const cfg = t.readConfigOrNull();
  if (!cfg) return { ok: false, reason: "gone" };

  const row = readRunRowOrNull(t, runId);
  if (!row) return { ok: false, reason: "gone" };
  if (row.status === "completed" || row.status === "failed" || row.status === "cancelled") {
    return { ok: false, reason: "already_terminal" };
  }
  if (row.status === "running" || row.status === "input_required") {
    return { ok: true, status: "already_started" };
  }

  const wasWaiting = row.admission_state === "waiting_slot" || row.admission_state === "enqueuing";
  if (wasWaiting) {
    t.ctx.storage.sql.exec(
      `UPDATE runs SET admission_state = 'admitted' WHERE id = ?1 AND status = 'queued'`,
      runId,
    );
    t.enqueuingRetryState.delete(runId);
    storePreRunHints(
      t,
      cfg,
      runId,
      {
        runId,
        preacquiredSlot: true,
        defaultModel: hints?.defaultModel,
        prefetchedBalanceUsd: hints?.balanceUsd,
        prefetchedProvider: hints?.prefetchedProvider,
      },
      {
        spendLimitUsd: row.spend_limit_usd ?? null,
        actor: row.actor ?? null,
        hasOutcome: row.outcome_json !== null,
        hasVerify: (row.verify_json ?? null) !== null,
      },
    );
  }
  await t.scheduleNextAlarm();
  t.ctx.waitUntil(t.drainRunQueue());
  return { ok: true, status: wasWaiting ? "started" : "already_started" };
}

/**
 * Called by `TenantDO` when a queued run expires (`admission_queue_timeout`) or fails live funding /
 * suspension checks while waiting in the admission queue.
 */
export async function failQueuedRun(
  t: Agent,
  runId: string,
  code: string,
  message: string,
): Promise<{ failed: boolean }> {
  if (t.destroying) return { failed: false };
  t.ensureSql();
  const cfg = t.readConfigOrNull();
  if (!cfg) return { failed: false };

  const now = Date.now();
  let didFinish = false;
  t.ctx.storage.transactionSync(() => {
    const updated = t.ctx.storage.sql.exec(
      `UPDATE runs SET status = 'failed', admission_state = NULL, error_json = ?1, ended_at = ?2
         WHERE id = ?3 AND status = 'queued' AND admission_state IN ('waiting_slot', 'enqueuing')`,
      JSON.stringify({ code, message }),
      now,
      runId,
    );
    if (updated.rowsWritten > 0) {
      didFinish = true;
      if (asyncCallsExist(t)) releaseRunKeys(t.ctx.storage.sql, runId, now);
      t.recordAndBroadcastEvent(runId, "run_failed", { runId, error: { code, message } });
    }
  });
  if (!didFinish) return { failed: false };

  t.preRunHints.delete(runId);
  t.enqueuingRetryState.delete(runId);
  t.recordTerminalRunAnalytics(runId);
  const rec = materializeRunRecord(t, runId);
  const followers = followerIdsFor(t, runId);
  if (followers.length > 0) {
    finalizeFollowers(t, rec, followers);
    for (const fid of followers) notifyRunWaiters(t, fid);
  }
  notifyRunWaiters(t, runId);
  if (parentNotificationsExist(t)) {
    await t.scheduleNextAlarm().catch(() => {});
    t.ctx.waitUntil(drainParentNotifications(t));
  }
  return { failed: true };
}

/**
 * Cancels a single run (`POST /v2/agents/:idOrKey/runs/:runId/cancel`).
 * Works on runs waiting in TenantDO's admission queue, locally queued runs, and active runs.
 */
export async function cancelRun(t: Agent, runId: string): Promise<RunRecord> {
  t.ensureSql();
  const cfg = t.requireConfig();
  const row = readRunRowOrThrow(t, runId);
  if (row.status === "cancelled") {
    return materializeRunRecord(t, runId);
  }
  if (row.status === "completed" || row.status === "failed") {
    throw apiError("run_changed", `Run '${runId}' is already ${row.status}`);
  }
  if (row.status === "running" || row.status === "input_required") {
    await abortRuns(t, { keepQueued: true });
    return materializeRunRecord(t, runId);
  }

  // status === 'queued' (either waiting in TenantDO admission queue or locally queued in AgentDO)
  const now = Date.now();
  const errorObj = { code: "cancelled", message: "Cancelled via cancel" };
  let didCancel = false;
  t.ctx.storage.transactionSync(() => {
    const res = t.ctx.storage.sql.exec(
      `UPDATE runs SET status = 'cancelled', admission_state = NULL, error_json = ?1, ended_at = ?2
         WHERE id = ?3 AND status = 'queued'`,
      JSON.stringify(errorObj),
      now,
      runId,
    );
    if (res.rowsWritten > 0) {
      didCancel = true;
      if (asyncCallsExist(t)) releaseRunKeys(t.ctx.storage.sql, runId, now);
      t.alarmJobs.pushSync({
        id: `${SLOT_RELEASE_JOB_FN}:${runId}`,
        fn: SLOT_RELEASE_JOB_FN,
        time: now,
        payload: { runId },
        retry: "retry",
      });
    }
  });

  if (didCancel) {
    t.preRunHints.delete(runId);
    t.enqueuingRetryState.delete(runId);
    t.recordTerminalRunAnalytics(runId);
    t.recordAndBroadcastEvent(runId, "run_cancelled", { runId });
    notifyRunWaiters(t, runId);
    // Eagerly remove from TenantDO's admission_queue & active_leases; alarm job retries if this fails.
    try {
      await withTimeout(
        () => getTenantStub(t.env, cfg.tenantId).releaseSlot(runId),
        2_000,
        "release cancelled queued run slot",
      );
      await t.alarmJobs.cancel(`${SLOT_RELEASE_JOB_FN}:${runId}`).catch(() => {});
    } catch {
      await t.alarmJobs.rearm().catch(() => {});
    }
    if (parentNotificationsExist(t)) {
      await t.scheduleNextAlarm().catch(() => {});
      t.ctx.waitUntil(drainParentNotifications(t));
    }
  }
  return materializeRunRecord(t, runId);
}

/** Grace window before recovering an `enqueuing` row so in-flight `enqueueOrRunPi` finishes without racing. */
export const ENQUEUING_RECOVERY_GRACE_MS = 5_000;
const ENQUEUING_RETRY_BASE_MS = 5_000;
const ENQUEUING_RETRY_MAX_MS = 300_000;
const ENQUEUING_MAX_RECOVERY_ATTEMPTS = 10;
/** Matches `DEFAULT_MAX_ADMISSION_QUEUE_AGE_MS` in `tenant/admission-queue.ts` without a runtime import cycle. */
const ENQUEUING_MAX_AGE_MS = 60 * 60_000;

/**
 * Earliest timestamp at which an orphaned `admission_state = 'enqueuing'` row is due for recovery
 * (skipping rows currently awaiting `acquireOrEnqueueRun` in this isolate and honoring exponential backoff).
 */
export function nextEnqueuingRecoveryAt(t: Agent, _now = Date.now()): number | null {
  const rows = t.ctx.storage.sql
    .exec<{ id: string; started_at: number }>(
      `SELECT id, started_at FROM runs WHERE status = 'queued' AND admission_state = 'enqueuing' ORDER BY started_at ASC LIMIT 20`,
    )
    .toArray();
  let earliest: number | null = null;
  for (const row of rows) {
    if (t.enqueuingRuns.has(row.id)) continue;
    const retryAt = t.enqueuingRetryState.get(row.id)?.nextRetryAt ?? 0;
    const dueAt = Math.max(Number(row.started_at) + ENQUEUING_RECOVERY_GRACE_MS, retryAt);
    if (earliest === null || dueAt < earliest) earliest = dueAt;
  }
  return earliest;
}

/**
 * Recovery backstop for any run left in `admission_state = 'enqueuing'` if this AgentDO crashed
 * between inserting the row and receiving `TenantDO.acquireOrEnqueueRun`'s reply.
 * Skips in-flight enqueues and rows inside the 5 s grace window, applies exponential backoff on
 * transient 5xx errors, falls back cleanly on `isMissingRpcMethod`, and expires runs past max age/attempts.
 */
export async function recoverEnqueuingRuns(t: Agent, now = Date.now()): Promise<void> {
  if (t.destroying || !t.sqlReady) return;
  const cfg = t.readConfigOrNull();
  if (!cfg) return;
  const rows = t.ctx.storage.sql
    .exec<{
      id: string;
      billing_key_scope: string | null;
      started_at: number;
      spend_limit_usd: number | null;
      actor: string | null;
      has_outcome: number;
      has_verify: number;
    }>(
      `SELECT id, billing_key_scope, started_at, spend_limit_usd, actor,
              outcome_json IS NOT NULL AS has_outcome,
              verify_json IS NOT NULL AS has_verify
         FROM runs
        WHERE status = 'queued' AND admission_state = 'enqueuing'
        ORDER BY started_at ASC LIMIT 20`,
    )
    .toArray();
  if (rows.length === 0) return;

  const tenantStub = getTenantStub(t.env, cfg.tenantId);
  const resolvedCfg = await t.ensurePiEngine().resolveDefaultConfig(cfg).catch(() => cfg);
  for (const row of rows) {
    if (t.destroying) return;
    if (t.enqueuingRuns.has(row.id)) continue;
    const retry = t.enqueuingRetryState.get(row.id);
    const dueAt = Math.max(Number(row.started_at) + ENQUEUING_RECOVERY_GRACE_MS, retry?.nextRetryAt ?? 0);
    if (dueAt > now) continue;

    if (now - Number(row.started_at) >= ENQUEUING_MAX_AGE_MS || (retry?.attempts ?? 0) >= ENQUEUING_MAX_RECOVERY_ATTEMPTS) {
      t.enqueuingRetryState.delete(row.id);
      await failQueuedRun(
        t,
        row.id,
        "admission_queue_timeout",
        "Run exceeded the maximum time allowed to enter the tenant admission queue.",
      );
      continue;
    }

    t.enqueuingRuns.add(row.id);
    try {
      const adm = await tenantStub.acquireOrEnqueueRun({
        runId: row.id,
        agentId: cfg.id,
        keyScope: row.billing_key_scope ?? cfg.keyScope ?? null,
        model: resolvedCfg.model,
        skipAbuseAdmit: false,
      });
      t.enqueuingRetryState.delete(row.id);
      if (adm.status === "cancelled") {
        continue;
      }
      if (adm.status === "admitted") {
        const updated = t.ctx.storage.sql.exec(
          `UPDATE runs SET admission_state = 'admitted', queued_at = NULL
             WHERE id = ?1 AND status = 'queued' AND admission_state = 'enqueuing'`,
          row.id,
        );
        if (updated.rowsWritten === 0) {
          const current = readRunRowOrNull(t, row.id);
          if (!current || current.status === "cancelled" || current.status === "completed" || current.status === "failed") {
            releaseUnusedPreacquiredHint(t, cfg.tenantId, { runId: row.id, preacquiredSlot: true });
          }
          continue;
        }
        storePreRunHints(
          t,
          cfg,
          row.id,
          {
            runId: row.id,
            preacquiredSlot: true,
            defaultModel: adm.defaultModel,
            prefetchedBalanceUsd: adm.balanceUsd,
          },
          {
            spendLimitUsd: row.spend_limit_usd,
            actor: row.actor,
            hasOutcome: Boolean(row.has_outcome),
            hasVerify: Boolean(row.has_verify),
          },
        );
        t.ctx.waitUntil(t.drainRunQueue());
      } else {
        const updated = t.ctx.storage.sql.exec(
          `UPDATE runs SET admission_state = 'waiting_slot', queued_at = ?1
             WHERE id = ?2 AND status = 'queued' AND admission_state = 'enqueuing'`,
          adm.queuedAt,
          row.id,
        );
        if (updated.rowsWritten === 0) {
          const current = readRunRowOrNull(t, row.id);
          if (!current || current.status === "cancelled" || current.status === "completed" || current.status === "failed") {
            releaseUnusedPreacquiredHint(t, cfg.tenantId, { runId: row.id, preacquiredSlot: true });
          }
        }
      }
    } catch (err) {
      if (isMissingRpcMethod(err, "acquireOrEnqueueRun")) {
        t.enqueuingRetryState.delete(row.id);
        const cleared = t.ctx.storage.sql.exec(
          `UPDATE runs SET admission_state = NULL, queued_at = NULL
             WHERE id = ?1 AND status = 'queued' AND admission_state = 'enqueuing'`,
          row.id,
        );
        if (cleared.rowsWritten > 0) {
          t.ctx.waitUntil(t.drainRunQueue());
        }
        continue;
      }
      const api = extractApiError(err);
      if (api && api.status >= 400 && api.status < 500) {
        t.enqueuingRetryState.delete(row.id);
        await failQueuedRun(t, row.id, api.code, api.message);
      } else {
        const attempts = (retry?.attempts ?? 0) + 1;
        if (attempts >= ENQUEUING_MAX_RECOVERY_ATTEMPTS) {
          t.enqueuingRetryState.delete(row.id);
          await failQueuedRun(
            t,
            row.id,
            "admission_queue_timeout",
            "Run could not be admitted to the tenant queue after repeated retries.",
          );
        } else {
          const delayMs = Math.min(ENQUEUING_RETRY_BASE_MS * 2 ** (attempts - 1), ENQUEUING_RETRY_MAX_MS);
          t.enqueuingRetryState.set(row.id, { attempts, nextRetryAt: Date.now() + delayMs });
        }
      }
    } finally {
      t.enqueuingRuns.delete(row.id);
    }
  }
}
