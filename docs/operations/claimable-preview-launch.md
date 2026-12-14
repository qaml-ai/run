# Claimable preview launch review

**Hold launch.** Only the local onboarding Worker registers the adapter. A production runtime rejects
the fixture even with its settings present. No live partner verifier, provider, event producer, WAF
rule or deployment switch is installed. The following is a proposal for review.

## Reproduce the free check

Check out the reviewed SHA of draft #1950 (`codex/claimable-previews`). Use Node 24, npm and
a local Chromium executable. Dependency installation needs registry access on a fresh machine.

```sh
cd v2
npm ci --no-audit --no-fund
CHROMIUM_PATH=/usr/bin/chromium npm run test:preview-staging
```

Require exit zero, including both Chromium journeys. This launches loopback workerd with temporary
SQLite state. It checks the manifests, proposed WAF paths, normal signup, signed admission, SDK and
browser runs, the **Keep this agent** redirect, step-up denial and retry, budget races, cancellation
and shutdown. The widget, Siteverify, Google, acceptance and provider are simulated. No live secrets
are needed. Never expose the onboarding wrapper or its test admin routes.

The harness sets `PREVIEW_ENABLED=fixture`, `CAMELFS_BACKEND=http`, `TEAMS_ENABLED=true`,
`PREVIEW_CAMPAIGN=demo` (browser) or `pilot` (API), with live Stripe disabled.
It injects `PREVIEW_DO=FixturePreviewDO`, `PREVIEW_PARTNER_SECRET`, `PREVIEW_FIXTURE_PUBLIC_KEY`
(public JWK), and `PREVIEW_LIMITS` (JSON with the fields below, smaller values for boundary tests).
It supplies local `SIGNUP_GUARD_DO`, `TENANT_DO`, `AGENT_DO`, fake `TURNSTILE_SITE_KEY`,
`TURNSTILE_SECRET` and console OAuth through `tests/helpers/onboarding.ts`.
Only the test issuer holds the ephemeral private key. No fixture setting belongs in a deployment.

## Shortest route to a hosted test

**First input needed** — approval for an isolated non-production hostname and Worker namespace
with a named owner. Neither checked-in candidate is fixture-only. The pilot API
(`worker/wrangler.pilot.jsonc`, `run-v2-pilot.camelai.dev`) and Chiridion staging
(`worker/wrangler.chiridion-staging.jsonc`) both declare Cloudflare storage, queues, containers,
a shared SVG service, `STRIPE_MODE=test`, `CAMELFS_BACKEND=cloudflare` and `preview_urls=false`.
Their deployed entry lacks the adapter and the runtime blocks fixtures. Manifests establish dependencies,
not what is currently provisioned. Do not change the backend to bypass the guard.

Use the pilot layout as a reference for a dedicated ingress and private API from a pinned review SHA.
Before any upload, build a separate restricted entry with no test admin routes, isolated SQLite DO
namespaces and no production bindings or inference egress. Pin the allowed host and configure test
OAuth callbacks and a hostname-bound Turnstile widget for browser verification. Require review of the
binding inventory, access controls and cost before deployment. This target and its switches do not exist yet.
PRs target `next`, which can fast-forward `main` after CI and trigger production Deploy. Neither branch
is an isolated staging channel. Never dispatch Deploy for this check.

## Pilot decision

Proposal only for Freebuff **claimable-v1** (internal label pending confirmed campaign ID).
Admit ten distinct verified accepts total, including unactivated tickets. Use only `azure/gpt-6-luna`,
one smoke reply and two follow-ups, with no fallback. Allow 60 minutes to activate and 30 minutes
after activation, capped at 90 minutes from issuance. Proposed limits in microdollars use conservative
[illustrative token costs](../design/claimable-previews.md). Claim grants no further allowance.

```json
{
  "maxSignups": 10, "runs": 3, "inputTokens": 4096, "outputTokens": 512,
  "runtimeMs": 20000, "perIp": 2, "concurrent": 2,
  "ticketTtlSeconds": 3600, "ttlSeconds": 1800,
  "inputMicrosPerToken": 1, "outputMicrosPerToken": 1,
  "previewMicros": 15000, "dailyMicros": 150000, "campaignMicros": 150000
}
```

| Gate | Go only when |
| --- | --- |
| Free offline | The command above passes. Only the synthetic ledger enforces the $0.15 lifetime model reserve today. |
| Hosted acceptance, inference disabled | Isolation is approved. Freebuff confirms authenticated pre-grant validation, stable variant and private delivery. Verify real host/action, OAuth and revocation. Keep advertiser postbacks disabled. |
| Billable probe | Separately approve one bounded synthetic prompt and its cost. Verify upstream hard limits and reconcile actual usage against the reservation before allowing traffic. |
| Pilot | Explicit production and campaign approval, audited stop drill, independent provider cap, metrics and named operator. Stop on any unreserved call, model mismatch or uncertain settlement. |

## Evidence to collect before launch

- [ ] Confirm a server-side acceptance verifier with the partner. Bind partner, authorized campaign,
  immutable accepted run, original variant, audience, freshness and revocation. Confirm direct, private
  link delivery that keeps the fragment out of transcripts, scanners and analytics. Never use a click,
  signup conversion or Turnstile pass as authorization. Verify duplicate, missing and expired proofs.
- [ ] Restrict the Worker to trusted ingress. Reject direct origin and unapproved hosts. Strip internal
  headers and normalize the platform IP, including IPv6 /64. Preserve console CSRF, account verification,
  OAuth and workspace permissions. Check both an existing member and a new account. Verify that claim
  creates no monetary grant and copies no session history, tools or provider credentials.
- [ ] Verify the widget's hostname allowlist and the two server actions on the intended staging hostname.
  Exercise Siteverify with valid, expired, replayed, wrong-action and wrong-host responses and outages.
  A required check must fail closed. No widget should load on routine visits. Confirm that shared IPs
  do not lock out legitimate claims. The local tests mock both the widget and Siteverify.
- [ ] Obtain explicit pricing and cap approval for the fixed model. Include all billable input, cached
  tokens, reasoning, output, retries, currency rounding and any non-token fees. Require enforceable
  upstream ceilings, a provider idempotency key and a cancellation/reconciliation contract. Disable
  retries, fallback models, external tools and production data access. A post-response check alone
  cannot prevent a provider from overbilling. The local byte counter is only a synthetic tokenizer.
- [ ] Reconcile the durable reservation ledger with the provider's independent usage records. Validate
  simultaneous requests, day rollover, delayed cancellation, worker restart and unresolved reservations.
  Confirm timeouts retain their full reserve. Recover stuck slots only after proving settlement.
  Verify alarms, credential revocation, unused-ticket expiry attribution and one-time claims.
- [ ] Confirm retention periods and approved telemetry. Connect trusted workspace run completions only
  after checking tenant and agent identity. Review the postback contract separately. Report verified
  signup, preview milestones and vendor assessments independently.

## Reviewable edge proposal

[Two disabled rule fragments](preview-rate-limits.example.json) describe the candidate zone-level
`http_ratelimit` rules. Nothing reads this file at deployment. There is no zone ruleset owner in this
repo. Ask the zone owner to inventory existing rules, priorities, skip rules, available quotas and
support for these periods and custom responses. Keep the existing entry point and unrelated rules.
Review and add individual rules by stable `ref` according to
[Cloudflare's rate limiting API guidance](https://developers.cloudflare.com/waf/rate-limiting-rules/create-api/).
The file is a review list, not an API payload to replace a ruleset.

| Exact POST path on run.camelai.com | Candidate response per data center and source IP |
| --- | --- |
| `/v2/previews/browser` | Above 240 requests per 60 seconds, return 429 for 60 seconds |
| `/console/v2/previews/claim` | Above 60 requests per 60 seconds, return 429 for 60 seconds |
| `/v2/previews/issue` | Observe only. Authenticate first, then limit by partner and campaign inside the application. No IP block or challenge on the partner proxy. |

These are high burst thresholds for evaluation. The browser endpoint also handles follow-ups and history.
Do not broaden the match to all console routes, OAuth, signup, SDK paths, or other hosts. Do not inspect
payloads or record query strings, IPs, cookies, authorization headers, tokens or message text. Edge counts
are approximate and local. The campaign object's synchronous reservations enforce the budget.

1. **Staging observation.** Substitute only the approved staging hostname in a separate copy. Keep rules
   disabled. Use exact host, method and path filters in Security Analytics or approved log-only rules
   where available. Disabled rules themselves produce no matches. Run routine traffic, shared NAT bursts,
   concurrent agent handoffs and cancellation fixtures. Compare expected denials with aggregate counts.
2. **Staging enforcement after review.** Apply one scoped rule at a time. Exercise below and above its
   threshold from controlled clients. Confirm the 429 clears, a partner request never gets HTML, ordinary
   signup still works, and challenges do not bypass application limits. If plan capabilities differ,
   stop and revise the proposal. Do not widen the rule.
3. **Production after separate approval.** Start with an approved small cohort, application caps and
   observation only. Observe at least one representative campaign cycle including peak traffic before
   considering either edge rule. Review p99 shared-network peaks and false positives. Require a separate
   decision for enforcement. Disable just the affected rule on confirmed false positives, leaving all
   application limits in place.

## Metrics, stop conditions and recovery

The fixture audit reads SQLite totals for admitted turns, reserved microdollars, verified replies,
measured microdollars and occupied slots. Missing or invalid usage never earns a refund. These counters
are local assertions. The following production monitoring and controls still need implementation and review.

| Monitor | Proposed response |
| --- | --- |
| Cohort usage, lifetime and daily reserved / approved budget, measured vs reserved, inflight vs cap | Alert at 80% reserved. At 100% refuse further turns. Stop on any cap breach, unreserved call, duplicate charge or model mismatch. |
| Missing meter data, failed cancellations, busy slots past the runtime limit, cleanup lag | Hold every unresolved reservation. Pause new admissions if reconciliation or cleanup cannot be proven. |
| Counts by route and status, challenge rate, Siteverify errors, replay denials and p95 latency | Investigate spikes against the observation window. Disable a new edge rule on confirmed legitimate blocks. Never bypass required verification. |
| Accepted runs, unused expirations, successful first replies, claims and first successful workspace runs by original variant | Track first-reply and claim rates with separate denominators. Investigate a drop against comparable traffic before expanding. |

**Local kill switch drill.** Removing `PREVIEW_ENABLED` disables the adapter. The separate fixture-only
`setStopped(true)` control writes a durable stop marker before new issuance, clears outstanding credentials,
history and retry records in one transaction and signals cancellation to in-flight calls. Reopening with
`setStopped(false)` keeps prior grants revoked and the original reservations charged. The onboarding test
exercises a pending ticket, an active cookie, a signed-in claim, an SDK call and a running provider.
Run `node --experimental-strip-types --test --test-name-pattern="stopping the campaign" tests/onboarding-previews.test.ts`
from `v2/` to reproduce. No operator endpoint ships with the Worker.

**Live recovery requirements.** Before a pilot, require an audited operator control for the same transaction.
Deny all four surfaces, stop the private handoff, cancel in-flight work and verify credential revocation. Preserve alarms, budget records and replay tombstones. Confirm
no new reservations and no disruption to tenant SDK calls, normal signup or already claimed agents.
Reconcile any in-flight claim by its locked tenant and deterministic agent key. Restore only after
independent reconciliation and explicit approval. Old capabilities must stay revoked after restart.
