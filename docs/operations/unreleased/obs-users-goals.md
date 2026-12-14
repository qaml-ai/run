# Track outcomes by end user

Link actor aliases to one user and compare run costs, failures and conversion across users.
Define goals from run status, successful tools, rubric outcomes or customer events. Record events
with a deduplication ID for retries. Purge a user's tenant observability data through REST or hosted MCP.
Agent histories, billing records and exported analytics remain.

Filter admission events by actor in REST and hosted MCP. Refusals and queue events include the actor
and current user ID when available.

Iceberg schema v7 adds user, goal and event fields. **Before deploying the v7 Worker, recreate
`camelrun_runs_stream` with `v2/config/analytics-pipeline-schema.json`.** Analytics Engine blob positions
and lengths are unchanged. See `v2/docs/ANALYTICS_LONG_TERM.md`.
