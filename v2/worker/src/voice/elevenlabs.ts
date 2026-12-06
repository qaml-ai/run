import { createHash, randomBytes } from "node:crypto";
import { testOverrideUrl } from "../lib/runtime-env.ts";
import { elevenlabsLanguage } from "../lib/language.ts";
import { redactDetail } from "../lib/voice-socket.ts";
import { openSecret, sealSecret, vaultSecret } from "../crypto.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import type { Env } from "../types.ts";
import { ASK_AGENT, STAY_SILENT } from "./prompts.ts";

export const VOICE_ELEVENLABS_INDEX_DO_NAME = "camelrun:voice-elevenlabs-index";
export const ELEVENLABS_INBOUND_PATH = "/v2/voice/providers/elevenlabs";

export type ElevenLabsPostCall = {
  type: string;
  data: {
    agent_id: string;
    conversation_id: string;
    failure_reason?: unknown;
    metadata?: { call_duration_secs?: unknown; termination_reason?: unknown };
    transcript?: unknown;
  };
};

type ProvisionInput = {
  apiKey: string;
  model: string;
  instructions: string;
  language?: string;
  voiceId: string;
};

type ConversationInfo = {
  durationSeconds?: number;
  status?: string;
  terminationReason?: string;
};

const JESSICA = "cgSgspJ2msm6clMCkdW9";
const VOICE_FOR: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(
    Object.create(null),
    Object.fromEntries(
      ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar", "nova", "onyx", "fable"].map(
        (name) => [name, JESSICA],
      ),
    ),
  ),
);

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const num = (v: unknown) => (typeof v === "number" ? v : undefined);
const bool = (v: unknown) => (typeof v === "boolean" ? v : undefined);
const strOrNull = (v: unknown) => (typeof v === "string" || v === null ? v : undefined);

async function probeSection<T>(
  apiKey: string | undefined,
  fn: () => Promise<T>,
  needsKey = true,
): Promise<({ ok: true } & T) | { ok: false; error: string }> {
  if (needsKey && !apiKey) return { ok: false, error: "ELEVENLABS_API_KEY is not configured" };
  try {
    return { ok: true, ...(await fn()) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function terminationReasonToEnd(text: string): "max_duration" | "client" | "agent" | "provider" {
  if (/max call duration/i.test(text)) return "max_duration";
  if (/end_call/i.test(text)) return "agent";
  if (/client disconnected|ended by the user/i.test(text)) return "client";
  return "provider";
}

export function elevenlabsCalls(env: Env, origin: string) {
  const base = (testOverrideUrl(env, env.VOICE_ELEVENLABS_BASE_URL) ?? "https://api.elevenlabs.io").replace(/\/+$/, "");
  const publicBase = (env.VOICE_PUBLIC_URL ?? origin).replace(/\/+$/, "");
  const inbound = publicBase + ELEVENLABS_INBOUND_PATH;
  const indexStub = getTenantStub(env, VOICE_ELEVENLABS_INDEX_DO_NAME);

  async function api<T>(apiKey: string, stage: string, path: string, body?: unknown, method?: string): Promise<T | undefined> {
    try {
      const response = await fetch(base + path, {
        headers: { "xi-api-key": apiKey, "Content-Type": "application/json" },
        ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        ...(method ? { method } : {}),
        signal: AbortSignal.timeout(20_000),
        redirect: "manual",
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
      return response.status === 204 ? undefined : ((await response.json()) as T);
    } catch (error) {
      const secret = (body as { tool_config?: { api_schema: { request_headers: Record<string, string> } } } | undefined)
        ?.tool_config?.api_schema.request_headers["X-Voice-Tool-Secret"];
      throw new Error(
        `ElevenLabs ${stage}: ${redactDetail(error instanceof Error ? error.message : String(error), 250, secret ? [apiKey, secret] : [apiKey])}`,
      );
    }
  }

  async function ensureWebhook(apiKey: string, keyHash: string): Promise<string> {
    const existing = await indexStub.getElevenLabsWebhook(keyHash);
    if (existing) return existing.webhookId;
    const created = await api<{ webhook_id: string; webhook_secret: string }>(
      apiKey,
      "register webhook",
      "/v1/workspace/webhooks",
      {
        settings: { name: "camelRun voice calls", webhook_url: `${inbound}/post-call`, auth_type: "hmac" },
      },
    );
    if (!created?.webhook_secret) throw new Error("ElevenLabs returned no webhook secret");
    if (!created.webhook_id) throw new Error("ElevenLabs returned no webhook id");
    const sealed = await sealSecret(created.webhook_secret, vaultSecret(env));
    const saved = await indexStub.putElevenLabsWebhook({
      keyHash,
      webhookId: created.webhook_id,
      sealedSecret: sealed,
    });
    return saved.webhookId;
  }

  return {
    defaultModel: "gemini-3.1-flash-lite" as const,
    voices: [JESSICA] as readonly string[],
    voiceFor: VOICE_FOR,
    async provision(input: ProvisionInput): Promise<{ agentId: string; toolSecret: string; cached: boolean }> {
      const keyHash = hash(input.apiKey);
      const personaHash = hash(input.instructions);
      const cached = await indexStub.findElevenLabsAgent({ keyHash, model: input.model, personaHash });
      if (cached) {
        return {
          agentId: cached.agentId,
          toolSecret: await openSecret(cached.sealedToolSecret, vaultSecret(env)),
          cached: true,
        };
      }
      const webhookId = await ensureWebhook(input.apiKey, keyHash);
      const toolSecret = randomBytes(24).toString("base64url");
      const toolIds: string[] = [];
      for (const tool of [ASK_AGENT, STAY_SILENT]) {
        const ask = tool === ASK_AGENT;
        const created = await api<{ id: string }>(input.apiKey, `create ${tool.name} tool`, "/v1/convai/tools", {
          tool_config: {
            type: "webhook",
            name: tool.name,
            description: tool.description,
            api_schema: {
              url: `${inbound}/tools/${tool.name}`,
              method: "POST",
              content_type: "application/json",
              request_headers: { "X-Voice-Tool-Secret": toolSecret },
              request_body_schema: {
                type: "object",
                required: ask ? ["request", "conversation_id"] : ["conversation_id"],
                properties: {
                  ...(ask ? { request: (ASK_AGENT.parameters.properties as Record<string, unknown>).request } : {}),
                  conversation_id: { type: "string", dynamic_variable: "system__conversation_id" },
                },
              },
            },
            response_timeout_secs: 60,
            pre_tool_speech: ask ? "force" : "off",
            execution_mode: "immediate",
          },
        });
        if (!created?.id) throw new Error(`ElevenLabs returned no ${tool.name} tool id`);
        toolIds.push(created.id);
      }
      const created = await api<{ agent_id: string }>(input.apiKey, "create agent", "/v1/convai/agents/create", {
        name: `camelRun voice ${input.model} ${personaHash.slice(0, 8)}`,
        conversation_config: {
          agent: {
            first_message: "",
            language: elevenlabsLanguage(input.language) ?? "en",
            prompt: {
              prompt: input.instructions,
              llm: input.model,
              temperature: 0.3,
              tool_ids: toolIds,
              ...(input.model === "gemini-2.5-flash-lite" || input.model === "gemini-3.1-flash-lite"
                ? { thinking_budget: 0 }
                : {}),
            },
          },
          asr: { user_input_audio_format: "pcm_16000" },
          tts: {
            voice_id: VOICE_FOR[input.voiceId] ?? input.voiceId,
            model_id: "eleven_v4_turbo",
            agent_output_audio_format: "pcm_24000",
          },
          turn: { turn_eagerness: "normal", turn_timeout: 7, silence_end_call_timeout: -1 },
          conversation: {
            max_duration_seconds: 1800,
            client_events: [
              "conversation_initiation_metadata",
              "ping",
              "audio",
              "interruption",
              "user_transcript",
              "agent_response",
              "agent_response_complete",
              "client_error",
            ],
          },
        },
        platform_settings: {
          auth: { enable_auth: true },
          privacy: { record_voice: false },
          overrides: { conversation_config_override: { tts: { voice_id: true }, agent: { language: true } } },
          workspace_overrides: {
            webhooks: {
              post_call_webhook_id: webhookId,
              events: ["transcript", "call_initiation_failure"],
              send_audio: false,
            },
          },
        },
      });
      if (!created?.agent_id) throw new Error("ElevenLabs returned no agent id");
      const sealedToolSecret = await sealSecret(toolSecret, vaultSecret(env));
      const saved = await indexStub.putElevenLabsAgent({
        keyHash,
        model: input.model,
        personaHash,
        agentId: created.agent_id,
        sealedToolSecret,
      });
      return {
        agentId: saved.agentId,
        toolSecret: await openSecret(saved.sealedToolSecret, vaultSecret(env)),
        cached: false,
      };
    },
    async evictAgent(agentId: string): Promise<boolean> {
      return indexStub.deleteElevenLabsAgent(agentId);
    },
    async signedUrl(input: { apiKey: string; agentId: string }): Promise<{ signedUrl: string; conversationId: string }> {
      const query = new URLSearchParams({ agent_id: input.agentId, include_conversation_id: "true" });
      const result = await api<{ signed_url: string; conversation_id?: string | null }>(
        input.apiKey,
        "signed URL",
        `/v1/convai/conversation/get-signed-url?${query}`,
      );
      if (typeof result?.signed_url !== "string") throw new Error("ElevenLabs returned no signed URL");
      let conversationId = result.conversation_id;
      if (typeof conversationId !== "string" || !conversationId) {
        try {
          conversationId = new URL(result.signed_url).searchParams.get("conversation_id");
        } catch {
          throw new Error("ElevenLabs returned an invalid signed URL");
        }
      }
      if (!conversationId) throw new Error("ElevenLabs returned no conversation id");
      return { signedUrl: result.signed_url, conversationId };
    },
    async conversation(apiKey: string, conversationId: string): Promise<ConversationInfo> {
      const result = await api<{
        status?: unknown;
        metadata?: { call_duration_secs?: unknown; termination_reason?: unknown };
      }>(apiKey, "get conversation", `/v1/convai/conversations/${encodeURIComponent(conversationId)}`);
      const duration = num(result?.metadata?.call_duration_secs);
      return {
        durationSeconds: duration !== undefined && Number.isFinite(duration) ? Math.max(0, duration) : undefined,
        status: str(result?.status),
        terminationReason: str(result?.metadata?.termination_reason),
      };
    },
    async agentFor(agentId: string): Promise<{ keyHash: string; toolSecret: string } | undefined> {
      const row = await indexStub.getElevenLabsAgentById(agentId);
      if (!row) return undefined;
      return { keyHash: row.keyHash, toolSecret: await openSecret(row.sealedToolSecret, vaultSecret(env)) };
    },
    async webhookSecret(keyHash: string): Promise<string | undefined> {
      const row = await indexStub.getElevenLabsWebhook(keyHash);
      if (!row) return undefined;
      return openSecret(row.sealedSecret, vaultSecret(env));
    },
    async diagnose(
      apiKey?: string,
      options?: { conversationsPageSize?: number; cursor?: string },
    ): Promise<Record<string, unknown>> {
      const keyHash = apiKey ? hash(apiKey) : null;
      const rawPageSize = Number(options?.conversationsPageSize ?? 10);
      const conversationsPageSize = Number.isFinite(rawPageSize)
        ? Math.max(1, Math.min(100, Math.trunc(rawPageSize)))
        : 10;
      const cursor = options?.cursor?.trim() || undefined;

      type AgentDetail = {
        agent_id?: string;
        name?: string;
        archived?: boolean;
        conversation_config?: {
          agent?: { prompt?: { llm?: string; thinking_budget?: number; tool_ids?: string[] } };
          tts?: { model_id?: string; voice_id?: string };
        };
        platform_settings?: {
          auth?: { enable_auth?: boolean };
          workspace_overrides?: { webhooks?: { post_call_webhook_id?: string | null } };
        };
      };

      const [subscription, agentsListResult, conversations, cacheResult] = await Promise.all([
        probeSection(apiKey, async () => {
          const sub = (await api<Record<string, unknown>>(apiKey!, "get subscription", "/v1/user/subscription")) ?? {};
          const characterCount = num(sub.character_count);
          const characterLimit = num(sub.character_limit);
          const canExtendCharacterLimit = bool(sub.can_extend_character_limit);
          const nextResetUnix = num(sub.next_character_count_reset_unix);
          const hasCounts = characterCount !== undefined && characterLimit !== undefined;
          return {
            tier: str(sub.tier),
            status: str(sub.status),
            characterCount,
            characterLimit,
            charactersRemaining: hasCounts ? Math.max(0, characterLimit - characterCount) : undefined,
            percentUsed: hasCounts && characterLimit > 0 ? Math.round((characterCount / characterLimit) * 10000) / 100 : undefined,
            quotaExhausted: hasCounts && characterCount >= characterLimit && canExtendCharacterLimit === false,
            nextCharacterCountResetUnix: nextResetUnix,
            nextCharacterCountResetAt: nextResetUnix !== undefined ? new Date(nextResetUnix * 1000).toISOString() : undefined,
            canExtendCharacterLimit,
            allowedToExtendCharacterLimit: bool(sub.allowed_to_extend_character_limit),
            currency: strOrNull(sub.currency),
            billingPeriod: strOrNull(sub.billing_period),
            characterRefreshPeriod: strOrNull(sub.character_refresh_period),
            nextInvoice: sub.next_invoice ?? undefined,
          };
        }),
        probeSection(apiKey, async () => {
          const list = await api<{
            agents?: Array<{ agent_id?: string; name?: string; archived?: boolean; created_at_unix_secs?: number; last_call_time_unix_secs?: number }>;
            has_more?: boolean;
          }>(apiKey!, "list agents", "/v1/convai/agents?page_size=20");
          return { agents: list?.agents ?? [], hasMore: Boolean(list?.has_more) };
        }),
        probeSection(apiKey, async () => {
          const query = new URLSearchParams({ page_size: String(conversationsPageSize), ...(cursor ? { cursor } : {}) });
          const list = await api<{
            conversations?: Array<{
              conversation_id?: string;
              agent_id?: string;
              agent_name?: string;
              status?: string;
              call_successful?: string;
              start_time_unix_secs?: number;
              call_duration_secs?: number;
              message_count?: number;
            }>;
            has_more?: boolean;
            next_cursor?: string | null;
          }>(apiKey!, "list conversations", `/v1/convai/conversations?${query}`);
          const convs = list?.conversations ?? [];
          const detailEntries = await Promise.all(
            convs.slice(0, 3).map(async (c) =>
              c.conversation_id
                ? ([
                    c.conversation_id,
                    await api<Record<string, unknown>>(
                      apiKey!,
                      `get conversation ${c.conversation_id}`,
                      `/v1/convai/conversations/${encodeURIComponent(c.conversation_id)}`,
                    ).catch(() => undefined),
                  ] as const)
                : undefined,
            ),
          );
          const detailMap = new Map(
            detailEntries.filter((e): e is readonly [string, Record<string, unknown>] => Boolean(e?.[1])),
          );
          return {
            count: convs.length,
            hasMore: Boolean(list?.has_more),
            nextCursor: str(list?.next_cursor) ?? null,
            items: convs.map((c) => {
              const detail = c.conversation_id ? detailMap.get(c.conversation_id) : undefined;
              const meta = detail?.metadata as Record<string, unknown> | undefined;
              return {
                conversationId: c.conversation_id ?? "",
                agentId: c.agent_id,
                agentName: c.agent_name,
                status: str(detail?.status) ?? c.status,
                callSuccessful: c.call_successful,
                startTimeUnixSecs: c.start_time_unix_secs,
                callDurationSecs: c.call_duration_secs,
                messageCount: c.message_count,
                terminationReason: str(meta?.termination_reason),
                failureReason: str(detail?.failure_reason) ?? str(meta?.error),
                error: meta?.error ?? undefined,
              };
            }),
          };
        }),
        probeSection(apiKey, () => indexStub.listElevenLabsCache(), false),
      ]);

      // Fetch details for up to 10 agents (prioritizing cached agents, then remote listed agents)
      const detailIds = [...new Set([
        ...(cacheResult.ok ? cacheResult.agents.map((a) => a.agentId) : []),
        ...(agentsListResult.ok ? agentsListResult.agents.map((a) => a.agent_id).filter((id): id is string => Boolean(id)) : []),
      ])].slice(0, 10);
      type AgentDetailResult = { ok: true; detail: AgentDetail } | { ok: false; missing: boolean; error: string };
      const detailsByAgentId = new Map<string, AgentDetailResult>(
        apiKey
          ? await Promise.all(
              detailIds.map(async (id): Promise<[string, AgentDetailResult]> => {
                try {
                  const detail = (await api<AgentDetail>(apiKey, `get agent ${id}`, `/v1/convai/agents/${encodeURIComponent(id)}`)) ?? {};
                  return [id, { ok: true, detail }];
                } catch (err) {
                  const error = err instanceof Error ? err.message : String(err);
                  return [id, { ok: false, missing: /HTTP 404\b/.test(error), error }];
                }
              }),
            )
          : [],
      );

      return {
        configured: Boolean(apiKey),
        baseUrl: base,
        publicUrl: publicBase,
        subscription,
        agents: agentsListResult.ok
          ? {
              ok: true as const,
              count: agentsListResult.agents.length,
              hasMore: agentsListResult.hasMore,
              items: agentsListResult.agents.map((a) => {
                const res = a.agent_id ? detailsByAgentId.get(a.agent_id) : undefined;
                const d = res?.ok ? res.detail : undefined;
                const prompt = d?.conversation_config?.agent?.prompt;
                return {
                  agentId: a.agent_id ?? "",
                  name: a.name ?? d?.name,
                  archived: d?.archived ?? a.archived,
                  createdAtUnixSecs: a.created_at_unix_secs,
                  lastCallTimeUnixSecs: a.last_call_time_unix_secs,
                  llm: prompt?.llm,
                  thinkingBudget: prompt?.thinking_budget,
                  ttsModelId: d?.conversation_config?.tts?.model_id,
                  ttsVoiceId: d?.conversation_config?.tts?.voice_id,
                  toolCount: prompt?.tool_ids?.length,
                  enableAuth: d?.platform_settings?.auth?.enable_auth,
                  postCallWebhookId: d?.platform_settings?.workspace_overrides?.webhooks?.post_call_webhook_id,
                  ...(res && !res.ok ? { detailError: res.error } : {}),
                };
              }),
            }
          : agentsListResult,
        conversations,
        cache: cacheResult.ok
          ? {
              ok: true as const,
              platformKeyHashPrefix: keyHash ? keyHash.slice(0, 12) : null,
              agents: cacheResult.agents.map((a) => {
                const res = detailsByAgentId.get(a.agentId);
                const d = res?.ok ? res.detail : undefined;
                return {
                  agentId: a.agentId,
                  model: a.model,
                  personaHash: a.personaHash,
                  keyMatchesPlatform: keyHash ? a.keyHash === keyHash : false,
                  createdAt: a.createdAt,
                  lastUsedAt: a.lastUsedAt,
                  ...(res
                    ? res.ok
                      ? {
                          remoteStatus: "ok" as const,
                          remoteArchived: d?.archived ?? false,
                          remoteLlm: d?.conversation_config?.agent?.prompt?.llm,
                          remoteTtsModelId: d?.conversation_config?.tts?.model_id,
                        }
                      : { remoteStatus: res.missing ? ("missing" as const) : ("error" as const), remoteError: res.error }
                    : {}),
                };
              }),
              webhooks: cacheResult.webhooks.map((w) => ({
                webhookId: w.webhookId,
                keyMatchesPlatform: keyHash ? w.keyHash === keyHash : false,
                createdAt: w.createdAt,
              })),
            }
          : cacheResult,
      };
    },
    async resetCache(filter?: {
      agentId?: string;
      model?: string;
      includeWebhooks?: boolean;
    }): Promise<{ deletedAgents: number; deletedWebhooks: number }> {
      return indexStub.clearElevenLabsCache(filter);
    },
  };
}
