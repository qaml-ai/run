/**
 * Claude Managed Agents `github_repository` session resources: a thin mapping onto the core (lib/github-repos.ts), which
 * clones, seals the token and wires the egress gateway for native `/v2` agents (`githubRepos`) the same way.
 *
 * A session's `resources` may name GitHub repositories (`{type: "github_repository", url, authorization_token?,
 * mount_path?, checkout?}`); each is cloned into the session's workspace at its `mount_path` (default
 * `/workspace/<repo>`). What is Managed Agents' own: the field names, the resource object, and the failed clone as a
 * `session.error` event with its repository error types (`repository_clone_error`, `..._authentication_error`,
 * `..._forbidden_error`, `..._not_found_error`, `..._checkout_error`), `repository_url` and `retry_status: retrying`:
 * as at Anthropic the session keeps running without the repository. The clone starts when the session is created and
 * every turn waits for it (compat/anthropic/routes.ts `prepareRepositories`). Rotation (`POST
 * /v1/sessions/{id}/resources/{resource_id}` with `authorization_token`) re-seals the token.
 * The session's first repository with a token (in `resources` order) is its `ghEnv` one: its placeholder is also in
 * `GH_TOKEN` and `GITHUB_TOKEN`, so `gh pr create` works (routes.ts).
 */
import {
  assertDistinctMounts as coreAssertDistinctMounts,
  classifyCloneFailure,
  parseGitHubRepo,
  parseGitHubToken,
  scrub,
  type GitHubMount,
  type GitHubRepoFields,
  type GitHubRepoInput,
} from "../../lib/github-repos.ts";
import { invalid } from "./errors.ts";

export {
  DEFAULT_COMMIT_EMAIL,
  DEFAULT_COMMIT_NAME,
  MAX_GITHUB_REPOSITORIES,
  NS_GITHUB_TOKEN,
  classifyCloneFailure,
  cloneScript,
  cloneStep,
  cloneStepId,
  githubBinding,
  githubEnvName,
  githubNote,
  githubRepoPath,
  githubUnreachable,
  resolveGitHubTokens,
  storeGitHubToken,
  type Checkout,
  type GitHubMount,
  type RepositoryErrorType,
} from "../../lib/github-repos.ts";

type Json = Record<string, unknown>;
export type GitHubResourceInput = GitHubRepoInput;

const CMA_FIELDS: GitHubRepoFields = { url: "url", token: "authorization_token", mountPath: "mount_path", checkout: "checkout" };

/** Validates a `github_repository` resource as Managed Agents documents it (errors are `invalid_request_error`). */
export function parseGitHubResource(r: Json): GitHubResourceInput {
  return parseGitHubRepo({ url: r.url, token: r.authorization_token, mountPath: r.mount_path, checkout: r.checkout }, CMA_FIELDS, invalid);
}

/** `authorization_token`: 1-4096 visible ASCII characters (it is sent in an HTTP header). */
export function parseToken(raw: unknown): string {
  return parseGitHubToken(raw, CMA_FIELDS.token, invalid);
}

/** Two repositories may not be cloned into the same directory, or one inside another. */
export function assertDistinctMounts(paths: string[]): void {
  coreAssertDistinctMounts(paths, CMA_FIELDS.mountPath, invalid);
}

/** The resource as Managed Agents shows it (never the token). */
export function githubResourceObject(id: string, input: GitHubResourceInput, now: string): Json {
  return { id, checkout: input.checkout, created_at: now, mount_path: input.mountPath, type: "github_repository", updated_at: now, url: input.url };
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
