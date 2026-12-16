### Workflow input and schedules

Pass JSON as `input` to `run_workflow` or either workflow start route. The script can read up to 64 KiB
of input on every replay. Validation checks its size. Changing input requires a new idempotency key.

The console, `add_schedule` and the agent schedules API can now start a workflow directly on each tick.
Save inline code or snapshot a file from the agent’s repo. Each run uses its own budget and checks the
creator’s access. See `docs/guides/workflows.md` (V2-L82).
