### Production config checks: stale pending names, secret sources, kinds

- Config changes, camelRun's own production only (`production` in `v2/config/settings.json`). Self-hosted deploys are
  unchanged.
- Production deploys now fail in these cases:
  - a name marked `pending` that production already has. Promote it to `required: true`;
  - a var held as a secret that the manifest does not record with `deployedAs: "secret"`;
  - a secret held as a plain var.
- Every required or pending production secret declares a `source`, for example `aws:<id>`, `cloudflare-only`,
  `same-as:<worker>` or `unknown`. Every pending name declares an `owner` and a `since` date. `npm run check:config`
  fails without them and lists the `unknown` sources.
- `GEMINI_API_KEY` is now required on `camelrun-v2-prod`. It had been set since 2026-12-01 while still marked pending.
- `/v2/health/deep` reports `config.pending`: every production Worker's pending names with owner, since and age. The
  ops Health tab has a new "Pending config" check, which is `warn` once a pending name is over 3 days old or
  production already has it. The "Worker config" check no longer warns on pending names. It is `bad` only when a
  required name is missing.
- `worker/wrangler.production.jsonc` and `ingress/wrangler.jsonc` list their required secrets in Wrangler's
  `secrets.required`, so a deploy by hand also refuses to ship while one is unset. See
  [Production monitoring](../../v2/docs/MONITORING.md#production-config-and-deploy-gate).
