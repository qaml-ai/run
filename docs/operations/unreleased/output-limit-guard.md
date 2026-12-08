### Runs no longer complete empty when the model hits its output limit

A model response that stops at its output token limit (`max_tokens`) with no text and no tool call, such as Claude
Sonnet 5.5 at effort `max` spending all 128k output tokens thinking, used to end the run `completed` with an empty
answer. The run now continues instead: camelRun asks the model to keep its reasoning brief and act, at thinking level
`medium` at most for that request, up to 2 times per run (event `output_limit_continued`). If the model still stops at
the limit with nothing to show, the run fails with error code `max_output_tokens` (Managed Agents:
`session.error` `model_request_failed_error`, then `retries_exhausted`; OpenAI Agents: turn error `max_output_tokens`).

The OpenAI Agents facade now passes `reasoning.effort: "max"` through instead of sending `xhigh`.
