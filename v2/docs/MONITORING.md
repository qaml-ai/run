# Production monitoring

In November 2026 production ran for days without `OPENROUTER_API_KEY`. Every Claude model failed for tenants
without their own key, `web_search` returned nothing, and nothing alerted. Four checks now cover that kind of gap:

| Check | Where | Catches |
|---|---|---|
| Production config and deploy gate | `production` in `config/settings.json`, `scripts/check-deployed-config.ts`, deploy.yml | a secret or var that code reads and production lacks, before a deploy |
| Deep health | `GET /v2/health/deep`, the ops Health tab | a key that is set but rejected, out of credit, or pointing at a missing deployment |
| Synthetic canary | `worker/src/canary.ts`, cron every 15 minutes | a customer-visible path that fails, end to end |
| Analytics alerts | `worker/src/canary.ts`, same cron | real tenants' runs failing on platform keys |
| Funding | `worker/src/funding-guard.ts`, same cron, and every 402 | an operator tenant refused for funding, or near its cap |

## Production config and deploy gate

`v2/config/settings.json` lists every secret, var and binding the Workers read (`tests/config-docs.test.ts` fails on a
name the code reads that it does not list, and on an entry no code reads). An entry's `production` says what camelRun's
own deployment needs, per Worker (`api` is `camelrun-v2-prod`, `ingress` is `camelrun-v2-ingress`, `camelfs` is
`camelrun-v2-prod-camelfs`). Names only, never values. A new `env.X` therefore needs a settings entry in the same
change, and a `production` need when production must have it.

| Field | Meaning |
|---|---|
| `required: true` | Production has it. A deploy without it fails |
| `pending: "<why>"` | Not set yet. Needs `owner` (a GitHub login) and `since` (`YYYY-MM-DD`, the day it became pending). A warning in the deploy, a `warn` in the ops Health tab after 3 days, and an error in the deploy once production has it |
| `source` | Where the value lives. Required for every required or pending secret (and every var production holds as a secret) |
| `deployedAs: "secret"` | A var production holds as a Worker secret. The deploy gate accepts that kind. `note` says why |
| `note` | Free text |

`source` is one of:

| Source | Where the value lives |
|---|---|
| `aws:<secret id>[#<json key>]` | AWS Secrets Manager, us-west-2 |
| `1password:<vault>/<item>` | 1Password |
| `github-actions:<NAME>` | A GitHub Actions secret the deploy applies |
| `cloudflare-only` | Only on the Worker. If it is lost, get a new one from the issuer (`note` says where) |
| `dashboard` | A var set in the Cloudflare dashboard and kept by `keep_vars` |
| `config` | The Wrangler config's `vars` |
| `same-as:<worker>` | The same value as that Worker's entry, whose source applies |
| `unset` | Production leaves it unset on purpose, so the code default applies |
| `unknown` | Not recorded yet. Allowed so the gap is visible: `npm run check:config` lists every one |

`worker/src/production-config.ts` reads it for the gate and for deep health. `checkManifest` there checks the shape
above. `npm run check:config` (CI) runs it, and `tests/production-config.test.ts` covers it.

- Before any Worker ships, deploy.yml runs `scripts/check-deployed-config.ts` for each Worker it is about to deploy.
  The script reads the deployed secret and var names and their kinds with the deploy's `CLOUDFLARE_API_TOKEN`
  (`GET /accounts/:account/workers/scripts/:name/settings`: the secrets `wrangler secret list` shows plus the
  dashboard vars that `keep_vars` keeps) and adds the config's `vars`. These fail the deploy (`::error::`):
  - a missing required name;
  - a `pending` name that production has. Promote it to `required: true` and drop `pending`, `owner` and `since`
    (Turnstile sat as pending for 5 days after it was set);
  - a production name held as the wrong kind: a var held as a secret without `deployedAs`, or a secret held as a
    plain var, whose value the dashboard shows.

  A missing `pending` name is a `::warning::`. These are `::notice::`s: a name that is set but unread, a test-only
  setting present in production, and a kind mismatch on a name with no `production` need.
- Run it by hand with a read-only token: `cd v2 && CLOUDFLARE_ACCOUNT_ID=85bbd288051330fb51ee1c86031a299b node
  --experimental-strip-types scripts/check-deployed-config.ts camelrun-v2-prod camelrun-v2-ingress camelrun-v2-prod-camelfs`.
- `worker/wrangler.production.jsonc`, `worker/wrangler.production-tenant.jsonc` and `ingress/wrangler.jsonc` list their required secrets in Wrangler’s
  `secrets.required`, so `wrangler deploy` refuses to ship while one is unset, including a deploy by hand outside
  deploy.yml. The test keeps those lists equal to the manifest's required names held as secrets. Dashboard vars are
  not in it, since Wrangler would type them as secrets. Self-hosters are unaffected, since they deploy from the
  `wrangler.example.jsonc` configs, which have no `secrets` key. Adding a name to `required` therefore means adding it
  to `secrets.required` in the same change, once production has it.

The following setting is pending. It warns in the deploy and, after 3 days, in the ops Health tab ("Pending config"):

| Worker | Name | State | Make it required when |
|---|---|---|---|
| prod | `EXA_API_KEY` | missing (account out of credit); search falls through to Brave | the Exa account has credit again |

`GEMINI_API_KEY` was pending although production had it since 2026-12-01, so it is now required. `CF_ANALYTICS_API_TOKEN`
was set on 2026-12-09 and is required since. Ingress, API and tenant all require `CONSOLE_SESSION_SECRET`.
The API and tenant Workers require the same `OPS_ABUSE_ALERT_TENANT_ID` dashboard var. `OPS_ALERT_EMAIL` is optional.

Production holds these vars as secrets (`deployedAs: "secret"`). They are public or not secret, so a var would do.
Changing the kind is a production change (delete the secret, then deploy the var), so they stay as they are for now:
prod `TURNSTILE_SITE_KEY`, `AZURE_OPENAI_SOL_ENDPOINT` and `AZURE_OPENAI_LUNA_ENDPOINT`; ingress `TURNSTILE_SITE_KEY`,
`GITHUB_CLIENT_ID` and `GOOGLE_CLIENT_ID`; camelfs `BUILDER_CUTOVER_CREDIT_TENANT_ID` and
`APP_RUNTIME_CREDIT_TENANT_IDS`.

Set but unread (remove when convenient): prod `CAMELFS_INTERNAL_SECRET`, `CAMELFS_SELF_URL`, `DEFAULT_AGENT_ENGINE`,
`CAMELFS_URL` (test-only); ingress `LEGACY_*` (9 vars), `SCAN_LOGIN_IPS`, `SCAN_LOGIN_SECRET`.

## Deep health

`GET /v2/health/deep` with `X-Admin-Key` answers 200 when everything is healthy and 503 otherwise:

```json
{
  "ok": false,
  "checkedAt": "2026-12-01T10:00:00.000Z",
  "ageMs": 41000,
  "providers": [
    { "family": "openrouter", "label": "OpenRouter", "configured": true, "status": "failed", "httpStatus": 401, "latencyMs": 120, "detail": "HTTP 401: key rejected" },
    { "family": "gemini", "label": "Gemini", "configured": false, "status": "not_configured" }
  ],
  "bindings": { "BROWSER": true, "IMAGES": true, "CAMELFS_CONTAINER_DO": true, "CODEMODE_SANDBOX": true, "EVENTS_QUEUE": true },
  "config": {
    "missingRequired": ["OPS_ABUSE_ALERT_TENANT_ID"],
    "missingPending": ["EXA_API_KEY"],
    "pending": [
      { "worker": "camelrun-v2-prod", "name": "EXA_API_KEY", "why": "missing (account out of credit): search falls through to Brave; make required once Exa has credit",
        "owner": "Vercantez", "since": "2026-12-01", "ageDays": 6, "overdue": true, "set": false }
    ],
    "pendingOverdueDays": 3
  },
  "funding": [
    { "tenantId": "tnt_0123456789abcdef", "billingMode": "internal", "effectiveBilling": "internal", "operator": true,
      "balanceUsd": 24.99, "balanceDays": null, "monthlyCapUsd": 1000, "capEnforced": false, "monthSpendUsd": 236,
      "todaySpendUsd": 236, "trailingDailyUsd": 253, "capHeadroomUsd": 764, "capHeadroomDays": 3.02,
      "capUsedFraction": 0.236, "status": "ok", "reasons": [] }
  ]
}
```

- Families: Azure Sol and Luna (a 16-token response from `gpt-6.1-terra` and `gpt-6-luna`, so a missing deployment
  shows as `deployment not found`), OpenAI and Anthropic (models list), OpenRouter (`/api/v1/key`), Gemini (models
  list), ElevenLabs (`/v1/user/subscription`), Stripe (`/v1/balance`; a 403 from a restricted key counts as valid),
  and the web search providers.
- The probes run at most once per 10 minutes per isolate; `?refresh=1` at most once a minute. Concurrent callers
  share one run, and nothing runs them on ordinary requests. Only the search probes cost money (one search each,
  about $0.013 per refresh).
- The report has names, statuses and a short cause. It never has a key or an upstream body.
- `funding` has one row per operator tenant (configured first-party tenants and registered kind `operator`):
  billing, balance and its days at the trailing 7-day rate (prepaid only: internal billing is never refused for
  balance), the cap, whether it is enforced, its headroom in USD and days, and why the row is not `ok`. A `blocked`
  row makes `ok` false.
- The ops dashboard Health tab (`/ops`, System checks) shows the same report: one check per provider, a
  "Worker config" check (`bad` when a required name is missing), a "Pending config" check (`warn` when a pending
  name of any production Worker is over 3 days old, or production already has it, naming each with its owner), a
  "Bindings" check and a "Funding: <tenant>" check per operator tenant. It also has
  "Tenants at or near their monthly cap": every tenant whose month-to-date spend is at or over its stored cap, within
  a day of it at the trailing rate, or at 80%, worst first. Look at it before enforcing or lowering caps. The ops MCP
  `health` tool returns the checks too.

## Synthetic canary

Every 15 minutes the production Worker's cron trigger (`triggers.crons` in `worker/wrangler.production.jsonc`) runs,
as the canary tenant, through the same routes a customer calls:

- every tick: `POST /v2/runs` with "Reply with the single word OK." on `camelrun/default` (Azure Sol),
  `camelrun/fast`, `camelrun/strong` (OpenRouter), `anthropic/claude-haiku-5-5`,
  `openrouter/anthropic/claude-haiku-5.5` and `azure/gpt-6-luna` (`maxSteps: 1`, `spendLimitUsd: 0.02` each), and
  one `POST /v2/decisions`;
- the first tick of each hour, also: a `web_search` agent run that must answer with a result URL, a `bash` agent run
  that must echo a nonce, and a Managed Agents session turn through `/anthropic/v1` (agent `camelrun-canary` on
  `claude-haiku-5-5`, session deleted afterwards). Search and bash each create a fresh agent on
  `azure/gpt-6-luna` with `spendLimitUsd: 0.05` per run and delete it after verification, even on failure.

Each check writes a `canary_check` row to `camelrun_runs_prod` (`blob3` = `canary:<check>`, `blob5` = completed or
failed, `blob7` = error code, `blob8` = message, `double1` = ms, `double6` = USD). A tick with any failure sends one
`ops.canary_failed` alert listing the failed checks. The alert repeats every 15 minutes while a check fails.

It runs in the production Worker, so it reuses its Analytics Engine binding and its alert path. It does not exercise
the ingress or DNS, and it cannot report the Worker itself being down. The deploy smoke check covers that, and an
external uptime check on `https://run.camelai.com/v2/health` should too.

**Cost.** About $0.25 a day for the per-tick calls (mostly `camelrun/strong`), and about $0.35 a day for the hourly
agent checks (search $0.005–0.007, workspace VM about $0.004, models under $0.003). That is about $0.60 a day, under
$20 a month. The canary tenant's prepaid balance is the hard bound: it has no top-up, so when it runs out every check
fails with `insufficient_credits` and alerts. If the canary tenant is billed as internal (registered kind
`operator`, see `docs/operations/billing.md`), the per-check `spendLimitUsd` is the bound instead; set a hard monthly
cap on it with confirmation if a tenant-wide bound is wanted.

### Set up the canary tenant (a human, once)

From `v2/`, with an ops Access service token in `CF_ACCESS_CLIENT_ID`/`CF_ACCESS_CLIENT_SECRET` (never echo it). The
production API Worker has no public route: admin calls go through the ingress at `/ops/v2/*`, which accepts only a
Cloudflare Access JWT for the ops app:

```sh
# 1. Create the tenant: operator kind, $30 credit (about 7 weeks), room for the parallel checks.
curl -fsS -X POST https://run.camelai.com/ops/v2/admin/tenants \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" -H 'content-type: application/json' \
  -d '{"name":"camelrun-canary","kind":"operator","initialCreditsUsd":30,"concurrencyLimit":16}' \
  > "$TMPDIR/canary.json"                      # holds apiKey: do not cat it

# 2. Keep the key in Secrets Manager and give it to the Worker as CANARY_TENANT_KEY.
jq -r .apiKey "$TMPDIR/canary.json" | aws secretsmanager create-secret --region us-west-2 \
  --name camelrun/v2/production/canary --description "camelRun v2 synthetic canary tenant key" \
  --secret-string file:///dev/stdin
jq -r .apiKey "$TMPDIR/canary.json" | npx wrangler secret put CANARY_TENANT_KEY -c worker/wrangler.production.jsonc
jq -r .tenantId "$TMPDIR/canary.json"         # note the tenant id for top-ups
rm -f "$TMPDIR/canary.json"
```

The cron trigger ships with the next deploy of `camelrun-v2-prod`; until the secret exists each tick returns at once.
Check it after 15 minutes:

```sql
SELECT blob3 AS name, blob5 AS status, blob7 AS code, count() AS n
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '1' HOUR AND blob1 = 'canary_check'
GROUP BY name, status, code ORDER BY name LIMIT 50
```

Top up: `curl -fsS -X POST https://run.camelai.com/ops/v2/billing/credits -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" -H
'content-type: application/json' -d '{"tenantId":"<canary tenant>","amountUsd":30,"refId":"canary-topup-<date>"}'`.
Stop it: `npx wrangler secret delete CANARY_TENANT_KEY -c worker/wrangler.production.jsonc`. Exclude the canary
tenant (`index1`) from product queries; its runs are real runs.

## Alerts

Set `OPS_ABUSE_ALERT_TENANT_ID` to the ops alert tenant's ID for both email and webhook delivery. All alert types in
`OPS_ALERT_EVENT_TYPES` (`worker/src/ops-alert-events.ts`), including abuse and dead-letter alerts, can use both channels.

- `OPS_ALERT_EMAIL` lists recipients separated by commas. Each gets a separate email through Cloudflare Email Service
  (`EMAIL`, `EMAIL_FROM`) with the event type, ID, time and JSON payload in plain text and HTML. No webhook is needed.
- Enabled webhooks on the ops alert tenant receive the events they subscribe to, signed with `X-CamelRun-Signature`.

`sendOpsAlert` writes an `ops_alert` line to Workers Logs. Email failures log `ops_alert_email_failed` with the event
type, ID and reason. An alert with no receiver logs `ops_alert_undelivered`.

The ops `health` report's `ops_alerts` check is `bad` if the tenant ID is unset, the tenant is missing or no alert has
a receiver. Partial webhook coverage without email gives `warn` and lists the uncovered types. Email or full webhook
coverage gives `ok`. Test delivery below to verify receipt.

### Events queue retries and the dead-letter queue

Email and webhook deliveries use separate queue messages. A webhook retry cannot repeat a successful email. The queue
retries transient email failures for all recipients together, so a recipient can get the same event ID twice.

The events consumer tries a message 6 times (`max_retries: 5`), 30 s apart and doubling (30 s, 1, 2, 4 and 8 minutes;
a receiver's `Retry-After` wins, at most 5 minutes). The last failure logs `event_delivery_exhausted` at error level, and
the platform moves the message to `<queue>-dlq` (`camelrun-v2-prod-events-dlq` in production). The Worker consumes that
queue too (`events-dlq.ts`): it logs `event_dead_lettered`, writes an `event_dead_lettered` point to Analytics Engine
and sends `ops.event_dead_lettered` inline. Its retries repeat both channels. If that inline alert fails 4 times,
it logs `event_dead_letter_alert_failed` and drops the message. The dead-lettered message's payload is never logged.

```sql
SELECT blob2 AS tenant, blob7 AS what, count() AS n
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '7' DAY AND blob1 = 'event_dead_lettered'
GROUP BY tenant, what ORDER BY n DESC LIMIT 50
```

| Event | Sent when | `data` |
|---|---|---|
| `ops.canary_failed` | a canary tick had a failed check | `tick`, `failed: [{ check, model, httpStatus, code, detail, diagnostics? }]`, `passed` |
| `ops.analytics_alert` | a failure class reached its threshold in the last 15 minutes | `tick`, `window`, `spikes: [{ class, count, threshold, models }]` |
| `ops.speed_alert` | time to first tool crossed the p90 threshold | `tick`, `window`, `metric`, `threshold_ms`, `runs`, `p50_ms`, `p90_ms`, `p99_ms`, `by_boot_source_and_size` |
| `ops.funding_blocked` | an operator tenant got a 402 `monthly_cap_exceeded` or `insufficient_credits`; at once, at most once an hour per tenant | `tenantId`, `code`, `message`, `model`, `billing`, `surface`, `headroom` |
| `ops.funding_warning` | the cron found an operator tenant at 80% or 100% of its cap (once per month per cap value), a day's spend over 3x its trailing rate (once a day), or an operator tenant on prepaid billing (once a day) | `tenantId`, `warnings: [{ kind, detail }]`, `headroom` |
| `ops.customer_attention` | the hourly cron found an account that signed up in the last 14 days (not staff, not an operator account) whose first 3 finished runs include a failure, or whose runs failed twice in a row; at most once a day per account and never twice for the same evidence | `tenantId`, `signedUpAt`, `reasons`, `runs`, `firstRuns: [{ status, errorCode }]`, `consecutiveFailures`, `failedByCode`, `toolFailures`, `endedAfterToolFailure`, `lastRunAt`; no names or content (`docs/operations/customer-health.md`) |
| `ops.new_customer` | every cron tick: an account (not staff, not an operator account) signed up in the last 6 hours, or made its first run with its own API key or an agent token within 14 days of signup; each event once ever, one alert per account per tick, at most 5 a tick | `tenantId`, `events` (`signup`, `first_api_run`), `kind`, `signIn`, `signedUpAt`, `firstApiRun: { at, credential }`; no names or content (`docs/operations/customer-health.md`) |
| `ops.new_customer_digest` | more than 5 `ops.new_customer` alerts were due in one tick: the rest, together | `tick`, `count`, `signups`, `firstApiRuns`, `accounts: [{ tenantId, events }]` (at most 50) |
| `tenant.suspension_detected`, `tenant.suspended`, `tenant.vm_recovery_required`, `tenant.vms_stopped`, `tenant.vms_resumed` | abuse controls (`docs/SIGNUP_ABUSE.md`) | `tenantId`, `reason` |
| `ops.event_dead_lettered` | an events-queue message (any webhook, an abuse or ops alert, a channel reply) failed all 6 attempts and reached the dead-letter queue. Delivered inline, never through the queue; not raised for a message to the ops alert tenant itself | `queue`, `messageId`, `kind`, `tenantId`, and `eventType` and `eventId` (webhook) or `channelId` and `runId` (channel reply) |

### Set up the ops alert tenant (a human, once)

Production's tenant `camelrun-ops-alerts` already exists. Its ID and API key are in AWS Secrets Manager
`camelrun/v2/production/ops-alerts` (`tenantId`, `apiKey`). For a new deployment, substitute your own hostname in these
commands and create a dedicated operator tenant once.

```sh
curl -fsS -X POST https://run.camelai.com/ops/v2/admin/tenants -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H 'content-type: application/json' -d '{"name":"camelrun-ops-alerts","kind":"operator","initialCreditsUsd":0}' \
  > "$TMPDIR/ops.json"
```

Save the ID and key securely and remove the temporary file. In the Cloudflare dashboard, set `OPS_ABUSE_ALERT_TENANT_ID`
on both `camelrun-v2-prod` and `camelrun-v2-prod-tenant`. For email, set `OPS_ALERT_EMAIL` on both Workers too.
`keep_vars` preserves these dashboard variables on deploy.

Use the ops alert tenant's API key as `OPS_TENANT_API_KEY`. For an optional webhook, omit `events` to subscribe to
every alert, including future types.

```sh
curl -fsS -X POST https://run.camelai.com/v2/webhooks -H "Authorization: Bearer $OPS_TENANT_API_KEY" \
  -H 'content-type: application/json' -d '{"url":"https://<receiver>"}'
```

The webhook gets camelRun's envelope (`{ id, type, tenantId, createdAt, data }`). Slack's incoming webhooks need a
`text` field, so put a Slack workflow or a small relay in between.

To send one `ops.test` alert inline, use the same tenant key or the hosted MCP tool `webhooks_write` with
`action: "test_ops_alert"`. No admin access is needed. This manual event is excluded from the automatic alert
coverage check.

```sh
curl -fsS -X POST https://run.camelai.com/v2/ops-alerts/test \
  -H "Authorization: Bearer $OPS_TENANT_API_KEY"
```

Match the returned `eventId` to `[camelRun ops] ops.test` in each inbox and to the event at any subscribed webhook.
Other tenants get 403. A missing receiver or a delivery failure returns 503.

### Backstop that does not depend on the Worker: a Cloudflare custom alert

Cloudflare Alerts (formerly Notifications) can alert on an Analytics Engine SQL query (custom alerts, beta on
2026-12-01). In the dashboard, Notifications > Create > custom alert on `camelrun_runs_prod`, every 15 minutes, with
a webhook or email destination:

```sql
SELECT count() AS failed FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '30' MINUTE AND blob1 = 'canary_check' AND blob5 = 'failed'
```

Alert when `failed > 0`. Add a second condition for silence (the canary stopped): `blob1 = 'canary_check'` count
over 60 minutes `= 0`. If custom alerts are not available on the account, set the same query up in the ops
receiver, or rely on the webhook path.

### Analytics alerts

With `CF_ANALYTICS_API_TOKEN` set (an account-owned token with Account Analytics: Read only, named
"camelrun-v2-prod analytics alerts"; a copy is the `CF_ANALYTICS_API_TOKEN` field of AWS Secrets Manager
`camelrun/v2/production/worker`), every tick queries the last 15 minutes of `run_failed` and
`model_stream_error` on platform keys (`blob10 != 'byok'`, the canary tenant excluded), and every critical signal and
unresolved model cost:

```sql
SELECT blob1 AS event, blob7 AS code, blob8 AS summary, blob6 AS model, SUM(_sample_interval) AS n
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '15' MINUTE
  AND ((blob1 IN ('run_failed', 'model_stream_error')
    AND blob10 != 'byok')
    OR blob1 IN ('critical_signal', 'model_cost_unresolved'))
GROUP BY event, code, summary, model
ORDER BY n DESC
LIMIT 500
```

| Class | Matches | Alert at (per 15 min) |
|---|---|---|
| `missing_provider_key` | error code `missing_provider_key` | 3 |
| `model_price_unknown` | error code `model_price_unknown` | 5 |
| `provider_auth` | message with 401, unauthorized, invalid or incorrect API key | 3 |
| `provider_credit` | message with 402, payment required, insufficient credits or quota (not the tenant's own `insufficient_credits`) | 1 |
| `deployment_not_found` | message with `DeploymentNotFound` | 1 |
| `model_cost_unresolved` | a `model_cost_unresolved` point: a charge whose cost OpenRouter never reported | 1 |
| `settlement_stuck`, `settlement_dropped` | a `critical_signal` point: a charge still unsettled after its stuck threshold, or acknowledged with nowhere to land | 1 |
| `abuse_alert_delivery_failed`, `ops_alert_delivery_failed` | a `critical_signal` point: an abuse or ops alert could not be handed to the events queue | 1 |
| `outbound_delivery_dropped` | a `critical_signal` point: a customer webhook or app delivery given up after its retries, or not enqueued | 1 |
| `auto_top_up_unconfirmed`, `auto_top_up_disputed` | A tenant charge needs a Stripe lookup, or a purchase dispute locked automatic charging. | 1 |
| `stripe_credit_conflict` | An automatic payment's Stripe customer differs from the receiving tenant's saved and attempt customers. Check the tenant and payment receipt in the alert. | 1 |
| `auth_limiter_fail_open` | a `critical_signal` point: the sign-up/sign-in limiter's storage failed and a request was let through | 1 |

Set it (production has it, and `secrets.required` lists it): `aws secretsmanager get-secret-value --region us-west-2
--secret-id camelrun/v2/production/worker --query SecretString --output text | jq -r .CF_ANALYTICS_API_TOKEN |
npx wrangler secret put CF_ANALYTICS_API_TOKEN -c worker/wrangler.production.jsonc`.
Thresholds live in `ANALYTICS_ALERT_THRESHOLDS` (`worker/src/canary.ts`). The query runs on account `CF_ANALYTICS_ACCOUNT_ID` (default camelRun's, `85bbd288051330fb51ee1c86031a299b`).

### Critical signals do not depend on log sampling

Production keeps Workers Logs for 10% of invocations (`head_sampling_rate: 0.1`, invocation logs off; see
"Workers Logs volume and sampling" below), so a `console.error` line has a 90% chance of never being stored. The
signals in the table above also write one `critical_signal` Analytics Engine point (`worker/src/critical-signal.ts`,
`blob7` = the signal, `blob8` = the refs, never a payload), and the 15-minute query pages on the first one. The
alert's spike carries up to 5 of those summaries in `examples`. They reach someone only when both
`CF_ANALYTICS_API_TOKEN` and `OPS_ABUSE_ALERT_TENANT_ID` are set; `CF_ANALYTICS_API_TOKEN` is set on
`camelrun-v2-prod` since 2026-12-09. Query them by hand:

```sql
SELECT blob7 AS signal, blob2 AS tenant, blob8 AS detail, SUM(_sample_interval) AS n
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '1' DAY AND blob1 IN ('critical_signal', 'model_cost_unresolved')
GROUP BY signal, tenant, detail ORDER BY n DESC LIMIT 100
```

## Speed

How fast a run gets going, as a tracked number (`worker/src/speed.ts`).

**What every run records.** Each terminal run event in Analytics Engine (`run_completed`, `run_failed`,
`run_cancelled` in `camelrun_runs_prod`) carries, from 2026-12-04:

| Column | Meaning |
| --- | --- |
| `double12` | `vmBootMs`: time the run's commands waited for VMs to boot |
| `double13` | `environmentWaitMs`: time they waited for the sandbox environment's build |
| `double14` | `firstToolMs`: run start to the first tool call it started; `-1` if it made none |
| `double15` | `firstTokenMs`: run start to the first model output (text, thinking or a tool call); `-1` if none |
| `blob15` | boot source of the run's first command: `image`, `snapshot`, `warm`, `unknown`, or `none` (no command) |
| `blob16` | sandbox size: the instance type that ran most of the run's VM time; empty without a VM |

The same four numbers and the boot source are on the run itself (`usage.firstToolMs`, `usage.firstTokenMs`,
`usage.vmBootSource`, next to `usage.vmBootMs` and `usage.environmentWaitMs`). Both firsts include queue and setup
time from `runs.started_at`. `firstTokenMs` measures the first text, thinking or tool call observed on the root
generation's model stream, even if that attempt is retried. `firstToolMs` uses Pi's persisted start of the first
top-level model-issued tool task, before validation and approval. A partial call can count as output. A pending
slot or a call that never starts has no tool time. Neither mark requires a subscriber.

Samples before V2-L42 are not comparable. Transcript replay could stamp either mark at settlement and count
incomplete calls as starts. AgentDOs can run the previous version for up to 24 hours after deployment, so windows
covering rollout can mix both measurements. The `blob15 != ''` filter only excludes rows missing the speed columns.

**Report.** `GET /v2/admin/ops/speed` (the `speed` tool of the camelrun-ops MCP server), and the `speed` section of
the `health` report: p50, p90 and p99 over 1 h, 24 h and 7 d for boot, time to first tool and time to first token,
each overall and by boot source and sandbox size, plus the canary's fresh-agent numbers. It needs
`CF_ANALYTICS_API_TOKEN`; without it the endpoint answers `503 analytics_unavailable` and the health section says
`available: false` with the reason. The health report also has a `speed_first_tool` check.

**Alert.** Once an hour, `ops.speed_alert` when the last hour's p90 time to first tool is above
`SPEED_ALERT_FIRST_TOOL_P90_MS` (default 20000) over at least `SPEED_ALERT_MIN_RUNS` (default 5) runs. The payload has
the percentiles and the split by boot source and size. It goes through `sendOpsAlert` like the other ops alerts, so
it needs `OPS_ABUSE_ALERT_TENANT_ID` to reach anyone. An invalid setting logs `speed_alert_failed` at error level;
it never falls back to the default.

**Canary.** Every `CANARY_FIRST_COMMAND_MINUTES` (15, 30, 60 or `off`; default 15) the canary creates a fresh agent,
runs one `echo` with bash, and records `canary_check` with `blob3 = 'canary:first_command'`: `double12` is create
to first command (the agent's PUT to the start of its first tool call), `double13` `firstToolMs`, `double14`
`vmBootMs`, `double15` `firstTokenMs`, and `blob15`/`blob16` the boot source and size. The agent is deleted afterwards.
The fresh-agent check verifies the first model tool in assistant history. Timing ends at that top-level
tool's start, before any nested calls. The hourly bash check accepts any successful attempt in the current
run and reads the newest history page. Both checks match tool results by run and call ID.
Bash must return the exact nonce, directly or in a completed, successful nested call inside successful
codemode. Codemode alone runs separately from the workspace VM. The final answer may format the nonce.
The fresh-agent check also requires the VM boot source and first-tool timing.

A failed history read reports `history_failed`. Failure alerts include `diagnostics.finalText` and up to four
`diagnostics.toolCalls` with name, success and available output. Codemode results include up to four
nested calls with name, status, error flag and available output. Text and outputs are redacted and clipped
to 300 characters each.
Each check costs one cheap model call and one cold VM boot. It needs `CANARY_TENANT_KEY`.

By hand:

```sql
SELECT blob15 AS boot_source, blob16 AS size, SUM(_sample_interval) AS runs,
       quantileExactWeighted(0.5)(double14, _sample_interval) AS p50_first_tool_ms,
       quantileExactWeighted(0.9)(double14, _sample_interval) AS p90_first_tool_ms
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '24' HOUR
  AND blob1 IN ('run_completed', 'run_failed', 'run_cancelled') AND blob15 != '' AND double14 >= 0
GROUP BY boot_source, size ORDER BY runs DESC LIMIT 50
```

## Run follow-up signals (experiment)

Does a customer's next action label whether their agent succeeded? For tenants in `RUN_FOLLOWUP_TENANT_IDS` only (a
dashboard var, default empty: off for everyone else), each AgentDO classifies a finished run when it admits the next
one, when it is deleted, or on the admin backfill, and writes one `run_followup` point (`worker/src/run-followup.ts`
classifies, `worker/src/agent/followup.ts` reads the runs). Prompts never leave the object: the point holds a class
(blob5: `accepted`, `regretted`, `abandoned`), the run's status (blob7), `live` or `backfill` (blob9), the gap to the
next run (double1, -1 none) and double12..20: prompt similarity (word-set Jaccard, -1 none), reask, correction, steered,
cancelled, config edit within 30 minutes, deleted within 30 minutes, terminal (nothing within 7 days), automated.

Regretted is a cancel, a steer, a correction opening the next prompt, a re-ask (similarity 0.6 or more within a day;
identical prompts of schedules, HTTP webhooks and prompts seen three times are not re-asks) or a config edit. Abandoned
is a delete or seven days of silence. Accepted is any other next run. Channel turns are framed by the channel, so a
correction in them is not seen.

- Backfill, one page of an allowlisted account's agents per call (repeatable: a run is recorded once):
  `POST /v2/admin/ops/run-followup/backfill` with `{ "tenantId": "...", "cursor"?: "...", "limit"?: 100, "sample"?: 30 }`.
  It answers counts, rates, random completed run ids per class (with their agent, for the audited transcript route) and
  `nextCursor` while agents remain.
- `GET /v2/admin/ops/customer-health?tenantId=...` shows `silent_failure_rate` (regretted share and coverage of the
  account's completed runs) while the allowlist is set.

```sql
SELECT index1 AS tenant, blob5 AS class, SUM(_sample_interval) AS runs
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '30' DAY AND blob1 = 'run_followup' AND blob7 = 'completed'
GROUP BY tenant, class
```

## Stripe reversals and reinstated disputes

`stripe_reversal_unmatched` records each webhook delivery that returns `503 stripe_payment_pending`.
The ledger has no purchase credit for the PaymentIntent. A later retry can settle the debit if the credit arrives.

```sql
SELECT timestamp, blob2 AS tenant_id, blob11 AS event_id, blob12 AS event_type,
       blob13 AS payment_intent_id, blob14 AS refund_or_dispute_id
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '7' DAY AND blob1 = 'stripe_reversal_unmatched'
ORDER BY timestamp DESC LIMIT 100
```

`stripe_dispute_reinstated` records each `charge.dispute.funds_reinstated` delivery and each
`charge.dispute.closed` delivery with status `won`. The webhook acknowledges both. Use the dispute ID
to check for an earlier debit, including when Stripe sends both events for the same dispute.

```sql
SELECT timestamp, blob11 AS event_id, blob12 AS event_type,
       blob13 AS payment_intent_id, blob14 AS dispute_id
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '7' DAY AND blob1 = 'stripe_dispute_reinstated'
ORDER BY timestamp DESC LIMIT 100
```

## Funding

On 2026-12-01 camelAI's tenant was refused every platform-billed run for about two hours: the first enforcement of
`monthlyCapUsd` (`b22dfbe55`) met a $5 cap that had been saved by accident and never mattered. Nothing alerted. Now:

- **Internal billing.** Operator tenants (our own products) are billed as internal: metered as usual, never refused
  for balance, and their cap only alerts unless an operator makes it hard. Details: `docs/operations/billing.md`.
- **Every refusal is recorded.** Each 402 `monthly_cap_exceeded` or `insufficient_credits` writes a
  `funding_blocked` point to `camelrun_runs_prod`, including refusals at admission, before any run row exists
  (`blob3` = `funding:<surface>`: run, stateless_run, decision, voice, media, tool, vm, byok_infra; `blob6` = model,
  `blob7` = code, `blob10` = platform or byok). An operator tenant's refusal also sends `ops.funding_blocked`, at most
  once an hour per tenant (deduplicated in the tenant's `TenantDO`, `funding_alerts`).
- **Warnings before a block.** Every 15 minutes the cron checks each operator tenant: spend at 80% and 100% of its cap,
  a UTC day's spend above 3x the trailing 7-day daily rate (and above $25), an operator tenant still on prepaid
  billing, and (prepaid only) a spent balance. Each sends one `ops.funding_warning` per key (cap: per month and cap
  value; the rest: per day). Thresholds: `CAP_WARN_FRACTION`, `SPEND_SPIKE_FACTOR` and `SPEND_SPIKE_MIN_USD` in
  `worker/src/funding-guard.ts`.
- **Headroom on view.** `/v2/health/deep` `funding`, the Health tab's funding checks and its caps check, and the ops
  account dialog (month-to-date spend, trailing rate and what the cap refuses, next to the cap field).
- **Cap changes are confirmed and audited.** `docs/operations/billing.md` (Monthly caps, Audit trail).

Refusals in the last day, by tenant and code:

```sql
SELECT index1 AS tenant, blob7 AS code, blob3 AS surface, SUM(_sample_interval) AS n
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '1' DAY AND blob1 = 'funding_blocked'
GROUP BY tenant, code, surface ORDER BY n DESC LIMIT 100
```

The alerts need `OPS_ABUSE_ALERT_TENANT_ID` (above) like every other ops alert; without it they are only the
`ops_alert` log lines.

## Run reports (V2-L14)

Each agent reports its runs' status changes to its tenant's `TenantDO` (`reportRunStates`), so `GET /v2/agents` can
show each agent's latest run. Before reports, a run made about four `TenantDO` calls: admission, `settleUsage`,
`releaseSlot` and the webhook lookup for its terminal event. Reports add one or two per run (start and end; a short
run's two often go together) and two per input pause. Every report call writes a `run_report_flush` point to
`camelrun_runs_prod`: `blob3` = agent, `blob5` = `completed` or `error`, `blob7` = error code (`missing_method` while
an old `TenantDO` is still running), `double1` = ms, `double12` = reports in the call. The pilot Worker has no
Analytics Engine binding, so on the pilot read `TenantDO` requests from the dashboard's Durable Objects metrics for
`camelrun-v2-pilot` instead, for the same hour of runs before and after the deploy.

Report calls per ending run, by tenant, over the last day (calls per run = `flushes / runs`):

```sql
SELECT index1 AS tenant,
  SUM(IF(blob1 = 'run_report_flush', _sample_interval, 0)) AS flushes,
  SUM(IF(blob1 = 'run_report_flush', _sample_interval * double12, 0.0)) AS reports,
  SUM(IF(blob1 IN ('run_completed', 'run_failed', 'run_cancelled'), _sample_interval, 0)) AS runs
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '1' DAY
  AND blob1 IN ('run_report_flush', 'run_completed', 'run_failed', 'run_cancelled')
GROUP BY tenant ORDER BY runs DESC LIMIT 20
```

Failed report calls, by code:

```sql
SELECT blob7 AS code, SUM(_sample_interval) AS n
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '1' DAY AND blob1 = 'run_report_flush' AND blob5 = 'error'
GROUP BY code ORDER BY n DESC LIMIT 20
```

Each tenant's busiest minute of ending runs over the last week:

```sql
SELECT index1 AS tenant, MAX(n) AS peak_runs_per_minute
FROM (
  SELECT index1, toStartOfInterval(timestamp, INTERVAL '1' MINUTE) AS minute, SUM(_sample_interval) AS n
  FROM camelrun_runs_prod
  WHERE timestamp >= NOW() - INTERVAL '7' DAY AND blob1 IN ('run_completed', 'run_failed', 'run_cancelled')
  GROUP BY index1, minute
)
GROUP BY tenant ORDER BY peak_runs_per_minute DESC LIMIT 20
```

Pass the reports on the `releaseSlot` and `acquireSlot` calls the run already makes (the piggyback) if, on the Camel
Bots tenant, any of these holds a day after the rollout:

- more than 2.5 report calls per ending run (the design expects 1 to 2, more only with input pauses);
- `peak_runs_per_minute × (4 + calls per run) / 60` above 100 `TenantDO` calls a second, a tenth of a Durable
  Object's soft limit (on 2026-12-01 the busiest tenant peaked at 32 runs a minute, about 3 calls a second);
- failed report calls other than `missing_method` above 1% of report calls.

## Hosted MCP requests

Every request to Hosted MCP (`/mcp`, `/v2/mcp`, `/v2/agents/:idOrKey/mcp`) writes one `mcp_request` point per
JSON-RPC message (at most 20 for a batch) to `camelrun_runs_prod` (`worker/src/funnel-analytics.ts`). A request that
failed authentication, or had no body, is one point with no tenant and no method:

| Column | `mcp_request` |
| --- | --- |
| `index1`, `blob2` | tenant the credential verified; `""` when it did not (a 401) |
| `blob3` | `mcp:tenant` or `mcp:agent` |
| `blob4` | JSON-RPC method (`initialize`, `notifications/initialized`, `tools/list`, `tools/call`, ...), `response` for a client's reply, `other` for a method we do not list, `""` for none |
| `blob5`, `double12` | HTTP status (text, number) |
| `blob6` | the tool of a `tools/call` (`other` when it is not one of our names) |
| `blob7` | the credential: `oauth`, `api_key`, `agent_token`, `bearer` (unknown kind) or `none` |
| `blob8` | what went wrong for that message: `<JSON-RPC code> <the MCP SDK's sentence>` (`-32000 Bad Request: Unsupported protocol version: …`), the OAuth error and description (`invalid_token …`), `tool:<camelRun code>` for a tool that answered `isError` (never its text), `http_<status>` for an error with no JSON body, else `""` |
| `blob9` | the OAuth client kind: `chatgpt`, `codex`, `claude`, `other`, or `""` |
| `blob10` | the `MCP-Protocol-Version` header, else `init:<version>` an `initialize` asked for |

It never holds params, tool arguments, results, tokens or content. The JSON answer is read from a clone after the
response is sent; a streamed answer is never read (its `blob8` is `""`).

What clients were refused over the last week:

```sql
SELECT blob9 AS client, blob7 AS credential, blob4 AS method, blob5 AS status, blob8 AS detail, blob10 AS protocol,
  SUM(_sample_interval) AS messages, COUNT(DISTINCT index1) AS tenants
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '7' DAY AND blob1 = 'mcp_request' AND (double12 >= 400 OR blob8 != '')
GROUP BY client, credential, method, status, detail, protocol
ORDER BY messages DESC LIMIT 50
```

What new accounts did after connecting, by tenant:

```sql
SELECT index1 AS tenant, blob9 AS client, blob6 AS tool, blob8 AS detail, SUM(_sample_interval) AS calls
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '7' DAY AND blob1 = 'mcp_request' AND blob4 = 'tools/call'
GROUP BY tenant, client, tool, detail ORDER BY tenant, calls DESC LIMIT 200
```

## Get started onboarding

The console batches up to 20 events per `POST /v2/onboarding/events`. The Worker writes one `onboarding_event`
point per event to `camelrun_runs_prod` (`worker/src/onboarding-analytics.ts`). The current flow is `get_started_v2`.

| Column | `onboarding_event` |
| --- | --- |
| `index1`, `blob2` | tenant ID from authentication |
| `blob3` | member account ID from authentication, `""` for a personal key |
| `blob4` | visit, a fresh random ID on page load or re-entry after leaving the guide |
| `blob5` | type (`view`, `step_open`, `step_done`, `choice`, `text`, `action`) |
| `blob6` | target ID of the screen, step, question or action |
| `blob7` | option ID, e.g. `home`, `curl` or an error code, else `""` |
| `blob9` | flow ID |
| `double1` | ms from tenant creation to receipt of the batch on the server, `-1` if unknown |
| `double12` | numeric value (answer length or message ordinal), rounded and clamped to 0–1,000,000, default 0 |
| `double13` | client ms since the visit's first event, clamped to 0–7 days, default 0 |
| `double14` | progress at the event, `-1` if unknown. In v2, 0 viewed, 1 chose a path, 2 agent exists, 3 first job completed |

Use fixed IDs only. Flow, target and option allow lowercase ASCII letters, digits and underscores. Flow and
target start with a letter, option with a letter or digit. Never use a prompt, answer, name, email address,
key, snippet or error message as an ID. A single lowercase word can still match the pattern. For a new flow,
pass its ID to `trackOnboarding` and `setOnboardingProgress` in `console/web/lib/onboarding-events.ts`. Send
one `view` per screen, a `choice` with the question and option IDs for a pick, and only the length for text.

The entry view (`get_started`) records `home`, `start` or `start_code`. Screens are `first`, `where`,
`handoff`, `website`, `suggestions`, `demo`, `code` and `setup_done`. Steps opened are `connect`, `prompt`,
`website`, `suggestions`, `demo`, `key` and `code`. Tool IDs use underscores, e.g. `claude_code`.

The shell reports `step_done` once per browser, account scope and flow, including on other console pages.
It skips established accounts. `path_chosen` records `load` or `live`. `agent_arrived` and `first_job`
record the origin when known. Only a successful attributed run on a user-built session counts for `first_job`.
Blocked storage remembers reports until reload. Failed batches are lost. Changing teams stops recording.

`first_api_key_run` remains an independent Worker signal, once per account when the first request with a
personal API key or agent token passes authorization, before run validation. It excludes the console sign-in
key and Hosted MCP. `index1`/`blob2` identify the tenant, `blob3` is `credential:api_key` or
`credential:agent_token` and `double1` is ms since creation (`-1` if unknown).

Each query counts observed tenants once per group. Only event totals use `sum(_sample_interval)`.
Check `max_sample_interval` in every result. Above 1, sampling can hide a sign-up, step or outcome.
Even a value of 1 cannot rule out tenants whose points were all dropped.
Analytics Engine allows one subquery level and requires both branches of if() to share a type (write 0.0 beside a Double).
Analytics Engine accepts only one subquery level. Keep tenant aggregates in the inner query and
compute cohort eligibility and the number of distinct run days in the outer query.

### Get started v2 funnel (30d)

Count tenants whose first dated v2 event in the window was within seven days of sign-up. Milestones can
arrive from other console pages. Drops use the preceding progress level. A skip can overlap any stage.

```sql
SELECT count() AS tenants, countIf(viewed = 1) AS viewed,
  countIf(reached >= 1) AS chose_path, countIf(reached >= 2) AS agent_arrived,
  countIf(reached >= 3) AS first_job, countIf(did_skip = 1) AS skipped,
  if(count() > 0, 100.0 * countIf(reached < 1) / count(), 0.0) AS drop_before_path_pct,
  if(countIf(reached >= 1) > 0, 100.0 * countIf(reached = 1) / countIf(reached >= 1), 0.0) AS drop_before_agent_pct,
  if(countIf(reached >= 2) > 0, 100.0 * countIf(reached = 2) / countIf(reached >= 2), 0.0) AS drop_before_job_pct,
  max(w) AS max_sample_interval
FROM (
  SELECT index1, max(_sample_interval) AS w, max(double14) AS reached,
    max(if(blob5 = 'view' AND blob6 = 'get_started', 1, 0)) AS viewed,
    max(if(blob5 = 'action' AND blob6 = 'skip', 1, 0)) AS did_skip,
    min(if(double1 >= 0, double1, 604800000.0)) AS first_ms
  FROM camelrun_runs_prod
  WHERE timestamp >= NOW() - INTERVAL '30' DAY
    AND blob1 = 'onboarding_event' AND blob9 = 'get_started_v2'
  GROUP BY index1
  HAVING first_ms < 604800000 AND reached >= 0
)
LIMIT 1
```

### Get started v2 screens and steps (30d)

Count each tenant once per screen, step or milestone and option. A tenant can open several steps.
The `step_done` IDs describe progress across paths, so they differ from the `step_open` IDs.

```sql
SELECT event_type, target_id, option_id, count() AS tenants, max(w) AS max_sample_interval
FROM (
  SELECT index1, blob5 AS event_type, blob6 AS target_id, blob7 AS option_id, max(_sample_interval) AS w
  FROM camelrun_runs_prod
  WHERE timestamp >= NOW() - INTERVAL '30' DAY
    AND blob1 = 'onboarding_event' AND blob9 = 'get_started_v2'
    AND blob5 IN ('view', 'step_open', 'step_done')
  GROUP BY index1, event_type, target_id, option_id
)
GROUP BY event_type, target_id, option_id ORDER BY event_type, tenants DESC LIMIT 100
```

### Get started v2 actions and choices (30d)

Count tenants and total events by option. Split suggestion picks by position. A `leave` can follow success.

```sql
SELECT event_type, target_id, option_id, position_id, count() AS tenants,
  sum(event_count) AS events, max(w) AS max_sample_interval
FROM (
  SELECT index1, blob5 AS event_type, blob6 AS target_id, blob7 AS option_id,
    if(blob6 = 'suggestion_picked', double12, 0.0) AS position_id,
    sum(_sample_interval) AS event_count, max(_sample_interval) AS w
  FROM camelrun_runs_prod
  WHERE timestamp >= NOW() - INTERVAL '30' DAY
    AND blob1 = 'onboarding_event' AND blob9 = 'get_started_v2'
    AND blob5 IN ('action', 'choice', 'text')
  GROUP BY index1, event_type, target_id, option_id, position_id
)
GROUP BY event_type, target_id, option_id, position_id ORDER BY tenants DESC, events DESC LIMIT 100
```

### Minutes from sign-up to Get started v2 milestones (30d)

Use the earliest observed completion per tenant and milestone across browsers. Each tenant has weight one.
A milestone first observed on load may include time away from the console.

```sql
SELECT milestone, count() AS tenants, quantileExactWeighted(0.5)(minutes, unit_weight) AS p50_minutes,
  quantileExactWeighted(0.9)(minutes, unit_weight) AS p90_minutes, max(w) AS max_sample_interval
FROM (
  SELECT index1, blob6 AS milestone, min(double1 / 60000) AS minutes,
    toUInt32(1) AS unit_weight, max(_sample_interval) AS w
  FROM camelrun_runs_prod
  WHERE timestamp >= NOW() - INTERVAL '30' DAY AND double1 >= 0
    AND blob1 = 'onboarding_event' AND blob9 = 'get_started_v2' AND blob5 = 'step_done'
    AND blob6 IN ('path_chosen', 'agent_arrived', 'first_job')
  GROUP BY index1, milestone
)
GROUP BY milestone ORDER BY milestone LIMIT 3
```

### Conversion by UTC sign-up day (30d)

Both conversion queries start with `account_signed_up` points in the last 30 days, regardless of flow or
console use. They use the first observed event of each kind for a new tenant. Times are UTC receipt times
to the second. Windows include sign-up and exclude the exact 24-hour or seven-day boundary. Each percentage
uses tenants old enough for the full window. Ignore the seven-day percentage when `tenants_7d` is zero.
The last eligible day can be partial. Token issuance includes refresh grants. MCP counts any `tools/call`
request, including unsuccessful calls. Helper runs (site reader, sentence writer and demo guide) count as
completed runs. The in-flow `first_job` milestone is the stricter v2 signal.

Seven elapsed days can touch eight UTC dates. Taking the UTC day number modulo eight (`bitAnd` with 7)
gives each of those dates a different slot. For each new tenant retain the earliest completion in each
slot and count only slots inside the window. Later dates cannot displace earlier completions. The sentinel
4102444800 is 2100-01-01 UTC. This assumes tenant activity starts at sign-up.

```sql
SELECT formatDateTime(toDateTime(signup_s), '%Y-%m-%d', 'Etc/UTC') AS cohort,
  count() AS tenants_24h,
  100.0 * countIf(ran_s >= signup_s AND ran_s < signup_s + 86400) / count() AS completed_24h_pct,
  100.0 * countIf(token_s >= signup_s AND token_s < signup_s + 86400) / count() AS oauth_24h_pct,
  100.0 * countIf(call_s >= signup_s AND call_s < signup_s + 86400) / count() AS mcp_call_24h_pct,
  countIf(signup_s + 604800 <= toUnixTimestamp(now())) AS tenants_7d,
  if(countIf(signup_s + 604800 <= toUnixTimestamp(now())) > 0,
    100.0 * countIf(signup_s + 604800 <= toUnixTimestamp(now()) AND (
      if(d0 >= signup_s AND d0 < signup_s + 604800, 1, 0) +
      if(d1 >= signup_s AND d1 < signup_s + 604800, 1, 0) +
      if(d2 >= signup_s AND d2 < signup_s + 604800, 1, 0) +
      if(d3 >= signup_s AND d3 < signup_s + 604800, 1, 0) +
      if(d4 >= signup_s AND d4 < signup_s + 604800, 1, 0) +
      if(d5 >= signup_s AND d5 < signup_s + 604800, 1, 0) +
      if(d6 >= signup_s AND d6 < signup_s + 604800, 1, 0) +
      if(d7 >= signup_s AND d7 < signup_s + 604800, 1, 0)
    ) >= 2) / countIf(signup_s + 604800 <= toUnixTimestamp(now())), 0.0) AS two_run_days_7d_pct,
  max(w) AS max_sample_interval
FROM (
  SELECT index1, max(_sample_interval) AS w,
    min(if(blob1 = 'account_signed_up', toUnixTimestamp(timestamp), 4102444800)) AS signup_s,
    min(if(blob1 = 'run_completed', toUnixTimestamp(timestamp), 4102444800)) AS ran_s,
    min(if(blob1 = 'oauth_token_issued', toUnixTimestamp(timestamp), 4102444800)) AS token_s,
    min(if(blob1 = 'mcp_request', toUnixTimestamp(timestamp), 4102444800)) AS call_s,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 0, toUnixTimestamp(timestamp), 4102444800)) AS d0,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 1, toUnixTimestamp(timestamp), 4102444800)) AS d1,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 2, toUnixTimestamp(timestamp), 4102444800)) AS d2,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 3, toUnixTimestamp(timestamp), 4102444800)) AS d3,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 4, toUnixTimestamp(timestamp), 4102444800)) AS d4,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 5, toUnixTimestamp(timestamp), 4102444800)) AS d5,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 6, toUnixTimestamp(timestamp), 4102444800)) AS d6,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 7, toUnixTimestamp(timestamp), 4102444800)) AS d7
  FROM camelrun_runs_prod
  WHERE timestamp >= NOW() - INTERVAL '30' DAY AND index1 != ''
    AND (blob1 IN ('account_signed_up', 'run_completed', 'oauth_token_issued')
      OR (blob1 = 'mcp_request' AND blob4 = 'tools/call'))
  GROUP BY index1
  HAVING signup_s + 86400 <= toUnixTimestamp(now())
)
GROUP BY cohort ORDER BY cohort LIMIT 32
```

### Conversion before and after a UTC sign-up cutoff (30d)

Replace the single example timestamp with the UTC rollout time. Sign-ups at the cutoff belong to `after`.
The same maturity and sampling caveats apply to both groups.

```sql
SELECT if(signup_s < toUnixTimestamp(toDateTime('2026-12-18 00:00:00', 'Etc/UTC')), 'before', 'after') AS cohort,
  count() AS tenants_24h,
  100.0 * countIf(ran_s >= signup_s AND ran_s < signup_s + 86400) / count() AS completed_24h_pct,
  100.0 * countIf(token_s >= signup_s AND token_s < signup_s + 86400) / count() AS oauth_24h_pct,
  100.0 * countIf(call_s >= signup_s AND call_s < signup_s + 86400) / count() AS mcp_call_24h_pct,
  countIf(signup_s + 604800 <= toUnixTimestamp(now())) AS tenants_7d,
  if(countIf(signup_s + 604800 <= toUnixTimestamp(now())) > 0,
    100.0 * countIf(signup_s + 604800 <= toUnixTimestamp(now()) AND (
      if(d0 >= signup_s AND d0 < signup_s + 604800, 1, 0) +
      if(d1 >= signup_s AND d1 < signup_s + 604800, 1, 0) +
      if(d2 >= signup_s AND d2 < signup_s + 604800, 1, 0) +
      if(d3 >= signup_s AND d3 < signup_s + 604800, 1, 0) +
      if(d4 >= signup_s AND d4 < signup_s + 604800, 1, 0) +
      if(d5 >= signup_s AND d5 < signup_s + 604800, 1, 0) +
      if(d6 >= signup_s AND d6 < signup_s + 604800, 1, 0) +
      if(d7 >= signup_s AND d7 < signup_s + 604800, 1, 0)
    ) >= 2) / countIf(signup_s + 604800 <= toUnixTimestamp(now())), 0.0) AS two_run_days_7d_pct,
  max(w) AS max_sample_interval
FROM (
  SELECT index1, max(_sample_interval) AS w,
    min(if(blob1 = 'account_signed_up', toUnixTimestamp(timestamp), 4102444800)) AS signup_s,
    min(if(blob1 = 'run_completed', toUnixTimestamp(timestamp), 4102444800)) AS ran_s,
    min(if(blob1 = 'oauth_token_issued', toUnixTimestamp(timestamp), 4102444800)) AS token_s,
    min(if(blob1 = 'mcp_request', toUnixTimestamp(timestamp), 4102444800)) AS call_s,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 0, toUnixTimestamp(timestamp), 4102444800)) AS d0,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 1, toUnixTimestamp(timestamp), 4102444800)) AS d1,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 2, toUnixTimestamp(timestamp), 4102444800)) AS d2,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 3, toUnixTimestamp(timestamp), 4102444800)) AS d3,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 4, toUnixTimestamp(timestamp), 4102444800)) AS d4,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 5, toUnixTimestamp(timestamp), 4102444800)) AS d5,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 6, toUnixTimestamp(timestamp), 4102444800)) AS d6,
    min(if(blob1 = 'run_completed' AND bitAnd(intDiv(toUnixTimestamp(timestamp), 86400), 7) = 7, toUnixTimestamp(timestamp), 4102444800)) AS d7
  FROM camelrun_runs_prod
  WHERE timestamp >= NOW() - INTERVAL '30' DAY AND index1 != ''
    AND (blob1 IN ('account_signed_up', 'run_completed', 'oauth_token_issued')
      OR (blob1 = 'mcp_request' AND blob4 = 'tools/call'))
  GROUP BY index1
  HAVING signup_s + 86400 <= toUnixTimestamp(now())
)
GROUP BY cohort ORDER BY cohort LIMIT 32
```

## Vendor facade requests

Every request to the Claude Managed Agents facade (`/anthropic`) and the OpenAI Agents facade (`/openai/v1`) writes
one `compat_request` point to `camelrun_runs_prod` (`worker/src/compat/request-analytics.ts`), so we can see which
vendor routes customers call, which fail, and what they ask for that camelRun does not support:

| Column | `compat_request` |
| --- | --- |
| `index1`, `blob2` | tenant whose key the facade verified; `""` without one. A 404 or not-supported answer (which needs no key) verifies a `cr_live_` key after the response, in `waitUntil`, so it still names the tenant that asked |
| `blob3` | vendor: `anthropic` or `openai` |
| `blob4` | method |
| `blob5`, `double12` | HTTP status (text, number) |
| `blob6` | the route **template** Hono matched (`/v1/sessions/:id/events`). A request no route matched is `unmatched:` and its path with every segment that is not a plain lowercase word (or `v1`) replaced by `:id` |
| `blob7` | error code on a 4xx/5xx: `not_supported` (either vendor), `route_not_found` (no route matched), a camelRun code (`monthly_cap_exceeded`), else the vendor's error code or type (`invalid_api_key`, `not_found_error`) |
| `blob8` | for `not_supported`, what was not supported, with ids, numbers and quoted values replaced (`'*'`, `N`) except quoted lowercase words (`'document'`) |
| `double1` | ms to the response's headers (a stream's first byte, not its end) |

It never holds a body, a header, a query string, a raw path or content. The `console.log` "anthropic compat request"
line is unchanged.

A Managed Agents import **dry run** (`POST /anthropic/v1/_camelrun/import`, `dry_run: true`) also writes what it found
not ready, one `compat_import_gap` point per kind (at most 24): `blob3` = `anthropic`, `blob6` = `item:<kind>`
(`item:file`, `item:vault`, `item:environment`, ...), `tool:<kind>` (`tool:skill`, `tool:mcp_server`, ...) or
`model:<Anthropic model>`, `blob5` = `needs_action` or `dropped`, `double12` = how many.

Top unsupported or unmatched routes by tenant count over 30 days (the demand signal for the facades):

```sql
SELECT blob3 AS vendor, blob4 AS method, blob6 AS route, blob7 AS code, blob8 AS reason,
  COUNT(DISTINCT index1) AS tenants, SUM(_sample_interval) AS requests
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '30' DAY AND blob1 = 'compat_request'
  AND (blob7 IN ('not_supported', 'route_not_found') OR blob5 = '404') AND index1 != ''
GROUP BY vendor, method, route, code, reason
ORDER BY tenants DESC, requests DESC LIMIT 50
```

`404` also catches routes that matched but named a missing object (`not_found_error`); add
`AND blob7 != 'not_found_error'` (Anthropic) `AND blob7 != 'not_found'` (OpenAI) to keep only missing routes. Drop
`AND index1 != ''` to include callers without a valid key.

Facade traffic, errors and latency by route over the last day:

```sql
SELECT blob3 AS vendor, blob4 AS method, blob6 AS route, SUM(_sample_interval) AS requests,
  SUM(IF(double12 >= 400, _sample_interval, 0)) AS errors,
  quantileExactWeighted(0.5)(double1, _sample_interval) AS p50_ms, quantileExactWeighted(0.95)(double1, _sample_interval) AS p95_ms
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '1' DAY AND blob1 = 'compat_request'
GROUP BY vendor, method, route ORDER BY requests DESC LIMIT 50
```

What import dry runs found not ready, by tenant count over 30 days:

```sql
SELECT blob6 AS gap, blob5 AS status, COUNT(DISTINCT index1) AS tenants, SUM(_sample_interval * double12) AS items
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '30' DAY AND blob1 = 'compat_import_gap'
GROUP BY gap, status ORDER BY tenants DESC, items DESC LIMIT 50
```

## Workers Logs volume and sampling

`camelrun-v2-prod` keeps logs for 10% of invocations, with invocation logs off (`0b4c2f592`, 2026-12-01). That change
went in with the fix for AgentDO's 250 ms idle-compaction/dream error loop. The ingress keeps 100%, invocation logs
on. Measured on 2026-12-02 with the Workers Observability query API (event counts per 24 h to 18:00 UTC; sizes are
whole stored events, body and attributes, which is what ingestion bills):

| | events/day | avg event | GB/month |
|---|---|---|---|
| prod, 2026-11-26/27 (before the loop) | 33k | 0.9 KB | 0.9 |
| prod, 2026-11-29/30 (the loop) | 4.5M, of which 4.3M invocation events | about 2 KB | about 260 |
| prod, 2026-12-01/02 (10%, no invocation logs) | 54k to 66k | 0.9 KB | about 1.7 |
| prod at 100%, invocation logs off (estimate: today's logs times 10) | 450k | 0.9 KB | about 12 |
| prod at 100% with invocation logs (plus 0.6M to 0.8M invocations/day) | about 1.2M | | about 55 |
| ingress, 100% (86% of it `GET /healthz`) | 50k | 2.2 KB | about 3.4 |
| whole account, 2026-11-30 (camel-bots and chiridion dominate) | 38M | | about 1,000 |
| whole account, 2026-12-01/02 | 1.1M | | about 30 |

Pricing from 2026-12-01 (`https://developers.cloudflare.com/observability/pricing/`): Paid includes 50 GB of
ingestion and 10 GB-month of storage per billing cycle, per account and shared by Workers Logs, traces, Containers
logs and the other products, then $0.25 per GB and $0.10 per GB-month. At the loop's rate prod alone would have cost
about $50 a month in ingestion; the whole account on 2026-11-30 about $250. Today the account is about 30 GB a month,
inside the allowance.

The loop is fixed. Prod at 100% with invocation logs off would add about 11 GB a month: still inside the 50 GB, but
it leaves little headroom in an allowance the busier camel-bots Workers share. So the sampling stays, and the signals
that cannot be lost no longer depend on it: see "Critical signals do not depend on log sampling" above. A Tail Worker
(billed by CPU, receives every invocation) would also do that, but it needs another deploy and the same alert channel.
`Idle alarm compaction errored` was still about 120k lines/day (unsampled equivalent) on 2026-12-02, from objects
still on the code before the loop fix (deferred updates, up to 24 h).

## Refusals and queue waits

The read-only ops MCP tool `admission_events` calls `GET /v2/admin/ops/admission-events`.
The default report uses Analytics Engine for seven days. Set `days` from 1 to 90 and optionally filter
by `kind`. Without the analytics token it returns `available: false`. Each row includes tenant ID,
registry name, tenant kind, event kind and count. WAE weights counts and p90 waits by sampling interval.
The `admission_event` point uses blob5 for kind, blob6 for origin, blob7 for code, blob8 for an allowlisted
detail, double1 for wait milliseconds and doubles 12 and 13 for limit and observed value.

Pass `tenantId` for a live read of one tenant. `source=live` with no ID reads the registry at concurrency
10 and lists failed tenant IDs separately. Live reads use the same best-effort records as `GET /v2/admission-events/summary`.
The tenant rate limiter and queue producers still need to connect to the recorder after transaction commit.
Queue entries and departures are separate events. Wait measurements include expired runs.

TenantDO retains 30 days for billing reviews and at most 50,000 visible rows. At about 140 bytes per row,
that is about 7 MiB, under 0.1% of a 10 GiB SQLite database. The count bound protects against sustained
429 retries. Every 128th insert prunes stale rows in bounded batches. Idle objects can retain expired
rows on disk until writes resume. The API applies both bounds on every read.
