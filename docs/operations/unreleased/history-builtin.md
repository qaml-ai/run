### Every agent can search its own history

Agents now have three history tools: `history_search` (full-text, ranked, with snippets, positions, run ids and
dates), `history_read` (the messages around a position, or a run, verbatim) and `history_list` (runs and compactions
with dates and counts). They cover the whole conversation, including what compaction removed from the agent's
context. They are on for every agent, whatever its `builtins`, on the Claude and OpenAI facades too;
`history: { "enabled": false }` opts an agent out. Every turn stays verbatim; the index is the agent's own and is
built after each run, and for older history on first use. Compaction summaries end with a note saying the replaced
turns are searchable and naming some of them. On LongMemEval-S, with about 115K tokens of history compacted away,
agents answered 84% of 50 questions with the tools against 18% without (`azure/gpt-6-luna`), and 85% against 15% on
20 questions (`azure/gpt-6.1-terra`). See `docs/guides/tools.md` (History).

The tools reach each agent when its Durable Object picks up this release (within 24 hours). Setting `history`
explicitly on an agent whose object has not yet is `503 history_unconfirmed`.
