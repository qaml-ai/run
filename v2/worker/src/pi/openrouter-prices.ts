/**
 * OpenRouter price table for `openrouter/<id>` models, including those in the static catalog.
 *
 * Source: GET https://openrouter.ai/api/v1/models (public; https://openrouter.ai/docs/api-reference/list-available-models).
 * `pricing.*` are USD per token; we store USD per 1M tokens like the static catalog.
 *
 * Cache layers: an in-isolate memo, then the colo's Workers Cache API (survives isolate restarts, 7 day max-age).
 * The table is refreshed at most every 6h; if a refresh fails the stale table is served (and retried after 5 min).
 * With nothing cached and the fetch failing, the lookup is empty and platform-billed admission fails closed.
 *
 * Billing precedence for these models: OpenRouter's own reported `usage.cost` (pi-ai sets `cost.totalFromProvider`)
 * when present, else the generation record. See `buildBillingUsageEvent` in extensions.ts.
 */

import { fetchChecked } from "../lib/reliable.ts";

interface Rates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface DynamicOpenRouterPrice extends Rates {
  tiers?: Array<Rates & { inputTokensAbove: number }>;
  windows?: Array<{ days?: string[]; start: number; end: number; rates: Rates }>;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  inputModalities: Array<"text" | "image">;
}

const MODELS_URL = "https://openrouter.ai/api/v1/models";
const CACHE_KEY = "https://camelrun-cache.internal/openrouter-models-v2";
const REFRESH_MS = 6 * 60 * 60 * 1000;
const RETRY_AFTER_FAILURE_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
/** The models list is a few MB; this bounds what one refresh can buffer. */
const MAX_TABLE_BYTES = 32 * 1024 * 1024;
const CACHE_MAX_AGE_S = 7 * 24 * 60 * 60;

/** How OpenRouter's live list prices a model id: 0 in and out, a positive price, or -1 / missing (variable). */
export type OpenRouterListing = "free" | "priced" | "variable";

interface Snapshot {
  fetchedAt: number;
  models: Record<string, DynamicOpenRouterPrice>;
  /** Every id in the live list, router and free rows included. Absent in snapshots cached before it existed. */
  listed?: Record<string, OpenRouterListing>;
  maxRate?: { input: number; output: number };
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
  const tiers: NonNullable<DynamicOpenRouterPrice["tiers"]> = [];
  const windows: NonNullable<DynamicOpenRouterPrice["windows"]> = [];
  for (const o of Array.isArray(p.overrides) ? p.overrides : []) {
    if (!o) continue;
    const timed = o.utc_start != null || o.utc_end != null || o.utc_days != null;
    const rates = {
      input: perMillion(o.prompt) ?? input,
      output: perMillion(o.completion) ?? output,
      cacheRead: perMillion(o.input_cache_read) ?? cacheRead,
      cacheWrite: perMillion(o.input_cache_write) ?? cacheWrite,
    };
    if (typeof o.min_prompt_tokens === "number") {
      if (!timed) tiers.push({ inputTokensAbove: o.min_prompt_tokens, ...rates });
    } else if (timed) {
      // OpenRouter uses numeric HHMM. An end of 0 means midnight.
      windows.push({ days: o.utc_days, start: o.utc_start ?? 0, end: o.utc_end || 2400, rates });
    }
  }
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
      ...(windows.length ? { windows } : {}),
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

function computeMaxRate(models: Record<string, DynamicOpenRouterPrice>): { input: number; output: number } | undefined {
  let input = 0;
  let output = 0;
  for (const p of Object.values(models)) {
    if (p.input > input) input = p.input;
    if (p.output > output) output = p.output;
    for (const t of [...(p.tiers ?? []), ...(p.windows ?? []).map(w => w.rates)]) {
      if (t.input > input) input = t.input;
      if (t.output > output) output = t.output;
    }
  }
  return input > 0 || output > 0 ? { input, output } : undefined;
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

async function refresh(): Promise<void> {
  if (!memo) {
    const edge = await readEdgeCache();
    if (edge) memo = edge;
  }
  if (memo && Date.now() - memo.fetchedAt < REFRESH_MS) return;
  if (Date.now() < nextAttemptAt) return;
  try {
    // Status before body, one deadline for both, the body capped, an error body read only briefly (FetchError).
    const res = await fetchChecked(MODELS_URL, {
      timeoutMs: FETCH_TIMEOUT_MS,
      maxBytes: MAX_TABLE_BYTES,
      label: "openrouter models",
      init: { headers: { accept: "application/json" } },
    });
    const { models, listed } = parseTable(res.json());
    if (Object.keys(models).length === 0) throw new Error("openrouter models: empty table");
    memo = { fetchedAt: Date.now(), models, listed, maxRate: computeMaxRate(models) };
    nextAttemptAt = 0;
    await writeEdgeCache(memo);
  } catch (err) {
    nextAttemptAt = Date.now() + RETRY_AFTER_FAILURE_MS;
    console.warn("openrouter price refresh failed; serving stale table if any", err instanceof Error ? err.message : err);
  }
}

/**
 * Warm the price table (a no-op when fresh). Never throws: failures leave the previous table in place, and with no
 * table `getDynamicOpenRouterPrice` returns undefined so admission fails closed.
 */
export async function ensureOpenRouterPrices(): Promise<void> {
  if (memo && Date.now() - memo.fetchedAt < REFRESH_MS) return;
  inflight ??= refresh().finally(() => {
    inflight = null;
  });
  await inflight;
}

/** Sync lookup against the warmed table; `openRouterModelId` is the id after `openrouter/` (e.g. `acme/foo-1`). */
export function getDynamicOpenRouterPrice(openRouterModelId: string): DynamicOpenRouterPrice | undefined {
  // A routing variant (`:nitro`, ...) is its base model with a routing preference.
  const price = memo?.models[openRouterModelId] ?? memo?.models[openRouterModelId.replace(/:(nitro|floor|online|exacto)$/, "")];
  // V2-L38: the six-hour snapshot can span several windows. Select at estimate time.
  if (!price?.windows) return price;
  const now = new Date();
  const day = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"][now.getUTCDay()]!;
  const time = now.getUTCHours() * 100 + now.getUTCMinutes();
  const window = price.windows.find(({ days, start, end }) =>
    (!days || days.includes(day)) && (start <= end ? time >= start && time < end : time >= start || time < end),
  );
  return window ? { ...price, ...window.rates } : price;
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

/** Highest per-1M input and output USD rates in the warmed live table (cached with the snapshot). */
export function getMaxOpenRouterPrice(): { input: number; output: number } | undefined {
  if (!memo) return undefined;
  return (memo.maxRate ??= computeMaxRate(memo.models));
}

/** Test hook: seed the table directly. */
export function seedOpenRouterPrices(
  models: Record<string, DynamicOpenRouterPrice>,
  fetchedAt = Date.now(),
  listed?: Record<string, OpenRouterListing>,
): void {
  memo = { fetchedAt, models, ...(listed ? { listed } : {}), maxRate: computeMaxRate(models) };
}

