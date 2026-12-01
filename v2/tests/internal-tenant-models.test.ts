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
import { normalizeContext } from "@earendil-works/pi-ai";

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
      // A ChatGPT sign-in token carries the account id pi-ai sends as chatgpt-account-id.
      return {
        provider,
        apiKey: `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_internal" } })).toString("base64url")}.sig`,
      };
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
  // The request body pi-ai actually builds with that level (what pi-durable passes: no `reasoning` when unset).
  const ctl = new AbortController();
  let body: Record<string, unknown> | undefined;
  const stream = models.streamSimple(model, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }), {
    signal: ctl.signal,
    ...(level ? { reasoning: level as "low" } : {}),
    onPayload: (payload: unknown) => {
      body = payload as Record<string, unknown>;
      ctl.abort();
      return undefined;
    },
    fetch: (async () => new Response("{}", { status: 400 })) as typeof fetch,
  });
  for await (const _ of stream) {
    // drain: the call is aborted as soon as its body is built
  }
  assert.ok(body, `${id}: no request body was built`);
  return { id, mode: byok ? "byok" : "platform", provider: ref.provider, api: model.api, contextWindow: model.contextWindow, reasoning: model.reasoning, level, body };
}

/** The reasoning-related fields of a request body, for the report and the assertions. */
function reasoningFields(body: Record<string, unknown>) {
  return {
    thinking: body.thinking,
    reasoning: body.reasoning,
    reasoning_effort: body.reasoning_effort,
    output_config: body.output_config,
  };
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
  for (const r of results) {
    console.log(`MODEL ${r.mode} ${r.id} api=${r.api} level=${r.level} model=${String(r.body.model)} ${JSON.stringify(reasoningFields(r.body))}`);
  }
  // With no level, never thinking.type "disabled" to a model that rejects it (Claude Opus/Sonnet 5.5: 400
  // "thinking.type.disabled is not supported"; pi-ai marks their off as null). Bedrock sends no thinking field at all,
  // exactly as before its catalog entries existed; Anthropic direct sends pi-ai's own default (adaptive), unchanged.
  for (const id of ["amazon-bedrock/anthropic.claude-opus-5-5", "amazon-bedrock/anthropic.claude-sonnet-5-5"]) {
    const r = results.find((x) => x.id === id)!;
    assert.equal(r.body.thinking, undefined, `${id} sent ${JSON.stringify(r.body.thinking)}`);
  }
  for (const id of ["anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5"]) {
    const r = results.find((x) => x.id === id)!;
    assert.notEqual((r.body.thinking as { type?: string } | undefined)?.type, "disabled", id);
  }
  for (const r of results.filter((x) => x.provider === "amazon-bedrock")) {
    assert.equal(r.body.model, r.id.slice("amazon-bedrock/".length), "the Bedrock model id is sent as named");
    assert.equal(JSON.stringify(r.body).includes('"disabled"'), false, r.id);
  }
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
