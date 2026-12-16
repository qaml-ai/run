import { CamelFsClient } from "../camelfs.ts";
import { stopVmFlushed } from "../camelfs/github-import.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { extractApiError, type Env } from "../types.ts";
import { apiError, logEvent, sleep } from "./reliable.ts";
import { assertWorkspaceWritable, type WorkspaceAccess } from "./workspace-access.ts";

export const COLLECT_MAX_PATTERNS = 64;
export const COLLECT_MAX_PATTERN_CHARS = 512;
export const COLLECT_CAS_MAX_ATTEMPTS = 8;

const unsafeChars = /[\x00-\x1f\x7f\\]/;

function relativePath(path: string): boolean {
  return !unsafeChars.test(path) && path.split("/").every((part) => part && part !== "." && part !== "..");
}

export function normalizeCollectPatterns(raw: unknown): string[] | undefined {
  if (raw == null) return undefined;
  if (!Array.isArray(raw) || raw.length > COLLECT_MAX_PATTERNS) {
    throw apiError("invalid_request", `collect must be an array of at most ${COLLECT_MAX_PATTERNS} strings`);
  }
  return Array.from(raw, (value) => {
    if (typeof value !== "string") throw apiError("invalid_request", "Each collect pattern must be a string");
    const pattern = value.trim().replace(/^(?:\.\/)+/, "");
    if (pattern.length > COLLECT_MAX_PATTERN_CHARS || unsafeChars.test(value) || !relativePath(pattern)) {
      throw apiError("invalid_request", `collect pattern must be a relative file path or glob of at most ${COLLECT_MAX_PATTERN_CHARS} characters without empty, '.' or '..' segments, backslashes or controls`);
    }
    return pattern;
  });
}

export function normalizeCollectTo(raw: unknown): string | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== "string") throw apiError("invalid_request", "collectTo must be a string");
  const value = raw.trim();
  if (value.length > COLLECT_MAX_PATTERN_CHARS || unsafeChars.test(raw) || /[*?\[\]]/.test(value)) {
    throw apiError("invalid_request", `collectTo must be a directory of at most ${COLLECT_MAX_PATTERN_CHARS} characters without globs, backslashes or controls`);
  }
  if (value.startsWith("/")) throw apiError("invalid_request", "collectTo must be a workspace-relative directory");
  const stripped = value.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!stripped || stripped === ".") return "";
  if (!relativePath(stripped)) throw apiError("invalid_request", "collectTo must be a workspace-relative directory");
  return stripped;
}

export function normalizeCollectOptions(rawCollect: unknown, rawCollectTo: unknown): { collect?: string[]; collectTo?: string } {
  const collect = normalizeCollectPatterns(rawCollect);
  const collectTo = normalizeCollectTo(rawCollectTo);
  if (collectTo !== undefined && !collect?.length) {
    throw apiError("invalid_request", "`collectTo` requires a non-empty `collect` list");
  }
  return { ...(collect !== undefined ? { collect } : {}), ...(collectTo !== undefined ? { collectTo } : {}) };
}

/** Reject incompatible branch policies before starting a paid child run. */
export function assertCollectBranch(branch: string | undefined, fork: boolean, collect?: readonly string[]): void {
  if (branch === "none" && fork) throw apiError("invalid_request", 'Cannot combine `branch: "none"` with `fork` / `forkRepo`');
  if (!collect?.length) return;
  if (fork) throw apiError("collect_cross_lineage_unsupported", "Cannot collect files when `fork` / `forkRepo` creates a separate repository");
  if (branch === "none") throw apiError("collect_cross_lineage_unsupported", 'Cannot collect files when `branch: "none"` opts out of the host repository');
}

/** Only the most recent star can need more input. No recursive alternatives or regex backtracking.
 * Work is linear in input length for a fixed (bounded) pattern. */
function wildcard(pattern: readonly string[], input: readonly string[], star: string, matches: (p: string, s: string) => boolean): boolean {
  let p = 0, i = 0, lastStar = -1, resume = 0;
  while (i < input.length) {
    if (pattern[p] === star) {
      lastStar = p++;
      resume = i;
    } else if (p < pattern.length && matches(pattern[p]!, input[i]!)) {
      p++;
      i++;
    } else if (lastStar >= 0) {
      p = lastStar + 1;
      i = ++resume;
    } else {
      return false;
    }
  }
  while (pattern[p] === star) p++;
  return p === pattern.length;
}

function matchSegment(pattern: string, name: string): boolean {
  if (!pattern.includes("*") && !pattern.includes("?")) return pattern === name;
  return wildcard([...pattern], [...name], "*", (p, c) => p === "?" || p === c);
}

/** Only a complete ** segment crosses directories. Embedded consecutive stars behave like one *. */
export function matchCollectGlob(pattern: string, filePath: string): boolean {
  return wildcard(pattern.split("/"), filePath.split("/"), "**", matchSegment);
}

export function matchCollectPatterns(patterns: readonly string[], filePath: string): boolean {
  return patterns.some((pattern) => matchCollectGlob(pattern, filePath));
}

export function sanitizeCollectChildSlug(raw: string, fallback: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 96).replace(/[.-]+$/, "");
  return clean(raw) || clean(fallback) || "child";
}

export function resolveCollectDestination(relPath: string, opts: { collectTo?: string; defaultSubdir: string }): string {
  const prefix = opts.collectTo ?? `collected/${opts.defaultSubdir}`;
  const path = prefix ? `${prefix}/${relPath}` : relPath;
  if (!relativePath(path) || path.trim() !== path) throw apiError("invalid_request", "Invalid collection destination");
  return path;
}

export interface CollectChildFilesParams {
  env: Env;
  tenantId: string;
  host: {
    agentId?: string;
    repoId: string | null;
    lineage: string | null;
    branch: string;
    workspace?: WorkspaceAccess;
  };
  child: {
    agentId?: string;
    repoId: string | null;
    lineage: string | null;
    branch: string;
    commitPending?: boolean;
  };
  patterns: readonly string[];
  collectTo?: string;
  defaultSubdir: string;
  author?: string;
  message?: string;
  signal?: AbortSignal;
}

function* parents(path: string): Generator<string> {
  for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) yield path.slice(0, i);
}

async function head(cfs: CamelFsClient, lineage: string, branch: string, role: "Child" | "Host") {
  const { refs } = await cfs.listRefs(lineage, branch);
  const ref = refs.find((r) => r.name === branch);
  if (!ref) throw apiError("not_found", `${role} branch '${branch}' not found in lineage '${lineage}'`);
  return ref.commit;
}

/** V2-L74: wait and collection must report the very same snapshot, including a pending last batch. */
export async function pinChildHead(
  cfs: CamelFsClient, lineage: string, child: CollectChildFilesParams["child"], signal?: AbortSignal,
) {
  if (child.commitPending) await stopChildWorkspace(cfs, lineage, child, { signal });
  return head(cfs, lineage, child.branch, "Child");
}

export async function stopChildWorkspace(
  cfs: CamelFsClient, lineage: string, child: Pick<CollectChildFilesParams["child"], "branch" | "agentId">,
  opts: { signal?: AbortSignal; cancel?: boolean },
) {
  // Older lineage objects ignore runningRef during deferred rollout. Still check both ref and holder.
  const vms = await cfs.listVms(lineage, { runningRef: child.branch, limit: 200 });
  for (const vm of vms) {
    if (vm.state === "running" && vm.ref === child.branch && (!child.agentId || vm.holder === child.agentId)) {
      const stopped = await stopVmFlushed(cfs, vm.vmId, lineage, { attempts: 30, signal: opts.signal });
      if (stopped?.state === "running" && opts.cancel) {
        await cfs.interruptVm(vm.vmId, lineage);
        continue;
      }
      if (stopped?.state === "running") throw apiError("vm_busy", "Child workspace still has pending changes");
      if (stopped?.state === "lost") throw apiError("vm_lost", "Child workspace was lost before its final checkpoint");
    }
  }
}

/** Pin the source once, then recheck all destinations against each new host head before a single CAS write. */
export async function collectChildFiles(params: CollectChildFilesParams): Promise<{ collected: string[]; childCommit?: string; hostCommit?: string }> {
  const { env, tenantId, patterns, signal } = params;
  if (!patterns.length) return { collected: [] };
  const host = { ...params.host };
  const child = { ...params.child };
  if (host.repoId && !host.lineage) {
    const repo = await getTenantStub(env, tenantId).getRepo(host.repoId);
    host.lineage = repo.lineage;
    host.branch ||= repo.defaultRef || "refs/heads/main";
  }
  if (!host.repoId || !host.lineage) throw apiError("collect_no_host_repo", "Cannot collect files: host has no repository");
  if (child.repoId && !child.lineage) {
    child.lineage = child.repoId === host.repoId ? host.lineage : (await getTenantStub(env, tenantId).getRepo(child.repoId)).lineage;
  }
  if (!child.repoId || !child.lineage || child.lineage !== host.lineage) {
    throw apiError("collect_cross_lineage_unsupported", "Cannot collect files across separate or forked repositories (child must share the host repository lineage)");
  }

  const cfs = new CamelFsClient(env, tenantId);
  const childCommit = await pinChildHead(cfs, child.lineage, child, signal);
  const tree = await cfs.ls(child.lineage, { at: childCommit, path: "", recursive: true });
  const items = tree.entries
    .filter((e) => e.type === "file" && /^[0-9a-f]{64}$/.test(e.hash) && matchCollectPatterns(patterns, e.path))
    .map(({ path, hash, mode }) => ({ srcPath: path, destPath: resolveCollectDestination(path, params), hash, mode }))
    .sort((a, b) => a.destPath < b.destPath ? -1 : a.destPath > b.destPath ? 1 : 0);
  const collected = items.map((i) => i.destPath);
  if (!items.length) return { collected, childCommit };
  if (new Set(collected).size !== items.length) throw apiError("collect_path_conflict", "Duplicate collection destination");
  if (host.workspace) assertWorkspaceWritable(host.workspace, { puts: collected.map((path) => ({ path })) });

  const writes = items.filter((i) => child.branch !== host.branch || i.srcPath !== i.destPath);
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    const expectedCommit = await head(cfs, host.lineage, host.branch, "Host");
    if (!writes.length) return { collected, childCommit, hostCommit: expectedCommit };
    const hostTree = await cfs.ls(host.lineage, { at: expectedCommit, path: "", recursive: true });
    const files = new Set<string>();
    const dirs = new Set<string>();
    for (const entry of hostTree.entries) {
      // A symlink also blocks writes at or below its path.
      (entry.type === "dir" ? dirs : files).add(entry.path);
      for (const parent of parents(entry.path)) dirs.add(parent);
    }
    for (const { srcPath, destPath } of writes) {
      if (files.has(destPath) || dirs.has(destPath) || [...parents(destPath)].some((p) => files.has(p))) {
        throw apiError("collect_path_conflict", `Cannot collect '${srcPath}' to '${destPath}': destination already exists on host branch '${host.branch}'`);
      }
    }
    try {
      const result = await cfs.write(host.lineage, {
        ref: host.branch,
        expectedCommit,
        ...(host.agentId ? { holder: host.agentId } : {}),
        author: params.author ?? (host.agentId ? `agent:${host.agentId}` : "system"),
        message: params.message ?? `collect ${writes.length} file(s) from ${child.branch}`,
        puts: writes.map((i) => ({ path: i.destPath, blob: i.hash, mode: i.mode })),
      });
      return { collected, childCommit, hostCommit: result.commit };
    } catch (err) {
      const api = extractApiError(err);
      if (api?.status !== 409 || api.code !== "cas_conflict" || attempt >= COLLECT_CAS_MAX_ATTEMPTS) throw err;
      await sleep(15 + Math.floor(Math.random() * 35), signal);
    }
  }
}

/** Best effort, only after the caller has persisted the result and retired the ephemeral agent. */
export async function deleteCollectedChildBranch(params: {
  env: Env;
  tenantId: string;
  lineage: string | null | undefined;
  childBranch: string | null | undefined;
  hostBranch: string | null | undefined;
  childAgentId?: string;
}): Promise<void> {
  const { env, tenantId, lineage, childBranch, hostBranch, childAgentId } = params;
  if (!lineage || !childBranch?.startsWith("refs/heads/sub/") || childBranch === hostBranch) return;
  try {
    await new CamelFsClient(env, tenantId).updateRef(lineage, {
      ref: childBranch, delete: true, ...(childAgentId ? { holder: childAgentId } : {}),
    });
  } catch (error) {
    if (extractApiError(error)?.status !== 404) {
      logEvent("collect_branch_cleanup_failed", { tenantId, childAgentId, childBranch, error }, { level: "warn" });
    }
  }
}
