import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { AlarmJobs } from "../lib/alarm-jobs.ts";
import type { AgentConfig } from "../types.ts";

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

interface AgentMaintenanceHost {
  sql(): SqlStorage;
  sqlReady(): boolean;
  isDeleting(): boolean;
  activeRunId(): string | null;
  readConfigOrNull(): AgentConfig | null;
  jobs: Pick<AlarmJobs, "get" | "push">;
  trackAuxiliaryWork<T>(run: () => Promise<T>): Promise<T>;
  getLatestMessageMeta(): Promise<{ seq: number } | null>;
  consolidateDream(): Promise<unknown>;
  runIdleCompaction(cfg: AgentConfig, latestAt: number): Promise<unknown>;
  scheduleNextAlarm(): Promise<void>;
}

export function makeAgentMaintenance(host: AgentMaintenanceHost) {
  const lastCompleted = { dream: 0, idle_compact: 0 };
  const failures = { dream: emptyFailure(), idle_compact: emptyFailure() };

  function load(): void {
    const sql = host.sql();
    for (const kind of ["dream", "idle_compact"] as const) {
      const row = sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = ?1 LIMIT 1`, markers[kind]).toArray()[0];
      if (row?.v) lastCompleted[kind] = Number(row.v) || 0;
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
    host.sql().exec(
      `INSERT INTO runtime_kv (k, v) VALUES (?1, ?2)
       ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      markers[kind],
      String(lastCompleted[kind]),
    );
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
    host.sql().exec(
      `INSERT OR REPLACE INTO runtime_kv (k, v) VALUES (?1, ?2)`,
      `maintenance_failure:${kind}`,
      JSON.stringify(state),
    );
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

  function hasQueuedRun(): boolean {
    return host.sql().exec(`SELECT 1 FROM runs WHERE status = 'queued' LIMIT 1`).toArray().length > 0;
  }

  const runDream = Effect.fn("AgentMaintenance.runDream")(function*() {
    if (host.isDeleting()) return;
    const cfg = host.readConfigOrNull();
    if (!cfg || !cfg.dreaming?.enabled) return;
    if (host.activeRunId() || hasQueuedRun()) {
      const now = yield* Clock.currentTimeMillis;
      yield* request(() => pushJob("camelrun:dream", "camelrun_dream", undefined, now + MAINTENANCE_BUSY_RETRY_MS));
      return;
    }
    const latest = yield* request(() => host.getLatestMessageMeta());
    if (host.isDeleting()) return;
    yield* finishJob("dream", cfg.id, latest?.seq ?? null, () => host.consolidateDream());
  });

  const runIdleCompaction = Effect.fn("AgentMaintenance.runIdleCompaction")(function*(payload: unknown) {
    if (host.isDeleting()) return;
    const cfg = host.readConfigOrNull();
    if (!cfg || !cfg.compactOnIdle?.enabled) return;
    const p = payload as { latestAt?: unknown; latestSeq?: unknown } | undefined;
    const latestAt = Number(p?.latestAt);
    const latestSeq = Number(p?.latestSeq);
    if (!Number.isFinite(latestAt)) return;
    if (host.activeRunId() || hasQueuedRun()) {
      const now = yield* Clock.currentTimeMillis;
      yield* request(() => pushJob("camelrun:idle-compact", "camelrun_idle_compact", payload, now + MAINTENANCE_BUSY_RETRY_MS));
      return;
    }
    yield* finishJob("idle_compact", cfg.id, Number.isFinite(latestSeq) ? latestSeq : null, () => host.runIdleCompaction(cfg, latestAt));
  });

  return {
    load,
    reset,
    pushJob,
    markCompleted,
    runDream,
    runIdleCompaction,
    lastCompleted: (kind: MaintenanceKind) => lastCompleted[kind],
    retryAfter(kind: MaintenanceKind, seq: number): number {
      const failed = failures[kind];
      return failed.seq === seq || failed.seq === 0 ? failed.retryAfter : 0;
    },
    isInBackoff(kind: MaintenanceKind, seq: number, now: number): boolean {
      const failed = failures[kind];
      return (failed.seq === seq || failed.seq === 0) && now < failed.retryAfter;
    },
    get idleFailure() { return failures.idle_compact; },
  };
}
