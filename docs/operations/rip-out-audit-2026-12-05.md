# Rip-out audit (2026-12-05)

What camelRun can delete to shrink the code, the uploaded Worker script, CI time and maintenance. Bundle numbers
below are KiB of the deployed split build, measured on main at `7dc538d24`. "Cold KiB" is a module's share of the
static import closure of `index.js`; "lazy KiB" is code behind `import()`.

> **Correction (2026-12-05, after the DO-split probes on real Cloudflare deploys):** production cold start tracks the
> **uploaded script size**, not the static import closure. A thin main module that lazy-imports the rest, with the same
> 5.3 MB uploaded, measured 231 ms cold against 228 ms today, although `wrangler check startup` and Cloudflare's
> `startup_time_ms` reported 3 ms against 32. So moving code behind `import()` shows up in `v2-perf` but not in
> production cold start. Only deleting code (features, dependencies, data) shrinks the upload and the cold start. The
> estimates of ms saved from lazy loading in the first version of this report are withdrawn below.

The safe removals are in four PRs. Customer-facing features and API surface are not removed here: they are listed
for a founder decision with their usage evidence, savings and risk.

## Method

- **Dead code:** knip 5 over `v2/` (every Worker, script and test as an entry) and over the root workspace
  (console, CLI, plugins); `golang.org/x/tools/cmd/deadcode` and `go mod tidy -diff` over `v2/camelfsd`; a reference
  count for every script in `scripts/` and `v2/scripts/`; a read of each doc that says "Partly v1".
- **Bundle:** an esbuild metafile walk of `scripts/split-build.mjs`'s output (`index.js` and its static imports), by
  package and by file.
- **CI:** job times and per-suite times from the logs of a full green CI run (`47473868472`, 2026-12-05).
- **Production usage, read only:** the `camelrun-ops` MCP `usage` report (30 days to 2026-12-05), Analytics Engine
  `camelrun_runs_prod` (30 days), and a 5-minute `wrangler tail camelrun-v2-prod` sample that kept only entrypoint,
  method and the path with ids replaced (no logs, headers, bodies or query strings).
- Heavy work ran on throwaway sprites (`sprite-run`), not on the dev VM or the degraded pool.

## What was removed

| PR | What | Lines | Bundle and CI |
|---|---|---:|---|
| #1600 | 17 unused root npm packages from the v1 server and chat SDK (`hono`, `@hono/node-server`, `zod`, `typebox`, `undici`, `ws`, `express`, `ai`, `@ai-sdk/react`, `vue`, `svelte`, `solid-js`, `react-markdown`, `remark-gfm`, `axe-core`, `@types/express`, `@types/ws`) and the v1 `.npmrc` | −2,272 | root lockfile 544 → 392 packages; every CI job's `npm ci` on a cache miss installs less. Worker bundle unchanged |
| #1601 | camelfsd's AWS store (DynamoDB + S3), the Firecracker VM driver, its guest (`cmd/camelfs-guest-init`, `internal/fuseoverlay`, `install-guest-init.sh`) and their flags | −4,684 | go.mod 23 → 2 required modules (all of `aws-sdk-go-v2`, `smithy-go`, `x/net`); fewer Go tests in `v2-build`. Container image unchanged |
| #1602 | Dead exports (`email-sender.ts`, `PAGE_HELPER_SOURCE`, `BROWSER_PROVIDERS`, `safeUrlForLog`, `promptFromContent`, `HISTORY_TABLES`, `RUN_TERMINAL_STATUSES`, `resetV1MigrationCacheForTest`, three types); `config/settings.json` off the cold path | −62 | static closure 4,298 → 4,251 KiB. The upload is unchanged (settings.json moved behind `import()`), so this is no production cold-start gain (see the correction above) |
| #1603 | v1-only docs (10 operations pages, 3 unreferenced plans) and two retired AWS scripts (`scripts/ec2-unit7.sh`, `v2/scripts/migrate-aws-camelfs.mjs`) | −2,484 | none |

None of them removes an RPC method, a Durable Object class or a storage schema.

What the audit found clean: the snapshot-base removal (#1483/#1484) left only historical comments; nothing from the
Effect experiments (#1536/#1537 were closed unmerged) is on main; there is no pinned-base Dockerfile left; `v2/`'s
own `package.json` has no unused dependency (knip). `postal-mime` (70 KiB) and the disposable-domain list
(179 KiB) already load only on first use.

## Founder decisions: features with low or no usage

Usage is 30 days to 2026-12-05 unless stated. "Self-serve" excludes camelAI's own tenants (camel-builder and
camel-bot-manager are most of the volume). Cold KiB is the feature's share of the static import closure; removing the feature
removes it from the upload too (lazy KiB as well). Making a feature lazy without removing it does not change the
upload, so it is not a cold-start saving. Removing any Durable Object class (`VoiceCallDO`, `ChannelDO`,
`CamelfsLineageDO`, ...) needs a `deleted_classes` migration, and an RPC method can go only after every deployed
version that calls it is gone (deferred updates: up to 24 h).

| # | Feature | Usage evidence | Code (lines: src / tests) | Cold KiB | CI time | Risk of removing |
|---|---|---|---:|---:|---:|---|
| 1 | **Voice calls** (`VoiceCallDO`, OpenAI Realtime, ElevenLabs, Azure Realtime) | `openai/gpt-realtime-2.1`: 1 account, 0 responses; `elevenlabs/*`: 1 account, 0 responses; `whisper-1` 25 and `gpt-4o-mini-tts` 3 responses (2 accounts, media tools, not calls); one call in the 5-minute tail | 2,792 / 3,628 | ~54 (`voice-call-do` 27, `voice/` 22, `voice-api` 6), plus zod via `voice/schema.ts` | ~23 s | A DO class migration; the voice guide and SDK methods are public. Lowest-usage large feature |
| 2 | **Browser sessions and browser tools** (Kitesurf, Chromium, tenant CDP; self-host Chrome shim) | "Browser" feature on 8 agents, 0 self-serve; `browser:chromium` 1 account, 0 responses | 6,647 / 2,495 | ~164 (`browser-session/` 125, `browser.ts` 26, `lib/cdp.ts` 13) | ~30 s of browser suites, plus the 58 s usage-events suite it shares with web search | Public tool and docs. If kept, making `browser-session/` lazy is the biggest single cold-path win in our own code |
| 3 | **Channels** (Telegram, Slack, email, HTTP; `ChannelDO`) | HTTP channel 2 accounts (1 self-serve), Telegram 1, Slack 0, email 0 (`CHANNEL_EMAIL_DOMAIN` is not set in production, so email channels cannot receive) | 5,054 / 2,972 | ~113 (`channels/` 91, `channels.ts` 22); `postal-mime` 70 KiB lazy | ~97 s | A DO class migration if all go. Removing only the email adapter (unused, not configured) is low risk: −`postal-mime`, `channels-email*.test.ts` |
| 4 | **Vendor compatibility facades**: Claude Managed Agents (`/anthropic/v1`), OpenAI Agents (`/openai/v1`), AWS AgentCore (`/agentcore`), and the LangGraph and OpenAI importers | `compat_request` (#1582, deployed 2026-12-05 03:34 UTC): 1 request (`/anthropic`, 1 tenant) in its first 25 minutes. The tail sample in the appendix shows the routes' share. No earlier per-facade telemetry exists | anthropic 12,827 / 9,684; openai 7,068 / 3,324; agentcore 3,643 / 2,214; langgraph 1,195 / 575; shared 1,454 | ~173 still cold (anthropic memory/mapping/deployments, agentcore store DO, vaults); 400 lazy | ~235 s (anthropic 124, openai 108, agentcore 3) plus the `conformance` job (188 s) | These are the conformance-tested product surface and the import path for migrating customers. Decide per facade after 2-4 weeks of `compat_request` data (query below). AgentCore is the cheapest to drop (no conformance suite, AgentCore store is a DO class) |
| 5 | **v1 account migration** (`V1_MIGRATION=claim`, console banner, `/v2/me/v1-migration`, admin claim routes) and **v1 ops history** (`ops-v1-history.ts`, the dashboard's pre-cutover series) | The claim runs at console sign-in; the cutover was 2026-11-21. Claim counts are in TenantDO rows, not in Analytics Engine; check the admin dry-run route before deciding | 1,150 / 1,123 | ~19 (`ops-v1-history` 9, `v1-migration*` 10) | ~8 s | Low once the v1 export's accounts have signed in or been told. Set a cutoff date, then delete the claim code, banner and R2 export together |
| 6 | **Self-host's `durable_object` task engine** (`lib/durable-task-do.ts`; every durable flow tested on both engines) | Production uses `cloudflare_workflows`; only `self-host/` configs use `durable_object`. No known external self-hoster | 534 + the self-host shims 1,562 / ~980 | ~10 | ~85 s (every Workflow test runs twice) | Self-host is a documented promise (`docs/operations/self-host.md`). If self-host stays, keep it; if self-host is dropped, this and `self-host/` go together |
| 7 | **Workflows, sub-agents, codemode** | Workflows 14 agents (13 self-serve), sub-agents 4 (2), codemode 907 (1) | n/a | pi-codemode 33 | n/a | Low usage but small and core to pi; keep. Listed only so the numbers are on record |

Production tail sample (5 minutes, 2026-12-05): see the appendix.

Query to re-check facade usage once `compat_request` has data:

```sql
SELECT blob3 AS facade, blob4 AS method, blob6 AS route, SUM(_sample_interval) AS requests,
       COUNT(DISTINCT index1) AS tenants
FROM camelrun_runs_prod
WHERE timestamp >= NOW() - INTERVAL '14' DAY AND blob1 = 'compat_request'
GROUP BY facade, method, route ORDER BY requests DESC LIMIT 100
```

(`blob3` vendor, `blob4` method, `blob6` route template: `compat/request-analytics.ts`. AgentCore and the importers
are not covered by `compat_request`; they need their own point to be measured.)

## Smaller safe removals left for their owners

These are dead but sit in files other agents are changing today, so they are listed instead of removed:

- **camelfsd (commit path and prefetch work):** `deadcode` reports unreachable `tenantEnvironment`
  (`cmd/camelfs-cf-containerd/environment.go`), `configureTenantCommand` (`security.go`),
  `boundedOutput.WriteString`, `auth.SignToken`, and in `internal/cfcontainer` `NewCowFuseServer`, `Mount`,
  `CowFuseServer.CollectDelta`, `NegotiatedFlags`, `MountBest`, `MountBestOwned`, `MountOverlay` (some are used only
  by tests).
- **camelfsd remote VM driver and `HostMux`** (`internal/vm/host_mux.go`, the `/v1/hosts/*` routes, the VM store's
  host tables): built for the ECS/AWS compute hosts; nothing deployed or tested starts camelfsd with
  `--vm-driver=remote`. About 700 lines.
- **Console:** knip finds 40 unused exports and 22 unused exported types in `console/web` (mostly shadcn/ui
  re-exports, `ops/charts.tsx` helpers and `onboarding.ts` constants) and `formatCostShort` duplicating `formatUsd`.
  They do not reach the Worker bundle; Vite tree-shakes them.
- **Duplicate aliases:** `calculatePiCostUsd`/`calculateCostUsd` (`pi/models.ts`) and
  `canonicalDecisionModel`/`canonicalJevModel` (`decision-classifiers.ts`).
- **Scripts kept on purpose:** the latency probes (`cma-latency-probe.mjs`, `openai-latency-probe.mjs`),
  `env-build-bench.ts` and `history-pilot-check.mjs` have no inbound reference but are recent, manual measurement
  tools. `scripts/sprite-test-lease-check` belongs to the CI-scripts work.

## Tests and CI

A full CI run is about 6.5 minutes of wall time: the four `v2-tests` shards take 282-394 s each (1,169 s of suite
time), `conformance` 188 s, `v2-perf` 117 s, `v2-build` 115 s.

- **Expand/contract skew tests** check that a new Worker and an old Durable Object (or the reverse) agree during a
  deploy: `abuse-skew` and `signup-auth-skew` (2026-11-29), `byok-prefetch-skew` and its e2e, `run-report-skew`,
  `usage-by-agent-skew`, `billing-activity-skew`, `ops-rollup-skew`, `sandbox-policy-rollout`,
  `abuse-rollout-config` (2026-12-01). Deferred updates cap a version's life at 24 h after the next deploy, so the
  versions they guard are gone. Each can be deleted together with its compatibility shim in the code. Do this one
  shim at a time, and only after confirming no older script version is still running.
  `TOOL_HEADER_SEALING=read` (the first deploy of the header-sealing rollout) is the same kind of leftover.
- **Engine duplication:** the durable flows run on both task engines (`*-durable-object.test.ts` against their
  `cloudflare_workflows` twins), about 85 s. See decision 6.
- **Slow without coverage to match:** `usage.tool_recorded for web searches and browser calls` takes 58 s, mostly
  fixed sleeps (1.5-4 s each) waiting out webhook retries. It's the CI flaky-test owners' file; replacing the sleeps
  with polling on the receiver would save most of it.
- No CI job tests a removed feature. The Go tests for the AWS store and the Firecracker driver went with #1601.

## Bigger simplifications worth considering

1. **Drop provider SDKs the deployment does not need** (`@google/genai` 435 KiB, `openai` 388, `@anthropic-ai/sdk`
   174). Loading them lazily would not change the upload. Only removing a provider from the bundle shrinks it
   (production defaults to Azure OpenAI; Google is the largest).
2. **Replace zod where it is cheap to** (444 KiB): three Worker modules import it (`mcp.ts`, `run-files.ts`,
   `voice/schema.ts`), but pi and the MCP SDK may still pull it in; it saves upload only if nothing else bundles it.
3. **Lazy loading of whole features (browser, channels, voice, compat, ops API: ~580 KiB of static closure): paused.**
   With the same upload it gives no production cold-start gain and adds `import()` boundaries and DO shells to
   maintain. The KiB per feature above is the size of the deletion, if the founder drops one.
4. **Retire camelfsd's server for tests and self-host.** The deployed path is `camelfs-cf-containerd` plus
   `CamelfsLineageDO`. `camelfsd` (repo engine, local store, local and remote drivers, the `/v1` API) is now only the
   E2E suites' and self-host's backend, a second implementation of the camelFS contract to keep in step. Running
   the suites against the Lineage DO and a local container would remove ~8,000 lines of Go.
5. **Rewrite or delete the remaining v1 operations docs.** `configuration.md` (144 `AGENT_*` v1 variables),
   `billing.md`, `persistence.md`, `tenants.md` and the 230 KB v1 `release-notes.md` still say "Partly v1". The guides
   and `docs/llms.txt` link to them, so they need a rewrite against `v2/config/settings.json` rather than a delete.
   `docs/frontend.md` documents the retired v1 SDK and is still listed in `llms.txt`.
6. **One durable-task engine.** If self-host does not need to run without Cloudflare Workflows, drop the
   `durable_object` engine, its shims and the doubled tests (decision 6).
7. **Ops fan-out.** The ops rollup and customer-health RPCs are about 30% of production DO events in the tail sample
   (appendix). Batching them per tenant, or running them less often, is the largest DO-request saving available.
8. **Font assets.** `v2/svg-renderer/fonts` is 9.3 MB in the repo. `NotoSansDevanagari-Regular.ttf` is kept although
   Devanagari is disabled until a newer resvg ships.

## Appendix: production route sample

`wrangler tail camelrun-v2-prod`, 5 minutes from about 03:58 UTC on 2026-12-05, 3,075 events. Only the
entrypoint, the method and the path shape were kept (ids replaced). Top rows:

| Events | What |
|---:|---|
| 374 | TenantDO `getProfile` |
| 276 / 245 / 182 | CamelfsLineageDO `read` / `ls` / `listRefs` |
| 275 | TenantDO `listAgents` |
| 243 | TenantDO `getFirstApiRun` |
| 213 | AgentDO `getOpsHealthStats` |
| 156 | `GET /v2/health` |
| 144 | AgentDO `getRun` (run polling) |
| 116 / 64 / 48 | `GET /v2/repos/:id`, `/read-all`, `/ls` |
| 111 | `GET /v2/agents/:id/runs` |
| 73 / 71 / 56 | TenantDO `claimNewCustomerAlerts`, `opsRollupSupport`, `getOpsRollup` |
| 63 | `GET /v2/agents/:id/history` |
| 10 | AgentDO `startRun` |
| 2 | `POST /v2/voice/calls` and `/v2/voice/calls/:id` (one call) |
| 0 | `/anthropic/*`, `/openai/*`, `/agentcore/*`, channel webhooks (`/v2/channels/*`), browser sessions, `/mcp` |

Five minutes is a small window, so a zero means "rare", not "unused". The facade and channel decisions should wait
for `compat_request` and channel counts over weeks.

The sample also shows the ops rollup and customer-health fan-out (`getFirstApiRun`, `getOpsHealthStats`,
`listAgents`, `claimNewCustomerAlerts`, `opsRollupSupport`, `getOpsRollup`: about 930 of 3,075 events, 30%) at
about 40 times the rate of run starts. That's not removable, but it's the biggest Durable Object RPC volume that
no customer request causes. Batching it, or running it less often, would cut DO requests more than any feature
removal above.
