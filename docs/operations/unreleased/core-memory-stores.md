# Core memory stores, native API, agent tools, and OpenAI view

camelRun now exposes memory stores as a first-class core primitive (TenantDO metadata + per-store camelFS repository, branch-lease serialized writes, SHA-256 and monotonic integer revisions) shared across all surfaces:

- Native v2 API under `/v2/memory-stores` (`POST/GET /v2/memory-stores`, `GET/PATCH/DELETE /v2/memory-stores/:storeId`, `POST /v2/memory-stores/:storeId/archive`, memory CRUD under `/v2/memory-stores/:storeId/memories`, and version history under `/v2/memory-stores/:storeId/versions`).
- Agent configuration and loop tools: attach stores to an agent via `memoryStores` on `PUT /v2/agents/:key` (`read_write` or `read_only`) to give the agent native `memory_list`, `memory_read`, `memory_write`, and `memory_delete` tools (`v2/worker/src/pi/memory-extension.ts`).
- Claude Managed Agents (`/anthropic/v1/memory_stores*`) is now a thin adapter over `v2/worker/src/memory-stores.ts` with zero storage migration and full backward compatibility; CMA sessions with `memory_store` resources also receive the direct `memory_list`, `memory_read`, `memory_write`, and `memory_delete` tools alongside `/mnt/memory/<slug>/` workspace mounts, honoring `read_only` / `read_write` access.
- OpenAI Agents API (`/openai/v1/agents/memory_stores*` and `.notes`, `openai` 7.70.0+) is implemented as a thin view over the same core memory stores, including `{ type: "memory", store_id }` tool binding on sessions.
