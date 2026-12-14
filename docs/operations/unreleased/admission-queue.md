### Runs queue by default at the account's rate and concurrency limits

Agent runs, stateless runs (`POST /v2/runs`) and Builder text runs (`POST /v2/runs/text`) now share a durable
FIFO queue when the account reaches its runs-per-minute limit (`rateLimitRpm`) or busy-agent limit
(`concurrencyLimit`). `TenantDO` stores the queue in SQLite (`admission_queue`) and admits runs as tokens refill
and slots open. Delegated children, workflows, swarms and turns in Claude Managed Agents and OpenAI Agents
sessions use the same default (`"admission": "queue"`).

**Migration.** Agent calls that previously sent `"admission": "queue"` without `"wait"` now wait for settlement
by default. Pass `"wait": false` to get an immediate `202` with the queued run record.

Pass `"admission": "reject"` on `POST /v2/agents/:idOrKey/runs`, `PUT /v2/agents/:key` with a `prompt`, or
`POST /v2/runs` for an immediate `429 rate_limited` or `429 concurrency_limit_exceeded`.

- With `wait: false`, a queued agent run returns `202` with `status: "queued"`, `queuedAt` (epoch ms) and
  `queuePosition` (1-based). Synchronous calls wait for admission and settlement.
- The queue holds 2,000 runs per account (`429 admission_queue_full`). After 1 hour in the queue, agent runs
  fail with `admission_queue_timeout` and stateless requests return `408 admission_queue_timeout`. Builder text
  runs wait within `timeoutMs` and return `408 deadline_exceeded` if it elapses.
- Funding checks apply at enqueue (`402` if refused) and again before starting. Queued runs keep their `spendLimitUsd`.

The Console shows queued runs and their positions. Hosted MCP `send_message` and `get_run` report the queue
fields and a `Queued.` hint when `waitSeconds` elapses. Live SSE emits an ephemeral `run_queued` with
`reason` (`rate_limit` or `concurrency`). The durable `run_started` event includes `queueReason` and `queueWaitMs`
for runs admitted from the queue. `TenantDO` logs `admission_queue_enqueued`, `admission_queue_dequeued` and
`admission_queue_expired` with `reason` and reports `waitMs` on dequeue and expiry.

- `GET /v2/agents/:idOrKey/runs/:runId` shows `status: "queued"`, `queuedAt` and live `queuePosition`.
- `GET /v2/me` and `GET /v2/billing` report `busyAgents.queued`.
- `POST /v2/agents/:idOrKey/runs/:runId/cancel` and `POST /v2/agents/:idOrKey/abort` cancel queued runs and remove
  them from the tenant queue.
- TypeScript SDK (`v2/sdk/src/`) adds `admission` on `RunOptions`, `queuedAt` / `queuePosition` on `RunRecord`,
  `busyAgents.queued`, and `agent.cancelRun(runId)`.
