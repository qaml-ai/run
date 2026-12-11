### Hosted welcome email for new verified signups

New verified user accounts on hosted camelRun now receive one welcome email from Miguel after verification (`OAuth` at account creation, and password signups once their email address is verified). A durable atomic claim on `console_accounts.welcome_email_at` prevents duplicate sends across repeat logins or concurrent retries and excludes existing accounts.

Config changes: `WELCOME_EMAIL_ENABLED` (`"true"` on `v2/worker/wrangler.production.jsonc`; unset by default for self-hosters), and `miguel@mail.camelai.com` in `EMAIL` `allowed_sender_addresses` on `v2/worker/wrangler.production.jsonc` and `v2/worker/wrangler.production-tenant.jsonc`.
