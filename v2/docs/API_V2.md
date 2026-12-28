# camelRun v2 API & WebSocket Protocol (`worker` <-> `sdk`)

Clean-slate v2 HTTP + WebSocket protocol served by the Cloudflare Worker (`Hono`) at `/v2/*`.

**Infrastructure as code.** camelRun's Terraform provider (`qaml-ai/camelrun`, in `terraform-provider-camelrun/`)
manages agents, definitions, skills, repos, webhooks, channels, schedules, API keys and provider keys over this API.
Anthropic's provider (`anthropics/anthropic`) works against the Claude Managed Agents facade (`/anthropic`). Which to use,
and how: [docs/guides/terraform.md](../../docs/guides/terraform.md).

---

## 1. Authentication

- **Tenant API Key**: `Authorization: Bearer cr_live_<tenantId>.<id>_<secret>` (routed directly to `TenantDO(tenantId)`, hashed with SHA-256 in DO SQLite `api_keys`). Grants full tenant management + agent execution.
- **Agent Scoped Token**: `Authorization: Bearer agt_tok_<tenantId>.<agentId>.<secret>` (routed directly to `TenantDO` / `AgentDO`, hashed in `agents_index`). Grants running/streaming/answering inputs on that single agent only (`DELETE` and config escalations return `403`).
- **Repository Scoped Token**: `Authorization: Bearer cr_repo_<tenantId>.<shortId>_<secret>` (routed to `TenantDO(tenantId)`, SHA-256 hashed in DO SQLite `repo_tokens`). Short-lived (`60`–`86400` seconds, default `3600`), revocable, and scoped to one camelFS repository in `read` or `write` mode (`403` everywhere else).
- **Bootstrap / Admin (`X-Admin-Key: <ADMIN_SECRET>`)**: `POST /v2/tenants` initializes a new `TenantDO`, initial credit grant, and first API key.

Standard error envelope:
```json
{ "error": { "code": "...", "message": "..." } }
```

After a deploy a Durable Object can still run the previous release. A request that needs the new release
returns HTTP 503 with `Retry-After` in seconds and the same delay in the body.

```json
{ "error": { "code": "updating", "legacyCode": "do_update_pending", "message": "camelRun is updating. Retry in a few seconds.", "retryable": true, "retryAfterSeconds": 5 } }
```

Use `error.code` for new clients. When translating an older code, the service preserves it in `error.legacyCode`.
During a rollout older servers may still send `do_update_pending` or `agent_update_pending` as the code.
Hosted MCP returns this envelope before streaming starts. During a tool call it sets `isError: true` and
returns the same envelope in both `structuredContent` and JSON text.

---

## 2. Core Endpoints

### Teams (behind `TEAMS_ENABLED`)

The API Worker flag defaults to off. Team and invite routes return 404 until enabled. A team is a tenant.
With the flag on, a member's console key adds `accountId`, `team: { id, name, role }` and `teamCount` to `GET /v2/me`.
A regular API key still gets the standard response.

Admins hold `*`. The `member` scope grants tenant and agent operations, including billing reads. It excludes
`admin`, `billing:write` and `team:write`. Members can mint narrower keys or another `member` key, the default when
they omit scopes. `GET /v2/tokens` hides console keys and reports `createdBy: { accountId, name } | null` for each
visible key. The name can be null. `console-member` is a reserved key name.

All routes below require `TEAMS_ENABLED=true`. Worker team routes refuse OAuth. Reads require `team:read`.
Writes require `team:write` on either a team admin's console key, a creator-bound tenant API key whose creator is currently a team `admin` (cannot self-leave without console auth), or an unattributed tenant root API key (`!accountId && !createdByAccountId`). Child API keys minted by a creator-bound key inherit its `createdByAccountId`. Member keys and keys created by a demoted or removed account get `403`, except that signed-in console members may leave their own team via `DELETE /v2/team/members/:accountId`. Demoting a team `admin` to `member` automatically revokes elevated API keys they created (`*`, `admin`, `team:write`, `team:*`, `billing:*`, `tokens:*`, `credential:*`), while preserving narrow non-privileged keys. Team write audit entries attribute console sessions as `account:<id>` and API keys as `key:<id>` (with ` (createdBy:<accountId>)` when creator-bound).

| Worker route | Request and result |
| --- | --- |
| `GET /v2/me/teams` | Returns `{ teams: [{ id, name, role, memberCount, active }] }`. A signed-in console key lists all teams the account belongs to; a single-tenant API key lists only the authenticated tenant (where `role` reflects whether the key holds `team:write`). |
| `GET /v2/team` | Returns `team`, `you`, `members`, pending and expired `invites`, `limits` and `emailEnabled`. `you` is null for a regular API key. A member has `invitedEmail` when the invitation used a different verified address from their account email. Invite URLs are visible only to signed-in admins. |
| `PATCH /v2/team` | Send `{ name }` (1–60 characters, excluding `://`, `<` and `>`). Returns `{ team }`. |
| `POST /v2/team/invites` | Send `{ emails, role? }` with up to 50 addresses. The default role is `member`. Returns `{ invites, skipped }` with a reason for each skipped address. |
| `POST /v2/admin/tenants/:tenantId/team/invites` | Operator only (`X-Admin-Key`). Same body, limits, email and result as `POST /v2/team/invites`, for any tenant, including one with no members; audited as `admin`. 404 `tenant_not_found` for an unknown tenant, 403 for scan-login tenants. |
| `POST /v2/team/invites/:id/resend` | Returns `{ invite }` with a new link and seven-day expiry. The old link reports `revoked`. |
| `DELETE /v2/team/invites/:id` | Revokes a pending or expired invite. Returns 204. |
| `PATCH /v2/team/members/:accountId` | Send `{ role }`, either `admin` or `member`. Returns `{ member }` with the same fields as the roster. |
| `DELETE /v2/team/members/:accountId` | Removes a member or leaves the team. Returns 204 when the tenant enforces the removal. Add `?revokeKeys=true` to revoke API keys created by that person. Other team resources stay with the team. |

An invite can be accepted once and expires after seven days. Teams have at most 50 pending invites and 100 members
plus pending invites. Send limits are 30 per team per rolling hour and 200 per rolling day, with a minute between
resends. A full team email budget skips creation with reason `limit` or refuses a resend with 429 and `Retry-After`.
Once 1,000 invite emails across all teams are queued in a rolling day, creation and resend still return a working
link with `emailStatus: "failed"`. Without an email binding, links work with `emailStatus: "not_configured"`.

| Console ingress route (behind `TEAMS_ENABLED`) | Request and result |
| --- | --- |
| `GET /console/auth/teams` | Signed-in memberships as `{ teams: [{ id, name, role, memberCount, active }] }`. |
| `POST /console/auth/teams/switch` | Send `{ teamId }`. Returns `{ team }` and sets the cookie for that team. |
| `GET /console/auth/invites/:token` | Public status (`valid`, `expired`, `revoked`, `accepted` or `not_found`) and `signedIn`. Valid invites include team name, invited email, role, expiry and `emailSignup`, a boolean indicating whether this deployment can send verification email for password signup. For a valid invite, `signedIn` is null or `{ name, email, matches, verified }`. A verified address matches, as does a password account’s own address awaiting verification. Known invites include the inviter. With Teams off this lookup returns 404 `teams_disabled`. |
| `POST /console/auth/invites/:token/accept` | Requires verified ownership of the invited address. Returns `{ team }` and switches the cookie to the joined team. |

The ingress requires same-origin console mutations. A signed-out person can pass `teamInvite` with password
signup or sign-in, or when starting Google or GitHub sign-in. Any provider-verified address can accept, including
a GitHub secondary. Google sign-in uses the invited address as a login hint when the lookup succeeds.
When email is configured, password signup with the invited address returns 201 `{ next, pendingVerification: true }`.
The account receives its first membership and team session when it verifies the address. Until then, password
sign-in with a live pending invite returns 403 `team_invite_email_unverified` with `next` and no session cookie.
Invite failures return to `/console/invite/<token>?error=<code>`. A pending hosted MCP authorization takes precedence
in the OAuth callback. Removing a
person cuts off their hosted MCP and REST OAuth access and refresh. Removing or demoting a founder invalidates
older grants and unused codes that predate the change and have no account ID.

Hosted MCP consent preselects the active team. ChatGPT connects to one chosen team per connection to
preserve its published tools. Other hosted MCP clients can choose one, several or all current teams.
Switching teams in the console leaves the connection unchanged. Reconnect to change the selection.

For multi-team grants, call `list_connected_teams` with `{}` to get the approved names and IDs. Pass one
`teamId` to every other tool, including `whoami`. Send separate requests for different teams. These grants
work only on `/mcp` and `/v2/mcp`. Use the skill tools for team-specific skills. Losing access to any selected
team invalidates the shared grant. Reconnect to continue with the remaining teams.

Credential scopes apply to every team on the grant. To opt in, choose only teams you administer.
Losing admin rights on any selected team invalidates a credential grant. You can still connect teams
where you are a member by leaving credential access unchecked.

| Teams errors (behind `TEAMS_ENABLED`) | HTTP status and meaning |
| --- | --- |
| `team_name_invalid` | 400, invalid team name |
| `team_member_not_found`, `team_invite_not_found` | 404, unknown member or invite |
| `team_invite_wrong_account`, `team_invite_email_unverified` | 403, another address owns the invite or the matching password email still needs verification |
| `team_invite_email_signup_unavailable` | 409, this deployment cannot send a verification email for password signup through an invite |
| `team_last_admin`, `team_invite_used` | 409, the change would leave no admin or the invite was consumed |
| `team_full`, `team_membership_limit` | 409, the team has 100 members or the person already belongs to 50 teams |
| `team_invite_expired`, `team_invite_revoked` | 410, the invite expired or the link was revoked or replaced |
| `team_invite_rate_limited` | 429, retry the resend after `Retry-After` seconds |
| `team_change_pending`, `updating` | 503, retry while a membership change is syncing or a Durable Object is updating |

### Tenants, Keys, Providers, Billing & Definitions
- `POST /v2/tenants` (admin): `{ name, initialCreditsUsd?: number }` -> `{ tenantId, name, apiKey, balanceUsd }`
- `GET /v2/me`: `{ tenantId, name, balanceUsd, tier, busyAgents: { active, limit, queued }, starterCreditUsd, starterCreditModel, defaultModel, accountDefaultModel, platformDefaultModel, anthropicOrganizationId, anthropicWorkspaceId }`. The last two are the account's ids on the Claude Managed Agents facade (`/anthropic`): a UUID and `wrkspc_…`, derived from the tenant id and stable; Anthropic's Terraform provider takes them as `organization_id` and `workspace_id`.
  `defaultModel` is what an agent that follows the default runs on now (V2-L15): the account default, else the
  starter credit's model while the account has only starter credit, else the platform default. `accountDefaultModel`
  is the account default as set (`null` when none), `platformDefaultModel` the platform's.
- `POST /v2/onboarding/events` (scope `tenant:read`, no OAuth, agent or repository tokens) accepts
  `{ visit, events: [{ flow, type, target, option?, value?, progress?, ms? }] }` with 1–20 events per batch.
  Use a random visit ID per page load (8–32 lowercase letters or digits), fixed IDs and numeric measurements
  only. Send the length of free text. Returns `202 { recorded: n }` or `400 invalid_request` naming the invalid
  field. See [Get started onboarding](MONITORING.md#get-started-onboarding) for event types and fields.
- `GET /v2/settings` (scope `tenant:read`) / `PATCH /v2/settings` (full access): account settings, OAuth refused as on
  `/v2/me`. Includes the default model (V2-L15), setup state (V2-L20) and `webProviders`.
  PATCH accepts `{"webProviders":{"enabled":true,"order":["context","firecrawl"]}}` or `{"webProviders":null}`.
  Both properties are optional. A supplied order is a nonempty, unique subset in preference order.
  The object replaces the previous setting. Null resets it. An older account object refuses the write with
  `updating` during rollout.
  ```json
  { "defaultModel": "anthropic/claude-sonnet-5-5", "platformDefaultModel": "azure/gpt-6-luna",
    "effectiveDefaultModel": "anthropic/claude-sonnet-5-5", "defaultModelAvailable": true,
    "agents": { "followDefault": 12, "ownModel": 430, "ownModelInKeySet": 3 },
    "setup": "done", "firstApiKeyRunAt": 1796310245000 }
  ```
  `GET /v2/settings` includes `runLimits` when set. `PATCH /v2/settings` accepts just
  `{"runLimits":{"maxCostUsd":2,"maxOutputTokens":20000}}`. This replaces the account's run defaults.
  Send `{"runLimits":null}` to clear them or omit `runLimits` to keep them.
  `defaultModel: null` follows the platform default, or, while the account has only starter credit, the model that
  credit pays for (`starterCreditModel` is set then). `agents` counts every agent of the account: those that follow
  the default, those with a model of their own, and how many of those use a model key set. `PATCH` takes `{ "defaultModel": "<model id>" | null }`; a field
  left out is unchanged. The id must be in `GET /v2/models` and available to the account itself (a key in a model key
  set does not count); `camelrun/fast`, `camelrun/strong` and `camelrun/deepseek-flash` work, `camelrun/default` does not (use `null`). Errors:
  `400 invalid_request`, `400 model_not_found`, `400 model_unavailable` (with `unavailableReason`, as in
  `GET /v2/models`), `400 model_retired` (the requested id has retired and `replacement` names the model to use),
  `503 updating` while the account's runtime is still updating after a deploy. A default saved before retirement
  uses the replacement at run time. Past usage retains its original model and price. If the default can't run
  (for example, its key was removed), `GET` returns `defaultModelAvailable: false` and `defaultModelUnavailableReason`.
  On an account with only starter credit, a default that credit doesn't pay for (and no key of the account's own for
  its provider) is `defaultModelUnavailableReason: "starter_credit_only"`; `PATCH` still accepts it.
  The default applies to agents that follow it and to `POST /v2/runs` and `POST /v2/runs/text` without a `model`; not
  to `/v2/decisions`, which keeps its own default.

  Get started (V2-L20). `setup` is `"skipped"` or `"done"` once the account skipped or finished Get started, and
  `null` before that or once cleared. `PATCH` takes `{ "setup": "skipped" | "done" | null }` (with or without
  `defaultModel`) and keeps it on the account, so every browser and device sees it; anything else is
  `400 invalid_request`. The response carries the stored `setup`: a `PATCH` saved it only if that equals what it sent
  (a Worker rolled back to an older release answers 200 and drops the field). `firstApiKeyRunAt` (ms) is when the
  account first started a run with an API key or an agent token, `null` when it hasn't since this field was added:
  runs before that aren't counted, so an account made before it reads `null` until its next such run (keep inferring
  from its agents there). It is set once and never changes. It marks the request, not the run's outcome: a run that
  then fails (no credit, a provider error, a `PUT` refused by the daily run quota) still sets it.
  What counts is a run the request starts and takes a run slot for: `POST /v2/agents/:idOrKey/runs`,
  `PUT /v2/agents/:key` with a `prompt`, the Claude Managed Agents API, the OpenAI Agents API and Hosted MCP, called
  with an API key or, where the route takes one, an agent token. What doesn't: the console's own sign-in keys (named
  `console-session` and `scan-login-session`, and on a self-serve account made before 2026-12-02 the `default` key
  made with the account), OAuth (MCP clients), the admin key, `whileRunning: "steer"`, `POST /v2/runs` and
  `/v2/runs/text`, `/v2/decisions`, voice calls, and runs an agent starts on its own (channels, schedules, triggers,
  workflows, sub-agents). While the account's runtime is still updating after a deploy, both fields are absent
  (unknown, not `null`), and a `PATCH` with `setup` answers `503 updating` and stores nothing. Each `GET`
  also counts the account's agents and checks its default model, so it isn't meant for tight polling.
- `POST /v2/tokens` / `GET /v2/tokens` / `DELETE /v2/tokens/:id`. A new key can't be named `console-session` or
  `scan-login-session` (`400 invalid_request`): those name the console's own sign-in keys.
- `PUT /v2/providers/:provider`: `{ apiKey, baseUrl?: string }`. Provider secrets are sealed with AES-GCM using `VAULT_SECRET` and stored in TenantDO SQLite.
  - `PUT /v2/providers/exa` / `brave` / `parallel` (or `/v2/key-scopes/:scope/providers/...`): the account's own key
    (or `headers`, and an optional https `baseUrl` of its own) for that `web_search` provider. A search on it uses
    that record only, never the platform's key, and costs nothing. An agent with a key scope uses the scope's record
    and, without one, fails with `search_provider_key_missing`; an agent without a key scope and with no record uses
    the platform's key at the platform price. Cloudflare's providers (`cloudflare-*`) always run on camelRun's account.
  - `PUT /v2/providers/context` or `/v2/providers/firecrawl` takes `{ apiKey }` for the web tools. DELETE removes
    that key. Both support the same key-scoped routes. GET `/v2/providers/context` returns
    `{ provider: "context", apiKeyConfigured, oauth: { configured, connected, status, expiresAt } }` without secrets.
    Timestamps are Unix milliseconds. OAuth is account-wide.
  - `POST /v2/providers/context/oauth/start` returns a console link `{ authorizeUrl }` or 503
    `context_oauth_not_configured`. Open the URL and click Connect with Context.dev in the intended team.
    The console binds the latest attempt to that browser with a ten-minute HttpOnly cookie.
    `GET /v2/providers/context/oauth/callback` consumes state once and exchanges the code with S256 PKCE.
    Success redirects to `/console/models`. Invalid state returns 400 and exchange failure returns 502.
    `DELETE /v2/providers/context/oauth` clears OAuth and pending state, attempts revocation and returns
    `{ deleted: true, revoked }`. A failed revocation leaves encrypted tokens disabled with status
    `pending_revocation`. Repeat DELETE to retry. A rejected refresh grant changes `connected` to
    `reconnect_required` in the status field. Otherwise an unlinked account shows `disconnected`.
    Context.dev revocation covers other grants on the same connection too.
  - Hosted MCP uses `admin_providers_read` action `get_context` and `admin_providers_write` actions
    `put_provider`, `delete_provider` (provider `context` or `firecrawl`), `start_context_oauth` and
    `disconnect_context_oauth`. Writes require `confirm: true`.
  - `PUT /v2/providers/browser-use` (or `/v2/key-scopes/:scope/providers/browser-use`) takes `{ apiKey }` for
    Browser Use Cloud sessions. The key is sealed and write-only. Scoped sessions require their own record.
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
- `GET /v2/billing`: `{ balanceUsd, monthlyCapUsd, monthSpendUsd, starterCreditUsd, starterCreditModel, defaultModel, busyAgents: { busy, limit, queued }, infraCreditUsd?, autoTopUp?, usage?: [...], recent?: [...], nextCursor?, monthlyCapControl? }`
  - `recent` is one page of the credit ledger, newest first in the order entries were recorded (V2-L18): `{ id,
    refId, amountUsd, kind, note, costSource?, createdAt, agentId?, agentKey? }`, `kind` one of `usage`, `topup`,
    `purchase`, `grant`, `refund` (`costSource` on OpenRouter usage rows is `"openrouter"` when billed from OpenRouter request or generation data, or `"estimate"` when computed from a price table, covering the model cost portion). `?limit=` sets the page size (1–200, default 50). `nextCursor` is opaque: pass it back as
    `?cursor=` for the next page; `null` means there is no more. An entry recorded while you page lands on a new first
    page, so a cursor never repeats or skips one. `?detail=false` omits `usage` and `recent` (unless `limit`/`cursor`
    asks for a ledger page). A bad `limit` or `detail` is `400 invalid_request`; an empty or altered `cursor` is
    `400 invalid_cursor`. Hosted MCP `get_billing` returns the compact summary by default (`detail: false`) and takes
    `detail: true`, `limit`, and `cursor` (for API keys: an OAuth session, which consented to managing agents and not
    billing, does not list it; its `whoami` shows the balance). Only REST includes the optional `monthlyCapControl` field.
  - A `usage` entry charged to an agent has `agentId` and `agentKey`, the agent's key now (`null` once it is deleted):
    its model calls, workflow VMs, web searches, browser time, compaction, dreaming and voice calls, past entries
    included. When the response has `nextCursor` (a string or `null`), an entry without `agentId` has no agent on
    record: one-off runs, decisions, media, a charge an operator settled by hand, and every funding entry.
  - For up to a day after a deploy, an account whose data still runs older code answers without `nextCursor` and
    without agent fields: up to `limit` of its newest 50 entries, by `createdAt`. Treat a missing `nextCursor` as
    "unknown", not as "no more", and the agent as unknown on every entry. A `cursor` on such an account is
    `503 updating`; retry later.
  - `monthlyCapControl` has `selfServe`, `minUsd: 1` and `maxUsd: 10000`. Internal and configured first-party
    reserve accounts have `selfServe: false`. GET omits `monthlyCapControl` if the controls cannot be read.
- `PATCH /v2/billing` (scope `billing:write`) takes `{ monthlyCapUsd, confirm? }` and returns
  `{ monthlyCapUsd, monthlyCapControl }` (V2-L24). Send a JSON object with a whole-dollar cap from $1 to $10,000.
  When supplied, `confirm` must be a boolean. Unknown fields and invalid values return `400 invalid_request`.
  - Any `billing:write` key can raise or lower the cap. Every raise requires `confirm: true`.
    Setting a cap on an unlimited account counts as lowering it.
    OAuth and agent tokens receive `403 forbidden`. The key must still have write access when the change is applied.
    A key revoked before then receives `401 unauthorized`. Each change writes one ops audit entry.
  - Lowering the cap needs confirmation only when the proposed cap is at or below the eight-decimal month-to-date
    spend used for funding admission. In that case, `blocksNow` is true. At the cap, new runs on included models stop
    until 00:00 UTC on the first of the next month. Agents on the account's own model key keep running.
    `409 confirmation_required` includes `effect` beside `error`. Its `message` describes the change and
    `monthlyCap: { fromUsd, toUsd, direction, roomUsd, monthSpendUsd, blocksNow, resetsAt }`
    gives the spend room and next monthly reset (ISO UTC). Send the same cap with `confirm: true` to apply it against
    current spend. Sending the current cap returns 200 without an audit entry only for a valid self-serve value.
  - Whole-dollar caps above $10,000 return `400 cap_above_self_serve_max`, even when resending a support-set cap.
    Managed accounts receive `409 cap_managed_by_camelrun`. Contact support@camelai.com for either change.
  - For up to a day after deploy, PATCH on an older account object returns `503 updating`.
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
    `503 updating`. Without `by` or `agent` the response is exactly as before.
- `POST /v2/billing/credits` (admin/topup): `{ amountUsd, refId, note? }` -> `{ balanceUsd }`
- `POST /v2/billing/checkout` (tenant authentication): `{ amountUsd }` -> `{ url }`. Buys $5–$1,000 in whole cents, plus a 5.5% fee rounded to cents. Redirect to Stripe's returned Checkout URL; only the paid webhook adds credit.
- The billing summary includes `autoTopUp` when the tenant's Durable Object has `STRIPE_AUTO_TOP_UP=on` or has an auto top-up row.
  With the flag on and no row, reads return defaults with revision 0 and create no table or row.
  The fields are `revision`, `enabled`, `thresholdUsd`, `amountUsd`, `card` (brand and last4, or null), `offReason`, `locked`,
  `pending` (null, `charging` or `unconfirmed`), and `capReached`. The last field is true while enabled and this
  month's spend is at or above a positive monthly cap. Read with a tenant key with `billing:read`.
  `offReason` is null when charging is on, or when it is off with nothing to report. Otherwise it is `turned_off`, `declined`,
  `authentication_required`, `expired_card`, `charge_failed`, `unconfirmed`, `card_removed`, `cap_removed`,
  `refunded`, `disputed` or `suspended` (an operator or automatic suspension turned it off; an earlier reason is kept
  when it was already off).
- `GET /v2/billing/auto-top-up` returns that same state object. Any tenant API key can read it, regardless of scope.
- `PATCH /v2/billing/auto-top-up` accepts `enabled?`, `thresholdUsd?`, `amountUsd?`, and `revision?` and returns the state.
  To turn on from off, send `{"enabled":true,"revision":N}` with the revision you read. You may include settings in the same PATCH.
  Settings, card and lock writes advance the revision. A missing or stale revision on turn-on returns `409 auto_top_up_changed`
  with the message “Auto top-up changed since this page loaded. Reload it and try again.” Turning off requires no revision.
  Use whole cents. The threshold is $1–$1,000 (default $5). The purchase is $5–$1,000 (default $20), at least the
  threshold. Stripe adds the usual 5.5% purchase fee. Turning on from off can charge the card immediately.
  Repeating turn-on or saving settings while on starts no charge. Each new usage ledger entry checks the balance.
  An unsent charge uses the amount and card saved at send time. Manual suspension blocks new charges. A credit landing never starts a charge.
  Any tenant API key, regardless of scope, may send `{"enabled":false}` alone.
- `POST /v2/billing/auto-top-up/card` returns `{url}` for a separate Stripe card setup page.
  `POST /v2/billing/auto-top-up/card/complete` accepts `{sessionId}` from the return URL. Only the latest page can
  complete. Saving a card clears any card-failure reason and preserves the settings and enabled state. `DELETE /v2/billing/auto-top-up/card` removes the
  saved card and turns charging off. Complete and delete return the state.
- These routes require a tenant API key. Turning on, changing the threshold or amount, and all three card routes
  require a caller that `TenantDO.canEnableCharges` accepts. It refuses every caller until the founder decides who
  may enable charges. Keep `STRIPE_AUTO_TOP_UP` unset until that rule lands. Errors include `400 invalid_request`, `403 auto_top_up_forbidden`,
  and `409` with `card_required`, `monthly_cap_required`, `charge_unconfirmed`, `auto_top_up_locked` or
  `card_setup_mismatch` (also when auto top-up changed while the card page was opening, so a slow Stripe answer can't
  replace a newer card page). Card setup returns `stripe_unavailable` for an unavailable Stripe configuration (503)
  or an unexpected Stripe response (502). With the flag on, a tenant awaiting the new RPCs returns `503 updating`.
- With the Worker flag unset, only the GET and an exact `{"enabled":false}` PATCH are forwarded for a tenant key.
  Failed authentication and all other auto top-up routes, including ops unlock, return the usual route 404.
  A tenant object with the flag unset serves these two requests only if its row exists. A `{"enabled":false}` on an
  account with no row returns the default state and creates nothing, whatever the flags say.
  A dispute is recorded whatever the flags say: with no row it waits in the tenant object, invisible, and locks the
  row when one is created. It still reconciles outstanding
  attempts, records dispute locks and turns charging off for an automatic refund or cap removal. New charges stop as
  each object updates, within 24 hours. Keep the dispute subscription while any account might be enrolled. After
  the first enrollment, use the flag to stop charging and keep this release as the oldest supported code version.
- `POST /v2/admin/ops/account/auto-top-up/unlock` accepts `{tenantId, reason, revision, attemptId?}` with admin authentication.
  `revision` is the one you read; a different one returns `409 auto_top_up_changed`, so a replayed unlock can't clear
  the lock of a newer dispute. It clears the dispute lock. After checking the charge in Stripe, ops can also clear the unconfirmed attempt by
  supplying its exact `attemptId`. A missing or different ID preserves the attempt and its lookup. An open charge
  stays pending. The audit records the operator, reason, previous lock and any cleared attempt ID. Unlock returns
  the state and leaves charging off.
- `POST /v2/billing/stripe/webhook` (Stripe signature authentication): receives paid Checkout/PaymentIntent events, refunds and disputes.
  A purchase dispute opening locks the tenant if its object has the flag on or already has an auto top-up row.
  If the object skips the lock or lacks the dispute method, the webhook returns 503 with the Worker flag on and acknowledges
  delivery with it unset. An opening without a PaymentIntent is acknowledged.
  A verified automatic refund or lost dispute turns charging off even before the original credit arrives. Stripe receives
  `503 stripe_payment_pending` until the debit can be recorded. Automatic purchases accept both `dp_` and `du_` dispute IDs for debits.
  Manual purchases require `dp_`.
  Purchase credit is idempotent by PaymentIntent. An automatic payment's customer must match the saved or attempt customer,
  otherwise the DO refuses the credit with `502 stripe_credit_conflict` and alerts ops. See [v2 billing setup](../../docs/operations/billing.md#v2-credit-purchases) for secrets and event subscriptions.
- `PUT /v2/definitions/:slug` / `GET /v2/definitions` / `GET /v2/definitions/:slug` / `DELETE /v2/definitions/:slug`
  - OAuth callers can use the `PUT` with both `agents` and `credential:write`.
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
  - `If-None-Match: *` makes the `PUT` create-only (V2-L22). When the slug exists it is `412 definition_exists` and
    nothing changes; otherwise the definition is saved and the answer is the same as a plain `PUT`'s. Two create-only
    `PUT`s for one new slug get one `200` and one `412`. A deleted slug can be created again. Any other
    `If-None-Match` value is `400 invalid_request` (there are no ETags). Without the header the `PUT` upserts, as
    before. For up to a day after a deploy, an account whose data still runs older code answers a create-only `PUT`
    with `503 updating` and saves nothing.
- `GET /v2/models` (scope `models:read` or `agent:read`): the models the account can use now, as one array of full
  objects `{ id, aliases?, provider, modelId, reasoning, contextWindow, maxTokens, input, cost, pricingNote?, pricingUrl?, available, unavailableReason? }`
  (`cost` in USD per million tokens, or `null` for `openrouter/*` models with `pricingNote: "At cost via OpenRouter"` and `pricingUrl: "https://openrouter.ai/models"`). Filters, all optional: `provider`, `q` (case-insensitive text the id or an alias must
  contain), `reasoning=true|false`, `keyScope`, and `include=unavailable` (or `available=false`) to add the models the
  account cannot use, each with its `unavailableReason` (see docs/guides/models-and-keys.md). `?limit=` or `?cursor=`
  opts into a page instead of the array: `{ defaultModel, total, nextCursor?, models }`, `limit` 1–100 (larger is
  capped at 100, default 30), `nextCursor` passed back as `cursor` (absent on the last page), `total` the count that
  match the filters, `defaultModel` the model an agent that names none runs on. `detail=false` (paged or not) gives compact
  entries `{ id, aliases?, provider, modelId, reasoning, contextWindow, cost: { input, output } | null, pricingNote?, pricingUrl?, available, unavailableReason?,
  replacement? }`. A page is an offset in catalog order, so it can shift if your provider keys change while you page.
  A bad `limit`, `reasoning` or `detail` is `400 invalid_request`; a bad `cursor` is `400 invalid_cursor`. Hosted MCP
  `list_models` takes `provider`, `query`, `reasoning`, `available`, `keyScope`, `limit`, `cursor` and `detail` and always returns
  a page, compact unless `detail: true`. The whole unpaged list was 331 models and 88,742 characters (Dec 2026), more
  than an agent's tool output can take.
- `GET /v2/presets` -> `{ presets: [...] }`; `GET /v2/presets/camelrun/coder` -> one preset (`404 preset_not_found`
  otherwise). Built-in agent configurations, the same on every account and not editable (unlike definitions):
  `{ slug, title, description, model, builtins, instructions, outputSchema }`. `camelrun/coder` (default model
  `azure/gpt-6.2-sol`, builtins `files` and `bash`) works on a new branch `camelrun/<task>`, follows the repository's
  `AGENTS.md`/`CLAUDE.md`, runs its tests, commits, pushes, opens a pull request with `gh`, and answers
  `{ prUrl, branch, summary, testsPassed }`. `camelrun/coder-patch` is the patch-only variant: works in a read-only
  clone without pushing or opening a PR, commits locally, and answers `{ branch, head, base, summary, testsPassed }`.
  Hosted MCP's `delegate_task` and `POST /v2/coding-tasks` use them; through `/v2/agents`, put its fields on
  `PUT /v2/agents/:key` (with `githubRepos`) and send each task with its `outputSchema`. Needs `agent:read`.
- `POST /v2/coding-tasks` (scopes `agent:admin` and `agent:run`, tenant API key): `{ repo, task (or prompt), mode?: "pr" | "patch", budgetUsd?, model?, preset?, credential?, notify?, requestId?, wait?, waitSeconds? }` -> `202` (`200` on `requestId` retry or settled wait; `wait: true` / `waitSeconds` is capped at `45` s and returns `202` if still running at the deadline) with `{ taskId, agentKey, runId, status, done, mode, branch, repo, preset, budgetUsd, ... }`.
  - Default `mode: "pr"` reuses `coder-<owner>--<name>` with `camelrun/coder` and requires a stored GitHub credential (`404 github_credential_not_found` otherwise).
  - `mode: "patch"` reuses `patch-<owner>--<name>` with `camelrun/coder-patch` and a `readOnly: true` clone (no stored credential needed for public GitHub repositories; private repositories resolve a stored credential read-only for git clone/fetch only, never setting `GH_TOKEN`/`GITHUB_TOKEN` and setting `remote.origin.pushurl = disabled://push-disabled`; if GitHub's visibility probe fails transiently and no stored credential exists, returns `503 github_probe_unavailable`). Answers `{ branch, head, base, summary, testsPassed }` (no `prUrl`); retrieve changes via `GET /v2/agents/:key/runs/:runId/artifacts` (`kind=patch|diff`). Invalid `mode` returns `400 invalid_coding_mode`.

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
  - A repo camelRun provisioned for an agent carries `ownerAgentId`: deleting that agent deletes the repo when nothing
    else uses it (see `DELETE /v2/agents/:idOrKey`).
- `GET /v2/repos/:repoId/files?at=&path=` / `POST /v2/repos/:repoId/write` / `GET /v2/repos/:repoId/ls` / `POST /v2/repos/:repoId/grep` / `POST /v2/repos/:repoId/restore` / `GET /v2/repos/:repoId/history`
- `POST /v2/repos/:repoId/fork`: `{ name?, sourceRef?, atCommit?, shallow? }` -> `201` new forked repository (`shallow: true` creates a single root commit at that tree with no parent history and hands over only reachable pending objects; Cloudflare camelFS backend only; pin `atCommit` if retrying against a moving `sourceRef`). Not idempotent: each call creates a new repository.
- **Large files.** `POST /v2/repos/:repoId/write` takes its file bytes inline (`content`, `base64`) and is at most
  32 MiB of JSON (`413 request_too_large`): the write reaches the repo's Durable Object in one RPC, whose serialized
  arguments Workers caps at 32 MiB. Larger files go up first, one per request, and the write names them:
  - `PUT /v2/repos/:repoId/blobs/:hash` with the raw bytes as the body and a `Content-Length` header, where `hash` is
    the file's object hash: lowercase hex SHA-256 of `"blob <size>\0"` followed by the bytes (Git's blob hash, with
    SHA-256). -> `201 { hash, size, stored: true }`, or `200 { ..., stored: false }` when the bytes were already
    stored. The bytes stream into R2 and are hashed on the way: neither the Worker nor any RPC holds the file. Bytes
    that do not hash to `hash` are refused (`422 blob_mismatch`). Every upload sends the whole file, even one camelRun
    already stores: objects are shared by all tenants, so a repo may name a hash only after its caller proved it has
    the bytes.
  - Then `POST /v2/repos/:repoId/write` with `{ "puts": [{ "path": "data/big.bin", "blob": "<hash>", "mode"? }] }`,
    alongside inline puts, deletes and moves if wanted. A hash never uploaded to this repo (and in none of its
    trees) is `404 blob_not_uploaded`. When the holder's sandbox is running, its camelfsd fetches the file by hash.
  - **At most 500 MiB per file** (`413 file_too_large`). That is the request body run.camelai.com's Cloudflare plan
    accepts (measured: 499 MiB reaches the Worker, 501 MiB is refused at the edge), and it stays under the 512 MiB a
    sandbox checkpoints for one file (camelfsd `MaxDeltaFileBytes`), so an uploaded file can be changed in a sandbox
    and committed again. Uploads count toward the tenant's storage.
  - Reading: `GET /v2/repos/:repoId/files` answers a file over 32 MiB only in ranges, `offset` and `limit` of at most
    8 MiB each, read from R2 by range (`413 file_too_large` otherwise); smaller files read whole as before. The answer
    rides one RPC capped at 32 MiB, so a larger file could never be answered whole. Ranges are always `base64` (a
    range may split a UTF-8 character), and `binary` describes the whole file.
  - A write into a running sandbox (`holder` set while it runs) names at most 512 MiB of uploaded files
    (`413 payload_too_large`): the sandbox's camelfsd fetches each one into memory and writes it into its writable
    layer. The repo's ref stays locked while it does (seconds for 100 MiB). Split larger seeds into several writes,
    or seed without a running sandbox.
  - The writable layer of a running sandbox is on its container's disk and empties only when the sandbox stops:
    files written into a live sandbox (by commands or by writes naming its holder) take room there. It shares the
    disk with the image, `/tmp`, package caches and the environment's layers, so it holds what is free of 8 GB
    (`standard-1`), 12 GB (`standard-2`, the default), 16 GB (`standard-3`), 20 GB (`standard-4`) or the
    custom disk (up to 40 GB) once those have taken theirs, less 576 MiB the sandbox holds so that a full workspace can still be checkpointed
    (`df -h /workspace` shows it), not 512 MiB. Past it a write fails with `no space left on device`
    (`apply_ops_failed` for a write naming the holder). Where the disk cannot hold an overlay layer (a data directory
    not on ext4, xfs or btrfs, or with under 1.5 GiB free), and in a daemon shared by several VMs (not
    `--container-process-scope`), it is a 512 MiB RAM tmpfs, as before; `fsMode` on mount
    says which (`rofuse_kernel_overlay_disk` or `rofuse_kernel_overlay_tmpfs`). A checkpoint commits files up to
    512 MiB each; a larger file stays in the sandbox and is listed in the checkpoint's skipped files. Committed files
    are read lazily from R2 and take no room in the layer until they change, so seed large data without `holder`
    (or before the sandbox starts).
- **Repository-scoped tokens (`/v2/repos/:repoId/tokens`)**: short-lived, revocable bearer tokens (`cr_repo_<tenantId>.<shortId>_<secret>`) scoped to one repository in `read` or `write` mode so a CI job, sandbox, or local tool can reach that repository without a tenant API key.
  - **Management (tenant API key with `repo:write`, OAuth/agent/repo tokens refused with `403`)**:
    - `POST /v2/repos/:repoId/tokens` `{ mode: "read" | "write", ttlSeconds?: number, label?: string }` -> `201 { id, token, repoId, mode, label, createdAt, expiresAt, createdBy }` (`Cache-Control: no-store`). The raw `token` is returned once at mint and only its SHA-256 hash is stored in `TenantDO` SQLite.
    - `GET /v2/repos/:repoId/tokens` (`?includeRevoked=1`) -> `200 { tokens: [{ id, repoId, mode, label, createdAt, expiresAt, createdBy, revokedAt, lastUsedAt }] }` (`Cache-Control: no-store`; metadata only, never the token or hash).
    - `DELETE /v2/repos/:repoId/tokens/:tokenId` -> `200 { id, repoId, revoked: true, revokedAt }`. Deleting a repository (`DELETE /v2/repos/:repoId` or agent-owned repo cleanup) also deletes all tokens for that repository.
    - **Revocation with minting key**: revoking, deleting, or rotating the tenant API key that minted a repository token (including via `DELETE /v2/tokens/:id`, operator key revocation, or team-member removal) immediately invalidates all repository tokens minted by that key (`401`).
  - **TTL policy & limits**: `ttlSeconds` defaults to `3600` (1 hour), minimum `60` seconds (1 minute), maximum `86400` seconds (24 hours). Out-of-range or non-integer values return `400 invalid_request` (never silently clamped). Reasoning: 60 s avoids clock-skew/RTT failures on short one-shot jobs; 1 hour covers most local tool runs, sandbox syncs, and CI builds without requiring an explicit TTL while bounding leak exposure; 24 hours covers multi-hour CI/eval runs across retries while remaining revocable and single-repo scoped (renewal is a cheap `POST` with a tenant key). Each repository holds at most `100` active (unrevoked, unexpired) tokens (`409 repo_token_limit`); expired tokens are rejected at verification and cleaned up lazily plus via a scheduled `TenantDO` sweep.
  - **Authorization & default deny**:
    - `read` tokens allow only single-repo reads on their own `:repoId`: `GET /v2/repos/:repoId` (omitting internal `lineage` and `ownerAgentId`), `/files`, `/read-all`, `/ls`, `POST /grep`, `GET /history`, and `GET /diff`.
    - `write` tokens additionally allow single-repo writes on their own `:repoId`: `PUT /v2/repos/:repoId/blobs/:hash`, `POST /write`, `POST /refs`, `POST /lease`, and `POST /restore`.
    - Everything else returns `403 forbidden`, including `POST /v2/repos`, `GET /v2/repos`, `DELETE /v2/repos/:repoId`, `POST /v2/repos/:repoId/fork`, `/v2/repos/:repoId/tokens*`, Hosted MCP, and all non-repo routes. Presenting a token on a different, differently cased, percent-encoded, or nonexistent `repoId` returns `403 forbidden` without checking whether that repository exists. Query `?token=` auth is never accepted for `cr_repo_` tokens on any route (`401`, rejected before any DO lookup).
    - Logs, `ops_audit`, and Analytics Engine events (`repo_token_minted`, `repo_token_revoked`) record only the token ID (`rtok_...`), never the secret. Writes and restores authenticated by a repository token always force commit `author` to `repo-token:<tokenId>` (ignoring any caller-supplied `author`; put caller details in `message`), and prefix any supplied lease `holder` with `repo-token:<tokenId>:` so a repository token cannot release or write through another principal's lease.

### Proxied credentials (`/v2/credentials`)

A credential's value never enters the sandbox. The sandbox sees an environment variable holding a placeholder
(`camelrun_ph_…`). The egress gateway puts the value in the placeholder's place only on HTTPS requests to the
credential's `allowedHosts`, and only in the parts of the request its `inject` allows. Guide:
[`docs/guides/proxied-credentials.md`](../../docs/guides/proxied-credentials.md).

**Auth.** Native credential routes accept tenant API keys and tenant OAuth grants. Agent and repository tokens get a 403.
- `credential:read` grants metadata and audit access. `credential:write` includes those reads and permits writes.
  A full-access key holds both. Team members cannot grant or mint either scope.
- A connected app must request the scope and a team admin must check the credential box on the consent page.
  Refresh preserves the approved scopes. Reconnect to add one. Demoting the admin blocks use and refresh of
  credential grants. On Hosted MCP, request `agents` or `mcp` too and use
  [`credentials_read` and `credentials_write`](../../docs/guides/mcp-server.md#credentials-and-vaults).
- OAuth attachment changes on `PUT /v2/agents/:key` and `PUT /v2/definitions/:slug` require `agents` and
  `credential:write`. Hosted MCP requires `agents` or `mcp` plus `credential:write`, including when creating
  an agent from a definition with credentials. API keys can attach with either credential scope and the
  appropriate agent or definition permission.
- `githubRepos[].credential` still requires either credential scope for API keys. Over Hosted MCP, only a
  team admin's OAuth grant (or an account without teams) can use a stored GitHub token by name.
- The vendor REST routes under `/anthropic/v1/vaults` and `/openai/v1/vaults` require tenant API keys.
  The same credential scopes apply alongside the vendor route permissions. Connected apps use the Hosted MCP tools.

**Routes**

- `PUT /v2/credentials/:key` creates or updates a credential.
  - The key matches `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`. `If-None-Match: *` makes the request create-only (`409 credential_exists`).
  - Body: `{ value?, awsRoleArn?, envName?, allowedHosts?, inject?, description?, metadata? }`. Unknown fields are a 400.
  - A new key needs `envName`, `allowedHosts` and exactly one of `value` or `awsRoleArn`. Omitting both gives `400 credential_value_required`.
  - `awsRoleArn` selects [AWS web identity and SigV4](../../docs/guides/aws-role-credentials.md). The ARN is immutable.
    Use exact CloudTrail, GuardDuty, CloudWatch (monitoring) or S3 hosts. Omit `inject`, `value` and git helpers.
    Reads add `awsRoleArn` and `awsOidc: { issuer, audience, subject }` and return `inject: []`.
    Only tenant API keys can edit a role's hosts. The sandbox uses its placeholder as an SDK access key ID
    with a dummy secret or sends it as a bearer value. Signed AWS errors return the status with an empty body.
  - On an existing key, the PUT changes only the fields it names. A `value` rotates the credential. The answer is 201 on create and 200 otherwise.
  - OAuth requests that change `allowedHosts` or `inject` must include a replacement `value` in the same PUT.
- `GET /v2/credentials?limit=&cursor=` lists credentials (`{ credentials, next }`).
- `GET /v2/credentials/:key` reads one; `DELETE /v2/credentials/:key` deletes it (`{ key, deleted: true }`).
- `GET /v2/credentials/:key/audit?limit=&cursor=` returns admin events, newest first: create, update, rotate, delete, attach and detach.
  - Each event has `{ id, at, actor, action, credential, credentialId, scope?, fields?, env? }` and never a value.
  - `actor` identifies the API key (`key:<id>`) or OAuth grant (`oauth:<id>`).
  - The events outlive a delete.
- **Reads** return `{ key, id, envName, allowedHosts, inject, description, metadata, createdAt, updatedAt, rotatedAt }`. No read returns the value, a sealed form of it or a placeholder.

**Fields**

- `value`: 8 to 8192 characters, with no line break or NUL.
- `envName`: the default sandbox variable. Credential variable names follow the vault rules, and also refuse `GIT_CONFIG_*`, `GIT_ASKPASS`, `SSH_AUTH_SOCK`, `CMA_*` and `OAI_*`.
- `allowedHosts`: 1 to 100 host names. `*.example.com` matches subdomains, not the apex. Refused:
  - IP addresses, ports, schemes and paths;
  - internal names (`localhost`, `*.internal`, `*.local`, ...);
  - an ICANN public suffix as a host;
  - a wildcard over a public or platform suffix (`*.com`, `*.co.uk`, `*.workers.dev`, `*.github.io`, `*.amazonaws.com`, ...).
  - Exact platform hosts such as `httpbin.org` or `myapp.workers.dev` are allowed.
  - There is no unrestricted credential.
- `inject`: a nonempty subset of `header`, `query`, `body` and `basic`, default `["header"]`.
  - `query` substitutes in query parameter values only (re-encoded), never in a name or the path.
  - `basic` substitutes inside `Authorization: Basic`.
  - The query string reaches the upstream's logs and Cloudflare's subrequest logs, so prefer headers.
- **Identity:** `id` (`crd_…`) is minted at create and never reused. After a DELETE and a new PUT of the same key, agents bound to the old record get 502s until they are upserted again.

**Attachments**

- `credentials: [{ credential, env?, git? }]` goes on `PUT /v2/definitions/:slug` and `PUT /v2/agents/:key`. A plain string is a key.
- Send `credentials: []` to detach all direct credentials. Send a shorter list to keep selected keys.
  An agent update can omit the field to keep it. A definition upsert replaces the whole definition.
- An agent's list is merged over its definition's by variable name. `{ env, credential: null }` removes an inherited variable. A variable named twice in one list is a 400.
- They are resolved at the agent's upsert, like `network` and `sandbox`. Errors:
  - an unknown key: `404 credential_not_found`;
  - a credential none of whose hosts the agent's allowlist `network` reaches: `400 credential_hosts_unreachable`;
  - a variable also in `sandbox.env`: `400 credential_env_conflict`;
  - at most 64 bindings per agent.
- `git: { username }` adds git configuration in the environment (`GIT_CONFIG_COUNT/KEY_n/VALUE_n`):
  - a credential helper for each exact allowed host the network reaches (1 to 16, else `400 credential_git_hosts`);
  - it hands git `username` and the placeholder;
  - it turns on Basic substitution for that binding.
- Reads of agents and definitions return `credentials` as written. Placeholders are never returned (`egressSecrets` is stripped from every read). The operator's `X-Admin-Key` read of an agent is the one exception: it shows `egressSecrets` (names, placeholders and record ids; never a value).
- An update re-resolves the bindings whenever the attachments, `definition`, `network` or `sandbox` change. Without `definition` in the request, an agent made from one gets that definition's current credentials. Channel agents and Hosted MCP agents made from a definition get its credentials the same way.
- An AgentDO that does not echo the bindings and attachments it was sent fails the upsert with `503 sandbox_policy_unconfirmed` (a rollout in progress).
- Changing an attachment replaces the agent's VM (bindings are part of its policy key). Rotating a value or changing a credential's hosts or `inject` reaches running VMs on their next request.
- **Delegation:**
  - an inline child (`delegate`, `spawn_agent`, swarm `{ config }` workers) inherits its parent's bindings;
  - a definition child gets its definition's credentials, plus the session's facade vault bindings;
  - children and forks always get placeholders of their own.

**The gateway**

- **Never substituted:** plain HTTP, an IP address, a port other than 443, a URL with userinfo, the URL path, or an encoding of the placeholder. This holds whatever the VM's network policy says.
- **Host first:** a host the credential does not allow gets the placeholder as it is, even when the credential is deleted (its hosts are kept as a tombstone).
- **Failure:** on an allowed host, a deleted or undecryptable credential fails the request with a 502 naming the variable. The request is not sent.
- **Responses for stored values:** passed on unmodified (status, headers and body), as in Claude Managed Agents. Nothing is masked: an upstream that echoes the value (in a body, a header or a redirect's `Location`) puts it in the sandbox. The sandbox's `Accept-Encoding` is sent as it is. The boundary is the credential's allowed hosts and injection locations.
- **Pre-scan:** a request whose headers, query and body (up to 8 MiB) hold no placeholder skips the credential lookup.
- **Usage:** each use is an Analytics Engine point (`credential_injection`: key, method, location, result, and the host or `<disallowed>`). It never holds a value or a query string.

**Not covered** (no substitution possible):
- SSH, database wire protocols and raw TCP;
- client-side signing with a stored secret, including arbitrary HMAC signing, GCP service-account JWTs, OAuth2 client credentials, mTLS.

Run-scope credentials and `attachedTo` are deferred until live bindings exist.

### OpenTelemetry trace export

Use an account API key with `admin` scope for `GET`, `PUT`, and `DELETE /v2/otel` and `POST /v2/otel/test`.
Add `?agentId=<id>` for an agent override. PUT takes `{ endpoint, headers? }`. Every response masks header
values and includes delivery status. See the [guide](../../docs/guides/otel.md) and [OpenAPI](../../docs/reference/otel.openapi.yaml).

Send an optional W3C `traceparent` header on `POST /v2/agents/:idOrKey/runs` or `PUT /v2/agents/:key` with
a prompt. Use version `00`, lowercase hexadecimal and nonzero trace and parent IDs. Missing or invalid
headers start a fresh trace. A new run saves its trace ID, caller parent ID (if present) and a new
`invoke_agent` span ID. Each exported run span includes `gen_ai.conversation.id` equal to the agent ID.

### Tenant run history

Both reads require `agent:read` on the authenticated tenant. The index follows AgentDO lifecycle reports, so
a new status can take a moment to appear. It covers runs that report after rollout, starting with the first
running, input-required or terminal report. Queued work may have no row yet. Batched followers share the
leader's execution and do not add rows. No historical backfill is performed.

`GET /v2/agents/:idOrKey` returns the current `configHash`. New run records carry the hash captured at submission.
It is the first 16 lowercase hex digits of SHA-256 over canonical agent configuration. Identity, timestamps,
repository location, sealed credentials and secret values are excluded. Header and verification environment
variable names still count. A model or instructions edit changes the hash. Older runs can lack it.

Run, issue, admission event, customer event and user query bounds also accept whole minutes, hours
or days before the request. Both `24h` and `-24h` mean one day ago. For example, use
`?since=-7d&until=-15m` to exclude the latest 15 minutes. Use absolute bounds for a fixed window across pages.

#### GET /v2/runs

Returns `{ runs, nextCursor, count, truncated, scope }`, newest first by `startedAt`, then `runId`, both descending. Pass the opaque
base64url JSON cursor (`{ startedAt, runId }`) back as `cursor` with the same filters. A null cursor ends the list.

| Parameter | Meaning |
| --- | --- |
| `agent` | Agent ID, live key, or un-reused deleted key. If a deleted key is later reused by a live agent, filtering by that key returns only the live agent; query the deleted `agentId` directly for archived runs. |
| `status` | One or more comma-separated values from `queued`, `running`, `input_required`, `completed`, `failed`, `cancelled`. |
| `model`, `errorCode`, `configHash`, `definitionSlug` | Exact matches. |
| `actor` | Exact caller-supplied identity. |
| `userId` or `user` | One end user across linked actors. Supply only one spelling. |
| `userFirstSeenSince`, `userFirstSeenUntil` | Inclusive bounds on the user's first observation, independent of the run window. |
| `goal`, `goalHit` | A goal slug alone lists runs that hit it. Use `goalHit=false` for misses or `true` for hits. Without a slug the flag tests whether any goal was hit. |
| `since`, `until` | Inclusive start-time bounds in epoch milliseconds, ISO dates or ISO timestamps with zone. No default list window. |
| `limit` | 1–200, default 50. |
| `tool`, `errorLayer`, `errorCategory` | Filter by failed tool name, normalized error layer (`api`, `admission`, `model`, `tool`, `harness`, `delivery`), or normalized error category. |

Each item includes `runId`, `agentId`, `agentKey`, `agentDeleted`, `status`, `startedAt`, `endedAt`, `durationMs`,
`model`, `definitionSlug`, `configHash`, `billingMode`, `errorCode`, `providerError`, `error` (`{ layer, category, retryable, rawCode, providerError? }` or null), `failedTools`, `costUsd`, `inputTokens`, `outputTokens`,
`cacheReadTokens`, `cacheWriteTokens`, `vmMs`, `agentMs`, `firstTokenMs`, `firstToolMs`,
`toolCallCount`, `toolErrorCount` and `filesChangedCount`. Times are epoch milliseconds. Missing end times,
latencies and error codes are null. Older reports may have empty dimensions or zero counters. Errors include
only codes of up to 64 characters. Prompts, outputs, tool arguments and error messages stay out of the index.

Each row also has `actor`, resolved `userId`, `goals` (an array of `{ goal, source, at }`) and `consoleUrl`
(the agent's runs page, null for deleted agents). Missing identities are empty strings. `count` is the page
size and `truncated` indicates more results. `scope` reports the applied `filters` and
`timeRange: { since, untilExclusive }` in milliseconds, with null for open bounds.

TenantDO keeps `runs_index` rows after agent deletion, like usage and ledger history.
Live agents display their latest key. Deleted agents display the recorded key and `agentDeleted: true`.
There is no automatic expiry. Tenant-wide purge is deferred to M10.

#### GET /v2/runs/summary

Accepts the list filters except `cursor`. Use `days` (1–365, default 30) when neither time bound is supplied.
With one bound, the other defaults to the epoch or now. `groupBy` accepts `model` (default), `agent` (ID),
`configHash`, `errorCode` (empty for no error), `actor`, `userId` or `day` (UTC YYYY-MM-DD). Unknown parameters and invalid
values return HTTP 400 `invalid_request`.

The response contains `window: { since, until }`, `scannedWindow: { since, until }`, `scannedRows`, `groupBy`, `truncated`, `totals` and `groups`. Only the newest
20,000 rows in the time window are examined before other filters. When that scan cap hits, `truncated` is `true`, `scannedRows` is `20000`, and `scannedWindow` reports the covered sub-window so callers can narrow the window or re-query with `until: scannedWindow.since - 1`.
Groups sort by descending run count, then key. The limit applies to groups only. Each group and the totals
include `key` (`all` for totals), `runs`, `completed`, `failed`, `cancelled`, `active`, `failureRate` (failed divided
by runs, zero for no runs), `costUsd`, the four token counts, `toolCalls`, `toolErrors` and `{ p50, p90 }` for
both `durationMs` and `firstTokenMs`. Percentiles use nearest rank over measured samples, with null for each
percentile when none were measured. Agent groups also include `agentKey` and `agentDeleted`.

Summary `scope` includes the effective time range, filters and `groupBy`. `counts` reports `matchedRuns`,
`failedRuns`, `distinctUsers`, `goalHits`, `groupsReturned` and `groupsTotal`. Groups and totals also include
`distinctUsers`, `distinctActors` and `goalHits`. Agent groups include `consoleUrl`. User groups include
`firstSeen`, `lastSeen` and `aliasCount`.

Use `GET /v2/runs/summary?goal=paid&groupBy=userId` to measure conversion. A summary with `goal` alone
keeps misses in the denominator. Groups and totals include `conversion` with `goal`, `eligibleRuns`,
`convertedRuns`, `runConversionRate`, `eligibleUsers`, `convertedUsers`, `userConversionRate` and
`hitsBySource`. Eligibility follows the goal's agent scope. Users count once per group and require a user ID.
Rates are fractions, zero for an empty denominator. Adding `goalHit` filters the population and omits conversion.

#### GET /v2/issues

Queries `camelrun.errors` in R2 Iceberg via Basin SQL, grouped by normalized `(issueKey, layer, category, toolName)`.
Returns `503 analytics_backend_unavailable` when Basin SQL is unconfigured or unreachable rather than falling back to
another store.

| Parameter | Meaning |
| --- | --- |
| `layer` | One of `api`, `admission`, `model`, `tool`, `harness`, `delivery`. |
| `category`, `tool`, `model`, `agentId`, `actor`, `userId` | Exact filter values. |
| `recovered` | `true`, `false`, or `all` (default). Recovered failures are call errors where the run still completed. |
| `since`, `until` | Half-open `[since, until)` time bounds (default last 7 days), in epoch ms or ISO-8601 timestamps. |
| `limit`, `offset` | Page size (1–200, default 50) and offset (0–10,000). |

The top-level `count` is the number of issues on the page. `totalErrors` counts their errors.
Each issue includes an error `count`, distinct `failedRunCount`, `recoveredCount` (errors on runs that
completed), `firstSeen`, `lastSeen`, `affectedUsers`, `exampleRuns` with console links and a `consoleUrl`.
OAuth sessions omit the sample error message. In REST and hosted MCP `query_issues`, an example's
`consoleUrl` opens the failure even if the run recovered. The link carries the example's `ts` in
epoch milliseconds as `issueAt` and its optional `callId` as `call`. The console matches a tool call
ID first, then uses the time of the error relative to completed tool rounds.

#### POST /v2/analytics/sql

Send a single read-only query such as `{"sql":"SELECT model, COUNT(*) AS run_count FROM runs GROUP BY 1","limit":25}`.
Set `schemaVersion` to `"v3"` for `session_id`, `agent` and `session_ms`. The default is `"v2"`.
A tenant API key needs `agent:read`. SQL reads R2 Iceberg through Basin SQL and always filters each table
by the authenticated tenant. The response includes `columns`, `rows`, `countName: "rows"`, `count`,
`scope` with the submitted SQL, `limit`, `cut`, `truncated` and `coverage`. The default is 100 rows, with
a maximum of 1,000 rows and 256 KiB per HTTP reply (40,000 bytes over MCP).
With a join, `SELECT *` uses the source name or alias in every column name and row key, such as
`runs.status` or `r.status` for `runs AS r`. Single-table results keep their original names.

Use `runs` for terminal events, `calls` for attempts and `errors` for failures. `admission_events`,
`outcomes` and `events` select admission records, goal hits and customer events from the same stream as `runs`.
SQL exposes the raw `actor` and the linked `user_id` at write time. Alias changes do not rewrite Iceberg.
Queries fail with `400 sql_query_rejected` for unsupported SQL, `403 forbidden` for OAuth requests
for `extra` or `error_summary`, or `503 analytics_backend_unavailable` for an unavailable or unauthorized backend.
See [Analytics SQL](ANALYTICS_SQL.md) for the catalog, accepted syntax, spend rules and examples.

#### Coverage and OAuth spend

Run, issue, admission and SQL reads include `countName`, `scope`, `cut` and `coverage`. Run and admission
requests still take inclusive millisecond bounds. Their scope echoes a half-open interval with one
millisecond added to the inclusive end. Check `coverage.truncated` for omitted rows or groups and
`coverage.sampled` for sampling. `dataStartAt` and `freshnessLagMs` describe the tenant's source,
with null for unknown values. Runs use indexed start times. Issues and SQL use Iceberg timestamps.
Check `coverage.costs` before reporting spend. OpenRouter's billed data determines the final charge.

OAuth sessions see `costUsd` for their tenant's runs, summary groups and totals, including filtered
results. Group summaries by `model` or `userId`. For spend by definition or tool, group SQL results
by `runs.definition_slug` or `calls.tool_name` (filter to `call_kind = 'tool'`).
OAuth sessions cannot access the ledger, invoices, payment methods or credit purchases.

### End users, goals and customer events

Reads require `agent:read`. All user endpoints and all writes here require a tenant credential. OAuth
can read goals and events. Writes require `agent:write` or `agent:admin`.

Use an opaque `actor` on runs and events. By default its value is the end user's ID. Link multiple actors to
one user to group activity across channels. URL-encode each path component. User and event lists take
`limit` (1–200, default 50) and `cursor`, and return `count`, `scope`, `truncated` and `nextCursor`.

#### End users

- `GET /v2/users` lists `users` by recent activity with `userId`, `aliases`, `firstSeen` and `lastSeen`.
  Filter with `firstSeenSince`, `firstSeenUntil`, `lastSeenSince`, `lastSeenUntil`. A `goal` adds
  `converted` and `firstConvertedAt`. Use `goalHit=true|false` with that goal to filter users.
- `GET /v2/users/:userId` resolves aliases and adds `runsCount`, `failedRunsCount`, `goalHitsCount`
  and, for an alias lookup, `resolvedFromAlias`.
- `POST /v2/users/:userId/aliases` links or moves 1–50 distinct actors, for example
  `{"aliases":["web-42","chat-7"]}`. Alias chains are rejected.
- `DELETE /v2/users/:userId/aliases/:alias` detaches one actor. Both alias operations return the updated
  user, `reboundRows` and `rebindTruncated`. Queries resolve current aliases even if stored rows lag.
- `DELETE /v2/users/:userId` purges the user, aliases, indexed runs, events, goal hits and daily actor rows
  from TenantDO and returns deletion counts. It also clears the actor on matching admission events and queue
  entries. Agent histories, billing records and exported analytics remain.

#### Goals

- `GET /v2/goals` returns `{ goals }` in slug order. Filter by `enabled` or `agent` (includes global goals).
- `GET /v2/goals/:slug` reads one definition.
- `PUT /v2/goals/:slug` creates (201) or replaces (200) a definition and returns `{ goal, created }`. Supply `matcher` and optionally `name`,
  `description`, `agent` (ID or key, default global) and `enabled` (default true). Up to 50 goals per tenant.
  Slugs match `^[a-z0-9][a-z0-9._-]{0,63}$`.
- `DELETE /v2/goals/:slug` removes the definition. Recorded hits remain.

Each enabled goal can hit once per run. Choose a declarative matcher.

| Matcher example | Source and outcome |
| --- | --- |
| `{"kind":"run_status","status":"completed"}` | Runtime terminal status, also `failed` or `cancelled`. |
| `{"kind":"tool_call","tool":"checkout"}` | Runtime successful tool call. Optional `argConditions` and `outputConditions` are checked asynchronously. |
| `{"kind":"rubric_outcome","result":"satisfied"}` | Model rubric result, optionally restricted by `outcomeId`. |
| `{"kind":"customer_event","event":"paid"}` | Customer event with optional `propertyConditions` and `windowMs`. |

Condition arrays use dotted paths and `eq`, `contains` or `exists`, for example
`[{"path":"plan","op":"eq","value":"pro"}]`.

#### Customer events

- `POST /v2/events` accepts `{"name":"paid","actor":"web-42","properties":{"plan":"pro"},"dedupeId":"order-9"}`.
  Only `name` and `actor` are required. Optional `timestamp` is epoch milliseconds (default now).
  `properties` is a JSON object up to 8 KiB. Keep secrets and personal data out of it.
  Supply `runId` to attribute directly or let a matching goal select the user's latest eligible run within
  its window (default 24 hours). Optional `agent` limits attribution. Reusing a tenant's `dedupeId` returns
  the stored event (200). New events return 201. The response includes `event`, `deduplicated` and `goalHits`.
- `GET /v2/events` lists `events` newest first. Filter by `name`, `actor`, `userId`, `agent`, `runId`,
  `since` and `until`.

### Durable Keyed Agents (`/v2/agents`)
Any `openrouter/<id>` model can be named (`GET /v2/models` lists `cost: null`, `pricingNote: "At cost via OpenRouter"`,
`pricingUrl: "https://openrouter.ai/models"`). Platform-credit runs bill OpenRouter's reported cost (`costSource:
"openrouter"`), using `/api/v1/generation` when the response omits cost. In that case the run's initial cost excludes
the pending charge. It settles separately on the ledger. Spend limits count that charge during the run,
using a token estimate until the provider confirms the amount. Only the confirmed amount is billed.
With no known price a platform-credit run fails with `400 model_price_unknown`.
On a tenant key (BYOK), usage shows the reported cost or, when absent, the listed token price
if available (`costSource: "estimate"`). The platform skips generation lookup and charges no model tokens.
While an earlier call's cost on such a model could not be read from OpenRouter, a platform-credit run on it (started,
queued or scheduled) fails with `model_cost_unresolved` before any provider call, as `POST /v2/runs` does; runs on the
tenant's own key go ahead. A run keeps the payer it started with: a run that waited for an answer or recovered after a
restart finishes on platform credentials if it started on them, even when the tenant added its own key meanwhile (the
next run uses that key). Usage the provider reports on a response it then fails (Azure's `content_filter`) is billed,
in agent runs, `POST /v2/runs` and `POST /v2/decisions` alike; on the tenant's key the platform model charge is $0.

An assistant turn that stops without visible text or a tool call fails with `model_error` unless it follows
successful tool rounds. In that case the run keeps the latest answer given alongside the calls in this
submission or completes with the tool actions alone. Provider-tagged commentary is excluded. Untagged
text is preserved regardless of wording or language. At the output limit,
an agent can continue twice before failing with `max_output_tokens`. A tool call cut off at that limit fails
with `model_error` and is never executed. Stateless runs fail on the first empty limit stop.

- `PUT /v2/agents/:key` (`upsert`):
  ```json
  {
    "model": "azure/gpt-6-luna",
    "instructions": "Be concise.",
    "definition": "optional-slug",
    "tools": [{ "name": "lookupOrder", "description": "...", "parameters": { "type": "object", ... }, "url": "optional-webhook-url", "requiresApproval": false }],
    "mcpServers": [{ "name": "docs", "url": "https://..." }],
    "builtins": ["files", "bash", "codemode", "delegate", "workflows", "web_search", "web_fetch", "human", "skills"],
    "skills": ["camel-bots/*", "custom-skill"],
    "queue": { "mode": "each | batch", "windowMs": 0 },
    "repoId": "optional-repo-id",
    "branch": "refs/heads/main",
    "githubRepos": [{ "url": "https://github.com/acme/app", "token": "github_pat_...", "mountPath": "/workspace/app", "checkout": { "type": "branch", "name": "main" } }],
    "spendLimitUsd": 10,
    "runLimits": { "maxCostUsd": 2 },
    "idleTtlSeconds": 86400,
    "delegate": { "maxParallel": 16 },
    "dreaming": { "enabled": false, "idleSeconds": 3600 }
  }
  ```
  Returns `{ id, key, agentToken?, repoId, branch, model, effectiveModel, created: boolean }`.
  OAuth callers need both `agents` and `credential:write` and never receive `agentToken`.
  - `tools` and `mcpServers` must be arrays when supplied on agents or definitions. Other values return
    `400 invalid_request`. Enable suites like `bash` with top-level `builtins`.
  - An MCP server can use `auth: { type: "credential", credential: "docs-reader" }` (V2-L80) with
    `credentials: ["docs-reader"]` on the agent or definition. For each request, camelRun adds the current
    bearer token if the credential permits header injection to that host over HTTPS on port 443 and the agent's
    network policy permits the host. Leave `Authorization` and `Host` out of `headers`. See
    [bearer credentials](../../docs/guides/tools.md#bearer-credentials).
  - Each MCP server can request RFC 9068 access tokens with `auth: { type: "runtime", tokenFormat: "rfc9068" }`.
    Omit `tokenFormat` or use `"legacy"` for the original JWT. Other formats return `400 invalid_tool_auth`.
    `GET /v2/.well-known/openid-configuration` publishes the tool issuer and `jwks_uri`.
    See [runtime token verification](../../docs/guides/tools.md#runtime-access-tokens).
  - `If-None-Match: *` makes the `PUT` create-only (V2-L22). When an agent has that key (or that id) it is
    `412 agent_exists` and nothing changes: not the agent's config, not its entry in `GET /v2/agents`, and no run
    starts. Otherwise the agent is created and the answer is the same as a plain `PUT`'s (`201`, `created: true`).
    Two create-only `PUT`s for one new key get one `201` and one `412`. A `412` on the retry of a request whose
    answer was lost may be your own create: `GET` the key. A deleted agent's key can be created again once its
    deletion has finished (`GET /v2/agents/:id/deletion` answers `deleted`); until then it is `412 agent_exists`.
    Any other `If-None-Match` value is `400 invalid_request` (there are no ETags). Without the header the `PUT`
    upserts, as before. For up to a day after a deploy, an account whose data still runs older code answers a
    create-only `PUT` with `503 updating` and creates nothing.
  - A create-only `PUT` that fails after it claimed the key (the config is refused, for example a definition's
    invalid `network`, or the initial run cannot start) starts the new agent's deletion and frees the key before it
    answers, so the same `PUT` can be retried once the cause is fixed (the retry makes an agent with a new id). A plain `PUT` keeps the half-made agent, and its retry completes it.
    If the deletion cannot start, the key stays taken and a create-only retry gets `412`: `DELETE /v2/agents/:key` frees
    it, or a `PUT` without the header completes the agent.
  - `model` names the agent's model. Without one (and without a definition that names one), or with
    `camelrun/default`, the agent stores `camelrun/default` and follows the account default (`PATCH /v2/settings`),
    then the platform default (V2-L15). `effectiveModel` is the concrete model it runs on now. A change of the default
    applies from each following agent's next run; a run under way or paused for input keeps its model. An agent made
    before the account default existed keeps the model it stored; `PATCH /v2/agents/:idOrKey/model` with
    `{ "model": "camelrun/default", "expectedModel": "<its model>" }` makes it follow the default. An agent with a key
    scope follows only if its scope holds a key for the default's provider (a scope never falls back to the account's
    or camelRun's keys): otherwise `409 model_unavailable` with `unavailableReason: "no_tenant_key"`. The change is
    stored at once and applies from the agent's next run.
  - Agents and definitions accept and store `idleTtlSeconds` for v1 compatibility. It has no effect in v2.
    Idle agents never expire. camelRun keeps the agent and its committed `/workspace` files regardless of inactivity.
    Pending human inputs expire after 14 days by default.
  - After the last command, the workspace container stops after 60 seconds for new and unfunded accounts or
    300 seconds for funded, staff and operator accounts. The agent's `sandbox.idleTimeoutSeconds` overrides
    these defaults (60–540 seconds at the default size, less at larger sizes).
  - `browser: { provider: "cloudflare", engine?: "kitesurf" | "chromium" } | { provider: "cdp" } | { provider: "browser-use" }` (or `null` to
    clear) says where the `browser_*` tools run. The default is Cloudflare Browser Run with Kitesurf (a deployment
    can change its default with `BROWSER_DEFAULT_ENGINE`; production sets `kitesurf`); `engine` sets this agent's default, and a tool call's
    own `engine` beats both. `cdp` uses the account's (or the run's key scope's) `cdp` provider record: the tenant
    pays its browser vendor and camelRun bills no browser time. Without that record the tools fail with
    `browser_provider_not_configured`; a failing tenant browser never falls back to Browser Run. Each result says
    which `provider` and `engine` answered. `browser-use` runs interactive Chromium sessions only. It accepts
    `proxyCountryCode` (lowercase ISO-2 or null for no proxy), `profileId` (tenant key only), `solveCaptchas`,
    `enableRecording` and `timeoutMinutes` (1–240, default 60). `browser_open` can override the country and profile id.
    Browser Use wall time costs $0 with a tenant key. Unscoped sessions without one require a platform key and
    a positive `BROWSER_USE_PRICE_PER_HOUR_USD` rate. A definition can set it too. Interactive sessions (`browser_open` and the
    rest, see `docs/guides/browser.md`) take four more fields: `evaluate` (allow `browser_evaluate`; default off on
    Browser Run and Browser Use, on for `cdp`), `credentials` (names of `browser-credential-<name>` records to apply), `maxSessions`
    (open at once, 1-10, default 3) and `idleTimeoutSeconds` (30-1200, default 300). Every session also closes 4 hours
    after it opened; the next call on it is `410 browser_session_expired`. An account may hold 20 open Browser Run Chromium
    sessions across its agents (per account: `browserSessionLimit`); past it `browser_open` is `429
    browser_session_limit`, naming the limit. A session's engine is fixed when it
    opens; what Kitesurf cannot do is `browser_engine_unsupported`, never a switch to Chromium. Kitesurf sessions need
    the deployment's `BROWSER_RUN_ACCOUNT_ID` and secret `BROWSER_RUN_API_TOKEN`.
  - `githubRepos: [{ url, token?, credential?, mountPath?, checkout?, readOnly? }]` (at most 16; `null` or `[]` detaches them all; omitted:
    unchanged) clones GitHub repositories into the agent's workspace, as Claude Managed Agents' `github_repository`
    session resources do (one implementation, `lib/github-repos.ts`). `url` is `https://github.com/<owner>/<repo>`
    without `.git`; `mountPath` is a directory under `/workspace` (default `/workspace/<repo>`), and mount paths may not
    overlap; `checkout` is `{ "type": "branch", "name" }` or `{ "type": "commit", "sha" }`. `readOnly: true` sets
    `remote.origin.pushurl = disabled://push-disabled`, never sets `GH_TOKEN`/`GITHUB_TOKEN`, and restricts any attached
    credential at the egress gateway to git clone/fetch (`git-upload-pack`, `HEAD`, `/objects/`) on that repository's
    `github.com` path (blocking `git-receive-pack` and `api.github.com`). Before each run the agent
    clones what is not cloned yet, in its own sandbox, and the run waits for it; the clone is a real git clone in the
    workspace (it persists like any file) with a github.com credential helper, so `git fetch`/`push` just work. A
    failed clone is a `run_warning` event (`code: "github_clone_failed"`, `errorType`: `repository_clone_error`,
    `repository_authentication_error`, `repository_forbidden_error`, `repository_not_found_error` or
    `repository_checkout_error`, `url`, `mountPath`, `message`), tried again at the next run; the run goes on without
    it. A `network` that cannot reach github.com is a `run_warning` `github_unreachable` and nothing is cloned.
    **The token never enters the VM**: it is sealed (AES-GCM under the deployment's vault key, bound to the account
    and the repository) in the account's storage, and the sandbox holds an opaque placeholder
    (`CMA_GITHUB_TOKEN_<id>=camelrun_ph_…`) that the egress gateway replaces with the token only on HTTPS requests to
    `github.com` and `api.github.com`, in the `Authorization` header only (also inside git's `Authorization: Basic`;
    GitHub reflects other headers in responses). Anywhere else the
    placeholder goes out as it is. Saving again with the same `url` and `mountPath` keeps the repository (no new
    clone, no new VM); a `token` given then replaces the stored one from the next git request on, `token: null`
    clears it, and no `token` keeps it. Its `checkout` cannot change once attached (`400`; switch branches with git,
    or use another `mountPath`). A clone already at `mountPath` (attached again, or a fork's workspace) is reused as
    it is if it is the same repository (its `checkout` is not applied), with its credentials pointed at the new attachment; another repository there
    is a `github_clone_failed` warning. The clone runs after `run_started`, under the run's concurrency lease, and a
    run cancelled meanwhile sends nothing to the model. Definitions and channels' `agentConfig` refuse `githubRepos`
    (`400 invalid_request`: they cannot seal a token), and `POST /v2/agents/:idOrKey/fork` does not copy it (the fork
    attaches its own). **`credential`** names a stored credential (`PUT /v2/credentials/:key`) that holds the token, in
    place of `token` (both together are `400`): the repository's token document then references the credential instead
    of holding a copy, so the gateway reads the credential's current value on every request (a rotation reaches the
    next `git push`; a deleted credential fails it). The credential's `allowedHosts` must include `github.com`
    (`400 github_credential_hosts` otherwise), and only `github.com`/`api.github.com` among them get it, in the
    `Authorization` header as above; its own `inject` and other hosts do not apply here. An unknown key is
    `404 github_credential_not_found` with how to store one. Using one needs a credential scope (`credential:read` or
    `credential:write`), like attaching a credential; it is checked before any credential is read. `credential: null`
    clears it, and a value shaped like a GitHub token (`ghp_…`, `github_pat_…`) is refused without being echoed. This
    is how Hosted MCP clients attach private repositories:
    MCP never accepts a `token`, which would land in the model's transcript.
    Read back as `githubRepos: [{ id, url, mountPath, checkout, hasToken, credential?, ghEnv? }]` (`credential`: the key the token comes from; `ghEnv`: the repo whose
    placeholder is also in `GH_TOKEN`/`GITHUB_TOKEN`; it moves only when that repo loses its token or is detached),
    never the token. Deleting the
    agent deletes its tokens; detaching a repository deletes its token and leaves its files in the workspace. For up
    to a day after a deploy, an agent whose object still runs older code answers `503 updating` and
    changes nothing (no config written, no run started). Each clone gets the default commit identity and the first
    repository with a token is in `GH_TOKEN`/`GITHUB_TOKEN`, as for Managed Agents sessions. Quickstart:
    `docs/guides/coding-agent-github.md` ("Native /v2 agents").
  - `workspace: { readOnly?: boolean, readOnlyPaths?: string[] }` (or `null` to make it writable again) makes the
    agent's `/workspace` read-only, enforced by the sandbox's mounts rather than by tool selection, so it holds for
    `bash` and everything a command runs (`git`, compilers, `python`, a remount attempt). `readOnly: true`: nothing
    can change the workspace, it is never checkpointed and no command produces a commit. `readOnlyPaths` (at most
    16, workspace-relative, e.g. `["ref", "vendor/lib"]`): only those subtrees are read-only, the rest is
    writable and committed as usual; a missing path is an empty read-only directory. Writes fail in `bash` with
    `EROFS` (`Read-only file system`) and from the file tools (`write`, `edit`, `apply_patch`, `delete_file`, `render_image`,
    screenshots; `repo_restore` and `repo_checkpoint` under any read-only policy) with `workspace_read_only`.
    `/tmp` stays writable and container-local, and with `readOnly` `$HOME` is a scratch directory beside the
    workspace; neither is ever persisted. Package managers' download caches (`$XDG_CACHE_HOME`, which pip, uv and Go
    use, and npm's `npm_config_cache`) and Python's bytecode (`PYTHONPYCACHEPREFIX`) are a scratch directory beside
    the workspace under every policy, so they are never committed; an environment's `env` or the agent's own variables can point them elsewhere. A changed policy takes effect at the next command: the VM is replaced, never
    reused. Only the Cloudflare Containers backend mounts read-only workspaces; an external `CAMELFS_URL` backend fails
    the command with `501 workspace_read_only_unsupported`. The owner's own repo API (`/v2/repos/:id/write`) is
    unaffected, except for a write that names the agent as its `holder`. Writes that do not go through the VM's mounts
    (the file tools, codemode `fs.writeFile`, screenshots, dreaming, a facade's upload into the session agent's
    workspace, a repo API call with `holder` set to the agent's id) are checked by the lineage itself, VM or no VM: the
    agent records its policy there (per holder) before it touches its repo, and every write, restore and ref move it
    makes into read-only content is `403 workspace_read_only`. Dreaming checks `MEMORY.md` before its model call. A VM is never reused under another workspace or network
    policy. Delegated children inherit the parent's
    workspace policy, as they do its network policy.
  - `sandbox: { packages?: { system?, pip?, npm?, cargo?, go? }, setup?: (string | { command, cwd? })[], env?: Record<string,
    string>, files?: { path, data }[] } | null` gives the agent's VMs an environment. It is built once per account,
    definition, network policy and image, in a container of its own: every step but `system` runs **as the sandbox user (uid 1000,
    `no_new_privs`), never as root**, into `/opt/camelrun/env`, which is on every command's `PATH` (pip into a venv,
    `npm install -g` under the prefix, `cargo install`, `go install`; camelRun fetches rustup or the Go toolchain when
    the image has none). Setup commands then run in order with `bash -e` (a nonzero exit fails the build) in a scratch
    directory standing in for `/workspace`, which holds `files` and is not kept. The container is snapshotted, and every
    VM of the agent boots from the snapshot. `env` (not secret) is set for the build and every command; `PATH`, `HOME`,
    `CAMELFS_*` and the layout's variables are refused. `gem` is refused (the image has no Ruby). Under a limited `network`
    pip, npm, cargo and go packages need `packageManagers: true`.
  - `sandbox.packages.pip` creates a venv at `/opt/camelrun/env/python` and sets `VIRTUAL_ENV` and `PATH` for each
    command. Without it, Debian protects system Python (PEP 668). If bash fails with pip's
    `externally-managed-environment` error on stderr, the tool suggests a workspace venv. For example, run
    `python3 -m venv .venv && .venv/bin/python -m pip install requests`, then use `.venv/bin/python` for scripts.
  - `sandbox.packages.system` installs Debian packages (`"units"`, or pinned `"units=2.24-1"`; Debian's name and version
    grammar, nothing else: no `:arch`, `/release`, URL, `.deb`, PPA or option, `400` otherwise; at most 500). They come
    only from Debian trixie's signed archive on the Debian CDN (`deb.debian.org`: trixie, trixie-updates and
    trixie-security). The exact versions the first build installed (the packages and their dependencies) are recorded
    with the environment, reported as `sandboxStatus.systemPackages` (`name=version`), and pinned on every rebuild
    (another image, an expired snapshot), so a rebuild installs the same versions; one the CDN no longer carries comes
    from `snapshot.debian.org` at the first build's time. Packages the image already has keep the image's version.
    `apt-get install --no-install-recommends`
    runs **as root, at build time only**, first, in a build container whose egress reaches only the Debian mirror
    (whatever the agent's `network`, which still applies to the other steps and to every VM); the other steps then run
    as uid 1000 in a container restored from it. Setuid, setgid and file-capability bits the packages add are stripped.
    Packages the image already has (`git`, `curl`, `jq`, `python3`, `build-essential`, …) are dropped when unpinned:
    an environment of only those builds nothing. A failed build's `error.code` is `environment_package_not_found` (a
    package or version Debian does not have), `environment_package_install_failed` (apt failed: a dependency, the
    mirror), `environment_package_unsafe` (a package wrote `/etc/ld.so.preload` or changed the sandbox daemon; the
    message names the file and package), `environment_build_timeout` or `environment_build_failed`, with apt's message
    clipped; nothing is left half-installed. Its build is billed as any other environment build is. See
    `v2/docs/CAMELFS_SECURITY.md` for the root-at-build-time trade-off. The upsert starts the build
    (saving again retries a failed one, at most every 10 minutes) and answers `sandboxStatus`; `GET /v2/agents/:idOrKey` reports it too:
    `{ envKey, state: pending | ready | failed, error?: { code, message, logTail }, snapshotBytes?, buildMs?, buildPhases? }`;
    `buildPhases` has one entry per build stage that ended (`stage`: `single`, or `system` then `tenant`), in ms:
    `queueMs`, `containerStartMs` (the build container's cold start), `installMs` (as the sandbox timed it),
    `statusWaitMs` (until the builder saw it end), `snapshotMs`, `totalMs`, and `aptRetries` when an apt step ran
    again because a download failed (a file that failed its hash check is fetched again, up to 3 runs per step). A
    command waits up to 10 minutes for a pending build and fails with `409 environment_failed` (with the install log's
    tail) on a failed one, or `503 environment_pending` after the wait: it never runs on the bare image. A VM is never
    reused under another environment. A backend without container snapshots (a local daemon override) refuses it
    (`501 environment_unsupported`). Limits: 500 packages per manager, 50 setup commands of up to 64 KiB, 100
    variables, 100 files (768 KiB of base64), 1 MiB as JSON in all, a 12-minute install.
  - `sandbox.services: { name, command, cwd?, env?, ready?: { command | port, timeoutS? }, restart? }[]` (at most 8)
    are long-running processes (a database, a cache, an app server) that every VM of the agent starts when its workspace
    mounts: on its first boot, and again on every later boot (after the idle stop, a lost container or a policy change),
    so a command never finds them missing. The sandbox daemon supervises them: each runs as the sandbox user (uid 1000,
    `no_new_privs`, the shell's environment plus its `env`) with `bash -c` in `cwd` (default `/workspace`), in a process
    group of its own, so a command's timeout never kills it. `restart` is `always` (the default), `on-failure` (not
    after exit 0) or `never`; restarts back off from 1 s to 30 s. A VM's first commands wait for every service's first
    readiness (`ready.command` exits 0, or `ready.port` accepts on 127.0.0.1; without `ready`, once started), at most its
    `ready.timeoutS` (default 30, at most 300) from the mount and never past the command's own timeout; then the command
    runs whatever state they are in, and its stderr starts with `camelrun: service "<name>" is not ready (...)` for each
    one that is not. Output goes to `$CAMELRUN_SERVICES_DIR/<name>.log` (`/run/camelrun/services`, root-owned,
    readable; rotated at 1 MiB with one older file kept) and `$CAMELRUN_SERVICES_DIR/status.json` holds each service's
    `state` (`starting`, `ready`, `unready`, `backoff`, `exited`, `stopped`), `pid`, `restarts`, `exitCode` and
    `readyMs`. Services never count as activity: the VM stops on command idleness as before, services and all. Keep
    their data outside `/workspace` (`/tmp`, say): workspace files are committed after every command, and anything
    else is gone when the VM stops, so a service's command should initialize its data when it is missing. Do slow,
    one-time work in `setup` instead: data initialized there is in the snapshot every VM starts from (on the pilot,
    Postgres 17 from `packages.system` was ready 0.4 s after the mount with `initdb` in `setup`, 1.5-3 s with `initdb`
    in the service's command; it used about 63 MiB of memory). Services
    are not built into the environment's snapshot (changing them never rebuilds it; a sandbox of services alone builds
    nothing) but they are part of the VM's policy: a VM with other services is replaced, and the daemon must confirm
    them (`503 sandbox_policy_unconfirmed` otherwise). There is no `user`: commands have one uid. A backend without
    Cloudflare Containers answers `501 services_unsupported`.
  - `sandbox.instanceType` sizes the agent's VM: `standard-2` (the default: 1 vCPU, 6 GiB memory, 12 GB disk),
    `standard-1` (the cheaper option: 1/2 vCPU, 4 GiB, 8 GB), `standard-3` (2 vCPU, 8 GiB, 16 GB) or `standard-4` (4 vCPU, 12 GiB, 20 GB),
    or a custom [Cloudflare Container size](https://developers.cloudflare.com/containers/platform/limits/).
    For example, the maximum is `{"sandbox":{"instanceType":{"vcpu":8,"memoryMib":24576,"diskMb":40000}}}`.
    Supply all three fields and no others. `vcpu` accepts numbers from 0.0625 to 8. `memoryMib` accepts whole MiB
    from 256 to 24576 (24 GiB). `diskMb` accepts whole MB from 2000 to 40000 (40 GB). The image must fit on that
    disk. Leave room for the workspace, packages and daemon. A very small VM can run out of memory or disk.
    The named `lite` and `basic` tiers remain unavailable. The size may stand alone (`sandbox: { instanceType: "standard-2" }`, the bare
    image) or with an environment, whose one snapshot serves every size. `sandbox` is replaced as a whole: one without
    `instanceType` returns to the default, `null` clears both, and an upsert without `sandbox` keeps both. Any other
    value is `400 invalid_instance_type`. A deployment that cannot choose a size (a local or self-hosted daemon, or
    `CAMELFS_VM_SIZES` off) accepts its default (the size its `CAMELFS_CONTAINER_INSTANCE` declares: `standard-1` in
    the self-host configs) and answers `501 instance_type_unsupported` for any other size; a VM
    never runs at a size other than the one asked for. The upsert response and `GET /v2/agents/:idOrKey` always carry
    the effective size, `sandbox.instanceType`. An agent that names no size follows the deployment's default, so it
    moved from `standard-1` to `standard-2` when the default did; name `standard-1` to keep the cheaper size. The size
    is pinned when a VM boots (a VM booted at an earlier default is replaced, never reused): a change applies at the agent's
    next command, which syncs the running VM's workspace, stops it (its processes end) and boots one at the new size;
    a command already running finishes at the old size. Delegated children inherit their parent's size by default. VM time is
    billed per command at the size's Cloudflare cost with no margin (`docs/pricing.md`): per second $0.00002056 at
    `standard-1`, $0.00003584 at `standard-2`, $0.00006112 at `standard-3`, $0.0001114 at `standard-4`. Run usage
    itemizes it as `vmUsd` and `vmMsByInstanceType`. Custom sizes use the same rates, up to $0.0002228 per
    second, with milliseconds grouped by `custom:<vcpu>:<memoryMib>:<diskMb>` (for example `custom:8:24576:40000`).
    Use the resource object when configuring a VM. The usage key is for reporting only.
  - `sandbox.idleTimeoutSeconds` is how long the agent's VM stays up after its last command, in whole seconds: from 60
    to 540 at `standard-1` and `standard-2`, to 473 at `standard-3` and to 318 at `standard-4` (an idle period costs
    camelRun at most a cent at the VM's size; `v2/worker/src/lib/vm-idle.ts`). Absent, the account's default applies:
    60 s for new and unfunded accounts (`CAMELFS_VM_IDLE_TIMEOUT_S`), 300 s for funded, staff and operator accounts
    (`CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S`). For custom sizes the one-cent memory and disk budget also bounds
    the funded default. At 24 GiB and 40 GB the maximum idle window is 159 s. A command within the window finds the VM running, with its processes and
    `/tmp`; after it, the VM's workspace is committed, the VM stops and the next command boots a new one. Idle time is
    never billed; for a new or unfunded account it counts toward the daily VM minutes. Any other value (out of range
    for the size, not a whole number) is `400 invalid_idle_timeout`. It is replaced with the rest of `sandbox` (one
    without it returns to the default), is reported on the upsert response and `GET /v2/agents/:idOrKey` only when set,
    and is not part of the VM's policy: a longer window applies to a running VM at the agent's next command, a shorter
    one at its next VM. Delegated children inherit this setting by default.
  - `sandbox.prewarm` controls when a `bash`-enabled agent boots its workspace VM ahead of its first command:
    `"auto"` (the default when absent), `"always"`, or `"never"` (`400 invalid_prewarm_mode` for any other value).
    - `"auto"` skips speculative `upsert` prewarms, skips speculative run-start prewarms for delegated and workflow/swarm
      child workers (`delegate`, `spawn_agent`, `wf.run`, `wf.map`, `/v2/swarms`) and during concurrent tenant fan-outs
      (> 3 active busy agents on the tenant) or after 2 consecutive unused prewarms, keeps run-start prewarm for
      single/low-concurrency interactive agents (overlapping boot with the first model call), and starts booting
      immediately when a model stream emits a `bash` tool call (`toolcall_start`).
    - `"always"` prewarms eagerly on `upsert`, `run`, and streamed `bash` tool calls (still gated by
      `CAMELFS_PREWARM !== "off"` and whether the `bash` tool is enabled in `builtins` and `builtinTools`).
    - `"never"` disables all prewarm (`upsert`, `run`, and streamed `toolcall`); the VM boots only when a command runs.
    It is replaced with the rest of `sandbox`, is reported on the upsert response and `GET /v2/agents/:idOrKey` only
    when explicitly set, and is not part of the VM's policy. Delegated children inherit this setting by default.
  - `sandbox.layout: { paths: { "<abs path>": { source: "workspace" | "env" | "tmp", path? } }, workdir? }` gives every
    command of the sandbox absolute directories, as a Docker image has them (`/app`, `/logs`, `/opt/venv`): the agent's
    `bash`, workflow `wf.bash` steps, setup commands, `sandbox.services` (started after the layout is made, so a service may use `/app` as its `cwd`) and a run's `verify` all see them, as uid 1000 (owned by it, so
    writable). Sources: `workspace` is the workspace directory `path` (default: the layout path without its leading
    `/`), bind-mounted at the layout path, so writes there are workspace writes, committed and kept like any other,
    and `pwd -P`/`realpath` answer the layout path; what the environment's build left in that directory seeds the
    workspace's directory while it is empty (a Docker named volume's first use; at most 64 MiB, or the build fails).
    `env` is a directory of the environment's snapshot: what the build installed there is on every VM; writes are lost
    when the VM stops (installed software, such as a venv). `tmp` is an empty directory on every VM start (logs,
    scratch). `workdir` (a layout path or inside one) is where the sandbox's shell starts instead of `/workspace`. The
    layout is part of the environment (its key; a layout alone builds a small environment): the build makes the
    directories before the setup steps (a setup step may use one as its `cwd`), and each VM's sandbox daemon makes them
    once at mount, as root, in the VM's own mount namespace, so commands pay nothing per call (no wrapper or re-exec;
    measured: an exec of `true` takes the same ~0.2 ms with and without a layout, and the mount ~2 ms more). A path is
    absolute and clean, at most 4 levels of `[A-Za-z0-9._+-]` names, 1 to 16 of them, not nested in another, and
    none of, inside none of, and above none of `/bin /boot /dev /etc /home /lib* /proc /root /run /sbin /sys /tmp /usr
    /var /workspace /mnt/session /mnt/memory /opt/camelrun /nix /snap` (`400` otherwise); a path the image already has
    fails the build. Example: `{ "paths": { "/app": { "source": "workspace" }, "/logs": { "source": "tmp" },
    "/opt/venv": { "source": "env" } }, "workdir": "/app" }`.
  - `sandbox.dockerfile` (the Dockerfile's text, at most 256 KiB), with `buildContext?: { "<path>": "<UTF-8 text>" }`
    (the files `COPY`/`ADD` read) and `layout?`, sets the environment from a Dockerfile: it is translated by the Worker
    (`worker/src/lib/sandbox-dockerfile.ts`) into `packages` (`apt-get install` of plain names to `system`, `pip
    install`, `npm install -g`), ordered `setup` steps (each `RUN` that is not an install, with the `ARG` and `ENV`
    values of its time; each `COPY` as a copy from `files`), `env` (`ENV`, but not names the sandbox sets itself, such
    as `PATH`) and `files` (the build context, under `.dockerfile-context/`). The stored `sandbox` is the translation
    plus `dockerfile` (and the environment's key covers the Dockerfile's text, so any change to it is a new build).
    `env` beside it wins over the Dockerfile's `ENV`; `packages`, `setup` and `files` beside it must be its own
    translation (a GET's `sandbox` sent back), anything else is a `400`. Lines the sandbox does not reproduce (a second
    stage, `COPY --from`, `ADD <url>`, `USER` other than root, `RUN --mount`, a `RUN` that needs root such as `apt-get`
    beyond a plain install or `useradd`, a non-Debian or GPU base image, a `WORKDIR` or `COPY` destination outside the
    layout and `/workspace`, a `COPY` source not in `buildContext`, an `ENV` of a reserved name) refuse the upsert with
    `400 dockerfile_unmapped`, whose message lists them as `line N INSTRUCTION: reason`, unless
    `dockerfileStrict: false`, which accepts them and stores them as `sandbox.dockerfileUnmapped: [{ line, instruction,
    reason }]` (returned by the upsert and `GET`). `CMD`, `ENTRYPOINT`, `EXPOSE` and the like have no effect (nothing
    starts a service from an image). The base image is not pulled: the sandbox is its one Debian 13 image.
  - `POST /v2/sandbox/dockerfile` (`agent:read` or `agent:write`) translates without side effects:
    `{ dockerfile, buildContext?, layout? }` answers `{ sandbox, unmapped: [{ line, instruction, reason }], ignored:
    [{ line, instruction, args }], base: { ref, image, tag, digest?, family }, suggestedLayout }`. `sandbox` is what an
    agent would store (less `dockerfile`), `suggestedLayout` workspace-backed paths for the directories the Dockerfile
    makes (WORKDIR, COPY destinations, `mkdir`) with its WORKDIR, or `null`.
    ```json
    POST /v2/sandbox/dockerfile
    { "dockerfile": "FROM python:3.12-slim\nRUN pip install requests\nWORKDIR /app\nCOPY main.py /app/\nRUN python main.py",
      "buildContext": { "main.py": "print('hi')" },
      "layout": { "paths": { "/app": { "source": "workspace" } }, "workdir": "/app" } }
    200
    { "sandbox": { "packages": { "pip": ["requests"] },
                   "setup": [ { "command": "mkdir -p '/app' && cp -a '.dockerfile-context/main.py' '/app/'" },
                              { "command": "python main.py", "cwd": "/app" } ],
                   "files": [ { "path": ".dockerfile-context/main.py", "data": "cHJpbnQoJ2hpJyk=" } ],
                   "layout": { "paths": { "/app": { "source": "workspace" } }, "workdir": "/app" } },
      "unmapped": [], "ignored": [],
      "base": { "ref": "python:3.12-slim", "image": "python", "tag": "3.12-slim", "family": "debian" },
      "suggestedLayout": { "paths": { "/app": { "source": "workspace" } }, "workdir": "/app" } }
    ```
  - In the sandbox `/workspace` is the workspace root (a link to the VM's workspace mount), for `bash` as for the
    file tools; a read-only policy holds through it.
  - `workspace: { sessionDir: true }` (alone or with a read-only policy) gives the sandbox Claude Managed Agents'
    session directory: `/mnt/session` is a link to the workspace's `mnt/session/`, and `mnt/session/outputs/` exists
    when the workspace is writable. Files written there are workspace files, committed like any other (the Managed
    Agents facade sets it for its sessions and publishes `mnt/session/outputs/` through its Files API). It is part of
    the VM's policy (a VM is never reused across it) and is confirmed by the daemon. Only the Cloudflare Containers
    backend links it; an external `CAMELFS_URL` backend fails the command with `501 workspace_session_dir_unsupported`.
  - Native `memoryStores` attachments grant `memory_list`, `memory_read`, `memory_write` and `memory_delete`.
    These return objects in codemode. Attaching a store creates no workspace directory. The default store's
    `MEMORY.md` syncs separately.
  - `workspace: { memoryDir: true }` (with or without `sessionDir` and a read-only policy) links `/mnt/memory` to the
    workspace's `mnt/memory/`: Claude Managed Agents' memory store path (the facade sets it for sessions with memory
    stores). The link is root-owned; a read-only path below `mnt/memory/` stays read-only through it. It needs sandbox
    policy 5 and daemon protocol 7, and is confirmed by the daemon; only the Cloudflare Containers backend links it (an
    external `CAMELFS_URL` backend answers `501 workspace_memory_dir_unsupported`).
  - `workspace: { rootUsers?: boolean }` (**deprecated, always-on** for Cloudflare sandboxes): every Cloudflare
    sandbox VM runs its commands as root of its own user namespace with uids and gids 0-65535 (`useradd`, `su`,
    `chown` to any of those ids, `apt-get install`, and services that drop privileges such as Postgres and nginx all
    work). Changes outside `/workspace` (`/etc`, `/usr`, new top-level directories) last for the VM's life only;
    checkpoints keep content and the executable bit, never owners (a restored file belongs to root inside). The
    `workspace.rootUsers` boolean is still accepted in the API schema for compatibility and ignored on Cloudflare
    backends; explicitly passing `rootUsers: true` on a non-Cloudflare backend still fails with
    `501 workspace_root_users_unsupported`. Every Cloudflare container mount echoes `access.rootUsers: true`, and older
    images that omit it fail closed with `503 sandbox_policy_unconfirmed`. Threat model: `CAMELFS_SECURITY.md`,
    "Root users".
  - Sandbox policies are confirmed, never assumed. The agent's object, the lineage, the container and the daemon each
    echo the `network`, `workspace`, `sandbox` environment, `sandbox.services` and `sandbox.instanceType` they applied (the instance type needs AgentDO policy 7); a missing or different echo (code from before the policy,
    during a rollout) is refused with `503 sandbox_policy_unconfirmed`, before any command runs. An unrestricted,
    writable agent needs no echo.
  - `webProviders` accepts the account settings shape. Agent order overrides the account order. Either
    `enabled:false` disables all web tools. Connected credentials enable `web_search`, `web_fetch`,
    `web_extract` and `web_screenshot`. Child and facade grants and
    `builtinTools` still apply. See [Web providers](../../docs/guides/tools.md#web-providers) for inputs,
    output, network restrictions and paid retry rules.
  - `search: { provider?, fallback?: string[] }` (or `null`) picks `web_search`'s provider: `cloudflare-ceramic`,
    `cloudflare-exa`, `cloudflare-linkup` (Cloudflare Web Search), or `exa`, `brave`, `parallel` (their own APIs). The
    agent's explicit choice takes precedence. Otherwise connected Context.dev and Firecrawl accounts are tried
    in `webProviders.order` (default Context.dev first) before the deployment's `WEB_SEARCH_DEFAULT_PROVIDER` (`cloudflare-ceramic` in production, and when unset).
    A definite rejection permits `fallback` (up to 5, opt-in) in order. The result
    then has `fallbackFrom: [{ provider, code, message }]`. With nothing left the tool fails with a coded message:
    `search_provider_failed` (the provider answered an error or timed out; its message, scrubbed of the query and
    secrets), `search_provider_not_configured` (no key for a direct provider), `search_not_configured` (Cloudflare
    Web Search needs the `AI` binding, or `WEB_SEARCH_DEFAULT_PROVIDER` is not a provider). Cloudflare Web Search
    runs through the account's `default` AI Gateway unless `CF_AI_GATEWAY_ID` names another. The `cloudflare-*`
    providers are billed to the platform for every agent, key-scoped ones included (they have no tenant key).
  - Add `telemetry` to `builtins` to let a trusted agent read metadata across its entire account.
    It enables `query_runs`, `summarize_runs`, `query_issues`, `query_admission_events` and
    `summarize_admission_events` directly and in codemode. For example,
    `await tools.query_issues({ layer: "tool", since: "-24h" })` includes recovered tool errors.
    This suite excludes SQL and sample error text. Narrow it with `builtinTools`.
  - `builtinTools: string[] | null` (up to 256) narrows the tools the `builtins` suites add. Workflows use the exact
    list. Models and codemode use the same list with the `edit` mapping below. Custom, MCP and
    skill tools are not affected. `null` clears it. It selects tools; it is not a sandbox (`bash` can still write).
    When codemode is active, this list also governs `camelrun.decide` (including `wf.decide`) and `camelrun.extract`.
    Include each full helper name you want. Both are enabled by default. There is no per-run override.
    Agent PUT and hosted MCP upsert return the saved `builtinTools` list or `null`. A list containing only
    helper names returns `400 invalid_request` unless the request explicitly sets `builtins` to `["codemode"]`
    or `[]`. Omit the field on creation to keep defaults. For restricted access, list individual tools
    such as `read` and `bash` alongside the helper. Omitting the field on update preserves an existing restriction.
    The `files` suite offers `apply_patch` in place of `edit` to GPT-5 and newer on OpenAI and Azure Responses.
    Listing `edit` enables patches to existing files. Adds also require `write`, deletes require `delete_file`,
    and moves require both. Listing `apply_patch` explicitly enables every patch operation.
    The tool accepts V4A patch text. Stored calls and codemode use `{ patch: string }`. Existing `edit` calls
    remain executable when switching models.
  - Remote MCP `tools/call` has a 300 s transport deadline by default. A finite numeric `timeoutMs` argument above
    300,000 ms requests a longer command. The transport adds 720,000 ms for setup, I/O, validation and delivery.
    The server receives the original arguments. For fixed-duration tools, a server with `auth.type = "runtime"`
    can advertise a total call budget in `tools/list` with `_meta["agent-runtime/timeoutMs"]`. The longest budget wins.
    camelRun caps the transport deadline at 1,680,000 ms and still dispatches calls with larger values.
    This keeps the request within a single 30-minute concurrency lease with 2 minutes left to renew.
    The same policy covers task creation. Discovery and task polling keep their own deadlines. The `wf.tool`
    ceiling adds 10 s. An idle codemode script can park after 15 s waiting on an extended call. Parked time
    does not use the 15-minute active script budget. Cancelling the run still cancels the request.
  - MCP tools are deferred by default: a server's tools are not in the model request up front, and the model finds
    them with `tool_search` (each found tool then joins the request). Any deferred tool turns `tool_search` on, with
    or without `builtins: ["tool_search"]`, so **every agent with an `mcpServers` entry gets the `tool_search` tool**.
    `deferred: false` on a server sends its tools up front (and an unreachable one then fails the run at its start
    instead of a `run_warning`); when no server or custom tool is deferred and `tool_search` is not in `builtins`,
    the agent has no `tool_search`. A custom tool's `deferred: true` does the same for that tool.
  - `delegateRoster: { definitions: string[], inline?: string | null } | null` restricts the `delegate` builtin:
    `delegate` and `spawn_agent` must name one of `definitions` (or `inline`, which also requires `instructions`);
    `model`, `thinkingLevel`, `sandbox` and `key` are refused, and `instructions` is refused for the listed definitions. Under a roster a child's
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
    A denylist is `network: { blockedHosts: string[] }` (up to 100 exact host names, no wildcard; `allowedHosts`
    empty or absent, no `packageManagers`): every host but those, over HTTP and HTTPS through the same gateway, and
    `web_fetch` and `web_search` leave them out. It needs an agent object on policy version 8 (`503
    sandbox_policy_unconfirmed` during a rollout).
  - `webTools: { search?: { allowedDomains?, blockedDomains?, userLocation? }, fetch?: { allowedDomains?,
    blockedDomains?, maxContentTokens? } } | null` narrows `web_search` and `web_fetch` further, on top of `network`.
    A domain covers itself and every subdomain, case-insensitively (`example.com` covers `docs.example.com`; no
    wildcards, schemes, ports or IPs; up to 256 per list); a `search` entry may carry a path (`example.com/blog`
    covers `/blog` and below). `allowedDomains: []` permits no domain. `web_fetch` checks every redirect hop and
    refuses with `url_not_allowed` before any request; `web_search` leaves out results the lists exclude (exa and
    parallel also get the lists natively; other providers are asked for 10 results, then filtered).
    `userLocation: { city?, region?, country?, timezone? }` (country a two-letter uppercase code, timezone an IANA
    name): only `country` is sent, and only to exa, brave and parallel; the tool result's `userLocation` lists the
    fields the provider did not use. `maxContentTokens` caps each fetch at 4 characters a token. A delegated child
    applies its definition's lists bound by its parent's (allowlists intersect, blocklists add up). An agent's
    object on code from before these options is refused (`503 updating`). `null` clears it.
  - Custom tools can set `approvalSummary?: string` (up to 500 characters) to a literal or a template such as
    `Refund ${{amount}}`. Approval inputs and `input_required` events expose the result as `prompt.summary` when present.
    Approvals can also include `prompt.person` with the requesting actor's exact `id` and optional channel display
    `name`. Check the ID alongside the sender-chosen name and verify the recipient in the arguments.
  - `approvalRequired: string[]` (up to 256) names tools that wait for an approval input before they run: builtins
    (`web_fetch`, `bash`, `write`), custom tools, or MCP tools as `server__tool`. A trailing `*` matches a prefix
    (`docs__*` is a whole MCP server); `!name` exempts one exact tool from a `*` entry (`["docs__*", "!docs__search"]`
    asks for every `docs` tool but `search`, including tools the server adds later). An exact entry always asks, even
    when the same name is exempted. It is the same `beforeTool` gate as a custom tool's `requiresApproval`, with
    its deadline memoized at the first gate. `GET /v2/agents/:idOrKey` returns it.
    A rule that gates `write`, `edit` or `delete_file` also gates the entire `apply_patch` call.
  - A custom tool takes precedence over a web, workflow or coding tool of the same name, even when the builtin
    is enabled. If the native `tools` array repeats a name, the first declaration supplies the handler and schema.
  - A custom tool with `client: true` and no `url` is run by the caller. When no WebSocket client registered it, the
    call parks on a pending `question` input whose `prompt` is `{ clientTool: true, tool, args }`. The run reads
    `input_required` and releases its concurrency slot. Answer with `POST /v2/agents/:idOrKey/inputs/:inputId`
    `{ answer }`, where `answer` is `{ content: [{ type: "text", text } | { type: "image", data, mimeType }], is_error? }`
    or any JSON value; it becomes the tool result. `{ is_error: true, error: "message" }` fails the call with that
    message as its text. `{ approved: false, message? }` declines the call, with `message` as the reason. The input expires after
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
  `error`), wipe the agent's storage, remove it from the agent list, and delete the repo provisioned for it (unless
  `?keepRepo=true`, or a JSON body `{ "keepRepo": true }`; both given must agree, anything else is `400`).
  That repo is the one camelRun made when the agent first needed a workspace (`<key>-repo`; `GET /v2/repos` shows it
  with `ownerAgentId`). It is deleted with its lineage only when no other agent, definition or channel names it, and
  kept otherwise. A repo the caller supplied (`repoId` on the upsert, or one made with `POST /v2/repos`) is never
  deleted with an agent, nor is a repo provisioned before owned repos existed (2026-12): `scripts/orphan-agent-repos.mjs`
  lists those for an account, dry run only. While the account's object still runs code from before this step, the
  deletion waits for it (retried once a minute for up to 26 hours) instead of skipping it. `keepRepo` is fixed when
  the deletion starts (kept in its params and on the agent's tombstone, so retries and restarts follow it) and the
  status answers it as `keepRepo`; a repeated `DELETE` with the other choice while one is under way is
  `409 deletion_keep_repo_conflict`. The SDK takes it as `agent.delete({ keepRepo: true })` and
  `camel.agents.delete(idOrKey, { keepRepo: true })`. The answer is `202` with a `Location`
  header and
  ```json
  { "object": "agent_deletion", "agentId": "agt_...", "agentKey": "support", "status": "deleting",
    "deletionId": "delete-agent-agt_...", "statusUrl": "/v2/agents/agt_.../deletion", "requestedAt": 1764633600000,
    "deletedAt": null, "workflowState": "queued", "error": null }
  ```
  A repeated `DELETE` while it runs joins the same deletion (`202`, same `deletionId`); one whose retries ran out
  (`status: "failed"`) is started again. Once the agent is gone its key no longer resolves, so `DELETE` is a `404`.
  `503 updating`: the agent's Durable Object still runs the previous release (deferred updates, up to a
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
    "admission": "queue | reject",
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
  The optional `notify: { webhook: "https://..." }` is the run's own completion notification (`lib/task-notify.ts`):
  when the run completes, fails or is cancelled, and each time it pauses for input, one signed event is POSTed to that
  URL (`task.completed`, `task.failed`, `task.cancelled`, `task.input_required`; see "Task notifications" under
  Webhooks). The URL passes the same SSRF check as account webhooks when the run is created (`400
  invalid_webhook_url`) and again at each send. Not with `whileRunning: "steer"` (400).
  **Run limits.** Set `runLimits` on a definition or with `PUT /v2/agents/:key` for the agent's own runs.
  The object replaces the saved overrides. Send `runLimits: null` to clear them. The agent's separate
  `spendLimitUsd` applies to helper agents.

  Both `POST /v2/agents/:idOrKey/runs` and stateless `POST /v2/runs` accept `runLimits` or any of its
  fields at the top level. Each field uses the first value supplied in this order — flat run override,
  nested run override, agent (if any), account, platform. For example, `{"prompt":"Summarize","maxOutputTokens":500}`
  changes only the output budget. An agent's `RunRecord.runLimits` shows the overrides while queued and the
  resolved limits once started. Use `whileRunning: "queue"` for overrides. Steering keeps the active limits.

  Platform defaults and accepted values

  | Field | Default | Range |
  | --- | --- | --- |
  | `maxCostUsd` | `null` | Positive USD, or zero on one run to stop before the model call |
  | `maxOutputTokens` | `null` (unlimited) | 1–10000000 across all turns |
  | `maxTurnOutputTokens` | `null` | 1–10000000 per model turn |
  | `streamIdleTimeoutSeconds` | 300 | 1–3600 seconds without provider stream activity |
  | `maxTurnDurationSeconds` | `null` | 1–7200 seconds per model stream, even while producing output |
  | `maxIdenticalToolCalls` | 4 | 2–100 consecutive identical tool rounds |

  All fields except cost take integers. A field set to `null` disables its inherited limit. Model ceilings
  and account funding still apply. On a run, `spendLimitUsd` aliases flat `maxCostUsd` and both must agree
  if supplied together. Use `spendLimitUsd: null` or `maxCostUsd: null` to opt out of the cost cap.

  By default a turn can run past 600 seconds while it produces output. Provider events reset the idle
  timer. With idle detection enabled and no fixed duration, the stream also stops after 600 seconds
  without new text, thinking or tool argument deltas (or the idle timeout if longer). Keepalives alone
  cannot extend that window. Set `maxTurnDurationSeconds: 600` for the previous hard deadline.

  A stream can stop mid-response with `spend_limit_exceeded` (cost), `output_limit_exceeded` (run or turn
  tokens), `model_stream_stalled` (idle, no output or duration) or `runaway_output` (repetition or model ceiling).
  On repetition, camelRun discards the response and retries the same request up to twice within run
  limits. Agent streams emit `runaway.retry` with `runId`, `attempt` (2 or 3), `channel` (`toolcall`, `text`
  or `thinking`), `reason` and `replaceFrom`. Truncate accumulated text to `replaceFrom` UTF-16 code units
  before appending new deltas. Only the accepted response can invoke tools. Repeated identical or
  alternating tool rounds stop with `tool_loop_detected` only when each repeated call matches the
  tool name, arguments, output and error state. Usage includes interrupted attempts. Direct
  model costs based on missing token counts carry `costSource: "estimate"`. Platform OpenRouter costs
  use OpenRouter receipts.

  A new message normally supersedes a run parked on a pending input (`input_required`): the input is closed and the
  new run starts. With `"whileRunning": "steer"` and `"supersedeInputs": false` it joins the parked run instead: the
  input stays pending, and the message is placed after the current tool round, so the model reads it after the tool
  result, in the same run. The returned `RunRecord` has `batchedInto` set to that run. Aborting the parked run
  withdraws the message. An MCP server entry in `mcpServers` may carry `denyTools` (remote tool names never
  registered, after `allowTools`). MCP requests follow up to 5 redirects: each hop passes the outbound SSRF guard
  and, under a `network` policy, must stay on the server's host or an `allowedHosts` entry; a POST follows only `307`
  and `308` (`301`/`302`/`303` fail naming the new location). `headers` and all injected
  `Authorization` tokens go only to the server's own origin: a hop to another origin keeps only `Accept`,
  `Content-Type`, `MCP-Protocol-Version`, `Mcp-Session-Id` and `Last-Event-ID`, the run records a `run_warning`
  (`mcp_redirect_credentials_dropped`, header names only), and a `401`/`403` there fails naming the dropped headers.
  Webhook and custom tools still refuse every redirect.

  **Structured output and the output grader.** With an `outputSchema`, the model is asked for JSON of that shape and the run's `output` is the parsed answer. The final answer is also graded deterministically: it must parse as JSON (one fenced block is accepted) and validate against the JSON Schema. If it does not, the validation errors are sent back to the model as a new user message in the same run and it answers again, at most `outputSchemaRetries` times (default 0, so retries are opt-in; maximum 5). A user message queued meanwhile wins over the retry. Each retry is a normal model call: it is billed, counts toward agent time and `spendLimitUsd`, and `maxSteps` is counted per attempt. An answer that is still invalid after the last retry stands as the run's `text`/`output`, and the run still ends `completed`; read `outputGrade` to tell:
  ```json
  "outputGrade": { "status": "valid | invalid | unchecked", "attempts": 2, "retries": 1, "maxRetries": 0, "errors": [] }
  ```
  `attempts` is the number of answers graded (`retries + 1`); `errors` lists the final answer's problems (at most 10) when `invalid`; `unchecked` means the schema itself could not be compiled, so nothing was enforced. `outputGrade` is present on the `RunRecord` only for runs with an `outputSchema`. Each answer sent back for a retry also emits an `output_graded` event (`{ runId, attempt, status, errors, retrying, retries, maxRetries }`), and `run_completed` carries the final `outputGrade`. `POST /v2/runs` (stateless) is unaffected.

  **Verify step.** `verify: { command, timeoutSeconds?, env?, cwd? }` (or a command string) on `POST /v2/agents/:idOrKey/runs` runs `command` with `bash` in the agent's own sandbox after the agent's turns end and before the run is terminal: the same VM image, environment, layout and workspace the agent left, through the same exec path as the `bash` tool (the agent need not have `bash`). `timeoutSeconds` is 1 to 1170 (default 600); `env` holds variables for the command (the vault's variables apply as to any command); `cwd` defaults to the layout's `workdir`, else `/workspace`. It runs in a subshell, so the agent's shell keeps its directory and variables. It is the platform's command: no tool call, nothing in the conversation, and its result never changes the run's `status` (a failing verifier leaves a completed run completed). It runs unless the run was cancelled or went over its spend limit. Its sandbox time is billed with the run like any command, and its workspace changes are committed like a `bash` call's. The run record carries `verify` (the spec, with every `verify.env` value redacted to `"***"`) and `verification`:
  ```json
  "verification": { "status": "passed | failed | timed_out | error | running", "command": "bash tests/test.sh", "startedAt": 1765190000000,
                    "durationMs": 5120, "exitCode": 0, "stdout": "...", "stderr": "...", "stdoutBytes": 912, "stderrBytes": 0,
                    "stdoutTruncated": true, "error": { "code": "...", "message": "..." } }
  ```
  `verify.env` values are write-only on the API: the stored spec keeps the real values so the verify step receives them when it runs, while every API read of a run, agent or definition returns each key in `verify.env` with value `"***"`. Writing `"***"` back on `PUT /v2/agents/:key` or `PUT /v2/definitions/:slug` keeps the saved value for that key (for definitions, `?secretsFrom` is also checked); on `POST /v2/agents/:idOrKey/runs`, `"***"` keeps the agent default's saved value only when `command` and `cwd` match the agent default (so a run cannot redirect a hidden default variable to another command or directory). Any `"***"` with no matching saved value is rejected with `400 redacted_value_unmatched` and nothing is saved or run. Known `verify.env` values of at least 4 characters (exact match plus reversed, shell-escaped, JSON-escaped, URL-encoded, UTF-8 base64/base64url including unpadded and whitespace/line-wrapped forms, contiguous/separated hex including `od -tx1`/`xxd`/`hexdump -C`, and octal dumps including `od -b`/`od -An -to1`, longest first) are also scrubbed to `"***"` from recorded `verification.stdout`, `verification.stderr`, `verification.error.message` and `verification.command` before storage, head/tail truncation and `run_verification` event emission, and on reads of runs and stored `run_verification` events (and from `run.verify.command` on run reads; the stored spec is kept intact for execution; pass/fail status and exit code are unaffected). Values shorter than 4 characters (including empty strings) are skipped when scrubbing output so short flags do not mangle recorded text. `verify.command` on agent and definition config reads is not scrubbed so read-modify-write and run-level `command`/`cwd` matching stay lossless, so still do not embed secrets directly in `command`. `exitCode` is absent on `timed_out` and `error` (`error` says why the command could not run, such as `insufficient_credits`; a step interrupted by an agent restart is resumed or retried automatically with a deterministic step id up to 3 attempts so a completed execution is never run or billed twice, and only ends as `verify_interrupted` if interrupted across all 3 attempts; a sandbox that never answers ends the step at its timeout plus the 10-minute environment wait and a 5-minute boot allowance (at most 24 minutes, under the stalled-run watchdog) as `verify_deadline_exceeded`, so the run always finishes). A run without `verify` (and no agent default) has no verify step at all: nothing runs and nothing is added to its time. Each stream keeps its first 8 KiB and last 24 KiB (the middle replaced by a marker; the sandbox's own exec output bound applies first); `stdoutBytes`/`stderrBytes` are the scrubbed stream sizes received. A `run_verification` event (`{ runId, ...verification }`) is sent when the step starts (`status: "running"`) and when it ends, before `run_completed`/`run_failed`, on the events API, SSE and WebSocket. `PUT /v2/agents/:key` and `PUT /v2/definitions/:slug` take `verify` as the default of the agent's runs (`null` clears it; `GET` shows it with `verify.env` values as `"***"`); a run's own `verify`, or `verify: null`, wins. Runs with a verify step must use `whileRunning: "queue"` and are never batched. Invalid specs are `400 invalid_verify`. A verifier longer than 10 minutes does not renew the account's concurrency slot while it runs.

  **Outcomes (rubric grading).** `outcome: { id, description, rubric, maxIterations? }` grades each final answer with a separate request to the agent's own model (system prompt `OUTCOME_GRADER_SYSTEM_PROMPT` in `worker/src/pi/outcome-grader.ts`; one user message with the description, the rubric, the run's work log and the answer; no tools, no conversation). The grader answers `satisfied`, `needs_revision` or `failed`. On `needs_revision` the explanation goes back to the model as a new input of the same run (it starts with `[outcome grader]`) and the next answer is graded again; on the last iteration (`maxIterations`, default 3, 1 to 20) it reads `max_iterations_reached` and the model gets one ungraded turn to wrap up. `satisfied` and `failed` end the run with the answer. The prompt is yours: the Claude facade sends the description and the rubric. Grader requests are billed to the run and count toward `spendLimitUsd`. A grader request that fails twice, or answers without a verdict, ends the run `failed` with code `outcome_grader_failed`; no verdict is made up. The run record carries `outcome: { id, maxIterations, evaluations: [{ iteration, startedAt, endedAt?, result?, explanation?, usage?, error? }] }`, and each evaluation's start and end emit an `outcome_evaluation` event. Runs with an outcome must use `whileRunning: "queue"` and are never batched. `id` is the caller's (1-128 of `[A-Za-z0-9_-]`); `description` is at most 20,000 characters, `rubric` at most 100,000.

  A tenant credential can set `actor` to an application user it has authenticated. Signed tool calls (calls to MCP servers with `auth: { type: "runtime" }`, the only tool calls that carry the tool identity token) include that actor in `act` (in `act.sub` for RFC 9068) and keep the configured agent subject in `sub`. Webhook tool calls are not signed: they carry `X-CamelRun-Agent` and `X-CamelRun-Run` and the tool's own `headers`, so authenticate them with a secret in `headers`. Runs with a limit or an actor execute individually in batch mode. A steer from a different actor queues as its own run.

  **Admission queue (default).** With `"admission": "queue"`, runs wait in FIFO order when the account runs out
  of tokens in its runs-per-minute bucket (`rateLimitRpm`, `reason: "rate_limit"`) or reaches its busy-agent limit
  (`concurrencyLimit`, `reason: "concurrency"`). New accounts default to 6,000 runs/min. The bucket falls back to
  600 runs/min if the profile has no rate. `TenantDO` stores the queue in SQLite (`admission_queue`) across restarts
  and deploys. A token refill alarm or a slot release wakes the queue.

  This applies to `POST /v2/agents/:idOrKey/runs`, `PUT /v2/agents/:key` with a `prompt`, `POST /v2/runs` and
  Builder's `POST /v2/runs/text`. Delegated runs (`delegate`, `spawn_agent`, async `send_message`), workflows, `/v2/swarms`,
  Hosted MCP, the Console and session turns under `/anthropic/v1/sessions` and `/openai/v1/agents/sessions` share
  the queue. It holds **2,000 runs per account**. A full queue returns `429 admission_queue_full`.

  The in-run `send_message` tool with `wait: true` returns `429` at either limit so the child cannot wait on
  a slot held by its parent.

  **Migration.** Agent calls that previously sent `"admission": "queue"` without `"wait"` now wait for settlement
  by default. Pass `"wait": false` to get the run record immediately.

  - With `wait: false`, the agent runs POST returns **`200`** with `status: "running"` when the agent starts
    the turn immediately. A turn waiting behind another turn or in a batch window returns **`200`** with
    `status: "queued"` and no tenant queue position.
  - With `wait: false`, an agent run waiting for admission returns **`202`**. The run record (under `run` for PUT)
    has `status: "queued"`, `queuedAt` (epoch ms) and `queuePosition` (1-based FIFO position).
  - With `wait: true` (the default on the agent runs POST), the request waits for admission and settlement.
    After **1 hour** in the queue the run fails. The POST returns `200` with `status: "failed"` and
    `error.code: "admission_queue_timeout"`.
  - Stateless runs wait inline and return `408 admission_queue_timeout` after 1 hour in the queue.
    Builder text runs count the wait against `timeoutMs` and return `408 deadline_exceeded` if it elapses.

  Live SSE (`GET /v2/agents/:idOrKey/events?runId=...`) emits an ephemeral `run_queued` with
  `{ runId, queueMode, queuedAt, queuePosition, reason? }`. When the run starts, the durable `run_started` event
  can include `queueReason` and `queueWaitMs`. Hosted MCP `send_message` and `get_run` report the queue fields
  and a hint beginning `Queued.` if the run is still waiting after `waitSeconds`. The Console shows the queue position.

  To fail immediately, pass `"admission": "reject"` on either agent endpoint above or `POST /v2/runs`.
  The response is `429 rate_limited` or `429 concurrency_limit_exceeded`. For `rate_limited`, back off before
  retrying and honor `Retry-After` if present. Resuming an `input_required` run
  (`POST /v2/agents/:idOrKey/inputs`, `resumeRunAfterInput`) still returns `429 concurrency_limit_exceeded`
  immediately if no slot is available. The input stays pending so you can retry. Internal GitHub imports also
  request a slot directly, so batch callers must handle immediate `429` responses.

  Funding is checked on enqueue (`402` for insufficient credit or a monthly cap) and again before dispatch.
  A run can fail with `insufficient_credits` or `monthly_cap_exceeded` while waiting. The run keeps its
  `spendLimitUsd` through admission. Queuing reserves no spend.

  Returns `RunRecord`:
  ```json
  {
    "id": "run_...",
    "agentId": "agt_...",
    "status": "queued | running | input_required | completed | failed | cancelled",
    "queuedAt": 1765190000000,
    "queuePosition": 1,
    "text": "...",
    "output": null,
    "batchedInto": null,
    "inputs": [],
    "toolCalls": [{ "id": "...", "name": "...", "ok": true }],
    "filesChanged": [],
    "filesChangedCount": 0,
    "filesChangedHidden": 0,
    "filesChangedTruncated": false,
    "usage": { "inputTokens": 0, "outputTokens": 0, "costUsd": 0, "vmMs": 0, "agentMs": 0 },
    "error": null
  }
  ```
  `filesChanged` is bounded on every read of a run (`GET`, cancel, answer, the run list and an agent's `lastRun`) and
  swarm item (`GET /v2/swarms/:id`, `GET /v2/swarms/:id/items/:index`, `task_item`): at most 50 paths in the order
  written, leaving out paths in package-manager and tool caches (a `node_modules`, `.git`, `.cache`, `.npm`,
  `.pnpm-store`, `.pnpm`, `__pycache__`, `.venv`, `site-packages`, `.mypy_cache`, `.pytest_cache`, `.ruff_cache`,
  `.tox`, `.gradle`, `.m2`, `.rustup`, `.nuget`, or `.pub-cache` directory, or `.local/share/pnpm`,
  `.local/state/pnpm`, `.local/share/uv`, `.yarn/cache`, `.yarn/berry`, `.yarn/unplugged`, `.cargo/registry`,
  `.cargo/git`, `go/pkg/mod`, `.bun/install/cache`, `.bun/cache`).
  `filesChangedCount` counts distinct sandbox paths written, including Git metadata and files later reverted.
  Use `task_artifacts` (first page, `filesCount`) for the Git diff against the selected base.
  On run reads, `filesChangedHidden` counts those left out as caches, and
  `filesChangedTruncated` is `true` when more paths outside caches changed than are listed. The run's changes
  themselves are all in the agent's workspace (repository files, `git status`). Why: one `pnpm install` writes
  thousands of store files (about 1,800 paths, 300 KB of names, in our trial), which made a single run read 100 to
  381 KB. The stored record keeps every path.
  REST bounds only `filesChanged`: `text`, `output`, `toolCalls` and `inputs` come back whole, in the usual key order.
  REST has no client output limit, it is where Hosted MCP sends a caller for the full value of a field it shortened,
  and cutting the reply or output there would silently break programmatic callers. Hosted MCP run and item replies
  (`get_run`, `task_status`, `send_message`, `start_agent`, `answer_input`, `delegate_task`, `task_item`) are the ones
  capped at 40 KB with `taskId`, `index`/`status` and `cursor` first (see [limits](../../docs/reference/limits.md)).
  `usage.inputTokens` counts all input, cache reads and writes included (`cacheReadTokens`, `cacheWriteTokens`).
  A run whose commands waited before running has `environmentWaitMs` (for its sandbox environment's build to finish)
  and `vmBootMs` (for VMs to boot, from the environment's snapshot when it has one); neither is billed as VM time.
  `vmCommitMs` is the time its commands spent committing their workspace changes after they finished, before
  their tool results returned (not billed), and `vmCommitPhasesMs` the same checkpoints summed by phase and size (a
  diagnostic whose names can change).
  A run that searched has `webSearches` and `webSearchUsd` (per search: `cloudflare-ceramic` $0.00025,
  `cloudflare-exa` $0.007, `cloudflare-linkup` $0.005, `exa` $0.007, `brave` $0.005, `parallel` $0.001; $0 on the
  tenant's own key; included in `costUsd`). A run that used the browser tools has `browserCalls`, `browserMs` (the browser time Browser
  Run reported) and `browserUsd` (Chromium $0.12 per browser-hour from the first millisecond, with no minimum;
  Kitesurf $0 in beta; included in `costUsd`). An open browser is billed until it closes; it closes after 5 idle
  minutes (configurable up to 20) or 4 hours. A session is billed when it closes, at the price when it opened: Chromium
  on the start and end times Browser Run records for it (idle included), Kitesurf on its connected spans only. An
  agent's `browser_close` joins that run's usage; a close outside a run (idle timeout, maximum lifetime, agent delete)
  is the agent's own settlement. Sessions persist across runs unless opened with `ephemeral: true`.
- `GET /v2/agents/:idOrKey/runs/:runId` (while `status` is `"queued"` in the tenant admission queue, includes `queuedAt` and live 1-based `queuePosition`)
  - When present, `historyAfter` is the history cursor just before this run. Pass it as `after` to the
    agent's history endpoint or use hosted MCP `get_run` followed by `get_history`. Match messages by
    `runId` and tool results by `toolCallId`.
  - For a replayable run, `?include=replayPoints` or `get_run` with `include: "replayPoints"` lists the
    one-based turns. Link to `/console/sessions/{agentId}/runs?run={runId}` to open the run. Each
    round of parallel tool calls belongs to one turn.
    In eval results (`eval_run_get`), `source.turn` is the start. A recorded trial's `replay.lastTurn`
    is the last turn attempted, and `replay.divergence.turn` identifies a mismatch. Both are absolute
    turn numbers in the source run. When a tool call fails a `tool_call` check, the grader result's
    `turn` points to the offending call. Suggestion evidence URLs can point directly at a failed tool.
  - Add `?include=children` with tenant access (`agent:read`) for `children: [{ agentId, agentKey, runId, status, costUsd }]`
    and `treeCostUsd`. TypeScript accepts `agent.getRun(runId, { include: "children" })`. Each run started by
    `delegate`, `spawn_agent` or a follow-up `send_message` appears under its launching run. A wait or steer adds
    no new run. Before per-run tracking, only the last result on each handle may be available.
    `treeCostUsd` adds the parent's `usage.costUsd` and the children's current run charges. Read again after they
    settle. Batched followers contribute zero. A missing child run has status `unavailable` and makes its cost and
    the total `null`. Billing, response reconciliation and `usage` remain per run.
  - Add `?include=responses` for the model usage behind `usage`. Hosted MCP accepts `include: "responses"` on
    `get_run` and `task_status` for runs. In the TypeScript SDK use `agent.getRun(runId, { include: "responses" })`.
    Without this option the run has no extra fields. Runs from before recording began return `responses: null`
    and `totals: null`. Stateless `POST /v2/runs` has no stored agent run to read.
  - `responses` lists up to 50 model responses in billing order, including compactions and failed attempts with
    metered usage. An unmetered retry attempt has zero tokens and cost. Each has a zero-based `index`, `kind` (`response` or `compaction`), `provider`, `model`, `byok`,
    `costUsd` and, when available, `responseId` and `costSource` (`openrouter` or `estimate`). BYOK model costs
    use the run's valuation. For more, pass `nextResponseOffset` as `responseOffset` with the same `include`.
  - In each response and the whole-run `totals`, `inputTokens` equals `uncachedInputTokens` + `cachedInputTokens`
    (cache reads) + `cacheWriteTokens`. `outputTokens` includes `reasoningTokens` (zero if unreported).
    `totals.costUsd` adds `modelTokensCostUsd`, `vmUsd`, `agentTimeUsd` and `toolCostUsd` (web and browser).
    `totals.reconciles` checks the tokens and cost against `usage`. A response and its totals carry
    `costPending: true` when the platform settles a provider cost separately from `usage.costUsd`.
- `GET /v2/agents/:idOrKey/runs/:runId/artifacts?kind=diff|patch&base=&branch=&mountPath=&offset=&limit=` (scope
  `agent:read`): a settled run's changes in its agent's git working copy, for any run (not only `delegate_task`), so
  repository work done in the cloud comes back without a push. The working copy is the agent's `githubRepos`
  repository (`mountPath` picks one of several), else the one git clone at `/workspace` or directly under it (an agent
  with `bash` that cloned it itself). `kind: "diff"` (default) is the unified diff of the commits since the base plus
  uncommitted and untracked files (`git apply`); `kind: "patch"` is a `git format-patch` mbox of the commits since the
  base (`git am`). `branch` reads that branch's commits instead of the working copy (a `delegate_task` run defaults to
  the branch in its output); `base` defaults to the remote's default branch (`origin/HEAD`, `origin/main`,
  `origin/master`), and changes count from the merge base. Answers `{ runId, kind, mountPath, repo?, branch?, base,
  baseCommit, head, commits, uncommitted?, filesChanged?, filesCount?, filesTruncated?, noiseFilesExcluded?, diff | patch,
  offset, bytes, truncated, nextOffset? }`; the file fields come with the first page only (`offset` 0), and later
  pages skip the file walk. `filesChanged` is `{ status, path, from? }` (git's status letter, or `?` for an untracked
  file), at most 200; the same package-manager and tool caches as a run's `filesChanged` (see above) at any depth are left out of the list and the content and
  counted in `noiseFilesExcluded`. The content is paged by UTF-8 bytes: `limit` defaults to 48,000 (4 to 200,000);
  while `truncated`, request `offset=<nextOffset>` and append, and the pages join to exactly the whole artifact (pages
  end on a character boundary). This is the working copy as it is now: a later run on the agent changes it (compare
  `head`). It runs one read-only, offline git command in the agent's sandbox (starting it if it is idle). Errors:
  `409 task_running` (the run has not settled), `409 no_git_workspace` (no git working copy: attach the repository with
  `githubRepos`, or have the agent clone it under `/workspace` and pass `mountPath`), `409 diff_no_clone` (a
  `githubRepos` repository not cloned yet: it is cloned when the agent's next run starts), `409 patch_no_commits`
  (`kind: "patch"` with no commits since the base; the message says how many uncommitted changes `kind: "diff"`
  would return), `404 diff_ref_not_found` (`branch` or `base` not in the clone), `400 invalid_request` (a ref, mount
  path, kind or page that is not valid, or several working copies and no `mountPath`).
- `POST /v2/agents/:idOrKey/runs/:runId/cancel`: cancels a queued (including admission-queued) or active run and returns its updated `RunRecord` (`409 run_changed` if already `completed` or `failed`)
- `POST /v2/agents/:idOrKey/abort`: `{ keepQueued?: boolean }` (also removes cancelled queued runs from the tenant admission queue)
- `GET /v2/agents/:idOrKey/events?after=0&runId=` (SSE when `Accept: text/event-stream`, JSON page otherwise)
  Add `schema=v3` to the query for JSON, SSE or the WebSocket below to read the same log with the v3
  event names and fields described under webhooks. The default is `v2`. The sequence, `runId`, cursor and
  SSE `Last-Event-ID` rules stay the same. For example, reconnect with
  `GET /v2/agents/:idOrKey/events?schema=v3&runId=...` and `Accept: text/event-stream`.
  A streamed channel reply with `schema=v3` returns `X-CamelRun-Session-Key` in place of `X-CamelRun-Agent-Key`.
  Live text is a preview. Append `text_delta.data.delta` for the run. On `text_reset`, replace the run's
  preview with `data.text` before appending more deltas. For per-message previews, `data.generationTextStart`
  is the UTF-16 offset of the current generation in the replacement text. This lets a restarted agent resume from its
  latest durable prefix even if a retried model generates different text. A live reconnect with
  `Last-Event-ID` replays the buffered frames after that sequence. The completed run has the final answer.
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
- Both `delegate` and `spawn_agent` inherit `model`, `thinkingLevel` and the `sandbox` environment. A named definition
  overrides the parent and explicit tool parameters override both. Sandbox fields replace individually, including
  the whole `packages` map. Replacing a Dockerfile or its packages, files or setup replaces that build recipe.
  `sandbox: null` resets the environment and VM settings. The same build spec and network policy reuse the same
  account snapshot across branches. Children inherit `prewarm: "never"` and otherwise default to `"auto"`.
  Only an explicit `"always"` in the definition or call enables speculative child boots.
  Omit unused options. Blank strings and empty collection lists are ignored. With no patterns, `collectTo: "."`
  is ignored and `forkRepo: true` still requests a separate repository.
- **Delegation parks & concurrency**: the `delegate` and `wait_agent` tools start or watch the child run without waiting and sleep on pi signal `camelrun.child_run_settled` (keyed by the child run id). The child's AgentDO keeps a durable outbox row per waiting parent task (`parent_notifications`) and, when its run settles or needs input, calls the parent's `deliverChildRunSettled`, which accepts it only for its own tenant and a child it created and delivers it with `harness.signal` (or to the in-DO waiter for workflow `wf.tool` calls, `parentTaskId: 0`). Cancelling `delegate` or reaching its 6-hour deadline aborts the child. Concurrent in-flight `delegate` calls per parent are capped by `delegate.maxParallel` (default `16`, range `1–100`, configurable on the agent or definition; `null` resets to default); excess calls queue durably in `delegate_slots` and park on `camelrun.delegate_slot_available` in FIFO order. By default for native `/v2` agents (`delegate.defaultBranch: "new"`), when the parent has a writable repository, each delegated/spawned child gets its own branch (`refs/heads/sub/<childKey>`) on the parent's lineage at the parent's branch head so parallel children using bash/files never hit `409 ref_leased` (pass `branch: "shared"` to share the parent's branch, a branch name under `refs/heads/sub/`, or `forkRepo: true` for a full repo fork; parents with a read-only workspace policy reuse the parent's branch; CMA and OpenAI facade sessions default to `delegate.defaultBranch: "shared"` so child writes land on the session branch). `delegate` and `spawn_agent` include `branch`, `repoId` (when attached), and a concise `branchNote` explaining how to inspect child files when the child ran on a separate branch.
- **Asynchronous handoff**. After `spawn_agent`, keep working in parallel. Before reading or merging the child's
  changes, call `wait_agent({ childId: child.id, runId: child.runId })`. After 30 seconds a pending wait returns
  `{ status: "running" | "queued", timedOut: true, childId, runId, branch, elapsedMs }` successfully. The child
  continues. Repeat with the same arguments, including any `collect` and `collectTo`. Codemode returns JSON text.
  Only integrate a `completed` result. It includes the run record, `childId`, `runId`, `branch` and, for a repository,
  `repoId` and `headCommit`. A separate branch on the parent's repo also has a `branchNote`. The head is observed
  at wait time, after flushing pending checkpoints for the finished child, and pins the source of any `collected`
  files. The original run's `commitPending` and `skippedFiles` describe the run when it ended. Wait before starting
  another run on the branch.
- **Branch previews**. The parent's `read`, `list_files` and `grep_files` tools warn when `at` names a running
  child's separate branch. The harness reports the commit returned by camelFS. Live reads may include
  uncommitted edits on top of that head. Even if the head matches, re-read at `headCommit` before merging.
  The warning leaves the file bytes unchanged. Waiting alone does not update earlier copies.
- `GET /v2/agents/:idOrKey/history?after=0&limit=50`
- `POST /v2/agents/:idOrKey/import-history`: `{ messages?: StoredMessage[], append?: boolean, compaction?, appendFromAgentId?: string | null }` -> `{ imported, appendedFromSource, alreadyImported, messageCount, sourceAppend }`. Writes `messages` into the agent's history; without `append: true` a call onto existing history writes nothing and answers `alreadyImported: true`, so a retry is safe. `appendFromAgentId` (an id or key) then appends that agent's history. It is resolved before anything is written: an unknown source is `404 not_found` with the destination unchanged. The source append is tracked on its own, per source: `sourceAppend` is `appended` (this call appended it, or finished an interrupted append from where it stopped), `already_appended` (an earlier call did; nothing is appended twice), `skipped_existing_history` (the agent had history before this call and no import recorded appending that source, so it is not guessed; send `append: true` to append it) or `null` (no source). `409 agent_busy` while a run or another import is in progress; `409 import_source_conflict` when an interrupted source append can't resume because the agent's history changed since.
- `POST /v2/import/langgraph` (tenant API key): `{ url, apiKey, dryRun?, threads?: { limit, offset }, include?, modelMap?, defaultModel?, builtins?, prefix? }` -> import report. Copies a LangGraph Agent Server / Deep Agents deployment into definitions, keyed agents (history, repo files, `TODOS.md`), a `langgraph-store` repo and schedules. The source key is never stored; the URL goes through the outbound SSRF guard and redirects are refused. See [compat/langgraph.md](compat/langgraph.md).
- `POST /v2/agents/:idOrKey/compact` & `POST /v2/agents/:idOrKey/reset-context`: `{ summary?: string, keepLast?: number }`. `/compact` without a `summary` asks the agent's model for one; when the model cannot produce it, the answer is `502 compaction_failed` (the reason, not the provider's text) and nothing is compacted. Nothing to compact is `200` with `compactedCount: 0`. Each model response of a compaction is billed and counted on its own, retries and chunks of a long history included.
- `POST /v2/agents/:idOrKey/fork`: `{ key?: string, atSeq?: number }` -> creates forked agent + forked `camelfs` repo/lineage!
- `POST /v2/agents/:idOrKey/inputs/:inputId`: `{ approved?: boolean, answer?: unknown, message?: string, wait?: boolean }` -> resumes paused `input_required` run!
  An answer larger than 1,000,000 bytes (as JSON) is refused with `413 input_answer_too_large`. `message` is the reason
  for a decline: a string of at most 4,000 characters, only with `approved: false` (else `400 invalid_request`). It goes
  to the model with the denial: "Tool 'x' was denied by human: <message>" for an approval, "The user declined to
  answer: <message>" for a question, "Client tool 'x' was declined by the client: <message>" for a client tool. The
  SDK's `answerInput` and the MCP `answer_input` tool take it as `message`.
- `POST /v2/agents/:idOrKey/schedules` / `GET /v2/agents/:idOrKey/schedules` / `DELETE /v2/agents/:idOrKey/schedules/:scheduleId`
  - Provide a `prompt` or `workflow: { code?, codeRef?, input?, budgetUsd? }` with `cron`, `intervalSeconds` or `runAt`. Each tick starts a fresh workflow directly on this agent. Supply either inline `code` or a `codeRef` path in the agent's repo. The schedule snapshots the file at creation or replacement. Create/list responses omit source and input. After a workflow starts, the schedule list includes `lastWorkflowId` and `lastTaskId` until the schedule is replaced. API keys need `agent:admin` and `agent:run`, plus `repo:read` for a file. Scoped keys require a per-run budget. Hosted MCP `add_schedule` requires a positive budget up to $50 per run.
  - Cron schedules accept `timeZone?: string` (IANA, for example `America/Chicago`). Omit it for UTC. Local times skipped by DST do not fire; repeated local times are distinct instants. MCP `add_schedule` accepts `timeZone` and the compatibility alias `timezone`.
- Workflow starts and `run_workflow` accept optional `input`, any JSON value up to 64 KiB serialized as UTF-8. It shares the 2 MB SQLite row with script and replay state. The script reads `input` on each attempt (`undefined` if omitted). Larger values return `413 payload_too_large`, or `input_too_large` on validation (`validateOnly` on MCP).
- `POST /v2/agents/:idOrKey/workflows`: `{ code, input?, idempotencyKey?, wait?, name?, description?, phases?, budgetUsd?, spendLimitUsd?, timeoutSeconds?, maxChildren?, pauseOnBudget? }` -> deterministic replay workflow execution with parallel fan-out (`wf.run`, `wf.map`, `wf.phase`, bounded `wf.parallel`).
  Answers `{ workflowId, scope, name?, description?, phases?, status, result, output, logs, stepsExecuted, cachedSteps, costUsd, error, startedAt, endedAt, resumeCount, resumedAt }`:
  New `wf.run` workers (including in `wf.map`) inherit the host repository at its committed head on
  `refs/heads/sub/<slug>`. Use `branch: "none"` to opt out or `"shared"` / `"inherit"` to share the branch.
  Run options `collect?: string[]` (child-relative paths or globs without `..`) and `collectTo?: string`
  copy files by blob hash to the host branch before cleanup. The result includes `collected?: string[]`
  with destination paths under `collected/<child>/` or the specified directory. Existing destinations fail
  with `409 collect_path_conflict`. Forks and separate lineages fail with `400 collect_cross_lineage_unsupported`.

  `200` completed or stopped, `202` running or idle (`wait: false`), `422` failed (`413 payload_too_large` if `code` exceeds 512 KiB UTF-8). `wait` (default `true`; a non-boolean is `400`) `false` answers `202` immediately with `status: "running"` and runs in the background; a waited (`wait: true`) call also keeps running in the agent if the caller's HTTP connection drops. With the `idempotencyKey` of a workflow still `running` or `idle`, returns that workflow (`wait: false`) or awaits it (`wait: true`). Ephemeral `wf.run` workers default to minimal `builtins: []` and empty `instructions` (no parent bloat), isolate writes on per-child branches (`refs/heads/sub/*`) via `provisionChildWorkspace` when sharing a repo, retry once automatically on failure, queue on busy-agent concurrency limits, and are cleaned up after caching unless `keepAgent: true` (caller-supplied `options.key` is never ephemeral and refuses existing keys with `409 agent_exists`). Background workflows pause (`status: "idle"`) when `budgetUsd` is reached and resume on `POST .../resume` or agent spend-limit raise; `2×` runaway spend aborts siblings and fails (`workflow_budget_exceeded`). Emits `workflow_created`, `workflow_status_running`, `workflow_status_idle`, `workflow_phase_started`, `workflow_phase_ended`, `workflow_child_started`, `workflow_child_ended`, `workflow_error`, and `workflow_status_ended` (lifecycle events persisted to `workflow_events`, capped at 2,000 rows). Agents with `builtins: ["workflows"]` receive `run_workflow` (including `wait: false` with completion wake turn), `get_workflow`, and `stop_workflow`, optionally constrained by `workflowRoster: { definitions, inline }`.
- `GET /v2/agents/:idOrKey/workflows`: list workflows on this agent (`?limit=50&status=...`).
- `GET /v2/agents/:idOrKey/workflows/:workflowId` -> that record (`404 workflow_not_found`). A `running` workflow whose
  agent restarted (deploy, eviction, crash) resumes automatically via the agent's durable recovery alarm (or on read),
  replaying finished steps from `step_cache`, reattaching in-flight `wf.run`, `wf.agent`, and child-agent steps via
  deterministic step idempotency keys (`wfstep:<hash>`), and incrementing `resumeCount` / updating `resumedAt`. Automatic
  resumes are capped at 5 per workflow (`workflow_resume_limit`) within the workflow's wall limit from `startedAt`. A
  `wf.bash` step mid-flight at restart fails with `workflow_step_interrupted` unless called with `{ retryOnResume: true }`.
  Legacy rows without stored code settle `failed` with `workflow_interrupted`. A record over 1,000,000 characters as
  JSON is stored without `result`, `output`, and `logs`, `failed` with `workflow_result_too_large`.
- `POST /v2/agents/:idOrKey/workflows/:workflowId/cancel` -> stops a `running` or `idle` workflow (`status: "stopped"`).
- `POST /v2/agents/:idOrKey/workflows/:workflowId/resume` -> `{ budgetUsd?: number | null }` resumes an `idle` workflow.
- `POST /v2/workflows`: `{ code, input?, budgetUsd, repo?, credential?, model?, idempotencyKey?, name?, description?, phases?, timeoutSeconds?, maxChildren?, notify?: { webhook }, wait?, waitSeconds? }` -> runs the workflow on an auto-managed host agent (`coder-<owner>--<repo>` with `repo`, else the account's `workflow-host` with `builtins: []`) and answers its record with `taskId: "workflow:<agentKey>:<workflowId>"`, `agentKey`, `cursor` and `newEvents` (`202` running or idle, `200` completed or stopped, `422` failed). API keys only (OAuth apps use Hosted MCP). The first workflow creates the host (`agent:admin`); an existing host is never changed (`409 workflow_host_conflict`). `budgetUsd` (> 0, counting `wf.run`, `wf.agent` and `wf.decide` spend) is required for scoped keys (`400 budget_required`); the same `idempotencyKey` with other code or input is `409 idempotency_conflict` (on the agent route too); a stored credential key only (a raw token is `400`), `404 github_credential_not_found` when none exists. `waitSeconds` 0-45. See [Workflows](../../docs/guides/workflows.md#without-an-agent-post-v2workflows).
- `GET /v2/workflows/:taskId?cursor=&waitSeconds=` -> the record after waiting up to `waitSeconds` (0-45) for it to leave `running`; with `cursor`, `newEvents` from `workflow_events` after it (at most 50 / 20 KB), the next `cursor` and `moreEvents`. `POST /v2/workflows/:taskId/cancel` stops it.
- `POST /v2/workflows/validate` -> `{ valid, errors[{ line?, code, message, fixHint }], warnings[], plan: { hostAgentKey, wfRunCallSites, methods, definitions, budget } }`: compiles the script in the codemode sandbox without running it, lints `wf.*` method names, `Date.now`/`Math.random` and secret-looking literals (a footgun guard, not a security control), and preflights the budget, `notify` URL, `{ definition }` targets and repository credential. No spend.
- **Swarms (Batch / Fan-out API)**: durable parallel fan-out hosted on an unconfigured `AgentDO` (`swarm:<tenantId>:<swarmId>`) sharing the core `executeSwarmChild` engine:
  - `POST /v2/swarms`: `{ target?, items (or inputs), concurrency?, outputSchema?, spendLimitUsd?, itemSpendLimitUsd?, timeoutSeconds?, branch?, collect?, collectTo?, fork?, keepAgents?, idempotencyKey?, metadata?, notify?, wait? }` -> `202` (`wait: false`) or `200` (`wait: true`) with `SwarmSummary` / `SwarmDetail`. Up to 2,000 items (chunked 250 items per `AlarmJobs` wave; `wait: true` capped at 250 items), concurrency `1–100` (default `25`), total request body <= 16 MiB. Runs upfront validation and funding (`402 insufficient_credits`) before indexing, seals tool/MCP auth headers in SQLite, and redacts them on reads.
  - Set `branch`, `collect` and `collectTo` on the batch or individual items as for `wf.run`. New workers
    default to separate child branches. `branch: "none"` skips inheritance. A nonempty `collect` requires
    one shared target or definition `repoId` and `repo:read` plus `repo:write`. Items report `collected`
    paths on the repository's default branch. Top-level `repo` forks each worker and rejects collection
    with `collect_cross_lineage_unsupported`.
  - `GET /v2/swarms`: list recent swarms (`?limit=50&status=...`; retains up to 500 newest terminal rows per tenant).
  - `GET /v2/swarms/:swarmId`: progress counts, aggregate `usage` / `costUsd`, and paginated `items` (`?limit=50&cursor=...&status=...&includeItems=true`; `filesChanged` bounded per item with counts).
  - `GET /v2/swarms/:swarmId/items/:index`: read a single item's full text/output, branch, usage, and bounded `filesChanged`.
  - `POST /v2/swarms/:swarmId/cancel`: cancel a running swarm and mark remaining items `cancelled`.
  - `DELETE /v2/swarms/:swarmId`: cancel (if running), wipe Swarm DO storage, and remove from `swarms_index` (terminal swarms also self-clean after 30 days).
  - Settling: every swarm that completes, fails (its 6-hour limit) or is cancelled raises the account webhook event
    `swarm.completed`, `swarm.failed` or `swarm.cancelled` (`data`: `taskId: "swarm:<id>"`, `swarmId`, `status`,
    `progress { total, completed, failed, cancelled, skipped }`, `costUsd`, `spendLimitUsd`, `budgetExceeded`, `error?`,
    `metadata?`; envelope `id` `evt_swarm_<id>_<status>`), from the Swarm DO's outbox in the transaction that settles it
    (retried on 5xx, 429 and network errors; any other 4xx is final). With `notify: { webhook }` the swarm also POSTs
    one `task.<status>` event with the same `data` to that URL (see "Task notifications").
  - Hosted MCP's `fan_out` is this route with MCP defaults (concurrency 10, a $5 budget, at most 250 items, the
    `camelrun/shell` worker preset: `bash`, `files`, `web_search` and `web_fetch`, its VM booted only on a worker's first
    command; `camelrun/research` is web-only and `camelrun/plain` has no tools); `task_status`, `task_result`,
    `task_item` (capped at 40 KB) and `task_cancel` read and stop swarms by `swarm:<id>`
    (`docs/guides/swarms-from-mcp.md`). Running workers from a definition that attaches credentials (on `fan_out` or
    `POST /v2/swarms`) still requires a tenant key with `credential:read` or `credential:write`
    (`403` for an OAuth session, a team member's key or a narrower scoped key).
- `POST /v2/cancel-all` with `{ "confirm": true }` (scope `agent:run`): the account's kill switch. Cancels every
  running swarm, then aborts every agent that has a run holding a busy slot or waiting in the admission queue (its
  running and queued runs). Runs paused on `input_required`, schedules and voice calls are left alone. At most 100
  swarms and 400 agents per call (stateless runs are not agents and end on their own). Returns `{ swarmsCancelled:
  [ids], agentsStopped: [{ id, key, cancelledRunIds }], runsCancelled, failures: [{ kind, id, code }], more, cursor }`;
  `more: true` means call again with `{ "confirm": true, "cursor": <cursor> }`, which continues after the agents
  already reached. Without `confirm: true`:
  `400 confirmation_required`, nothing stopped. Hosted MCP's `cancel_all` is the same.
  - Agents with `builtins: ["swarm"]` get `map_agents`, `run_agents`, and `get_swarm_result` (up to 250 items synchronously, capped at 24,000 chars per tool response, self-targeting refused).
- `POST /v2/agents/:idOrKey/dream`: triggers an immediate or scheduled memory-consolidation pass writing `/workspace/MEMORY.md`.
  A pass folds the history it has not seen yet into the file (compacted turns included), oldest first, in chunks
  sized to the agent's model window: each chunk is one model request with the current file and that part of the
  history, verbatim and dated (tool results cut to 2,000 characters), and answers the whole updated file. A pass makes
  at most 8 requests; the rest waits for the next pass. It answers `{ ok, path, commit, summary, chunks,
  consolidatedThrough, remaining }`. Each request is billed as it returns. Once a dream wrote the file, agents with
  `files`, `bash` or `codemode` get one constant system prompt line naming it. Before 2026-12, a pass read only the
  newest 100 messages and the last compaction summary.

### Live experiments

[Compare two configurations on live runs](../../docs/guides/experiments.md). Tenant keys need
`agent:read` for reads and `agent:admin` for writes. Hosted MCP exposes one `experiments` tool.
Supply `id` for paths containing `:id`. For **Go live**, **Apply** and **Undo**, read the detail first.
Confirm the candidate fields, agent and affected actors with the user and send the returned
`confirmation` as `confirm`. A missing or stale confirmation returns 409. Legacy `start` and
`promote` aliases require the same confirmation. The `lifecycle` label supplements the stored `state`.
During an update a tested draft may temporarily show `Draft`. Its `evalRunId` still links to the test.
If the agent cannot provide a preview yet, the detail omits `confirmation` and `canUndo`.
Read the detail again after the update before making a live change.

| REST | MCP action | Result |
| --- | --- | --- |
| `POST /v2/experiments` | `save` | **Save** a draft (201). Supply `agentKey`, a nonempty `candidate` patch and `candidatePercent` (0–100). |
| `GET /v2/experiments` | `list` | `{ experiments }` newest first, omitting patches. |
| `GET /v2/experiments/:id` | `get` | Experiment including patch, ID, agent ID and key, split, creation time and state. |
| `POST /v2/experiments/:id/test` | `test` | **Test** a draft offline (202) with `evalSet`, optional `version`, and `budget.maxSpendUsd`. Also requires `agent:read` and `agent:run`. |
| `POST /v2/experiments/:id/go-live` | `go_live` | **Go live** with this split. One live experiment per agent. |
| `GET /v2/experiments/:id/results` | `results` | `{ control, candidate, significance }` from finished runs in the tenant index. |
| `POST /v2/experiments/:id/stop` | `stop` | Running becomes stopped. New runs use the stored agent configuration. |
| `POST /v2/experiments/:id/apply` | `apply` | **Apply** the stopped candidate to the stored agent for all actors. |
| `POST /v2/experiments/:id/undo` | `undo` | **Undo** the last Apply if unchanged. Traffic remains stopped. |
| `POST /v2/experiments/:id/discard` | `discard` | Close a draft or stopped experiment without applying it. |

Invalid transitions return 409. Assignment uses `actor` or the agent ID. Participating runs carry
`experimentId` and `experimentArm` (`control` or `candidate`), nullable in `GET /v2/runs`.
Each arm returns `runs`, `completed`, `failed`, `goalHits`, `costUsd`, `p50Ms`, `p90Ms` and
`completionRate`, `failureRate`, `goalRate` as `{ rate, low, high }` fractions with Wilson 95% bounds.
A goal hit counts once per run across all goals. Rates are null without samples.

### Evals (`/v2/evals`)

An eval runs a versioned set of cases against an agent config. Use two to five variants for an offline A/B
test with the first variant as the baseline. Each trial uses an ephemeral agent. A variant can supply a
config or copy an existing keyed agent's current config with overrides.

Use a tenant API key. Reads and comparisons require `agent:read`. Set writes, run creation and cancellation
require `agent:run`.

| Route | Result |
| --- | --- |
| `POST /v2/improvements/generate` | [Suggest changes](EVALS.md#improve-an-agent-or-definition) for `agent` or `definitionSlug`. All improvement actions need `agent:read` and `agent:admin`. |
| `GET /v2/improvements` | List changes with optional `agent`, `definitionSlug` and `cursor`. |
| `GET /v2/improvements/:id` | Review evidence, override and any test result and experiment draft. |
| `POST /v2/improvements/:id/save` | Save a replacement `patch` at `revision`. Clears the test. The `/edit` alias still works. |
| `POST /v2/improvements/:id/dismiss` | Dismiss at `revision`. |
| `POST /v2/improvements/:id/test` | Test at `revision` with `evalSet`, `budget.maxSpendUsd` and optional `version`, `trials`, `others` (202). |
| `POST /v2/improvements/:id/apply` | Apply the tested patch with `revision`, `evalRunId` and `confirm` from the reviewed detail’s `confirmation`. Drift returns 409. |
| `POST /v2/improvements/:id/undo` | Restore prior settings if `canUndo`. Supply the latest `revision`, `evalRunId` and `confirm`. |
| `POST /v2/evals/suggestions` | Generate [drafts from recent runs](EVALS.md#suggested-evals-from-traffic) for `agent` or `definitionSlug` with optional `goal`. All suggestion writes require both read and run scopes. |
| `GET /v2/evals/suggestions` | List drafts with replay and grader `summary`, `defaultSlug` and `revision`. Optional `agent`, `definitionSlug` or `cursor`. |
| `GET /v2/evals/suggestions/:id` | Inspect summary, defaultSlug, evidence, case and revision. |
| `PUT /v2/evals/suggestions/:id` | Save an edited `case` at `revision`, including changes to `source.turn` or `graders`. |
| `POST /v2/evals/suggestions/:id/dismiss` | Dismiss at `revision`. |
| `POST /v2/evals/suggestions/:id/accept` | Accept with `{revision}` to append to the source agent’s default set. Optional `slug` selects another set and `expectedVersion` pins the version (0 requires a new set). A stale review returns 409. The `/save` alias accepts the same fields. |
| `PUT /v2/evals/sets/:slug` | Save cases and optional grader defaults. Optional `expectedVersion` rejects stale edits. Returns the set (`201` on create, `200` on update). Identical content keeps the version. |
| `GET /v2/evals/sets` | List current set summaries. |
| `GET /v2/evals/sets/:slug?version=N` | Read a set. Omit `version` for the latest. |
| `DELETE /v2/evals/sets/:slug` | Delete the set. Past runs stay readable. |
| `POST /v2/evals/runs` | Test a set (`202`). Supply `evalSet`, `variants` and `budget.maxSpendUsd`. |
| `GET /v2/evals/runs?evalSet=<slug>&limit=&cursor=` | List run history newest first, with `nextCursor`. |
| `GET /v2/evals/runs/:id` | Read status, spend, variant summaries and trial results. Use `?results=false` to omit trial results. |
| `GET /v2/evals/runs/:id/comparison` | Read baseline deltas, case disagreements and ungraded cases. Requires at least two variants. |
| `POST /v2/evals/runs/:id/cancel` | Cancel a run and keep finished trials. |
| `POST /v2/evals/compare` | Compare one variant from each of two runs on the same eval set version. |

Every agent and judge model needs a known price (`503 model_cost_unresolved` otherwise, before anything runs). The budget
covers agent and judge spend. When it runs out, new trials stop launching. The run ends
`budget_exhausted` with `partial: true`.

See [Evals and offline A/B tests](EVALS.md) for request and response examples, graders, limits and a curl walkthrough.

### Stateless Runs, Decisions, Voice, Channels, Media & Webhooks
- `POST /v2/runs`: `{ model?, instructions?, input, outputSchema?, tools?, admission? }` -> one-shot stateless run
  without persisting an agent. The request waits inline by default when the account reaches its runs-per-minute
  or busy-agent limit. Hosted MCP `utilities_run` with `action: "run_stateless"` uses the same queue. A full queue
  returns `429 admission_queue_full` and a 1-hour wait returns `408 admission_queue_timeout`. Pass `"admission": "reject"`
  for an immediate `429 rate_limited` or `429 concurrency_limit_exceeded`.
- `POST /v2/decisions`: `{ input, choices: ["billing", "technical", "spam"], instructions?, model? }` -> `{ choice, confidence, scores, costUsd }`.
  Also `{ state, questions }` and `{ items }` (structured; a batch settles as one charge whose `/v2/usage` `responses` is the number of items the model answered, an answer that then fails validation included).
  In agent codemode or a workflow, use `await camelrun.decide({ input: "refund", choices: ["billing", "support"] })`.
  Workflows also accept `wf.decide`. Hosted MCP uses `utilities_run` with `action: "classify_decision"`.
  Codemode exposes `camelrun.decide` and `camelrun.extract` by default. An agent or definition with a
  `builtinTools` allowlist gets only the helpers it lists. For example, `{"builtins":["codemode"],"builtinTools":["camelrun.extract"]}`
  keeps extraction and hides decisions, including `wf.decide`. Include any other built-in tools you need in the same list.
  Use `[]` to exclude both helpers and all other tools governed by the list, or `null` to clear it. Runs inherit this setting.
  The default is `cloudflare/clef-2` on Workers AI ($0.24 per million input tokens, free output, 65,536-token context).
  Clef 2 supports up to 32 images or rendered PDF pages on Workers AI. This endpoint sends text or JSON only.
  Other Workers AI models are `cloudflare/typesafe/jev-1.14.0`, `cloudflare/clef`, `cloudflare/clef-omni` and
  `cloudflare/clef-flash`. All require the AI binding (`503 decision_model_unavailable` without it).
  For OpenRouter, specify `openrouter/typesafe/jev-1.14` or `openrouter/typesafe/jev-1.13` (`typesafe/jev-1.x` for short).
  Jev requires an OpenRouter key (`missing_provider_key` without one). Calls are billed at the reported cost.
  See [OpenRouter pricing](https://openrouter.ai/typesafe/jev-1.14) for Jev 1.14 and
  [OpenRouter pricing](https://openrouter.ai/typesafe/jev-1.13) for Jev 1.13.
  Starter-only accounts without a key scope use their starter model when `model` is omitted.
  A question without a usable answer fails with `502 decision_answer_missing`.
  `fallbackModels` (opt-in, up to 3) is tried in order on a host failure; answers carry `model`, `host`,
  `costUsd` and, after a fallback, `fallbackFrom`. See `docs/guides/decisions.md` ("In v2").
- `POST /v2/voice/calls` starts a live call for an existing session. For OpenAI WebRTC, pass
  `{ agent: "agt_...", provider: "openai", subject: "user-42", sdp: offer }` with a team key. With a session
  token omit `subject` and `keyScope`. Read `connect.sdpAnswer` on the 201 response. OpenAI calls default
  to `gpt-realtime-2.1` and `alloy`. You can request `gpt-realtime-2.1-mini` when your provider and region
  support it. The Realtime voice list excludes `nova`, `onyx` and `fable`. Check retention and pricing before
  switching. A live call can change the wording of a script and does not return an audio file.
- Channels: see [Channels](#channels) below.
- `POST /v2/transcriptions`, `POST /v2/speech`, `POST /v2/images`, `GET /v2/images/:id` (backed by R2).
  On the platform's key all three check funds before calling the provider: `402 insufficient_credits` at no balance and
  `402 monthly_cap_exceeded` at an enforced monthly cap, including a configured first-party reserve tenant's hard cap.
  `POST /v2/images` and MCP `media_write` with `action: "generate_image"` default to `gpt-image-2.5-flare`
  at `1024x1024`. Send JSON `{ prompt, model?, size?, quality?, background?, images? }`. An `images` array
  edits up to four references (`{ mediaId }` or `{ data, mediaType? }`, 20 MiB total decoded). REST returns
  `{ id, url, contentType, sizeBytes, costUsd }`. Read the generated bytes from the public `url`. Retired OpenAI image
  models return `400 image_model_unsupported` before generation or editing, including with your own key.
  `POST /v2/images` charges a generation as soon as the provider answers with its token usage, before the image is
  downloaded, checked or stored, so a later 502 or storage error still bills the image the provider made. A retry is
  a new generation and a new charge (no `Idempotency-Key`). Accepted limit: a 402 is decided before the request, so
  one request in flight can take a tenant past its cap by its own cost.
- `POST /v2/transcriptions` and hosted MCP `media_write` with `action: "transcribe"` default to
  [`gpt-transcribe`](https://developers.openai.com/api/docs/models/gpt-transcribe) at $0.0045/minute.
  Send multipart `file` or JSON `audioBase64` with an optional `filename`, `language` hint and `prompt`.
  The JSON result includes `id`, `text`, `language` (first detected code, hint or null), `durationSeconds`,
  `model` and `costUsd`. There are no word timestamps or speaker labels. An explicit `whisper-1` still
  uses verbose JSON upstream at $0.006/minute until OpenAI retires it on February 26, 2027.
  Platform billing requires a reported audio duration. Missing duration returns `502 transcription_duration_unknown`
  without a debit. On your own key, the duration can be null and any catalog cost is informational.
- `POST /v2/speech` and hosted MCP `media_write` with `action: "speech"` default to `gpt-4o-mini-tts`,
  `alloy` and `mp3`. Pass `input` and optionally `voice` and `format` (`mp3`, `wav` or `pcm`).
  REST returns raw audio with `X-Media-Id` and `X-Cost-Usd`. MCP returns a signed media URL.
  Platform rates per million input characters are $15 for the default or `tts-1` and $30 for `tts-1-hd`.
  [OpenAI retires all three](https://developers.openai.com/api/docs/guides/text-to-speech) on January 6, 2027.
  Its replacement requires a live Realtime connection. Sending a Realtime model to `/v2/speech` returns
  `400 invalid_request`. After shutdown, direct OpenAI requests for retired audio IDs return `400 model_retired`,
  including requests that use the speech default. Other OpenAI-compatible endpoints have their own schedules.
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
- History tools (`history_search`, `history_read`, `history_list`) are on for every agent, whatever `builtins` holds,
  facade agents and delegated children included (`docs/guides/tools.md#history`). `history: { "enabled": false }` on
  an agent or definition opts out (a child keeps its parent's opt-out); `null` or `{ "enabled": true }` is the
  default; anything else is `400`. `builtins: ["history"]` is accepted as a no-op. The index is camelRun's own tables
  in the AgentDO (`camelrun_history_turns`, a contentless FTS5 table `camelrun_history_fts`, `camelrun_history_state`),
  filled from pi's entry pages after each run and lazily on a tool call; pi's own tables are untouched. Two rows
  written per indexed message plus three per page. An object on code from before the tools has none until it updates;
  an explicit `history` sent to it (upsert, MCP `upsert_agent`/`configure_agent`, a channel, a delegated child) is
  `503 updating`, nothing stored.
- `POST /v2/ops-alerts/test` sends one `ops.test` inline to the configured ops email recipients and matching webhooks.
  Only the ops alert tenant may call it (`403 forbidden` otherwise). Returns `200 { eventId }` or
  `503 ops_alert_test_failed` if no receiver matches or delivery fails. See [Monitoring](MONITORING.md#alerts).
- `POST /v2/webhooks` / `GET /v2/webhooks` / `PATCH /v2/webhooks/:id` / `DELETE /v2/webhooks/:id` /
  `POST /v2/webhooks/:id/test` (HMAC-SHA256 `X-CamelRun-Signature` via Cloudflare Queue). An endpoint's `events` lists the types it gets; none (the default, or `null`, or `[]`) is `["*"]`, every type except opt-in ones.
  - Set `schemaVersion` on create to `"v2"` (default) or `"v3"`. For example,
    `{"url":"https://example.org/hooks","events":["run.completed","session.dream_completed"],"schemaVersion":"v3"}`.
    Create and list omit the field for v2. PATCH and MCP update reject `schemaVersion`. To change schemas, create another endpoint. Each endpoint counts toward the limit.
    Subscribe using the names delivered to that endpoint. Only v2 treats `agent.run.completed` as an alias for `run.completed`.
  - In v3, `agent.*` becomes `session.*`, `definition.*` becomes `agent.*` and `run.*` stays the same.
    Top-level data fields such as `agentId`, `agentKey`, `agent_id`, `childAgentId` and `definition` become
    `sessionId`, `sessionKey`, `session_id`, `childSessionId` and `agent`. Values (including slugs) and user JSON stay intact.
    `voice.session.*` becomes `voice.call.*` and `voice.agent.replied` becomes `voice.session.replied`.
    These events, `voice.utterance` and speech `usage.recorded` carry `callId` and the resolved `sessionId`
    even when a call starts by key. Older queued messages with only a key use `sessionKey` instead.
    Stream event names such as
    `workflow_agent_started` become `workflow_session_started`.
  - During a rollout, creating or resuming a v3 endpoint returns `503 updating` until all senders support v3
    and the operator enables subscriptions. A v3 WebSocket can also return `503 updating` while its object updates.
    Retry after the indicated delay. Existing v2 subscriptions continue to receive events.
  - Each endpoint signs its own serialized body. `X-CamelRun-Event` matches the body type.
    The same event keeps its ID across schemas and retries. During migration, deduplicate per subscription
    if processing both versions. The signed `webhook.test` has the same fields in both schemas.
  - `POST /v2/webhooks` is idempotent. If the account already has an enabled webhook with the same `url`, `schemaVersion` and
    `events`, nothing is added and that webhook is returned with `200` instead of `201`.
    - The `url` is compared as a parsed URL, so host case, a default port, a `#fragment` and a trailing dot on the host
      do not matter. The `events` are compared as a set: order and repeats do not matter, and none and `["*"]` are the
      same.
    - A client whose `201` was lost (a timeout) can send the same request again without getting a second endpoint and
      every event twice.
    - A create never rotates the secret, and never shows it to a caller that doesn't already know it:
      - A request that sends `secret` must send the stored one. It gets that secret back; a different one is
        `409 webhook_exists` (the message names the webhook).
      - A request that sends no `secret` gets the webhook without `secret`. If you lost the first answer and need the
        generated secret, delete the webhook and add it again.
      - A `secret` that is not a string is `400 invalid_request`.
    - A deleted webhook is gone and a paused one (`enabled: false`) gets nothing, so neither stops a new create with the
      same URL and events. A different URL or event set is always a new webhook.
  - An account has at most 12 webhooks, enabled or paused.
    - Past it, `POST /v2/webhooks` is `409 webhook_limit_reached` and nothing is created. Delete one first, or give one
      endpoint several event types.
    - A retry of an existing webhook (above) still works at the limit.
    - An account that already had more keeps them: they list, change, test and deliver as before.
    - The reason: every event goes to every matching webhook, and a failed send retries the event to all of them, so
      each webhook adds a request to every event and every retry.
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
  - `PATCH /v2/webhooks/:id` (V2-L19) takes `{ url?, events?, enabled? }`, at least one; a field left out is
    unchanged. `url` and `events` are checked as on create (`400 invalid_webhook_url`, `400 invalid_request`) and
    `enabled` is a boolean. `secret` is refused (`400 invalid_request`): for a new secret, delete the webhook and add it
    again. Returns the webhook as `GET /v2/webhooks` lists it. `404 not_found` for an unknown id.
    - `enabled: false` pauses the webhook. Every delivery attempt checks it, so from then on it gets no events,
      retries of earlier events included, and an event that skipped it is not sent to it later. `enabled: true`
      resumes it, and an event still waiting to be sent or being retried at that moment can then reach it.
    - A different `url` resets `lastDelivery`, `lastSuccessAt` and `consecutiveFailures` to `null`, `null` and `0`:
      they described the old URL, and a delivery to the old URL still in flight is not recorded (for up to a day
      after a deploy, one sent by an agent still on older code can be). Retries of earlier events go to the new URL.
      The secret stays the same. `events` and `enabled` leave the delivery status alone.
    - `503 updating`, with nothing changed, while the account's runtime is still updating after a
      deploy (up to a day).
  - `POST /v2/webhooks/:id/test` (V2-L19) sends one `webhook.test` event to that webhook only, paused or not and
    whatever its `events`: the same envelope, headers and signature as other events, a new `id`, and
    `data: { webhookId }`. One attempt with no retry, the same URL checks, 10-second limit and no redirects. Returns
    `200 { delivery }`, `delivery` in the `lastDelivery` shape with `attempt: 1`, whether the endpoint accepted it or
    not: a failed delivery is `ok: false` with its `status` and `error`, not an API error. The result also becomes the
    webhook's `lastDelivery` (a failure adds to `consecutiveFailures`, a success resets it); recording it is best
    effort and never changes the answer. No other event has the type `webhook.test`, so `*` never gets it.
    `404 not_found`; `503 updating` while the account's runtime is still updating after a deploy.
  - `usage.recorded` (for a run with an `actor`, from the agent's durable outbox: signed, retried on any non-2xx without a cap) comes once per model response: `agentId`, `runId`, `actor`, `context`, `model`, `kind` (`response` or `compaction`), `input`, `output`, `cacheRead`, `cost: { usd, source }` (`source` is `"openrouter"` for OpenRouter-reported costs, `"estimate"` for direct model costs based on missing token counts or informational BYOK estimates when OpenRouter omitted cost, and `"catalog"` for direct model costs based on provider-reported token counts). Platform charges missing inline cost settle from the OpenRouter generation record. The event excludes web search and browser costs.
  - `usage.tool_recorded` (opt-in: only an endpoint whose `events` names it gets it; `*` does not) comes once per answered web search, per browser tool call of a run with an `actor`, and once per interactive browser session opened by a run with an `actor` (its browser time, billed when it closes, wherever it closes), from the same outbox and signing. It is retried on 5xx, 429 and transport failures without a cap; any other 4xx is final (logged, not retried). `data`:
    - `kind` is `web_fetch`, `web_extract` or `web_screenshot` for the other web tools.
      These calls have `costUsd: 0`. BYOK calls including search carry `billingMode: "byok"` and `credits` when
      reported. Direct calls use `platform`. Run counters are `webFetches`, `webExtracts`,
      `webScreenshots` and `webSearches`.
    - `kind: "search"`: `agentId`, `runId`, `actor`, `context`, `keyScope?`, `model` (`web_search:<provider>`), `provider` (the one that answered), `fallbackFrom?` (`[{ provider, code }]`: what failed first when a listed fallback answered), `searches: 1`, `billingMode` (`platform`; `byok` when the tenant's own search key answered, at `costUsd: 0`), `costUsd`, `callId`, `cost: { usd: costUsd, source: "catalog" }`. An accepted scraper request counts even if its content is unusable.
    - `kind: "browser"`: the same identity, `model` (`browser:<engine>`), `provider` (`cloudflare`, `browser-use` or `cdp`), `engine`, `browserMs` (`null` when Browser Run sent no `X-Browser-Ms-Used`; billed nothing), `billingMode` (`platform`; `byok` for tenant CDP or Browser Use keys at $0), `costUsd`, `callId` (`session:<sessionId>` for a session's time), `cost`. Browser Use adds `providerSessionId`, `proxyCountryCode` and, when available, `proxyUsedMb` and `browserCost`. A session's event carries the identity of the run that opened it (`runId`, `actor`, `context`, `keyScope?`, stored when it opened), `closedBy`: `close` (`browser_close`), `idle` (its idle timeout), `run_end` (an ephemeral session at its run's end), `agent_delete` or `max_lifetime` (4 hours after it opened), and `idleMs` (its open time with no browser call in flight); `closedInRunId` names the later run it was closed in, when that is not the opening run. Its time joins the opening run's `usage` only when it closes in that run; otherwise it is settled on its own. A session opened by a run without an `actor` (or outside a run) sends no event.
    - The envelope `id` (and `X-CamelRun-Delivery`) is stable per call (`evt_usage_search_<callId>_<runId>`, `evt_usage_browser_<callId>_<n>_<runId>`; a session's is `evt_usage_browser_session%3A<sessionId>_<instanceId>_<runId>`, with a new `instanceId` per open and the opening `runId`): a retried delivery or a re-executed call is the same event; count each `id` once. The run's `usage` totals the same costs in `webSearchUsd` and `browserUsd`.
  - **Repository events** (`repo.checkpoint`, `repo.forked`, `repo.restored`; opt-in):
    - Endpoints subscribed to `*` or `[]` do **not** receive `repo.*` events unless they list the event names explicitly, so existing run/usage webhook receivers never see unexpected workspace traffic.
    - `repo.checkpoint` and `repo.restored` require the native Cloudflare camelFS backend (`CAMELFS_BACKEND=cloudflare`; the external HTTP `camelfsd` backend does not emit them). `repo.forked` is emitted by `TenantDO` on repository creation and fires on both backends.
    - Delivered through the same account webhook envelope (`{ id, type, tenantId, createdAt, data }`), `X-CamelRun-Signature` HMAC-SHA256 signing, SSRF validation, 10 s timeout, redirect block, and retry policy (up to 12 attempts across ~25 minutes on 5xx, 429, or network errors; 4xx other than 429 is final). State changes never await receiver delivery; `DELETE /v2/repos/:id` runs a bounded (2 s) best-effort final handoff before deleting the lineage without blocking deletion on failure, and records a critical drop signal with the dropped count if any pending events cannot be handed off within that window.
    - **Subscription propagation (2 min per-type probe TTL)**: to avoid wakeups and outbox writes when no endpoint subscribes, each active lineage probes `TenantDO` at most once every **2 minutes** per unsubscribed event type (`repo.checkpoint` and `repo.restored` are gated independently). Commits or restores that occur during that muted window are **not recorded or delivered** (dropped, not delayed), so after adding a new `repo.checkpoint` or `repo.restored` subscription on an already-active repository it can take up to 2 minutes before new events start arriving, and the first delivered event may carry a `parentCommit` the receiver never saw (`repo.forked` takes effect immediately). If the 2-minute mute TTL expires mid-commit after change tracking was skipped, `changes` is omitted from `repo.checkpoint` rather than reporting `{ added: 0, modified: 0, deleted: 0 }`.
    - `repo.checkpoint`: emitted when commits become durable on a workspace repository (`POST /v2/repos/:id/write`, Hosted MCP `write_file`, channel file attachments, agent file tools, agent `bash` command checkpoints, and VM stop final workspace sync). Empty initial repo creation, no-op commands (`changed: false`), bare ref moves (`POST /v2/repos/:id/refs`, `repo_checkpoint` tags), restores (which emit `repo.restored` instead), and internal non-workspace lineages (memory stores, dream jobs, staged environment file repos, and ephemeral swarm scratch forks—marked silent on the lineage so tools, bash checkpoints, and restores never emit) do not emit `repo.checkpoint`.
      - **Coalescing**: agent commands commit on every bash/file tool step, so `repo.checkpoint` bursts on the same `(repo, ref)` are coalesced over a **5 s trailing window** capped at **10 s max wait** from the first commit in the window (`coalesced: true`, `commitCount > 1`, `firstCommit` = first commit in the window, `commit` = latest commit, `parentCommit` = commit before the window, `windowMs` = span in ms, `changes?: { added, modified, deleted }` = sum of per-commit change counts across commits folded into the window, not a net diff; omitted if any folded commit skipped tracking while the mute TTL expired). A restore on that ref seals any open checkpoint (`seq = N`) before emitting `repo.restored` (`seq = N + 1`).
      - `data`: `{ repoId, lineage, tenantId, ref, commit, parentCommit, firstCommit?, commitCount, seq, source, actor?, changes?: { added, modified, deleted }, coalesced, windowMs? }` (`source`: `"api" | "mcp" | "agent" | "auto_checkpoint" | "channel"`).
    - `repo.forked`: emitted immediately (uncoalesced) when a repository is forked (`POST /v2/repos/:id/fork`, `POST /v2/agents/:idOrKey/fork` with `forkRepo !== false`, or delegated child `forkRepo: true`). Ephemeral swarm scratch forks are silent.
      - `data`: `{ repoId, lineage, tenantId, ref, commit, sourceRepoId, sourceLineage, sourceRef?, atCommit, source, actor? }` (`source`: `"api" | "agent"`, where `atCommit` is the source-side commit even for shallow forks).
    - `repo.restored`: emitted immediately (uncoalesced) when a non-internal repository branch is restored to a prior commit (`POST /v2/repos/:id/restore` or `repo_restore`).
      - `data`: `{ repoId, lineage, tenantId, ref, commit, parentCommit, previousCommit, targetCommit, seq, source, actor? }` (`source`: `"api" | "agent"`).
    - **Ordering and at-least-once delivery**: the envelope `id` (`evt_repo_chk_<lineage>_<seq>_<commit12>`, `evt_repo_fork_<repoId>`, `evt_repo_restore_<lineage>_<seq>_<commit12>`) is stable across DO restarts and retries so receivers can dedupe by `id`. Retries can reorder deliveries; use per-lineage `seq` (and `parentCommit`) to reorder.
    - Subscribe and verify signatures:
      ```sh
      curl -sS https://run.camelai.com/v2/webhooks \
        -H "Authorization: Bearer $CAMELRUN_API_KEY" \
        -H "Content-Type: application/json" \
        -d '{"url":"https://example.com/hooks/repo","events":["repo.checkpoint","repo.forked","repo.restored"]}'
      ```
      ```ts
      import { createHmac, timingSafeEqual } from "node:crypto";
      // Or: import { verifyWebhook } from "@camelai/run"; const event = await verifyWebhook({ payload: rawBody, signature: header, secret });
      export function verifyCamelRunSignature(rawBody: string, header: string, secret: string): boolean {
        const { t, v1 = "" } = Object.fromEntries(header.split(",").map((p) => p.split("=")));
        const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
        return Math.abs(Date.now() / 1000 - Number(t)) < 300 &&
          v1.length === expected.length &&
          timingSafeEqual(Buffer.from(v1), Buffer.from(expected));
      }
      ```

- **Task notifications** (`notify: { webhook }` on `POST /v2/agents/:idOrKey/runs`, `POST /v2/swarms`, and Hosted
  MCP's `delegate_task` and `fan_out`): one POST per event to that task's own URL, separate from the account's
  webhooks. The same envelope (`{ id, type, tenantId, createdAt, data }`) and headers (`X-CamelRun-Signature:
  t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, `X-CamelRun-Event`, `X-CamelRun-Delivery`, `X-CamelRun-Timestamp`)
  as account webhooks, signed with the account's **task notification secret**. Types: `task.completed`,
  `task.failed`, `task.cancelled` (a run or swarm settled) and `task.input_required` (a run paused for an answer; not
  terminal, it can come again). `data.taskId` is the handle (`run:<agentKey>:<runId>` or `swarm:<id>`); a run's `data`
  adds `agentKey`, `runId`, `text` (at most 2,000 characters), `output` (left out above 8,000 JSON characters, with
  `outputTruncated: true`), `error`, and for `task.input_required` `input: { inputId, kind, prompt }`; a swarm's is
  the `swarm.*` data above. The envelope `id` is stable per task and type (`evt_task_<runId or swarmId>_<status>`, and
  `evt_task_<runId>_input_required_<inputId>` per input): count it once. Sent
  from the task's Durable Object outbox in the transaction that settles it, with the account webhooks' SSRF check
  (again at send time), 10-second limit and no redirects; 5xx, 429 and network errors are retried with backoff (about
  25 minutes in all), any other 4xx is final. Slack and email targets are not supported yet (`400`).
  - `GET /v2/webhooks/notify-secret` returns `{ secret }` (created on first use); `POST
    /v2/webhooks/notify-secret/rotate` replaces it and returns the new one, and later deliveries use it. Both need the
    account's own key or the `admin` scope: never an OAuth session, a team member's key or a narrower scoped key, so a
    local agent's MCP session never sees the secret (it would land in the model's transcript). One secret per account
    keeps every receiver's check the same. `notify` on `POST /v2/runs` (stateless) is `400`.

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
    - Telegram, Slack and email only (`http` is `400`: its end users would share one agent). Access is `owner` (only
      the paired owner) or named senders: `allowlist` (or `owner` with `allow`), with optional `approvers`. Everyone
      who writes shares the agent's memory, files and tools, so a request that lets named senders share an agent
      carries `access.sharedAgent: true` (a boolean, never stored): on create, on a `PATCH` that opens an owner-only
      agent channel, and on a `PATCH` that points a shared channel at another agent. Without it: `400
      confirmation_required`. Changing the lists of a channel already shared with that agent needs no confirmation.
      `anyone` and `workspace` are refused (`400 agent_needs_owner_only`), on create and on `PATCH`.
      `access.sharedAgent` on a channel that answers with a definition is `400 invalid_request`. Unpairing
      (`access.owner: null`) works as on every channel; on an allowlist channel the former owner is then let in only
      if listed.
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
    - `503 updating` while the account's TenantDO, the channel's ChannelDO or the agent is still on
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
    `http` takes no `access`. Who answers the agent's inputs on the channel: a question (`ask_human`) goes to the
    sender who started the turn, the owner and `approvers`. An approval does too on an owner-only channel (`owner`,
    no `allow` or `approvers`). On any other channel an approval is the owner's and `approvers`' only: the sender who
    started the turn gets a plain note instead of Approve/Deny, and their taps and `yes` replies are refused
    (`not_owner_or_approver` in the event log); a new message from them queues behind the approval instead of
    superseding it. The owner and approvers answer with `POST /v2/agents/:idOrKey/inputs/:inputId`, or on Slack and
    Telegram in the thread. An unverified email sender is never the owner or an approver.
  - `limits?`: `{ perSenderPerMinute, perSenderPerDay, perChannelPerDay, proactivePerDay }` (defaults 10, 200, 1000,
    100; email 3, 50, 500, 100).
  - `settings?`: email `{ address?: "<local>" | "<local>@<domain>", fromName? }` (`409 email_address_taken`); slack
    `{ trigger?: "mention" | "thread" | "all", conversation?: "thread" | "channel" }` (defaults `mention`, `thread`;
    `channel` is one agent per Slack channel, scope `thread` only; see docs/guides/channels.md). Other
    kinds take none. Unknown keys and values outside a setting's enum are `400 invalid_request`.
  - `http` and legacy kinds keep `outboundUrl`, `secret` and `webhookSettings` (below).
  - `503 channels_unavailable` without the `CHANNEL_DO` binding; `503 channel_email_not_configured` without
    `CHANNEL_EMAIL_DOMAIN` or the `CHANNEL_EMAIL` binding.
- The channel object: `{ id, kind, name, definition, createdAt, webhookUrl, adapter?, scope?, keyTemplate?, access?,
  limits?, settings?, account?, status?: "active" | "pending_credentials" | "disabled", statusReason?, credentials?
  (masked: "1234:…abcd", "xoxb-…abcd"), installUrl? (Slack manifest link), address? (email), outboundUrl,
  webhookSettings?, hasSecret?, legacy?, deprecation? }`. Create (and the `PATCH` that activates a Slack channel) also
  returns `pairUrl` (Telegram `https://t.me/<bot>?start=<code>`, email `mailto:`; Slack has none), `pairingCode` and
  `pairingExpiresAt` unless access is `anyone`.
  - `hasSecret` (http channels and the legacy kinds, whose own secret verifies their inbound requests): whether the
    channel has a signing secret, so a request must be signed with it or carry a tenant bearer. Never the secret.
    Absent on Telegram, Slack and email channels, and from a TenantDO still on older code (up to a day after a
    deploy): unknown there, not `false`.
- `GET /v2/channels` -> `{ channels, emailDomain }`. `emailDomain`: the domain a new email channel's address is on
  (`agent-…@<emailDomain>`, or `settings.address` without a domain), or `null` when this deployment can't make email
  channels (no `CHANNEL_EMAIL_DOMAIN`, `CHANNEL_EMAIL` or `CHANNEL_DO`: create would answer `503`). Absent from an
  older Worker: unknown.
- `GET /v2/channels/:id` -> the channel plus `summary: { owner, ownerName?, paired, pairing, conversations, uncertain,
  failed, pending }`. `uncertain` and `failed` count the last 14 days, as the event log. `ownerName`: the paired
  owner's display name, as the platform gave it at pairing (Telegram `@username`, else first and last name; Slack
  display name, else real name; email the From name). Absent when unknown: an owner set with `PATCH`, a pairing from
  before this field, a platform that gave no name, or an older ChannelDO. It is dropped when the owner changes.
- `PATCH /v2/channels/:id`: `name`, `definition`, `agentConfig`, `credentials` (re-checked; Telegram's webhook is
  registered again), `scope`, `keyTemplate`, `access`, `limits`, `settings.fromName` (email), `settings.trigger`
  (slack; `null` resets it), `status: "active" | "disabled"`, and `secret` on http channels. `kind`, `outboundUrl`, `webhookSettings`, an email `address`, and `secret` on other
  kinds can't change.
  - An `http` channel can't be turned off yet: `status: "disabled"` is `400 invalid_request` (V2-L20); delete the
    channel, or stop sending to its URL. Before this release it was stored but never checked, so an `http` channel that
    shows `disabled` still takes requests. `status: "active"` sets it back to `active` and clears `statusReason`.
  - `secret` (http channels, adapter or legacy): a new signing secret, with create's rules (a non-empty string;
    `whsec_` keys decode as on create). A channel without one may get one. `null` or `""` is `400 invalid_request`: a
    secret can't be removed, make a new channel. The old secret stops working when the `PATCH` returns; there is no
    grace period (the usual reason to replace a secret is that it leaked, and the sender is your own server, which
    can switch at once). Requests with a tenant bearer keep working throughout. Replies to an `outboundUrl` for runs
    accepted before the change are still signed with the old secret, retries included. `503
    updating` while the account's TenantDO is on older code (up to a day after a deploy); nothing
    is changed then. A `PATCH` that fails later with a `5xx` may already have stored the new secret: send it again.
    The response has `hasSecret: true`, never the secret.
- `DELETE /v2/channels/:id` -> `{ deleted, disconnected?, disconnectError? }` (Telegram's webhook is deleted; the email
  address is released).
- `POST /v2/channels/:id/pair` -> `201 { code, expiresAt, pairUrl }`: a new single-use code for 24 hours. The first
  sender to send `/start <code>` (Telegram) or `pair <code>` (a Slack DM, an email subject from a verified sender)
  becomes `access.owner`.
- `GET /v2/channels/:id/events?limit=&before=` -> `{ events: [{ id, at, type, eventId, conversation, outcome, detail,
  sender?, place?, thread?, changed? }], undelivered: [{ id, conversation, runId, state: "uncertain" | "failed",
  attempts, error, createdAt }] }`. 14 days, never message bodies. Older rows are never returned, even before the
  channel's daily cleanup deletes them (V2-L20). Each channel runs that cleanup while it holds anything to expire, and
  a write that logs a row arms it.
  - `sender?: { id, name? }` on the rows about an inbound event (`received`, `duplicate`, `dropped`, `context_note`,
    `access_denied`, `rate_limited`, `run_started`, a turn's `failed` and `retry`, pairing, button and answer rows): the
    platform's sender id (Telegram user id, Slack user id, email address) and one display name (Telegram `@username`,
    else first and last name; Slack display name, else real name; email the From name). `place?`: the Slack channel's
    name (no `#`; not for DMs) or the Telegram group's title; never for email. `thread?`: the Slack thread ts (a
    mention's own ts when it opens the thread) or the Telegram topic id, the value the `thread` scope keys agents by.
    HTTP channels' rows have none of the three.
  - Slack events carry only ids. Names come from `users.info` and `conversations.info` after the request is
    acknowledged, cached for a day per id (failures too), and a failed or slow (over 2 s) lookup only leaves the name
    out. So an event's `received` row can lack a name its later rows have: take `sender.name` and `place` from any
    row with the same `eventId` that has them. `conversations.info` needs the `channels:read` and `groups:read` scopes,
    in the manifest link from this change on; an app made from an older manifest gets `missing_scope`, and its rows
    have no `place` until the owner adds both scopes and reinstalls the app (then within a day).
  - `changed?: string[]` on `config` rows: the names of the settings the change touched, never their values, from
    `name`, `definition`, `agentConfig`, `scope` (with `keyTemplate`), `access.mode`, `access.allow`,
    `access.approvers`, `access.owner`, `limits`, `settings`, `credentials`, `secret`, `status`. `[]` when it changed
    nothing; the create's row has none. `detail` stays `status=<status>`.
  - A missing field is unknown, not empty: rows from before this change, and rows from a ChannelDO still on older code
    (up to a day after a deploy), have none.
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
  "new", conversation?, thread? }`). `conversation` and `thread` name only conversations and threads the agent itself
  was spoken to in (`404 unknown_conversation` / `unknown_thread` otherwise); `thread` alone is a thread of the current
  conversation, `"new"` a top-level message. Channel turns carry `origin` (`{ channel, conversation, from: { id, handle?, name?,
  verified }, public }`) to tools: an `origin` claim in the signed tool identity (MCP `auth: runtime`) and an `origin`
  field in webhook tool bodies.

## v1 account migration

- `GET /v2/me/v1-migration`: the one-time notice of what moved from a previous (v1) camelRun account, or
  `{ "notice": null }`. `POST /v2/me/v1-migration/dismiss` hides it.
- Operators: `GET` (dry run) and `POST` (claim) `/v2/admin/ops/v1-migration/:v1tenant`. See `docs/V1_MIGRATION.md`.

## Admission events

Both reads require `agent:read` and use the authenticated tenant. Unknown or invalid parameters return
`400 invalid_request`. Recording is best effort. A missing event does not prove a request succeeded.

- `GET /v2/admission-events` returns `{ events, nextCursor }` in descending `(at,id)` order. Pass the opaque
  `nextCursor` as `cursor` with the same filters. A null cursor ends the list. Filter by `errorCode` or the common filters below.
- `GET /v2/admission-events/summary` returns `{ window: { since, until }, groupBy, truncated, totals, groups }`.
  Choose `groupBy=kind` (default), `agent` (ID, empty for tenant-wide events) or `day` (UTC). The default window
  ends now and begins `days` days earlier (1–90, default 30). Explicit bounds override those defaults.
  Groups have a `key` and the same metrics as totals. Groups sort by descending event count. Totals cover
  the full filtered window even when `truncated` is true.
- Both accept `kind` (one or comma-separated), `agent` (ID or key), `actor` (exact), `origin`, inclusive `since` and `until`
  (ISO 8601, Unix milliseconds or lookbacks like `-24h`), and `limit` (1–200, default 50).
- Each event has `id`, `tenantId`, `at` (Unix milliseconds), `kind` and `origin`. Optional fields are
  `agentId`, `runId`, `errorCode`, `limitValue`, `observedValue`, `waitMs`, `detail`, `entryKind` (agent or stateless),
  `queuePosition` and `retryAfterMs`. Queue details distinguish `concurrency` and `rate_limit`. Origins are
  `api`, `mcp`, `compat`, `channel`, `schedule`, `swarm`, `workflow`, `internal` and `agent`.
- When the request has an actor, the event includes `actor` and the current `userId` (the actor itself
  unless linked). Both fields are omitted for older rows and when the actor is unavailable, including
  rate limits checked before the request body is read.
- `events` counts all rows. `refused` counts `concurrency_refused`, `rate_limited`, `queue_full`, `browser_limit`,
  `agent_busy` and `quota_refused`. `queued` counts queue entries and `expired` counts `queue_expired`.
  `avgWaitMs`, `p90WaitMs` (nearest rank) and `maxWaitMs` use measured waits, including `dequeued` and
  `queue_expired`. They are null without samples. One run may have several events.

Coverage describes this tenant's retained admission log. Admission events carry no charges
(`coverage.costs` is null). Reads cover at most 30 days and the latest 50,000 events. Recording is best effort.
