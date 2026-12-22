import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { recordRunResponses } from "../worker/src/agent/run-responses.ts";
import { captureTool, OTEL_TOOLS_SCHEMA } from "../worker/src/agent/otel-tools.ts";
import { encodeRunTrace, encodeTestTrace } from "../worker/src/otel-encoder.ts";
import { nodeSqlStorage } from "./helpers/node-sql.ts";

type Span = {
  name: string; traceId: string; spanId: string; parentSpanId?: string; kind: number;
  status: { code: number }; startTimeUnixNano: string; endTimeUnixNano: string;
  attributes: { key: string; value: object }[];
};

function read(raw: string): Span[] {
  const [batch] = JSON.parse(raw).resourceSpans;
  assert.deepEqual(batch.resource.attributes, [{ key: "service.name", value: { stringValue: "camelrun" } }]);
  assert.equal(batch.scopeSpans[0].scope.name, "camelrun");
  return batch.scopeSpans[0].spans;
}

const fields = (s: Span) => Object.fromEntries(s.attributes.map(a => [a.key, a.value]));

test("OTLP test spans are standalone and unique", async () => {
  const [a] = read(await encodeTestTrace("tenant"));
  const [b] = read(await encodeTestTrace("tenant", "agent"));
  assert.equal(a.name, "camelrun.test");
  assert.equal(a.parentSpanId, undefined);
  assert.notEqual(a.traceId, b.traceId);
  assert.equal(fields(a)["camelrun.agent.id"], undefined);
  assert.deepEqual(fields(b)["camelrun.agent.id"], { stringValue: "agent" });
  assert.deepEqual(fields(b)["camelrun.test"], { boolValue: true });
});

test("OTLP preserves recorded costs, token subsets, retries, limits and call failures without content", async t => {
  const sql = nodeSqlStorage();
  t.after(() => sql.db.close());
  sql.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY, status TEXT, started_at INTEGER, ended_at INTEGER,
    actor TEXT, billing_model TEXT, usage_json TEXT, error_json TEXT, output_grade_json TEXT, trace_context_json TEXT)`);
  sql.exec(OTEL_TOOLS_SCHEMA);
  sql.exec(`CREATE TABLE run_responses(run_id TEXT REFERENCES runs(id) ON DELETE CASCADE, usage_json TEXT, trace_json TEXT)`);
  const end = Date.now() + 10_000;
  const start = end - 15_000;
  sql.exec(`INSERT INTO runs VALUES ('r','failed',?,?,'alice','openrouter/vendor/requested',
    '{"costUsd":1.25,"reasoningRetries":1}', '{"code":"spend_limit_exceeded","message":"private"}','{"retries":2}',NULL)`, start, end);
  const usage = {
    conversationId: 1, taskId: 2, provider: "openrouter", model: "vendor/actual",
    startedAt: start + 20, inputTokens: 101, cacheReadTokens: 60, cacheWriteTokens: 1, outputTokens: 20,
    reasoningTokens: 2, costUsd: 0, stopReason: "toolUse", reasoningRetried: true,
  };
  recordRunResponses(sql, "r", usage, false, 1, undefined, true);
  const tool = { name: "worker", callId: "first", args: "private" };
  captureTool(sql, "r", tool);
  const failure = { ...tool, ok: false, error: "private" };
  captureTool(sql, "r", failure);
  // The same tool replayed at settlement must leave the earlier result intact.
  captureTool(sql, "r", tool);
  captureTool(sql, "r", { ...tool, ok: true });
  recordRunResponses(sql, "r", { ...usage, stopReason: "error", reasoningTokens: undefined }, false, 0, undefined, true);
  captureTool(sql, "r", { ...tool, callId: "unfinished" });
  const trace = () => encodeRunTrace(sql, "tenant", "agent", "r");
  const raw = await trace();
  assert.equal(await trace(), raw);
  assert.ok(!raw.includes("private"));
  assert.ok(!JSON.stringify(sql.exec("SELECT * FROM otel_tools").toArray()).includes("private"));
  const spans = read(raw);
  assert.equal(spans.length, 5);
  const [root, chat, modelError, failed, unfinished] = spans;
  assert.equal(root.parentSpanId, undefined);
  const digest = createHash("sha256").update(JSON.stringify(["tenant", "agent", "r"])).digest("hex");
  assert.equal(root.traceId, digest.slice(0, 32));
  assert.equal(root.spanId, digest.slice(32, 40) + "00000001");
  assert.equal(chat.spanId, digest.slice(32, 40) + "00000002");
  assert.match(root.traceId, /^[0-9a-f]{32}$/);
  assert.equal(new Set(spans.map(s => s.spanId)).size, spans.length);
  for (const s of spans.slice(1)) {
    assert.match(s.spanId, /^[0-9a-f]{16}$/);
    assert.equal(s.traceId, root.traceId);
    assert.equal(s.parentSpanId, root.spanId);
  }
  assert.equal(root.status.code, 2);
  assert.equal(root.startTimeUnixNano, start + "000000");
  assert.equal(root.endTimeUnixNano, end + "000000");
  const agentAttrs = fields(root);
  assert.deepEqual(agentAttrs["gen_ai.operation.name"], { stringValue: "invoke_agent" });
  assert.deepEqual(agentAttrs["camelrun.cost.usd"], { doubleValue: 1.25 });
  assert.deepEqual(agentAttrs["camelrun.run.status"], { stringValue: "failed" });
  assert.deepEqual(agentAttrs["camelrun.limit.reason"], { stringValue: "spend_limit_exceeded" });
  assert.deepEqual(agentAttrs["camelrun.retry.reasoning"], { intValue: "1" });
  assert.deepEqual(agentAttrs["camelrun.retry.output_schema"], { intValue: "2" });
  assert.equal(chat.status.code, 1);
  assert.equal(chat.startTimeUnixNano, (start + 20) + "000000");
  assert.equal(chat.kind, 3);
  const attrs = fields(chat);
  assert.deepEqual(attrs["gen_ai.operation.name"], { stringValue: "chat" });
  assert.deepEqual(attrs["gen_ai.provider.name"], { stringValue: "openrouter" });
  assert.deepEqual(attrs["gen_ai.system"], { stringValue: "openrouter" });
  assert.deepEqual(attrs["gen_ai.request.model"], { stringValue: "vendor/requested" });
  assert.deepEqual(attrs["gen_ai.response.model"], { stringValue: "vendor/actual" });
  assert.deepEqual(attrs["gen_ai.usage.input_tokens"], { intValue: "101" });
  assert.deepEqual(attrs["gen_ai.usage.cache_read.input_tokens"], { intValue: "60" });
  assert.deepEqual(attrs["gen_ai.usage.cache_creation.input_tokens"], { intValue: "1" });
  assert.deepEqual(attrs["gen_ai.usage.output_tokens"], { intValue: "20" });
  assert.deepEqual(attrs["gen_ai.usage.reasoning.output_tokens"], { intValue: "2" });
  assert.deepEqual(attrs["camelrun.cost.usd"], { doubleValue: 1 });
  assert.equal(modelError.status.code, 2);
  assert.deepEqual(fields(modelError)["camelrun.cost.usd"], { doubleValue: 0 });
  assert.equal(fields(modelError)["gen_ai.usage.reasoning.output_tokens"], undefined);
  assert.equal(failed.status.code, 2);
  assert.deepEqual(fields(failed)["gen_ai.tool.call.id"], { stringValue: "first" });
  assert.deepEqual(fields(failed)["error.type"], { stringValue: "tool_error" });
  assert.equal(unfinished.status.code, 2);
  assert.equal(unfinished.endTimeUnixNano, root.endTimeUnixNano);
  assert.deepEqual(fields(unfinished)["error.type"], { stringValue: "no_result" });
  // A combined bill must still export one span per recorded attempt, with the same split as the API.
  sql.exec("DELETE FROM run_responses");
  const rejected = { ...usage, stopReason: "error", endedAt: start + 100, costUsd: 0.25 };
  const retry = { ...usage, startedAt: start + 130, endedAt: start + 300 };
  recordRunResponses(sql, "r", { ...usage, attempts: [rejected, retry] }, false, 1.25, undefined, true);
  const chats = read(await trace()).filter(s => s.kind === 3);
  assert.deepEqual(chats.map(s => fields(s)["camelrun.cost.usd"]), [{ doubleValue: 0.25 }, { doubleValue: 1 }]);
  assert.deepEqual(chats.map(s => fields(s)["camelrun.retry.attempt"]), [{ intValue: "1" }, { intValue: "2" }]);
  assert.deepEqual(chats.map(s => s.status.code), [2, 1]);
  assert.equal(chats[0].endTimeUnixNano, rejected.endedAt + "000000");
  assert.equal(chats[1].startTimeUnixNano, retry.startedAt + "000000");
  const context = { traceId: "a".repeat(32), rootSpanId: "f".repeat(16), parentSpanId: "0000000000000001" };
  sql.exec("UPDATE runs SET trace_context_json=?", JSON.stringify(context));
  const continued = read(await trace());
  assert.deepEqual(read(await trace()), continued);
  assert.equal(continued[0].spanId, context.rootSpanId);
  assert.equal(continued[0].parentSpanId, context.parentSpanId);
  assert.equal(continued[1].spanId, "0000000000000002", "skip zero and the caller even on wraparound");
  for (const s of continued) {
    assert.equal(s.traceId, context.traceId);
    assert.deepEqual(fields(s)["gen_ai.conversation.id"], { stringValue: "agent" });
    if (s !== continued[0]) assert.equal(s.parentSpanId, context.rootSpanId);
  }
  sql.exec("DELETE FROM runs");
  assert.deepEqual(sql.exec("SELECT * FROM run_responses").toArray(), []);
  assert.deepEqual(sql.exec("SELECT * FROM otel_tools").toArray(), []);
  sql.exec("DROP TABLE otel_tools");
  assert.doesNotThrow(() => captureTool(sql, "r", tool));
});
