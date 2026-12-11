# camelRun Go Rewrite Parity & Durability Checklist

Legend: `[ ]` not started, `[~]` partial / in progress, `[x]` implemented and proven by a Go test.

---

## Section A — Public API, Compatibility Adapters & Hosted MCP Parity

### 1. Health, Discovery & Edge
- [ ] `GET /healthz`, `GET /v2`, `GET /v2/health` (`v2/worker/src/index.ts:366-368`) — **M1** (`TestHealthAndVersion`)
- [ ] `GET /v2/version` (`v2/worker/src/index.ts:369`) — **M1** (`TestHealthAndVersion`)
- [ ] `GET /v2/health/deep` (`v2/worker/src/index.ts:370-373`) — **M6**
- [ ] `GET /v2/.well-known/jwks.json` (`v2/worker/src/index.ts:374`) — **M2**
- [ ] WAG issuers `GET /v2/issuers/:id/.well-known/openid-configuration`, `GET /.well-known/*/v2/issuers/:id`, `GET /v2/issuers/:id/jwks.json` — **M6**
- [ ] Retired v1 edge responses `ALL /v1/*`, `/clients/*` -> `410 V1_OPERATION_RETIRED` — **M6**

### 2. Auth, Tenants, Settings, Tokens, Providers & Models
- [ ] Tenant bootstrap `POST /v2/tenants`, `POST /v2/admin/tenants` (`X-Admin-Key`) — **M1**
- [ ] Token parsing & verification: `cr_live_<t>.<id>_<sec>`, `agt_tok_<t>.<a>.<sec>`, `cr_repo_<t>.<id>_<sec>` (rejects `?token=` on repo tokens), `X-Admin-Key`, OAuth `aro_` — **M1** (`crypto`, `auth`, `api_test.go`)
- [ ] Scope enforcement (`*`, `member`, `agents` alias, prefix wildcards `<p>:*`, `disallowOAuth`, reserved console key names) — **M1** (`auth_test.go`)
- [ ] `GET /v2/me` (including `anthropicOrganizationId`, `anthropicWorkspaceId`) — **M1**
- [ ] `GET /v2/settings`, `PATCH /v2/settings` (`defaultModel`, `setup`, `firstApiKeyRunAt`) — **M1**
- [ ] `POST /v2/tokens`, `GET /v2/tokens`, `DELETE /v2/tokens/:id` — **M1**
- [ ] `PUT / GET / DELETE /v2/providers/:provider` and `/v2/key-scopes/:scope/providers/:provider`, `DELETE /v2/key-scopes/:scope` (AES-256-GCM vaulted secrets) — **M1**
- [ ] Native credentials `PUT / GET / DELETE /v2/credentials`, `GET /v2/credentials/:key/audit`, `If-None-Match: *` — **M5/M6**
- [ ] `GET /v2/models` (filtering by `provider`, `q`, `reasoning`, `keyScope`, `include=unavailable`, `detail=false`, pagination) — **M1** (full catalog/OpenRouter live table in **M3**)
- [ ] `GET /v2/presets`, `GET /v2/presets/:scope/:name` — **M4/M6**

### 3. Definitions, Environments & Skills
- [ ] `PUT / GET / DELETE /v2/definitions/:slug` (`If-None-Match: *` -> 412, `?secretsFrom=`, write-only `***` header masking/preservation) — **M1**
- [ ] `POST /v2/sandbox/dockerfile` (Dockerfile -> sandbox translator) — **M1/M2**
- [ ] Core environments store `POST / GET / DELETE /v2/environments/:id` — **M1** (image/snapshot builder in **M2**)
- [ ] `GET / PUT / DELETE /v2/skills/:slug{.+}` (flat + slash-namespaced slugs, YAML frontmatter, SHA-256 `contentHash`, 512 KiB cap) — **M2**

### 4. Agents, History, Compaction & Fork
- [ ] `PUT /v2/agents/:key` (`If-None-Match: *` -> `412 agent_exists`, optional `prompt`, definition inheritance, `agentToken`) — **M1**
- [ ] `GET /v2/agents` (unpaged top-200 + `counts` + `failures24h`, paged `?limit=&cursor=&order=&prefix=&definitionId=`) — **M1**
- [ ] `GET /v2/agents/:idOrKey` (`effectiveModel`, `sandbox`, `lastRun`, redacted secrets) — **M1**
- [ ] `PATCH /v2/agents/:idOrKey/model` (CAS `expectedModel`), `PATCH /v2/agents/:idOrKey/spend-limit` (CAS `expectedSpendLimitUsd`) — **M1**
- [ ] `DELETE /v2/agents/:idOrKey` (`202` async deletion + `Location`, `?keepRepo=`) & `GET /v2/agents/:idOrKey/deletion` — **M1**
- [ ] `PUT /v2/agents/:idOrKey/repo` — **M4**
- [ ] `GET /v2/agents/:idOrKey/history` (`?after=`, `?before=latest|<seq>`, `?limit=`) — **M1**
- [ ] `POST /v2/agents/:idOrKey/import-history` (`messages`, `append`, `compaction`, `appendFromAgentId`) — **M1**
- [ ] `POST /v2/agents/:idOrKey/compact`, `POST /v2/agents/:idOrKey/reset-context` — **M1**
- [ ] `POST /v2/agents/:idOrKey/fork` (`key`, `atSeq` with dangling-tool-call safety, `atCommit`, `forkRepo`) — **M1** (`forkRepo` in **M4**)

### 5. Runs, Events, SSE, WebSockets & Inputs
- [ ] `POST /v2/agents/:idOrKey/runs` (`prompt`, `actor`, `idempotencyKey`, `whileRunning: queue|steer`, `admission: reject|queue`, `wait`, `outputSchema`, `maxSteps`, `spendLimitUsd`, `supersedeInputs`) — **M1** (`verify`, `outcome`, `notify`, `browserCredentials`, `files` across M2/M4)
- [ ] `GET /v2/agents/:idOrKey/runs`, `GET /v2/agents/:idOrKey/runs/:runId` (`?by=idempotency-key`) — **M1**
- [ ] `GET /v2/agents/:idOrKey/runs/:runId/artifacts` (`diff|patch` paged) — **M4**
- [ ] `POST /v2/agents/:idOrKey/runs/:runId/cancel`, `POST /v2/agents/:idOrKey/abort` — **M1**
- [ ] `GET /v2/agents/:idOrKey/events` (JSON page + SSE stream with `: connected`, `retry: 100`, `Last-Event-ID`, `follow=1`, 10s heartbeat) — **M1**
- [ ] `GET /v2/agents/:idOrKey/ws` (WebSocket live events + bidirectional `register_tools`/`tool_call`/`tool_result`) — **M1** (live events) / **M2** (parked WS tools)
- [ ] `GET /v2/agents/:idOrKey/inputs`, `POST /v2/agents/:idOrKey/inputs/:inputId` (approval, question, client tool, workflow wait) — **M1/M2**
- [ ] `POST /v2/tool-callbacks/:callId` (EdDSA JWT authenticated async webhook callback) — **M2**
- [ ] `POST /v2/runs` (stateless run), `POST /v2/runs/text` (idempotent text run), `POST /v2/decisions`, `POST /v2/coding-tasks`, `POST /v2/cancel-all` — **M1** (`/v2/runs`) / **M2-M6** (rest)

### 6. Tools, Parking, Codemode, Workflows, Schedules & Dreams
- [ ] Builtin suites: `files`, `images`, `bash`, `web_search`, `web_fetch`, `human`, `delegate`, `swarm`, `workflows`, `skills`, `history`, `tool_search`, `browser`, `memory_*` — **M2/M4/M6**
- [ ] Custom webhook tools (sync HTTP + async `202` callback parking) + `client: true` tools + WS tools — **M1** (sync) / **M2** (async/WS/client)
- [ ] Deterministic JS `codemode` sandbox + foreground auto-park/journal replay — **M2**
- [ ] Workflows (`POST/GET /v2/agents/:id/workflows`, `/cancel`, `/resume`, `POST/GET /v2/workflows`, `/validate`, `wf.*` runtime, journaled clock/PRNG, `step_cache`, `workflow_waits`, MCP Tasks `2026-07-28`, `wf.sleep`) — **M2**
- [ ] Schedules (`POST/GET/DELETE /v2/agents/:id/schedules`, IANA DST cron + intervals) — **M2**
- [ ] Dreams (`POST /v2/agents/:id/dream`, `/v2/dreams/*`) — **M4/M6**

### 7. Billing, Credits, Metering & Rate Limits
- [ ] `POST /v2/billing/credits` (`X-Admin-Key`), `GET /v2/billing` (paginated ledger) — **M1** (full cursor/monthlyCapControl/autoTopUp in **M3**)
- [ ] `GET /v2/usage` (`days`, `by=agent`, `agent=`), `PATCH /v2/billing` (`monthlyCapUsd` + `409 confirmation_required`) — **M3**
- [ ] `POST /v2/billing/checkout`, `POST /v2/billing/stripe/webhook`, `/v2/billing/auto-top-up*` — **M3**
- [ ] OpenRouter at-cost billing + `/api/v1/generation` pending-cost resolver + price catalog estimates — **M1** (basic) / **M3** (pending-cost & live OpenRouter table)
- [ ] Starter credit ($1 Luna), infra credit, internal/reserve billing mode, `agentMs` ($0.05/hr), `vmMs` per instance size — **M3**
- [ ] RPM token bucket (`rate_buckets`), busy-agent slots (`active_leases`), FIFO `admission_queue`, new-tenant abuse quotas — **M1** (basic slots) / **M3** (full limits & FIFO queue)

### 8. camelFS Repos & Swarms (M4)
- [ ] `POST/GET/DELETE /v2/repos`, `PUT /v2/repos/:id/blobs/:hash` (<= 500 MiB), `GET /files`, `/read-all`, `POST /write`, `GET /ls`, `POST /grep`, `GET /history`, `POST /fork` (`shallow`), `POST /refs`, `POST /lease`, `GET /diff`, `POST /restore`, `/tokens` — **M4**
- [ ] `POST/GET/DELETE /v2/swarms`, `GET /v2/swarms/:id`, `GET /v2/swarms/:id/items/:index`, `POST /v2/swarms/:id/cancel`, swarm repos (`owner_swarm_id`) — **M4**

### 9. Channels, Webhooks, Teams, Evals, Memory/History Stores, Media & Voice (M6)
- [ ] `POST/GET/PATCH/DELETE /v2/webhooks`, `POST /v2/webhooks/:id/test`, HMAC signing, notify-secret, queue + DLQ — **M6**
- [ ] `POST/GET/PATCH/DELETE /v2/channels`, `/pair`, `/events`, `/test`, `/inbound`, `/channels/webhook/:id`, Telegram/Slack/Email adapters — **M6**
- [ ] Teams (`/v2/me/teams`, `/v2/team*`), Evals (`/v2/evals/*`), Memory Stores (`/v2/memory-stores/*`), History Stores (`/v2/history-stores/*`) — **M6**
- [ ] Media/Images (`/v2/media`, `/v2/images`, `/v2/images/render`, `/transcriptions`, `/speech`, `/moderations/images`), Voice (`/v2/voice/calls/*`) — **M6**

### 10. Compatibility Adapters & Terraform (M5 & M7)
- [ ] Claude Managed Agents (`/anthropic/v1/*`: 77 routes across agents, environments, sessions, events/stream, resources, threads, vaults, memory_stores, skills, files, deployments, dreams, models, org, webhooks, import) — **M5**
- [ ] OpenAI Agents API (`/openai/v1/*`: 79 routes across agents, environments, templates, sessions, events/items/turns/artifacts/traces/subagents, automations, memory_stores, history_stores, vaults, files, import, 410 assistants) — **M5**
- [ ] `terraform-provider-camelrun` (9 resources + 5 data sources over `/v2/*`) — **M5/M7**
- [ ] Anthropic Terraform provider (`anthropics/anthropic` over `/anthropic/v1/*`) — **M5/M7**
- [ ] AWS Bedrock AgentCore (`/agentcore/*`, `/v2/agentcore/*`) & LangGraph importer (`POST /v2/import/langgraph`) — **M5/M6**

### 11. Hosted MCP, OAuth 2.1, Console & Ops (M6)
- [ ] OAuth 2.1 Authorization Server (`/.well-known/oauth-*`, `/oauth/register`, `/oauth/authorize`, `/oauth/token`, `/oauth/revoke`) — **M6**
- [ ] Tenant Hosted MCP (`POST /mcp`, `POST /v2/mcp`) — all **84** tools (71 for OAuth) with full REST parity — **M6**
- [ ] Per-Agent Hosted MCP (`POST /v2/agents/:idOrKey/mcp`) — `message` tool + elicitation — **M6**
- [ ] Console auth & Ops API (`/v2/admin/console/*`, `/v2/admin/ops/*`, `/ops/*`, `/__scan/*`) — **M6**

---

## Section B — Durability & Durable Object Invariants Checklist

### 1. Core Architectural Invariants (DO → Go)
- [ ] `TenantDO` isolation, atomic balance/ledger ops, key/secret sealing, CAS updates (`storetest`, `api_test.go`) — **M1**
- [ ] `AgentDO` single-writer serialization + `agent_leases` monotonic `epoch` fencing rejecting stale zombie workers (`TestLeaseFencingRejectsStaleWorker`) — **M1**
- [ ] `AgentDO` intent-before-exec `run_steps`: `unsafe` tools fail closed on mid-tool crash without re-execution (`TestKillRestartMidUnsafeToolFailsClosed`) — **M1**
- [ ] `AgentDO` `safe` tools re-execute cleanly after `SIGKILL` (`TestKillRestartMidSafeToolReexecutes`) — **M1**
- [ ] Subprocess `SIGKILL` mid-turn recovery resumes run cleanly with zero duplicated tool calls or double billing (`TestKillRestartMidTurnNoDuplicateToolOrBilling`) — **M1**
- [ ] 3-strike crash-loop breaker (`recovery_crash_loop`) (`TestCrashLoopBreakerSealsAfterThreeStrikes`) — **M1**
- [ ] Transactional `settlement_outbox` + idempotent `credit_ledger.ref_id` across retries & restarts (`TestIdempotentRunAndSettlementOutboxRetry`) — **M1**
- [ ] SSE monotonic `event_seq` reservation + replay/live-buffer deduplication + `Last-Event-ID` resume (`TestSSEReplayAndReconnect`) — **M1**
- [ ] Context derivation (`BuildContext`) + fork dangling-tool-call extension (`PlanFork`) (`TestForkSafetyAndCompaction`) — **M1**
- [ ] `SignupGuardDO` -> Postgres/SQLite atomic rate limiter, single-use invites, cross-provider identity conflict — **M6**
- [ ] `DurableTaskDO` / CF Workflows -> `durable_tasks` + `durable_jobs` (idempotent `agent_deletion` flush-before-wipe, scheduled runs) — **M1** (deletion) / **M2-M5** (rest)
- [ ] `CodemodeSandbox` -> deterministic Go/JS sandbox with monotonic virtual clock, `mulberry32` PRNG, strict `seq` delivery, `attempt_epoch` fencing — **M2**
- [ ] `CamelfsLineageDO` / `ContainerDO` / `ObjectIndexDO` -> `v2/camelfsd` + DB/S3 CAS refs, two-phase delta acks, fork handover, race-free GC — **M4**
- [ ] `VoiceCallDO` -> durable voice charge retry & watchdog reconciliation — **M6**
- [ ] `ChannelDO` -> disabled channel outbox hold & ordered FIFO replay — **M6**
- [ ] `AgentCoreDO` -> `client_token` idempotency & batched TTL expiry — **M5/M6**

### 2. TS Durability Test File Mapping (`v2/tests/*.test.ts` -> Go Tests)
- [ ] `agent-recovery.test.ts` -> M1 `durability_test.go` (crash recovery, slot release, queue) + M3 (parallel delegates under spend limit)
- [ ] `pi-run-recovery.test.ts` -> M1 `durability_test.go` (`TestKillRestartMidTurnNoDuplicateToolOrBilling`, isolated runs, WS reconnect)
- [ ] `agent-teardown.test.ts` -> M1 `api_test.go` / `durability_test.go` (deletion fencing, settlement flush before wipe)
- [ ] `sse-bridge.test.ts` -> M1 `broker_test.go` & `api_test.go` (replay, buffered live events, `Last-Event-ID`)
- [ ] `create-only-put.test.ts` -> M1 `storetest` & `api_test.go` (`If-None-Match: *` concurrency -> 412)
- [ ] `agent-unpinned-parks.test.ts` -> M2 (slot release & `agentMs` pause during parks, abort while parked)
- [ ] `async-webhook-tool.test.ts` -> M2 (202 park, signed callback JWT, fast-callback-before-park race, tombstone dedupe)
- [ ] `ws-tool-parks.test.ts` & `ws-tool-signal.test.ts` -> M2 (parked WS tool across restart, close fails call)
- [ ] `delegate-parks.test.ts` & `pi-signal-waits.test.ts` -> M2 (signal delivery before/after park, `delegate.maxParallel` FIFO)
- [ ] `human-input-lifecycle.test.ts` -> M1/M2 (expiry, supersede, multi-actor)
- [ ] `codemode-park.test.ts` -> M2 (auto-park, journal replay across restart, active-only clock, `Promise.all` wave wake)
- [ ] `workflow-park.test.ts`, `workflow-resume.test.ts`, `workflow-start.test.ts`, `workflow-class-a-1d.test.ts` -> M2 (`attempt_epoch`, `parkWorkflowTx` barrier, `wf.sleep` timers, mutating fail-closed guard, `workflow_replay_divergence`)
- [ ] `workflow-mcp-tasks.test.ts` -> M2 (MCP Tasks `2026-07-28` polling, elicitation, crash Window A/B)
- [ ] `run-verify.test.ts` & `run-verify-e2e.test.ts` -> M2 (verify command idempotency & secret scrubbing)
- [ ] `settlement-outbox.test.ts`, `durable-settlement-and-slots.test.ts`, `run-report-outbox.test.ts` -> M1/M3 (outbox backoff, idempotent ledger, slot release)
- [ ] `admission-queue.test.ts` -> M3 (FIFO drain across worker restarts, no slot stealing)
- [ ] `pending-cost.test.ts`, `starter-credit-and-billing.test.ts`, `onboarding-spend-limits.test.ts`, `stripe-billing.test.ts`, `auto-top-up.test.ts` -> M3
- [ ] `camelfs-vm-recovery.test.ts`, `camelfs-fork-handover-durability.test.ts`, `camelfs-checkpoint-consistency.test.ts`, `camelfs-object-gc.test.ts` -> M4
- [ ] `hosted-mcp-swarm.test.ts`, `swarm-core.test.ts`, `swarm-repos.test.ts` -> M4
- [ ] `openai-automation-workflow.test.ts`, `anthropic-deployment-workflow.test.ts` -> M5
- [ ] `durable-webhook-outbox.test.ts`, `events-dlq.test.ts`, `channel-disabled-outbox.test.ts`, `voice-call-durability.test.ts`, `voice-charge-retry.test.ts`, `oauth-token-single-use.test.ts` -> M6
