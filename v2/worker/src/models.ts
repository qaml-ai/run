import {
  declaredModelCatalogBase,
  v2ModelCatalog,
  type ModelCostSpec,
  type ModelCostTier,
  type V2ModelCatalogEntry,
} from "./model-catalog-data.ts";
import { modelRetirement } from "./model-ids.ts";
import { modelUnavailableReason, type ModelUnavailableReason } from "./model-availability.ts";
import { ensureOpenRouterPrices } from "./pi/openrouter-prices.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import type { Env } from "./types.ts";

export { v2ModelCatalog, type ModelCostSpec, type ModelCostTier, type ModelUnavailableReason, type V2ModelCatalogEntry };

export interface V2ModelView extends Omit<V2ModelCatalogEntry, "contextWindow" | "maxTokens" | "cost"> {
  /** Null only for a tenant's alias it declared nothing about. */
  contextWindow: number | null;
  maxTokens: number | null;
  /** Null for a tenant's own alias: camelRun does not bill it. */
  cost: ModelCostSpec | null;
  available: boolean;
  unavailableReason?: ModelUnavailableReason;
  /** With `unavailableReason: "model_retired"`: the model to move to. camelRun never runs it in this one's place. */
  replacement?: string;
  /** With `unavailableReason: "model_retired"`: the day the provider retired it (YYYY-MM-DD). */
  retiredOn?: string;
}

export async function listV2Models(
  env: Env,
  tenantId: string,
  options?: {
    provider?: string | null;
    availableOnly?: boolean;
    keyScope?: string | null;
  },
): Promise<V2ModelView[]> {
  const rawFilter = options?.provider?.trim().toLowerCase() || null;
  const providerFilter = rawFilter === "google" ? "gemini" : rawFilter === "openai-responses" ? "openai" : rawFilter;
  const availableOnly = Boolean(options?.availableOnly);
  const keyScope = options?.keyScope?.trim() || null;
  const [tenantProviders] = await Promise.all([
    getTenantStub(env, tenantId).listProviders(keyScope),
    // OpenRouter's live list (cached 6h, never throws) marks ids OpenRouter no longer serves.
    !providerFilter || providerFilter === "openrouter" ? ensureOpenRouterPrices() : Promise.resolve(),
  ]);
  const configured = new Set(tenantProviders.map((p) => p.provider.toLowerCase()));

  const models: V2ModelView[] = v2ModelCatalog().map((m) => {
    const reason = modelUnavailableReason(m, env, configured, keyScope);
    const retirement = reason === "model_retired" ? modelRetirement(m.id) : undefined;
    return {
      ...m,
      available: !reason,
      ...(reason ? { unavailableReason: reason } : {}),
      ...(retirement ? { replacement: retirement.replacement, retiredOn: retirement.retiredOn } : {}),
    };
  });
  const seen = new Set(models.map((m) => m.id));
  for (const tp of tenantProviders) {
    for (const alias of Object.keys(tp.modelAliases ?? {})) {
      const id = `${tp.provider}/${alias}`;
      if (seen.has(id)) continue;
      seen.add(id);
      // A tenant's own alias: listed with what the tenant declared about it (`models`), nothing guessed. Without a
      // declaration it cannot run (model_context_unknown), so it is listed as unavailable.
      const declared = tp.models?.[alias];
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
        available: Boolean(declared),
        ...(declared ? {} : { unavailableReason: "context_unknown" as const }),
      });
    }
  }
  return models.filter(
    (m) => (!providerFilter || m.provider === providerFilter) && (!availableOnly || m.available),
  );
}
