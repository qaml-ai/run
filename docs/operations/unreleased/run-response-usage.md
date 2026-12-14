### Audit model usage for a run

Add `?include=responses` to `GET /v2/agents/:idOrKey/runs/:runId` or `include: "responses"` to Hosted MCP
`get_run` or `task_status` for a run. Each response shows the model, provider, BYOK flag, input, cache,
output and reasoning tokens, and cost. Whole-run totals include sandbox, agent time and tool costs and show
whether they match the run's usage. Runs from before recording began return `null` for the breakdown.
