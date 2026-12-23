import {
  declaredModelCatalogBase,
  v2ModelCatalog,
  type ModelCostSpec,
  type ModelCostTier,
  type V2ModelCatalogEntry,
} from "./model-catalog-data.ts";
import {
  aliasTargetRetirement,
  isRetiredMediaModel,
  DEFAULT_MODEL_ID,
  modelRetirement,
  PROVIDER_SECRET_ALIASES,
  retirementOf,
  VIRTUAL_MODEL_ALIASES,
} from "./model-ids.ts";
import { modelUnavailableReason, type ModelUnavailableReason } from "./model-availability.ts";
import { ensureOpenRouterPrices } from "./pi/openrouter-prices.ts";
import { parsePaginationCursor } from "./tenant/shared.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type Env } from "./types.ts";

export { v2ModelCatalog, type ModelCostSpec, type ModelCostTier, type ModelUnavailableReason, type V2ModelCatalogEntry };

export const OPENROUTER_PRICING_NOTE = "At cost via OpenRouter";
export const OPENROUTER_PRICING_URL = "https://openrouter.ai/models";

export interface V2ModelView extends Omit<V2ModelCatalogEntry, "contextWindow" | "maxTokens"> {
  /** Null only for a tenant's alias it declared nothing about. */
  contextWindow: number | null;
  maxTokens: number | null;
  aliases?: string[];
  pricingNote?: string;
  pricingUrl?: string;
  available: boolean;
  unavailableReason?: ModelUnavailableReason;
  /** With `unavailableReason: "model_retired"`: the model to use for new and stored selections. */
  replacement?: string;
  /** With `unavailableReason: "model_retired"`: the day the provider retired it (YYYY-MM-DD). */
  retiredOn?: string;
}

export function modelListOptions(query: Record<string, string | undefined>) {
  const { limit, cursor, detail, reasoning } = query;
  const include = (query.include ?? "").split(",").map((v) => v.trim().toLowerCase());
  if (reasoning !== undefined && reasoning !== "true" && reasoning !== "false") {
    throw new ApiError(400, "invalid_request", "reasoning must be true or false");
  }
  const filters = {
    provider: query.provider,
    availableOnly: !include.includes("unavailable") && query.available !== "false",
    keyScope: query.keyScope,
    query: query.q,
    reasoning: reasoning === undefined ? null : reasoning === "true",
  };
  if (detail !== undefined && detail !== "true" && detail !== "false") {
    throw new ApiError(400, "invalid_request", "detail must be true or false");
  }
  if (limit !== undefined && (!/^\d+$/.test(limit) || !Number.isSafeInteger(Number(limit)) || Number(limit) < 1)) {
    throw new ApiError(400, "invalid_request", "limit must be a positive integer");
  }
  // limit is capped at 100 (MODELS_PAGE_MAX).
  return {
    ...filters,
    limit: limit === undefined ? undefined : Number(limit),
    cursor,
    detail: detail !== "false",
  };
}

export interface V2ModelFilters {
  /** Exact catalog ID, including tenant-defined entries. */
  exactId?: string;
  provider?: string | null;
  availableOnly?: boolean;
  keyScope?: string | null;
  /** Case-insensitive substring of the id or an alias, e.g. "luna" or "gpt-6". */
  query?: string | null;
  /** Only models with (true) or without (false) reasoning support. */
  reasoning?: boolean | null;
}

export async function listV2Models(
  env: Env,
  tenantId: string,
  options?: V2ModelFilters,
): Promise<V2ModelView[]> {
  const exactId = options?.exactId;
  const rawFilter = options?.provider?.trim().toLowerCase() || null;
  const providerFilter = rawFilter === "google" ? "gemini" : rawFilter === "openai-responses" ? "openai" : rawFilter;
  const availableOnly = Boolean(options?.availableOnly);
  const keyScope = options?.keyScope?.trim() || null;
  const query = options?.query?.trim().toLowerCase() || null;
  const reasoning = options?.reasoning ?? null;
  const [tenantProviders] = await Promise.all([
    getTenantStub(env, tenantId).listProviders(keyScope),
    // OpenRouter's live list (cached 6h, never throws) marks ids OpenRouter no longer serves.
    (exactId !== undefined ? exactId.startsWith("openrouter/") : !providerFilter || providerFilter === "openrouter")
      ? ensureOpenRouterPrices() : Promise.resolve(),
  ]);
  const targets = new Map(tenantProviders.map((p) => [p.provider.toLowerCase(), p.modelAliases]));
  const configured = new Set(targets.keys());

  // Advertise only fixed aliases that can also be saved as account defaults.
  const aliases = new Map<string, string[]>();
  for (const [id, target] of Object.entries(VIRTUAL_MODEL_ALIASES)) {
    if (!id.startsWith("camelrun/") || id === "camelrun/default") continue;
    aliases.set(target, [...(aliases.get(target) ?? []), id]);
  }
  const catalog = v2ModelCatalog();
  const entries = exactId !== undefined ? catalog.filter(m => m.id === exactId) : catalog;
  const models: V2ModelView[] = entries.map((m) => {
    const names = aliases.get(m.id);
    // A tenant can override a catalog row. Match Pi's direct-key-before-legacy-key lookup order.
    const key = PROVIDER_SECRET_ALIASES[m.provider]?.find((p) => configured.has(p)) ?? m.provider;
    const catalogReason = modelUnavailableReason(m, env, configured, keyScope);
    const target = targets.get(key)?.[m.modelId];
    const retirement = catalogReason === "model_retired" ? modelRetirement(m.id) : aliasTargetRetirement(m.provider, target);
    const media = target && isRetiredMediaModel(`${m.provider}/${target}`);
    const reason = retirement ? "model_retired" : media ? "retired" : catalogReason;
    return {
      ...m,
      ...(names ? { aliases: names } : {}),
      ...(m.provider === "openrouter" ? { pricingNote: OPENROUTER_PRICING_NOTE, pricingUrl: OPENROUTER_PRICING_URL } : {}),
      available: !reason,
      ...(reason ? { unavailableReason: reason } : {}),
      ...(retirement ? { replacement: retirement.replacement, retiredOn: retirement.retiredOn } : {}),
    };
  });
  const seen = new Set(models.map((m) => m.id));
  for (const tp of tenantProviders) {
    for (const [alias, upstream] of Object.entries(tp.modelAliases ?? {})) {
      const id = `${tp.provider}/${alias}`;
      if ((exactId !== undefined && id !== exactId) || seen.has(id)) continue;
      seen.add(id);
      // A tenant's own alias: listed with what the tenant declared about it (`models`), nothing guessed. Without a
      // declaration it cannot run (model_context_unknown), so it is listed as unavailable.
      const declared = tp.models?.[alias];
      const retirement = modelRetirement(id) ?? aliasTargetRetirement(tp.provider, upstream);
      const media = isRetiredMediaModel(id) || isRetiredMediaModel(`${tp.provider}/${upstream}`);
      const reason = retirement ? "model_retired" : media ? "retired" : !declared ? "context_unknown" : undefined;
      // What the declaration leaves out comes from the Anthropic catalog entry its id ends in, as a run takes it.
      const base = declared ? declaredModelCatalogBase(tp.provider, alias) : undefined;
      models.push({
        id,
        provider: tp.provider,
        modelId: alias,
        reasoning: declared?.reasoning ?? base?.reasoning ?? false,
        contextWindow: declared?.contextWindow ?? null,
        maxTokens: declared?.maxTokens ?? null,
        input: declared?.input ?? base?.input ?? ["text"],
        cost: null,
        available: !reason,
        ...(reason ? { unavailableReason: reason } : {}),
        ...(retirement ? { replacement: retirement.replacement, retiredOn: retirement.retiredOn } : {}),
      });
    }
  }
  return models.filter(
    (m) =>
      (!providerFilter || m.provider === providerFilter) &&
      (!availableOnly || m.available) &&
      (!query || m.id.toLowerCase().includes(query) || m.aliases?.some(a => a.includes(query))) &&
      (reasoning === null || m.reasoning === reasoning),
  );
}

/**
 * Page sizes for a paged model list. Measured on prod (dogfood-1, 2026-12): the unpaged list was 331 models and
 * 88,742 characters, which Claude Code refused as one tool result. A compact entry is 140-244 bytes (full: avg 267,
 * max 467), so the default 30 stays under ~7.4 KB even at the largest entry, small enough for any agent's tool
 * output; the max 100 keeps even a full-detail page under ~47 KB, about half the size Claude Code rejected.
 */
export const MODELS_PAGE_DEFAULT = 30;
export const MODELS_PAGE_MAX = 100;

/** The fields an agent needs to pick a model (`cost` is null with `pricingNote` for OpenRouter). */
export type V2ModelCompactView = Pick<
  V2ModelView,
  "id" | "aliases" | "provider" | "modelId" | "reasoning" | "contextWindow" | "pricingNote" | "pricingUrl" | "available" | "unavailableReason" | "replacement" | "retiredOn"
> & {
  cost: { input: number; output: number } | null;
};

export function compactModelView(m: V2ModelView): V2ModelCompactView {
  return {
    id: m.id,
    ...(m.aliases ? { aliases: m.aliases } : {}),
    provider: m.provider,
    modelId: m.modelId,
    reasoning: m.reasoning,
    contextWindow: m.contextWindow,
    cost: m.cost ? { input: m.cost.input, output: m.cost.output } : null,
    ...(m.pricingNote ? { pricingNote: m.pricingNote } : {}),
    ...(m.pricingUrl ? { pricingUrl: m.pricingUrl } : {}),
    available: m.available,
    ...(m.unavailableReason ? { unavailableReason: m.unavailableReason } : {}),
    ...(m.replacement ? { replacement: m.replacement } : {}),
    ...(m.retiredOn ? { retiredOn: m.retiredOn } : {}),
  };
}

export interface V2ModelPage {
  /** The model an agent or task that names none runs on. */
  defaultModel: string;
  /** Models matching the filters, across all pages. */
  total: number;
  /** Pass as `cursor` for the next page; absent on the last page. */
  nextCursor?: string;
  models: (V2ModelView | V2ModelCompactView)[];
}

/**
 * One page of the filtered list, in catalog order. The cursor is an offset into that order, so a page boundary can
 * shift if the catalog or the account's provider keys change between calls.
 */
export async function listV2ModelsPage(
  env: Env,
  tenantId: string,
  options: V2ModelFilters & { limit?: number; cursor?: string; detail?: boolean },
): Promise<V2ModelPage> {
  const limit = Number.isFinite(options.limit)
    ? Math.min(MODELS_PAGE_MAX, Math.max(1, Math.floor(options.limit!)))
    : MODELS_PAGE_DEFAULT;
  const offset = parsePaginationCursor(options.cursor);
  const [models, me] = await Promise.all([listV2Models(env, tenantId, options), getTenantStub(env, tenantId).getMe()]);
  const page = models.slice(offset, offset + limit);
  const next = offset + page.length;
  const defaultModel = me.defaultModel ?? env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID;
  // Metadata first, so a client that clips a long reply still sees the default model and the cursor.
  return {
    defaultModel: retirementOf(defaultModel, env)?.replacement ?? defaultModel,
    total: models.length,
    ...(next < models.length ? { nextCursor: String(next) } : {}),
    models: options.detail ? page : page.map(compactModelView),
  };
}
