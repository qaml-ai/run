### Hosted MCP list_models answers one compact page; GET /v2/models gains filters and pages

Hosted MCP `list_models` now returns `{ defaultModel, total, nextCursor?, models }`: 30 models per page by default
(`limit` up to 100, `cursor` for the next page), each compact (`id`, `provider`, `modelId`, `reasoning`,
`contextWindow`, `cost: { input, output }`, `available`, `unavailableReason?`); `detail: true` returns the full
objects. New filters `query` (text the id must contain) and `reasoning` join `provider` and `available`. The whole list
had grown to 331 models and about 89 KB, more than an agent's tool output takes.

`GET /v2/models` takes the same filters as `q` and `reasoning`, `detail=false` for compact entries, and `limit` or
`cursor` for the page above. Without them it answers the whole array of full objects, as before.
