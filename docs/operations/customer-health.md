# Customer health

camelRun is pre-product-market-fit. Whether each real customer's agents work is the measure we hill-climb on. Customer
health answers that per account, from counts only: how many runs finished, what failed and with which error code,
which tools failed, whether a customer left after an error, and how long their sandboxes took to boot. Reading what an
agent said or ran stays with the audited transcript tool (`docs/operations/ops-mcp.md`).

Three surfaces share one report (`v2/worker/src/customer-health.ts`):

- `GET /v2/admin/ops/customer-health` (admin key), also the ops MCP tool `customer_health`;
- the ops console's **Customers** tab (`/ops?tab=customers`);
- the hourly `ops.customer_attention` alert.

The new-customer signup and first-API-run alerts (`ops.new_customer`, below) live beside it in
`v2/worker/src/new-customer-alerts.ts`.

## What is counted

Per account, over the window:

| Field | Meaning | Source |
|---|---|---|
| `runs` | runs by status (`completed`, `failed`, `cancelled`, and `open`: queued, running or waiting for input), `completion_rate` (the success rate), `failure_rate` and `cancelled_rate`, each of finished runs and null with none | each agent's stored run rows |
| `models` | per model: runs, failed runs and spend (USD micros). The model billed for the run; for a run that never got that far, the agent's model; `camelrun/default` when neither names one | run rows (`billing_model`) |
| `agents` | `listed` (agents created, at most 200), `with_runs` (any run ever), `read` (read for this report) and `ever_succeeded` (of those read, a completed run ever) | TenantDO agent index, run rows |
| `activity` | runs in the last 7 UTC days (today included) and in the 7 before; null when the window is under 14 days | run rows |
| `first_api_run` | the account's first run started with its own API key or an agent token: time and `credential`. The same record as `GET /v2/settings` `firstApiKeyRunAt` (`tenant_profile.first_api_key_run_at`), so the rule is that API's: console and scan-login sign-in keys, a pre-2026-12-02 console `default` key, OAuth, the admin key and `whileRunning: "steer"` don't count. Null before one, and for runs before this was recorded | TenantDO |
| `failed_by_code` | failed runs by error code (`missing_provider_key`, `max_steps_exceeded`, ...) | run rows |
| `tools` | per tool name, calls and failed calls. A call is failed when it is recorded `ok: false`; pi marks a shell command that exits nonzero that way | run rows (`tool_calls_json`) |
| `ended_after_tool_failure` | finished runs whose last tool call failed, and how many of those failed | run rows |
| `consecutive_failures` | the longest run of failed runs in a row among the newest 20 finished runs | run rows |
| `first_runs` | the account's first 3 finished runs ever: status, error code, time. `first_runs[0]` is the first-run outcome | run rows |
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
| `no_successful_run` | 6 | a run has finished, every agent with a run was read, and none of them ever completed one |
| `high_failure_rate` | 5 | at least 5 finished runs in the window and half or more of them failed |
| `activity_dropping` | 5 | the window is 14 days or more, the 7 days before last had at least 5 runs, and the last 7 days fewer than half as many |
| `failed_runs` | 1 per failed run, up to 10 | any failed run |
| `tool_failures` | 1 per 2 failed tool calls, up to 5 | any failed tool call |
| `no_second_session` | 4 | ran on one UTC day only, and the last run is a day old |
| `no_runs` | 3 | signed up a day or more ago and no agent has ever run |

Weights are `WEIGHTS` in `worker/src/customer-health.ts`.

## The alerts

All of them go through `sendOpsAlert` to the webhooks of the ops alert tenant (`OPS_ABUSE_ALERT_TENANT_ID`), and leave
out staff and operator accounts the same way the list does. Payloads have ids, counts, codes, sign-in provider and
times: never a name, email, login or content.

### `ops.new_customer`: a signup, or a first API-key run

Every cron tick (15 minutes) the Worker reads the tenant registry, keeps accounts that signed up in the last 14 days
(at most 200, newest first) and asks each account's TenantDO which of its once-ever events are due
(`claimNewCustomerAlerts`, which claims each as it answers, so none is reported twice):

- `signup`: only for a signup in the last 6 hours, so turning this on does not page about two weeks of accounts, and a
  missed tick is still caught.
- `first_api_run`: the first run the account started with its own API key or an agent token. The TenantDO records it
  once, when it admits the run and takes its slot (`recordFirstApiKeyRun`), in the same column `GET /v2/settings`
  reads for `firstApiKeyRunAt` (see `v2/docs/API_V2.md` for every route that counts). Console and scan-login sign-in
  keys, a pre-2026-12-02 console `default` key, OAuth and admin runs do not count. An account whose first API run came
  before this was recorded alerts on its next one.

One alert per account per tick, carrying its due events together: `tenantId`, `events` (`signup`, `first_api_run`),
`kind`, `signIn`, `signedUpAt`, `firstApiRun` (`at`, `credential`: `api_key` or `agent_token`). Event id
`new_customer:<tenant>:<events>`.

Rate limit: at most 5 `ops.new_customer` alerts a tick (oldest event first). The rest go into one
`ops.new_customer_digest` (`tick`, `count`, `signups`, `firstApiRuns`, and up to 50 `accounts` with their `events`), so
a signup burst is one extra message, not hundreds.

### `ops.customer_attention`: failing first runs or a failure streak

Every hour (the cron tick in the first quarter of the hour) the Worker builds the new-customers list for the last 14
days (at most 100 accounts, no boot times) and sends `ops.customer_attention` through `sendOpsAlert` for an account
whose first 3 finished runs include a failure or whose runs failed twice in a row. Each account alerts at most once a
day, and never twice for the same evidence (its reasons and failure counts), deduplicated in the account's TenantDO
(`funding_alerts`). The payload has the tenant id, signup time, reasons, run counts, the first runs' status and error
code, the failure streak, failed runs by code, failed tool calls by tool name, and the newest run's time. It has no
name, email or content. Subscribe the receiver to it like the other ops alerts (`v2/docs/MONITORING.md`).

### When no alert destination is set

Without `OPS_ABUSE_ALERT_TENANT_ID` no alert is dropped quietly:

- every `sendOpsAlert` logs `ops_alert_undelivered` (error level) after its `ops_alert` line;
- the new-customer and customer-attention checks claim nothing (their TenantDO reads are dry runs) and log one
  `ops_alert_undelivered` line per tick with `eventType` and the number `due`, so they still alert once a destination
  is set (a signup only while it is under 6 hours old);
- the ops `health` report (and the Health tab) shows the check `ops_alerts` as `bad`, "Not configured";
- `/v2/health/deep` lists it under `config.missingPending`.

## Reading it

```sh
curl -fsS "https://run.camelai.com/ops/v2/admin/ops/customer-health?days=14" -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET"
curl -fsS "https://run.camelai.com/ops/v2/admin/ops/customer-health?tenantId=tnt_...&days=30" -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET"
```

From the ops MCP server: `customer_health` with no arguments for the list, or with `tenantId`. Then
`account_agents` and `transcript` (audited, with a reason) to see what happened in a failing run.
