import { extractRunLimitsOverride, resolveRunLimits, type RunLimitsConfig } from "./lib/run-limits.ts";
import { detectToolCallLoop, TOOL_LOOP_ERROR_CODE } from "./pi/tool-loop-guard.ts";
import { assertPlatformFunds, requestsDefaultModel } from "./starter-credit.ts";
import { withFundingReport } from "./funding-guard.ts";
import type { ImageContent, Message as PiAiMessage, TextContent } from "@earendil-works/pi-ai";
import { randomId } from "./crypto.ts";
import { EGRESS_DEADLINES, readResponseBytesBounded, withDeadline } from "./lib/egress.ts";
import { composeInstructionsWithLanguage, languageInput } from "./lib/language.ts";
import { fetchWithoutRedirects } from "./lib/no-redirect.ts";
import { assertSafeWebhookUrl } from "./lib/webhook-url.ts";
import { assertModelNotRetired, concreteModelId, parsePiModelRef } from "./model-ids.ts";
import {
  addModelUsage, assertModelCostResolved, assertPlatformModelPriced, generationSpendUsd, mergeCostSource,
  owePendingModelCost, refreshGenerationSpend, resolveTenantByokProvider, streamPiModel, wasReasoningRetried,
  type GenerationSpend, type MeteredResponse,
} from "./pi/models.ts";
import { answerAfterTools, extractAssistantText, isBlankStop } from "./pi/length-guard.ts";
import { gradeAnswer } from "./pi/output-grader.ts";
import { flattenMessagesForStructuredOutput, structuredOutputFinalizationMessage } from "./pi/structured-output.ts";
import { logSettlementFailure, settleUsageNow } from "./settlement.ts";
import { assertByokInfraFunds, platformCreditReserve } from "./tenant/shared.ts";
import { ADMISSION_SLOT_TTL_MS, codedApiError } from "./tenant/admission-queue.ts";
import { apiError } from "./lib/error-codes.ts";
import { logEvent, sleep, withTimeout } from "./lib/reliable.ts";
import type { TenantDO } from "./tenant-do.ts";
import { getTenantStub, isMissingRpcMethod } from "./tenant-rpc.ts";
import {
  ApiError,
  emptyUsage,
  extractApiError,
  parseAdmissionMode,
  type CustomToolSpec,
  type Env,
  type LlmToolSchema,
  type ProviderCredentials,
  type RpcStub,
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

const MAX_STATELESS_RUN_IMAGES = 8;
const MAX_STATELESS_RUN_IMAGES_BASE64_BYTES = 20 * 1024 * 1024;
export const DEFAULT_STATELESS_RUN_MAX_STEPS = 25;
const MAX_STATELESS_RUN_MAX_STEPS = 100;
const MAX_TOOL_WEBHOOK_RESPONSE_BYTES = 1024 * 1024;
const toolResponseDecoder = new TextDecoder();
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

export interface StatelessRunInput extends RunLimitsConfig {
  runLimits?: RunLimitsConfig | null;
  model?: string;
  instructions?: string;
  language?: string | null;
  input: string;
  images?: StatelessRunImage[];
  outputSchema?: Record<string, unknown> | null;
  tools?: CustomToolSpec[];
  maxSteps?: number;
  spendLimitUsd?: number | null;
  /** Queue by default when rate or concurrency limited. Use "reject" for an immediate 429. */
  admission?: "reject" | "queue";
}

function validateStatelessInput(body: StatelessRunInput) {
  if (typeof body.input !== "string") {
    throw new ApiError(400, "invalid_request", "`input` must be a string");
  }
  const language = body.language !== undefined ? languageInput(body.language) : null;
  const parsedImages = parseStatelessRunImages(body.images);
  let runLimitsOverride: RunLimitsConfig | null | undefined;
  try {
    runLimitsOverride = extractRunLimitsOverride({ ...body });
  } catch (err) {
    if (err instanceof ApiError && err.code === "invalid_spend_limit") {
      throw new ApiError(400, "invalid_request", err.message);
    }
    throw err;
  }
  if (runLimitsOverride?.maxCostUsd === 0) {
    throw new ApiError(402, "spend_limit_exceeded", "Run spend limit exceeded ($0.000000 >= $0.000000)");
  }
  return { language, parsedImages, runLimitsOverride };
}

/** Internal only. Recorded calls replace the entire webhook dispatch path. */
export interface RecordedContinuation {
  prefix: PiAiMessage[];
  keyScope?: string | null;
  thinkingLevel?: import("./types.ts").AgentConfig["thinkingLevel"];
  startTurn(step: number): void;
  dispatch(calls: import("@earendil-works/pi-ai").ToolCall[], step: number): PiAiMessage[] | null;
  rounds: number;
  metered(usage: ReturnType<typeof emptyUsage>, estimates: Record<string, number>): void;
}

export async function executeStatelessRun(
  env: Env,
  tenantId: string,
  body: StatelessRunInput,
  signal?: AbortSignal,
  confirmUsage = false,
  onCacheRead?: (tokens: number) => void,
  defaultModel?: string,
  validated = validateStatelessInput(body),
  prefetchedRunLimits?: RunLimitsConfig | null,
  origin?: import("./admission-events.ts").AdmissionOrigin,
  recorded?: RecordedContinuation,
) {
  const { language, parsedImages, runLimitsOverride } = validated;
  const effectiveInstructions = composeInstructionsWithLanguage(body.instructions, language) ?? undefined;

  const runId = randomId("run", 8);
  const tenant = getTenantStub(env, tenantId);
  await tenant.admitAbuseRun(runId, origin);
  const useDefault = requestsDefaultModel(body.model);
  let profilePromise: Promise<Awaited<ReturnType<typeof tenant.getProfile>> | null> | undefined;
  const readProfile = () =>
    (profilePromise ??= typeof tenant.getProfile === "function" ? tenant.getProfile() : Promise.resolve(null));
  const profile = (useDefault && !defaultModel) || prefetchedRunLimits === undefined ? await readProfile() : undefined;
  const limits = resolveRunLimits({ run: runLimitsOverride, tenant: prefetchedRunLimits !== undefined ? prefetchedRunLimits : profile?.runLimits });
  const { maxCostUsd: spendLimitUsd, maxOutputTokens } = limits;
  const model = concreteModelId(useDefault ? defaultModel ?? profile?.effectiveDefaultModel ?? profile?.defaultModel : body.model, env);
  const parsedMaxSteps =
    body.maxSteps !== undefined && body.maxSteps !== null ? Number(body.maxSteps) : Number.NaN;
  const maxSteps = recorded ? recorded.rounds + 1 : Number.isFinite(parsedMaxSteps)
    ? Math.min(MAX_STATELESS_RUN_MAX_STEPS, Math.max(1, Math.trunc(parsedMaxSteps)))
    : DEFAULT_STATELESS_RUN_MAX_STEPS;
  if (spendLimitUsd === 0) {
    throw new ApiError(402, "spend_limit_exceeded", "Run spend limit exceeded ($0.000000 >= $0.000000)");
  }
  const customTools = body.tools ?? [];

  // MONEY: admission, exactly as an agent run (`executeRun`). A BYOK tenant's own key is resolved once here and
  // handed to the model loop, so the run can never fall back to a platform key; a platform-paid run needs a
  // positive balance (a charge may still take it negative: no holds, by policy).
  const ref = parsePiModelRef(model, env);
  // Before any key lookup or charge: a retired model is refused (400 model_retired), not run as another.
  assertModelNotRetired(model, env);
  let isByok = false;
  let admittedBalanceUsd: number | null = null;
  let prefetchedCredentials: Record<string, ProviderCredentials | null> | undefined;
  if (ref.provider !== "mock") {
    const resolved = await resolveTenantByokProvider(env, tenantId, model, undefined, recorded?.keyScope ?? null);
    const credentials = resolved.prefetchedProvider?.credentials;
    if (recorded && (credentials?.baseUrl || credentials?.modelAliases?.[ref.modelId])) {
      throw apiError("invalid_request", "Replay does not support custom model endpoints or deployments");
    }
    isByok = resolved.isByok;
    prefetchedCredentials = { [ref.provider]: resolved.prefetchedProvider?.credentials ?? null };
    if (isByok && !platformCreditReserve(env, tenantId)) await assertByokInfraFunds(env, tenantId, (await readProfile())?.balanceUsd);
    if (!isByok) {
      const billing = (await readProfile()) ?? null;
      admittedBalanceUsd = await withFundingReport(env, { tenantId, model, billing: "platform", surface: "stateless_run" },
        () => assertPlatformFunds(billing, model, Boolean(platformCreditReserve(env, tenantId))));
    }
    assertPlatformModelPriced(model, isByok, env);
    await assertModelCostResolved(env, tenantId, model, isByok);
  }

  const toolSchemas: LlmToolSchema[] = customTools.map((t) => ({
    name: t.name,
    description: t.description || `Tool ${t.name}`,
    parameters: t.parameters ?? { type: "object", properties: {} },
  }));
  const toolByName = new Map((recorded ? [] : customTools).map((t) => [t.name, t]));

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

  const messages: PiAiMessage[] = recorded ? [...recorded.prefix] : [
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
  let pendingCount = 0;
  const generations: GenerationSpend = { estimates: {}, confirmedUsd: 0 };
  const spentUsd = () => Number((usage.costUsd + generationSpendUsd(generations)).toFixed(8));
  const getRunStreamLimits = () => ({
    balanceExhausted: !isByok && admittedBalanceUsd !== null && usage.costUsd + generations.confirmedUsd >= admittedBalanceUsd,
    ...limits, spendLimitUsd, priorRunSpendUsd: spentUsd(), priorRunOutputTokens: usage.outputTokens,
  });
  const overLimit = async (moreWork: boolean) => {
    if (spendLimitUsd !== null) {
      if (pendingCount) await refreshGenerationSpend(env, tenantId, generations);
      const spent = spentUsd();
      if (spent > spendLimitUsd || (moreWork && spent === spendLimitUsd)) {
        error = {
          code: "spend_limit_exceeded",
          message: `Run spend limit exceeded ($${spent.toFixed(6)} >= $${spendLimitUsd.toFixed(6)})`,
        };
        return true;
      }
    }
    if (maxOutputTokens !== null && (usage.outputTokens > maxOutputTokens || (moreWork && usage.outputTokens === maxOutputTokens))) {
      error = { code: "output_limit_exceeded", message: `Run output limit reached (${usage.outputTokens} of ${maxOutputTokens} tokens)` };
      return true;
    }
    return false;
  };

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
      ...(usage.costSource ? { costSource: usage.costSource } : {}),
      note: "POST /v2/runs",
      ...(isByok ? { byok: true } : {}),
    }, "POST /v2/runs");

  let succeeded = false;
  type StreamUsageChunk = Extract<
    ReturnType<typeof streamPiModel> extends AsyncIterable<infer C> ? C : never,
    { type: "done" | "metered" }
  >;
  const recordStreamUsage = async (chunk: StreamUsageChunk, retrying = false): Promise<PiAiMessage | null> => {
    // `metered`: a failed response the provider billed; counted here, settled with the run, then it throws.
    responseCount += 1;
    const cacheRead = chunk.cacheReadTokens ?? 0;
    addModelUsage(usage, model, chunk.inputTokens, chunk.outputTokens, cacheRead, 0, chunk.costUsd);
    usage.costSource = mergeCostSource(usage.costSource, chunk.costSource);
    if ((chunk.costPending || chunk.costUnknown) && !isByok) {
      // MONEY: queue each charge now so the next step can check its actual cost.
      const refId = `cost:${runId}:${pendingCount++}`;
      generations.estimates[refId] = chunk.costPending?.estimateUsd ?? 0;
      await owePendingModelCost(env, tenantId, {
        refId, model: `${chunk.message.provider}/${chunk.message.model}`,
        generationId: chunk.costPending?.generationId ?? null, note: "POST /v2/runs",
      }).catch((err: unknown) => {
        if (retrying || chunk.type !== "metered") throw err;
        console.error(JSON.stringify({ event: "pending_cost_owe_failed", tenantId, refId }));
      });
    }
    if (cacheRead) onCacheRead?.(cacheRead);
    if (chunk.type === "metered") return null;
    if (wasReasoningRetried(chunk.message)) usage.reasoningRetries = (usage.reasoningRetries ?? 0) + 1;
    return chunk.message;
  };
  const onDiscard = async (usage: MeteredResponse) => {
    await recordStreamUsage({ type: "metered", ...usage }, true);
    if (pendingCount && (spendLimitUsd !== null || admittedBalanceUsd !== null)) await refreshGenerationSpend(env, tenantId, generations);
  };
  try {
    for (let step = 0; step < maxSteps; step++) {
      // A tool may have taken long enough for a pending generation to settle.
      if (step && pendingCount && await overLimit(true)) break;
      // A replay may only recover an answer from its own continuation, never from before the cut.
      const continuation = recorded ? messages.slice(recorded.prefix.length) : messages;
      const loop = detectToolCallLoop(continuation, limits.maxIdenticalToolCalls);
      if (loop) {
        error = { code: TOOL_LOOP_ERROR_CODE, message: loop.message };
        break;
      }
      recorded?.startTurn(step);
      const stepCalls: ToolCallInvocation[] = [];
      let assistantMessage: PiAiMessage | null = null;

      for await (const chunk of streamPiModel({
        env,
        tenantId,
        model,
        instructions: effectiveInstructions,
        recorded: !!recorded, keyScope: recorded?.keyScope, thinkingLevel: recorded?.thinkingLevel,
        messages,
        getRunStreamLimits, onDiscard,
        tools: toolSchemas,
        outputSchema: body.outputSchema ?? null,
        signal,
        prefetchedCredentials,
        runId,
        billingMode: isByok ? "byok" : "platform",
      })) {
        if (chunk.type === "tool_call") {
          stepCalls.push({
            id: chunk.id,
            name: chunk.name,
            argumentsJson: chunk.argumentsJson,
            args: chunk.args,
          });
        } else if (chunk.type === "done" || chunk.type === "metered") {
          assistantMessage = await recordStreamUsage(chunk) ?? assistantMessage;
        }
      }

      if (assistantMessage?.role === "assistant") {
        finalText = isBlankStop(assistantMessage) ? answerAfterTools(continuation) ?? "" : extractAssistantText(assistantMessage);
        messages.push(assistantMessage);
      }

      // Record divergence even when this response also exhausts the budget.
      if (recorded && assistantMessage?.role === "assistant") {
        const calls = assistantMessage.content.filter(b => b.type === "toolCall");
        if (calls.length) {
          const results = recorded.dispatch(calls, step);
          if (!results) {
            await overLimit(false);
            break;
          }
          messages.push(...results);
        }
      }
      if (await overLimit(stepCalls.length > 0)) break;

      if (stepCalls.length === 0) {
        if (body.outputSchema) {
          // When tools were in play, `response_format` was withheld to prevent tool suppression; if the model's
          // yielded answer does not yet satisfy `outputSchema`, run one final tools-free turn with `response_format`.
          if (toolSchemas.length > 0) {
            const grade = gradeAnswer(finalText, body.outputSchema);
            if (grade.status === "invalid") {
              if (await overLimit(true)) break;
              const finalMessages: PiAiMessage[] = [
                ...flattenMessagesForStructuredOutput(messages),
                {
                  role: "user",
                  content: structuredOutputFinalizationMessage(body.outputSchema, grade.errors),
                  timestamp: Date.now(),
                },
              ];
              for await (const chunk of streamPiModel({
                env,
                tenantId,
                model,
                instructions: effectiveInstructions,
                messages: finalMessages,
                getRunStreamLimits, onDiscard,
                outputSchema: body.outputSchema,
                signal,
                prefetchedCredentials,
                runId,
                billingMode: isByok ? "byok" : "platform",
              })) {
                if (chunk.type === "done" || chunk.type === "metered") {
                  await recordStreamUsage(chunk);
                  finalText = extractAssistantText(chunk.message);
                }
              }
              if (await overLimit(false)) break;
            }
          }
          try {
            structuredOutput = JSON.parse(finalText.trim());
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

      if (recorded) continue;
      for (const tc of stepCalls) {
        try {
          const spec = toolByName.get(tc.name);
          if (!spec?.url) {
            throw new Error(`Stateless tool '${tc.name}' requires a webhook url`);
          }
          const safeUrl = assertSafeWebhookUrl(spec.url, env).toString();
          const res = await fetchWithoutRedirects(fetch, safeUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(spec.headers ?? {}),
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
    // The replay budget also sees unsettled generations. Settlement below still charges only known cost.
    recorded?.metered({ ...usage, costUsd: spentUsd() }, generations.estimates);
    if (responseCount > 0 || usage.inputTokens > 0 || usage.outputTokens > 0 || usage.costUsd > 0) {
      if (succeeded) {
        // MONEY: the run result is the terminal state; it is not returned until TenantDO acknowledged the charge.
        // A BYOK run paid its provider itself and used no VM time: the platform-paid amount is $0 (the catalog cost
        // stays in `usage.costUsd` for the caller's information), and the usage is recorded as own-key.
        await settleAccumulatedUsage();
      } else {
        // Settle completed steps even when a later step fails, aborts, or returns invalid structured output,
        // without masking the original run error if TenantDO is unreachable.
        await settleAccumulatedUsage().catch((error: unknown) => {
          logSettlementFailure({
            event: "settlement_dropped",
            source: "POST /v2/runs",
            tenantId,
            refId: `srun:${runId}`,
            costUsd: isByok ? 0 : usage.costUsd,
            error,
            analytics: env.ANALYTICS,
          });
        });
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

export async function withStatelessRunAdmission<T>(
  env: Env,
  tenantId: string,
  opts: {
    leaseId: string;
    model?: string | null;
    ttlMs?: number;
    allowQueue: boolean;
    maxWaitMs?: number;
    signal?: AbortSignal;
    waitUntil?: (p: Promise<unknown>) => void;
    origin?: import("./admission-events.ts").AdmissionOrigin;
    onBeforeAcquire?: (tenant: RpcStub<TenantDO>) => Promise<void>;
  },
  fn: (defaultModel?: string, runLimits?: RunLimitsConfig | null) => Promise<T>,
): Promise<T> {
  let tenant = getTenantStub(env, tenantId);
  const { leaseId, signal } = opts;
  const deadlineAt = opts.maxWaitMs === undefined ? Infinity : Date.now() + opts.maxWaitMs;
  async function retryTenantRpc(err: unknown, canRetry: boolean) {
    if (!canRetry || extractApiError(err) || signal?.aborted) throw err;
    await sleep(50, signal);
    tenant = getTenantStub(env, tenantId);
  }

  let acquiredOrQueued = false;
  let mayNeedRelease = false;
  let renewal: ReturnType<typeof setInterval> | undefined;
  function admitted(defaultModel?: string, limits?: RunLimitsConfig | null) {
    signal?.throwIfAborted();
    // V2-L58. A streaming request can outlive its slot. Text runs supply their own short deadline.
    if (opts.ttlMs === undefined) {
      renewal = setInterval(async () => {
        try {
          await getTenantStub(env, tenantId).renewSlot(leaseId, leaseId);
        } catch (error) {
          logEvent("stateless_run_slot_renew_failed", { leaseId, error }, { level: "warn" });
        }
      }, ADMISSION_SLOT_TTL_MS / 2);
    }
    return fn(defaultModel, limits);
  }
  try {
    await opts.onBeforeAcquire?.(tenant);
    signal?.throwIfAborted();
    let defaultModel: string | undefined;
    let runLimits: RunLimitsConfig | null | undefined;
    let result;
    try {
      result = await tenant.acquireOrEnqueueStatelessRun({
        runId: leaseId, model: opts.model ?? null, ttlMs: opts.ttlMs,
        allowQueue: opts.allowQueue, maxWaitMs: opts.maxWaitMs,
        ...(opts.origin ? { origin: opts.origin } : {}),
      });
    } catch (err) {
      if (!isMissingRpcMethod(err, "acquireOrEnqueueStatelessRun")) {
        const api = extractApiError(err);
        // The transaction may have committed before the reply was lost.
        mayNeedRelease = !api || api.status >= 500;
        throw err;
      }
      // Deferred rollout: older TenantDOs only support immediate admission.
      await tenant.checkRateLimit("runs", 1, opts.origin);
      const slot = await tenant.acquireSlot(leaseId, leaseId, opts.ttlMs, undefined, { origin: opts.origin });
      acquiredOrQueued = true;
      return await admitted(slot.defaultModel, slot.runLimits);
    }
    if (result.status === "cancelled") throw apiError("cancelled", "Run was cancelled before admission");
    acquiredOrQueued = true;
    if (result.status === "admitted") {
      defaultModel = result.defaultModel;
      runLimits = result.runLimits;
    } else {
      let retries = 0;
      for (;;) {
        signal?.throwIfAborted();
        const sliceMs = Math.min(15_000, Math.max(50, deadlineAt - Date.now()));
        let outcome;
        try {
          outcome = await withTimeout(
            () => tenant.waitForQueuedStatelessRun(leaseId, sliceMs),
            sliceMs + 5_000, "wait for queued run", { signal },
          );
        } catch (err) {
          await retryTenantRpc(err, retries < 2 && Date.now() < deadlineAt);
          retries++;
          continue;
        }
        if (outcome.status === "waiting") continue;
        if (outcome.status === "admitted") {
          // Only queued claims need confirmation. A retry may find the first ACK already committed.
          for (let attempt = 0; ; attempt++) {
            try {
              await tenant.confirmStatelessAdmission(leaseId);
              break;
            } catch (err) {
              if (isMissingRpcMethod(err, "confirmStatelessAdmission")) break;
              await retryTenantRpc(err, attempt < 1);
            }
          }
          defaultModel = outcome.defaultModel;
          runLimits = outcome.runLimits;
          break;
        }
        acquiredOrQueued = false;
        if (outcome.status === "cancelled") {
          throw apiError("cancelled", "Run was cancelled while waiting in the admission queue");
        }
        throw codedApiError(outcome.code, outcome.message);
      }
    }
    return await admitted(defaultModel, runLimits);
  } finally {
    clearInterval(renewal);
    if (acquiredOrQueued || mayNeedRelease || signal?.aborted) {
      const p = getTenantStub(env, tenantId).releaseSlot(leaseId).catch((error) => {
        logEvent("stateless_run_slot_release_failed", { leaseId, error }, { level: "warn" });
      });
      opts.waitUntil?.(p);
      await p;
    }
  }
}

/**
 * Shared rate-limit, concurrency-slot, and validation wrapper for stateless runs
 * (`POST /v2/runs` and Hosted MCP `utilities_run`).
 */
export async function runStateless(
  env: Env,
  tenantId: string,
  rawBody: unknown,
  signal?: AbortSignal,
  waitUntil?: (p: Promise<unknown>) => void,
  origin?: import("./admission-events.ts").AdmissionOrigin,
) {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  const body = { ...(rawBody as StatelessRunInput & Record<string, unknown>) };
  const admission = parseAdmissionMode(body.admission);
  if (body.notify !== undefined && body.notify !== null) {
    throw new ApiError(400, "invalid_request", "`notify` applies to agent runs (POST /v2/agents/:idOrKey/runs) and swarms; a stateless run answers in its response");
  }
  if (body.browserCredentials !== undefined) {
    throw new ApiError(400, "invalid_request", "`browserCredentials` apply to an agent's browser sessions (POST /v2/agents/:id/runs); a stateless run has none");
  }
  const validated = validateStatelessInput(body);
  if (typeof body.model === "string" && !requestsDefaultModel(body.model)) {
    assertModelNotRetired(concreteModelId(body.model, env), env);
  }
  return withStatelessRunAdmission(env, tenantId, {
    leaseId: randomId("srun", 8), model: body.model, allowQueue: admission !== "reject", signal, waitUntil, origin,
  }, (defaultModel, runLimits) => executeStatelessRun(env, tenantId, body, signal, false, undefined, defaultModel, validated, runLimits, origin));
}
