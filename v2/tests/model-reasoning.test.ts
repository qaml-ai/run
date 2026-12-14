import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { normalizeContext, type Api, type AssistantMessageEvent, type Model, type ProviderStreams } from "@earendil-works/pi-ai";
import * as openAICompletions from "@earendil-works/pi-ai/api/openai-completions";
import {
  agentThinkingLevel,
  defaultThinkingLevel,
  isReasoningModel,
  isReasoningRequiredError,
  streamPiModel,
  wasReasoningRetried,
  wrapStreamsWithOverrides,
} from "../worker/src/pi/models.ts";
import { buildBillingUsageEvent } from "../worker/src/pi/extensions.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const MANDATORY = "Reasoning is mandatory for this endpoint and cannot be disabled.";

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

function reasoningError(message = MANDATORY): Response {
  return new Response(JSON.stringify({ error: { message, code: 400 } }), {
    status: 400,
    headers: { "content-type": "application/json" },
  });
}

/** Stubs OpenRouter's chat/completions; each call answers with the next response and records the request body. */
function stubOpenRouter(responses: Array<() => Response>): Array<Record<string, any>> {
  const bodies: Array<Record<string, any>> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://openrouter.ai/api/v1/models")) return Response.json({ data: [] });
    assert.match(url, /^https:\/\/openrouter\.ai\/api\/v1\/chat\/completions/);
    const raw = init?.body ?? (input instanceof Request ? await input.text() : "{}");
    bodies.push(JSON.parse(String(raw)));
    const next = responses[Math.min(bodies.length - 1, responses.length - 1)];
    return next();
  }) as typeof fetch;
  return bodies;
}

const env = { OPENROUTER_API_KEY: "test-openrouter-key" } as never;

async function run(model: string) {
  let text = "";
  let done: { inputTokens: number; outputTokens: number } | undefined;
  for await (const chunk of streamPiModel({
    env,
    tenantId: "t1",
    model,
    messages: [{ role: "user", content: "hi", timestamp: 1 }],
    prefetchedCredentials: { openrouter: null },
  })) {
    if (chunk.type === "text_delta") text += chunk.delta;
    if (chunk.type === "done") done = chunk;
  }
  return { text, done };
}

test("defaultThinkingLevel: reasoning models get low, others none", () => {
  assert.equal(defaultThinkingLevel(true), "low");
  assert.equal(defaultThinkingLevel(false), null);
  assert.equal(isReasoningModel("openrouter/google/gemini-4-carbon"), true);
  assert.equal(isReasoningModel("camelrun/strong"), true);
  assert.equal(isReasoningModel("openrouter/meta/muse-ember"), false);
});

test("agent runs and the facades: an unset thinking level is low on a reasoning model; a set one is kept", () => {
  assert.equal(agentThinkingLevel(null, "openrouter/google/gemini-4-carbon"), "low");
  assert.equal(agentThinkingLevel(undefined, "camelrun/strong"), "low");
  assert.equal(agentThinkingLevel(null, "openrouter/meta/muse-ember"), null);
  assert.equal(agentThinkingLevel("off", "openrouter/google/gemini-4-carbon"), "off");
  assert.equal(agentThinkingLevel("high", "openrouter/google/gemini-4-carbon"), "high");
  assert.equal(agentThinkingLevel(null, "openai/whatever", true), "low", "the built model's flag wins");
  assert.equal(agentThinkingLevel(null, "openrouter/google/gemini-4-carbon", false), null);
});

test("a reasoning model with no thinking level sends reasoning low, never none (/v2/runs, /v2/decisions)", async () => {
  const bodies = stubOpenRouter([() => sse("ok")]);
  const { text } = await run("camelrun/strong");
  assert.equal(text, "ok");
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].model, "google/gemini-4-carbon");
  assert.deepEqual(bodies[0].reasoning?.effort, "low");
});

test("Muse Ember 1.1 (:free, reasoning mandatory) is a reasoning model and sends reasoning low by default", async () => {
  assert.equal(isReasoningModel("openrouter/meta/muse-ember-1.1:free"), true);
  assert.equal(agentThinkingLevel(null, "openrouter/meta/muse-ember-1.1:free"), "low");
  const bodies = stubOpenRouter([() => sse("ok")]);
  const { text } = await run("openrouter/meta/muse-ember-1.1:free");
  assert.equal(text, "ok");
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].model, "meta/muse-ember-1.1:free");
  assert.equal(bodies[0].reasoning?.effort, "low");
});

test("a non-reasoning model sends no reasoning field", async () => {
  const bodies = stubOpenRouter([() => sse("ok")]);
  await run("openrouter/meta/muse-ember");
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].reasoning, undefined);
});

const OR_MODEL: Model<Api> = {
  id: "google/gemini-4-carbon",
  name: "gemini-4-carbon",
  api: "openai-completions",
  provider: "openrouter",
  baseUrl: "https://openrouter.ai/api/v1",
  reasoning: true,
  input: ["text"],
  cost: { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 8192,
};

function wrapped(): ProviderStreams {
  return wrapStreamsWithOverrides(
    openAICompletions as unknown as ProviderStreams,
    () => ({ apiKey: "test-openrouter-key" }),
    { tenantId: "t1", mediaBucket: undefined as never },
  );
}

/**
 * No `reasoning` means no level was sent. On a model the catalog does not mark as reasoning that is an unset level
 * (retried at low when refused); on a reasoning model it is an explicit "off" (never retried).
 */
async function collect(reasoning: "high" | undefined, modelReasoning = false) {
  const ctx = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });
  const stream = wrapped().streamSimple({ ...OR_MODEL, reasoning: modelReasoning }, ctx, reasoning ? { reasoning } : {});
  const events: AssistantMessageEvent[] = [];
  for await (const ev of stream) events.push(ev);
  return { events, result: await stream.result() };
}

test("a 400 'reasoning is mandatory' with no level set is retried once at low, and billed once", async () => {
  const warn = console.warn;
  const logged: string[] = [];
  console.warn = (msg: unknown) => void logged.push(String(msg));
  try {
    const bodies = stubOpenRouter([() => reasoningError(), () => sse("answer")]);
    const { events, result } = await collect(undefined);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].reasoning, undefined, "no level was set");
    assert.equal(bodies[1].reasoning?.effort, "low");
    assert.equal(result.stopReason, "stop");
    assert.equal(result.usage.input, 5);
    assert.equal(result.usage.output, 2);
    assert.equal(events.filter((e) => e.type === "start").length, 1, "the preamble is emitted once");
    assert.equal(events.filter((e) => e.type === "done").length, 1, "one terminal message: usage counted once");
    assert.equal(events.some((e) => e.type === "error"), false);
    assert.ok(logged.some((l) => l.includes("model_reasoning_retry")));
    // Recorded in usage: the response says it was retried, and the billing event carries it once.
    assert.equal(wasReasoningRetried(result), true);
    const billed = buildBillingUsageEvent(result, { conversationId: 1, taskId: 1 } as never, "response");
    assert.equal(billed.reasoningRetried, true);
    assert.equal(billed.inputTokens, 5);
    assert.deepEqual(billed.attempts?.map(a => [a.inputTokens, a.outputTokens]), [[0, 0], [5, 2]]);
    assert.equal(billed.attempts?.[0]?.costPending, undefined);
  } finally {
    console.warn = warn;
  }
});

test("a second refusal is not retried again, and an explicit level is never downgraded", async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    let bodies = stubOpenRouter([() => reasoningError()]);
    let { result } = await collect(undefined);
    assert.equal(bodies.length, 2, "one retry only");
    assert.equal(result.stopReason, "error");
    assert.match(result.errorMessage ?? "", /mandatory/);
    assert.equal(wasReasoningRetried(result), false);

    bodies = stubOpenRouter([() => reasoningError()]);
    ({ result } = await collect("high"));
    assert.equal(bodies.length, 1, "a request that already reasons is not retried");
    assert.equal(result.stopReason, "error");

    // An explicit "off" on a reasoning model is sent as asked and fails; it is never raised to another level.
    bodies = stubOpenRouter([() => reasoningError()]);
    ({ result } = await collect(undefined, true));
    assert.equal(bodies.length, 1, "explicit off is not retried");
    assert.equal(bodies[0].reasoning?.effort, "none");
    assert.equal(result.stopReason, "error");

    bodies = stubOpenRouter([() => reasoningError("Invalid model id")]);
    ({ result } = await collect(undefined));
    assert.equal(bodies.length, 1, "other 400s are not retried");
  } finally {
    console.warn = warn;
  }
});

test("isReasoningRequiredError recognises the providers' wording", () => {
  for (const msg of [
    "400 Reasoning is mandatory for this endpoint and cannot be disabled.",
    "400 Unsupported value: 'reasoning.effort' does not support 'none' with this model. Supported values are: 'low', 'medium', and 'high'.",
    "Budget 0 is invalid. This model only works in thinking mode.",
    "reasoning is required for this model",
  ]) {
    assert.equal(isReasoningRequiredError(msg), true, msg);
  }
  for (const msg of ["Rate limit exceeded", "context length exceeded", "", undefined]) {
    assert.equal(isReasoningRequiredError(msg), false, String(msg));
  }
});
