### Agents report their latest run, and the console shows what needs you

`GET /v2/agents` now reports each agent's latest run (V2-L14): `latestRun` (`{ id, status, at, error? }`, or `null`),
`needsInput` and `failedRuns24h` per agent, and `failures24h` (`{ runs, agents }`) for the account. Each run's status
changes go from the agent to the account through a durable outbox, retried until they arrive, and a late report never
overwrites a newer one. There is no backfill: an agent shows its latest run from its first run after the deploy, and
nothing is woken to report. While a release rolls out, an old account object answers the list as before, without the
new fields.

In the console, Agents shows each agent's latest run: Needs input, Running and Failed are badges and come first; a
finished run reads Idle in muted words; an agent that has not reported yet still reads Not running. A failed agent
says what went wrong and when ("Model error · 2h ago"). A quiet line above the list counts the agents that need you,
and a Needs you filter shows them. Overview's Agents figure becomes Failed · 24h: the agents with a failed run in the
last 24 hours, linking to Agents filtered to those.

Every report call records a `run_report_flush` point in Analytics Engine. After the deploy, compare report calls
with ending runs on the Camel Bots tenant, and on the pilot read the Durable Objects metrics (it has no Analytics
Engine binding); the queries and the point at which to pass reports on existing calls instead are in
`v2/docs/MONITORING.md` (Run reports).
