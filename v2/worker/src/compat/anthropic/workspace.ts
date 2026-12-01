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
 * Metadata, not a new `config` field, so the official SDKs send it without casts.
 */
import { isRestricted, normalizeWorkspaceAccess, type WorkspaceAccess } from "../../lib/workspace-access.ts";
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

/** The camelRun `workspace` for a session in `environment` (undefined: writable). */
export function sessionWorkspace(environment: Json): WorkspaceAccess | undefined {
  const fromEnv = environmentWorkspace(environment.metadata);
  return isRestricted(fromEnv) ? fromEnv : undefined;
}
