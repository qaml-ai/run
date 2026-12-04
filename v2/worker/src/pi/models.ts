import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import { isNumber, isObject, isObjectOrArray, isString } from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  calculateCost,
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  type Api,
  type ApiStreamOptions,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context as PiAiContext,
  type ImageContent,
  type Message as PiAiMessage,
  type Model,
  type MutableModels,
  type ProviderStreams,
  type SimpleStreamOptions,
  type TextContent,
  type Tool as PiAiTool,
  type ToolCall,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import * as anthropicMessagesModule from "@earendil-works/pi-ai/api/anthropic-messages";
import * as azureOpenAIResponsesModule from "@earendil-works/pi-ai/api/azure-openai-responses";
import * as googleGenerativeAIModule from "@earendil-works/pi-ai/api/google-generative-ai";
import * as openAICodexResponsesModule from "@earendil-works/pi-ai/api/openai-codex-responses";
import * as openAICompletionsModule from "@earendil-works/pi-ai/api/openai-completions";
import * as openAIResponsesModule from "@earendil-works/pi-ai/api/openai-responses";

import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { AZURE_MODELS } from "@earendil-works/pi-ai/providers/azure.models";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";
import { OPENAI_CODEX_MODELS } from "@earendil-works/pi-ai/providers/openai-codex.models";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import {
  defineExtension,
  GenerationTask,
  hook,
  type Extension,
  type GenerationHooks,
  type JsonObject,
  type ModelRef,
} from "@earendil-works/pi-durable";
import { recordCamelRunAnalytics, type AnalyticsTarget } from "../analytics.ts";
import { domainFailure, legacy, runLegacy } from "../api/support.ts";
import { randomId } from "../crypto.ts";
import { BadRequestError, fromApiError, ProviderError, toApiError, type DomainError } from "../effect/errors.ts";
import { FILE_LIMITS } from "../lib/limits.ts";
import { DEFAULT_VM_SIZE, vmUsdPerSecond, type VmSize } from "../lib/vm-size.ts";
import { lookupJevCost } from "../decision-classifiers.ts";
import { catalogThinkingLevelMap, declaredModelCatalogBase, lookupCatalogModel, modelRetiredError, modelRetirement, V2_MODEL_CATALOG, type ModelCostSpec } from "../model-catalog-data.ts";
import type { TenantDO } from "../tenant-do.ts";
import {
  ApiError,
  estimateTokens,
  type Env,
  type LlmToolSchema,
  type ModelStreamChunk,
  type ProviderApiStyle,
  type DeclaredModelSpec,
  type ProviderCredentials,
  type RpcStub,
  type RunUsage,
  type StartRunHints,
} from "../types.ts";
import {
  ensureOpenRouterPrices,
  getDynamicOpenRouterPrice,
  getOpenRouterListing,
  type DynamicOpenRouterPrice,
} from "./openrouter-prices.ts";
import { makeMarker, parseMarker, type ImageReference } from "./image-request-marker.ts";
import { streamingFetch } from "./image-request-stream.ts";
import { isReasoningRequiredError, modelFailure, scrubProviderError } from "./provider-errors.ts";
import { assertMockModelAllowed } from "../lib/runtime-env.ts";
import { readStoredPiImage } from "./image-storage.ts";

function tenantStub(env: Env, tenantId: string): RpcStub<TenantDO> {
  return env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as RpcStub<TenantDO>;
}

const PI_MODEL_CATALOGS = new Map<string, Readonly<Record<string, Model<Api>>>>([
  ["azure", AZURE_MODELS],
  ["openai", OPENAI_MODELS],
  ["anthropic", ANTHROPIC_MODELS],
  ["gemini", GOOGLE_MODELS],
  ["openai-codex", OPENAI_CODEX_MODELS],
]);

function lookupPiAiModel(resolved: string): Model<Api> | undefined {
  const ref = parsePiModelRef(resolved);
  return PI_MODEL_CATALOGS.get(ref.provider)?.[ref.modelId];
}

/**
 * Fetched OpenRouter price for an `openrouter/<id>` model that is NOT in pi-ai or the static catalog (static always
 * wins). Needs `ensureOpenRouterPrices()` to have run in this isolate; `resolveTenantByokProvider` does that.
 */
function lookupDynamicOpenRouter(resolved: string): DynamicOpenRouterPrice | undefined {
  if (!resolved.startsWith("openrouter/") || lookupCatalogModel(resolved)) return undefined;
  return getDynamicOpenRouterPrice(resolved.slice("openrouter/".length));
}

export function isReasoningModel(rawModel: string): boolean {
  const resolved = VIRTUAL_MODEL_ALIASES[rawModel] ?? rawModel;
  const piModel = lookupPiAiModel(resolved);
  if (piModel) return Boolean(piModel.reasoning);
  const cat = lookupCatalogModel(resolved);
  if (cat) return Boolean(cat.reasoning);
  return Boolean(lookupDynamicOpenRouter(resolved)?.reasoning);
}

/**
 * The thinking level a call gets when none was asked for: "low" for a reasoning model, else none (null). pi-ai
 * sends an unset level as "off" (`reasoning: {effort: "none"}` on OpenRouter and OpenAI, thinking disabled on
 * Anthropic and Gemini), and about 31% of OpenRouter's reasoning models (Gemini 4 Carbon, Claude Sonnet 5.5, o3,
 * gpt-oss-120b...) and OpenAI's chat-latest refuse that with a 400 "Reasoning is mandatory".
 */
export function defaultThinkingLevel(reasoning: boolean, provider?: string): "low" | null {
  return reasoning && (provider === undefined || LOW_BY_DEFAULT_PROVIDERS.has(provider)) ? "low" : null;
}

/**
 * Where an unset level is sent as an explicit reasoning-off that reasoning models refuse: OpenRouter and OpenAI
 * (`effort: "none"`), Azure and ChatGPT sign-in (same API), Gemini (thinking budget 0). Elsewhere (Anthropic direct,
 * Amazon Bedrock, custom providers) an unset level keeps the provider's own default, as before.
 */
const LOW_BY_DEFAULT_PROVIDERS: ReadonlySet<string> = new Set(["openrouter", "openai", "openai-codex", "azure", "gemini"]);

/**
 * The thinking level an agent run (and so the Managed Agents and OpenAI facades) uses: the configured one, else
 * `defaultThinkingLevel` for the model. `reasoning` is the built model's flag when known.
 */
export function agentThinkingLevel<T extends string>(
  configured: T | null | undefined,
  rawModel: string,
  reasoning?: boolean,
): T | "low" | null {
  return configured ?? defaultThinkingLevel(reasoning ?? isReasoningModel(rawModel), parsePiModelRef(rawModel).provider);
}

export { isReasoningRequiredError } from "./provider-errors.ts";

/** `AssistantMessage.diagnostics` type of a response that was retried at "low" after a reasoning-off refusal. */
export const REASONING_RETRY_DIAGNOSTIC = "camelrun_reasoning_retry";

/** Whether a response needed the reasoning retry (see wrapStreamsWithOverrides). */
export function wasReasoningRetried(message: Pick<AssistantMessage, "diagnostics"> | undefined): boolean {
  return Boolean(message?.diagnostics?.some((d) => d.type === REASONING_RETRY_DIAGNOSTIC));
}

/**
 * Cloudflare's 522 (connection timed out) or 523 (origin unreachable) in front of a provider: the request never
 * reached the model, so nothing was generated or billed. pi-ai retries 520, 524 and 525 but not these, so every run
 * that hit one failed (2 of 2 Azure runs with a 522 in the 48 hours to 2026-12-01). Only the status forms count, so
 * a body that merely mentions the number (a token count) is not one.
 */
export function isOriginUnreachableError(message: string | undefined): boolean {
  if (!message) return false;
  return /\(52[23]\)|^52[23](?![0-9])|error code:?\s*52[23](?![0-9])/i.test(message.trim());
}

/** Retries of an origin-unreachable error before any output, on the same model and provider (not a fallback). */
export const ORIGIN_UNREACHABLE_RETRIES = 2;
const ORIGIN_UNREACHABLE_BASE_DELAY_MS = 1_000;

/**
 * VM time (a command's exec time in its workspace VM), USD per second at the default instance type (`standard-2`).
 * Every size is priced at Cloudflare's own cost with no margin: `vmUsdPerSecond` in lib/vm-size.ts has the formula
 * and the published rates. Until 2026-12 every VM ran at `standard-1` and was billed $0.00005 per second.
 */
export const VM_USD_PER_SECOND = vmUsdPerSecond(DEFAULT_VM_SIZE);

/** VM time for `vmMs` milliseconds at `size`, rounded to the ledger's 8 decimals. */
export function calculateVmCostUsd(vmMs: number, size: VmSize): number {
  if (!Number.isFinite(vmMs) || vmMs <= 0) return 0;
  return Number(((vmMs / 1000) * vmUsdPerSecond(size)).toFixed(8));
}

/**
 * Agent time: USD per hour a run spends metering as `running` (see accrueAgentTime), in ms. THE rate: change it here
 * only; docs/pricing.md quotes it and tests derive their expected amounts from it. Charged for BYOK runs too.
 */
export const AGENT_TIME_USD_PER_HOUR = 0.05;
export const AGENT_TIME_USD_PER_SECOND = AGENT_TIME_USD_PER_HOUR / 3600;

/** Cumulative agent-time cost for `agentMs` milliseconds, rounded to the ledger's 8 decimals. */
export function calculateAgentTimeCostUsd(agentMs: number): number {
  if (!Number.isFinite(agentMs) || agentMs <= 0) return 0;
  return Number(((agentMs / 1000) * AGENT_TIME_USD_PER_SECOND).toFixed(8));
}

/**
 * Adds the running segment [segStart, now) to `usage` (agentMs and its cost inside costUsd). Delta cost is the
 * difference of rounded cumulative costs, so repeated accrual never drifts from calculateAgentTimeCostUsd(total).
 * Returns the new segment start (`now`), or null when there was no open segment.
 */
export function accrueAgentTime(
  usage: { agentMs?: number; costUsd: number },
  segStart: number | null,
  now: number,
): number | null {
  if (segStart === null || !Number.isFinite(segStart)) return null;
  const delta = Math.max(0, Math.round(now - segStart));
  if (delta === 0) return Math.max(segStart, now);
  const before = Math.max(0, usage.agentMs ?? 0);
  const after = before + delta;
  usage.agentMs = after;
  usage.costUsd = Number((usage.costUsd + calculateAgentTimeCostUsd(after) - calculateAgentTimeCostUsd(before)).toFixed(8));
  return now;
}

/**
 * Pure cost calculation helper (zero `cloudflare:workers` runtime imports) matching
 * CamelRun v2's tiered pricing, cache-read, and cache-write pricing rules.
 * Prefers bundled `pi-ai` model metadata via `calculateCost()` before falling back
 * to `V2_MODEL_CATALOG`.
 */
export function calculatePiCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
  vmMs = 0,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
): number {
  // VM time here is at the default instance type; a command's VM time is priced at its own (calculateVmCostUsd).
  const vmCost = calculateVmCostUsd(vmMs, DEFAULT_VM_SIZE);
  const resolved = VIRTUAL_MODEL_ALIASES[model] ?? model;
  if (resolved.startsWith("mock/") || resolved === "mock") {
    return Number(vmCost.toFixed(8));
  }

  const clampedCacheRead = Math.max(0, Math.min(inputTokens, cacheReadTokens));
  const clampedCacheWrite = Math.max(0, Math.min(inputTokens - clampedCacheRead, cacheWriteTokens));
  const uncachedInput = Math.max(0, inputTokens - clampedCacheRead - clampedCacheWrite);

  const piModel = lookupPiAiModel(resolved);
  if (piModel) {
    const usage: Usage = {
      input: uncachedInput,
      output: outputTokens,
      cacheRead: clampedCacheRead,
      cacheWrite: clampedCacheWrite,
      totalTokens: inputTokens + outputTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    calculateCost(piModel, usage);
    return Number((usage.cost.total + vmCost).toFixed(8));
  }

  const catalogEntry = lookupCatalogModel(resolved);
  const pickTier = (cost: ModelCostSpec) => {
    if (cost.tiers && cost.tiers.length > 0) {
      let active: { input: number; output: number; cacheRead?: number; cacheWrite?: number } = cost;
      for (const tier of cost.tiers) {
        if (inputTokens > tier.inputTokensAbove) active = tier;
      }
      return active;
    }
    return cost;
  };
  const jevEntry = catalogEntry ? undefined : lookupJevCost(resolved);
  const dynamicEntry = catalogEntry || jevEntry ? undefined : lookupDynamicOpenRouter(resolved);
  const pricing =
    resolved === "azure/gpt-6.2-sol" && inputTokens > 272_000
      ? { input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }
      : catalogEntry
        ? pickTier(catalogEntry.cost)
        : jevEntry
          ? jevEntry
          : dynamicEntry
            ? pickTier(dynamicEntry)
            : null;
  if (!pricing) {
    // No price is never a default price: only a call with no tokens (VM time alone) can be costed.
    if (inputTokens > 0 || outputTokens > 0) {
      throw new ApiError(400, "model_price_unknown", `Model '${model}' has no known price`);
    }
    return Number(vmCost.toFixed(8));
  }
  // A model with no listed cache price bills cached tokens at its input price (as OpenRouter's table does): never an
  // assumed discount.
  const cacheReadRate = pricing.cacheRead ?? pricing.input;
  const cacheWriteRate = pricing.cacheWrite ?? pricing.input;
  const tokenCost =
    (uncachedInput * pricing.input +
      clampedCacheRead * cacheReadRate +
      clampedCacheWrite * cacheWriteRate +
      outputTokens * pricing.output) /
    1_000_000;
  return Number((tokenCost + vmCost).toFixed(8));
}

/**
 * True when the model has a real price: pi-ai's bundled metadata or `V2_MODEL_CATALOG`. `mock` is free by design.
 * `calculatePiCostUsd` still falls back to $0.50/$2 per Mtok for anything else, which is fine for BYOK (billed $0)
 * but a billing hole on the platform key, so platform-billed admission uses `assertPlatformModelPriced`.
 */
/**
 * How a platform-billed call to the model is priced:
 * - `priced`: a positive token price (pi-ai, the static catalog or OpenRouter's table);
 * - `free`: genuinely free, only an `openrouter/...:free` id whose price is 0 in the catalog and in OpenRouter's live
 *   list when one is cached;
 * - `cost_reported`: any other OpenRouter model priced 0 or variable (`openrouter/auto`, `typesafe/jev-router`,
 *   `openrouter/free`; OpenRouter lists -1): billed what OpenRouter reports charging (`usage.cost`), never $0 at the
 *   catalog price;
 * - `unknown`: no price, or a 0 price with no reported cost to bill from. Refused on platform credits.
 */
export type ModelPriceStatus = "priced" | "free" | "cost_reported" | "unknown";

export function modelPriceStatus(rawModel: string): ModelPriceStatus {
  const resolved = VIRTUAL_MODEL_ALIASES[rawModel] ?? rawModel;
  if (resolved === "mock" || resolved.startsWith("mock/")) return "priced";
  const ref = parsePiModelRef(resolved);
  const isOpenRouter = ref.provider === "openrouter";
  const live = isOpenRouter ? getOpenRouterListing(ref.modelId) : undefined;
  const cost =
    lookupPiAiModel(resolved)?.cost ??
    lookupCatalogModel(resolved)?.cost ??
    lookupJevCost(resolved) ??
    lookupDynamicOpenRouter(resolved);
  if (!cost) return isOpenRouter && live === "variable" ? "cost_reported" : "unknown";
  if (cost.input > 0 || cost.output > 0) return "priced";
  if (!isOpenRouter) return "unknown";
  if (ref.modelId.endsWith(":free") && (live === undefined || live === "free")) return "free";
  return "cost_reported";
}

/** With `env`, `camelrun/default` is priced as the model it runs on (env.DEFAULT_MODEL); see expandModelAlias. */
export function hasKnownModelPrice(rawModel: string, env?: Pick<Env, "DEFAULT_MODEL">): boolean {
  return modelPriceStatus(env ? expandModelAlias(rawModel, env) : rawModel) !== "unknown";
}

/**
 * The cost of one provider response on platform credits: agent turns and compaction (buildBillingUsageEvent),
 * `/v2/runs`, `/v2/decisions` and memory consolidation. Catalogued models bill tokens x price; OpenRouter's own
 * reported cost wins for uncatalogued and `cost_reported` models. Nothing is guessed:
 * - a `cost_reported` response without `usage.cost` is `pending` on its generation id: its exact cost is read from
 *   OpenRouter afterwards and settled then (TenantDO.owePendingCost);
 * - a model with no price at all is `unknown` (admission refuses those on platform credits, so on a BYOK call this
 *   only means the informational cost is 0).
 */
export interface ResponseCost {
  costUsd: number;
  /** Set when the cost must be looked up afterwards: OpenRouter's generation id (null when the response had none). */
  pending?: { generationId: string | null };
  unknown?: true;
}

export function responseCost(rawModel: string, message: AssistantMessage): ResponseCost {
  const uncachedInputTokens = message.usage?.input ?? 0;
  const outputTokens = message.usage?.output ?? 0;
  const cacheReadTokens = message.usage?.cacheRead ?? 0;
  const cacheWriteTokens = message.usage?.cacheWrite ?? 0;
  const inputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
  const reportedCost = message.usage?.cost?.total ?? 0;
  const providerBilled = message.provider === "openrouter" && message.usage?.cost?.totalFromProvider === true;
  // A mock model's cost is the one it reports (mockCostPerCallUsd in tests).
  if (message.provider === "mock") return { costUsd: Math.max(0, reportedCost) };
  const status = modelPriceStatus(rawModel);
  if (status === "cost_reported") {
    if (providerBilled) return { costUsd: reportedCost };
    return { costUsd: 0, pending: { generationId: message.responseId || null } };
  }
  if (providerBilled && !lookupCatalogModel(VIRTUAL_MODEL_ALIASES[rawModel] ?? rawModel)) return { costUsd: reportedCost };
  if (status === "unknown") return { costUsd: 0, unknown: true };
  return { costUsd: calculatePiCostUsd(rawModel, inputTokens, outputTokens, 0, cacheReadTokens, cacheWriteTokens) };
}

/** `responseCost(...).costUsd`: the amount known now (0 while a cost is pending or unknown). */
export function responseCostUsd(rawModel: string, message: AssistantMessage): number {
  return responseCost(rawModel, message).costUsd;
}

/**
 * A platform-billed response whose cost is not known yet (pending) or at all (unknown): owe it to TenantDO, which
 * reads the exact cost from OpenRouter and settles it, or marks it unresolved, alerts and pauses the model.
 */
export function owePendingModelCost(
  env: Env,
  tenantId: string,
  input: { refId: string; model: string; generationId: string | null; note: string; agentId?: string; actor?: string },
): Promise<void> {
  return runLegacy(legacy(() => tenantStub(env, tenantId).owePendingCost(input)).pipe(Effect.asVoid));
}

/** Refuse a cost_reported model on platform credits while an earlier call's cost for it is unresolved. */
export function assertModelCostResolved(
  env: Env,
  tenantId: string,
  rawModel: string,
  isByok: boolean,
): Promise<void> {
  return runLegacy(assertModelCostResolvedEffect(env, tenantId, rawModel, isByok));
}

export const assertModelCostResolvedEffect = Effect.fn("Models.assertCostResolved")(function*(
  env: Env,
  tenantId: string,
  rawModel: string,
  isByok: boolean,
) {
  if (isByok) return;
  const ref = yield* Effect.try({ try: () => parsePiModelRef(rawModel, env), catch: domainFailure });
  const model = `${ref.provider}/${ref.modelId}`;
  if (modelPriceStatus(model) !== "cost_reported") return;
  yield* legacy(() => tenantStub(env, tenantId).assertModelCostResolved(model));
});

/**
 * Fail closed before a platform-billed (non-BYOK) model call when the model has no known price, so a model that
 * pi-ai renamed or dropped is never silently billed at the default rate. BYOK runs are billed $0 and skip this.
 */
export function assertPlatformModelPriced(rawModel: string, isByok: boolean, env?: Pick<Env, "DEFAULT_MODEL">): void {
  if (isByok || hasKnownModelPrice(rawModel, env)) return;
  throw new ApiError(
    400,
    "model_price_unknown",
    `Model '${rawModel}' has no known price, so it cannot be billed to platform credits. ` +
      "Choose a model from GET /v2/models, or add your own provider key (BYOK) to use it.",
  );
}

export const PLATFORM_AZURE_MODELS = new Set(["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol"]);
export const DEFAULT_MODEL_ID = "azure/gpt-6-luna";
export const calculateCostUsd = calculatePiCostUsd;

export function isUnscopedPlatformAzureModel(modelId: string, keyScope?: string | null): boolean {
  return !keyScope?.trim() && PLATFORM_AZURE_MODELS.has(modelId);
}

export function addModelUsage(
  usage: RunUsage,
  model: string,
  input: number,
  output: number,
  cacheRead = 0,
  cacheWrite = 0,
  /** The response's own cost (responseCostUsd) when known; else tokens x price. */
  costUsd?: number,
): void {
  const clampedCacheRead = Math.max(0, Math.min(input, cacheRead));
  usage.inputTokens += input;
  usage.outputTokens += output;
  if (clampedCacheRead > 0) {
    usage.cacheReadTokens = (usage.cacheReadTokens ?? 0) + clampedCacheRead;
  }
  const added = costUsd ?? calculatePiCostUsd(model, input, output, 0, clampedCacheRead, cacheWrite);
  usage.costUsd = Number((usage.costUsd + added).toFixed(8));
}

/** The declared context window (pi-ai, the static catalog, OpenRouter's table), or null: never guessed from the name. */
export function getModelContextWindow(rawModel: string): number | null {
  const resolved = VIRTUAL_MODEL_ALIASES[rawModel] ?? rawModel;
  const piModel = lookupPiAiModel(resolved);
  if (piModel && piModel.contextWindow > 0) return piModel.contextWindow;
  const catalogEntry = lookupCatalogModel(resolved);
  if (catalogEntry) return catalogEntry.contextWindow;
  const dynamicEntry = lookupDynamicOpenRouter(resolved);
  if (dynamicEntry) return dynamicEntry.contextWindow;
  return null;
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

  let candidates: string[];
  if (explicitProvider === "azure" && isUnscopedPlatformAzureModel(modelId, keyScope)) {
    candidates = [];
  } else {
    candidates = credentialProviders(explicitProvider ?? inferModelProvider(modelId) ?? "openai");
  }
  return { isMock: false, modelId, explicitProvider, candidates };
}

// Ordered lookups keep a directly configured key ahead of its older provider spelling.
function credentialProviders(provider: string): string[] {
  switch (provider) {
    case "google": return ["google", "gemini"];
    case "gemini": return ["gemini", "google"];
    case "openai-responses": return ["openai-responses", "openai"];
    case "openai": return ["openai", "openai-responses"];
    default: return [provider];
  }
}

function inferModelProvider(modelId: string): string | undefined {
  if (modelId.startsWith("claude-")) return "anthropic";
  if (modelId.startsWith("gemini-") || modelId.startsWith("gemma-")) return "gemini";
  if (modelId.startsWith("grok-")) return "xai";
  return undefined;
}

/**
 * A tenant record that authenticates with its own headers (an AI gateway) has no API key, but pi-ai insists on one.
 * It gets this non-secret placeholder, which the stream wrapper strips before the request leaves (never a platform key).
 */
export const HEADER_AUTH_PLACEHOLDER = "camelrun-header-auth";

function headerAuthPlaceholder(byok: ProviderCredentials | null | undefined): string | undefined {
  return byok && !byok.apiKey && hasCustomAuthHeaders(byok.headers) ? HEADER_AUTH_PLACEHOLDER : undefined;
}

function hasCustomAuthHeaders(headers?: Record<string, string>): boolean {
  return Boolean(headers && Object.keys(headers).length > 0);
}

export function hasByokCredentials(
  creds: ProviderCredentials | null | undefined,
): creds is ProviderCredentials {
  return Boolean(creds && (creds.apiKey || hasCustomAuthHeaders(creds.headers)));
}

type PrefetchedProvider = StartRunHints["prefetchedProvider"];

export function acceptPrefetchedProvider(
  env: Env,
  rawModel: string | undefined,
  keyScope: string | null | undefined,
  prefetched: PrefetchedProvider,
): PrefetchedProvider {
  const concrete = concreteModelId(rawModel, env);
  const scope = keyScope?.trim() || null;
  if (!prefetched || prefetched.model !== concrete || (prefetched.keyScope?.trim() || null) !== scope) {
    return undefined;
  }
  const { isMock, candidates } = getProviderLookupCandidates(env, concrete, scope);
  if (isMock || candidates.length === 0) return undefined;
  const { credentials } = prefetched;
  const provider = credentials?.provider;
  if (credentials !== null && (!isString(provider) || !candidates.includes(provider.toLowerCase()))) return undefined;
  return { ...prefetched, model: concrete };
}

export function prefetchedCredentialsFor(
  env: Env,
  rawModel: string | undefined,
  keyScope: string | null | undefined,
  prefetched: PrefetchedProvider,
): Record<string, ProviderCredentials | null> | undefined {
  const accepted = acceptPrefetchedProvider(env, rawModel, keyScope, prefetched);
  return accepted ? { [parsePiModelRef(accepted.model, env).provider]: accepted.credentials } : undefined;
}

/**
 * Resolves BYOK and, for platform-billed `openrouter/<id>` models outside the static catalog, warms the OpenRouter
 * price table so the sync price helpers (`hasKnownModelPrice`, `calculatePiCostUsd`, `getModelContextWindow`) work.
 */
export function resolveTenantByokProvider(
  env: Env,
  tenantId: string,
  rawModel: string,
  prefetchedProvider?: PrefetchedProvider,
  keyScope?: string | null,
): Promise<{
  isByok: boolean;
  prefetchedProvider: PrefetchedProvider;
}> {
  return runLegacy(resolveTenantByokProviderEffect(env, tenantId, rawModel, prefetchedProvider, keyScope));
}

export const resolveTenantByokProviderEffect = Effect.fn("Models.resolveTenantByokProvider")(function*(
  env: Env,
  tenantId: string,
  rawModel: string,
  prefetchedProvider?: PrefetchedProvider,
  keyScope?: string | null,
) {
  const normScope = keyScope?.trim() || null;
  const concrete = concreteModelId(rawModel, env);
  const { isMock, candidates } = yield* Effect.try({
    try: () => getProviderLookupCandidates(env, concrete, normScope),
    catch: domainFailure,
  });
  let prefetched: PrefetchedProvider = undefined;
  if (!isMock) {
    if (candidates.length) prefetched = acceptPrefetchedProvider(env, concrete, normScope, prefetchedProvider);
    if (!prefetched) {
      let credentials: ProviderCredentials | null = null;
      if (candidates.length) {
        const stub = tenantStub(env, tenantId);
        for (const candidate of candidates) {
          credentials = yield* legacy(() => stub.getProviderSecret(candidate, normScope));
          if (credentials) break;
        }
      }
      prefetched = { model: concrete, keyScope: normScope, credentials };
    }
  }
  const isByok = hasByokCredentials(prefetched?.credentials);
  if (!isByok) yield* Effect.promise(() => warmOpenRouterPrice(rawModel));
  return { isByok, prefetchedProvider: prefetched };
});

/** Warm the OpenRouter price table when `rawModel` is an uncatalogued `openrouter/<id>`. Never throws. */
export async function warmOpenRouterPrice(rawModel: string): Promise<void> {
  const resolved = VIRTUAL_MODEL_ALIASES[rawModel] ?? rawModel;
  if (resolved.startsWith("openrouter/") && !lookupCatalogModel(resolved)) await ensureOpenRouterPrices();
}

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

const VIRTUAL_MODEL_ALIASES: Record<string, string> = {
  "camelrun/default": DEFAULT_MODEL_ID,
  "camelrun/fast": "openrouter/meta/muse-ember",
  "camelrun/strong": "openrouter/google/gemini-4-carbon",
  // Only camelrun/* and the bare name: a provider/ id is never aliased to another provider.
  "muse-ember": "openrouter/meta/muse-ember",
};

export function concreteModelId(rawModel: string | undefined, env?: Pick<Env, "DEFAULT_MODEL">): string {
  return expandModelAlias((rawModel || env?.DEFAULT_MODEL || DEFAULT_MODEL_ID).trim(), env);
}

/**
 * An `amazon-bedrock` record with no `apiStyle` whose `baseUrl` is a region's bedrock-runtime root
 * (`https://bedrock-runtime.<region>.amazonaws.com`, the v1 docs' record): Bedrock's Anthropic Messages API on that
 * host, `<root>/anthropic` (`POST …/anthropic/v1/messages`, the Bedrock API key as `x-api-key`), which takes Claude's
 * inference profile ids (`us.anthropic.claude-opus-5-5`). That root has no `/chat/completions`: an OpenAI chat call
 * there gets a 200 `UnknownOperationException` JSON body, which pi-ai reports as "Stream ended without finish_reason".
 * Null for any other base URL (a gateway, or a path the tenant chose), which keeps its own API.
 */
export function bedrockRuntimeAnthropicBaseUrl(baseUrl: string | null | undefined): string | null {
  const m = /^https:\/\/bedrock-runtime\.([a-z0-9-]+)\.amazonaws\.com\/*$/.exec(baseUrl?.trim() ?? "");
  return m ? `https://bedrock-runtime.${m[1]}.amazonaws.com/anthropic` : null;
}

const OPENAI_COMPAT_DEFAULTS: Record<string, { api: Api; baseUrl: string }> = {
  openai: { api: "openai-responses", baseUrl: "https://api.openai.com/v1" },
  "openai-responses": { api: "openai-responses", baseUrl: "https://api.openai.com/v1" },
  "openai-codex": { api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" },
  anthropic: { api: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
  gemini: { api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
  google: { api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
  openrouter: { api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1" },
  xai: { api: "openai-responses", baseUrl: "https://api.x.ai/v1" },
  meta: { api: "openai-responses", baseUrl: "https://api.meta.ai/v1" },
  deepseek: { api: "openai-completions", baseUrl: "https://api.deepseek.com" },
  groq: { api: "openai-completions", baseUrl: "https://api.groq.com/openai/v1" },
  mistral: { api: "openai-completions", baseUrl: "https://api.mistral.ai/v1" },
  together: { api: "openai-completions", baseUrl: "https://api.together.ai/v1" },
  fireworks: { api: "openai-completions", baseUrl: "https://api.fireworks.ai/inference/v1" },
  cerebras: { api: "openai-completions", baseUrl: "https://api.cerebras.ai/v1" },
  moonshotai: { api: "openai-completions", baseUrl: "https://api.moonshot.ai/v1" },
  "moonshotai-cn": { api: "openai-completions", baseUrl: "https://api.moonshot.cn/v1" },
  minimax: { api: "anthropic-messages", baseUrl: "https://api.minimax.io/anthropic" },
  "minimax-cn": { api: "anthropic-messages", baseUrl: "https://api.minimaxi.com/anthropic" },
  zai: { api: "openai-completions", baseUrl: "https://api.z.ai/api/coding/paas/v4" },
  "zai-coding-cn": { api: "openai-completions", baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4" },
  baseten: { api: "openai-completions", baseUrl: "https://inference.baseten.co/v1" },
  nvidia: { api: "openai-completions", baseUrl: "https://integrate.api.nvidia.com/v1" },
  huggingface: { api: "openai-completions", baseUrl: "https://router.huggingface.co/v1" },
  "kimi-coding": { api: "openai-completions", baseUrl: "https://api.kimi.com/coding/v1" },
};

const PROVIDER_STREAMS: ReadonlyMap<string, ProviderStreams> = new Map<string, ProviderStreams>([
  ["azure-openai-responses", azureOpenAIResponsesModule as unknown as ProviderStreams],
  ["openai-responses", openAIResponsesModule as unknown as ProviderStreams],
  ["openai-completions", openAICompletionsModule as unknown as ProviderStreams],
  ["anthropic-messages", anthropicMessagesModule as unknown as ProviderStreams],
  ["google-generative-ai", googleGenerativeAIModule as unknown as ProviderStreams],
  ["openai-codex-responses", openAICodexResponsesModule as unknown as ProviderStreams],
]);

function apiForStyle(style: ProviderApiStyle): Api {
  switch (style) {
    case "openai-chat":
      return "openai-completions";
    case "openai-responses":
      return "openai-responses";
    case "openai-codex":
      return "openai-codex-responses";
    case "anthropic":
      return "anthropic-messages";
    case "gemini":
      return "google-generative-ai";
  }
}

/**
 * Whether a run on `rawModel` can show the model an image, from what the run's model list is built from
 * (`buildFallbackModel`): the catalog entry for exactly `provider/modelId`, OpenRouter's fetched table, or the
 * tenant's declared spec for the id (its `input`, text only when left out). Null when none of them knows the model:
 * its inputs are not guessed (a run on it fails with model_context_unknown). The mock provider takes images.
 */
export function modelImageInput(
  rawModel: string | undefined,
  env?: Pick<Env, "DEFAULT_MODEL">,
  declared?: Record<string, Record<string, DeclaredModelSpec> | undefined>,
): boolean | null {
  const ref = parsePiModelRef(rawModel, env);
  if (ref.provider === "mock") return true;
  const cat = lookupCatalogModel(`${ref.provider}/${ref.modelId}`);
  if (cat) return cat.input.includes("image");
  const dyn = ref.provider === "openrouter" ? getDynamicOpenRouterPrice(ref.modelId) : undefined;
  if (dyn) return dyn.inputModalities.includes("image");
  const spec = declared?.[ref.provider]?.[ref.modelId];
  if (spec) return (spec.input ?? declaredModelCatalogBase(ref.provider, ref.modelId)?.input ?? ["text"]).includes("image");
  return null;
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
    const modelId = expanded.slice(slashIdx + 1);
    const provider =
      rawProvider === "google"
        ? "gemini"
        : rawProvider === "openai-responses"
          ? "openai"
          : rawProvider;
    return { provider, modelId };
  }

  const provider = inferModelProvider(expanded) ?? (Object.hasOwn(OPENAI_MODELS, expanded) ? "openai" : undefined);
  if (provider) return { provider, modelId: expanded };
  // A bare id names no provider: never guess one (it used to become openai/<id>).
  throw new ApiError(
    400,
    "model_provider_required",
    `Model '${expanded}' names no provider; use provider/model-id, e.g. openai/${expanded} (see GET /v2/models)`,
  );
}

export interface ResolvedAzureEndpoint {
  endpointKind: "byok" | "luna" | "sol";
  baseUrl: string;
  apiKey: string;
  deploymentName: string;
  api: Api;
  headers?: Record<string, string>;
}

function normalizeAzureOpenAIBaseUrl(rawEndpoint: string): string {
  const trimmed = rawEndpoint.trim().replace(/\/+$/, "");
  const parsed = new URL(trimmed);
  const path = parsed.pathname.replace(/\/+$/, "");
  if (path === "" || path === "/" || path === "/openai") {
    parsed.pathname = "/openai/v1";
    parsed.search = "";
    return parsed.toString().replace(/\/+$/, "");
  }
  return trimmed;
}

/**
 * Resolves the Azure OpenAI endpoint and credentials for a model ID:
 * - Scoped requests and custom Azure deployments use the tenant's credentials.
 * - Platform `gpt-6-luna` routes to `AZURE_OPENAI_LUNA_ENDPOINT`/`API_KEY`.
 * - Platform `gpt-6.1-terra` and `gpt-6.2-sol` route to `AZURE_OPENAI_SOL_ENDPOINT`/`API_KEY`.
 */
export function resolveAzurePlatformConfig(
  env: Pick<
    Env,
    | "AZURE_OPENAI_LUNA_ENDPOINT"
    | "AZURE_OPENAI_LUNA_API_KEY"
    | "AZURE_OPENAI_SOL_ENDPOINT"
    | "AZURE_OPENAI_SOL_API_KEY"
  >,
  modelId: string,
  options?: {
    byok?: ProviderCredentials | null;
    keyScope?: string | null;
  },
): ResolvedAzureEndpoint | null {
  if (!isUnscopedPlatformAzureModel(modelId, options?.keyScope)) {
    const byok = options?.byok;
    if (!hasByokCredentials(byok)) return null;
    const deploymentName =
      byok.modelAliases && Object.hasOwn(byok.modelAliases, modelId)
        ? byok.modelAliases[modelId]!
        : modelId;
    const baseUrl = byok.baseUrl ? normalizeAzureOpenAIBaseUrl(byok.baseUrl) : "";
    const api: Api = byok.apiStyle
      ? apiForStyle(byok.apiStyle)
      : PLATFORM_AZURE_MODELS.has(modelId)
        ? "azure-openai-responses"
        : "openai-completions";
    return {
      endpointKind: "byok",
      baseUrl,
      apiKey: byok.apiKey || "",
      deploymentName,
      api,
      ...(byok.headers && Object.keys(byok.headers).length > 0 ? { headers: byok.headers } : {}),
    };
  }

  // Luna has its own deployment: without AZURE_OPENAI_LUNA_* it is not served (never sent to Sol's endpoint).
  const useLuna = modelId === "gpt-6-luna";

  const endpoint = useLuna ? env.AZURE_OPENAI_LUNA_ENDPOINT : env.AZURE_OPENAI_SOL_ENDPOINT;
  const apiKey = useLuna ? env.AZURE_OPENAI_LUNA_API_KEY : env.AZURE_OPENAI_SOL_API_KEY;
  if (!endpoint || !apiKey) {
    return null;
  }

  return {
    endpointKind: useLuna ? "luna" : "sol",
    baseUrl: normalizeAzureOpenAIBaseUrl(endpoint),
    apiKey,
    deploymentName: modelId,
    api: "azure-openai-responses",
  };
}

/**
 * The pi-ai model for an id outside pi-ai's own provider catalogs: the static catalog entry for exactly
 * `provider/modelId`, else OpenRouter's fetched table (openrouter/* only), else what the tenant declared for it
 * (`models` on its provider record). Undefined when none knows it: its context window, reply limit and inputs are
 * never guessed (callers fail with model_context_unknown).
 */
function buildFallbackModel(
  provider: string,
  modelId: string,
  api: Api,
  baseUrl: string,
  declared?: DeclaredModelSpec,
): Model<Api> | undefined {
  const model = { id: modelId, name: modelId, api, provider, baseUrl };
  const cat = lookupCatalogModel(`${provider}/${modelId}`);
  const dyn = cat || provider !== "openrouter" ? undefined : getDynamicOpenRouterPrice(modelId);
  if (dyn) {
    return {
      ...model,
      reasoning: dyn.reasoning,
      input: dyn.inputModalities,
      cost: {
        input: dyn.input,
        output: dyn.output,
        cacheRead: dyn.cacheRead,
        cacheWrite: dyn.cacheWrite,
        ...(dyn.tiers ? { tiers: dyn.tiers } : {}),
      },
      contextWindow: dyn.contextWindow,
      maxTokens: Math.min(dyn.maxTokens, dyn.contextWindow),
    };
  }
  if (cat) {
    const inputModalities = cat.input.filter((m): m is "text" | "image" => m === "text" || m === "image");
    const thinkingLevelMap = catalogThinkingLevelMap(cat.id);
    return {
      ...model,
      reasoning: cat.reasoning,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      input: inputModalities.length > 0 ? inputModalities : ["text"],
      cost: {
        input: cat.cost.input,
        output: cat.cost.output,
        cacheRead: cat.cost.cacheRead ?? 0,
        cacheWrite: cat.cost.cacheWrite ?? 0,
        ...(cat.cost.tiers
          ? {
              tiers: cat.cost.tiers.map((t) => ({
                inputTokensAbove: t.inputTokensAbove,
                input: t.input,
                output: t.output,
                cacheRead: t.cacheRead ?? 0,
                cacheWrite: t.cacheWrite ?? 0,
              })),
            }
          : {}),
      },
      contextWindow: cat.contextWindow,
      maxTokens: cat.maxTokens,
    };
  }
  if (declared) {
    // A tenant's own model on its own key: not billed by camelRun, so pi-ai's cost stays 0. A declared id ending in an
    // Anthropic catalog id (Bedrock GovCloud's `us-gov.anthropic.claude-opus-5-5`) takes that entry's thinking-level
    // map, so an unset level sends what the catalog model sends (no `thinking: {type: "disabled"}`, which Claude 5.5
    // refuses), and its reasoning and image input where the declaration leaves them out.
    const base = declaredModelCatalogBase(provider, modelId);
    const thinkingLevelMap = base ? catalogThinkingLevelMap(base.id) : undefined;
    const baseInput = base?.input.filter((m): m is "text" | "image" => m === "text" || m === "image");
    return {
      ...model,
      reasoning: declared.reasoning ?? base?.reasoning ?? false,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      input: declared.input ?? (baseInput?.length ? baseInput : ["text"]),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: declared.contextWindow,
      maxTokens: declared.maxTokens,
    };
  }
  return undefined;
}

/** The requested model, or model_context_unknown: an unknown model is never run on guessed limits. */
function requireKnownModel(model: Model<Api> | undefined, provider: string, modelId: string) {
  if (model) return Effect.succeed(model);
  return Effect.fail(new BadRequestError({
    code: "model_context_unknown",
    message: `Model '${provider}/${modelId}' is not in the catalog and has no declared context window; declare it in your ` +
      `provider's \`models\` (contextWindow, maxTokens), or pick one from GET /v2/models`,
  }));
}

type ProviderAuth = { apiKey?: string; headers?: Record<string, string>; baseUrl?: string };

function authResult(name: string, credentials: ProviderAuth, hasHeaders = hasCustomAuthHeaders(credentials.headers)) {
  const { apiKey, headers, baseUrl } = credentials;
  if (!apiKey && !hasHeaders) return undefined;
  return {
    auth: {
      ...(apiKey ? { apiKey } : {}),
      ...(hasHeaders ? { headers } : {}),
      ...(baseUrl ? { baseUrl } : {}),
    },
    source: name,
  };
}

function createStaticAuth(name: string, apiKey?: string, headers?: Record<string, string>, baseUrl?: string) {
  const hasHeaders = hasCustomAuthHeaders(headers);
  return { apiKey: { name, resolve: async () => authResult(name, { apiKey, headers, baseUrl }, hasHeaders) } };
}

function createLazyAuth(name: string, resolve: () => Promise<ProviderAuth | undefined>) {
  return {
    apiKey: {
      name,
      async resolve() {
        const credentials = await resolve();
        return credentials ? authResult(name, credentials) : undefined;
      },
    },
  };
}

function deploymentAlias(byok: ProviderCredentials | null, modelId: string): string | undefined {
  const aliases = byok?.modelAliases;
  return aliases && Object.hasOwn(aliases, modelId) ? aliases[modelId] : undefined;
}

interface ResolvedStreamOverride {
  apiKey?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  deploymentName?: string;
}

export interface BlockedImagesStore {
  isBlocked(imageId: string): boolean;
  block(imageIds: readonly string[], reason: string): void;
}

/** Optional binding and context for model error and image quarantine analytics. */
interface ModelAnalyticsContext {
  analytics?: AnalyticsTarget;
  agentId?: string;
  definitionSlug?: string;
  getRunId?: () => string | undefined;
  getBillingMode?: () => "byok" | "platform" | "";
}

interface RequestImageStorage extends ModelAnalyticsContext {
  /** Called with the reasons when a request leaves images out (the model sees "[image omitted: ...]"). */
  onImagesOmitted?: (reasons: string[]) => void;
  tenantId: string;
  mediaBucket: Env["MEDIA_BUCKET"];
  blockedImages?: BlockedImagesStore;
}

const POISONED_IMAGE_ERROR_RE =
  /\b(?:content_filter|content_management_policy|ResponsibleAIPolicyViolation|jailbreak|prohibited_content|image_parse_error|invalid_image|invalid_image_format|unsupported_image|invalid_prompt|data_inspection_failed)\b|invalid prompt|content (?:management )?policy|safety (?:policy|system|filter|reasons)|usage policy|inappropriate content|policy violation|could not process image|unable to process (?:the )?image|unsupported (?:provider )?image|corrupt(?:ed)? image|malformed image|image (?:is )?(?:invalid|corrupt|too large|exceeds)|invalid (?:stored )?image|filtered due to the prompt|missing image object|image (?:size changed|length mismatch|marker too large|key outside request scope)|conflicting image sizes|unable to read the Codex image request body/i;

export function isPoisonedImageError(errorMessage: string | undefined): boolean {
  return Boolean(errorMessage && POISONED_IMAGE_ERROR_RE.test(errorMessage));
}

const NON_IMAGE_REQUEST_ERROR_RE =
  /\b(?:context_length_exceeded|invalid_api_key|unauthorized|overloaded|invalid_function_parameters|tool_use_id|401|403|429|500|502|503|504)\b|maximum context length|too many tokens|prompt is too long|max_(?:tokens|output_tokens|completion_tokens)|rate[_ ]limit|quota|function\.parameters|invalid (?:tool |function )?schema/i;

/** A generic client rejection is only evidence after a successful image-free retry. */
const OPAQUE_PROVIDER_REJECTION_RE =
  /unknown error \(no error details in response\)|an unknown error occurred|stream ended without a stop reason/i;

export function isRetryableWithoutImagesError(errorMessage: string | undefined): boolean {
  if (isPoisonedImageError(errorMessage)) return true;
  const trimmed = errorMessage?.trim() ?? "";
  // Azure OpenAI Responses frequently emits response.failed with empty error details
  // when an image trips silent policy rejection. Retrying without images is safe
  // because images are only quarantined if the image-free retry succeeds.
  if (!trimmed) return false;
  if (OPAQUE_PROVIDER_REJECTION_RE.test(trimmed)) return true;
  return Boolean(
    !NON_IMAGE_REQUEST_ERROR_RE.test(trimmed) &&
    /\b(?:400|invalid_request_error)\b|bad request/i.test(trimmed),
  );
}

function imageBlockId(block: ImageContent, stored: Omit<ImageReference, "nonce"> | undefined): string {
  if (stored) return stored.key;
  return `inline:${createHash("sha256").update(block.data).digest("hex").slice(0, 32)}`;
}

function prepareRequestImages(
  model: Model<Api>,
  context: TranscriptContext,
  { tenantId, mediaBucket, blockedImages, onImagesOmitted }: RequestImageStorage,
  includedImageIds: string[],
  extraBlocked?: ReadonlySet<string>,
): { context: TranscriptContext; allowed: Set<string> } {
  const allowed = new Set<string>();
  const anthropic = model.api === "anthropic-messages" ||
    /(?:^|[/.])anthropic(?:[/.]|$)/i.test(`${model.provider}/${model.id}`);
  const imageLimit = anthropic ? FILE_LIMITS.requestAnthropicImages : FILE_LIMITS.requestImages;
  let count = 0;
  let bytes = 0;
  let messages: PiAiMessage[] | undefined;
  // The model sees why an image is missing; the run also gets a visible run_warning (onImagesOmitted).
  const omitted: string[] = [];
  const omit = (reason: string): TextContent => {
    omitted.push(reason);
    return { type: "text", text: `[image omitted: ${reason}]` };
  };

  const prepareBlock = (block: ImageContent): ImageContent | TextContent => {
    if (!isString(block.data)) {
      return omit("invalid image data");
    }
    if (parseMarker(block.data)) {
      return omit("reserved request marker");
    }
    let stored: Omit<ImageReference, "nonce"> | undefined;
    try {
      stored = readStoredPiImage(block, tenantId);
    } catch (err) {
      // A malformed stored reference has no trusted R2 key. Give it a stable,
      // local identity so the retry can omit it without reading that key.
      const invalidId = `invalid:${createHash("sha256").update(JSON.stringify(block)).digest("hex").slice(0, 32)}`;
      if (extraBlocked?.has(invalidId) || blockedImages?.isBlocked(invalidId)) {
        return omit("rejected by model policy");
      }
      includedImageIds.push(invalidId);
      throw err;
    }
    // PDFs share Pi's image block but have a separate file budget.
    if (block.mimeType === "application/pdf") return block;
    const imgId = imageBlockId(block, stored);
    if (extraBlocked?.has(imgId) || blockedImages?.isBlocked(imgId)) {
      return omit("rejected by model policy");
    }
    if (!mediaBucket) {
      if (stored) throw new Error("MEDIA_BUCKET is required to read stored images");
      includedImageIds.push(imgId);
      return block;
    }
    const size = stored ? 4 * Math.ceil(stored.size / 3) : block.data.length;
    if (count >= imageLimit || bytes + size > FILE_LIMITS.requestImageBase64Bytes) {
      return omit("request image budget exceeded");
    }
    count++;
    bytes += size;
    includedImageIds.push(imgId);
    if (!stored) return block;

    const reference: ImageReference = { ...stored, nonce: crypto.randomUUID() };
    allowed.add(JSON.stringify(reference));
    return { type: "image", mimeType: "image/png", data: makeMarker(reference) };
  };

  // Favor recent images without changing the durable transcript.
  for (let index = context.messages.length - 1; index >= 0; index--) {
    const message = context.messages[index]!;
    if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) continue;
    let content: (ImageContent | TextContent)[] | undefined;
    for (let part = message.content.length - 1; part >= 0; part--) {
      const block = message.content[part]!;
      if (block.type !== "image") continue;
      const prepared = prepareBlock(block);
      if (prepared !== block) {
        content ??= message.content.slice();
        content[part] = prepared;
      }
    }
    if (content) {
      messages ??= context.messages.slice();
      messages[index] = { ...message, content };
    }
  }
  if (omitted.length > 0) {
    try {
      onImagesOmitted?.(omitted);
    } catch {}
  }
  return { context: messages ? { ...context, messages } : context, allowed };
}

function imageRequestFetch(transport: typeof fetch, codex: boolean): typeof fetch {
  return async (input, init) => {
    if (typeof init?.body === "string") return transport(input, init);
    const request = input instanceof Request ? input : undefined;
    if (init?.body == null && !request?.body) return transport(input, init);

    const headers = new Headers(init?.headers ?? request?.headers);
    if (!codex || headers.get("content-encoding") !== "zstd" || !(init?.body instanceof Uint8Array)) {
      throw new Error("Unsupported provider image request body");
    }

    // Pi can zstd-compress SSE bodies in Node-compatible runtimes. Decode the
    // placeholder JSON before expanding it into a known-length upload.
    init.signal?.throwIfAborted();
    const zlib = typeof process === "undefined" ? undefined : process.getBuiltinModule?.("node:zlib");
    if (!zlib?.zstdDecompressSync) {
      throw new Error("Unable to read the Codex image request body");
    }
    const body = zlib.zstdDecompressSync(init.body).toString("utf8");
    headers.delete("content-encoding");
    headers.delete("content-length");
    return transport(input, { ...init, body, headers });
  };
}

/** pi-ai's message for an OpenAI/Azure Responses `response.failed` event that carried no error and no reason. */
const NO_ERROR_DETAILS = "Unknown error (no error details in response)";

/**
 * What a `response.failed` event says besides its (missing) error: the response id (which the provider can trace),
 * its status, how much output it had, and which other fields it set (names only, never values). Azure sent 16 of
 * these to one tenant in the 48 hours to 2026-12-01 and the run said only "Unknown error".
 */
export function describeFailedResponse(event: unknown): string | undefined {
  if (!isObjectOrArray(event) || !("type" in event) || event.type !== "response.failed") return undefined;
  const response = responseFields(event);
  if (!response) return undefined;
  const { id, status, output, usage } = response;
  const parts: string[] = [];
  if (isString(id) && /^[A-Za-z0-9_-]{1,100}$/.test(id)) parts.push(`response ${id}`);
  if (isString(status) && /^[a-z_]{1,40}$/.test(status)) parts.push(`status ${status}`);
  parts.push(`${Array.isArray(output) ? output.length : 0} output items`);
  const outputTokens = (usage as { output_tokens?: unknown } | null)?.output_tokens;
  if (isNumber(outputTokens)) parts.push(`${outputTokens} output tokens`);
  return parts.join(", ");
}

function responseFields(event: unknown): Record<string, unknown> | undefined {
  const response = (event as { response?: unknown } | null)?.response;
  return isObjectOrArray(response) ? response as Record<string, unknown> : undefined;
}

/** The top-level fields a failed response set, by name, for the log line (values may hold user content). */
function failedResponseFieldNames(event: unknown): string[] {
  return Object.entries(responseFields(event) ?? {})
    .filter(([, v]) => v != null && !(Array.isArray(v) && v.length === 0))
    .map(([k]) => k)
    .filter((k) => /^[A-Za-z0-9_]{1,64}$/.test(k))
    .slice(0, 40);
}

/** Resolves after `ms`, or as soon as `signal` aborts (the next attempt then sees the abort). */
function abortableDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return Effect.runPromise(Effect.sleep(ms), { signal }).catch(() => undefined);
}

export function wrapStreamsWithOverrides(
  streams: ProviderStreams,
  resolvePerModel: (
    model: Model<Api>,
  ) => ResolvedStreamOverride | Promise<ResolvedStreamOverride>,
  imageStorage: RequestImageStorage,
): ProviderStreams {
  const adapt = async (
    model: Model<Api>,
    context: TranscriptContext,
    options: ApiStreamOptions<Api> | SimpleStreamOptions | undefined,
    includedImageIds: string[],
    extraBlocked?: ReadonlySet<string>,
  ) => {
    options?.signal?.throwIfAborted();
    // Last line of defence for every caller (agent turns, compaction, decisions, stateless runs, any fallback a
    // caller listed): a request to a model its provider retired is never made, and nothing is sent in its place.
    const retirement = modelRetirement(`${model.provider}/${model.id}`);
    if (retirement) throw modelRetiredError(retirement);
    const resolved = await resolvePerModel(model);
    options?.signal?.throwIfAborted();
    const nextModel: Model<Api> = resolved.baseUrl
      ? { ...model, baseUrl: resolved.baseUrl }
      : model;
    const mergedHeaders =
      resolved.headers || options?.headers
        ? { ...(resolved.headers ?? {}), ...(options?.headers ?? {}) }
        : undefined;
    const existingOnPayload = options?.onPayload;
    const deploymentName = resolved.deploymentName;
    const onPayload =
      deploymentName && deploymentName !== model.id
        ? async (payload: unknown, payloadModel: Model<Api>) => {
            const mutated =
              isObjectOrArray(payload)
                ? { ...payload, model: deploymentName }
                : payload;
            return (await existingOnPayload?.(mutated, payloadModel)) ?? mutated;
          }
        : existingOnPayload;

    const hasExplicitAuthHeader = Boolean(
      mergedHeaders &&
        Object.keys(mergedHeaders).some((k) => k.toLowerCase() === "authorization"),
    );
    const stripDummyAuth = !resolved.apiKey && Boolean(mergedHeaders) && !hasExplicitAuthHeader;
    const baseFetch: typeof fetch = options?.fetch ?? ((input, init) => globalThis.fetch(input, init));
    let customFetch: typeof fetch | undefined = stripDummyAuth
      ? (input, init) => {
          const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
          headers.delete("authorization");
          if (headers.get("x-api-key") === HEADER_AUTH_PLACEHOLDER) headers.delete("x-api-key");
          if (headers.get("x-goog-api-key") === HEADER_AUTH_PLACEHOLDER) headers.delete("x-goog-api-key");
          return baseFetch(input, { ...init, headers });
        }
      : options?.fetch;
    const prepared = prepareRequestImages(nextModel, context, imageStorage, includedImageIds, extraBlocked);
    const useCodexSse = prepared.allowed.size > 0 && nextModel.api === "openai-codex-responses";
    if (imageStorage.mediaBucket && prepared.allowed.size > 0) {
      const transport = streamingFetch(customFetch ?? baseFetch, imageStorage.mediaBucket, {
        allowReference: (reference) => prepared.allowed.has(JSON.stringify(reference)),
      });
      // Codex's WebSocket transport bypasses custom fetch.
      customFetch = imageRequestFetch(transport, useCodexSse);
    }

    return {
      model: nextModel,
      context: prepared.context,
      options: {
        ...(options ?? {}),
        ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
        ...(mergedHeaders ? { headers: mergedHeaders } : {}),
        ...(customFetch ? { fetch: customFetch } : {}),
        ...(useCodexSse ? { transport: "sse" } : {}),
        ...(resolved.baseUrl && nextModel.api === "azure-openai-responses"
          ? { azureBaseUrl: resolved.baseUrl }
          : {}),
        ...(onPayload ? { onPayload } : {}),
      } as ApiStreamOptions<Api>,
    };
  };

  const runWithPoisonedImageRetry = (
    mode: "stream" | "streamSimple",
    model: Model<Api>,
    context: TranscriptContext,
    options?: ApiStreamOptions<Api> | SimpleStreamOptions,
  ) => {
    const out = createAssistantMessageEventStream();
    void (async () => {
      // Keep IDs even if request preparation or the provider throws before returning a stream.
      const included: string[] = [];
      let attemptIncluded = included;
      const held: AssistantMessageEvent[] = [];
      let emittedOutput = false;
      let retryReason: string | undefined;
      const flushHeld = () => {
        for (const ev of held) out.push(ev);
        held.length = 0;
      };
      const errorEvent = (err: unknown): Extract<AssistantMessageEvent, { type: "error" }> => {
        const aborted = Boolean(options?.signal?.aborted);
        return {
          type: "error",
          reason: aborted ? "aborted" : "error",
          error: {
            role: "assistant",
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: aborted ? "aborted" : "error",
            errorMessage: err instanceof Error ? err.message : String(err),
            timestamp: Date.now(),
          },
        };
      };
      const modelName = `${model.provider}/${model.id}`;
      const warn = (event: string, detail: Record<string, unknown>) => {
        console.warn(JSON.stringify({ event, tenantId: imageStorage.tenantId, model: modelName, ...detail }));
      };
      const logError = (errMsg: string, willRetry: boolean) => {
        warn("model_stream_error", { includedImages: included.length, willRetry, error: scrubProviderError(errMsg) });
        recordModelAnalytics("model_stream_error", errMsg);
      };
      const recordModelAnalytics = (
        event: "model_stream_error" | "poisoned_image_quarantined" | "model_reasoning_retry",
        errorSummary: string,
      ) => {
        if (!imageStorage.analytics) return;
        // Optional context getters must never turn an analytics failure into a run failure.
        try {
          recordCamelRunAnalytics(imageStorage.analytics, {
            event,
            tenantId: imageStorage.tenantId,
            agentId: imageStorage.agentId ?? "",
            runId: imageStorage.getRunId?.(),
            status: event === "poisoned_image_quarantined" ? "quarantined" : "error",
            model: modelName,
            errorCode: "model_error",
            errorSummary,
            definitionSlug: imageStorage.definitionSlug,
            billingMode: imageStorage.getBillingMode?.(),
            imageCount: event === "poisoned_image_quarantined" ? included.length : attemptIncluded.length,
          });
        } catch {}
      };

      // One retry at "low" when the provider refuses reasoning off (see isReasoningRequiredError). It happens only
      // before any output streamed, and the refused request carried no usage, so the call is billed once.
      let reasoningRetried = false;
      let reasoningRetryError: string | undefined;
      let originRetries = 0;
      // MONEY: usage a refused attempt reported (an image the provider's filter rejected after reading the request)
      // rides on the response that ends the call, so the billing hook meters both attempts, once (#1441).
      let carried: Usage | undefined;
      const withCarried = (...messages: Array<AssistantMessage | undefined>) => {
        if (!carried) return;
        for (const msg of new Set(messages)) if (msg) msg.usage = addUsage(msg.usage, carried);
        carried = undefined;
      };
      const endFailure = (failure: Extract<AssistantMessageEvent, { type: "error" }>) => {
        withCarried(failure.error);
        flushHeld();
        out.push(failure);
        out.end(failure.error);
      };
      let attemptModel = model;
      let attemptOptions = options;
      try {
        for (let attempt = 0; attempt < 2; ) {
          attemptIncluded = attempt === 0 ? included : [];
          let failure: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
          let done: Extract<AssistantMessageEvent, { type: "done" }> | undefined;
          let finalMsg: AssistantMessage | undefined;
          let failedResponseEvent: unknown;
          const callerStreamEvent = attemptOptions?.onProviderStreamEvent;
          const observedOptions = {
            ...(attemptOptions ?? {}),
            onProviderStreamEvent: async (data: unknown, eventModel: Model<Api>) => {
              if ((data as { type?: unknown } | null)?.type === "response.failed") failedResponseEvent = data;
              await callerStreamEvent?.(data, eventModel);
            },
          } as typeof attemptOptions;
          try {
            const adapted = await adapt(
              attemptModel, context, observedOptions, attemptIncluded,
              attempt === 0 ? undefined : new Set(included),
            );
            const inner = mode === "stream"
              ? streams.stream(adapted.model, adapted.context, adapted.options as ApiStreamOptions<Api>)
              : streams.streamSimple(adapted.model, adapted.context, adapted.options as SimpleStreamOptions);
            for await (const ev of inner) {
              if (ev.type === "error") {
                failure = ev;
                break;
              }
              if (ev.type === "done") {
                done = ev;
                finalMsg = ev.message;
                break;
              }
              if (
                ev.type === "text_delta" || ev.type === "thinking_delta" ||
                ev.type === "toolcall_start" || ev.type === "toolcall_delta" || ev.type === "toolcall_end"
              ) {
                emittedOutput = true;
                flushHeld();
              }
              // Hold the preamble (start) until output arrives, so a retried request emits it once.
              if (!emittedOutput) {
                held.push(ev);
              } else {
                out.push(ev);
              }
            }
            if (!failure) {
              finalMsg ??= await inner.result();
              if (finalMsg.stopReason === "error" || finalMsg.stopReason === "aborted") {
                failure = { type: "error", reason: finalMsg.stopReason, error: finalMsg };
              }
            }
          } catch (err) {
            failure = errorEvent(err);
          }

          if (failure && failedResponseEvent !== undefined && failure.error.errorMessage?.includes(NO_ERROR_DETAILS)) {
            const detail = describeFailedResponse(failedResponseEvent);
            if (detail) failure.error.errorMessage = `${failure.error.errorMessage} (${detail})`;
            warn("model_response_failed_without_error", { fields: failedResponseFieldNames(failedResponseEvent) });
          }
          if (failure) {
            const errMsg = failure.error.errorMessage ?? "";
            const aborted = options?.signal?.aborted || failure.reason === "aborted" ||
              failure.error.stopReason === "aborted";
            const requested = (attemptOptions as SimpleStreamOptions | undefined)?.reasoning;
            if (
              // Only a level that was never set: a reasoning model with no level already runs at "low"
              // (agentThinkingLevel), so no `reasoning` on a reasoning model means an explicit "off", which is
              // never overridden (the run fails with reasoning_required).
              mode === "streamSimple" && !reasoningRetried && !emittedOutput && !aborted &&
              requested === undefined && !attemptModel.reasoning && isReasoningRequiredError(errMsg)
            ) {
              reasoningRetried = true;
              reasoningRetryError = errMsg;
              attemptModel = { ...attemptModel, reasoning: true };
              attemptOptions = { ...(attemptOptions ?? {}), reasoning: "low" } as SimpleStreamOptions;
              held.length = 0;
              warn("model_reasoning_retry", { error: scrubProviderError(errMsg) });
              recordModelAnalytics("model_reasoning_retry", errMsg);
              continue;
            }
            if (
              !emittedOutput && !aborted && originRetries < ORIGIN_UNREACHABLE_RETRIES &&
              isOriginUnreachableError(errMsg)
            ) {
              // Same model, same provider, same request: it never reached the model, so this is billed once.
              const delayMs = ORIGIN_UNREACHABLE_BASE_DELAY_MS * 2 ** originRetries;
              originRetries++;
              logError(errMsg, true);
              held.length = 0;
              attemptIncluded.length = 0;
              await abortableDelay(delayMs, options?.signal);
              continue;
            }
            const willRetry = attempt === 0 && Boolean(imageStorage.blockedImages) &&
              included.length > 0 && !emittedOutput && !aborted && isRetryableWithoutImagesError(errMsg);
            if (!aborted) logError(errMsg, willRetry);
            if (willRetry) {
              retryReason = errMsg;
              held.length = 0;
              if (hasReportedUsage(failure.error)) carried = addUsage(carried, failure.error.usage);
              attempt++;
              continue;
            }
            if (attempt === 1 && !aborted) {
              warn("poisoned_image_retry_also_failed", { includedImages: included.length, error: scrubProviderError(errMsg) });
            }
            return endFailure(failure);
          }

          // Partial output is not proof: a retry that subsequently fails must not quarantine images.
          if (retryReason !== undefined && (done || emittedOutput) && !options?.signal?.aborted) {
            imageStorage.blockedImages!.block(included, retryReason);
            warn("poisoned_images_quarantined", { count: included.length, error: scrubProviderError(retryReason, 240) });
            recordModelAnalytics("poisoned_image_quarantined", retryReason);
          }
          if (reasoningRetried && reasoningRetryError !== undefined) {
            // Same model, same provider, reasoning raised from off to low: recorded on the response so usage
            // (RunUsage.reasoningRetries) shows it.
            for (const msg of new Set([done?.message, finalMsg])) {
              if (!msg) continue;
              msg.diagnostics = [
                ...(msg.diagnostics ?? []),
                {
                  type: REASONING_RETRY_DIAGNOSTIC,
                  timestamp: Date.now(),
                  error: { message: reasoningRetryError.slice(0, 500) },
                  details: { from: "off", to: "low" },
                },
              ];
            }
          }
          withCarried(done?.message, finalMsg);
          flushHeld();
          if (done) out.push(done);
          out.end(finalMsg);
          return;
        }
      } catch (err) {
        const failure = errorEvent(err);
        if (!options?.signal?.aborted) logError(failure.error.errorMessage ?? "", false);
        endFailure(failure);
      }
    })();
    return out;
  };

  return {
    stream: (model, context, options) => runWithPoisonedImageRetry("stream", model, context, options),
    streamSimple: (model, context, options) => runWithPoisonedImageRetry("streamSimple", model, context, options),
  };
}

// ---- Deterministic `mock/*` Provider ----

interface ParsedMockDirective {
  parallel: boolean;
  name: string;
  args: JsonObject;
}

function safeParseArgs(jsonStr: string): JsonObject {
  if (!jsonStr || !jsonStr.trim()) return {};
  try {
    const parsed = JSON.parse(jsonStr);
    return isObject(parsed) ? parsed as JsonObject : { value: parsed };
  } catch {
    return { _raw: jsonStr };
  }
}

function extractMockDirectives(text: string): ParsedMockDirective[] {
  const out: ParsedMockDirective[] = [];
  const regex =
    /\[(PARALLEL_CALL|CALL):([A-Za-z0-9_.:-]+)(?:\(([\s\S]*?)\)|\s+(\{[\s\S]*?\}))?\]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const parallel = match[1] === "PARALLEL_CALL";
    const name = match[2]!;
    const rawArgs = (match[3] ?? match[4])?.trim() || "{}";
    out.push({
      parallel,
      name,
      args: safeParseArgs(rawArgs),
    });
  }
  return out;
}

function stripMockDirectives(text: string): string {
  return text
    .replace(/\[(PARALLEL_CALL|CALL):([A-Za-z0-9_.:-]+)(?:\([\s\S]*?\)|\s+\{[\s\S]*?\})?\]/g, "")
    .replace(/\[COST:[^\]]+\]/g, "")
    .replace(/\[DELAY:\d+\]/g, "")
    .replace(/\[THINK(?::\d+)?\]/g, "")
    .trim();
}

const isText = Schema.is(Schema.String);

function extractTextBlocks(content: readonly { type: string }[]): string {
  return content
    .filter((block): block is TextContent => block.type === "text" && isText((block as TextContent).text))
    .map((block) => block.text)
    .join("\n");
}

function extractText(content: string | readonly { type: string }[]): string {
  return isString(content) ? content : extractTextBlocks(content);
}

function synthesizeFromJsonSchema(schema: Record<string, unknown>, seedText: string): unknown {
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  if ("const" in schema) return schema.const;
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "object" || schema.properties) {
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const result: Record<string, unknown> = {};
    for (const [k, propSchema] of Object.entries(props)) {
      result[k] = synthesizeFromJsonSchema(propSchema, seedText);
    }
    return result;
  }
  if (type === "array") {
    const itemSchema = (schema.items ?? { type: "string" }) as Record<string, unknown>;
    return [synthesizeFromJsonSchema(itemSchema, seedText)];
  }
  if (type === "number" || type === "integer") {
    return isNumber(schema.minimum) ? schema.minimum : 1;
  }
  if (type === "boolean") return true;
  if (type === "null") return null;
  return seedText.slice(0, 120) || "ok";
}

function buildMockAssistantMessage(
  model: Model<Api>,
  context: TranscriptContext | PiAiContext,
  options?: { outputSchema?: Record<string, unknown> | null; mockCostPerCallUsd?: number },
): AssistantMessage {
  const messages = context.messages;
  let turnStartIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "user") {
      turnStartIdx = i;
      break;
    }
  }

  type User = Extract<(typeof messages)[number], { role: "user" }>;
  const latestUserText = turnStartIdx >= 0 ? extractText((messages[turnStartIdx] as User).content) : "";
  let directiveSourceIdx = turnStartIdx;
  if (!/\[(PARALLEL_CALL|CALL):/.test(latestUserText)) {
    for (let i = turnStartIdx - 1; i >= 0; i--) {
      const message = messages[i]!;
      if (message.role === "assistant" && !message.content.some((block) => block.type === "toolCall")) break;
      if (message.role === "user") {
        const next = messages[i + 1];
        if (next?.role !== "assistant" || !next.content.some((block) => block.type === "toolCall")) break;
        if (/\[(PARALLEL_CALL|CALL):/.test(extractText(message.content))) {
          directiveSourceIdx = i;
          break;
        }
      }
    }
  }
  const directiveText = directiveSourceIdx === turnStartIdx
    ? latestUserText
    : extractText((messages[directiveSourceIdx] as User).content);

  let assistantToolStepsAfterDirective = 0;
  const recentToolResults: string[] = [];
  if (directiveSourceIdx >= 0) {
    for (let i = directiveSourceIdx + 1; i < messages.length; i++) {
      const m = messages[i]!;
      if (m.role === "assistant" && m.content.some((c) => c.type === "toolCall")) {
        assistantToolStepsAfterDirective++;
      } else if (m.role === "toolResult") {
        const text = extractTextBlocks(m.content);
        if (text) {
          recentToolResults.push(`${m.toolName}=${text}`);
        }
      }
    }
  }

  const inputTokens = Math.max(
    1,
    messages.reduce((acc, m) => {
      if (m.role === "user") return acc + estimateTokens(extractText(m.content));
      if (m.role === "toolResult") return acc + estimateTokens(extractTextBlocks(m.content));
      if (m.role === "assistant") {
        return (
          acc +
          estimateTokens(
            m.content
              .map((c) => (c.type === "text" ? c.text : c.type === "toolCall" ? c.name : ""))
              .join(" "),
          )
        );
      }
      return acc + 10;
    }, 0),
  );

  // Allow optional `[COST:0.25]` directive in test prompts for deterministic billing/spend-limit tests
  const costMatch = latestUserText.match(/\[COST:([0-9]+(?:\.[0-9]+)?)\]/);
  const explicitCost = costMatch
    ? Number(costMatch[1])
    : (options?.mockCostPerCallUsd ?? 0);

  const reply = (
    content: AssistantMessage["content"],
    output: number,
    stopReason: AssistantMessage["stopReason"] = "stop",
  ): AssistantMessage => ({
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: inputTokens,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: inputTokens + output,
      cost: { input: explicitCost, output: 0, cacheRead: 0, cacheWrite: 0, total: explicitCost },
    },
    stopReason,
    timestamp: Date.now(),
  });

  const isSummarizationRequest = messages.some(
    (m) =>
      m.role === "system" &&
      isString(m.content) &&
      m.content.includes("context summarization assistant"),
  );
  if (isSummarizationRequest) {
    const summaryText = `Summary of prior conversation (${Math.max(1, latestUserText.length)} chars summarized).`;
    return reply([{ type: "text", text: summaryText }], 12);
  }

  const directives = extractMockDirectives(directiveText);
  const availableToolNames = new Set<string>();
  if ("tools" in context && Array.isArray(context.tools)) {
    for (const t of context.tools) {
      if (t?.name) availableToolNames.add(t.name);
    }
  }
  for (const m of messages) {
    if (m.role === "system") {
      for (const added of m.toolsAdded ?? []) {
        if (added?.name) availableToolNames.add(added.name);
      }
      for (const removed of m.toolsRemoved ?? []) {
        if (isString(removed)) availableToolNames.delete(removed);
        else if (isObjectOrArray(removed) && "name" in removed && isString(removed.name)) availableToolNames.delete(removed.name);
      }
    }
  }

  const toolAvailable = (directive: ParsedMockDirective) => availableToolNames.size === 0 || availableToolNames.has(directive.name);
  const toolCall = (directive: ParsedMockDirective): ToolCall => ({
    type: "toolCall",
    id: randomId("mcall", 6),
    name: directive.name,
    arguments: directive.args,
  });
  if (assistantToolStepsAfterDirective === 0) {
    const calls = directives.filter((directive) => directive.parallel && toolAvailable(directive)).map(toolCall);
    if (calls.length > 0) return reply(calls, 12 * calls.length, "toolUse");
  }
  const nextDirective = directives.filter((directive) => !directive.parallel)[assistantToolStepsAfterDirective];
  if (nextDirective && toolAvailable(nextDirective)) return reply([toolCall(nextDirective)], 12, "toolUse");

  const jsonMatch = latestUserText.match(/\[JSON:(\{[\s\S]*\}|\[[\s\S]*\])\]/);
  if (jsonMatch?.[1] || options?.outputSchema) {
    let jsonText: string;
    if (jsonMatch?.[1]) {
      jsonText = jsonMatch[1];
    } else {
      const seed =
        recentToolResults.length > 0
          ? `${latestUserText} (${recentToolResults.join("; ")})`.trim()
          : stripMockDirectives(latestUserText) || "ok";
      jsonText = JSON.stringify(synthesizeFromJsonSchema(options!.outputSchema!, seed));
    }
    return reply([{ type: "text", text: jsonText }], estimateTokens(jsonText));
  }

  const cleanPrompt = stripMockDirectives(latestUserText);
  const text = model.id === "echo"
    ? cleanPrompt || latestUserText || "echo"
    : `[mock/${model.id}] ${cleanPrompt || "acknowledged"}`;
  const result = recentToolResults.length ? `${text} — Tools: ${recentToolResults.join(" | ")}` : text;
  const content: AssistantMessage["content"] = [];
  // `[THINK]` or `[THINK:<ms>]` adds a thinking block before the answer.
  if (/\[THINK(?::\d+)?\]/.test(latestUserText)) content.push({ type: "thinking", thinking: "Mock reasoning." });
  content.push({ type: "text", text: result });
  return reply(content, estimateTokens(result));
}

/** Test directives on the user message the mock call answers. Tool results never delay a call. */
function mockWaitMs(context: TranscriptContext | PiAiContext, pattern: RegExp, maxMs: number): number {
  const last = context.messages[context.messages.length - 1];
  if (last?.role !== "user") return 0;
  const match = pattern.exec(extractText(last.content));
  return match ? Math.min(Number(match[1]), maxMs) : 0;
}

function streamMockAssistantMessage(
  message: AssistantMessage,
  signal?: AbortSignal,
  delayMs = 0,
  thinkMs = 0,
) {
  const stream = createAssistantMessageEventStream();
  const begin = (fn: () => void | Promise<void>) => (delayMs > 0 ? setTimeout(fn, delayMs) : queueMicrotask(() => void fn()));
  begin(async () => {
    const partial: AssistantMessage = {
      ...message,
      content: [],
      stopReason: "stop",
    };

    if (signal?.aborted) {
      const aborted: AssistantMessage = {
        ...partial,
        stopReason: "aborted",
        errorMessage: "Request was aborted",
      };
      stream.push({ type: "error", reason: "aborted", error: aborted });
      stream.end(aborted);
      return;
    }

    stream.push({ type: "start", partial: { ...partial } });

    for (let i = 0; i < message.content.length; i++) {
      const block = message.content[i]!;
      if (block.type === "text") {
        const textBlock: TextContent = { type: "text", text: "" };
        partial.content = [...partial.content, textBlock];
        stream.push({ type: "text_start", contentIndex: i, partial: { ...partial } });
        const chunkSize = Math.max(8, Math.ceil(block.text.length / 3));
        for (let off = 0; off < block.text.length; off += chunkSize) {
          const delta = block.text.slice(off, off + chunkSize);
          textBlock.text += delta;
          stream.push({ type: "text_delta", contentIndex: i, delta, partial: { ...partial } });
        }
        stream.push({ type: "text_end", contentIndex: i, content: block.text, partial: { ...partial } });
      } else if (block.type === "thinking") {
        const thinkingBlock = { type: "thinking" as const, thinking: "" };
        partial.content = [...partial.content, thinkingBlock];
        stream.push({ type: "thinking_start", contentIndex: i, partial: { ...partial } });
        thinkingBlock.thinking = block.thinking;
        stream.push({ type: "thinking_delta", contentIndex: i, delta: block.thinking, partial: { ...partial } });
        stream.push({ type: "thinking_end", contentIndex: i, content: block.thinking, partial: { ...partial } });
        if (thinkMs > 0) await new Promise((r) => setTimeout(r, thinkMs));
      } else if (block.type === "toolCall") {
        const callBlock: ToolCall = {
          type: "toolCall",
          id: block.id,
          name: block.name,
          arguments: {},
        };
        partial.content = [...partial.content, callBlock];
        stream.push({ type: "toolcall_start", contentIndex: i, partial: { ...partial } });
        const json = JSON.stringify(block.arguments);
        callBlock.arguments = block.arguments;
        stream.push({ type: "toolcall_delta", contentIndex: i, delta: json, partial: { ...partial } });
        stream.push({ type: "toolcall_end", contentIndex: i, toolCall: block, partial: { ...partial } });
      }
    }

    const doneReason =
      message.stopReason === "toolUse" || message.stopReason === "length"
        ? message.stopReason
        : "stop";
    stream.push({ type: "done", reason: doneReason, message });
    stream.end(message);
  });
  return stream;
}

function createMockProvider(options?: {
  extraModelIds?: string[];
  getOutputSchema?: () => Record<string, unknown> | null | undefined;
  mockCostPerCallUsd?: number;
}) {
  const modelIds = new Set(["default", "echo", "fast", "strong", ...(options?.extraModelIds ?? [])]);
  const models: Model<Api>[] = [...modelIds].map((id) => ({
    id,
    name: `Mock (${id})`,
    api: "openai-responses",
    provider: "mock",
    baseUrl: "mock://local",
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
  }));

  const stream = (model: Model<Api>, context: TranscriptContext | PiAiContext, streamOpts?: { signal?: AbortSignal }) => {
    const message = buildMockAssistantMessage(model, context, {
      outputSchema: options?.getOutputSchema?.(),
      mockCostPerCallUsd: options?.mockCostPerCallUsd,
    });
    const delayMs = mockWaitMs(context, /\[DELAY:(\d+)\]/, 10_000);
    const thinkMs = mockWaitMs(context, /\[THINK:(\d+)\]/, 5_000);
    return streamMockAssistantMessage(message, streamOpts?.signal, delayMs, thinkMs);
  };

  return createProvider({
    id: "mock",
    name: "Mock",
    baseUrl: "mock://local",
    auth: createStaticAuth("Mock", "mock"),
    models,
    api: { stream, streamSimple: stream },
  });
}

// ---- `buildPiModels` Registry Factory ----

export type ProviderCredentialLookup = (
  provider: string,
  keyScope: string | null,
) => Promise<ProviderCredentials | null>;

export const PI_COMPACT_RESERVE_TOKENS = 16_384;

/** Share of a model's window kept free before a turn: compaction starts at 85% of the window. */
export const PI_COMPACT_RESERVE_FRACTION = 0.15;

/** pi-durable `reserveTokens` for a model's window: 15% of it, at least pi's 16,384 default. */
export function compactReserveTokens(contextWindow: number): number {
  return Math.max(PI_COMPACT_RESERVE_TOKENS, Math.floor(contextWindow * PI_COMPACT_RESERVE_FRACTION));
}

export interface BuildPiModelsOptions extends ModelAnalyticsContext {
  /** A request left images out: agent runs record a visible run_warning. */
  onImagesOmitted?: (reasons: string[]) => void;
  env: Env;
  tenantId: string;
  keyScope?: string | null;
  /** Optional model string being requested so dynamic/custom BYOK models are guaranteed registered. */
  rawModel?: string;
  /** Pre-fetched BYOK provider secrets keyed by provider name (avoids redundant TenantDO RPC). */
  prefetchedCredentials?: Record<string, ProviderCredentials | null>;
  /** Override secret lookup (defaults to `getTenantStub(env, tenantId).getProviderSecret`). */
  credentialLookup?: ProviderCredentialLookup;
  /** Optional getter for active run's structured `outputSchema` (used by `mock/*` provider). */
  getOutputSchema?: () => Record<string, unknown> | null | undefined;
  /** Optional synthetic cost per mock model call (for spend-limit testing). */
  mockCostPerCallUsd?: number;
  /** Persistent per-agent quarantine store for images rejected by provider content/format policies. */
  blockedImages?: BlockedImagesStore;
}

type PiModels = MutableModels & {
  usesTenantKey(provider: string, modelId: string): Promise<boolean>;
};

export function buildPiModels(options: BuildPiModelsOptions): Promise<PiModels> {
  return runLegacy(buildPiModelsEffect(options));
}

export const buildPiModelsEffect = Effect.fn("Models.buildPiModels")(function*(
  options: BuildPiModelsOptions,
): Effect.fn.Return<PiModels, DomainError> {
  const { env, tenantId } = options;
  const imageStorage: RequestImageStorage = {
    tenantId,
    mediaBucket: env.MEDIA_BUCKET,
    analytics: options.analytics ?? env,
    agentId: options.agentId,
    definitionSlug: options.definitionSlug,
    getRunId: options.getRunId,
    getBillingMode: options.getBillingMode,
    ...(options.blockedImages ? { blockedImages: options.blockedImages } : {}),
    ...(options.onImagesOmitted ? { onImagesOmitted: options.onImagesOmitted } : {}),
  };
  const normScope = options.keyScope?.trim() || null;
  const prefetched = options.prefetchedCredentials ?? {};
  const requestedRef = options.rawModel
    ? yield* Effect.try({ try: () => parsePiModelRef(options.rawModel, env), catch: domainFailure })
    : null;
  // A model its provider retired never gets a request (see also the per-request check in wrapStreamsWithOverrides).
  const requestedRetirement = requestedRef ? modelRetirement(`${requestedRef.provider}/${requestedRef.modelId}`) : undefined;
  if (requestedRetirement) return yield* fromApiError(modelRetiredError(requestedRetirement));

  const lookupSecret: ProviderCredentialLookup = async (provider, scope) => {
    if (Object.prototype.hasOwnProperty.call(prefetched, provider)) {
      return prefetched[provider] ?? null;
    }
    if (options.credentialLookup) {
      return options.credentialLookup(provider, scope);
    }
    try {
      return await tenantStub(env, tenantId).getProviderSecret(provider, scope);
    } catch (error) {
      // Treating a failed lookup as "no tenant key" would silently switch a BYOK tenant onto platform keys.
      console.error({ message: "provider key lookup failed", provider, error: error instanceof Error ? error.message : String(error) });
      throw new ApiError(503, "provider_key_lookup_failed", `Could not read the ${provider} key for this account; try again`);
    }
  };

  // Lazy memoized secret lookup: only resolves the active provider eagerly (0 RPCs for mock
  // or when prefetchedCredentials already has the active provider; other core providers resolve
  // on demand inside auth.resolve / lazyStream).
  const secretCache = new Map<string, Promise<ProviderCredentials | null>>();
  const getSecret = (provider: string): Promise<ProviderCredentials | null> => {
    const cached = secretCache.get(provider);
    if (cached) return cached;
    // Core models parse to these canonical providers. Custom registrations keep their exact key id.
    const fallback = provider === "gemini" || provider === "openai" ? credentialProviders(provider)[1] : undefined;
    const primary = lookupSecret(provider, normScope);
    const promise = fallback ? primary.then((secret) => secret ?? lookupSecret(fallback, normScope)) : primary;
    secretCache.set(provider, promise);
    return promise;
  };

  const eagerSecret = (provider: string): Promise<ProviderCredentials | null> => {
    if (requestedRef?.provider === provider || credentialProviders(provider).some((id) => Object.hasOwn(prefetched, id))) {
      return getSecret(provider);
    }
    return Promise.resolve(null);
  };
  const wrappedStreams = (
    api: Api,
    resolve: Parameters<typeof wrapStreamsWithOverrides>[1],
  ) => wrapStreamsWithOverrides(
    PROVIDER_STREAMS.get(api) ?? PROVIDER_STREAMS.get("openai-completions")!,
    resolve,
    imageStorage,
  );
  const wrappedApis = (apis: readonly Api[], resolve: Parameters<typeof wrapStreamsWithOverrides>[1]) =>
    Object.fromEntries(apis.map((api) => [api, wrappedStreams(api, resolve)] as const));

  // Mock models are canned test output: refused on a production runtime (unless ALLOW_MOCK_MODELS=1).
  if (requestedRef?.provider === "mock") {
    yield* legacy(() => assertMockModelAllowed(env, `mock/${requestedRef.modelId}`, () => tenantStub(env, tenantId).mockModelsAllowed()));
  }

  const models = createModels();

  // 1. Mock provider (registered for tests; a production runtime refuses mock models above)
  models.setProvider(
    createMockProvider({
      extraModelIds: requestedRef?.provider === "mock" ? [requestedRef.modelId] : [],
      getOutputSchema: options.getOutputSchema,
      mockCostPerCallUsd: options.mockCostPerCallUsd,
    }),
  );

  // 2. Azure platform deployments and tenant deployments
  {
    const requestedAzureId = requestedRef?.provider === "azure" ? requestedRef.modelId : undefined;
    const azureByok =
      requestedAzureId && isUnscopedPlatformAzureModel(requestedAzureId, normScope)
        ? null
        : yield* legacy(() => eagerSecret("azure"));
    const azureCatalogModels: Model<Api>[] = Object.values(AZURE_MODELS).map((m) => {
      const cfg = resolveAzurePlatformConfig(env, m.id, { byok: azureByok, keyScope: normScope });
      return {
        ...m,
        ...(cfg ? { api: cfg.api, baseUrl: cfg.baseUrl } : {}),
      };
    });

    if (
      requestedRef?.provider === "azure" &&
      !azureCatalogModels.some((m) => m.id === requestedRef.modelId)
    ) {
      const cfg = resolveAzurePlatformConfig(env, requestedRef.modelId, {
        byok: azureByok,
        keyScope: normScope,
      });
      azureCatalogModels.push(
        yield* requireKnownModel(
          buildFallbackModel(
            "azure",
            requestedRef.modelId,
            cfg?.api ?? "azure-openai-responses",
            cfg?.baseUrl ?? "",
            azureByok?.models?.[requestedRef.modelId],
          ),
          "azure",
          requestedRef.modelId,
        ),
      );
    }

    const getAzureConfig = async (modelId: string) =>
      resolveAzurePlatformConfig(env, modelId, {
        byok: isUnscopedPlatformAzureModel(modelId, normScope) ? null : await getSecret("azure"),
        keyScope: normScope,
      });

    const resolvePerAzureModel = async (model: Model<Api>) => {
      const cfg = await getAzureConfig(model.id);
      if (!cfg) {
        throw new ApiError(
          503,
          PLATFORM_AZURE_MODELS.has(model.id) ? "model_key_missing" : "missing_provider_key",
          `Azure deployment for '${model.id}' is not configured`,
        );
      }
      return {
        apiKey: cfg.apiKey,
        baseUrl: cfg.baseUrl,
        headers: cfg.headers,
        deploymentName: cfg.deploymentName,
      };
    };

    const azureProvider = createProvider({
      id: "azure",
      name: "Azure OpenAI",
      auth: createLazyAuth("Azure OpenAI", async () => {
        const credentials = requestedAzureId
          ? await getAzureConfig(requestedAzureId)
          : resolveAzurePlatformConfig(env, "gpt-6.2-sol", { keyScope: normScope }) ??
            resolveAzurePlatformConfig(env, "gpt-6-luna", { keyScope: normScope }) ??
            await getSecret("azure");
        return credentials ? { apiKey: credentials.apiKey, headers: credentials.headers } : undefined;
      }),
      models: azureCatalogModels,
      api: wrappedApis(["azure-openai-responses", "openai-responses", "openai-completions"], resolvePerAzureModel),
    });
    models.setProvider(azureProvider);

    // pi-ai's provider auth callback has no model argument. Select credentials at the
    // model-aware entry point so a registry can serve both platform and tenant deployments.
    const getProviderAuth = models.getAuth.bind(models);
    models.getAuth = async (model, overrides) => {
      if (typeof model === "string") return getProviderAuth(model, overrides);
      if (model.provider !== "azure" || models.getProvider("azure") !== azureProvider) {
        return getProviderAuth(model, overrides);
      }
      overrides?.signal?.throwIfAborted();
      const cfg = await getAzureConfig(model.id);
      overrides?.signal?.throwIfAborted();
      if (!cfg || (!cfg.apiKey && !cfg.headers)) return undefined;
      return {
        auth: {
          ...(cfg.apiKey ? { apiKey: cfg.apiKey } : {}),
          ...(cfg.headers || model.headers ? { headers: { ...cfg.headers, ...model.headers } } : {}),
        },
        source: "Azure OpenAI",
      };
    };
  }

  for (const { id, name, authName, keyEnv, apis } of [
    {
      id: "openai", name: "OpenAI", authName: "OpenAI API key", keyEnv: "OPENAI_API_KEY",
      apis: ["openai-responses", "openai-completions"],
    },
    {
      id: "anthropic", name: "Anthropic", authName: "Anthropic API key", keyEnv: "ANTHROPIC_API_KEY",
      apis: ["anthropic-messages", "openai-completions"],
    },
    {
      id: "gemini", name: "Google Gemini", authName: "Gemini API key", keyEnv: "GEMINI_API_KEY",
      apis: ["google-generative-ai", "openai-completions"],
    },
    {
      id: "openrouter", name: "OpenRouter", authName: "OpenRouter API key", keyEnv: "OPENROUTER_API_KEY",
      apis: ["openai-completions", "anthropic-messages"],
    },
    {
      id: "openai-codex", name: "OpenAI Codex", authName: "OpenAI Codex", keyEnv: undefined,
      apis: ["openai-codex-responses"],
    },
  ] as const) {
    const initialByok = yield* legacy(() => eagerSecret(id));
    if (id === "openrouter" && requestedRef?.provider === id) {
      yield* Effect.promise(() => warmOpenRouterPrice(`openrouter/${requestedRef.modelId}`));
    }
    const codex = id === "openai-codex";
    const defaults = OPENAI_COMPAT_DEFAULTS[id]!;
    const baseUrlFor = (byok: ProviderCredentials | null) => (byok?.baseUrl || defaults.baseUrl).replace(/\/+$/, "");
    const baseUrl = baseUrlFor(initialByok);
    const apiStyle = codex ? undefined : initialByok?.apiStyle;
    const modelApi = apiStyle ? apiForStyle(apiStyle) : defaults.api;
    const list: Model<Api>[] = [];
    if (id === "openrouter") {
      // Use the lean catalog instead of bundling pi-ai's OpenRouter catalog.
      for (const item of V2_MODEL_CATALOG) {
        if (item.provider === id) list.push(buildFallbackModel(id, item.modelId, modelApi, baseUrl)!);
      }
    } else {
      for (const model of Object.values(PI_MODEL_CATALOGS.get(id)!)) {
        list.push({
          ...model,
          ...(id === "gemini" ? { provider: id } : {}),
          api: apiStyle ? modelApi : model.api,
          baseUrl,
        });
      }
    }
    if (requestedRef?.provider === id && !list.some((m) => m.id === requestedRef.modelId)) {
      const modelId = requestedRef.modelId;
      const fallback = buildFallbackModel(id, modelId, modelApi, baseUrl, initialByok?.models?.[modelId]);
      list.push(yield* requireKnownModel(fallback, id, modelId));
    }

    const resolveCredentials = async () => {
      const byok = await getSecret(id);
      const platformKey = !normScope && keyEnv ? env[keyEnv] : undefined;
      const apiKey = (byok ? byok.apiKey : platformKey) || "";
      return { byok, apiKey, headers: byok?.headers, baseUrl: baseUrlFor(byok) };
    };
    const resolveOverride = async (model: Model<Api>) => {
      const { byok, ...credentials } = await resolveCredentials();
      return { ...credentials, deploymentName: codex ? undefined : deploymentAlias(byok, model.id) };
    };
    models.setProvider(createProvider({
      id,
      name,
      baseUrl,
      auth: createLazyAuth(authName, async () => {
        const { byok, apiKey, ...credentials } = await resolveCredentials();
        return { ...credentials, apiKey: apiKey || (codex ? undefined : headerAuthPlaceholder(byok)) };
      }),
      models: list,
      api: codex ? wrappedStreams("openai-codex-responses", resolveOverride) : wrappedApis(apis, resolveOverride),
    }));
  }

  // 8. Custom / OpenAI-compatible BYOK providers (e.g. xai, deepseek, custom, bedrock-openai-*)
  const coreProviders = new Set(["mock", "azure", "openai", "anthropic", "gemini", "openrouter", "openai-codex"]);
  const extraProviders = new Set<string>(Object.keys(prefetched));
  if (requestedRef && !coreProviders.has(requestedRef.provider)) {
    extraProviders.add(requestedRef.provider);
  }
  for (const providerId of extraProviders) {
    if (coreProviders.has(providerId)) continue;
    const byok = yield* legacy(() => getSecret(providerId));
    const defaults = OPENAI_COMPAT_DEFAULTS[providerId];
    if (!byok && !defaults) continue;
    const bedrockRuntime = providerId === "amazon-bedrock" && !byok?.apiStyle
      ? bedrockRuntimeAnthropicBaseUrl(byok?.baseUrl)
      : null;
    const api: Api = byok?.apiStyle
      ? apiForStyle(byok.apiStyle)
      : bedrockRuntime
        ? "anthropic-messages"
        : (defaults?.api ?? "openai-completions");
    const baseUrl = bedrockRuntime ?? (byok?.baseUrl || defaults?.baseUrl || "").replace(/\/+$/, "");

    const modelIds = new Set<string>();
    if (requestedRef?.provider === providerId) modelIds.add(requestedRef.modelId);
    for (const alias of Object.keys(byok?.modelAliases ?? {})) modelIds.add(alias);
    for (const cat of V2_MODEL_CATALOG) {
      if (cat.provider === providerId) modelIds.add(cat.modelId);
    }

    // Catalogued and declared ids only; the requested id must be one of them.
    const list: Model<Api>[] = [];
    for (const id of modelIds) {
      const built = buildFallbackModel(providerId, id, api, baseUrl, byok?.models?.[id]);
      if (requestedRef?.provider === providerId && requestedRef.modelId === id) {
        list.push(yield* requireKnownModel(built, providerId, id));
      } else if (built) {
        list.push(built);
      }
    }
    models.setProvider(
      createProvider({
        id: providerId,
        name: providerId,
        baseUrl,
        auth: createStaticAuth(providerId, byok?.apiKey || undefined, byok?.headers, baseUrl),
        models: list,
        api: wrappedStreams(api, (model) => ({
          apiKey: byok?.apiKey,
          baseUrl,
          headers: byok?.headers,
          deploymentName: deploymentAlias(byok, model.id),
        })),
      }),
    );
  }

  return Object.assign(models, {
    async usesTenantKey(provider: string, modelId: string) {
      if (provider === "mock" || (provider === "azure" && isUnscopedPlatformAzureModel(modelId, normScope))) return false;
      return hasByokCredentials(await getSecret(provider));
    },
  });
});

// ---- `beforeProviderRequest` Hook (outputSchema, OpenRouter privacy) ----

export interface ProviderRequestHookOptions {
  /** Returns the active run's JSON Schema for structured output, if any. */
  getOutputSchema?: () => Record<string, unknown> | null | undefined;
}

export function createProviderRequestHook(
  options?: ProviderRequestHookOptions,
): NonNullable<GenerationHooks["beforeProviderRequest"]> {
  return ({ model, payload }) => rewriteProviderPayload(model, payload, options);
}

function rewriteProviderPayload(
  model: Pick<Model<Api>, "api" | "provider">,
  payload: unknown,
  options: ProviderRequestHookOptions | undefined,
): { payload: Record<string, unknown> } | undefined {
  if (!isObject(payload)) return undefined;

  const outputSchema = options?.getOutputSchema?.();
  const structured = isObjectOrArray(outputSchema);
  if (!structured && model.provider !== "openrouter") return undefined;

  const next = { ...payload };
  if (structured) {
    const format = { name: "structured_output", schema: outputSchema, strict: false };
    switch (model.api) {
      case "azure-openai-responses":
      case "openai-responses":
      case "openai-codex-responses":
        next.text = { ...(isObject(next.text) ? next.text : {}), format: { type: "json_schema", ...format } };
        break;
      case "openai-completions":
        next.response_format = { type: "json_schema", json_schema: format };
        break;
      case "google-generative-ai":
        next.generationConfig = {
          ...(isObject(next.generationConfig) ? next.generationConfig : {}),
          responseMimeType: "application/json",
          responseSchema: outputSchema,
        };
        break;
    }
  }

  // Keep OpenRouter zero-data-retention enabled, including when a caller supplies provider settings.
  if (model.provider === "openrouter") {
    next.provider = { ...(isObject(next.provider) ? next.provider : {}), data_collection: "deny" };
  }
  return { payload: next };
}

export function createProviderRequestExtension(options?: ProviderRequestHookOptions): Extension {
  return defineExtension({
    name: "camelrun-provider-request",
    hooks: [
      hook(GenerationTask, {
        beforeProviderRequest: createProviderRequestHook(options),
      }),
    ],
  });
}

// ---- Stateless Pi Model Streaming (`POST /v2/runs`, `POST /v2/decisions`, dreaming) ----

export interface StreamPiModelRequest {
  env: Env;
  tenantId: string;
  agentId?: string;
  definitionSlug?: string;
  billingMode?: "byok" | "platform";
  model: string;
  keyScope?: string | null;
  instructions?: string;
  messages: PiAiMessage[];
  tools?: LlmToolSchema[];
  outputSchema?: Record<string, unknown> | null;
  temperature?: number;
  maxOutputTokens?: number;
  promptCacheKey?: string;
  signal?: AbortSignal;
  prefetchedCredentials?: Record<string, ProviderCredentials | null>;
  /** The call's correlation id in model error analytics (a stateless run's id, a decision's id). */
  runId?: string;
}

/** What one provider response used, for billing. */
export interface MeteredResponse {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  /** Platform-credit USD for this response known now (responseCost); the caller bills 0 for BYOK. */
  costUsd: number;
  /** Read from OpenRouter afterwards: the caller owes it with owePendingModelCost (platform credits only). */
  costPending?: { generationId: string | null };
  costUnknown?: true;
  message: AssistantMessage;
}

export type PiModelStreamChunk =
  | Exclude<ModelStreamChunk, { type: "done" }>
  | ({ type: "done"; stopReason: string } & MeteredResponse)
  /**
   * A response that failed after the provider reported usage (Azure's `content_filter`, a cut-off stream): bill it,
   * then the stream throws the error (#1441). Never sent for a response without usage.
   */
  | ({ type: "metered" } & MeteredResponse);

/** `a` plus `b`, tokens and cost; `a` may be missing. */
function addUsage(a: Usage | undefined, b: Usage): Usage {
  if (!a) return JSON.parse(JSON.stringify(b)) as Usage;
  return {
    ...a,
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    totalTokens: a.totalTokens + b.totalTokens,
    cost: {
      input: a.cost.input + b.cost.input,
      output: a.cost.output + b.cost.output,
      cacheRead: a.cost.cacheRead + b.cost.cacheRead,
      cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
      total: a.cost.total + b.cost.total,
    },
  };
}

function meteredResponse(ref: { provider: string; modelId: string }, message: AssistantMessage): MeteredResponse {
  const uncachedInput = message.usage?.input ?? 0;
  const cacheReadTokens = message.usage?.cacheRead ?? 0;
  const cacheWriteTokens = message.usage?.cacheWrite ?? 0;
  const cost = responseCost(`${ref.provider}/${ref.modelId}`, message);
  return {
    inputTokens: uncachedInput + cacheReadTokens + cacheWriteTokens,
    outputTokens: message.usage?.output ?? 0,
    cacheReadTokens,
    costUsd: cost.costUsd,
    ...(cost.pending ? { costPending: cost.pending } : {}),
    ...(cost.unknown ? { costUnknown: true as const } : {}),
    message,
  };
}

/** Whether a failed response carries usage the provider will bill. */
function hasReportedUsage(message: AssistantMessage | undefined): message is AssistantMessage {
  const u = message?.usage;
  return Boolean(u && (u.input > 0 || u.output > 0 || u.cacheRead > 0 || u.cacheWrite > 0 || (u.cost?.total ?? 0) > 0));
}

/** Keep the caller's abort and scrub failed provider calls before exposing them to HTTP clients. */
function modelStreamError(message: AssistantMessage, signal: AbortSignal | undefined) {
  if (signal?.aborted) {
    return signal.reason instanceof Error ? signal.reason : new DOMException("Request was aborted", "AbortError");
  }
  return toApiError(modelFailure(message.errorMessage));
}

export async function* streamPiModel(
  req: StreamPiModelRequest,
): AsyncGenerator<PiModelStreamChunk, void, unknown> {
  const ref = parsePiModelRef(req.model, req.env);
  const models = await buildPiModels({
    env: req.env,
    tenantId: req.tenantId,
    agentId: req.agentId,
    definitionSlug: req.definitionSlug,
    getBillingMode: () => req.billingMode ?? "",
    getRunId: () => req.runId,
    keyScope: req.keyScope ?? null,
    rawModel: req.model,
    prefetchedCredentials: req.prefetchedCredentials,
    getOutputSchema: () => req.outputSchema ?? null,
  });

  const model = models.getModel(ref.provider, ref.modelId);
  if (!model) {
    throw new ApiError(400, "unknown_model", `Model '${req.model}' is not registered`);
  }

  if (ref.provider !== "mock") {
    const auth = await models.getAuth(model);
    if (!auth) {
      const isPlatformAzure = ref.provider === "azure" && PLATFORM_AZURE_MODELS.has(ref.modelId);
      throw new ApiError(
        isPlatformAzure ? 503 : 400,
        "missing_provider_key",
        `No API key configured for provider '${ref.provider}'`,
      );
    }
  }

  const requestHookOptions = { getOutputSchema: () => req.outputSchema ?? null };

  const piTools: PiAiTool[] | undefined =
    req.tools && req.tools.length > 0
      ? req.tools.map((t) => ({
          name: t.name,
          description: t.description || `Tool ${t.name}`,
          parameters: t.parameters as PiAiTool["parameters"],
        }))
      : undefined;

  const piContext: PiAiContext = {
    ...(req.instructions ? { systemPrompt: req.instructions } : {}),
    messages: req.messages,
    ...(piTools ? { tools: piTools } : {}),
  };

  const omitTemperature =
    model.reasoning &&
    (model.api === "azure-openai-responses" ||
      model.api === "openai-responses" ||
      (model.api === "openai-completions" && model.provider === "openai"));
  const defaultReasoning = defaultThinkingLevel(model.reasoning, model.provider) ?? undefined;

  const eventStream = models.streamSimple(model, piContext, {
    ...(req.signal ? { signal: req.signal } : {}),
    ...(req.temperature !== undefined && !omitTemperature ? { temperature: req.temperature } : {}),
    ...(req.maxOutputTokens !== undefined ? { maxTokens: req.maxOutputTokens } : {}),
    ...(req.promptCacheKey ? { sessionId: req.promptCacheKey.slice(0, 64) } : {}),
    ...(defaultReasoning ? { reasoning: defaultReasoning } : {}),
    onPayload: async (payload, payloadModel) =>
      rewriteProviderPayload(payloadModel, payload, requestHookOptions)?.payload ?? payload,
  });

  let finalMessage: AssistantMessage | null = null;
  for await (const ev of eventStream) {
    if (ev.type === "text_delta") {
      yield { type: "text_delta", delta: ev.delta };
    } else if (ev.type === "toolcall_end") {
      const args =
        isObjectOrArray(ev.toolCall.arguments)
          ? (ev.toolCall.arguments as Record<string, unknown>)
          : {};
      yield {
        type: "tool_call",
        id: ev.toolCall.id,
        name: ev.toolCall.name,
        argumentsJson: JSON.stringify(args),
        args,
      };
    } else if (ev.type === "done") {
      finalMessage = ev.message;
    } else if (ev.type === "error") {
      // MONEY: usage the provider reported on a failed response is billed before the error (#1441).
      if (hasReportedUsage(ev.error)) yield { type: "metered", ...meteredResponse(ref, ev.error) };
      throw modelStreamError(ev.error, req.signal);
    }
  }

  if (!finalMessage) {
    finalMessage = await eventStream.result();
  }
  if (finalMessage.stopReason === "error" || finalMessage.stopReason === "aborted") {
    if (hasReportedUsage(finalMessage)) yield { type: "metered", ...meteredResponse(ref, finalMessage) };
    throw modelStreamError(finalMessage, req.signal);
  }

  yield { type: "done", stopReason: finalMessage.stopReason, ...meteredResponse(ref, finalMessage) };
}

export const completePiModelEffect = Effect.fn("Models.completePiModel")(function*(req: StreamPiModelRequest) {
  type Done = Extract<PiModelStreamChunk, { type: "done" }>;
  const { text, doneChunk } = yield* Stream.runFold(
    Stream.fromAsyncIterable(streamPiModel(req), domainFailure),
    (): { text: string; doneChunk: Done | null } => ({ text: "", doneChunk: null }),
    (result, chunk) => {
      if (chunk.type === "text_delta") result.text += chunk.delta;
      else if (chunk.type === "done") result.doneChunk = chunk;
      return result;
    },
  );
  if (!doneChunk) {
    return yield* new ProviderError({ code: "model_error", message: "Model stream ended without a terminal message" });
  }
  return {
    text,
    inputTokens: doneChunk.inputTokens,
    outputTokens: doneChunk.outputTokens,
    cacheReadTokens: doneChunk.cacheReadTokens ?? 0,
    costUsd: doneChunk.costUsd,
    ...(doneChunk.costPending ? { costPending: doneChunk.costPending } : {}),
    ...(doneChunk.costUnknown ? { costUnknown: true as const } : {}),
    message: doneChunk.message,
  };
});
