### v2: `git commit` and `gh pr create` work in sessions with GitHub repositories

Claude Managed Agents sessions with `github_repository` resources need no setup for the usual coding-agent workflow:

- Each clone gets a default commit identity (`camelRun Agent <agent@users.noreply.run.camelai.com>`), in its own
  `.git/config` and only when none is set, so a plain `git commit` works. The agent or user can override it.
- `GH_TOKEN` and `GITHUB_TOKEN` hold the placeholder of the session's first repository with a token, so `gh pr create`,
  curl and GitHub SDKs authenticate to `api.github.com`. The gateway substitutes the token in `Authorization: token …`
  and `Bearer …` headers to `github.com` and `api.github.com` only, so the token still never enters the sandbox. A
  vault `environment_variable` credential named `GH_TOKEN` or `GITHUB_TOKEN` takes precedence.
- New quickstart: [a coding agent with a GitHub repository](../guides/coding-agent-github.md).

Rollout: the new binding marker (`github+gh:` in the VM egress key) applies to sessions created after the deploy.
Existing sessions keep their VMs and get no `GH_TOKEN`. A clone made before the deploy keeps its config, with no
default identity. No config changes.
