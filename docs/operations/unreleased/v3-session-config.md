Change an existing session's instructions, custom tools, MCP servers and builtin settings with
`PATCH /v3/sessions/{session}/config`, hosted MCP `update_session_config` or
`camelrun v3 sessions config`. Omitted fields and conversation history stay intact.
Send an empty list to clear custom tools or MCP servers. The TypeScript and Python SDKs
expose `sessions.updateConfig` and `update_session_config`.
