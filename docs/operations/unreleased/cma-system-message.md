### Claude Managed Agents: `system.message` events

`POST /anthropic/v1/sessions/{id}/events` now takes `system.message` events (1 to 1,000 text items), which were a
400 before. The text gives the agent system-level context for its turn and every later one; the session's
`agent.system` does not change. As at Managed Agents, a Claude model that does not take mid-conversation system
messages is refused with `model_does_not_support_mid_conversation_system`, a system message sent while a tool call
waits must follow the tool result or confirmation in the same request, and `initial_events` on session create does
not take it (session create now refuses every `initial_events` type but `user.message` and `user.define_outcome`
before the session exists). camelRun adds each system message to the end of the session agent's instructions; mid-session the model gets
the change as a system turn at its next request, and the cached system prompt is kept. The event is listed and streamed among the
turns. Imported sessions keep their system messages the same way. Details:
[`v2/docs/compat/anthropic-managed-agents.md`](../../v2/docs/compat/anthropic-managed-agents.md) (System messages).
