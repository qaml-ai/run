import { assertPlatformFunds } from "./starter-credit.ts";
import { withFundingReport } from "./funding-guard.ts";
import { DurableObject } from "cloudflare:workers";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import {
  BadRequestError, ConflictError, ForbiddenError, InsufficientCreditsError, InternalDefectError,
  NotFoundError, ProviderError, RateLimitError, ServiceUnavailableError, toApiError,
} from "./effect/errors.ts";
import { testOverrideUrl } from "./lib/runtime-env.ts";
import { timingSafeEqual } from "node:crypto";
import { redactDetail } from "./lib/voice-socket.ts";
import { NO_USAGE, realtimePrice, type RealtimePrice, type RealtimeUsage } from "./lib/realtime-provider.ts";
import { getAgentStub } from "./agent-do.ts";
import { logSettlementFailure } from "./settlement.ts";
import { getTenantStub, platformCreditReserve } from "./tenant-do.ts";
import type { Env, RpcStub } from "./types.ts";
import { enqueueWebhookEvent } from "./webhooks.ts";
import {
  elevenlabsCalls,
  terminationReasonToEnd,
  VOICE_ELEVENLABS_INDEX_DO_NAME,
  type ElevenLabsPostCall,
} from "./voice/elevenlabs.ts";
import { openaiCalls, type Sideband, type SidebandEvents } from "./voice/openai.ts";
import {
  ASK_AGENT,
  ASK_FAILED,
  askPrompt,
  EMPTY_REPLY,
  EMPTY_REQUEST,
  LATE_FAILURE,
  LATE_REPLY,
  lateFailure,
  lateReply,
  PENDING,
  realtimeInstructions,
  STAY_SILENT,
} from "./voice/prompts.ts";
import {
  VOICE_LIMITS,
  VoiceCall as Call,
  VoiceCallOptions,
  type VoiceCallInput,
  type VoiceCallUpdate,
  type VoiceTranscriptInput,
} from "./voice/schema.ts";

type Ending = { reason: string; detail?: string };
type ToolAnswer = { ok: true } | { reply: string } | { error: string };
type Ask = { n: number; started: number; request: string; tool?: string; pending: boolean };
type VoiceCharge = {
  key: string;
  startedAt: number;
  at: number;
  usage: RealtimeUsage;
  audioSeconds: number;
  deadline?: boolean;
  duration?: number;
};

const RealtimeRate = Schema.Union([
  Schema.Struct({ perMinute: Schema.Finite, perTextInput: Schema.Finite }),
  Schema.Struct({
    inputText: Schema.Finite,
    cachedText: Schema.Finite,
    outputText: Schema.Finite,
    inputAudio: Schema.Finite,
    cachedAudio: Schema.Finite,
    outputAudio: Schema.Finite,
  }),
]);
const optionalNumber = Schema.optional(Schema.Finite);
const StoredVoiceCallOptions = Schema.Struct({
  ...VoiceCallOptions.fields,
  agent: Schema.optional(Schema.String),
  provider: Schema.optional(Schema.Literals(["openai", "elevenlabs"])),
}).mapFields(Struct.map(Schema.mutableKey));
const Row = Schema.Struct({
  /** The price at admission: a call is billed at the rate it started under (P9). Absent on rows from before. */
  rate: Schema.optional(RealtimeRate),
  call: Call,
  tenant: Schema.String,
  v2AgentId: Schema.String,
  options: StoredVoiceCallOptions,
  providerCall: Schema.optional(Schema.String),
  providerAgent: Schema.optional(Schema.String),
  platform: Schema.Boolean,
  azure: Schema.optional(Schema.Boolean),
  trustedActor: Schema.optional(Schema.Boolean),
  createdAt: optionalNumber,
  seq: Schema.Finite,
  noteSeq: optionalNumber,
  lines: Schema.mutable(Schema.Array(Schema.String)),
  noteAt: optionalNumber,
  noteFailures: optionalNumber,
  budgetExpiresAt: optionalNumber,
  ending: Schema.optional(Schema.Struct({ reason: Schema.String, detail: Schema.optional(Schema.String) })),
  endingStartedAt: optionalNumber,
  hangupAttempts: optionalNumber,
  elevenPollAt: optionalNumber,
  elevenPollAttempts: optionalNumber,
  elevenSettledDuration: optionalNumber,
  elevenDeadlineSettled: Schema.optional(Schema.Boolean),
  speechCostUsd: optionalNumber,
  agentCostUsd: optionalNumber,
}).mapFields(Struct.map(Schema.mutableKey));
type Row = typeof Row.Type;
const decodeRow = Schema.decodeUnknownEffect(Row, { disableChecks: true });

const loadVoiceRow = Effect.fn("VoiceCallDO.loadRow")(function*(storage: DurableObjectStorage) {
  const onStorageError = (cause: unknown) => new InternalDefectError({
    code: "voice_storage_error",
    message: "Unable to read voice call state",
    cause,
  });
  const raw = yield* Effect.tryPromise({ try: () => storage.get("call"), catch: onStorageError });
  if (raw === undefined) return undefined;
  yield* decodeRow(raw).pipe(Effect.mapError(onStorageError));
  // Preserve fields written by other versions when the call is saved again.
  return raw as Row;
});

const requireVoiceRow = Effect.fn("VoiceCallDO.requireRow")(function*(
  storage: DurableObjectStorage, tenant?: string, agentId?: string,
) {
  const row = yield* loadVoiceRow(storage);
  if (!row || (tenant !== undefined && row.tenant !== tenant)) {
    return yield* new NotFoundError({ code: "voice_call_not_found", message: "Voice call not found" });
  }
  if (agentId !== undefined && row.v2AgentId !== agentId) {
    return yield* new ForbiddenError({ code: "forbidden", message: "Agent token is scoped to a different agent" });
  }
  return row;
});

const nowMillis = () => Effect.runSync(Clock.currentTimeMillis);

const DEFAULT_AZURE_REALTIME_MODELS = ["gpt-realtime-2.1"];

function azureRealtimeModels(env: Env): string[] {
  const raw = env.AZURE_OPENAI_REALTIME_MODELS?.trim();
  if (!raw) return DEFAULT_AZURE_REALTIME_MODELS;
  return raw
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
}

function azureRealtimeBaseUrl(rawEndpoint: string): string {
  const trimmed = rawEndpoint.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/openai/v1")) return trimmed;
  if (trimmed.endsWith("/openai")) return `${trimmed}/v1`;
  return `${trimmed}/openai/v1`;
}

function azureRealtimeEndpoint(env: Env): { baseUrl: string; apiKey: string } | null {
  const dedicatedEndpoint = env.AZURE_OPENAI_REALTIME_ENDPOINT?.trim();
  const dedicatedKey = env.AZURE_OPENAI_REALTIME_API_KEY?.trim();
  // Realtime has its own deployment: AZURE_OPENAI_REALTIME_ENDPOINT and _API_KEY. The Luna chat endpoint is never
  // used in its place.
  if (dedicatedEndpoint && dedicatedKey) {
    return { baseUrl: azureRealtimeBaseUrl(dedicatedEndpoint), apiKey: dedicatedKey };
  }
  return null;
}

function resolveAzureRealtime(env: Env, model: string): { baseUrl: string; apiKey: string } | null {
  if (!azureRealtimeModels(env).includes(model)) return null;
  return azureRealtimeEndpoint(env);
}

const PENDING_MS = 45_000;
const LATE_MS = 300_000;
const GRACE_MS = 900_000;
export const ELEVENLABS_MAX_DURATION_MS = 1_800_000;
export const ELEVENLABS_POLL_RETRY_MS = 60_000;
export const ELEVENLABS_MAX_POLL_WINDOW_MS = 2 * 60 * 60_000;
export const ELEVENLABS_MAX_POLL_ATTEMPTS = 120;
const ELEVENLABS_ACTIVE_STATUSES = new Set(["in-progress", "initiated", "processing"]);
export const OPENAI_WATCHDOG_MS = 30_000;
export const MAX_HANGUP_ATTEMPTS = 6;
export const MAX_HANGUP_RETRY_MS = 120_000;
export const NOTE_MS = 10_000;
export const NOTE_RETRY_MS = 15_000;
export const ENDING_RETRY_MS = 10_000;
export const CHARGE_RETRY_MS = 10_000;
export const ALARM_ERROR_RETRY_MS = 15_000;
const MAX_ENDED_NOTE_RETRIES = 3;

export function getVoiceCallStub(env: Env, callId: string): RpcStub<VoiceCallDO> {
  if (!env.VOICE_CALL_DO) {
    throw toApiError(new ServiceUnavailableError({ code: "voice_unavailable", message: "Voice calls are not configured on this runtime" }));
  }
  return env.VOICE_CALL_DO.get(env.VOICE_CALL_DO.idFromName(callId)) as unknown as RpcStub<VoiceCallDO>;
}

export function equalVoiceSecret(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

function voicePrice(env: Env, reference: string) {
  return realtimePrice(reference, env as unknown as NodeJS.ProcessEnv);
}

function computeVoiceCost(
  env: Env,
  provider: string,
  model: string,
  charge: VoiceCharge,
  snapshot?: RealtimePrice,
): number {
  // The rate snapshotted at admission; a row from before snapshots existed reads today's rate.
  const rate = snapshot ?? voicePrice(env, `${provider}/${model}`);
  if (!rate) {
    // Never $0: the charge stays owed and is retried until a price exists.
    throw toApiError(new InternalDefectError({ code: "realtime_unpriced", message: `No realtime price for ${provider}/${model}`, cause: undefined }));
  }
  const { usage, audioSeconds, duration } = charge;
  if ("perMinute" in rate) {
    return ((duration ?? audioSeconds) * rate.perMinute) / 60 / 1_000_000;
  }
  return (
    Math.max(
      0,
      (usage.inputText - usage.cachedText) * rate.inputText +
        usage.cachedText * rate.cachedText +
        (usage.inputAudio - usage.cachedAudio) * rate.inputAudio +
        usage.cachedAudio * rate.cachedAudio +
        usage.outputText * rate.outputText +
        usage.outputAudio * rate.outputAudio,
    ) / 1e12
  );
}

export class VoiceCallDO extends DurableObject<Env> {
  private tail: Promise<unknown> = Promise.resolve();
  private sideband?: Sideband;
  private readonly answers = new Map<number, PromiseWithResolvers<ToolAnswer>>();
  private readonly running = new Map<number, AbortController>();

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn);
    this.tail = next.catch(() => {});
    return next;
  }

  private background(fn: () => Promise<unknown>): void {
    this.ctx.waitUntil(this.serial(fn).catch(() => console.error("voice_call_operation_failed")));
  }

  private readStoredRow(): Promise<Row | undefined> {
    return Effect.runPromise(loadVoiceRow(this.ctx.storage).pipe(Effect.mapError(toApiError)));
  }

  private readRow(tenant?: string, agentId?: string): Promise<Row> {
    return Effect.runPromise(requireVoiceRow(this.ctx.storage, tenant, agentId).pipe(Effect.mapError(toApiError)));
  }

  private async save(row: Row): Promise<void> {
    await this.ctx.storage.put("call", row);
    await this.arm(row);
  }

  private openai(options?: { azure?: boolean; baseUrl?: string }) {
    if (options?.azure) {
      return openaiCalls({ baseUrl: options.baseUrl, azure: true });
    }
    return openaiCalls({ baseUrl: testOverrideUrl(this.env, this.env.VOICE_OPENAI_BASE_URL) });
  }

  private eleven(origin = "") {
    return elevenlabsCalls(this.env, origin);
  }

  private async emitEvent(row: Row, event: string, data: Record<string, unknown>): Promise<void> {
    await enqueueWebhookEvent(this.env, row.tenant, event, {
      provider: row.call.provider,
      session: row.call.id,
      agent: row.call.agent,
      subject: row.call.subject,
      metadata: row.call.metadata,
      ...data,
    });
  }

  private async syncIndex(row: Row): Promise<void> {
    await getTenantStub(this.env, row.tenant).updateVoiceCallIndex({
      id: row.call.id,
      state: row.call.state,
      providerCall: row.providerCall ?? null,
    });
    if (row.call.provider === "elevenlabs" && row.providerCall) {
      await getTenantStub(this.env, VOICE_ELEVENLABS_INDEX_DO_NAME).upsertElevenLabsConversation({
        providerCall: row.providerCall,
        callId: row.call.id,
        tenantId: row.tenant,
        state: row.call.state,
      });
    }
  }

  private async resolveProviderKey(
    tenant: string,
    provider: "openai" | "elevenlabs",
    keyScope?: string,
    model?: string,
  ): Promise<{ apiKey: string; platform: boolean; azure?: boolean; baseUrl?: string } | null> {
    const tenantStub = getTenantStub(this.env, tenant);
    const cred = await tenantStub.getProviderSecret(provider, keyScope);
    // A tenant record is used alone: one without an API key never borrows the platform's.
    if (cred) return cred.apiKey ? { apiKey: cred.apiKey, platform: false } : null;
    if (keyScope) return null;
    if (provider === "openai" && model) {
      const azure = resolveAzureRealtime(this.env, model);
      if (azure) return { apiKey: azure.apiKey, platform: true, azure: true, baseUrl: azure.baseUrl };
    }
    const platformKey = provider === "openai" ? this.env.OPENAI_API_KEY : this.env.ELEVENLABS_API_KEY;
    if (platformKey) return { apiKey: platformKey, platform: true };
    return null;
  }

  private async recordCharge(row: Row, charge: VoiceCharge): Promise<number> {
    const { tenant, call } = row;
    const cost = computeVoiceCost(this.env, call.provider, call.model, charge, row.rate);
    const inputTokens = charge.usage.inputText + charge.usage.inputAudio;
    const outputTokens = charge.usage.outputText + charge.usage.outputAudio;
    const tenantStub = getTenantStub(this.env, tenant);
    const actor = row.trustedActor === false ? undefined : (call.subject ?? undefined);
    // MONEY: throw on failure. The caller keeps the persisted `charge:<id>` / `eleven-charge` key, so the
    // CHARGE_RETRY_MS alarm retries this exact charge (same refId, so TenantDO dedupes) until it is acknowledged.
    try {
      await tenantStub.settleUsage({
        responseCount: 0,
        refId: charge.key,
        model: `${call.provider}/${call.model}`,
        inputTokens,
        outputTokens,
        vmMs: 0,
        costUsd: row.platform ? cost : 0,
        note: `voice:${call.id}`,
        agentId: row.v2AgentId ?? undefined,
        actor,
      });
    } catch (error) {
      logSettlementFailure({
        event: "settlement_retry_scheduled",
        source: `voice:${call.provider}`,
        tenantId: tenant,
        refId: charge.key,
        costUsd: row.platform ? cost : 0,
        nextAttemptAt: nowMillis() + CHARGE_RETRY_MS,
        error,
      });
      throw error;
    }
    await this.emitEvent(row, "usage.recorded", {
      agentId: row.v2AgentId,
      actor: actor ?? null,
      model: `${call.provider}/${call.model}`,
      kind: "speech",
      input: inputTokens,
      output: outputTokens,
      audioSeconds: charge.audioSeconds,
      cost: { usd: cost, source: "realtime" },
      context: { ...(row.options.context ?? {}), voiceCall: call.id },
    });
    return cost;
  }

  async createCall(input: {
    id: string;
    tenant: string;
    v2AgentId: string;
    options: VoiceCallInput;
    origin: string;
    trustedActor?: boolean;
  }): Promise<{ call: Call; connect: { sdpAnswer: string } | { signedUrl: string; conversationId: string }; onceSecret?: boolean }> {
    return this.serial(async () => {
      if (await this.ctx.storage.get("call")) {
        throw toApiError(new ConflictError({ code: "voice_call_exists", message: "Voice call already exists" }));
      }
      const { id, tenant, v2AgentId, origin, trustedActor = true } = input;
      const { sdp, ...options } = input.options;
      const { agent, provider } = options;
      const subject = options.subject ?? `agent:${v2AgentId}`;

      const openai = this.openai();
      const eleven = provider === "elevenlabs" ? this.eleven(origin) : undefined;
      const model = options.model ?? (eleven ?? openai).defaultModel;
      const validModel = eleven ? /^[a-zA-Z0-9._-]{1,100}$/.test(model) : openai.models.includes(model);
      if (!validModel) {
        throw toApiError(new BadRequestError({
          code: "realtime_model",
          message: eleven ? "Invalid ElevenLabs realtime model" : `Unknown OpenAI realtime model: ${model}`,
        }));
      }
      if (eleven && options.voice !== undefined && !/^[a-zA-Z0-9_-]{1,100}$/.test(options.voice)) {
        throw toApiError(new BadRequestError({ code: "realtime_voice", message: "Invalid ElevenLabs voice ID" }));
      }
      const requested = options.voice ?? "alloy";
      // The requested voice exactly (ElevenLabs' named voices map to their ids). An OpenAI voice the realtime model
      // does not have is refused, never swapped for another voice.
      const voice = eleven ? eleven.voiceFor[requested] ?? requested : requested;
      if (!eleven && !openai.voices.includes(voice)) {
        throw toApiError(new BadRequestError({ code: "realtime_voice", message: `Unknown realtime voice '${requested}'; use one of ${openai.voices.join(", ")}` }));
      }

      const rate = voicePrice(this.env, `${provider}/${model}`);
      if (!rate) {
        throw toApiError(new BadRequestError({
          code: "realtime_unpriced",
          message: eleven
            ? `Realtime model elevenlabs/${model} has no price configured`
            : `No realtime price for openai/${model}`,
        }));
      }

      let spendLimitUsd = options.spendLimitUsd;
      if (spendLimitUsd !== undefined && (!Number.isFinite(spendLimitUsd) || spendLimitUsd <= 0)) {
        throw toApiError(new InsufficientCreditsError({ code: "insufficient_credits", message: "Voice call spend limit is exhausted" }));
      }

      const key = await this.resolveProviderKey(tenant, provider, eleven ? undefined : options.keyScope, model);
      if (eleven && key && !key.platform) {
        throw toApiError(new BadRequestError({
          code: "realtime_unavailable",
          message: "ElevenLabs calls run on the platform's ElevenLabs key; your own key is not used for them yet",
        }));
      }
      if (!key?.apiKey) {
        throw toApiError(new BadRequestError({
          code: "realtime_unavailable",
          message: eleven
            ? "No platform ElevenLabs key for voice calls"
            : "No OpenAI key for voice calls: configure an OpenAI provider key",
        }));
      }

      if (key.platform) {
        const profile = await getTenantStub(this.env, tenant).getProfile();
        const available = await withFundingReport(this.env, { tenantId: tenant, billing: "platform", surface: "voice" },
          () => assertPlatformFunds(profile, undefined, Boolean(platformCreditReserve(this.env, tenant))));
        if (profile && profile.monthlyCapUsd > 0 && Number.isFinite(available)) spendLimitUsd = Math.min(spendLimitUsd ?? available, available);
      }

      const maxMinutes = eleven
        ? Math.min(options.maxMinutes ?? 30, 30)
        : options.maxMinutes ?? VOICE_LIMITS.maxMinutes.default;
      const now = nowMillis();
      let expiresAt = now + maxMinutes * 60_000;
      let budgetExpiresAt: number | undefined;
      if (spendLimitUsd !== undefined && "perMinute" in rate && rate.perMinute > 0) {
        const perMinuteUsd = rate.perMinute / 1_000_000;
        const budgetMs = Math.max(5_000, Math.floor((spendLimitUsd / perMinuteUsd) * 60_000));
        if (now + budgetMs < expiresAt) {
          budgetExpiresAt = now + budgetMs;
          expiresAt = budgetExpiresAt;
        }
      }
      const call: Call = {
        id,
        agent,
        provider,
        model,
        voice,
        subject,
        maxMinutes,
        spendLimitUsd: spendLimitUsd ?? null,
        state: "connecting",
        startedAt: null,
        endedAt: null,
        expiresAt,
        reason: null,
        turns: 0,
        asks: 0,
        audioSeconds: 0,
        costUsd: 0,
        speakers: options.speakers ?? {},
        metadata: options.metadata ?? {},
      };
      const row: Row = {
        call,
        tenant,
        v2AgentId,
        options,
        platform: key.platform,
        ...(key.azure ? { azure: true } : {}),
        rate,
        trustedActor,
        createdAt: now,
        seq: 0,
        lines: [],
        ...(budgetExpiresAt !== undefined ? { budgetExpiresAt } : {}),
      };

      const limit = Number(this.env.AGENT_VOICE_SESSIONS_PER_TENANT ?? VOICE_LIMITS.perTenant);
      const reservation = await getTenantStub(this.env, tenant).reserveVoiceCall({
        id,
        agentId: v2AgentId,
        provider,
        limit: Number.isSafeInteger(limit) && limit >= 0 ? limit : VOICE_LIMITS.perTenant,
      });
      if (!reservation.ok) {
        throw toApiError(new RateLimitError({ code: "voice_session_limit", message: "Too many concurrent voice calls for this tenant" }));
      }

      await this.save(row);

      const instructions = realtimeInstructions(options.instructions, {
        agent: true,
        group: true,
        forYouFirst: provider === "elevenlabs",
      });

      try {
        if (eleven) {
          const provisionInput = {
            apiKey: key.apiKey,
            model,
            instructions,
            language: options.language,
            voiceId: voice,
          };
          let provisioned = await eleven.provision(provisionInput);
          let signed: { signedUrl: string; conversationId: string };
          try {
            signed = await eleven.signedUrl({
              apiKey: key.apiKey,
              agentId: provisioned.agentId,
            });
          } catch (err) {
            if (provisioned.cached && /HTTP 404\b/.test(err instanceof Error ? err.message : String(err))) {
              await eleven.evictAgent(provisioned.agentId);
              provisioned = await eleven.provision(provisionInput);
              signed = await eleven.signedUrl({
                apiKey: key.apiKey,
                agentId: provisioned.agentId,
              });
            } else {
              throw err;
            }
          }
          row.providerAgent = provisioned.agentId;
          row.providerCall = signed.conversationId;
          row.call.state = "live";
          row.call.startedAt = nowMillis();
          await this.save(row);
          await this.syncIndex(row);
          await this.emitEvent(row, "voice.session.started", { startedAt: row.call.startedAt });
          return {
            call: row.call,
            connect: { signedUrl: signed.signedUrl, conversationId: signed.conversationId },
            onceSecret: true,
          };
        }

        const openaiClient = key.azure ? this.openai({ azure: true, baseUrl: key.baseUrl }) : openai;
        const created = await openaiClient.create(
          {
            sdp: sdp!,
            model,
            voice,
            instructions,
            language: options.language,
            interruptResponse: options.interruptResponse ?? true,
            tools: [ASK_AGENT, STAY_SILENT],
            apiKey: key.apiKey,
          },
          this.sidebandEvents(),
        );
        this.sideband = created.sideband;
        row.providerCall = created.callId;
        row.call.state = "live";
        row.call.startedAt = nowMillis();
        await this.save(row);
        await this.syncIndex(row);
        await this.emitEvent(row, "voice.session.started", { startedAt: row.call.startedAt });
        return {
          call: row.call,
          connect: { sdpAnswer: created.sdpAnswer },
        };
      } catch (error) {
        const detail = redactDetail(error instanceof Error ? error.message : String(error), 300, [key.apiKey]);
        await this.finish(row, { reason: "error", detail });
        throw toApiError(new ProviderError({ code: "realtime_failed", message: detail }));
      }
    });
  }

  async getCall(tenant: string, agentId?: string): Promise<Call> {
    return this.serial(async () => (await this.readRow(tenant, agentId)).call);
  }

  async updateCall(tenant: string, patch: VoiceCallUpdate, agentId?: string): Promise<Call> {
    return this.serial(async () => {
      const row = await this.readRow(tenant, agentId);
      if (patch.speakers !== undefined) row.call.speakers = patch.speakers;
      if (patch.metadata !== undefined) row.call.metadata = patch.metadata;
      await this.save(row);
      return row.call;
    });
  }

  async endCall(tenant: string, reason = "requested", agentId?: string): Promise<Call> {
    return this.serial(async () => {
      const row = await this.readRow(tenant, agentId);
      return this.end(row, { reason });
    });
  }

  async recordTranscript(tenant: string, input: VoiceTranscriptInput, agentId?: string): Promise<{ seq: number }> {
    return this.serial(async () => {
      const row = await this.readRow(tenant, agentId);
      if (row.call.provider === "openai") {
        throw toApiError(new ConflictError({ code: "voice_transcript_sideband", message: "This call's transcripts come from the provider" }));
      }
      if (row.call.state !== "live") {
        throw toApiError(new ConflictError({ code: "voice_call_not_live", message: "The voice call is not live" }));
      }
      const { speaker, text, seconds, startedAt, endedAt } = input;
      const name = Object.hasOwn(row.call.speakers, speaker) ? row.call.speakers[speaker] : speaker;
      row.call.turns++;
      row.call.audioSeconds += seconds ?? 0;
      const result = await this.utterance(row, text, name, {
        speakerId: speaker,
        text,
        seconds,
        startedAt,
        endedAt,
        reported: "client",
      });
      await this.save(row);
      return result;
    });
  }

  private sidebandEvents(): SidebandEvents {
    return {
      responseStarted: (id) =>
        this.background(async () => {
          await this.ctx.storage.put(`response-start:${id}`, nowMillis());
        }),
      responseDone: (id, outcome) =>
        this.background(async () => {
          const row = await this.readRow();
          const at = nowMillis();
          const charge: VoiceCharge = {
            key: `voice_realtime:${row.call.id}:${id}`,
            startedAt: (await this.ctx.storage.get<number>(`response-start:${id}`)) ?? at,
            at,
            usage: outcome.usage,
            audioSeconds: outcome.usage.outputAudio / 20,
          };
          await this.ctx.storage.put(`charge:${id}`, charge);
          await this.arm(row);
          await this.settleResponse(row, id, charge);
        }),
      heard: (id, text, seconds) =>
        this.background(async () => {
          const row = await this.readRow();
          if (row.call.state !== "live" || (await this.ctx.storage.get(`heard:${id}`))) return;
          row.call.audioSeconds += seconds;
          if (text) await this.utterance(row, text, "unlabeled", { text, seconds, reported: "sideband" });
          await this.ctx.storage.put({ call: row, [`heard:${id}`]: true });
        }),
      said: (_id, text) =>
        this.background(async () => {
          const row = await this.readRow();
          if (row.call.state === "live" && text) await this.queueNote(row, "assistant", text);
        }),
      toolCall: (tool) =>
        this.background(async () => {
          if (!tool.id || (await this.ctx.storage.get(`tool:${tool.id}`))) return;
          const row = await this.readRow();
          if (row.call.state !== "live") return;
          await this.ctx.storage.put(`tool:${tool.id}`, true);
          if (tool.name === "ask_agent") {
            await this.ask(row, typeof tool.args.request === "string" ? tool.args.request : "", tool.id);
          } else if (tool.name === "stay_silent") {
            this.sideband?.toolResult(tool.id, '{"ok":true}');
          } else {
            this.sideband?.toolResult(tool.id, JSON.stringify({ error: `No tool named ${tool.name}` }));
            this.sideband?.respond();
          }
        }),
      rateLimits: () => {},
      warning: () => {},
      closed: (_reason, detail) =>
        this.background(async () => {
          this.sideband = undefined;
          const row = await this.readStoredRow();
          if (row && (row.call.state === "live" || row.call.state === "connecting")) {
            await this.end(row, { reason: "error", detail }, false);
          }
        }),
    };
  }

  private roundUsd(amount: number): number {
    return Math.round(amount * 1_000_000) / 1_000_000;
  }

  private migrateLegacyCostBreakdown(row: Row): void {
    if (row.speechCostUsd !== undefined || row.agentCostUsd !== undefined) return;
    if (row.call.costUsd <= 0) return;
    if (row.call.provider === "elevenlabs") {
      // Pre-upgrade live ElevenLabs calls only billed speech at settlement, so any non-zero
      // costUsd before settlement came from prior ask_agent turns.
      if (row.elevenSettledDuration === undefined) {
        row.agentCostUsd = row.call.costUsd;
      } else {
        row.speechCostUsd = row.call.costUsd;
      }
    } else {
      // Pre-upgrade OpenAI Realtime calls accumulated speech turns directly into call.costUsd.
      row.speechCostUsd = row.call.costUsd;
    }
  }

  private priorSpeechCostUsd(row: Row): number {
    this.migrateLegacyCostBreakdown(row);
    if (row.speechCostUsd !== undefined) return row.speechCostUsd;
    return Math.max(0, row.call.costUsd - (row.agentCostUsd ?? 0));
  }

  private syncTotalCost(row: Row): void {
    this.migrateLegacyCostBreakdown(row);
    const speech = row.speechCostUsd ?? 0;
    const agent = row.agentCostUsd ?? 0;
    row.call.costUsd = this.roundUsd(speech + agent);
  }

  private accruedSpeechCostUsd(row: Row, now = nowMillis()): number {
    this.migrateLegacyCostBreakdown(row);
    if (row.call.provider !== "elevenlabs" || row.speechCostUsd !== undefined) {
      return this.priorSpeechCostUsd(row);
    }
    if (row.call.startedAt == null) return 0;
    const rate = voicePrice(this.env, `${row.call.provider}/${row.call.model}`);
    if (!rate || !("perMinute" in rate) || rate.perMinute <= 0) return 0;
    const elapsedSec = this.elapsed(row, now);
    return this.roundUsd((elapsedSec / 60) * (rate.perMinute / 1_000_000));
  }

  private effectiveCostUsd(row: Row, now = nowMillis()): number {
    this.migrateLegacyCostBreakdown(row);
    if (row.call.provider === "elevenlabs") {
      const accrued = this.accruedSpeechCostUsd(row, now) + (row.agentCostUsd ?? 0);
      return this.roundUsd(Math.max(row.call.costUsd, accrued));
    }
    return row.call.costUsd;
  }

  private tightenElevenBudgetDeadline(row: Row, now = nowMillis()): void {
    this.migrateLegacyCostBreakdown(row);
    if (row.call.provider !== "elevenlabs" || row.call.spendLimitUsd == null) return;
    const rate = voicePrice(this.env, `${row.call.provider}/${row.call.model}`);
    if (!rate || !("perMinute" in rate) || rate.perMinute <= 0) return;
    const remainingSpeechUsd = Math.max(0, row.call.spendLimitUsd - (row.agentCostUsd ?? 0));
    const perMinuteUsd = rate.perMinute / 1_000_000;
    const totalAllowedSpeechMs = Math.floor((remainingSpeechUsd / perMinuteUsd) * 60_000);
    const baseStart = row.call.startedAt ?? row.createdAt ?? now;
    const newBudgetExpiresAt = baseStart + totalAllowedSpeechMs;
    if (row.budgetExpiresAt === undefined || newBudgetExpiresAt < row.budgetExpiresAt) {
      row.budgetExpiresAt = newBudgetExpiresAt;
      row.call.expiresAt = Math.min(row.call.expiresAt, newBudgetExpiresAt);
    }
  }

  private async settleResponse(row: Row, id: string, charge: VoiceCharge): Promise<void> {
    if (!(await this.ctx.storage.get(`response:${id}`))) {
      const cost = await this.recordCharge(row, charge);
      row.call.turns++;
      row.speechCostUsd = this.roundUsd(this.priorSpeechCostUsd(row) + cost);
      this.syncTotalCost(row);
      await this.ctx.storage.put({ call: row, [`response:${id}`]: true });
    }
    await this.ctx.storage.delete([`charge:${id}`, `response-start:${id}`]);
    if (
      row.call.state === "live" &&
      row.call.spendLimitUsd != null &&
      row.call.costUsd >= row.call.spendLimitUsd
    ) {
      await this.end(row, { reason: "budget", detail: "Voice call reached its spend limit" }, false).catch(() => {});
      return;
    }
    await this.arm(row);
  }

  async elevenTool(tool: string, request: string, secret: string): Promise<ToolAnswer | undefined> {
    const answer = Promise.withResolvers<ToolAnswer>();
    const awaiting = await this.serial(async () => {
      const row = await this.readStoredRow();
      if (!row || row.call.state !== "live" || !row.providerAgent || (tool !== "ask_agent" && tool !== "stay_silent")) {
        return false;
      }
      const agent = await this.eleven().agentFor(row.providerAgent);
      if (!agent || !equalVoiceSecret(Buffer.from(secret), Buffer.from(agent.toolSecret))) {
        return false;
      }
      if (tool === "stay_silent") answer.resolve({ ok: true });
      else await this.ask(row, request, undefined, answer);
      return true;
    });
    if (awaiting) return answer.promise;
    return undefined;
  }

  async postCall(event: ElevenLabsPostCall): Promise<void> {
    return this.serial(async () => {
      const row = await this.readStoredRow();
      if (!row) return;
      const { data } = event;
      if (row.providerAgent !== data.agent_id || row.providerCall !== data.conversation_id) {
        return;
      }
      if (row.call.state === "ended") {
        if (event.type !== "post_call_transcription" || !row.elevenDeadlineSettled) {
          return;
        }
        const reported = data.metadata?.call_duration_secs;
        const duration = typeof reported === "number" && Number.isFinite(reported) ? Math.max(0, reported) : undefined;
        if (duration === undefined) return;
        const settledDuration = row.elevenSettledDuration ?? row.call.audioSeconds;
        const delta = duration - settledDuration;
        if (delta > 0) {
          await this.reconcileEleven(row, delta, duration);
        } else if (delta < 0) {
          await this.refundEleven(row, duration);
        }
        return;
      }
      if (event.type === "call_initiation_failure") {
        await this.finish(row, {
          reason: "error",
          detail: typeof data.failure_reason === "string" ? redactDetail(data.failure_reason, 300) : undefined,
        });
        return;
      }
      const reported = data.metadata?.call_duration_secs;
      const duration = typeof reported === "number" && Number.isFinite(reported) ? Math.max(0, reported) : undefined;
      const details = duration === undefined ? await this.conversation(row) : undefined;
      const seconds = duration ?? details?.durationSeconds ?? this.elapsed(row, nowMillis());
      const termination =
        typeof data.metadata?.termination_reason === "string"
          ? data.metadata.termination_reason
          : details?.terminationReason ?? "";
      if (!row.call.turns && Array.isArray(data.transcript)) {
        for (const entry of data.transcript as Array<{ role?: string; message?: unknown; time_in_call_secs?: number }>) {
          if (entry?.role !== "user" || typeof entry.message !== "string") continue;
          row.call.turns++;
          await this.utterance(row, entry.message, "unlabeled", {
            text: entry.message,
            reported: "provider",
            secondsIntoCall: entry.time_in_call_secs,
          });
        }
      }
      await this.settleEleven(row, seconds, row.ending ?? { reason: terminationReasonToEnd(termination) });
    });
  }

  private elevenBaseDeadlineAt(row: Row): number {
    const start = row.call.startedAt ?? row.createdAt ?? (row.call.expiresAt - row.call.maxMinutes * 60_000);
    const ended =
      row.call.endedAt !== null
        ? Math.min(row.call.endedAt, start + ELEVENLABS_MAX_DURATION_MS)
        : start + ELEVENLABS_MAX_DURATION_MS;
    return ended + GRACE_MS;
  }

  private elevenDeadlineAt(row: Row): number {
    return Math.max(this.elevenBaseDeadlineAt(row), row.elevenPollAt ?? 0);
  }

  private elapsed(row: Row, now: number): number {
    const start = row.call.startedAt ?? now;
    const end = Math.min(row.call.endedAt ?? now, now, start + ELEVENLABS_MAX_DURATION_MS);
    return Math.max(0, (end - start) / 1000);
  }

  private async conversation(row: Row) {
    if (!row.providerCall) return undefined;
    try {
      const key = await this.resolveProviderKey(row.tenant, "elevenlabs", undefined);
      if (key?.platform) return await this.eleven().conversation(key.apiKey, row.providerCall);
    } catch {
      // Fallback to elapsed duration
    }
    return undefined;
  }

  private async settleEleven(row: Row, seconds: number, by: Ending, deadline = false): Promise<void> {
    const at = nowMillis();
    const chargeKey = "eleven-charge";
    let settlement = await this.ctx.storage.get<{ charge: VoiceCharge; by: Ending }>(chargeKey);
    if (!settlement) {
      settlement = {
        by,
        charge: {
          key: `voice_elevenlabs:${row.call.id}`,
          startedAt: row.call.startedAt ?? at,
          at,
          usage: { ...NO_USAGE },
          audioSeconds: deadline ? seconds : Math.ceil(seconds),
          duration: seconds,
          deadline,
        },
      };
      await this.ctx.storage.put(chargeKey, settlement);
      await this.arm(row);
    }
    await this.commitEleven(row, settlement);
    if (!deadline && settlement.charge.deadline) {
      const settledDuration = settlement.charge.duration ?? settlement.charge.audioSeconds;
      const delta = seconds - settledDuration;
      if (delta > 0) {
        await this.reconcileEleven(row, delta, seconds);
      } else if (delta < 0) {
        await this.refundEleven(row, seconds);
      }
    }
  }

  private async commitEleven(row: Row, settlement: { charge: VoiceCharge; by: Ending }): Promise<void> {
    this.migrateLegacyCostBreakdown(row);
    const cost = await this.recordCharge(row, settlement.charge);
    row.call.audioSeconds = settlement.charge.audioSeconds;
    row.speechCostUsd = this.roundUsd(cost);
    this.syncTotalCost(row);
    row.elevenSettledDuration = settlement.charge.duration ?? settlement.charge.audioSeconds;
    row.elevenDeadlineSettled = settlement.charge.deadline === true;
    await this.finish(row, settlement.by);
    await this.ctx.storage.delete("eleven-charge");
    await this.arm(row);
  }

  private async reconcileEleven(row: Row, deltaSeconds: number, authoritativeDuration: number): Promise<void> {
    if (await this.ctx.storage.get("eleven-reconciled")) return;
    const at = nowMillis();
    const chargeKey = "eleven-reconcile-charge";
    let reconcile = await this.ctx.storage.get<{ charge: VoiceCharge; totalDuration: number }>(chargeKey);
    if (!reconcile) {
      reconcile = {
        totalDuration: authoritativeDuration,
        charge: {
          key: `voice_elevenlabs:${row.call.id}:reconcile`,
          startedAt: row.call.startedAt ?? at,
          at,
          usage: { ...NO_USAGE },
          audioSeconds: Math.ceil(deltaSeconds),
          duration: deltaSeconds,
        },
      };
      await this.ctx.storage.put(chargeKey, reconcile);
      await this.arm(row);
    }
    await this.commitElevenReconcile(row, reconcile);
  }

  private async commitElevenReconcile(
    row: Row,
    reconcile: { charge: VoiceCharge; totalDuration: number },
  ): Promise<void> {
    const cost = await this.recordCharge(row, reconcile.charge);
    row.call.audioSeconds = Math.ceil(reconcile.totalDuration);
    row.speechCostUsd = this.roundUsd(this.priorSpeechCostUsd(row) + cost);
    this.syncTotalCost(row);
    row.elevenSettledDuration = reconcile.totalDuration;
    row.elevenDeadlineSettled = false;
    await this.ctx.storage.put({ call: row, "eleven-reconciled": true });
    await this.ctx.storage.delete("eleven-reconcile-charge");
    await this.arm(row);
  }

  private async refundEleven(row: Row, authoritativeDuration: number): Promise<void> {
    if (await this.ctx.storage.get("eleven-reconciled")) return;
    const at = nowMillis();
    const refundKey = "eleven-reconcile-refund";
    let refund = await this.ctx.storage.get<{
      refId: string;
      refundUsd: number;
      authoritativeCostUsd: number;
      totalDuration: number;
    }>(refundKey);
    if (!refund) {
      const authoritativeCostUsd =
        Math.round(
          computeVoiceCost(this.env, row.call.provider, row.call.model, {
            key: `voice_elevenlabs:${row.call.id}:authoritative`,
            startedAt: row.call.startedAt ?? at,
            at,
            usage: { ...NO_USAGE },
            audioSeconds: Math.ceil(authoritativeDuration),
            duration: authoritativeDuration,
          }, row.rate) * 1_000_000,
        ) / 1_000_000;
      const refundUsd = this.roundUsd(Math.max(0, this.priorSpeechCostUsd(row) - authoritativeCostUsd));
      refund = {
        refId: `voice_elevenlabs:${row.call.id}:refund`,
        refundUsd,
        authoritativeCostUsd,
        totalDuration: authoritativeDuration,
      };
      await this.ctx.storage.put(refundKey, refund);
      await this.arm(row);
    }
    await this.commitElevenRefund(row, refund);
  }

  private async commitElevenRefund(
    row: Row,
    refund: { refId: string; refundUsd: number; authoritativeCostUsd: number; totalDuration: number },
  ): Promise<void> {
    if (row.platform && refund.refundUsd > 0) {
      // MONEY: credit the balance and take the same amount off the original charge's day in one TenantDO transaction,
      // so the monthly cap sees the corrected spend (#1442). An older TenantDO without the method throws; the
      // persisted refund retries on the CHARGE_RETRY_MS alarm. A refund an older release already granted under the
      // same refId is not credited again.
      await getTenantStub(this.env, row.tenant).correctUsageCharge({
        originalRefId: `voice_elevenlabs:${row.call.id}`,
        refId: refund.refId,
        amountUsd: refund.refundUsd,
        model: `${row.call.provider}/${row.call.model}`,
        ...(row.v2AgentId ? { agentId: row.v2AgentId } : {}),
        note: `voice:${row.call.id}:reconcile_refund`,
      });
    }
    this.migrateLegacyCostBreakdown(row);
    row.call.audioSeconds = Math.ceil(refund.totalDuration);
    row.speechCostUsd = refund.authoritativeCostUsd;
    this.syncTotalCost(row);
    row.elevenSettledDuration = refund.totalDuration;
    row.elevenDeadlineSettled = false;
    await this.ctx.storage.put({ call: row, "eleven-reconciled": true });
    await this.ctx.storage.delete("eleven-reconcile-refund");
    await this.arm(row);
  }

  private async end(row: Row, by: Ending, providerClosed = false): Promise<Call> {
    if (row.call.state === "ended") return row.call;
    if (row.call.state !== "ending") {
      row.call.state = "ending";
      row.ending = by;
      row.endingStartedAt = nowMillis();
      row.hangupAttempts = 0;
      if (row.call.provider === "elevenlabs") {
        row.call.reason = by.reason;
        row.call.endedAt = by.reason === "max_duration" ? row.call.expiresAt : nowMillis();
      }
      await this.flushNotes(row);
      await this.save(row);
      await this.syncIndex(row);
    }
    if (row.call.provider === "elevenlabs") return row.call;
    if (row.providerCall) {
      let hangupKey = "";
      try {
        if (row.azure) {
          const azure = azureRealtimeEndpoint(this.env);
          if (!azure) throw new Error("No Azure OpenAI key for hanging up the voice call");
          hangupKey = azure.apiKey;
          await this.openai({ azure: true, baseUrl: azure.baseUrl }).hangup(row.providerCall, azure.apiKey);
        } else {
          const key = await this.resolveProviderKey(row.tenant, "openai", row.options.keyScope);
          if (!key?.apiKey) throw new Error("No OpenAI key for hanging up the voice call");
          hangupKey = key.apiKey;
          await this.openai().hangup(row.providerCall, key.apiKey);
        }
      } catch (error) {
        if (!providerClosed) {
          row.hangupAttempts = (row.hangupAttempts ?? 0) + 1;
          await this.save(row);
          throw toApiError(new ProviderError({
            code: "realtime_failed",
            message: redactDetail(error instanceof Error ? error.message : String(error), 300, hangupKey ? [hangupKey] : []),
          }));
        }
      }
    }
    this.sideband?.close();
    this.sideband = undefined;
    return this.finish(row, row.ending ?? by);
  }

  private async finish(row: Row, by: Ending): Promise<Call> {
    row.call.state = "ended";
    row.call.reason = by.reason;
    row.call.endedAt ??= nowMillis();
    row.lines = [];
    await this.flushNotes(row);
    const { startedAt, endedAt, turns, asks, audioSeconds, costUsd } = row.call;
    await this.emitEvent(row, "voice.session.ended", {
      ...by,
      startedAt,
      endedAt,
      turns,
      asks,
      audioSeconds,
      costUsd,
    });
    await this.syncIndex(row);
    for (const controller of this.running.values()) controller.abort();
    await this.save(row);
    return row.call;
  }

  private async utterance(
    row: Row,
    text: string,
    speaker: string,
    detail: Record<string, unknown>,
  ): Promise<{ seq: number }> {
    const seq = ++row.seq;
    const lines = (detail.reported === "client" ? `${speaker}: ${text}` : text).split(/\r?\n/).filter(Boolean);
    row.lines = [...row.lines, ...lines.map((line) => line.slice(-2000))].slice(-20);
    while (row.lines.length > 1 && row.lines.join("\n").length > 2000) row.lines.shift();
    await this.queueNote(row, speaker, text);
    await this.emitEvent(row, "voice.utterance", { ...detail, seq });
    return { seq };
  }

  private async queueNote(row: Row, speaker: string, text: string): Promise<void> {
    row.noteSeq = (row.noteSeq ?? 0) + 1;
    const id = String(row.noteSeq).padStart(12, "0");
    row.noteAt ??= nowMillis() + NOTE_MS;
    await this.ctx.storage.put({ call: row, [`note:${id}`]: `[Voice call ${row.call.id}, ${speaker}] ${text}` });
    await this.arm(row);
  }

  private async flushNotes(row: Row): Promise<void> {
    const notes = await this.ctx.storage.list<string>({ prefix: "note:" });
    row.noteAt = undefined;
    if (!notes.size) {
      row.noteFailures = 0;
      return;
    }
    const keys = [...notes.keys()];
    const text = [...notes.values()].join("\n");
    try {
      await getAgentStub(this.env, row.v2AgentId).appendPassiveNote(text, {
        voiceCall: row.call.id,
        via: "voice_note",
      });
      await this.ctx.storage.delete(keys);
      row.noteFailures = 0;
    } catch {
      row.noteFailures = (row.noteFailures ?? 0) + 1;
      if (row.call.state === "ended" && row.noteFailures >= MAX_ENDED_NOTE_RETRIES) {
        await this.ctx.storage.delete(keys);
        row.noteAt = undefined;
      } else {
        row.noteAt = nowMillis() + NOTE_RETRY_MS;
      }
    }
  }

  private async ask(
    row: Row,
    request: string,
    tool?: string,
    answer?: PromiseWithResolvers<ToolAnswer>,
  ): Promise<void> {
    const cleaned = request.trim();
    const n = ++row.call.asks;
    const started = nowMillis();
    const ask: Ask = { n, started, request: cleaned, tool, pending: false };
    await this.ctx.storage.put({ call: row, [`ask:${n}`]: ask });
    if (answer) this.answers.set(n, answer);
    await this.arm(row);
    if (!cleaned) {
      await this.reply(row, n, "empty", "");
      return;
    }
    const spentSoFar = this.effectiveCostUsd(row, started);
    const remainingBudget =
      row.call.spendLimitUsd != null ? Math.max(0, this.roundUsd(row.call.spendLimitUsd - spentSoFar)) : undefined;
    if (remainingBudget !== undefined && remainingBudget <= 0) {
      await this.reply(row, n, "error", "");
      if (row.call.state === "live") {
        await this.end(row, { reason: "budget", detail: "Voice call reached its spend limit" }, false).catch(() => {});
      }
      return;
    }
    const controller = new AbortController();
    this.running.set(n, controller);
    const recent = row.lines.length ? `[Recent voice transcript]\n${row.lines.join("\n")}\n\n` : "";
    const prompt = recent + askPrompt(cleaned);
    const v2AgentId = row.v2AgentId;
    const actor = row.trustedActor === false ? undefined : row.call.subject;
    const callId = row.call.id;
    const keyScope = row.options.keyScope;

    this.ctx.waitUntil(
      this.runAgentAsk(
        { v2AgentId, callId, n, prompt, actor, keyScope, spendLimitUsd: remainingBudget },
        controller.signal,
      )
        .then((result) =>
          this.serial(async () => {
            const current = await this.readStoredRow();
            if (!current) return;
            if (result.costUsd > 0) {
              this.migrateLegacyCostBreakdown(current);
              if (current.call.provider !== "elevenlabs" && current.speechCostUsd === undefined) {
                current.speechCostUsd = this.priorSpeechCostUsd(current);
              }
              current.agentCostUsd = this.roundUsd((current.agentCostUsd ?? 0) + result.costUsd);
              this.syncTotalCost(current);
              this.tightenElevenBudgetDeadline(current);
              await this.ctx.storage.put("call", current);
              await this.arm(current);
            }
            await this.reply(current, n, result.outcome, result.reply);
            if (
              current.call.state === "live" &&
              current.call.spendLimitUsd != null &&
              this.effectiveCostUsd(current) >= current.call.spendLimitUsd
            ) {
              await this.end(current, { reason: "budget", detail: "Voice call reached its spend limit" }, false).catch(
                () => {},
              );
            }
          }),
        )
        .catch(() => console.error("voice_call_ask_failed")),
    );
  }

  private async runAgentAsk(
    input: {
      v2AgentId: string;
      callId: string;
      n: number;
      prompt: string;
      actor?: string;
      keyScope?: string;
      spendLimitUsd?: number;
    },
    signal: AbortSignal,
  ): Promise<{ outcome: "ok" | "error" | "timeout"; reply: string; costUsd: number }> {
    try {
      const stub = getAgentStub(this.env, input.v2AgentId);
      const started = await stub.startRun({
        prompt: input.prompt,
        ...(input.actor !== undefined ? { actor: input.actor } : {}),
        idempotencyKey: `voice-ask:${input.callId}:${input.n}`,
        whileRunning: "queue",
        wait: false,
        ...(input.spendLimitUsd !== undefined ? { spendLimitUsd: input.spendLimitUsd } : {}),
        ...(input.keyScope ? { keyScope: input.keyScope } : {}),
      });
      const runId = started.id;
      let current = started;
      const deadline = nowMillis() + LATE_MS;
      while (nowMillis() < deadline && !signal.aborted) {
        if (current.status === "completed") {
          const text = (current.text ?? "").slice(0, 4000).trim();
          return { outcome: "ok", reply: text, costUsd: Number(current.usage?.costUsd ?? 0) };
        }
        if (current.status === "failed" || current.status === "cancelled" || current.status === "input_required") {
          return { outcome: "error", reply: "", costUsd: Number(current.usage?.costUsd ?? 0) };
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
        if (signal.aborted) break;
        current = await stub.getRun(runId);
      }
      return { outcome: "timeout", reply: "", costUsd: Number(current.usage?.costUsd ?? 0) };
    } catch {
      return { outcome: signal.aborted ? "timeout" : "error", reply: "", costUsd: 0 };
    }
  }

  private async reply(
    row: Row,
    n: number,
    outcome: "ok" | "empty" | "error" | "timeout",
    reply: string,
  ): Promise<void> {
    const key = `ask:${n}`;
    const ask = await this.ctx.storage.get<Ask>(key);
    if (!ask) return;
    this.running.get(n)?.abort();
    this.running.delete(n);
    const answer = this.answers.get(n);
    this.answers.delete(n);
    const ok = outcome === "ok";
    const said = reply || EMPTY_REPLY;
    const result: ToolAnswer = ok
      ? { reply: said }
      : { error: outcome === "empty" ? EMPTY_REQUEST : ASK_FAILED };
    if (row.call.state !== "ended") {
      if (!ask.pending) {
        answer?.resolve(result);
        if (ask.tool) {
          this.sideband?.toolResult(ask.tool, JSON.stringify(result));
          this.sideband?.respond();
        }
      } else if (ask.tool && outcome !== "timeout") {
        this.sideband?.note(ok ? lateReply(ask.request, said) : lateFailure(ask.request));
        this.sideband?.respond(ok ? LATE_REPLY : LATE_FAILURE);
      }
      await this.emitEvent(row, "voice.agent.replied", {
        ask: n,
        outcome,
        ms: nowMillis() - ask.started,
        late: ask.pending,
        replyChars: reply.length,
        ...(ask.pending && !ask.tool && outcome !== "timeout" ? { reply: ok ? said : ASK_FAILED } : {}),
      });
    } else {
      answer?.resolve({ error: ASK_FAILED });
    }
    await this.ctx.storage.delete(key);
    await this.arm(row);
  }

  private async arm(row: Row): Promise<void> {
    const { state, expiresAt } = row.call;
    const now = nowMillis();
    const current = await this.ctx.storage.getAlarm();
    const next = [row.noteAt ?? Infinity];
    if (state === "live" || state === "connecting") next.push(expiresAt);
    if (state === "live" && row.call.provider === "openai") {
      // Periodic watchdog so a DO eviction/restart (losing this.sideband) hangs up promptly.
      const watchdogAt =
        current !== null && current > now && current <= now + OPENAI_WATCHDOG_MS
          ? current
          : now + OPENAI_WATCHDOG_MS;
      next.push(watchdogAt);
    }
    if (state === "ending") {
      next.push(row.call.provider === "elevenlabs" ? this.elevenDeadlineAt(row) : now + ENDING_RETRY_MS);
    }
    for (const ask of (await this.ctx.storage.list<Ask>({ prefix: "ask:" })).values()) {
      next.push(ask.started + (ask.pending ? LATE_MS : PENDING_MS));
    }
    if (
      (await this.ctx.storage.list({ prefix: "charge:", limit: 1 })).size ||
      (await this.ctx.storage.get("eleven-charge")) ||
      (await this.ctx.storage.get("eleven-reconcile-charge")) ||
      (await this.ctx.storage.get("eleven-reconcile-refund"))
    ) {
      next.push(now + CHARGE_RETRY_MS);
    }
    const at = Math.min(...next);
    if (Number.isFinite(at)) {
      if (current !== at) await this.ctx.storage.setAlarm(at);
    } else if (current !== null) {
      await this.ctx.storage.deleteAlarm();
    }
  }

  override alarm(): Promise<void> {
    return this.serial(async () => {
      try {
        await this.sweep();
      } catch (error) {
        await this.ctx.storage.setAlarm(nowMillis() + ALARM_ERROR_RETRY_MS);
        throw error;
      }
    });
  }

  private async sweep(): Promise<void> {
    const row = await this.readStoredRow();
    if (!row) return;
    const now = nowMillis();
    const wasEnding = row.call.state === "ending";
    let hangupAttempted = false;
    if (row.noteAt !== undefined && row.noteAt <= now) {
      await this.flushNotes(row);
      await this.ctx.storage.put("call", row);
    }
    for (const [key, ask] of await this.ctx.storage.list<Ask>({ prefix: "ask:" })) {
      if (now >= ask.started + LATE_MS || row.call.state === "ended") {
        await this.reply(row, ask.n, "timeout", "");
      } else if (!ask.pending && now >= ask.started + PENDING_MS) {
        await this.ctx.storage.put(key, { ...ask, pending: true });
        this.answers.get(ask.n)?.resolve({ reply: PENDING });
        if (ask.tool) {
          this.sideband?.toolResult(ask.tool, JSON.stringify({ pending: PENDING }));
          this.sideband?.respond();
        }
      }
    }
    for (const [key, charge] of await this.ctx.storage.list<VoiceCharge>({ prefix: "charge:" })) {
      try {
        await this.settleResponse(row, key.slice("charge:".length), charge);
      } catch {
        // Logged in recordCharge; the charge key stays and arm() below schedules the next CHARGE_RETRY_MS attempt.
      }
    }
    if (row.call.state === "live" && row.call.provider === "openai" && !this.sideband && row.call.expiresAt > now) {
      hangupAttempted = true;
      try {
        await this.end(row, { reason: "error", detail: "The realtime connection closed" }, false);
      } catch {
        // Leave state = "ending" so ENDING_RETRY_MS retries hangup.
      }
    }
    if (row.call.state === "live" && row.call.expiresAt <= now) {
      const budgetHit = row.budgetExpiresAt !== undefined && now >= row.budgetExpiresAt;
      if (row.call.provider === "openai") hangupAttempted = true;
      try {
        await this.end(
          row,
          budgetHit ? { reason: "budget", detail: "Voice call reached its spend limit" } : { reason: "max_duration" },
          false,
        );
      } catch {
        // Leave state = "ending" so ENDING_RETRY_MS retries hangup.
      }
    }
    if (row.call.state === "connecting" && row.call.expiresAt <= now) {
      await this.finish(row, { reason: "error", detail: "The call did not connect" });
    }
    const settlement = await this.ctx.storage.get<{ charge: VoiceCharge; by: Ending }>("eleven-charge");
    if (settlement) {
      if (row.call.state !== "ended") {
        try {
          await this.commitEleven(row, settlement);
        } catch {
          // Logged in recordCharge; `eleven-charge` stays and arm() below schedules the next CHARGE_RETRY_MS attempt.
        }
      } else {
        await this.ctx.storage.delete("eleven-charge");
      }
    } else if (
      row.call.state === "ending" &&
      row.call.provider === "elevenlabs" &&
      this.elevenDeadlineAt(row) <= now
    ) {
      const details = await this.conversation(row);
      const status = details?.status?.toLowerCase();
      const pollAttempts = row.elevenPollAttempts ?? 0;
      const pollDeadline = this.elevenBaseDeadlineAt(row) + ELEVENLABS_MAX_POLL_WINDOW_MS;
      if (
        status &&
        ELEVENLABS_ACTIVE_STATUSES.has(status) &&
        pollAttempts < ELEVENLABS_MAX_POLL_ATTEMPTS &&
        now < pollDeadline
      ) {
        row.elevenPollAttempts = pollAttempts + 1;
        row.elevenPollAt = now + ELEVENLABS_POLL_RETRY_MS;
        await this.ctx.storage.put("call", row);
      } else {
        row.elevenPollAt = undefined;
        try {
          await this.settleEleven(
            row,
            details?.durationSeconds ?? this.elapsed(row, now),
            { ...(row.ending ?? { reason: "max_duration" }), detail: "settled at the deadline: no post-call report" },
            true,
          );
        } catch {
          // Logged in recordCharge; `eleven-charge` is persisted and arm() below schedules the next CHARGE_RETRY_MS attempt.
        }
      }
    }
    const reconcile = await this.ctx.storage.get<{ charge: VoiceCharge; totalDuration: number }>(
      "eleven-reconcile-charge",
    );
    if (reconcile) {
      if (!(await this.ctx.storage.get("eleven-reconciled"))) {
        try {
          await this.commitElevenReconcile(row, reconcile);
        } catch {
          // Logged in recordCharge; `eleven-reconcile-charge` stays and arm() below schedules the next CHARGE_RETRY_MS attempt.
        }
      } else {
        await this.ctx.storage.delete("eleven-reconcile-charge");
      }
    }
    const reconcileRefund = await this.ctx.storage.get<{
      refId: string;
      refundUsd: number;
      authoritativeCostUsd: number;
      totalDuration: number;
    }>("eleven-reconcile-refund");
    if (reconcileRefund) {
      if (!(await this.ctx.storage.get("eleven-reconciled"))) {
        try {
          await this.commitElevenRefund(row, reconcileRefund);
        } catch {
          // Keep `eleven-reconcile-refund` so arm() below schedules the next CHARGE_RETRY_MS attempt.
        }
      } else {
        await this.ctx.storage.delete("eleven-reconcile-refund");
      }
    }
    if (wasEnding && !hangupAttempted && row.call.state === "ending" && row.call.provider === "openai") {
      const attempts = row.hangupAttempts ?? 0;
      const started = row.endingStartedAt ?? row.call.endedAt ?? now;
      const forceFinish = attempts >= MAX_HANGUP_ATTEMPTS || now >= started + MAX_HANGUP_RETRY_MS;
      try {
        await this.end(row, row.ending ?? { reason: "error" }, forceFinish);
      } catch {
        // Still within retry budget; arm() below schedules the next ENDING_RETRY_MS attempt.
      }
    }
    await this.arm(row);
  }
}
