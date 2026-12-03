import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { fromApiError } from "./effect/errors.ts";
import { modelRetiredError, modelRetirement, type V2ModelCatalogEntry } from "./model-catalog-data.ts";
import { expandModelAlias, isUnscopedPlatformAzureModel, modelPriceStatus, parsePiModelRef, PLATFORM_AZURE_MODELS } from "./pi/models.ts";
import { getOpenRouterListing } from "./pi/openrouter-prices.ts";
import type { Env } from "./types.ts";

/**
 * Why a catalogued model cannot be used by this tenant (or key scope) right now:
 * - `no_tenant_key`: the provider has no platform key; add your own;
 * - `platform_key_missing`: the platform would serve it, but this runtime has no key for the provider;
 * - `scope_excludes_platform`: a key scope was asked for, and scopes never fall back to platform keys;
 * - `unpriced`: only the platform key could serve it and it has no price to bill (see modelPriceStatus);
 * - `not_offered_by_provider`: the provider no longer lists the id (OpenRouter's live list), or refuses it on the
 *   platform's key;
 * - `batch_only`: an OpenRouter `:batch` variant, which chat/completions cannot use;
 * - `retired`: kept in the catalog only so existing usage still bills at its price;
 * - `model_retired`: its provider retired it (PROVIDER_RETIRED_MODELS), so every request to it fails there; the
 *   listing names the `replacement`. Unlike `retired`, existing agents on it fail too, with `model_retired`;
 * - `context_unknown`: a tenant's model alias with no declared context window (`models` on its provider record).
 */
export const ModelUnavailableReason = Schema.Literals([
  "no_tenant_key",
  "platform_key_missing",
  "scope_excludes_platform",
  "unpriced",
  "not_offered_by_provider",
  "batch_only",
  "retired",
  "model_retired",
  "context_unknown",
]);
export type ModelUnavailableReason = typeof ModelUnavailableReason.Type;

/**
 * Ids pi-ai 1.7.0 dropped, restored in STATIC_CATALOG_ROWS for billing only (model-catalog-data.ts). They still bill
 * at their price when an existing agent names them, but are never offered.
 */
export const RETIRED_MODEL_IDS: ReadonlySet<string> = new Set([
  ...[
    "gpt-4",
    "gpt-4-turbo",
    "gpt-4.1-nano",
    "gpt-4o-2024-05-13",
    "gpt-5-chat-latest",
    "gpt-5.3-codex-spark",
    "o1",
    "o1-pro",
    "o3-mini",
    "o4-mini",
  ].flatMap((id) => [`openai/${id}`, `azure/${id}`]),
  "gemini/gemini-2.5-computer-use-preview-10-2025",
  "gemini/gemini-3.1-flash-lite-preview",
]);

/**
 * Ids the platform's own key cannot use (production audit, 2026-12-01). A tenant's own key may still serve them.
 * OpenAI's chat-latest is refused for the platform's project; Google answers gemini-2.5-flash with a 404 "no longer
 * available to new users... use models/gemini-3.8-flash"; 2.5 Pro and 2.5 Flash-Lite are the same generation and are
 * assumed refused too (not probed).
 */
export const PLATFORM_KEY_REFUSED_IDS: ReadonlySet<string> = new Set([
  "openai/chat-latest",
  "gemini/gemini-2.5-flash",
  "gemini/gemini-2.5-flash-lite",
  "gemini/gemini-2.5-pro",
]);

export type PlatformKeyEnv = Pick<
  Env,
  | "AZURE_OPENAI_LUNA_API_KEY"
  | "AZURE_OPENAI_LUNA_ENDPOINT"
  | "AZURE_OPENAI_SOL_API_KEY"
  | "AZURE_OPENAI_SOL_ENDPOINT"
  | "OPENAI_API_KEY"
  | "ANTHROPIC_API_KEY"
  | "GEMINI_API_KEY"
  | "OPENROUTER_API_KEY"
>;

/**
 * Why `m` is unavailable to a caller whose own keys are `configured` (lowercased provider ids) under `keyScope`, or
 * undefined when it is usable. OpenRouter ids are checked against the warmed live list (ensureOpenRouterPrices).
 */
export function modelUnavailableReason(
  m: Pick<V2ModelCatalogEntry, "id" | "provider" | "modelId">,
  env: PlatformKeyEnv,
  configured: ReadonlySet<string>,
  keyScope: string | null,
): ModelUnavailableReason | undefined {
  /** Whether the runtime has a platform key that serves this model; null when the platform never serves it. */
  const platformKey = (provider: string, modelId: string): boolean | null => {
    if (provider === "azure") {
      if (!PLATFORM_AZURE_MODELS.has(modelId)) return null;
      if (modelId === "gpt-6-luna") return Boolean(env.AZURE_OPENAI_LUNA_API_KEY && env.AZURE_OPENAI_LUNA_ENDPOINT);
      return Boolean(env.AZURE_OPENAI_SOL_API_KEY && env.AZURE_OPENAI_SOL_ENDPOINT);
    }
    if (provider === "openai") return Boolean(env.OPENAI_API_KEY);
    if (provider === "anthropic") return Boolean(env.ANTHROPIC_API_KEY);
    if (provider === "gemini" || provider === "google") return Boolean(env.GEMINI_API_KEY);
    if (provider === "openrouter") return Boolean(env.OPENROUTER_API_KEY);
    return null;
  };

  const tenantHas = (provider: string): boolean =>
    configured.has(provider) ||
    (provider === "openai" && configured.has("openai-responses")) ||
    (provider === "gemini" && configured.has("google"));

  // Before any key check: the provider refuses it whatever key is used.
  if (modelRetirement(m.id)) return "model_retired";
  if (m.provider === "openrouter" && m.modelId.endsWith(":batch")) return "batch_only";
  if (RETIRED_MODEL_IDS.has(m.id)) return "retired";
  if (m.provider === "openrouter" && getOpenRouterListing(m.modelId) === null) return "not_offered_by_provider";
  const platformAzure = m.provider === "azure" && isUnscopedPlatformAzureModel(m.modelId, keyScope);
  if (!platformAzure && tenantHas(m.provider)) return undefined;
  const platform = platformKey(m.provider, m.modelId);
  if (platform === null) return "no_tenant_key";
  if (keyScope?.trim()) return "scope_excludes_platform";
  if (!platform) return "platform_key_missing";
  if (PLATFORM_KEY_REFUSED_IDS.has(m.id)) return "not_offered_by_provider";
  if (modelPriceStatus(m.id) === "unknown") return "unpriced";
  return undefined;
}

/**
 * The provider retirement of the model `rawModel` names, as a run would resolve it: a virtual alias
 * (`camelrun/fast`) as the model it expands to, a bare `claude-*` id as `anthropic/<id>`, `google/` as `gemini/`.
 */
export function retirementOf(rawModel: string | null | undefined, env?: Pick<Env, "DEFAULT_MODEL">) {
  if (typeof rawModel !== "string" || !rawModel.trim()) return undefined;
  const direct = modelRetirement(rawModel) ?? modelRetirement(expandModelAlias(rawModel.trim(), env));
  if (direct) return direct;
  try {
    const ref = parsePiModelRef(rawModel, env);
    return modelRetirement(`${ref.provider}/${ref.modelId}`);
  } catch {
    // A model with no provider is refused elsewhere, with its own error.
    return undefined;
  }
}

/**
 * Refuses a model its provider retired (`400 model_retired`, naming the replacement). Never substitutes the
 * replacement: the caller must change the model.
 */
export function assertModelNotRetired(rawModel: string | null | undefined, env?: Pick<Env, "DEFAULT_MODEL">): void {
  const retirement = retirementOf(rawModel, env);
  if (retirement) throw modelRetiredError(retirement);
}

export const assertModelNotRetiredEffect = Effect.fn("Models.assertNotRetired")(function*(
  rawModel: string | null | undefined,
  env?: Pick<Env, "DEFAULT_MODEL">,
) {
  const retirement = retirementOf(rawModel, env);
  if (retirement) return yield* fromApiError(modelRetiredError(retirement));
});
