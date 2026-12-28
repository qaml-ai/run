/**
 * Typed, Response-free core functions for media, audio, images, voices, and SVG
 * rendering, shared 1:1 between `media.ts` / `index.ts` REST handlers and
 * `hosted-mcp-media.ts` Hosted MCP tools.
 */
import { Buffer } from "node:buffer";
import { SVG_RENDER_LIMITS } from "../../svg-renderer/limits.ts";
import { abuseMeteredBucket } from "./abuse-storage.ts";
import { randomId } from "./crypto.ts";
import { withFundingReport } from "./funding-guard.ts";
import { EGRESS_DEADLINES, withDeadline } from "./lib/egress.ts";
import { imageHeader, imageIntact, RASTER_IMAGE_MIME_TYPES } from "./lib/image-header.ts";
import { fetchChecked, FetchError } from "./lib/reliable.ts";
import { assertMockModelAllowed, isMockModel, requireProductionBinding, testOverrideUrl } from "./lib/runtime-env.ts";
import { RETIRED_OPENAI_IMAGES } from "../../shared/model-retirements.ts";
import { assertModelNotRetired } from "./model-ids.ts";
import { settleUsageNow } from "./settlement.ts";
import { assertPlatformFunds } from "./starter-credit.ts";
import {
  deleteMediaObject,
  MEDIA_SIGNED_URL_TTL_SECONDS,
  recordSvgRenderUsage,
  renderSvg,
  resolveRenderFiles,
  signMediaUrlParams,
  uploadMediaFromBase64,
  uploadMediaFromBytes,
  verifyMediaUrlSignature,
} from "./svg-render.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { platformCreditReserve } from "./tenant/shared.ts";
import { ApiError, type Env } from "./types.ts";

export { deleteMediaObject, uploadMediaFromBase64, uploadMediaFromBytes };

export const MEDIA_IMAGE_ID_RE = /^img_[A-Za-z0-9_-]{1,64}$/;
export const MEDIA_SPEECH_ID_RE = /^tts_[A-Za-z0-9_-]{1,64}$/;

// MONEY: configured first-party reserve tenants skip the balance check but not a hard monthly cap (#1442).
async function assertPlatformBalance(env: Env, tenantId: string): Promise<void> {
  const profile = await getTenantStub(env, tenantId).getProfile();
  const firstParty = Boolean(platformCreditReserve(env, tenantId));
  await withFundingReport(env, { tenantId, billing: "platform", surface: "media" }, () => assertPlatformFunds(profile, undefined, firstParty));
}

// Minimal valid 1x1 transparent PNG: the canned output of a mock image model (refused in production)
const MINIMAL_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44,
  0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d,
  0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42,
  0x60, 0x82,
]);

/** Shared REST and hosted MCP defaults. Realtime models cannot synthesize a file at /audio/speech. */
export const DEFAULT_IMAGE_MODEL = "gpt-image-2.5-flare";
export const DEFAULT_TRANSCRIPTION_MODEL = "gpt-transcribe";
export const DEFAULT_SPEECH_MODEL = "gpt-4o-mini-tts";

// V2-L107. These shutdowns apply to OpenAI, including its regional hosts. An OpenAI-compatible
// tenant endpoint may have a different schedule. https://developers.openai.com/api/docs/deprecations
const LEGACY_OPENAI_TTS = new Set([
  "gpt-4o-mini-tts", "gpt-4o-mini-tts-2025-03-20", "gpt-4o-mini-tts-2025-12-15", "tts-1", "tts-1-hd",
]);
const LEGACY_GPT_TRANSCRIBE = new Set([
  "gpt-4o-transcribe", "gpt-4o-transcribe-diarize", "gpt-4o-mini-transcribe",
  "gpt-4o-mini-transcribe-2025-03-20", "gpt-4o-mini-transcribe-2025-12-15",
]);
const REALTIME_ONLY = new Set(["gpt-realtime-2.1", "gpt-realtime-2.1-mini", "gpt-live-transcribe"]);

function assertAudioAvailable(base: string, model: string): void {
  if (!LEGACY_OPENAI_TTS.has(model) && model !== "whisper-1" && !LEGACY_GPT_TRANSCRIBE.has(model)) return;
  if (!/(^|\.)api\.openai\.com$/.test(new URL(base).hostname)) return;
  if (LEGACY_OPENAI_TTS.has(model)) {
    if (Date.now() >= Date.UTC(2027, 0, 6)) {
      throw new ApiError(400, "model_retired", `OpenAI retired '${model}' for speech files. For live audio, use /v2/voice/calls with a WebRTC offer. Realtime does not support /v2/speech.`);
    }
    return;
  }
  const shutdown = model === "gpt-4o-mini-transcribe-2025-03-20" ? Date.UTC(2027, 0, 20) : Date.UTC(2027, 1, 26);
  if (Date.now() >= shutdown) {
    throw new ApiError(400, "model_retired",
      `OpenAI retired '${model}'. Use '${DEFAULT_TRANSCRIPTION_MODEL}' for recorded audio without timestamps or speaker labels.`,
      { replacement: DEFAULT_TRANSCRIPTION_MODEL });
  }
}

// Normalize known OpenAI names once, before selecting the wire format, price and settlement ID.
// A tenant's custom deployment name can be case-sensitive and may include slashes.
function mediaModel(value: unknown, fallback: string): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return fallback;
  const id = raw.toLowerCase().replace(/^openai(?:-responses)?\//, "");
  if (LEGACY_OPENAI_TTS.has(id) || LEGACY_GPT_TRANSCRIBE.has(id) || REALTIME_ONLY.has(id)
      || Object.hasOwn(TRANSCRIPTION_USD_PER_MINUTE, id) || Object.hasOwn(IMAGE_TOKEN_PRICES, id)) return id;
  return raw;
}

// V2-L92. OpenAI's media IDs live outside the agent catalog. A tenant key skips platform price checks,
// so check for retirements separately before uploading the request or charging for it.
function assertOpenAiMediaModel(model: string): void {
  const id = model.trim().toLowerCase().replace(/^openai(?:-responses)?\//, "");
  if (RETIRED_OPENAI_IMAGES.has(id)) {
    throw new ApiError(400, "image_model_unsupported", `OpenAI retired '${id}'. Use '${DEFAULT_IMAGE_MODEL}' for images.`);
  }
  assertModelNotRetired(`openai/${id}`);
}

/** Platform-key image prices in USD per million tokens, as OpenAI bills them. Models not listed are BYOK only. */
export const IMAGE_TOKEN_PRICES: Record<string, { textIn: number; imageIn: number; imageOut: number }> = {
  "gpt-image-2.5-flare": { textIn: 5, imageIn: 8, imageOut: 30 },
};

interface ImageUsage {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { text_tokens?: number; image_tokens?: number };
}

/** Cost of one image from the provider's reported usage; null when it reported none. */
export function imageCostUsd(
  price: { textIn: number; imageIn: number; imageOut: number },
  usage: ImageUsage | undefined,
): { costUsd: number; inputTokens: number; outputTokens: number } | null {
  const input = Number(usage?.input_tokens);
  const output = Number(usage?.output_tokens);
  if (!usage || !Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output <= 0) return null;
  const textIn = Number(usage.input_tokens_details?.text_tokens ?? input - Number(usage.input_tokens_details?.image_tokens ?? 0));
  const imageIn = Math.max(0, input - textIn);
  const costUsd = (textIn * price.textIn + imageIn * price.imageIn + output * price.imageOut) / 1_000_000;
  return { costUsd: Number(costUsd.toFixed(8)), inputTokens: input, outputTokens: output };
}

const BASE64_ANY_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;
const IMAGE_MEDIA_TYPE_RE = /^image\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
const MAX_EDIT_IMAGES = 4;
const MAX_EDIT_IMAGES_BYTES = 20 * 1024 * 1024;
const MAX_EDIT_IMAGES_BASE64_CHARS = Math.ceil((MAX_EDIT_IMAGES_BYTES * 4) / 3) + 16;
const MAX_TRANSCRIPTION_BYTES = 25 * 1024 * 1024;
const MAX_MODERATION_IMAGE_BYTES = 5 * 1024 * 1024;

const AUDIO_EXT_BY_MIME: Record<string, string> = {
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/webm": "webm",
  "video/webm": "webm",
  "audio/ogg": "ogg",
  "application/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "video/mp4": "mp4",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/aac": "aac",
  "audio/mpga": "mpga",
};

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  wav: "audio/wav",
  mp3: "audio/mpeg",
  webm: "audio/webm",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  flac: "audio/flac",
  aac: "audio/aac",
  mpga: "audio/mpeg",
};

const IMAGE_EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

function decodeBase64(input: string, fieldName = "base64"): Uint8Array {
  const compact = input.replace(/\s+/g, "");
  if (!compact) return new Uint8Array(0);
  if (!BASE64_ANY_RE.test(compact)) {
    throw new ApiError(400, "invalid_request", `Invalid ${fieldName} encoding`);
  }
  const normalized = compact.replace(/-/g, "+").replace(/_/g, "/");
  if (normalized.includes("=") && normalized.length % 4 !== 0) {
    throw new ApiError(400, "invalid_request", `Invalid ${fieldName} padding`);
  }
  const unpadded = normalized.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) {
    throw new ApiError(400, "invalid_request", `Invalid ${fieldName} length`);
  }
  const pad = unpadded.length % 4 === 0 ? "" : "=".repeat(4 - (unpadded.length % 4));
  const buf = Buffer.from(unpadded + pad, "base64");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

async function fetchTenantMediaObject(
  env: Env,
  tenantId: string,
  mediaId: string,
  opts: {
    prefix: "images" | "speech";
    maxBytes: number;
    tooLargeMessage: string;
    validateContentType?: (contentType: string) => void;
  },
): Promise<{ bytes: Uint8Array; contentType: string | undefined }> {
  if (!env.MEDIA_BUCKET) {
    throw new ApiError(501, "media_bucket_unconfigured", "MEDIA_BUCKET R2 binding is not configured");
  }
  const obj = await env.MEDIA_BUCKET.get(`${opts.prefix}/${mediaId}`);
  if (!obj || obj.customMetadata?.tenantId !== tenantId) {
    await obj?.body.cancel();
    throw new ApiError(404, "media_not_found", `Media '${mediaId}' not found`);
  }
  if (obj.size > opts.maxBytes) {
    await obj.body.cancel();
    throw new ApiError(413, "payload_too_large", opts.tooLargeMessage);
  }
  const contentType = obj.httpMetadata?.contentType;
  if (opts.validateContentType) {
    try {
      opts.validateContentType(contentType ?? "");
    } catch (err) {
      await obj.body.cancel();
      throw err;
    }
  }
  return { bytes: new Uint8Array(await obj.arrayBuffer()), contentType };
}

async function assertAllowedMediaContentType(
  contentType: string | undefined,
  isSpeech: boolean,
  id: string,
  body?: { cancel(): Promise<void> },
): Promise<string> {
  if (isSpeech) {
    if (!isAllowedSpeechMime(contentType)) {
      await body?.cancel();
      throw new ApiError(404, "media_not_found", `Media '${id}' not found`);
    }
  } else if (!contentType || !RASTER_IMAGE_MIME_TYPES.has(contentType)) {
    await body?.cancel();
    throw new ApiError(404, "image_not_found", `Image '${id}' not found`);
  }
  return contentType!;
}

function resolveAudioFileMeta(
  explicitFilename: string | undefined,
  explicitContentType: string | undefined,
): { filename: string; contentType: string } {
  const baseMime = (explicitContentType ?? "").split(";")[0]!.trim().toLowerCase();
  const trimmedName = (explicitFilename ?? "").trim();
  const hasUsableFilename = Boolean(trimmedName) && !(trimmedName === "blob" && baseMime in AUDIO_EXT_BY_MIME);

  if (hasUsableFilename) {
    const ext = trimmedName.includes(".") ? trimmedName.slice(trimmedName.lastIndexOf(".") + 1).toLowerCase() : "";
    const contentType = baseMime || AUDIO_MIME_BY_EXT[ext] || "audio/wav";
    return { filename: trimmedName, contentType };
  }
  if (baseMime) {
    const ext = AUDIO_EXT_BY_MIME[baseMime] || "wav";
    return { filename: `audio.${ext}`, contentType: baseMime };
  }
  return { filename: "audio.wav", contentType: "audio/wav" };
}

function parseUpstreamErrorMessage(rawText: string, fallback: string): string {
  const raw = rawText.trim();
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown } | string; message?: unknown };
    const candidates = [typeof parsed.error === "string" ? parsed.error : parsed.error?.message, parsed.message];
    const msg = candidates.find((v): v is string => typeof v === "string" && v.trim().length > 0);
    if (msg) return msg.trim().slice(0, 500);
  } catch {
    // Plain text error response
  }
  return raw.slice(0, 500);
}

async function resolveReferenceImages(
  env: Env,
  tenantId: string,
  raw: unknown,
): Promise<Array<{ bytes: Uint8Array; mediaType: string; filename: string }>> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", "`images` must be an array of { data, mediaType? } objects");
  }
  if (raw.length === 0) return [];
  if (raw.length > MAX_EDIT_IMAGES) {
    throw new ApiError(400, "invalid_request", `At most ${MAX_EDIT_IMAGES} reference images may be provided`);
  }

  let totalBase64Chars = 0;
  let totalDecodedBytes = 0;
  const parsed: Array<{ bytes: Uint8Array; mediaType: string; filename: string }> = [];

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ApiError(400, "invalid_request", "Each image must be an object with base64 `data`");
    }
    const { data: rawData, mediaType: rawMediaType, mediaId: rawMediaId } = item as {
      data?: unknown;
      mediaType?: unknown;
      mediaId?: unknown;
    };

    if (rawMediaId !== undefined && rawData === undefined) {
      if (typeof rawMediaId !== "string" || !MEDIA_IMAGE_ID_RE.test(rawMediaId)) {
        throw new ApiError(400, "invalid_request", "Invalid reference `mediaId`");
      }
      const { bytes, contentType } = await fetchTenantMediaObject(env, tenantId, rawMediaId, {
        prefix: "images",
        maxBytes: MAX_EDIT_IMAGES_BYTES - totalDecodedBytes,
        tooLargeMessage: "Reference images exceed 20 MiB total limit",
      });
      if (bytes.byteLength === 0) {
        throw new ApiError(400, "invalid_request", `Referenced media '${rawMediaId}' is empty`);
      }
      totalDecodedBytes += bytes.byteLength;
      if (totalDecodedBytes > MAX_EDIT_IMAGES_BYTES) {
        throw new ApiError(413, "payload_too_large", "Reference images exceed 20 MiB total limit");
      }
      const mediaType = (contentType ?? "image/png").split(";")[0]!.trim().toLowerCase();
      const ext = IMAGE_EXT_BY_MIME[mediaType] || "png";
      parsed.push({ bytes, mediaType, filename: `image-${i}.${ext}` });
      continue;
    }

    if (typeof rawData !== "string" || !rawData.trim()) {
      throw new ApiError(400, "invalid_request", "Each image must have non-empty base64 `data`");
    }
    let mediaType = "image/png";
    if (rawMediaType !== undefined) {
      if (typeof rawMediaType !== "string") {
        throw new ApiError(400, "invalid_request", "Each image `mediaType` must be a valid `image/*` MIME type");
      }
      mediaType = rawMediaType.split(";")[0]!.trim().toLowerCase();
      if (!IMAGE_MEDIA_TYPE_RE.test(mediaType)) {
        throw new ApiError(400, "invalid_request", "Each image `mediaType` must be a valid `image/*` MIME type");
      }
    }

    const compactLen = rawData.replace(/\s+/g, "").length;
    totalBase64Chars += compactLen;
    if (totalBase64Chars > MAX_EDIT_IMAGES_BASE64_CHARS) {
      throw new ApiError(413, "payload_too_large", "Reference images exceed 20 MiB total limit");
    }

    const bytes = decodeBase64(rawData, "image data");
    if (bytes.byteLength === 0) {
      throw new ApiError(400, "invalid_request", "Each image must have non-empty base64 `data`");
    }
    totalDecodedBytes += bytes.byteLength;
    if (totalDecodedBytes > MAX_EDIT_IMAGES_BYTES) {
      throw new ApiError(413, "payload_too_large", "Reference images exceed 20 MiB total limit");
    }

    const ext = IMAGE_EXT_BY_MIME[mediaType] || "png";
    parsed.push({ bytes, mediaType, filename: `image-${i}.${ext}` });
  }

  return parsed;
}

function synthesizeSilentWav(durationMs = 200): Uint8Array {
  const sampleRate = 8000;
  const numSamples = Math.max(80, Math.floor((sampleRate * durationMs) / 1000));
  const dataSize = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);
  return new Uint8Array(buf);
}

/** OpenAI base for media calls: the tenant's own endpoint, else the platform's (`MEDIA_OPENAI_BASE_URL`, tests). */
function openAiBase(env: Env, cred: { apiKey?: string | null; baseUrl?: string | null } | null | undefined): string {
  // The tenant's endpoint; on the platform key OpenAI itself (a loopback override only in tests).
  const base = cred ? cred.baseUrl || "https://api.openai.com/v1" : testOverrideUrl(env, env.MEDIA_OPENAI_BASE_URL) || "https://api.openai.com/v1";
  return base.replace(/\/+$/, "");
}

interface ResolvedOpenAiMedia {
  apiKey: string | undefined;
  platformKey: boolean;
  base: string;
  useUpstream: boolean;
}

async function resolveOpenAiMedia(
  env: Env,
  tenantId: string,
  opts: {
    missingKeyMessage: string;
    model?: string;
    checkPlatformPrice?: () => void;
    validateUpstream?: () => void;
  },
): Promise<ResolvedOpenAiMedia> {
  const tenantStub = getTenantStub(env, tenantId);
  const cred = await tenantStub.getProviderSecret("openai");
  const apiKey = cred ? cred.apiKey : env.OPENAI_API_KEY; // a tenant record never borrows the platform key
  const platformKey = !cred;
  const mock = opts.model !== undefined && isMockModel(opts.model);
  if (opts.model !== undefined) {
    await assertMockModelAllowed(env, opts.model, () => tenantStub.mockModelsAllowed());
  }
  if (!mock && !apiKey) {
    throw new ApiError(503, "missing_provider_key", opts.missingKeyMessage);
  }
  const useUpstream = !mock;
  const base = openAiBase(env, cred);
  if (useUpstream && opts.model) {
    assertOpenAiMediaModel(opts.model);
    assertAudioAvailable(base, opts.model);
  }
  if (useUpstream && platformKey) opts.checkPlatformPrice?.();
  if (useUpstream) opts.validateUpstream?.();
  if (useUpstream && platformKey && opts.checkPlatformPrice) {
    await assertPlatformBalance(env, tenantId);
  }
  return { apiKey, platformKey, base, useUpstream };
}

async function postOpenAiMedia(
  media: { base: string; apiKey: string },
  path: string,
  body: FormData | Record<string, unknown>,
  opts: { errorCode: string; label: string; preserve5xxStatus?: boolean },
): Promise<Response> {
  const isForm = body instanceof FormData;
  try {
    return await fetchChecked(`${media.base}${path}`, {
      timeoutMs: EGRESS_DEADLINES.mediaMs,
      label: `openai ${opts.label}`,
      stream: true,
      errorBodyBytes: 8192,
      init: {
        method: "POST",
        headers: {
          Authorization: `Bearer ${media.apiKey}`,
          ...(isForm ? {} : { "Content-Type": "application/json" }),
        },
        body: isForm ? body : JSON.stringify(body),
        signal: withDeadline(EGRESS_DEADLINES.mediaMs),
      },
    });
  } catch (err) {
    if (err instanceof FetchError && err.kind === "status" && err.status !== undefined) {
      const errMsg = parseUpstreamErrorMessage(err.body ?? "", `Upstream ${opts.label} failed (${err.status})`);
      const status = !opts.preserve5xxStatus && err.status >= 500 ? 502 : err.status;
      throw new ApiError(status, opts.errorCode, errMsg);
    }
    const msg = err instanceof Error ? err.message : `Upstream ${opts.label} request failed`;
    throw new ApiError(502, opts.errorCode, msg);
  }
}

async function readUpstreamJson<T>(res: Response, errorCode: string, fallback: string): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch (err) {
    throw new ApiError(502, errorCode, err instanceof Error ? err.message : fallback);
  }
}

async function putMediaObject(
  env: Env,
  tenantId: string,
  key: string,
  bytes: Uint8Array,
  contentType: string,
  customMetadata: Record<string, string>,
): Promise<void> {
  const bucket = requireProductionBinding(env, "MEDIA_BUCKET", env.MEDIA_BUCKET);
  if (!bucket) return;
  await abuseMeteredBucket(env, tenantId, bucket).put(key, bytes, {
    httpMetadata: { contentType },
    customMetadata,
  });
}

async function settleMediaUsage(
  env: Env,
  tenantId: string,
  platformKey: boolean,
  usage: {
    refId: string;
    model: string;
    inputTokens: number;
    outputTokens?: number;
    costUsd: number;
    note: string;
    action?: string;
  },
): Promise<void> {
  // MONEY: the response is the terminal state; it is not sent until TenantDO acknowledged the charge.
  // Tenants on their own OpenAI key pay the provider directly: the platform charge is $0 (catalog cost
  // stays in the response for the caller's information), and usage is recorded as own-key.
  await settleUsageNow(
    env,
    tenantId,
    {
      responseCount: 0,
      refId: usage.refId,
      model: usage.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens ?? 0,
      vmMs: 0,
      costUsd: platformKey ? usage.costUsd : 0,
      note: usage.note,
      ...(platformKey ? {} : { byok: true }),
    },
    usage.action ?? usage.note,
  );
}

/**
 * Platform-key TTS price in USD per million input characters. OpenAI list prices: tts-1 $15/1M, tts-1-hd $30/1M;
 * gpt-4o-mini-tts is quoted at ~$0.015/min of audio, which is ~$15/1M characters at speaking pace.
 */
const SPEECH_USD_PER_MILLION_CHARS: Record<string, number> = {
  "tts-1": 15,
  "tts-1-hd": 30,
  "gpt-4o-mini-tts": 15,
};

/** USD for `characters` of speech on `model`; null when the model has no known price (never a guessed rate or floor). */
export function speechCostUsd(model: string, characters: number): number | null {
  const id = mediaModel(model, "");
  if (!Object.hasOwn(SPEECH_USD_PER_MILLION_CHARS, id)) return null;
  const rate = SPEECH_USD_PER_MILLION_CHARS[id]!;
  return Number(((Math.max(0, characters) * rate) / 1_000_000).toFixed(8));
}

/** Platform-key transcription price in USD per minute of audio (OpenAI list prices). */
export const TRANSCRIPTION_USD_PER_MINUTE: Record<string, number> = {
  "gpt-transcribe": 0.0045,
  "whisper-1": 0.006,
};

interface TranscriptionResponse {
  text?: string;
  language?: string | null;
  languages?: { code?: string }[];
  duration?: number;
  usage?: { type?: string; seconds?: number };
}

function transcriptionDuration(data: TranscriptionResponse, gptTranscribe: boolean): number | null {
  // Whisper's verbose duration can be more precise than its rounded usage.seconds.
  // Never estimate duration from timestamps, token counts, file size or a client-supplied field.
  const usageSeconds = data.usage?.type === "duration" ? data.usage.seconds : undefined;
  for (const seconds of gptTranscribe ? [usageSeconds, data.duration] : [data.duration, usageSeconds]) {
    if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) return seconds;
  }
  return null;
}

export interface TranscribeInput {
  audioBytes?: Uint8Array;
  audioBase64?: string;
  mediaId?: string;
  filename?: string;
  contentType?: string;
  model?: string;
  language?: string;
  prompt?: string;
}

export interface TranscribeResult {
  id: string;
  text: string;
  language: string | null;
  durationSeconds: number | null;
  model: string;
  costUsd: number;
}

export async function transcribeAudio(
  env: Env,
  tenantId: string,
  input: TranscribeInput,
): Promise<TranscribeResult> {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  let audioBytes = input.audioBytes ?? new Uint8Array(0);
  let explicitContentType = str(input.contentType);
  const explicitFilename = str(input.filename);

  if (input.mediaId !== undefined) {
    const cleanId = str(input.mediaId) ?? "";
    if (!MEDIA_SPEECH_ID_RE.test(cleanId)) {
      throw new ApiError(400, "invalid_request", "Invalid speech media ID (expected tts_...)");
    }
    const fetched = await fetchTenantMediaObject(env, tenantId, cleanId, {
      prefix: "speech",
      maxBytes: MAX_TRANSCRIPTION_BYTES,
      tooLargeMessage: "Audio file exceeds 25 MiB limit",
    });
    audioBytes = fetched.bytes;
    explicitContentType = explicitContentType ?? fetched.contentType;
  } else if (audioBytes.byteLength === 0 && input.audioBase64) {
    const rawB64 = str(input.audioBase64);
    if (rawB64) audioBytes = decodeBase64(rawB64, "audioBase64");
  }

  const model = mediaModel(input.model, DEFAULT_TRANSCRIPTION_MODEL);
  if (REALTIME_ONLY.has(model)) {
    throw new ApiError(400, "invalid_request", `'${model}' requires Realtime. Use '${DEFAULT_TRANSCRIPTION_MODEL}' for recorded audio.`);
  }
  const language = str(input.language) ?? "";
  const hintText = typeof input.prompt === "string" ? input.prompt : "";
  const { filename, contentType } = resolveAudioFileMeta(explicitFilename, explicitContentType);
  const mediaId = randomId("aud", 8);
  const ratePerMinute = Object.hasOwn(TRANSCRIPTION_USD_PER_MINUTE, model) ? TRANSCRIPTION_USD_PER_MINUTE[model] : undefined;

  // No key is an error, never a made-up transcript.
  const media = await resolveOpenAiMedia(env, tenantId, {
    missingKeyMessage: "No OpenAI API key is configured for transcription",
    model,
    checkPlatformPrice: () => {
      if (ratePerMinute === undefined) {
        throw new ApiError(400, "model_price_unknown", `Transcription model '${model}' has no known platform price. Use '${DEFAULT_TRANSCRIPTION_MODEL}' or your own OpenAI key.`);
      }
    },
    validateUpstream: () => {
      if (audioBytes.byteLength === 0) throw new ApiError(400, "invalid_request", "Audio file is required");
    },
  });

  await putMediaObject(env, tenantId, `${tenantId}/transcriptions/${mediaId}/${filename}`, audioBytes, contentType, {
    tenantId,
    model,
    createdAt: String(Date.now()),
  });

  if (media.useUpstream && media.apiKey) {
    const fd = new FormData();
    fd.append("file", new Blob([audioBytes as BufferSource], { type: contentType }), filename);
    fd.append("model", model);
    // GPT-Transcribe accepts JSON and a list of language hints. Keep the original
    // verbose wire contract for explicit Whisper and unknown BYOK deployments.
    const gptTranscribe = model === "gpt-transcribe";
    fd.append("response_format", gptTranscribe || LEGACY_GPT_TRANSCRIBE.has(model) ? "json" : "verbose_json");
    if (hintText) fd.append("prompt", hintText);
    if (language) fd.append(gptTranscribe ? "languages[]" : "language", language);

    const upstream = await postOpenAiMedia(
      { base: media.base, apiKey: media.apiKey },
      "/audio/transcriptions",
      fd,
      { errorCode: "transcription_failed", label: "transcription", preserve5xxStatus: true },
    );
    const data = await readUpstreamJson<TranscriptionResponse>(
      upstream,
      "transcription_failed",
      "Failed to read upstream transcription response",
    );
    if (typeof data?.text !== "string") {
      throw new ApiError(502, "transcription_failed", "The provider returned no transcription text");
    }
    const durationSeconds = transcriptionDuration(data, gptTranscribe);
    if (media.platformKey && durationSeconds === null) {
      // The price is per minute of audio: without the provider's duration there is nothing true to bill.
      console.error(JSON.stringify({ event: "transcription_duration_unknown", tenantId, model, refId: `tr:${mediaId}` }));
      throw new ApiError(502, "transcription_duration_unknown", "The provider reported no audio duration, so the transcription cannot be billed");
    }
    const costUsd = durationSeconds !== null && ratePerMinute !== undefined
      ? Number(((durationSeconds / 60) * ratePerMinute).toFixed(8))
      : 0;

    await settleMediaUsage(env, tenantId, media.platformKey, {
      refId: `tr:${mediaId}`,
      model,
      inputTokens: 0,
      costUsd,
      note: "POST /v2/transcriptions",
    });

    return {
      id: mediaId,
      text: data.text,
      language: str(data.languages?.[0]?.code) ?? str(data.language) ?? (language || null),
      durationSeconds,
      model,
      costUsd,
    };
  }

  // A mock model only (refused in production): canned text, never billed.
  return {
    id: mediaId,
    text: hintText || `Transcribed ${filename} (${audioBytes.byteLength} bytes)`,
    language: language || null,
    durationSeconds: 0,
    model,
    costUsd: 0,
  };
}

export interface SpeechInput {
  input?: unknown;
  text?: unknown;
  voice?: unknown;
  model?: unknown;
  format?: unknown;
}

export interface SpeechResult {
  id: string;
  audioBytes: Uint8Array;
  contentType: string;
  sizeBytes: number;
  model: string;
  voice: string;
  costUsd: number;
}

export async function synthesizeSpeech(
  env: Env,
  tenantId: string,
  body: SpeechInput,
): Promise<SpeechResult> {
  const speechInput = typeof body.input === "string" ? body.input : typeof body.text === "string" ? body.text : "";
  if (!speechInput.trim()) {
    throw new ApiError(400, "invalid_request", "`input` or `text` is required");
  }

  const model = mediaModel(body.model, DEFAULT_SPEECH_MODEL);
  const voice = typeof body.voice === "string" && body.voice ? body.voice : "alloy";
  if (REALTIME_ONLY.has(model)) {
    throw new ApiError(400, "invalid_request", `'${model}' requires Realtime. Use /v2/voice/calls with a WebRTC offer for live audio.`);
  }
  if ((model === "tts-1" || model === "tts-1-hd") && ["ballad", "verse", "marin", "cedar"].includes(voice)) {
    throw new ApiError(400, "invalid_request", `'${model}' does not support voice '${voice}'. Choose a supported voice such as 'alloy'.`);
  }
  const format = body.format === undefined ? "mp3" : body.format;
  const mediaId = randomId("tts", 8);

  // No key is an error, never a silent clip.
  const media = await resolveOpenAiMedia(env, tenantId, {
    missingKeyMessage: "No OpenAI API key is configured for speech",
    model,
    checkPlatformPrice: () => {
      if (speechCostUsd(model, 0) === null) {
        throw new ApiError(400, "model_price_unknown", `Speech model '${model}' has no known platform price. Use your own key with a compatible speech endpoint.`);
      }
    },
  });

  let audioBytes: Uint8Array;
  let contentType: string;
  let costUsd = 0;

  if (media.useUpstream && media.apiKey) {
    const upstream = await postOpenAiMedia(
      { base: media.base, apiKey: media.apiKey },
      "/audio/speech",
      { model, voice, input: speechInput, response_format: format },
      { errorCode: "speech_failed", label: "speech" },
    );
    audioBytes = new Uint8Array(await upstream.arrayBuffer());
    const defaultType = format === "wav" ? "audio/wav" : format === "pcm" ? "audio/pcm" : "audio/mpeg";
    contentType = upstream.headers.get("content-type") || defaultType;
    if (!audioBytes.length || !isAllowedSpeechMime(contentType)) {
      throw new ApiError(502, "speech_failed", "The provider returned no usable audio");
    }
    costUsd = media.platformKey ? speechCostUsd(model, speechInput.length)! : 0;
    await settleMediaUsage(env, tenantId, media.platformKey, {
      refId: `tts:${mediaId}`,
      model,
      inputTokens: speechInput.length,
      costUsd,
      note: "POST /v2/speech",
    });
  } else {
    // A mock model only (refused in production): a silent clip, never billed.
    audioBytes = synthesizeSilentWav(250);
    contentType = "audio/wav";
  }

  await putMediaObject(env, tenantId, `speech/${mediaId}`, audioBytes, contentType, {
    tenantId,
    voice,
    model,
    source: "speech",
    createdAt: String(Date.now()),
  });

  return {
    id: mediaId,
    audioBytes,
    contentType,
    sizeBytes: audioBytes.byteLength,
    model,
    voice,
    costUsd,
  };
}

export interface ImageGenerateInput {
  prompt?: unknown;
  model?: unknown;
  size?: unknown;
  quality?: unknown;
  background?: unknown;
  images?: unknown;
}

export interface ImageGenerateResult {
  id: string;
  url: string;
  contentType: string;
  sizeBytes: number;
  costUsd: number;
}

export async function generateImage(
  env: Env,
  tenantId: string,
  body: ImageGenerateInput,
): Promise<ImageGenerateResult> {
  if (!body || typeof body !== "object" || typeof body.prompt !== "string" || !body.prompt.trim()) {
    throw new ApiError(400, "invalid_request", "`prompt` is required");
  }

  const prompt = body.prompt;
  const size = typeof body.size === "string" && body.size.trim() ? body.size.trim() : "1024x1024";
  const quality = typeof body.quality === "string" && body.quality.trim() ? body.quality.trim() : undefined;
  const background = typeof body.background === "string" && body.background.trim() ? body.background.trim() : undefined;
  const referenceImages = await resolveReferenceImages(env, tenantId, body.images);

  const imageId = randomId("img", 8);
  // The requested model exactly; with none, the documented default. Never rewritten to another model.
  const model = mediaModel(body.model, DEFAULT_IMAGE_MODEL);
  const imagePrice = Object.hasOwn(IMAGE_TOKEN_PRICES, model) ? IMAGE_TOKEN_PRICES[model] : undefined;

  // No key is an error, never a placeholder image.
  const media = await resolveOpenAiMedia(env, tenantId, {
    missingKeyMessage: "No OpenAI API key is configured for images",
    model,
    checkPlatformPrice: () => {
      if (!imagePrice) {
        throw new ApiError(400, "image_model_unsupported", `Image model '${model}' is not offered on platform credits; use ${Object.keys(IMAGE_TOKEN_PRICES).join(", ")}, or your own OpenAI key`);
      }
    },
  });

  let imageBytes: Uint8Array = MINIMAL_PNG_BYTES;
  let usageTokens = { inputTokens: 0, outputTokens: 0 };
  let costUsd = 0;

  if (media.useUpstream && media.apiKey) {
    const modelLower = model.toLowerCase();
    const isGptImageModel = modelLower.startsWith("gpt-image-") || modelLower.includes("/gpt-image-");
    const fields: Record<string, string> = {
      model,
      prompt,
      size,
      ...(quality ? { quality } : {}),
      ...(background ? { background } : {}),
      ...(isGptImageModel ? {} : { response_format: "b64_json" }),
    };
    let reqBody: FormData | Record<string, unknown> = fields;
    if (referenceImages.length > 0) {
      const fd = new FormData();
      const fieldName = referenceImages.length === 1 ? "image" : "image[]";
      for (const img of referenceImages) {
        fd.append(fieldName, new Blob([img.bytes as BufferSource], { type: img.mediaType }), img.filename);
      }
      for (const [k, v] of Object.entries(fields)) fd.append(k, v);
      reqBody = fd;
    }

    const upstream = await postOpenAiMedia(
      { base: media.base, apiKey: media.apiKey },
      referenceImages.length > 0 ? "/images/edits" : "/images/generations",
      reqBody,
      { errorCode: "image_generation_failed", label: "image generation" },
    );
    const json = await readUpstreamJson<{
      data?: Array<{ b64_json?: string; url?: string }>;
      usage?: ImageUsage;
    }>(upstream, "image_generation_failed", "Failed to read upstream image response");

    // Billed per token from the provider's usage; a platform image without usage is not billed at a guess.
    const billed = imagePrice ? imageCostUsd(imagePrice, json.usage) : null;
    if (media.platformKey && billed === null) {
      console.error(JSON.stringify({ event: "image_cost_unreported", tenantId, model, refId: `img:${imageId}` }));
      throw new ApiError(502, "image_cost_unreported", "The provider reported no token usage for the image, so it cannot be billed");
    }
    costUsd = billed?.costUsd ?? 0;
    usageTokens = billed ? { inputTokens: billed.inputTokens, outputTokens: billed.outputTokens } : usageTokens;
    if (costUsd > 0) {
      // MONEY: the provider bills the generation once it answered with usage, so the charge settles here, before
      // download, validation or R2 write: a later failure still bills what was used (#1442).
      await settleMediaUsage(env, tenantId, media.platformKey, {
        refId: `img:${imageId}`,
        model,
        inputTokens: usageTokens.inputTokens,
        outputTokens: usageTokens.outputTokens,
        costUsd,
        note: referenceImages.length > 0 ? "POST /v2/images (edit)" : "POST /v2/images",
        action: "POST /v2/images",
      });
    }
    const first = json.data?.[0];
    if (typeof first?.b64_json === "string" && first.b64_json.trim()) {
      imageBytes = decodeBase64(first.b64_json, "upstream image b64_json");
    } else if (typeof first?.url === "string" && first.url.trim()) {
      try {
        const res = await fetchChecked(first.url, {
          timeoutMs: EGRESS_DEADLINES.imageDownloadMs,
          maxBytes: EGRESS_DEADLINES.imageDownloadBytes,
          label: "generated image download",
        });
        imageBytes = res.bytes;
      } catch (err) {
        const msg = err instanceof FetchError && err.kind === "too_large"
          ? `Generated image exceeds ${EGRESS_DEADLINES.imageDownloadBytes} bytes`
          : err instanceof FetchError && err.kind === "status"
            ? `Failed to download generated image (${err.status})`
            : err instanceof Error ? err.message : "Failed to download generated image";
        throw new ApiError(502, "image_generation_failed", msg);
      }
    } else {
      throw new ApiError(502, "image_generation_failed", "Upstream image response contained neither b64_json nor url");
    }
  }

  // Provider output can come from a tenant-configured endpoint. Inspect bytes before writing to public media storage.
  const image = Buffer.from(imageBytes.buffer, imageBytes.byteOffset, imageBytes.byteLength);
  const header = imageHeader(image);
  if (!header?.width || !header.height || !imageIntact(image, header.mimeType)) {
    throw new ApiError(502, "image_generation_failed", "Upstream did not return a valid PNG, JPEG, WebP, or GIF");
  }
  const contentType = header.mimeType;

  await putMediaObject(env, tenantId, `images/${imageId}`, imageBytes, contentType, {
    tenantId,
    prompt: prompt.slice(0, 256),
    model,
    createdAt: String(Date.now()),
  });

  return {
    id: imageId,
    url: `/v2/images/${imageId}`,
    contentType,
    sizeBytes: imageBytes.byteLength,
    costUsd,
  };
}

function isAllowedSpeechMime(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const base = contentType.split(";")[0]!.trim().toLowerCase();
  return base.startsWith("audio/") || base === "application/octet-stream";
}

async function authorizePrivateMediaRead(
  env: Env,
  mediaId: string,
  ownerTenant: string | undefined,
  tenantId: string | undefined,
  signed: { exp?: string | null; sig?: string | null; requireSignedUrl?: boolean } | undefined,
  missingMsg: string,
): Promise<number> {
  if (tenantId && ownerTenant === tenantId && !signed?.requireSignedUrl) {
    return MEDIA_SIGNED_URL_TTL_SECONDS;
  }
  const verified =
    signed?.exp && signed?.sig && ownerTenant
      ? await verifyMediaUrlSignature(env, mediaId, ownerTenant, signed.exp, signed.sig)
      : null;
  if (!verified?.valid) {
    if (tenantId && (!ownerTenant || ownerTenant !== tenantId)) {
      throw new ApiError(404, "media_not_found", `Media '${mediaId}' not found`);
    }
    if (signed?.requireSignedUrl) {
      throw new ApiError(403, "forbidden", "Missing required scope: media:read");
    }
    throw new ApiError(401, "unauthorized", missingMsg);
  }
  return Math.min(MEDIA_SIGNED_URL_TTL_SECONDS, verified.remainingSeconds);
}

export async function getMediaObjectResponse(
  env: Env,
  imageId: string,
  tenantId?: string,
  signed?: { exp?: string | null; sig?: string | null; requireSignedUrl?: boolean; allowSpeech?: boolean },
): Promise<Response> {
  if (!env.MEDIA_BUCKET) {
    throw new ApiError(501, "media_bucket_unconfigured", "MEDIA_BUCKET R2 binding is not configured");
  }
  const isSpeech = Boolean(signed?.allowSpeech && MEDIA_SPEECH_ID_RE.test(imageId));
  const key = isSpeech ? `speech/${imageId}` : `images/${imageId}`;
  const obj = await env.MEDIA_BUCKET.get(key);
  if (!obj) {
    if (isSpeech) {
      throw new ApiError(404, "media_not_found", `Media '${imageId}' not found`);
    }
    throw new ApiError(404, "image_not_found", `Image '${imageId}' not found`);
  }
  const ownerTenant = obj.customMetadata?.tenantId;
  const headers = new Headers({
    "Content-Security-Policy": "sandbox",
    "X-Content-Type-Options": "nosniff",
  });
  if (isSpeech || obj.customMetadata?.source === "upload") {
    const maxAge = await authorizePrivateMediaRead(
      env,
      imageId,
      ownerTenant,
      tenantId,
      signed,
      "Authentication or valid signed URL required for uploaded media",
    );
    headers.set("Cache-Control", `private, max-age=${maxAge}`);
    headers.set("Vary", "Authorization");
  } else {
    if (tenantId && ownerTenant && ownerTenant !== tenantId) {
      throw new ApiError(403, "forbidden", "Image belongs to a different tenant");
    }
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
  }

  const contentType = await assertAllowedMediaContentType(obj.httpMetadata?.contentType, isSpeech, imageId, obj.body);
  headers.set("Content-Type", contentType);
  return new Response(obj.body, { headers });
}

export interface MediaMetadataResult {
  mediaId: string;
  id: string;
  url: string;
  path: string;
  expiresAt?: string;
  contentType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  model?: string;
  voice?: string;
  source?: string;
}

export async function getMediaMetadata(
  env: Env,
  tenantId: string,
  id: string,
  publicOrigin: string,
): Promise<MediaMetadataResult> {
  const isImage = MEDIA_IMAGE_ID_RE.test(id);
  const isSpeech = MEDIA_SPEECH_ID_RE.test(id);
  if (!isImage && !isSpeech) {
    throw new ApiError(400, "invalid_request", "Invalid media ID");
  }
  if (!env.MEDIA_BUCKET) {
    throw new ApiError(501, "media_bucket_unconfigured", "MEDIA_BUCKET R2 binding is not configured");
  }
  const key = isSpeech ? `speech/${id}` : `images/${id}`;
  const obj = await env.MEDIA_BUCKET.head(key);
  if (!obj) {
    throw new ApiError(404, "media_not_found", `Media '${id}' not found`);
  }

  const ownerTenant = obj.customMetadata?.tenantId;
  let path: string;
  let expiresAt: string | undefined;
  if (isSpeech || obj.customMetadata?.source === "upload") {
    if (!ownerTenant || ownerTenant !== tenantId) {
      throw new ApiError(404, "media_not_found", `Media '${id}' not found`);
    }
    const signed = await signMediaUrlParams(env, id, tenantId);
    path = isSpeech
      ? `/v2/media/${id}?exp=${signed.exp}&sig=${signed.sig}`
      : `/v2/images/${id}?exp=${signed.exp}&sig=${signed.sig}`;
    expiresAt = signed.expiresAt;
  } else {
    if (ownerTenant && ownerTenant !== tenantId) {
      throw new ApiError(403, "forbidden", "Image belongs to a different tenant");
    }
    path = `/v2/images/${id}`;
  }

  const contentType = await assertAllowedMediaContentType(obj.httpMetadata?.contentType, isSpeech, id);

  const width = obj.customMetadata?.width ? Number(obj.customMetadata.width) : undefined;
  const height = obj.customMetadata?.height ? Number(obj.customMetadata.height) : undefined;
  return {
    mediaId: id,
    id,
    url: `${publicOrigin}${path}`,
    path,
    ...(expiresAt ? { expiresAt } : {}),
    contentType,
    sizeBytes: obj.size,
    ...(width !== undefined && Number.isFinite(width) ? { width } : {}),
    ...(height !== undefined && Number.isFinite(height) ? { height } : {}),
    ...(obj.customMetadata?.model ? { model: obj.customMetadata.model } : {}),
    ...(obj.customMetadata?.voice ? { voice: obj.customMetadata.voice } : {}),
    ...(obj.customMetadata?.source ? { source: obj.customMetadata.source } : {}),
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

export interface ModerateImageInput {
  bytes?: Uint8Array;
  dataBase64?: string;
  mediaId?: string;
  contentType?: string;
}

export interface ModerateImageResult {
  id: string;
  model: string;
  flagged: boolean;
  categories: Record<string, boolean>;
  category_scores: Record<string, number>;
  category_applied_input_types: Record<string, string[]>;
}

export async function moderateImage(
  env: Env,
  tenantId: string,
  input: ModerateImageInput,
): Promise<ModerateImageResult> {
  let bytes: Uint8Array;
  let mimeType: string;

  if (input.bytes !== undefined) {
    mimeType = (input.contentType ?? "").split(";")[0]!.trim().toLowerCase();
    if (mimeType !== "image/jpeg" && mimeType !== "image/png") {
      throw new ApiError(400, "invalid_request", "Content-Type must be image/jpeg or image/png");
    }
    if (input.bytes.byteLength === 0) {
      throw new ApiError(400, "invalid_request", "Image body is empty");
    }
    if (input.bytes.byteLength > MAX_MODERATION_IMAGE_BYTES) {
      throw new ApiError(413, "payload_too_large", "Image exceeds 5 MiB moderation limit");
    }
    bytes = input.bytes;
  } else if (input.mediaId !== undefined) {
    const cleanId = input.mediaId.trim();
    if (!MEDIA_IMAGE_ID_RE.test(cleanId)) {
      throw new ApiError(400, "invalid_request", "Invalid media ID (expected img_...)");
    }
    let resolvedMime = "image/png";
    const fetched = await fetchTenantMediaObject(env, tenantId, cleanId, {
      prefix: "images",
      maxBytes: MAX_MODERATION_IMAGE_BYTES,
      tooLargeMessage: "Image exceeds 5 MiB moderation limit",
      validateContentType: (rawCt) => {
        const ct = rawCt.split(";")[0]!.trim().toLowerCase();
        if (ct !== "image/jpeg" && ct !== "image/png") {
          throw new ApiError(400, "invalid_request", "Content-Type must be image/jpeg or image/png");
        }
        resolvedMime = ct;
      },
    });
    bytes = fetched.bytes;
    mimeType = resolvedMime;
  } else if (typeof input.dataBase64 === "string" && input.dataBase64.trim()) {
    const compactLen = input.dataBase64.replace(/\s+/g, "").length;
    const maxB64 = Math.ceil((MAX_MODERATION_IMAGE_BYTES * 4) / 3) + 16;
    if (compactLen > maxB64) {
      throw new ApiError(413, "payload_too_large", "Image exceeds 5 MiB moderation limit");
    }
    bytes = decodeBase64(input.dataBase64, "data");
    if (bytes.byteLength === 0) {
      throw new ApiError(400, "invalid_request", "Image body is empty");
    }
    if (bytes.byteLength > MAX_MODERATION_IMAGE_BYTES) {
      throw new ApiError(413, "payload_too_large", "Image exceeds 5 MiB moderation limit");
    }
    const declared = input.contentType ? input.contentType.split(";")[0]!.trim().toLowerCase() : undefined;
    const detected = imageHeader(Buffer.from(bytes))?.mimeType;
    mimeType = declared ?? detected ?? "";
    if (mimeType !== "image/jpeg" && mimeType !== "image/png") {
      throw new ApiError(400, "invalid_request", "Content-Type must be image/jpeg or image/png");
    }
  } else {
    throw new ApiError(400, "invalid_request", "Provide `mediaId` or base64 `data` (image/jpeg or image/png)");
  }

  const media = await resolveOpenAiMedia(env, tenantId, {
    missingKeyMessage: "OpenAI API key is not configured for image moderation",
  });
  const dataUrl = `data:${mimeType};base64,${bytesToBase64(bytes)}`;
  const upstream = await postOpenAiMedia(
    { base: media.base, apiKey: media.apiKey! },
    "/moderations",
    { model: "omni-moderation-latest", input: [{ type: "image_url", image_url: { url: dataUrl } }] },
    { errorCode: "moderation_upstream_error", label: "moderation" },
  );
  const data = await readUpstreamJson<{
    id?: string;
    model?: string;
    results?: Array<{
      flagged?: boolean;
      categories?: Record<string, boolean>;
      category_scores?: Record<string, number>;
      category_applied_input_types?: Record<string, string[]>;
    }>;
  }>(upstream, "moderation_upstream_error", "Malformed moderation response");
  const first = data.results?.[0];
  if (!data.id || !data.model || !first || typeof first.flagged !== "boolean") {
    throw new ApiError(502, "moderation_upstream_error", "Malformed moderation response");
  }
  return {
    id: data.id,
    model: data.model,
    flagged: first.flagged,
    categories: first.categories ?? {},
    category_scores: first.category_scores ?? {},
    category_applied_input_types: first.category_applied_input_types ?? {},
  };
}

export type VoiceProvider = "elevenlabs" | "grok" | "openai" | "gemini";

export interface LibraryVoice {
  provider: VoiceProvider;
  id: string;
  name: string;
  description: string | null;
  labels: Record<string, string>;
  previewUrl: string | null;
  category: string | null;
  publicOwnerId: string | null;
}

const BUILTIN_VOICES: Record<Exclude<VoiceProvider, "elevenlabs">, Array<{ id: string; name: string; description: string; labels: Record<string, string> }>> = {
  openai: [
    { id: "alloy", name: "Alloy", description: "Neutral and balanced voice", labels: { gender: "neutral" } },
    { id: "ash", name: "Ash", description: "Clear and steady voice", labels: { gender: "male" } },
    { id: "ballad", name: "Ballad", description: "Warm and expressive voice", labels: { gender: "male" } },
    { id: "coral", name: "Coral", description: "Bright and friendly voice", labels: { gender: "female" } },
    { id: "echo", name: "Echo", description: "Resonant and calm voice", labels: { gender: "male" } },
    { id: "sage", name: "Sage", description: "Calm and measured voice", labels: { gender: "female" } },
    { id: "shimmer", name: "Shimmer", description: "Crisp and upbeat voice", labels: { gender: "female" } },
    { id: "verse", name: "Verse", description: "Dynamic and engaging voice", labels: { gender: "male" } },
    { id: "marin", name: "Marin", description: "Natural conversational voice", labels: { gender: "female" } },
    { id: "cedar", name: "Cedar", description: "Grounded conversational voice", labels: { gender: "male" } },
  ],
  grok: [
    { id: "ara", name: "Ara", description: "Warm conversational female voice", labels: { gender: "female" } },
    { id: "eve", name: "Eve", description: "Energetic female voice", labels: { gender: "female" } },
    { id: "leo", name: "Leo", description: "Authoritative male voice", labels: { gender: "male" } },
    { id: "rex", name: "Rex", description: "Confident male voice", labels: { gender: "male" } },
    { id: "sal", name: "Sal", description: "Smooth balanced voice", labels: { gender: "neutral" } },
  ],
  gemini: [
    { id: "Puck", name: "Puck", description: "Upbeat conversational voice", labels: {} },
    { id: "Charon", name: "Charon", description: "Informative deeper voice", labels: {} },
    { id: "Kore", name: "Kore", description: "Firm clear voice", labels: {} },
    { id: "Fenrir", name: "Fenrir", description: "Excitable expressive voice", labels: {} },
    { id: "Aoede", name: "Aoede", description: "Breezy conversational voice", labels: {} },
    { id: "Leda", name: "Leda", description: "Youthful bright voice", labels: {} },
    { id: "Orus", name: "Orus", description: "Firm steady voice", labels: {} },
    { id: "Zephyr", name: "Zephyr", description: "Bright smooth voice", labels: {} },
  ],
};

export interface SearchVoicesInput {
  provider?: string;
  q?: string;
  category?: string;
  limit?: number;
  cursor?: string;
}

export interface SearchVoicesResult {
  provider: VoiceProvider;
  voices: LibraryVoice[];
  total?: number;
  nextCursor?: string;
}

export async function searchVoices(
  env: Env,
  tenantId: string,
  input: SearchVoicesInput,
): Promise<SearchVoicesResult> {
  const rawProvider = (input.provider ?? "elevenlabs").trim().toLowerCase();
  if (rawProvider !== "elevenlabs" && rawProvider !== "openai" && rawProvider !== "grok" && rawProvider !== "gemini") {
    throw new ApiError(400, "invalid_request", "Unsupported voice provider");
  }
  const q = (input.q ?? "").trim();
  const category = (input.category ?? "").trim();
  const limitRaw = Number(input.limit ?? 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(50, Math.max(1, Math.floor(limitRaw))) : 10;

  let offset = 0;
  if (input.cursor !== undefined && input.cursor !== "") {
    const trimmed = input.cursor.trim();
    const parsed = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new ApiError(400, "invalid_cursor", `Invalid pagination cursor '${input.cursor}'`);
    }
    offset = parsed;
  }

  if (rawProvider !== "elevenlabs") {
    const qLower = q.toLowerCase();
    const matched = BUILTIN_VOICES[rawProvider]
      .filter((v) => !qLower || v.name.toLowerCase().includes(qLower) || v.id.toLowerCase().includes(qLower) || v.description.toLowerCase().includes(qLower));
    const page = matched.slice(offset, offset + limit);
    const nextCursor = offset + limit < matched.length ? String(offset + limit) : undefined;
    const voices: LibraryVoice[] = page.map((v) => ({
      provider: rawProvider,
      id: v.id,
      name: v.name,
      description: v.description,
      labels: v.labels,
      previewUrl: null,
      category: null,
      publicOwnerId: null,
    }));
    return { provider: rawProvider, voices, total: matched.length, ...(nextCursor ? { nextCursor } : {}) };
  }

  const cred = await getTenantStub(env, tenantId).getProviderSecret("elevenlabs");
  const apiKey = cred ? cred.apiKey : env.ELEVENLABS_API_KEY; // a tenant record never borrows the platform key
  if (!apiKey) {
    throw new ApiError(503, "missing_provider_key", "ElevenLabs API key is not configured for voice search");
  }
  const base = (cred ? cred.baseUrl || "https://api.elevenlabs.io" : testOverrideUrl(env, env.VOICE_ELEVENLABS_BASE_URL) || "https://api.elevenlabs.io").replace(/\/+$/, "");
  const query = new URLSearchParams({ page_size: String(limit) });
  if (q) query.set("search", q);
  if (category) query.set("category", category);

  let data: {
    voices?: Array<{
      voice_id?: string;
      name?: string;
      description?: string | null;
      preview_url?: string | null;
      category?: string | null;
      public_owner_id?: string | null;
      accent?: string;
      gender?: string;
      age?: string;
      descriptive?: string;
      use_case?: string;
      language?: string;
    }>;
  };
  try {
    const res = await fetchChecked(`${base}/v1/shared-voices?${query.toString()}`, {
      timeoutMs: EGRESS_DEADLINES.mediaMs,
      maxBytes: 2 * 1024 * 1024,
      label: "elevenlabs voice search",
      init: {
        headers: { "xi-api-key": apiKey, Accept: "application/json" },
      },
    });
    data = res.json();
  } catch (err) {
    if (err instanceof FetchError && err.kind === "status" && err.status !== undefined) {
      throw new ApiError(
        err.status >= 500 ? 502 : err.status,
        "voice_search_upstream_error",
        (err.body ?? "").slice(0, 300) || `ElevenLabs voice search failed (${err.status})`,
      );
    }
    throw new ApiError(
      502,
      "voice_search_upstream_error",
      err instanceof Error ? err.message : "ElevenLabs voice search failed",
    );
  }
  const voices: LibraryVoice[] = (data.voices ?? [])
    .filter((v): v is typeof v & { voice_id: string; name: string } => typeof v.voice_id === "string" && typeof v.name === "string")
    .slice(0, limit)
    .map((v) => {
      const labels: Record<string, string> = {};
      for (const k of ["accent", "gender", "age", "descriptive", "use_case", "language"] as const) {
        const val = v[k];
        if (typeof val === "string" && val.trim()) labels[k] = val.trim();
      }
      return {
        provider: "elevenlabs",
        id: v.voice_id,
        name: v.name,
        description: typeof v.description === "string" ? v.description : null,
        labels,
        previewUrl: typeof v.preview_url === "string" ? v.preview_url : null,
        category: typeof v.category === "string" ? v.category : null,
        publicOwnerId: typeof v.public_owner_id === "string" ? v.public_owner_id : null,
      };
    });
  return { provider: "elevenlabs", voices };
}

export async function renderSvgForTenant(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  tenantId: string,
  input: { svg?: unknown; files?: unknown; format?: unknown; note?: string },
) {
  if (!input || typeof input !== "object" || Array.isArray(input) || (input.format !== undefined && input.format !== "png")) {
    throw new ApiError(400, "invalid_svg", "Supply an SVG and select PNG output");
  }
  const startedAt = Date.now();
  const deadline = {
    deadlineAt: startedAt + SVG_RENDER_LIMITS.renderTimeoutMs,
    timeoutMs: SVG_RENDER_LIMITS.renderTimeoutMs,
  };
  const tenantStub = getTenantStub(env, tenantId);
  const note = input.note ?? "POST /v2/images/render";
  let rendered: Awaited<ReturnType<typeof renderSvg>>;
  try {
    const files = await resolveRenderFiles(env, tenantId, input.files, deadline);
    rendered = await renderSvg(env, input.svg, files, deadline);
  } catch (error) {
    ctx.waitUntil(recordSvgRenderUsage(tenantStub, Date.now() - startedAt, note, {
      ok: false,
      code: error instanceof ApiError ? error.code : "internal_error",
    }));
    throw error;
  }
  // Usage is recorded off the response path: the caller gets the PNG without waiting on the TenantDO call.
  ctx.waitUntil(recordSvgRenderUsage(tenantStub, Date.now() - startedAt, note));
  return rendered;
}

export interface RenderSvgMediaResult {
  id: string;
  mediaId: string;
  url: string;
  path: string;
  expiresAt: string;
  contentType: "image/png";
  width: number;
  height: number;
  sizeBytes: number;
  fallbackScripts?: string[];
}

export async function renderSvgToMedia(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil">,
  tenantId: string,
  publicOrigin: string,
  input: { svg?: unknown; files?: unknown; format?: unknown },
): Promise<RenderSvgMediaResult> {
  if (!env.MEDIA_BUCKET) {
    throw new ApiError(501, "media_bucket_unconfigured", "MEDIA_BUCKET R2 binding is not configured");
  }
  const rendered = await renderSvgForTenant(env, ctx, tenantId, {
    ...input,
    note: "MCP media_write.render_svg",
  });
  const bytes = Buffer.from(rendered.data, "base64");
  const id = randomId("img", 8);
  await abuseMeteredBucket(env, tenantId, env.MEDIA_BUCKET).put(`images/${id}`, new Uint8Array(bytes), {
    httpMetadata: { contentType: "image/png" },
    customMetadata: {
      tenantId,
      source: "upload",
      width: String(rendered.width),
      height: String(rendered.height),
      createdAt: String(Date.now()),
    },
  });
  const signed = await signMediaUrlParams(env, id, tenantId);
  const path = `/v2/images/${id}?exp=${signed.exp}&sig=${signed.sig}`;
  return {
    id,
    mediaId: id,
    url: `${publicOrigin}${path}`,
    path,
    expiresAt: signed.expiresAt,
    contentType: rendered.contentType,
    width: rendered.width,
    height: rendered.height,
    sizeBytes: bytes.byteLength,
    ...(rendered.fallbackScripts ? { fallbackScripts: rendered.fallbackScripts } : {}),
  };
}
