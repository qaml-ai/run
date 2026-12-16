# Claude Managed Agents compatibility

camelRun serves the Claude Managed Agents API (beta `managed-agents-2026-04-01`) at `/anthropic/v1/*`. A customer
keeps their code and the official SDK. They change the base URL and the key.

<!-- conformance:start -->
**Measured compatibility:** Claude Managed Agents API: 162/200 (81.0%). The vendors' own SDK tests (`@anthropic-ai/sdk` 1.20.0) run against camelRun; [results and gaps](../../../docs/compatibility.md).
<!-- conformance:end -->

## Quickstart: the two-line swap

Node 22+, `npm i @anthropic-ai/sdk`, a camelRun tenant key in `CAMELRUN_API_KEY`. Save as `quickstart.mjs` and run
`node quickstart.mjs`:

```js
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({
  baseURL: "https://run.camelai.com/anthropic", // line 1: was the default api.anthropic.com
  apiKey: process.env.CAMELRUN_API_KEY,         // line 2: a camelRun tenant key, cr_live_…
});

const env = await client.beta.environments.create({ name: "quickstart", config: { type: "cloud" } });
const agent = await client.beta.agents.create({
  name: "Helper",
  model: "claude-sonnet-5-5", // needs added balance or BYOK; pass "azure/gpt-6-luna" on the $1 starter credit
  tools: [{ type: "agent_toolset_20260401" }],
});
const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id });
console.log("session", session.id, "camelRun agent", session.camelrun_agent_key);

// Open the stream before sending, and ask for live previews of the agent's text.
const stream = await client.beta.sessions.events.stream(session.id, { event_deltas: ["agent.message"] });
await client.beta.sessions.events.send(session.id, {
  events: [{ type: "user.message", content: [{ type: "text", text: "Count from one to ten in words." }] }],
});

const previews = new Map(); // event id -> text so far
for await (const ev of stream) {
  if (ev.type === "event_start") previews.set(ev.event.id, "");
  else if (ev.type === "event_delta") {
    const text = (previews.get(ev.event_id) ?? "") + ev.delta.content.text;
    previews.set(ev.event_id, text);
    process.stdout.write(`\rpreview: ${text.slice(-60)}`);
  } else if (ev.type === "agent.message") {
    previews.delete(ev.id); // the buffered message is the record
    console.log(`\nagent: ${ev.content.map((b) => (b.type === "text" ? b.text : "")).join("")}`);
  } else if (ev.type === "span.model_request_end") previews.clear();
  else if (ev.type === "session.status_idle") break;
}
stream.controller.abort();
```

**Try on the $1 starter credit (or pick another model).** New accounts get $1 in free starter credit that only covers `azure/gpt-6-luna` on platform keys — starter-credit accounts must pass `model: "azure/gpt-6-luna"` (not `claude-*`) until they add credits or a BYOK key:

```js
const agent = await client.beta.agents.create({ name: "Helper", model: "azure/gpt-6-luna", tools: [{ type: "agent_toolset_20260401" }] });
```

Any camelRun model id (one containing `/`: `gemini/…`, `openai/…`, `openrouter/…`, `azure/…`) passes through; the
rest of the program is unchanged.

Python is the same: `anthropic.Anthropic(base_url="https://run.camelai.com/anthropic", api_key=...)`. The user
guide is `docs/guides/migrate-from-claude-managed-agents.md`. The code is in `v2/worker/src/compat/anthropic/`;
ingress forwards `run.camelai.com/anthropic/v1/*` to the v2 Worker. The contract tests run the real
`@anthropic-ai/sdk` 1.14.0: `v2/tests/anthropic-compat.test.ts` (sessions, streaming, previews, threads, request
ids), `v2/tests/anthropic-compat-resources.test.ts` (files, session resources, images, the walkthrough below) and
`v2/tests/anthropic-compat-security.test.ts` (the security properties below).

## Upgrade walkthrough: fork a session's workspace

Every facade session is an ordinary camelRun agent, `cma_<session id>` (the session's `camelrun_agent_key`). Open it
with the native `/v2` API and you get what Managed Agents has no equivalent for: fork the agent and its workspace,
try something in the fork, and keep the original. This runs against the same endpoints as
`v2/tests/anthropic-compat-resources.test.ts` ("upgrade walkthrough").

```sh
export BASE=https://run.camelai.com KEY=$CAMELRUN_API_KEY
# 1. A session created with the Anthropic SDK (as in the quickstart); its native key:
SESSION=sesn_01...                       # session.id
AGENT=cma_$SESSION                       # session.camelrun_agent_key

# 2. Open it as a native agent: its workspace repo (created on first use).
REPO=$(curl -s -X PUT "$BASE/v2/agents/$AGENT/repo" -H "authorization: Bearer $KEY" | jq -r .repoId)
curl -s -X POST "$BASE/v2/repos/$REPO/write" -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"message":"plan","puts":[{"path":"plan.md","content":"original\n"}]}'

# 3. Fork the agent: history and workspace (a new repo on a forked lineage).
FORK_REPO=$(curl -s -X POST "$BASE/v2/agents/$AGENT/fork" -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d "{\"key\":\"$AGENT-try\"}" | jq -r .repoId)

# 4. Edit the file in the fork (or run the fork: POST /v2/agents/$AGENT-try/runs).
curl -s -X POST "$BASE/v2/repos/$FORK_REPO/write" -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"message":"try","puts":[{"path":"plan.md","content":"changed in the fork\n"}]}'

# 5. The fork has the change, the parent still has the original.
curl -s "$BASE/v2/repos/$FORK_REPO/files?path=plan.md" -H "authorization: Bearer $KEY" | jq -r .content  # changed in the fork
curl -s "$BASE/v2/repos/$REPO/files?path=plan.md" -H "authorization: Bearer $KEY" | jq -r .content       # original
```

The facade session keeps working on the parent throughout; the fork is a native agent (not a facade session).

## Tracing a session

Every response, success or error, has a `request-id` header (`req_cr_…`), which the SDK returns as `request_id`
(`.withResponse()`) and as `err.requestID` on errors; an error body's `request_id` is the same value. Each request is
logged with it (`anthropic compat request`: method, path, status, ms).

- A session names its camelRun agent: `camelrun_agent_id` (`agt_…`) and `camelrun_agent_key` (`cma_<session id>`),
  extension fields the SDK passes through. An imported session that cannot run yet also has `camelrun_needs_action:
  { type, message }` (`environment_missing`: see the importer).
- `POST /v1/sessions/:id/events` answers with `x-camelrun-agent-id` and, for each `user.message`, the run it started
  in `x-camelrun-run-id` (comma-separated). The `user.message` event id is `sevt_u_<run id>`, so a stored event id
  names its run too. The start is logged as `anthropic compat run` with `request_id`, `session_id`, `agent_id` and
  `run_id`.
- A `session.error` event carries `camelrun_run_id`.

So a support trace goes: SDK `request_id` → log line → `run_id` → `GET /v2/agents/cma_<session id>/runs/<run id>`
(status, error code, usage) and `GET /v2/agents/cma_<session id>/events?runId=<run id>`.

## Terraform

Anthropic's Terraform provider (`anthropics/anthropic` 0.1.0) runs against the facade with
`base_url = "<origin>/anthropic"`. The user guide (`docs/guides/terraform.md`, Option 1) has the provider block, what
works, import, destroy and troubleshooting. The pieces the provider needs:

- **Identity.** Before every plan and apply, the provider calls `GET /v1/models?limit=1` and reads the
  `anthropic-organization-id` and `anthropic-workspace-id` response headers. It falls back to
  `GET /v1/organizations/me` when that call is refused. Every facade response after a verified key carries both
  headers (`compat/anthropic/identity.ts`): the organization is the UUIDv5 of the tenant id, and the workspace is
  `wrkspc_<tenant id>`. `GET /v2/me` returns both. `GET /v1/models` lists the catalog's Claude models (`id`,
  `display_name`, `max_input_tokens`, `max_tokens`; no `created_at` or `capabilities`). `GET /v1/organizations/me`
  returns `{ id, name, type: "organization" }`.
- **Headers.** The provider sends `anthropic-version: 2026-10-21`. It sends `anthropic-beta: managed-agents-2026-04-01`
  on agents, environments, vaults, credentials and deployments, `agent-memory-2026-07-22` on memory stores and
  memories, and no beta on skills.
- **State.** The provider stores the response body of each create, update and read, and plans from it. Drift means a
  field comes back different from what was sent. The agent's `version` goes back on updates for optimistic
  concurrency.
- **Destroy.** `POST /v1/agents/:id/archive` and `POST /v1/deployments/:id/archive`; `DELETE` for the rest. A read
  that finds `archived_at` set drops the resource from state.
- **Refused.** `/v1/organizations/*` (other than `me`) and `/v1/tunnels*` answer `400 invalid_request_error`, "Not
  supported by the camelRun Managed Agents compatibility API: …". They never answer `404`, which the provider would
  read as "deleted".

`tests/anthropic-terraform.test.ts` replays the provider's recorded requests in CI
(`tests/fixtures/anthropic-terraform-requests.json`). With `CAMELRUN_TERRAFORM_E2E=1` it also runs the real Terraform
and provider binaries, and with `CAMELRUN_TERRAFORM_RECORD=1` it rewrites the recording.

## Authentication and errors

- The SDK sends `x-api-key`; `Authorization: Bearer` also works. Only camelRun tenant keys (`cr_live_…`) are
  accepted. Agent tokens get `403 permission_error`; OAuth tokens and `X-Admin-Key` are not accepted. A wrong
  credential is never echoed back.
- Scopes: reads need `agent:read`, creating or changing agents, environments and sessions needs `agent:admin`,
  sending events needs `agent:run` (and the `/v2` routes behind it check `agent:input` for tool results and
  confirmations). The importer needs a full-access (`*`) key.
- `anthropic-version` and `anthropic-beta` are accepted and ignored.
- Errors use Anthropic's envelope (`{ type: "error", error: { type, message }, request_id }`), so the SDK raises its
  usual `NotFoundError`, `BadRequestError`, `AuthenticationError`, `PermissionDeniedError`. Every response has a
  `request-id` header (see Tracing a session).

## How it maps onto camelRun

| Managed Agents | camelRun |
|---|---|
| Agent (versioned) | Facade documents in TenantDO `compat_docs`: `cma.agent` holds the latest, `cma.agent_version` one row per version (no cap) |
| Environment | A facade document (`cma.env`). `networking: limited` becomes the session agent's `network` policy and **is enforced** (see Networking below). `packages` become the session agent's `sandbox` environment (see Packages below). `metadata["camelrun.workspace"] = "read_only"` (or `metadata["camelrun.read_only_paths"] = "ref,vendor/lib"`) gives every session created in it a sandbox-enforced read-only workspace (see below). `metadata["camelrun.idle_timeout_seconds"] = "540"` sets how long its sessions' sandboxes stay up after a command (camelRun's `sandbox.idleTimeoutSeconds`, 60-540); the same key in a session's own metadata at creation wins over the environment's |
| Session | A keyed agent `cma_<session id>` plus a `cma.session` document. The agent version is copied into the session when it is created, as in Managed Agents |
| `model: "claude-…"` | `anthropic/<id>`, straight to Anthropic with prompt caching (`cache_control`), when the tenant has an Anthropic key (BYOK) or the platform has `ANTHROPIC_API_KEY` (billed at the catalog's Anthropic price; an id the catalog cannot price uses its undated form, else OpenRouter). Otherwise `openrouter/anthropic/<id with dots>`, priced from OpenRouter. The route is chosen when the session is created. Any id containing `/` (`azure/gpt-6.1-terra`, `mock/echo`) is a camelRun model and passes through, so one field moves an agent to another provider. A platform-billed model with no price fails the run with `model_price_unknown` (a `session.error`) |
| `model.effort` | `thinkingLevel` (`xhigh` and `max` map to `high`) |
| `agent_toolset_20260401` | builtins `bash`, `files`, `web_fetch`, `web_search`, narrowed by `builtinTools` to exactly the enabled tools (see Tool selection below) |
| `permission_policy: always_ask` | agent config `approvalRequired` (tool names, `server__*` for a whole MCP server, `!server__tool` for an `always_allow` exception under it). The run parks on an approval input; `user.tool_confirmation` answers it, and `deny_message` reaches the model. `auto` is refused (camelRun has no server-side evaluator) |
| `custom` tools | camelRun custom tools with `client: true`. By default the run parks on a `question` input (`prompt.clientTool`). With `async_tools: { type: "enabled" }` the agent can continue while the client works. Send `user.custom_tool_result` in either mode. |
| `mcp_servers` + `mcp_toolset` | `mcpServers` (`name`, `url`). `default_config.enabled: false` with per-tool `enabled` → `allowTools`; a tool with `enabled: false` under an enabled default → `denyTools` (never registered). MCP tools default to `always_ask`, as in Managed Agents. A `configs` entry overrides `default_config` for that tool only; every other tool, including ones the server reports later or `tool_search` loads, gets the default: an `always_ask` default is `server__*` plus a `!server__tool` exemption per `always_allow` tool, an `always_allow` default lists only the `always_ask` tools. An exemption another server's name could also claim (server `a` tool `b__c` and server `a__b` tool `c`) is not emitted, so that name keeps asking. A per-tool policy on a tool name outside `[A-Za-z0-9_.:-]` is refused |
| Skills API (`/v1/skills`) | a `cma.skill` facade document per skill and a `cma.skill_version` document per version; each version's files are their own camelRun tenant skill, slug `cma/<name>/<version id>` (see Skills) |
| Memory store (`/v1/memory_stores`) | a camelFS repo of the tenant (`memory-store-<id>`) plus `cma.memstore`, `cma.mempath`, `cma.memory` and `cma.memver` documents; copied into a session's workspace at `mnt/memory/<slug>` and synced back at turn end (see Memory stores) |
| `skills: [{ type: "custom", skill_id, version }]` | the session agent's `skills`: the slug of that version (`latest`: the skill's newest version when the session is created). A `skill_id` that is not a Skills API skill is a camelRun tenant skill slug or glob (`PUT /v2/skills/:slug`), unpinned |
| `user.message` | a run with `whileRunning: "queue"`. Text blocks are the prompt; image blocks (`base64`, `url`, `file`) are run attachments (see Images) |
| Files API (`/v1/files`) | bytes in the media R2 bucket, metadata as a `cma.file` facade document (see Files and session resources) |
| session `resources` (`type: "file"`) | the file written into the session agent's workspace at `mnt/session/uploads/<mount_path>`, plus a session-scoped `cma.file` copy (the resource's `file_id`) |
| session threads | the primary thread, and in a multiagent session one child thread per agent the coordinator starts (see Multiagent sessions) |
| `multiagent` (`multiagent_20261001`, `coordinator`) | `delegate` (`delegateRoster`) for `subagents`, plus native `workflows` (`workflowRoster`) for dynamic workflow runs (`multiagent.workflows`) |
| `user.interrupt` | `POST /v2/agents/:key/abort` |
| `budget.max_list_cost` | each run (message or outcome) gets `spendLimitUsd` = budget − the cost of every earlier run of the session, computed again when a queued run starts, so a turn queued behind another sees what that one spent; at $0 left the run fails before any model call. A run stopped by it idles with `stop_reason: budget_reached`. The model call in flight when the limit is reached finishes and is billed, so a run can end a little over the budget |
| events list / stream | rebuilt from camelRun history (durable), recent runs and pending inputs, plus a small log of interrupts and confirmations |

### Read-only workspaces

In Managed Agents, read-only is tool selection: with `write` and `edit` disabled, `bash` can still write. camelRun
keeps that by default and adds an environment-level, sandbox-enforced mode (`v2/worker/src/compat/anthropic/workspace.ts`):

- `metadata["camelrun.workspace"] = "read_only"` on the environment: the session agent gets `workspace: { readOnly:
  true }`. Nothing it runs, `bash` included, can change `/workspace`, and nothing is committed. `/tmp` and `$HOME` stay
  writable scratch that is never persisted.
- `metadata["camelrun.read_only_paths"] = "ref,vendor/lib"`: only those subtrees are read-only.
- A file resource is written into the workspace as the session agent, so it is refused in a read-only part:
  `sessions.create` with such a resource is `403 permission_error` (`workspace_read_only`) before the session is made,
  and `resources.add` is refused the same way. With `read_only_paths`, mounts outside those paths work.
- `metadata["camelrun.workspace"] = "read_write"` (or neither key): writable, as in Managed Agents.

`/mnt/session/outputs/` is part of the workspace, so `camelrun.workspace = read_only` makes it read-only too: an
agent in such an environment cannot deliver output files (Managed Agents has no read-only workspace to compare
with). `camelrun.read_only_paths` leaves it writable unless the list covers it.

Tool flags never imply a read-only workspace: they select tools only (Tool selection below). An agent without `write`
has no `delete_file`, `repo_checkpoint` or `repo_restore` either, but with `bash` it can still write, unless the
environment asks for a read-only workspace.

Metadata (not a new `config` field) so the official SDKs send it without casts. The policy is copied into the session
when it is created, like the agent version.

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
  Asking for `write` or `edit` also asks for camelRun's other writing file tools (`apply_patch`, `delete_file`, `repo_restore`,
  `repo_checkpoint`). Either rule gates every patch, regardless of which operations it contains.
  A direct tool call of a gated or client tool is refused (`409 tool_requires_input`).

### Async tools

Sessions and deployments default to `async_tools: { type: "disabled" }`. Set `{ type: "enabled" }` to let the
agent keep working and respond to new messages during client-executed custom calls. Watch for
`agent.custom_tool_use` and answer each call id once, even if the session is still running. The model sees a
running receipt and receives the result in a queued turn under the session budget.

This mode runs in camelRun and works across providers. It does not use Anthropic's native `wait_20261101` tool
or check its model capability flag. Builtins, MCP tools and permission checks still block. To change the mode
for existing custom tools, wait for the session to be idle and resolve outstanding inputs first. Omitting
`async_tools` on update keeps the current mode. A null value returns HTTP 400.

### Tool selection

Each toolset tool's `enabled` flag (the `default_config` baseline, then each `configs` entry) decides whether the
tool exists for the model. The session agent gets `builtinTools`, the camelRun tool names of the enabled entries.
GPT-5 and newer on OpenAI and Azure Responses use `apply_patch` for `edit` even on older sessions.
With only `edit` enabled, a patch can update existing files. Adding, deleting or moving files also requires
the Managed Agents `write` tool. A disallowed operation rejects the whole patch.

| Managed Agents tool | camelRun builtin and tools |
|---|---|
| `bash` | `bash`: `bash` |
| `read` | `files`: `read`, plus `view_image`, `repo_history`, `repo_diff` (read-only, no Managed Agents counterpart) |
| `write` | `files`: `write`, plus `delete_file`, `repo_checkpoint`, `repo_restore` (writing, no Managed Agents counterpart) |
| `edit` | `files`: `edit` or `apply_patch`, depending on the model |
| `glob` | `files`: `list_files` |
| `grep` | `files`: `grep_files` |
| `web_fetch` | `web_fetch` |
| `web_search` | `web_search` |

So `default_config: { enabled: false }` with only `read` enabled gives an agent with `read` (and its read-only
extras) and no `write`, `edit`, `delete_file` or `bash`.

**The tool list is not a sandbox.** Turning off `write` or `edit` does not make the workspace read-only while `bash` is
enabled: bash can write any file (`echo > file`, `sed -i`, `git checkout`). The same holds on Anthropic. The security
boundary is the sandbox itself, its network (Networking below) and its storage, not the list of tools. To keep an
agent from changing files, leave `bash` disabled as well.

`permission_policy: auto` (on toolset and MCP tools) is refused with `400 invalid_request_error` rather than accepted
and ignored. An agent stored before this check that carries it refuses new sessions with the same error.

**Web tool options.** The `web_search` and `web_fetch` entries take Anthropic's per-tool options
(platform.claude.com/docs/en/managed-agents/tools-web-restrictions), validated and enforced as there:

| Option | camelRun |
| --- | --- |
| `allowed_domains`, `blocked_domains` | One list per entry, 1 to 64 domains, no duplicates, no empty list (`null` or omit for none). A domain covers that host and every subdomain, case-insensitively (`example.com` covers `docs.example.com`; `www.` is a subdomain like any other). Refused as at Anthropic, naming the list and position (`allowed_domains.0: IP addresses are not supported; ...`): schemes, ports, wildcards, IP addresses in any form, single labels, registry suffixes, non-ASCII, credentials, whitespace, labels starting or ending with `-`, `localhost` and `.local`/`.internal`/`.localdomain`/`.invalid` hosts. A `web_search` entry may carry a path (`example.com/blog`, matching `/blog` and below); a `web_fetch` entry may not. |
| `web_fetch` | Every URL, each redirect hop included, must pass the lists before it is requested; one that does not is an error result (`is_error: true`) whose text starts with `url_not_allowed`. |
| `web_search` | Results the lists exclude are left out. Exa and Parallel get the lists natively; the other providers are asked for 10 results, then filtered. |
| `user_location` | `{ type: "approximate", city?, region?, country?, timezone? }`; `country` a two-letter uppercase code, `timezone` an IANA name. **Limitation:** camelRun's search providers localize by country only: `country` is sent to exa, brave and parallel; `city`, `region` and `timezone` are not sent to any provider, and Cloudflare Web Search (the default) takes none of them. Nothing is dropped silently: each `web_search` result carries `userLocation: { applied, notApplied, note }`. Anthropic also refuses a country its search provider does not support; camelRun checks the format only, and a provider that refuses the country fails the search with its error. |
| `max_content_tokens` | A positive integer. Each fetch returns at most `max_content_tokens × 4` characters (an approximation by characters; Anthropic's cap is approximate too). |

Under `limited` networking the environment's `allowed_hosts` also applies to both tools, and creating a session (or
updating its tools) fails with a 400 when an enabled web tool's `allowed_domains` entry is not within `allowed_hosts`
(`docs.example.com` is within `["docs.example.com"]` or `["*.example.com"]`, not `["example.com"]`). In a multiagent
session a rostered agent's lists are bound by the session agent's: allowlists intersect (with nothing in common every
call fails with `url_not_allowed` "no domain is permitted"), blocklists add up, and `user_location` and
`max_content_tokens` are the thread's own, else the session agent's. Not checked: whether Anthropic's crawler may
access an `allowed_domains` entry.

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
- `sevt_mp<seq>` for agent.message, keyed like the span start by the message the request answers, so the stream can
  name it in `event_start` before the model has finished it. Sessions created before previews (2026-12) keep
  `sevt_m<seq>`, the assistant message's own seq; a session never changes scheme
- `sevt_t<call>` for tool uses and `sevt_r<call>` for tool results
- `sevt_ps<seq>` for span.model_request_start, keyed by the message the request answers (the prompt or the last
  tool result), so the stream can send it while the model is still working; `sevt_pe<seq>` (the assistant message)
  or `sevt_pf<seq>` (a request the run ended) for span.model_request_end
- `sevt_sr_<runId>` / `sevt_hr_<runId>` for session / thread running, and `sevt_hi_<runId>`, `sevt_ui_<runId>`,
  `sevt_si_<runId>` for thread idle, session.usage and session idle; `sevt_se_<runId>` for session.error
- `sevt_ha<call>`, `sevt_ua<call>`, `sevt_sa<call>` and `sevt_sc<call>`, `sevt_hc<call>` for the idle
  (`requires_action`) / running pairs around each custom tool or confirmation

The SDK's `stop_reason.event_ids` then point at the right `agent.custom_tool_use` or `agent.tool_use`.

`POST /v1/sessions/:id` emits `session.updated` when it changed at least one field, as Managed Agents does, with only
the fields that changed: `title` (null when cleared), `metadata` (the full bag after the patch; left out when the bag
was cleared to empty), `async_tools`, `budget` (null when removed) and `agent` (the full session agent after a `tools` or
`mcp_servers` change, MCP URLs masked as on a session read). An update that changes nothing emits nothing. Its id is
`sevt_g<random>` and its `processed_at` is the session's new `updated_at`. camelRun history has no trace of it, so
the facade keeps it in the session document and places it among the turns by its time, in the list and the stream
alike. An open stream gets it at once (the update wakes it through the agent's event socket), not at its 30 s idle
poll. Two choices the vendor does not document: "changed" means the value differs (a title set to its current value,
or a metadata patch that leaves the bag as it was, is no change), and `processed_at` has millisecond precision, so a
turn started in the same millisecond is placed after the update.

Archiving a session ends it, as at Anthropic: the session and its primary thread read `status: "terminated"` from
then on (`statuses=terminated` lists it, with `include_archived=true`), and the facade logs
`session.status_terminated` (id `sevt_x<random>`, `processed_at` the session's `archived_at`), placed by its time
like `session.updated`; an open stream gets it at once. Archiving an archived session logs nothing. A running session
(a turn running or queued) cannot be archived or deleted: both are a 400 asking for a `user.interrupt` first. A
session waiting on a custom tool result or a confirmation is idle, so it can be. A multiagent session's child threads
are not marked: their status stays as their runs left it.

### System messages

`system.message` events (`{"type": "system.message", "content": [{"type": "text", "text": "…"}]}`, 1 to 1,000 text
items) give the agent system-level context for the turn they come with and every later turn, as at Anthropic. The
session's `agent.system` does not change. They are checked as Managed Agents checks them:

- The session's primary model must take them. A Claude model that is not on Anthropic's list (Fable and Mythos 5,
  5.1 and 5.2, Opus 5.5, 5 and 4.8, Sonnet 5.5, Haiku 5.5) is refused with a 400 whose message starts
  `model_does_not_support_mid_conversation_system`. A camelRun model id (`provider/model`) is accepted: the text goes
  into its system prompt whatever the model.
- While the session waits on a custom tool result or a confirmation (`requires_action`), a system message must come
  after the tool result or confirmation in the same request; on its own or with a `user.message` it is a 400.
- `initial_events` on `POST /v1/sessions` does not take them (nor any event but `user.message` and
  `user.define_outcome`), as at Anthropic.

The echo, the list and the stream show the event as sent, with id `sevt_y<random>`, placed among the turns by its
time like `session.updated`; an open stream gets it at once. camelRun history has no trace of it, so the facade keeps
it in the session document.

**How it reaches the model.** Each system message's text is added, in the order sent, to the end of the session
agent's instructions (after the agent's `system` prompt and the facade's notes about mounted files and memory
stores). Sent before the session's first turn, it is part of the system prompt. Later, camelRun's harness sends the
change as a mid-conversation `role: "system"` turn ("Updated system prompt section …", restating the instructions with
every system message so far) at the next model request, and leaves the cached top-level system prompt as it was. So a
system message sent with a `user.message` comes right after that user turn, and one sent after a tool result comes
after the result. A system message sent while a turn runs reaches the turn's next model request. A session's system
messages may hold at most 100,000 characters together (a 400 past it). A session imported from Anthropic keeps its
system messages: they are listed among its events and are at the end of its instructions (the import report says so
under the session's `changes`).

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

### Request path and latency

Each hot route makes one TenantDO call before it touches the agent: `TenantDO.compatAuthorize` checks the key (as
`authenticateRequest` does) and its scope, then reads what the route needs.

| Route | TenantDO | AgentDO |
|---|---|---|
| `POST /v1/sessions` | key, agent, environment, asked version, provider list and a spare agent id; then the shared `PUT /v2/agents/:key` handler's `authorizeAndPrepareAgent`, which also writes the session document | `initAgent` |
| `POST /v1/sessions/:id/events` (message) | key, session document, and the first event's `authorizeAndPrepareRun` (slot, provider key) | `startRun`, or `startSessionRun` with a budget (it subtracts the session's spend itself, again when the run starts) |
| `POST /v1/sessions/:id/events` (tool result or confirmation) | key, session document, `authorizeAndPrepareRun` for `agent:read` then `agent:input` | `respondToToolCall` (finds the pending input and answers it) |
| `GET /v1/sessions/:id/events/stream` (and the thread stream), `GET /v1/sessions/:id` | key and session document | run state and history tail, with the event socket opening alongside |

Nothing is cached: the key, the session document, the provider keys and the agent version are read on every request,
so a revoked key, an archived session or a new provider key applies to the next request. Errors keep their old order:
an invalid key before an invalid body.

Creating the Durable Object of a new name costs about 0.5 s in production (a native `PUT` of a new agent took 0.67 s,
of an existing one 0.18 s, on 2026-12-01). Each tenant therefore keeps one spare agent id whose object already exists
(compat document `cma.spare_agent`): a session takes it, and leaves a new one in `waitUntil`. Without a spare, the new
id's object is created in parallel with the TenantDO call. A spare is an empty object with no config, no index row and
no alarm. These routes return `Server-Timing` with one entry per Durable Object step.

### Live stream

`GET /v1/sessions/:id/events/stream` sends only new events, as `event: <type>` SSE frames with a ping every 15 s.

The stream subscribes to the agent's own event WebSocket, the hibernatable socket `/v2/agents/:id/events` bridges.
A frame that can change the session's events (run, tool and input events, compaction, grading) triggers a rebuild.
Each rebuild reads the session document and the run list with the pending inputs (one TenantDO and two AgentDO reads,
in parallel), then the history written since the last rebuild (a cursor). Runs are read before history, as the event
list reads them: the agent commits a tool call or an answer before the run reads `input_required` or `completed`, so
the stream never sends a stop ahead of the tool use or message it follows. A stop whose `event_ids` name a tool use
the stream has not sent (and that was not in history when it opened) is held for one more rebuild, read at once from
the same cursor. Reads are coalesced to at most one per 250 ms, plus one settle
read 600 ms after a wake for writes that land just after the event; a run's end and a stop for input are read at once.
The socket opens alongside the stream's first reads, and the first rebuild runs once it is up. Buffered events are
whole messages built from persisted history; the socket's text deltas feed only the previews below. A preview costs
one history read (the newest 50 messages) per model request. A safety re-read covers a lost
frame: every 30 s while the session is idle, every 5 s while a run is active or the socket is down (it reconnects
at the same pace). An idle open stream therefore costs two pings and one read a minute.

`span.model_request_start` is sent as soon as a rebuild sees the request in flight (the run is running and its
newest message is the prompt or the last tool result), so a client sees it before the model answers.

**Previews (`event_deltas[]=agent.message`).** The socket's `text_delta` frames (pi-durable's live partial of the
response, committed every 250 ms, and the rest when the message is persisted) become Anthropic's preview events,
on that connection only:

```text
event: event_start  data: {"event":{"id":"sevt_mp41","type":"agent.message"},"type":"event_start"}
event: event_delta  data: {"delta":{"content":{"text":"One, two","type":"text"},"index":0,"type":"content_delta"},"event_id":"sevt_mp41","type":"event_delta"}
event: agent.message data: {"id":"sevt_mp41","content":[...],...}
```

- The order is Anthropic's: `span.model_request_start`, `event_start`, the deltas, the buffered `agent.message`,
  `span.model_request_end`. `event_start` waits for its span start. The buffered message is the last thing the
  connection sends for its id, and it is identical with or without previews; previews are never stored, so the
  event list is unchanged.
- A retry can rewind a preview. Replayed characters are suppressed. If the retry diverges, replace the preview
  with the complete `agent.message` of the same id. A request is previewed only when the message it
  answers was written after the connection's socket came up (a connection opened mid-request gets no deltas for it,
  as at Anthropic); a socket that drops ends the open preview. `index` is always 0 (camelRun messages have one text
  block).
- `agent.thinking` previews Anthropic's thinking progress marker: an `event_start` naming the request's
  `agent.thinking`, and no deltas. It comes from the agent's `thinking_start` frame (the first thinking block in a
  generation's live partial, committed every 250 ms), after the request's `span.model_request_start`. The buffered
  `agent.thinking` follows when the answer starts streaming, or with the answer's rebuild, and always before the
  answer's own `event_start`. A request that started after the socket came up but whose frame was missed gets its
  `event_start` just before the buffered event. Any other value, or more than 100, is a 400. `event_deltas` and
  `event_deltas[]` are both read.
- Sessions created before previews name messages `sevt_m<seq>`, unknown until the message is persisted, so they get
  a preview only for text that arrives as the message is persisted.
- The thread stream (`/v1/sessions/:id/threads/:thread_id/stream`) is the same stream and takes the same parameter.

```text
event: span.model_request_start data: {"id":"sevt_ps40",...}
event: event_start    data: {"event":{"id":"sevt_kp40","type":"agent.thinking"},"type":"event_start"}
event: agent.thinking data: {"id":"sevt_kp40","processed_at":"…","type":"agent.thinking"}
event: event_start    data: {"event":{"id":"sevt_mp40","type":"agent.message"},"type":"event_start"}
```

**`agent.thinking`.** A model response with thinking blocks gets one buffered `agent.thinking` (`id`, `processed_at`,
`type`; no thinking content, as at Anthropic) in the event list and the stream, between its
`span.model_request_start` and its `agent.message`. Its id is `sevt_kp<seq>` of the message the request answers, so a
live stream can name it before the response is written. camelRun counts the response's thinking blocks
(`content.thinking` of the history read with usage); their text stays private. One event per response, also when a
response has several thinking blocks.

## Images

An image block in `user.message` may have a `base64`, `url` or `file` (Files API id) source, as at Anthropic.

- Checks, before anything is stored: a PNG, JPEG, GIF or WebP whose header matches `media_type`, structurally
  intact (`imageIntact`), at most 5 MB; at most 20 images per message; a send body at most 16 MB. A URL goes through
  the SSRF guard (https, public hosts) on the request and on each of at most 3 redirects, 15 s, 5 MB read.
- A session whose model takes no image input gets a 400 naming the model. The answer comes from what the run's
  model list is built from: the catalog entry for exactly that `provider/model`, OpenRouter's table, or the
  tenant's declared `models` spec (`input`; text only when left out). A model none of them knows is a 400 too: its
  inputs are not guessed.
- Inline images (base64, URL) are stored as Files API files scoped to the session (`scope: { type: "session", id }`,
  listed with `GET /v1/files?scope_id=<session id>`). Each image is written to the session agent's lineage on its
  own ref, `refs/cma/uploads` (the workspace branch is untouched), and the run starts with them as `files`.
- From there it is camelRun's attachment path: the image is fitted to the model's limits and stored in R2
  (`verifyRunFiles`), and a provider that refuses an image gets the turn retried without it and the image
  quarantined (`isPoisonedImageError`).
- The event list shows the message's images as `{ type: "image", source: { type: "file", file_id } }`; the send
  response echoes the content as sent.
- Document blocks are refused with a 400.

## Files and session resources

`/v1/files`: upload (multipart `file`, optional `expires_in_seconds` 3,600-7,776,000), list (newest first, `limit`,
`page`/`next_page`, up to 100 `ids[]`, `scope_id`; the page also has `has_more`, `first_id`, `last_id`), retrieve
and delete (`file_deleted`), with Anthropic's object (`id`, `type`, `filename`, `mime_type`, `size_bytes`,
`created_at`, `downloadable: false`, `expires_at`, `scope`). At most 32 MB a file (Anthropic: 500 MB); filenames as
Anthropic validates them. As at Anthropic, uploaded files are not downloadable (`GET …/content` is a 400), and an
expired file reads as not found when used. `before_id`/`after_id` are a 400 (use `page`). Files are per tenant.

Session resources: `type: "file"` in `POST /v1/sessions` `resources` or `POST /v1/sessions/:id/resources`, list,
retrieve and delete (`session_resource_deleted`), at most 500 a session. Managed Agents mounts a file at
`/mnt/session/uploads/<mount_path>` (default `/mnt/session/uploads/<file_id>`); camelRun writes it to the same path
below `/workspace`, on the session agent's workspace branch, as the agent (a running workspace gets it live). The
first file adds a sentence to the agent's instructions saying where those paths are. Deleting a resource deletes the
file from the workspace.

As at Anthropic, mounting makes a copy of the file for the session: the resource's `file_id` is a new file, not the
upload's id, and its `mount_path` is where the file is in the sandbox, `/mnt/session/uploads/<mount_path>` (a
`mount_path` of `/nested/source.txt` is returned as `/mnt/session/uploads/nested/source.txt`; no `mount_path`:
`/mnt/session/uploads/<uploaded file_id>`), not the path the client sent. The copy is listed with the session's files
(`GET /v1/files?scope_id=<session id>`) next to its outputs, with the upload's `filename`, `mime_type` and
`size_bytes`, `downloadable: false` (its content is a 400, as for the upload), `expires_at: null` and
`scope: { id: <session id>, type: "session" }`. It is a snapshot of the mount: deleting the upload leaves it, and it
can be mounted into another session or used as an image `file` source. Deleting the resource leaves the copy listed
(Anthropic does not document either way). `memory_store` resources are attached when the session is created (Memory stores below);
`POST …/resources` with one is a 400, as at Anthropic. `github_repository` resources: GitHub repositories below.

### GitHub repositories

`{ type: "github_repository", url, authorization_token?, mount_path?, checkout? }` in `POST /v1/sessions` `resources`
clones the repository into the session's workspace, as Managed Agents does. Implementation:
`worker/src/compat/anthropic/github.ts`. Quickstart: [a coding agent with a GitHub
repository](../../../docs/guides/coding-agent-github.md).

- **Input.** As the vendor documents it: `url` is `https://github.com/<owner>/<repo>` without `.git` (SSH and other
  forms are a 400 `invalid_request_error`); `authorization_token` 1-4096 characters (visible ASCII); `mount_path` a
  directory under `/workspace` (default `/workspace/<repo>`); `checkout` `{type: "branch", name}` or
  `{type: "commit", sha}` (7-64 hex), default the repository's default branch. At most 16 repositories a session, no
  two at the same or nested paths, and not in a read-only workspace (403, as for files). Repositories are attached
  when the session is created: `POST …/resources` with one is a 400.
- **Shape.** The resource is the vendor's: `id` (`sesrsc_…`), `type`, `url`, `mount_path`, `checkout` (`null` when
  none was given), `created_at`, `updated_at`. The token is never returned, by any read.
- **The clone.** A real `git clone` in the session agent's own sandbox, as the sandbox user, with the same network
  policy and workspace commit as the agent's `bash` (`AgentDO.runWorkspaceSetup`), so `.git` is a full clone the
  agent commits in, fetches and pushes from, kept in the camelFS workspace across VMs. It starts when the session is
  created; each turn waits for any clone not done yet before the agent runs (the first `user.message` request returns
  once it has), and a clone that failed is tried again at the next turn. It works whatever tools the agent has. The
  agent's instructions list the repositories and where they are.
- **Clone failures** are `session.error` events with the vendor's repository error objects: `type`
  `repository_clone_error`, `repository_authentication_error`, `repository_forbidden_error`,
  `repository_not_found_error` or `repository_checkout_error` (from git's answer), `message` (git's last lines),
  `repository_url`, and `retry_status: { type: "retrying" }`. As at Anthropic the turn goes on without the
  repository. A `limited` environment whose `allowed_hosts` (or package managers) do not reach `github.com` cannot
  clone: one `repository_clone_error` saying so, and no attempt. (Anthropic clones outside the sandbox's networking;
  camelRun's clone is the sandbox's, so `github.com` must be allowed. Pushing needs it at both.)
- **The token.** Sealed (AES-GCM under `VAULT_SECRET`, bound to the tenant and resource id) in its own document, never
  in the session, the agent's config, the sandbox, events, the workspace or logs. The sandbox has a placeholder in
  `CMA_GITHUB_TOKEN_<resource id suffix>`; the clone's `.git/config` sets a credential helper for `github.com` that
  prints that variable (the variable's name, not its value, is in the file). The egress gateway puts the resource's
  current token in place of the placeholder only on HTTPS requests to `github.com` and `api.github.com`, in the
  `Authorization` header only, including inside git's `Authorization: Basic` (decoded, replaced, encoded again; only
  for these bindings). Other headers (GitHub reflects some, such as `X-GitHub-Api-Version`, in responses), other
  hosts, plain HTTP and bodies get the placeholder as it is. Without a token the clone asks for no credentials: a
  public repository clones, a private one is a `repository_authentication_error`, and `git push` fails (the gateway
  refuses it, 502, not sent).
- **`gh` and the GitHub API.** The first repository in `resources` with an `authorization_token` also has its
  placeholder in `GH_TOKEN` and `GITHUB_TOKEN`, so `gh pr create` (which sends `Authorization: token …`), curl
  (`Authorization: Bearer $GITHUB_TOKEN`) and GitHub SDKs reach `api.github.com` with the token, as `gh` just works at
  Anthropic. For another repository use `$CMA_GITHUB_TOKEN_<resource id suffix>`. A vault `environment_variable`
  credential named `GH_TOKEN` or `GITHUB_TOKEN` keeps that name (it wins; the other name still gets the repository's
  placeholder). The choice is made at session create: a token given later by rotation does not move it, and deleting
  that resource makes `gh` requests fail (502) instead of falling back to another repository's token.
- **Commit identity.** Each clone gets `user.name "camelRun Agent"` and
  `user.email agent@users.noreply.run.camelai.com` in its own `.git/config` when no identity (or only a blank one) is
  configured at clone time, so a plain `git commit` works. An identity configured before the clone (e.g. in the
  image) is kept. Being local config, the default beats a later `git config --global`: to change it, run
  `git config user.name/user.email` inside the clone, or use `-c` or `GIT_AUTHOR_*`/`GIT_COMMITTER_*`. The agent's
  instructions say so.
- **Rotation.** `POST /v1/sessions/:id/resources/:resource_id` with `{ authorization_token }` (the only field; another
  is `Failed to parse request body: unknown field`) re-seals the token and answers the resource with a new
  `updated_at`. The gateway reads the token on every request, so the next git request uses the new one, in the same
  sandbox; a resource created without a token can be given one this way. A file resource is a 400 (only GitHub
  resources have tokens); an archived session's is a 400.
- **Delete.** `DELETE …/resources/:id` deletes the token at once (a git request with its placeholder is refused from
  then on, 502) and answers `session_resource_deleted`; the clone stays in the workspace. Archiving a session deletes
  its tokens; deleting it deletes them too.
- **Not done.** Skills in the repository's `.claude/skills` are not loaded (camelRun skills are attached to the agent),
  and clones are not cached across sessions.
- **Rollout.** The bindings are a marked part of the VM's egress key (`github:`, `github+gh:` for the one in
  `GH_TOKEN`), so an agent, lineage or container object on code from before them is `503 sandbox_policy_unconfirmed`
  at session create or refuses the VM (session create checks that the agent object stored exactly the bindings it
  was given, so an older pre-warmed agent that drops `ghEnv` is a 503 too, and the session is not created); a session
  agent from before `runWorkspaceSetup` makes the turn a 503 (`overloaded_error`, nothing sent), never a turn without
  its repositories.

### The session directory and output files

Every session's sandbox has Managed Agents' `/mnt/session` (the agent's `workspace: { sessionDir: true }`): a link to
the workspace's `mnt/session/`, so `/mnt/session/uploads/…` reads the mounted files and `/mnt/session/outputs/` is a
writable directory, for `bash` and for the file tools alike. The same files are at `/workspace/mnt/session/…`.

Files the agent writes under `/mnt/session/outputs/` (subdirectories included) are delivered through the Files API,
scoped to the session, as at Anthropic: `GET /v1/files?scope_id=<session id>` lists them and
`GET /v1/files/<id>/content` downloads them. (The list also has the session's copies of its mounted files, which are
not downloadable; see above.) The object is Anthropic's (`type: "file"`, `filename` the base name,
`mime_type` from the extension, `size_bytes`, `created_at`, `downloadable: true`, `expires_at: null`,
`scope: { id: <session id>, type: "session" }`).

- **When.** A file is published by the first scoped listing after the command or file tool that wrote it committed
  (bash and the file tools commit as they finish), which is before the session goes idle. Anthropic documents a lag
  of up to a few seconds after idle; here there is none, but a write that has not committed is not listed yet.
- **Immutable versions.** Each file is a snapshot of one committed version: its id comes from the session, the path
  and the content hash, and its bytes are read from that commit. Writing the same path again (with other bytes)
  publishes a second file next to the first; the first id keeps downloading the first bytes. Anthropic does not
  document what an overwrite does; this follows its rule that files are never modified.
- **Only the outputs directory.** Nothing else in the workspace is listed.
- **Delete** (`DELETE /v1/files/<id>`) unpublishes that version for good; the file stays in the workspace.
- **Limits:** 500 output files a session (a listing with more is a 413), downloads up to 32 MB a file.
- Only scoped listings publish: an unscoped `GET /v1/files` shows the output files already published.

## Skills

`/v1/skills` and `/v1/skills/:id/versions` take the official SDK's `client.skills` and `client.beta.skills` (SDK
1.14.0 sends no beta header on either) with the current, non-beta shapes: `Skill` (`id`, `created_at`,
`display_name`, `latest_version_id`, `source: { type: "custom" }`, `type`, `updated_at`), `SkillVersion` (`id`,
`created_at`, `description`, `name`, `skill_id`, `type`), `skill_deleted` and `skill_version_deleted`. Ids are
`skill_01…` and `skver_01…` (lowercase). A request with `anthropic-beta: skills-2025-10-02` (the beta shapes:
`display_title`, `latest_version`) is a 400.

- **Create** (`POST /v1/skills`, multipart `files[]` plus optional `display_name`) and **new version**
  (`POST /v1/skills/:id/versions`, `files[]`). Each part's filename is its path. As Anthropic documents: `SKILL.md`
  at the root of the upload, or every file in one top-level directory with `SKILL.md` at its root; the frontmatter
  `name` (else the directory name) is at most 64 lowercase letters, numbers and hyphens and does not contain
  `anthropic` or `claude`; `description` is non-empty, at most 1,024 characters and has no XML tags; `display_name`
  is one line of at most 255 characters and defaults to `name`; the upload is at most 30 MB. A version is a full
  snapshot and its `name` must equal the skill's.
- **List** (`GET /v1/skills`, newest first, `limit` 1-1,000, default 20, `page`/`next_page`), **retrieve**,
  **list versions** (newest first, same paging), **retrieve a version** (`latest` resolves to the newest).
- **Delete** a skill deletes all its versions (and their camelRun skills). Deleting a skill's only version is a 400
  (upload a replacement first, or delete the skill); deleting the latest one moves `latest_version_id` to the newest
  remaining version. The count check, the delete and the move of `latest_version_id` are one TenantDO transaction, so
  two concurrent deletes of a skill's last two versions are one success and one 400, never a skill without a version.
  The version's camelRun skill is removed after that commits; if that fails the response is a 500 that names the slug
  to remove (the version stays deleted). For up to a day after a deploy, an account whose TenantDO still runs older
  code answers a version delete with `503 overloaded_error` and changes nothing.

camelRun's choices where Anthropic documents nothing, or its store differs:

- **Each version is its own camelRun skill.** camelRun skills keep only their newest content, so a version's files are
  written once to the slug `cma/<name>/<version id>` and never overwritten. A pinned `version` runs exactly that
  content. `latest` resolves when the session is created and stays on that version for the session's life (a version
  uploaded later reaches new sessions). The slugs show in `GET /v2/skills`; do not write `cma/…` slugs by hand.
- **camelRun's store limits apply after Anthropic's:** files must be UTF-8 text (a binary file is a 400), at most
  512 KiB in all and 50 files besides `SKILL.md` (a 413 or 400 naming the limit, where Anthropic takes 30 MB), and
  path segments are letters, digits, `.`, `_` and `-`.
- **The agent reads skills with camelRun's skill tools.** A session with skills gets the skills index in its
  instructions and the `read_skill` and `search_skills` tools (whatever its toolset); the files are not mounted under
  `/skills/<name>/` in the sandbox, so a skill's scripts are read, not run in place.
- **References are checked.** Creating or updating an agent, and creating a session (including `agent_with_overrides`
  skills), is a 404 when a referenced skill or pinned version does not exist; a version deleted later makes new
  sessions of an agent pinned to it a 404 (sessions already running drop it from their next run). A `skill_id` that is
  not a Skills API skill is a camelRun skill slug, as before: `version` must be `latest` (or absent) there, since
  `/v2/skills` slugs have no versions (a 400 otherwise), and an id starting `skill_` must name an existing camelRun
  skill (a 404 otherwise).
- **Custom skills only.** `type: "anthropic"` (prebuilt) skills on an agent and `GET /v1/skills?source=anthropic` are
  a 400; the list holds custom skills only.
- **Download** (`GET …/versions/:version/content`, `versions.download`) answers the version's files as a zip, stored
  (not compressed), under one directory named for the skill: `<name>/SKILL.md` and the other files at their uploaded
  paths below it. The files are also readable as the camelRun skill (`GET /v2/skills/<slug>`).
- **Writes take a full-access key**, as `/v2/skills` does; reads take `agent:read`.

## Memory stores

`/v1/memory_stores` with the official SDK (`client.beta.memoryStores`, which sends the `agent-memory-2026-07-22` beta).
camelRun requires no beta header; a memory store call that sends both `agent-memory-2026-07-22` and
`managed-agents-2026-04-01` is a 400, as at Anthropic.

**What a store is here.** Each store is a camelFS repo of the tenant (`/v2/repos`, named `memory-store-<store id>`):
each memory is one file, at its path without the leading `/`. Beside it the facade keeps Managed Agents' objects
(the store, each memory's id, hash, size and current version, and one document per version) in the tenant's compat
documents. Every write to a store holds a lease on the repo's branch, so the API and sessions write one at a time and
a path is never claimed twice. Code: `worker/src/compat/anthropic/memory.ts`.

**Stores.** Create (`name` 1-255 characters without control characters, `description` up to 1,024, `metadata` up to
16 pairs), retrieve, update (`metadata` keys set to `null` are removed; fields left out keep their values), list
(newest first, `limit` up to 100, `page`, `include_archived`, `created_at[gte]`/`created_at[lte]`), archive (one-way;
an archived store cannot be updated, take new memories or be attached to new sessions; its memories can still be read
and deleted) and delete (`memory_store_deleted`: the repo, its memories and versions). Stores are per tenant.

**Memories.** Create (`409 memory_path_conflict_error` with `conflicting_memory_id` and `conflicting_path` when the
path, an ancestor or a descendant is another memory's), retrieve (`view=full` by default), update by id (`content`,
`path` to rename; `precondition: {type: "content_sha256"}` is a `409 memory_precondition_failed_error` on mismatch
unless the memory already is exactly what was asked; an update that changes nothing adds no version), delete
(`expected_content_sha256`), and list (`path_prefix` ending in `/`, `depth` 0 or 1 with `memory_prefix` items, `view`).
Paths and content are validated as Managed Agents documents them: a path starts with `/`, has 1-20 segments (none
empty, `.` or `..`), no control or format characters, NFC, at most 1,024 bytes; content is UTF-8 text of at most
102,400 bytes; a store holds at most 10,000 memories. `content_sha256` is the SHA-256 of the UTF-8 bytes, as there.
Both `POST` (the SDK) and `PATCH` (the skill's endpoint table) update a memory.

**Versions.** Every change adds a `memver_` version (`created`, `modified`, `deleted`), with `created_by` an
`api_actor` (the camelRun key id in `api_key_id`) or a `session_actor`. List (newest first; `memory_id`, `operation`,
`session_id`, `api_key_id`, `created_at[gte]`/`[lte]`; `service_account_id` matches nothing: camelRun has no service
accounts) and retrieve, with each version's content as of that version (`view=full` by default on retrieve). A
version's content is read from the store repo's commit that wrote it.

**Redaction is a 400.** `POST …/memory_versions/:id/redact` answers `invalid_request_error`: a store's history is kept
as camelFS commits, which camelRun cannot rewrite, so one version's content cannot be scrubbed. Delete the memory store
to remove its memories and versions. Version retention: camelRun keeps every version until the store is deleted
(Anthropic keeps them at least 30 days). An account holds at most 100,000 memories and 100,000 memory versions over
all its stores (the facade's per-account document limit); past it, writes are refused with a 429.

**Attaching to a session.** `resources: [{type: "memory_store", memory_store_id, access?, instructions?}]` on
`POST /v1/sessions`, at most 8, each store once, none archived; `instructions` up to 4,096 characters. As at
Anthropic they attach at creation only. The session's resource is Managed Agents' object (`type`, `memory_store_id`,
`access` defaulting to `read_write`, `description` and `name` snapshotted, `instructions`, `mount_path`) and has no
`id`, so `GET/DELETE …/resources/:id` does not address it.

- **Where it is.** `mount_path` is Managed Agents' path, `/mnt/memory/<slug>`, the slug being the store's name
  lowercased with each run of characters other than ASCII letters and digits one hyphen ("Team Notes" is
  `team-notes`). The store is at that path in the sandbox, as at Anthropic, for `bash` and for the file tools alike:
  a session with memory stores gets the agent's `workspace.memoryDir`, and its sandbox links `/mnt/memory` to the
  workspace's `mnt/memory/`, where the store's files are copied. The same files are at
  `/workspace/mnt/memory/<slug>/`. The link is root-owned in a root-owned `/mnt`, so the agent cannot replace,
  remove or redirect it. A session without memory stores has no `/mnt/memory`. The daemon must confirm the link
  before anything runs: a container on a daemon from before it (protocol 6) is replaced, and a mount that does not
  echo `memoryDir` is refused with `503 sandbox_policy_unconfirmed`, never run with the store only below
  `/workspace`. An agent object on code from before it is refused the same way when the session is created (sandbox
  policy 5). The agent's instructions get a section naming each store, its `mount_path`, store id, access, description and
  instructions. Sessions with `memory_store` resources also receive the direct `memory_list`, `memory_read`,
  `memory_write`, and `memory_delete` tools bound to the same stores (honoring `read_only` / `read_write` and
  attributing writes to `session_actor`); sessions without `memory_store` resources do not get those tools. On a camelfs
  backend other than Cloudflare Containers (an external `CAMELFS_URL`, which cannot link `/mnt/session` either) there
  is no link: the stores are only below `/workspace`, and the instructions say so.
- **Read-only is enforced.** A `read_only` store's directory is a read-only path of the session's workspace
  (`workspace.readOnlyPaths`, `lib/workspace-access.ts`): the sandbox mounts it read-only, so nothing the agent runs,
  `bash` included, can change it by either path (`/mnt/memory/<slug>/…` is a link into the same read-only mount, and
  a write there fails with `Read-only file system`), the file tools answer `workspace_read_only`, and the lineage refuses any write the
  session's agent makes there by any path (its holder policy), VM or no VM. The facade writes the store's content
  into a read-only mount with no holder, which the lineage allows only while no workspace VM holds the branch: a
  `read_only` store's later changes reach a session whose VM is running after the VM stops. The session's agent must echo that
  policy back (`lib/sandbox-policy.ts`) before the store is copied in, or the session is deleted and the create
  refused. A `read_write` store in an environment whose workspace (or that path) is read-only
  (`metadata["camelrun.workspace"]`, `camelrun.read_only_paths`) is a 400: attach it `read_only`. The 16 read-only
  paths of a workspace include the environment's and the read-only stores'.
- **When writes reach the store (camelRun's choice; Anthropic's mount is live).** When the session's store is mounted,
  its memories are copied into the workspace. **At the end of each turn** (when the run settles, as an AgentDO alarm
  job that retries until it lands), every file the agent added, changed or removed under a `read_write` mount since
  the last sync becomes a memory change in the store, a version by `session_actor`. Then the mount is made equal to
  the store. **Before each turn starts** (`user.message`), when the store changed since the last sync (the API or
  another session wrote to it), the mount is refreshed the same way. So another session sees this session's writes
  from its next turn, not mid-turn. A file both changed since the last sync ends as this session wrote it (its write
  is applied last); the other write is kept as a version. A rename by the agent is a delete and a create (a new memory
  id).
- **What is not kept.** A file that cannot be a memory (not UTF-8 text, over 102,400 bytes, a path the API refuses,
  the store full, or any write to a store archived since the session started) is not written to the store and is
  removed from the mount at the end of the turn (Anthropic's mount refuses such a write when it happens). Writes
  elsewhere under `/workspace/mnt/memory/` are not synced (Anthropic mounts that parent read-only; camelRun cannot
  make a parent read-only with writable children). A deleted store stops syncing; the session keeps its copy.

**Importing.** The importer copies memory stores (every store, or with `session_ids` the stores those sessions attach)
with each memory's current content (same store ids, new memory ids, one `created` version each). Version history is
not copied, and an imported session does not mount its stores (they attach at creation): the report says so per
session. At most 32 MiB of memory content per import; memories left out are listed on the store's item.

## Threads

Every session has the primary thread `sthr_<session id suffix>`: `GET …/threads/:thread_id` returns it
(`parent_thread_id: null`, the session's agent, status, stats and usage), and its `…/events` and `…/stream` are the
session's events and stream. Archiving the primary thread is a 400 (archive the session instead). A multiagent session
also has a child thread per agent its coordinator started (below); `POST /v1/sessions/:id/threads/:thread_id/archive`
archives an idle child thread (sets `archived_at` and `status: "terminated"`, freezes `stats.duration_seconds`, emits
`session.thread_status_terminated` and the `session.thread_terminated` webhook, and refuses later `send_message` calls
to that child). `GET /v1/sessions/:id/threads` lists the primary thread first, then the child
threads in the order they were started (`statuses` filters; `limit` and `page` page).

## Multiagent sessions

An agent's `multiagent` block is supported for **both** the subagents roster (`delegate` builtin) and dynamic workflow
runs (`multiagent.workflows` on `multiagent_20261001`, backed by camelRun's native workflow fan-out engine). The code is
`v2/worker/src/compat/anthropic/multiagent.ts`, `v2/worker/src/swarm/workflow-step.ts`, and
`v2/worker/src/lib/delegate-roster.ts`; the contract test, with the official SDK, is
`v2/tests/anthropic-compat-multiagent.test.ts`.

**The block.** `multiagent_20261001` is stored with the vendor's defaults filled in (`advisor` disabled; `subagents` and
`workflows` both enabled by default with `inline_agents: {type: "enabled"}` and `predefined_agents: []`), and the older
`{type: "coordinator", agents}` as given. Each roster entry (in `subagents.predefined_agents` or
`workflows.predefined_agents`) is stored as `{id, type: "agent", version}`, with the version pinned when the coordinator
is saved: the latest version then, whether the entry was an id string or an object without `version` (the vendor
documents a bare string as "the latest version"; camelRun pins it at save time so a session's roster cannot change under
it). `{type: "self"}` is stored and returned as `{type: "self"}`. An update that sends the same type merges member by
member, as documented: a key you leave out keeps its value, `null` takes the default, `predefined_agents` replaces the
list, and a member of another `type` replaces the stored one. A change of type replaces the block; `null` removes it. The
vendor's validation is applied: at most 20 entries and one `self`, no agent listed twice, unique names (a `self` entry is
listed under the coordinator's name), no agent named `self`, the coordinator itself only as `self`, and no rostered agent
with a `multiagent` of its own (one level of delegation). With `inline_agents` disabled the roster needs at least one
agent.

**Dynamic workflows (`multiagent.workflows`).** When `workflows` is enabled on `multiagent_20261001`, the session creates
one camelRun definition per workflow roster entry (`<camelrun_agent_key>_w<i>`, `_wself`, `_winline`), equips the session
agent with `builtins: ["workflows"]` (`run_workflow`, `get_workflow`, `stop_workflow`) and `workflowRoster`, and maps
native `workflow_*` events to CMA `workflow_run.*` events (`wrun_*`, `wrph_*`) on the session event list and SSE stream:

| Native camelRun event / state | Managed Agents event / field |
|---|---|
| `workflow_created` | `workflow_run.created` (`workflow_run_id: wrun_...`, non-null `name`, `description`, `phases`) |
| `workflow_status_running` | `workflow_run.status_running` |
| `workflow_status_idle` | `workflow_run.status_idle` (no `stop_reason`, matching the CMA schema) |
| `workflow_phase_started` / `workflow_phase_ended` | `workflow_run.phase_started` / `workflow_run.phase_ended` (`workflow_run_phase_id: wrph_...`, `phase_started_id`) |
| `workflow_child_started` (`retained: true`) + `children.workflow_run_id` | `session.thread_created` (`workflow_run_id: wrun_...`), `session.thread_status_running`, `session.thread_status_idle`, and `workflow_run_id` on `GET /v1/sessions/:id/threads` |
| `workflow_error` | `workflow_run.error` (`timeout_error`, `thread_limit_error`, `max_workflow_runs_error`, `program_error`, `unknown_error`) |
| `workflow_status_ended` | `workflow_run.status_ended` (`result: { type: "completed" \| "stopped" \| "error" }`) |

A session's `budget` automatically caps workflow runs started during its turns (pausing them to `workflow_run.status_idle`
at the budget); raising `budget` (`POST /v1/sessions/:id`) resumes idle workflow runs. Updating a session's agent or
archiving a child thread while a workflow run is open is refused with `400 invalid_request_error`
(`error_code: "workflow_run_open"`). Archiving the session stops all open workflow runs; deleting the session deletes
its workflow roster definitions.

**Intentional differences from Anthropic Managed Agents dynamic workflows:**

- **Per-child branch isolation by default:** Unlike CMA (where all workflow threads share one sandbox filesystem),
  camelRun defaults each child sharing a repo to its own branch (`refs/heads/sub/<slug>`) to prevent `409 ref_leased` and
  file write races across parallel workers. Children return `{ branch, filesChanged }` so the workflow can inspect or
  merge outputs.
- **Native limits chosen for Cloudflare Workers/DO capacity:** up to **16** open workflow runs per agent (vs
  CMA's 10), up to **100** concurrent workers per workflow (vs CMA's 64), **1,000** children per workflow invocation
  (matching CMA's 1,000 agents per run while staying inside Cloudflare Paid plan's 10,000 subrequest budget), and **6 h**
  default / **24 h** max wall time (vs CMA's 24 h default). See `docs/reference/limits.md`.

**Explicit 400s:**

- **The advisor** (`advisor: {type: "enabled"}`, or an advisor entry in a `coordinator` list).
- **`execution_identity: { type: "aws_role" }`**: camelRun runs on Cloudflare Workers and supports `service_account`
  only (refused with 400 rather than silently ignoring IAM role assumption).
- **Members that would need the session's client.** A camelRun child agent cannot hand a custom tool call or a
  confirmation to the session's client yet, so a rostered agent with a `custom` tool or an `always_ask` policy
  (including an MCP toolset left at its `always_ask` default) is refused, and so is a coordinator with one when it has
  `self` or inline agents (they run its tools). Running such a tool unasked would widen the agent's policy. The same
  check runs again when a session starts (`agent_with_overrides` can change the coordinator's tools) and when a
  session's `agent.tools` are updated.
- **Environment packages.** A multiagent session in an environment with `packages` is refused: delegated threads boot
  without the environment's packages yet.

**A session.** Each roster entry becomes a camelRun definition: `<camelrun_agent_key>_a<i>` for a rostered agent (its
model, system prompt, enabled tools, MCP servers and skills), `_self` for the coordinator's copy, `_inline` for agents
the coordinator defines. The session's camelRun agent gets the `delegate` builtin (`delegate`, `spawn_agent`,
`send_message`, `wait_agent`), a `delegateRoster` that lets it start only those definitions, and a note appended to
its instructions that lists them with each agent's name and description (camelRun's equivalent of the vendor's
`list_agents`). Under the roster, `delegate` and `spawn_agent` must name a listed definition; `model` and `key` are
refused; `instructions` is required for the inline definition (it is the inline agent's system prompt) and refused for
the others. A child never delegates further, and takes the session's network policy and read-only workspace. Deleting
the session deletes its definitions. The session's `agent.multiagent` shows each rostered agent's snapshot in
`predefined_agents`.

**Events.** The coordinator's delegation is not a tool use here, as in Managed Agents: its delegate tool calls become
thread events on the primary stream and in the event list.

| camelRun | Primary-thread events |
|---|---|
| `delegate` / `spawn_agent` call | `session.thread_created` (`agent_name`, `workflow_run_id: null`), `agent.thread_message_sent` (the task as `content`, `to_session_thread_id`, `to_agent_name`), `session.thread_status_running` for the child |
| `send_message` call | `agent.thread_message_sent`, then the child's `session.thread_status_running` |
| a report: `delegate`'s result, `wait_agent`'s, or `send_message`'s with `wait` | `agent.thread_message_received` (the child's answer, `from_session_thread_id`, `from_agent_name`), then the child's `session.thread_status_idle` (`end_turn`; `retries_exhausted` when the child's run failed or was cancelled) |

A child thread's id is `sthr_<16 hex>`, from the coordinator's run and tool call, so the stream and the list name it
the same way. A delegate call the roster refuses starts no thread and shows no event (the coordinator gets the tool's
error). `GET …/threads/:thread_id` for a child returns its agent snapshot (the rostered agent's, or for `self` and
inline agents the coordinator's, with an inline agent's `system` being what the coordinator gave it), its
`parent_thread_id` (the primary thread), status, stats and usage. Its `…/events` and `…/stream` are its own: each task
or follow-up from the coordinator is an `agent.thread_message_received` (where the primary thread has `user.message`),
then the child's `agent.message`, tool and span events, with `session.thread_status_running` / `_idle` for the child
and no `session.status_*` or `session.usage` (session-level events stay on the primary thread). Previews
(`event_deltas[]`) on a child's stream are that child's.

`user.interrupt` without `session_thread_id`, or naming the primary thread, stops the coordinator's run and with it
every child it started (as at Anthropic, every thread). Naming a child thread stops only that child; the coordinator's
`delegate` call gets the cancelled run.

**Where camelRun differs (documented choices):**

- Threads share the session's workspace repository, not one live container: a child works on the same repo and branch
  in its own sandbox, so it sees what is committed to the branch when it starts, not the coordinator's uncommitted
  files. Tell the child the paths to read, as the vendor recommends anyway.
- A child's report reaches the coordinator as `delegate`'s (or `wait_agent`'s) tool result; the vendor's
  `send_to_agent` tool is not exposed by name.
- Archiving a child thread is a 400: camelRun keeps a delegated agent for the coordinator's follow-ups until the
  session is deleted. The 25-child-thread limit is not enforced.
- The primary stream shows a child's running and idle status at the coordinator's calls and results; a spawned child
  that finishes is shown idle when the coordinator reads its report (`wait_agent`).

## Importing from Anthropic

`POST /anthropic/v1/_camelrun/import` (a camelRun extension, `*` key):

```json
{ "anthropic_api_key": "sk-ant-…", "include_archived": false, "session_ids": ["sesn_…"], "dry_run": false, "copy_files": false }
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
environments and sessions are copied only with `include_archived: true`, whatever Anthropic's listing returns. A
session's own environment is the exception: one the listing left out (archived) is read by id and imported before
the session, so the session runs under its networking and packages.

A session whose environment Anthropic does not have (or that names none) is copied with its transcript, but its report
item is `needs_action`: camelRun does not know its networking or packages, so it takes no new messages. Reading it
shows `camelrun_needs_action: { type: "environment_missing", message }`, and `POST /v1/sessions/:id/events` answers
`400 invalid_request_error` with the same message. If the environment later exists at Anthropic (restored or
unarchived), importing again with `session_ids: ["<session id>"]` brings it, and the session's next message applies
its policy (as a new session on it gets) and runs. Otherwise start a new session on an environment in camelRun. Until
then the session's camelRun agent has no network access (`network: { allowedHosts: [] }`), so a run started on it
through `/v2` cannot reach anything either.

`dry_run: true` makes the same reads and the same decisions and writes nothing, so its report is what the real run
will report (unless the account changes in between).

A session continues with full context on its next `user.message`. Tool uses still waiting at export time are
dropped, so the transcript ends on a complete turn. Objects that already exist are skipped, so it is safe to
re-run. MCP servers whose URL fails the SSRF guard are dropped with a warning.

`copy_files: true` also copies the files each session wrote to `/mnt/session/outputs/`, the only part of a session
container Anthropic's API exposes (`GET /v1/files?scope_id=<session id>`, then `GET /v1/files/<id>/content`), into a
workspace repo made for the imported session (`POST /v2/repos`, one `POST /v2/repos/:id/write` per file, then the
agent's `repoId`), at `/workspace/outputs/<name>`. Limits: 8 MiB per file, 100 files per session, 32 MiB per request.
Files Anthropic marks not downloadable (uploads, and the session's copies of mounted files, which are reported once,
as the session's resources at their `mount_path`) are not copied, and a session that already exists is never written
to. A dry run lists the files and downloads nothing.

**The report** (`import-report.ts`) is the same for a dry run and a real run:

- `items`: one per agent, agent version, environment, session, vault, vault reference, file, mounted repository and
  memory store, with `status` `imported`, `imported_with_changes`, `skipped` or `needs_action`, a `reason`, and
  `changes`, `next_step` and `docs` where they apply. Files come from the session's Files API listing
  (`source: "session_outputs"`), its mounted resources (`mounted_resource`) and the paths written by `write`, `edit`
  or `apply_patch` in its transcript (`transcript`). The report misses files written any other way.
- `sessions_ready`: per session, `ready_to_use` and its `blockers` (its needs-action items, an unmappable model, a
  custom skill to upload, environment packages).
- `models`: each model id, the camelRun ref it runs as (from `camelModelFor` for this tenant's route), and who uses
  it. A model that cannot run (`camelModelFor` throws, or a platform-billed ref has no price) is `needs_action` with
  `camelrun_model: null`; nothing is substituted.
- `tools`: per agent version (sessions share their version's entries) and per limited environment: toolset tools and
  `always_ask` honoured (MCP per-tool exceptions included); the file suite's all-or-nothing enabling, `auto` policies
  and the MCP credentials not copied, as changes; `web_search` domain limits and `networking:
  limited` as `not_enforced` (the importer takes `networkingEnforced`, false today); dropped prebuilt skills and MCP
  servers. A `multiagent` block is imported with its roster (agent ids and versions kept); dynamic workflows and the
  advisor are turned off and reported as dropped. Each session checks the roster when it starts (Multiagent sessions).
- `not_moved`: always present, whatever the account holds: workspace files, environment packages, vault secrets, MCP
  credentials, memory stores, files, deployments and schedules, skills, each with the next step and a link into the
  user guide.
- `counts`, `checklist` and a plain-text `summary`; `warnings` holds every change and needed action as one line plus
  the not-moved notice, so it is never empty. `agents`, `environments`, `sessions` and `needs_reentry` keep their
  earlier shape.

`v2/tests/anthropic-import-report.test.ts` drives the importer directly with a fake Anthropic API and covers each
part of the report, `copy_files` and its limits.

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
- **Size limits.** Request bodies at most 2 MB (16 MB for sending events, 32 MB for a file upload, 64 KB for the
  importer), 50 events per send, a custom tool result at
  most 1 MB, a facade document at most 512 KB, 100,000 documents per kind per account, `system` 200,000 characters.

## Vaults

`client.beta.vaults` and `client.beta.vaults.credentials` work as at Anthropic, for `static_bearer` credentials (a
token bound to one `mcp_server_url`), `mcp_oauth` credentials (an OAuth access token camelRun refreshes, below) and
`environment_variable` credentials (a secret the sandbox sees only as a placeholder). A session created with
`vault_ids` sends each MCP credential to the MCP server whose URL it is bound to, as `Authorization: Bearer <token>`,
and puts each `environment_variable` credential's placeholder in its sandbox (Environment variable credentials below).
Code: `worker/src/compat/vaults.ts` (shared with the OpenAI facade), `worker/src/compat/vault-oauth.ts` (the refresh),
`worker/src/compat/anthropic/vaults.ts` and `worker/src/lib/egress-secrets.ts`.

| Anthropic | camelRun |
|---|---|
| `POST/GET /v1/vaults`, `GET/POST/DELETE /v1/vaults/:id`, `…/archive` | Supported. `display_name` (required, 1 to 255 characters), `metadata` (16 keys; `null` deletes a key on update). Lists are newest first, `include_archived` |
| `POST/GET /v1/vaults/:id/credentials`, `GET/POST/DELETE …/credentials/:id`, `…/archive` | `static_bearer` supported. `token` and `display_name` and `metadata` can be updated; `mcp_server_url` is fixed (400) |
| `auth.type: "mcp_oauth"` | Supported: `access_token`, `expires_at` (must be in the future), `refresh` (`client_id`, `refresh_token`, `token_endpoint`, `token_endpoint_auth` `none`, `client_secret_basic` or `client_secret_post`, `scope`, `resource`). Update: `access_token` (keeps the stored expiry unless `expires_at` is sent), `expires_at`, `refresh.refresh_token`, `refresh.scope` (`""` clears it), `refresh.token_endpoint_auth.client_secret` (the credential keeps its method). `mcp_server_url`, `token_endpoint`, `client_id` and `resource` are fixed (400) |
| `auth.type: "environment_variable"` | Supported: `secret_name`, `secret_value`, `networking` (`unrestricted`, or `limited` with 1 to 16 `allowed_hosts`) and `injection_location` (`header`, `body`). `secret_value`, `networking` and `injection_location` can be updated; `secret_name` is fixed (400) |
| `…/credentials/:id/mcp_oauth_validate` | Supported (OAuth refresh below). A `static_bearer` credential is a `400` |
| `vault_ids` on `POST /v1/sessions` | Supported. On session update it is a `400`, as at Anthropic (create-only) |

As at Anthropic:

- Secrets are write-only. A credential read has `auth: { type, mcp_server_url }` and nothing else of the token; an
  `mcp_oauth` read adds `expires_at` and `refresh` without `refresh_token` or `client_secret`
  (`token_endpoint_auth: { type }` only).
- `mcp_server_url` is unique among a vault's active credentials (`409` for a second one), and a vault holds at most
  20 active credentials (`400` for the 21st). Archiving a credential purges its token and frees its URL; archiving a
  vault archives each of its credentials. Delete removes the record.
- Matching is normalized: scheme and host lowercased, a default port and trailing slashes dropped; another path,
  subdomain or port does not match. When several vaults of a session match a server, the first vault in `vault_ids`
  wins. A server no credential matches connects without one. Credentials are not validated when stored: a wrong
  token fails at the MCP server.
- An unknown vault id in `vault_ids` is a `404`, an archived vault a `400`; the session is not created.

camelRun's choices (Anthropic documents none):

- **When credentials take effect.** At session creation, and again before each event the facade takes for the
  session (`user.message`, a tool result or confirmation): a rotated token, an archived or deleted credential, or a
  new credential for one of the session's servers applies from the next turn, without a restart (Anthropic
  "re-resolves periodically"). A turn already running keeps the header it started with. A session update that
  replaces `mcp_servers` binds the new servers too. The re-check costs two TenantDO reads per vault per send, only for
  sessions with vaults (and one definition read per roster entry in a multiagent session).
- **Multiagent threads.** As at Anthropic, vault credentials apply to every thread: each roster definition of a
  multiagent session (`cma_<session id>_*`, one per session) gets the credentials for its own MCP servers, by the
  same matching rule. A re-resolution updates the definitions, so a thread started afterwards uses the current
  credential; a child thread already started keeps the header it was created with until the session ends.
- **Where the token goes.** It becomes the MCP server's `Authorization` header on the session's camelRun agent
  (replacing one set through `/v2`), exactly like an MCP header set through `/v2`: stored with the agent, redacted on
  every read (`"***"`), sent only to that server's origin, never into the sandbox, never logged. MCP calls follow
  up to 5 redirects, but the header goes only to the server's own origin: a hop to another origin is sent without
  it, and the run records a `run_warning` (`mcp_redirect_credentials_dropped`).
- **Storage.** Vaults and credentials are facade documents in the caller's TenantDO (`cma.vault`,
  `cma.vault_credential`, and `cma.vault_key`, one row per active (vault, URL) pair, written only if absent, which
  makes the 409 exact). The token is sealed with `VAULT_SECRET` (AES-GCM) with the tenant and credential id as
  additional data, so a sealed value copied to another record does not open. Ids are `vlt_01…` and `vcrd_01…`. At most
  20 vaults per session.
- **Network policy still applies.** A limited environment's MCP servers must be on its `allowed_hosts` (or
  `allow_mcp_servers: true`) whether or not a vault supplies their credential; a vault never widens where a session
  can connect. MCP URLs in credentials go through the same SSRF guard as agents' (https, no private hosts).

### OAuth refresh (`mcp_oauth`)

As Anthropic documents it, camelRun refreshes an `mcp_oauth` credential that has a `refresh` block, and a
re-resolution refreshes an access token that has expired. The exchange is RFC 6749's refresh grant
(`grant_type=refresh_token`) at the credential's `token_endpoint`: `none` sends `client_id` in the body,
`client_secret_basic` sends HTTP Basic credentials, `client_secret_post` sends `client_id` and `client_secret` in the
body; `scope` and `resource` (RFC 8707) are sent when set. A `refresh_token` in the response replaces the stored one
(rotation), `expires_in` sets the new `expires_at` (none: `null`), and `updated_at` moves.

- **When.** Before a turn, when the access token expires within 5 minutes (the facade re-resolves a session's
  credentials before each event, above), and when the MCP server answers 401 to a request that carried the vault's
  token: the agent's MCP client asks for a new token and retries that request once. A 401 with a token that another
  request already replaced takes the stored one without an exchange.
- **One exchange at a time.** Every refresh of a credential runs in the account's TenantDO, which runs at most one
  exchange per credential; concurrent 401s and validations wait for it and share its token, so a rotating refresh token
  is never spent twice. The write back is compare-and-set on the credential: an update, archive or delete made during
  the exchange wins over it.
- **The token endpoint.** It passes the SSRF guard when the credential is created and again on every exchange (https,
  public host, no credentials in the URL); no redirect is followed; 10 s deadline; the response is read up to 64 KB.
- **Failures are named on the MCP call.** A refused refresh (a 4xx from the token endpoint, a response without an
  `access_token`, a token type other than bearer), or a 401 on a credential with no refresh token, fails the MCP call
  with `mcp_oauth_reauth_required` and marks the credential as needing re-authorization: no further exchange is made
  for it until its `access_token`, `refresh_token` or `client_secret` is updated (or `mcp_oauth_validate` refreshes
  it). A transient failure (5xx, 429, network error, deadline) fails the call with `mcp_oauth_refresh_failed` and is
  not marked; the next call tries again. A failure while the run loads the server's tools is a `run_warning`
  (`mcp_server_unavailable`) naming the same error. The error text never holds a token. Anthropic's
  `vault_credential.refresh_failed` webhook is sent when the token endpoint refuses a refresh (Webhooks below); the mark is not on
  the credential read (the SDK's shape has no field for it): `mcp_oauth_validate` reports it.
- **`mcp_oauth_validate`.** One MCP `initialize` with the stored token. `valid` when the server accepts it. On a 401
  (or a 403 asking for more scope) the refresh token is exchanged, even for a marked credential: `invalid` when the
  token endpoint refused it or there is no refresh token (`refresh.status: no_refresh_token`), `unknown` when the
  refresh succeeded (the new token is not tested, as at Anthropic) or failed transiently. `unknown` too for a network
  error or another server error. `http_response` bodies are truncated at 2,048 characters and scrubbed: JSON members
  named like a token or secret, and the credential's own secrets, become `[redacted]`. An archived credential is
  `invalid` with no probe.
- **Storage.** The access token, refresh token and client secret are sealed separately (AES-GCM, `VAULT_SECRET`,
  bound to the tenant, the credential and the field). Archiving purges all three.
- **Rollout.** An `mcp_oauth` create or update is refused with `503 overloaded_error` while the account's object still
  runs code from before this feature (Durable Object updates are deferred up to 24 hours); nothing is stored. An
  agent object on older code sends the stored token without the 401 refresh; the refresh before a turn still runs.

### Environment variable credentials

```python
client.beta.vaults.credentials.create(
    vault_id=vault.id,
    auth={
        "type": "environment_variable",
        "secret_name": "NOTION_API_KEY",
        "secret_value": "ntn_...",
        "networking": {"type": "limited", "allowed_hosts": ["api.notion.com"]},
        "injection_location": {"header": True},
    },
)
```

As at Anthropic:

- **The sandbox holds a placeholder.** In a session with the credential's vault, `$NOTION_API_KEY` in bash is an
  opaque value (`camelrun_ph_` and 43 random characters), never the secret. Each session gets its own placeholder per
  credential; it starts with `camelrun_ph_` so a leaked one is easy to find.
- **Substituted at egress.** When the sandbox sends an HTTPS request to a host the credential's `networking` allows,
  camelRun's egress gateway replaces the placeholder with the secret, in request headers when `injection_location.header`
  and in the body when `injection_location.body`. To any other host, or in a location that is off, the placeholder goes
  out as it is. `allowed_hosts` entries are a bare host name (exact), an IPv4 address or `*.example.com` (subdomains,
  not `example.com` itself); no scheme, port, path or IPv6. `unrestricted` substitutes for every host the environment
  reaches.
- **`injection_location`.** On create, omitted means both locations; an object's missing fields are `false`. On update,
  each given field replaces the stored one. `null` (the object or a field) is a `400` ("omit the field instead"), and so
  is a result with neither location. Reads return both fields.
- **`secret_name`** is unique among a vault's active credentials (`409`), fixed after create, and must be ASCII letters,
  digits and underscores, not starting with a digit. Names the sandbox needs are a `400`: `PATH`, `HOME`, the proxy and
  CA variables (`HTTPS_PROXY`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, …) and the `CAMELFS_`, `CAMELRUN_`, `CODEX_` and
  `CMA_GITHUB_TOKEN_` (GitHub repositories) prefixes. When several vaults of a session have the name, the first vault in `vault_ids` wins.
- **What does not work** (as at Anthropic): clients that compute something from the secret (a request signature such as
  AWS SigV4, `Authorization: Basic` with the placeholder inside base64) or validate its format locally; a token the
  service returns (an OAuth exchange) arrives in the sandbox as it is.
- **Both networks apply.** The environment's own `networking` decides what the sandbox can reach; the credential's
  decides where the secret goes.

camelRun's choices:

- **Rotation takes effect on the next request.** The gateway reads and decrypts the credential for each request that
  carries its placeholder, so a new `secret_value`, `networking` or `injection_location` applies to the next request of
  a running session, mid-turn included. A credential added to a session's vault, or archived or deleted, changes the
  sandbox's variables at the session's next event (the placeholder of a credential that stays is kept).
- **No silent fallback.** When a request carries the placeholder of a credential that is archived or deleted, or whose
  secret does not decrypt, or the vault cannot be read, the gateway does not send it: the sandbox gets `502` with
  `X-Camelrun-Egress: credential_unavailable` and a message naming the variable.
- **HTTPS only.** Plain HTTP is never substituted. Every HTTPS request of the session's VM goes through the gateway,
  under `unrestricted` environment networking too (any host stays reachable; other protocols leave directly as
  before), so the VM trusts the platform's interception CA (`SSL_CERT_FILE` and the other CA variables are set as
  under limited networking). Request bodies up to 8 MiB are substituted whole (exact `Content-Length`); larger or
  unknown-length bodies stream (chunked).
- **Multiagent threads** inherit the session agent's variables (same placeholders), as vault credentials apply to
  every thread at Anthropic.
- **Where the secret lives.** Sealed in the vault (`VAULT_SECRET`, AES-GCM, bound to the tenant, facade and credential
  id), and decrypted only in the gateway for the request it goes into. It is never in the sandbox, the agent's config
  (which holds the name, placeholder and credential id: `egressSecrets` on `GET /v2/agents/:key`), run events, the
  workspace or logs. A service that echoes the secret back in its response does put it in the sandbox: camelRun does
  not rewrite responses.

## Networking

`networking: { type: "unrestricted" }` (the default) changes nothing. `networking: { type: "limited", allowed_hosts,
allow_package_managers, allow_mcp_servers }` is enforced for every session created on the environment: the session
agent gets `network: { allowedHosts, packageManagers }` (`/v2` agent config, `v2/worker/src/lib/network-policy.ts`).
As on Anthropic it covers the sandbox and the web tools:

- **The sandbox (bash).** The VM's container starts with its internet off (`enableInternet: false`). Every HTTP
  (port 80) and HTTPS (port 443) request goes to `CamelfsEgressGateway` (`interceptAllOutboundHttp` and
  `interceptOutboundHttps("*")`), which forwards a request only when the host of its URL is allowed, and answers
  `403` naming the host otherwise. Nothing else leaves: no other port or protocol (ssh, raw TCP, UDP), no raw IP
  address, and DNS never reaches a public resolver: the platform answers every DNS query itself (UDP port 53 to any
  server included) with a placeholder address, so a name that does not exist still resolves, and TCP port 53 has no
  route. A TCP connection to port 80 or 443 of any address is accepted by the platform's interceptor, never by that
  address, and goes nowhere unless the gateway allows its host. Verified on the pilot on 2026-12-01. The gateway checks the URL it forwards to (from the Host header), not the TLS server name, and
  returns redirects to the container, whose next request is checked again. HTTPS works because the platform
  re-signs it with an interception CA that the container trusts: it is added to the system store before the first
  command, and `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `PIP_CERT`, `GIT_SSL_CAINFO`,
  `CARGO_HTTP_CAINFO`, `npm_config_cafile` and `NODE_EXTRA_CA_CERTS` point the usual tools at it. A container that
  cannot install the CA fails to start rather than run.
- **`allow_package_managers: true`** adds the package registries and code hosts Anthropic documents (npm, PyPI,
  crates.io, Go proxy, Maven and Gradle, RubyGems, Packagist, Ubuntu apt, Docker and GitHub registries, GitHub,
  GitLab, Bitbucket) to the sandbox, plus `deb.debian.org` and `security.debian.org` (camelRun's image is Debian).
  The list is `PACKAGE_MANAGER_HOSTS`. Hosts are allowed for every operation, so `git push` to github.com works too.
- **`web_fetch`** fetches only allowed hosts and checks each redirect hop; another host is an error result. **`web_search`**
  leaves out results on other hosts, and with no allowed host runs no search. The package-manager hosts do not
  apply to them, as on Anthropic.
- **MCP servers.** With `allow_mcp_servers: false`, creating a session whose agent has an MCP server off the allowed
  hosts fails with `400`, as on Anthropic.
- **Browser.** The Managed Agents toolset has no browser, so a session never has one. On `/v2`, `network` together
  with the `browser` builtin is refused with `400`: a browser loads pages, scripts and subresources from any host
  (and with `cdp` it is the account's own), so checking the navigation URL would not keep it to the allowed hosts.
- **Hosts.** `example.com` matches only itself; `*.example.com` matches its subdomains. A scheme, port, path or IP
  address is refused with `400`.
- **When it applies.** The environment is read when a session is created; the session keeps that policy. A VM booted
  under one policy is never reused under another (its workspace is committed and a new VM boots). A limited VM's container starts with its internet off and its egress intercepts set, and `vm_boot` reports its boot as `limited`. Every hop confirms the policy it applied (the agent's object, the lineage, the container, the daemon), so a Durable Object still on code from before the policy, during a rollout, refuses the boot (`503 sandbox_policy_unconfirmed`) instead of running it open. A delegated child
  agent takes its parent's policy. A camelfs backend that cannot limit egress (a local daemon override, or a
  non-Cloudflare camelfs) refuses to boot a limited VM, so bash fails with `network_policy_unsupported` instead of
  running unrestricted.
- **Imports.** An imported environment keeps its networking (one that does not parse is stored as `limited` with no
  hosts, never as unrestricted). An imported session runs under its environment's networking. One whose environment
  is unknown is `needs_action` and takes no new messages until the environment is imported (see the importer).

### Packages

`config.packages.{apt,pip,npm,cargo,go}` install once per environment (and image), in Anthropic's order (apt first).
pip, npm, cargo and go install as the sandbox user (uid 1000, with `no_new_privs`; never as root), into `/opt/camelrun/env`, which is on `PATH` in every session: pip into a venv, npm
globally under the prefix, cargo and go into it (camelRun fetches rustup or the Go toolchain when the image has none).
The container is then snapshotted and every session's VM boots from the snapshot, so only the first session waits for
the install. A build that fails fails the session's commands with `409 environment_failed` and the install log's tail;
nothing runs on the bare image instead.

- `limited` networking needs `allow_package_managers: true` (`400` otherwise), as on Anthropic: the install reaches
  only the package-manager hosts.
- `apt`: any Debian trixie package, pinned as at Anthropic with `"name=version"` (`400` for anything outside Debian's
  name and version grammar: an architecture, release, URL, `.deb`, PPA or option). They come only from Debian's signed
  archive on the Debian CDN (`deb.debian.org`); the exact versions the first build installed are recorded with the
  environment and pinned on rebuilds. `apt-get install --no-install-recommends` runs as root **at build
  time only**, in a build container that reaches only the Debian mirror; sessions run as uid 1000 under the
  environment's networking, unchanged. Setuid bits the packages add are stripped. Packages the image already has
  (`git`, `curl`, `jq`, `build-essential`, `python3`, `ripgrep`, …) need no install. A package Debian does not have
  fails the build with `environment_package_not_found`, an apt failure with `environment_package_install_failed`, a
  package that would break the sandbox (writing `/etc/ld.so.preload`) with `environment_package_unsafe`: a session's
  commands then fail with `409 environment_failed`, the code and apt's message clipped. See
  `v2/docs/CAMELFS_SECURITY.md`.
- `gem`: `400`: the image has no Ruby.
- Imported environments with packages camelRun cannot install are stored and reported `needs_action`, and refuse new
  sessions until they change; the imported sessions' transcripts are still copied.

## Outcomes

`user.define_outcome` (`description`, `rubric` as `{type: "text", content}` or `{type: "file", file_id}`,
`max_iterations` 1 to 20, default 3) starts the work at once, as at Anthropic; no `user.message` is needed. It is
echoed with an `outcome_id` (`outc_…`). The session's run is graded by camelRun's outcome grader
(`worker/src/pi/outcome-grader.ts`, native `outcome` on runs in `API_V2.md`):

- **The agent** gets the description and the rubric as its prompt (camelRun's choice: Anthropic does not say what its
  agent sees of the rubric).
- **The grader** is a separate request to the session's model, with its own context: a fixed system prompt and one
  message with the description, the rubric, the run's work log (the agent's messages, tool calls and tool results
  since the outcome started, newest kept up to 120,000 characters) and the final answer. It does not read the
  workspace: a criterion about a file is judged from what the work log shows of it. Its requests are billed to the
  session like the agent's, count toward the session's `budget` and `usage`, and are not `span.model_request_*`.
- **Each final answer is one iteration.** `span.outcome_evaluation_start` (`iteration`, 0-based) and
  `span.outcome_evaluation_end` (`result`, `explanation`, `usage` of the grader request) follow the answer. On
  `needs_revision` the explanation goes back to the agent and it works again; on the last iteration the result is
  `max_iterations_reached` and the agent gets one ungraded turn to wrap up; `satisfied` and `failed` end the turn.
  `span.outcome_evaluation_ongoing` is not sent (the grader is one request; there is no heartbeat to report).
- **`user.interrupt`** ends the outcome with `result: "interrupted"` (`outcome_evaluation_start_id` empty when no
  evaluation had started).
- **One outcome at a time.** A `user.define_outcome` while one is in progress, or while a call waits on a custom
  tool result or confirmation, is a `400`. A `user.message` sent during an outcome waits for it to end (camelRun
  queues it as the next turn) instead of steering it.
- **`outcome_evaluations`** on the session: one entry per outcome in camelRun's recent-run window (64 runs), with
  `result` `pending`, `running` or `evaluating` while it runs.
- **No verdict is invented.** A grader request that fails twice, or answers without a valid verdict, ends the
  evaluation with `result: "failed"` and an explanation starting `The grader could not evaluate this iteration`, and
  the turn with `session.error` (camelRun code `outcome_grader_failed`).
- `initial_events` may hold one `user.define_outcome`; two, or an invalid one, reject the create before the session
  exists. The echo's `max_iterations` is what was sent (`null` when left out; the default 3 applies).
- Refused with `400`: any other rubric `type`, a file rubric that is not UTF-8 text, unknown fields, a description
  over 20,000 or a rubric over 100,000 characters (camelRun's limits; Anthropic documents none).

## Webhooks

camelRun sends Managed Agents' webhooks: the event names, payloads and signatures of
[Subscribe to webhooks](https://platform.claude.com/docs/en/managed-agents/webhooks). A delivery is

```json
{ "type": "event", "id": "whe_…", "created_at": "2026-12-04T10:00:00.000Z",
  "data": { "type": "session.status_idled", "id": "sesn_01…", "organization_id": "<tenant id>", "workspace_id": "<tenant id>" } }
```

with `webhook-id` (the event id), `webhook-timestamp` and `webhook-signature` headers (Standard Webhooks,
HMAC-SHA256 with the endpoint's `whsec_` secret). `client.beta.webhooks.unwrap()` in the official SDKs verifies it
(`ANTHROPIC_WEBHOOK_SIGNING_KEY` set to the secret). camelRun has one Managed Agents workspace per account, so
`organization_id` and `workspace_id` are both the camelRun tenant id. `vault_credential.*` events carry `vault_id` and
`session.thread_*` events `session_thread_id`, as at Anthropic.

### Registering an endpoint (camelRun extension)

Anthropic registers workspace endpoints in its Console and has no API for them. camelRun's API takes the shape of
Anthropic's organization webhook endpoints (`client.beta.organization.webhooks`), under the facade's extension path,
with a full-access (`*`) key:

| Route | |
|---|---|
| `POST /anthropic/v1/_camelrun/webhooks` | `url`, `enabled_events` (at least one Managed Agents event type), `name`, `description`. Returns the endpoint with `signing_secret` |
| `GET /anthropic/v1/_camelrun/webhooks` | Newest first (`order`), `limit` (1 to 100), `after_id`, `before_id`; `data`, `has_more`, `first_id`, `last_id` |
| `GET /anthropic/v1/_camelrun/webhooks/{id}` | The endpoint: `id`, `url`, `name`, `description`, `enabled_events`, `state` (`enabled`, `disabled`), `disabled_reason`, `created_at`, `updated_at`, and camelRun's `camelrun_last_delivery` (the latest attempt: `at`, `event_id`, `event_type`, `ok`, `status`, `error`, `attempt`, `duration_ms`) and `camelrun_consecutive_failures` |
| `POST /anthropic/v1/_camelrun/webhooks/{id}` | Changes only what is sent: `url`, `name`, `description`, `enabled_events` (replaces the set; `[]` leaves it), `state` (`enabled` clears `disabled_reason`) |
| `DELETE /anthropic/v1/_camelrun/webhooks/{id}` | `{ "id", "type": "webhook_endpoint_deleted" }` |
| `POST /anthropic/v1/_camelrun/webhooks/{id}/regenerate_signing_secret` | `{ "signing_secret" }`; the old secret stops working at once |
| `POST /anthropic/v1/_camelrun/webhooks/{id}/test` | One signed `webhook.test` event (`data.id` is the endpoint), enabled or not; returns the recorded `delivery` |

```ts
const endpoint = await client.post("/v1/_camelrun/webhooks", {
  body: { url: "https://example.com/anthropic-webhooks", enabled_events: ["session.status_idled", "session.status_terminated"] },
});
// endpoint.signing_secret: store it now; no read returns it again.
```

- **URL.** `https://` on port 443, no credentials, a public host: the SSRF guard (`assertSafeWebhookUrl`) on create and
  update, and again before every delivery.
- **Limits.** 32 endpoints per account, enabled or disabled. `name` up to 255 characters, `description` up to 1,024.
- **Secret.** A 32-byte `whsec_` secret, sealed at rest (AES-GCM, `VAULT_SECRET`). Only create and regenerate return
  it, as at Anthropic. It cannot be set.
- **Separate from `/v2/webhooks`.** These endpoints get only Managed Agents events, and camelRun's own webhooks
  (`run.completed`, `*`) never get them.

### Events

| Event | When camelRun sends it |
|---|---|
| `session.status_run_started` | A turn of the session starts, or resumes after a tool confirmation or custom tool result |
| `session.status_idled` | A turn ends: done, interrupted, failed (the stream's `retries_exhausted`), or waiting on a `user.tool_confirmation` or `user.custom_tool_result` |
| `session.budget_reached` | A turn is stopped by the session's `budget`; once per budget value (changing the budget arms it again) |
| `session.status_terminated` | The session is archived |
| `session.thread_created` | The coordinator of a multiagent session starts a child thread |
| `session.thread_idled` | A coordinator waiting on a child thread is told the child's turn ended |
| `session.outcome_evaluation_ended` | The grader finishes one iteration of a `user.define_outcome` |
| `session.updated` | `POST /v1/sessions/{id}` changed at least one field |
| `session.deleted` | The session is deleted |
| `agent.created`, `agent.updated`, `agent.archived` | Create; an update that makes a new version; the first archive |
| `environment.created`, `environment.updated`, `environment.archived`, `environment.deleted` | Create; an update that changed a field; the first archive; delete |
| `vault.created`, `vault.archived`, `vault.deleted` | Archive and delete also send `vault_credential.archived` / `.deleted` for each credential |
| `vault_credential.created`, `.archived`, `.deleted` | Directly or through the vault |
| `vault_credential.refresh_failed` | The token endpoint refused an `mcp_oauth` refresh (the credential is marked for re-authorization) |
| `memory_store.created`, `.archived`, `.deleted` | Create; the first archive; delete |
| `deployment.*`, `deployment_run.*` | Each deployment's lifecycle change (`created`, `updated`, `paused`, `unpaused`, `archived`, `deleted`) and each scheduled run's `started` and `succeeded` or `failed` (manual runs raise none, as at Anthropic). A run's events have stable ids, so a retried step of the slot's task raises the same event (Deployments below) |

Not sent: `session.status_rescheduled` (camelRun does not retry a failed turn), `session.thread_terminated` (a child
thread cannot be archived, and a failed child idles, as in the event stream), `agent.deleted` (agents cannot be
deleted). `session.thread_idled` needs a waiting coordinator: a child whose result is collected later with
`wait_agent` sends none. Events of `/v1/_camelrun/import` are not sent.

### Delivery

- An event goes to the endpoints that are enabled and subscribed to its type when it is raised; nothing is queued
  when none is. Raising it is one TenantDO call (`emitCmaWebhooks`) that puts one events-queue message per endpoint,
  so each endpoint retries on its own and every endpoint gets the same event id.
- Delivery is camelRun's native webhook delivery: 10 s deadline, no redirects, the latest attempt recorded on the
  endpoint, and the events queue's retries (5 retries, 30 s doubling to 15 minutes; a 429's or 503's `Retry-After`
  wins), then its dead-letter queue (logged, counted, an ops alert with ids only). Anthropic makes three attempts
  between 5 and 120 s apart; camelRun keeps its own policy. Any non-2xx is retried, as at Anthropic.
- A 3xx, or a URL that fails the SSRF guard at send time, disables the endpoint at once with Anthropic's reasons
  (`auto-disabled: endpoint URL returned a redirect (3xx)`, `auto-disabled: endpoint URL resolved to an invalid
  address`) and is not retried. camelRun does not auto-disable after sustained failures; `camelrun_consecutive_failures`
  shows them.
- An endpoint disabled or deleted after an event was raised gets neither it nor its retries, and events raised while it
  was disabled are not replayed. The `webhook-timestamp` is signed again on every attempt.
- An event that could not be raised (a TenantDO error) is logged and counted (`outbound_delivery_dropped`), never
  dropped silently.

### Version skew

TenantDOs and AgentDOs take new code up to 24 hours after a deploy (deferred updates). An account whose TenantDO is
still on older code answers its webhook routes with `503` and holds no endpoint, so its objects raise nothing. Session
events are raised by the session's AgentDO once it runs this code; until then its turns send none.

## Deployments

A deployment (`client.beta.deployments`) runs an agent on a cron schedule: each run creates a session with the
deployment's agent version, environment, resources, vaults, `async_tools` and `budget`, and sends its `initial_events`.
Changing `async_tools` affects future sessions only. See `worker/src/compat/anthropic/deployments.ts`.

- **Schedule.** `schedule: { type: "cron", expression, timezone }`: a 5-field POSIX cron (`0`–`7` day-of-week, no
  seconds, `L`, `W`, `#`, `?` or `@daily`) and an IANA timezone, matched on wall-clock time: a time a spring-forward day
  skips does not fire, one a fall-back day repeats fires twice. `upcoming_runs_at` lists the next five (none once
  archived); `last_run_at` is when the latest scheduled run started (manual runs leave it). camelRun adds no jitter. A
  deployment without a schedule is manual-only. At most 1,000 scheduled deployments per account.
- **How a slot runs.** The schedule is the account's TenantDO facade timer (`cma.deployment`). When it is due, its
  handler starts the slot's durable task, `AnthropicDeploymentWorkflow` (instance `cmad-<tenant>-<deployment>-<slot>`),
  on Cloudflare Workflows (`ANTHROPIC_DEPLOYMENT_WORKFLOW`) or, self-hosted, on `DurableTaskDO`, and arms the next
  slot. The task checks the deployment, creates the session through the facade's own `POST /v1/sessions` with the run
  id as its `Idempotency-Key`, sends the initial events once, and records the run. The instance id, the run id and
  the session's key all come from the slot, so a retried alarm, a retried step, an outage or a lost response gives one
  run and one session. A slot that fires late (an outage, or a TenantDO still on code from before deployments, which
  has no handler for the timer and retries it every minute) runs once, late; missed slots are not backfilled.
- **Admission and billing.** Each run creates its session as the deployment's own camelRun key
  (`anthropic-deployment:<id>`, created with the deployment and deleted when it is archived or deleted), through the
  same routes as a client: the same admission, slots, billing and the deployment's `budget` copied onto the session.
  A month at its monthly cap records `session_creation_rejected_error` (`monthly_cap_exceeded: …`) before any session
  is made. A suspended account records `organization_disabled_error` and pauses the deployment. Turns that hit the
  account's runs-per-minute or busy-agent limit enter the FIFO admission queue by default. A full queue returns
  `429 admission_queue_full`, which the deployment records as `session_rate_limited_error`. If an accepted turn
  waits an hour in the queue, the turn fails with `admission_queue_timeout`.
  A session whose first turn is refused is removed, so a run has a `session_id` or an
  `error`, never both. Exhausted credits are the session's own: its turn fails with `insufficient_credits`, as for
  any session.
- **Failures, as at Anthropic.** An archived or deleted agent archives the deployment and records no run. An archived
  or missing environment, vault, file or memory store, an archived roster agent, or a retired model records a failed
  run (`environment_archived_error`, `vault_not_found_error`, ..., `unknown_error` for the model) and pauses the
  deployment with `paused_reason: { type: "error", error: { type } }`. Any other refusal is
  `session_creation_rejected_error`, and an outage that outlasts the retries is `unknown_error`; neither pauses.
- **Lifecycle.** Pause stops scheduled runs (`paused_reason: { type: "manual" }`), unpause resumes from the next slot,
  archive is terminal (the deployment then reads `status: "active"` with `archived_at`, and refuses updates and runs).
  `POST /v1/deployments/{id}/run` runs now, also while paused, as `trigger_context: { type: "manual" }`; its failures
  pause nothing. Updates follow the vendor: an omitted field is kept, `null` clears `schedule`, `budget`,
  `description`, `resources` and `vault_ids`, `metadata` is a patch, and a bare agent id pins the agent's latest version.
- **Events.** Each lifecycle change and each scheduled run's start and end go to
  `compat/anthropic/deployment-events.ts` (`deployment.*`, `deployment_run.started|succeeded|failed`, with stable ids),
  which raises them as webhooks (Webhooks above). Each run event is a step of the slot's task of its own, so a retried
  step raises it once.
- **Resources.** `file`, `memory_store` and `github_repository` resources, as on sessions; a repository's
  `authorization_token` is kept sealed for the runs and never returned. Self-hosted environments do not exist in camelRun.

## Coverage

| Endpoint | Status | Notes |
|---|---|---|
| `POST /v1/agents` | Supported | Validates tools, MCP servers (SSRF guard), skills, `multiagent` (roster only); fills `default_config` and resolves each `configs` entry sent (`enabled`, `permission_policy` from the default), keeping the list as sent: tools with no entry are not listed (they take `default_config`) |
| `GET /v1/agents/:id` (`?version=`) | Supported | |
| `POST /v1/agents/:id` (update) | Supported | Optimistic `version` check (409). An update that changes nothing keeps the version |
| `GET /v1/agents` | Supported | `limit`, `page`, `include_archived`, `created_at[gte]`, `created_at[lte]` (a bound that is not an RFC 3339 time is a 400) |
| `POST /v1/agents/:id/archive` | Supported | |
| `GET /v1/agents/:id/versions` | Supported | Newest first, paged |
| `POST/GET /v1/environments`, `GET/POST/DELETE /v1/environments/:id`, `…/archive` | Supported | The list pages up to 1,000 (`limit`), as at Anthropic. `cloud` only (`self_hosted` is a 400); `limited` networking enforced; `packages` installed (apt from Debian trixie, pip, npm, cargo, go) |
| `/v1/environments/:id/work/*` | Not supported | Self-hosted workers |
| `POST /v1/sessions` | Partial | `agent` as id, `{type:"agent",version}` or `agent_with_overrides`; `initial_events`, `async_tools`, `budget`, `metadata`, `title`, file, `memory_store` and `github_repository` `resources` (GitHub repositories above). `vault_ids` (Vaults above). `Idempotency-Key` names the session: a retried create returns the session the first one made. `deployment_id` is rejected |
| `GET /v1/sessions/:id`, `GET /v1/sessions` | Supported | `agent_id`, `agent_version` (with `agent_id`), `created_at[gt\|gte\|lt\|lte]`, `memory_store_id`, `include_archived`, `statuses`, `order`. `deployment_id` (the sessions a deployment's runs created; each such session has `deployment_id`). `usage` covers camelRun's recent runs (last 64) |
| `POST /v1/sessions/:id` (update) | Supported | `title`, `metadata`, `async_tools`, `budget`, and `agent.tools` / `agent.mcp_servers` (session-local, below). `vault_ids` is rejected (create-only at Anthropic too). Any other field, top level or in `agent`, is `400 invalid_request_error` `Failed to parse request body: unknown field "<field>"`, as at Anthropic. Emits `session.updated` with the changed fields |
| `DELETE /v1/sessions/:id`, `…/archive` | Supported | A running session is refused (400) for both, as at Anthropic: interrupt it first. Archiving ends the session: its status (and its primary thread's) is `terminated` and `session.status_terminated` is logged. Delete removes the camelRun agent |
| `POST /v1/sessions/:id/events` | Partial | `user.message` (text, images: base64, URL, file), `user.interrupt` (with `session_thread_id`), `user.custom_tool_result` (text, base64 images), `user.tool_confirmation` (with `deny_message`), `user.define_outcome` (Outcomes below), `system.message` (System messages above). Not supported: `user.tool_result` (self-hosted environments only) |
| `GET /v1/sessions/:id/events` | Supported | `types`, `order`, `created_at[...]`, `limit`, `page` |
| `GET /v1/sessions/:id/events/stream` | Supported | Anthropic's event sequence, with `session.thread_status_*`, `span.model_request_*`, `agent.thinking`, `session.usage`, `event_start`/`event_delta` previews with `event_deltas[]=agent.message`, and the `event_start` thinking marker with `event_deltas[]=agent.thinking` |
| `POST/GET /v1/files`, `GET/DELETE /v1/files/:id` | Supported | 32 MB a file; `scope_id`, `ids[]`; uploaded files are not downloadable (as at Anthropic) |
| `GET /v1/files/:id/content` | Supported | A 400 for uploaded files, as at Anthropic; session outputs (`/mnt/session/outputs/`) download, up to 32 MB |
| `POST/GET /v1/sessions/:id/resources`, `GET/DELETE …/resources/:id` | Supported | `file` resources; the list includes `memory_store` and `github_repository` resources. Adding a `memory_store` or a `github_repository` is a 400 (create-only, as at Anthropic). `POST …/resources/:id` rotates a GitHub repository's `authorization_token` |
| `GET /v1/sessions/:id/threads`, `…/threads/:id`, `…/archive`, `…/events`, `…/stream` | Supported | The primary thread and a multiagent session's child threads. Archiving an idle child thread sets `status: "terminated"` and blocks follow-up `send_message` calls; archiving the primary thread or a running child thread is a 400 |
| `POST/GET /v1/memory_stores`, `GET/POST/DELETE /v1/memory_stores/:id`, `…/archive` | Supported | A camelFS repo per store (Memory stores above) |
| `POST/GET /v1/memory_stores/:id/memories`, `GET/POST/PATCH/DELETE …/memories/:id` | Supported | Conflicts, preconditions, `path_prefix`, `depth`, `view` |
| `GET /v1/memory_stores/:id/memory_versions`, `GET …/memory_versions/:id` | Supported | Content read from the commit that wrote each version |
| `POST …/memory_versions/:id/redact` | Not supported | 400: camelFS history cannot be rewritten |
| `/v1/vaults`, `/v1/vaults/:id/credentials` | Partial | `static_bearer` and `mcp_oauth` credentials (refreshed by camelRun) and `mcp_oauth_validate`, injected as the bound MCP server's `Authorization` header; `environment_variable` credentials, substituted at egress (Vaults above) |
| `POST/GET /v1/skills`, `GET/DELETE /v1/skills/:id` | Supported | Custom skills, the non-beta shapes; camelRun's store limits (512 KiB of UTF-8 text, 50 files). `source=anthropic` and the `skills-2025-10-02` beta shapes are a 400 (see Skills) |
| `POST/GET /v1/skills/:id/versions`, `GET/DELETE …/versions/:version` | Supported | Newest first; `latest` resolves; the only version cannot be deleted. `…/versions/:version/content` (download) is a zip |
| `multiagent` | Partial | Subagents roster (`multiagent_20261001` and `coordinator`) and dynamic workflows (`multiagent.workflows`). The advisor is a 400 (Multiagent sessions) |
| `POST/GET /v1/deployments`, `GET/POST /v1/deployments/:id`, `…/pause`, `…/unpause`, `…/archive`, `…/run` | Supported | Cron schedules (Deployments above). Archiving an agent archives its deployments. `DELETE /v1/deployments/:id` is a camelRun addition |
| `GET /v1/deployment_runs`, `GET /v1/deployment_runs/:id` | Supported | `deployment_id`, `has_error`, `trigger_type`, `created_at[gt\|gte\|lt\|lte]`, `limit` (up to 1,000), `page`. The newest 1,000 runs of each deployment are kept |
| Webhooks | Supported | Anthropic's event types and payloads, Standard Webhooks signatures; endpoints registered through `/v1/_camelrun/webhooks` (Webhooks above) |
| `/v1/_camelrun/webhooks` | camelRun extension | Webhook endpoints (Anthropic registers them in its Console) |
| `POST /v1/_camelrun/import` | camelRun extension | See above |

### Known gaps

- **Multiagent: subagents + dynamic workflows (no advisor).** The advisor is refused; threads that would need the
  session's client (custom tools, `always_ask`) are refused, and so are environments with packages (Multiagent sessions).
- **GitHub repositories clone in the sandbox.** The environment's networking must reach `github.com`; a repository's
  `.claude/skills` are not loaded; the first turn waits for the clone (GitHub repositories above).
- **No `gem` packages** (the image has no Ruby; above). `apt` installs from Debian trixie only, not Ubuntu.
- **Vault credentials.** A rotated or archived MCP credential reaches a session at its next event, not inside a turn
  already running (an OAuth refresh on a 401 is used at once; an `environment_variable` credential's rotation reaches
  its next request).
- **`user_location` localizes by country only**, and only on the exa, brave and parallel search providers (Tool
  selection above); each search result says which fields were not used. `permission_policy: auto` is refused.
- **No documents in.** Document blocks in `user.message` are rejected (images are supported). A custom tool result's
  base64 images reach the model; URL images and documents in a tool result reach it as JSON text.
- **Output files.** Files the agent writes under `/mnt/session/outputs/` are listed and downloadable (see The session
  directory and output files); downloads are at most 32 MB (Anthropic: 500 MB), and in a `camelrun.workspace =
  read_only` environment the directory is read-only. `/mnt/session` needs the Cloudflare Containers camelfs backend:
  on an external `CAMELFS_URL` backend the paths are only below `/workspace/mnt/session/`.
- **Listing re-reads history.** `GET …/events` rebuilds the whole session (500 messages per read, at most 100,000
  messages) on every page. The stream reads only what is new.
- **Usage covers recent runs.** Session `usage` and `stats` are summed over camelRun's recent-run window (64 runs).
- **Old runs lose status detail.** Status events for runs older than that window, and for imported history, are
  reconstructed (imported turns have no `session.status_*` events).
- **Skills are text, read through tools.** Skill files must be UTF-8 text within 512 KiB and 50 files, and the agent
  reads them with `read_skill`/`search_skills` rather than from `/skills/<name>/` in the sandbox. No prebuilt
  (`anthropic`) skills.
- **Memory stores sync at turn boundaries.** A session's writes reach its stores when the turn ends and others' writes
  reach the session when a turn starts (Anthropic's mount is live); files that cannot be memories are removed from
  the mount at turn end rather than refused when written; memory versions cannot be redacted (Memory stores above).
- **Not in the console.** These facade objects are stored per tenant but not shown in the console.
- **System messages restate the instructions.** A `system.message` reaches the model as an update of the session's
  instructions (a mid-conversation system turn holding them all), from the next model request (System messages above).
- **Outcomes are graded from the transcript.** The grader reads the run's work log, not the workspace files, and
  `outcome_evaluations` covers camelRun's recent-run window (Outcomes above).

## Follow-ons (design only)

The same pattern serves other agent platforms: a route prefix, facade documents in `compat_docs`, writes through the
`/v2` routes, events rebuilt from history. The pieces carry over to each one: client tools, `approvalRequired`,
import through `import-history`, and the id scheme. Candidates, in order: OpenAI's hosted Agents API
(`/openai/v1/agents/*`, nearly a rename of this layer), Responses with function tools, and LangGraph's Agent Server
for "Deep Agents without custom code".

### Session-local tool and MCP updates

`POST /v1/sessions/:id` with `agent: { tools, mcp_servers }` replaces either array (each given array is the new value,
as at Anthropic: to keep entries, read the session, change the array and post it back; a redacted MCP URL sent back
unchanged keeps its credential). The change is session-local: the agent object and its versions are untouched, and
the session's `agent` shows the new arrays. `model`, `system` and `skills` stay fixed (`agent.system` is an unknown
field).

- **When it applies.** The session must be idle (`400` while a turn runs: send `user.interrupt` first). The new tools
  apply from the next turn. camelRun also refuses while a call waits on a `user.custom_tool_result` or a
  `user.tool_confirmation`: its paused turn would continue with the new tools, which is not Managed Agents' "next
  turn". Answer it, or interrupt, then update.
- **Policies are re-applied, never widened.** Approval rules are recomputed from the new toolsets (Tool selection
  above). A new MCP server must pass the session's environment networking (`allowed_hosts`, or
  `allow_mcp_servers: true`), and on a limited session it must also be on the session's own allowed hosts. The
  session's network and workspace policy are sent again unchanged, and the agent must echo the same policy
  (`lib/sandbox-policy.ts`); a different echo is `503 sandbox_policy_unconfirmed`. MCP URLs pass the same SSRF guard as
  on agent create.
- An MCP server kept with the same name and URL keeps the `headers` or `auth` added to it through `/v2`, and its vault
  binding. The facade reads the stored values from the agent's object (sealed headers are opened for the write and
  sealed again), never the masked `***` of a `/v2` read. A stored header that can no longer be decrypted refuses the
  update by name, and nothing is changed.
- **All or nothing.** The whole update (`title`, `metadata`, `async_tools`, `budget` and `agent`) is validated before anything is
  written, so a refused update (`400`) leaves the native agent and the session as they were.
- **Earlier events do not change.** Events already in the transcript keep the type, shape and permission they had:
  a `lookup` custom tool removed by an update still shows its past calls as `agent.custom_tool_use` and
  `user.custom_tool_result`, with the same ids. The session document keeps, per update, what rendering needs of the
  replaced tools (custom tool names, MCP server names, approval rules) and the history position they ran up to.
- The update emits `session.updated` (Events and their ids above).
