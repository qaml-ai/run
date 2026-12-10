# Agents as MCP servers

> **Retired v1 API.** This page documents the v1 API (`/v1`) and v1 SDKs, retired on 2026-11-21; production answers `410 V1_OPERATION_RETIRED`. For v2 see the [quickstart](../quickstart.md), [concepts](../concepts.md) and the [v2 API reference](../../v2/docs/API_V2.md).

Every agent is also an MCP server, at `https://run.camelai.com/v1/agents/<agent id>/mcp`
(Streamable HTTP). Connect Claude, Cursor or any MCP client to it, and the model
there can talk to your agent. It has one tool, `message`: it sends the agent a
message and returns the agent's reply. The agent's own tools stay its own.

Claude Code:

```sh
claude mcp add --transport http support https://run.camelai.com/v1/agents/client_…/mcp
# then /mcp in Claude Code to sign in; or skip signing in with a token from your environment:
claude mcp add --scope project --transport http support https://run.camelai.com/v1/agents/client_…/mcp \
  --header 'Authorization: Bearer ${SUPPORT_AGENT_TOKEN}'
```

The single quotes keep the variable as written, so the project's `.mcp.json`
names it and Claude Code reads its value from the environment. Never write a
token's value into an MCP config: they are often committed (see
[Keys stay out of MCP configs](../reference/cli.md#keys-stay-out-of-mcp-configs)).

Claude (claude.ai and the desktop app): Settings, Connectors, Add custom
connector, with the agent's URL. Cursor and other clients configured with JSON:

```json
{ "mcpServers": { "support": { "url": "https://run.camelai.com/v1/agents/client_…/mcp" } } }
```

- **One conversation.** A message joins the agent's history exactly as a prompt
  (`POST /v1/agents/:id/prompt`) does, next to messages from the API, the
  console and channels. There are no threads per caller; to give each caller a
  conversation of its own, give each an agent. Each message is a run, limited
  and billed as a prompt is.
- **Who may call it.** Whatever may prompt the agent: its own token (the
  `token` it was created with), an API token of its tenant, or an OAuth sign-in.
  A `401` names the agent's protected-resource metadata
  (`/.well-known/oauth-protected-resource/v1/agents/<id>/mcp`), so clients sign
  in [as with the hosted MCP server](../reference/cli.md#hosted-mcp-server).
  Other tenants' tokens get `404`.
- **The tool's description** names the agent and, when the agent is made from a
  [definition](definitions.md) with a `description`, says what it is for:
  `"description": "Answers questions about orders and refunds."` (1–1,000
  characters). Its system prompt is never shown.
- **Long turns.** A call lasts as long as the turn. It sends progress
  notifications as the agent works (its text as it streams, each tool it uses,
  and a heartbeat every 20 seconds), so clients that reset their timeout on
  progress keep waiting. A caller that goes away does not stop the turn.
- **Retries.** Pass `requestId`: sending the same text with the same id again is
  the same message, never sent twice, and the call returns its reply (waiting
  for it if it is still running). A call your client sends again in the same
  session is recognized without one.
- **A busy agent.** A message to an agent that is working queues behind its
  current turn, as a prompt does. Once 32 requests are open, the call fails:
  `The agent is busy: …`.
- **Human input.** When the turn [waits on a person](human-input.md) and the
  client supports elicitation, the question, approval, form or page comes up in
  the client, and the answer resumes the turn. Otherwise the call ends with a
  result listing what the agent waits on (`structuredContent.status` is
  `input_required`) and how to answer it; once answered, the same call again
  (same text and `requestId`) returns the reply. A new message instead sets the
  inputs aside.
- **Errors** (a failed run, a spend limit, a model error, a refused request)
  come back as tool errors carrying the runtime's message.

## Hosted MCP eval tools (v2)

The tenant Hosted MCP server (`https://run.camelai.com/mcp` and `/v2/mcp`) exposes camelRun v2 evals and offline A/B
tests with the same scope checks (`agent:read`, `agent:run`, and `agent:admin` when copying an agent) and code-grader
`env` redaction (`"***"`) as `/v2/evals`:

- `eval_set_upsert` (`PUT /v2/evals/sets/:slug`, `agent:run`): create or update a versioned eval set.
- `eval_set_get` (`GET /v2/evals/sets/:slug` or `GET /v2/evals/sets`, `agent:read`): read a set (`version?`, `limit?`, `cursor?`) or omit `slug` to list sets.
- `eval_run_start` (`POST /v2/evals/runs`, `agent:run`, plus `agent:admin` for `agent` variants): run 1–5 variants with a required `budget: { maxSpendUsd }`.
- `eval_run_get` (`GET /v2/evals/runs/:id`, `agent:read`): poll run status (`results: false` while running), read `summary`, `comparison`, and page `results` with `resultsLimit` / `resultsCursor`.
- `eval_runs_list` (`GET /v2/evals/runs`, `agent:read`): list runs newest first (`evalSet?`, `limit?`, `cursor?`).
- `eval_run_cancel` (`POST /v2/evals/runs/:id/cancel`, `agent:run`): cancel an active run while keeping finished trials.
- `eval_compare` (`POST /v2/evals/compare`, `agent:read`): compare one variant from each of two runs on the same eval set version (`limit?`, `cursor?` for disagreements).

All replies stay under 40 KB with cursors, `summary`, and `comparison` first, clipped excerpts/explanations, and
`truncated` pointing to the REST endpoints for full records. See [Evals and offline A/B tests](../../v2/docs/EVALS.md).

## Hosted MCP tools: memory stores, history stores, and dreams

On the v2 Hosted MCP endpoint (`https://run.camelai.com/mcp` and `/v2/mcp`), six resource-grouped tools mirror the 29 native `/v2/memory-stores`, `/v2/history-stores`, and `/v2/dreams` endpoints (including OAuth callers with `agents`/`mcp` grants):

| Tool | Actions | Required API Key Scope | Safety & Limits |
|---|---|---|---|
| `memory_stores_read` | `list_stores`, `get_store`, `list_memories`, `get_memory`, `list_versions`, `get_version` | `agent:read` or `repo:read` | `readOnlyHint: true`; `storeId` accepts `agent:<keyOrId>` |
| `memory_stores_write` | `create_store`, `update_store`, `archive_store`, `delete_store`, `create_memory`, `update_memory`, `delete_memory` | `agent:write` or `repo:write` | `destructiveHint: true`; `delete_store` and `delete_memory` require `confirm: true` |
| `history_stores_read` | `list`, `get`, `list_agents`, `search`, `read` | `agent:read` | `readOnlyHint: true`; `read` accepts `agentId` or `agentKey` |
| `history_stores_write` | `create`, `update`, `delete`, `attach_agent`, `detach_agent` | `agent:write` | `destructiveHint: true`; `delete` requires `confirm: true` |
| `dreams_read` | `list`, `get` | `agent:read` or `repo:read` | `readOnlyHint: true`; filter by `statuses`, `includeArchived`, or timestamps |
| `dreams_write` | `create`, `cancel`, `archive`, `trigger_agent` | `agent:run` or `agent:write` (`trigger_agent` requires `agent:run`) | `destructiveHint: true` |

All six tools return valid compact JSON capped at 40 KB (`nextCursor`, `total`, `truncated`, and `prefixes` appear before arrays/items). List calls default to metadata-only (`includeContent: false`), and oversized single-note or transcript reads clip cleanly at UTF-16 boundaries with a `truncated` explanation.

## Tenant Hosted MCP: repositories, swarms, and agent maintenance

The tenant Hosted MCP server (`/mcp` and `/v2/mcp`) exposes resource-grouped tools alongside the existing agent, file, and task tools:

- **`repos_read`** (`repo:read`, `readOnlyHint: true`): inspect camelFS repositories with `action`:
  - `get` — repository metadata and refs
  - `history` — paginated commit log (`ref`, `limit`, `cursor`)
  - `diff` — diff between refs/commits (`from`, `to?`, `path?`, `statOnly?`, `contextLines?`, `maxBytes?`)
  - `read_all` — cursor- and byte-bounded repository snapshot (`at?`, `path?`, `limit?`, `cursor?`, `maxBytes? <= 49152`)
  - `list_tokens` — repository token metadata only (never returns secret tokens; requires tenant API key with `repo:write`, denied for OAuth tokens). Minting and revoking repo tokens (`POST`/`DELETE /v2/repos/:repoId/tokens*`) remain REST/console-only.
- **`repos_write`** (`repo:write`, `destructiveHint: true`): mutate camelFS repositories with `action`:
  - `create`, `delete` (`confirm: true`), `fork` (`name?`, `sourceRef?`, `atCommit?`, `shallow?`), `refs` (create/update ref; `delete: true` requires `confirm: true`), `lease` (acquire/release ref lock), `restore` (`targetCommit`, `confirm: true`), `write_batch` (`puts`/`deletes`/`moves`/uploaded `blob` hashes), and `upload_blob` (`<= 1 MiB` inline; larger blobs stream via `PUT /v2/repos/:repoId/blobs/:hash`).
- **`swarms_read`** (`agent:read`, `readOnlyHint: true`): `list` swarms with optional `status`, `limit`, and `cursor`.
- **`swarms_write`** (`agent:run`, `destructiveHint: true`): `delete` a swarm permanently (`confirm: true`).
- **`agent_maintenance_read`** (`agent:read`, `readOnlyHint: true`): `list_runs` (paginated run window) and `get_deletion` (deletion status, including post-deletion `agt_*` ID lookups).
- **`agent_maintenance_write`** (`agent:run` / `agent:admin`, `destructiveHint: true`): `ensure_repo` (`agent:admin`), `compact` (`agent:run`), `reset_context` (`agent:run`, `confirm: true`), and `import_history` (`agent:admin`, `confirm: true`).

Existing Hosted MCP tools also accept optional parity parameters: `delete_agent` (`keepRepo`), `get_history` (`before`), `abort_agent` (`supersedeInputs`), and `fan_out` (`timeoutSeconds`).
