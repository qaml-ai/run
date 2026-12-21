### Agents report their latest run, and the console shows their status

`GET /v2/agents` now reports each agent's latest run (V2-L14): `latestRun` (`{ id, status, at, error? }`, or `null`),
`needsInput` and `failedRuns24h` per agent, and `failures24h` (`{ runs, agents }`) for the account. Each run's status
changes go from the agent to the account through a durable outbox, retried until they arrive, and a late report never
overwrites a newer one. There is no backfill: an agent shows its latest run from its first run after the deploy, and
nothing is woken to report. While a release rolls out, an old account object answers the list as before, without the
new fields.

In the console, **Sessions** (where each session is an agent) shows a **Status** column: **Running**,
**Waiting for an answer**, **Queued** or **Idle** (Idle in muted words). When a session's latest run failed,
**Failed** follows its last activity. Filter the list with **All**, **Running**, **Waiting for an answer** or
**Latest run failed**, or open **More** for **Handed off**, **Idle** and **Queued**.

Every report call records a `run_report_flush` point in Analytics Engine. After the deploy, compare report calls
with ending runs on the Camel Bots tenant, and on the pilot read the Durable Objects metrics (it has no Analytics
Engine binding); the queries and the point at which to pass reports on existing calls instead are in
`v2/docs/MONITORING.md` (Run reports).
