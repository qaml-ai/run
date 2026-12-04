// PiAgentEngine idle and manual compaction, context reset, dreams.
// Moved verbatim from the PiAgentEngine class: each function takes the instance as `t` (see ./engine-context.ts).
import type { Engine } from "./engine-context.ts";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { AssistantEntry, CompactionEntry, ToolResultEntry, type EntryId, type EntryRecord, type SubmissionId } from "@earendil-works/pi-durable";
import { CamelFsClient } from "../camelfs.ts";
import { assertWorkspaceWritable } from "../lib/workspace-access.ts";
import { randomId } from "../crypto.ts";
import { getTenantStub } from "../tenant-do.ts";
import { ApiError, DEFAULT_COMPACT_ON_IDLE_KEEP_RECENT_TOKENS, type AgentConfig } from "../types.ts";
import type { BillingUsageEvent } from "./extensions.ts";
import { cleanMemoryDoc, DREAM_SYSTEM_PROMPT, dreamChunkBudgetChars, dreamChunks, dreamItemLine, dreamUserPrompt } from "./dream-core.ts";
import { isUserContentEntry, mapPiHistoryMessage, unwrapCompactionSummary, wrapCompactionSummary } from "./migrate.ts";
import { completePiModel, getModelContextWindow, parsePiModelRef, prefetchedCredentialsFor } from "./models.ts";
import { BG } from "./engine-shared.ts";

/** Chunks (model requests) one dream folds at most; the rest of the history waits for the next pass. */
export const DREAM_MAX_CHUNKS = 8;

export async function getIdleCompactionState(t: Engine, _cfg?: AgentConfig): Promise<{ latestSeq: number; latestAt: number; activeTokens: number } | null> {
  if (!t.rootReady && !t.hasPiRootConversation()) return null;
  await t.ensureStarted();
  const conv = await t.getRootConversation();
  if (!conv) return null;

  const latest = await t.getLatestMessageMeta();
  if (!latest) return null;

  // Exact pi-durable estimateContext() logic: measured assistant usage after view.head +
  // estimateMessageTokens() for any messages after it.
  const view = await conv.context(BG);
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
}

export async function runIdleCompaction(t: Engine, cfg: AgentConfig, latestAt: number): Promise<boolean> {
  const idleCfg = cfg.compactOnIdle;
  if (!idleCfg?.enabled) return false;
  cfg = await t.resolveDefaultConfig(cfg, t.getOrRehydrateActiveTracker()?.billingModel);

  await t.ensureStarted();
  await t.refreshModels(cfg);
  await t.ensureRoot(cfg);
  // Idle compaction only summarizes existing conversation history via the LLM and never invokes MCP tools
  // (matching `compactHistory()`), so MCP discovery stays lazy on run/input/tool calls and unreachable or
  // revoked MCP servers cannot break idle compaction.

  const conv = await t.getRootConversation();
  if (!conv) return false;

  await t.syncConversationConfig(conv, cfg, t.activeRunMaxTurns());

  const view = await conv.context(BG);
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

  await t.assertPlatformLlmCredits(cfg);

  const effectiveKeepRecentTokens = Math.min(keepRecentTokens, tailTokensAfterOldest);
  const pi = await t.harness.pi();
  const prevHeadId = view.head ? Number(view.head.id) : 0;

  await conv.configure(
    { compaction: { enabled: true, keepRecentTokens: effectiveKeepRecentTokens } },
    BG,
  );
  try {
    const taskId = await conv.compact(undefined, BG);
    const settled = await pi.waitForTask(taskId, BG);
    // A failed summary is an error for the maintenance backoff (retried, then skipped), not a no-op (#1440).
    const failure = t.compactionFailure(Number(taskId), settled.state);
    if (failure) throw new Error(`Idle compaction failed (${failure.reason}): ${failure.message}`);
    if (settled.state.status === "terminal" && settled.state.outcome.status === "completed") {
      const result = settled.state.outcome.result as
        | { entryId?: EntryId; submissionId?: SubmissionId }
        | undefined;
      if (result?.submissionId !== undefined) {
        const sub = await pi.submission(result.submissionId, BG);
        await sub?.wait(BG);
      }
      if (result?.entryId !== undefined || result?.submissionId !== undefined) {
        let compEntry: EntryRecord | undefined;
        let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
        for (;;) {
          const page = await conv.entries({ order: "descending" }, 16, cursor, BG);
          compEntry =
            result?.entryId !== undefined
              ? page.items.find((e) => Number(e.id) === Number(result.entryId))
              : page.items.find((e) => CompactionEntry.is(e));
          if (compEntry || !page.next) break;
          cursor = page.next;
        }
        if (compEntry && Number(compEntry.id) > prevHeadId) {
          const headId = Number(compEntry.head ?? compEntry.id);
          const compactedCount = contentEntries.filter((e) => Number(e.id) < headId).length;
          if (compactedCount > 0) {
            t.host.recordAndBroadcastEvent(null, "context_compacted", {
              upToSeq: headId,
              compactedCount,
              reason: "idle",
              idleSeconds: Math.max(0, Math.round((Date.now() - latestAt) / 1000)),
            });
            return true;
          }
        }
      }
    }
    return false;
  } finally {
    await conv.configure({ compaction: null }, BG).catch(() => {});
  }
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
  const cfg = await t.resolveDefaultConfig(t.host.getConfig(), t.getOrRehydrateActiveTracker()?.billingModel);
  await t.refreshModels(cfg);
  await t.ensureRoot(cfg);

  const pi = await t.harness.pi();
  const conv = await t.getRootConversation();
  if (!conv) {
    return { summary: "", upToSeq: 0, compactedCount: 0 };
  }

  const activeEntries = await t.harness.messages();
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

    const sub = await conv.submit(
      {
        type: "write",
        entry: {
          kind: CompactionEntry.kind,
          head: firstKept ? firstKept.id : "self",
          model: [
            {
              role: "user",
              content: wrapCompactionSummary(summary),
              timestamp: Date.now(),
            },
          ],
          data: { reason: "manual" },
        },
      },
      BG,
    );
    await sub.wait(BG);

    t.host.recordAndBroadcastEvent(null, "context_compacted", {
      upToSeq,
      compactedCount,
    });
    return { summary, upToSeq, compactedCount };
  }

  if (contentEntries.length === 0) {
    return { summary: "", upToSeq: 0, compactedCount: 0 };
  }

  if (t.activeRunRow()) {
    throw new ApiError(
      409,
      "agent_busy",
      "Cannot run automatic compaction while an agent run is active; wait for the run to finish or provide a summary",
    );
  }

  await t.syncConversationConfig(conv, cfg, t.activeRunMaxTurns());
  await t.assertPlatformLlmCredits(cfg);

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
  await conv.configure({ compaction: { enabled: true, keepRecentTokens } }, BG);

  try {
    const taskId = await conv.compact(undefined, BG);
    const settled = await pi.waitForTask(taskId, BG);
    const failure = t.compactionFailure(Number(taskId), settled.state);
    if (failure) {
      // The reason only: a provider's error text stays in the logs.
      console.warn("Manual compaction failed", { agentId: cfg.id, reason: failure.reason, error: failure.message });
      throw new ApiError(
        502,
        "compaction_failed",
        `Compaction failed: the model did not produce a summary (${failure.reason}); nothing was compacted`,
      );
    }
    if (settled.state.status === "terminal" && settled.state.outcome.status === "completed") {
      const result = settled.state.outcome.result as
        | { entryId?: EntryId; submissionId?: SubmissionId }
        | undefined;
      if (result?.submissionId !== undefined) {
        const sub = await pi.submission(result.submissionId, BG);
        await sub?.wait(BG);
      }
      if (result?.entryId !== undefined || result?.submissionId !== undefined) {
        let compEntry: EntryRecord | undefined;
        let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
        for (;;) {
          const page = await conv.entries({ order: "descending" }, 16, cursor, BG);
          compEntry =
            result?.entryId !== undefined
              ? page.items.find((e) => Number(e.id) === Number(result.entryId))
              : page.items.find((e) => CompactionEntry.is(e));
          if (compEntry || !page.next) break;
          cursor = page.next;
        }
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
          t.host.recordAndBroadcastEvent(null, "context_compacted", {
            upToSeq,
            compactedCount,
          });
          return { summary, upToSeq, compactedCount };
        }
      }
    }
    return { summary: "", upToSeq: 0, compactedCount: 0 };
  } finally {
    await conv.configure({ compaction: null }, BG).catch(() => {});
  }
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
    /** History is left for the next pass (a pass folds at most `DREAM_MAX_CHUNKS` chunks). */
    remaining: boolean;
  }> {
  const cfg = await t.resolveDefaultConfig(t.host.getConfig());
  // Before the model call: a read-only MEMORY.md would be refused by the lineage after it was paid for.
  assertWorkspaceWritable(cfg.workspace, { puts: [{ path: "MEMORY.md" }] });
  const { isByok, prefetchedProvider } = await t.assertPlatformLlmCredits(cfg);
  const { repoId, lineage, branch } = await t.host.ensureAgentRepository();
  const cfs = new CamelFsClient(t.host.env, cfg.tenantId);

  let existingMemory = "";
  try {
    const readRes = await cfs.read(lineage, { at: branch, path: "MEMORY.md" });
    if (readRes.content) existingMemory = readRes.content;
  } catch {
    // MEMORY.md doesn't exist yet
  }

  // The history this file has not seen: every message after the last pass, verbatim, oldest first (pi's public
  // entry pages; compacted turns included). Before 2026-12, a dream read only the newest 100 messages.
  const ref = parsePiModelRef(cfg.model, t.host.env);
  const contextWindow = getModelContextWindow(cfg.model) ?? (ref.provider === "mock" ? 128_000 : null);
  if (!contextWindow) {
    throw new ApiError(502, "dream_model_window_unknown", `Dreaming needs the context window of ${cfg.model}, which is not known`);
  }
  const budget = dreamChunkBudgetChars({ contextWindow, maxTokens: 16_000 }, existingMemory.length);
  const doneThrough = Number(
    t.host.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'dream_consolidated_through'`).toArray()[0]?.v ?? 0,
  );
  await t.ensureStarted();
  const conv = await t.getRootConversation();
  const lines: string[] = [];
  const seqs: number[] = [];
  let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
  let run: string | null = null;
  let more = false;
  if (conv) {
    for (;;) {
      const page = await conv.entries({ order: "ascending", minEntryId: (doneThrough + 1) as EntryId }, 128, cursor, BG);
      for (const e of page.items) {
        const m = mapPiHistoryMessage(e, undefined, run);
        if (!m) continue;
        if (m.role === "user") run = m.runId;
        const c = m.content as { text?: string; toolCalls?: Array<{ name: string; argumentsJson: string }>; toolName?: string };
        let text = c.text ?? "";
        if (m.role === "assistant" && c.toolCalls?.length) {
          text = [text, ...c.toolCalls.map((t) => `[tool call ${t.name}] ${t.argumentsJson.slice(0, 500)}`)].filter(Boolean).join("\n");
        }
        if (!text.trim() || (m.role !== "user" && m.role !== "assistant" && m.role !== "tool")) continue;
        lines.push(dreamItemLine({ seq: m.seq, role: m.role, createdAt: m.createdAt, text, toolName: c.toolName }));
        seqs.push(m.seq);
      }
      if (!page.next || page.items.length === 0) break;
      cursor = page.next;
      // Stop reading once this pass has its chunks: the rest waits for the next pass.
      if (lines.reduce((n, l) => n + l.length + 2, 0) > budget * DREAM_MAX_CHUNKS) {
        more = true;
        break;
      }
    }
  }
  const allChunks = dreamChunks(lines, budget);
  const chunks = allChunks.slice(0, DREAM_MAX_CHUNKS);
  more ||= allChunks.length > chunks.length;
  const lastSeq = chunks.length ? seqs[chunks.slice(0, chunks.length).reduce((n, c) => n + c.length, 0) - 1]! : doneThrough;

  const prefetchedCredentials = prefetchedCredentialsFor(t.host.env, cfg.model, cfg.keyScope, prefetchedProvider);
  let memory = existingMemory;
  for (let i = 0; i < chunks.length; i++) {
    const completion = await completePiModel({
      env: t.host.env,
      tenantId: cfg.tenantId,
      agentId: cfg.id,
      definitionSlug: cfg.definition ?? "",
      billingMode: isByok ? "byok" : "platform",
      model: cfg.model,
      keyScope: cfg.keyScope ?? null,
      prefetchedCredentials,
      instructions: DREAM_SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: dreamUserPrompt(memory, chunks[i]!, i + 1, chunks.length, more),
          timestamp: Date.now(),
        },
      ],
    });
    // MONEY: each chunk's charge is recorded as soon as its call returns, before the next call or the write.
    await t.oweDreamCompletion(cfg, completion, isByok);
    const next = cleanMemoryDoc(completion.text);
    if (!next) {
      throw new ApiError(502, "dream_empty", "The model answered an empty MEMORY.md; nothing was written");
    }
    memory = next;
  }
  const finalDoc = memory.trim() || "# Consolidated Agent Memory";

  const writeOut = await cfs.write(lineage, {
    ref: branch,
    holder: cfg.id,
    author: `agent:${cfg.id}`,
    message: "dream: consolidate MEMORY.md",
    puts: [{ path: "MEMORY.md", content: finalDoc + "\n", mode: 0o644 }],
  });

  const tenantStub = getTenantStub(t.host.env, cfg.tenantId);
  void tenantStub.updateRepoCommit(repoId, writeOut.commit).catch(() => {});

  t.host.ctx.storage.sql.exec(
    `INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('dream_consolidated_through', ?1)`,
    String(lastSeq),
  );
  t.host.ctx.storage.sql.exec(`INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('memory_file_written', '1')`);

  t.host.recordAndBroadcastEvent(null, "dream_completed", {
    path: "MEMORY.md",
    commit: writeOut.commit,
    chunks: chunks.length,
    consolidatedThrough: lastSeq,
    remaining: more,
  });

  return {
    ok: true,
    path: "MEMORY.md",
    commit: writeOut.commit,
    summary: finalDoc,
    chunks: chunks.length,
    consolidatedThrough: lastSeq,
    remaining: more,
  };
}

/** True once a dream wrote MEMORY.md: the system prompt then says it exists (`MEMORY_FILE_PROMPT_LINE`). */
export function memoryFileWritten(t: Engine): boolean {
  return t.host.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'memory_file_written'`).toArray().length > 0;
}

export async function oweDreamCompletion(t: Engine, cfg: AgentConfig, completion: Awaited<ReturnType<typeof completePiModel>>, isByok: boolean): Promise<void> {
  const dreamCostUsd = isByok ? 0 : completion.costUsd;
  if ((completion.costPending || completion.costUnknown) && !isByok) {
    await t.owePendingCost(
      cfg,
      { provider: completion.message.provider, model: completion.message.model, costPending: completion.costPending } as BillingUsageEvent,
      `dream:${randomId("drm", 8)}`,
    );
  }
  if (completion.inputTokens > 0 || completion.outputTokens > 0 || dreamCostUsd > 0) {
    await t.owe({
      refId: `dream:${cfg.id}:${randomId("drm", 8)}`,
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
