# Core history stores, cross-session FTS5 search tools, and OpenAI view

camelRun now exposes history stores as a first-class core primitive over each agent's existing SQLite FTS5 transcript index (`v2/worker/src/history-stores.ts`):

- Native v2 API under `/v2/history-stores` (`POST/GET /v2/history-stores`, `GET/PATCH/DELETE /v2/history-stores/:storeId`, agent attachment under `/v2/history-stores/:storeId/agents`, cross-session FTS5 search at `POST /v2/history-stores/:storeId/search`, and verbatim turn reads at `POST /v2/history-stores/:storeId/read`).
- Agent configuration and loop tools: attach stores via `historyStores` on `PUT /v2/agents/:key` to give the agent native `history_store_search` and `history_store_read` tools across all agents/sessions in those stores (`v2/worker/src/pi/history-store-extension.ts`).
- OpenAI Agents API (`/openai/v1/agents/history_stores*` and `.sessions`, `openai` 7.70.0+) is implemented as a thin view over the same core history stores, including `{ type: "history", store_id }` tool binding and cross-session search in the agent loop.
