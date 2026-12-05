// Model ids, aliases and provider-candidate lookup: pure functions with no pi-ai import, so a Durable Object that only
// needs to name a model (TenantDO) does not load pi-ai and the provider SDKs at startup. pi/models.ts re-exports them.
import type { Env } from "../types.ts";

export const PLATFORM_AZURE_MODELS = new Set(["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol"]);
export const DEFAULT_MODEL_ID = "azure/gpt-6-luna";
export function isUnscopedPlatformAzureModel(modelId: string, keyScope?: string | null): boolean {
  return !keyScope?.trim() && PLATFORM_AZURE_MODELS.has(modelId);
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

  let explicitProvider: string | null = null;
  let modelId = model;
  const slashIdx = model.indexOf("/");
  if (slashIdx > 0) {
    explicitProvider = model.slice(0, slashIdx).toLowerCase();
    modelId = model.slice(slashIdx + 1);
  }

  if (explicitProvider === "azure") {
    const candidates = isUnscopedPlatformAzureModel(modelId, keyScope) ? [] : ["azure"];
    return { isMock: false, modelId, explicitProvider, candidates };
  }
  if (explicitProvider === "openai-codex") return { isMock: false, modelId, explicitProvider, candidates: ["openai-codex"] };
  if (explicitProvider === "custom" || explicitProvider?.startsWith("bedrock-openai-")) {
    return { isMock: false, modelId, explicitProvider, candidates: [explicitProvider] };
  }

  const candidates: string[] = [];
  if (explicitProvider === "anthropic" || (!explicitProvider && modelId.startsWith("claude-"))) {
    candidates.push("anthropic");
  } else if (explicitProvider === "google") {
    candidates.push("google", "gemini");
  } else if (
    explicitProvider === "gemini" ||
    (!explicitProvider && (modelId.startsWith("gemini-") || modelId.startsWith("gemma-")))
  ) {
    candidates.push("gemini", "google");
  } else if (explicitProvider === "openrouter") {
    candidates.push("openrouter");
  } else if (explicitProvider === "openai-responses") {
    candidates.push("openai-responses", "openai");
  } else if (explicitProvider === "openai") {
    candidates.push("openai", "openai-responses");
  } else if (explicitProvider) {
    candidates.push(explicitProvider);
  } else if (modelId.startsWith("grok-")) {
    candidates.push("xai");
  } else {
    candidates.push("openai", "openai-responses");
  }

  return { isMock: false, modelId, explicitProvider, candidates: [...new Set(candidates)] };
}

export function expandModelAlias(rawModel: string, env?: Pick<Env, "DEFAULT_MODEL">): string {
  if (rawModel === "camelrun/default") {
    const configured = env?.DEFAULT_MODEL?.trim();
    const target = configured && configured !== "camelrun/default" ? configured : DEFAULT_MODEL_ID;
    return VIRTUAL_MODEL_ALIASES[target] ?? target;
  }
  return VIRTUAL_MODEL_ALIASES[rawModel] ?? rawModel;
}

export const VIRTUAL_MODEL_ALIASES: Record<string, string> = {
  "camelrun/default": DEFAULT_MODEL_ID,
  "camelrun/fast": "openrouter/meta/muse-ember",
  "camelrun/strong": "openrouter/google/gemini-4-carbon",
  // Only camelrun/* and the bare name: a provider/ id is never aliased to another provider.
  "muse-ember": "openrouter/meta/muse-ember",
};

export function concreteModelId(rawModel: string | undefined, env?: Pick<Env, "DEFAULT_MODEL">): string {
  return expandModelAlias((rawModel || env?.DEFAULT_MODEL || DEFAULT_MODEL_ID).trim(), env);
}

