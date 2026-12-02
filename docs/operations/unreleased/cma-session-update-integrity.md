### Claude Managed Agents: session updates keep MCP credentials and past events, skill versions delete safely

- `POST /anthropic/v1/sessions/{id}` with `agent.tools` or `agent.mcp_servers` keeps the headers of an MCP server kept
  with the same name and URL. Before, it wrote back the masked `***` read of each header, so a header added through
  `/v2` (next to a vault's `Authorization`) stopped authenticating after a tools edit.
- The whole session update is validated before anything is written. Before, an update with an invalid `title`,
  `metadata` or `budget` answered 400 after it had already changed the native agent's tools.
- Events already in a session's transcript keep their type and shape after a tools update. Before, removing a custom
  tool turned its past `agent.custom_tool_use` and `user.custom_tool_result` into `agent.tool_use` and
  `agent.tool_result` under the same ids.
- `DELETE /anthropic/v1/skills/{id}/versions/{version}` checks that another version remains, deletes the version and
  moves `latest_version_id` in one transaction. Before, two concurrent deletes of a skill's two versions could both
  succeed and leave the skill with no version. For up to a day after the deploy, an account still on older code
  answers a version delete with `503` and changes nothing.

Details: `v2/docs/compat/anthropic-managed-agents.md` (Session-local tool and MCP updates, Skills).
