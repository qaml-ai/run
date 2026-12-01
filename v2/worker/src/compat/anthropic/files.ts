/**
 * The Files API (`/v1/files`) over camelRun storage: the bytes in the media R2 bucket (`MEDIA_BUCKET`, metered like
 * every tenant upload), the metadata as a facade document (`cma.file`) in the tenant's own TenantDO.
 *
 * A file is used two ways: mounted into a session as a resource (`resources.ts` copies it into the session's
 * workspace), or referenced by an image block of a `user.message` (`content.ts`). Images a `user.message` sends
 * inline (base64 or URL) are stored here too, scoped to the session (`scope: { type: "session", id }`), so the event
 * list can show them as `{ type: "file", file_id }` sources.
 *
 * As at Anthropic, uploaded files are not downloadable (`downloadable: false`; the content route answers 400).
 */
import { abuseMeteredBucket } from "../../abuse-storage.ts";
import type { Env } from "../../types.ts";
import { CompatError, invalid, notFound } from "./errors.ts";
import { newId, type Json } from "./mapping.ts";

export const NS_FILE = "cma.file";
/** The largest file `POST /v1/files` takes (Anthropic: 500 MB). */
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MIN_EXPIRES_S = 3_600;
const MAX_EXPIRES_S = 7_776_000;

export interface FileDoc extends Json {
  file: Json;
}

type Tenant = {
  compatGet(namespace: string, id: string): Promise<Record<string, unknown> | null>;
  compatPut(namespace: string, id: string, doc: Record<string, unknown>, parent?: string | null): Promise<unknown>;
  compatDelete(namespace: string, id: string): Promise<boolean>;
};

function bucket(env: Env, tenantId: string): R2Bucket {
  if (!env.MEDIA_BUCKET) throw new CompatError(503, "api_error", "File storage is not configured on this deployment (MEDIA_BUCKET)");
  return abuseMeteredBucket(env, tenantId, env.MEDIA_BUCKET);
}

const fileKey = (tenantId: string, fileId: string) => `cma-files/${tenantId}/${fileId}`;

/** Anthropic's filename rule: 1-255 characters, none of `< > : " | ? * \ /` or control characters. */
export function validateFilename(name: unknown): string {
  if (typeof name !== "string" || name.length < 1 || name.length > 255 || /[<>:"|?*\\/\u0000-\u001f]/.test(name)) {
    throw invalid("Invalid file name: 1-255 characters, without < > : \" | ? * \\ / or control characters");
  }
  return name;
}

export function parseExpiresIn(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < MIN_EXPIRES_S || n > MAX_EXPIRES_S) {
    throw invalid(`expires_in_seconds must be an integer from ${MIN_EXPIRES_S} to ${MAX_EXPIRES_S}`);
  }
  return n;
}

export function isExpired(file: Json, now = Date.now()): boolean {
  return typeof file.expires_at === "string" && Date.parse(file.expires_at) <= now;
}

/** Stores a file and returns its metadata (the Files API object). */
export async function putFile(
  env: Env,
  tenant: Tenant,
  tenantId: string,
  input: { bytes: Uint8Array; filename: string; mimeType: string; scopeSessionId?: string; expiresInS?: number | null },
): Promise<Json> {
  if (input.bytes.byteLength > MAX_FILE_BYTES) {
    throw new CompatError(413, "request_too_large", `File exceeds ${MAX_FILE_BYTES} bytes`);
  }
  const id = newId("file");
  const now = Date.now();
  await bucket(env, tenantId).put(fileKey(tenantId, id), input.bytes, { httpMetadata: { contentType: input.mimeType } });
  const file: Json = {
    id,
    type: "file",
    created_at: new Date(now).toISOString(),
    downloadable: false,
    expires_at: input.expiresInS ? new Date(now + input.expiresInS * 1000).toISOString() : null,
    filename: input.filename,
    mime_type: input.mimeType,
    scope: input.scopeSessionId ? { id: input.scopeSessionId, type: "session" } : null,
    size_bytes: input.bytes.byteLength,
  };
  try {
    await tenant.compatPut(NS_FILE, id, { file }, input.scopeSessionId ?? null);
  } catch (err) {
    await bucket(env, tenantId).delete(fileKey(tenantId, id)).catch(() => {});
    throw err;
  }
  return file;
}

/** A file's metadata, or Anthropic's not-found error (`File \`file_…\` not found.`). */
export async function loadFile(tenant: Tenant, id: string): Promise<Json> {
  const doc = /^file_[A-Za-z0-9_-]{1,128}$/.test(id) ? ((await tenant.compatGet(NS_FILE, id)) as FileDoc | null) : null;
  if (!doc) throw new CompatError(404, "not_found_error", `File \`${id.slice(0, 128)}\` not found.`);
  return doc.file;
}

/** The bytes of a file that is not expired (an expired one reads as not found, as at Anthropic). */
export async function readFileBytes(env: Env, tenant: Tenant, tenantId: string, id: string): Promise<{ file: Json; bytes: Uint8Array }> {
  const file = await loadFile(tenant, id);
  if (isExpired(file)) throw new CompatError(404, "not_found_error", `File \`${id}\` has expired.`);
  const obj = await bucket(env, tenantId).get(fileKey(tenantId, id));
  if (!obj) throw notFound("File content", id);
  return { file, bytes: new Uint8Array(await obj.arrayBuffer()) };
}

export async function deleteFile(env: Env, tenant: Tenant, tenantId: string, id: string): Promise<void> {
  await loadFile(tenant, id);
  await bucket(env, tenantId).delete(fileKey(tenantId, id));
  await tenant.compatDelete(NS_FILE, id);
}
