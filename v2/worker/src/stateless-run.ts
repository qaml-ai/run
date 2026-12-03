import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { assertPlatformFunds, requestsDefaultModel } from "./starter-credit.ts";
import { domainFailure } from "./api/support.ts";
import { withFundingReport } from "./funding-guard.ts";
import type { ImageContent, Message as PiAiMessage, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import { randomId } from "./crypto.ts";
import { EGRESS_DEADLINES, readResponseBytesBounded, withDeadline } from "./lib/egress.ts";
import { composeInstructionsWithLanguage, languageInput } from "./lib/language.ts";
import { fetchWithoutRedirects } from "./lib/no-redirect.ts";
import { assertSafeWebhookUrl } from "./lib/webhook-url.ts";
import { assertModelNotRetired } from "./model-availability.ts";
import { concreteModelId, addModelUsage, assertPlatformModelPriced, parsePiModelRef, resolveTenantByokProvider, streamPiModel, wasReasoningRetried, owePendingModelCost, assertModelCostResolved } from "./pi/models.ts";
import { settleUsageNow } from "./settlement.ts";
import { assertByokInfraFunds, getTenantStub, platformCreditReserve } from "./tenant-do.ts";
import {
  ApiError,
  emptyUsage,
  type CustomToolSpec,
  type Env,
  type LlmToolSchema,
  type ProviderCredentials,
  type ToolCallInvocation,
  type ToolCallSummary,
} from "./types.ts";

export interface StatelessRunImage {
  mediaType: string;
  data: string;
}

export interface ParsedStatelessRunImage {
  contentType: string;
  base64: string;
}

export const MAX_STATELESS_RUN_IMAGES = 8;
export const MAX_STATELESS_RUN_IMAGES_BASE64_BYTES = 20 * 1024 * 1024;
export const DEFAULT_STATELESS_RUN_MAX_STEPS = 25;
export const MAX_STATELESS_RUN_MAX_STEPS = 100;
const MAX_TOOL_WEBHOOK_RESPONSE_BYTES = 1024 * 1024;
const toolResponseDecoder = new TextDecoder();
const decodeStatelessOutput = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const IMAGE_MEDIA_TYPE_RE = /^image\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export function parseStatelessRunImages(raw: unknown): ParsedStatelessRunImage[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", "`images` must be an array of { mediaType, data } objects");
  }
  if (raw.length === 0) return undefined;
  if (raw.length > MAX_STATELESS_RUN_IMAGES) {
    throw new ApiError(400, "invalid_request", `At most ${MAX_STATELESS_RUN_IMAGES} images may be attached`);
  }

  let totalBase64Bytes = 0;
  const parsed: ParsedStatelessRunImage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ApiError(400, "invalid_request", "Each image must be an object with `mediaType` and `data`");
    }
    const { mediaType: rawMediaType, data: rawData } = item as { mediaType?: unknown; data?: unknown };
    const mediaType = typeof rawMediaType === "string" ? rawMediaType.trim().toLowerCase() : "";
    if (!IMAGE_MEDIA_TYPE_RE.test(mediaType)) {
      throw new ApiError(400, "invalid_request", "Each image must have a valid `image/*` mediaType");
    }
    if (typeof rawData !== "string") {
      throw new ApiError(400, "invalid_request", "Each image must have non-empty base64 `data`");
    }
    const data = rawData.trim();
    if (!data) {
      throw new ApiError(400, "invalid_request", "Each image must have non-empty base64 `data`");
    }
    totalBase64Bytes += data.length;
    if (totalBase64Bytes > MAX_STATELESS_RUN_IMAGES_BASE64_BYTES) {
      throw new ApiError(
        400,
        "invalid_request",
        `Total image payload exceeds ${MAX_STATELESS_RUN_IMAGES_BASE64_BYTES} base64 bytes`,
      );
    }
    if (data.length % 4 !== 0 || !BASE64_RE.test(data)) {
      throw new ApiError(400, "invalid_request", "Each image `data` must be valid base64");
    }
    parsed.push({ contentType: mediaType, base64: data });
  }
  return parsed;
}

export interface StatelessRunInput {
  model?: string;
  instructions?: string;
  language?: string | null;
  input: string;
  images?: StatelessRunImage[];
  outputSchema?: Record<string, unknown> | null;
  tools?: CustomToolSpec[];
  maxSteps?: number;
  spendLimitUsd?: number;
}

export async function executeStatelessRun(
  env: Env,
  tenantId: string,
  body: StatelessRunInput,
  signal?: AbortSignal,
  confirmUsage = false,
  onCacheRead?: (tokens: number) => void,
  defaultModel?: string,
) {
  return Effect.runPromise(runStateless(env, tenantId, body, signal, confirmUsage, onCacheRead, defaultModel));
}

export function executeStatelessRunEffect(
  env: Env,
  tenantId: string,
  body: StatelessRunInput,
  signal?: AbortSignal,
  confirmUsage = false,
  onCacheRead?: (tokens: number) => void,
  defaultModel?: string,
) {
  return runStateless(env, tenantId, body, signal, confirmUsage, onCacheRead, defaultModel).pipe(Effect.mapError(domainFailure));
}

const io = <A>(run: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: async () => run(), catch: (cause) => cause });
const attempt = <A>(run: () => A) => Effect.try({ try: run, catch: (cause) => cause });

const prepareStatelessRun = Effect.fn("StatelessRun.prepare")(function*(
  env: Env, tenantId: string, body: StatelessRunInput, defaultModel?: string,
) {
  const { parsedImages, effectiveInstructions } = yield* attempt(() => {
    if (typeof body.input !== "string") {
      throw new ApiError(400, "invalid_request", "`input` must be a string");
    }
    const language = body.language !== undefined ? languageInput(body.language) : null;
    return {
      parsedImages: parseStatelessRunImages(body.images),
      effectiveInstructions: composeInstructionsWithLanguage(body.instructions, language) ?? undefined,
    };
  });
  const runId = randomId("run", 8);
  const tenant = getTenantStub(env, tenantId);
  yield* io(() => tenant.admitAbuseRun(runId));
  const useDefault = requestsDefaultModel(body.model);
  const profile = useDefault && !defaultModel ? yield* io(() => tenant.getProfile()) : undefined;
  const model = yield* attempt(() =>
    concreteModelId(useDefault ? defaultModel ?? profile?.effectiveDefaultModel ?? profile?.defaultModel : body.model, env),
  );
  const parsedMaxSteps =
    body.maxSteps !== undefined && body.maxSteps !== null ? Number(body.maxSteps) : Number.NaN;
  const maxSteps = Number.isFinite(parsedMaxSteps)
    ? Math.min(MAX_STATELESS_RUN_MAX_STEPS, Math.max(1, Math.trunc(parsedMaxSteps)))
    : DEFAULT_STATELESS_RUN_MAX_STEPS;
  let spendLimitUsd: number | null = null;
  if (body.spendLimitUsd !== undefined && body.spendLimitUsd !== null) {
    const parsedSpendLimit = Number(body.spendLimitUsd);
    if (!Number.isFinite(parsedSpendLimit) || parsedSpendLimit < 0) {
      return yield* Effect.fail(new ApiError(400, "invalid_request", "`spendLimitUsd` must be a finite non-negative number"));
    }
    if (parsedSpendLimit <= 0) {
      return yield* Effect.fail(new ApiError(
        402,
        "spend_limit_exceeded",
        `Run spend limit exceeded ($0.000000 >= $${parsedSpendLimit.toFixed(6)})`,
      ));
    }
    spendLimitUsd = parsedSpendLimit;
  }
  const customTools = body.tools ?? [];

  // MONEY: admission, exactly as an agent run (`executeRun`). A BYOK tenant's own key is resolved once here and
  // handed to the model loop, so the run can never fall back to a platform key; a platform-paid run needs a
  // positive balance (a charge may still take it negative: no holds, by policy).
  const ref = yield* attempt(() => parsePiModelRef(model, env));
  // Before any key lookup or charge: a retired model is refused (400 model_retired), not run as another.
  yield* attempt(() => assertModelNotRetired(model, env));
  let isByok = false;
  let admittedBalanceUsd: number | null = null;
  let prefetchedCredentials: Record<string, ProviderCredentials | null> | undefined;
  if (ref.provider !== "mock") {
    const resolved = yield* io(() => resolveTenantByokProvider(env, tenantId, model, undefined, null));
    isByok = resolved.isByok;
    prefetchedCredentials = { [ref.provider]: resolved.prefetchedProvider?.credentials ?? null };
    if (isByok && !platformCreditReserve(env, tenantId)) yield* io(() => assertByokInfraFunds(env, tenantId, profile?.balanceUsd));
    if (!isByok) {
      const billing = profile ?? (yield* io(() => tenant.getProfile()));
      admittedBalanceUsd = yield* io(() =>
        withFundingReport(env, { tenantId, model, billing: "platform", surface: "stateless_run" },
          () => assertPlatformFunds(billing, model, Boolean(platformCreditReserve(env, tenantId)))),
      );
    }
    yield* attempt(() => assertPlatformModelPriced(model, isByok, env));
    yield* io(() => assertModelCostResolved(env, tenantId, model, isByok));
  }
  return {
    parsedImages, effectiveInstructions, runId, model, maxSteps, spendLimitUsd, isByok, admittedBalanceUsd, prefetchedCredentials,
    customTools,
  };
});

const runStateless = Effect.fn("StatelessRun.execute")(function*(
  env: Env,
  tenantId: string,
  body: StatelessRunInput,
  signal: AbortSignal | undefined,
  confirmUsage: boolean,
  onCacheRead: ((tokens: number) => void) | undefined,
  defaultModel: string | undefined,
) {
  const prepared = yield* prepareStatelessRun(env, tenantId, body, defaultModel);
  return yield* io(() => runStatelessSteps(env, tenantId, body, prepared, signal, confirmUsage, onCacheRead));
});

async function runStatelessSteps(
  env: Env,
  tenantId: string,
  body: StatelessRunInput,
  prepared: Effect.Success<ReturnType<typeof prepareStatelessRun>>,
  signal: AbortSignal | undefined,
  confirmUsage: boolean,
  onCacheRead: ((tokens: number) => void) | undefined,
) {
  const {
    parsedImages, effectiveInstructions, runId, model, maxSteps, spendLimitUsd,
    isByok, admittedBalanceUsd, prefetchedCredentials, customTools,
  } = prepared;

  const toolSchemas: LlmToolSchema[] = customTools.map((t) => ({
    name: t.name,
    description: t.description || `Tool ${t.name}`,
    parameters: t.parameters ?? { type: "object", properties: {} },
  }));
  const toolByName = new Map(customTools.map((t) => [t.name, t]));

  const initialUserContent: string | (TextContent | ImageContent)[] = parsedImages
    ? [
        ...(body.input ? [{ type: "text" as const, text: body.input }] : []),
        ...parsedImages.map((img) => ({
          type: "image" as const,
          mimeType: img.contentType,
          data: img.base64,
        })),
      ]
    : body.input;

  const messages: PiAiMessage[] = [
    {
      role: "user",
      content: initialUserContent,
      timestamp: Date.now(),
    },
  ];
  const usage = emptyUsage();
  if (isByok) usage.byok = true;
  let responseCount = 0;
  const toolCallsSummary: ToolCallSummary[] = [];
  let finalText = "";
  let structuredOutput: unknown = null;
  let error: { code: string; message: string } | null = null;
  const pendingCosts: Array<{ model: string; generationId: string | null }> = [];

  const settleAccumulatedUsage = () =>
    settleUsageNow(env, tenantId, {
      refId: `srun:${runId}`,
      responseCount,
      model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      vmMs: 0,
      costUsd: isByok ? 0 : usage.costUsd,
      note: "POST /v2/runs",
      ...(isByok ? { byok: true } : {}),
    }, "POST /v2/runs");

  let succeeded = false;
  try {
    for (let step = 0; step < maxSteps; step++) {
      let stepText = "";
      const stepCalls: ToolCallInvocation[] = [];
      let assistantMessage: PiAiMessage | null = null;

      for await (const chunk of streamPiModel({
        env,
        tenantId,
        model,
        instructions: effectiveInstructions,
        messages,
        tools: toolSchemas,
        outputSchema: body.outputSchema ?? null,
        signal,
        prefetchedCredentials,
        runId,
        billingMode: isByok ? "byok" : "platform",
      })) {
        if (chunk.type === "text_delta") {
          stepText += chunk.delta;
        } else if (chunk.type === "tool_call") {
          stepCalls.push({
            id: chunk.id,
            name: chunk.name,
            argumentsJson: chunk.argumentsJson,
            args: chunk.args,
          });
        } else if (chunk.type === "done" || chunk.type === "metered") {
          // `metered`: a failed response the provider billed; counted here, settled with the run, then it throws.
          responseCount += 1;
          const cacheRead = chunk.cacheReadTokens ?? 0;
          addModelUsage(usage, model, chunk.inputTokens, chunk.outputTokens, cacheRead, 0, chunk.costUsd);
          if ((chunk.costPending || chunk.costUnknown) && !isByok) {
            pendingCosts.push({ model: `${chunk.message.provider}/${chunk.message.model}`, generationId: chunk.costPending?.generationId ?? null });
          }
          if (cacheRead) onCacheRead?.(cacheRead);
          if (chunk.type === "metered") continue;
          if (wasReasoningRetried(chunk.message)) usage.reasoningRetries = (usage.reasoningRetries ?? 0) + 1;
          assistantMessage = chunk.message;
        }
      }

      if (stepText) finalText = stepText;
      if (assistantMessage) {
        messages.push(assistantMessage);
      }

      if (
        spendLimitUsd !== null &&
        (usage.costUsd > spendLimitUsd || (stepCalls.length > 0 && usage.costUsd >= spendLimitUsd))
      ) {
        error = {
          code: "spend_limit_exceeded",
          message: `Run spend limit exceeded ($${usage.costUsd.toFixed(6)} >= $${spendLimitUsd.toFixed(6)})`,
        };
        break;
      }

      if (stepCalls.length === 0) {
        if (body.outputSchema) {
          try {
            structuredOutput = decodeStatelessOutput(finalText.trim());
            if (confirmUsage && (!structuredOutput || typeof structuredOutput !== "object" || Array.isArray(structuredOutput))) {
              error = { code: "output_missing", message: "The model returned no structured output" };
            }
          } catch {
            if (!confirmUsage) throw new ApiError(422, "output_schema_invalid", "Stateless run response was not valid JSON");
            error = { code: "output_missing", message: "The model returned no structured output" };
          }
        }
        break;
      }

      if (!isByok && admittedBalanceUsd !== null && usage.costUsd >= admittedBalanceUsd) {
        error = {
          code: "insufficient_credits",
          message: "Tenant balance exhausted during stateless run",
        };
        break;
      }

      if (step + 1 >= maxSteps) {
        error = {
          code: "max_steps_exceeded",
          message: `Stateless run exceeded maxSteps (${maxSteps})`,
        };
        break;
      }

      for (const tc of stepCalls) {
        const spec = toolByName.get(tc.name);
        if (!spec?.url) {
          toolCallsSummary.push({ id: tc.id, name: tc.name, ok: false });
          const errMsg: ToolResultMessage = {
            role: "toolResult",
            toolCallId: tc.id,
            toolName: tc.name,
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: `Stateless tool '${tc.name}' requires a webhook url` }) }],
            timestamp: Date.now(),
          };
          messages.push(errMsg);
          continue;
        }

        try {
          const text = await Effect.runPromise(callToolWebhook(env, spec.url, spec.headers, tc, runId, signal));
          toolCallsSummary.push({ id: tc.id, name: tc.name, ok: true });
          messages.push({
            role: "toolResult",
            toolCallId: tc.id,
            toolName: tc.name,
            isError: false,
            content: [{ type: "text", text }],
            timestamp: Date.now(),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          toolCallsSummary.push({ id: tc.id, name: tc.name, ok: false });
          messages.push({
            role: "toolResult",
            toolCallId: tc.id,
            toolName: tc.name,
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: msg }) }],
            timestamp: Date.now(),
          });
        }
      }
    }
    succeeded = true;
  } finally {
    // MONEY: costs OpenRouter did not report are read afterwards by TenantDO (never guessed).
    for (const [i, pending] of pendingCosts.entries()) {
      await owePendingModelCost(env, tenantId, {
        refId: `cost:${runId}:${i}`,
        model: pending.model,
        generationId: pending.generationId,
        note: "POST /v2/runs",
      }).catch((error: unknown) => {
        console.error(JSON.stringify({ event: "pending_cost_owe_failed", tenantId, refId: `cost:${runId}:${i}`, error: error instanceof Error ? error.message : String(error) }));
        if (succeeded) throw error;
      });
    }
    if (responseCount > 0 || usage.inputTokens > 0 || usage.outputTokens > 0 || usage.costUsd > 0) {
      if (succeeded) {
        // MONEY: the run result is the terminal state; it is not returned until TenantDO acknowledged the charge.
        // A BYOK run paid its provider itself and used no VM time: the platform-paid amount is $0 (the catalog cost
        // stays in `usage.costUsd` for the caller's information), and the usage is recorded as own-key.
        await settleAccumulatedUsage();
      } else {
        // Settle completed steps even when a later step fails, aborts, or returns invalid structured output,
        // without masking the original run error if TenantDO is unreachable.
        await settleAccumulatedUsage().catch(() => {});
      }
    }
  }

  return {
    id: runId,
    agentId: null,
    status: error ? "failed" : "completed",
    text: finalText,
    output: structuredOutput,
    batchedInto: null,
    inputs: [],
    toolCalls: toolCallsSummary,
    filesChanged: [],
    usage,
    error,
  };
}

const callToolWebhook = Effect.fn("StatelessRun.callToolWebhook")((
  env: Env,
  url: string,
  headers: CustomToolSpec["headers"],
  tc: ToolCallInvocation,
  runId: string,
  signal?: AbortSignal,
) => io(async () => {
  const safeUrl = assertSafeWebhookUrl(url, env).toString();
  const res = await fetchWithoutRedirects(fetch, safeUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(headers ?? {}),
    },
    body: JSON.stringify({
      callId: tc.id,
      runId,
      name: tc.name,
      args: tc.args,
    }),
    signal: withDeadline(EGRESS_DEADLINES.webhookMs, signal),
  });
  const text = toolResponseDecoder.decode(
    await readResponseBytesBounded(res, MAX_TOOL_WEBHOOK_RESPONSE_BYTES),
  );
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${text}`);
  }
  return text;
}));
