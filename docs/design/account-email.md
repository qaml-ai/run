# Account email: verification and forgot password

Status: design, 2026-12-07. Addresses the open part of V2-L5 (`v2/docs/LIMITATIONS.md`): password accounts can't
prove their email, and a password user who forgets the password is locked out. Builds on the product email sender
(`v2/worker/src/email/`, `sendEmail`, #1710) and fits the Teams backend design (`docs/design/teams.md`, §1, §2, §5).

## Summary

- **Signup and sign-in never wait on email.** Password signup answers as today; the verification email is issued and
  sent after the response.
- **Verification is for password accounts only.** Google and GitHub already prove the address. Unverified people see a
  quiet prompt with "send again"; the Account page shows the status. Nothing is blocked.
- **Verifying** records the verified address on the account and marks the tenant abuse identity verified.
- **Verified unlocks** password-to-OAuth linking (a Google or GitHub sign-in with the same verified address signs into
  the password account) and the inviter's address as Reply-To in team invite emails. Starter credit is unchanged.
- **Forgot password** answers the same way whether or not the account exists. A reset sets the new password, marks the
  email verified, signs the person in and ends their other console sessions.
- New code lives in new modules. The hooks into existing paths are: password signup (queue the email), the OAuth
  account lookup (allow a verified link), the console key owner (rotate), and route registration.

## 1. Storage (directory object `__console_accounts__`)

```sql
CREATE TABLE IF NOT EXISTS account_email_tokens (
  token_hash TEXT PRIMARY KEY,      -- SHA-256 hex of the token
  account_id TEXT NOT NULL,
  purpose TEXT NOT NULL,            -- 'verify' | 'reset'
  email_norm TEXT NOT NULL,         -- the address the link was sent to
  status TEXT NOT NULL,             -- 'live' | 'used' | 'replaced'
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_account_email_tokens_account ON account_email_tokens(account_id, purpose, status);
```

Guarded `ALTER TABLE console_accounts ADD COLUMN`: `email_verified TEXT` (the normalized address that was proven) and
`email_verified_at INTEGER`. An account is verified when `email_verified` equals its normalized `email`. Accounts with
a Google or GitHub identity count as verified without the column.

- **Tokens**: 32 random bytes, base64url (43 characters), stored only as SHA-256. Single use, bound to the account, the
  purpose and the address. Verify links last 24 hours, reset links 30 minutes. Issuing a token marks the account's
  live tokens of that purpose `replaced`, in the same transaction, and deletes that account's rows older than 7 days.
- A token is redeemable only if it is `live`, unexpired, and its `email_norm` still equals the account's address.
- The table and columns are created from `ensureConsoleAccountTables` by one call into the new module
  (`v2/worker/src/tenant/account-email.ts`). TenantDO gets thin RPC methods that delegate to it.

## 2. Delivery

- The Worker issues the token (one directory call) and sends with `sendEmail` inside `waitUntil`, after the response.
  Up to 3 attempts (backoff 1 s, then 3 s) under a 20 s deadline, only while the result is `retryable`; permanent
  failures such as `E_RECIPIENT_SUPPRESSED` stop at once. Signup issues and sends entirely inside `waitUntil`.
- No durable queue: every email has a person waiting who can ask again, and a durable job would have to store the
  token sealed. A lost send costs one "send again".
- **Global cap**: at most 1,000 account emails (verification, reset, and the "you sign in with Google/GitHub" note) per
  rolling 24 hours, a constant. The Cloudflare Email Service quota (5,000 a day) is shared by every camelAI product.
  Over the cap the request answers as usual and the email is not sent; `logEvent("account_email_cap_reached")`.
- **Links** use the request's hostname when it is one of `PUBLIC_HOSTNAMES`, else the first entry; never a raw Host
  header. Paths: `/console/verify-email/<token>` and `/console/reset-password/<token>`.
- Not configured (`emailConfigured(env)` false, as on a self-host without `EMAIL`): no tokens, no prompt, and the
  console hides "Forgot password?" (`/console/auth/methods` returns `passwordReset: false`).
- Logs: `logEvent("account_email", { purpose, result, attempts, latencyMs })`. Never addresses, tokens or links.

## 3. Rate limits

Reuses `SignupGuardDO.take(limit, windowMs)` (rolling window, one object per bucket, fails open with
`auth_limiter_fail_open`), through a new helper beside `enforceAuthRateLimit`. Constants; `AUTH_RATE_LIMIT_ENABLED=false`
turns them off like the other auth counters. A refusal is `429 auth_rate_limited` with `retryAfterSeconds`.

| Bucket | Limit |
|---|---|
| Verification sends, per normalized address (signup's send counts; signed in or out) | 1 per minute, 5 per hour, 10 per day |
| Reset requests, per normalized address (counted whether or not an account exists) | 1 per minute, 5 per hour, 10 per day |
| Verification resends and reset requests, per IP (IPv6 /64) | 20 per hour |
| Token redemption (verify, reset check, reset), per IP | 60 per 15 minutes |
| All account emails, global | 1,000 per rolling day, silent (§2) |

Reset requests and signed-out resends also need Turnstile (actions `password_reset`, `verify_resend`) when it is
configured. Every 429 body carries `retryAfterSeconds`. Address buckets count requests,
not accounts, so a 429 says nothing about whether an account exists.

## 4. Endpoints

Ingress (`v2/ingress/account-email.ts`, one hook in the console router). POSTs need the console header and same
origin, like the other auth routes. All answers are `no-store`. Ingress calls admin Worker routes under
`/v2/admin/console/account-email/*` with the cookie's tenant, key, email and (after Teams) `accountId`, plus the usual
`authContext`.

| Route | Answer |
|---|---|
| `GET /console/auth/email` (signed in) | `{ email, method, verified, canSend, sentAt }` (`sentAt`: when the newest verify link was sent, or null). OAuth sessions answer `verified: true` without a directory call |
| `POST /console/auth/email/verify/resend` | Signed in (live key): 202 `{ sent: true, email }`; 409 `email_already_verified`. Signed out, `{ email, turnstileToken? }`: 202 `{ sent: true }` for every well-formed address, sent only to an unverified password account. Both: 429; 503 `account_email_unavailable` |
| `POST /console/auth/email/verify` `{ token, password? }` | 200 `{ status, email?, signedIn, sameAccount, invite?, joined?, inviteError?, next? }`, `status` one of `verified`, `already_verified`, `expired`, `replaced`, `invalid`, `sign_in_required` (§6). `joined: { teamId, teamName }` sets the session cookie and `next` (§6). With `password`: 401 `unauthorized` when it's wrong, 429 with `retryAfterSeconds` |
| `POST /console/auth/password/forgot` `{ email, turnstileToken? }` | 202 `{ ok: true }` for every well-formed address; 400 bad address; 403 challenge; 429 |
| `POST /console/auth/password/reset/check` `{ token }` | 200 `{ status: "valid", email, expiresAt }` or `{ status }` with `expired`, `used`, `replaced`, `invalid` |
| `POST /console/auth/password/reset` `{ token, password }` | 200 `{ ok: true, tenant, next }` and the session cookie, or (Teams, an invite the team can't take yet) 200 `{ ok: true, signedIn: false, inviteError, invite? }` with no cookie; 400 `invalid_password`; 410 `reset_link_expired`, `reset_link_used` or `reset_link_replaced`; 404 `reset_link_invalid` |

- A used or expired verify link for an account that is now verified answers `already_verified`.
- Every password signup's 201 also sets the signup cookie `cr_signup` (§6), and verify reads it.
- `GET /console/auth/methods` gains `passwordReset`.
- `/console/verify-email/*` and `/console/reset-password/*` get `Referrer-Policy: no-referrer` (the token is in the
  path) and serve the SPA shell signed in or out. Pages call the POSTs; a GET never consumes a token, so link scanners
  that don't run scripts can't spend it.

**Forgot password** looks the address up after the rate limits, inside `waitUntil`, so the answer and its timing don't
depend on the result: a password account gets a reset link; an account with only Google or GitHub gets a short email
naming its provider and the sign-in link; no account gets nothing.

## 5. Reset

1. The Worker hashes the new password (existing rules: 8 to 256 characters, PBKDF2 as today).
2. One directory transaction: check the token, write `password_hash` and `password_salt`, set `email_verified`, mark
   the token `used` and the account's live verify tokens `used`.
3. Mark the tenant abuse identity verified (when the account has its own tenant).
4. **End other sessions** (below), then sign in: the answer has the same shape as password sign-in, and ingress issues
   the cookie through the same code.

**Ending sessions.** A console cookie is stateless and carries a tenant key, so a session ends when its key is
deleted: the next console request gets 401 and ingress clears the cookie.

- **Teams off (today's model)**: the account's console key is its tenant's shared `console-session` key. A new owner
  method, `rotateConsoleSessionKey`, mints a fresh key, deletes the old row, and the reset saves the new sealed key on
  the account (`replaceConsoleKey`). Other accounts on a legacy multi-account tenant are signed out too and get the
  new key at their next sign-in. A historical `default` key (a real API key the person may use in scripts) is not
  deleted; the account moves to a fresh console key, and a browser still holding `default` keeps working. Rare; the
  token list shows that key.
- **Teams on**: for each active membership, a tenant method `rotateMemberKey(accountId, notBefore)` replaces that
  person's member key (same role and `rev`, new key row, mirror updated in one transaction; idempotent through the
  tenant's `member_key_rotated:<accountId>` mark). The legacy console key rotates too when the account still has one.
  Nobody else is affected. A Teams session can also act on its account ID alone (land in a team after a 401, switch,
  list teams, accept an invite), so rotating keys isn't enough: the redemption records
  `account_sessions_not_before:<accountId>` in the directory, cookies carry their sign-in time (`iat`, kept across
  team switches; cookies from before the field count as 0), and those routes answer 401 for a session signed in before
  the reset. The reset's own cookie counts from the reset at the earliest.
- If rotation fails (a tenant unreachable, or a Durable Object still on old code), the password is already changed,
  the person is signed in, and a directory `AlarmJobs` job (`directory:account-sessions-end`, `retry` policy) finishes
  the rotation. `logEvent("account_sessions_end_retry")`.
- API keys, agent tokens and hosted MCP grants stay. They are credentials the person made on purpose and the console
  lists them. Hosted MCP `/oauth/authorize` refuses a cookie whose console key no longer exists, or isn't that
  account's key on that team, and sends the browser to sign-in, Teams on or off: ingress adds the key's SHA-256 to
  `X-OAuth-Session` and the Worker checks it like an API call would (a header without it, from an older ingress, skips
  the check). Linking a v1 account (`/v2/admin/console/v1-link`) makes the same check, `consoleKeyCurrent`
  (`v2/worker/src/console-key.ts`), and requires the digest: during a deploy, an older ingress's link is refused and
  the person retries.

## 6. Verified unlocks

- **Linking.** `lookupConsoleAccount` and `assertConsoleOAuthLink` (`v2/worker/src/tenant/accounts.ts`) and the same
  checks in `saveConsoleAccount` admit a password account for a Google or GitHub sign-in when the provider's verified
  address equals the account's `email_verified`, and the provider identity has no account yet. The OAuth identity is
  saved on the password account and the person signs into its tenant: no new tenant, reservation or grant. Existing
  provider bindings stay authoritative, so an account split before verification stays split.
- **Only the person who chose the password verifies.** Whoever signs up with a password chose it, and may not own the
  address. Verifying lets a Google or GitHub sign-in for the address into that account (above) and joins a pending
  team invite, so a click on the link alone verifies nothing. For every password signup, Teams on or off, the link
  verifies only:
  - (a) in the browser that signed up. Every password signup's 201 sets `cr_signup`: sealed `{ accountId, exp }`,
    HttpOnly, SameSite=Lax, `Path=/console/auth`, 24 hours, cleared once the link verifies (a failed join keeps it,
    for Try again) or on a reset. A Teams password sign-in refused as `team_invite_email_unverified` sets it too,
    since the password was right.
  - (b) in a browser signed in to that account. The Worker checks the cookie's key like `/oauth/authorize` does
    (`consoleKeyCurrent`: the key exists and is that account's key on that team); a legacy Teams-off cookie, whose key
    belongs to no account, must also match the account's team and address.
  - (c) after the account's password on the verify page. The password step needs the link (no Turnstile) and counts
    like sign-in: the per-IP bucket, and the account's failed-attempt bucket on a wrong password.

  Otherwise the answer is `sign_in_required` and nothing is written: the address stays unverified and the link stays
  usable (an expired or replaced link still says so, a used one is `invalid`, and an address already verified with no
  pending invite answers `already_verified`). The page asks for the password, says why, and offers "Forgot
  password?": a reset proves the address, replaces the password, ends the other sessions (§5) and joins a pending
  invite. So when a stranger signs up with someone's address, the owner's click verifies nothing, the owner's Google
  or GitHub sign-in gets an account of its own, and the owner's reset takes the account back and signs the stranger
  out.
- **Team invite Reply-To**: the invite email job passes `inviterEmail` (and Reply-To) only for a verified inviter.
  One condition in the Teams code, added at rebase (Teams design §14.6).
- **Team invites need a verified address** (Teams spec §2, 2026-12-07). A password signup through an invite gets no
  session (`{ next, pendingVerification: true }`) until it verifies, and sign-in answers 403
  `team_invite_email_unverified`. So:
  - The signup hook also covers the invite path, and that verification email names the team (template input
    `teamName`, read through the directory's `pendingPasswordInviteToken(accountId)` and the invite lookup).
  - The link joins only where it verifies (above), and a verified address matters here too: Teams' password sign-in
    joins a pending invite once the address is verified. An address already verified with a pending invite still
    needs (a), (b) or (c) to join from the link. The signed-out "Confirm your email to join" screen says the link
    joins right away in this browser and asks for the password anywhere else.
  - Then verify calls Teams' `acceptPendingInviteOnVerified(env, accountId)` (`v2/worker/src/console-teams.ts`).
    `joined` carries a member `session`: ingress issues the cookie and answers `next: /console/?joined=<teamId>`.
    `none` is the normal answer. `expired`, `revoked`, `accepted` and `not_found` answer `verified` with
    `inviteError`, and the page explains that the invite needs renewing.
  - Joining can fail after the address is verified; verification still counts. 409 `team_full` and
    `team_membership_limit` answer `inviteError` with that code (the page: the team can't take more people, ask the
    person who invited you; or leave a team first). A Durable Object mid-update (`do_update_pending`,
    `team_change_pending`, a deadline) answers `inviteError: "unavailable"`, keeps the pending invite, and the page
    offers Try again. Reset says the same, without signing in.
  - People with a pending invite can't sign in to ask for another link, so resend also works signed out, by address
    (rate limited and enumeration-safe like forgot password).
- **One reader for "verified"**: `console_accounts.email_verified` equal to the normalized `email` on a password
  account. Teams reads it in `accountEmailProofs` (`v2/worker/src/tenant/accounts.ts`); after the rebase this module
  reads through that function too, and only `markAccountEmailVerified` in `v2/worker/src/tenant/account-email.ts`
  writes the two columns.

## 7. Skew and rollout

New directory and tenant methods reach Durable Objects up to 24 hours after a deploy. Every new call is wrapped in
`isMissingRpcMethod`: signup skips the email, resend answers 503, forgot still answers 202 and sends nothing,
`GET /console/auth/email` answers `canSend: false`, and the token pages say to try again later. No flag and no new
setting: the `EMAIL` binding already exists in production.

## 8. Tests

- `v2/tests/account-email.test.ts` (Worker): token lifecycle (issue, replace, expire, single use, bound to address),
  each rate limit and the global cap, forgot answers identical for none, password and OAuth-only, the OAuth-only email,
  reset (new password works, old fails, verified set, old session key 401, new key works, abuse identity verified),
  `default` key left alone, rotation retry job, missing-method fallbacks, no address or token in logs.
- `v2/tests/console-ingress.test.ts`: the routes, same-origin, `no-referrer` on token pages, the cookie on reset.
- `v2/tests/onboarding-account-email.test.ts` (onboarding suite): signup sends the email (captured from a fake `EMAIL`
  binding in the harness) and signup still succeeds when sending fails or hangs; verify from the link in the
  signing-up browser (a), in a signed-in browser (b), with the password elsewhere (c), and nothing from a bare click;
  the attack path (a stranger signs up with the owner's address: the owner's click verifies nothing, the owner's
  Google sign-in gets its own account, the owner's reset takes the account and ends the stranger's password and
  session); a stale key binds nothing and is refused by v1 linking; status;
  resend 429 then 409; forgot with identical answers; reset signs in and ends the old session; a Google sign-in with
  the verified address lands in the password account's tenant, while an unverified one still gets its own.
- Updated: `console-accounts.test.ts` and `signup-policy.test.ts` for the linking rule; `config-docs.test.ts`
  unchanged (no new settings).

## 9. At the Teams rebase

Built on `next` before the Teams PRs; these steps finish it once they merge. Status (2026-12-07): 1 to 6 and 8 to 9
done in the account-email PR; 7 is the Teams console PR's, and its "Forgot password?" link lands on this module's
forgot page with `next` carried through.

1. Conflicts: `ensureColumns` for `email_verified`/`email_verified_at` (Teams adds the same two columns; keep one),
   `SessionPayload.accountId` (same field), `team_full`/`team_membership_limit` in `lib/error-codes.ts` (keep Teams'),
   the TenantDO method list, and the password signup handler in `index.ts`.
2. `v2/worker/src/account-email/teams.ts`: replace the two stub defaults with the directory stub (when
   `teamsEnabled`) and `acceptPendingInviteOnVerified` from `console-teams.ts`. Read "verified" through
   `accountEmailProofs` (`tenant/accounts.ts`).
3. Signup hook: Teams' password signup returns early for an invite (`pendingVerification`); call
   `queueSignupVerification` before that return, with the team and inviter from `pendingInviteFor`.
4. `status` and `resend`: with an `accountId` from a member key, look the account up by id and drop the
   account-tenant equality check (an invited person's own `tenant_id` is `''`).
5. Reset with Teams on: rotate the person's member key in each active membership (a tenant method next to
   `applyMember`, same role and `rev`, new key row and mirror in one transaction; the `directory:account-sessions-end`
   job retries it), and sign in through Teams' `memberSession` landing; the cookie carries `accountId`.
6. Team invite email: `inviterEmail`/Reply-To only for a verified inviter (check Teams' condition already reads
   `accountEmailProofs`).
7. Teams invite page: "Forgot password?" on its email sign-in form, to `/console/forgot-password?next=/console/invite/<token>`;
   "Send a new link" already calls `POST /console/auth/email/verify/resend` with `{ teamInvite }`.
8. Hosted MCP `/oauth/authorize`: confirm the Teams session loader refuses a cookie whose key was deleted; add the
   check if not.
9. Tests: an onboarding case for an invite signup with a password (no session, the email names the team, verify joins
   and lands on `/console/?joined=`), a reset with Teams on that signs out the person's other browsers in every team
   and nobody else's, then typecheck, the targeted files and the onboarding suite on the pool.

## 10. Change password (signed in)

`POST /console/auth/password/change` takes `{ currentPassword, password }` from the same-origin console.
The Worker checks for a session, validates the new password (8 to 256 characters), then counts the attempt in
the sign-in IP bucket. It checks the session key before looking up the password account. With Teams it uses
the member's account ID. Without Teams it uses the cookie's email identity and checks the tenant.

A missing or revoked session, or one issued before the account's last session end, gets 401 `unauthorized`.
A bad new password gets 400 `invalid_password`. An account without a password gets 404 `account_not_found`.
A wrong current password counts in the account's failed sign-in bucket and gets 403 `wrong_password`.
Either bucket can return 429 `auth_rate_limited` with `retryAfterSeconds`.

One directory transaction checks the verified hash again, writes the new password hash and salt, and schedules
session rotation as in §5. A concurrent password update gets 409 `password_changed_elsewhere`.
Email verification and outstanding email links keep their state. Rotation ends the other console sessions in
every team. API keys, agent tokens and MCP grants keep working. The recovery job retries incomplete rotations.

Ingress answers 200 `{ ok: true }` and refreshes the current browser's cookie in the same team, preserving its
sign-in provider and identity. Its issue time is at least the rotation cutoff. Missing directory methods or an
invalid replacement session get 503 `account_email_unavailable`. A missing legacy console key gets 409
`account_changed`. A removed membership gets 401.
