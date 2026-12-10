### Get a diff or patch back from any run (`GET /v2/agents/:key/runs/:runId/artifacts`, Hosted MCP `task_artifacts`)

A local agent that hands repository work to a cloud agent (`upsert_agent` with `githubRepos`, then `send_message`) can
now get the changes back without a push: `task_artifacts { taskId: "run:<agentKey>:<runId>" }` and the new REST route
`GET /v2/agents/:key/runs/:runId/artifacts` take any settled run of an agent with a git working copy (its `githubRepos`
repository, or the one clone under `/workspace`), not only `delegate_task` runs. `kind: "diff"` (default) is the commits
since the base plus uncommitted and untracked files; the new `kind: "patch"` is a `git format-patch` mbox of the commits
for `git am`. Replies are pages of 48 KB by default (`maxBytes`/`limit` 4 bytes to 200 KB; `offset` and `nextOffset`) that
join to exactly the whole artifact, and the file list (at most 200) leaves out `node_modules`, package-manager stores
and caches, counted in `noiseFilesExcluded`. In the dogfood trial all three local agents worked around the missing
return path (a diff pasted into the reply, a patch file read back in 4 to 14 `read_file` calls).

New error codes: `no_git_workspace` (409: the agent has no git working copy; the message says to attach the repository
with `githubRepos`) and `patch_no_commits` (409: only uncommitted changes; use `kind: "diff"`). `diff_no_repository` is
gone (any working copy under `/workspace` can be read now). The `task_artifacts` default page drops from 60 KB to 48 KB.

#### Config changes

None.
