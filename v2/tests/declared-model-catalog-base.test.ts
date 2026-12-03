/**
 * A tenant's declared model whose id ends in a known Anthropic catalog id inherits that entry's thinking-level map
 * and its undeclared capabilities. Bedrock GovCloud's ids (`us-gov.anthropic.claude-opus-5-5`) are not in pi-ai's
 * Bedrock catalog, so a tenant declares them on its provider record; without the catalog's map (`off: null`) an
 * unset level sent `thinking: {type: "disabled"}`, which Claude Opus 5.5, Sonnet 5.5 and Fable 5.1 refuse with a 400.
 *
 * Asserted on the request body pi-ai actually builds: a GovCloud id sends exactly what the commercial Bedrock id of
 * the same model sends (the path production runs), unset and at each level. With a level set, that body is
 * `thinking: {type: "enabled", budget_tokens}` (pi-ai's Bedrock catalog has no `forceAdaptiveThinking`); Anthropic's
 * docs say Claude 4.7+ rejects it. That is the commercial path's behaviour, flagged separately and not changed here:
 * this test only pins that GovCloud and commercial stay the same.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import { declaredModelCatalogBase } from "../worker/src/model-catalog-data.ts";
import { buildPiModels, modelImageInput, parsePiModelRef } from "../worker/src/pi/models.ts";
import type { Env, ProviderCredentials } from "../worker/src/types.ts";

const ENV = { CAMELFS_BACKEND: "cloudflare", STRIPE_MODE: "live" } as unknown as Env;
const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-1"];
const LEVELS = [undefined, "low", "high"] as const;

/** A GovCloud Bedrock record, as a tenant writes it: Anthropic Messages on bedrock-runtime, the ids declared. */
function govRecord(declared: Record<string, NonNullable<ProviderCredentials["models"]>[string]>): ProviderCredentials {
  return {
    provider: "amazon-bedrock",
    apiKey: "bedrock-api-key",
    baseUrl: "https://bedrock-runtime.us-gov-west-1.amazonaws.com",
    models: declared,
  };
}

async function body(rawModel: string, record: ProviderCredentials, level: (typeof LEVELS)[number]) {
  const ref = parsePiModelRef(rawModel, ENV);
  const models = await buildPiModels({ env: ENV, tenantId: "t_gov", rawModel, prefetchedCredentials: { [ref.provider]: record } });
  const model = models.getModel(ref.provider, ref.modelId);
  assert.ok(model, `${rawModel}: not registered`);
  const ctl = new AbortController();
  let out: Record<string, unknown> | undefined;
  const stream = models.streamSimple(model, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }), {
    signal: ctl.signal,
    maxTokens: 32_000,
    ...(level ? { reasoning: level } : {}),
    onPayload: (payload: unknown) => {
      out = payload as Record<string, unknown>;
      ctl.abort();
      return undefined;
    },
    fetch: (async () => new Response("{}", { status: 400 })) as typeof fetch,
  });
  for await (const _ of stream) {
    // drain: aborted as soon as the body is built
  }
  assert.ok(out, `${rawModel}: no request body`);
  return { model, body: out };
}

test("declaredModelCatalogBase: a region-prefixed Bedrock id takes Bedrock's own Anthropic entry", () => {
  for (const id of MODELS) {
    assert.equal(declaredModelCatalogBase("amazon-bedrock", `us-gov.anthropic.${id}`)?.id, `amazon-bedrock/anthropic.${id}`);
  }
  // Another provider (a gateway) takes Anthropic's own entry.
  assert.equal(declaredModelCatalogBase("my-gateway", "vendor/claude-opus-5-5")?.id, "anthropic/claude-opus-5-5");
  // Only a whole id after "." or "/": no partial names, no other models, and an exact catalog id is the catalog's.
  assert.equal(declaredModelCatalogBase("amazon-bedrock", "us-gov.anthropic.claude-opus-5-5-v1:0"), undefined);
  assert.equal(declaredModelCatalogBase("amazon-bedrock", "us-gov.anthropic.xclaude-opus-5-5"), undefined);
  assert.equal(declaredModelCatalogBase("amazon-bedrock", "us-gov.meta.llama-5"), undefined);
  assert.equal(declaredModelCatalogBase("amazon-bedrock", "us.anthropic.claude-opus-5-5"), undefined);
});

test("GovCloud Claude 5.5 / Fable 5.1 declared ids send what the commercial Bedrock id sends, unset and at each level", async () => {
  for (const id of MODELS) {
    const gov = `us-gov.anthropic.${id}`;
    // The declaration a GovCloud tenant writes: its limits and reasoning, nothing about thinking.
    const record = govRecord({ [gov]: { contextWindow: 200_000, maxTokens: 64_000, reasoning: true } });
    const commercial: ProviderCredentials = { provider: "amazon-bedrock", apiKey: "bedrock-api-key", baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com" };
    for (const level of LEVELS) {
      const g = await body(`amazon-bedrock/${gov}`, record, level);
      const c = await body(`amazon-bedrock/us.anthropic.${id}`, commercial, level);
      console.log(`BODY ${gov} level=${level ?? "unset"} ${JSON.stringify({ thinking: g.body.thinking, output_config: g.body.output_config, max_tokens: g.body.max_tokens })}`);
      assert.equal(g.body.model, gov, "the declared id is sent as named");
      if (level === undefined) {
        assert.equal("thinking" in g.body, false, `${gov}: an unset level sends no thinking field (5.5 refuses type disabled)`);
      }
      assert.equal(JSON.stringify(g.body).includes('"disabled"'), false, `${gov} level=${level}`);
      assert.deepEqual({ ...g.body, model: null }, { ...c.body, model: null }, `${gov} level=${level ?? "unset"}`);
    }
  }
});

test("a declared id inherits reasoning and image input it leaves out; what it declares wins", async () => {
  const gov = "us-gov.anthropic.claude-opus-5-5";
  const inherited = await body(`amazon-bedrock/${gov}`, govRecord({ [gov]: { contextWindow: 200_000, maxTokens: 64_000 } }), undefined);
  assert.equal(inherited.model.reasoning, true);
  assert.deepEqual(inherited.model.input, ["text", "image"]);
  assert.equal("thinking" in inherited.body, false);
  assert.equal(modelImageInput(`amazon-bedrock/${gov}`, ENV, { "amazon-bedrock": { [gov]: { contextWindow: 200_000, maxTokens: 64_000 } } }), true);

  const declared = await body(`amazon-bedrock/${gov}`, govRecord({ [gov]: { contextWindow: 100_000, maxTokens: 8_000, reasoning: false, input: ["text"] } }), undefined);
  assert.equal(declared.model.reasoning, false);
  assert.deepEqual(declared.model.input, ["text"]);
  assert.equal(declared.model.contextWindow, 100_000);
  assert.equal(declared.model.cost.input, 0, "a declared model is never priced from the catalog");
  assert.equal("thinking" in declared.body, false);
});

test("a declared reasoning id the catalog does not know keeps pi-ai's behaviour (no map to inherit)", async () => {
  const id = "us-gov.meta.llama-5";
  const r = await body(`amazon-bedrock/${id}`, govRecord({ [id]: { contextWindow: 128_000, maxTokens: 8_000, reasoning: true } }), undefined);
  assert.equal(r.model.thinkingLevelMap, undefined);
  assert.deepEqual(r.body.thinking, { type: "disabled" });
});
