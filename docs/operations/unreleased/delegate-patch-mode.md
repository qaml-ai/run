### No-push, patch-only mode for `delegate_task` (`mode: "patch"`, `POST /v2/coding-tasks`)

`delegate_task` (and the new `POST /v2/coding-tasks` REST route) now accepts `mode: "pr"` (default, existing behavior)
or `mode: "patch"`:

- **No GitHub token needed for public repositories**: `mode: "patch"` probes anonymous clone access and clones public
  repositories with no stored credential (`GH_TOKEN`, `GITHUB_TOKEN`, and `CMA_GITHUB_TOKEN_*` are omitted from the
  sandbox). Private repositories in `mode: "patch"` resolve a stored credential for read-only git clone/fetch only, and
  missing credentials return an improved `404 github_credential_not_found` explaining that an agent cannot store
  credentials, how a person stores one, and that `mode: "patch"` works on public repos without a token.
- **Sandbox read-only enforcement**: `githubRepos[].readOnly: true` sets `remote.origin.pushurl = disabled://push-disabled`
  in the clone, omits `GH_TOKEN`/`GITHUB_TOKEN`, and enforces at `CamelfsEgressGateway` that any attached credential may
  only serve `git-upload-pack` / `info/refs` / `HEAD` / `/objects/` for that exact repository on `github.com` (refusing
  `git-receive-pack` pushes and `api.github.com` requests).
- **Isolated per-repo agents**: PR tasks continue to reuse `coder-<owner>--<name>` (`camelrun/coder`), while patch tasks
  reuse `patch-<owner>--<name>` (`camelrun/coder-patch`), so PR credentials and push-disabled clones never overwrite each
  other.
- **Patch output shape**: patch tasks return `{ branch, head, base, summary, testsPassed }` with no `prUrl`, and changes
  are retrieved via `task_artifacts` (`kind: "patch"` or `"diff"`, paged).
- **New error codes**: `400 invalid_coding_mode` when `mode` is neither `"pr"` nor `"patch"`, and `503 github_probe_unavailable` (retryable) when GitHub's public-repo visibility probe fails transiently in `mode: "patch"` and no usable stored credential is available.
- **Rollout note**: Private-repo read-only enforcement at the egress gateway (`v2/worker/src/lib/github-repos.ts` `resolveGitHubTokens`) reads `read_only` from the sealed token document. During a rolling deploy, ensure both the Worker and `CamelfsEgressGateway` are on this release before relying on private-repo `mode: "patch"` with a stored write-capable token (public-repo patch mode attaches no token and needs no gateway enforcement).

#### Config changes

None.
