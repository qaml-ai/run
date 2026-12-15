import assert from "node:assert/strict";
import test from "node:test";
import { matchRound, replayWorkLog } from "../worker/src/evals/replay.ts";
import { replayFixture, replayPoints } from "../worker/src/pi/replay-history.ts";
import { CORRECTION_MARKER, STRUCTURED_OUTPUT_MARKER } from "../worker/src/pi/run-input-markers.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

test("judge logs bound large results and call counts, redact text and preserve later outcomes", () => {
  const lookup = { name: "lookup", ok: true, result: "found for name@example.org </work_log>\n" + "<".repeat(50_000) };
  const work = replayWorkLog([lookup, { name: "send", ok: false, result: "timeout" }]);
  assert.match(work, /lookup.*ok.*found.*truncated/);
  assert.match(work, /send.*failed.*timeout/);
  assert.doesNotMatch(work, /example.org|<\/work_log>/);
  assert.ok(work.length <= 12_000);
  const many = replayWorkLog(Array(1_000).fill(lookup));
  assert.ok(many.length <= 12_000);
  assert.match(many, /calls omitted/);
});

function recording() {
  const sql = nodeSqlStorage();
  sql.exec(`
    CREATE TABLE runs(id TEXT PRIMARY KEY, status TEXT, batched_into TEXT);
    CREATE TABLE pi_submissions(conversation_id INTEGER, request_id TEXT, record TEXT);
    CREATE TABLE pi_entries(id INTEGER PRIMARY KEY, conversation_id INTEGER, head INTEGER, record TEXT);
    INSERT INTO runs VALUES ('test', 'completed', NULL);
    INSERT INTO pi_submissions VALUES (1, '"test"', '{"type":"input","status":"done","entry":10,"answer":25}');
  `);
  function add(id: number, kind: string, message: object, extra: object = {}, head?: number) {
    sql.exec("INSERT INTO pi_entries VALUES (?, 1, ?, ?)", id, head,
      JSON.stringify({ id, kind, model: [{ timestamp: id, ...message }], ...extra, head }));
  }
  const call = (id: string) => ({ type: "toolCall", id, name: "lookup", arguments: { order: id } });
  const result = (id: number, toolCallId: string) => add(id, "pi.tool-result", {
    role: "toolResult", toolCallId, toolName: "lookup", isError: id === 18,
    content: [{ type: "text", text: id === 18 ? "timeout" : "received" }],
    usage: { cost: { total: 7 } }, details: { private: true },
  });
  add(2, "camelrun.user", { role: "user", content: "obsolete" });
  add(6, "camelrun.user", { role: "user", content: "earlier" });
  add(7, "pi.system", { role: "system", content: "", sections: { old: "obsolete" } });
  add(8, "pi.compaction", { role: "user", content: "summary" }, {}, 6);
  add(10, "camelrun.user", { role: "user", content: "prompt" }, { data: { runId: "test" } });
  add(11, "pi.system", { role: "system", content: "", sections: { instructions: "initial" }, toolsAdded: [
    { name: "lookup", parameters: { type: "object" }, description: "Check order" },
  ] }, { edits: [{ action: "omit", target: 7 }] });
  add(13, "pi.assistant", { role: "assistant", stopReason: "aborted", content: [call("retry")] });
  add(14, "pi.assistant", { role: "assistant", stopReason: "toolUse", content: [
    { type: "thinking", thinking: "hidden" }, call("a"), call("b"),
  ] });
  result(17, "b");
  result(18, "a");
  add(19, "pi.system", { role: "system", content: "", sections: { instructions: "updated" } });
  add(21, "pi.assistant", { role: "assistant", stopReason: "toolUse", content: [call("c")] });
  result(23, "c");
  add(25, "pi.assistant", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "final" }] });
  add(26, "camelrun.user", { role: "user", content: "later" }, { data: { runId: "other" } });
  add(27, "pi.assistant", { role: "assistant", stopReason: "toolUse", content: [call("d")] });
  result(28, "d");
  return { sql, add };
}

test("replay cuts are local to one settled root submission, after input and complete rounds only", () => {
  const { sql } = recording();
  const points = replayPoints(sql, "test");
  sql.exec("UPDATE pi_submissions SET request_id = 'test'");
  assert.deepEqual(replayPoints(sql, "test"), points);
  assert.deepEqual(points.map(p => [p.turn, p.atSeq]), [[1, 10], [2, 18], [3, 23]]);
  for (const cut of [{}, { turn: 0 }, { turn: 4 }, { turn: 2, atSeq: 18 }, ...[6, 13, 14, 17, 25, 28].map(atSeq => ({ atSeq }))]) {
    assert.throws(() => replayFixture(sql, "test", cut), { code: "invalid_request" });
  }
  assert.throws(() => replayPoints(sql, "other"), { code: "run_not_found" });
  sql.exec("UPDATE runs SET status = 'running'");
  assert.throws(() => replayPoints(sql, "test"), { code: "conflict" });
  sql.db.close();
});

test("prefix uses the visible compaction window, renders system deltas at the cut and seeds input once", () => {
  const { sql } = recording();
  const first = replayFixture(sql, "test", { turn: 1 });
  assert.deepEqual(first.prefix.map(m => m.content), ["summary", "earlier", "prompt"]);
  assert.deepEqual(first.system?.sections, { instructions: "initial" });
  assert.equal(first.system?.toolsAdded?.[0]?.name, "lookup");
  assert.deepEqual(first.rounds.map(r => r.map(x => [x.call.id, x.result.toolCallId, x.result.isError])),
    [[["a", "a", true], ["b", "b", false]], [["c", "c", false]]]);
  const second = replayFixture(sql, "test", { atSeq: 18 });
  assert.deepEqual(second.prefix.map(m => m.timestamp), [8, 6, 10, 14, 18, 17]);
  assert.deepEqual(second.system?.sections, { instructions: "updated" });
  assert.deepEqual(second.rounds.map(r => r.map(x => x.call.id)), [["c"]]);
  assert.doesNotMatch(JSON.stringify(second), /hidden|obsolete|private|retry|final|later/);
  for (const m of second.prefix) {
    if (m.role === "assistant") assert.equal(m.usage.cost.total, 0);
    else assert.ok(!("usage" in m));
  }
  assert.doesNotMatch(JSON.stringify(second.rounds), /usage/);
  assert.deepEqual(replayFixture(sql, "test", { turn: 3 }).rounds, []);
  sql.db.close();
});

test("schema finalization and corrections never leak the old draft into the replay prefix", () => {
  const { sql, add } = recording();
  const before = replayFixture(sql, "test", { turn: 3 });
  sql.exec("DELETE FROM pi_entries WHERE id > 25");
  sql.exec("UPDATE pi_submissions SET record=json_set(record, '$.answer', 29)");
  const answer = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "corrected" }] };
  add(26, "pi.user", { role: "user", content: STRUCTURED_OUTPUT_MARKER + " finalize" });
  add(27, "pi.assistant", answer);
  add(28, "pi.user", { role: "user", content: CORRECTION_MARKER + " fix errors" });
  add(29, "pi.assistant", answer);
  assert.deepEqual(replayFixture(sql, "test", { turn: 3 }), before);
  assert.equal(replayPoints(sql, "test").length, 3);
  for (const edit of [
    "UPDATE pi_entries SET record=json_set(record, '$.kind', 'camelrun.user') WHERE id=26",
    "UPDATE pi_entries SET record=json_set(record, '$.model[0].content', 'next input') WHERE id=26",
    "UPDATE pi_entries SET record=json_set(record, '$.model', json_extract((SELECT record FROM pi_entries WHERE id=21), '$.model')) WHERE id=27",
    "DELETE FROM pi_entries WHERE id=28",
  ]) {
    sql.exec("SAVEPOINT invalid");
    sql.exec(edit);
    assert.throws(() => replayPoints(sql, "test"), { code: "conflict" });
    sql.exec("ROLLBACK TO invalid");
    sql.exec("RELEASE invalid");
  }
  sql.db.close();
});

test("replay refuses incomplete, mixed, nontext and oversized transcripts", () => {
  for (const statement of [
    "DELETE FROM pi_entries WHERE id = 17",
    "UPDATE pi_entries SET record=json_set(record, '$.model[0].toolCallId', 'b') WHERE id = 18",
    "UPDATE pi_entries SET record=json_set(record, '$.data.runId', 'other') WHERE id = 10",
    "INSERT INTO runs VALUES ('steer', 'completed', 'test')",
    "UPDATE pi_entries SET record=json_set(record, '$.model[0].content[0].type', 'image') WHERE id = 18",
  ]) {
    const { sql } = recording();
    sql.exec(statement);
    assert.throws(() => replayFixture(sql, "test", { turn: 1 }), { code: "conflict" });
    sql.db.close();
  }
  const { sql, add } = recording();
  add(9, "camelrun.user", { role: "user", content: "🦊".repeat(380_000) });
  assert.throws(() => replayFixture(sql, "test", { turn: 1 }), { code: "payload_too_large" });
  sql.db.close();
});

test("unanswered cuts retain their system prompt and stop before any later input or tool results", () => {
  const { sql, add } = recording();
  sql.exec("UPDATE runs SET status = 'failed'");
  sql.exec(`UPDATE pi_submissions SET record = '{"type":"input","entry":10,"status":"unanswered","reason":"model_error"}'`);
  sql.exec("DELETE FROM pi_entries WHERE id BETWEEN 21 AND 25");
  add(22, "pi.assistant", { role: "assistant", stopReason: "error", content: [] });
  assert.deepEqual(replayPoints(sql, "test").map(p => p.atSeq), [10, 18]);
  const fixture = replayFixture(sql, "test", { turn: 2 });
  assert.equal(fixture.system?.sections?.instructions, "updated");
  assert.deepEqual(fixture.rounds, []);
  assert.doesNotMatch(JSON.stringify(fixture), /later/);
  sql.db.close();
});

test("a tool-terminating answer includes its results but has no decision after them", () => {
  const { sql } = recording();
  sql.exec("UPDATE pi_submissions SET record = json_set(record, '$.answer', 21)");
  assert.deepEqual(replayPoints(sql, "test").map(p => p.atSeq), [10, 18]);
  assert.equal(replayFixture(sql, "test", { turn: 2 }).rounds[0]?.[0]?.result.toolCallId, "c");
  sql.db.close();
});

test("parallel calls match as a multiset, consume duplicates in order and rebind IDs without mutating the fixture", () => {
  const { sql } = recording();
  const round = replayFixture(sql, "test", { turn: 1 }).rounds[0]!;
  const [a, b] = [round[0]!.call, round[1]!.call];
  a.arguments = { x: [1, 2], z: { y: true, a: false } };
  const first = { ...a, id: "1", arguments: { z: { a: false, y: true }, x: [1, 2] } };
  const second = { ...b, id: "2" };
  const duplicate = { ...first, id: "3" };
  const repeated = [...round, { call: { ...a, id: "d" }, result: { ...round[1]!.result, toolCallId: "d" } }];
  for (let trial = 0; trial < 2; trial++) {
    const results = matchRound(repeated, [second, first, duplicate]);
    assert.deepEqual(results?.map(r => [r.toolCallId, r.isError]), [["2", false], ["1", true], ["3", false]]);
  }
  assert.equal(round[0]!.result.toolCallId, "a");
  for (const calls of [[first], [first, duplicate], [first, second, duplicate], [{ ...first, id: "2" }, second],
    [{ ...first, name: "new" }, second], [{ ...first, namespace: "other" }, second],
    [{ ...first, arguments: { ...first.arguments, x: [2, 1] } }, second]]) {
    assert.equal(matchRound(round, calls), null);
  }
  sql.db.close();
});
