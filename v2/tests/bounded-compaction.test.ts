/**
 * Long threads never fail compaction with "Your input exceeds the context window" (Chiridion, 2026-12-01: an
 * imported 15 MB thread on azure/gpt-6.1-terra, whose single-request summary was larger than the window).
 *
 * The fake provider enforces its window the way Azure does (an over-window request is refused with OpenAI's
 * overflow message) and counts a token per 2 characters, denser than pi's 3.5-character estimate, as JSON, code and
 * numbers are on the real tokenizer.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  type Api,
  type AssistantMessage,
  type Message,
  type Model,
  type ProviderStreams,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  CompactionEntry,
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  MemoryStorage,
  ToolResultEntry,
  UserEntry,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import {
  capOversizedToolResults,
  fitsSingleSummaryRequest,
  summarizeBounded,
  toolResultCharCap,
} from "../worker/src/pi/bounded-compaction.ts";
import { createCamelRunBillingExtension, type CamelRunBillingExtensionOptions } from "../worker/src/pi/extensions.ts";
import { compactionHistoryHint } from "../worker/src/pi/history-core.ts";
import { docsFromEntries } from "../worker/src/pi/history-index.ts";
import { CamelRunUserEntry, importLegacyTranscriptToPi } from "../worker/src/pi/migrate.ts";
import { compactReserveTokens } from "../worker/src/pi/models.ts";
import type { StoredMessage } from "../worker/src/types.ts";

const BG = BACKGROUND_CONTEXT;
const WINDOW = 128_000;
const OVERFLOW = "Your input exceeds the context window of this model. Please adjust your input and try again.";

const MODEL: Model<Api> = {
  id: "gpt-window-test",
  name: "Window Test",
  api: "openai-responses",
  provider: "testprov",
  baseUrl: "https://testprov.local/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 0 },
  contextWindow: WINDOW,
  maxTokens: 16_384,
};

const tokensOf = (context: { readonly messages: readonly unknown[] }) => Math.ceil(JSON.stringify(context.messages).length / 2);

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text: unknown }).text) : "")).join("\n");
}

function reply(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"], input: number, errorMessage?: string): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: MODEL.api,
    provider: MODEL.provider,
    model: MODEL.id,
    usage: { input, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: input + 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

function stream(msg: AssistantMessage) {
  const s = createAssistantMessageEventStream();
  queueMicrotask(() => {
    if (msg.stopReason === "error") {
      s.push({ type: "error", reason: "error", error: msg });
      s.end(msg);
      return;
    }
    s.push({ type: "start", partial: { ...msg, content: [] } });
    s.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
    s.end(msg);
  });
  return s;
}

interface Call { kind: "summary" | "prefix" | "generation"; tokens: number; overflow: boolean; context: TranscriptContext }

function fixture(opts: { summaryStop?: "length"; rejectPrefix?: boolean; billing?: CamelRunBillingExtensionOptions } = {}) {
  const calls: Call[] = [];
  const respond = (context: TranscriptContext): AssistantMessage => {
    const msgs = context.messages as Message[];
    const tokens = tokensOf(context);
    const sys = msgs[0]?.role === "system" ? text(msgs[0].content) : "";
    const last = msgs.at(-1);
    const kind: Call["kind"] = sys.includes("context summarization assistant")
      ? "summary"
      : last?.role === "user" && text(last.content).includes("structured context checkpoint summary")
        ? "prefix"
        : "generation";
    const overflow = tokens > WINDOW;
    calls.push({ kind, tokens, overflow, context });
    if (overflow) return reply([], "error", 0, OVERFLOW);
    if (kind === "prefix" && opts.rejectPrefix) return reply([], "error", 0, OVERFLOW);
    if (kind === "summary" && opts.summaryStop) return reply([{ type: "text", text: "## Goal\nCut off" }], opts.summaryStop, tokens);
    if (kind !== "generation") return reply([{ type: "text", text: `## Goal\nSummary #${calls.length} keeps ORDER-7731.` }], "stop", tokens);
    if (last?.role === "user" && text(last.content).startsWith("LOOKUP ")) {
      const table = text(last.content).slice(7);
      return reply([{ type: "toolCall", id: `call_${table}`, name: "dump", arguments: { table } }], "toolUse", tokens);
    }
    if (last?.role === "toolResult" && last.toolCallId === "call_flagged") {
      return reply([{ type: "text", text: "partial answer" }], "error", tokens, "Provider content_filter");
    }
    if (last?.role === "user" && text(last.content).includes("DUMP-PLEASE")) {
      return reply([{ type: "toolCall", id: "call_dump", name: "dump", arguments: { table: "orders" } }], "toolUse", tokens);
    }
    return reply([{ type: "text", text: "final answer" }], "stop", tokens);
  };
  const streams: ProviderStreams = {
    stream: (_m, context) => stream(respond(context)),
    streamSimple: (_m, context) => stream(respond(context)),
  };
  const models = createModels();
  models.setProvider(createProvider({
    id: "testprov",
    name: "TestProv",
    baseUrl: "https://testprov.local/v1",
    auth: { apiKey: { name: "TestProv", async resolve() { return { auth: { apiKey: "sk-test" } }; } } },
    api: streams,
    models: [MODEL],
  }));
  const dump = defineTool({
    name: "dump",
    description: "Dump a table.",
    parameters: obj({ table: str({ description: "Table" }) }),
    async execute({ table }) {
      if (table !== "orders") return { output: [{ type: "text", text: `row from ${table}` }] };
      // ~300k tokens on the provider's count: larger than the whole window.
      return { output: [{ type: "text", text: `ROWS-BEGIN ${"row,42,ORDER-7731,shipped;".repeat(24_000)} ROWS-END` }] };
    },
  }) as unknown as ToolRegistration;
  const registry = createRegistry();
  registry.install(defineExtension({ name: "test-tools", tools: [dump] }));
  registry.install(createCamelRunBillingExtension(opts.billing ?? {}));
  return { calls, models, registry, dump };
}

async function openHarness(fx: ReturnType<typeof fixture>) {
  return Harness.open(new MemoryStorage(), {
    models: fx.models,
    registry: fx.registry,
    settings: { compaction: { enabled: true, reserveTokens: compactReserveTokens(WINDOW) } },
  }, BG);
}

/** A long camelAI-style thread as Chiridion imports it: big prompts, code in tool calls, large results, one giant. */
function longThread(): StoredMessage[] {
  const out: StoredMessage[] = [];
  const push = (role: StoredMessage["role"], content: StoredMessage["content"]) =>
    out.push({ seq: out.length + 1, runId: null, role, content, tokensEst: 0, createdAt: 1_700_000_000_000 + out.length });
  for (let turn = 0; turn < 30; turn++) {
    push("user", { text: `Turn ${turn}: analyse this export ORDER-7731 ${"{\"sku\":\"A-1\",\"qty\":3},".repeat(400)}` });
    const args = { code: `// turn ${turn}\n${"const rows = data.filter((r) => r.qty > 2);\n".repeat(140)}` };
    push("assistant", { text: "Running the analysis.", toolCalls: [{ id: `call_${turn}`, name: "codemode", argumentsJson: JSON.stringify(args), args }] });
    push("tool", { toolCallId: `call_${turn}`, toolName: "codemode", text: `result ${turn}: ${"0.125,".repeat(3_300)}` });
    push("assistant", { text: `Turn ${turn} findings: ${"the margin moved by 3.1% ".repeat(160)}` });
  }
  push("user", { text: "Export everything." });
  push("assistant", { toolCalls: [{ id: "call_giant", name: "codemode", argumentsJson: "{\"code\":\"exportAll()\"}", args: { code: "exportAll()" } }] });
  push("tool", { toolCallId: "call_giant", toolName: "codemode", text: `GIANT ${"x9,".repeat(500_000)} END` });
  push("assistant", { text: "Exported." });
  return out;
}

test("an imported thread far over the window, with one giant tool result, compacts in bounded chunks and the run completes", async (t) => {
  const fx = fixture();
  const harness = await openHarness(fx);
  t.after(() => harness.close(BG));
  const history = longThread();
  const conv = await harness.root(BG, {
    agent: { model: { provider: "testprov", modelId: MODEL.id }, instructions: "Be precise." },
    init: async (tx, id) => {
      await importLegacyTranscriptToPi(tx, id, null, history, { provider: "testprov", modelId: MODEL.id });
    },
  });

  // The imported thread is ~5x the window; pi's own single summary request alone would be ~3x it.
  const imported = (await conv.context(BG)).messages;
  assert.ok(tokensOf({ messages: imported }) > 4 * WINDOW);
  assert.equal(fitsSingleSummaryRequest(imported, MODEL), false);

  await (await conv.submit({ type: "input", content: "What should we do next about ORDER-7731?" }, BG)).wait(BG);

  const view = await conv.context(BG);
  const answer = view.messages.findLast((m) => m.role === "assistant") as AssistantMessage;
  assert.equal(answer.stopReason, "stop");
  assert.equal(text(answer.content), "final answer");
  assert.ok(view.head && CompactionEntry.is(view.head), "a compaction summary heads the context");
  assert.match(text(view.head.model?.[0]?.content), /ORDER-7731/);

  const summaries = fx.calls.filter((c) => c.kind === "summary");
  assert.ok(summaries.filter((c) => !c.overflow).length >= 2, "summarized in more than one chunk");
  // The only over-window requests are chunks the provider refused, each retried smaller; every model reply fit.
  for (const c of fx.calls.filter((c) => c.overflow)) assert.equal(c.kind, "summary");
  const gen = fx.calls.filter((c) => c.kind === "generation");
  assert.equal(gen.at(-1)!.overflow, false);
  console.log(`BOUNDED calls=${fx.calls.length} summaries=${summaries.length} refusedChunks=${summaries.filter((c) => c.overflow).length} maxFitted=${Math.max(...fx.calls.filter((c) => !c.overflow).map((c) => c.tokens))} window=${WINDOW}`);
});

test("a tool result too large for the request is cut (head and tail kept, marked) and the run completes", async (t) => {
  const fx = fixture();
  const harness = await openHarness(fx);
  t.after(() => harness.close(BG));
  const conv = await harness.root(BG, {
    agent: { model: { provider: "testprov", modelId: MODEL.id }, instructions: "Be precise.", tools: [fx.dump] },
  });
  await (await conv.submit({ type: "input", content: `Context ${"notes about the warehouse. ".repeat(400)}` }, BG)).wait(BG);
  await (await conv.submit({ type: "input", content: "DUMP-PLEASE the orders table" }, BG)).wait(BG);

  const view = await conv.context(BG);
  const answer = view.messages.findLast((m) => m.role === "assistant") as AssistantMessage;
  assert.equal(text(answer.content), "final answer");
  const last = fx.calls.filter((c) => c.kind === "generation").at(-1)!;
  assert.equal(last.overflow, false);
  const sent = last.context.messages.find((m) => m.role === "toolResult")!;
  const sentText = text(sent.content);
  assert.ok(sentText.includes("truncated by camelRun"), "the cut is marked");
  assert.ok(sentText.startsWith("ROWS-BEGIN"), "the head is kept");
  assert.ok(sentText.length <= toolResultCharCap(WINDOW) + 1_000);
  // The stored result is whole (as the tool task bounded it): only the request is cut, and its tail is kept.
  const stored = text(view.messages.find((m) => m.role === "toolResult")!.content);
  console.log(`LIVE stored=${stored.length} sent=${sentText.length} cap=${toolResultCharCap(WINDOW)} tail=${JSON.stringify(stored.slice(-120))}`);
  assert.ok(stored.length > toolResultCharCap(WINDOW));
  assert.ok(sentText.endsWith(stored.slice(-200)), "the tail is kept");
});

test("filtered turns stay out of generation, both compaction requests and the summary's history hint", async (t) => {
  const fx = fixture({
    rejectPrefix: true, // Exercise the bounded fallback on the same transcript.
    billing: { compactionHint: entries => compactionHistoryHint(docsFromEntries(entries, new Map(), null).docs) },
  });
  const harness = await openHarness(fx);
  t.after(() => harness.close(BG));
  const conv = await harness.root(BG, {
    agent: { model: { provider: MODEL.provider, modelId: MODEL.id }, tools: [fx.dump] },
  });
  const submit = async (content: string, runId: string) => (await conv.submit({
    type: "input", content, requestId: runId, entry: { kind: CamelRunUserEntry.kind, data: { runId } },
  }, BG)).wait(BG);
  assert.equal((await submit("LOOKUP clean", "run_1")).status, "done");
  const blocked = await submit("LOOKUP flagged", "run_2");
  assert.ok(blocked.status === "unanswered" && blocked.reason === "model_error");
  assert.match(JSON.stringify(fx.calls.at(-1)!.context.messages), /row from flagged/);
  assert.equal((await submit("next question", "run_3")).status, "done");
  const next = fx.calls.at(-1)!;
  assert.match(JSON.stringify(next.context.messages), /next question/);

  await conv.configure({ compaction: { enabled: true, keepRecentTokens: 1 } }, BG);
  await harness.waitForTask(await conv.compact(undefined, BG), BG);
  const [prefix, summary] = fx.calls.slice(-2);
  assert.equal(prefix.kind, "prefix");
  assert.ok(isChunk(summary));
  for (const call of [next, prefix, summary]) {
    const messages = call.context.messages as Message[];
    assert.doesNotMatch(JSON.stringify(messages), /flagged|partial answer/);
    assert.match(JSON.stringify(messages), /row from clean/);
    if (call.kind === "summary") continue; // Serialized by the bounded summarizer.
    const pair = messages.flatMap(m => m.role === "assistant"
      ? m.content.filter(c => c.type === "toolCall").map(c => `call:${c.id}`)
      : m.role === "toolResult" ? [`result:${m.toolCallId}`] : []);
    assert.deepEqual(pair, ["call:call_clean", "result:call_clean"]);
  }
  const hint = text((await conv.context(BG)).head?.model?.[0]?.content);
  assert.match(hint, /LOOKUP clean/);
  assert.doesNotMatch(hint, /flagged|partial answer/);
});

test("opaque Azure failures with any suffix stay out of generation, summaries and history hints", async t => {
  const fx = fixture({
    rejectPrefix: true,
    billing: { compactionHint: entries => compactionHistoryHint(docsFromEntries(entries, new Map(), null).docs) },
  });
  const harness = await openHarness(fx);
  t.after(() => harness.close(BG));
  const conv = await harness.root(BG, {
    agent: { model: { provider: MODEL.provider, modelId: MODEL.id }, tools: [fx.dump] },
    init: async (tx, id) => {
      const user = (content: string) => tx.appendEntry(UserEntry, id, { model: [{ role: "user", content, timestamp: 1 }] });
      const assistant = (message: AssistantMessage) => tx.appendEntry(AssistantEntry, id, { model: [message] });
      const opaque = "Unknown error (no error details in response)";
      await user("other provider");
      await assistant(reply([], "error", 0, opaque));
      await user("normal Azure error");
      await assistant({ ...reply([], "error", 0, "server_error"), provider: "azure", rawStopReason: "failed" });
      await user("discard raw rejection");
      await assistant({ ...reply([], "error", 0), provider: "azure", rawStopReason: "incomplete.content_filter" });
      for (const suffix of ["", " (status failed, 0 output items)", " (status failed, 2 output items)",
        " (status failed, 1 output items, source=prompt, blocked=false, hate filtered=false severity=safe)"]) {
        await user("discard " + suffix);
        await assistant({ ...reply([], "error", 0, opaque + suffix), provider: "azure" });
      }
      await user("discard tool round");
      await assistant(reply([{ type: "toolCall", id: "discard_call", name: "dump", arguments: {} }], "toolUse", 1));
      await tx.appendEntry(ToolResultEntry, id, { data: { diagnostics: [] }, model: [{
        role: "toolResult", toolCallId: "discard_call", toolName: "dump", timestamp: 1, isError: false,
        content: [{ type: "text", text: "discard result" }],
      }] });
      await assistant({ ...reply([], "error", 0, opaque + " (output=[reasoning])"), provider: "azure" });
    },
  });
  assert.equal((await (await conv.submit({ type: "input", content: "next" }, BG)).wait(BG)).status, "done");
  await conv.configure({ compaction: { enabled: true, keepRecentTokens: 1 } }, BG);
  await harness.waitForTask(await conv.compact(undefined, BG), BG);
  assert.deepEqual(fx.calls.map(c => c.kind), ["generation", "prefix", "summary"]);
  for (const call of fx.calls) {
    assert.match(JSON.stringify(call.context.messages), /other provider.*normal Azure error/);
    assert.doesNotMatch(JSON.stringify(call.context.messages), /discard/);
  }
  const hint = text((await conv.context(BG)).head?.model?.[0]?.content);
  assert.match(hint, /other provider/);
  assert.doesNotMatch(hint, /discard/);
});

test("replay uses the last attempt, preserves unrelated inputs and follows Pi's tool result ordering", async t => {
  const fx = fixture();
  const harness = await openHarness(fx);
  t.after(() => harness.close(BG));
  const conv = await harness.root(BG, {
    agent: { model: { provider: MODEL.provider, modelId: MODEL.id }, tools: [fx.dump] },
    init: async (tx, id) => {
      const user = (content: string) => tx.appendEntry(UserEntry, id, { model: [{ role: "user", content, timestamp: 1 }] });
      const assistant = (message: AssistantMessage) => tx.appendEntry(AssistantEntry, id, { model: [message] });
      const call = (id: string) => assistant(reply([{ type: "toolCall", id, name: "dump", arguments: {} }], "toolUse", 1));
      const blocked = () => assistant(reply([], "error", 0, "Response incomplete: content_filter"));
      await user("aborted");
      await assistant(reply([], "aborted", 0));
      await user("transient");
      await assistant(reply([], "error", 0, "503"));
      await user("recovered");
      await blocked();
      await assistant(reply([{ type: "text", text: "retry succeeded" }], "stop", 1));
      await user("first rejection");
      await assistant(reply([], "error", 0, "503"));
      await blocked();
      await user("keep pair");
      await call("kept");
      await user("second rejection");
      await tx.appendEntry(ToolResultEntry, id, { data: { diagnostics: [] }, model: [{
        role: "toolResult", toolCallId: "kept", toolName: "dump", content: [], isError: false, timestamp: 1,
      }] });
      await blocked();
      await user("third rejection");
      await call("missing"); // Pi supplies a synthetic result in the ordered request.
      await blocked();
      await user("separate input");
    },
  });
  assert.equal((await (await conv.submit({ type: "input", content: "follow-up" }, BG)).wait(BG)).status, "done");
  const messages = fx.calls.at(-1)!.context.messages;
  assert.deepEqual(messages.filter(m => m.role === "user").map(m => text(m.content)),
    ["aborted", "transient", "recovered", "keep pair", "separate input", "follow-up"]);
  assert.deepEqual(messages.flatMap(m => m.role === "toolResult" ? [m.toolCallId] : []), ["kept"]);
  assert.match(JSON.stringify(messages), /retry succeeded/);
  assert.doesNotMatch(JSON.stringify(messages), /missing/);
});

test("capOversizedToolResults leaves ordinary requests untouched", () => {
  const messages: Message[] = [
    { role: "user", content: "hi", timestamp: 1 },
    { role: "toolResult", toolCallId: "c", toolName: "t", content: [{ type: "text", text: "small" }], isError: false, timestamp: 2 },
  ];
  assert.equal(capOversizedToolResults(messages, WINDOW), undefined);
});

test("summarizeBounded halves a refused chunk on the same model and never changes model", async () => {
  const seen: string[] = [];
  let refusals = 0;
  const models = {
    async completeSimple(model: Model<Api>, context: TranscriptContext) {
      seen.push(`${model.provider}/${model.id}`);
      const tokens = Math.ceil(JSON.stringify(context.messages).length / 1.2); // very dense text
      if (tokens > WINDOW) {
        refusals++;
        return reply([], "error", 0, OVERFLOW);
      }
      return reply([{ type: "text", text: "## Goal\nok" }], "stop", tokens);
    },
  };
  const messages: Message[] = Array.from({ length: 200 }, (_, i) => ({ role: "user", content: `${i} ${"ç".repeat(10_000)}`, timestamp: i }));
  const out = await summarizeBounded({ models: models as never, model: MODEL, messages, sleep: async () => {} });
  assert.ok(out.chunks > 1);
  assert.ok(refusals > 0);
  assert.deepEqual([...new Set(seen)], ["testprov/gpt-window-test"]);
});

async function importLongThread(fx: ReturnType<typeof fixture>, t: { after(fn: () => unknown): void }) {
  const harness = await openHarness(fx);
  t.after(() => harness.close(BG));
  const conv = await harness.root(BG, {
    agent: { model: { provider: "testprov", modelId: MODEL.id }, instructions: "Be precise." },
    init: async (tx, id) => {
      await importLegacyTranscriptToPi(tx, id, null, longThread(), { provider: "testprov", modelId: MODEL.id });
    },
  });
  return conv;
}

/** A request of the bounded summarizer (one chunk), not pi's own single request over the whole history. */
const isChunk = (c: Call) => text((c.context.messages as Message[]).at(-1)?.content).includes("<conversation part=");

test("one tool-call group larger than a chunk is cut, so an overflow retry shrinks the request (#1440)", async () => {
  const sizes: number[] = [];
  const models = {
    async completeSimple(_model: Model<Api>, context: TranscriptContext) {
      const chars = JSON.stringify(context.messages).length;
      sizes.push(chars);
      if (chars / 1.2 > WINDOW) return reply([], "error", 0, OVERFLOW); // very dense text
      return reply([{ type: "text", text: "## Goal\nok" }], "stop", Math.ceil(chars / 1.2));
    },
  };
  // One assistant message with 400 tool calls: one summary item of ~800,000 characters, over twice the first chunk.
  const calls = Array.from({ length: 400 }, (_, i) => ({ type: "toolCall" as const, id: `c${i}`, name: "write", arguments: { body: "ç".repeat(1_900) } }));
  const messages: Message[] = [reply(calls, "toolUse", 0)];
  const out = await summarizeBounded({ models: models as never, model: MODEL, messages, sleep: async () => {} });
  assert.equal(out.chunks, 1);
  assert.ok(sizes.length >= 2, "refused at least once");
  for (let i = 1; i < sizes.length; i++) assert.ok(sizes[i]! < sizes[i - 1]!, `each retry is smaller: ${sizes.join(", ")}`);
  assert.ok(sizes.at(-1)! / 1.2 <= WINDOW);
});

test("summarizeBounded checks before every request, retries included, and stops when told to", async () => {
  let requests = 0;
  let checks = 0;
  const models = {
    async completeSimple() {
      requests++;
      return reply([], "error", 0, OVERFLOW);
    },
  };
  const messages: Message[] = Array.from({ length: 20 }, (_, i) => ({ role: "user", content: `${i} ${"x".repeat(10_000)}`, timestamp: i }));
  await assert.rejects(
    summarizeBounded({
      models: models as never, model: MODEL, messages, sleep: async () => {},
      beforeRequest: () => {
        checks++;
        if (requests > 0) throw new Error("limit reached");
      },
    }),
    /limit reached/,
  );
  assert.equal(requests, 1, "the refused chunk is not retried once the check fails");
  assert.equal(checks, 2);
});

test("a bounded summary that hits the output limit declines and never sends pi's whole-history request (#1440)", async (t) => {
  const failures: Array<{ reason: string; message: string }> = [];
  const fx = fixture({ summaryStop: "length", billing: { onCompactionFailed: (ev) => failures.push(ev) } });
  const conv = await importLongThread(fx, t);
  await (await conv.submit({ type: "input", content: "What should we do next about ORDER-7731?" }, BG)).wait(BG).catch(() => {});
  const summaries = fx.calls.filter((c) => c.kind === "summary");
  assert.ok(summaries.length > 0);
  assert.deepEqual(summaries.filter((c) => !isChunk(c)).map((c) => c.tokens), [], "pi's own summarizer never ran");
  assert.ok(failures.length > 0);
  assert.ok(failures.every((f) => f.reason === "summary_failed" && /token limit/.test(f.message)), JSON.stringify(failures));
});

test("a compaction stops at the run's spend limit before its next request, a retry included (#1440)", async (t) => {
  const failures: Array<{ reason: string }> = [];
  let fx!: ReturnType<typeof fixture>;
  // $0.01 of headroom; every summary request is metered at $0.02.
  fx = fixture({
    billing: {
      getSpendLimitUsd: () => 0.01,
      getSpentUsd: () => fx.calls.filter((c) => c.kind === "summary").length * 0.02,
      onCompactionFailed: (ev) => failures.push(ev),
    },
  });
  const conv = await importLongThread(fx, t);
  await (await conv.submit({ type: "input", content: "What should we do next about ORDER-7731?" }, BG)).wait(BG).catch(() => {});
  const summaries = fx.calls.filter((c) => c.kind === "summary");
  // The first chunk is refused as too large, which would retry at half the size: the limit stops it first.
  assert.equal(summaries.length, 1, `one summary request: ${JSON.stringify(summaries.map((c) => [c.tokens, c.overflow]))}`);
  assert.equal(summaries[0]!.overflow, true);
  assert.deepEqual(failures.map((f) => f.reason), ["spend_limit_exceeded"]);
});
