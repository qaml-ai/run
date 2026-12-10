### Hosted MCP: camelFS repository lifecycle/VCS, swarm list/delete, and agent maintenance tools

The tenant Hosted MCP server (`/mcp` and `/v2/mcp`) now exposes resource-grouped tools for camelFS repository management, swarm lifecycle management, and agent maintenance, backed by shared Response-free core functions used identically by REST:

- **camelFS repositories** (`repos_read` and `repos_write` in `v2/worker/src/hosted-mcp-repos.ts`, backed by `v2/worker/src/camelfs/repo-ops.ts`):
  - `repos_read`: `get` (`GET /v2/repos/:repoId`), `history` (`GET /v2/repos/:repoId/history`), `diff` (`GET /v2/repos/:repoId/diff`), `read_all` (cursor- and byte-bounded <= 48 KB variant of `GET /v2/repos/:repoId/read-all`), and `list_tokens` (metadata-only `GET /v2/repos/:repoId/tokens`, requires tenant API key with `repo:write` and rejects OAuth). Minting and revoking repo tokens (`POST`/`DELETE /v2/repos/:repoId/tokens*`) remain REST/console-only.
  - `repos_write`: `create`, `delete` (`confirm: true`), `fork`, `refs` (`delete: true` requires `confirm: true`), `lease`, `restore` (`confirm: true`), `write_batch`, and `upload_blob` (<= 1 MiB inline; larger blobs use `PUT /v2/repos/:repoId/blobs/:hash`).
- **Swarms** (`swarms_read` and `swarms_write`, backed by `listSwarmsFor` and `deleteSwarmFor` in `v2/worker/src/swarm/service.ts`):
  - `swarms_read` lists swarms (`GET /v2/swarms`) with cursor pagination.
  - `swarms_write` cancels and deletes a swarm (`DELETE /v2/swarms/:swarmId`, requires `confirm: true`).
  - `fan_out` now exposes `timeoutSeconds` in its schema.
- **Agent maintenance** (`agent_maintenance_read` and `agent_maintenance_write`, backed by `readAgentDeletionForTenant` in `v2/worker/src/agent-deletion.ts` and `normalizeImportHistoryInput` in `v2/worker/src/agent/import-history-input.ts`):
  - `agent_maintenance_read`: `list_runs` (`GET /v2/agents/:idOrKey/runs`) and `get_deletion` (`GET /v2/agents/:idOrKey/deletion`, supporting `agt_*` IDs after deletion).
  - `agent_maintenance_write`: `ensure_repo` (`PUT /v2/agents/:idOrKey/repo`), `compact` (`POST /v2/agents/:idOrKey/compact`), `reset_context` (`POST /v2/agents/:idOrKey/reset-context`, requires `confirm: true`), and `import_history` (`POST /v2/agents/:idOrKey/import-history`, requires `confirm: true`).
- **Existing tool parity**:
  - Added optional `keepRepo` on `delete_agent`, `before` on `get_history`, and `supersedeInputs` on `abort_agent`.

See `docs/guides/mcp-server.md`.

#### Config changes

No new environment variable, secret, or binding.
