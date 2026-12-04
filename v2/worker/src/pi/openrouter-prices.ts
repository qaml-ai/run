/**
 * OpenRouter price table for `openrouter/<id>` models that are not in the static catalog.
 *
 * Source: GET https://openrouter.ai/api/v1/models (public; https://openrouter.ai/docs/api-reference/list-available-models).
 * `pricing.*` are USD per token; we store USD per 1M tokens like the static catalog.
 *
 * Cache layers: an in-isolate memo, then the colo's Workers Cache API (survives isolate restarts, 7 day max-age).
 * The table is refreshed at most every 6h; if a refresh fails the stale table is served (and retried after 5 min).
 * With nothing cached and the fetch failing, the lookup is empty and platform-billed admission fails closed.
 *
 * Billing precedence for these models: OpenRouter's own reported `usage.cost` (pi-ai sets `cost.totalFromProvider`)
 * when present, else tokens x this table. See `buildBillingUsageEvent` in extensions.ts.
 */

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { isNumber, isObject, isString } from "effect/Predicate";
import * as Schema from "effect/Schema";
import { HttpClientRequest } from "effect/http";
import { EgressHttpClient } from "../effect/egress.ts";
import { ProviderError } from "../effect/errors.ts";

export interface DynamicOpenRouterPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tiers?: Array<{ inputTokensAbove: number; input: number; output: number; cacheRead: number; cacheWrite: number }>;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  inputModalities: Array<"text" | "image">;
}

const MODELS_URL = "https://openrouter.ai/api/v1/models";
const CACHE_KEY = "https://camelrun-cache.internal/openrouter-models-v1";
const REFRESH_MS = 6 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
const CACHE_MAX_AGE_S = 7 * 24 * 60 * 60;
const CatalogJson = Schema.fromJsonString(Schema.Unknown);

/** How OpenRouter's live list prices a model id: 0 in and out, a positive price, or -1 / missing (variable). */
export type OpenRouterListing = "free" | "priced" | "variable";

interface Snapshot {
  fetchedAt: number;
  models: Record<string, DynamicOpenRouterPrice>;
  /** Every id in the live list, router and free rows included. Absent in snapshots cached before it existed. */
  listed?: Record<string, OpenRouterListing>;
}

let memo: Snapshot | null = null;
let nextAttemptAt = 0;
let inflight: Promise<void> | null = null;

/** Test hook: forget every cached layer that lives in this isolate. */
export function resetOpenRouterPriceCache(): void {
  memo = null;
  nextAttemptAt = 0;
  inflight = null;
}

function perMillion(value: unknown): number | null {
  const n = isString(value) ? Number.parseFloat(value) : value;
  // Negative (-1 on router models such as openrouter/auto) and missing prices are unknown, never free.
  return isNumber(n) && Number.isFinite(n) && n >= 0 ? Number((n * 1_000_000).toFixed(6)) : null;
}

/** Parse the usable prices for a /models row. A listing with no base price is variable. */
function parseRow(row: Record<string, unknown>): DynamicOpenRouterPrice | null {
  const pricing: Record<string, unknown> = isObject(row.pricing) ? row.pricing : {};
  const input = perMillion(pricing.prompt);
  const output = perMillion(pricing.completion);
  if (input === null || output === null) return null;
  // A missing cache rate bills at the plain input rate.
  const cacheRead = perMillion(pricing.input_cache_read) ?? input;
  const cacheWrite = perMillion(pricing.input_cache_write) ?? input;
  const tiers: NonNullable<DynamicOpenRouterPrice["tiers"]> = [];
  for (const override of Array.isArray(pricing.overrides) ? pricing.overrides : []) {
    if (!isObject(override)) continue;
    const { min_prompt_tokens: inputTokensAbove, utc_start, utc_end, utc_days } = override;
    if (!isNumber(inputTokensAbove) || utc_start !== undefined || utc_end !== undefined || utc_days !== undefined) continue;
    tiers.push({
      inputTokensAbove,
      input: perMillion(override.prompt) ?? input,
      output: perMillion(override.completion) ?? output,
      cacheRead: perMillion(override.input_cache_read) ?? cacheRead,
      cacheWrite: perMillion(override.input_cache_write) ?? cacheWrite,
    });
  }

  const provider: Record<string, unknown> = isObject(row.top_provider) ? row.top_provider : {};
  const contextWindow = Number(row.context_length ?? provider.context_length);
  const maxTokens = Number(provider.max_completion_tokens);
  const modalities = isObject(row.architecture) ? row.architecture.input_modalities : undefined;
  const parameters = row.supported_parameters;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(tiers.length ? { tiers } : {}),
    contextWindow: Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 128_000,
    maxTokens: Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 32_768,
    reasoning: Array.isArray(parameters) && parameters.includes("reasoning"),
    inputModalities: Array.isArray(modalities) && modalities.includes("image") ? ["text", "image"] : ["text"],
  };
}

function parseTable(json: unknown): Pick<Snapshot, "models" | "listed"> {
  const models: Record<string, DynamicOpenRouterPrice> = {};
  const listed: Record<string, OpenRouterListing> = {};
  const rows = isObject(json) ? json.data : undefined;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isObject(row) || !isString(row.id)) continue;
    const price = parseRow(row);
    if (!price) {
      listed[row.id] = "variable";
      continue;
    }
    models[row.id] = price;
    listed[row.id] = price.input === 0 && price.output === 0 ? "free" : "priced";
  }
  return { models, listed };
}

function workersCache(): Cache | null {
  const c = (globalThis as { caches?: { default?: Cache } }).caches;
  return c?.default ?? null;
}

async function readEdgeCache(): Promise<Snapshot | null> {
  try {
    const res = await workersCache()?.match(CACHE_KEY);
    if (!res) return null;
    const snap = (await res.json()) as Snapshot;
    return snap && isNumber(snap.fetchedAt) && snap.models ? snap : null;
  } catch {
    return null;
  }
}

async function writeEdgeCache(snap: Snapshot): Promise<void> {
  try {
    await workersCache()?.put(
      CACHE_KEY,
      new Response(JSON.stringify(snap), {
        headers: { "content-type": "application/json", "cache-control": `max-age=${CACHE_MAX_AGE_S}` },
      }),
    );
  } catch {
    // Cache API is best-effort.
  }
}

const fetchPriceTable = Effect.fn("OpenRouter.fetchPriceTable")(function*() {
  const client = yield* EgressHttpClient;
  const { response, bytes } = yield* client.fetchWithPolicy(
    HttpClientRequest.get(MODELS_URL, { headers: { accept: "application/json" } }),
    {
      attemptTimeoutMs: FETCH_TIMEOUT_MS,
      totalTimeoutMs: FETCH_TIMEOUT_MS,
      maxResponseBytes: Infinity,
    },
  ).pipe(Effect.withTracerEnabled(false));
  const failed = (message: string) => new ProviderError({ code: "openrouter_catalog_failed", message });
  if (response.status < 200 || response.status >= 300) return yield* failed(`openrouter models ${response.status}`);
  const json = yield* Schema.decodeUnknownEffect(CatalogJson)(new TextDecoder().decode(bytes)).pipe(
    Effect.mapError(() => failed("openrouter models: invalid JSON")),
  );
  const table = yield* Effect.try({
    try: () => parseTable(json),
    catch: () => failed("openrouter models: invalid table"),
  });
  if (Object.keys(table.models).length === 0) return yield* failed("openrouter models: empty table");
  return table;
});

const refresh = Effect.fn("OpenRouter.refreshPrices")(function*() {
  if (!memo) {
    const edge = yield* Effect.promise(readEdgeCache);
    if (edge) memo = edge;
  }
  const now = yield* Clock.currentTimeMillis;
  if (memo && now - memo.fetchedAt < REFRESH_MS) return;
  if (now < nextAttemptAt) return;
  const result = yield* Effect.result(fetchPriceTable());
  const fetchedAt = yield* Clock.currentTimeMillis;
  if (result._tag === "Failure") {
    nextAttemptAt = fetchedAt + RETRY_AFTER_FAILURE_MS;
    console.warn("openrouter price refresh failed; serving stale table if any", result.failure.message);
    return;
  }
  const snapshot = { fetchedAt, ...result.success };
  memo = snapshot;
  nextAttemptAt = 0;
  yield* Effect.promise(() => writeEdgeCache(snapshot));
});

/**
 * Warm the price table (a no-op when fresh). Never throws: failures leave the previous table in place, and with no
 * table `getDynamicOpenRouterPrice` returns undefined so admission fails closed.
 */
export async function ensureOpenRouterPrices(): Promise<void> {
  if (memo && Date.now() - memo.fetchedAt < REFRESH_MS) return;
  inflight ??= Effect.runPromise(refresh().pipe(
    Effect.provide(EgressHttpClient.layer),
  )).finally(() => {
    inflight = null;
  });
  await inflight;
}

const ROUTING_SUFFIX = /:(nitro|floor|online|exacto)$/;

/** Sync lookup against the warmed table; `openRouterModelId` is the id after `openrouter/` (e.g. `acme/foo-1`). */
export function getDynamicOpenRouterPrice(openRouterModelId: string): DynamicOpenRouterPrice | undefined {
  // A routing variant (`:nitro`, ...) is its base model with a routing preference.
  return memo?.models[openRouterModelId] ?? memo?.models[openRouterModelId.replace(ROUTING_SUFFIX, "")];
}

/**
 * How the warmed live list lists `openRouterModelId` (the id after `openrouter/`): its price kind, `null` when the
 * list does not have it, `undefined` when no list with ids is cached (then nothing can be said). A routing variant
 * (`:nitro`, `:floor`, `:online`, `:exacto`) is listed when its base id is; `:free` ids are their own rows.
 */
export function getOpenRouterListing(openRouterModelId: string): OpenRouterListing | null | undefined {
  const listed = memo?.listed;
  if (!listed) return undefined;
  const exact = listed[openRouterModelId];
  if (exact) return exact;
  const base = openRouterModelId.replace(ROUTING_SUFFIX, "");
  return base !== openRouterModelId ? (listed[base] ?? null) : null;
}

/** Test hook: seed the table directly. */
export function seedOpenRouterPrices(
  models: Record<string, DynamicOpenRouterPrice>,
  fetchedAt = Date.now(),
  listed?: Record<string, OpenRouterListing>,
): void {
  memo = { fetchedAt, models, ...(listed ? { listed } : {}) };
}

