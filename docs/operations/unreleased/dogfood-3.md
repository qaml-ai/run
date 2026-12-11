# Workflow lookups and repository changes

- Workflow validation warns when `camelrun.agent` runs without tools. See `read_docs({ path: "guides/workflows.md" })` for a web lookup example.
- Repo swarm shell checkpoints leave untracked package caches and ignored files in the live sandbox. A cache-only item reports the same fork and head commit.
- Run replies label `filesChangedCount` with `filesChangedSource: "sandbox_writes"`. Use `task_artifacts` and its first-page `filesCount` for the Git diff.
- Config changes: none.
