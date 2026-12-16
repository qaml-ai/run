After `spawn_agent`, keep working in parallel. `wait_agent` now returns progress with `timedOut: true` after 30 seconds.
Repeat the wait until the child finishes. Early reads of a running child's branch carry a preview warning.
On completion, re-read the files at `headCommit` before merging or use `collect`.
