# camelRun v3 REST and hosted MCP

An **agent** holds reusable instructions, a model, tools and other defaults. A **session**
keeps the history and files for one person or job. Each prompt starts a **run** in that
session. A run can make model and tool **calls**.

[Moving from v2](migration.md) · [What still needs v2](migration.md#what-still-needs-v2) · [OpenAPI 3.1](openapi.json) · [All operations](#all-operations) · [MCP tools and CLI commands](cli-parity.md)

## Start a conversation

With the [CLI](../../packages/cli/README.md#opt-in-to-v3), use `camelrun login` or
set `CAMELRUN_API_KEY`. The CLI uses the same v3 REST operations as hosted MCP.

```sh
camelrun v3 agents create --slug help --instructions "Answer in one sentence."
camelrun v3 sessions create --agent help --key ticket-41
camelrun v3 sessions message ticket-41 "What is a session?" --stream
```

To try the same steps with curl, start with a fresh agent slug and session key.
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

## Models

Use a team key or an OAuth grant with model or agent read access. Session tokens
cannot read the team catalog.

`GET /v3/models` returns `models`, `total`, `defaultModel` and the usual read metadata
(`scope`, `coverage`, `nextCursor`). It lists usable models by default. Set
`include=unavailable` or `available=false` to include the rest with an
`unavailableReason`. Use `keyScope` to check availability against a named key set.
Filter by `provider`, search IDs and aliases with `q`, or set `reasoning=true` or
`false`. Set `detail=false` for compact rows. Pages default to 30 models and cap
`limit` at 100. Repeat the filters with `cursor=nextCursor` until `nextCursor` is null.

`GET /v3/models/azure%2Fgpt-6-luna` returns one full model with read metadata,
even when unavailable. Encode the entire catalog ID as one path parameter.
It accepts `keyScope` and returns 404 for an unknown ID. Use the row's `id` for
lookup. Names in `aliases` are searchable with `q`. Pass the unescaped ID
to the CLI or the hosted MCP tool `get_model`. The `list_models` tool accepts
the same selectors as REST.

```sh
camelrun v3 models list --provider azure --include unavailable --all
camelrun v3 models get azure/gpt-6-luna --key-scope research
```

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

### Sandbox size

Set `sandbox.instanceType` on an agent or session. Hosted MCP accepts the same object in
`create_agent`, `update_agent`, `replace_agent`, `create_session` and `update_session_config`.
For example, this agent requests the maximum size for future sessions.

```sh
camelrun v3 agents create --slug builder --sandbox '{"instanceType":{"vcpu":8,"memoryMib":24576,"diskMb":40000}}'
```

You can choose `standard-1` through `standard-4`, use `null` for the deployment default,
or supply all three custom fields. `vcpu` ranges from 0.0625 to 8, `memoryMib` from 256 to
24576 and `diskMb` from 2000 to 40000. Use whole MiB for memory and whole MB for disk.
A `sandbox` update replaces that entire field, so include any environment settings you want to keep.
Changing an agent leaves existing sessions alone. An explicit size change on a session
takes effect at the next workspace command.

The hosted default stays at `standard-2` (1 vCPU, 6 GiB, 12 GB) at $0.00003584 per command
second. The maximum costs $0.0002228 per command second and permits up to 159 idle seconds.
See [sandbox sizing and prices](../operations/sandbox.md#workspace-size).

### Copy an agent with its secrets

Submit the redacted `config` from a read and specify the source agent ID or slug in
the `secretsFrom` query parameter. REST rejects `secretsFrom` in the JSON body,
including inside `config`. For example, use `POST /v3/agents?secretsFrom=help`
with a new slug and the copied defaults. The CLI equivalent is

```sh
camelrun v3 agents get help --json | jq '.config' > defaults.json
camelrun v3 agents create --slug help-copy --config defaults.json --secrets-from help
```

`PUT` and `PATCH /v3/agents/{agent}` also accept this parameter. Only submitted
`***` placeholders are filled, first from the destination and then from the source
in the same tenant. MCP servers and tools must have a unique matching name and the
same URL origin. Masked URLs must match exactly. Verification environment values
match by key. Responses stay redacted. An unmatched placeholder returns
`400 redacted_value_unmatched`. A missing source during restoration returns
`404 agent_not_found`. OAuth requires both `agents` and `credential:write`.

On hosted MCP, pass `secretsFrom` to `create_agent`, `replace_agent` or `update_agent`.
In TypeScript, pass `{ secretsFrom: "help" }` after the body to `agents.create`,
`agents.replace` or `agents.update`. In Python, use `secrets_from="help"`.

## Sessions

`POST /v3/sessions` takes an optional `key`, an agent ID or slug in `agent`, and
overrides such as `instructions` or `model` at the top level. Omit `agent` to create
a separate **Untitled agent** with a generated slug. You can rename it like any
other agent. The session copies its settings at creation. Editing the agent changes
the defaults for future sessions.

To start the first run at creation, include `prompt`. Its options are
`idempotencyKey`, `whileRunning`, `admission`, `wait`, `outputSchema`, `maxSteps`
and `supersedeInputs`. The response includes `run` on the first creation.
Settings such as `runLimits`, `spendLimitUsd` and `verify` apply to the session.
See [OpenAPI](openapi.json) for all configuration fields.

Use a stable key or send the same `Idempotency-Key` header on retries of the same
request. A retry returns the existing session without creating a second agent.
If initialization is still in progress, wait for the `Retry-After` interval on
`409 session_creation_pending` before retrying.
Reusing a session key with different settings gives `409 idempotency_conflict`.
Keep the first response's `sessionToken` private if you receive one. A retry does
not issue a new token.

Change one existing session with `PATCH /v3/sessions/{session}/config`. The response
is the updated session with masked headers. This works during a run and keeps
conversation history and agent defaults intact. An unknown ID or key returns
`404 session_not_found`. Use a full-access team key or grant OAuth both `agents`
and `credential:write`, as for v2 PUT. Session tokens cannot change settings.

Supply at least one of `instructions` (alias `systemPrompt`), `tools`, `mcpServers`,
`builtins`, `builtinTools`, `skills`, `approvalRequired` or [`sandbox`](#sandbox-size).
Omitted fields stay unchanged. Each array replaces the entire list. Set `sandbox` to
`null` to clear its environment and return to the default size. Send `[]` to remove all custom
tools or MCP servers, or `builtinTools: null` to restore the default allowlist.
For custom tools and MCP servers, a masked header (`***`) keeps its saved value
when the name, URL origin and header name match. A masked URL must match the
saved URL after redaction. Unmatched masks return `400 redacted_value_unmatched`
without changing the session. Use separate routes for model and spend changes.

```sh
camelrun v3 sessions config ticket-41 --instructions "Answer briefly" --tools '[]'
```

Hosted MCP exposes `update_session_config`. Use `client.sessions.updateConfig(key, patch)`
in TypeScript or `client.update_session_config(key, mcp_servers=[])` in Python.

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
| `active` | A run or workflow is executing. This includes system waits such as sleeps and retries. |
| `waiting` | A person or client needs to answer an input or approve a tool. Queued work behind it remains blocked. |
| `queued` | A run has not started yet. It may be waiting for admission (concurrency or rate limit), admitted or locally queued. |
| `idle` | No open work, including before the first run and after a failed run |
| `deleting` | Deletion is in progress. Follow the deletion response's `statusUrl` for the result. |

Deletion takes precedence. Otherwise the first matching row above wins. A running
session stays active when another run queues. An admitted message that supersedes
a pending question no longer needs an answer and counts as queued until it starts.
Use `GET /v3/sessions?state=queued` or `camelrun v3 sessions list --state queued`.
Slot history counts admission waits only. A session can already hold a slot while queued.

`GET /v3/sessions?agent=help&state=waiting` returns `sessions` and `nextCursor`.
Filter by agent ID for an exact parent, including a deleted one. Use
`agent=unassigned` for legacy sessions with `agentId: null`. System sessions such
as internal workers and forks are hidden unless you set `includeSystem=true`.
The page size defaults to 50 and accepts a `limit` up to 200. State filters
apply within each page. Even after an empty page, pass `nextCursor` as `cursor`
with the same filters until there is no next cursor.

Session lists accept `prefix` (case-insensitive key or ID prefix), `order=recent`
(the default) or `order=id`, and `channel` (channel ID, kind or adapter).
Use one of `personId`, `email` or `person` (ID or email) to match participants.
The lookup uses indexed run actors and their current aliases within this team.
An email match describes a recorded actor. It does not verify who sent a message.

Each row includes `effectiveModel`, `keyScope`, `repoId`, `branch`, `isRunning`,
`waitingForAnswer`, `failedRuns24h` and `lastRun`. The last run has `id`, `status`,
`at` and an optional `error`. Before the first report it is null. These fields
come from the tenant index and can lag the live `state`.

`total` counts indexed matches before the live state filter. `counts.total`,
`counts.waitingForAnswer` and `counts.lastRunFailed` also exclude channel test
sessions. `failures24h.runs` and `failures24h.sessions` cover the whole account.
`complete` means the first page covered all matches.

For “Switch to the default model”, request
`GET /v3/sessions?agent=help&modelDiffers=true&limit=1`. Read `counts.total` for
the console count or `total` for all matching rows including channel tests.
Use `list_sessions({ agent: "help", modelDiffers: true })` on hosted MCP or
`camelrun v3 sessions list --agent help --model-differs --all`.

The filter compares the session snapshot with its agent's current default by
immutable agent ID, resolving aliases and account defaults on both sides.
Inherited and explicitly equal models match the default until the effective
models diverge. Sessions without a surviving agent never qualify. Normal list
visibility applies, including sessions being deleted until they leave the index.
Run completion does not remove a session. Omit the flag or pass false for all models.

### Switch sessions to their agents' default models

Send one JSON body to `POST /v3/sessions/reset-models`. Choose either distinct
session IDs (duplicates are counted once, keys aren't accepted) or
`modelDiffers: true` with an optional agent ID or slug. The filter covers the
same rows as the list's `total`, including channel tests. Both modes exclude
system and pending sessions. Unknown fields and mixed selections return 400.

```json
{"ids":["agt_a","agt_b"]}
```

```json
{"modelDiffers":true,"agent":"help","dryRun":true}
```

A preview reads the index only. `wouldSwitch` counts candidates before live
checks. Omit `dryRun` to apply. A page with one change and one busy session returns

```json
{"requested":2,"matched":2,"switched":1,"wouldSwitch":0,"skipped":1,"failed":0,"skips":[{"id":"agt_b","reason":"session_busy"}],"failures":[],"nextCursor":null}
```

`requested` counts IDs examined on this page. `matched` counts differing sessions
with a surviving agent. Each page snapshots current agent defaults. An omitted
or `camelrun/default` model follows the account default. A later agent edit
can make the session differ again. Equal effective models keep their stored value.
The same idle check as PATCH skips running, queued and input-blocked sessions.
A concurrent model change skips as `model_changed` and a session being deleted
skips as `session_deleting`. If a migrated agent still has `modelNeedsChoosing`,
its sessions skip as `model_required` even after PATCH sets a model. This matches
session creation without an override. Malformed non-string models also skip,
while null or omitted models normally follow the account default. These `model_required`
sessions keep their overrides and do not count toward `wouldSwitch` in previews.
The reserved filter `agent: "unassigned"` matches nothing. Use the immutable ID
to target a legacy agent with that slug. History, key scope
and other settings stay intact. Each write is independent. Check `failures`
for errors such as `model_unavailable` and retry after resolving them.

Team write access is required even for previews. Session tokens get 403.
Missing, hidden and other teams' IDs all skip as `session_not_found`.
Missing parents skip as `agent_not_found`, including after slug reuse.
Repeating a successful reset skips `already_default` or finds no filter match.

Each page examines up to 200 IDs to bound session calls and index writes.
Repeat the same body with `cursor` set to `nextCursor` until null. This walks
by ID as the filter shrinks. Start again without a cursor to revisit skips
or apply a preview. List offsets are separate.

Hosted MCP uses `reset_session_models` with the same body. TypeScript has
`client.sessions.resetModels({ modelDiffers: true })` and Python has
`client.reset_session_models(model_differs=True, dry_run=True)`.

```sh
camelrun v3 sessions reset-models --ids agt_a,agt_b --json
camelrun v3 sessions reset-models --model-differs --agent help --dry-run --all --json
```

### Attach files

Send `POST /v3/sessions/ticket-41/files` with a JSON body like this one.
On hosted MCP, call `upload_files` with the same fields and `"session": "ticket-41"`.

```json
{"files":[{"name":"notes.txt","text":"Hello"},{"name":"data.bin","base64":"AP8="}]}
```

Use a plain filename (up to 255 UTF-8 bytes) and exactly one of UTF-8 `text`
or standard padded `base64`. The optional `contentType` defaults to `text/plain`
for text and `application/octet-stream` for binary data. Supply the image type
for pictures. Media types can be up to 255 characters.

Send 1–20 files. Both the REST request and the repository write must fit in
32 MiB of JSON each, including generated paths and commit metadata in the write.
The serialized write must also fit in one 32 MiB RPC. Mixed Unicode text uses
UTF-8 base64 when that is smaller than sending a two-byte string.
Base64 expands binary files by about a third, so a CLI batch
must be smaller than 24 MiB before encoding. Hosted MCP also limits the entire
JSON-RPC message to 8 MiB. Uploads require the same permission as starting a run and
respect the session's read-only workspace paths.

The session saves the batch in one commit. Each file gets its own
`uploads/<id>/<name>` path. Pass the returned `files` array of
`{path, commit, contentType}` objects unchanged to `send_message` or
`start_run` in that session. Uploading alone starts no run.

```sh
camelrun v3 sessions upload ticket-41 notes.txt data.bin --json > refs.json
camelrun v3 sessions run ticket-41 "Summarize these" --config refs.json
```

TypeScript exposes `client.sessions.uploadFiles(session, files)` and Python
exposes `client.upload_files(session, files)`. Both return the REST envelope.

## Runs and calls

- `POST /v3/sessions/{session}/messages` and `POST /v3/sessions/{session}/runs`
  both take `prompt` and run options. Use `idempotencyKey` in the JSON body for
  run retries. Set `wait: false` to submit and poll. The run has `id`, `sessionId`
  and its own `status` (`queued`, `running`, `input_required`, `completed`, `failed`
  or `cancelled`).
- To continue a caller's [OpenTelemetry trace](../guides/otel.md), send a W3C
  version `00` `traceparent` header on either request or on `POST /v3/sessions` with
  a prompt. Use `--traceparent` in the CLI or the `traceparent` argument on
  `send_message`, `start_run` or `create_session` in hosted MCP. An `answer_input`
  request can supply a parent for a new background result run. Resumed runs
  keep their original trace. Invalid values on new runs
  start a new trace. Every run span has `gen_ai.conversation.id` set to the session ID.
- `admission` defaults to `queue`. Use `reject` for an immediate 429 at a team limit.
  `whileRunning` defaults to `queue`. Use `steer` to redirect active work.
  Use queue mode for `files` (each needs `path`, `commit` and `contentType`),
  `verify`, `outcome`, `notify.webhook`, `browserCredentials` and run limits.
  A tenant key is required to set `actor` or override `keyScope`.
- Runs return `text`, structured `output` or null, and `error` or null.
  Session runs report `startedAt` and, once settled, `endedAt` in epoch milliseconds.
  Admission can add `queuedAt` and a one-based `queuePosition` while queued.
  Look for `firstTokenMs` and `firstToolMs` inside `usage` or on the indexed row.
- For `input_required`, read `GET /v3/sessions/{session}/inputs`. Post
  `{"approved":true}` for an approval or `{"answer":"A"}` for a question to
  `/v3/sessions/{session}/inputs/{inputId}`.
- Open a shared run with `GET /v3/runs/{runId}` or `get_run`. It resolves the
  session and includes responses by default. Use `responseOffset` to page.
  Append `/calls` or use `list_calls` for model and tool calls. If the session
  or run is missing, tenant readers get the indexed row with `indexedOnly: true`
  and the calls endpoint returns an empty `calls` array alongside it.
  Before indexing, a link may return `404 run_not_found`. Session tokens
  can only read their own session's live runs.
- Both `GET /v3/runs` and `GET /v3/sessions/{session}/runs` return matching
  `id` and `runId`. Lists and details include `title`, up to 120 Unicode code
  points from the first customer message with whitespace collapsed. Email uses
  the subject when present, otherwise the body. Channel instructions are excluded.
  Titles are null for runs with history disabled, non-text inputs, suspected
  credentials and source text longer than 65,536 UTF-16 code units. To protect
  channel pairing codes, titles are also null for any token of exactly 18 hex
  digits, including URL-encoded copies. Older runs may have no title.
  An indexed title can remain visible after session deletion.
- `GET /v3/runs` and `GET /v3/runs/summary` accept `session` (ID or key),
  `agent` (recorded slug, also accepted as `agentSlug`) and `agentId` (exact ID).
  `agent=help` includes earlier agents that used that slug. Use
  `agentId=agent_59a8775d979843338bfa31ebee9f5930` to select just one.
  Use `GET /v3/runs/summary?groupBy=session` for totals by session or
  `groupBy=personId` for totals by person. Filter by `personId`,
  `personFirstSeenSince` or `personFirstSeenUntil`. Existing `userId` filters,
  fields and grouping remain available.
- `usage.activeMs` measures time spent running in milliseconds. Indexed runs
  expose `activeMs` at the top level. Add `?include=responses` to a run detail
  request to see the corresponding charge in `totals.activeTimeUsd`.
- Append `/calls` to either run path to list `calls` with `kind: "model"`
  or `kind: "tool"`. The first page includes the tool calls. For more model
  receipts, pass `nextResponseOffset` as `responseOffset` until absent.
- `POST /v3/runs` takes `input` for one stateless run. It creates no session.
  Supply `images` as objects with `mediaType` and base64 `data`. Optional settings
  include `model`, `instructions`, `language`, `tools`, `outputSchema` and `admission`.
  Both stateless and session runs accept `maxSteps`, `spendLimitUsd` and `runLimits`.
  The six limit fields also work at the top level and override nested values.
  If supplied together, `maxCostUsd` and `spendLimitUsd` must match.
- `GET /v3/sessions/{session}/events` returns JSON pages by default. Use
  `after=latest` on a JSON request to get the current `nextAfter`. To stream
  from there, pass that number as `after` when opening SSE. SSE does not
  accept `after=latest`. The MCP tool `list_events`
  returns pages and `camelrun v3 sessions events ticket-41 --follow` polls them.
- Send `Accept: text/event-stream` for SSE. Add `follow=1` to stay connected
  across idle periods. With `runId`, the stream ends on completion, failure,
  cancellation or input required. Resume after a non-negative sequence with
  `after` or `Last-Event-ID` (takes precedence). Each frame uses the sequence
  as `id`, the v3 type as `event` and the JSON event record as `data`.
  Expect heartbeat comments every 10 seconds and reconnect after the
  four-minute lease. The same options work under `/console/v3`.
- See the [v2 API](../../v2/docs/API_V2.md) for shared config fields, run
  options, schedules and limits.

### Handoffs

Set `handoffTools` on an agent to a list of distinct tool names, for example
`["transfer_to_support"]`. New sessions snapshot the list. Use `[]` to clear it.
Tagging a tool does not grant access to it. An acknowledged tagged tool asks Pi
to end the run without another model request. In a parallel round every call
must request termination. Nested calls cannot stop their enclosing program.

When Pi ends the run on that tool round and settlement succeeds, the run
appears as `status: "completed"` with `handedOff: true`
and `handoff: { tool, callId, at }`. The timestamp is the run end in Unix milliseconds.
Attempts, tool errors, timeouts and cancelled runs do not count. A subsequent
spend-limit or grader failure remains a failure. Grading stays in
`outcome`. Session `handedOff` follows the latest indexed run. Filter indexed runs
and summaries with `handedOff=true` or `handedOff=false` (a boolean in MCP).

### Approval summaries

An approval can include `prompt.summary` alongside `tool`, `args` and `message`. Read it on
`runs[].inputs[]` from `GET /v3/sessions/{session}/inputs`, MCP `list_inputs` or
`camelrun v3 sessions inputs SESSION --json`. The same prompt appears on the run,
on `input_required` events and in webhooks that include the prompt. Check the actual
arguments before approving. The summary can come from the model.

The optional `prompt.person` identifies who requested the run or workflow.
Check the tool arguments for the actual recipient. The console and CLI show
“Requested by” with the actor ID alongside any distinct name. For example,
a Telegram approval might include

```json
{"tool":"refund","summary":"Refund $240","person":{"id":"channel:telegram:3131","name":"Clara Moss"}}
```

`id` is the exact actor on the run or workflow. Anonymous runs and actors with
unsafe control characters omit `person`. API actors and HTTP web chat end users
have an ID only. Telegram, Slack and verified email can supply a display name.
Names follow the summary text rules below and can be chosen by the sender.
Unverified email omits the From name.

Read the prompt on `lastRun.inputs[]` when the session's latest run is the
one you want. For all pending requests use `GET /v3/sessions/{session}/inputs`,
MCP `list_inputs` or `camelrun v3 sessions inputs SESSION --json`.
Match `runs[].id` to the run ID and read `inputs[].prompt`. Workflow approvals
appear in `workflowWaits[].prompt`.

Account `run.input_required` webhooks for runs with an actor contain metadata
only. Use the session and run IDs to fetch the prompt as above. This keeps
tool arguments and display text out of those deliveries. Per-task
`task.input_required` webhooks include the prompt when it fits in 4,000 JSON
characters. The webhook drops `person` first if needed, then marks
`promptTruncated` if the original prompt still exceeds the limit.

Set `tools[].approvalSummary` on an agent or session through REST, MCP or the CLI.
For example, pass this tool in the `--tools` JSON array.

```json
{
  "name": "refund",
  "requiresApproval": true,
  "approvalSummary": "${{amount}} refund on order #{{order}}",
  "parameters": {
    "type": "object",
    "properties": { "amount": { "type": "string" }, "order": { "type": "string" } },
    "required": ["amount", "order"]
  }
}
```

With `amount` set to `"240.00"` and `order` set to `"51302"`, this displays
`$240.00 refund on order #51302`. For model-written text, declare a string parameter
named `summary` with a description explaining what to include, and set
`approvalSummary` to `"{{summary}}"`. It remains a normal argument passed to the
tool. No argument is added automatically. The template alone never requires approval.

Templates accept literal text and top-level `{{name}}` substitutions (letters,
digits, underscores and hyphens). Use only non-sensitive fields. Values must be
nonblank strings, numbers or booleans. Missing or invalid values omit the whole
summary. A signed MCP server can supply literal text in an input request with
`{"method":"agent-runtime/approval","summary":"Refund $240"}`, including for a task.
Templates must fit on one line. Whitespace in summaries collapses to single spaces.
Empty summaries are omitted. Control characters other than tabs and line breaks,
and bidirectional formatting controls, invalidate templates and signed MCP summaries.
Unsafe substitutions omit the summary. Templates and MCP summaries over 500 UTF-16
code units are rejected. An expansion over that limit is omitted in full.

## Replays

Read a settled run with `?include=replayPoints`. Choose exactly one `turn` or
`atSeq` from that list. Send it with a positive `budget.maxSpendUsd` to
`POST /v3/sessions/{session}/runs/{runId}/replay` (`replay_run`). Tools use
recorded results. The reply contains the replay `id`.

```sh
camelrun v3 sessions replay ticket-41 run_123 --turn 1 --budget '{"maxSpendUsd":1}'
camelrun v3 replays get evr_123 --results-limit 5 --all --json
camelrun v3 replays cancel evr_123
```

- `GET /v3/replays/{id}` (`get_replay`, tenant scope `agent:read`) returns the
  eval run with `replay.original` and per-trial `results`. Use `results=false`
  for status and summary only. Pass `nextCursor` as `resultsCursor` to continue.
- `POST /v3/replays/{id}/cancel` (`cancel_replay`, tenant scope `agent:run`)
  requests cancellation. If `cancelling` is true, poll until settled.

Replays are eval runs in `@replay`, separate from experiments. Both routes
return 404 for another team's ID or any other eval set. Session tokens cannot
use them. The eval payload keeps v2 field names, including `replay.agentId`
for the source session. TypeScript exposes `replays.start/get/cancel` and
Python exposes `replay_run`, `get_replay` and `cancel_replay`.

## Reading pages

Every successful GET and analytics SQL reply includes three fields alongside
the result. `scope` identifies the selection. `coverage` describes its source
and any truncation. `nextCursor` is a string or explicitly `null` when there
is no continuation. A truncated summary or SQL result can have no cursor.

Pass a list cursor as `cursor` with the same filters. For history use `before`
or `after` in the original direction, for session events use `after`, for run
receipts and calls use `responseOffset`, and for artifacts use `offset`.
The original numeric fields remain available, including `nextAfter` for polling.
The session run window contains open runs and up to 64 settled runs. Its
`cursor` is an event sequence. Page through `/v3/runs` for older indexed runs.

## Team reads

- `/v3/people` returns `people` with an `id`, aliases and activity. Use
  `seen=first` or `seen=last` (default) with `since` and `until`. You can also
  supply `firstSeenSince`, `firstSeenUntil`, `lastSeenSince` and `lastSeenUntil`
  directly. People accept `goal` and `goalHit` filters.
- `/v3/goals` accepts `session` and `enabled`. `/v3/events` lists customer
  events by `name`, `actor`, `personId`, `session` or `runId`. Customer
  properties and matcher values pass through unchanged.
- `/v3/admission-events` accepts `session`, `kind` (comma-separated, including
  `session_busy`), `origin`, `actor` and `errorCode`. Its summary groups by
  `kind`, `session` or `day`. Indexed time filters include the `until`
  millisecond. Scope reports the exclusive end of the interval.
- `/v3/me` reports `busySessions.active`, `limit` and `queued`. `/v3/limits`
  returns `tier`, `rateLimitRpm` and `concurrentSessions` with `busy`, `queued`
  and a nullable `limit`. Use `/v3/billing?detail=false` for a compact balance
  or `/v3/usage?by=session` for the usage breakdown. A single-session usage
  query takes a session ID in `session`.
- `/v3/experiments` lists experiments with `sessionId` and `sessionKey`. Append
  the experiment ID for detail and `/results` to compare both arms.

### Slot history

Use `GET /v3/slots/history` or the hosted MCP tool `get_slot_history` to chart
busy slots and the runs waiting for admission. The CLI prints a table in a terminal.
Add `--json` or pipe the output for the full response.

```sh
camelrun v3 slots history --since 2026-12-17T12:00:00Z --until 2026-12-17T12:59:59.999Z \
  --bucket-ms 60000 --group-by agent
```

The default range covers the last 24 hours in hourly buckets. Absolute `since`
and `until` bounds are inclusive. Pass epoch milliseconds or ISO 8601 dates or
timestamps. Relative bounds such as `30m`, `6h` and `7d` count back from the
end of the current millisecond. For example, `since=6h&until=1h` covers exactly
five hours. Buckets start at `since`. Set `bucketMs` to a positive integer
large enough to cover the range in at most 288 buckets. For a full day in
288 five-minute buckets, use `since=24h&bucketMs=300000`.

Use `groupBy=tenant` (default) for the team total or `groupBy=agent` for one
series per agent with activity in the range. Filter with `agent` (ID, current
slug or `unassigned`) to select one series, including its idle buckets. The
`agent` filter implies `groupBy=agent`. Combining it with `groupBy=tenant`
returns `400 invalid_request`. An unknown slug returns `404 agent_not_found`.
Use the ID to select a deleted agent.

Each page holds up to 288 rows and keeps each agent's buckets together. If
`nextCursor` is present, pass it as `cursor` with the same filters and fixed
timestamps to read the next page of agents.

Each item in `buckets` describes one interval. Here the busiest moment had
four slots in use and three runs waiting.

```json
{
  "start": 1797508800000, "end": 1797508860000, "agentId": null,
  "peakAt": 1797508810000, "running": 4, "queued": 3,
  "queuedByCause": { "concurrency": 2, "rate_limit": 1 },
  "limit": 4, "limitScope": "tenant", "atLimitMs": 20000, "transitions": 5
}
```

Stack `running` and `queued` from the same row. They come from the first instant
when their sum peaked. `queuedByCause` splits the waiting runs by their original
admission reason. A session holding multiple leases counts once. Paused runs
that release their slots count again when they reacquire them. A run waiting
for admission counts only toward `queued` and leaves the queue on cancellation.
Slot holders count even without indexed run rows. A null `agentId` marks the
team total or, when grouping by agent, unassigned work including stateless runs.

`limit` is the concurrency limit at `peakAt`. `atLimitMs` counts all milliseconds
when the series had at least as many busy slots as the limit in effect then.
An unlimited interval (`limit: null`) contributes zero. Agents share the tenant
limit. For example, if two agents each hold two of four slots, the tenant is
at its limit and neither agent is individually using all four.

Each bucket carries in the previous state, so even one with zero `transitions`
can show time at the limit. Changes in the same millisecond count together.
The response uses epoch milliseconds throughout.
`scope.timeRange` gives the requested `since` and `untilExclusive`. A bucket
includes `start` and excludes `end`.

History covers up to 30 days. Busy teams may see a shorter window as the
ledger trims older records in batches after 50,000 closed intervals and
limit changes. Check `coverage.availableSince` and `coverage.untilExclusive`
for the recorded window. Buckets cover only the overlap. A wholly unrecorded
range returns an empty `buckets` array. `coverage.truncated` is true when
part of the range falls outside the window or more agents remain to page.

### Analytics and webhooks

`POST /v3/analytics/sql` and `query_sql` default to the [v3 SQL schema](../../v2/docs/ANALYTICS_SQL.md).
For example, send `{"sql":"SELECT session_id, run_id, title, handoff FROM runs LIMIT 10"}`.
The tables are `runs`, `calls`, `errors`, `admission_events`, `outcomes` and
`events`. SQL column names and values pass through unchanged.

Count handoffs by UTC day across retained terminal runs. The query uses the
terminal event time. The row limit applies to days after grouping.

```sh
camelrun v3 analytics sql "SELECT DATE_TRUNC('day', ts) AS day, COUNT(*) AS handoffs FROM runs WHERE handoff GROUP BY 1 ORDER BY 1"
```

Add `--json` for structured output. `handoff` is the boolean `handedOff` flag
from the first terminal index snapshot. A confirmed handoff counts even when
the underlying terminal event recorded a failure. `title` is the stored run
title after analytics redaction, or NULL when unavailable. Both columns are
NULL for older snapshots and while indexing catches up. There is no backfill.
Use `handoff IS NULL` to measure unknowns separately.

`POST /v3/webhooks` takes `url`, optional `events` and an optional REST-only
`secret`. The default delivery schema is v3. During the sender rollout,
creation can return `503 updating`. Retry after `Retry-After`. Lists report the
actual `schemaVersion` of each subscription, including v2. The schema is immutable.
Both SQL and webhook creation accept an explicit `schemaVersion` of `v2` or `v3`.

For MCP, pass `confirm: true` when creating or deleting a webhook or changing its
destination or event filters. Signing secrets are never accepted or returned
over MCP. Use REST to obtain a generated secret at creation.

## AWS role credentials

`PUT /v3/credentials/{key}` creates an AWS role credential with `awsRoleArn`,
`envName` and exact AWS endpoints in `allowedHosts`. The same key and role ARN
update its settings. Use `If-None-Match: *` for create only. The hosted MCP
tool `put_credential` takes the same fields plus `key` and `confirm: true`.
The reply includes `awsOidc.issuer`, `awsOidc.subject` and `awsOidc.audience`
for your role's trust policy. See [proxied credentials](../guides/proxied-credentials.md).

`GET` and `DELETE` on that path work for any native credential. The corresponding
MCP tools are `get_credential` and `delete_credential`. Deletion requires
`confirm: true` over MCP. For OAuth, reads require `credential:read` or
`credential:write`, and writes require `credential:write`. Only a team key
can change an existing role's allowed hosts.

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

Session tokens cannot query team data or manage webhooks. People, profile,
billing, limits and usage require a team key. For slot history, use a full-access
team key or an OAuth token with the `agents` grant. OAuth SQL uses the same
column restrictions as v2.

HTTP errors have `error.code` and `error.message`. A missing agent returns
`404 agent_not_found`, a missing session `404 session_not_found`.

## Workflows

A [workflow](../guides/workflows.md) runs on one session. Use its key or ID, even
when several sessions share the same agent defaults. For example, start work in
the session above and inspect it with the CLI.

```sh
camelrun v3 workflows start ticket-41 --code 'await wf.sleep(60000); return input' --input '{"ok":true}' --no-wait --budget-usd 1
camelrun v3 workflows list ticket-41 --status parked --limit 10
camelrun v3 workflows get ticket-41 "$workflowId"
camelrun v3 workflows cancel ticket-41 "$workflowId"
```

Use the returned `workflowId` for session operations. A start returns 202 while
running, parked or idle, 422 on failure and 200 otherwise. Pass `idempotencyKey`
to retry a start. An active retry returns the same workflow ID. After completion,
a new ID can reuse finished steps under the same `replayScope`. Reads use
`scope` for selection metadata. Lists return the newest 50 by default, up to 200.
Pass `nextCursor` as `cursor` for older workflows, or use `workflows list --all`.
If a start fails with HTTP 422, both SDKs keep the record on `CamelRunError.workflow`.

Both REST starts reject unknown top-level fields with HTTP 400 before execution.
You can still pass arbitrary JSON inside `input`.
Both start operations accept `requestId` as an alias for `idempotencyKey`. If you
send both, they must match. Set `validateOnly: true` to run the managed validator
without starting work or creating a host. This checks the script and managed
host options, even when supplied to a session start.

For a budget pause (`idle`), use `camelrun v3 workflows resume ticket-41 "$workflowId" --budget-usd 2`.
Omitting the budget keeps it. Only a full-access team key can remove it with
`budgetUsd: null`. Answer a human wait through the session's inputs endpoint.

With a full-access team key, `POST /v3/workflows/validate` checks a script without
running it. `POST /v3/workflows` chooses a managed host. Pass the returned `taskId`
as the handle to `get_workflow_entry` or `cancel_workflow_entry`. Poll from
`cursor=0` for events, then pass the returned `cursor` and optionally
`waitSeconds` (0–45). Use `sessionKey` and `workflowId` to resume on the host.
Managed REST routes require a team API key. Connected apps can use the four
managed tools through hosted MCP with a single-team grant. MCP workflow tools
reject unknown arguments. Starts and validation require a positive `budgetUsd`
of at most $50. MCP resumes can omit the budget or supply a positive amount
up to $50. Use REST with a full-access team key to remove it. Large MCP replies
retain identifiers and cursors. A shortened read sets `coverage.truncated` even
when `nextCursor` is null. Read the record through REST for full output.
Managed MCP starts and polls send progress during long waits when requested.
Disconnecting ends the wait and leaves the workflow running.

## Issues

`GET /v3/issues` groups the last seven days of errors and queue arrivals by key, layer, category and tool.
Each queued admission counts once toward the team's `admission:queued` issue.
Leaving the queue does not change its state.
Filter by `state`, `agent` (recorded slug or exact agent ID), `session` (ID) or `personId`.
A slug includes earlier agents with that slug. Counts and examples reflect the filters.
The issue ID and state belong to the whole tenant group.

`GET /v3/issues/{id}` returns all available occurrences in aggregate and a versioned
`history`. Each transition records `state`, `actor` (account ID, API key ID or `system`)
and `at` (Unix milliseconds). The same fields on the issue describe its latest transition.
Use a team key or OAuth grant with write access to `PATCH /v3/issues/{id}` with
`{"state":"resolved"}`, `ignored` or `open`. Session tokens cannot manage issues.
Reads detect a regression when the group has an error or queue arrival dated strictly after resolution.
Ignored issues stay ignored. Repeating the current state adds no history.

## All operations

Connect an MCP client to `https://run.camelai.com/v3/mcp` for one team.
Supply path parameters and query or JSON fields as top-level tool arguments.
For example, call `send_message` with `{"session":"ticket-41","prompt":"Continue"}`.
For `create_session`, use `idempotencyKey` for the HTTP idempotency header.
MCP omits session tokens. The OpenAPI operation IDs match the tool names.

<!-- v3-docs.ts -->

| HTTP | MCP tool | Action |
| --- | --- | --- |
| `GET /v3/me` | `get_me` | Read the current team and its activity |
| `GET /v3/limits` | `get_limits` | Read current rate and concurrency limits |
| `GET /v3/billing` | `get_billing` | Read billing and ledger activity |
| `GET /v3/usage` | `get_usage` | Read daily usage or group by session |
| `GET /v3/experiments` | `list_experiments` | List experiments |
| `GET /v3/experiments/{id}` | `get_experiment` | Read an experiment |
| `GET /v3/experiments/{id}/results` | `get_experiment_results` | Compare control and candidate results |
| `GET /v3/people` | `list_people` | List people by activity or goal |
| `GET /v3/people/{personId}` | `get_person` | Read a person by ID or alias |
| `GET /v3/goals` | `list_goals` | List goals |
| `GET /v3/goals/{slug}` | `get_goal` | Read a goal and its matcher |
| `GET /v3/events` | `list_customer_events` | List customer events |
| `GET /v3/admission-events` | `list_admission_events` | List admission events |
| `GET /v3/admission-events/summary` | `summarize_admission` | Group admission events |
| `POST /v3/analytics/sql` | `query_sql` | Run a read-only analytics query including runs.title (nullable text) and runs.handoff (nullable boolean) |
| `GET /v3/webhooks` | `list_webhooks` | List webhook subscriptions and delivery health |
| `POST /v3/webhooks` | `create_webhook` | Subscribe a URL to team events |
| `PATCH /v3/webhooks/{id}` | `update_webhook` | Change or pause a subscription |
| `POST /v3/webhooks/{id}/test` | `test_webhook` | Send a webhook test |
| `DELETE /v3/webhooks/{id}` | `delete_webhook` | Delete a subscription |
| `GET /v3/credentials/{key}` | `get_credential` | Read native credential metadata |
| `PUT /v3/credentials/{key}` | `put_credential` | Create or update an AWS role credential |
| `DELETE /v3/credentials/{key}` | `delete_credential` | Delete a native credential |
| `GET /v3/slots/history` | `get_slot_history` | Read slot and queue counts at peak demand and time at the limit |
| `GET /v3/models` | `list_models` | List usable models or include unavailable models |
| `GET /v3/models/{id}` | `get_model` | Read a model by URL-encoded catalog ID |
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
| `POST /v3/sessions/reset-models` | `reset_session_models` | Switch idle sessions to their current agent models |
| `PATCH /v3/sessions/{session}/config` | `update_session_config` | Replace selected settings on an existing session |
| `PATCH /v3/sessions/{session}/model` | `update_session_model` | Change the model while idle |
| `PATCH /v3/sessions/{session}/spend-limit` | `update_session_spend_limit` | Change the spend limit while idle |
| `PUT /v3/sessions/{session}/repo` | `ensure_session_repo` | Ensure a repository exists |
| `POST /v3/sessions/{session}/files` | `upload_files` | Upload session files for a message or run |
| `POST /v3/sessions/{session}/messages` | `send_message` | Start a run in this session |
| `POST /v3/sessions/{session}/runs` | `start_run` | Start a run in this session |
| `GET /v3/sessions/{session}/runs` | `list_session_runs` | Read recent session runs |
| `GET /v3/sessions/{session}/runs/{runId}` | `get_session_run` | Get one run |
| `GET /v3/sessions/{session}/runs/{runId}/calls` | `list_session_calls` | List model and tool calls |
| `GET /v3/sessions/{session}/runs/{runId}/artifacts` | `get_session_run_artifacts` | Read a diff or patch |
| `POST /v3/sessions/{session}/runs/{runId}/cancel` | `cancel_session_run` | Cancel an open run |
| `GET /v3/replays/{id}` | `get_replay` | Read a replay and its trial results |
| `POST /v3/replays/{id}/cancel` | `cancel_replay` | Cancel a replay |
| `POST /v3/sessions/{session}/runs/{runId}/replay` | `replay_run` | Replay a recorded run |
| `POST /v3/sessions/{session}/abort` | `abort_session` | Stop work in this session |
| `GET /v3/sessions/{session}/events` | `list_events` | Read a JSON event page or stream SSE over HTTP |
| `GET /v3/sessions/{session}/history` | `get_history` | Read messages |
| `POST /v3/sessions/{session}/import-history` | `import_history` | Import messages |
| `POST /v3/sessions/{session}/compact` | `compact_session` | Summarize earlier messages |
| `POST /v3/sessions/{session}/reset-context` | `reset_context` | Reset the model context |
| `POST /v3/sessions/{session}/fork` | `fork_session` | Fork session history |
| `GET /v3/sessions/{session}/inputs` | `list_inputs` | List pending inputs |
| `POST /v3/sessions/{session}/inputs/{inputId}` | `answer_input` | Respond to an input |
| `POST /v3/sessions/{session}/workflows` | `start_workflow` | Start a workflow on this session |
| `GET /v3/sessions/{session}/workflows` | `list_workflows` | List workflows newest first |
| `GET /v3/sessions/{session}/workflows/{workflowId}` | `get_workflow` | Read a workflow record |
| `POST /v3/sessions/{session}/workflows/{workflowId}/resume` | `resume_workflow` | Resume with an optional new budget |
| `POST /v3/sessions/{session}/workflows/{workflowId}/cancel` | `cancel_workflow` | Stop a workflow |
| `POST /v3/workflows` | `start_workflow_entry` | Start on a managed host |
| `GET /v3/workflows/{handle}` | `get_workflow_entry` | Poll by task handle and page events |
| `POST /v3/workflows/{handle}/cancel` | `cancel_workflow_entry` | Stop by task handle |
| `POST /v3/workflows/validate` | `validate_workflow` | Check a managed workflow without starting it |
| `POST /v3/sessions/{session}/schedules` | `create_schedule` | Schedule work |
| `GET /v3/sessions/{session}/schedules` | `list_schedules` | List schedules |
| `DELETE /v3/sessions/{session}/schedules/{scheduleId}` | `delete_schedule` | Remove a schedule |
| `POST /v3/sessions/{session}/dream` | `dream` | Consolidate memory |
| `POST /v3/runs` | `run_stateless` | Run once without a session |
| `GET /v3/issues` | `list_issues` | List issues by state and agent |
| `GET /v3/issues/{id}` | `get_issue` | Read an issue and its state history |
| `PATCH /v3/issues/{id}` | `update_issue` | Resolve, ignore or reopen an issue |
| `GET /v3/runs` | `list_runs` | List indexed runs |
| `GET /v3/runs/summary` | `summarize_runs` | Group indexed runs |
| `GET /v3/runs/{runId}` | `get_run` | Open a run by ID with responses or its indexed summary |
| `GET /v3/runs/{runId}/calls` | `list_calls` | List calls by run ID or return the indexed summary |
| `GET /v3/runs/{runId}/artifacts` | `get_run_artifacts` | Read a diff or patch |
| `POST /v3/runs/{runId}/cancel` | `cancel_run` | Cancel an open run |
