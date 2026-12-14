# Normalized errors, per-call Iceberg records, issues API, and durable analytics outbox

Added normalized error classification across all six layers (`api`, `admission`, `model`, `tool`, `harness`, `delivery`), per-call Iceberg records (`camelrun.calls`) with nested parent links and retry chains (`retry_of`, `attempt`), normalized error/issue records (`camelrun.errors`), `failedTools` and normalized `error` on `GET /v2/runs`, durable `TenantDO` pipeline delivery retry (`obs_pipeline_outbox`, `obs_delivery_stats`), and `GET /v2/issues` / MCP `query_issues` backed by Basin SQL.

- Config changes: Added optional bindings `ANALYTICS_CALLS_PIPELINE` and `ANALYTICS_ERRORS_PIPELINE`, optional var `BASIN_SQL_ENDPOINT`, optional var `BASIN_SQL_WAREHOUSE`, and optional secret `BASIN_SQL_AUTH_TOKEN` (documented in `v2/config/settings.json` and `docs/operations/deploy-your-own-cloudflare.md`).

## Deploy prerequisites (Cloudflare Pipelines / Iceberg & Basin SQL)

Before enabling `calls` and `errors` Iceberg delivery and `GET /v2/issues` in production, provision the new Basin streams, sinks, pipelines, bindings, and R2 SQL token:

```sh
cd v2
npx wrangler basin pipelines streams create camelrun_calls_stream --schema-file config/analytics-calls-schema.json
npx wrangler basin pipelines sinks create camelrun_calls_sink --type basin-catalog --bucket camelrun-v2-analytics \
  --namespace camelrun --table calls --catalog-token "$R2_CATALOG_TOKEN" --roll-interval 300 --compression zstd
npx wrangler basin pipelines create camelrun_calls_pipeline --sql "INSERT INTO camelrun_calls_sink SELECT * FROM camelrun_calls_stream"

npx wrangler basin pipelines streams create camelrun_errors_stream --schema-file config/analytics-errors-schema.json
npx wrangler basin pipelines sinks create camelrun_errors_sink --type basin-catalog --bucket camelrun-v2-analytics \
  --namespace camelrun --table errors --catalog-token "$R2_CATALOG_TOKEN" --roll-interval 300 --compression zstd
npx wrangler basin pipelines create camelrun_errors_pipeline --sql "INSERT INTO camelrun_errors_sink SELECT * FROM camelrun_errors_stream"
```

Then bind `ANALYTICS_CALLS_PIPELINE` and `ANALYTICS_ERRORS_PIPELINE` in `v2/worker/wrangler.production.jsonc` and `v2/worker/wrangler.production-tenant.jsonc`, configure `BASIN_SQL_WAREHOUSE`, and set secret `BASIN_SQL_AUTH_TOKEN` to an API token with Cloudflare R2 SQL read permission. Until then, missing stream bindings skip outbox queuing cleanly and `GET /v2/issues` returns `503 analytics_backend_unavailable`.
