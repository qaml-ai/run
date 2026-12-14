import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { lookupCatalogModel } from "../worker/src/model-catalog-data.ts";
import { compactModelView, listV2Models, OPENROUTER_PRICING_NOTE, OPENROUTER_PRICING_URL } from "../worker/src/models.ts";
import { buildBillingUsageEvent } from "../worker/src/pi/extensions.ts";
import {
  assertPlatformModelPriced,
  calculatePiCostUsd,
  estimatePiCostUsd,
  getModelContextWindow,
  hasKnownModelPrice,
  modelPriceStatus,
  resolveTenantByokProvider,
  responseCost,
} from "../worker/src/pi/models.ts";
import { ensureOpenRouterPrices, resetOpenRouterPriceCache } from "../worker/src/pi/openrouter-prices.ts";

const realFetch = globalThis.fetch;
let fetchCalls = 0;
let fetchMode: "ok" | "fail" = "ok";

const MODELS_BODY = {
  data: [
    {
      id: "acme/new-model-1",
      context_length: 400_000,
      pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003" },
      architecture: { input_modalities: ["text", "image"] },
      top_provider: { max_completion_tokens: 64_000 },
    },
    { id: "acme/router-x", pricing: { prompt: "-1", completion: "-1" } },
    { id: "acme/free-model:free", context_length: 32_000, pricing: { prompt: "0", completion: "0" } },
    {
      id: "meta/muse-ember",
      context_length: 1_000_000,
      pricing: { prompt: "0.00000012", completion: "0.00000048" },
      top_provider: { max_completion_tokens: 64_000 },
    },
    {
      id: "deepseek/deepseek-v4.1-flash",
      context_length: 131_072,
      pricing: { prompt: "0.00000012", completion: "0.00000048", input_cache_read: "0.000000012" },
      top_provider: { max_completion_tokens: 65_536 },
    },
  ],
};

beforeEach(() => {
  resetOpenRouterPriceCache();
  fetchCalls = 0;
  fetchMode = "ok";
  globalThis.fetch = (async (input: unknown) => {
    assert.match(String(input), /^https:\/\/openrouter\.ai\/api\/v1\/models/);
    fetchCalls++;
    if (fetchMode === "fail") throw new Error("network down");
    return new Response(JSON.stringify(MODELS_BODY), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const env = {} as never;
const admit = (model: string) =>
  resolveTenantByokProvider(env, "t1", model, { model, keyScope: null, credentials: null }, null);

test("an unlisted OpenRouter model is admitted and billed at its fetched price", async () => {
  const model = "openrouter/acme/new-model-1";
  assert.equal(hasKnownModelPrice(model), false);
  const { isByok } = await admit(model);
  assert.equal(isByok, false);
  assert.equal(hasKnownModelPrice(model), true);
  assert.doesNotThrow(() => assertPlatformModelPriced(model, false));
  assert.equal(calculatePiCostUsd(model, 1_000_000, 1_000_000), 18);
  // 1M input of which 500k cached: 0.5M x $3 + 0.5M x $0.30
  assert.equal(calculatePiCostUsd(model, 1_000_000, 0, 0, 500_000), 1.65);
  assert.equal(getModelContextWindow(model), 400_000);
  await admit(model);
  assert.equal(fetchCalls, 1, "fresh table is not refetched");
});

test("free and router (-1) rows: free is priced at $0, a variable price is billed from OpenRouter's reported cost", async () => {
  await admit("openrouter/acme/free-model:free");
  assert.equal(hasKnownModelPrice("openrouter/acme/free-model:free"), true);
  assert.equal(modelPriceStatus("openrouter/acme/free-model:free"), "free");
  assert.equal(calculatePiCostUsd("openrouter/acme/free-model:free", 1e6, 1e6), 0);
  await admit("openrouter/acme/router-x");
  assert.equal(modelPriceStatus("openrouter/acme/router-x"), "cost_reported");
  assert.equal(hasKnownModelPrice("openrouter/acme/router-x"), true);
  // Not listed by OpenRouter at all: still unknown.
  assert.equal(hasKnownModelPrice("openrouter/acme/gone-model"), false);
});

test("provider-reported OpenRouter cost wins over the table for both catalogued and uncatalogued models", async () => {
  await admit("openrouter/acme/new-model-1");
  const usage = (cost: Record<string, unknown>, inTokens = 1000, outTokens = 1000) =>
    ({
      provider: "openrouter",
      model: "acme/new-model-1",
      stopReason: "stop",
      usage: { input: inTokens, output: outTokens, cacheRead: 0, cacheWrite: 0, cost: { total: 0, ...cost } },
    }) as never;
  const api = { conversationId: 1, taskId: 1 } as never;
  const reported = buildBillingUsageEvent(usage({ total: 0.0123, totalFromProvider: true }), api, "response");
  assert.equal(reported.costUsd, 0.0123);
  assert.equal(reported.costSource, "openrouter");
  // A provider-reported zero (free model) stays zero with costSource "openrouter".
  const freeReported = buildBillingUsageEvent(usage({ total: 0, totalFromProvider: true }), api, "response");
  assert.equal(freeReported.costUsd, 0);
  assert.equal(freeReported.costSource, "openrouter");
  // A computed total is not a provider receipt, even with a warm price table.
  const est = buildBillingUsageEvent(usage({ total: 99 }), api, "response");
  assert.equal(est.costUsd, 0);
  assert.deepEqual(est.costPending, { generationId: null, estimateUsd: 0.018 });
  // Catalogued OpenRouter models ALSO honor OpenRouter's reported cost first,.
  const catReported = buildBillingUsageEvent({ ...(usage({ total: 0.59, totalFromProvider: true }, 1_000_000, 1_000_000) as object), model: "deepseek/deepseek-v4.1-flash" } as never, api, "response");
  assert.equal(catReported.costUsd, 0.59);
  assert.equal(catReported.costSource, "openrouter");
  const catFallback = responseCost("openrouter/deepseek/deepseek-v4.1-flash", { ...(usage({}, 1_000_000, 1_000_000) as object), model: "deepseek/deepseek-v4.1-flash" } as never);
  assert.deepEqual(catFallback, { costUsd: 0, pending: { generationId: null, estimateUsd: 0.60 } });
  const emberReported = responseCost("openrouter/meta/muse-ember", { ...(usage({ total: 0.42, totalFromProvider: true }) as object), model: "meta/muse-ember" } as never);
  assert.equal(emberReported.costUsd, 0.42);
  assert.equal(emberReported.costSource, "openrouter");
});

test("a failed refresh serves the stale table", async () => {
  const model = "openrouter/acme/new-model-1";
  await admit(model);
  resetOpenRouterPriceCache(); // simulate isolate restart: memo gone ...
  // ... so seed an expired table the way the edge cache would, then fail the refresh
  const { seedOpenRouterPrices } = await import("../worker/src/pi/openrouter-prices.ts");
  seedOpenRouterPrices(
    { "acme/new-model-1": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3, contextWindow: 400_000, maxTokens: 64_000, reasoning: false, inputModalities: ["text"] } },
    Date.now() - 24 * 3600_000,
  );
  fetchMode = "fail";
  fetchCalls = 0;
  const { isByok } = await admit(model);
  assert.equal(isByok, false);
  assert.equal(fetchCalls, 1);
  assert.equal(hasKnownModelPrice(model), true);
  assert.equal(calculatePiCostUsd(model, 1_000_000, 1_000_000), 18);
  await admit(model);
  assert.equal(fetchCalls, 1, "failed refresh backs off instead of hammering OpenRouter");
});

test("a failed fetch with nothing cached fails closed with model_price_unknown", async () => {
  fetchMode = "fail";
  const model = "openrouter/acme/new-model-1";
  await admit(model);
  assert.equal(hasKnownModelPrice(model), false);
  assert.throws(
    () => assertPlatformModelPriced(model, false),
    (e: unknown) => (e as { code?: string }).code === "model_price_unknown",
  );
  assert.doesNotThrow(() => assertPlatformModelPriced(model, true), "BYOK is unaffected");
});

test("non-OpenRouter catalogued ids never touch the network; OpenRouter catalogued ids warm once and reuse cache", async () => {
  await admit("azure/gpt-6.1-terra");
  assert.equal(fetchCalls, 0);
  await admit("openrouter/meta/muse-ember");
  assert.equal(fetchCalls, 1);
  await admit("openrouter/deepseek/deepseek-v4.1-flash");
  assert.equal(fetchCalls, 1);
});

test("catalog metadata, fail-safe responseCost without live table, and listV2Models 'At cost via OpenRouter'", async () => {
  const deepseek = lookupCatalogModel("openrouter/deepseek/deepseek-v4.1-flash");
  assert.equal(deepseek?.cost, null);
  assert.equal(deepseek?.contextWindow, 1048576);
  assert.equal(deepseek?.maxTokens, 131072);
  fetchMode = "fail";
  await admit("openrouter/deepseek/deepseek-v4.1-flash");
  assert.equal(modelPriceStatus("openrouter/deepseek/deepseek-v4.1-flash"), "cost_reported");
  assert.deepEqual(
    responseCost("openrouter/deepseek/deepseek-v4.1-flash", { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash", stopReason: "stop", usage: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002, totalFromProvider: true } } } as never),
    { costUsd: 0.002, costSource: "openrouter" },
  );
  assert.deepEqual(
    responseCost("openrouter/deepseek/deepseek-v4.1-flash", { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash", stopReason: "stop", responseId: "gen-uncached", usage: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } as never),
    { costUsd: 0, pending: { generationId: "gen-uncached", estimateUsd: 0.21 } },
  );
  assert.throws(() => calculatePiCostUsd("openrouter/deepseek/deepseek-v4.1-flash", 1000, 1000), (e: unknown) => (e as { code?: string }).code === "model_price_unknown");
  assert.equal(calculatePiCostUsd("openrouter/meta/muse-ember-1.1:free", 1000, 1000), 0);

  resetOpenRouterPriceCache();
  fetchMode = "ok";
  await ensureOpenRouterPrices();
  const fakeEnv = { OPENROUTER_API_KEY: "k", OPENAI_API_KEY: "k", TENANT_DO: { idFromName: () => "t1", get: () => ({ listProviders: async () => [] }) } } as never;
  const full = await listV2Models(fakeEnv, "t1", { availableOnly: false });
  const listed = full.find((m) => m.id === "openrouter/deepseek/deepseek-v4.1-flash");
  const compact = compactModelView(listed!);
  assert.deepEqual([listed?.cost, listed?.pricingNote, listed?.pricingUrl], [null, OPENROUTER_PRICING_NOTE, OPENROUTER_PRICING_URL]);
  assert.deepEqual([compact.cost, compact.pricingNote, compact.pricingUrl], [null, OPENROUTER_PRICING_NOTE, OPENROUTER_PRICING_URL]);
  assert.ok(full.find((m) => m.id === "openai/gpt-5")?.cost?.input);
});

test("a models response that never ends is capped, not buffered without bound; an error body is cancelled", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => void warnings.push(args.map(String).join(" ")));
  let cancelled = false;
  const chunk = new Uint8Array(1024 * 1024).fill(32);
  globalThis.fetch = (async () =>
    new Response(new ReadableStream<Uint8Array>({ pull: (c) => c.enqueue(chunk), cancel: () => void (cancelled = true) }), {
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  const { ensureOpenRouterPrices } = await import("../worker/src/pi/openrouter-prices.ts");
  await ensureOpenRouterPrices();
  assert.equal(cancelled, true, "the endless body is cancelled at the cap");
  assert.equal(hasKnownModelPrice("openrouter/acme/new-model-1"), false);
  assert.match(warnings.join("\n"), /openrouter models: body is larger than \d+ bytes/);

  resetOpenRouterPriceCache();
  warnings.length = 0;
  cancelled = false;
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(new TextEncoder().encode('{"error":{"message":"Rate limit exceeded"}}')),
        cancel: () => void (cancelled = true),
      }),
      { status: 429 },
    )) as typeof fetch;
  await ensureOpenRouterPrices();
  assert.equal(cancelled, true, "the error body is released, not left open");
  assert.match(warnings.join("\n"), /openrouter models: HTTP 429: Rate limit exceeded/);
});

test("1214 uses UTC windows in one cached table, and only receipts settle charges", async (t) => {
  const id = "deepseek/deepseek-v4.1-flash-1214";
  const model = "openrouter/" + id;
  const alias = "camelrun/deepseek-flash";
  const cat = lookupCatalogModel(model)!;
  assert.deepEqual([cat.contextWindow, cat.maxTokens, cat.input, cat.reasoning, cat.cost],
    [1_048_576, 393_216, ["text", "image"], true, null]);
  const base = { prompt: "0.00000015", completion: "0.0000006", input_cache_read: "0.000000003" };
  const peak = { prompt: "0.0000003", completion: "0.0000012", input_cache_read: "0.000000006" };
  const utc_days = ["monday", "tuesday", "wednesday", "thursday", "friday"];
  globalThis.fetch = async () => Response.json({ data: [{ id, pricing: { ...base, overrides: [
    { utc_days: ["saturday", "sunday"], ...base },
    { utc_days, utc_start: 0, utc_end: 100, ...base },
    { utc_days, utc_start: 100, utc_end: 400, ...peak },
    { utc_days, utc_start: 400, utc_end: 600, ...base },
    { utc_days, utc_start: 600, utc_end: 1000, ...peak },
    { utc_days, utc_start: 1000, utc_end: 0, ...base },
  ] } }] });
  const clock = t.mock.timers;
  clock.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 14) });
  await ensureOpenRouterPrices();
  for (const [time, multiplier] of [
    ["14T00:59", 1], ["14T01:00", 2], ["14T03:59", 2], ["14T04:00", 1],
    ["14T05:59", 1], ["14T06:00", 2], ["14T09:59", 2], ["14T10:00", 1],
    ["18T01:30", 2], ["19T02:00", 1], ["20T07:00", 1],
  ] as const) {
    clock.setTime(Date.parse(`2026-12-${time}:00Z`));
    assert.equal(estimatePiCostUsd(alias, 1e6, 0), 0.15 * multiplier, time);
    assert.equal(calculatePiCostUsd(model, 0, 1e6), 0.6 * multiplier, time);
    assert.equal(calculatePiCostUsd(alias, 1e6, 0, 0, 1e6), 0.003 * multiplier, time);
  }
  const message = { provider: "openrouter", model: id, responseId: "gen-1214", stopReason: "stop",
    usage: { input: 1000, output: 1000, cost: { total: 0.123, totalFromProvider: true } } };
  assert.deepEqual(responseCost(alias, message as never), { costUsd: 0.123, costSource: "openrouter" });
  message.usage.cost.totalFromProvider = false;
  assert.deepEqual(responseCost(alias, message as never), { costUsd: 0, pending: { generationId: "gen-1214", estimateUsd: 0.00075 } });
});

test("UTC overrides distinguish day-only, midnight, overlapping and wrapping windows from base", async (t) => {
  const clock = t.mock.timers;
  clock.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 14) });
  const model = "openrouter/acme/schedule";
  globalThis.fetch = async () => Response.json({ data: [{
    id: "acme/schedule",
    pricing: { prompt: "0.000001", completion: "0.000002", overrides: [
      { utc_days: ["saturday", "sunday"], prompt: "0.000003" },
      { utc_days: ["monday"], utc_start: 1000, utc_end: 0, prompt: "0.000004" },
      { utc_start: 1500, utc_end: 100, prompt: "0.000050", completion: "0.000250" },
    ] },
  }] });
  await ensureOpenRouterPrices();
  for (const [time, input] of [
    ["14T09:59", 1], ["14T10:00", 4], ["14T23:59", 4], // First match wins.
    ["15T00:00", 50], ["15T00:59", 50], ["15T01:00", 1],
    ["15T14:59", 1], ["15T15:00", 50], ["15T23:59", 50],
    ["19T00:00", 3], ["20T12:00", 3],
  ] as const) {
    clock.setTime(Date.parse(`2026-12-${time}:00Z`));
    assert.equal(estimatePiCostUsd(model, 1e6, 0), input, time);
  }
  // The conservative ceiling includes windows even while they are inactive.
  assert.equal(estimatePiCostUsd("openrouter/acme/unknown", 1e6, 1e6), 300);
});
