# Normalized errors, per-call Iceberg records, issues API, and durable analytics outbox

Added normalized error classification across all six layers (`api`, `admission`, `model`, `tool`, `harness`, `delivery`), per-call Iceberg records (`camelrun.calls`) with nested parent links and retry chains (`retry_of`, `attempt`), normalized error/issue records (`camelrun.errors`), `failedTools` and normalized `error` on `GET /v2/runs`, durable `TenantDO` pipeline delivery retry (`obs_pipeline_outbox`, `obs_delivery_stats`), and `GET /v2/issues` / MCP `query_issues` backed by Basin SQL.

During a deferred deployment, an older TenantDO can lack a stream that AgentDO already has. AgentDO now retries that stream every ten minutes and retains skipped records for up to seven days. Skips no longer count toward the twelve failed sends that drop a record.

Cancelling a run or superseding a pending question now sends its calls and errors without waiting for another run to finish. An interrupted model response with recorded usage appears as a cancelled call.

- Config changes: The production API and tenant configs bind `ANALYTICS_CALLS_PIPELINE` and `ANALYTICS_ERRORS_PIPELINE`. Each stream is optional for self-hosting. The optional variables `BASIN_SQL_ENDPOINT` and `BASIN_SQL_WAREHOUSE` and secret `BASIN_SQL_AUTH_TOKEN` are documented in `v2/config/settings.json` and `docs/operations/deploy-your-own-cloudflare.md`.

## Deploy prerequisites (Cloudflare Pipelines / Iceberg & Basin SQL)

Verify that both pipelines are running before deploying. Each table (`camelrun.calls` or `camelrun.errors`) appears on its first delivery. In a new catalog with the runs pipeline already configured, provision the two streams with the pinned Wrangler.

```sh
cd v2
npx wrangler basin pipelines streams create camelrun_calls_stream --schema-file config/analytics-calls-schema.json --http-enabled=false --http-auth=false
npx wrangler basin pipelines sinks create camelrun_calls_sink --type r2-data-catalog --bucket camelrun-v2-analytics \
  --namespace camelrun --table calls --catalog-token "$R2_CATALOG_TOKEN" --roll-interval 300 --compression zstd
npx wrangler basin pipelines create camelrun_calls_pipeline --sql "INSERT INTO camelrun_calls_sink SELECT * FROM camelrun_calls_stream"

npx wrangler basin pipelines streams create camelrun_errors_stream --schema-file config/analytics-errors-schema.json --http-enabled=false --http-auth=false
npx wrangler basin pipelines sinks create camelrun_errors_sink --type r2-data-catalog --bucket camelrun-v2-analytics \
  --namespace camelrun --table errors --catalog-token "$R2_CATALOG_TOKEN" --roll-interval 300 --compression zstd
npx wrangler basin pipelines create camelrun_errors_pipeline --sql "INSERT INTO camelrun_errors_sink SELECT * FROM camelrun_errors_stream"
```

Bind the resulting stream IDs on both Workers. The API Worker needs `BASIN_SQL_WAREHOUSE` and a `BASIN_SQL_AUTH_TOKEN` with R2 SQL read permission. After deployment, verify HTTP 200 for `SELECT * FROM calls LIMIT 1` through `POST /v2/analytics/sql` and for `GET /v2/issues` with a tenant key.
