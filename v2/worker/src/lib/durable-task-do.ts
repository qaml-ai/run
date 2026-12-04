/**
 * The `durable_object` engine of durable tasks (`lib/durable-task.ts`): one `DurableTaskDO` per instance (named
 * `<task>/<instance id>`), which runs the task's `DurableWorkflow` class (`lib/durable-workflow.ts`) with the same
 * step semantics as Cloudflare Workflows, driven by its alarm.
 *
 * How an instance runs:
 * - `start` stores the instance (`queued`) and its params, once: a second start with the same id is `created: false`.
 * - Each alarm replays `run(event, step)` from the top, as Workflows does when an instance resumes. A step whose
 *   result is stored returns it without running again; a step that failed for good throws its stored error again.
 * - A step attempt is marked in flight before its callback runs and its outcome is written (and `sync()`ed) before
 *   `step.do` returns, so a completed step is never re-run after an eviction or a restart. An attempt the object did
 *   not live to finish counts as a failed attempt, as a crash mid-step does on Workflows (at least once).
 * - A failed attempt is retried by the step's own config, with Workflows' defaults and arithmetic (`retryDelayMs`):
 *   `limit` retries after the first attempt, each after `delay` (constant), `delay * n` (linear) or
 *   `delay * 2^(n-1)` (exponential). The wait is the alarm: the replay stops there (its promise is left pending,
 *   never rejected into the flow's code) and the next alarm picks it up. A `NonRetryableError` is not retried.
 *   When retries run out, or on a `NonRetryableError`, `step.do` throws the error to the flow, which may catch it.
 * - `step.sleep` / `step.sleepUntil` store their wake time and wait on the alarm too (`waiting`).
 * - `run` returning ends the instance `complete` with its output; throwing ends it `errored` with the error.
 * - `restart` discards the instance's step results and runs it again from the top with the same params.
 *
 * The alarm: each drive first arms a deadman (`DEADMAN_MS` ahead) and keeps pushing it forward while it runs, so an
 * object evicted mid-step (its alarm handler gone) is woken within `DEADMAN_MS`; when the drive ends, the alarm is set
 * from the stored instance (its wake time, now for a restart that arrived meanwhile, or none once it finished). A fresh
 * object that finds a drive cut short arms the alarm at once. (`lib/alarm-jobs.ts` does not fit: an alarm that
 * overlaps a running job re-arms without the deadman, which would leave a long step unprotected.)
 *
 * `status` reports the state, the output, and the error of an errored instance (or the last error of a step that is
 * waiting to retry, which Workflows does not report).
 */
import { DurableObject, type WorkflowEvent, type WorkflowSleepDuration, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { DoSqlite } from "../effect/do-sqlite.ts";
import { durableWorkflowClass, isValidDurableTaskId, type DurableTaskState, type DurableTaskStatus } from "./durable-task.ts";
import { durableObjectEngineContext, runDurableWorkflow } from "./durable-workflow.ts";

const INSTANCE = "instance";
/** How soon an evicted drive is woken again, and how often a running drive pushes that deadman forward. */
const DEADMAN_MS = 15_000;
const HEARTBEAT_MS = 5_000;
/** Workflows' step name limit. */
const MAX_STEP_NAME = 256;
/** A drive that finds its class missing (a rollback without it) tries again this much later. */
const CLASS_MISSING_RETRY_MS = 60_000;

type ErrorInfo = { name: string; message: string };
type InstanceState = "queued" | "running" | "waiting" | "complete" | "errored";

export interface DurableTaskInstanceRecord {
  v: 1;
  task: string;
  id: string;
  params: unknown;
  state: InstanceState;
  /** Bumped by `restart`: step results of an older generation are not read again. */
  generation: number;
  createdAt: number;
  startedAt: number | null;
  updatedAt: number;
  finishedAt: number | null;
  error: ErrorInfo | null;
  output: unknown;
  /** When the next drive is due (a retry or a sleep), while running or waiting. */
  wakeAt: number | null;
}

interface StepRecord {
  v: 1;
  name: string;
  count: number;
  /** Attempts begun, the one in flight included. */
  attempts: number;
  inFlight: boolean;
  status: "pending" | "complete" | "failed";
  value?: unknown;
  error?: ErrorInfo;
  lastError?: ErrorInfo;
  nextAttemptAt?: number | null;
}

interface SleepRecord {
  v: 1;
  wakeAt: number;
  done: boolean;
}

/** One step attempt, as `beforeAttempt` sees it. */
export interface DurableTaskAttempt {
  task: string;
  instanceId: string;
  step: string;
  count: number;
  attempt: number;
}

export interface DurableTaskStepSummary {
  step: string;
  count: number;
  status: StepRecord["status"];
  attempts: number;
  inFlight: boolean;
  error: ErrorInfo | null;
  nextAttemptAt: number | null;
}

// ---- Durations and step config (Workflows' rules) ----------------------------------------------------------------

const UNIT_MS: Record<string, number> = {
  millisecond: 1, second: 1_000, minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000,
  month: 2_592_000_000, year: 31_536_000_000,
};
const isMilliseconds = Schema.is(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)));
const isBackoff = Schema.is(Schema.Literals(["constant", "linear", "exponential"]));

/** A Workflows duration (`"10 seconds"`, `"1 minute"`, or milliseconds) in milliseconds. */
export function durationMs(value: unknown): number {
  if (isMilliseconds(value)) return value;
  if (typeof value === "string") {
    const m = /^\s*(\d+(?:\.\d+)?)\s*(millisecond|second|minute|hour|day|week|month|year)s?\s*$/i.exec(value);
    if (m) return Number(m[1]) * UNIT_MS[m[2]!.toLowerCase()]!;
  }
  throw new NonRetryableError(`"${String(value).slice(0, 40)}" is not a duration (milliseconds, or like "30 seconds")`);
}

export interface ResolvedStepConfig {
  limit: number;
  delayMs: number;
  backoff: "constant" | "linear" | "exponential";
  timeoutMs: number;
}

/** Workflows' defaults for what a step config leaves out (miniflare's engine, workflows-shared). */
export const DEFAULT_STEP_CONFIG = { retries: { limit: 5, delay: 1_000, backoff: "exponential" }, timeout: "10 minutes" } as const;

export function resolveStepConfig(config: WorkflowStepConfig | undefined): ResolvedStepConfig {
  const retries = { ...DEFAULT_STEP_CONFIG.retries, ...(config?.retries ?? {}) };
  const limit = Number(retries.limit);
  if (!Number.isInteger(limit) || limit < 0) throw new NonRetryableError(`step retries.limit ${String(retries.limit)} is not a whole number >= 0`);
  const backoff = retries.backoff ?? "exponential";
  if (!isBackoff(backoff)) {
    throw new NonRetryableError(`step retries.backoff "${String(backoff)}" is not constant, linear or exponential`);
  }
  if (typeof retries.delay === "function") throw new NonRetryableError("a delay function is not supported by the durable_object engine");
  return { limit, delayMs: durationMs(retries.delay), backoff, timeoutMs: durationMs(config?.timeout ?? DEFAULT_STEP_CONFIG.timeout) };
}

/** The wait before the retry that follows failed attempt `attempt` (1-based), as Workflows computes it. */
export function retryDelayMs(config: ResolvedStepConfig, attempt: number): number {
  switch (config.backoff) {
    case "exponential": return config.delayMs * 2 ** (attempt - 1);
    case "linear": return config.delayMs * attempt;
    default: return config.delayMs;
  }
}

function errorInfo(error: unknown): ErrorInfo {
  if (error instanceof Error) return { name: error.name || "Error", message: error.message };
  if (typeof error === "object" && error !== null && typeof (error as { message?: unknown }).message === "string") {
    return { name: String((error as { name?: unknown }).name ?? "Error"), message: (error as { message: string }).message };
  }
  return { name: "Error", message: String(error) };
}

/** Workflows' test for a non-retryable error: its name, or a message that starts with it (over RPC). */
function isNonRetryable(error: unknown): boolean {
  const info = errorInfo(error);
  return info.name === "NonRetryableError" || info.message.startsWith("NonRetryableError");
}

function rebuildError(info: ErrorInfo): Error {
  const error = info.name === "NonRetryableError" ? new NonRetryableError(info.message) : new Error(info.message);
  if (error.name !== info.name) Object.defineProperty(error, "name", { value: info.name, configurable: true, writable: true });
  return error;
}

const fatal = (message: string): ErrorInfo => ({ name: "WorkflowFatalError", message });

const call = <A>(run: () => PromiseLike<A>) => Effect.tryPromise({ try: run, catch: (error) => error });

class TaskRecords {
  private readonly storage: DurableObjectStorage;
  private readonly db: DoSqlite["Service"];

  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    this.db = Effect.runSync(DoSqlite.pipe(Effect.provide(DoSqlite.fromStorage(storage))));
  }

  get<A>(key: string): A | undefined {
    return this.storage.kv.get<A>(key);
  }

  /** SQLite transactions also cover KV, which keeps existing keys and structured-clone payloads. */
  transaction<A>(run: (kv: DurableObjectStorage["kv"]) => A & (A extends PromiseLike<unknown> ? never : unknown)) {
    return this.db.transactionSync<A>(() => run(this.storage.kv)).pipe(Effect.mapError((error) => error.cause));
  }

  /** Writes `entries` if this replay's generation is still the instance's (a restart supersedes it). */
  readonly write = Effect.fn("DurableTask.write")(function*(
    this: TaskRecords, generation: number, entries: Record<string, unknown>, patch?: Partial<DurableTaskInstanceRecord>,
  ) {
    const updatedAt = yield* Clock.currentTimeMillis;
    const written = yield* this.transaction((kv) => {
      const current = kv.get<DurableTaskInstanceRecord>(INSTANCE);
      if (!current || current.generation !== generation) return false;
      for (const [key, value] of Object.entries(entries)) kv.put(key, value);
      if (patch) kv.put(INSTANCE, { ...current, ...patch, updatedAt });
      return true;
    });
    if (written) yield* call(() => this.storage.sync());
    return written;
  });
}

// ---- One replay of `run` -----------------------------------------------------------------------------------------

type Stop =
  | { kind: "suspend"; until: number; state: "running" | "waiting" }
  | { kind: "fatal"; error: ErrorInfo }
  | { kind: "superseded" };

const never = <T>() => new Promise<T>(() => {});

class Replay {
  readonly stopped: Promise<Stop>;
  private stop!: (stop: Stop) => void;
  private closed = false;
  private readonly counts = new Map<string, number>();
  private readonly attempts = new Set<Promise<unknown>>();
  readonly step: WorkflowStep;
  private readonly records: TaskRecords;
  private readonly instance: DurableTaskInstanceRecord;
  private readonly beforeAttempt: (attempt: DurableTaskAttempt) => Promise<void>;

  constructor(
    records: TaskRecords,
    instance: DurableTaskInstanceRecord,
    beforeAttempt: (attempt: DurableTaskAttempt) => Promise<void>,
  ) {
    this.records = records;
    this.instance = instance;
    this.beforeAttempt = beforeAttempt;
    this.stopped = new Promise((resolve) => (this.stop = resolve));
    this.step = {
      do: (name: string, configOrCallback: unknown, maybeCallback?: unknown) => this.do(name, configOrCallback, maybeCallback),
      sleep: (name: string, duration: WorkflowSleepDuration) => this.sleepUntil(name, null, duration),
      sleepUntil: (name: string, timestamp: Date | number) => this.sleepUntil(name, timestamp, null),
      waitForEvent: () => this.halt({ kind: "fatal", error: fatal("step.waitForEvent is not supported by the durable_object engine") }),
    } as unknown as WorkflowStep;
  }

  /** Ends this replay (the first stop wins) and leaves the caller's promise pending: the flow sees nothing. */
  private halt<T>(stop: Stop): Promise<T> {
    if (!this.closed) {
      this.closed = true;
      this.stop(stop);
    }
    return never<T>();
  }

  /** Every attempt this replay began has settled (its outcome is written), for the drive to finish after. */
  async settled(): Promise<void> {
    while (this.attempts.size > 0) await Promise.allSettled([...this.attempts]);
  }

  private nextCount(kind: string, name: string): number {
    const key = `${kind}:${name}`;
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    return n;
  }

  private key(kind: "step" | "sleep", name: string, count: number): string {
    return `${kind}:${this.instance.generation}:${name}#${count}`;
  }

  private write(entries: Record<string, unknown>, instancePatch?: Partial<DurableTaskInstanceRecord>): Promise<boolean> {
    return Effect.runPromise(this.records.write(this.instance.generation, entries, instancePatch));
  }

  private async do(name: string, configOrCallback: unknown, maybeCallback?: unknown): Promise<unknown> {
    if (this.closed) return never();
    const hasConfig = typeof configOrCallback !== "function";
    const callback = hasConfig ? maybeCallback : configOrCallback;
    const rawConfig = (hasConfig ? configOrCallback : undefined) as WorkflowStepConfig | undefined;
    if (typeof name !== "string" || name.length === 0 || name.length > MAX_STEP_NAME) {
      return this.halt({ kind: "fatal", error: fatal(`step name "${String(name).slice(0, 60)}" is empty or longer than ${MAX_STEP_NAME} characters`) });
    }
    if (typeof callback !== "function") return this.halt({ kind: "fatal", error: fatal(`step "${name}" requires a callback function`) });
    const runStep = callback as (ctx: unknown) => unknown;
    let config: ResolvedStepConfig;
    try {
      config = resolveStepConfig(rawConfig);
    } catch (error) {
      return this.halt({ kind: "fatal", error: fatal(`step "${name}": ${errorInfo(error).message}`) });
    }
    const count = this.nextCount("step", name);
    const key = this.key("step", name, count);
    let rec: StepRecord = this.records.get<StepRecord>(key) ?? {
      v: 1, name, count, attempts: 0, inFlight: false, status: "pending",
    };
    if (rec.status === "complete") return rec.value;
    if (rec.status === "failed") throw rebuildError(rec.error ?? fatal("step failed"));

    let error: unknown;
    if (rec.inFlight) {
      // The object did not live to finish this attempt (an eviction or a crash): it failed.
      error = Object.assign(new Error(`attempt ${rec.attempts} of step "${name}" was interrupted (the object restarted)`), {
        name: "DurableTaskInterruptedError",
      });
    }
    for (;;) {
      if (error !== undefined) {
        const info = errorInfo(error);
        if (!isNonRetryable(error) && rec.attempts <= config.limit) {
          const at = Date.now() + retryDelayMs(config, rec.attempts);
          rec = { ...rec, inFlight: false, lastError: info, nextAttemptAt: at };
          if (!(await this.write({ [key]: rec }, { error: info }))) return this.halt({ kind: "superseded" });
          error = undefined;
        } else {
          rec = { ...rec, inFlight: false, status: "failed", error: info, nextAttemptAt: null };
          if (!(await this.write({ [key]: rec }))) return this.halt({ kind: "superseded" });
          throw error instanceof Error ? error : rebuildError(info);
        }
      }
      if (rec.nextAttemptAt && rec.nextAttemptAt > Date.now()) return this.halt({ kind: "suspend", until: rec.nextAttemptAt, state: "running" });
      if (this.closed) return never();

      const attempt = rec.attempts + 1;
      rec = { ...rec, attempts: attempt, inFlight: true, nextAttemptAt: null };
      if (!(await this.write({ [key]: rec }))) return this.halt({ kind: "superseded" });
      const run = (async () => {
        await this.beforeAttempt({ task: this.instance.task, instanceId: this.instance.id, step: name, count, attempt });
        return await Effect.runPromise(withTimeout(
          () => Promise.resolve().then(() => runStep({ attempt, step: { name, count }, config: rawConfig ?? {} })),
          config.timeoutMs,
          name,
        ));
      })();
      this.attempts.add(run);
      let value: unknown;
      try {
        value = await run;
      } catch (caught) {
        error = caught;
        continue;
      } finally {
        this.attempts.delete(run);
      }
      rec = { ...rec, inFlight: false, status: "complete", value, nextAttemptAt: null };
      try {
        if (!(await this.write({ [key]: rec }, rec.lastError ? { error: null } : undefined))) return this.halt({ kind: "superseded" });
      } catch (writeError) {
        return this.halt({ kind: "fatal", error: fatal(`the result of step "${name}" cannot be stored: ${errorInfo(writeError).message}`) });
      }
      return value;
    }
  }

  private async sleepUntil(name: string, timestamp: Date | number | null, duration: WorkflowSleepDuration | null): Promise<void> {
    if (this.closed) return never();
    const count = this.nextCount("sleep", name);
    const key = this.key("sleep", name, count);
    let rec = this.records.get<SleepRecord>(key);
    if (!rec) {
      let wakeAt: number;
      try {
        wakeAt = timestamp !== null ? new Date(timestamp).getTime() : Date.now() + durationMs(duration);
      } catch (error) {
        return this.halt({ kind: "fatal", error: fatal(`sleep "${name}": ${errorInfo(error).message}`) });
      }
      if (!Number.isFinite(wakeAt)) return this.halt({ kind: "fatal", error: fatal(`sleep "${name}" has no valid wake time`) });
      rec = { v: 1, wakeAt, done: false };
      if (!(await this.write({ [key]: rec }))) return this.halt({ kind: "superseded" });
    }
    if (rec.done) return;
    if (rec.wakeAt > Date.now()) return this.halt({ kind: "suspend", until: rec.wakeAt, state: "waiting" });
    if (!(await this.write({ [key]: { ...rec, done: true } }))) return this.halt({ kind: "superseded" });
  }
}

const withTimeout = Effect.fn("DurableTask.attempt")(function*<T>(run: () => Promise<T>, ms: number, step: string): Effect.fn.Return<T, unknown> {
  const timeout = Effect.callback<never, Error>((resume) => {
    const timer = setTimeout(() => resume(Effect.fail(
      Object.assign(new Error(`step "${step}" timed out after ${ms} ms`), { name: "WorkflowTimeoutError" }),
    )), ms);
    return Effect.sync(() => clearTimeout(timer));
  });
  return yield* Effect.raceFirst(call(run), timeout);
});

// ---- The object ------------------------------------------------------------------------------------------------

const ACTIVE = new Set<InstanceState>(["queued", "running", "waiting"]);

export class DurableTaskDO<E = unknown> extends DurableObject<E> {
  /** A drive runs in this object now (an overlapping alarm leaves it alone). */
  private driving = false;
  private readonly records: TaskRecords;

  constructor(ctx: DurableObjectState, env: E) {
    super(ctx, env);
    this.records = new TaskRecords(ctx.storage);
    // A fresh object whose instance is still active (its last drive was cut short, or an alarm was lost) arms the
    // alarm for when it is due, so it resumes without waiting for the deadman.
    void ctx.blockConcurrencyWhile(async () => {
      const r = this.record();
      if (!r || !ACTIVE.has(r.state)) return;
      const due = Math.max(Date.now(), r.wakeAt ?? 0);
      const armed = await ctx.storage.getAlarm();
      if (armed === null || armed > due) await ctx.storage.setAlarm(due);
    });
  }

  /** Called before each step attempt runs; a test fixture overrides it to simulate an eviction mid-flow. */
  protected async beforeAttempt(_attempt: DurableTaskAttempt): Promise<void> {}

  private record(): DurableTaskInstanceRecord | undefined {
    return this.records.get<DurableTaskInstanceRecord>(INSTANCE);
  }

  /** Starts the instance once; `created: false` when this object already holds it (in any state). */
  async start(task: string, id: string, params: unknown): Promise<{ created: boolean }> {
    if (!isValidDurableTaskId(id)) throw new Error(`invalid_request: durable task id "${String(id).slice(0, 120)}" is not valid`);
    if (!durableWorkflowClass(task)) throw new Error(`durable_task_class_not_registered: ${task} has no durable_object class`);
    return Effect.runPromise(this.startInstance(task, id, params));
  }

  private readonly startInstance = Effect.fn("DurableTask.startInstance")(function*(this: DurableTaskDO<E>, task: string, id: string, params: unknown) {
    const now = yield* Clock.currentTimeMillis;
    const created = yield* this.records.transaction((kv) => {
      const existing = kv.get<DurableTaskInstanceRecord>(INSTANCE);
      if (existing) {
        if (existing.task !== task || existing.id !== id) throw new Error(`this object holds ${existing.task}/${existing.id}, not ${task}/${id}`);
        return false;
      }
      kv.put(INSTANCE, {
        v: 1, task, id, params, state: "queued", generation: 1, createdAt: now, startedAt: null, updatedAt: now,
        finishedAt: null, error: null, output: null, wakeAt: null,
      } satisfies DurableTaskInstanceRecord);
      return true;
    });
    if (created) {
      yield* call(() => this.ctx.storage.setAlarm(now));
      yield* call(() => this.ctx.storage.sync());
    }
    return { created };
  });

  async status(): Promise<DurableTaskStatus | null> {
    const r = this.record();
    if (!r) return null;
    const state: DurableTaskState = r.state;
    return { id: r.id, state, error: r.error ? { ...r.error } : null, output: r.output ?? null };
  }

  /** The instance and its steps (this generation), for tests and operators. */
  async describe(): Promise<{ instance: DurableTaskInstanceRecord; steps: DurableTaskStepSummary[] } | null> {
    const instance = this.record();
    if (!instance) return null;
    const rows = await this.ctx.storage.list<StepRecord>({ prefix: `step:${instance.generation}:` });
    const steps = [...rows.values()].map((s) => ({
      step: s.name, count: s.count, status: s.status, attempts: s.attempts, inFlight: s.inFlight,
      error: s.error ?? s.lastError ?? null, nextAttemptAt: s.nextAttemptAt ?? null,
    }));
    return { instance, steps };
  }

  /** Runs the instance again from the top with the same params; earlier step results are discarded. */
  restart(): Promise<void> {
    return Effect.runPromise(this.restartInstance());
  }

  private readonly restartInstance = Effect.fn("DurableTask.restartInstance")(function*(this: DurableTaskDO<E>) {
    const now = yield* Clock.currentTimeMillis;
    const old = yield* this.records.transaction((kv) => {
      const r = kv.get<DurableTaskInstanceRecord>(INSTANCE);
      if (!r) throw new Error("instance.not_found: no durable task instance with this id");
      kv.put(INSTANCE, {
        ...r, generation: r.generation + 1, state: "queued", startedAt: null, finishedAt: null, error: null, wakeAt: null,
        output: null, updatedAt: now,
      } satisfies DurableTaskInstanceRecord);
      return r.generation;
    });
    // A drive running now ends superseded and sets the alarm from this record; otherwise this alarm starts it.
    if (!this.driving) yield* call(() => this.ctx.storage.setAlarm(now));
    yield* call(() => this.ctx.storage.sync());
    for (const prefix of [`step:${old}:`, `sleep:${old}:`]) {
      const rows = yield* call(() => this.ctx.storage.list({ prefix }));
      const keys = [...rows.keys()];
      for (let i = 0; i < keys.length; i += 128) yield* call(() => this.ctx.storage.delete(keys.slice(i, i + 128)));
    }
  });

  async alarm(): Promise<void> {
    if (this.driving) return; // the running drive sets the next alarm when it ends
    this.driving = true;
    const heartbeat = new AbortController();
    const pulse = Effect.gen({ self: this }, function*() {
      const now = yield* Clock.currentTimeMillis;
      void this.ctx.storage.setAlarm(now + DEADMAN_MS).catch(() => {});
    });
    void Effect.runPromise(pulse.pipe(Effect.repeat(Schedule.spaced(HEARTBEAT_MS)), Effect.delay(HEARTBEAT_MS)), {
      signal: heartbeat.signal,
    }).catch(() => {});
    try {
      await this.ctx.storage.setAlarm(Date.now() + DEADMAN_MS);
      await this.ctx.storage.sync();
      await Effect.runPromise(this.drive());
    } catch (error) {
      // A storage failure: the deadman (or the platform's alarm retry) runs the drive again.
      console.error(JSON.stringify({ event: "durable_task_drive_failed", error: errorInfo(error).message }));
      throw error;
    } finally {
      heartbeat.abort();
      this.driving = false;
    }
    await this.scheduleNext();
  }

  /** The alarm the stored instance needs: its wake time (or now), or none once it has finished. */
  private async scheduleNext(): Promise<void> {
    const r = this.record();
    if (!r || !ACTIVE.has(r.state)) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(Date.now(), r.wakeAt ?? 0));
    await this.ctx.storage.sync();
  }

  /** One replay of the instance's `run`, up to its end or its next wait. */
  private readonly drive = Effect.fn("DurableTask.drive")(function*(this: DurableTaskDO<E>) {
    const r = this.record();
    if (!r || !ACTIVE.has(r.state)) return;
    const now = yield* Clock.currentTimeMillis;
    if (r.wakeAt !== null && r.wakeAt > now) return; // an early alarm (the deadman): scheduleNext re-arms at wakeAt
    const cls = durableWorkflowClass(r.task);
    if (!cls) {
      const message = `${r.task} has no durable_object class in this code (registerDurableWorkflow); retrying`;
      yield* this.records.write(r.generation, {}, { error: { name: "DurableTaskClassMissing", message }, wakeAt: now + CLASS_MISSING_RETRY_MS });
      return;
    }
    if (!(yield* this.records.write(r.generation, {}, { state: "running", startedAt: r.startedAt ?? now, wakeAt: null }))) return;
    const replay = new Replay(this.records, r, (attempt) => this.beforeAttempt(attempt));
    const flow = runDurableWorkflow(cls, durableObjectEngineContext((p) => this.ctx.waitUntil(p)), this.env, () => ({
      payload: structuredClone(r.params), timestamp: new Date(r.createdAt), instanceId: r.id,
    }) as WorkflowEvent<unknown>, replay.step).pipe(
      Effect.match({
        onSuccess: (value) => ({ kind: "done" as const, value }),
        onFailure: (error) => ({ kind: "error" as const, error }),
      }),
    );
    const end = yield* Effect.raceFirst(flow, Effect.promise(() => replay.stopped));
    yield* call(() => replay.settled());
    const finishedAt = yield* Clock.currentTimeMillis;
    const finish = (patch: Partial<DurableTaskInstanceRecord>) => this.records.write(r.generation, {}, patch);
    switch (end.kind) {
      case "superseded":
        return;
      case "suspend":
        yield* finish({ state: end.state, wakeAt: end.until });
        return;
      case "fatal":
        yield* finish({ state: "errored", error: end.error, finishedAt, wakeAt: null });
        return;
      case "error":
        yield* finish({ state: "errored", error: errorInfo(end.error), finishedAt, wakeAt: null });
        return;
      case "done":
        yield* finish({ state: "complete", output: end.value ?? null, error: null, finishedAt, wakeAt: null }).pipe(
          Effect.catch((error) => Clock.currentTimeMillis.pipe(Effect.flatMap((at) => finish({
            state: "errored", error: fatal(`the output cannot be stored: ${errorInfo(error).message}`), finishedAt: at, wakeAt: null,
          })))),
        );
    }
  });
}
