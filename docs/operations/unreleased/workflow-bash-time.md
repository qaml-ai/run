### A workflow's `wf.bash` gets its full `timeoutSeconds`

A workflow script had 120 seconds of wall time, its steps included, so a `wf.bash` call longer than that failed with
"Execution timed out after 120000 ms" whatever its `timeoutSeconds` said (measured on production: `sleep 600` with
`timeoutSeconds: 700` failed at 120.0 s). The 120 seconds now count only the script's own time (computing, `wf.sleep`
and waiting outside its steps); time inside `wf.bash`, `wf.agent`, `wf.tool` and `wf.commit` does not count, as each
step has its own limit (a bash call up to 1,170 s). A whole workflow, steps included, ends after 6 hours: a script
that keeps calling steps would otherwise keep its agent awake and its `idempotencyKey` taken for ever. See
`docs/guides/workflows.md` and `docs/reference/limits.md`.
