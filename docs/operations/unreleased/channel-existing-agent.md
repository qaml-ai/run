### A channel can answer as an agent you already have

A Telegram, Slack or email channel can now name an existing agent instead of a definition: `POST /v2/channels` (or
`PATCH`) with `agent: "<id or key>"` (#1388). Every conversation on the channel goes to that one agent, which keeps its
own instructions, tools, model, memory and files. The channel never re-applies a config to it and makes no agents of
its own. The agent gains only its channel binding (`send_channel_message`), shown as `channel` on
`GET /v2/agents/:idOrKey`. The channel object has `agent` (the agent's id).

- Owner-only channels, or allowlists confirmed with `access.sharedAgent: true` (see "A channel answering as an existing
  agent can let named people in"): everyone writing to the channel shares the agent's memory and files. `anyone` and
  `workspace` access are refused (`400 agent_needs_owner_only`).
- Not on `http` channels, and not with `definition` or `agentConfig`. One channel per agent (`409
  agent_on_another_channel`).
- A channel message that arrives while the agent is busy queues behind the other run. A run started from the API posts
  nothing to the channel unless it calls `send_channel_message`.
- Deleting the agent turns the channel off with `statusReason: "agent_deleted"`; nothing stands in for it.
- `PATCH { agent: null, definition }` goes back to a definition and takes the binding back.

Rollout: the field is new on the TenantDO (a guarded `agent_id` column), the ChannelDO and the AgentDO
(`bindChannel`). The Worker asks each of them before it stores `agent`, and answers `503 channel_agents_unavailable`
while one is still on older code (up to a day after a deploy), so an older ChannelDO never gets an agent-bound channel
and starts making agents from no definition.

The console doesn't offer this yet: its Add channel form and the agent page come in a later round.
