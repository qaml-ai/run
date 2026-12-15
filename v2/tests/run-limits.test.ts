import assert from "node:assert/strict";
import { test } from "node:test";
import { createAssistantMessageEventStream, normalizeContext, type Api, type Message, type Model, type ToolCall } from "@earendil-works/pi-ai";
import { extractRunLimitsOverride, normalizeRunLimitsConfig, parseAccountSettingsPatch, resolveRunLimits } from "../worker/src/lib/run-limits.ts";
import { classifyStreamGuardError, guardMessage, RunawayOutputGuard } from "../worker/src/pi/runaway-guard.ts";
import { applyEstimatedStreamUsage, estimateContextInputTokens, wrapStreamsWithOverrides } from "../worker/src/pi/models.ts";
import { detectToolCallLoop } from "../worker/src/pi/tool-loop-guard.ts";

test("run defaults inherit by field and explicit null disables a higher default", () => {
  assert.equal(normalizeRunLimitsConfig({}), null);
  assert.equal(extractRunLimitsOverride({ prompt: "hello" }), null);
  const limits = resolveRunLimits({
    tenant: { maxCostUsd: 5, maxTurnOutputTokens: 500 },
    agent: { maxCostUsd: 2, maxOutputTokens: 200 },
    run: extractRunLimitsOverride({ spendLimitUsd: null, maxOutputTokens: null }),
  });
  assert.equal(limits.maxCostUsd, null);
  assert.equal(limits.maxOutputTokens, null);
  assert.equal(limits.maxTurnOutputTokens, 500);
  assert.equal(limits.streamIdleTimeoutSeconds, 300);
  assert.equal(resolveRunLimits({}).maxOutputTokens, null);
  assert.deepEqual(extractRunLimitsOverride({ spendLimitUsd: 0 }), { maxCostUsd: 0 });
  assert.throws(() => normalizeRunLimitsConfig({ maxCostUsd: 0 }), { code: "invalid_spend_limit" });
  assert.throws(() => extractRunLimitsOverride({ maxCostUsd: null, spendLimitUsd: 1 }), { code: "invalid_spend_limit" });
  for (const input of [[], { maxOutputTokens: 1.5 }, { maxIdenticalToolCalls: 1 }, { other: 1 }]) {
    assert.throws(() => normalizeRunLimitsConfig(input), { code: "invalid_request" });
  }
});

function observe(guard: RunawayOutputGuard, delta: string) {
  return guard.observe({ type: "toolcall_delta", delta, contentIndex: 0, partial: {} as never });
}

test("stream guard accounts for prior turns and keeps guard failures out of Pi retries", () => {
  const output = observe(new RunawayOutputGuard({ maxRunOutputTokens: 503, priorRunOutputTokens: 502 }), "12345678");
  assert.equal(classifyStreamGuardError(output?.message)?.code, "output_limit_exceeded");
  assert.doesNotMatch(output!.message, /502|503|504/);
  const spend = observe(new RunawayOutputGuard({
    priorRunSpendUsd: 0.5, spendLimitUsd: 0.50001, outputUsdPerMillionTokens: 10,
  }), "abcd");
  assert.equal(spend?.errorCode, "spend_limit_exceeded");
  const repeated = "ls /workspace/out; ".repeat(350);
  const guard = new RunawayOutputGuard();
  assert.equal(observe(guard, repeated.slice(0, 6143)), null);
  const trip = observe(guard, repeated[6143]!);
  assert.equal(trip?.kind, "repetition_loop");
  assert.equal(trip?.errorCode, "runaway_output");
  assert.equal(trip?.repetition?.spanChars, 6144);
  assert.equal(observe(new RunawayOutputGuard(), "<div>foo</div>".repeat(900)), null);
  assert.equal(observe(new RunawayOutputGuard(), "<div>foo</div>".repeat(2000))?.kind, "repetition_loop");
});

function call(args: ToolCall["arguments"], stopReason: "toolUse" | "aborted" | "error" = "toolUse", id = "read"): Message {
  return {
    role: "assistant", api: "openai-completions", provider: "openai", model: "test", timestamp: 0, stopReason,
    content: [{ type: "toolCall", name: "read", id, arguments: args }],
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

function result(toolCallId: string, text = "ok", isError = false, timestamp = 1): Message {
  return { role: "toolResult", toolCallId, toolName: "read", content: [{ type: "text", text }], isError, timestamp };
}

test("tool rounds ignore key order and internal markers but stop at a new user prompt", () => {
  const a = [call({ path: "a", options: { y: 1, x: 2 } }), result("read")];
  const same = [call({ options: { x: 2, y: 1 }, path: "a" }), result("read")];
  const user = (content: string): Message => ({ role: "user", content, timestamp: 0 });
  assert.equal(detectToolCallLoop([...a, user("[output limit] continue"), ...same], 2)?.kind, "identical");
  assert.equal(detectToolCallLoop([...a, user("again"), ...same], 2), null);
  const rounds = [...a, user("[structured output] retry"), ...same, user("[outcome grader] retry"), ...a];
  assert.equal(detectToolCallLoop(rounds, 4), null);
  for (const [count, tail] of [[4, same], [5, [...same, ...a]]] as const) {
    const match = detectToolCallLoop([...rounds, ...tail], 4);
    assert.ok(match?.kind === "identical");
    assert.equal(match.count, count);
  }
  assert.equal(detectToolCallLoop([...a, ...a, ...a, ...a], null), null);
});

test("identical polls count only consecutive unchanged results, regardless of call ID and timestamp", () => {
  const polls = (...progress: number[]) => progress.flatMap((percent, i) => [
    call({ path: "scan" }, "toolUse", String(i)), result(String(i), percent + "%", false, i),
  ]);
  assert.equal(detectToolCallLoop(polls(6, 9, 11, 15, 18, 24), 4), null);
  assert.equal(detectToolCallLoop(polls(6, 9, 6, 9, 6, 9), 4), null);
  assert.equal(detectToolCallLoop(polls(6, 9, 9, 9), 4), null);
  const match = detectToolCallLoop(polls(6, 9, 9, 9, 9), 4);
  assert.ok(match?.kind === "identical");
  assert.equal(match.count, 4);
});

test("alternating calls must repeat each side's result for three cycles", () => {
  const a = [call({ path: "a" }), result("read", "one")];
  const b = [call({ path: "b" }), result("read", "two")];
  const rounds = [...a, ...b, ...a, ...b, ...a];
  assert.equal(detectToolCallLoop(rounds, 4), null);
  assert.equal(detectToolCallLoop([...rounds, call({ path: "b" }), result("read", "three")], 4), null);
  const cycle = detectToolCallLoop([...rounds, ...b], 4);
  assert.ok(cycle?.kind === "alternating");
  assert.equal(cycle.cycles, 3);
});

test("repeated errors must match both output and error state", () => {
  const read = call({ path: "a" });
  const pair = [read, result("read", "busy", true), read];
  assert.equal(detectToolCallLoop([...pair, result("read", "busy")], 2), null);
  assert.equal(detectToolCallLoop([...pair, result("read", "offline", true)], 2), null);
  assert.equal(detectToolCallLoop([...pair, result("read", "busy", true)], 2)?.kind, "identical");
});

test("parallel results match by call ID even when they finish out of order", () => {
  const pair = call({ path: "a" });
  assert.ok(pair.role === "assistant");
  pair.content.push({ type: "toolCall", name: "read", id: "second", arguments: { path: "b" } });
  const prefix = "x".repeat(8192);
  const rounds = [pair, result("read"), result("second", prefix + "1"), pair, result("second", prefix + "1")];
  assert.equal(detectToolCallLoop(rounds, 2), null);
  assert.equal(detectToolCallLoop([...rounds, result("read")], 2)?.kind, "identical");
  assert.equal(detectToolCallLoop([...rounds.slice(0, -1), result("second", prefix + "2"), result("read")], 2), null);
});

test("flat limits override validated nested fields, including explicit opt-outs", () => {
  assert.deepEqual(extractRunLimitsOverride({ runLimits: {} }), {});
  assert.deepEqual(extractRunLimitsOverride({
    runLimits: { maxCostUsd: 1, maxOutputTokens: 100, maxTurnOutputTokens: 50 },
    spendLimitUsd: 0, maxOutputTokens: null,
  }), { maxCostUsd: 0, maxOutputTokens: null, maxTurnOutputTokens: 50 });
  assert.throws(() => extractRunLimitsOverride({ runLimits: { maxOutputTokens: -1 }, maxOutputTokens: 10 }),
    { code: "invalid_request" });
});

test("caller abort registers settlement synchronously and waits for partial usage", async () => {
  const controller = new AbortController();
  const provider = createAssistantMessageEventStream();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const work: Promise<void>[] = [];
  const order: string[] = [];
  const streams = wrapStreamsWithOverrides({ stream: () => provider, streamSimple: () => provider }, () => ({}), {
    tenantId: "test", mediaBucket: undefined as never,
    onAbortSettling(done) { work.push(done.then(() => { order.push("settled"); })); },
    async onAbortedUsage(message) {
      started.resolve();
      await release.promise;
      order.push("output " + message.usage.output);
    },
  });
  const model = {
    id: "default", provider: "mock", api: "openai-responses", input: ["text"], maxTokens: 8192,
  } as Model<Api>;
  const stream = streams.streamSimple(model, normalizeContext({ messages: [] }), { signal: controller.signal });
  provider.push({ type: "text_delta", delta: "abcdefgh", contentIndex: 0, partial: {} as never });
  for await (const ev of stream) {
    if (ev.type !== "text_delta") continue;
    controller.abort();
    assert.equal(work.length, 1);
    await started.promise;
    assert.deepEqual(order, []);
    release.resolve();
    await Promise.all(work);
  }
  assert.deepEqual(order, ["output 2", "settled"]);
});

test("a queued response.incomplete bills reported tokens before retry and can exhaust the cap", async () => {
  const model = { id: "test", provider: "openai", api: "openai-responses", input: ["text"], maxTokens: 8192,
    cost: { input: 1, output: 4, cacheRead: 1, cacheWrite: 0 } } as Model<Api>;
  let output = 0;
  let requests = 0;
  const streams = wrapStreamsWithOverrides({
    stream: () => { throw new Error("unexpected stream"); },
    streamSimple(_, __, opts) {
      requests++;
      const provider = createAssistantMessageEventStream();
      opts!.signal!.addEventListener("abort", () => {
        void opts!.onProviderStreamEvent!({ type: "response.incomplete", response: {
          id: "resp_partial", usage: { input_tokens: 100, output_tokens: 944, input_tokens_details: { cached_tokens: 50 } },
        } }, model);
      });
      provider.push({ type: "text_delta", delta: "oops".repeat(768), contentIndex: 0, partial: {} as never });
      return provider;
    },
  }, () => ({}), {
    tenantId: "test", mediaBucket: undefined as never,
    getRunStreamLimits: () => ({
      ...resolveRunLimits({}), maxOutputTokens: 900, spendLimitUsd: null, priorRunSpendUsd: 0, priorRunOutputTokens: output,
    }),
    onAbortedUsage(message) {
      assert.equal(message.responseId, "resp_partial");
      assert.deepEqual([message.usage.input, message.usage.cacheRead], [50, 50]);
      output += message.usage.output;
    },
  });
  const result = await streams.streamSimple(model, normalizeContext({ messages: [] })).result();
  assert.match(result.errorMessage!, /^output_limit_exceeded:/);
  assert.equal(output, 944);
  assert.equal(requests, 1);
});

test("tenant, agent, nested run and flat fields resolve independently in increasing priority", () => {
  assert.deepEqual(resolveRunLimits({
    tenant: { maxCostUsd: 9, maxOutputTokens: 100, maxTurnDurationSeconds: 30, maxIdenticalToolCalls: 8 },
    agent: { maxCostUsd: 8, maxOutputTokens: 90, maxIdenticalToolCalls: 5, streamIdleTimeoutSeconds: null },
    run: extractRunLimitsOverride({
      runLimits: { maxCostUsd: 7, maxOutputTokens: 80, maxTurnOutputTokens: 10 },
      spendLimitUsd: 6, maxCostUsd: 6, maxTurnOutputTokens: null,
    }),
  }), {
    maxCostUsd: 6, maxOutputTokens: 80, maxTurnOutputTokens: null, maxTurnDurationSeconds: 30,
    maxIdenticalToolCalls: 5, streamIdleTimeoutSeconds: null,
  });
  assert.throws(() => extractRunLimitsOverride({ spendLimitUsd: 2, maxCostUsd: 3 }), { code: "invalid_spend_limit" });
  for (const value of [-1, Infinity, NaN, "2"]) {
    assert.throws(() => extractRunLimitsOverride({ spendLimitUsd: value }), { code: "invalid_spend_limit" });
  }
});

test("integer limits accept both endpoints and reject values outside each range", () => {
  for (const [key, min, max] of [
    ["maxOutputTokens", 1, 10_000_000], ["maxTurnOutputTokens", 1, 10_000_000],
    ["streamIdleTimeoutSeconds", 1, 3600], ["maxTurnDurationSeconds", 1, 7200], ["maxIdenticalToolCalls", 2, 100],
  ] as const) {
    for (const value of [null, min, max]) {
      const limits = { [key]: value };
      assert.deepEqual(normalizeRunLimitsConfig(limits), limits);
      assert.deepEqual(extractRunLimitsOverride(limits), limits);
    }
    for (const value of [min - 1, min + 0.5, max + 1]) {
      const limits = { [key]: value };
      assert.throws(() => normalizeRunLimitsConfig(limits), { code: "invalid_request" });
      assert.throws(() => extractRunLimitsOverride(limits), { code: "invalid_request" });
    }
  }
});

test("cap raw argument padding without limiting whitespace inside file contents", () => {
  const guard = new RunawayOutputGuard();
  assert.equal(observe(guard, " \t".repeat(2047) + " "), null);
  assert.match(observe(guard, "\n")?.message ?? "", /4096 consecutive whitespace/);
  const bash = new RunawayOutputGuard();
  const delta = (value: string) => bash.observe({
    type: "toolcall_delta", delta: value, contentIndex: 0,
    partial: { content: [{ type: "toolCall", name: "bash" }] } as never,
  });
  assert.equal(delta('{"command":"echo ' + " ".repeat(4094)), null);
  assert.match(delta("  ")?.message ?? "", /4096 consecutive whitespace/);
});

test("interrupted input estimates include named Pi prompt sections", () => {
  const context = normalizeContext({ messages: [{ role: "system", content: "", sections: { instructions: "a".repeat(400) }, timestamp: 0 }] });
  assert.equal(estimateContextInputTokens(context), 100);
});

test("structured tool loops trip at the second tier, including the longest supported period", () => {
  for (const pattern of [
    String.raw`cd /workspace/out\nfor file in *.js; do node "$file" >> results.log; done\n`,
    "function build() {\n  return render(document.querySelector('main'));\n}\n",
    "echo start; ".padEnd(1022, "x") + ";\n",
  ]) {
    assert.ok(pattern.length > 64);
    const guard = new RunawayOutputGuard();
    const args = pattern.repeat(400);
    assert.equal(observe(guard, args.slice(0, 24575)), null);
    const trip = observe(guard, args.slice(24575, 24576));
    assert.equal(trip?.errorCode, "runaway_output");
    assert.equal(trip?.repetition?.period, pattern.length);
  }
});

test("large legitimate tool arguments survive both tiers across uneven chunk boundaries", () => {
  for (const content of [
    "QUJD+/01".repeat(9000), "  \t\n".repeat(18000), '<path d="M0 0 L4 4"/>'.repeat(3500),
    "0,0,0,0,0,0\n".repeat(6000),
    Array.from({ length: 2500 }, (_, i) => `  const value${i} = getValue(${i});\n`).join(""),
  ]) {
    const args = JSON.stringify({ path: "out", content });
    const guard = new RunawayOutputGuard();
    for (let i = 0; i < args.length; i += 713) assert.equal(observe(guard, args.slice(i, i + 713)), null);
  }
});

test("turn, run, catalog and spend trips preserve their distinct non-retryable errors", () => {
  for (const [options, code] of [
    [{ maxTurnOutputTokens: 503 }, "output_limit_exceeded"],
    [{ maxRunOutputTokens: 504, priorRunOutputTokens: 1 }, "output_limit_exceeded"],
    [{ maxOutputTokens: 503 }, "runaway_output"],
    [{ spendLimitUsd: 0.000504, outputUsdPerMillionTokens: 1 }, "spend_limit_exceeded"],
  ] as const) {
    const guard = new RunawayOutputGuard(options);
    assert.equal(observe(guard, "a".repeat(503 * 4)), null);
    const trip = observe(guard, "b");
    assert.equal(trip?.errorCode, code);
    assert.equal(classifyStreamGuardError(trip?.message)?.code, code);
    assert.doesNotMatch(trip!.message, /502|503|504|429/);
  }
  const detail = "50250350429429 tokens at $0.000429";
  assert.doesNotMatch(guardMessage(detail), /502|503|504|429/);
  assert.equal(guardMessage(detail).replaceAll("\u2009", ""), detail);
});

test("interrupted tool calls only count with a matching execution result", () => {
  for (const stopReason of ["error", "aborted"] as const) {
    const first = [call({ path: "a" }), result("read")];
    const partial = call({ path: "a" }, stopReason, "partial");
    assert.equal(detectToolCallLoop([...first, partial], 2), null);
    assert.equal(detectToolCallLoop([...first, partial, result("other")], 2), null);
    assert.equal(detectToolCallLoop([...first, partial, result("partial")], 2)?.kind, "identical");
  }
});

test("account settings validate run limits and preserve explicit clears", () => {
  const runLimits = { maxCostUsd: 2, maxOutputTokens: null };
  assert.deepEqual(parseAccountSettingsPatch({ defaultModel: null, runLimits }), { defaultModel: null, runLimits });
  assert.deepEqual(parseAccountSettingsPatch({ runLimits: null }), { runLimits: null });
  assert.deepEqual(parseAccountSettingsPatch({}), {});
  assert.throws(() => parseAccountSettingsPatch({ runLimits: { maxOutputTokens: -1 } }), { code: "invalid_request" });
});

test("estimated output preserves reported input and only reprices direct providers", () => {
  for (const provider of ["anthropic", "openrouter"]) {
    const msg = call({});
    assert.ok(msg.role === "assistant");
    msg.provider = provider;
    msg.usage.output = 0;
    msg.usage.totalTokens = msg.usage.input;
    const direct = provider === "anthropic";
    if (direct) msg.usage.cost.input = msg.usage.cost.total = 0.00001;
    const model = { provider, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } } as Model<Api>;
    applyEstimatedStreamUsage(msg, 25, normalizeContext({ messages: [] }), model, "gen-1");
    assert.equal(msg.responseId, "gen-1");
    assert.equal(msg.usage.input, 10);
    assert.equal(msg.usage.output, 25);
    assert.equal(msg.usage.totalTokens, 35);
    assert.equal(msg.usage.cost.output, direct ? 0.00005 : 0);
    assert.equal(msg.usage.cost.total, direct ? 0.00001 + 0.00005 : 0);
    assert.equal(msg.usage.cost.totalFromProvider, direct ? false : undefined);
  }
});

test("raw provider pings keep an otherwise silent stream alive until activity stops", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers<void>();
  const model = { id: "default", provider: "mock", api: "openai-responses", input: ["text"], maxTokens: 8192 } as Model<Api>;
  let ping!: () => unknown;
  let signal!: AbortSignal;
  const streams = wrapStreamsWithOverrides({
    stream: () => { throw new Error("unexpected stream"); },
    streamSimple(_, __, opts) {
      signal = opts!.signal!;
      ping = () => opts!.onProviderStreamEvent!({ type: "ping" }, model);
      started.resolve();
      return createAssistantMessageEventStream();
    },
  }, () => ({}), {
    tenantId: "test", mediaBucket: undefined as never,
    getRunStreamLimits: () => ({
      ...resolveRunLimits({}), streamIdleTimeoutSeconds: 1, spendLimitUsd: null, priorRunSpendUsd: 0, priorRunOutputTokens: 0,
    }),
  });
  const stream = streams.streamSimple(model, normalizeContext({ messages: [] }));
  await started.promise;
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(500);
    await ping();
    assert.equal(signal.aborted, false);
  }
  t.mock.timers.tick(1000);
  assert.equal(signal.aborted, true);
  assert.match((await stream.result()).errorMessage!, /^model_stream_stalled:/);
});
