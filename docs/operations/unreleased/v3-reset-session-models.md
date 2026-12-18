Switch idle sessions to their agents' current default models with
`POST /v3/sessions/reset-models`, hosted MCP `reset_session_models`, or
`camelrun v3 sessions reset-models`. Select IDs or all differing sessions,
optionally for one agent. Preview with `dryRun` and check skips and failures
per session. The TypeScript, Python and console clients support the same operation.
