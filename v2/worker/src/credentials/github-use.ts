/**
 * Who may use the account's stored credentials as GitHub repository tokens (`githubRepos[].credential`, Hosted MCP's
 * `delegate_task`, and GitHub repo swarms): checked before any credential is read, so a caller who may not learns
 * nothing about which exist.
 */
import { githubCredentialCandidates, missingGitHubCredentialMessage, type RepoRef } from "../lib/coding-task.ts";
import { CREDENTIAL_KEY_RE, GITHUB_TOKEN_HOSTS } from "../lib/egress-secrets.ts";
import { apiError } from "../lib/error-codes.ts";
import { GITHUB_TOKEN_AS_KEY, githubCredentialHint, looksLikeGitHubToken } from "../lib/github-repos.ts";
import { hostMatches } from "../lib/network-policy.ts";
import { fetchChecked } from "../lib/reliable.ts";
import { assertScope, CREDENTIAL_SCOPES } from "../lib/scopes.ts";
import { teamRpc } from "../teams.ts";
import type { getTenantStub } from "../tenant-rpc.ts";
import { ApiError, extractApiError, type AuthContext, type Env } from "../types.ts";
import { findCredentials, type NativeCredentialRecord } from "./native.ts";

type TenantStub = ReturnType<typeof getTenantStub>;

export type GitHubRepoVisibilityProbe = "public" | "auth_required" | "unknown";

const PROBE_STATUSES = new Set([200, 301, 302, 307, 308, 401, 403, 404]);

/** Probes whether `repo` allows anonymous git clone/fetch without auth (`public`, `auth_required`, or `unknown`). */
export async function probePublicGitHubRepo(repo: RepoRef): Promise<GitHubRepoVisibilityProbe> {
  let url = `${repo.url}.git/info/refs?service=git-upload-pack`;
  for (let hop = 0; hop < 2; hop++) {
    try {
      const res = await fetchChecked(url, {
        timeoutMs: 5_000, stream: true, label: "github repo visibility probe",
        okStatuses: (s) => PROBE_STATUSES.has(s),
        init: { method: "GET", redirect: "manual", headers: { "User-Agent": "git/2.43.0" } },
      });
      await res.body?.cancel().catch(() => {});
      if (res.status === 200) return "public";
      if (res.status >= 400) return "auth_required";
      const loc = res.headers.get("location");
      if (!loc) return "unknown";
      const next = new URL(loc, url);
      if (next.protocol !== "https:" || next.hostname.toLowerCase() !== "github.com") return "unknown";
      url = next.toString();
    } catch { return "unknown"; }
  }
  return "unknown";
}

/**
 * Whether the caller may use the account's stored credentials (as GitHub tokens), checked before any is read. API
 * keys need `credential:read` or `credential:write`, as attaching one does (a team member's session key holds
 * neither). A connected app's OAuth grant may only when it is a team admin's; a grant without an account is from
 * before teams, the founder's. Checked whenever the grant names an account, flag or not (a `TEAMS_ENABLED` rollback
 * leaves members' grants in place); a TenantDO on older code is `503 do_update_pending`, never a skipped check.
 */
export async function assertMayUseStoredCredentials(tenantStub: Pick<TenantStub, "oauthGrantMayUseCredentials">, auth: AuthContext): Promise<void> {
  if (auth.kind !== "oauth") {
    assertScope(auth, CREDENTIAL_SCOPES, "Using a stored credential as a GitHub token needs the credential:read or credential:write scope");
    return;
  }
  if (auth.accountId && !(await teamRpc(async () => tenantStub.oauthGrantMayUseCredentials(auth.accountId!)))) {
    throw new ApiError(403, "forbidden", "Only a team admin's connected app can use stored credentials as GitHub tokens; ask an admin, or use an API key with the credential:read scope");
  }
}

/** The first of `keys` with a stored credential record, or null. */
async function firstStoredCredentialRecord(
  env: Env,
  tenantId: string,
  tenantStub: TenantStub,
  keys: string[],
): Promise<NativeCredentialRecord | null> {
  const found = await findCredentials({ env, tenantId, tenant: tenantStub }, keys);
  return found.find((c): c is NativeCredentialRecord => c !== null) ?? null;
}

/** The first of `keys` with a stored credential, or null (Hosted MCP's `delegate_task`, `POST /v2/workflows`). */
export async function firstStoredCredential(env: Env, tenantId: string, tenantStub: TenantStub, keys: string[]): Promise<string | null> {
  return (await firstStoredCredentialRecord(env, tenantId, tenantStub, keys))?.key ?? null;
}

export interface ResolveGitHubCredentialParams {
  env: Env;
  tenantId: string;
  tenantStub: TenantStub;
  auth: AuthContext;
  repo: RepoRef;
  credential?: string;
  publicOrigin: string;
  mode?: "pr" | "patch" | "swarm";
  /** Existing agent credential fallback when visibility probe is `"unknown"` (`delegate_task` patch reuse). */
  getExistingCredential?: () => Promise<string | undefined>;
  probePublicRepo?: (repo: RepoRef) => Promise<GitHubRepoVisibilityProbe>;
}

export interface ResolvedGitHubCredential {
  id: string;
  key: string;
}

function validateGitHubCredentialHosts(rec: NativeCredentialRecord, repoUrl: string): void {
  if (!GITHUB_TOKEN_HOSTS.filter((h) => hostMatches(h, rec.allowed_hosts)).includes("github.com")) {
    throw new ApiError(400, "github_credential_hosts",
      `Credential '${rec.key}' is not for GitHub: its allowedHosts (${rec.allowed_hosts.join(", ")}) exclude github.com. Update via PUT /v2/credentials/${rec.key} or pass another credential for ${repoUrl}.`);
  }
}

/** Resolves a GitHub credential (`null` for public repos in read-only `patch`/`swarm` mode; throws on missing/scope/hosts). */
export async function resolveGitHubCredential(params: ResolveGitHubCredentialParams): Promise<ResolvedGitHubCredential | null> {
  const { env, tenantId, tenantStub, auth, repo, publicOrigin } = params;
  const mode = params.mode ?? "patch";
  const requireToken = mode === "pr";
  const readOnly = !requireToken;

  let credentialArg: string | undefined;
  if (params.credential !== undefined) {
    if (typeof params.credential !== "string") throw new ApiError(400, "invalid_request", "credential: stored credential key");
    if (looksLikeGitHubToken(params.credential)) throw new ApiError(400, "invalid_request", GITHUB_TOKEN_AS_KEY);
    if (!CREDENTIAL_KEY_RE.test(params.credential)) throw new ApiError(400, "invalid_request", "credential: 1-128 chars [A-Za-z0-9_-]");
    credentialArg = params.credential;
  }

  const lookup = async (candidates: string[]): Promise<ResolvedGitHubCredential | null> => {
    const rec = await firstStoredCredentialRecord(env, tenantId, tenantStub, candidates);
    if (!rec) return null;
    validateGitHubCredentialHosts(rec, repo.url);
    return { id: rec.id, key: rec.key };
  };
  const requireCred = async (candidates: string[]): Promise<ResolvedGitHubCredential> => {
    const found = await lookup(candidates);
    if (found) return found;
    throw new ApiError(404, "github_credential_not_found", missingGitHubCredentialMessage({ repoUrl: repo.url, candidates, publicOrigin, mode }));
  };

  if (requireToken || credentialArg !== undefined) {
    await assertMayUseStoredCredentials(tenantStub, auth);
    return requireCred(credentialArg ? [credentialArg] : githubCredentialCandidates(repo));
  }

  const visibility = await (params.probePublicRepo ?? probePublicGitHubRepo)(repo);
  if (visibility === "public") return null;
  if (visibility === "auth_required") {
    await assertMayUseStoredCredentials(tenantStub, auth);
    return requireCred(githubCredentialCandidates(repo));
  }

  // `unknown`: probe timed out or failed transiently.
  const existingCred = await params.getExistingCredential?.();
  let found: ResolvedGitHubCredential | null = null;
  try {
    await assertMayUseStoredCredentials(tenantStub, auth);
    found = existingCred ? { id: "", key: existingCred } : await lookup(githubCredentialCandidates(repo));
  } catch (err) {
    if (existingCred || extractApiError(err)?.status !== 403) throw err;
  }
  if (!found) {
    const candidates = githubCredentialCandidates(repo);
    const hint = githubCredentialHint(candidates[0]!, repo.url, { readOnly }).replaceAll("{{BASE_URL}}", publicOrigin);
    throw apiError("github_probe_unavailable",
      `Cannot verify whether ${repo.url} is public (the GitHub check timed out or failed transiently) and no stored credential was found. Retry shortly or pass a stored credential key. ${hint}`);
  }
  return found;
}
