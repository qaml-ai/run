# Webhooks

> **Retired v1 API.** This page documents the v1 API (`/v1`) and v1 SDKs, retired on 2026-11-21; production answers `410 V1_OPERATION_RETIRED`. For v2 see the [quickstart](../quickstart.md), [concepts](../concepts.md) and the [v2 API reference](../../v2/docs/API_V2.md).

The runtime can tell your server when runs start and end, when an agent asks a
person for input, and what each model response cost, so you react without
holding a connection open. Register an endpoint with the event types it wants:

```http
POST /v1/webhooks
Authorization: Bearer $CAMELAI_API_KEY

{"url": "https://example.com/hooks/agents", "events": ["run.completed", "run.failed", "input.requested"], "description": "prod"}
```

The answer carries the endpoint's `id` (`we_…`) and its signing `secret`
(`whsec_…`), shown only then. `GET /v1/webhooks` lists your endpoints (at most
16); `GET`, `PATCH` and `DELETE /v1/webhooks/:id` read, change and remove one;
`POST /v1/webhooks/:id/secret` replaces its secret (the old one also signs for 24
hours).

Each endpoint's `setBy` says who last set it: `token:<API token id>`, `console`,
`operator`, or `oauth:<grant id>` for one an OAuth app set before they no longer
could (null: set before this was recorded). An endpoint keeps sending when the
token that set it is revoked: revoking one answers with `left`, the endpoints
(and usage webhook and trace export) it set, so you can review them. OAuth apps
cannot create or change webhooks.

## Events

Every event is an envelope:

```json
{"id": "evt_3f9c0a1b2c3d4e5f60718293", "type": "run.completed", "created": 1790000000,
 "data": {"agentId": "client_…", "requestId": "…", "method": "prompt", "metadata": {"source": "web"},
          "replyIndex": 3, "messageCount": 4,
          "usage": {"responses": 2, "input": 2300, "output": 140, "cacheRead": 0, "cacheWrite": 0, "costUsd": 0.0081}}}
```

| Type | When | `data` |
| --- | --- | --- |
| `run.started` | A run (`method`: `prompt`, `continue`, `resume`, `execute`) began | `agentId`, `requestId`, `method`, `actor`, `metadata`; `resumes` when a node resumed a turn whose node was lost |
| `run.completed` | It ended without an error | as above, and `usage`; `stopped` (`input_required` with `inputIds`, `spend_limit` or `turn_limit`) if it stopped early; `replyIndex` and `messageCount`; `steeredInto` for a message a running turn took; `batchedInto` for a prompt that ran in another prompt's turn (an agent whose queue batches), and `batch` on that prompt's run |
| `run.failed` | It ended with an error, the runtime's or the model's | as above, and `usage`, `error`, `code` where the error has a name (`cancelled`: a stop cancelled it before it began; `aborted`; `model_stream_stalled`; `turn_limit`…), and `uncertain` when a restart cut it short |
| `input.requested` | The agent asks a person for input (the run waits) | `agentId`, `requestId`, `inputId`, `toolCallId`, `kind`, `expiresAt` |
| `input.resolved` | An input settled | `agentId`, `requestId`, `inputId`, `state` |
| `usage.recorded` | A model response's usage was counted, a transcription's, images', or a computer's time | `agentId`, `requestId`, `subject`, `actor`, `context`, `keyScope`, `provider`, `model`, `kind` (`response`, `compaction`, `transcription`, `image`, `speech`, `decision` or `computer`), tokens, `audioSeconds` (a transcription's, with no tokens), `images` (how many images were made), `seconds` (a computer's, with no tokens), `cost: {usd, source}`, `at`. Computer time comes once per charged session, with additional charges every few minutes for long sessions. The `model` names the instance type. A [transcription](voice.md) made with `POST /v1/transcriptions`, or [images](images.md) made with `POST /v1/images`, has `agentId: null`, and the `subject`, `context` and `actor` it was sent with. Treat a `kind` you do not know as other usage: kinds may be added. `superseded: "content_filter"` marks a response that is not the answer: its provider's content filter blocked it and the same request went to the same model elsewhere ([models and keys](models-and-keys.md#azure-openai)), whose own event follows. Its tokens and cost are what the blocked call took; it is not charged to your account, so do not charge your users for it. `serviceTier` (`flex` or `default`) is the OpenRouter service tier that served a response, when OpenRouter said one: `camelrun/strong` asks for flex, which costs half |
| `voice.session.started` | A [voice session](voice-calls.md) connected and is listening (once) | `session`, `provider`, `guildId`, `channelId`, `botUserId`, `subject`, `metadata` |
| `voice.session.ended` | A voice session ended; your app leaves the channel | as above, and `reason`, `limit` and `endUserReason` with `budget`, `detail?` (failure classification, e.g. `realtime_failed`), `error?` (privacy-safe provider error classification and message length; no raw message), `startedAt`, `endedAt`, `utterances`, `speechSeconds`, `costUsd` |
| `voice.session.error` | A voice session's audio failed: it reconnects at once (`restarting`), or after 3 failures in 5 minutes ends; or it needs new Discord credentials (`credentials_needed`) | the voice facts, `code` (`media_crashed`, `credentials_needed`), `detail`, `restarting`, `attempt?`, `waitMs?` |
| `voice.utterance` | A person's utterance in a voice session, transcribed | as above, and `speakerId`, `seq`, `text`, `language`, `seconds`, `startedAt`, `endedAt`, `ended`, `costUsd`, `addressed?`, `addressedBy?`, `speakers?`, `brain` |
| `voice.speech.started` | A voice session's bot started saying an [answer](voice-calls.md#speaking) | the voice facts, `speechId`, `latencyMs`, `startedAt`, `turn?`, `brain` |
| `voice.speech.ended` | It ended | the voice facts, `speechId`, `reason`, `by`, `seconds`, `costUsd`, `source?` (`say`), `brain` |
| `voice.recording.ended` | A voice session's [recording](voice-calls.md#recording) ended: its files are ready, or it failed | the voice facts, `recording` (as `GET /v1/voice/recordings/{id}`: `state`, `endReason`, `seconds`, `files`, `expiresAt`…) |
| `voice.audio.started` | Audio your app [queued](voice-calls.md#playing-audio) started playing | the voice facts, `trackId`, `title`, `source` |
| `voice.audio.ended` | It ended | the voice facts, `trackId`, `title`, `source`, `reason` (`done`, `skipped`, `stopped`, `error`), `seconds`, `error?` |
| `billing.balance.low` | Funded balance crosses below the alert threshold (default $2) | `balance`, `previousBalance`, `threshold` (integer micro-USD), `source` |
| `billing.balance.depleted` | Positive balance reaches zero or below | Same balance fields |
| `end_user.balance.low` | An [end user's](end-user-credits.md) balance is below their threshold (their own `lowBalance`, else yours) | `endUser`, `balance`, `previousBalance`, `threshold` (integer micro-USD), `cause` |
| `end_user.credit.exhausted` | An end user ran out: `reason` `allowance` (a bucket's free allowance for the day is used up; their balance may still pay), `balance` (their balance reached zero, or a call was refused for it), `daily_limit` (their paid spend reached the daily limit), or `bucket_limit` (a bucket's paid spend reached its own daily limit) | `endUser`, `reason`, `bucket`, `balance`, `day`; `allowance`, `dailyLimit` or `bucketLimit` for those reasons; `cause` with `balance` |
| `end_user.credit.granted`, `end_user.credit.refunded`, `end_user.credit.adjusted`, `end_user.credit.spent`, `end_user.credit.expired` | You posted a grant, refund, adjustment or spend to an end user's ledger, or a lot of their credit expired (once per entry) | `endUser`, `entryId`, `kind`, `amount` (signed as in the ledger), `key`, `reference`, `description`, `metadata`, `balance`, `previousBalance` |
| `end_user.allowance.low` | An end user's spend in a bucket passed your `allowanceWarningPercent` of its daily allowance (off by default) | `endUser`, `bucket`, `day`, `allowance`, `allowanceSpent`, `percent` |

Billing events are recorded in the transaction that changes the balance, including
usage, storage, refunds and adjustments. Remaining below a threshold does not
repeat the event; recovering above it allows a later crossing to notify again.
One charge can emit both types. A new account with no credit emits neither.
A threshold change can emit `billing.balance.low` with `source: "threshold_changed"`
and no `previousBalance`; ordinary crossings have `source: "balance"`.

End-user events are recorded in the transaction that moves the end user's money.
`end_user.balance.low` and `end_user.credit.exhausted` (`balance`) carry a `cause` (what
moved the balance: `usage`, `usage_correction`, `grant`, `refund`, `adjustment`,
`refusal`, `threshold_changed`, with the ledger `entryId`). Each fires once until it is
re-armed: by a grant or a positive adjustment, or by any move that lifts the balance
back past it. Refunds are silent. The exact rules are in
[When balance events fire](end-user-credits.md#when-balance-events-fire). `allowance`,
`bucket_limit` and `end_user.allowance.low` fire once per end user, bucket and UTC day,
and `daily_limit` once per end user and day.

- Payloads are small: ids and the key facts. Read the rest with your API key: the
  run (`GET /v1/agents/:id/requests/:requestId`, with its reply in
  `outcome.result.reply`), history, or inputs. `metadata` is what the message that
  started the run carried, so you can route an event without a lookup.
- `created` is in Unix seconds. An event's `data` only gains fields; a change you
  could not ignore comes as a new type.
- An endpoint receives the runs that begin after it is made.

## Verifying and handling

Requests are signed per [Standard Webhooks](https://www.standardwebhooks.com/):
`webhook-id` (the event's `id`), `webhook-timestamp` (Unix seconds) and
`webhook-signature`, `v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">` keyed
with the secret's base64 part (space-separated when two secrets sign during a
rotation). Any Standard Webhooks library verifies them:

```ts
import { Webhook } from "standardwebhooks";
const event = new Webhook(process.env.WEBHOOK_SECRET!.replace(/^whsec_/, "")).verify(body, headers) as WebhookEvent;
```

(`WebhookEvent` is typed in `@camelai/run`.) In Python, `verify_webhook` checks
the signature in constant time and that the request was sent within 5 minutes,
and returns the event; pass the raw body, before parsing it:

```python
from camelai_run import WebhookVerificationError, verify_webhook

@app.post("/hooks/agents")  # Flask; in Django, request.body and request.headers
def hook():
    try:
        event = verify_webhook(request.get_data(), request.headers, os.environ["WEBHOOK_SECRET"])
    except WebhookVerificationError:
        return "", 400
    queue.put(event)
    return "", 200
```

During a rotation, pass both secrets as a list. The SDKs also manage endpoints:
`create_webhook(url, events)`, `webhooks()`, `update_webhook`, `delete_webhook`
and `rotate_webhook_secret` on `AgentRuntime` (Python).

- Delivery is at least once. Answer 2xx within 10 seconds; anything else is
  retried with exponential backoff, from 5 seconds to an hour apart, for 3 days.
- Dedupe by `id` (a retried event keeps it), and order by `created`: retries can
  reorder deliveries.
- Do the work after answering: queue it, then return 200.

## Continuing from a webhook

A handler can act on the agent itself. Send your own ids as `metadata` with each
message; they come back on the run's events, so the handler finds the agent by
its key without a lookup:

```ts
// When the message was sent: agent.run(text, { metadata: { thread: thread.id } })
if (event.type === "run.failed" && event.data.metadata?.thread) {
  const agent = await agents.upsert(`thread-${event.data.metadata.thread}`, config);
  await agent.run("The last step failed; tell the user what happened and what to try.");
}
```

A serverless handler that upserts without local tools never contends with the
process serving the agent's tools; see [Concepts](../concepts.md#processes-and-connections).

## The usage webhook (deprecated)

Before endpoints, `PUT /v1/usage-webhook {"url"}` set one URL that receives each
model response's usage in its own body (not an envelope). It still works, but
new integrations should register an endpoint for `usage.recorded` instead.
