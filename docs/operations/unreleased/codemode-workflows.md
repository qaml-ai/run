### Workflows in code mode

The `delegate` tool is callable from foreground code mode. Scripts can fan out with
`Promise.all`, chain tasks in loops, and return one result to the model. Pi journals
each nested call: a resumed script reuses finished delegate calls, and unfinished
children are stopped when their script ends except during handoff. See
`docs/guides/multi-agent.md`.

Standalone durable JavaScript workflows continue to run via `builtins: ["workflows"]`
(`run_workflow`, `get_workflow`, `stop_workflow`), `POST /v2/workflows`,
`POST /v2/agents/:idOrKey/workflows`, and Hosted MCP `run_workflow`. See
`docs/guides/workflows.md`.
