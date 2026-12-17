# camelRun v3 REST and hosted MCP

An **agent** holds reusable instructions, a model, tools and other defaults. A **session**
keeps the history and files for one person or job. Each prompt starts a **run** in that
session. A run can make model and tool **calls**.

[Moving from v2](migration.md) · [OpenAPI 3.1](openapi.json) · [All operations](#all-operations)

## Start a conversation

Use a tenant API key in the `Authorization: Bearer` header. With `CAMELRUN_API_KEY` set
and `jq` installed, this example creates one agent, opens a session and sends a message.
The model uses your account's default. The example prints only the agent ID, session ID
and reply.

```sh
camelrun_v3() {
  curl --fail-with-body -sS "https://run.camelai.com/v3/$1" \
    -H "Authorization: Bearer $CAMELRUN_API_KEY" \
    -H 'Content-Type: application/json' --data "$2"
}

camelrun_v3 agents '{"slug":"help","name":"Help desk","instructions":"Answer in one sentence."}' | jq -r .id
camelrun_v3 sessions '{"agent":"help","key":"ticket-41"}' | jq -r .id
camelrun_v3 sessions/ticket-41/messages '{"prompt":"What is a session?","wait":true}' | jq -r .text
```

Send another message to the same key to continue. Use a different key for a separate
conversation. Session keys are unique across a tenant, including sessions from v2.

## Agents

`POST /v3/agents` takes a required `slug`, optional display `name` (defaults to the slug)
and configuration fields at the top level. The slug `unassigned` and the `agent_`
prefix are reserved. Responses put the defaults in `config`.

```json
{
  "id": "agent_59a8775d979843338bfa31ebee9f5930",
  "slug": "help",
  "name": "Help desk",
  "config": { "instructions": "Answer in one sentence." },
  "createdAt": 1781000000000,
  "updatedAt": 1781000000000
}
```

Use the ID or slug in place of `{agent}`. `PATCH` replaces just the supplied top-level
fields. For example, `PATCH /v3/agents/help` with `{"name":"Customer care"}`
keeps the ID, slug, defaults and config revision (`updatedAt`). `PUT` replaces the defaults. Deleting an agent
keeps its sessions and their original agent ID. Recreating the slug gives the new
agent a different ID.

## Sessions

`POST /v3/sessions` takes an optional `key`, an agent ID or slug in `agent`, and
overrides such as `instructions` or `model` at the top level. Omit `agent` to create
a separate **Untitled agent** with a generated slug. You can rename it like any
other agent. The session copies its settings at creation. Editing the agent changes
the defaults for future sessions.

Use a stable key or send the same `Idempotency-Key` header on retries of the same
request. A retry returns the existing session without creating a second agent.
If initialization is still in progress, wait for the `Retry-After` interval on
`409 session_creation_pending` before retrying.
Reusing a session key with different settings gives `409 idempotency_conflict`.
Keep the first response's `sessionToken` private if you receive one. A retry does
not issue a new token.

Use the ID or key in place of `{session}`. A session or run identifies the agent
with three fields. `agent` is the recorded slug, `agentId` is the stable ID and
`agentName` is the display name. Each can be `null`. A legacy record may have a
slug but no verified agent ID. Use `agentId` for identity checks.

Here are the main fields of a new session. `agentRevision` is the agent's
`updatedAt` when the session took its snapshot, if known.

```json
{
  "id": "agt_18bd5cbe2e351124",
  "key": "ticket-41",
  "kind": "customer",
  "agent": "help",
  "agentId": "agent_59a8775d979843338bfa31ebee9f5930",
  "agentName": "Help desk",
  "agentRevision": 1781000000000,
  "state": "idle"
}
```

Read `state` on session creation, retries, lists and detail. The detail response
also reports runtime activity in `status` (`running` or `idle`) when available.

| Session state | Meaning |
| --- | --- |
| `active` | Running or runnable queued work, including system waits such as sleeps and retries |
| `waiting` | A person or client needs to answer an input or approve a tool. Queued work behind it remains blocked. |
| `idle` | No open work, including before the first run and after a failed run |
| `deleting` | Deletion is in progress. Follow the deletion response's `statusUrl` for the result. |

`GET /v3/sessions?agent=help&state=waiting` returns `sessions` and `nextCursor`.
Filter by agent ID for an exact parent, including a deleted one. Use
`agent=unassigned` for legacy sessions with `agentId: null`. System sessions such
as internal workers and forks are hidden unless you set `includeSystem=true`.
The page size defaults to 50 and accepts a `limit` up to 200. State filters
apply within each page. Even after an empty page, pass `nextCursor` as `cursor`
with the same filters until there is no next cursor.

## Runs and calls

- `POST /v3/sessions/{session}/messages` and `POST /v3/sessions/{session}/runs`
  both take `prompt` and run options. Use `idempotencyKey` in the JSON body for
  run retries. Set `wait: false` to submit and poll. The run has `id`, `sessionId`
  and its own `status` (`queued`, `running`, `input_required`, `completed`, `failed`
  or `cancelled`).
- For `input_required`, read `GET /v3/sessions/{session}/inputs`. Post
  `{"approved":true}` for an approval or `{"answer":"A"}` for a question to
  `/v3/sessions/{session}/inputs/{inputId}`.
- Read the run under its session for immediate results. `GET /v3/runs/{runId}`
  uses the tenant index, which can lag. Both `GET /v3/runs` and
  `GET /v3/sessions/{session}/runs` return `id` and `runId` with the same value.
- `GET /v3/runs` and `GET /v3/runs/summary` accept `session` (ID or key),
  `agent` (recorded slug, also accepted as `agentSlug`) and `agentId` (exact ID).
  `agent=help` includes earlier agents that used that slug. Use
  `agentId=agent_59a8775d979843338bfa31ebee9f5930` to select just one.
  Use `GET /v3/runs/summary?groupBy=session` for totals by session or
  `groupBy=userId` for totals by user.
- `usage.activeMs` measures time spent running in milliseconds. Indexed runs
  expose `activeMs` at the top level. Add `?include=responses` to a run detail
  request to see the corresponding charge in `totals.activeTimeUsd`.
- Append `/calls` to either run path to list `calls` with `kind: "model"`
  or `kind: "tool"`. The first page includes the tool calls. For more model
  receipts, pass `nextResponseOffset` as `responseOffset` until absent.
- `POST /v3/runs` takes `input` for one stateless run. It creates no session.
- Events are JSON pages. Use the [v2 API](../../v2/docs/API_V2.md) for live
  streams and details of shared config fields, run options, schedules and limits.

## Access and errors

A full-access team key works on both versions. The stored scopes are unchanged.
In v3 a restricted tenant key with only session permissions such as `agent:*`
has no session binding, so it cannot manage agents, create or access sessions,
or query their runs. Use the session's own `agt_tok_` for reads, runs and answers
(`agent:read`, `agent:run` and `agent:input`). It cannot access sibling sessions.
With OAuth, the `agents` grant covers plain configurations, session creation and forks.
Also grant `credential:write` to attach or detach stored credentials, to change or
delete defaults that use them, or to create or fork a session that inherits them.
This includes credential references for MCP servers and GitHub repositories.

HTTP errors have `error.code` and `error.message`. A missing agent returns
`404 agent_not_found`, a missing session `404 session_not_found`.

## All operations

Connect an MCP client to `https://run.camelai.com/v3/mcp` for one team.
Supply path parameters and query or JSON fields as top-level tool arguments.
For example, call `send_message` with `{"session":"ticket-41","prompt":"Continue"}`.
For `create_session`, use `idempotencyKey` for the HTTP idempotency header.
MCP omits session tokens. The OpenAPI operation IDs match the tool names.

<!-- v3-docs.ts -->

| HTTP | MCP tool | Action |
| --- | --- | --- |
| `POST /v3/agents` | `create_agent` | Create an agent |
| `GET /v3/agents` | `list_agents` | List agents |
| `GET /v3/agents/{agent}` | `get_agent` | Read defaults |
| `PUT /v3/agents/{agent}` | `replace_agent` | Replace defaults |
| `PATCH /v3/agents/{agent}` | `update_agent` | Edit name or defaults |
| `DELETE /v3/agents/{agent}` | `delete_agent` | Delete the agent and keep its sessions |
| `POST /v3/sessions` | `create_session` | Create a session |
| `GET /v3/sessions` | `list_sessions` | Filter sessions |
| `GET /v3/sessions/{session}` | `get_session` | Get current settings and state |
| `DELETE /v3/sessions/{session}` | `delete_session` | Start deletion |
| `GET /v3/sessions/{session}/deletion` | `get_session_deletion` | Check deletion progress |
| `PATCH /v3/sessions/{session}/model` | `update_session_model` | Change the model while idle |
| `PATCH /v3/sessions/{session}/spend-limit` | `update_session_spend_limit` | Change the spend limit while idle |
| `PUT /v3/sessions/{session}/repo` | `ensure_session_repo` | Ensure a repository exists |
| `POST /v3/sessions/{session}/messages` | `send_message` | Start a run in this session |
| `POST /v3/sessions/{session}/runs` | `start_run` | Start a run in this session |
| `GET /v3/sessions/{session}/runs` | `list_session_runs` | Read recent session runs |
| `GET /v3/sessions/{session}/runs/{runId}` | `get_session_run` | Get one run |
| `GET /v3/sessions/{session}/runs/{runId}/calls` | `list_session_calls` | List model and tool calls |
| `GET /v3/sessions/{session}/runs/{runId}/artifacts` | `get_session_run_artifacts` | Read a diff or patch |
| `POST /v3/sessions/{session}/runs/{runId}/cancel` | `cancel_session_run` | Cancel an open run |
| `POST /v3/sessions/{session}/runs/{runId}/replay` | `replay_run` | Replay a recorded run |
| `POST /v3/sessions/{session}/abort` | `abort_session` | Stop work in this session |
| `GET /v3/sessions/{session}/events` | `list_events` | Read a JSON event page |
| `GET /v3/sessions/{session}/history` | `get_history` | Read messages |
| `POST /v3/sessions/{session}/import-history` | `import_history` | Import messages |
| `POST /v3/sessions/{session}/compact` | `compact_session` | Summarize earlier messages |
| `POST /v3/sessions/{session}/reset-context` | `reset_context` | Reset the model context |
| `POST /v3/sessions/{session}/fork` | `fork_session` | Fork session history |
| `GET /v3/sessions/{session}/inputs` | `list_inputs` | List pending inputs |
| `POST /v3/sessions/{session}/inputs/{inputId}` | `answer_input` | Respond to an input |
| `POST /v3/sessions/{session}/schedules` | `create_schedule` | Schedule work |
| `GET /v3/sessions/{session}/schedules` | `list_schedules` | List schedules |
| `DELETE /v3/sessions/{session}/schedules/{scheduleId}` | `delete_schedule` | Remove a schedule |
| `POST /v3/sessions/{session}/dream` | `dream` | Consolidate memory |
| `POST /v3/runs` | `run_stateless` | Run once without a session |
| `GET /v3/runs` | `list_runs` | List indexed runs |
| `GET /v3/runs/summary` | `summarize_runs` | Group indexed runs |
| `GET /v3/runs/{runId}` | `get_run` | Get one run |
| `GET /v3/runs/{runId}/calls` | `list_calls` | List model and tool calls |
| `GET /v3/runs/{runId}/artifacts` | `get_run_artifacts` | Read a diff or patch |
| `POST /v3/runs/{runId}/cancel` | `cancel_run` | Cancel an open run |
