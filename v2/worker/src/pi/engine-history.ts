import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, ToolResultEntry, type Conversation, type EntryRecord } from "@earendil-works/pi-durable";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { DoSqlite } from "../effect/do-sqlite.ts";
import { ConflictError, NotFoundError, runApiEffect, type DomainError } from "../effect/errors.ts";
import { ensurePiHistoryIndexes, readPiHistoryPage } from "./history.ts";
import { CamelRunUserEntry, isUserContentEntry, type MappedHistoryResult } from "./migrate.ts";

/** A fork copies at most this many entries, and this many serialized bytes, per RPC to the forked DO. */
const FORK_PAGE_ENTRIES = 128;
const FORK_PAGE_BYTES = 4 * 1024 * 1024;

export interface ForkEntryMeta {
  entryId: number;
  runId: string | null;
  meta?: Record<string, unknown>;
  repoCommit?: string | null;
}

export interface ForkPlan {
  /** The last entry id the fork includes (after tool-result extension); 0 for an empty history. */
  targetSeq: number;
  lastEntryId: number | null;
  /** Newest repo commit recorded on an included entry. */
  repoCommit: string | null;
}

export interface ForkPage {
  entries: EntryRecord[];
  entryMeta: ForkEntryMeta[];
}

function assistantToolCallIds(entry: EntryRecord): Set<string> | null {
  const msg = entry.model?.[0];
  if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return null;
  const ids = new Set<string>();
  for (const block of msg.content) {
    if (block.type === "toolCall" && typeof block.id === "string" && block.id) ids.add(block.id);
  }
  return ids.size > 0 ? ids : null;
}

interface PiHistoryDependencies {
  getSql(): SqlStorage;
  isRootReady(): boolean;
  ensureRoot(): Effect.Effect<{ created: boolean }, DomainError>;
  ensureStarted(): Effect.Effect<void, DomainError>;
  getRootConversation(): Promise<Conversation | undefined>;
}

function historyService(db: typeof DoSqlite.Service, deps: PiHistoryDependencies) {
  let historyIndexesReady = false;

  function hasPiRootConversation(): boolean {
    const sql = deps.getSql();
    const hasTable = sql
      .exec<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_conversations' LIMIT 1`,
      )
      .toArray();
    if (hasTable.length === 0) return false;
    const rows = sql
      .exec<{ id: number }>(`SELECT id FROM pi_conversations WHERE id = 1 LIMIT 1`)
      .toArray();
    return rows.length > 0;
  }

  function recordEntryMeta(
    entryId: number,
    runId: string | null,
    meta?: Record<string, unknown>,
    repoCommit?: string | null,
  ): void {
    try {
      deps.getSql().exec(
        `INSERT INTO pi_entry_meta (entry_id, run_id, meta_json, repo_commit)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(entry_id) DO UPDATE SET
           run_id = COALESCE(pi_entry_meta.run_id, excluded.run_id),
           meta_json = COALESCE(excluded.meta_json, pi_entry_meta.meta_json),
           repo_commit = COALESCE(excluded.repo_commit, pi_entry_meta.repo_commit)`,
        entryId,
        runId,
        meta ? JSON.stringify(meta) : null,
        repoCommit ?? null,
      );
    } catch {
      // Table may not exist in minimal unit harnesses
    }
  }

  const getHistory = Effect.fn("PiHistory.getHistory")(function*(opts?: {
    after?: number;
    before?: number;
    limit?: number;
    /** Adds assistant model usage and stop reason (see `readPiHistoryPage`). */
    usage?: boolean;
  }): Effect.fn.Return<MappedHistoryResult | null> {
    if (!deps.isRootReady() && !hasPiRootConversation()) {
      return null;
    }
    const sql = deps.getSql();
    if (!historyIndexesReady) {
      ensurePiHistoryIndexes(sql);
      historyIndexesReady = true;
    }
    return readPiHistoryPage(sql, opts);
  });

  const getMessageCount = Effect.fn("PiHistory.getMessageCount")(function*(): Effect.fn.Return<number | null, DomainError> {
    if (!deps.isRootReady() && !hasPiRootConversation()) {
      return null;
    }
    try {
      const row = deps.getSql()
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
    yield* deps.ensureStarted();
    const conv = yield* Effect.promise(deps.getRootConversation);
    if (!conv) return 0;
    let count = 0;
    let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
    for (;;) {
      const page = yield* Effect.promise(() => conv.entries({ order: "ascending" }, 256, cursor, BG));
      for (const e of page.items) {
        if (isUserContentEntry(e) || AssistantEntry.is(e) || ToolResultEntry.is(e)) count++;
      }
      if (!page.next) break;
      cursor = page.next;
    }
    return count;
  });

  /**
   * Decides what a fork copies, without holding the history in memory: one ascending pass over
   * `conv.entries()` pages that keeps only the current anchor, plus three indexed lookups on
   * pi_entry_meta. The copy itself streams through `exportForkPages`.
   */
  const planFork = Effect.fn("PiHistory.planFork")(function*(atSeq?: number, activeRunId?: string | null): Effect.fn.Return<ForkPlan, DomainError> {
    yield* deps.ensureRoot();
    if (atSeq !== undefined && (!Number.isInteger(atSeq) || atSeq < 0)) {
      return yield* new NotFoundError({ code: "fork_point_invalid", message: `Fork target '${atSeq}' not found in agent history` });
    }
    if (activeRunId && atSeq === undefined) {
      return yield* new ConflictError({ code: "fork_point_running", message: "Cannot fork a turn that is still running" });
    }
    const isContent = (e: EntryRecord) =>
      isUserContentEntry(e) || AssistantEntry.is(e) || ToolResultEntry.is(e);
    const conv = yield* Effect.promise(deps.getRootConversation);
    if (!conv) {
      if (atSeq !== undefined) {
        return yield* new NotFoundError({ code: "fork_point_invalid", message: `Fork target '${atSeq}' not found in agent history` });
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
      const page = yield* Effect.promise(() => conv.entries({ order: "ascending" }, 128, cursor, BG));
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
              return yield* new NotFoundError({ code: "fork_point_invalid", message: `Fork target '${atSeq}' not found in agent history` });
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
      return yield* new NotFoundError({ code: "fork_point_invalid", message: `Fork target '${atSeq}' not found in agent history` });
    }
    if (targetSeq === null) {
      targetSeq = lastId ?? 0;
      lastEntryId = lastId;
    }

    const sql = deps.getSql();
    if (activeRunId) {
      const metaStart = sql
        .exec<{ id: number | null }>(`SELECT MIN(entry_id) AS id FROM pi_entry_meta WHERE run_id = ?1`, activeRunId)
        .toArray()[0]?.id;
      if (metaStart !== null && metaStart !== undefined) {
        activeRunStartSeq = activeRunStartSeq === null ? Number(metaStart) : Math.min(activeRunStartSeq, Number(metaStart));
      }
      if (activeRunStartSeq !== null && targetSeq >= activeRunStartSeq) {
        return yield* new ConflictError({ code: "fork_point_running", message: "Cannot fork a turn that is still running" });
      }
    }

    const repoCommit =
      lastEntryId === null
        ? null
        : (sql
            .exec<{ repo_commit: string }>(
              `SELECT repo_commit FROM pi_entry_meta
               WHERE entry_id <= ?1 AND repo_commit IS NOT NULL ORDER BY entry_id DESC LIMIT 1`,
              lastEntryId,
            )
            .toArray()[0]?.repo_commit ?? null);
    return { targetSeq, lastEntryId, repoCommit };
  });

  /**
   * The entries a fork copies, oldest first, in pages bounded by count and by serialized bytes so
   * one page is one RPC well under the 32 MiB payload ceiling, with the pi_entry_meta rows of
   * exactly those entries. Nothing beyond one page is held at a time.
   */
  async function* exportForkEntries(plan: ForkPlan): AsyncGenerator<EntryRecord[]> {
    if (plan.lastEntryId === null) return;
    await runApiEffect(deps.ensureStarted());
    const conv = await deps.getRootConversation();
    if (!conv) return;
    let batch: EntryRecord[] = [];
    let batchBytes = 0;
    let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
    const flush = (): EntryRecord[] => {
      const page = batch;
      batch = [];
      batchBytes = 0;
      return page;
    };
    for (;;) {
      const page = await conv.entries({ order: "ascending" }, FORK_PAGE_ENTRIES, cursor, BG);
      let done = false;
      for (const e of page.items) {
        if (Number(e.id) > plan.lastEntryId) {
          done = true;
          break;
        }
        const bytes = JSON.stringify(e).length;
        if (batch.length > 0 && (batch.length >= FORK_PAGE_ENTRIES || batchBytes + bytes > FORK_PAGE_BYTES)) {
          yield flush();
        }
        batch.push(e);
        batchBytes += bytes;
      }
      if (done || !page.next) break;
      cursor = page.next;
    }
    if (batch.length > 0) yield flush();
  }

  const loadEntryMetaFor = Effect.fn("PiHistory.loadEntryMetaFor")(function*(entryIds: number[]): Effect.fn.Return<ForkEntryMeta[]> {
    if (entryIds.length === 0) return [];
    try {
      const result = yield* Effect.result(db.exec(
        `SELECT entry_id, run_id, meta_json, repo_commit FROM pi_entry_meta
         WHERE entry_id IN (SELECT value FROM json_each(?1)) ORDER BY entry_id ASC`,
        JSON.stringify(entryIds),
      ));
      if (result._tag === "Failure") return [];
      return result.success.map((r) => ({
        entryId: Number(r.entry_id),
        runId: r.run_id as string | null,
        ...(r.meta_json ? { meta: JSON.parse(r.meta_json as string) as Record<string, unknown> } : {}),
        ...(r.repo_commit ? { repoCommit: r.repo_commit as string } : {}),
      }));
    } catch {
      // Table absent in minimal harnesses
      return [];
    }
  });

  const getLatestMessageMeta = Effect.fn("PiHistory.getLatestMessageMeta")(function*(): Effect.fn.Return<{ seq: number; createdAt: number } | null, DomainError> {
    if (!deps.isRootReady() && !hasPiRootConversation()) return null;
    yield* deps.ensureStarted();
    const conv = yield* Effect.promise(deps.getRootConversation);
    if (!conv) return null;
    let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
    for (;;) {
      const page = yield* Effect.promise(() => conv.entries({ order: "descending" }, 16, cursor, BG));
      for (const e of page.items) {
        if (isUserContentEntry(e) || AssistantEntry.is(e) || ToolResultEntry.is(e)) {
          const msg = e.model?.[0] as { timestamp?: number } | undefined;
          return { seq: Number(e.id), createdAt: msg?.timestamp || (yield* Clock.currentTimeMillis) };
        }
      }
      if (!page.next) break;
      cursor = page.next;
    }
    return null;
  });

  function exportForkPages(plan: ForkPlan): Stream.Stream<ForkPage, unknown> {
    return Stream.suspend(() => Stream.fromAsyncIterable(exportForkEntries(plan), (error) => error)).pipe(
      Stream.mapEffect(Effect.fn("PiHistory.exportForkPage")(function*(entries: EntryRecord[]) {
        const entryMeta = yield* loadEntryMetaFor(entries.map((entry) => Number(entry.id)));
        return { entries, entryMeta };
      })),
    );
  }

  return {
    hasPiRootConversation,
    recordEntryMeta,
    getHistory,
    getMessageCount,
    planFork,
    exportForkPages,
    getLatestMessageMeta,
  };
}

export class PiHistory extends Context.Service<PiHistory, ReturnType<typeof historyService>>()("camelrun/PiHistory") {
  static layer(deps: PiHistoryDependencies): Layer.Layer<PiHistory, never, DoSqlite> {
    return Layer.effect(PiHistory, Effect.map(DoSqlite, (db) => historyService(db, deps)));
  }
}
