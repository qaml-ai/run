# Signup abuse controls

New accounts use GitHub or Google by default, with a provider-verified email. Existing password accounts can still sign in. Operators can require, mint and revoke signup invites.

Signup and password sign-in gain shared rate limits and optional Turnstile checks. Password signup rejects disposable email domains. New unpaid accounts have daily run and VM quotas and a storage quota. Clear sustained VM anomalies can suspend access while keeping durable data. Ops shows verification, usage and suspension history and supports restoring access or raising a quota.

Configuration, deferred password verification and human rollout steps are documented in `v2/docs/SIGNUP_ABUSE.md`. Operator actions are documented in `v2/docs/SIGNUP_ABUSE_OPS.md`. Addresses V2-L5.
