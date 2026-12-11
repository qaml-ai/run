### Empty assistant turns

A model that stops after thinking without an answer or a tool call now fails the run with
`model_error`. A tool call cut off by the output limit also fails without executing.
Agents can still continue twice when thinking exhausts the output limit before any text
or tool call. Stateless runs report the failure immediately. Gemini 2.5 requests leave
room for an answer when the thinking budget would fill the reply.

OpenAI Responses failures retain the provider's reported token usage, including reasoning.
