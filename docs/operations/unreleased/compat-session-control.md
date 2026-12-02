### Compatibility APIs: steering through a pending tool call, session tool updates, strict session updates

From the Dec 2 parity audit of camelRun's OpenAI Agents and Claude Managed Agents compatibility APIs:

- **OpenAI: steering while a function call is pending.** `agent.session.input.message` sent while the session is
  `requires_action` used to be a `400 session_requires_action`. It is now accepted (`202`), as at OpenAI. The message
  joins the waiting turn and is delivered after the tool result, in the same turn, and the function call stays
  pending. Steering messages no longer show as turns of their own; their items carry the turn they joined.
- **Claude: session-local tool and MCP updates.** `POST /v1/sessions/{id}` with `agent.tools` and/or
  `agent.mcp_servers` replaces them for that session only, from the next turn, as Managed Agents does. The session
  must be idle and must have no call waiting on a result or confirmation. Approval rules are recomputed. MCP hosts
  are re-checked against the session's networking. The session's network and workspace policy are re-sent and
  confirmed by the agent.
- **Unknown fields are refused on session update.** Claude answers `400 invalid_request_error`
  `Failed to parse request body: unknown field "<field>"`. OpenAI answers `400 unknown_parameter`
  `Unknown parameter: '<param>'.`, with `param` set, for top-level and `agent.*` parameters, `agent.instructions`
  included. Both match the vendors' responses. Before, unknown fields were ignored.
- Native `/v2`: `POST /v2/agents/:idOrKey/runs` with `whileRunning: "steer"` and `supersedeInputs: false` joins a run
  parked on a pending input instead of superseding it.
