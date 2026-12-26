import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import {
  type AgentChange,
  type Conversation,
  type ConversationInit,
  type ConversationWatch,
  type ConversationWindow,
  type Harness,
  type HarnessOptions,
  type InputEntry,
  type SettledSubmissionRecord,
  type SignalResult,
  type SignalToken,
  type TaskId,
  type UserInput,
  type Wake,
} from "@earendil-works/pi-durable";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { nextBoundary, type AlarmJobs } from "../lib/alarm-jobs.ts";
import { EMPTY_STOP_ERROR, ToolAnswerScan, extractAssistantText, invalidTurn, isBlankStop, isEmptyAtOutputLimit } from "./length-guard.ts";

const BG = BACKGROUND_CONTEXT;

/** pi's tables in the object's SQLite database: `pi_entries`, `pi_tasks`, ... The prefix existing objects use. */
const PI_STORAGE_PREFIX = "pi_";

// V2-L73. Pi's v3 revisions are addressed only by (document_id, seq). Store
// them directly under that key. Never rebuild an existing history or duplicate
// the upstream table definition. The emptiness check and DDL are atomic.
function compactEmptyRevisions(storage: DurableObjectStorage): void {
  storage.transactionSync(() => {
    const sql = storage.sql;
    if (sql.exec("SELECT 1 FROM pi_document_revisions LIMIT 1").toArray().length) return;
    const [table] = sql.exec<{ sql: string }>(`SELECT sql FROM sqlite_master
      WHERE type = 'table' AND name = 'pi_document_revisions' AND sql LIKE '%) STRICT'
        AND (SELECT version FROM pi_durable_schema) = 3`).toArray();
    if (table) {
      sql.exec("DROP TABLE pi_document_revisions");
      sql.exec(`${table.sql}, WITHOUT ROWID`);
    }
  });
}

/** Alarm jobs that wake pi. Both are owned here: only `syncWake` pushes or cancels them. */
export const PI_ACTIVE_JOB = "pi:active";
const PI_SLEEP_JOB = "pi:sleep";
export const PI_WAKE_FN = "pi_wake";

/**
 * While pi has work running, an alarm fires at each multiple of this interval: if the isolate died, the
 * alarm starts the object again and pi resumes from its tables. It is a divisor of camelRun's run-watch interval (a minute), so
 * the recovery alarm and the run watch (stall reports, queued runs) are one alarm, every 30 s (the agents
 * package's recovery interval; the tick keeps its next time in memory and writes no rows). An alarm
 * also counts as activity, so a long model call is not mistaken for an idle object.
 */
export const PI_ACTIVE_INTERVAL_MS = 30_000;

/**
 * Recovery breaker. An armed `pi:active` can survive a crash, deploy or Session failure in the same
 * isolate. Each such open is a strike; a run whose recovery always
 * runs out of memory would otherwise loop through alarm retries until pi's `restartLimit`, re-running model
 * calls each time. The agents package sealed a wake after 3 such strikes; so does this host. A strike older
 * than the window starts the count again (a long run that sees an odd restart is not a loop), and a run settling
 * clears it (pi going idle does not: a retry backoff parks it too).
 */
const PI_CRASH_STRIKE_LIMIT = 3;
const PI_CRASH_STRIKE_WINDOW_MS = 15 * 60_000;
const PI_CRASH_STRIKES_KEY = "pi_crash_strikes";
const PI_CRASH_SEALED_KEY = "pi_crash_sealed";

/** An open that takes longer fails clearly instead of tripping the platform's 30 s `blockConcurrencyWhile` limit. */
const PI_OPEN_TIMEOUT_MS = 20_000;

export class PiCrashLoopError extends Error {
  readonly code = "recovery_crash_loop";
  readonly strikes: number;
  constructor(strikes: number) {
    super(`pi recovery crashed ${strikes} times in a row; its wake is stopped`);
    this.strikes = strikes;
  }
}

/** A small string store for the breaker (camelRun's `runtime_kv`). */
export interface PiKv {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
}

type SqliteStorage = Awaited<ReturnType<typeof openDurableObjectSqliteStorage>>;

export type PiOperationResult =
  | {
      readonly operationId: string;
      readonly status: "done";
      readonly text?: string;
      /** The answer stopped at the model's output token limit with no text and no tool call (`length-guard.ts`). */
      readonly emptyAtOutputLimit?: true;
      readonly terminalCalls?: string[];
    }
  | {
      readonly operationId: string;
      readonly status: "unanswered";
      readonly reason: string;
      /** pi's detail for the reason: the provider's error text for `model_error`. */
      readonly detail?: string;
    };

export interface PiHarnessHostOptions {
  readonly onCommittedBlank?: (runId: string, message: import("@earendil-works/pi-ai").AssistantMessage) => void;
  readonly ctx: DurableObjectState;
  readonly jobs: AlarmJobs;
  /** Opens pi over `storage`. Pass `onWake` on to `Harness.open`. */
  readonly open: (storage: SqliteStorage, onWake: NonNullable<HarnessOptions["onWake"]>) => Promise<Harness>;
  /** Reconcile abandoned work before normal scheduling or new inputs. */
  readonly beforeResume?: (pi: Harness) => Promise<void>;
  /** When true (the object is being deleted), wake changes write nothing. */
  readonly isDestroying?: () => boolean;
  /** pi went idle (`pi:active` was cancelled). Called after the current call; may be async. */
  readonly onIdle?: () => unknown;
  /** pi transitioned from inactive to active. Called asynchronously after wake sync; may be async. */
  readonly onActive?: () => unknown;
  readonly now?: () => number;
  /** How long an open may take before it fails with a clear error (default 20 s, under the platform's 30 s). */
  readonly openTimeoutMs?: number;
  /** Where the crash-loop breaker keeps its strikes. Without it the breaker is off. */
  readonly kv?: PiKv;
  /** pi's wake was stopped after repeated crashes during recovery. Fail the active run here. */
  readonly onCrashLoop?: (strikes: number) => unknown;
}

interface Opened {
  readonly pi: Harness;
  readonly storage: SqliteStorage;
}

interface OpenAttempt {
  abandoned: boolean;
  pi?: Harness;
}

/**
 * pi-durable hosted in AgentDO, over pi's own public API. camelRun uses one conversation, pi's root.
 *
 * pi owns the run: transcript, inbox, tasks, retries and crash recovery, all in its `pi_*` tables. What it
 * cannot do on a Durable Object is wake itself, as its scheduler lives in memory. pi reports when it needs a
 * process through `onWake` (`{ active, at }`), and this host keeps two alarm jobs in step with it:
 *
 * - `pi:active` while `active`: an interval job, due at each 30 s boundary. Its row is written when pi
 *   becomes active and deleted when it goes idle; the ticks between write nothing. It is the recovery
 *   alarm pi's contract asks for: if the isolate dies mid-run, the alarm starts the object, the job
 *   reopens pi, and pi recovers its running tasks.
 * - `pi:sleep` at `at`: the earliest sleeping task (a retry backoff, a timed park). pi arms no timer of
 *   its own when `onWake` is given, so the alarm calls `resume()` when it is due, whether or not other
 *   work runs beside it.
 *
 * Calls that can start work (submit, steer, signal, abort, reset) arm `pi:active` before they hand pi the
 * work, so a crash between pi's commit and its `onWake` still leaves an alarm behind.
 */
export class PiHarnessHost {
  private readonly ctx: DurableObjectState;
  private readonly jobs: AlarmJobs;
  private readonly onCommittedBlank: PiHarnessHostOptions["onCommittedBlank"];
  private readonly openPi: PiHarnessHostOptions["open"];
  private readonly beforeResume: PiHarnessHostOptions["beforeResume"];
  private readonly isDestroying: () => boolean;
  private readonly onIdle: (() => unknown) | undefined;
  private readonly onActive: (() => unknown) | undefined;
  private readonly now: () => number;
  private readonly openTimeoutMs: number;
  private everOpened = false;
  private readonly kv: PiKv | undefined;
  private readonly onCrashLoop: ((strikes: number) => unknown) | undefined;
  private opening: Promise<Opened> | undefined;
  private opened: Opened | undefined;
  private lastClose: Promise<unknown> = Promise.resolve();
  private readonly inactiveWaiters = new Set<() => void>();
  private wasActive = false;

  constructor(options: PiHarnessHostOptions) {
    this.onCommittedBlank = options.onCommittedBlank;
    this.ctx = options.ctx;
    this.jobs = options.jobs;
    this.openPi = options.open;
    this.beforeResume = options.beforeResume;
    this.isDestroying = options.isDestroying ?? (() => false);
    this.onIdle = options.onIdle;
    this.onActive = options.onActive;
    this.now = options.now ?? Date.now;
    this.openTimeoutMs = options.openTimeoutMs ?? PI_OPEN_TIMEOUT_MS;
    this.kv = options.kv;
    this.onCrashLoop = options.onCrashLoop;
  }

  /** Whether pi currently needs the isolate kept alive (running tasks, reconcile work, or due sleep). */
  isActive(): boolean {
    if (this.opened) {
      const wake = this.opened.pi.wake();
      return wake.active || (wake.at !== undefined && wake.at <= this.now());
    }
    return this.jobs.get(PI_ACTIVE_JOB) !== undefined;
  }

  private resolveInactiveWaiters(): void {
    for (const resolve of [...this.inactiveWaiters]) {
      this.inactiveWaiters.delete(resolve);
      resolve();
    }
  }

  /** Whether the breaker stopped pi's wake. */
  isSealed(): boolean {
    return this.kv?.get(PI_CRASH_SEALED_KEY) !== undefined;
  }

  /** A run settled: recovery got through, so the count starts again. */
  noteRunSettled(): void {
    this.kv?.delete(PI_CRASH_STRIKES_KEY);
  }

  /** A new run starts: forget the strikes and lift the seal. */
  clearCrashLoop(): void {
    this.kv?.delete(PI_CRASH_STRIKES_KEY);
    this.kv?.delete(PI_CRASH_SEALED_KEY);
  }

  /**
   * Called on each open. An armed active job can also mean a failed Session closed in this isolate.
   * Stop repeated recovery attempts in either case.
   */
  private checkCrashLoop(): void {
    const kv = this.kv;
    if (!kv) return;
    if (this.isSealed()) throw new PiCrashLoopError(PI_CRASH_STRIKE_LIMIT);
    if (!this.jobs.get(PI_ACTIVE_JOB)) return; // pi was idle or parked: no recovery, no strike
    const now = this.now();
    let strikes = 0;
    try {
      const prev = JSON.parse(kv.get(PI_CRASH_STRIKES_KEY) ?? "null") as { n: number; at: number } | null;
      if (prev && now - prev.at <= PI_CRASH_STRIKE_WINDOW_MS) strikes = prev.n;
    } catch {
      // Unreadable: start again.
    }
    strikes += 1;
    kv.set(PI_CRASH_STRIKES_KEY, JSON.stringify({ n: strikes, at: now }));
    if (strikes < PI_CRASH_STRIKE_LIMIT) return;
    kv.set(PI_CRASH_SEALED_KEY, String(now));
    kv.delete(PI_CRASH_STRIKES_KEY);
    this.jobs.cancelSync(PI_ACTIVE_JOB);
    this.jobs.cancelSync(PI_SLEEP_JOB);
    void this.jobs.rearm().catch(() => {});
    console.error({ message: "pi recovery crash loop: wake stopped", event: "recovery_crash_loop", strikes });
    const notify = this.onCrashLoop;
    if (notify) {
      void Promise.resolve().then(() => notify(strikes)).catch((error: unknown) => {
        console.error("pi crash loop: failing the run failed", error);
      });
    }
    throw new PiCrashLoopError(strikes);
  }

  /** Whether pi is open in this isolate. */
  isOpen(): boolean {
    return this.opened !== undefined;
  }

  /**
   * pi, opened once per isolate. The first open runs with the input gate held (`blockConcurrencyWhile`), as
   * pi's Durable Object recipe does and as the agents package did, so no request sees pi half-recovered. A
   * reopen after pi closed on its own (a storage error fails pi's Session for good) needs no gate: the isolate
   * is already serving requests and pi's docs ask for exclusive access only while opening a storage, which
   * `lastClose` already guarantees. Either way the open is bounded by `openTimeoutMs`: a hanging harness
   * factory fails with a clear error and clears the cached handle, so the next call tries again, instead of
   * the platform resetting the object at 30 s. pi recovers from what it had committed.
   */
  pi(): Promise<Harness> {
    return this.open().then((o) => o.pi);
  }

  storage(): Promise<SqliteStorage> {
    return this.open().then((o) => o.storage);
  }

  private open(): Promise<Opened> {
    if (!this.opening) {
      this.checkCrashLoop();
      const attempt = { abandoned: false };
      const run = () => this.withTimeout(this.doOpen(() => opening, attempt), attempt);
      // A callback that throws inside `blockConcurrencyWhile` resets the object, which is what the timeout is
      // there to avoid: the gate gets the outcome as a value and the error is thrown outside it.
      const gated = () =>
        this.ctx
          .blockConcurrencyWhile(() => run().then((value) => ({ value }), (error: unknown) => ({ error })))
          .then((outcome) => {
            if ("error" in outcome) throw outcome.error;
            return outcome.value;
          });
      const opening: Promise<Opened> = (this.everOpened ? run() : gated())
        .then((opened) => {
          this.everOpened = true;
          return opened;
        })
        .catch((error: unknown) => {
          if (this.opening === opening) this.opening = undefined;
          throw error;
        });
      this.opening = opening;
    }
    return this.opening;
  }

  private withTimeout<T>(work: Promise<T>, attempt: OpenAttempt): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        attempt.abandoned = true;
        // Recovery can time out after open. Release the session that lastClose is waiting on.
        void attempt.pi?.close(BG).catch(() => {});
        reject(new Error(`pi did not open within ${this.openTimeoutMs} ms`));
      }, this.openTimeoutMs);
    });
    // The abandoned open may still finish: doOpen closes what it opened then.
    work.catch(() => {});
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
  }

  private async doOpen(self: () => Promise<Opened>, attempt: OpenAttempt): Promise<Opened> {
    await this.lastClose.catch(() => {});
    if (attempt.abandoned) throw new Error("pi timed out waiting for the previous session to close");
    // The same storage and prefix the agents package opened, so existing objects open unchanged.
    const storage = await openDurableObjectSqliteStorage(this.ctx.storage, { prefix: PI_STORAGE_PREFIX });
    // V2-L71. Pi 1.10 upserts every indexed column even for a progress update. Its scheduler
    // and recovery scan by status, submissions also by request. readFirstToolMs seeks task
    // IDs after the prompt (INTEGER PRIMARY KEY). Document scans use scope or address.
    // materializeDocument can walk (document_id, seq) backwards to the base, crossing
    // only the deltas it then replays. Leave Pi's tables and commit boundaries intact.
    this.ctx.storage.sql.exec(`
      DROP INDEX IF EXISTS pi_tasks_by_background;
      DROP INDEX IF EXISTS pi_tasks_by_abort_requested;
      DROP INDEX IF EXISTS pi_tasks_by_conversation;
      DROP INDEX IF EXISTS pi_tasks_by_kind;
      DROP INDEX IF EXISTS pi_submissions_by_conversation;
      DROP INDEX IF EXISTS pi_documents_by_scope_kind;
      DROP INDEX IF EXISTS pi_document_revisions_by_kind;
    `);
    compactEmptyRevisions(this.ctx.storage);
    // V2-L98. A due sleep can call resume from onWake even during open. Delay that until
    // failed runs have been reconciled, then read the current wake below.
    let ready = false;
    const pi = await this.openPi(storage, (wake) => {
      if (ready && this.opening === self()) this.onWake(pi, wake);
    });
    const checkCurrent = () => {
      if (attempt.abandoned) throw new Error("pi opened after its open timed out");
      if (this.opening !== self()) {
        pi.wake(); // throws SessionFailed with the original cause if Pi closed itself
        throw new Error("pi open was superseded");
      }
    };
    try {
      checkCurrent();
      attempt.pi = pi;
      this.lastClose = pi.closed;
      pi.subscribeClose(() => {
        if (this.opening !== self()) return;
        if (this.opened?.pi === pi) this.opened = undefined;
        this.opening = undefined;
        this.wasActive = false;
        this.resolveInactiveWaiters();
      });
      await this.beforeResume?.(pi);
      checkCurrent();
      ready = true;
      pi.resume();
      await new Promise((resolve) => setTimeout(resolve, 0));
      this.syncWake(pi.wake());
      await this.jobs.rearm();
      // subscribeClose may have invalidated this attempt during either await.
      checkCurrent();
    } catch (error) {
      pi.close(BG).catch(() => {});
      throw error;
    }
    const opened = { pi, storage };
    this.opened = opened;
    return opened;
  }

  /** pi's `onWake`: must not block. Rows are written synchronously; the alarm is armed after. */
  private onWake(pi: Harness, wake: Wake): void {
    if (this.isDestroying()) return;
    // A sleep that came due while this isolate is up: pi arms no timer with onWake, so run it now
    // rather than at the next recovery tick. (onWake may call resume().)
    if (wake.at !== undefined && wake.at <= this.now()) pi.resume();
    if (this.syncWake(wake)) {
      void this.jobs.rearm().catch((error: unknown) => {
        console.error("pi wake: re-arming the alarm failed", error);
      });
    }
  }

  /**
   * Bring `pi:active` and `pi:sleep` in line with `wake`. Writes only what changed. A sleep already due
   * counts as active: pi needs a process now, and `resume()` runs it.
   */
  private syncWake(wake: Wake): boolean {
    const now = this.now();
    const active = wake.active || (wake.at !== undefined && wake.at <= now);
    const becameActive = active && !this.wasActive;
    this.wasActive = active;
    let changed = false;
    if (active) {
      changed = this.armActiveSync() || changed;
      if (becameActive) {
        const onActive = this.onActive;
        if (onActive) {
          void Promise.resolve().then(onActive).catch((error: unknown) => {
            console.error("pi wake: onActive failed", error);
          });
        }
      }
    } else {
      if (this.jobs.cancelSync(PI_ACTIVE_JOB)) {
        changed = true;
        const onIdle = this.onIdle;
        if (onIdle) {
          void Promise.resolve().then(onIdle).catch((error: unknown) => {
            console.error("pi wake: onIdle failed", error);
          });
        }
      }
      this.resolveInactiveWaiters();
    }
    if (wake.at !== undefined && wake.at > now) {
      const existing = this.jobs.get(PI_SLEEP_JOB);
      if (existing?.time !== wake.at) {
        changed = this.jobs.pushSync({ id: PI_SLEEP_JOB, fn: PI_WAKE_FN, time: wake.at, retry: "retry" }) || changed;
      }
    } else {
      changed = this.jobs.cancelSync(PI_SLEEP_JOB) || changed;
    }
    return changed;
  }

  private armActiveSync(): boolean {
    if (this.jobs.get(PI_ACTIVE_JOB)) return false;
    return this.jobs.pushSync({
      id: PI_ACTIVE_JOB,
      fn: PI_WAKE_FN,
      time: nextBoundary(this.now(), PI_ACTIVE_INTERVAL_MS),
      intervalMs: PI_ACTIVE_INTERVAL_MS,
      retry: "retry", // pi's recovery wake is never given up on
    });
  }

  /**
   * Arm the recovery alarm, hand pi the work, then let `onWake` settle the rows. If the object dies after
   * pi committed the work but before `onWake` ran, `pi:active` restarts it.
   */
  private async admit<T>(hand: () => Promise<T>): Promise<T> {
    if (this.armActiveSync()) await this.jobs.rearm();
    return hand();
  }

  /**
   * An alarm job of this host fired: reopen pi if the isolate is fresh (pi recovers), run what is due,
   * and re-read pi's wake. Returns `keep`: the rows follow pi's wake, not the job's outcome.
   */
  async dispatch(): Promise<"keep"> {
    if (this.isSealed()) {
      // Stopped after a crash loop: wake nothing until a new run starts.
      if (this.jobs.cancelSync(PI_ACTIVE_JOB) || this.jobs.cancelSync(PI_SLEEP_JOB)) await this.jobs.rearm();
      return "keep";
    }
    const pi = await this.pi();
    pi.resume();
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (this.syncWake(pi.wake())) await this.jobs.rearm();
    return "keep";
  }

  /** Whether `fn` is this host's job. */
  static owns(fn: string): boolean {
    return fn === PI_WAKE_FN;
  }

  /** The root conversation, created when absent, as every root operation of the agents package did. */
  async root(options: { agent?: AgentChange; init?: ConversationInit } = {}): Promise<{ created: boolean }> {
    const pi = await this.pi();
    let created = false;
    await pi.root(BG, {
      ...(options.agent ? { agent: options.agent } : {}),
      init: async (tx, id) => {
        created = true;
        await options.init?.(tx, id);
      },
    });
    return { created };
  }

  private async rootConversation(): Promise<Conversation> {
    return (await this.pi()).root(BG);
  }

  /**
   * Durably submit input to the root conversation, idempotent on `operationId` (pi dedupes on the
   * request id: a second submit with it returns the first submission and writes nothing).
   */
  async submit(
    input: UserInput,
    options: { operationId: string; whenBusy?: "steer" | "followUp" | "reject"; entry?: InputEntry },
  ): Promise<void> {
    const pi = await this.pi();
    try {
      const conversation = await pi.root(BG);
      await this.admit(() =>
        conversation.submit(
          {
            type: "input",
            content: input,
            whenBusy: options.whenBusy ?? "followUp",
            requestId: options.operationId,
            ...(options.entry ? { entry: options.entry } : {}),
          },
          BG,
        ),
      );
    } catch (error) {
      // The failing writer can receive a raw storage error. A read of the
      // same Session throws the public SessionFailed when that happened.
      if (this.opened?.pi !== pi) pi.wake();
      throw error;
    }
  }

  /** Join the running work after its current tool round, or start a run when idle. */
  steer(input: UserInput, options: { operationId: string; entry?: InputEntry }): Promise<void> {
    return this.submit(input, { ...options, whenBusy: "steer" });
  }

  /** Wait for pi to settle an operation, by its request id. */
  async wait(operationId: string, context: Context = BG): Promise<PiOperationResult> {
    const conversation = await this.rootConversation();
    const { pi, storage } = await this.open();
    const record = await storage.submissionByRequest(conversation.id, operationId, context);
    const submission = record ? await pi.submission(record.id, context) : undefined;
    if (!submission) return {
      operationId, status: "unanswered", reason: "not_found",
      detail: record
        ? "Pi recorded the request but could not load its submission"
        : "Pi has no record of the prompt marked as submitted by the runtime",
    };
    const settled: SettledSubmissionRecord = await submission.wait(context);
    if (settled.status === "unanswered") {
      const { reason, detail } = settled as { reason?: unknown; detail?: unknown };
      return {
        operationId,
        status: "unanswered",
        reason: String(reason ?? ""),
        ...(typeof detail === "string" && detail ? { detail } : {}),
      };
    }
    if (settled.type === "write" || settled.answer === undefined) return { operationId, status: "done" };
    const page = await conversation.entries({ minEntryId: settled.answer, maxEntryId: settled.answer }, 1, undefined, BG);
    const answer = page.items[0]?.model?.[0];
    // Check the committed turn too, including submissions settled before a restart.
    if (answer?.role !== "assistant") return { operationId, status: "unanswered", reason: "missing_answer" };
    // Recover the last answer in this submission across successful tools, including after restart.
    let prior: string | undefined;
    if (isBlankStop(answer)) {
      const scan = new ToolAnswerScan();
      const query = { order: "descending" as const, minEntryId: settled.entry, maxEntryId: settled.answer };
      let cursor;
      pages: do {
        const entries = await conversation.entries(query, 8, cursor, context);
        for (const entry of entries.items) {
          if (entry.id === settled.answer) continue;
          const msg = entry.model?.[0];
          if (msg && !scan.visit(msg)) break pages;
        }
        cursor = entries.next;
      } while (cursor);
      prior = scan.answer;
    }
    const detail = invalidTurn(answer, prior);
    if (detail === EMPTY_STOP_ERROR) {
      try { this.onCommittedBlank?.(operationId, answer); } catch {}
    }
    if (detail) return { operationId, status: "unanswered", reason: "model_error", detail };
    return {
      operationId,
      status: "done",
      text: prior ?? extractAssistantText(answer),
      // A settled tool-use answer is Pi's terminate round. Earlier rounds are not the answer.
      ...(answer.stopReason === "toolUse" && {
        terminalCalls: answer.content.flatMap(part => part.type === "toolCall" ? [part.id] : []),
      }),
      ...(isEmptyAtOutputLimit(answer) ? { emptyAtOutputLimit: true as const } : {}),
    };
  }

  /** True if `operationId` has already settled (`done` / `unanswered`) or has no submission record in pi. */
  async isSubmissionSettledOrMissing(operationId: string): Promise<boolean> {
    const conversation = await this.rootConversation();
    const { storage } = await this.open();
    const record = await storage.submissionByRequest(conversation.id, operationId, BG);
    if (!record) return true;
    return record.status === "done" || record.status === "unanswered";
  }

  /**
   * When pi appears inactive, yield a microtask so any in-flight wake/settlement finishes, then classify
   * whether the harness closed, the operation settled/is missing, pi became active again, or it is parked.
   */
  private async classifyInactive(operationId: string): Promise<"parked" | "settled" | "closed" | "active"> {
    if (!this.opened && !this.opening) return "closed";
    if (this.isActive()) return "active";
    await Promise.resolve();
    if (!this.opened && !this.opening) return "closed";
    if (await this.isSubmissionSettledOrMissing(operationId)) return "settled";
    if (!this.opened && !this.opening) return "closed";
    return this.isActive() ? "active" : "parked";
  }

  /**
   * Wait until `operationId` settles in pi OR pi becomes inactive (`active === false`) with the
   * operation still unsettled (parked/sleeping). Detaching on park cancels the underlying submission
   * waiter via its AbortController so nothing stays pinned across hibernation.
   */
  async waitWhileActive(
    operationId: string,
  ): Promise<{ readonly parked: true } | { readonly parked: false; readonly result: PiOperationResult }> {
    if (!this.isActive()) {
      const initial = await this.classifyInactive(operationId);
      if (initial === "parked") return { parked: true };
      if (initial !== "active") return { parked: false, result: await this.wait(operationId) };
    }

    const ac = new AbortController();
    const waitPromise = this.wait(operationId, withAbortSignal(ac.signal, BG));
    waitPromise.catch(() => {});

    for (;;) {
      let cancelInactiveWait: (() => void) | undefined;
      const inactivePromise = this.isActive()
        ? new Promise<void>((resolve) => {
            cancelInactiveWait = () => this.inactiveWaiters.delete(resolve);
            this.inactiveWaiters.add(resolve);
          })
        : Promise.resolve();

      const outcome = await Promise.race([
        waitPromise.then(
          (result) => ({ kind: "settled" as const, result }),
          (error: unknown) => ({ kind: "error" as const, error }),
        ),
        inactivePromise.then(() => ({ kind: "inactive" as const })),
      ]);
      cancelInactiveWait?.();

      if (outcome.kind === "settled") return { parked: false, result: outcome.result };
      if (outcome.kind === "error") throw outcome.error;

      const state = await this.classifyInactive(operationId);
      if (state === "parked") {
        ac.abort();
        return { parked: true };
      }
      if (state !== "active") {
        // Harness closed or operation settled while classifying; await existing waitPromise rather than reopening.
        return { parked: false, result: await waitPromise };
      }
    }
  }

  /**
   * With an operation id: withdraw that queued input, or abort the run it joined. Without: abort the root
   * conversation's running work and withdraw its queued inputs. Stopping a parked call runs its
   * `cancel()`, which is work, so the recovery alarm is armed first.
   */
  async abort(operationId?: string): Promise<boolean> {
    const conversation = await this.rootConversation();
    if (operationId === undefined) {
      await this.admit(() => conversation.abort(BG));
      return true;
    }
    const { pi, storage } = await this.open();
    const record = await storage.submissionByRequest(conversation.id, operationId, BG);
    if (!record || record.status === "done" || record.status === "unanswered") return false;
    const outcome = await this.admit(() => pi.abortSubmission(record.id, BG, conversation.id));
    switch (outcome) {
      case "aborted":
        return true;
      case "already_placed":
        await this.admit(() => conversation.abort(BG));
        return true;
      default:
        return false;
    }
  }

  /** Start a new context, optionally from a handoff note. */
  async reset(handoff?: string): Promise<void> {
    const conversation = await this.rootConversation();
    await this.admit(() => conversation.reset(handoff, BG));
  }

  /** Watch the root conversation's view. */
  async watch(window?: ConversationWindow): Promise<ConversationWatch> {
    const conversation = await this.rootConversation();
    return conversation.watch(BG, window);
  }

  /** Deliver `value` to pi task `taskId` under `key`, for a tool parked on that signal. */
  async signal<T>(taskId: TaskId, token: SignalToken<T>, key: string, value: T): Promise<SignalResult> {
    const pi = await this.pi();
    return this.admit(() => pi.signal(taskId, token, key, value, BG));
  }

  /** Close pi's in-memory resources. Durable state is untouched. */
  async dispose(): Promise<void> {
    const opening = this.opening;
    const prevOpened = this.opened;
    this.opening = undefined;
    this.opened = undefined;
    this.wasActive = false;
    this.resolveInactiveWaiters();
    const opened = (await opening?.catch(() => undefined)) ?? prevOpened;
    await opened?.pi.close(BG).catch(() => {});
  }
}
