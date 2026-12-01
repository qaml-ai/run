import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { normalizeContext, type Api, type AssistantMessageEvent, type Model, type ProviderStreams } from "@earendil-works/pi-ai";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import * as openAICompletions from "@earendil-works/pi-ai/api/openai-completions";
import {
  ORIGIN_UNREACHABLE_RETRIES,
  isOriginUnreachableError,
  wrapStreamsWithOverrides,
} from "../worker/src/pi/models.ts";

const realFetch = globalThis.fetch;
const realWarn = console.warn;
afterEach(() => {
  globalThis.fetch = realFetch;
  console.warn = realWarn;
});

function sse(text: string): Response {
  const chunks = [
    { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text } }] },
    {
      id: "c1",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    },
  ];
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** What Cloudflare answers when it cannot reach the provider's origin. */
function cloudflareError(status: 522 | 523): Response {
  return new Response(`error code: ${status}`, { status, headers: { "content-type": "text/plain" } });
}

function stub(responses: Array<() => Response>): { calls: number } {
  const state = { calls: 0 };
  globalThis.fetch = (async () => {
    const next = responses[Math.min(state.calls, responses.length - 1)]!;
    state.calls++;
    return next();
  }) as typeof fetch;
  return state;
}

const MODEL: Model<Api> = {
  id: "openai/gpt-6-luna",
  name: "gpt-6-luna",
  api: "openai-completions",
  provider: "openrouter",
  baseUrl: "https://openrouter.ai/api/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 400_000,
  maxTokens: 8192,
};

async function collect(signal?: AbortSignal) {
  const streams = wrapStreamsWithOverrides(
    openAICompletions as unknown as ProviderStreams,
    () => ({ apiKey: "test-key" }),
    { tenantId: "t1", mediaBucket: undefined as never },
  );
  const ctx = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });
  const stream = streams.streamSimple(MODEL, ctx, { maxRetries: 0, ...(signal ? { signal } : {}) });
  const events: AssistantMessageEvent[] = [];
  for await (const ev of stream) events.push(ev);
  return { events, result: await stream.result() };
}

test("only the status forms of 522/523 count as origin unreachable, and pi-ai does not retry them itself", () => {
  for (const msg of [
    "Azure OpenAI API error (522): 522 error code: 522",
    "522 error code: 522",
    "523: error code: 523",
    "error code: 522",
  ]) {
    assert.equal(isOriginUnreachableError(msg), true, msg);
    // The gap this closes: if pi-ai ever retries these itself, the wrapper retry is redundant and can go.
    assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage: msg } as never), false, msg);
  }
  for (const msg of [
    "Azure OpenAI API error (520): 520 error code: 520",
    "402: This request requires more credits, or fewer max_tokens. You requested up to 522 tokens",
    "Prompt tokens limit exceeded: 15220 > 3610",
    "Response incomplete: content_filter",
    "",
    undefined,
  ]) {
    assert.equal(isOriginUnreachableError(msg), false, String(msg));
  }
});

test("a 522 before any output is retried on the same model and provider, and the answer is billed once", async () => {
  const logged: string[] = [];
  console.warn = (msg: unknown) => void logged.push(String(msg));
  const state = stub([() => cloudflareError(522), () => sse("answer")]);
  const { events, result } = await collect();
  assert.equal(state.calls, 2);
  assert.equal(result.stopReason, "stop");
  assert.equal(result.usage.input, 5);
  assert.equal(events.some((e) => e.type === "error"), false);
  assert.equal(events.filter((e) => e.type === "start").length, 1, "the preamble is emitted once");
  assert.equal(events.filter((e) => e.type === "done").length, 1, "one terminal message: usage counted once");
  assert.ok(logged.some((l) => l.includes("model_stream_error") && l.includes('"willRetry":true')));
});

test("a 522 that persists fails the call with the provider's error after a bounded number of retries", async () => {
  console.warn = () => {};
  const state = stub([() => cloudflareError(522)]);
  const { result } = await collect();
  assert.equal(state.calls, 1 + ORIGIN_UNREACHABLE_RETRIES);
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage ?? "", /522/);
});

test("an abort during the retry backoff ends the call without another request", async () => {
  console.warn = () => {};
  const controller = new AbortController();
  const state = stub([() => {
    setTimeout(() => controller.abort(), 10);
    return cloudflareError(523);
  }, () => sse("too late")]);
  const { result } = await collect(controller.signal);
  assert.equal(state.calls, 1);
  assert.equal(result.stopReason, "aborted");
});
