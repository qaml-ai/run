# OpenAI Agents API compatibility (`/openai/v1`)

camelRun serves OpenAI's hosted Agents API (beta `agents=v1`, `client.beta.agents` in the `openai` SDKs) at
`https://run.camelai.com/openai/v1`. A program written for it changes two things:

```ts
const client = new OpenAI({ baseURL: "https://run.camelai.com/openai/v1", apiKey: process.env.CAMELRUN_API_KEY });
```

```python
client = OpenAI(base_url="https://run.camelai.com/openai/v1", api_key=os.environ["CAMELRUN_API_KEY"])
```

The contract is the SDK's own types (`openai` 7.66.0, `resources/beta/agents/**`). The E2E test
(`v2/tests/openai-agents-compat.test.ts`) drives that SDK against the worker. With `OPENAI_PYTHON` set to a Python
that has `openai` 3.61.0 installed, it also runs `tests/fixtures/openai-agents-python-smoke.py`, which streams a turn
with a function tool through the Python SDK. Code: `v2/worker/src/compat/openai/`
(`routes.ts`, `mapping.ts`, `stream.ts`, `importer.ts`, `errors.ts`). The customer guide is
`docs/guides/migrate-from-openai-agents.md`.

## Mapping

| OpenAI | camelRun |
| --- | --- |
| API key | A camelRun tenant key (`cr_live_…`) as `Authorization: Bearer`. Agent tokens get 403 |
| Agent (`agent_…`) | A facade document in the tenant's TenantDO (`compat_docs`, namespace `oai.agent`). Each update keeps the last 20 configs |
| Session (`sess_…`) | A keyed camelRun agent `oai_<session id>` plus a facade document. The agent's config is copied in when the session is created, as OpenAI does |
| Turn | A camelRun run. The turn id is the run id |
| Item | Built from the camelRun agent's history. Ids are `item_<turn>_<n>`, where n is the item's position in its turn |
| `function` tool | A custom tool with `client: true`. The call parks on a pending input until `agent.session.input.tool_result` arrives (see below) |
| `mcp` tool (http) | An `mcpServers` entry. `authorization` becomes `Authorization: Bearer …` |
| `web_search` | The `web_search` and `web_fetch` builtins |
| `tool_search` | The `tool_search` builtin |
| `programmatic_tool_calling` | The `codemode` builtin |
| `multi_agent.enabled` | The `delegate` builtin |
| `environment: none` | No sandbox tools |
| `environment: openai_hosted` | The `files` and `bash` builtins, in camelRun's sandbox |
| `reasoning.effort` | `thinkingLevel` (none→off, max→xhigh) |
| `text.format: json_schema` | The run's `outputSchema` |
| `spend_control.limit` (USD) | Each turn gets `spendLimitUsd` = limit − consumed. At the limit the session is `budget_reached` |
| Model name | `gpt-5.5` → `openai/gpt-5.5`. A name with a `/` (`azure/…`, `openrouter/…`) passes through. A model with no known price fails its turn with `model_price_unknown` |
| Artifact | A file a turn changed (`filesChanged`) in the session's repository |
| Automation | A camelRun schedule on the target session's agent (cron with time zone, or a one-time `runAt`) |

### Function tools

OpenAI runs a function call in the client: the session goes to `requires_action` with
`required_actions: [{ type: "function_call", call_id, name, arguments, turn_id }]`. The client posts
`agent.session.input.tool_result` (`call_id`, `turn_id`, `success`, `output` or `error`). This is the shape of the SDK's
`toolHandlers` dispatcher, which posts the result as soon as it sees the `function_call` item.

camelRun does the same with a custom tool marked `client: true` (`CustomToolSpec.client`, `executeClientTool` in
`worker/src/pi/custom-tool-parks.ts`, which the Claude Managed Agents facade uses too). With no `url` and no connected
WebSocket client, the call parks on pi's human-input signal and a pending `question` input whose prompt is
`{ clientTool: true, tool, args }`. It works like `ask_human`:

- the run reads `input_required` and its concurrency slot is released;
- the input id and the deadline (14 days) are memoized;
- pi owns the expiry;
- the answer is the tool result (`{ is_error: true, error }` is a failed call).

The facade answers through `POST /v2/agents/:id/inputs/:inputId`.

The stream announces a `function_call` item only once its pending input exists. A tool result the SDK posts right away
is therefore never `Unknown pending tool call`. A result for a call that is not pending gets exactly that error
(`400`, code `invalid_request_error`), the one the SDK's dispatcher retries.

## Coverage

| Endpoint | Status | Notes |
| --- | --- | --- |
| `POST/GET /agents`, `GET/POST/DELETE /agents/{id}` | Supported | Cursor pages (`after`, `limit` ≤ 100, `order`) |
| `POST /agents/sessions` | Supported | `agent_id` and/or inline `agent`, `environment`, `input`, `stream`, `metadata`, `spend_control`, `prompt_cache_options` (recorded). `vault_ids` and `review: auto_review` are 400. A first turn that cannot start fails the request, and no session is created. `Server-Timing` (`authorize`, `prepare`, `init`) |
| `POST /agents/sessions` with `stream: true` | Supported | Starts with `agent.session.created`, ends with `data: [DONE]` once the session is idle. `toolHandlers` work |
| `GET /agents/sessions`, `GET/DELETE /agents/sessions/{id}` | Supported | `agent_id` and `metadata[key]=value` filters |
| `POST /agents/sessions/{id}` (update) | Partial | `agent.{model, reasoning, service_tier, tools}`, `metadata`, `spend_control`, `prompt_cache_options`. Any other parameter, top level or in `agent` (also `agent.instructions`), is `400 unknown_parameter` naming it (`Unknown parameter: 'x'.`), as at OpenAI. `access_programs` is `400 unsupported_parameter` |
| `POST /agents/sessions/{id}/events` | Partial | `input.message` (text) starts a turn, or steers the running one, also while it waits for function results (Known gaps: Steering). `input.cancel` aborts. `input.tool_result` answers a function call. `Idempotency-Key` is honoured (the run's `idempotencyKey`, or a replayed tool result accepted once). MCP and computer-use approval results are 400: camelRun never asks for them |
| `GET /agents/sessions/{id}/events` | Supported | No replay. Streams turn created/in_progress/completed/failed/cancelled, `item.added`/`item.done`, `content_part.*`, `output_text.delta`/`done`, and session `in_progress`/`requires_action`/`idle`/`budget_reached`. Open for up to 30 minutes |
| `GET /agents/sessions/{id}/items`, `/turns`, `/turns/{id}`, `/turns/{id}/items` | Supported | Built from history and run records. Imported or older turns are `completed` with `usage: null` |
| `GET/DELETE /agents/sessions/{id}/artifacts[/{id}]`, `…/content` | Partial | Files the session's turns changed. Downloads up to 25 MiB. Delete hides the artifact; the file stays in the repository |
| `GET /agents/sessions/{id}/traces`, `/subagents` | Stub | Empty lists. camelRun keeps neither for a session |
| `POST/GET /agents/environments`, `GET /agents/environments/{id}` | Partial | `openai_hosted`, with `network` enforced (see Network policy). Usable as `environment_id` |
| `/agents/environments/templates`, `/agents/environments/{id}/files` | Not supported | 400 |
| `/agents/automations` (CRUD, pause, resume), `…/invocations` | Partial | `existing_session` targets only (`new_session` is 400). A manual invocation starts a turn now |
| `/vaults`, `/vaults/{id}/credentials` | Not supported | 400. Put MCP credentials in `transport.authorization` or `headers`, model keys in camelRun provider keys |
| `/assistants` | Gone | 410, as at OpenAI since 2026-08-26 |
| `POST /_camelrun/import` | camelRun only | Copies agents, sessions (with history), artifacts and automations from OpenAI. See below |

### Rejected with a 400 (code `unsupported_parameter`)

- **Tools:** `computer_use`, the `automations` tool, stdio MCP servers, MCP `credential_id` (vaults), MCP
  `connection_origin: environment`, and `web_search.allowed_domains`.
- **Environment fields:** `self_hosted`, `files`, `plugins`, `skills`, `setup_commands`, `packages`, `env`,
  `capability_directories`, `desktop` and `environment_template_id`.
- **Network denylists.** `network.blocked_domains`: camelRun's network policy is an allowlist. Use
  `access: restricted` with `allowed_domains`.
- **Input:** `input_image` content (in messages and in tool outputs).

## Network policy

An `openai_hosted` environment's `network` becomes the session agent's camelRun network policy, the same one native
`/v2` agents (`network: { allowedHosts, packageManagers }`) and the Managed Agents facade enforce
(`v2/worker/src/lib/network-policy.ts`):

| `network` | camelRun policy |
| --- | --- |
| omitted, or `access: enabled` | Unrestricted |
| `access: disabled` | `{ allowedHosts: [] }`: no egress |
| `access: restricted`, `allowed_domains: [...]` | `{ allowedHosts: [...] }`: only those hosts |
| `access: restricted` with no lists | `{ allowedHosts: [] }` |
| `blocked_domains` (non-empty) | 400 `unsupported_parameter` |

- **The sandbox** (`bash` and the file tools) starts with its internet off. Every HTTP and HTTPS request goes through
  camelRun's egress gateway, which forwards only allowed hosts. No other protocol, raw IP or public DNS gets out.
- **`web_search` and `web_fetch`** are held to the same hosts. That is stricter than OpenAI, whose environment policy
  does not cover its hosted web search.
- **Domains** are host names: `example.com` matches only itself, `*.example.com` only its subdomains. A scheme, port,
  path or IP address is a 400. At most 256.
- **Packages.** OpenAI's environment has no package-manager switch, so package registries are not added. An
  allowlist that needs `pypi.org` or `registry.npmjs.org` names them.
- **Fixed per session.** The policy is read once, when the session is created, as at OpenAI.
- **Import.** `POST /_camelrun/import` carries the policy over and lists it in `warnings`. A policy camelRun cannot
  express (a denylist) is imported as `access: disabled`: narrower, never wider.

## Errors

Every error is `{ "error": { "message", "type", "code", "param" } }`, the shape the SDK parses into `BadRequestError`,
`AuthenticationError`, `PermissionDeniedError`, `NotFoundError`, `ConflictError` and `RateLimitError`. camelRun's own
errors (from the `/v2` routes the facade calls) keep their code, for example `insufficient_credits` or
`model_price_unknown`.

## Security

- **Auth on every route.** A tenant key is required. The facade passes only the bearer token on to `/v2`:
  `X-Admin-Key` and `X-Tenant-Id` are ignored.
- **Tenant isolation.** Facade documents live in the caller's own TenantDO, so another tenant cannot name them. A
  session's camelRun agent id comes from that document only. The test checks retrieve, list, update, delete, items,
  events and session creation across tenants.
- **Secrets.** MCP `authorization` and header values are sealed with `VAULT_SECRET` (AES-GCM) in the facade
  document. They are only opened to configure the session's camelRun agent, whose own reads redact them. Reads show
  `"[redacted]"`.
- **SSRF.** MCP `server_url` goes through `assertSafeWebhookUrl`: https only; no credentials in the URL; no
  localhost, internal suffixes, private, loopback, link-local or metadata addresses. camelRun's MCP client checks
  again at connect.
- **Size limits.**
  - Request bodies: 4 MiB.
  - Events per POST: 16.
  - Input text and tool output: 1 MB each.
  - Instructions: 256,000 characters.
  - Tools: 128. Tool parameters and output schemas: 64 KB.
  - Facade documents: 512 KiB each, 100,000 of a kind per tenant (the `compat_docs` limits).
  - Metadata: 16 keys.
  - Artifact downloads: 25 MiB.
- **Importer key hygiene.** See below. The test checks that the key never lands in SQLite, logs or responses.

## Importer (`POST /openai/v1/_camelrun/import`)

```json
{ "openai_api_key": "sk-…", "project": "proj_…", "session_ids": ["sess_…"], "max_sessions": 100,
  "include": { "agents": true, "sessions": true, "artifacts": true, "automations": true, "vaults": true },
  "dry_run": false }
```

It reads the customer's data through the real API (`OpenAI-Beta: agents=v1`), with the same ids:

- **Agents** are recreated with their original ids. An id that already exists is skipped.
- **Sessions** become camelRun agents. Their items become history through `import-history`:
  - user and assistant messages carry over;
  - function calls and their outputs become tool calls and results;
  - MCP calls and command executions become tool calls with their results;
  - reasoning, web search and subagent items are dropped;
  - a call without a result gets a synthetic failed result.

  The imported session continues from that history. A session that was `in_progress` or `requires_action` is imported
  idle.
- **Artifacts** are written into the session's repository: at most 5 MiB each and 50 MiB per import.
- **Automations** are imported when they target an imported session.
- **Vaults** are listed with their credentials' names, types and MCP server URLs, each `needs_reentry: true`.
  Secrets cannot be exported. MCP servers that had credentials are listed in `needs_reentry` too.
- **Assistants** are reported as not importable: the Assistants API was shut down on 2026-08-26.

Dropped tools and environment settings are listed in `warnings`, and so is each network policy imported.

**The key:**

- It is used for this request only. It is never stored, logged or returned.
- It is sent only to `https://api.openai.com/v1`, and redirects are not followed.
- OpenAI errors are reported by HTTP status only, because OpenAI's error text echoes a masked key.
- A local test runtime may point the importer at `http://127.0.0.1:<port>/v1` with `OPENAI_IMPORT_BASE_URL`. Configs
  with `CAMELFS_BACKEND=cloudflare` or `STRIPE_MODE=live`, which includes production, ignore it.

## Wire facts (from the SDK, `openai` 7.66.0)

- Paths are under the base URL: `/agents`, `/agents/{id}`, `/agents/sessions[/{id}]`, `/agents/sessions/{id}/events`
  (POST input; GET stream), `/items`, `/turns[/{id}[/items]]`, `/artifacts[/{id}[/content]]`, `/traces`,
  `/subagents/…`, `/agents/environments[/templates]`, `/agents/automations[/{id}/invocations|pause|resume]`, `/vaults/…`.
- Every request sends `OpenAI-Beta: agents=v1`. The facade does not require the header.
- **Function results** are `POST …/events` with `{ events: [{ type: "agent.session.input.tool_result", call_id,
  turn_id, success, output?, error? }] }` and an `Idempotency-Key`. The SDK retries 100, 300 and 600 ms later only
  for `400 invalid_request_error "Unknown pending tool call: <call_id>"`. A POST answers 202 with no body.
- **The stream** is SSE in the SDK's `events` mode: each `data:` line is one JSON event with `event_id` and `type`, and
  `data: [DONE]` ends it. The SDK ignores the `event:` name.
- `sessions.stream(id, { input, toolHandlers })` does three things in order:
  1. It requires an idle session.
  2. It opens `GET …/events`, then posts the input.
  3. It reads until `agent.session.idle`, which counts only after `turn.completed|failed|cancelled` of the first
     root `turn.created` (`subagent_id: null`), or until `agent.session.failed` or `agent.session.budget_reached`.
- Tool calls are dispatched on `agent.session.turn.item.added` with a `function_call` item.
- `finalResult()` returns the turn's completed `message` items that are not `phase: "commentary"`, from
  `agent.session.turn.item.done`. A session object whose `required_actions` contains anything but handled function
  calls ends it with `requires_action`.
- Pages are `{ object: "list", data, first_id, last_id, has_more }`, and the next page uses `after=<last id>`.

## Gaps

- **No network denylist:** `blocked_domains` is a 400 (see Network policy).
- **Text only:** images in input and tool output are rejected.
- **No MCP approvals.** OpenAI's MCP tools have no approval setting in this API version, and camelRun never issues
  `mcp_approval_request`, so the approval results are 400.
- **Long sessions are expensive to read.**
  - `items`, `turns` and the turn lookups read the whole history.
  - The stream reads history from where it opened, but polls every 2 s besides following the live WebSocket.
  - When a stream opens during a turn longer than 200 history messages, item positions in that turn can be off.
- **Usage covers recent runs only.** `usage` and turn usage come from camelRun's last 64 runs. `spend_control.consumed`
  also adds the cost of turns the facade saw end.
- **Not shown for now:** traces and subagents are empty; the console does not show facade objects; reasoning items
  and reasoning summaries are not produced.
- **Not implemented:** environment files, packages, skills, plugins and setup commands; vaults; environment
  templates; `new_session` automations; the Responses API (`/openai/v1/responses`).
- **Steering:** a message sent while a turn runs steers it, and so does one sent while the turn waits for function
  results (OpenAI answers `202` there too). The message joins the parked turn (`whileRunning: "steer"` with
  `supersedeInputs: false`): the function call stays pending, and pi places the message after the tool round, so the
  model reads it after the tool result, in the same turn. A cancel instead withdraws it. The steering run is folded
  into its turn: its items carry that turn's `turn_id`, and it never appears as a turn of its own. An agent object
  still on code from before this (a rollout) gets `503 steer_unsupported`, and nothing is sent.
- **`client: true`** (`CustomToolSpec.client`) is a small engine hook. The Managed Agents port on
  `claude/ma-compat-v2` adds one with the same name and contract: when both land, keep one.
