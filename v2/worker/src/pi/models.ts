import { createHash } from "node:crypto";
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
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import * as anthropicMessagesModule from "@earendil-works/pi-ai/api/anthropic-messages";
import * as azureOpenAIResponsesModule from "@earendil-works/pi-ai/api/azure-openai-responses";
import * as googleGenerativeAIModule from "@earendil-works/pi-ai/api/google-generative-ai";
import * as openAICodexResponsesModule from "@earendil-works/pi-ai/api/openai-codex-responses";
import * as openAICompletionsModule from "@earendil-works/pi-ai/api/openai-completions";
import * as openAIResponsesModule from "@earendil-works/pi-ai/api/openai-responses";

const API_STREAMS: Record<string, ProviderStreams> = {
  "anthropic-messages": anthropicMessagesModule as unknown as ProviderStreams,
  "azure-openai-responses": azureOpenAIResponsesModule as unknown as ProviderStreams,
  "google-generative-ai": googleGenerativeAIModule as unknown as ProviderStreams,
  "openai-codex-responses": openAICodexResponsesModule as unknown as ProviderStreams,
  "openai-completions": openAICompletionsModule as unknown as ProviderStreams,
  "openai-responses": openAIResponsesModule as unknown as ProviderStreams,
};
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { AZURE_MODELS } from "@earendil-works/pi-ai/providers/azure.models";
import { GOOGLE_MODELS } from "@earendil-works/pi-ai/providers/google.models";
import { OPENAI_CODEX_MODELS } from "@earendil-works/pi-ai/providers/openai-codex.models";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import {
  defineExtension,
  GenerationTask,
  ROOT_CONVERSATION_ID,
  hook,
  type Extension,
  type GenerationHooks,
} from "@earendil-works/pi-durable";
import { recordCamelRunAnalytics, type AnalyticsTarget } from "../analytics.ts";
import { FILE_LIMITS } from "../lib/limits.ts";
import { sleep, untilAborted } from "../lib/reliable.ts";
import { DEFAULT_VM_SIZE, vmUsdPerSecond, type VmSize } from "../lib/vm-size.ts";
import { lookupJevCost } from "../decision-classifiers.ts";
import { catalogContextWindow, catalogThinkingLevelMap, declaredModelCatalogBase, lookupCatalogModel, v2ModelCatalog, type ModelCostSpec } from "../model-catalog-data.ts";
import {
  aliasTargetRetirement,
  assertModelNotRetired,
  concreteModelId,
  DEFAULT_MODEL_ID,
  expandModelAlias,
  getProviderLookupCandidates,
  isUnscopedPlatformAzureModel,
  parsePiModelRef,
  PLATFORM_AZURE_MODELS,
  PROVIDER_SECRET_ALIASES,
  VIRTUAL_MODEL_ALIASES,
} from "../model-ids.ts";

// Model ids live in model-ids.ts (no catalog, no pi-ai); these names stay importable from here.
export {
  concreteModelId,
  DEFAULT_MODEL_ID,
  expandModelAlias,
  getProviderLookupCandidates,
  isUnscopedPlatformAzureModel,
  parsePiModelRef,
  PLATFORM_AZURE_MODELS,
};
import type { TenantDO } from "../tenant-do.ts";
import {
  ApiError,
  type CostSource,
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
  getMaxOpenRouterPrice,
  getOpenRouterListing,
  type DynamicOpenRouterPrice,
} from "./openrouter-prices.ts";
import { makeMarker, parseMarker, type ImageReference } from "./image-request-marker.ts";
import { streamingFetch } from "./image-request-stream.ts";
import { modelErrorFromProvider, scrubProviderError } from "./provider-errors.ts";
import { formatResponseFailure, NO_ERROR_DETAILS } from "./responses-failure.ts";
export { describeFailedResponse } from "./responses-failure.ts";
import { assertMockModelAllowed, isProductionRuntime } from "../lib/runtime-env.ts";
import { readStoredPiImage } from "./image-storage.ts";
import { generationTasks, hasModelOutput, takeGeneration } from "./run-speed.ts";
import { createMockProvider } from "./mock-provider.ts";
import { responsesCodeTools, restoreBashTimeout } from "./responses-code-tools.ts";
import { answerRoom } from "./output-headroom.ts";
import { blankDecision, type ClaimDenial } from "./blank-stop-analytics.ts";
import { BlankStopEvidence } from "./empty-stop.ts";
import { EMPTY_STOP_ERROR, answerAfterTools, continuationReasoning, extractAssistantText, invalidTurn, isBlankStop, isEmptyAtOutputLimit, withoutContinuedLengthStops } from "./length-guard.ts";
import { classifyStreamGuardError, guardMessage, maxTurnOutputTokens, MODEL_STREAM_STALLED_PREFIX, repeatedBashCommand, RunawayOutputGuard, type RunawayTrip } from "./runaway-guard.ts";
import { payloadHasTools, stripToolsForStructuredOutput } from "./structured-output.ts";

function tenantStub(env: Env, tenantId: string): RpcStub<TenantDO> {
  return env.TENANT_DO.get(env.TENANT_DO.idFromName(tenantId)) as unknown as RpcStub<TenantDO>;
}

const PI_AI_CATALOGS: Record<string, Record<string, Model<Api>>> = {
  azure: AZURE_MODELS as Record<string, Model<Api>>,
  openai: OPENAI_MODELS as Record<string, Model<Api>>,
  anthropic: ANTHROPIC_MODELS as Record<string, Model<Api>>,
  gemini: GOOGLE_MODELS as Record<string, Model<Api>>,
  "openai-codex": OPENAI_CODEX_MODELS as Record<string, Model<Api>>,
};

function lookupPiAiModel(resolved: string): Model<Api> | undefined {
  const ref = parsePiModelRef(resolved);
  return PI_AI_CATALOGS[ref.provider]?.[ref.modelId];
}

/** Fetched OpenRouter price for `openrouter/<id>` (overrides static catalog when warmed via `ensureOpenRouterPrices`). */
function lookupDynamicOpenRouter(resolved: string): DynamicOpenRouterPrice | undefined {
  if (!resolved.startsWith("openrouter/")) return undefined;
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

/**
 * A provider 400 that says the model cannot run with reasoning off. OpenRouter: "Reasoning is mandatory for this
 * endpoint and cannot be disabled."; OpenAI: "Unsupported value: 'reasoning.effort' does not support 'none' with
 * this model."; Anthropic and Gemini word it as thinking being required.
 */
/** `AssistantMessage.diagnostics` type of a response that was retried at "low" after a reasoning-off refusal. */
export const REASONING_RETRY_DIAGNOSTIC = "camelrun_reasoning_retry";

/** Whether a response needed the reasoning retry (see wrapStreamsWithOverrides). */
export function wasReasoningRetried(message: Pick<AssistantMessage, "diagnostics"> | undefined): boolean {
  return Boolean(message?.diagnostics?.some((d) => d.type === REASONING_RETRY_DIAGNOSTIC));
}

export function isReasoningRequiredError(message: string | undefined): boolean {
  if (!message) return false;
  return (
    /reasoning[^.]{0,60}\b(mandatory|required|cannot be disabled|can ?not be turned off)/i.test(message) ||
    /reasoning[._ ]effort[^.]{0,80}(does not support|not supported|unsupported)[^.]{0,40}none/i.test(message) ||
    /unsupported value[^.]{0,40}reasoning/i.test(message) ||
    /thinking[^.]{0,60}\b(mandatory|is required|must be enabled|cannot be disabled)/i.test(message) ||
    /only works in thinking mode/i.test(message)
  );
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
 * to `v2ModelCatalog()`.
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

  const dynamicEntry = lookupDynamicOpenRouter(resolved);
  const catalogEntry = dynamicEntry ? undefined : lookupCatalogModel(resolved);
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
  const jevEntry = dynamicEntry || catalogEntry?.cost ? undefined : lookupJevCost(resolved);
  const pricing =
    resolved === "azure/gpt-6.2-sol" && inputTokens > 272_000
      ? { input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }
      : dynamicEntry
        ? pickTier(dynamicEntry)
        : catalogEntry?.cost
          ? pickTier(catalogEntry.cost)
          : jevEntry ?? null;
  if (!pricing) {
    if (modelPriceStatus(resolved) === "free") return Number(vmCost.toFixed(8));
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

/** Floor USD/1M-token ceiling when an OpenRouter model has no per-token table price and the live table is cold/cheaper. */
export const OPENROUTER_CONSERVATIVE_ESTIMATE_COST = { input: 30, output: 180 } as const;

/** For stopping a stream only. OpenRouter settlement still uses the actual generation cost. */
export function estimateModelOutputPricePerMillion(rawModel: string, piModel?: Model<Api>): number | null {
  const id = VIRTUAL_MODEL_ALIASES[rawModel] ?? rawModel;
  if (id === "mock" || id.startsWith("mock/") || id.endsWith(":free")) return null;
  if (id.startsWith("openrouter/") && modelPriceStatus(id) === "cost_reported") {
    return Math.max(OPENROUTER_CONSERVATIVE_ESTIMATE_COST.output, getMaxOpenRouterPrice()?.output ?? 0);
  }
  const price = lookupPiAiModel(id)?.cost.output ?? lookupDynamicOpenRouter(id)?.output ??
    lookupCatalogModel(id)?.cost?.output ?? piModel?.cost?.output ?? lookupJevCost(id)?.output;
  return price && price > 0 ? price : null;
}

/** Estimate from the catalog or [OpenRouter pricing](https://openrouter.ai/models), using a conservative ceiling for variable rates. */
export function estimatePiCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const resolved = VIRTUAL_MODEL_ALIASES[model] ?? model;
  const status = modelPriceStatus(resolved);
  if (status === "priced" || status === "free") return calculatePiCostUsd(resolved, inputTokens, outputTokens);
  if (resolved.startsWith("openrouter/")) {
    const liveMax = getMaxOpenRouterPrice();
    const inputRate = Math.max(OPENROUTER_CONSERVATIVE_ESTIMATE_COST.input, liveMax?.input ?? 0);
    const outputRate = Math.max(OPENROUTER_CONSERVATIVE_ESTIMATE_COST.output, liveMax?.output ?? 0);
    return Number(((inputTokens * inputRate + outputTokens * outputRate) / 1_000_000).toFixed(8));
  }
  return calculatePiCostUsd(resolved, inputTokens, outputTokens);
}

/**
 * How a platform-billed call to the model is priced:
 * - `priced`: a positive token price (pi-ai, OpenRouter's live table or the static catalog);
 * - `free`: genuinely free, only an `openrouter/...:free` id whose price is 0 in the catalog and live list;
 * - `cost_reported`: any other OpenRouter model priced 0 or variable (`openrouter/auto`, `typesafe/jev-router`,
 *   `openrouter/free`; OpenRouter lists -1): billed what OpenRouter reports charging (`usage.cost`);
 * - `unknown`: no price, or a 0 price with no reported cost to bill from. Refused on platform credits.
 */
export type ModelPriceStatus = "priced" | "free" | "cost_reported" | "unknown";

export function modelPriceStatus(rawModel: string): ModelPriceStatus {
  const resolved = VIRTUAL_MODEL_ALIASES[rawModel] ?? rawModel;
  if (resolved === "mock" || resolved.startsWith("mock/")) return "priced";
  const ref = parsePiModelRef(resolved);
  const isOpenRouter = ref.provider === "openrouter";
  const live = isOpenRouter ? getOpenRouterListing(ref.modelId) : undefined;
  if (isOpenRouter && live === "variable") return "cost_reported";
  const cat = lookupCatalogModel(resolved);
  const cost = lookupPiAiModel(resolved)?.cost ?? lookupDynamicOpenRouter(resolved) ?? cat?.cost ?? lookupJevCost(resolved);
  if (!cost) return isOpenRouter && cat ? (ref.modelId.endsWith(":free") && (live === undefined || live === "free") ? "free" : "cost_reported") : "unknown";
  if (cost.input > 0 || cost.output > 0) return "priced";
  if (!isOpenRouter) return "unknown";
  if (ref.modelId.endsWith(":free") && (live === undefined || live === "free")) return "free";
  return "cost_reported";
}

/** With `env`, `camelrun/default` is priced as the model it runs on (env.DEFAULT_MODEL); see expandModelAlias. */
export function hasKnownModelPrice(rawModel: string, env?: Pick<Env, "DEFAULT_MODEL">): boolean {
  return modelPriceStatus(env ? expandModelAlias(rawModel, env) : rawModel) !== "unknown";
}

export const mergeCostSource = (a?: CostSource, b?: CostSource): CostSource | undefined => (!b ? a : !a || a === b ? b : "estimate");

export interface PendingCost {
  generationId: string | null;
  /** A second lookup only when both the image attempt and its retry omitted cost. */
  retry?: PendingCost;
  /** Spend checks and informational BYOK usage only. Never bill this amount. */
  estimateUsd?: number;
}

/**
 * The cost of one provider response on platform credits: agent turns and compaction (buildBillingUsageEvent),
 * `/v2/runs`, `/v2/decisions` and memory consolidation. OpenRouter's reported `usage.cost` wins when present; otherwise
 * queue a generation lookup for paid OpenRouter models. Table prices are for estimates only.
 * - a model with no price at all is `unknown` (admission refuses those on platform credits, so on a BYOK call this
 *   only means the informational cost is 0).
 */
export interface ResponseCost {
  costUsd: number;
  costSource?: CostSource;
  /** Set when the cost must be looked up afterwards: OpenRouter's generation id (null when the response had none). */
  pending?: PendingCost;
  unknown?: true;
}

// MONEY: V2-L33. Capture the two receipts before merging token counts. The engine
// receives one terminal message, even when both generations need a lookup.
// V2-L39: keep the individual receipts, without content or error text, until the billing hook runs.
function receipt({ usage, responseId, stopReason, timestamp }: AssistantMessage, start = timestamp) {
  return { usage, responseId, stopReason, timestamp: start, endedAt: Date.now() };
}

export type RetriedUsage = Usage & {
  imageRetryCost?: ResponseCost;
  estimated?: boolean;
  attempts?: ReturnType<typeof receipt>[];
};

function combinedCost(first: ResponseCost, retry: ResponseCost): ResponseCost {
  const pending = first.pending && retry.pending
    ? { ...first.pending, retry: retry.pending }
    : first.pending ?? retry.pending;
  const costSource = mergeCostSource(first.costSource, retry.costSource);
  return {
    costUsd: Number((first.costUsd + retry.costUsd).toFixed(8)),
    ...(costSource ? { costSource } : {}),
    ...(pending ? { pending } : {}),
  };
}

export function responseCost(rawModel: string, message: AssistantMessage): ResponseCost {
  const uncachedInputTokens = message.usage?.input ?? 0;
  const outputTokens = message.usage?.output ?? 0;
  const cacheReadTokens = message.usage?.cacheRead ?? 0;
  const cacheWriteTokens = message.usage?.cacheWrite ?? 0;
  const inputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
  const retryCost = (message.usage as RetriedUsage | undefined)?.imageRetryCost;
  if (retryCost) return retryCost;
  const reported = message.usage?.cost;
  if (message.provider === "mock") return { costUsd: Math.max(0, reported?.total ?? 0) };
  if (message.provider === "openrouter" && reported?.totalFromProvider === true && Number.isFinite(reported.total) && reported.total >= 0) {
    return { costUsd: Number(reported.total.toFixed(8)), costSource: "openrouter" };
  }
  const status = modelPriceStatus(rawModel);
  // MONEY: V2-L32, never settle a paid OpenRouter generation at the catalog or live table rate.
  if (message.provider === "openrouter") {
    if (status === "free") return { costUsd: 0 };
    // A pre-generation rejection (e.g. authentication) must not create an unresolvable debt.
    if ((message.stopReason === "error" || message.stopReason === "aborted") && !message.responseId && !hasReportedUsage(message)) {
      return { costUsd: 0 };
    }
    const estimateUsd = status === "priced"
      ? calculatePiCostUsd(rawModel, inputTokens, outputTokens, 0, cacheReadTokens, cacheWriteTokens)
      : estimatePiCostUsd(rawModel, inputTokens, outputTokens);
    return { costUsd: 0, pending: { generationId: message.responseId || null, estimateUsd } };
  }
  if (status === "unknown") return { costUsd: 0, unknown: true };
  const costUsd = calculatePiCostUsd(rawModel, inputTokens, outputTokens, 0, cacheReadTokens, cacheWriteTokens);
  return (message.usage as RetriedUsage)?.estimated ? { costUsd, costSource: "estimate" } : { costUsd };
}

/** `responseCost(...).costUsd`: the amount known now (0 while a cost is pending or unknown). */
export function responseCostUsd(rawModel: string, message: AssistantMessage): number {
  return responseCost(rawModel, message).costUsd;
}

// MONEY: V2-L36. A tenant key has no platform generation lookup. Show the listed price for
// missing receipts, never the conservative spend ceiling used for unpriced routers.
export function byokUsageCost(model: string, usage: Pick<MeteredResponse, "costUsd" | "costSource" | "costPending">) {
  const pending = usage.costPending;
  if (!pending || modelPriceStatus(model) !== "priced") return { costUsd: usage.costUsd, costSource: usage.costSource };
  const estimate = (pending.estimateUsd ?? 0) + (pending.retry?.estimateUsd ?? 0);
  return { costUsd: Number((usage.costUsd + estimate).toFixed(8)), costSource: "estimate" as const };
}

/**
 * A platform-billed response whose cost is not known yet (pending) or at all (unknown): owe it to TenantDO, which
 * reads the exact cost from OpenRouter and settles it, or marks it unresolved, alerts and pauses the model.
 */
export async function owePendingModelCost(
  env: Env,
  tenantId: string,
  input: { refId: string; model: string; generationId: string | null; note: string; agentId?: string; actor?: string },
): Promise<void> {
  await tenantStub(env, tenantId).owePendingCost(input);
}

/** MONEY: V2-L34. Separate from usage.costUsd because these charges have their own settlement IDs. */
export interface GenerationSpend {
  estimates: Record<string, number>;
  confirmedUsd: number;
}

export function generationSpendUsd(spend?: GenerationSpend): number {
  if (!spend) return 0;
  return Object.values(spend.estimates).reduce((sum, estimate) => sum + estimate, spend.confirmedUsd);
}

export async function refreshGenerationSpend(env: Env, tenantId: string, spend: GenerationSpend): Promise<void> {
  const refs = Object.keys(spend.estimates);
  if (!refs.length) return;
  // The alarm still owns retries if OpenRouter lags or TenantDO is unavailable during an update.
  let settled: Record<string, number>;
  try {
    settled = await tenantStub(env, tenantId).runGenerationCosts(refs);
  } catch {
    console.warn(JSON.stringify({ event: "generation_spend_unavailable", tenantId, count: refs.length }));
    return;
  }
  for (const [ref, cost] of Object.entries(settled)) {
    if (!Object.hasOwn(spend.estimates, ref)) continue;
    delete spend.estimates[ref];
    spend.confirmedUsd += cost;
  }
}

/** Refuse an OpenRouter model on platform credits while an earlier call's cost for it is unresolved. */
export async function assertModelCostResolved(
  env: Env,
  tenantId: string,
  rawModel: string,
  isByok: boolean,
): Promise<void> {
  if (isByok) return;
  const ref = parsePiModelRef(rawModel, env);
  const model = `${ref.provider}/${ref.modelId}`;
  if (ref.provider !== "openrouter" || modelPriceStatus(model) === "free") return;
  await tenantStub(env, tenantId).assertModelCostResolved(model);
}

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
  if (piModel && piModel.contextWindow > 0) return catalogContextWindow(piModel.provider, piModel.id, piModel.contextWindow);
  const catalogEntry = lookupCatalogModel(resolved);
  if (catalogEntry) return catalogEntry.contextWindow;
  const dynamicEntry = lookupDynamicOpenRouter(resolved);
  if (dynamicEntry) return dynamicEntry.contextWindow;
  return null;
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
  if (credentials !== null && (
    typeof credentials?.provider !== "string" || !candidates.includes(credentials.provider.toLowerCase())
  )) {
    return undefined;
  }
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
 * Resolves BYOK and, for platform-billed `openrouter/<id>` models, warms the live OpenRouter price table so the sync
 * price helpers (`hasKnownModelPrice`, `calculatePiCostUsd`, `getModelContextWindow`) reflect live pricing.
 */
export async function resolveTenantByokProvider(
  env: Env,
  tenantId: string,
  rawModel: string,
  prefetchedProvider?: PrefetchedProvider,
  keyScope?: string | null,
): Promise<{
  isByok: boolean;
  prefetchedProvider: PrefetchedProvider;
}> {
  const resolved = await resolveTenantByokProviderInner(env, tenantId, rawModel, prefetchedProvider, keyScope);
  if (!resolved.isByok) await warmOpenRouterPrice(concreteModelId(rawModel, env));
  return resolved;
}

/** Warm the OpenRouter price table when `rawModel` resolves to `openrouter/<id>`. Never throws. */
export async function warmOpenRouterPrice(rawModel: string): Promise<void> {
  const resolved = VIRTUAL_MODEL_ALIASES[rawModel] ?? rawModel;
  if (resolved.startsWith("openrouter/")) await ensureOpenRouterPrices();
}

async function resolveTenantByokProviderInner(
  env: Env,
  tenantId: string,
  rawModel: string,
  prefetchedProvider?: PrefetchedProvider,
  keyScope?: string | null,
): Promise<{
  isByok: boolean;
  prefetchedProvider: PrefetchedProvider;
}> {
  const normScope = keyScope?.trim() || null;
  const concrete = concreteModelId(rawModel, env);
  const { isMock, candidates } = getProviderLookupCandidates(env, concrete, normScope);
  if (isMock) {
    return { isByok: false, prefetchedProvider: undefined };
  }
  if (candidates.length === 0) {
    return {
      isByok: false,
      prefetchedProvider: { model: concrete, keyScope: normScope, credentials: null },
    };
  }
  const accepted = acceptPrefetchedProvider(env, concrete, normScope, prefetchedProvider);
  if (accepted) {
    return { isByok: hasByokCredentials(accepted.credentials), prefetchedProvider: accepted };
  }
  const stub = tenantStub(env, tenantId);
  let stored: ProviderCredentials | null = null;
  for (const candidate of candidates) {
    stored = await stub.getProviderSecret(candidate, normScope);
    if (stored) break;
  }
  return {
    isByok: hasByokCredentials(stored),
    prefetchedProvider: { model: concrete, keyScope: normScope, credentials: stored },
  };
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

const STYLE_TO_API: Record<ProviderApiStyle, Api> = {
  "openai-chat": "openai-completions",
  "openai-responses": "openai-responses",
  "openai-codex": "openai-codex-responses",
  anthropic: "anthropic-messages",
  gemini: "google-generative-ai",
};

function apiForStyle(style: ProviderApiStyle): Api {
  return STYLE_TO_API[style];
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
  const cat = lookupCatalogModel(`${provider}/${modelId}`);
  const dyn = cat || provider !== "openrouter" ? undefined : getDynamicOpenRouterPrice(modelId);
  if (dyn) {
    return {
      id: modelId,
      name: modelId,
      api,
      provider,
      baseUrl,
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
    const c = (provider === "openrouter" ? getDynamicOpenRouterPrice(modelId) : undefined) ?? cat.cost ?? { input: 0, output: 0 };
    return {
      id: modelId,
      name: modelId,
      api,
      provider,
      baseUrl,
      reasoning: cat.reasoning,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      input: inputModalities.length > 0 ? inputModalities : ["text"],
      cost: {
        input: c.input,
        output: c.output,
        cacheRead: c.cacheRead ?? 0,
        cacheWrite: c.cacheWrite ?? 0,
        ...(c.tiers
          ? {
              tiers: c.tiers.map((t) => ({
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
      id: modelId,
      name: modelId,
      api,
      provider,
      baseUrl,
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
function requireKnownModel(model: Model<Api> | undefined, provider: string, modelId: string): Model<Api> {
  if (model) return model;
  throw new ApiError(
    400,
    "model_context_unknown",
    `Model '${provider}/${modelId}' is not in the catalog and has no declared context window; declare it in your ` +
      `provider's \`models\` (contextWindow, maxTokens), or pick one from GET /v2/models`,
  );
}

function createLazyAuth(
  name: string,
  resolveAuth: () => Promise<
    { apiKey?: string; headers?: Record<string, string>; baseUrl?: string } | undefined
  >,
) {
  return {
    apiKey: {
      name,
      async resolve() {
        const resolved = await resolveAuth();
        if (!resolved) return undefined;
        const hasHeaders = Boolean(resolved.headers && Object.keys(resolved.headers).length > 0);
        if (!resolved.apiKey && !hasHeaders) return undefined;
        return {
          auth: {
            ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
            ...(hasHeaders ? { headers: resolved.headers } : {}),
            ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
          },
          source: name,
        };
      },
    },
  };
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

export interface RunStreamLimitsSnapshot {
  balanceExhausted?: boolean;
  toolsRan?: boolean;
  blankRetryTask?: number;
  spendLimitUsd: number | null;
  priorRunSpendUsd: number;
  maxOutputTokens: number | null;
  priorRunOutputTokens: number;
  maxTurnOutputTokens: number | null;
  streamIdleTimeoutSeconds: number | null;
  maxTurnDurationSeconds: number | null;
}

type StreamRetry = { attempt: number; channel: RunawayTrip["channel"]; reason: string };

interface StreamHooks {
  getActiveRunId?: () => string | null;
  claimBlankRetry?: (taskId?: number, denied?: (reason: ClaimDenial) => void) => boolean;
  checkRetryFunds?: () => Promise<void>;
  onPartial?: (taskId: number, message: AssistantMessage | null) => void;
  onRunawayRetry?: (retry: StreamRetry) => void;
  getRunStreamLimits?: () => RunStreamLimitsSnapshot | null;
  onAbortSettling?: (done: Promise<void>) => void;
  onAbortedUsage?: (message: AssistantMessage, discarded?: boolean) => void | Promise<void>;
}

type ModelRetryAttemptEvent = import("../observability/call-capture.ts").ModelRetryAttemptEvent;

interface RequestImageStorage extends StreamHooks {
  /** Called with the reasons when a request leaves images out (the model sees "[image omitted: ...]"). */
  onImagesOmitted?: (reasons: string[]) => void;
  /** Called once per tool name as soon as a model stream begins emitting a tool call (for lazy VM boot overlap). */
  onToolCallStart?: (toolName: string) => void;
  /** Called before an intermediate inner retry in runWithRetries repeats a failed request. */
  onModelRetryAttempt?: (event: ModelRetryAttemptEvent) => void;
  tenantId: string;
  mediaBucket: Env["MEDIA_BUCKET"];
  blockedImages?: BlockedImagesStore;
  analytics?: AnalyticsTarget;
  agentId?: string;
  definitionSlug?: string;
  getRunId?: () => string | undefined;
  getBillingMode?: () => "byok" | "platform" | "";
}

const POISONED_IMAGE_ERROR_RE =
  /\b(?:content_filter|content_management_policy|ResponsibleAIPolicyViolation|jailbreak|prohibited_content|image_parse_error|invalid_image|invalid_image_format|unsupported_image|invalid_prompt|data_inspection_failed)\b|invalid prompt|content (?:management )?policy|safety (?:policy|system|filter|reasons)|usage policy|inappropriate content|policy violation|could not process image|unable to process (?:the )?image|unsupported (?:provider )?image|corrupt(?:ed)? image|malformed image|image (?:is )?(?:invalid|corrupt|too large|exceeds)|invalid (?:stored )?image|filtered due to the prompt|missing image object|image (?:size changed|length mismatch|marker too large|key outside request scope)|conflicting image sizes|unable to read the Codex image request body/i;

export function isPoisonedImageError(errorMessage: string | undefined): boolean {
  // The Responses summary can include a negative or annotation-only jailbreak
  // result. A policy failure already has an explicit content_filter label.
  return Boolean(errorMessage && POISONED_IMAGE_ERROR_RE.test(
    errorMessage.replace(/\bjailbreak (?=(?:blocked|filtered|detected|severity|action)=)/g, ""),
  ));
}

const NON_IMAGE_REQUEST_ERROR_RE =
  /\b(?:context_length_exceeded|invalid_api_key|unauthorized|authentication_error|permission_denied|model_not_found|overloaded|server_error|internal_error|service_unavailable|timeout|request_timeout|vector_store_timeout|invalid_function_parameters|tool_use_id|401|403|429|500|502|503|504)\b|maximum context length|too many tokens|prompt is too long|max_(?:tokens|output_tokens|completion_tokens)|rate[_ ]limit|quota|function\.parameters|invalid (?:tool |function )?schema/i;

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
  extraBlocked?: ReadonlySet<string>,
  includedImageIds: string[] = [],
): { context: TranscriptContext; allowed: Set<string>; includedImageIds: string[] } {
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
    if (typeof block.data !== "string") {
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
  return { context: messages ? { ...context, messages } : context, allowed, includedImageIds };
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

/** The top-level fields a failed response set, by name, for the log line (values may hold user content). */
function failedResponseFieldNames(event: unknown): string[] {
  const response = (event as { response?: unknown } | null)?.response;
  if (!response || typeof response !== "object") return [];
  return ["id", "status", "output", "error", "incomplete_details", "content_filters", "usage", "instructions", "input"]
    .filter(key => {
      const value = (response as Record<string, unknown>)[key];
      return value != null && !(Array.isArray(value) && value.length === 0);
    });
}

// MONEY: V2-L32, V2-L40. Failure or cancellation can interrupt pi-ai's Responses usage parser.
// Match that parser: cached input and reasoning are subsets of input and output respectively.
function restoreFailedUsage(message: AssistantMessage, event: unknown, model: Model<Api>): void {
  const response = (event as { response?: { usage?: {
    input_tokens?: number; output_tokens?: number;
    input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
    output_tokens_details?: { reasoning_tokens?: number };
  } } }).response;
  const raw = response?.usage;
  if (!raw || hasReportedUsage(message)) return;
  const tokens = (n?: number) => n && Number.isSafeInteger(n) && n > 0 ? n : 0;
  const input = tokens(raw.input_tokens);
  const output = tokens(raw.output_tokens);
  const cacheRead = Math.min(input, tokens(raw.input_tokens_details?.cached_tokens));
  const cacheWrite = Math.min(input - cacheRead, tokens(raw.input_tokens_details?.cache_write_tokens));
  if (!input && !output) return;
  message.usage = {
    input: input - cacheRead - cacheWrite, output, cacheRead, cacheWrite,
    reasoning: Math.min(output, tokens(raw.output_tokens_details?.reasoning_tokens)),
    totalTokens: input + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  calculateCost(model, message.usage);
}

export function estimateContextInputTokens(context: TranscriptContext): number {
  let chars = 0;
  for (const message of context.messages) {
    if (message.role === "system") {
      if (message.toolsAdded) chars += JSON.stringify(message.toolsAdded).length;
      if (message.sections) for (const section of Object.values(message.sections)) chars += section?.length ?? 0;
    }
    if (typeof message.content === "string") chars += message.content.length;
    else for (const part of message.content ?? []) {
      if (part.type === "image") chars += 4_000;
      else if (part.type === "text") chars += part.text.length;
      else if (part.type === "thinking") chars += part.thinking.length;
      else if (part.type === "toolCall") chars += part.name.length + JSON.stringify(part.arguments).length;
    }
  }
  return Math.ceil(chars / 4);
}

// MONEY: keep provider counts when present. A cut stream can lack its entire terminal usage chunk.
export function applyEstimatedStreamUsage(
  msg: AssistantMessage, estOutputTokens: number, context: TranscriptContext, model: Model<Api>, fallbackResponseId?: string,
): void {
  msg.responseId ||= fallbackResponseId;
  if (estOutputTokens <= 0 || (msg.usage?.output ?? 0) !== 0) return;
  const { input = 0, cacheRead = 0, cacheWrite = 0 } = msg.usage ?? {};
  const totalIn = input + cacheRead + cacheWrite;
  const estInput = totalIn === 0 ? estimateContextInputTokens(context) : input;
  msg.usage = {
    ...msg.usage, input: estInput, cacheRead, cacheWrite, output: estOutputTokens,
    totalTokens: estInput + cacheRead + cacheWrite + estOutputTokens,
    cost: msg.usage?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  (msg.usage as RetriedUsage).estimated = true;
  if (model.provider !== "openrouter" && model.provider !== "mock") calculateCost(model, msg.usage);
}

function streamTimers(limits: RunStreamLimitsSnapshot | null | undefined, controller: AbortController, waitAbort: AbortController) {
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let durationTimer: ReturnType<typeof setTimeout> | undefined;
  type Reason = "idle" | "duration" | "no_output";
  let trip: { reason: Reason; seconds: number; message: string } | undefined;
  const stall = (reason: Reason, seconds: number) => {
    if (controller.signal.aborted) return;
    const detail = reason === "idle" ? `Model stream stalled without activity for ${seconds}s`
      : reason === "no_output" ? `Model stream stalled without output for ${seconds}s`
      : `Single model turn exceeded ${seconds}s stream limit`;
    trip = { reason, seconds, message: guardMessage(`${MODEL_STREAM_STALLED_PREFIX} ${detail}`) };
    controller.abort(new Error(trip.message));
    waitAbort.abort(controller.signal.reason);
  };
  const idle = limits?.streamIdleTimeoutSeconds;
  const duration = limits?.maxTurnDurationSeconds;
  const resetIdle = () => {
    if (!idle || controller.signal.aborted) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => stall("idle", idle), idle * 1000);
  };
  // V2-L58. Pings reset idle but cannot keep a stream alive forever. Only output
  // counted by RunawayOutputGuard buys more time. An explicit deadline never moves.
  const noOutput = !duration && idle ? Math.max(600, idle) : 0;
  const resetOutput = () => {
    if (!noOutput || controller.signal.aborted) return;
    clearTimeout(durationTimer);
    durationTimer = setTimeout(() => stall("no_output", noOutput), noOutput * 1000);
  };
  resetIdle();
  if (duration) durationTimer = setTimeout(() => stall("duration", duration), duration * 1000);
  else resetOutput();
  return {
    resetIdle, resetOutput,
    get trip() { return trip; },
    clear() { clearTimeout(idleTimer); clearTimeout(durationTimer); },
  };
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
    options?: ApiStreamOptions<Api> | SimpleStreamOptions,
    extraBlocked?: ReadonlySet<string>,
    includedImageIds?: string[],
  ): Promise<{
    model: Model<Api>;
    context: TranscriptContext;
    customBash?: boolean;
    options: ApiStreamOptions<Api> | SimpleStreamOptions;
    includedImageIds: string[];
  }> => {
    options?.signal?.throwIfAborted();
    // Last line of defence for every caller (agent turns, compaction, decisions, stateless runs, any fallback a
    // caller listed): a request to a model its provider retired is never made, and nothing is sent in its place.
    assertModelNotRetired(`${model.provider}/${model.id}`);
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
              payload && typeof payload === "object"
                ? { ...(payload as Record<string, unknown>), model: deploymentName }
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
    const prepared = prepareRequestImages(nextModel, context, imageStorage, extraBlocked, includedImageIds);
    const useCodexSse = prepared.allowed.size > 0 && nextModel.api === "openai-codex-responses";
    if (imageStorage.mediaBucket && prepared.allowed.size > 0) {
      const transport = streamingFetch(customFetch ?? baseFetch, imageStorage.mediaBucket, {
        allowReference: (reference) => prepared.allowed.has(JSON.stringify(reference)),
      });
      // Codex's WebSocket transport bypasses custom fetch.
      customFetch = imageRequestFetch(transport, useCodexSse);
    }

    return {
      ...responsesCodeTools(nextModel, prepared.context),
      includedImageIds: prepared.includedImageIds,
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

  const runWithRetries = (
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
      const logError = (errMsg: string, willRetry: boolean) => {
        console.warn(JSON.stringify({
          event: "model_stream_error",
          tenantId: imageStorage.tenantId,
          model: `${model.provider}/${model.id}`,
          includedImages: included.length,
          willRetry,
          error: scrubProviderError(errMsg),
        }));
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
            model: `${model.provider}/${model.id}`,
            errorCode: "model_error",
            errorSummary,
            definitionSlug: imageStorage.definitionSlug,
            billingMode: imageStorage.getBillingMode?.(),
            imageCount: event === "poisoned_image_quarantined" ? included.length : attemptIncluded.length,
          });
        } catch {}
      };

      // One retry at "low" when the provider refuses reasoning off (see isReasoningRequiredError). It happens only
      // before any output streamed. Usually the refusal is unmetered.
      let reasoningRetried = false;
      let reasoningRetryError: string | undefined;
      let originRetries = 0;
      let repetitionRetries = 0;
      let blankRetried = false;
      // MONEY: usage a refused attempt reported (an image the provider's filter rejected after reading the request)
      // rides on the response that ends the call, so the billing hook meters both attempts, once (#1441).
      let carried: AssistantMessage | undefined;
      const attempts: ReturnType<typeof receipt>[] = [];
      const withCarried = (...messages: Array<AssistantMessage | undefined>) => {
        if (!attempts.length) return;
        for (const msg of new Set(messages)) {
          if (!msg) continue;
          const usage: RetriedUsage = carried ? addUsage(msg.usage, carried.usage) : { ...msg.usage };
          usage.attempts = [...attempts, receipt(msg)];
          if (usage.attempts.some(a => (a.usage as RetriedUsage).estimated)) usage.estimated = true;
          if (carried && model.provider === "openrouter") {
            const id = `${model.provider}/${model.id}`;
            usage.imageRetryCost = combinedCost(responseCost(id, carried), responseCost(id, msg));
            usage.cost.total = usage.imageRetryCost.costUsd;
          }
          msg.usage = usage;
        }
        attempts.length = 0;
        carried = undefined;
      };
      let attemptModel = model;
      let attemptOptions = options;
      const callerSignal = options?.signal;
      const generation = takeGeneration(callerSignal);
      const taskId = generation?.taskId;
      let onOutput = generation?.onOutput;
      const observeOutput = (message: AssistantMessage) => {
        if (onOutput && !callerSignal?.aborted && hasModelOutput(message)) {
          onOutput();
          onOutput = undefined;
        }
      };
      let abortSettlement: PromiseWithResolvers<void> | undefined;
      // MONEY: register synchronously with the abort, before the stream reader resumes to meter its partial response.
      const registerAbort = () => {
        if (abortSettlement || !imageStorage.onAbortSettling) return;
        abortSettlement = Promise.withResolvers<void>();
        imageStorage.onAbortSettling(abortSettlement.promise);
      };
      let pendingBlank: ReturnType<typeof blankDecision> | undefined;
      let skip = "claim_failed";
      const finishBlank = (outcome: string) => {
        pendingBlank?.(outcome);
        pendingBlank = undefined;
      };
      let callAttempt = 0;
      try {
        if (callerSignal?.aborted) registerAbort();
        else callerSignal?.addEventListener("abort", registerAbort, { once: true });
        for (let attempt = 0; attempt < 2; ) {
          callAttempt++;
          const attemptStartedAt = Date.now();
          attemptIncluded = attempt === 0 ? included : [];
          let failure: Extract<AssistantMessageEvent, { type: "error" }> | undefined;
          let done: Extract<AssistantMessageEvent, { type: "done" }> | undefined;
          let finalMsg: AssistantMessage | undefined;
          let failedResponseEvent: unknown;
          let repetition: RunawayTrip | undefined;
          let partialTimer: ReturnType<typeof setTimeout> | undefined;
          let chatRefusal = false;
          let retryBlank = false;
          const evidence = new BlankStopEvidence();
          const callerStreamEvent = attemptOptions?.onProviderStreamEvent;
          const turnAbort = new AbortController();
          // Cancel the transport now, but drain queued provider errors and usage before abandoning the iterator.
          const waitAbort = new AbortController();
          let callerAbortTimer: ReturnType<typeof setTimeout> | undefined;
          const onCallerAbort = () => {
            turnAbort.abort(callerSignal?.reason);
            callerAbortTimer ??= setTimeout(() => waitAbort.abort(callerSignal?.reason), 0);
          };
          if (callerSignal) {
            if (callerSignal.aborted) turnAbort.abort(callerSignal.reason);
            else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
          }
          let streamResponseId: string | undefined;
          let lastPartial: AssistantMessage | undefined;
          let adaptedContext = context;
          const limits = imageStorage.getRunStreamLimits?.();
          const textOnly = (blankRetried || (taskId !== undefined && limits?.blankRetryTask === taskId)) &&
            (limits?.toolsRan || context.messages.slice(context.messages.findLastIndex(m => m.role === "user") + 1)
              .some(m => m.role === "toolResult"));
          const runawayGuard = new RunawayOutputGuard({
            maxTurnOutputTokens: limits?.maxTurnOutputTokens,
            maxRunOutputTokens: limits?.maxOutputTokens,
            priorRunOutputTokens: limits?.priorRunOutputTokens,
            spendLimitUsd: limits?.spendLimitUsd,
            priorRunSpendUsd: limits?.priorRunSpendUsd,
            outputUsdPerMillionTokens: limits?.spendLimitUsd == null ? null
              : estimateModelOutputPricePerMillion(`${attemptModel.provider}/${attemptModel.id}`, attemptModel),
            maxOutputTokens: maxTurnOutputTokens(attemptModel.maxTokens, attemptOptions?.maxTokens),
          });
          const timers = streamTimers(limits, turnAbort, waitAbort);
          const observedOptions = {
            ...(attemptOptions ?? {}),
            signal: turnAbort.signal,
            onProviderStreamEvent: async (data: unknown, eventModel: Model<Api>) => {
              timers.resetIdle();
              evidence.observe(data);
              const raw = data as { id?: unknown; response?: { id?: unknown } } | null;
              const id = raw?.response?.id ?? raw?.id;
              if (typeof id === "string" && id) streamResponseId = id;
              const type = (data as { type?: unknown } | null)?.type;
              if (type === "response.failed" || type === "response.incomplete" || type === "response.completed") failedResponseEvent = data;
              // Chat deltas can carry a refusal outside content, which pi-ai otherwise ignores.
              if (eventModel.api === "openai-completions") {
                const choice = (data as { choices?: Array<{ delta?: { refusal?: unknown } }> } | null)?.choices?.[0];
                if (choice?.delta?.refusal) chatRefusal = true;
              }
              await callerStreamEvent?.(data, eventModel);
            },
          } as typeof attemptOptions;
          try {
            const seenToolCalls = new Set<string>();
            turnAbort.signal.throwIfAborted();
            const adapted = await untilAborted(adapt(
              attemptModel, textOnly ? {
                ...context,
                messages: context.messages.map(m => m.role === "system"
                  ? { ...m, toolsAdded: undefined, toolsRemoved: undefined } : m),
              } : context, observedOptions,
              attempt === 0 ? undefined : new Set(included),
              attemptIncluded,
            ), turnAbort.signal);
            adaptedContext = adapted.context;
            const inner = mode === "stream"
              ? streams.stream(adapted.model, adapted.context, adapted.options as ApiStreamOptions<Api>)
              : streams.streamSimple(adapted.model, adapted.context, adapted.options as SimpleStreamOptions);
            if (pendingBlank) finishBlank("claimed_and_resent");
            // A provider may leave its iterator pending even after aborting the transport.
            const iterator = inner[Symbol.asyncIterator]();
            for (;;) {
              waitAbort.signal.throwIfAborted();
              const next = await untilAborted(iterator.next(), waitAbort.signal);
              if (next.done) break;
              const ev = next.value;
              timers.resetIdle();
              if ("partial" in ev) {
                lastPartial = ev.partial;
                if (onOutput) observeOutput(lastPartial);
              }
              if (ev.type === "error") {
                observeOutput(ev.error);
                failure = ev;
                break;
              }
              if (ev.type === "done") {
                done = ev;
                finalMsg = ev.message;
                break;
              }
              const trip = runawayGuard.observe(ev);
              if ("delta" in ev && ev.delta.length) timers.resetOutput();
              if (trip) {
                turnAbort.abort(new Error(trip.message));
                // Give queued terminal usage a turn to arrive even if the transport never settles.
                callerAbortTimer ??= setTimeout(() => waitAbort.abort(), 0);
                const terminal = await untilAborted(inner.result(), waitAbort.signal).catch(() => undefined);
                if (terminal && hasReportedUsage(terminal)) lastPartial = terminal;
                console.warn(JSON.stringify({
                  event: "runaway_output_stopped",
                  tenantId: imageStorage.tenantId,
                  model: `${model.provider}/${model.id}`,
                  kind: trip.kind,
                  channel: trip.channel,
                  estimatedOutputTokens: trip.estimatedOutputTokens,
                  maxOutputTokens: trip.maxOutputTokens,
                  ...(trip.repetition ? { repetition: trip.repetition } : {}),
                }));
                failure = errorEvent(new Error(trip.message));
                if (trip.kind === "repetition_loop") repetition = trip;
                break;
              }
              if (
                ev.type === "toolcall_start" || ev.type === "toolcall_delta" || ev.type === "toolcall_end"
              ) {
                if (adapted.customBash && ev.type === "toolcall_end") restoreBashTimeout(ev.toolCall);
                if (!textOnly && imageStorage.onToolCallStart) {
                  const toolName =
                    ev.type === "toolcall_end"
                      ? ev.toolCall?.name
                      : (() => {
                          const block = ev.partial?.content?.[ev.contentIndex];
                          return block && block.type === "toolCall" ? block.name : undefined;
                        })();
                  if (toolName && !seenToolCalls.has(toolName)) {
                    seenToolCalls.add(toolName);
                    try {
                      imageStorage.onToolCallStart(toolName);
                    } catch {
                      // An observer must never interrupt model streaming.
                    }
                  }
                }
              }
              if (
                ev.type === "text_delta" || ev.type === "thinking_delta" ||
                ev.type === "toolcall_start" || ev.type === "toolcall_delta" || ev.type === "toolcall_end"
              ) {
                emittedOutput = true;
                flushHeld();
              }
              // Pi converts its last live partial to an assistant entry on interruption. Keep it out of
              // that document entirely. Only the run's live subscribers need the provisional text.
              if (taskId !== undefined && imageStorage.onPartial) {
                partialTimer ??= setTimeout(() => {
                  partialTimer = undefined;
                  if (lastPartial && !turnAbort.signal.aborted) imageStorage.onPartial!(taskId, lastPartial);
                }, 250);
                continue;
              }
              // Hold the preamble (start) until output arrives, so a retried request emits it once.
              if (!emittedOutput) {
                held.push(ev);
              } else {
                out.push(ev);
              }
            }
            if (!failure) {
              finalMsg ??= await untilAborted(inner.result(), waitAbort.signal);
              observeOutput(finalMsg);
              // Some providers send the whole command in the final item without argument deltas.
              for (const part of finalMsg.stopReason === "toolUse" ? finalMsg.content : []) {
                if (part.type !== "toolCall" || part.name !== "bash" || typeof part.arguments?.command !== "string") continue;
                const match = repeatedBashCommand(part.arguments.command);
                if (match) {
                  repetition = runawayGuard.repetition("toolcall", match);
                  repetition.estimatedOutputTokens = Math.max(repetition.estimatedOutputTokens, Math.ceil(part.arguments.command.length / 4));
                  lastPartial = finalMsg;
                  failure = errorEvent(new Error(repetition.message));
                  break;
                }
              }
            }
            if (!failure && finalMsg) {
              // V2-L104. Both tool-answer recovery and retry require a verified natural stop.
              const blank = isBlankStop(finalMsg);
              const veto = blank && (chatRefusal ? "chat_refusal" : evidence.veto(finalMsg) ??
                (turnAbort.signal.aborted ? "turn_aborted" : undefined));
              const cleanBlank = blank && !veto;
              const prior = cleanBlank ? answerAfterTools(context.messages) : undefined;
              let detail = chatRefusal ? "Provider content_filter: the model refused the request." : invalidTurn(finalMsg, prior);
              retryBlank = cleanBlank && detail === EMPTY_STOP_ERROR && !blankRetried;
              if (!detail && textOnly && finalMsg.content.some(part => part.type === "toolCall")) {
                detail = EMPTY_STOP_ERROR;
              }
              if (blank || detail === EMPTY_STOP_ERROR) {
                let available = prior !== undefined;
                // Observe availability even when policy forbids using the prior answer.
                if (veto) {
                  try { available = answerAfterTools(context.messages) !== undefined; } catch {}
                }
                pendingBlank = blankDecision(imageStorage, `${model.provider}/${model.id}`, finalMsg, available, {
                  evidence, attempt: callAttempt, retry: blankRetried || (taskId !== undefined && limits?.blankRetryTask === taskId),
                });
                if (!retryBlank) finishBlank(prior !== undefined ? "recovered_prior_answer"
                  : "skipped:" + (veto || (blank ? "second_blank" : "text_only_tool_call")));
              }
              if (detail) {
                // Fail before pi commits the answer or a successful retry quarantines images. Keep usage.
                const content = finalMsg.content.filter((part) => part.type !== "toolCall");
                failure = { type: "error", reason: "error", error: { ...finalMsg, content, stopReason: "error", errorMessage: detail } };
              } else if (finalMsg.stopReason === "error" || finalMsg.stopReason === "aborted") {
                failure = { type: "error", reason: finalMsg.stopReason, error: finalMsg };
              }
            }
          } catch (err) {
            if (pendingBlank && skip === "dispatch_failed") finishBlank(callerSignal?.aborted ? "skipped:caller_aborted" : "skipped:dispatch_failed");
            failure = errorEvent(err);
          } finally {
            clearTimeout(partialTimer);
            clearTimeout(callerAbortTimer);
            timers.clear();
            callerSignal?.removeEventListener("abort", onCallerAbort);
          }

          const stall = timers.trip;
          if (retryBlank && stall) finishBlank("skipped:stall");
          if (stall && !callerSignal?.aborted) {
            failure ??= errorEvent(new Error(stall.message));
            failure.reason = "error";
            failure.error.stopReason = "error";
            failure.error.errorMessage = stall.message;
            failure.error.content = lastPartial?.content ?? failure.error.content ?? [];
            console.warn(JSON.stringify({
              event: "model_stream_stalled", tenantId: imageStorage.tenantId,
              model: `${model.provider}/${model.id}`, reason: stall.reason, seconds: stall.seconds,
            }));
          }
          if (failure && failedResponseEvent !== undefined) restoreFailedUsage(failure.error, failedResponseEvent, attemptModel);
          // Pi maps incomplete.max_output_tokens to length. Don't continue a
          // refusal, even when the provider also reported an output limit.
          const terminal = failure?.error ?? finalMsg;
          if (failedResponseEvent && !turnAbort.signal.aborted &&
              (terminal?.stopReason === "error" || terminal?.stopReason === "length")) {
            const detail = formatResponseFailure(failedResponseEvent, terminal);
            if (detail) failure = { type: "error", reason: "error", error: { ...terminal, stopReason: "error", errorMessage: detail } };
            if (detail?.startsWith(NO_ERROR_DETAILS)) console.warn(JSON.stringify({
              event: "model_response_failed_without_error",
              tenantId: imageStorage.tenantId,
              model: `${model.provider}/${model.id}`,
              fields: failedResponseFieldNames(failedResponseEvent),
            }));
          }
          if (failure) {
            if (!hasReportedUsage(failure.error) && lastPartial && hasReportedUsage(lastPartial)) {
              failure.error.usage = lastPartial.usage;
            }
            applyEstimatedStreamUsage(failure.error, repetition?.estimatedOutputTokens ?? runawayGuard.estimatedOutputTokens, adaptedContext, attemptModel,
              lastPartial?.responseId || streamResponseId);
            if (repetition || (retryBlank && !stall)) {
              if (taskId !== undefined) imageStorage.onPartial?.(taskId, null);
              // V2-L40, V2-L104. Two fresh samples for repetition, one for a clean blank.
              // Only a run with a meter may discard a billable response.
              const claim = () => {
                if (!imageStorage.claimBlankRetry) { skip = "no_claim"; return false; }
                skip = "claim_failed";
                const claimed = imageStorage.claimBlankRetry(taskId, reason => { skip = reason; });
                if (!claimed && skip === "claim_failed") skip = "claim_denied";
                return claimed;
              };
              if (limits && (taskId !== undefined || !imageStorage.onPartial) && imageStorage.onAbortedUsage &&
                  !callerSignal?.aborted && (repetition ? repetitionRetries < 2 : claim())) {
                skip = "discard_failed";
                withCarried(failure.error);
                await imageStorage.onAbortedUsage(failure.error, true);
                callerSignal?.throwIfAborted();
                skip = "funds_check_failed";
                if (!repetition) await imageStorage.checkRetryFunds?.();
                callerSignal?.throwIfAborted();
                skip = "run_ended";
                const now = imageStorage.getRunStreamLimits?.();
                if (!now) throw new Error("Run ended during model retry");
                skip = "balance_exhausted";
                if (now.balanceExhausted) throw new Error("insufficient_credits: Tenant balance exhausted during stateless run");
                skip = "spend_limit";
                if (now.spendLimitUsd !== null && now.priorRunSpendUsd >= now.spendLimitUsd) {
                  throw new Error(guardMessage(`spend_limit_exceeded: Run spend limit exceeded ($${now.priorRunSpendUsd} >= $${now.spendLimitUsd})`));
                }
                skip = "output_limit";
                if (now.maxOutputTokens !== null && now.priorRunOutputTokens >= now.maxOutputTokens) {
                  throw new Error(guardMessage(`output_limit_exceeded: Run output limit reached (${now.priorRunOutputTokens} >= ${now.maxOutputTokens} tokens)`));
                }
                if (repetition) {
                  repetitionRetries++;
                  imageStorage.onRunawayRetry?.({ attempt: repetitionRetries + 1, channel: repetition.channel, reason: repetition.message });
                } else {
                  blankRetried = true;
                  skip = "dispatch_failed";
                }
                held.length = 0;
                attemptIncluded.length = 0;
                emittedOutput = false;
                continue;
              }
              if (pendingBlank) {
                finishBlank("skipped:" + (!limits ? "no_limits" : taskId === undefined && imageStorage.onPartial ? "no_bound_task"
                  : !imageStorage.onAbortedUsage ? "no_meter" : callerSignal?.aborted ? "caller_aborted" : skip));
              }
            }
            const guarded = classifyStreamGuardError(failure.error.errorMessage);
            if (!guarded && failure.error.rawStopReason === "refusal") {
              failure.error.errorMessage = "Provider content_filter: " + (failure.error.errorMessage || "refusal");
            }
            const errMsg = failure.error.errorMessage ?? "";
            const aborted = options?.signal?.aborted || failure.reason === "aborted" ||
              failure.error.stopReason === "aborted";
            const requested = (attemptOptions as SimpleStreamOptions | undefined)?.reasoning;
            // Both views see the same attempts. Only a metered failure adds to the final bill.
            const rejected = failure.error;
            const metered = hasReportedUsage(rejected) || (model.provider === "openrouter" && !!rejected.responseId);
            const canCarry = !metered || !carried;
            const recordRetry = (reason: ModelRetryAttemptEvent["reason"]) => {
              attempts.push(receipt(rejected, attemptStartedAt));
              if (metered) carried = rejected;
              const u = rejected.usage;
              const retryCost = hasReportedUsage(rejected) ? (u?.cost?.total ?? 0) : 0;
              imageStorage.onModelRetryAttempt?.({
                reason,
                provider: attemptModel.provider,
                model: attemptModel.id,
                attempt: callAttempt,
                startedAt: attemptStartedAt,
                endedAt: Date.now(),
                errorMessage: errMsg,
                errorCode: reason === "reasoning_required" ? reason : "model_error",
                inputTokens: u?.input ?? 0,
                outputTokens: u?.output ?? 0,
                cacheReadTokens: u?.cacheRead ?? 0,
                cacheWriteTokens: u?.cacheWrite ?? 0,
                costUsd: retryCost,
                costEstimateUsd: retryCost,
                costStatus: retryCost > 0 ? (attemptModel.provider === "openrouter" ? "estimated" : "billed") : "free",
              });
            };
            if (
              // Only a level that was never set: a reasoning model with no level already runs at "low"
              // (agentThinkingLevel), so no `reasoning` on a reasoning model means an explicit "off", which is
              // never overridden (the run fails with reasoning_required).
              !guarded && mode === "streamSimple" && !reasoningRetried && !emittedOutput && !aborted &&
              requested === undefined && !attemptModel.reasoning && isReasoningRequiredError(errMsg) && canCarry
            ) {
              reasoningRetried = true;
              reasoningRetryError = errMsg;
              attemptModel = { ...attemptModel, reasoning: true };
              attemptOptions = { ...(attemptOptions ?? {}), reasoning: "low" } as SimpleStreamOptions;
              held.length = 0;
              console.warn(JSON.stringify({
                event: "model_reasoning_retry",
                tenantId: imageStorage.tenantId,
                model: `${model.provider}/${model.id}`,
                error: scrubProviderError(errMsg),
              }));
              recordModelAnalytics("model_reasoning_retry", errMsg);
              recordRetry("reasoning_required");
              continue;
            }
            if (
              !guarded && !emittedOutput && !aborted && originRetries < ORIGIN_UNREACHABLE_RETRIES &&
              isOriginUnreachableError(errMsg) && canCarry
            ) {
              // Same model, same provider, same request: it never reached the model, so this is billed once.
              const delayMs = ORIGIN_UNREACHABLE_BASE_DELAY_MS * 2 ** originRetries;
              originRetries++;
              logError(errMsg, true);
              recordRetry("origin_unreachable");
              held.length = 0;
              attemptIncluded.length = 0;
              await sleep(delayMs, options?.signal);
              continue;
            }
            const willRetry = !(finalMsg && isBlankStop(finalMsg)) && !guarded && canCarry && attempt === 0 && Boolean(imageStorage.blockedImages) &&
              included.length > 0 && !emittedOutput && !aborted && isRetryableWithoutImagesError(errMsg);
            if (!aborted) logError(errMsg, willRetry);
            if (willRetry) {
              recordRetry("poisoned_image");
              retryReason = errMsg;
              held.length = 0;
              attempt++;
              continue;
            }
            if (attempt === 1 && !aborted) {
              console.warn(JSON.stringify({
                event: "poisoned_image_retry_also_failed",
                tenantId: imageStorage.tenantId,
                model: `${model.provider}/${model.id}`,
                includedImages: included.length,
                error: scrubProviderError(errMsg),
              }));
            }
            withCarried(failure.error);
            // MONEY: only caller abort skips pi-durable's afterResponse hook.
            if (callerSignal?.aborted && (hasReportedUsage(failure.error) ||
                (attemptModel.provider === "openrouter" && failure.error.responseId))) {
              await imageStorage.onAbortedUsage?.(failure.error);
            }
            flushHeld();
            out.push(failure);
            out.end(failure.error);
            return;
          }

          // Partial output is not proof: a retry that subsequently fails must not quarantine images.
          if (retryReason !== undefined && (done || emittedOutput) && !options?.signal?.aborted) {
            imageStorage.blockedImages!.block(included, retryReason);
            console.warn(JSON.stringify({
              event: "poisoned_images_quarantined",
              tenantId: imageStorage.tenantId,
              model: `${model.provider}/${model.id}`,
              count: included.length,
              error: scrubProviderError(retryReason, 240),
            }));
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
        withCarried(failure.error);
        flushHeld();
        out.push(failure);
        out.end(failure.error);
      } finally {
        if (pendingBlank) finishBlank("skipped:" + (callerSignal?.aborted ? "caller_aborted" : skip));
        callerSignal?.removeEventListener("abort", registerAbort);
        abortSettlement?.resolve();
      }
    })();
    return out;
  };

  // A response the length guard continued (thinking only, stopped at max_tokens) is never sent upstream again: it holds
  // nothing usable, up to max_tokens of input, and replayed under the continuation it was refused (length-guard.ts).
  // A structured-output finalization/correction turn drops tools and flattens tool history so providers accept the
  // tools-free request with `response_format` attached (structured-output.ts).
  const prepareContext = (context: TranscriptContext): TranscriptContext => {
    const messages = withoutContinuedLengthStops(context.messages);
    const cleaned = messages === context.messages ? context : ({ ...context, messages: [...messages] } as TranscriptContext);
    return stripToolsForStructuredOutput(cleaned);
  };

  return {
    stream: (model, context, options) => runWithRetries("stream", model, prepareContext(context), options),
    streamSimple: (model, rawContext, options) => {
      const context = prepareContext(rawContext);
      // A request answering an output limit continuation thinks less, to leave room under max_tokens (length-guard.ts).
      const reasoning = continuationReasoning(context.messages, options?.reasoning);
      return runWithRetries(
        "streamSimple", model, context,
        reasoning === options?.reasoning ? options : { ...options, reasoning: reasoning as SimpleStreamOptions["reasoning"] },
      );
    },
  };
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

export interface BuildPiModelsOptions extends StreamHooks {
  /** A request left images out: agent runs record a visible run_warning. */
  onImagesOmitted?: (reasons: string[]) => void;
  /** Called once per tool name as soon as a model stream starts emitting a tool call. */
  onToolCallStart?: (toolName: string) => void;
  /** Called before an inner retry in runWithRetries repeats a failed request. */
  onModelRetryAttempt?: (event: ModelRetryAttemptEvent) => void;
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
  getMockCallableTools?: () => readonly { name: string }[];
  /** Optional synthetic cost per mock model call (for spend-limit testing). */
  mockCostPerCallUsd?: number;
  /** Persistent per-agent quarantine store for images rejected by provider content/format policies. */
  blockedImages?: BlockedImagesStore;
  /** Optional binding and context for model error and image quarantine analytics. */
  analytics?: AnalyticsTarget;
  agentId?: string;
  definitionSlug?: string;
  getRunId?: () => string | undefined;
  getBillingMode?: () => "byok" | "platform" | "";
}

export async function buildPiModels(options: BuildPiModelsOptions): Promise<MutableModels & {
  usesTenantKey(provider: string, modelId: string): Promise<boolean>;
}> {
  const { env, tenantId } = options;
  const imageStorage: RequestImageStorage = {
    tenantId,
    mediaBucket: env.MEDIA_BUCKET,
    analytics: options.analytics ?? env,
    agentId: options.agentId,
    definitionSlug: options.definitionSlug,
    getRunId: options.getRunId,
    getActiveRunId: options.getActiveRunId,
    getRunStreamLimits: options.getRunStreamLimits,
    onAbortSettling: options.onAbortSettling,
    onAbortedUsage: options.onAbortedUsage,
    claimBlankRetry: options.claimBlankRetry,
    checkRetryFunds: options.checkRetryFunds,
    onRunawayRetry: options.onRunawayRetry,
    onPartial: options.onPartial,
    getBillingMode: options.getBillingMode,
    ...(options.blockedImages ? { blockedImages: options.blockedImages } : {}),
    ...(options.onImagesOmitted ? { onImagesOmitted: options.onImagesOmitted } : {}),
    ...(options.onToolCallStart ? { onToolCallStart: options.onToolCallStart } : {}),
    ...(options.onModelRetryAttempt ? { onModelRetryAttempt: options.onModelRetryAttempt } : {}),
  };
  const normScope = options.keyScope?.trim() || null;
  const prefetched = options.prefetchedCredentials ?? {};
  // Check dated and bare ids even when Pi has already dropped them.
  assertModelNotRetired(options.rawModel, env);
  const requestedRef = options.rawModel ? parsePiModelRef(options.rawModel, env) : null;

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
    const promise = (async () => {
      for (const key of PROVIDER_SECRET_ALIASES[provider] ?? [provider]) {
        const secret = await lookupSecret(key, normScope);
        if (secret) return secret;
      }
      return null;
    })();
    secretCache.set(provider, promise);
    return promise;
  };

  const eagerSecret = async (provider: string): Promise<ProviderCredentials | null> => {
    const keys = PROVIDER_SECRET_ALIASES[provider] ?? [provider];
    if (
      requestedRef?.provider === provider ||
      keys.some((k) => Object.prototype.hasOwnProperty.call(prefetched, k))
    ) {
      return getSecret(provider);
    }
    return null;
  };

  // Mock models are canned test output: refused on a production runtime (unless ALLOW_MOCK_MODELS=1).
  if (requestedRef?.provider === "mock") {
    await assertMockModelAllowed(env, `mock/${requestedRef.modelId}`, () => tenantStub(env, tenantId).mockModelsAllowed());
  }

  const models = createModels();

  // 1. Mock provider (only registered when mock is requested and allowed, or off-production/ALLOW_MOCK_MODELS=1)
  if (requestedRef?.provider === "mock" || !isProductionRuntime(env) || env.ALLOW_MOCK_MODELS === "1") {
    models.setProvider(
      createMockProvider({
        extraModelIds: requestedRef?.provider === "mock" ? [requestedRef.modelId] : [],
        getOutputSchema: options.getOutputSchema,
        mockCostPerCallUsd: options.mockCostPerCallUsd,
        getMockCallableTools: options.getMockCallableTools,
        onToolCallStart: options.onToolCallStart,
      }),
    );
  }

  // 2. Azure platform deployments and tenant deployments
  {
    const requestedAzureId = requestedRef?.provider === "azure" ? requestedRef.modelId : undefined;
    const azureByok =
      requestedAzureId && isUnscopedPlatformAzureModel(requestedAzureId, normScope)
        ? null
        : await eagerSecret("azure");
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
        requireKnownModel(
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
      api: {
        "azure-openai-responses": wrapStreamsWithOverrides(
          API_STREAMS["azure-openai-responses"]!,
          resolvePerAzureModel,
          imageStorage,
        ),
        "openai-responses": wrapStreamsWithOverrides(API_STREAMS["openai-responses"]!, resolvePerAzureModel, imageStorage),
        "openai-completions": wrapStreamsWithOverrides(
          API_STREAMS["openai-completions"]!,
          resolvePerAzureModel,
          imageStorage,
        ),
      },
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

  // 3-8. Core providers (OpenAI, Anthropic, Gemini, OpenRouter, Codex) + custom BYOK providers
  const resolveCreds = (
    providerId: string,
    fallbackBaseUrl: string,
    envKey?: string,
    baseUrlOverride?: string,
  ) => async () => {
    const byok = await getSecret(providerId);
    const apiKey = byok ? byok.apiKey || "" : normScope ? "" : envKey || "";
    const baseUrl = baseUrlOverride ?? (byok?.baseUrl || fallbackBaseUrl).replace(/\/+$/, "");
    return { byok, apiKey, baseUrl };
  };

  interface ProviderSpec {
    id: string;
    name?: string;
    authName?: string;
    envKey?: string;
    apis: readonly Api[];
    catalog?: Record<string, Model<Api>>;
    allowApiStyle?: boolean;
    allowHeaderAuth?: boolean;
    supportsAliases?: boolean;
    baseUrlOverride?: string;
    list?: Model<Api>[];
  }

  const registerProvider = async (spec: ProviderSpec) => {
    if (spec.id === "openrouter" && requestedRef?.provider === "openrouter") {
      await warmOpenRouterPrice(`openrouter/${requestedRef.modelId}`);
    }
    const defaults = OPENAI_COMPAT_DEFAULTS[spec.id];
    const fallbackBaseUrl = spec.baseUrlOverride ?? defaults?.baseUrl ?? "";
    const initialByok = spec.list ? null : await eagerSecret(spec.id);
    const defaultBaseUrl =
      spec.baseUrlOverride ?? (initialByok?.baseUrl || fallbackBaseUrl).replace(/\/+$/, "");
    const defaultApi: Api =
      spec.allowApiStyle !== false && initialByok?.apiStyle
        ? apiForStyle(initialByok.apiStyle)
        : (defaults?.api ?? spec.apis[0]!);

    let list = spec.list;
    if (!list) {
      list = spec.catalog
        ? Object.values(spec.catalog).map((m) => ({
            ...m,
            contextWindow: catalogContextWindow(spec.id, m.id, m.contextWindow),
            ...(spec.id === "gemini" ? { provider: "gemini" } : {}),
            ...(spec.allowApiStyle !== false && initialByok?.apiStyle ? { api: defaultApi } : {}),
            baseUrl: defaultBaseUrl,
          }))
        : v2ModelCatalog().filter((m) => m.provider === spec.id).map(
            (m) => buildFallbackModel(spec.id, m.modelId, defaultApi, defaultBaseUrl)!,
          );
      if (requestedRef?.provider === spec.id && !list.some((m) => m.id === requestedRef.modelId)) {
        list.push(
          requireKnownModel(
            buildFallbackModel(
              spec.id,
              requestedRef.modelId,
              defaultApi,
              defaultBaseUrl,
              initialByok?.models?.[requestedRef.modelId],
            ),
            spec.id,
            requestedRef.modelId,
          ),
        );
      }
    }

    const creds = resolveCreds(spec.id, fallbackBaseUrl, spec.envKey, spec.baseUrlOverride);
    const resolveOverride = async (model: Model<Api>) => {
      const { byok, apiKey, baseUrl } = await creds();
      const target = spec.supportsAliases !== false && byok?.modelAliases && Object.hasOwn(byok.modelAliases, model.id)
        ? byok.modelAliases[model.id]
        : undefined;
      // Old provider records can still name a retired upstream. Change the wire id only, preserving the key and alias.
      const retired = aliasTargetRetirement(spec.id, target);
      if (target && !retired && spec.id !== "azure") assertModelNotRetired(`${spec.id}/${target}`);
      return {
        apiKey,
        baseUrl,
        headers: byok?.headers,
        deploymentName: retired ? parsePiModelRef(retired.replacement).modelId : target,
      };
    };
    const streamFor = (api: Api) =>
      wrapStreamsWithOverrides(API_STREAMS[api] ?? API_STREAMS["openai-completions"]!, resolveOverride, imageStorage);
    const api =
      spec.apis.length === 1
        ? streamFor(spec.apis[0]!)
        : (Object.fromEntries(spec.apis.map((a) => [a, streamFor(a)])) as Partial<Record<Api, ProviderStreams>>);

    models.setProvider(
      createProvider({
        id: spec.id,
        name: spec.name ?? spec.id,
        baseUrl: defaultBaseUrl,
        auth: createLazyAuth(spec.authName ?? spec.id, async () => {
          const { byok, apiKey, baseUrl } = await creds();
          return {
            apiKey: apiKey || (spec.allowHeaderAuth !== false ? headerAuthPlaceholder(byok) : undefined),
            headers: byok?.headers,
            baseUrl,
          };
        }),
        models: list,
        api,
      }),
    );
  };

  const coreSpecs: ProviderSpec[] = [
    { id: "openai", name: "OpenAI", authName: "OpenAI API key", envKey: env.OPENAI_API_KEY, apis: ["openai-responses", "openai-completions"], catalog: OPENAI_MODELS },
    { id: "anthropic", name: "Anthropic", authName: "Anthropic API key", envKey: env.ANTHROPIC_API_KEY, apis: ["anthropic-messages", "openai-completions"], catalog: ANTHROPIC_MODELS },
    { id: "gemini", name: "Google Gemini", authName: "Gemini API key", envKey: env.GEMINI_API_KEY, apis: ["google-generative-ai", "openai-completions"], catalog: GOOGLE_MODELS },
    { id: "openrouter", name: "OpenRouter", authName: "OpenRouter API key", envKey: env.OPENROUTER_API_KEY, apis: ["openai-completions", "anthropic-messages"] },
    { id: "openai-codex", name: "OpenAI Codex", authName: "OpenAI Codex", apis: ["openai-codex-responses"], catalog: OPENAI_CODEX_MODELS, allowApiStyle: false, allowHeaderAuth: false, supportsAliases: false },
  ];
  for (const spec of coreSpecs) await registerProvider(spec);

  const coreProviders = new Set(["mock", "azure", ...coreSpecs.map((s) => s.id)]);
  const extraProviders = new Set<string>(Object.keys(prefetched));
  if (requestedRef && !coreProviders.has(requestedRef.provider)) {
    extraProviders.add(requestedRef.provider);
  }
  for (const providerId of extraProviders) {
    if (coreProviders.has(providerId)) continue;
    const byok = await getSecret(providerId);
    const defaults = OPENAI_COMPAT_DEFAULTS[providerId];
    if (!byok && !defaults) continue;
    const bedrockRuntime =
      providerId === "amazon-bedrock" && !byok?.apiStyle ? bedrockRuntimeAnthropicBaseUrl(byok?.baseUrl) : null;
    const api: Api = byok?.apiStyle
      ? apiForStyle(byok.apiStyle)
      : bedrockRuntime
        ? "anthropic-messages"
        : (defaults?.api ?? "openai-completions");
    const baseUrl = bedrockRuntime ?? (byok?.baseUrl || defaults?.baseUrl || "").replace(/\/+$/, "");

    const modelIds = new Set<string>();
    if (requestedRef?.provider === providerId) modelIds.add(requestedRef.modelId);
    for (const alias of Object.keys(byok?.modelAliases ?? {})) modelIds.add(alias);
    for (const cat of v2ModelCatalog()) {
      if (cat.provider === providerId) modelIds.add(cat.modelId);
    }

    // Catalogued and declared ids only; the requested id must be one of them.
    const list: Model<Api>[] = [...modelIds].flatMap((id) => {
      const built = buildFallbackModel(providerId, id, api, baseUrl, byok?.models?.[id]);
      if (!built && requestedRef?.provider === providerId && requestedRef.modelId === id) {
        requireKnownModel(built, providerId, id);
      }
      return built ? [built] : [];
    });
    await registerProvider({ id: providerId, apis: [api], baseUrlOverride: baseUrl, allowHeaderAuth: false, list });
  }

  return Object.assign(models, {
    async usesTenantKey(provider: string, modelId: string) {
      if (provider === "mock" || (provider === "azure" && isUnscopedPlatformAzureModel(modelId, normScope))) return false;
      return hasByokCredentials(await getSecret(provider));
    },
  });
}

// ---- `beforeProviderRequest` Hook (outputSchema, OpenRouter privacy) ----

export interface ProviderRequestHookOptions {
  recorded?: boolean;
  firstOutput?: () => (() => void) | undefined;
  /** Returns the active run's JSON Schema for structured output, if any. */
  getOutputSchema?: () => Record<string, unknown> | null | undefined;
}

export function createProviderRequestHook(
  options?: ProviderRequestHookOptions,
): NonNullable<GenerationHooks["beforeProviderRequest"]> {
  return ({ model, payload }) => {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return undefined;
    }

    let next = payload as Record<string, unknown>;
    let mutated = false;
    const ensureClone = () => {
      if (!mutated) {
        next = { ...next };
        mutated = true;
      }
    };

    // 1. Structured output schema injection (omitted while tools are in play so providers do not suppress tool calls;
    //    when tools are active and the yielded answer does not yet satisfy the schema, a final tools-free turn runs
    //    with structured output attached — see structured-output.ts and output-grader.ts).
    const outputSchema = options?.getOutputSchema?.();
    if (outputSchema && typeof outputSchema === "object" && !payloadHasTools(next)) {
      ensureClone();
      if (
        model.api === "azure-openai-responses" ||
        model.api === "openai-responses" ||
        model.api === "openai-codex-responses"
      ) {
        const existingText =
          next.text && typeof next.text === "object" && !Array.isArray(next.text)
            ? (next.text as Record<string, unknown>)
            : {};
        next.text = {
          ...existingText,
          format: {
            type: "json_schema",
            name: "structured_output",
            schema: outputSchema,
            strict: false,
          },
        };
      } else if (model.api === "openai-completions") {
        next.response_format = {
          type: "json_schema",
          json_schema: {
            name: "structured_output",
            schema: outputSchema,
            strict: false,
          },
        };
      } else if (model.api === "google-generative-ai") {
        if (next.config && typeof next.config === "object" && !Array.isArray(next.config)) {
          next.config = {
            ...(next.config as Record<string, unknown>),
            responseMimeType: "application/json",
            responseSchema: outputSchema,
          };
        } else {
          const existingConfig =
            next.generationConfig &&
            typeof next.generationConfig === "object" &&
            !Array.isArray(next.generationConfig)
              ? (next.generationConfig as Record<string, unknown>)
              : {};
          next.generationConfig = {
            ...existingConfig,
            responseMimeType: "application/json",
            responseSchema: outputSchema,
          };
        }
      }
    }

    // pi-ai clamps maxOutputTokens to the remaining context but Gemini 2.5's fixed thinkingBudget
    // stays at its level default (up to 32768). Only intervene when it can consume the entire reply.
    if (model.api === "google-generative-ai" && model.id.includes("2.5-")) {
      const config = next.config as { maxOutputTokens?: number; thinkingConfig?: { thinkingBudget?: number } } | undefined;
      const budget = config?.thinkingConfig?.thinkingBudget;
      const room = answerRoom(config?.maxOutputTokens ?? 0);
      // Stay within the budgets pi-ai uses even at minimal (512 for Flash Lite, 128 for Pro/Flash).
      const minimum = model.id.includes("2.5-flash-lite") ? 512 : 128;
      if (room && budget !== undefined && budget >= room.limit && room.reasoningCeiling >= minimum) {
        ensureClone();
        next.config = { ...config, thinkingConfig: { ...config?.thinkingConfig, thinkingBudget: room.reasoningCeiling } };
      }
    }

    // 2. OpenRouter zero-data-retention privacy flag
    if (model.provider === "openrouter") {
      ensureClone();
      if (options?.recorded) next.plugins = [{ id: "web", enabled: false }];
      const existingProvider =
        next.provider && typeof next.provider === "object" && !Array.isArray(next.provider)
          ? (next.provider as Record<string, unknown>)
          : {};
      next.provider = {
        ...existingProvider,
        data_collection: "deny",
      };
    }

    return mutated ? { payload: next } : undefined;
  };
}

export function createProviderRequestExtension(options?: ProviderRequestHookOptions): Extension {
  return defineExtension({
    name: "camelrun-provider-request",
    hooks: [
      hook(GenerationTask, {
        beforeRequest(_, api, context) {
          if (context.abortSignal) generationTasks.set(context.abortSignal, {
            taskId: api.taskId,
            onOutput: api.conversationId === ROOT_CONVERSATION_ID ? options?.firstOutput?.() : undefined,
          });
          return undefined;
        },
        beforeProviderRequest: createProviderRequestHook(options),
      }),
    ],
  });
}

// ---- Stateless Pi Model Streaming (`POST /v2/runs`, `POST /v2/decisions`, dreaming) ----

export interface StreamPiModelRequest {
  recorded?: boolean;
  thinkingLevel?: import("../types.ts").AgentConfig["thinkingLevel"];
  getRunStreamLimits?: StreamHooks["getRunStreamLimits"];
  onDiscard?: (usage: MeteredResponse) => Promise<void>;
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
  /** Known platform cost or informational BYOK cost. The caller bills 0 for BYOK. */
  costUsd: number;
  costSource?: CostSource;
  /** Read from OpenRouter afterwards: the caller owes it with owePendingModelCost (platform credits only). */
  costPending?: PendingCost;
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

function addUsage(a: Usage, b: Usage): Usage {
  const totalFromProvider = a.cost.totalFromProvider === true && b.cost.totalFromProvider === true;
  return {
    ...a,
    input: a.input + b.input,
    output: a.output + b.output,
    reasoning: (a.reasoning ?? 0) + (b.reasoning ?? 0),
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    totalTokens: a.totalTokens + b.totalTokens,
    cost: {
      input: a.cost.input + b.cost.input,
      output: a.cost.output + b.cost.output,
      cacheRead: a.cost.cacheRead + b.cost.cacheRead,
      cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
      total: a.cost.total + b.cost.total,
      ...(totalFromProvider ? { totalFromProvider: true } : {}),
    },
  };
}

function meteredResponse(model: string, message: AssistantMessage, byok: boolean): MeteredResponse {
  const uncachedInput = message.usage?.input ?? 0;
  const cacheReadTokens = message.usage?.cacheRead ?? 0;
  const cacheWriteTokens = message.usage?.cacheWrite ?? 0;
  const cost = responseCost(model, message);
  const usage: MeteredResponse = {
    inputTokens: uncachedInput + cacheReadTokens + cacheWriteTokens,
    outputTokens: message.usage?.output ?? 0,
    cacheReadTokens,
    costUsd: cost.costUsd,
    ...(cost.costSource ? { costSource: cost.costSource } : {}),
    ...(cost.pending ? { costPending: cost.pending } : {}),
    ...(cost.unknown ? { costUnknown: true as const } : {}),
    message,
  };
  return byok ? { ...usage, ...byokUsageCost(model, usage) } : usage;
}

/** Whether a failed response carries usage the provider will bill. */
function hasReportedUsage(message: AssistantMessage): boolean {
  const u = message.usage;
  return Boolean(u && (u.input > 0 || u.output > 0 || u.cacheRead > 0 || u.cacheWrite > 0 || (u.cost?.total ?? 0) > 0));
}

/** A failed model call as the HTTP error `/v2/runs` and `/v2/decisions` return: the provider's scrubbed message. */
function modelApiError(raw: string | undefined): ApiError {
  if (raw?.startsWith("insufficient_credits:")) return new ApiError(402, "insufficient_credits", raw);
  const guard = classifyStreamGuardError(raw);
  if (guard) {
    const status = guard.code === "spend_limit_exceeded" ? 402 : guard.code === "output_limit_exceeded" ? 422
      : guard.code === "model_stream_stalled" ? 504 : 502;
    return new ApiError(status, guard.code, guard.message);
  }
  const shape = modelErrorFromProvider(raw);
  return new ApiError(502, shape.code, shape.message, shape.providerError ? { providerError: shape.providerError } : undefined);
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
    getRunStreamLimits: req.getRunStreamLimits,
    // Stateless generations have no durable task to resume.
    claimBlankRetry: req.onDiscard ? () => true : undefined,
    onAbortedUsage: req.onDiscard && ((message, discarded) => {
      if (discarded) return req.onDiscard!(meteredResponse(`${ref.provider}/${ref.modelId}`, message, req.billingMode === "byok"));
    }),
    onRunawayRetry: retry => console.warn(JSON.stringify({ event: "runaway.retry", runId: req.runId, ...retry })),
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

  const requestHook = createProviderRequestHook({
    recorded: req.recorded,
    getOutputSchema: () => req.outputSchema ?? null,
  });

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
  const defaultReasoning = req.thinkingLevel === "off" ? undefined : req.thinkingLevel ?? defaultThinkingLevel(model.reasoning, model.provider);

  const eventStream = models.streamSimple(model, piContext, {
    ...(req.signal ? { signal: req.signal } : {}),
    ...(req.temperature !== undefined && !omitTemperature ? { temperature: req.temperature } : {}),
    ...(req.maxOutputTokens !== undefined ? { maxTokens: req.maxOutputTokens } : {}),
    ...(req.promptCacheKey ? { sessionId: req.promptCacheKey.slice(0, 64) } : {}),
    ...(defaultReasoning ? { reasoning: defaultReasoning } : {}),
    onPayload: async (payload, payloadModel) => {
      const res = await requestHook(
        { model: payloadModel, payload } as Parameters<typeof requestHook>[0],
        {} as Parameters<typeof requestHook>[1],
        {} as Parameters<typeof requestHook>[2],
      );
      return res && "payload" in res ? res.payload : payload;
    },
  });

  const throwStreamFailure = (msg: AssistantMessage): never => {
    if (req.signal?.aborted) {
      throw req.signal.reason instanceof Error
        ? req.signal.reason
        : new DOMException("Request was aborted", "AbortError");
    }
    throw modelApiError(msg.errorMessage);
  };

  let finalMessage: AssistantMessage | null = null;
  for await (const ev of eventStream) {
    if (ev.type === "text_delta") {
      yield { type: "text_delta", delta: ev.delta };
    } else if (ev.type === "done" || ev.type === "error") {
      finalMessage = ev.type === "done" ? ev.message : ev.error;
      break;
    }
  }

  finalMessage ??= await eventStream.result();
  const usage = () => meteredResponse(`${ref.provider}/${ref.modelId}`, finalMessage, req.billingMode === "byok");
  if (finalMessage.stopReason === "error" || finalMessage.stopReason === "aborted") {
    // MONEY: a dropped stream may have a generation id but no usage chunk (#1441, V2-L32).
    if (hasReportedUsage(finalMessage) || (finalMessage.provider === "openrouter" && finalMessage.responseId)) {
      yield { type: "metered", ...usage() };
    }
    throwStreamFailure(finalMessage);
  }

  // Stateless calls have no onYield hook. Charge the failed turn and never return earlier tool progress.
  if (isEmptyAtOutputLimit(finalMessage)) {
    yield { type: "metered", ...usage() };
    throw modelApiError("The model reached its output token limit without producing an answer or a tool call.");
  }
  // A toolcall_end can precede a length or error finish. Release only the validated terminal calls.
  for (const part of finalMessage.content) {
    if (part.type !== "toolCall") continue;
    const args = part.arguments ?? {};
    yield { type: "tool_call", id: part.id, name: part.name, argumentsJson: JSON.stringify(args), args };
  }
  yield { type: "done", stopReason: finalMessage.stopReason, ...usage() };
}
