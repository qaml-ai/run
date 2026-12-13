import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { normalizeContext, type Api, type Model, type ProviderStreams } from "@earendil-works/pi-ai";
import * as openAIResponses from "@earendil-works/pi-ai/api/openai-responses";
import { describeFailedResponse, wrapStreamsWithOverrides } from "../worker/src/pi/models.ts";

const realFetch = globalThis.fetch;
const realWarn = console.warn;
afterEach(() => {
  globalThis.fetch = realFetch;
  console.warn = realWarn;
});

/** An OpenAI/Azure Responses stream that ends in `response.failed` with no error and no reason, as Azure sends. */
function failedStream(response: Record<string, unknown>): Response {
  const events = [
    { type: "response.created", sequence_number: 0, response: { id: response.id, status: "in_progress", output: [] } },
    { type: "response.failed", sequence_number: 1, response },
  ];
  const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const MODEL: Model<Api> = {
  id: "gpt-6-luna",
  name: "gpt-6-luna",
  api: "openai-responses",
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 400_000,
  maxTokens: 8192,
};

async function collect() {
  const streams = wrapStreamsWithOverrides(
    openAIResponses as unknown as ProviderStreams,
    () => ({ apiKey: "test-key" }),
    { tenantId: "t1", mediaBucket: undefined as never },
  );
  const ctx = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });
  const stream = streams.streamSimple(MODEL, ctx, { maxRetries: 0 });
  for await (const _ of stream) { /* drain */ }
  return stream.result();
}

test("a response.failed without an error says which response failed, not only 'Unknown error'", async () => {
  const logged: string[] = [];
  console.warn = (msg: unknown) => void logged.push(String(msg));
  globalThis.fetch = (async () => failedStream({
    id: "resp_0abc123",
    status: "failed",
    error: null,
    incomplete_details: null,
    output: [{ type: "message", id: "msg_1", role: "assistant", content: [] }],
    usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 3 } },
    instructions: "secret system prompt",
  })) as typeof fetch;
  const result = await collect();
  assert.equal(result.stopReason, "error");
  const u = result.usage;
  assert.deepEqual([u.input, u.cacheRead, u.output, u.reasoning, u.totalTokens], [6, 4, 3, 3, 13]);
  assert.equal(
    result.errorMessage,
    "Unknown error (no error details in response) (response resp_0abc123, status failed, 1 output items, 3 output tokens)",
  );
  const line = logged.find((l) => l.includes("model_response_failed_without_error"));
  assert.ok(line, logged.join("\n"));
  const fields = JSON.parse(line!).fields as string[];
  assert.ok(fields.includes("instructions") && fields.includes("usage"), fields.join(","));
  assert.ok(!line!.includes("secret system prompt"), "field names only, never values");
});

test("describeFailedResponse ignores other events and odd ids", () => {
  assert.equal(describeFailedResponse({ type: "response.completed", response: { id: "resp_1" } }), undefined);
  assert.equal(describeFailedResponse(null), undefined);
  assert.equal(
    describeFailedResponse({ type: "response.failed", response: { id: "has spaces <b>", status: "failed" } }),
    "status failed, 0 output items",
  );
});
