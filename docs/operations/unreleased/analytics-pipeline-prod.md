### Production analytics in R2 Iceberg

Production now enables the Basin Pipelines copy to R2 Iceberg on `camelrun-v2-prod`, `camelrun-v2-prod-tenant` and
`camelrun-v2-prod-camelfs`. See `v2/docs/ANALYTICS_LONG_TERM.md`.

Config changes: All three Workers bind `ANALYTICS_PIPELINE` to `camelrun_runs_stream` and set `ANALYTICS_PIPELINE_ENABLED=true`.
