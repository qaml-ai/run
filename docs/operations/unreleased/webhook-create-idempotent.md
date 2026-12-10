### Adding the same webhook twice returns the first one, and an account has at most 12

`POST /v2/webhooks` with the `url` and `events` of an enabled webhook the account already has adds nothing and returns
that webhook with `200` instead of `201`. Before, a client whose `201` was lost to a timeout and sent the request again
got a second endpoint, and every event was delivered twice (found in the Zapier review: the first webhook id was
orphaned and each `run.completed` reached the Zap twice). The fix is in the API, so Zapier, the SDKs, Terraform and
scripts get it without a change.

- **The match**: the same account, the same URL as `new URL(url).href` spells it (host case and a default port do not
  matter; the path does) and the same event set (order and repeats do not matter; none, `null`, `[]` and `["*"]` are one
  set). Only enabled webhooks match: a deleted one is gone and a paused one gets nothing, so neither blocks a new create.
  With several old duplicates, the newest is returned.
- **The secret is never rotated by a create.** A request that sends `secret` must send the stored one, and gets it
  back; a different one is `409 webhook_exists` (the message names the webhook; delete it to use a new secret). A
  request that sends none gets the stored secret back within 24 hours of the webhook's creation: the client that lost
  the first answer never saw it, and retries come within seconds to hours. After a day the answer has no `secret`
  (delete and add for a new one). Who can see it again is who could create it: the route needs a full-access key, which
  could already add its own endpoint or point this one elsewhere.
- **Atomic**: the match, the count below and the insert run in one synchronous block in the account's TenantDO (the
  secret is sealed before it, so no await separates them). Concurrent identical creates make one webhook; each gets it.

**Why this and not an `Idempotency-Key` header** (as `POST /v2/agents/:idOrKey/runs` takes): a key only helps a client
that sends one and keeps it across its retries. Zapier's subscribe, the SDKs and Terraform send none today, so the
reported bug would stay until each changed. Two enabled endpoints with the same URL and the same events have no use:
the receiver gets each event twice. So the only behavior that changes is the one that was the bug, and the one
compatibility edge (a status of `200` where `201` was) is a success status every client already accepts. Claude
Managed Agents' webhook endpoints (`/v1/webhooks` on the Anthropic facade) are a separate store and keep Anthropic's
behavior.

**At most 12 webhooks per account**, enabled or paused (a paused one counts, or pausing, adding and resuming would get
past it). The 13th create is `409 webhook_limit_reached` with nothing created. An account that already has more keeps
every one: listing, changing, testing, deleting, retries of an existing one and delivery work as before; only new
creates are refused until it is below 12.

The number comes from how v2 delivers, not from v1's 16 (which the retired v1 docs still show) or another platform's:

- **Fan-out in one invocation.** An event is one message, and its delivery POSTs to every matching webhook at once
  (`deliverWebhookMessage`). A Worker invocation has 6 connections open at a time and each POST may take its full
  10-second deadline, so an event whose endpoints all hang takes `ceil(n / 6) × 10 s`. The events queue consumer
  handles up to 25 messages one after another within its 15-minute limit. At 12 that is 2 waves: 20 s an event and
  500 s a full batch, with room for the Durable Object calls around each. At v1's 16 it is 3 waves: 750 s a batch, too
  close to the limit. (The agent and tenant outboxes drain 10 events at once on the same 6 connections.)
- **Retries multiply it.** A failed POST retries the whole message, to every webhook again, up to 6 times from the
  queue and without a cap for required deliveries from the outboxes. One dead endpoint costs `n` POSTs per retry.
- **Subrequests** are not the limit: 25 × (12 + 2) = 350 per batch, against Workers Paid's 10,000.
- **Storage** is not the limit either: a row is a URL, a sealed secret and the latest delivery, under 3 KB.
- **Use**: one endpoint takes any number of event types, so an account needs one per receiver: production, staging and
  a few automations (one per Zap, Make scenario or n8n workflow). 12 leaves room for those. Claude Managed Agents
  endpoints have their own cap of 32 in their own store, delivered as one message per endpoint, so this fan-out does
  not apply to them.

Follow-up, not in this change: delivering each endpoint as its own message (as the Managed Agents store does) would
stop one failing endpoint from re-sending to the healthy ones, and would let the cap rise.
