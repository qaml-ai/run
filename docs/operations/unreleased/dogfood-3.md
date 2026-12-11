# Workflow lookups and repository changes

- Workflow validation warns when `camelrun.agent` runs without tools. See `read_docs({ path: "guides/workflows.md" })` for a web lookup example.
- Repo swarm shell checkpoints skip new files in wholly untracked cache directories only when a complete step has no deletions, ignore-file changes or ignore negations. Uncertain reads keep the files. Other files persist even when ignored by Git.
- Run replies label `filesChangedCount` with `filesChangedSource: "sandbox_writes"`. Use `task_artifacts` and its first-page `filesCount` for the Git diff.
- Config changes: none.
