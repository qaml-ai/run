# Bill OpenRouter models at cost from OpenRouter

Platform-credit calls on `openrouter/*` models bill OpenRouter's reported cost (`usage.cost`, or `/api/v1/generation?id=` asynchronously when omitted) and record `costSource` as `"openrouter"` on the charge. The `*/15` cron warms the cached live table (6h refresh), and pre-run decision budget checks load live prices on demand or use a conservative ceiling (the highest live rate, subject to a minimum) when unpriced/variable. Static OpenRouter prices are dropped while preserving catalog metadata; console, `GET /v2/models`, and `list_models` show **At cost via OpenRouter** (see [OpenRouter pricing](https://openrouter.ai/models)).

Config changes: none.

