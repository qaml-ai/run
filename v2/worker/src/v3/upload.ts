import { Buffer } from "node:buffer";
import { getAgentStub } from "../agent/shared.ts";
import { CamelFsClient } from "../camelfs.ts";
import { assertRepoWriteSize } from "../camelfs/write-size.ts";
import { writeRepoBatch } from "../camelfs/repo-ops.ts";
import { apiError } from "../lib/error-codes.ts";
import { FILE_LIMITS } from "../lib/limits.ts";
import { runFileContentType } from "../run-files.ts";
import type { getTenantStub } from "../tenant-rpc.ts";
import type { AuthContext, Env } from "../types.ts";

function invalid(): never {
  throw apiError("invalid_attachments", "Provide a filename, exactly one of text or standard base64, and an optional media type");
}

export async function uploadFiles(env: Env, tenant: ReturnType<typeof getTenantStub>, auth: AuthContext, session: string, files: unknown) {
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
      return { path, content: text, contentType: type.data };
    }
    // Buffer accepts whitespace, URL-safe characters and missing padding. Require canonical base64.
    if (Buffer.from(base64, "base64").toString("base64") !== base64) invalid();
    return { path, base64, contentType: type.data };
  });
  const stub = getAgentStub(env, session);
  const { repoId, branch } = await stub.ensureAgentRepository();
  const repo = await tenant.getRepo(repoId);
  // An existing repository can outlive its session, including when keepRepo is set.
  if (await stub.getDeletion()) throw apiError("agent_deleting", "Session deletion is in progress");
  const { commit } = await writeRepoBatch(auth, tenant, new CamelFsClient(env, auth.tenantId), repo, {
    // The lineage enforces the session's read-only policy by holder.
    ref: branch, holder: session, message: "Session attachment upload",
    puts: puts.map(({ contentType: _, ...put }) => put),
  }, assertRepoWriteSize);
  return { files: puts.map(({ path, contentType }) => ({ path, commit, contentType })) };
}
