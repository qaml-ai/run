### Background workflow parking and interactive waits

Background workflows (`wait: false` on `POST /v2/agents/:idOrKey/workflows`, `POST /v2/workflows`, or `run_workflow`) now park cleanly on Class A interactive calls (`ask_human`, tool approvals via `requiresApproval` or `approvalRequired`, and signed-runtime MCP elicitation/approvals) without holding a compute VM open. Parked and `idle` (budget-paused) wait time is excluded from `timeoutSeconds` wall-clock deadlines via `active_elapsed_ms`, `budgetUsd` spend is preserved across parks without double-counting cached steps, and `pauseOnBudget` tears down the VM while `idle`. Answer waiting waits via `GET/POST /v2/agents/:idOrKey/waits` or `POST /v2/agents/:idOrKey/inputs/:id` (listed under `workflowWaits[]` on `GET /v2/agents/:idOrKey/inputs`), or via Hosted MCP (`list_waits`, extended `list_inputs` returning `workflowWaits[]`, and extended `answer_input` supporting `waitId`, `actor`, and `!inp` fallback); webhooks receive one `task.input_required` event when a wait parks.

Removed the superseded `#1820` `async_tool_calls` outbox and `AgentConfig.asyncTools` configuration flag in favor of unified Class A parking (`workflow_waits` + synchronous/parked foreground codemode).

Config changes: None.
