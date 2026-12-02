### Compatibility APIs: subagents, traces, thinking marker, image input and environment files

From the Dec 2 parity audit of the OpenAI Agents and Claude Managed Agents facades against the vendor APIs:

- **OpenAI subagents.** A session with `multi_agent.enabled` lists the children its agent delegated to as subagents
  (`GET /openai/v1/agents/sessions/{id}/subagents[/{id}]`), with their own items and turns (`subagent_id` set). The
  session's items show the delegation as `create_subagent_call`, `send_subagent_input_call`,
  `wait_for_subagents_call` and `agent_message`. These routes returned empty lists before.
- **OpenAI traces.** `GET /openai/v1/agents/sessions/{id}/traces` returns one OTLP JSON trace per finished turn: the
  turn, each model response, each tool call and each delegated child's run as spans (OpenTelemetry GenAI attributes).
- **OpenAI image input.** `input_image` with a data URL or an https URL works in a session's first input and in
  `agent.session.input.message`; it was a 400. Images are checked before anything is stored, attached to the turn,
  and shown again in the items. `file_id` images stay a 400.
- **OpenAI environment files.** Inline `environment.files` (`type: "inline"`) of a session are written into its
  workspace (`/workspace/…`) before its first turn. `file_id` files and files on stored environments are a 400 with
  the reason.
- **Claude thinking marker.** A model response that thinks gets a buffered `agent.thinking` event (no content) in the
  event list and stream, and with `event_deltas[]=agent.thinking` the stream sends its `event_start` while the model
  thinks, in Anthropic's order: `span.model_request_start`, `event_start`, `agent.thinking`, then the answer.
- **Runtime.** Agents emit an ephemeral `thinking_start` event (`{ contentIndex }`, no text) when a response's first
  thinking block appears in its live partial.

Docs: `v2/docs/compat/openai-agents.md` (Subagents and traces, Image input, Environment files) and
`v2/docs/compat/anthropic-managed-agents.md` (Previews).
