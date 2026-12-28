import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { doStubUrl } from "./helpers/do-stub-hooks.ts";
import { afterEach, test } from "node:test";
import { ApiError, type Env } from "../worker/src/types.ts";

// Replace only the Durable Object transport (as media-decisions-billing.test.ts does) so media.ts runs here.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent("export class WorkflowEntrypoint {} export class DurableObject {} export class WorkerEntrypoint {} export class RpcTarget {} export const env = {};")}`,
        shortCircuit: true,
      };
    }
    const tenant = doStubUrl("tenant", specifier, context.parentURL, `
      export function getTenantStub(env) { return env.testTenant; }
      export async function assertByokInfraFunds() {}
      export function platformCreditReserve() { return null; }
    `);
    if (tenant) return { url: tenant, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const media = await import("../worker/src/media.ts");
const runtimeEnv = await import("../worker/src/lib/runtime-env.ts");
const { parsePiModelRef } = await import("../worker/src/pi/models.ts");
const { realtimePrice } = await import("../worker/src/lib/realtime-provider.ts");
const { modelFor, instructionsFor, ImportRefusal } = await import("../worker/src/compat/agentcore/importer.ts");
const { translateAssistant } = await import("../worker/src/compat/langgraph/translate.ts");
hooks.deregister();

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const code = (expected: string) => (err: unknown) => err instanceof ApiError && err.code === expected;

function mediaEnv(extra: Record<string, unknown> = {}, endpoint?: string) {
  const settlements: Array<Record<string, unknown>> = [];
  const testTenant = {
    async getProfile() {
      return { id: "t", balanceUsd: 5 };
    },
    async mockModelsAllowed() {
      return false;
    },
    async getProviderSecret() {
      return endpoint ? { apiKey: "fixture", baseUrl: endpoint } : null;
    },
    async settleUsage(input: Record<string, unknown>) {
      settlements.push(input);
      return { settled: true };
    },
  };
  return { env: { ...extra, testTenant } as unknown as Env, settlements };
}

const post = (body: unknown) =>
  new Request("https://x.test/v2", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("X4: mock models are exactly mock or mock/*, and refused on a production runtime except for operator-made accounts", async () => {
  assert.equal(runtimeEnv.isMockModel("mock"), true);
  assert.equal(runtimeEnv.isMockModel("mock/echo"), true);
  assert.equal(runtimeEnv.isMockModel("mockingbird-2"), false);
  const customer = async () => false;
  const operatorMade = async () => true;
  await runtimeEnv.assertMockModelAllowed({}, "mock/echo", customer);
  await assert.rejects(() => runtimeEnv.assertMockModelAllowed({ CAMELFS_BACKEND: "cloudflare" }, "mock/echo", customer), code("mock_model_disabled"));
  await assert.rejects(() => runtimeEnv.assertMockModelAllowed({ STRIPE_MODE: "live" }, "mock", customer), code("mock_model_disabled"));
  // Per tenant, not a global switch: an operator-made account (the production smoke probe) may run them.
  await runtimeEnv.assertMockModelAllowed({ STRIPE_MODE: "live" }, "mock/default", operatorMade);
  await runtimeEnv.assertMockModelAllowed({ CAMELFS_BACKEND: "cloudflare", ALLOW_MOCK_MODELS: "1" }, "mock", customer);
});

test("X6 and X5: upstream overrides are loopback-only off production; production bindings are required", () => {
  assert.equal(runtimeEnv.testOverrideUrl({}, "http://127.0.0.1:8080/v1"), "http://127.0.0.1:8080/v1");
  assert.equal(runtimeEnv.testOverrideUrl({}, "https://evil.example/v1"), undefined);
  assert.equal(runtimeEnv.testOverrideUrl({ CAMELFS_BACKEND: "cloudflare" }, "http://127.0.0.1:8080/v1"), undefined);
  assert.equal(runtimeEnv.testOverrideUrl({ STRIPE_MODE: "live" }, "http://127.0.0.1:8080/v1"), undefined);
  assert.throws(() => runtimeEnv.requireProductionBinding({ CAMELFS_BACKEND: "cloudflare" }, "MEDIA_BUCKET", undefined), code("binding_missing"));
  assert.equal(runtimeEnv.requireProductionBinding({}, "MEDIA_BUCKET", undefined), undefined);
});

test("M5 and M6: no provider is guessed for a bare id, and a provider/ id is never aliased", () => {
  assert.throws(() => parsePiModelRef("some-new-model"), code("model_provider_required"));
  assert.deepEqual(parsePiModelRef("gpt-5"), { provider: "openai", modelId: "gpt-5" }, "an exact OpenAI catalog id");
  assert.deepEqual(parsePiModelRef("meta/muse-ember"), { provider: "meta", modelId: "muse-ember" });
  assert.deepEqual(parsePiModelRef("muse-ember"), { provider: "openrouter", modelId: "meta/muse-ember" });
});

test("X1-X3: no key is missing_provider_key, never a placeholder image, silent clip or made-up transcript", async () => {
  const { env } = mediaEnv();
  await assert.rejects(() => media.handleSpeechRequest(env, "t", post({ input: "hello" })), code("missing_provider_key"));
  await assert.rejects(() => media.handleImageGenerateRequest(env, "t", post({ prompt: "a cat" })), code("missing_provider_key"));
  await assert.rejects(
    () => media.handleTranscriptionRequest(env, "t", post({ audioBase64: "AAAA", model: "whisper-1" })),
    code("missing_provider_key"),
  );
  // A mock model still answers with canned output off production, and is refused in production.
  const res = await media.handleSpeechRequest(env, "t", post({ input: "hello", model: "mock/tts" }));
  assert.equal(res.status, 200);
  await assert.rejects(
    () => media.handleSpeechRequest({ ...env, CAMELFS_BACKEND: "cloudflare" } as Env, "t", post({ input: "hello", model: "mock/tts" })),
    code("mock_model_disabled"),
  );
});

test("M1, P5, P6, P7: the requested model or a specific error, priced per token or per minute, never a guess", async () => {
  const { env, settlements } = mediaEnv({ OPENAI_API_KEY: "sk-platform", MEDIA_OPENAI_BASE_URL: "http://127.0.0.1:9/v1" });
  // M1: a retired image model or an unpriced one on platform credits is refused, never substituted.
  await assert.rejects(() => media.handleImageGenerateRequest(env, "t", post({ prompt: "a cat", model: "gpt-image-1" })), code("image_model_unsupported"));
  await assert.rejects(() => media.handleImageGenerateRequest(env, "t", post({ prompt: "a cat", model: "gpt-image-2.6-flare" })), code("image_model_unsupported"));
  // P7 / P6: unknown speech and transcription models have no price.
  assert.equal(media.speechCostUsd("tts-unknown", 1000), null);
  assert.equal(media.speechCostUsd("tts-1", 1_000_000), 15);
  assert.equal(media.speechCostUsd(" OpenAI/TTS-1-HD ", 1_000_000), 30);
  assert.equal(media.speechCostUsd("constructor", 1000), null);
  assert.equal(media.speechCostUsd("azure/tts-1", 1000), null);
  await assert.rejects(() => media.handleSpeechRequest(env, "t", post({ input: "hi", model: "tts-unknown" })), code("model_price_unknown"));
  await assert.rejects(
    () => media.handleTranscriptionRequest(env, "t", post({ audioBase64: "AAAA", model: "gpt-4o-transcribe" })),
    code("model_price_unknown"),
  );
  await assert.rejects(
    () => media.handleTranscriptionRequest(env, "t", post({ audioBase64: "AAAA", model: "azure/gpt-transcribe" })),
    code("model_price_unknown"),
  );
  // P5: per token from usage; without usage the image is not billed at a guess.
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  let usage: unknown = { input_tokens: 20, output_tokens: 1000, input_tokens_details: { text_tokens: 20, image_tokens: 0 } };
  globalThis.fetch = (async () => Response.json({ data: [{ b64_json: png }], usage })) as typeof fetch;
  const ok = (await (await media.handleImageGenerateRequest(env, "t", post({ prompt: "a cat" }))).json()) as { costUsd: number };
  assert.equal(ok.costUsd, Number(((20 * 5 + 1000 * 30) / 1e6).toFixed(8)));
  assert.equal(settlements.at(-1)!.model, "gpt-image-2.5-flare");
  usage = undefined;
  await assert.rejects(() => media.handleImageGenerateRequest(env, "t", post({ prompt: "a cat" })), code("image_cost_unreported"));
  // P6: a transcription without a reported duration is not billed at a minimum.
  globalThis.fetch = (async () => Response.json({ text: "hi" })) as typeof fetch;
  await assert.rejects(
    () => media.handleTranscriptionRequest(env, "t", post({ audioBase64: "AAAA", model: "whisper-1" })),
    code("transcription_duration_unknown"),
  );
});

test("V2-L107: token counts, timestamps and bad durations never create a platform charge", async () => {
  const { env, settlements } = mediaEnv({ OPENAI_API_KEY: "fixture", MEDIA_OPENAI_BASE_URL: "http://127.0.0.1:9/v1" });
  const transcribe = () => media.handleTranscriptionRequest(env, "t", post({ audioBase64: "AAAA", duration: 99 }));
  for (const usage of [
    undefined,
    { type: "tokens", seconds: 45, input_tokens: 27 },
    ...[null, true, "9", 0, -1].map(seconds => ({ type: "duration", seconds })),
  ]) {
    globalThis.fetch = (async () => Response.json({ text: "hi", usage, segments: [{ start: 0, end: 1 }] })) as typeof fetch;
    await assert.rejects(transcribe, code("transcription_duration_unknown"));
  }
  globalThis.fetch = (async () => Response.json({ usage: { type: "duration", seconds: 30 } })) as typeof fetch;
  await assert.rejects(transcribe, code("transcription_failed"));
  assert.deepEqual(settlements, []);
});

test("V2-L107: a regional model access error never sends the recording to a fallback key or region", async () => {
  const { env, settlements } = mediaEnv({ OPENAI_API_KEY: "fixture-platform" }, "https://eu.api.openai.com/v1");
  const calls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    calls.push(String(url));
    return Response.json({ error: { message: "This project cannot access that model." } }, { status: 403 });
  }) as typeof fetch;
  await assert.rejects(() => media.handleTranscriptionRequest(env, "t", post({ audioBase64: "AAAA" })),
    (e: unknown) => e instanceof ApiError && e.status === 403 && e.code === "transcription_failed");
  assert.deepEqual(calls, ["https://eu.api.openai.com/v1/audio/transcriptions"]);
  assert.deepEqual(settlements, []);
});

test("V2-L107: OpenAI audio shutdowns are explicit and scoped to the provider, including regional BYOK", async (t) => {
  const { env, settlements } = mediaEnv({ OPENAI_API_KEY: "fixture" });
  const regional = mediaEnv({}, "https://eu.api.openai.com/v1");
  const custom = mediaEnv({}, "https://tenant.invalid/v1");
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response("fixture", { headers: { "Content-Type": "audio/mpeg" } });
  }) as typeof fetch;
  const speech = (target: Env, model?: string) => media.handleSpeechRequest(target, "t", post({ input: "Hi", model }));
  const transcribe = (target: Env, model: string) => media.handleTranscriptionRequest(target, "t", post({ audioBase64: "AAAA", model }));
  t.mock.method(Date, "now", () => Date.UTC(2027, 0, 5, 23, 59, 59));
  assert.equal((await speech(env)).status, 200);
  assert.equal(settlements.length, 1);
  t.mock.method(Date, "now", () => Date.UTC(2027, 0, 6));
  for (const model of [undefined, "OpenAI/GPT-4O-MINI-TTS", "tts-1", "tts-1-hd", "gpt-4o-mini-tts-2025-12-15"]) {
    await assert.rejects(() => speech(env, model), code("model_retired"));
    await assert.rejects(() => speech(regional.env, model), code("model_retired"));
  }
  t.mock.method(Date, "now", () => Date.UTC(2027, 0, 20));
  await assert.rejects(() => transcribe(regional.env, "gpt-4o-mini-transcribe-2025-03-20"), code("model_retired"));
  t.mock.method(Date, "now", () => Date.UTC(2027, 1, 26));
  await assert.rejects(() => transcribe(env, "openai/whisper-1"),
    (e: unknown) => e instanceof ApiError && e.code === "model_retired" && e.replacement === "gpt-transcribe");
  await assert.rejects(() => transcribe(regional.env, "gpt-4o-transcribe"), code("model_retired"));
  assert.equal(calls, 1);
  assert.equal(settlements.length, 1);
  assert.deepEqual(regional.settlements, []);
  assert.equal((await speech(custom.env, "tts-1")).status, 200);
  assert.equal(calls, 2);
  assert.equal(custom.settlements.at(-1)?.byok, true);
});

test("P8: an ElevenLabs LLM without its own rate is unpriced", () => {
  const env = { AGENT_PRICE_ELEVENLABS_AGENTS_MINUTE_USD: "0.08", AGENT_PRICE_ELEVENLABS_LLM_MINUTE_USD: "0.01" };
  assert.ok(realtimePrice("elevenlabs/gemini-2.5-flash-lite", env));
  assert.equal(realtimePrice("elevenlabs/some-other-llm", env), undefined);
});

test("M7, M8, M9: importers fail an unmapped model or missing prompt instead of filling one in", () => {
  const report = { manualSteps: [] as string[] } as never;
  assert.throws(() => modelFor({ modelMap: {} }, "us.anthropic.claude-x", report, "runtime/a"), (e: unknown) => e instanceof ImportRefusal && e.code === "agentcore_model_unmapped");
  assert.equal(modelFor({ modelMap: {}, defaultModel: "openai/gpt-5" }, "us.anthropic.claude-x", report, "runtime/a"), "openai/gpt-5");
  assert.equal(modelFor({ modelMap: { m: "anthropic/claude-sonnet-5" } }, "m", report, "runtime/a"), "anthropic/claude-sonnet-5");
  assert.throws(() => instructionsFor({ placeholderInstructions: false }, undefined, "placeholder", "runtime/a"), (e: unknown) => e instanceof ImportRefusal && e.code === "agentcore_instructions_missing");
  assert.equal(instructionsFor({ placeholderInstructions: true }, undefined, "placeholder", "runtime/a"), "placeholder");
  const opts = { prefix: "lg-", modelMap: {}, extraBuiltins: [] };
  assert.equal(translateAssistant({ assistant_id: "a1", config: { configurable: {} } }, opts).modelMissing, true);
  assert.equal(translateAssistant({ assistant_id: "a1", config: { configurable: {} } }, { ...opts, defaultModel: "openai/gpt-5" }).modelMissing, undefined);
});
