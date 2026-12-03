import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { AssistantEntry, CompactionEntry, ToolResultEntry, type Conversation, type EntryId, type EntryRecord, type Harness, type SubmissionId } from "@earendil-works/pi-durable";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ConflictError, ProviderError } from "../effect/errors.ts";
import { DEFAULT_COMPACT_ON_IDLE_KEEP_RECENT_TOKENS, type AgentConfig } from "../types.ts";
import type { PiAgentHost } from "./agent-engine.ts";
import type { PiHarnessHost } from "./harness-host.ts";
import { isUserContentEntry, unwrapCompactionSummary, wrapCompactionSummary } from "./migrate.ts";

export interface IdleCompactionState {
  latestSeq: number;
  latestAt: number;
  activeTokens: number;
}

export interface CompactionInput {
  summary?: string;
  keepLast?: number;
}

export interface CompactionResult {
  summary: string;
  upToSeq: number;
  compactedCount: number;
}

interface CompactionDependencies {
  host: PiAgentHost;
  hasRoot(): boolean;
  isRunActive(): boolean;
  harness(): PiHarnessHost;
  ensureStarted(): Promise<void>;
  ensureRoot(cfg: AgentConfig): Promise<{ created: boolean }>;
  getRootConversation(): Promise<Conversation | undefined>;
  getLatestMessageMeta(): Promise<{ seq: number; createdAt: number } | null>;
  resolveConfig(cfg: AgentConfig): Promise<AgentConfig>;
  refreshModels(cfg: AgentConfig): Promise<void>;
  syncConversationConfig(conv: Conversation, cfg: AgentConfig): Promise<void>;
  assertPlatformLlmCredits(cfg: AgentConfig): Promise<unknown>;
}

interface CompactionTaskResult {
  entryId?: EntryId;
  submissionId?: SubmissionId;
}

const findCompactionEntry = Effect.fn("PiCompaction.findEntry")(function*(
  pi: Harness, conv: Conversation, result?: CompactionTaskResult,
): Effect.fn.Return<EntryRecord | undefined> {
  const entryId = result?.entryId;
  const submissionId = result?.submissionId;
  if (submissionId !== undefined) {
    const sub = yield* Effect.promise(() => pi.submission(submissionId, BG));
    if (sub) yield* Effect.promise(() => sub.wait(BG));
  }
  if (entryId === undefined && submissionId === undefined) return undefined;
  let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
  for (;;) {
    const page = yield* Effect.promise(() => conv.entries({ order: "descending" }, 16, cursor, BG));
    const entry = entryId === undefined
      ? page.items.find((e) => CompactionEntry.is(e))
      : page.items.find((e) => Number(e.id) === Number(entryId));
    if (entry || !page.next) return entry;
    cursor = page.next;
  }
});

function compactionService(deps: CompactionDependencies) {
  const { host } = deps;
  /** Compaction tasks whose bounded summary failed and declined (`onCompactionFailed`), read by idle and manual compaction. */
  const failedCompactions = new Map<number, { reason: string; message: string }>();

  const getIdleCompactionState = Effect.fn("PiCompaction.idleState")(function*(): Effect.fn.Return<IdleCompactionState | null> {
    if (!deps.hasRoot()) return null;
    yield* Effect.promise(deps.ensureStarted);
    const conv = yield* Effect.promise(deps.getRootConversation);
    if (!conv) return null;

    const latest = yield* Effect.promise(deps.getLatestMessageMeta);
    if (!latest) return null;

    // Exact pi-durable estimateContext() logic: measured assistant usage after view.head +
    // estimateMessageTokens() for any messages after it.
    const view = yield* Effect.promise(() => conv.context(BG));
    let measured: AssistantMessage | undefined;
    const after = view.head?.id ?? Number.NEGATIVE_INFINITY;
    for (let index = view.entries.length - 1; index >= 0 && measured === undefined; index--) {
      const entry = view.entries[index]!;
      if (entry.id <= after) continue;
      const contrib = view.contributions[index] ?? [];
      for (let j = contrib.length - 1; j >= 0; j--) {
        const msg = contrib[j]!;
        if (msg.role === "assistant" && calculateContextTokens(msg.usage) > 0) {
          measured = msg;
          break;
        }
      }
    }
    const from = measured === undefined ? 0 : view.messages.lastIndexOf(measured) + 1;
    let activeTokens = measured === undefined ? 0 : calculateContextTokens(measured.usage);
    for (const msg of view.messages.slice(from)) {
      activeTokens += estimateMessageTokens(msg);
    }

    return {
      latestSeq: latest.seq,
      latestAt: latest.createdAt,
      activeTokens,
    };
  });

  const runIdleCompaction = Effect.fn("PiCompaction.runIdle")(function*(cfg: AgentConfig, latestAt: number): Effect.fn.Return<boolean> {
    const idleCfg = cfg.compactOnIdle;
    if (!idleCfg?.enabled) return false;
    cfg = yield* Effect.promise(() => deps.resolveConfig(cfg));

    yield* Effect.promise(deps.ensureStarted);
    yield* Effect.promise(() => deps.refreshModels(cfg));
    yield* Effect.promise(() => deps.ensureRoot(cfg));
    // Idle compaction only summarizes existing conversation history via the LLM and never invokes MCP tools
    // (matching `compactHistory()`), so MCP discovery stays lazy on run/input/tool calls and unreachable or
    // revoked MCP servers cannot break idle compaction.

    const conv = yield* Effect.promise(deps.getRootConversation);
    if (!conv) return false;

    yield* Effect.promise(() => deps.syncConversationConfig(conv, cfg));

    const view = yield* Effect.promise(() => conv.context(BG));
    const start = view.head === undefined ? 0 : 1;
    const activeEntries = view.entries.slice(start);
    const activeContributions = view.contributions.slice(start);

    let estimatedActiveTokens = 0;
    let firstNonSystemEntryTokens: number | null = null;
    const contentEntries: EntryRecord[] = [];
    for (let i = 0; i < activeEntries.length; i++) {
      const entry = activeEntries[i]!;
      const msgs = activeContributions[i] ?? [];
      let entryTokens = 0;
      for (const m of msgs) {
        if (m.role !== "system") {
          entryTokens += estimateMessageTokens(m);
        }
      }
      estimatedActiveTokens += entryTokens;
      if (entryTokens > 0 && firstNonSystemEntryTokens === null) {
        firstNonSystemEntryTokens = entryTokens;
      }
      if (isUserContentEntry(entry) || AssistantEntry.is(entry) || ToolResultEntry.is(entry)) {
        contentEntries.push(entry);
      }
    }
    if (contentEntries.length === 0) return false;

    const keepRecentTokens =
      idleCfg.keepRecentTokens ?? DEFAULT_COMPACT_ON_IDLE_KEEP_RECENT_TOKENS;
    const tailTokensAfterOldest =
      firstNonSystemEntryTokens !== null
        ? estimatedActiveTokens - firstNonSystemEntryTokens
        : 0;
    if (tailTokensAfterOldest <= 0) return false;

    yield* Effect.promise(() => deps.assertPlatformLlmCredits(cfg));

    const effectiveKeepRecentTokens = Math.min(keepRecentTokens, tailTokensAfterOldest);
    const pi = yield* Effect.promise(() => deps.harness().pi());
    const prevHeadId = view.head ? Number(view.head.id) : 0;

    yield* Effect.promise(() => conv.configure(
      { compaction: { enabled: true, keepRecentTokens: effectiveKeepRecentTokens } },
      BG,
    ));
    return yield* Effect.gen(function*() {
      const taskId = yield* Effect.promise(() => conv.compact(undefined, BG));
      const settled = yield* Effect.promise(() => pi.waitForTask(taskId, BG));
      // A failed summary is an error for the maintenance backoff (retried, then skipped), not a no-op (#1440).
      const failure = compactionFailure(Number(taskId), settled.state);
      if (failure) throw new Error(`Idle compaction failed (${failure.reason}): ${failure.message}`);
      if (settled.state.status === "terminal" && settled.state.outcome.status === "completed") {
        const compEntry = yield* findCompactionEntry(pi, conv, settled.state.outcome.result as CompactionTaskResult | undefined);
        if (compEntry && Number(compEntry.id) > prevHeadId) {
          const headId = Number(compEntry.head ?? compEntry.id);
          const compactedCount = contentEntries.filter((e) => Number(e.id) < headId).length;
          if (compactedCount > 0) {
            host.recordAndBroadcastEvent(null, "context_compacted", {
              upToSeq: headId,
              compactedCount,
              reason: "idle",
              idleSeconds: Math.max(0, Math.round(((yield* Clock.currentTimeMillis) - latestAt) / 1000)),
            });
            return true;
          }
        }
      }
      return false;
    }).pipe(Effect.ensuring(
      Effect.promise(() => conv.configure({ compaction: null }, BG).catch(() => {})),
    ));
  });

  /**
   * Why compaction task `taskId` produced no summary: pi's own failure (a failed, faulted, aborted or orphaned task), or
   * the bounded summary's (it declined, `onCompactionFailed`). `undefined` for a summary or a genuine no-op.
   */
  function compactionFailure(
    taskId: number,
    state: { status: string; outcome?: { status: string; error?: { message?: string; detail?: unknown }; reason?: string } },
  ): { reason: string; message: string } | undefined {
    const declined = failedCompactions.get(taskId);
    failedCompactions.delete(taskId);
    if (declined) return declined;
    if (state.status !== "terminal" || !state.outcome || state.outcome.status === "completed") return undefined;
    const detail = state.outcome.error?.detail as { reason?: unknown } | undefined;
    const reason = typeof detail?.reason === "string" ? detail.reason : state.outcome.status;
    return { reason, message: state.outcome.error?.message ?? state.outcome.reason ?? state.outcome.status };
  }

  const compactHistory = Effect.fn("PiCompaction.compactHistory")(function*(body?: CompactionInput): Effect.fn.Return<CompactionResult, ConflictError | ProviderError> {
    const cfg = yield* Effect.promise(() => deps.resolveConfig(host.getConfig()));
    yield* Effect.promise(() => deps.refreshModels(cfg));
    yield* Effect.promise(() => deps.ensureRoot(cfg));

    const pi = yield* Effect.promise(() => deps.harness().pi());
    const conv = yield* Effect.promise(deps.getRootConversation);
    if (!conv) {
      return { summary: "", upToSeq: 0, compactedCount: 0 };
    }

    const activeEntries = yield* Effect.promise(() => deps.harness().messages());
    const contentEntries = activeEntries.filter(
      (e) => isUserContentEntry(e) || AssistantEntry.is(e) || ToolResultEntry.is(e),
    );
    const keepLast = Math.max(0, Math.trunc(body?.keepLast ?? 0));

    if (body?.summary?.trim()) {
      const summary = body.summary.trim();
      let safeCutIdx = Math.max(0, contentEntries.length - keepLast);
      while (safeCutIdx > 0 && ToolResultEntry.is(contentEntries[safeCutIdx]!)) {
        safeCutIdx--;
      }
      const firstKept = contentEntries[safeCutIdx];
      const compactedCount = safeCutIdx;
      const upToSeq =
        safeCutIdx > 0
          ? Number(contentEntries[safeCutIdx - 1]!.id)
          : Number(contentEntries.at(-1)?.id ?? 0);

      const timestamp = yield* Clock.currentTimeMillis;
      const sub = yield* Effect.promise(() => conv.submit(
        {
          type: "write",
          entry: {
            kind: CompactionEntry.kind,
            head: firstKept ? firstKept.id : "self",
            model: [
              {
                role: "user",
                content: wrapCompactionSummary(summary),
                timestamp,
              },
            ],
            data: { reason: "manual" },
          },
        },
        BG,
      ));
      yield* Effect.promise(() => sub.wait(BG));

      host.recordAndBroadcastEvent(null, "context_compacted", {
        upToSeq,
        compactedCount,
      });
      return { summary, upToSeq, compactedCount };
    }

    if (contentEntries.length === 0) {
      return { summary: "", upToSeq: 0, compactedCount: 0 };
    }

    if (deps.isRunActive()) {
      return yield* new ConflictError({
        code: "agent_busy",
        message: "Cannot run automatic compaction while an agent run is active; wait for the run to finish or provide a summary",
      });
    }

    yield* Effect.promise(() => deps.syncConversationConfig(conv, cfg));
    yield* Effect.promise(() => deps.assertPlatformLlmCredits(cfg));

    // Run native pi-durable CompactionTask, computing keepRecentTokens from `keepLast`
    let keepRecentTokens = 0;
    if (keepLast > 0) {
      let cutIdx = Math.max(0, contentEntries.length - keepLast);
      while (cutIdx > 0 && ToolResultEntry.is(contentEntries[cutIdx]!)) {
        cutIdx--;
      }
      keepRecentTokens = contentEntries
        .slice(cutIdx)
        .reduce(
          (sum, e) => sum + (e.model ?? []).reduce((s, m) => s + estimateMessageTokens(m), 0),
          0,
        );
    }
    yield* Effect.promise(() => conv.configure({ compaction: { enabled: true, keepRecentTokens } }, BG));

    return yield* Effect.gen(function*() {
      const taskId = yield* Effect.promise(() => conv.compact(undefined, BG));
      const settled = yield* Effect.promise(() => pi.waitForTask(taskId, BG));
      const failure = compactionFailure(Number(taskId), settled.state);
      if (failure) {
        // The reason only: a provider's error text stays in the logs.
        console.warn("Manual compaction failed", { agentId: cfg.id, reason: failure.reason, error: failure.message });
        return yield* new ProviderError({
          code: "compaction_failed",
          message: `Compaction failed: the model did not produce a summary (${failure.reason}); nothing was compacted`,
        });
      }
      if (settled.state.status === "terminal" && settled.state.outcome.status === "completed") {
        const compEntry = yield* findCompactionEntry(pi, conv, settled.state.outcome.result as CompactionTaskResult | undefined);
        if (compEntry) {
          const msg = compEntry.model?.[0];
          const rawText =
            msg && msg.role === "user"
              ? typeof msg.content === "string"
                ? msg.content
                : msg.content
                    .filter((c): c is TextContent => c.type === "text")
                    .map((c) => c.text)
                    .join("\n")
              : "";
          const summary = unwrapCompactionSummary(rawText);
          const headId = Number(compEntry.head ?? compEntry.id);
          const compactedCount = contentEntries.filter((e) => Number(e.id) < headId).length;
          const upToSeq = headId;
          host.recordAndBroadcastEvent(null, "context_compacted", {
            upToSeq,
            compactedCount,
          });
          return { summary, upToSeq, compactedCount };
        }
      }
      return { summary: "", upToSeq: 0, compactedCount: 0 };
    }).pipe(Effect.ensuring(
      Effect.promise(() => conv.configure({ compaction: null }, BG).catch(() => {})),
    ));
  });

  const resetContext = Effect.fn("PiCompaction.resetContext")(function*(body?: CompactionInput): Effect.fn.Return<{ ok: true; upToSeq: number; summary: string }> {
    const cfg = host.getConfig();
    yield* Effect.promise(() => deps.ensureRoot(cfg));

    const summary = body?.summary?.trim() ?? "";
    const conv = yield* Effect.promise(deps.getRootConversation);
    const tailPage = conv ? (yield* Effect.promise(() => conv.entries({ order: "descending" }, 1, undefined, BG))) : null;
    const upToSeq = Number(tailPage?.items[0]?.id ?? 0);

    yield* Effect.promise(() => deps.harness().reset(summary || undefined));
    host.recordAndBroadcastEvent(null, "context_reset", { upToSeq });
    return { ok: true, upToSeq, summary };
  });

  return {
    getIdleCompactionState,
    runIdleCompaction,
    compactHistory,
    resetContext,
    recordFailure(ev: { taskId: number; reason: string; message: string }) {
      // Read by idle and manual compaction right after their task; a run's own compactions are never read.
      if (failedCompactions.size >= 32) failedCompactions.delete(failedCompactions.keys().next().value!);
      failedCompactions.set(ev.taskId, { reason: ev.reason, message: ev.message });
    },
  };
}

export class PiCompaction extends Context.Service<PiCompaction, ReturnType<typeof compactionService>>()("camelrun/PiCompaction") {
  static layer(deps: CompactionDependencies): Layer.Layer<PiCompaction> {
    return Layer.sync(PiCompaction, () => compactionService(deps));
  }
}
