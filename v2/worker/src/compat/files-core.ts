/**
 * Shared R2-backed file helpers and MIME map for Anthropic/OpenAI Files facades and importers.
 */
import { abuseMeteredBucket } from "../abuse-storage.ts";
import type { Env } from "../types.ts";

export type CompatTenant<Put = unknown> = {
  compatGet(namespace: string, id: string): Promise<Record<string, unknown> | null>;
  compatGetMany?(namespace: string, ids: string[]): Promise<Array<Record<string, unknown> | null>>;
  compatPut(namespace: string, id: string, doc: Record<string, unknown>, parent?: string | null, opts?: { ifAbsent?: boolean; createdAt?: number }): Promise<Put>;
  compatDelete(namespace: string, id: string): Promise<boolean>;
};

export const MIME_BY_EXT: Record<string, string> = {
  txt: "text/plain", md: "text/markdown", csv: "text/csv", tsv: "text/tab-separated-values", json: "application/json",
  jsonl: "application/jsonl", html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", ts: "text/plain",
  py: "text/x-python", xml: "application/xml", yaml: "application/yaml", yml: "application/yaml", log: "text/plain",
  sql: "text/plain", pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", svg: "image/svg+xml", zip: "application/zip", gz: "application/gzip", tar: "application/x-tar",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export const mimeFor = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return (dot > 0 && MIME_BY_EXT[name.slice(dot + 1).toLowerCase()]) || "application/octet-stream";
};

export const r2Bucket = (env: Env, tenantId: string, onMissing: () => Error): R2Bucket => {
  if (!env.MEDIA_BUCKET) throw onMissing();
  return abuseMeteredBucket(env, tenantId, env.MEDIA_BUCKET);
};

/** Write bytes to R2, deleting the object if recording its metadata fails. */
export async function putR2File<T>(r2: R2Bucket, key: string, bytes: Uint8Array, mimeType: string, writeDoc: () => Promise<T>): Promise<T> {
  await r2.put(key, bytes, { httpMetadata: { contentType: mimeType } });
  try { return await writeDoc(); } catch (err) { await r2.delete(key).catch(() => {}); throw err; }
}

export async function getR2Object(r2: R2Bucket, key: string, onMissing: () => Error): Promise<R2ObjectBody> {
  const obj = await r2.get(key);
  if (!obj) throw onMissing();
  return obj;
}

export const readR2Bytes = async (r2: R2Bucket, key: string, onMissing: () => Error): Promise<Uint8Array> =>
  new Uint8Array(await (await getR2Object(r2, key, onMissing)).arrayBuffer());

export function parseExpiresIn(raw: unknown, min: number, max: number, onInvalid: () => Error): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw onInvalid();
  return n;
}
