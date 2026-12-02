# Customer health

camelRun is pre-product-market-fit. Whether each real customer's agents work is the measure we hill-climb on. Customer
health answers that per account, from counts only: how many runs finished, what failed and with which error code,
which tools failed, whether a customer left after an error, and how long their sandboxes took to boot. Reading what an
agent said or ran stays with the audited transcript tool (`docs/operations/ops-mcp.md`).

Three surfaces share one report (`v2/worker/src/customer-health.ts`):

- `GET /v2/admin/ops/customer-health` (admin key), also the ops MCP tool `customer_health`;
- the ops console's **Customers** tab (`/ops?tab=customers`);
- the hourly `ops.customer_attention` alert.

## What is counted

Per account, over the window:

| Field | Meaning | Source |
|---|---|---|
| `runs` | runs by status (`completed`, `failed`, `cancelled`, and `open`: queued, running or waiting for input) and `completion_rate` = completed / finished | each agent's stored run rows |
| `failed_by_code` | failed runs by error code (`missing_provider_key`, `max_steps_exceeded`, ...) | run rows |
| `tools` | per tool name, calls and failed calls. A call is failed when it is recorded `ok: false`; pi marks a shell command that exits nonzero that way | run rows (`tool_calls_json`) |
| `ended_after_tool_failure` | finished runs whose last tool call failed, and how many of those failed | run rows |
| `consecutive_failures` | the longest run of failed runs in a row among the newest 20 finished runs | run rows |
| `first_runs` | the account's first 3 finished runs ever: status, error code, time | run rows |
| `active_days` | UTC days with a run | run rows |
| `spend` | the runs' cost, integer USD micros | run rows (`usage_json`) |
| `first_run_at`, `last_run_at`, `account.signed_up_at` | first run ever, newest run in the window, signup | run rows, ops registry |
| `sandbox_boot` | workspace VM boots, reused VMs, p50 and p95 boot time in ms | Analytics Engine `camelrun_runs_prod`, `blob1 = 'vm_boot'` |

No prompt, answer, tool argument or tool output is read, and nothing is written to analytics. Exit codes themselves
live only in transcripts; use `transcript` with `summary=true` to see them per call.

Limits:

- Agent runs only. Stateless `POST /v2/runs` calls and decisions have no agent: they show in the Usage tab, not here.
- An account's agents are read newest run first: at most 200 for one account; in the list, an even share of 600 agent
  reads per request (between 3 and 50 per account). `agents.truncated` says when some were left out.
- Follower runs (a queued prompt batched into another run) are not counted: they mirror the run they joined.
- `sandbox_boot` needs `CF_ANALYTICS_API_TOKEN` (the same token the canary's analytics alerts use). Without it, or
  when the query fails, it is `null` and the report's `sandbox_boot.reason` says why. Analytics Engine samples: boot
  counts are weighted by `_sample_interval`, and very quiet accounts can show none.

## New customers

Without `tenantId` the report lists accounts that signed up in the last `days` days (default 14, at most 90), newest
first up to `limit` (default 50, at most 100), then sorted by attention score. Left out, and counted in `excluded`:

- staff: an email at a domain in `OPS_INTERNAL_DOMAINS`, or a staff GitHub login (`STAFF_LOGINS` in
  `worker/src/ops-metadata.ts`: illianaa, Vercantez);
- operator accounts: registry kind `operator`, internal billing, or a configured first-party tenant
  (`BUILDER_CUTOVER_CREDIT_TENANT_ID`, `APP_RUNTIME_CREDIT_TENANT_IDS`);
- accounts that could not be read (`unreadable`) and signups past `limit` (`over_limit`).

Operator-made accounts (made through the admin API for a customer) stay in and carry their kind.

### Attention score

| Reason | Points | When |
|---|---|---|
| `first_runs_failed` | 8 | one of the first 3 finished runs failed |
| `consecutive_failures` | 6 | two or more failed runs in a row |
| `abandoned_after_error` | 6 | the newest finished run failed or ended on a failed tool call, and nothing ran for a day since |
| `failed_runs` | 1 per failed run, up to 10 | any failed run |
| `tool_failures` | 1 per 2 failed tool calls, up to 5 | any failed tool call |
| `no_second_session` | 4 | ran on one UTC day only, and the last run is a day old |
| `no_runs` | 3 | signed up a day or more ago and no agent has ever run |

Weights are `WEIGHTS` in `worker/src/customer-health.ts`.

## The alert

Every hour (the cron tick in the first quarter of the hour) the Worker builds the new-customers list for the last 14
days (at most 100 accounts, no boot times) and sends `ops.customer_attention` through `sendOpsAlert` for an account
whose first 3 finished runs include a failure or whose runs failed twice in a row. Each account alerts at most once a
day, and never twice for the same evidence (its reasons and failure counts), deduplicated in the account's TenantDO
(`funding_alerts`). The payload has the tenant id, signup time, reasons, run counts, the first runs' status and error
code, the failure streak, failed runs by code, failed tool calls by tool name, and the newest run's time. It has no
name, email or content. Subscribe the receiver to it like the other ops alerts (`v2/docs/MONITORING.md`).

## Reading it

```sh
curl -fsS "https://run.camelai.com/v2/admin/ops/customer-health?days=14" -H "X-Admin-Key: $ADMIN_SECRET"
curl -fsS "https://run.camelai.com/v2/admin/ops/customer-health?tenantId=tnt_...&days=30" -H "X-Admin-Key: $ADMIN_SECRET"
```

From the ops MCP server: `customer_health` with no arguments for the list, or with `tenantId`. Then
`account_agents` and `transcript` (audited, with a reason) to see what happened in a failing run.
