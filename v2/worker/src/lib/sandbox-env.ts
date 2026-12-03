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
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { ServiceUnavailableError, toApiError, ValidationError } from "../effect/errors.ts";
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

export interface SandboxEnvironment {
  packages?: SandboxPackages;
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

export const DebianPackageSchema = Schema.String.check(Schema.isMaxLength(256), Schema.makeFilter((p: string) => {
  const eq = p.indexOf("=");
  const name = eq < 0 ? p : p.slice(0, eq);
  return DEB_NAME_RE.test(name) && (eq < 0 || DEB_VERSION_RE.test(p.slice(eq + 1)));
}));
/** `name` or `name=version` in Debian's grammar; nothing else (no `:arch`, `/release`, glob, path or option). */
export const validDebianPackage = Schema.is(DebianPackageSchema);

const UnknownArray = Schema.declare<unknown[]>(Array.isArray);
const boundedArray = (max: number) => Schema.is(UnknownArray.check(Schema.isMaxLength(max)));
const isSystemPackageList = boundedArray(MAX_SYSTEM_PACKAGES);
const isPackageList = boundedArray(MAX_PACKAGES);
const isSetupList = boundedArray(MAX_SETUP_COMMANDS);
const isFileList = boundedArray(MAX_BUILD_FILES);
const isPackageKind = Schema.is(Schema.Literals(PACKAGE_KINDS));
const isSandboxField = Schema.is(Schema.Literals(["packages", "setup", "env", "files"]));
const isString = Schema.is(Schema.String);
const utf8 = new TextEncoder();
const isCommand = Schema.is(Schema.String.check(Schema.makeFilter((v: string) =>
  v.trim() !== "" && utf8.encode(v).length <= MAX_SETUP_COMMAND_BYTES && !v.includes("\0"),
)));
const isCwd = Schema.is(Schema.NullishOr(Schema.String.check(Schema.isMaxLength(1024), Schema.makeFilter((v: string) =>
  v.startsWith("/") && !v.includes("\0"),
))));
const isEnvValue = Schema.is(Schema.String.check(Schema.isMaxLength(32 * 1024), Schema.makeFilter((v: string) => !v.includes("\0"))));
const isFileData = Schema.is(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9+/]*={0,2}$/)));

const invalid = (message: string) => new ValidationError({ code: "invalid_request", message });
const checked = <A>(normalize: () => A) => Effect.sync(normalize).pipe(Effect.catchDefect(
  (cause) => cause instanceof ValidationError ? Effect.fail(cause) : Effect.die(cause),
));
const run = <A>(effect: Effect.Effect<A, ValidationError | ServiceUnavailableError>): A =>
  Effect.runSync(effect.pipe(Effect.mapError(toApiError)));

/**
 * Validates a system package list (`field` names it in errors) and drops the unpinned packages the image already has
 * (they need no install, so an environment of only those builds nothing). Throws 400 on a name outside Debian's
 * grammar.
 */
export function normalizeSystemPackages(list: unknown, field: string): string[] {
  return run(normalizeSystemPackagesEffect(list, field));
}

export const normalizeSystemPackagesEffect = Effect.fn("SandboxEnv.normalizeSystemPackages")(
  (list: unknown, field: string) => checked(() => packageList(list, field, "system")),
);

function packageList(list: unknown, field: string, kind: PackageKind | "system"): string[] {
  if (list == null) return [];
  const system = kind === "system";
  const isList = system ? isSystemPackageList : isPackageList;
  if (!isList(list)) {
    const limit = system ? `${MAX_SYSTEM_PACKAGES} Debian package names` : `${MAX_PACKAGES} package names`;
    throw invalid(`\`${field}\` must be an array of at most ${limit}`);
  }
  const isPackage = system ? validDebianPackage : validPackageName;
  const out = new Set<string>();
  for (const p of list) {
    if (!isPackage(p)) {
      const expected = system
        ? "Debian package (a name of lower-case letters, digits, '+', '-' and '.', optionally `=version`; no architecture, release, URL or file)"
        : "package name (one word, no leading '-')";
      throw invalid(`\`${field}\`: '${String(p).slice(0, 100)}' is not a ${expected}`);
    }
    if (!system || p.includes("=") || !DEFAULT_IMAGE_SYSTEM_PACKAGES.includes(p)) out.add(p);
  }
  const names = [...out];
  const missing = system ? undefined : DEFAULT_IMAGE_MISSING_TOOLCHAINS[kind];
  if (names.length && missing) {
    throw invalid(`\`${field}\` (${names.slice(0, 10).join(", ")}): the sandbox image has no ${missing}, which ${kind} packages need`);
  }
  return names;
}

/** Toolchains the default image lacks and cannot install as the tenant: such packages are refused, never accepted. */
export const DEFAULT_IMAGE_MISSING_TOOLCHAINS: Partial<Record<PackageKind, string>> = {
  gem: "Ruby",
};

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** A package as its manager takes it: one printable word that cannot be read as an option. */
export const SandboxPackageNameSchema = Schema.String.check(Schema.isBetweenLength(1, 256), Schema.makeFilter((p: string) =>
  // deno-lint-ignore no-control-regex
  !p.startsWith("-") && !/[\s\x00-\x1f\x7f]/.test(p),
));
export const validPackageName = Schema.is(SandboxPackageNameSchema);

export function validEnvName(name: string): boolean {
  return ENV_NAME_RE.test(name) && !RESERVED_ENV_NAMES.has(name) && !name.startsWith("CAMELFS_");
}

/**
 * Validates `sandbox` on an agent upsert (`{ packages?, setup?, env?, files? }`). `null` or an empty environment
 * clears it (the bare image). `setup` takes strings or `{ command, cwd? }`.
 */
export function normalizeSandboxEnvironment(raw: unknown, field = "sandbox"): SandboxEnvironment | null {
  return run(normalizeSandboxEnvironmentEffect(raw, field));
}

export const normalizeSandboxEnvironmentEffect = Effect.fn("SandboxEnv.normalize")(
  (raw: unknown, field = "sandbox") => checked(() => normalizeEnvironment(raw, field)),
);

function normalizeEnvironment(r: unknown, field: string): SandboxEnvironment | null {
  if (r == null) return null;
  if (!Predicate.isObject(r)) {
    throw invalid(`\`${field}\` must be an object ({ packages?, setup? }) or null`);
  }
  const extra = Object.keys(r).find((key) => !isSandboxField(key));
  if (extra !== undefined) throw invalid(`\`${field}.${extra}\` is not a sandbox field`);
  const out: SandboxEnvironment = {};
  if (r.packages != null) {
    if (!Predicate.isObject(r.packages)) {
      throw invalid(`\`${field}.packages\` must be an object of package lists (${PACKAGE_KINDS.join(", ")})`);
    }
    const packages: SandboxPackages = {};
    for (const [kind, list] of Object.entries(r.packages)) {
      if (kind === "apt") throw invalid(`\`${field}.packages.apt\`: Debian packages are \`${field}.packages.system\``);
      if (kind !== "system" && !isPackageKind(kind)) {
        throw invalid(`\`${field}.packages.${kind}\` is not a package manager (system, ${PACKAGE_KINDS.join(", ")})`);
      }
      const names = packageList(list, `${field}.packages.${kind}`, kind);
      if (names.length) packages[kind] = names;
    }
    if (Object.keys(packages).length) out.packages = packages;
  }
  if (r.setup != null) {
    if (!isSetupList(r.setup)) {
      throw invalid(`\`${field}.setup\` must be an array of at most ${MAX_SETUP_COMMANDS} commands`);
    }
    const setup: SandboxSetupCommand[] = r.setup.map((c, i) => {
      const cmd = isString(c) ? { command: c } : c;
      if (!Predicate.isObject(cmd)) throw invalid(`\`${field}.setup[${i}]\` must be a command string or { command, cwd? }`);
      const { command, cwd, ...rest } = cmd;
      const [extra] = Object.keys(rest);
      if (extra !== undefined) throw invalid(`\`${field}.setup[${i}].${extra}\` is not a setup command field`);
      if (!isCommand(command)) {
        throw invalid(`\`${field}.setup[${i}].command\` must be a non-empty command of at most ${MAX_SETUP_COMMAND_BYTES} bytes`);
      }
      if (!isCwd(cwd)) {
        throw invalid(`\`${field}.setup[${i}].cwd\` must be an absolute path`);
      }
      return { command, ...(cwd != null && cwd !== "/workspace" ? { cwd } : {}) };
    });
    if (setup.length) out.setup = setup;
  }
  if (r.env != null) {
    if (!Predicate.isObject(r.env)) throw invalid(`\`${field}.env\` must be an object of variables`);
    const entries = Object.entries(r.env);
    if (entries.length > MAX_ENV_VARS) throw invalid(`\`${field}.env\` holds at most ${MAX_ENV_VARS} variables`);
    // `vars`, not `env`: these are the sandbox's own variables, not Worker settings (config-docs scans `env[...]`).
    const vars: Record<string, string> = {};
    for (const [k, v] of entries) {
      if (!validEnvName(k)) {
        throw invalid(`\`${field}.env.${k.slice(0, 100)}\`: not an allowed variable name (letters, digits and '_'; not ${[...RESERVED_ENV_NAMES].slice(0, 6).join(", ")}…, nor CAMELFS_*)`);
      }
      if (!isEnvValue(v)) throw invalid(`\`${field}.env.${k}\` must be a string of at most 32 KiB`);
      vars[k] = v;
    }
    if (entries.length) out.env = vars;
  }
  if (r.files != null) {
    if (!isFileList(r.files)) throw invalid(`\`${field}.files\` must be an array of at most ${MAX_BUILD_FILES} files`);
    let total = 0;
    const files: SandboxFile[] = r.files.map((f, i) => {
      const { path, data } = (f ?? {}) as Record<string, unknown>;
      const clean = isString(path) ? path.replace(/^\/workspace\/+/, "") : "";
      if (!clean || clean.startsWith("/") || clean.split("/").some((s) => s === "" || s === "." || s === "..") || clean.includes("\0")) {
        throw invalid(`\`${field}.files[${i}].path\` must be a path inside /workspace`);
      }
      if (!isFileData(data)) throw invalid(`\`${field}.files[${i}].data\` must be standard base64`);
      total += data.length;
      return { path: clean, data };
    });
    if (total > MAX_BUILD_FILES_BYTES) throw invalid(`\`${field}.files\` hold at most ${MAX_BUILD_FILES_BYTES} bytes of base64`);
    if (files.length) out.files = files;
  }
  if (utf8.encode(JSON.stringify(out)).length > MAX_SANDBOX_JSON_BYTES) {
    throw invalid(`\`${field}\` is larger than ${MAX_SANDBOX_JSON_BYTES} bytes as JSON`);
  }
  return Object.keys(out).length ? out : null;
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

export const assertEnvironmentNetworkEffect = Effect.fn("SandboxEnv.assertNetwork")(function*(
  env: SandboxEnvironment | null | undefined, network: NetworkPolicy | null | undefined, field = "sandbox.packages",
) {
  // A denylist reaches every host but its blocked ones, the registries included (unless it blocks them).
  if (network && !isDenylist(network) && installsPackages(env) && !network.packageManagers) {
    return yield* invalid(`\`${field}\` under a limited network needs \`network.packageManagers: true\`: the install reaches only the package-manager hosts`);
  }
});

/**
 * A limited network must allow the package-manager hosts for an environment that installs packages, as Claude Managed
 * Agents requires `allow_package_managers`: the install runs under the agent's own network policy.
 */
export function assertEnvironmentNetwork(env: SandboxEnvironment | null | undefined, network: NetworkPolicy | null | undefined, field = "sandbox.packages"): void {
  run(assertEnvironmentNetworkEffect(env, network, field));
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
  const bytes = utf8.encode(canonical({ v: 1, env, network: sandboxNetworkKey(network) }));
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
 * builder saw it end; `snapshotMs` the snapshot; `totalMs` the stage's wall time.
 */
export interface SandboxEnvBuildPhase {
  stage: "single" | "system" | "tenant";
  queueMs: number;
  containerStartMs?: number;
  installMs?: number;
  statusWaitMs?: number;
  snapshotMs?: number;
  totalMs?: number;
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

/**
 * What an environment holder's status confirms it applies: 2 = system packages, built in their own container under
 * the Debian mirror's egress. Code from before it would build such an environment without them.
 */
export const ENV_HOLDER_PROTOCOL = 2;

export const confirmedHolderEffect = Effect.fn("SandboxEnv.confirmedHolder")(function*<T extends SandboxEnvStatus & { envProtocol?: number }>(
  spec: SandboxEnvironment, status: T,
) {
  if (systemPackages(spec).length > 0 && (status.envProtocol ?? 1) < ENV_HOLDER_PROTOCOL) {
    return yield* new ServiceUnavailableError({
      code: "sandbox_policy_unconfirmed",
      message: "The environment's builder runs code from before system packages (a deploy is rolling out); retry shortly",
    });
  }
  return status;
});

/**
 * A holder on code from before system packages would build the environment without them: its status is refused for
 * such an environment (`503 sandbox_policy_unconfirmed`, as other unconfirmed policies), never used.
 */
export function confirmedHolder<T extends SandboxEnvStatus & { envProtocol?: number }>(spec: SandboxEnvironment, status: T): T {
  return run(confirmedHolderEffect(spec, status));
}
