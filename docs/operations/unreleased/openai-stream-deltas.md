### OpenAI Agents streams always stream the answer's text

On `GET /openai/v1/agents/sessions/{id}/events` (and `POST /agents/sessions` with `stream: true`), an assistant
message now always streams its text as `agent.session.turn.output_text.delta` (with `content_part.added`) before its
`output_text.done` and `item.done`. Before, when the stream's history read got to the answer before the agent's live
text delta did, the message went out whole (`item.added` and `item.done` only) and the late delta was dropped. That
happens most on short answers, whose only delta is sent as the answer commits: on production on 2026-12-07, 14 of 30
`GET …/events` + `POST …/events` re-wakes of idle sessions had no `output_text.delta`. When some deltas came first,
the text they had not brought yet now goes out as one more delta, so a message's deltas always add up to its text.
