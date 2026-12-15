/**
 * camelRun's alarm scheduler: a few durable jobs multiplexed onto a Durable Object's one alarm.
 *
 * Jobs live in `camelrun_alarm_jobs` in the object's SQLite database. The alarm is armed no later than the
 * earliest due job. A job is an id, a function name, a due time and an optional JSON payload. A one-shot
 * job is deleted after it runs, unless it was pushed again while it ran. An interval job (`intervalMs`)
 * stays until it is cancelled: after each run its next time is the next multiple of the interval, kept in
 * memory only, so a job that ticks for the length of a run writes its row once. On a fresh isolate an
 * interval row is due at its stored time, which is in the past after a crash, so a restart runs it at once.
 *
 * The table is tiny (a handful of rows), so it is read once per isolate and then served from memory;
 * every write goes through to SQLite. Pushes and cancels that change nothing write nothing. Postponing
 * work can leave an earlier alarm in place. That wake checks the durable times before dispatch.
 *
 * This replaces the `agents` package's Lifecycle job queue (`cf_agents_jobs`). See
 * `migrateLegacyAgentsJobs` for the one-time carry-over.
 */

export type AlarmJobOutcome = void | "keep" | { readonly rescheduleAt: number };

/**
 * What a job's failures mean, stated on every push (never inferred from its name):
 * - `retry`: money- or state-critical work (settlement delivery, run watch, pi's recovery wake). Kept and
 *   retried forever, with the backoff capped at 10 minutes.
 * - `best-effort`: dropped after `BEST_EFFORT_MAX_FAILURES` consecutive failures (dream, idle compaction).
 */
export type AlarmJobRetry = "retry" | "best-effort";

export const BEST_EFFORT_MAX_FAILURES = 5;
/** A `retry` job reports every this many consecutive failures. */
export const REPEATED_FAILURE_REPORT_EVERY = 5;

export interface AlarmJob {
  readonly id: string;
  readonly fn: string;
  readonly time: number;
  readonly payload?: unknown;
  /** An interval job: kept after it runs and due again at the next multiple of this many ms. */
  readonly intervalMs?: number;
  /** Failure policy; a job without one is treated as `retry`. */
  readonly retry?: AlarmJobRetry;
}

export interface AlarmJobsOptions {
  readonly now?: () => number;
  /**
   * Armed before due jobs run, so an isolate that dies while one runs is woken again. A clean alarm
   * re-arms at the earliest job afterwards.
   */
  readonly deadmanMs?: number;
  /** Called on a job error; default `console.error`. */
  readonly onError?: (job: AlarmJob, error: unknown) => void;
  /** A best-effort job failed `failures` times in a row and was dropped. */
  readonly onDrop?: (job: AlarmJob, failures: number, error: unknown) => void;
  /** A retried job failed `failures` times in a row (every 5th); it stays. */
  readonly onRepeatedFailure?: (job: AlarmJob, failures: number, error: unknown) => void;
  /**
   * One-shot `best-effort` jobs for which this returns true have each attempt counted before it runs. An attempt that
   * never returns (the platform ends an alarm invocation after 15 minutes of wall time, and an isolate can die) then
   * still counts as a failure: the job backs off and is dropped after `BEST_EFFORT_MAX_FAILURES` attempts, instead of
   * holding the object awake by running again on every alarm. It costs one row write per attempt, so it is for rare,
   * slow jobs (a model call), not ticks.
   */
  readonly countAttemptsBeforeRun?: (job: AlarmJob) => boolean;
}

type Row = {
  id: string;
  fn: string;
  time: number;
  payload: string | null;
  interval_ms: number | null;
  errors: number;
  retry: string | null;
};

export const ALARM_JOBS_TABLE = "camelrun_alarm_jobs";
const DEFAULT_DEADMAN_MS = 30_000;
const ERROR_BACKOFF_MS = 30_000;
const MAX_ERROR_BACKOFF_MS = 10 * 60_000;

/** The next multiple of `interval` strictly after `now`. */
export function nextBoundary(now: number, interval: number): number {
  return (Math.floor(now / interval) + 1) * interval;
}

export class AlarmJobs {
  private readonly storage: DurableObjectStorage;
  private readonly now: () => number;
  private readonly deadmanMs: number;
  private readonly onError: (job: AlarmJob, error: unknown) => void;
  private readonly onDrop: (job: AlarmJob, failures: number, error: unknown) => void;
  private readonly onRepeatedFailure: (job: AlarmJob, failures: number, error: unknown) => void;
  private readonly countAttemptsBeforeRun: (job: AlarmJob) => boolean;
  private rows: Map<string, Row> | null = null;
  /** The alarm this isolate last set, `null` for none, `undefined` before it was read. */
  private armedAt: number | null | undefined;
  /** Interval jobs' next times after they ran in this isolate. */
  private readonly nextAfterRun = new Map<string, number>();
  /** Bumped by every push and cancel: a run's outcome applies only to the job as it claimed it. */
  private readonly revisions = new Map<string, number>();
  private readonly running = new Set<string>();
  private rearmQueue: Promise<void> = Promise.resolve();

  constructor(storage: DurableObjectStorage, options: AlarmJobsOptions = {}) {
    this.storage = storage;
    this.now = options.now ?? Date.now;
    this.deadmanMs = options.deadmanMs ?? DEFAULT_DEADMAN_MS;
    this.onError = options.onError ?? ((job, error) => {
      console.error(`alarm job ${job.id} (${job.fn}) failed`, error);
    });
    this.onDrop = options.onDrop ?? ((job, failures, error) => {
      console.error(`alarm job ${job.id} (${job.fn}) dropped after ${failures} consecutive failures`, error);
    });
    this.onRepeatedFailure = options.onRepeatedFailure ?? ((job, failures, error) => {
      console.error(`alarm job ${job.id} (${job.fn}) has failed ${failures} times in a row`, error);
    });
    this.countAttemptsBeforeRun = options.countAttemptsBeforeRun ?? (() => false);
  }

  private load(): Map<string, Row> {
    if (this.rows) return this.rows;
    const sql = this.storage.sql;
    sql.exec(
      `CREATE TABLE IF NOT EXISTS ${ALARM_JOBS_TABLE} (
         id TEXT PRIMARY KEY NOT NULL,
         fn TEXT NOT NULL,
         time INTEGER NOT NULL,
         payload TEXT,
         interval_ms INTEGER,
         errors INTEGER NOT NULL DEFAULT 0,
         retry TEXT
       ) WITHOUT ROWID`,
    );
    // A table the previous release created has no `retry` column; adding a nullable one is safe for a rollback
    // (its statements name their columns).
    if (!sql.exec<{ name: string }>(`PRAGMA table_info(${ALARM_JOBS_TABLE})`).toArray().some((c) => c.name === "retry")) {
      sql.exec(`ALTER TABLE ${ALARM_JOBS_TABLE} ADD COLUMN retry TEXT`);
    }
    const rows = new Map<string, Row>();
    for (const row of sql.exec<Row>(`SELECT id, fn, time, payload, interval_ms, errors, retry FROM ${ALARM_JOBS_TABLE}`)) {
      rows.set(row.id, { ...row });
    }
    this.rows = rows;
    return rows;
  }

  /**
   * Call first thing in `alarm()`: the platform cleared the alarm that fired, so the next re-arm
   * must set it even at the same time.
   */
  noteAlarmFired(): void {
    this.armedAt = null;
  }

  /** On a fresh isolate: read the jobs and re-arm, so a job left by a crashed isolate fires. */
  async start(): Promise<void> {
    this.load();
    await this.rearm();
  }

  /**
   * Delete the platform alarm, for an object about to wipe its storage. The only other alarm calls live in this
   * class, so the cached armed time cannot go stale.
   */
  async clearAlarm(): Promise<void> {
    await this.rearmQueue.catch(() => {});
    await this.storage.deleteAlarm();
    this.armedAt = null;
  }

  /** Drop in-memory state, as after `deleteAll()`. The next call reads the table again. */
  forget(): void {
    this.rows = null;
    this.armedAt = undefined;
    this.nextAfterRun.clear();
    this.revisions.clear();
  }

  get(id: string): AlarmJob | undefined {
    const row = this.load().get(id);
    return row ? toJob(row) : undefined;
  }

  list(): AlarmJob[] {
    return [...this.load().values()].map(toJob).sort((a, b) => a.time - b.time);
  }

  /** The time this job is next due at, as the alarm sees it. */
  dueAt(id: string): number | undefined {
    const row = this.load().get(id);
    return row ? this.effectiveTime(row) : undefined;
  }

  /**
   * Add or replace a job and re-arm. Writes nothing when an identical job exists. Replacing a job
   * resets an interval job's in-memory next time to `time`.
   */
  async push(job: AlarmJob): Promise<void> {
    this.pushSync(job);
    await this.rearm();
  }

  /** `push` without re-arming, for a caller that cannot wait (call `rearm()` after). */
  pushSync(job: AlarmJob): boolean {
    if (!Number.isFinite(job.time) || job.time < 0) throw new Error(`Invalid alarm job time: ${String(job.time)}`);
    const rows = this.load();
    const time = Math.floor(job.time);
    const payload = job.payload === undefined ? null : JSON.stringify(job.payload);
    const intervalMs = job.intervalMs && job.intervalMs > 0 ? Math.floor(job.intervalMs) : null;
    const retry = job.retry === "best-effort" ? "best-effort" : "retry";
    const existing = rows.get(job.id);
    this.bump(job.id);
    if (
      existing &&
      existing.fn === job.fn &&
      existing.time === time &&
      existing.payload === payload &&
      existing.interval_ms === intervalMs &&
      existing.retry === retry &&
      existing.errors === 0
    ) {
      return false;
    }
    this.storage.sql.exec(
      `INSERT INTO ${ALARM_JOBS_TABLE} (id, fn, time, payload, interval_ms, errors, retry) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)
       ON CONFLICT(id) DO UPDATE SET fn = excluded.fn, time = excluded.time, payload = excluded.payload,
         interval_ms = excluded.interval_ms, errors = 0, retry = excluded.retry`,
      job.id,
      job.fn,
      time,
      payload,
      intervalMs,
      retry,
    );
    rows.set(job.id, { id: job.id, fn: job.fn, time, payload, interval_ms: intervalMs, errors: 0, retry });
    this.nextAfterRun.delete(job.id);
    return true;
  }

  async cancel(id: string): Promise<boolean> {
    const removed = this.cancelSync(id);
    if (removed) await this.rearm("exact");
    return removed;
  }

  cancelSync(id: string): boolean {
    const rows = this.load();
    this.bump(id);
    if (!rows.has(id)) return false;
    this.storage.sql.exec(`DELETE FROM ${ALARM_JOBS_TABLE} WHERE id = ?1`, id);
    rows.delete(id);
    this.nextAfterRun.delete(id);
    return true;
  }

  /** The earliest time the alarm must fire at, or `null` when no job waits. Running jobs are left out. */
  nextAlarmTime(): number | null {
    let next: number | null = null;
    for (const row of this.load().values()) {
      if (this.running.has(row.id)) continue;
      const t = this.effectiveTime(row);
      next = next === null ? t : Math.min(next, t);
    }
    return next;
  }

  /**
   * Reuse a wake that already covers the earliest job. After an explicit cancellation or a
   * completed dispatch, move to the exact next job so a cancelled wake or deadman can retire.
   * Serialized so the last calculation wins.
   */
  rearm(mode?: "exact"): Promise<void> {
    const next = this.rearmQueue.catch(() => {}).then(async () => {
      if (this.armedAt === undefined) this.armedAt = await this.storage.getAlarm();
      const due = this.nextAlarmTime();
      if (due === null) {
        if (this.armedAt !== null && !this.running.size) {
          await this.storage.deleteAlarm();
          this.armedAt = null;
        }
        return;
      }
      const now = this.now();
      const at = Math.max(due, now + 1);
      // Keep the deadman until dispatch returns, including during a job's own rearm.
      if (this.armedAt === at) return;
      if (this.armedAt !== null && this.armedAt < at && (mode !== "exact" || due <= now || this.running.size)) return;
      await this.storage.setAlarm(at);
      this.armedAt = at;
    });
    this.rearmQueue = next;
    return next;
  }

  /**
   * Run every due job once, in due order, then re-arm. Call it from `alarm()`. Each job runs on its own:
   * one that throws is retried later with backoff, the others still run. A job still running in this
   * isolate (an overlapping alarm) is skipped. Returns the ids it ran.
   */
  async runDue(dispatch: (job: AlarmJob) => Promise<AlarmJobOutcome>): Promise<string[]> {
    const now = this.now();
    const due = [...this.load().values()]
      .filter((row) => !this.running.has(row.id) && this.effectiveTime(row) <= now)
      .sort((a, b) => this.effectiveTime(a) - this.effectiveTime(b));
    const ran: string[] = [];
    if (due.length > 0) {
      const deadman = now + this.deadmanMs;
      await this.storage.setAlarm(deadman);
      this.armedAt = deadman;
    }
    for (const stale of due) {
      const row = this.load().get(stale.id);
      if (!row || this.running.has(row.id) || this.effectiveTime(row) > now) continue;
      const job = toJob(row);
      // A counted attempt is recorded as a failure before it runs; success below clears it.
      const counted = row.interval_ms === null && row.retry === "best-effort" && this.countAttemptsBeforeRun(job);
      const dueTime = row.time;
      if (counted) {
        if (row.errors >= BEST_EFFORT_MAX_FAILURES) {
          // Earlier attempts never came back (the invocation was ended under them): give up, as after thrown errors.
          const failures = row.errors;
          this.cancelSync(row.id);
          this.report(() => this.onDrop(job, failures, new Error(`${failures} attempts did not finish`)));
          continue;
        }
        this.chargeAttempt(row);
      }
      const revision = this.revision(row.id);
      this.running.add(row.id);
      ran.push(row.id);
      let outcome: AlarmJobOutcome = undefined;
      let failed = false;
      let failure: unknown;
      try {
        outcome = await dispatch(job);
      } catch (error) {
        failed = true;
        failure = error;
        this.onError(job, error);
      } finally {
        this.running.delete(row.id);
      }
      if (this.revision(row.id) !== revision) continue; // pushed or cancelled while it ran
      const current = this.load().get(row.id);
      if (!current) continue;
      if (failed) {
        this.recordError(current, job, failure, counted);
        continue;
      }
      if (counted && outcome === undefined) {
        this.cancelSync(current.id); // done: the row (and the attempt counted on it) goes
        continue;
      }
      if (counted && outcome === "keep" && current.time !== dueTime) {
        this.storage.sql.exec(`UPDATE ${ALARM_JOBS_TABLE} SET time = ?1, errors = 0 WHERE id = ?2`, dueTime, current.id);
        current.time = dueTime;
        current.errors = 0;
      } else if (current.errors > 0) {
        this.storage.sql.exec(`UPDATE ${ALARM_JOBS_TABLE} SET errors = 0 WHERE id = ?1`, current.id);
        current.errors = 0;
      }
      if (current.interval_ms !== null) {
        if (typeof outcome === "object" && outcome && Number.isFinite(outcome.rescheduleAt)) {
          this.nextAfterRun.set(current.id, Math.floor(outcome.rescheduleAt));
        } else {
          this.nextAfterRun.set(current.id, nextBoundary(this.now(), current.interval_ms));
        }
        continue;
      }
      if (outcome === "keep") continue;
      if (typeof outcome === "object" && outcome && Number.isFinite(outcome.rescheduleAt)) {
        const time = Math.floor(outcome.rescheduleAt);
        if (time !== current.time) {
          this.storage.sql.exec(`UPDATE ${ALARM_JOBS_TABLE} SET time = ?1 WHERE id = ?2`, time, current.id);
          current.time = time;
        }
        continue;
      }
      this.cancelSync(current.id);
    }
    await this.rearm("exact");
    return ran;
  }

  /** Count an attempt before it runs: the row says it failed and when to try again, until it returns. */
  private chargeAttempt(row: Row): void {
    const errors = row.errors + 1;
    const time = this.now() + backoffMs(errors);
    this.storage.sql.exec(`UPDATE ${ALARM_JOBS_TABLE} SET time = ?1, errors = ?2 WHERE id = ?3`, time, errors, row.id);
    row.time = time;
    row.errors = errors;
  }

  private recordError(row: Row, job: AlarmJob, error: unknown, alreadyCounted = false): void {
    if (alreadyCounted) {
      // chargeAttempt already wrote this failure and its backoff.
      if (row.errors >= BEST_EFFORT_MAX_FAILURES) {
        this.cancelSync(row.id);
        this.report(() => this.onDrop(job, row.errors, error));
      }
      return;
    }
    const errors = row.errors + 1;
    if (row.retry === "best-effort" && errors >= BEST_EFFORT_MAX_FAILURES) {
      this.cancelSync(row.id);
      this.report(() => this.onDrop(job, errors, error));
      return;
    }
    if (errors % REPEATED_FAILURE_REPORT_EVERY === 0) this.report(() => this.onRepeatedFailure(job, errors, error));
    const time = this.now() + backoffMs(errors);
    this.storage.sql.exec(`UPDATE ${ALARM_JOBS_TABLE} SET time = ?1, errors = ?2 WHERE id = ?3`, time, errors, row.id);
    row.time = time;
    row.errors = errors;
    this.nextAfterRun.delete(row.id);
  }

  private report(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      console.error("alarm job report failed", error);
    }
  }

  private effectiveTime(row: Row): number {
    const after = this.nextAfterRun.get(row.id);
    return after === undefined ? row.time : Math.max(row.time, after);
  }

  private revision(id: string): number {
    return this.revisions.get(id) ?? 0;
  }

  private bump(id: string): void {
    this.revisions.set(id, this.revision(id) + 1);
  }
}

function backoffMs(errors: number): number {
  return Math.min(ERROR_BACKOFF_MS * 2 ** (errors - 1), MAX_ERROR_BACKOFF_MS);
}

function toJob(row: Row): AlarmJob {
  return {
    id: row.id,
    fn: row.fn,
    time: row.time,
    ...(row.payload !== null ? { payload: JSON.parse(row.payload) as unknown } : {}),
    ...(row.interval_ms !== null ? { intervalMs: row.interval_ms } : {}),
    retry: row.retry === "best-effort" ? "best-effort" : "retry",
  };
}

/**
 * The legacy `agents` Lifecycle job queue, as camelRun used it before the scheduler above:
 * host jobs (`camelrun:*`, owner `host`) and the pi wake (owner `pi-harness`, id `pi-wake`, or
 * `pi-wake:<session>` before pi 1.4).
 */
export interface LegacyAgentsJobs {
  /** camelRun's own jobs, to push unchanged. */
  readonly host: AlarmJob[];
  /** The earliest pi wake due time, if one was pending. */
  readonly piWakeAt?: number;
}

/**
 * Read and clear the pending rows of the `agents` package's `cf_agents_jobs` table, once. The table
 * itself stays: dropping it is a schema change that a rollback to the previous release would need
 * back (that release creates and reads it on every alarm), so the drop belongs to a later
 * contract deploy. Its rows are deleted once carried over, so a second call finds none and a
 * rollback does not replay jobs the new scheduler already ran. Returns undefined when there is no
 * such table.
 */
export function takeLegacyAgentsJobs(sql: SqlStorage): LegacyAgentsJobs | undefined {
  const exists = sql
    .exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cf_agents_jobs' LIMIT 1`)
    .toArray().length > 0;
  if (!exists) return undefined;
  const rows = sql
    .exec<{ id: string; capability: string; fn: string; time: number; payload: string | null }>(
      `SELECT id, capability, fn, time, payload FROM cf_agents_jobs`,
    )
    .toArray();
  const host: AlarmJob[] = [];
  let piWakeAt: number | undefined;
  for (const row of rows) {
    if (row.capability === "host" && row.id.startsWith("camelrun:")) {
      host.push({
        id: row.id,
        fn: row.fn,
        time: Number(row.time),
        ...(row.payload !== null ? { payload: JSON.parse(row.payload) as unknown } : {}),
      });
    } else if (row.capability === "pi-harness" && row.fn === "wake") {
      piWakeAt = piWakeAt === undefined ? Number(row.time) : Math.min(piWakeAt, Number(row.time));
    }
  }
  if (rows.length > 0) sql.exec(`DELETE FROM cf_agents_jobs`);
  return { host, ...(piWakeAt !== undefined ? { piWakeAt } : {}) };
}
