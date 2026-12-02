/**
 * `user.message` content → a camelRun run: its text becomes the prompt, its images become run attachments.
 *
 * An image block's source can be `base64`, `url` or `file` (a Files API id), as at Anthropic. The facade checks
 * each image (a raster type whose header matches `media_type`, structurally intact, at most 5 MB), stores the
 * inline ones as session-scoped files (`files.ts`), writes them to the session agent's lineage on its own ref
 * (`refs/cma/uploads`, so the workspace branch is untouched) and starts the run with them as `files`. From there the
 * runtime's attachment path takes over: it fits each image to the model's limits and stores it in R2
 * (`verifyRunFiles`), and the model stream quarantines an image a provider refuses (`isPoisonedImageError`).
 *
 * A model that takes no image input gets a 400 before anything is stored.
 */
import { Buffer } from "node:buffer";
import { CamelFsClient } from "../../camelfs.ts";
import { FILE_LIMITS } from "../../lib/limits.ts";
import { imageHeader, imageIntact, RASTER_IMAGE_MIME_TYPES } from "../../lib/image-header.ts";
import { assertSafeWebhookUrl, type WebhookUrlEnv } from "../../lib/webhook-url.ts";
import type { RunFile } from "../../types.ts";
import { CompatError, invalid, notSupported } from "./errors.ts";
import { UPLOAD_PATH_PREFIX, type Json } from "./mapping.ts";

/** The ref of the session lineage that holds `user.message` images. */
export const UPLOAD_REF = "refs/cma/uploads";
/** Anthropic's per-image limit. */
export const MAX_IMAGE_BYTES = FILE_LIMITS.imageBytes;
const URL_FETCH_MS = 15_000;

export type ImageSource =
  | { type: "base64"; mediaType: string; data: string }
  | { type: "url"; url: string }
  | { type: "file"; fileId: string };

export interface ParsedUserContent {
  prompt: string;
  images: ImageSource[];
}

function isObj(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Validates `user.message` content: text and image blocks. Documents and other blocks are refused by name. */
export function parseUserContent(content: unknown): ParsedUserContent {
  if (!Array.isArray(content) || content.length === 0) {
    throw invalid("user.message content must be a non-empty array of blocks");
  }
  const parts: string[] = [];
  const images: ImageSource[] = [];
  content.forEach((block, i) => {
    if (!isObj(block)) throw invalid(`content.${i}: content blocks must be objects`);
    if (block.type === "text") {
      if (typeof block.text !== "string") throw invalid(`content.${i}.text: expected a string`);
      parts.push(block.text);
      return;
    }
    if (block.type !== "image") throw notSupported(`'${String(block.type).slice(0, 64)}' content blocks in user.message (send text and image blocks)`);
    const src = block.source;
    if (!isObj(src)) throw invalid(`content.${i}.source: expected an object`);
    if (src.type === "base64") {
      if (typeof src.media_type !== "string" || !RASTER_IMAGE_MIME_TYPES.has(src.media_type)) {
        throw invalid(`content.${i}.source.media_type: must be one of image/jpeg, image/png, image/gif, image/webp`);
      }
      if (typeof src.data !== "string" || !src.data || !/^[A-Za-z0-9+/]+={0,2}$/.test(src.data)) {
        throw invalid(`content.${i}.source.data: expected base64 image data`);
      }
      images.push({ type: "base64", mediaType: src.media_type, data: src.data });
    } else if (src.type === "url") {
      if (typeof src.url !== "string" || !src.url) throw invalid(`content.${i}.source.url: expected a URL`);
      images.push({ type: "url", url: src.url });
    } else if (src.type === "file") {
      if (typeof src.file_id !== "string" || !src.file_id) throw invalid(`content.${i}.source.file_id: expected a file id`);
      images.push({ type: "file", fileId: src.file_id });
    } else {
      throw invalid(`content.${i}.source.type: must be 'base64', 'url' or 'file'`);
    }
  });
  if (images.length > FILE_LIMITS.attachments) throw invalid(`A user.message may carry at most ${FILE_LIMITS.attachments} images`);
  return { prompt: parts.join("\n\n"), images };
}

/** Checks image bytes as the model will need them; returns the type read from the header. */
export function checkImage(bytes: Uint8Array, declared: string | null, where: string): string {
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw invalid(`${where}: image exceeds ${MAX_IMAGE_BYTES} bytes`);
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header = imageHeader(buf);
  if (!header || !header.width || !header.height) throw invalid(`${where}: not a PNG, JPEG, GIF or WebP image`);
  if (declared && declared !== header.mimeType) {
    throw invalid(`${where}: the image data is ${header.mimeType}, not ${declared}`);
  }
  if (!imageIntact(buf, header.mimeType)) throw invalid(`${where}: the image is truncated or malformed`);
  return header.mimeType;
}

/**
 * Fetches a URL image as Anthropic does on its side: https only, through the runtime's SSRF guard (checked again on
 * each of at most `FILE_LIMITS.urlRedirects` redirects), 15 s, at most 5 MB read.
 */
export async function fetchImageUrl(
  rawUrl: string,
  env: WebhookUrlEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array> {
  const guard = (u: string) => {
    try {
      return assertSafeWebhookUrl(u, env);
    } catch (err) {
      throw invalid(`Image URL refused: ${(err as Error).message.replace(/^Webhook URL/, "the URL")}`);
    }
  };
  let url = guard(rawUrl);
  const signal = AbortSignal.timeout(URL_FETCH_MS);
  for (let hop = 0; ; hop++) {
    let res: Response;
    try {
      res = await fetchImpl(url.toString(), { redirect: "manual", signal, headers: { accept: "image/*" } });
    } catch {
      throw invalid(`Could not fetch the image at ${url.origin}`);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!loc || hop >= FILE_LIMITS.urlRedirects) throw invalid(`The image URL redirected too many times`);
      url = guard(new URL(loc, url).toString());
      continue;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw invalid(`Could not fetch the image at ${url.origin}: HTTP ${res.status}`);
    }
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
      await res.body.cancel().catch(() => {});
      throw invalid(`The image at ${url.origin} exceeds ${MAX_IMAGE_BYTES} bytes`);
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel().catch(() => {});
        throw invalid(`The image at ${url.origin} exceeds ${MAX_IMAGE_BYTES} bytes`);
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  }
}

const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

/** One image ready to attach: the Files API id it is stored under, its bytes and type. */
export interface StoredImage {
  fileId: string;
  bytes: Uint8Array;
  mimeType: string;
}

/**
 * Writes the images to the session lineage's upload ref and returns them as run attachments. The ref is created
 * from the workspace branch the first time. Both facades use it.
 */
export async function attachImages(
  cfs: CamelFsClient,
  repo: { lineage: string; branch: string },
  images: StoredImage[],
  eventLabel: string,
  /** Where the images go (the OpenAI facade keeps its own ref and prefix); Managed Agents' by default. */
  where: { ref: string; pathPrefix: string; author: string; message: string } = {
    ref: UPLOAD_REF,
    pathPrefix: UPLOAD_PATH_PREFIX,
    author: "anthropic-compat",
    message: `user.message images (${eventLabel})`,
  },
): Promise<RunFile[]> {
  if (images.length === 0) return [];
  const { refs } = await cfs.listRefs(repo.lineage, where.ref);
  if (!refs.some((r) => r.name === where.ref)) {
    const branch = (await cfs.listRefs(repo.lineage, repo.branch)).refs.find((r) => r.name === repo.branch);
    if (!branch) throw new CompatError(500, "api_error", "The session's workspace has no branch to attach images to");
    await cfs.updateRef(repo.lineage, { ref: where.ref, commit: branch.commit });
  }
  const puts = images.map((img) => ({
    path: `${where.pathPrefix}${img.fileId}.${EXT[img.mimeType] ?? "img"}`,
    base64: Buffer.from(img.bytes.buffer, img.bytes.byteOffset, img.bytes.byteLength).toString("base64"),
  }));
  const out = await cfs.write(repo.lineage, {
    ref: where.ref,
    author: where.author,
    message: where.message,
    puts,
  });
  return images.map((img, i) => ({ path: puts[i]!.path, commit: out.commit, contentType: img.mimeType }));
}
