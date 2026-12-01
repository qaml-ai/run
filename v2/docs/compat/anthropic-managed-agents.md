# Claude Managed Agents compatibility

camelRun serves the Claude Managed Agents API (beta `managed-agents-2026-04-01`) at `/anthropic/v1/*`. A customer
keeps their code and the official SDK. They change the base URL and the key:

```ts
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({
  baseURL: "https://run.camelai.com/anthropic",
  apiKey: process.env.CAMELRUN_API_KEY, // a camelRun tenant key, cr_live_…
});

const env = await client.beta.environments.create({ name: "prod", config: { type: "cloud" } });
const agent = await client.beta.agents.create({ name: "Support", model: "claude-sonnet-5-5", tools: [{ type: "agent_toolset_20260401" }] });
const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id });
const stream = await client.beta.sessions.events.stream(session.id);
await client.beta.sessions.events.send(session.id, { events: [{ type: "user.message", content: [{ type: "text", text: "Hi" }] }] });
for await (const ev of stream) if (ev.type === "session.status_idle") break;
```

Python is the same: `anthropic.Anthropic(base_url="https://run.camelai.com/anthropic", api_key=...)`. The user
guide is `docs/guides/migrate-from-claude-managed-agents.md`. The code is in `v2/worker/src/compat/anthropic/`;
ingress forwards `run.camelai.com/anthropic/v1/*` to the v2 Worker. The contract test runs the real
`@anthropic-ai/sdk` 1.14.0 (`v2/tests/anthropic-compat.test.ts`); `v2/tests/anthropic-compat-security.test.ts`
covers the security properties below.

## Authentication and errors

- The SDK sends `x-api-key`; `Authorization: Bearer` also works. Only camelRun tenant keys (`cr_live_…`) are
  accepted. Agent tokens get `403 permission_error`; OAuth tokens and `X-Admin-Key` are not accepted. A wrong
  credential is never echoed back.
- Scopes: reads need `agent:read`, creating or changing agents, environments and sessions needs `agent:admin`,
  sending events needs `agent:run` (and the `/v2` routes behind it check `agent:input` for tool results and
  confirmations). The importer needs a full-access (`*`) key.
- `anthropic-version` and `anthropic-beta` are accepted and ignored.
- Errors use Anthropic's envelope (`{ type: "error", error: { type, message }, request_id }`), so the SDK raises its
  usual `NotFoundError`, `BadRequestError`, `AuthenticationError`, `PermissionDeniedError`.

## How it maps onto camelRun

| Managed Agents | camelRun |
|---|---|
| Agent (versioned) | Facade documents in TenantDO `compat_docs`: `cma.agent` holds the latest, `cma.agent_version` one row per version (no cap) |
| Environment | A facade document (`cma.env`). `networking` and `packages` are stored but **not enforced** (see below) |
| Session | A keyed agent `cma_<session id>` plus a `cma.session` document. The agent version is copied into the session when it is created, as in Managed Agents |
| `model: "claude-…"` | `anthropic/<id>`, straight to Anthropic with prompt caching (`cache_control`), when the tenant has an Anthropic key (BYOK) or the platform has `ANTHROPIC_API_KEY` (billed at the catalog's Anthropic price; an id the catalog cannot price uses its undated form, else OpenRouter). Otherwise `openrouter/anthropic/<id with dots>`, priced from OpenRouter. The route is chosen when the session is created. Any id containing `/` (`azure/gpt-6.1-terra`, `mock/echo`) is a camelRun model and passes through, so one field moves an agent to another provider. A platform-billed model with no price fails the run with `model_price_unknown` (a `session.error`) |
| `model.effort` | `thinkingLevel` (`xhigh` and `max` map to `high`) |
| `agent_toolset_20260401` | builtins `bash`, `files` (read, write, edit, glob → `list_files`, grep → `grep_files`), `web_fetch`, `web_search` |
| `permission_policy: always_ask` | agent config `approvalRequired` (tool names, or `server__*` for a whole MCP server). The run parks on an approval input; `user.tool_confirmation` answers it, and `deny_message` reaches the model |
| `custom` tools | camelRun custom tools with `client: true`. The run parks on a `question` input (`prompt.clientTool`); `user.custom_tool_result` answers it and its content (text, base64 images) becomes the tool result |
| `mcp_servers` + `mcp_toolset` | `mcpServers` (`name`, `url`). `default_config.enabled: false` with per-tool `enabled` → `allowTools`. MCP tools default to `always_ask`, as in Managed Agents |
| `skills: [{ type: "custom", skill_id }]` | `skills: [skill_id]`, a camelRun tenant skill slug (`PUT /v2/skills/:slug`) |
| `user.message` | a run with `whileRunning: "queue"`; text blocks only |
| `user.interrupt` | `POST /v2/agents/:key/abort` |
| `budget.max_list_cost` | each run gets `spendLimitUsd` = budget − spend so far; a run stopped by it idles with `stop_reason: budget_reached` |
| events list / stream | rebuilt from camelRun history (durable), recent runs and pending inputs, plus a small log of interrupts and confirmations |

### The two engine features under it

Both are ordinary `/v2` agent config, usable without the facade (`v2/docs/API_V2.md`).

- **Client-executed custom tools** (`CustomToolSpec.client`). The tool parks on a pi signal, as the WebSocket and
  async-webhook tools do, but on the human-input signal and its `inputs` row instead of `ClientToolResult`
  (`v2/worker/src/pi/custom-tool-parks.ts`, `executeClientTool`). A client result can take as long as a person, so
  it needs what an input already has: the run reads `input_required` and releases its concurrency slot, `wait: true`
  callers return, the answer goes through `POST /v2/agents/:idOrKey/inputs/:inputId` with its actor check and a
  1 MB bound, and pi owns the expiry (14 days; the model gets an error result and the run goes on). The input id
  and deadline are memoized, so a rerun of the fresh-call branch keeps them. A WebSocket client that registered the
  tool still takes precedence.
- **`approvalRequired`** for builtin and MCP tools. It widens the predicate of the existing approval `beforeTool`
  gate (`createCamelRunHumanExtension` in `v2/worker/src/pi/extensions.ts`), whose deadline is memoized at the first
  gate (`approval.until:<call id>`), so pi re-running the gate on wake, registry change or open never slides it.
  Asking for `write` or `edit` also asks for camelRun's other writing file tools (`delete_file`, `repo_restore`,
  `repo_checkpoint`). A direct tool call of a gated or client tool is refused (`409 tool_requires_input`).

### Events and their ids

Each turn has Anthropic's sequence: `session.status_running`, `session.thread_status_running`, the `user.message`
echo, then per model request `span.model_request_start`, `agent.message` (when the model wrote text),
`span.model_request_end` and the request's tool uses and results, and at the end `session.thread_status_idle`,
`session.usage` and `session.status_idle`. A pause for a custom tool result or a confirmation ends the same way with
`stop_reason: requires_action`, and the answer is followed by `session.status_running` and
`session.thread_status_running`. A session has one thread, `sthr_<session id suffix>`, named after the agent.

`span.model_request_end.model_usage` is that request's usage as the model reported it (`input_tokens` uncached). It
is `is_error: true` when the request failed or was interrupted; a run that ends while the model is working closes
its span with an error and zero usage. `session.usage` is the session's cumulative usage at the end of the turn
(see Usage below). Imported turns have no camelRun run, so they have no running and idle status of their own, no
spans and no `session.usage`.

Ids come from camelRun identifiers, so the stream, the list and the `send` response always agree:

- `sevt_u_<runId>` for user.message
- `sevt_m<seq>` for agent.message
- `sevt_t<call>` for tool uses and `sevt_r<call>` for tool results
- `sevt_ps<seq>` for span.model_request_start, keyed by the message the request answers (the prompt or the last
  tool result), so the stream can send it while the model is still working; `sevt_pe<seq>` (the assistant message)
  or `sevt_pf<seq>` (a request the run ended) for span.model_request_end
- `sevt_sr_<runId>` / `sevt_hr_<runId>` for session / thread running, and `sevt_hi_<runId>`, `sevt_ui_<runId>`,
  `sevt_si_<runId>` for thread idle, session.usage and session idle; `sevt_se_<runId>` for session.error
- `sevt_ha<call>`, `sevt_ua<call>`, `sevt_sa<call>` and `sevt_sc<call>`, `sevt_hc<call>` for the idle
  (`requires_action`) / running pairs around each custom tool or confirmation

The SDK's `stop_reason.event_ids` then point at the right `agent.custom_tool_use` or `agent.tool_use`.

### Usage

A session's `usage` follows Anthropic's definitions, summed over camelRun's recent runs:

- `input_tokens` is the uncached input only. camelRun's run usage counts all input (`inputTokens` includes cache
  reads and writes), so the facade takes `cacheReadTokens` and `cacheWriteTokens` out of it.
- `cache_read_input_tokens` and `cache_creation.ephemeral_5m_input_tokens` are camelRun's cache reads and writes
  (camelRun does not ask for 1-hour cache entries, so `ephemeral_1h_input_tokens` is 0).
- `active_seconds` is camelRun's agent time (`usage.agentMs`): the time a run spends in `running`, not counting time
  queued, waiting for a custom tool result or a confirmation, or parked on a signal. It is what agent time is billed
  on. Runs from before agent time was metered count their wall-clock span. `stats.active_seconds` is the same figure.
- `server_tool_use` counts web searches a provider answered (`web_search_requests`) and `web_fetch` calls.
- `list_cost` is camelRun's cost in cents (model tokens, agent time, VM time and searches).

### Live stream

`GET /v1/sessions/:id/events/stream` sends only new events, as `event: <type>` SSE frames with a ping every 15 s.

The stream subscribes to the agent's own event WebSocket, the hibernatable socket `/v2/agents/:id/events` bridges.
A frame that can change the session's events (run, tool and input events, compaction, grading) triggers a rebuild.
Each rebuild reads the history written since the last one (a cursor), the run list and the pending inputs: one
TenantDO read and three AgentDO reads. Reads are coalesced to at most one per 250 ms, plus one settle read 600 ms
after a wake for writes that land just after the event. The socket carries deltas, but Managed Agents events are
whole messages built from persisted history, so the socket only wakes the stream. A safety re-read covers a lost
frame: every 30 s while the session is idle, every 5 s while a run is active or the socket is down (it reconnects
at the same pace). An idle open stream therefore costs two pings and one read a minute.

Deltas (`event_deltas`) are not sent: `agent.message` arrives whole once the model's message is persisted.
`span.model_request_start` is sent as soon as a rebuild sees the request in flight (the run is running and its
newest message is the prompt or the last tool result), so a client sees it before the model answers.

## Importing from Anthropic

`POST /anthropic/v1/_camelrun/import` (a camelRun extension, `*` key):

```json
{ "anthropic_api_key": "sk-ant-…", "include_archived": false, "session_ids": ["sesn_…"], "dry_run": false }
```

The importer calls Anthropic's API with the customer's key and copies these objects with **their original ids**,
so existing code and stored ids keep working:

- every agent and all of its versions
- environments
- sessions, with their transcript: `user.message`, `agent.message`, tool uses and their results go through
  `/v2/agents/:key/import-history`

With `session_ids` it copies only those sessions (each read by id, archived or not; an id Anthropic does not know is
listed under `sessions.failed`), plus the agents they run (all versions) and the environments they name, archived or
not. It does not list the account's other agents, environments or vaults. Without `session_ids`, archived agents,
environments and sessions are copied only with `include_archived: true`, whatever Anthropic's listing returns.

`dry_run: true` makes the same reads and the same decisions and writes nothing, so its report is what the real run
will report (unless the account changes in between).

A session continues with full context on its next `user.message`. Tool uses still waiting at export time are
dropped, so the transcript ends on a complete turn. Objects that already exist are skipped, so it is safe to
re-run. MCP servers whose URL fails the SSRF guard are dropped with a warning.

The report lists what was imported, skipped and failed, plus `needs_reentry` (vaults, whose credentials are
write-only at Anthropic; sessions that used vaults; sessions with mounted resources) and `warnings` (dropped
Anthropic prebuilt skills, multiagent configs, MCP servers).

**The key**

- It is a local of the request. It is never written to SQLite, a facade document, the report, a log line or
  analytics. Every string the importer returns passes a scrubber that masks the key and anything shaped like one,
  even when Anthropic echoes it in an error.
- It is sent only to `https://api.anthropic.com`, over https, in `x-api-key`. The request cannot name another base
  URL (`base_url` is refused with a 400). Redirects are refused, so it cannot be forwarded. The operator setting
  `COMPAT_ANTHROPIC_API_ORIGIN` exists for tests: it is honoured only for `http://127.0.0.1:<port>` and only where
  the Worker allows loopback webhooks (neither `CAMELFS_BACKEND=cloudflare` nor `STRIPE_MODE=live`).
- Each page has a 30 s deadline and a 16 MB bound; a collection (the session list, or one session's events) is at
  most 200 pages and 32 MB. A larger account imports in parts with `session_ids`. The request body is at most
  64 KB.

## Security properties

- **Tenant isolation.** Facade documents live in the caller's own TenantDO, and sessions are keyed agents of the
  caller's tenant. No id resolves across tenants: another tenant's agent, environment or session id is a 404 on
  every route, and an import of the same Anthropic ids makes the importing tenant its own copies.
- **No secrets on read.** Stored objects keep only the Managed Agents fields (an MCP server is `name`, `type`,
  `url`; anything else in the request is dropped). Every read masks credential-looking query values in MCP URLs
  (`?api_key=***`) and any userinfo. A client that sends back a masked URL under the same server name keeps the
  stored one. The `/v2` agent behind a session holds the real URL (the runtime needs it).
- **SSRF.** MCP server URLs go through `assertSafeWebhookUrl` when written (https, no credentials, no private,
  link-local, metadata or internal hosts), and again when the runtime connects.
- **Size limits.** Request bodies at most 2 MB (64 KB for the importer), 50 events per send, a custom tool result at
  most 1 MB, a facade document at most 512 KB, 100,000 documents per kind per account, `system` 200,000 characters.

## Networking is not enforced

`networking: { type: "limited", allowed_hosts, … }` is accepted and stored so Managed Agents code runs unchanged,
but **it is not enforced**: v2 containers have unrestricted egress. Every environment response whose networking is
`limited` carries the header `x-camelrun-warning: networking.limited is recorded but not enforced: camelRun
containers have unrestricted egress`. Do not rely on it for isolation. `packages` is stored and not installed.

## Coverage

| Endpoint | Status | Notes |
|---|---|---|
| `POST /v1/agents` | Supported | Validates tools, MCP servers (SSRF guard), skills; fills `configs`/`default_config` like the API |
| `GET /v1/agents/:id` (`?version=`) | Supported | |
| `POST /v1/agents/:id` (update) | Supported | Optimistic `version` check (409). An update that changes nothing keeps the version |
| `GET /v1/agents` | Supported | `limit`, `page`, `include_archived`. `created_at` filters are ignored |
| `POST /v1/agents/:id/archive` | Supported | |
| `GET /v1/agents/:id/versions` | Supported | Newest first, paged |
| `POST/GET /v1/environments`, `GET/POST/DELETE /v1/environments/:id`, `…/archive` | Supported | `cloud` only; networking and packages stored, not enforced |
| `/v1/environments/:id/work/*` | Not supported | Self-hosted workers |
| `POST /v1/sessions` | Partial | `agent` as id, `{type:"agent",version}` or `agent_with_overrides`; `initial_events`, `budget`, `metadata`, `title`. `resources`, `vault_ids` and `deployment_id` are rejected |
| `GET /v1/sessions/:id`, `GET /v1/sessions` | Supported | `agent_id`, `include_archived`, `statuses`, `order`. `usage` covers camelRun's recent runs (last 64) |
| `POST /v1/sessions/:id` (update) | Partial | `title`, `metadata`, `budget`; changing `agent` and `vault_ids` is rejected |
| `DELETE /v1/sessions/:id`, `…/archive` | Supported | Delete removes the camelRun agent |
| `POST /v1/sessions/:id/events` | Partial | `user.message` (text), `user.interrupt`, `user.custom_tool_result` (text, base64 images), `user.tool_confirmation` (with `deny_message`). Not supported: `user.define_outcome`, `user.tool_result`, `system.message` |
| `GET /v1/sessions/:id/events` | Supported | `types`, `order`, `created_at[...]`, `limit`, `page` |
| `GET /v1/sessions/:id/events/stream` | Partial | Anthropic's event sequence, with `session.thread_status_*`, `span.model_request_*` and `session.usage`. No deltas and no `agent.thinking` events |
| `/v1/sessions/:id/resources`, `/threads` | Not supported | |
| `/v1/vaults`, `/v1/memory_stores`, `/v1/files`, `/v1/skills` | Not supported | Clear 400. Use camelRun repos, skills, MCP headers and provider keys |
| Multi-agent (`multiagent`), outcomes, deployments, deployment runs | Not supported | Clear 400. camelRun has its own `delegate`, workflows, schedules and webhooks |
| `POST /v1/_camelrun/import` | camelRun extension | See above |

### Known gaps

- **Egress is not limited** (above).
- **No vaults.** MCP servers that need credentials cannot get them from a vault. Today the route is camelRun's
  native MCP headers or `auth: runtime`, which this API does not expose; a URL with a key in its query string works
  and is masked on read.
- **Tool permissions are coarse.** You cannot disable a single file tool on its own; enabling any of
  read/write/edit/glob/grep enables the whole `files` suite. A per-tool `always_allow` exception under an MCP
  `always_ask` default is expanded only for tools listed in `configs`.
- **Text in, mostly text out.** Image and document blocks in `user.message` are rejected. A custom tool result's
  base64 images reach the model; URL images and documents reach it as JSON text.
- **Listing re-reads history.** `GET …/events` rebuilds the whole session (500 messages per read, at most 100,000
  messages) on every page. The stream reads only what is new.
- **Usage covers recent runs.** Session `usage` and `stats` are summed over camelRun's recent-run window (64 runs).
- **Old runs lose status detail.** Status events for runs older than that window, and for imported history, are
  reconstructed (imported turns have no `session.status_*` events).
- **Not in the console.** These facade objects are stored per tenant but not shown in the console.

## Follow-ons (design only)

The same pattern serves other agent platforms: a route prefix, facade documents in `compat_docs`, writes through the
`/v2` routes, events rebuilt from history. The pieces carry over to each one: client tools, `approvalRequired`,
import through `import-history`, and the id scheme. Candidates, in order: OpenAI's hosted Agents API
(`/openai/v1/agents/*`, nearly a rename of this layer), Responses with function tools, and LangGraph's Agent Server
for "Deep Agents without custom code".
