/**
 * Feeds the `history` builtin's index (`history-core.ts`) from pi's public entry pages (`Conversation.entries()`),
 * after each run and lazily on a tool call, so existing agents are backfilled the first time they use it. It reads
 * camelRun's own `pi_entry_meta` for run ids; it never reads or changes pi's tables.
 */
import { AssistantEntry, CompactionEntry, ToolResultEntry, type Cursor, type EntryRecord, type Page } from "@earendil-works/pi-durable";
import { isSensitiveMcpTool, redactSensitiveToolResultText } from "../lib/sensitive-mcp.ts";
import {
  indexDocs,
  isHistoryToolName,
  stripCompactionHint,
  lastIndexedRun,
  scannedThrough,
  type HistoryDoc,
  type HistoryDocReader,
  type HistorySql,
} from "./history-core.ts";
import { CamelRunUserEntry, isUserContentEntry, mapPiHistoryCompaction, mapPiHistoryMessage } from "./migrate.ts";

/** `Conversation.entries` (root conversation), as the engine hands it over. */
export type EntryPager = (
  query: { minEntryId?: number; maxEntryId?: number; order: "ascending" | "descending" },
  limit: number,
  cursor: Cursor | undefined,
) => Promise<Page<EntryRecord, Cursor>>;

type MetaLookup = (entryIds: readonly number[]) => Map<number, string | null>;

/** camelRun's run id per entry, from its own `pi_entry_meta` table. */
function entryRunIds(sql: HistorySql): MetaLookup {
  return (ids) => {
    const out = new Map<number, string | null>();
    if (ids.length === 0) return out;
    const rows = sql.exec<{ entry_id: number; run_id: string | null }>(
      `SELECT entry_id, run_id FROM pi_entry_meta WHERE entry_id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(ids),
    ).toArray();
    for (const r of rows) out.set(Number(r.entry_id), r.run_id);
    return out;
  };
}

/** The searchable text of one pi entry, or null for entries that are not messages (system, markers, ...). */
export function historyDocFromEntry(entry: EntryRecord, runId: string | null, currentRun: string | null): HistoryDoc | null {
  const id = Number(entry.id);
  const at = (entry.model?.[0] as { timestamp?: number } | undefined)?.timestamp ?? 0;
  if (CompactionEntry.is(entry)) {
    const c = mapPiHistoryCompaction(entry);
    return c ? { entryId: id, runId: null, role: "compaction", createdAt: at, text: stripCompactionHint(c.summary), upTo: c.upToSeq } : null;
  }
  const m = mapPiHistoryMessage(entry, runId !== undefined ? { runId } : undefined, currentRun, { skipTokensEst: true });
  if (!m) return null;
  const c = m.content as {
    text?: string;
    toolCalls?: Array<{ name: string; argumentsJson: string; args?: Record<string, unknown> }>;
    toolName?: string;
    isError?: boolean;
  };
  let text = c.text ?? "";
  if (m.role === "assistant" && c.toolCalls?.length) {
    const calls = c.toolCalls
      .filter((t) => !isHistoryToolName(t.name))
      .map((t) => {
        const argJson = t.argumentsJson;
        return `[tool call ${t.name}] ${argJson.length > 2000 ? `${argJson.slice(0, 2000)}…` : argJson}`;
      });
    text = [text, ...calls].filter(Boolean).join("\n");
  }
  if (m.role === "tool" && isHistoryToolName(c.toolName)) text = "";
  else if (m.role === "tool") {
    const safeText = isSensitiveMcpTool(c.toolName)
      ? redactSensitiveToolResultText(text, Boolean(c.isError))
      : text;
    text = `[${c.toolName ?? "tool"} result${c.isError ? ", error" : ""}] ${safeText}`;
  }
  if (m.role !== "user" && m.role !== "assistant" && m.role !== "tool") return null;
  return { entryId: id, runId: m.runId ?? null, role: m.role, createdAt: m.createdAt || at, text };
}

/** Maps a page of entries in order, carrying the current run forward from user entries. */
export function docsFromEntries(entries: readonly EntryRecord[], runIds: Map<number, string | null>, startRun: string | null) {
  let run = startRun;
  const docs: HistoryDoc[] = [];
  for (const e of entries) {
    const id = Number(e.id);
    if (isUserContentEntry(e)) {
      const native = CamelRunUserEntry.is(e) ? (e.data as { runId?: string | null } | undefined)?.runId : undefined;
      run = native !== undefined ? native : (runIds.get(id) ?? null);
    }
    const doc = historyDocFromEntry(e, runIds.has(id) ? runIds.get(id)! : null, run);
    if (doc) docs.push(doc);
  }
  return { docs, run };
}

export interface CatchUpResult {
  indexed: number;
  scannedThrough: number;
  newest: number;
  done: boolean;
}

/**
 * Indexes entries after the high-water mark, a page at a time, each page in its own transaction, until the
 * conversation's newest entry or `budgetMs`. A page is retried whole after a crash (rows are keyed by entry id).
 */
export async function catchUpHistoryIndex(opts: {
  sql: HistorySql;
  transaction: <T>(fn: () => T) => T;
  entries: EntryPager;
  budgetMs?: number;
  pageSize?: number;
  now?: () => number;
}): Promise<CatchUpResult> {
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.budgetMs ?? 10_000);
  const lookup = entryRunIds(opts.sql);
  const newestPage = await opts.entries({ order: "descending" }, 1, undefined);
  const newest = newestPage.items[0] ? Number(newestPage.items[0].id) : 0;
  let through = scannedThrough(opts.sql);
  let run = lastIndexedRun(opts.sql);
  let indexed = 0;
  let cursor: Cursor | undefined;
  while (through < newest && now() < deadline) {
    const page = await opts.entries({ minEntryId: through + 1, order: "ascending" }, opts.pageSize ?? 128, cursor);
    if (page.items.length === 0) break;
    const ids = page.items.map((e) => Number(e.id));
    const mapped = docsFromEntries(page.items, lookup(ids), run);
    const last = ids.at(-1)!;
    indexed += opts.transaction(() => indexDocs(opts.sql, mapped.docs, last)).indexed;
    run = mapped.run;
    through = last;
    if (!page.next) break;
    cursor = page.next;
  }
  return { indexed, scannedThrough: through, newest, done: through >= newest };
}

/** Reads entries back as docs (verbatim text) for the tools. */
export function historyDocReader(sql: HistorySql, entries: EntryPager): HistoryDocReader {
  const lookup = entryRunIds(sql);
  return async ({ minEntryId, maxEntryId, limit }) => {
    const out: HistoryDoc[] = [];
    let cursor: Cursor | undefined;
    let priorResolved = false;
    let run: string | null = null;
    while (out.length < limit) {
      const page = await entries(
        { minEntryId, ...(maxEntryId !== undefined ? { maxEntryId } : {}), order: "ascending" },
        maxEntryId === minEntryId ? 1 : Math.min(128, Math.max(limit * 2, 8)),
        cursor,
      );
      const runIds = lookup(page.items.map((e) => Number(e.id)));
      if (!priorResolved && page.items.length > 0) {
        // Only query the prior indexed run if an entry before the first user content entry inherits currentRun.
        for (const e of page.items) {
          if (isUserContentEntry(e)) {
            priorResolved = true;
            break;
          }
          if ((AssistantEntry.is(e) || ToolResultEntry.is(e)) && runIds.get(Number(e.id)) == null) {
            const prior = sql.exec<{ run_id: string | null }>(
              `SELECT run_id FROM camelrun_history_turns WHERE entry_id < ? AND role != 'compaction' ORDER BY entry_id DESC LIMIT 1`,
              minEntryId,
            ).toArray()[0];
            run = prior?.run_id ?? null;
            priorResolved = true;
            break;
          }
        }
      }
      const mapped = docsFromEntries(page.items, runIds, run);
      run = mapped.run;
      out.push(...mapped.docs);
      if (!page.next || page.items.length === 0) break;
      cursor = page.next;
    }
    return out.slice(0, limit);
  };
}
