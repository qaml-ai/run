# Moving from v2 to v3

You can migrate one integration at a time. Both APIs use the same tenant, history,
files, billing and keys. Keep calling v2 until you change how the client addresses
agents and sessions. A simple path prefix replacement would target the wrong objects.

| v2 | v3 |
| --- | --- |
| Definition at `/v2/definitions/{slug}` | Agent at `/v3/agents/{idOrSlug}` |
| Agent at `/v2/agents/{idOrKey}` | Session at `/v3/sessions/{idOrKey}` |
| `PUT /v2/definitions/help` | `POST /v3/agents` with `slug: "help"` to create. Use `PUT` to replace or `PATCH` to edit the agent. |
| `PUT /v2/agents/ticket-41` with `definition: "help"` | `POST /v3/sessions` with `{"key":"ticket-41","agent":"help"}` to create |
| `POST /v2/agents/ticket-41/runs` | `POST /v3/sessions/ticket-41/runs` or `/messages` |
| Run's `agentId` | `sessionId` with the same `agt_` ID |
| Agent's `definition` or run's `definitionSlug` | Session or run's `agent` (slug), `agentId` (stable ID) and `agentName` (display name) |
| Indexed run's `runId` | `id` and `runId` carry the same value |
| Run filters `agent` and `definitionSlug` | `session` and `agent`, respectively. Use `agentId` for one exact agent. |
| `agentMs` and `agentTimeUsd` | `activeMs` and `activeTimeUsd` |
| `agentToken` | `sessionToken` with the same `agt_tok_` format and permissions |
| `definition_not_found` / `agent_not_found` | `agent_not_found` / `session_not_found` |
| MCP `/mcp` or `/v2/mcp` | Separate `/v3/mcp` catalog. Refresh tool discovery. Old `get_agent` becomes `get_session`. |

1. Read the agent by slug, then store its `agent_` ID. Changing the name preserves
   both identifiers. Reuse of a deleted slug creates a different agent.
2. Keep using existing session keys and IDs. Sessions created before stable agent
   IDs remain unassigned. A slug can be reused, so v3 keeps the recorded slug in
   `agent` and leaves `agentId`, `agentName` and `agentRevision` null. Legacy
   inline sessions also have `agent: null`. Find these sessions with
   `GET /v3/sessions?agent=unassigned`. Only new inline v3 sessions create an
   Untitled agent.
3. Send prompts to the session. Check the run's `status` for success or failure.
   Use session `state` for current work and filter lists with `?state=waiting`
   to find sessions that need an answer. Session detail keeps the runtime
   `status` field (`running` or `idle`) where available.

Channel and hosted MCP conversations remain visible by default. Legacy forks
with custom keys can also appear because v2 recorded no way to distinguish them
from ordinary sessions. Use `includeSystem=true` to see forks with generated
keys and other recognized system sessions.

Existing tool identity JWT claims (`agent`, `definition`, `client_id`),
`X-CamelRun-Agent`, scope names, workflow and codemode builtins retain their
existing meaning. Anthropic, OpenAI and AgentCore contracts stay unchanged.
See the [v3 reference](README.md) for pagination, permissions and every MCP tool.
