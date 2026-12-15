// PiAgentEngine history index and pager, history reads, fork planning and seeding, passive notes.
// Moved verbatim from the PiAgentEngine class: each function takes the instance as `t` (see ./engine-context.ts).
import type { Engine } from "./engine-context.ts";
import { AssistantEntry, ROOT_CONVERSATION_ID, ToolResultEntry, type Conversation, type EntryId, type EntryRecord, type JsonObject } from "@earendil-works/pi-durable";
import { getTenantStub } from "../tenant-rpc.ts";
import { ApiError, type AgentConfig } from "../types.ts";
import { ensurePiHistoryIndexes, readPiHistoryPage } from "./history.ts";
import { ensureHistoryTables, historyRead, historySearchStructured, type HistoryCoverage, type HistorySearchHit, type HistorySql } from "./history-core.ts";
import { catchUpHistoryIndex, historyDocReader, type EntryPager } from "./history-index.ts";
import { CamelRunUserEntry, copyPiEntriesToConversation, isUserContentEntry, type MappedHistoryResult } from "./migrate.ts";
import { type ActiveRunTracker, BG, type ForkEntryMeta, type ForkPlan } from "./engine-shared.ts";
import { ensureExtensionsInstalled } from "./engine-extensions.ts";
import { agentChangeFingerprint, buildAgentChange, refreshModels } from "./engine-models.ts";
import { getOrRehydrateActiveTracker } from "./engine-run-tracker.ts";

export function assistantToolCallIds(entry: EntryRecord): Set<string> | null {
  const msg = entry.model?.[0];
  if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return null;
  const ids = new Set<string>();
  for (const block of msg.content) {
    if (block.type === "toolCall" && typeof block.id === "string" && block.id) ids.add(block.id);
  }
  return ids.size > 0 ? ids : null;
}

/** The history tools are on for every agent unless `history: { enabled: false }` (only then is no index kept). */
export function historyEnabled(t: Engine): boolean {
  const cfg = t.host.readConfigOrNull();
  return Boolean(cfg) && cfg!.history?.enabled !== false;
}

export function historyPager(t: Engine, conv: Conversation): EntryPager {
  return (query, limit, cursor) =>
    conv.entries(
      {
        order: query.order,
        ...(query.minEntryId !== undefined ? { minEntryId: query.minEntryId as EntryId } : {}),
        ...(query.maxEntryId !== undefined ? { maxEntryId: query.maxEntryId as EntryId } : {}),
      },
      limit,
      cursor,
      BG,
    );
}

export function historySql(t: Engine): HistorySql {
  const sql = t.host.ctx.storage.sql as unknown as HistorySql;
  if (!t.historyTablesReady) {
    ensureHistoryTables(sql);
    t.historyTablesReady = true;
  }
  return sql;
}

/** Indexes history entries after the high-water mark, for at most `budgetMs`. */
export async function indexHistory(t: Engine, budgetMs: number) {
  await t.ensureStarted();
  const conv = await t.getRootConversation();
  const sql = historySql(t);
  if (!conv) return { indexed: 0, scannedThrough: 0, newest: 0, done: true };
  return catchUpHistoryIndex({
    sql,
    transaction: (fn) => t.host.ctx.storage.transactionSync(fn),
    entries: historyPager(t, conv),
    budgetMs,
  });
}

/** For a history tool call: the index caught up (lazily backfilled), a reader of verbatim entries, and coverage. */
export async function prepareHistoryIndex(t: Engine) {
  const result = await t.indexHistory(20_000);
  const conv = await t.getRootConversation();
  const sql = historySql(t);
  if (!conv) throw new Error("history_unavailable: the agent has no conversation yet");
  return {
    sql,
    read: historyDocReader(sql, historyPager(t, conv)),
    coverage: {
      scannedThrough: result.scannedThrough,
      newest: result.newest,
      currentRunId: getOrRehydrateActiveTracker(t)?.runId ?? null,
    },
  };
}

export async function searchTranscript(
  t: Engine,
  args: { query: string; limit?: number; role?: string; after?: string; before?: string },
): Promise<{ hits: HistorySearchHit[]; coverage: HistoryCoverage }> {
  if (!t.rootReady && !hasPiRootConversation(t)) {
    return { hits: [], coverage: { scannedThrough: 0, newest: 0 } };
  }
  const result = await t.indexHistory(10_000);
  const conv = await t.getRootConversation();
  if (!conv) return { hits: [], coverage: { scannedThrough: 0, newest: 0 } };
  const sql = historySql(t);
  return historySearchStructured(
    sql,
    args as Record<string, unknown>,
    historyDocReader(sql, historyPager(t, conv)),
    { scannedThrough: result.scannedThrough, newest: result.newest },
  );
}

export async function readTranscript(
  t: Engine,
  args: { position?: number; runId?: string; before?: number; limit?: number; maxCharsPerMessage?: number },
): Promise<string> {
  if (!t.rootReady && !hasPiRootConversation(t)) return "No conversation history yet.";
  const result = await t.indexHistory(10_000);
  const conv = await t.getRootConversation();
  if (!conv) return "No conversation history yet.";
  const sql = historySql(t);
  return historyRead(
    sql,
    {
      ...(args.position !== undefined ? { position: args.position } : {}),
      ...(args.runId !== undefined ? { run_id: args.runId } : {}),
      ...(args.before !== undefined ? { before: args.before } : {}),
      ...(args.limit !== undefined ? { limit: args.limit } : {}),
      ...(args.maxCharsPerMessage !== undefined ? { max_chars_per_message: args.maxCharsPerMessage } : {}),
    },
    historyDocReader(sql, historyPager(t, conv)),
    { scannedThrough: result.scannedThrough, newest: result.newest },
  );
}

export async function getRootConversation(t: Engine): Promise<Conversation | undefined> {
  const pi = await t.harness.pi();
  return pi.conversation(ROOT_CONVERSATION_ID, BG);
}

export function hasPiRootConversation(t: Engine): boolean {
  const hasTable = t.host.ctx.storage.sql
    .exec<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_conversations' LIMIT 1`,
    )
    .toArray();
  if (hasTable.length === 0) return false;
  const rows = t.host.ctx.storage.sql
    .exec<{ id: number }>(`SELECT id FROM pi_conversations WHERE id = 1 LIMIT 1`)
    .toArray();
  return rows.length > 0;
}

export async function recordRunRepoCommit(t: Engine, tracker: ActiveRunTracker, cfg: AgentConfig): Promise<void> {
  const targetEntryId = tracker.lastMessageEntryId;
  if (targetEntryId === null) return;
  let commit = tracker.lastRepoCommit;
  if (!commit && cfg.repoId) {
    commit =
      (
        await getTenantStub(t.host.env, cfg.tenantId)
          .getRepo(cfg.repoId)
          .catch(() => null)
      )?.commit || null;
  }
  if (commit) {
    recordEntryMeta(t, targetEntryId, tracker.runId, undefined, commit);
  }
}

export function recordEntryMeta(t: Engine, entryId: number, runId: string | null, meta?: Record<string, unknown>, repoCommit?: string | null): void {
  try {
    t.host.ctx.storage.sql.exec(
      `INSERT INTO pi_entry_meta (entry_id, run_id, meta_json, repo_commit)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(entry_id) DO UPDATE SET
           run_id = COALESCE(pi_entry_meta.run_id, excluded.run_id),
           meta_json = COALESCE(excluded.meta_json, pi_entry_meta.meta_json),
           repo_commit = COALESCE(excluded.repo_commit, pi_entry_meta.repo_commit)
         WHERE (pi_entry_meta.run_id IS NULL AND excluded.run_id IS NOT NULL)
            OR (excluded.meta_json IS NOT NULL AND excluded.meta_json IS NOT pi_entry_meta.meta_json)
            OR (excluded.repo_commit IS NOT NULL AND excluded.repo_commit IS NOT pi_entry_meta.repo_commit)`,
      entryId,
      runId,
      meta ? JSON.stringify(meta) : null,
      repoCommit ?? null,
    );
  } catch {
    // Table may not exist in minimal unit harnesses
  }
}

export async function getHistory(t: Engine, opts?: {
    after?: number;
    before?: number;
    limit?: number;
    /** Adds assistant model usage and stop reason (see `readPiHistoryPage`). */
    usage?: boolean;
  }): Promise<MappedHistoryResult | null> {
  if (!t.rootReady && !hasPiRootConversation(t)) {
    return null;
  }
  const sql = t.host.ctx.storage.sql;
  if (!t.historyIndexesReady) {
    ensurePiHistoryIndexes(sql);
    t.historyIndexesReady = true;
  }
  return readPiHistoryPage(sql, opts);
}

export async function getMessageCount(t: Engine): Promise<number | null> {
  if (!t.rootReady && !hasPiRootConversation(t)) {
    return null;
  }
  try {
    const row = t.host.ctx.storage.sql
      .exec<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM pi_entries
           WHERE conversation_id = 1
             AND json_extract(record, '$.kind') IN ('pi.user', 'camelrun.user', 'pi.assistant', 'pi.tool-result')`,
      )
      .toArray()[0];
    if (row) return Number(row.cnt ?? 0);
  } catch {
    // Fallback to paginated count below if schema differs in a test harness
  }
  await t.ensureStarted();
  const conv = await t.getRootConversation();
  if (!conv) return 0;
  let count = 0;
  let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
  for (;;) {
    const page = await conv.entries({ order: "ascending" }, 256, cursor, BG);
    for (const e of page.items) {
      if (isUserContentEntry(e) || AssistantEntry.is(e) || ToolResultEntry.is(e)) count++;
    }
    if (!page.next) break;
    cursor = page.next;
  }
  return count;
}

/**
 * Decides what a fork copies, without holding the history in memory: one ascending pass over
 * `conv.entries()` pages that keeps only the current anchor, plus three indexed lookups on
 * pi_entry_meta. The copy itself streams through `exportForkPages`.
 */
export async function planFork(t: Engine, atSeq?: number, activeRunId?: string | null): Promise<ForkPlan> {
  await t.ensureRoot();
  if (atSeq !== undefined && (!Number.isInteger(atSeq) || atSeq < 0)) {
    throw new ApiError(404, "fork_point_invalid", `Fork target '${atSeq}' not found in agent history`);
  }
  if (activeRunId && atSeq === undefined) {
    throw new ApiError(409, "fork_point_running", "Cannot fork a turn that is still running");
  }
  const isContent = (e: EntryRecord) =>
    isUserContentEntry(e) || AssistantEntry.is(e) || ToolResultEntry.is(e);
  const conv = await t.getRootConversation();
  if (!conv) {
    if (atSeq !== undefined) {
      throw new ApiError(404, "fork_point_invalid", `Fork target '${atSeq}' not found in agent history`);
    }
    return { targetSeq: 0, lastEntryId: null, repoCommit: null };
  }

  // The anchor is the newest non-tool-result entry at or before the target: when the target is an
  // assistant tool call, the tool results that answer it are kept so the fork never ends on an
  // unanswered call.
  let anchorCallIds: Set<string> | null = null;
  let lastId: number | null = null;
  let targetSeq: number | null = null;
  let lastEntryId: number | null = null;
  let activeRunStartSeq: number | null = null;
  let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
  scan: for (;;) {
    const page = await conv.entries({ order: "ascending" }, 128, cursor, BG);
    for (const e of page.items) {
      const id = Number(e.id);
      lastId = id;
      if (targetSeq === null) {
        if (!ToolResultEntry.is(e)) anchorCallIds = AssistantEntry.is(e) ? assistantToolCallIds(e) : null;
        if (activeRunId && activeRunStartSeq === null && CamelRunUserEntry.is(e)) {
          const runId = (e.data as { runId?: unknown } | undefined)?.runId;
          if (runId === activeRunId) activeRunStartSeq = id;
        }
        if (atSeq !== undefined && id === atSeq) {
          if (!isContent(e)) {
            throw new ApiError(404, "fork_point_invalid", `Fork target '${atSeq}' not found in agent history`);
          }
          targetSeq = id;
          lastEntryId = id;
          if (!anchorCallIds?.size) break scan;
        }
      } else {
        // Extend over the tool results that answer the anchor's calls; stop at anything else.
        const tr = ToolResultEntry.is(e) ? e.model?.[0] : undefined;
        if (tr && tr.role === "toolResult" && anchorCallIds!.has(tr.toolCallId)) {
          targetSeq = id;
          lastEntryId = id;
        } else {
          break scan;
        }
      }
    }
    if (!page.next) break;
    cursor = page.next;
  }
  if (atSeq !== undefined && targetSeq === null) {
    throw new ApiError(404, "fork_point_invalid", `Fork target '${atSeq}' not found in agent history`);
  }
  if (targetSeq === null) {
    targetSeq = lastId ?? 0;
    lastEntryId = lastId;
  }

  if (activeRunId) {
    const metaStart = t.host.ctx.storage.sql
      .exec<{ id: number | null }>(`SELECT MIN(entry_id) AS id FROM pi_entry_meta WHERE run_id = ?1`, activeRunId)
      .toArray()[0]?.id;
    if (metaStart !== null && metaStart !== undefined) {
      activeRunStartSeq = activeRunStartSeq === null ? Number(metaStart) : Math.min(activeRunStartSeq, Number(metaStart));
    }
    if (activeRunStartSeq !== null && targetSeq >= activeRunStartSeq) {
      throw new ApiError(409, "fork_point_running", "Cannot fork a turn that is still running");
    }
  }

  const repoCommit =
    lastEntryId === null
      ? null
      : (t.host.ctx.storage.sql
          .exec<{ repo_commit: string }>(
            `SELECT repo_commit FROM pi_entry_meta
               WHERE entry_id <= ?1 AND repo_commit IS NOT NULL ORDER BY entry_id DESC LIMIT 1`,
            lastEntryId,
          )
          .toArray()[0]?.repo_commit ?? null);
  return { targetSeq, lastEntryId, repoCommit };
}

export function loadEntryMetaFor(t: Engine, entryIds: number[]): ForkEntryMeta[] {
  if (entryIds.length === 0) return [];
  try {
    return t.host.ctx.storage.sql
      .exec<{ entry_id: number; run_id: string | null; meta_json: string | null; repo_commit: string | null }>(
        `SELECT entry_id, run_id, meta_json, repo_commit FROM pi_entry_meta
           WHERE entry_id IN (SELECT value FROM json_each(?1)) ORDER BY entry_id ASC`,
        JSON.stringify(entryIds),
      )
      .toArray()
      .map((r) => ({
        entryId: Number(r.entry_id),
        runId: r.run_id,
        ...(r.meta_json ? { meta: JSON.parse(r.meta_json) as Record<string, unknown> } : {}),
        ...(r.repo_commit ? { repoCommit: r.repo_commit } : {}),
      }));
  } catch {
    // Table absent in minimal harnesses
    return [];
  }
}

/**
 * Seeds a forked conversation from one page of the source's entries. The first page creates the
 * root conversation; later pages append under `pi.commit`. The source→target entry id map lives in
 * `fork_seed_idmap` between pages (a `head` may point at an entry copied pages earlier) and is
 * dropped with the last page.
 */
export async function seedForkEntries(t: Engine, cfg: AgentConfig, entries: EntryRecord[], entryMeta?: ForkEntryMeta[], page: { first: boolean; last: boolean } = { first: true, last: true }): Promise<void> {
  await t.ensureStarted();
  const sql = t.host.ctx.storage.sql;
  sql.exec(`CREATE TABLE IF NOT EXISTS fork_seed_idmap (source_id INTEGER PRIMARY KEY, target_id INTEGER NOT NULL)`);
  const resolveHead = (sourceId: number): number | undefined => {
    const row = sql
      .exec<{ target_id: number }>(`SELECT target_id FROM fork_seed_idmap WHERE source_id = ?1`, sourceId)
      .toArray()[0];
    return row ? Number(row.target_id) : undefined;
  };
  let idMap = new Map<number, number>();
  if (page.first) {
    cfg = await t.resolveDefaultConfig(cfg);
    sql.exec(`DELETE FROM fork_seed_idmap`);
    await refreshModels(t, cfg);
    await ensureExtensionsInstalled(t, cfg);
    const initialChange = buildAgentChange(t, cfg);
    await t.harness.root({
      agent: initialChange,
      init: async (tx, convId) => {
        if (entries.length > 0) {
          idMap = await copyPiEntriesToConversation(tx, convId, entries, resolveHead);
        }
      },
    });
    t.lastAppliedAgentConfigFp = agentChangeFingerprint(t, initialChange);
    t.rootReady = true;
  } else if (entries.length > 0) {
    const pi = await t.harness.pi();
    await pi.commit(async (tx) => {
      idMap = await copyPiEntriesToConversation(tx, ROOT_CONVERSATION_ID, entries, resolveHead);
    }, BG);
  }
  t.host.ctx.storage.transactionSync(() => {
    for (const [sourceId, targetId] of idMap) {
      sql.exec(
        `INSERT OR REPLACE INTO fork_seed_idmap (source_id, target_id) VALUES (?1, ?2)`,
        sourceId,
        targetId,
      );
    }
    for (const m of entryMeta ?? []) {
      const mappedId = idMap.get(m.entryId);
      if (mappedId !== undefined) {
        recordEntryMeta(t, mappedId, m.runId, m.meta, m.repoCommit);
      }
    }
    if (page.last) sql.exec(`DROP TABLE IF EXISTS fork_seed_idmap`);
  });
}

export async function appendPassiveNote(t: Engine, text: string, meta?: Record<string, unknown>): Promise<void> {
  await t.ensureRoot();
  const conv = await t.getRootConversation();
  if (!conv) return;
  const data: JsonObject = {
    runId: null,
    ...(meta ? { meta: JSON.parse(JSON.stringify(meta)) } : {}),
  };
  const sub = await conv.submit(
    {
      type: "write",
      entry: {
        kind: CamelRunUserEntry.kind,
        model: [{ role: "user", content: text, timestamp: Date.now() }],
        data,
      },
    },
    BG,
  );
  await sub.wait(BG);
}

export async function getLatestMessageMeta(t: Engine): Promise<{ seq: number; createdAt: number } | null> {
  if (!t.rootReady && !hasPiRootConversation(t)) return null;
  await t.ensureStarted();
  const conv = await t.getRootConversation();
  if (!conv) return null;
  let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
  for (;;) {
    const page = await conv.entries({ order: "descending" }, 16, cursor, BG);
    for (const e of page.items) {
      if (isUserContentEntry(e) || AssistantEntry.is(e) || ToolResultEntry.is(e)) {
        const msg = e.model?.[0] as { timestamp?: number } | undefined;
        return { seq: Number(e.id), createdAt: msg?.timestamp || Date.now() };
      }
    }
    if (!page.next) break;
    cursor = page.next;
  }
  return null;
}
