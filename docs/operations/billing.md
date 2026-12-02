# Billing

> **Partly v1.** Parts of this page describe the v1 runtime (Node, Postgres, ECS, v8-exec), deleted on 2026-11-21. The v2 runtime is described in [Architecture](architecture.md), [Sandbox](sandbox.md) and [Running your own copy](self-host.md).

## v2 credit purchases

camelRun v2 keeps each tenant's balance and credit ledger in its `TenantDO`
SQLite database. The console billing page starts a Stripe-hosted Checkout
Session through authenticated `POST /v2/billing/checkout`. The request supplies
`amountUsd`; credit purchases accept whole cents from $5 to $1,000. Stripe adds
a 5.5% processing fee, rounded to the nearest cent: $10 of credit costs $10.55.
The credit amount excludes the fee. Card entry and Radar checks run on Stripe.

The Checkout Session and PaymentIntent carry the same metadata:
`purpose=agent-runtime-credit`, `credit` as an integer number of micro-USD,
`order` as the purchase UUID, and `tenant` as the authenticated tenant ID. The
success and cancellation URLs return to `/console/billing`; the success page
does not award credit. A verified paid webhook does that.

Configure the following on the v2 Worker, separately for each environment:

| Binding | Type | Meaning |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | Worker secret | Stripe secret or restricted API key for this environment. |
| `STRIPE_WEBHOOK_SECRET` | Worker secret | Signing secret for the registered webhook endpoint. |
| `STRIPE_MODE` | Variable | `live` or `test`; must match the key's `live`/`test` prefix and the event's mode. Production is `live`; local, pilot and staging are `test`. |
| `STRIPE_BILLING_URL` | Optional variable | Full console billing page URL. Production sets `https://run.camelai.com/console/billing`. Otherwise the Worker uses `/console/billing` on `VOICE_PUBLIC_URL`, falling back to the request origin. Use HTTPS; local HTTP loopback URLs are accepted for development. |

Provision secrets through the operator's normal secret-management workflow;
do not put their values in Wrangler configuration, logs or the repository.
Without Stripe configuration, purchases remain unavailable.

Register this public **POST** endpoint in the matching Stripe account and mode:

`https://run.camelai.com/v2/billing/stripe/webhook`

Subscribe to these snapshot events:

- `checkout.session.completed`
- `checkout.session.async_payment_succeeded`
- `payment_intent.succeeded`
- `charge.refunded`
- `refund.updated`
- `charge.dispute.closed`

The webhook checks the HMAC-SHA256 signature against the raw request body using
Web Crypto, with a five-minute timestamp tolerance. Unknown events and payments
for another purpose return 200 without changing credit. Paid events credit once
per PaymentIntent with ledger reference `stripe:<payment_intent id>` and kind
`topup`; Checkout and PaymentIntent notifications cannot credit it twice.
Refunds and lost disputes remove the refunded share of the purchased credit,
once per refund or dispute ID. A partial refund removes the same proportion of
credit as the refunded share of the original charge, including its fee. Failed
storage or Stripe API work returns 5xx for retry; a successful return means the
ledger work completed.

Ops revenue counts positive `topup` rows with `stripe:` references as purchases.
Signup grants, migrated balances and administrative additions do not count as
revenue. First-party reserve replenishment already uses `grant` and remains
excluded. Existing ledger data is not rewritten.
These changes resolve [V2-L1 and V2-L2](../../v2/docs/LIMITATIONS.md).

The old endpoint was `POST /v1/billing/stripe/webhook`. Its purchase events were
`checkout.session.completed` and `checkout.session.async_payment_succeeded`;
it also handled `charge.refunded`, `charge.dispute.created`,
`charge.dispute.closed`, invoice notifications and card-check setup sessions.
The v1 route is retired. Register the v2 URL before enabling purchases in the
production console. Deployment, secret provisioning and Stripe account changes
are operator actions.

### v2 auto top-up and self-serve cap

A prepaid account can set a whole-dollar monthly cap from $1 to $10,000. A signed-in person must confirm a raise.
A billing:write API key can lower the cap. A lower while a charge is with Stripe, or one that stops work now or within a day at the recent rate, needs
confirmation too. An operator manages cap removal, higher caps, internal accounts and reserve tenants.

A person can save a card in Stripe Checkout, either on its own or with a credit purchase. When enabled, auto top-up
buys $5–$1,000 of credit if the balance falls below the $1–$1,000 threshold. The total includes the same 5.5% fee
as a manual purchase. Stripe receives the cardholder's email for the receipt.
In a calendar month (UTC), auto top-up adds at most your monthly cap in credit, plus the 5.5% fee on each top-up. A top-up counts in the month its credit lands, and one still in progress counts against the current month. It charges only while the cap leaves spend room that your credit doesn't cover. Lowering the cap never takes back what already happened: credit already added this month stays, and a charge Stripe has already accepted still lands. Either can leave the month above the lower cap; auto top-up then charges nothing more this month.
With `D = max(0, cap − month-to-date spend − balance − outstanding automatic credit without a receipt)`,
the remaining count is the smaller of `ceil(D / amount)` and the number of whole top-ups that still fit in the monthly cap.
It is zero once spend reaches the cap. A capped account under its threshold checks again at 00:00 UTC on the first of the month.
An active run keeps its starting credit clamp (V2-L25).

The amount must be at least the threshold, so one fall below the threshold makes one charge. Another follows only if credit is still below the threshold when the first lands, which means spending took credit more than (amount − threshold) below $0: in one settlement, or while the charge was in flight. The monthly cap bounds every charge.
Before a settings change or card replacement starts that chain, the confirmation shows `effect.chargesNow: { topUps, chargeUsd, creditUsd }`.
The count is the smaller of `ceil((threshold − balance) / amount)` and the remaining count above.
`creditUsd` is the credit added. Both `chargeUsd` and `effect.chargesNowUsd` include the fees on every purchase. A settings preview counts credit from automatic charges already sent to Stripe. While a card-saving payment is open, the preview quotes the charge possible if the payment expires unpaid.
Starting a payment that saves a card pauses automatic charges until both the credit and the card order's outcome are recorded, or the Stripe checkout expires unpaid (after an hour).
If more than one card setup is open, only the one started last can save a card. A superseded completion detaches its method if it differs from the saved card. A completed setup with an unusable card ends reconciliation and returns `card_not_saveable` on sync.
Only a card order started after a card pause can clear it. Recovery takes effect after the last hold ends.

| Result | What happens |
| --- | --- |
| Paid | The alarm or signed webhook credits the account once by `stripe:<pi>`. |
| Processing or awaiting capture | Poll the same PaymentIntent every five minutes. At 23 hours, pause for review and alert ops once. Polling continues and settlement clears the review pause. |
| Network failure, 429 or 5xx | Back off at 30 seconds, 2, 10 and 30 minutes, then hourly. While still eligible and under 22 hours old, retry with the same key. When a retry exceeds the current amount or cap, when credit meets the current threshold, or after 22 hours, retrieve the known PaymentIntent or list the customer's intents and adopt a matching order. At 23 hours an unknown outcome pauses for review. Lookups continue while awaiting a definitive result. |
| Processing error without a decline code | Confirm the same intent after 1 and 10 minutes. A further failure pauses automatic purchases. |
| Decline or insufficient funds | Pause with `card_declined` or `insufficient_funds`. If Stripe cannot identify the declined card, keep the pause and retry its fingerprint lookup. A different saved card can proceed once the declined card is identified. |
| Authentication required | Pause with `authentication_required`. Confirm the card with a Stripe-hosted credit purchase that saves it again. |
| Expired card or missing payment method/customer | Pause with `card_expired` or `card_missing`. A renewed card with a future expiry clears an expiry pause. Saving any card clears a missing-card pause. |
| Operator removes the cap | Require console sign-in to resume, even if another pause is active. A billing key can set a positive cap and lower the amount. Charging waits for a console PATCH with a positive resulting cap and any required confirmation. |
| Automatic purchase refunded | Turn off on the first verified refund, even if the credit has yet to arrive. The receipt applies the verified debit in the same transaction. |
| Purchase disputed | The first opened or lost event forgets the saved card and turns off auto top-up. A lost close reverses the verified USD share of the purchase once. If the account has card-protection state, an unavailable fingerprint blocks charging and Stripe retries. Otherwise the webhook records the disputed purchase and card setup resolves its fingerprint before creating an order. Redelivery removes a replacement with the disputed fingerprint. Saving the disputed fingerprint again returns `409 card_disputed` on sync. The webhook acknowledges the refused save and the new payment method is detached. Use a different card or email support@camelai.com. |

When Stripe supplies no verified USD loss, `ops.auto_top_up_dispute_mismatch` identifies the recorded dispute and an operator reverses the verified amount with the existing ops credit tools.

For `needs_review`, find the tenant and attempt in `auto_top_up_reconcile_required` or `ops.auto_top_up_paused`.
Inspect the customer, order metadata and amount in Stripe. Send
`POST /v2/admin/ops/auto-top-up/resolve` with admin credentials, your identity in `X-Ops-Viewer`, and
`{ tenantId, attemptId, reason }`. The resolver retrieves a known PaymentIntent or lists the customer's intents
and matches the order. Include `outcome: "not_created"` to authorize closing an empty lookup.

An attempt whose outcome is unknown is never released automatically: after a Stripe server error, Stripe can still create the PaymentIntent later. Resolve it as `not_created` only once Stripe confirms no PaymentIntent exists for the order: search the Dashboard for its `metadata[order]`, and for a server error ask Stripe support about the request id in the alert. A PaymentIntent found by the lookup always wins.

| Stripe result | Operator resolution |
| --- | --- |
| Succeeded | Credit once by `stripe:<pi>`. |
| Processing | `409 auto_top_up_attempt_processing`. Resolve again after the payment finishes. |
| Awaiting capture | Cancel the intent and close the attempt after Stripe confirms cancellation. |
| Payment method required with a recorded decline | Close as failed, apply the same card pause as a live decline, and cancel the intent best effort. |
| Authentication required | Keep the authentication pause and cancel best effort. Confirm card recovers the account. |
| Requires a payment method without a decline, or confirmation | Cancel in Stripe. Only a confirmed `canceled` result closes the attempt as failed. A cancellation error returns 502 and keeps the review open. |
| Already canceled | Close the attempt as failed. |
| Empty lookup | For an explicit `not_created` outcome before both deadlines pass (creation + 23 hours and last create request + 30 minutes), `409 auto_top_up_attempt_too_new` gives the UTC retry time. After both deadlines, a fresh empty lookup with the explicit operator outcome closes the attempt as cancelled. Without that outcome, the attempt stays in review. |

Resolution clears the review pause, applies any decline pause and records the outcome, actor and reason in `ops_audit` under
`auto_top_up_resolve`. Retry after a Stripe error. Never insert a manual credit to resolve a review.
The Billing page shows the pause reason. Failure email follows once v2 has an email sender.

#### Turning on auto top-up: checklist for a person with the Stripe account

With the var off, disputes follow the original purchase reversal path. Opened disputes are ignored and a lost close needs only the unexpanded PaymentIntent read. Turning the var off while cards are saved stops recording disputed cards. The emergency stop is to remove PaymentIntents (write).

1. Give the restricted key: Customers (write), Checkout Sessions (write), SetupIntents (read), PaymentIntents (read), PaymentMethods (write, to detach a replaced card), Charges (read, for a disputed card's fingerprint), Disputes (read, for the backfill).
2. Subscribe the webhook endpoint to `charge.dispute.created`, keeping the six existing events. Optionally add `payment_method.automatically_updated`.
3. Set `STRIPE_AUTO_TOP_UP=on`.
4. Call `POST /v2/admin/ops/auto-top-up/disputes/backfill` and run it until `nextCursor` is null. Pass each returned value as `cursor` on the next call and check the counts for every batch. (Stripe resends events for only 15 days from the Dashboard and 30 from the CLI, and a dispute can stay open longer.)
5. Only then give the key PaymentIntents (write).

For the backfill, supply admin credentials, your identity in `X-Ops-Viewer`, and a JSON body with a nonempty `reason`. A lost dispute uses the same verified reversal or mismatch handling as the close webhook. Both use the same receipt.

Until step 5, a top-up attempt fails Stripe's permission check before it executes and is retried with the same key, so nothing is charged and nothing is lost.

Run the checklist in test mode and verify these cases before repeating it in production.

- `4242 4242 4242 4242` saves. One automatic purchase charges once, credits once and Stripe emails a receipt.
- `4000 0025 0000 3155` completes 3D Secure when saved. A later off-session top-up succeeds.
- `4000 0000 0000 0341` saves, then declines an automatic purchase. Check for `card_declined`. Replacing it with 4242 resumes purchases.
- `4000 0027 6000 3184` requires authentication on each charge. Check for `authentication_required`. Confirm card pays on Stripe and resumes auto top-up.
- Refund one automatic charge in the Dashboard. Verify that auto top-up turns off and the ledger has one credit and one reversal.

#### Rollback after enabling auto top-up

First remove PaymentIntents write from the restricted key. The old Worker lacks `PATCH /v2/billing`, and a TenantDO
can run its previous code and gate for up to 24 hours. The old Worker acknowledges `charge.dispute.created` without
stopping the card. An older billing object can also record a refund or lost dispute without stopping auto top-up.
After rolling forward, resend the `charge.refunded`, `refund.updated` and `charge.dispute.*` events from the rollback window, then call `POST /v2/admin/ops/auto-top-up/rearm` and run it until `nextCursor` is null. Retry a failed batch with the same input cursor. When `failed` is 0, continue with the returned cursor. Restore PaymentIntents write only after the final batch succeeds.
Supply admin credentials, your identity in `X-Ops-Viewer`, and a JSON body with `reason`. Verify event delivery before restoring PaymentIntents write. The billing object checks all recorded reversals of automatic purchases on wake and before charging.
Once the account has handled that reversal, later alarms honor a customer's decision to re-enable auto top-up with an eligible card.
Previously accepted payments can still settle.

## v2 funding: prepaid and internal billing

Every v2 tenant has a billing mode in its `TenantDO` (`tenant_profile.billing_mode`):

- **prepaid** (every self-serve and `operator_made` tenant, and the default): platform-billed work needs a positive
  balance (or Luna starter credit for `azure/gpt-6-luna`) and headroom under the monthly cap. Otherwise it is refused
  with 402 `insufficient_credits` or `monthly_cap_exceeded`. Nothing about this changed, and nothing falls back.
- **internal** (camelAI's own products: camelAI, Camel Bots and its canary and cohorts): usage is metered and settled
  exactly as for prepaid tenants (the ledger, `usage_daily`, ops cost reports and the per-run `spendLimitUsd` callers
  pass), but funding never refuses work. There is no balance check and no `insufficient_credits`. The monthly cap is
  an alert threshold, not a block, unless an operator makes it hard (`hardMonthlyCap: true`, with confirmation).

This mirrors v1, where an admin tenant was `"billing": "none"`: metered, never refused for credit, and outside
revenue. Internal tenants count as `operator` in the ops reports, so their usage is cost, never customer revenue.

The mode is explicit, never inferred:

- `POST /v2/admin/tenants` with `kind: "operator"` creates an internal tenant.
- `POST /v2/admin/ops/register-tenant` with `kind: "operator"` marks an existing tenant internal (audited).
- `PATCH /v2/admin/ops/account` with `billingMode` sets it either way (leaving internal needs confirmation).
- A tenant in `BUILDER_CUTOVER_CREDIT_TENANT_ID` or `APP_RUNTIME_CREDIT_TENANT_IDS` is billed as internal whatever
  its stored mode. Its $25 reserve top-up still runs, so its balance stays readable.
- `POST /v2/admin/ops/internal-billing/backfill` lists every registered kind-operator tenant and configured
  first-party tenant with its stored mode; `{"apply": true}` marks them internal, one audit row each.

### Monthly caps and their confirmation

`monthly_cap_usd` is tenant-wide: it covers all of a tenant's usage, every end user of an app together. It is not a
per-user limit; per-user limits belong to the app (camelAI's own `spend_limit`). 0 means no cap. The cap was stored
but not checked until 2026-12-01 (`b22dfbe55`); enforcing it turned a dormant $5 cap on camelAI's tenant into a
two-hour outage.

`PATCH /v2/admin/ops/account` changes only the fields it is sent. A change that would refuse work answers 409
`confirmation_required` with `effect` (what it would block, month-to-date spend, the trailing 7-day daily rate) and
changes nothing:

- an enforced cap at or below month-to-date spend, or one leaving under a day at the trailing rate;
- turning on a hard cap for an internal tenant;
- moving a tenant from internal to prepaid billing;
- a browser session cap (`browserSessionLimit`) of 0, which refuses every `browser_open`, or one under the Chromium
  sessions open now, which refuses new sessions until enough close (`browserEffect`: sessions open, the cap before
  and after).

Send the same body with `confirm: true` and a `reason` to apply it. `dryRun: true` returns the effects (`effect`,
`browserEffect`) without writing. The ops account dialog asks for the effects first, shows them, and needs a ticked
acknowledgement and a reason. It shows the browser session cap with the sessions open now and sends it only when it
changed. `browserSessionLimit: null` puts back the default (20).

### Audit trail

Every operator change to name, tier, cap, hard cap, billing mode, concurrency, rate limit, browser session cap, credit
or infra credit
writes an `ops_audit` row in the tenant's `TenantDO`: when, who (`X-Ops-Viewer`, the ops sign-in identity the ingress
sets), the field, the old and new values, and the reason. `tenant_profile.limits_updated_at` holds the last change.
The ops account view (`GET /v2/admin/ops/account`, `audit`) lists the newest 100. Changes before 2026-12-01 were not
recorded.

### Funding alerts

See `v2/docs/MONITORING.md` (Funding). Every funding 402 writes a `funding_blocked` point to Analytics Engine; an
operator tenant's 402 alerts at once (at most once an hour per tenant); the 15-minute cron warns at 80% and 100% of
an operator tenant's cap and on a day's spend above 3x its trailing rate. The ops Health tab lists every tenant at
or near its cap.

## Retired v1 billing

The rest of this page describes the Node/Postgres runtime removed on
2026-11-21. Its routes, tables and operational settings are historical context.

Tenants created by console sign-in pay from **prepaid credit**, like OpenRouter;
admin tenants from the tenants file are unbilled unless their entry sets
`"billing": "prepaid"` (the default is `"none"`). Tenants that signed up before
billing existed stay unbilled. A tenant without a provider key of its own runs on
the platform's keys, the tenants file's top-level `platformKeys`
(`{"anthropic": "...", "openrouter": "..."}`, like a tenant's `apiKeys`: one key
per provider, never a `*` wildcard), if it is prepaid or an admin tenant. An
`amazon-bedrock` key there or in `apiKeys` is a Bedrock API key (sent as a bearer
token, never AWS access keys); it calls the runtime host's `AWS_REGION`, else
`us-east-1`. A tenant's own Bedrock key names its region
([Amazon Bedrock](../guides/models-and-keys.md#amazon-bedrock)).

- An **admin tenant** (`"billing": "none"`, the operator's own, e.g. a product
  built on the runtime) uses them for every provider it has no key for, its own
  or its entry's `apiKeys` (models, web search, page rendering), and is never
  charged. Its usage on the platform's keys is still recorded as the platform's
  (`platformResponses` and `platformCost` in `/v1/usage`), and its model spend counts
  in the model-spend metrics and alarms, so the operator sees what it costs.
  An entry with `"platformKeys": false` opts out: that tenant uses only its own
  keys and its `apiKeys`, and a builtin without one tells it which key to add.
  Use it for an outside operator's tenant that should never spend on the platform's
  accounts. (A prepaid entry cannot opt out: it pays for what it uses.)

Which key a model call uses, in order, by tenant:

| Tenant | Order a key is taken in |
|---|---|
| Signed up (prepaid) | key scope's, own, platform's (charged to credit) |
| Signed up before billing (unbilled) | key scope's, own; never the platform's |
| Admin tenant from the tenants file (`billing` `none`) | key scope's, own, the entry's `apiKeys`, platform's (unbilled, recorded as platform usage) |
| Admin tenant with `"platformKeys": false` | key scope's, own, the entry's `apiKeys`; never the platform's |
| Admin tenant with `"billing": "prepaid"` | key scope's, own, the entry's `apiKeys` (never charged), platform's (charged to credit) |

A provider with the tenant's own key never uses the platform's, whatever the tenant.

**Only the platform's keys charge.** A call is the platform's to fund only when it runs on
a key from the top-level `platformKeys` (or the platform's Azure deployments or Anthropic
federation): then a prepaid tenant pays for it from credit, OpenRouter's funding multiplier
applies, and `/v1/usage` counts it in `platformResponses` and `platformCost`. A key from the
tenant's entry (`apiKeys`, set by the operator) is the tenant's key, exactly like one the
tenant stored itself or a key scope's: a call on it never charges credit, never takes the
funding multiplier and is not platform usage, even for a `"billing": "prepaid"` entry; the
provider bills whoever owns that key. The rule is the same for model calls (turns,
compaction, tool ranking), decisions, transcription, images, speech, realtime voice, web
search and page rendering, on both backends (`chargesPlatform` in `src/core/key-source.ts`).

A **prepaid tenant** pays for:

- **Model usage** on the platform's keys, at the provider's reported cost, or the
  model catalog's estimate when no cost is reported, turns and compaction alike.
  Provider credit funding costs are passed through too, with no runtime markup.
  Responses on the tenant's own key cost no credit. For model calls, `/v1/usage`
  reports raw usage `cost` and `platformCost` including provider credit funding
  costs. Tool-ranking costs already include their funding in both totals.
  Canceling or deleting an agent does not make its in-flight model request free.
  Deletion lets cancellation settle before stopping the host, so its final usage
  can be recorded. If a canceled stream lacks provider usage, billing estimates
  prompt tokens from the context sent and output tokens from the partial reply;
  reported prompt counts and provider cost take precedence. Output counts on an
  interrupted stream may be stale (even when nonzero), so billing uses the larger
  of the reported count and the partial-reply estimate. Completed responses retain
  their reported counts. Estimation logs include reported and billed output counts. These estimates are not an
  exact reconciliation with the provider's invoice. A deletion that cannot settle
  within five seconds logs `agent_delete_settle_timeout` before forced cleanup;
  that path, like a process crash, still needs provider-side usage reconciliation.
- **Agent time**, $0.01 per hour an agent spends in a run (model calls and tool
  execution, not idle loaded time), metered continuously, with or without its own key.
- **Web searches and page renders** on the platform's keys (`platformKeys.exa`,
  `.brave`, `.parallel`, `.firecrawl`), at the answering provider's price per
  search ($0.007, $0.005, $0.001) and $0.00083 per page `web_fetch` has Firecrawl
  render. The hour's usage entry counts them (`searches`, `renders`, and their
  cost as `web`) apart from model tokens: see `web_search` and `web_fetch` under
  [Built-ins](../guides/tools.md#built-ins).
- **Managed computers: not on yet.** `AGENT_MANAGED_COMPUTERS` is off, so no tenant is charged for one. The meter is in
  place: Boat's reported cost for each machine, at $0.018 per hour of a small machine (`AGENT_PRICE_COMPUTER_HOUR_USD`
  scales it: the default is at cost). A pass every 30 seconds lists this runtime's machines with what they have cost and
  charges each the difference since the last charge, in one transaction, so a rerun or another node charges nothing more.
  Boat no longer says what a machine has cost once it is gone, so one that ends at its TTL isn't charged for the time
  since the last pass: at most about 30 seconds, about $0.00015. A stop reads the cost first. The pass stops a tenant's
  machines once spendable credit reaches zero or goes negative. A new prepaid platform machine needs purchased credit
  and positive spendable credit. The hour's usage entry counts it apart (`computer`,
  `computerSeconds`), and `/v1/usage` has rows with `kind: "computer"`; `usage.recorded` does not carry them. An end
  user, where the tenant meters them, has the computer's idle time held at its start (a refusal refuses the start) and
  more as it is kept, and pays what it cost when it ends. A machine on an admin's key for the tenant isn't charged.
- **Transcription** on the platform's OpenAI key (`platformKeys.openai`), $0.0045 per minute of audio
  (`gpt-transcribe`'s list price; `AGENT_PRICE_TRANSCRIPTION_USD`), per second as OpenAI bills it. The hour's usage
  entry counts them apart (`transcription`, `transcriptions`, `audioSeconds`), and `/v1/usage` has a row with
  `kind: "transcription"`. See [Voice and audio](../guides/voice.md). A voice session's realtime brain transcribes
  what people say (`gpt-transcribe`) at the same price, counted the same way.
- **Speech** made by `POST /v1/speech` on the platform's OpenAI key, $0.015 per minute of speech made (OpenAI's
  estimate for `gpt-4o-mini-tts`; `AGENT_PRICE_SPEECH_USD`), per second. The hour's usage entry counts it apart
  (`speech`, `speeches`, `speechSeconds`), and `/v1/usage` has a row with `kind: "speech"`. On OpenAI (never
  the Azure deployment) unless the request names other providers. See [Voice and audio](../guides/voice.md#speech-on-its-own).
- **Other text-to-speech providers** (ElevenLabs, Cartesia, Deepgram Aura) on the platform's key for each
  (`platformKeys.<provider>`), at their list prices passed through (`src/voice-providers/prices.ts`,
  `AGENT_SPEECH_PRICES`), per character. Counted with speech as above; each usage record names the provider and model
  that served (a chain that fails over bills the one that answered). Holds take the dearest provider of the chain.
- **Voice sessions' realtime brains** on the platform's key (`platformKeys.openai`, `platformKeys.google`), by the
  tokens each answer uses at the provider's list price (`src/voice/realtime/provider.ts`), counted as speech
  (`kind: "speech"`, the model as `model`). See [Voice calls](../guides/voice-calls.md#cost).
- **Images** on the platform's OpenAI key, per token at `gpt-image-2.5-flare`'s list prices: $5 per million text
  tokens in, $8 per million image tokens in and $30 per million image tokens out (`AGENT_PRICE_IMAGE_TEXT_INPUT_USD`,
  `AGENT_PRICE_IMAGE_INPUT_USD`, `AGENT_PRICE_IMAGE_OUTPUT_USD`), as OpenAI reports them. The hour's usage entry counts
  them apart (`image`, `images`), and `/v1/usage` has a row with `kind: "image"`. See [Images](../guides/images.md).
- Both, and realtime voice sessions, may run on the operator's **Azure OpenAI** deployments instead of the platform's
  OpenAI key (`AGENT_AZURE_OPENAI_*`, see [Configuration](configuration.md)): Azure's global prices for
  `gpt-image-2.5-flare`, `gpt-transcribe` and `gpt-realtime-2.1` (Global Standard) are OpenAI's, so tenants are charged
  the same, from the tokens or seconds the answer reports. Logs mark those requests `"via": "azure"` (`images_generated`,
  `transcribed`), and a fallback to OpenAI (`images_fallback`, `transcription_fallback`); a voice session's host is
  `voice_realtime_ready`'s `host` and the `voice_realtime` metric's `Host` (`azure` or `openai`), and its fallback
  `voice_realtime_azure_fallback`.
- **Azure chat models** (`azure/<model>`, the deployments `AGENT_AZURE_OPENAI_MODELS` names) run on the platform's
  Azure key only, so every response is a platform response, billed like any: from the tokens Azure reports, at the
  catalog's price for that model, which is OpenAI's of the same id (Azure's Global Standard prices are OpenAI's, long
  context included; Pi's own `azure` entries lack the long-context tier). Usage rows name the provider `azure`.
- **Storage**, $0.10 per GB-month of what its agents and volumes keep in Storage
  (transcripts, journals, volume trees and snapshots, file chunks, each chunk once
  however many files share it), charged once a UTC day, on one node, for that day.

**OpenRouter funding.** OpenRouter reports usage in provider credits; buying those
credits is a separate expense. `AGENT_OPENROUTER_CREDIT_MULTIPLIER` is the dollars
we pay per dollar of provider credit. Its default, `1.055`, matches the published
Standard card funding fee of 5.5%. Set it to the platform account's actual effective
cost: `1` when funding fees are waived, `1.05` for standard crypto funding, or the
actual amount paid divided by credits received when minimum fees, discounts, or
non-recoverable taxes change that ratio. Do not apply the $0.80 minimum to each
model call: it applies to our credit purchases. The multiplier applies only to
platform OpenRouter model usage and tool ranking through OpenRouter. On OpenRouter
BYOK calls, funding applies only to OpenRouter credits, not to the separately paid
upstream inference. Other model providers and customer-owned keys get no OpenRouter
funding adjustment. The multiplier is independent of our checkout processing fee.
See [OpenRouter's fees](https://openrouter.ai/docs/faq#what-are-the-fees-for-using-openrouter)
and [usage accounting](https://openrouter.ai/docs/cookbook/administration/usage-accounting).

Every movement is an entry in `credit_ledger` (grant, purchase, usage, storage,
adjustment, refund), in integer micro-USD, under an idempotency key naming its
cause; the same statement moves the balance in `credit_accounts`, so the ledger
always sums to the balance.

Agent model calls (including compaction) first persist a UUID in `model_attempts`,
before contacting the provider. Settlement locks that row and writes usage totals,
credit balance, ledger and webhook outboxes in one transaction. Redelivery after a
lost acknowledgment cannot charge the same attempt again. Each revision uses ledger
key `model-attempt:<uuid>:<revision>`. Interrupted calls may receive an estimated
charge; reconciliation posts only the difference (including refunds), and keeps the
response count at one. Usage webhooks carry `attemptId`, `revision`, `reconciled`
and `correction`; correction costs and token counts are signed deltas, including
in the legacy usage webhook. Distinct provider attempts in a retried turn have distinct IDs.

Every minute, nodes claim unresolved attempts for reconciliation. Platform OpenRouter
calls with a captured generation ID use the [generation usage API](https://openrouter.ai/docs/api/api-reference/generations/get-request-&-usage-metadata-for-a-generation),
including upstream BYOK inference cost. Missing IDs, changed credentials, unavailable
provider records and unsupported providers remain pending or estimated with
`last_error` and retry backoff, and emit `model_attempt_unresolved` logs. They are
never silently finalized as free. A crash before the generation ID is captured
still requires investigation; this does not promise exactly-once provider execution.
Existing historical requests are not backfilled. To inspect the outstanding queue:

```sql
select provider, state, count(*), min(started_at) as oldest_ms
from model_attempts where state <> 'settled' group by provider, state;
```

Other usage, including tools and active time, rides the usage flush (a few
seconds after a response), each batch in one transaction that a retry after a lost
commit skips. They debit the balance at once but accrue into **one usage entry per
tenant per UTC hour** (key `usage:<tenant>:<hour>`), which each flush in that hour
updates in place, adding to its amount and to its breakdown in `metadata` (`tokens`,
`funding`, `activeMs`, and any other counts); from the next hour on it no longer changes. An hour
keeps buffered usage to 24 ledger rows per tenant a day (instead of one per flush per node)
while a row is still a useful line of history; spend is also kept by minute for an
hour (`credit_spend_minutes`), for the free-credit limit below. Usage entries from
before hourly accrual are one per flush, and stay as they are. A prepaid tenant at or below
zero gets **402** for new runs, code executions included ("This account is out of
credit"; API errors name nothing to buy, since they reach MCP clients and applications'
users, and the console and billing emails say where to add credit);
a running turn ends after the response that spent the last credit, as at the
[monthly spend cap](persistence.md). Within a turn, each `web_search` and `web_fetch`
render on the platform's key checks credit first, so a `codemode` loop of them stops
there rather than at the next model request (a refused render returns the plain page).
The balance counts this node's unwritten charges
at once and other nodes' within about five seconds.

**Prepaid model calls.** A call on the platform's key can start whenever the
account has positive spendable credit. This counts pending usage and, for accounts
on free credit, the remaining hourly allowance. A disputed account has no spendable
credit. An admitted call runs without a tenant-balance output cap and settles its
full cost, which can make the balance negative. Once spendable credit reaches zero
or less, new calls are refused. Several calls can start against the same positive
balance before any of them settles. The existing busy-agent and run-concurrency
limits bound concurrent calls. The existing run, agent and tenant spend limits
still apply. End-user credit holds still apply where enabled.

**Metering storage.** Storage is not listed to charge it. Every object Storage
creates or deletes (log segments, snapshots and blobs, volume snapshot file maps,
chunks) is reported with its size, and each node adds these up per owner (an agent, a
volume, or a tenant for its chunks) and writes them to `storage_usage` every few
seconds; a chunk that exists already is not created again, so it counts once. The
daily job charges from that table: agents' logs (not purged agents'), volumes'
objects (deleted volumes' too, since their objects stay) and chunks. Deltas a node
dies holding, deletes that fail halfway and writes by nodes from before metering are
drift, which a full listing corrects: the daily job reconciles when nothing has been
reconciled yet (so tracking starts from one), every `AGENT_STORAGE_RECONCILE_DAYS`
(default 7; 0 for only that first time), and always on single-host `file` storage,
whose logs are appended files and not metered. `npm run reconcile:storage`
(`-- --dry-run` to only report) does it by hand with the runtime's database and
storage settings, printing each tenant whose total changed.

**Sign-up.** Console sign-in with GitHub admits members of `GITHUB_ORG`, or with
`AGENT_OPEN_SIGNUP=true` anyone with a GitHub account (asking only for the public
profile). A self-serve tenant is tied to the GitHub account's numeric id, so a
renamed login keeps its tenant (and a new account that takes an old login gets a
tenant of its own, `<login>-<id>` when the name is taken). Each GitHub account's
first prepaid tenant may receive starting credit, with the amount configured by
`AGENT_CREDIT_GRANT_USD`. Eligibility is decided only when the account is created,
and the decision and any grant commit together. Later sign-ins never award credit,
even if the eligibility policy or grant amount changes. An incomplete profile is
retried before creating the account. People who do not qualify can add credit or
contact support@camelai.com if they believe this was a mistake.

With account mail configured ([Account email](account-email.md)), anyone may also sign up with an email
address and a password, verified through a mailed link; the tenant, with a random neutral id (`u-<16 hex>`), is
made only then, and like a Google tenant gets no starting credit at signup.

With Google sign-in configured (`GOOGLE_CLIENT_ID`, or `AGENT_GOOGLE_OAUTH_SECRET_ARN`),
anyone with a verified Google address can sign up too. A Google tenant is tied to
the account's `sub`, with a neutral id derived from it (`u-<16 hex>`, never any part of
the address, and never an admin tenant's or another account's id), and never merged with a GitHub tenant, even with the same address. Google
tenants get no starting credit at signup. Instead, any prepaid tenant made by sign-in
that has no starting credit (Google tenants, email sign-ups, and GitHub accounts that did not qualify)
can unlock it once by verifying a card, when offered: `POST /v1/billing/card-check` returns a Stripe
Checkout session in setup mode, which saves the card without charging it, and the
grant posts when its SetupIntent succeeds (from the `checkout.session.completed`
webhook, or `POST /v1/billing/card-check/confirm` `{session}` when the console
returns first). A card, by its Stripe fingerprint, unlocks credit once across all
tenants; prepaid cards unlock none. Each completed check is recorded in `card_checks`,
so webhook retries and races settle once. `startingCredit.cardCheck: {amount}` in
`GET /v1/billing` says when a check is available; the console shows the offer only then.
`AGENT_CARD_CREDIT_USD` sets the card grant independently of the GitHub starting grant.
Unset, it follows `AGENT_CREDIT_GRANT_USD` (default $5). Set it to `0` to disable the
card offer and refuse new checks with HTTP 409, code `CARD_CREDIT_UNAVAILABLE`.
A check started before disabling still settles and is recorded with `granted=false`,
without adding credit. Previously granted credit is unchanged. Running with an
own provider key still requires credit for agent time. A prepaid tenant that
has never bought credit (grants and adjustments do not count; a full refund puts it
back) is on **free credit**, with tighter limits: the Free usage tier's busy agents
(20 at once across the runtime, unless an admin set its `maxAgents`), 240 runs a minute (600 paid), and at most
`AGENT_FREE_HOURLY_SPEND_USD` ($1) of usage charges in any hour, past which runs get
429 and a running turn ends as above. Both lift with the first purchase.

**Usage tiers.** A prepaid tenant's busy-agent limit grows with what it has paid for
credit in total (`credit_accounts.purchased`: purchases net of refunds; grants and
adjustments do not count): Free 20, $5 or more 25, $50 100, $250 250, $1,000 1,000
(`AGENT_USAGE_TIERS`; see [limits](../reference/limits.md#usage-tiers)). The tier is
computed from that row each time an agent becomes busy, in the same transaction that
counts its busy agents, so it moves up the moment a purchase posts, on every node, with
nothing cached; a refund can move it back down. A limit set for the tenant replaces the
tier: an admin tenant's `maxAgents` in the tenants file, or for a self-serve tenant
`PUT /v1/tenants/{id}/limits` `{maxBusyAgents}` (billing-admin operators; null returns to
the tier's), read with the tier, so it applies at once on every node. `GET /v1/billing` reports it as `busyAgents: {busy, limit, source, tier, paid,
next}`, and the console's Billing page shows the tier, the limit and the next threshold.

Storage is limited too. A prepaid tenant at a zero balance stores nothing more: uploads,
volume and file writes and tool outputs get 402 `INSUFFICIENT_CREDIT` (reads and deletes
work), since storage is charged daily and a spent balance cannot pay for more. A tenant
may store `AGENT_FREE_MAX_STORAGE_GB` (1) GB in all on free credit and
`AGENT_MAX_STORAGE_GB` (100) GB once it has bought credit, counted from the same tracked
totals as the storage charge (`storage_usage`: its file chunks, its live agents' logs and
its live volumes' trees, plus chunk bytes the node has not flushed yet). A write that
would pass the limit gets 507 `STORAGE_LIMIT` with `{limit, used}` in bytes. A
billing-admin operator sets another limit for a self-serve tenant with
`PUT /v1/tenants/{id}/limits` `{maxStorageGb}` (null returns to the plan's; other nodes
apply it within a minute); an admin tenant's is `maxStorageGb` in the tenants file, and
an unbilled tenant has none unless that sets one. The same call takes the tenant's
[rate limits](../reference/limits.md#rate-limits), `{agentCreatesPerMinute, runsPerMinute}`,
and its [codemode limits](../reference/limits.md#codemode-code-the-model-writes-and-execute),
`{codeCpuMs, codeMaxTimeoutMs, codeConcurrency}`, and its decision calls at once per node, `decisionConcurrency`, in place of its usage tier's (null returns to it). codemode
runs on V8 only: `codeEngine` is refused unless `null`, which clears one set before QuickJS was removed.

`GET /v1/billing` has the balance, this month by kind, recent entries and the
rates and `startingCredit: {status, amount, cardCheck?}` (the recorded award, not current
configuration); `GET /v1/billing/ledger?before=<id>` pages through the ledger; the console's
Billing page shows both. An operator of a tenant in `AGENT_BILLING_ADMINS` can
`POST /v1/billing/adjustments` `{tenant, amount (micro-USD), reason, idempotencyKey?}`.
The same operator can make a tenant without a sign-in: `POST /v1/tenants` `{id, tokenName?}`
returns `{tenant, token}`, a prepaid tenant like a new sign-up's (platform keys, free-credit
limits, no starting credit) with no GitHub or Google identity, and an API token for it, shown
once. To let someone sign in to the console as it, give it an email and password with
`PUT /v1/tenants/{id}/password` `{email, password}` (or `infra/tenant.sh set-password <tenant> <email>`), as
for the ChatGPT plugin's reviewers (see the plugin's README). Credit it with an adjustment. Ids of admin tenants,
existing tenants and deleted ones are refused (409). It is for test, review and demo accounts
(see `plugins/chatgpt/README.md`), deleted with `DELETE /v1/tenants/{id}` when done.

For a support exception to starting-credit eligibility, use
`POST /v1/billing/starting-credit/grant` with `{tenant, amountUsd, reason}` ($1–$100, whole cents)
as a billing-admin operator (not for a tenant that unlocked starting credit with a card check). It uses the signup award's identity-scoped key;
repeating the same award returns the earlier entry, while a different amount
returns 409. The reason stays in the private decision record, not the public
ledger. Ordinary adjustments are separate and must not be used for the initial
award. To correct an already-issued award, post only the difference through the
operator adjustment endpoint, with a unique correction idempotency key and an
auditable reason; do not delete or rewrite the original award.

Before deploying migration 031, set the existing signup eligibility policy in
deployment configuration: it no longer has a source-code default. Replace/drain
all older sign-in handlers during the rollout; old versions still re-evaluate
eligibility. Migration preserves recorded awards and gives existing unawarded
accounts no automatic catch-up grant. Their status is `not_granted`, without
guessing why the historical grant is absent. Decision records survive tenant
deletion to prevent a recreated identity from receiving another award.

**Buying credit.** `POST /v1/billing/checkout {amountUsd, requestId?}` ($5 to $1000, whole
cents) creates a Stripe Checkout session (mode `payment`) for the tenant's Stripe
customer, with a 5.5% processing fee as a line of its own ($10 of credit costs
$10.55), and returns its `url`; Stripe returns the buyer to
`/console/billing?checkout=success` (or `cancelled`). Stripe then calls
`POST /v1/billing/stripe/webhook`, authenticated by its `Stripe-Signature` (HMAC-SHA256
of `<t>.<payload>` under the endpoint's signing secret, at most five minutes old):

- `checkout.session.completed` or `checkout.session.async_payment_succeeded`, paid:
  the credit bought, not the fee, is added once per session;
- `charge.refunded`: credit is removed in proportion to the refunded share of the
  charge, once per refunded total;
- `charge.dispute.created`: a card dispute (chargeback) removes the disputed share of
  the purchase's credit (a `refund` entry keyed `dispute:<id>`), stops the tenant's
  runs with 402 until the dispute closes, and turns its auto top-up off, so credit
  bought with a stolen card cannot be spent or the card charged again;
- `charge.dispute.closed`: a dispute won (or an inquiry closed, or `prevented`)
  restores the credit (`dispute-reversed:<id>`); a lost one keeps the debit, so credit
  already spent leaves the balance negative. Either way runs may start again if the
  balance allows. A closed dispute never reopens, whatever order the events arrive
  in, and a dispute that arrives before its purchase is kept and applied with it.
  Each dispute is logged (`billing_dispute_opened`, `billing_dispute_closed`, or
  `billing_dispute_unmatched` for one with no purchase yet) for follow-up in Stripe.

Sessions and explicitly tagged charges from other products are acknowledged and
ignored. A refund with no known purchase is retained by charge/payment-intent ID,
amount, currency and cumulative refunded amount, without changing any balance.
When its purchase arrives, the purchase and all known refunds are appended in the
same transaction and move the balance together. This handles Stripe's
[out-of-order event delivery](https://docs.stripe.com/webhooks#event-ordering).
Older cumulative refund totals cannot reverse newer ones; a refund never removes
more credit than its purchase supplied. Refund records without a product tag are
kept because an older Checkout event can still arrive later.

New Checkouts create a paid invoice as well as a receipt. Before the Stripe call,
`billing_checkouts` stores the tenant, environment, customer, amount, fee, currency,
API version and complete request parameters. Supply a UUID `requestId` and reuse it
for retries of the same purchase; changing its amount returns 409. The console
keeps the same ID while retrying an amount in its open purchase dialog. Callers
that omit the ID create a fresh purchase on each request.

The saved parameters and Stripe idempotency key survive restarts and price changes.
An ambiguous Checkout create is never retried after 23 hours (Stripe can prune keys after 24
hours). It returns 409 and logs `billing_reconciliation_required`; reconcile the
existing object in Stripe before taking further action. A known session is
retrieved, not re-created. Fulfillment checks the recorded customer, environment,
currency, total and session/order IDs. Metadata cannot change the credit or tenant.
`invoice.paid` does not credit a second time; manual purchases are fulfilled only
from paid Checkout events. Purchase, early refunds and the order's paid marker
commit together.

Migration 036 records a cutover timestamp. **Drain older Checkout creators before
migrating, then replace all old billing webhook handlers before accepting new
purchases.** Only unregistered sessions created at or before cutover use legacy
metadata fulfillment. Historical sessions remain payable; new unregistered ones
are rejected. Test and live customers have separate durable rows. An abandoned Customer placeholder older than 23 hours gets a fresh, fenced creation key; an empty duplicate Customer cannot charge anyone. Existing
customers are adopted only after Stripe confirms their environment and the
product/tenant tags used by the previous integration.

`POST /v1/billing/portal {flow: "manage"}` opens Stripe's billing portal for an
existing customer. `flow: "payment_method"` creates the customer if needed and
opens Stripe's focused card-update flow, which sets the customer's default payment
method. Both use a fixed console return URL and accept no customer ID or caller
return URL. Saving a card does not enable auto top-up or authorize a charge.
`GET /v1/billing/payment-method` reads the default card from Stripe and returns only
brand, last four digits and expiry. No card number, fingerprint or payment-method
ID is exposed. OAuth agents cannot create Checkout or portal sessions.

Set `AGENT_STRIPE_PORTAL_CONFIGURATION` to a dedicated configuration with metadata
`purpose=agent-runtime-credit`, invoice history and payment-method updates enabled,
and subscription cancellation/updates disabled. The server verifies these settings
and the environment before opening the portal. The Billing page shows **Manage
billing** once the tenant has a Stripe customer and the portal is configured.
Portal customer emails are independent of the confirmed billing-alert recipients.

Setup: in Stripe's restricted-key Dashboard, set **Customers**, **Checkout
Sessions** and **Customer Portal** to **Write**. The Customer Portal permission
covers session creation and configuration reads. Invoice creation
must be enabled for these one-time purchases. Pin the webhook endpoint to
`2026-08-26.dahlia`, matching the request `Stripe-Version`, and subscribe to
`checkout.session.completed`, `checkout.session.async_payment_succeeded`,
`charge.refunded`, `charge.dispute.created` and `charge.dispute.closed` (and the
`invoice.*` events auto top-up uses). Keep the key and signing secret in `AGENT_STRIPE_SECRET_ARN`
(or the development environment variables). Use a separate Stripe sandbox for
integration validation before live rollout. The local suite uses an isolated
Postgres database and an HTTP Stripe fake; it does not verify account permissions,
portal branding, hosted pages, or live invoice generation.

Tax is not enabled by this change. Confirm applicable registrations and the tax
setup before adding Stripe Tax; turning on `automatic_tax` alone is insufficient.
See [Stripe Tax for Checkout](https://docs.stripe.com/tax/checkout).


## Balance notices and billing email

Migration 032 records `billing.balance.low` and `billing.balance.depleted` at the
balance-row update. The trigger writes the event, endpoint deliveries and selected
email deliveries in the same transaction. A failed outbox insert rolls the charge
back. Existing balances are not replayed by migration. At the default $2 threshold,
$2.00 is not low; a balance strictly below it is. Zero counts as depleted. A single
charge crossing both boundaries creates both webhook events and only the depleted
email. Purchases or adjustments that restore the balance re-arm later crossings.

`src/billing-alerts.ts` provides the recipient and email-outbox service. Each tenant
can have five addresses, each with separate low, depleted, top-up-problem and receipt
choices. Confirmation is required before billing mail; tokens expire after 24 hours
and resend invalidates the previous token. Only hashes are kept on recipient rows;
outbox tokens are sealed under `AGENT_SECRETS_KEY` and removed after sending.
Confirmation sends are limited across tenants and survive removing/re-adding an
address. Signed provider feedback suppresses addresses after permanent bounces or
complaints, including across tenants.

Recipient and preference mutations lock the balance row first, so they serialize
with ledger writes. Delivery claims re-check consent and suppression, have one-minute
leases, and require the lease to acknowledge/retry. Delivery is at least once: a
process can lose the acknowledgement after its provider accepts an email. A send
already in flight cannot be recalled when a recipient opts out. Consumers must
start sends within the lease and limit concurrency accordingly.

The console's **Billing → Alerts** editor manages the threshold and up to five
recipients. Recipient and checkbox changes save immediately; the threshold saves
on blur, Enter, or Done. Invalid thresholds keep the dialog open with an error.
These routes require an authenticated prepaid tenant. OAuth tokens with the MCP
agents scope cannot mutate billing settings or start a checkout:

| Route | Purpose |
| --- | --- |
| `GET /v1/billing/alerts` | Threshold, recipients and whether email sending is configured |
| `PUT /v1/billing/alerts` | Set `thresholdUsd` ($0.01–$500, whole cents) |
| `POST /v1/billing/alerts/recipients` | Add an `email`, with optional `events` choices |
| `PUT /v1/billing/alerts/recipients/{id}` | Replace all four `events` choices |
| `DELETE /v1/billing/alerts/recipients/{id}` | Remove a recipient and cancel queued mail |
| `POST /v1/billing/alerts/recipients/{id}/resend` | Send a new confirmation, subject to rate limits |

Confirmation links open `/console/billing/confirm` with the token in the URL
fragment, which is not sent in the page request. The page submits it in a JSON body
to `POST /v1/billing/alerts/confirmation/inspect` for a read-only preview. Only the
explicit **Confirm** button calls `POST /v1/billing/alerts/confirmation/confirm`.
Neither route requires sign-in or creates a session. Opening the link, including
an email scanner's GET, does not subscribe the address. Invalid, expired, removed
and suppressed recipients all receive the same unavailable state.

Every billing email also includes **Stop these alerts**, usable without an account.
Its landing page requires an explicit button press; it never unsubscribes on GET.
An independent random per-recipient token is hashed for lookup and encrypted for
reuse in future mail. Opt-out sets the recipient to `unsubscribed`, invalidates its
old confirmation, and cancels queued mail. Other accounts at the same address are
unaffected. Checkbox edits cannot restore consent: **Request confirmation** sends
a new confirmation link before alerts can resume. Removing and re-adding a row
also requires a new confirmation.

The emails carry `List-Unsubscribe` and `List-Unsubscribe-Post`. The public
`POST /v1/billing/alerts/one-click/{token}` accepts the RFC 8058
`List-Unsubscribe=One-Click` form in URL-encoded or multipart format, without
cookies or authentication, and returns 204 without redirects. The token in this
specific endpoint's URL only permits opt-out; omit/redact it in proxy access logs.
For email clients to offer their one-click action, verify that the sender's DKIM
signature covers both headers, as required by
[RFC 8058](https://www.rfc-editor.org/info/rfc8058/). Browser preview checks do not
verify a provider's delivered DKIM signature.

Confirming or enabling an alert while the balance is already low queues the current
state. Repeated off/on changes cannot send that same kind to the same recipient
more than once in 24 hours. Genuine later balance crossings are independent of
this current-state cooldown.

### Configuring delivery

Email is optional. Without `AGENT_BILLING_EMAIL_FROM`, no worker starts and adding
or resending recipients returns 503; balance events and threshold editing still
work. Mail uses confirmed recipients, a durable outbox, templates and one-click
unsubscribe controls, and goes through Amazon SES (camelRun's setup:
`infra/terraform/ses-mail.tf`, and [Account email](account-email.md#camelruns-mail-all-through-ses)).

Configure it with (`AGENT_BILLING_EMAIL_PROVIDER` may be omitted; `ses` is the only provider):

- `AGENT_BILLING_EMAIL_FROM`: a verified SES sender address.
- `AGENT_BILLING_EMAIL_NAME`: optional display name, default `camelRun Billing`.
  The sender address remains separate; feedback compares the address only.
- `AGENT_BILLING_EMAIL_CONFIGURATION_SET`: an SES configuration set that publishes
  bounce and complaint events to SNS.
- `AGENT_BILLING_EMAIL_SNS_TOPICS`: the comma-separated topic ARNs allowed to send
  feedback to `POST /v1/billing/email/feedback`.
- `AGENT_PUBLIC_URL`: the public HTTPS origin for console links and email images
  (HTTP is accepted only for local development).
- `AGENT_SECRETS_KEY` (or its Secrets Manager setting) and `AWS_REGION`; the runtime
  role must be allowed to call SES `SendEmail` for the configured sender.

Subscribe that HTTPS feedback URL to the configured SNS topics. The handler
validates SNS signatures and topic allowlisting, confirms matching signed
subscription requests, and correlates feedback with this product's delivery tags
and recipient. Transient bounces do not suppress the address. Configure the SES
event destination as described in [SES event publishing](https://docs.aws.amazon.com/ses/latest/dg/monitor-using-event-publishing.html).
Account mail and Get Help share the configuration set and topic; their events never suppress a billing contact.

The worker polls every five seconds, claims at most five deliveries, and sends
them concurrently with a 15-second request deadline and no SDK retries. The outbox
owns retries. Emails include recipient confirmation, low balance, out of credit,
automatic top-up problems and receipts. Mail is multipart HTML/text and uses public assets under
`/console/email/`. Its table layout and branding follow camelStream's existing
email design; the animated banner was rendered from the console's `DitherLiquid`.

## Automatic top-up

Migration 037 adds off-by-default automatic top-up. The worker starts only when
Stripe is configured. An authenticated prepaid account must save a quote and
explicitly accept its current version before any automatic purchase can be
reserved. Billing recipients are optional and do not gate activation.

- `POST /v1/billing/auto-topup/quote` takes `{thresholdUsd, amountUsd, monthlyLimitUsd}`.
  Threshold is $1–$500; credit uses the configured purchase bounds; the monthly
  limit includes the fee, must cover one purchase, and is capped at $100,000.
- `GET /v1/billing/auto-topup/quote?id=<uuid>` returns that saved draft, the current
  default card and a confirmation version. Omitting `id` retrieves the latest
  draft for the authenticated tenant. Drafts expire after 24 hours.
- `POST /v1/billing/auto-topup/enable` takes `{quoteId, version, consent:true}`.
  A changed default card, settings version, month, current reservations, usage of
  the cap, or immediate-charge condition requires reviewing a fresh preview.
  Acceptance, settings and an immediately due reservation commit together.
- `POST /v1/billing/auto-topup/disable` stops new reservations and cancels an
  unsubmitted reservation. Declined or missing-card attempts enter `cancelling`:
  the worker checks Stripe, voids the unpaid invoice, then releases the hold.
  A payment already settling is fulfilled if successful. Bank confirmation stays
  available for 24 hours from its first action-required observation, then the
  worker voids it if still unpaid and enters `paused_expired`. The pause persists
  until the customer accepts a fresh quote; the console’s Retry top-up action
  reviews current terms and authorizes a new invoice. A portal return alone
  never resumes it. The UI discloses that an in-progress payment may finish.
- `POST /v1/billing/auto-topup/retry` takes `{attemptId}` and retries a declined
  payment against the same invoice, using the current default card. It creates
  neither another invoice nor another cap reservation.
- `POST /v1/billing/auto-topup/refresh` wakes existing waiting work after a portal
  return. It does not retry a declined payment or grant new consent.
- `GET /v1/billing/auto-topup` returns settings, effective state, used and held
  amounts, reset time and any unresolved attempt. OAuth agents cannot mutate
  these endpoints.

Card setup uses `POST /v1/billing/portal` with
`{flow:"payment_method", resumeAutoTopup:true}`. Stripe returns to
`/console/billing?payment_method=updated&resume=auto-topup`. Reopen the saved quote,
show the current card and exact terms, and obtain consent; returning from Stripe
is never consent by itself. A card changed in the portal becomes the card for
future top-ups. The worker snapshots the selected card before each pay operation.

The monthly limit is **all-in automatic purchases initiated in the UTC month**,
including unresolved holds. Manual purchases do not count. Refunds do not reopen
the cap. At $20 credit plus a $1.10 fee, a $200 limit permits nine purchases
($189.90). One unresolved attempt per tenant/environment is enforced by a unique
index, even across month changes, preventing another charge while a prior result
is uncertain. Settings changes do not rewrite an existing attempt's quote.

Each durable attempt advances through invoice creation, the explicit credit and
fee items, finalization, default-card selection, payment, and observation. Each
mutation has its own stable Stripe idempotency key and saved step start time.
The worker claims one-minute leases, renews each ready step, and advances without
waiting for the next timer tick. Network calls stay outside database transactions.
Enabled tenant scans are claimed across nodes; healthy balances make no Stripe
requests. Migration 039 also checks the monthly cap before reading a card;
capped accounts skip scans until their UTC reset or newly consented terms. A
committed usage flush wakes eligible low-balance scanning. Waiting declined,
missing-card and bank-confirmation attempts are checked hourly; invoice webhooks,
explicit retry and authenticated portal returns can wake them sooner. Invoice `auto_advance` is false, pending items are excluded,
inherited discounts are cleared, automatic tax is disabled, and each line is attached to the
specific invoice. The worker owns retries; Stripe's automatic collection is not
used. Standalone invoice creation omits `default_tax_rates`: Stripe rejects an
empty string for that parameter. The ledger uses one purchase key per automatic attempt.

A paid invoice is not sufficient proof of payment: the worker retrieves its
Invoice Payment and expanded PaymentIntent and verifies the customer,
environment, currency, amount, paid allocation, successful status and amount
received. Fulfillment and any early refunds commit atomically with the paid
attempt marker and receipt event. Out-of-band, altered, split or otherwise
unrecognized payments go to `reconcile`; they do not grant credit automatically.

States are `off`, `on`, `processing`, `cancelling`, `action_required`, `paused_declined`,
`paused_no_card`, `paused_expired`, `limit_reached`, and `reconcile`. Missing cards resume when a
new default exists; declined cards require an explicit retry. Bank confirmation
uses the hosted invoice URL. Expiry cancellation persists its reason before
calling Stripe and pauses settings atomically with releasing the verified void
hold. A settling payment retains the hold and is fulfilled if successful.
An ambiguous create/item/pay past 23 hours retains
its hold and emits `billing_reconciliation_required`; a known successful invoice
can still be reconciled without another charge. Operators must inspect the Stripe
invoice and the saved attempt before resolving these cases.

Route `billing_reconciliation_required` logs to the operations pager. The customer
email explains the temporary pause and offers manual credit; it does not ask the
customer to reconcile records. Operator procedure: disable auto top-up, identify
its saved attempt/customer/environment and inspect the invoice plus all invoice
payments in Stripe. A fully verified paid invoice can be requeued at `observe`
with a cleared lease; fulfillment is idempotent. A confirmed unpaid invoice must
be voided before marking its attempt cancelled and releasing the reservation.
Never clear a hold merely because an HTTP response timed out, and never manually
insert another purchase for the same PaymentIntent. Multiple allocations,
out-of-band payments, or an unknown create require investigation before any
state change. Keep the original attempt, Stripe IDs and an incident record.
No pager destination or production routing is configured by this change.

Subscribe the existing signed Stripe endpoint to `invoice.paid`,
`invoice.payment_failed`, `invoice.payment_action_required`, and `invoice.voided`
as well as the existing Checkout/refund events. Invoice events wake observation;
periodic polling recovers missed or reordered events. For automatic top-up,
add these Dashboard permissions to the restricted key:

| Resource | Permission |
| --- | --- |
| Invoices | Write |
| Payment Intents | Read |
| Payment Methods | Read |

Invoices includes invoice-item creation, finalization, payment, voiding and
Invoice Payment reads. All other resources and Connect permissions can remain
None. These six combined scopes passed test-mode acceptance on
`2026-08-26.dahlia`: Checkout creation/retrieval, both portal flows, automatic
refill and invoice reconciliation, including recovery without webhook forwarding.
Verify the deployed key and hosted flows in the intended Stripe environment
before live rollout; this check did not provision production credentials.

Events `billing.topup.receipt`, `.declined`, `.action_required`, `.no_card`,
`.limit`, and `.reconcile` feed the existing signed webhook and email outboxes.
Receipts follow the recipient's receipts preference; all other top-up events use
the problems preference. Resolved and superseded payment warnings are checked
again before sending. Hosted invoice URLs are stored for Activity links; the
console does not have to retrieve invoices. Stripe owns the actual invoice and
card forms. Taxes remain disabled pending applicable registrations and a separate
tax configuration decision.
