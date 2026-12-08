/**
 * Managed Agents → camelRun read-only workspaces.
 *
 * In Managed Agents "read-only" is only tool selection: an agent with `write` and `edit` disabled can still write
 * with `bash`. camelRun keeps that meaning by default and adds a sandbox-enforced mode on the environment, since the
 * environment is where Managed Agents puts sandbox properties (networking, packages):
 *
 * - `metadata["camelrun.workspace"] = "read_only"` on an environment: every session in it gets a read-only
 *   workspace. Nothing it runs, bash included, can change `/workspace`; `/tmp` and `$HOME` stay writable scratch.
 * - `metadata["camelrun.read_only_paths"] = "ref,vendor/lib"`: only those workspace subtrees are read-only.
 *
 * Tool flags never imply it: an agent's toolset is tool selection only, as in Managed Agents.
 *
 * `/mnt/session/outputs/` is in the workspace, so a read-only workspace makes it read-only too (Managed Agents has no
 * read-only workspace to compare with). `camelrun.read_only_paths` leaves it writable unless it lists it.
 *
 * Metadata, not a new `config` field, so the official SDKs send it without casts.
 */
import { hasWorkspacePolicy, isRestricted, normalizeWorkspaceAccess, type WorkspaceAccess } from "../../lib/workspace-access.ts";
import { invalid } from "./errors.ts";

type Json = Record<string, unknown>;

export const WORKSPACE_KEY = "camelrun.workspace";
export const READ_ONLY_PATHS_KEY = "camelrun.read_only_paths";

/** The access an environment's metadata asks for. Throws `invalid_request_error` on a bad value. */
export function environmentWorkspace(metadata: unknown): WorkspaceAccess {
  const md = (metadata && typeof metadata === "object" ? metadata : {}) as Record<string, unknown>;
  const mode = md[WORKSPACE_KEY];
  const paths = md[READ_ONLY_PATHS_KEY];
  if (mode !== undefined && mode !== "read_only" && mode !== "read_write") {
    throw invalid(`metadata.${WORKSPACE_KEY} must be 'read_only' or 'read_write'`);
  }
  try {
    if (mode === "read_only") return normalizeWorkspaceAccess({ readOnly: true });
    if (typeof paths === "string" && paths.trim()) {
      return normalizeWorkspaceAccess({ readOnlyPaths: paths.split(",").map((p) => p.trim()).filter(Boolean) });
    }
  } catch (error) {
    throw invalid(`metadata.${READ_ONLY_PATHS_KEY}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {};
}

/**
 * The camelRun `workspace` for a session in `environment` (undefined: writable, no session directory).
 *
 * `sessionDir` gives the sandbox Managed Agents' `/mnt/session` (uploads and outputs, see `outputs.ts`). It needs the
 * Cloudflare Containers camelfs backend, so `sessionDirSupported` is false on any other (an HTTP camelfs server
 * refuses it); there the paths stay below `/workspace` and the docs say so.
 */
export function sessionWorkspace(environment: Json | null, sessionDirSupported: boolean): WorkspaceAccess | undefined {
  const fromEnv = environment ? environmentWorkspace(environment.metadata) : {};
  const access: WorkspaceAccess = isRestricted(fromEnv) ? { ...fromEnv } : {};
  if (sessionDirSupported) access.sessionDir = true;
  return hasWorkspacePolicy(access) ? access : undefined;
}

/**
 * `metadata["camelrun.idle_timeout_seconds"]`: how long the session's sandbox stays up after a command, in seconds
 * (camelRun's `sandbox.idleTimeoutSeconds`, lib/vm-idle.ts: 60 to 540 at the default size). On an environment it
 * applies to every new session in it; on a session's own metadata at creation it wins over the environment's. Read
 * when a session is created; the core upsert checks the bounds (`invalid_idle_timeout`).
 */
export const IDLE_TIMEOUT_KEY = "camelrun.idle_timeout_seconds";

/** The idle window `metadata` asks for (undefined: none). Throws `invalid_request_error` on a value that is not a whole number. */
export function metadataIdleTimeout(metadata: unknown, where: "environment" | "session"): number | undefined {
  const md = (metadata && typeof metadata === "object" ? metadata : {}) as Record<string, unknown>;
  const raw = md[IDLE_TIMEOUT_KEY];
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{1,6}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(n) || n <= 0) throw invalid(`${where} metadata.${IDLE_TIMEOUT_KEY} must be a whole number of seconds`);
  return n;
}
