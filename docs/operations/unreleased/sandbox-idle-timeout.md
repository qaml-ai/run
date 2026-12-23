### Workers: an agent sets how long its sandbox stays up after a command (`sandbox.idleTimeoutSeconds`)

`sandbox.idleTimeoutSeconds` on `PUT /v2/agents/:key` sets how long the agent's workspace VM stays up after its last
command, so a model turn of several minutes finds the VM running with its processes and `/tmp`, instead of booting a
new one. From 60 to 540 seconds at `standard-1` and `standard-2`, 473 at `standard-3`, 318 at `standard-4`, and 159 at the
custom maximum of 24 GiB and 40 GB. One idle
period costs camelRun at most a cent at the VM's size (memory and disk; Cloudflare bills vCPU on active use only), and
540 s is the VM's ref lease and orphan guard. Without it the account's default is unchanged: 60 s for new and unfunded
accounts, 300 s for funded accounts. Idle time is not billed; for a new or unfunded account it counts toward the daily
VM minutes. A value out of range is `400 invalid_idle_timeout`.

A fix with it: a command now extends the VM's lease by the VM's idle window. Until now the lease ran 600 s from the
VM's boot or reuse and a command extended it only to its own timeout plus 120 s, so a VM older than ten minutes was
stopped about 180 s after its last command even with the funded 300 s window (seen in the idle-window experiment on
2026-12-08: a 540 s window re-woke at a 360 s gap).

The Managed Agents facade takes it as `metadata["camelrun.idle_timeout_seconds"]` on an environment (every new session
in it) or on a session at creation.

#### Config changes

- None. The lineage DO reads the new `requestedIdleTimeoutS` field of a VM boot and of a command; a lineage from before
  this release ignores it and keeps the account's default.
