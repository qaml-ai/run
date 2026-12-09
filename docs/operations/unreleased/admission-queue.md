### Durable per-tenant admission queue for over-limit runs

Agent runs past an account's busy-agents concurrency limit can now queue durably instead of failing with
`429 concurrency_limit_exceeded`. Pass `"admission": "queue"` on `POST /v2/agents/:idOrKey/runs` or
`PUT /v2/agents/:key` (with `prompt`). Over the limit, the API answers `202` with `status: "queued"`, `queuedAt`
and a 1-based `queuePosition`, stores the entry in `TenantDO` SQLite (`admission_queue`), and starts queued runs in
FIFO order as busy slots free (with an alarm safety net across restarts and deploys). Without `"admission": "queue"`,
over-limit calls keep returning `429`. Stateless runs (`POST /v2/runs`) stay on the reject (`429`) path for now and
return `400 invalid_request` if passed `"admission": "queue"`.

Delegated child runs (`delegate`, `spawn_agent`, async `send_message` with `wait: false`, and
`AgentDO.startDelegatedRun`) use `admission: "queue"` by default so large fan-outs drain cleanly through the account's
concurrency limit, with safe `isMissingRpcMethod` fallbacks during deferred Durable Object rollouts.

Bounds and guards:
- Up to 2,000 queued runs per account (`429 admission_queue_full`).
- Maximum queued wait of 1 hour (`failed` with `admission_queue_timeout`).
- Funding and `spendLimitUsd` rules apply at enqueue time and again on dequeue: unfunded accounts are refused with
  `402` and cannot queue, and runs whose account runs out of credit while queued fail with `insufficient_credits`
  or `monthly_cap_exceeded` before calling a model.

Visibility and cancellation:
- `GET /v2/agents/:idOrKey/runs/:runId` shows `status: "queued"`, `queuedAt` and live `queuePosition`.
- `GET /v2/me` and `GET /v2/billing` report `busyAgents.queued`.
- `POST /v2/agents/:idOrKey/runs/:runId/cancel` and `POST /v2/agents/:idOrKey/abort` cancel queued runs and remove
  them from the tenant queue.
- TypeScript SDK (`v2/sdk/src/`) adds `admission` on `RunOptions`, `queuedAt` / `queuePosition` on `RunRecord`,
  `busyAgents.queued`, and `agent.cancelRun(runId)`.
