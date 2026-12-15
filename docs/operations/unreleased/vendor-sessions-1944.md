### Managed Agents async tools and OpenAI session expiration

Set `async_tools` to `{"type":"enabled"}` on a Managed Agents session or deployment to let the agent
continue while the client runs a custom tool. The result starts a follow-up turn. The default is disabled.
Changes to a deployment apply to future sessions. Builtins, MCP calls and permission checks still block.

OpenAI Agents sessions accept `expires_after` on create and update. For example,
`{"anchor":"last_active_at","minutes":15}` expires the session after 15 idle minutes. Send `null` to clear
the timeout. Expired sessions leave the list, return 404 and send `agent.session.expired` to open streams.
