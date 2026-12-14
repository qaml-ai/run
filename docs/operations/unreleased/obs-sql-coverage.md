# Read-only analytics SQL and coverage

Use Hosted MCP `query_sql` or `POST /v2/analytics/sql` for custom counts over your tenant's terminal
runs, calls and errors in R2 Iceberg. See `v2/docs/ANALYTICS_SQL.md` for examples and limits.
Queries referencing `admission_events`, `outcomes` or `events` report `not_available_yet`.

Run, issue, admission and SQL results report source coverage and truncation. Check cost coverage
for pending charges. OAuth analytics reads expose account spend totals only.

Config changes: none. SQL uses the existing warehouse and R2 SQL read token described in
`docs/operations/unreleased/obs-errors-calls.md`. A missing or unauthorized backend, including
Basin SQL error 80013, returns `503 analytics_backend_unavailable`.
