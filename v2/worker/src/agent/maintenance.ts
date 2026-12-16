// AgentDO alarm, alarm jobs, run reports, periodic tasks, dreams and idle compaction.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import type { Agent } from "./context.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { CamelFsClient } from "../camelfs.ts";
import { BROWSER_REAP_JOB } from "../browser-session/engine.ts";
import { takeLegacyAgentsJobs, type AlarmJob, type AlarmJobOutcome } from "../lib/alarm-jobs.ts";
import { parentNotificationDueAt } from "../pi/parent-notify-outbox.ts";
import { SLOT_RELEASE_JOB_FN } from "../pi/agent-engine.ts";
import { delegateSlotsDueAt, VM_ACTIVE_IDLE_KEY } from "../pi/engine-extensions.ts";
import { PI_ACTIVE_INTERVAL_MS, PI_ACTIVE_JOB, PI_WAKE_FN, PiCrashLoopError, PiHarnessHost } from "../pi/harness-host.ts";
import { hasRunningVerification, VERIFY_ACTIVE_FN, VERIFY_ACTIVE_JOB } from "../pi/engine-verify.ts";
import { deliverDueSettlements, closeRunAgentSegmentSql, reconcileUnsettledRuns, settlementDueAt } from "../pi/settlement-outbox.ts";
import { DREAM_SETTLEMENT_JOB, DREAM_SETTLEMENT_JOB_FN, DREAM_STEP_JOB_FN, drainDreamRunnerSettlements, hasActiveDreamJob, readDreamIdleCooldownUntil, runDreamStepJob, startIdleAgentDream } from "./dreams.ts";
import { EVAL_TICK_JOB_FN, runEvalTickAlarm } from "../evals/store.ts";
import { runSwarmCleanupAlarm, runSwarmOutboxAlarm, runSwarmTickAlarm, SWARM_CLEANUP_JOB_FN, SWARM_OUTBOX_JOB_FN, SWARM_TICK_JOB_FN } from "../swarm/batch-engine.ts";
import { prepareScheduledWorkflow } from "./schedules.ts";
import { computeNextScheduleDue } from "../schedules.ts";
import { readAlarmSources } from "./alarm-sources.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { withTimeout } from "../lib/reliable.ts";
import { ApiError, DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS, extractApiError, type AgentConfig } from "../types.ts";
import { INDEX_MODEL_SYNC_FN, MEMORY_SYNC_JOB, PARK_WATCH_GRACE_MS, parkWatchCutoff, RUN_STALL_AFTER_MS, RUN_WATCH_INTERVAL_MS } from "./shared.ts";
import { drainParentNotifications, parentNotificationsExist, parkedWaitsExist } from "./delegation.ts";
import { deliverDueAppWebhooks } from "./delivery.ts";
import { syncIndexedModel } from "./lifecycle.ts";
import { finalizeFollowers, followerIdsFor, materializeRunRecord, nextEnqueuingRecoveryAt, notifyRunWaiters, queuedRunSupersedingInput, recoverEnqueuingRuns, reportStalledRuns, supersedeTickAt, unstickRunQueue, watchableRuns } from "./runs.ts";
import { reportAlarmJobFailure } from "./storage.ts";
import { drainAgentObsRecords, finalizeRunObsRecords, hasObsCapture, OBS_FLUSH_FN, OBS_FLUSH_JOB } from "../observability/call-capture.ts";
import { type RunWorkflowBody, expireDueWorkflowWaits, pollDueMcpTasks, processDueWorkflowCallTimers, resumeInterruptedWorkflows, WF_CALL_TIMER_FN, WORKFLOW_ACTIVE_FN, WORKFLOW_MCP_TASK_POLL_FN, WORKFLOW_WAIT_EXPIRY_FN, WORKFLOW_WAIT_EXPIRY_JOB } from "./workflows.ts";

/**
 * A local tool over the hibernatable WebSocket may run as long as an MCP call. The pending call is
 * in-memory only: an eviction mid-call fails the tool call rather than losing the result silently.
 */
/** A periodic job already due within this of the wanted time is left alone instead of rewritten. */
export const MAINTENANCE_BUSY_RETRY_MS = 60_000;

/**
 * Maintenance jobs whose attempts are counted before they run (AlarmJobs `countAttemptsBeforeRun`): each waits on a
 * model call, so an attempt the platform ends after 15 minutes still counts toward the best-effort drop.
 */
export const COUNTED_ATTEMPT_FNS: ReadonlySet<string> = new Set(["camelrun_dream", "camelrun_idle_compact"]);

/**
 * Keeping a just-used agent resident. The platform evicts an idle Durable Object after about 70-140 s, and bringing
 * it back costs a follow-up run 350-600 ms before any of our code runs (production, 2026-12-04: POST to run_queued
 * 0.48-1.8 s after 150 s idle, 0.12-0.23 s when resident). While the agent's VM stays up after its last command
 * (its active idle timeout, VM_ACTIVE_IDLE_KEY: 300 s for funded accounts), an alarm every KEEP_RESIDENT_TICK_MS keeps
 * the object in memory too, so the next run finds both warm. Never past KEEP_RESIDENT_MAX_MS after the run ended,
 * and not at all when the window is no longer than the platform keeps an object anyway (60 s, new accounts).
 * Cost: duration of a resident object, about $0.0005 per 300 s at 128 MB, at the platform's expense.
 */
export const KEEP_RESIDENT_JOB = "camelrun:keep_resident";
export const KEEP_RESIDENT_FN = "camelrun_keep_resident";
export const KEEP_RESIDENT_TICK_MS = 30_000;
export const KEEP_RESIDENT_MAX_MS = 6 * 60_000;
/** A window at most this long needs no alarm: the platform keeps an idle object at least about this long. */
export const KEEP_RESIDENT_MIN_WINDOW_MS = 60_000;

/** Until when an agent whose run ended at `endedAt` stays resident (null: no need), given its VM's active idle. */
export function keepResidentUntil(endedAt: number, activeIdleS: number | undefined): number | null {
  const windowMs = Math.min((activeIdleS ?? 0) * 1000, KEEP_RESIDENT_MAX_MS);
  return windowMs > KEEP_RESIDENT_MIN_WINDOW_MS ? endedAt + windowMs : null;
}

/** The keep-resident job's outcome at `now`: due again at the next tick, or done (deleted) once the window ends. */
export function keepResidentNext(now: number, payload: unknown): AlarmJobOutcome {
  const p = payload as { until?: unknown; endedAt?: unknown } | undefined;
  if (typeof p?.until !== "number" || typeof p.endedAt !== "number") return;
  const until = Math.min(p.until, p.endedAt + KEEP_RESIDENT_MAX_MS);
  if (now + 1_000 >= until) return;
  return { rescheduleAt: Math.min(now + KEEP_RESIDENT_TICK_MS, until) };
}

/** A run just ended: keep the object resident while its VM stays up (see KEEP_RESIDENT_JOB). Never throws. */
export function scheduleKeepResident(t: Agent, endedAt = Date.now()): void {
  try {
    if (t.destroying || !t.sqlReady) return;
    const until = keepResidentUntil(endedAt, t.ctx.storage.kv.get<number>(VM_ACTIVE_IDLE_KEY));
    if (until === null) return;
    t.alarmJobs.pushSync({
      id: KEEP_RESIDENT_JOB,
      fn: KEEP_RESIDENT_FN,
      time: endedAt + KEEP_RESIDENT_TICK_MS,
      payload: { until, endedAt },
      retry: "best-effort",
    });
    t.ctx.waitUntil(t.alarmJobs.rearm().catch(() => {}));
    console.log(JSON.stringify({ event: "agent_keep_resident", untilMs: until - endedAt }));
  } catch (err) {
    console.warn(JSON.stringify({ event: "agent_keep_resident_failed", error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200) }));
  }
}

export const PERIODIC_JOB_SLACK_MS = 1_000;

/** runtime_kv key set once the `agents` package's `cf_agents_jobs` rows were carried over. */
export const LEGACY_JOBS_MIGRATED_KEY = "alarm_jobs_from_cf_agents";

function payloadSeq(payload: unknown): number | null {
  const seq = (payload as { latestSeq?: unknown } | undefined)?.latestSeq;
  return typeof seq === "number" && Number.isFinite(seq) ? seq : null;
}

function hasCurrentMaintenanceJob(t: Agent, id: string, latestSeq: number, now: number): boolean {
  const existing = t.alarmJobs.get(id);
  if (!existing) return false;
  const existingSeq = payloadSeq(existing.payload);
  return existingSeq !== null ? existingSeq >= latestSeq : existing.time > now;
}

async function idleDreamCandidate(t: Agent, now: number, cfg: AgentConfig) {
  const dream = cfg.dreaming;
  if (!dream?.enabled || !Number.isFinite(dream.idleSeconds) || dream.idleSeconds <= 0) return null;
  if (t.activeRunId || hasActiveDreamJob(t.ctx.storage.sql)) return null;
  const latest = await t.ensurePiEngine().getLatestMessageMeta();
  if (!latest || latest.seq <= t.lastDreamedSeq || hasCurrentMaintenanceJob(t, "camelrun:dream", latest.seq, now)) return null;
  return {
    latestSeq: latest.seq,
    dueAt: Math.max(latest.createdAt + dream.idleSeconds * 1000, readDreamIdleCooldownUntil(t)),
  };
}

async function idleCompactionCandidate(t: Agent, now: number, cfg: AgentConfig) {
  const compact = cfg.compactOnIdle;
  if (!compact?.enabled || compact.idleSeconds <= 0 || t.activeRunId) return null;
  // After eviction only SQL knows pi's root conversation is busy. Settlement schedules the next check.
  if (hasQueuedRun(t) || hasRunningRun(t) || hasInputRequiredRun(t)) return null;
  const state = await t.ensurePiEngine().getIdleCompactionState(cfg);
  if (!state || state.latestSeq <= t.lastIdleCompactedSeq) return null;
  if (hasCurrentMaintenanceJob(t, "camelrun:idle-compact", state.latestSeq, now)) return null;
  return {
    latestAt: state.latestAt,
    latestSeq: state.latestSeq,
    dueAt: state.latestAt + compact.idleSeconds * 1000,
    meetsThreshold: state.activeTokens >= (compact.minTokens ?? DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS),
  };
}

export async function nextPeriodicWorkAt(
  t: Agent,
  now: number,
  cfg: AgentConfig,
  forDueCheck = false,
): Promise<number | null> {
  const sql = t.ctx.storage.sql;
  const candidates: number[] = [];

  // Seven sources in one statement (readAlarmSources); scheduleNextAlarm runs several times per run.
  const due = readAlarmSources(sql);
  if (due.deliveryDue !== null) candidates.push(due.deliveryDue);
  if (due.pendingChannelReplies) candidates.push(now);
  if (due.reportDue !== null) candidates.push(due.reportDue);
  if (due.settlementDue !== null) candidates.push(due.settlementDue);
  // A terminal run with no charge-owed row yet is reconciled by the next tick (each tick stamps a batch).
  if (due.unreconciledRuns) candidates.push(now + 1_000);
  if (due.scheduleDue !== null) candidates.push(due.scheduleDue);
  if (due.vmLeaseDue !== null) candidates.push(due.vmLeaseDue);

  const parentNotifyDue = parentNotificationsExist(t) ? parentNotificationDueAt(sql) : null;
  if (parentNotifyDue !== null) candidates.push(parentNotifyDue);

  const delegateSlotDue = delegateSlotsDueAt(sql, cfg, now);
  if (delegateSlotDue !== null) {
    if (forDueCheck && delegateSlotDue <= now) return now;
    candidates.push(delegateSlotDue);
  }

  // A parked run's watch resumes after its deadline, so a wake that never comes is still reported.
  const parkedDue = parkedWaitsExist(t)
    ? sql
        .exec<{ until_at: number }>(`SELECT until_at FROM parked_waits WHERE until_at > ?1 ORDER BY until_at LIMIT 1`, parkWatchCutoff(now))
        .toArray()[0]?.until_at
    : undefined;
  if (parkedDue !== undefined) candidates.push(parkedDue + PARK_WATCH_GRACE_MS);

  let drainableQueued: boolean | undefined;
  const isDrainableQueued = () => (drainableQueued ??= hasDrainableQueuedRun(t));
  const enqueuingDue = nextEnqueuingRecoveryAt(t, now);

  // A run whose AgentDO crashed in the narrow window before acquireOrEnqueueRun settled: retry after grace/backoff.
  if (enqueuingDue !== null) {
    if (forDueCheck && enqueuingDue <= now) return now;
    candidates.push(enqueuingDue);
  }

  // A queued message that supersedes an open question: the next tick lets it (`unstickRunQueue`). At most once a
  // minute, so a supersede that keeps failing does not spin the alarm.
  if (isDrainableQueued() && queuedRunSupersedingInput(t)) {
    const at = Math.max(now, (supersedeTickAt.get(t) ?? 0) + MAINTENANCE_BUSY_RETRY_MS);
    if (forDueCheck && at <= now) return now;
    candidates.push(at);
  }

  if (forDueCheck) {
    if (watchableRuns(t, now).some((run) => now - run.started_at >= RUN_STALL_AFTER_MS)) return now;
    if (!t.activeRunId && isDrainableQueued() && !hasInputRequiredRun(t)) return now;
  } else if (!t.alarmJobs.get(PI_ACTIVE_JOB) && watchableRuns(t, now).length > 0) {
    // While pi has work, its recovery alarm ticks on boundaries that divide the run watch's minute, so it checks
    // at least as often, and the alarm handler checks for due periodic work on each tick, so the run watch needs
    // no job of its own. When pi goes idle it calls back here, and the watch takes over for a run still open.
    candidates.push((Math.floor(now / RUN_WATCH_INTERVAL_MS) + 1) * RUN_WATCH_INTERVAL_MS);
  }

  const dream = await idleDreamCandidate(t, now, cfg);
  if (dream) candidates.push(dream.dueAt);
  const compact = await idleCompactionCandidate(t, now, cfg);
  if (compact?.meetsThreshold) candidates.push(compact.dueAt);

  // One malformed deadline must not prevent unrelated work from waking the agent.
  const deadlines = candidates.filter(Number.isFinite);
  return deadlines.length > 0 ? Math.min(...deadlines) : null;
}

export async function scheduleNextAlarm(t: Agent): Promise<void> {
  if (t.destroying || !t.sqlReady) return;
  const cfg = t.readConfigOrNull();
  if (!cfg) return;

  const now = Date.now();
  const nextAt = await nextPeriodicWorkAt(t, now, cfg);
  if (t.destroying || !t.sqlReady) return;

  // scheduleNextAlarm runs many times per turn (run start, VM lease save, progress, outbox,
  // run end). Only write when the due time actually moves: a job already due no later than what
  // we need (within a second) fires in time and re-arms itself.
  const existing = t.alarmJobs.get("camelrun:periodic");
  if (nextAt !== null) {
    const earliest = Math.max(now + 250, nextAt);
    // Only a FUTURE row is a valid de-dup target. A row with a past time is the job that is running
    // right now (or about to be deleted on completion), so skipping the push would leave nothing armed.
    // It must also not be EARLIER than needed: a stale early row (its candidate gone) would wake
    // the agent for nothing and break "never earlier than the owed row", so only a row within the
    // slack on either side is left alone.
    if (existing && existing.time > now && Math.abs(existing.time - earliest) <= PERIODIC_JOB_SLACK_MS) return;
    await t.alarmJobs.push({
      id: "camelrun:periodic",
      fn: "camelrun_periodic",
      time: earliest,
      retry: "retry", // settlement delivery, input and run watch: never given up on
    });
  } else if (existing) {
    await t.alarmJobs.cancel("camelrun:periodic");
  }
}

export async function hasDuePeriodicWork(t: Agent, now: number, cfg: AgentConfig): Promise<boolean> {
  const dueAt = await nextPeriodicWorkAt(t, now, cfg, true);
  return dueAt !== null && dueAt <= now;
}

/**
 * Carry over the `agents` package's pending jobs once, then re-arm from camelRun's own table, so a
 * job left by an isolate that died (or by the previous release) fires. Runs on the first SQL use of
 * each isolate.
 */
export function startAlarmJobs(t: Agent): void {
  const sql = t.ctx.storage.sql;
  const migrated = sql
    .exec(`SELECT 1 FROM runtime_kv WHERE k = ?1 LIMIT 1`, LEGACY_JOBS_MIGRATED_KEY)
    .toArray().length > 0;
  if (!migrated) {
    try {
      migrateLegacyJobs(t);
    } catch (error) {
      // Not marked: the next isolate tries again. A stray legacy alarm still runs periodic work.
      console.error("alarm jobs: carrying over cf_agents_jobs failed", error);
    }
  }
  t.ctx.waitUntil(t.alarmJobs.start().catch((error: unknown) => {
    console.error("alarm jobs: re-arm on start failed", error);
  }));
}

/**
 * The previous release scheduled through the `agents` package's `cf_agents_jobs`. Carry its pending
 * rows over once, in one transaction with the marker. The table itself is left in place; see
 * `takeLegacyAgentsJobs`.
 */
export function migrateLegacyJobs(t: Agent): void {
  const sql = t.ctx.storage.sql;
  try {
    t.ctx.storage.transactionSync(() => {
      const legacy = takeLegacyAgentsJobs(sql);
      for (const job of legacy?.host ?? []) {
        const existing = t.alarmJobs.get(job.id);
        // The old rows carry no policy: state it by function here, where the jobs are known.
        const retry = job.fn === "camelrun_dream" || job.fn === "camelrun_idle_compact" ? "best-effort" : "retry";
        if (!existing || existing.time > job.time) t.alarmJobs.pushSync({ ...job, retry });
      }
      // A pending pi wake means pi may have work, perhaps a run cut off by the deploy. Wake it now:
      // the job reopens pi, which recovers and resumes, and then follows pi's own wake.
      if (legacy?.piWakeAt !== undefined && !t.alarmJobs.get(PI_ACTIVE_JOB)) {
        t.alarmJobs.pushSync({
          id: PI_ACTIVE_JOB,
          fn: PI_WAKE_FN,
          time: Math.min(legacy.piWakeAt, Date.now()),
          intervalMs: PI_ACTIVE_INTERVAL_MS,
          retry: "retry",
        });
      }
      sql.exec(`INSERT OR REPLACE INTO runtime_kv (k, v) VALUES (?1, ?2)`, LEGACY_JOBS_MIGRATED_KEY, String(Date.now()));
    });
  } catch (error) {
    t.alarmJobs.forget(); // the rows it cached were rolled back
    throw error;
  }
}

export async function alarm(t: Agent): Promise<void> {
  t.alarmJobs.noteAlarmFired();
  if (t.destroying) return;
  t.ensureSql();
  const cfg = t.readConfigOrNull();
  const generation = t.storageGeneration;
  if (!cfg) {
    // Unconfigured AgentDO (e.g. internal `dream-runner:<tenantId>`): still execute durable alarm jobs and drain settlements.
    await t.alarmJobs.runDue((job) => runAlarmJob(t, job, generation));
    if (t.destroying || t.storageGeneration !== generation) return;
    await deliverDueSettlements(
      t.env,
      t.ctx.storage.sql,
      Date.now(),
      () => t.destroying || t.storageGeneration !== generation,
    );
    if (t.destroying || t.storageGeneration !== generation) return;
    const due = settlementDueAt(t.ctx.storage.sql);
    if (due !== null) {
      await t.alarmJobs.push({
        id: DREAM_SETTLEMENT_JOB,
        fn: DREAM_SETTLEMENT_JOB_FN,
        time: Math.max(Date.now() + 250, due),
        retry: "retry",
      });
    }
    return;
  }

  t.periodicRanInAlarm = false;

  // A run still open in camelRun's tables needs its settlement watcher, which opening the engine
  // re-attaches after an eviction (pi may have finished while no isolate watched it).
  if (
    t.ctx.storage.sql
      .exec(`SELECT 1 FROM runs WHERE status = 'running' AND batched_into IS NULL LIMIT 1`)
      .toArray().length > 0
  ) {
    try {
      await t.ensurePiEngine().ensureStarted();
    } catch (error) {
      if (!(error instanceof PiCrashLoopError)) throw error;
    }
    if (t.destroying || t.storageGeneration !== generation) return;
  }

  // Resume any background workflow cut off by an isolate restart without waiting for the next 30 s tick.
  resumeInterruptedWorkflows(t);
  if (t.destroying || t.storageGeneration !== generation) return;

  const ran = await t.alarmJobs.runDue((job) => runAlarmJob(t, job, generation));
  if (t.destroying || t.storageGeneration !== generation || t.periodicRanInAlarm) return;

  // V2-L75. runDue rearmed any postponed jobs. A parked workflow's durable
  // deadline can precede its cached job. Check idx_wf_waits_due on wake only,
  // without scheduling a second job or repeating a dispatch that just failed.
  const now = Date.now();
  const stray = ran.length === 0 && t.alarmJobs.nextAlarmTime() === null;
  const waitDue = !ran.includes(WORKFLOW_WAIT_EXPIRY_JOB) && t.ctx.storage.sql
    .exec("SELECT 1 FROM workflow_waits WHERE status = 'waiting' AND expires_at <= ?1 LIMIT 1", now)
    .toArray().length > 0;
  if (stray || waitDue || await hasDuePeriodicWork(t, now, cfg)) {
    await t.runPeriodicTasks();
  }
}

/**
 * The crash-loop breaker stopped pi's wake: its recovery died `strikes` times in a row (typically out of
 * memory). Fail the runs pi was working on, and say why.
 */
export async function failRunsForCrashLoop(t: Agent, strikes: number): Promise<void> {
  if (t.destroying) return;
  t.ensureSql();
  const sql = t.ctx.storage.sql;
  const error = {
    code: "recovery_crash_loop",
    message: "The run was stopped: recovering it crashed the agent repeatedly (likely out of memory).",
  };
  const runs = sql
    .exec<{ id: string }>(`SELECT id FROM runs WHERE status IN ('running', 'input_required') AND batched_into IS NULL`)
    .toArray();
  const cfg = t.readConfigOrNull();
  recordCamelRunAnalytics(t.env, {
    event: "pi_recovery_crash_loop",
    tenantId: cfg?.tenantId ?? "",
    agentId: cfg?.id ?? "",
    runId: runs[0]?.id,
    errorCode: error.code,
    errorSummary: `${strikes} consecutive recoveries ended with the isolate dying`,
  });
  let slotReleaseScheduled = false;
  for (const { id } of runs) {
    const now = Date.now();
    let failed: { rowsWritten: number };
    try {
      failed = t.ctx.storage.transactionSync(() => {
        // MONEY: crash-loop failure is a terminal path written as raw SQL: close the open agent-time segment first.
        closeRunAgentSegmentSql(sql, id, now);
        const res = sql.exec(
          `UPDATE runs SET status = 'failed', error_json = ?1, ended_at = ?2 WHERE id = ?3 AND status IN ('running', 'input_required')`,
          JSON.stringify(error),
          now,
          id,
        );
        if (!res.rowsWritten) return res;
        sql.exec(`UPDATE inputs SET status = 'cancelled', pending_turn_json = NULL WHERE run_id = ?1 AND status = 'pending'`, id);
        if (cfg) {
          // Record the concurrency-slot release atomically with the crash-loop failure so it survives eviction
          // and transient TenantDO errors (same durable pattern as abortRuns).
          t.alarmJobs.pushSync({
            id: `${SLOT_RELEASE_JOB_FN}:${id}`,
            fn: SLOT_RELEASE_JOB_FN,
            time: now,
            payload: { runId: id },
            retry: "retry",
          });
        }
        return res;
      });
    } catch (err) {
      t.alarmJobs.forget();
      throw err;
    }
    if (!failed.rowsWritten) continue;
    if (cfg) slotReleaseScheduled = true;
    t.recordAndBroadcastEvent(id, "run_failed", { runId: id, error });
    t.recordTerminalRunAnalytics(id);
    if (cfg) {
      finalizeRunObsRecords(t.ctx.storage.sql, t.env, {
        tenantId: cfg.tenantId,
        agentId: cfg.id,
        runId: id,
        status: "failed",
        errorCode: error.code,
        errorMessage: error.message,
      });
    }
    const rec = materializeRunRecord(t, id);
    const followerIds = followerIdsFor(t, id);
    finalizeFollowers(t, rec, followerIds);
    notifyRunWaiters(t, id);
    for (const fid of followerIds) notifyRunWaiters(t, fid);
  }
  t.activeRunId = null;
  if (slotReleaseScheduled) {
    if (hasObsCapture(t.env)) {
      await t.alarmJobs.push({ id: OBS_FLUSH_JOB, fn: OBS_FLUSH_FN, time: Date.now() }).catch(() => {});
    }
    await t.alarmJobs.rearm();
  }
}

export async function runAlarmJob(t: Agent, job: AlarmJob, generation: number): Promise<AlarmJobOutcome> {
  if (t.destroying || t.storageGeneration !== generation) return "keep";
  t.ensureSql();
  if (PiHarnessHost.owns(job.fn)) {
    const engine = t.ensurePiEngine();
    try {
      await engine.ensureStarted();
      return await engine.harness.dispatch();
    } catch (error) {
      if (error instanceof PiCrashLoopError) return "keep"; // the breaker already stopped the wake
      throw error;
    }
  }
  switch (job.fn) {
    case "camelrun_periodic":
      t.periodicRanInAlarm = true;
      await t.runPeriodicTasks();
      return;
    case "camelrun_dream":
      await t.runDreamJob(job.payload);
      return;
    case DREAM_STEP_JOB_FN:
      return await runDreamStepJob(t, job.payload);
    case DREAM_SETTLEMENT_JOB_FN:
      return await drainDreamRunnerSettlements(t);
    case SWARM_TICK_JOB_FN:
      return await runSwarmTickAlarm(t);
    case EVAL_TICK_JOB_FN:
      return await runEvalTickAlarm(t);
    case SWARM_CLEANUP_JOB_FN:
      await runSwarmCleanupAlarm(t);
      return;
    case SWARM_OUTBOX_JOB_FN:
      return await runSwarmOutboxAlarm(t);
    case "camelrun_idle_compact":
      await t.runIdleCompactionJob(job.payload);
      return;
    case MEMORY_SYNC_JOB:
      // Retried until it lands: a failed sync keeps the turn's writes on the session's branch, and the next try
      // diffs from the same base.
      await t.syncMemoryMounts("turn_end");
      return;
    case SLOT_RELEASE_JOB_FN: {
      const runId = (job.payload as { runId?: unknown } | undefined)?.runId;
      const cfg = t.readConfigOrNull();
      if (typeof runId !== "string" || !cfg) {
        console.error({ message: "Slot release job without a run or config", jobId: job.id });
        return;
      }
      // Idempotent; a failure throws and the job retries.
      await getTenantStub(t.env, cfg.tenantId).releaseSlot(runId);
      return;
    }
    case KEEP_RESIDENT_FN: {
      // The alarm itself keeps this object resident. Its tenant's object is on every run's path too (the run's
      // admission), so it is kept resident with it: a run after 150 s idle otherwise waited 0.1-0.6 s for TenantDO
      // (pilot, 2026-12-04). An older TenantDO without keepAlive, or one that does not answer in time, is skipped.
      const next = keepResidentNext(Date.now(), job.payload);
      const tenantId = t.readConfigOrNull()?.tenantId;
      if (next && tenantId) {
        await withTimeout(() => getTenantStub(t.env, tenantId).keepAlive(), 2_000, "tenant keep-alive").catch(() => {});
      }
      return next;
    }
    case BROWSER_REAP_JOB: {
      // Idle browser sessions close, pending session bills retry (browser-session/manager.ts).
      const next = await t.ensurePiEngine().browserSessions().reap();
      return next !== null ? { rescheduleAt: Math.max(next, Date.now() + 1_000) } : undefined;
    }
    case WORKFLOW_ACTIVE_FN:
      resumeInterruptedWorkflows(t);
      return;
    case WORKFLOW_WAIT_EXPIRY_FN:
      await expireDueWorkflowWaits(t);
      return;
    case WF_CALL_TIMER_FN:
      await processDueWorkflowCallTimers(t);
      return;
    case WORKFLOW_MCP_TASK_POLL_FN:
      await pollDueMcpTasks(t);
      return;
    case VERIFY_ACTIVE_FN:
      if (!hasRunningVerification(t.ctx.storage.sql)) {
        t.alarmJobs.cancelSync(VERIFY_ACTIVE_JOB);
      }
      return;
    case INDEX_MODEL_SYNC_FN: {
      const cfg = t.readConfigOrNull();
      if (!cfg) return;
      await syncIndexedModel(t, cfg);
      const latest = t.readConfigOrNull();
      if (
        latest &&
        latest.updatedAt > cfg.updatedAt &&
        (latest.model !== cfg.model || (latest.keyScope ?? null) !== (cfg.keyScope ?? null))
      ) {
        return { rescheduleAt: Date.now() };
      }
      return;
    }
    case OBS_FLUSH_FN: {
      const cfg = t.readConfigOrNull();
      if (!cfg) return;
      const next = await drainAgentObsRecords({ sql: t.ctx.storage.sql, env: t.env, tenantId: cfg.tenantId });
      return next !== null ? { rescheduleAt: Math.max(next, Date.now() + 1_000) } : undefined;
    }
  }
  console.warn(`alarm job ${job.id}: unknown fn ${job.fn}; dropping it`);
}

export function onAlarmJobDropped(t: Agent, job: AlarmJob, failures: number, error: unknown): void {
  reportAlarmJobFailure(t, "alarm_job_dropped", job, failures, error);
  if (t.destroying) return;
  if (job.id === "camelrun:dream" || job.id === "camelrun:idle-compact") {
    const seq = payloadSeq(job.payload);
    if (seq !== null) {
      setMaintenanceMarker(t, job.id === "camelrun:dream" ? "last_dreamed_seq" : "last_idle_compacted_seq", seq);
    }
  }
}

/**
 * Dream consolidation and idle compaction each make a model call, so they run as their own
 * alarm jobs: the periodic job only decides they are due and pushes them, and returns in
 * milliseconds instead of holding the job slot (and delaying input expiry, VM lease reaping and
 * schedules) for the length of a model call.
 */
export async function pushMaintenanceJob(t: Agent, id: string, fn: string, payload?: unknown, time: number = Date.now()): Promise<void> {
  // A job already deferred into the future (busy retry) must not be pulled back to "now" by the
  // next periodic tick unless a newer sequence superseded it, or a long run would turn the retry into a busy loop.
  const existing = t.alarmJobs.get(id);
  const existingSeq = payloadSeq(existing?.payload);
  const nextSeq = payloadSeq(payload);
  const seqAdvanced = existingSeq !== null && nextSeq !== null && nextSeq > existingSeq;
  if (!seqAdvanced && existing && existing.time > Date.now() && existing.time >= time) return;
  await t.alarmJobs.push({
    id,
    fn,
    time,
    ...(payload !== undefined ? { payload } : {}),
    retry: "best-effort", // dream and idle compaction: a model call that can wait for the next tick
  });
}

export function setMaintenanceMarker(t: Agent, key: "last_dreamed_seq" | "last_idle_compacted_seq", seq: number): void {
  if (key === "last_dreamed_seq") t.lastDreamedSeq = Math.max(t.lastDreamedSeq, seq);
  else t.lastIdleCompactedSeq = Math.max(t.lastIdleCompactedSeq, seq);
  t.ctx.storage.sql.exec(
    `INSERT INTO runtime_kv (k, v) VALUES (?1, ?2)
       ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
    key,
    String(key === "last_dreamed_seq" ? t.lastDreamedSeq : t.lastIdleCompactedSeq),
  );
}

export function hasQueuedRun(t: Agent): boolean {
  return t.ctx.storage.sql.exec(`SELECT 1 FROM runs WHERE status = 'queued' LIMIT 1`).toArray().length > 0;
}

/** True when at least one queued run is locally drainable (not waiting in TenantDO's admission queue). */
export function hasDrainableQueuedRun(t: Agent): boolean {
  return t.ctx.storage.sql
    .exec(`SELECT 1 FROM runs WHERE status = 'queued' AND (admission_state IS NULL OR admission_state = 'admitted') LIMIT 1`)
    .toArray().length > 0;
}

/** A run waiting for an answer (`input_required`). Its pi task stays open, so pi's root conversation is busy. */
export function hasInputRequiredRun(t: Agent): boolean {
  return t.ctx.storage.sql
    .exec(`SELECT 1 FROM runs WHERE status = 'input_required' AND batched_into IS NULL LIMIT 1`)
    .toArray().length > 0;
}

/** A run still `running` in the tables, also one this isolate is not executing (after an eviction pi resumes it). */
export function hasRunningRun(t: Agent): boolean {
  return t.ctx.storage.sql
    .exec(`SELECT 1 FROM runs WHERE status = 'running' AND batched_into IS NULL LIMIT 1`)
    .toArray().length > 0;
}

export function trackAuxiliaryWork<T>(t: Agent, fn: () => Promise<T>): Promise<T> {
  const work = fn();
  const settled = work.catch(() => {});
  t.auxiliaryWork.add(settled);
  void settled.finally(() => {
    t.auxiliaryWork.delete(settled);
  });
  return work;
}

export async function runDreamJob(t: Agent, payload?: unknown): Promise<void> {
  if (t.destroying) return;
  const cfg = t.readConfigOrNull();
  if (!cfg || !cfg.dreaming?.enabled) return;
  if (t.activeRunId || hasQueuedRun(t)) {
    await pushMaintenanceJob(t, "camelrun:dream", "camelrun_dream", payload, Date.now() + MAINTENANCE_BUSY_RETRY_MS);
    return;
  }
  const latest = await t.ensurePiEngine().getLatestMessageMeta();
  if (t.destroying) return;
  const latestSeq = latest?.seq ?? payloadSeq(payload) ?? undefined;
  await trackAuxiliaryWork(t, () => startIdleAgentDream(t, latestSeq));
  if (t.destroying) return;
  await t.scheduleNextAlarm().catch(() => {});
}

export async function runIdleCompactionJob(t: Agent, payload: unknown): Promise<void> {
  if (t.destroying) return;
  const cfg = t.readConfigOrNull();
  if (!cfg || !cfg.compactOnIdle?.enabled) return;
  const p = payload as { latestAt?: unknown; latestSeq?: unknown } | undefined;
  const latestAt = p?.latestAt;
  const latestSeq = p?.latestSeq;
  if (typeof latestAt !== "number" || !Number.isFinite(latestAt)) return;
  if (hasInputRequiredRun(t)) {
    // A run parked on a question holds pi's root conversation: the compaction task would queue behind it and this
    // alarm would wait until the platform ends it (15 min), again on every alarm, for as long as the question is open
    // (production, Nov 30-Dec 7: AgentDOs awake around the clock). The job ends here; the periodic tick schedules
    // it again once the run is answered and ends, since the compacted marker did not move.
    return;
  }
  if (t.activeRunId || hasQueuedRun(t) || hasRunningRun(t)) {
    await pushMaintenanceJob(t, "camelrun:idle-compact", "camelrun_idle_compact", payload, Date.now() + MAINTENANCE_BUSY_RETRY_MS);
    return;
  }
  await trackAuxiliaryWork(t, () => t.ensurePiEngine().runIdleCompaction(cfg, latestAt));
  if (t.destroying) return;
  if (typeof latestSeq === "number" && Number.isFinite(latestSeq)) setMaintenanceMarker(t, "last_idle_compacted_seq", latestSeq);
  await t.scheduleNextAlarm().catch(() => {});
}

export async function runPeriodicTasks(t: Agent): Promise<void> {
  if (t.destroying || !t.sqlReady) return;
  const cfg = t.readConfigOrNull();
  if (!cfg) return;

  const generation = t.storageGeneration;
  const stopping = () => t.destroying || t.storageGeneration !== generation;
  const now = Date.now();

  try {
    // 1. Safety net: mark overdue pending inputs expired. pi expires them (its parked call wakes at its
    // deadline and the run continues); this never fails or aborts a run.
    const expiredInputs = t.ctx.storage.sql
      .exec<{ id: string; run_id: string }>(
        `SELECT id, run_id FROM inputs WHERE status = 'pending' AND expires_at <= ?1 ORDER BY rowid ASC`,
        now,
      )
      .toArray();
    for (const inp of expiredInputs) t.expirePendingInputRow(inp);
    await expireDueWorkflowWaits(t);

    reportStalledRuns(t, now);
    await unstickRunQueue(t, now).catch((error: unknown) => {
      console.error({ message: "Unsticking the run queue failed", event: "run_queue_unstick_failed", agentId: cfg.id, error: error instanceof Error ? error.message : String(error) });
    });
    if (stopping()) return;
    t.ctx.waitUntil(t.drainRunQueue());
    if (t.ctx.storage.sql.exec(`SELECT 1 FROM delegate_slots LIMIT 1`).toArray().length > 0) {
      await t.ensurePiEngine().promoteWaitingDelegateSlots().catch(() => {});
      if (stopping()) return;
    }

    // 2. Clean up expired VM session leases
    const expiredVms = t.ctx.storage.sql
      .exec<{ branch: string; vm_id: string; lineage: string }>(
        `SELECT branch, vm_id, lineage FROM vm_session WHERE lease_expires_at <= ?1`,
        now,
      )
      .toArray();
    for (const vm of expiredVms) {
      t.ctx.storage.sql.exec(`DELETE FROM vm_session WHERE branch = ?1`, vm.branch);
      const vmLineage = vm.lineage || cfg.lineage;
      if (vmLineage) {
        const cfs = new CamelFsClient(t.env, cfg.tenantId);
        await cfs.stopVm(vm.vm_id, vmLineage).catch(() => {});
        if (stopping()) return;
      }
    }

    const enqueuingDue = nextEnqueuingRecoveryAt(t, now);
    if (enqueuingDue !== null && enqueuingDue <= now) {
      await recoverEnqueuingRuns(t, now);
      if (stopping()) return;
    }

    // 3. Fire due schedules
    // Read one script at a time. Another request may delete or replace a schedule while we await a start.
    const dueSchedules = t.ctx.storage.sql
      .exec<{ id: string }>(`SELECT id FROM schedules WHERE enabled = 1 AND next_due_at <= ?1`, now)
      .toArray();

    for (const { id } of dueSchedules) {
      const sch = t.ctx.storage.sql.exec<{
        id: string;
        interval_seconds: number | null;
        cron_expr: string | null;
        time_zone: string | null;
        prompt: string;
        next_due_at: number;
        workflow_code: string | null;
        workflow_json: string | null;
      }>(`SELECT * FROM schedules WHERE id = ?1 AND enabled = 1 AND next_due_at <= ?2`, id, now).toArray()[0];
      if (!sch) continue;
      let workflow: RunWorkflowBody | undefined;
      if (sch.workflow_json) {
        if (!sch.workflow_code) continue;
        const prepared = await prepareScheduledWorkflow(t, id, sch.workflow_code, sch.workflow_json);
        if (stopping()) return;
        // The schedule could have been deleted or replaced during the permission check.
        const sql = t.ctx.storage.sql;
        if (!sql.exec(
          `SELECT 1 FROM schedules WHERE id = ?1 AND enabled = 1 AND next_due_at = ?2 AND workflow_code = ?3 AND workflow_json = ?4`,
          id, sch.next_due_at, sch.workflow_code, sch.workflow_json,
        ).toArray().length) continue;
        if (prepared === "retry") {
          sql.exec(`UPDATE schedules SET next_due_at = ?1 WHERE id = ?2`, Date.now() + MAINTENANCE_BUSY_RETRY_MS, id);
          continue;
        }
        if (prepared === "revoked") {
          sql.exec(`UPDATE schedules SET enabled = 0 WHERE id = ?1`, id);
          continue;
        }
        workflow = prepared;
      }
      if (!sch.interval_seconds && !sch.cron_expr) {
        t.ctx.storage.sql.exec(`UPDATE schedules SET enabled = 0 WHERE id = ?1`, sch.id);
      } else {
        let nextDue: number;
        try {
          nextDue = computeNextScheduleDue(sch.interval_seconds, sch.cron_expr, now, sch.time_zone ?? undefined);
        } catch (error) {
          t.ctx.storage.sql.exec(`UPDATE schedules SET enabled = 0 WHERE id = ?1`, sch.id);
          console.warn(
            JSON.stringify({
              event: "schedule_disabled_invalid",
              scheduleId: sch.id,
              cronExpr: sch.cron_expr,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
          continue;
        }
        t.ctx.storage.sql.exec(
          `UPDATE schedules SET next_due_at = ?1 WHERE id = ?2`,
          nextDue,
          sch.id,
        );
      }
      try {
        if (workflow) {
          const { workflowId } = await t.runWorkflow(workflow);
          // Do not attach a late start to a replacement schedule.
          t.ctx.storage.sql.exec(
            `UPDATE schedules SET workflow_json = json_set(workflow_json, '$.lastWorkflowId', ?1)
             WHERE id = ?2 AND workflow_code = ?3 AND workflow_json = ?4`,
            workflowId, id, sch.workflow_code, sch.workflow_json,
          );
        } else {
          await t.startRun({ prompt: sch.prompt, wait: false, supersedeInputs: false }, { origin: "schedule" });
        }
      } catch (error) {
        if (stopping()) return;
        console.error({
          message: "Scheduled run failed to start",
          agentId: cfg.id,
          scheduleId: sch.id,
          code: extractApiError(error)?.code,
          ...(sch.workflow_json ? {} : { error: error instanceof Error ? error.message : String(error) }),
        });
      }
      if (stopping()) return;
    }

    // 4. Idle dreaming consolidation
    const dream = await idleDreamCandidate(t, now, cfg);
    if (dream && now >= dream.dueAt) {
      // The marker advances inside the job, only on success and only through actually merged chunks.
      await pushMaintenanceJob(t, "camelrun:dream", "camelrun_dream", { latestSeq: dream.latestSeq });
      if (stopping()) return;
    }

    // 5. Warm-cache idle compaction (threshold-gated)
    const compact = await idleCompactionCandidate(t, now, cfg);
    if (compact && now >= compact.dueAt) {
      const { latestAt, latestSeq } = compact;
      if (compact.meetsThreshold) {
        await pushMaintenanceJob(t, "camelrun:idle-compact", "camelrun_idle_compact", { latestAt, latestSeq });
        if (stopping()) return;
      } else {
        // Below the threshold there is nothing to run; remember we looked at this seq.
        setMaintenanceMarker(t, "last_idle_compacted_seq", latestSeq);
      }
    }

    // MONEY: give every terminal run that still has no charge-owed row one (see pi/settlement-outbox.ts), then
    // retry charge-owed rows whose delivery to TenantDO failed.
    await reconcileUnsettledRuns(t.ctx.storage.sql, {
      tenantId: cfg.tenantId, agentId: cfg.id, agentKey: cfg.key,
      fallbackModel: async () => (await t.ensurePiEngine().resolveDefaultConfig(cfg)).model,
    }, now);
    await deliverDueSettlements(t.env, t.ctx.storage.sql, now, stopping);
    if (stopping()) return;
    await t.flushRunReports();
    if (stopping()) return;
    await drainParentNotifications(t, now);
    if (stopping()) return;
    t.reconcilePendingChannelReplies(false, now);
    await deliverDueAppWebhooks(t, now, stopping);
  } finally {
    if (!stopping()) await t.scheduleNextAlarm();
  }
}

export async function triggerDream(t: Agent): ReturnType<ReturnType<Agent["ensurePiEngine"]>["consolidateDream"]> {
  if (t.destroying) {
    throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
  }
  t.ensureSql();
  return trackAuxiliaryWork(t, () => t.ensurePiEngine().consolidateDream());
}

export async function waitForAllBillableWork(t: Agent): Promise<void> {
  for (;;) {
    const pending: Array<Promise<unknown>> = [];
    if (t.queueDrain) pending.push(t.queueDrain.catch(() => {}));
    if (t.inputResumeWork) pending.push(t.inputResumeWork.catch(() => {}));
    for (const work of t.auxiliaryWork) pending.push(work);
    if (t.piEngine) pending.push(t.piEngine.waitForActiveSettlement().catch(() => {}));
    if (pending.length === 0) break;
    await Promise.all(pending);
    if (
      !t.queueDrain &&
      !t.inputResumeWork &&
      t.auxiliaryWork.size === 0 &&
      !(t.piEngine?.hasActiveSettlementWork())
    ) {
      break;
    }
  }
}
