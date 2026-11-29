# Signup abuse controls

This change addresses V2-L5. The controls run in the v2 Worker and SQLite Durable Objects. They do not depend on isolate memory. The ingress sends client IP, ASN and hostname only through admin-authenticated account requests.

## Signup policy

`SIGNUP_MODE` defaults to `oauth_only`. New accounts require GitHub's verified primary email or Google's verified email claim. Existing password accounts can still sign in. Password signup returns a message directing the visitor to GitHub or Google.

`open` permits password signup as well as OAuth. `invite` permits either method for a new account with an operator-issued invite. Existing accounts do not need an invite to sign in. Invalid mode values select `oauth_only`.

Invites are random, hashed in storage, revocable, and single-use by default. The default expiry is seven days. A retry for the same email consumes no extra use. Revocation and expiry still apply to retries. OAuth state carries the invite and challenge token in an encrypted, short-lived HttpOnly cookie bound to the provider and OAuth state. Signup reserves one tenant ID for an email before asynchronous work, so concurrent callbacks cannot create separate funded tenants.

Password identities record `verified: false`. OAuth records verification only after the provider proves it. There is no email sender, resend endpoint or email verification gate in this release. `worker/src/email-sender.ts` defines the future `EmailSender` interface. Adding password verification requires choosing a sender, persisting hashed expiring single-use tokens, delivering links, consuming them and only then setting the flag. Existing password sign-in must remain usable during that rollout.

GitHub usernames never authenticate an account. A legacy account without an immutable provider ID can link through a matching verified email; otherwise it needs operator recovery. OAuth cannot silently attach to an existing password account while retaining an unverified password. Those accounts need explicit recovery/linking through support.

## Configuration

Set these on the v2 Worker unless noted. All numeric values are strings in Wrangler configuration. Positive values override the defaults; invalid numeric values use the default.

| Variable | Default | Behavior |
| --- | --- | --- |
| `SIGNUP_MODE` | `oauth_only` | `open`, `oauth_only` or `invite` |
| `TURNSTILE_SITE_KEY` | unset | Public widget key |
| `TURNSTILE_SECRET` | unset | Secret for server-side Siteverify |
| `AUTH_RATE_LIMIT_ENABLED` | `true` | Set `false` to disable authentication rate counters |
| `SIGNUP_IP_LIMIT` | `3` | Attempts per IP in a rolling hour |
| `SIGNUP_ASN_LIMIT` | `20` | Attempts per ASN in a rolling hour; absent ASN omits this dimension |
| `SIGNIN_IP_LIMIT` | `30` | Password sign-in attempts per IP per window |
| `SIGNIN_ACCOUNT_LIMIT` | `10` | Password sign-in attempts per normalized account per window |
| `SIGNIN_WINDOW_SECONDS` | `900` | Rolling password sign-in window |
| `DISPOSABLE_EMAIL_BLOCK_ENABLED` | `true` | Set `false` to disable the password-signup domain check |
| `DISPOSABLE_DOMAINS_EXTRA` | empty | Additional comma/whitespace-separated domains |
| `NEW_TENANT_QUOTAS_ENABLED` | `true` | Set `false` to disable new-account quotas |
| `NEW_TENANT_DAYS` | `7` | Age below which unpaid self-serve tenants have quotas |
| `NEW_TENANT_VM_MINUTES_PER_DAY` | `60` | Sum of active VM wall time per UTC day |
| `NEW_TENANT_R2_BYTES` | `1073741824` | Stored object bytes plus uncertain pending writes |
| `NEW_TENANT_RUNS_PER_DAY` | `200` | Admitted runs per UTC day |
| `AUTO_SUSPEND_ENABLED` | `true` | Enable automatic anomaly suspension |
| `ABUSE_VM_QUOTA_MULTIPLIER` | `4` | Suspend an eligible tenant above four times its VM quota |
| `ABUSE_EGRESS_BYTES_PER_MINUTE` | `1073741824` | Aggregate outgoing VM traffic threshold |
| `ABUSE_EGRESS_SUSTAINED_MINUTES` | `5` | Consecutive minute samples required |
| `OPS_ABUSE_ALERT_TENANT_ID` | unset | Operator tenant whose existing webhooks receive `tenant.suspended` events |

Ingress reads effective signup mode and public Turnstile key from the Worker. It does not need the Turnstile secret. The code skips challenge checks when either Turnstile key is missing and logs `turnstile_unconfigured` once on Worker startup/first invocation. This is deliberately fail open. When configured, Siteverify must return success, the expected action and the exact ingress hostname. Validation errors, network errors and expired tokens fail closed with a retry message. Challenge tokens last five minutes; a long OAuth flow may need to be restarted.

Authentication rate-counter storage errors log `auth_limiter_fail_open` without IPs, accounts or exception details, and allow the request. Normal counter refusals return 429 and a retry duration. Invite storage errors do not permit signup.

The disposable-domain snapshot, source commit, date and CC0 license are in `worker/src/data/`. It is bundled, never downloaded at request time. The check includes subdomains. It affects password signup only.

## Resource admission and suspension

Purchases, configured first-party tenants, operator-created tenants and verified staff identities are exempt from the new-account quotas. A purchase means a positive Stripe `purchase` or `topup` ledger entry, not an operator grant. Verification alone grants no quota exemption.

Run admission is idempotent by run ID. VM admission reserves up to the next minute from the shared tenant budget before boot and checks suspension again before use. Concurrent boots share that reservation budget. The tenant alarm meters live VM wall time every minute and stops VMs when their daily quota is reached. A running operation can therefore exceed its remaining budget by the monitoring interval. R2 checks reserve bytes before writes, including repo objects, media, tool images and skills. Confirmed overwrites and deletions update usage; uncertain failed writes remain reserved until a subsequent confirmed operation resolves them. Concurrent writes to one key are accounted conservatively.

Automatic suspension blocks new runs and VMs, preserves durable data, records the reason and retries VM stops. The daemon pauses tenant processes before the final checkpoint and only retires the VM record after confirmed destruction. The anomaly check uses actual cumulative network counters from each VM's container, excluding loopback and daemon response payload bytes. Network framing and ACK bytes remain included; the default therefore requires at least 1 GiB/minute for five consecutive samples. This is an approximate outgoing-byte measurement, not an application or destination classifier. Counter resets and missing samples break the streak. A single spike does not suspend an account. Egress detection also applies to older unpaid self-serve accounts; paying, staff and operator accounts are exempt.

Suspension history is durable and visible in ops. `tenant_abuse_suspended` is also logged. To receive external operator alerts, configure `OPS_ABUSE_ALERT_TENANT_ID` with a tenant that has an existing enabled webhook subscribed to `tenant.suspended`. Pending alert delivery is retried; no new alert provider is introduced. Unsuspending keeps the history and usage. It does not restart VMs or grant a new quota. See `SIGNUP_ABUSE_OPS.md` for operator actions.

## Human setup and rollout

1. Review the committed changes and Sprite test results. There are no production changes from this task.
2. For a populated deployment, explicitly set `NEW_TENANT_QUOTAS_ENABLED=false` and `AUTO_SUSPEND_ENABLED=false` for the preparation phase. Deploy the new container image, Worker with the `SignupGuardDO` SQLite migration and binding, matching ingress, and console assets. All Durable Object bindings keep deferred code updates. The default signup mode immediately closes password signup while preserving sign-in.
3. Configure and verify GitHub/Google OAuth callbacks and verified-email behavior. Install both Turnstile keys on the Worker, with the real console hostname allowed by the widget. Verify signup and existing password sign-in; missing keys intentionally leave challenges disabled.
4. Let old containers drain; confirm active containers support authenticated `/pause` before enabling quota stops or auto-suspension. Configure the operator alert tenant and webhook. Exercise invite mint/revoke, quota refusal, unsuspend and quota increase in a nonproduction tenant.
5. For each existing recent unpaid tenant, repeatedly call the audited `POST /v2/admin/ops/account/storage-inventory` action with `{ "tenantId": "..." }` until `done:true`. This imports owned media and reachable camelFS objects into the byte ledger. Each call has a bounded page and persists progress. Repeat after any concurrent legacy writes have settled. New accounts' writes are metered from creation.
6. Enable quotas at the start of a UTC day after inventory and container preparation. Daily run counts and VM time begin with this implementation; it does not reconstruct earlier same-day runs or VM time. The new defaults are 200 runs, 60 VM-minutes and 1 GiB storage. Enable auto-suspension only after the new daemon is active. On an empty new deployment, the defaults can be enabled immediately.
7. Monitor rate-limit, quota and suspension logs. Tune thresholds through configuration and account-specific quota increases. Turning off auto-suspension does not automatically unsuspend accounts; use the audited operator action.

No email-provider setup is required for OAuth-only signup. Verified-email password signup is deferred until a sender is selected.

## Validation

Validated on 2026-11-29 using committed `git archive` snapshots on disposable Sprites in the `camelai` organization. No local tests, production calls or deployment were used.

- Authentication and ops: signup modes, provider verification, existing password sign-in, Turnstile, shared limiter eviction/concurrency, disposable domains, invitations, legacy identity linking, ops HTTP and MCP mutations.
- Runtime: real HTTP quota admission, paying/operator/staff exemptions, storage inventory and pagination, R2 completion races, concurrent VM reservations, suspension and unsuspend, repeated failed checkpoints, ref-CAS reservation release, and camelFS ownership/recovery.
- Regression: skills, image streaming/quarantine, SVG rendering, media, OAuth/MCP, billing admission, and console sign-in/Turnstile/ops UI.
- Root and v2 typechecks, console build, Worker and ingress bundles, Go vet and the complete Go test suite passed. The Go suite ran in an isolated root PID namespace to preserve its production process-isolation assumptions.
- The production Worker bundle passed `--dry-run --containers-rollout none`, and the Linux amd64 daemon compiled with `CGO_ENABLED=0`. Docker was unavailable on the test Sprite, so the full container image build remains a Docker-capable CI/release check before rollout.

The full TypeScript suite was not run; validation used the focused files above.
