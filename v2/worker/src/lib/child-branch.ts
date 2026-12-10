import { CamelFsClient, resolveForkSourceCommit } from "../camelfs.ts";
import type { getTenantStub } from "../tenant-rpc.ts";
import { ApiError, type Env } from "../types.ts";
import { isRestricted, type WorkspaceAccess } from "./workspace-access.ts";

const CHILD_BRANCH_PREFIX = "refs/heads/sub/";

/**
 * Resolves a child agent's branch ref name on the parent's lineage.
 *
 * Every non-`"shared"` child branch is strictly namespaced under `refs/heads/sub/` so a child agent cannot attach
 * to or overwrite another sibling's or unrelated agent's branch on a shared repository:
 * - `undefined`, `""`, or `"new"` (default): `refs/heads/sub/<slug>` derived from `childKey`, preserving `handleId`
 *   when `childKey` would otherwise be truncated past 96 characters.
 * - Any other string: `"worker-1"` or `"refs/heads/sub/worker-1"` normalizes to `"refs/heads/sub/worker-1"`.
 *   Refs outside `refs/heads/sub/` (e.g. `"refs/heads/main"`, `"refs/heads/other"`, `"refs/tags/v1"`) and traversal
 *   segments are rejected with `400 invalid_request`.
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
    return `${CHILD_BRANCH_PREFIX}${slug}`;
  }
  let tail: string;
  if (trimmed.startsWith(CHILD_BRANCH_PREFIX)) {
    tail = trimmed.slice(CHILD_BRANCH_PREFIX.length);
  } else if (trimmed.startsWith("refs/") || trimmed === "refs") {
    throw new ApiError(
      400,
      "invalid_request",
      `Invalid child branch '${requested}': explicit child branches must stay under ${CHILD_BRANCH_PREFIX} (or use 'new' / 'shared')`,
    );
  } else {
    tail = trimmed;
  }
  const normalized = `${CHILD_BRANCH_PREFIX}${tail}`;
  if (
    normalized.length > 200 ||
    tail.startsWith("/") ||
    tail.endsWith("/") ||
    tail.includes("//") ||
    tail.includes("\\") ||
    tail.includes("..")
  ) {
    throw new ApiError(400, "invalid_request", `Invalid child branch '${requested}'`);
  }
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
  /** Parent agent's repository/lineage/branch/workspace settings. */
  parent: {
    agentId?: string;
    repoId: string | null;
    lineage: string | null;
    branch: string;
    workspace?: WorkspaceAccess;
    /** Default branch policy (`"new"` for native `/v2` agents; `"shared"` for CMA/OpenAI facade sessions). */
    defaultBranch?: "new" | "shared";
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
   * - omitted: uses `parent.defaultBranch ?? "new"`.
   * - `"new"`: create a lightweight branch `refs/heads/sub/<slug>` at the parent's head commit.
   * - `"shared"`: explicit opt-out sharing the parent's branch directly (subject to single-holder ref leases).
   * - explicit branch name (e.g. `"worker-1"` or `"refs/heads/sub/worker-1"`): create if missing under `refs/heads/sub/`.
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
 * By default for native `/v2` agents (`parent.defaultBranch !== "shared"`), when the parent has a writable
 * repository/lineage, each child gets its own lightweight branch (`refs/heads/sub/<slug>`) on the parent's lineage
 * pointing at the parent's exact branch head via `CamelfsLineageDO.setRef` (one SQLite row, zero extra Durable Objects
 * or R2 copies, and zero lease contention with the parent's branch or sibling branches). Parallel children using
 * `bash` or file tools therefore never hit `409 ref_leased`, and the parent can read any child's files via
 * `at: child.branch` or `repo_diff`.
 *
 * - Read-only workspace policy: if the parent has a restricted `workspace` policy (`readOnly` / `readOnlyPaths`),
 *   default delegation skips ref creation and reuses `parent.branch` (passing `holder: parent.agentId` on any
 *   `updateRef` call so `CamelfsLineageDO.setRef` also enforces `holderPolicies` in defense-in-depth).
 * - Explicit child branches are strictly namespaced under `refs/heads/sub/`; only `"shared"` reuses `parent.branch`.
 * - `forkRepo: true` creates a full forked lineage and separate repo (isolated history and storage); re-delegating to
 *   an existing child that already owns a forked repo preserves that repo instead of creating duplicate forks on resume.
 * - CMA and OpenAI facade sessions set `parent.defaultBranch: "shared"` so child writes land on the session branch for
 *   `/mnt/session/outputs/` and `/workspace/outputs/` artifact publishing.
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

  // Preserve an existing child's forked repo on re-delegation / workflow resume instead of duplicating forks.
  if (existingChild && forkRepo && existingChild.repoId && existingChild.repoId !== parentRepoId) {
    return {
      repoId: existingChild.repoId,
      lineage: undefined,
      branch: existingChild.branch || parent.branch,
    };
  }

  if (existingChild && !forkRepo && branch === undefined) {
    const childRepoId = existingChild.repoId ?? parentRepoId;
    const childBranch = existingChild.branch || parent.branch;
    const childLineage = childRepoId === parentRepoId ? parentLineage : undefined;
    return { repoId: childRepoId, lineage: childLineage, branch: childBranch };
  }

  if (forkRepo && parentLineage) {
    const cfs = new CamelFsClient(env, tenantId);
    const forked = await cfs.forkLineage(parentLineage, { sourceRef: parent.branch });
    const atCommit = await resolveForkSourceCommit(cfs, parentLineage, parent.branch, forked);
    const repoRec = await tenantStub.createRepo({
      name: `${childKey}-fork`,
      existingLineage: forked.lineage,
      defaultRef: forked.ref,
      commit: forked.commit,
      forkedFrom: {
        repoId: parentRepoId ?? null,
        lineage: parentLineage,
        sourceRef: parent.branch,
        atCommit,
        source: "agent",
        ...(parent.agentId ? { actor: `agent:${parent.agentId}` } : {}),
      },
    });
    return { repoId: repoRec.repoId, lineage: repoRec.lineage, branch: repoRec.defaultRef };
  }

  const effectiveBranchPolicy = requestedBranch || parent.defaultBranch || "new";
  const parentRestricted = isRestricted(parent.workspace);

  if (parentLineage && effectiveBranchPolicy === "shared") {
    return { repoId: parentRepoId, lineage: parentLineage, branch: parent.branch };
  }

  // A parent with a read-only workspace policy cannot create/move refs: default delegation reuses parent.branch.
  // An explicit non-default branch request on a restricted workspace falls through to updateRef with `holder` set
  // (or fails closed) so read-only policy is never bypassed.
  if (parentLineage && parentRestricted && (!requestedBranch || requestedBranch === "new")) {
    return { repoId: parentRepoId, lineage: parentLineage, branch: parent.branch };
  }

  if (parentLineage) {
    const childBranch = normalizeChildBranchRef(requestedBranch || undefined, childKey, handleId);
    const cfs = new CamelFsClient(env, tenantId);
    const existingRefs = await cfs.listRefs(parentLineage, childBranch);
    if (!existingRefs.refs.some((r) => r.name === childBranch)) {
      const parentRefs = await cfs.listRefs(parentLineage, parent.branch);
      // Require exact ref match (listRefs is prefix-matched; never silently branch from an unrelated prefix sibling).
      const head = parentRefs.refs.find((r) => r.name === parent.branch);
      if (!head) {
        throw new Error(`Parent branch '${parent.branch}' not found in lineage '${parentLineage}'`);
      }
      await cfs.updateRef(parentLineage, {
        ref: childBranch,
        commit: head.commit,
        ...(parent.agentId ? { holder: parent.agentId } : {}),
      });
    }
    return { repoId: parentRepoId, lineage: parentLineage, branch: childBranch };
  }

  const childBranch =
    requestedBranch && requestedBranch !== "new" && requestedBranch !== "shared"
      ? normalizeChildBranchRef(requestedBranch, childKey, handleId)
      : parent.branch;
  return { repoId: null, lineage: null, branch: childBranch };
}
