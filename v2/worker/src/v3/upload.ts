import { Buffer } from "node:buffer";
import { getAgentStub } from "../agent/shared.ts";
import { assertRepoWriteSize, REPO_WRITE_JSON_MAX_BYTES } from "../camelfs/write-size.ts";
import { apiError } from "../lib/error-codes.ts";
import { FILE_LIMITS } from "../lib/limits.ts";
import { runFileContentType } from "../run-files.ts";
import { callTenantRpcOrPending } from "../tenant-rpc.ts";
import type { Env } from "../types.ts";

function invalid(): never {
  throw apiError("invalid_attachments", "Provide a filename, exactly one of text or standard base64, and an optional media type");
}

export async function uploadFiles(env: Env, session: string, files: unknown) {
  if (!Array.isArray(files) || !files.length) invalid();
  if (files.length > FILE_LIMITS.attachments) {
    throw apiError("attachment_count", `Upload at most ${FILE_LIMITS.attachments} files`);
  }
  // Validate the whole batch before creating a repository. Separate paths allow repeated basenames.
  const puts = files.map(file => {
    if (!file || typeof file !== "object") invalid();
    const { name, text, base64, contentType } = file;
    if (typeof name !== "string" || !name || name.trim() !== name || name === "." || name === ".."
      || /[\\/\p{Cc}]/u.test(name) || !name.isWellFormed() || Buffer.byteLength(name) > 255) {
      throw apiError("invalid_attachments", "Use a plain filename of at most 255 UTF-8 bytes without directories or control characters");
    }
    if ((text === undefined) === (base64 === undefined) || typeof (text ?? base64) !== "string") invalid();
    const fallback = text === undefined ? "application/octet-stream" : "text/plain";
    const type = runFileContentType().safeParse(contentType === undefined ? fallback : contentType);
    if (!type.success || type.data.length > 255) invalid();
    const path = `uploads/${crypto.randomUUID()}/${name}`;
    if (text !== undefined) {
      if (!text.isWellFormed()) invalid();
      // V8 widens the entire string for a single non-Latin-1 character. Keep the smaller wire form.
      if (/[^\x00-\xff]/.test(text)) {
        const encodedBytes = 4 * Math.ceil(Buffer.byteLength(text) / 3);
        // Don't allocate the encoded copy when it cannot fit even before adding metadata.
        if (encodedBytes < 2 * text.length && encodedBytes < REPO_WRITE_JSON_MAX_BYTES) {
          return { path, base64: Buffer.from(text).toString("base64"), contentType: type.data };
        }
      }
      return { path, content: text, contentType: type.data };
    }
    // Check canonical padding and unused bits without decoding and re-encoding the whole file.
    if (base64.length % 4 || /[^A-Za-z0-9+/=]/.test(base64)) invalid();
    const pad = base64.indexOf("=");
    if (pad !== -1 && !(
      (pad === base64.length - 1 && /[AEIMQUYcgkosw048]=$/.test(base64)) ||
      (pad === base64.length - 2 && /[AQgw]==$/.test(base64))
    )) invalid();
    return { path, base64, contentType: type.data };
  });
  const batch = puts.map(({ contentType: _, ...put }) => put);
  // Check the first RPC here. The session checks again with the actual branch and commit metadata.
  assertRepoWriteSize({ ref: "", puts: batch });
  const stub = getAgentStub(env, session);
  const commit = await callTenantRpcOrPending("commitSessionUpload", () => stub.commitSessionUpload(batch), "Session");
  return { files: puts.map(({ path, contentType }) => ({ path, commit, contentType })) };
}
