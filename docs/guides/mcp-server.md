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

## Tenant run history

With a tenant key, pass `actor` (1–200 characters) to `send_message` or `start_agent` to attribute the run
to an end user. Use a stable, opaque ID. Link aliases when one person uses multiple channels.

These read-only tools use the authenticated tenant. API keys require `agent:read`. Check `countName`
and `scope` to see what was counted. Check `cut` and `coverage` for omitted results, data start,
freshness, sampling and pending costs. Replies fit 40,000 bytes. Use the `consoleUrl` on a run or
issue to inspect it.

- `query_runs({ agent, status, model, errorCode, errorLayer, errorCategory, tool, configHash, definitionSlug, since, until, limit, cursor })`
  lists run metadata newest first, including `failedTools`, normalized `error`, `actor`, `userId`, `goals` and the agent's `consoleUrl`.
  Filter by `actor`, `userId` (includes aliases), `userFirstSeenSince`, `userFirstSeenUntil`, `goal` or `goalHit`.
  A goal slug alone selects hits. Add `goalHit: false` for misses. All arguments are optional. Pass `nextCursor` as `cursor` until it is null.
  The recorded key still finds a deleted agent unless reused by a live agent (query `agentId` for archived runs). Prompts and tool payloads are excluded.
- `summarize_runs({ groupBy, days, limit })` accepts the same filters except `cursor`. Group by `model` (default),
  `agent`, `configHash`, `errorCode`, `actor`, `userId` or UTC `day` to compare failures, costs, token use and latency percentiles.
  Use `days` (1–365, default 30) or explicit bounds. Narrow the window if `truncated` is true; `scannedRows` and
  `scannedWindow` report how much of `window` the 20,000-row scan cap covered (and the reply can omit groups to fit).
- `query_issues({ layer, category, tool, model, agentId, actor, userId, recovered, since, until, limit, offset })`
  groups Iceberg errors by normalized cause and tool. A run can contain multiple errors and still
  complete. Compare `failedRunCount` with `recoveredCount` and inspect `exampleRuns`.
- `query_sql({ sql, limit })` runs a single `SELECT` over terminal `runs`, `calls`, `errors`,
  `admission_events`, `outcomes` (goal hits) and `events` in Iceberg (default 100 rows, maximum 1,000).
  Set `schemaVersion` to `"v3"` for `session_id`, `agent` and `session_ms`. The default is `"v2"`.
  SQL returns the raw `actor` and the linked `user_id` at write time. Check `coverage` for each query.
  With a join, `SELECT *` returns keys like `runs.status` or `r.status` for `runs AS r`.
  See [Analytics SQL](../../v2/docs/ANALYTICS_SQL.md) for columns and example queries.

For example, use `summarize_runs({ groupBy: "configHash", agent: "support", days: 7 })` to compare revisions,
then pass a hash and `status: "failed,cancelled"` to `query_runs`. Both tools accept ISO dates or epoch
milliseconds for inclusive `since` and `until`. The default limit is 50 and the maximum is 200.

To rank failed tool calls, count them in the database. Each retry is a separate call.

```js
query_sql({
  sql: "SELECT tool_name, COUNT(*) AS failures FROM calls WHERE call_kind = 'tool' AND ok = FALSE GROUP BY 1 ORDER BY failures DESC",
  limit: 10
})
```

OAuth sessions see the same spend as console members in their tenant. Read `costUsd` on each run
in `query_runs`. Use `summarize_runs({ groupBy: "userId", days: 7 })` for spend by user or group by
`model`. For spend by definition or tool, use `query_sql` to sum `runs.cost_usd` by `definition_slug`
or `calls.cost_usd` by `tool_name` with `call_kind = 'tool'`. Check `coverage.costs` for pending charges.

OAuth sessions cannot call `get_billing`, read the ledger, invoices or payment methods, or buy credits.

For conversion, call `summarize_runs({ goal: "paid", groupBy: "agent", days: 7 })`. Leave out `goalHit`
to include eligible misses. Each group's `conversion` reports run and user rates and hits by source.
`scope` shows the applied filters and window. Summary `counts` includes matched runs, distinct users and goal hits.

## End users, goals and customer events

Reads require `agent:read`. OAuth clients can read goals and list events. User tools and all writes below
require a tenant key. Writes need `agent:write` or `agent:admin`.

- `users_read({ action: "list", goal: "paid", goalHit: true })` lists converted users. Filter by first or last
  observation with `firstSeenSince`, `firstSeenUntil`, `lastSeenSince`, `lastSeenUntil`. Use `action: "get"`
  with `userId` for aliases and counts.
- `users_write({ action: "link", userId: "u42", aliases: ["web-42", "chat-7"] })` groups actors.
  Use `unlink` with one `alias` or `purge` with `userId` and `confirm: true` to delete the user's tenant
  observability data. Agent histories, billing records and exported analytics remain.
- `goals_read({ action: "list" })` accepts `agent` and `enabled`. Use `action: "get"` with a `slug` for one goal.
- `goals_write({ action: "set", slug: "paid", matcher: { kind: "customer_event", event: "paid" } })`
  creates or replaces a goal. Other matcher kinds are `run_status`, `tool_call` and `rubric_outcome`.
  Use `action: "delete"` with the slug to remove the definition.
- `events_record({ name: "paid", actor: "web-42", dedupeId: "order-9" })` records an event and returns
  matching goal hits. Reuse `dedupeId` on retries. Optional fields are `agent`, `runId`, `timestamp`
  (epoch milliseconds) and `properties`. Keep sensitive data out of properties.
- `events_list({ userId: "u42" })` lists recent events. Other filters are `name`, `actor`, `agent`, `runId`,
  `since` and `until`. Both user and event lists accept `limit` and `cursor`.

## Delegate runs on Hosted MCP (v2)

`get_run({ agent: "tour", runId, include: "children" })` returns a snapshot of child runs with their
`agentId`, `agentKey`, `runId` and `status`. Pass `nextChildOffset` as `childOffset` for another page.
The reply includes each child's `costUsd`, the parent's `costUsd` and `treeCostUsd` for the parent
and all pages combined.

## Per-response usage on Hosted MCP (v2)

Call `get_run({ agent: "support", runId, include: "responses" })` or
`task_status({ taskId, include: "responses" })` with a `run:` handle. API keys need `agent:read`.
Each entry in `responses` shows the provider, model, BYOK flag, token counts (including cache and reasoning),
and USD cost. `totals.reconciles` checks the whole run against `usage`, including sandbox, agent time and tool costs.
Older runs without this data return `null` for both `responses` and `totals`.

If the reply has `nextResponseOffset`, repeat the call with that value as `responseOffset`.
The event `cursor` is independent. Count `totals` only once across pages.

For a `swarm:` handle, `task_status` reports `progress.costUsd`. Pass `cursor` to see costs for
newly settled items in `newItems`. Progress notifications also show the running cost.

## Hosted MCP eval tools (v2)

The tenant Hosted MCP server (`https://run.camelai.com/mcp` and `/v2/mcp`) exposes camelRun v2 evals and offline A/B
tests with the same scope checks (`agent:read`, `agent:run`, and `agent:admin` when copying an agent) and code-grader
`env` redaction (`"***"`) as `/v2/evals`:

- `eval_suggestions` with `action: "work_breakdown"` plans parallel edits for a proposed change. Pass `target` (agent or definitionSlug), variant `patch`, `evalSet`, `version`, optional change `id` and optional `caseIds`. Follow `nextCursor` with `cursor`. Requires `agent:read`. No work is dispatched.
- `experiments` controls [live A/B experiments](experiments.md). Save a draft with `save` and Test
  with `test`. For Go live (`go_live`), Apply (`apply`) and Undo (`undo`), call `get`, confirm the patch
  and audience with the user and pass `confirmation` as `confirm`. Use `stop` to end live assignment.
- `improvements` suggests config changes with `{"action":"generate","agent":"support"}` or
  `definitionSlug`. Use `list` and `get` to review evidence. With `id` and `revision`, choose
  `save` with a replacement `patch`, `dismiss` or `test` with `evalSet` and `budget.maxSpendUsd`.
  Tests can invoke live tools. Poll `get` for the ranking and live A/B draft. Before Apply or Undo,
  confirm the patch and audience. Use `apply` or `undo` with the current revision, matching
  `evalRunId` and the latest `confirmation` as `confirm`.
  See [scopes and examples](../../v2/docs/EVALS.md#improve-an-agent-or-definition).
- `eval_suggestions` drafts cases from live traffic. Call with `{"action":"generate","agent":"support"}` or
  substitute `definitionSlug` for `agent`. Scans include declared goal hits and misses. Optionally add a
  free-text `goal` as a proposed rubric. Use `list` then `get` with `id` to review
  evidence and untrusted case text. For `edit`, `dismiss` or `accept`, include `id` and `revision`. Edit with a
  complete `case` to change `source.turn` or `graders`. Check `summary` for the replay source and graders.
  Accept appends to `defaultSlug` unless you specify `slug`. Optional `expectedVersion` pins the version
  (0 requires a new set). The `save` action is an alias for `accept`. Reads need `agent:read` and writes
  also need `agent:run`. No action runs a model or changes an agent. Test the returned set version
  separately with `eval_run_start`.
- `eval_set_upsert` (`PUT /v2/evals/sets/:slug`, `agent:run`): Save a versioned eval set. Optional `expectedVersion` rejects stale edits.
- `eval_set_delete` deletes a set by `slug` with `agent:run` and preserves past runs.
- `eval_set_get` (`GET /v2/evals/sets/:slug` or `GET /v2/evals/sets`, `agent:read`): read a set (`version?`, `limit?`, `cursor?`) or omit `slug` to list sets.
- `eval_run_start` (`POST /v2/evals/runs`, `agent:run`, plus `agent:admin` for `agent` variants): Test 1–5 variants with a required `budget: { maxSpendUsd }`.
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
  - `list_tokens` — repository token metadata only (never returns secret tokens; requires tenant API key with `repo:write`, denied for OAuth tokens). Minting and revoking repo tokens (`POST`/`DELETE /v2/repos/:repoId/tokens*`) require an admin API key via `admin_keys_write` (see Admin tools below).
- **`repos_write`** (`repo:write`, `destructiveHint: true`): mutate camelFS repositories with `action`:
  - `create`, `delete` (`confirm: true`), `fork` (`name?`, `sourceRef?`, `atCommit?`, `shallow?`), `refs` (create/update ref; `delete: true` requires `confirm: true`), `lease` (acquire/release ref lock), `restore` (`targetCommit`, `confirm: true`), `write_batch` (`puts`/`deletes`/`moves`/uploaded `blob` hashes), and `upload_blob` (`<= 1 MiB` inline; larger blobs stream via `PUT /v2/repos/:repoId/blobs/:hash`).
- **`swarms_read`** (`agent:read`, `readOnlyHint: true`): `list` swarms with optional `status`, `limit`, and `cursor`.
- **`swarms_write`** (`agent:run`, `destructiveHint: true`): `delete` a swarm permanently (`confirm: true`).
- **`agent_maintenance_read`** (`agent:read`, `readOnlyHint: true`): `list_runs` (paginated run window) and `get_deletion` (deletion status, including post-deletion `agt_*` ID lookups).
- **`agent_maintenance_write`** (`agent:run` / `agent:admin`, `destructiveHint: true`): `ensure_repo` (`agent:admin`), `compact` (`agent:run`), `reset_context` (`agent:run`, `confirm: true`), and `import_history` (`agent:admin`, `confirm: true`).

Existing Hosted MCP tools also accept optional parity parameters: `delete_agent` (`keepRepo`), `get_history` (`before`), `abort_agent` (`supersedeInputs`), `fan_out` (`repo`, `timeoutSeconds`), and `task_item` (`includeDiff`, `diffMaxBytes`, bounded to 40 KB valid JSON; `repo:read` required for repository swarms and item diffs). Local folders can be pushed and pulled with `camelrun repo push|diff|apply|pull` (`packages/cli`).

## Credentials and vaults

Connect to `/mcp` or `/v2/mcp` with `agents` or `mcp` and request `credential:read` for metadata or
`credential:write` for metadata and changes. A team admin must check the credential box on the consent
page. Existing grants keep their permissions on refresh. Reconnect and approve the additional scope to
see the tools in `tools/list`. Agent tokens and per-agent connections cannot manage credentials.

For multiple teams, select only teams you administer when enabling credential access. Pass the
`teamId` from `list_connected_teams` to each credential tool. Losing admin rights in one of those
teams invalidates the shared credential grant.

| Tool | Native credential actions | Vault actions |
| --- | --- | --- |
| `credentials_read` | `list_credentials`, `get_credential`, `list_credential_audit` | List or get vaults and their credentials |
| `credentials_write` | `put_credential`, `delete_credential` | Create, update or delete vaults and their credentials. Anthropic also supports archive and MCP OAuth credential validation. |

Every `credentials_write` call requires `confirm: true`. To create a native credential, pass `action: "put_credential"`,
`key`, `envName`, `allowedHosts` and `value`. Set `createOnly: true` to avoid overwriting an existing key. Rotate with
the same action, `key` and a new `value`. OAuth changes to `allowedHosts` or `inject` require a replacement value.
Replies contain metadata only. **Never paste a secret into chat.** If the client records tool inputs, store
the value in the console under **Integrations → Credentials** and pass only the key.

For an AWS role, pass `awsRoleArn` instead of `value`, omit `inject` and use exact AWS
hosts. The `awsOidc` fields in the response give you the issuer, audience and subject
for the IAM trust policy. Use a team key to change the hosts after creation.
See [proxied credentials](proxied-credentials.md) for AWS setup.

For example, attach an existing key to a new definition, create an agent from it, then remove its inherited
variable. The credential stays available to other agents.

```js
credentials_read({ action: "get_credential", key: "stripe" })
upsert_definition({ slug: "billing", ifNoneMatch: "*", credentials: ["stripe"] })
upsert_agent({ key: "billing-bot", definition: "billing" })
configure_agent({ agent: "billing-bot", credentials: [{ env: "STRIPE_API_KEY", credential: null }] })
```

For vaults, use the vendor action name, such as `list_cma_vaults`, `get_openai_vault` or
`create_cma_vault_credential`. Pass `vaultId` for an existing vault, `credentialId` for an existing
credential and the vendor's `auth` object to supply or rotate its value. `validate_cma_vault_credential`
returns the status and validation time. The [proxied credentials guide](proxied-credentials.md) covers
host restrictions, rotation and deletion.

## v2 Hosted Tenant MCP: Account, Usage, Providers, Credentials, Team, Tokens

The v2 Hosted Tenant MCP server (`/mcp`, `/v2/mcp`) provides two resource-grouped tools for tenant API keys (`disallowOAuth: true`; omitted from OAuth `tools/list` and refused with `403` over OAuth to match REST, never returning raw secrets or invite links):

- **`account_read`** (`readOnlyHint: true`, bounded to 40 KB valid JSON with pagination/metadata fields first and cursor paging via `limit`/`cursor`):
  - `get_settings` (scope `tenant:read`): account default model, availability, agent model breakdown, `webProviders`, and onboarding `setup` state (`GET /v2/settings`).
  - `get_usage` (scope `billing:read`, optional `days` 1–365, `by: "agent"`, `agent`, `limit`, `cursor`): daily usage rows or per-agent spend breakdown (`GET /v2/usage`).
  - `get_auto_top_up` (scope `billing:read`): auto top-up configuration and masked card summary (`GET /v2/billing/auto-top-up`).
  - `list_providers` (scope `*`, optional `keyScope`, paged): configured provider metadata (`provider`, `baseUrl`, `apiStyle`, `modelAliases`, declared `models`, `updatedAt`); never returns keys or header values (`GET /v2/providers`, `GET /v2/key-scopes/:scope/providers`).
  - `list_credentials`, `get_credential` (`key`), `credential_audit` (`key`, `limit`, `cursor`) (scope `credential:read` or `credential:write`, withheld from team `member` grants): stored credential metadata and admin audit events; never returns plaintext secret values, sealed ciphertext, or placeholders (`GET /v2/credentials*`).
  - `get_team` (scope `team:read`, behind `TEAMS_ENABLED`, paged members): team profile, members, and pending/expired invites (`GET /v2/team`; `invites[].url` is always stripped).
  - `list_my_teams` (scope `team:read`, behind `TEAMS_ENABLED`, paged): team memberships visible to the caller (`GET /v2/me/teams`; single authenticated tenant for non-console API keys).
  - `list_tokens` (scope `tokens:read`, `tokens:write`, or `admin`, paged): API key metadata (`id`, `name`, `prefix`, `scopes`, `createdBy`, `current`); never returns token secrets and hides internal console sign-in keys (`GET /v2/tokens`).
  - `v1_migration` (scope `*`): pending v1 migration notice if not dismissed (`GET /v2/me/v1-migration`).
- **`account_settings_write`** (`readOnlyHint: false`, `destructiveHint: false`, scope `*`):
  - `update_settings`: requires `confirm: true`; updates `defaultModel`, `setup` or `webProviders` (`PATCH /v2/settings`).
    For example, send `{"action":"update_settings","confirm":true,"webProviders":{"order":["firecrawl","context"]}}`.
    Use `{"enabled":false}` for `webProviders` to disable all web tools, or `null` to reset.
  - `dismiss_v1_migration`: dismisses the v1 migration notice (`POST /v2/me/v1-migration/dismiss`).

**Admin-key-only mutations & secret reads** include minting or revoking API keys or repo tokens, writing/deleting provider keys, reading/rotating `webhooks/notify-secret`, billing checkout / monthly cap / auto-top-up card & charge mutations, and mutating team invites or member roles. These require an admin API key and `confirm: true` via the `admin_*` tools below.

## Tenant Hosted MCP: Agent, Definition, and Account Parity

Connect to the tenant Hosted MCP server at `/mcp` or `/v2/mcp` with an API key (`cr_live_...`) or a tenant-scoped OAuth 2.1 grant:

- **Account (`whoami`)**: returns the same tenant projection as `GET /v2/me` (including `anthropicIdentity` IDs and, when Teams is enabled on a console/OAuth session, `accountId`, `team`, and `teamCount`) plus `defaultModel`, `url`, `agentCount`, and `next_step`.
- **Definitions (`upsert_definition`)**: supports full `PUT /v2/definitions/:slug` configuration fields (`thinkingLevel`, `toolIdentity`, `builtinTools`, `network`, `webTools`, `webProviders`, `approvalRequired`, `memoryStores`, `historyStores`, `browser`, `search`, `workspace`, `sandbox`, `delegateRoster`, `delegate`, `workflowRoster`, `verify`, `dreaming.instructions`/`budgetUsd`, `tools[].client`), create-only `ifNoneMatch: "*"` (`412 definition_exists`), and `secretsFrom` to carry matching redacted secrets across slugs.
- **Agents (`create_agent`, `upsert_agent`, `start_agent`, `configure_agent`, `get_agent`)**:
  - Set `webProviders` on create, upsert, start or configure. Read it with `get_agent`. The agent order overrides
    the account order. Disabling web tools at either level turns off `web_search`, `web_fetch`, `web_extract`
    and `web_screenshot`. See [Web providers](tools.md#web-providers).
  - For a [custom sandbox size](../operations/sandbox.md#workspace-size), pass `"sandbox":{"instanceType":{"vcpu":8,"memoryMib":24576,"diskMb":40000}}` to `create_agent`, `upsert_agent`, `start_agent`, `configure_agent` or `upsert_definition`. This example requests the maximum at $0.0002228 per command second. A sandbox update replaces the whole field, including environment settings.
  - `create_agent` accepts the same `browser` setting as `upsert_agent`, `start_agent` and `configure_agent`, for example `{"provider":"browser-use","timeoutMinutes":45}`. See [browser providers](browser.md).
  - `upsert_agent` and `start_agent` accept the full configuration field set of `PUT /v2/agents/:key`, `definition` inheritance, `ifNoneMatch: "*"` (`412 agent_exists`), and `githubRepos[].credential` without exposing `agentToken`.
  - `configure_agent` patches any configuration field (including `githubRepos`, `sandbox`, `network`, stores, and `verify`) or performs idle compare-and-swap updates via `expectedModel` / `expectedSpendLimitUsd`, returning the same redacted view as `GET /v2/agents/:idOrKey` (`get_agent`).
- **Agent listings (`list_agents`, `definition_agents`)**: accept `order: "id" | "recent"`, keep `failures24h`, and return bounded valid JSON (<= 40 KB) with adjusted `nextCursor` pagination.
- **Credentials and approvals over OAuth.** Attaching or detaching native credentials, including creating an agent
  from a definition with credentials, requires `credential:write`. Use `credentials: []` to clear direct attachments.
  See [bearer credentials](tools.md#bearer-credentials) to authorize a remote MCP server by key.
  `githubRepos[].credential` still requires an admin's OAuth grant. Tenant-wide OAuth grants and tenant API keys
  count as trusted responders on `answer_input` (matching per-agent MCP).

## Hosted MCP tools for voice calls, media, presets and utilities

The tenant Hosted MCP server (`/mcp` and `/v2/mcp`) also exposes resource-grouped tools for voice calls, media/audio/images/SVG, built-in presets, and stateless utilities (`hosted-mcp-media.ts`). All replies are bounded to 40 KB of valid UTF-8 JSON with pagination and metadata fields first, and media generation/upload/rendering tools return `mediaId` and signed `/v2/images/:id` or `/v2/media/:id` URLs rather than inline base64 blobs.

- `voice_calls_read` (`voice:read` or `agent:read`, `readOnlyHint: true`): `list` (cursor-paginated, optional `state: "live" | "ended"`) and `get`.
- `voice_calls_write` (`voice:write` or `agent:run`, `create` also requires `agent:run`; `destructiveHint: true`): `create` (accepts agent key or `agt_...` id), `update`, `end` (requires `confirm: true`), and `transcript`.
- `media_read` (`media:read`, `repo:read`, `agent:read`, or `mcp` for `get_media`; full tenant `*` key or OAuth for `search_voices` and `moderate_image`; `readOnlyHint: true`): `get_media` (`img_*` and `tts_*` metadata and URL), `search_voices` (`elevenlabs`, `openai`, `grok`, `gemini` with cursor paging), and `moderate_image` (by `mediaId` or base64 PNG/JPEG).
- `media_write` (`*` or OAuth; `destructiveHint: true`): `transcribe` (base64 audio or `tts_*` `mediaId`), `speech` (returns `mediaId` and signed `/v2/media/tts_*` URL), `generate_image` (supports `{ mediaId }` reference edits), `upload_media`, `render_svg` (stores PNG in `MEDIA_BUCKET` and returns signed URL), and `delete_media` (requires `confirm: true`).
- `utilities_read` (`agent:read` for `list_presets` and `get_preset`; `agent:read` or `agent:write` for `translate_dockerfile`; `readOnlyHint: true`): `list_presets`, `get_preset`, and `translate_dockerfile`.
- `utilities_run` (`agent:run`): `run_stateless` (inline custom webhook tools disallow plaintext `headers` over MCP) and `classify_decision` (legacy, structured, and batch modes).
  The default is `cloudflare/clef-2`. Alternatives include `cloudflare/clef`, `cloudflare/clef-omni`,
  `cloudflare/clef-flash`, `cloudflare/typesafe/jev-1.14.0`, `openrouter/typesafe/jev-1.14` and `openrouter/typesafe/jev-1.13`.
  See `read_docs({ topic: "decisions" })` for the `camelrun.decide` equivalent in agent codemode and workflows.

All money-costing operations (`voice_calls_write.create`, `media_write.speech`, `media_write.transcribe`, `media_write.generate_image`, `utilities_run.run_stateless`, `utilities_run.classify_decision`) share the exact REST balance, monthly cap, and settlement guards (`402 insufficient_credits` / `monthly_cap_exceeded`).

## Channels and webhooks (Hosted MCP v2)

The tenant Hosted MCP server (`/mcp`, `/v2/mcp`) also exposes channels and webhooks through four resource-grouped tools:

| Tool | Actions | Required scope / OAuth |
| --- | --- | --- |
| `channels_read` | `list`, `get`, `events` | `*` / `admin` API key, or OAuth (`agents` / `mcp`) |
| `channels_write` | `create`, `update`, `delete`, `pair`, `test` | `*` / `admin` API key, or OAuth (`agents` / `mcp`) |
| `webhooks_read` | `list` | `*` / `admin` API key, or OAuth (`agents` / `mcp`) |
| `webhooks_write` | `create`, `update`, `delete`, `test`, `test_ops_alert` (ops alert tenant only) | `*` / `admin` API key, or OAuth (`agents` / `mcp`) |

Security and bounding rules:

- **Webhook schemas.** Use `webhooks_write` with `action: "create"` and `schemaVersion: "v3"` for session events and fields such as `sessionId`. The default is `"v2"`. Create and `webhooks_read` omit the field for v2. Each schema has its own subscription even with identical URLs and events.
- **Channel and webhook tools take references.** `channels_write` refuses raw `credentials` and `secret`, and `webhooks_write` refuses raw `secret`. Store bot or signing secrets in [Credentials and vaults](#credentials-and-vaults) or via `PUT /v2/credentials/<key>` (with `allowedHosts` matching `api.telegram.org`, `slack.com`, or your webhook domain) and pass `credentialRefs` (for Telegram/Slack) or `secretCredential` (for HTTP/legacy channels or webhooks). Webhook signing secrets are never returned by `webhooks_write` (`create`) or `webhooks_read`.
- **OAuth credential boundaries.** Non-admin team members' OAuth grants cannot resolve `credentialRefs` or `secretCredential`. Channel writes over OAuth cannot attach definitions or `agentConfig` that bind native credentials.
- **Explicit confirmation.** `confirm: true` is required for `channels_write` `delete`, `access.mode: "anyone"` (open channel access), and `outboundUrl`, as well as `webhooks_write` `create`, `delete`, and `update` when changing `url` or `events` (toggling `enabled` alone does not require `confirm`).
- **SSRF protection.** Webhook URLs and channel `outboundUrl` values are checked with `assertSafeWebhookUrl` (HTTPS only, no private/loopback/metadata IPs or local hostnames).
- **Cursor-bounded replies.** Responses are capped at 40 KB of valid JSON with `limit`, `cursor`, `nextCursor`, `total`, and `truncated` serialized before data arrays.
- **Notify secret (admin API key only).** `GET /v2/webhooks/notify-secret` and `POST /v2/webhooks/notify-secret/rotate` require an admin API key + `confirm: true` via `admin_credentials_read` / `admin_credentials_write` (see Admin tools below; OAuth rejected).

## Admin tools (API-key only)

The hosted tenant MCP server (`https://run.camelai.com/v2/mcp`, `/mcp`) also exposes resource-grouped admin tools for tenant API keys with `admin` (`*` or explicit admin scope + the strictest REST scope required for the action):

| Tool | Read / Write | Required scopes | Actions |
| --- | --- | --- | --- |
| `admin_keys_read` | Read metadata | `admin` (`repo:write` for repo tokens) | `list_tokens`, `list_repo_tokens`, `list_agentcore_access_keys` |
| `admin_keys_write` | Write | `admin` (`repo:write` for repo tokens) | `create_token`, `revoke_token` (active key requires `revokeSelf: true`, matching REST `409 cannot_revoke_active_key`), `create_repo_token`, `revoke_repo_token`, `create_agentcore_access_key`, `delete_agentcore_access_key` |
| `admin_credentials_read` | Read metadata + secret read | `admin` + `credential:read`/`credential:write`, `anthropic:read`, or `*` | `list_credentials`, `get_credential`, `list_credential_audit`, `read_notify_secret` (plaintext secret, requires `confirm: true`), CMA & OpenAI vault reads |
| `admin_credentials_write` | Write | `admin` + `credential:write`, `anthropic:write`, or `*` | `put_credential`, `delete_credential`, `rotate_notify_secret`, CMA & OpenAI vault/credential create/update/delete/archive, `regenerate_cma_webhook_secret`, `rotate_cma_session_github_token` |
| `admin_providers_read` | Read metadata | `*` | `list_providers`, `list_key_scope_providers`, `get_context` (Context.dev key and OAuth status) |
| `admin_providers_write` | Write | `*` | `start_context_oauth` (open `authorizeUrl` in the console, select the intended team and click Connect with Context.dev), `disconnect_context_oauth`, `put_provider`, `delete_provider`, `put_key_scope_provider`, `delete_key_scope_provider`, `delete_key_scope` (shares REST SSRF/allowlist validation on `baseUrl`) |
| `admin_team_read` | Read | `admin` + `team:read` | Paginated team profile, `members`, `invites`, `limits` |
| `admin_team_write` | Write | `admin` + `team:write` (`team:read` for self-remove) | `rename_team`, `create_invites`, `resend_invite`, `revoke_invite`, `update_member_role`, `remove_member` (shares REST team validation & admin API key support) |
| `admin_billing_write` | Write | `admin` + `billing:write` | `update_billing` ($1–$10,000 cap bounds), `create_checkout` (returns Stripe Checkout URL only), `update_auto_top_up`, `start_auto_top_up_card`, `complete_auto_top_up_card`, `remove_auto_top_up_card` |
| `admin_import` | Write / External | `*` (`admin` + `agentcore:write` for AgentCore) | `langgraph`, `agentcore`, `anthropic`, `openai` |

- **No OAuth access.** All `admin_*` tools use `disallowOAuth: true` and are omitted from `tools/list` (and refused on `tools/call`) on OAuth MCP sessions.
- **Explicit confirmation.** Every write action across `admin_*_write` / `admin_import` and plaintext secret reads (`admin_credentials_read` with `action: "read_notify_secret"`) require `confirm: true` explicitly; missing or `false` fails with `confirmation_required`.
- **Once-only secrets & redaction.** Newly created or rotated tokens, AgentCore access keys, webhook signing secrets, and plaintext notify secret reads are returned once in the tool response (`Cache-Control: no-store`) and redacted at persistence/logging boundaries (`logEvent`, Analytics Engine, `tool_call_*` events, `codemode_nested_calls`, and ops transcripts). Tools marked `_meta["camelrun/sensitive"]: true` are also excluded when installing MCP tools inside camelRun agents (direct or codemode), so admin secrets never enter agent context, history, or search indexes.
- **No self-escalation.** `create_token` enforces the REST `assertCanMintScopes` check; a key cannot mint broader scopes than it holds.
- **Account / tenant deletion.** There is no public REST route for self-serve account or tenant deletion, so no MCP deletion tool is exposed.

## Inspect limits

With `agent:read`, call `summarize_admission_events({ days: 7, groupBy: "kind" })` to see this account's
refusals, queue entries, expirations and waits. Group by `agent` or `day` to narrow the search.
Then call `query_admission_events({ agent: "builder", kind: "browser_limit,agent_busy" })`.
Both tools accept an exact `actor` filter. Events with an actor include its current `userId`.
Use the same filters and pass `nextCursor` as `cursor` for the next page. Replies fit within 40 KB.
The summary keeps full totals when it truncates groups. Check `coverage` for the retained date range
and truncation. Both tools read the latest 50,000 events within 30 days. Recording is best effort.
