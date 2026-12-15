# Join analytics tables with SELECT *

In **Usage → Analytics SQL**, Hosted MCP `query_sql` and `POST /v2/analytics/sql`, joined
wildcards return source names or aliases in every key, such as `runs.run_id` and `calls.run_id`.
Query errors suggest how to qualify ambiguous columns and list available tables or columns.
See `v2/docs/ANALYTICS_SQL.md` for an example.
