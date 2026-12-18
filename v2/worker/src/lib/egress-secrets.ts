/**
 * Proxied credentials: native credentials (`/v2/credentials`) and the facades' `environment_variable` vault credentials
 * (Claude Managed Agents, OpenAI Agents), substituted at egress, as both vendors do it:
 *
 * - The sandbox gets an opaque placeholder in the named environment variable (`NAME=camelrun_ph_…`), never the secret.
 *   A placeholder is random (32 bytes), made for one credential in one session, and starts with
 *   `EGRESS_PLACEHOLDER_PREFIX` so a leaked one is easy to find.
 * - Every HTTPS request the VM makes goes through `CamelfsEgressGateway` (`camelfs/container-do.ts`), which calls
 *   `substituteEgressSecrets` here: a placeholder is replaced by the credential's secret only on a request to a host the
 *   credential allows (`networking`), and only in the parts of the request it allows (`injection_location`: headers,
 *   the body, or both). Anywhere else the placeholder goes out as it is, which is useless to whoever receives it.
 * - The secret is read and decrypted in the gateway for each request that needs it (`EgressResolver`), so a rotated,
 *   archived or deleted credential takes effect on the next request. It never enters the sandbox, its environment, the
 *   agent's config, run events or logs.
 * - No silent fallback: when the gateway must substitute and cannot (the credential is gone, the secret does not
 *   decrypt, the vault cannot be read), the request is not sent and the sandbox gets a 502 naming the variable.
 *
 * Also: substitution in a query string (per parsed parameter value, re-encoded, `inject: query`), inside
 * `Authorization: Basic` (decoded, replaced, encoded again) only for credentials that opt in (`basic`: native
 * `inject: ["basic"]`, a native attachment's `git` helper, and GitHub repository tokens). Responses are not masked:
 * they reach the sandbox byte-for-byte as the upstream sent them, as in Claude Managed Agents; the boundary is the
 * credential's allowed hosts and injection locations. The gateway never substitutes over plain HTTP, to an IP address, to
 * a port other than 443, or into a URL with userinfo, whatever the VM's network policy; never in a URL path; never
 * inside another encoding (a signature computed from the placeholder cannot work).
 *
 * Sources: `cma` and `oai` are the facades' vault credentials (`compat/vaults.ts`); `v2` is a native credential
 * (`/v2/credentials`, `credentials/native.ts`), whose `credentialId` is the record's immutable internal id (`crd_…`,
 * minted at create), so a DELETE and a new PUT of the same key never revive access on a VM bound to the old one. A
 * `v2` binding's key part is marked (`v2:`), so code from before native credentials never boots or confirms a VM
 * with one.
 *
 * Which VMs: an agent's `egressSecrets` (set by the facades from a session's vaults, and by the Worker from an agent's
 * native `credentials` attachments, `credentials/native.ts`; never from public input) are part of its VM's policy
 * key (`vmEgressKey`), so a VM is booted with exactly its bindings and every hop confirms them (lib/sandbox-policy.ts).
 *
 * GitHub repository tokens (`kind: "github"`, the Claude Managed Agents facade's `github_repository` session resources,
 * compat/anthropic/github.ts) are bindings too: the placeholder is in `CMA_GITHUB_TOKEN_<resource>`, the clone's git
 * credential helper hands it to git, and the gateway puts the resource's current token in its place only on HTTPS
 * requests to github.com and api.github.com, in the `Authorization` header only (GitHub reflects other headers, such
 * as `X-GitHub-Api-Version`, in responses). git sends credentials as `Authorization: Basic
 * base64(user:password)`, so for these bindings (and opted-in native ones) the gateway also substitutes inside a Basic value: it decodes
 * it, replaces the placeholder and encodes it again. Their key part is marked (`github:`), so code from before them,
 * which would drop the kind, never boots or confirms a VM with them. One of them (`ghEnv`: the session's first
 * repository with a token) also has its placeholder in `GH_TOKEN` and `GITHUB_TOKEN`, so `gh` (which sends
 * `Authorization: token …`) and curl work against api.github.com; a vault or native credential named either keeps its name.
 */
import { ApiError } from "../types.ts";
import { hostMatches, sandboxNetworkKey, type NetworkPolicy } from "./network-policy.ts";

/** What every placeholder starts with: grep logs, transcripts and workspaces for it. */
export const EGRESS_PLACEHOLDER_PREFIX = "camelrun_ph_";
/** 32 random bytes, base64url without padding. */
const PLACEHOLDER_RANDOM_CHARS = 43;
export const EGRESS_PLACEHOLDER_LENGTH = EGRESS_PLACEHOLDER_PREFIX.length + PLACEHOLDER_RANDOM_CHARS;
const PLACEHOLDER_RE = new RegExp(`^${EGRESS_PLACEHOLDER_PREFIX}[A-Za-z0-9_-]{${PLACEHOLDER_RANDOM_CHARS}}$`);

/** At most this many bound credentials per agent (20 vaults of 20 credentials could name more; a session gets a 400). */
export const MAX_EGRESS_SECRETS = 64;
/** Bodies with a known length up to this are substituted in one piece (their Content-Length stays exact); larger or unknown ones stream. */
export const EGRESS_BODY_BUFFER_MAX = 8 * 1024 * 1024;

/** One `environment_variable` credential bound to an agent. No secret: the gateway reads it from the vault. */
export interface EgressSecretBinding {
  /** The sandbox environment variable that holds the placeholder (the credential's `secret_name`). */
  name: string;
  placeholder: string;
  /**
   * Where the credential lives: a facade's vault (`cma` Claude, `oai` OpenAI) or the native API (`v2`). The wire name
   * stays `facade` (it is stored in AgentDO config and container DO storage). The tenant is the agent's.
   */
  facade: EgressSource;
  /** The record id: a vault credential's id, a `github` resource id, or a native credential's internal `crd_…` id. */
  credentialId: string;
  /** `v2` only: the credential's key (`/v2/credentials/:key`), for messages and usage analytics. */
  key?: string;
  /**
   * `v2` only: a git credential helper for these exact hosts hands git `username` and the placeholder, and the
   * gateway substitutes inside `Authorization: Basic` for this binding (`egressSecretsShellEnv`).
   */
  git?: { username: string; hosts: string[] };
  /**
   * `github`: a `github_repository` session resource's token (`credentialId` is the resource id), substituted for
   * github.com and api.github.com in the Authorization header (also inside Basic). Absent: a vault `environment_variable` credential.
   */
  kind?: "github";
  /**
   * A `github` binding only, at most one per agent: its placeholder is also in `GH_TOKEN` and `GITHUB_TOKEN` (so `gh`,
   * curl and SDKs authenticate to api.github.com), unless another binding has one of those names (a vault credential
   * wins) or the VM request's own `env` sets it (camelfs/lineage-do.ts).
   */
  ghEnv?: true;
}

/** The variables a `ghEnv` binding's placeholder also goes in. */
export const GITHUB_TOKEN_ALIAS_NAMES: readonly string[] = ["GH_TOKEN", "GITHUB_TOKEN"];

export type EgressSource = "cma" | "oai" | "v2";

/** A native credential's key (`/v2/credentials/:key`). */
export const CREDENTIAL_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** A native credential's internal id. */
export const NATIVE_CREDENTIAL_ID_RE = /^crd_[A-Za-z0-9]{16,64}$/;
/** A git helper's username: no quote, space, newline or shell character can appear in the helper it is written into. */
export const GIT_USERNAME_RE = /^[A-Za-z0-9._@+-]{1,64}$/;
/** At most this many exact hosts get a git credential helper per binding (each is two environment variables). */
export const MAX_GIT_HOSTS = 16;
const GIT_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** The variable of a `github` binding: `CMA_GITHUB_TOKEN_` and the resource id's suffix. */
export const GITHUB_TOKEN_ENV_PREFIX = "CMA_GITHUB_TOKEN_";
const GITHUB_BINDING_NAME_RE = /^CMA_GITHUB_TOKEN_[A-Za-z0-9]{1,64}$/;
const GITHUB_BINDING_ID_RE = /^sesrsc_[A-Za-z0-9]{1,64}$/;

/** What the gateway is given (props, from the platform's outbound binding only). */
export interface EgressSecretsProps {
  tenantId: string;
  bindings: EgressSecretBinding[];
}

export type CredentialNetworking = { type: "unrestricted" } | { type: "limited"; allowed_hosts: string[] };
export interface InjectionLocation {
  header: boolean;
  body: boolean;
  /** Query parameter values (native `inject: query`). */
  query?: boolean;
  /** Inside `Authorization: Basic` (native `inject: basic`; a `git` attachment and GitHub tokens turn it on). */
  basic?: boolean;
}

/** A bound credential as the gateway finds it now: usable, or why it is not. */
export type EgressCredentialState =
  | {
      ok: true;
      networking: CredentialNetworking;
      injection: InjectionLocation;
      open(): Promise<string>;
      sign?: (request: Request, body: Uint8Array | null) => Promise<Request>;
      /** Optional per-request check (e.g. read-only GitHub clones refusing push/API writes); returns reason to deny or null. */
      requestAllowed?: (request: Request, url: URL) => string | null;
    }
  | {
      ok: false;
      reason: string;
      /**
       * Where the credential's value was allowed to go, when still known (an archived or deleted native credential):
       * a request to another host passes its placeholder on as it is and never learns the credential is gone.
       */
      networking?: CredentialNetworking;
    };

/** Reads the current state of each binding's credential, keyed by placeholder. Throws when the vault cannot be read. */
export type EgressResolver = (bindings: EgressSecretBinding[]) => Promise<Map<string, EgressCredentialState>>;

const RESERVED_NAMES = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "SHELL", "PWD", "OLDPWD", "TERM", "HOSTNAME", "TMPDIR", "IFS",
  "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT", "BASH_ENV", "ENV", "PROMPT_COMMAND",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  // The CA settings of limited egress (LIMITED_EGRESS_SHELL_ENV in camelfs/container-do.ts).
  "SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "PIP_CERT", "GIT_SSL_CAINFO", "CARGO_HTTP_CAINFO",
  "npm_config_cafile", "NODE_EXTRA_CA_CERTS", "NODE_OPTIONS",
]);
const RESERVED_PREFIXES = ["CAMELFS_", "CAMELRUN_", "CODEX_", GITHUB_TOKEN_ENV_PREFIX];

/** Reserved for native credentials only (a facade's existing `secret_name` keeps working). */
const NATIVE_RESERVED_NAMES = new Set(["GIT_ASKPASS", "SSH_AUTH_SOCK", "SSH_ASKPASS", "GIT_TERMINAL_PROMPT", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_EXEC_PATH", "GIT_DIR", "GIT_WORK_TREE"]);
const NATIVE_RESERVED_PREFIXES = ["GIT_CONFIG_", "CMA_", "OAI_"];

/** `secretNameProblem` plus the native reservations: git's configuration and askpass variables, and the facades' prefixes. */
export function nativeEnvNameProblem(name: unknown): string | null {
  const base = secretNameProblem(name);
  if (base) return base;
  const n = name as string;
  if (n === "GIT_CONFIG" || NATIVE_RESERVED_NAMES.has(n) || NATIVE_RESERVED_PREFIXES.some((p) => n.startsWith(p))) return `'${n}' is reserved by the sandbox`;
  return null;
}

/**
 * Why `name` cannot be a credential's `secret_name`, or null when it can: ASCII letters, digits and underscores, not
 * starting with a digit, at most 256 characters, and not one of the variables the sandbox needs (its PATH, home, proxy
 * and CA settings, and the `CAMELFS_`, `CAMELRUN_`, `CODEX_` and `CMA_GITHUB_TOKEN_` prefixes).
 */
export function secretNameProblem(name: unknown): string | null {
  if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,255}$/.test(name)) {
    return "must be 1 to 256 ASCII letters, digits and underscores, not starting with a digit";
  }
  if (RESERVED_NAMES.has(name) || RESERVED_PREFIXES.some((p) => name.startsWith(p))) {
    return `'${name}' is reserved by the sandbox`;
  }
  return null;
}

/** A new placeholder: the prefix and 32 random bytes. */
export function newEgressPlaceholder(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return EGRESS_PLACEHOLDER_PREFIX + btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function isEgressPlaceholder(value: unknown): value is string {
  return typeof value === "string" && PLACEHOLDER_RE.test(value);
}

/** Validates an agent's `egressSecrets` (null or empty: none). Names and placeholders are unique. */
export function normalizeEgressSecrets(raw: unknown, field = "egressSecrets"): EgressSecretBinding[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length > MAX_EGRESS_SECRETS) {
    throw new ApiError(400, "invalid_request", `\`${field}\` must be an array of at most ${MAX_EGRESS_SECRETS} bindings`);
  }
  if (raw.length === 0) return null;
  const names = new Set<string>();
  const placeholders = new Set<string>();
  const out: EgressSecretBinding[] = [];
  let ghEnv = false;
  for (const b of raw as Array<Record<string, unknown>>) {
    if (!b || typeof b !== "object") throw new ApiError(400, "invalid_request", `\`${field}\` entries must be objects`);
    if (b.kind !== undefined && b.kind !== "github") throw new ApiError(400, "invalid_request", `\`${field}\` kind must be github or absent`);
    const github = b.kind === "github";
    if (b.facade !== "cma" && b.facade !== "oai" && b.facade !== "v2") throw new ApiError(400, "invalid_request", `\`${field}\` facade must be cma, oai or v2`);
    const native = b.facade === "v2";
    if (github) {
      if (typeof b.name !== "string" || !GITHUB_BINDING_NAME_RE.test(b.name)) throw new ApiError(400, "invalid_request", `\`${field}\` github name is malformed`);
      if (b.facade !== "cma" || typeof b.credentialId !== "string" || !GITHUB_BINDING_ID_RE.test(b.credentialId)) {
        throw new ApiError(400, "invalid_request", `\`${field}\` github bindings are the cma facade's session resources`);
      }
      if (b.ghEnv !== undefined && b.ghEnv !== true) throw new ApiError(400, "invalid_request", `\`${field}\` ghEnv must be true or absent`);
      if (b.ghEnv === true) {
        if (ghEnv) throw new ApiError(400, "invalid_request", `\`${field}\` has more than one ghEnv binding`);
        ghEnv = true;
      }
    } else {
      if (b.ghEnv !== undefined) throw new ApiError(400, "invalid_request", `\`${field}\` ghEnv is for github bindings only`);
      const problem = native ? nativeEnvNameProblem(b.name) : secretNameProblem(b.name);
      if (problem) throw new ApiError(400, "invalid_request", `\`${field}\` name ${problem}`);
    }
    if (!isEgressPlaceholder(b.placeholder)) throw new ApiError(400, "invalid_request", `\`${field}\` placeholder is malformed`);
    if (typeof b.credentialId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(b.credentialId)) {
      throw new ApiError(400, "invalid_request", `\`${field}\` credentialId is malformed`);
    }
    let git: EgressSecretBinding["git"];
    if (native) {
      if (!NATIVE_CREDENTIAL_ID_RE.test(b.credentialId)) throw new ApiError(400, "invalid_request", `\`${field}\` native credentialId is malformed`);
      if (typeof b.key !== "string" || !CREDENTIAL_KEY_RE.test(b.key)) throw new ApiError(400, "invalid_request", `\`${field}\` native key is malformed`);
      if (b.git !== undefined) git = normalizeGitHelper(b.git, field);
    } else if (b.key !== undefined || b.git !== undefined) {
      throw new ApiError(400, "invalid_request", `\`${field}\` key and git are for native (v2) bindings`);
    }
    const name = b.name as string;
    if (names.has(name)) throw new ApiError(400, "invalid_request", `\`${field}\` names '${name}' twice`);
    if (placeholders.has(b.placeholder)) throw new ApiError(400, "invalid_request", `\`${field}\` repeats a placeholder`);
    names.add(name);
    placeholders.add(b.placeholder);
    out.push({
      name,
      placeholder: b.placeholder,
      facade: b.facade,
      credentialId: b.credentialId,
      ...(github ? { kind: "github" as const } : {}),
      ...(github && b.ghEnv === true ? { ghEnv: true as const } : {}),
      ...(native ? { key: b.key as string } : {}),
      ...(git ? { git } : {}),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function normalizeGitHelper(raw: unknown, field: string): { username: string; hosts: string[] } {
  const g = raw as Record<string, unknown> | null;
  if (!g || typeof g !== "object" || Array.isArray(g)) throw new ApiError(400, "invalid_request", `\`${field}\` git must be an object`);
  if (typeof g.username !== "string" || !GIT_USERNAME_RE.test(g.username)) throw new ApiError(400, "invalid_request", `\`${field}\` git username is malformed`);
  const hosts = g.hosts;
  if (!Array.isArray(hosts) || hosts.length === 0 || hosts.length > MAX_GIT_HOSTS || hosts.some((h) => typeof h !== "string" || !GIT_HOST_RE.test(h) || h.length > 253)) {
    throw new ApiError(400, "invalid_request", `\`${field}\` git hosts must be 1 to ${MAX_GIT_HOSTS} exact host names`);
  }
  return { username: g.username, hosts: [...new Set(hosts as string[])].sort() };
}

/**
 * The bindings' part of a VM's policy key: "" for none. Names and placeholders only (neither is secret); a `github`
 * binding is marked, so code that does not know the kind (and would drop it) never matches.
 */
/**
 * True for the error code from before native credentials gives a `v2` binding (an AgentDO or CamelfsLineageDO not yet
 * on this code): the caller answers a retryable 503, never runs without the binding.
 */
export function isPreNativeBindingRejection(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /facade must be cma or oai\b/.test(message) && !/cma, oai or v2/.test(message);
}

export function egressSecretsKey(bindings: readonly EgressSecretBinding[] | null | undefined): string {
  if (!bindings?.length) return "";
  return `secrets:${[...bindings].map(bindingKeyPart).sort().join(",")}`;
}

/**
 * One binding's part: facade bindings as they always were (running VMs keep their keys); a native one is marked
 * `v2:` and carries its credential id and git helper, so a VM is replaced when an attachment changes either.
 */
function bindingKeyPart(b: EgressSecretBinding): string {
  if (b.facade === "v2") {
    const git = b.git ? `+git(${b.git.username}@${b.git.hosts.join(";")})` : "";
    return `v2:${b.name}=${b.placeholder}@${b.credentialId}${git}`;
  }
  return `${b.kind === "github" ? (b.ghEnv ? "github+gh:" : "github:") : ""}${b.name}=${b.placeholder}`;
}

/**
 * A VM's egress key: its network policy's (`sandboxNetworkKey`) and, with bound credentials, theirs. Code from before
 * egress secrets echoes only the first part, so a VM that would boot without its gateway bindings is refused.
 */
export function vmEgressKey(network: NetworkPolicy | null | undefined, bindings: readonly EgressSecretBinding[] | null | undefined): string {
  return egressKeyWithSecrets(sandboxNetworkKey(network), bindings);
}

/** `egressKey` (a `sandboxEgressKey`, "" for none) with the bindings' part appended when there are any. */
export function egressKeyWithSecrets(egressKey: string, bindings: readonly EgressSecretBinding[] | null | undefined): string {
  const secrets = egressSecretsKey(bindings);
  return secrets ? `${egressKey}|${secrets}` : egressKey;
}

/** The sandbox environment of the bindings: each variable holds its placeholder. */
export function egressSecretsShellEnv(bindings: readonly EgressSecretBinding[] | null | undefined): Record<string, string> {
  const env: Record<string, string> = Object.fromEntries((bindings ?? []).map((b) => [b.name, b.placeholder]));
  Object.assign(env, gitHelperShellEnv(bindings ?? []));
  return env;
}

/**
 * Git's configuration in the environment (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_VALUE_<n>`, git 2.31+)
 * for bindings with a `git` helper: for each host, the helper list is reset and a helper added that prints the
 * username and the placeholder variable at the time git asks (expanded by git's shell, never written to a file).
 * The username is checked against `GIT_USERNAME_RE` and single-quoted; the variable name is a validated identifier.
 */
export function gitHelperShellEnv(bindings: readonly EgressSecretBinding[]): Record<string, string> {
  const entries: Array<[string, string]> = [];
  for (const b of [...bindings].sort((x, y) => x.name.localeCompare(y.name))) {
    if (!b.git || !GIT_USERNAME_RE.test(b.git.username) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(b.name)) continue;
    const helper = `!f() { test "$1" = get || return 0; echo 'username=${b.git.username}'; echo "password=$${b.name}"; }; f`;
    for (const host of [...b.git.hosts].sort()) {
      entries.push([`credential.https://${host}.helper`, ""], [`credential.https://${host}.helper`, helper]);
    }
  }
  if (entries.length === 0) return {};
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return env;
}

/**
 * `GH_TOKEN` and `GITHUB_TOKEN` holding the `ghEnv` binding's placeholder, without a name another binding has (a vault or
 * native credential of that name wins). In the VM's `/mount` env it is below the `ensureVm` request's `env` and the bindings
 * (`{...this, ...req.env, ...egressSecretsShellEnv}`); that env as a whole overrides the image's or environment
 * snapshot's own `ENV`.
 */
export function githubTokenAliasEnv(bindings: readonly EgressSecretBinding[] | null | undefined): Record<string, string> {
  const gh = (bindings ?? []).find((b) => b.kind === "github" && b.ghEnv);
  if (!gh) return {};
  const bound = new Set((bindings ?? []).map((b) => b.name));
  return Object.fromEntries(GITHUB_TOKEN_ALIAS_NAMES.filter((n) => !bound.has(n)).map((n) => [n, gh.placeholder]));
}

/** True when the credential lets its secret go to `host` (exact names, IPv4 addresses, `*.` for subdomains). */
export function credentialAllowsHost(networking: CredentialNetworking, host: string): boolean {
  if (networking.type === "unrestricted") return true;
  return hostMatches(host, networking.allowed_hosts);
}

/** The request is not sent: the sandbox gets this. Names the variable and credential, never a value. */
export class EgressSubstitutionError extends Error {
  readonly binding: EgressSecretBinding;
  readonly reason: string;
  constructor(binding: EgressSecretBinding, reason: string) {
    super(`camelRun could not substitute the vault credential for $${binding.name} (credential ${binding.credentialId}): ${reason}. The request was not sent.`);
    this.name = "EgressSubstitutionError";
    this.binding = binding;
    this.reason = reason;
  }
}

export function egressSubstitutionFailed(err: EgressSubstitutionError | string): Response {
  return new Response(`${typeof err === "string" ? err : err.message}\n`, {
    status: 502,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Camelrun-Egress": "credential_unavailable" },
  });
}

const encoder = new TextEncoder();

/** The hosts a `github` binding's token goes to, in headers only. */
export const GITHUB_TOKEN_HOSTS: readonly string[] = ["github.com", "api.github.com"];

const BASIC_RE = /^(Basic)(\s+)([A-Za-z0-9+/]+={0,2})$/i;

/** The decoded credentials of an `Authorization: Basic` value (latin1, as RFC 7617 allows), or null when it is not one. */
function basicCredentials(value: string): { scheme: string; space: string; decoded: string } | null {
  const m = BASIC_RE.exec(value.trim());
  if (!m) return null;
  try {
    return { scheme: m[1]!, space: m[2]!, decoded: atob(m[3]!) };
  } catch {
    return null;
  }
}

/**
 * True when `value` holds `b`'s placeholder as it is, or (an Authorization header) inside Basic credentials. A
 * `github` binding counts only in the `Authorization` header: GitHub reflects other headers back in the response
 * (api.github.com echoes `X-GitHub-Api-Version` in its 400 body). Elsewhere its placeholder goes out as it is.
 */
function headerHolds(name: string, value: string, b: EgressSecretBinding): boolean {
  const authorization = name.toLowerCase() === "authorization";
  if (b.kind === "github" && !authorization) return false;
  if (value.includes(b.placeholder)) return true;
  return authorization && (basicCredentials(value)?.decoded.includes(b.placeholder) ?? false);
}

/** True when the binding's secret may be substituted inside Basic credentials. */
function basicAllowed(b: EgressSecretBinding, s: Extract<EgressCredentialState, { ok: true }>): boolean {
  return b.kind === "github" || b.git !== undefined || s.injection.basic === true;
}

const IPV4_LITERAL_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Why a request is never substituted into whatever the network policy says (null: it may be): plain HTTP, an IP
 * address, a port other than 443, userinfo in the URL.
 */
export function unsubstitutableReason(url: URL): string | null {
  if (url.protocol !== "https:") return "not https";
  const host = url.hostname.toLowerCase();
  if (IPV4_LITERAL_RE.test(host) || host.startsWith("[") || host.includes(":")) return "an IP address";
  if (url.port !== "" && url.port !== "443") return "a port other than 443";
  if (url.username || url.password) return "userinfo in the URL";
  return null;
}

/** `secret` as Basic credentials may carry it: latin1 only (a token outside it is refused, never mangled). */
function latin1(secret: string): string | null {
  return /^[\x00-\xff]*$/.test(secret) ? secret : null;
}

const PREFIX_BYTES = encoder.encode(EGRESS_PLACEHOLDER_PREFIX);

/** How one placeholder in a body is handled: its secret's bytes, kept as it is (null), or the request fails. */
type BodyLookup = (placeholder: string) => Uint8Array | null;

function indexOfPrefix(buf: Uint8Array, from: number): number {
  const first = PREFIX_BYTES[0]!;
  for (let i = buf.indexOf(first, from); i !== -1 && i <= buf.length - PREFIX_BYTES.length; i = buf.indexOf(first, i + 1)) {
    let ok = true;
    for (let j = 1; j < PREFIX_BYTES.length; j++) {
      if (buf[i + j] !== PREFIX_BYTES[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

/**
 * Replaces placeholders in a byte stream. Every placeholder has the same length, so a match is decided once that many
 * bytes from its start are in; the bytes after the last decided position are held for the next chunk.
 */
class BodyReplacer {
  private held = new Uint8Array(0);
  private readonly lookup: BodyLookup;
  constructor(lookup: BodyLookup) {
    this.lookup = lookup;
  }

  /** Bytes that are final, from `chunk` and what was held; `last` flushes everything. */
  push(chunk: Uint8Array, last: boolean): Uint8Array {
    const buf = this.held.length ? concat([this.held, chunk]) : chunk;
    const out: Uint8Array[] = [];
    let cursor = 0;
    // A match can start at any position up to here and still be decided in this buffer.
    const lastStart = buf.length - EGRESS_PLACEHOLDER_LENGTH;
    let at = indexOfPrefix(buf, 0);
    while (at !== -1 && at <= lastStart) {
      const candidate = String.fromCharCode(...buf.subarray(at, at + EGRESS_PLACEHOLDER_LENGTH));
      const replacement = PLACEHOLDER_RE.test(candidate) ? this.lookup(candidate) : null;
      if (replacement) {
        out.push(buf.subarray(cursor, at), replacement);
        cursor = at + EGRESS_PLACEHOLDER_LENGTH;
        at = indexOfPrefix(buf, cursor);
      } else {
        at = indexOfPrefix(buf, at + 1);
      }
    }
    // Keep what could still be the start of a placeholder: from the first undecided prefix match, or the last bytes
    // that could begin the prefix.
    let keepFrom = buf.length;
    if (!last) {
      keepFrom = at !== -1 ? at : Math.max(cursor, buf.length - (EGRESS_PLACEHOLDER_LENGTH - 1));
      keepFrom = Math.max(keepFrom, cursor);
    }
    out.push(buf.subarray(cursor, keepFrom));
    this.held = buf.slice(keepFrom);
    return concat(out);
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** `body` with its placeholders replaced, as a stream. A lookup that throws errors the stream (the request fails). */
function replaceBodyStream(body: ReadableStream<Uint8Array>, lookup: BodyLookup): ReadableStream<Uint8Array> {
  const replacer = new BodyReplacer(lookup);
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const out = replacer.push(chunk, false);
      if (out.length) controller.enqueue(out);
    },
    flush(controller) {
      const out = replacer.push(new Uint8Array(0), true);
      if (out.length) controller.enqueue(out);
    },
  }));
}

/** `bytes` with its placeholders replaced (exported for tests). */
export function replaceBodyBytes(bytes: Uint8Array, lookup: BodyLookup): Uint8Array {
  return new BodyReplacer(lookup).push(bytes, true);
}

/** Exported for tests: the stream form, fed in the given chunks. */
export async function replaceBodyChunks(chunks: Uint8Array[], lookup: BodyLookup): Promise<Uint8Array> {
  const source = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(ch);
      c.close();
    },
  });
  const parts: Uint8Array[] = [];
  const reader = replaceBodyStream(source, lookup).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return concat(parts);
}


/** Reads `body` up to `max` bytes: all of it (`done`), or what was read so far and a stream of the whole body. */
async function readUpTo(body: ReadableStream<Uint8Array>, max: number): Promise<{ done: true; bytes: Uint8Array } | { done: false; rest: ReadableStream<Uint8Array> }> {
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const r = await reader.read();
    if (r.done) return { done: true, bytes: concat(parts) };
    parts.push(r.value);
    size += r.value.byteLength;
    if (size > max) break;
  }
  const head = parts;
  return {
    done: false,
    rest: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const p of head) controller.enqueue(p);
      },
      async pull(controller) {
        const r = await reader.read();
        if (r.done) controller.close();
        else controller.enqueue(r.value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    }),
  };
}

/** Where a placeholder was found in a request. */
export type EgressLocation = "sigv4" | "header" | "basic" | "query" | "body";

/** One credential use on a request (usage analytics; never a value). `host_not_allowed`: its placeholder was sent as it is. */
export interface EgressUsage {
  binding: EgressSecretBinding;
  location: EgressLocation;
  result: "injected" | "host_not_allowed" | "location_not_allowed";
}

/** What the gateway sends, and what was used. */
export interface EgressSubstitution {
  request: Request;
  usage: EgressUsage[];
}

/** The placeholders in `bytes` (each a full, well-formed placeholder). */
function placeholdersIn(bytes: Uint8Array): Set<string> {
  const found = new Set<string>();
  for (let at = indexOfPrefix(bytes, 0); at !== -1 && at <= bytes.length - EGRESS_PLACEHOLDER_LENGTH; at = indexOfPrefix(bytes, at + 1)) {
    const candidate = String.fromCharCode(...bytes.subarray(at, at + EGRESS_PLACEHOLDER_LENGTH));
    if (PLACEHOLDER_RE.test(candidate)) found.add(candidate);
  }
  return found;
}

/** The query string's raw parameter values (after the first `=` of each `&` part), joined by `&`. */
function queryParamValues(search: string): string {
  if (!search.startsWith("?")) return "";
  return search.slice(1).split("&").map((part) => {
    const eq = part.indexOf("=");
    return eq === -1 ? "" : part.slice(eq + 1);
  }).join("&");
}

/** Substitutes into the query string's parameter values only (never a name, never the path), re-encoding the secret. */
function substituteQuery(search: string, placeholder: string, secret: string): string {
  if (!search.startsWith("?")) return search;
  const parts = search.slice(1).split("&").map((part) => {
    const eq = part.indexOf("=");
    if (eq === -1 || !part.slice(eq + 1).includes(placeholder)) return part;
    return `${part.slice(0, eq + 1)}${part.slice(eq + 1).split(placeholder).join(encodeURIComponent(secret))}`;
  });
  return `?${parts.join("&")}`;
}

/**
 * The request as it leaves the gateway, or the error response when a placeholder must be replaced and cannot be.
 *
 * - Never substituted (`unsubstitutableReason`): plain HTTP, an IP address, a port other than 443, userinfo. The
 *   request goes on as it is, placeholders and all.
 * - Pre-scan: only the bindings whose placeholder is in a header, a Basic value, the query or (a body of known length
 *   up to `EGRESS_BODY_BUFFER_MAX`, read here) the body are resolved; a request without one skips the resolver. A
 *   streamed body of unknown length resolves every binding, as before.
 * - Per binding, the host comes first: a credential that does not allow this host leaves its placeholder as it is
 *   (even when the credential is gone and its hosts are still known), so another host never learns its state.
 * - On an allowed host, a credential that is gone fails the request (502, never sent pretending to work); otherwise
 *   its placeholder is replaced where its injection allows.
 */
export async function substituteEgressRequest(
  request: Request,
  bindings: readonly EgressSecretBinding[],
  resolve: EgressResolver,
): Promise<EgressSubstitution | Response> {
  const unchanged = (req: Request = request): EgressSubstitution => ({ request: req, usage: [] });
  if (bindings.length === 0) return unchanged();
  const url = new URL(request.url);
  if (unsubstitutableReason(url) !== null) return unchanged();
  const host = url.hostname.toLowerCase().replace(/\.$/, "");

  const inHeaders = bindings.filter((b) => {
    for (const [k, v] of request.headers) if (headerHolds(k, v, b)) return true;
    return false;
  });
  // Parameter values only, as `substituteQuery` substitutes: a placeholder in a name or the path is never resolved.
  const queryValues = url.search.includes(EGRESS_PLACEHOLDER_PREFIX) ? queryParamValues(url.search) : "";
  const inQuery = queryValues ? bindings.filter((b) => queryValues.includes(b.placeholder)) : [];
  const hasBody = request.body !== null;
  // A body up to the buffer limit is read here (with or without a Content-Length); a larger one streams.
  const read = hasBody ? await readUpTo(request.body!, EGRESS_BODY_BUFFER_MAX) : null;
  const buffered = read?.done ? read.bytes : null;
  const streamed = read && !read.done ? read.rest : null;
  let inBody: EgressSecretBinding[] = [];
  if (buffered) {
    const found = placeholdersIn(buffered);
    inBody = found.size ? bindings.filter((b) => found.has(b.placeholder)) : [];
  } else if (hasBody) {
    inBody = [...bindings];
  }
  const wanted = [...new Set([...inHeaders, ...inQuery, ...inBody])];
  const rebuilt = (headers: Headers, href = request.url): Request => {
    if (!hasBody) return new Request(href, { method: request.method, headers, redirect: "manual" });
    if (buffered) {
      headers.delete("content-length");
      return new Request(href, { method: request.method, headers, body: buffered, redirect: "manual" });
    }
    headers.delete("content-length");
    const init: RequestInit & { duplex?: "half" } = { method: request.method, headers, body: streamed, redirect: "manual", duplex: "half" };
    return new Request(href, init);
  };
  if (wanted.length === 0) return unchanged(buffered ? rebuilt(new Headers(request.headers)) : request);

  let states: Map<string, EgressCredentialState>;
  try {
    states = await resolve(wanted);
  } catch (err) {
    const why = err instanceof Error ? err.message.slice(0, 200) : "unknown error";
    return egressSubstitutionFailed(`camelRun could not read the agent's credentials (${why}). The request was not sent.`);
  }
  const stateOf = (b: EgressSecretBinding): EgressCredentialState => states.get(b.placeholder) ?? { ok: false, reason: "the credential was not found" };
  /** False: the credential's value may not go to this host (its placeholder goes on as it is). Unknown hosts (deleted): true. */
  const hostAllowed = (s: EgressCredentialState): boolean => {
    const networking = s.networking;
    return networking ? credentialAllowsHost(networking, host) : true;
  };

  const usage: EgressUsage[] = [];
  const used = (binding: EgressSecretBinding, location: EgressLocation, result: EgressUsage["result"]) => {
    if (!usage.some((u) => u.binding === binding && u.location === location)) usage.push({ binding, location, result });
  };
  // Signing authenticates the complete wire request. Do not mix it with substitution
  // (or let another binding rewrite the signed headers, query or payload afterwards).
  for (const b of inHeaders) {
    const s = stateOf(b);
    if (!s.ok || !s.sign || !hostAllowed(s) || !request.headers.get("authorization")?.includes(b.placeholder)) continue;
    if (streamed || wanted.length !== 1) {
      return egressSubstitutionFailed(new EgressSubstitutionError(b, "AWS signing requires one credential and a buffered body"));
    }
    try {
      const signed = await s.sign(request, buffered);
      used(b, "sigv4", "injected");
      return { request: signed, usage };
    } catch {
      return egressSubstitutionFailed(new EgressSubstitutionError(b, "AWS signing failed. Check the request, role and OIDC trust policy"));
    }
  }
  const opened = new Map<string, string>();
  const secretFor = async (b: EgressSecretBinding, s: Extract<EgressCredentialState, { ok: true }>): Promise<string> => {
    let v = opened.get(b.placeholder);
    if (v === undefined) {
      try {
        v = await s.open();
      } catch {
        throw new EgressSubstitutionError(b, "its secret could not be decrypted");
      }
      opened.set(b.placeholder, v);
    }
    return v;
  };

  const headers = new Headers();
  let href = request.url;
  try {
    for (const [k, v] of request.headers) {
      let value = v;
      for (const b of inHeaders) {
        if (!headerHolds(k, value, b)) continue;
        const s = stateOf(b);
        const raw = value.includes(b.placeholder);
        if (!hostAllowed(s)) {
          used(b, raw ? "header" : "basic", "host_not_allowed");
          continue;
        }
        if (!s.ok) throw new EgressSubstitutionError(b, s.reason);
        const denied = s.requestAllowed?.(request, url);
        if (denied) throw new EgressSubstitutionError(b, denied);
        if (raw) {
          if (!s.injection.header) {
            used(b, "header", "location_not_allowed");
            continue;
          }
          value = value.replaceAll(b.placeholder, await secretFor(b, s));
          used(b, "header", "injected");
          continue;
        }
        // Inside `Authorization: Basic` (git's credentials): decoded, replaced, encoded again, for opted-in bindings.
        if (!basicAllowed(b, s)) {
          used(b, "basic", "location_not_allowed");
          continue;
        }
        const basic = basicCredentials(value)!;
        const secret = latin1(await secretFor(b, s));
        if (secret === null) throw new EgressSubstitutionError(b, "its value has characters Basic credentials cannot carry");
        const encoded = btoa(basic.decoded.replaceAll(b.placeholder, secret));
        value = `${basic.scheme}${basic.space}${encoded}`;
        used(b, "basic", "injected");
      }
      headers.append(k, value);
    }
    let search = url.search;
    for (const b of inQuery) {
      const s = stateOf(b);
      if (!hostAllowed(s)) {
        used(b, "query", "host_not_allowed");
        continue;
      }
      if (!s.ok) throw new EgressSubstitutionError(b, s.reason);
      const denied = s.requestAllowed?.(request, url);
      if (denied) throw new EgressSubstitutionError(b, denied);
      if (!s.injection.query) {
        used(b, "query", "location_not_allowed");
        continue;
      }
      search = substituteQuery(search, b.placeholder, await secretFor(b, s));
      used(b, "query", "injected");
    }
    if (search !== url.search) {
      const next = new URL(request.url);
      next.search = search;
      href = next.toString();
    }
  } catch (err) {
    if (err instanceof EgressSubstitutionError) return egressSubstitutionFailed(err);
    throw err;
  }
  const finish = (req: Request): EgressSubstitution => ({ request: req, usage });

  // The body is scanned when a credential may be substituted into it here, or one is gone (its placeholder fails it).
  const bodyBindings = inBody.filter((b) => {
    const s = stateOf(b);
    if (!hostAllowed(s)) {
      if (buffered) used(b, "body", "host_not_allowed");
      return false;
    }
    if (!s.ok) return true;
    if (!s.injection.body) {
      if (buffered) used(b, "body", "location_not_allowed");
      return false;
    }
    return true;
  });
  if (bodyBindings.length === 0) return finish(rebuilt(headers, href));
  const replacements = new Map<string, Uint8Array | EgressSubstitutionError>();
  for (const b of bodyBindings) {
    const s = stateOf(b);
    if (!s.ok) {
      replacements.set(b.placeholder, new EgressSubstitutionError(b, s.reason));
      continue;
    }
    const denied = s.requestAllowed?.(request, url);
    if (denied) {
      replacements.set(b.placeholder, new EgressSubstitutionError(b, denied));
      continue;
    }
    try {
      replacements.set(b.placeholder, encoder.encode(await secretFor(b, s)));
    } catch (err) {
      if (err instanceof EgressSubstitutionError) replacements.set(b.placeholder, err);
      else throw err;
    }
  }
  const lookup: BodyLookup = (ph) => {
    const r = replacements.get(ph);
    if (r instanceof EgressSubstitutionError) throw r;
    if (r) {
      const b = bodyBindings.find((x) => x.placeholder === ph);
      if (b) used(b, "body", "injected");
    }
    return r ?? null;
  };
  if (buffered) {
    try {
      const body = replaceBodyBytes(buffered, lookup);
      headers.delete("content-length");
      return finish(new Request(href, { method: request.method, headers, body, redirect: "manual" }));
    } catch (err) {
      if (err instanceof EgressSubstitutionError) return egressSubstitutionFailed(err);
      throw err;
    }
  }
  // Large or unknown length: streamed (chunked). A gone credential's placeholder errors the stream, so the request fails.
  headers.delete("content-length");
  // Node's fetch needs `duplex` for a stream body (the unit tests); workerd ignores it.
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers,
    body: replaceBodyStream(streamed!, lookup),
    redirect: "manual",
    duplex: "half",
  };
  return finish(new Request(href, init));
}

/** `substituteEgressRequest` without the usage: the request as it leaves, or the error response. */
export async function substituteEgressSecrets(
  request: Request,
  bindings: readonly EgressSecretBinding[],
  resolve: EgressResolver,
): Promise<Request | Response> {
  const out = await substituteEgressRequest(request, bindings, resolve);
  return out instanceof Response ? out : out.request;
}

/**
 * The facade's bindings as sent (`undefined`: none sent) against what the agent's object stored: a `503
 * sandbox_policy_unconfirmed` when they differ (an object on older code drops a field it does not know, e.g. a github
 * binding's `ghEnv`, and its VM would boot without it), else null.
 */
export function egressSecretsUnconfirmed(
  sent: readonly EgressSecretBinding[] | null | undefined,
  stored: readonly EgressSecretBinding[] | null | undefined,
): ApiError | null {
  if (sent === undefined || egressSecretsKey(sent) === egressSecretsKey(stored)) return null;
  return new ApiError(503, "sandbox_policy_unconfirmed", "The agent's object did not store the session's sandbox credentials (a rollout is in progress); retry shortly");
}
