# Bill OpenRouter models at cost from OpenRouter

Platform-credit calls on `openrouter/*` models bill OpenRouter's reported cost (`usage.cost`, or `/api/v1/generation?id=` asynchronously for variable/cold models when omitted), falling back to live `/api/v1/models` estimates only when `usage.cost` is missing on a live-priced model, and record `costSource` (`"openrouter"` or `"estimate"`). The `*/15` cron warms the cached live table (6h refresh), and pre-run decision budget checks load live prices on demand or use a conservative ceiling (max live OpenRouter rate, floored at $30/$180 per 1M tokens) when unpriced/variable. Static OpenRouter prices are dropped while preserving catalog metadata; console, `GET /v2/models`, and `list_models` show **At cost via OpenRouter** (`https://openrouter.ai/models`).

Config changes: none.

