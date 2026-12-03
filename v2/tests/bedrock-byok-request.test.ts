/**
 * The exact request an `amazon-bedrock` BYOK record sends (URL, auth header, body), for the two record shapes:
 *
 * - Chiridion's (camelAI's SECLOCK and other Bedrock orgs, key-scopes.ts v2EntriesFromScope): bedrock-mantle's
 *   Anthropic Messages API, `apiStyle: "anthropic"`, bare model ids.
 * - A bedrock-runtime root with no `apiStyle` (the v1 docs' record): Bedrock's Anthropic Messages API on that host,
 *   inference profile ids. It used to be sent as OpenAI chat to `<root>/chat/completions`, which Bedrock answers
 *   with a 200 `UnknownOperationException` JSON body ("Stream ended without finish_reason").
 *
 * Claude 5.5 on Bedrock refuses `thinking: {type: "disabled"}`, so an unset level sends no thinking field (#1324).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { bedrockRuntimeAnthropicBaseUrl, streamPiModel } from "../worker/src/pi/models.ts";
import type { Env, ProviderCredentials } from "../worker/src/types.ts";

const SSE = [
  ["message_start", { type: "message_start", message: { id: "msg_bdrk_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } }],
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "pong" } }],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }],
  ["message_stop", { type: "message_stop" }],
].map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

async function run(record: ProviderCredentials, modelId: string): Promise<{ req: Captured; text: string }> {
  const realFetch = globalThis.fetch;
  let req: Captured | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    req = { url, method: init?.method ?? "GET", headers, body: JSON.parse(String(init?.body ?? "{}")) };
    return new Response(SSE, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  let text = "";
  try {
    for await (const chunk of streamPiModel({
      env: { ANALYTICS: { writeDataPoint() {} } } as unknown as Env,
      tenantId: "t_bedrock",
      model: `amazon-bedrock/${modelId}`,
      prefetchedCredentials: { "amazon-bedrock": record },
      messages: [{ role: "user", content: "Reply with exactly: pong", timestamp: 1 }],
      maxOutputTokens: 64,
    } as Parameters<typeof streamPiModel>[0])) {
      if (chunk.type === "text_delta") text += (chunk as { delta?: string }).delta ?? "";
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.ok(req, "no request was sent");
  return { req, text };
}

const KEY = "bedrock-api-key-test";

test("Chiridion's record: bedrock-mantle Anthropic Messages, bare id, x-api-key, no thinking field", async () => {
  const { req, text } = await run(
    { provider: "amazon-bedrock", apiKey: KEY, baseUrl: "https://bedrock-mantle.us-east-1.api.aws/anthropic", apiStyle: "anthropic" },
    "anthropic.claude-opus-5-5",
  );
  assert.equal(req.method, "POST");
  assert.equal(req.url, "https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages?beta=true");
  assert.equal(req.headers["x-api-key"], KEY);
  assert.equal(req.headers["anthropic-version"], "2023-06-01");
  assert.equal(req.body.model, "anthropic.claude-opus-5-5");
  assert.equal(req.body.stream, true);
  assert.equal(req.body.max_tokens, 64);
  assert.equal("thinking" in req.body, false, "Claude Opus 5.5 refuses thinking.type disabled");
  assert.equal(text, "pong");
});

test("bedrock-runtime root with no apiStyle: Anthropic Messages on <root>/anthropic, never /chat/completions", async () => {
  const { req, text } = await run(
    { provider: "amazon-bedrock", apiKey: KEY, baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com" },
    "us.anthropic.claude-opus-5-5",
  );
  assert.equal(req.method, "POST");
  assert.equal(req.url, "https://bedrock-runtime.us-east-1.amazonaws.com/anthropic/v1/messages?beta=true");
  assert.equal(req.headers["x-api-key"], KEY);
  assert.equal(req.headers.authorization, undefined);
  assert.equal(req.body.model, "us.anthropic.claude-opus-5-5");
  assert.deepEqual(req.body.messages, [{ role: "user", content: [{ type: "text", text: "Reply with exactly: pong", cache_control: { type: "ephemeral" } }] }]);
  assert.equal(req.body.stream, true);
  assert.equal("thinking" in req.body, false);
  assert.equal(text, "pong");
});

test("GovCloud: a declared us-gov Claude id goes to the GovCloud host with no thinking field", async () => {
  for (const id of ["us-gov.anthropic.claude-opus-5-5", "us-gov.anthropic.claude-sonnet-5-5", "us-gov.anthropic.claude-fable-5-1"]) {
    const { req, text } = await run(
      {
        provider: "amazon-bedrock",
        apiKey: KEY,
        baseUrl: "https://bedrock-runtime.us-gov-west-1.amazonaws.com",
        // Not in pi-ai's Bedrock catalog: the tenant declares it. Its thinking-level map comes from Bedrock's
        // `anthropic.<id>` entry, so an unset level is not sent as thinking.type "disabled" (refused by Claude 5.5).
        models: { [id]: { contextWindow: 200_000, maxTokens: 64_000, reasoning: true } },
      },
      id,
    );
    assert.equal(req.url, "https://bedrock-runtime.us-gov-west-1.amazonaws.com/anthropic/v1/messages?beta=true");
    assert.equal(req.headers["x-api-key"], KEY);
    assert.equal(req.body.model, id);
    assert.equal(req.body.max_tokens, 64);
    assert.equal("thinking" in req.body, false, id);
    assert.equal(text, "pong");
  }
});

test("only a bare bedrock-runtime root is mapped; any other base URL keeps its own API", () => {
  assert.equal(bedrockRuntimeAnthropicBaseUrl("https://bedrock-runtime.eu-west-1.amazonaws.com/"), "https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic");
  assert.equal(bedrockRuntimeAnthropicBaseUrl("https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1"), null);
  assert.equal(bedrockRuntimeAnthropicBaseUrl("https://bedrock-mantle.us-east-1.api.aws/anthropic"), null);
  assert.equal(bedrockRuntimeAnthropicBaseUrl("https://gateway.example.com/amazon-bedrock"), null);
  assert.equal(bedrockRuntimeAnthropicBaseUrl(undefined), null);
});
