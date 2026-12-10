// `camelrun github connect owner/repo`: store a GitHub token as a sealed camelRun credential (PUT /v2/credentials/:key)
// so cloud agents can clone and push that repository, and a local coding agent never sees the token. The token is
// read without echo (or from `gh auth token` on explicit consent), sent once over HTTPS, and never printed or saved.

export interface RepoRef { owner: string; name: string; url: string; slug: string }

const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;

/** `owner/repo` or `https://github.com/owner/repo[.git]`. */
export function parseRepo(input: string): RepoRef {
  const text = input.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  const m = /^(?:https:\/\/github\.com\/)?([^/\s]+)\/([^/\s]+)$/.exec(text);
  if (!m || !NAME.test(m[1]!) || !NAME.test(m[2]!) || m[2] === "." || m[2] === "..") {
    // Not echoed: a mistaken argument can be a token or a URL with credentials in it.
    throw new Error("Expected owner/repo or https://github.com/owner/repo");
  }
  const [owner, name] = [m[1]!, m[2]!];
  return { owner, name, url: `https://github.com/${owner}/${name}`, slug: `${owner}/${name}` };
}

/**
 * The credential key for one repository: `github-<owner>-<repo>`, lowercased, other characters as `_`. It is the
 * first key Hosted MCP's delegate_task looks for (#1805, `githubCredentialCandidates`), so a connected repo needs no
 * further setup there.
 */
export function credentialKey(repo: RepoRef) {
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  return `github-${clean(repo.owner)}-${clean(repo.name)}`.slice(0, 128);
}

/** What `PUT /v2/credentials/:key` gets: the token, scoped to GitHub's two hosts. */
export function credentialBody(repo: RepoRef, token: string) {
  return {
    value: token,
    envName: "GITHUB_PAT",
    allowedHosts: ["github.com", "api.github.com"],
    description: `GitHub token for ${repo.slug} (camelrun github connect)`,
  };
}

/** Problems with a token's shape, before it is sent anywhere. The value itself never appears in a message. */
export function checkToken(token: string): string | undefined {
  if (!token) return "No token given";
  if (/\s/.test(token)) return "The token has whitespace in it; paste it again";
  if (token.length < 8 || token.length > 8192) return "That does not look like a GitHub token (8 to 8192 characters)";
  return undefined;
}

/** A warning for broad tokens: a classic PAT or a gh login token reaches every repository the account can. */
export function tokenWarning(token: string): string | undefined {
  if (/^(ghp|gho|ghu)_/.test(token)) {
    return "This token reaches every repository your GitHub account can. A fine-grained PAT for this one repository (Contents and Pull requests: read and write) is safer: https://github.com/settings/personal-access-tokens/new";
  }
  return undefined;
}

/** Remove any copy of the token from a message (defense in depth: the API never echoes a credential's value). */
export function scrub(text: string, token: string) {
  return token ? text.split(token).join("***") : text;
}
