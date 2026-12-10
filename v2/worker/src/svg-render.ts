import { abuseMeteredBucket } from "./abuse-storage.ts";
import { Buffer } from "node:buffer";
import { SVG_RENDER_LIMITS as LIMITS } from "../../svg-renderer/limits.ts";
import { computeRawHmacHex, sealingSecret, verifyWithVaultKeys, type VaultEnv, randomId, vaultKeys } from "./crypto.ts";
import { imageHeader, imageIntact, RASTER_IMAGE_MIME_TYPES } from "./lib/image-header.ts";
import { ApiError, jsonResponse, type Env } from "./types.ts";

const MEDIA_ID_RE = /^img_[A-Za-z0-9_-]{1,64}$/;
const SPEECH_ID_RE = /^tts_[A-Za-z0-9_-]{1,64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
export const MEDIA_SIGNED_URL_TTL_SECONDS = 3600;

export interface UploadedMediaResult {
  id: string;
  url: string;
  expiresAt: string;
  contentType: "image/png" | "image/jpeg";
  width: number;
  height: number;
  sizeBytes: number;
}

export async function signMediaUrlParams(
  env: VaultEnv,
  mediaId: string,
  tenantId: string,
  ttlSeconds = MEDIA_SIGNED_URL_TTL_SECONDS,
): Promise<{ exp: number; sig: string; expiresAt: string }> {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = await computeRawHmacHex(`camelrun-media-v2:${mediaId}:${tenantId}:${exp}`, sealingSecret(vaultKeys(env)));
  return { exp, sig, expiresAt: new Date(exp * 1000).toISOString() };
}

export async function verifyMediaUrlSignature(
  env: VaultEnv,
  mediaId: string,
  tenantId: string,
  expParam: string | null | undefined,
  sigParam: string | null | undefined,
): Promise<{ valid: boolean; remainingSeconds: number }> {
  if (!expParam || !sigParam || !/^\d+$/.test(expParam) || !/^[0-9a-f]{64}$/i.test(sigParam)) {
    return { valid: false, remainingSeconds: 0 };
  }
  const exp = Number(expParam);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(exp) || exp < nowSec) {
    return { valid: false, remainingSeconds: 0 };
  }
  const message = `camelrun-media-v2:${mediaId}:${tenantId}:${exp}`;
  if (!await verifyWithVaultKeys(vaultKeys(env), sigParam.toLowerCase(), secret => computeRawHmacHex(message, secret))) {
    return { valid: false, remainingSeconds: 0 };
  }
  return { valid: true, remainingSeconds: Math.max(1, exp - nowSec) };
}

async function readStreamWithLimit(
  request: Request,
  maxBytes: number,
  tooLargeCode: string,
  tooLargeMessage: string,
  emptyCode: string,
  emptyMessage: string,
): Promise<Buffer> {
  if (Number(request.headers.get("content-length")) > maxBytes) {
    throw new ApiError(413, tooLargeCode, tooLargeMessage);
  }
  const reader = request.body?.getReader();
  if (!reader) throw new ApiError(400, emptyCode, emptyMessage);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new ApiError(413, tooLargeCode, tooLargeMessage);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

export async function readSvgRequest(request: Request) {
  const buf = await readStreamWithLimit(
    request,
    LIMITS.bodyBytes,
    "render_too_large",
    "SVG render request exceeds the byte budget",
    "invalid_svg",
    "SVG render request requires a JSON body",
  );
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw new ApiError(400, "invalid_svg", "SVG render request requires a JSON body");
  }
}

export interface SvgRenderDeadlineOptions {
  /** Absolute epoch ms deadline shared end-to-end across file resolution and rendering. */
  deadlineAt?: number;
  /** Total deadline budget in ms (used in 504 error messages; defaults to LIMITS.renderTimeoutMs). */
  timeoutMs?: number;
}

function renderTimeoutError(timeoutMs: number): ApiError {
  return new ApiError(504, "svg_render_timeout", `SVG rendering did not finish within ${timeoutMs} ms`);
}

function remainingBudgetMs(options: SvgRenderDeadlineOptions | undefined): number | undefined {
  if (options?.deadlineAt === undefined) return undefined;
  const totalMs = options.timeoutMs ?? LIMITS.renderTimeoutMs;
  const remaining = options.deadlineAt - Date.now();
  if (remaining <= 0) throw renderTimeoutError(totalMs);
  return remaining;
}

export async function awaitWithRenderDeadline<T>(
  promise: Promise<T>,
  options: SvgRenderDeadlineOptions | undefined,
): Promise<T> {
  if (options?.deadlineAt === undefined) return promise;
  // Prevent unhandled rejections if the deadline already expired or rejects before the underlying operation fails.
  promise.catch(() => {});
  const remaining = remainingBudgetMs(options)!;
  const totalMs = options.timeoutMs ?? LIMITS.renderTimeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(renderTimeoutError(totalMs)), remaining);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export async function normalizeSvgRasterInput(
  env: Pick<Env, "IMAGES">,
  bytes: Buffer,
  options?: SvgRenderDeadlineOptions,
): Promise<{ bytes: Buffer; contentType: "image/png" | "image/jpeg"; width: number; height: number }> {
  if (bytes.length === 0) {
    throw new ApiError(400, "invalid_image", "Image body is empty");
  }
  if (bytes.length > LIMITS.imageBytes) {
    throw new ApiError(413, "render_too_large", "Image exceeds the 10 MiB limit");
  }
  const header = imageHeader(bytes);
  if (
    !header ||
    !header.width ||
    !header.height ||
    !RASTER_IMAGE_MIME_TYPES.has(header.mimeType) ||
    Math.max(header.width, header.height) > LIMITS.imageSide ||
    !imageIntact(bytes, header.mimeType)
  ) {
    throw new ApiError(
      400,
      "invalid_image",
      "Image must be a valid PNG, JPEG, WebP, or GIF within 4096×4096 px",
    );
  }
  if (header.mimeType === "image/png" || header.mimeType === "image/jpeg") {
    return { bytes, contentType: header.mimeType, width: header.width, height: header.height };
  }

  // Convert WebP and GIF (first frame only) to PNG using the Cloudflare Images binding.
  if (!env.IMAGES) {
    throw new ApiError(503, "image_conversion_unavailable", "Image conversion for WebP/GIF is unavailable");
  }
  let converted: Buffer;
  try {
    const source = new Blob([new Uint8Array(bytes)]).stream();
    const output = await awaitWithRenderDeadline(
      env.IMAGES.input(source).output({ format: "image/png", anim: false }),
      options,
    );
    const response = output.response();
    if (!response.ok) {
      throw new ApiError(422, "invalid_image", "Could not convert WebP or GIF image to PNG");
    }
    converted = Buffer.from(await awaitWithRenderDeadline(response.arrayBuffer(), options));
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(422, "invalid_image", "Could not convert WebP or GIF image to PNG");
  }
  const outHeader = imageHeader(converted);
  if (
    !outHeader ||
    outHeader.mimeType !== "image/png" ||
    !outHeader.width ||
    !outHeader.height ||
    Math.max(outHeader.width, outHeader.height) > LIMITS.imageSide ||
    converted.length > LIMITS.imageBytes ||
    !imageIntact(converted, "image/png")
  ) {
    throw new ApiError(422, "invalid_image", "Converted PNG image is invalid or exceeds limits");
  }
  return { bytes: converted, contentType: "image/png", width: outHeader.width, height: outHeader.height };
}

export async function uploadMediaFromBytes(
  env: Env,
  tenantId: string,
  rawBytes: Buffer,
): Promise<UploadedMediaResult> {
  if (!env.MEDIA_BUCKET) {
    throw new ApiError(501, "media_bucket_unconfigured", "MEDIA_BUCKET R2 binding is not configured");
  }
  const normalized = await normalizeSvgRasterInput(env, rawBytes);
  const id = randomId("img", 8);
  await abuseMeteredBucket(env, tenantId, env.MEDIA_BUCKET).put(`images/${id}`, new Uint8Array(normalized.bytes), {
    httpMetadata: { contentType: normalized.contentType },
    customMetadata: {
      tenantId,
      source: "upload",
      width: String(normalized.width),
      height: String(normalized.height),
      createdAt: String(Date.now()),
    },
  });

  const signed = await signMediaUrlParams(env, id, tenantId);
  return {
    id,
    url: `/v2/images/${id}?exp=${signed.exp}&sig=${signed.sig}`,
    expiresAt: signed.expiresAt,
    contentType: normalized.contentType,
    width: normalized.width,
    height: normalized.height,
    sizeBytes: normalized.bytes.length,
  };
}

export async function uploadMediaFromBase64(
  env: Env,
  tenantId: string,
  data: unknown,
  contentType?: unknown,
): Promise<UploadedMediaResult> {
  if (!env.MEDIA_BUCKET) {
    throw new ApiError(501, "media_bucket_unconfigured", "MEDIA_BUCKET R2 binding is not configured");
  }
  if (typeof data !== "string" || !data.trim()) {
    throw new ApiError(400, "invalid_request", "JSON body requires non-empty base64 `data`");
  }
  if (contentType !== undefined) {
    if (typeof contentType !== "string") {
      throw new ApiError(400, "invalid_request", "`contentType` must be a valid image MIME type");
    }
    const declared = contentType.split(";")[0]!.trim().toLowerCase();
    if (!RASTER_IMAGE_MIME_TYPES.has(declared)) {
      throw new ApiError(400, "invalid_image", "Unsupported image contentType; expected PNG, JPEG, WebP, or GIF");
    }
  }
  const compact = data.replace(/\s+/g, "");
  if (compact.length > LIMITS.imageBase64Bytes) {
    throw new ApiError(413, "payload_too_large", "Image exceeds the 10 MiB limit");
  }
  if (!compact || compact.length % 4 === 1 || !BASE64_RE.test(compact)) {
    throw new ApiError(400, "invalid_image", "Invalid base64 image data");
  }
  return uploadMediaFromBytes(env, tenantId, Buffer.from(compact, "base64"));
}

export async function handleMediaUploadRequest(
  env: Env,
  tenantId: string,
  request: Request,
): Promise<Response> {
  if (!env.MEDIA_BUCKET) {
    throw new ApiError(501, "media_bucket_unconfigured", "MEDIA_BUCKET R2 binding is not configured");
  }
  const rawCt = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();

  if (RASTER_IMAGE_MIME_TYPES.has(rawCt)) {
    const rawBytes = await readStreamWithLimit(
      request,
      LIMITS.imageBytes,
      "payload_too_large",
      "Image exceeds the 10 MiB limit",
      "invalid_image",
      "Image body is empty",
    );
    return jsonResponse(await uploadMediaFromBytes(env, tenantId, rawBytes));
  }
  if (rawCt === "application/json") {
    const jsonBuf = await readStreamWithLimit(
      request,
      LIMITS.imageBase64Bytes + 4096,
      "payload_too_large",
      "Image exceeds the 10 MiB limit",
      "invalid_request",
      "Request requires a JSON body with base64 `data`",
    );
    let parsed: { data?: unknown; contentType?: unknown };
    try {
      parsed = JSON.parse(jsonBuf.toString("utf8")) as { data?: unknown; contentType?: unknown };
    } catch {
      throw new ApiError(400, "invalid_request", "Request requires a valid JSON body");
    }
    if (!parsed || typeof parsed !== "object") {
      throw new ApiError(400, "invalid_request", "JSON body requires non-empty base64 `data`");
    }
    return jsonResponse(await uploadMediaFromBase64(env, tenantId, parsed.data, parsed.contentType));
  }
  throw new ApiError(
    400,
    "invalid_request",
    "Content-Type must be image/png, image/jpeg, image/webp, image/gif, or application/json",
  );
}

export async function deleteMediaObject(
  env: Env,
  tenantId: string,
  id: string,
): Promise<{ ok: true; id: string; deleted: true }> {
  const key = MEDIA_ID_RE.test(id)
    ? `images/${id}`
    : SPEECH_ID_RE.test(id)
      ? `speech/${id}`
      : null;
  if (!key) {
    throw new ApiError(400, "invalid_request", "Invalid media ID");
  }
  if (!env.MEDIA_BUCKET) {
    throw new ApiError(501, "media_bucket_unconfigured", "MEDIA_BUCKET R2 binding is not configured");
  }
  const existing = await env.MEDIA_BUCKET.head(key);
  if (!existing || existing.customMetadata?.tenantId !== tenantId) {
    throw new ApiError(404, "media_not_found", `Media '${id}' not found`);
  }
  await abuseMeteredBucket(env, tenantId, env.MEDIA_BUCKET).delete(key);
  return { ok: true, id, deleted: true };
}

export async function handleMediaDeleteRequest(
  env: Env,
  tenantId: string,
  id: string,
): Promise<Response> {
  return jsonResponse(await deleteMediaObject(env, tenantId, id));
}

export async function resolveRenderFiles(
  env: Env,
  tenantId: string,
  files: unknown,
  options?: SvgRenderDeadlineOptions,
) {
  if (files === undefined) return undefined;
  if (!files || typeof files !== "object" || Array.isArray(files)) {
    throw new ApiError(400, "invalid_svg_files", "files must map SVG image names to media IDs or inline base64 data");
  }
  const entries = Object.entries(files);
  if (entries.length > LIMITS.imageCount) throw new ApiError(400, "invalid_svg_files", "Too many SVG input images");
  const resolved: Record<string, { data: string }> = Object.create(null);
  let total = 0;
  for (const [name, value] of entries) {
    remainingBudgetMs(options);
    let data: string;
    if (typeof value === "string" && MEDIA_ID_RE.test(value)) {
      const image = env.MEDIA_BUCKET
        ? await awaitWithRenderDeadline(env.MEDIA_BUCKET.get(`images/${value}`), options)
        : null;
      if (!image || image.customMetadata?.tenantId !== tenantId) {
        throw new ApiError(404, "media_not_found", "An SVG input image is unavailable");
      }
      if (image.size > LIMITS.imageBytes) {
        throw new ApiError(413, "render_too_large", "SVG input exceeds the image byte budget");
      }
      let rawBytes = Buffer.from(await awaitWithRenderDeadline(image.arrayBuffer(), options));
      const header = imageHeader(rawBytes);
      if (header && (header.mimeType === "image/webp" || header.mimeType === "image/gif")) {
        rawBytes = (await normalizeSvgRasterInput(env, rawBytes, options)).bytes;
      }
      data = rawBytes.toString("base64");
    } else if (value && typeof value === "object" && typeof value.data === "string") {
      data = value.data;
      if (data.length > LIMITS.imageBase64Bytes) {
        throw new ApiError(413, "render_too_large", "SVG input exceeds the image byte budget");
      }
      const rawBytes = Buffer.from(data, "base64");
      const header = imageHeader(rawBytes);
      if (header && (header.mimeType === "image/webp" || header.mimeType === "image/gif")) {
        if (rawBytes.toString("base64") !== data) {
          throw new ApiError(400, "invalid_image", "SVG file base64 data is malformed");
        }
        data = (await normalizeSvgRasterInput(env, rawBytes, options)).bytes.toString("base64");
      }
    } else {
      throw new ApiError(400, "invalid_svg_files", "Each SVG input needs a media ID or inline base64 data");
    }
    total += data.length;
    if (total > LIMITS.imageBase64Bytes) throw new ApiError(413, "render_too_large", "SVG input exceeds the image byte budget");
    resolved[name] = { data };
  }
  return resolved;
}

/**
 * Calls the renderer with an end-to-end deadline and an AbortSignal so an expired render cancels the renderer
 * fetch instead of letting it keep running after the API returns 504; the renderer itself caps font waits
 * (see svg-renderer/on-demand-fonts.ts).
 */
async function fetchRendererWithDeadline(
  renderer: Fetcher,
  body: string,
  options?: SvgRenderDeadlineOptions,
): Promise<{ response: Response; cancelTimer: () => void; controller: AbortController; totalMs: number }> {
  const totalMs = options?.timeoutMs ?? LIMITS.renderTimeoutMs;
  const deadlineAt = options?.deadlineAt ?? (Date.now() + totalMs);
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw renderTimeoutError(totalMs);

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectDeadline!: (error: ApiError) => void;
  const deadline = new Promise<never>((_, reject) => {
    rejectDeadline = reject;
  });
  timer = setTimeout(() => {
    controller.abort(new DOMException(`SVG rendering did not finish within ${totalMs} ms`, "TimeoutError"));
    rejectDeadline(renderTimeoutError(totalMs));
  }, remaining);

  const cancelTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  try {
    const fetchPromise = renderer.fetch("https://svg-renderer/render", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: controller.signal,
    }).catch((err: unknown) => {
      if (controller.signal.aborted) throw renderTimeoutError(totalMs);
      throw err;
    });
    fetchPromise.catch(() => {});
    const response = await Promise.race([fetchPromise, deadline]);
    return { response, cancelTimer, controller, totalMs };
  } catch (err) {
    cancelTimer();
    throw err;
  }
}

export async function renderSvg(
  env: Env,
  svg: unknown,
  files?: Record<string, { data: string }>,
  options?: SvgRenderDeadlineOptions,
) {
  if (typeof svg !== "string" || !svg.trim() || Buffer.byteLength(svg) > LIMITS.svgBytes) {
    throw new ApiError(400, "invalid_svg", "Supply a non-empty SVG up to 1 MiB");
  }
  if (!env.SVG_RENDERER) throw new ApiError(503, "svg_renderer_unavailable", "SVG renderer is unavailable");
  const totalMs = options?.timeoutMs ?? LIMITS.renderTimeoutMs;
  const effectiveOptions: SvgRenderDeadlineOptions = {
    timeoutMs: totalMs,
    deadlineAt: options?.deadlineAt ?? (Date.now() + totalMs),
  };
  const { response, cancelTimer, controller } = await fetchRendererWithDeadline(
    env.SVG_RENDERER,
    JSON.stringify({ svg, files }),
    effectiveOptions,
  );
  try {
    if (response.status === 400 || response.status === 413) {
      const body = await awaitWithRenderDeadline(
        response.json().catch(() => ({})) as Promise<{ error?: string }>,
        effectiveOptions,
      );
      if (response.status === 413) {
        throw new ApiError(413, "render_too_large", body.error ?? "SVG render request exceeds the byte budget");
      }
      throw new ApiError(400, "invalid_svg", body.error ?? "Invalid SVG");
    }
    if (!response.ok) throw new ApiError(502, "svg_render_failed", "SVG rendering failed");
    const pngBytes = await awaitWithRenderDeadline(
      response.arrayBuffer().catch((err: unknown) => {
        if (controller.signal.aborted) throw renderTimeoutError(totalMs);
        throw err;
      }),
      effectiveOptions,
    );
    const fallbackHeader = response.headers.get("x-fallback-scripts");
    const fallbackScripts = fallbackHeader
      ? fallbackHeader.split(",").map(script => script.trim()).filter(Boolean)
      : [];
    return {
      contentType: "image/png" as const,
      width: Number(response.headers.get("x-image-width")),
      height: Number(response.headers.get("x-image-height")),
      data: Buffer.from(pngBytes).toString("base64"),
      ...(fallbackScripts.length > 0 ? { fallbackScripts } : {}),
    };
  } finally {
    cancelTimer();
  }
}

export interface SvgRenderOutcome {
  ok: boolean;
  /** Error code of a failed render (`invalid_svg`, `svg_render_timeout`, ...). */
  code?: string;
}

function sanitizeUsageErrorCode(code: string | undefined): string {
  return (code ?? "unknown").replace(/[^a-z0-9_-]/gi, "_").slice(0, 64) || "unknown";
}

/**
 * Records one render in the tenant's usage as a zero-cost `image:resvg` row (count `1` and elapsed `vmMs`); a failed
 * render lands on `image:resvg:failed:<code>` and logs a structured `svg_render_failed` line so volume, latency, and
 * error codes are visible in `GET /v2/usage` and logs. This is $0 `skipLedger` metering only (no ledger row), so it
 * never goes through the settlement outbox and a metering miss never fails a render: callers hand it to `waitUntil`
 * so the response never waits on it, and a TenantDO failure is logged as `usage_metering_failed`, not thrown.
 */
export async function recordSvgRenderUsage(
  tenantStub: { settleUsage(input: { refId: string; model: string; inputTokens: number; outputTokens: number; vmMs: number; costUsd: number; note?: string; skipLedger?: boolean; responseCount?: number }): Promise<unknown> },
  durationMs: number,
  note = "POST /v2/images/render",
  outcome: SvgRenderOutcome = { ok: true },
): Promise<void> {
  const refId = `svg:${randomId("rnd", 8)}`;
  const vmMs = Math.max(0, Math.round(durationMs));
  const errorCode = outcome.ok ? undefined : sanitizeUsageErrorCode(outcome.code);
  const model = outcome.ok ? "image:resvg" : `image:resvg:failed:${errorCode}`;
  if (!outcome.ok) {
    console.warn(JSON.stringify({
      event: "svg_render_failed",
      source: note,
      refId,
      model,
      code: errorCode,
      durationMs: vmMs,
    }));
  }
  try {
    await tenantStub.settleUsage({
      responseCount: 1,
      refId,
      model,
      inputTokens: 0,
      outputTokens: 0,
      vmMs,
      costUsd: 0,
      note: outcome.ok ? note : `${note} failed: ${errorCode}`,
      skipLedger: true,
    });
  } catch (error) {
    console.error(JSON.stringify({
      event: "usage_metering_failed",
      source: note,
      refId,
      model,
      errorMessage: (error instanceof Error ? error.message : String(error)).slice(0, 300),
    }));
  }
}
