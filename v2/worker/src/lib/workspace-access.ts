/**
 * Read-only workspaces: what an agent's sandbox may change in `/workspace`.
 *
 * Enforced in the container (camelfsd mounts the overlay, or bind mounts each read-only path,
 * MS_RDONLY), so it holds for `bash` and everything it runs, not only for the file tools. Writes
 * that do not go through the container (the file tools, codemode `fs.*`, browser screenshots,
 * dreaming, the facades' uploads as the agent) are checked by the lineage DO: the AgentDO records
 * its policy there per holder (`CamelfsLineageDO.setHolderAccess`, from `ensureAgentRepository`),
 * and every write, restore and ref move by that holder is checked against it, VM or no VM. The
 * Worker-side tools check the same policy first so the model reads a clear `workspace_read_only`.
 *
 * Mirrors `NormalizeAccess` in v2/camelfsd/internal/cfcontainer/access.go.
 */
import { ApiError } from "../types.ts";

export interface WorkspaceAccess {
  /** Nothing the agent runs can change `/workspace`, and nothing is checkpointed. */
  readOnly?: boolean;
  /** Workspace-relative subtrees that are read-only; the rest of the workspace stays writable. */
  readOnlyPaths?: string[];
  /**
   * Claude Managed Agents' session directory: in the sandbox `/mnt/session` is the workspace's `mnt/session/`, and
   * `mnt/session/outputs/` exists (when the workspace is writable). Not a restriction; it is part of the VM's policy
   * so a VM booted without it is never reused for an agent that needs it.
   */
  sessionDir?: boolean;
  /**
   * Claude Managed Agents' memory stores: in the sandbox `/mnt/memory` is the workspace's `mnt/memory/`, so each
   * attached store is at its `mount_path` (`/mnt/memory/<slug>/`). Not a restriction (a `read_only` store is a
   * `readOnlyPaths` entry, which holds through the link); like `sessionDir` it is part of the VM's policy. Only a
   * dedicated container can link it: anywhere else the mount is refused (`memory_dir_unsupported`).
   */
  memoryDir?: boolean;
  /**
   * Root users (opt-in, prototype): commands run as root of the VM's own user namespace, with uids and gids 0-65535
   * (`useradd`, `su`, `chown` to any of them, services that drop privileges), in a root filesystem of their own whose
   * changes outside `/workspace` last as long as the VM. Not a restriction; part of the VM's policy so a VM booted
   * without it is never reused for an agent that needs it, and the reverse. Needs the Cloudflare Containers backend.
   * Threat model: v2/docs/CAMELFS_SECURITY.md, "Root users".
   */
  rootUsers?: boolean;
}

export const MAX_READ_ONLY_PATHS = 16;

/** Cleans, dedupes and sorts; a path nested under another listed path is dropped. Throws 400 on a bad path. */
export function normalizeWorkspaceAccess(raw: unknown): WorkspaceAccess {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", "workspace: expected an object { readOnly?, readOnlyPaths?, sessionDir?, memoryDir?, rootUsers? }");
  }
  const input = raw as { readOnly?: unknown; readOnlyPaths?: unknown; sessionDir?: unknown; memoryDir?: unknown; rootUsers?: unknown };
  for (const k of ["sessionDir", "memoryDir", "rootUsers"] as const) {
    if (input[k] !== undefined && input[k] !== null && typeof input[k] !== "boolean") {
      throw new ApiError(400, "invalid_request", `workspace.${k}: expected a boolean`);
    }
  }
  return withLinks(normalizeRestriction(input), input as WorkspaceAccess);
}

/** `restriction` plus the session and memory directory and root users flags of `from` (only when true). */
function withLinks(restriction: WorkspaceAccess, from: WorkspaceAccess | undefined): WorkspaceAccess {
  return {
    ...restriction,
    ...(from?.sessionDir === true ? { sessionDir: true } : {}),
    ...(from?.memoryDir === true ? { memoryDir: true } : {}),
    ...(from?.rootUsers === true ? { rootUsers: true } : {}),
  };
}

function normalizeRestriction(input: { readOnly?: unknown; readOnlyPaths?: unknown }): WorkspaceAccess {
  if (input.readOnly !== undefined && typeof input.readOnly !== "boolean") {
    throw new ApiError(400, "invalid_request", "workspace.readOnly: expected a boolean");
  }
  if (input.readOnly) return { readOnly: true };
  if (input.readOnlyPaths === undefined || input.readOnlyPaths === null) return {};
  if (!Array.isArray(input.readOnlyPaths) || input.readOnlyPaths.some((p) => typeof p !== "string")) {
    throw new ApiError(400, "invalid_request", "workspace.readOnlyPaths: expected an array of strings");
  }
  if (input.readOnlyPaths.length > MAX_READ_ONLY_PATHS) {
    throw new ApiError(400, "invalid_request", `workspace.readOnlyPaths: at most ${MAX_READ_ONLY_PATHS} paths`);
  }
  const cleaned: string[] = [];
  for (const raw of input.readOnlyPaths as string[]) {
    let p = raw.trim().replace(/\\/g, "/");
    if (p === "/workspace" || p.startsWith("/workspace/")) p = p.slice("/workspace".length);
    const parts = p.split("/").filter((s) => s && s !== ".");
    if (parts.length === 0) return { readOnly: true };
    if (parts.includes("..") || p.includes("\0")) {
      throw new ApiError(400, "invalid_request", `workspace.readOnlyPaths: invalid path '${raw}'`);
    }
    cleaned.push(parts.join("/"));
  }
  cleaned.sort();
  const out: string[] = [];
  for (const p of cleaned) {
    const last = out[out.length - 1];
    if (last !== undefined && (p === last || p.startsWith(`${last}/`))) continue;
    out.push(p);
  }
  return out.length ? { readOnlyPaths: out } : {};
}

export function isRestricted(access: WorkspaceAccess | undefined): boolean {
  return Boolean(access?.readOnly || access?.readOnlyPaths?.length);
}

/**
 * Whether the policy asks anything of the VM (a restriction, the session or the memory directory): it must be sent
 * and kept.
 */
export function hasWorkspacePolicy(access: WorkspaceAccess | undefined): boolean {
  return isRestricted(access) || access?.sessionDir === true || access?.memoryDir === true || access?.rootUsers === true;
}

/**
 * Stable identity of a policy: a VM booted under one key is never reused under another. "" = writable, plain.
 * `ru;` (root users), then `sd;` (session directory), then `md;` (memory directory) prefix the restriction.
 */
export function workspaceAccessKey(access: WorkspaceAccess | undefined): string {
  const base = access?.readOnly ? "ro" : access?.readOnlyPaths?.length ? `rop:${access.readOnlyPaths.join("\n")}` : "";
  return `${access?.rootUsers ? "ru;" : ""}${access?.sessionDir ? "sd;" : ""}${access?.memoryDir ? "md;" : ""}${base}`;
}

export function accessFromKey(key: string | null | undefined): WorkspaceAccess {
  let base = key ?? "";
  const rootUsers = base.startsWith("ru;");
  if (rootUsers) base = base.slice(3);
  const sessionDir = base.startsWith("sd;");
  if (sessionDir) base = base.slice(3);
  const memoryDir = base.startsWith("md;");
  if (memoryDir) base = base.slice(3);
  // Fail closed: a key from newer code (a flag prefix this code does not know, e.g. after a rollback) is read-only,
  // never writable. The lineage DO's write check reads stored keys with this.
  if (/^[a-z]{2};/.test(base)) return { readOnly: true };
  const out: WorkspaceAccess =
    base === "ro" ? { readOnly: true } : base.startsWith("rop:") ? { readOnlyPaths: base.slice(4).split("\n").filter(Boolean) } : {};
  return withLinks(out, { sessionDir, memoryDir, rootUsers });
}

/** Same canonical form as normalizeRelPath (camelfs/objects.ts), so a check cannot be dodged by spelling. */
function cleanRel(path: string): string {
  return path
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/workspace(?=\/|$)/, "")
    .split("/")
    .filter((s) => s && s !== ".")
    .join("/");
}

/**
 * Workspace subtrees that stay writable under any policy. Empty today. This is the hook for one that must (for
 * example Managed Agents' `/mnt/session/outputs` under a read-only workspace): add it here, which every Worker-side
 * check and the lineage DO use, and give it a writable mount in camelfsd (`internal/cfcontainer/access.go`), or bash
 * and the file tools disagree about it.
 */
export const WRITABLE_UNDER_READ_ONLY: readonly string[] = [];

function alwaysWritable(rel: string): boolean {
  return WRITABLE_UNDER_READ_ONLY.some((p) => rel === p || rel.startsWith(`${p}/`));
}

/** Whether changing the repo-relative `path` is refused. */
export function deniesWrite(access: WorkspaceAccess | undefined, path: string): boolean {
  if (!isRestricted(access)) return false;
  const rel = cleanRel(path);
  if (alwaysWritable(rel)) return false;
  if (access?.readOnly) return true;
  return (access?.readOnlyPaths ?? []).some((p) => rel === p || rel.startsWith(`${p}/`));
}

/** deniesWrite plus ancestors of a read-only path (removing or renaming one takes the subtree with it). */
export function deniesRemove(access: WorkspaceAccess | undefined, path: string): boolean {
  if (deniesWrite(access, path)) return true;
  const rel = cleanRel(path);
  return (access?.readOnlyPaths ?? []).some((p) => rel === "" || p.startsWith(`${rel}/`));
}

export function workspaceReadOnlyError(path?: string): ApiError {
  return new ApiError(
    403,
    "workspace_read_only",
    path
      ? `workspace_read_only: '${path}' is in a read-only part of the workspace`
      : "workspace_read_only: the workspace is read-only; write to /tmp instead",
  );
}

/** Throws `workspace_read_only` (403) when an agent tool's write would change read-only content. */
export function assertWorkspaceWritable(
  access: WorkspaceAccess | undefined,
  req: { puts?: Array<{ path: string }>; deletes?: string[]; moves?: Array<{ from: string; to: string }>; wholeTree?: boolean },
): void {
  if (!isRestricted(access)) return;
  // A restore or checkpoint acts on the whole tree, read-only paths included.
  if (req.wholeTree) throw workspaceReadOnlyError();
  const denied = deniedWritePath(access, req);
  if (denied !== null) throw workspaceReadOnlyError(denied || undefined);
}

/** First path of a write request that the policy refuses, or null. */
export function deniedWritePath(
  access: WorkspaceAccess | undefined,
  req: { puts?: Array<{ path: string }>; deletes?: string[]; moves?: Array<{ from: string; to: string }> },
): string | null {
  if (!isRestricted(access)) return null;
  for (const p of req.puts ?? []) if (deniesWrite(access, p.path)) return p.path;
  for (const p of req.deletes ?? []) if (deniesRemove(access, p)) return p;
  for (const m of req.moves ?? []) {
    if (deniesRemove(access, m.from)) return m.from;
    if (deniesWrite(access, m.to)) return m.to;
  }
  return null;
}

/** What the root users gate reads (`CAMELFS_ROOT_USERS`, `CAMELFS_ROOT_USERS_TENANTS`). */
export interface RootUsersGateEnv {
  CAMELFS_ROOT_USERS?: string;
  CAMELFS_ROOT_USERS_TENANTS?: string;
}

/**
 * Root users is a prototype behind a gate: the deployment must set `CAMELFS_ROOT_USERS=on` and list the tenant in
 * `CAMELFS_ROOT_USERS_TENANTS` (comma-separated tenant ids; no wildcard). Anything else is
 * `403 workspace_root_users_not_enabled`. Checked when an agent is configured (when the tenant is known) and again by
 * the lineage DO before every VM boot, which every path goes through.
 */
export function rootUsersEnabled(env: RootUsersGateEnv, tenantId: string): boolean {
  if ((env.CAMELFS_ROOT_USERS ?? "off").trim() !== "on") return false;
  const allowed = (env.CAMELFS_ROOT_USERS_TENANTS ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  return tenantId !== "" && allowed.includes(tenantId);
}

export function assertRootUsersAllowed(env: RootUsersGateEnv, tenantId: string, access: WorkspaceAccess | null | undefined): void {
  if (access?.rootUsers !== true || rootUsersEnabled(env, tenantId)) return;
  throw new ApiError(
    403,
    "workspace_root_users_not_enabled",
    "workspace.rootUsers is a prototype that is not enabled for this account (CAMELFS_ROOT_USERS, CAMELFS_ROOT_USERS_TENANTS)",
  );
}
