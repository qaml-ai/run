# Long-term analytics (Basin Pipelines into R2 Iceberg)

Analytics Engine keeps the `camelrun_runs_prod` points for 3 months. With `ANALYTICS_PIPELINE_ENABLED=true` and the
stream bound as `ANALYTICS_PIPELINE`, `recordCamelRunAnalytics` (`worker/src/analytics.ts`) also sends every point to
a Basin Pipelines stream, and a pipeline writes it into the Iceberg table `camelrun.runs` in the R2 bucket
`camelrun-v2-analytics` (Basin Catalog). The table keeps what we keep; nothing expires it. Setup:
`docs/operations/deploy-your-own-cloudflare.md#long-term-analytics`.

Production enables the copy on all three analytics writers, `camelrun-v2-prod`, `camelrun-v2-prod-tenant` and
`camelrun-v2-prod-camelfs`. They send schema v5 records to `camelrun_runs_stream` (`6e46786d412f494a99a4ed8915a6921a`).
`camelrun_runs_pipeline` forwards them to `camelrun_runs_sink`, which writes `camelrun.runs` with zstd compression
and a 300 s roll interval in the Basin Catalog warehouse `85bbd288051330fb51ee1c86031a299b_camelrun-v2-analytics`.

## What is sent

The same point Analytics Engine gets, with names instead of positions, one record per point:

| Column | Analytics Engine | Type |
| --- | --- | --- |
| `schema_version` | (none) | int32, 5 (3 added `boot_source` and `sandbox_size`, 2026-12-04; 4 added `isolate_first` and `object_first`, 2026-12-06; 5 added `config_hash`, 2026-12-14) |
| `ts` | `timestamp` | timestamp (the Worker's clock at the write) |
| `event`, `tenant_id`, `agent_id`, `run_id`, `status`, `model`, `error_code`, `error_summary`, `definition_slug`, `billing_mode` | `blob1`..`blob10` | string |
| `stripe_event_id`, `stripe_event_type`, `stripe_payment_intent_id`, `stripe_object_id` | `blob11`..`blob14` | string (Stripe webhooks) |
| `boot_source`, `sandbox_size` | `blob15`..`blob16` | string (run events: the first command's boot source and the sandbox size; `v2/docs/MONITORING.md#speed`) |
| `isolate_first`, `object_first` | `blob17`..`blob18` | string, `true`, `false` or empty (camelFS Durable Object points: `vm_boot`, `camelfs_do_activation`; `v2/docs/COLD_BOOT.md#cold-objects`) |
| `config_hash` | `blob19` | optional string: agent configuration digest at creation or run submission. Empty on earlier writers and points; `blob1`..`blob18` stay in place for backward compatibility. |
| `duration_ms`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `cost_usd`, `vm_ms`, `tool_call_count`, `files_changed_count`, `image_count`, `agent_ms` | `double1`..`double11` | float64 |
| `extra` | `double12`..`double20` | list of float64 (run_report_flush: `[itemCount]`; vm_boot: the phase ms; run events: `[vmBootMs, environmentWaitMs, firstToolMs, firstTokenMs]`) |

The stream's schema is `v2/config/analytics-pipeline-schema.json`; `tests/analytics.test.ts` checks it has the
record's fields. A new column is added to both, with a `schema_version` bump; a structured stream drops records that
do not match its schema, so the stream is recreated with the new schema before the Worker sends the new field.

Analytics Engine samples at high volume (`_sample_interval`); the Iceberg copy is not sampled, so a count there is
`count(*)`, not `sum(_sample_interval)`.

## Failures

The send is not awaited and never delays or fails the caller. A failed send is counted per isolate
(`analyticsPipelineStats()`), logged as `analytics_pipeline_failed` (the first, then every 100th) and written to
Analytics Engine as the event `analytics_pipeline_failed`, with the lost event's name in `blob7` (error_code) and the
redacted error in `blob8`. How many were lost in a day:

```sql
SELECT blob7 AS lost_event, sum(_sample_interval) AS lost
FROM camelrun_runs_prod
WHERE blob1 = 'analytics_pipeline_failed' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY lost_event
```

## Querying

Basin SQL, with an R2 API token that has Admin Read & Write (it includes Basin SQL Read). The warehouse name is
printed by `wrangler basin catalog enable`, and shown under R2 > `camelrun-v2-analytics` > Settings > Basin Catalog.

```sh
export WRANGLER_BASIN_SQL_AUTH_TOKEN=...   # never commit it
npx wrangler basin sql query "<warehouse>" "
  SELECT model, count(*) AS runs, sum(cost_usd) AS cost_usd
  FROM camelrun.runs
  WHERE event = 'run_completed' AND ts >= '2026-01-01T00:00:00Z'
  GROUP BY model"
```

Basin SQL runs a subset of SQL (filters, aggregates, `GROUP BY`, `ORDER BY`, `LIMIT`; see
https://developers.cloudflare.com/basin-pipelines/sql-reference/select-statements/). For joins or window functions,
use an Iceberg engine.

Any Iceberg REST engine reads the same table (Spark, Snowflake, PyIceberg, DuckDB's Iceberg extension) with the
catalog URI and warehouse name from `wrangler basin catalog enable` and the same token; see
https://developers.cloudflare.com/basin-catalog/.

For files to stay few and large, turn on compaction and snapshot expiration once:

```sh
npx wrangler basin catalog compaction enable camelrun-v2-analytics --target-size 128 --token "$R2_CATALOG_TOKEN"
npx wrangler basin catalog snapshot-expiration enable camelrun-v2-analytics --token "$R2_CATALOG_TOKEN" --older-than-days 7 --retain-last 10
```

## Self-host

Optional. Without the binding, or with `ANALYTICS_PIPELINE_ENABLED` unset, only Analytics Engine is written (and
without `ANALYTICS`, nothing). Under `wrangler dev`, Miniflare simulates the `pipelines` binding locally.

## Cost and limits

One Pipelines send per point (a run writes a few). A stream takes 5 MB per request and 1 GB/s; an account has 20
streams, sinks and pipelines. The sink rolls a file every 300 s by default.

## Per-call and normalized error streams (`calls` and `errors`)

Two companion Basin Pipelines streams capture exact per-call execution and normalized errors without altering
`camelrun.runs`:

- **`ANALYTICS_CALLS_PIPELINE` (`config/analytics-calls-schema.json`, Iceberg table `camelrun.calls`):** one row per model
  attempt (with inner/outer `retry_of`, `attempt` counter, tokens, `cost_usd`, `cost_estimate_usd`, `cost_status`:
  `billed | estimated | pending | unpriced | free`) and one row per tool call (`call_id`, `parent_call_id` for nested
  codemode calls, normalized error cause), carrying both `actor` and resolved `user_id` (`obs_user_aliases`).
- **`ANALYTICS_ERRORS_PIPELINE` (`config/analytics-errors-schema.json`, Iceberg table `camelrun.errors`):** normalized
  failures across all six layers (`api`, `admission`, `model`, `tool`, `harness`, `delivery`) keyed by `issue_key`
  (`layer:category` or `layer:category:tool_name`), distinguishing recovered call errors (`recovered: true`) on
  completed runs from failed runs (`recovered: false`).

Failed pipeline sends (including `ANALYTICS_PIPELINE` run points) fall back to `TenantDO` SQLite outbox
(`obs_pipeline_outbox`, `obs_delivery_stats`, alarm retries with exponential backoff and `(stream, record_id)`
dedupe), while `GET /v2/issues` and MCP `query_issues` query `camelrun.errors` through Basin SQL.
