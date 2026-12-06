// AgentDO alarm, alarm jobs, run reports, periodic tasks, dreams and idle compaction.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import type { Agent } from "./context.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { CamelFsClient } from "../camelfs.ts";
import { BROWSER_REAP_JOB } from "../browser-session/engine.ts";
import { takeLegacyAgentsJobs, type AlarmJob, type AlarmJobOutcome } from "../lib/alarm-jobs.ts";
import { hasDueParentNotification, parentNotificationDueAt } from "../pi/parent-notify-outbox.ts";
import { SLOT_RELEASE_JOB_FN } from "../pi/agent-engine.ts";
import { VM_ACTIVE_IDLE_KEY } from "../pi/engine-extensions.ts";
import { PI_ACTIVE_INTERVAL_MS, PI_ACTIVE_JOB, PI_WAKE_FN, PiCrashLoopError, PiHarnessHost } from "../pi/harness-host.ts";
import { deliverDueSettlements, closeRunAgentSegmentSql, hasDueSettlement, reconcileUnsettledRuns } from "../pi/settlement-outbox.ts";
import { computeNextScheduleDue } from "../schedules.ts";
import { readAlarmSources } from "./alarm-sources.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { withTimeout } from "../lib/reliable.ts";
import { ApiError, DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS, extractApiError, type AgentConfig } from "../types.ts";
import { MEMORY_SYNC_JOB, PARK_WATCH_GRACE_MS, RUN_STALL_AFTER_MS, RUN_WATCH_INTERVAL_MS } from "./shared.ts";
import { drainParentNotifications, parentNotificationsExist, parkedWaitsExist } from "./delegation.ts";
import { deliverDueAppWebhooks } from "./delivery.ts";
import { finalizeFollowers, followerIdsFor, materializeRunRecord, notifyRunWaiters, reportStalledRuns, watchableRuns } from "./runs.ts";

const MAINTENANCE_FAILURE_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
const MAINTENANCE_MAX_FAILURES = 5;

/**
 * A local tool over the hibernatable WebSocket may run as long as an MCP call. The pending call is
 * in-memory only: an eviction mid-call fails the tool call rather than losing the result silently.
 */
/** A periodic job already due within this of the wanted time is left alone instead of rewritten. */
export const MAINTENANCE_BUSY_RETRY_MS = 60_000;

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

export async function scheduleNextAlarm(t: Agent): Promise<void> {
  if (t.destroying || !t.sqlReady) return;
  const cfg = t.readConfigOrNull();
  if (!cfg) return;

  const now = Date.now();
  const candidates: number[] = [];
  // While pi has work, its recovery alarm ticks on boundaries that divide the run watch's minute, so it checks at least as often, and the alarm handler checks
  // for due periodic work on each tick, so the run watch needs no job of its own. When pi goes idle it
  // calls back here, and the watch takes over for a run still open.
  // The job lookup is in memory; the watchable runs are two or three queries, needed only when pi is idle.
  if (!t.alarmJobs.get(PI_ACTIVE_JOB) && watchableRuns(t).length > 0) {
    candidates.push((Math.floor(now / RUN_WATCH_INTERVAL_MS) + 1) * RUN_WATCH_INTERVAL_MS);
  }

  // Seven sources in one statement (readAlarmSources); scheduleNextAlarm runs several times per run.
  const due = readAlarmSources(t.ctx.storage.sql);
  if (due.deliveryDue !== null) candidates.push(due.deliveryDue);
  if (due.pendingChannelReplies) candidates.push(now);
  if (due.reportDue !== null) candidates.push(due.reportDue);
  if (due.settlementDue !== null) candidates.push(due.settlementDue);
  // A terminal run with no charge-owed row yet is reconciled by the next tick (each tick stamps a batch).
  if (due.unreconciledRuns) candidates.push(now + 1_000);
  const parentNotifyDue = parentNotificationsExist(t) ? parentNotificationDueAt(t.ctx.storage.sql) : null;
  if (parentNotifyDue !== null) candidates.push(parentNotifyDue);
  // A parked run's watch resumes after its deadline, so a wake that never comes is still reported.
  const parkedDue = parkedWaitsExist(t)
    ? t.ctx.storage.sql
        .exec<{ until_at: number }>(`SELECT until_at FROM parked_waits WHERE until_at > 0 ORDER BY until_at LIMIT 1`)
        .toArray()[0]?.until_at
    : undefined;
  if (parkedDue !== undefined) candidates.push(parkedDue + PARK_WATCH_GRACE_MS);

  if (due.scheduleDue) candidates.push(due.scheduleDue);

  // Input expiry is pi's: its parked call's `until` is the pi:sleep job, so no inputs term here.

  if (due.vmLeaseDue) candidates.push(due.vmLeaseDue);

  if (cfg.dreaming?.enabled && cfg.dreaming.idleSeconds > 0) {
    const latest = await t.ensurePiEngine().getLatestMessageMeta();
    if (latest && latest.seq > t.lastDreamedSeq) {
      const backoff = latest.seq === t.dreamFailedSeq || t.dreamFailedSeq === 0 ? t.dreamRetryAfter : 0;
      candidates.push(Math.max(latest.createdAt + cfg.dreaming.idleSeconds * 1000, backoff));
    }
  }

  if (
    cfg.compactOnIdle?.enabled &&
    cfg.compactOnIdle.idleSeconds > 0 &&
    !t.activeRunId &&
    t.ctx.storage.sql
      .exec(`SELECT 1 FROM runs WHERE status = 'queued' LIMIT 1`)
      .toArray().length === 0
  ) {
    const state = await t.ensurePiEngine().getIdleCompactionState(cfg);
    const minTokens = cfg.compactOnIdle.minTokens ?? DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS;
    if (
      state &&
      state.latestSeq > t.lastIdleCompactedSeq &&
      state.activeTokens >= minTokens
    ) {
      const backoff =
        state.latestSeq === t.idleCompactionFailedSeq || t.idleCompactionFailedSeq === 0
          ? t.idleCompactionRetryAfter
          : 0;
      candidates.push(Math.max(state.latestAt + cfg.compactOnIdle.idleSeconds * 1000, backoff));
    }
  }

  if (t.destroying || !t.sqlReady) return;

  // scheduleNextAlarm runs many times per turn (run start, VM lease save, progress, outbox,
  // run end). Only write when the due time actually moves: a job already due no later than what
  // we need (within a second) fires in time and re-arms itself.
  const existing = t.alarmJobs.get("camelrun:periodic");
  if (candidates.length > 0) {
    const earliest = Math.max(now + 250, Math.min(...candidates));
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
  const sql = t.ctx.storage.sql;
  if (
    sql.exec(`SELECT 1 FROM vm_session WHERE lease_expires_at <= ?1 LIMIT 1`, now).toArray()
      .length > 0
  ) {
    return true;
  }
  if (
    sql
      .exec(`SELECT 1 FROM schedules WHERE enabled = 1 AND next_due_at <= ?1 LIMIT 1`, now)
      .toArray().length > 0
  ) {
    return true;
  }
  if (
    sql
      .exec(`SELECT 1 FROM app_webhook_deliveries WHERE next_attempt_at <= ?1 LIMIT 1`, now)
      .toArray().length > 0
  ) {
    return true;
  }
  if (t.hasReconcilablePendingChannelReplies()) return true;
  if (sql.exec("SELECT 1 FROM run_reports WHERE next_attempt_at <= ? LIMIT 1", now).toArray().length) return true;
  if (hasDueSettlement(sql, now)) return true;
  if (parentNotificationsExist(t) && hasDueParentNotification(sql, now)) return true;
  if (watchableRuns(t).some((run) => now - run.started_at >= RUN_STALL_AFTER_MS)) {
    return true;
  }
  if (
    !t.activeRunId &&
    sql.exec(`SELECT 1 FROM runs WHERE status = 'queued' LIMIT 1`).toArray().length > 0 &&
    sql
      .exec(`SELECT 1 FROM runs WHERE status = 'input_required' AND batched_into IS NULL LIMIT 1`)
      .toArray().length === 0
  ) {
    return true;
  }
  if (cfg.dreaming?.enabled && cfg.dreaming.idleSeconds > 0 && !t.activeRunId) {
    const latest = await t.ensurePiEngine().getLatestMessageMeta();
    const backoff = latest && (latest.seq === t.dreamFailedSeq || t.dreamFailedSeq === 0) ? t.dreamRetryAfter : 0;
    if (
      latest &&
      latest.seq > t.lastDreamedSeq &&
      now - latest.createdAt >= cfg.dreaming.idleSeconds * 1000 &&
      now >= backoff
    ) {
      return true;
    }
  }
  if (
    cfg.compactOnIdle?.enabled &&
    cfg.compactOnIdle.idleSeconds > 0 &&
    !t.activeRunId &&
    sql.exec(`SELECT 1 FROM runs WHERE status = 'queued' LIMIT 1`).toArray().length === 0
  ) {
    const state = await t.ensurePiEngine().getIdleCompactionState(cfg);
    const minTokens = cfg.compactOnIdle.minTokens ?? DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS;
    const backoff =
      state && (state.latestSeq === t.idleCompactionFailedSeq || t.idleCompactionFailedSeq === 0)
        ? t.idleCompactionRetryAfter
        : 0;
    if (
      state &&
      state.latestSeq > t.lastIdleCompactedSeq &&
      state.activeTokens >= minTokens &&
      now - state.latestAt >= cfg.compactOnIdle.idleSeconds * 1000 &&
      now >= backoff
    ) {
      return true;
    }
  }
  return false;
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
  if (!cfg) return;

  const generation = t.storageGeneration;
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

  const ran = await t.alarmJobs.runDue((job) => runAlarmJob(t, job, generation));
  if (t.destroying || t.storageGeneration !== generation) return;

  // On an alarm for other jobs (such as pi's recovery tick), only run periodic maintenance if
  // periodic work is actually due. On an alarm with no due job (a legacy or stray alarm), run it
  // as before: it re-arms whatever is owed.
  if (
    !t.periodicRanInAlarm &&
    (ran.length === 0 || (await hasDuePeriodicWork(t, Date.now(), cfg)))
  ) {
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
  for (const { id } of runs) {
    // MONEY: crash-loop failure is a terminal path written as raw SQL: close the open agent-time segment first.
    closeRunAgentSegmentSql(sql, id);
    const failed = sql.exec(
      `UPDATE runs SET status = 'failed', error_json = ?1, ended_at = ?2 WHERE id = ?3 AND status IN ('running', 'input_required')`,
      JSON.stringify(error),
      Date.now(),
      id,
    );
    if (!failed.rowsWritten) continue;
    sql.exec(`UPDATE inputs SET status = 'cancelled', pending_turn_json = NULL WHERE run_id = ?1 AND status = 'pending'`, id);
    t.recordAndBroadcastEvent(id, "run_failed", { runId: id, error });
    t.recordTerminalRunAnalytics(id);
    if (cfg) {
      void getTenantStub(t.env, cfg.tenantId).releaseSlot(id).catch(() => {});
    }
    const rec = materializeRunRecord(t, id);
    const followerIds = followerIdsFor(t, id);
    finalizeFollowers(t, rec, followerIds);
    notifyRunWaiters(t, id);
    for (const fid of followerIds) notifyRunWaiters(t, fid);
  }
  t.activeRunId = null;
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
      await t.runDreamJob();
      return;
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
  }
  console.warn(`alarm job ${job.id}: unknown fn ${job.fn}; dropping it`);
}

/**
 * Dream consolidation and idle compaction each make a model call, so they run as their own
 * alarm jobs: the periodic job only decides they are due and pushes them, and returns in
 * milliseconds instead of holding the job slot (and delaying input expiry, VM lease reaping and
 * schedules) for the length of a model call.
 */
export async function pushMaintenanceJob(t: Agent, id: string, fn: string, payload?: unknown, time: number = Date.now()): Promise<void> {
  // A job already deferred into the future (busy retry) must not be pulled back to "now" by the
  // next periodic tick, or a long run would turn the retry into a busy loop.
  const existing = t.alarmJobs.get(id);
  if (existing && existing.time > Date.now() && existing.time >= time) return;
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

export function trackAuxiliaryWork<T>(t: Agent, fn: () => Promise<T>): Promise<T> {
  const work = fn();
  const settled = work.catch(() => {});
  t.auxiliaryWork.add(settled);
  void settled.finally(() => {
    t.auxiliaryWork.delete(settled);
  });
  return work;
}

export function persistMaintenanceFailure(t: Agent, kind: "dream" | "idle_compact"): void {
  const state =
    kind === "dream"
      ? { seq: t.dreamFailedSeq, failures: t.dreamFailures, retryAfter: t.dreamRetryAfter }
      : {
          seq: t.idleCompactionFailedSeq,
          failures: t.idleCompactionFailures,
          retryAfter: t.idleCompactionRetryAfter,
        };
  t.ctx.storage.sql.exec(
    `INSERT OR REPLACE INTO runtime_kv (k, v) VALUES (?1, ?2)`,
    `maintenance_failure:${kind}`,
    JSON.stringify(state),
  );
}

export function clearMaintenanceFailure(t: Agent, kind: "dream" | "idle_compact"): void {
  if (kind === "dream") {
    const wasDirty = t.dreamFailures !== 0 || t.dreamFailedSeq !== 0 || t.dreamRetryAfter !== 0;
    t.dreamFailures = 0;
    t.dreamFailedSeq = 0;
    t.dreamRetryAfter = 0;
    if (wasDirty && t.sqlReady) {
      t.ctx.storage.sql.exec(`DELETE FROM runtime_kv WHERE k = ?1`, `maintenance_failure:${kind}`);
    }
    return;
  }
  const wasDirty =
    t.idleCompactionFailures !== 0 ||
    t.idleCompactionFailedSeq !== 0 ||
    t.idleCompactionRetryAfter !== 0;
  t.idleCompactionFailures = 0;
  t.idleCompactionFailedSeq = 0;
  t.idleCompactionRetryAfter = 0;
  if (wasDirty && t.sqlReady) {
    t.ctx.storage.sql.exec(`DELETE FROM runtime_kv WHERE k = ?1`, `maintenance_failure:${kind}`);
  }
}

function recordMaintenanceFailure(
  t: Agent,
  kind: "dream" | "idle_compact",
  agentId: string,
  seq: number | null,
  err: unknown,
): void {
  const error = err instanceof Error ? err.message : String(err);
  const label = kind === "dream" ? "Dream consolidation" : "Idle alarm compaction";
  if (seq === null) {
    if (kind === "dream") t.dreamRetryAfter = Date.now() + 15 * 60_000;
    else t.idleCompactionRetryAfter = Date.now() + 15 * 60_000;
    persistMaintenanceFailure(t, kind);
    console.warn(`${label} job errored`, { agentId, retryInMs: 15 * 60_000, error });
    return;
  }
  if (kind === "dream") {
    if (t.dreamFailedSeq !== seq) {
      t.dreamFailures = 0;
      t.dreamFailedSeq = seq;
    }
    t.dreamFailures += 1;
    if (t.dreamFailures >= MAINTENANCE_MAX_FAILURES) {
      setMaintenanceMarker(t, "last_dreamed_seq", seq);
      clearMaintenanceFailure(t, "dream");
      console.warn(`${label} skipped for seq after repeated failures`, {
        agentId,
        seq,
        failures: MAINTENANCE_MAX_FAILURES,
        error,
      });
      return;
    }
    const delay = MAINTENANCE_FAILURE_BACKOFF_MS[Math.min(t.dreamFailures - 1, MAINTENANCE_FAILURE_BACKOFF_MS.length - 1)]!;
    t.dreamRetryAfter = Date.now() + delay;
    persistMaintenanceFailure(t, "dream");
    console.warn(`${label} job errored`, { agentId, failures: t.dreamFailures, retryInMs: delay, error });
    return;
  }
  if (t.idleCompactionFailedSeq !== seq) {
    t.idleCompactionFailures = 0;
    t.idleCompactionFailedSeq = seq;
  }
  t.idleCompactionFailures += 1;
  if (t.idleCompactionFailures >= MAINTENANCE_MAX_FAILURES) {
    setMaintenanceMarker(t, "last_idle_compacted_seq", seq);
    clearMaintenanceFailure(t, "idle_compact");
    console.warn(`${label} skipped for seq after repeated failures`, {
      agentId,
      seq,
      failures: MAINTENANCE_MAX_FAILURES,
      error,
    });
    return;
  }
  const delay = MAINTENANCE_FAILURE_BACKOFF_MS[Math.min(t.idleCompactionFailures - 1, MAINTENANCE_FAILURE_BACKOFF_MS.length - 1)]!;
  t.idleCompactionRetryAfter = Date.now() + delay;
  persistMaintenanceFailure(t, "idle_compact");
  console.warn("Idle alarm compaction errored", {
    agentId,
    failures: t.idleCompactionFailures,
    retryInMs: delay,
    error,
  });
}

export async function runDreamJob(t: Agent): Promise<void> {
  if (t.destroying) return;
  const cfg = t.readConfigOrNull();
  if (!cfg || !cfg.dreaming?.enabled) return;
  if (t.activeRunId || hasQueuedRun(t)) {
    await pushMaintenanceJob(t, "camelrun:dream", "camelrun_dream", undefined, Date.now() + MAINTENANCE_BUSY_RETRY_MS);
    return;
  }
  const latest = await t.ensurePiEngine().getLatestMessageMeta();
  if (t.destroying) return;
  try {
    await trackAuxiliaryWork(t, () => t.ensurePiEngine().consolidateDream());
    clearMaintenanceFailure(t, "dream");
    if (latest && !t.destroying) setMaintenanceMarker(t, "last_dreamed_seq", latest.seq);
  } catch (err) {
    if (!t.destroying) {
      recordMaintenanceFailure(t, "dream", cfg.id, latest ? latest.seq : null, err);
    }
  } finally {
    if (!t.destroying) await t.scheduleNextAlarm().catch(() => {});
  }
}

export async function runIdleCompactionJob(t: Agent, payload: unknown): Promise<void> {
  if (t.destroying) return;
  const cfg = t.readConfigOrNull();
  if (!cfg || !cfg.compactOnIdle?.enabled) return;
  const p = payload as { latestAt?: unknown; latestSeq?: unknown } | undefined;
  const latestAt = Number(p?.latestAt);
  const latestSeq = Number(p?.latestSeq);
  if (!Number.isFinite(latestAt)) return;
  if (t.activeRunId || hasQueuedRun(t)) {
    await pushMaintenanceJob(t, "camelrun:idle-compact", "camelrun_idle_compact", payload, Date.now() + MAINTENANCE_BUSY_RETRY_MS);
    return;
  }
  try {
    await trackAuxiliaryWork(t, () => t.ensurePiEngine().runIdleCompaction(cfg, latestAt));
    clearMaintenanceFailure(t, "idle_compact");
    if (Number.isFinite(latestSeq) && !t.destroying) setMaintenanceMarker(t, "last_idle_compacted_seq", latestSeq);
  } catch (err) {
    if (!t.destroying) {
      recordMaintenanceFailure(t, "idle_compact", cfg.id, Number.isFinite(latestSeq) ? latestSeq : null, err);
    }
  } finally {
    if (!t.destroying) await t.scheduleNextAlarm().catch(() => {});
  }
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

    reportStalledRuns(t, now);
    t.ctx.waitUntil(t.drainRunQueue());

    // 2. Clean up expired VM session leases
    const expiredVms = t.ctx.storage.sql
      .exec<{ branch: string; vm_id: string }>(
        `SELECT branch, vm_id FROM vm_session WHERE lease_expires_at <= ?1`,
        now,
      )
      .toArray();
    for (const vm of expiredVms) {
      t.ctx.storage.sql.exec(`DELETE FROM vm_session WHERE branch = ?1`, vm.branch);
      if (cfg.lineage) {
        const cfs = new CamelFsClient(t.env, cfg.tenantId);
        await cfs.stopVm(vm.vm_id, cfg.lineage).catch(() => {});
        if (stopping()) return;
      }
    }

    // 3. Fire due schedules
    const dueSchedules = t.ctx.storage.sql
      .exec<{
        id: string;
        interval_seconds: number | null;
        cron_expr: string | null;
        time_zone: string | null;
        prompt: string;
      }>(`SELECT id, interval_seconds, cron_expr, time_zone, prompt FROM schedules WHERE enabled = 1 AND next_due_at <= ?1`, now)
      .toArray();

    for (const sch of dueSchedules) {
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
        await t.startRun({ prompt: sch.prompt, wait: false, supersedeInputs: false });
      } catch (error) {
        if (stopping()) return;
        console.error({
          message: "Scheduled run failed to start",
          agentId: cfg.id,
          scheduleId: sch.id,
          code: extractApiError(error)?.code,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (stopping()) return;
    }

    // 4. Idle dreaming consolidation
    if (cfg.dreaming?.enabled && !t.activeRunId) {
      const latestMsg = await t.ensurePiEngine().getLatestMessageMeta();
      if (
        latestMsg &&
        latestMsg.seq > t.lastDreamedSeq &&
        now - latestMsg.createdAt >= cfg.dreaming.idleSeconds * 1000 &&
        !((latestMsg.seq === t.dreamFailedSeq || t.dreamFailedSeq === 0) && now < t.dreamRetryAfter)
      ) {
        // The marker advances inside the job, only on success.
        await pushMaintenanceJob(t, "camelrun:dream", "camelrun_dream");
        if (stopping()) return;
      }
    }

    // 5. Warm-cache idle compaction (threshold-gated)
    if (
      cfg.compactOnIdle?.enabled &&
      cfg.compactOnIdle.idleSeconds > 0 &&
      !t.activeRunId &&
      t.ctx.storage.sql
        .exec(`SELECT 1 FROM runs WHERE status = 'queued' LIMIT 1`)
        .toArray().length === 0
    ) {
      const state = await t.ensurePiEngine().getIdleCompactionState(cfg);
      if (
        state &&
        state.latestSeq > t.lastIdleCompactedSeq &&
        now - state.latestAt >= cfg.compactOnIdle.idleSeconds * 1000 &&
        !((state.latestSeq === t.idleCompactionFailedSeq || t.idleCompactionFailedSeq === 0) && now < t.idleCompactionRetryAfter)
      ) {
        const minTokens = cfg.compactOnIdle.minTokens ?? DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS;
        if (state.activeTokens >= minTokens) {
          await pushMaintenanceJob(t, "camelrun:idle-compact", "camelrun_idle_compact", {
            latestAt: state.latestAt,
            latestSeq: state.latestSeq,
          });
          if (stopping()) return;
        } else {
          // Below the threshold there is nothing to run; remember we looked at this seq.
          setMaintenanceMarker(t, "last_idle_compacted_seq", state.latestSeq);
        }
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

export async function triggerDream(t: Agent): Promise<{
    ok: boolean;
    path: string;
    commit: string;
    summary: string;
  }> {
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
