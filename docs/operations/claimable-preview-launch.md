# Claimable preview launch review

**Hold launch.** Only the local onboarding Worker registers the adapter. A production runtime rejects
the fixture even with its settings present. No live partner verifier, provider, event producer, WAF
rule or deployment switch is installed. The following is a proposal for review.

## Evidence to collect before staging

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
| Daily reserved / approved budget, measured vs reserved, inflight vs cap | Alert at 80% reserved. At 100% refuse further turns. Stop on any cap breach, unreserved call, duplicate charge or model mismatch. |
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
