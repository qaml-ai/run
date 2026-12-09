/**
 * Claude Managed Agents `github_repository` session resources.
 *
 * A session's `resources` may name GitHub repositories (`{type: "github_repository", url, authorization_token?,
 * mount_path?, checkout?}`); each is cloned into the session's workspace at its `mount_path` (default
 * `/workspace/<repo>`), and its token lets the agent fetch and push. camelRun does it this way:
 *
 * - The clone is a git clone in the session agent's own sandbox (`AgentDO.runWorkspaceSetup`, the same VM, network
 *   policy and workspace commit as the agent's bash), so `.git` is a real clone the agent can commit in and push from,
 *   and it persists in the camelFS workspace like any file. It starts when the session is created and every turn waits
 *   for it before the agent runs; a clone that failed is tried again at the next turn.
 * - A failed clone is a `session.error` event with Managed Agents' repository error types (`repository_clone_error`,
 *   `..._authentication_error`, `..._forbidden_error`, `..._not_found_error`, `..._checkout_error`), `repository_url`
 *   and `retry_status: retrying`: as at Anthropic the session keeps running without the repository.
 * - The token is a secret. It is sealed (AES-GCM under VAULT_SECRET, bound to the tenant and the resource id) in
 *   `cma.github_token`, never in the session document, the agent's config, the sandbox, events or logs. The sandbox has
 *   an opaque placeholder in `CMA_GITHUB_TOKEN_<resource>` (lib/egress-secrets.ts, `kind: "github"`); the clone's
 *   credential helper (in its `.git/config`, which names the variable, not the value) gives git that placeholder, and
 *   the egress gateway puts the current token in its place only on HTTPS requests to github.com and api.github.com,
 *   in the `Authorization` header (also inside Basic; GitHub reflects other headers in responses). Anywhere else
 *   the placeholder goes out as it is.
 * - The first repository with a token (in `resources` order) also has its placeholder in `GH_TOKEN` and `GITHUB_TOKEN`, so
 *   `gh pr create`, curl and SDKs reach api.github.com with it (a vault credential named either keeps its own value).
 *   Each clone gets a default commit identity (`DEFAULT_COMMIT_NAME`/`_EMAIL`, local config) when none is set.
 * - Rotation (`POST /v1/sessions/{id}/resources/{resource_id}` with `authorization_token`) re-seals the token; the
 *   gateway reads it on each request, so the next git request uses the new token, in the same VM.
 */
import { openSecretBound, sealSecretBound, vaultKeys } from "../../crypto.ts";
import {
  GITHUB_TOKEN_ENV_PREFIX,
  GITHUB_TOKEN_HOSTS,
  newEgressPlaceholder,
  type EgressCredentialState,
  type EgressSecretBinding,
} from "../../lib/egress-secrets.ts";
import { hostAllowed, hostMatches, isDenylist, sandboxAllowedHosts, type NetworkPolicy } from "../../lib/network-policy.ts";
import type { getTenantStub } from "../../tenant-do.ts";
import type { Env } from "../../types.ts";
import { invalid } from "./errors.ts";

type Json = Record<string, unknown>;
type TenantStub = ReturnType<typeof getTenantStub>;

/** Sealed tokens, one document per resource (parent: the session). */
export const NS_GITHUB_TOKEN = "cma.github_token";
/** Repositories per session: each is a sandbox variable, and a session's bound variables are at most 64. */
export const MAX_GITHUB_REPOSITORIES = 16;
/** A clone's time limit (the sandbox's longest command is 1170 s). */
const CLONE_TIMEOUT_S = 900;
const WORKSPACE = "/workspace";

const URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/;

export type Checkout = { type: "branch"; name: string } | { type: "commit"; sha: string };

export interface GitHubResourceInput {
  url: string;
  repo: string;
  token: string | null;
  mountPath: string;
  checkout: Checkout | null;
}

/** What a session keeps of a repository besides its public resource object (no token, no placeholder). */
export interface GitHubMount {
  url: string;
  mountPath: string;
  checkout: Checkout | null;
  /** The sandbox variable that holds the token's placeholder. */
  envName: string;
  /** A token is stored: the clone uses the credential helper (without one, a private repository is refused at once). */
  hasToken: boolean;
  /** Set when the session's network cannot reach github.com: the clone is not tried, and this is its error. */
  unreachable?: string;
  /** The `unreachable` error was logged (once per session). */
  unreachableLogged?: boolean;
  /** Its binding is the session's `ghEnv` one (GH_TOKEN/GITHUB_TOKEN), chosen at session create and never moved. */
  ghEnv?: boolean;
}

/**
 * Validates a `github_repository` resource as Managed Agents documents it: `url` is `https://github.com/<owner>/<repo>`
 * without `.git` (other forms, SSH included, are an `invalid_request_error`); `authorization_token` 1-4096 characters;
 * `mount_path` a directory under `/workspace` (default `/workspace/<repo>`); `checkout` a branch or a commit.
 */
export function parseGitHubResource(r: Json): GitHubResourceInput {
  if (typeof r.url !== "string" || r.url.length < 1 || r.url.length > 2048) throw invalid("url: must be a string of 1-2048 characters");
  const m = URL_RE.exec(r.url);
  if (!m || m[2]!.endsWith(".git") || m[2] === "." || m[2] === "..") {
    throw invalid(`url: must be a GitHub repository URL of the form https://github.com/<owner>/<repo>, without a .git suffix (got '${r.url.slice(0, 200)}')`);
  }
  const repo = m[2]!;
  let token: string | null = null;
  if (r.authorization_token !== undefined && r.authorization_token !== null) token = parseToken(r.authorization_token);
  let mountPath = `${WORKSPACE}/${repo}`;
  if (r.mount_path !== undefined && r.mount_path !== null) mountPath = parseMountPath(r.mount_path);
  let checkout: Checkout | null = null;
  if (r.checkout !== undefined && r.checkout !== null) {
    const c = r.checkout as Json;
    if (!c || typeof c !== "object" || Array.isArray(c)) throw invalid("checkout: must be an object");
    if (c.type === "branch") {
      if (typeof c.name !== "string" || c.name.length < 1 || c.name.length > 255) throw invalid("checkout.name: must be a string of 1-255 characters");
      // A git branch name (git check-ref-format), so it is safe as a clone argument.
      if (c.name.startsWith("-") || c.name.startsWith("/") || c.name.endsWith("/") || c.name.endsWith(".lock") || c.name.endsWith(".") ||
          /[\x00-\x20~^:?*[\\\x7f]|\.\.|@\{|\/\//.test(c.name)) {
        throw invalid("checkout.name: is not a valid branch name");
      }
      checkout = { type: "branch", name: c.name };
    } else if (c.type === "commit") {
      if (typeof c.sha !== "string" || !/^[0-9a-fA-F]{7,64}$/.test(c.sha)) throw invalid("checkout.sha: must be a commit SHA of 7-64 hexadecimal characters");
      checkout = { type: "commit", sha: c.sha.toLowerCase() };
    } else {
      throw invalid("checkout.type: must be 'branch' or 'commit'");
    }
  }
  return { url: r.url, repo, token, mountPath, checkout };
}

/** `authorization_token`: 1-4096 visible ASCII characters (it is sent in an HTTP header). */
export function parseToken(raw: unknown): string {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > 4096) throw invalid("authorization_token: must be a string of 1-4096 characters");
  if (!/^[\x21-\x7e]+$/.test(raw)) throw invalid("authorization_token: must be visible ASCII characters without spaces");
  return raw;
}

function parseMountPath(raw: unknown): string {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > 4096) throw invalid("mount_path: must be a string of 1-4096 characters");
  const parts = raw.split("/").filter(Boolean);
  if (parts.some((p) => p === "." || p === ".." || /[\\\u0000-\u001f\u007f]/.test(p))) {
    throw invalid("mount_path: must be a directory path without '.', '..', backslashes or control characters");
  }
  if (!raw.startsWith("/") || parts[0] !== "workspace" || parts.length < 2) {
    throw invalid(`mount_path: must be a directory under ${WORKSPACE} (got '${raw.slice(0, 200)}')`);
  }
  if (parts[1] === ".git") throw invalid("mount_path: cannot be the workspace's own .git directory");
  return `/${parts.join("/")}`;
}

/** The mount's path in the session agent's workspace repo (`/workspace` is its root). */
export function githubRepoPath(mountPath: string): string {
  return mountPath.slice(WORKSPACE.length + 1);
}

/** Two repositories may not be cloned into the same directory, or one inside another. */
export function assertDistinctMounts(paths: string[]): void {
  const sorted = [...paths].sort();
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === sorted[i - 1] || sorted[i]!.startsWith(`${sorted[i - 1]}/`)) {
      throw invalid(`mount_path: '${sorted[i]}' overlaps another repository's mount_path '${sorted[i - 1]}'`);
    }
  }
}

/** Why the sandbox under `network` cannot reach github.com, or undefined when it can. */
export function githubUnreachable(network: NetworkPolicy | null | undefined): string | undefined {
  if (!network) return undefined;
  const ok = isDenylist(network) ? hostAllowed("github.com", network) : hostMatches("github.com", sandboxAllowedHosts(network));
  return ok
    ? undefined
    : "The session's environment networking does not let the sandbox reach github.com (add it to allowed_hosts), so the repository was not cloned";
}

/** The sandbox variable of a resource's placeholder. */
export function githubEnvName(resourceId: string): string {
  return `${GITHUB_TOKEN_ENV_PREFIX}${resourceId.replace(/^sesrsc_/, "")}`;
}

/** A new resource's binding: a fresh placeholder for its variable (`ghEnv`: also in GH_TOKEN and GITHUB_TOKEN). */
export function githubBinding(resourceId: string, ghEnv = false): EgressSecretBinding {
  return { name: githubEnvName(resourceId), placeholder: newEgressPlaceholder(), facade: "cma", credentialId: resourceId, kind: "github", ...(ghEnv ? { ghEnv: true as const } : {}) };
}

/** The commit identity a clone gets when none is configured (the agent or user can set their own). */
export const DEFAULT_COMMIT_NAME = "camelRun Agent";
export const DEFAULT_COMMIT_EMAIL = "agent@users.noreply.run.camelai.com";

/** The resource as Managed Agents shows it (never the token). */
export function githubResourceObject(id: string, input: GitHubResourceInput, now: string): Json {
  return { id, checkout: input.checkout, created_at: now, mount_path: input.mountPath, type: "github_repository", updated_at: now, url: input.url };
}

const tokenAad = (tenantId: string, resourceId: string) => `github-token:${tenantId}:${resourceId}`;

/** Seals and stores a resource's token (null: none, so a push fails until one is set). */
export async function storeGitHubToken(env: Env, tenant: TenantStub, tenantId: string, sessionId: string, resourceId: string, token: string | null): Promise<void> {
  const sealed = token === null ? null : await sealSecretBound(token, vaultKeys(env), tokenAad(tenantId, resourceId));
  await tenant.compatPut(NS_GITHUB_TOKEN, resourceId, { token: { resource_id: resourceId, session_id: sessionId, sealed, updated_at: new Date().toISOString() } }, sessionId);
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
  bindings.forEach((b, i) => {
    const t = (docs[i]?.token ?? null) as { sealed?: string | null } | null;
    if (!t) return out.set(b.placeholder, { ok: false, reason: "the session's github_repository resource was deleted" });
    if (!t.sealed) return out.set(b.placeholder, { ok: false, reason: "the github_repository resource has no authorization_token" });
    const sealed = t.sealed;
    out.set(b.placeholder, {
      ok: true,
      networking: { type: "limited", allowed_hosts: [...GITHUB_TOKEN_HOSTS] },
      injection: { header: true, body: false },
      open: () => openSecretBound(sealed, vaultKeys(env), tokenAad(tenantId, b.credentialId)),
    });
  });
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Exit codes of the clone script, besides git's own. */
const EXIT_NOT_EMPTY = 10;
const EXIT_CLONE = 11;
const EXIT_CHECKOUT = 12;

/**
 * The shell script that clones `m` into its mount path, as the sandbox user. Idempotent: a mount path that already
 * holds a clone is left as it is (the workspace keeps it across VMs). The credential helper it configures prints the
 * placeholder variable at the time git asks (`$CMA_GITHUB_TOKEN_…`, expanded by git's shell, never written down);
 * without a token the clone itself asks for no credentials, so a private repository fails as unauthenticated.
 */
export function cloneScript(m: GitHubMount): string {
  const helper = `!f() { test "$1" = get || return 0; echo username=x-access-token; echo "password=$${m.envName}"; }; f`;
  const branch = m.checkout?.type === "branch" ? ` --branch ${shq(m.checkout.name)}` : "";
  const clone = m.hasToken
    ? `git -c credential.helper= -c credential.https://github.com.helper="$helper" clone --quiet${branch} -- ${shq(`${m.url}.git`)} "$dest"`
    : `git -c credential.helper= clone --quiet${branch} -- ${shq(`${m.url}.git`)} "$dest"`;
  const lines = [
    "export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never",
    `dest=${shq(m.mountPath)}`,
    `helper=${shq(helper)}`,
    `if [ -d "$dest/.git" ]; then echo "already cloned at $dest"; exit 0; fi`,
    `if [ -e "$dest" ] && [ -n "$(ls -A "$dest" 2>/dev/null)" ]; then echo "$dest already exists and is not empty" >&2; exit ${EXIT_NOT_EMPTY}; fi`,
    `mkdir -p "$(dirname "$dest")" || exit ${EXIT_CLONE}`,
    `${clone} || { rm -rf "$dest"; exit ${EXIT_CLONE}; }`,
    `cd "$dest" || exit ${EXIT_CLONE}`,
    // Later fetches and pushes: only this helper, for github.com.
    `git config --local credential.helper '' && git config --local credential.https://github.com.helper "$helper" || exit ${EXIT_CLONE}`,
    // A plain `git commit` works: a default identity in the clone only, when none is configured anywhere.
    // (Local config beats --global: to change it later, set it in the clone, with -c, or GIT_AUTHOR_*/GIT_COMMITTER_*.)
    `[ -n "$(git config user.name | tr -d '[:space:]')" ] || git config --local user.name ${shq(DEFAULT_COMMIT_NAME)} || exit ${EXIT_CLONE}`,
    `[ -n "$(git config user.email | tr -d '[:space:]')" ] || git config --local user.email ${shq(DEFAULT_COMMIT_EMAIL)} || exit ${EXIT_CLONE}`,
  ];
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
function scrub(text: string): string {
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

/** The `session.error` error object of a failed clone. */
export function cloneErrorObject(m: GitHubMount, result: { exitCode: number | null; stderr: string; error?: string }): Json {
  const type = classifyCloneFailure(result.exitCode, result.stderr);
  const detail = scrub((result.error ?? result.stderr).trim()).split("\n").filter(Boolean).slice(-6).join("\n").slice(-1000);
  return {
    message: `Cloning ${m.url} into ${m.mountPath} failed${detail ? `: ${detail}` : ""}`,
    repository_url: m.url,
    retry_status: { type: "retrying" },
    type,
  };
}

/** The repository error of a mount the session's network cannot clone. */
export function unreachableErrorObject(m: GitHubMount): Json {
  return { message: m.unreachable!, repository_url: m.url, retry_status: { type: "retrying" }, type: "repository_clone_error" };
}

/** The agent's instructions about its repositories. */
export function githubNote(mounts: GitHubMount[]): string {
  const lines = mounts.map((m) => {
    const at = m.checkout?.type === "branch" ? ` (branch ${m.checkout.name})` : m.checkout?.type === "commit" ? ` (commit ${m.checkout.sha})` : "";
    return `- ${m.url} at ${m.mountPath}${at}`;
  });
  return [
    `GitHub repositories cloned into this session (git clones: commit, fetch and push with git; github.com credentials are configured in each clone${
      mounts.some((m) => m.ghEnv) ? "; gh and the GitHub API are authenticated through GH_TOKEN, so `gh pr create` works" : ""
    }):`,
    ...lines,
    "Each clone has a default commit identity in its local config when none was configured; to commit as someone else, run `git config user.name …` and `git config user.email …` inside the clone (not --global, which the local value overrides).",
  ].join("\n");
}
