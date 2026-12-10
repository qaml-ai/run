### Workers: async client tools (behind `asyncTools`)

An agent with `asyncTools: { "enabled": true }` (`PUT /v2/agents/:key`, off by default) runs its client custom tools
(`client: true`, no `url`) asynchronously: the call answers the model at once that it is running, and the client posts
the result later with `POST /v2/agents/:idOrKey/inputs/:toolCallId`. The model reads it as a message, in a queued run of
its own with the calling run's actor and key scope, on any model. A new message cancels nothing; an abort, a
context reset or removing the tool closes open calls. With the flag off nothing changes. The Managed Agents
`async_tools` option comes in a later release.

#### Config changes

None. Durable Object storage: agents gain the `async_tool_calls` table (created empty; an older release ignores it).
