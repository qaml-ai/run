# Operating the agent runtime

> **Partly v1.** Parts of this page describe the v1 runtime (Node, Postgres, ECS, v8-exec), deleted on 2026-11-21. The v2 runtime is described in [Architecture](architecture.md), [Sandbox](sandbox.md) and [Running your own copy](self-host.md).

These pages are for people who run the agent runtime or work on its code: how it is built, configured,
deployed and billed, and what isolates tenants and generated code. To build on the hosted runtime, start
with the [Quickstart](../quickstart.md) and [Concepts](../concepts.md) instead.

- [Architecture](architecture.md): control and data planes, ownership, logs, draining, deploys, turn handoff
- [Release notes](release-notes.md): rollout requirements and incompatible changes
- [Configuration](configuration.md): environment variables, starting a runtime
- [Operations MCP server](ops-mcp.md): `/ops/mcp`, the team's operations endpoint: connecting, who may, the reports, audited transcript reads (`transcript`, `account_agents`) and the abuse-control actions
- [Customer health](customer-health.md): did each customer's agents work: runs, failures by error code, failed tools, boot times and spend per account; the new-customers list, the `ops.customer_attention` alert and the `ops.new_customer` signup and first-API-run alerts
- [Scan login](scan-login.md) covers provisioning, one-time tokens, and removing access for an authorized scanner.
- [DO script split runbook](do-script-split-runbook.md): moving CamelfsLineageDO and CamelfsContainerDO to `camelrun-v2-prod-camelfs` (the four-deploy transfer, secrets, verification, the reverse transfer as rollback, the 2026-12-05 rehearsal)
- [Tenant DO script split runbook](tenant-do-split-runbook.md): moving TenantDO and SignupGuardDO to `camelrun-v2-prod-tenant` (transfer sequence, secrets, camelfs rebind, transfer-window resilience, rollback)
- [Rotating the vault sealing key](vault-key-rotation.md): replacing `VAULT_SECRET` without breaking stored secrets (the next key, the re-seal sweep, promotion, rollback)
- [Deploying into your own Cloudflare account](deploy-your-own-cloudflare.md): resources, configs, secrets, deploy order, upgrades, troubleshooting
- [Self-hosting](self-host.md): running v2 without some or all of Cloudflare's products
- [Persistence](persistence.md): transcripts, history chunks, journals, retries, idle unload, limits per node and tenant
- [Backups and restore](backup-restore.md): what is kept and for how long, the restore drill, restoring production
- [Batching queued prompts](batching.md): how an agent whose queue batches runs a burst as one turn, on Node and Workers, exactly once
- [Pi durable sessions](pi-durable.md): the execution engine, importing legacy sessions, storage, recovery and billing
- [Billing](billing.md): prepaid credit, the ledger, storage metering, Stripe, which keys a tenant's calls use
- [Tenants](tenants.md): admin tenants and `infra/tenant.sh`: tokens, keys, agent and spend limits, other limits
- [Account data](privacy.md): export, deletion, what is kept and for how long; handling requests by email
- [Ops dashboard](admin-analytics.md): the team's dashboard at run.camelai.com/ops: Cloudflare Access, deployment, and what each figure counts
- [Tenant isolation](isolation.md)
- [Sandbox](sandbox.md): the codemode sandbox's layers and limits
- [CI on the sprite pool](sprite-ci.md): `scripts/sprite-ci` runs every CI job at once on the warm pool (all-or-none leases, camelfsd built once, shards split by measured time), for when GitHub Actions is down
- [CI: the `next` branch and promotion to `main`](ci-next-branch.md): PRs merge into `next`; `main` fast-forwards only to a green full run; red-tip triage (re-run, bisect, revert PR, flake log), the stall alarm, urgent and break-glass fixes, the repository settings
- [CI: an LKGR "next" branch, simulated](ci-lkgr-simulation.md): 2026-12-03's merges replayed through a last-known-good branch: full runs, batch sizes, time to main, stalls and reverts against today

## Code and development

The code, how to build and test it, CI and deploys are in [AGENTS.md](../../AGENTS.md) and
[v2/README.md](../../v2/README.md). The v1 runtime's development, CI and deploy notes that stood here (Postgres,
ECS, `vendor/pi/`, `v8-exec`) were removed on 2026-12-05 with the rest of the v1-only pages: model endpoints, model
reconciliation, Lambda managed computers, journal reclaim, vendored Pi, Anthropic federation, account email, the voice
pipeline, the integration seam and the dreaming review. Git history has them.
