### New-customer alerts, and a fuller customer health view

- New ops alert `ops.new_customer`: every 15 minutes the Worker alerts when a new account (not staff, not an operator
  account) signs up, and when it first runs an agent with its own API key or an agent token (console runs do not
  count). Each event is reported once. At most 5 alerts go out a tick; the rest arrive together as one
  `ops.new_customer_digest`. Payloads have ids, sign-in provider, account kind and times, no names or emails.
  Subscribe the ops alert receiver to both events (`v2/docs/MONITORING.md`).
- A failing first run or a failure streak is still `ops.customer_attention` (hourly).
- An alert with no destination is now an error, not a quiet drop. Without `OPS_ABUSE_ALERT_TENANT_ID`, each alert logs
  `ops_alert_undelivered`, the ops `health` report shows the `ops_alerts` check as bad, and the new-customer and
  attention checks claim nothing, so they still alert once the destination is set.
- `customer_health` (ops MCP, `GET /v2/admin/ops/customer-health`, Customers tab) now also returns:
  - failure and cancelled rates beside the completion (success) rate;
  - runs, failures and spend per model;
  - agents created, with runs and ever succeeded;
  - the first API-key run;
  - runs in the last 7 days against the 7 before.
- Three new attention reasons:
  - `no_successful_run`: no agent ever completed a run;
  - `high_failure_rate`: half or more of 5+ finished runs failed;
  - `activity_dropping`: the last 7 days had under half the runs of the 7 before.
- The ops MCP `account` tool's description now names the browser session cap (`browser_session_limit`, default 20)
  and `repos` (`volumes` stays a deprecated alias).

See [Customer health](customer-health.md).
