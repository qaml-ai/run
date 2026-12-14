### Models

- DeepSeek V4.1-Flash-1214 is available as `openrouter/deepseek/deepseek-v4.1-flash-1214` or `camelrun/deepseek-flash`.
  It accepts text and images, supports optional reasoning and has a 1,048,576-token context with up to 393,216
  output tokens. Search by alias in the console, `GET /v2/models` and hosted MCP `list_models`.
- OpenRouter estimates now follow UTC price windows. For 1214, input, output and cache reads cost an estimated
  $0.15, $0.60 and $0.003 per million tokens. Those rates double weekdays from 01:00 to 04:00 and 06:00 to 10:00
  UTC, excluding the end times. Charges still come from OpenRouter's reported cost or generation record.

Config changes: none.
