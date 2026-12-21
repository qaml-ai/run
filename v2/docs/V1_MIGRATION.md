# v1 account migration

camelRun v2 replaced v1 on 2026-11-21 without moving accounts: v1 users signed up again and got new `tnt_` tenants.
This flow moves what a v1 account still had into the v2 account of the person who owned it, once.

Code: `worker/src/v1-migration-plan.ts` (pure: export shapes, matching, model mapping, the plan) and
`worker/src/v1-migration.ts` (loading, applying, claiming). Tests: `tests/v1-migration-plan.test.ts`,
`tests/v1-migration.test.ts`.

## The export

The full v1 data survives only in the RDS snapshot `camelai-agent-runtime-control-final-retirement` (2026-11-22). It
was restored once, privately, on 2026-12-01 and read into `MEDIA_BUCKET` under `ops/v1-export/`; the restored
instance was deleted the same hour. Nothing reads the snapshot at runtime.

- `ops/v1-export/<v1tenant>.json`: identity (sign-in, GitHub login and numeric id, Google sub, emails with their
  source), the credit ledger with computed remaining paid and free balances, definitions at their latest revision, live
  agents, schedules, channels, webhook endpoints, the trigger count, provider-key metadata (provider names only), and
  whether history and volume data still exist. Sealed material (MCP headers, channel tokens, signing secrets) is not
  exported; where it existed the record says so.
- `ops/v1-export/index.json`: `google:<sub>`, `v1_tenant:<u-id>`, `github:<id>`, `github_login:<login>` and
  `email:<lowercased>` mapped to v1 tenants, and each tenant's status: `eligible`, `excluded` (abuse), `premigrated`
  (moved by hand on 2026-11-29, with its v2 tenant) or `operator` (operator-made test tenants).

Remaining balances are computed from the ledger in order: grants and positive adjustments add free credit, purchases
add paid credit, refunds remove paid credit, and spend draws free credit first, then paid. The stored v1 balance is
authoritative when it is lower. Unbilled v1 tenants (`billing = 'none'`) move no credit, and an open payment dispute
holds back paid credit.

## Claiming

A claim is a row in `v1_migrations(v1_tenant PK, v2_tenant, state, at, matched_by, lease_until, summary_json)` in the
console-accounts Durable Object, written compare-and-set. The first v2 tenant to claim a v1 tenant owns it for good.
`claiming` carries a five-minute lease so a concurrent claim for the same tenant waits instead of applying twice. A
failed apply releases the lease and the next sign-in retries; every step is idempotent. States are `claiming`, `done`,
`manual` (pre-migrated) and `excluded`.

At a verified console OAuth sign-in (`/v2/admin/console/oauth-login`) the worker looks up the sign-in's keys:

- Google: `google:<sub>` and the deterministic v1 tenant id `u-` + sha256("google:" + sub)[:16].
- GitHub: `github:<numeric id>`.
- Every email the provider marks verified: `email:<address>`.

A GitHub login is never a key: logins are renamed and re-registered, so a username alone never merges. A v1 email
account matches only when the provider verifies that email now.

If the person already has a v2 tenant, the v1 account merges into it; otherwise it migrates into the tenant being
created. A sign-in that matches an excluded v1 account gets nothing, and a new tenant for it gets no starter or infra
credit. Excluded and operator accounts never show a notice.

"Link a previous camelRun account" (in **Settings → Account**, choose **Link it** on the
**Previous account** row) signs in with the other provider while signed in. The ingress
seals the signed-in tenant into the OAuth state, checks the session again at the callback, and calls
`/v2/admin/console/v1-link`, which runs the same claim into that tenant. It does not change the console session or add
a sign-in method.

The flow is off unless `V1_MIGRATION` is `claim` (production ships `off`). The admin endpoints below work either way.

## What moves

- Unused paid credit, in full: `addCredits`-style ledger row `v1-migrate:<v1tenant>:paid` (`topup`).
- The unused free grant, only when the v2 tenant never received the v2 starter credit (`initial_grant`), capped at $5
  across all v1 accounts merged into one v2 tenant: `v1-migrate:<v1tenant>:grant` (`grant`). One transaction checks
  the cap and writes the row.
- Definitions (slug = the v1 name, lowercased), created only when absent. A v1 model maps only to the same provider and
  id in the v2 catalog (v1 `google/` is v2 `gemini/`; `camelrun/default` or none is the platform default). A model with
  no equivalent keeps the definition without a model and with `modelNeedsChoosing: "<v1 provider/id>"`; creating an
  agent from it without a model is refused with `409 model_required`, and the console shows "Pick a model" for
  that definition in the **Agents** list and on its page.
- Live general agents (key = the v1 key), created only when absent, so an agent the person already made in v2 with the
  same key is kept. Agents whose model has no equivalent wait and are listed in the notice.
- Builtins: `web_fetch`, `web_search`, `delegate`, `ask_user` (as `human`), and `fileTools`/`codeMode` as `files` and
  `codemode`. MCP servers without credentials move if their URL passes the webhook URL check; servers that needed a
  token are listed to re-add. Dropped settings (run limits, temperature, mounts, OpenAPI sources, delegate allowlists)
  are listed in the dry run.
- Schedules on migrated agents (`sch_v1<hash>`), interval or cron prompts only.

Not moved: v1 API keys, provider keys (people re-enter them), channels and webhook endpoints (their bot tokens and
signing secrets stay sealed; the notice lists each one to recreate, and says nothing about them when an account had
none), chat history.

The console shows a one-time banner (`GET /v2/me/v1-migration`, `POST /v2/me/v1-migration/dismiss`): what moved, the
credit, "create new API keys", "re-enter provider keys" and "old chats are not available".

## Operator endpoints

- `GET /v2/admin/ops/v1-migration/:v1tenant`: dry run. The export status, the claim row, the v2 tenant the account's
  provider identity already signs in to, and the plan. Changes nothing.
- `POST /v2/admin/ops/v1-migration/:v1tenant` with optional `{ "v2TenantId": "tnt_..." }`: runs the claim into that
  tenant, else into the v2 account the provider identity already signs in to, else into a new tenant linked to the
  Google sub or GitHub id (and Google-verified emails), so the owner's first sign-in lands in it. An email-only v1
  account has no provider identity and is claimed at sign-in only.
