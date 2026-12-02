### Claude Managed Agents: the `session.updated` event

`POST /anthropic/v1/sessions/{id}` now emits `session.updated` when the update changed at least one field, as
Managed Agents does. The event carries only the fields that changed: `title`, `metadata` (the full bag after the
patch, left out when cleared to empty), `budget` (null when removed) and `agent` (the full session agent after a
tools or MCP server change). An update that changes nothing emits nothing. The event shows in
`GET /v1/sessions/{id}/events` and on the live stream, between the turns around it. An open stream gets it at once.
Details: `v2/docs/compat/anthropic-managed-agents.md` (Events and their ids).
