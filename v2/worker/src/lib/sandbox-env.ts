/**
 * An agent's sandbox environment (`AgentConfig.sandbox`): packages and setup commands installed once, then reused by
 * every VM of every agent of the account with the same environment.
 *
 * The build runs in a container of its own, as the tenant (uid 1000, no_new_privs), into a tenant-owned prefix on PATH
 * (`/opt/camelrun/env`): pip into a venv, npm globally under the prefix, cargo, go and gem into it. The container's
 * root filesystem is then snapshotted (Cloudflare `snapshotContainer`), and VMs boot from that snapshot. The build runs
 * under the agent's network policy: a limited agent's install reaches its allowed hosts and, with
 * `packageManagers: true` (required when it installs packages), the package-manager hosts.
 *
 * System packages (`packages.system`, Debian) are the exception: apt-get installs them as root, first, in a build
 * container of their own that starts from the bare image and reaches only the Debian snapshot mirror
 * (`DEBIAN_MIRROR_HOSTS`, the Debian CDN), from the release's signed archive. The exact versions a build installed are
 * recorded with the environment (its holder) and pinned on every rebuild. The tenant's own steps then run in a
 * container restored from that one's snapshot,
 * under the agent's network policy (camelfs/container-do.ts, camelfsd environment_system.go).
 *
 * An environment is `pending` until built, then `ready` or `failed` (with the install log's tail). A command never
 * falls back to the bare image: it waits for a pending environment and fails on a failed one.
 */
import { createHash } from "node:crypto";
import { ApiError } from "../types.ts";
import { isDenylist, sandboxNetworkKey, type NetworkPolicy } from "./network-policy.ts";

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

export type SandboxPackages = Partial<Record<PackageKind, string[]>> & {
  /** Debian packages, `name` or `name=version`; those the image already has (unpinned) are dropped. */
  system?: string[];
};

/** How the sandbox knows a service is up: a command that exits 0, or a TCP port on 127.0.0.1 that accepts. */
export interface SandboxServiceReady {
  command?: string;
  port?: number;
  /** How long a VM's first commands wait for it (default 30, at most 300); the command's own timeout bounds it too. */
  timeoutS?: number;
}

/**
 * A long-running process every VM of the agent starts when its workspace mounts (a boot, a re-wake after the idle
 * stop) and the sandbox daemon supervises until the VM stops (camelfsd `services.go`). It runs as the sandbox user,
 * with the shell's environment and its own `env`, in `cwd` (default `/workspace`). Its output goes to
 * `/run/camelrun/services/<name>.log` (rotated at 1 MiB, one older file kept); `/run/camelrun/services/status.json`
 * holds every service's state. Not part of the environment's build: changing services never rebuilds the snapshot.
 */
export interface SandboxService {
  name: string;
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  ready?: SandboxServiceReady;
  /** `always` (the default), `on-failure` (not after exit 0) or `never`. Restarts back off from 1 s to 30 s. */
  restart?: "always" | "on-failure" | "never";
}

export interface SandboxEnvironment {
  packages?: SandboxPackages;
  setup?: SandboxSetupCommand[];
  /** Non-secret variables for every command (and the build). */
  env?: Record<string, string>;
  /** Files placed in the build's scratch workspace for the setup commands (not kept). */
  files?: SandboxFile[];
  /** Background services started with every VM (not built into the snapshot). */
  services?: SandboxService[];
}

export const MAX_PACKAGES = 500;
export const MAX_SETUP_COMMANDS = 50;
export const MAX_SETUP_COMMAND_BYTES = 64 * 1024;
export const MAX_ENV_VARS = 100;
export const MAX_BUILD_FILES = 100;
export const MAX_BUILD_FILES_BYTES = 768 * 1024;
/** The whole definition is stored with the agent's config and the environment's holder (one storage value each). */
export const MAX_SANDBOX_JSON_BYTES = 1024 * 1024;

/**
 * Services per agent. Each is a supervised process with a 2 MiB log at most; 8 covers a compose stack of a database,
 * a cache and a few app processes (the largest Terminal-Bench 4.1 stack has 4) and bounds the daemon's work per VM.
 */
export const MAX_SERVICES = 8;
export const MAX_SERVICE_READY_TIMEOUT_S = 300;
const SERVICE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SERVICE_RESTART = ["always", "on-failure", "never"] as const;

/** Variables the sandbox sets itself; an environment cannot set them. */
export const RESERVED_ENV_NAMES = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "PWD", "SHELL", "CAMELRUN_ENV", "CAMELRUN_SERVICES_DIR", "NODE_PATH", "VIRTUAL_ENV", "CARGO_HOME",
  "RUSTUP_HOME", "GOPATH", "GOBIN", "GOTOOLCHAIN", "GEM_HOME", "GEM_PATH",
]);

/** System packages per environment. */
export const MAX_SYSTEM_PACKAGES = 500;

/** The hosts the system packages' build container reaches: the Debian CDN (the release, updates and security). */
export const DEBIAN_MIRROR_HOSTS: readonly string[] = ["deb.debian.org"];
/**
 * Added on a rebuild that pins recorded versions: a version the CDN no longer has (a later point release replaced it)
 * comes from the snapshot archive at the time of the build that recorded it.
 */
export const DEBIAN_SNAPSHOT_HOST = "snapshot.debian.org";

// Debian policy 5.6.1 (names) and 5.6.12 (versions: [epoch:]upstream[-revision], upstream starting with a digit).
const DEB_NAME_RE = /^[a-z0-9][a-z0-9+.-]+$/;
const DEB_VERSION_RE = /^(?:[0-9]+:)?[0-9][A-Za-z0-9.+~-]*$/;

/** `name` or `name=version` in Debian's grammar; nothing else (no `:arch`, `/release`, glob, path or option). */
export function validDebianPackage(p: unknown): p is string {
  if (typeof p !== "string" || p.length > 256) return false;
  const eq = p.indexOf("=");
  const name = eq < 0 ? p : p.slice(0, eq);
  return DEB_NAME_RE.test(name) && (eq < 0 || DEB_VERSION_RE.test(p.slice(eq + 1)));
}

/**
 * Validates a system package list (`field` names it in errors) and drops the unpinned packages the image already has
 * (they need no install, so an environment of only those builds nothing). Throws 400 on a name outside Debian's
 * grammar.
 */
export function normalizeSystemPackages(list: unknown, field: string): string[] {
  if (list === null || list === undefined) return [];
  if (!Array.isArray(list) || list.length > MAX_SYSTEM_PACKAGES) {
    throw invalid(`\`${field}\` must be an array of at most ${MAX_SYSTEM_PACKAGES} Debian package names`);
  }
  const out: string[] = [];
  for (const p of list) {
    if (!validDebianPackage(p)) {
      throw invalid(
        `\`${field}\`: '${String(p).slice(0, 100)}' is not a Debian package (a name of lower-case letters, digits, '+', '-' and '.', ` +
          "optionally `=version`; no architecture, release, URL or file)",
      );
    }
    if (!p.includes("=") && DEFAULT_IMAGE_SYSTEM_PACKAGES.includes(p)) continue;
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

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
    if (!["packages", "setup", "env", "files", "services"].includes(k)) throw invalid(`\`${field}.${k}\` is not a sandbox field`);
  }
  const out: SandboxEnvironment = {};
  if (r.packages !== undefined && r.packages !== null) {
    if (typeof r.packages !== "object" || Array.isArray(r.packages)) {
      throw invalid(`\`${field}.packages\` must be an object of package lists (${PACKAGE_KINDS.join(", ")})`);
    }
    const pk = r.packages as Record<string, unknown>;
    const packages: SandboxPackages = {};
    for (const [kind, list] of Object.entries(pk)) {
      if (kind === "apt") throw invalid(`\`${field}.packages.apt\`: Debian packages are \`${field}.packages.system\``);
      if (kind === "system") {
        const system = normalizeSystemPackages(list, `${field}.packages.system`);
        if (system.length) packages.system = system;
        continue;
      }
      if (!(PACKAGE_KINDS as readonly string[]).includes(kind)) throw invalid(`\`${field}.packages.${kind}\` is not a package manager (system, ${PACKAGE_KINDS.join(", ")})`);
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
  if (r.services !== undefined && r.services !== null) {
    const services = normalizeServices(r.services, `${field}.services`);
    if (services.length) out.services = services;
  }
  if (new TextEncoder().encode(JSON.stringify(out)).length > MAX_SANDBOX_JSON_BYTES) {
    throw invalid(`\`${field}\` is larger than ${MAX_SANDBOX_JSON_BYTES} bytes as JSON`);
  }
  return Object.keys(out).length ? out : null;
}

function normalizeCommand(v: unknown, field: string): string {
  if (typeof v !== "string" || v.trim() === "" || new TextEncoder().encode(v).length > MAX_SETUP_COMMAND_BYTES || v.includes("\0")) {
    throw invalid(`\`${field}\` must be a non-empty command of at most ${MAX_SETUP_COMMAND_BYTES} bytes`);
  }
  return v;
}

/** Validates `sandbox.services`: `[{ name, command, cwd?, env?, ready?: { command | port, timeoutS? }, restart? }]`. */
export function normalizeServices(raw: unknown, field = "sandbox.services"): SandboxService[] {
  if (!Array.isArray(raw) || raw.length > MAX_SERVICES) throw invalid(`\`${field}\` must be an array of at most ${MAX_SERVICES} services`);
  const names = new Set<string>();
  return raw.map((item, i) => {
    const at = `${field}[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) throw invalid(`\`${at}\` must be { name, command, cwd?, env?, ready?, restart? }`);
    const { name, command, cwd, env, ready, restart, ...rest } = item as Record<string, unknown>;
    if (Object.keys(rest).length) throw invalid(`\`${at}.${Object.keys(rest)[0]}\` is not a service field`);
    if (typeof name !== "string" || !SERVICE_NAME_RE.test(name)) {
      throw invalid(`\`${at}.name\` must be 1-63 lower-case letters, digits, '-' and '_', starting with a letter or digit`);
    }
    if (names.has(name)) throw invalid(`\`${at}.name\`: '${name}' is already a service`);
    names.add(name);
    const svc: SandboxService = { name, command: normalizeCommand(command, `${at}.command`) };
    if (cwd !== undefined && cwd !== null) {
      if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.includes("\0") || cwd.length > 1024) throw invalid(`\`${at}.cwd\` must be an absolute path`);
      if (cwd !== "/workspace") svc.cwd = cwd;
    }
    if (env !== undefined && env !== null) {
      if (typeof env !== "object" || Array.isArray(env)) throw invalid(`\`${at}.env\` must be an object of variables`);
      const entries = Object.entries(env as Record<string, unknown>);
      if (entries.length > MAX_ENV_VARS) throw invalid(`\`${at}.env\` holds at most ${MAX_ENV_VARS} variables`);
      const vars: Record<string, string> = {};
      for (const [k, v] of entries) {
        if (!validEnvName(k)) throw invalid(`\`${at}.env.${k.slice(0, 100)}\`: not an allowed variable name`);
        if (typeof v !== "string" || v.includes("\0") || v.length > 32 * 1024) throw invalid(`\`${at}.env.${k}\` must be a string of at most 32 KiB`);
        vars[k] = v;
      }
      if (entries.length) svc.env = vars;
    }
    if (ready !== undefined && ready !== null) {
      if (typeof ready !== "object" || Array.isArray(ready)) throw invalid(`\`${at}.ready\` must be { command } or { port }, with an optional timeoutS`);
      const { command: rc, port, timeoutS, ...rr } = ready as Record<string, unknown>;
      if (Object.keys(rr).length) throw invalid(`\`${at}.ready.${Object.keys(rr)[0]}\` is not a ready field`);
      const hasCommand = rc !== undefined && rc !== null;
      const hasPort = port !== undefined && port !== null;
      if (hasCommand === hasPort) throw invalid(`\`${at}.ready\` needs exactly one of command or port`);
      const r: SandboxServiceReady = {};
      if (hasCommand) r.command = normalizeCommand(rc, `${at}.ready.command`);
      if (hasPort) {
        if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) throw invalid(`\`${at}.ready.port\` must be a TCP port (1-65535)`);
        r.port = port;
      }
      if (timeoutS !== undefined && timeoutS !== null) {
        if (typeof timeoutS !== "number" || !Number.isInteger(timeoutS) || timeoutS < 1 || timeoutS > MAX_SERVICE_READY_TIMEOUT_S) {
          throw invalid(`\`${at}.ready.timeoutS\` must be whole seconds from 1 to ${MAX_SERVICE_READY_TIMEOUT_S}`);
        }
        r.timeoutS = timeoutS;
      }
      svc.ready = r;
    }
    if (restart !== undefined && restart !== null) {
      if (!(SERVICE_RESTART as readonly unknown[]).includes(restart)) throw invalid(`\`${at}.restart\` must be one of ${SERVICE_RESTART.join(", ")}`);
      if (restart !== "always") svc.restart = restart as SandboxService["restart"];
    }
    return svc;
  });
}

/** The part of a sandbox that is built into a snapshot (everything but `services`); null when nothing is. */
export function sandboxBuildSpec(env: SandboxEnvironment | null | undefined): SandboxEnvironment | null {
  if (!env) return null;
  const { services: _services, ...build } = env;
  return Object.keys(build).length ? build : null;
}

/** The services a sandbox starts with every VM ([]: none). */
export function sandboxServices(env: SandboxEnvironment | null | undefined): SandboxService[] {
  return env?.services ?? [];
}

/**
 * The key of a VM's services ("" none): a VM booted with other services is replaced, and the daemon echoes the key it
 * started (`servicesKey` in its mount response), so a daemon that ignores services never runs the VM without them.
 */
export function sandboxServicesKey(services: readonly SandboxService[] | null | undefined): string {
  if (!services?.length) return "";
  return `svc-${createHash("sha256").update(canonical({ v: 1, services })).digest("hex").slice(0, 32)}`;
}

/**
 * Whether `env` installs tenant packages (pip, npm, cargo, go, gem), which reach the package-manager hosts under the
 * agent's network. System packages are not counted: their build container reaches only the Debian mirror.
 */
export function installsPackages(env: SandboxEnvironment | null | undefined): boolean {
  return PACKAGE_KINDS.some((k) => (env?.packages?.[k]?.length ?? 0) > 0);
}

/** The system packages `env` installs (none: []). */
export function systemPackages(env: SandboxEnvironment | null | undefined): string[] {
  return env?.packages?.system ?? [];
}

/**
 * A limited network must allow the package-manager hosts for an environment that installs packages, as Claude Managed
 * Agents requires `allow_package_managers`: the install runs under the agent's own network policy.
 */
export function assertEnvironmentNetwork(env: SandboxEnvironment | null | undefined, network: NetworkPolicy | null | undefined, field = "sandbox.packages"): void {
  // A denylist reaches every host but its blocked ones, the registries included (unless it blocks them).
  if (network && !isDenylist(network) && installsPackages(env) && !network.packageManagers) {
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
  // Services are not built into the snapshot: they never change the key.
  const bytes = new TextEncoder().encode(canonical({ v: 1, env: sandboxBuildSpec(env) ?? {}, network: sandboxNetworkKey(network) }));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `env-${Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** An environment's build state, as `GET /v2/agents/:id` reports it (`sandbox.status`). */
export interface SandboxEnvStatus {
  envKey: string;
  state: "pending" | "ready" | "failed";
  /**
   * failed: what failed. `environment_package_not_found` (a system package or version Debian does not have),
   * `environment_package_install_failed` (apt failed: a dependency, the mirror), `environment_package_unsafe` (a
   * package broke the sandbox's hardening, such as writing /etc/ld.so.preload), `environment_build_timeout`,
   * `environment_build_failed` (a tenant step), or a snapshot error.
   */
  error?: { code: string; message: string; logTail?: string };
  updatedAt: number;
  /**
   * The system packages the build installed, `name=version` (the requested ones and their dependencies). They are
   * recorded with the environment and pinned on every rebuild of it.
   */
  systemPackages?: string[];
  /** ready: the snapshot's size, and how long the build took. */
  snapshotBytes?: number;
  buildMs?: number;
  /** Where the build's time went, one entry per stage that ended (ready, failed, or on to the next stage). */
  buildPhases?: SandboxEnvBuildPhase[];
}

/**
 * One build stage's timeline, in ms: `single` (one container), or `system` (apt) then `tenant` (the other packages and
 * setup, from the system stage's snapshot). `queueMs` from the stage being due to it starting; `containerStartMs` the
 * build container's cold start; `installMs` the install as the sandbox timed it; `statusWaitMs` how much later the
 * builder saw it end; `snapshotMs` the snapshot; `totalMs` the stage's wall time; `aptRetries` how many apt steps ran
 * again because a download failed (absent: none).
 */
export interface SandboxEnvBuildPhase {
  stage: "single" | "system" | "tenant";
  queueMs: number;
  containerStartMs?: number;
  installMs?: number;
  statusWaitMs?: number;
  snapshotMs?: number;
  totalMs?: number;
  aptRetries?: number;
}

/**
 * The system (Debian) packages the default sandbox image installs (`camelfsd/Dockerfile.cf-container`), plus the base
 * image's essentials. An unpinned request for one of these needs no install (normalizeSystemPackages drops it).
 */
export const DEFAULT_IMAGE_SYSTEM_PACKAGES: readonly string[] = [
  "bash", "build-essential", "ca-certificates", "coreutils", "curl", "fuse3", "g++", "gcc", "gh", "git", "gzip", "jq",
  "libc6-dev", "libnss-myhostname", "make", "procps", "python3", "python3-pip", "python3-venv", "ripgrep", "tar", "unzip",
  "util-linux",
];
