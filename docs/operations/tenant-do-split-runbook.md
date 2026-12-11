# Runbook: move TenantDO and SignupGuardDO into their own Worker script

`TenantDO` and `SignupGuardDO` move from `camelrun-v2-prod` to a new script, `camelrun-v2-prod-tenant`.
A cold TenantDO or SignupGuardDO isolate then loads ~330 KiB instead of ~4.5 MB, which cut cold re-wake p50 from
280 ms to 100 ms (-180 ms, p90 542 -> 130 ms) and brand-new activation from 478 ms to 209 ms in the 2026-12-06
throwaway A/B experiment, with warm hops unchanged. The data stays where it is: Cloudflare reassigns the two
namespaces (same namespace ids).

A human runs this. An agent never deploys, migrates or transfers production Durable Objects.

## Status

**Executed in production on 2026-12-06 at 22:30 CT (2026-12-07 04:30 UTC).** Steps `f1`–`f5` completed with 0 errors,
namespace ids unchanged, and no `tenant_binding_pending` observed. PR #1699 merged after step 5.

- The transfer is complete: **do not re-run the forward steps** (`f1`–`f5`).
- `.github/workflows/deploy.yml` now deploys the end-state configs in order:
  `camelrun-v2-prod-tenant` -> `camelrun-v2-prod-camelfs` -> `camelrun-v2-prod`.
- The [Rollback after step 3: the reverse transfer](#rollback-after-step-3-the-reverse-transfer) section below remains
  the only supported rollback: never use `wrangler rollback` across the lifecycle change, and never set a `deleted`
  state on either script.

## What is in the repository

- `v2/worker/wrangler.production.jsonc`, `v2/worker/wrangler.production-tenant.jsonc` and
  `v2/worker/wrangler.production-camelfs.jsonc` are the **end state**:
  - `camelrun-v2-prod` keeps `transferred` tombstones for `TenantDO` and `SignupGuardDO` and binds them with
    `script_name: "camelrun-v2-prod-tenant"`.
  - `camelrun-v2-prod-tenant` owns `TenantDO` and `SignupGuardDO`, binds them locally, binds `AGENT_DO` and the four
    Workflows TenantDO starts (`OPENAI_AUTOMATION_WORKFLOW`, `ANTHROPIC_DEPLOYMENT_WORKFLOW`, `ABUSE_STOP_WORKFLOW`,
    `ABUSE_UNSUSPEND_WORKFLOW`) back to `camelrun-v2-prod`, binds `CAMELFS_LINEAGE_DO` and `CAMELFS_CONTAINER_DO` to
    `camelrun-v2-prod-camelfs`, binds `CODEMODE_SANDBOX` to `camelrun-v2-codemode-sandbox`, and shares `MEDIA_BUCKET`,
    `CAMELFS_BUCKET`, `EVENTS_QUEUE` (producer only) and `ANALYTICS`. The directory object sends team invitations
    using the same `EMAIL` binding, sender allowlist, `EMAIL_FROM` and `PUBLIC_HOSTNAMES` (invite links) as the API Worker. Set `TEAMS_ENABLED=true`
    on both scripts when enabling Teams.
  - `camelrun-v2-prod-camelfs` binds `TENANT_DO` with `script_name: "camelrun-v2-prod-tenant"` (updated from
    `camelrun-v2-prod` right after the transfer commits).
- `v2/scripts/do-split-configs.mjs` derives each deploy's config from those files
  (`--main worker/wrangler.production.jsonc --tenant worker/wrangler.production-tenant.jsonc --step f1|f2|r2|r3|cancel`,
  plus `--peer worker/wrangler.production-camelfs.jsonc --step rebind-main|rebind-target`; `f3` and `f4` are the
  committed `main` and `tenant` configs). The rehearsal used the same script.
- `v2/worker/src/tenant/transfer-window.ts` and `v2/worker/src/tenant-rpc.ts` protect the transfer window: a TenantDO
  woken on a version without `TENANT_DO` (step `f2`) answers a retryable `503 tenant_binding_pending` on methods that
  need `TENANT_DO` (`createRoutedChannel`, `deleteRoutedChannel`, `createScanLoginAccount`, `fireCompatTimers`) and
  resets itself once via `ctx.abort` 50 ms later so its next call wakes on step `f4`. Callers using `getTenantStub`
  retry `tenant_binding_pending` (and the matching `ctx.abort` error on any in-flight call caught in the reset,
  including auth) with a fresh stub and exponential backoff for up to 30 s.
- `npm run check:config` (`checkTenantPair`, `checkCamelfsPair`) fails when shared vars, product email, buckets, queue, workflows,
  analytics, runtime or cross-script DO bindings drift. `tests/do-script-split.test.ts` keeps the tenant script's
  static closure under 450 KiB and free of `pi-ai`/`zod`/`agent-do.ts`/provider SDKs.
- `.github/workflows/deploy.yml` deploys `camelrun-v2-prod-tenant`, then `camelrun-v2-prod-camelfs`, then
  `camelrun-v2-prod`. It only works once the transfer is done, so **the PR is merged after step 5**, and production
  deploys are paused from before step 1 until after the merge.

## Before you start

**When:** lowest traffic (05:00-12:00 UTC). Allow 30 minutes. Steps 3, 4 and 5 go back to back (`&&`).

**From:** a checkout of the PR's head, rebased on `main`, with CI green on that exact commit, `npm ci` done in `v2/`,
and a Cloudflare API token with Workers and Durable Objects write on account `85bbd288051330fb51ee1c86031a299b`.
All commands run from `v2/`.

```sh
export SHA=$(git rev-parse HEAD)
A=85bbd288051330fb51ee1c86031a299b
cf() { curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "https://api.cloudflare.com/client/v4/accounts/$A/$1"; }
step() { node scripts/do-split-configs.mjs --main worker/wrangler.production.jsonc --tenant worker/wrangler.production-tenant.jsonc --step "$1"; }
```

**1. Pause production deploys** (a merge to `main` mid-transfer would deploy the old config):

```sh
gh workflow disable deploy.yml --repo qaml-ai/run
```

**2. Record the current namespace ids for `TenantDO` and `SignupGuardDO`:**

```sh
cf "workers/durable_objects/namespaces?per_page=1000" \
  | jq -c '.result[] | select(.script | test("^camelrun-v2-prod")) | {id,script,class}'
```

Record `TENANT_NS_ID` and `SIGNUP_GUARD_NS_ID` for the verification queries below.

**3. Prepare the tenant script's secrets.** Secrets cannot be copied from `camelrun-v2-prod`; re-enter them from their
source into a file outside the repository, readable only by you, and never print it:

| Name | Kind on `camelrun-v2-prod-tenant` | Source | Why |
|---|---|---|---|
| `VAULT_SECRET` | secret (required) | AWS Secrets Manager `camelrun/v2/production/worker` (us-west-2) | seals/opens provider keys, channel/webhook secrets, agent tokens and vault credentials |
| `OPENROUTER_API_KEY` | secret (required) | same value as `camelrun-v2-prod`'s `OPENROUTER_API_KEY` | `TenantDO` alarm resolves pending OpenRouter generation costs (`tenant/ledger.ts`) |
| `STRIPE_SECRET_KEY` | secret (required) | AWS Secrets Manager `camelai/agent-runtime/stripe#secretKey` (us-west-2) | `TenantDO` auto top-up Stripe API calls (`auto-top-up.ts`) |
| `STRIPE_WEBHOOK_SECRET` | secret (required) | AWS Secrets Manager `camelai/agent-runtime/stripe#webhookSecret` (us-west-2) | `billing-stripe.ts:configured()` requires `whsec_*` on every `stripeFetch`/`stripeRequest` from `AutoTopUp` |
| `BUILDER_CUTOVER_CREDIT_TENANT_ID` | secret (required; dashboard var on main) | `camelrun-v2-prod`'s Cloudflare dashboard var | first-party tenant exemptions and credit checks (`abuse-controls.ts`, `tenant/shared.ts`) |
| `APP_RUNTIME_CREDIT_TENANT_IDS` | secret (required; dashboard var on main) | `camelrun-v2-prod`'s Cloudflare dashboard var | first-party tenant exemptions and credit checks |

Pending (not set on `camelrun-v2-prod` yet; add to both Workers when enabled):
- `CONSOLE_SESSION_SECRET` (same as `camelrun-v2-ingress`; needed by `TenantDO.redeemScanLoginToken`)
- `OPS_ABUSE_ALERT_TENANT_ID` (dashboard var; needed by `TenantDO` abuse alert delivery)

Note: if `STRIPE_AUTO_TOP_UP="on"` is ever enabled as a dashboard var on `camelrun-v2-prod`, set it on
`camelrun-v2-prod-tenant` too (`AutoTopUp` reads it inside `TenantDO`).

`wrangler.production-tenant.jsonc`'s `secrets.required` and `scripts/check-deployed-config.ts` fail a deploy while
any of the six required secrets is missing.

```sh
umask 077
SECRETS=$HOME/tenant-prod-secrets.json
# {"VAULT_SECRET":"...","OPENROUTER_API_KEY":"...","STRIPE_SECRET_KEY":"...","STRIPE_WEBHOOK_SECRET":"...","BUILDER_CUTOVER_CREDIT_TENANT_ID":"...","APP_RUNTIME_CREDIT_TENANT_IDS":"..."}
```

**4. Record the baseline** (the GraphQL Analytics query in Verification, for the last hour).

## The deploys

Each is a full `wrangler deploy`: `exports` changes cannot go out with `wrangler versions upload` or gradually, and
`wrangler rollback` cannot cross them.

### Step 1 (optional pre-deploy): `camelrun-v2-prod` already uses `exports`

`camelrun-v2-prod` moved from `migrations` to `exports` during the camelFS split on 2026-12-06, with `TenantDO` and
`SignupGuardDO` already declared `{ "type": "durable-object", "storage": "sqlite" }`. No `migrations` -> `exports`
step is required.

However, deploying `step f1` once before step 2 ships this PR's caller-side `getTenantStub` retry resilience and
`tenant_do_activation` analytics onto `camelrun-v2-prod` while `TenantDO` and `SignupGuardDO` are still local:

```sh
npx wrangler deploy -c "$(step f1)" --tag "$SHA"
```

Nothing moves; `camelrun-v2-prod` keeps both classes locally.

### Step 2: `camelrun-v2-prod-tenant` announces it will receive the two classes

```sh
npx wrangler deploy -c "$(step f2)" --secrets-file "$SECRETS" --tag "$SHA"
```

Expect `Transfer pending: TenantDO <- camelrun-v2-prod` and `Transfer pending: SignupGuardDO <- camelrun-v2-prod`, with
no container errors (neither class uses Containers).

**Gate before step 3:** verify the worker exists and all six required secrets are present:

```sh
npx wrangler secret list --name camelrun-v2-prod-tenant | jq -r '.[].name' | sort
```

Expect the exact six names (`APP_RUNTIME_CREDIT_TENANT_IDS`, `BUILDER_CUTOVER_CREDIT_TENANT_ID`, `OPENROUTER_API_KEY`,
`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `VAULT_SECRET`). Nothing has moved yet. To stop here, see "Cancel before step 3".

### Steps 3, 4 and 5 (chained): commit transfer, bind locally, rebind camelfs

Run steps 3 and 4 back to back with `&&` to keep the `f3`-`f4` window to ~4-6 s, followed immediately by step 5 to
point `camelrun-v2-prod-camelfs`'s `TENANT_DO` binding at `camelrun-v2-prod-tenant`:

```sh
npx wrangler deploy -c worker/wrangler.production.jsonc --tag "$SHA" \
  && npx wrangler deploy -c worker/wrangler.production-tenant.jsonc --tag "$SHA" \
  && npx wrangler deploy -c worker/wrangler.production-camelfs.jsonc --containers-rollout=none --tag "$SHA"
```

What each does:
- **Step 3 (`camelrun-v2-prod`)**: commits `Transferred (committed): TenantDO -> camelrun-v2-prod-tenant` and
  `SignupGuardDO -> camelrun-v2-prod-tenant` (with expected `[tombstone_class_still_in_code]` warnings; the classes
  stay in `src/index.ts` for rollback) and binds `TENANT_DO` and `SIGNUP_GUARD_DO` to `camelrun-v2-prod-tenant`.
- **Step 4 (`camelrun-v2-prod-tenant`)**: clears `[transfer_receive_cleanup_complete]` and binds `TENANT_DO` and
  `SIGNUP_GUARD_DO` locally.
- **Step 5 (`camelrun-v2-prod-camelfs`)**: updates `TENANT_DO` from `camelrun-v2-prod` to `camelrun-v2-prod-tenant`
  without rolling out the container image (`--containers-rollout=none`).

**The window between steps 3 and 4.** `camelrun-v2-prod-tenant` cannot bind `TENANT_DO` locally before step 3 commits
(Cloudflare error 100406). Any `TenantDO` woken on step 2 serves auth and normal reads/writes directly, and on any
method that needs `TENANT_DO` (`createRoutedChannel`, `deleteRoutedChannel`, `createScanLoginAccount`,
`fireCompatTimers`) answers `503 tenant_binding_pending` and resets itself via `ctx.abort` 50 ms later so the next
attempt wakes on step 4. Callers through `getTenantStub` retry `tenant_binding_pending` (and any in-flight RPC aborted
by the reset) with a fresh stub and backoff up to 30 s.

### After step 5

1. Run Verification below, and watch for 30 minutes.
2. Merge the PR (squash) into `next`, let `main` promote, and re-enable deploys:
   `gh workflow enable deploy.yml --repo qaml-ai/run`.
3. `shred -u "$SECRETS"`.
4. Keep the tombstones and both classes' code in `camelrun-v2-prod` (rollback needs them). Never use a `deleted` state
   on either script.

## Verification

Health and deep health:

```sh
curl -fsS https://run.camelai.com/v2/health | jq .ok
curl -fsS https://run.camelai.com/healthz | jq .ok
```

Namespace ownership (both `TenantDO` and `SignupGuardDO` must show `camelrun-v2-prod-tenant` with the exact same
namespace ids recorded before step 2):

```sh
cf "workers/durable_objects/namespaces?per_page=1000" \
  | jq -c '.result[] | select(.script | test("^camelrun-v2-prod")) | {id,script,class}'
```

Durable Object requests, errors and wall time per 5 minutes and script (substitute `TENANT_NS_ID` and
`SIGNUP_GUARD_NS_ID`; namespace ids stay the same across the move so the series continue):

```sh
q='query($a:String!,$s:Time!,$e:Time!,$ids:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsInvocationsAdaptiveGroups(limit:200,filter:{datetime_geq:$s,datetime_leq:$e,namespaceId_in:$ids},orderBy:[datetimeFiveMinutes_ASC]){dimensions{datetimeFiveMinutes scriptName namespaceId} sum{requests errors} quantiles{wallTimeP50 wallTimeP99}}}}}'
jq -n --arg q "$q" --arg a "$A" \
  --arg s "$(date -u -d '-1 hour' +%FT%TZ)" --arg e "$(date -u +%FT%TZ)" \
  --argjson ids "[\"$TENANT_NS_ID\",\"$SIGNUP_GUARD_NS_ID\"]" \
  '{query:$q,variables:{a:$a,s:$s,e:$e,ids:$ids}}' \
  | curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'content-type: application/json' \
      https://api.cloudflare.com/client/v4/graphql -d @- \
  | jq -r '.data.viewer.accounts[0].durableObjectsInvocationsAdaptiveGroups[] | [.dimensions.datetimeFiveMinutes, .dimensions.scriptName, .dimensions.namespaceId[0:8], .sum.requests, .sum.errors, .quantiles.wallTimeP50, .quantiles.wallTimeP99] | @tsv'
```

Analytics Engine `tenant_do_activation` cold-isolate share:

```sql
SELECT blob3 AS class, sum(_sample_interval) AS activations,
       sum(if(blob17 = 'true', _sample_interval, 0)) AS cold_isolate
FROM camelrun_runs_prod
WHERE blob1 = 'tenant_do_activation' AND timestamp > NOW() - INTERVAL '1' HOUR
GROUP BY class
```

Expect `scriptName` in GraphQL Analytics to switch to `camelrun-v2-prod-tenant` after step 3, errors at baseline, and
p50/p99 wall time lower on cold activations.

## Cancel before step 3

Nothing has moved; this removes the pending transfer record and `camelrun-v2-prod` keeps both namespaces:

```sh
npx wrangler deploy -c "$(step cancel)" --tag "$SHA"
gh workflow enable deploy.yml --repo qaml-ai/run
```

## Rollback after step 3: the reverse transfer

The same flow in reverse (`camelrun-v2-prod-tenant` -> `camelrun-v2-prod`), followed by rebinding
`camelrun-v2-prod-camelfs` back to `camelrun-v2-prod`. No code change is needed because `camelrun-v2-prod` still
exports both classes:

```sh
peer_main=$(node scripts/do-split-configs.mjs \
  --main worker/wrangler.production.jsonc \
  --tenant worker/wrangler.production-tenant.jsonc \
  --peer worker/wrangler.production-camelfs.jsonc \
  --step rebind-main)

npx wrangler deploy -c "$(step r2)" --tag "$SHA" \
  && npx wrangler deploy -c "$(step r3)" --tag "$SHA" \
  && npx wrangler deploy -c "$(step r4)" --tag "$SHA" \
  && npx wrangler deploy -c "$peer_main" --containers-rollout=none --tag "$SHA"
```

- Unlike the camelFS rollback, neither `TenantDO` nor `SignupGuardDO` has a container application, so `r2` keeps
  `TENANT_DO` and `SIGNUP_GUARD_DO` bound to `camelrun-v2-prod-tenant` with no unbound gap.
- After `r4` + `rebind-main`, commit the reverted `wrangler.production.jsonc` (`step r4`) and
  `wrangler.production-camelfs.jsonc` (`rebind-main`) and remove the tenant deploy step from `deploy.yml` before
  re-enabling `deploy.yml`. Keep `camelrun-v2-prod-tenant` with its tombstones; never set `state: "deleted"`.

## Version skew

- Three scripts ship in callee-first order in `deploy.yml`: `camelrun-v2-prod-tenant`, then
  `camelrun-v2-prod-camelfs`, then `camelrun-v2-prod`.
- All three use `code_update_strategy: { mode: "deferred", max_delay: 86400 }`, so RPC methods across scripts follow
  expand/contract as before.

## Rehearsal (2026-12-07)

Throwaway Workers `dosplit-tenant-rh-{main,tenant,peer}-r12070308` (the real `TenantDO`, `SignupGuardDO`,
`entry-tenant.ts`, `getTenantStub` and `getRawTenantStub`, plus a peer Worker simulating `camelrun-v2-prod-camelfs`;
`workers.dev` only, dummy secrets, zero production bindings). Configs for every step (`f1`, `f2`, `f3`, `f4`, `r2`,
`r3`, `r4`, `rebind-main`, `rebind-target`) were generated by `v2/scripts/do-split-configs.mjs`. Seeded state: tenant
profile ($35 balance across initial credit + top-up ledger row), API key, agent index entry with sealed token, and a
`SignupGuardDO` reservation.

| | Result |
|---|---|
| Steady load across forward (`f2`-`f4` + peer rebind) and reverse (`r2`-`r4` + peer rebind) | 903 requests (451 resilient auth, 226 raw auth, 113 full-data verifications, 113 peer-script auth): **0 errors** in every step and window; server p50 7 ms (auth/peer), 17 ms (full verify) |
| Cold-tenant `createRoutedChannel` in intentionally held ~24 s `f3`-`f4` window (without retry) | 5 consecutive `503 tenant_binding_pending` errors over 11.6 s, recovered immediately on attempt 6 after `f4` + `ctx.abort` reset |
| Cold-tenant `createRoutedChannel` in the same `f3`-`f4` window (with `getTenantStub` retry) | **0 caller-visible errors**: returned `200 OK` after 16.4 s, absorbing the entire window transparently |
| Data and namespace IDs | Identical `TenantDO` (`a7d289db...`) and `SignupGuardDO` (`e2e67d0a...`) namespace IDs, balance ($35), API key, agent index, ledger rows and `SignupGuardDO` reservation intact after both forward and reverse transfers |
| `secrets.required` on `f2` | Confirmed `wrangler deploy --secrets-file` satisfies `secrets.required` on initial `f2` deploy |

Deleted afterwards: all three throwaway Workers and both DO namespaces (verified empty via Cloudflare API).

