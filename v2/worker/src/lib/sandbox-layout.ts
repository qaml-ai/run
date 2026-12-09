/**
 * Sandbox path layout (`sandbox.layout`): absolute directories such as /app, /logs or /opt/venv that every command of
 * the agent's sandbox sees (its bash tool, workflow `wf.bash` steps, setup commands and a run's `verify` command), as
 * in a Docker image. The layout is part of the environment (lib/sandbox-env.ts): its build makes the directories
 * before the setup steps, so they can install into them, and every VM booted from the environment gets them, made
 * once per VM by the sandbox daemon (camelfsd layout.go: bind mounts of workspace directories, made as root in the
 * container's own mount namespace). Commands pay nothing per call for it.
 *
 * Sources:
 * - `workspace` (path: workspace-relative, default the layout path without its leading '/'): the workspace's
 *   directory, committed like any workspace write. What the build left there seeds a new workspace's directory.
 * - `env`: a directory of the environment's snapshot: what the build installed there, on every VM; writes are lost
 *   when the VM stops.
 * - `tmp`: an empty directory on every VM start.
 *
 * Validated here and again by the daemon (validateLayout): a path is none of, inside none of and above none of the
 * system's and the sandbox's own trees.
 */
import { ApiError } from "../types.ts";

export type SandboxLayoutSource = "workspace" | "env" | "tmp";

export interface SandboxLayoutPath {
  source: SandboxLayoutSource;
  /** workspace: the workspace-relative directory (default: the layout path without its leading '/'). */
  path?: string;
}

export interface SandboxLayout {
  paths: Record<string, SandboxLayoutPath>;
  /** Where a VM's shell starts: a layout path or a directory below one (default: /workspace). */
  workdir?: string;
}

export const MAX_LAYOUT_PATHS = 16;
export const MAX_LAYOUT_DEPTH = 4;

/** Kept equal to camelfsd layout.go layoutProtected. */
export const LAYOUT_PROTECTED: readonly string[] = [
  "/bin", "/boot", "/camelfs", "/dev", "/etc", "/home", "/lib", "/lib32", "/lib64", "/libx32", "/proc", "/root", "/run", "/sbin",
  "/sys", "/tmp", "/usr", "/var", "/workspace", "/mnt/session", "/mnt/memory", "/opt/camelrun", "/nix", "/snap",
  "/lost+found",
];

const COMPONENT_RE = /^[A-Za-z0-9._+-]{1,128}$/;

function invalid(message: string): ApiError {
  return new ApiError(400, "invalid_request", message);
}

export function isUnderPath(p: string, dir: string): boolean {
  return p === dir || p.startsWith(dir + "/");
}

function cleanAbsolute(p: string): boolean {
  if (!p.startsWith("/") || p === "/" || p.endsWith("/") || p.includes("//")) return false;
  return p.slice(1).split("/").every((c) => c !== "." && c !== "..");
}

/** Why `p` cannot be a layout path, or null. */
export function layoutPathProblem(p: string): string | null {
  if (!cleanAbsolute(p)) return "must be an absolute, clean path other than /";
  const parts = p.slice(1).split("/");
  if (parts.length > MAX_LAYOUT_DEPTH) return `is deeper than ${MAX_LAYOUT_DEPTH} levels`;
  const bad = parts.find((c) => !COMPONENT_RE.test(c));
  if (bad !== undefined) return `'${bad.slice(0, 40)}' is not a plain name (letters, digits, '.', '_', '+', '-')`;
  const sys = LAYOUT_PROTECTED.find((s) => isUnderPath(p, s) || isUnderPath(s, p));
  if (sys) return `would cover ${sys}, which the system or the sandbox owns`;
  return null;
}

/** Validates `sandbox.layout` (`null` or absent: none). */
export function normalizeSandboxLayout(raw: unknown, field = "sandbox.layout"): SandboxLayout | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalid(`\`${field}\` must be an object ({ paths, workdir? }) or null`);
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (k !== "paths" && k !== "workdir") throw invalid(`\`${field}.${k}\` is not a layout field (paths, workdir)`);
  if (!r.paths || typeof r.paths !== "object" || Array.isArray(r.paths)) throw invalid(`\`${field}.paths\` must be an object of absolute paths`);
  const entries = Object.entries(r.paths as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_LAYOUT_PATHS) throw invalid(`\`${field}.paths\` holds 1 to ${MAX_LAYOUT_PATHS} paths`);
  const paths: Record<string, SandboxLayoutPath> = {};
  for (const [p, v] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const problem = layoutPathProblem(p);
    if (problem) throw invalid(`\`${field}.paths\`: ${p.slice(0, 100)} ${problem}`);
    const other = Object.keys(paths).find((o) => isUnderPath(p, o) || isUnderPath(o, p));
    if (other) throw invalid(`\`${field}.paths\`: ${other} and ${p} nest; make one of them`);
    const spec = typeof v === "string" ? { source: v } : v;
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw invalid(`\`${field}.paths.${p}\` must be { source: "workspace" | "env" | "tmp", path? }`);
    const { source, path, ...rest } = spec as Record<string, unknown>;
    if (Object.keys(rest).length) throw invalid(`\`${field}.paths.${p}.${Object.keys(rest)[0]}\` is not a layout path field (source, path)`);
    if (source !== "workspace" && source !== "env" && source !== "tmp") throw invalid(`\`${field}.paths.${p}.source\` must be "workspace", "env" or "tmp"`);
    if (path !== undefined && path !== null) {
      if (source !== "workspace") throw invalid(`\`${field}.paths.${p}.path\`: only a workspace source takes a path`);
      const rel = typeof path === "string" ? path.replace(/^\/workspace\/+/, "") : "";
      const parts = rel.split("/");
      if (!rel || rel.startsWith("/") || parts.some((c) => c === "." || c === ".." || c === ".git" || !COMPONENT_RE.test(c))) {
        throw invalid(`\`${field}.paths.${p}.path\` must be a directory inside /workspace (plain names, not .git)`);
      }
      paths[p] = rel === p.slice(1) ? { source } : { source, path: rel };
    } else {
      if (source === "workspace" && p.slice(1).split("/").includes(".git")) throw invalid(`\`${field}.paths.${p}\`: a workspace source cannot be .git`);
      paths[p] = { source };
    }
  }
  const out: SandboxLayout = { paths };
  if (r.workdir !== undefined && r.workdir !== null) {
    if (typeof r.workdir !== "string" || !cleanAbsolute(r.workdir)) throw invalid(`\`${field}.workdir\` must be an absolute, clean path`);
    if (!Object.keys(paths).some((p) => isUnderPath(r.workdir as string, p))) throw invalid(`\`${field}.workdir\` must be a layout path or inside one`);
    out.workdir = r.workdir;
  }
  return out;
}
