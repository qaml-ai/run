# Track outcomes by end user

Link actor aliases to one user and compare run costs, failures and conversion across users.
Define goals from run status, successful tools, rubric outcomes or customer events. Record events
with a deduplication ID for retries. Purge a user's tenant observability data through REST or hosted MCP.
Agent histories, billing records and exported analytics remain.

Filter admission events by actor in REST and hosted MCP. Refusals and queue events include the actor
and current user ID when available.

Iceberg schema v7 adds user, goal and event fields. The v7 stream `camelrun_runs_stream_v7`
(`af3fbaba4cea4d459797008016d53890`) is provisioned and bound as `ANALYTICS_PIPELINE` in all three
production Worker configs. Analytics Engine blob positions and lengths are unchanged.
See `v2/docs/ANALYTICS_LONG_TERM.md`.
