### Background workflow parking and interactive waits

Background workflows (`wait: false` on `POST /v2/agents/:idOrKey/workflows`, `POST /v2/workflows`, or `run_workflow`) now park cleanly on Class A interactive calls (`ask_human`, tool approvals via `requiresApproval` or `approvalRequired`, and signed-runtime MCP elicitation/approvals) without holding a compute VM open. Parked and `idle` (budget-paused) wait time is excluded from `timeoutSeconds` wall-clock deadlines via `active_elapsed_ms`, `budgetUsd` spend is preserved across parks without double-counting cached steps, and `pauseOnBudget` tears down the VM while `idle`. Inspect waiting waits under `workflowWaits[]` on `GET /v2/agents/:idOrKey/inputs` and answer them via `POST /v2/agents/:idOrKey/inputs/:id`, or via Hosted MCP (`list_inputs` returning `workflowWaits[]`, and extended `answer_input` supporting `waitId`, `actor`, and `!inp` fallback); webhooks receive one `task.input_required` event when a wait parks.

Removed the duplicate `/v2/agents/:idOrKey/waits` routes and `list_waits` Hosted MCP tool before release in favor of `/v2/agents/:idOrKey/inputs`, `list_inputs`, and `answer_input`.

Deploy compatibility note: workflow scripts pin the runtime's `prelude_hash` on start; deploys that modify the workflow script prelude fail already-parked workflows on wake with `workflow_runtime_incompatible`. Completed `step_cache` entries are now stored wrapped in a `WorkflowStepEnvelope` (`__camelrun_wf_step_v1__`); existing unwrapped entries remain readable going forward, so do not roll back past this release without clearing `step_cache` for open workflows (older code would return raw wrapper objects to replaying scripts).

Removed `AgentConfig.asyncTools` and the `#1820` `async_tool_calls` path in favor of unified Class A parking. `POST /v2/agents/:idOrKey/inputs/:id` remains supported for legacy `inp_*` IDs (falling back to parked workflow waits), and any orphaned `open` rows in pre-existing `async_tool_calls` tables are closed with a stopped result on cold wake.

Config changes: None.
