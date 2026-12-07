### Product email

`POST /v2/admin/email/test` sends one message through Cloudflare Email Service and returns the provider's message ID when present.
It requires `X-Admin-Key`.

Config changes: `EMAIL` (`send_email` binding with `allowed_sender_addresses`), `EMAIL_FROM` (sender address),
and `EMAIL_OUTBOX` (test-only).
