### OpenAI Agents compatibility: subagents in the session stream

The OpenAI Agents facade's session stream (`GET /openai/v1/agents/sessions/{id}/events`, and session create with
`stream: true`) now carries what a session's subagents do:

- **`agent.session.subagent.created`** when the session agent delegates to a new child, with the subagent as
  `GET …/subagents/{id}` shows it, after the `create_subagent_call` item that made it.
- **Subagent turns.** Each child run is streamed as a turn with `subagent_id` set: `turn.created`, `turn.in_progress`,
  its items, content parts and text deltas, and `turn.completed|failed|cancelled`. A message steered into a child's
  running turn stays an item of that turn, with no turn events of its own.
- **Order.** The session agent's items and its subagents' events go out in time order, so a subagent's turn ends
  before the `agent_message` that carries its answer back.
- **SDK helpers unaffected.** `sessions.stream` and `finalResult()` still end on the root turn (`subagent_id: null`).
- **Fix.** A text delta that reaches the stream after the history already showed its message no longer opens a second,
  phantom message; and a steering run's deltas belong to the turn it joined.

`agent.session.subagent.active` and `agent.session.subagent.closed` are not emitted: a camelRun child is never closed.
Docs: "Subagents in the stream" in `v2/docs/compat/openai-agents.md`.
