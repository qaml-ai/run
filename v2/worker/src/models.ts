import {
  V2_MODEL_CATALOG,
  type ModelCostSpec,
  type ModelCostTier,
  type V2ModelCatalogEntry,
} from "./model-catalog-data.ts";
import { modelUnavailableReason, type ModelUnavailableReason } from "./model-availability.ts";
import { ensureOpenRouterPrices } from "./pi/openrouter-prices.ts";
import { getTenantStub } from "./tenant-do.ts";
import type { Env } from "./types.ts";

export { V2_MODEL_CATALOG, type ModelCostSpec, type ModelCostTier, type ModelUnavailableReason, type V2ModelCatalogEntry };

export interface V2ModelView extends Omit<V2ModelCatalogEntry, "contextWindow" | "maxTokens" | "cost"> {
  /** Null only for a tenant's alias it declared nothing about. */
  contextWindow: number | null;
  maxTokens: number | null;
  /** Null for a tenant's own alias: camelRun does not bill it. */
  cost: ModelCostSpec | null;
  available: boolean;
  unavailableReason?: ModelUnavailableReason;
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

  const models: V2ModelView[] = V2_MODEL_CATALOG.map((m) => {
    const reason = modelUnavailableReason(m, env, configured, keyScope);
    return { ...m, available: !reason, ...(reason ? { unavailableReason: reason } : {}) };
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
      models.push({
        id,
        provider: tp.provider,
        modelId: alias,
        reasoning: declared?.reasoning ?? false,
        contextWindow: declared?.contextWindow ?? null,
        maxTokens: declared?.maxTokens ?? null,
        input: declared?.input ?? ["text"],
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
