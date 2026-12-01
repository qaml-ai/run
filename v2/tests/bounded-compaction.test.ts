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
  CompactionEntry,
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  MemoryStorage,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import {
  capOversizedToolResults,
  fitsSingleSummaryRequest,
  summarizeBounded,
  toolResultCharCap,
} from "../worker/src/pi/bounded-compaction.ts";
import { createCamelRunBillingExtension } from "../worker/src/pi/extensions.ts";
import { importLegacyTranscriptToPi } from "../worker/src/pi/migrate.ts";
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

function fixture() {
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
    if (kind !== "generation") return reply([{ type: "text", text: `## Goal\nSummary #${calls.length} keeps ORDER-7731.` }], "stop", tokens);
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
    async execute() {
      // ~300k tokens on the provider's count: larger than the whole window.
      return { output: [{ type: "text", text: `ROWS-BEGIN ${"row,42,ORDER-7731,shipped;".repeat(24_000)} ROWS-END` }] };
    },
  }) as unknown as ToolRegistration;
  const registry = createRegistry();
  registry.install(defineExtension({ name: "test-tools", tools: [dump] }));
  registry.install(createCamelRunBillingExtension({}));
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
