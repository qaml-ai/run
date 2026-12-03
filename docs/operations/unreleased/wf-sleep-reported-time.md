### `wf.sleep` waits as long as it reports

`wf.sleep(ms)` in a workflow script waited at most 2 seconds but returned `{ sleptMs: ms }` with the full request (up
to 10,000). The 2-second cap had no recorded reason and is gone: a call now waits `ms`, at most 10,000 per call (the
script's 120-second sandbox budget bounds the total), and `sleptMs` is the time it really waited. A request over the
maximum also returns `requestedMs`. A replayed sleep returns its cached result without waiting. See
`docs/guides/workflows.md`.
