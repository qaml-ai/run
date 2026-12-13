### Empty assistant turns

A model that stops after thinking without an answer or a tool call now fails the run with
`model_error`. A quiet stop after successful tools preserves the latest answer across
tool rounds or the completed action. Only explicit provider tags identify commentary. A tool call cut off by the output limit fails
without executing. Agents can still continue twice when thinking exhausts the output limit before any text
or tool call. Stateless runs report the failure immediately. Gemini 2.5 requests leave
room for an answer when the thinking budget would fill the reply.

OpenAI Responses failures retain the provider's reported token usage, including reasoning.
OpenRouter image retries and outcome grading account for each attempt. Failed memory consolidation and
interrupted compaction also settle provider charges, including pending generation lookups.
Spend limits count estimated generation costs until OpenRouter confirms the charge.
