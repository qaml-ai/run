// AgentDO workflows.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import type { Agent } from "./context.ts";
import { randomId } from "../crypto.ts";
import { nextBoundary } from "../lib/alarm-jobs.ts";
import { ApiError } from "../types.ts";
import {
  executeAgentWorkflow,
  WF_MAX_RESUME_ATTEMPTS,
  WF_MAX_WALL_MS,
  type WorkflowExecutionSummary,
  type WorkflowRecord,
  type WorkflowStatus,
} from "../workflows.ts";
import {
  cancelWorkflow as cancelWorkflowCtrl,
  createWorkflowExecutionController,
  listWorkflows as listWorkflowsCtrl,
  parseWorkflowPersistedState,
  resumeIdleWorkflows as resumeIdleWorkflowsCtrl,
  resumeWorkflow as resumeWorkflowCtrl,
  stopAllWorkflows as stopAllWorkflowsCtrl,
  type WorkflowPersistedState,
  type WorkflowStartOptions,
} from "../swarm/workflow-step.ts";
import { normalizeOptionalSpendLimit } from "../swarm/types.ts";
import { trackAuxiliaryWork } from "./maintenance.ts";

export type RunWorkflowBody = WorkflowStartOptions;

/** A stored workflow record (`workflow_runs.record_json`) stays well under the 2 MB DO SQLite row limit. */
export const WORKFLOW_RECORD_MAX_CHARS = 1_000_000;

/**
 * Maximum UTF-8 byte length of a workflow script (`workflow_runs.code`). Kept at 512 KiB so `code` plus
 * `record_json` (capped at `WORKFLOW_RECORD_MAX_CHARS` chars) stays well under the 2 MB DO SQLite row limit.
 */
export const WORKFLOW_CODE_MAX_BYTES = 512 * 1024;

/**
 * Durable recovery alarm job for active workflows. Matches `PI_ACTIVE_INTERVAL_MS` (30 s) so one aligned
 * interval alarm covers both active runs and active workflows, writes its row once on start (zero writes per
 * tick while running), and wakes a fresh isolate automatically after a deploy, eviction, or crash.
 */
export const WORKFLOW_ACTIVE_JOB = "camelrun:workflow_active";
export const WORKFLOW_ACTIVE_FN = "camelrun_workflow_active";
export const WORKFLOW_ACTIVE_INTERVAL_MS = 30_000;

type WorkflowRow = {
  id: string;
  scope: string;
  status: string;
  record_json: string;
  started_at: number;
  code: string | null;
  resume_count: number;
  resumed_at: number | null;
  state_json?: string | null;
};

function normalizeWorkflowRecord(
  raw: WorkflowRecord,
  row?: { resume_count?: number | null; resumed_at?: number | null },
): WorkflowRecord {
  return {
    ...raw,
    resumeCount: typeof raw.resumeCount === "number" ? raw.resumeCount : Number(row?.resume_count ?? 0),
    resumedAt: raw.resumedAt !== undefined ? raw.resumedAt : (row?.resumed_at ?? null),
  };
}

function notifyWorkflowWaiters(t: Agent, workflowId: string, record: WorkflowRecord): void {
  const waiters = t.workflowWaiters?.get(workflowId);
  if (!waiters || waiters.length === 0) return;
  t.workflowWaiters.delete(workflowId);
  for (const w of waiters) w.resolve(record);
}

function rejectWorkflowWaiters(t: Agent, workflowId: string, err: unknown): void {
  const waiters = t.workflowWaiters?.get(workflowId);
  if (!waiters || waiters.length === 0) return;
  t.workflowWaiters.delete(workflowId);
  for (const w of waiters) w.reject(err);
}

/** Reject every `wait: true` caller attached to an active workflow (used when agent deletion starts). */
export function rejectAllWorkflowWaiters(t: Agent, err: unknown): void {
  if (!t.workflowWaiters || t.workflowWaiters.size === 0) return;
  const all = [...t.workflowWaiters.values()];
  t.workflowWaiters.clear();
  for (const list of all) {
    for (const w of list) w.reject(err);
  }
}

function waitForWorkflowSettlement(t: Agent, workflowId: string): Promise<WorkflowRecord> {
  if (t.destroying) {
    return Promise.reject(new ApiError(409, "agent_deleting", "Agent deletion is in progress"));
  }
  const current = readWorkflowRecord(t, workflowId);
  if (!current) {
    return Promise.reject(new ApiError(404, "workflow_not_found", "No workflow with that id on this agent"));
  }
  if (current.status !== "running" && current.status !== "idle") return Promise.resolve(current);
  return new Promise<WorkflowRecord>((resolve, reject) => {
    const list = t.workflowWaiters.get(workflowId) ?? [];
    list.push({ resolve, reject });
    t.workflowWaiters.set(workflowId, list);
  });
}

function hasResumableRunningWorkflows(t: Agent): boolean {
  return (
    t.ctx.storage.sql
      .exec(`SELECT 1 FROM workflow_runs WHERE status = 'running' AND code IS NOT NULL LIMIT 1`)
      .toArray().length > 0
  );
}

function ensureWorkflowActiveJobSync(t: Agent, now: number): void {
  if (t.alarmJobs.get(WORKFLOW_ACTIVE_JOB)) return;
  t.alarmJobs.pushSync({
    id: WORKFLOW_ACTIVE_JOB,
    fn: WORKFLOW_ACTIVE_FN,
    time: nextBoundary(now, WORKFLOW_ACTIVE_INTERVAL_MS),
    intervalMs: WORKFLOW_ACTIVE_INTERVAL_MS,
    retry: "retry",
  });
}

function cancelWorkflowActiveJobIfIdle(t: Agent): void {
  if (t.destroying || hasResumableRunningWorkflows(t)) return;
  if (t.alarmJobs.cancelSync(WORKFLOW_ACTIVE_JOB)) {
    t.ctx.waitUntil(
      t.alarmJobs.rearm().catch((err: unknown) => {
        console.error(
          "workflow recovery alarm cancel rearm failed",
          err instanceof Error ? err.message : String(err),
        );
      }),
    );
  }
}

/**
 * `POST /v2/agents/:id/workflows`. With `wait: false` the workflow starts in the background and the answer is its
 * `running` record, read later with `getWorkflow`; a `running` workflow under the same `idempotencyKey` is returned
 * (or awaited when `wait: true`) instead of starting a second one. Otherwise (the default) the call answers when the
 * script ends, and keeps running in the DO even if the caller's HTTP connection drops.
 */
export async function runWorkflow(t: Agent, body: RunWorkflowBody, insideActiveRun = false): Promise<WorkflowRecord> {
  if (body.wait !== undefined && typeof body.wait !== "boolean") {
    throw new ApiError(400, "invalid_request", "`wait` must be a boolean");
  }
  t.ensureSql();
  const key = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
  if (key) {
    const running = t.ctx.storage.sql
      .exec<{ id: string }>(
        `SELECT id FROM workflow_runs WHERE scope = ?1 AND status IN ('running', 'idle') ORDER BY started_at DESC LIMIT 1`,
        `wf:${key}`,
      )
      .toArray()[0];
    if (running) {
      const existing = readWorkflowRecord(t, running.id);
      if (existing?.status === "running" || existing?.status === "idle") {
        return body.wait === false ? existing : waitForWorkflowSettlement(t, existing.workflowId);
      }
    }
  }
  if (body.wait !== false) {
    const done = t.executeWorkflowInternal(body, insideActiveRun);
    // Detach execution from the inbound HTTP connection so a client disconnect does not abort the workflow.
    t.ctx.waitUntil(done.catch(() => {}));
    return done;
  }
  let started: WorkflowRecord | undefined;
  let alarmArmed: Promise<void> | undefined;
  const done = t.executeWorkflowInternal(body, insideActiveRun, (record, armed) => {
    started = record;
    alarmArmed = armed;
  });
  // Failures are recorded on the workflow's row; keep the DO alive for background work.
  t.ctx.waitUntil(done.catch(() => {}));
  if (!started) {
    // executeWorkflowInternal records the row synchronously before its first await, or throws before it.
    await done;
    throw new ApiError(500, "workflow_not_started", "The workflow did not record a start");
  }
  // Pre-arm the durable recovery alarm before answering 202 so an immediate eviction still wakes and resumes.
  if (alarmArmed) await alarmArmed;
  return started;
}

export async function listWorkflows(t: Agent, opts?: { limit?: number; status?: WorkflowStatus }): Promise<{ workflows: WorkflowRecord[] }> {
  return listWorkflowsCtrl(t, readWorkflowRecord, opts);
}

export async function cancelWorkflow(t: Agent, workflowId: string): Promise<WorkflowRecord> {
  const rec = await cancelWorkflowCtrl(t, workflowId, readWorkflowRecord, writeWorkflowRecord);
  notifyWorkflowWaiters(t, workflowId, rec);
  cancelWorkflowActiveJobIfIdle(t);
  return rec;
}

export function resumeWorkflow(t: Agent, workflowId: string, opts?: { budgetUsd?: number | null }): WorkflowRecord {
  t.ensureSql();
  const inMemory = t.activeWorkflows.has(workflowId);
  if (inMemory) {
    return resumeWorkflowCtrl(t, workflowId, readWorkflowRecord, opts);
  }
  const row = t.ctx.storage.sql
    .exec<WorkflowRow>(`SELECT * FROM workflow_runs WHERE id = ?1`, workflowId)
    .toArray()[0];
  if (!row) {
    throw new ApiError(404, "workflow_not_found", "No workflow with that id on this agent");
  }
  const rec = normalizeWorkflowRecord(JSON.parse(row.record_json) as WorkflowRecord, row);
  if (row.status === "idle" && row.code !== null) {
    const persisted = parseWorkflowPersistedState(row.state_json);
    const nextBudget =
      opts && opts.budgetUsd !== undefined
        ? opts.budgetUsd === null
          ? undefined
          : normalizeOptionalSpendLimit(opts.budgetUsd, "budgetUsd")
        : persisted?.budgetUsd ?? undefined;
    const spent = persisted?.totalCostUsd ?? rec.costUsd ?? 0;
    if (nextBudget === undefined || spent < nextBudget) {
      return resumeWorkflowRow(t, row, rec, { set: true, value: nextBudget });
    }
  }
  return resumeWorkflowCtrl(t, workflowId, readWorkflowRecord, opts);
}

export function resumeIdleWorkflows(t: Agent, newBudgetUsd?: number | null): { resumed: number } {
  const { resumed: liveResumed } = resumeIdleWorkflowsCtrl(t, newBudgetUsd);
  let persistedResumed = 0;
  if (!t.destroying && t.sqlReady && t.readConfigOrNull()) {
    const idleRows = t.ctx.storage.sql
      .exec<WorkflowRow>(
        `SELECT * FROM workflow_runs WHERE status = 'idle' AND code IS NOT NULL ORDER BY started_at ASC`,
      )
      .toArray();
    for (const row of idleRows) {
      if (t.activeWorkflows.has(row.id)) continue;
      const rec = normalizeWorkflowRecord(JSON.parse(row.record_json) as WorkflowRecord, row);
      const persisted = parseWorkflowPersistedState(row.state_json);
      const spent = persisted?.totalCostUsd ?? rec.costUsd ?? 0;
      const currentBudget = persisted?.budgetUsd ?? undefined;
      let nextBudget = currentBudget;
      if (newBudgetUsd === null) {
        nextBudget = undefined;
      } else if (typeof newBudgetUsd === "number" && Number.isFinite(newBudgetUsd)) {
        if (currentBudget === undefined || newBudgetUsd > currentBudget) {
          nextBudget = newBudgetUsd;
        }
      }
      if (nextBudget === undefined || spent < nextBudget) {
        const next = resumeWorkflowRow(t, row, rec, { set: true, value: nextBudget });
        if (next.status === "running") persistedResumed++;
      }
    }
  }
  return { resumed: liveResumed + persistedResumed };
}

export function stopAllWorkflows(t: Agent): number {
  return stopAllWorkflowsCtrl(t);
}

export function hasOpenWorkflows(t: Agent): boolean {
  if (t.activeWorkflows.size > 0) return true;
  t.ensureSql();
  const row = t.ctx.storage.sql
    .exec<{ id: string }>(`SELECT id FROM workflow_runs WHERE status IN ('running', 'idle') LIMIT 1`)
    .toArray()[0];
  if (!row) return false;
  const rec = readWorkflowRecord(t, row.id);
  return rec?.status === "running" || rec?.status === "idle";
}

/** `GET /v2/agents/:id/workflows/:workflowId`: a workflow's record, `running` until its script ends. */
export async function getWorkflow(t: Agent, workflowId: string): Promise<WorkflowRecord> {
  t.ensureSql();
  const record = readWorkflowRecord(t, workflowId);
  if (!record) throw new ApiError(404, "workflow_not_found", "No workflow with that id on this agent");
  return record;
}

export function readWorkflowRecord(t: Agent, workflowId: string): WorkflowRecord | null {
  const row = t.ctx.storage.sql
    .exec<WorkflowRow>(`SELECT * FROM workflow_runs WHERE id = ?1`, workflowId)
    .toArray()[0];
  if (!row) return null;
  const record = normalizeWorkflowRecord(JSON.parse(row.record_json) as WorkflowRecord, row);
  if (row.status === "running" && !t.activeWorkflows.has(workflowId)) {
    return resumeWorkflowRow(t, row, record);
  }
  if (row.status === "idle" && !t.activeWorkflows.has(workflowId) && row.code === null) {
    return resumeWorkflowRow(t, row, record);
  }
  return record;
}

/**
 * Resumes every `running` resumable workflow that is not executing in this isolate (e.g. after a DO restart).
 * Safe to call repeatedly from `alarm()`, `WORKFLOW_ACTIVE_FN`, and cold-start `ensureSql()`.
 */
export function resumeInterruptedWorkflows(t: Agent): number {
  if (t.destroying || !t.sqlReady || !t.readConfigOrNull()) return 0;
  const rows = t.ctx.storage.sql
    .exec<WorkflowRow>(
      `SELECT * FROM workflow_runs WHERE status = 'running' AND code IS NOT NULL ORDER BY started_at ASC`,
    )
    .toArray();
  let resumed = 0;
  for (const row of rows) {
    if (t.activeWorkflows.has(row.id)) continue;
    const record = normalizeWorkflowRecord(JSON.parse(row.record_json) as WorkflowRecord, row);
    const next = resumeWorkflowRow(t, row, record);
    if (next.status === "running") resumed++;
  }
  cancelWorkflowActiveJobIfIdle(t);
  return resumed;
}

function resumeWorkflowRow(
  t: Agent,
  row: WorkflowRow,
  record: WorkflowRecord,
  budgetOverride?: { set: true; value: number | undefined },
): WorkflowRecord {
  if (t.activeWorkflows.has(row.id)) return record;

  // Legacy pre-deploy rows and synchronous in-run `run_workflow` tool calls have no persisted script to resume independently.
  if (row.code === null || t.destroying) {
    const interrupted: WorkflowRecord = {
      ...record,
      status: "failed",
      endedAt: Date.now(),
      error: {
        code: "workflow_interrupted",
        message:
          "The agent restarted while this workflow ran; run it again (with the same idempotencyKey, finished steps replay from the cache)",
      },
    };
    if (!t.destroying) {
      writeWorkflowRecord(t, interrupted, { code: null });
      notifyWorkflowWaiters(t, row.id, interrupted);
      cancelWorkflowActiveJobIfIdle(t);
    }
    return interrupted;
  }

  const persisted = parseWorkflowPersistedState(row.state_json);
  const restoredState: WorkflowPersistedState | null =
    budgetOverride !== undefined
      ? { ...(persisted ?? {}), budgetUsd: budgetOverride.value ?? null }
      : persisted;
  const totalWallMs =
    typeof restoredState?.maxWallMs === "number" && Number.isFinite(restoredState.maxWallMs) && restoredState.maxWallMs > 0
      ? restoredState.maxWallMs
      : WF_MAX_WALL_MS;
  const now = Date.now();
  const remainingWallMs = totalWallMs - (now - row.started_at);
  if (remainingWallMs <= 0) {
    const timedOut: WorkflowRecord = {
      ...record,
      status: "failed",
      endedAt: now,
      error: {
        code: "workflow_failed",
        message: `Workflow time limit: the workflow ran ${totalWallMs / 1000} s, steps included`,
      },
    };
    writeWorkflowRecord(t, timedOut, { code: null });
    notifyWorkflowWaiters(t, row.id, timedOut);
    cancelWorkflowActiveJobIfIdle(t);
    return timedOut;
  }

  const prevResumes = Math.max(record.resumeCount, Number(row.resume_count ?? 0));
  if (prevResumes >= WF_MAX_RESUME_ATTEMPTS) {
    const capped: WorkflowRecord = {
      ...record,
      status: "failed",
      endedAt: now,
      resumeCount: prevResumes,
      error: {
        code: "workflow_resume_limit",
        message: `Workflow stopped after ${WF_MAX_RESUME_ATTEMPTS} automatic resumes: the agent kept restarting while it ran`,
      },
    };
    writeWorkflowRecord(t, capped, { code: null });
    notifyWorkflowWaiters(t, row.id, capped);
    cancelWorkflowActiveJobIfIdle(t);
    return capped;
  }

  const nextResumeCount = prevResumes + 1;
  const resumedRecord: WorkflowRecord = {
    ...record,
    status: "running",
    endedAt: null,
    error: null,
    resumeCount: nextResumeCount,
    resumedAt: now,
  };

  // Validate config and engine before persisting/adding to activeWorkflows so a synchronous throw cannot wedge activeWorkflows.
  const cfg = t.requireConfig();
  const engine = t.ensurePiEngine();

  try {
    t.ctx.storage.transactionSync(() => {
      writeWorkflowRecord(t, resumedRecord, { code: row.code });
      if (restoredState && budgetOverride !== undefined) {
        t.ctx.storage.sql.exec(
          `UPDATE workflow_runs SET state_json = ?1 WHERE id = ?2`,
          JSON.stringify(restoredState),
          row.id,
        );
      }
      ensureWorkflowActiveJobSync(t, now);
    });
  } catch (err) {
    t.alarmJobs.forget();
    throw err;
  }

  const alarmArmed = t.alarmJobs.rearm().catch((err: unknown) => {
    console.error("workflow recovery alarm rearm failed", row.id, err instanceof Error ? err.message : String(err));
  });
  let done: Promise<WorkflowRecord>;
  t.activeWorkflows.add(row.id);
  try {
    done = launchWorkflowAttempt(t, {
      workflowId: row.id,
      scope: row.scope,
      code: row.code,
      insideActiveRun: restoredState?.insideActiveRun === true,
      persistResumable: true,
      startedAt: row.started_at,
      resumeCount: nextResumeCount,
      resumedAt: now,
      runningRecord: resumedRecord,
      maxWallMs: remainingWallMs,
      reportedMaxWallMs: totalWallMs,
      restoredState,
      alarmArmed,
      cfg,
      engine,
    });
  } catch (err) {
    t.activeWorkflows.delete(row.id);
    throw err;
  }
  t.ctx.waitUntil(done.catch(() => {}));
  return resumedRecord;
}

export function writeWorkflowRecord(
  t: Agent,
  record: WorkflowRecord,
  options?: { code?: string | null },
): void {
  let json = JSON.stringify(record);
  let status = record.status;
  if (json.length > WORKFLOW_RECORD_MAX_CHARS) {
    // A DO SQLite row holds at most 2 MB. Keep the record and say what was left out.
    status = "failed";
    json = JSON.stringify({
      ...record,
      result: null,
      output: null,
      logs: [],
      status: "failed",
      error: {
        code: "workflow_result_too_large",
        message: `The workflow's result and logs are ${json.length} characters as JSON; a stored workflow record holds at most ${WORKFLOW_RECORD_MAX_CHARS}. Run it with wait: true to receive the result in the response.`,
      },
    } satisfies WorkflowRecord);
  }
  const keepCode = status === "running" || status === "idle";
  const hasExplicitCode = options !== undefined && "code" in options;
  const code = keepCode ? (options?.code ?? null) : null;
  if (keepCode && !hasExplicitCode) {
    t.ctx.storage.sql.exec(
      `INSERT INTO workflow_runs (id, scope, status, record_json, started_at, ended_at, code, resume_count, resumed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           record_json = excluded.record_json,
           ended_at = excluded.ended_at,
           resume_count = excluded.resume_count,
           resumed_at = excluded.resumed_at`,
      record.workflowId,
      record.scope,
      status,
      json,
      record.startedAt,
      record.endedAt,
      record.resumeCount,
      record.resumedAt,
    );
    return;
  }
  t.ctx.storage.sql.exec(
    `INSERT INTO workflow_runs (id, scope, status, record_json, started_at, ended_at, code, resume_count, resumed_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       ON CONFLICT(id) DO UPDATE SET
         status = excluded.status,
         record_json = excluded.record_json,
         ended_at = excluded.ended_at,
         code = excluded.code,
         resume_count = excluded.resume_count,
         resumed_at = excluded.resumed_at`,
    record.workflowId,
    record.scope,
    status,
    json,
    record.startedAt,
    record.endedAt,
    code,
    record.resumeCount,
    record.resumedAt,
  );
}

export async function executeWorkflowInternal(
  t: Agent,
  body: RunWorkflowBody,
  insideActiveRun: boolean,
  onStarted?: (record: WorkflowRecord, alarmArmed?: Promise<void>) => void,
): Promise<WorkflowRecord> {
  if (t.destroying) {
    throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
  }
  t.ensureSql();
  if (typeof body.code !== "string" || !body.code.trim()) {
    throw new ApiError(400, "invalid_request", "`code` is required");
  }
  const codeBytes = new TextEncoder().encode(body.code).byteLength;
  if (codeBytes > WORKFLOW_CODE_MAX_BYTES) {
    throw new ApiError(
      413,
      "payload_too_large",
      `Workflow script is ${codeBytes} bytes; the maximum is ${WORKFLOW_CODE_MAX_BYTES} bytes`,
    );
  }
  const cfg = t.requireConfig();
  const engine = t.ensurePiEngine();
  const workflowId = randomId("wf", 8);
  const scope = body.idempotencyKey?.trim()
    ? `wf:${body.idempotencyKey.trim()}`
    : `wf:${workflowId}`;
  const startedAt = Date.now();
  let runningRecord: WorkflowRecord = {
    workflowId,
    scope,
    status: "running",
    result: null,
    output: null,
    logs: [],
    stepsExecuted: 0,
    cachedSteps: 0,
    costUsd: 0,
    error: null,
    startedAt,
    endedAt: null,
    resumeCount: 0,
    resumedAt: null,
  };
  const persistResumable = !insideActiveRun || body.wait === false;
  const ctrl = createWorkflowExecutionController(
    t,
    cfg,
    workflowId,
    scope,
    body,
    insideActiveRun,
    (rec) => writeWorkflowRecord(t, rec),
    () => runningRecord,
  );
  runningRecord = {
    ...runningRecord,
    ...(ctrl.name !== undefined ? { name: ctrl.name } : {}),
    ...(ctrl.description !== undefined ? { description: ctrl.description } : {}),
    ...(ctrl.phases.length > 0 ? { phases: [...ctrl.phases] } : {}),
  };

  let alarmArmed: Promise<void> | undefined;
  if (!persistResumable) {
    // Synchronous in-run `run_workflow` tool call: Pi owns turn recovery, so leave `code` null.
    writeWorkflowRecord(t, runningRecord, { code: null });
  } else {
    try {
      t.ctx.storage.transactionSync(() => {
        writeWorkflowRecord(t, runningRecord, { code: body.code });
        ensureWorkflowActiveJobSync(t, startedAt);
      });
    } catch (err) {
      t.alarmJobs.forget();
      throw err;
    }
    alarmArmed = t.alarmJobs.rearm();
  }
  t.activeWorkflows.add(workflowId);
  ctrl.emitStarted();
  try {
    onStarted?.(runningRecord, alarmArmed);
    return launchWorkflowAttempt(t, {
      workflowId,
      scope,
      code: body.code,
      insideActiveRun,
      persistResumable,
      startedAt,
      resumeCount: 0,
      resumedAt: null,
      runningRecord,
      maxWallMs: ctrl.maxWallMs,
      alarmArmed,
      cfg,
      engine,
      ctrl,
    });
  } catch (err) {
    t.activeWorkflows.delete(workflowId);
    throw err;
  }
}

function launchWorkflowAttempt(
  t: Agent,
  params: {
    workflowId: string;
    scope: string;
    code: string;
    insideActiveRun: boolean;
    persistResumable?: boolean;
    startedAt: number;
    resumeCount: number;
    resumedAt: number | null;
    runningRecord: WorkflowRecord;
    maxWallMs: number;
    reportedMaxWallMs?: number;
    restoredState?: WorkflowPersistedState | null;
    alarmArmed?: Promise<void>;
    cfg: ReturnType<Agent["requireConfig"]>;
    engine: ReturnType<Agent["ensurePiEngine"]>;
    ctrl?: ReturnType<typeof createWorkflowExecutionController>;
  },
): Promise<WorkflowRecord> {
  const {
    workflowId,
    scope,
    code,
    insideActiveRun,
    startedAt,
    resumeCount,
    resumedAt,
    maxWallMs,
    reportedMaxWallMs,
    restoredState,
    alarmArmed,
    cfg,
    engine,
  } = params;
  const persistResumable = params.persistResumable ?? !insideActiveRun;
  let runningRecord = params.runningRecord;
  const ctrl =
    params.ctrl ??
    createWorkflowExecutionController(
      t,
      cfg,
      workflowId,
      scope,
      {
        code,
        ...(runningRecord.name !== undefined ? { name: runningRecord.name } : {}),
        ...(runningRecord.description !== undefined ? { description: runningRecord.description } : {}),
        ...(runningRecord.phases && runningRecord.phases.length > 0 ? { phases: runningRecord.phases } : {}),
      },
      insideActiveRun,
      (rec) => writeWorkflowRecord(t, rec),
      () => runningRecord,
      { restoredState, resumeCount },
    );

  const settle = async (summary: WorkflowExecutionSummary): Promise<WorkflowRecord> => {
    const prevStopped = !t.destroying
      ? t.ctx.storage.sql
          .exec<{ status: string; ended_at: number | null }>(`SELECT status, ended_at FROM workflow_runs WHERE id = ?1`, workflowId)
          .toArray()[0]
      : undefined;
    t.activeWorkflows.delete(workflowId);
    const record: WorkflowRecord =
      prevStopped?.status === "stopped"
        ? {
            ...ctrl.enrichSummary(summary),
            status: "stopped",
            error: null,
            startedAt,
            endedAt: prevStopped.ended_at ?? Date.now(),
            resumeCount,
            resumedAt,
          }
        : {
            ...ctrl.enrichSummary(summary),
            startedAt,
            endedAt: Date.now(),
            resumeCount,
            resumedAt,
          };
    await ctrl.flushPendingCleanups();
    if (!t.destroying) {
      writeWorkflowRecord(t, record, { code: null });
      if (persistResumable) cancelWorkflowActiveJobIfIdle(t);
      ctrl.onSettled(record);
      notifyWorkflowWaiters(t, workflowId, record);
    } else {
      ctrl.onSettled(record);
      rejectWorkflowWaiters(t, workflowId, new ApiError(409, "agent_deleting", "Agent deletion is in progress"));
    }
    return record;
  };
  const fail = async (err: unknown): Promise<never> => {
    t.activeWorkflows.delete(workflowId);
    const prevRow = !t.destroying
      ? t.ctx.storage.sql
          .exec<{ status: string; record_json: string }>(`SELECT status, record_json FROM workflow_runs WHERE id = ?1`, workflowId)
          .toArray()[0]
      : undefined;
    const prevRecord = prevRow?.status === "stopped" ? (JSON.parse(prevRow.record_json) as WorkflowRecord) : null;
    const record: WorkflowRecord = prevRecord
      ? {
          ...prevRecord,
          ...(ctrl.phases.length > 0 ? { phases: [...ctrl.phases] } : {}),
          costUsd: ctrl.getTotalCostUsd(),
          status: "stopped",
          error: null,
          endedAt: prevRecord.endedAt ?? Date.now(),
          resumeCount,
          resumedAt,
        }
      : {
          ...runningRecord,
          ...(ctrl.phases.length > 0 ? { phases: [...ctrl.phases] } : {}),
          costUsd: ctrl.getTotalCostUsd(),
          status: "failed",
          endedAt: Date.now(),
          resumeCount,
          resumedAt,
          error: {
            code: err instanceof ApiError ? err.code : "workflow_failed",
            message: err instanceof Error ? err.message : String(err),
          },
        };
    await ctrl.flushPendingCleanups();
    if (!t.destroying) {
      writeWorkflowRecord(t, record, { code: null });
      if (persistResumable) cancelWorkflowActiveJobIfIdle(t);
      ctrl.onFailed(err, record);
      notifyWorkflowWaiters(t, workflowId, record);
    } else {
      ctrl.onFailed(err, record);
      rejectWorkflowWaiters(t, workflowId, new ApiError(409, "agent_deleting", "Agent deletion is in progress"));
    }
    throw err;
  };

  return trackAuxiliaryWork(t, async () => {
    if (alarmArmed) await alarmArmed;
    return executeAgentWorkflow(
      workflowId,
      scope,
      code,
      {
        getCachedStep: (s, k) => {
          const rows = t.ctx.storage.sql
            .exec<{ result_json: string }>(
              `SELECT result_json FROM step_cache WHERE scope = ?1 AND step_key = ?2 LIMIT 1`,
              s,
              k,
            )
            .toArray();
          if (!rows[0]) return undefined;
          return JSON.parse(rows[0].result_json) as unknown;
        },
        putCachedStep: (s, k, v) => {
          t.ctx.storage.sql.exec(
            `INSERT INTO step_cache (scope, step_key, result_json, created_at)
               VALUES (?1, ?2, ?3, ?4)
               ON CONFLICT(scope, step_key) DO UPDATE SET result_json = excluded.result_json`,
            s,
            k,
            JSON.stringify(v ?? null),
            Date.now(),
          );
        },
        deleteCachedStep: (s, k) => {
          t.ctx.storage.sql.exec(
            `DELETE FROM step_cache WHERE scope = ?1 AND step_key = ?2`,
            s,
            k,
          );
        },
        runAgentStep: async (prompt, opts, meta) => {
          if (insideActiveRun) {
            throw new ApiError(
              409,
              "workflow_reentrant_agent",
              "wf.agent() cannot be called from inside an active run on the same agent (would deadlock waiting for the current run). Run the workflow via POST /v2/agents/:id/workflows or delegate to a child agent instead.",
            );
          }
          const run = await t.enqueueOrRunPi(
            {
              prompt,
              wait: true,
              admission: "queue",
              ...(meta ? { idempotencyKey: `wfstep:${meta.idempotencyKey.slice(0, 32)}` } : {}),
              outputSchema:
                opts?.outputSchema && typeof opts.outputSchema === "object"
                  ? (opts.outputSchema as Record<string, unknown>)
                  : null,
            },
            { waitForQueued: true },
          );
          return {
            id: run.id,
            status: run.status,
            text: run.text,
            output: run.output,
          };
        },
        runBashStep: (cmd, opts) => engine.executeBashStep(cmd, opts),
        runCommitStep: (msg) => engine.executeCommitStep(msg),
        runToolStep: (name, args, signal, meta) =>
          engine.executeRegisteredTool(
            name,
            args,
            meta ? `wftool_${meta.idempotencyKey.slice(0, 24)}` : randomId("wftool", 6),
            insideActiveRun,
            signal,
          ),
        ...ctrl.callbacks,
      },
      {
        env: t.env,
        instanceName: resumeCount > 0 ? `${cfg.id}:wf:${workflowId}:r${resumeCount}` : `${cfg.id}:wf:${workflowId}`,
        maxWallMs,
        reportedMaxWallMs: reportedMaxWallMs ?? ctrl.maxWallMs,
        signal: ctrl.signal,
      },
    ).then(settle, fail);
  });
}
