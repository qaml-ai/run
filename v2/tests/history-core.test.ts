/**
 * `worker/src/pi/history-core.ts` over node:sqlite (the eval harness runs it the same way): query building (no FTS
 * syntax from the model), ranking, snippets, verbatim reads, run and compaction listing, and the compaction hint.
 */
import assert from "node:assert/strict";
import { createCamelRunHistoryExtension } from "../worker/src/pi/history-extension.ts";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  compactionHistoryHint,
  ensureHistoryTables,
  historyList,
  historyRead,
  historySearch,
  HistoryToolError,
  historyIndexStats,
  indexDocs,
  lastIndexedRun,
  scannedThrough,
  searchTerms,
  snippet,
  type HistoryDoc,
  type HistorySql,
} from "../worker/src/pi/history-core.ts";

function sqlOf(db: DatabaseSync): HistorySql {
  return {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      const rows = /^\s*(SELECT|WITH)|RETURNING/i.test(query) ? stmt.all(...(bindings as never[])) : (stmt.run(...(bindings as never[])), []);
      return { toArray: () => rows as never };
    },
  };
}

const DAY = 86_400_000;
const T0 = Date.UTC(2023, 4, 20, 10, 0);
const docs: HistoryDoc[] = [
  { entryId: 2, runId: "run_a", role: "user", createdAt: T0, text: "I just moved to Lisbon in March and love the tram rides." },
  { entryId: 3, runId: "run_a", role: "assistant", createdAt: T0 + 1000, text: "Lisbon is lovely! Tram 28 is a classic." },
  { entryId: 5, runId: "run_b", role: "user", createdAt: T0 + DAY, text: "My favourite colour is teal. Book a table for four at the ramen place on Friday." },
  { entryId: 6, runId: "run_b", role: "assistant", createdAt: T0 + DAY + 1000, text: "[tool call book_table] {\"party\":4}" },
  { entryId: 7, runId: "run_b", role: "tool", createdAt: T0 + DAY + 2000, text: "[book_table result] confirmed ZX-49981" },
  { entryId: 9, runId: null, role: "compaction", createdAt: T0 + 2 * DAY, text: "User lives in Lisbon.", upTo: 8 },
  { entryId: 10, runId: "run_c", role: "user", createdAt: T0 + 2 * DAY + 1000, text: "What did we book?" },
];

function setup() {
  const db = new DatabaseSync(":memory:");
  const sql = sqlOf(db);
  ensureHistoryTables(sql);
  assert.equal(indexDocs(sql, docs, 10).indexed, docs.length);
  return { db, sql };
}

const reader = (all: HistoryDoc[]) => async ({ minEntryId, maxEntryId, limit }: { minEntryId: number; maxEntryId?: number; limit: number }) =>
  all.filter((d) => d.entryId >= minEntryId && (maxEntryId === undefined || d.entryId <= maxEntryId)).slice(0, limit);
const full = { scannedThrough: 10, newest: 10 };

test("search terms are quoted words and phrases only", () => {
  assert.deepEqual(searchTerms('ramen "table for four" OR NEAR(x) col:body*'), ["table for four", "ramen", "or", "near", "x", "col", "body"]);
  assert.deepEqual(searchTerms('"" ** ()'), []);
});

test("history_search ranks, stems, filters and snippets; FTS syntax in the query is inert", async () => {
  const { sql } = setup();
  const positions = async (query: string, filters = {}) => {
    const result = JSON.parse(await historySearch(sql, { query, ...filters }, reader(docs), full));
    assert.equal(result.query, query);
    assert.deepEqual(result.coverage, full);
    return result.hits.map((h: { position: number }) => h.position);
  };
  const r = JSON.parse(await historySearch(sql, { query: "moving Lisbon" }, reader(docs), full));
  assert.equal(r.query, "moving Lisbon");
  assert.equal(r.hits.length, 3);
  assert.deepEqual(r.hits[0], {
    position: 2, role: "user", createdAt: T0, runId: "run_a", snippet: docs[0]!.text, score: r.hits[0].score,
  });
  assert.ok(Number.isFinite(r.hits[0].score));
  assert.deepEqual(await positions('"ramen place"'), [5]);
  assert.deepEqual(await positions("lisbon", { role: "assistant" }), [3]);
  assert.deepEqual((await positions("lisbon OR teal", { after: "2023-05-21" })).sort(), [5, 9]);
  assert.deepEqual((await positions("NEAR(lisbon tram) AND col:body")).sort(), [2, 3, 9]);
  assert.deepEqual(JSON.parse(await historySearch(sql, { query: "zebra" }, reader(docs), full)), {
    query: "zebra", hits: [], coverage: full,
  });
  await assert.rejects(historySearch(sql, { query: "  " }, reader(docs), full), HistoryToolError);
  await assert.rejects(historySearch(sql, { query: "x", role: "system" }, reader(docs), full), HistoryToolError);
  await assert.rejects(historySearch(sql, { query: "x", after: "last week" }, reader(docs), full), /ISO 8601/);
});

test("direct history_search returns JSON text even with no hits and partial coverage", async () => {
  const { sql } = setup();
  const coverage = { scannedThrough: 10, newest: 500 };
  const ext = createCamelRunHistoryExtension({
    promptLine: () => true,
    prepare: async () => ({ sql, read: reader(docs), coverage: { ...coverage, currentRunId: "run_c" } }),
  });
  const search = ext.tools?.find((tool) => tool.name === "history_search");
  assert.ok(search);
  const query = "ceramic fixtures";
  const result = await search.execute({ query, role: "assistant" }, {} as never, {} as never);
  assert.deepEqual(result, { output: [{ type: "text", text: JSON.stringify({ query, hits: [], coverage }) }] });
});

test("an incomplete index says so in every result", async () => {
  const { sql } = setup();
  const r = await historySearch(sql, { query: "lisbon" }, reader(docs), { scannedThrough: 10, newest: 500 });
  assert.deepEqual(JSON.parse(r).coverage, { scannedThrough: 10, newest: 500 });
  assert.match(historyList(sql, {}, { scannedThrough: 10, newest: 500 }), /still being built/);
});

test("history_read returns verbatim windows by position and by run, with explicit truncation", async () => {
  const { sql } = setup();
  const around = await historyRead(sql, { position: 5, before: 1, limit: 3 }, reader(docs), full);
  assert.match(around, /^--- position 3 · assistant/);
  assert.match(around, /--- position 5 · user · 2023-05-21T10:00Z · run run_b\nMy favourite colour is teal/);
  assert.match(around, /next position after 6/);
  const run = await historyRead(sql, { run_id: "run_b" }, reader(docs), full);
  assert.match(run, /position 5[\s\S]*position 6[\s\S]*position 7[\s\S]*position 9 · compaction/);
  assert.doesNotMatch(run, /--- position 10/);
  const cut = await historyRead(sql, { position: 2, before: 0, limit: 1, max_chars_per_message: 200 }, reader([{ ...docs[0]!, text: "x".repeat(450) }]), full);
  assert.match(cut, /\[… 250 more characters/);
  await assert.rejects(historyRead(sql, {}, reader(docs), full), /position.*run_id/);
});

test("history_list shows runs newest first and compactions with counts", () => {
  const { sql } = setup();
  const out = historyList(sql, {}, full);
  assert.match(out, /^6 messages, positions 2–10, 2023-05-20T10:00Z to 2023-05-22T10:00Z\./);
  assert.match(out, /- position 9 · 2023-05-22T10:00Z · summarized 5 messages before position 8/);
  const runs = out.split("Runs, newest first")[1]!;
  assert.ok(runs.indexOf("run_c") < runs.indexOf("run_b") && runs.indexOf("run_b") < runs.indexOf("run_a"));
  assert.match(out, /run run_b · positions 5–7 · 3 messages \(1 from the user\)/);
  assert.match(historyList(sql, { limit: 1 }, full), /more: history_list with before_position 10/);
});

test("indexing is idempotent per entry and keeps the high-water mark and run", () => {
  const { sql } = setup();
  assert.equal(scannedThrough(sql), 10);
  assert.equal(lastIndexedRun(sql), "run_c");
  assert.equal(indexDocs(sql, docs.slice(0, 2), 4).indexed, 0, "a retried page writes nothing twice");
  assert.equal(scannedThrough(sql), 10, "the mark never moves back");
  const stats = historyIndexStats(sql);
  assert.equal(stats.messages, docs.length);
  assert.equal(stats.scannedThrough, 10);
});

test("history page counters compose across upgrades and repeated pages", () => {
  const sql = sqlOf(new DatabaseSync(":memory:"));
  sql.exec("CREATE TABLE camelrun_history_state (k TEXT PRIMARY KEY, v INTEGER NOT NULL)");
  sql.exec("INSERT INTO camelrun_history_state VALUES ('scanned_through', 1), ('messages', 1), ('rows_written', 5)");
  ensureHistoryTables(sql);
  const page = indexDocs(sql, docs, 10);
  const retry = indexDocs(sql, docs, 10);
  assert.equal(retry.indexed, 0);
  assert.equal(page.rowsWritten, 1); // This adapter counts just the state statement.
  ensureHistoryTables(sql);
  assert.deepEqual(historyIndexStats(sql), { scannedThrough: 10, messages: 1 + docs.length, rowsWritten: 7 });
});

test("snippets centre on the first matching word", () => {
  const text = `${"filler ".repeat(100)}The user moved to Lisbon. ${"tail ".repeat(100)}`;
  const s = snippet(text, ["moving"]);
  assert.match(s, /^….*moved to Lisbon.*…$/);
});

test("the compaction hint names the span and some of the user's openings", () => {
  const hint = compactionHistoryHint(docs.slice(0, 5));
  assert.match(hint, /<history>\nThe 5 messages this summary replaces \(positions 2–7, 2023-05-20 to 2023-05-21\) are kept verbatim\./);
  assert.match(hint, /history_search and history_read/);
  assert.match(hint, /- 2023-05-20: I just moved to Lisbon/);
  assert.equal(compactionHistoryHint([]), "");
});
