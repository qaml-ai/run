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
   * @deprecated Root-in-userns ("root users") is always on for Cloudflare sandboxes: commands run as root of the VM's
   * own user namespace, with uids and gids 0-65535 (`useradd`, `su`, `chown` to any of them, services that drop
   * privileges), in a root filesystem of their own whose changes outside `/workspace` last as long as the VM. Accepted
   * in the API schema for compatibility and ignored on Cloudflare backends (still refused with `501
   * workspace_root_users_unsupported` if explicitly set on a non-Cloudflare backend).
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

/** `restriction` plus the session and memory directory flags of `from` (only when true). */
function withLinks(restriction: WorkspaceAccess, from: WorkspaceAccess | undefined): WorkspaceAccess {
  return {
    ...restriction,
    ...(from?.sessionDir === true ? { sessionDir: true } : {}),
    ...(from?.memoryDir === true ? { memoryDir: true } : {}),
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
  return isRestricted(access) || access?.sessionDir === true || access?.memoryDir === true;
}

/**
 * Stable identity of a policy: a VM booted under one key is never reused under another. "" = writable, plain.
 * `sd;` (session directory), then `md;` (memory directory) prefix the restriction. Root users is always on for
 * Cloudflare sandboxes so no `ru;` prefix is emitted; `accessFromKey` still strips a legacy `ru;` prefix when reading
 * stored keys from #1729.
 */
export function workspaceAccessKey(access: WorkspaceAccess | undefined): string {
  // `rp;` + percent-encoded JSON is unambiguous for any path (including newlines and `|`) and contains no `|`.
  // Older code reads `rp;` as an unknown flag prefix and fails closed to read-only. `rop:` keys are legacy.
  const base = access?.readOnly
    ? "ro"
    : access?.readOnlyPaths?.length
      ? `rp;${encodeURIComponent(JSON.stringify(access.readOnlyPaths))}`
      : "";
  return `${access?.sessionDir ? "sd;" : ""}${access?.memoryDir ? "md;" : ""}${base}`;
}

function readOnlyPathsFromKey(payload: string): WorkspaceAccess {
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(payload));
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((p) => typeof p === "string" && p.length > 0)) {
      return { readOnlyPaths: parsed };
    }
  } catch {
    // fall through: fail closed
  }
  return { readOnly: true };
}

export function accessFromKey(key: string | null | undefined): WorkspaceAccess {
  let base = key ?? "";
  // Legacy #1729 prefix: root users is now always on for Cloudflare sandboxes, so strip it and keep the rest.
  if (base.startsWith("ru;")) base = base.slice(3);
  const sessionDir = base.startsWith("sd;");
  if (sessionDir) base = base.slice(3);
  const memoryDir = base.startsWith("md;");
  if (memoryDir) base = base.slice(3);
  if (base.startsWith("rp;")) return withLinks(readOnlyPathsFromKey(base.slice(3)), { sessionDir, memoryDir });
  // Fail closed: a key from newer code (a flag prefix this code does not know, e.g. after a rollback) is read-only,
  // never writable. The lineage DO's write check reads stored keys with this.
  if (/^[a-z]{2};/.test(base)) return { readOnly: true };
  const out: WorkspaceAccess =
    base === "ro" ? { readOnly: true } : base.startsWith("rop:") ? { readOnlyPaths: base.slice(4).split("\n").filter(Boolean) } : {};
  return withLinks(out, { sessionDir, memoryDir });
}

/** Same canonical form as normalizeRelPath (camelfs/objects.ts): resolves `.`/`..`, and null for a path escaping the root. */
function cleanRel(path: string): string | null {
  const parts: string[] = [];
  for (const part of path.trim().replaceAll("\\", "/").replace(/^\/workspace(?=\/|$)/, "").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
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
  if (rel === null) return true; // escapes the workspace root: fail closed, never writable
  if (alwaysWritable(rel)) return false;
  if (access?.readOnly) return true;
  return (access?.readOnlyPaths ?? []).some((p) => rel === p || rel.startsWith(`${p}/`));
}

/** deniesWrite plus ancestors of a read-only path (removing or renaming one takes the subtree with it). */
export function deniesRemove(access: WorkspaceAccess | undefined, path: string): boolean {
  if (!isRestricted(access)) return false;
  if (deniesWrite(access, path)) return true;
  const rel = cleanRel(path);
  if (rel === null) return true;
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

/**
 * Refuses an explicit `workspace.rootUsers: true` request on a non-Cloudflare backend (`501
 * workspace_root_users_unsupported`). Default agents without `rootUsers: true` continue working on non-Cloudflare
 * backends; on Cloudflare sandboxes root users is always on so the field is accepted and ignored.
 */
export function assertRootUsersSupported(raw: unknown, nativeCloudflare: boolean): void {
  if (nativeCloudflare) return;
  if (raw && typeof raw === "object" && !Array.isArray(raw) && (raw as { rootUsers?: unknown }).rootUsers === true) {
    throw new ApiError(
      501,
      "workspace_root_users_unsupported",
      "This camelfs backend cannot run root users (workspace.rootUsers); it needs the Cloudflare Containers backend",
    );
  }
}
