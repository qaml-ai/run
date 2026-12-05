### OpenAI Agents: input items are `turn.item.added` only

The `/openai/v1/agents/sessions/:id/events` stream no longer sends `agent.session.turn.item.done` for input items: the
user's message, a function call's output, another agent's message and an approval result. Each is sent once, as
`agent.session.turn.item.added`. `item.done` now carries output items only (the assistant's messages, reasoning and
calls), as the `openai` SDK types it (`AgentOutputItem`), so a typed client no longer meets a `role: "user"` message
where its types promise an output item. A client that waited for `item.done` to see its own message should read
`item.added`.
