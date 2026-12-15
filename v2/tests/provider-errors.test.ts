import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { buildSessionEvents } from "../worker/src/compat/anthropic/mapping.ts";
import { turnFromRun } from "../worker/src/compat/openai/mapping.ts";
import { streamPiModel } from "../worker/src/pi/models.ts";
import {
  classifyProviderError,
  modelErrorFromProvider,
  scrubProviderError,
} from "../worker/src/pi/provider-errors.ts";
import { toApiErrorResponse } from "../worker/src/lib/api-error-response.ts";
import { ApiError, emptyUsage, type RunRecord } from "../worker/src/types.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("provider messages are scrubbed of secrets and truncated to about 500 characters", () => {
  const raw =
    "401 Incorrect API key provided: sk-proj-abcdefghijklmnop1234. Authorization: Bearer abc.def.ghi " +
    "key=AIzaSyA1234567890abcdefghijklmnopqrstu https://user:pass@example.com/x mail ops@example.com";
  const out = scrubProviderError(raw);
  for (const secret of ["sk-proj-abcdefghijklmnop1234", "abc.def.ghi", "AIzaSyA1234567890", "user:pass", "ops@example.com"]) {
    assert.ok(!out.includes(secret), `${secret} leaked: ${out}`);
  }
  assert.match(out, /Incorrect API key provided/);
  const long = scrubProviderError("x".repeat(2000));
  assert.equal([...long].length, 500);
  assert.ok(long.endsWith("…"));
});

test("provider errors are classified into a stable subtype", () => {
  const cases: Array<[string, string | undefined]> = [
    ["429 Rate limit exceeded: free-models-per-day", "rate_limited"],
    ["Provider returned error: RESOURCE_EXHAUSTED", "rate_limited"],
    ["400 This endpoint's maximum context length is 131072 tokens. However, you requested about 200000 tokens", "context_length"],
    ["prompt is too long: 210000 tokens > 200000 maximum", "context_length"],
    ["The response was filtered due to the prompt triggering Azure OpenAI's content management policy", "content_filter"],
    ["404 No endpoints found for acme/gone-model.", "model_not_found"],
    ["models/gemini-2.5-flash is no longer available to new users", "model_not_found"],
    ["400 Reasoning is mandatory for this endpoint and cannot be disabled.", "reasoning_required"],
    ["401 Incorrect API key provided", "auth"],
    ["upstream connect error", undefined],
  ];
  for (const [msg, kind] of cases) assert.equal(classifyProviderError(msg), kind, msg);
});

test("modelErrorFromProvider keeps code model_error", () => {
  assert.deepEqual(modelErrorFromProvider("429 Too Many Requests"), {
    code: "model_error",
    message: "429 Too Many Requests",
    providerError: "rate_limited",
  });
  assert.deepEqual(modelErrorFromProvider("boom"), { code: "model_error", message: "boom" });
  assert.equal(modelErrorFromProvider(undefined).code, "model_error");
  assert.ok(modelErrorFromProvider("").message.length > 0);
});

test("/v2/runs and /v2/decisions: a failed model call is a 502 model_error with the provider's message", async () => {
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ error: { message: "This endpoint's maximum context length is 1000 tokens. key=sk-or-v1-secretsecretsecret", code: 400 } }),
      { status: 400, headers: { "content-type": "application/json" } },
    )) as typeof fetch;
  let caught: unknown;
  try {
    for await (const _ of streamPiModel({
      env: { OPENROUTER_API_KEY: "test-openrouter-key" } as never,
      tenantId: "t1",
      model: "openrouter/meta/muse-ember",
      messages: [{ role: "user", content: "hi", timestamp: 1 }],
      prefetchedCredentials: { openrouter: null },
    })) {
      // drain
    }
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof ApiError, String(caught));
  assert.equal(caught.status, 502);
  assert.equal(caught.code, "model_error");
  assert.equal(caught.providerError, "context_length");
  assert.match(caught.message, /maximum context length/);
  assert.ok(!caught.message.includes("sk-or-v1-secret"));
  const body = (await toApiErrorResponse(caught).json()) as { error: Record<string, string> };
  assert.equal(body.error.code, "model_error");
  assert.equal(body.error.providerError, "context_length");
});

function failedRun(error: RunRecord["error"]): RunRecord {
  return {
    id: "run_1",
    agentId: "agt_1",
    status: "failed",
    text: "",
    output: null,
    batchedInto: null,
    inputs: [],
    toolCalls: [],
    filesChanged: [],
    usage: emptyUsage(),
    error,
    startedAt: 1_000,
    endedAt: 2_000,
  } as unknown as RunRecord;
}

test("the facades show the provider's message: OpenAI turn error and Managed Agents session.error", () => {
  const error = { code: "model_error", message: "429 Rate limit exceeded upstream", providerError: "rate_limited" };
  const turn = turnFromRun(failedRun(error), "sess_1", "agent_1") as { error: { code: string; message: string } };
  assert.equal(turn.error.code, "rate_limit_exceeded");
  assert.equal(turn.error.message, "429 Rate limit exceeded upstream");
  const plain = turnFromRun(failedRun({ code: "model_error", message: "boom" }), "sess_1", "agent_1") as {
    error: { code: string };
  };
  assert.equal(plain.error.code, "server_error");

  const events = buildSessionEvents({
    history: [],
    runs: [failedRun(error)],
    pending: [],
    logged: [],
    agent: { tools: [], model: { id: "claude-sonnet-5" }, system: null },
  }) as Array<{ type: string; error?: { message: string } }>;
  const sessionError = events.find((e) => e.type === "session.error");
  assert.equal(sessionError?.error?.message, "429 Rate limit exceeded upstream");
});
