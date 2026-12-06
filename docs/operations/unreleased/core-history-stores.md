# Core history stores, cross-session FTS5 search tools, and OpenAI view

camelRun now exposes history stores as a first-class core primitive over each agent's existing SQLite FTS5 transcript index (`v2/worker/src/history-stores.ts`):

- Native v2 API under `/v2/history-stores` (`POST/GET /v2/history-stores`, `GET/PATCH/DELETE /v2/history-stores/:storeId`, agent attachment under `/v2/history-stores/:storeId/agents`, cross-session FTS5 search at `POST /v2/history-stores/:storeId/search`, and verbatim turn reads at `POST /v2/history-stores/:storeId/read`).
- Agent configuration and folded history tools: attach stores via `historyStores` on `PUT /v2/agents/:key` (`"hist_..."` or `{ storeId, access: "read_write" | "read_only" }`; `read_write` enrolls and searches, `read_only` searches without enrolling; removing a store or deleting an agent detaches membership automatically) and use the unified `history_search`, `history_read`, and `history_list` tools with `scope` (`"self" | "stores" | "all"`) and `storeId` (`v2/worker/src/pi/history-extension.ts`).
- OpenAI Agents API (`/openai/v1/agents/history_stores*` and `.sessions`, `openai` 7.70.0+) is implemented as a thin view over the same core history stores, including `{ type: "history", store_id }` tool binding and cross-session search in the agent loop.
