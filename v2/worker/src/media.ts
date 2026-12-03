import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClientRequest } from "effect/http";
import { assertPlatformFunds } from "./starter-credit.ts";
import { withFundingReport } from "./funding-guard.ts";
import { abuseMeteredBucket } from "./abuse-storage.ts";
import { randomId } from "./crypto.ts";
import { EgressHttpClient } from "./effect/egress.ts";
import { fromApiError, InternalDefectError, toApiError, type DomainError } from "./effect/errors.ts";
import { EGRESS_DEADLINES, withDeadline } from "./lib/egress.ts";
import { imageHeader, imageIntact, RASTER_IMAGE_MIME_TYPES } from "./lib/image-header.ts";
import { MEDIA_SIGNED_URL_TTL_SECONDS, verifyMediaUrlSignatureEffect } from "./svg-render.ts";
import { settleUsageNow } from "./settlement.ts";
import { getTenantStub, platformCreditReserve } from "./tenant-do.ts";
import { assertMockModelAllowedEffect, isMockModel, requireProductionBindingEffect, testOverrideUrl } from "./lib/runtime-env.ts";
import { ApiError, jsonResponse, type Env } from "./types.ts";

function mediaIoError(cause: unknown) {
  return new InternalDefectError({ code: "internal_error", message: "Media operation failed", cause });
}

const mediaIo = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: mediaIoError });
const mediaError = (status: number, code: string, message: string) => fromApiError(new ApiError(status, code, message));

function runMediaOperation<A>(effect: Effect.Effect<A, DomainError>): Promise<A> {
  return Effect.runPromise(effect.pipe(
    Effect.mapError((error) => error._tag === "InternalDefectError" && error.legacyStatus === undefined
      ? error.cause
      : toApiError(error)),
  ));
}

// MONEY: configured first-party reserve tenants skip the balance check but not a hard monthly cap (#1442).
const assertPlatformBalance = Effect.fn("Media.assertPlatformBalance")(function*(env: Env, tenantId: string) {
  const profile = yield* mediaIo(() => getTenantStub(env, tenantId).getProfile());
  const firstParty = Boolean(platformCreditReserve(env, tenantId));
  yield* mediaIo(() => withFundingReport(env, { tenantId, billing: "platform", surface: "media" }, () => assertPlatformFunds(profile, undefined, firstParty)));
});

const isNonBlankString = Schema.is(Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0)));

// The handlers interpret upstream status and consume the response in their native format.
const fetchMediaResponse = Effect.fn("Media.fetchResponse")((url: string, init: RequestInit) => Effect.tryPromise({
  try: (signal) => fetch(url, { ...init, signal: withDeadline(EGRESS_DEADLINES.mediaMs, signal) }),
  catch: mediaIoError,
}));

function mediaFetchFailure(code: string, fallback: string) {
  return ({ cause }: InternalDefectError) => mediaError(502, code, cause instanceof Error ? cause.message : fallback);
}

const downloadGeneratedImage = Effect.fn("Media.downloadGeneratedImage")(function*(url: string) {
  const egress = yield* EgressHttpClient;
  let fetchError: unknown;
  let rejectedStatus: number | undefined;
  const fetchImage: typeof globalThis.fetch = async (_input, init) => {
    try {
      const response = await fetch(url, { signal: init?.signal });
      if (response.ok) return response;
      rejectedStatus = response.status;
      return new Response(null, { status: 204 });
    } catch (cause) {
      fetchError = cause;
      throw cause;
    }
  };
  const { bytes } = yield* egress.fetchWithPolicy(HttpClientRequest.get(url), {
    attemptTimeoutMs: EGRESS_DEADLINES.imageDownloadMs,
    totalTimeoutMs: EGRESS_DEADLINES.imageDownloadMs,
    maxResponseBytes: EGRESS_DEADLINES.imageDownloadBytes,
  }).pipe(
    Effect.provideService(FetchHttpClient.Fetch, fetchImage),
    Effect.withTracerEnabled(false),
    Effect.mapError((error) => mediaError(502, "image_generation_failed", error._tag === "PayloadTooLargeError"
      ? `Generated image exceeds ${EGRESS_DEADLINES.imageDownloadBytes} bytes`
      : fetchError instanceof Error ? fetchError.message : "Failed to download generated image")),
  );
  if (rejectedStatus !== undefined) {
    return yield* mediaError(502, "image_generation_failed", `Failed to download generated image (${rejectedStatus})`);
  }
  return bytes;
});

// Minimal valid 1x1 transparent PNG: the canned output of a mock image model (refused in production)
const MINIMAL_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44,
  0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d,
  0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42,
  0x60, 0x82,
]);

/** The image model when a request names none (docs/guides/images.md). */
export const DEFAULT_IMAGE_MODEL = "gpt-image-2.5-flare";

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
  let binary: string;
  try {
    binary = atob(unpadded + pad);
  } catch {
    throw new ApiError(400, "invalid_request", `Invalid ${fieldName} encoding`);
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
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

async function extractUpstreamErrorMessage(res: Response, fallback: string): Promise<string> {
  const raw = await res.text().catch(() => "");
  if (!raw.trim()) return fallback;
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown } | string; message?: unknown };
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error.trim().slice(0, 500);
    }
    if (
      parsed.error &&
      typeof parsed.error === "object" &&
      typeof parsed.error.message === "string" &&
      parsed.error.message.trim()
    ) {
      return parsed.error.message.trim().slice(0, 500);
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return parsed.message.trim().slice(0, 500);
    }
  } catch {
    // Plain text error response
  }
  return raw.trim().slice(0, 500);
}

function parseReferenceImages(raw: unknown): Array<{ bytes: Uint8Array; mediaType: string; filename: string }> {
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
    const { data: rawData, mediaType: rawMediaType } = item as { data?: unknown; mediaType?: unknown };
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

export const handleTranscriptionRequestEffect = Effect.fn("Media.transcribe")(function*(
  env: Env,
  tenantId: string,
  req: Request,
) {
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  let audioBytes: Uint8Array = new Uint8Array(0);
  let explicitFilename: string | undefined;
  let explicitContentType: string | undefined;
  let model = "whisper-1";
  let hintText = "";
  let language = "";

  if (ct.includes("multipart/form-data")) {
    const form = yield* mediaIo(() => req.formData());
    const fileEntry = form.get("file");
    if (fileEntry && typeof fileEntry === "object" && "arrayBuffer" in fileEntry) {
      audioBytes = new Uint8Array(yield* mediaIo(() => fileEntry.arrayBuffer()));
      if ("name" in fileEntry && typeof fileEntry.name === "string" && fileEntry.name.trim()) {
        explicitFilename = fileEntry.name.trim();
      }
      if ("type" in fileEntry && typeof fileEntry.type === "string" && fileEntry.type.trim()) {
        explicitContentType = fileEntry.type.trim();
      }
    }
    const m = form.get("model");
    if (typeof m === "string" && m.trim()) model = m.trim();
    const prompt = form.get("prompt");
    if (typeof prompt === "string") hintText = prompt;
    const lang = form.get("language");
    if (typeof lang === "string" && lang.trim()) language = lang.trim();
  } else {
    const json = (yield* mediaIo(() => req.json().catch(() => ({})))) as {
      audioBase64?: unknown;
      filename?: unknown;
      contentType?: unknown;
      mimeType?: unknown;
      model?: unknown;
      prompt?: unknown;
      language?: unknown;
      text?: unknown;
    };
    if (typeof json.audioBase64 === "string" && json.audioBase64.trim()) {
      audioBytes = decodeBase64(json.audioBase64, "audioBase64");
    }
    if (typeof json.filename === "string" && json.filename.trim()) {
      explicitFilename = json.filename.trim();
    }
    if (typeof json.contentType === "string" && json.contentType.trim()) {
      explicitContentType = json.contentType.trim();
    } else if (typeof json.mimeType === "string" && json.mimeType.trim()) {
      explicitContentType = json.mimeType.trim();
    }
    if (typeof json.model === "string" && json.model.trim()) model = json.model.trim();
    if (typeof json.language === "string" && json.language.trim()) language = json.language.trim();
    if (typeof json.text === "string") hintText = json.text;
    else if (typeof json.prompt === "string") hintText = json.prompt;
  }

  const { filename, contentType } = resolveAudioFileMeta(explicitFilename, explicitContentType);
  const mediaId = randomId("aud", 8);

  const tenantStub = getTenantStub(env, tenantId);
  const cred = yield* mediaIo(() => tenantStub.getProviderSecret("openai"));
  const apiKey = cred ? cred.apiKey : env.OPENAI_API_KEY; // a tenant record never borrows the platform key
  const platformKey = !cred;
  const mock = isMockModel(model);
  yield* assertMockModelAllowedEffect(env, model, () => getTenantStub(env, tenantId).mockModelsAllowed());
  // No key is an error, never a made-up transcript.
  if (!mock && !apiKey) return yield* mediaError(503, "missing_provider_key", "No OpenAI API key is configured for transcription");
  const useUpstream = !mock;
  const ratePerMinute = TRANSCRIPTION_USD_PER_MINUTE[model];
  if (useUpstream && platformKey && ratePerMinute === undefined) {
    return yield* mediaError(400, "model_price_unknown", `Transcription model '${model}' has no known price on platform credits; use ${Object.keys(TRANSCRIPTION_USD_PER_MINUTE).join(", ")}, or your own OpenAI key`);
  }

  if (useUpstream && audioBytes.byteLength === 0) {
    return yield* mediaError(400, "invalid_request", "Audio file is required");
  }
  if (useUpstream && platformKey) {
    yield* assertPlatformBalance(env, tenantId);
  }

  const bucket = yield* requireProductionBindingEffect(env, "MEDIA_BUCKET", env.MEDIA_BUCKET);
  if (bucket) {
    yield* mediaIo(() => abuseMeteredBucket(env, tenantId, bucket).put(`${tenantId}/transcriptions/${mediaId}/${filename}`, audioBytes, {
      httpMetadata: { contentType },
      customMetadata: { tenantId, model, createdAt: String(Date.now()) },
    }));
  }

  if (useUpstream && apiKey) {
    const base = openAiBase(env, cred);
    const fd = new FormData();
    fd.append("file", new Blob([audioBytes as BufferSource], { type: contentType }), filename);
    fd.append("model", model);
    fd.append("response_format", "verbose_json");
    if (hintText) fd.append("prompt", hintText);
    if (language) fd.append("language", language);

    const upstream = yield* fetchMediaResponse(`${base}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: fd,
    }).pipe(Effect.mapError(mediaFetchFailure("transcription_failed", "Upstream transcription request failed")));

    if (!upstream.ok) {
      const errMsg = yield* mediaIo(() => extractUpstreamErrorMessage(
        upstream,
        `Upstream transcription failed (${upstream.status})`,
      ));
      return yield* mediaError(upstream.status, "transcription_failed", errMsg);
    }

    const data = (yield* mediaIo(() => upstream.json())) as {
      text?: string;
      language?: string | null;
      duration?: number;
    };
    const rawDuration = Number(data.duration);
    const durationSeconds = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null;
    if (platformKey && durationSeconds === null) {
      // The price is per minute of audio: without the provider's duration there is nothing true to bill.
      console.error(JSON.stringify({ event: "transcription_duration_unknown", tenantId, model, refId: `tr:${mediaId}` }));
      return yield* mediaError(502, "transcription_duration_unknown", "The provider reported no audio duration, so the transcription cannot be billed");
    }
    const costUsd = durationSeconds !== null && ratePerMinute !== undefined
      ? Number(((durationSeconds / 60) * ratePerMinute).toFixed(8))
      : 0;

    // MONEY: the response is the terminal state; it is not sent until TenantDO acknowledged the charge.
    // Tenants on their own OpenAI key pay the provider directly: the platform charge is $0 (catalog cost
    // stays in the response for the caller's information), and usage is recorded as own-key.
    yield* mediaIo(() => settleUsageNow(env, tenantId, {
      responseCount: 0,
      refId: `tr:${mediaId}`,
      model,
      inputTokens: 0,
      outputTokens: 0,
      vmMs: 0,
      costUsd: platformKey ? costUsd : 0,
      note: "POST /v2/transcriptions",
      ...(platformKey ? {} : { byok: true }),
    }, "POST /v2/transcriptions"));

    return jsonResponse({
      id: mediaId,
      text: data.text ?? "",
      language: data.language ?? (language || null),
      durationSeconds,
      model,
      costUsd,
    });
  }

  // A mock model only (refused in production): canned text, never billed.
  return jsonResponse({
    id: mediaId,
    text: hintText || `Transcribed ${filename} (${audioBytes.byteLength} bytes)`,
    language: language || null,
    durationSeconds: 0,
    model,
    costUsd: 0,
  });
});

export async function handleTranscriptionRequest(env: Env, tenantId: string, req: Request): Promise<Response> {
  return runMediaOperation(handleTranscriptionRequestEffect(env, tenantId, req));
}

/** OpenAI base for media calls: the tenant's own endpoint, else the platform's (`MEDIA_OPENAI_BASE_URL`, tests). */
function openAiBase(env: Env, cred: { apiKey?: string | null; baseUrl?: string | null } | null | undefined): string {
  // The tenant's endpoint; on the platform key OpenAI itself (a loopback override only in tests).
  const base = cred ? cred.baseUrl || "https://api.openai.com/v1" : testOverrideUrl(env, env.MEDIA_OPENAI_BASE_URL) || "https://api.openai.com/v1";
  return base.replace(/\/+$/, "");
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
  const rate = SPEECH_USD_PER_MILLION_CHARS[model];
  if (rate === undefined) return null;
  return Number(((Math.max(0, characters) * rate) / 1_000_000).toFixed(8));
}

/** Platform-key transcription price in USD per minute of audio (OpenAI list prices). */
export const TRANSCRIPTION_USD_PER_MINUTE: Record<string, number> = {
  "whisper-1": 0.006,
}

export const handleSpeechRequestEffect = Effect.fn("Media.speech")(function*(
  env: Env,
  tenantId: string,
  req: Request,
) {
  const body = (yield* mediaIo(() => req.json())) as {
    input?: string;
    text?: string;
    voice?: string;
    model?: string;
    format?: "mp3" | "wav" | "pcm";
  };
  const speechInput = typeof body.input === "string" ? body.input : typeof body.text === "string" ? body.text : "";
  if (!isNonBlankString(speechInput)) {
    return yield* mediaError(400, "invalid_request", "`input` or `text` is required");
  }

  const model = body.model || "gpt-4o-mini-tts";
  const voice = body.voice || "alloy";
  const mediaId = randomId("tts", 8);

  const cred = yield* mediaIo(() => getTenantStub(env, tenantId).getProviderSecret("openai"));
  const apiKey = cred ? cred.apiKey : env.OPENAI_API_KEY; // a tenant record never borrows the platform key
  const platformKey = !cred;
  const mock = isMockModel(model);
  yield* assertMockModelAllowedEffect(env, model, () => getTenantStub(env, tenantId).mockModelsAllowed());
  // No key is an error, never a silent clip.
  if (!mock && !apiKey) return yield* mediaError(503, "missing_provider_key", "No OpenAI API key is configured for speech");
  const useUpstream = !mock;
  if (useUpstream && platformKey && speechCostUsd(model, 0) === null) {
    return yield* mediaError(400, "model_price_unknown", `Speech model '${model}' has no known price on platform credits; use ${Object.keys(SPEECH_USD_PER_MILLION_CHARS).join(", ")}, or your own OpenAI key`);
  }

  if (useUpstream && platformKey) {
    yield* assertPlatformBalance(env, tenantId);
  }

  let audioBytes: Uint8Array;
  let contentType: string;
  let costUsd = 0;

  if (useUpstream && apiKey) {
    const upstream = yield* fetchMediaResponse(`${openAiBase(env, cred)}/audio/speech`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        voice,
        input: speechInput,
        response_format: body.format ?? "mp3",
      }),
    }).pipe(Effect.mapError(mediaFetchFailure("speech_failed", "Upstream speech request failed")));
    if (!upstream.ok) {
      const errMsg = yield* mediaIo(() => extractUpstreamErrorMessage(upstream, `Upstream speech failed (${upstream.status})`));
      return yield* mediaError(upstream.status >= 500 ? 502 : upstream.status, "speech_failed", errMsg);
    }
    audioBytes = new Uint8Array(yield* mediaIo(() => upstream.arrayBuffer()));
    contentType = upstream.headers.get("content-type") || "audio/mpeg";
    // Tenants on their own OpenAI key pay the provider directly (usage is still metered, like voice calls).
    costUsd = platformKey ? speechCostUsd(model, speechInput.length)! : 0;
    // MONEY: the response is the terminal state; it is not sent until TenantDO acknowledged the charge.
    yield* mediaIo(() => settleUsageNow(env, tenantId, {
      responseCount: 0,
      refId: `tts:${mediaId}`,
      model,
      inputTokens: speechInput.length,
      outputTokens: 0,
      vmMs: 0,
      costUsd,
      note: "POST /v2/speech",
      ...(platformKey ? {} : { byok: true }),
    }, "POST /v2/speech"));
  } else {
    // A mock model only (refused in production): a silent clip, never billed.
    audioBytes = synthesizeSilentWav(250);
    contentType = "audio/wav";
  }

  const bucket = yield* requireProductionBindingEffect(env, "MEDIA_BUCKET", env.MEDIA_BUCKET);
  if (bucket) {
    yield* mediaIo(() => abuseMeteredBucket(env, tenantId, bucket).put(`speech/${mediaId}`, audioBytes, {
      httpMetadata: { contentType },
      customMetadata: { tenantId, voice, model },
    }));
  }

  return new Response(audioBytes as BufferSource, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "X-Media-Id": mediaId,
      "X-Cost-Usd": String(costUsd),
    },
  });
});

export async function handleSpeechRequest(env: Env, tenantId: string, req: Request): Promise<Response> {
  return runMediaOperation(handleSpeechRequestEffect(env, tenantId, req));
}

export const handleImageGenerateRequestEffect = Effect.fn("Media.generateImage")(function*(
  env: Env,
  tenantId: string,
  req: Request,
) {
  const body = (yield* mediaIo(() => req.json().catch(() => null))) as {
    prompt?: unknown;
    model?: unknown;
    size?: unknown;
    quality?: unknown;
    background?: unknown;
    images?: unknown;
  } | null;
  if (!body || typeof body !== "object" || !isNonBlankString(body.prompt)) {
    return yield* mediaError(400, "invalid_request", "`prompt` is required");
  }

  const prompt = body.prompt;
  const requestedModel = typeof body.model === "string" && body.model.trim() ? body.model.trim() : "";
  const size = typeof body.size === "string" && body.size.trim() ? body.size.trim() : "1024x1024";
  const quality = typeof body.quality === "string" && body.quality.trim() ? body.quality.trim() : undefined;
  const background = typeof body.background === "string" && body.background.trim() ? body.background.trim() : undefined;
  const referenceImages = parseReferenceImages(body.images);

  const imageId = randomId("img", 8);
  const tenantStub = getTenantStub(env, tenantId);
  const cred = yield* mediaIo(() => tenantStub.getProviderSecret("openai"));
  const apiKey = cred ? cred.apiKey : env.OPENAI_API_KEY; // a tenant record never borrows the platform key
  const platformKey = !cred;
  // The requested model exactly; with none, the documented default. Never rewritten to another model.
  const model = requestedModel || DEFAULT_IMAGE_MODEL;
  const mock = isMockModel(model);
  yield* assertMockModelAllowedEffect(env, model, () => getTenantStub(env, tenantId).mockModelsAllowed());
  // No key is an error, never a placeholder image.
  if (!mock && !apiKey) return yield* mediaError(503, "missing_provider_key", "No OpenAI API key is configured for images");
  const useUpstream = !mock;
  const imagePrice = IMAGE_TOKEN_PRICES[model];
  if (useUpstream && platformKey && !imagePrice) {
    return yield* mediaError(400, "image_model_unsupported", `Image model '${model}' is not offered on platform credits; use ${Object.keys(IMAGE_TOKEN_PRICES).join(", ")}, or your own OpenAI key`);
  }

  if (useUpstream && platformKey) {
    yield* assertPlatformBalance(env, tenantId);
  }

  let imageBytes: Uint8Array = MINIMAL_PNG_BYTES;
  let usageTokens = { inputTokens: 0, outputTokens: 0 };
  let costUsd = 0;

  if (useUpstream && apiKey) {
    const base = openAiBase(env, cred);
    const modelLower = model.toLowerCase();
    const isGptImageModel = modelLower.startsWith("gpt-image-") || modelLower.includes("/gpt-image-");

    const upstream = yield* Effect.try({ try: (): [string, RequestInit] => {
      if (referenceImages.length > 0) {
        const fd = new FormData();
        const fieldName = referenceImages.length === 1 ? "image" : "image[]";
        for (const img of referenceImages) {
          fd.append(fieldName, new Blob([img.bytes as BufferSource], { type: img.mediaType }), img.filename);
        }
        fd.append("model", model);
        fd.append("prompt", prompt);
        fd.append("size", size);
        if (quality) fd.append("quality", quality);
        if (background) fd.append("background", background);
        if (!isGptImageModel) fd.append("response_format", "b64_json");

        return [`${base}/images/edits`, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}` },
          body: fd,
        }];
      } else {
        const payload: Record<string, unknown> = {
          model,
          prompt,
          size,
        };
        if (!isGptImageModel) {
          payload.response_format = "b64_json";
        }
        if (quality) payload.quality = quality;
        if (background) payload.background = background;

        return [`${base}/images/generations`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        }];
      }
    }, catch: mediaIoError }).pipe(
      Effect.flatMap(([url, init]) => fetchMediaResponse(url, init)),
      Effect.mapError(mediaFetchFailure("image_generation_failed", "Upstream image request failed")),
    );

    if (!upstream.ok) {
      const errMsg = yield* mediaIo(() => extractUpstreamErrorMessage(
        upstream,
        `Upstream image generation failed (${upstream.status})`,
      ));
      return yield* mediaError(upstream.status >= 500 ? 502 : upstream.status, "image_generation_failed", errMsg);
    }

    const json = (yield* mediaIo(() => upstream.json()).pipe(
      Effect.mapError(mediaFetchFailure("image_generation_failed", "Failed to read upstream image response")),
    )) as { data?: Array<{ b64_json?: string; url?: string }>; usage?: ImageUsage };
    // Billed per token from the provider's usage; a platform image without usage is not billed at a guess.
    const billed = imagePrice ? imageCostUsd(imagePrice, json.usage) : null;
    if (platformKey && billed === null) {
      console.error(JSON.stringify({ event: "image_cost_unreported", tenantId, model, refId: `img:${imageId}` }));
      return yield* mediaError(502, "image_cost_unreported", "The provider reported no token usage for the image, so it cannot be billed");
    }
    costUsd = billed?.costUsd ?? 0;
    usageTokens = billed ? { inputTokens: billed.inputTokens, outputTokens: billed.outputTokens } : usageTokens;
    if (costUsd > 0) {
      // MONEY: the response is the terminal state; it is not sent until TenantDO acknowledged the charge.
      // The provider bills the generation once it answered with usage, so the charge settles here, before the image is
      // downloaded, validated or written to R2: a later failure still bills what was used (#1442). A client retry is
      // a new generation and a new charge.
      // Tenants on their own OpenAI key pay the provider directly: the platform charge is $0 (catalog cost
      // stays in the response for the caller's information), and usage is recorded as own-key.
      yield* mediaIo(() => settleUsageNow(env, tenantId, {
        responseCount: 0,
        refId: `img:${imageId}`,
        model,
        inputTokens: usageTokens.inputTokens,
        outputTokens: usageTokens.outputTokens,
        vmMs: 0,
        costUsd: platformKey ? costUsd : 0,
        note: referenceImages.length > 0 ? "POST /v2/images (edit)" : "POST /v2/images",
        ...(platformKey ? {} : { byok: true }),
      }, "POST /v2/images"));
    }
    const first = json.data?.[0];
    if (typeof first?.b64_json === "string" && first.b64_json.trim()) {
      imageBytes = decodeBase64(first.b64_json, "upstream image b64_json");
    } else if (isNonBlankString(first?.url)) {
      imageBytes = yield* downloadGeneratedImage(first.url);
    } else {
      return yield* mediaError(502, "image_generation_failed", "Upstream image response contained neither b64_json nor url");
    }
  }

  // Provider output can come from a tenant-configured endpoint. Inspect bytes before writing to public media storage.
  const image = Buffer.from(imageBytes.buffer, imageBytes.byteOffset, imageBytes.byteLength);
  const header = imageHeader(image);
  if (!header?.width || !header.height || !imageIntact(image, header.mimeType)) {
    return yield* mediaError(502, "image_generation_failed", "Upstream did not return a valid PNG, JPEG, WebP, or GIF");
  }
  const contentType = header.mimeType;

  const bucket = yield* requireProductionBindingEffect(env, "MEDIA_BUCKET", env.MEDIA_BUCKET);
  if (bucket) {
    yield* mediaIo(() => abuseMeteredBucket(env, tenantId, bucket).put(`images/${imageId}`, imageBytes, {
      httpMetadata: { contentType },
      customMetadata: {
        tenantId,
        prompt: prompt.slice(0, 256),
        model,
        createdAt: String(Date.now()),
      },
    }));
  }

  return jsonResponse({
    id: imageId,
    url: `/v2/images/${imageId}`,
    contentType,
    sizeBytes: imageBytes.byteLength,
    costUsd,
  });
});

export async function handleImageGenerateRequest(env: Env, tenantId: string, req: Request): Promise<Response> {
  return runMediaOperation(handleImageGenerateRequestEffect(env, tenantId, req).pipe(Effect.provide(EgressHttpClient.layer)));
}

export const handleImageGetRequestEffect = Effect.fn("Media.getImage")(function*(
  env: Env,
  imageId: string,
  tenantId?: string,
  signed?: { exp?: string | null; sig?: string | null; requireSignedUrl?: boolean },
) {
  const bucket = env.MEDIA_BUCKET;
  if (!bucket) {
    return yield* mediaError(501, "media_bucket_unconfigured", "MEDIA_BUCKET R2 binding is not configured");
  }
  const obj = yield* mediaIo(() => bucket.get(`images/${imageId}`));
  if (!obj) {
    return yield* mediaError(404, "image_not_found", `Image '${imageId}' not found`);
  }
  const ownerTenant = obj.customMetadata?.tenantId;
  const headers = new Headers({
    "Content-Security-Policy": "sandbox",
    "X-Content-Type-Options": "nosniff",
  });
  if (obj.customMetadata?.source === "upload") {
    let maxAge = MEDIA_SIGNED_URL_TTL_SECONDS;
    const hasSignedParams = Boolean(signed?.exp && signed?.sig);
    if (tenantId && ownerTenant === tenantId && !signed?.requireSignedUrl) {
      // Authorized owner tenant with media-read scope
    } else if (hasSignedParams && ownerTenant) {
      const verified = yield* verifyMediaUrlSignatureEffect(env, imageId, ownerTenant, signed?.exp, signed?.sig);
      if (!verified.valid) {
        if (tenantId && ownerTenant !== tenantId) {
          return yield* mediaError(404, "media_not_found", `Media '${imageId}' not found`);
        }
        if (signed?.requireSignedUrl) {
          return yield* mediaError(403, "forbidden", "Missing required scope: media:read");
        }
        return yield* mediaError(401, "unauthorized", "Authentication or valid signed URL required for uploaded media");
      }
      maxAge = Math.min(MEDIA_SIGNED_URL_TTL_SECONDS, verified.remainingSeconds);
    } else {
      if (tenantId && (!ownerTenant || ownerTenant !== tenantId)) {
        return yield* mediaError(404, "media_not_found", `Media '${imageId}' not found`);
      }
      if (signed?.requireSignedUrl) {
        return yield* mediaError(403, "forbidden", "Missing required scope: media:read");
      }
      return yield* mediaError(401, "unauthorized", "Authentication or valid signed URL required for uploaded media");
    }
    headers.set("Cache-Control", `private, max-age=${maxAge}`);
    headers.set("Vary", "Authorization");
  } else {
    if (tenantId && ownerTenant && ownerTenant !== tenantId) {
      return yield* mediaError(403, "forbidden", "Image belongs to a different tenant");
    }
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
  }

  const contentType = obj.httpMetadata?.contentType;
  if (!contentType || !RASTER_IMAGE_MIME_TYPES.has(contentType)) {
    yield* mediaIo(() => obj.body.cancel());
    return yield* mediaError(404, "image_not_found", `Image '${imageId}' not found`);
  }
  headers.set("Content-Type", contentType);
  return new Response(obj.body, { headers });
});

export async function handleImageGetRequest(
  env: Env,
  imageId: string,
  tenantId?: string,
  signed?: { exp?: string | null; sig?: string | null; requireSignedUrl?: boolean },
): Promise<Response> {
  return runMediaOperation(handleImageGetRequestEffect(env, imageId, tenantId, signed));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

const MAX_MODERATION_IMAGE_BYTES = 5 * 1024 * 1024;

export const handleImageModerationRequestEffect = Effect.fn("Media.moderateImage")(function*(
  env: Env,
  tenantId: string,
  req: Request,
) {
  const rawCt = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (rawCt !== "image/jpeg" && rawCt !== "image/png") {
    return yield* mediaError(400, "invalid_request", "Content-Type must be image/jpeg or image/png");
  }
  const buf = yield* mediaIo(() => req.arrayBuffer());
  if (buf.byteLength === 0) {
    return yield* mediaError(400, "invalid_request", "Image body is empty");
  }
  if (buf.byteLength > MAX_MODERATION_IMAGE_BYTES) {
    return yield* mediaError(413, "payload_too_large", "Image exceeds 5 MiB moderation limit");
  }

  const cred = yield* mediaIo(() => getTenantStub(env, tenantId).getProviderSecret("openai"));
  const apiKey = cred ? cred.apiKey : env.OPENAI_API_KEY; // a tenant record never borrows the platform key
  if (!apiKey) {
    return yield* mediaError(503, "missing_provider_key", "OpenAI API key is not configured for image moderation");
  }

  const base = openAiBase(env, cred);
  const dataUrl = `data:${rawCt};base64,${bytesToBase64(new Uint8Array(buf))}`;
  const upstream = yield* fetchMediaResponse(`${base}/moderations`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "omni-moderation-latest",
      input: [{ type: "image_url", image_url: { url: dataUrl } }],
    }),
  });
  if (!upstream.ok) {
    const detail = yield* mediaIo(() => upstream.text().catch(() => ""));
    return yield* mediaError(
      upstream.status >= 500 ? 502 : upstream.status,
      "moderation_upstream_error",
      detail.slice(0, 300) || `Upstream moderation failed (${upstream.status})`,
    );
  }
  const data = (yield* mediaIo(() => upstream.json())) as {
    id?: string;
    model?: string;
    results?: Array<{
      flagged?: boolean;
      categories?: Record<string, boolean>;
      category_scores?: Record<string, number>;
      category_applied_input_types?: Record<string, string[]>;
    }>;
  };
  const first = data.results?.[0];
  if (!data.id || !data.model || !first || typeof first.flagged !== "boolean") {
    return yield* mediaError(502, "moderation_upstream_error", "Malformed moderation response");
  }
  return jsonResponse({
    id: data.id,
    model: data.model,
    flagged: first.flagged,
    categories: first.categories ?? {},
    category_scores: first.category_scores ?? {},
    category_applied_input_types: first.category_applied_input_types ?? {},
  });
});

export async function handleImageModerationRequest(env: Env, tenantId: string, req: Request): Promise<Response> {
  return runMediaOperation(handleImageModerationRequestEffect(env, tenantId, req));
}

const VoiceProvider = Schema.Literals(["elevenlabs", "grok", "openai", "gemini"]);
type VoiceProvider = typeof VoiceProvider.Type;
const isVoiceProvider = Schema.is(VoiceProvider);

interface LibraryVoice {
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

export const handleVoiceSearchRequestEffect = Effect.fn("Media.searchVoices")(function*(
  env: Env,
  tenantId: string,
  req: Request,
) {
  const url = new URL(req.url);
  const rawProvider = (url.searchParams.get("provider") ?? "elevenlabs").trim().toLowerCase();
  if (!isVoiceProvider(rawProvider)) {
    return yield* mediaError(400, "invalid_request", "Unsupported voice provider");
  }
  const q = (url.searchParams.get("q") ?? "").trim();
  const category = (url.searchParams.get("category") ?? "").trim();
  const limitRaw = Number(url.searchParams.get("limit") ?? 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(50, Math.max(1, Math.floor(limitRaw))) : 10;

  if (rawProvider !== "elevenlabs") {
    const qLower = q.toLowerCase();
    const voices: LibraryVoice[] = BUILTIN_VOICES[rawProvider]
      .filter((v) => !qLower || v.name.toLowerCase().includes(qLower) || v.id.toLowerCase().includes(qLower) || v.description.toLowerCase().includes(qLower))
      .slice(0, limit)
      .map((v) => ({
        provider: rawProvider,
        id: v.id,
        name: v.name,
        description: v.description,
        labels: v.labels,
        previewUrl: null,
        category: null,
        publicOwnerId: null,
      }));
    return jsonResponse({ voices });
  }

  const cred = yield* mediaIo(() => getTenantStub(env, tenantId).getProviderSecret("elevenlabs"));
  const apiKey = cred ? cred.apiKey : env.ELEVENLABS_API_KEY; // a tenant record never borrows the platform key
  if (!apiKey) {
    return yield* mediaError(503, "missing_provider_key", "ElevenLabs API key is not configured for voice search");
  }
  const base = (cred ? cred.baseUrl || "https://api.elevenlabs.io" : testOverrideUrl(env, env.VOICE_ELEVENLABS_BASE_URL) || "https://api.elevenlabs.io").replace(/\/+$/, "");
  const query = new URLSearchParams({ page_size: String(limit) });
  if (q) query.set("search", q);
  if (category) query.set("category", category);

  const upstream = yield* fetchMediaResponse(`${base}/v1/shared-voices?${query.toString()}`, {
    headers: { "xi-api-key": apiKey, Accept: "application/json" },
  });
  if (!upstream.ok) {
    const detail = yield* mediaIo(() => upstream.text().catch(() => ""));
    return yield* mediaError(
      upstream.status >= 500 ? 502 : upstream.status,
      "voice_search_upstream_error",
      detail.slice(0, 300) || `ElevenLabs voice search failed (${upstream.status})`,
    );
  }
  const data = (yield* mediaIo(() => upstream.json())) as {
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
  const voices: LibraryVoice[] = (data.voices ?? [])
    .filter((v): v is typeof v & { voice_id: string; name: string } => typeof v.voice_id === "string" && typeof v.name === "string")
    .slice(0, limit)
    .map((v) => {
      const labels: Record<string, string> = {};
      for (const [k, val] of [
        ["accent", v.accent],
        ["gender", v.gender],
        ["age", v.age],
        ["descriptive", v.descriptive],
        ["use_case", v.use_case],
        ["language", v.language],
      ] as const) {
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
  return jsonResponse({ voices });
});

export async function handleVoiceSearchRequest(env: Env, tenantId: string, req: Request): Promise<Response> {
  return runMediaOperation(handleVoiceSearchRequestEffect(env, tenantId, req));
}
