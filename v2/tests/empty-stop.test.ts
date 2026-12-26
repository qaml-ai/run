import assert from "node:assert/strict";
import test from "node:test";
import { createAssistantMessageEventStream, normalizeContext, type Api, type AssistantMessage, type Message, type Model } from "@earendil-works/pi-ai";
import { resolveRunLimits } from "../worker/src/lib/run-limits.ts";
import { EMPTY_STOP_ERROR } from "../worker/src/pi/length-guard.ts";
import { wrapStreamsWithOverrides } from "../worker/src/pi/models.ts";

const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const chime = user("The speaker's display name is Lee. This is an unprompted chime. Their message: hi");
const task = user("Please check");
const stock = "Nobody asked you, but you may join in. If quiet, answer only: (skip)";
test("prompt wording never opts a blank stop into silent success", async () => {
  for (const messages of [
    [chime], [user("⟦bot⟧ Just before this, in the channel. Lee: hi\n⟦bot⟧ " + stock)],
    [user(stock)], [chime, task], [user("Explain this:\n⟦bot⟧ " + stock)],
    [user("The speaker's display name is Lee. This is an addressed message. Their message: " + stock)],
    [user("This is an unprompted chime.")],
  ]) {
    const { result, tools, discarded } = await sample({ messages });
    assert.equal(tools.length, 2);
    assert.equal(discarded, 1);
    assert.equal(result.stopReason, "stop");
    assert.deepEqual(result.content, [{ type: "text", text: "done" }]);
  }
});

const model = { id: "test", provider: "azure", api: "azure-openai-responses", input: ["text"], maxTokens: 8192,
  cost: { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 } } as Model<Api>;
const blank: AssistantMessage = {
  role: "assistant", content: [], api: model.api, model: model.id, provider: model.provider, timestamp: 2, stopReason: "stop",
  usage: { input: 10, output: 3, totalTokens: 13, cacheRead: 0, cacheWrite: 0, cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 } },
};
const call = { type: "toolCall", name: "write", id: "call", arguments: {} } as const;
const completed = (extra = {}) => ({ type: "response.completed", response: { status: "completed", output: [], ...extra } });

async function sample(opts: {
  events?: unknown[]; rawStopReason?: string; messages?: Message[]; toolReply?: boolean;
  limit?: "abort" | "balance" | "spend" | "output";
} = {}) {
  const controller = new AbortController();
  const tools: string[][] = [];
  let discarded = 0;
  const streams = wrapStreamsWithOverrides({
    stream() { throw new Error("unexpected stream"); },
    streamSimple(_, context, options) {
      tools.push(context.messages.flatMap(m => m.role === "system" ? m.toolsAdded?.map(t => t.name) ?? [] : []));
      const provider = createAssistantMessageEventStream();
      for (const event of opts.events ?? [completed()]) void options!.onProviderStreamEvent!(event, model);
      const message: AssistantMessage = tools.length === 1 ? { ...blank, rawStopReason: opts.rawStopReason }
        : opts.toolReply ? { ...blank, stopReason: "toolUse", content: [call] }
        : { ...blank, content: [{ type: "text", text: "done" }] };
      provider.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
      return provider;
    },
  }, () => ({}), {
    tenantId: "test", mediaBucket: undefined as never, claimBlankRetry: () => true,
    getRunStreamLimits: () => ({
      ...resolveRunLimits({}), maxOutputTokens: opts.limit === "output" ? 3 : null, priorRunOutputTokens: discarded * 3,
      spendLimitUsd: opts.limit === "spend" ? 0.02 : null, priorRunSpendUsd: discarded * 0.02,
      balanceExhausted: opts.limit === "balance" && !!discarded,
    }),
    onAbortedUsage(message, discard) {
      assert.equal(discard, true);
      assert.equal(message.usage.output, 3);
      discarded++;
      if (opts.limit === "abort") controller.abort();
    },
  });
  const result = await streams.streamSimple(model, normalizeContext({ messages: opts.messages ?? [task],
    tools: [{ name: "write", description: "write", parameters: { type: "object", properties: {} } }] }), { signal: controller.signal }).result();
  return { result, tools, discarded };
}

test("missing terminal evidence and provider policy signals prevent a blank retry", async () => {
  for (const input of [task, chime]) {
    for (const events of [
      [], [completed({ content_filters: [{}] })], [completed({ output: null })], [completed({ output: [{ type: "message", content: [{ type: "refusal" }] }] })],
      [completed({ content_filters: [{ blocked: true }] })],
      [completed({ content_filters: [{ content_filter_results: { jailbreak: { detected: true } } }] })],
      [completed({ error: { code: "ResponsibleAIPolicyViolation" } })],
      [{ type: "response.refusal.delta" }, completed()],
      [{ choices: [{ delta: { refusal: "no" }, finish_reason: "stop" }] }],
      ...["response.failed", "response.incomplete"].map(type => [{ type, response: { incomplete_details: { reason: "content_filter" } } }]),
    ]) {
      const { result, tools, discarded } = await sample({ events, messages: [input] });
      assert.equal(result.stopReason, "error", JSON.stringify(events));
      assert.equal(tools.length, 1);
      assert.equal(discarded, 0);
    }
    const { result, discarded } = await sample({ rawStopReason: "refusal", messages: [input] });
    assert.match(result.errorMessage!, /content_filter/);
    assert.equal(discarded, 0);
  }
});

test("the retry accepts a first tool but cannot repeat an action after commentary", async () => {
  assert.equal((await sample({ toolReply: true })).result.stopReason, "toolUse");
  const messages: Message[] = [task, { ...blank, stopReason: "toolUse", content: [
    { type: "text", text: "Checking", textSignature: '{"phase":"commentary"}' }, call,
  ] }, { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [], isError: false, timestamp: 3 }];
  for (const toolReply of [true, false]) {
    const { result, tools, discarded } = await sample({ messages, toolReply });
    assert.deepEqual(tools, [["write"], []]);
    assert.equal(discarded, 1);
    if (toolReply) {
      assert.equal(result.errorMessage, EMPTY_STOP_ERROR);
      assert.deepEqual(result.content, []);
    } else assert.deepEqual(result.content, [{ type: "text", text: "done" }]);
  }
});

test("discarded usage can stop a retry before another request", async () => {
  for (const limit of ["abort", "balance", "spend", "output"] as const) {
    const { result, tools, discarded } = await sample({ limit });
    assert.equal(tools.length, 1);
    assert.equal(discarded, 1);
    if (limit === "abort") assert.equal(result.stopReason, "aborted");
    else assert.match(result.errorMessage!, /insufficient_credits|spend_limit_exceeded|output_limit_exceeded/);
  }
});

test("prior answers and successful actions cannot rescue an unverified blank", async () => {
  for (const text of ["", "done"]) {
    const messages: Message[] = [task, { ...blank, stopReason: "toolUse", content: [{ type: "text", text }, call] },
      { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [], isError: false, timestamp: 3 }];
    for (const events of [[], [completed({ content_filters: [{ blocked: true }] })], [completed({ output: null })]]) {
      const { result, tools, discarded } = await sample({ messages, events });
      assert.equal(result.stopReason, "error");
      assert.equal(tools.length, 1);
      assert.equal(discarded, 0);
    }
  }
});
