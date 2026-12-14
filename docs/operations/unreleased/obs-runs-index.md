# Compare tenant runs across agent configurations

Use `GET /v2/runs` and `GET /v2/runs/summary` or the hosted MCP tools `query_runs` and `summarize_runs`
with `agent:read`. Compare cost, failures and latency by agent, model, configuration, error code or UTC day.
The new `configHash` on agents and runs stays stable across credential rotation.

The index fills from lifecycle reports after rollout. Run metadata survives agent deletion. See `v2/docs/API_V2.md`.
Analytics schema v5 adds `config_hash` (Analytics Engine blob19). Update structured streams using
`v2/config/analytics-pipeline-schema.json` before enabling the new writer.
