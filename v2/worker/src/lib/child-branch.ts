import { CamelFsClient } from "../camelfs.ts";
import type { getTenantStub } from "../tenant-rpc.ts";
import { ApiError, type Env } from "../types.ts";

/**
 * Resolves a child agent's branch ref name on the parent's lineage.
 *
 * - `undefined`, `""`, or `"new"` (default): `refs/heads/sub/<slug>` derived from `childKey`, preserving `handleId`
 *   when `childKey` would otherwise be truncated past 96 characters.
 * - Any other string: normalized under `refs/heads/` and validated against traversal or malformed segments.
 */
export function normalizeChildBranchRef(
  requested: string | undefined,
  childKey: string,
  handleId: string,
): string {
  const trimmed = requested?.trim() ?? "";
  if (!trimmed || trimmed === "new") {
    const rawSlug = childKey
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^\.+|\.+$/g, "")
      .replace(/^-+|-+$/g, "");
    const slug = !rawSlug
      ? handleId
      : rawSlug.length <= 96
        ? rawSlug
        : `${rawSlug.slice(0, 72).replace(/-+$/, "")}-${handleId}`;
    return `refs/heads/sub/${slug}`;
  }
  const normalized = trimmed.startsWith("refs/") ? trimmed : `refs/heads/${trimmed}`;
  if (
    !normalized.startsWith("refs/heads/") ||
    normalized.length > 200 ||
    normalized.endsWith("/") ||
    normalized.includes("//") ||
    normalized.includes("\\") ||
    normalized.includes("..")
  ) {
    throw new ApiError(400, "invalid_request", `Invalid child branch '${requested}'`);
  }
  const tail = normalized.slice("refs/heads/".length);
  const segments = tail.split("/");
  if (
    !tail ||
    !/^[A-Za-z0-9._/-]+$/.test(tail) ||
    segments.some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("."))
  ) {
    throw new ApiError(400, "invalid_request", `Invalid child branch '${requested}'`);
  }
  return normalized;
}

export interface ProvisionChildWorkspaceOptions {
  env: Env;
  tenantId: string;
  tenantStub: Pick<ReturnType<typeof getTenantStub>, "getRepo" | "createRepo">;
  /** Parent agent's repository/lineage/branch settings. */
  parent: {
    repoId: string | null;
    lineage: string | null;
    branch: string;
  };
  childKey: string;
  handleId: string;
  /** Existing child index record when re-delegating to an existing child key. */
  existingChild?: {
    repoId?: string | null;
    branch?: string | null;
  } | null;
  /** When true, fork the parent's lineage into a separate repository instead of branching on the parent's lineage. */
  forkRepo?: boolean;
  /**
   * Branch policy on the parent's repository:
   * - omitted or `"new"` (default): create a lightweight branch `refs/heads/sub/<slug>` at the parent's head commit.
   * - `"shared"`: explicit opt-out sharing the parent's branch directly (subject to single-holder ref leases).
   * - explicit branch name (e.g. `"refs/heads/worker-1"` or `"worker-1"`): create if missing and use that ref.
   */
  branch?: string;
}

export interface ProvisionChildWorkspaceResult {
  repoId: string | null;
  /** `undefined` means preserve the existing child agent's stored lineage unchanged. */
  lineage: string | null | undefined;
  branch: string;
}

/**
 * Provisions a child agent's repository and branch from its parent (shared by `delegate`, `spawn_agent`, and workflow
 * fan-out children).
 *
 * By default, when the parent has a repository/lineage, each child gets its own lightweight branch
 * (`refs/heads/sub/<slug>`) on the parent's lineage pointing at the parent's current branch head via
 * `CamelfsLineageDO.setRef` (one SQLite row, zero extra Durable Objects or R2 copies, and zero lease contention with
 * the parent's branch or sibling branches). Parallel children using `bash` or file tools therefore never hit
 * `409 ref_leased`, and the parent can read any child's files via `at: child.branch` or `repo_diff`.
 *
 * - `forkRepo: true` creates a full forked lineage and separate repo (isolated history and storage).
 * - `branch: "shared"` opts out and shares the parent's branch directly.
 * - Re-delegating to an existing child without explicit `forkRepo`/`branch` preserves its existing repo and branch.
 * - When the parent has no repository yet, the child receives `repoId: null, lineage: null` so pure-LLM children pay
 *   zero storage overhead and bash children lazily provision their own independent lineages.
 */
export async function provisionChildWorkspace(
  opts: ProvisionChildWorkspaceOptions,
): Promise<ProvisionChildWorkspaceResult> {
  const { env, tenantId, tenantStub, parent, childKey, handleId, existingChild, forkRepo, branch } = opts;
  const parentRepoId = parent.repoId;
  let parentLineage = parent.lineage;
  if (parentRepoId && !parentLineage) {
    const repo = await tenantStub.getRepo(parentRepoId);
    parentLineage = repo.lineage;
  }

  const requestedBranch = branch?.trim();
  if (existingChild && !forkRepo && branch === undefined) {
    const childRepoId = existingChild.repoId ?? parentRepoId;
    const childBranch = existingChild.branch || parent.branch;
    const childLineage = childRepoId === parentRepoId ? parentLineage : undefined;
    return { repoId: childRepoId, lineage: childLineage, branch: childBranch };
  }

  if (forkRepo && parentLineage) {
    const cfs = new CamelFsClient(env, tenantId);
    const forked = await cfs.forkLineage(parentLineage, { sourceRef: parent.branch });
    const repoRec = await tenantStub.createRepo({
      name: `${childKey}-fork`,
      existingLineage: forked.lineage,
      defaultRef: forked.ref,
      commit: forked.commit,
    });
    return { repoId: repoRec.repoId, lineage: repoRec.lineage, branch: repoRec.defaultRef };
  }

  if (parentLineage && requestedBranch === "shared") {
    return { repoId: parentRepoId, lineage: parentLineage, branch: parent.branch };
  }

  if (parentLineage) {
    const childBranch = normalizeChildBranchRef(branch, childKey, handleId);
    const cfs = new CamelFsClient(env, tenantId);
    const existingRefs = await cfs.listRefs(parentLineage, childBranch);
    if (!existingRefs.refs.some((r) => r.name === childBranch)) {
      const parentRefs = await cfs.listRefs(parentLineage, parent.branch);
      const head = parentRefs.refs.find((r) => r.name === parent.branch) ?? parentRefs.refs[0];
      if (!head) {
        throw new Error(`Parent branch '${parent.branch}' not found in lineage '${parentLineage}'`);
      }
      await cfs.updateRef(parentLineage, {
        ref: childBranch,
        commit: head.commit,
      });
    }
    return { repoId: parentRepoId, lineage: parentLineage, branch: childBranch };
  }

  const childBranch =
    requestedBranch && requestedBranch !== "new" && requestedBranch !== "shared"
      ? normalizeChildBranchRef(branch, childKey, handleId)
      : parent.branch;
  return { repoId: null, lineage: null, branch: childBranch };
}
