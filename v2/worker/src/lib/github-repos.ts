/**
 * GitHub repositories attached to an agent: the core under both native `/v2` agents (`githubRepos`, agent/lifecycle.ts)
 * and Claude Managed Agents `github_repository` session resources (compat/anthropic/github.ts, a thin mapping).
 *
 * - The clone is a git clone in the agent's own sandbox (`AgentDO.runWorkspaceSetup`: the same VM, network policy and
 *   workspace commit as the agent's bash), so `.git` is a real clone the agent commits in and pushes from, and it
 *   persists in the camelFS workspace like any file. A clone that failed is tried again before the next turn.
 * - The token is a secret. It is sealed (AES-GCM under VAULT_SECRET, bound to the tenant and the repo id) in the
 *   TenantDO compat namespace `NS_GITHUB_TOKEN`, never in the agent's config, the sandbox, events or logs. The sandbox
 *   has an opaque placeholder in `CMA_GITHUB_TOKEN_<id>` (lib/egress-secrets.ts, `kind: "github"`); the clone's
 *   credential helper (in its `.git/config`, which names the variable, not the value) gives git that placeholder, and
 *   the egress gateway puts the current token in its place only on HTTPS requests to github.com and api.github.com,
 *   in the `Authorization` header (also inside Basic; GitHub reflects other headers in responses). Anywhere else the
 *   placeholder goes out as it is.
 * - One repository with a token (`ghEnv`: the first one, chosen when it is attached and never moved) also has its
 *   placeholder in `GH_TOKEN` and `GITHUB_TOKEN`, so `gh pr create`, curl and SDKs reach api.github.com with it (a
 *   vault credential named either keeps its own value). Each clone gets a default commit identity
 *   (`DEFAULT_COMMIT_NAME`/`_EMAIL`, local config) when none is set.
 * - Re-sealing a token (rotation) takes effect at the next git request in the same VM: the gateway reads it each time.
 *
 * Stable storage format (shared by both surfaces, so nothing is migrated and DOs on older code accept the bindings):
 * namespace `cma.github_token`, ids `sesrsc_…`, variables `CMA_GITHUB_TOKEN_…`, bindings `{ facade: "cma", kind:
 * "github" }`. For github bindings `facade` names this token store, not the Managed Agents facade.
 */
import { openSecretBound, sealSecretBound, vaultKeys } from "../crypto.ts";
import { ApiError, type Env } from "../types.ts";
import {
  CREDENTIAL_KEY_RE,
  GITHUB_TOKEN_ENV_PREFIX,
  GITHUB_TOKEN_HOSTS,
  newEgressPlaceholder,
  type EgressCredentialState,
  type EgressSecretBinding,
} from "./egress-secrets.ts";
import { hostAllowed, hostMatches, isDenylist, sandboxAllowedHosts, type NetworkPolicy } from "./network-policy.ts";
import type { getTenantStub } from "../tenant-do.ts";
import { NS_CREDENTIAL, NS_CREDENTIAL_KEY as NS_CREDENTIAL_KEY_NS, type NativeCredentialRecord } from "../credentials/native.ts";
import { openCredentialValue } from "../credentials/store.ts";

type Json = Record<string, unknown>;
type TenantStub = ReturnType<typeof getTenantStub>;

/** Sealed tokens, one document per repo (parent: the CMA session, or the native agent). */
export const NS_GITHUB_TOKEN = "cma.github_token";
/** Repositories per session or agent: each is a sandbox variable, and an agent's bound variables are at most 64. */
export const MAX_GITHUB_REPOSITORIES = 16;
/** A clone's time limit (the sandbox's longest command is 1170 s). */
const CLONE_TIMEOUT_S = 900;
const WORKSPACE = "/workspace";
/** The id prefix of a repo (its token document and binding): `GITHUB_BINDING_ID_RE` in egress-secrets.ts. */
export const GITHUB_REPO_ID_PREFIX = "sesrsc_";

const URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/;

export type Checkout = { type: "branch"; name: string } | { type: "commit"; sha: string };

export interface GitHubRepoInput {
  url: string;
  repo: string;
  token: string | null;
  mountPath: string;
  checkout: Checkout | null;
}

/** What an agent keeps of a repository (no token, no placeholder). */
export interface GitHubMount {
  url: string;
  mountPath: string;
  checkout: Checkout | null;
  /** The sandbox variable that holds the token's placeholder. */
  envName: string;
  /** A token is stored: the clone uses the credential helper (without one, a private repository is refused at once). */
  hasToken: boolean;
  /** Read-only clone: `remote.origin.pushurl` is disabled, `GH_TOKEN` is never set, and any credential allows clone/fetch only. */
  readOnly?: boolean;
  /** Set when the agent's network cannot reach github.com: the clone is not tried, and this is its error. */
  unreachable?: string;
  /** The `unreachable` error was logged (once per session). */
  unreachableLogged?: boolean;
  /** Its binding is the agent's `ghEnv` one (GH_TOKEN/GITHUB_TOKEN), chosen when attached and never moved. */
  ghEnv?: boolean;
  /** A clone already at `mountPath` was reused (its `checkout` was not applied): the note does not claim it. */
  reused?: boolean;
}

/** Git push URL set on read-only clones so `git push` fails locally without touching the network. */
export const PUSH_DISABLED_URL = "disabled://push-disabled";

/** What the clone script prints when it reuses a clone already at the mount path (`cloneScript`). */
export const REUSED_CLONE_MARKER = "already cloned at";
/** runtime_kv: set before an agent first seals a GitHub token; its deletion then deletes every token it owns. */
export const GITHUB_TOKENS_WRITTEN_KV = "github_tokens_written";
/** runtime_kv: the native repo ids whose clone was reused with a `checkout` the script did not apply. */
export const GITHUB_REUSED_KV = "github_reused";

/** The repo ids in `GITHUB_REUSED_KV` (the agent object's runtime_kv). */
export function readReusedGitHubRepos(sql: SqlStorage): Set<string> {
  const row = sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = ?1 LIMIT 1`, GITHUB_REUSED_KV).toArray()[0];
  return new Set(row ? (JSON.parse(row.v) as string[]) : []);
}

/** Field names in the caller's API, for error messages. */
export interface GitHubRepoFields {
  url: string;
  token: string;
  mountPath: string;
  checkout: string;
}

export const V2_FIELDS: GitHubRepoFields = { url: "url", token: "token", mountPath: "mountPath", checkout: "checkout" };

export type InvalidFn = (message: string) => Error;
export const v2Invalid: InvalidFn = (message) => new ApiError(400, "invalid_request", message);

/**
 * Validates a repository: `url` is `https://github.com/<owner>/<repo>` without `.git` (other forms, SSH included, are
 * refused); a token of 1-4096 visible ASCII characters; a mount path under `/workspace` (default `/workspace/<repo>`);
 * `checkout` a branch or a commit.
 */
export function parseGitHubRepo(
  raw: { url: unknown; token: unknown; mountPath: unknown; checkout: unknown },
  f: GitHubRepoFields = V2_FIELDS,
  invalid: InvalidFn = v2Invalid,
): GitHubRepoInput {
  if (typeof raw.url !== "string" || raw.url.length < 1 || raw.url.length > 2048) throw invalid(`${f.url}: must be a string of 1-2048 characters`);
  const m = URL_RE.exec(raw.url);
  if (!m || m[2]!.endsWith(".git") || m[2] === "." || m[2] === "..") {
    throw invalid(`${f.url}: must be a GitHub repository URL of the form https://github.com/<owner>/<repo>, without a .git suffix (got '${raw.url.includes("@") ? "[a URL with credentials, not shown]" : raw.url.slice(0, 200)}')`);
  }
  const repo = m[2]!;
  let token: string | null = null;
  if (raw.token !== undefined && raw.token !== null) token = parseGitHubToken(raw.token, f.token, invalid);
  let mountPath = `${WORKSPACE}/${repo}`;
  if (raw.mountPath !== undefined && raw.mountPath !== null) mountPath = parseMountPath(raw.mountPath, f.mountPath, invalid);
  let checkout: Checkout | null = null;
  if (raw.checkout !== undefined && raw.checkout !== null) {
    const c = raw.checkout as Json;
    const k = f.checkout;
    if (!c || typeof c !== "object" || Array.isArray(c)) throw invalid(`${k}: must be an object`);
    if (c.type === "branch") {
      if (typeof c.name !== "string" || c.name.length < 1 || c.name.length > 255) throw invalid(`${k}.name: must be a string of 1-255 characters`);
      // A git branch name (git check-ref-format), so it is safe as a clone argument.
      if (c.name.startsWith("-") || c.name.startsWith("/") || c.name.endsWith("/") || c.name.endsWith(".lock") || c.name.endsWith(".") ||
          /[\x00-\x20~^:?*[\\\x7f]|\.\.|@\{|\/\//.test(c.name)) {
        throw invalid(`${k}.name: is not a valid branch name`);
      }
      checkout = { type: "branch", name: c.name };
    } else if (c.type === "commit") {
      if (typeof c.sha !== "string" || !/^[0-9a-fA-F]{7,64}$/.test(c.sha)) throw invalid(`${k}.sha: must be a commit SHA of 7-64 hexadecimal characters`);
      checkout = { type: "commit", sha: c.sha.toLowerCase() };
    } else {
      throw invalid(`${k}.type: must be 'branch' or 'commit'`);
    }
  }
  return { url: raw.url, repo, token, mountPath, checkout };
}

/** A token: 1-4096 visible ASCII characters (it is sent in an HTTP header). */
export function parseGitHubToken(raw: unknown, field = V2_FIELDS.token, invalid: InvalidFn = v2Invalid): string {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > 4096) throw invalid(`${field}: must be a string of 1-4096 characters`);
  if (!/^[\x21-\x7e]+$/.test(raw)) throw invalid(`${field}: must be visible ASCII characters without spaces`);
  return raw;
}

function parseMountPath(raw: unknown, field: string, invalid: InvalidFn): string {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > 4096) throw invalid(`${field}: must be a string of 1-4096 characters`);
  const parts = raw.split("/").filter(Boolean);
  if (parts.some((p) => p === "." || p === ".." || /[\\\u0000-\u001f\u007f]/.test(p))) {
    throw invalid(`${field}: must be a directory path without '.', '..', backslashes or control characters`);
  }
  if (!raw.startsWith("/") || parts[0] !== "workspace" || parts.length < 2) {
    throw invalid(`${field}: must be a directory under ${WORKSPACE} (got '${raw.slice(0, 200)}')`);
  }
  if (parts[1] === ".git") throw invalid(`${field}: cannot be the workspace's own .git directory`);
  return `/${parts.join("/")}`;
}

/** The mount's path in the agent's workspace repo (`/workspace` is its root). */
export function githubRepoPath(mountPath: string): string {
  return mountPath.slice(WORKSPACE.length + 1);
}

/** Two repositories may not be cloned into the same directory, or one inside another. */
export function assertDistinctMounts(paths: string[], field = V2_FIELDS.mountPath, invalid: InvalidFn = v2Invalid): void {
  const sorted = [...paths].sort();
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === sorted[i - 1] || sorted[i]!.startsWith(`${sorted[i - 1]}/`)) {
      throw invalid(`${field}: '${sorted[i]}' overlaps another repository's ${field} '${sorted[i - 1]}'`);
    }
  }
}

/** Why the sandbox under `network` cannot reach github.com, or undefined when it can. */
export function githubUnreachable(network: NetworkPolicy | null | undefined, native = false): string | undefined {
  if (!network) return undefined;
  const deny = isDenylist(network);
  const ok = deny ? hostAllowed("github.com", network) : hostMatches("github.com", sandboxAllowedHosts(network));
  if (ok) return undefined;
  return native
    ? `The agent's network policy does not let the sandbox reach github.com (${deny ? "remove it from network.blockedHosts" : "add it to network.allowedHosts"}), so the repository was not cloned`
    : "The session's environment networking does not let the sandbox reach github.com (add it to allowed_hosts), so the repository was not cloned";
}

/** A new repo id (`sesrsc_` and 24 random characters). */
export function newGitHubRepoId(): string {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  let out = "";
  // 248 = 4 * 62: rejection sampling keeps every character uniform.
  while (out.length < 24) for (const b of crypto.getRandomValues(new Uint8Array(32))) if (b < 248 && out.length < 24) out += alphabet[b % 62];
  return GITHUB_REPO_ID_PREFIX + out;
}

/** The sandbox variable of a repo's placeholder. */
export function githubEnvName(repoId: string): string {
  return `${GITHUB_TOKEN_ENV_PREFIX}${repoId.replace(/^sesrsc_/, "")}`;
}

/** A new repo's binding: a fresh placeholder for its variable (`ghEnv`: also in GH_TOKEN and GITHUB_TOKEN). */
export function githubBinding(repoId: string, ghEnv = false): EgressSecretBinding {
  return { name: githubEnvName(repoId), placeholder: newEgressPlaceholder(), facade: "cma", credentialId: repoId, kind: "github", ...(ghEnv ? { ghEnv: true as const } : {}) };
}

/** The commit identity a clone gets when none is configured (the agent or user can set their own). */
export const DEFAULT_COMMIT_NAME = "camelRun Agent";
export const DEFAULT_COMMIT_EMAIL = "agent@users.noreply.run.camelai.com";

const tokenAad = (tenantId: string, resourceId: string) => `github-token:${tenantId}:${resourceId}`;

/**
 * Seals and stores a repo's token (null: none, so a push fails until one is set). `parent` is the CMA session or the
 * native agent; the document keeps its historical `session_id` field name for either.
 */
export async function storeGitHubToken(
  env: Env, tenant: TenantStub, tenantId: string, parent: string, resourceId: string, token: string | null, credential?: GitHubCredentialRef,
  opts?: { readOnly?: boolean; repoUrl?: string },
): Promise<void> {
  const readOnlyFields = opts?.readOnly ? { read_only: true as const, ...(opts.repoUrl ? { repo_url: opts.repoUrl } : {}) } : {};
  if (credential) {
    // A reference to a stored credential (`githubRepos[].credential`): no copy of the value, so a rotation or a delete
    // of the credential reaches the gateway at its next request.
    await tenant.compatPut(NS_GITHUB_TOKEN, resourceId, { token: { resource_id: resourceId, session_id: parent, sealed: null, credential_id: credential.id, credential_key: credential.key, ...readOnlyFields, updated_at: new Date().toISOString() } }, parent);
    return;
  }
  const sealed = token === null ? null : await sealSecretBound(token, vaultKeys(env), tokenAad(tenantId, resourceId));
  await tenant.compatPut(NS_GITHUB_TOKEN, resourceId, { token: { resource_id: resourceId, session_id: parent, sealed, ...readOnlyFields, updated_at: new Date().toISOString() } }, parent);
}

/**
 * Enforces read-only access for a `read_only` GitHub token binding at the egress gateway: only git clone/fetch HTTPS
 * endpoints (`GET /<owner>/<repo>(.git)?/info/refs` with no service or `service=git-upload-pack`, `POST .../git-upload-pack`,
 * `GET .../HEAD`, `GET .../objects/...`) on `github.com` are permitted. Pushes (`git-receive-pack`) and `api.github.com`
 * are refused without opening the token.
 */
export function githubReadOnlyRequestDenied(request: Request, url: URL, repoUrl?: string): string | null {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host !== "github.com") return "read-only GitHub repositories only allow git clone/fetch from github.com (API writes and PRs are disabled)";
  if (!repoUrl) return "read-only GitHub repository URL is missing";
  const rawPath = url.pathname;
  if (/(\.\.|\\|\x00|%2f|%2e|%5c)/i.test(rawPath) || rawPath.includes("//")) return "read-only GitHub repositories refuse ambiguous paths";
  const parsed = URL_RE.exec(repoUrl);
  if (!parsed) return "read-only GitHub repository URL is invalid";
  const prefix = `/${parsed[1]}/${parsed[2]}`.toLowerCase();
  const lower = rawPath.toLowerCase();
  const subpath = lower.startsWith(`${prefix}.git/`)
    ? rawPath.slice(prefix.length + 4)
    : lower.startsWith(`${prefix}/`)
      ? rawPath.slice(prefix.length)
      : null;
  if (subpath === null) return `read-only GitHub repositories only allow git clone/fetch for ${repoUrl}`;
  const method = request.method.toUpperCase();
  if (method === "GET" && subpath === "/info/refs") {
    for (const [k, v] of url.searchParams) {
      if (k.toLowerCase() !== "service" || v !== "git-upload-pack") {
        return "read-only GitHub repositories forbid non-upload-pack info/refs requests (pushing is disabled)";
      }
    }
    return null;
  }
  if (method === "POST" && subpath === "/git-upload-pack") return null;
  if (method === "GET" && (subpath === "/HEAD" || subpath.startsWith("/objects/"))) return null;
  return `read-only GitHub repositories forbid ${method} ${subpath} (pushing and API access are disabled)`;
}

/**
 * The gateway's view of `github` bindings (`EgressResolver`): the resource's token now, for github.com and
 * api.github.com in the Authorization header only. A deleted resource, or one without a token, is not usable (the request is not sent).
 */
export async function resolveGitHubTokens(
  env: Env,
  tenant: TenantStub,
  tenantId: string,
  bindings: readonly EgressSecretBinding[],
  out: Map<string, EgressCredentialState>,
): Promise<void> {
  if (bindings.length === 0) return;
  const docs = await tenant.compatGetMany(NS_GITHUB_TOKEN, bindings.map((b) => b.credentialId));
  const tokenDocs = docs.map((d) => (d?.token ?? null) as { sealed?: string | null; credential_id?: string; credential_key?: string; read_only?: boolean; repo_url?: string } | null);
  // Repos that reference a stored credential (`githubRepos[].credential`): its current record, read in one batch.
  const refIds = [...new Set(tokenDocs.map((t) => t?.credential_id).filter((id): id is string => typeof id === "string"))];
  const refDocs = refIds.length ? await tenant.compatGetMany(NS_CREDENTIAL, refIds) : [];
  const refs = new Map(refIds.map((id, i) => [id, (refDocs[i]?.credential ?? null) as NativeCredentialRecord | null]));
  bindings.forEach((b, i) => {
    const t = tokenDocs[i] ?? null;
    if (!t) return out.set(b.placeholder, { ok: false, reason: "the GitHub repository was detached (its github_repository resource was deleted, or its githubRepos entry removed)" });
    const readOnlyGuard = t.read_only ? { requestAllowed: (req: Request, url: URL) => githubReadOnlyRequestDenied(req, url, t.repo_url) } : {};
    if (typeof t.credential_id === "string") {
      const c = refs.get(t.credential_id) ?? null;
      // Gone: GitHub's hosts get a failed request; any other host gets the placeholder as it is (its hosts are known).
      if (!c || c.id !== t.credential_id) {
        return out.set(b.placeholder, { ok: false, reason: `credential '${t.credential_key ?? t.credential_id}' was deleted`, networking: { type: "limited", allowed_hosts: [...GITHUB_TOKEN_HOSTS] } });
      }
      // Only github.com and api.github.com, in the Authorization header, and only those of them the credential allows.
      const hosts = GITHUB_TOKEN_HOSTS.filter((h) => hostMatches(h, c.allowed_hosts));
      const sealedRef = c.sealed;
      return out.set(b.placeholder, {
        ok: true,
        networking: { type: "limited", allowed_hosts: hosts },
        injection: { header: true, body: false },
        ...readOnlyGuard,
        open: () => openCredentialValue(env, tenantId, "v2", c.id, sealedRef),
      });
    }
    if (!t.sealed) return out.set(b.placeholder, { ok: false, reason: "the GitHub repository has no token (no authorization_token on the resource, or no token in githubRepos)" });
    const sealed = t.sealed;
    out.set(b.placeholder, {
      ok: true,
      networking: { type: "limited", allowed_hosts: [...GITHUB_TOKEN_HOSTS] },
      injection: { header: true, body: false },
      ...readOnlyGuard,
      open: () => openSecretBound(sealed, vaultKeys(env), tokenAad(tenantId, b.credentialId)),
    });
  });
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Exit codes of the clone script, besides git's own. */
export const EXIT_NOT_EMPTY = 10;
export const EXIT_CLONE = 11;
export const EXIT_CHECKOUT = 12;

/**
 * The shell script that clones `m` into its mount path, as the sandbox user. Idempotent: a mount path that already
 * holds a clone is left as it is (the workspace keeps it across VMs). The credential helper it configures prints the
 * placeholder variable at the time git asks (`$CMA_GITHUB_TOKEN_…`, expanded by git's shell, never written down);
 * without a token the clone itself asks for no credentials, so a private repository fails as unauthenticated. Both
 * reset the github.com helpers git may have from elsewhere (`-c` outranks the environment's GIT_CONFIG_*).
 */
export function cloneScript(m: GitHubMount): string {
  const helper = `!f() { test "$1" = get || return 0; echo username=x-access-token; echo "password=$${m.envName}"; }; f`;
  const branch = m.checkout?.type === "branch" ? ` --branch ${shq(m.checkout.name)}` : "";
  const roHelper = m.readOnly && !m.hasToken ? "''" : '"$helper"';
  const reuseHelper = m.readOnly
    ? `  git -C "$dest" config --local --replace-all credential.helper '' && git -C "$dest" config --local --replace-all credential.https://github.com.helper ${roHelper} || exit ${EXIT_CLONE}`
    : `  git -C "$dest" config --local --replace-all credential.helper '' && git -C "$dest" config --local --replace-all credential.https://github.com.helper "$helper" || exit ${EXIT_CLONE}`;
  const reusePushUrl = m.readOnly
    ? `  git -C "$dest" config --local --replace-all remote.origin.pushurl ${shq(PUSH_DISABLED_URL)} || exit ${EXIT_CLONE}`
    : `  git -C "$dest" config --local --unset-all remote.origin.pushurl ${shq(`^${PUSH_DISABLED_URL}$`)} 2>/dev/null || true`;
  const lines = [
    "export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never",
    `dest=${shq(m.mountPath)}`,
    `helper=${shq(helper)}`,
    // A clone already there (the workspace keeps it; a repo attached again, or a fork's) is reused only if it is this
    // repository, and its credential helper is pointed at this attachment's variable.
    `if [ -d "$dest/.git" ]; then`,
    `  have="$(git -C "$dest" config --get remote.origin.url 2>/dev/null)"`,
    `  if [ "$have" != ${shq(`${m.url}.git`)} ] && [ "$have" != ${shq(m.url)} ]; then echo "$dest already holds another repository" >&2; exit ${EXIT_NOT_EMPTY}; fi`,
    // --replace-all: a config that has several values for either key (git config --add) is rewritten, not refused.
    // The requested `checkout` is not applied to a reused clone (its branch is the agent's to change with git).
    reuseHelper,
    reusePushUrl,
    `  [ -n "$(git -C "$dest" config user.name | tr -d '[:space:]')" ] || git -C "$dest" config --local user.name ${shq(DEFAULT_COMMIT_NAME)} || exit ${EXIT_CLONE}`,
    `  [ -n "$(git -C "$dest" config user.email | tr -d '[:space:]')" ] || git -C "$dest" config --local user.email ${shq(DEFAULT_COMMIT_EMAIL)} || exit ${EXIT_CLONE}`,
    `  echo "${REUSED_CLONE_MARKER} $dest"; exit 0`,
    "fi",
    `if [ -e "$dest" ] && [ -n "$(ls -A "$dest" 2>/dev/null)" ]; then echo "$dest already exists and is not empty" >&2; exit ${EXIT_NOT_EMPTY}; fi`,
    `mkdir -p "$(dirname "$dest")" || exit ${EXIT_CLONE}`,
  ];
  if (m.readOnly) {
    if (m.hasToken) {
      lines.push(
        "used_auth=0",
        `if ! git -c credential.helper= -c credential.https://github.com.helper= clone --quiet${branch} -- ${shq(`${m.url}.git`)} "$dest" 2>/dev/null; then`,
        `  rm -rf "$dest"`,
        "  used_auth=1",
        `  git -c credential.helper= -c credential.https://github.com.helper= -c credential.https://github.com.helper="$helper" clone --quiet${branch} -- ${shq(`${m.url}.git`)} "$dest" || { rm -rf "$dest"; exit ${EXIT_CLONE}; }`,
        "fi",
        `cd "$dest" || exit ${EXIT_CLONE}`,
        `if [ "$used_auth" = 1 ]; then`,
        `  git config --local --replace-all credential.helper '' && git config --local --replace-all credential.https://github.com.helper "$helper" || { cd /; rm -rf "$dest"; exit ${EXIT_CLONE}; }`,
        "else",
        `  git config --local --replace-all credential.helper '' && git config --local --replace-all credential.https://github.com.helper '' || { cd /; rm -rf "$dest"; exit ${EXIT_CLONE}; }`,
        "fi",
      );
    } else {
      lines.push(
        `git -c credential.helper= -c credential.https://github.com.helper= clone --quiet${branch} -- ${shq(`${m.url}.git`)} "$dest" || { rm -rf "$dest"; exit ${EXIT_CLONE}; }`,
        `cd "$dest" || exit ${EXIT_CLONE}`,
        `git config --local --replace-all credential.helper '' && git config --local --replace-all credential.https://github.com.helper '' || { cd /; rm -rf "$dest"; exit ${EXIT_CLONE}; }`,
      );
    }
    lines.push(
      `git config --local --replace-all remote.origin.pushurl ${shq(PUSH_DISABLED_URL)} || { cd /; rm -rf "$dest"; exit ${EXIT_CLONE}; }`,
    );
  } else {
    const clone = m.hasToken
      ? `git -c credential.helper= -c credential.https://github.com.helper= -c credential.https://github.com.helper="$helper" clone --quiet${branch} -- ${shq(`${m.url}.git`)} "$dest"`
      : `git -c credential.helper= -c credential.https://github.com.helper= clone --quiet${branch} -- ${shq(`${m.url}.git`)} "$dest"`;
    lines.push(
      `${clone} || { rm -rf "$dest"; exit ${EXIT_CLONE}; }`,
      `cd "$dest" || exit ${EXIT_CLONE}`,
      // Later fetches and pushes: only this helper, for github.com.
      `git config --local --replace-all credential.helper '' && git config --local --replace-all credential.https://github.com.helper "$helper" || { cd /; rm -rf "$dest"; exit ${EXIT_CLONE}; }`,
    );
  }
  lines.push(
    // A plain `git commit` works: a default identity in the clone only, when none is configured anywhere.
    // (Local config beats --global: to change it later, set it in the clone, with -c, or GIT_AUTHOR_*/GIT_COMMITTER_*.)
    // A fresh clone that cannot be configured is removed, so the retry clones again instead of reusing it half-made.
    `[ -n "$(git config user.name | tr -d '[:space:]')" ] || git config --local user.name ${shq(DEFAULT_COMMIT_NAME)} || { cd /; rm -rf "$dest"; exit ${EXIT_CLONE}; }`,
    `[ -n "$(git config user.email | tr -d '[:space:]')" ] || git config --local user.email ${shq(DEFAULT_COMMIT_EMAIL)} || { cd /; rm -rf "$dest"; exit ${EXIT_CLONE}; }`,
  );
  if (m.checkout?.type === "commit") {
    const sha = shq(m.checkout.sha);
    lines.push(
      `if ! git -c advice.detachedHead=false checkout --quiet ${sha} 2>/dev/null; then`,
      `  git fetch --quiet origin ${sha} && git -c advice.detachedHead=false checkout --quiet FETCH_HEAD || { cd /; rm -rf "$dest"; exit ${EXIT_CHECKOUT}; }`,
      "fi",
    );
  }
  lines.push(`echo "cloned ${m.url} into $dest"`);
  return lines.join("\n");
}

/** The setup step id of a resource's clone (`AgentDO.runWorkspaceSetup`). */
export function cloneStepId(resourceId: string): string {
  return `github:${resourceId}`;
}

export function cloneStep(resourceId: string, m: GitHubMount): { id: string; command: string; timeoutS: number } {
  return { id: cloneStepId(resourceId), command: cloneScript(m), timeoutS: CLONE_TIMEOUT_S };
}

export type RepositoryErrorType =
  | "repository_clone_error"
  | "repository_authentication_error"
  | "repository_forbidden_error"
  | "repository_not_found_error"
  | "repository_checkout_error";

/** Placeholders are not secret, but they are not shown either. */
export function scrub(text: string): string {
  return text.replace(/camelrun_ph_[A-Za-z0-9_-]+/g, "[placeholder]");
}

/** What a failed clone's git output means, in Managed Agents' repository error types. */
export function classifyCloneFailure(exitCode: number | null, stderr: string): RepositoryErrorType {
  if (exitCode === EXIT_CHECKOUT) return "repository_checkout_error";
  if (exitCode === EXIT_NOT_EMPTY || exitCode === null) return "repository_clone_error";
  if (/Remote branch .* not found|couldn't find remote ref|not our ref|reference is not a tree/i.test(stderr)) return "repository_checkout_error";
  if (/Repository not found|returned error: 404/i.test(stderr)) return "repository_not_found_error";
  if (/returned error: 403|Permission to .* denied|Write access to repository not granted/i.test(stderr)) return "repository_forbidden_error";
  if (/Authentication failed|could not read (Username|Password)|terminal prompts disabled|returned error: 401|Invalid username or password/i.test(stderr)) {
    return "repository_authentication_error";
  }
  return "repository_clone_error";
}

/** The agent's instructions about its repositories. */
export function githubNote(mounts: GitHubMount[], where = "this session"): string {
  const allReadOnly = mounts.length > 0 && mounts.every((m) => m.readOnly);
  const lines = mounts.map((m) => {
    const want = m.checkout?.type === "branch" ? `branch ${m.checkout.name}` : m.checkout?.type === "commit" ? `commit ${m.checkout.sha}` : "";
    const at = !want ? "" : m.reused ? ` (an existing clone, reused as it was: it may not be on the requested ${want}; check with git)` : ` (${want})`;
    const ro = m.readOnly && !allReadOnly ? " (read-only: push disabled)" : "";
    return `- ${m.url} at ${m.mountPath}${at}${ro}`;
  });
  const intro = allReadOnly
    ? `GitHub repositories cloned read-only into ${where} (git clones: fetch and commit locally on a new branch; remote pushing and opening pull requests are disabled — remote push URL is disabled and no push credentials are configured):`
    : `GitHub repositories cloned into ${where} (git clones: commit, fetch and push with git; github.com credentials are configured in each clone${
      mounts.some((m) => m.ghEnv) ? "; gh and the GitHub API are authenticated through GH_TOKEN, so `gh pr create` works" : ""
    }):`;
  return [
    intro,
    ...lines,
    "Each clone has a default commit identity in its local config when none was configured; to commit as someone else, run `git config user.name …` and `git config user.email …` inside the clone (not --global, which the local value overrides).",
  ].join("\n");
}

// ---- Native /v2 agents (`githubRepos` on `PUT /v2/agents/:key`) ----

/** One entry of `githubRepos` as the API takes it. */
export interface AgentGitHubRepoInput {
  url: string;
  token?: string | null;
  /**
   * The key of a stored credential (`PUT /v2/credentials/:key`) that holds the repository's token, in place of
   * `token`: the only way over Hosted MCP, where a token would land in the model's transcript.
   */
  credential?: string | null;
  mountPath?: string | null;
  checkout?: Checkout | null;
  /** Read-only clone: disable push remote, omit GH_TOKEN, and restrict any token to clone/fetch only. */
  readOnly?: boolean;
}

/** A stored credential a repo's token document points at (`githubRepos[].credential`). */
export interface GitHubCredentialRef {
  id: string;
  key: string;
}

/**
 * A validated `githubRepos` entry: `keepToken` when the request left `token` out; `credential` the key it references,
 * and `credentialRef` that key resolved by the Worker (`resolveGitHubRepoCredentials`) before it reaches the agent.
 */
export type AgentGitHubRepoUpsert = GitHubRepoInput & { keepToken?: boolean; readOnly?: boolean; credential?: string; credentialRef?: GitHubCredentialRef };

/** One repo as an agent's config keeps it (no token, no placeholder: its binding is in `egressSecrets`). */
export interface AgentGitHubRepo {
  /** `sesrsc_…`: the token document's id and the binding's `credentialId`. */
  id: string;
  url: string;
  mountPath: string;
  checkout: Checkout | null;
  hasToken: boolean;
  /** Read-only clone: push remote disabled, no GH_TOKEN, clone/fetch only. */
  readOnly?: true;
  /** The stored credential (its key) the token comes from, when `githubRepos[].credential` named one. */
  credential?: string;
  /** Its placeholder is also in GH_TOKEN and GITHUB_TOKEN (the binding's `ghEnv`). */
  ghEnv?: true;
}

/**
 * Definitions and channels store their config as given (only headers are sealed), so they cannot hold a token:
 * `githubRepos` belongs on the agent (`PUT /v2/agents/:key`), which seals it.
 */
export function refuseGitHubRepos(config: { githubRepos?: unknown } | null | undefined, where: string): void {
  if (config?.githubRepos !== undefined && config.githubRepos !== null) {
    throw v2Invalid(`githubRepos: not supported on ${where}; set it on the agent (PUT /v2/agents/:key), which seals the token`);
  }
}

/** Validates `githubRepos` (null or empty: none). Mount paths may not overlap. */
export function normalizeGitHubReposInput(raw: unknown): AgentGitHubRepoUpsert[] | null {
  if (raw === null) return null;
  if (!Array.isArray(raw) || raw.length > MAX_GITHUB_REPOSITORIES) {
    throw v2Invalid(`githubRepos: must be an array of at most ${MAX_GITHUB_REPOSITORIES} repositories (or null)`);
  }
  const out = raw.map((r, i) => {
    if (!r || typeof r !== "object" || Array.isArray(r)) throw v2Invalid(`githubRepos[${i}]: must be an object`);
    const o = r as Json;
    if (o.readOnly !== undefined && typeof o.readOnly !== "boolean") {
      throw v2Invalid(`githubRepos[${i}].readOnly: must be a boolean`);
    }
    const readOnly = o.readOnly === true ? { readOnly: true as const } : {};
    const fields = { url: `githubRepos[${i}].url`, token: `githubRepos[${i}].token`, mountPath: `githubRepos[${i}].mountPath`, checkout: `githubRepos[${i}].checkout` };
    const parsed = parseGitHubRepo({ url: o.url, token: o.token, mountPath: o.mountPath, checkout: o.checkout }, fields);
    if (o.credential !== undefined && o.credential !== null) {
      // A token where a key goes: refused without echoing it (it would land in errors, logs, transcripts).
      if (typeof o.credential === "string" && looksLikeGitHubToken(o.credential)) throw v2Invalid(GITHUB_TOKEN_AS_KEY);
      if (typeof o.credential !== "string" || !CREDENTIAL_KEY_RE.test(o.credential)) {
        throw v2Invalid(`githubRepos[${i}].credential: must be a stored credential's key (1 to 128 letters, digits, '_' and '-')`);
      }
      if (o.token !== undefined && o.token !== null) throw v2Invalid(`githubRepos[${i}]: give either token or credential, not both`);
      return { ...parsed, ...readOnly, keepToken: false, credential: o.credential };
    }
    // `token` (and `credential`) omitted keeps the stored one; `null` clears it.
    return { ...parsed, ...readOnly, keepToken: o.token === undefined && o.credential === undefined };
  });
  assertDistinctMounts(out.map((r) => r.mountPath), "githubRepos.mountPath");
  return out.length ? out : null;
}

/** Some entry of a raw `githubRepos` requests `readOnly: true` (needs `githubRepoReadOnlyVersion`). */
export function referencesReadOnlyGitHubRepo(raw: unknown): boolean {
  return Array.isArray(raw) && raw.some((r) => r && typeof r === "object" && (r as Json).readOnly === true);
}

/**
 * The agent's repos after an upsert: an entry with the same `url` and `mountPath` as a current one keeps its id and
 * placeholder (no new VM, no new clone); its `token`, when given, is re-sealed, else the stored one stays. `tokens`
 * are the documents to (re)seal; `removed` the ids whose documents go once the config is written.
 */
export function planAgentGitHubRepos(
  incoming: AgentGitHubRepoUpsert[] | null,
  existing: readonly AgentGitHubRepo[] | undefined,
  existingSecrets: readonly EgressSecretBinding[] | undefined,
): { repos: AgentGitHubRepo[]; bindings: EgressSecretBinding[]; tokens: Array<{ id: string; token: string | null; credential?: GitHubCredentialRef; readOnly?: true; repoUrl?: string }>; removed: string[] } {
  const repos: AgentGitHubRepo[] = [];
  const bindings: EgressSecretBinding[] = [];
  const tokens: Array<{ id: string; token: string | null; credential?: GitHubCredentialRef; readOnly?: true; repoUrl?: string }> = [];
  const kept = new Set<string>();
  for (const r of incoming ?? []) {
    // A credential that was not resolved would be stored as no token: refused, never a repo that cannot push.
    if (r.credential !== undefined && (!r.credentialRef || r.credentialRef.key !== r.credential)) {
      throw v2Invalid(`githubRepos: credential '${r.credential}' was not resolved`);
    }
    const ref = r.credentialRef;
    const credentialView = ref ? { credential: ref.key } : {};
    const wantReadOnly = Boolean(r.readOnly);
    const prev = existing?.find((e) => e.url === r.url && e.mountPath === r.mountPath && Boolean(e.readOnly) === wantReadOnly && !kept.has(e.id));
    const prevBinding = prev && existingSecrets?.find((b) => b.kind === "github" && b.credentialId === prev.id);
    if (prev && (prevBinding || (prev.readOnly && !prev.hasToken))) {
      // The clone is made once: a new checkout would be claimed but never checked out.
      if (JSON.stringify(prev.checkout) !== JSON.stringify(r.checkout)) {
        throw v2Invalid(`githubRepos: the checkout of ${r.url} at ${r.mountPath} cannot change once attached; switch branches with git in the workspace, or attach it at another mountPath`);
      }
      kept.add(prev.id);
      const keep = !ref && r.token === null && r.keepToken === true;
      const hasToken = keep ? prev.hasToken : ref !== undefined || r.token !== null;
      // Read-only clones never expose GH_TOKEN/GITHUB_TOKEN; a repo without a token cannot authenticate gh either.
      const ghEnv = !wantReadOnly && prevBinding?.ghEnv === true && hasToken;
      const keptView = keep && prev.credential !== undefined ? { credential: prev.credential } : credentialView;
      repos.push({ id: prev.id, url: r.url, mountPath: r.mountPath, checkout: r.checkout, hasToken, ...keptView, ...(wantReadOnly ? { readOnly: true as const } : {}), ...(ghEnv ? { ghEnv: true as const } : {}) });
      if (!wantReadOnly || hasToken) {
        const baseBinding = prevBinding ?? githubBinding(prev.id);
        const { ghEnv: _gh, ...plain } = baseBinding;
        bindings.push(ghEnv ? baseBinding : plain);
      }
      if (!keep && (!wantReadOnly || hasToken || prev.hasToken)) {
        tokens.push({ id: prev.id, token: r.token, ...(ref ? { credential: ref } : {}), ...(wantReadOnly ? { readOnly: true as const, repoUrl: r.url } : {}) });
      }
      continue;
    }
    const id = newGitHubRepoId();
    const hasToken = ref !== undefined || r.token !== null;
    repos.push({ id, url: r.url, mountPath: r.mountPath, checkout: r.checkout, hasToken, ...credentialView, ...(wantReadOnly ? { readOnly: true as const } : {}) });
    if (!wantReadOnly || hasToken) {
      bindings.push(githubBinding(id));
      tokens.push({ id, token: r.token, ...(ref ? { credential: ref } : {}), ...(wantReadOnly ? { readOnly: true as const, repoUrl: r.url } : {}) });
    }
  }
  // `ghEnv` (GH_TOKEN/GITHUB_TOKEN) stays on the kept binding that has it while it has a token, never moved (that
  // would replace the VM); when none has it (cleared, detached, or no token until now) the first non-readOnly repo with
  // a token, kept or new, gets it.
  if (!bindings.some((b) => b.ghEnv)) {
    const repo = repos.find((r) => r.hasToken && !r.readOnly);
    const bindingIdx = repo ? bindings.findIndex((b) => b.credentialId === repo.id) : -1;
    if (repo && bindingIdx >= 0) {
      bindings[bindingIdx] = { ...bindings[bindingIdx]!, ghEnv: true };
      repo.ghEnv = true;
    }
  }
  const removed = (existing ?? []).map((e) => e.id).filter((id) => !kept.has(id));
  return { repos, bindings, tokens, removed };
}

/** `egressSecrets` with the agent's repo bindings in place of the ones it had (other bindings kept). */
export function withGitHubRepoBindings(
  secrets: readonly EgressSecretBinding[] | null | undefined,
  previousRepoIds: readonly string[],
  bindings: readonly EgressSecretBinding[],
): EgressSecretBinding[] {
  const drop = new Set(previousRepoIds);
  return [...(secrets ?? []).filter((b) => !(b.kind === "github" && drop.has(b.credentialId))), ...bindings].sort((a, b) => a.name.localeCompare(b.name));
}

/** What the clone and the note need of an agent's repo. */
export function agentRepoMount(r: AgentGitHubRepo): GitHubMount {
  return { url: r.url, mountPath: r.mountPath, checkout: r.checkout, envName: githubEnvName(r.id), hasToken: r.hasToken, ...(r.readOnly ? { readOnly: true } : {}), ...(r.ghEnv ? { ghEnv: true } : {}) };
}

/** The repository note appended to a native agent's instructions (the same as a Managed Agents session's). */
export function agentInstructionsWithRepos(instructions: string, repos: readonly AgentGitHubRepo[] | undefined, reused: ReadonlySet<string> = new Set()): string {
  if (!repos?.length) return instructions;
  const mounts = repos.map((r) => ({ ...agentRepoMount(r), ...(reused.has(r.id) ? { reused: true } : {}) }));
  return [instructions, githubNote(mounts, "this workspace")].filter(Boolean).join("\n\n");
}

/**
 * `AgentDO.githubReposVersion` answers 1 from the code that takes `githubRepos`; an object still on older code
 * (deferred updates during a rollout) has no such method: `503 github_repos_unavailable`, before anything changes.
 * `credentials`: the repos reference stored credentials, which needs `githubRepoCredentialsVersion` (1) as well.
 * `readOnly`: some repo sets `readOnly: true`, which needs `githubRepoReadOnlyVersion` (1) as well.
 */
export async function assertAgentSupportsGitHubRepos(
  stub: { githubReposVersion(): Promise<number> | number; githubRepoCredentialsVersion?(): Promise<number> | number; githubRepoReadOnlyVersion?(): Promise<number> | number },
  credentials = false,
  readOnly = false,
): Promise<void> {
  const probe = async (call: () => Promise<number> | number, method: string): Promise<number | null> => {
    try {
      return await call();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!new RegExp(`${method}|not a function|does not exist|no such method`, "i").test(msg)) throw err;
      return null;
    }
  };
  if ((await probe(() => stub.githubReposVersion(), "githubReposVersion")) !== 1) {
    throw new ApiError(503, "github_repos_unavailable", "This agent runs code from before githubRepos (a rollout is in progress); nothing was changed. Retry shortly.");
  }
  if (credentials) {
    const v = stub.githubRepoCredentialsVersion ? await probe(() => stub.githubRepoCredentialsVersion!(), "githubRepoCredentialsVersion") : null;
    if (v !== 1) {
      throw new ApiError(503, "github_repos_unavailable", "This agent runs code from before githubRepos credential references (a rollout is in progress); nothing was changed. Retry shortly.");
    }
  }
  if (readOnly) {
    const v = stub.githubRepoReadOnlyVersion ? await probe(() => stub.githubRepoReadOnlyVersion!(), "githubRepoReadOnlyVersion") : null;
    if (v !== 1) {
      throw new ApiError(503, "github_repos_unavailable", "This agent runs code from before read-only githubRepos (a rollout is in progress); nothing was changed. Retry shortly.");
    }
  }
}

// ---- Stored credentials as repository tokens (`githubRepos[].credential`) ----

/** A GitHub token's shape (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`): never a credential's key. */
export function looksLikeGitHubToken(value: string): boolean {
  return /^(?:gh[pousr]_|github_pat_)/.test(value);
}

export const GITHUB_TOKEN_AS_KEY =
  "credential: that looks like a GitHub token, not a credential's key. Never pass a token here; a person stores it with PUT /v2/credentials/<key> and you pass that key.";

/** Some entry of a raw `githubRepos` names a stored credential: using one needs what attaching one needs. */
export function referencesGitHubCredential(raw: unknown): boolean {
  return Array.isArray(raw) && raw.some((r) => r && typeof r === "object" && typeof (r as Json).credential === "string");
}

/**
 * What a person runs to store a repository's token as a credential: the hint every "no credential" error carries.
 * The value never goes through an agent or an MCP tool call (it would land in the model's transcript).
 */
export function githubCredentialHint(key: string, repoUrl?: string, opts?: { readOnly?: boolean }): string {
  const repo = repoUrl ? ` for ${repoUrl}` : "";
  const perms = opts?.readOnly ? "Contents: Read-only" : "Contents and Pull requests: Read and write";
  return `An agent cannot store credentials. A person must store a fine-grained GitHub personal access token${repo} (${perms}) outside the agent's chat using an account API key (connected apps cannot manage credentials): ` +
    `curl -X PUT {{BASE_URL}}/v2/credentials/${key} -H "Authorization: Bearer $CAMELRUN_API_KEY" -H "Content-Type: application/json" ` +
    `-d '{"value":"<token>","envName":"GITHUB_PAT","allowedHosts":["github.com","api.github.com"]}'`;
}

/**
 * Resolves each `credential` of validated `githubRepos` to the stored credential it names (`credentialRef`), so the
 * agent stores a reference to it, never a copy of its value. A key with no credential is `404
 * github_credential_not_found` with how to store one; a credential whose `allowedHosts` do not cover github.com is
 * `400 github_credential_hosts` (it was stored for something else). `baseUrl` fills the hint's URL.
 */
export async function resolveGitHubRepoCredentials(
  tenant: Pick<TenantStub, "compatGetMany">,
  repos: AgentGitHubRepoUpsert[] | null,
  baseUrl = "https://run.camelai.com",
): Promise<AgentGitHubRepoUpsert[] | null> {
  if (!repos?.some((r) => r.credential !== undefined)) return repos;
  const keys = [...new Set(repos.flatMap((r) => (r.credential !== undefined ? [r.credential] : [])))];
  const claims = await tenant.compatGetMany(NS_CREDENTIAL_KEY_NS, keys);
  const ids = claims.map((c) => (c && typeof c.credential_id === "string" ? c.credential_id : null));
  const present = ids.filter((id): id is string => id !== null);
  const docs = present.length ? await tenant.compatGetMany(NS_CREDENTIAL, present) : [];
  const byId = new Map(present.map((id, i) => [id, (docs[i]?.credential ?? null) as NativeCredentialRecord | null]));
  const found = new Map<string, NativeCredentialRecord>();
  keys.forEach((key, i) => {
    const rec = ids[i] ? byId.get(ids[i]!) ?? null : null;
    if (rec && rec.key === key) found.set(key, rec);
  });
  return repos.map((r) => {
    if (r.credential === undefined) return r;
    const rec = found.get(r.credential);
    if (!rec) {
      throw new ApiError(404, "github_credential_not_found", `No stored credential '${r.credential}' holds a GitHub token for ${r.url}. ${githubCredentialHint(r.credential, r.url).replaceAll("{{BASE_URL}}", baseUrl)}`);
    }
    if (!hostMatches("github.com", rec.allowed_hosts)) {
      throw new ApiError(400, "github_credential_hosts", `Credential '${r.credential}' is not for GitHub: its allowedHosts (${rec.allowed_hosts.join(", ")}) do not include github.com. Add github.com and api.github.com to it (PUT /v2/credentials/${r.credential} with allowedHosts), or name another credential.`);
    }
    return { ...r, credentialRef: { id: rec.id, key: rec.key } };
  });
}
