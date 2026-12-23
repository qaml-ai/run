# OpenAI Agents API compatibility (`/openai/v1`)

camelRun serves OpenAI's hosted Agents API (beta `agents=v1`, `client.beta.agents` in the `openai` SDKs) at
`https://run.camelai.com/openai/v1`. A program written for it changes two things:

<!-- conformance:start -->
**Measured compatibility:** OpenAI Agents API: 107/107 (100.0%). The vendors' own SDK tests (`openai` 7.74.0) run against camelRun; [results and gaps](../../../docs/compatibility.md).
<!-- conformance:end -->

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
(`routes.ts`, `mapping.ts`, `stream.ts`, `files.ts`, `importer.ts`, `errors.ts`). The Files API test is
`v2/tests/openai-files-compat.test.ts`. The customer guide is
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
| `web_search` | The `web_search` and `web_fetch` builtins. `allowed_domains` (up to 100; a `http://`/`https://` prefix and a trailing `/` are removed; each domain covers its subdomains, as OpenAI's web search filters do; paths, ports, wildcards and IPs are a 400; `[]` or `null` is unrestricted) limit the search results and every page `web_fetch` opens, redirect hops included (`url_not_allowed`). `location` localizes the search by `country` on the exa, brave and parallel providers; `city`, `region` and `timezone` are not used by any camelRun provider, and each search result's `userLocation` names the fields that were not. `context_size` and `mode: cached` are stored and not applied |
| `tool_search` | The `tool_search` builtin |
| `programmatic_tool_calling` | The `codemode` builtin |
| `memory` tool (`store_id`) | Attaches the core memory store to the session agent (`memoryStores`), giving the model `memory_list`, `memory_read`, `memory_write`, and `memory_delete` tools |
| `history` tool (`store_id`) | Attaches the session to the core history store (`historyStores` with `read_write` access), indexing its transcript for `GET /agents/history_stores/{id}/sessions` and enabling cross-session search via `history_search`, `history_read`, and `history_list` (`scope: "stores" \| "all"` / `storeId`) |
| `multi_agent.enabled` | The `delegate` builtin. Its children are the session's subagents (see Subagents and traces) |
| `environment: none` | No sandbox tools |
| `environment: openai_hosted` | The `files` and `bash` builtins, in camelRun's sandbox. Inline `files` are written into the workspace |
| `input_image` | A run attachment (an image the model sees), stored on the session lineage's `refs/oai/uploads`. `image_url` or `file_id` |
| File (`file-…`) | The bytes in the media R2 bucket (`oai-files/<tenant>/<id>`), the `File` object a facade document (`oai.file`) |
| `reasoning.effort` | `thinkingLevel` (none→off; max passes through) |
| `text.format: json_schema` | The run's `outputSchema` |
| `spend_control.limit` (USD) | Each turn gets `spendLimitUsd` = limit − consumed. At the limit the session is `budget_reached` |
| Model name | `gpt-5.5` → `openai/gpt-5.5`. A name with a `/` (`azure/…`, `openrouter/…`) passes through; on a starter-credit account, pass `model: "azure/gpt-6-luna"` (the model covered by the $1 starter credit) or `"camelrun/default"`. A model with no known price fails its turn with `model_price_unknown` |
| Artifact | An immutable snapshot of a file under `/workspace/outputs` that a turn changed, at the commit the turn ended at (see Artifacts) |
| Automation | A facade timer in the tenant's TenantDO (`compat_timers`). Each occurrence runs once as a durable task (`auto-<tenant>-<automation>-<dueAt>`, Cloudflare Workflows or the self-host `durable_object` engine): `new_session` creates a session through `POST /agents/sessions`, `existing_session` starts a turn on the session within its spend limit (see Automations) |
| Automation invocation | A facade document of its own (`oai.automation_invocation`, parent the automation); the last 50 are kept |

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
| `POST /agents/sessions` | Supported | `agent_id` and/or inline `agent`, `environment` (with `inline` and `file_id` `files`), `input` (text and `input_image`), `stream`, `metadata`, `expires_after`, `access_programs.cyber: standard`, `spend_control`, `prompt_cache_options` (recorded), `vault_ids` (see Vaults). `review: auto_review` is 400. A first turn that cannot start fails the request, and no session is created. An `Idempotency-Key` names the session (see Idempotent session creation). `Server-Timing` (`authorize`, `prepare`, `init`, and `files` when files or images were written) |
| `POST /agents/sessions` with `stream: true` | Supported | Starts with `agent.session.created`, ends with `data: [DONE]` once the session is idle. `toolHandlers` work |
| `GET /agents/sessions`, `GET/DELETE /agents/sessions/{id}` | Supported | `agent_id` and `metadata[key]=value` filters. `has_more` is true exactly when another session follows (see Pages) |
| `POST /agents/sessions/{id}` (update) | Partial | `agent.{model, reasoning, service_tier, tools}`, `metadata`, `expires_after`, `access_programs.cyber: standard`, `spend_control`, `prompt_cache_options`, `vault_ids` (replaces them; `null` or `[]` clears). Any other parameter, top level or in `agent` (also `agent.instructions`), is `400 unknown_parameter` naming it (`Unknown parameter: 'x'.`), as at OpenAI. Daybreak access programs return `400 unsupported_parameter` |
| `POST /agents/sessions/{id}/events` | Partial | `input.message` (text and `input_image`) starts a turn, or steers the running one, also while it waits for function results (Known gaps: Steering). `input.cancel` aborts. `input.tool_result` answers a function call (text, or `input_text` and `input_image` parts). `Idempotency-Key` is honoured (the run's `idempotencyKey`, or a replayed tool result accepted once). MCP and computer-use approval results are 400: camelRun never asks for them |
| `GET /agents/sessions/{id}/events` | Supported | No replay. Streams turn created/in_progress/completed/failed/cancelled, `item.added`/`item.done` (`item.done` for output items only: an input item such as the user's message, a tool result or another agent's message is `item.added` alone), `content_part.*`, `output_text.delta`/`done`, session `in_progress`/`requires_action`/`idle`/`budget_reached`, `agent.session.subagent.created` and subagents' own turns (see Subagents in the stream). Open for up to 30 minutes |
| `GET /agents/sessions/{id}/items`, `/turns`, `/turns/{id}`, `/turns/{id}/items` | Supported | Built from history and run records. Imported or older turns are `completed` with `usage: null` |
| `GET/DELETE /agents/sessions/{id}/artifacts[/{id}]`, `…/content` | Supported | Immutable snapshots of `/workspace/outputs`, published per turn (see Artifacts). `limit`, `after`, `order`, `environment_id`. Downloads up to 25 MiB. Delete removes the artifact; the file stays in the workspace |
| `GET /agents/sessions/{id}/subagents[/{id}]`, `…/subagents/{id}/items`, `…/subagents/{id}/turns[/{id}[/items]]` | Supported | The session agent's delegated children (see Subagents and traces) |
| `GET /agents/sessions/{id}/traces` | Supported | One OTLP JSON trace per root turn that ended, built from camelRun's run, history and child runs |
| `POST/GET /agents/memory_stores`, `GET/POST /agents/memory_stores/{id}`, `.../notes[/{noteId}]` | Supported | Thin view over camelRun core memory stores (`v2/worker/src/memory-stores.ts`), backed by camelFS repos and optimistic concurrency (`expected_revision`) |
| `POST/GET /agents/history_stores`, `GET/POST/DELETE /agents/history_stores/{id}`, `.../sessions` | Supported | Thin view over camelRun core history stores (`v2/worker/src/history-stores.ts`), backed by TenantDO membership and cross-session FTS5 transcript search |
| `POST/GET /agents/environments`, `GET /agents/environments/{id}` | Partial | `openai_hosted`, with `network` enforced (see Network policy) and up to 10 `vault_ids` (see Vaults). Usable as `environment_id`. `files` on a stored environment are 400 (pass them inline in the session's `environment`). `GET …/{id}` also takes a session's own environment id |
| `POST/GET /agents/environments/{id}/files` | Supported | Writes into and lists a stored environment's staged files (copied into each session created from it, without prewarming a sandbox) or a single session's live workspace (see Environment files after creation) |
| `POST/GET /agents/environments/templates`, `GET/POST/DELETE /agents/environments/templates/{id}` | Partial | `name`, `network`, `packages`, `files`, `env`, `setup_commands`; usable as `environment_template_id` (see Environment templates). Skills, plugins, capability directories and the desktop are 400, as everywhere |
| `/agents/automations` (CRUD, pause, resume), `…/invocations` | Partial | `existing_session` and `new_session` targets (see Automations). A manual invocation delivers now |
| `POST/GET /files`, `GET/DELETE /files/{id}`, `GET /files/{id}/content` | Supported | Purposes `user_data`, `vision`, `assistants`; up to 20 MiB per file; `expires_after`; a `user_data` file's content is a 400, as at OpenAI. See Files API |
| `POST/GET /vaults`, `GET/POST/DELETE /vaults/{id}`, `…/credentials[/{id}]` | Partial | `static_bearer`, `mcp_oauth` (refreshed by camelRun) and `environment_variable` credentials (see Vaults) |
| `/assistants` | Gone | 410, as at OpenAI since 2026-08-26 |
| `POST /_camelrun/import` | camelRun only | Copies files, agents, sessions (with history), artifacts and automations from OpenAI. See below |

Treat `output_text.delta` as a preview. A retry can rewind the answer. The stream suppresses repeated text
and resumes when the retry catches up. Replace the preview with `output_text.done` for that item even if the
retry produced a different answer.

### Rejected with a 400 (code `unsupported_parameter`)

- **Tools:** `computer_use`, the `automations` tool, stdio MCP servers, and MCP
  `connection_origin: environment`.
- **Environment fields:** `self_hosted`, `plugins`, `skills`, `capability_directories` and `desktop` (also on a
  template). `files` on a stored environment, or from the template of one, (`POST /agents/environments`) and `files` alongside
  `environment_id`. `packages.system` outside Debian's name grammar (see Environments below).
- **Files:** uploads with purpose `batch`, `fine-tune` or `evals` (camelRun has no Batch, Fine-tuning or Evals API).

## Session expiration

Set `expires_after` to `{"anchor":"last_active_at","minutes":15}` on create or update for a 15-minute idle timeout.
Use a positive whole number of minutes. Omit it on update to preserve the timeout or send `null` to clear it.
Sessions default to no expiration. Reads do not count as activity. A queued or running turn keeps the session alive,
and the timeout counts from the latest input or turn completion. An expired session drops out of lists and returns
404. Open event streams send `agent.session.expired` with the final snapshot and close. Expiration is checked on
access and stream polls. It does not delete the underlying camelRun agent or its history.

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

The stream emits these items as it emits any other (`turn.item.added`, `turn.item.done`).

### Subagents in the stream

The session stream (`GET …/events`, and `POST /agents/sessions` with `stream: true`) also carries what each subagent
does, read from the child agent as the session's own events are (its runs, its history and its event WebSocket):

- **`agent.session.subagent.created`** (`{ event_id, type, subagent }`, `subagent` as `GET …/subagents/{id}` shows
  it) once the child's first task is written (or its run ended without one). A child records itself before its run
  starts, so the event follows the `create_subagent_call` item that made it.
- **The subagent's turns:** `agent.session.turn.created`, `turn.in_progress`, `turn.completed|failed|cancelled`, with
  `turn.subagent_id` and `turn.agent_id` set to the subagent id, and its items (`turn.item.added`/`turn.item.done`,
  `content_part.*`, `output_text.delta`/`done`) with the child's run as `turn_id`. They are the turns and items
  `GET …/subagents/{id}/turns` and `…/items` return.
- **Steering folds** as for the session agent: a message steered into a child's running turn (`send_message` with
  `steer`) is an item of that turn, and its run has no turn events of its own.
- **Order.** Within one read, the session agent's new history and its subagents' events go out in time order: the
  `create_subagent_call`, then `subagent.created`, the subagent's turn, and the `agent_message` with its answer after
  that turn ends.
- **A failed read loses nothing.** The stream moves its history cursors (the session agent's and each subagent's) and
  its turn state only after every read of a batch succeeded, just before that batch's events go out. A read that
  fails (listing the children, a child's runs or history) leaves the whole batch, the session agent's answer
  included, for the next read (at most 2 s later), so `finalResult()` still gets the answer before `turn.completed`.
- **The SDK's helpers are unaffected.** `sessions.stream` and `finalResult()` follow the first turn with
  `subagent_id: null` (the root turn) and ignore subagent turns, as at OpenAI ("Subagent turn events do not end the
  stream"). Subagents call camelRun builtins only, so their turns have no `function_call` items for `toolHandlers`.
- **No replay.** A subagent that existed when the stream opened is not announced again, and its earlier turns are not
  replayed; its new turns (a `send_message` to it) stream.
- **Not emitted:** `agent.session.subagent.active` and `agent.session.subagent.closed`. A camelRun child lives as long
  as the session (it is always `active`, `closed_at: null`) and is never closed or resumed, so there is no transition
  to report.
- **Cost.** With `multi_agent.enabled`, each read of the stream lists the session agent's children (one call) and reads
  the runs and new history of each child that works or changed; an idle, unchanged child is not read. A working child
  gets its own event WebSocket for its text deltas, up to 16 at once; past that a child is followed by reads alone
  (its messages arrive whole).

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

## Files API

`client.files` (`/files`) is OpenAI's Files API, as the Agents API uses it: a file uploaded once and named by its
`file_id` in `input_image` parts and in `environment.files`. Its objects are OpenAI's `File`:

```json
{ "id": "file-…", "object": "file", "bytes": 1024, "created_at": 1790000000, "expires_at": null,
  "filename": "orders.csv", "purpose": "user_data", "status": "processed", "status_details": null }
```

- **Upload** (`POST /files`, multipart `file` and `purpose`, optional `expires_after[anchor]=created_at` and
  `expires_after[seconds]`, 3600 to 2592000). Purposes `user_data`, `vision` and `assistants`; `batch`, `fine-tune`
  and `evals` are a 400 `unsupported_parameter`. At most 20 MiB per file (`413 file_too_large`; OpenAI takes 512 MB,
  and copies at most 50 MiB per file into an environment; camelRun copies a file into a workspace in one write, whose
  base64 must fit one Durable Object RPC message). `status` is always `processed`: nothing is processed later.
- **Storage.** As the Managed Agents facade's Files API: the bytes in the media R2 bucket under
  `oai-files/<tenant>/<file id>` (metered as every tenant upload), the `File` object a facade document (`oai.file`)
  in the tenant's own TenantDO. Another tenant's key gets 404 for every route, and its `file_id`s are 404 in inputs.
- **Retrieve, content, delete.** `GET /files/{id}`, `GET /files/{id}/content` (the bytes, with the type they were
  uploaded with) and `DELETE /files/{id}` (`{ id, object: "file", deleted: true }`). As at OpenAI, a `user_data` file
  cannot be downloaded: its content is OpenAI's `400`
  `{ "error": { "message": "Not allowed to download files of purpose: user_data", "type": "invalid_request_error", "code": null, "param": null } }`.
  It still works as an input (`environment.files`, `input_image`). `vision` and `assistants` files download, and
  session outputs download as artifacts (`/agents/sessions/{id}/artifacts/{id}/content`). An unknown or expired id is
  OpenAI's `404 No such File object: <id>` (`param: "id"`). Deleting a file does not change sessions it was copied
  into or turns that already read it.
- **List.** `GET /files` with `after`, `limit` (1 to 10000; a page holds at most 1000, then `has_more` pages on),
  `order` (default `desc`) and `purpose`. Expired files are not listed.

## Image input

An `input_image` in `input` (session create, or `agent.session.input.message`) takes `image_url` as a data URL
(`data:image/<png|jpeg|gif|webp>;base64,…`) or an https URL, or a `file_id` from the Files API (as the Responses API's
`input_image` takes it; the Agents SDK types list `image_url` only), not both. `detail` is accepted and not used:
camelRun fits each image to the model's limits itself. Up to 20 images per input.

- **Checked first.** Before anything is stored, a data URL is decoded, a URL is fetched (https, the SSRF guard on
  each of up to 3 redirects, 15 s, at most 5 MB read) and a `file_id` is read (the tenant's own file, not expired; else
  `404` naming the part's `file_id`). The bytes must be a PNG, JPEG, GIF or WebP whose header matches the declared
  type, structurally intact, at most 5 MB. The session's model must take images. Any failure is a 400 (404 for a
  missing file), and on `POST /agents/sessions` no session is created.
- **Attached.** The images are written to the session lineage's `refs/oai/uploads` ref (the workspace branch is
  untouched) and the turn starts with them as `files`, the runtime's attachment path (the same one the Managed Agents
  facade uses).
- **Items.** The user message item shows `input_text` and `input_image` parts again; `image_url` is a data URL of the
  stored bytes (OpenAI's items also return data URLs), also for an image sent by `file_id`.

### Images in function tool outputs

`agent.session.input.tool_result` takes `output` as a string or as `input_text` and `input_image` parts
(`AgentFunctionCallOutputParam`). The images are read and checked as input images are, before anything is answered: a
bad one is a 400 (404 for a missing `file_id`) and the call stays pending. The answer is the tool result camelRun gives
the model: the text, then each image as an image block the model sees (the runtime adds a `[image <w>×<h>]` line to
the text for each, as for any tool image). The answer is at most 1 MB once encoded (camelRun's parked tool result
limit), so a tool output carries smaller images than a message does. The images are also written to the session
lineage's `refs/oai/uploads` (`.oai-uploads/tool-output/<call>/<n>`), and the `function_call_output` item shows the
`input_text` part (without the runtime's lines) and the `input_image` parts as data URLs. Text parts come first in
the item, then the images, whatever order they were sent in.

## Environment files

An inline `openai_hosted` environment of `POST /agents/sessions` takes `files`: `{ type: "inline", path, data }`
(standard base64 `data`) and `{ type: "file_id", file_id, path }` (a file uploaded to `POST /files`), `path` an
absolute path inside `/workspace`. camelRun's sandbox mounts the session's repository at `/workspace`, so each file
is written to that path in the repository, on the workspace branch (commits of at most 8 MiB of base64; a larger file
is a commit of its own), before the first turn starts. The session's `environment.files` lists them as `{ id, path,
size_bytes, type: "inline" }` and `{ id, file_id, path, size_bytes, type: "file_id" }`, without the data. Up to 100
files; inline ones within the 4 MiB request body, uploaded ones up to 128 MiB in total.

- Paths outside `/workspace`, with `.`, `..`, empty segments or control characters, under `.git`, or given twice
  are 400s naming the file.
- A `file_id` that is not the tenant's, is expired or was deleted is OpenAI's 404, naming `environment.files[i].file_id`,
  and no session is created. The copy is taken when the session is created: deleting the file later does not change
  the workspace.
- Files on a stored environment, or alongside `environment_id`, are a 400 `unsupported_parameter`: the facade writes
  files into one session's workspace, and a stored environment is shared by many sessions.
- A write that fails leaves no session, as a first turn that cannot start.

### Environment files after creation

`client.beta.agents.environments.files` (`POST` and `GET /agents/environments/{environment_id}/files`, and the SDK's
`upload` helper, which uploads to `POST /files` first) writes into and lists the live workspace of the session whose
`environment.id` it names:

- **Create** takes `{ type: "inline", path, data }` or `{ type: "file_id", file_id, path }` (`type` defaults from the
  fields given) and answers `201` with OpenAI's `EnvironmentFile`: `{ environment_id, object:
  "agent.environment.file", path, size_bytes }`. The file is committed to the session's repository on its workspace
  branch, and written into its running sandbox when one is up (the session agent is the write's holder), so the next
  turn sees it. As at OpenAI, an existing regular file at the path is replaced; upload between turns. An inline file
  is at most 5 MiB before base64 (OpenAI's limit; the request body may be 8 MiB); a `file_id` file is at most the
  Files API's 20 MiB. Errors name the field: `path`, `data`, or `file_id` (404 for a file that is not the tenant's,
  expired or deleted).
- **List** is OpenAI's token page `{ object: "page", data, has_more, next }`: the workspace's files (not `.git` or the
  facade's own upload area), ordered by case-sensitive path components, `desc` by default. `limit` 1 to 100 (default
  20), `order`, `path` (an absolute directory inside `/workspace`: the files anywhere below it; one that does not exist
  lists nothing), and `page` (the previous page's `next`; keep `path`, `order` and `limit`). These are the files of the
  workspace as last committed: a turn's changes once it ends.
- **Which environment.** A session with an inline `environment` has an id of its own (`env_…`), the one to use. A
  stored environment (`POST /agents/environments`) keeps files uploaded before any session uses it in its own camelFS
  repository (no sandbox is prewarmed), and copies them into every session created with `environment_id` before its
  first turn. While exactly one session runs in that stored environment, the route reads and writes that session's live
  workspace; once several sessions share it, it returns `400 unsupported_parameter` (`param: environment_id`). An
  unknown id, or another tenant's, is OpenAI's 404.
- **Not shown in `environment.files`.** A session's `environment.files` stays the list it was created with; the list
  route shows what is in the workspace now.
- Which session an environment id names is recorded (`oai.env_session` documents) when the session is created; the
  first request for a session made before this release finds it by reading up to 2,000 sessions once.

## Environment templates

`client.beta.agents.environments.templates` (`/agents/environments/templates`) keeps reusable `openai_hosted`
configuration, OpenAI's `EnvironmentTemplate`:

- **Create** (`201`) and **update** take `name` (1 to 256 characters), `network`, `packages`, `files` (`inline` and
  `file_id`, at most 50), `env` and `setup_commands`, validated as an environment's are. An update replaces each field
  it gives and keeps the others; `null` resets a field (`name: null` clears the name, `network: null` is the default
  policy). Any other parameter is `400 unknown_parameter`; `skills`, `plugins`, `capability_directories` and
  `desktop.enabled: true` are `400 unsupported_parameter`. A `file_id` must be the tenant's live file (404 naming
  `files[i].file_id`).
- **Reads** (retrieve, list with `after`, `limit`, `order`, create and update answers) never show `env`, setup
  commands or inline file contents: an inline file is `{ path, size_bytes, type: "inline" }`, an uploaded one
  `{ file_id, path, type: "file_id" }`. `capability_directories`, `plugins` and `skills` are `[]`, `desktop` is
  `{ enabled: false }`. Ids are `envtpl_…`.
- **Delete** answers `{ id, deleted: true, object: "agent.environment.template.deleted" }`. Sessions already created
  from the template keep their configuration.
- **Storage.** A facade document (`oai.environment_template`) in the tenant's TenantDO, contents of inline files
  included: at most 256 KiB of inline file contents per template (OpenAI allows 10 MiB). Larger files go in as Files
  API files (`file_id`), which the template references; it is a 400 naming `files[i].data` otherwise.

`environment_template_id` on a session's inline `environment` (and on `POST /agents/environments`, and in an
automation's `new_session` target) starts from the template as it is at that moment:

- Each field the request gives (present and not `null`) replaces the template's; the others are the template's. A
  list replaces the list (`files` given replace the template's files, as OpenAI's plugins do).
- A request's `network` may not be broader than the template's (`400` naming `environment.network`): under
  `disabled` only `disabled`; under an allowlist, `disabled` or an allowlist each of whose domains the template's
  allows; under a denylist, `disabled`, a denylist holding all of its domains, or an allowlist that reaches none of
  them; under `enabled`, anything.
- The template's files are written into the session's workspace before its first turn, as inline environment files
  are, and its `file_id` files are read for each session.
- An unknown template, or another tenant's, is OpenAI's 404 naming `environment.environment_template_id`; with
  `environment_id` as well it is a 400.
- A stored environment (`POST /agents/environments`) from a template with files is a `400 unsupported_parameter`
  naming `environment.environment_template_id`, as files on a stored environment are.
- An automation's target shows `environment_template_id`, and each fire expands the template as it is then (a fire
  after the template is deleted fails with its 404, recorded on the invocation).

## Artifacts

`/workspace` is the workspace root for `bash` and the file tools alike (in the sandbox it is a link to the VM's
workspace mount), so inline environment files and outputs are reachable by their absolute `/workspace/...` paths.

As at OpenAI, a session's artifacts are the files under `/workspace/outputs` (the workspace's `outputs/`), published as
immutable artifacts when a turn ends (`v2/worker/src/compat/openai/routes.ts`):

- **What a turn publishes:** each file under `/workspace/outputs` (subdirectories included) that the turn changed, read
  at the workspace commit the turn ended at. Nothing outside `/workspace/outputs` is ever an artifact, so scratch files
  stay private. A file a turn did not change is not published again by that turn.
- **Immutable:** an artifact id (`artifact_` and 64 hex digits) is bound to the turn, the path and the content hash, and
  its content is read from that turn's commit. When a later turn overwrites the file it publishes a new artifact with
  its own id and `turn_id`; the earlier id still downloads the earlier bytes.
- **Object:** OpenAI's `agent.session.artifact` (`id`, `created_at` the turn's end, `environment_id`, `path` the absolute
  path such as `/workspace/outputs/report.pdf`, `session_id`, `size_bytes`, `turn_id`). The list is newest first by
  default, with `limit` (1-100), `after`, `order` and `environment_id`, and OpenAI's `first_id`/`last_id`/`has_more`.
- **When:** a turn's artifacts are published on the first artifact request after it ends (completed, failed or
  cancelled), once; a session keeps them after later turns. Only the 64 most recent ended turns are considered, so a
  turn older than that which was never listed is not published.
- **Delete** removes that artifact for good; the file stays in the workspace, as at OpenAI.
- Artifact ids from before this scheme (`art_…`, which read the live file) are no longer valid (404).

## Network policy

An `openai_hosted` environment's `network` becomes the session agent's camelRun network policy, the same one native
`/v2` agents (`network: { allowedHosts, packageManagers }` or `{ blockedHosts }`) and the Managed Agents facade enforce
(`v2/worker/src/lib/network-policy.ts`):

| `network` | camelRun policy |
| --- | --- |
| omitted, or `access: enabled` | Unrestricted |
| `access: disabled` | `{ allowedHosts: [] }`: no egress |
| `access: restricted`, `allowed_domains: [...]` | `{ allowedHosts: [...] }`: only those hosts |
| `access: restricted` with no lists | `{ allowedHosts: [] }` |
| `access: restricted`, `blocked_domains: [...]` | `{ allowedHosts: [], blockedHosts: [...] }`: every host but those |

`blocked_domains` follows OpenAI's rules: a nonempty list needs `access: restricted` (with `enabled` or `disabled` it is
a 400) and cannot be combined with a nonempty `allowed_domains` (400). At most 100. Each entry is an exact host name,
matched ignoring case and a trailing dot: `example.com` blocks only `example.com`, not `www.example.com` (OpenAI's
network entries are exact hosts, and subdomains need their own). A wildcard (`*.example.com`), scheme, port, path or IP
address is a 400 naming `network.blocked_domains`. The session and a saved automation show it back as
`blocked_domains` (a field only a denylist has; other environments keep `{ access, allowed_domains }`).

- **The sandbox** (`bash` and the file tools) starts with its internet off. Every HTTP and HTTPS request goes through
  camelRun's egress gateway, which forwards only allowed hosts (under `blocked_domains`: every host but the blocked
  ones, with a `403` naming the host for those). No other protocol, raw IP or public DNS gets out, under a denylist
  too: `ssh`, raw TCP and other ports have no route, which is narrower than open access with a few hosts removed.
- **`web_search` and `web_fetch`** are held to the same hosts: `web_fetch` refuses a blocked host (each redirect hop
  too) with `url_not_allowed`, and `web_search` leaves out results on one. That is stricter than OpenAI, whose
  environment policy does not cover its hosted web search.
- **Domains** are host names: `example.com` matches only itself, `*.example.com` only its subdomains. A scheme, port,
  path or IP address is a 400. At most 256.
- **Packages.** OpenAI's environment has no package-manager switch, so package registries are not added. An
  allowlist that needs `pypi.org` or `registry.npmjs.org` names them.
- **Fixed per session.** The policy is read once, when the session is created, as at OpenAI.
- **Packages under a denylist** install: the registries are reachable unless `blocked_domains` names them.
- **Rollout.** A session agent whose object still runs code from before denylists (deferred updates, up to a day) is
  refused with `503 sandbox_policy_unconfirmed` rather than stored or run without the list; so is a VM whose container
  did not confirm it.
- **Import.** `POST /_camelrun/import` carries the policy over, `blocked_domains` included, and lists it in
  `warnings`. A policy camelRun cannot express (an invalid domain) is imported as `access: disabled`: narrower, never
  wider.

## Environments

An `openai_hosted` environment's `packages`, `setup_commands` and `env` become the session agent's camelRun
`sandbox` environment. It is built once per environment (and image), and every session's VM boots from a snapshot of
the result. `GET /agents/environments/:id` reports `status: pending` until the build ends, then `ready`, or `failed`
with `last_error: { code, message, log_tail }`. An environment without packages or setup commands is `ready` at once.
A command in a session waits for a pending build (up to 10 minutes) and fails on a failed one; it never runs on the
bare image.

- **`packages.python`, `packages.npm`** install as the sandbox user (uid 1000, `no_new_privs`) into
  `/opt/camelrun/env`, on `PATH`: pip into a venv, `npm install -g` under the prefix.
- **`packages.system`**: any Debian trixie package (`"name"` or `"name=version"`; anything outside Debian's grammar is a
  400 naming `packages.system`). Installed first, by `apt-get install --no-install-recommends` as root **at build time
  only**, in a build container that reaches only the Debian mirror, from Debian's signed archive on `deb.debian.org`. The
  exact versions the first build installed are recorded with the environment and pinned on rebuilds. Sessions keep the environment's
  network, and run as uid 1000. Setuid bits the packages add are stripped. Packages the image already has (`git`,
  `curl`, `jq`, `build-essential`, `python3`, `ripgrep`, …) need no install: an environment of only those is `ready` at
  once. A failed install is `status: failed` with `last_error.code` `environment_package_not_found` (Debian has no such
  package or version), `environment_package_install_failed` or `environment_package_unsafe` (a package that would break
  the sandbox, such as one writing `/etc/ld.so.preload`), and apt's message, clipped. See `v2/docs/CAMELFS_SECURITY.md`.
- **`setup_commands`** run in order with `bash -e`, **as uid 1000, not root** (no `sudo`, no apt), once, at the build.
  A nonzero exit fails the environment (`failed`, with the log's tail). `/workspace`, the default `cwd`, is an empty
  scratch directory during the build, and is not kept: install into `$HOME`,
  `$CAMELRUN_ENV` (`/opt/camelrun/env`) or `$CAMELRUN_ENV/bin` (on `PATH`).
- **`env`** is set for the build and every command. It is not secret (it is part of the environment's definition and
  snapshot): put secrets in camelRun provider keys or MCP headers. Refused names: `OPENAI_*`, `CAMELFS_*`, `PATH`,
  `HOME` and the variables the environment's layout sets (`VIRTUAL_ENV`, `NODE_PATH`, `GOPATH`, ...).
- **`files`** (`inline` or `file_id`, on a session's inline environment) are written into the session's workspace
  before its first turn; they are not part of the build (setup commands run in an empty scratch `/workspace`).
- **Network:** the build runs under the environment's network. With `access: restricted` and `allowed_domains`, python
  and npm packages are refused (the install could reach only `allowed_domains`); with `blocked_domains` they install
  (every other host is reachable); system packages and setup commands still run (system
  packages reach only the Debian mirror, in their own build container).
- **`container_size`** sizes the session's VM (see Container size below).
- A backend without container snapshots (a local daemon override) refuses an environment with packages or setup
  commands with `501 environment_unsupported`.

## Container size

A session's (or a stored environment's) `environment.container_size` becomes the session agent's
`sandbox.instanceType` (see `v2/docs/API_V2.md`), the Cloudflare Containers instance type its VM starts at. Each tier
runs on the smallest supported named size with at least the tier's vCPU:

| `container_size` | OpenAI | camelRun instance type | VM time per second |
| --- | --- | --- | --- |
| omitted (reported as `null`) | `medium` by default | `standard-2`: 1 vCPU, 6 GiB, 12 GB disk (camelRun's default) | $0.00003584 |
| `small` | 1 vCPU, 1 GB | `standard-2`: 1 vCPU, 6 GiB, 12 GB | $0.00003584 |
| `medium` | 2 vCPU, 4 GB | `standard-3`: 2 vCPU, 8 GiB, 16 GB | $0.00006112 |
| `large` | 4 vCPU, 16 GB | `standard-4`: 4 vCPU, **12 GiB**, 20 GB | $0.0001114 |

- **Omitted is not `medium`.** camelRun keeps its own default, `standard-2`, which runs the same machine as `small` but
  is not OpenAI's default tier, so the session reports `container_size: null` (OpenAI's type allows null "when unknown
  or outside the public tiers"). Ask for `medium` to get OpenAI's default of 2 vCPU.
- **`small` stays on `standard-2`**, not `standard-1`: OpenAI's `small` promises 1 vCPU, and `standard-1` has half of
  one. A tier never runs on less CPU than OpenAI gives it. `small` gets more memory than OpenAI's (the named sizes include no
  1 vCPU, 1 GiB type). `standard-1`, camelRun's cheaper option, has no OpenAI tier; choose it on the native API
  (`sandbox.instanceType`).
- **`large` keeps its existing price and 12 GiB of memory**, 4 GiB short of the OpenAI tier.
  For 16 GiB use the native API with `sandbox.instanceType` set to
  `{"vcpu":4,"memoryMib":16384,"diskMb":20000}`. Custom sizes go up to 8 vCPU, 24 GiB and 40 GB.
- **Price.** VM time is billed at Cloudflare's own cost for the size, with no margin, as for every camelRun agent.
- **Where sizes are off** (a local or self-hosted daemon, `CAMELFS_VM_SIZES` not `on`), a tier is a
  `400 unsupported_parameter` with `param: environment.container_size`; a session never runs at another size than
  the one asked for. Omitted, the session runs at the deployment's one size and reports `null`.
- The importer carries `container_size` over, or drops it with a warning where sizes are off.
- Claude Managed Agents has no environment size; that facade leaves it at the default.

## Idempotent session creation

OpenAI does not document `Idempotency-Key` on `POST /agents/sessions`. camelRun takes the safest reading: the key
names the session (its id is derived from the tenant and the key), so a retried create cannot make a second session
or start a second first turn. A create whose key already names a session returns that session as a create does (with
`stream: true`, its stream from the start) and changes nothing; if that session's first turn never started (the
first attempt failed between the two), it is started then, under the same key. A create racing one with the same key
that is still being undone gets `503 idempotent_create_in_progress`; retry it. A key is never reused for another
session while its session exists: deleting the session frees the key.

## Automations

`POST /agents/automations` takes OpenAI's two schedule types and both targets:

- **`periodic`**: a five-field cron `expression` and an IANA `timezone` (no `run_at`).
- **`once`**: a future `run_at` in Unix seconds (no `expression` or `timezone`).

Bad cron expressions, unknown time zones, a past `run_at` and a field of the other type are 400s that name the field.
Creating an automation makes it `active`; it does not run it.

**`existing_session`** delivers `instructions` to that session: each occurrence starts a turn there (queued behind a
running one), as a manual invocation would. The session's spend limit is read when the occurrence runs, not when it
was scheduled: a session at its limit is refused (a `failed` invocation with `session_budget_exceeded`, no turn), and
an admitted turn gets the rest of the limit as its own (`spendLimitUsd` = limit − consumed). A turn already running
when the limit is lowered is not stopped by that, so a session can end one turn's spend past a lowered limit.
`session_id` filters the list to these.

**`new_session`** creates a new session on each occurrence. The target takes exactly one of `agent_id` and `agent`, plus
`environment`, `input` (user messages: `input_text`, `input_image`) and `metadata`:

- **Checked at creation.** The target is checked as `POST /agents/sessions` checks a session: the agent exists, the
  model is known, the environment, network policy, packages and inline files are valid. A problem is a 400 naming
  `target.<field>`, not a failed invocation later. `vault_ids` must name this tenant's vaults (an unknown one is a 400 on `target.vault_ids`); each fired session uses them (see Vaults).
- **What reads show.** `target` is OpenAI's `AutomationTarget`. An inline `agent` shows its config with MCP
  credentials as `"[redacted]"`. `environment` shows what was given (`null` for what was not), and leaves out setup
  commands, variables and file contents (inline files show `path`, `size_bytes` and `type`).
- **Each fire.** A fire sends the saved request to the worker's own `POST /openai/v1/agents/sessions`, with the
  invocation id as its `Idempotency-Key`, which names the session: a retried fire whose first attempt created the
  session (and lost the answer) gets that session back, not a second one. A fired session is created as a client's
  would be:
  - the agent's current config (for `agent_id`) is copied in;
  - the environment's network policy is enforced, its build is used, and its files are written;
  - admission, credits and billing apply;
  - `input` starts the first turn.

  The request is stored sealed with `VAULT_SECRET` (AES-GCM), because it can carry MCP credentials, setup commands,
  variables and file data. At most 300,000 bytes of JSON.
- **How an occurrence runs.** The tenant's TenantDO keeps the timer; when it is due, the alarm only starts the
  occurrence's Workflow (`OpenAIAutomationWorkflow`, instance `auto-<tenant>-<automation>-<dueAt>`), so an alarm that
  fires twice for one occurrence finds the instance already there and nothing runs twice. A start that fails (or whose
  answer is lost) is retried a minute later for the same occurrence time, so the retry finds the same instance. The
  Workflow records the invocation `queued`, delivers it (idempotent by the invocation id; a 429 or 5xx is retried, four
  times with backoff), and records the outcome (`completed`, or `failed` with the last error). If the invocation
  cannot be recorded at all, the Workflow records a `failed` invocation with `invocation_record_failed` (and
  `source.automation: null`) instead, delivers nothing, and a one-time automation is `completed`. The
  occurrence is a durable task, so it runs on the deployment's engine (`DURABLE_TASK_ENGINE`): Cloudflare Workflows,
  or the `durable_object` engine of the self-host configs. A deployment with no engine for it refuses to create or
  resume a `new_session` automation with that engine's `503` (`workflows_not_configured`,
  `durable_task_engine_not_selected`, ...; `docs/operations/self-host.md#durable-tasks`).
- **The automation's key.** A fire has no client request to authenticate with. Each `new_session` automation gets its
  own tenant API key, `openai-automation:<automation id>` (scope `*`), stored sealed in its document and deleted with
  it. It shows in the console's key list. Deleting that key makes later fires fail with `automation_key_revoked`, as
  does a suspended account.
- **Invocations.** Each occurrence records one invocation:
  - `source: { type: "automation", automation: <snapshot> }` and `scheduled_at` (the occurrence);
  - `session_id` is the new session's id;
  - `status` is `queued` while the session is being created, then `completed` or `failed` (with `error.code` and
    `error.message`, for example `insufficient_credits`).

  `completed` means the session accepted its input, not that the agent finished. A fire that is retried for the same
  occurrence finds its invocation and does not create a second session. Each invocation is its own document, so a
  large target (up to the 300,000-byte request) does not grow the automation's document. The last 50 invocations are
  kept.
- **Manual invocations** (`POST …/invocations`, no body) deliver now, also while paused, with `source: { type: "manual" }`
  and `scheduled_at: null`. They do not change the schedule or use up a one-time run.
- **Status.**
  - A `once` automation becomes `completed` after its scheduled run. A completed automation cannot be paused, resumed
    or given a new `run_at` (400).
  - `pause` stops future fires; `resume` re-arms from now. A paused `once` whose `run_at` has passed needs a future
    `run_at` before `resume`.
  - `delete` stops all fires and removes the automation's key. Sessions it created stay.
- **Updates.** Omitted fields stay. A `target` replaces the whole target and keeps its type (a different
  `target.type` is a 400). `run_at` changes only before the scheduled run. Any other parameter is
  `400 unknown_parameter`. A change applies to later fires.
- **Timing.** TenantDO's alarm fires due timers (at most 10 per alarm, oldest first) and re-arms itself for the next
  one. A fire can run up to a minute late when the account's abuse checks hold the alarm. OpenAI adds a small random
  delay of its own.
- **Not carried over from OpenAI:** `pause_reason: target_session_failed` (camelRun never pauses an automation by
  itself), agent-created automations (`created_by.type: agent`; the `automations` tool is a 400), and
  `skip_reason: pending_delivery` (a `new_session` fire never waits on another).

## Vaults

`client.beta.agents.vaults` and `vaults.credentials` (create, retrieve, update, list, delete) work for `static_bearer`
credentials (a token bound to one HTTPS `mcp_server_url`), `mcp_oauth` credentials (an OAuth access token camelRun
refreshes, below) and `environment_variable` credentials (below). A session's `vault_ids` sends each MCP credential to
the MCP tool it binds as `Authorization: Bearer <token>`. Code: `worker/src/compat/vaults.ts` (shared with the Claude
facade), `worker/src/compat/vault-oauth.ts` (the refresh), `worker/src/compat/openai/vaults.ts` and
`worker/src/lib/egress-secrets.ts`.

- **Binding, as OpenAI documents it.** An MCP tool's `credential_id` names an attached credential, which must be bound
  to the tool's `server_url` (else `400`). Without one, the tool uses the attached credential whose URL matches, when
  exactly one does; several are a `400` asking for `credential_id`. URLs match after lowercasing scheme and host and
  dropping a default port and trailing slashes. The vault credential replaces a `transport.authorization` the tool
  also carries.
- **`environment_variable` credentials** (`secret_name`, `secret_value`, `networking`), as OpenAI documents them: the
  session's sandbox gets a placeholder in `secret_name` (`camelrun_ph_` and 43 random characters, one per credential
  and session), never the secret. camelRun's egress gateway replaces the placeholder with the secret in the headers
  of HTTPS requests to the credential's `networking.allowed_hosts` (1 to 16 exact host names or IPv4 addresses,
  lowercased; no scheme, port, path, wildcard or IPv6), or to any host the environment reaches with `unrestricted`.
  Elsewhere (another host, plain HTTP, the body) the placeholder goes out as it is. A rotation (`auth: { type:
  "environment_variable", secret_value }`) replaces the secret only; `secret_name` and `networking` are fixed (`400`:
  create a new credential). Session rules: the environment is `openai_hosted`, its `network.access` is not
  `disabled`, `environment.env` does not also set the name, each attached `secret_name` is unique (all `400`), and a
  credential with `unrestricted` networking needs `network.access: restricted` with explicit `allowed_domains`. Names
  the sandbox needs are a `400` (`PATH`, `HOME`, the proxy and CA variables, and the `CAMELFS_`, `CAMELRUN_`, `CODEX_`
  and `CMA_GITHUB_TOKEN_` prefixes). Unlike OpenAI (which needs a new session), a rotation reaches a running session's next request:
  the gateway reads the secret for each request. When the gateway cannot substitute (the credential was deleted, its
  secret does not decrypt), the request is not sent and the sandbox gets `502` naming the variable. Details:
  `anthropic-managed-agents.md`, Environment variable credentials (the same gateway).
- **Write-only secrets.** Reads show `auth: { type, mcp_server_url }` (`{ type, secret_name, networking }` for an environment variable); an `mcp_oauth` read adds `expires_at` and
  `refresh` (`client_id`, `resource`, `scope`, `token_endpoint`, `token_endpoint_auth: { type }`), never the access
  token, refresh token or client secret. An update rotates `auth.token` (`auth.secret_value`) and replaces `metadata`; the URL,
  name, networking and type are fixed.
- **`mcp_oauth`, as OpenAI documents it.** Create: `access_token`, `expires_at` (RFC 3339, if known), `refresh`
  (`client_id`, `refresh_token`, `token_endpoint`, `token_endpoint_auth` `none`, `client_secret_basic` or
  `client_secret_post`, `scope`, `resource`). Update (rotate): a new `access_token` without `expires_at` clears the
  stored expiry, and `expires_at: null` clears it too; `refresh.refresh_token` (null keeps it), `refresh.scope` (omitted
  keeps it, null stops sending one), `refresh.token_endpoint_auth.client_secret` for the credential's own method (another
  method is a 400). `token_endpoint`, `client_id` and `resource` are fixed. The token endpoint passes the SSRF guard
  (https, public host; a private one is a 400 on `auth.refresh.token_endpoint`).
- **OAuth refresh (camelRun's choices; OpenAI does not document when it refreshes).** Before a turn when the access
  token expires within 5 minutes, and when the MCP server answers 401 (the request is retried once with the new
  token). The exchange is RFC 6749's refresh grant with the credential's client authentication; a returned
  `refresh_token` replaces the stored one; `expires_in` sets `expires_at`. Refreshes of one credential run one at a
  time in the account's TenantDO and concurrent requests share the result, so a rotating refresh token is spent once.
  No redirect is followed, 10 s deadline, 64 KB response. A refused refresh (4xx, no `access_token`) fails the MCP call
  with `mcp_oauth_reauth_required` (the `mcp_call` item's `error`) and marks the credential: no further exchange until
  its access token, refresh token or client secret is updated. The mark is not on the credential read (the SDK's shape
  has no field for it). A transient failure (5xx, 429, network) is `mcp_oauth_refresh_failed` and is retried by the
  next call. While the account's object runs code from before this feature (deferred updates, up to 24 hours), an
  `mcp_oauth` create or update is a `503` and nothing is stored. The details are shared with the Claude facade
  (`anthropic-managed-agents.md`, OAuth refresh).
- **Limits.** `mcp_server_url` and `secret_name` are each unique among a vault's credentials (`409`); 20 credentials per vault; 20 vaults per
  session (camelRun's limit). An unknown vault in `vault_ids` is a `404` and nothing is created. Deleting a vault
  deletes its credentials. `status` and `metadata[key]` list filters work; there is no archive in this API, so every
  vault and credential is `active`.
- **Stored environments.** `POST /agents/environments` takes up to 10 `vault_ids` (OpenAI's limit; 11 is a 400 on
  `vault_ids`). Each must be an active vault of the tenant: an unknown id, or another tenant's, is a `404`, and no
  environment is created. Every session created with that `environment_id` uses them, first, then its own
  `vault_ids` (without repeats, at most 20 in all); the session's `vault_ids` lists both. A session update replaces
  only the session's own vaults: `vault_ids: []` keeps the environment's. The environment's vaults are checked again
  when each session is created: one deleted since is a `404` naming `environment.environment_id`, and no session is
  created. The environment object does not list them (the SDK's `Environment` has no `vault_ids`). How OpenAI
  combines an environment's vaults with a session's is not documented; this is camelRun's reading.
- **When credentials take effect (camelRun's choice).** At session creation and update, and again before each event
  posted to the session: a rotated, new or deleted credential applies from the next turn (the session's agent is
  re-configured only when the binding changed; a turn already running keeps its header). The re-check reads each vault
  once per post, only for sessions with vaults.
- **Where the token goes.** Into the session's camelRun agent as that MCP server's header, like `transport.authorization`:
  redacted on every read, sent only to that server's origin (an MCP redirect to another origin is sent without it),
  never into the sandbox, never logged.
  The facade's session document keeps only the vault ids and which credential each tool uses. Tokens are sealed with
  `VAULT_SECRET` (AES-GCM, bound to the tenant and the credential id) in the caller's TenantDO (`oai.vault`,
  `oai.vault_credential`, `oai.vault_key`). Vaults made through `/anthropic/v1` are not visible here, nor these there.
- **No new destinations.** A credential attaches only to an MCP tool the session already has (its `server_url`
  passed the SSRF guard when the tool was written); a vault never adds a server or widens where a session connects.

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
  - Request bodies: 4 MiB (Files API uploads: 20 MiB).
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
  "include": { "files": true, "agents": true, "sessions": true, "artifacts": true, "automations": true, "vaults": true },
  "dry_run": false }
```

It reads the customer's data through the real API (`OpenAI-Beta: agents=v1`), with the same ids:

- **Files** (`include.files`) are copied first, with their original ids, `created_at`, `filename` and `expires_at`,
  so `file_id`s in your code keep working: purposes `user_data`, `vision` and `assistants`, at most 20 MiB each and
  256 MiB per import. Others (`batch`, `fine-tune`, …), expired files, and ids that already exist are listed in
  `files.skipped` with the reason. OpenAI refuses to download `user_data` files, so an import cannot copy them:
  each is listed in `files.skipped` with OpenAI's error (a dry run downloads nothing and lists them as imported).
  Upload them to camelRun again.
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
- **Automations** are imported when they target an imported session (`existing_session`) or create new sessions
  (`new_session`), and a paused one stays paused. A completed one-time automation is skipped. OpenAI does not return
  setup commands, environment variables, inline file contents or MCP credentials, so a `new_session` automation with
  inline files, a stored environment (`environment_id`) or a template is skipped, and the others are listed in
  `warnings` (re-enter setup commands and variables with an update). `vault_ids` are dropped with a warning.
- **Vaults** are listed with their credentials' names, types and MCP server URLs, each `needs_reentry: true`.
  Secrets cannot be exported. Each vault's `next_step` says to create it in camelRun (`POST /vaults`) and re-enter its
  `static_bearer` credentials. Imported sessions lose `vault_ids` (set them again with a session update). MCP servers
  that had credentials are listed in `needs_reentry` too.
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
  `GET /agents/sessions` filters out expired sessions and applies any `metadata[key]=value` filters.
  It scans stored sessions 100 at a time and, once `limit` match, looks ahead for one more
  match before it answers `has_more: false`. One request scans at most 2,000 sessions: when it stops there with
  sessions left, `has_more` is true and the next page continues the scan. Limit: if those 2,000 hold no match at all,
  the page is empty with `has_more: false` (an empty page has no `last_id` to continue from).

## Gaps

- **A denylist is HTTP and HTTPS only.** Under `blocked_domains` the sandbox reaches every other host over HTTP and
  HTTPS through the gateway, but no other protocol, port or raw IP (see Network policy).
- **Files API limits.** Uploads are at most 20 MiB (OpenAI: 512 MB); only the `user_data`, `vision` and `assistants`
  purposes. The environment files routes work on a session's environment, not on a stored environment no session or
  several sessions use (see Environment files after creation).
- **No MCP approvals.** OpenAI's MCP tools have no approval setting in this API version, and camelRun never issues
  `mcp_approval_request`, so the approval results are 400.
- **Long sessions are expensive to read.**
  - `items`, `turns` and the turn lookups read the whole history, and the bytes of every `input_image` in it.
  - `traces` reads the whole history and one run record per delegated child.
  - The stream reads history from where it opened, but polls every 2 s besides following the live WebSocket.
  - When a stream opens during a turn longer than 200 history messages, item positions in that turn can be off.
- **Usage covers recent runs only.** `usage` and turn usage come from camelRun's last 64 runs. `spend_control.consumed`
  also adds the cost of turns the facade saw end. A read (or an open event stream) that sees a turn end records its
  cost by run id into the session as TenantDO holds it at that moment, changing only `costs`: a `spend_control`,
  `metadata` or tool-result idempotency update made while a stream was open stays, and a cost is never counted twice.
  The record is a read then a write of the session document, not one atomic step, so an update landing in the same
  few milliseconds can still be overwritten (it then shows its old value; nothing else is lost).
- **Not shown for now:** the console does not show facade objects; reasoning items and reasoning summaries are not
  produced; the stream has no `agent.session.subagent.active` or `agent.session.subagent.closed` (a camelRun child is
  never closed); traces use GenAI span conventions, not OpenAI's.
- **Not implemented:** files on stored environments (before a session uses one), skills, plugins;
  `review: auto_review`; self-hosted environments; the Responses API (`/openai/v1/responses`).
- **Automations on an existing session armed before 2026-12-02** were camelRun schedules on the session's agent,
  which skipped the session's spend limit and were not listed as invocations. A TenantDO that loads code from
  2026-12-02 on gives each active one a timer due at once; that fire removes the agent's schedule and re-arms the
  automation on its timer (a past one-time automation becomes `completed`). While a TenantDO still runs older code (a
  deferred update, up to 24 hours), an `existing_session` automation created or re-armed there stays a schedule until
  that adoption.
- **Steering:** a message sent while a turn runs steers it, and so does one sent while the turn waits for function
  results (OpenAI answers `202` there too). The message joins the parked turn (`whileRunning: "steer"` with
  `supersedeInputs: false`): the function call stays pending, and pi places the message after the tool round, so the
  model reads it after the tool result, in the same turn. A cancel instead withdraws it. The steering run is folded
  into its turn: its items carry that turn's `turn_id`, and it never appears as a turn of its own (nor as a trace: its
  spans are in its turn's trace; a subagent's steered messages fold into its turn the same way). An agent object
  still on code from before this (a rollout) gets `503 steer_unsupported`, and nothing is sent.
- **`client: true`** (`CustomToolSpec.client`) is a small engine hook. The Managed Agents port on
  `claude/ma-compat-v2` adds one with the same name and contract: when both land, keep one.
