# Bill OpenRouter models at cost from OpenRouter

Platform-credit calls on `openrouter/*` models bill OpenRouter's reported cost (`usage.cost`, or `/api/v1/generation?id=` when omitted), falling back to live `/api/v1/models` estimates (refreshed on the `*/15` cron) only when missing, and record `costSource` (`"openrouter"` or `"estimate"`). Static OpenRouter prices are dropped while preserving catalog metadata; console, `GET /v2/models`, and `list_models` show **At cost via OpenRouter** (`https://openrouter.ai/models`).

Config changes: none.

