### Workers: faster first request for idle tenants

`TenantDO` and `SignupGuardDO` now run in their own Worker script (`camelrun-v2-prod-tenant`, ~330 KiB instead of
~4.5 MB), cutting cold first-request latency for idle tenants from 250 ms to 96 ms p50 (p90 474 to 112 ms) and new
tenant first-hit latency from 517 ms to 228 ms p50 (p90 697 to 385 ms). Warm request latency and the API are unchanged.

#### Config changes

- Production deploys `v2/worker/wrangler.production-tenant.jsonc` (`camelrun-v2-prod-tenant`) ahead of
  `camelrun-v2-prod-camelfs` and `camelrun-v2-prod`, with `TENANT_DO` and `SIGNUP_GUARD_DO` bound across scripts. See
  `docs/operations/tenant-do-split-runbook.md`.
