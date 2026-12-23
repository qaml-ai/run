import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { lookupCatalogModel, v2ModelCatalog } from "../worker/src/model-catalog-data.ts";
import {
  modelUnavailableReason,
  PLATFORM_KEY_REFUSED_IDS,
  RETIRED_MODEL_IDS,
} from "../worker/src/model-availability.ts";
import { modelPriceStatus } from "../worker/src/pi/models.ts";
import { resetOpenRouterPriceCache, seedOpenRouterPrices } from "../worker/src/pi/openrouter-prices.ts";

afterEach(() => resetOpenRouterPriceCache());

const PLATFORM_ENV = {
  OPENAI_API_KEY: "k",
  ANTHROPIC_API_KEY: "k",
  GEMINI_API_KEY: "k",
  OPENROUTER_API_KEY: "k",
  AZURE_OPENAI_SOL_API_KEY: "k",
  AZURE_OPENAI_SOL_ENDPOINT: "https://sol.example",
} as never;
const none = new Set<string>();
const entry = (id: string) => {
  const m = lookupCatalogModel(id);
  assert.ok(m, `catalog has ${id}`);
  return m;
};
const reason = (id: string, env = PLATFORM_ENV, configured: Set<string> = none, scope: string | null = null) =>
  modelUnavailableReason(entry(id), env, configured, scope);

test(":batch variants are never offered", () => {
  const batch = v2ModelCatalog().filter((m) => m.modelId.endsWith(":batch"));
  assert.ok(batch.length > 0);
  for (const m of batch) assert.equal(modelUnavailableReason(m, PLATFORM_ENV, new Set(["openrouter"]), null), "batch_only");
});

test("retired billing rows stay priced but are not offered, even with the tenant's own key", () => {
  for (const id of ["openai/o1", "openai/o1-pro", "openai/o3-mini", "openai/o4-mini", "openai/gpt-4", "openai/gpt-4-turbo",
    "openai/gpt-4.1-nano", "openai/gpt-4o-2024-05-13", "openai/gpt-5-chat-latest", "openai/gpt-5.3-codex-spark"]) {
    assert.ok(RETIRED_MODEL_IDS.has(id));
    const expected = id === "openai/gpt-5.3-codex-spark" ? "retired" : "model_retired";
    assert.equal(reason(id), expected, id);
    assert.equal(reason(id, PLATFORM_ENV, new Set(["openai"])), expected, id);
    assert.equal(modelPriceStatus(id), "priced", `${id} still bills`);
  }
});

test("ids the platform key is refused for are offered only with the tenant's own key", () => {
  for (const id of PLATFORM_KEY_REFUSED_IDS) {
    if (!lookupCatalogModel(id) || lookupCatalogModel(id)!.id !== id) continue;
    assert.equal(reason(id), "not_offered_by_provider", id);
    const provider = id.slice(0, id.indexOf("/"));
    assert.equal(reason(id, PLATFORM_ENV, new Set([provider])), undefined, id);
  }
  assert.equal(reason("gemini/gemini-2.5-flash-lite"), "not_offered_by_provider");
  assert.equal(reason("gemini/gemini-3.8-flash"), undefined, "Gemini is platform-available");
});

test("key reasons: tenant key, platform key missing, key scope, providers the platform never serves", () => {
  assert.equal(reason("openai/gpt-6-luna"), undefined);
  assert.equal(reason("openai/gpt-6-luna", {} as never), "platform_key_missing");
  assert.equal(reason("openai/gpt-6-luna", {} as never, new Set(["openai-responses"])), undefined);
  assert.equal(reason("openai/gpt-6-luna", PLATFORM_ENV, none, "scope-a"), "scope_excludes_platform");
  assert.equal(reason("openai/gpt-6-luna", PLATFORM_ENV, new Set(["openai"]), "scope-a"), undefined);
  const xai = v2ModelCatalog().find((m) => m.provider === "xai");
  assert.ok(xai);
  assert.equal(modelUnavailableReason(xai, PLATFORM_ENV, none, null), "no_tenant_key");
  assert.equal(modelUnavailableReason(xai, PLATFORM_ENV, new Set(["xai"]), null), undefined);
  assert.equal(reason("azure/gpt-6.1-terra"), undefined);
  assert.equal(reason("azure/gpt-6.1-terra", {} as never), "platform_key_missing");
});

test("a 0-priced model only the platform key could serve, with no reported cost to bill from, is unpriced", () => {
  const zero = v2ModelCatalog().find((m) => m.provider === "gemini" && m.cost && m.cost.input === 0 && m.cost.output === 0);
  assert.ok(zero, "the catalog has a 0-priced Gemini model (gemma)");
  assert.equal(modelUnavailableReason(zero, PLATFORM_ENV, none, null), "unpriced");
  assert.equal(modelUnavailableReason(zero, PLATFORM_ENV, new Set(["gemini"]), null), undefined, "BYOK is not billed");
  assert.equal(reason("openrouter/openrouter/auto"), undefined, "routers bill OpenRouter's reported cost");
});

test("OpenRouter ids missing from the live list are not offered; without a cached list nothing is said", () => {
  assert.equal(reason("openrouter/meta/muse-ember"), undefined);
  assert.equal(reason("openrouter/minimax/minimax-m1"), undefined, "no live list cached");
  seedOpenRouterPrices({}, Date.now(), { "meta/muse-ember": "priced", "openrouter/auto": "variable" });
  assert.equal(reason("openrouter/meta/muse-ember"), undefined);
  assert.equal(reason("openrouter/openrouter/auto"), undefined);
  assert.equal(reason("openrouter/minimax/minimax-m1"), "not_offered_by_provider");
  assert.equal(
    reason("openrouter/minimax/minimax-m1", PLATFORM_ENV, new Set(["openrouter"])),
    "not_offered_by_provider",
    "a tenant's OpenRouter key cannot serve it either",
  );
});

test("guard: every model offered on platform keys has a price to bill", () => {
  for (const m of v2ModelCatalog()) {
    if (modelUnavailableReason(m, PLATFORM_ENV, none, null)) continue;
    assert.notEqual(modelPriceStatus(m.id), "unknown", m.id);
    if (!m.cost || (m.cost.input <= 0 && m.cost.output <= 0)) {
      assert.ok(["free", "cost_reported"].includes(modelPriceStatus(m.id)), m.id);
    }
  }
});
