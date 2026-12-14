### Claimable agent preview experiment

A signed first-party invite lets a headless SDK redeem once and see a metered synthetic reply before any browser visit.
The local onboarding fixture accepts follow-ups and saves only the template
after console sign-in. The experiment uses simulated replies and leaves signup conversion tracking unchanged.
Repeated activation and claim attempts exercise a mocked Turnstile step-up. Routine visits load no widget.
The fixture checks provider usage against the reservation and exercises campaign shutdown and recovery.
See `docs/design/claimable-previews.md`, `docs/operations/claimable-preview-launch.md` and `v2/docs/SIGNUP_ABUSE.md`.

Config changes: `PREVIEW_ENABLED`, `PREVIEW_DO`, `PREVIEW_CAMPAIGN`, `PREVIEW_PARTNER_SECRET`,
`PREVIEW_INVITE_PUBLIC_KEY`, `PREVIEW_IP_SECRET`, `PREVIEW_FIXTURE_PUBLIC_KEY` and `PREVIEW_LIMITS` are test-only. No deployment needs any of them.
