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
 *
 * Session inputs: mounting a file into a session makes a session-scoped copy with its own id, as Managed Agents does
 * ("A new `file_id` is created that references the instance of the file in the session"): the resource carries the
 * copy's id, and the session's file list shows it, `downloadable: false`, under the uploaded file's name
 * (`putMountedCopy`). Its bytes are the mounted file in the session workspace at the commit that mounted it.
 *
 * Session outputs: files the agent writes to `/mnt/session/outputs/` (the workspace's `mnt/session/outputs/`, see
 * `workspace.ts`) become Files API files scoped to the session, `downloadable: true`, when the session's files are
 * listed (`publishSessionOutputs`). Each is a snapshot of one committed version: its id is derived from the session,
 * the path and the content hash, and its bytes are read from that commit, so an id always downloads the bytes it was
 * published with. Writing the path again publishes a new file next to the old one, as Files API files are immutable.
 */
import { CamelFsClient } from "../../camelfs.ts";
import type { Env } from "../../types.ts";
import { mimeFor, parseExpiresIn as parseExpiresInRange, putR2File, r2Bucket, readR2Bytes, type CompatTenant } from "../files-core.ts";
import { CompatError, invalid, notFound } from "./errors.ts";
import { newId, type Json } from "./mapping.ts";

export const NS_FILE = "cma.file";
/** Session outputs the client deleted: never published again, though the file is still in the workspace. */
const NS_FILE_DELETED = "cma.file_deleted";
/** Where `/mnt/session/outputs/` is in the session's workspace repository. */
export const OUTPUTS_REPO_DIR = "mnt/session/outputs";
/** Anthropic's limit of files per session, applied to the outputs one listing publishes. */
const MAX_SESSION_OUTPUTS = 500;
/** The largest file `POST /v1/files` takes (Anthropic: 500 MB). */
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MIN_EXPIRES_S = 3_600;
const MAX_EXPIRES_S = 7_776_000;

export interface FileDoc extends Json {
  file: Json;
  /** A session output: the committed version its bytes are read from. */
  output?: OutputSource;
  /** A session's copy of a mounted file: the committed mount its bytes are read from. */
  mounted?: CommittedSource;
}

/** A file in a workspace repository at one commit. */
interface CommittedSource extends Json {
  lineage: string;
  commit: string;
  path: string;
}

interface OutputSource extends CommittedSource {
  hash: string;
}

type Tenant = CompatTenant;

const bucket = (env: Env, tenantId: string): R2Bucket =>
  r2Bucket(env, tenantId, () => new CompatError(503, "api_error", "File storage is not configured on this deployment (MEDIA_BUCKET)"));

const fileKey = (tenantId: string, fileId: string) => `cma-files/${tenantId}/${fileId}`;

/** Anthropic's filename rule: 1-255 characters, none of `< > : " | ? * \ /` or control characters. */
export function validateFilename(name: unknown): string {
  if (typeof name !== "string" || name.length < 1 || name.length > 255 || /[<>:"|?*\\/\u0000-\u001f]/.test(name)) {
    throw invalid("Invalid file name: 1-255 characters, without < > : \" | ? * \\ / or control characters");
  }
  return name;
}

export function parseExpiresIn(raw: unknown): number | null {
  return parseExpiresInRange(raw, MIN_EXPIRES_S, MAX_EXPIRES_S, () =>
    invalid(`expires_in_seconds must be an integer from ${MIN_EXPIRES_S} to ${MAX_EXPIRES_S}`),
  );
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
  await putR2File(bucket(env, tenantId), fileKey(tenantId, id), input.bytes, input.mimeType, () =>
    tenant.compatPut(NS_FILE, id, { file }, input.scopeSessionId ?? null),
  );
  return file;
}

async function loadFileDoc(tenant: Tenant, id: string): Promise<FileDoc> {
  const doc = /^file_[A-Za-z0-9_-]{1,128}$/.test(id) ? ((await tenant.compatGet(NS_FILE, id)) as FileDoc | null) : null;
  if (!doc) throw new CompatError(404, "not_found_error", `File \`${id.slice(0, 128)}\` not found.`);
  return doc;
}

/** A file's metadata, or Anthropic's not-found error (`File \`file_…\` not found.`). */
export async function loadFile(tenant: Tenant, id: string): Promise<Json> {
  return (await loadFileDoc(tenant, id)).file;
}

/**
 * The bytes of a file that is not expired (an expired one reads as not found, as at Anthropic): an upload's from R2, a
 * session output's or a mounted copy's from the workspace commit they were made at.
 */
export async function readFileBytes(env: Env, tenant: Tenant, tenantId: string, id: string): Promise<{ file: Json; bytes: Uint8Array }> {
  const doc = await loadFileDoc(tenant, id);
  const { file } = doc;
  if (isExpired(file)) throw new CompatError(404, "not_found_error", `File \`${id}\` has expired.`);
  const committed = doc.output ?? doc.mounted;
  if (committed) return { file, bytes: await readCommittedBytes(env, tenantId, file, committed) };
  const bytes = await readR2Bytes(bucket(env, tenantId), fileKey(tenantId, id), () => notFound("File content", id));
  return { file, bytes };
}

export async function deleteFile(env: Env, tenant: Tenant, tenantId: string, id: string): Promise<void> {
  const doc = await loadFileDoc(tenant, id);
  if (doc.output) {
    // The bytes are the workspace's; deleting the file only unpublishes it, for good.
    await tenant.compatPut(NS_FILE_DELETED, id, { deleted_at: new Date().toISOString() });
  } else if (!doc.mounted) {
    await bucket(env, tenantId).delete(fileKey(tenantId, id));
  }
  await tenant.compatDelete(NS_FILE, id);
}

async function outputFileId(sessionId: string, path: string, hash: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${sessionId}\n${path}\n${hash}`)));
  return `file_${[...digest.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Publishes the files committed under the session workspace's `mnt/session/outputs/` (subdirectories included) as
 * Files API files scoped to the session. Only committed bytes are published, at the branch head: a file appears once
 * the command or tool that wrote it has committed, which bash and the file tools do as they finish. Idempotent: a
 * version already published (or deleted by the client) is left alone.
 */
export async function publishSessionOutputs(
  env: Env,
  tenant: Tenant,
  tenantId: string,
  sessionId: string,
  repo: { lineage: string; branch: string },
): Promise<void> {
  const cfs = new CamelFsClient(env, tenantId);
  const head = (await cfs.history(repo.lineage, { ref: repo.branch, limit: 1 })).commits[0]?.commit;
  if (!head) return;
  // At the commit, not the branch: a ref with a running VM lists the live (uncommitted) workspace.
  const listed = await cfs.ls(repo.lineage, { at: head, path: OUTPUTS_REPO_DIR, recursive: true });
  const files = listed.entries
    .filter((e) => e.type === "file" && e.path.startsWith(`${OUTPUTS_REPO_DIR}/`))
    .sort((a, b) => a.path.localeCompare(b.path));
  if (files.length > MAX_SESSION_OUTPUTS) {
    throw new CompatError(
      413,
      "request_too_large",
      `The session has ${files.length} files in /mnt/session/outputs/; at most ${MAX_SESSION_OUTPUTS} can be published`,
    );
  }
  if (files.length === 0) return;
  const ids = await Promise.all(files.map((entry) => outputFileId(sessionId, entry.path, entry.hash)));
  const deleted =
    typeof tenant.compatGetMany === "function"
      ? await tenant.compatGetMany(NS_FILE_DELETED, ids)
      : await Promise.all(ids.map((id) => tenant.compatGet(NS_FILE_DELETED, id)));
  const toPut: Array<{ id: string; doc: FileDoc }> = [];
  for (let i = 0; i < files.length; i++) {
    if (deleted[i]) continue;
    const entry = files[i]!;
    const id = ids[i]!;
    const filename = entry.path.slice(entry.path.lastIndexOf("/") + 1);
    toPut.push({
      id,
      doc: {
        file: {
          id,
          type: "file",
          created_at: new Date().toISOString(),
          downloadable: true,
          expires_at: null,
          filename,
          mime_type: mimeFor(filename),
          scope: { id: sessionId, type: "session" },
          size_bytes: entry.size,
        },
        output: { lineage: repo.lineage, commit: listed.commit, path: entry.path, hash: entry.hash },
      },
    });
  }
  for (let i = 0; i < toPut.length; i += 16) {
    await Promise.all(toPut.slice(i, i + 16).map((item) => tenant.compatPut(NS_FILE, item.id, item.doc, sessionId, { ifAbsent: true })));
  }
}

/**
 * A session's copy of a file mounted into it (`resources`): a new session-scoped file with its own id, the uploaded
 * file's name, type and size, not downloadable, its bytes read from the commit that mounted it.
 */
export async function putMountedCopy(tenant: Tenant, sessionId: string, original: Json, source: CommittedSource): Promise<Json> {
  const id = newId("file");
  const file: Json = {
    id,
    type: "file",
    created_at: new Date().toISOString(),
    downloadable: false,
    expires_at: null,
    filename: original.filename,
    mime_type: original.mime_type,
    scope: { id: sessionId, type: "session" },
    size_bytes: original.size_bytes,
  };
  await tenant.compatPut(NS_FILE, id, { file, mounted: source } satisfies FileDoc, sessionId);
  return file;
}

/** The bytes of a published session output, read from the commit it was published at. */
export async function readOutputBytes(env: Env, tenantId: string, doc: FileDoc): Promise<Uint8Array> {
  return readCommittedBytes(env, tenantId, doc.file, doc.output!);
}

async function readCommittedBytes(env: Env, tenantId: string, file: Json, src: CommittedSource): Promise<Uint8Array> {
  const size = Number(file.size_bytes);
  if (size > MAX_FILE_BYTES) {
    throw new CompatError(413, "request_too_large", `File \`${String(file.id)}\` is ${size} bytes; downloads here are at most ${MAX_FILE_BYTES}`);
  }
  const read = await new CamelFsClient(env, tenantId).read(src.lineage, { at: src.commit, path: src.path, limit: size + 1 });
  const bytes = read.base64 !== null && read.base64 !== undefined
    ? Uint8Array.from(atob(read.base64), (ch) => ch.charCodeAt(0))
    : new TextEncoder().encode(read.content ?? "");
  if (bytes.byteLength !== size) {
    throw new CompatError(500, "api_error", `File \`${String(file.id)}\`: read ${bytes.byteLength} bytes at ${src.commit}, expected ${size}`);
  }
  return bytes;
}
