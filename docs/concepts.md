# Concepts

This page describes camelRun v2 (`/v2`). Every endpoint is in the
[v2 API reference](../v2/docs/API_V2.md).

## Agents are durable and keyed

An agent is a conversation that lasts. Its history, files, configuration
(model, instructions, tools, MCP servers, builtins, skills) and pending work
live in the runtime, not in your process. Each agent is its own Durable Object
(`AgentDO`). It sleeps when idle and wakes for a run, a schedule, a channel
message or a webhook, then picks up where it left off.

You name an agent with a **key**, your own id for it, such as `support-triage`,
`user-123` or `thread-9f2c`.

```sh
curl -X PUT $BASE/v2/agents/user-123 -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"instructions": "…", "model": "…", "builtins": ["files", "bash"]}'
```

```ts
const agent = await client.agents.upsert("user-123", { instructions, model, tools });
```

- **The same key is the same agent**, from any process, until you delete it
  (`DELETE /v2/agents/:key`).
- **Upsert creates the agent** if there's none. Otherwise it applies the
  configuration you pass, and the history carries over.
- **Create only**: with the header `If-None-Match: *` the `PUT` fails with
  `412 agent_exists` when the key is taken, and changes nothing. Use it when
  a new name must not replace an agent made meanwhile
  (`{ createOnly: true }` in the TypeScript SDK, `create_only=True` in Python).
- **The response** is `{ id, key, agentToken, repoId, branch, model, created }`.
- **The agent token** (`agt_tok_…`) lets its holder run that one agent, read
  it, and answer its inputs. It can't delete it or change its configuration.
  Use it from browsers. Your API key (`cr_live_…`) stays on your server.
- **Agents are addressed by key or by id** (`/v2/agents/:idOrKey`).

## Runs

A run is one prompt and everything the agent does about it.

```sh
curl $BASE/v2/agents/user-123/runs -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"prompt": "…", "wait": true}'
```

- **The call waits by default** (`wait: true`) for the run to finish or pause
  for input. Pass `wait: false` to return immediately and read the run later
  with `GET /v2/agents/:key/runs/:runId`.
- **Status** is one of `queued`, `running`, `input_required`, `completed`,
  `failed` or `cancelled`.
- **An agent made without a model follows the account default** (`camelrun/default`), and the platform default
  while the account has none; an agent made with a model keeps it.
- **The agent list shows each agent's latest run** (`latestRun`, `needsInput`
  and `failedRuns24h` on `GET /v2/agents`), so you can find the agents that
  failed or are waiting for an answer without reading each one.
- **A prompt sent while a run is active** is queued (`whileRunning: "queue"`)
  or steers the active run (`"steer"`).
- **The agent's `queue`** setting (`{ mode: "each" | "batch", windowMs }`)
  decides whether queued prompts run one by one or are batched into one run.
  A batched run points at the run it joined (`batchedInto`).
- **Optional per-run settings:**
  - `idempotencyKey`;
  - `outputSchema`, for structured `output`;
  - `maxSteps`;
  - `spendLimitUsd`;
  - `actor`, the application user the run is for. Signed tool calls (MCP
    servers with `auth: { type: "runtime" }`) carry it as `act`.
- **Stopping:** `POST /v2/agents/:key/abort` stops the active run.
- **One-off answers:** for stateless calls use `POST /v2/runs`. For
  classification, use `POST /v2/decisions`.

## The result is the truth; events are for display

The run record (`text`, `output`, `toolCalls`, `filesChanged`, `usage`,
`error`) is authoritative. Events stream what happens as it happens:

- over SSE: `GET /v2/agents/:key/events?after=<seq>` with `Accept: text/event-stream`;
- as a JSON page: the same URL without that header;
- over the agent's WebSocket: `GET /v2/agents/:key/ws`.

Every event has a `seq`. Reconnect with `after` (or `Last-Event-ID`) to resume
without gaps. `GET /v2/agents/:key/history` pages through the conversation.

## Tools: where they run

- **Local tools** run in your process. The SDK opens the agent's WebSocket,
  registers them, and answers `tool_call` messages with `tool_result`. A local
  tool works only while a process is connected to serve it.
- **Webhook tools** have a `url`. The runtime POSTs each call over HTTPS with
  `X-CamelRun-Agent`, `X-CamelRun-Run` and the tool's own `headers`. The call
  is not signed: authenticate it with a secret you put in `headers`.
- **MCP servers** (`mcpServers: [{ name, url, … }]`) are reached over HTTP. With
  `auth: { type: "runtime" }` each call carries a tool-identity JWT as
  `Authorization: Bearer` (keys at `/v2/.well-known/jwks.json`), with the agent
  subject (`sub`) and the authenticated actor (`act`). Your server checks it
  before trusting the call. This is the only kind of tool call that is signed.
- **Builtins** run in the platform. Enable them by category:
  - `files`, `bash` and `codemode`;
  - `browser`;
  - `web_search` and `web_fetch`;
  - `images`;
  - `delegate` (sub-agents) and `workflows`;
  - `human`, `skills` and `tool_search`.

  `bash` and the file tools work on the agent's repo (see [Files](#files)).
  `codemode` runs JavaScript in a QuickJS sandbox.

## People in the loop

A tool marked `requiresApproval`, or the `human` builtin, pauses the run as
`input_required`, with the pending `inputs`. Answer one with
`POST /v2/agents/:key/inputs/:inputId` (`{ approved }` or `{ answer }`), and
the run resumes.

## Files

Every agent has a repo: a content-addressed, Git-like tree with history. It is
stored in camelFS on Durable Objects and R2.

- Shell commands run in a Cloudflare Container that mounts the repo at
  `/workspace`, and every command's changes are committed atomically.
- Read and write repos directly with `/v2/repos/:repoId/…`: files, write, ls,
  grep, history, restore.
- Agents can share a repo (`repoId`) and work on a branch (`branch`).

## Long conversations

The runtime compacts history automatically as it grows
(`compactThresholdTokens`), and can compact while idle (`compactOnIdle`).
`POST /v2/agents/:key/compact` compacts now; `POST /v2/agents/:key/reset-context`
starts the context over from a summary. Both keep the full history readable.

`dreaming` (or `POST /v2/agents/:key/dream`) runs a memory-consolidation pass
that writes `/workspace/MEMORY.md`.

## Forking

`POST /v2/agents/:key/fork` (`{ key?, atSeq? }`) creates a new agent with the
history up to `atSeq` and a fork of the repo. Use it to try something without
touching the original.

## Waking later

- **Schedules** (`/v2/agents/:key/schedules`) send a prompt or start a workflow directly.
  Use an interval, a one-time date or a cron expression in an IANA `timeZone` or in UTC.
- **Channels** (`/v2/channels`) route Slack, email and HTTP webhooks into keyed
  agents.
- **Webhooks** (`/v2/webhooks`) deliver events to your endpoint, signed with
  `X-CamelRun-Signature`.

## Definitions and skills

- **A definition** (`PUT /v2/definitions/:slug`) is a reusable configuration.
  An agent upserted with `definition: "<slug>"` takes its fields from it.
- **Skills** (`PUT /v2/skills/:slug`) are tenant-wide `SKILL.md` documents
  with reference files. An agent's `skills` list (exact slugs, prefix globs, or
  `"*"`) adds a skills index to its instructions, plus `read_skill` and
  `search_skills` tools.

## Several agents

- The `delegate` builtin lets an agent start sub-agents.
- `POST /v2/agents/:key/workflows` runs deterministic replay workflows, which
  coordinate agents from code.
- Your application can also run many keyed agents side by side, for example
  one per user or per conversation.
