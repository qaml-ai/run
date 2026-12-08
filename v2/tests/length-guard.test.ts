/**
 * Output limit guard (`worker/src/pi/length-guard.ts`): a model response that stops at its output token limit with no
 * text and no tool call is never a final answer.
 *
 * The production miss (2026-12-08, Terminal-Bench session-window-debug, CMA facade, claude-sonnet-5-5 at effort max,
 * run run_6f313621d557fe10): after five tool calls the model thought for 1068 s, spent the whole 128k max_tokens on
 * thinking and stopped with `max_tokens` (pi-ai `length`). pi-durable classifies `length` without tool calls as an
 * answer, so the run settled `completed` with an empty last message and no error.
 *
 * The mock model's `[LENGTH:<n>]` directive makes the run's next <n> answers thinking only, stopped at `length`.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { Message } from "@earendil-works/pi-ai";
import { unstable_startWorker } from "wrangler";
import { CamelRun } from "../sdk/src/index.ts";
import { buildSessionEvents, type HistoryMessage, type Json } from "../worker/src/compat/anthropic/mapping.ts";
import {
  continuationReasoning,
  isEmptyAtOutputLimit,
  lengthContinuationMessage,
  MAX_LENGTH_CONTINUATIONS,
  MAX_OUTPUT_TOKENS_ERROR_CODE,
} from "../worker/src/pi/length-guard.ts";
import { countCorrections, CORRECTION_MARKER } from "../worker/src/pi/output-grader.ts";
import { LENGTH_CONTINUATION_MARKER } from "../worker/src/pi/run-input-markers.ts";
import type { RunRecord } from "../worker/src/types.ts";

const ADMIN_SECRET = "test-admin-secret-length-guard";

test("isEmptyAtOutputLimit: only a length stop with no text and no tool call", () => {
  const thinking = { type: "thinking" as const, thinking: "..." };
  assert.equal(isEmptyAtOutputLimit({ stopReason: "length", content: [thinking] }), true);
  assert.equal(isEmptyAtOutputLimit({ stopReason: "length", content: [] }), true);
  assert.equal(isEmptyAtOutputLimit({ stopReason: "length", content: [thinking, { type: "text", text: "  \n" }] }), true);
  assert.equal(isEmptyAtOutputLimit({ stopReason: "length", content: [thinking, { type: "text", text: "Partial answer" }] }), false);
  assert.equal(
    isEmptyAtOutputLimit({ stopReason: "length", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }] }),
    false,
  );
  assert.equal(isEmptyAtOutputLimit({ stopReason: "stop", content: [thinking] }), false, "a natural stop is the model's choice");
  assert.equal(isEmptyAtOutputLimit({ stopReason: "error", content: [] }), false, "errors fail the run already");
  assert.equal(isEmptyAtOutputLimit(undefined), false);
});

test("continuationReasoning: the request answering a continuation thinks at medium at most", () => {
  const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
  const continued = [user("task"), user(lengthContinuationMessage(1, MAX_LENGTH_CONTINUATIONS))];
  assert.equal(continuationReasoning(continued, "max"), "medium");
  assert.equal(continuationReasoning(continued, "xhigh"), "medium");
  assert.equal(continuationReasoning(continued, "high"), "medium");
  assert.equal(continuationReasoning(continued, "medium"), "medium");
  assert.equal(continuationReasoning(continued, "low"), "low", "never raised");
  assert.equal(continuationReasoning(continued, "off"), "off", "never turned on");
  assert.equal(continuationReasoning(continued, undefined), undefined);
  assert.equal(continuationReasoning([user("task")], "max"), "max", "an ordinary request keeps its level");
  // After the continuation the model acted: later requests in the run end in a tool result, at the agent's level.
  const later: Message[] = [
    ...continued,
    { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 0 },
  ];
  assert.equal(continuationReasoning(later, "max"), "max");
});

test("countCorrections: grader and continuation inputs do not end each other's scans", async () => {
  const entry = (id: number, text: string) => ({ id: String(id), model: [{ role: "user", content: text, timestamp: 0 }] });
  const items = [
    entry(5, `${LENGTH_CONTINUATION_MARKER} again`),
    entry(4, `${CORRECTION_MARKER} fix it`),
    entry(3, `${LENGTH_CONTINUATION_MARKER} go on`),
    entry(2, "the prompt"),
    entry(1, `${LENGTH_CONTINUATION_MARKER} an earlier run's`),
  ];
  const read = async () => ({ items, next: undefined }) as never;
  assert.equal(await countCorrections(read), 1, "the output grader steps over continuations");
  assert.equal(await countCorrections(read, undefined, LENGTH_CONTINUATION_MARKER, [CORRECTION_MARKER]), 2);
});

test("Managed Agents: a max_output_tokens failure is a model_request_failed_error, then retries_exhausted", () => {
  const runId = "run_limit";
  const history: HistoryMessage[] = [
    { seq: 1, runId, role: "user", content: { text: "Debug the session window" }, createdAt: 1_000 },
    { seq: 2, runId, role: "assistant", content: { usage: { input: 10, output: 128_000, cacheRead: 0, cacheWrite: 0 }, stopReason: "length" }, createdAt: 2_000 },
  ];
  const run = {
    id: runId, startedAt: 1_000, endedAt: 3_000, status: "failed", toolCalls: [],
    usage: { inputTokens: 10, outputTokens: 128_000, costUsd: 0, vmMs: 0, agentMs: 10 },
    error: { code: MAX_OUTPUT_TOKENS_ERROR_CODE, message: "The model reached its output token limit" }, batchedInto: null,
  } as unknown as RunRecord;
  const agent: Json = { name: "a", model: { id: "mock/default" }, tools: [], mcp_servers: [] };
  const events = buildSessionEvents({ history, runs: [run], pending: [], logged: [], agent, sessionId: "sesn_limit" });
  const error = events.find((e) => (e as { type: string }).type === "session.error") as { error: { type: string; message: string } } | undefined;
  assert.equal(error?.error.type, "model_request_failed_error", JSON.stringify(events));
  assert.match(error!.error.message, /output token limit/);
  const idle = events.find((e) => (e as { type: string }).type === "session.status_idle") as { stop_reason: { type: string } };
  assert.equal(idle.stop_reason.type, "retries_exhausted");
});

test("length guard: an empty answer at the output limit continues the run, and fails it loudly when it persists", { timeout: 120_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "camelrun-length-guard-"));
  const config = join(directory, "wrangler.json");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(config, JSON.stringify({
    name: "camelrun-length-guard-test",
    main: fileURLToPath(new URL("./fixtures/agent-write-amplification-worker.ts", import.meta.url)),
    compatibility_date: "2026-11-05",
    compatibility_flags: ["nodejs_compat", "enhanced_error_serialization"],
    vars: { ADMIN_SECRET, VAULT_SECRET: "test-vault-secret-32-bytes-minimum!!", DEFAULT_MODEL: "mock/default" },
    durable_objects: {
      bindings: [
        { name: "TENANT_DO", class_name: "TenantDO" },
        { name: "AGENT_DO", class_name: "AgentDO" },
        { name: "VOICE_CALL_DO", class_name: "VoiceCallDO" },
      ],
    },
    migrations: [{ tag: "v1", new_sqlite_classes: ["TenantDO", "AgentDO", "VoiceCallDO"] }],
  }));
  const worker = await unstable_startWorker({ config, dev: { persist: false, logLevel: "none" } });
  t.after(() => worker.dispose());
  const baseUrl = (await worker.url).origin;
  const { apiKey } = await CamelRun.createTenant({ baseUrl, adminKey: ADMIN_SECRET, name: "Length guard", initialCreditsUsd: 50 });
  const camel = new CamelRun({ baseUrl, apiKey });
  t.after(() => camel.close());
  const auth = { Authorization: `Bearer ${apiKey}` };

  const history = async (agentId: string): Promise<Array<{ role: string; content: Record<string, unknown> }>> => {
    const res = await fetch(`${baseUrl}/v2/agents/${agentId}/history`, { headers: auth });
    return ((await res.json()) as { messages: Array<{ role: string; content: Record<string, unknown> }> }).messages;
  };
  const continuations = async (agentId: string) =>
    (await history(agentId)).filter((m) => m.role === "user" && JSON.stringify(m.content).includes(LENGTH_CONTINUATION_MARKER));
  const runEvents = async (agentId: string, runId: string, type: string): Promise<Array<Record<string, unknown>>> => {
    const res = await fetch(`${baseUrl}/v2/agents/${agentId}/events?after=0&runId=${runId}`, { headers: auth });
    const body = (await res.json()) as { events: Array<{ type: string; data?: Record<string, unknown> }> };
    return body.events.filter((e) => e.type === type).map((e) => e.data ?? {});
  };

  await t.test("tool calls, then a thinking-only length stop: continued once, the run answers", async () => {
    const agent = await camel.agents.upsert("length-once", { model: "mock/default" });
    const run = await agent.run("[CALL:history_list({})] [LENGTH:1] Look around, then answer", { throwOnError: false });
    assert.equal(run.status, "completed", JSON.stringify(run));
    assert.ok(run.text?.trim(), "the run answers with text");
    assert.match(run.text!, /\[mock\/default\]/, "the answer is the continued response's");
    assert.ok((run.toolCalls?.length ?? 0) >= 1, "the tool call ran before the length stop");
    assert.equal((await continuations(agent.id)).length, 1, "exactly one continuation");
    assert.deepEqual(
      (await runEvents(agent.id, run.id, "output_limit_continued")).map((e) => [e.continuation, e.maxContinuations]),
      [[1, MAX_LENGTH_CONTINUATIONS]],
    );
    const last = (await history(agent.id)).at(-1)!;
    assert.equal(last.role, "assistant");
    assert.ok(String(last.content.text ?? "").trim(), "the last message is not the empty length stop");
  });

  await t.test("the model keeps stopping at the limit: run_failed with max_output_tokens, never an empty completed", async () => {
    const agent = await camel.agents.upsert("length-always", { model: "mock/default" });
    const run = await agent.run(`[CALL:history_list({})] [LENGTH:${MAX_LENGTH_CONTINUATIONS + 5}] Think forever`, { throwOnError: false });
    assert.equal(run.status, "failed", JSON.stringify(run));
    const error = run.error as { code: string; message: string };
    assert.equal(error.code, MAX_OUTPUT_TOKENS_ERROR_CODE);
    assert.match(error.message, /output token limit/);
    assert.equal((await continuations(agent.id)).length, MAX_LENGTH_CONTINUATIONS, "bounded: no more than the max");
    assert.equal((await runEvents(agent.id, run.id, "run_completed")).length, 0);
    const failed = await runEvents(agent.id, run.id, "run_failed");
    assert.equal(failed.length, 1);
    assert.equal((failed[0]!.error as { code?: string } | undefined)?.code ?? failed[0]!.code, MAX_OUTPUT_TOKENS_ERROR_CODE);

    // The next run on the conversation starts with a fresh budget and answers.
    const next = await agent.run("[LENGTH:1] Try again", { throwOnError: false });
    assert.equal(next.status, "completed", JSON.stringify(next));
    assert.ok(next.text?.trim());
  });

  await t.test("an ordinary run is untouched: no continuation, no event", async () => {
    const agent = await camel.agents.upsert("length-none", { model: "mock/default" });
    const run = await agent.run("[CALL:history_list({})] Just answer");
    assert.equal(run.status, "completed");
    assert.equal((await continuations(agent.id)).length, 0);
    assert.deepEqual(await runEvents(agent.id, run.id, "output_limit_continued"), []);
  });
});
