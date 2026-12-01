### Monitoring: a config gate on deploys, deep health, a synthetic canary and analytics alerts

Production ran for days without its OpenRouter key and nothing said so. Now:

- `v2/worker/src/config-manifest.ts` lists every secret and var each production Worker reads, required or optional.
  A test fails when code reads a name it does not list, and the deploy fails before anything ships when a Worker
  lacks a required one (a pending optional one is a warning).
- `GET /v2/health/deep` (admin) reports each provider family's key as configured or not, a cheap live check with
  status and latency (cached 10 minutes), the bindings present and the missing config. The ops Health tab shows it.
- A cron every 15 minutes runs a canary tenant through one tiny call per model alias and provider, `/v2/decisions`
  and, hourly, `web_search`, `bash` and a Managed Agents turn. It records each check to Analytics Engine and alerts
  the ops alert tenant's webhooks on failure. About $0.60 a day, bounded by the canary tenant's balance.
- The same cron alerts on spikes of platform-key failures in `camelrun_runs_prod` (missing key, unknown price,
  provider 401 or 402, Azure DeploymentNotFound).

Setup (canary tenant, `CANARY_TENANT_KEY`, the ops alert tenant, `CF_ANALYTICS_API_TOKEN`) is in
`v2/docs/MONITORING.md`.
