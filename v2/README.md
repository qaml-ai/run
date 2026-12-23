# camelRun v2 (`camelrun-next`)

A clean-sheet rewrite of camelRun built on **100% Cloudflare Workers + SQLite Durable Objects** (zero Postgres, zero D1). Repos live in `CamelfsLineageDO` + R2 and workspace shells run in Cloudflare Containers (`camelfsd/cmd/camelfs-cf-containerd`); the standalone Go `camelfsd` service remains for local development and the e2e harness.

## Architecture

- **`worker/`** — Cloudflare Worker (`Hono` v2 API, R2 media bucket, Cloudflare Queue webhooks/channels) with **6 SQLite Durable Object classes** (`TenantDO`, `AgentDO`, `VoiceCallDO`, `CamelfsLineageDO`, `CamelfsContainerDO`, `SignupGuardDO`) plus the cross-script `CodemodeSandbox` DO in `codemode-sandbox/`, communicating via **native Workers DO RPC**. The two at the core:
  - `TenantDO` — horizontally sharded per-tenant SQLite database + coordinator (`tenant_profile`, `api_keys`, `provider_keys`, `credit_ledger`, `usage_daily`, `definitions`, `agents_index`, `repos`, `webhooks`, `channels`, `active_leases`, `rate_buckets`). Tenant-routed bearer tokens (`cr_live_<tenantId>.<secret>` and `agt_tok_<tenantId>.<agentId>.<secret>`) hit `TenantDO` directly with zero single-region D1 bottleneck.
  - `AgentDO` — per-agent SQLite state (`config`, `messages`, `compactions`, `runs`, `steers`, `events`, `inputs`, `schedules`, `children`, `step_cache`, `vm_session`, `voice_sessions`), streaming turn loop (the default model is the Worker's `DEFAULT_MODEL`: `azure/gpt-6-luna` in `worker/wrangler.production.jsonc`), batch & steer queues, compaction, instant fork, human inputs/approvals, hibernatable WebSockets, QuickJS `codemode`, sub-agent delegation, replay-based workflows, realtime voice broker, and dreaming.
- **`camelfsd/`** — Standalone Go service for content-addressed Git-like repos (`lineages`, `refs`, `leases`, `write`, `read`, `ls`, `grep`, `history`, `diff`, `restore`, `merge`, `fork`) and session VMs (`1 VM per (lineage, ref)` with persistent bash shells, atomic post-command commits, `billableMs` metering, and outbound compute host multiplexing). Stores repos in SQLite+FS (`--backend=local`); it backs the tests and self-hosting. Deployed workspaces run in Cloudflare Containers (`CAMELFS_BACKEND=cloudflare` everywhere). The AWS store and the Firecracker VM driver were removed on 2026-12-05 (git history has them).
- **`sdk/`** — Zero-dependency TypeScript v2 client (`CamelRun`) with SSE streaming and bidirectional WebSocket local-tool serving (`defineTool`).
- **`tests/`** — End-to-end integration tests running real `workerd` (Miniflare) against a live compiled `camelfsd` server.

## Quickstart (Local Dev & Tests)

```sh
npm run typecheck
npm run test:go
npm run test:ts
```

See [docs/API_V2.md](docs/API_V2.md) and [docs/CAMELFS_CONTRACT.md](docs/CAMELFS_CONTRACT.md) for wire protocols.
See [docs/LIMITATIONS.md](docs/LIMITATIONS.md) for known gaps. The v1 cutover is done (the v1 bridge and importer were deleted in 9ba3cf398).

## v2 pilot

Deploy from `v2/` with `worker/wrangler.pilot.jsonc`. This creates a separate
API at `run-v2-pilot.camelai.dev` with its own Durable Objects (`TenantDO`,
`AgentDO`, `CamelfsLineageDO`, `CamelfsContainerDO`), R2 buckets
(`camelrun-v2-pilot-media`, `camelrun-v2-pilot-camelfs`), Cloudflare Containers
(`scheduling_policy: "durable_object"`), and events queue.

Use Wrangler's `--secrets-file` for the first deployment. Supply `ADMIN_SECRET`
and `VAULT_SECRET` through that file and keep the file outside the checkout.
No external AWS host, S3 bucket, DynamoDB table, or signing key is needed:
`CAMELFS_BACKEND="cloudflare"` runs repo storage directly in `CamelfsLineageDO`
SQLite + R2 (`CAMELFS_BUCKET`) and workspace shells in `CamelfsContainerDO`
(`camelfsd/Dockerfile.cf-container` with RO Lazy FUSE + a writable layer on the container's disk + kernel
`overlayfs`; the layer holds what is free of the instance's disk (8–20 GB named, 2–40 GB custom), or a 512 MiB `tmpfs` where the disk
cannot be an overlay upper layer).

Worker to container daemon (`camelfsd/cmd/camelfs-cf-containerd`), per VM: `POST /mount`,
`/exec`, `/collect_delta`, `/ack_delta`, `/apply_ops`, `/read_file`, `/list_files`,
`/grep_files`, `GET /stats?vmId=`, `POST /unmount`. After every command the lineage DO
collects the workspace delta in two phases: `/exec` with `collect` returns the first chunk with
the command's result (or `deltaError`, the collect's own error), and `/collect_delta {twoPhase:
true, afterPath, maxBytes, maxPuts}` the rest; both are read-only and each chunk is path-ordered
with a `deltaId`; the DO
makes each chunk's blobs durable as it arrives (SQLite write-through + outbox for blobs up to
256 KiB, direct R2 above), commits tree + commit + ref in one transaction (rebasing once if a
same-holder file write moved the head meanwhile), and only then `POST /ack_delta {deltaIds}`
moves the daemon's baseline. A commit that fails leaves the files in the live workspace, is
reported on the exec result (`commit.error`, surfaced to the model on stderr), and is
re-collected by the next command. The daemon keeps sessions in memory only: a restarted
container answers `410 vm_lost`, the DO marks the VM `lost`, releases the lease and boots a
fresh VM from the committed head on the next command (reads fall back to the committed tree).
A command in flight keeps its VM out of every reaper for `timeoutS + 120 s` (`timeoutS` is
capped at 1170 s so the container call always outlasts it): the dispatch stamps
`vms.busy_until` in SQLite, so a reaper on a fresh isolate after an eviction honours it too, and
a VM is only reaped when no command is running. After the last command, the default idle timeout is
60 seconds for new and unfunded accounts (`CAMELFS_VM_IDLE_TIMEOUT_S`) or 300 seconds for funded, staff
and operator accounts (`CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S`). An agent can override the default with
`sandbox.idleTimeoutSeconds` (60–540 seconds at the default size, less at larger sizes).
For custom sizes the idle budget also bounds the funded default (159 seconds at 24 GiB and 40 GB).
A bash agent's first command boots its VM: a cold boot, about 1 s on our side
(`v2/docs/COLD_BOOT.md`). Booting is not billed VM time.

The lineage DO's SQLite file is bounded: `hot_blobs` (blobs up to 256 KiB) and `meta_objects`
(tree and commit JSON) are caches over R2 pruned oldest-first to 1 GiB and 512 MiB per lineage,
`exec_receipts` live 24 h and stopped VM rows 7 days; rows still pending in `r2_outbox` and the
current ref head are never pruned, and `commit_index` (commit membership, 64 B per commit) is
permanent. Maintenance runs from the DO alarm every 15 min once the file passes 256 MiB and logs
a `camelfs_lineage_storage` line (warn at 5 GiB, error at 8 GiB; the platform cap is 10 GiB).
`GET /v2/internal/camelfs/lineages/:lineage/storage` (admin) reports sizes; `?prune=1` runs a
pass now. `GET
/v2/internal/camelfs/lineages/:lineage/vms` (admin) lists a lineage's VM rows and states.

## Production v2 route

`worker/wrangler.production.jsonc` deploys `camelrun-v2-prod`. camelFS's two Durable Objects
(`CamelfsLineageDO`, `CamelfsContainerDO`) and the workspace container run in a second script,
`camelrun-v2-prod-camelfs` (`worker/wrangler.production-camelfs.jsonc`, entry `worker/src/entry-camelfs.ts`), so their
cold isolates load ~260 KiB instead of ~4.3 MB. The deploy ships it first. Moving the classes between the two scripts
is a four-deploy Durable Object transfer: `docs/operations/do-script-split-runbook.md`. The ingress Worker
(`ingress/`, on `run.camelai.com/*` and `agents.camelai.dev/*`) forwards `/v2`, the
compatibility APIs, and `/mcp` (v2 Hosted MCP) to that Worker. Ingress serves the
console and `/ops` and answers `410 V1_OPERATION_RETIRED` on `/v1` and `/clients`.
The operator MCP servers (`/ops/mcp`, `/ops/scan-login/mcp`) run in `camelrun-v2-ops-mcp`
(`ops-mcp/`, no route): ingress authorizes those requests and calls it over its
`OPS_MCP` service binding, so the ingress bundle carries no MCP SDK, zod or ajv.
The Node/Postgres/ECS v1 backend and its AWS load balancer were deleted on 2026-11-21.

Create the production R2 buckets (`camelrun-v2-prod-media`,
`camelrun-v2-prod-camelfs`) and queue named in the configuration. Provide
`ADMIN_SECRET`, `VAULT_SECRET`, and `TOOL_IDENTITY_PRIVATE_JWK` as Worker
secrets. The deploy creates its own Durable Objects (`TenantDO`, `AgentDO`,
`VoiceCallDO`, `CamelfsLineageDO`, `CamelfsContainerDO`) and Cloudflare
Container image (`camelfsd/Dockerfile.cf-container`). Bootstrap new v2 tenants
and issue v2 credentials for the clients joining the rollout.

Set `AZURE_OPENAI_SOL_ENDPOINT` to the Azure resource serving the
`gpt-6.2-sol` deployment and `AZURE_OPENAI_SOL_API_KEY` to its key before
selecting `azure/gpt-6.2-sol` as the Worker default. The same route serves
explicit model requests and uses low reasoning effort.

`web_search` asks one named provider: the agent's `search.provider`, else
`WEB_SEARCH_DEFAULT_PROVIDER` (production: `cloudflare-ceramic`, Cloudflare Web
Search through the `AI` binding and the account's `default` AI Gateway, or the
one `CF_AI_GATEWAY_ID` names), else
`cloudflare-ceramic`. The direct providers `exa`, `brave` and `parallel` use the
platform's `EXA_API_KEY`, `BRAVE_SEARCH_API_KEY` and `PARALLEL_API_KEY`, or a
tenant's own key. There is no automatic chain: an agent's `search.fallback`
opts into one. Each answered search is billed at its provider's price
(`docs/pricing.md`). Interactive browser sessions on Kitesurf need `BROWSER_RUN_ACCOUNT_ID` and the secret
`BROWSER_RUN_API_TOKEN` (a Cloudflare API token with only the Browser Run Write permission; `npm run check:config` reports them);
Chromium sessions use the `BROWSER` binding. Set `ANTHROPIC_API_KEY` to send Managed Agents `claude-*`
models straight to Anthropic; without it they go through OpenRouter.

Set `BUILDER_CUTOVER_CREDIT_TENANT_ID` to the shared Camel Bots tenant and
`APP_RUNTIME_CREDIT_TENANT_IDS` to the comma-separated IDs of the other
first-party app runtime tenants in the production Worker. Those tenants, and
every tenant whose stored billing mode is `internal` (created or registered
with kind `operator`), are billed as internal: usage is metered at the normal
rate, but funding never refuses their work and their monthly cap only alerts
unless an operator made it hard (`docs/operations/billing.md`). The reserve
tenants' balance is still restored to $25 when settlement leaves less than $15.
Customer entitlements and credit limits remain enforced by each app. Verify
both bindings on every production version.

To deploy into your own Cloudflare account, follow `docs/operations/deploy-your-own-cloudflare.md`.

Build and check the release with the v2 package's pinned Wrangler:

```sh
cd v2
npm exec -- wrangler deploy --dry-run -c worker/wrangler.production.jsonc --outdir dist/production-worker
npm exec -- wrangler deploy --dry-run -c worker/wrangler.production-camelfs.jsonc --outdir dist/production-camelfs
```

Run the filesystem and VM smoke against the candidate container image
(`camelfsd/Dockerfile.cf-container`). Verify a workload that installs
dependencies and builds, the expected concurrent VM load, and restoring a
committed workspace after a container restart (`vm_lost` → fresh boot from the
committed head).

The deploy fails when a Worker lacks a secret or var that `config/settings.json` marks `production.<worker>.required`,
or already has one it marks `pending`. Mark a name required when production starts needing it, and give every
production secret a `source`. `GET /v2/health/deep`, the 15-minute canary and the alerts are in
[docs/MONITORING.md](docs/MONITORING.md).

After deployment, verify `/v2` and `/v2/health` report the v2 Worker and that
`/v2/repos` rejects an unauthenticated request. Test an authenticated v2 repo
write, first command, live edit, stop, and restart with a test tenant, and that
the console and `/ops` load through ingress.

Before bumping `@earendil-works/pi-durable`, `@earendil-works/pi-codemode`, or `CodemodeSandbox` limits in `v2/codemode-sandbox`, check open parked runs / `GET /v2/agents` (`counts.needsInput`): changing `CODEMODE_MODULE_VERSION` or the VM fingerprint invalidates parked codemode scripts (`codemode_resume_incompatible`; see `docs/operations/sandbox.md`).
