# Teams: backend design

Status: approved 2026-12-07; Deploy 1 built on `teams/backend`. The product decisions are in the Teams v1 spec. This
document says how the backend implements them and where it proposes changes (§11). §16 records what changed while
building it, including the co-founder's verified-email rule for invites (§5).

## Summary

- **A team is a tenant.** Memberships and invites live in the directory object (`__console_accounts__`), which is the
  source of truth. Each tenant object mirrors its members and holds one console API key per member.
- **One console key per membership.** The `cr_console` cookie carries that key and the person's `accountId`. The key
  row records the account, so the Worker learns who is calling from the key alone. Key lookups are not cached, so
  deleting the key (removal) or rewriting its scopes (role change) applies on the next request.
- **Roles are scopes.** Admins hold `*`. Members hold a new scope, `member`: everything except `admin`, billing writes
  and team writes. The existing rule (mint only what you hold) keeps Members from minting more.
- **No mass logout.** Ingress swaps an old cookie's shared tenant key for the person's member key on its next
  request, after resolving who the person is and checking the membership.
- **Invite email runs on the directory object's alarm scheduler**, in the same object as the invite.
- **Rollout: code with teams off, then a config deploy that turns them on** once every Durable Object runs the new
  code, then a cleanup deploy 30 days later.

## 1. Data model

### Directory (`__console_accounts__`, `ensureConsoleAccountTables` in `v2/worker/src/tenant/accounts.ts`)

```sql
CREATE TABLE IF NOT EXISTS team_members (
  tenant_id TEXT NOT NULL, account_id TEXT NOT NULL,
  role TEXT NOT NULL,                  -- 'admin' | 'member' | 'removed' (kept, so rev survives)
  rev INTEGER NOT NULL,                -- +1 on every change of this row
  joined_at INTEGER NOT NULL, invited_by TEXT, invite_id TEXT,   -- invited_by NULL for founders
  removed_at INTEGER, removed_by TEXT,
  PRIMARY KEY (tenant_id, account_id));
CREATE INDEX IF NOT EXISTS idx_team_members_account ON team_members(account_id);
CREATE INDEX IF NOT EXISTS idx_console_accounts_tenant ON console_accounts(tenant_id);

CREATE TABLE IF NOT EXISTS team_invites (
  id TEXT PRIMARY KEY,                 -- tinv_<16 hex>
  tenant_id TEXT NOT NULL, email TEXT NOT NULL, email_norm TEXT NOT NULL,
  role TEXT NOT NULL, invited_by TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,     -- SHA-256 of the current token
  token_sealed TEXT NOT NULL,          -- sealSecretBound(token, VAULT_SECRET, aad = invite id)
  origin TEXT NOT NULL,                -- https://<first PUBLIC_HOSTNAMES entry>
  status TEXT NOT NULL,                -- pending | accepted | revoked | expired
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  accepted_by TEXT, accepted_at INTEGER, revoked_by TEXT, revoked_at INTEGER,
  email_status TEXT NOT NULL,          -- sending | sent | failed | not_configured
  email_attempts INTEGER NOT NULL DEFAULT 0, email_next_at INTEGER, email_error TEXT,
  last_send_at INTEGER);               -- last create or resend (1/minute rule)
CREATE INDEX IF NOT EXISTS idx_team_invites_tenant ON team_invites(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_team_invites_due ON team_invites(email_next_at) WHERE email_status = 'sending';
CREATE TABLE IF NOT EXISTS team_invite_old_tokens (token_hash TEXT PRIMARY KEY, invite_id TEXT NOT NULL, replaced_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS team_email_sends (tenant_id TEXT NOT NULL, at INTEGER NOT NULL);  -- email caps
CREATE INDEX IF NOT EXISTS idx_team_email_sends ON team_email_sends(tenant_id, at);
CREATE TABLE IF NOT EXISTS team_sync (tenant_id TEXT NOT NULL, account_id TEXT NOT NULL, rev INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, PRIMARY KEY (tenant_id, account_id));
```

Guarded `ALTER TABLE console_accounts ADD COLUMN` (via `ensureColumns`): `last_team_id TEXT`, `first_tenant_id TEXT`
(the first team the person created) and `pending_tenant_id TEXT` (a personal team being created, §6). Added with
the verified-email rule (§16): `pending_invite_id TEXT` (a password signup waiting for verification, §5), and
`email_verified TEXT` and `email_verified_at INTEGER`, which only the account-email work writes. `team_members` also
has `invited_email TEXT`, the address the invite went to.

**`console_accounts.tenant_id` narrows in meaning** (spec change 1): it is the team the person created, and `''` when
there is none. The column is `NOT NULL`, so `''` avoids a table rebuild. An account created through an invite has
`''`. A founder who is removed or leaves gets `first_tenant_id = COALESCE(first_tenant_id, tenant_id)` and then
`tenant_id = ''`, in the same transaction. Sign-in writes the ops registry and the tenant abuse identity for
`saved.tenantId` (`v2/worker/src/index.ts:2472`, `:2511`); with this meaning those writes keep landing on the
person's own team only (§10). Landing on sign-in uses `last_team_id` first (§6).

### Tenant object (`ensureSql` in `v2/worker/src/tenant/runtime.ts`)

```sql
CREATE TABLE IF NOT EXISTS team_members (
  account_id TEXT PRIMARY KEY,
  role TEXT NOT NULL,                  -- 'admin' | 'member' | 'removed' (tombstone)
  rev INTEGER NOT NULL,                -- the directory rev this row reflects
  key_id TEXT, key_sealed TEXT,        -- the member's console key; NULL when removed
  updated_at INTEGER NOT NULL);
-- tenant_kv entry 'team_legacy_grant_cutoff': OAuth grants without accountId issued before it are refused (§9)
```

Guarded `ALTER TABLE api_keys ADD COLUMN account_id TEXT` (member console keys only) and `created_by_account_id
TEXT` (who minted a key; spec §4).

### Lazy backfill

Every directory method that reads memberships first runs, for the tenant or account it touches:

```sql
INSERT OR IGNORE INTO team_members (tenant_id, account_id, role, rev, joined_at)
SELECT tenant_id, id, 'admin', 1, created_at FROM console_accounts WHERE tenant_id = ?1;  -- or: id = ?1 AND tenant_id <> ''
```

Every existing account becomes an Admin of its tenant the first time it is looked at, with no migration and no
marker column. `OR IGNORE` leaves a demoted founder's `member` row and a removed founder's `removed` row alone, and
a removed founder also has `tenant_id = ''`. Several legacy accounts on one tenant all become Admins.

### Two objects, one truth

The directory decides; the tenant mirror enforces. Every change is one directory transaction that bumps the row's
`rev` and upserts `team_sync(tenant, account, rev)`, followed by `applyMember({ accountId, role, rev })` on the tenant,
which applies only a `rev` newer than the one it holds:

| Change | Directory transaction | Tenant `applyMember` |
|---|---|---|
| Accept | consume the invite; role from the invite (and the account, for a new person) | mint the console key |
| Role change | last-admin check; new role | update the mirror and the key's `scopes_json` |
| Remove or leave | last-admin check; role `removed`; clear `tenant_id`/`last_team_id` that point here | delete the key row; keep a tombstone |

The acknowledgment deletes the `team_sync` row only if its `rev` still matches. A directory alarm job
(`directory:team-sync` on the existing `AlarmJobs`, `retry` policy) replays rows that were not acknowledged.
Sign-in and switch call `applyMember` with the `rev` they read, so a sign-in that read `admin` just before a removal
cannot mint the key again: the tenant holds the newer `rev` and answers `stale`, and the caller reads the directory
again.

Removal and role change wait for the tenant's acknowledgment (bounded `retry`) before answering. If the tenant cannot
be reached, they answer 503 `team_change_pending`: the directory already treats the person as removed, so nothing
reissues a key, the sync job keeps trying, and repeating the request is safe. A 204 always means the key is gone.

## 2. Console credential per membership

**The key** is an ordinary tenant API key (`mintTenantApiKey`) named `console-member`, with `account_id` set and
scopes `["*"]` (Admin) or `["member"]` (Member). `applyMember` seals a fresh key (async), then in one
`transactionSync` checks `rev` and either keeps the existing key or inserts the key row and mirror row, so concurrent
sign-ins converge on one key. A person's browsers share their key for that team.

**AuthContext** gains `accountId?: string`, which `verifyApiKey` reads from the key row. The proxy forwards only the
bearer (`v2/ingress/console.ts:1093`) and needs nothing more.

**The cookie** gains `accountId?: string`. The envelope stays `v2.`; the decoder drops unknown fields
(`v2/shared/console-session.ts:61`).

**Timing.** The Worker looks every tenant key up in the tenant's SQLite on every request, with no cache
(`v2/worker/src/auth.ts:120`). Deleting a member key fails that person's next request with 401; new scopes apply on
the next request; nobody else is affected. Runs already started continue. The console's agent stream is read-only SSE
and re-authenticates when it reconnects; WebSockets need an API key, which removal does not revoke (§7).

**Old cookies.** Ingress gets one session loader, used by the `/console/v2/*` proxy, `/oauth/authorize`, the v1 link
callback and the new team and invite routes. A cookie without `accountId` (other than scan login, `tnt_scan_…`) is
upgraded first: ingress sends the cookie's tenant, key and identity to a new admin-authenticated Worker endpoint,
`POST /v2/admin/console/session`, which:

1. verifies the key against the tenant;
2. takes `account_id` from the key row if it has one;
3. otherwise resolves the person with the existing identity lookup (`lookupConsoleAccount`,
   `v2/worker/src/tenant/accounts.ts:741`): `github:<providerId>` first, then the cookie's email through the
   `oauth_email:` or `email:` key that matches its provider. Never "the only account on the tenant": after a removal
   that would hand one founder's cookie to another;
4. requires that account's membership in the tenant (after backfill) and returns `applyMember` for its role.

Ingress re-seals the cookie with the new key and `accountId`, keeps the original `exp`, sets it on the response and
forwards the request with the new key. Not a member, or no match: 401, and the cookie is cleared at both paths as
today. A bearer-only request is forwarded unchanged.

**The shared per-tenant key.** Once teams are on, sign-in stops issuing it and ingress never forwards it. The
cleanup deploy (§12) deletes `console-session` rows on tenant schema init and retires `ensureTenantConsoleKey`, the
`__console_session_key__:<tenant>` objects and `console_accounts.sealed_console_key` (left unused). Old console keys
named `default` are real API keys of the team and are left alone.

**GitHub outage path.** When GitHub email verification is down, ingress reissues the prior cookie if its tenant and
provider match (`v2/ingress/console.ts:732`). Two teammates on one browser would match, so it also requires the same
`accountId`.

**Console keys stay out of the token list.** Today `GET /v2/tokens` lists the console key and the UI hides the
`current` row (`v2/worker/src/tenant/keys.ts:163`); with member keys any member could see and revoke the others'
sessions. The list leaves out rows with `account_id` and rows named `console-session` or `scan-login-session`, and
`DELETE /v2/tokens/:id` answers 404 for them. `POST /v2/tokens` reserves `console-member`, and `isConsoleSignInKey`
(`v2/worker/src/tenant/keys.ts:13`) counts it, so first-API-run metrics stay right.

## 3. Roles and scopes

`scopeGrants` (`v2/worker/src/lib/scopes.ts:3`) gets one rule: a held `member` grants every target except `admin`,
`billing:write` and `team:write`, including routes that require `*`. Many routes require `*` today (settings, BYOK
providers, definitions, skills, channels, webhooks, media, the facades) and the spec gives them all to Members, so an
explicit list would mean renaming a dozen scopes. `member` has no colon, so no `x:*` scope grants it.

Minting (`assertCanMintScopes`) for a `member` holder: allowed for any scope except `*`, `admin`, `billing:write`,
`team:write`, `billing:*` and `team:*`. So `member`, `agent:*` and AgentCore's default `agentcore:*` work. A `member`
caller who omits `scopes` gets `["member"]` instead of a refusal, so "Full access" works for Members. Other callers
are unchanged. New scopes: `team:read` (everyone) and `team:write` (Admins).

**Internal keys.** The Anthropic deployment and OpenAI automation paths mint their own `*` keys
(`v2/worker/src/compat/anthropic/deployments.ts:756`, `v2/worker/src/compat/openai/routes.ts:2752`). They get the
creator's scopes instead, and `created_by_account_id`. A Member's automation then runs with Member power.

**What Members lose** (everything else is unchanged):

| Route | Today | With teams |
|---|---|---|
| `PATCH /v2/billing` (monthly cap), `POST /v2/billing/checkout` | `billing:write` | unchanged; Members lack it. `ledger.ts:395` also rechecks the stored key |
| `PATCH /v2/billing/auto-top-up` | any tenant key may send `{"enabled":false}` | requires `billing:write` |
| `POST`, `DELETE /v2/billing/auto-top-up/card`, `POST …/card/complete` | any tenant key plus `canEnableCharges` | requires `billing:write` too |
| `POST /v2/tokens`, AgentCore access keys | grant only what you hold | Members cannot mint `*`, `admin` or billing or team writes |
| v1 account link (`POST /v2/admin/console/v1-link`) | the signed-in tenant | Admins only (ingress sends `accountId`): it moves another account's resources into the team |
| Team writes | new | `team:write` |

The auto-top-up change also stops scoped API keys without `billing:write` from disabling auto top-up; I think that
is a fix. Members keep `GET /v2/billing`, `GET /v2/usage` and the auto-top-up read.

**Team routes** (all `disallowOAuth`; writes also need a person, `auth.accountId`, else 403):

| Route | Check |
|---|---|
| `GET /v2/team` | `team:read`. Members and pending or expired invites; `url` for Admins only |
| `PATCH /v2/team` | `team:write`. Name 1–60 characters without `://`, `<`, `>`; updates `tenant_profile.name` |
| `POST /v2/team/invites`, `POST …/:id/resend`, `DELETE …/:id` | `team:write` |
| `PATCH /v2/team/members/:accountId` | `team:write`; not the last Admin |
| `DELETE /v2/team/members/:accountId` | `team:write`, or your own account (leave); never the last Admin |

Team writes, cap changes and key mints by a person audit to `ops_audit` as `account:<usr_…>` instead of
`api_key:<prefix>`. New codes in `lib/error-codes.ts`: `team_last_admin` 409, `team_member_not_found` 404,
`team_invite_not_found` 404, `team_invite_expired` 410, `team_invite_revoked` 410, `team_invite_used` 409, `team_full`
409, `team_invite_rate_limited` 429, `team_name_invalid` 400, `team_change_pending` 503.

## 4. Invites

- **Create**: at most 50 emails per request, each trimmed, checked with the signup email rule and deduplicated. In one
  directory transaction, pending invites past `expires_at` become `expired`, then each email is skipped as
  `invalid_email`, `already_member` (a member's account email matches), `already_invited`, or `limit` (50 pending,
  100 members plus pending, or an email cap). Each new invite gets a 32-byte base64url token (hashed for lookup,
  sealed for copying), a 7-day expiry, `email_status = sending` (`not_configured` when `emailConfigured(env)` is
  false), a `team_email_sends` row and the send job (§8).
- **Email caps**: 30 per team per rolling hour and 200 per rolling day, counted when an email is queued (create or
  resend). Rows older than a day are pruned on insert.
- **Resend**: pending or expired invites, at most once a minute (else 429 with `Retry-After`), within the caps. New
  token (the old hash moves to `team_invite_old_tokens`), new 7-day expiry, back to `pending` and `sending`.
- **Revoke**: pending or expired become `revoked`. Accepted answers 409.
- **Single use**: accept sets `accepted` in the transaction that adds the membership.
- **Lookup**: by current hash, then old hash (reported as `revoked`). The public `GET /console/auth/invites/:token`
  charges a new per-IP bucket in the existing limiter (`signup-guard.ts`, 60 per 10 minutes, fails open like the
  others).
- **Retention**: final rows are pruned 90 days after they end, by the email job.

## 5. Accept flows

The token travels as `teamInvite`: in the `POST /console/auth/github` and `/google` start body (or `?teamInvite=` on
GET), sealed into the existing `cr_oauth_signup` cookie beside `inviteCode` (`v2/ingress/console.ts:105`); and in
the `POST /console/auth/signup` and `/console/auth/password` bodies. The Worker's `oauth-login`, `password-signup` and
`password-login` take it and return `accountId`, the active team, and `joinedTeamId` or `inviteError`.

| Path | What happens |
|---|---|
| Signed in | `POST /console/auth/invites/:token/accept` (same-origin check): directory `acceptVerifiedInvite`, then `applyMember`; ingress re-issues the cookie for the team and sets `last_team_id` |
| Who may accept | Only an account whose verified emails include the invited address (revised by the co-founder, 2026-12-07). Google and GitHub: the provider-verified addresses we hold (any, e.g. a GitHub secondary). Password: the account email once the account-email flow verified it (`console_accounts.email_verified`). Otherwise 403 `team_invite_wrong_account`, or 403 `team_invite_email_unverified` for a password account that owns the address but has not verified it. A forwarded link is useless to anyone else |
| Already a member | The same ownership check; then the invite is marked accepted by them, their role is kept, the session switches |
| Signed out, existing account (any method) | Normal sign-in with its usual checks, then the same accept. On a refusal the person is still signed in and lands on `/console/invite/<token>?error=<code>` |
| Signed out, new person, Google or GitHub | Today's new-account checks: verified email, signup IP/ASN limits, disposable domains. If the provider's verified emails do not include the invited address, no account is created and the person lands on `/console/invite/<token>?error=team_invite_wrong_account`. Otherwise directory `createAccountFromEmailInvite` creates the account (`tenant_id = ''`), its identities and the membership and consumes the invite in one transaction. No tenant, signup reservation, starter credit or new-tenant quota |
| Signed out, new person, password | The signup email must be the invited address. Turnstile (`signup`), the password rules and `SIGNUP_MODE=oauth_only` apply. The account is created with no membership and no team, linked to the invite (`pending_invite_id`), and no session; the account-email flow sends the verification email. Verifying calls `acceptPendingInviteOnVerified(accountId)`, which joins the team in one transaction. Until then sign-in lands on the invite page and never creates a personal team. A sign-in after verification joins the team if the verification call did not |

- **`SIGNUP_MODE=invite`**: a valid team invite stands in for the operator code for this account. It does not let
  the account create a funded personal team later (§6).
- **v1 migration** matching does not run for an invite signup (no tenant to migrate into); it runs when the person
  creates their own team.
- **Retries are safe**: `acceptVerifiedInvite` succeeds when the invite was already accepted by the same account, and sign-in
  repairs a missing key.
- **Refusals**: expired or revoked (410), used by someone else (409), unknown (404), not the invited address
  (403 `team_invite_wrong_account`) or not verified yet (403 `team_invite_email_unverified`), a team at 100 members
  (`team_full`), a person already in 50 teams (`team_membership_limit`; spec change 4: the teams list reads each
  team's name).
- **Redirect**: a pending hosted MCP authorization or an explicit `next` still wins, as onboarding asserts. Otherwise
  `/console/?joined=<teamId>`. If the invite fails during sign-in, an existing account still signs in and lands on
  `/console/invite/<token>?error=<code>`, which says what happened; a new person gets no account and the same page.
  An OAuth sign-in that fails for any other reason while an invite is in flight lands there too. Ingress sends
  `Referrer-Policy: no-referrer` for `/console/invite/*`, since the token is in the path.

## 6. Switching, landing, zero teams

- **Landing** at sign-in: the accepted invite's team, else `last_team_id` if still a member, else the person's own
  team, else the earliest membership.
- **Switch** (`POST /console/auth/teams/switch`): ingress sends the cookie's `accountId` and the team to
  `POST /v2/admin/console/session`, which checks the membership, returns `applyMember`'s key and sets
  `last_team_id`. **List** (`GET /console/auth/teams`): memberships and counts from the directory, names from each
  team's profile.
- **Removed from the active team**: today ingress clears the cookie when a cookie-backed `/v2/me` gets 401
  (`v2/ingress/console.ts:1127`). With an `accountId` it first asks for a fresh landing (never creating a team) and
  retries once, so the person lands in another team instead of being signed out. Old cookies and bearer-only requests
  behave as today.
- **Zero teams at sign-in** creates a personal team, as the spec says, under signup rules (spec change 2):
  1. `SIGNUP_MODE` applies: in `invite` mode it needs an operator code, so a team invite cannot turn into a funded
     tenant. Signup IP/ASN limits apply.
  2. The id is reserved in the directory first (`pending_tenant_id`, set once and reused), then `initTenant`, which is
     idempotent for an existing profile, then the directory commits `tenant_id`. Concurrent sign-ins or a crash make
     one tenant, not several. Not `claimSignupTenant`: its reservation returns the tenant this email first signed up
     with, which may now belong to other people.
  3. Signup grants only if `first_tenant_id` is empty (the person never created a team), so being removed and signing
     in again does not mint $5 of infra credit each time. The $1 grant still needs the unclaimed email hash; the
     "an account already has this email" check skips the person's own account.
  4. The ops registry and abuse identity are written as for a signup.

## 7. Removal, leave, role change

Removal (or leave) runs the directory transaction, then `applyMember` (the next console request fails), sets the
legacy grant cutoff if a founder left (§9), then sweeps hosted MCP grants and answers 204 (§1 for failures).

Kept, because they belong to the team: API keys the person made, agents and the agent tokens returned when they were
created, runs, schedules (no owner field), channels (their `owner` is a platform sender, not a console person),
webhooks, BYOK keys, vault credentials, repos and spend. OAuth client registrations are global. **A removed person who
copied an API key or agent token keeps that access until an Admin revokes it**; likewise a demoted Admin keeps `*`
keys they minted. The spec keeps team keys on purpose. To make cleanup one step, I propose
`DELETE /v2/team/members/:accountId?revokeKeys=true`, which also deletes the keys they created (the token list shows
`createdBy` either way).

A role change rewrites the console key's scopes: a demoted Admin gets 403 on billing writes from the next request.

## 8. Invite email delivery

- **Mechanism: the directory object's `AlarmJobs`** (`v2/worker/src/lib/alarm-jobs.ts`), one job
  `directory:team-invite-email` (`retry` policy) kept at the earliest `email_next_at`. Chosen over a queue because the
  invite and its job are written in one object, so a crash cannot leave an invite that never sends; the state lives on
  the row, so resend and revoke just rewrite it; and no new binding is needed. Volume is at most 200 a day per team.
  A queue would need a sweep for lost sends and a call back to the directory for each result.
- **A run** takes up to 25 due invites, four at a time. Rows no longer pending, or expired, are marked `failed` and
  dropped. For the rest it reads the team name from the tenant profile and the inviter from the directory, opens the
  token, renders the template and calls `sendEmail(env, { to, subject, html, text, replyTo: inviterEmail, tag:
  "team_invite" })` under `withTimeout(15_000)`.
- **States**: `sending` → `sent`. `not_configured` when email is not set up (checked again at send time). A
  retryable failure tries again after 1, 5, 30 and 120 minutes, then `failed`; a permanent failure is `failed` at once.
  Resend resets the count. A crash after the provider accepted can send twice; we accept that.
- **Logs**: `logEvent("team_invite_email", { inviteId, tenantId, attempt, status, latencyMs })`, never addresses.
- **Template**: `v2/worker/src/email/templates/team-invite.ts` exports `renderTeamInviteEmail({ inviterName,
  inviterEmail?, teamName, role, url, expiresAt }) -> { subject, html, text }`. The backend ships a plain placeholder
  and the UI lead replaces it. The team name is escaped and cut to 60 characters there, because older names can be
  120.

## 9. Hosted MCP consent and grants

- **Handoff**: after the session loader, ingress adds `accountId` to `X-OAuth-Session`.
- **Authorize** checks the tenant's member mirror for that account and treats a removed person as signed out. Today
  the handoff never checks the key (`v2/ingress/index.ts:86`), so without this a stale cookie could create a grant.
- Hosted MCP consent shows the active team and lets a member select one, several or all listed teams.
  The consent form binds the roster to the session. A changed roster requires a fresh form.
- Codes and grants carry the member's `accountId`. A multi-team grant stores a fixed `teamIds` list. The first
  team in directory order holds the grant. Secondary teams use an index to look it up when a workflow resumes.
  The grant is checked against every selected team on exchange, refresh and use. Losing any membership ends the
  shared connection. The client reconnects to choose a new set.
- **Every check is a tenant call, not R2 state.** A new tenant method, `checkOAuthAccess({ accountId?, issuedAt })`,
  replaces `assertAccountAccess()` in hosted MCP (`v2/worker/src/hosted-mcp.ts:413`), REST OAuth
  (`v2/worker/src/auth.ts:98`), token exchange and refresh. It keeps the suspension check, and refuses a grant whose
  account is not a member, or a grant or code without `accountId` issued before `team_legacy_grant_cutoff`. It is a new
  method on purpose: an old tenant answers "method missing" and the caller fails closed, where an extra argument to
  the old method would be ignored. A single-team grant still makes one check. Scopes need no change: grants
  carry `agents` or `mcp`, which Members have, and `get_billing` already refuses OAuth.
- **Grants from before this change** have no `accountId`, and only founders' sessions could create them. Removing or
  demoting a founder sets the cutoff to now, so those grants and any unredeemed legacy codes stop working; other
  founders on the same tenant, if any, reconnect.
- **The R2 sweep** sets `revokedAt` on the person's grants (and on legacy grants after a cutoff) so they leave ops
  reports. It is cleanup; correctness does not depend on it. Today refresh and the `usedAt` update rewrite the whole
  grant from an earlier read and can undo a concurrent `revokedAt` (`v2/worker/src/oauth.ts:748`, `:882`); that
  existing race is worth a conditional write, but this design does not rely on it.

## 10. Ops and abuse

Fixed in this work:

- **Ops identity, staff classification, abuse exemption**: sign-in writes `ops_tenants` and the abuse identity only
  for the person's own team and skips `''` (`registerOpsTenant` already refuses blank ids). A staff member who joins a
  customer's team does not relabel it as staff, drop it from customer counts, or give it the internal-domain abuse
  exemption.
- **Directory merge** (`listOpsTenants`, `v2/worker/src/tenant/ops.ts:291`): skip accounts with `tenant_id = ''`.
- **Admin link** (`linkConsoleAccountToTenant`: `WHERE tenant_id = ? LIMIT 1`, unordered): add `ORDER BY
  created_at`. The linked account becomes an Admin through the backfill.
- **Analytics**: `team_invite_created`, `team_member_joined { newAccount, method }`, `team_member_removed`.

Noted, not changed: ops signups and growth count tenants, so invited people do not show as signups (the events cover
them). Abuse counters, quotas and suspension stay per tenant, so one member's abuse can suspend the team. A member
count in the ops customers view can come later.

## 11. Changes to the spec and the §5 contract

Spec changes:

1. `console_accounts.tenant_id` means the team the person created, `''` if none (§1); the landing order replaces "home
   team" (§6).
2. Zero-team sign-in follows signup rules: `SIGNUP_MODE`, IP limits, grants only for people who never created a team
   (§6).
3. Removal stops new requests at once. Runs already started continue, and keys and agent tokens the person holds keep
   working until revoked (§7).
4. A person can be in at most 50 teams (§5).

Contract changes (additive unless marked):

1. **Invite on sign-in**: field `teamInvite` in the provider start body (or `?teamInvite=`), the password signup body
   and the password sign-in body. Password responses return `next` as `/console/?joined=<teamId>`, or
   `/console/invite/<token>?error=<code>` when the invite failed. A password signup through an invite answers
   `{ next, pendingVerification: true }` with no session until the email is verified.
2. **Invite status**: a link replaced by a resend reports `revoked`. `inviter` is also returned for `expired`,
   `revoked` and `accepted`, so the page can say "Ask <inviter> for a new invite". `team` stays valid-only.
   `signedIn` is `{ name, email, matches, verified } | null` (does the signed-in account own the invited address, and
   is that verified). With teams off the route answers 404 `teams_disabled`.
3. **Accept errors**: 410 `team_invite_expired` or `team_invite_revoked`; 409 `team_invite_used`, `team_full` or
   `team_membership_limit`; 403 `team_invite_wrong_account` or `team_invite_email_unverified`; 404
   `team_invite_not_found`.
4. **`GET /v2/team`**: `you` is `null` for an API key that is not a person's console key (type change). Optional
   `Invite.status: "pending" | "expired"`. `Member.invitedEmail?` when the invite went to another address of the
   same person (for example a GitHub secondary). `/v2/me` also returns `accountId`.
5. **Members**: `DELETE /v2/team/members/:accountId?revokeKeys=true`; removal and role change can answer 503
   `team_change_pending` (safe to repeat).
6. **Tokens**: a Member's full-access key has `scopes: ["member"]`; list items gain `createdBy: { accountId, name } |
   null`; console keys never appear.
7. **Teams off**: until the flag is on (§12), `/v2/me` has no `team` and the team routes answer 404. The UI shows team
   features only when `/v2/me` has `team`.

## 12. Rollout

Durable Objects pick up new code up to 24 hours after a deploy (`code_update_strategy: deferred`), and the deploy job
ships ingress last, minutes after the Worker (`.github/workflows/deploy.yml`). A single switch-on deploy would have a
window where an old ingress forwards old keys while removals already work. So:

1. **Deploy 1: code, teams off.** New tables and methods reach the Durable Objects as they update. The stateless
   Worker reads a new var, `TEAMS_ENABLED` (off by default; documented in `v2/config/settings.json` and the
   self-host guide, with a "Config changes" line in the release note). Off means today's sign-in and cookies, no
   team routes, and the loader passes old cookies through (ingress keeps an "off" answer for a minute, so this costs
   one call per isolate per minute). Ingress and Worker can deploy in either order.
2. **Deploy 2, at least 24 hours later: `TEAMS_ENABLED=true`**, a config-only deploy of the stateless Worker, which
   takes effect at once. By then every object and the ingress run the new code. The repo's skew guard
   (`isMissingRpcMethod`, `v2/worker/src/tenant-rpc.ts:6`) stays on every new call and fails closed (503) in case of a
   rollback.
3. **Deploy 3, 30 days after Deploy 2** (the last day an old-format cookie was issued): ingress refuses cookies without
   `accountId` (scan login aside), the upgrade path and `ensureTenantConsoleKey` go, and tenants delete their
   `console-session` rows on schema init.

The email module (`EMAIL` binding) can ship before Deploy 2; without it, invites show `not_configured` and links still
work.

## 13. Tests

New:

- `v2/tests/teams-api.test.ts`: team routes; Member 403 on checkout, monthly cap, every auto-top-up write, team writes,
  and minting `*`, `admin` or `billing:write`; Member mints `member`, `agent:*` and AgentCore keys, and gets `member`
  by default; facade internal keys carry the creator's scopes; last-admin rule on demote, remove and leave; limits;
  resend interval; name rules; console keys hidden and not revocable; `createdBy`; `revokeKeys`.
- `v2/tests/teams-sync.test.ts`: `rev` ordering (a stale sign-in after removal cannot mint the key); a tenant failure
  answers 503 and the sync job finishes; repeat of a pending removal.
- `v2/tests/teams-email.test.ts`, with the email module's in-memory outbox: sent; retry then sent; retries exhausted;
  permanent failure; `not_configured`; revoke and resend while sending; no addresses in logs.
- `v2/tests/teams-session.test.ts` (Worker and ingress): old-cookie upgrade (one account; two founders where one was
  removed: the removed one gets 401, never the other's session; demoted founder gets a member key; parallel upgrades
  converge); GitHub outage path with two teammates; switch and landing order; `/v2/me` 401 re-landing; removal fails
  the next request; role change applies on the next request; teams off behaves as today; missing methods fail closed.
- `v2/tests/onboarding-teams.test.ts`, in the onboarding suite: invite signup with Google, GitHub and password, each
  landing in the team with no personal tenant and no starter credit; signed-in accept; different email; already a
  member; expired, revoked, reused and unknown links; `SIGNUP_MODE=invite` with only a team invite, and the same
  account refused a personal team after removal; `oauth_only` refusing password signup through an invite; zero-team
  sign-in with the grant rules and one tenant under concurrent sign-ins; removal revoking the console session and
  hosted MCP access (`tools/list` 401 at once, refresh fails, a legacy grant fails after a founder is removed);
  consent showing the team name; an invite during a pending MCP authorization still resumes the authorization.

Updated: `console-ingress.test.ts`, `console-accounts.test.ts`, `oauth-mcp.test.ts`, `onboarding-mcp-oauth.test.ts`,
`signup-policy.test.ts`, `starter-credit-and-billing.test.ts` (its console-key recovery cases move to member keys),
`config-docs.test.ts` (the new var) and the ops tests for the merge and identity rules. Targeted runs on the pool,
then the onboarding suite before the push.

## 14. Risks

1. **Every console sign-in changes.** The onboarding suite covers it, and the flag keeps today's path until Deploy 2.
2. **`member` is open by default.** A future route that keeps the `*` default is open to Members, so money and people
   routes must use `billing:write` and `team:write`. A guard test lists those routes and asserts a Member gets 403.
3. **Keys the person holds outlive removal** (§7). `revokeKeys` and `createdBy` make cleanup easy, but it is the
   Admin's call.
4. **Directory load.** Team pages, invite pages, the email and sync jobs, and one count per console page load
   (`/v2/me` `teamCount`) go to the one directory object. Each is an indexed read. Measure before adding a cache.
5. **Team names.** Existing teams are named after their founder (`name || login || email`), so a first email can read
   "Ana invited you to Ana". The UI should offer to name the team before the first invite.
6. **Reply-To** is the inviter's account email only when it is verified (Google or GitHub proof, later the
   account-email flow); otherwise there is no Reply-To and no inviter address in the email (§16).

## 15. Size

About 2,200 lines of product code and as much in tests:

| Part | Lines |
|---|---|
| Directory: tables, backfill, invites, memberships, `rev` sync and email jobs | 800 |
| Tenant mirror and member keys, `verifyApiKey`, scopes and minting, token list, facade keys | 250 |
| Team routes, `/v2/me`, billing checks, audit | 350 |
| Worker sign-in, signup, zero-team and session endpoints | 350 |
| Ingress: session loader and upgrade, teams, switch, invite status and accept, `teamInvite` | 300 |
| Hosted MCP (handoff, consent, records, `checkOAuthAccess`, sweep), ops fixes, flag, template | 200 |

One backend PR (Worker and ingress change together), separate from the console UI. About four days with Codex doing
the hands-on work, plus review.

## 16. Built (Deploy 1): changes and visible edges

Changes from the sections above, decided while building:

- **Verified-email rule** (co-founder, 2026-12-07; §5, §11). An invite is bound to its address. Password accounts
  read `console_accounts.email_verified`, which the account-email work writes; this branch adds the same guarded
  columns and never writes them, so password accounts cannot accept until that work lands (teams stay off until
  then). Its verification handler calls `acceptPendingInviteOnVerified(accountId)` (directory), or the Worker helper of
  the same name in `console-teams.ts`, which also returns the member session on a join. Call it after every write of
  `email_verified` (verify, password reset, a verified provider link). It is safe to repeat. It returns `{ status }`
  (`joined` with `tenantId`, `role`, `rev`; or `none`, `unverified`, `expired`, `revoked`, `accepted`, `not_found`)
  and can throw `team_full` or `team_membership_limit` (409) or a 503. Password sign-in retries the join, so a
  failed call is not fatal.
- **Invite email**: `inviterEmail`, Reply-To and the From name "<inviter> via camelRun" only for a verified inviter
  address; otherwise plain "camelRun". A **global cap** of 1,000 invite emails per rolling day across all teams
  protects the Cloudflare account's shared 5,000-a-day quota: over it, invites and resends still succeed (the link
  works) with `emailStatus: failed`, `email_error = global_cap` and `logEvent("team_invite_email_global_cap")`.
  Cloudflare's `E_RECIPIENT_SUPPRESSED` (a recently bounced address) is permanent and ends as `failed`.
- **`member` grants are attested.** A key gets `member` power only if the tenant recorded it as a Teams grant (a
  member console key, or a key minted with teams on). A pre-existing key whose user-chosen scope list happened to
  contain `member` stays narrow, and an older tenant that cannot attest the grant fails narrow. The attestation is
  positive (`memberGrant` on the auth context): any context built without it, such as one returned by an older
  tenant object during the update window, gets no `member` power.
- **OAuth grants date from their code.** A grant's `createdAt` is its authorization code's, so a removal cutoff that
  reaches the tenant after the code exchange still cuts off a grant authorized before it.
- **Shared browsers.** A password invite signup that waits for verification, and a password sign-in refused with an
  invite error, both clear the browser's console cookie: the person who just authenticated is not left acting as
  whoever was signed in before.
- **Invite page helpers** (UI revision): a valid invite's status has `emailSignup` (`emailConfigured`), and a password
  signup through an invite on a deployment without email is refused with 409 `team_invite_email_signup_unavailable`
  before any account exists, since its verification email could never be sent. Google sign-in started from an
  invite sets `login_hint` to the invited address, read from the directory (the same rate-limited lookup as the invite
  page), never from the request.
- **Auto top-up writes** require `billing:write` only with teams on; with teams off, scoped keys may still turn auto
  top-up off as today's tests assert.
- **Personal team creation** uses a new `initPersonalTeam`, because `initTenant` always inserts an API key and so is
  not safe to retry before the member key exists.
- **OAuth access with teams off** calls `checkOAuthAccess` and falls back to the old suspension check only when the
  tenant object has not updated yet, so Deploy 1 cannot break hosted MCP and a flag rollback still honours removals.

Rare edges made visible rather than handled (each is a `logEvent`): `team_change_pending` (the tenant did not
acknowledge a removal or role change; the sync job finishes it), `team_sync_retry`, `team_sync_orphan_dropped`,
`personal_team_commit_pending` (a personal team was initialized but the directory commit failed; the next sign-in
reuses the reserved id), `team_token_creator_lookup_failed` (token list shows `createdBy.name: null`) and
`team_invite_email_global_cap`.

Edges of the verified-email rule, left as they are:

- **Provider proof is as of the last sign-in.** A signed-in accept reads the verified addresses saved at the person's
  last Google or GitHub sign-in. An address removed from their GitHub account still counts until they sign in again.
- **A leaked link plus a careless click.** Someone holding a leaked link can sign up with a password under the invited
  address (no session, no team). If the real owner then clicks the verification email for that signup, the account,
  whose password the other person holds, joins the team. The account-email work decides how verification guards this
  (for example, an email that says someone signed up with this address, or verification only in the signup's browser).
  A password reset by the owner replaces the password and so ends the other person's access.

Found in review and left as noted edges:

- **The first minute after Teams turns on.** Each ingress isolate caches whether Teams is on for 60 seconds. Until it
  refreshes, it forwards an old cookie's shared key without upgrading it, so a founder removed or demoted in that
  minute keeps that browser's old access until the cache expires. A key minted through such a session has no
  creator, like every key made before Teams, so `revokeKeys=true` does not remove it; the token list shows it.
- **Rollback.** Turning the flag off returns to today's model: anyone whose `console_accounts.tenant_id` is the team
  (its founders, including a demoted one) signs in with full access again, and people who joined by invite
  (`tenant_id = ''`) cannot sign in (400) until Teams is back on. OAuth cutoffs already recorded still apply. With
  the flag off the token list shows members' console keys; deleting one leaves that member's console sign-in broken
  after Teams is back on; nothing repairs the deleted key row automatically.
- **A reassigned password email.** An old cookie that carries only an email upgrades to the account that owns that
  email now. If an operator moved the address to another account in the same team, the browser becomes that account.
- **Invite tokens in request logs.** The invite page and the status lookup carry the token in the URL path, which
  Cloudflare's invocation logs record. With the verified-email rule a token alone cannot join a team.
- **Two providers at once.** Starting Google and GitHub sign-in in parallel tabs keeps only the later invite context;
  the earlier callback signs in without the invite.
- **The 50-team limit** does not count a personal team that is being created, so accepting invites during that
  sign-in can leave a person in 51 teams.
- **After an invite ends**, a password account that signed up through it and never verified follows the normal
  zero-team rule at its next sign-in, the same as a plain password signup (same starter-credit rules).
- **Two signups for one address at once**, a plain one and one through an invite: if the invite signup commits first,
  the plain one fails after funding its tenant, and that address's starter grant stays on the unused tenant.
- **A rejoined person** keeps an OAuth grant they authorized in the moments between their removal and the tenant
  applying it; they are a member again, so it grants nothing they could not get anew.
