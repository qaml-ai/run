### Hand a repository task to the cloud from Claude Code, Codex or OpenCode (Hosted MCP `delegate_task`)

A local coding agent connected to Hosted MCP can now hand a coding task to camelRun and get a pull request back:
`delegate_task { repo: "acme/app", task, budgetUsd }` makes (or reuses) one agent per repository from the new
`camelrun/coder` preset, sets the task's spend limit (default $1, at most $25), starts the task and returns
`taskId: "run:<agentKey>:<runId>"`. The coder works on a new branch `camelrun/<task>`, follows the repository's
`AGENTS.md`/`CLAUDE.md`, runs its tests, pushes, opens the PR with `gh`, and answers
`{ prUrl, branch, summary, testsPassed }`. Its default model is `azure/gpt-6.2-sol`; `model` overrides it.
`task_artifacts { taskId }` returns a finished task's diff against the default branch (the changed files, and the diff
capped at 60 KB by default, 200 KB at most, with `truncated`). `notify: { webhook }` sends a signed completion event
(see `mcp-fan-out.md`).

A GitHub token is never an MCP input. `githubRepos` entries (on `PUT /v2/agents/:key`, and now on Hosted MCP's
`upsert_agent` and `start_agent`, with `sandbox` and `network`) take `credential`: the key of a credential stored with
`PUT /v2/credentials/:key`. The repository then references the credential, so a rotation reaches the next push and a
delete stops it. The egress gateway still puts the token only in the `Authorization` header of requests to
`github.com` and `api.github.com`. Using a credential this way needs `credential:read` or `credential:write`; a
connected app (OAuth) may do it only on a team admin's grant. `GET /v2/presets` lists the built-in presets.

See `docs/guides/coding-agent-github.md` ("From a local coding agent").

#### Config changes

No new environment variable, secret or binding.

| Item | Kind | Required | Default | How to set it |
|---|---|---|---|---|
| A GitHub token per repository | `/v2/credentials` | For private repositories | None | `PUT /v2/credentials/github-<owner>-<repo>` with `allowedHosts: ["github.com", "api.github.com"]`, by a person with an API key |
