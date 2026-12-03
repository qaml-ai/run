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
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { ForbiddenError, toApiError, ValidationError } from "../effect/errors.ts";
import type { ApiError } from "../types.ts";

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
}

export const MAX_READ_ONLY_PATHS = 16;

const linkFlag = Schema.optional(Schema.NullOr(Schema.Boolean));
export const WorkspaceAccessFlagsSchema = Schema.Struct({
  sessionDir: linkFlag, memoryDir: linkFlag, readOnly: Schema.optional(Schema.Boolean),
});
const decodeFlags = Schema.decodeUnknownEffect(WorkspaceAccessFlagsSchema);
const isString = Schema.is(Schema.String);
const isPathList = Schema.is(Schema.declare<string[]>((value): value is string[] =>
  Array.isArray(value) && !value.some((path) => !isString(path)),
));
const invalid = (message: string) => new ValidationError({ code: "invalid_request", message });

export const normalizeWorkspaceAccessEffect = Effect.fn("WorkspaceAccess.normalize")(function*(raw: unknown) {
  if (raw == null) return {};
  if (!Predicate.isObject(raw)) {
    return yield* invalid("workspace: expected an object { readOnly?, readOnlyPaths?, sessionDir?, memoryDir? }");
  }
  const flags = yield* decodeFlags(raw).pipe(Effect.mapError(({ issue }) => {
    const field = issue._tag === "Composite" ? issue.issues[0] : issue;
    return invalid(`workspace.${field._tag === "Pointer" ? String(field.path[0]) : "readOnly"}: expected a boolean`);
  }));
  const restriction = flags.readOnly ? { readOnly: true } : yield* normalizeReadOnlyPaths(raw.readOnlyPaths);
  return withLinks(restriction, flags);
});

/** Cleans, dedupes and sorts; a path nested under another listed path is dropped. Throws 400 on a bad path. */
export function normalizeWorkspaceAccess(raw: unknown): WorkspaceAccess {
  return Effect.runSync(normalizeWorkspaceAccessEffect(raw).pipe(Effect.mapError(toApiError)));
}

function* normalizeReadOnlyPaths(paths: unknown): Effect.fn.Return<WorkspaceAccess, ValidationError> {
  if (paths == null) return {};
  if (!isPathList(paths)) return yield* invalid("workspace.readOnlyPaths: expected an array of strings");
  if (paths.length > MAX_READ_ONLY_PATHS) {
    return yield* invalid(`workspace.readOnlyPaths: at most ${MAX_READ_ONLY_PATHS} paths`);
  }
  const cleaned: string[] = [];
  for (const raw of paths) {
    const path = cleanRel(raw);
    if (!path) return { readOnly: true };
    if (/(^|\/)\.\.(\/|$)|\0/.test(path)) {
      return yield* invalid(`workspace.readOnlyPaths: invalid path '${raw}'`);
    }
    cleaned.push(path);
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

/** `restriction` plus the session and memory directory flags of `from` (only when true). */
function withLinks(restriction: WorkspaceAccess, flags: { sessionDir?: boolean | null; memoryDir?: boolean | null }): WorkspaceAccess {
  return {
    ...restriction,
    ...(flags.sessionDir === true ? { sessionDir: true } : {}),
    ...(flags.memoryDir === true ? { memoryDir: true } : {}),
  };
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
 * `sd;` (session directory) then `md;` (memory directory) prefix the restriction.
 */
export function workspaceAccessKey(access: WorkspaceAccess | undefined): string {
  const base = access?.readOnly ? "ro" : access?.readOnlyPaths?.length ? `rop:${access.readOnlyPaths.join("\n")}` : "";
  return `${access?.sessionDir ? "sd;" : ""}${access?.memoryDir ? "md;" : ""}${base}`;
}

export function accessFromKey(key: string | null | undefined): WorkspaceAccess {
  let base = key ?? "";
  const sessionDir = base.startsWith("sd;");
  if (sessionDir) base = base.slice(3);
  const memoryDir = base.startsWith("md;");
  if (memoryDir) base = base.slice(3);
  const out: WorkspaceAccess =
    base === "ro" ? { readOnly: true } : base.startsWith("rop:") ? { readOnlyPaths: base.slice(4).split("\n").filter(Boolean) } : {};
  return withLinks(out, { sessionDir, memoryDir });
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

const workspaceReadOnly = (path?: string) => new ForbiddenError({
  code: "workspace_read_only",
  message: path
    ? `workspace_read_only: '${path}' is in a read-only part of the workspace`
    : "workspace_read_only: the workspace is read-only; write to /tmp instead",
});

export function workspaceReadOnlyError(path?: string): ApiError {
  return toApiError(workspaceReadOnly(path));
}

type WorkspaceChanges = { puts?: Array<{ path: string }>; deletes?: string[]; moves?: Array<{ from: string; to: string }> };
type WriteRequest = WorkspaceChanges & { wholeTree?: boolean };
export const assertWorkspaceWritableEffect = Effect.fn("WorkspaceAccess.assertWritable")(function*(
  access: WorkspaceAccess | undefined, req: WriteRequest,
) {
  if (!isRestricted(access)) return;
  // A restore or checkpoint acts on the whole tree, read-only paths included.
  if (req.wholeTree) return yield* workspaceReadOnly();
  const denied = deniedWritePath(access, req);
  if (denied !== null) return yield* workspaceReadOnly(denied);
});

/** Throws `workspace_read_only` (403) when an agent tool's write would change read-only content. */
export function assertWorkspaceWritable(access: WorkspaceAccess | undefined, req: WriteRequest): void {
  Effect.runSync(assertWorkspaceWritableEffect(access, req).pipe(Effect.mapError(toApiError)));
}

/** First path of a write request that the policy refuses, or null. */
export function deniedWritePath(access: WorkspaceAccess | undefined, req: WorkspaceChanges): string | null {
  if (!isRestricted(access)) return null;
  for (const p of req.puts ?? []) if (deniesWrite(access, p.path)) return p.path;
  for (const p of req.deletes ?? []) if (deniesRemove(access, p)) return p;
  for (const m of req.moves ?? []) {
    if (deniesRemove(access, m.from)) return m.from;
    if (deniesWrite(access, m.to)) return m.to;
  }
  return null;
}
