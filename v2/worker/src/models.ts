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

export interface V2ModelView extends V2ModelCatalogEntry {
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
      models.push({
        id,
        provider: tp.provider,
        modelId: alias,
        reasoning: false,
        contextWindow: 128_000,
        maxTokens: 32_768,
        input: ["text", "image"],
        cost: { input: 0.5, output: 2 },
        available: true,
      });
    }
  }
  return models.filter(
    (m) => (!providerFilter || m.provider === providerFilter) && (!availableOnly || m.available),
  );
}
