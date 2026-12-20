# Analytics SQL

Open **Home**, then **Query with SQL** in its header, to read your tenant's R2 Iceberg data in the console.
Hosted MCP `query_sql` and `POST /v2/analytics/sql` accept the same JSON object.
A tenant API key needs `agent:read`. OAuth sessions can read spend within their tenant.
Prefer `query_runs` for live run metadata and `query_issues` for the grouped inbox.

## Count handoffs by UTC day

```sql
SELECT DATE_TRUNC('day', ts) AS day, COUNT(*) AS handoffs
FROM runs WHERE handoff GROUP BY 1 ORDER BY 1
```

`runs.handoff` is true when the session accepted a terminal handoff receipt,
false when the indexed run had none. `runs.title` is the scrubbed title or NULL
if missing. Both come from the first terminal index snapshot. Older rows and
runs awaiting that snapshot have NULL for both. Counts exclude unknowns.
A confirmed handoff wins if duplicate snapshots disagree. Unknown markers
alone yield NULL. The console's daily `handedOff=false` filter selects only
known non-handoffs. It excludes NULL, so daily counts can fall below index
totals for older runs or while snapshots arrive.
The date comes from the terminal event, whose original `status` is unchanged.

## Count failures

This request counts failed tool calls by tool, including retries and failures the run recovered from.
A tool can fail more than once in a run. The second count gives the number of distinct runs affected.

```json
{
  "sql": "SELECT tool_name, COUNT(*) AS failures, COUNT(DISTINCT run_id) AS affected_runs FROM calls WHERE call_kind = 'tool' AND ok = FALSE AND ts >= '2026-01-01T00:00:00Z' AND ts < '2026-02-01T00:00:00Z' GROUP BY 1 ORDER BY failures DESC",
  "limit": 25
}
```

For an issue ranking with an affected-user count, group errors by normalized cause and tool.
Linked actors share a user ID. Skip unknown identities when counting users.

```sql
SELECT issue_key, layer, category, tool_name, COUNT(*) AS error_count,
       COUNT(DISTINCT NULLIF(user_id, '')) AS affected_users
FROM errors
GROUP BY 1, 2, 3, 4
ORDER BY error_count DESC
```

## Join runs and calls

This returns one row per matching call. A run with no calls has one row with null call fields.

```sql
SELECT *
FROM runs
LEFT JOIN calls ON runs.agent_id = calls.agent_id AND runs.run_id = calls.run_id
ORDER BY runs.ts DESC
LIMIT 10
```

With a join, `*` prefixes every permitted column with its source, even if the name is unique.
The names in `columns` are literal keys in each row, such as `row["runs.status"]`,
`row["runs.run_id"]` and `row["calls.run_id"]`. With `runs AS r` and `calls AS c`, the prefixes
are `r.` and `c.`. This also applies to `r.*` and `c.*` in a join. A single source keeps its
original column names.

Use `JOIN … ON` or `LEFT JOIN … ON` to combine sources. If `run_id` is ambiguous, write
`runs.run_id` or `calls.run_id` (use the alias if you gave the table one). To select both
explicitly, give them distinct names with `AS`, such as `runs.run_id AS terminal_id` and
`calls.run_id AS call_run_id`. Use this approach inside a subquery when you need to refer
to those columns by name in the outer query.

## Choose a SQL schema

Omit `schemaVersion` or set it to `"v2"` for the columns below. Send `"v3"` in the
same JSON body on HTTP or MCP to use the following names, including in `SELECT *`.
The stored `schema_version` column still identifies the record format.

| v2 column | v3 column | Tables | Meaning |
| --- | --- | --- | --- |
| `agent_id` | `session_id` | All six | Session ID (`agt_…`). In `errors`, `events` and `admission_events`, values without the session prefix become NULL. These include vendor names, funding surfaces and customer-supplied keys. |
| `definition_slug` | `agent` | `runs`, `calls`, `errors` | Recorded Agent slug when available. For errors with `raw_code = 'analytics_pipeline_failed'`, `agent` is NULL because the source event may store a label in place of a slug. No opaque Agent ID is stored. |
| `agent_ms` | `session_ms` | `runs` | Same elapsed milliseconds as in v2. |

All other columns and table names stay the same. Join on both session and run IDs.
Select both under their v3 names for a `consoleUrl` that opens that run in its session.

```json
{
  "schemaVersion": "v3",
  "sql": "SELECT r.session_id, r.run_id, r.agent, r.session_ms, c.call_id FROM runs r JOIN calls c ON r.session_id = c.session_id AND r.run_id = c.run_id LIMIT 25"
}
```

## Tables and columns (v2)

Use the short table names below. The server supplies the schema and selects only rows with the
authenticated tenant ID. Each reference has its own filter, including references in subqueries.

| Table | What one row means | Columns |
| --- | --- | --- |
| `runs` | A terminal run event (`run_completed`, `run_failed`, `run_cancelled`) | `schema_version`, `ts`, `event`, `tenant_id`, `agent_id`, `run_id`, `status`, `model`, `error_code`, `error_summary`, `definition_slug`, `billing_mode`, `boot_source`, `sandbox_size`, `isolate_first`, `object_first`, `config_hash`, `duration_ms`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `cost_usd`, `vm_ms`, `tool_call_count`, `files_changed_count`, `image_count`, `agent_ms`, `extra`, `actor`, `user_id`, `goal_hits`, `title`, `handoff` |
| `calls` | A model attempt or tool call, with retries linked by `retry_of` | `schema_version`, `record_id`, `ts`, `tenant_id`, `agent_id`, `run_id`, `call_id`, `parent_call_id`, `retry_of`, `attempt`, `call_kind`, `provider`, `model`, `tool_name`, `started_at`, `ended_at`, `duration_ms`, `ok`, `error_layer`, `error_category`, `error_retryable`, `error_raw_code`, `error_summary`, `stop_reason`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `cost_usd`, `cost_estimate_usd`, `cost_status`, `billing_mode`, `actor`, `user_id`, `config_hash`, `definition_slug` |
| `errors` | A recorded failure in the API, admission, model, tool, harness or delivery layer | `schema_version`, `record_id`, `ts`, `tenant_id`, `agent_id`, `run_id`, `call_id`, `issue_key`, `layer`, `category`, `retryable`, `raw_code`, `provider_error`, `error_summary`, `tool_name`, `provider`, `model`, `recovered`, `run_status`, `actor`, `user_id`, `config_hash`, `definition_slug` |
| `admission_events` | An admission decision or queue event | `schema_version`, `ts`, `event`, `tenant_id`, `agent_id`, `run_id`, `status`, `actor`, `user_id`, `model`, `error_code`, `error_summary`, `duration_ms`, `extra` |
| `outcomes` | One goal hit for a run | `schema_version`, `ts`, `event`, `tenant_id`, `agent_id`, `run_id`, `status`, `actor`, `user_id`, `goal_slug`, `goal_source`, `event_id` |
| `events` | One recorded customer event | `schema_version`, `ts`, `event`, `tenant_id`, `agent_id`, `run_id`, `status`, `actor`, `user_id`, `event_name`, `event_id`, `event_properties` |

These three tables filter the runs stream to `admission_event`, `goal_hit` and `customer_event` respectively.
Coverage uses each table's own events. For admissions, `status` holds the kind, `model` the origin,
`duration_ms` the wait and `extra` the limit and observed value. Use `query_admission_events`
for recent decisions with current aliases.

`actor` is the raw identity. `user_id` is the tenant's linked `userId` at write time, or the actor itself
when unlinked. Iceberg history survives alias changes, user purges and agent deletion. Use `query_runs`
for current aliases. In `runs`, `user_id`, `goal_hits`, `title` and `handoff` come from the first terminal `run_indexed`
snapshot. They can be null on older runs or while indexing catches up. Later hits appear in `outcomes`.
JSON strings in `runs.goal_hits` and `events.event_properties` may be clipped. See [long-term analytics](ANALYTICS_LONG_TERM.md).

## Limits and SQL subset

- Send a single `SELECT` of up to 8,192 characters. The default is 100 result rows. Use `limit` or
  SQL `LIMIT` for 1–1,000 rows. An explicit request `limit` caps SQL `LIMIT`. SQL `OFFSET` allows 0–10,000.
  Use a stable `ORDER BY` and advance by the number of returned rows. HTTP replies fit 256 KiB and
  MCP replies fit 40,000 bytes. If a page is empty and `cut` is true, select fewer columns.
- The parser accepts `DISTINCT`, non-recursive `WITH`, inner and left joins with `ON`, `WHERE`,
  `GROUP BY`, `HAVING`, `ORDER BY`, and scalar, `IN` and `EXISTS` subqueries. Use one-based result
  positions in `GROUP BY` and `ORDER BY`. Name expressions with `AS` and qualify ambiguous columns.
- Aggregates include `COUNT`, `SUM`, `AVG`, `MIN`, `MAX` and `APPROX_DISTINCT`. Scalar expressions
  include `CASE WHEN`, `CAST`, `COALESCE`, `NULLIF`, `LOWER`, `UPPER`, `SUBSTR`, `SUBSTRING`,
  `LENGTH`, `TRIM`, `ABS`, `ROUND` and `DATE_TRUNC`.
- The parser rejects writes, multiple statements, comments, schema-qualified names, system tables,
  table functions, window functions, set operations and unlisted functions. Basin SQL may reject
  additional syntax. A rejected query returns `400 sql_query_rejected`. Check the message for a fix,
  such as a list of available columns or the aliases to use. A missing, unauthorized or
  unavailable backend returns `503 analytics_backend_unavailable`. Queries never switch stores.

## Coverage and spend

`countName: "rows"` and `count` describe the returned page. Use SQL aggregates for total counts.
`scope` echoes the query, tables, tenant and effective limit. Use `ts >= since AND ts < until` for
half-open windows. Select `agent_id` and `run_id` together for a run's `consoleUrl`. An issue or user
without an agent ID links to the agents list.

Check `cut`, `truncated` and `coverage.truncated` before reporting a complete result. Coverage describes
the tenant's source tables, independent of the SQL filters. `dataStartAt` reports the first timestamp
and `freshnessLagMs` the age of the newest timestamp. For multiple tables, coverage takes the latest
start and the oldest last observation. A null value means unknown, including when a table is empty.
Iceberg is unsampled (`sampled: false`), but writes can be delayed or dropped. Check delivery counters
and `coverage.note`.

`calls.cost_status` can be `billed`, `estimated`, `pending`, `unpriced` or `free`. Check `coverage.costs`
alongside totals. For queries over `calls`, `pendingCount`, `unpricedCount` and `estimatedCount` count
call records across this tenant. Final OpenRouter charges come from OpenRouter's billed data. Pending or unpriced
calls can still have a zero recorded charge. `cost_estimate_usd` is an estimate, including for BYOK.

OAuth sessions can read individual costs and group spend within their tenant. This query sums
January's run costs by definition. Group by `model` or `user_id` for other breakdowns.

```sql
SELECT definition_slug, SUM(cost_usd) AS spend
FROM runs
WHERE ts >= '2026-01-01T00:00:00Z' AND ts < '2026-02-01T00:00:00Z'
GROUP BY 1 ORDER BY spend DESC
```

For spend by tool, group the tool calls. Run costs already include tool charges.

```sql
SELECT tool_name, SUM(cost_usd) AS spend
FROM calls WHERE call_kind = 'tool'
GROUP BY 1 ORDER BY spend DESC
```

OAuth wildcards include cost columns but omit `extra` and `error_summary`.
Requesting either of those fields explicitly returns `403 forbidden`.
