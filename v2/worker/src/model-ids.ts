/**
 * Model ids without the model catalog: virtual aliases (`camelrun/default`), the default model, provider parsing and
 * key lookup order, and provider retirements. Only leaf-module imports, so TenantDO, auth and
 * the compat facades can name and check models without bundling `model-catalog-data.ts` (prices and sizes) or pi-ai.
 * pi/models.ts and model-catalog-data.ts re-export these names.
 */
import type { ModelRef } from "@earendil-works/pi-durable";
import { isRetiredMediaModel, retiredModelForInput, type ModelRetirement } from "../../shared/model-retirements.ts";
import { PI_AI_OPENAI_MODEL_IDS } from "./pi-ai-openai-ids.generated.ts";
import { ApiError, type Env } from "./types.ts";

export type { ModelRef };
export { isRetiredMediaModel, modelRetirement, PROVIDER_RETIRED_MODELS, type ModelRetirement } from "../../shared/model-retirements.ts";

export const PLATFORM_AZURE_MODELS = new Set(["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol"]);
export const DEFAULT_MODEL_ID = "azure/gpt-6-luna";

export function isUnscopedPlatformAzureModel(modelId: string, keyScope?: string | null): boolean {
  return !keyScope?.trim() && PLATFORM_AZURE_MODELS.has(modelId);
}

export const VIRTUAL_MODEL_ALIASES: Record<string, string> = {
  "camelrun/default": DEFAULT_MODEL_ID,
  "camelrun/deepseek-flash": "openrouter/deepseek/deepseek-v4.1-flash-1214",
  "camelrun/fast": "openrouter/meta/muse-ember",
  "camelrun/strong": "openrouter/google/gemini-4-carbon",
  // Only camelrun/* and the bare name: a provider/ id is never aliased to another provider.
  "muse-ember": "openrouter/meta/muse-ember",
};

/**
 * A virtual model's real id. `camelrun/default` is the runtime's configured default (env.DEFAULT_MODEL, else
 * DEFAULT_MODEL_ID), the same model an agent that names none gets; the others are fixed.
 */
export function expandModelAlias(rawModel: string, env?: Pick<Env, "DEFAULT_MODEL">): string {
  if (rawModel === "camelrun/default") {
    const configured = env?.DEFAULT_MODEL?.trim();
    const target = configured && configured !== "camelrun/default" ? configured : DEFAULT_MODEL_ID;
    return VIRTUAL_MODEL_ALIASES[target] ?? target;
  }
  return VIRTUAL_MODEL_ALIASES[rawModel] ?? rawModel;
}

export function concreteModelId(rawModel: string | undefined, env?: Pick<Env, "DEFAULT_MODEL">): string {
  return expandModelAlias((rawModel || env?.DEFAULT_MODEL || DEFAULT_MODEL_ID).trim(), env);
}

/** Maps provider aliases in model refs (`google/...`, `openai-responses/...`) to canonical pi provider IDs. */
export const CANONICAL_PROVIDER: Record<string, string> = {
  google: "gemini",
  "openai-responses": "openai",
};

/** Ordered secret lookup keys per canonical provider (direct key first, legacy alias second). */
export const PROVIDER_SECRET_ALIASES: Record<string, readonly string[]> = {
  gemini: ["gemini", "google"],
  openai: ["openai", "openai-responses"],
};

export function inferBareProvider(modelId: string): string | undefined {
  if (modelId.startsWith("claude-")) return "anthropic";
  if (modelId.startsWith("gemini-") || modelId.startsWith("gemma-")) return "gemini";
  if (modelId.startsWith("grok-")) return "xai";
  if (PI_AI_OPENAI_MODEL_IDS.has(modelId)) return "openai";
  return undefined;
}

export function getProviderLookupCandidates(
  env: Env,
  rawModel: string,
  keyScope?: string | null,
): {
  isMock: boolean;
  modelId: string;
  explicitProvider: string | null;
  candidates: string[];
} {
  const model = concreteModelId(rawModel, env);
  if (model === "mock" || model.startsWith("mock/")) {
    return { isMock: true, modelId: model, explicitProvider: null, candidates: [] };
  }

  const slashIdx = model.indexOf("/");
  const explicitProvider = slashIdx > 0 ? model.slice(0, slashIdx).toLowerCase() : null;
  const modelId = slashIdx > 0 ? model.slice(slashIdx + 1) : model;

  if (explicitProvider === "azure" && isUnscopedPlatformAzureModel(modelId, keyScope)) {
    return { isMock: false, modelId, explicitProvider, candidates: [] };
  }

  const canonical = explicitProvider
    ? (CANONICAL_PROVIDER[explicitProvider] ?? explicitProvider)
    : (inferBareProvider(modelId) ?? "openai");
  const base = PROVIDER_SECRET_ALIASES[canonical] ?? [canonical];
  const candidates =
    explicitProvider && explicitProvider !== canonical
      ? [explicitProvider, ...base.filter((p) => p !== explicitProvider)]
      : [...base];
  return { isMock: false, modelId, explicitProvider, candidates };
}

export function parsePiModelRef(
  rawModel: string | undefined,
  env?: Pick<Env, "DEFAULT_MODEL">,
): ModelRef {
  const expanded = concreteModelId(rawModel, env);

  if (expanded === "mock" || expanded.startsWith("mock/")) {
    return {
      provider: "mock",
      modelId: expanded === "mock" ? "default" : expanded.slice("mock/".length) || "default",
    };
  }

  const slashIdx = expanded.indexOf("/");
  if (slashIdx > 0) {
    const rawProvider = expanded.slice(0, slashIdx).toLowerCase();
    return {
      provider: CANONICAL_PROVIDER[rawProvider] ?? rawProvider,
      modelId: expanded.slice(slashIdx + 1),
    };
  }

  const provider = inferBareProvider(expanded);
  if (provider) return { provider, modelId: expanded };
  // A bare id names no provider: never guess one (it used to become openai/<id>).
  throw new ApiError(
    400,
    "model_provider_required",
    `Model '${expanded}' names no provider; use provider/model-id, e.g. openai/${expanded} (see GET /v2/models)`,
  );
}

/** The `400 model_retired` error for a retired model: what was retired, by whom, and what to use instead. */
export function modelRetiredError(retirement: ModelRetirement): ApiError {
  return new ApiError(
    400,
    "model_retired",
    `${retirement.name} (\`${retirement.id}\`) was retired by ${retirement.retiredBy}; use \`${retirement.replacement}\``,
    { replacement: retirement.replacement },
  );
}

/**
 * The provider retirement of the model `rawModel` names, as a run would resolve it: a virtual alias
 * (`camelrun/fast`) as the model it expands to, a bare `claude-*` id as `anthropic/<id>`, `google/` as `gemini/`.
 */
export function retirementOf(rawModel: string | null | undefined, env?: Pick<Env, "DEFAULT_MODEL">) {
  if (typeof rawModel !== "string" || !rawModel.trim()) return undefined;
  return retiredModelForInput(expandModelAlias(rawModel.trim(), env));
}

/** Resolve a saved preference for new work only. Never use this for pricing, receipts, history or explicit input. */
export function storedModelId(raw: string | undefined, env?: Pick<Env, "DEFAULT_MODEL">): string {
  const model = concreteModelId(raw, env);
  return retiredModelForInput(model)?.replacement ?? model;
}

/** Alias targets belong to their provider. Azure targets are deployment names chosen by the tenant. */
export function aliasTargetRetirement(provider: string, upstream: string | undefined) {
  if (!upstream || provider === "azure") return undefined;
  return retiredModelForInput(`${provider}/${upstream}`);
}

/**
 * Refuses a model its provider retired (`400 model_retired`, naming the replacement). Never substitutes the
 * replacement: the caller must change the model.
 */
export function assertModelNotRetired(rawModel: string | null | undefined, env?: Pick<Env, "DEFAULT_MODEL">): void {
  const retirement = retirementOf(rawModel, env);
  if (retirement) throw modelRetiredError(retirement);
  if (rawModel && isRetiredMediaModel(rawModel)) {
    throw new ApiError(400, "model_retired", `Media model '${rawModel}' has retired`);
  }
}
