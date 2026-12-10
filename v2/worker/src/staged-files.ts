/**
 * Core staged environment files helper (next to `camelfs/environments.ts`, which owns sandbox package builds).
 *
 * Allows a stored environment (OpenAI, Managed Agents, or native v2) to stage files into a lightweight per-environment
 * camelFS repository without prewarming a container, list those staged files, and materialize them into a newly
 * created agent or session workspace before its first turn starts.
 */
import { Buffer } from "node:buffer";
import { CamelFsClient } from "./camelfs.ts";
import type { getTenantStub } from "./tenant-rpc.ts";
import { extractApiError, type Env } from "./types.ts";

export interface StagedFilesRepo {
  repoId: string;
  lineage: string;
  ref: string;
}

export interface StagedFilesCtx {
  env: Env;
  tenantId: string;
  tenant: ReturnType<typeof getTenantStub>;
}

export interface StagedFileEntry {
  path: string;
  type: string;
  size: number;
}

const DEFAULT_MAX_COMMIT_BASE64 = 12 * 1024 * 1024;

/**
 * Writes one base64-encoded file into a staged files repository, creating the camelFS repository lazily when
 * `existingRepo` is absent. Returns the repository coordinates (to persist on the caller's environment document) and
 * the new commit hash.
 */
export async function stageFileToRepo(
  ctx: StagedFilesCtx,
  existingRepo: StagedFilesRepo | null | undefined,
  opts: { repoName: string; path: string; base64: string; author: string; message: string },
): Promise<{ repo: StagedFilesRepo; commit: string; created: boolean }> {
  let repo = existingRepo ?? null;
  let created = false;
  if (!repo) {
    const res = await ctx.tenant.createRepo({ name: opts.repoName, internal: true });
    repo = { repoId: res.repoId, lineage: res.lineage, ref: res.defaultRef };
    created = true;
  }
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
  const out = await cfs.write(repo.lineage, {
    ref: repo.ref,
    author: opts.author,
    message: opts.message,
    puts: [{ path: opts.path, base64: opts.base64 }],
    suppressEvent: true,
  });
  await ctx.tenant.updateRepoCommit(repo.repoId, out.commit).catch(() => {});
  return { repo, commit: out.commit, created };
}

/** Lists entries under `dir` (default root) in a staged files repository, returning `[]` if missing or absent. */
export async function listStagedFiles(
  ctx: StagedFilesCtx,
  repo: StagedFilesRepo | null | undefined,
  dir = "",
): Promise<StagedFileEntry[]> {
  if (!repo) return [];
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
  try {
    return (await cfs.ls(repo.lineage, { at: repo.ref, path: dir, recursive: true })).entries;
  } catch (err) {
    if (extractApiError(err)?.status === 404) return [];
    throw err;
  }
}

/**
 * Copies every staged file from `sourceRepo` into a newly created agent/session workspace repository (`targetRepo`) in
 * bounded commits without prewarming a sandbox container.
 */
export async function materializeStagedFiles(
  ctx: StagedFilesCtx,
  sourceRepo: StagedFilesRepo,
  targetRepo: { repoId: string; lineage: string; branch: string },
  opts: {
    holder: string;
    author: string;
    messagePrefix: string;
    excludePath?: (path: string) => boolean;
    maxCommitBase64?: number;
  },
): Promise<{ copied: number; commit: string | null }> {
  const cfs = new CamelFsClient(ctx.env, ctx.tenantId);
  let listed: { commit: string; entries: StagedFileEntry[] };
  try {
    listed = await cfs.ls(sourceRepo.lineage, { at: sourceRepo.ref, path: "", recursive: true });
  } catch (err) {
    if (extractApiError(err)?.status === 404) return { copied: 0, commit: null };
    throw err;
  }
  const files = listed.entries.filter((e) => e.type === "file" && !(opts.excludePath?.(e.path) ?? false));
  if (files.length === 0) return { copied: 0, commit: null };

  const maxBatch = opts.maxCommitBase64 ?? DEFAULT_MAX_COMMIT_BASE64;
  let batch: Array<{ path: string; base64: string }> = [];
  let batchBytes = 0;
  let commit: string | null = null;
  const flush = async () => {
    if (batch.length === 0) return;
    const out = await cfs.write(targetRepo.lineage, {
      ref: targetRepo.branch,
      holder: opts.holder,
      author: opts.author,
      message: `${opts.messagePrefix} (${batch.length})`,
      puts: batch,
      eventSource: "api",
    });
    commit = out.commit;
    batch = [];
    batchBytes = 0;
  };
  for (const entry of files) {
    const read = await cfs.read(sourceRepo.lineage, { at: listed.commit, path: entry.path, limit: entry.size + 1 });
    const base64 =
      read.base64 !== null && read.base64 !== undefined
        ? read.base64
        : Buffer.from(read.content ?? "", "utf8").toString("base64");
    if (batchBytes > 0 && batchBytes + base64.length > maxBatch) await flush();
    batch.push({ path: entry.path, base64 });
    batchBytes += base64.length;
  }
  await flush();
  if (commit) await ctx.tenant.updateRepoCommit(targetRepo.repoId, commit).catch(() => {});
  return { copied: files.length, commit };
}
