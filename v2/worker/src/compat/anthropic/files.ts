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
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { abuseMeteredBucket } from "../../abuse-storage.ts";
import { CamelFsClient } from "../../camelfs.ts";
import { sha256Hex } from "../../crypto.ts";
import type { Env } from "../../types.ts";
import { CompatError, compatIO, compatSync, invalid, notFound, runCompat } from "./errors.ts";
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

type Tenant = {
  compatGet(namespace: string, id: string): Promise<Record<string, unknown> | null>;
  compatPut(
    namespace: string,
    id: string,
    doc: Record<string, unknown>,
    parent?: string | null,
    opts?: { ifAbsent?: boolean },
  ): Promise<unknown>;
  compatDelete(namespace: string, id: string): Promise<boolean>;
};

function bucket(env: Env, tenantId: string): R2Bucket {
  if (!env.MEDIA_BUCKET) throw new CompatError(503, "api_error", "File storage is not configured on this deployment (MEDIA_BUCKET)");
  return abuseMeteredBucket(env, tenantId, env.MEDIA_BUCKET);
}

const fileKey = (tenantId: string, fileId: string) => `cma-files/${tenantId}/${fileId}`;
const isFilename = Schema.is(Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(255),
  Schema.makeFilter((name: string) => !/[<>:"|?*\\/\u0000-\u001f]/.test(name)),
));
const isExpiresIn = Schema.is(Schema.Int.check(Schema.isBetween({ minimum: MIN_EXPIRES_S, maximum: MAX_EXPIRES_S })));

/** Anthropic's filename rule: 1-255 characters, none of `< > : " | ? * \ /` or control characters. */
export function validateFilename(name: unknown): string {
  if (!isFilename(name)) {
    throw invalid("Invalid file name: 1-255 characters, without < > : \" | ? * \\ / or control characters");
  }
  return name;
}

export function parseExpiresIn(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = Number(raw);
  if (!isExpiresIn(n)) {
    throw invalid(`expires_in_seconds must be an integer from ${MIN_EXPIRES_S} to ${MAX_EXPIRES_S}`);
  }
  return n;
}

export function isExpired(file: Json, now = Date.now()): boolean {
  return typeof file.expires_at === "string" && Date.parse(file.expires_at) <= now;
}

interface FileInput { bytes: Uint8Array; filename: string; mimeType: string; scopeSessionId?: string; expiresInS?: number | null }

/** Stores a file and returns its metadata (the Files API object). */
export const putFileEffect = Effect.fn("AnthropicFiles.putFile")(function*(
  env: Env,
  tenant: Tenant,
  tenantId: string,
  input: FileInput,
) {
  if (input.bytes.byteLength > MAX_FILE_BYTES) {
    return yield* Effect.fail(new CompatError(413, "request_too_large", `File exceeds ${MAX_FILE_BYTES} bytes`));
  }
  const id = newId("file");
  const now = Date.now();
  const storage = yield* compatSync(() => bucket(env, tenantId));
  const key = fileKey(tenantId, id);
  yield* compatIO(() => storage.put(key, input.bytes, { httpMetadata: { contentType: input.mimeType } }));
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
  yield* compatIO(() => tenant.compatPut(NS_FILE, id, { file }, input.scopeSessionId ?? null)).pipe(
    Effect.onError(() => compatIO(() => storage.delete(key)).pipe(Effect.ignore)),
  );
  return file;
}, Effect.uninterruptible);

export function putFile(env: Env, tenant: Tenant, tenantId: string, input: FileInput): Promise<Json> {
  return runCompat(putFileEffect(env, tenant, tenantId, input));
}

/** A file's metadata, or Anthropic's not-found error (`File \`file_…\` not found.`). */
export const loadFileEffect = Effect.fn("AnthropicFiles.loadFile")(function*(tenant: Pick<Tenant, "compatGet">, id: string) {
  const doc = /^file_[A-Za-z0-9_-]{1,128}$/.test(id) ? (yield* compatIO(() => tenant.compatGet(NS_FILE, id))) as FileDoc | null : null;
  if (!doc) return yield* Effect.fail(new CompatError(404, "not_found_error", `File \`${id.slice(0, 128)}\` not found.`));
  return doc.file;
});

export function loadFile(tenant: Pick<Tenant, "compatGet">, id: string): Promise<Json> {
  return runCompat(loadFileEffect(tenant, id));
}

/**
 * The bytes of a file that is not expired (an expired one reads as not found, as at Anthropic): an upload's from R2, a
 * session output's or a mounted copy's from the workspace commit they were made at.
 */
export const readFileBytesEffect = Effect.fn("AnthropicFiles.readFileBytes")(function*(env: Env, tenant: Pick<Tenant, "compatGet">, tenantId: string, id: string) {
  const file = yield* loadFileEffect(tenant, id);
  if (isExpired(file)) return yield* Effect.fail(new CompatError(404, "not_found_error", `File \`${id}\` has expired.`));
  const doc = (yield* compatIO(() => tenant.compatGet(NS_FILE, String(file.id)))) as FileDoc | null;
  const committed = doc?.output ?? doc?.mounted;
  if (committed) return { file, bytes: yield* readCommittedBytes(env, tenantId, file, committed) };
  const obj = yield* compatIO(() => bucket(env, tenantId).get(fileKey(tenantId, id)));
  if (!obj) return yield* Effect.fail(notFound("File content", id));
  return { file, bytes: new Uint8Array(yield* compatIO(() => obj.arrayBuffer())) };
});

export function readFileBytes(env: Env, tenant: Pick<Tenant, "compatGet">, tenantId: string, id: string): Promise<{ file: Json; bytes: Uint8Array }> {
  return runCompat(readFileBytesEffect(env, tenant, tenantId, id));
}

export const deleteFileEffect = Effect.fn("AnthropicFiles.deleteFile")(function*(env: Env, tenant: Tenant, tenantId: string, id: string) {
  yield* loadFileEffect(tenant, id);
  const doc = (yield* compatIO(() => tenant.compatGet(NS_FILE, id))) as FileDoc | null;
  if (doc?.output) {
    // The bytes are the workspace's; deleting the file only unpublishes it, for good.
    yield* compatIO(() => tenant.compatPut(NS_FILE_DELETED, id, { deleted_at: new Date().toISOString() }));
  } else if (!doc?.mounted) {
    yield* compatIO(() => bucket(env, tenantId).delete(fileKey(tenantId, id)));
  }
  yield* compatIO(() => tenant.compatDelete(NS_FILE, id));
}, Effect.uninterruptible);

const MIME_BY_EXT: Record<string, string> = {
  txt: "text/plain", md: "text/markdown", csv: "text/csv", tsv: "text/tab-separated-values", json: "application/json",
  html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", ts: "text/plain", py: "text/x-python",
  xml: "application/xml", yaml: "application/yaml", yml: "application/yaml", log: "text/plain", sql: "text/plain",
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  svg: "image/svg+xml", zip: "application/zip", gz: "application/gzip", tar: "application/x-tar",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function mimeFor(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return (dot > 0 && MIME_BY_EXT[filename.slice(dot + 1).toLowerCase()]) || "application/octet-stream";
}

const outputFileId = Effect.fn("AnthropicFiles.outputFileId")(function*(sessionId: string, path: string, hash: string) {
  const digest = yield* compatIO(() => sha256Hex(`${sessionId}\n${path}\n${hash}`));
  return `file_${digest.slice(0, 24)}`;
});

/**
 * Publishes the files committed under the session workspace's `mnt/session/outputs/` (subdirectories included) as
 * Files API files scoped to the session. Only committed bytes are published, at the branch head: a file appears once
 * the command or tool that wrote it has committed, which bash and the file tools do as they finish. Idempotent: a
 * version already published (or deleted by the client) is left alone.
 */
export const publishSessionOutputsEffect = Effect.fn("AnthropicFiles.publishSessionOutputs")(function*(
  env: Env,
  tenant: Tenant,
  tenantId: string,
  sessionId: string,
  repo: { lineage: string; branch: string },
) {
  const cfs = new CamelFsClient(env, tenantId);
  const head = (yield* compatIO(() => cfs.history(repo.lineage, { ref: repo.branch, limit: 1 }))).commits[0]?.commit;
  if (!head) return;
  // At the commit, not the branch: a ref with a running VM lists the live (uncommitted) workspace.
  const listed = yield* compatIO(() => cfs.ls(repo.lineage, { at: head, path: OUTPUTS_REPO_DIR, recursive: true }));
  const files = listed.entries
    .filter((e) => e.type === "file" && e.path.startsWith(`${OUTPUTS_REPO_DIR}/`))
    .sort((a, b) => a.path.localeCompare(b.path));
  if (files.length > MAX_SESSION_OUTPUTS) {
    return yield* Effect.fail(new CompatError(
      413,
      "request_too_large",
      `The session has ${files.length} files in /mnt/session/outputs/; at most ${MAX_SESSION_OUTPUTS} can be published`,
    ));
  }
  for (const entry of files) {
    const id = yield* outputFileId(sessionId, entry.path, entry.hash);
    if (yield* compatIO(() => tenant.compatGet(NS_FILE_DELETED, id))) continue;
    const filename = entry.path.slice(entry.path.lastIndexOf("/") + 1);
    const doc: FileDoc = {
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
    };
    yield* compatIO(() => tenant.compatPut(NS_FILE, id, doc, sessionId, { ifAbsent: true }));
  }
});

export function publishSessionOutputs(env: Env, tenant: Tenant, tenantId: string, sessionId: string, repo: { lineage: string; branch: string }): Promise<void> {
  return runCompat(publishSessionOutputsEffect(env, tenant, tenantId, sessionId, repo));
}

/**
 * A session's copy of a file mounted into it (`resources`): a new session-scoped file with its own id, the uploaded
 * file's name, type and size, not downloadable, its bytes read from the commit that mounted it.
 */
export const putMountedCopyEffect = Effect.fn("AnthropicFiles.putMountedCopy")(function*(tenant: Tenant, sessionId: string, original: Json, source: CommittedSource) {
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
  yield* compatIO(() => tenant.compatPut(NS_FILE, id, { file, mounted: source } satisfies FileDoc, sessionId));
  return file;
});

export function putMountedCopy(tenant: Tenant, sessionId: string, original: Json, source: CommittedSource): Promise<Json> {
  return runCompat(putMountedCopyEffect(tenant, sessionId, original, source));
}

/** The bytes of a published session output, read from the commit it was published at. */
export const readOutputBytesEffect = Effect.fn("AnthropicFiles.readOutputBytes")(function*(env: Env, tenantId: string, doc: FileDoc) {
  return yield* readCommittedBytes(env, tenantId, doc.file, doc.output!);
});

const readCommittedBytes = Effect.fn("AnthropicFiles.readCommittedBytes")(function*(env: Env, tenantId: string, file: Json, src: CommittedSource) {
  const size = Number(file.size_bytes);
  if (size > MAX_FILE_BYTES) {
    return yield* Effect.fail(new CompatError(413, "request_too_large", `File \`${String(file.id)}\` is ${size} bytes; downloads here are at most ${MAX_FILE_BYTES}`));
  }
  const read = yield* compatIO(() => new CamelFsClient(env, tenantId).read(src.lineage, { at: src.commit, path: src.path, limit: size + 1 }));
  const bytes = read.base64 !== null && read.base64 !== undefined
    ? Uint8Array.from(atob(read.base64), (ch) => ch.charCodeAt(0))
    : new TextEncoder().encode(read.content ?? "");
  if (bytes.byteLength !== size) {
    return yield* Effect.fail(new CompatError(500, "api_error", `File \`${String(file.id)}\`: read ${bytes.byteLength} bytes at ${src.commit}, expected ${size}`));
  }
  return bytes;
});
