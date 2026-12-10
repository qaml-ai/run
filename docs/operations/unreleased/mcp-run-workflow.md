### Workflows over Hosted MCP (`run_workflow`, `workflow:` task handles)

A local coding agent connected to Hosted MCP can now run a JS workflow in the cloud and be told when it ends:

- `run_workflow { code, budgetUsd, validateOnly?, repo?, credential?, name?, phases?, notify?, idempotencyKey | requestId,
  wait | waitSeconds }` is `POST /v2/workflows` (with `validateOnly`, `POST /v2/workflows/validate`: no spend, nothing created).
  `budgetUsd` is required and at most $50 over MCP, as for `fan_out`. It returns at once (`waitSeconds` 0 by default,
  at most 45) with `taskId: "workflow:<agentKey>:<id>"` and a `cursor`.
- `task_status`, `task_result` and `task_cancel` serve `workflow:` handles (they answered `invalid_task_id`). Cancelling
  (here, `POST /v2/workflows/:handle/cancel` and `cancel_all`) no longer resumes an evicted workflow first, and answers
  `cancelled: true` only when the call stopped it.
- `cancel_all` (and `POST /v2/cancel-all`) also stops every open (running or budget-paused) durable workflow on the
  account, on any agent, and lists what it stopped in `workflowsCancelled`. The TenantDO keeps the agents that started
  one (`workflow_agents`), paged with the other agents by the same cursor.
- An OAuth grant with scope `mcp` may create the workflow host, as it may create agents with `upsert_agent`.
- A background workflow started from inside a run (`run_workflow` with `wait: false`) now also wakes its agent each
  time it pauses at its budget, not only when it ends.
- `read_docs { topic: "workflows" }` and the skill `docs/skills/camelrun-workflows/SKILL.md`.
