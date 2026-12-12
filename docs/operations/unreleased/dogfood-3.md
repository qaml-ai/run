# Workflow lookups and repository changes

- Workflow validation warns when `camelrun.agent` runs without tools. See `read_docs({ path: "guides/workflows.md" })` for a web lookup example.
- Run replies label `filesChangedCount` with `filesChangedSource: "sandbox_writes"`. Use `task_artifacts` and its first-page `filesCount` for the Git diff.
- Swarm checkpoints keep cache files. Diffs and stats can hide new files in wholly untracked cache directories when a run only adds files. Changes to tracked paths or ignore rules and skipped files keep the full diff.
- Config changes: none.
