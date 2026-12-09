/**
 * Vault credentials of type `environment_variable` (the Claude Managed Agents and OpenAI Agents facades), substituted at
 * egress, as both vendors do it:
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
 * What the gateway does not do (as at both vendors): substitute over plain HTTP, inside an encoding of the placeholder
 * (base64 in `Authorization: Basic`, a signature computed from it), or remove the secret from a response that echoes
 * it back.
 *
 * Which VMs: an agent's `egressSecrets` (set only by the facades, from a session's vaults) are part of its VM's policy
 * key (`vmEgressKey`), so a VM is booted with exactly its bindings and every hop confirms them (lib/sandbox-policy.ts).
 *
 * GitHub repository tokens (`kind: "github"`, the Claude Managed Agents facade's `github_repository` session resources,
 * compat/anthropic/github.ts) are bindings too: the placeholder is in `CMA_GITHUB_TOKEN_<resource>`, the clone's git
 * credential helper hands it to git, and the gateway puts the resource's current token in its place only on HTTPS
 * requests to github.com and api.github.com, in the `Authorization` header only (GitHub reflects other headers, such
 * as `X-GitHub-Api-Version`, in responses). git sends credentials as `Authorization: Basic
 * base64(user:password)`, so for these bindings (only) the gateway also substitutes inside a Basic value: it decodes
 * it, replaces the placeholder and encodes it again. Their key part is marked (`github:`), so code from before them,
 * which would drop the kind, never boots or confirms a VM with them. One of them (`ghEnv`: the session's first
 * repository with a token) also has its placeholder in `GH_TOKEN` and `GITHUB_TOKEN`, so `gh` (which sends
 * `Authorization: token …`) and curl work against api.github.com; a vault credential named either keeps its name.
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
  /** The facade whose vault holds the credential (`cma` Claude, `oai` OpenAI); the tenant is the agent's. */
  facade: "cma" | "oai";
  credentialId: string;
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
}

/** A bound credential as the gateway finds it now: usable, or why it is not. */
export type EgressCredentialState =
  | { ok: true; networking: CredentialNetworking; injection: InjectionLocation; open(): Promise<string> }
  | { ok: false; reason: string };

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
      const problem = secretNameProblem(b.name);
      if (problem) throw new ApiError(400, "invalid_request", `\`${field}\` name ${problem}`);
    }
    if (!isEgressPlaceholder(b.placeholder)) throw new ApiError(400, "invalid_request", `\`${field}\` placeholder is malformed`);
    if (b.facade !== "cma" && b.facade !== "oai") throw new ApiError(400, "invalid_request", `\`${field}\` facade must be cma or oai`);
    if (typeof b.credentialId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(b.credentialId)) {
      throw new ApiError(400, "invalid_request", `\`${field}\` credentialId is malformed`);
    }
    const name = b.name as string;
    if (names.has(name)) throw new ApiError(400, "invalid_request", `\`${field}\` names '${name}' twice`);
    if (placeholders.has(b.placeholder)) throw new ApiError(400, "invalid_request", `\`${field}\` repeats a placeholder`);
    names.add(name);
    placeholders.add(b.placeholder);
    out.push({ name, placeholder: b.placeholder, facade: b.facade, credentialId: b.credentialId, ...(github ? { kind: "github" as const } : {}), ...(github && b.ghEnv === true ? { ghEnv: true as const } : {}) });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The bindings' part of a VM's policy key: "" for none. Names and placeholders only (neither is secret); a `github`
 * binding is marked, so code that does not know the kind (and would drop it) never matches.
 */
export function egressSecretsKey(bindings: readonly EgressSecretBinding[] | null | undefined): string {
  if (!bindings?.length) return "";
  return `secrets:${[...bindings].map((b) => `${b.kind === "github" ? (b.ghEnv ? "github+gh:" : "github:") : ""}${b.name}=${b.placeholder}`).sort().join(",")}`;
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
  return Object.fromEntries((bindings ?? []).map((b) => [b.name, b.placeholder]));
}

/**
 * `GH_TOKEN` and `GITHUB_TOKEN` holding the `ghEnv` binding's placeholder, without a name another binding has (a vault
 * credential of that name wins). In the VM's `/mount` env it is below the `ensureVm` request's `env` and the bindings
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
 * True when `value` holds `b`'s placeholder as it is, or (a `github` binding) inside Basic. A `github` binding counts
 * only in the `Authorization` header: git, gh, curl and GitHub SDKs authenticate with it, and GitHub reflects other
 * headers back in the response (api.github.com echoes `X-GitHub-Api-Version` in its 400 body), which would hand the
 * token to the sandbox. Elsewhere its placeholder goes out as it is.
 */
function headerHolds(name: string, value: string, b: EgressSecretBinding): boolean {
  if (b.kind === "github") {
    if (name.toLowerCase() !== "authorization") return false;
    return value.includes(b.placeholder) || (basicCredentials(value)?.decoded.includes(b.placeholder) ?? false);
  }
  return value.includes(b.placeholder);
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

/**
 * The request as it leaves the gateway: placeholders of `bindings` replaced where their credentials allow, or the
 * error response when a placeholder must be replaced and cannot be. Plain HTTP is never substituted. Only the
 * credentials whose placeholder is in a header, or all of them when the request has a body, are read from the vault.
 */
export async function substituteEgressSecrets(
  request: Request,
  bindings: readonly EgressSecretBinding[],
  resolve: EgressResolver,
): Promise<Request | Response> {
  if (bindings.length === 0) return request;
  const url = new URL(request.url);
  if (url.protocol !== "https:") return request;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const inHeaders = bindings.filter((b) => {
    for (const [k, v] of request.headers) if (headerHolds(k, v, b)) return true;
    return false;
  });
  const hasBody = request.body !== null;
  const wanted = hasBody ? [...bindings] : inHeaders;
  if (wanted.length === 0) return request;

  let states: Map<string, EgressCredentialState>;
  try {
    states = await resolve(wanted);
  } catch (err) {
    const why = err instanceof Error ? err.message.slice(0, 200) : "unknown error";
    return egressSubstitutionFailed(`camelRun could not read the session's vault credentials (${why}). The request was not sent.`);
  }
  const stateOf = (b: EgressSecretBinding): EgressCredentialState => states.get(b.placeholder) ?? { ok: false, reason: "the credential was not found" };

  // Secrets are opened once per request, only for what is replaced.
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
  try {
    for (const [k, v] of request.headers) {
      let value = v;
      for (const b of inHeaders) {
        if (!headerHolds(k, value, b)) continue;
        const s = stateOf(b);
        // A credential that is gone fails the request wherever its placeholder is: never sent pretending to work.
        if (!s.ok) throw new EgressSubstitutionError(b, s.reason);
        if (!s.injection.header || !credentialAllowsHost(s.networking, host)) continue;
        if (value.includes(b.placeholder)) {
          value = value.replaceAll(b.placeholder, await secretFor(b, s));
          continue;
        }
        // A github binding inside `Authorization: Basic` (git's credentials): decoded, replaced, encoded again.
        const basic = basicCredentials(value)!;
        const secret = latin1(await secretFor(b, s));
        if (secret === null) throw new EgressSubstitutionError(b, "its token has characters Basic credentials cannot carry");
        value = `${basic.scheme}${basic.space}${btoa(basic.decoded.replaceAll(b.placeholder, secret))}`;
      }
      headers.append(k, value);
    }
  } catch (err) {
    if (err instanceof EgressSubstitutionError) return egressSubstitutionFailed(err);
    throw err;
  }

  if (!hasBody) return new Request(request.url, { method: request.method, headers, redirect: "manual" });

  // The body is scanned when a credential may be substituted into it here, or one is gone (its placeholder fails it).
  const bodyBindings = wanted.filter((b) => {
    const s = stateOf(b);
    return !s.ok || (s.injection.body && credentialAllowsHost(s.networking, host));
  });
  if (bodyBindings.length === 0) {
    const init: RequestInit & { duplex?: "half" } = { method: request.method, headers, body: request.body, redirect: "manual", duplex: "half" };
    return new Request(request.url, init);
  }
  const replacements = new Map<string, Uint8Array | EgressSubstitutionError>();
  for (const b of bodyBindings) {
    const s = stateOf(b);
    if (!s.ok) {
      replacements.set(b.placeholder, new EgressSubstitutionError(b, s.reason));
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
    return r ?? null;
  };
  const length = Number(request.headers.get("content-length") ?? NaN);
  if (Number.isFinite(length) && length <= EGRESS_BODY_BUFFER_MAX) {
    try {
      const body = replaceBodyBytes(new Uint8Array(await request.arrayBuffer()), lookup);
      headers.delete("content-length");
      return new Request(request.url, { method: request.method, headers, body, redirect: "manual" });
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
    body: replaceBodyStream(request.body!, lookup),
    redirect: "manual",
    duplex: "half",
  };
  return new Request(request.url, init);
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
