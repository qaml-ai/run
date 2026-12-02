# camelRun v2 API & WebSocket Protocol (`worker` <-> `sdk`)

Clean-slate v2 HTTP + WebSocket protocol served by the Cloudflare Worker (`Hono`) at `/v2/*`.

---

## 1. Authentication

- **Tenant API Key**: `Authorization: Bearer cr_live_<tenantId>.<id>_<secret>` (routed directly to `TenantDO(tenantId)`, hashed with SHA-256 in DO SQLite `api_keys`). Grants full tenant management + agent execution.
- **Agent Scoped Token**: `Authorization: Bearer agt_tok_<tenantId>.<agentId>.<secret>` (routed directly to `TenantDO` / `AgentDO`, hashed in `agents_index`). Grants running/streaming/answering inputs on that single agent only (`DELETE` and config escalations return `403`).
- **Bootstrap / Admin (`X-Admin-Key: <ADMIN_SECRET>`)**: `POST /v2/tenants` initializes a new `TenantDO`, initial credit grant, and first API key.

Standard error envelope:
```json
{ "error": { "code": "...", "message": "..." } }
```

---

## 2. Core Endpoints

### Tenants, Keys, Providers, Billing & Definitions
- `POST /v2/tenants` (admin): `{ name, initialCreditsUsd?: number }` -> `{ tenantId, name, apiKey, balanceUsd }`
- `GET /v2/me`: `{ tenantId, name, balanceUsd, tier, busyAgents: { active, limit }, starterCreditUsd, starterCreditModel, defaultModel, accountDefaultModel, platformDefaultModel }`.
  `defaultModel` is what an agent that follows the default runs on now (V2-L15): the account default, else the
  starter credit's model while the account has only starter credit, else the platform default. `accountDefaultModel`
  is the account default as set (`null` when none), `platformDefaultModel` the platform's.
- `GET /v2/settings` (scope `tenant:read`) / `PATCH /v2/settings` (full access): account settings, OAuth refused as on
  `/v2/me`. Today one: the account default model (V2-L15).
  ```json
  { "defaultModel": "anthropic/claude-sonnet-5-5", "platformDefaultModel": "azure/gpt-6.1-terra",
    "effectiveDefaultModel": "anthropic/claude-sonnet-5-5", "defaultModelAvailable": true,
    "agents": { "followDefault": 12, "ownModel": 430, "ownModelInKeySet": 3 } }
  ```
  `defaultModel: null` follows the platform default, or, while the account has only starter credit, the model that
  credit pays for (`starterCreditModel` is set then). `agents` counts every agent of the account: those that follow
  the default, those with a model of their own, and how many of those use a model key set. `PATCH` takes `{ "defaultModel": "<model id>" | null }`; a field
  left out is unchanged. The id must be in `GET /v2/models` and available to the account itself (a key in a model key
  set does not count); `camelrun/fast` and `camelrun/strong` work, `camelrun/default` does not (use `null`). Errors:
  `400 invalid_request`, `400 model_not_found`, `400 model_unavailable` (with `unavailableReason`, as in
  `GET /v2/models`), `400 model_retired` (a model its provider retired; `replacement` names the model to use, which is
  never used for you), `503 settings_unavailable` while the account's runtime is still updating after a deploy. When the
  default stops working later (its key removed, the model retired), `GET` says so with `defaultModelAvailable: false`
  and `defaultModelUnavailableReason`, and runs on it fail with their usual code; nothing falls back to another model.
  On an account with only starter credit, a default that credit doesn't pay for (and no key of the account's own for
  its provider) is `defaultModelUnavailableReason: "starter_credit_only"`; `PATCH` still accepts it.
  The default applies to agents that follow it and to `POST /v2/runs` and `POST /v2/runs/text` without a `model`; not
  to `/v2/decisions`, which keeps its own default.
- `POST /v2/tokens` / `GET /v2/tokens` / `DELETE /v2/tokens/:id`
- `PUT /v2/providers/:provider`: `{ apiKey, baseUrl?: string }`. Provider secrets are sealed with AES-GCM using `VAULT_SECRET` and stored in TenantDO SQLite.
  - `PUT /v2/providers/exa` / `brave` / `parallel` (or `/v2/key-scopes/:scope/providers/...`): the account's own key
    (or `headers`, and an optional https `baseUrl` of its own) for that `web_search` provider. A search on it uses
    that record only, never the platform's key, and costs nothing. An agent with a key scope uses the scope's record
    and, without one, fails with `search_provider_key_missing`; an agent without a key scope and with no record uses
    the platform's key at the platform price. Cloudflare's providers (`cloudflare-*`) always run on camelRun's account.
  - `PUT /v2/providers/cdp` (or `/v2/key-scopes/:scope/providers/cdp`): the account's own browser, for agents with
    `browser: { provider: "cdp" }`. `baseUrl` is its DevTools WebSocket URL (`wss://…/devtools/browser`, a public
    host); `apiKey`, when given, replaces `{apiKey}` in that URL (`wss://connect.steel.dev?apiKey={apiKey}`) or is
    sent as `Authorization: Bearer`; `headers` go on the WebSocket upgrade. Keep tokens in `apiKey` or `headers`
    (sealed), not in `baseUrl` (listed by `GET /v2/providers`).
  - `PUT /v2/providers/browser-credential-<name>` (or under a key scope): cookies or headers for one exact origin,
    applied by the browser sessions of agents whose `browser.credentials` names `<name>`. `baseUrl` is the exact origin
    (`https://app.example.com`, no path); `headers` are added to requests to that origin only (and removed from any
    other request, so a redirect off the origin loses them); `apiKey` holds cookies as a `Cookie` header value
    (`a=1; b=2`), set as host-only httpOnly cookies. Sealed like every record; the model never sees the values.
- `GET /v2/billing`: `{ balanceUsd, monthlyCapUsd, monthSpendUsd, starterCreditUsd, starterCreditModel, defaultModel, infraCreditUsd?, usage: [...], recent: [...], nextCursor?, monthlyCapControl?, autoTopUp? }`
  - `recent` is one page of the credit ledger, newest first in the order entries were recorded (V2-L18): `{ id,
    refId, amountUsd, kind, note, createdAt, agentId?, agentKey? }`, `kind` one of `usage`, `topup`, `purchase`,
    `grant`, `refund`. `?limit=` sets the page size (1–200, default 50). `nextCursor` is opaque: pass it back as
    `?cursor=` for the next page; `null` means there is no more. An entry recorded while you page lands on a new first
    page, so a cursor never repeats or skips one. A bad `limit` is `400 invalid_request`; an empty or altered
    `cursor` is `400 invalid_cursor`. Hosted MCP `get_billing` takes the same `limit` and `cursor` and returns the same ledger page. With the flag off, only the billing GET adds the two controls.
  - A `usage` entry charged to an agent has `agentId` and `agentKey`, the agent's key now (`null` once it is deleted):
    its model calls, workflow VMs, web searches, browser time, compaction, dreaming and voice calls, past entries
    included. When the response has `nextCursor` (a string or `null`), an entry without `agentId` has no agent on
    record: one-off runs, decisions, media, a charge an operator settled by hand, and every funding entry.
  - For up to a day after a deploy, an account whose data still runs older code answers without `nextCursor` and
    without agent fields: up to `limit` of its newest 50 entries, by `createdAt`. Treat a missing `nextCursor` as
    "unknown", not as "no more", and the agent as unknown on every entry. A `cursor` on such an account is
    `503 billing_paging_unavailable`; retry later.
  - Billing control times are Unix milliseconds unless specified.
  - `monthlyCapControl` has `selfServe`, `minUsd: 1`, `maxUsd: 10000` and `lastChange` (null or
    `{ at, by: "console" | "api_key" | "support", keyPrefix? }`). Internal and reserve accounts have managed caps.
  - `autoTopUp` has `available`, `enabled`, `status` (off, on, charging, capped or paused), and
    `thresholdUsd`, `amountUsd` and `chargeUsd` (null before configuration). The charge includes the 5.5% fee.
    `card` is null or `{ brand, last4, expMonth, expYear }`. `remainingThisMonth: { topUps, chargeUsd }`
    gives the maximum additional automatic purchases and their total price. `monthCreditUsd` counts credit, excluding fees,
    for receipts this UTC month and all outstanding attempts, including those awaiting review.
    In a calendar month (UTC), auto top-up adds at most your monthly cap in credit, plus the 5.5% fee on each top-up. A top-up counts in the month its credit lands, and one still in progress counts against the current month. It charges only while the cap leaves spend room that your credit doesn't cover. Lowering the cap never takes back what already happened: credit already added this month stays, and a charge Stripe has already accepted still lands. Either can leave the month above the lower cap; auto top-up then charges nothing more this month.
    Each additional purchase must fit in full.
  - While charging, `charging: { amountUsd, chargeUsd, since, sentToStripe }`. `sentToStripe` is true once the first request has been claimed for dispatch. After a charge,
    `lastCharge: { at, amountUsd, chargeUsd, status: "succeeded" | "failed" }`. While paused, `pausedAt` and
    `pausedReason` (card_declined, insufficient_funds, authentication_required, card_expired, card_missing,
    needs_review or no_cap). When a system action or API key turned it off, `offAt` and `offReason`
    (card_removed, refund, dispute, api_key or support).
- `PATCH /v2/billing` (billing:write) takes `{ monthlyCapUsd?, autoTopUp?: { enabled?, thresholdUsd?, amountUsd? }, confirm? }`
  and returns both controls. Supply at least one change. Use whole dollars, $1–$10,000 for the cap, $1–$1,000 for
  the threshold and $5–$1,000 for credit per purchase. Turning on for the first time needs a saved card and both amounts.
  The effective pair must satisfy `amountUsd ≥ thresholdUsd` (`400 invalid_request`).
  Saving settings or enabling with an amount above the positive cap returns `409 amount_above_monthly_cap`.
  The comparison uses the cap requested in the same PATCH, if supplied. The cap can still be lowered on its own.
  Raises, enabling and resuming require the account's console sign-in key. Other billing:write keys may lower or turn off. Setting a positive cap on an unlimited account is a lower. If the cap was removed while auto top-up was enabled, later billing-key edits leave charging paused, including after a review is resolved.
  OAuth and agent tokens cannot use billing controls. If the console directory is unavailable, cap lowers, disabling
  and card removal use the authenticated API-key actor. A change requiring console sign-in returns
  `503 billing_settings_unavailable` until the directory can verify the key.
  - `409 confirmation_required` includes `effect` beside `error`. Its `message` describes the change.
    `monthlyCap?: { fromUsd, toUsd, direction, monthSpendUsd, trailingDailyUsd, roomUsd, blocksNow, blocksInDays, resetsAt }`
    describes a raise or lower and the next reset (ISO UTC). `autoTopUp?: { maxChargeUsd, maxTopUps }` gives the
    maximum remaining after a raise. When the change would queue a purchase now and there is no open attempt for the same amount, `effect.chargesNow: { topUps, chargeUsd, creditUsd }`
    quotes the total credit added and total charged, including fees. `effect.chargesNowUsd` equals `chargeUsd`. The amount must be at least the threshold, so one fall below the threshold makes one charge. Another follows only if credit is still below the threshold when the first lands, which means spending took credit more than (amount − threshold) below $0: in one settlement, or while the charge was in flight. The monthly cap bounds every charge. Enabling, resuming, raising the threshold above the
    balance or restoring cap headroom can start a chain. A console PATCH with a positive resulting cap clears the cap-removal pause once any required confirmation is supplied.
    On a lower, `effect.monthCreditUsd` gives the same monthly automatic credit as GET. A lower while a charge is with Stripe needs confirmation. `effect.inProgressTopUp: { amountUsd, chargeUsd }` gives that attempt’s amounts.
    The preview includes credit from top-ups already sent to Stripe. With an open card-saving checkout, it quotes the charge that could follow unpaid expiry. A new or larger follow-up charge needs confirmation.
    Send the same patch with `confirm: true` to apply it against current spend.
  - A card paused for authentication, expiry or a missing card requires cardholder action, including after disabling and re-enabling. PATCH returns `409 card_action_required`: "Confirm this card or save a new one before turning auto top-up back on (Settings › Billing in the console)."
  - Errors include `400 invalid_request`, `400 cap_above_self_serve_max`, `403 console_required`,
    `409 cap_managed_by_camelrun`, `409 card_required`, `409 monthly_cap_required` and `409 auto_top_up_unavailable`.
- `POST /v2/billing/card` (console sign-in, billing:write) takes `{ autoTopUp?: { thresholdUsd?, amountUsd? }, confirm? }`
  and returns `{ url }` after recording the Stripe Checkout session. The session expires after one hour. Saving applies the order's settings unless a later edit changes the effective settings or explicitly disables auto top-up.
  If more than one card setup is open, only the one started last can save a card. A partial edit uses the saved value for the other amount. When saving would charge immediately, including a
  card-only replacement that resumes stored settings, the route returns the same `409 confirmation_required` and effect as PATCH.
  Send `confirm: true` to proceed. The same `409 amount_above_monthly_cap` rule applies to setup settings.
  Confirmation covers a charge the request itself causes. If credit falls below the threshold while Stripe's page is open, the top-up that follows is auto top-up working as set.
- `POST /v2/billing/card/sync` (billing:write) takes `{ session }` on return from Stripe and returns both controls.
  A purchase with `saveCard: true` returns the browser to the billing URL with
  `?checkout=success&card=saved&session={CHECKOUT_SESSION_ID}`. Sync saves the card. Only a verified paid webhook
  credits the purchase. Starting a payment that saves a card pauses automatic charges until both the credit and
  the card order's outcome are recorded, or the Stripe checkout expires unpaid (after an hour).
  Only a card order started after the latest failure on that card’s fingerprint can clear a card pause or enable charging. Recovery takes effect after the last hold ends.
  A completed setup or paid checkout with a missing card fingerprint or an unattached method ends with `409 card_not_saveable` on sync. For a paid checkout, the receipt releases its hold. The saved card and any card pause stay in place.
  The completion webhook also records the session. Errors include `404 card_session_not_found`,
  `409 card_session_incomplete`, `409 card_setup_superseded` and `409 card_disputed`. A disputed fingerprint makes the order ineligible even
  with a new payment-method ID. A superseded setup detaches its attached method when it differs from the saved one. The webhook acknowledges the refusal and the payment method is detached.
- `DELETE /v2/billing/card` (billing:write) removes the card, turns auto top-up off and returns both controls.
  An account without a saved card gets `404 card_not_found`.
- Card setup, sync, saving a card with a purchase and enabling auto top-up require `STRIPE_AUTO_TOP_UP=on`.
  With the gate off, the card routes and auto top-up PATCH return 404. New purchases ignore `saveCard`. Reusing a card-saving purchase request ID returns `409 checkout_conflict`. Self-serve cap changes still work.
  Each TenantDO reads the gate from its own code version, so a gate deploy can take up to 24 hours to stop new charges.
  With the gate off, alarms still reconcile earlier attempts by reading Stripe. During rollback to a Worker without
  PATCH, customers cannot turn auto top-up off. For an immediate emergency stop, remove PaymentIntents write access
  from the restricted key in the Stripe Dashboard. New charges fail as API errors. Attempts retry and persistent
  reconciliation errors go to review. Remove write access before rollback.
  After rolling forward, resend the `charge.refunded`, `refund.updated` and `charge.dispute.*` events from the rollback window before giving the key PaymentIntents (write) again.
  The old Worker acknowledges opened disputes without acting. A rolled-back billing object can record a reversal without stopping auto top-up.
  During a deferred runtime update (up to 24 hours), GET omits both controls on old accounts, and the new writes
  return `503 billing_settings_unavailable` before contacting Stripe. Old Workers still credit automatic payments
  by PaymentIntent. If an old Worker acknowledges a setup completion, the billing alarm retrieves the session at expiry and saves the card. Return-page sync can save it sooner.
- `GET /v2/admin/ops/account` includes `autoTopUp` after the tenant updates. An operator can send
  `autoTopUp: false` with the tenant ID and reason to `PATCH /v2/admin/ops/account`. The audit records the operator.
- An opened or lost dispute on any purchase forgets the saved card for that Stripe mode and turns auto top-up off
  with `offReason: "dispute"`. With the flag on, the webhook records the disputed purchase. If the account has ever started saving a card, fingerprint lookup failures return 502 after stopping charges. Other accounts resolve the fingerprint before their first card order. An unavailable lookup then returns `503 stripe_unavailable`.
  The disputed charge supplies the card fingerprint. If the charge has no fingerprint, card-saving orders return `409 dispute_unresolved` with the message "A payment dispute on this account needs camelRun support before a card can be saved: email support@camelai.com."
  Each dispute stops auto top-up once. A lost dispute debits verified USD principal. An unverified foreign loss goes to ops for reconciliation. A verified debit stored before its purchase applies in the receipt transaction even if the flag has since been turned off. Redelivery removes an active card with the disputed fingerprint. A replacement must have a different fingerprint.
- An ambiguous create or reconfirm blocks replacement attempts. Stripe retries use the same card and idempotency key. Each retry must fit the current amount and monthly cap,
  and credit must still be below the current threshold. While ineligible or after 22 hours, the alarm retrieves the known PaymentIntent or lists
  the customer's PaymentIntents and matches `metadata.order`. Restoring eligibility before 22 hours permits same-key retries.
  At 23 hours an unknown outcome enters `needs_review`. Empty or failed lookups keep the reservation, and polling continues. An unsent attempt can be cancelled immediately.
- `POST /v2/admin/ops/auto-top-up/disputes/backfill` (admin) takes `{ reason, cursor? }` and the operator’s `X-Ops-Viewer` header.
  Each call scans one page of up to eight disputes across all creation dates. Won and warning-closed disputes are skipped.
  The response contains `{ scanned, recorded, alreadyRecorded, skipped, nextCursor }`. Each newly recorded dispute is audited. A lost dispute uses the same verified debit or mismatch handling as its close webhook. Replaying either source debits the purchase once.
- `POST /v2/admin/ops/auto-top-up/rearm` (admin) takes the same body and header and checks up to 20 tenants per call.
  It returns `{ scanned, rearmed, unchanged, failed, nextCursor }`. If the registry still runs code without paged reads, rearm returns `503 billing_settings_unavailable`. For either sweep, pass `nextCursor` as `cursor` until the response returns null.
- `POST /v2/admin/ops/auto-top-up/resolve` (admin) takes `{ tenantId, attemptId, reason, outcome?: "not_created" }` and the operator's
  `X-Ops-Viewer` header. It credits a succeeded match once. At 23 hours, a processing intent or one awaiting capture pauses for review
  and alerts ops once. Polling continues until settlement. Processing returns `409 auto_top_up_attempt_processing`.
  A recorded decline closes as failed with its card pause and a best-effort cancellation.
  A lookup returning `requires_action` records the authentication pause and cancels best effort.
  For `requires_capture`, `requires_payment_method` without a decline or `requires_confirmation`,
  it requests cancellation and closes the attempt as failed only after Stripe confirms `canceled`. An already canceled
  intent closes immediately. A cancellation failure returns 502 and leaves the pause in place. For an explicit `not_created` outcome, an empty lookup before
  the later of creation + 23 hours and the last create request + 30 minutes returns `409 auto_top_up_attempt_too_new` with the ISO retry time. A later empty lookup cancels
  the attempt only with that explicit outcome. Otherwise the attempt stays in review. A matching PaymentIntent always wins. Resolution clears the review pause and
  audits `auto_top_up_resolve`. The response includes `result: { attemptId, status, paymentIntent }`. A terminal
  attempt returns its recorded outcome. An open attempt returns `409 attempt_open`. An unknown ID returns
  `404 attempt_not_found`.
- `GET /v2/usage?days=30` (scope `billing:read`): `{ days: [{ day, model, kind, cost, platformCost, responses, input,
  output, vmMs, agentMs }] }`, one row per UTC day and model over 1–365 days.
  - `&by=agent` (with `&limit=`, 1–1000, default 100) also returns spend by agent (V2-L13): `agents`, the top `limit`
    by spend, each `{ agentId, agentKey, deleted, cost, responses, input, output, vmMs, agentMs, models: [{ model,
    kind, ... }] }`; `otherAgents`, the rest summed with their `count` (or `null`); `unattributed`, spend with no agent
    (one-off runs, decisions, images, transcriptions, and everything before the split started); and
    `attributedSince`, the UTC day the account started splitting spend by agent. Nothing before that day is split, and
    there is no backfill. `agents`, `otherAgents` and `unattributed` add up to the `days` total, read in the same call.
  - `&agent=<idOrKey>` returns only that agent's `days` rows, in the same shape. A deleted agent's `agt_` id still
    works. `by` and `agent` together are `400 invalid_request`. It reads only that agent's rows (an index on agent and
    day, V2-L17), so calling it on every agent page view is cheap. For up to a day after the V2-L17 release, an
    account whose data hasn't picked it up reads every agent's rows for those days instead, with the same answer.
  - For up to a day after a deploy, an account whose data still runs older code answers both with
    `503 usage_by_agent_unavailable`. Without `by` or `agent` the response is exactly as before.
- `POST /v2/billing/credits` (admin/topup): `{ amountUsd, refId, note? }` -> `{ balanceUsd }`
- `POST /v2/billing/checkout` (tenant authentication): `{ amountUsd, requestId?, saveCard?: boolean, confirm?: boolean }` -> `{ url, amountUsd, feeUsd, totalUsd }`. `saveCard: false` and omitting the field both make a plain purchase. With console sign-in and the flag on, `saveCard: true` also saves the card for future off-session payments. Buys $5–$1,000 in whole cents, plus a 5.5% fee rounded to cents. Redirect to Stripe's returned Checkout URL; only the paid webhook adds credit.
  When a card-saving payment would trigger an automatic charge, Checkout returns `409 confirmation_required` with the projected credit and charge.
  Send `confirm: true` to create the order. A retry of the same order uses its original confirmation.
- `POST /v2/billing/stripe/webhook` (Stripe signature authentication): receives paid Checkout/PaymentIntent events, card setup, refunds and disputes. A new dispute turns auto top-up off. Losing a dispute reverses credit. Purchase credit is idempotent by PaymentIntent. See [v2 billing setup](../../docs/operations/billing.md#v2-credit-purchases) for secrets and event subscriptions.
- `PUT /v2/definitions/:slug` / `GET /v2/definitions` / `GET /v2/definitions/:slug` / `DELETE /v2/definitions/:slug`
  - MCP server and webhook tool `headers` are write-only, as on agents. Reads and the `PUT` echo return each header
    value as `***`, mask credential-looking URL parts (`?api_key=***`, userinfo) and secret-named fields.
  - A `PUT` may send a `***` back: it keeps the saved value at the same place in the server or tool with the same
    `name`, as long as its URL stays on the saved URL's host (scheme, host and port), and a URL equal to the masked
    saved URL keeps the saved URL. So read, edit, write keeps credentials, and a saved value is never sent to another
    host. `?secretsFrom=<slug>` fills placeholders the definition itself can't from another definition of the account
    (a copy saved under a new slug), under the same rules. A `***` with nothing to keep (a new or renamed item, a new
    host, a name used twice, or a value that was itself saved as `***`) is `400 redacted_value_unmatched`, and nothing
    is saved. When a placeholder needs it, a `secretsFrom` that names no definition is `404 definition_not_found`.
  - A definition's `builtinTools`, `approvalRequired`, `network`, `workspace` and `sandbox` apply to every agent made
    from it: by `PUT /v2/agents/:key` with `definition`, by a channel (with the channel's `agentConfig` over them) and
    by the Hosted MCP `upsert_agent`. A field the request or channel sets wins, `null` and an empty list included. A
    `sandbox` where environments can't be built is `501 environment_unsupported`, as in the request.

### Domain Skills (`/v2/skills`)
Tenant-scoped progressive-disclosure skills stored in `TenantDO` SQLite. Slugs follow `^[a-z0-9][a-z0-9/_-]{0,127}$` (supports flat slugs like `sql-storage` and slash-namespaced slugs like `camel-bots/sql-storage`; no `..`, no leading/trailing `/`). Each skill is capped at 512 KiB total across `markdown` (`SKILL.md`) and up to 50 relative reference files in `files`.
- `PUT /v2/skills/:slug` (upsert; supports slash-namespaced slugs like `PUT /v2/skills/camel-bots/sql-storage`):
  ```json
  {
    "name": "optional-override (else YAML frontmatter name or slug leaf)",
    "description": "optional-override (required from body or SKILL.md YAML frontmatter)",
    "tags": ["optional", "tags"],
    "markdown": "---\nname: sql-storage\ndescription: SQL storage rules\ntags: [storage, sql]\n---\n\n# SQL Storage\n...",
    "files": {
      "references/sdk.d.ts": "export interface SqlStorage { ... }"
    }
  }
  ```
  Computes a canonical SHA-256 `contentHash` and increments `version` only when content changes (idempotent when unchanged). Returns `{ slug, name, description, tags, version, contentHash, files: string[], createdAt, updatedAt }`.
- `GET /v2/skills?prefix=&tag=`: lists metadata summaries deterministically sorted by `slug`.
- `GET /v2/skills/:slug`: returns full skill `{ slug, name, description, tags, version, contentHash, markdown, files: Record<string, string>, createdAt, updatedAt }` (`404 skill_not_found` if missing).
- `DELETE /v2/skills/:slug`: deletes a skill and returns `{ ok: true, deleted: boolean }`.

### Repos (`/v2/repos`)
- `POST /v2/repos`: `{ name? }` -> `{ repoId, lineage, defaultRef: "refs/heads/main", commit }`
- `GET /v2/repos` / `GET /v2/repos/:repoId` / `DELETE /v2/repos/:repoId`
- `GET /v2/repos/:repoId/files?at=&path=` / `POST /v2/repos/:repoId/write` / `GET /v2/repos/:repoId/ls` / `POST /v2/repos/:repoId/grep` / `POST /v2/repos/:repoId/restore` / `GET /v2/repos/:repoId/history`

### Durable Keyed Agents (`/v2/agents`)
Any `openrouter/<id>` model can be named, including ids not in `GET /v2/models`. Platform-credit runs bill the cost
OpenRouter reports for the call, else tokens at OpenRouter's published price (cached 6h, stale copy served if the
refresh fails). With no known price the run fails with `400 model_price_unknown`; BYOK runs are unaffected.
While an earlier call's cost on such a model could not be read from OpenRouter, a platform-credit run on it (started,
queued or scheduled) fails with `model_cost_unresolved` before any provider call, as `POST /v2/runs` does; runs on the
tenant's own key go ahead. A run keeps the payer it started with: a run that waited for an answer or recovered after a
restart finishes on platform credentials if it started on them, even when the tenant added its own key meanwhile (the
next run uses that key). Usage the provider reports on a response it then fails (Azure's `content_filter`) is billed,
in agent runs, `POST /v2/runs` and `POST /v2/decisions` alike; on the tenant's key the platform model charge is $0.

- `PUT /v2/agents/:key` (`upsert`):
  ```json
  {
    "model": "openrouter/meta/muse-ember",
    "instructions": "Be concise.",
    "definition": "optional-slug",
    "tools": [{ "name": "lookupOrder", "description": "...", "parameters": { "type": "object", ... }, "url": "optional-webhook-url", "requiresApproval": false }],
    "mcpServers": [{ "name": "docs", "url": "https://..." }],
    "builtins": ["files", "bash", "codemode", "delegate", "workflows", "web_search", "web_fetch", "human", "skills"],
    "skills": ["camel-bots/*", "custom-skill"],
    "queue": { "mode": "each | batch", "windowMs": 0 },
    "repoId": "optional-repo-id",
    "branch": "refs/heads/main",
    "spendLimitUsd": 10,
    "idleTtlSeconds": 86400,
    "dreaming": { "enabled": false, "idleSeconds": 3600 }
  }
  ```
  Returns `{ id, key, agentToken, repoId, branch, model, effectiveModel, created: boolean }`.
  - `model` names the agent's model. Without one (and without a definition that names one), or with
    `camelrun/default`, the agent stores `camelrun/default` and follows the account default (`PATCH /v2/settings`),
    then the platform default (V2-L15). `effectiveModel` is the concrete model it runs on now. A change of the default
    applies from each following agent's next run; a run under way or paused for input keeps its model. An agent made
    before the account default existed keeps the model it stored; `PATCH /v2/agents/:idOrKey/model` with
    `{ "model": "camelrun/default", "expectedModel": "<its model>" }` makes it follow the default. An agent with a key
    scope follows only if its scope holds a key for the default's provider (a scope never falls back to the account's
    or camelRun's keys): otherwise `409 model_unavailable` with `unavailableReason: "no_tenant_key"`. The change is
    stored at once and applies from the agent's next run.
  - `idleTtlSeconds` (agents and definitions) is accepted and stored for compatibility with v1 clients, and has no
    effect: v2 never expires or deletes an idle agent. An idle agent costs nothing: its Durable Object hibernates, and
    its workspace container stops after `CAMELFS_VM_IDLE_TIMEOUT_S` (60 seconds by default).
  - `browser: { provider: "cloudflare", engine?: "kitesurf" | "chromium" } | { provider: "cdp" }` (or `null` to
    clear) says where the `browser_*` tools run. The default is Cloudflare Browser Run with Kitesurf (a deployment
    can change its default with `BROWSER_DEFAULT_ENGINE`; production sets `kitesurf`); `engine` sets this agent's default, and a tool call's
    own `engine` beats both. `cdp` uses the account's (or the run's key scope's) `cdp` provider record: the tenant
    pays its browser vendor and camelRun bills no browser time. Without that record the tools fail with
    `browser_provider_not_configured`; a failing tenant browser never falls back to Browser Run. Each result says
    which `provider` and `engine` answered. A definition can set it too. Interactive sessions (`browser_open` and the
    rest, see `docs/guides/browser.md`) take four more fields: `evaluate` (allow `browser_evaluate`; default off on
    Browser Run, on for `cdp`), `credentials` (names of `browser-credential-<name>` records to apply), `maxSessions`
    (open at once, 1-10, default 3) and `idleTimeoutSeconds` (30-1200, default 300). Every session also closes 4 hours
    after it opened; the next call on it is `410 browser_session_expired`. An account may hold 20 open Chromium
    sessions across its agents (per account: `browserSessionLimit`); past it `browser_open` is `429
    browser_session_limit`, naming the limit. A session's engine is fixed when it
    opens; what Kitesurf cannot do is `browser_engine_unsupported`, never a switch to Chromium. Kitesurf sessions need
    the deployment's `BROWSER_RUN_ACCOUNT_ID` and secret `BROWSER_RUN_API_TOKEN`.
  - `workspace: { readOnly?: boolean, readOnlyPaths?: string[] }` (or `null` to make it writable again) makes the
    agent's `/workspace` read-only, enforced by the sandbox's mounts rather than by tool selection, so it holds for
    `bash` and everything a command runs (`git`, compilers, `python`, a remount attempt). `readOnly: true`: nothing
    can change the workspace, it is never checkpointed and no command produces a commit. `readOnlyPaths` (at most
    16, workspace-relative, e.g. `["ref", "vendor/lib"]`): only those subtrees are read-only, the rest is
    writable and committed as usual; a missing path is an empty read-only directory. Writes fail in `bash` with
    `EROFS` (`Read-only file system`) and from the file tools (`write`, `edit`, `delete_file`, `render_image`,
    screenshots; `repo_restore` and `repo_checkpoint` under any read-only policy) with `workspace_read_only`.
    `/tmp` stays writable and container-local, and with `readOnly` `$HOME` is a scratch directory beside the
    workspace; neither is ever persisted. A changed policy takes effect at the next command: the VM is replaced, never
    reused. Only the Cloudflare Containers backend mounts read-only workspaces; an external `CAMELFS_URL` backend fails
    the command with `501 workspace_read_only_unsupported`. The owner's own repo API (`/v2/repos/:id/write`) is
    unaffected, except for a write that names the agent as its `holder`. Writes that do not go through the VM's mounts
    (the file tools, codemode `fs.writeFile`, screenshots, dreaming, a facade's upload into the session agent's
    workspace, a repo API call with `holder` set to the agent's id) are checked by the lineage itself, VM or no VM: the
    agent records its policy there (per holder) before it touches its repo, and every write, restore and ref move it
    makes into read-only content is `403 workspace_read_only`. Dreaming checks `MEMORY.md` before its model call. A VM is never reused under another workspace or network
    policy. Delegated children inherit the parent's
    workspace policy, as they do its network policy.
  - `sandbox: { packages?: { pip?, npm?, cargo?, go? }, setup?: (string | { command, cwd? })[], env?: Record<string,
    string>, files?: { path, data }[] } | null` gives the agent's VMs an environment. It is built once per account,
    definition, network policy and image, in a container of its own: every step runs **as the sandbox user (uid 1000,
    `no_new_privs`), never as root**, into `/opt/camelrun/env`, which is on every command's `PATH` (pip into a venv,
    `npm install -g` under the prefix, `cargo install`, `go install`; camelRun fetches rustup or the Go toolchain when
    the image has none). Setup commands then run in order with `bash -e` (a nonzero exit fails the build) in a scratch
    directory standing in for `/workspace`, which holds `files` and is not kept. The container is snapshotted, and every
    VM of the agent boots from the snapshot. `env` (not secret) is set for the build and every command; `PATH`, `HOME`,
    `CAMELFS_*` and the layout's variables are refused. There is no `apt`: system packages need root (`gem` is refused,
    the image has no Ruby). Under a limited `network` packages need `packageManagers: true`. The upsert starts the build
    (saving again retries a failed one, at most every 10 minutes) and answers `sandboxStatus`; `GET /v2/agents/:idOrKey` reports it too:
    `{ envKey, state: pending | ready | failed, error?: { code, message, logTail }, snapshotBytes?, buildMs? }`. A
    command waits up to 10 minutes for a pending build and fails with `409 environment_failed` (with the install log's
    tail) on a failed one, or `503 environment_pending` after the wait: it never runs on the bare image. A VM is never
    reused under another environment. A backend without container snapshots (a local daemon override) refuses it
    (`501 environment_unsupported`). Limits: 500 packages per manager, 50 setup commands of up to 64 KiB, 100
    variables, 100 files (768 KiB of base64), 1 MiB as JSON in all, a 12-minute install.
  - In the sandbox `/workspace` is the workspace root (a link to the VM's workspace mount), for `bash` as for the
    file tools; a read-only policy holds through it.
  - `workspace: { sessionDir: true }` (alone or with a read-only policy) gives the sandbox Claude Managed Agents'
    session directory: `/mnt/session` is a link to the workspace's `mnt/session/`, and `mnt/session/outputs/` exists
    when the workspace is writable. Files written there are workspace files, committed like any other (the Managed
    Agents facade sets it for its sessions and publishes `mnt/session/outputs/` through its Files API). It is part of
    the VM's policy (a VM is never reused across it) and is confirmed by the daemon. Only the Cloudflare Containers
    backend links it; an external `CAMELFS_URL` backend fails the command with `501 workspace_session_dir_unsupported`.
  - Sandbox policies are confirmed, never assumed. The agent's object, the lineage, the container and the daemon each
    echo the `network`, `workspace` and `sandbox` environment they applied; a missing or different echo (code from before the policy,
    during a rollout) is refused with `503 sandbox_policy_unconfirmed`, before any command runs. An unrestricted,
    writable agent needs no echo.
  - `search: { provider?, fallback?: string[] }` (or `null`) picks `web_search`'s provider: `cloudflare-ceramic`,
    `cloudflare-exa`, `cloudflare-linkup` (Cloudflare Web Search), or `exa`, `brave`, `parallel` (their own APIs). The
    default is the deployment's `WEB_SEARCH_DEFAULT_PROVIDER` (`cloudflare-ceramic` in production, and when unset).
    A search goes to that provider only; `fallback` (up to 5, opt-in) is tried in order after it fails, and the result
    then has `fallbackFrom: [{ provider, code, message }]`. With nothing left the tool fails with a coded message:
    `search_provider_failed` (the provider answered an error or timed out; its message, scrubbed of the query and
    secrets), `search_provider_not_configured` (no key for a direct provider), `search_not_configured` (Cloudflare
    Web Search needs the `AI` binding, or `WEB_SEARCH_DEFAULT_PROVIDER` is not a provider). Cloudflare Web Search
    runs through the account's `default` AI Gateway unless `CF_AI_GATEWAY_ID` names another. The `cloudflare-*`
    providers are billed to the platform for every agent, key-scoped ones included (they have no tenant key).
  - `builtinTools: string[] | null` (up to 256) narrows the tools the `builtins` suites add: a builtin tool not in the
    list is not registered (the model does not see it; direct and workflow calls cannot reach it). Custom, MCP and
    skill tools are not affected. `null` clears it. It selects tools; it is not a sandbox (`bash` can still write).
  - MCP tools are deferred by default: a server's tools are not in the model request up front, and the model finds
    them with `tool_search` (each found tool then joins the request). Any deferred tool turns `tool_search` on, with
    or without `builtins: ["tool_search"]`, so **every agent with an `mcpServers` entry gets the `tool_search` tool**.
    `deferred: false` on a server sends its tools up front (and an unreachable one then fails the run at its start
    instead of a `run_warning`); when no server or custom tool is deferred and `tool_search` is not in `builtins`,
    the agent has no `tool_search`. A custom tool's `deferred: true` does the same for that tool.
  - `delegateRoster: { definitions: string[], inline?: string | null } | null` restricts the `delegate` builtin:
    `delegate` and `spawn_agent` must name one of `definitions` (or `inline`, which also requires `instructions`);
    `model` and `key` are refused, and `instructions` is refused for the listed definitions. Under a roster a child's
    handle is `sub_<16 hex>` from the run and tool call, and its key `<definition>__<handle suffix>`. The Claude
    Managed Agents facade sets it from an agent's `multiagent` roster. `null` clears it.
  - `network: { allowedHosts: string[], packageManagers?: boolean } | null` limits egress. The workspace sandbox
    reaches only `allowedHosts` (`example.com` exactly, `*.example.com` its subdomains; no IPs) over HTTP and HTTPS,
    plus the package-manager hosts with `packageManagers: true`; every other port, protocol, raw IP and DNS query
    is blocked (the container's internet is off and an outbound gateway forwards allowed hosts). `web_fetch`
    fetches only `allowedHosts` (each redirect too) and `web_search` returns only results on them. A VM booted
    under another policy is replaced; delegated children inherit it. A camelfs backend without egress control
    refuses to boot a limited VM (`501 network_policy_unsupported`). With the `browser` builtin it is refused
    (`400`): a browser's pages load from any host, so its egress cannot be limited yet. `null` clears it
    (unrestricted).
  - `approvalRequired: string[]` (up to 256) names tools that wait for an approval input before they run: builtins
    (`web_fetch`, `bash`, `write`), custom tools, or MCP tools as `server__tool`. A trailing `*` matches a prefix
    (`docs__*` is a whole MCP server); `!name` exempts one exact tool from a `*` entry (`["docs__*", "!docs__search"]`
    asks for every `docs` tool but `search`, including tools the server adds later). An exact entry always asks, even
    when the same name is exempted. It is the same `beforeTool` gate as a custom tool's `requiresApproval`, with
    its deadline memoized at the first gate. `GET /v2/agents/:idOrKey` returns it.
  - A custom tool with `client: true` and no `url` is run by the caller. When no WebSocket client registered it, the
    call parks on a pending `question` input whose `prompt` is `{ clientTool: true, tool, args }`. The run reads
    `input_required` and releases its concurrency slot. Answer with `POST /v2/agents/:idOrKey/inputs/:inputId`
    `{ answer }`, where `answer` is `{ content: [{ type: "text", text } | { type: "image", data, mimeType }], is_error? }`
    or any JSON value; it becomes the tool result. `{ is_error: true, error: "message" }` fails the call with that
    message as its text. `{ approved: false }` declines the call. The input expires after
    14 days (pi owns the expiry: the model gets an error result and the run goes on).
  - `/anthropic/v1/*` serves the Claude Managed Agents API on top of these: see
    [compat/anthropic-managed-agents.md](compat/anthropic-managed-agents.md).
- `GET /v2/agents` / `GET /v2/agents/:idOrKey` / `DELETE /v2/agents/:idOrKey`
  - Pages of `GET /v2/agents` (below) take two filters. `prefix=<text>` keeps agents whose key starts with it, ignoring
    case (Unicode lowercase: `Support` finds `support-billing`), or whose id starts with it (V2-L27); `%`, `_` and `*`
    are plain characters. `definitionId=<slug>` keeps agents made from that definition. Both filter `total` too. An
    account object that predates V2-L27 matches the key's case exactly: fewer agents, never unfiltered.
  - `GET /v2/agents` returns `{ agents, failures24h }` and reports each agent's latest run (V2-L14). Each agent gains
    `latestRun` (`{ id, status, at, error? }`, or `null` until the agent reports a run), `needsInput` (its latest run is
    waiting for an answer) and `failedRuns24h` (its runs that failed in the last 24 hours). `status` is `running`,
    `input_required`, `completed`, `failed` or `cancelled`, and `at` is when the run reached it. A failed or cancelled
    run has `error: { code, providerError? }`, the run's error code (`providerError` only with `model_error`).
    `failures24h` is `{ runs, agents }`: the account's failed runs in the last 24 hours and how many agents they came
    from. `running` still means the agent holds a concurrency slot. Each agent also has `effectiveModel` (the concrete
    model it runs on now; `model` is `camelrun/default` for one that follows the account default) and `keyScope`.
    The list holds the 200 most recently active agents; `?limit=<1-200>&cursor=<nextCursor>` pages through every agent
    instead (`{ agents, nextCursor?, total, failures24h }`), and `&order=id` keeps the order stable while agents run.
    Paged rows carry the same fields as the list's, `failedRuns24h` included, and every page carries the account-wide
    `failures24h`, whatever `prefix` or `definitionId` filters it (V2-L19). Pages from an account object that predates
    V2-L19 have neither field: treat that as unknown, not 0. An agent reports from its first run after this
    change, with no backfill: until then `latestRun` is `null`. Reports go through the agent's durable outbox, so
    `latestRun` can trail the run by a few seconds. While a release rolls out, the list can come without
    `failures24h` and the three new fields.
  - The unpaged list also returns `counts: { total, needsInput, latestFailed }` over every agent in the account, not
    only the 200 listed (V2-L26). `total` counts agents; `needsInput` those whose latest run waits for an answer;
    `latestFailed` those whose latest run failed and that hold no concurrency slot (`running: false`). An agent that
    needs the account's attention is in `needsInput + latestFailed`. The counts leave out channel test agents
    (`ch_<channel>_console-test_<hash>`). Pages (`?limit=` or `?cursor=`) don't carry `counts`. A list without
    `counts` comes from an account object that predates V2-L26: treat that as unknown, not 0.
- `DELETE /v2/agents/:idOrKey` deletes an agent **asynchronously** (since 2026-12-02; before, the request did it all
  and answered `200 { deleted: true }`, or `503 settlement_pending`). The agent is marked deleting at once: from then
  on every new run, input answer, upsert, fork, schedule and workflow on it is refused with `409 agent_deleting`, and
  its active runs are cancelled. A durable task, `delete-agent-<agentId>` (a Cloudflare Workflow, or the self-host
  `durable_object` engine), does the rest, each step retried on
  its own: close the browser sessions, deliver every owed usage charge to the account (retried until all are
  delivered; no charge is dropped), stop each VM with its final checkpoint (a VM that keeps failing is reported in
  `error`), wipe the agent's storage, and remove it from the agent list. The answer is `202` with a `Location`
  header and
  ```json
  { "object": "agent_deletion", "agentId": "agt_...", "agentKey": "support", "status": "deleting",
    "deletionId": "delete-agent-agt_...", "statusUrl": "/v2/agents/agt_.../deletion", "requestedAt": 1764633600000,
    "deletedAt": null, "workflowState": "queued", "error": null }
  ```
  A repeated `DELETE` while it runs joins the same deletion (`202`, same `deletionId`); one whose retries ran out
  (`status: "failed"`) is started again. Once the agent is gone its key no longer resolves, so `DELETE` is a `404`.
  `503 agent_update_pending`: the agent's Durable Object still runs the previous release (deferred updates, up to a
  day) and nothing was marked; retry shortly. `503 workflows_not_configured` (or another durable-task engine error,
  `durable_task_engine_not_selected`, ...): the deployment has no engine for durable tasks (see
  `docs/operations/self-host.md#durable-tasks`); nothing was marked. The channels that answer as the agent turn off
  with `agent_deleted` as the deletion begins.
- `GET /v2/agents/:idOrKey/deletion` (`agent:read`): the deletion above. `status` is `deleting`, `deleted` (with
  `deletedAt`) or `failed` (`DELETE` again); `workflowState` is the Workflow instance's own state and `error` the
  error of a failing step, when the engine reports one. It answers by agent id after the agent is gone (its tombstone
  stays), and is a `404 deletion_not_found` for an agent never deleted or another account's. The SDK waits with
  `agents.delete(idOrKey, { wait: true })` (Python: `wait=True`).
- `POST /v2/agents/:idOrKey/runs` (start or await a run):
  ```json
  {
    "prompt": "Fix failing test",
    "actor": "optional-app-user-id",
    "idempotencyKey": "optional",
    "whileRunning": "queue | steer",
    "wait": true,
    "outputSchema": { ... },
    "outputSchemaRetries": 0,
    "maxSteps": 25,
    "spendLimitUsd": 0.25,
    "browserCredentials": [{ "origin": "https://app.example.com", "headers": { "Authorization": "Bearer …" }, "cookies": { "session": "…" } }]
  }
  ```
  The optional `browserCredentials` (at most 10, one per exact https origin) are short-lived tokens for this run's
  browser sessions: sealed in the agent for the run, applied to their origin only, removed from every session
  (cookies included) when the run ends, and never logged or returned. Not with `whileRunning: "steer"`, and not on
  `POST /v2/runs` (400).
  The optional `spendLimitUsd` stops a run when metered usage reaches the limit. Charges from a model response or VM command that crosses the limit still count. A limit of zero stops the run before calling the model. A request that supplies a limit must use `whileRunning: "queue"`. Steering an active run keeps its existing limit.

  A new message normally supersedes a run parked on a pending input (`input_required`): the input is closed and the
  new run starts. With `"whileRunning": "steer"` and `"supersedeInputs": false` it joins the parked run instead: the
  input stays pending, and the message is placed after the current tool round, so the model reads it after the tool
  result, in the same run. The returned `RunRecord` has `batchedInto` set to that run. Aborting the parked run
  withdraws the message. An MCP server entry in `mcpServers` may carry `denyTools` (remote tool names never
  registered, after `allowTools`).

  **Structured output and the output grader.** With an `outputSchema`, the model is asked for JSON of that shape and the run's `output` is the parsed answer. The final answer is also graded deterministically: it must parse as JSON (one fenced block is accepted) and validate against the JSON Schema. If it does not, the validation errors are sent back to the model as a new user message in the same run and it answers again, at most `outputSchemaRetries` times (default 0, so retries are opt-in; maximum 5). A user message queued meanwhile wins over the retry. Each retry is a normal model call: it is billed, counts toward agent time and `spendLimitUsd`, and `maxSteps` is counted per attempt. An answer that is still invalid after the last retry stands as the run's `text`/`output`, and the run still ends `completed`; read `outputGrade` to tell:
  ```json
  "outputGrade": { "status": "valid | invalid | unchecked", "attempts": 2, "retries": 1, "maxRetries": 0, "errors": [] }
  ```
  `attempts` is the number of answers graded (`retries + 1`); `errors` lists the final answer's problems (at most 10) when `invalid`; `unchecked` means the schema itself could not be compiled, so nothing was enforced. `outputGrade` is present on the `RunRecord` only for runs with an `outputSchema`. Each answer sent back for a retry also emits an `output_graded` event (`{ runId, attempt, status, errors, retrying, retries, maxRetries }`), and `run_completed` carries the final `outputGrade`. `POST /v2/runs` (stateless) is unaffected.

  **Outcomes (rubric grading).** `outcome: { id, description, rubric, maxIterations? }` grades each final answer with a separate request to the agent's own model (system prompt `OUTCOME_GRADER_SYSTEM_PROMPT` in `worker/src/pi/outcome-grader.ts`; one user message with the description, the rubric, the run's work log and the answer; no tools, no conversation). The grader answers `satisfied`, `needs_revision` or `failed`. On `needs_revision` the explanation goes back to the model as a new input of the same run (it starts with `[outcome grader]`) and the next answer is graded again; on the last iteration (`maxIterations`, default 3, 1 to 20) it reads `max_iterations_reached` and the model gets one ungraded turn to wrap up. `satisfied` and `failed` end the run with the answer. The prompt is yours: the Claude facade sends the description and the rubric. Grader requests are billed to the run and count toward `spendLimitUsd`. A grader request that fails twice, or answers without a verdict, ends the run `failed` with code `outcome_grader_failed`; no verdict is made up. The run record carries `outcome: { id, maxIterations, evaluations: [{ iteration, startedAt, endedAt?, result?, explanation?, usage?, error? }] }`, and each evaluation's start and end emit an `outcome_evaluation` event. Runs with an outcome must use `whileRunning: "queue"` and are never batched. `id` is the caller's (1-128 of `[A-Za-z0-9_-]`); `description` is at most 20,000 characters, `rubric` at most 100,000.

  A tenant credential can set `actor` to an application user it has authenticated. Signed tool calls (calls to MCP servers with `auth: { type: "runtime" }`, the only tool calls that carry the tool identity token) include that actor in `act` and keep the configured agent subject in `sub`. Webhook tool calls are not signed: they carry `X-CamelRun-Agent` and `X-CamelRun-Run` and the tool's own `headers`, so authenticate them with a secret in `headers`. Runs with a limit or an actor execute individually in batch mode. A steer from a different actor queues as its own run.

  Returns `RunRecord`:
  ```json
  {
    "id": "run_...",
    "agentId": "agt_...",
    "status": "queued | running | input_required | completed | failed | cancelled",
    "text": "...",
    "output": null,
    "batchedInto": null,
    "inputs": [],
    "toolCalls": [{ "id": "...", "name": "...", "ok": true }],
    "filesChanged": [],
    "usage": { "inputTokens": 0, "outputTokens": 0, "costUsd": 0, "vmMs": 0, "agentMs": 0 },
    "error": null
  }
  ```
  `usage.inputTokens` counts all input, cache reads and writes included (`cacheReadTokens`, `cacheWriteTokens`).
  A run that searched has `webSearches` and `webSearchUsd` (per search: `cloudflare-ceramic` $0.00025,
  `cloudflare-exa` $0.007, `cloudflare-linkup` $0.005, `exa` $0.007, `brave` $0.005, `parallel` $0.001; $0 on the
  tenant's own key; included in `costUsd`). A run that used the browser tools has `browserCalls`, `browserMs` (the browser time Browser
  Run reported) and `browserUsd` (Chromium $0.12 per browser-hour from the first millisecond, with no minimum;
  Kitesurf $0 in beta; included in `costUsd`). An open browser is billed until it closes; it closes after 5 idle
  minutes (configurable up to 20) or 4 hours. A session is billed when it closes, at the price when it opened: Chromium
  on the start and end times Browser Run records for it (idle included), Kitesurf on its connected spans only. An
  agent's `browser_close` joins that run's usage; a close outside a run (idle timeout, maximum lifetime, agent delete)
  is the agent's own settlement. Sessions persist across runs unless opened with `ephemeral: true`.
- `GET /v2/agents/:idOrKey/runs/:runId`
- `POST /v2/agents/:idOrKey/abort`: `{ keepQueued?: boolean }`
- `GET /v2/agents/:idOrKey/events?after=0&runId=` (SSE when `Accept: text/event-stream`, JSON page otherwise)
- `GET /v2/agents/:idOrKey/ws` (**Hibernatable WebSocket**; accepts `Authorization: Bearer ...` header OR `?token=<bearer>` query parameter for browser/standard `WebSocket` clients):
  - Streams live agent events (`{"type":"event","seq":...,"runId":...,"event":...}`).
  - Internal only: the Claude Managed Agents stream opens the agent's socket inside the Worker with
    `notices=compat` and also gets `{"type":"notice","notice":"compat_changed"}` when the facade records an event of
    its own for the session (`session.updated`), so it reads it at once. This route does not pass the query on;
    sockets opened here never get `notice` frames.
  - **Bidirectional SDK Attached Tool Protocol**:
    - SDK sends `{"type":"register_tools","tools":["lookupOrder"]}` on connect.
    - When `AgentDO` invokes an attached tool with no static `url`, `AgentDO` sends `{"type":"tool_call","callId":"...","name":"lookupOrder","args":{...}}` to the connected tool socket and awaits `{"type":"tool_result","callId":"...","result":{...},"error":null}`.
    - The call is **parked**, not held: the tool call sleeps on a pi signal (`camelrun.client_tool_result`, keyed by `callId`) with a 5 minute deadline, so the Durable Object holds no invocation and can hibernate while the client works. The `tool_result` frame is delivered to the parked call with `harness.signal`, also after the object was evicted (the hibernatable socket, or a reconnected one, may send it). Only a socket that registered the tool (or the one the call went to) may answer; a result for a call that is not parked is ignored. A result is at most 1 MB of JSON (a larger one fails the call). **A disconnect fails the call at once** (`Tool WebSocket closed (code): reason`), as it always did; a call nobody answers fails after 5 minutes (`Timed out waiting for WebSocket tool ...`).
- **Async webhook tools** (`"async": true` on a custom tool with a `url`). The tool's server may answer `202 Accepted` and POST its result later:
  - The webhook request body gains `"callback": { "url": "https://run.camelai.com/v2/tool-callbacks/<callId>", "method": "POST", "token": "<jwt>", "expiresAt": <ms epoch> }` next to `callId`, `agentId`, `runId`, `name` and `args`. `token` is an EdDSA JWT signed with the runtime's tool identity key (the one `GET /v2/.well-known/jwks.json` publishes), audience `camelrun:tool-callback`, naming `tenant`, `agent`, `req` (run id) and `tcid` (call id), valid until the call's deadline plus a minute.
  - `202`: the call parks on pi signal `camelrun.webhook_tool_callback` keyed by the call id, until the callback or the deadline (`callbackTimeoutMs`, default 1 hour, 1 second to 24 hours). Any other 2xx is the result at once (an async tool may still answer synchronously); any other status fails the call, as for a plain webhook tool. Without `async`, a `202` is an ordinary result, as before.
  - `POST /v2/tool-callbacks/:callId` with `Authorization: Bearer <token>` and body `{"result": <json>}` or `{"error": "message"}` (at most 1 MiB; a result over 1 MB fails the call). `200 {"status":"accepted"}` the first time and `200 {"status":"duplicate"}` for any repeat (retries are safe; the first result wins). `401` bad, foreign or expired token; `403` token for another call; `400` malformed body; `413` too large; `410 tool_call_closed` the call timed out, was cancelled or never existed.
  - The webhook URL goes through the same SSRF guard, no-redirect fetch, deadline and 1 MiB response bound as every webhook tool. A runtime without `TOOL_IDENTITY_*` configured fails an async tool's call (`503 tool_identity_unavailable`) instead of sending it without a callback. Stateless runs have no durable waits: `async` is ignored there.
- **Delegation parks**: the `delegate` and `wait_agent` tools start or watch the child run without waiting and sleep on pi signal `camelrun.child_run_settled` (keyed by the child run id). The child's AgentDO keeps a durable outbox row per waiting parent task (`parent_notifications`) and, when its run settles or needs input, calls the parent's `deliverChildRunSettled`, which accepts it only for its own tenant and a child it created and delivers it with `harness.signal`. `delegate` gives up after 6 hours (and aborts the child), `wait_agent` after 30 seconds, as before; aborting the parent aborts the child.
- `GET /v2/agents/:idOrKey/history?after=0&limit=50`
- `POST /v2/agents/:idOrKey/import-history`: `{ messages?: StoredMessage[], append?: boolean, compaction?, appendFromAgentId?: string | null }` -> `{ imported, appendedFromSource, alreadyImported, messageCount, sourceAppend }`. Writes `messages` into the agent's history; without `append: true` a call onto existing history writes nothing and answers `alreadyImported: true`, so a retry is safe. `appendFromAgentId` (an id or key) then appends that agent's history. It is resolved before anything is written: an unknown source is `404 not_found` with the destination unchanged. The source append is tracked on its own, per source: `sourceAppend` is `appended` (this call appended it, or finished an interrupted append from where it stopped), `already_appended` (an earlier call did; nothing is appended twice), `skipped_existing_history` (the agent had history before this call and no import recorded appending that source, so it is not guessed; send `append: true` to append it) or `null` (no source). `409 agent_busy` while a run or another import is in progress; `409 import_source_conflict` when an interrupted source append can't resume because the agent's history changed since.
- `POST /v2/import/langgraph` (tenant API key): `{ url, apiKey, dryRun?, threads?: { limit, offset }, include?, modelMap?, defaultModel?, builtins?, prefix? }` -> import report. Copies a LangGraph Agent Server / Deep Agents deployment into definitions, keyed agents (history, repo files, `TODOS.md`), a `langgraph-store` repo and schedules. The source key is never stored; the URL goes through the outbound SSRF guard and redirects are refused. See [compat/langgraph.md](compat/langgraph.md).
- `POST /v2/agents/:idOrKey/compact` & `POST /v2/agents/:idOrKey/reset-context`: `{ summary?: string, keepLast?: number }`. `/compact` without a `summary` asks the agent's model for one; when the model cannot produce it, the answer is `502 compaction_failed` (the reason, not the provider's text) and nothing is compacted. Nothing to compact is `200` with `compactedCount: 0`. Each model response of a compaction is billed and counted on its own, retries and chunks of a long history included.
- `POST /v2/agents/:idOrKey/fork`: `{ key?: string, atSeq?: number }` -> creates forked agent + forked `camelfs` repo/lineage!
- `POST /v2/agents/:idOrKey/inputs/:inputId`: `{ approved?: boolean, answer?: unknown, message?: string }` -> resumes paused `input_required` run!
  An answer larger than 1,000,000 bytes (as JSON) is refused with `413 input_answer_too_large`. `message` (up to 4,000
  characters) goes to the model with a denied approval: "Tool 'x' was denied by human: <message>".
- `POST /v2/agents/:idOrKey/schedules` / `GET /v2/agents/:idOrKey/schedules` / `DELETE /v2/agents/:idOrKey/schedules/:scheduleId`
  - Cron schedules accept `timeZone?: string` (IANA, for example `America/Chicago`). Omit it for UTC. Local times skipped by DST do not fire; repeated local times are distinct instants. MCP `add_schedule` accepts `timeZone` and the compatibility alias `timezone`.
- `POST /v2/agents/:idOrKey/workflows`: `{ code: "const a = await wf.agent(...); return a;", idempotencyKey?: string, wait?: boolean }` -> deterministic replay workflow execution!
- `POST /v2/agents/:idOrKey/dream`: triggers an immediate or scheduled memory-consolidation pass writing `/workspace/MEMORY.md`.

### Stateless Runs, Decisions, Voice, Channels, Media & Webhooks
- `POST /v2/runs`: `{ model?, instructions?, input, outputSchema?, tools? }` -> one-shot stateless run without persisting an agent.
- `POST /v2/decisions`: `{ input, choices: ["billing", "technical", "spam"], instructions?, model? }` -> `{ choice, confidence, scores, costUsd }`.
  Also `{ state, questions }` and `{ items }` (structured; a batch settles as one charge whose `/v2/usage` `responses` is the number of items the model answered, an answer that then fails validation included). `model` is used exactly; without one it is
  `typesafe/jev-1.14` (canonical `openrouter/typesafe/jev-1.14`), on OpenRouter's System One API, billed OpenRouter's
  reported cost (list price $0.042 per million input tokens). No OpenRouter key: `missing_provider_key`. A question left
  without a usable answer: `502 decision_answer_missing`. Other hosts are named by the id: `cloudflare/typesafe/jev-1.14.0`,
  `cloudflare/clef`, `cloudflare/clef-omni`, `cloudflare/clef-flash` (Workers AI binding; `503 decision_model_unavailable`
  without it). `fallbackModels` (opt-in, up to 3) is tried in order on a host failure; answers carry `model`, `host`,
  `costUsd` and, after a fallback, `fallbackFrom`. See `docs/guides/decisions.md` ("In v2").
- `POST /v2/voice/sessions`: `{ agentIdOrKey, provider: "openai | elevenlabs", voice?: string }` -> `{ sessionId, provider, clientSecret, wsUrl }` (backed by `VoiceDO`, plus `POST /v2/voice/sessions/:id/tool` bridge to `AgentDO`).
- Channels: see [Channels](#channels) below.
- `POST /v2/transcriptions`, `POST /v2/speech`, `POST /v2/images`, `GET /v2/images/:id` (backed by R2).
  On the platform's key all three check funds before calling the provider: `402 insufficient_credits` at no balance and
  `402 monthly_cap_exceeded` at an enforced monthly cap, including a configured first-party reserve tenant's hard cap.
  `POST /v2/images` charges a generation as soon as the provider answers with its token usage, before the image is
  downloaded, checked or stored, so a later 502 or storage error still bills the image the provider made. A retry is
  a new generation and a new charge (no `Idempotency-Key`). Accepted limit: a 402 is decided before the request, so
  one request in flight can take a tenant past its cap by its own cost.
- ElevenLabs voice calls are charged at the call's end on the elapsed time; when the provider's final duration is
  shorter, the difference is credited once and taken off the original charge's day in `GET /v2/usage`, so it no longer
  counts toward the monthly cap.
- `POST /v2/media`: upload a raster image once (raw `image/png`, `image/jpeg`, `image/webp`, or `image/gif`, or JSON `{ data: "<base64>", contentType?: string }`, up to 10 MiB and 4096×4096 px; WebP and GIF first frames are converted to PNG). Returns `{ id, url: "/v2/images/:id?exp=...&sig=...", expiresAt, contentType, width, height, sizeBytes }` where `id` (`img_...`) can be referenced in `POST /v2/images/render` `files`. Uploaded media requires either the owning tenant's bearer token or the short-lived HMAC-signed URL (`Cache-Control: private`; unauthenticated requests return `401` and cross-tenant requests return `404`).
- `GET /v2/media/:id` / `GET /v2/images/:id`: serves tenant media; generated images from `POST /v2/images` remain publicly cacheable, while `POST /v2/media` uploads require tenant bearer auth or a valid signed `?exp=...&sig=...` link.
- `DELETE /v2/media/:id`: deletes a tenant-owned `img_...` object from R2, returning `{ ok: true, id, deleted: true }` (`404 media_not_found` if missing or owned by another tenant).
- `POST /v2/images/render`: `{ svg: string, files?: Record<string, string | { data: string }>, format?: "png" }` returns `{ contentType, width, height, data, fallbackScripts? }` (base64 PNG; `fallbackScripts` and `X-Fallback-Scripts` are included when an on-demand CJK font such as `"cjk-sc"` or `"cjk-kr"` did not load in time and fell back to `?`). Accepts PNG, JPEG, WebP, and GIF inputs (first frame auto-converted to PNG), up to 1 MiB SVG, 2048×2048 / 4 MP output (max 4096 px side), 16 inputs up to 10 MiB each (14 MiB total base64), **4 MP decoded in total across the embedded images** (so a 2500×2500 upload can never be rendered; resize templates to fit 4 MP before uploading), and 4,000 `<textbox>` text measurements. Media ids from `POST /v2/media` do not expire on their own: an upload stays until `DELETE /v2/media/:id`; callers should still treat `media_not_found` as "upload again". Errors: `400 invalid_svg` (malformed SVG, external resource, output over 4 MP, image decode budget, a `<textbox>` that cannot fit its text or exceeds the measurement budget; the message names the box), `400 invalid_svg_files`, `400`/`422 invalid_image` (undecodable or unconvertible input), `404 media_not_found`, `413 render_too_large`, `502 svg_render_failed`, `503 svg_renderer_unavailable` / `image_conversion_unavailable`, `504 svg_render_timeout` (file resolution and rendering did not finish within 15 s). Each render increments a zero-cost daily usage row (`GET /v2/usage`, `kind: "image"`) with `responses` and `vmMs` under model `image:resvg`, or `image:resvg:failed:<code>` on failure; nothing is added to the `/v2/billing` money ledger. See the [SVG rendering guide](../../docs/guides/images.md#rendering-svg-cards-in-v2).
- `POST /v2/moderations/images`: raw `image/jpeg` or `image/png` body (up to 5 MiB). Wraps OpenAI `omni-moderation-latest` fail-closed and returns `{ id, model, flagged, categories, category_scores, category_applied_input_types }`.
- Agent builtins for images: `images` suite provides `render_image` (`{ svg, files?: Record<string, repoPath>, path }`, auto-converting WebP/GIF repo inputs and showing the rendered PNG back to the model); `files` suite provides `view_image` (`{ path, at? }`) for inspecting PNG, JPEG, GIF, or WebP files in the agent repository.
- Agent skills & builtins: attaching `skills: ["camel-bots/*", ...]` (exact slugs, prefix globs, or `"*"`) on an agent or definition resolves matching tenant skills once per turn (repo-local skill folders such as `.agents/skills/*/SKILL.md` are not supported: nothing reads them; upload them with `PUT /v2/skills/:slug`), appends a compact deterministically sorted `<skills>` index to system instructions for prompt-cache stability, and automatically enables the `read_skill` (`{ name, file?, start_line?, end_line? }`) and `search_skills` (`{ query, skill?, max_results? }`) tools (also selectable via `builtins: ["skills"]`).
- `POST /v2/webhooks` / `GET /v2/webhooks` / `DELETE /v2/webhooks/:id` (HMAC-SHA256 `X-CamelRun-Signature` via Cloudflare Queue). An endpoint's `events` lists the types it gets; none (the default, or `null`, or `[]`) is `["*"]`, every type except opt-in ones.
  - `events` must be an array of event type strings, none blank, kept as sent (V2-L20). Anything else is
    `400 invalid_request` and nothing is created. Webhooks created before this check can hold a string or an array
    with other entries: delivery reads a string as the one type it names, keeps an array's non-blank strings, and
    sends nothing to a webhook whose `events` is anything else (a log line names its id), while the account's other
    webhooks are delivered as usual. `GET /v2/webhooks` returns the list delivery uses, or `events: null` for that last case:
    delete the webhook and add it again. An account object not yet on this release returns `events` as stored.
  - `GET /v2/webhooks` reports each endpoint's latest delivery attempt (V2-L12): `lastDelivery`
    (`{ at, eventId, eventType, ok, status, error, attempt, durationMs }`, or `null` before the first), `lastSuccessAt`
    and `consecutiveFailures` (failed attempts since the last success, retries included). `status` is the HTTP status,
    `null` with no response. `error` is `null` on success, else a fixed code: `http_<status>`, `timeout` (no answer in
    10 seconds), `redirect` (redirects are not followed), `invalid_webhook_url` (the URL was refused) or `network`. A
    non-2xx that is not retried (a 4xx other than 429) now shows here too. Only the latest attempt is kept: every
    failure is recorded, and a webhook that keeps working has its success recorded at most once a minute.
  - `usage.recorded` (for a run with an `actor`, from the agent's durable outbox: signed, retried on any non-2xx without a cap) comes once per model response: `agentId`, `runId`, `actor`, `context`, `model`, `kind` (`response` or `compaction`), `input`, `output`, `cacheRead`, `cost: { usd, source: "catalog" }`. It never includes a web search's or browser call's cost.
  - `usage.tool_recorded` (opt-in: only an endpoint whose `events` names it gets it; `*` does not) comes once per answered web search, per browser tool call of a run with an `actor`, and once per interactive browser session opened by a run with an `actor` (its browser time, billed when it closes, wherever it closes), from the same outbox and signing. It is retried on 5xx, 429 and transport failures without a cap; any other 4xx is final (logged, not retried). `data`:
    - `kind: "search"`: `agentId`, `runId`, `actor`, `context`, `keyScope?`, `model` (`web_search:<provider>`), `provider` (the one that answered), `fallbackFrom?` (`[{ provider, code }]`: what failed first when a listed fallback answered), `searches: 1`, `billingMode` (`platform`; `byok` when the tenant's own search key answered, at `costUsd: 0`), `costUsd`, `callId`, `cost: { usd: costUsd, source: "catalog" }`. A search that failed on every provider is no event.
    - `kind: "browser"`: the same identity, `model` (`browser:<engine>`), `provider` (`cloudflare` or `cdp`), `engine`, `browserMs` (`null` when Browser Run sent no `X-Browser-Ms-Used`; billed nothing), `billingMode` (`platform`; `byok` for the tenant's own CDP browser, at $0), `costUsd`, `callId` (`session:<sessionId>` for a session's time), `cost`. A session's event carries the identity of the run that opened it (`runId`, `actor`, `context`, `keyScope?`, stored when it opened), `closedBy`: `close` (`browser_close`), `idle` (its idle timeout), `run_end` (an ephemeral session at its run's end), `agent_delete` or `max_lifetime` (4 hours after it opened), and `idleMs` (its open time with no browser call in flight); `closedInRunId` names the later run it was closed in, when that is not the opening run. Its time joins the opening run's `usage` only when it closes in that run; otherwise it is settled on its own. A session opened by a run without an `actor` (or outside a run) sends no event.
    - The envelope `id` (and `X-CamelRun-Delivery`) is stable per call (`evt_usage_search_<callId>_<runId>`, `evt_usage_browser_<callId>_<n>_<runId>`; a session's is `evt_usage_browser_session%3A<sessionId>_0_<runId>`, `runId` being the opening run): a retried delivery or a re-executed call is the same event; count each `id` once. The run's `usage` totals the same costs in `webSearchUsd` and `browserUsd`.

## Channels

Telegram, Slack (one workspace, your own app), email (Cloudflare Email Service) and HTTP channels on the channel core
(`ChannelDO`, one per channel). Guide: `docs/guides/channels.md`. Every route takes a tenant bearer token, or
`X-Admin-Key` with `X-Tenant-Id`.

- `POST /v2/channels` -> `201` channel. Body:
  - `kind`: `telegram`, `slack`, `email`, `http`, or the legacy `slack-webhook` / `email-webhook`. A bare `slack` or
    `email` (no adapter field) is still the legacy JSON channel, with `legacy: true` and a `deprecation` note.
  - `name?`, `definition?`, `agentConfig?` (merged over the definition, as before).
  - `agent?` (#1388): an existing agent's id or key to answer as, instead of `definition` and `agentConfig` (both is
    `400 invalid_request`). Every conversation on the channel goes to that one agent, with its own instructions,
    tools, model, memory and files: the channel never re-applies a config to it and makes no agents of its own. The
    channel object returns `agent` (the agent's id) and `definition: null`.
    - Telegram, Slack and email only (`http` is `400`: its end users would share one agent), and owner-only for now:
      `access.mode` `owner` with no `allow` or `approvers` (`400 agent_needs_owner_only`), since everyone who writes
      to the channel would share the agent's memory and files. A `PATCH` that would open it up is refused the same way.
    - The agent gets the channel binding behind `send_channel_message` (its `GET /v2/agents/:idOrKey` shows
      `channel: { id, kind }`); nothing else of it changes. An agent answers on one channel at most: `409
      agent_on_another_channel`. `404 agent_not_found` for an unknown agent. Checked before any webhook is registered
      or address taken.
    - A channel message reaching the agent while it runs something else (an API run, a schedule) queues behind it,
      as `whileRunning: "queue"`. Only the channel's own turns reply on the platform: a run started from the API
      posts nothing there unless it calls `send_channel_message`, whose `to: "this"` then means the agent's latest
      conversation on the channel.
    - Deleting the agent turns the channel off: `status: "disabled"`, `statusReason: "agent_deleted"`. Nothing
      stands in for it. `PATCH` `{ agent: "<another>", status: "active" }` (or `{ agent: null, definition, status:
      "active" }`) turns it back on. `POST /v2/channels/:id/test` answers `409 agent_deleted` meanwhile.
    - `PATCH` `agent`: another agent (the old one's binding is taken back), or `null` to answer with a definition
      again (send the `definition` with it; `agentConfig` was cleared when the agent was chosen). `definition` or
      `agentConfig` alone on a channel that answers as an agent is `400 invalid_request`.
    - The console's test (`POST /v2/channels/:id/test`) runs on the agent itself, so the test is in its history.
    - `503 channel_agents_unavailable` while the account's TenantDO, the channel's ChannelDO or the agent is still on
      older code (up to a day after a deploy). Nothing is changed then.
  - `credentials`: Telegram `{ botToken }` (checked with `getMe`; the webhook is registered with a random
    `secret_token`); Slack `{ botToken, signingSecret }` (checked with `auth.test`; may come later by `PATCH`, the
    channel is `pending_credentials` until then). `400 invalid_credentials` for a malformed value, `422
    invalid_credentials` when the platform refuses it.
  - `scope?`: `thread` (default), `chat`, `user`, `shared`, or `key` with `keyTemplate` (`{conversation}`, `{thread}`,
    `{sender}`, `{channel}`). Telegram and Slack take all five; email and http take `thread`, `user`, `shared`, `key`.
  - `access?`: `{ mode?: "owner" | "allowlist" | "workspace" | "anyone", allow?: string[], approvers?: string[],
    owner?: string | null, confirm?: true }`. Default `owner` ("only me", set by pairing); `allow` alone means
    `allowlist`; `anyone` needs `confirm: true` (`400 confirmation_required`); `workspace` is Slack and email only.
    `http` takes no `access`.
  - `limits?`: `{ perSenderPerMinute, perSenderPerDay, perChannelPerDay, proactivePerDay }` (defaults 10, 200, 1000,
    100; email 3, 50, 500, 100).
  - `settings?` (email only): `{ address?: "<local>" | "<local>@<domain>", fromName? }`. `409 email_address_taken`.
  - `http` and legacy kinds keep `outboundUrl`, `secret` and `webhookSettings` (below).
  - `503 channels_unavailable` without the `CHANNEL_DO` binding; `503 channel_email_not_configured` without
    `CHANNEL_EMAIL_DOMAIN` or the `CHANNEL_EMAIL` binding.
- The channel object: `{ id, kind, name, definition, createdAt, webhookUrl, adapter?, scope?, keyTemplate?, access?,
  limits?, settings?, account?, status?: "active" | "pending_credentials" | "disabled", statusReason?, credentials?
  (masked: "1234:…abcd", "xoxb-…abcd"), installUrl? (Slack manifest link), address? (email), outboundUrl,
  webhookSettings?, legacy?, deprecation? }`. Create (and the `PATCH` that activates a Slack channel) also returns
  `pairUrl` (Telegram `https://t.me/<bot>?start=<code>`, email `mailto:`; Slack has none), `pairingCode` and
  `pairingExpiresAt` unless access is `anyone`.
- `GET /v2/channels` -> `{ channels }`. `GET /v2/channels/:id` -> the channel plus `summary: { owner, paired, pairing,
  conversations, uncertain, failed, pending }`. `uncertain` and `failed` count the last 14 days, as the event log.
- `PATCH /v2/channels/:id`: `name`, `definition`, `agentConfig`, `credentials` (re-checked; Telegram's webhook is
  registered again), `scope`, `keyTemplate`, `access`, `limits`, `settings.fromName`, `status: "active" | "disabled"`.
  `kind`, `outboundUrl`, `secret`, `webhookSettings` and an email `address` can't change.
  - An `http` channel can't be turned off yet: `status: "disabled"` is `400 invalid_request` (V2-L20); delete the
    channel, or stop sending to its URL. Before this release it was stored but never checked, so an `http` channel that
    shows `disabled` still takes requests. `status: "active"` sets it back to `active` and clears `statusReason`.
- `DELETE /v2/channels/:id` -> `{ deleted, disconnected?, disconnectError? }` (Telegram's webhook is deleted; the email
  address is released).
- `POST /v2/channels/:id/pair` -> `201 { code, expiresAt, pairUrl }`: a new single-use code for 24 hours. The first
  sender to send `/start <code>` (Telegram) or `pair <code>` (a Slack DM, an email subject from a verified sender)
  becomes `access.owner`.
- `GET /v2/channels/:id/events?limit=&before=` -> `{ events: [{ id, at, type, eventId, conversation, outcome, detail
  }], undelivered: [{ id, conversation, runId, state: "uncertain" | "failed", attempts, error, createdAt }] }`. 14
  days, never message bodies. Older rows are never returned, even before the channel's daily cleanup deletes them
  (V2-L20). Each channel runs that cleanup while it holds anything to expire, and a write that logs a row arms it.
- `POST /v2/channels/:id/test` `{ text }` -> `{ agentKey, agentId, runId, status, reply, ms, costUsd }`: the channel's
  definition on a private test conversation; nothing is posted to the platform. `costUsd` is the run record's
  `usage.costUsd`, the figure the run is billed (as `GET /v2/agents/:agentId/runs/:runId` returns it): final when
  `status` is `completed`, `failed` or `cancelled`, the cost so far at `input_required` (the run goes on after the
  answer). A browser session the run leaves open is billed when it closes, outside this figure. A response without
  `costUsd` (an older Worker) means unknown, never `$0`.
- `POST /v2/channels/:id/inbound`: the platform's URL. Telegram, Slack: verified on the raw body (Telegram
  `X-Telegram-Bot-Api-Secret-Token`, Slack v0 signature within 5 minutes), recorded, answered `200` at once (Slack's
  `url_verification` gets its `{ challenge }`), and run after. `401 invalid_signature`, `409
  channel_pending_credentials`, `410 channel_disabled`. Email channels refuse HTTP: their mail comes through the
  Worker's `email()` handler (Cloudflare Email Routing).
  - A Gmail forwarding confirmation (From `forwarding-noreply@google.com`, with DMARC passing for `google.com` in
    Cloudflare's `Authentication-Results`) is recognised before the automatic-mail rules and the access check. It
    starts no run and gets no reply. The event log gets a row `type: "adapter"`, `outcome: "forwarding_confirmation"`,
    `detail` a JSON object `{ provider: "gmail", address?, code? }`: the Gmail address asking to forward (from the
    subject) and the numeric code (the subject's `(#<code>)`, else the body's `code: <digits>`). Never a link from the
    mail. No `code` means none could be read. Any other mail that looks like it (unverified, or DMARC for another
    domain) takes the normal path. Kept 14 days, like every row. Cloudflare Email Routing's own destination check
    (a link, not a code) is not recognised.
- `http` channels: `POST /v2/channels/:id/inbound` `{ text | prompt | message, threadId?, endUser? }` (tenant bearer, or
  the channel's signature; a channel without a secret takes only the tenant bearer, and a request with neither is
  `401 channel_auth_required`. Legacy rows, with no adapter, keep accepting unsigned requests) -> `202 { ok, accepted,
  channelId, threadId, agentId, agentKey, runId, status, reply, endUser? }`, waiting for the run. With `scope: "user"`
  each `endUser` (1-128 of `A-Za-z0-9._:@+-`) gets the agent `ch_<channel>_uh_<sha256 hex of endUser>`. An agent made
  under the earlier key `ch_<channel>_u_<endUser>` is kept only when the key is exactly that end user's (no character
  replaced, at most 62 characters) and every run on it has actor `channel:http:<endUser>`; otherwise the end user gets
  the new key. `?stream=1` or `Accept: text/event-stream` returns the run's events as SSE (headers
  `X-CamelRun-Run`, `X-CamelRun-Agent-Key`). An `outboundUrl` gets each reply, signed `X-CamelRun-Signature`.
  - `POST /channels/webhook/:id` serves migrated external webhook URLs and answers `202` without waiting. Both inbound
    routes return HTTP 202 for accepted or duplicate deliveries; Slack URL challenges return HTTP 200. A legacy
    `slack-webhook` row still waits for the run, as before; the Slack app channel acknowledges first.
  - `webhookSettings`: `signatureType` (`hmac-sha256` or `token`), `signatureHeader`, `signaturePrefix`,
    `signatureEncoding` (`hex` or `base64`), `promptPrefix`, `sender`, `idHeader`, and `conversationKey`. A configured
    JSON prompt wraps the payload as untrusted input. Secrets beginning with `whsec_` decode the remaining base64 as
    the HMAC key. Without a custom signature header, `x-camelrun-signature` and `x-slack-signature` remain supported.
  - Non-empty delivery IDs from the configured header, `idempotency-key`, or `webhook-id` are deduplicated per channel
    for seven days.
  - Admins may preserve an `id` matching `ch_<20 lowercase hex characters>`. Custom IDs are forbidden for tenant
    tokens.
- Delivery: platform events are deduplicated by their platform id for 7 days and each starts its run with the
  idempotency key `channel:<channel>:<event id>`. Replies go through an ordered outbox per conversation with rate
  buckets that honour `retry_after`. A send whose outcome is unknown is `uncertain` and is re-sent only where the
  platform deduplicates; the turn is never re-run.
- Agents of Telegram, Slack and email channels get the tool `send_channel_message` (`{ text?, files?, to?: "this" |
  "new", conversation?, thread? }`). Channel turns carry `origin` (`{ channel, conversation, from: { id, handle?, name?,
  verified }, public }`) to tools: an `origin` claim in the signed tool identity (MCP `auth: runtime`) and an `origin`
  field in webhook tool bodies.

## v1 account migration

- `GET /v2/me/v1-migration`: the one-time notice of what moved from a previous (v1) camelRun account, or
  `{ "notice": null }`. `POST /v2/me/v1-migration/dismiss` hides it.
- Operators: `GET` (dry run) and `POST` (claim) `/v2/admin/ops/v1-migration/:v1tenant`. See `docs/V1_MIGRATION.md`.
