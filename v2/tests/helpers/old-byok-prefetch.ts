import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import type { ModelRef } from "@earendil-works/pi-durable";
import { ApiError, type Env, type ProviderCredentials, type StartRunHints } from "../../worker/src/types.ts";

// The AgentDO prefetch fast path for models with tenant key candidates, frozen from 8a558ec0b.
// Keep its model parser and aliases here so changes to the current AgentDO cannot change this side of the test.
export function oldPrefetchedCredentialsFor(
  env: Pick<Env, "DEFAULT_MODEL">,
  rawModel: string,
  keyScope: string | null,
  prefetchedProvider: StartRunHints["prefetchedProvider"],
): Record<string, ProviderCredentials | null> | undefined {
  const normScope = keyScope?.trim() || null;
  if (
    prefetchedProvider !== undefined &&
    prefetchedProvider.model === rawModel &&
    (prefetchedProvider.keyScope ?? null) === normScope
  ) {
    const ref = parsePiModelRef(prefetchedProvider.model, env);
    return { [ref.provider]: prefetchedProvider.credentials };
  }
  return undefined;
}

const DEFAULT_MODEL_ID = "azure/gpt-6.1-terra";

function expandModelAlias(rawModel: string, env?: Pick<Env, "DEFAULT_MODEL">): string {
  if (rawModel === "camelrun/default") {
    const configured = env?.DEFAULT_MODEL?.trim();
    const target = configured && configured !== "camelrun/default" ? configured : DEFAULT_MODEL_ID;
    return VIRTUAL_MODEL_ALIASES[target] ?? target;
  }
  return VIRTUAL_MODEL_ALIASES[rawModel] ?? rawModel;
}

const VIRTUAL_MODEL_ALIASES: Record<string, string> = {
  "camelrun/default": DEFAULT_MODEL_ID,
  "camelrun/fast": "openrouter/meta/muse-ember",
  "camelrun/strong": "openrouter/google/gemini-4-carbon",
  // Only camelrun/* and the bare name: a provider/ id is never aliased to another provider.
  "muse-ember": "openrouter/meta/muse-ember",
};

function parsePiModelRef(
  rawModel: string | undefined,
  env?: Pick<Env, "DEFAULT_MODEL">,
): ModelRef {
  const candidate = (rawModel || env?.DEFAULT_MODEL || DEFAULT_MODEL_ID).trim();
  const expanded = expandModelAlias(candidate, env);

  if (expanded === "mock" || expanded.startsWith("mock/")) {
    return {
      provider: "mock",
      modelId: expanded === "mock" ? "default" : expanded.slice("mock/".length) || "default",
    };
  }

  const slashIdx = expanded.indexOf("/");
  if (slashIdx > 0) {
    const rawProvider = expanded.slice(0, slashIdx).toLowerCase();
    const modelId = expanded.slice(slashIdx + 1);
    const provider =
      rawProvider === "google"
        ? "gemini"
        : rawProvider === "openai-responses"
          ? "openai"
          : rawProvider;
    return { provider, modelId };
  }

  if (expanded.startsWith("claude-")) return { provider: "anthropic", modelId: expanded };
  if (expanded.startsWith("gemini-") || expanded.startsWith("gemma-")) {
    return { provider: "gemini", modelId: expanded };
  }
  if (expanded.startsWith("grok-")) return { provider: "xai", modelId: expanded };
  if (Object.hasOwn(OPENAI_MODELS, expanded)) return { provider: "openai", modelId: expanded };
  // A bare id names no provider: never guess one (it used to become openai/<id>).
  throw new ApiError(
    400,
    "model_provider_required",
    `Model '${expanded}' names no provider; use provider/model-id, e.g. openai/${expanded} (see GET /v2/models)`,
  );
}
