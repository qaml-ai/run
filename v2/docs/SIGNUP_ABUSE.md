# Signup abuse controls

These controls address V2-L5 and V2-L6. They run in the v2 Worker and SQLite Durable Objects and do not depend on isolate memory. The ingress sends client IP, ASN and hostname only through admin-authenticated account requests.

## Signup policy

`SIGNUP_MODE` defaults to `open`, including the committed production and pilot configurations. Password signup creates an account immediately with `verified: false`. OAuth signup requires GitHub's verified primary email or Google's verified email claim. Existing password accounts can still sign in.

Eligible GitHub, Google and email/password signups receive $1 in starter credit. On platform keys it pays only for `azure/gpt-6-luna` runs and decisions; on the tenant's own provider key (BYOK, any provider) it pays for agent time and VM once the BYOK infrastructure allowance is used. Password signups receive it immediately. The grant is separate from cash and the BYOK infrastructure allowance. V1 migration exclusions still apply.

Each normalized email (trimmed and lowercased) qualifies once across sign-in methods. Signup checks prior console accounts and reserves the grant for one tenant before creating it. A verified OAuth owner can still create a separate account after a password preclaim. Concurrent signups and retries share the same grant reservation.

`open` permits password signup as well as OAuth. `oauth_only` refuses new password signup with a message directing the visitor to GitHub or Google; existing password sign-in still works. `invite` permits either method for a new account with an operator-issued invite. Existing accounts do not need an invite to sign in. Invalid mode values select `open`. Turnstile, shared rate limits and the disposable-domain check still protect open signup.

Invites are random, hashed in storage, revocable, and single-use by default. The default expiry is seven days. A retry for the same email consumes no extra use. Revocation and expiry still apply to retries. OAuth state carries the invite code in an encrypted, short-lived HttpOnly cookie bound to the provider and OAuth state. Signup reserves a tenant ID for each sign-in identity before asynchronous work. The starter grant reservation spans sign-in methods.

Password identities record `verified: false` until the person opens the verification email (see "Account email" below). OAuth records verification only after the provider proves it. Password signup and sign-in do not wait for verification or email delivery.

GitHub usernames never authenticate an account. A legacy account without an immutable provider ID can link through a matching verified email; a verified secondary GitHub email also qualifies. If an existing username-only account cannot be matched, sign-in returns `account_link_required` instead of creating another tenant. Operators can count these accounts with `GET /v2/admin/ops/legacy-github-inventory`. OAuth cannot attach to an existing password account while retaining an unverified password. If an unverified password signup preclaimed an address, its verified OAuth owner receives a separate account. The normalized `oauth_email:` identity joins later GitHub/Google sign-ins to that OAuth account; the original password account and its keys stay separate. Once a password account has verified its address, a GitHub or Google sign-in whose verified email is that address, and whose provider identity has no account yet, attaches to the password account and signs into its tenant (no new tenant or grant). Accounts split before verification stay split.

Signup reservations hash structured tuples containing the password/OAuth scope and normalized email. OAuth also reserves the immutable provider ID in the same transaction, so concurrent callbacks with changed emails share one tenant. A fresh reservation directory avoids reusing ambiguous legacy rows; existing console accounts still resolve to their original tenant and key before reservation.

Existing GitHub accounts matched by immutable provider ID can sign in when `/user/emails` is temporarily unavailable. New accounts and legacy linking still require the verified email response. Operator access accepts any verified email returned by GitHub. During an outage, it can use a still-valid verified session or the last verified email proof stored for that exact provider ID and account. Accounts without that proof get console access and an explicit request to retry for ops access. A fresh provider response replaces the stored proof. An existing provider account also keeps access when its email key belongs to another account: the conflicting email link is skipped and logged, never reassigned.

## Account email

Password accounts verify their address and reset a forgotten password by email, through the product sender (the `EMAIL` binding, `v2/worker/src/email/`). The design is `docs/design/account-email.md`.

- Signup answers first; the verification email is issued and sent afterwards (`waitUntil`, up to 3 attempts while the failure is retryable; `E_RECIPIENT_SUPPRESSED` and other permanent failures are not retried). A sender outage or bounce never blocks signup or sign-in. The console shows a quiet prompt with "send again"; nothing is gated on it except password-to-OAuth linking and, with Teams, accepting a team invite.
- Tokens are 32 random bytes, stored as SHA-256, single use, bound to the account, purpose and address. Verify links last 24 hours, reset links 30 minutes, and a new link replaces the older one. Tokens and addresses stay out of logs (`account_email` events carry the purpose and result only).
- Verifying sets `console_accounts.email_verified` and marks the tenant abuse identity verified (which also lets a verified internal-domain password account receive the staff quota exemption).
- Forgot password answers 202 for every well-formed address, before any lookup. A password account gets a reset link; a Google- or GitHub-only account gets a short note naming its provider; an unknown address gets nothing. A reset sets the new password, marks the address verified, signs the person in, and rotates the console session key so other browsers are signed out. API keys, agent tokens and hosted MCP grants stay. A historical console key named `default` is a real API key and is left alone.
- Limits (constants; `AUTH_RATE_LIMIT_ENABLED=false` turns off all but the global cap): verification sends and reset requests 1 a minute, 5 an hour and 10 a day per address, counted whether or not an account exists; 20 an hour per IP for both; 60 token redemptions per IP per 15 minutes; and at most 1,000 account emails per rolling day across the deployment, because the Email Service quota (5,000 a day) is shared with other camelAI products. Over the global cap the request answers as usual and nothing is sent (`account_email_cap_reached`). Reset requests and signed-out resends also need Turnstile when it is configured.
- Without `EMAIL` (a self-host that has not set it up) no tokens are issued, the prompt does not show and "Forgot password?" is hidden.

## Configuration

Set these on the v2 Worker unless noted. All numeric values are strings in Wrangler configuration. Positive values override the defaults; invalid numeric values use the default.

| Variable | Default | Behavior |
| --- | --- | --- |
| `SIGNUP_MODE` | `open` | `open`, `oauth_only` or `invite`; production and pilot explicitly use `open` |
| `TURNSTILE_SITE_KEY` | unset | Public widget key |
| `TURNSTILE_SECRET` | unset | Secret for server-side Siteverify |
| `AUTH_RATE_LIMIT_ENABLED` | `true` | Set `false` to disable authentication rate counters |
| `SIGNUP_IP_LIMIT` | `3` | Verified-challenge attempts per IP in a rolling hour; IPv6 addresses share a /64; production sets `25` |
| `SIGNUP_ASN_LIMIT` | `200` | Verified-challenge attempts per ASN in a rolling hour; absent ASN omits this dimension; production sets `2000` |
| `SIGNIN_IP_LIMIT` | `30` | Password sign-in attempts per IP per window |
| `SIGNIN_ACCOUNT_LIMIT` | `10` | Failed password attempts per normalized account per window, after Turnstile; correct passwords are never denied by this bucket |
| `SIGNIN_WINDOW_SECONDS` | `900` | Rolling password sign-in window |
| `DISPOSABLE_EMAIL_BLOCK_ENABLED` | `true` | Set `false` to disable the password and OAuth signup domain check |
| `DISPOSABLE_DOMAINS_EXTRA` | empty | Additional comma/whitespace-separated domains |
| `NEW_TENANT_QUOTAS_ENABLED` | `true` | Set `false` to disable new-account quotas; production and pilot explicitly set `false` |
| `NEW_TENANT_DAYS` | `7` | Age below which unpaid self-serve tenants have quotas |
| `NEW_TENANT_VM_MINUTES_PER_DAY` | `60` | Sum of active VM wall time per UTC day |
| `NEW_TENANT_R2_BYTES` | `1073741824` | Stored object bytes plus uncertain pending writes |
| `NEW_TENANT_RUNS_PER_DAY` | `200` | Admitted runs per UTC day |
| `AUTO_SUSPEND_ENABLED` | `true` | Enable VM anomaly detection independently of quotas and tenant age; production and pilot explicitly set `true` |
| `AUTO_SUSPEND_MODE` | `log` | `log` records/alerts only; `enforce` also suspends and stops VMs |
| `ABUSE_VM_QUOTA_MULTIPLIER` | `4` | Detect an unpaid self-serve tenant above four times the configured daily VM-minute budget, even when quotas are disabled; mode controls enforcement |
| `ABUSE_EGRESS_BYTES_PER_MINUTE` | `1073741824` | Aggregate outgoing VM traffic threshold |
| `ABUSE_EGRESS_SUSTAINED_MINUTES` | `5` | Consecutive minute samples required |
| `OPS_ABUSE_ALERT_TENANT_ID` | unset | Operator tenant whose existing webhooks receive anomaly, suspension and VM recovery events |

Ingress reads effective signup mode and public Turnstile key from the Worker. It does not need the Turnstile secret. The code skips challenge checks when either Turnstile key is missing and logs `turnstile_unconfigured` once on Worker startup/first invocation. This is deliberately fail open. When configured, Siteverify must return success, the expected action and the exact ingress hostname. Explicit validation failures and expired tokens fail closed with a retry message. Siteverify transport, service or malformed-response failures log a redacted warning and fail open. Siteverify's `missing-input-secret`, `invalid-input-secret`, `bad-request` and `internal-error` responses also fail open, with a loud `turnstile_configuration_error` log containing only the known error codes. Cloudflare documents these under [Siteverify error codes](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/#error-codes-reference). GitHub and Google sign-in and signup have no Turnstile challenge: the providers run their own bot checks at account creation, and OAuth signup already needs a verified email, the rate limits and the disposable-domain check. The sign-in page shows one widget, on the email form. The password form also submits without waiting for the widget so the server can decide whether a challenge is required. Challenge tokens last five minutes.

Authentication rate-counter storage errors log `auth_limiter_fail_open` without IPs, accounts or exception details, and allow the request. Signup IP/ASN counters run after challenge verification. Password IP limits cover attempts; account limits cover only wrong passwords after the challenge. Normal counter refusals return 429 and a retry duration. Invite storage errors do not permit signup.

The disposable-domain snapshot, source commit, date and CC0 license are in `worker/src/data/`. It is bundled, never downloaded at request time. The check includes subdomains. It applies to new password and verified-OAuth signups; existing sign-in is unaffected.

## Resource admission and suspension

Purchases, positive manual/operator and enterprise credit grants, configured first-party tenants, both operator account kinds, and verified staff identities are exempt from quotas and anomaly sampling. Built-in signup starter grants are excluded from this exemption. New-tenant quotas apply only within the configured age window and when `NEW_TENANT_QUOTAS_ENABLED=true`. Anomaly sampling instead covers unpaid self-serve tenants at any age when `AUTO_SUSPEND_ENABLED=true`, including when quotas are disabled. Eligibility is cached durably and invalidated by identity/funding changes. Verification alone grants no exemption.

Run admission is idempotent by run ID. When daily quotas apply, VM admission reserves up to the next minute from the shared tenant budget before boot. Concurrent boots share that reservation budget. Suspension is checked again before use. The tenant alarm meters observed live VM wall time every minute and, when quotas apply, stops VMs when their daily quota is reached. A running operation can therefore exceed its remaining budget by the monitoring interval. R2 quota checks reserve bytes before writes, including repo objects, media, tool images and skills. Confirmed overwrites and deletions update usage. After one hour, abandoned reservations move to a reconciliation queue and retain their byte charge until a revision-fenced R2 HEAD confirms the stored size. Bounded alarm batches retry without requiring new requests. Storage totals update per key, so admission does not scan the object inventory. Accounts outside quota eligibility skip storage metering. Metering/storage errors log and fail open; actual R2 errors still propagate. Concurrent writes to one key are accounted conservatively.

Anomaly detection is independent of new-tenant quota enforcement (V2-L6). It samples VM time and egress for unpaid self-serve tenants regardless of age when `AUTO_SUSPEND_ENABLED=true`. In the default `log` mode it records `would_suspend` history and sends `tenant.suspension_detected` alerts; it never automatically suspends a tenant or stops VMs for an anomaly. `enforce` blocks new runs/VMs and stops VMs. Independently enabled daily VM quotas can still stop VMs when their budget is exhausted, including while anomaly detection is in log mode. Disabling anomaly detection stops its sampling. Paying, manually or enterprise-granted, operator, verified staff and configured first-party accounts are never sampled for anomalies.

Observation starts when a VM is booted or reused after its tenant and lineage objects upgrade. Already-running, unregistered VMs are not backfilled. Log mode uses a read-only telemetry RPC: unavailable old methods or daemon endpoints leave the VM untouched and retry later. Normal idle/lease expiry, explicit stops and recovery of an earlier enforced stop keep their existing behavior.

The daemon pauses processes before its final checkpoint. Local daemons target the selected VM's process tree. The dedicated production container uses `--container-process-scope` to include detached UID-1000 tenant processes, without selecting root helpers. If the daemon is not root PID 1, it logs a warning and falls back to per-session scope; this optional flag never prevents startup. A missing local shell PID selects no process tree. Retrying `/mount` for the same VM preserves its existing session and dirty workspace. Lost sessions and old daemons without `/pause` are retired, and their VM accounting stops before anomaly evaluation. Checkpoint failure retries stop after five attempts; the paused workspace is retained for operator recovery. An operator can explicitly force-retire it after acknowledging possible loss of uncheckpointed data.

Egress uses cumulative container network counters, excluding loopback and daemon response payload bytes. Framing and ACK bytes remain included. The default threshold is 1 GiB/minute for five consecutive samples; missing samples and counter resets break the streak. A single spike does not suspend an account.

Suspension history is durable and visible in ops. Configure `OPS_ABUSE_ALERT_TENANT_ID` with an existing webhook subscribed to `tenant.suspension_detected`, `tenant.vm_recovery_required` and, before enforcement, `tenant.suspended`. Delivery is retried. Unsuspending restores admission and resets current-day run/VM usage and anomaly streaks. Every retained VM is resumed independently; failures remain visible and retryable in ops through the per-VM recovery results. Stored data, storage byte usage and audit history remain. Separate audited reset-usage and force-retire actions are available; force-retire also finalizes the VM's billed time. See `SIGNUP_ABUSE_OPS.md`.

Deferred Durable Object upgrades can leave old and new code running together for up to 24 hours. New cross-object admission, identity and metering RPCs treat an unavailable old method as exempt and log `abuse_rpc_fail_open`; they do not break sign-in, runs or writes. A camelFS write reserves and settles its objects in one batch RPC per phase, with atomic rollback if its reservation exceeds quota. Explicit operator actions report `abuse_upgrade_pending` only for missing methods; genuine backend errors retain their status and message.

## Human setup and rollout

1. Review the committed changes and Sprite test results. Build the full container image in a Docker-capable CI/release environment. This task makes no production changes.
2. Deploy the Worker, `SignupGuardDO` migration/binding, matching ingress/console and new container image with the committed production/pilot values: `SIGNUP_MODE=open`, `NEW_TENANT_QUOTAS_ENABLED=false`, `AUTO_SUSPEND_ENABLED=true`, `AUTO_SUSPEND_MODE=log`. This enables anomaly observation now, including older unpaid self-serve tenants, while quota enforcement stays off. Keep deferred DO updates. Missing abuse methods fail open while old objects drain.
3. Configure GitHub/Google callbacks and both Turnstile keys on the Worker. Allow the real console hostname. Test immediate password signup, existing password and OAuth sign-in, new-account challenges, shared rate limits, disposable-email refusal and optional invite behavior. Inventory legacy GitHub alias-only accounts; unmatched accounts require explicit recovery, never another tenant.
4. Let old objects/containers drain (up to the configured 24-hour DO delay). Configure the operator webhook, review observed events and tune thresholds while keeping anomaly detection in log mode and quotas off. Verify nonproduction `/pause` and `/resume`, capped checkpoint recovery, force-retire, reset usage and unsuspend.
5. Repeatedly call `POST /v2/admin/ops/account/storage-inventory` for each recent unpaid tenant until `done:true`. Missing objects/pruned history are recorded and skipped; inspect the returned skipped count. Repeat after concurrent legacy writes settle.
6. Enable daily quotas separately at a UTC-day boundary after inventory and review. Historical same-day runs/VM time are not reconstructed. This does not change anomaly coverage or log mode; quota exhaustion can now stop eligible new-tenant VMs.
7. Change `AUTO_SUSPEND_MODE=enforce` only after reviewing observation results and the recovery controls. Disabling detection does not itself clear an existing suspension; use the audited unsuspend action.

Open signup needs no email setup. Account email uses the existing `EMAIL` binding; without it, verification and reset are off and everything else works.

## Validation

Validated on 2026-11-29 using committed `git archive` snapshots on disposable Sprites in the `camelai` organization. No local tests, production calls or deployment were used.

- Authentication and ops: signup modes, provider verification, existing password sign-in, Turnstile outages, shared limiter eviction/concurrency, IPv6 grouping, disposable domains, invitations, legacy identity linking against old and new directory code, ops HTTP and MCP mutations, and operator reclassification.
- Runtime: missing-method compatibility, real HTTP quota admission, paying/operator/staff exemptions, cached eligibility and storage totals, inventory pagination/pruned objects, R2 completion races and expired reservations, concurrent VM reservations, observe-only anomalies, and suspension/unsuspend.
- Recovery: bounded checkpoint retries, old daemons without pause support, a tenant at 55 recorded VM-minutes whose VM dies during a five-hour observation gap, normal and abuse-stop lost checkpoints, serialized resume/stop, recovery racing an alarm, and restoration of paused paying/operator VMs.
- Regression: concurrency leases, credit reservations, stateless billing admission, live-daemon camelFS/VM recovery, and console sign-in/Turnstile/ops UI. The first review covered 23 focused v2 test files and three console UI files.
- Root and v2 typechecks, console build, Worker and ingress bundles, Go vet and the complete Go test suite passed. The Go suite ran in an isolated root PID namespace to preserve its production process-isolation assumptions.
- The production Worker bundle passed `--dry-run --containers-rollout none`, and the Linux amd64 daemon compiled with `CGO_ENABLED=0`. Docker was unavailable on the test Sprite, so the full container image build remains a Docker-capable CI/release check before rollout.

The follow-up review reran 17 focused v2 files (104 tests) and three console UI files (22 tests). Coverage includes GitHub email API failures and malformed responses, stored verification proof, verified secondary operator emails, conflicting email links, Turnstile secret errors, precise missing-method detection, partial VM resume failures and alerts, retirement billing, and atomic batched storage reservations. The final GitHub and operator RPC files were rerun after their last changes. Root/v2 typechecks, console build and Worker/ingress dry-run bundles passed. The full Go suite passed; the daemon package was rerun after the final mount cleanup fix, including a real FUSE remount race test without skips, followed by the Linux amd64 build.

The full TypeScript suite was not run; validation used the focused files above.

## Claimable preview fixtures

This experiment is disabled outside the local onboarding harness. It creates no account or starter grant.
Keep the existing console signup, password verification and OAuth checks in place. A preview challenge
cannot satisfy signup or substitute for workspace authorization. See `docs/design/claimable-previews.md`.

| Surface | Local enforcement |
| --- | --- |
| Invite POST `/v2/previews/redeem` | Require trusted ingress. Limit attempts to 12 per IP per minute before signature checks. Serialize successful redemptions with the ten-minute IP limit, signed invite ID, campaign and cohort. No browser challenge or partner setting needed. |
| Partner POST `/v2/previews/issue` | Require the partner bearer, then limit to 20 requests per rolling minute per Freebuff campaign before reading the receipt or reserving a pending record. Invalid authentication consumes no partner quota. Never serve a browser challenge here. |
| Activation POST `/v2/previews/browser` with a launch ticket | Require same-origin console headers and trusted ingress IP. Step up on attempt four within one minute. Block beyond 12 attempts per minute, including challenge retries. The ten-minute admission cap applies to partner activations. Headless invites already consumed admission at redemption. History and follow-ups use the existing session and run limits. |
| Claim POST `/console/v2/previews/claim` | Require the current console session, CSRF protection, matching workspace and session, and agent administration rights. Apply a separate attempt window with the same thresholds before consuming the claim. |

These thresholds are test choices only. Each action uses a separate SignupGuardDO sliding window.
Ingress strips client internal headers. Only the edge-supplied client IP counts. The limiter uses keyed
digests of normalized addresses (IPv6 /64). Do not infer a user's IP from partner proxy traffic. Never
log request bodies, response credentials, cookies, IPs or Siteverify tokens. Counters expire by alarm.
A missing or failed limiter prevents new admission. Keep the Worker private behind trusted ingress.

A routine visitor loads no widget. An elevated visitor receives the public site key and a server-selected
action. The page loads Turnstile on demand and resubmits the same operation. The Worker checks Siteverify
success, the exact request hostname and `preview_activate` or `preview_claim`. A failed, expired or reused
token requires a fresh check. A single-use digest in SignupGuardDO also protects simultaneous redemption
for five minutes. Missing configuration and Siteverify errors deny step-up even when normal account
verification would tolerate an outage. See [Cloudflare server validation](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/).
The check never increases the run count, budget or concurrency limit. Only campaign SQLite admission
authorizes a turn. No Turnstile configuration, WAF rule or production binding was changed.

### Optional WAF rollout after approval

See the [launch checklist](../../docs/operations/claimable-preview-launch.md) and
[disabled rule fragments](../../docs/operations/preview-rate-limits.example.json) for the proposed exact
host, methods, paths and thresholds. No deployment consumes these examples.

1. In staging, scope observations to the approved hostname and exact POST paths above. Use Security
   Analytics or log-only rules where available. Exclude OAuth, account signup, console navigation and SDK
   requests. Browser history and follow-up reads also POST to the browser path, so measure their normal
   volume before setting any edge threshold. Do not inspect or log bodies to classify them.
2. Track aggregate 401/403/410/429/503 counts per surface, Siteverify failures and duplicate redemptions,
   first-reply and claim completion rates, and p95 latency. Exercise invalid tickets, a legitimate partner
   burst, shared NAT and IPv6 clients, challenge retries, and a Siteverify outage. Never key a partner-wide
   block on a single proxy address. Avoid interstitial challenges on JSON APIs.
3. After a staging review, repeat observation on the approved production hostname for a representative
   campaign window. Compare legitimate traffic peaks and shared-network false positives with staging.
   Only then consider a short 429 window for sustained excess over measured peaks, one path at a time.
   Keep partner throttles in authenticated application buckets. Roll the edge rule back to observation if
   legitimate 429s, verification failures or latency rise or completion falls. Leave application limits intact.
