### A guide to deploying camelRun into your own Cloudflare account

`docs/operations/deploy-your-own-cloudflare.md` goes from an empty Cloudflare account to a working deployment: the
resources to create, example configs for the four Workers (`v2/*/wrangler.example.jsonc`), every secret with how to
create it, the deploy order, the first operator tenant, a smoke test, costs, upgrades and the error codes a missing
setting gives. `docs/operations/self-host.md` now covers only running without Cloudflare's products.

camelAI's own hostnames, staff domains and a development vault value are no longer built in:

- **Hostnames** are the setting `PUBLIC_HOSTNAMES` (comma-separated, the first primary). The ingress answers only on
  them and refuses every request with `public_hostnames_not_configured` when it is unset. OAuth resource aliases,
  scan login and the hosted MCP docs follow it.
- **`/ops` staff domains** are the setting `OPS_ALLOWED_EMAIL_DOMAINS` on the ingress, and the API Worker's
  `OPS_INTERNAL_DOMAINS` has no default. Unset, nobody is admitted or counted as staff by email domain.
- **`VAULT_SECRET`** is required: without it, sealing and unsealing fail with `vault_secret_missing` instead of using
  a fixed development value. Tests and local development opt into that value with `ALLOW_DEV_VAULT_SECRET=1`, which
  production runtimes ignore.

**Config changes:**
- New `PUBLIC_HOSTNAMES` var on the API Worker, the ingress and `scan-login-edge` (production:
  `run.camelai.com,agents.camelai.dev`). Required on the ingress.
- New `OPS_ALLOWED_EMAIL_DOMAINS` var on the ingress (production: `camelai.com,qaml.ai`).
- `OPS_INTERNAL_DOMAINS` has no default (production, pilot and staging set `camelai.com,qaml.ai`).
- `VAULT_SECRET` must be set as a secret on every deployed Worker config; `check:config` fails when it is a var, or
  when `ALLOW_DEV_VAULT_SECRET` is set, on a production runtime.
- `v2/config/settings.json` lists every setting, secret and binding the Workers read; `v2/tests/config-docs.test.ts`
  fails when the code, the wrangler configs or the guide drift from it.
