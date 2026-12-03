import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { abuseMeteredBucket } from "./abuse-storage.ts";
import { Buffer } from "node:buffer";
import { SVG_RENDER_LIMITS as LIMITS } from "../../svg-renderer/limits.ts";
import { computeRawHmacHex, constantTimeEqual, randomId, vaultSecret } from "./crypto.ts";
import { fromApiError, InternalDefectError, toApiError, type DomainError } from "./effect/errors.ts";
import { imageHeader, imageIntact, RASTER_IMAGE_MIME_TYPES } from "./lib/image-header.ts";
import { ApiError, jsonResponse, type Env } from "./types.ts";

const MEDIA_ID_RE = /^img_[A-Za-z0-9_-]{1,64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
export const MEDIA_SIGNED_URL_TTL_SECONDS = 3600;

function svgIoError(cause: unknown) {
  return new InternalDefectError({ code: "internal_error", message: "SVG media operation failed", cause });
}

function svgFailure(cause: unknown): DomainError {
  return cause instanceof ApiError && cause.status !== 500 ? fromApiError(cause) : svgIoError(cause);
}

const svgIo = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: svgIoError });
const svgError = (status: number, code: string, message: string) => fromApiError(new ApiError(status, code, message));

function runSvgOperation<A>(effect: Effect.Effect<A, DomainError>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.mapError((error) =>
    error._tag === "InternalDefectError" && error.legacyStatus === undefined ? error.cause : toApiError(error))));
}

function mediaSigningSecret(env: Pick<Env, "VAULT_SECRET">): string {
  return vaultSecret(env);
}

const signMediaUrlParamsEffect = Effect.fn("SvgMedia.signUrl")(function*(
  env: Pick<Env, "VAULT_SECRET">,
  mediaId: string,
  tenantId: string,
  ttlSeconds = MEDIA_SIGNED_URL_TTL_SECONDS,
) {
  const exp = Math.floor((yield* Clock.currentTimeMillis) / 1000) + ttlSeconds;
  const sig = yield* svgIo(() => computeRawHmacHex(`camelrun-media-v2:${mediaId}:${tenantId}:${exp}`, mediaSigningSecret(env)));
  return { exp, sig, expiresAt: new Date(exp * 1000).toISOString() };
});

export async function signMediaUrlParams(
  env: Pick<Env, "VAULT_SECRET">,
  mediaId: string,
  tenantId: string,
  ttlSeconds = MEDIA_SIGNED_URL_TTL_SECONDS,
): Promise<{ exp: number; sig: string; expiresAt: string }> {
  return runSvgOperation(signMediaUrlParamsEffect(env, mediaId, tenantId, ttlSeconds));
}

export const verifyMediaUrlSignatureEffect = Effect.fn("SvgMedia.verifyUrl")(function*(
  env: Pick<Env, "VAULT_SECRET">,
  mediaId: string,
  tenantId: string,
  expParam: string | null | undefined,
  sigParam: string | null | undefined,
) {
  if (!expParam || !sigParam || !/^\d+$/.test(expParam) || !/^[0-9a-f]{64}$/i.test(sigParam)) {
    return { valid: false, remainingSeconds: 0 };
  }
  const exp = Number(expParam);
  const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  if (!Number.isSafeInteger(exp) || exp < nowSec) {
    return { valid: false, remainingSeconds: 0 };
  }
  const expected = yield* svgIo(() => computeRawHmacHex(`camelrun-media-v2:${mediaId}:${tenantId}:${exp}`, mediaSigningSecret(env)));
  if (!constantTimeEqual(sigParam.toLowerCase(), expected)) {
    return { valid: false, remainingSeconds: 0 };
  }
  return { valid: true, remainingSeconds: Math.max(1, exp - nowSec) };
});

export async function verifyMediaUrlSignature(
  env: Pick<Env, "VAULT_SECRET">,
  mediaId: string,
  tenantId: string,
  expParam: string | null | undefined,
  sigParam: string | null | undefined,
): Promise<{ valid: boolean; remainingSeconds: number }> {
  return runSvgOperation(verifyMediaUrlSignatureEffect(env, mediaId, tenantId, expParam, sigParam));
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

const readLimitedStream = Effect.fn("SvgMedia.readLimitedStream")((...args: Parameters<typeof readStreamWithLimit>) =>
  Effect.tryPromise({ try: () => readStreamWithLimit(...args), catch: svgFailure }));

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const readSvgRequestEffect = Effect.fn("SvgMedia.readRequest")(function*(request: Request) {
  const buf = yield* readLimitedStream(
    request,
    LIMITS.bodyBytes,
    "render_too_large",
    "SVG render request exceeds the byte budget",
    "invalid_svg",
    "SVG render request requires a JSON body",
  );
  return yield* decodeJson(buf.toString("utf8")).pipe(
    Effect.mapError(() => svgError(400, "invalid_svg", "SVG render request requires a JSON body")),
  );
});

export async function readSvgRequest(request: Request): Promise<any> {
  return runSvgOperation(readSvgRequestEffect(request));
}

export interface SvgRenderDeadlineOptions {
  /** Absolute epoch ms deadline shared end-to-end across file resolution and rendering. */
  deadlineAt?: number;
  /** Total deadline budget in ms (used in 504 error messages; defaults to LIMITS.renderTimeoutMs). */
  timeoutMs?: number;
}

function renderTimeoutError(timeoutMs: number) {
  return svgError(504, "svg_render_timeout", `SVG rendering did not finish within ${timeoutMs} ms`);
}

const withRenderBudget = Effect.fn("SvgMedia.withRenderBudget")(function*<A>(
  action: Effect.Effect<A, DomainError>,
  options: SvgRenderDeadlineOptions | undefined,
): Effect.fn.Return<A, DomainError> {
  if (options?.deadlineAt === undefined) return yield* action;
  const remaining = options.deadlineAt - (yield* Clock.currentTimeMillis);
  const timeout = () => Effect.fail(renderTimeoutError(options.timeoutMs ?? LIMITS.renderTimeoutMs));
  if (remaining <= 0) return yield* timeout();
  return yield* action.pipe(Effect.timeoutOrElse({ duration: remaining, orElse: timeout }));
});

export async function awaitWithRenderDeadline<T>(
  promise: Promise<T>,
  options: SvgRenderDeadlineOptions | undefined,
): Promise<T> {
  if (options?.deadlineAt === undefined) return promise;
  // Prevent unhandled rejections if the deadline already expired or rejects before the underlying operation fails.
  promise.catch(() => {});
  return runSvgOperation(withRenderBudget(svgIo(() => promise), options));
}

interface NormalizedRaster {
  bytes: Buffer;
  contentType: "image/png" | "image/jpeg";
  width: number;
  height: number;
}

export const normalizeSvgRasterInputEffect = Effect.fn("SvgMedia.normalizeRaster")(function*(
  env: Pick<Env, "IMAGES">,
  bytes: Buffer,
  options?: SvgRenderDeadlineOptions,
): Effect.fn.Return<NormalizedRaster, DomainError> {
  if (bytes.length === 0) {
    return yield* svgError(400, "invalid_image", "Image body is empty");
  }
  if (bytes.length > LIMITS.imageBytes) {
    return yield* svgError(413, "render_too_large", "Image exceeds the 10 MiB limit");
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
    return yield* svgError(
      400,
      "invalid_image",
      "Image must be a valid PNG, JPEG, WebP, or GIF within 4096×4096 px",
    );
  }
  if (header.mimeType === "image/png" || header.mimeType === "image/jpeg") {
    return { bytes, contentType: header.mimeType, width: header.width, height: header.height };
  }

  // Convert WebP and GIF (first frame only) to PNG using the Cloudflare Images binding.
  const images = env.IMAGES;
  if (!images) {
    return yield* svgError(503, "image_conversion_unavailable", "Image conversion for WebP/GIF is unavailable");
  }
  const invalidConversion = () => svgError(422, "invalid_image", "Could not convert WebP or GIF image to PNG");
  const converted = yield* Effect.gen(function*() {
    const source = new Blob([new Uint8Array(bytes)]).stream();
    const output = yield* withRenderBudget(svgIo(() => images.input(source).output({ format: "image/png", anim: false })), options);
    const response = yield* Effect.try({ try: () => output.response(), catch: svgFailure });
    if (!response.ok) {
      return yield* invalidConversion();
    }
    return Buffer.from(yield* withRenderBudget(svgIo(() => response.arrayBuffer()), options));
  }).pipe(Effect.mapError((error) =>
    error._tag === "InternalDefectError" && error.legacyStatus === undefined && !(error.cause instanceof ApiError)
      ? invalidConversion()
      : error));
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
    return yield* svgError(422, "invalid_image", "Converted PNG image is invalid or exceeds limits");
  }
  return { bytes: converted, contentType: "image/png", width: outHeader.width, height: outHeader.height };
});

export async function normalizeSvgRasterInput(
  env: Pick<Env, "IMAGES">,
  bytes: Buffer,
  options?: SvgRenderDeadlineOptions,
): Promise<NormalizedRaster> {
  return runSvgOperation(normalizeSvgRasterInputEffect(env, bytes, options));
}

const hasImageData = Schema.is(Schema.Struct({ data: Schema.String, contentType: Schema.optionalKey(Schema.Unknown) }));

export const handleMediaUploadRequestEffect = Effect.fn("SvgMedia.upload")(function*(
  env: Env,
  tenantId: string,
  request: Request,
) {
  const bucket = env.MEDIA_BUCKET;
  if (!bucket) {
    return yield* svgError(501, "media_bucket_unconfigured", "MEDIA_BUCKET R2 binding is not configured");
  }
  const rawCt = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  let rawBytes: Buffer;

  if (RASTER_IMAGE_MIME_TYPES.has(rawCt)) {
    rawBytes = yield* readLimitedStream(
      request,
      LIMITS.imageBytes,
      "payload_too_large",
      "Image exceeds the 10 MiB limit",
      "invalid_image",
      "Image body is empty",
    );
  } else if (rawCt === "application/json") {
    const jsonBuf = yield* readLimitedStream(
      request,
      LIMITS.imageBase64Bytes + 4096,
      "payload_too_large",
      "Image exceeds the 10 MiB limit",
      "invalid_request",
      "Request requires a JSON body with base64 `data`",
    );
    const parsed = yield* decodeJson(jsonBuf.toString("utf8")).pipe(
      Effect.mapError(() => svgError(400, "invalid_request", "Request requires a valid JSON body")),
    );
    if (!hasImageData(parsed) || !parsed.data.trim()) {
      return yield* svgError(400, "invalid_request", "JSON body requires non-empty base64 `data`");
    }
    if (parsed.contentType !== undefined) {
      if (typeof parsed.contentType !== "string") {
        return yield* svgError(400, "invalid_request", "`contentType` must be a valid image MIME type");
      }
      const declared = parsed.contentType.split(";")[0]!.trim().toLowerCase();
      if (!RASTER_IMAGE_MIME_TYPES.has(declared)) {
        return yield* svgError(400, "invalid_image", "Unsupported image contentType; expected PNG, JPEG, WebP, or GIF");
      }
    }
    const compact = parsed.data.replace(/\s+/g, "");
    if (!compact || compact.length % 4 === 1 || !BASE64_RE.test(compact)) {
      return yield* svgError(400, "invalid_image", "Invalid base64 image data");
    }
    rawBytes = Buffer.from(compact, "base64");
  } else {
    return yield* svgError(
      400,
      "invalid_request",
      "Content-Type must be image/png, image/jpeg, image/webp, image/gif, or application/json",
    );
  }

  const normalized = yield* normalizeSvgRasterInputEffect(env, rawBytes);
  const id = randomId("img", 8);
  const createdAt = yield* Clock.currentTimeMillis;
  yield* svgIo(() => abuseMeteredBucket(env, tenantId, bucket).put(`images/${id}`, new Uint8Array(normalized.bytes), {
    httpMetadata: { contentType: normalized.contentType },
    customMetadata: {
      tenantId,
      source: "upload",
      width: String(normalized.width),
      height: String(normalized.height),
      createdAt: String(createdAt),
    },
  }));

  const signed = yield* signMediaUrlParamsEffect(env, id, tenantId);
  return jsonResponse({
    id,
    url: `/v2/images/${id}?exp=${signed.exp}&sig=${signed.sig}`,
    expiresAt: signed.expiresAt,
    contentType: normalized.contentType,
    width: normalized.width,
    height: normalized.height,
    sizeBytes: normalized.bytes.length,
  });
});

export async function handleMediaUploadRequest(env: Env, tenantId: string, request: Request): Promise<Response> {
  return runSvgOperation(handleMediaUploadRequestEffect(env, tenantId, request));
}

export const handleMediaDeleteRequestEffect = Effect.fn("SvgMedia.delete")(function*(
  env: Env,
  tenantId: string,
  id: string,
) {
  if (!MEDIA_ID_RE.test(id)) {
    return yield* svgError(400, "invalid_request", "Invalid media ID");
  }
  const bucket = env.MEDIA_BUCKET;
  if (!bucket) {
    return yield* svgError(501, "media_bucket_unconfigured", "MEDIA_BUCKET R2 binding is not configured");
  }
  const existing = yield* svgIo(() => bucket.head(`images/${id}`));
  if (!existing || existing.customMetadata?.tenantId !== tenantId) {
    return yield* svgError(404, "media_not_found", `Media '${id}' not found`);
  }
  yield* svgIo(() => abuseMeteredBucket(env, tenantId, bucket).delete(`images/${id}`));
  return jsonResponse({ ok: true, id, deleted: true });
});

export async function handleMediaDeleteRequest(env: Env, tenantId: string, id: string): Promise<Response> {
  return runSvgOperation(handleMediaDeleteRequestEffect(env, tenantId, id));
}

export const resolveRenderFilesEffect = Effect.fn("SvgMedia.resolveFiles")(function*(
  env: Env,
  tenantId: string,
  files: unknown,
  options?: SvgRenderDeadlineOptions,
) {
  if (files === undefined) return undefined;
  if (!files || typeof files !== "object" || Array.isArray(files)) {
    return yield* svgError(400, "invalid_svg_files", "files must map SVG image names to media IDs or inline base64 data");
  }
  const entries = Object.entries(files);
  if (entries.length > LIMITS.imageCount) return yield* svgError(400, "invalid_svg_files", "Too many SVG input images");
  const resolved: Record<string, { data: string }> = Object.create(null);
  let total = 0;
  for (const [name, value] of entries) {
    if (options?.deadlineAt !== undefined && options.deadlineAt <= (yield* Clock.currentTimeMillis)) {
      return yield* renderTimeoutError(options.timeoutMs ?? LIMITS.renderTimeoutMs);
    }
    let data: string;
    if (typeof value === "string" && MEDIA_ID_RE.test(value)) {
      const bucket = env.MEDIA_BUCKET;
      const image = bucket
        ? yield* withRenderBudget(svgIo(() => bucket.get(`images/${value}`)), options)
        : null;
      if (!image || image.customMetadata?.tenantId !== tenantId) {
        return yield* svgError(404, "media_not_found", "An SVG input image is unavailable");
      }
      if (image.size > LIMITS.imageBytes) {
        return yield* svgError(413, "render_too_large", "SVG input exceeds the image byte budget");
      }
      let rawBytes = Buffer.from(yield* withRenderBudget(svgIo(() => image.arrayBuffer()), options));
      const header = imageHeader(rawBytes);
      if (header && (header.mimeType === "image/webp" || header.mimeType === "image/gif")) {
        rawBytes = (yield* normalizeSvgRasterInputEffect(env, rawBytes, options)).bytes;
      }
      data = rawBytes.toString("base64");
    } else if (value && typeof value === "object" && typeof value.data === "string") {
      data = value.data;
      if (data.length > LIMITS.imageBase64Bytes) {
        return yield* svgError(413, "render_too_large", "SVG input exceeds the image byte budget");
      }
      const rawBytes = Buffer.from(data, "base64");
      const header = imageHeader(rawBytes);
      if (header && (header.mimeType === "image/webp" || header.mimeType === "image/gif")) {
        if (rawBytes.toString("base64") !== data) {
          return yield* svgError(400, "invalid_image", "SVG file base64 data is malformed");
        }
        data = (yield* normalizeSvgRasterInputEffect(env, rawBytes, options)).bytes.toString("base64");
      }
    } else {
      return yield* svgError(400, "invalid_svg_files", "Each SVG input needs a media ID or inline base64 data");
    }
    total += data.length;
    if (total > LIMITS.imageBase64Bytes) return yield* svgError(413, "render_too_large", "SVG input exceeds the image byte budget");
    resolved[name] = { data };
  }
  return resolved;
});

export async function resolveRenderFiles(env: Env, tenantId: string, files: unknown, options?: SvgRenderDeadlineOptions) {
  return runSvgOperation(resolveRenderFilesEffect(env, tenantId, files, options));
}

/**
 * Calls the renderer with an end-to-end deadline and an AbortSignal so an expired render cancels the renderer
 * fetch instead of letting it keep running after the API returns 504; the renderer itself caps font waits
 * (see svg-renderer/on-demand-fonts.ts).
 */
const fetchRendererWithDeadline = Effect.fn("SvgMedia.renderRequest")(function*(
  renderer: Fetcher,
  body: string,
  options: SvgRenderDeadlineOptions,
) {
  const action = Effect.tryPromise({
    try: async (signal) => {
      const response = await renderer.fetch("https://svg-renderer/render", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal,
      });
      if (response.status === 400 || response.status === 413) {
        const errorBody = await response.json().catch(() => ({})) as { error?: string };
        if (response.status === 413) {
          return svgError(413, "render_too_large", errorBody.error ?? "SVG render request exceeds the byte budget");
        }
        return svgError(400, "invalid_svg", errorBody.error ?? "Invalid SVG");
      }
      if (!response.ok) return svgError(502, "svg_render_failed", "SVG rendering failed");
      const pngBytes = await response.arrayBuffer();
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
    },
    catch: svgIoError,
  });
  const result = yield* withRenderBudget(action, options);
  if ("_tag" in result) return yield* result;
  return result;
});

const hasSvg = Schema.is(Schema.String.check(Schema.makeFilter((svg) => !!svg.trim() && Buffer.byteLength(svg) <= LIMITS.svgBytes)));

export const renderSvgEffect = Effect.fn("SvgMedia.render")(function*(
  env: Env,
  svg: unknown,
  files?: Record<string, { data: string }>,
  options?: SvgRenderDeadlineOptions,
) {
  if (!hasSvg(svg)) return yield* svgError(400, "invalid_svg", "Supply a non-empty SVG up to 1 MiB");
  if (!env.SVG_RENDERER) return yield* svgError(503, "svg_renderer_unavailable", "SVG renderer is unavailable");
  const totalMs = options?.timeoutMs ?? LIMITS.renderTimeoutMs;
  const deadlineAt = options?.deadlineAt ?? ((yield* Clock.currentTimeMillis) + totalMs);
  return yield* fetchRendererWithDeadline(env.SVG_RENDERER, JSON.stringify({ svg, files }), {
    timeoutMs: totalMs,
    deadlineAt,
  });
});

export async function renderSvg(
  env: Env,
  svg: unknown,
  files?: Record<string, { data: string }>,
  options?: SvgRenderDeadlineOptions,
) {
  return runSvgOperation(renderSvgEffect(env, svg, files, options));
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
  tenantStub: SvgUsageTenant,
  durationMs: number,
  note = "POST /v2/images/render",
  outcome: SvgRenderOutcome = { ok: true },
): Promise<void> {
  return Effect.runPromise(recordSvgRenderUsageEffect(tenantStub, durationMs, note, outcome));
}

type SvgUsageTenant = {
  settleUsage(input: { refId: string; model: string; inputTokens: number; outputTokens: number; vmMs: number; costUsd: number; note?: string; skipLedger?: boolean; responseCount?: number }): Promise<unknown>;
};

export const recordSvgRenderUsageEffect = Effect.fn("SvgMedia.recordUsage")(function*(
  tenantStub: SvgUsageTenant,
  durationMs: number,
  note = "POST /v2/images/render",
  outcome: SvgRenderOutcome = { ok: true },
) {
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
  yield* Effect.tryPromise({
    try: () => tenantStub.settleUsage({
      responseCount: 1,
      refId,
      model,
      inputTokens: 0,
      outputTokens: 0,
      vmMs,
      costUsd: 0,
      note: outcome.ok ? note : `${note} failed: ${errorCode}`,
      skipLedger: true,
    }),
    catch: svgIoError,
  }).pipe(Effect.catch(({ cause: error }) => Effect.sync(() => {
    console.error(JSON.stringify({
      event: "usage_metering_failed",
      source: note,
      refId,
      model,
      errorMessage: (error instanceof Error ? error.message : String(error)).slice(0, 300),
    }));
  })));
});
