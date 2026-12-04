import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { randomId } from "../crypto.ts";
import { BadRequestError, runApiEffect, toApiError } from "../effect/errors.ts";
import type { AlarmJobs } from "../lib/alarm-jobs.ts";
import type { PiAgentEngine } from "../pi/agent-engine.ts";
import { PI_ACTIVE_JOB } from "../pi/harness-host.ts";
import { hasDueParentNotification, parentNotificationDueAt } from "../pi/parent-notify-outbox.ts";
import { runReportDueAt } from "../pi/run-report-outbox.ts";
import { hasDueSettlement, hasUnreconciledRuns, settlementDueAt } from "../pi/settlement-outbox.ts";
import { computeNextScheduleDue, validateCronExpression, validateScheduleTimeZone } from "../schedules.ts";
import { type AgentConfig, DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS, type ScheduleRecord, type StartRunInput, extractApiError } from "../types.ts";
import { hasQueuedRun } from "./runs.ts";
import { readRuntimeValue, writeRuntimeValue } from "./storage.ts";

const PARK_WATCH_GRACE_MS = 2 * 60_000;
const RUN_WATCH_INTERVAL_MS = 60_000;
const RUN_STALL_AFTER_MS = 5 * RUN_WATCH_INTERVAL_MS;
const PERIODIC_JOB_SLACK_MS = 1_000;

const MAINTENANCE_BUSY_RETRY_MS = 60_000;
const MAINTENANCE_FAILURE_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
const MAINTENANCE_MAX_FAILURES = 5;

const markers = { dream: "last_dreamed_seq", idle_compact: "last_idle_compacted_seq" } as const;
type MaintenanceKind = keyof typeof markers;
const nonnegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const decodeFailure = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  seq: nonnegative,
  failures: nonnegative,
  retryAfter: nonnegative,
})));

const emptyFailure = () => ({ seq: 0, failures: 0, retryAfter: 0 });

export interface CreateScheduleInput {
  id?: string;
  intervalSeconds?: number;
  cron?: string;
  cronExpr?: string;
  timeZone?: string;
  runAt?: string | number;
  enabled?: boolean;
  prompt: string;
}

interface AgentMaintenanceHost {
  sql(): SqlStorage;
  sqlReady(): boolean;
  isDeleting(): boolean;
  activeRunId(): string | null;
  readConfigOrNull(): AgentConfig | null;
  jobs: AlarmJobs;
  requireConfig(): AgentConfig;
  engine(): PiAgentEngine;
  parkedWaitsExist(): boolean;
  parentNotificationsExist(): boolean;
  hasReconcilablePendingChannelReplies(): boolean;
  lastActivityAt(runId: string): number;
  ensureSql(): void;
  assertNotDeleting(): void;
  startRun(input: StartRunInput): Promise<unknown>;
  trackAuxiliaryWork<T>(run: () => Promise<T>): Promise<T>;
  scheduleNextAlarm(): Promise<void>;
}

export function makeAgentMaintenance(host: AgentMaintenanceHost) {
  const lastCompleted = { dream: 0, idle_compact: 0 };
  const failures = { dream: emptyFailure(), idle_compact: emptyFailure() };

  function load(): void {
    const sql = host.sql();
    for (const kind of ["dream", "idle_compact"] as const) {
      const saved = readRuntimeValue(sql, markers[kind]);
      if (saved) lastCompleted[kind] = Number(saved) || 0;
    }
    const rows = sql.exec<{ k: string; v: string }>(
      `SELECT k, v FROM runtime_kv WHERE k IN ('maintenance_failure:dream', 'maintenance_failure:idle_compact')`,
    ).toArray();
    for (const row of rows) {
      const failure = decodeFailure(row.v);
      if (Option.isNone(failure)) continue;
      if (row.k === "maintenance_failure:dream") failures.dream = failure.value;
      else if (row.k === "maintenance_failure:idle_compact") failures.idle_compact = failure.value;
    }
  }

  function reset(): void {
    lastCompleted.dream = 0;
    lastCompleted.idle_compact = 0;
    failures.dream = emptyFailure();
    failures.idle_compact = emptyFailure();
  }

  /**
   * Dream consolidation and idle compaction each make a model call, so they run as their own
   * alarm jobs: the periodic job only decides they are due and pushes them, and returns in
   * milliseconds instead of holding the job slot (and delaying input expiry, VM lease reaping and
   * schedules) for the length of a model call.
   */
  async function pushJob(
    id: string,
    fn: string,
    payload?: unknown,
    time: number = Date.now(),
  ): Promise<void> {
    // A job already deferred into the future (busy retry) must not be pulled back to "now" by the
    // next periodic tick, or a long run would turn the retry into a busy loop.
    const existing = host.jobs.get(id);
    if (existing && existing.time > Date.now() && existing.time >= time) return;
    await host.jobs.push({
      id,
      fn,
      time,
      ...(payload !== undefined ? { payload } : {}),
      retry: "best-effort", // dream and idle compaction: a model call that can wait for the next tick
    });
  }

  function markCompleted(kind: MaintenanceKind, seq: number): void {
    lastCompleted[kind] = Math.max(lastCompleted[kind], seq);
    writeRuntimeValue(host.sql(), markers[kind], String(lastCompleted[kind]));
  }

  function clearFailure(kind: MaintenanceKind): void {
    const { seq, failures: count, retryAfter } = failures[kind];
    failures[kind] = emptyFailure();
    if ((seq !== 0 || count !== 0 || retryAfter !== 0) && host.sqlReady()) {
      host.sql().exec(`DELETE FROM runtime_kv WHERE k = ?1`, `maintenance_failure:${kind}`);
    }
  }

  function recordFailure(kind: MaintenanceKind, agentId: string, seq: number | null, err: unknown): void {
    const error = err instanceof Error ? err.message : String(err);
    const label = kind === "dream" ? "Dream consolidation" : "Idle alarm compaction";
    const state = failures[kind];
    let delay = 15 * 60_000;
    if (seq !== null) {
      if (state.seq !== seq) {
        state.failures = 0;
        state.seq = seq;
      }
      state.failures += 1;
      if (state.failures >= MAINTENANCE_MAX_FAILURES) {
        markCompleted(kind, seq);
        clearFailure(kind);
        console.warn(`${label} skipped for seq after repeated failures`, {
          agentId,
          seq,
          failures: MAINTENANCE_MAX_FAILURES,
          error,
        });
        return;
      }
      delay = MAINTENANCE_FAILURE_BACKOFF_MS[Math.min(state.failures - 1, MAINTENANCE_FAILURE_BACKOFF_MS.length - 1)]!;
    }
    state.retryAfter = Date.now() + delay;
    writeRuntimeValue(host.sql(), `maintenance_failure:${kind}`, JSON.stringify(state));
    if (seq === null) {
      console.warn(`${label} job errored`, { agentId, retryInMs: delay, error });
    } else {
      console.warn(kind === "dream" ? `${label} job errored` : "Idle alarm compaction errored", {
        agentId, failures: state.failures, retryInMs: delay, error,
      });
    }
  }

  const request = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: (error) => error });

  const finishJob = Effect.fn("AgentMaintenance.finishJob")(function*(
    kind: MaintenanceKind,
    agentId: string,
    seq: number | null,
    run: () => Promise<unknown>,
  ) {
    const attempt = Effect.gen(function*() {
      yield* request(() => host.trackAuxiliaryWork(run));
      yield* Effect.try({
        try: () => {
          clearFailure(kind);
          if (seq !== null && !host.isDeleting()) markCompleted(kind, seq);
        },
        catch: (error) => error,
      });
    }).pipe(Effect.catch((error) => Effect.sync(() => {
      if (!host.isDeleting()) recordFailure(kind, agentId, seq, error);
    })));
    yield* attempt.pipe(Effect.ensuring(Effect.suspend(() => host.isDeleting()
      ? Effect.void
      : Effect.promise(() => host.scheduleNextAlarm().catch(() => {})))));
  });

  const runDream = Effect.fn("AgentMaintenance.runDream")(function*() {
    if (host.isDeleting()) return;
    const cfg = host.readConfigOrNull();
    if (!cfg || !cfg.dreaming?.enabled) return;
    if (host.activeRunId() || hasQueuedRun(host.sql())) {
      const now = yield* Clock.currentTimeMillis;
      yield* request(() => pushJob("camelrun:dream", "camelrun_dream", undefined, now + MAINTENANCE_BUSY_RETRY_MS));
      return;
    }
    const latest = yield* host.engine().history.getLatestMessageMeta().pipe(Effect.mapError(toApiError));
    if (host.isDeleting()) return;
    yield* finishJob("dream", cfg.id, latest?.seq ?? null, () => host.engine().consolidateDream());
  });

  const runIdleCompaction = Effect.fn("AgentMaintenance.runIdleCompaction")(function*(payload: unknown) {
    if (host.isDeleting()) return;
    const cfg = host.readConfigOrNull();
    if (!cfg || !cfg.compactOnIdle?.enabled) return;
    const p = payload as { latestAt?: unknown; latestSeq?: unknown } | undefined;
    const latestAt = Number(p?.latestAt);
    const latestSeq = Number(p?.latestSeq);
    if (!Number.isFinite(latestAt)) return;
    if (host.activeRunId() || hasQueuedRun(host.sql())) {
      const now = yield* Clock.currentTimeMillis;
      yield* request(() => pushJob("camelrun:idle-compact", "camelrun_idle_compact", payload, now + MAINTENANCE_BUSY_RETRY_MS));
      return;
    }
    yield* finishJob("idle_compact", cfg.id, Number.isFinite(latestSeq) ? latestSeq : null, () => host.engine().runIdleCompaction(cfg, latestAt));
  });

  function retryAfter(kind: MaintenanceKind, seq: number): number {
    const failed = failures[kind];
    return failed.seq === seq || failed.seq === 0 ? failed.retryAfter : 0;
  }

  const dreamDueAt = Effect.fn("AgentMaintenance.dreamDueAt")(function*(idleSeconds: number) {
    const latest = yield* host.engine().history.getLatestMessageMeta().pipe(Effect.mapError(toApiError));
    if (!latest || !(latest.seq > lastCompleted.dream)) return undefined;
    return Math.max(latest.createdAt + idleSeconds * 1000, retryAfter("dream", latest.seq));
  });

  const idleCompactionCandidate = Effect.fn("AgentMaintenance.compactionCandidate")(function*(cfg: AgentConfig) {
    const options = cfg.compactOnIdle;
    if (!options?.enabled || !(options.idleSeconds > 0) || host.activeRunId() || hasQueuedRun(host.sql())) return undefined;
    const state = yield* host.engine().compaction.getIdleCompactionState().pipe(Effect.mapError(toApiError));
    if (!state || !(state.latestSeq > lastCompleted.idle_compact)) return undefined;
    return {
      latestAt: state.latestAt,
      latestSeq: state.latestSeq,
      dueAt: Math.max(state.latestAt + options.idleSeconds * 1000, retryAfter("idle_compact", state.latestSeq)),
      enoughTokens: state.activeTokens >= (options.minTokens ?? DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS),
    };
  });

  // Periodic work only enqueues model calls. The actual work runs in its own alarm job.
  const enqueueDueMaintenance = Effect.fn("AgentMaintenance.enqueueDue")(function*(
    cfg: AgentConfig, now: number, stopping: () => boolean,
  ) {
    if (cfg.dreaming?.enabled && !host.activeRunId()) {
      const due = yield* dreamDueAt(cfg.dreaming.idleSeconds);
      if (due !== undefined && due <= now) {
        yield* Effect.promise(() => pushJob("camelrun:dream", "camelrun_dream"));
        if (stopping()) return true;
      }
    }
    const candidate = yield* idleCompactionCandidate(cfg);
    if (!candidate || !(candidate.dueAt <= now)) return false;
    if (!candidate.enoughTokens) {
      markCompleted("idle_compact", candidate.latestSeq);
      return false;
    }
    const { latestAt, latestSeq } = candidate;
    yield* Effect.promise(() => pushJob("camelrun:idle-compact", "camelrun_idle_compact", { latestAt, latestSeq }));
    return stopping();
  });

  function watchableRuns(): Array<{ id: string; status: string; started_at: number }> {
    const sql = host.sql();
    const parkedUntil = Date.now() - PARK_WATCH_GRACE_MS;
    const parked = host.parkedWaitsExist();
    const unparked = parked
      ? "AND NOT EXISTS (SELECT 1 FROM parked_waits p WHERE p.run_id = runs.id AND p.until_at > ?)"
      : "";
    const oldest = (status: string) => sql.exec<{ id: string; status: string; started_at: number }>(
      `SELECT id, status, started_at FROM runs WHERE status = ? AND batched_into IS NULL ${unparked}
       ORDER BY started_at LIMIT 1`,
      ...(parked ? [status, parkedUntil] : [status]),
    ).toArray();
    const running = oldest("running");
    return oldest("input_required").length > 0 ? running : [...running, ...oldest("queued")];
  }

  function reportStalledRuns(now: number): void {
    const sql = host.sql();
    for (const run of watchableRuns()) {
      if (now - run.started_at < RUN_STALL_AFTER_MS) continue;
      const lastEvent = sql
        .exec<{ created_at: number }>(
          "SELECT created_at FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT 1",
          run.id,
        )
        .toArray()[0];
      const lastProgressAt = Math.max(
        lastEvent?.created_at ?? run.started_at,
        host.lastActivityAt(run.id),
      );
      if (now - lastProgressAt < RUN_STALL_AFTER_MS) continue;
      const key = `last_stall_${run.status}`;
      const marker = `${run.id}:${lastProgressAt}`;
      if (readRuntimeValue(sql, key) === marker) continue;
      console.error({
        message: "Agent turn stalled",
        event: "run_stalled",
        agentId: host.requireConfig().id,
        runId: run.id,
        status: run.status,
        ageMs: now - run.started_at,
        noProgressMs: now - lastProgressAt,
      });
      writeRuntimeValue(sql, key, marker);
    }
  }

  const scheduleNextAlarm = Effect.fn("AgentAlarm.scheduleNext")(function*() {
    if (host.isDeleting() || !host.sqlReady()) return;
    const cfg = host.readConfigOrNull();
    if (!cfg) return;

    const now = yield* Clock.currentTimeMillis;
    const candidates: number[] = [];
    // While pi has work, its recovery alarm ticks on boundaries that divide the run watch's minute, so it checks at least as often, and the alarm handler checks
    // for due periodic work on each tick, so the run watch needs no job of its own. When pi goes idle it
    // calls back here, and the watch takes over for a run still open.
    if (watchableRuns().length > 0 && !host.jobs.get(PI_ACTIVE_JOB)) {
      candidates.push((Math.floor(now / RUN_WATCH_INTERVAL_MS) + 1) * RUN_WATCH_INTERVAL_MS);
    }

    const delivery = host.sql()
      .exec<{ due: number | null }>("SELECT MIN(next_attempt_at) AS due FROM app_webhook_deliveries")
      .one();
    if (delivery.due !== null) candidates.push(delivery.due);
    if (host.hasReconcilablePendingChannelReplies()) candidates.push(now);

    const reportDue = runReportDueAt(host.sql());
    if (reportDue !== null) candidates.push(reportDue);
    const settlementDue = settlementDueAt(host.sql());
    if (settlementDue !== null) candidates.push(settlementDue);
    // A terminal run with no charge-owed row yet is reconciled by the next tick (each tick stamps a batch).
    if (hasUnreconciledRuns(host.sql())) candidates.push(now + 1_000);
    const parentNotifyDue = host.parentNotificationsExist() ? parentNotificationDueAt(host.sql()) : null;
    if (parentNotifyDue !== null) candidates.push(parentNotifyDue);
    // A parked run's watch resumes after its deadline, so a wake that never comes is still reported.
    const parkedDue = host.parkedWaitsExist()
      ? host.sql()
          .exec<{ until_at: number }>(`SELECT until_at FROM parked_waits WHERE until_at > 0 ORDER BY until_at LIMIT 1`)
          .toArray()[0]?.until_at
      : undefined;
    if (parkedDue !== undefined) candidates.push(parkedDue + PARK_WATCH_GRACE_MS);

    const schedRows = host.sql()
      .exec<{ next_due_at: number }>(
        `SELECT MIN(next_due_at) AS next_due_at FROM schedules WHERE enabled = 1`,
      )
      .toArray();
    if (schedRows[0]?.next_due_at) {
      candidates.push(Number(schedRows[0].next_due_at));
    }

    // Input expiry is pi's: its parked call's `until` is the pi:sleep job, so no inputs term here.

    const vmRows = host.sql()
      .exec<{ lease_expires_at: number }>(
        `SELECT MIN(lease_expires_at) AS lease_expires_at FROM vm_session`,
      )
      .toArray();
    if (vmRows[0]?.lease_expires_at) {
      candidates.push(Number(vmRows[0].lease_expires_at));
    }

    if (cfg.dreaming?.enabled && cfg.dreaming.idleSeconds > 0) {
      const due = yield* dreamDueAt(cfg.dreaming.idleSeconds);
      if (due !== undefined) candidates.push(due);
    }
    const compaction = yield* idleCompactionCandidate(cfg);
    if (compaction?.enoughTokens) candidates.push(compaction.dueAt);

    if (host.isDeleting() || !host.sqlReady()) return;

    // scheduleNextAlarm runs many times per turn (run start, VM lease save, progress, outbox,
    // run end). Only write when the due time actually moves: a job already due no later than what
    // we need (within a second) fires in time and re-arms itself.
    const existing = host.jobs.get("camelrun:periodic");
    if (candidates.length > 0) {
      const earliest = Math.max(now + 250, Math.min(...candidates));
      // Only a FUTURE row is a valid de-dup target. A row with a past time is the job that is running
      // right now (or about to be deleted on completion), so skipping the push would leave nothing armed.
      // It must also not be EARLIER than needed: a stale early row (its candidate gone) would wake
      // the agent for nothing and break "never earlier than the owed row", so only a row within the
      // slack on either side is left alone.
      if (existing && existing.time > now && Math.abs(existing.time - earliest) <= PERIODIC_JOB_SLACK_MS) return;
      yield* Effect.promise(() => host.jobs.push({
        id: "camelrun:periodic",
        fn: "camelrun_periodic",
        time: earliest,
        retry: "retry", // settlement delivery, input and run watch: never given up on
      }));
    } else if (existing) {
      yield* Effect.promise(() => host.jobs.cancel("camelrun:periodic"));
    }
  });

  const hasDuePeriodicWork = Effect.fn("AgentAlarm.hasDueWork")(function*(now: number, cfg: AgentConfig) {
    const sql = host.sql();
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
    if (host.hasReconcilablePendingChannelReplies()) return true;
    if (sql.exec("SELECT 1 FROM run_reports WHERE next_attempt_at <= ? LIMIT 1", now).toArray().length) return true;
    if (hasDueSettlement(sql, now)) return true;
    if (host.parentNotificationsExist() && hasDueParentNotification(sql, now)) return true;
    if (watchableRuns().some((run) => now - run.started_at >= RUN_STALL_AFTER_MS)) {
      return true;
    }
    if (
      !host.activeRunId() &&
      hasQueuedRun(host.sql()) &&
      sql
        .exec(`SELECT 1 FROM runs WHERE status = 'input_required' AND batched_into IS NULL LIMIT 1`)
        .toArray().length === 0
    ) {
      return true;
    }
    if (cfg.dreaming?.enabled && cfg.dreaming.idleSeconds > 0 && !host.activeRunId()) {
      const due = yield* dreamDueAt(cfg.dreaming.idleSeconds);
      if (due !== undefined && due <= now) return true;
    }
    const compaction = yield* idleCompactionCandidate(cfg);
    return compaction?.enoughTokens === true && compaction.dueAt <= now;
  });

  const invalidRequest = (message: string) => new BadRequestError({ code: "invalid_request", message });

  const list = Effect.fn("AgentSchedules.list")(function*() {
    yield* Effect.sync(host.ensureSql);
    const rows = host.sql()
      .exec<{
        id: string;
        interval_seconds: number | null;
        cron_expr: string | null;
        time_zone: string | null;
        prompt: string;
        next_due_at: number;
        enabled: number;
      }>(`SELECT * FROM schedules ORDER BY next_due_at ASC`)
      .toArray();
    const schedules: ScheduleRecord[] = rows.map((r) => ({
      id: r.id,
      intervalSeconds: r.interval_seconds,
      cronExpr: r.cron_expr,
      ...(r.time_zone ? { timeZone: r.time_zone } : {}),
      prompt: r.prompt,
      nextDueAt: r.next_due_at,
      enabled: Boolean(r.enabled),
    }));
    return { schedules };
  });

  const create = Effect.fn("AgentSchedules.create")(function*(body: CreateScheduleInput) {
    host.assertNotDeleting();
    host.ensureSql();
    const prompt = body.prompt?.trim();
    if (!prompt) return yield* invalidRequest("`prompt` is required for schedule");
    const intervalSeconds =
      typeof body.intervalSeconds === "number" && body.intervalSeconds > 0
        ? Math.floor(body.intervalSeconds)
        : null;
    if (
      (body.cron !== undefined && typeof body.cron !== "string") ||
      (body.cronExpr !== undefined && typeof body.cronExpr !== "string")
    ) {
      return yield* invalidRequest("`cron`/`cronExpr` must be a string");
    }
    const rawCron = (body.cronExpr ?? body.cron)?.trim() || null;
    const cronExpr = rawCron ? validateCronExpression(rawCron) : null;
    const timeZone = validateScheduleTimeZone(body.timeZone);
    let parsedRunAt: number | null = null;
    if (body.runAt !== undefined && body.runAt !== null && body.runAt !== "") {
      const ms = typeof body.runAt === "number" ? body.runAt : Date.parse(body.runAt);
      if (!Number.isFinite(ms) || ms <= 0) {
        return yield* invalidRequest("`runAt` must be a valid ISO timestamp or Unix ms");
      }
      parsedRunAt = Math.floor(ms);
    }
    if (!intervalSeconds && !cronExpr && parsedRunAt === null) {
      return yield* invalidRequest("Provide `intervalSeconds`, `cron`/`cronExpr`, or `runAt`");
    }

    const id = body.id?.trim() || randomId("sch", 6);
    const enabled = body.enabled !== false;
    const nextDueAt =
      parsedRunAt !== null && !intervalSeconds && !cronExpr
        ? parsedRunAt
        : computeNextScheduleDue(intervalSeconds, cronExpr, (yield* Clock.currentTimeMillis), timeZone);
    host.sql().exec(
      `INSERT INTO schedules (id, interval_seconds, cron_expr, time_zone, prompt, next_due_at, enabled)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT(id) DO UPDATE SET
         interval_seconds = excluded.interval_seconds,
         cron_expr = excluded.cron_expr,
         time_zone = excluded.time_zone,
         prompt = excluded.prompt,
         next_due_at = excluded.next_due_at,
         enabled = excluded.enabled`,
      id,
      intervalSeconds,
      cronExpr,
      timeZone ?? null,
      prompt,
      nextDueAt,
      enabled ? 1 : 0,
    );
    yield* Effect.promise(() => host.scheduleNextAlarm());
    return {
      id,
      intervalSeconds,
      cronExpr,
      ...(timeZone ? { timeZone } : {}),
      prompt,
      nextDueAt,
      enabled,
    };
  });

  const remove = Effect.fn("AgentSchedules.delete")(function*(scheduleId: string) {
    host.ensureSql();
    host.sql().exec(`DELETE FROM schedules WHERE id = ?1`, scheduleId);
    yield* Effect.promise(() => host.scheduleNextAlarm());
    return { deleted: true as const };
  });

  const fireDueSchedules = Effect.fn("AgentSchedules.fireDue")(function*(
    now: number, agentId: string, stopping: () => boolean,
  ) {
    const sql = host.sql();
    const dueSchedules = sql.exec<{
      id: string;
      interval_seconds: number | null;
      cron_expr: string | null;
      time_zone: string | null;
      prompt: string;
    }>(
      `SELECT id, interval_seconds, cron_expr, time_zone, prompt FROM schedules WHERE enabled = 1 AND next_due_at <= ?1`, now,
    ).toArray();

    for (const sch of dueSchedules) {
      let nextDue: number | null = null;
      try {
        if (sch.interval_seconds || sch.cron_expr) {
          nextDue = computeNextScheduleDue(sch.interval_seconds, sch.cron_expr, now, sch.time_zone ?? undefined);
        }
      } catch (error) {
        sql.exec("UPDATE schedules SET enabled = 0 WHERE id = ?1", sch.id);
        console.warn(JSON.stringify({
          event: "schedule_disabled_invalid",
          scheduleId: sch.id,
          cronExpr: sch.cron_expr,
          error: error instanceof Error ? error.message : String(error),
        }));
        continue;
      }
      if (nextDue === null) sql.exec("UPDATE schedules SET enabled = 0 WHERE id = ?1", sch.id);
      else sql.exec("UPDATE schedules SET next_due_at = ?1 WHERE id = ?2", nextDue, sch.id);
      const result = yield* Effect.result(request(() => host.startRun({ prompt: sch.prompt, wait: false, supersedeInputs: false })));
      if (result._tag === "Failure") {
        if (stopping()) return true;
        const error = result.failure;
        console.error({
          message: "Scheduled run failed to start",
          agentId,
          scheduleId: sch.id,
          code: extractApiError(error)?.code,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (stopping()) return true;
    }
    return false;
  });

  return {
    load,
    reset,
    runDream: () => Effect.runPromise(runDream()),
    runIdleCompaction: (payload: unknown) => Effect.runPromise(runIdleCompaction(payload)),
    enqueueDueMaintenance,
    scheduleNextAlarm: () => Effect.runPromise(scheduleNextAlarm()),
    hasDuePeriodicWork: (now: number, cfg: AgentConfig) => Effect.runPromise(hasDuePeriodicWork(now, cfg)),
    reportStalledRuns,
    fireDueSchedules,
    listSchedules: (): Promise<{ schedules: ScheduleRecord[] }> => Effect.runPromise(list()),
    createSchedule: (body: CreateScheduleInput): Promise<ScheduleRecord> => runApiEffect(create(body)),
    deleteSchedule: (scheduleId: string): Promise<{ deleted: true }> => Effect.runPromise(remove(scheduleId)),
    get idleFailure() { return failures.idle_compact; },
  };
}
