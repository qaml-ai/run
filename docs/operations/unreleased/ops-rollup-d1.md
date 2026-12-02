### Ops: cross-tenant reports read a 15-minute D1 rollup instead of waking every account

The ops reports (growth, usage, revenue, health, acquisition, MCP, tenants, activity trend, product signals, customer health's new-customers list, and the
ops MCP tools that call them) read the D1 database `OPS_DB`. The Workflow `ops-rollup`, started by the 15-minute cron,
fills it in batched steps: the tenant registry and one snapshot per account per day. A report no longer wakes every
TenantDO; it is computed as of the newest complete slot and says so in `snapshot` (`as_of`, `slot`, `age_seconds`)
and the header `X-Ops-Snapshot-At`. One account's report (`account`) still reads live. `OPS_REPORT_SOURCE=live`
keeps the old fan-out for a self-host without D1. The usage report's agent and end-user counts are kept for 1, 7, 14,
30 and 90 days. See `v2/docs/OPS_ROLLUP.md` and `docs/operations/deploy-your-own-cloudflare.md`.
