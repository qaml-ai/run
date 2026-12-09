### Native agents attach GitHub repositories (`githubRepos`)

`PUT /v2/agents/:key` takes `githubRepos: [{ url, token?, mountPath?, checkout? }]` (at most 16). Each repository is
cloned into the agent's workspace before its runs (after `run_started`), with a github.com credential helper, so `git
fetch` and `git push` work. The token is sealed in the account's storage and never enters the VM: the sandbox holds a
placeholder that the egress gateway replaces only on HTTPS requests to `github.com` and `api.github.com`, as for Claude
Managed Agents `github_repository` session resources, which now share the same implementation. Saving again with the
same `url` and `mountPath` keeps the repository; a new `token` rotates it, `token: null` clears it, `githubRepos: null`
detaches everything. A failed clone is a `run_warning` (`github_clone_failed`, `github_unreachable`). Definitions,
channels' `agentConfig` and forks do not carry `githubRepos` (`400` on definitions and channels; a fork attaches its
own). For up to a day after the deploy an agent whose object still runs older code answers `503
github_repos_unavailable` and changes nothing. Each clone gets the default commit identity, and the first repository with a token is in `GH_TOKEN`/`GITHUB_TOKEN`. Quickstart: `docs/guides/coding-agent-github.md` ("Native /v2 agents").

#### Config changes

No new environment variable, secret or binding (tokens are sealed under the existing `VAULT_SECRET`).

| Item | Kind | Required | Default | How to set it |
|---|---|---|---|---|
| `githubRepos` | `/v2/agents` config | Optional | Unset | `PUT /v2/agents/:key` with `githubRepos` |
