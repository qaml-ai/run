import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { lookupCatalogModel, v2ModelCatalog, type ModelCostSpec } from "../worker/src/model-catalog-data.ts";
import {
  assertPlatformModelPriced,
  buildPiModels,
  calculatePiCostUsd,
  compactReserveTokens,
  getModelContextWindow,
  hasKnownModelPrice,
  isReasoningModel,
  modelPriceStatus,
  responseCost,
  responseCostUsd,
} from "../worker/src/pi/models.ts";
import { buildBillingUsageEvent } from "../worker/src/pi/extensions.ts";
import { DEFAULT_COMPACTION_POLICY } from "@earendil-works/pi-durable";
import { ApiError, type Env } from "../worker/src/types.ts";

// Providers camelRun prices statically in the catalog (see `platformHas` in worker/src/models.ts).
// OpenRouter (`openrouter/*`) models have `cost: null` in the catalog (billed at cost via OpenRouter).
const PLATFORM_PROVIDERS = new Set(["openai", "azure", "anthropic", "gemini", "openrouter"]);
const STATIC_PRICE_PROVIDERS = new Set(["openai", "azure", "anthropic", "gemini"]);
const SNAPSHOT_PATH = fileURLToPath(new URL("./fixtures/platform-model-prices.json", import.meta.url));

type SnapshotRow = [id: string, cost: ModelCostSpec];

function currentSnapshot(): SnapshotRow[] {
  return v2ModelCatalog()
    .filter((m): m is typeof m & { cost: ModelCostSpec } => STATIC_PRICE_PROVIDERS.has(m.provider) && m.cost !== null)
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
  let openrouterCount = 0;
  for (const m of v2ModelCatalog()) {
    if (!m.cost) {
      openrouterCount += 1;
      assert.equal(m.provider, "openrouter", m.id);
      assert.ok(m.contextWindow > 0 && m.maxTokens > 0, `${m.id} missing limits`);
      assert.equal(typeof m.reasoning, "boolean", m.id);
      assert.equal(modelPriceStatus(m.id), m.modelId.endsWith(":free") ? "free" : "cost_reported", m.id);
      assert.doesNotThrow(() => assertPlatformModelPriced(m.id, false), m.id);
      continue;
    }
    const zero = m.cost.input <= 0 && m.cost.output <= 0;
    assert.equal(hasKnownModelPrice(m.id), !zero || modelPriceStatus(m.id) !== "unknown", m.id);
    if (!PLATFORM_PROVIDERS.has(m.provider)) continue;
    const cost = calculatePiCostUsd(m.id, 1_000_000, 1_000_000);
    if (!zero) assert.ok(cost > 0, `${m.id} priced at zero`);
    // 1M tokens in and out must cost exactly the catalogued per-Mtok rates, never the default fallback.
    if (m.cost.tiers) continue; // 1M tokens lands in a tier; tiers are pinned by the snapshot test
    assert.equal(cost, Number((m.cost.input + m.cost.output).toFixed(8)), `${m.id} does not bill at its catalogued rate`);
  }
  assert.ok(openrouterCount >= 373, `expected >= 373 openrouter catalog rows, got ${openrouterCount}`);
});

test("bare Grok and retired Gemini ids do not inherit provider-qualified static rows", () => {
  for (const model of ["grok-4.3", "gemini-3.1-flash-lite-preview"]) {
    assert.equal(modelPriceStatus(model), "unknown", model);
    assert.equal(getModelContextWindow(model), null, model);
    assert.equal(isReasoningModel(model), false, model);
  }
});

test("Pi compacts OpenAI Astra against the full window, independently of its 272k price tier", async () => {
  const registry = await buildPiModels({
    env: {} as Env, tenantId: "test", rawModel: "gpt-6.3-astra",
    prefetchedCredentials: { openai: null, "openai-responses": null },
  });
  const model = registry.getModel("openai", "gpt-6.3-astra")!;
  assert.equal(model.api, "openai-responses");
  assert.equal(model.contextWindow, 1_050_000);
  assert.equal(model.contextWindow, lookupCatalogModel("openai/gpt-6.3-astra")!.contextWindow);
  const blocking = model.contextWindow - compactReserveTokens(model.contextWindow);
  assert.equal(blocking, 892_500);
  assert.ok(blocking - DEFAULT_COMPACTION_POLICY.backgroundTokens > 272_000);
});

test("OpenAI gpt-6.3-astra prices the whole request by total input including cached tokens", () => {
  for (const model of ["openai/gpt-6.3-astra", "gpt-6.3-astra"]) {
    assert.equal(modelPriceStatus(model), "priced");
    assert.equal(getModelContextWindow(model), 1_050_000);
    // 200k uncached, 50k read, 22k written and 10k output. One more input token changes all four rates.
    assert.equal(calculatePiCostUsd(model, 272_000, 10_000, 0, 50_000, 22_000), 2.24);
    assert.equal(calculatePiCostUsd(model, 272_001, 10_000, 0, 50_000, 22_000), 4.280016);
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

test("guard: no platform model bills $0 unless it is free (an openrouter :free id) or billed from reported cost", () => {
  const offenders: string[] = [];
  for (const m of v2ModelCatalog()) {
    if (!PLATFORM_PROVIDERS.has(m.provider)) continue;
    if (m.cost && (m.cost.input > 0 || m.cost.output > 0)) {
      assert.equal(modelPriceStatus(m.id), "priced", m.id);
      continue;
    }
    const status = modelPriceStatus(m.id);
    if (status === "free" && m.provider === "openrouter" && m.modelId.endsWith(":free")) continue;
    if (status === "cost_reported" && m.provider === "openrouter") continue;
    if (status === "unknown") {
      // Refused on platform credits rather than billed $0.
      assert.throws(() => assertPlatformModelPriced(m.id, false), (e: unknown) => (e as ApiError).code === "model_price_unknown");
      continue;
    }
    offenders.push(`${m.id} (${status})`);
  }
  assert.deepEqual(offenders, []);
});

test("Muse Ember 1.1: the :free id is free; the paid id (no OpenRouter endpoints) is not catalogued", () => {
  assert.equal(modelPriceStatus("openrouter/meta/muse-ember-1.1:free"), "free");
  assert.doesNotThrow(() => assertPlatformModelPriced("openrouter/meta/muse-ember-1.1:free", false));
  assert.equal(modelPriceStatus("openrouter/meta/muse-ember-1.1"), "unknown");
});

test("0-priced and variable OpenRouter routers bill OpenRouter's reported cost, never $0", () => {
  for (const model of ["openrouter/openrouter/auto", "openrouter/auto", "openrouter/openrouter/auto-beta",
    "openrouter/typesafe/jev-router", "openrouter/openrouter/free"]) {
    assert.equal(modelPriceStatus(model), "cost_reported", model);
    assert.doesNotThrow(() => assertPlatformModelPriced(model, false), model);
  }
  const msg = (model: string, cost: Record<string, unknown>) =>
    ({
      provider: "openrouter",
      model,
      stopReason: "stop",
      usage: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0, cost: { total: 0, ...cost } },
    }) as never;
  const api = { conversationId: 1, taskId: 1 } as never;
  // Agent turns: the reported cost.
  assert.equal(
    buildBillingUsageEvent(msg("openrouter/auto", { total: 0.0042, totalFromProvider: true }), api, "response").costUsd,
    0.0042,
  );
  // /v2/runs and /v2/decisions use the same rule.
  assert.equal(responseCostUsd("openrouter/typesafe/jev-router", msg("typesafe/jev-router", { total: 0.01, totalFromProvider: true })), 0.01);
  // No reported cost: nothing is guessed. The cost is pending on the generation id, read from OpenRouter afterwards.
  const unreported = buildBillingUsageEvent({ ...(msg("openrouter/auto", {}) as object), responseId: "gen-123" } as never, api, "response");
  assert.equal(unreported.costUsd, 0);
  assert.deepEqual(unreported.costPending, { generationId: "gen-123", estimateUsd: 0.21 });
  assert.deepEqual(responseCost("openrouter/openrouter/auto", msg("openrouter/auto", {})), { costUsd: 0, pending: { generationId: null, estimateUsd: 0.21 } });
  // A genuinely free :free model stays $0.
  const freeModel = v2ModelCatalog().find((m) => m.provider === "openrouter" && m.modelId.endsWith(":free"));
  assert.ok(freeModel);
  assert.equal(modelPriceStatus(freeModel.id), "free");
  assert.equal(responseCostUsd(freeModel.id, msg(freeModel.modelId, {})), 0);
  // A 0-priced model off OpenRouter has no cost report to bill from: refused on platform credits.
  const zeroElsewhere = v2ModelCatalog().find((m) => m.provider === "gemini" && m.cost && m.cost.input === 0 && m.cost.output === 0);
  if (zeroElsewhere) {
    assert.equal(modelPriceStatus(zeroElsewhere.id), "unknown", zeroElsewhere.id);
    assert.throws(() => assertPlatformModelPriced(zeroElsewhere.id, false));
    assert.doesNotThrow(() => assertPlatformModelPriced(zeroElsewhere.id, true), "BYOK is unaffected");
  }
});

test("no default price and no bare-id price: unknown is unknown", async () => {
  assert.throws(() => calculatePiCostUsd("acme/not-a-model", 1000, 1000), (e: unknown) => (e as ApiError).code === "model_price_unknown");
  assert.equal(calculatePiCostUsd("acme/not-a-model", 0, 0, 1000), 0.00003584, "VM time alone is still costed (standard-2, the default, at Cloudflare's cost)");
  // gpt-5 is OpenAI's: under another provider it is not priced as OpenAI's model.
  assert.equal(lookupCatalogModel("acme/gpt-5"), undefined);
  assert.equal(hasKnownModelPrice("acme/gpt-5"), false);
  assert.equal(getModelContextWindow("acme/gpt-5"), null);
  const msg = { provider: "acme", model: "x", stopReason: "stop", usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } as never;
  assert.deepEqual(responseCost("acme/x", msg), { costUsd: 0, unknown: true });
});

test("OpenRouter's generation record is the exact cost of an unreported response", async () => {
  const { fetchOpenRouterGenerationCost } = await import("../worker/src/pi/openrouter-generation.ts");
  const seen: string[] = [];
  const fake = (async (url: string, init?: RequestInit) => {
    seen.push(`${url} ${new Headers(init?.headers).get("authorization")}`);
    return url.includes("gen-ok") ? Response.json({ data: { total_cost: 0.00123 } }) : new Response("not yet", { status: 404 });
  }) as unknown as typeof fetch;
  assert.equal(await fetchOpenRouterGenerationCost("k", "gen-ok", fake), 0.00123);
  assert.equal(await fetchOpenRouterGenerationCost("k", "gen-lagging", fake), null, "not recorded yet: retried later, never guessed");
  assert.equal(seen[0], "https://openrouter.ai/api/v1/generation?id=gen-ok Bearer k");
});

test("OpenRouter's generation lookup checks the status first, releases error bodies and caps the record", async () => {
  const { fetchOpenRouterGenerationCost } = await import("../worker/src/pi/openrouter-generation.ts");
  // An error status whose body never finishes: null at once, and the body is cancelled rather than left open.
  let cancelled = false;
  const stalledError = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode("{")), cancel: () => void (cancelled = true) }),
      { status: 502 },
    )) as unknown as typeof fetch;
  const started = Date.now();
  assert.equal(await fetchOpenRouterGenerationCost("k", "gen-1", stalledError), null);
  assert.ok(Date.now() - started < 4000);
  assert.equal(cancelled, true);
  // A body far larger than any generation record is refused, not buffered.
  const huge = (async () =>
    new Response(JSON.stringify({ data: { total_cost: 0.5 }, pad: "x".repeat(1024 * 1024) }))) as unknown as typeof fetch;
  assert.equal(await fetchOpenRouterGenerationCost("k", "gen-2", huge), null);
});
