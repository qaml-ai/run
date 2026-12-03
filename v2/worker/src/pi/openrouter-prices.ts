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
  const n = typeof value === "string" ? Number.parseFloat(value) : typeof value === "number" ? value : Number.NaN;
  // Negative (-1 on router models such as openrouter/auto) and missing prices are unknown, never free.
  return Number.isFinite(n) && n >= 0 ? Number((n * 1_000_000).toFixed(6)) : null;
}

/** Parse one /models row; null when the row has no trustworthy base price. */
function parseRow(row: any): [string, DynamicOpenRouterPrice] | null {
  if (!row || typeof row.id !== "string") return null;
  const p = row.pricing ?? {};
  const input = perMillion(p.prompt);
  const output = perMillion(p.completion);
  if (input === null || output === null) return null;
  // A missing cache rate bills at the plain input rate: never cheaper than reality.
  const cacheRead = perMillion(p.input_cache_read) ?? input;
  const cacheWrite = perMillion(p.input_cache_write) ?? input;
  const tiers = Array.isArray(p.overrides)
    ? p.overrides.flatMap((o: any) =>
        typeof o?.min_prompt_tokens === "number" && o.utc_start === undefined && o.utc_end === undefined && o.utc_days === undefined
          ? [{
              inputTokensAbove: o.min_prompt_tokens as number,
              input: perMillion(o.prompt) ?? input,
              output: perMillion(o.completion) ?? output,
              cacheRead: perMillion(o.input_cache_read) ?? cacheRead,
              cacheWrite: perMillion(o.input_cache_write) ?? cacheWrite,
            }]
          : [],
      )
    : [];
  const ctx = Number(row.context_length ?? row.top_provider?.context_length);
  const maxOut = Number(row.top_provider?.max_completion_tokens);
  const modalities: unknown = row.architecture?.input_modalities;
  const hasImage = Array.isArray(modalities) && modalities.includes("image");
  const params: unknown = row.supported_parameters;
  return [
    row.id,
    {
      input,
      output,
      cacheRead,
      cacheWrite,
      ...(tiers.length > 0 ? { tiers } : {}),
      contextWindow: Number.isFinite(ctx) && ctx > 0 ? ctx : 128_000,
      maxTokens: Number.isFinite(maxOut) && maxOut > 0 ? maxOut : 32_768,
      reasoning: Array.isArray(params) && params.includes("reasoning"),
      inputModalities: hasImage ? ["text", "image"] : ["text"],
    },
  ];
}

function parseTable(json: any): Pick<Snapshot, "models" | "listed"> {
  const models: Record<string, DynamicOpenRouterPrice> = {};
  const listed: Record<string, OpenRouterListing> = {};
  for (const row of Array.isArray(json?.data) ? json.data : []) {
    if (!row || typeof row.id !== "string") continue;
    const parsed = parseRow(row);
    if (parsed) models[parsed[0]] = parsed[1];
    listed[row.id] = !parsed ? "variable" : parsed[1].input === 0 && parsed[1].output === 0 ? "free" : "priced";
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
    return snap && typeof snap.fetchedAt === "number" && snap.models ? snap : null;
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

/** Sync lookup against the warmed table; `openRouterModelId` is the id after `openrouter/` (e.g. `acme/foo-1`). */
export function getDynamicOpenRouterPrice(openRouterModelId: string): DynamicOpenRouterPrice | undefined {
  // A routing variant (`:nitro`, ...) is its base model with a routing preference.
  return memo?.models[openRouterModelId] ?? memo?.models[openRouterModelId.replace(/:(nitro|floor|online|exacto)$/, "")];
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
  const base = openRouterModelId.replace(/:(nitro|floor|online|exacto)$/, "");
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

