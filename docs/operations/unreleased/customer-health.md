### Customer health: did each customer's agents work?

A new ops report shows, per account and without content, whether its agents work: runs by status and completion rate,
failed runs by error code, tool calls and failed calls per tool name (a nonzero shell exit is a failed call), runs that
ended right after a failed tool call, the longest failure streak, the first runs' outcomes, sandbox boot p50/p95,
spend, active days, and first and last run times.

- `GET /v2/admin/ops/customer-health` and the ops MCP tool `customer_health`: with `tenantId`, one account; without
  it, accounts that signed up in the last `days` days (default 14), staff and operator accounts left out, sorted by an
  attention score (first runs failed, failures in a row, abandoned after an error, failed runs and tools, no second
  day, never ran).
- The ops console has a **Customers** tab with the list and one account's detail.
- A new alert, `ops.customer_attention`: once an hour the cron checks accounts from the last 14 days and alerts through
  the ops alert tenant when an account's first 3 finished runs include a failure or its runs failed twice in a row; at
  most once a day per account, never twice for the same evidence. Tenant id, counts and error codes only.

Run figures come from each agent's stored run rows; boot times from Analytics Engine (`vm_boot`, needs
`CF_ANALYTICS_API_TOKEN`). Stateless `/v2/runs` and decisions are not counted. Reading a run's content stays with the
audited `transcript` tool. Subscribe alert receivers to `ops.customer_attention`. See
`docs/operations/customer-health.md`.
