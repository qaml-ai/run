# Agent-first onboarding with one-time invites

**Local prototype only.** The onboarding harness supplies the only SQLite binding, accepted receipts and responder.
Only the onboarding Worker entry installs the preview adapter. Its runtime guard also refuses production settings. No live Freebuff verifier, provider, deployment configuration,
tenant provisioning or postback is connected. The browser labels simulated output. A real reply remains a launch gate.

See the [launch review and disabled edge rules](../operations/claimable-preview-launch.md) for remaining gates.

## Try it

From `v2/` with the usual dependencies installed, run the following.

```sh
# First-party API and SDK proof without Chromium or partner credentials
NODE_ENV=test WRANGLER_SEND_METRICS=false XDG_CONFIG_HOME=/tmp/xdg WRANGLER_LOG_PATH=.wrangler/logs \
  node --experimental-strip-types --test --test-name-pattern="first-party|headless" tests/onboarding-previews.test.ts
# Full readiness check including all three browser journeys
CHROMIUM_PATH=/usr/bin/chromium npm run test:preview-staging
```

The second command tests the invite path plus two optional partner journeys, one routine and one with a
mocked expired challenge and a successful retry. It intercepts every page request and uses the local ingress and
Worker. It opens the one-use link, sees an order update, asks which order, clicks **Keep this agent**, substitutes
the onboarding Google flow for the sign-in screen and checks navigation to the created agent. The harness stubs
console SPA assets. It does not test a live Google prompt, a rendered agent dashboard or a Freebuff surface.

## First-party path

Following [Claimable Neon](https://neon.com/claimable-neon) and its
[implementation](https://github.com/neondatabase/claimable-neon), the integration uses a revocable,
resource-scoped credential before the human gets a separate handoff. The preview adapter checks each
call. An invite link cannot open until a successful SDK/API reply exists. The integration holds the
fragment privately until that point. The limits below are specific to this experiment.

1. A trusted issuer signs a random invite ID, campaign and original variant for one hour with
   `preview:redeem` scope. Give the invite privately to the integration. Never paste it into chat,
   a command line, a URL, telemetry or a model context. The local issuer generates a fresh key pair.
   Future docs or CLI entry points can use the same admission policy. Visiting a page grants nothing.
2. Send an empty POST to `/v2/previews/redeem` with the invite as the bearer. Trusted ingress
   supplies the IP. The Worker checks the attempt window, signature, type, issuer, audience, age,
   expiry, scope, campaign and source. The campaign object serializes the one-time ID with cohort
   and IP admission. Rotating IPs cannot restore an invite. Shared NAT users can wait for a slot
   while their invite remains valid. No browser, widget, partner or account is needed.
3. Use the response's scoped `apiKey` and session `id` in memory for the Managed Agents SDK below.
   Redemption starts the fixed active window. A useful first reply must be visible in the SDK history
   and the meter before opening a browser. Return the private `launchUrl` only to the invite holder
   via trusted UI. Whoever opens that one-use fragment can see this temporary synthetic conversation.
   Redacted logs and an isolated handoff are essential. Losing the response requires operator review.
4. Opening the link neither repeats a successful smoke turn nor resets admission, clock or budget.
   **Keep this agent** signs the human in to save the fixed template only. No transcript, preview
   credit or credential moves to the workspace. Normal signup protections and entitlements apply.

## Optional partner path and shared session behavior

1. Console signup normally creates a tenant, enforces signup protections and handles starter credit.
   The preview never invokes these paths. A server with the dedicated synthetic partner secret posts a proof
   to `/v2/previews/issue`. The injected verifier interface returns a trusted accepted run, campaign and variant.
   The test issuer signs a two-minute ES256 acceptance with an ephemeral key. The Worker checks the
   configured public key, issuer, audience, type, age, expiry, partner and acceptance before issuance.
   Re-signing a run cannot refresh its ticket. This synthetic format makes no assumption about Freebuff. Neither a click ID, UTM, a run ID nor a
   conversion can open an allowance. The only partner fixture is Freebuff. Leave its secret and verification key absent for the invite pilot.
2. One SQLite Durable Object per campaign reserves a pending record keyed by a digest of partner, campaign
   and accepted run. Replay, including a changed variant, is refused and cannot recover a secret or reset usage.
   The server gets an inactive scoped integration credential and a browser launch link. Keep the former in
   trusted integration storage. Deliver the latter directly to the visitor outside any model transcript.
   The issue response includes the last activation time (`ticketExpires`) and the absolute cutoff
   (`hardExpires`), in Unix milliseconds. Both are fixed at issuance. Treat the one-time fragment as
   sensitive until exchanged. Never log response bodies or link destinations.
3. The page removes the fragment and exchanges it with a same-origin POST. Public ingress strips internal
   headers and attaches the platform client IP. The campaign object atomically limits activations by keyed
   IP digest over ten minutes and consumes the ticket. It stores no raw IP. The partner server IP is irrelevant.
   Only now can either the partner integration or the HttpOnly, Secure, SameSite=Strict browser cookie run a turn.
   Repeated activation or claim attempts trigger a Turnstile step-up. The referral itself never triggers one.
   See `v2/docs/SIGNUP_ABUSE.md` for the fixture thresholds and optional WAF rollout.
   The first successful exchange atomically consumes the ticket and sets the browser and integration
   deadline to activation time plus the shorter of the original and current active windows, capped at
   `hardExpires`. This starts the active clock for partner tickets only. Retry, sign-in, refresh, claim
   and API calls cannot renew the acceptance, reset the allowance or extend this deadline.
   One active browser preview per origin is supported. The user can refresh in that browser.
4. The usual Managed Agents facade requires a tenant key. Only a preview-prefixed bearer or x-api-key on
   GET and POST `/anthropic/v1/sessions/{id}/events` can use the adapter. It supports the SDK's single text
   message and bounded history list, without streaming, tools, files, environment creation or model choice.
   The server supplies the session ID. The browser uses the same ledger and automatically sends the smoke
   request for an empty session. Routine visits need no CLI, key copy, sign-in, card or CAPTCHA.
5. A fixed template and isolated transcript are the responder's entire context. Before starting, a synchronous
   transaction checks the session and campaign budgets, run count, one in-flight turn per session and campaign
   concurrency. It reserves the entire output at UTC admission day prices. A failed or timed-out call consumes
   the reservation and does not append history. A timeout retains the slot until the provider settles.
   Missing usage, an unexpected model or a byte-count mismatch cannot produce a successful reply.
   Each day records admitted turns and the full reserved amount separately from verified turns and
   measured synthetic cost. Unused output capacity never becomes a new allowance. An identical retry replays the outcome, with 409 while busy.
   Provide a new Idempotency-Key to intentionally repeat a prompt. Without one, the text digest identifies the
   turn. The browser supplies a request ID for each new follow-up. An alarm erases credentials, attempts and
   history on expiry. Reads and writes independently check expiry. Replay tombstones and milestones remain.
6. Keep uses existing console sign-in with fixed `next=/console/preview` and a non-secret pending session ID
   in sessionStorage. After sign-in it uses the active workspace or offers a team choice. Console CSRF checks,
   the current session, matching tenant ID, agent:admin and the one-time browser capability are required.
   Claim locks to that tenant and erases preview access and messages before create-only `upsertKeyedAgent`.
   A fresh agent gets only fixed instructions, model and empty tool lists. Only its ID returns. Normal authorized
   keyed-agent access can return a fresh token scoped to agent read, run and input. No preview credit follows
   the user. Existing workspace entitlement and normal new-account rules apply. No run starts at claim.
   If a cross-object write fails ambiguously, the claim stays consumed. Reconcile by tenant and deterministic
   agent key before any repair. Never unlock for another workspace.

## Pilot proposal for approval

No live defaults are set. All limits are required positive bounded integers. Suggested first experiment per
temporary signup is **three total turns** (one smoke reply and two follow-ups), 4,096 input tokens including
history, 512 output tokens, 20 seconds per request, two activations per IP per ten minutes,
and two concurrent turns campaign-wide. Use only `azure/gpt-6-luna`, the onboarding default. No fallback.
The checked-in `v2/worker/src/pi-ai-catalog.generated.ts` lists $0.10/$0.50 per million input/output tokens
for short context. At those assumed rates, three maximum turns cost about $0.002 in model tokens.
For conservative testing, one microdollar per input and output token reserves $0.004608 per full turn.
For the proposed ten-signup cohort, reserve at most $0.015 per signup and $0.15 across the entire
campaign. The same $0.15 daily ceiling applies independently. Neither expiry nor midnight frees a cohort slot. These are
model-only examples. Reprice before any pilot, including hidden reasoning, retries, metering and infrastructure.
The fixture counts UTF-8 bytes as synthetic tokens. A real provider must enforce verified token accounting,
output bounds, cancellation and a hard cost ceiling before enabling traffic. Test fixtures use smaller limits
for boundary cases. Before production also address interrupted busy slots, retention of replay tombstones,
lost handoff recovery, IPv6 rotation, shared NAT and link scanners. Require a trusted edge with no direct bypass.

### Delivery and expiry

For first-party invites, use one hour to redeem and 30 minutes from redemption, including claim.
For optional partner tickets, proposed fixture timings are **60 minutes to open** from issue (`ticketTtlSeconds=3600`) and **30 minutes
to use and claim** from first activation (`ttlSeconds=1800`). A link first opened at minute 54 works until
minute 84. Even a last-second activation ends by minute 90. An unopened ticket is unusable at minute 60.
Both durations must be positive and together must fit within 24 hours. The existing alarm clears access,
ticket and browser digests, retry records and history. A late alarm cannot authorize expired requests.
The fixture clock test advances through these boundaries without real waiting. Actual private delivery
timing and upstream acceptance validity still need confirmation. Honor any shorter vendor deadline before
enabling issuance. Measure delivery lag before choosing live values.

## Attribution and vendor questions

SQLite milestones are unique by preview and event. Cleanup records `expired_before_activation` at the unused
ticket deadline with the original verified variant and preview ID, without the ticket or its digest. Report
that cohort separately from failed runs and unclaimed activated previews. No conversion is sent. The first successful response records `preview_succeeded`.
Successful workspace creation records `claim_completed`. A tested consumer joins trusted successful run
records to the exact tenant and new agent for `first_run_after_claim`. Only a fixture invokes this consumer.
Wire it to durable terminal success records with replay before reporting live conversions. All three use the
original variant. The existing `freebuff-conversions.ts` outbox is specific to verified new-account
`signup_completed`. It stays independent. Existing users can claim, and vendor assessments prove neither
signup nor successful inference.

- What signed server assertion or read-only check proves an accepted run, and how do we verify audience,
  freshness, replay, revocation and key rotation? Which immutable fields identify the acceptance and variant?
- Can Freebuff deliver a one-use fragment privately to the human, outside transcripts, analytics and link
  scanners, with a direct browser visit? Can its trusted adapter hold scoped integration credentials?
  No pause/resume feature is assumed.
- How does a signed click correlate to the accepted run and original variant across login? Which event names,
  deduplication keys, consent requirements, retry windows and sandbox endpoints apply to each milestone?
  Never test acceptance by submitting a conversion.
