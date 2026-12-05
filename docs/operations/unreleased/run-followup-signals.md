### Workers: run follow-up signals for allowlisted tenants (experiment)

For tenants listed in the new `RUN_FOLLOWUP_TENANT_IDS` only, an agent classifies each finished run by what the customer
did next: a re-ask or correction, a steer, a cancel, a config edit or delete within 30 minutes, another run, or nothing
for seven days. Each run writes one `run_followup` Analytics Engine point with a class (accepted, regretted, abandoned)
and counts; no prompt or answer leaves the agent. An admin backfill (`POST /v2/admin/ops/run-followup/backfill`)
classifies existing history, and account-mode customer health gains `silent_failure_rate` while the allowlist is set.
See `v2/docs/MONITORING.md`. With the variable unset nothing changes.

#### Config changes

New var `RUN_FOLLOWUP_TENANT_IDS` (api Worker, comma-separated tenant ids, default empty: off). Durable Object
storage: an allowlisted agent's `runtime_kv` gains `run_followup_cursor` and `run_followup_config_edits`.
