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
| `multi_agent.enabled` | The `delegate` builtin. Its children are the session's subagents (see Subagents and traces) |
| `environment: none` | No sandbox tools |
| `environment: openai_hosted` | The `files` and `bash` builtins, in camelRun's sandbox. Inline `files` are written into the workspace |
| `container_size` | The session agent's `vmSize`: its VM starts at that size, a Cloudflare custom instance (see Container size) |
| `input_image` | A run attachment (an image the model sees), stored on the session lineage's `refs/oai/uploads` |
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
| `POST /agents/sessions` | Supported | `agent_id` and/or inline `agent`, `environment` (with inline `files`), `input` (text and `input_image`), `stream`, `metadata`, `spend_control`, `prompt_cache_options` (recorded). `vault_ids` and `review: auto_review` are 400. A first turn that cannot start fails the request, and no session is created. `Server-Timing` (`authorize`, `prepare`, `init`, and `files` when files or images were written) |
| `POST /agents/sessions` with `stream: true` | Supported | Starts with `agent.session.created`, ends with `data: [DONE]` once the session is idle. `toolHandlers` work |
| `GET /agents/sessions`, `GET/DELETE /agents/sessions/{id}` | Supported | `agent_id` and `metadata[key]=value` filters |
| `POST /agents/sessions/{id}` (update) | Partial | `agent.{model, reasoning, service_tier, tools}`, `metadata`, `spend_control`, `prompt_cache_options`. Any other parameter, top level or in `agent` (also `agent.instructions`), is `400 unknown_parameter` naming it (`Unknown parameter: 'x'.`), as at OpenAI. `access_programs` is `400 unsupported_parameter` |
| `POST /agents/sessions/{id}/events` | Partial | `input.message` (text and `input_image`) starts a turn, or steers the running one, also while it waits for function results (Known gaps: Steering). `input.cancel` aborts. `input.tool_result` answers a function call. `Idempotency-Key` is honoured (the run's `idempotencyKey`, or a replayed tool result accepted once). MCP and computer-use approval results are 400: camelRun never asks for them |
| `GET /agents/sessions/{id}/events` | Supported | No replay. Streams turn created/in_progress/completed/failed/cancelled, `item.added`/`item.done`, `content_part.*`, `output_text.delta`/`done`, and session `in_progress`/`requires_action`/`idle`/`budget_reached`. Open for up to 30 minutes |
| `GET /agents/sessions/{id}/items`, `/turns`, `/turns/{id}`, `/turns/{id}/items` | Supported | Built from history and run records. Imported or older turns are `completed` with `usage: null` |
| `GET/DELETE /agents/sessions/{id}/artifacts[/{id}]`, `…/content` | Partial | Files the session's turns changed. Downloads up to 25 MiB. Delete hides the artifact; the file stays in the repository |
| `GET /agents/sessions/{id}/subagents[/{id}]`, `…/subagents/{id}/items`, `…/subagents/{id}/turns[/{id}[/items]]` | Supported | The session agent's delegated children (see Subagents and traces) |
| `GET /agents/sessions/{id}/traces` | Supported | One OTLP JSON trace per root turn that ended, built from camelRun's run, history and child runs |
| `POST/GET /agents/environments`, `GET /agents/environments/{id}` | Partial | `openai_hosted`, with `network` enforced (see Network policy). Usable as `environment_id`. `files` on a stored environment are 400 (pass them inline in the session's `environment`) |
| `/agents/environments/templates`, `/agents/environments/{id}/files` | Not supported | 400 |
| `/agents/automations` (CRUD, pause, resume), `…/invocations` | Partial | `existing_session` targets only (`new_session` is 400). A manual invocation starts a turn now |
| `/vaults`, `/vaults/{id}/credentials` | Not supported | 400. Put MCP credentials in `transport.authorization` or `headers`, model keys in camelRun provider keys |
| `/assistants` | Gone | 410, as at OpenAI since 2026-08-26 |
| `POST /_camelrun/import` | camelRun only | Copies agents, sessions (with history), artifacts and automations from OpenAI. See below |

### Rejected with a 400 (code `unsupported_parameter`)

- **Tools:** `computer_use`, the `automations` tool, stdio MCP servers, MCP `credential_id` (vaults), MCP
  `connection_origin: environment`, and `web_search.allowed_domains`.
- **Environment fields:** `self_hosted`, `plugins`, `skills`, `capability_directories`, `desktop` and
  `environment_template_id`. `files` of type `file_id`, `files` on a stored environment (`POST /agents/environments`)
  and `files` alongside `environment_id`. `packages.system` packages the image lacks (see Environments below).
- **Network denylists.** `network.blocked_domains`: camelRun's network policy is an allowlist. Use
  `access: restricted` with `allowed_domains`.
- **Input:** `input_image` with `file_id` (OpenAI Files), and `input_image` in function tool outputs.

## Subagents and traces

With `multi_agent.enabled`, the session agent has camelRun's `delegate` builtin (`delegate`, `spawn_agent`,
`send_message`, `wait_agent`). Each child it creates is recorded in its `children` table before the child's run starts
(`AgentDO.listChildAgents`), and is a subagent:

| OpenAI | camelRun |
| --- | --- |
| Subagent `id` | The delegate tool's child handle (`sub_…`), the id the model names the child by |
| `instructions` | The child's first task (its first history message); `opened_at` is when it was written |
| `status`, `closed_at` | Always `active`, `null`: a camelRun child lives as long as the session, as an OpenAI subagent stays `active` between turns |
| `name` | The child agent's key |
| `parent_agent_id` | The session's agent id |
| Subagent items and turns | The child agent's own history and runs, built as the session's are. Turns have `subagent_id` |

In the session's items, the delegate tools' calls become OpenAI's coordination items:

| Tool call | Items |
| --- | --- |
| `delegate` | `create_subagent_call`, then `agent_message` (the task, session agent → subagent) and `agent_message` (the answer, subagent → session agent) when it returns |
| `spawn_agent` | `create_subagent_call`, then `agent_message` (the task) |
| `send_message` | `send_subagent_input_call`, then `agent_message` (the message) |
| `wait_agent` | `wait_for_subagents_call`, then `agent_message` (the child's answer) |

The stream emits these items as it emits any other (`turn.item.added`, `turn.item.done`). It does not emit
`agent.session.subagent.created` or the subagent's own turn events.

`GET …/traces` returns one `agent.session.trace` per root turn that ended (`id` is the turn id), ordered by turn
creation (`order`, default `desc`), each with `otlp`, an OTLP JSON `ExportTraceServiceRequest`:

- an `agent` span for the turn (`openai.agents.agent_type: root`, `gen_ai.request.model`, usage, error status when
  the turn failed or was cancelled);
- a `generation` span per model response, from the message before it to the response;
- a `tool` span per tool call, from the call to its result (`gen_ai.tool.name`, `gen_ai.tool.type`: `function`,
  `mcp` or `builtin`);
- under a `delegate` or `wait_agent` call, an `agent` span for the child's run (`openai.agents.agent_type: subagent`,
  `gen_ai.agent.id`: the subagent id).

Span attributes follow OpenTelemetry's GenAI conventions (`gen_ai.*`); OpenAI's own span names and attributes are not
published. Times come from camelRun's records: generation spans start at the previous history message, not at the
provider request. Turns older than camelRun's recent-run window (64 runs) and imported turns have no trace.

## Image input

An `input_image` in `input` (session create, or `agent.session.input.message`) takes `image_url` as a data URL
(`data:image/<png|jpeg|gif|webp>;base64,…`) or an https URL. `detail` is accepted and not used: camelRun fits each image
to the model's limits itself. Up to 20 images per input.

- **Checked first.** Before anything is stored, a data URL is decoded and a URL is fetched (https, the SSRF guard on
  each of up to 3 redirects, 15 s, at most 5 MB read). The bytes must be a PNG, JPEG, GIF or WebP whose header matches
  the declared type, structurally intact, at most 5 MB. The session's model must take images. Any failure is a 400,
  and on `POST /agents/sessions` no session is created.
- **Attached.** The images are written to the session lineage's `refs/oai/uploads` ref (the workspace branch is
  untouched) and the turn starts with them as `files`, the runtime's attachment path (the same one the Managed Agents
  facade uses).
- **Items.** The user message item shows `input_text` and `input_image` parts again; `image_url` is a data URL of the
  stored bytes (OpenAI's items also return data URLs).
- `file_id` (OpenAI Files) is a 400 `unsupported_parameter`; so are images in function tool outputs.

## Environment files

An inline `openai_hosted` environment of `POST /agents/sessions` takes `files: [{ type: "inline", path, data }]`
(standard base64 `data`, `path` an absolute path inside `/workspace`). camelRun's sandbox mounts the session's
repository at `/workspace`, so each file is written to that path in the repository, as one commit on the workspace
branch, before the first turn starts. The session's `environment.files` lists them as `{ id, path, size_bytes,
type: "inline" }`, without the data. Up to 100 files, within the 4 MiB request body.

- Paths outside `/workspace`, with `.`, `..`, empty segments or control characters, under `.git`, or given twice
  are 400s naming the file.
- `type: "file_id"` is a 400 `unsupported_parameter` (camelRun has no OpenAI Files API).
- Files on a stored environment, or alongside `environment_id`, are a 400 `unsupported_parameter`: the facade writes
  files into one session's workspace, and a stored environment is shared by many sessions.
- A write that fails leaves no session, as a first turn that cannot start.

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

## Environments

An `openai_hosted` environment's `packages`, `setup_commands` and `env` become the session agent's camelRun
`sandbox` environment. It is built once per environment (and image), and every session's VM boots from a snapshot of
the result. `GET /agents/environments/:id` reports `status: pending` until the build ends, then `ready`, or `failed`
with `last_error: { code, message, log_tail }`. An environment without packages or setup commands is `ready` at once.
A command in a session waits for a pending build (up to 10 minutes) and fails on a failed one; it never runs on the
bare image.

- **`packages.python`, `packages.npm`** install as the sandbox user (uid 1000, `no_new_privs`) into
  `/opt/camelrun/env`, on `PATH`: pip into a venv, `npm install -g` under the prefix.
- **`packages.system`**: camelRun never runs apt (it needs root). It is accepted only when every package is already in
  the image (`git`, `curl`, `jq`, `build-essential`, `python3`, `ripgrep`, …); otherwise a 400 names the missing ones.
- **`setup_commands`** run in order with `bash -e`, **as uid 1000, not root** (no `sudo`, no apt), once, at the build.
  A nonzero exit fails the environment (`failed`, with the log's tail). `/workspace`, the default `cwd`, is an empty
  scratch directory during the build, and is not kept: install into `$HOME`,
  `$CAMELRUN_ENV` (`/opt/camelrun/env`) or `$CAMELRUN_ENV/bin` (on `PATH`).
- **`env`** is set for the build and every command. It is not secret (it is part of the environment's definition and
  snapshot): put secrets in camelRun provider keys or MCP headers. Refused names: `OPENAI_*`, `CAMELFS_*`, `PATH`,
  `HOME` and the variables the environment's layout sets (`VIRTUAL_ENV`, `NODE_PATH`, `GOPATH`, ...).
- **`files`** (`type: inline`, on a session's inline environment) are written into the session's workspace before its
  first turn; they are not part of the build (setup commands run in an empty scratch `/workspace`).
- **Network:** the build runs under the environment's network. With `access: restricted`, packages are refused (the
  install could reach only `allowed_domains`); setup commands still run.
- **`container_size`** sets the size of the session's VM (see Container size).
- A backend without container snapshots (a local daemon override) refuses an environment with packages or setup
  commands with `501 environment_unsupported`.

## Container size

An `openai_hosted` environment's `container_size` becomes the session agent's `vmSize` (`v2/worker/src/lib/vm-size.ts`),
and every VM of the session starts at that size: the container DO passes it to Cloudflare's
`ctx.container.start({ instance })` as a custom instance (the `durable_object` scheduling policy chooses the size per
start). Omitted, it is `medium`, OpenAI's default, and the session reports `container_size: "medium"`.

| `container_size` | OpenAI | camelRun (Cloudflare custom instance) |
| --- | --- | --- |
| `small` | 1 vCPU, 1 GB | 1 vCPU, 1 GiB memory, 8 GB disk |
| `medium` (default) | 2 vCPU, 4 GB | 2 vCPU, 4 GiB memory, 8 GB disk |
| `large` | 4 vCPU, 16 GB | 4 vCPU, **12 GiB** memory, 20 GB disk |

- **`large` has 12 GiB, not 16 GB.** 4 vCPU, 12 GiB and 20 GB are Cloudflare's per-instance maximum (an account
  limit; Cloudflare can raise it). The CPU matches OpenAI; the memory is 4 GiB short.
- **Named Cloudflare types do not fit OpenAI's tiers**, so camelRun uses custom instances. `basic` is 1/4 vCPU and
  1 GiB (OpenAI's `small` is 1 vCPU). `standard-1`, every session's size before `container_size` was applied, is
  1/2 vCPU and 4 GiB. `standard-2` is 1 vCPU and 6 GiB, `standard-3` 2 vCPU and 8 GiB, `standard-4` 4 vCPU and 12 GiB.
- **Disk** is at least `standard-1`'s 8 GB, so an environment's snapshot (built on the deployment's instance type)
  restores on every size. OpenAI does not publish its disk sizes.
- **Memory includes the workspace's changes.** camelRun's workspace writes go to a 512 MiB tmpfs until they are
  committed, so on `small` they share its 1 GiB with the processes.
- **Confirmed, not assumed.** The size is part of the session VM's sandbox policy: the lineage and container Durable
  Objects echo the size they applied, and a VM that cannot confirm it (code from before sizes, during a rollout) is
  refused with `503 sandbox_policy_unconfirmed`. It never starts at another size. A sized VM never takes a warm-pool
  container (the pool starts at the deployment's type), and a VM is never reused at another size.
- **Subagents** (`multi_agent`) run in VMs of their own, at the session's size.
- **Fixed per session**, as at OpenAI: chosen when the session is created. A stored environment's size applies to
  every session that names it.
- **Price.** camelRun bills VM time at one rate whatever the size.
- **Deployments.** Sizes need Cloudflare Containers with `CAMELFS_VM_SIZES=on` (production). Elsewhere (a local or
  self-hosted daemon) an explicit `container_size` is a 400 `unsupported_parameter` (`param:
  environment.container_size`), and an omitted one is reported as `container_size: null`, the SDK's "unknown": the VM
  runs at the deployment's instance type.
- Sessions created before sizes were applied report what they recorded (`null` when omitted) and run at the
  deployment's instance type; one that named a size starts at it once its configuration is next written (a session
  update).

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
- **Container sizes** carry over (`large` is 12 GiB here, see Container size). A deployment without sizes drops them,
  with a warning.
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
- **Images in tool outputs** are rejected; `input_image` with `file_id` too (no OpenAI Files API).
- **No MCP approvals.** OpenAI's MCP tools have no approval setting in this API version, and camelRun never issues
  `mcp_approval_request`, so the approval results are 400.
- **Long sessions are expensive to read.**
  - `items`, `turns` and the turn lookups read the whole history, and the bytes of every `input_image` in it.
  - `traces` reads the whole history and one run record per delegated child.
  - The stream reads history from where it opened, but polls every 2 s besides following the live WebSocket.
  - When a stream opens during a turn longer than 200 history messages, item positions in that turn can be off.
- **Usage covers recent runs only.** `usage` and turn usage come from camelRun's last 64 runs. `spend_control.consumed`
  also adds the cost of turns the facade saw end.
- **Not shown for now:** the console does not show facade objects; reasoning items and reasoning summaries are not
  produced; the stream has no `agent.session.subagent.created` or subagent turn events; traces use GenAI span
  conventions, not OpenAI's.
- **Not implemented:** `file_id` environment files and files on stored environments, skills, plugins; vaults; environment templates; network denylists; `new_session` automations;
  `review: auto_review`; self-hosted environments; the Responses API (`/openai/v1/responses`).
- **Steering:** a message sent while a turn runs steers it, and so does one sent while the turn waits for function
  results (OpenAI answers `202` there too). The message joins the parked turn (`whileRunning: "steer"` with
  `supersedeInputs: false`): the function call stays pending, and pi places the message after the tool round, so the
  model reads it after the tool result, in the same turn. A cancel instead withdraws it. The steering run is folded
  into its turn: its items carry that turn's `turn_id`, and it never appears as a turn of its own (nor as a trace: its
  spans are in its turn's trace; a subagent's steered messages fold into its turn the same way). An agent object
  still on code from before this (a rollout) gets `503 steer_unsupported`, and nothing is sent.
- **`client: true`** (`CustomToolSpec.client`) is a small engine hook. The Managed Agents port on
  `claude/ma-compat-v2` adds one with the same name and contract: when both land, keep one.
