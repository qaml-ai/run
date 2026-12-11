/**
 * Hosted MCP tools for voice calls, media/audio/images/SVG, presets, and
 * stateless utilities (`voice_calls_read`, `voice_calls_write`, `media_read`,
 * `media_write`, `utilities_read`, `utilities_run`).
 *
 * Thin Zod + auth + bounded-JSON adapters over `voice-service.ts`,
 * `media-core.ts`, `stateless-run.ts`, `decisions.ts`, `lib/coding-task.ts`,
 * and `lib/sandbox-dockerfile-api.ts`.
 */
import { z } from "zod";
import { assertTenantScope } from "./auth.ts";
import { DECISION_MODELS_DOC } from "./decision-docs.ts";
import { runDecisionClassifier, type DecisionEndpointRequest } from "./decisions.ts";
import { getPreset, PRESETS } from "./lib/coding-task.ts";
import { EGRESS_DEADLINES, withDeadline } from "./lib/egress.ts";
import { lazy } from "./lib/lazy.ts";
import { apiError } from "./lib/reliable.ts";
import { translateDockerfileRequest } from "./lib/sandbox-dockerfile-api.ts";
import {
  deleteMediaObject,
  generateImage,
  getMediaMetadata,
  moderateImage,
  renderSvgToMedia,
  searchVoices,
  synthesizeSpeech,
  transcribeAudio,
  uploadMediaFromBase64,
} from "./media-core.ts";
import { runStateless } from "./stateless-run.ts";
import { signMediaUrlParams } from "./svg-render.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { ApiError, type AuthContext, type Env } from "./types.ts";
import {
  createVoiceCall,
  endVoiceCall,
  getVoiceCall,
  listVoiceCalls,
  parseOffsetCursor,
  recordVoiceCallTranscript,
  updateVoiceCall,
} from "./voice-service.ts";
import { boundMediaJsonReply, MAX_MEDIA_REPLY_BYTES } from "./lib/media-mcp-reply.ts";

export { boundMediaJsonReply, MAX_MEDIA_REPLY_BYTES };

function pickDefined<T extends Record<string, unknown>>(obj: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

interface McpExtraLike {
  signal: AbortSignal;
}

type ToolAnn = { readOnlyHint: boolean; destructiveHint: boolean; openWorldHint: boolean; idempotentHint?: boolean };
type RegisterFn = <S extends z.ZodRawShape>(
  name: string,
  title: string,
  description: string,
  inputSchema: z.ZodObject<S>,
  annotations: ToolAnn,
  handler: (args: z.infer<z.ZodObject<S>>, extra: McpExtraLike) => Promise<unknown>,
  options: { scope: string | readonly string[]; disallowOAuth?: boolean; skipCap?: boolean },
) => void;

const READ_ANN: ToolAnn = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const READ_OPEN_ANN: ToolAnn = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const WRITE_DESTRUCTIVE_OPEN_ANN: ToolAnn = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
const WRITE_OPEN_ANN: ToolAnn = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

const mediaToolSchemas = lazy(() => {
  const refImageSchema = z.union([
    z.strictObject({ mediaId: z.string().min(1).describe("Existing image media ID (img_...)") }),
    z.strictObject({
      data: z.string().min(1).describe("Base64 image data"),
      mediaType: z.string().optional().describe("Image MIME type (default image/png)"),
    }),
  ]);
  const statelessToolSchema = z.strictObject({
    name: z.string().min(1),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    url: z.string().url().optional(),
  });
  const decisionQuestionSchema = z.union([
    z.strictObject({
      type: z.literal("noul"),
      instructions: z.string().min(1),
      criteria: z.strictObject({ true: z.string().optional(), false: z.string().optional() }).optional(),
    }),
    z.strictObject({
      type: z.literal("choice"),
      instructions: z.string().min(1),
      criteria: z.record(z.string(), z.string()),
    }),
    z.strictObject({
      type: z.literal("score"),
      instructions: z.string().min(1),
      criteria: z.array(z.string()),
    }),
  ]);
  const decisionItemSchema = z.strictObject({
    state: z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]),
    questions: z.record(z.string(), decisionQuestionSchema),
  });

  return {
    voiceCallsRead: z.object({
      action: z.enum(["list", "get"]).describe("Operation"),
      id: z.string().min(1).optional().describe("Voice call ID (vc_...) for get"),
      state: z.enum(["live", "ended"]).optional().describe("Filter for list"),
      limit: z.number().int().min(1).max(100).optional().describe("Max calls for list (1-100, default 25)"),
      cursor: z.string().optional().describe("Pagination cursor from previous list"),
    }),
    voiceCallsWrite: z.object({
      action: z.enum(["create", "update", "end", "transcript"]).describe("Operation"),
      id: z.string().min(1).optional().describe("Voice call ID (vc_...) for update, end, or transcript"),
      agent: z.string().min(1).optional().describe("Agent key or ID (agt_...) for create"),
      provider: z.enum(["openai", "elevenlabs"]).optional().describe("Voice provider for create"),
      subject: z.string().min(1).optional().describe("Caller/user identifier for create (required)"),
      model: z.string().optional().describe("Realtime model ID for create"),
      voice: z.string().optional().describe("Voice ID/name for create"),
      instructions: z.string().optional().describe("Call instructions override for create"),
      language: z.string().optional().describe("BCP-47 language tag for create"),
      sdp: z.string().optional().describe("WebRTC SDP offer for create with provider=openai"),
      maxMinutes: z.number().int().min(1).max(720).optional().describe("Max duration minutes for create"),
      spendLimitUsd: z.number().min(0).optional().describe("Spend cap in USD for create"),
      keyScope: z.string().optional().describe("Optional BYOK key scope for create"),
      bucket: z.string().optional().describe("Usage bucket for create"),
      context: z.record(z.string(), z.unknown()).optional().describe("Context for agent asks on create"),
      interruptResponse: z.boolean().optional().describe("Interrupt active speech on barge-in (create)"),
      speakers: z.record(z.string(), z.string()).optional().describe("Speaker ID -> display name map (create/update)"),
      metadata: z.record(z.string(), z.unknown()).optional().describe("Custom call metadata <= 4 KB (create/update)"),
      reason: z.string().optional().describe("End reason for end"),
      confirm: z.boolean().optional().describe("Must be true for end"),
      speaker: z.string().optional().describe("Speaker ID for transcript"),
      text: z.string().optional().describe("Utterance text for transcript"),
      seconds: z.number().min(0).max(600).optional().describe("Audio duration seconds for transcript"),
      startedAt: z.number().min(0).optional().describe("Utterance start epoch ms for transcript"),
      endedAt: z.number().min(0).optional().describe("Utterance end epoch ms for transcript"),
    }),
    mediaRead: z.object({
      action: z.enum(["get_media", "search_voices", "moderate_image"]).describe("Operation"),
      id: z.string().min(1).optional().describe("Media ID (img_... or tts_...) for get_media or moderate_image"),
      mediaId: z.string().min(1).optional().describe("Alias for id"),
      provider: z.enum(["elevenlabs", "openai", "grok", "gemini"]).optional().describe("Voice provider for search_voices"),
      q: z.string().optional().describe("Search query for search_voices"),
      category: z.string().optional().describe("ElevenLabs category for search_voices"),
      limit: z.number().int().min(1).max(50).optional().describe("Max voices for search_voices (1-50, default 10)"),
      cursor: z.string().optional().describe("Pagination cursor for search_voices"),
      data: z.string().optional().describe("Base64 PNG/JPEG bytes for moderate_image (alternative to mediaId)"),
      contentType: z.string().optional().describe("MIME type (image/png or image/jpeg) for moderate_image"),
    }),
    mediaWrite: z.object({
      action: z.enum(["transcribe", "speech", "generate_image", "upload_media", "render_svg", "delete_media"]).describe("Operation"),
      id: z.string().min(1).optional().describe("Media ID (img_... or tts_...) for delete_media or transcribe"),
      mediaId: z.string().min(1).optional().describe("Alias for id"),
      audioBase64: z.string().optional().describe("Base64 audio for transcribe (or pass mediaId tts_...)"),
      filename: z.string().optional().describe("Audio filename hint for transcribe"),
      contentType: z.string().optional().describe("MIME type for transcribe or upload_media"),
      model: z.string().optional().describe("Model ID for transcribe, speech, or generate_image"),
      language: z.string().optional().describe("Language code for transcribe"),
      prompt: z.string().optional().describe("Prompt for generate_image or transcription hint"),
      text: z.string().optional().describe("Text for speech or hint for transcribe"),
      input: z.string().optional().describe("Text for speech"),
      voice: z.string().optional().describe("Voice ID/name for speech (default alloy)"),
      format: z.enum(["mp3", "wav", "pcm", "png"]).optional().describe("Output format: mp3|wav|pcm for speech, png for render_svg"),
      size: z.string().optional().describe("Image size for generate_image (default 1024x1024)"),
      quality: z.string().optional().describe("Image quality for generate_image"),
      background: z.string().optional().describe("Background mode for generate_image"),
      images: z.array(refImageSchema).max(4).optional().describe("Reference images for generate_image edits"),
      data: z.string().optional().describe("Base64 image bytes for upload_media"),
      svg: z.string().optional().describe("SVG markup for render_svg"),
      files: z.record(
        z.string(),
        z.union([z.string(), z.strictObject({ data: z.string() })]),
      ).optional().describe("Referenced images for render_svg (media ID or { data })"),
      confirm: z.boolean().optional().describe("Must be true for delete_media"),
    }),
    utilitiesRead: z.object({
      action: z.enum(["list_presets", "get_preset", "translate_dockerfile"]).describe("Operation"),
      slug: z.string().min(1).optional().describe("Preset slug (e.g. camelrun/coder) for get_preset"),
      scope: z.string().min(1).optional().describe("Preset scope (e.g. camelrun) for get_preset"),
      name: z.string().min(1).optional().describe("Preset name (e.g. coder) for get_preset"),
      detail: z.boolean().optional().describe("Include full instructions/outputSchema in list_presets"),
      limit: z.number().int().min(1).max(100).optional().describe("Page size for list_presets (default 25)"),
      cursor: z.string().optional().describe("Pagination cursor for list_presets"),
      dockerfile: z.string().optional().describe("Dockerfile text for translate_dockerfile"),
      buildContext: z.record(z.string(), z.string()).optional().describe("Relative file path -> UTF-8 text map for translate_dockerfile"),
      layout: z.record(z.string(), z.unknown()).optional().describe("Optional sandbox layout for translate_dockerfile"),
    }),
    utilitiesRun: z.object({
      action: z.enum(["run_stateless", "classify_decision"]).describe("Operation"),
      input: z.string().optional().describe("Prompt/input string (run_stateless or legacy classify_decision)"),
      model: z.string().optional().describe("Model ID. For classify_decision: " + DECISION_MODELS_DOC),
      instructions: z.string().optional().describe("System prompt (run_stateless) or classification instructions (legacy classify_decision)"),
      language: z.string().nullable().optional().describe("BCP-47 reply language for run_stateless"),
      images: z.array(z.strictObject({
        mediaType: z.string().min(1),
        data: z.string().min(1),
      })).max(8).optional().describe("Base64 image attachments for run_stateless"),
      outputSchema: z.record(z.string(), z.unknown()).optional().describe("JSON Schema for structured output (run_stateless)"),
      tools: z.array(statelessToolSchema).optional().describe("Custom webhook tools without secret headers (run_stateless)"),
      maxSteps: z.number().int().min(1).max(100).optional().describe("Max tool-call steps for run_stateless"),
      spendLimitUsd: z.number().min(0).optional().describe("Run spend cap in USD for run_stateless"),
      admission: z.string().optional().describe("Only 'reject' supported for run_stateless"),
      choices: z.array(z.string()).optional().describe("Legacy choice labels for classify_decision"),
      state: z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional().describe("Structured state for classify_decision"),
      questions: z.record(z.string(), decisionQuestionSchema).optional().describe("Structured noul/choice/score questions for classify_decision"),
      items: z.array(decisionItemSchema).max(100).optional().describe("Batch items for classify_decision"),
      fallbackModels: z.array(z.string()).max(3).optional().describe("Fallback model IDs for classify_decision"),
      keyScope: z.string().optional().describe("Optional BYOK key scope for classify_decision"),
      context: z.unknown().optional().describe("Usage context for classify_decision"),
      subject: z.string().optional().describe("Usage subject for classify_decision"),
      actor: z.string().optional().describe("Usage actor for classify_decision"),
      bucket: z.string().optional().describe("Usage bucket for classify_decision"),
      maxUsd: z.number().min(0).optional().describe("Spend cap in USD for classify_decision"),
      dataCollection: z.string().optional().describe("OpenRouter dataCollection policy for classify_decision"),
    }),
  };
});

export interface MediaToolDeps {
  env: Env;
  ctx: Pick<ExecutionContext, "waitUntil">;
  auth: AuthContext;
  publicOrigin: string;
  register: RegisterFn;
}

const AGENT_KEY_OR_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function registerMediaTools(d: MediaToolDeps): void {
  const { env, ctx, auth, publicOrigin } = d;
  const tenantId = auth.tenantId;
  const schemas = mediaToolSchemas();

  const requireNonEmpty = (value: string | undefined, name: string): string => {
    const trimmed = value?.trim();
    if (!trimmed) throw new ApiError(400, "invalid_request", `\`${name}\` is required`);
    return trimmed;
  };

  // ---- Voice Calls ----

  d.register(
    "voice_calls_read",
    "Read voice calls",
    "List or fetch voice calls (action: list | get).",
    schemas.voiceCallsRead,
    READ_ANN,
    async (args) => {
      if (args.action === "get") {
        const call = await getVoiceCall(env, auth, requireNonEmpty(args.id, "id"));
        return boundMediaJsonReply({ action: "get", ...call });
      }
      const limit = args.limit ?? 25;
      const page = await listVoiceCalls(env, auth, {
        state: args.state,
        limit,
        cursor: args.cursor,
        paged: true,
      });
      return boundMediaJsonReply({
        action: "list",
        limit,
        cursor: args.cursor?.trim() || "0",
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        count: page.calls.length,
        calls: page.calls,
      }, { restHint: "use cursor/limit on voice_calls_read list" });
    },
    { scope: ["voice:read", "agent:read"], skipCap: true },
  );

  d.register(
    "voice_calls_write",
    "Manage voice calls",
    "Create, update, record transcript on, or end (requires confirm: true) a voice call.",
    schemas.voiceCallsWrite,
    WRITE_DESTRUCTIVE_OPEN_ANN,
    async (args) => {
      if (args.action === "create") {
        if (auth.kind !== "oauth") assertTenantScope(auth, "agent:run");
        let agentRef = args.agent;
        if (typeof agentRef === "string" && !agentRef.startsWith("agt_") && AGENT_KEY_OR_ID_RE.test(agentRef.trim())) {
          const resolved = await getTenantStub(env, tenantId).resolveAgent(agentRef.trim());
          if (!resolved) throw new ApiError(404, "agent_not_found", `Unknown agent: ${agentRef.trim()}`);
          agentRef = resolved.id;
        }
        const rawCreate = pickDefined({
          agent: agentRef,
          provider: args.provider,
          subject: args.subject,
          model: args.model,
          voice: args.voice,
          instructions: args.instructions,
          language: args.language,
          sdp: args.sdp,
          maxMinutes: args.maxMinutes,
          spendLimitUsd: args.spendLimitUsd,
          keyScope: args.keyScope,
          bucket: args.bucket,
          context: args.context,
          interruptResponse: args.interruptResponse,
          speakers: args.speakers,
          metadata: args.metadata,
        });
        const { onceSecret: _once, ...created } = await createVoiceCall(env, auth, rawCreate, publicOrigin, {
          enforceScope: auth.kind !== "oauth",
        });
        return boundMediaJsonReply({ action: "create", ...created });
      }

      const id = requireNonEmpty(args.id, "id");
      if (args.action === "update") {
        const call = await updateVoiceCall(env, auth, id, pickDefined({
          speakers: args.speakers,
          metadata: args.metadata,
        }));
        return boundMediaJsonReply({ action: "update", ...call });
      }
      if (args.action === "end") {
        if (args.confirm !== true) {
          throw apiError("confirmation_required", "Pass confirm: true to end a voice call");
        }
        const call = await endVoiceCall(
          env,
          auth,
          id,
          args.reason !== undefined ? { reason: args.reason } : undefined,
        );
        return boundMediaJsonReply({ action: "end", ...call });
      }
      const out = await recordVoiceCallTranscript(env, auth, id, pickDefined({
        speaker: args.speaker,
        text: args.text,
        seconds: args.seconds,
        startedAt: args.startedAt,
        endedAt: args.endedAt,
      }));
      return boundMediaJsonReply({ action: "transcript", id, ...out });
    },
    { scope: ["voice:write", "agent:run"], skipCap: true },
  );

  // ---- Media / Audio / Images / SVG ----

  d.register(
    "media_read",
    "Inspect media, voices, or moderation",
    "Read media metadata and signed URL (get_media), search voices (search_voices), or moderate a PNG/JPEG (moderate_image).",
    schemas.mediaRead,
    READ_OPEN_ANN,
    async (args) => {
      if (args.action === "get_media") {
        const targetId = requireNonEmpty(args.id ?? args.mediaId, "id");
        const meta = await getMediaMetadata(env, tenantId, targetId, publicOrigin);
        return boundMediaJsonReply({ action: "get_media", ...meta });
      }
      if (args.action === "search_voices") {
        if (auth.kind !== "oauth") assertTenantScope(auth, "*");
        const limit = args.limit ?? 10;
        const out = await searchVoices(env, tenantId, {
          provider: args.provider,
          q: args.q,
          category: args.category,
          limit,
          cursor: args.cursor,
        });
        return boundMediaJsonReply({
          action: "search_voices",
          provider: out.provider,
          limit,
          ...(args.cursor ? { cursor: args.cursor } : {}),
          ...(out.nextCursor ? { nextCursor: out.nextCursor } : {}),
          ...(out.total !== undefined ? { total: out.total } : {}),
          count: out.voices.length,
          voices: out.voices,
        }, { restHint: "use cursor/limit on media_read search_voices" });
      }
      if (auth.kind !== "oauth") assertTenantScope(auth, "*");
      const res = await moderateImage(env, tenantId, {
        mediaId: (args.mediaId ?? args.id)?.trim() || undefined,
        dataBase64: args.data,
        contentType: args.contentType,
      });
      return boundMediaJsonReply({ action: "moderate_image", ...res });
    },
    { scope: ["media:read", "repo:read", "agent:read", "mcp"], skipCap: true },
  );

  d.register(
    "media_write",
    "Create, transform, or delete media",
    "Transcribe audio, synthesize speech, generate/edit images, upload media, render SVG to PNG, or delete media (confirm: true). Returns mediaId + URL.",
    schemas.mediaWrite,
    WRITE_DESTRUCTIVE_OPEN_ANN,
    async (args) => {
      switch (args.action) {
        case "transcribe": {
          const out = await transcribeAudio(env, tenantId, {
            audioBase64: args.audioBase64,
            mediaId: (args.mediaId ?? args.id)?.trim() || undefined,
            filename: args.filename,
            contentType: args.contentType,
            model: args.model,
            language: args.language,
            prompt: args.prompt ?? args.text,
          });
          return boundMediaJsonReply({ action: "transcribe", ...out });
        }
        case "speech": {
          if (args.format !== undefined && args.format === "png") {
            throw new ApiError(400, "invalid_request", "`format` for speech must be mp3, wav, or pcm");
          }
          const out = await synthesizeSpeech(env, tenantId, {
            input: args.input,
            text: args.text,
            voice: args.voice,
            model: args.model,
            format: args.format,
          });
          let path = `/v2/media/${out.id}`;
          let expiresAt: string | undefined;
          if (env.MEDIA_BUCKET) {
            const signed = await signMediaUrlParams(env, out.id, tenantId);
            path = `/v2/media/${out.id}?exp=${signed.exp}&sig=${signed.sig}`;
            expiresAt = signed.expiresAt;
          }
          return boundMediaJsonReply({
            action: "speech",
            mediaId: out.id,
            id: out.id,
            url: `${publicOrigin}${path}`,
            path,
            ...(expiresAt ? { expiresAt } : {}),
            contentType: out.contentType,
            sizeBytes: out.sizeBytes,
            model: out.model,
            voice: out.voice,
            costUsd: out.costUsd,
          });
        }
        case "generate_image": {
          const out = await generateImage(env, tenantId, {
            prompt: args.prompt,
            model: args.model,
            size: args.size,
            quality: args.quality,
            background: args.background,
            images: args.images,
          });
          return boundMediaJsonReply({
            action: "generate_image",
            mediaId: out.id,
            id: out.id,
            url: `${publicOrigin}${out.url}`,
            path: out.url,
            contentType: out.contentType,
            sizeBytes: out.sizeBytes,
            costUsd: out.costUsd,
          });
        }
        case "upload_media": {
          const out = await uploadMediaFromBase64(env, tenantId, args.data, args.contentType);
          return boundMediaJsonReply({
            action: "upload_media",
            mediaId: out.id,
            id: out.id,
            url: `${publicOrigin}${out.url}`,
            path: out.url,
            expiresAt: out.expiresAt,
            contentType: out.contentType,
            width: out.width,
            height: out.height,
            sizeBytes: out.sizeBytes,
          });
        }
        case "render_svg": {
          if (args.format !== undefined && args.format !== "png") {
            throw new ApiError(400, "invalid_svg", "Supply an SVG and select PNG output");
          }
          const out = await renderSvgToMedia(env, ctx, tenantId, publicOrigin, {
            svg: args.svg,
            files: args.files,
            format: args.format,
          });
          return boundMediaJsonReply({ action: "render_svg", ...out });
        }
        case "delete_media": {
          const targetId = requireNonEmpty(args.id ?? args.mediaId, "id");
          if (args.confirm !== true) {
            throw apiError("confirmation_required", "Pass confirm: true to delete media permanently");
          }
          const out = await deleteMediaObject(env, tenantId, targetId);
          return boundMediaJsonReply({ action: "delete_media", ...out });
        }
      }
    },
    { scope: "*", skipCap: true },
  );

  // ---- Presets & Stateless Utilities ----

  d.register(
    "utilities_read",
    "Read presets or translate Dockerfile",
    "List built-in agent presets, get one preset, or translate a Dockerfile into a sandbox config (no side effects).",
    schemas.utilitiesRead,
    READ_ANN,
    async (args) => {
      if (args.action === "list_presets") {
        if (auth.kind !== "oauth") assertTenantScope(auth, "agent:read");
        const all = Object.values(PRESETS);
        const limit = args.limit ?? 25;
        const offset = parseOffsetCursor(args.cursor);
        const slice = all.slice(offset, offset + limit);
        const nextCursor = offset + limit < all.length ? String(offset + limit) : undefined;
        const presets = args.detail
          ? slice
          : slice.map((p) => ({
              slug: p.slug,
              title: p.title,
              description: p.description,
              model: p.model,
              builtins: p.builtins,
            }));
        return boundMediaJsonReply({
          action: "list_presets",
          limit,
          cursor: String(offset),
          ...(nextCursor ? { nextCursor } : {}),
          total: all.length,
          count: presets.length,
          presets,
        });
      }
      if (args.action === "get_preset") {
        if (auth.kind !== "oauth") assertTenantScope(auth, "agent:read");
        const target = args.slug?.trim() || (args.scope?.trim() && args.name?.trim() ? `${args.scope.trim()}/${args.name.trim()}` : "");
        if (!target) throw new ApiError(400, "invalid_request", "Provide `slug` or `scope` and `name`");
        const preset = getPreset(target);
        return boundMediaJsonReply({ action: "get_preset", ...preset });
      }
      const out = translateDockerfileRequest(pickDefined({
        dockerfile: args.dockerfile,
        buildContext: args.buildContext,
        layout: args.layout,
      }));
      return boundMediaJsonReply({ action: "translate_dockerfile", ...out });
    },
    { scope: ["agent:read", "agent:write"], skipCap: true },
  );

  d.register(
    "utilities_run",
    "Run stateless model or decision classifier",
    "Execute a one-off stateless LLM run (run_stateless) or classify inputs (classify_decision). " + DECISION_MODELS_DOC,
    schemas.utilitiesRun,
    WRITE_OPEN_ANN,
    async (args, extra) => {
      if (args.action === "run_stateless") {
        const out = await runStateless(env, tenantId, pickDefined({
          input: args.input,
          model: args.model,
          instructions: args.instructions,
          language: args.language,
          images: args.images,
          outputSchema: args.outputSchema,
          tools: args.tools,
          maxSteps: args.maxSteps,
          spendLimitUsd: args.spendLimitUsd,
          admission: args.admission,
        }), extra.signal);
        return boundMediaJsonReply({ action: "run_stateless", ...out });
      }
      const req = pickDefined({
        input: args.input,
        choices: args.choices,
        instructions: args.instructions,
        state: args.state,
        questions: args.questions,
        items: args.items,
        model: args.model,
        fallbackModels: args.fallbackModels,
        keyScope: args.keyScope,
        context: args.context,
        subject: args.subject,
        actor: args.actor,
        bucket: args.bucket,
        maxUsd: args.maxUsd,
        dataCollection: args.dataCollection,
      }) as DecisionEndpointRequest;
      const out = await runDecisionClassifier(
        env,
        tenantId,
        req,
        withDeadline(EGRESS_DEADLINES.decisionsMs, extra.signal),
      );
      return boundMediaJsonReply({ action: "classify_decision", ...out });
    },
    { scope: "agent:run", skipCap: true },
  );
}
