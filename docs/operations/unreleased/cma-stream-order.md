### Managed Agents streams send every tool call before the stop that names it

The Claude Managed Agents event stream (`/anthropic/v1/sessions/:id/events/stream`) could send `session.status_idle` with `requires_action` without the `agent.custom_tool_use` it named, when the model called a tool again right after a tool result: the stream read the run's pending inputs and the session's history at the same time, and could see the pending input before the tool call. A client then had to page the event list to find the call. The stream now reads runs before history, as the event list does, and holds a stop until the events it names have been sent, so it always matches the event list, in the same order.

The OpenAI Agents API (`/openai/v1`) session stream sends `agent.session.idle` (and `requires_action`) as soon as it knows the status, before it records the ended turn's cost in the session.
