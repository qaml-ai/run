### OpenAI Agents API: each automation occurrence runs once, as a Workflow

A `new_session` automation's timer stays in the tenant's TenantDO, but its alarm no longer creates the session itself
(10 timers per alarm, a failure retried a minute later). It starts the occurrence's Cloudflare Workflow,
`auto-<tenant>-<automation>-<dueAt>`, and Workflows' `instance.already_exists` makes each occurrence run exactly once.
The Workflow records the invocation, creates the session and starts its run (a 429 or 5xx is retried with backoff,
and the session request carries the invocation id as its idempotency key), and records the outcome. The occurrence
is a durable task: on the self-host configs it runs on the `durable_object` engine ([Durable tasks](self-host.md#durable-tasks)),
and a deployment with no engine for it refuses `new_session` automations with that engine's `503`
(`workflows_not_configured`, ...) instead of never firing them. New Worker binding `OPENAI_AUTOMATION_WORKFLOW` (class
`OpenAIAutomationWorkflow`) in the Cloudflare configs; see "Automations" in `v2/docs/compat/openai-agents.md`.
