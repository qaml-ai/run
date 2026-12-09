# Structured output with tools and mid-stream runaway output guard

- Runs with `outputSchema` no longer send provider structured-output constraints (`response_format`, `text.format`, `responseSchema`) on turns that carry tools, preventing providers such as OpenRouter/DeepSeek from suppressing tool calls (e.g. `bash`).
- When tools are enabled and the agent's yielded answer does not already satisfy `outputSchema`, the core runs a tools-free finalization turn (with tool history flattened in the request copy and structured output enabled) so schema-valid JSON is still enforced without breaking providers that forbid tool history when `tools` is omitted.
- Added a provider-agnostic mid-stream runaway output guard in `v2/worker/src/pi/runaway-guard.ts` that aborts degenerate periodic repetition loops in `text_delta`/`thinking_delta` streams (without flagging repeated `toolcall_delta` payloads) and enforces explicit/catalog `maxTokens` ceilings without imposing a lower default cap, surfacing `runaway_output` without triggering transient provider retries.
- Config changes: none.
