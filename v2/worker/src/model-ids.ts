/**
 * Model ids without the model catalog: virtual aliases (`camelrun/default`), the default model, provider parsing and
 * key lookup order, and provider retirements. No runtime imports beyond two small leaf modules, so TenantDO, auth and
 * the compat facades can name and check models without bundling `model-catalog-data.ts` (prices and sizes) or pi-ai.
 * pi/models.ts and model-catalog-data.ts re-export these names.
 */
import type { ModelRef } from "@earendil-works/pi-durable";
import { PI_AI_OPENAI_MODEL_IDS } from "./pi-ai-openai-ids.generated.ts";
import { ApiError, type Env } from "./types.ts";

export type { ModelRef };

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

/**
 * A model its provider has retired: requests to it fail at the provider (Anthropic answers 404 `not_found_error`).
 * Its catalog row stays, so usage already recorded on it keeps its price; nothing new runs on it. A run, session,
 * agent, definition, default model or import naming it is refused with `400 model_retired`, which names
 * `replacement`. camelRun never runs `replacement` (or anything else) in its place: the caller changes the model.
 */
export interface ModelRetirement {
  /** Catalog id, `provider/modelId`. */
  id: string;
  /** The provider's name for it, for messages. */
  name: string;
  /** The day the provider stopped serving it (YYYY-MM-DD). */
  retiredOn: string;
  /** The model to move to, a catalog id. Only named in errors and listings; never used in place of `id`. */
  replacement: string;
  /** Who retired it. */
  retiredBy: string;
}

/**
 * Provider retirements, from Anthropic's model deprecations page
 * (https://platform.claude.com/docs/en/about-claude/model-deprecations, checked 2026-12-02). These dates are the
 * Claude API's; Bedrock and Vertex set their own, so `amazon-bedrock/` ids are not listed. The dated ids next to the
 * catalog's aliases are listed too: a tenant's own Anthropic key can name them, and they fail the same way.
 */
export const PROVIDER_RETIRED_MODELS: readonly ModelRetirement[] = [
  // Replacement chosen by camelRun (2026-12-02): Haiku 5.5, not the page's Haiku 4.5.
  ...["claude-3-5-haiku-latest", "claude-3-5-haiku-20241022"].map((modelId) => ({
    id: `anthropic/${modelId}`, name: "Claude Haiku 3.5", retiredOn: "2026-02-19", replacement: "anthropic/claude-haiku-5-5", retiredBy: "Anthropic",
  })),
  ...["claude-sonnet-4-0", "claude-sonnet-4-20250514"].map((modelId) => ({
    id: `anthropic/${modelId}`, name: "Claude Sonnet 4", retiredOn: "2026-06-15", replacement: "anthropic/claude-sonnet-5-5", retiredBy: "Anthropic",
  })),
  ...["claude-sonnet-4-5", "claude-sonnet-4-5-20250929"].map((modelId) => ({
    id: `anthropic/${modelId}`, name: "Claude Sonnet 4.5", retiredOn: "2026-11-30", replacement: "anthropic/claude-sonnet-5-5", retiredBy: "Anthropic",
  })),
  // OpenAI's API only (deprecations page): it answers 404 "The model gpt-5-nano has been deprecated". Azure keeps
  // serving gpt-5-nano until 2027-02-09 on its own schedule, so azure/gpt-5-nano is not marked.
  ...["gpt-5-nano", "gpt-5-nano-2025-08-07"].map((modelId) => ({
    id: `openai/${modelId}`, name: "GPT-5 nano", retiredOn: "2026-12-11", replacement: "openai/gpt-6-luna", retiredBy: "OpenAI",
  })),
];

const RETIRED_BY_ID = new Map(PROVIDER_RETIRED_MODELS.map((r) => [r.id.toLowerCase(), r]));

/** The provider retirement of exactly `provider/modelId` (case-insensitive), if it has one. */
export function modelRetirement(rawModel: string | null | undefined): ModelRetirement | undefined {
  return rawModel ? RETIRED_BY_ID.get(rawModel.trim().toLowerCase()) : undefined;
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
