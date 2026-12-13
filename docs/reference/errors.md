# Errors

> **Retired v1 API.** This page documents the v1 API (`/v1`) and v1 SDKs, retired on 2026-11-21; production answers `410 V1_OPERATION_RETIRED`. For v2 see the [quickstart](../quickstart.md), [concepts](../concepts.md) and the [v2 API reference](../../v2/docs/API_V2.md).

Three kinds of failure, and where each shows:

1. **The API refused a request**: an HTTP status and a JSON body
   `{"error": "<message>"}` ([below](#http-errors)). The SDKs throw `AgentError`
   with `status`.
2. **A run failed**: the request was accepted, and the run ended badly. Its
   outcome says why ([Run failures](#run-failures)); the SDKs' `run()` throws
   `RunError` with the run, unless `throwOnError: false`.
3. **A tool call did not complete** within a run that otherwise went on: the
   model was told, and the run's outcome lists it in `toolErrors`
   ([Tool errors](#tool-errors)). Nothing throws; check them where a tool's
   side effect matters.

## HTTP errors

Error bodies are `{"error": "<message, for people>", "code": "<for code>"}`
(`type: "error"` too on some routes). The message may change; the code does not,
so switch on `code` (the SDKs' `AgentError.code`). Codes may be added: treat an
unknown one by its status. A conflict about an input also carries the input as it
now is (`"input"`), and a rate limit's 429 the limit it hit (`"limit"`). Every 429 and 503 has `Retry-After` (and a per-account rate limit's 429 its `X-RateLimit-*` headers: see [Rate limits](limits.md#rate-limits)); the SDKs honour it and
retry.

| Status | `code` | Meaning |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | The request is malformed or invalid; the message says how |
| 400 | `CHANNEL_TYPE_RETIRED` | A Discord channel (`discord`, `discord-managed`) was to be created or changed: Discord bots live in camelBots (https://bots.camelai.com). See [Channels](../guides/channels.md) |
| 400 | `INVALID_HISTORY` | An imported history (`initialMessages`) has a message it cannot take; the message names which, and what it lacks |
| 400 | `TRANSCRIPTION_UNAVAILABLE` | Audio was to be transcribed (an upload, or a listening voice session) and the account has no OpenAI key to do it with (nor the platform's); the message says how to add one |
| 400 | `REALTIME_UNAVAILABLE` | A voice session's realtime provider needs a key, and the account has none for it (nor the platform's); the message says how to add one |
| 400 | `IMAGE_UNAVAILABLE` | An image was to be made and the account has no OpenAI key to do it with (nor the platform's); the message says how to add one |
| 400 | `IMAGE_REFUSED` | OpenAI's safety system refused the request (`stage: "input"`) or the image it made (`stage: "output"`); `categories` names why. Nothing was charged |
| 400 | `FORK_POINT_INVALID` | A fork's `atMessage` is not an index in the agent's history, nor a request id one of its messages carries |
| 401 | `UNAUTHORIZED` | No valid token; the message says where to create one (https://run.camelai.com/console/api-keys) |
| 402 | `SPEND_LIMIT` | A spend limit is reached: the agent's, or the account's monthly cap; or a message's audio, or an image, would cost more than the run's or agent's spend limit has left |
| 402 | `INSUFFICIENT_CREDIT` | The account's prepaid credit is spent (or a payment for it is disputed). An admitted model call can settle below zero. New runs are refused and file storage requires positive credit |
| 402 | `END_USER_CREDIT` | With [end-user credits](../guides/end-user-credits.md) on: the run's or call's payer (`endUser`, else its subject) may not spend more in its bucket. The body names whose (`endUser`), which `bucket`, and why (`reason`, one of the [credit reasons](#end-user-credit-reasons)). Grant them credit, raise the limit, or wait for tomorrow's allowance |
| 403 | `FORBIDDEN` | The token may not do this |
| 404 | `NOT_FOUND` | No such agent, request, input or other resource for this account, or no such path at all (the message points at `/llms.txt`) |
| 409 | `IDEMPOTENCY_CONFLICT` | The Idempotency-Key or request id was used for another request |
| 409 | `IDEMPOTENCY_IN_PROGRESS` | The first request with this Idempotency-Key is still running; retry |
| 409 | `INSUFFICIENT_BALANCE` | An end user's refund would return more than their balance not held by calls in flight; `refundable` in the body is the most it may return now (micro-USD). Post an adjustment to correct a balance |
| 409 | `VOICE_SESSION_EXISTS` | The bot already has a voice session in this server (`session` names it): update or end it |
| 409 | `VOICE_SESSION_ENDED` | The voice session ended; start a new one |
| 409 | `VOICE_SPEAK_DISABLED` | The voice session listens only (`brain: "listen"`) and never speaks |
| 409 | `VOICE_RECORDING_EXISTS` | The voice session is recording already (`recording` names it): stop it first |
| 409 | `VOICE_NOT_RECORDING` | The voice session is not recording |
| 409 | `VOICE_RECORDING_ACTIVE` | The recording is still going: stop it before deleting it |
| 409 | `APPLICATION_CONNECTED` | Another connection serves this agent's tools; connect with `?takeover=true` to replace it |
| 409 | `APPLICATION_NOT_CONNECTED` | The agent's tools need its application and none is connected; connect it, or send `allowDisconnected: true` |
| 409 | `AGENT_BUSY` | A context reset while a run is active or queued; abort it or wait for it to end, then reset |
| 409 | `context_too_large` | A context reset would leave a context still too large to load; keep fewer messages or give a shorter summary |
| 409 | `FORK_POINT_RUNNING` | A fork's `atMessage` is in a turn that has not ended (running, or waiting on a person); fork at an earlier message, or once it ends |
| 409 | `FORK_UNSUPPORTED` | A computer fork (`computer: "fork"`, `POST /v1/computers/{id}/fork`) on a provider that cannot copy a disk (`provider` names it); nothing was made. Ask for `"fresh"` instead. See [Forking a computer](../guides/computers.md#sub-agents-and-forks) |
| 409 | `NO_SESSION` | A computer fork of a computer with no running session, or of an agent with no computer: start it first, or ask for `"fresh"` |
| 409 | `REPLAY_GAP` | The Last-Event-ID is behind the buffer; read `/state` (or ask for a snapshot) and continue from its cursor |
| 409 | `CONFLICT` | Another conflict, named in the message |
| 410 | `GONE` | The agent was deleted or has expired |
| 413 | `TOO_LARGE` | The request body is too large |
| 413 | `HISTORY_TOO_LARGE` | An imported history is over 16 MB of JSON |
| 413 | `AUDIO_TOO_LARGE`, `AUDIO_TOO_LONG` | Audio to transcribe is over 25 MB or 30 minutes (a message's, 5 files or 30 minutes in all) |
| 413 | `IMAGE_TOO_LARGE` | An image to edit is over 25 MB or 8,000 pixels a side, or a request's images are over 50 MB in all |
| 415 | `UNSUPPORTED_AUDIO` | Audio to transcribe is in a format transcription does not take, or its container gives no length |
| 415 | `UNSUPPORTED_IMAGE` | An image to edit is not PNG, JPEG or WebP |
| 429 | `BUSY_AGENT_LIMIT` | The account has as many agents busy as its [usage tier](limits.md#usage-tiers) allows; `busyAgents` in the body has the limit and the next tier. Retry after `Retry-After`, or when one of its runs ends |
| 429 | `VOICE_SESSION_LIMIT` | The account has as many live voice sessions as it may (`limit`): end one first |
| 429 | `RATE_LIMITED` | Too many: a rate limit (the body's `limit` names it: `{name, scope, max, windowSeconds}`; see [Rate limits](limits.md#rate-limits)), or too many agents, requests or subscribers at once; retry after `Retry-After` |
| 502 | `TRANSCRIPTION_FAILED` | The transcription provider failed or refused the key; nothing was charged |
| 502 | `IMAGE_FAILED` | The image provider failed or refused the key; nothing was charged |
| 503 | `UNAVAILABLE` | Retry after `Retry-After`: capacity, an agent moving, a node draining |
| 503 | `COMPUTER_STARTING` | A computer did not answer within its bounded start (often a restore whose disk is loading on a new host); nothing was lost, call again in a few seconds |
| 503 | `DATABASE_RETRY` | The database refused the request for now (a conflict with another request, or a statement timeout); retry after `Retry-After` |
| 507 | `STORAGE_LIMIT` | The account's storage limit would be passed; the body has `limit` and `used`, in bytes |
| 500 | `INTERNAL` | A bug; retry, and report it with the request id |

In more detail:

| Status | Meaning | What to do |
| --- | --- | --- |
| 400 | The request is malformed: a field fails validation (the message names it and what it takes), an unknown option, a blank `text`, an invalid request id or agent key, an answer that does not fit its input, an answer that names no one for an input meant for particular people (`This input is for …: answer with from or actor naming who answers`) | Fix the request; retrying it unchanged fails again |
| 401 | No token, an unknown or wrong token, or an expired browser token (`This browser token has expired; mint a new one`); an agent's token used on another agent | Send `Authorization: Bearer <token>` with a valid key. A browser: mint a new browser token (the watcher's `getToken`) |
| 402 | Payment required: the tenant's prepaid credit is used up (runs and file writes are refused), or its monthly model spend cap is reached. Queued runs fail with the same message | Add credit in the console, or raise the cap |
| 403 | Authenticated but not allowed: a browser token outside its agent or its scopes, an agent token changing what only the tenant may (`keyScope`, `spendLimit`, `modelHeaders`), a person not allowed to answer an input, a write to a read-only mount, an expired signed link | Use a token that may do it (usually the tenant's API key, server-side) |
| 404 | No such agent, request, input, volume, file, definition, schedule, webhook or route; or the feature is not enabled on this runtime. Another tenant's agent is a 404 too | Check the id. A deleted agent is 404 on `/v1/agents/:id` |
| 405 | A signed link used with the other method | Use the method it was made for |
| 409 | A conflict: see [409s](#409s) | Depends on the case |
| 410 | The agent was deleted or expired (`Session expired or revoked`, on `/clients/:id/*`) | Stop using that id and token. With a key, `upsert` it again: the key makes a fresh agent |
| 412 | A versioned write lost (a volume file changed since the `version` you gave) | Read it again and retry with the new version |
| 413 | Too large: the request body, inline files over 4 MiB, a file over 256 MiB, an upload over a link's `maxBytes` | See [Limits](limits.md); upload large files first and attach them by path |
| 415 | An upload through a signed link with another content type | Send the type the link names |
| 422 | A channel's credentials were rejected by the provider (Slack, Telegram, GitHub) | Fix the bot token |
| 429 | Too many: a [rate limit](limits.md#rate-limits) (requests from one address, agents created or runs started a minute, sign-in requests), the tenant's agents awake at once, the agent's 32 open requests, event-stream subscribers, or free credit's hourly allowance | Retry after `Retry-After` (the SDKs do, up to 8 times). A rate limit's body names it in `limit`; to go faster for good, ask for a higher limit |
| 500 | A bug | Retry; report it with the request id |
| 503 | The runtime cannot serve it right now: a node is draining or starting, lost ownership of an agent, has no room for its work, or the database is failing over; also a feature this runtime is not configured for | Retry after `Retry-After` (the SDKs retry); nothing happened |
| 507 | A volume is full (100,000 files), or the account's storage limit would be passed (`STORAGE_LIMIT`, with `limit` and `used` in bytes) | Delete files, or use another volume; for the account's limit, delete files or volumes, or buy credit (free credit stores 1 GB) |

### 409s

| Message | Meaning | What to do |
| --- | --- | --- |
| `REPLAY_GAP: recover from session state` | The stream cannot replay from your `Last-Event-ID` | Reconnect with `?snapshot=1` (the SDKs do), and recover settled outcomes from `/state` |
| `APPLICATION_CONNECTED: another connection serves this agent's tools…` | Another process serves this agent's tools. The SDKs raise it as `code: "APPLICATION_CONNECTED"` | Close the other one; or connect with `takeover: true` to replace it; or connect without serving tools (`attach: false`) to run the agent from here |
| `APPLICATION_NOT_CONNECTED: …` | A run (prompt, continue, execute, steer, follow-up) of an agent with application tools while no process serves them (after about 3 s' grace). The SDKs raise it as `code: "APPLICATION_NOT_CONNECTED"` | Start or reconnect the process that serves the tools; serve them over HTTP instead; or pass `allowDisconnected: true` to run without them |
| `Not the agent's current connection; reconnect` | An MCP answer on a connection that was replaced | Reconnect (the SDKs do) |
| `Request ID reused with different arguments` | The same request id (`idempotencyKey`) sent with another prompt | Use a new id for a new message; the same id only to retry the same one |
| `This Idempotency-Key was sent with another request…` | The same `Idempotency-Key` header on a different method, path or body | A key is for one request |
| `A request with this Idempotency-Key is still running; retry` / `…just finished; retry` | A retry raced the first request | Retry shortly: it then gets the first one's answer |
| `An existing agent's subject, context, definition, mounts cannot change…` | An upsert of an existing key with a different value for a field set only at creation | Delete the agent (`DELETE /v1/agents/:id`) or use another key |
| `FORK_POINT_RUNNING: Message N is in a turn that has not ended yet…` | A fork's `atMessage` falls in the running turn, or in one waiting on a person (its tool calls have no results yet) | Fork without `atMessage` (it ends before that turn), at an earlier message, or once the turn ends |
| `This key names another agent, not a fork of this one…` | A fork's key is already another agent's (one made with it, or a fork of another agent) | Use another key; the same key returns the same fork only for the same source |
| `Idempotency key belongs to another tenant` | Two tenants' keys cannot collide in practice; this guards it | Use another key |
| `This input is already answered` (or declined, cancelled, expired, superseded) | Someone answered first. The body's `input` says how. Answering again with the same answer is 200 | Show the input as it is |
| `The definition is at revision N, not M` / `The definition changed meanwhile; retry` | A definition update with a stale `revision` | Read it again and retry |
| `A volume keeps at most 100 snapshots…`, `A tenant has at most 16 webhook endpoints`, `Channel … uses this definition…`, `Volume … already exists` | A count limit or a dependency | Remove one first |

## Run failures

A run answers, waits on people (`stopped: "input_required"`), pauses at a spend
limit, or fails. The codes below describe failures and legacy budget-stop fields:

| Code (`run.error.code`, or SDK `RunError.code` for failures) | Outcome | Meaning |
| --- | --- | --- |
| `model_key_missing` | `result.code` (with `result.error`) | No key is set for the agent's model. The error names the model and the remedy: set a key with `PUT /v1/providers/<provider>/key` (or the key scope's entry), or move the agent to a model you can use (`GET /v1/models?available=true`) |
| `model_key_invalid` | `result.code` (with `result.error`) | The provider refused the key (HTTP 401). The error says the same remedy, then the provider's own words |
| `model_error` | `result.error` is set | The model provider refused or failed (after 3 retries for transient failures): a bad request, content refused, context overflow that compaction could not fix |
| `output_missing` | `result.code` (with `result.error`) | A run sent with `output` ended without the model calling `final_output`: it answered in prose twice, the second time after a reminder. `text` has what it said. Send the prompt again, make the instructions say what the answer is for, or use a stronger model |
| `output_invalid` | (the SDKs only) | The output fit the JSON Schema the runtime checked, but not the zod or pydantic schema the SDK parsed it with (a refinement or validator the JSON Schema cannot say) |
| `spend_limit` | `result.stopped: "spend_limit"` | A spend limit stopped the turn after the response that crossed it (its tool calls ran), or refused the run as it came to start in the queue. `result.limit` says which: `run` (the run's own `spendLimit`), `agent`, `tenant` (the monthly cap) or `credit` (prepaid credit spent). Raise that limit and send the next message |
| `turn_limit` | `result.stopped: "turn_limit"` | The run made as many model responses (1,000 by default) or ran as long (2 hours) as its [run limits](../guides/models-and-keys.md#run-limits) allow; the turn stopped after that response's tool calls. Send another message to continue, or raise the agent's `runLimits` |
| `context_too_large` | `result.code` (with `result.error`) | The agent's stored context (since its last compaction) is past what a run can load, 128 MiB by default ([limits](limits.md#runs-and-requests)): the run failed before the model, or stopped mid-turn (`result.stopped: "turn_limit"`). Every run fails the same way until its context is reset: `POST /v1/agents/:id/context/reset` (see [Long conversations](../concepts.md#long-conversations)), which keeps its history and files |
| `end_user_credit` | `result.stopped: "spend_limit"`, `limit: "end_user"`, `reason`, `bucket`, `endUser` | The run's [end user](../guides/end-user-credits.md) may not spend more: the run was refused as it came to start in the queue, a model call was refused, or one was cut where its hold ended mid-reply (what streamed is kept). `reason` is one of the [credit reasons](#end-user-credit-reasons). Not retried. Grant them credit and send the next message |
| `runtime_error` | `outcome.error` (no `result`) | The runtime could not carry the run out: e.g. the agent was deleted, or code execution failed |
| (any, with `uncertain`) | `outcome.uncertain: true` | A restart cut the run short where it could not resume (a code execution, or a turn resumed twice already): its tool calls may or may not have taken effect. Check before retrying |

### End-user credit reasons

A spend-limit stop returns `status: "paused"` and `stoppedReason: "budget_reached"`.
SDK `run()` returns it without throwing, with the legacy error and limit fields
still present. Raise the relevant limit or add credit before continuing the agent.

When an end user's credit refuses or stops work, every path says so the same way: a 402's `code: "END_USER_CREDIT"`,
a run's `code: "end_user_credit"` (refused as it started, stopped mid-way, or a sub-agent's notification refused as it
landed), the `run.failed` webhook, and `voice.session.ended`'s `endUserReason` (with `limit: "end_user"`). Each carries
`reason`, `bucket` (the bucket refused) and `endUser` (whose credit). `reason` is one of:

| `reason` | Meaning | What the end user can do |
| --- | --- | --- |
| `balance` | Nothing is left of the bucket's free allowance today, and their paid balance has nothing left (after what calls in flight hold) | Add credit (a `grant`), or wait for tomorrow's allowance |
| `daily_limit` | Their own daily credit limit on paid spend (`dailyLimit`, theirs or the tenant's) is reached | Wait for tomorrow, or have the limit raised |
| `bucket_limit` | The bucket's own daily limit on paid spend (`bucketLimits`) is reached. A bucket limited to 0 spends only its free allowance, never the balance | Wait for tomorrow's allowance, or have the bucket's limit raised |

The SDKs type these as `CREDIT_REASONS` (TypeScript: `CreditReason`), put them on `AgentError` (`reason`, `bucket`,
`endUser`; Python `end_user`) and on a run's error, and `endUserCredit(errorOrRun)` (Python `end_user_credit`) reads
them from any of these in one shape. The messages are for people and may change: branch on `code` and `reason`. More
reasons may be added: treat one you do not know as a credit refusal of no particular kind.

### Model failures

When a model call failed the run (`model_error`, `model_stream_stalled`, `model_key_invalid`…), its error says how,
so you need not parse `message`:

```json
{ "code": "model_error", "message": "402 This request requires more credits…",
  "errorClass": "billing", "providerStatus": 402, "retryable": false, "model": "openrouter/anthropic/claude-sonnet-5" }
```

| Field | Meaning |
| --- | --- |
| `errorClass` | `billing` (the provider's 402, a quota or budget used up, even one sent as a 429), `rate_limit` (429), `server` (5xx, overloaded, the provider unreachable), `refusal` (the model declined, or the provider's safety filter stopped it), `auth` (401, 403, no key), `timeout` (the provider's, or the model stream went quiet), `image_limit` (too many images or too much image data), `other`. Classes may be added: treat an unknown one as `other` |
| `providerStatus` | The provider's HTTP status, when its error gives one |
| `retryable` | Whether the runtime retries this kind of failure itself (3 times, with backoff, on the same model). On a failed run, `true` means it was transient and the retries ran out: trying again later, or with another model, may work. `false`: the same request will fail the same way. A model on your own endpoint ([custom models](../guides/custom-models.md)) is not retried by the runtime, except for a stalled stream, so its failures are `false` |
| `model` | The model that failed, as `provider/model-id` (an id of `GET /v1/models`) |

The same fields are on the `run.failed` webhook, and as `failure` on the stream's events for a failed response
(`message_end` with `stopReason: "error"`) and its retries (`auto_retry_start`, and `auto_retry_end` when they run
out). A request record has them as `outcome.result.modelError`. They are the classes the runtime counts in its
metrics and the same rule it retries by, so they agree with what it did.

A run's `servedModel` (and `run.completed`'s, `run.failed`'s) is the model that made its last response, as
`provider/model-id`; retries ask the same model.

A request record (`GET …/requests/:requestId`, `GET …/state`) puts an ended run's
`status` (`completed`, `input_required`, `paused` or `failed`, as the SDKs' runs say it),
`error`, whichever kind, and `stopped` on top. Its `state` says only whether it
ended (`running`, `completed`): a failed run is `state: "completed"`,
`status: "failed"`.

A failed model response that is retried is retracted from history (`message_retracted`); the last one stays, with its `errorMessage`. A run
whose node was lost mid-turn resumes on another (`turn_resumed`), with any tool
call whose answer was lost marked "outcome unknown" for the model. After two
node-loss resumes by default (`AGENT_MAX_RESUMES`), another loss fails the run with
`resume_limit`; the agent can accept a new prompt. Tool calls
are never sent twice. A deploy or drain loses nothing: the node finishes the
step in flight and hands the turn off at that boundary (`turn_resumed` with
`handoff`; the run's `handoffs` records it).

## Tool errors

A run's outcome lists each tool call that did not complete as
`toolErrors: [{tool, toolCallId?, innerCallId?, code, outcomeUnknown?, message}]`
(the SDKs: `run.toolErrors`). The model got the same message as the call's
result and carried on.

| `code` | Meaning | `outcomeUnknown` |
| --- | --- | --- |
| `timeout` | No answer (or progress) within the tool's deadline | yes: it may have taken effect |
| `connection_lost` | The connection the call went out on closed before its answer: the process serving the tools crashed, or was stopped without `close()`, or its call outlived `close()`'s drain. See [deploying a tool process](../guides/tools.md#local-tools-over-the-websocket) | yes |
| `not_connected` | No process served the agent's tools (no application attached), so the call did not run. Typical for REST, schedules and channels driving an agent whose tools live in a process that is not running: serve them over HTTP instead ([Tools](../guides/tools.md)) | no |
| `source_unavailable` | Its MCP server could not be reached, listed or authenticated with, or its [credential exchange](../guides/tools.md#an-agents-own-mcp-servers) gave no credential the server takes | no |
| `failed` | Anything else that kept it from running or answering | no |

A tool that ran and reported its own failure (threw, or answered `isError`) is
not a tool error: that is the tool's answer, which the model reads.

`sourceErrors: [{kind, source, message}]` lists tool sources (MCP servers,
OpenAPI specs) that could not be listed when the run began, so the model went
without their tools.

Every attempt at one tool call carries the same idempotency key
(`_meta["agent-runtime/idempotencyKey"]`, an OpenAPI operation's
`Idempotency-Key` header, the SDKs' `context.idempotencyKey`): key side effects
by it, and a call that runs twice acts once.

## SDK errors

| | TypeScript | Python |
| --- | --- | --- |
| Any failure | `AgentError`: `message`, `status` (HTTP status, or 0 for a run's or the connection's), `code?`, `requestId?`, `uncertain?`, `retryAfterMs?` | `AgentError`: `status`, `code`, `request_id`, `uncertain`, `retry_after` (seconds) |
| A failed run | `RunError extends AgentError`: `run` (the `Run`, `status: "failed"`, `error: {code, message, uncertain?, errorClass?, providerStatus?, retryable?, model?}`) | `RunError`: `run` (the same in `run.error`) |
| Another process took the agent's tools | `code: "APPLICATION_REPLACED"`, through `onError`; the client goes on without serving them | the same, through `on_error` |
| A tool server's token check | `RuntimeTokenError` (`serveTools`, `verifyRuntimeToken`): the call gets 401 | `RuntimeTokenError` |

A run's failure is not an HTTP response, so `RunError.status` is always 0, in
both SDKs: it does not mean the network failed. Branch on `code`
(`model_key_missing`, `spend_limit`, …: see [Run failures](#run-failures)). An
`AgentError` with `status` 0 and no `code` is the connection's failure.

Stopping a wait (`signal`, `timeoutMs`; Python `timeout`) throws the signal's
reason (an `AbortError` or `TimeoutError`), or an `AgentError` saying the request may still be running:
the run goes on in the runtime. Wait for it again with the same
`idempotencyKey`, or `waitForRequest(id)`.
