import assert from "node:assert/strict";
import test from "node:test";
import { normalizeContext, type Api, type Message, type Model, type ProviderStreams } from "@earendil-works/pi-ai";
import * as anthropic from "@earendil-works/pi-ai/api/anthropic-messages";
import * as azure from "@earendil-works/pi-ai/api/azure-openai-responses";
import * as google from "@earendil-works/pi-ai/api/google-generative-ai";
import * as codex from "@earendil-works/pi-ai/api/openai-codex-responses";
import * as chat from "@earendil-works/pi-ai/api/openai-completions";
import * as responses from "@earendil-works/pi-ai/api/openai-responses";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { normalizeError } from "../worker/src/observability/error-normalizer.ts";
import { isEmptyAtOutputLimit, lengthContinuationMessage } from "../worker/src/pi/length-guard.ts";
import { createProviderRequestHook, isPoisonedImageError, isRetryableWithoutImagesError, responseCost, wrapStreamsWithOverrides } from "../worker/src/pi/models.ts";
import { classifyProviderError } from "../worker/src/pi/provider-errors.ts";

const task: Message = { role: "user", content: "test", timestamp: 1 };
const routes = {
  openai: [responses, "openai-responses", "gpt-6-luna"],
  azure: [azure, "azure-openai-responses", "gpt-6-luna"],
  "openai-codex": [codex, "openai-codex-responses", "gpt-6-luna"],
  deepseek: [chat, "openai-completions", "deepseek-flash"],
  openrouter: [chat, "openai-completions", "test/model"],
  anthropic: [anthropic, "anthropic-messages", "claude-sonnet-5-5"],
  "amazon-bedrock": [anthropic, "anthropic-messages", "claude-sonnet-5-5"],
  gemini: [google, "google-generative-ai", "gemini-2.5-flash-lite"],
} as const;
type Route = keyof typeof routes;
type Frame = Record<string, unknown>;

// Exercise the installed adapters (including Codex's SSE normalization) with an in-memory transport.
async function replay(provider: Route, frames: Frame[], messages: Message[] = [task]) {
  const [adapter, api, id] = routes[provider];
  const model: Model<Api> = {
    provider, api, id, name: id, baseUrl: "https://fixture.invalid/v1", input: ["text"],
    reasoning: true, contextWindow: 128000, maxTokens: 8192,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  };
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } };
  const streams = wrapStreamsWithOverrides(adapter as unknown as ProviderStreams,
    () => ({ apiKey: `fixture.${btoa(JSON.stringify(claims))}.fixture`, baseUrl: model.baseUrl }),
    { tenantId: "test", mediaBucket: undefined as never });
  const bodies: string[] = [];
  const hook = createProviderRequestHook();
  const stream = streams.streamSimple(model, normalizeContext({ messages }), {
    onPayload: async (payload, model) => {
      const result = await hook({ payload, model } as never, {} as never, {} as never);
      return result && "payload" in result ? result.payload : payload;
    },
    transport: "sse", reasoning: "high", maxRetries: 0,
    fetch: async (_url, init) => {
      bodies.push(String(init?.body));
      const body = frames.map((frame) =>
        (frame.type ? `event: ${frame.type}\n` : "") + `data: ${JSON.stringify(frame)}\n\n`).join("");
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const events = [];
  for await (const event of stream) events.push(event.type);
  const message = await stream.result();
  assert.equal(bodies.length, 1, message.errorMessage);
  assert.equal(events.at(-1), message.stopReason === "error" ? "error" : "done");
  return { message, body: bodies[0]! };
}

function wire(provider: Route, end: "length" | "stop" | "blocked" | "drop"): Frame[] {
  const drop = end === "drop";
  if (provider === "anthropic" || provider === "amazon-bedrock") {
    const stop_reason = end === "length" ? "max_tokens" : end === "blocked" ? "refusal" : "end_turn";
    return [
      { type: "message_start", message: { id: "msg", role: "assistant", content: [], usage: { input_tokens: 3, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: "opaque" } },
      { type: "content_block_stop", index: 0 },
      ...drop ? [] : [
        { type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 80, output_tokens_details: { thinking_tokens: 80 } } },
        { type: "message_stop" },
      ],
    ];
  }
  if (provider === "gemini") {
    const finishReason = end === "length" ? "MAX_TOKENS" : end === "blocked" ? "SAFETY" : "STOP";
    return [{ candidates: [{ content: { role: "model", parts: [{ thought: true, text: "hidden", thoughtSignature: "b3BhcXVl" }] },
      ...drop ? {} : { finishReason } }], usageMetadata: { promptTokenCount: 3, thoughtsTokenCount: 80, totalTokenCount: 83 } }];
  }
  if (provider === "openrouter" || provider === "deepseek") {
    const finish_reason = end === "blocked" ? "content_filter" : end;
    return [{ id: "gen-1", choices: [{ index: 0, delta: { reasoning_content: "hidden", content: "  " },
      ...drop ? {} : { finish_reason } }], usage: { prompt_tokens: 3, completion_tokens: 80,
      completion_tokens_details: { reasoning_tokens: 80 }, total_tokens: 83, cost: 0.123, is_byok: false } }];
  }
  const status = end === "stop" ? "completed" : "incomplete";
  return [
    { type: "response.output_item.done", output_index: 0, item: { id: "rs_1", type: "reasoning", summary: [], encrypted_content: "opaque" } },
    ...drop ? [] : [{ type: `response.${status}`, response: { status, output: [],
      incomplete_details: end === "stop" ? null : { reason: end === "length" ? "max_output_tokens" : "content_filter" },
      usage: { input_tokens: 3, output_tokens: 80, output_tokens_details: { reasoning_tokens: 80 }, total_tokens: 83 } } }],
  ];
}

for (const provider of Object.keys(routes) as Route[]) {
  test(`${provider}: thinking-only length, natural stop, policy block and EOF`, async () => {
    const { message } = await replay(provider, wire(provider, "length"));
    assert.ok(isEmptyAtOutputLimit(message), message.errorMessage ?? message.stopReason);
    assert.deepEqual([message.usage.output, message.usage.reasoning], [80, 80]);
    if (provider === "openrouter") assert.deepEqual(responseCost("openrouter/test/model", message), { costUsd: 0.123, costSource: "openrouter" });
    for (const end of ["stop", "blocked", "drop"] as const) {
      const { message: failed } = await replay(provider, wire(provider, end));
      assert.equal(failed.stopReason, "error", end);
      if (end === "stop") assert.match(failed.errorMessage!, /without producing an answer/);
      if (end === "blocked") assert.equal(classifyProviderError(failed.errorMessage), "content_filter", failed.errorMessage);
      if (end === "drop") assert.match(failed.errorMessage!, /without|before a terminal|before message_stop/i);
    }
  });
}

test("Azure exposes a blocked completion without copying free text or arbitrary filter fields", async () => {
  const { message } = await replay("azure", [{ type: "response.failed", response: {
    id: "resp_filtered", status: "failed", error: null, instructions: "private instructions", input: "private prompt",
    output: [{ type: "message", status: "incomplete", content: [{ text: "private output" }] }],
    content_filters: [
      { source_type: "prompt", blocked: false, content_filter_results: { hate: { filtered: false, severity: "safe" } } },
      { source_type: "completion", blocked: true, content_filter_results: {
        violence: { filtered: true, severity: "high", details: "private content" },
        private_category: { filtered: true }, sexual: { severity: "private_severity" },
      } },
      { source_type: "private_source", blocked: "private", content_filter_results: null },
    ],
    usage: { input_tokens: 42, output_tokens: 7 },
  } }]);
  assert.equal(message.stopReason, "error");
  assert.deepEqual([message.usage.input, message.usage.output], [42, 7]);
  const detail = message.errorMessage!;
  assert.equal(classifyProviderError(detail), "content_filter", detail);
  const cause = normalizeError({ source: "model", code: "model_error", message: detail });
  assert.deepEqual([cause.category, cause.providerError, cause.retryable], ["content_filter", "content_filter", false]);
  assert.ok(isPoisonedImageError(detail));
  assert.ok(isRetryableWithoutImagesError(detail));
  assert.match(detail, /response resp_filtered, status failed, 1 output items/);
  assert.match(detail, /incomplete/);
  assert.match(detail, /completion.*blocked=true.*violence.*filtered=true.*severity=high/);
  assert.match(detail, /prompt.*blocked=false/);
  assert.doesNotMatch(detail, /unknown error|private/i);
});

test("Azure filter reasons and policy error codes are safe on both Responses terminal events", async () => {
  for (const status of ["incomplete", "failed"]) {
    const { message } = await replay("azure", [{ type: `response.${status}`, response: {
      id: "resp_policy", status, output: [],
      ...(status === "incomplete" ? { incomplete_details: { reason: "content_filter" } }
        : { error: { code: "content_filter", type: "invalid_request_error", message: "private prompt" } }),
    } }]);
    assert.equal(message.stopReason, "error");
    assert.equal(classifyProviderError(message.errorMessage), "content_filter");
    assert.match(message.errorMessage!, /response resp_policy, status/);
    assert.match(message.errorMessage!, status === "incomplete" ? /reason=content_filter/ : /code=content_filter.*type=invalid_request_error/);
    assert.doesNotMatch(message.errorMessage!, /private/);
  }
});

test("Azure annotations and an incomplete output item alone do not imply a policy block", async () => {
  const { message } = await replay("azure", [{ type: "response.failed", response: {
    id: "resp_other", status: "failed", output: [{ status: "incomplete" }],
    error: { code: "server_error", type: "server_error", message: "private text" },
    content_filters: [{ source_type: "prompt", blocked: false, content_filter_results: {
      jailbreak: { filtered: false, detected: true },
    } }],
  } }]);
  assert.equal(classifyProviderError(message.errorMessage), undefined);
  assert.equal(isPoisonedImageError(message.errorMessage), false);
  assert.ok(isRetryableAssistantError(message));
  assert.match(message.errorMessage!, /code=server_error/);
  assert.doesNotMatch(message.errorMessage!, /private/);
});

test("Azure error sanitization preserves overflow and policy handling without leaking the provider message", async () => {
  const failed = async (description: string) => (await replay("azure", [{ type: "response.failed", response: {
    id: "resp_bad", status: "failed", output: [],
    error: { code: "invalid_request_error", message: description + " private prompt" },
  } }])).message;
  const overflow = await failed("Your input exceeds the context window.");
  assert.ok(isContextOverflow(overflow));
  assert.equal(isRetryableWithoutImagesError(overflow.errorMessage), false);
  assert.equal(classifyProviderError(overflow.errorMessage), "context_length");
  const policy = await failed("The prompt triggered the content management policy.");
  assert.equal(classifyProviderError(policy.errorMessage), "content_filter");
  assert.doesNotMatch(overflow.errorMessage! + policy.errorMessage!, /private/);
});

test("Azure filtered flags alone identify a block and token counts never request a retry", async () => {
  for (const filtered of [false, true]) {
    const { message } = await replay("azure", [{ type: "response.failed", response: {
      id: "resp_flags", status: "failed", output: [], usage: { input_tokens: 33, output_tokens: 429 },
      content_filters: [{ source_type: "completion", content_filter_results: { violence: { filtered } } }],
    } }]);
    assert.equal(classifyProviderError(message.errorMessage), filtered ? "content_filter" : undefined);
    assert.equal(isRetryableAssistantError(message), false);
    assert.equal(message.usage.output, 429);
  }
});

test("Responses and Gemini continuation requests discard signed thinking after transcript reload", async () => {
  for (const provider of ["openai", "gemini"] as const) {
    const { message } = await replay(provider, wire(provider, "length"));
    const messages: Message[] = [task, message, { ...task, content: lengthContinuationMessage(1, 2) }];
    const send = async (history: Message[]) => (await replay(provider, wire(provider, "stop"), history)).body;
    const body = await send(messages);
    assert.match(body, /Continuation 1/);
    assert.doesNotMatch(body, /opaque|rs_1|hidden|b3BhcXVl/);
    assert.equal(body, await send(JSON.parse(JSON.stringify(messages))));
    assert.match(body, provider === "openai" ? /"effort":"medium"/ : /"thinkingBudget":6144/);
  }
});

test("Gemini prompt blocks and non-safety policy finishes are errors", async () => {
  for (const frame of [{ promptFeedback: { blockReason: "BLOCKLIST" } },
    { candidates: [{ finishReason: "RECITATION" }] }, { candidates: [{ finishReason: "PROHIBITED_CONTENT" }] }]) {
    const { message } = await replay("gemini", [frame]);
    assert.equal(message.stopReason, "error");
    assert.equal(classifyProviderError(message.errorMessage), "content_filter", message.errorMessage);
  }
});

test("a truncated tool call is never handed to the tool loop or accepted as an answer", async () => {
  const delta = { content: "Checking", tool_calls: [{ index: 0, id: "call", type: "function", function: { name: "lookup", arguments: '{"key":' } }] };
  const { message } = await replay("openrouter", [{ choices: [{ index: 0, finish_reason: "length", delta }] }]);
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage!, /output token limit during a tool call/);
});

test("Chat refusal outside text is classified without retaining the refusal delta", async () => {
  const { message } = await replay("deepseek", [{ choices: [{ index: 0, finish_reason: "stop", delta: { refusal: "private" } }] }]);
  assert.equal(message.stopReason, "error");
  assert.equal(classifyProviderError(message.errorMessage), "content_filter");
  assert.doesNotMatch(message.errorMessage!, /private/);
});

test("Anthropic overloaded after thinking stays a provider error", async () => {
  const frames = wire("anthropic", "drop");
  frames.push({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } });
  const { message } = await replay("anthropic", frames);
  assert.equal(message.stopReason, "error");
  assert.equal(classifyProviderError(message.errorMessage), "rate_limited", message.errorMessage);
});

test("OpenRouter normalized length survives native MAX_TOKENS, a malformed upstream stop stays an error", async () => {
  const { message: length } = await replay("openrouter", [
    { choices: [{ index: 0, finish_reason: "length", native_finish_reason: "MAX_TOKENS", delta: {} }] },
  ]);
  assert.equal(length.stopReason, "length");

  // pi-ai flags malformed native stops only without visible output. Make an empty stop legitimate
  // so the ordinary empty-turn guard cannot produce a false positive.
  const { message: call } = await replay("openrouter", [{ choices: [{ index: 0, finish_reason: "tool_calls",
    delta: { tool_calls: [{ index: 0, id: "call", type: "function", function: { name: "lookup", arguments: "{}" } }] },
  }] }]);
  assert.equal(call.stopReason, "toolUse");
  const history: Message[] = [task, call, {
    role: "toolResult", toolCallId: "call", toolName: "lookup", content: [], isError: false, timestamp: 2,
  }];
  const stop = (native_finish_reason: string) => replay("openrouter", [
    { choices: [{ index: 0, finish_reason: "stop", native_finish_reason, delta: {} }] },
  ], history);
  assert.equal((await stop("end_turn")).message.stopReason, "stop");
  const { message } = await stop("MALFORMED_RESPONSE");
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage!, /native_finish_reason: MALFORMED_RESPONSE/);
});

test("recorded inference disables OpenRouter web plugins without changing ordinary calls", async () => {
  for (const recorded of [false, true]) {
    const hook = createProviderRequestHook({ recorded });
    const result = await hook({ model: { provider: "openrouter" }, payload: {} } as never, {} as never, {} as never);
    assert.ok(result && "payload" in result);
    assert.deepEqual(result.payload, {
      provider: { data_collection: "deny" },
      ...(recorded && { plugins: [{ id: "web", enabled: false }] }),
    });
  }
});
