### Claude Managed Agents: scheduled deployments

`/anthropic/v1/deployments` and `/anthropic/v1/deployment_runs` now work with the official SDK
(`client.beta.deployments`, `client.beta.deploymentRuns`) instead of answering `400`: create, retrieve, update, list
(`agent_id`, `status`, `include_archived`, `created_at[gte|lte]`), pause, unpause, archive and run now, and the runs
list (`deployment_id`, `has_error`, `trigger_type`, `created_at[gt|gte|lt|lte]`) and retrieve. A deployment runs an
agent version on a 5-field cron `schedule` in an IANA timezone; each run creates a session with the deployment's
environment, resources (GitHub repositories included), vaults and `budget`, sends its `initial_events`, and records a `deployment_run` with the
`session_id` or a vendor error (`environment_archived_error`, `organization_disabled_error`,
`session_rate_limited_error`, ...). Runs are billed and admitted like any session: a month at its cap records
`monthly_cap_exceeded` and creates nothing, and a suspended account pauses the deployment. Each scheduled slot runs
once, however often its timer, step or session request is retried. `GET /anthropic/v1/sessions?deployment_id=` now
lists a deployment's sessions (it listed nothing), sessions carry `deployment_id`, archiving an agent archives its
deployments, `deployment.*` and `deployment_run.*` webhooks are raised (once per run, though its steps are retried),
`POST /anthropic/v1/sessions` takes an `Idempotency-Key`, and `DELETE /anthropic/v1/deployments/{id}` is
a camelRun addition.

Operators: new Worker binding `ANTHROPIC_DEPLOYMENT_WORKFLOW` (class `AnthropicDeploymentWorkflow`) in the Cloudflare
configs; self-host configs run it on `DurableTaskDO` with no change. Without it, a deployment with a schedule answers
`503` (`workflows_not_configured`). Details: "Deployments" in `v2/docs/compat/anthropic-managed-agents.md`.
