### Swarms, task control and completion notifications over Hosted MCP (`fan_out`, `task_*`, `cancel_all`, `notify`)

A local coding agent connected to Hosted MCP can now fan work out to parallel cloud workers and follow or stop any task
by its handle:

- `fan_out { prompt (with {{item}}), items | inputs, preset | definition, model?, concurrency?, budgetUsd?,
  itemBudgetUsd?, outputSchema?, notify?, requestId?, wait | waitSeconds }` is `POST /v2/swarms` with MCP defaults:
  concurrency 10 (REST stays 25, max 100), a budget always ($5 when neither the call nor the preset sets one, at most
  $50 over MCP), at most 250 items per call, worker preset `camelrun/shell` by default (`bash`, `files`, `web_search`,
  `web_fetch`; the VM boots only on a worker's first command), `camelrun/research` (`web_search`, `web_fetch`, no
  sandbox) or `camelrun/plain` (no tools). A swarm of no-shell workers carries a `workerNote` naming
  `camelrun/shell`. Returns `taskId: "swarm:<id>"` and progress. `repo` and the coder preset are refused for now.
- `task_status` now serves `swarm:<id>` (it answered `unsupported_task`): state, progress
  `{ done, total, completed, failed, costUsd, … }` and the items settled since a completion cursor, each exactly once.
- `task_result` (a swarm's table: index, status, 400-character summary, cost, paginated; a run's result),
  `task_item` (one swarm item in full), `task_cancel` (a run or a swarm), `cancel_all { confirm: true }` (REST
  `POST /v2/cancel-all`: every running swarm and every running or queued run of the account; paused runs, schedules
  and voice calls are left alone).
- `notify: { webhook }` on `delegate_task` and `fan_out` (it was refused), and on `POST /v2/agents/:key/runs` and
  `POST /v2/swarms`: one signed `task.completed`, `task.failed`, `task.cancelled` (or, for a run, `task.input_required`)
  POST to that URL, from the task's Durable Object outbox, with the account webhooks' envelope, HMAC headers, SSRF
  check and retries. Signed with the account's task notification secret: `GET /v2/webhooks/notify-secret`,
  `POST /v2/webhooks/notify-secret/rotate` (account key or `admin` scope only; never over MCP).
- Account webhooks get `swarm.completed`, `swarm.failed` and `swarm.cancelled` for every swarm.
- Running swarm workers from a definition that attaches credentials (`fan_out { definition }`, `POST /v2/swarms`
  `{ target: { definition } }`) now needs a tenant key with `credential:read` or `credential:write`, as attaching one
  does: `403` for OAuth sessions, team member keys and narrower scoped keys (`POST /v2/swarms` took any `agent:run`
  key before).
- Hosted MCP errors for `402` (out of credit, monthly cap) and `429` (busy agents, rate limits) now say what to do.

See `docs/guides/swarms-from-mcp.md` and `v2/docs/API_V2.md` (Swarms, Webhooks).

#### Not in this change: a per-key spending cap

Scoped API keys cannot carry their own monthly cap yet. Spend is attributed to the tenant, not to the key that started
it (`api_keys` stores scopes only; runs and the ledger record no key id), so a per-key cap needs a per-key monthly
spend counter first: record the key id on runs and swarms at enqueue, roll settled cost up per key and month in
TenantDO (as `usage_daily` does per tenant), then refuse at enqueue with `402 key_monthly_cap_exceeded` naming the key
and its cap. Until then a local agent's key is bounded by each task's budget, `cancel_all`, and the account's monthly
cap.

#### Config changes

No new environment variable, secret or binding. Two new Durable Object tables, created on first use:
`task_notify_secrets` (TenantDO; its `sealed_secret` is in the vault re-seal sweep) and `run_task_notifies` (AgentDO);
`swarm_items` gains a `done_seq` column (added on the first `task_status` read of a swarm).

| Item | Kind | Required | Default | How to set it |
|---|---|---|---|---|
| Task notification secret | Created per account on first use | No | Generated | Read with `GET /v2/webhooks/notify-secret`, rotate with `POST /v2/webhooks/notify-secret/rotate` |
