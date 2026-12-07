// PiAgentEngine idle and manual compaction, context reset, dreams.
// Moved verbatim from the PiAgentEngine class: each function takes the instance as `t` (see ./engine-context.ts).
import type { Engine } from "./engine-context.ts";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { AssistantEntry, CompactionEntry, ToolResultEntry, type Cursor, type EntryId, type EntryRecord, type SubmissionId } from "@earendil-works/pi-durable";
import { ApiError, DEFAULT_COMPACT_ON_IDLE_KEEP_RECENT_TOKENS, type AgentConfig } from "../types.ts";
import type { BillingUsageEvent } from "./extensions.ts";
import { estimateRequestTokens } from "./bounded-compaction.ts";
import { DREAM_MAX_CHUNKS } from "./dream-core.ts";
import { extractTextContent, isUserContentEntry, unwrapCompactionSummary, wrapCompactionSummary } from "./migrate.ts";
import type { completePiModel } from "./models.ts";
import { BG } from "./engine-shared.ts";
import { assertPlatformLlmCredits, owe, owePendingCost } from "./engine-billing.ts";
import { hasPiRootConversation } from "./engine-history.ts";
import { activeRunMaxTurns, activeRunRow, refreshModels, syncConversationConfig } from "./engine-models.ts";
import { getOrRehydrateActiveTracker } from "./engine-run-tracker.ts";

export { DREAM_MAX_CHUNKS };

const isContentEntry = (e: EntryRecord) =>
  isUserContentEntry(e) || AssistantEntry.is(e) || ToolResultEntry.is(e);

export async function getIdleCompactionState(t: Engine, _cfg?: AgentConfig): Promise<{ latestSeq: number; latestAt: number; activeTokens: number } | null> {
  if (!t.rootReady && !hasPiRootConversation(t)) return null;
  await t.ensureStarted();
  const conv = await t.getRootConversation();
  if (!conv) return null;

  const latest = await t.getLatestMessageMeta();
  if (!latest) return null;

  const view = await conv.context(BG);
  return {
    latestSeq: latest.seq,
    latestAt: latest.createdAt,
    activeTokens: estimateRequestTokens(view.messages),
  };
}

async function prepareCompaction(t: Engine, rawCfg: AgentConfig) {
  const cfg = await t.resolveDefaultConfig(rawCfg, getOrRehydrateActiveTracker(t)?.billingModel);
  await t.ensureStarted();
  await refreshModels(t, cfg);
  await t.ensureRoot(cfg);
  return { cfg, conv: await t.getRootConversation() };
}

async function runCompactionTask(
  t: Engine,
  conv: NonNullable<Awaited<ReturnType<Engine["getRootConversation"]>>>,
  cfg: AgentConfig,
  opts: {
    keepRecentTokens: number;
    contentEntries: readonly EntryRecord[];
    minEntryId?: number;
    requireCompacted?: boolean;
    eventData?: Record<string, unknown>;
    onFailure: (failure: { reason: string; message: string }) => never;
  },
): Promise<{ summary: string; upToSeq: number; compactedCount: number } | null> {
  await syncConversationConfig(t, conv, cfg, activeRunMaxTurns(t));
  await assertPlatformLlmCredits(t, cfg);
  const pi = await t.harness.pi();
  await conv.configure({ compaction: { enabled: true, keepRecentTokens: opts.keepRecentTokens } }, BG);
  try {
    const taskId = await conv.compact(undefined, BG);
    const settled = await pi.waitForTask(taskId, BG);
    const failure = compactionFailure(t, Number(taskId), settled.state);
    if (failure) opts.onFailure(failure);
    if (settled.state.status !== "terminal" || settled.state.outcome.status !== "completed") return null;

    const result = settled.state.outcome.result as
      | { entryId?: EntryId; submissionId?: SubmissionId }
      | undefined;
    if (result?.submissionId !== undefined) {
      const sub = await pi.submission(result.submissionId, BG);
      await sub?.wait(BG);
    }
    if (result?.entryId === undefined && result?.submissionId === undefined) return null;

    let compEntry: EntryRecord | undefined;
    let cursor: Cursor | undefined;
    for (;;) {
      const page = await conv.entries({ order: "descending" }, 16, cursor, BG);
      compEntry =
        result?.entryId !== undefined
          ? page.items.find((e) => Number(e.id) === Number(result.entryId))
          : page.items.find((e) => CompactionEntry.is(e));
      if (compEntry || !page.next) break;
      cursor = page.next;
    }
    if (!compEntry || (opts.minEntryId !== undefined && Number(compEntry.id) <= opts.minEntryId)) {
      return null;
    }

    const msg = compEntry.model?.[0];
    const rawText = msg && msg.role === "user" ? extractTextContent(msg.content) : "";
    const upToSeq = Number(compEntry.head ?? compEntry.id);
    const compactedCount = opts.contentEntries.filter((e) => Number(e.id) < upToSeq).length;
    if (opts.requireCompacted && compactedCount <= 0) return null;
    t.host.recordAndBroadcastEvent(null, "context_compacted", {
      upToSeq,
      compactedCount,
      ...opts.eventData,
    });
    return { summary: unwrapCompactionSummary(rawText), upToSeq, compactedCount };
  } finally {
    await conv.configure({ compaction: null }, BG).catch(() => {});
  }
}

export async function runIdleCompaction(t: Engine, rawCfg: AgentConfig, latestAt: number): Promise<boolean> {
  const idleCfg = rawCfg.compactOnIdle;
  if (!idleCfg?.enabled) return false;
  // Idle compaction only summarizes existing conversation history via the LLM and never invokes MCP tools
  // (matching `compactHistory()`), so MCP discovery stays lazy on run/input/tool calls and unreachable or
  // revoked MCP servers cannot break idle compaction.
  const { cfg, conv } = await prepareCompaction(t, rawCfg);
  if (!conv) return false;

  const view = await conv.context(BG);
  const start = view.head === undefined ? 0 : 1;
  const activeEntries = view.entries.slice(start);
  const activeContributions = view.contributions.slice(start);

  let estimatedActiveTokens = 0;
  let firstNonSystemEntryTokens: number | null = null;
  const contentEntries: EntryRecord[] = [];
  for (let i = 0; i < activeEntries.length; i++) {
    const entry = activeEntries[i]!;
    let entryTokens = 0;
    for (const m of activeContributions[i] ?? []) {
      if (m.role !== "system") entryTokens += estimateMessageTokens(m);
    }
    estimatedActiveTokens += entryTokens;
    if (entryTokens > 0 && firstNonSystemEntryTokens === null) {
      firstNonSystemEntryTokens = entryTokens;
    }
    if (isContentEntry(entry)) contentEntries.push(entry);
  }
  if (contentEntries.length === 0) return false;

  const keepRecentTokens = idleCfg.keepRecentTokens ?? DEFAULT_COMPACT_ON_IDLE_KEEP_RECENT_TOKENS;
  const tailTokensAfterOldest =
    firstNonSystemEntryTokens !== null ? estimatedActiveTokens - firstNonSystemEntryTokens : 0;
  if (tailTokensAfterOldest <= 0) return false;

  return Boolean(
    await runCompactionTask(t, conv, cfg, {
      keepRecentTokens: Math.min(keepRecentTokens, tailTokensAfterOldest),
      contentEntries,
      minEntryId: view.head ? Number(view.head.id) : 0,
      requireCompacted: true,
      eventData: {
        reason: "idle",
        idleSeconds: Math.max(0, Math.round((Date.now() - latestAt) / 1000)),
      },
      onFailure: (failure) => {
        // A failed summary is an error for the maintenance backoff (retried, then skipped), not a no-op (#1440).
        throw new Error(`Idle compaction failed (${failure.reason}): ${failure.message}`);
      },
    }),
  );
}

/**
 * Why compaction task `taskId` produced no summary: pi's own failure (a failed, faulted, aborted or orphaned task), or
 * the bounded summary's (it declined, `onCompactionFailed`). `undefined` for a summary or a genuine no-op.
 */
export function compactionFailure(t: Engine, taskId: number, state: { status: string; outcome?: { status: string; error?: { message?: string; detail?: unknown }; reason?: string } }): { reason: string; message: string } | undefined {
  const declined = t.failedCompactions.get(taskId);
  t.failedCompactions.delete(taskId);
  if (declined) return declined;
  if (state.status !== "terminal" || !state.outcome || state.outcome.status === "completed") return undefined;
  const detail = state.outcome.error?.detail as { reason?: unknown } | undefined;
  const reason = typeof detail?.reason === "string" ? detail.reason : state.outcome.status;
  return { reason, message: state.outcome.error?.message ?? state.outcome.reason ?? state.outcome.status };
}

export async function compactHistory(t: Engine, body?: {
    summary?: string;
    keepLast?: number;
  }): Promise<{ summary: string; upToSeq: number; compactedCount: number }> {
  const { cfg, conv } = await prepareCompaction(t, t.host.getConfig());
  if (!conv) return { summary: "", upToSeq: 0, compactedCount: 0 };

  const contentEntries = (await t.harness.messages()).filter(isContentEntry);
  const keepLast = Math.max(0, Math.trunc(body?.keepLast ?? 0));
  let cutIdx = Math.max(0, contentEntries.length - keepLast);
  while (cutIdx > 0 && ToolResultEntry.is(contentEntries[cutIdx]!)) {
    cutIdx--;
  }

  if (body?.summary?.trim()) {
    const summary = body.summary.trim();
    const firstKept = contentEntries[cutIdx];
    const compactedCount = cutIdx;
    const upToSeq =
      cutIdx > 0
        ? Number(contentEntries[cutIdx - 1]!.id)
        : Number(contentEntries.at(-1)?.id ?? 0);

    const sub = await conv.submit(
      {
        type: "write",
        entry: {
          kind: CompactionEntry.kind,
          head: firstKept ? firstKept.id : "self",
          model: [{ role: "user", content: wrapCompactionSummary(summary), timestamp: Date.now() }],
          data: { reason: "manual" },
        },
      },
      BG,
    );
    await sub.wait(BG);

    t.host.recordAndBroadcastEvent(null, "context_compacted", { upToSeq, compactedCount });
    return { summary, upToSeq, compactedCount };
  }

  if (contentEntries.length === 0 || (keepLast > 0 && cutIdx === 0)) {
    return { summary: "", upToSeq: 0, compactedCount: 0 };
  }

  if (activeRunRow(t)) {
    throw new ApiError(
      409,
      "agent_busy",
      "Cannot run automatic compaction while an agent run is active; wait for the run to finish or provide a summary",
    );
  }

  // Run native pi-durable CompactionTask, computing keepRecentTokens from `keepLast`
  const keepRecentTokens = keepLast > 0
    ? contentEntries
        .slice(cutIdx)
        .reduce((sum, e) => sum + (e.model ?? []).reduce((s, m) => s + estimateMessageTokens(m), 0), 0)
    : 0;

  return (
    (await runCompactionTask(t, conv, cfg, {
      keepRecentTokens,
      contentEntries,
      onFailure: (failure) => {
        // The reason only: a provider's error text stays in the logs.
        console.warn("Manual compaction failed", { agentId: cfg.id, reason: failure.reason, error: failure.message });
        throw new ApiError(
          502,
          "compaction_failed",
          `Compaction failed: the model did not produce a summary (${failure.reason}); nothing was compacted`,
        );
      },
    })) ?? { summary: "", upToSeq: 0, compactedCount: 0 }
  );
}

export async function resetContext(t: Engine, body?: {
    summary?: string;
    keepLast?: number;
  }): Promise<{ ok: true; upToSeq: number; summary: string }> {
  const cfg = t.host.getConfig();
  await t.ensureRoot(cfg);

  const summary = body?.summary?.trim() ?? "";
  const conv = await t.getRootConversation();
  const tailPage = conv ? await conv.entries({ order: "descending" }, 1, undefined, BG) : null;
  const upToSeq = Number(tailPage?.items[0]?.id ?? 0);

  await t.harness.reset(summary || undefined);
  t.host.recordAndBroadcastEvent(null, "context_reset", { upToSeq });
  return { ok: true, upToSeq, summary };
}

export async function consolidateDream(t: Engine): Promise<{
    ok: boolean;
    path: string;
    commit: string;
    summary: string;
    /** Model requests this pass made (one per chunk of new history). */
    chunks: number;
    /** The newest history position folded into MEMORY.md so far. */
    consolidatedThrough: number;
    /** History is left for the next pass (a pass folds at most `DREAM_MAX_CHUNKS` chunks or stops at `budgetUsd`). */
    remaining: boolean;
    unprocessedChunks: number;
    unreadSessions: number;
    unreadNotes: number;
    stopReason: "completed" | "budget" | "chunk_cap";
    dreamId: string;
    storeId: string;
  }> {
  if (!t.host.runAgentDreamNow) {
    throw new ApiError(500, "internal", "Unified dream runner is not wired on this agent host");
  }
  return t.host.runAgentDreamNow();
}

/** True once a dream wrote MEMORY.md: the system prompt then says it exists (`MEMORY_FILE_PROMPT_LINE`). */
export function memoryFileWritten(t: Engine): boolean {
  return t.host.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'memory_file_written'`).toArray().length > 0;
}

export async function oweDreamCompletion(
  t: Engine,
  cfg: AgentConfig,
  completion: Awaited<ReturnType<typeof completePiModel>>,
  isByok: boolean,
  refId: string,
): Promise<void> {
  const dreamCostUsd = isByok ? 0 : completion.costUsd;
  if ((completion.costPending || completion.costUnknown) && !isByok) {
    await owePendingCost(
      t,
      cfg,
      { provider: completion.message.provider, model: completion.message.model, costPending: completion.costPending } as BillingUsageEvent,
      `${refId}:pending`,
    );
  }
  if (completion.inputTokens > 0 || completion.outputTokens > 0 || dreamCostUsd > 0) {
    await owe(t, {
      refId,
      tenantId: cfg.tenantId,
      kind: "dream",
      input: {
        responseCount: 0,
        model: cfg.model,
        inputTokens: completion.inputTokens,
        outputTokens: completion.outputTokens,
        cacheReadTokens: completion.cacheReadTokens,
        vmMs: 0,
        costUsd: dreamCostUsd,
        note: `Dream ${cfg.key} (${cfg.id})`,
        agentId: cfg.id,
        ...(isByok ? { byok: true } : {}),
      },
    });
  }
}
