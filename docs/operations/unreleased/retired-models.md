### Retired models and saved preferences

The API, CLI, hosted MCP and Console omit retired models from available choices. Use
`GET /v2/models?include=unavailable` to see their prices, retirement dates and replacements.
A new request naming a retired chat model fails with `400 model_retired`. This also covers
fallbacks and custom provider aliases. Retired OpenAI image models are refused even with your own key.

New work using a preference saved before retirement uses the replacement on the same provider.
For example, OpenAI GPT-5 nano moves to `openai/gpt-6-luna` and Gemini 2.5 Flash moves to
`gemini/gemini-3.5-flash-lite`. The replacement requires an eligible key and uses its own price.
Past runs, receipts and historical prices keep the original model. See `docs/guides/models-and-keys.md`
for the provider-specific changes and January 2027 deadlines.
