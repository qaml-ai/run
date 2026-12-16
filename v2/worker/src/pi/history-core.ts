/**
 * The `history` builtin's search index and tools, without runtime imports: the AgentDO uses it with its SQLite
 * storage (`history-index.ts` feeds it pi's entries), and `scripts/memory-eval.mjs` runs the same code over
 * `node:sqlite` to evaluate it.
 *
 * Every turn stays verbatim in pi's transcript. This index is camelRun's own: a contentless FTS5 table (the index
 * only, about half the size of the text) and a metadata row per indexed message. It never touches pi's tables: it is
 * filled from pi's public entry pages, and the verbatim text is read back from them. No SQL reaches the model: the
 * tools take words and filters, and the query is built here.
 */

/** The SQLite surface this needs: `SqlStorage.exec` in a Durable Object, an adapter over `node:sqlite` elsewhere. */
export interface HistorySql {
  exec<T extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): T[]; readonly rowsWritten?: number };
}

export type HistoryRole = "user" | "assistant" | "tool" | "compaction";

/** One message as the index sees it: its pi entry id (the history `seq`), run, role, time and searchable text. */
export interface HistoryDoc {
  entryId: number;
  runId: string | null;
  role: HistoryRole;
  createdAt: number;
  text: string;
  /** A compaction's head: the first entry kept verbatim (its summary replaced the messages before it). */
  upTo?: number;
}

/** At most this much of one message is indexed (the rest is still read back verbatim by `history_read`). */
export const MAX_INDEXED_CHARS = 32_000;

export function ensureHistoryTables(sql: HistorySql): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS camelrun_history_turns (
    entry_id INTEGER PRIMARY KEY,
    run_id TEXT,
    role TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    chars INTEGER NOT NULL,
    up_to INTEGER
  )`);
  sql.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS camelrun_history_fts USING fts5(body, content='', tokenize='porter unicode61')`);
  sql.exec(`CREATE TABLE IF NOT EXISTS camelrun_history_state (
    k TEXT PRIMARY KEY, v INTEGER NOT NULL, messages INTEGER NOT NULL DEFAULT 0, writes INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID`);
  const columns = sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('camelrun_history_state')").toArray();
  for (const name of ["messages", "writes"]) {
    if (!columns.some(c => c.name === name)) sql.exec(`ALTER TABLE camelrun_history_state ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`);
  }
}

/** The newest pi entry id the indexer has read (indexed or skipped); 0 before the first pass. */
export function scannedThrough(sql: HistorySql): number {
  const row = sql.exec<{ v: number }>(`SELECT v FROM camelrun_history_state WHERE k = 'scanned_through'`).toArray()[0];
  return row ? Number(row.v) : 0;
}

/** The run of the newest indexed message: a page that starts mid-run inherits it. */
export function lastIndexedRun(sql: HistorySql): string | null {
  const row = sql.exec<{ run_id: string | null }>(
    `SELECT run_id FROM camelrun_history_turns WHERE role IN ('user', 'assistant', 'tool') ORDER BY entry_id DESC LIMIT 1`,
  ).toArray()[0];
  return row?.run_id ?? null;
}

/**
 * Writes `docs` and moves the high-water mark to `through`. The caller runs it in one transaction, so a page is
 * indexed whole or not at all. Two rows written per message (its metadata row and its FTS row), plus the state rows
 * of the page. The rows written are counted from the statements (Durable Object billing counts the same) and kept in
 * `camelrun_history_state` (`rows_written`, `messages`), shown on `GET /v2/agents/:id` as `historyIndex`.
 */
export function indexDocs(sql: HistorySql, docs: readonly HistoryDoc[], through: number): { indexed: number; rowsWritten: number } {
  let n = 0;
  let rows = 0;
  const run = (query: string, ...bindings: unknown[]) => {
    const cursor = sql.exec(query, ...bindings);
    const out = cursor.toArray();
    rows += cursor.rowsWritten ?? 0;
    return out;
  };
  for (const doc of docs) {
    const text = doc.text.length > MAX_INDEXED_CHARS ? doc.text.slice(0, MAX_INDEXED_CHARS) : doc.text;
    if (!text.trim()) continue;
    const inserted = run(
      `INSERT INTO camelrun_history_turns (entry_id, run_id, role, created_at, chars, up_to) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (entry_id) DO NOTHING RETURNING entry_id`,
      doc.entryId, doc.runId, doc.role, Math.round(doc.createdAt || 0), doc.text.length, doc.upTo ?? null,
    );
    if (inserted.length === 0) continue;
    run(`INSERT INTO camelrun_history_fts (rowid, body) VALUES (?, ?)`, doc.entryId, text);
    n++;
  }
  // V2-L73. Advance all three counters in one row in the page transaction.
  // Keep the original high-water key so older readers can resume after rollback.
  sql.exec(
    `INSERT INTO camelrun_history_state (k, v, messages, writes) VALUES ('scanned_through', ?, ?, ?)
     ON CONFLICT (k) DO UPDATE SET v = MAX(v, excluded.v), messages = messages + excluded.messages,
       writes = writes + excluded.writes`,
    through, n, rows + 1,
  ).toArray();
  return { indexed: n, rowsWritten: rows + 1 };
}

/** What the index holds and what writing it cost, for `GET /v2/agents/:id`. */
export function historyIndexStats(sql: HistorySql): { messages: number; scannedThrough: number; rowsWritten: number } {
  // Legacy counters contain the pages indexed by earlier releases, including during rollback.
  const rows = sql.exec<{ k: string; v: number; messages: number; writes: number }>(`SELECT * FROM camelrun_history_state`).toArray();
  const get = (k: string) => Number(rows.find((r) => r.k === k)?.v ?? 0);
  const page = rows.find(r => r.k === "scanned_through");
  return {
    messages: get("messages") + (page?.messages ?? 0),
    scannedThrough: get("scanned_through"),
    rowsWritten: get("rows_written") + (page?.writes ?? 0),
  };
}

// ---- Tools ----

/** The system prompt line of the `history` builtin (constant text: prompt-cache stable). */
export const HISTORY_PROMPT_LINE =
  "Conversation history: every earlier turn of your conversations is kept verbatim, also those compacted out of your context. When the user refers to something earlier, or a fact, name, number or date you do not see in context, look it up with history_search and history_read before answering; history_list shows what the history spans.";

export const HISTORY_TOOL_NAMES = ["history_search", "history_read", "history_list"] as const;

/** Tool descriptions and parameters as plain data: the extension builds pi schemas from them, the eval JSON Schema. */
export const HISTORY_TOOLS = {
  history_search: {
    description:
      "Full-text search over this agent's complete conversation history, including turns removed from context by " +
      "compaction. Every turn is kept verbatim. Returns JSON with a hits array (empty if none), best first, with a snippet, " +
      "their position, run id, role and date. Use history_read on a position to see the turns around it. Matching " +
      "is by words (stemmed: 'moved' finds 'moving'); put a phrase in double quotes.",
    parameters: {
      query: { type: "string", description: "Words or \"quoted phrases\" to look for. Any of them may match; more matches rank higher." },
      limit: { type: "number", optional: true, description: "Results to return (default 10, at most 30)." },
      role: { type: "string", optional: true, description: "Only messages with this role: user, assistant, tool or compaction." },
      run_id: { type: "string", optional: true, description: "Only messages of this run." },
      after: { type: "string", optional: true, description: "Only messages at or after this date (ISO 8601, e.g. 2026-11-30 or 2026-11-30T14:00Z)." },
      before: { type: "string", optional: true, description: "Only messages before this date (ISO 8601)." },
    },
  },
  history_read: {
    description:
      "Read turns of this agent's conversation history verbatim, in order. Give a position (from history_search " +
      "or history_list) to read the turns around it, or a run id to read that run from its start.",
    parameters: {
      position: { type: "number", optional: true, description: "A message position: reading starts a few turns before it (see `before`)." },
      run_id: { type: "string", optional: true, description: "Read this run from its first message." },
      before: { type: "number", optional: true, description: "With `position`: how many messages before it to include (default 3, at most 50)." },
      limit: { type: "number", optional: true, description: "Messages to return (default 12, at most 50)." },
      max_chars_per_message: { type: "number", optional: true, description: "Longer messages are cut to this many characters, and say so (default 4000, at most 50000)." },
    },
  },
  history_list: {
    description:
      "List this agent's runs (conversation turns started by a message) and compactions, newest first, with their " +
      "positions, dates and message counts. Use it to see what the history spans before searching or reading.",
    parameters: {
      limit: { type: "number", optional: true, description: "Runs to list (default 30, at most 200)." },
      before_position: { type: "number", optional: true, description: "Only runs that start before this position (for paging back)." },
    },
  },
} as const;

/** Reads pi entries as history docs, ascending, `minEntryId` to `maxEntryId` inclusive. */
export type HistoryDocReader = (opts: { minEntryId: number; maxEntryId?: number; limit: number }) => Promise<HistoryDoc[]>;

/** The index's coverage, said in every tool result while it is incomplete (never a silent partial answer). */
export interface HistoryCoverage {
  scannedThrough: number;
  /** The newest entry id of the conversation; `scannedThrough < newest` means the index is still catching up. */
  newest: number;
  /** The run making the call: search leaves it out (it is in the model's context already). */
  currentRunId?: string | null;
}

export class HistoryToolError extends Error {}

function clampInt(raw: unknown, def: number, min: number, max: number, name: string): number {
  if (raw === undefined || raw === null) return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new HistoryToolError(`\`${name}\` must be a number`);
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function parseDate(raw: unknown, name: string): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const ms = Date.parse(String(raw));
  if (!Number.isFinite(ms)) throw new HistoryToolError(`\`${name}\` must be an ISO 8601 date, got ${JSON.stringify(raw)}`);
  return ms;
}

const WORD = /[\p{L}\p{N}_]+/gu;

/** Query words and phrases: each one quoted for FTS5 (no operators, no columns, no syntax from the model). */
export function searchTerms(query: string): string[] {
  const terms: string[] = [];
  const phrases = query.matchAll(/"([^"]*)"/g);
  for (const [, phrase] of phrases) {
    const words = phrase!.match(WORD);
    if (words?.length) terms.push(words.join(" "));
  }
  const rest = query.replace(/"[^"]*"/g, " ").match(WORD) ?? [];
  for (const w of rest) terms.push(w);
  const seen = new Set<string>();
  return terms.map((t) => t.toLowerCase()).filter((t) => (seen.has(t) ? false : (seen.add(t), true))).slice(0, 32);
}

function ftsQuery(terms: readonly string[]): string {
  return terms.map((t) => `"${t}"`).join(" OR ");
}

export function isoDate(ms: number): string {
  return ms > 0 ? new Date(ms).toISOString().replace(/:\d\d\.\d{3}Z$/, "Z") : "unknown date";
}

/** A window of `text` around the first place a query word starts (prefix match, so it finds stemmed forms). */
export function snippet(text: string, terms: readonly string[], width = 280): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const stem = term.split(" ")[0]!.slice(0, Math.max(3, term.length - 3));
    const re = new RegExp(`(^|[^\\p{L}\\p{N}_])${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "u");
    const m = re.exec(lower);
    if (m && (at < 0 || m.index < at)) at = m.index + m[1]!.length;
  }
  if (at < 0) at = 0;
  const start = Math.max(0, at - Math.floor(width / 3));
  const end = Math.min(flat.length, start + width);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

function coverageNote(c: HistoryCoverage): string {
  return c.scannedThrough >= c.newest
    ? ""
    : `Note: the history index is still being built (indexed through position ${c.scannedThrough} of ${c.newest}); ` +
        `results may miss later messages. history_read always reads the full history.\n\n`;
}

interface TurnRow extends Record<string, unknown> {
  entry_id: number;
  run_id: string | null;
  role: HistoryRole;
  created_at: number;
  chars: number;
  up_to: number | null;
}

export interface HistorySearchHit {
  position: number;
  runId: string | null;
  role: HistoryRole;
  createdAt: number;
  score: number;
  snippet: string;
}

export async function historySearchStructured(
  sql: HistorySql,
  args: Record<string, unknown>,
  read: HistoryDocReader,
  coverage: HistoryCoverage,
): Promise<{ hits: HistorySearchHit[]; coverage: HistoryCoverage }> {
  const query = typeof args.query === "string" ? args.query : "";
  const terms = searchTerms(query);
  if (terms.length === 0) throw new HistoryToolError("`query` has no searchable words");
  const limit = clampInt(args.limit, 10, 1, 30, "limit");
  const where: string[] = [];
  const bind: unknown[] = [ftsQuery(terms)];
  if (args.role !== undefined && args.role !== null) {
    if (!["user", "assistant", "tool", "compaction"].includes(String(args.role))) {
      throw new HistoryToolError("`role` must be user, assistant, tool or compaction");
    }
    where.push("t.role = ?");
    bind.push(String(args.role));
  }
  if (typeof args.run_id === "string" && args.run_id) {
    where.push("t.run_id = ?");
    bind.push(args.run_id);
  }
  if (coverage.currentRunId) {
    where.push("(t.run_id IS NULL OR t.run_id != ?)");
    bind.push(coverage.currentRunId);
  }
  const after = parseDate(args.after, "after");
  const before = parseDate(args.before, "before");
  if (after !== undefined) { where.push("t.created_at >= ?"); bind.push(after); }
  if (before !== undefined) { where.push("t.created_at < ?"); bind.push(before); }
  bind.push(limit);
  const rows = sql.exec<TurnRow & { score: number }>(
    `SELECT t.entry_id, t.run_id, t.role, t.created_at, t.chars, t.up_to, bm25(camelrun_history_fts) AS score
     FROM camelrun_history_fts JOIN camelrun_history_turns AS t ON t.entry_id = camelrun_history_fts.rowid
     WHERE camelrun_history_fts MATCH ? ${where.length ? `AND ${where.join(" AND ")}` : ""}
     ORDER BY score LIMIT ?`,
    ...bind,
  ).toArray();
  const hits: HistorySearchHit[] = [];
  for (const row of rows) {
    const pos = Number(row.entry_id);
    const [doc] = await read({ minEntryId: pos, maxEntryId: pos, limit: 1 });
    const text = doc && doc.entryId === pos ? doc.text : undefined;
    hits.push({
      position: pos,
      runId: row.run_id ?? null,
      role: row.role,
      createdAt: Number(row.created_at),
      score: Number(row.score),
      snippet: text === undefined ? "(message text unavailable)" : snippet(text, terms),
    });
  }
  return { hits, coverage };
}

export async function historySearch(
  sql: HistorySql,
  args: Record<string, unknown>,
  read: HistoryDocReader,
  coverage: HistoryCoverage,
): Promise<string> {
  const { hits } = await historySearchStructured(sql, args, read, coverage);
  return formatHistorySearch(args.query, hits, coverage);
}

export function formatHistorySearch(
  query: unknown,
  hits: HistorySearchHit[],
  coverage?: HistoryCoverage,
  stores?: { storeIds: string[]; searchedAgents: number; skippedAgents: number },
): string {
  return JSON.stringify({
    query,
    hits,
    coverage: coverage && { scannedThrough: coverage.scannedThrough, newest: coverage.newest },
    ...stores,
  });
}

export async function historyRead(
  sql: HistorySql,
  args: Record<string, unknown>,
  read: HistoryDocReader,
  coverage: HistoryCoverage,
): Promise<string> {
  const limit = clampInt(args.limit, 12, 1, 50, "limit");
  const maxChars = clampInt(args.max_chars_per_message, 4000, 200, 50_000, "max_chars_per_message");
  let docs: HistoryDoc[];
  if (args.position !== undefined && args.position !== null) {
    const position = clampInt(args.position, 0, 0, Number.MAX_SAFE_INTEGER, "position");
    const before = clampInt(args.before, 3, 0, 50, "before");
    // The `before` messages preceding the position, counted on the index (positions are sparse entry ids).
    const prior = sql.exec<{ entry_id: number }>(
      `SELECT entry_id FROM camelrun_history_turns WHERE entry_id < ? AND role != 'compaction' ORDER BY entry_id DESC LIMIT ?`,
      position, before,
    ).toArray();
    const from = before > 0 && prior.length ? Number(prior.at(-1)!.entry_id) : position;
    docs = await read({ minEntryId: from, limit });
  } else if (typeof args.run_id === "string" && args.run_id) {
    const first = sql.exec<{ entry_id: number }>(
      `SELECT MIN(entry_id) AS entry_id FROM camelrun_history_turns WHERE run_id = ?`, args.run_id,
    ).toArray()[0];
    if (!first || first.entry_id === null) {
      return `${coverageNote(coverage)}No indexed messages belong to run ${JSON.stringify(args.run_id)}.`;
    }
    docs = (await read({ minEntryId: Number(first.entry_id), limit })).filter((d) => d.role === "compaction" || d.runId === args.run_id);
  } else {
    throw new HistoryToolError("Give `position` or `run_id`");
  }
  if (docs.length === 0) return "No messages at that position.";
  const out = docs.map((d) => {
    const cut = d.text.length > maxChars
      ? `${d.text.slice(0, maxChars)}\n[… ${d.text.length - maxChars} more characters: history_read with max_chars_per_message up to 50000 shows more]`
      : d.text;
    return `--- position ${d.entryId} · ${d.role} · ${isoDate(d.createdAt)} · run ${d.runId ?? "none"}\n${cut}`;
  });
  const last = docs.at(-1)!.entryId;
  return `${out.join("\n")}\n--- end (next position after ${last}; read on with position ${last + 1} and before 0)`;
}

export function historyList(sql: HistorySql, args: Record<string, unknown>, coverage: HistoryCoverage): string {
  const limit = clampInt(args.limit, 30, 1, 200, "limit");
  const beforePos = args.before_position === undefined || args.before_position === null
    ? Number.MAX_SAFE_INTEGER
    : clampInt(args.before_position, 0, 0, Number.MAX_SAFE_INTEGER, "before_position");
  const totals = sql.exec<{ n: number; first: number | null; last: number | null; oldest: number | null; newest: number | null }>(
    `SELECT COUNT(*) AS n, MIN(entry_id) AS first, MAX(entry_id) AS last, MIN(created_at) AS oldest, MAX(created_at) AS newest
     FROM camelrun_history_turns WHERE role != 'compaction'`,
  ).toArray()[0]!;
  const runs = sql.exec<{ run_id: string | null; first: number; last: number; started: number; ended: number; n: number; users: number }>(
    `SELECT run_id, MIN(entry_id) AS first, MAX(entry_id) AS last, MIN(created_at) AS started, MAX(created_at) AS ended,
       COUNT(*) AS n, SUM(role = 'user') AS users
     FROM camelrun_history_turns WHERE role != 'compaction'
     GROUP BY COALESCE(run_id, '') HAVING MIN(entry_id) < ? ORDER BY first DESC LIMIT ?`,
    beforePos, limit,
  ).toArray();
  const compactions = sql.exec<TurnRow>(
    `SELECT entry_id, created_at, up_to FROM camelrun_history_turns WHERE role = 'compaction' ORDER BY entry_id ASC`,
  ).toArray();
  const lines: string[] = [coverageNote(coverage).trim()].filter(Boolean);
  lines.push(
    Number(totals.n) === 0
      ? "No messages are indexed yet."
      : `${totals.n} messages, positions ${totals.first}–${totals.last}, ${isoDate(Number(totals.oldest))} to ${isoDate(Number(totals.newest))}.`,
  );
  if (compactions.length) {
    let prev = 0;
    lines.push(`Compactions (${compactions.length}; older turns stay searchable and readable):`);
    for (const c of compactions) {
      const upTo = Number(c.up_to ?? c.entry_id);
      // pi's compaction head is the first entry kept verbatim: the summary replaced the messages before it.
      const n = Number(sql.exec<{ n: number }>(
        `SELECT COUNT(*) AS n FROM camelrun_history_turns WHERE entry_id >= ? AND entry_id < ? AND role != 'compaction'`, prev, upTo,
      ).toArray()[0]!.n);
      lines.push(`- position ${c.entry_id} · ${isoDate(Number(c.created_at))} · summarized ${n} message${n === 1 ? "" : "s"} before position ${upTo}`);
      prev = upTo;
    }
  }
  lines.push(`Runs, newest first (${runs.length} shown):`);
  for (const r of runs) {
    lines.push(
      `- run ${r.run_id ?? "none"} · positions ${r.first}–${r.last} · ${r.n} message${Number(r.n) === 1 ? "" : "s"} (${r.users} from the user) · ` +
        `${isoDate(Number(r.started))}${Number(r.ended) - Number(r.started) > 60_000 ? ` to ${isoDate(Number(r.ended))}` : ""}`,
    );
  }
  if (runs.length === limit) lines.push(`(more: history_list with before_position ${runs.at(-1)!.first})`);
  return lines.join("\n");
}

// ---- Compaction summary hint ----

/**
 * Appended to a compaction summary when the agent has the history tools: the summary is lossy, the turns it replaced
 * are not. The hint names the span and a few of the user's openings, so the model knows what to search for.
 */
/** A summary's text without the hint (the hint repeats what is indexed already). */
export function stripCompactionHint(summary: string): string {
  return summary.replace(/\n*<history>\n[\s\S]*<\/history>\s*$/, "");
}

/** The history tools' own calls and results are not indexed: they would only echo queries and earlier results. */
export function isHistoryToolName(name: string | undefined): boolean {
  return typeof name === "string" && (HISTORY_TOOL_NAMES as readonly string[]).includes(name);
}

export function compactionHistoryHint(dropped: readonly HistoryDoc[]): string {
  const msgs = dropped.filter((d) => d.role !== "compaction");
  if (msgs.length === 0) return "";
  const first = msgs[0]!;
  const last = msgs.at(-1)!;
  const users = msgs.filter((d) => d.role === "user" && d.text.trim());
  const pick: HistoryDoc[] = [];
  const want = Math.min(8, users.length);
  for (let i = 0; i < want; i++) pick.push(users[Math.floor((i * users.length) / want)]!);
  const topics = pick.map((d) => `- ${isoDate(d.createdAt).slice(0, 10)}: ${d.text.replace(/\s+/g, " ").trim().slice(0, 100)}`);
  return [
    "",
    "<history>",
    `The ${msgs.length} messages this summary replaces (positions ${first.entryId}–${last.entryId}, ` +
      `${isoDate(first.createdAt).slice(0, 10)} to ${isoDate(last.createdAt).slice(0, 10)}) are kept verbatim. ` +
      "This summary leaves details out: use history_search and history_read to recall exact facts, names, numbers and dates from them.",
    ...(topics.length ? ["Some of what the user brought up there:", ...topics] : []),
    "</history>",
  ].join("\n");
}
