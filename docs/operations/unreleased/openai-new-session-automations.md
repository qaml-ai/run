### OpenAI Agents API: automations that create a new session

`POST /openai/v1/agents/automations` now takes `target.type: "new_session"`, which used to be a
`400 unsupported_parameter`. Each occurrence creates a new session from the saved target (`agent_id` or an inline
`agent`, `environment`, `input`, `metadata`) and starts its first turn with `input`, as `POST /agents/sessions` would.
The agent's current config is copied in, the environment's network policy, build and files apply, and the fire is
admitted and billed like a request.

- **Shapes.** The automation, its `target` (OpenAI's `AutomationTarget`, with no MCP credentials, setup commands,
  variables or file contents) and its invocations (`source: automation` with a snapshot, `scheduled_at`, `session_id`
  of the new session, `queued` → `completed` or `failed`) match OpenAI's. The tests check them with the official SDK.
- **Checked when created.** A target `POST /agents/sessions` would refuse is a 400 naming `target.<field>`. Schedules
  are checked too: the cron expression, the time zone, a future `run_at`, and no fields of the other type.
- **Status rules, as OpenAI.** A one-time automation becomes `completed` after it runs and cannot be paused, resumed or
  rescheduled. A paused one whose `run_at` passed needs a new `run_at` to resume. Manual invocations run while paused
  and leave the schedule alone. A target update keeps its type.
- **How it runs.** Each `new_session` automation is a timer in the tenant's TenantDO (`compat_timers`), fired by its
  alarm through the worker's own session route. The automation owns a tenant API key,
  `openai-automation:<automation id>`, sealed in its document and deleted with it; it shows in the console's key list.
  The saved request is sealed with `VAULT_SECRET`.
- **Importer.** `POST /openai/v1/_camelrun/import` imports `new_session` automations (paused ones stay paused). It
  skips those whose environment needs inline file contents, a stored environment or a template, because OpenAI does
  not export them.
- `existing_session` automations now also check their schedule fields when created, and a manual invocation reports
  `completed` once the turn has started.

Docs: "Automations" in `v2/docs/compat/openai-agents.md`.
