### Adding the same webhook twice returns the first one, and an account has at most 12

`POST /v2/webhooks` with the `url` and `events` of an enabled webhook the account already has adds nothing and returns
that webhook with `200` instead of `201`. Before this, a client whose `201` was lost to a timeout and that sent the request
again got a second endpoint, and every event was delivered twice. The Zapier review found it: the first webhook id was
orphaned and each `run.completed` reached the Zap twice. The fix is in the API, so Zapier, the SDKs, Terraform and
scripts get it without changing anything.

- **What counts as the same webhook**:
  - The same account.
  - The same URL as `new URL(url).href` spells it, without its `#fragment` and without a trailing dot on the host. Host
    case, a default port and dot segments do not matter; the path and query do.
  - The same event set. Order and repeats do not matter, and none, `null`, `[]` and `["*"]` are all the same set.

  Only enabled webhooks match. A deleted one is gone and a paused one gets nothing, so neither blocks a new create. If
  the account has several old duplicates, the newest is returned.
- **The secret is never rotated by a create, and never shown to a caller that doesn't already know it.**
  - A request that sends `secret` must send the stored one, and gets it back. A different one is `409 webhook_exists`:
    nothing changes and the message names the webhook. A `secret` that is not a string is `400 invalid_request`. A blank
    one counts as none.
  - A request that sends no `secret` gets the webhook without `secret`. A client that lost the first answer and needs
    the generated secret deletes the webhook and adds it again.
  - Zapier keeps working, since it never checks signatures. The secret is shown once, when it is created, as before.
- **Atomic**: the secret is sealed first. The match, the count below and the insert then run in one synchronous block in
  the account's TenantDO, with no await between them. Concurrent identical creates make one webhook. Concurrent creates
  with different secrets make one webhook, and the others get `409 webhook_exists`.

**Why this and not an `Idempotency-Key` header** (which `POST /v2/agents/:idOrKey/runs` takes): a key only helps a client
that sends one and keeps it across its retries. Zapier's subscribe, the SDKs and Terraform send none today, so the
reported bug would stay until each of them changed. Two enabled endpoints with the same URL and the same events have no
use, because the receiver gets each event twice. So the only behavior that changes is the one that was the bug. Its one
compatibility edge is a `200` where there was a `201`, and every client already accepts that as success. Claude Managed
Agents webhook endpoints (`/v1/webhooks` on the Anthropic facade) live in a separate store and keep Anthropic's behavior.

**Terraform** (`camelrun_webhook`):
- A create that matches an existing webhook (the API answers `200`) is now an error that names the webhook, and the
  provider leaves the webhook alone. Its client never retries a create that timed out (only 429 and 503 are retried), so
  a `200` always means the webhook was made outside this resource: by hand, by the console, or by another configuration.
  Before this fix, the provider would have taken that webhook over without saying so. It would have paused it when the
  resource said `enabled = false`, and deleted it on `terraform destroy`. To manage the existing webhook, run
  `terraform import camelrun_webhook.x wh_...`; otherwise change the `url` or `events`.
- Rotating `secret_wo` (with a new `secret_wo_version`) replaces the webhook. With the default replace order (destroy,
  then create) it works as before. With `lifecycle { create_before_destroy = true }`, the new webhook would have the same
  URL and events but a different secret while the old one still exists, so the create fails with `409 webhook_exists`.
  For a rotation without a gap, give the new webhook a different URL for the overlap (for example a query parameter your
  receiver ignores), or use the default order.

**Gaps that remain** (out of scope):
- `PATCH /v2/webhooks/:id` has no duplicate check. Resuming a paused webhook after adding its twin, or editing one to
  match another, can still give two enabled webhooks the same URL and events. That is an explicit action, not a retry.
- An automated client that retries a create after someone paused the webhook makes a new enabled one.
- While a deploy is in progress, a main Worker still on old code can show the TenantDO's `created` field in the
  answer, and answers `201` for a duplicate, as it does today.

**At most 12 webhooks per account**, counting enabled and paused ones. A paused one counts, because otherwise pausing,
adding and resuming would get past the cap. The 13th create is `409 webhook_limit_reached` and nothing is created. An
account that already has more keeps every one of them. Listing, changing, testing, deleting, retries of an existing
webhook and delivery all work as before; only new creates are refused until the account is below 12.

The number comes from what each endpoint costs our delivery, not from v1's 16 (which the retired v1 docs still show) or
from another platform:

- **Every endpoint adds a POST to every event, and to every retry.** An event is one message.
  `deliverWebhookMessage` starts a POST to every matching endpoint at once. Any failure retries the whole message to
  every endpoint again, the ones that succeeded included. From the events queue that is up to 6 attempts. Required
  deliveries from the agent and tenant outboxes have no attempt cap. So one dead receiver costs `n` POSTs every retry:
  at most 12 per event per attempt with this cap.
- **Past 6 endpoints, sends start to starve each other.** A Worker invocation has 6 connections open at a time. All `n`
  POSTs start together, and each one's 10-second deadline starts before it gets a connection. The 7th and later POSTs
  wait behind the first 6. If those 6 receivers are slow, the waiting ones time out without being sent, and the message
  is retried for all of them. Responses whose bodies are not read can hold a connection longer. This is a problem in the
  delivery code that no cap fully fixes: the outboxes drain up to 10 events at once, which is 10 × `n` POSTs on the same
  6 connections, so even `n = 1` can queue. The fix is the follow-up below. The cap only keeps how much one event can
  pile up bounded.
- **What we did not use**, because these limits do not bind: subrequests (an events queue batch of 25 at 12 endpoints
  is about 350, against Workers Paid's 10,000), the queue consumer's 15-minute limit (the shared 10-second deadlines
  bound one event at about 10 s), and storage (a row is a URL, a sealed secret and the latest delivery, under 3 KB).
- **Why 12 and not 6 or 32**:
  - One endpoint takes any number of event types, so an account needs one webhook per receiver: production, staging and
    a few automations (one per Zap, Make scenario or n8n workflow).
  - 6 would avoid queueing for one event from the events queue, but the outboxes queue anyway, and 6 would cut off
    real setups.
  - We know of no use for more than a dozen separate receivers that couldn't share an endpoint.
  - Raising the cap later breaks no one. Lowering it would only affect new creates, but would leave accounts above it.
    So we start at 12.
  - Claude Managed Agents endpoints have their own cap of 32 in their own store, and they are delivered as one message
    per endpoint, so this fan-out does not apply to them.

**Follow-up, not in this change**: send to at most 6 endpoints at a time, with each deadline starting when its send
starts, and cancel response bodies that are not read. Better still, deliver each endpoint as its own message, as the
Managed Agents store does. That would stop a failing endpoint from re-sending to the healthy ones, end the starvation,
and let the cap rise.
