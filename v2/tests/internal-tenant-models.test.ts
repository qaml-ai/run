/**
 * Regression guard for camel-bots and Chiridion (camelAI): every model and billing mode our internal tenants ran in
 * production in the week to 2026-12-01 still resolves, has declared limits, is priced where the platform bills it, and
 * gets a reasoning level its provider takes. None may hit model_provider_required, model_context_unknown,
 * model_price_unknown, anthropic_key_required or mock_model_disabled.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { camelModelFor } from "../worker/src/compat/anthropic/mapping.ts";
import {
  agentThinkingLevel,
  assertPlatformModelPriced,
  buildPiModels,
  modelPriceStatus,
  parsePiModelRef,
} from "../worker/src/pi/models.ts";
import type { Env, ProviderCredentials } from "../worker/src/types.ts";

const PLATFORM = [
  "azure/gpt-6-luna",
  "azure/gpt-6.1-terra",
  "azure/gpt-6.2-sol",
  "openrouter/anthropic/claude-haiku-5.5",
  "openrouter/anthropic/claude-sonnet-5.5",
  "camelrun/strong",
];

const BYOK = [
  "openrouter/openai/gpt-6-luna",
  "openai-codex/gpt-6-luna",
  "openai-codex/gpt-6.1-sol",
  "amazon-bedrock/anthropic.claude-opus-5-5",
  "amazon-bedrock/anthropic.claude-sonnet-5-5",
  "anthropic/claude-sonnet-5-5",
  "anthropic/claude-opus-5-5",
  "anthropic/claude-haiku-5-5",
  "openai/gpt-6-luna",
  "openrouter/anthropic/claude-sonnet-5.5:nitro",
  "openrouter/anthropic/claude-opus-5.5",
  "openrouter/anthropic/claude-fable-5.1:nitro",
  "openrouter/google/gemini-3.8-flash",
  "openrouter/z-ai/glm-5.3-flash:nitro",
  "openrouter/z-ai/glm-5.3:nitro",
  "openrouter/deepseek/deepseek-v4.1-flash",
  "openrouter/x-ai/grok-4.7:nitro",
];

const ENV = {
  OPENROUTER_API_KEY: "sk-or-platform",
  AZURE_OPENAI_SOL_ENDPOINT: "https://sol.example.openai.azure.com",
  AZURE_OPENAI_SOL_API_KEY: "sol-key",
  AZURE_OPENAI_LUNA_ENDPOINT: "https://luna.example.openai.azure.com",
  AZURE_OPENAI_LUNA_API_KEY: "luna-key",
  CAMELFS_BACKEND: "cloudflare",
  STRIPE_MODE: "live",
} as unknown as Env;

/** The tenant's own provider record, as Chiridion keeps them (tenant-wide or key-scoped: the same shape). */
function record(provider: string): ProviderCredentials {
  switch (provider) {
    case "amazon-bedrock":
      return { provider, apiKey: "bedrock-api-key", baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com", apiStyle: "anthropic" };
    case "openai-codex":
      return { provider, apiKey: "eyJhbGciOiJSUzI1NiJ9.e30.sig" };
    default:
      return { provider, apiKey: `${provider}-tenant-key` };
  }
}

const forbidden = /model_provider_required|model_context_unknown|model_price_unknown|anthropic_key_required|mock_model_disabled/;

async function check(id: string, byok: boolean) {
  const ref = parsePiModelRef(id, ENV);
  const models = await buildPiModels({
    env: ENV,
    tenantId: "t_internal",
    rawModel: id,
    prefetchedCredentials: { [ref.provider]: byok ? record(ref.provider) : null },
  });
  const model = models.getModel(ref.provider, ref.modelId);
  assert.ok(model, `${id}: not registered`);
  assert.ok(model.contextWindow > 0 && model.maxTokens > 0, `${id}: no declared limits`);
  if (!byok) {
    assert.doesNotThrow(() => assertPlatformModelPriced(id, false, ENV), `${id}: unpriced on platform credits`);
    assert.notEqual(modelPriceStatus(`${ref.provider}/${ref.modelId}`), "unknown", id);
  }
  // The Managed Agents facade passes provider/ ids through untouched.
  assert.equal(camelModelFor(id, false), id);
  const level = agentThinkingLevel(null, `${ref.provider}/${ref.modelId}`, model.reasoning);
  return { id, mode: byok ? "byok" : "platform", provider: ref.provider, contextWindow: model.contextWindow, reasoning: model.reasoning, level };
}

test("every model our internal tenants ran last week resolves, has limits, is priced and gets a reasoning level", async () => {
  const results: Array<Awaited<ReturnType<typeof check>>> = [];
  for (const [ids, byok] of [[PLATFORM, false], [BYOK, true]] as const) {
    for (const id of ids) {
      try {
        results.push(await check(id, byok));
      } catch (err) {
        assert.doesNotMatch(String((err as Error).message), forbidden, `${id}: ${String(err)}`);
        throw err;
      }
    }
  }
  for (const r of results) console.log(`MODEL ${r.mode} ${r.id} window=${r.contextWindow} reasoning=${r.reasoning} level=${r.level}`);
  const level = (id: string) => results.find((r) => r.id === id)!.level;
  // Azure already ran reasoning models at "low" before this branch; that is unchanged.
  for (const id of ["azure/gpt-6-luna", "azure/gpt-6.1-terra", "azure/gpt-6.2-sol"]) {
    const r: Awaited<ReturnType<typeof check>> = results.find((x) => x.id === id)!;
    assert.equal(level(id), r.reasoning ? "low" : null, id);
  }
  // Bedrock and Anthropic direct keep the provider's own default when no level is set (as before this branch).
  for (const id of ["amazon-bedrock/anthropic.claude-opus-5-5", "amazon-bedrock/anthropic.claude-sonnet-5-5", "anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5", "anthropic/claude-haiku-5-5"]) {
    assert.equal(level(id), null, id);
  }
  // A :nitro variant is its base model: the same window and reasoning flag.
  const nitro = results.find((r) => r.id === "openrouter/anthropic/claude-sonnet-5.5:nitro")!;
  const base = (await check("openrouter/anthropic/claude-sonnet-5.5", true));
  assert.equal(nitro.contextWindow, base.contextWindow);
  assert.equal(nitro.reasoning, base.reasoning);
});
