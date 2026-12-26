import assert from "node:assert/strict";
import test from "node:test";
import { resolveRunLimits } from "../worker/src/lib/run-limits.ts";
import { normalizeContext, type Api, type Message, type Model, type ProviderStreams } from "@earendil-works/pi-ai";
import * as anthropic from "@earendil-works/pi-ai/api/anthropic-messages";
import * as azure from "@earendil-works/pi-ai/api/azure-openai-responses";
import * as google from "@earendil-works/pi-ai/api/google-generative-ai";
import * as codex from "@earendil-works/pi-ai/api/openai-codex-responses";
import * as chat from "@earendil-works/pi-ai/api/openai-completions";
import * as responses from "@earendil-works/pi-ai/api/openai-responses";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { sanitizeAnalyticsError } from "../worker/src/analytics.ts";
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
async function replay(provider: Route, frames: Frame[], messages: Message[] = [task], meteredCalls?: number) {
  const [adapter, api, id] = routes[provider];
  const model: Model<Api> = {
    provider, api, id, name: id, baseUrl: "https://fixture.invalid/v1", input: ["text"],
    reasoning: true, contextWindow: 128000, maxTokens: 8192,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  };
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } };
  let discarded = 0;
  const streams = wrapStreamsWithOverrides(adapter as unknown as ProviderStreams,
    () => ({ apiKey: `fixture.${btoa(JSON.stringify(claims))}.fixture`, baseUrl: model.baseUrl }),
    { tenantId: "test", mediaBucket: undefined as never, ...meteredCalls !== undefined && {
      claimBlankRetry: () => true,
      getRunStreamLimits: () => ({ ...resolveRunLimits({}), spendLimitUsd: null, priorRunSpendUsd: 0, priorRunOutputTokens: 0 }),
      onAbortedUsage: () => { discarded++; },
    } });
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
  assert.equal(bodies.length, meteredCalls ?? 1, message.errorMessage);
  assert.equal(discarded, (meteredCalls ?? 1) - 1);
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

test("Azure detects policy signals across all filter entries, including nested verdicts", async () => {
  for (const [name, result] of Object.entries({
    jailbreak: { filtered: false, detected: true, action: "annotate" },
    indirect_attack: { detected: true },
    protected_material_text: { detected: true },
    protected_material_code: { detected: true, citation: { URL: "private citation" } },
    profanity: { detected: true },
    task_adherence: { detected: true },
    ungrounded_material: { detected: true },
    ungroundedness: { detected: true },
    custom_blocklists: { details: [{ id: "private list", filtered: true }] },
    custom_topics: { details: [{ id: "private topic", detected: true }] },
    personally_identifiable_information: { sub_categories: [{ sub_category: "private name", detected: true }] },
  })) {
    const { message } = await replay("azure", [{ type: "response.failed", response: {
      id: "resp_detect", status: "failed", error: null, output: [{ type: "reasoning", status: "completed" }],
      content_filters: [
        { source_type: "prompt", blocked: false, content_filter_results: { hate: { filtered: false, severity: "safe" } } },
        { source_type: "completion", blocked: false, content_filter_results: { [name]: result } },
      ],
    } }]);
    const detail = message.errorMessage!;
    assert.equal(classifyProviderError(detail), "content_filter", name + " " + detail);
    assert.match(detail, new RegExp(`source=completion.*${name} .*(detected|filtered)=true`));
    if (name === "jailbreak") assert.match(detail, /filtered=false detected=true action=annotate/);
    assert.match(detail, /source=prompt, blocked=false/);
    assert.doesNotMatch(detail, /private/);
    assert.equal(isRetryableAssistantError(message), false);
  }
});

test("Azure reports safe structure and counts without turning negative detections or token counts into retries", async () => {
  const { message } = await replay("azure", [{ type: "response.failed", response: {
    id: "resp_blank", status: "failed", error: null, instructions: "private instructions", input: "private prompt",
    output: [
      { type: "reasoning", status: "completed", summary: ["private summary"], encrypted_content: "private reasoning" },
      { type: "message", status: "incomplete", content: [{ type: "output_text", text: "private output" }] },
      { type: "function_call", status: "failed", name: "private tool", arguments: "private args" },
    ],
    usage: { input_tokens: 503, output_tokens: 429, total_tokens: 932,
      input_tokens_details: { cached_tokens: 401 }, output_tokens_details: { reasoning_tokens: 402 } },
    content_filters: [{ source_type: "prompt", blocked: false, content_filter_results: {
      jailbreak: { filtered: false, detected: false, action: "private action" },
      violence: { filtered: false, severity: "safe" },
    } }],
  } }]);
  const detail = message.errorMessage!;
  assert.match(detail, /^Unknown error .*output=\[reasoning:completed,message:incomplete,function_call:failed\]/);
  assert.match(detail, /output_text/);
  assert.match(detail, /input=503t.*output=429t.*total=932t.*cached=401t.*reasoning=402t/);
  assert.match(detail, /jailbreak filtered=false detected=false/);
  assert.doesNotMatch(detail, /private/);
  assert.equal(classifyProviderError(detail), undefined);
  assert.equal(isPoisonedImageError(detail), false);
  assert.equal(isRetryableAssistantError(message), false);
  assert.equal(normalizeError({ source: "model", code: "model_error", message: detail }).category, "provider_error");
});

test("Azure failed and incomplete output refusals are policy errors, even when Pi sees a length stop", async () => {
  for (const item of [
    { type: "message", status: "incomplete", content: [{ type: "refusal", refusal: "private refusal" }] },
    { type: "message", status: "content_filter" },
    { type: "refusal", status: "failed", refusal: "private refusal" },
  ]) {
    for (const status of ["failed", "incomplete"]) {
      const { message } = await replay("azure", [{ type: `response.${status}`, response: {
        status, output: [item], incomplete_details: status === "failed" ? null : { reason: "max_output_tokens" },
      } }]);
      assert.equal(message.stopReason, "error");
      assert.equal(classifyProviderError(message.errorMessage), "content_filter", message.errorMessage);
      assert.match(message.errorMessage!, /refusal|message:content_filter/);
      assert.doesNotMatch(message.errorMessage!, /private/);
    }
  }
});

test("Azure error metadata is allowlisted and normal provider errors retain their classification", async () => {
  for (const [code, kind, retry] of [
    ["server_error", undefined, true], ["rate_limit_exceeded", "rate_limited", true],
    ["timeout", undefined, true], ["invalid_api_key", "auth", false],
  ] as const) {
    const { message } = await replay("azure", [{ type: "response.failed", response: {
      id: "private_id", status: "failed", output: [{ type: "private_type", status: "private_status" }],
      error: { code, type: "invalid_request_error", param: "input", message: "private message" },
      content_filters: [{ source: "prompt", blocked: false, content_filter_results: {
        jailbreak: { detected: false }, private_key: { severity: "private_severity" },
      } }],
    } }]);
    assert.match(message.errorMessage!, new RegExp(`code=${code}.*type=invalid_request_error.*param=input`));
    assert.doesNotMatch(message.errorMessage!, /private/);
    assert.equal(classifyProviderError(message.errorMessage), kind);
    assert.equal(isRetryableAssistantError(message), retry);
    assert.equal(isPoisonedImageError(message.errorMessage), false);
    assert.equal(isRetryableWithoutImagesError(message.errorMessage), false);
  }
});

test("an explicit Azure block takes precedence over a conflicting retryable code", async () => {
  for (const code of ["server_error", "rate_limit_exceeded", "timeout"]) {
    const { message } = await replay("azure", [{ type: "response.failed", response: {
      status: "failed", error: { code, message: "private detail" },
      content_filters: [{ source_type: "prompt", blocked: true }],
    } }]);
    assert.equal(classifyProviderError(message.errorMessage), "content_filter");
    assert.match(message.errorMessage!, /source=prompt, blocked=true/);
    assert.equal(isRetryableAssistantError(message), false);
  }
});

test("Azure completed answers keep detection annotations out of the error path", async () => {
  const item = { type: "message", id: "m", role: "assistant", status: "completed",
    content: [{ type: "refusal", refusal: "I can offer a preview." }] };
  const { message } = await replay("azure", [
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { status: "completed", output: [item],
      content_filters: [{ source: "prompt", blocked: false, content_filter_results: { jailbreak: { detected: true } } }] } },
  ]);
  assert.equal(message.stopReason, "stop");
  assert.match(JSON.stringify(message.content), /I can offer a preview/);
  assert.equal(message.errorMessage, undefined);
});

test("Azure keeps late filter hits ahead of verbose safe annotations and untrusted fields", async () => {
  const safe = { source_type: "prompt", blocked: false, content_filter_results: { hate: { filtered: false, severity: "safe" } } };
  const { message } = await replay("azure", [{ type: "response.failed", response: {
    id: "resp_" + "a".repeat(50), status: "failed", output: Array(100).fill({ type: "reasoning", status: "completed" }),
    error: { code: "private_code", type: "private_type", param: "private_param", message: "private text" },
    content_filters: [...Array(100).fill(safe),
      { source_type: "completion", blocked: true, content_filter_results: { violence: { filtered: true, action: "block" } } },
      { source_type: "completion", blocked: false, content_filter_results: { jailbreak: { detected: true } } },
    ],
  } }]);
  const detail = message.errorMessage!;
  assert.ok(detail.length <= 500);
  assert.match(detail, /violence filtered=true action=block/);
  assert.match(detail, /jailbreak detected=true/);
  assert.match(sanitizeAnalyticsError(detail), /violence.*jailbreak/);
  assert.doesNotMatch(detail, /private/);
});

test("Azure lists every positive category when the detailed verdicts exceed the run error limit", async () => {
  const hits = ["hate", "sexual", "violence", "self_harm", "indirect_attack", "jailbreak", "profanity",
    "protected_material_code", "protected_material_text", "custom_blocklists", "custom_topics", "ungrounded_material"];
  const { message } = await replay("azure", [{ type: "response.incomplete", response: {
    status: "incomplete", output: [], content_filters: hits.map(name => ({
      source_type: "completion", blocked: false, content_filter_results: { [name]: { detected: true, filtered: false } },
    })),
  } }]);
  assert.equal(classifyProviderError(message.errorMessage), "content_filter");
  assert.ok(message.errorMessage!.length <= 500);
  for (const hit of hits) assert.ok(message.errorMessage!.includes(hit), hit);
});

test("Azure reports inner verdicts and numeric evaluation errors without blocklist IDs or messages", async () => {
  const { message } = await replay("azure", [{ type: "response.failed", response: {
    status: "failed", error: { code: "invalid_request_error", param: "private param", innererror: {
      content_filter_result: { custom_blocklists: [{ filtered: true, id: "private list" }] },
    } },
    content_filters: [{ source: "prompt", content_filter_results: { error: { code: 503, message: "private message" } } }],
  } }]);
  assert.equal(classifyProviderError(message.errorMessage), "content_filter");
  assert.match(message.errorMessage!, /custom_blocklists filtered=true.*filterError=E503/);
  assert.doesNotMatch(message.errorMessage!, /private/);
  assert.equal(isRetryableAssistantError(message), false);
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

test("OpenRouter retries only matching clean native stop reasons", async () => {
  for (const [native_finish_reason, calls] of [["end_turn", 2], ["STOP", 2], ["SAFETY", 1], ["unknown", 1]] as const) {
    const { message } = await replay("openrouter", [
      { choices: [{ index: 0, finish_reason: "stop", native_finish_reason, delta: {} }] },
    ], [task], calls);
    assert.equal(message.stopReason, "error");
  }
});

test("Azure retries a blank only with clean completed-event metadata", async () => {
  for (const [calls, metadata] of [
    [2, {}],
    [2, { content_filters: [{ blocked: false, content_filter_results: { hate: { filtered: false, severity: "safe" } } }] }],
    [1, { content_filters: [{ blocked: true }] }],
    [1, { content_filters: [{ content_filter_results: { jailbreak: { detected: true } } }] }],
    [1, { output: [{ type: "message", content: [{ type: "refusal" }] }] }],
  ] as const) {
    const frames = wire("azure", "stop");
    frames.unshift({ type: "response.created", response: { id: "resp_blank", content_filters: null } },
      { type: "response.in_progress", response: { content_filters: null } });
    Object.assign(frames.at(-1)!.response as object, metadata);
    const { message } = await replay("azure", frames, [task], calls);
    assert.equal(message.stopReason, "error", JSON.stringify([metadata, message.rawStopReason, message.errorMessage]));
    assert.equal(message.usage.output, 80);
  }
});
