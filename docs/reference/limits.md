# Limits

> **Retired v1 API.** This page documents the v1 API (`/v1`) and v1 SDKs, retired on 2026-11-21; production answers `410 V1_OPERATION_RETIRED`. For v2 see the [quickstart](../quickstart.md), [concepts](../concepts.md) and the [v2 API reference](../../v2/docs/API_V2.md).

Every limit a developer can hit, from the runtime's code. Sizes: KiB = 1024
bytes, MiB = 1024 KiB. Past a size limit the request is refused (400 or 413);
past a count or rate limit, 409 or 429 (with `Retry-After`). See
[Errors](errors.md) for what to do about each.

## Rate limits

Past one, the API answers 429 with `code: "RATE_LIMITED"`, `Retry-After` (in
seconds), and the limit it hit in `limit`:
`{"name": "runs", "scope": "tenant", "max": 600, "windowSeconds": 60}`. The SDKs
wait out `Retry-After` and retry. `GET /v1/billing` has the account's run limit
(`runsPerMinute: {limit, afterPurchase?}`), and the console's Billing page shows it.

| Limit (`limit.name`) | Scope | Value |
| --- | --- | --- |
| `api_requests`: requests to `/v1/*` | client address | 600 a minute |
| `auth_requests`: requests to `/console/auth/*` and `/oauth/*` (sign-in, sign-up callbacks, OAuth) | client address | 20 a minute |
| `signups`: new accounts | client address | 5 a UTC day; past it, sign-in says so instead of making the account |
| `password_failures`: failed email and password sign-ins (an unknown address counts as a wrong password) | email address, and client address | 10 per 15 minutes per address; 20 per 15 minutes per client address. Past either, sign-in answers 429, even with the right password, until the window turns over |
| `email_requests`: requests that mail a link (email sign-up, password reset, adding a password), where the runtime has account mail | client address | 10 an hour |
| `emails`: those mails to one address, whether or not it has an account | email address | 5 a UTC day |
| `agent_creates`: `POST /v1/agents` (an upsert that changes its agent too) and forks (`POST /v1/agents/:id/fork`) | account | by [usage tier](#usage-tiers): 600 a minute on Free, up to 12,000; against abuse only: making agents costs almost nothing. Design around [busy agents](#usage-tiers) instead |
| `runs`: runs started (prompt, continue, execute), however sent: REST, SDKs, MCP, schedules, channels | account | by [usage tier](#usage-tiers): 300 a minute on Free, up to 60,000 (the 429 says what the next tier raises it to) |

- A client address is the caller's IP address; an IPv6 address counts with the
  rest of its `/64`. The runtime's own calls (hosted MCP tools calling the API)
  are not counted.
- `api_requests` refills continuously (a request comes back every tenth of a
  second at 600 a minute); the others count in fixed windows (the minute, 15
  minutes, the hour, or the UTC day), so `Retry-After` is the time to the next window.
- A retried request (the same request id or `Idempotency-Key`) that the runtime
  answers from its record is not a new run.
- An upsert whose configuration equals the agent's (the same `configHash`) is
  not an agent create: deploying 50 unchanged agents counts nothing. A fork
  counts, `atMessage: 0` included: it makes an agent (and a copy of its
  workspace). For a run without the history, use a [stateless run](../guides/stateless-runs.md) (`POST /v1/runs`) instead.
- **Headers.** Answers that count against `agent_creates` (creates, upserts,
  forks) or `runs` (`POST /v1/agents/{id}/prompt`, and the SDKs' requests)
  carry `X-RateLimit-Limit` (the account's limit a minute),
  `X-RateLimit-Remaining` (what is left of it this minute) and
  `X-RateLimit-Reset` (seconds until the window resets), and so do their 429s,
  with `Retry-After` equal to `X-RateLimit-Reset`. Windows are fixed and align
  to the clock minute (UTC), not to your first request: 60 runs at 12:00:59
  and 60 more at 12:01:00 are both allowed. The headers say only the calling
  account's own counts. An account with no limit (an admin tenant) gets none,
  and neither does a retried request. A create with a first `prompt` carries
  the create's.
- Admin tenants (the operator's own, from its tenants file) are not rate
  limited unless prepaid (then by their tier): neither their account limits,
  nor `api_requests` for requests made with their tokens, browser tokens or
  console sessions. An admin tenant's `maxAgentCreatesPerMinute` and
  `maxRunsPerMinute` set limits for it anyway.
- Operators set every value (see [Configuration](../operations/configuration.md)),
  and a self-serve account's own with `PUT /v1/tenants/{id}/limits`
  `{agentCreatesPerMinute, runsPerMinute}` (see [Billing](../operations/billing.md)). A self-hosted runtime has no per-address limits unless it
  sets them, or trusts Cloudflare's `CF-Connecting-IP`.
- Channel senders and Get Help have limits of their own (below, and in
  [Errors](errors.md)).

## Agents

| Limit | Value |
| --- | --- |
| An agent's key (`Idempotency-Key` on `POST /v1/agents`, the SDKs' `upsert(key)`) | 1–80 characters of `A-Z a-z 0-9 _ -` |
| Lifetime (`ttlSeconds`) | 60 s to 31,622,400 s (366 days), or `null`: until deleted. Default: until deleted for an agent made with a key; 1 day for one made without |
| Create body (`POST /v1/agents`, with `initialMessages`) | 18 MiB |
| Application `metadata` | JSON object, at most 16,384 UTF-8 bytes; top-level string fields can be filtered in the agent list |
| Imported history (`initialMessages`) | 16 MB of JSON (`HISTORY_TOO_LARGE`, 413) |
| `systemPrompt`, `systemPromptAppend` | 32,000 characters each |
| `modelHeaders` | at most 20 headers, 8 KB in all; never auth headers |
| `spendLimit.usd` | 0 to 1,000,000 |
| `subject` | a string; `context`: at most 4 KB |
| Mounts | at most 16 per agent |
| Agents busy at once per account | By [usage tier](#usage-tiers), across the whole runtime. [v2 queues by default](#admission-queue-v2). The retired v1 API returned `429 BUSY_AGENT_LIMIT` when another agent needed a slot. |
| Tools in an agent's catalog | 4,096 tools, 16 MiB of schemas; at most 64 declared directly to the model (the rest are reached from codemode) |

### Usage tiers

An account's tier sets its per-account limits. The tier comes from what it has paid for credit in
total, net of refunds. Starting credit and other grants do not count. A payment moves the account up
as soon as it lands: the next run, create, script or decision has the new limits.

| Tier | Paid in total | Agents busy at once | Runs a minute | Agent creates a minute | codemode at once, per node | Decision calls at once, per node |
| --- | --- | --- | --- | --- | --- | --- |
| Free | nothing yet | 50 | 300 | 600 | 4 | 16 |
| Tier 1 | $5 | 250 | 1,500 | 1,200 | 8 | 32 |
| Tier 2 | $50 | 1,000 | 6,000 | 3,000 | 16 | 48 |
| Tier 3 | $250 | 4,000 | 20,000 | 6,000 | 16 | 64 |
| Tier 4 | $1,000 | 10,000 | 60,000 | 12,000 | 16 | 64 |

- Busy agents, runs and creates count across the whole runtime. Scripts and decision calls
  count on each runtime node, which has caps of its own for everyone together (16 scripts and
  64 decision calls by default): above them a higher limit adds nothing on one node, only across nodes.
- Your spend limits, and free credit's hourly spending limit, are separate from the tiers.
- **What you have now:** `GET /v1/limits` has your tier and the next one (`tier: {name, paid, next}`),
  each limit with where it comes from (`source`: `tier`, `tenant` when the operator set it for your
  account, `default`) and what the next tier raises it to (`next: {tier, paid, limit}`), and the whole
  table (`tiers`). `GET /v1/billing` has `busyAgents` and `runsPerMinute` too; the console's Billing
  page shows them.
- **Higher limits** than your tier's: ask the operator, who sets them for your account
  (`PUT /v1/tenants/{id}/limits`, below), or buy credit up to the next tier.
- The operator's own applications run on the `internal` tier, with no per-account limit (`limit: null`).
  The nodes' caps still apply to them.

An account whose limit the operator set (the tenants file's `maxAgents`, or `maxBusyAgents` with
`PUT /v1/tenants/{id}/limits`) has `source: "tenant"` and no tier for that limit. An account not
billed by the runtime has the deployment's defaults. Self-hosted runtimes set the tiers with
`AGENT_USAGE_TIERS` ([configuration](../operations/configuration.md)).

[v2 queues runs by default](#admission-queue-v2) at the limit. The example below shows the retired v1
response to a prompt, `continue` or `execute` at the limit (HTTP 429 with `Retry-After`).

```json
{
  "error": "This account has 50 agents busy, the most its usage tier (Free) allows; retry when one finishes. $5 more of credit unlocks Tier 1: 250 busy agents (it applies once the account has paid $5 in total).",
  "code": "BUSY_AGENT_LIMIT",
  "busyAgents": { "busy": 50, "limit": 50, "source": "tier", "tier": "Free", "paid": 0, "next": { "tier": "Tier 1", "paid": 5000000, "limit": 250 } }
}
```

Amounts are micro-USD. The SDKs retry it after `Retry-After`, like any 429. Creating agents,
reading them and sending them input do not count; only runs do.

### Admission queue (v2)

Agent runs, stateless runs (`POST /v2/runs`) and Builder text runs (`POST /v2/runs/text`) queue by default
(`"admission": "queue"`) when the account hits either limit. An empty runs-per-minute token bucket
(`rateLimitRpm`) gives `reason: "rate_limit"`. No free busy-agent slot (`concurrencyLimit`) gives
`reason: "concurrency"`. Delegated children, workflows and swarms share the same FIFO queue.

`TenantDO` stores the queue in SQLite. Releasing a busy slot lets the next run start if a token is available.
When only a token is missing, an alarm wakes the queue at the next refill because no running agent may be
left to release a slot. A 30-second alarm also checks for missed wakeups.

- With `wait: false`, an agent run waiting for admission returns `202` with `status: "queued"`, `queuedAt`
  (epoch ms) and `queuePosition` (1-based). `GET /v2/me` and `GET /v2/billing` report `busyAgents.queued`.
- With `wait: true`, the request waits for admission and settlement. Stateless and Builder text runs also
  wait inline. Builder counts the wait against `timeoutMs` and returns `408 deadline_exceeded` on expiry.
- To opt out, pass `"admission": "reject"` on `POST /v2/agents/:idOrKey/runs`, `PUT /v2/agents/:key` with
  a `prompt`, or `POST /v2/runs`. The response is an immediate `429 rate_limited` or `429 concurrency_limit_exceeded`.

| Limit | Value | What happens at the limit |
| --- | --- | --- |
| Queued runs per account | **2,000** | New runs that need to queue get `429 admission_queue_full`. |
| Maximum queued age | **1 hour** | Agent runs become `failed` with `error.code: "admission_queue_timeout"`. `POST /v2/runs` returns `408 admission_queue_timeout`. |

Live SSE reports `reason` on `run_queued` and records `queueReason` and `queueWaitMs` on `run_started` for
queued runs. `TenantDO` logs `admission_queue_enqueued`, `admission_queue_dequeued` and `admission_queue_expired`
with `reason`. Dequeue and expiry also include `waitMs`.

Funding is checked at enqueue (`402` if refused) and again before starting. A queued run can fail with
`insufficient_credits` or `monthly_cap_exceeded` if funding changes. The run keeps its `spendLimitUsd`.
Cancel queued agent runs with `POST /v2/agents/:idOrKey/runs/:runId/cancel` or `POST /v2/agents/:idOrKey/abort`.

## Runs and requests

| Limit | Value |
| --- | --- |
| Request id (a prompt's `requestId`, the SDKs' `idempotencyKey`) | 1–80 characters of `A-Z a-z 0-9 _ -` |
| Settled requests kept per agent for idempotent retries | the most recent 256 |
| Open requests per agent (running and queued) | 32; more is 429 `Too many requests queued for this agent` |
| Prompt body (`POST /v1/agents/:id/prompt`) | 6 MiB, with inline files |
| Request body over an agent's own token (`/clients/:id/requests`, `/mcp`) | 1.1 MB (1,100,000 bytes) |
| `text` | must not be blank, unless the message attaches audio ([Voice and audio](../guides/voice.md)) |
| `from` | `id` 1–200 characters; `name`, `username` at most 200 each |
| `metadata` | at most 16 keys of 1–64 characters, string values of at most 512 characters |
| `configure` body | 1 MiB |
| Provider retries within a turn | 3 attempts, backing off from 2 s (overload, rate limits, 5xx, dropped streams); context overflow is not retried |
| Model responses in one run | 1,000, compaction summaries included; `runLimits.maxResponses` lowers it for an agent or a definition, and the operator sets the maximum (`AGENT_MAX_RUN_RESPONSES`, or per tenant `maxRunResponses`; admin tenants 1,000 (`AGENT_ADMIN_MAX_RUN_RESPONSES`) unless their entry sets one). At it, the turn stops before its next model request: `stopped: "turn_limit"` |
| A run's time | 2 hours from when it began, checked before each model request; `runLimits.maxSeconds` lowers it, the operator sets the maximum (`AGENT_MAX_RUN_SECONDS`, or per tenant `maxRunSeconds`; admin tenants 4 hours (`AGENT_ADMIN_MAX_RUN_SECONDS`) unless set). `stopped: "turn_limit"` too; send another message to continue. A turn still inside one model request or tool call 60 s past its limit is aborted there, and its agent stopped at 120 s |
| Pi context range | 128 MiB of stored journal entries from the latest compaction head to the tail, including entries hidden from model messages. The operator sets `AGENT_CONTEXT_RANGE_MAX_BYTES`. An oversized range fails host startup with `context_too_large`, without loading it or retrying a node-loss resume. A live run checks before each model request, then stops with `stopped: "turn_limit"` and code `context_too_large`. History and abort remain available. To run it again, reset its context (`POST /v1/agents/:id/context/reset`, see [Long conversations](../concepts.md#long-conversations)): it keeps its history and files, and starts from a summary; or ask the operator to raise the bound. This is a serialized-byte bound, not a heap-memory limit. |
| A quiet model stream | a model request that sends nothing before its first token (text, thinking or a tool call) for 120 s (300 s for a reasoning model at `thinkingLevel` high and up), or nothing for 45 s once it streams, is ended as stalled and retried like other transient failures; keep-alives do not count. `runLimits.firstTokenSeconds` and `runLimits.idleSeconds` set an agent's or definition's own (1 to 3,600); the operator sets the runtime's (`AGENT_MODEL_FIRST_TOKEN_SECONDS`, `AGENT_MODEL_IDLE_SECONDS`). Past every retry the run fails with code `model_stream_stalled` |
| Wait | none beyond a run's time limit; a turn waiting on people (`input_required`) is not running, and may wait for days. The SDKs have no default timeout |
| `Idempotency-Key` header (any other POST) | 1–255 characters; its answer is kept for 24 hours |
| Stateless run (`POST /v1/runs`) body | 7 MiB, with inline files (4 MiB of files in all) |
| A stateless run's `wait` | at most 60 seconds on create, 25 on `GET /v1/runs/{id}`; it then answers with the run still running |
| A Hosted MCP wait (`send_message`, `start_agent`, `answer_input`, `get_run`, `task_status`) | at most 45 seconds (`waitSeconds` 0 to 45; 45 when `wait` is true, 20 for `task_status`), plus at most 2 s each for the last run read and event read; it then answers `status: "running"` with a `taskId`, an event `cursor` and `nextPollSeconds`, not an error. 45 s stays under Codex's default 60 s MCP tool timeout. The per-agent MCP `message` tool is not capped: it answers with the reply |
| Hosted MCP `newEvents` per poll | 50 events or 20 KB (UTF-8), whichever comes first (`moreEvents: true` when more remain; poll again with the returned `cursor`) |
| A run's diff or patch page (`task_artifacts`, `GET /v2/agents/:key/runs/:runId/artifacts`) | 48,000 bytes (UTF-8) by default, 4 (one UTF-8 character) to 200,000; more with `offset: nextOffset`. 48 KB stays under the MCP tool-output limits seen in our dogfood trial (Claude Code cut replies at about 88 KB) once the diff is JSON-escaped and the file list added. The file list: at most 200 entries, `filesCount` gives the total |
| A Hosted MCP run or item reply (`get_run`, `task_status`, `send_message`, `start_agent`, `answer_input`, `delegate_task`, `task_item`) | 40 KB of pretty-printed JSON. `taskId`, `index`, `status`, `cursor`, `usage` and the counts come first and are never cut; past 40 KB the largest of the reply text, structured output, tool calls, file list and pending inputs is halved (or left out) until it fits, and the events only after those, each with a line in `truncated` saying what was kept and where to read the rest (a shortened event list moves `cursor` back to the last event kept). Clients cut longer replies (Claude Code at about 88 to 100 KB) and lost the cursor at the end |
| `filesChanged` on a run or swarm item (REST and Hosted MCP) | 50 paths, package-manager and tool caches (`node_modules`, `.git`, the pnpm/yarn/bun/uv/cargo stores, ...) left out; `filesChangedCount`, `filesChangedHidden` and `filesChangedTruncated` say how many there were |
| A stateless run's retention | its result, events and messages are kept for a day after it ends (`retentionSeconds`: 60 to 604800; the operator's default is `AGENT_RUN_RETENTION_SECONDS`), then deleted. Its `Idempotency-Key` names it for as long. A run whose end was never recorded (its node died at that moment) is deleted 7 days after its retention would have begun |
| Stateless runs and limits | each counts against runs per minute and busy agents, as an agent's run does; not against agent creates or the agents a tenant has |

## Files

| Limit | Value |
| --- | --- |
| Files attached to one message | 20 |
| Inline (base64) file bytes in one message | 4 MiB in all, decoded; upload larger ones first (`PUT …/uploads/:requestId/:name`) and attach them by path |
| A file attached by URL (`{url}`) | 64 MiB, fetched within 60 s, at most 3 redirects, public addresses only |
| One file (upload, volume write) | 256 MiB |
| A repo write (`POST /v2/repos/:id/write`) | 32 MiB of JSON (one Durable Object RPC, which Workers caps at 32 MiB); larger files are uploaded first (`PUT /v2/repos/:id/blobs/:hash`) and named by hash |
| One repo file uploaded (`PUT /v2/repos/:id/blobs/:hash`) | 500 MiB: the request body the platform's edge accepts, under the 512 MiB a sandbox holds and checkpoints for one file |
| Reading a repo file over 32 MiB (`GET /v2/repos/:id/files`) | in ranges (`offset`, `limit`) of at most 8 MiB, as base64 |
| Cloudflare workspace VM | [Custom sizes](../operations/sandbox.md#workspace-size) up to 8 vCPU, 24 GiB memory, 40 GB disk. The image must fit on the chosen disk. Hosted default `standard-2` (1 vCPU, 6 GiB, 12 GB) |
| A running sandbox's writable layer | Free space on the instance disk after the image, environment, caches and checkpoint reserve. A 512 MiB tmpfs is the fallback. |
| An upload's whole request | 15 minutes (other requests: 30 s without progress in the SDKs) |
| Image the model sees natively | 5 MiB and 8,000 pixels a side (larger ones are described in text); sent at most 1,568 pixels a side, scaled down in the request |
| PDF the model sees natively | 16 MiB and 100 pages |
| Files in one model request | Images, inline or from files: the newest 100, up to 20 MiB as sent (base64, after scaling down); PDFs: 24 MiB. Older ones past that are described in text |
| Parsing an untrusted file for its text | 32 MiB in, 10 s, 1,000,000 characters out |
| Files a run lists in its outcome | 100 written (`files`), 20 presented (`presented`) |
| Signed links (`POST …/links`) | `expiresIn` 1 to 86,400 s, default 900 |
| A volume | 100,000 files, 100 snapshots and 10,000 pinned ones; the change feed keeps the last 1,000 changes; a listing page is at most 1,000 files |
| Channel attachments | 10 files a message, 25 MiB each, 100 MiB in all |
| Storage per tenant | Hosted v2 storage is currently unmetered. The optional new-account R2 quota defaults to 1 GiB and is disabled in production. |
| Storing on spent credit | a prepaid tenant at a zero balance cannot store more: uploads, file writes and tool outputs get 402 `INSUFFICIENT_CREDIT`. Reading and deleting still work |


## Audio

See [Voice and audio](../guides/voice.md).

| Limit | Value |
| --- | --- |
| One audio file transcribed | 25 MB and 30 minutes, its length read from its container before it is sent (413 `AUDIO_TOO_LARGE`, `AUDIO_TOO_LONG`) |
| Audio transcribed for one message | 5 files, 30 minutes in all |
| Formats | Ogg (Opus, Vorbis), WebM, MP3, M4A/MP4, WAV, FLAC; others, and audio whose container gives no length, are 415 `UNSUPPORTED_AUDIO` |
| `POST /v1/transcriptions` body | 25 MB of audio (multipart), or its base64 in JSON; each counts as a run against runs per minute |
| A provider's answer | 5 minutes |

## Images

See [Images](../guides/images.md).

| Limit | Value |
| --- | --- |
| Prompt | 32,000 characters |
| Images to edit | 4 per request, PNG, JPEG or WebP, 25 MB each and 50 MB in all, at most 8,000 pixels a side (413 `IMAGE_TOO_LARGE`; other types 415 `UNSUPPORTED_IMAGE`) |
| Images made | 4 per request (`n`) |
| Sizes and qualities | `1024x1024`, `1536x1024`, `1024x1536`; `low`, `medium`, `high` |
| `POST /v1/images` | each request counts as a run against runs per minute |
| A provider's answer | 3 minutes |

## Tools

| Limit | Value |
| --- | --- |
| A tool result the model reads | 32,000 characters; a longer one is saved whole (up to 700 KB) to `/workspace/tool-results/<toolCallId>.txt` (with `fileTools: false`, read from code) |
| Attached tool call deadline (tools in your process) | 15 s without an answer by default; a tool's own `timeoutMs` from 1 s to 20 minutes |
| Remote MCP server call deadline | 300 s by default. For a finite numeric `timeoutMs` tool argument above 300,000 ms, camelRun adds 12 minutes to the requested duration for I/O and delivery. A server with `auth.type = "runtime"` can declare a total deadline with `_meta["agent-runtime/timeoutMs"]` on the tool in `tools/list`. The longest budget wins. camelRun caps the transport deadline at 1,680,000 ms and passes the original arguments to the tool. |
| OpenAPI operation deadline | the source's `timeoutMs` (1 s to 20 minutes), default 30 s |
| Progress | each progress notification restarts a call's deadline, up to 20 minutes in all. Progress events are published at most every 250 ms per call |
| One MCP result from the SDKs (a tool's return value) | 1 MiB of JSON |
| A remote MCP server's response | 4 MiB |
| An OpenAPI spec | 8 MiB; at most 1,024 operations allowed (`allowTools`) |
| Tool sources per definition | 64 MCP servers, 64 OpenAPI specs; `allowTools`/`denyTools` at most 512 names (MCP) |
| A file in a tool's arguments (base64, or inline as `data:`) | 4 MiB |
| A file's URL in a tool's arguments | 5 minutes, bound to the call and the file's version |
| A directory in a tool's arguments | 1,000 files, 256 MiB |
| A binary tool response saved to the workspace | 64 MiB; 64 MiB per call and 256 MiB per run saved in all |
| An MCP text resource shown inline | 64 KiB (longer ones are saved as files) |

### codemode (code the model writes) and `execute`

| Limit | Value |
| --- | --- |
| Agent codemode active time | 15 minutes. A script's first-line `timeout_ms` can shorten it. Parked waits are excluded. An idle script can park after 15 s waiting on a long MCP call. The call keeps its own deadline. |
| CPU time | 2 s by default (`codeCpuMs`), at most 30 s per tenant. Waiting on tools does not count; the limit is enforced outside the guest |
| Executions at once | by [usage tier](#usage-tiers) per account on each node (4 on Free, 8 on Tier 1, 16 from Tier 2; `codeConcurrency`), within the node's capacity. Excess executions wait their turn within their deadline. Admin tenants are not limited unless their entry sets it or they are prepaid |
| Memory | a 128 MiB V8 heap (reaching it ends the execution) and 128 MiB of ArrayBuffers (past it, a `RangeError`) |
| Output | text: 128,000 bytes and 1,024 prints; images: 16, 8 MiB in all. Past them output is left out with a note, and the script still completes. The model's formatted result is cut to `max_output_tokens` (10,000 tokens by default), its whole output saved in the workspace (`tool-results/`), and its text is never more than 128,000 characters |
| Tool calls | 256 per script, at most 32 in flight |
| Tool traffic | arguments at most 128 KiB of JSON per call, results at most 1 MiB per call and 8 MiB per script (past them the call rejects) |

`codemode` takes only `{ code }`. Set Pi's options on the script's first line:
`// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}`.
There is no per-call `timeoutMs` or `maxOutputCharacters` argument. File access
uses the file tools, or `fs` on top of them. An `execute` request still takes
`timeoutMs` and `maxOutputCharacters` (32,000 by
default, at most 128,000).

### Workflows

See [Workflows](../guides/workflows.md).

| Limit | Value |
| --- | --- |
| The script's own time | 120 s per attempt: computing, `wf.sleep` and waiting outside its steps. Time inside `wf.bash`, `wf.agent`, `wf.tool` and `wf.commit` does not count; each step has its own limit |
| One `wf.bash` call | `timeoutSeconds`, 60 s by default, at most 1,170 s, as a `bash` tool call |
| One `wf.sleep` call | 10,000 ms |
| A whole workflow | 6 hours from `startedAt`, steps and automatic resumes included |
| Automatic resumes after agent restarts | 5 per workflow (`WF_MAX_RESUME_ATTEMPTS`); past it, the workflow fails with `workflow_resume_limit`. Five resumes survives multiple deploys or DO migrations across a 6-hour workflow while capping a crash-looping script to at most ~2.5 minutes at the 30 s recovery alarm cadence |
| Recovery alarm cadence | 30 s (`WORKFLOW_ACTIVE_INTERVAL_MS`), aligned with active Pi run recovery (`PI_ACTIVE_INTERVAL_MS`) |
| Script memory | 32 MiB |
| Script body (`code`) | 512 KiB UTF-8 (`413 payload_too_large`); keeps `code` + `record_json` comfortably under the 2 MB DO SQLite row limit |
| Stored workflow record (`workflow_runs.record_json`) | 1,000,000 characters as JSON (`workflow_result_too_large`) |
| An explicit `stepKey` | 1–128 characters of letters, digits, `.`, `_`, `:` and `-`, unique per scope in one run: long enough for an item id or a URL slug, short enough that a nested step key stays small in `step_cache` |
| One wait on `/v2/workflows` (`waitSeconds`) | 45 s, the same as `task_status` and `get_run`: it answers before Codex's 60 s default MCP tool timeout, with room for the round trip; a workflow still running is a normal answer with a cursor |
| Events per `GET /v2/workflows/:handle` page | 50 events or 20 KB of compact JSON, the same as a run poll: one page fits a model's tool result; `moreEvents` says another follows |
| `POST /v2/workflows/validate` compile | 10 s and 16 MiB in the codemode sandbox: compiling never needs more (the script is not run), and a script that tries to run code at its top level stops there |

## People

| Limit | Value |
| --- | --- |
| How long an input waits | 15 minutes by default, then the runtime answers for the person and the turn goes on; a definition's `humanInput.expiresInSeconds` from 60 s to 30 days, never past the agent's expiry |
| Inputs one tool call may ask at once | 8 |
| An input's message, an approval's shown arguments | 4,000 characters |
| Answers in one batch (`POST …/inputs`) | 1–100; one answer's body 256 KiB |
| Approvers (`humanInput.approvers`) | 100 |
| `ask_user` | 1–4 questions, each with 2–4 options (or none: answered in the person's own words) and a header of at most 12 characters (a longer one is clipped; a missing one is the question's first words) |

## Sub-agents

See [Multi-agent](../guides/multi-agent.md).

| Limit | Value |
| --- | --- |
| Delegation depth | One level. Children do not receive the `delegate` builtin. |
| `delegate` calls in flight per parent agent (`delegate.maxParallel`) | 16 by default, 1–100; excess calls queue durably in FIFO order until a running child settles; tenant busy-agent limits still apply. Default 16 fits under Free tier's 50 busy-agent cap (17 slots per parent), stays in the measured flat commit-latency region of a shared `CamelfsLineageDO` (10–25 concurrent writers at ~170–250 ms p50), uses ~130 subrequests per wave (<2% of Cloudflare's 10,000 paid subrequest limit), and bounds parallel spend overshoot before the 2× runaway backstop fires. Max 100 matches our measured 100-worker `TenantDO` fan-out (100/100 in 7.5 s, <10% of the subrequest cap, 40% of Tier 1's 250 busy-agent limit) |
| A sub-agent's spend | what its parent's run and agent spend limits have left when it starts, as its run's spend limit; what it spent counts against both |
| A sub-agent's lifetime | a day (86,400 s), as a scratch agent's; one named by key (`{ agent }`) is yours and keeps its own |
| A `delegate` task | 100,000 characters; inline `instructions` 32,000 |
| Agents in one allowlist (`delegate.agents`) | 32; a name 1–64 letters, digits, `_` and `-`; a description at most 1,000 characters |

Sub-agents are agents: each counts against busy agents, the run rate and your
spend limits like any other.

## Streams and browsers

| Limit | Value |
| --- | --- |
| One SSE frame | 1.1 MB; a larger event is sent as `event_omitted` |
| Events buffered per agent for replay | the last 512, at most 2 MiB; a cursor behind them gets a snapshot (or `REPLAY_GAP`) |
| A snapshot's messages | about 1 MB; more is `truncated: true` (read history) |
| Long poll `wait` | at most 25 s |
| Read-only subscribers (watchers and waiting polls) | 32 per agent, 1,024 per tenant on a node (or the tenant's `maxWatchers`), 4,096 per node; past it, 429 |
| Browser token lifetime | 5 to 3,600 s, default 900; its stream ends when it expires |
| Browser token `events` list | 64 types |
| History page (`?limit=`) | 1 to 500 messages, default 50 |

## Schedules, channels and webhooks

| Limit | Value |
| --- | --- |
| Schedules per agent | 100 |
| Repeating schedules | `everySeconds` at least 60 |
| Schedule delivery retries | 3, after 1, 5 and 15 minutes (none for a 402 or another refusal a retry cannot change, nor past the next occurrence); then that occurrence is skipped and recorded (`failures`, `lastError`) |
| Schedule body | 64 KiB |
| Channel senders | `perSenderPerMinute` 1–600 (default 10), `turnsPerDay` 1–1,000,000 (default 1,000); `allow` at most 1,000 senders |
| Channel filters | what the model sees: 16,000 characters of a message; an answer within 15 s, or the message goes on; a filtered message and its record last 14 days |
| Channel daily turns | count messages and, since they also post, turns started through the API or a schedule; past the limit those do not post |
| Webhook endpoints per tenant | 16 |
| A webhook delivery | 10 s to answer; retried until delivered, for up to 3 days |
| A rotated webhook secret | keeps signing beside the new one for 24 hours |

## Spending

| Limit | Value |
| --- | --- |
| An agent's spend limit | from when it is set: new prompts are refused, and a running turn stops after the response that crossed it (`stopped: "spend_limit"`) |
| Run limits | 1,000 model responses and 2 hours a run (see [Runs and requests](#runs-and-requests)): `stopped: "turn_limit"` |
| A tenant's monthly cap (`maxMonthlyCost`) | 402 for new runs once reached |
| Prepaid credit | 402 at a zero balance, for runs and for storing files; free credit allows $1 of usage per hour (429 past it) |

## Workflows and fan-out (v2)

Every limit is chosen for Cloudflare Workers / Durable Objects memory, SQLite row size, and subrequest budgets (not copied from vendor limits):

| Limit | Value | Rationale (and comparison with Claude Managed Agents) |
| --- | --- | --- |
| Open workflows per agent (`WF_MAX_OPEN_PER_AGENT`) | 16 (running or idle) | Each open workflow pins one `CODEMODE_SANDBOX` RPC and timers in the parent AgentDO's 128 MiB isolate (vs CMA's 10 open runs per session). Past it: `429 workflow_limit_exceeded` + `workflow_error` event. |
| Concurrent `wf.run` children per `wf.map` / `wf.parallel` | Default 25, max 100 | 100 concurrent child waves use ~700–900 DO subrequests (<10% of Cloudflare Workers Paid plan's 10,000 subrequest budget per invocation) and stay well below Tier 1's 250 busy-agent cap while maximizing parallel fan-out (vs CMA's 64 threads per run). |
| Total children started per workflow invocation (`maxChildren`) | Default 1,000, max 1,000 | With per-workflow definition caching and 2-RPC collapsed ephemeral cleanup (`deleteEphemeralNow` + `cleanupEphemeralAgent`), each ephemeral child uses ~7–9 DO subrequests; 1,000 children (~7,000–9,000 subrequests) stays safely inside Cloudflare Workers Paid plan's 10,000 subrequest limit per invocation (matches CMA's 1,000 agents per run). Past it: `429 workflow_child_limit_exceeded`. |
| Workflow wall-clock lifetime (`timeoutSeconds`) | Default 6 hours (21,600 s), max 24 hours (86,400 s) | Default 6 h matches `delegate` wait timeout so forgotten loops don't pin DO memory; callers can opt up to 24 h (matching CMA's 24 h default lifetime). |
| Workflow script compute time (`WF_SCRIPT_MAX_MS`) | 120 s (steps excluded) | Bounds JS compute and `wf.sleep` (max 10 s per call); time spent inside `wf.run`, `wf.agent`, `wf.bash`, `wf.tool`, and `wf.commit` does not count. |
| Slow external call auto-park (`WF_AUTO_PARK_THRESHOLD_MS`) | `15 s` (`15,000 ms`) default, clamped `<= 20,000 ms`; `0`/`off`/`false`/`disabled` disables | A provisional `slow_call` row is written and cancelled per slow-capable call; calls still running at `WF_AUTO_PARK_THRESHOLD_MS` park and release the Codemode sandbox VM while holding the host socket under `WORKFLOW_ACTIVE_JOB`. Unrecognized values fail workflow attempts. |
| Held `slow_call` sockets (`WF_MAX_HELD_CALLS_PER_AGENT`) | `8` concurrent held calls per agent | Caps host-held sockets and keep-alive pressure per AgentDO. |
| Hard per-call step ceiling | `transportTimeout + 10 s` (`310 s` for browser and by default for MCP, `70 s` `wf.commit`/`web_search`/images/channel, `40 s` `web_fetch`, `20 s` sync custom URL/webhook, `timeoutSeconds + 10 s` up to `1,180 s` `wf.bash`) | Bounds wedged external sockets and normalizes transport/ceiling timeouts into catchable, journaled `tool_timeout` (`outcomeKnown: false`). |
| Child run park threshold (`WF_CHILD_PARK_THRESHOLD_MS`) | `120 s` (`120,000 ms`) default; `wf.map` pool-drained tail shortens to `15 s` after child start; `0`/`off`/`false`/`disabled` disables | Keeps short child runs inline to avoid `2N + 1` replay wakeups while parking long children and drained `wf.map` tails as `child_run` waits for `$0` AgentDO hibernation. Unrecognized values fail workflow attempts. |
| Workflow sandbox memory | 32 MiB | Isolate heap limit in `CODEMODE_SANDBOX`. |
| Stored workflow record (`workflow_runs.record_json`) | 1,000,000 JSON chars | Stays safely inside Cloudflare DO SQLite's 2 MiB row limit. |
| Durable workflow lifecycle events (`workflow_events`) | 2,000 rows per agent | Stored in a dedicated table isolated from the 200-row `events` ring buffer so chat/tool bursts never truncate workflow lifecycle history; non-retained `workflow_child_*` events broadcast ephemerally to avoid SQL bloat. |
| Completed workflow step cache (`step_cache`) | 2,000 newest rows across completed scopes | Active (`running`/`idle`) scopes are never pruned; completed scopes are trimmed on settlement so long-lived agents do not grow SQLite unbounded. |
| Automatic child retries (`wf.run` `retries`) | Default 1, max 3 | Retries transient child failures once on a fresh ephemeral worker while siblings continue (matching CMA's 1 automatic retry). |
| Declared `phases` per workflow | Up to 64 (`name` <= 128 chars, `description` <= 512 chars) | Keeps workflow metadata and event payloads small. |
| Retained roster child threads (`WF_ROSTER_KEEP_CHILDREN_CAP`) | 25 per workflow | Allows post-hoc thread inspection (`GET /v1/sessions/:id/threads`) without leaking unbounded child DOs on large fan-outs. Non-roster ephemeral workers are deleted automatically unless `keepAgent: true` (caller-supplied `options.key` is never ephemeral and refuses existing keys with `409 agent_exists`). |
| Workflow budget pause & runaway stop | Pause (`status: "idle"`) at `1× budgetUsd` on background runs; hard stop at `2× budgetUsd` | Matches camelRun's spend-limit rule: never reserve up front or fail normal work early; pause launching new children at `1×`, hard-abort siblings and fail uncatchably (`workflow_budget_exceeded`) at `2×`. |
| Per-child branch isolation | Default `branch: "new"` (`refs/heads/sub/<slug>`) when sharing a repo | Prevents `409 ref_leased` and workspace races across parallel children via shared `provisionChildWorkspace` (intentional difference from CMA, where all threads share one sandbox filesystem). |
| Batch `/v2/swarms` items per request (`SWARM_MAX_ITEMS`) | 1 to 2,000 items (body <= 16 MiB); `wait: true` & leader tools <= 250 items | Background swarms chunk 250 items per `AlarmJobs` wave (~1,750–2,250 DO subrequests/wave, <25% of Cloudflare Paid plan's 10,000 subrequest cap); synchronous `wait: true` and leader tool calls (`map_agents`/`run_agents`) cap at 250 items to fit one invocation cleanly. |
| Batch `/v2/swarms` retention & index cap | 30-day DO TTL cleanup (`SWARM_RETENTION_MS`), 500 newest terminal rows in `swarms_index`, `DELETE /v2/swarms/:id` | Bounds per-tenant index and unconfigured Swarm DO SQLite storage over time. |
| Batch `/v2/swarms` pagination (`GET /v2/swarms/:id`) | `limit` 1 to 500 (default 50) | Keeps HTTP and DO RPC responses safely below the 32 MiB RPC cap even with large text outputs. |
| Batch `/v2/swarms` per-item timeout (`timeoutSeconds`) | 5 s to 21,600 s (default 3,600 s) | Matches `delegate` maximum wait window (6 h) while preventing stuck runs from holding batch slots indefinitely. |
| Leader tool response size (`map_agents`, `run_agents`) | <= 24,000 chars (summary <= 400 chars/item) | Prevents 30–100 worker fan-outs from overflowing the leader model's context window; full per-item results stay durable via `get_swarm_result`. |

### Decision inbox

`GET /v1/inbox` reads the shared input index on Node and Workers. It returns
`{items, cursor, counts: {priority: {urgent, high, normal, low}, lead}}`.
Only pending items whose `expiresAt` is still in the future appear.

Filter with `for` (actor), `subject`, `root` (root agent), `priority`
(`urgent`, `high`, `normal`, `low`) or `kind` (`question`, `approval`, `form`, `url`).
Filters combine. `for` includes items whose frozen responders contain that actor,
and open items with no responders. API keys and console sessions can see every
subject in their tenant; browser tokens cannot read this endpoint.

Items sort by priority, soonest expiry, oldest creation time, then id. `limit`
defaults to 50 and must be an integer from 1 to 100. Pass the returned opaque
`cursor` with the same filters to read the next page; null means the last page.
Counts apply to all filtered items before pagination. A lead is `root_agent`,
falling back to the asking agent for rows without lineage. Pages reflect live
state: items may settle between requests.

`GET /v1/inputs` is an alias of `/v1/inbox` with the same filters and page
response. Both list only pending, unexpired inputs; `state` is no longer a
filter. For one agent's settled inputs, use `GET /v1/agents/:id/inputs?state=...`.
Inbox `id` is the answerable input id on its `agent`; `inputId` is a compatibility
alias with the same value. Use the pair `(agent, id)` as a list key.
