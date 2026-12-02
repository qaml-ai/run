### Media caps and settlement: first-party hard caps apply to media, paid images are always billed, voice refunds lower monthly spend

Fixes #1442.

- `POST /v2/transcriptions`, `POST /v2/speech` and `POST /v2/images` skipped every funding check for the configured
  first-party reserve tenants, so a reserve tenant at its hard monthly cap could still pay the provider. The check now
  runs for them too: no balance check, but `402 monthly_cap_exceeded` at a hard cap, before the provider is called.
- `POST /v2/images` charged an image only after it was stored in R2. A failed download, check or R2 write after the
  provider answered left the provider's charge unbilled. The charge now settles as soon as the provider reports usage.
  A retry is a new, separately billed generation; the issue's idempotent replay was not built, by choice (simplest fix).
- A shorter final ElevenLabs duration credited the difference as a plain grant, so the original estimate stayed in
  month-to-date spend and could block a prepaid tenant at its cap. The correction is now one TenantDO transaction
  (`correctUsageCharge`): one credit against the original charge, never more than it, and the same amount taken off
  that charge's UTC day, model and agent in usage. During the deploy's Durable Object skew, a refund that reaches an
  older TenantDO fails and retries on the call's alarm; one already granted by the older release is not credited again.
