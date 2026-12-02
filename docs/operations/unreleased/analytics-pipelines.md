### Analytics: an optional long-term copy of run analytics in R2 (Iceberg) through Basin Pipelines

Analytics Engine keeps run analytics for 3 months. With `ANALYTICS_PIPELINE_ENABLED=true` and a Basin Pipelines
stream bound as `ANALYTICS_PIPELINE`, the API Worker also sends every point to the stream, and a pipeline writes it
into an Iceberg table in R2 (Basin Catalog). The send is best effort and never awaited: a failure is counted, logged
and written to Analytics Engine as `analytics_pipeline_failed`, and never delays or fails a run. Off by default. See
`v2/docs/ANALYTICS_LONG_TERM.md`.
