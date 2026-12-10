### Memory stores, history stores, and dreams over Hosted MCP (`memory_stores_*`, `history_stores_*`, `dreams_*`)

Hosted MCP (`/mcp` and `/v2/mcp`) now exposes six resource-grouped tools covering all 29 native REST routes for memory stores (`/v2/memory-stores*`), history stores (`/v2/history-stores*`), and dreams (`/v2/dreams*`, `/v2/agents/:idOrKey/dream`), for both tenant API keys and OAuth connections:

- **`memory_stores_read`** (`list_stores`, `get_store`, `list_memories`, `get_memory`, `list_versions`, `get_version`) and **`memory_stores_write`** (`create_store`, `update_store`, `archive_store`, `delete_store`, `create_memory`, `update_memory`, `delete_memory`): supports `agent:<agentKeyOrId>` store aliases, path prefix and `depth` filtering, optimistic concurrency (`expectedRevision`, `expectedSha256`), and version history (`agent:read`/`repo:read` for reads, `agent:write`/`repo:write` for writes).
- **`history_stores_read`** (`list`, `get`, `list_agents`, `search`, `read`) and **`history_stores_write`** (`create`, `update`, `delete`, `attach_agent`, `detach_agent`): supports cross-session FTS5 search, verbatim transcript reading (`agentId` or `agentKey`), and store/member lifecycle (`agent:read` for reads, `agent:write` for writes).
- **`dreams_read`** (`list`, `get`) and **`dreams_write`** (`create`, `cancel`, `archive`, `trigger_agent`): supports creating/cancelling/archiving dream jobs (`agent:run` or `agent:write`) and triggering synchronous agent dreaming (`agent:run` for API keys, matching REST `POST /v2/agents/:idOrKey/dream`).
- **Destructive action guards & bounded JSON replies**: `delete_store`, `delete_memory`, and `history_stores_write` `delete` require `confirm: true`. All six tools share Response-free core handlers with REST (extracted in `v2/worker/src/memory-stores.ts`, `v2/worker/src/history-stores.ts`, and `v2/worker/src/dreams.ts`) and return valid compact JSON capped at 40 KB with pagination metadata before arrays.

See `docs/guides/mcp-server.md` and `v2/worker/src/hosted-mcp-memory.ts`.

#### Config changes

None.
