import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { AssistantMessage, TextContent, ToolCall } from "@earendil-works/pi-ai";
import { AssistantEntry, CompactionEntry, ROOT_CONVERSATION_ID, ToolResultEntry, type Conversation, type ConversationWatch, type EntryId, type EntryRecord, type LiveState, type SubmissionId } from "@earendil-works/pi-durable";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { requestsDefaultModel } from "../starter-credit.ts";
import type { RunUsage, ToolCallSummary } from "../types.ts";
import type { PiAgentHost } from "./agent-engine.ts";
import type { PiHarnessHost } from "./harness-host.ts";
import { CamelRunUserEntry } from "./migrate.ts";
import { accrueAgentTime as accrueUsageAgentTime, concreteModelId } from "./models.ts";

export interface ActiveRunTracker {
  runId: string;
  billingModel: string;
  needsLegacyDefault?: boolean;
  billingKeyScope: string | null;
  startedAt: number;
  /** Start of the open `running` segment billed as agent time (null while paused for input / not running). Mirrors runs.agent_seg_started_at. */
  agentSegStartedAt: number | null;
  actor?: string;
  outputSchema: Record<string, unknown> | null;
  /** Corrective retries for an invalid answer (null: default). See `output-grader.ts`. */
  outputSchemaRetries: number | null;
  spendLimitUsd: number | null;
  usage: RunUsage;
  /** Settled/reported USD spend from delegated child runs; counted against spendLimitUsd without double-billing TenantDO. */
  delegatedCostUsd: number;
  /** Per-child-run USD spend already accounted into delegatedCostUsd (tracks deltas across resumed child runs). */
  delegatedRunCosts: Record<string, number>;
  /** Per-child-run reserved USD budget for in-flight or unsettled delegated child runs. */
  reservedDelegatedCosts: Record<string, number>;
  filesChanged: Set<string>;
  toolCalls: ToolCallSummary[];
  openToolCalls: Set<string>;
  seenToolEnds: Set<string>;
  baselineEntryId: number | null;
  submissionId: SubmissionId | null;
  submissionFinished: boolean;
  answerEntryId: EntryId | null;
  nextRunEntryId: EntryId | null;
  lastEntryId: number | null;
  lastMessageEntryId: number | null;
  generationTaskId: number | null;
  generationAttempt: number;
  generationTextStart: number;
  attemptTextStart: number;
  partialTextLen: number;
  /** Thinking blocks already announced with `thinking_start` (`<task>:<attempt>:<index>`); in memory only. */
  thinkingSignaled?: Set<string>;
  lastRepoCommit: string | null;
  accumulatedText: string;
  slotAcquired: boolean;
  /** When the TenantDO concurrency lease lapses unless renewed (0 = unknown, renew at the next chance). */
  slotExpiresAt: number;
  settling: boolean;
  settled: boolean;
  pausedForInput: boolean;
  spendLimitError: { code: "spend_limit_exceeded"; message: string } | null;
  aborted: boolean;
  recovered: boolean;
  watchStarting: boolean;
  watchHandle: ConversationWatch | null;
  watchProcessing: Promise<void> | null;
  watchPromise: Promise<void> | null;
}

interface PiRunProgress extends Pick<ActiveRunTracker,
  "lastMessageEntryId" | "generationTaskId" | "generationAttempt" | "generationTextStart" | "attemptTextStart" | "partialTextLen"
> {
  lastEntryId: number;
  openToolCalls: string[];
  delegatedCostUsd?: number;
  delegatedRunCosts?: Record<string, number>;
  reservedDelegatedCosts?: Record<string, number>;
  /** Legacy pre-R7 field kept optional for backward-compatible parsing. */
  accountedChildRuns?: string[];
}

type RunProgressEvent =
  | { type: "text_delta"; data: { delta: string } }
  | { type: "tool_call_start" | "tool_call_end"; data: Record<string, unknown> };

const RUN_ENTRY_PAGE_SIZE = 8;

export type ActiveRunRow = {
  id: string;
  status: string;
  actor: string | null;
  output_schema_json: string | null;
  output_schema_retries: number | null;
  spend_limit_usd: number | null;
  baseline_entry_id: number | null;
  pi_progress_json: string | null;
  agent_seg_started_at: number | null;
  billing_model: string | null;
  billing_key_scope: string | null;
};

function extractAssistantText(msg: AssistantMessage): string {
  return msg.content
    .filter((b): b is TextContent => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

function extractAssistantToolCalls(msg: AssistantMessage): ToolCall[] {
  return msg.content.filter((b): b is ToolCall => b.type === "toolCall");
}

function commonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let length = 0;
  while (length < limit && left[length] === right[length]) length += 1;
  return length;
}

interface RunTrackerDependencies {
  host: PiAgentHost;
  harness(): PiHarnessHost;
  getRootConversation(): Promise<Conversation | undefined>;
  getOrRehydrateActiveTracker(): ActiveRunTracker | null;
  syncRunEntriesFromPi(tracker: ActiveRunTracker, through?: EntryId): Promise<void>;
  transactionSync: <A>(apply: (sql: SqlStorage) => A & (A extends PromiseLike<unknown> ? never : unknown)) => A;
  recordEntryMeta(entryId: number, runId: string, meta?: Record<string, unknown>, repoCommit?: string | null): void;
}

const decodeProgress = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

type NewTracker = Pick<ActiveRunTracker,
  "runId" | "billingModel" | "billingKeyScope" | "startedAt" | "agentSegStartedAt" | "actor" | "outputSchema" |
  "outputSchemaRetries" | "spendLimitUsd" | "usage" | "baselineEntryId" | "slotAcquired" | "slotExpiresAt"
>;

function createTracker(options: NewTracker & Partial<ActiveRunTracker>): ActiveRunTracker {
  return {
    delegatedCostUsd: 0,
    delegatedRunCosts: {},
    reservedDelegatedCosts: {},
    filesChanged: new Set(),
    toolCalls: [],
    openToolCalls: new Set(),
    seenToolEnds: new Set(),
    submissionId: null,
    submissionFinished: false,
    answerEntryId: null,
    nextRunEntryId: null,
    lastEntryId: options.baselineEntryId,
    lastMessageEntryId: null,
    generationTaskId: null,
    generationAttempt: -1,
    generationTextStart: 0,
    attemptTextStart: 0,
    partialTextLen: 0,
    lastRepoCommit: null,
    accumulatedText: "",
    settling: false,
    settled: false,
    pausedForInput: false,
    spendLimitError: null,
    aborted: false,
    recovered: false,
    watchStarting: false,
    watchHandle: null,
    watchProcessing: null,
    watchPromise: null,
    ...options,
  };
}

function runTrackerService(deps: RunTrackerDependencies, now: () => number) {
  const { host } = deps;

  function rehydrateTracker(row: ActiveRunRow): ActiveRunTracker {
    const existingRec = host.materializeRunRecord(row.id);
    // Rolls forward from a checkpoint written with the boundary-aware tracker. Older
    // runs may already have progress in their row that cannot be attributed safely.
    const progress = row.baseline_entry_id !== null && row.pi_progress_json !== null
      ? decodeProgress(row.pi_progress_json) as PiRunProgress
      : null;
    const isRunning = row.status === "running";
    const toolCalls = progress ? existingRec.toolCalls : [];
    const delegatedRunCosts: Record<string, number> = {};
    if (progress?.delegatedRunCosts) {
      for (const [childRunId, cost] of Object.entries(progress.delegatedRunCosts)) {
        if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
          delegatedRunCosts[childRunId] = cost;
        }
      }
    }
    const reservedDelegatedCosts: Record<string, number> = {};
    if (progress?.reservedDelegatedCosts) {
      for (const [resKey, amount] of Object.entries(progress.reservedDelegatedCosts)) {
        if (typeof amount === "number" && Number.isFinite(amount) && amount > 0) {
          reservedDelegatedCosts[resKey] = amount;
        }
      }
    }
    const requestedModel = row.billing_model ?? host.getConfig().model;
    return createTracker({
      runId: row.id,
      billingKeyScope: row.billing_key_scope,
      billingModel: concreteModelId(requestedModel, host.env),
      startedAt: existingRec.startedAt,
      agentSegStartedAt: isRunning ? row.agent_seg_started_at : null,
      actor: row.actor ?? undefined,
      outputSchema: row.output_schema_json ? JSON.parse(row.output_schema_json) : null,
      outputSchemaRetries: row.output_schema_retries ?? null,
      spendLimitUsd: row.spend_limit_usd ?? null,
      usage: { ...existingRec.usage },
      baselineEntryId: row.baseline_entry_id,
      slotAcquired: isRunning,
      slotExpiresAt: 0,
      needsLegacyDefault: requestsDefaultModel(requestedModel),
      delegatedCostUsd: progress?.delegatedCostUsd ?? 0,
      delegatedRunCosts,
      reservedDelegatedCosts,
      filesChanged: new Set(existingRec.filesChanged),
      toolCalls,
      openToolCalls: new Set(progress?.openToolCalls),
      seenToolEnds: new Set(toolCalls.map((t) => t.id)),
      lastEntryId: progress?.lastEntryId ?? row.baseline_entry_id,
      lastMessageEntryId: progress?.lastMessageEntryId ?? null,
      generationTaskId: progress?.generationTaskId ?? null,
      generationAttempt: progress?.generationAttempt ?? -1,
      generationTextStart: progress?.generationTextStart ?? 0,
      attemptTextStart: progress?.attemptTextStart ?? 0,
      partialTextLen: progress?.partialTextLen ?? 0,
      accumulatedText: progress ? existingRec.text : "",
      pausedForInput: !isRunning,
      recovered: true,
    });
  }

  function reservedDelegatedCostUsd(tracker: ActiveRunTracker): number {
    let total = 0;
    for (const amount of Object.values(tracker.reservedDelegatedCosts)) {
      if (Number.isFinite(amount) && amount > 0) {
        total += amount;
      }
    }
    return Number(total.toFixed(8));
  }

  function serializeStreamProgress(tracker: ActiveRunTracker): string | null {
    if (tracker.lastEntryId === null) return null;
    const hasDelegatedRunCosts = Object.keys(tracker.delegatedRunCosts).length > 0;
    const hasReservedDelegatedCosts = Object.keys(tracker.reservedDelegatedCosts).length > 0;
    return JSON.stringify({
      lastEntryId: tracker.lastEntryId,
      lastMessageEntryId: tracker.lastMessageEntryId,
      generationTaskId: tracker.generationTaskId,
      generationAttempt: tracker.generationAttempt,
      generationTextStart: tracker.generationTextStart,
      attemptTextStart: tracker.attemptTextStart,
      partialTextLen: tracker.partialTextLen,
      openToolCalls: [...tracker.openToolCalls],
      ...(tracker.delegatedCostUsd > 0 ? { delegatedCostUsd: tracker.delegatedCostUsd } : {}),
      ...(hasDelegatedRunCosts ? { delegatedRunCosts: { ...tracker.delegatedRunCosts } } : {}),
      ...(hasReservedDelegatedCosts
        ? { reservedDelegatedCosts: { ...tracker.reservedDelegatedCosts } }
        : {}),
    } satisfies PiRunProgress);
  }

  /**
   * MONEY: adds the elapsed part of the open `running` segment to tracker.usage (agentMs and its cost in costUsd) and
   * moves the segment start forward. The usage and the new marker are always persisted together (persistTrackerProgress),
   * so a crash can lose at most the time since the last persist, never count a span twice.
   */
  function accrueAgentTime(tracker: ActiveRunTracker, timestamp = now()): void {
    if (tracker.settled || tracker.pausedForInput) return;
    tracker.agentSegStartedAt = accrueUsageAgentTime(tracker.usage, tracker.agentSegStartedAt, timestamp);
  }

  /** Live `parked_waits` rows for a run (tombstones of answered calls have until_at < 0 and do not count). */
  function runHasParkedWaits(runId: string): boolean {
    try {
      return (
        host.ctx.storage.sql
          .exec(`SELECT 1 FROM parked_waits WHERE run_id = ?1 AND until_at >= 0 LIMIT 1`, runId)
          .toArray().length > 0
      );
    } catch {
      return false; // table not created yet: nothing has ever parked
    }
  }

  /**
   * MONEY: a run parked on a signal stays `running` but holds no invocation (the DO can hibernate), so it costs us
   * nothing and is not billed. Called by the host after every `parked_waits` insert/delete/tombstone: the first live
   * park closes the open segment (accrue, clear the marker, persist), and the wake of the last one reopens it.
   * A run paused for human input is left alone (its segment reopens in resumeRunAfterInput, only if nothing is parked).
   */
  function syncAgentTimeToParks(runId: string): void {
    if (!runId) return;
    const tracker = deps.getOrRehydrateActiveTracker();
    if (!tracker || tracker.runId !== runId || tracker.settled || tracker.pausedForInput) return;
    const parked = runHasParkedWaits(runId);
    if (parked && tracker.agentSegStartedAt !== null) {
      accrueAgentTime(tracker);
      tracker.agentSegStartedAt = null;
      persistTrackerProgress(tracker);
    } else if (!parked && tracker.agentSegStartedAt === null) {
      tracker.agentSegStartedAt = now();
      persistTrackerProgress(tracker);
    }
  }

  function persistTrackerProgress(tracker: ActiveRunTracker): void {
    accrueAgentTime(tracker);
    host.ctx.storage.sql.exec(
      `UPDATE runs
       SET text = ?1, tool_calls_json = ?2, files_changed_json = ?3, usage_json = ?4,
           baseline_entry_id = ?5, pi_progress_json = ?6, agent_seg_started_at = ?8
       WHERE id = ?7 AND status IN ('running', 'input_required')`,
      tracker.accumulatedText,
      JSON.stringify(tracker.toolCalls),
      JSON.stringify([...tracker.filesChanged]),
      JSON.stringify(tracker.usage),
      tracker.baselineEntryId,
      serializeStreamProgress(tracker),
      tracker.runId,
      tracker.agentSegStartedAt,
    );
  }

  function persistStreamProgress(tracker: ActiveRunTracker, events: RunProgressEvent[]): boolean {
    const text = events.find((event) => event.type === "text_delta")?.data.delta ?? "";
    const toolsChanged = events.some((event) => event.type === "tool_call_end");
    const updated = host.ctx.storage.sql.exec(
      `UPDATE runs
       SET pi_progress_json = ?1,
           text = CASE WHEN ?2 = '' THEN text ELSE text || ?2 END,
           tool_calls_json = COALESCE(?3, tool_calls_json)
       WHERE id = ?4 AND status IN ('running', 'input_required')`,
      serializeStreamProgress(tracker),
      text,
      toolsChanged ? JSON.stringify(tracker.toolCalls) : null,
      tracker.runId,
    );
    return updated.rowsWritten > 0;
  }

  function latestRootEntryId(): number {
    const latest = host.ctx.storage.sql.exec<{ id: number }>(
      `SELECT id FROM pi_entries WHERE conversation_id = ?1 ORDER BY id DESC LIMIT 1`,
      ROOT_CONVERSATION_ID,
    ).toArray()[0];
    return latest?.id ?? 0;
  }

  const refreshRunSubmission = Effect.fn("PiRunTracker.refreshSubmission")(function*(tracker: ActiveRunTracker): Effect.fn.Return<void> {
    if (tracker.submissionFinished || tracker.settled) return;
    // Pi indexes the original operation ID and stores the entry where it placed the prompt.
    // An unplaced or absent submission proves nothing about ownership of the transcript.
    const storage = yield* Effect.promise(() => deps.harness().storage());
    const submission = yield* Effect.promise(() => storage.submissionByRequest(ROOT_CONVERSATION_ID, tracker.runId, BG));
    if (submission?.type !== "input" || tracker.submissionFinished || tracker.settled) return;
    tracker.submissionId = submission.id;
    tracker.submissionFinished = submission.status === "done" || submission.status === "unanswered";
    tracker.answerEntryId = submission.answer ?? null;
    if (tracker.baselineEntryId === null && submission.entry !== undefined) {
      tracker.baselineEntryId = Number(submission.entry) - 1;
      tracker.lastEntryId = tracker.baselineEntryId;
      persistTrackerProgress(tracker);
    }
  });

  function observeFollowingRun(tracker: ActiveRunTracker, live: LiveState | undefined): void {
    const run = live?.run;
    if (tracker.submissionFinished && tracker.submissionId !== null && tracker.baselineEntryId !== null &&
        tracker.nextRunEntryId === null && run?.first && run.first > tracker.baselineEntryId &&
        run.inputs.length > 0 && !run.inputs.includes(tracker.submissionId)) {
      tracker.nextRunEntryId = run.first;
    }
  }

  function isBeforeFollowingRun(tracker: ActiveRunTracker, entry: EntryRecord): boolean {
    if (tracker.nextRunEntryId !== null) return entry.id < tracker.nextRunEntryId;
    // A late steer can start and finish in Pi before we observe its live run. The next
    // prompt belongs to that run. Results of a tool-terminating answer can precede it.
    if (tracker.answerEntryId !== null && entry.id > tracker.answerEntryId &&
        CamelRunUserEntry.is(entry) && typeof entry.data.runId === "string" && entry.data.runId !== tracker.runId) {
      tracker.nextRunEntryId = entry.id;
      return false;
    }
    return true;
  }

  function addToolStart(
    tracker: ActiveRunTracker,
    events: RunProgressEvent[],
    data: { callId: string; name: string; parentCallId?: string; args?: unknown },
  ): void {
    if (tracker.openToolCalls.has(data.callId) || tracker.seenToolEnds.has(data.callId)) return;
    tracker.openToolCalls.add(data.callId);
    events.push({ type: "tool_call_start", data });
  }

  function addToolEnd(
    tracker: ActiveRunTracker,
    events: RunProgressEvent[],
    data: {
      callId: string;
      name: string;
      ok: boolean;
      parentCallId?: string;
      isError?: boolean;
      error?: unknown;
    },
  ): void {
    if (tracker.seenToolEnds.has(data.callId)) return;
    tracker.seenToolEnds.add(data.callId);
    tracker.openToolCalls.delete(data.callId);
    tracker.toolCalls.push({ id: data.callId, name: data.name, ok: data.ok });
    events.push({ type: "tool_call_end", data });
  }

  /**
   * `thinking_start` (ephemeral, `{ contentIndex }`): the first time a thinking block shows in a generation attempt's
   * live partial (pi's normalized `thinking_start`/`thinking_delta` stream, committed every `partialIntervalMs`). It
   * carries no thinking text. The Managed Agents facade turns it into `event_start` for `agent.thinking`. Sent before
   * the partial's text deltas, so it never follows the answer it precedes; nothing is stored.
   */
  function signalThinking(tracker: ActiveRunTracker, taskId: number, attempt: number, message: AssistantMessage): void {
    const content = Array.isArray(message?.content) ? message.content : [];
    content.forEach((block, contentIndex) => {
      if (block?.type !== "thinking") return;
      const key = `${taskId}:${attempt}:${contentIndex}`;
      const seen = (tracker.thinkingSignaled ??= new Set<string>());
      if (seen.has(key)) return;
      seen.add(key);
      if (seen.size > 256) seen.delete(seen.values().next().value as string);
      host.broadcastEphemeralEvent(tracker.runId, "thinking_start", { contentIndex });
    });
  }

  function broadcastRunProgress(tracker: ActiveRunTracker, events: RunProgressEvent[]): void {
    for (const { type, data } of events) {
      host.broadcastEphemeralEvent(tracker.runId, type, data);
    }
  }

  function startGenerationAttempt(tracker: ActiveRunTracker, taskId: number, attempt: number): void {
    if (taskId === tracker.generationTaskId && attempt === tracker.generationAttempt) return;
    if (taskId !== tracker.generationTaskId) tracker.generationTextStart = tracker.accumulatedText.length;
    tracker.generationTaskId = taskId;
    tracker.generationAttempt = attempt;
    tracker.attemptTextStart = tracker.accumulatedText.length;
    tracker.partialTextLen = 0;
  }

  function appendGenerationText(
    tracker: ActiveRunTracker,
    text: string,
    events: RunProgressEvent[],
    committed: boolean,
  ): void {
    const earlier = tracker.accumulatedText.slice(tracker.generationTextStart, tracker.attemptTextStart);
    let published = tracker.partialTextLen;
    if (committed && published > 0) {
      // A retry may have committed without a live frame. Verify the prefix instead of
      // assuming that this assistant entry came from the last observed attempt.
      const suffix = tracker.accumulatedText.slice(tracker.attemptTextStart);
      const prefix = earlier.slice(0, Math.max(0, published - suffix.length));
      published = commonPrefixLength(text, prefix + suffix);
    }
    const delta = text.slice(Math.max(published, commonPrefixLength(text, earlier)));
    tracker.partialTextLen = Math.max(tracker.partialTextLen, text.length);
    if (delta) {
      tracker.accumulatedText += delta;
      events.push({ type: "text_delta", data: { delta } });
    }
  }

  function processCommittedEntry(tracker: ActiveRunTracker, entry: EntryRecord): void {
    const entryNum = Number(entry.id);
    if (tracker.lastEntryId === null || entryNum <= tracker.lastEntryId || tracker.settled) return;
    tracker.lastEntryId = entryNum;
    const events: RunProgressEvent[] = [];

    if (AssistantEntry.is(entry)) {
      tracker.lastMessageEntryId = entryNum;
      const msg = entry.model?.[0];
      if (msg?.role === "assistant") {
        const taskId = Number(entry.byTaskId ?? entry.id);
        if (taskId !== tracker.generationTaskId) startGenerationAttempt(tracker, taskId, -1);
        appendGenerationText(tracker, extractAssistantText(msg), events, true);
        // Pi can persist the interrupted attempt as an aborted assistant entry and then
        // retry in the same task. Its streamed prefix still belongs to this generation.
        if (msg.stopReason !== "aborted" && msg.stopReason !== "error") {
          tracker.generationTaskId = null;
        }
        for (const tc of extractAssistantToolCalls(msg)) {
          addToolStart(tracker, events, { callId: tc.id, name: tc.name, args: tc.arguments ?? {} });
        }
      }
    } else if (ToolResultEntry.is(entry)) {
      tracker.lastMessageEntryId = entryNum;
      const msg = entry.model?.[0];
      if (msg?.role === "toolResult") {
        addToolEnd(tracker, events, {
          callId: msg.toolCallId,
          name: msg.toolName,
          ok: !msg.isError,
          ...(msg.isError ? { isError: true } : {}),
        });
      }
    } else if (CamelRunUserEntry.is(entry) && entry.data.runId === tracker.runId) {
      tracker.lastMessageEntryId = entryNum;
    }

    // Pi persists transcript entries before publishing them. Save our delivery cursor
    // and the progress it represents before exposing any events.
    const persisted = deps.transactionSync(() => {
      if (!persistStreamProgress(tracker, events)) return false;
      if (CompactionEntry.is(entry)) {
        host.recordAndBroadcastEvent(null, "context_compacted", {
          upToSeq: entry.head !== undefined ? Number(entry.head) : entryNum,
          reason: (entry.data as { reason?: string } | undefined)?.reason ?? "auto",
        });
      }
      if (tracker.lastMessageEntryId === entryNum && tracker.lastRepoCommit) {
        deps.recordEntryMeta(entryNum, tracker.runId, undefined, tracker.lastRepoCommit);
      }
      return true;
    });
    if (persisted && !tracker.aborted) broadcastRunProgress(tracker, events);
  }

  const syncRunEntriesFromPi = Effect.fn("PiRunTracker.syncCommittedEntries")(function*(tracker: ActiveRunTracker, through?: EntryId): Effect.fn.Return<void> {
    if (tracker.nextRunEntryId !== null) {
      through = Math.min(through ?? Number.MAX_SAFE_INTEGER, tracker.nextRunEntryId - 1) as EntryId;
    }
    if (tracker.lastEntryId === null || (through !== undefined && through <= tracker.lastEntryId)) return;
    const minEntryId = (tracker.lastEntryId + 1) as EntryId;
    const conv = yield* Effect.promise(deps.getRootConversation);
    if (!conv) return;
    let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
    do {
      const page = yield* Effect.promise(() => conv.entries(
        { order: "ascending", minEntryId, maxEntryId: through },
        RUN_ENTRY_PAGE_SIZE,
        cursor,
        BG,
      ));
      for (const entry of page.items) {
        if (!isBeforeFollowingRun(tracker, entry)) return;
        processCommittedEntry(tracker, entry);
      }
      cursor = page.next;
    } while (cursor && !tracker.settled);
  });

  function processLiveProgress(tracker: ActiveRunTracker, live: LiveState | undefined): void {
    if (tracker.submissionId === null || !live?.run?.inputs.includes(tracker.submissionId)) return;
    const events: RunProgressEvent[] = [];

    if (live.generation?.message) {
      const taskId = Number(live.run.taskId);
      const { attempt, message } = live.generation;
      startGenerationAttempt(tracker, taskId, attempt);
      signalThinking(tracker, taskId, attempt, message as unknown as AssistantMessage);
      appendGenerationText(tracker, extractAssistantText(message as unknown as AssistantMessage), events, false);
    }

    for (const slot of live.tools ?? []) {
      addToolStart(tracker, events, { callId: slot.callId, name: slot.name });
      if (slot.status === "done") {
        const ok = !slot.diagnostics?.some((d) => d.severity === "error");
        addToolEnd(tracker, events, { callId: slot.callId, name: slot.name, ok });
      }
    }
    for (const nested of live.nestedTools ?? []) {
      const call = { callId: nested.callId, name: nested.name, parentCallId: nested.parentCallId };
      addToolStart(tracker, events, { ...call, args: nested.arguments ?? {} });
      if (nested.status === "done") {
        addToolEnd(tracker, events, {
          ...call,
          ok: !nested.summary?.isError,
          ...(nested.summary?.error ? { error: nested.summary.error } : {}),
        });
      }
    }

    // Pi can publish live documents before persisting them. Claim only new output from
    // this generation attempt so its next publication can resume without re-emitting it.
    if (events.length > 0 && persistStreamProgress(tracker, events)) {
      broadcastRunProgress(tracker, events);
    }
  }

  async function startWatchForTracker(tracker: ActiveRunTracker): Promise<void> {
    if (tracker.watchHandle || tracker.watchStarting || tracker.settling || tracker.settled || tracker.aborted) return;
    tracker.watchStarting = true;
    try {
      await tracker.watchProcessing?.catch(() => {});
      await Effect.runPromise(refreshRunSubmission(tracker));
      if (tracker.lastEntryId === null || tracker.settling || tracker.settled || tracker.aborted) return;
      const watch = await deps.harness().watch({
        from: (tracker.lastEntryId + 1) as EntryId,
        min: 1,
        max: RUN_ENTRY_PAGE_SIZE,
      });
      if (tracker.settling || tracker.settled || tracker.aborted) {
        await watch.stop();
        return;
      }
      tracker.watchHandle = watch;
      void watch.closed.then(() => {
        if (tracker.watchHandle === watch) tracker.watchHandle = null;
      });
      const processView = Effect.fn("PiRunTracker.processWatchView")(function*(view: typeof watch.value) {
        const canProcess = () => tracker.watchHandle === watch &&
          !tracker.settled && !tracker.pausedForInput && !tracker.aborted;
        if (!canProcess()) return;
        const live = view.docs["pi.live"] as LiveState | undefined;
        if (tracker.submissionId === null || !live?.run?.inputs.includes(tracker.submissionId)) {
          yield* refreshRunSubmission(tracker);
          if (!canProcess()) return;
          observeFollowingRun(tracker, live);
        }
        // A slow subscriber can fall behind the watch's bounded window.
        if (view.before !== undefined) yield* Effect.promise(() => deps.syncRunEntriesFromPi(tracker, view.before));
        if (!canProcess()) return;
        for (const entry of view.entries) {
          if (!isBeforeFollowingRun(tracker, entry)) break;
          processCommittedEntry(tracker, entry);
        }
        processLiveProgress(tracker, live);
      });

      const consume = async (view: typeof watch.value) => {
        const processing = Effect.runPromise(processView(view));
        tracker.watchProcessing = processing;
        try {
          await processing;
        } finally {
          if (tracker.watchProcessing === processing) tracker.watchProcessing = null;
        }
      };
      try {
        await consume(watch.value);
      } catch (error) {
        await watch.stop();
        throw error;
      }
      if (tracker.watchHandle === watch) {
        watch.start(async (call) => {
          if (call.kind === "value") await consume(call.value);
        });
      }
    } finally {
      tracker.watchStarting = false;
    }
  }

  function countRunModelResponses(tracker: ActiveRunTracker): number | undefined {
    // V2-OPS-3: settlement is once per run; the chart counts each provider response.
    // The committed transcript survives retries and isolate restarts. A missing legacy
    // boundary cannot safely be replaced by the whole conversation's response count.
    if (tracker.baselineEntryId === null || tracker.lastEntryId === null) return undefined;
    const until = Math.min(tracker.lastEntryId, (tracker.nextRunEntryId ?? Number.MAX_SAFE_INTEGER) - 1);
    const row = host.ctx.storage.sql.exec<{ responses: number }>(
      `SELECT COUNT(*) AS responses FROM pi_entries
       WHERE conversation_id = ?1 AND id > ?2 AND id <= ?3
         AND json_extract(record, '$.kind') = 'pi.assistant'
         AND (
           COALESCE(json_extract(record, '$.model[0].stopReason'), 'stop') NOT IN ('aborted', 'error')
           OR COALESCE(json_extract(record, '$.model[0].usage.totalTokens'), 0) > 0
         )`,
      ROOT_CONVERSATION_ID, tracker.baselineEntryId, until,
    ).one();
    return Number(row.responses);
  }

  return {
    accrueAgentTime,
    countRunModelResponses,
    createTracker,
    latestRootEntryId,
    observeFollowingRun,
    persistTrackerProgress,
    refreshRunSubmission,
    rehydrateTracker,
    reservedDelegatedCostUsd,
    runHasParkedWaits,
    serializeStreamProgress,
    startWatchForTracker,
    syncAgentTimeToParks,
    syncRunEntriesFromPi,
  };
}

export class PiRunTracker extends Context.Service<PiRunTracker, ReturnType<typeof runTrackerService>>()("camelrun/PiRunTracker") {
  static layer(deps: RunTrackerDependencies): Layer.Layer<PiRunTracker> {
    return Layer.effect(PiRunTracker, Clock.clockWith((clock) =>
      Effect.succeed(runTrackerService(deps, () => clock.currentTimeMillisUnsafe())),
    ));
  }
}
