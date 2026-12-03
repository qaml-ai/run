import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { AlarmJobs } from "../lib/alarm-jobs.ts";
import type { PiAgentEngine } from "../pi/agent-engine.ts";
import { PI_ACTIVE_JOB } from "../pi/harness-host.ts";
import { hasDueParentNotification, parentNotificationDueAt } from "../pi/parent-notify-outbox.ts";
import { runReportDueAt } from "../pi/run-report-outbox.ts";
import { hasDueSettlement, hasUnreconciledRuns, settlementDueAt } from "../pi/settlement-outbox.ts";
import { DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS, type AgentConfig } from "../types.ts";
import type { makeAgentMaintenance } from "./maintenance.ts";

const PARK_WATCH_GRACE_MS = 2 * 60_000;
const RUN_WATCH_INTERVAL_MS = 60_000;
const RUN_STALL_AFTER_MS = 5 * RUN_WATCH_INTERVAL_MS;
const PERIODIC_JOB_SLACK_MS = 1_000;

interface PeriodicAlarmHost {
  sql(): SqlStorage;
  isDeleting(): boolean;
  sqlReady(): boolean;
  readConfigOrNull(): AgentConfig | null;
  requireConfig(): AgentConfig;
  alarmJobs(): AlarmJobs;
  activeRunId(): string | null;
  ensurePiEngine(): PiAgentEngine;
  parkedWaitsExist(): boolean;
  parentNotificationsExist(): boolean;
  hasReconcilablePendingChannelReplies(): boolean;
  lastActivityAt(runId: string): number;
  maintenance: Pick<ReturnType<typeof makeAgentMaintenance>, "lastCompleted" | "retryAfter">;
}

export function makeAgentPeriodicAlarm(host: PeriodicAlarmHost) {
  function watchableRuns(): Array<{ id: string; status: string; started_at: number }> {
    const sql = host.sql();
    const parkedUntil = Date.now() - PARK_WATCH_GRACE_MS;
    const parked = host.parkedWaitsExist();
    const oldest = (status: string) =>
      parked
        ? sql
            .exec<{ id: string; status: string; started_at: number }>(
              `SELECT id, status, started_at FROM runs
               WHERE status = ? AND batched_into IS NULL
                 AND NOT EXISTS (SELECT 1 FROM parked_waits p WHERE p.run_id = runs.id AND p.until_at > ?)
               ORDER BY started_at LIMIT 1`,
              status,
              parkedUntil,
            )
            .toArray()
        : sql
            .exec<{ id: string; status: string; started_at: number }>(
              "SELECT id, status, started_at FROM runs WHERE status = ? AND batched_into IS NULL ORDER BY started_at LIMIT 1",
              status,
            )
            .toArray();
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
      const previous = sql.exec<{ v: string }>("SELECT v FROM runtime_kv WHERE k = ?", key).toArray()[0];
      if (previous?.v === marker) continue;
      console.error({
        message: "Agent turn stalled",
        event: "run_stalled",
        agentId: host.requireConfig().id,
        runId: run.id,
        status: run.status,
        ageMs: now - run.started_at,
        noProgressMs: now - lastProgressAt,
      });
      sql.exec("INSERT OR REPLACE INTO runtime_kv (k, v) VALUES (?, ?)", key, marker);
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
    if (watchableRuns().length > 0 && !host.alarmJobs().get(PI_ACTIVE_JOB)) {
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
      const latest = yield* Effect.promise(() => host.ensurePiEngine().getLatestMessageMeta());
      if (latest && latest.seq > host.maintenance.lastCompleted("dream")) {
        const backoff = host.maintenance.retryAfter("dream", latest.seq);
        candidates.push(Math.max(latest.createdAt + cfg.dreaming.idleSeconds * 1000, backoff));
      }
    }

    if (
      cfg.compactOnIdle?.enabled &&
      cfg.compactOnIdle.idleSeconds > 0 &&
      !host.activeRunId() &&
      host.sql()
        .exec(`SELECT 1 FROM runs WHERE status = 'queued' LIMIT 1`)
        .toArray().length === 0
    ) {
      const state = yield* Effect.promise(() => host.ensurePiEngine().getIdleCompactionState(cfg));
      const minTokens = cfg.compactOnIdle.minTokens ?? DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS;
      if (
        state &&
        state.latestSeq > host.maintenance.lastCompleted("idle_compact") &&
        state.activeTokens >= minTokens
      ) {
        const backoff = host.maintenance.retryAfter("idle_compact", state.latestSeq);
        candidates.push(Math.max(state.latestAt + cfg.compactOnIdle.idleSeconds * 1000, backoff));
      }
    }

    if (host.isDeleting() || !host.sqlReady()) return;

    // scheduleNextAlarm runs many times per turn (run start, VM lease save, progress, outbox,
    // run end). Only write when the due time actually moves: a job already due no later than what
    // we need (within a second) fires in time and re-arms itself.
    const existing = host.alarmJobs().get("camelrun:periodic");
    if (candidates.length > 0) {
      const earliest = Math.max(now + 250, Math.min(...candidates));
      // Only a FUTURE row is a valid de-dup target. A row with a past time is the job that is running
      // right now (or about to be deleted on completion), so skipping the push would leave nothing armed.
      // It must also not be EARLIER than needed: a stale early row (its candidate gone) would wake
      // the agent for nothing and break "never earlier than the owed row", so only a row within the
      // slack on either side is left alone.
      if (existing && existing.time > now && Math.abs(existing.time - earliest) <= PERIODIC_JOB_SLACK_MS) return;
      yield* Effect.promise(() => host.alarmJobs().push({
        id: "camelrun:periodic",
        fn: "camelrun_periodic",
        time: earliest,
        retry: "retry", // settlement delivery, input and run watch: never given up on
      }));
    } else if (existing) {
      yield* Effect.promise(() => host.alarmJobs().cancel("camelrun:periodic"));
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
      sql.exec(`SELECT 1 FROM runs WHERE status = 'queued' LIMIT 1`).toArray().length > 0 &&
      sql
        .exec(`SELECT 1 FROM runs WHERE status = 'input_required' AND batched_into IS NULL LIMIT 1`)
        .toArray().length === 0
    ) {
      return true;
    }
    if (cfg.dreaming?.enabled && cfg.dreaming.idleSeconds > 0 && !host.activeRunId()) {
      const latest = yield* Effect.promise(() => host.ensurePiEngine().getLatestMessageMeta());
      const backoff = latest ? host.maintenance.retryAfter("dream", latest.seq) : 0;
      if (
        latest &&
        latest.seq > host.maintenance.lastCompleted("dream") &&
        now - latest.createdAt >= cfg.dreaming.idleSeconds * 1000 &&
        now >= backoff
      ) {
        return true;
      }
    }
    if (
      cfg.compactOnIdle?.enabled &&
      cfg.compactOnIdle.idleSeconds > 0 &&
      !host.activeRunId() &&
      sql.exec(`SELECT 1 FROM runs WHERE status = 'queued' LIMIT 1`).toArray().length === 0
    ) {
      const state = yield* Effect.promise(() => host.ensurePiEngine().getIdleCompactionState(cfg));
      const minTokens = cfg.compactOnIdle.minTokens ?? DEFAULT_COMPACT_ON_IDLE_MIN_TOKENS;
      const backoff = state ? host.maintenance.retryAfter("idle_compact", state.latestSeq) : 0;
      if (
        state &&
        state.latestSeq > host.maintenance.lastCompleted("idle_compact") &&
        state.activeTokens >= minTokens &&
        now - state.latestAt >= cfg.compactOnIdle.idleSeconds * 1000 &&
        now >= backoff
      ) {
        return true;
      }
    }
    return false;
  });

  return { scheduleNextAlarm, hasDuePeriodicWork, reportStalledRuns };
}
