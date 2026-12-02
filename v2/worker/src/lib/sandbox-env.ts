/**
 * An agent's sandbox environment (`AgentConfig.sandbox`): packages and setup commands installed once, then reused by
 * every VM of every agent of the account with the same environment.
 *
 * The build runs in a container of its own, as the tenant (uid 1000, no_new_privs), into a tenant-owned prefix on PATH
 * (`/opt/camelrun/env`): pip into a venv, npm globally under the prefix, cargo, go and gem into it. Nothing installs as
 * root and there is no apt. The container's root filesystem is then snapshotted (Cloudflare `snapshotContainer`), and
 * VMs boot from that snapshot. The build runs under the agent's network policy: a limited agent's install reaches its
 * allowed hosts and, with `packageManagers: true` (required when it installs packages), the package-manager hosts.
 *
 * An environment is `pending` until built, then `ready` or `failed` (with the install log's tail). A command never
 * falls back to the bare image: it waits for a pending environment and fails on a failed one.
 */
import { ApiError } from "../types.ts";
import { sandboxNetworkKey, type NetworkPolicy } from "./network-policy.ts";

export const PACKAGE_KINDS = ["pip", "npm", "cargo", "go", "gem"] as const;
export type PackageKind = (typeof PACKAGE_KINDS)[number];

export interface SandboxSetupCommand {
  command: string;
  /** Absolute; `/workspace` (the default) is an empty scratch directory during the build. */
  cwd?: string;
}

export interface SandboxFile {
  /** Workspace-relative. */
  path: string;
  /** Standard base64. */
  data: string;
}

export interface SandboxEnvironment {
  packages?: Partial<Record<PackageKind, string[]>>;
  setup?: SandboxSetupCommand[];
  /** Non-secret variables for every command (and the build). */
  env?: Record<string, string>;
  /** Files placed in the build's scratch workspace for the setup commands (not kept). */
  files?: SandboxFile[];
}

export const MAX_PACKAGES = 500;
export const MAX_SETUP_COMMANDS = 50;
export const MAX_SETUP_COMMAND_BYTES = 64 * 1024;
export const MAX_ENV_VARS = 100;
export const MAX_BUILD_FILES = 100;
export const MAX_BUILD_FILES_BYTES = 768 * 1024;
/** The whole definition is stored with the agent's config and the environment's holder (one storage value each). */
export const MAX_SANDBOX_JSON_BYTES = 1024 * 1024;

/** Variables the sandbox sets itself; an environment cannot set them. */
export const RESERVED_ENV_NAMES = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "PWD", "SHELL", "CAMELRUN_ENV", "NODE_PATH", "VIRTUAL_ENV", "CARGO_HOME",
  "RUSTUP_HOME", "GOPATH", "GOBIN", "GOTOOLCHAIN", "GEM_HOME", "GEM_PATH",
]);

/** Toolchains the default image lacks and cannot install as the tenant: such packages are refused, never accepted. */
export const DEFAULT_IMAGE_MISSING_TOOLCHAINS: Partial<Record<PackageKind, string>> = {
  gem: "Ruby",
};

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function invalid(message: string): ApiError {
  return new ApiError(400, "invalid_request", message);
}

/** A package as its manager takes it: one printable word that cannot be read as an option. */
export function validPackageName(p: unknown): p is string {
  // deno-lint-ignore no-control-regex
  return typeof p === "string" && p.length > 0 && p.length <= 256 && !p.startsWith("-") && !/[\s\x00-\x1f\x7f]/.test(p);
}

export function validEnvName(name: string): boolean {
  return ENV_NAME_RE.test(name) && !RESERVED_ENV_NAMES.has(name) && !name.startsWith("CAMELFS_");
}

/**
 * Validates `sandbox` on an agent upsert (`{ packages?, setup?, env?, files? }`). `null` or an empty environment
 * clears it (the bare image). `setup` takes strings or `{ command, cwd? }`.
 */
export function normalizeSandboxEnvironment(raw: unknown, field = "sandbox"): SandboxEnvironment | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw invalid(`\`${field}\` must be an object ({ packages?, setup? }) or null`);
  }
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) {
    if (!["packages", "setup", "env", "files"].includes(k)) throw invalid(`\`${field}.${k}\` is not a sandbox field`);
  }
  const out: SandboxEnvironment = {};
  if (r.packages !== undefined && r.packages !== null) {
    if (typeof r.packages !== "object" || Array.isArray(r.packages)) {
      throw invalid(`\`${field}.packages\` must be an object of package lists (${PACKAGE_KINDS.join(", ")})`);
    }
    const pk = r.packages as Record<string, unknown>;
    const packages: Partial<Record<PackageKind, string[]>> = {};
    for (const [kind, list] of Object.entries(pk)) {
      if (kind === "apt") {
        throw invalid(`\`${field}.packages.apt\`: camelRun installs no system packages (they need root); use pip, npm, cargo or go packages, or setup commands that install as the sandbox user`);
      }
      if (!(PACKAGE_KINDS as readonly string[]).includes(kind)) throw invalid(`\`${field}.packages.${kind}\` is not a package manager (${PACKAGE_KINDS.join(", ")})`);
      if (list === null || list === undefined) continue;
      if (!Array.isArray(list) || list.length > MAX_PACKAGES) throw invalid(`\`${field}.packages.${kind}\` must be an array of at most ${MAX_PACKAGES} package names`);
      const names: string[] = [];
      for (const p of list) {
        if (!validPackageName(p)) {
          throw invalid(`\`${field}.packages.${kind}\`: '${String(p).slice(0, 100)}' is not a package name (one word, no leading '-')`);
        }
        if (!names.includes(p)) names.push(p);
      }
      if (names.length === 0) continue;
      const missing = DEFAULT_IMAGE_MISSING_TOOLCHAINS[kind as PackageKind];
      if (missing) {
        throw invalid(`\`${field}.packages.${kind}\` (${names.slice(0, 10).join(", ")}): the sandbox image has no ${missing}, which ${kind} packages need`);
      }
      packages[kind as PackageKind] = names;
    }
    if (Object.keys(packages).length) out.packages = packages;
  }
  if (r.setup !== undefined && r.setup !== null) {
    if (!Array.isArray(r.setup) || r.setup.length > MAX_SETUP_COMMANDS) {
      throw invalid(`\`${field}.setup\` must be an array of at most ${MAX_SETUP_COMMANDS} commands`);
    }
    const setup: SandboxSetupCommand[] = r.setup.map((c, i) => {
      const cmd = typeof c === "string" ? { command: c } : c;
      if (!cmd || typeof cmd !== "object" || Array.isArray(cmd)) throw invalid(`\`${field}.setup[${i}]\` must be a command string or { command, cwd? }`);
      const { command, cwd, ...rest } = cmd as Record<string, unknown>;
      if (Object.keys(rest).length) throw invalid(`\`${field}.setup[${i}].${Object.keys(rest)[0]}\` is not a setup command field`);
      if (typeof command !== "string" || command.trim() === "" || new TextEncoder().encode(command).length > MAX_SETUP_COMMAND_BYTES || command.includes("\0")) {
        throw invalid(`\`${field}.setup[${i}].command\` must be a non-empty command of at most ${MAX_SETUP_COMMAND_BYTES} bytes`);
      }
      if (cwd !== undefined && cwd !== null && (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.includes("\0") || cwd.length > 1024)) {
        throw invalid(`\`${field}.setup[${i}].cwd\` must be an absolute path`);
      }
      return { command, ...(typeof cwd === "string" && cwd !== "/workspace" ? { cwd } : {}) };
    });
    if (setup.length) out.setup = setup;
  }
  if (r.env !== undefined && r.env !== null) {
    if (typeof r.env !== "object" || Array.isArray(r.env)) throw invalid(`\`${field}.env\` must be an object of variables`);
    const entries = Object.entries(r.env as Record<string, unknown>);
    if (entries.length > MAX_ENV_VARS) throw invalid(`\`${field}.env\` holds at most ${MAX_ENV_VARS} variables`);
    // `vars`, not `env`: these are the sandbox's own variables, not Worker settings (config-docs scans `env[...]`).
    const vars: Record<string, string> = {};
    for (const [k, v] of entries) {
      if (!validEnvName(k)) {
        throw invalid(`\`${field}.env.${k.slice(0, 100)}\`: not an allowed variable name (letters, digits and '_'; not ${[...RESERVED_ENV_NAMES].slice(0, 6).join(", ")}…, nor CAMELFS_*)`);
      }
      if (typeof v !== "string" || v.includes("\0") || v.length > 32 * 1024) throw invalid(`\`${field}.env.${k}\` must be a string of at most 32 KiB`);
      vars[k] = v;
    }
    if (entries.length) out.env = vars;
  }
  if (r.files !== undefined && r.files !== null) {
    if (!Array.isArray(r.files) || r.files.length > MAX_BUILD_FILES) throw invalid(`\`${field}.files\` must be an array of at most ${MAX_BUILD_FILES} files`);
    let total = 0;
    const files: SandboxFile[] = r.files.map((f, i) => {
      const { path, data } = (f ?? {}) as Record<string, unknown>;
      const clean = typeof path === "string" ? path.replace(/^\/workspace\/+/, "") : "";
      if (!clean || clean.startsWith("/") || clean.split("/").some((s) => s === "" || s === "." || s === "..") || clean.includes("\0")) {
        throw invalid(`\`${field}.files[${i}].path\` must be a path inside /workspace`);
      }
      if (typeof data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw invalid(`\`${field}.files[${i}].data\` must be standard base64`);
      total += data.length;
      return { path: clean, data };
    });
    if (total > MAX_BUILD_FILES_BYTES) throw invalid(`\`${field}.files\` hold at most ${MAX_BUILD_FILES_BYTES} bytes of base64`);
    if (files.length) out.files = files;
  }
  if (new TextEncoder().encode(JSON.stringify(out)).length > MAX_SANDBOX_JSON_BYTES) {
    throw invalid(`\`${field}\` is larger than ${MAX_SANDBOX_JSON_BYTES} bytes as JSON`);
  }
  return Object.keys(out).length ? out : null;
}

/** Whether `env` installs anything that needs the network (packages; setup commands may too). */
export function installsPackages(env: SandboxEnvironment | null | undefined): boolean {
  return Boolean(env?.packages && Object.values(env.packages).some((l) => (l?.length ?? 0) > 0));
}

/**
 * A limited network must allow the package-manager hosts for an environment that installs packages, as Claude Managed
 * Agents requires `allow_package_managers`: the install runs under the agent's own network policy.
 */
export function assertEnvironmentNetwork(env: SandboxEnvironment | null | undefined, network: NetworkPolicy | null | undefined, field = "sandbox.packages"): void {
  if (network && installsPackages(env) && !network.packageManagers) {
    throw invalid(`\`${field}\` under a limited network needs \`network.packageManagers: true\`: the install reaches only the package-manager hosts`);
  }
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/**
 * The environment's key: its normalized definition and the network its build runs under. With the image digest and the
 * daemon protocol it names a snapshot (`CamelfsContainerDO` environment holders).
 */
export async function sandboxEnvKey(env: SandboxEnvironment, network: NetworkPolicy | null | undefined): Promise<string> {
  const bytes = new TextEncoder().encode(canonical({ v: 1, env, network: sandboxNetworkKey(network) }));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `env-${Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** An environment's build state, as `GET /v2/agents/:id` reports it (`sandbox.status`). */
export interface SandboxEnvStatus {
  envKey: string;
  state: "pending" | "ready" | "failed";
  /** failed: what failed (`environment_build_failed`, a timeout, a snapshot error). */
  error?: { code: string; message: string; logTail?: string };
  updatedAt: number;
  /** ready: the snapshot's size, and how long the build took. */
  snapshotBytes?: number;
  buildMs?: number;
}

/**
 * The system (Debian) packages the default sandbox image installs (`camelfsd/Dockerfile.cf-container`), plus the base
 * image's essentials. A request for system packages (Claude Managed Agents `apt`, OpenAI `packages.system`) is accepted
 * only when every package is already in the image: camelRun never runs apt (it needs root).
 */
export const DEFAULT_IMAGE_SYSTEM_PACKAGES: readonly string[] = [
  "bash", "build-essential", "ca-certificates", "coreutils", "curl", "fuse3", "g++", "gcc", "gh", "git", "gzip", "jq",
  "libc6-dev", "libnss-myhostname", "make", "procps", "python3", "python3-pip", "python3-venv", "ripgrep", "tar", "unzip",
  "util-linux",
];

/** Throws unless every requested system package is in the image (a version suffix `pkg=1.2` is not accepted). */
export function assertSystemPackagesInImage(names: readonly string[], field: string): void {
  const missing = names.filter((n) => !DEFAULT_IMAGE_SYSTEM_PACKAGES.includes(n));
  if (missing.length === 0) return;
  throw invalid(
    `\`${field}\` (${missing.slice(0, 20).join(", ")}): camelRun does not install system packages (apt needs root, and ` +
      "sandbox installs run as the sandbox user). The default image already has: " +
      `${DEFAULT_IMAGE_SYSTEM_PACKAGES.join(", ")}. Use pip, npm, cargo or go packages instead`,
  );
}
