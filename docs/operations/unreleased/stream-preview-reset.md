### Stream previews follow retried answers

After a reconnect or a model retry, the CLI, SDKs, hosted MCP and channels replace provisional text when the
agent sends `text_reset`. The TypeScript and Python SDKs expose the current preview as `stream.text`.
OpenAI and Managed Agents streams suppress repeated characters. If a retry changes the answer, use the final
`output_text.done` or `agent.message` for that message ID. Cancellation stops late text frames.

A missed first webhook attempt can be retried after 15 seconds. Later attempts keep their existing retry schedule.
