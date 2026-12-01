import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { lookupCatalogModel, V2_MODEL_CATALOG, type ModelCostSpec } from "../worker/src/model-catalog-data.ts";
import {
  assertPlatformModelPriced,
  calculatePiCostUsd,
  getModelContextWindow,
  hasKnownModelPrice,
} from "../worker/src/pi/models.ts";
import { ApiError } from "../worker/src/types.ts";

// Providers camelRun can bill on the platform key (see `platformHas` in worker/src/models.ts).
const PLATFORM_PROVIDERS = new Set(["openai", "azure", "anthropic", "gemini", "openrouter"]);
const SNAPSHOT_PATH = fileURLToPath(new URL("./fixtures/platform-model-prices.json", import.meta.url));
const DEFAULT_PRICE_COST_1M = 0.5 + 2; // calculatePiCostUsd's silent fallback for 1M in + 1M out

type SnapshotRow = [id: string, cost: ModelCostSpec];

function currentSnapshot(): SnapshotRow[] {
  return V2_MODEL_CATALOG.filter((m) => PLATFORM_PROVIDERS.has(m.provider))
    .map((m): SnapshotRow => [m.id, m.cost])
    .sort((a, b) => a[0].localeCompare(b[0]));
}

test("platform model prices are pinned: a pi-ai bump that drops or reprices a model fails here", () => {
  const current = currentSnapshot();
  if (process.env.UPDATE_MODEL_PRICES === "1" || !existsSync(SNAPSHOT_PATH)) {
    writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(current)}\n`);
  }
  const pinned = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as SnapshotRow[];
  const byId = new Map(current);
  const dropped: string[] = [];
  const repriced: string[] = [];
  for (const [id, cost] of pinned) {
    const now = byId.get(id);
    if (!now) dropped.push(id);
    else if (JSON.stringify(now) !== JSON.stringify(cost)) {
      repriced.push(`${id}: ${JSON.stringify(cost)} -> ${JSON.stringify(now)}`);
    }
  }
  const hint =
    "Add dropped models back as rows in STATIC_CATALOG_ROWS (worker/src/model-catalog-data.ts) with their last real " +
    "price; if a reprice is intentional, regenerate with UPDATE_MODEL_PRICES=1 and review the diff.";
  assert.deepEqual(dropped, [], `models lost their price (they would bill at the default rate): ${hint}`);
  assert.deepEqual(repriced, [], `models were repriced: ${hint}`);
});

test("every catalogued platform model resolves to a known, non-default price", () => {
  for (const m of V2_MODEL_CATALOG) {
    assert.equal(hasKnownModelPrice(m.id), true, m.id);
    if (!PLATFORM_PROVIDERS.has(m.provider)) continue;
    const free = m.cost.input === 0 && m.cost.output === 0;
    const cost = calculatePiCostUsd(m.id, 1_000_000, 1_000_000);
    if (!free) assert.ok(cost > 0, `${m.id} priced at zero`);
    // 1M tokens in and out must cost exactly the catalogued per-Mtok rates, never the default fallback.
    if (m.cost.tiers) continue; // 1M tokens lands in a tier; tiers are pinned by the snapshot test
    assert.equal(cost, Number((m.cost.input + m.cost.output).toFixed(8)), `${m.id} does not bill at its catalogued rate`);
  }
});

test("models pi-ai 1.7.0 dropped keep their pi-ai 1.6.0 prices and context windows", () => {
  // [model, input, output, cacheRead, contextWindow] in USD per Mtok
  const retired: Array<[string, number, number, number, number]> = [
    ["gpt-4", 30, 60, 0, 8192],
    ["gpt-4-turbo", 10, 30, 0, 128000],
    ["gpt-4.1-nano", 0.1, 0.4, 0.025, 1047576],
    ["gpt-4o-2024-05-13", 5, 15, 0, 128000],
    ["gpt-5-chat-latest", 1.25, 10, 0.125, 128000],
    ["gpt-5.3-codex-spark", 1.75, 14, 0.175, 128000],
    ["o1", 15, 60, 7.5, 200000],
    ["o1-pro", 150, 600, 0, 200000],
    ["o3-mini", 1.1, 4.4, 0.55, 200000],
    ["o4-mini", 1.1, 4.4, 0.275, 200000],
  ];
  for (const provider of ["openai", "azure"]) {
    for (const [id, input, output, cacheRead, ctx] of retired) {
      const model = `${provider}/${id}`;
      assert.equal(calculatePiCostUsd(model, 1_000_000, 0), input, `${model} input`);
      assert.equal(calculatePiCostUsd(model, 0, 1_000_000), output, `${model} output`);
      if (cacheRead > 0) assert.equal(calculatePiCostUsd(model, 1_000_000, 0, 0, 1_000_000), cacheRead, `${model} cache`);
      assert.equal(getModelContextWindow(model), ctx, `${model} context`);
    }
  }
  assert.equal(calculatePiCostUsd("openai/o1-pro", 1_000_000, 1_000_000), 750);
  assert.equal(calculatePiCostUsd("google/gemini-2.5-computer-use-preview-10-2025", 1_000_000, 1_000_000), 11.25);
  assert.equal(calculatePiCostUsd("gemini/gemini-3.1-flash-lite-preview", 1_000_000, 1_000_000), 1.75);
  assert.equal(lookupCatalogModel("openai/o1-pro")?.reasoning, true);
});

test("a platform-billed run on a model with no known price fails closed with 400 model_price_unknown", () => {
  for (const model of ["openai/o1-pro-renamed", "openrouter/acme/never-heard-of-it", "anthropic/claude-nope-9", "groq-preview/new-model"]) {
    assert.equal(hasKnownModelPrice(model), false, model);
    assert.throws(
      () => assertPlatformModelPriced(model, false),
      (err: unknown) =>
        err instanceof ApiError && err.status === 400 && err.code === "model_price_unknown" && err.message.includes(model),
      model,
    );
  }
});

test("BYOK, mock, virtual aliases and catalogued models are not blocked by the price check", () => {
  // BYOK / custom providers are billed $0, so an unpriced model keeps working.
  assert.doesNotThrow(() => assertPlatformModelPriced("groq-preview/new-model", true));
  assert.doesNotThrow(() => assertPlatformModelPriced("openai/o1-pro-renamed", true));
  for (const model of ["mock", "mock/default", "camelrun/default", "camelrun/fast", "camelrun/strong", "muse-ember", "openai/o1-pro", "azure/gpt-6.1-terra"]) {
    assert.doesNotThrow(() => assertPlatformModelPriced(model, false), model);
  }
});
