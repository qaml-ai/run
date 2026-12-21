## Inspect account limits

In the console, **Settings → Billing** shows the account's limits under **Limits** (**Sessions at the same time**
and **API requests** a minute); it doesn't list admission events. Inspect tenant rate limits, concurrency limits,
admission queue waits and expiries (`queued`, `dequeued`, `queue_expired`, `queue_full`, `rate_limited`,
`concurrency_refused`), browser limits, busy agents, new-account quotas, channel throttles and orphan queue timeouts
with `GET /v2/admission-events` and `GET /v2/admission-events/summary`, or the hosted MCP tools
`query_admission_events` and `summarize_admission_events`. Both require `agent:read`. Operators can use
`admission_events` across accounts. Records are best effort and cover at most 30 days and 50,000 events per account.
