/**
 * The OpenAI Files API (`/openai/v1/files`) as the Agents API uses it: upload, retrieve, list, delete and download.
 * Stored as the Managed Agents facade stores its files (`compat/anthropic/files.ts`): the bytes in the media R2
 * bucket (`MEDIA_BUCKET`, metered like every tenant upload), the `File` object as a facade document (`oai.file`) in the
 * tenant's own TenantDO, so another tenant cannot name it.
 *
 * A file is used by `file_id`:
 * - `input_image` (session `input`, `agent.session.input.message`, and function tool outputs): the image the model sees;
 * - `environment.files` of type `file_id`: copied into the session's workspace before its first turn.
 *
 * Purposes: `user_data`, `vision` and `assistants` (the ones an agent can read). `batch`, `fine-tune` and `evals` are
 * a 400: camelRun has no Batch, Fine-tuning or Evals API, and a file stored for them could never be used. As at
 * OpenAI, a `user_data` file cannot be downloaded (`fileContent`).
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { abuseMeteredBucket } from "../../abuse-storage.ts";
import type { Env } from "../../types.ts";
import { invalid, OpenAICompatError, openAIError, unsupported } from "./errors.ts";
import type { Json } from "./mapping.ts";

export const NS_FILE = "oai.file";
/**
 * The largest file `POST /files` takes. OpenAI takes 512 MB, and the Agents API copies at most 50 MiB per file into an
 * environment. camelRun buffers an upload in Worker memory, and an environment copy goes to the workspace's lineage in
 * one write whose base64 (4/3 of the bytes) must fit one Durable Object RPC message (32 MiB): 20 MiB keeps it there.
 */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** `expires_after.seconds` bounds (OpenAI: one hour to 30 days). */
const MIN_EXPIRES_S = 3_600;
const MAX_EXPIRES_S = 2_592_000;
/** The purposes a file can be uploaded with here. */
export const USABLE_PURPOSES = new Set(["user_data", "vision", "assistants"]);
/** OpenAI's other upload purposes: a 400 that says why. */
const OTHER_PURPOSES = new Set(["batch", "fine-tune", "evals"]);
const FILE_ID_RE = /^file-[A-Za-z0-9_-]{1,128}$/;

export interface OpenAIFileDoc extends Json {
  file: Json;
  mime_type: string;
}

const decodeFileDoc = Schema.decodeUnknownOption(Schema.Struct({
  file: Schema.Record(Schema.String, Schema.Unknown),
  mime_type: Schema.optionalKey(Schema.String),
}));

const fileIo = <A>(op: () => Promise<A>) => Effect.tryPromise({ try: op, catch: (err) => err });

type Tenant = {
  compatGet(namespace: string, id: string): Promise<Record<string, unknown> | null>;
  compatPut(
    namespace: string,
    id: string,
    doc: Record<string, unknown>,
    parent?: string | null,
    opts?: { ifAbsent?: boolean; createdAt?: number },
  ): Promise<{ written: boolean }>;
  compatDelete(namespace: string, id: string): Promise<boolean>;
};

function bucket(env: Env, tenantId: string): R2Bucket {
  if (!env.MEDIA_BUCKET) throw new OpenAICompatError(503, "server_error", "File storage is not configured on this deployment (MEDIA_BUCKET).", "storage_unavailable");
  return abuseMeteredBucket(env, tenantId, env.MEDIA_BUCKET);
}

const objectKey = (tenantId: string, fileId: string) => `oai-files/${tenantId}/${fileId}`;

const BASE62 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** An id in OpenAI's form: `file-` and 22 base62 characters. */
export function newFileId(): string {
  const buf = new Uint8Array(22);
  crypto.getRandomValues(buf);
  let s = "";
  for (const b of buf) s += BASE62[b % 62];
  return `file-${s}`;
}

/** OpenAI's not-found error for a file. */
export function fileNotFound(id: string): OpenAICompatError {
  return new OpenAICompatError(404, "invalid_request_error", `No such File object: ${id.slice(0, 160)}`, "not_found", "id");
}

/** `purpose` of an upload: one camelRun can use, or a 400. */
export function parsePurpose(raw: unknown): string {
  if (typeof raw !== "string" || !raw) throw invalid("`purpose` is required: user_data, vision or assistants.", "purpose");
  if (OTHER_PURPOSES.has(raw)) {
    throw unsupported(`Files with purpose '${raw}' (camelRun has no Batch, Fine-tuning or Evals API; upload agent inputs as user_data or vision)`, "purpose");
  }
  if (!USABLE_PURPOSES.has(raw)) throw invalid(`'${raw.slice(0, 64)}' is not a valid purpose: use user_data, vision or assistants.`, "purpose");
  return raw;
}

/**
 * `expires_after[anchor]` and `expires_after[seconds]` (multipart fields, as the SDK sends them): null when absent.
 * The anchor is `created_at`; the seconds are 3600..2592000.
 */
export function parseExpiresAfter(anchor: unknown, seconds: unknown): number | null {
  const absent = (v: unknown) => v === undefined || v === null || v === "";
  if (absent(anchor) && absent(seconds)) return null;
  if (anchor !== "created_at") throw invalid("`expires_after.anchor` must be created_at.", "expires_after.anchor");
  const n = Number(seconds);
  if (absent(seconds) || !Number.isInteger(n) || n < MIN_EXPIRES_S || n > MAX_EXPIRES_S) {
    throw invalid(`\`expires_after.seconds\` must be an integer from ${MIN_EXPIRES_S} to ${MAX_EXPIRES_S}.`, "expires_after.seconds");
  }
  return n;
}

/** A filename OpenAI would keep: 1-255 characters, no path separators or control characters. */
export function parseFilename(raw: unknown): string {
  const name = typeof raw === "string" ? raw : "";
  if (name.length < 1 || name.length > 255 || /[\\/\u0000-\u001f\u007f]/.test(name)) {
    throw invalid("The file needs a name of 1-255 characters, without slashes or control characters.", "file");
  }
  return name;
}

export function isExpired(file: Json, nowSec = Math.floor(Date.now() / 1000)): boolean {
  return typeof file.expires_at === "number" && file.expires_at <= nowSec;
}

type FileUpload = { bytes: Uint8Array; filename: string; purpose: string; mimeType: string; expiresInS?: number | null; id?: string; createdAtSec?: number };

/** Stores a file and returns its `File` object. `id` and `createdAtSec` are the importer's (the original ones). */
export function putFile(
  env: Env, tenant: Tenant, tenantId: string, input: FileUpload,
): Promise<{ file: Json; written: boolean }> {
  return Effect.runPromise(putFileEffect(env, tenant, tenantId, input));
}

const putFileEffect = Effect.fn("OpenAIFile.put")(function*(
  env: Env,
  tenant: Tenant,
  tenantId: string,
  input: FileUpload,
) {
  if (input.bytes.byteLength > MAX_FILE_BYTES) return yield* Effect.fail(tooLarge());
  const id = input.id ?? newFileId();
  const nowMs = yield* Clock.currentTimeMillis;
  const created = input.createdAtSec ?? Math.floor(nowMs / 1000);
  const file: Json = {
    id,
    object: "file",
    bytes: input.bytes.byteLength,
    created_at: created,
    expires_at: input.expiresInS ? created + input.expiresInS : null,
    filename: input.filename,
    purpose: input.purpose,
    status: "processed",
    status_details: null,
  };
  const r2 = bucket(env, tenantId);
  yield* fileIo(() => r2.put(objectKey(tenantId, id), input.bytes, { httpMetadata: { contentType: input.mimeType } }));
  // The purpose is the document's parent, so `GET /files?purpose=` is one indexed page. The list order is the upload
  // time in milliseconds (files uploaded in the same second list in upload order); an imported file keeps its own.
  const { written } = yield* fileIo(() => tenant.compatPut(NS_FILE, id, { file, mime_type: input.mimeType }, input.purpose, {
    ifAbsent: input.id !== undefined,
    createdAt: input.createdAtSec !== undefined ? created * 1000 : nowMs,
  })).pipe(Effect.onError(() => Effect.ignore(fileIo(() => r2.delete(objectKey(tenantId, id))))));
  return { file, written };
});

export function tooLarge(): OpenAICompatError {
  return new OpenAICompatError(413, "invalid_request_error", `The file exceeds camelRun's limit of ${MAX_FILE_BYTES} bytes.`, "file_too_large", "file");
}

/** A file's document (its `File` object and stored type); an expired or unknown one is OpenAI's not-found error. */
export function loadFile(tenant: Tenant, id: string): Promise<OpenAIFileDoc> {
  return Effect.runPromise(loadFileEffect(tenant, id));
}

export const loadFileEffect = Effect.fn("OpenAIFile.load")(function*(tenant: Tenant, id: string) {
  if (!FILE_ID_RE.test(id)) return yield* Effect.fail(fileNotFound(id));
  const doc = yield* fileIo(() => tenant.compatGet(NS_FILE, id));
  const decoded = decodeFileDoc(doc);
  if (Option.isNone(decoded)) return yield* Effect.fail(fileNotFound(id));
  const now = yield* Clock.currentTimeMillis;
  if (isExpired(decoded.value.file, Math.floor(now / 1000))) return yield* Effect.fail(fileNotFound(id));
  return { ...doc, file: decoded.value.file, mime_type: decoded.value.mime_type ?? "" };
});

/** A file's bytes. `param` names where the id came from, for the 404. */
export function readFileBytes(env: Env, tenant: Tenant, tenantId: string, id: string, param?: string): Promise<{ doc: OpenAIFileDoc; bytes: Uint8Array }> {
  return Effect.runPromise(readFileBytesEffect(env, tenant, tenantId, id, param));
}

const readFileBytesEffect = Effect.fn("OpenAIFile.readBytes")(function*(env: Env, tenant: Tenant, tenantId: string, id: string, param?: string) {
  const doc = yield* loadFileEffect(tenant, id).pipe(Effect.mapError((err) =>
    param && err instanceof OpenAICompatError && err.status === 404
      ? new OpenAICompatError(404, "invalid_request_error", err.message, "not_found", param)
      : err,
  ));
  const r2 = bucket(env, tenantId);
  const obj = yield* fileIo(() => r2.get(objectKey(tenantId, id)));
  if (!obj) return yield* Effect.fail(fileNotFound(id));
  const bytes = yield* fileIo(() => obj.arrayBuffer());
  return { doc, bytes: new Uint8Array(bytes) };
});

/**
 * Purposes whose files OpenAI does not let be downloaded: `GET /files/{id}/content` of a `user_data` file is OpenAI's
 * `400 invalid_request_error` "Not allowed to download files of purpose: user_data" (`code` and `param` null), seen
 * live on 2026-12-03. The file still works as an agent input; other purposes and session artifacts download.
 */
const NOT_DOWNLOADABLE_PURPOSES = new Set(["user_data"]);

/** The bytes as a download (`GET /files/{id}/content`). */
export function fileContent(env: Env, tenant: Tenant, tenantId: string, id: string): Promise<Response> {
  return Effect.runPromise(fileContentEffect(env, tenant, tenantId, id));
}

const fileContentEffect = Effect.fn("OpenAIFile.content")(function*(env: Env, tenant: Tenant, tenantId: string, id: string) {
  const doc = yield* loadFileEffect(tenant, id);
  const purpose = String(doc.file.purpose);
  if (NOT_DOWNLOADABLE_PURPOSES.has(purpose)) {
    return yield* Effect.fail(openAIError(400, "invalid_request_error", `Not allowed to download files of purpose: ${purpose}`));
  }
  const r2 = bucket(env, tenantId);
  const obj = yield* fileIo(() => r2.get(objectKey(tenantId, id)));
  if (!obj) return yield* Effect.fail(fileNotFound(id));
  return new Response(obj.body, {
    headers: {
      "content-type": doc.mime_type || "application/octet-stream",
      "content-length": String(obj.size),
      "content-disposition": `attachment; filename="${String(doc.file.filename).replace(/["\\\r\n]/g, "_")}"`,
    },
  });
});

/** Deletes a file (an expired one is already not found). */
export function deleteFile(env: Env, tenant: Tenant, tenantId: string, id: string): Promise<Json> {
  return Effect.runPromise(deleteFileEffect(env, tenant, tenantId, id));
}

const deleteFileEffect = Effect.fn("OpenAIFile.delete")(function*(env: Env, tenant: Tenant, tenantId: string, id: string) {
  yield* loadFileEffect(tenant, id);
  yield* fileIo(() => tenant.compatDelete(NS_FILE, id));
  const r2 = bucket(env, tenantId);
  yield* fileIo(() => r2.delete(objectKey(tenantId, id)));
  return { id, object: "file", deleted: true };
});
