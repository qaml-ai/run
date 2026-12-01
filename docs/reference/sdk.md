# SDKs

> **Retired v1 API.** This page documents the v1 API (`/v1`) and v1 SDKs, retired on 2026-11-21; production answers `410 V1_OPERATION_RETIRED`. For v2 see the [quickstart](../quickstart.md), [concepts](../concepts.md) and the [v2 API reference](../../v2/docs/API_V2.md).
>
> **v2 SDKs:** `@camelai/run` 2.x ([v2/sdk](../../v2/sdk/README.md)) and `camelai-run` 2.x ([v2/sdk-python](../../v2/sdk-python/README.md)). The `Agents` API below is the 0.x v1 client (`@camelai/run@legacy-v1`).

The TypeScript SDK (`@camelai/run`) and the Python SDK
(`camelai-run`). Start with the [Quickstart](../quickstart.md);
this page is the reference. The two have the same features, named in each
language's style; their version numbers are their own and do not line up.

```sh
npm install @camelai/run      # Node 22+, Bun, Deno, Cloudflare Workers
pip install camelai-run       # Python 3.11+; "camelai-run[server]" for serve_tools, "camelai-run[pydantic]" for pydantic output
```

| TypeScript entry | |
| --- | --- |
| `@camelai/run` | everything portable: `Agents`, `tool`, `schema`, the lower-level `AgentRuntime` and `AgentClient`, the types |
| `@camelai/run/node` | the same for Node and Bun, plus local file paths as attachments, `nodeListener` |
| `@camelai/run/server` | `serveTools`, `verifyRuntimeToken`, `runtimeAuth`, `runtimeIdentity`: serving tools over HTTP; `verifyFileUrl`: checking a file URL a tool was sent |
| `@camelai/run/watch` | `watchAgent`: reading an agent from a browser |
| `@camelai/run/mcp` | `fromMcpServer`: attaching an MCP SDK server (needs `@modelcontextprotocol/sdk`) |
| `@camelai/run/testing` | `testRuntime`: signing identity tokens (and file URLs, `fileUrl`) in tests |

The public types need nothing else installed: messages and events are declared
in the SDK (`Message`, `AgentEvent`, `AssistantMessage`, …).

## Voice discovery

Both `agents.voices` and `runtime.voices` expose `search({ provider, q?, category?, limit? })`
in TypeScript (`search(provider=..., q=..., category=..., limit=...)` in Python)
and `get(provider, id)` in both languages. `get` returns voice metadata plus
`usable` and `reason`, checking a saved exact ID without adding it to an account.
Python supports async and synchronous clients. See [voice discovery](../guides/voice.md#check-a-saved-voice-id)
for responses, credentials, and errors.

## Agents

```ts
const agents = new Agents({ apiKey, url });   // or `await using agents = new Agents()`
```

```python
async with Agents(api_key, url=url) as agents: ...
```

The Python SDK is async: every call is awaited inside `async def`. Synchronous
code (a script, a Django or Flask view, a Celery task) uses `camelai_run.sync`,
the same names without `await`: see [The synchronous client](#the-synchronous-client-python).
Its names are the TypeScript ones in snake_case (`throw_on_error`,
`run.tool_errors`, `part.is_error`), as the tables below show.

- `apiKey` defaults to the `CAMELAI_API_KEY` environment variable, `url` to
  `CAMELAI_BASE_URL`, else `https://run.camelai.com`.
- `agents.close()` closes every agent's connection so the process can exit;
  their runs go on in the runtime. A process serving tools first finishes the
  calls it is running, up to `drainMs` (Python `drain=`, seconds; default 25 s),
  while new calls go to another process: call it on SIGTERM. See [deploying a
  tool process](../guides/tools.md#deploying-a-tool-process).
- `connection` (Python `connection=`) says when agent handles hold their event
  stream. `"lazy"`, the default: only while `agent.stream()` reads a run, so a
  server holding many agents (50 keyed agents behind one page, say) holds no idle
  connections, and `agent.run()` waits for its outcome by asking for it (`GET
  /clients/:id/requests/:id?wait=25`, again until it settles). A handle that serves
  tools, or has `onEvent`, `onInput` or `onConnection` (`on_event`, `on_input`),
  needs the stream throughout, so it holds it from `upsert`/`get` until `close()`
  whatever this says. `"eager"` holds it from the start for every handle. Each
  `upsert`, `get`, `fork` and `agent` call may say otherwise (`connection`).
  The lower-level `connectAgent` (`connect_agent`) stays eager unless asked.
- `agents.runtime` is the lower-level `AgentRuntime`: definitions, volumes,
  mounts, `listAgents()`, `browserToken(agentId)`, `inbox()`, `toolSources(agentId)`.

### `agents.upsert(key, config)`

The agent for `key` (1 to 80 of `A-Z a-z 0-9 _ -`), made if there is none, and
brought to `config` if it differs. Returns a connected `Agent`. See
[Concepts](../concepts.md#agents-are-durable-and-keyed).

| TypeScript | Python | |
| --- | --- | --- |
| `model` | `model=` | `"provider/model-id"` from `GET /v1/models` |
| `instructions` | `instructions=` | the system prompt |
| `instructionsAppend` | `instructions_append=` | text after the prompt (a definition's, say): per-conversation context |
| `tools` | `tools=` | tools served from this process: `{ name: tool({...}) }`, or a list of `@tool` functions |
| `mcp` | | an MCP server of yours to attach instead (`fromMcpServer`) |
| `definition` | `definition=` | make it from a definition (its model, prompt and tool sources) |
| `thinkingLevel` | `thinking_level=` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `maxOutputTokens`, `temperature` | `max_output_tokens=`, `temperature=` | the most the model writes in a response, and its sampling temperature (0 to 2; refused for a model or thinking level that takes none). See [Output length and temperature](../guides/models-and-keys.md#output-length-and-temperature) |
| `language` | `language=` | its primary language, a BCP 47 tag (`"es-ES"`): it replies in it unless the person writes in another. See [Language](../guides/models-and-keys.md#language) |
| `subject`, `context` | `subject=`, `context=` | whom it acts for, and claims for its tools; fixed at creation |
| `keyScope`, `spendLimit`, `runLimits`, `modelHeaders` | `key_scope=`, `spend_limit=`, `run_limits=`, `model_headers=` | see [Models and keys](../guides/models-and-keys.md) |
| `mounts`, `fileTools` | `mounts=`, `file_tools=` | its volumes (fixed at creation), and whether it has file tools |
| `codeMode` | `code_mode=` | `false`: no `codemode`; every tool is called directly, and an agent with no tools at all gets little more than its instructions as its system prompt. See [Tools](../guides/tools.md#without-code-codemode-false) |
| `name` | `name=` | a label, shown in the console |
| `builtins` | `builtins=` | tools the runtime answers itself, without a definition: `web_fetch`, `web_search`, `x_search`, `schedule`, `ask_user`, `delegate`, `agents` |
| `delegate` | `delegate=` | sub-agents it may hand tasks to (`{ agents, instructions?, maxDepth?, maxParallel? }`); brings its builtin. See [Multi-agent](../guides/multi-agent.md) |
| `mcpServers` | `mcp_servers=` | remote MCP servers of its own, without a definition: `[{ name, url, auth?: { type: "runtime" }, allowTools?, … }]`, no credentials. See [An agent's own MCP servers](../guides/tools.md#an-agents-own-mcp-servers) |
| `subagents` | `subagents=` | also deliver its sub-agents' progress: `subagent_start`, `subagent_end`, `subagent_message` and `subagent_progress` events, and stream parts |
| `attach` | `attach=` | `false`: declare `tools` without serving them (another process does) |
| `takeover` | `takeover=` | replace the process serving the tools now |
| `onEvent(event, runId)` | `on_event=` | every event, for display; runs in order, apart from the connection; plain or async |
| `onInput(input)` | `on_input=` | each input as it is asked: return an answer, or nothing |
| `onError(error)` | `on_error=` | errors from the connection and from `onEvent` |
| | `initial_messages=` | the history it begins with, used only when it is made (`runtime.createAgent({ initialMessages })` in TypeScript); see [Bringing in existing conversations](../guides/multi-user.md#bringing-in-existing-conversations) |
| | `import_messages=` | a conversation in Anthropic's or OpenAI's format (`{"format", "messages", "model"?}`), converted by the runtime (`importMessages` in TypeScript; `toPiMessages` converts one locally) |

### `agents.get(keyOrId, { tools, … })`

The existing agent with this key (or id), as it is: `upsert` sets an agent to
the `config` it is given, `get` changes nothing. Use it where a process only
runs or reads agents that another process configures. It throws an `AgentError`
with `status` 404 when no live agent has the key or id, and 409
`AGENT_KEYLESS` for an agent made without a key. It takes `tools`, `onEvent`,
`onInput`, `onError`, `attach` and `takeover` as `upsert` does (Python:
`await agents.get(key, tools=[…])`). REST: `GET /v1/agents/{keyOrId}/credentials`
gives the agent's `{id, token, expiresAt}`, to the account's own credentials
only (an API token, an OAuth grant, a console session): a browser token gets
403 and an agent's token 401, and browsers get no CORS access to it. From `@camelai/run` 0.13.1 and
`camelai-run` 0.9.1.

`agents.agent(session, { tools, … })` connects to an agent you hold the
credentials of (`{id, token}`) without changing it.

`agent.configHash` (Python `agent.config_hash`), from `upsert` and `get`, is a
hash of the agent's configuration (from `upsert`, the one it asked for). Equal
hashes are equal configurations: an upsert that changes nothing returns the
hash the agent has, and is not counted as an agent create. Every agent's is in
`agents.runtime.listAgents()` (`list_agents()`), so a deploy script can tell
what changed without keeping a manifest. It is opaque: compare it, never parse it.

### `Agent`

| TypeScript | Python | |
| --- | --- | --- |
| `agent.id` | `agent.id` | `client_…`: safe to log and store |
| `agent.run(text, options)` | `await agent.run(text, …)` | send a message, wait for the run: a `Run` |
| `agent.stream(text, options)` | `agent.stream(text, …)` | the run as it happens: `for await` / `async for` over parts |
| `agent.pendingInputs()` | `pending_inputs()` | inputs waiting on people, each with `answer()` |
| `agent.children()` | `children()` | its sub-agents (`delegate` and `spawn_agent` children), newest first: status, `delivered`, progress. See [Listing an agent's children](../guides/multi-agent.md#listing-an-agents-children) |
| `agent.history()`, `historyPage({ before, after, limit, maxBytes })` | `history()`, `history_page(before=, after=, limit=, max_bytes=)` | the whole history (a list of messages, oldest first), or a page of whole turns: `before` pages back from the newest, `after` pages forward (see [History in pages](#history-in-pages)) |
| `agent.send(text, options)`, `agent.wait(id)` | `await send(text, …)`, `await wait(id)` | send a message without waiting: resolves once the runtime has taken it, with `{id, state}` (`POST …/prompt`'s 202); `wait(id)` is its `Run` later, from this process or another. For work queues and webhooks that should not hold a connection for the whole run |
| `agent.steer(text, options)` | `steer(text, …)` | hand the running turn a message (else start one), answered as soon as the runtime has it: `{id, status: "accepted" \| "taken" \| "queued", steeredInto?}`. `wait: true` (`wait=True`) resolves with the run that took it instead, as `run(text, { whileRunning: "steer" })` |
| `agent.configure({ model, instructions, thinkingLevel, tools, maxOutputTokens, temperature, language })` | `configure(…)` | change it between runs; `null` (`None`) removes `maxOutputTokens`, `temperature` or `language` |
| `agent.schedule({ text, inSeconds, at, everySeconds, calendar, cron, sessionMode, spendLimit, mounts, email })` | `schedule(…)` | wake it later; `schedules()`, `unschedule(id)`; [schedule options](../guides/schedules.md) |
| `agent.runSchedule(id)` | `run_schedule(id)` | run a schedule now; returns its agent, requestId and request record |
| `agent.files` | `agent.files` | `list`, `download`, `upload`, `link` by the paths the agent sees |
| `agent.abort({ queued })` | `abort(queued=)` | stop the agent: its running turn, and the runs queued behind it (each fails with code `cancelled`); `queued: "keep"` stops the running turn only. Resolves with `{aborted, cancelled}` |
| `agent.resetContext({ summary, keepMessages })` | `reset_context(summary=, keep_messages=)` | replace what the model is sent with its system message, a summary and its last `keepMessages` messages (0 to 20), without loading the old context: how an agent whose runs fail with `context_too_large` runs again ([Long conversations](../concepts.md#long-conversations)). History and files stay. Resolves with `{reset, keptMessages, before, after}`; also `runtime.resetContext(agentId, …)` |
| `agent.fork({ key, name, atMessage, ttlSeconds })` | `fork(key=, name=, at_message=, ttl_seconds=)` | a new agent with its configuration, a copy of its history and of its files: see [Forking](#agentforkoptions) |
| `agent.delete()` | `delete()` | delete it, its history and files |
| `agent.close()` | `close()` | close this process's connection |
| `agent.client` | `agent.client` | the lower-level `AgentClient` |

Run options (`run`, `stream`):

| TypeScript | Python | |
| --- | --- | --- |
| `endUser` | `end_user=` | existing end user whose credits pay for this prompt; requires a tenant-key client. A steer joins only a turn with the same payer selection. Omit to charge the agent subject. See [End-user credits](../guides/end-user-credits.md) |
| `user` | `user=` | who sent it: your user id, or `{ id, name, username }`; the model sees who, tools get `identity.actor` |
| `files` | `files=` | attachments, by bytes, path, `{ url }` or `{ path }` in the agent's mounts; audio among them is transcribed for the model (`transcribe: false` keeps a file plain). See [Files](../guides/files.md) and [Voice and audio](../guides/voice.md). With audio, the text may be `""` |
| `metadata` | `metadata=` | your own key-value data about the message (16 strings); the model never sees it |
| `idempotencyKey` | `idempotency_key=` | the run's id: the same key returns the same run, joining it if it is still going |
| `signal` | `timeout=` | stop waiting; the run goes on |
| `throwOnError` | `throw_on_error=` | `false`: return a failed run instead of throwing `RunError` |
| `history` | `history=` | deprecated and ignored: every run sees the agent's history. For a run without it, use a [stateless run](../guides/stateless-runs.md) |
| `whileRunning` | `while_running=` | `"queue"` (default) or `"steer"` |
| `spendLimit` | `spend_limit=` | `{usd}`: this run's own budget; see [Spend limits](../guides/models-and-keys.md#spend-limits) |
| `runLimits` | `run_limits=` | `{maxResponses, maxSeconds}`: this run's own, lowering the agent's; see [Run limits](../guides/models-and-keys.md#run-limits) |
| `allowDisconnected` | `allow_disconnected=` | run even with nobody serving the agent's tools (else refused: `APPLICATION_NOT_CONNECTED`) |
| `output` | `output=` | structured output: a zod (or other Standard Schema), TypeBox or JSON Schema (Python: a pydantic model class, or a JSON Schema dict) for an object; the answer is `run.output`. See [Structured output](../guides/structured-output.md) |

### `agent.fork(options)`

A new `Agent` made from this one: its configuration, a copy of its history and
a fork of its workspace, each its own from then on ([Forking](../concepts.md#forking)).
`atMessage` (Python `at_message=`) ends the copied history at a history index
(that message and the tool results answering it) or a request id (that run's
whole turn); by default it ends with the last turn that finished, never mid-turn.
`key` is the fork's own: forking again with it returns the same fork, and
`agents.get(key)` finds it; without one, the SDK makes one up for its own retries
and the fork lives a day (`ttlSeconds` to change that), as `createAgent`'s
does. `subject`, `context`, `instructionsAppend` (Python `instructions_append=`)
and `modelHeaders` (`model_headers=`) are the fork's own instead of the source's. It takes `tools`, `onEvent` and the rest as `agents.get` does.
`fork.forkedFrom` (`forked_from`) is `{agentId, atMessage}`. `agents.fork(id,
options)` forks an agent by id. Lower level: `runtime.forkAgent(id, options)`
(`fork_agent`) returns the fork's credentials and `forkedFrom`. REST: `POST
/v1/agents/{id}/fork`. From `@camelai/run` 0.13.1 and `camelai-run` 0.9.1.

```ts
const fork = await agent.fork({ key: "support-b", atMessage: 5 });
await fork.run("Try the other approach");
```

### `agents.run(config)` and `agents.runs`

A stateless run ([guide](../guides/stateless-runs.md)): a configuration and an
input in, a `Run` out, nothing carried over and no agent made.

```ts
const run = await agents.run({ instructions: "Vote yes or no.", input: "Ship on Friday?", output: Vote });
```

```python
run = await agents.run("Ship on Friday?", instructions="Vote yes or no.", output=Vote)
```

`config` takes an agent's configuration (`model`, `instructions`,
`instructionsAppend`, `definition`, `builtins`: `web_fetch`, `web_search`,
`delegate`; `delegate`, `mcpServers` (no credentials), `thinkingLevel`, `maxOutputTokens`, `temperature`, `subject`, `context`, `keyScope`,
`runLimits`, `modelHeaders`, `mounts`, `fileTools`, `codeMode`, `name`; a run with
no tools defaults to `codeMode: false` and `fileTools: false`) and the run's own:
`input`, `files` (inline bytes, or `{ url }`; audio is transcribed, and `input` may then be `""`), `output`, `user`, `metadata`, `idempotencyKey`,
`spendLimit`, `retentionSeconds`, `signal`, `throwOnError`
(Python: snake_case keywords, `input` first). It resolves with a `Run` (no
`inputs`), and throws a `RunError` when the run failed unless
`throwOnError: false`.

| `agents.runs.` | |
| --- | --- |
| `create(config, { wait })` | start one; resolves at once with the runtime's view (`StatelessRun`: `status` `running`…), or with `wait` once it ends within it |
| `get(id, { wait })` | the run, as it is or as it ended (`wait`: seconds, at most 25) |
| `stream(config)` / `stream(id)` | resolves with a stream of its parts (as an agent's, without `input_required`), `done` last; `result()` is the run |
| `abort(id)` | stop it: it ends `failed`, code `aborted` |
| `delete(id)` | delete it before its retention ends |
| `messages(id)` | its messages |
| `events(id, { lastEventId })` | its raw event frames, to its `response`, reconnecting with `Last-Event-ID` |

Python's `agents.runs.stream(input, …)` or `stream(run_id=…)` resolves with a
`StatelessRunStream`. The lower level is `runtime.createRun`, `getRun`,
`waitForRun`, `abortRun`, `deleteRun`, `runMessages` and `runEvents` (Python:
`create_run`, `get_run`, …).

### `Run`

`{ id, status, stoppedReason?, limit?, text, output?, inputs, error, usage, files, toolErrors, toolCalls, sourceErrors, raw }`
(Python: `tool_errors`, `tool_calls`, `source_errors`). `toolCalls` lists every
tool call the run made, with `ok` or an error `code`, not their arguments or
results (see [Run outcomes](events.md#run-outcomes)); a `delegate` call has its
sub-agent's `agentId`, and `usage.subagentCostUsd` is what its sub-agents spent. `status` is `completed`,
`input_required`, `paused` or `failed`; `error` is `{ code, message, uncertain? }`.
At a spend limit, `stoppedReason` is `budget_reached` (Python: `stopped_reason`),
`limit` names the budget, and `run()` returns without throwing. Raise the limit
if needed and use `agent.client.continue()` to start the next turn on its history.
`output` is a run with `output`'s answer, typed by its schema (`Run<T>`; Python:
an instance of the pydantic model). See
[Concepts](../concepts.md#runs) and [Errors](../reference/errors.md#run-failures).

Each of `run.inputs` is the input (`id`, `kind`, `message`, `detail`,
`responders`, `expiresAt`, …) with `answer(value, { from })` and
`decline({ from })` (Python: a dict with `answer(value, from_=)` and
`decline(from_=)`), which resolve with the resumed run. See [Human
input](../guides/human-input.md#answering).

### Stream parts

| `type` | fields |
| --- | --- |
| `text` | `text`: reply text as it is written (successive messages separated by a blank line) |
| `tool_call` | `id`, `name`, `arguments` |
| `tool_result` | `id`, `name`, `output` (the result's text), `isError` (`is_error`) |
| `input_required` | `input`, with `answer()` |
| `subagent_start`, `subagent_end` | with `subagents: true`: `toolCallId` (Python `id`), `agentId` (`agent_id`), `name` at the start, `status` at the end |
| `subagent_message`, `subagent_progress` | with `subagents: true`: `agentId`, `name` and `text`: a background sub-agent's message to its parent, or a sub-agent's latest progress report (with `toolCallId`). TypeScript |
| `done` | `run`: always last |

`run.toolCalls` names a call's tool `tool` and its id `toolCallId`; stream parts
have the same values as `name` and `id`, and, from `@camelai/run` 0.13.1 and
`camelai-run` 0.9.1, also as `tool` and `toolCallId` (`tool_call_id`), so code
can use one name for both. `name` and `id` stay.

Every part but `done` has `raw`, the event it came from. `stream.result()`
resolves with the run; breaking out of the loop stops the reading, not the run.

## Tools

```ts
tool({ description, input: schema.Object({...}), execute: (args, context) => result, timeoutMs?, needsApproval?, exposure?, executionMode?, resultFormat? })
```

```python
@tool(name=None, description=None, timeout=None, needs_approval=None, exposure=None)
def or_async_def(arg: str, context: ToolContext): ...
```

`exposure` is deprecated: `"codemode"` allows code only; `"both"` allows code and
model calls subject to the direct-tool budget; `"direct"` allows both and always
declares the tool to the model. Left out, it is `both` for a source of up to 10
tools and `codemode` past that. See [Tools in codemode](../guides/tools.md#tools-in-codemode).

`context` (`ToolContext`):

| TypeScript | Python | |
| --- | --- | --- |
| `idempotencyKey` | `idempotency_key` | the same for every attempt of this call: key side effects by it |
| `callId` | `call_id` | this attempt's id |
| `toolCallId` | `tool_call_id` | the model's tool call |
| `identity` | `identity` | who the call is for: `user`, `subject`, `actor`, `tenant`, `agent`, `context`, `origin`, `approval` |
| `origin` | `origin` | where the turn came from (a channel) |
| `signal` | (task cancellation) | aborted when the runtime cancels the call |
| `progress(message \| { progress, total, message })` | `progress(message, progress=, total=)` | report progress; restarts the deadline |
| `confirm`, `ask`, `requireUrl` | `confirm`, `ask`, `require_url` | ask the user; see [Human input](../guides/human-input.md) |

See [Tools](../guides/tools.md) for attached and served tools, identity and
the definitions' sources, and `serveTools` / `serve_tools`.

A tool of a definition's source may be sent the agent's files as URLs
([Files in tool calls](../guides/tools.md#files-in-tool-calls)).
`verifyFileUrl(url, { runtime, tenant?, agent?, issuer? })` (Python
`await verify_file_url(url, runtime=, tenant=None, agent=None, issuer=None)`)
checks one came from the runtime for the tenant and agent you expect, and has
not expired, and returns what it grants: `tenant`, `agent`, `call`, `tool`,
`volume`, `path`, `agentPath`, `kind` (`file`, `manifest` or `archive`),
`version` or `snapshot`, and `exp`. It throws `RuntimeTokenError` otherwise. With several
processes (web workers, task queues, serverless), serve tools over HTTP: see
[Several processes, workers and deploys](../guides/tools.md#several-processes-workers-and-deploys).

## The synchronous client (Python)

`camelai_run.sync` has the SDK's names for code that is not async: a script, a
Django or Flask view, a Celery task. Calls return their answer; nothing is
awaited.

```python
from camelai_run.sync import Agents

with Agents() as agents:  # CAMELAI_API_KEY
    agent = agents.upsert("support-triage", instructions="Be brief.")
    run = agent.run("Summarize ticket 123", user="alice")
    for part in agent.stream("And the next one?"):
        if part.type == "text":
            print(part.text, end="")
    vote = agents.run("Ship on Friday?", instructions="Vote yes or no.", output=Vote)
```

- `Agents`: `upsert`, `get`, `fork`, `agent(session)`, `run` and `runs`
  (stateless), `close`. `Agent`: `run`, `stream`, `steer`, `history`,
  `history_page`, `pending_inputs`, `configure`, `abort`, `fork`, `schedule`,
  `files`, `delete`. A run's inputs are answered with `run.inputs[0].answer(…)`.
- `AgentRuntime` has every call of the async one that is one request
  (definitions, providers, key scopes, tokens, usage, webhooks, `me`,
  `browser_token`, runs), and `wait_for_run` and `run_events`.
- Handles hold no connection. `agent.run()` sends the message and asks for its
  outcome (a long poll of up to 25 s at a time); `agent.stream()` reads the
  agent's events while it reads the run. `timeout=` (seconds) stops the wait,
  not the run.
- It never serves tools: that needs the agent's connection held, as the async
  SDK does. Serve them over HTTP with `camelai_run.sync.serve_tools` (a WSGI
  app; see [Tools](../guides/tools.md#served-tools-over-http-for-serverless-and-many-users))
  and a definition. `upsert(tools=[…])` declares tools for a process with the
  async SDK to serve; an upsert sets the agent's tools to those it is given, so
  `get` an agent whose tools another process serves.
- Not here: `on_event` and `on_input`, volumes (`runtime.volume`), and
  `create_agent`. One `Agents` is for one thread at a time; give each thread
  (or Celery worker) its own.

`camelai_run.sync` also has `verify_runtime_token` and `verify_file_url` (synchronous) and a
`TestRuntime` whose `call_tool` calls a WSGI app.

## Errors

- `AgentError`: `status` (HTTP, or 0), `code` (a stable name where the runtime
  gives one: `APPLICATION_CONNECTED`, `APPLICATION_REPLACED`, `REPLAY_GAP`,
  `spend_limit`, …), `requestId`, `uncertain`, `retryAfterMs` (Python
  `request_id`, `retry_after` in seconds). With `END_USER_CREDIT` (a 402) or
  `end_user_credit` (a run): `reason` (one of `CREDIT_REASONS`: `balance`,
  `daily_limit`, `bucket_limit`), `bucket` and `endUser` (Python `end_user`); see
  [credit reasons](errors.md#end-user-credit-reasons).
- `endUserCredit(errorOrRun)` (Python `end_user_credit`): an end user's credit
  refusal from a thrown error, a run or its error, in one shape
  (`{ code: "end_user_credit", reason, bucket, endUser, message }`), else undefined.
- `RunError extends AgentError`: a failed run, with `run`. When a model call failed it,
  `run.error` also has `errorClass` (`billing`, `rate_limit`, `server`, `refusal`, `auth`,
  `timeout`, `image_limit`, `other`), `providerStatus`, `retryable` and `model`: branch on those, not the
  message ([Model failures](errors.md#model-failures)). `run.servedModel` (Python
  `run.served_model`) is the model that made its last response.

The SDKs retry 429 and 503 (honouring `Retry-After`) and transient failures of
idempotent requests. See [Errors](../reference/errors.md).

## The lower-level API

`Agents` and `Agent` are built on `AgentRuntime` and `AgentClient`, which stay
available and stable for code that needs the wire's shape: `agents.runtime`,
`agent.client`, or `new AgentRuntime({ url, apiKey })` directly.

| TypeScript | Python | |
| --- | --- | --- |
| `runtime.upsertAgent(key, options)` | `runtime.upsert_agent(key, …)` | upsert, returning credentials (not connected) |
| `runtime.createAgent({ tools, ttlSeconds, idempotencyKey, … })` | `runtime.create_agent(tools=[...], …)` | provision and connect; with `idempotencyKey`, the same as an upsert |
| `runtime.connectAgent(session, { tools, attach, takeover, connection })` | `runtime.connect_agent(session, tools=, attach=, takeover=, connection=)` | connect with stored credentials (`connection: "lazy"`: see [Agents](#agents)) |
| `runtime.browserToken(agentId, options)` | `runtime.browser_token(agent_id, …)` | a browser token |
| `runtime.me()` | `runtime.me()` | who the API key is: `tenant`, your tenant's id, which `serveTools` takes |
| `runtime.setProvider(name, config)`, `providers()`, `deleteProvider(name)` | `set_provider(name, base_url=, models=, api_key=, headers=)`, `providers()`, `delete_provider(name)` | a provider of your own: any OpenAI-compatible server and its models; see [Custom models](../guides/custom-models.md) |
| `runtime.listAgents()` | `runtime.list_agents()` | the tenant's agents, each with the `key` it was made with (`null` without one), its `name`, `workspaceId`, `lastActiveAt` and `lastError` (see [Listing agents](#listing-agents)) |
| `runtime.upsertDefinition(key, input)`, `createDefinition`, `updateDefinition`, `definition(s)`, `deleteDefinition` | `upsert_definition(key, …)`, `create_definition`, … | definitions; the same key is the same definition |
| `runtime.createVolume`, `volume(id)`, `mounts`, `setMounts` | `create_volume`, `volume(id)`, … | volumes and mounts |
| `runtime.projects.create({ key, template })`, `project.mount`, `project.publish`, `publishTool` | `camelai_run.projects`: `Projects(runtime).create(key, template=)`, `mount`, `publish`, `publish_tool` | [projects](../guides/projects.md): an agent builds in a keyed volume; your code checks and publishes snapshots |
| `runtime.answerInbox([{...answer, agent: item.agent, id: item.id, version: item.version}], requestId)` | `answer_inbox(answers, request_id=key)` | answer public agent/input IDs at their observed versions |
| `runtime.inbox(options)`, `toolSources(agentId)` | `inbox(for_=, subject=, root=, priority=, kind=, cursor=, limit=)`, `tool_sources(agent_id)` | pending input page (`items`, `cursor`, `counts`); an agent's tools |
| | `set_scope_key(scope, provider, api_key=, base_url=, headers=, region=)`, `key_scope(scope)`, `delete_scope_key(scope, provider)`, `delete_key_scope(scope)` | a key scope's provider keys (`/v1/key-scopes`): agents made with `key_scope=` use them first; see [Models and keys](../guides/models-and-keys.md) |
| | `set_scope_provider(scope, name, base_url=, models=, …)`, `scope_providers(scope)`, `delete_scope_provider(scope, name)` | a key scope's own providers, as `set_provider`'s |
| | `usage(days=)` | tokens and cost per day and model (`GET /v1/usage`) |
| | `tokens()`, `create_token(name)`, `revoke_token(token_id)` | API tokens; a new one's secret is in `create_token`'s answer only |
| | `create_webhook(url, events, description=)`, `webhooks()`, `webhook(id)`, `update_webhook(id, …)`, `delete_webhook(id)`, `rotate_webhook_secret(id)` | webhook endpoints; see [Webhooks](../guides/webhooks.md) |
| | `rotate_agent_credentials(agent_id)` | a new token for an agent; the old one stops at once |
| `agents.endUsers.configure({ enabled, allowances, markupBps, dailyLimit, lowBalance })`, `settings()`, `get(id, { buckets })`, `list({ after, limit })`, `update(id, { allowances, dailyLimit })`, `ledger(id, { before, limit })`, `grant(id, { amount, key, reference?, metadata? })`, `refund(…)`, `adjust(…)` | `agents.end_users.configure(enabled=, allowances=, markup_bps=, daily_limit=, low_balance=)`, `settings()`, `get(id, buckets=)`, `list(after=, limit=)`, `update(id, allowances=, daily_limit=)`, `ledger(id, before=, limit=)`, `grant(id, amount=, key=, reference=, metadata=)`, `refund(…)`, `adjust(…)` | your users' credit, in micro-USD: allowances by bucket, balances, grants after a payment, the ledger (see [End-user credits](../guides/end-user-credits.md)); an agent's `bucket` is an upsert option
| `client.prompt(text, { from, actor, files, metadata, whileRunning, output, idempotencyKey, signal })` | `client.prompt(text, from_=, …)` | a run's raw result: `{ reply, output, error, stopped, inputs, files, toolErrors, … }`; rejects on a runtime error. `output` here is `{ schema }`, a JSON Schema |
| `client.request(method, params, options)` | `client.request(method, params, …)` | any request (`prompt`, `continue`, `execute`, `configure`, `status`, `abort`) |
| `client.waitForRequest(id)` | `wait_for_request(id)` | wait for a request already sent, from any process |
| `client.requestStatus(id, { wait })`, `outcomes()` | `request_status(id, wait=)`, `outcomes()` | a request's record (`wait`: seconds, at most 25, to wait for it to settle first); every request's state |
| `client.answer(inputId, { action, content, from })`, `inputs(state)` | `answer(input_id, action=, …)`, `inputs(state=)` | inputs, raw |
| `client.execute(code)` | `execute(code)` | run code in the sandbox with the agent's tools, outside its history |
| `client.steerMessage(text, options)` | `steer_message(text, …)` | `prompt` with `whileRunning: "steer"`, answered as soon as the runtime has it: `{id, status: "accepted" \| "taken" \| "queued", steeredInto?}` (`client.prompt(text, { whileRunning: "steer" })` waits for the turn that took it) |
| `client.status()`, `client.abort({ queued })` | `status()`, `abort(queued=)` | whether the agent is busy (`busy`, `activeRun`, `queuedRuns`, as `GET /v1/agents/{id}` says too); stop it (its running turn, and unless `queued: "keep"` the runs queued behind it) |
| `client.steer(text)` | `steer()` | holds idle input for the next run; joins it only with the same payer. An explicit payer uses prompt steering. Use `steerMessage` for an immediate receipt |
| `client.setMetadata({ name, type })` | `set_metadata(name=, type=)` | rename or regroup |
| `client.destroy()`, `close()` | same | delete the agent; close the connection |

`client.prompt()` resolves with the run's raw result, even when the model
failed (`result.error`), and rejects only on a runtime error. Requests have no
timeout unless you pass `timeoutMs` or `signal` (Python: `timeout`).

### Listing agents

`listAgents()` (`list_agents()`) returns every agent, as `GET /v1/agents` does
without a `limit`. For an account with many, call the REST API with filters
and pages:

- `limit` (1 to 200) returns a page by id; while more match, the response's
  `X-Next-Cursor` header holds the cursor to pass as `cursor` for the next.
- `workspaceId`: a workspace's agents, or `unassigned`.
- `status`: `running` (loaded on a node now), `failed` (a run failed in the
  last 24 hours), or `expiring` (has an `expiresAt`).
- `subAgents`: `only` or `exclude`.
- `q`: part of the name, key or id, ignoring case.

Each agent also has `workspaceId`, `lastActiveAt` (when its latest run ended)
and `lastError` (`{ at, class }` of its latest failed run: a class such as
`model_error`, `spend_limit` or `aborted`, never the error's text; the
request's outcome has the message).

### Transcriptions

`agents.transcriptions` (`runtime.transcriptions`) is speech to text on its own, `POST /v1/transcriptions`: audio in,
its transcript out, nothing kept. Audio attached to a message needs none of it: it is transcribed as it is attached.
See [Voice and audio](../guides/voice.md).

```ts
const { text, language, durationSeconds, costUsd } = await agents.transcriptions.create({ file: await readFile("voice.ogg"), language: "en" });
const call = await agents.transcriptions.create({ url: "https://example.com/call.m4a" });
```

```python
result = await agents.transcriptions.create(Path("voice.ogg"), language="en")
call = await agents.transcriptions.create(url="https://example.com/call.m4a")
text = camelai_run.sync.Agents().transcriptions.create(b"...")["text"]  # synchronous
```

`create` takes the audio as `file` (bytes or a Blob/File; Python: bytes or a local path) or `url`, and `language`,
`prompt`, `keyScope` (`key_scope=`), and `subject`, `context`, `actor` for its `usage.recorded` event.
It resolves with `{ text, language, durationSeconds, model, costUsd }` (Python: that dict). It is not
retried, as each attempt is billed.

### Voice calls

`agents.voice` (`runtime.voice`) holds Discord voice calls for your bot, `/v1/voice/sessions`: `create` (from what
Discord answered your gateway's OP 4), `get`, `list({ state, limit, after })`, `update` (Discord moved the call) and
`end` (its answer's `leave` is the OP 4 that takes the bot out of the channel). A realtime model answers in the call,
asking `deliver.agent` (Python `agent=`) for anything beyond talk; `realtime` sets it up (model, voice, persona).
`stopSpeaking(id)` (Python `stop_speaking(id)`) stops what the bot is saying. `record(id, options)` and
`stopRecording(id)` record the call (TypeScript; `recording(id)`, `recordingFile(id, name)` and `deleteRecording(id)`
read and delete what it made). See [Voice calls](../guides/voice-calls.md).

```ts
const session = await agents.voice.create({ discord: { guildId, channelId, userId, sessionId, endpoint, token }, subject: ownerId });
await agents.voice.update(session.id, { discord: { endpoint, token } });
const { leave } = await agents.voice.end(session.id);
```

```python
session = await agents.voice.create({"guildId": ..., "channelId": ..., "userId": ..., "sessionId": ..., "endpoint": ..., "token": ...}, subject=owner_id)
await agents.voice.update(session["id"], discord={"endpoint": ..., "token": ...})
leave = (await agents.voice.end(session["id"]))["leave"]
```

### Images

`agents.images` (`runtime.images`) makes images on their own, `POST /v1/images`: `generate(prompt, options?)` from a
prompt, `edit(prompt, images, options?)` from up to 4 images (bytes, a Blob/File or `{ url }`; Python: bytes, a local
path or `{"url"}`), with `mask` for the first. Agents make images with the `generate_image` builtin instead. See
[Images](../guides/images.md).

```ts
const { images: [image], costUsd } = await agents.images.generate("A watercolor camel at dawn", { size: "1536x1024" });
await writeFile("camel.png", Buffer.from(image.data!, "base64"));
const blue = await agents.images.edit("Make the camel blue", [await readFile("camel.png")], { quality: "high" });
```

```python
result = await agents.images.generate("A watercolor camel at dawn", size="1536x1024")
Path("camel.png").write_bytes(base64.b64decode(result["images"][0]["data"]))
blue = await agents.images.edit("Make the camel blue", [Path("camel.png")], quality="high")
images = camelai_run.sync.Agents().images.generate("A camel")["images"]  # synchronous
```

Options: `size`, `quality` (`low`, `medium`, `high`), `format`, `background`, `n` (1 to 4), `keyScope` (`key_scope=`),
`volumeId` and `path` (`volume_id=`, `path=`: save the images there and answer their paths), and `subject`, `context`,
`actor` for its `usage.recorded` event. It resolves with `{ images: [{ contentType, width, height, data } | { …,
volumeId, path, size, version }], model, usage: { inputTokens, outputTokens }, costUsd }` (Python: that dict). It is
not retried, as each attempt is billed. A run's `usage.imageCostUsd` is what its `generate_image` calls cost.

### Events, reconnects and replay

An eager client (and a lazy one, while something listens) holds one SSE stream
per agent (`GET /clients/:id/events`) and reconnects with backoff. A lazy client
without a listener holds none: each request it is waiting on asks for its own
outcome, a long poll of up to 25 s at a time, and a refusal for good (401, 403,
404, 410) fails it. When a listener comes (`agent.stream()`), the client
connects before sending the run, so the listener sees it from its start, and
lets the stream go once the last listener is gone; the next stream starts from a
snapshot, as a new client does. The runtime numbers events and replays them from memory
from `Last-Event-ID`: up to 512 events or about 2 MiB. Where it cannot (a
restarted node, a cursor too old), the SDK asks for a snapshot of the running
turn instead (`?snapshot=1`), and recovers every settled request's outcome from
`/state`, so a run's result never depends on its event arriving. A request still
waiting also asks for its own status every 30 s (`pollMs`, Python
`poll_interval`).

A `message_update` is its delta alone (`assistantMessageEvent`), not the whole
message: fold the message from its `message_start` and the deltas since
(`@camelai/run/watch` does). A subscriber that cannot replay gets a
`snapshot` of the running turn first. See the [event
reference](../reference/events.md).

`onEvent` (`on_event`) handlers run one at a time, in order, apart from the
stream: a slow handler never holds up tool calls, and what it throws goes to
`onError`. Past 10,000 events waiting, streamed deltas are dropped (with one
`onError`) until it catches up. `close()` stops them: the call in progress may
finish (`close()` waits up to 2 seconds for it), and events still queued are
dropped.

### Tool calls and connections

Tool calls are MCP: each attached connection is an MCP session with the SDK as
the server (the runtime sends `initialize`, `tools/list`, `tools/call` and
`notifications/cancelled` as `mcp` events, and the SDK answers with `POST
/clients/:id/mcp`, naming its connection). A call goes to one connection, once.
If the connection drops or the call's deadline passes before its answer arrives,
the model gets an "outcome unknown" result and the call is never sent again.
A connection that closes (`close()`) first POSTs a
`notifications/agent-runtime/draining` notification: the runtime sends it no new
calls, and it answers those it has before it disconnects. A connection replaced
by a takeover likewise stays open, up to 30 seconds, until its calls are
answered, then hears it was replaced.

A connection whose tools differ from those the agent was last given (the ready
event's `toolsHash`) declares them, between the agent's turns (`syncTools:
false` to leave them). One connection at a time serves an agent's tools. A second is refused with
`APPLICATION_CONNECTED` unless it asks to take over (`takeover`), or the one
serving them is closing; the SDK names
its connection when it reconnects, so it keeps its place. A connection that was
replaced, or finds the tools taken when it reconnects, hears
`APPLICATION_REPLACED` / `APPLICATION_CONNECTED` on `onError` and goes on
following the agent without serving them. A client with `attach: false` follows
the stream read-only (`?watch=1`) and never contends.

This is not an exactly-once transaction across the runtime and your database.
Authorization, transactional writes and idempotency stay in your tools: use
`context.idempotencyKey`.

### History in pages

`historyPage({ limit, before, after, maxBytes })` (`GET /clients/:id/history?limit=50`) answers
whole turns, oldest first, with at least `limit` messages where there are that
many: `{ entries, next, total }`. `next` is the `before` of the page before it
(`null` at the start). A settled page never changes, so it can be cached.

`after` reads forward instead: the page starts at the first turn start at or after
that message index and goes newer (inside a turn it starts at `after`, resuming a page
a byte bound split). A forward page also has `nextAfter`, the `after`
for the next page (one past its last message, `total` once caught up), so a poller
reads each new message once. `after` and `before` together are a 400. If `after` is
older than the history the agent still holds (compaction can drop older messages),
the page starts where the history does and says `truncated: true`; past `total` it is
empty with `nextAfter: total`, so a caller sees the history shrank and starts again
from `total`.

`maxBytes` (Python: `max_bytes`) optionally bounds the UTF-8 JSON
response to 16,384–4,000,000 bytes, including its envelope. It keeps the newest
messages that fit (the oldest with `after`), even if fewer than `limit`, and may
split a turn between messages (`split: true`). It always returns at least one
message when available; a single oversized message is returned whole. Pass `next`
as `before` with the same byte bound to read older messages, or `nextAfter` as
`after` to read newer ones. `maxBytes` alone selects paging; without
it, the existing whole-turn behavior is unchanged. `history()` answers the whole transcript.

### Portable use

The portable entry (`@camelai/run`) imports no Node modules and reads
environment variables only where the platform has them, so it runs on
Cloudflare Workers and other runtimes without a filesystem. A client keeps its
stream's cursor in memory; a new one starts from a snapshot of the running turn.

### The wire

`GET /clients/:id/events` streams SSE; `POST /clients/:id/requests` accepts
idempotent requests; `POST /clients/:id/mcp` carries the application's MCP
messages; all with the agent's token as `Authorization: Bearer`. `/clients/*`
refuses requests with a browser `Origin`. Application code should use the SDK
rather than speak this protocol.

### Webhooks

`verify_webhook(body, headers, secret)` (Python; TypeScript uses any Standard
Webhooks library) checks a webhook request the runtime sent and returns its
event: the signature against the endpoint's secret (or a list of secrets),
compared in constant time, and that it was sent within `tolerance=` seconds
(300) of now. It raises `WebhookVerificationError`. See
[Webhooks](../guides/webhooks.md#verifying-and-handling).

## Agent identity and Studio

`name` identifies an agent and `type` groups agents in Studio, e.g. `September
release` and `Docs launch`, both `release-reviewer`. Rename or regroup without
changing its history with `agent.client.setMetadata({ name, type })`
(`set_metadata(name=, type=)`). SDK-created agents appear in a local Studio
(`npm run studio`) at `/studio/agents`; Studio observes the runtime, and your
application keeps serving its tools.

## 0.22.1 (TypeScript) / 0.18.1 (Python), 2026-10-19

Needs runtime 0.11.1 or later.

- End-user auto top-up: `lowBalance` on `endUsers.update` (null uses the tenant's threshold), `belowLowBalance` on
  `list`, and `allowanceWarningPercent` on `configure`/`amend`; Python uses `low_balance`, `below_low_balance`
  and `allowance_warning_percent` on the corresponding `end_users` methods.
- Types for `end_user.credit.granted`, `end_user.credit.refunded`, `end_user.credit.adjusted` and
  `end_user.allowance.low`, plus `cause`, `entryId`, `entryKey` and `requestId` on balance events. See
  [Auto top-up on end-user credits](../guides/end-user-auto-top-up.md).

## 0.22.0 (TypeScript) / 0.18.0 (Python), 2026-10-19

Needs runtime 0.11.0 or later (run.camelai.com has it).

- End-user credits: `bucketLimits` on `configure`, `amend` (merge allowances and bucket limits key by key; Python
  `amend`) and a person's `update`; buckets show `paidLimit`. `ledger` takes `kind`, `from`, `to`, `bucket` and `moved`;
  `days(id, { from, to, bucket, limit })` gives per-day totals (`freeRaw`, `paidCharged`, grants, refunds,
  adjustments). See [End-user credits](../guides/end-user-credits.md).
- Credit refusals in code: `AgentError.reason`, `.bucket`, `.endUser` (Python `end_user`) on every 402; a run's error
  has `limit`, `reason`, `bucket`, `endUser`, also for a run refused as it left the queue (was `runtime_error`);
  `CREDIT_REASONS` (`balance`, `daily_limit`, `bucket_limit`) and `endUserCredit()` (Python `end_user_credit()`). See
  [credit reasons](errors.md#end-user-credit-reasons).
- Voice sessions speak (`speak`, voices per speech provider, speech and transcription provider chains, smart end of
  turn, barge-in) and may use a realtime brain (beta).
- `dataCollection: "deny"` on an agent.

## 0.21.0 (TypeScript) / 0.17.0 (Python), 2026-10-15

Needs runtime 0.10.0 or later (run.camelai.com has it).

- End-user credits: `agents.endUsers` (Python `agents.end_users`, sync too): `configure`, `settings`, `get`, `list`,
  `update`, `ledger`, `grant`, `refund`, `adjust`; `bucket` on upserts, stateless runs, transcriptions and images. A run
  its end user's credit stopped fails with code `end_user_credit` and a `reason`. See
  [End-user credits](../guides/end-user-credits.md).
- Voice sessions: `agents.voice` (`runtime.voice`): `create`, `get`, `list`, `update`, `end`, in TypeScript and Python;
  the `voice.*` and `end_user.*` events in TypeScript's `WebhookEvent`. See [Voice calls](../guides/voice-calls.md).
- Model failures carry `errorClass`, `providerStatus`, `retryable` and `model`, and runs `servedModel`.
- Schedules take `history: "none"`, and report `failures`, `lastError` and `lastErrorAt`.
- `runLimits.contextTokens` bounds the context of each model request.
- Tool sources take `auth: { type: "exchange", url, audience? }`: credentials fetched from your server for each call.

## 0.20.0 (TypeScript) / 0.16.0 (Python), 2026-10-10

Needs runtime 0.9.0 or later (run.camelai.com has it).

- Workers your tools prepare: `spawnAgent({ agent, task, name?, output? })` (from `@camelai/run` and
  `@camelai/run/server`; Python `spawn_agent(...)`) builds a tool result that starts a background sub-agent. See
  [Workers your tools prepare](../guides/multi-agent.md#workers-your-tools-prepare).
- `agentNotice(message)` (Python `agent_notice`) tells sub-agents' notifications and messages apart in history, with
  `output`, `usage` and `inputs`. `<AgentChat>` renders them as notices; the chat's `UserChatMessage.agent` carries
  them.
- `agent.abort({ children: "keep" })` keeps background sub-agents running (aborting stops them by default).
  `subagent_message` is in the event types, and `SubagentView.status` includes `aborted`.
- `delegate: { maxParallel, maxDepth }` alone is sent with no builtin, to bound the sub-agents your tools start.
- `createAgentHandler`'s `browserToken.scopes` (add `children` to read sub-agents with the chat's token).
- `CallToolResult` has `_meta`.

## 0.19.0 (TypeScript) / 0.15.0 (Python), 2026-10-09

Needs runtime 0.8.0 or later (run.camelai.com has it).

- Images: `agents.images.generate(prompt, options?)` and `agents.images.edit(prompt, images, options?)` (also
  `runtime.images`), with the `ImageOptions`, `ImagesResult` and `GeneratedImage` types. See [Images](#images).
- `Builtin` includes `generate_image` and `agents`; `RunUsage` has `imageCostUsd`; `usage.recorded` events type
  `kind: "image"` and `images`.
- Tool servers: `identity.parentAgentId` and `identity.rootAgentId` on a sub-agent's calls (from `delegate` or
  `spawn_agent`). A sub-agent's notification in history carries `source: { kind: "agent", agentId, name }`.
- Python: `agents.images.generate(prompt, ...)` and `agents.images.edit(prompt, images, ...)` (also `runtime.images`,
  and the synchronous clients'), images given as bytes, local paths or `{"url"}`; `identity.parent_agent_id` and
  `root_agent_id`.
- The CLI's MCP tools take `generate_image` among an agent's builtins.

## 0.18.0 (TypeScript) / 0.14.0 (Python), 2026-10-09

Needs runtime 0.7.0 or later (run.camelai.com has it).

- Pinned versions: `project.publish({ pin, labels })`, `project.pin(version, labels?)`, `project.unpin(version)` and
  `project.versions({ labels })`. A pinned version is kept past `keep`, up to 10,000 of them. `ProjectVersion` has
  `pinned` and `labels`.
- Snapshots: `volume.snapshot({ name, pinned, labels, files })`, where `files` makes a snapshot of the contents given,
  leaving the volume untouched, and answers each file's `sha256` (`contents`). Also `volume.snapshots({ labels })`,
  `volume.updateSnapshot(id, { pinned, labels })` and `volume.deleteSnapshot(id, { force })` (a pinned one needs
  `force`). `VolumeSnapshot` has `pinned` and `labels`.
- Python: the same, snake_case (`update_snapshot`, `delete_snapshot(id, force=True)`, `project.pin` / `unpin`).

## 0.17.0 (TypeScript) / 0.13.0 (Python), 2026-10-09

Needs runtime 0.6.0 or later (run.camelai.com has it). Python 0.13.0 has the same features, with snake_case names.

- Projects: `runtime.projects.create({ key, template })` and `get(id)`; `project.mount(path)`, `files`, `versions`,
  `publish({ validate, store, keep, idempotencyKey })`, `restore(version)` and `archive({ version })`; and `publishTool`
  for `serveTools`, which finds the project from the call's identity. `validate` may return `{ problems, data }`, and
  `data` reaches `store` as `checked`. Python: `camelai_run.projects`. See [Projects](../guides/projects.md).
- Volumes: `createVolume({ key })` gives a key's volume, the same one every time; `createVolume({ name },
  { idempotencyKey })`. Also `volume.readAll({ prefix, glob, snapshot })`, `runtime.volumes(ids)`,
  `volume.changes(since, { prefix })`, `{ snapshot }` on `read` and `list`, `volume.restore(snapshot)` and
  `volume.archive({ snapshot, path, glob })` (a tar.gz).
- Mounts: `MountInput` takes `{ workspace: false }` (no own workspace) and `{ workspace: true, path? }` (where it
  goes, e.g. `/scratch`). Changed: an agent's own workspace now stays beside the `mounts` it is given. Upserts take
  `remount: true` to change an existing agent's mounts.
- Agents: `maxOutputTokens` and `temperature`; `mcpServers` (`InlineMcpServer`, no credentials); `importMessages`
  (Anthropic Messages, OpenAI Responses or Chat Completions) and `toPiMessages` to convert one locally; `idleTtlSeconds`.
  Definitions take `applyOnUpdate`, `runLimits` (typed now) and `limits.idleTtlSeconds`. Python's definition methods
  take snake_case field names too.
- Runs: `runLimits` on one run; `agent.send(text)` and `agent.wait(id)` (`client.submit` one level down) to send
  without waiting; `result.limit` says which spend limit stopped a run.
- Voice: `agents.transcriptions.create({ file | url, language, prompt })`; attachments take `{ url }` and
  `transcribe`, and a message with audio may have no text (a stateless run's `input` may be `""`). `usage.recorded`'s
  type takes `kind: "transcription"`, `audioSeconds`, and a null `agentId` / `subject` for a transcription made
  alone. See [Voice and audio](../guides/voice.md).
- Tool servers: `serveTools` takes a function of the caller's identity in place of the tools, and a `ToolServer`'s
  `listTools(context)` gets `{ identity, origin, signal }`. `identity.requestId` and `toolCallId` are set during a
  turn. Audiences may be `urn:camelrun:<tenant>:<name>`. `verifyFileUrl` checks a file URL a tool was sent. In
  tests, `testRuntime().fileUrl()` makes one, and `callTool` sends a fresh idempotency key on each call.
- Chat: `ChatSnapshot.loaded` (`AgentView.loaded`) is true once history and state have been read. The React kit's
  empty state waits for it.
- Python only: `camelai_run.sync`, a synchronous client for scripts and WSGI apps (with `serve_tools`, `TestRuntime`
  and `verify_runtime_token`); `verify_webhook`; and `AgentRuntime` methods for key scopes, API tokens, usage,
  webhooks and agent credentials.

## 0.12.0 (Python), 2026-10-08

Python's side of TypeScript 0.16.0. Needs runtime 0.5.0 or later (run.camelai.com has it).

- Stateless runs: `agents.run(input, instructions=…, output=…)` runs once with nothing carried over and no agent
  made; `agents.runs` creates, gets, streams, aborts and deletes them, and reads their `messages` and `events` (the
  lower level: `runtime.create_run`, `get_run`, `wait_for_run`, `abort_run`, `delete_run`, `run_messages`,
  `run_events`). See [Stateless runs](../guides/stateless-runs.md).
- Agent handles connect lazily: `Agents()` handles hold their event stream only while a run streams, so a server
  with many agents holds no idle connections; handles that serve tools or have `on_event` or `on_input` are
  unchanged. `Agents(connection="eager")` keeps the old behaviour; `connect_agent` takes `connection="lazy"` to opt in.
- `run`, `stream` and `client.prompt` take `history="none"`; `upsert` and definitions take `code_mode=False`.
  `agent.config_hash` from `upsert` and `get`.
- Breaking: `agent.steer()` returns a receipt as soon as the runtime has the message (`{id, status, steeredInto?}`);
  `steer(text, wait=True)` returns the run that took it, as before. `client.steer_message` is the receipt at the
  lower level. `abort(queued="keep" | "cancel")` returns `{aborted, cancelled?}`.
- A stream the runtime closes on purpose (`event: reconnect`) is reconnected at once, resuming with `Last-Event-ID`.
- `tool(exposure=)`: `"direct"`, `"codemode"` or `"both"`, how the model may call the tool.

## 0.16.0 (TypeScript), 2026-10-07

Needs runtime 0.5.0 or later (run.camelai.com has it).

- Stateless runs: `agents.run({ instructions, input, output })` runs once with nothing carried over and no agent made;
  `agents.runs` creates, gets, streams, aborts and deletes them, and reads their `messages` and `events` (the lower
  level: `runtime.createRun`, `getRun`, `waitForRun`, `abortRun`, `deleteRun`, `runMessages`, `runEvents`). See
  [Stateless runs](../guides/stateless-runs.md). CLI: `camelrun run --stateless`, `camelrun runs get <runId>`.
- Agent handles connect lazily: `new Agents()` handles hold their event stream only while `agent.stream()` reads a
  run, instead of from `upsert`/`get` until `close()`, so a server with many agents holds no idle connections.
  Handles that serve tools or have `onEvent`, `onInput` or `onConnection` are unchanged. `connection: "eager"` on
  `Agents` or a single call keeps the old behaviour; the lower-level `connectAgent` takes `connection: "lazy"` to opt
  in. A lazy handle's `upsert`/`get` no longer waits for a connection, so an unreachable stream shows up at the
  first run rather than there.
- `run`, `stream` and `client.prompt` take `history: "none"`: the run sees the agent's instructions and its own
  message only, for many independent questions to one agent without an agent create each. `upsert` and definitions
  take `codeMode: false` (definitions also `fileTools: false`): no `codemode`, and a tool-less agent's system prompt
  shrinks to its instructions and a sender note.
- `agent.configHash` from `upsert` and `get`, and `configHash` on `listAgents()`: an upsert of the configuration an
  agent has is not counted as an agent create.
- Breaking: `agent.steer()` resolves as soon as the runtime has the message, with a receipt
  (`{ id, status: "accepted" | "taken" | "queued", steeredInto? }`); `steer(text, { wait: true })` resolves with the
  run that took it, as before. `client.steerMessage` is the receipt at the lower level; `client.prompt` with
  `whileRunning: "steer"`, `createAgentHandler`'s waiting send and `camelrun run --steer` still answer with the
  turn's outcome.
- `agent.abort({ queued: "keep" | "cancel" })` and `client.abort(…)` resolve with `{ aborted, cancelled? }`. A runtime
  with queue cancellation stops the runs queued behind the running turn too (code `cancelled`) unless
  `queued: "keep"`.
- A stream the runtime closes on purpose (`event: reconnect`: a drain, or the agent moved) is reconnected at once,
  resuming with `Last-Event-ID`; other closes keep their backoff. The agent client and `watchAgent` do this.
- `runLimits` takes `firstTokenSeconds` and `idleSeconds` (how long a model request may go quiet before it fails
  as stalled and is retried); `turn_resumed` / `turn_recovered` events carry `handoff` (`retire`, `drain`).
- `createAgentChat` (and so the React, Vue, Svelte and Solid chats) stays `streaming` from the run's first reply
  until it ends, through tool calls, instead of dropping back to `submitted` between messages.
- CLI: `camelrun models` (and `list_models`) show `toolCallStreaming`.

## 0.15.0 (TypeScript) / 0.11.0 (Python), 2026-10-03

Needs runtime 0.4.0 or later (run.camelai.com has it).

- Sub-agents: `delegate` settings on `upsert` / definitions (`delegate: { agents, instructions?, maxDepth?,
  maxParallel? }`, Python `delegate=`) turn on the `delegate` built-in. `subagents: true` on `stream` / `watch`
  (Python `subagents=True`) delivers `subagent_start` / `subagent_end`, and `watch` follows each sub-agent's own stream by its id for its messages; `run.toolCalls[].agentId`
  names the sub-agent, and `run.usage.subagentCostUsd` its spend. `@camelai/run-react`'s chat shows a sub-agent's
  transcript under its delegate call (`watch: { subagents: true }`). CLI manifests take `delegate`.
- Workflows are code mode scripts that call `tools.delegate`; see
  [Workflows in code](../guides/multi-agent.md#workflows-in-code).

## 0.14.0 (TypeScript) / 0.10.0 (Python), 2026-10-03

Needs runtime 0.3.0 or later (run.camelai.com has it).

- Forking: `agent.fork({ key?, name?, atMessage? })` (Python `fork(...)`), `agents.fork(...)` and
  `runtime.forkAgent(...)` (`fork_agent`) copy an agent's configuration, committed history and workspace
  into a new agent; the result carries `forkedFrom` (`forked_from`). CLI `camelrun agents fork`.
- `agents.get(keyOrId, { tools, ... })` returns an existing agent's handle without changing its configuration
  (`runtime.agentCredentials()` / `agent_credentials()`).
- OpenTelemetry: `runtime.telemetry.get / set / clear / test` configures trace export, and a `traceparent`
  option on `run`, `stream`, `prompt`, `request` and create continues your trace. CLI `camelrun telemetry`
  (header values from `@env:VAR` or `@stdin`) and `run --traceparent`.
- Stream `tool_call` / `tool_result` parts also carry `tool` and `toolCallId` (`tool_call_id`), the names
  `run.toolCalls` uses; `name` and `id` stay.
- `RunError.status` is documented as 0 for run failures: branch on `code`.

## 0.13.0 (TypeScript) / 0.9.0 (Python), 2026-10-03

- Run limits: an agent or definition may set `runLimits: { maxResponses, maxSeconds }`
  (Python `run_limits=`), at most the runtime's maximums. A run that reaches one ends
  `stopped: "turn_limit"`; send another message to continue.
- A run whose model has no key, or whose key the provider refused, is `failed` with
  code `model_key_missing` / `model_key_invalid` and says what to do; `RunError`
  carries both.
- Compaction events may carry `background: true` (summaries now run in the
  background before a conversation reaches its limit); `compaction_end.skipped` is a
  string.
- `createAgentHandler`'s waited `send` returns `status`.
- The 409 for unconnected tools names each SDK's call (`connectAgent` /
  `connect_agent`).
- Python: `camelai-run[pydantic]` installs pydantic for output schemas, and
  `camelai_run.__version__`.
- CLI: reads the runtime's URL from `CAMELAI_BASE_URL` (as the SDKs do; `CAMELAI_URL`
  still works). `create-run-app` has a real `--help` and takes the key from the
  environment.

## 0.12.0 (TypeScript) / 0.8.0 (Python), 2026-10-01

- Structured output: `run(text, { output })` (`run(text, output=)`) takes a
  zod (4.2+), TypeBox or JSON Schema object schema (Python: a pydantic model
  class or a JSON Schema dict), and `run.output` is the answer, typed and
  parsed. A run that ends without one fails with `output_missing`; one the
  schema's own checks reject, with `output_invalid`. See
  [Structured output](../guides/structured-output.md). Needs a runtime with
  structured output (run.camelai.com has it).
- `run.toolCalls` (`run.tool_calls`): the tool calls a run made, each
  `{ tool, toolCallId?, innerCallId?, ok, code? }`, the first 100.
- `client.requestStatus(id, { wait })` (`request_status(id, wait=)`) waits up
  to 25 s for the request to settle. `createAgentHandler`'s `send` takes `wait`
  (`true` or 1–25 seconds) and returns the reply when the run ends, and a new
  `wait` action asks about an earlier message without sending it again.
- `close()` drains: it tells the runtime it is shutting down, finishes the tool
  calls it is running for up to 25 s (`drainMs` / `drain=`), then disconnects,
  so a deploy that closes on SIGTERM loses no call. `drainMs: 0` (`drain=0`)
  closes at once, as before; `destroy()` never waits.
- A confirmation (`context.confirm`) is answered with `answer(true)` /
  `answer(True)` or `false`, as the docs show.
- Python: the package ships `py.typed` and `__all__`, and its missing-key error
  names `CAMELAI_API_KEY`.
- `camelrun mcp`: `list_agents` reports `loaded` and `toolsConnected`, its
  errors no longer suggest CLI commands, and `add_schedule` is marked
  open-world.

## 0.11.2 (TypeScript) / 0.7.2 (Python), 2026-10-01

- `@camelai/run` and `camelai-run` ship this version's docs for coding agents:
  `SKILL.md` (the setup skill also served at https://run.camelai.com/SKILL.md)
  and `sdk.md` (this reference), at `node_modules/@camelai/run/docs/` and next
  to `camelai_run`'s code. `camelai_run` is now a package rather than a single
  module; imports are unchanged.
- A missing API key's error (`new Agents()`, `Agents()`, the CLI) says where to
  create one, https://run.camelai.com/console/tokens, and points coding agents
  at SKILL.md.
- `npm create @camelai/run-app` writes an `AGENTS.md` (and a `CLAUDE.md` that
  imports it) for coding agents, and its agent names no model, so it gets the
  account's default; `AGENT_MODEL` still chooses one.

## 0.11.1 (TypeScript) / 0.7.1 (Python), 2026-09-30

- `@camelai/run/watch` (and so `createAgentChat`) reads a snapshot's history before
  asking whether a turn runs. A message sent just as the watcher connected could
  otherwise show in history with no turn running, and a chat's status went
  `submitted`, `ready`, `submitted` before the reply streamed.
- `verifyRuntimeToken` / `serveTools` (`verify_runtime_token` / `serve_tools`)
  with `runtime` set to either of the hosted runtime's URLs,
  `https://run.camelai.com` or `https://agents.camelai.dev`, expect the issuer
  `https://agents.camelai.dev`, which the hosted runtime's identity tokens name
  at both. Pass `issuer` to expect another.
- The default `url` (and the CLI's) is `https://run.camelai.com`, the hosted
  runtime's new address. `https://agents.camelai.dev` keeps working, with the
  same agents, tokens and OAuth grants, so an earlier version or a configured
  URL needs no change.
- `close()` stops `onEvent` (`on_event`): events still queued when it is called
  are dropped instead of handed over, and `close()` waits only for the call in
  progress. Before, a slow handler kept being called for the whole backlog after
  `close()` returned.

## Changes in 0.9 (Python 0.5)

- New: `Agents`, `upsert`, `run`, `stream`, `Run`, `RunError`, `input.answer()`.
  The lower-level API stays.
- The default `url` is `https://agents.camelai.dev` (was localhost); the API key
  also reads `CAMELAI_API_KEY`.
- `onEvent` is no longer awaited in the stream: handlers run in order apart from
  it, and their errors go to `onError`. Python's async `on_event` now runs.
- Requests have no default timeout (was 180 s); pass `signal` / `timeoutMs`
  (Python `timeout=`). At most 1000 may wait at once (was 8).
- A tool returning `undefined` sends `null` (was a failure).
- `context.idempotencyKey` is the stable key for side effects; `callId` changes
  with each attempt, as it always did.
- Tools may time out per tool (`timeoutMs`, `@tool(timeout=)`) and report
  `context.progress()`.
- Python tools may be plain functions (run in a thread).
- One process serves an agent's tools at a time (`APPLICATION_CONNECTED`,
  `takeover`, `attach: false`).
- `agent.session`'s token is left out of logs and JSON; use `agent.id` to name an
  agent.
- The types no longer come from Pi: `Message`, `AgentEvent` and the rest are the
  SDK's own.
- Keyed agents (made with an idempotency key) live until deleted, and upsert
  instead of failing when their configuration changes (server-side). The
  lower-level `createAgent` / `create_agent` without a key of yours still makes a
  scratch agent that lives a day.
- `serveTools`, `runtimeAuth`, `verifyRuntimeToken` (`serve_tools`,
  `verify_runtime_token`) require `tenant`, and refuse other tenants' tokens.
- `nodeListener` no longer trusts `X-Forwarded-*` unless `trustProxy: true`; set
  `origin` behind a proxy.
- The session's token is left out of its JSON (TypeScript) and it is not
  JSON-serializable (Python): store credentials explicitly,
  `{ id: session.id, token: session.token }` or `session.credentials()`.

## Examples

[`examples/`](https://github.com/qaml-ai/run/tree/1abca23598a45d0d2ac7a5ed78261a8e44fa5a3c/examples) (removed with the v1 clients; this link is the last version) has runnable programs, each of which exits when done:

| | |
| --- | --- |
| [`quickstart.ts`](https://github.com/qaml-ai/run/blob/1abca23598a45d0d2ac7a5ed78261a8e44fa5a3c/examples/quickstart.ts), [`quickstart.py`](https://github.com/qaml-ai/run/blob/1abca23598a45d0d2ac7a5ed78261a8e44fa5a3c/examples/quickstart.py) | the quickstart |
| [`stream.ts`](https://github.com/qaml-ai/run/blob/1abca23598a45d0d2ac7a5ed78261a8e44fa5a3c/examples/stream.ts) | streaming a run to the terminal |
| [`approval.ts`](https://github.com/qaml-ai/run/blob/1abca23598a45d0d2ac7a5ed78261a8e44fa5a3c/examples/approval.ts) | a tool that needs approval, answered in code |
| [`release-board.ts`](https://github.com/qaml-ai/run/blob/1abca23598a45d0d2ac7a5ed78261a8e44fa5a3c/examples/release-board.ts), [`inventory.py`](https://github.com/qaml-ai/run/blob/1abca23598a45d0d2ac7a5ed78261a8e44fa5a3c/examples/inventory.py) | an application's tools over its own data |
| [`team-todos.ts`](https://github.com/qaml-ai/run/blob/1abca23598a45d0d2ac7a5ed78261a8e44fa5a3c/examples/team-todos.ts) | served tools with the runtime's identity tokens |
| [`file-report.ts`](https://github.com/qaml-ai/run/blob/1abca23598a45d0d2ac7a5ed78261a8e44fa5a3c/examples/file-report.ts) | files in and out |

Each reads `CAMELAI_API_KEY` (and `CAMELAI_BASE_URL` for a runtime of your own).
`npm run demo:clients` runs the release board and inventory examples against a
temporary local runtime with scripted code, calling no model.

See [incoming webhook triggers](../guides/triggers.md) for the trigger management API and commands.
See [monitors](../guides/monitors.md) for checks that wake an agent only when something happens, and their API and commands.

### Usage breakdowns and retained run logs

TypeScript: call `agents.usage({ groupBy: ["agent", "model"], rollup: true })`,
`agents.agentUsage(id)`, or `agents.runs.log(runId)`.
Python: call `agents.usage(group_by=["agent", "model"], rollup=True)` or
`agents.runs.log(run_id)`. Pass `agent=id` to usage to filter one agent.
The lower-level Python runtime preserves its daily account totals when no
grouping is requested.

REST: `GET /v1/usage?groupBy=agent,model&rollup=true` returns
`{since, groupBy, rollup, totals, groups}`. Dimensions are agent, definition,
endUser, bucket, model and UTC day, in any combination. Costs are USD and include
signed reconciliation adjustments. Attribution begins with migration 127.
Bucket attribution begins with migration 136; earlier aggregates have a null
bucket. Use `groupBy=day,bucket,endUser` to include spending with no bucket or
subject alongside attributed spending.
`GET /v1/agents/{id}/usage` filters an agent. With rollup enabled, it filters
a root and includes its descendants; other dimensions keep their own values.
The default account usage response is unchanged.

`GET /v1/runs/{id}/log` returns `{run, durationMs, events}`. Each event contains
a message in history order, its index and its timestamp (null if unavailable).
Messages include model tool calls and tool results; the run contains errors,
usage and start/end times. This is reconstructed from durable messages, not a
transient streaming trace, and expires with the run. CLI equivalents:
`camelrun usage --by agent,model --rollup` and `camelrun run-log <runId>`.


Grouped usage uses daily aggregates retained for 400 UTC days. Expired rows are
excluded from reads and deleted in batches by each backend's maintenance loop.
Account-level daily totals keep their existing retention. `days` must be an
integer from 1 to 365 (default 30). Deleted agents' usage remains readable by
their tenant while its aggregates exist.

Set `limit` from 1 to 500 (default 100) and pass the returned `next` as
`cursor` to read grouped usage pages. Keep the other query parameters unchanged.
`totals` covers the complete filtered result, not just the page. TypeScript
accepts `limit`, `cursor`, and `workspaceId`; Python accepts `limit`,
`cursor`, and `workspace_id`.

Run logs take `limit` from 1 to 100 (default 50) and the returned `next` as
`cursor`. Each response is at most 256 KiB; each message at most 16 KiB and the
run summary at most 32 KiB. Oversized values become
`{truncated: true, originalBytes, preview}`; the event and page also report
`truncated: true`. A page boundary never discards the next message. Pass
these options to `runs.log(id, options)` in TypeScript or `runs.log(id, **options)`
in Python. Tool arguments and results can contain credentials or other sensitive
data echoed by tools; log access requires the tenant's credential.

CLI `camelrun usage` without `--by` returns the legacy daily report.

## Provision several resources

Use `POST /v1/apply` or `runtime.apply(manifest)` to create keyed volumes, definitions, and agents together. `camelrun apply file.json --dry-run` validates without saving. References are objects such as `{"$ref":"volumes.project"}`. Existing agents must be unchanged; reconfigure them through the existing configuration API. See [Provision an application](apply.md) for the transaction boundary.
