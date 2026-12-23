/**
 * Models their provider retired (PROVIDER_RETIRED_MODELS): listed unavailable with their replacement, refused with
 * `400 model_retired` wherever a model is named, never sent to the provider, and
 * still priced for usage already recorded on them. The HTTP surfaces (native API, both facades, an existing agent's
 * run) are in retired-models-e2e.test.ts.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai";
import {
  lookupCatalogModel,
  modelRetirement,
  PROVIDER_RETIRED_MODELS,
  v2ModelCatalog,
} from "../worker/src/model-catalog-data.ts";
import { assertModelNotRetired, modelUnavailableReason, retirementOf } from "../worker/src/model-availability.ts";
import { aliasTargetRetirement, storedModelId } from "../worker/src/model-ids.ts";
import { camelModelFor, normalizeModel } from "../worker/src/compat/anthropic/mapping.ts";
import { requireModel } from "../worker/src/compat/openai/mapping.ts";
import { mapV1Model } from "../worker/src/v1-migration-plan.ts";
import { buildPiModels, calculatePiCostUsd, modelPriceStatus, responseCost } from "../worker/src/pi/models.ts";
import { ApiError, extractApiError, type Env } from "../worker/src/types.ts";

const HAIKU_35 = "anthropic/claude-3-5-haiku-latest";
const HAIKU_55 = "anthropic/claude-haiku-5-5";
const HAIKU_MESSAGE = "Claude Haiku 3.5 (`anthropic/claude-3-5-haiku-latest`) was retired by Anthropic; use `anthropic/claude-haiku-5-5`";

/** Every retired id the catalog has a row for (its price is kept). */
const RETIRED_CATALOG_IDS = [
  "anthropic/claude-3-5-haiku-latest",
  "anthropic/claude-sonnet-4-0",
  "anthropic/claude-sonnet-4-5",
  "anthropic/claude-sonnet-4-5-20250929",
  "openai/gpt-5-nano", "openai/gpt-5", "openai/gpt-5-mini", "openai/gpt-5-pro", "openai/o3", "openai/o3-pro",
  "openai/gpt-4", "openai/gpt-4-turbo", "openai/gpt-4.1-nano", "openai/gpt-4o-2024-05-13", "openai/gpt-5-chat-latest",
  "openai/o1", "openai/o1-pro", "openai/o3-mini", "openai/o4-mini",
  "gemini/gemini-2.5-computer-use-preview-10-2025", "gemini/gemini-3.1-flash-lite-preview",
  "gemini/gemini-4-argon", "gemini/gemini-2.5-flash", "gemini/gemini-2.5-pro",
  "azure/o1", "azure/o1-pro", "azure/o3", "azure/o3-pro", "azure/o3-mini", "azure/o4-mini",
  "azure/gpt-4", "azure/gpt-4-turbo", "azure/gpt-5-chat-latest",
  "openrouter/openai/gpt-5-pro", "openrouter/openai/o3", "openrouter/openai/o3-pro",
  "openrouter/openai/gpt-3.5-turbo-0613", "openrouter/openai/gpt-3.5-turbo-16k",
  "openrouter/google/gemini-2.5-flash", "openrouter/google/gemini-2.5-pro", "openrouter/x-ai/grok-build-0.1",
];

const PLATFORM_ENV = { ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k", OPENROUTER_API_KEY: "k" } as never;

function isModelRetired(err: unknown, replacement: string, message?: string): boolean {
  const api = extractApiError(err);
  assert.ok(api, `expected an ApiError, got ${String(err)}`);
  assert.equal(api.status, 400);
  assert.equal(api.code, "model_retired");
  assert.equal(api.replacement, replacement);
  if (message) assert.equal(api.message, message);
  return true;
}

test("the retirement marker: Haiku 3.5 and the other Claude API retirements, each with its date and replacement", () => {
  assert.deepEqual(modelRetirement(HAIKU_35), {
    id: HAIKU_35, name: "Claude Haiku 3.5", retiredOn: "2026-02-19", replacement: HAIKU_55, retiredBy: "Anthropic",
  });
  assert.equal(modelRetirement("anthropic/claude-3-5-haiku-20241022")?.replacement, HAIKU_55);
  for (const id of ["anthropic/claude-sonnet-4-0", "anthropic/claude-sonnet-4-20250514"]) {
    assert.deepEqual([modelRetirement(id)?.retiredOn, modelRetirement(id)?.replacement], ["2026-06-15", "anthropic/claude-sonnet-5-5"], id);
  }
  for (const id of ["anthropic/claude-sonnet-4-5", "anthropic/claude-sonnet-4-5-20250929"]) {
    assert.deepEqual([modelRetirement(id)?.retiredOn, modelRetirement(id)?.replacement], ["2026-11-30", "anthropic/claude-sonnet-5-5"], id);
  }
  assert.equal(modelRetirement("ANTHROPIC/Claude-3-5-Haiku-Latest")?.id, HAIKU_35, "ids match case-insensitively");
  // Still served: Opus 4.5 is deprecated (retires 2027-01-22), not retired; Haiku 4.5 and the 5.x models are active.
  for (const id of ["anthropic/claude-opus-4-5", "anthropic/claude-opus-4-5-20251101", "anthropic/claude-haiku-4-5",
    "anthropic/claude-haiku-4-5-20251001", HAIKU_55, "anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5"]) {
    assert.equal(modelRetirement(id), undefined, id);
  }
  // Other providers keep their own schedules: Bedrock's and OpenRouter's Claude ids are not marked.
  assert.equal(modelRetirement("openrouter/anthropic/claude-sonnet-4.5"), undefined);
  assert.equal(modelRetirement("amazon-bedrock/anthropic.claude-sonnet-4-5-20250929-v1:0"), undefined);
  // OpenAI shut GPT-5 nano down on 2026-12-11 (404 "has been deprecated"); Azure serves it until 2027-02-09.
  for (const id of ["openai/gpt-5-nano", "openai/gpt-5-nano-2025-08-07"]) {
    assert.deepEqual([modelRetirement(id)?.retiredOn, modelRetirement(id)?.replacement, modelRetirement(id)?.retiredBy],
      ["2026-12-11", "openai/gpt-6-luna", "OpenAI"], id);
  }
  assert.equal(retirementOf("gpt-5-nano")?.id, "openai/gpt-5-nano", "a bare OpenAI id resolves to openai/");
  assert.equal(modelRetirement("azure/gpt-5-nano"), undefined);
  assert.equal(modelRetirement("openai/gpt-6-luna"), undefined);
  // Every replacement is a catalogued model that is not itself retired.
  for (const r of PROVIDER_RETIRED_MODELS) {
    assert.ok(lookupCatalogModel(r.replacement), `${r.id}: replacement ${r.replacement} is catalogued`);
    assert.equal(modelRetirement(r.replacement), undefined, `${r.id}: replacement is not retired`);
  }
});

test("retired models are listed unavailable (model_retired) whatever keys the tenant or platform hold", () => {
  for (const id of RETIRED_CATALOG_IDS) {
    const m = lookupCatalogModel(id);
    assert.ok(m, `${id} keeps its catalog row`);
    assert.equal(modelUnavailableReason(m, PLATFORM_ENV, new Set(), null), "model_retired", id);
    assert.equal(modelUnavailableReason(m, PLATFORM_ENV, new Set([m.provider]), null), "model_retired", `${id} (BYOK)`);
    assert.equal(modelUnavailableReason(m, PLATFORM_ENV, new Set([m.provider]), "scope-a"), "model_retired", `${id} (scope)`);
  }
  // Exactly the marked rows, nothing else in the catalog.
  const listedRetired = v2ModelCatalog().filter((m) => modelUnavailableReason(m, PLATFORM_ENV, new Set(), null) === "model_retired").map((m) => m.id).sort();
  assert.deepEqual(listedRetired, [...RETIRED_CATALOG_IDS].sort());
  assert.equal(modelUnavailableReason(lookupCatalogModel(HAIKU_55)!, PLATFORM_ENV, new Set(), null), undefined);
});

test("historical Azure GPT-4 and GPT-5 Chat rows cannot bypass the picker via saved or explicit IDs", () => {
  for (const id of ["azure/gpt-4", "azure/gpt-4-turbo", "azure/gpt-5-chat-latest"]) {
    assert.equal(modelPriceStatus(id), "priced");
    assert.equal(storedModelId(id), "azure/gpt-5.6-sol");
    assert.throws(() => assertModelNotRetired(id), (e) => isModelRetired(e, "azure/gpt-5.6-sol"));
  }
  assert.equal(aliasTargetRetirement("azure", "gpt-4"), undefined, "deployment names are chosen by the tenant");
  assert.equal(storedModelId("azure/gpt-5.2-chat"), "azure/gpt-5.6-sol");
  assert.equal(storedModelId("azure/gpt-4.1-nano"), "azure/gpt-4.1-nano", "Azure has a different schedule");
});

test("historical usage on a retired model keeps its price", () => {
  // Haiku 3.5: $0.80 in, $4 out, $0.08 cache read, $1 cache write per Mtok (the row kept for billing).
  assert.equal(modelPriceStatus(HAIKU_35), "priced");
  assert.deepEqual(lookupCatalogModel(HAIKU_35)!.cost, { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 });
  // 1M in (of which 0.5M cache reads, 0.25M cache writes), 1M out: 0.25 * 0.8 + 0.5 * 0.08 + 0.25 * 1 + 1 * 4 = 4.49
  assert.equal(Math.round(calculatePiCostUsd(HAIKU_35, 1_000_000, 1_000_000, 0, 500_000, 250_000) * 1e6) / 1e6, 4.49);
  assert.equal(calculatePiCostUsd(HAIKU_35, 1_000_000, 1_000_000), 4.8);
  const message = {
    role: "assistant", content: [], api: "anthropic-messages", provider: "anthropic", model: "claude-3-5-haiku-latest",
    usage: { input: 1_000_000, output: 100_000, cacheRead: 1_000_000, cacheWrite: 1_000_000, totalTokens: 3_100_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop", timestamp: 1,
  } as never;
  // 1M * 0.8 + 0.1M * 4 + 1M * 0.08 + 1M * 1 = 0.8 + 0.4 + 0.08 + 1 = 2.28
  assert.equal(Math.round(responseCost(HAIKU_35, message).costUsd * 1e6) / 1e6, 2.28);
  // Sonnet 4: $3 / $15, unchanged.
  assert.deepEqual(lookupCatalogModel("anthropic/claude-sonnet-4-0")!.cost, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
  assert.equal(modelPriceStatus("anthropic/claude-sonnet-4-5"), "priced");
});

test("model_retired names the replacement; aliases and bare ids resolve as a run would", () => {
  assert.throws(() => assertModelNotRetired(HAIKU_35), (e) => isModelRetired(e, HAIKU_55, HAIKU_MESSAGE));
  assert.throws(() => assertModelNotRetired("claude-3-5-haiku-latest"), (e) => isModelRetired(e, HAIKU_55, HAIKU_MESSAGE));
  assert.throws(() => assertModelNotRetired(" anthropic/claude-3-5-haiku-latest "), (e) => isModelRetired(e, HAIKU_55));
  // A default that points at a retired model is that model.
  assert.throws(() => assertModelNotRetired("camelrun/default", { DEFAULT_MODEL: HAIKU_35 }), (e) => isModelRetired(e, HAIKU_55));
  assert.doesNotThrow(() => assertModelNotRetired(HAIKU_55));
  assert.doesNotThrow(() => assertModelNotRetired("camelrun/default"));
  assert.doesNotThrow(() => assertModelNotRetired(undefined));
  assert.doesNotThrow(() => assertModelNotRetired("unknown-bare-id"), "a model with no provider is refused elsewhere, with its own error");
  assert.equal(retirementOf("google/gemini-3.5-flash"), undefined);
  // The error survives an RPC hop (enhanced_error_serialization keeps own fields).
  const err = new ApiError(400, "model_retired", HAIKU_MESSAGE, { replacement: HAIKU_55 });
  const overRpc = Object.assign(new Error(err.message), { status: err.status, code: err.code, replacement: err.replacement });
  assert.deepEqual(extractApiError(overRpc), { status: 400, code: "model_retired", message: HAIKU_MESSAGE, replacement: HAIKU_55 });
});

test("both facades refuse a retired model where it is named, and never map it to another", () => {
  // Claude Managed Agents: `claude-*` ids and camelRun ids.
  for (const raw of ["claude-3-5-haiku-latest", { id: "claude-3-5-haiku-latest", effort: "high" }, HAIKU_35]) {
    assert.throws(() => normalizeModel(raw), (e) => isModelRetired(e, HAIKU_55, HAIKU_MESSAGE), JSON.stringify(raw));
  }
  assert.throws(() => normalizeModel("claude-sonnet-4-5"), (e) => isModelRetired(e, "anthropic/claude-sonnet-5-5"));
  assert.deepEqual(normalizeModel("claude-haiku-5-5"), { id: "claude-haiku-5-5" });
  // camelModelFor maps ids only (tool classification of existing sessions uses it): it never rewrites the model.
  assert.equal(camelModelFor("claude-3-5-haiku-latest", true), HAIKU_35);
  // OpenAI Agents: a camelRun id passes through and is checked.
  assert.throws(() => requireModel(HAIKU_35), (e) => isModelRetired(e, HAIKU_55, HAIKU_MESSAGE));
  assert.throws(() => requireModel("anthropic/claude-sonnet-4-0", "agent.model"), (e) => isModelRetired(e, "anthropic/claude-sonnet-5-5"));
  assert.equal(requireModel("gpt-5.5"), "gpt-5.5");
  assert.equal(requireModel(HAIKU_55), HAIKU_55);
});

test("a v1 import of a retired model waits for a model to be chosen, never gets the replacement", () => {
  assert.deepEqual(mapV1Model(HAIKU_35), { kind: "unmappable", v1Model: HAIKU_35 });
  assert.deepEqual(mapV1Model({ provider: "anthropic", id: "claude-sonnet-4-0" }), { kind: "unmappable", v1Model: "anthropic/claude-sonnet-4-0" });
  assert.deepEqual(mapV1Model(HAIKU_55), { kind: "mapped", model: HAIKU_55 });
});

const ENV = { ANTHROPIC_API_KEY: "sk-ant-platform", CAMELFS_BACKEND: "cloudflare" } as unknown as Env;

test("no request is ever made to a retired model, and none to another model in its place", async () => {
  // Resolving a run's models for a retired id fails before any provider is set up.
  await assert.rejects(
    buildPiModels({ env: ENV, tenantId: "t", rawModel: HAIKU_35, prefetchedCredentials: { anthropic: null } }),
    (e) => isModelRetired(e, HAIKU_55, HAIKU_MESSAGE),
  );
  await assert.rejects(
    buildPiModels({ env: ENV, tenantId: "t", rawModel: "anthropic/claude-sonnet-4-5", prefetchedCredentials: { anthropic: { provider: "anthropic", apiKey: "sk-ant-tenant" } } }),
    (e) => isModelRetired(e, "anthropic/claude-sonnet-5-5"),
  );
  // A request on a retired model through models built for another one (compaction, a caller's fallback list, any
  // path that names it directly) is refused per request: no fetch, and the error says why.
  const models = await buildPiModels({ env: ENV, tenantId: "t", rawModel: HAIKU_55, prefetchedCredentials: { anthropic: null } });
  // Pi 1.10 dropped Sonnet 4.5. A caller can still hold its prior model descriptor.
  assert.equal(models.getModel("anthropic", "claude-sonnet-4-5"), undefined);
  const haiku = models.getModel("anthropic", "claude-haiku-5-5")!;
  const retired = { ...haiku, id: lookupCatalogModel("anthropic/claude-sonnet-4-5")!.modelId };
  let fetches = 0;
  const fetchSpy = (async () => {
    fetches++;
    return new Response("{}", { status: 500 });
  }) as typeof fetch;
  let error: string | undefined;
  for await (const ev of models.streamSimple(retired, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }), { fetch: fetchSpy })) {
    if (ev.type === "error") error = ev.error.errorMessage;
    assert.ok(ev.type === "error" || ev.type === "start", `unexpected ${ev.type}`);
  }
  assert.equal(fetches, 0, "nothing was sent");
  assert.equal(error, "Claude Sonnet 4.5 (`anthropic/claude-sonnet-4-5`) was retired by Anthropic; use `anthropic/claude-sonnet-5-5`");
  // The replacement itself is untouched: its request is made, to its own id.
  let sentModel: unknown;
  const ctl = new AbortController();
  for await (const _ of models.streamSimple(haiku, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }), {
    signal: ctl.signal,
    onPayload: (payload: unknown) => {
      sentModel = (payload as { model?: unknown }).model;
      ctl.abort();
      return undefined;
    },
    fetch: fetchSpy,
  })) {
    // drain
  }
  assert.equal(sentModel, "claude-haiku-5-5");
});

test("retired provider models are excluded for platform, BYOK and scoped callers without changing historical prices", () => {
  for (const [id, replacement, cost] of [
    ["openai/gpt-5", "openai/gpt-6.2-sol", 11.25],
    ["openai/gpt-5-mini", "openai/gpt-6.1-terra", 2.25],
    ["openai/gpt-5-nano", "openai/gpt-6-luna", 0.45],
    ["openai/gpt-5-pro", "openai/gpt-6.2-sol", 135],
    ["openai/o3", "openai/gpt-6.2-sol", 10],
    ["openai/o3-pro", "openai/gpt-6.2-sol", 100],
    ["gemini/gemini-2.5-flash", "gemini/gemini-3.5-flash-lite", 2.8],
    ["gemini/gemini-4-argon", "gemini/gemini-4-carbon", 24],
  ] as const) {
    const row = lookupCatalogModel(id)!;
    assert.equal(modelUnavailableReason(row, PLATFORM_ENV, new Set([row.provider]), "scoped"), "model_retired", id);
    assert.equal(retirementOf(row.modelId)?.replacement, replacement, id);
    assert.throws(() => assertModelNotRetired(id), (e) => isModelRetired(e, replacement));
    assert.equal(Math.round(calculatePiCostUsd(id, 100_000, 100_000) * 1e6), cost * 100_000, id);
  }
});
