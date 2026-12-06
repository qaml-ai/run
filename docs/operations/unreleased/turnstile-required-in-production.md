### Turnstile keys are required in production

- Config changes: `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET` are now required on the production API and ingress Workers
  (`v2/config/settings.json`). Both have been set since 2026-12-01; a production deploy without either now fails
  instead of warning. Self-hosted deploys are unchanged: the keys stay optional.
