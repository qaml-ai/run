### Claimable agent preview experiment

The local onboarding fixture can demonstrate a temporary agent, accept follow-ups and save its template
after console sign-in. The experiment uses simulated replies and leaves signup conversion tracking unchanged.
Repeated activation and claim attempts exercise a mocked Turnstile step-up. Routine visits load no widget.
See `docs/design/claimable-previews.md` and `v2/docs/SIGNUP_ABUSE.md`.

Config changes: `PREVIEW_ENABLED`, `PREVIEW_DO`, `PREVIEW_CAMPAIGN`, `PREVIEW_PARTNER_SECRET`,
`PREVIEW_FIXTURES` and `PREVIEW_LIMITS` are test-only. No deployment needs any of them.
