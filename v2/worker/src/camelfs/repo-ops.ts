/**
 * Response-free core operations for camelFS repositories, shared 1:1 by `/v2/repos/*` REST routes (`index.ts`)
 * and Hosted MCP (`hosted-mcp-repos.ts`).
 */
import { Buffer } from "node:buffer";
import { forkTrackedRepo, type CamelFsClient, type CamelFsCommitInfo, type CamelFsRefInfo, type CamelFsWriteRequest, type CamelFsWriteResponse } from "../camelfs.ts";
import type { RepoEventSource } from "./repo-events.ts";
import {
  computeRepoDiff,
  DIFF_DEFAULT_CONTEXT_LINES,
  DIFF_DEFAULT_MAX_BYTES,
  type RepoDiffResult,
  utf8ByteLength,
  validateRefName,
} from "../lib/repo-diff.ts";
import type { getTenantStub } from "../tenant-rpc.ts";
import type { RepoRecord } from "../tenant/shared.ts";
import { ApiError, extractApiError, type AuthContext, type Env } from "../types.ts";
import { registerObjects } from "./object-index.ts";
import { objectKey, storeVerifiedBlob } from "./objects.ts";

type TenantStub = ReturnType<typeof getTenantStub>;

export const READ_ALL_MAX_FILES = 1_000;
export const READ_ALL_MAX_BYTES = 16 * 1024 * 1024;
export const READ_ALL_PAGE_DEFAULT_LIMIT = 50;
export const READ_ALL_PAGE_MAX_LIMIT = 100;
export const READ_ALL_PAGE_DEFAULT_BYTES = 32_000;
export const READ_ALL_PAGE_MAX_BYTES = 48 * 1024;
// A JSON write reaches the repository's Durable Object in one RPC, whose serialized arguments Workers caps at 32 MiB.
export const REPO_WRITE_JSON_MAX_BYTES = 32 * 1024 * 1024;
// One uploaded file (streaming R2 multipart upload limit on run.camelai.com and camelfsd MaxDeltaFileBytes).
export const REPO_BLOB_MAX_BYTES = 500 * 1024 * 1024;
// Inline MCP argument cap for `upload_blob` (larger blobs stream via PUT /v2/repos/:repoId/blobs/:hash).
export const MCP_BLOB_UPLOAD_MAX_BYTES = 1 * 1024 * 1024;

export interface RepoFileEntry {
  path: string;
  size: number;
  mode: number;
  hash: string;
  binary: boolean;
  content: string | null;
  base64: string | null;
  truncated?: boolean;
  hint?: string;
}

export interface RepoReadAllPage {
  commit: string;
  total: number;
  offset: number;
  returned: number;
  nextCursor?: string;
  truncated?: boolean;
  files: RepoFileEntry[];
}

export function scopedRepoHolder(auth: AuthContext, holder: string | undefined): string | undefined {
  if (!holder) return undefined;
  return auth.kind === "repo" ? `repo-token:${auth.keyId}:${holder}` : holder;
}

export function rethrowConflictAs409(err: unknown): never {
  const apiErr = extractApiError(err);
  if (
    apiErr &&
    (apiErr.status === 409 ||
      apiErr.code === "cas_conflict" ||
      apiErr.code === "ref_conflict" ||
      apiErr.code === "ref_leased" ||
      apiErr.code === "conflict")
  ) {
    throw new ApiError(409, apiErr.code, apiErr.message);
  }
  throw err;
}

export async function getRepoWithRefs(
  cfs: CamelFsClient,
  repo: RepoRecord,
  auth: AuthContext,
): Promise<(RepoRecord | Omit<RepoRecord, "lineage" | "ownerAgentId">) & { refs: CamelFsRefInfo[] }> {
  let refs: CamelFsRefInfo[] = [];
  try {
    refs = (await cfs.listRefs(repo.lineage)).refs;
  } catch {
    refs = [];
  }
  if (auth.kind === "repo") {
    const { lineage: _lineage, ownerAgentId: _ownerAgentId, ...publicRepo } = repo;
    return { ...publicRepo, refs };
  }
  return { ...repo, refs };
}

export async function readAllRepoFiles(
  cfs: CamelFsClient,
  repo: RepoRecord,
  opts?: { at?: string; path?: string },
): Promise<{ commit: string; files: RepoFileEntry[] }> {
  const listed = await cfs.ls(repo.lineage, { at: opts?.at || repo.defaultRef, path: opts?.path || "", recursive: true });
  const fileEntries = listed.entries.filter((e) => e.type === "file");
  if (fileEntries.length > READ_ALL_MAX_FILES) {
    throw new ApiError(413, "repo_too_many_files", `Repository has ${fileEntries.length} files (limit ${READ_ALL_MAX_FILES})`);
  }
  let totalBytes = 0;
  for (const e of fileEntries) totalBytes += e.size;
  if (totalBytes > READ_ALL_MAX_BYTES) {
    throw new ApiError(413, "repo_too_large", `Repository total size ${totalBytes} exceeds ${READ_ALL_MAX_BYTES} bytes`);
  }
  // One Lineage RPC per batch of files, not one per file (docs/perf/worker-profile-2026-12-05.md).
  const reads = await cfs.readMany(repo.lineage, listed.commit, fileEntries.map((e) => e.path));
  const files = fileEntries.map((entry, i) => {
    const read = reads[i]!;
    return { path: entry.path, size: read.size, mode: read.mode, hash: entry.hash, binary: read.binary, content: read.content, base64: read.base64 };
  });
  return { commit: listed.commit, files };
}

function parseRepoPageCursor(cursor?: string): number {
  if (cursor === undefined || cursor === null || cursor === "") return 0;
  const trimmed = String(cursor).trim();
  const parsed = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ApiError(400, "invalid_cursor", `Invalid pagination cursor '${cursor}'`);
  }
  return parsed;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

function fitEntryTextToJsonBudget(baseItem: Omit<RepoFileEntry, "content">, content: string, maxEntryBytes: number): string {
  const testLen = (n: number) => {
    const safeLen = n > 0 && isHighSurrogate(content.charCodeAt(n - 1)) ? n - 1 : n;
    const candidate = safeLen < content.length ? `${content.slice(0, safeLen)}…` : content;
    return utf8ByteLength(JSON.stringify({ ...baseItem, content: candidate, truncated: true, hint: "File truncated; use read_file with offset/limit" }));
  };
  if (testLen(content.length) <= maxEntryBytes) return content;
  let lo = 0;
  let hi = content.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (testLen(mid) <= maxEntryBytes) lo = mid;
    else hi = mid - 1;
  }
  const safeLen = lo > 0 && isHighSurrogate(content.charCodeAt(lo - 1)) ? lo - 1 : lo;
  return `${content.slice(0, safeLen)}…`;
}

/**
 * Cursor- and byte-bounded variant of `readAllRepoFiles` for MCP (`<= 48 KB` per page). Always makes forward
 * progress of at least 1 file when `offset < total`, clipping oversized text or omitting oversized binary `base64`
 * with a `read_file` hint.
 */
export async function readRepoFilesPage(
  cfs: CamelFsClient,
  repo: RepoRecord,
  opts?: { at?: string; path?: string; cursor?: string; limit?: number; maxBytes?: number },
): Promise<RepoReadAllPage> {
  const offset = parseRepoPageCursor(opts?.cursor);
  const limit = Math.min(READ_ALL_PAGE_MAX_LIMIT, Math.max(1, Math.floor(opts?.limit ?? READ_ALL_PAGE_DEFAULT_LIMIT)));
  const byteBudget = Math.min(READ_ALL_PAGE_MAX_BYTES, Math.max(1_024, Math.floor(opts?.maxBytes ?? READ_ALL_PAGE_DEFAULT_BYTES)));
  const contentBudget = byteBudget <= 4_096 ? Math.max(512, Math.floor(byteBudget * 0.75)) : byteBudget - 1_536;

  const listed = await cfs.ls(repo.lineage, { at: opts?.at || repo.defaultRef, path: opts?.path || "", recursive: true });
  const fileEntries = listed.entries
    .filter((e) => e.type === "file")
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const total = fileEntries.length;
  if (offset >= total) {
    return { commit: listed.commit, total, offset, returned: 0, files: [] };
  }

  const sliceEnd = Math.min(total, offset + limit);
  const first = fileEntries[offset]!;

  // Large single file: read a bounded prefix rather than pulling multi-MB content into memory.
  if (first.size > contentBudget) {
    const read = await cfs.read(repo.lineage, {
      at: listed.commit,
      path: first.path,
      offset: 0,
      limit: Math.min(first.size, contentBudget),
    });
    const entry: RepoFileEntry = read.binary
      ? {
          path: first.path,
          size: read.size,
          mode: read.mode,
          hash: first.hash,
          binary: true,
          content: null,
          base64: null,
          truncated: true,
          hint: "Binary file too large for read_all; use read_file with offset/limit",
        }
      : {
          path: first.path,
          size: read.size,
          mode: read.mode,
          hash: first.hash,
          binary: false,
          content: fitEntryTextToJsonBudget(
            { path: first.path, size: read.size, mode: read.mode, hash: first.hash, binary: false, base64: null },
            read.content ?? "",
            contentBudget,
          ),
          base64: null,
          truncated: true,
          hint: "File truncated; use read_file with offset/limit",
        };
    const nextOffset = offset + 1;
    return {
      commit: listed.commit,
      total,
      offset,
      returned: 1,
      ...(nextOffset < total ? { nextCursor: String(nextOffset) } : {}),
      truncated: true,
      files: [entry],
    };
  }

  const candidates = [first];
  let estimatedBytes = first.size * 1.35 + 250;
  for (let i = offset + 1; i < sliceEnd; i++) {
    const cand = fileEntries[i]!;
    const est = cand.size * 1.35 + 250;
    if (estimatedBytes + est > contentBudget) break;
    candidates.push(cand);
    estimatedBytes += est;
  }

  const reads = await cfs.readMany(repo.lineage, listed.commit, candidates.map((e) => e.path));
  const files: RepoFileEntry[] = [];
  let usedBytes = 2;
  let anyTruncated = false;

  for (let i = 0; i < candidates.length; i++) {
    const entry = candidates[i]!;
    const read = reads[i]!;
    let item: RepoFileEntry = {
      path: entry.path,
      size: read.size,
      mode: read.mode,
      hash: entry.hash,
      binary: read.binary,
      content: read.content,
      base64: read.base64,
    };
    let itemBytes = utf8ByteLength(JSON.stringify(item)) + 1;
    if (files.length > 0 && usedBytes + itemBytes > contentBudget) break;
    if (files.length === 0 && itemBytes > contentBudget) {
      anyTruncated = true;
      if (read.binary) {
        item = {
          ...item,
          base64: null,
          truncated: true,
          hint: "Binary file too large for read_all; use read_file with offset/limit",
        };
      } else {
        item = {
          ...item,
          content: fitEntryTextToJsonBudget(
            { path: entry.path, size: read.size, mode: read.mode, hash: entry.hash, binary: false, base64: null },
            read.content ?? "",
            contentBudget,
          ),
          truncated: true,
          hint: "File truncated; use read_file with offset/limit",
        };
      }
      itemBytes = utf8ByteLength(JSON.stringify(item)) + 1;
    }
    files.push(item);
    usedBytes += itemBytes;
  }

  const nextOffset = offset + files.length;
  return {
    commit: listed.commit,
    total,
    offset,
    returned: files.length,
    ...(nextOffset < total ? { nextCursor: String(nextOffset) } : {}),
    ...(anyTruncated ? { truncated: true } : {}),
    files,
  };
}

export async function uploadRepoBlob(
  env: Env,
  auth: AuthContext,
  tenantStub: TenantStub,
  cfs: CamelFsClient,
  repo: RepoRecord,
  input: {
    hash: string;
    size: number;
    body: ReadableStream<Uint8Array> | Uint8Array;
    onRefuse?: () => Promise<void>;
  },
): Promise<{ hash: string; size: number; stored: boolean }> {
  if (!/^[0-9a-f]{64}$/.test(input.hash)) {
    throw new ApiError(400, "invalid_request", "The blob is named by its object hash: lowercase hex sha256 of \"blob <size>\\0\" followed by the bytes");
  }
  if (!Number.isFinite(input.size) || input.size < 0) {
    await input.onRefuse?.();
    throw new ApiError(400, "invalid_request", "Blob size must be a non-negative integer");
  }
  if (input.size > REPO_BLOB_MAX_BYTES) {
    await input.onRefuse?.();
    throw new ApiError(413, "file_too_large", `A file is at most ${REPO_BLOB_MAX_BYTES} bytes (500 MiB); this one is ${input.size}`);
  }
  const bucket = env.CAMELFS_BUCKET;
  if (!bucket) throw new ApiError(503, "camelfs_not_configured", "CAMELFS_BUCKET R2 binding is not configured");
  const key = objectKey(input.hash);
  // The tenant is recorded as the object's owner in the object index (camelfs/object-index.ts) before the object is
  // stored or found already there, alongside the reservation: from then on no tenant purge deletes it from under us.
  const [reserved, registered] = await Promise.allSettled([
    tenantStub.beginAbuseStorageWrite(key, input.size),
    registerObjects(env, auth.tenantId, [{ hash: input.hash, bytes: input.size }]),
  ]);
  if (reserved.status === "rejected" || registered.status === "rejected") {
    if (reserved.status === "fulfilled" && reserved.value) await tenantStub.cancelAbuseStorageWrite(reserved.value).catch(() => {});
    await input.onRefuse?.();
    throw reserved.status === "rejected" ? reserved.reason : (registered as PromiseRejectedResult).reason;
  }
  const token = reserved.value;
  const stream = input.body instanceof Uint8Array
    ? new ReadableStream<Uint8Array>({
        start(controller) {
          const bytes = input.body as Uint8Array;
          if (bytes.byteLength > 0) controller.enqueue(bytes);
          controller.close();
        },
      })
    : input.body;
  let stored: "stored" | "exists";
  try {
    // The bucket is shared by every tenant: an object already there is still hashed from this body (proveExisting),
    // so only a caller holding the bytes can name the hash in its repo.
    stored = await storeVerifiedBlob(bucket, input.hash, input.size, stream, undefined, { proveExisting: true });
  } catch (err) {
    // Refused bytes (4xx) stored nothing: the reservation is given back. Any other failure may have stored the object
    // (R2 can commit a multipart upload and still fail the call), so the reservation stays until reconciled.
    if (token) {
      if (err instanceof ApiError && err.status < 500) await tenantStub.cancelAbuseStorageWrite(token).catch(() => {});
      else await tenantStub.failAbuseStorageWrite(token).catch(() => {});
    }
    throw err;
  }
  if (token) await tenantStub.finishAbuseStorageWrite(token);
  await cfs.stageUploadedBlob(repo.lineage, input.hash, input.size);
  return { hash: input.hash, size: input.size, stored: stored === "stored" };
}

export interface RepoBatchWriteInput {
  ref?: string;
  expectedCommit?: string;
  holder?: string;
  author?: string;
  message?: string;
  puts?: CamelFsWriteRequest["puts"];
  deletes?: string[];
  moves?: Array<{ from: string; to: string }>;
  eventSource?: RepoEventSource;
}

/** Uploads expand into generated paths and commit metadata. Check the actual RPC argument. */
export function assertRepoWriteSize(request: CamelFsWriteRequest): void {
  if (Buffer.byteLength(JSON.stringify(request)) > REPO_WRITE_JSON_MAX_BYTES) {
    throw new ApiError(413, "request_too_large", `Repository write exceeds ${REPO_WRITE_JSON_MAX_BYTES} JSON bytes`);
  }
}

export async function writeRepoBatch(
  auth: AuthContext,
  tenantStub: TenantStub,
  cfs: CamelFsClient,
  repo: RepoRecord,
  input: RepoBatchWriteInput,
  beforeWrite?: (request: CamelFsWriteRequest) => void,
): Promise<CamelFsWriteResponse> {
  const rawHolder = typeof input.holder === "string" && input.holder.trim() ? input.holder.trim() : undefined;
  const request: CamelFsWriteRequest = {
    ref: input.ref || repo.defaultRef,
    expectedCommit: input.expectedCommit,
    holder: scopedRepoHolder(auth, rawHolder),
    author: auth.kind === "repo" ? `repo-token:${auth.keyId}` : (input.author || `tenant:${auth.tenantId}`),
    message: input.message || "api write",
    puts: input.puts,
    deletes: input.deletes,
    moves: input.moves,
    eventSource: input.eventSource ?? "api",
  };
  beforeWrite?.(request);
  const out = await cfs.write(repo.lineage, request);
  await tenantStub.updateRepoCommit(repo.repoId, out.commit);
  return out;
}

export async function getRepoHistory(
  cfs: CamelFsClient,
  repo: RepoRecord,
  input?: { ref?: string; limit?: number },
): Promise<{ commits: CamelFsCommitInfo[] }> {
  return cfs.history(repo.lineage, {
    ref: input?.ref || repo.defaultRef,
    limit: input?.limit ?? 20,
  });
}

export async function forkRepo(
  auth: AuthContext,
  tenantStub: TenantStub,
  cfs: CamelFsClient,
  repo: RepoRecord,
  input: { name?: string; sourceRef?: string; atCommit?: string; shallow?: unknown },
): Promise<RepoRecord> {
  if (input.shallow !== undefined && typeof input.shallow !== "boolean") {
    throw new ApiError(400, "invalid_request", "`shallow` must be a boolean");
  }
  return forkTrackedRepo(
    cfs,
    tenantStub,
    input.name || `${repo.name}-fork`,
    repo.lineage,
    input.sourceRef || repo.defaultRef,
    "api",
    `tenant:${auth.tenantId}`,
    repo.repoId,
    input.atCommit,
    input.shallow,
    repo.commit,
  );
}

export async function updateRepoRef(
  auth: AuthContext,
  tenantStub: TenantStub,
  cfs: CamelFsClient,
  repo: RepoRecord,
  input: {
    ref?: unknown;
    commit?: unknown;
    expectedCommit?: unknown;
    holder?: unknown;
    delete?: unknown;
  },
): Promise<{ ref: string; commit: string; tree: string }> {
  const ref = validateRefName(input.ref);
  const isDelete = Boolean(input.delete);
  const commit = typeof input.commit === "string" ? input.commit.trim() : undefined;
  if (!isDelete && !commit) {
    throw new ApiError(400, "invalid_request", "`commit` is required unless `delete` is true");
  }
  const expectedCommit = typeof input.expectedCommit === "string" && input.expectedCommit.trim() ? input.expectedCommit.trim() : undefined;
  const rawHolder = typeof input.holder === "string" && input.holder.trim() ? input.holder.trim() : undefined;
  const holder = scopedRepoHolder(auth, rawHolder);

  try {
    const out = await cfs.updateRef(repo.lineage, {
      ref,
      ...(commit ? { commit } : {}),
      ...(expectedCommit ? { expectedCommit } : {}),
      ...(holder ? { holder } : {}),
      ...(isDelete ? { delete: true } : {}),
    });
    if (!isDelete && out.ref === repo.defaultRef && out.commit) {
      await tenantStub.updateRepoCommit(repo.repoId, out.commit);
    }
    return out;
  } catch (err) {
    rethrowConflictAs409(err);
  }
}

export async function leaseRepoRef(
  auth: AuthContext,
  cfs: CamelFsClient,
  repo: RepoRecord,
  input: { ref?: unknown; holder?: unknown; ttlMs?: unknown; release?: unknown },
): Promise<{
  ref: string;
  commit: string;
  tree: string;
  holder: string;
  epoch: number;
  expiresAt: number;
}> {
  const ref = input.ref !== undefined ? validateRefName(input.ref) : repo.defaultRef;
  const rawHolder = typeof input.holder === "string" ? input.holder.trim() : "";
  if (!rawHolder) throw new ApiError(400, "invalid_request", "`holder` is required");
  const holder = scopedRepoHolder(auth, rawHolder)!;
  let ttlMs: number | undefined;
  if (input.ttlMs !== undefined) {
    const parsedTtl = Number(input.ttlMs);
    if (!Number.isFinite(parsedTtl) || parsedTtl <= 0) {
      throw new ApiError(400, "invalid_request", "`ttlMs` must be a positive number");
    }
    ttlMs = Math.floor(parsedTtl);
  }
  try {
    return await cfs.leaseRef(repo.lineage, {
      ref,
      holder,
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(input.release ? { release: true } : {}),
    });
  } catch (err) {
    rethrowConflictAs409(err);
  }
}

export async function diffRepo(
  cfs: CamelFsClient,
  repo: RepoRecord,
  input: {
    from?: string;
    to?: string;
    path?: string;
    statOnly?: boolean;
    maxBytes?: number;
    contextLines?: number;
  },
): Promise<RepoDiffResult> {
  const from = input.from?.trim() ?? "";
  if (!from) throw new ApiError(400, "invalid_request", "`from` query parameter is required");
  let maxBytes = DIFF_DEFAULT_MAX_BYTES;
  if (input.maxBytes !== undefined) {
    if (!Number.isFinite(input.maxBytes) || input.maxBytes < 0) {
      throw new ApiError(400, "invalid_request", "`maxBytes` must be a non-negative integer");
    }
    maxBytes = input.maxBytes;
  }
  let contextLines = DIFF_DEFAULT_CONTEXT_LINES;
  if (input.contextLines !== undefined) {
    if (!Number.isFinite(input.contextLines) || input.contextLines < 0 || input.contextLines > 20) {
      throw new ApiError(400, "invalid_request", "`contextLines` must be between 0 and 20");
    }
    contextLines = input.contextLines;
  }
  return computeRepoDiff(cfs, repo.lineage, {
    from,
    to: input.to?.trim() || repo.defaultRef,
    defaultRef: repo.defaultRef,
    path: input.path || undefined,
    statOnly: Boolean(input.statOnly),
    maxBytes,
    contextLines,
  });
}

export async function restoreRepo(
  auth: AuthContext,
  tenantStub: TenantStub,
  cfs: CamelFsClient,
  repo: RepoRecord,
  input: {
    ref?: string;
    targetCommit?: unknown;
    expectedCommit?: unknown;
    holder?: unknown;
    message?: string;
    eventSource?: RepoEventSource;
  },
): Promise<{ commit: string; tree: string }> {
  if (!input.targetCommit || typeof input.targetCommit !== "string" || !input.targetCommit.trim()) {
    throw new ApiError(400, "invalid_request", "`targetCommit` is required");
  }
  const targetRef = input.ref?.trim() || repo.defaultRef;
  const expectedCommit = typeof input.expectedCommit === "string" && input.expectedCommit.trim() ? input.expectedCommit.trim() : undefined;
  const rawHolder = typeof input.holder === "string" && input.holder.trim() ? input.holder.trim() : undefined;
  const holder = scopedRepoHolder(auth, rawHolder);
  if (expectedCommit) {
    const current = (await cfs.listRefs(repo.lineage, targetRef)).refs.find((r) => r.name === targetRef);
    if (!current || current.commit !== expectedCommit) {
      throw new ApiError(
        409,
        "conflict",
        `Expected commit '${expectedCommit}' on ref '${targetRef}', got '${current?.commit ?? "missing"}'`,
      );
    }
  }

  let out: { commit: string; tree: string };
  try {
    out = await cfs.restore(repo.lineage, {
      ref: targetRef,
      targetCommit: input.targetCommit.trim(),
      ...(expectedCommit ? { expectedCommit } : {}),
      ...(holder ? { holder } : {}),
      author: auth.kind === "repo" ? `repo-token:${auth.keyId}` : `tenant:${auth.tenantId}`,
      message: input.message || "restore",
      eventSource: input.eventSource ?? "api",
    });
  } catch (err) {
    const apiErr = extractApiError(err);
    if (apiErr && (apiErr.status === 409 || apiErr.code === "cas_conflict")) {
      throw new ApiError(409, apiErr.code === "ref_leased" ? "ref_leased" : "conflict", apiErr.message);
    }
    throw err;
  }
  await tenantStub.updateRepoCommit(repo.repoId, out.commit);
  return out;
}
