/**
 * Thin HTTP Request/Response adapters for media endpoints, delegating all
 * validation, upstream calls, R2 storage, and billing settlement to `media-core.ts`.
 */
import {
  DEFAULT_IMAGE_MODEL,
  generateImage,
  getMediaObjectResponse,
  IMAGE_TOKEN_PRICES,
  imageCostUsd,
  moderateImage,
  searchVoices,
  speechCostUsd,
  synthesizeSpeech,
  transcribeAudio,
  TRANSCRIPTION_USD_PER_MINUTE,
} from "./media-core.ts";
import { ApiError, jsonResponse, type Env } from "./types.ts";

export {
  DEFAULT_IMAGE_MODEL,
  IMAGE_TOKEN_PRICES,
  imageCostUsd,
  speechCostUsd,
  TRANSCRIPTION_USD_PER_MINUTE,
};

export async function handleTranscriptionRequest(
  env: Env,
  tenantId: string,
  req: Request,
): Promise<Response> {
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

  if (ct.includes("multipart/form-data")) {
    const form = await req.formData();
    let audioBytes: Uint8Array = new Uint8Array(0);
    let explicitFilename: string | undefined;
    let explicitContentType: string | undefined;
    const fileEntry = form.get("file");
    if (fileEntry && typeof fileEntry === "object" && "arrayBuffer" in fileEntry) {
      audioBytes = new Uint8Array(await fileEntry.arrayBuffer());
      if ("name" in fileEntry) explicitFilename = str(fileEntry.name);
      if ("type" in fileEntry) explicitContentType = str(fileEntry.type);
    }
    const prompt = form.get("prompt");
    return jsonResponse(await transcribeAudio(env, tenantId, {
      audioBytes,
      filename: explicitFilename,
      contentType: explicitContentType,
      model: str(form.get("model")),
      language: str(form.get("language")),
      prompt: typeof prompt === "string" ? prompt : "",
    }));
  }

  const json = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const hintText = typeof json.text === "string" ? json.text : typeof json.prompt === "string" ? json.prompt : "";
  return jsonResponse(await transcribeAudio(env, tenantId, {
    audioBase64: str(json.audioBase64),
    filename: str(json.filename),
    contentType: str(json.contentType) ?? str(json.mimeType),
    model: str(json.model),
    language: str(json.language),
    prompt: hintText,
  }));
}

export async function handleSpeechRequest(
  env: Env,
  tenantId: string,
  req: Request,
): Promise<Response> {
  const body = (await req.json()) as {
    input?: string;
    text?: string;
    voice?: string;
    model?: string;
    format?: "mp3" | "wav" | "pcm";
  };
  const out = await synthesizeSpeech(env, tenantId, body);
  return new Response(out.audioBytes as BufferSource, {
    status: 200,
    headers: {
      "Content-Type": out.contentType,
      "X-Media-Id": out.id,
      "X-Cost-Usd": String(out.costUsd),
    },
  });
}

export async function handleImageGenerateRequest(
  env: Env,
  tenantId: string,
  req: Request,
): Promise<Response> {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") {
    throw new ApiError(400, "invalid_request", "`prompt` is required");
  }
  return jsonResponse(await generateImage(env, tenantId, body));
}

export async function handleImageGetRequest(
  env: Env,
  imageId: string,
  tenantId?: string,
  signed?: { exp?: string | null; sig?: string | null; requireSignedUrl?: boolean; allowSpeech?: boolean },
): Promise<Response> {
  return getMediaObjectResponse(env, imageId, tenantId, signed);
}

export async function handleImageModerationRequest(
  env: Env,
  tenantId: string,
  req: Request,
): Promise<Response> {
  const rawCt = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (rawCt !== "image/jpeg" && rawCt !== "image/png") {
    throw new ApiError(400, "invalid_request", "Content-Type must be image/jpeg or image/png");
  }
  const buf = await req.arrayBuffer();
  return jsonResponse(await moderateImage(env, tenantId, {
    bytes: new Uint8Array(buf),
    contentType: rawCt,
  }));
}

export async function handleVoiceSearchRequest(
  env: Env,
  tenantId: string,
  req: Request,
): Promise<Response> {
  const url = new URL(req.url);
  const limitParam = url.searchParams.get("limit");
  const out = await searchVoices(env, tenantId, {
    provider: url.searchParams.get("provider") ?? undefined,
    q: url.searchParams.get("q") ?? undefined,
    category: url.searchParams.get("category") ?? undefined,
    limit: limitParam !== null ? Number(limitParam) : undefined,
  });
  return jsonResponse({ voices: out.voices });
}
