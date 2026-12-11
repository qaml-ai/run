# camelRun Go Rewrite Parity & Durability Checklist

Legend: `[ ]` not started, `[~]` partial / in progress, `[x]` implemented and proven by a Go test.

---

## Section A — Public API, Compatibility Adapters & Hosted MCP Parity

### 1. Health, Discovery & Edge
- [x] `GET /healthz`, `GET /v2`, `GET /v2/health` (`v2/worker/src/index.ts:366-368`) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`)
- [x] `GET /v2/version` (`v2/worker/src/index.ts:369`) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`)
- [ ] `GET /v2/health/deep` (`v2/worker/src/index.ts:370-373`) — **M6**
- [x] `GET /v2/.well-known/jwks.json` (`v2/worker/src/index.ts:374`) — **M2** (`TestToolSignerCallbackTokensAndJWKS`, `TestJWKSAndAsyncWebhookCallbackHTTP`)
- [ ] WAG issuers `GET /v2/issuers/:id/.well-known/openid-configuration`, `GET /.well-known/*/v2/issuers/:id`, `GET /v2/issuers/:id/jwks.json` — **M6**
- [ ] Retired v1 edge responses `ALL /v1/*`, `/clients/*` -> `410 V1_OPERATION_RETIRED` — **M6**

### 2. Auth, Tenants, Settings, Tokens, Providers & Models
- [x] Tenant bootstrap `POST /v2/tenants`, `POST /v2/admin/tenants` (`X-Admin-Key`) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestStoreContractMem`)
- [x] Token parsing & verification: `cr_live_<t>.<id>_<sec>`, `agt_tok_<t>.<a>.<sec>`, `cr_repo_<t>.<id>_<sec>` (rejects `?token=` on repo tokens), `X-Admin-Key`, OAuth `aro_` — **M1** (`TestMintAndParseTokens`, `TestAuthenticateRequestAndQueryRepoRejection`, `TestStoreContractMem`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`)
- [x] Scope enforcement (`*`, `member`, `agents` alias, prefix wildcards `<p>:*`, `disallowOAuth`, reserved console key names) — **M1** (`TestScopeGrants`, `TestAssertCanMintScopes`)
- [x] `GET /v2/me` (including `anthropicOrganizationId`, `anthropicWorkspaceId`) — **M1** (`TestAnthropicIdentity`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`)
- [x] `GET /v2/settings`, `PATCH /v2/settings` (`defaultModel`, `setup`, `firstApiKeyRunAt`) — **M1** (`TestStoreContractMem`, `handlers_tenants.go`)
- [x] `POST /v2/tokens`, `GET /v2/tokens`, `DELETE /v2/tokens/:id` (incl. `409 cannot_revoke_active_key`) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestStoreContractMem`)
- [x] `PUT / GET / DELETE /v2/providers/:provider` and `/v2/key-scopes/:scope/providers/:provider`, `DELETE /v2/key-scopes/:scope` (AES-256-GCM vaulted secrets) — **M1** (`TestVaultSealOpenAndRotation`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`)
- [ ] Native credentials `PUT / GET / DELETE /v2/credentials`, `GET /v2/credentials/:key/audit`, `If-None-Match: *` — **M5/M6**
- [~] `GET /v2/models` (`provider`, `q`/`query`, `reasoning`, `keyScope`, `availableOnly`) — **M1** (`TestModelAliasRetirementAndCost`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`; live OpenRouter table & pagination in **M3**)
- [ ] `GET /v2/presets`, `GET /v2/presets/:scope/:name` — **M4/M6**

### 3. Definitions, Environments & Skills
- [~] `PUT / GET / DELETE /v2/definitions/:slug` (`If-None-Match: *` -> 412 `definition_exists`) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestStoreContractMem`; `?secretsFrom=` in **M2**)
- [~] `POST /v2/sandbox/dockerfile` (Dockerfile -> sandbox translator) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`; strict layout validation in **M2**)
- [x] Core environments store `POST / GET / DELETE /v2/environments/:id` — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestStoreContractMem`; snapshot builder in **M2**)
- [x] `GET / PUT / DELETE /v2/skills/:slug{.+}` (flat + slash-namespaced slugs, YAML frontmatter, SHA-256 `contentHash`, 512 KiB cap) — **M2** (`TestS3StoreSkillsSchedulesParksAndWorkflows`, `TestSkillsSchedulesWorkflowsAndTextRunsHTTP`)

### 4. Agents, History, Compaction & Fork
- [x] `PUT /v2/agents/:key` (`If-None-Match: *` -> `412 agent_exists`, definition inheritance, `agentToken`) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestStoreContractMem`)
- [x] `GET /v2/agents` (unpaged top-200 + `counts`, paged `?limit=&cursor=&order=&prefix=&definitionId=`) — **M1** (`handlers_agents.go`, `s3store/agents.go`)
- [x] `GET /v2/agents/:idOrKey` (`model`, `sandbox`, `lastRun`, redacted secrets) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`)
- [x] `PATCH /v2/agents/:idOrKey/model` (CAS `expectedModel`), `PATCH /v2/agents/:idOrKey/spend-limit` (CAS `expectedSpendLimitUsd`) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestStoreContractMem`)
- [x] `DELETE /v2/agents/:idOrKey` (`202` async deletion + `statusUrl`, `?keepRepo=`) & `GET /v2/agents/:idOrKey/deletion` — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestStoreContractMem`)
- [ ] `PUT /v2/agents/:idOrKey/repo` — **M4**
- [x] `GET /v2/agents/:idOrKey/history` (`?after=`, `?before=`, `?limit=`) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestStoreContractMem`)
- [~] `POST /v2/agents/:idOrKey/import-history` (`messages`, `append`, `compaction`) — **M1** (`TestStoreContractMem`; `appendFromAgentId` in **M2**)
- [x] `POST /v2/agents/:idOrKey/compact`, `POST /v2/agents/:idOrKey/reset-context` — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`)
- [x] `POST /v2/agents/:idOrKey/fork` (`key`, `atSeq` with dangling-tool-call safety) — **M1** (`TestStoreContractMem`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`; `atCommit`/`forkRepo` in **M4**)

### 5. Runs, Events, SSE, WebSockets & Inputs
- [x] `POST /v2/agents/:idOrKey/runs` (`prompt`, `actor`, `idempotencyKey`, `whileRunning: queue|steer|reject`, `wait`, `outputSchema`, `maxSteps`, `spendLimitUsd`, `supersedesInputs`) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestOpenAICompatSSETextAndToolCalls`; `verify`/`files` in **M2/M4**)
- [x] `GET /v2/agents/:idOrKey/runs`, `GET /v2/agents/:idOrKey/runs/:runId` (`?by=idempotency-key`) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`)
- [ ] `GET /v2/agents/:idOrKey/runs/:runId/artifacts` (`diff|patch` paged) — **M4**
- [x] `POST /v2/agents/:idOrKey/runs/:runId/cancel`, `POST /v2/agents/:idOrKey/abort` — **M1** (`s3store/runs.go`, `handlers_runs.go`)
- [x] `GET /v2/agents/:idOrKey/events` (JSON page + SSE stream with `: connected`, `retry: 100`, `Last-Event-ID`, `follow=true`, 10s heartbeat) — **M1** (`TestSSEReplayLiveMergeDedupeAndTerminalClose`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`)
- [x] `GET /v2/agents/:idOrKey/ws` (WebSocket live events + bidirectional `register_tools`/`tool_call`/`tool_result` + disconnect fail + stranger guard) — **M2** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestWSToolParkDisconnectStrangerAndRestartHTTP`)
- [x] `GET /v2/agents/:idOrKey/inputs`, `POST /v2/agents/:idOrKey/inputs/:inputId` (approval, `ask_human`, `client: true`, MCP Task elicitation, workflow wait) — **M2** (`TestAskHumanAndClientToolParkResumeAcrossRestart`, `TestMCPTaskPollingAndElicitationAcrossRestart`)
- [x] `POST /v2/tool-callbacks/:callId` (EdDSA JWT authenticated async webhook callback, `200 accepted`/`duplicate`, `401`/`403`, `410 tool_call_closed`) — **M2** (`TestToolSignerCallbackTokensAndJWKS`, `TestJWKSAndAsyncWebhookCallbackHTTP`)
- [~] `POST /v2/runs` (stateless run — `TestV2CoreAPIEndpointsLifecycleAndStreaming`) & `POST /v2/runs/text` (UUIDv4 `Idempotency-Key` dedupe — `TestSkillsSchedulesWorkflowsAndTextRunsHTTP`); `/v2/decisions`, `/v2/coding-tasks`, `/v2/cancel-all` in **M4–M6**

### 6. Tools, Parking, Codemode, Workflows, Schedules & Dreams
- [~] Builtin suites: `files`, `bash`, `web`, `human`, `delegate`, `skills`, `history`, `tool_search`, `codemode` — **M2** (`TestSkillsSchedulesWorkflowsAndTextRunsHTTP`, `TestAskHumanAndClientToolParkResumeAcrossRestart`, `TestDelegateChildRunParkAndNoZeroSpendLimit`); `images`, `swarm`, `browser`, `memory_*` in **M4/M6**
- [x] `SandboxDriver` (`FakeDriver` workspace persistence & `ExecID` receipts + `FlySpritesDriver` HTTP API) — **M2** (`TestFakeDriverAndPathSafety`, `TestFlySpritesDriverHTTP`)
- [x] Custom webhook tools (sync HTTP w/ safe/unsafe replay + async `202` callbacks + `client: true` + WebSocket local tools) — **M2** (`TestAsyncWebhookParkAndResumeAcrossRestart`, `TestAsyncWebhookFastCallbackBeforePark`, `TestWSToolParkDisconnectStrangerAndRestartHTTP`)
- [x] Deterministic JS `codemode` sandbox (pure-Go Sobek) + foreground auto-park/journal replay — **M2** (`TestWorkflowDurableSleepParkResumeAndDeterministicReplay`, `TestWorkflowRealSubprocessSIGKILLParkResume`)
- [x] Workflows (`POST/GET /v2/agents/:id/workflows`, `/cancel`, `/resume`, `POST/GET /v2/workflows`, `/validate`, `wf.*` runtime, journaled clock/`mulberry32` PRNG, `step_cache`, S3 `ParkedWait`, MCP Tasks `2026-07-28`, `wf.sleep`) — **M2** (`TestWorkflowParallelAndMapDeterministicReplay`, `TestWorkflowReplayDivergenceAndEpochFencing`, `TestWorkflowValidateAndBudgetPauseResume`, `TestMCPClientDiscoverSyncAndTasksLifecycle`, `TestMCPTaskPollingAndElicitationAcrossRestart`)
- [x] Schedules (`POST/GET/DELETE /v2/agents/:id/schedules`, IANA DST 5-field cron + intervals) — **M2** (`TestParseAndNextCronDue`, `TestIntervalScheduleFiresOnceAcrossRestart`, `TestSkillsSchedulesWorkflowsAndTextRunsHTTP`)
- [ ] Dreams (`POST /v2/agents/:id/dream`, `/v2/dreams/*`) — **M4/M6**

### 7. Billing, Credits, Metering & Rate Limits
- [~] `POST /v2/billing/credits` (`X-Admin-Key`), `GET /v2/billing` (ledger + balance + `monthSpendUsd`) — **M1** (`TestStoreContractMem`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`; paginated cursor & `monthlyCapControl` in **M3**)
- [ ] `GET /v2/usage`, `PATCH /v2/billing`, Stripe Checkout/webhooks/auto-top-up — **M3**
- [~] OpenRouter at-cost `usage.cost` extraction & catalog price estimates — **M1** (`TestOpenAICompatSSETextAndToolCalls`, `TestModelAliasRetirementAndCost`, `TestKillRestartMidTurnNoDuplicateToolOrBilling`; `/api/v1/generation` poller & live OpenRouter table in **M3**)
- [~] RPM token bucket, busy-agent slots, `spendLimitUsd` checked on arrived spend (`2×` runaway abort) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`, `s3store/runs.go`; sharded ledger/RPM & FIFO `admission_queue` in **M3**)

### 8. camelFS Repos & Swarms (M4)
- [ ] `/v2/repos/*`, content-addressed Git lineages/blobs/grep/diff/restore/fork, `/v2/swarms/*` — **M4**

### 9. Channels, Webhooks, Teams, Evals, Memory/History Stores, Media & Voice (M6)
- [ ] Webhooks, channels (Telegram/Slack/Email), teams, evals, memory/history stores, media, voice calls — **M6**

### 10. Compatibility Adapters & Terraform (M5 & M7)
- [ ] CMA (`/anthropic/v1/*`), OpenAI Agents (`/openai/v1/*`), `terraform-provider-camelrun`, Anthropic TF provider, AgentCore, LangGraph importer — **M5 & M7**

### 11. Hosted MCP, OAuth 2.1, Console & Ops (M6)
- [ ] OAuth 2.1 AS (S3 CAS), Hosted MCP (`/mcp`, `/v2/mcp`, `/v2/agents/:idOrKey/mcp`), Console auth & Ops API — **M6**

---

## Section B — Durability & S3 CAS Invariants Checklist

### 1. Core Architectural Invariants (DO → Go + S3 ObjectStore CAS)
- [x] `ObjectStore` (`MemObjectStore`, `FSObjectStore` cross-process `flock` CAS, pure-Go SigV4 `S3ObjectStore` with `If-None-Match: *`, `If-Match`, `ListObjectsV2`, HTTP `429`/`503` backoff) — **M1** (`TestMemAndFSObjectStores`, `TestS3ObjectStoreSigV4`)
- [x] `TenantDO` isolation, CAS `ledger/head.json` atomic balance + ledger entries, key/secret sealing, CAS updates (`TestStoreContractMem`, `TestStoreContractFSAndCrossHandleFencing`, `TestStoreContractHTTP_S3ObjectStore`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`) — **M1**
- [x] `AgentDO` single-writer serialization + `agents/<aid>/lease.json` monotonic `epoch` + `head.json` `fenceEpoch` rejecting stale zombie workers — **M1** (`TestLeaseFencingRejectsZombieWorker`, `TestStoreContractFSAndCrossHandleFencing`, `TestStoreContractHTTP_S3ObjectStore`)
- [x] `AgentDO` intent-before-exec `steps[]`: `unsafe` tools fail closed on mid-tool crash without re-execution — **M1** (`TestKillRestartMidUnsafeToolFailsClosed`)
- [x] `AgentDO` `safe` tools re-execute cleanly after `SIGKILL` — **M1** (`TestKillRestartMidSafeToolReexecutes`)
- [x] Subprocess `SIGKILL` mid-turn recovery over both `FSObjectStore` and HTTP SigV4 `S3ObjectStore` resumes cleanly with zero duplicated tool calls or double billing — **M1** (`TestKillRestartMidTurnNoDuplicateToolOrBilling`, `TestKillRestartOverHTTP_S3ObjectStore`)
- [x] 3-strike crash-loop breaker (`recovery_crash_loop`) — **M1** (`TestCrashLoopBreakerSealsAfterThreeStrikes`)
- [x] Transactional `outbox/settlements/<hash>.json` written before runnable removal + idempotent `ledger/refs/<hash>.json` settled strictly once even if worker killed before inline drain — **M1** (`TestIdempotentRunAndSettlementOutboxRetry`, `TestKillBeforeOutboxDrainSettlesOnceOnRestart`)
- [x] Batched SSE `eventSeq` + subscribe-before-replay deduplication + `Last-Event-ID` resume — **M1** (`TestSSEReplayLiveMergeDedupeAndTerminalClose`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`)
- [x] Context derivation (`BuildContext`) + fork dangling-tool-call extension (`ForkAgent`) — **M1** (`TestStoreContractMem`)
- [x] Durable minute-bucketed `timers/<YYYYMMDDHHMM>/` CAS claims & `agent_deletion` async job completion — **M1** (`TestStoreContractMem`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`)
- [x] `CodemodeSandbox` -> pure-Go Sobek VM with monotonic journaled virtual `Date`, `mulberry32` PRNG, strict `DeliverySeq` replay ordering, `AttemptEpoch` fencing, `workflow_replay_divergence`, unbilled S3 CAS `ParkedWait`s (`agents/<aid>/parks/`) — **M2** (`TestWorkflowDurableSleepParkResumeAndDeterministicReplay`, `TestWorkflowRealSubprocessSIGKILLParkResume`, `TestWorkflowParallelAndMapDeterministicReplay`, `TestWorkflowReplayDivergenceAndEpochFencing`)
- [ ] `CamelfsLineageDO` / `ContainerDO` / `ObjectIndexDO` -> `v2/camelfsd` + S3 CAS refs, two-phase delta acks, fork handover, race-free GC — **M4**
- [ ] `SignupGuardDO`, `VoiceCallDO`, `ChannelDO`, `AgentCoreDO` -> S3 CAS objects — **M5/M6**

### 2. TS Durability Test File Mapping (`v2/tests/*.test.ts` -> Go Tests)
- [x] `pi-run-recovery.test.ts` -> `TestKillRestartMidTurnNoDuplicateToolOrBilling`, `TestKillRestartOverHTTP_S3ObjectStore`, `TestKillRestartMidUnsafeToolFailsClosed`, `TestKillRestartMidSafeToolReexecutes`, `TestLeaseFencingRejectsZombieWorker`, `TestCrashLoopBreakerSealsAfterThreeStrikes` — **M1**
- [x] `sse-bridge.test.ts` -> `TestSSEReplayLiveMergeDedupeAndTerminalClose`, `TestV2CoreAPIEndpointsLifecycleAndStreaming` — **M1**
- [x] `create-only-put.test.ts` -> `TestStoreContractMem`, `TestV2CoreAPIEndpointsLifecycleAndStreaming` (`If-None-Match: *` -> 412) — **M1**
- [~] `agent-recovery.test.ts` & `agent-teardown.test.ts` -> M1 crash recovery & async `DELETE` (`TestV2CoreAPIEndpointsLifecycleAndStreaming`); parallel delegates / full cleanup sweeps in **M3**
- [~] `settlement-outbox.test.ts` -> M1 outbox idempotency (`TestIdempotentRunAndSettlementOutboxRetry`, `TestKillBeforeOutboxDrainSettlesOnceOnRestart`); backoff / starter credit edge cases in **M3**
- [x] `agent-unpinned-parks.test.ts` & `async-webhook-tool.test.ts` -> `TestAsyncWebhookParkAndResumeAcrossRestart`, `TestAsyncWebhookFastCallbackBeforePark`, `TestToolSignerCallbackTokensAndJWKS`, `TestJWKSAndAsyncWebhookCallbackHTTP` (unbilled park wait, concurrency slot released) — **M2**
- [x] `ws-tool-parks.test.ts` & `ws-tool-signal.test.ts` -> `TestWSToolParkDisconnectStrangerAndRestartHTTP` (disconnect fails call, stranger socket ignored, restart continuity) — **M2**
- [x] `human-input-lifecycle.test.ts` & `delegate-parks.test.ts` -> `TestAskHumanAndClientToolParkResumeAcrossRestart`, `TestDelegateChildRunParkAndNoZeroSpendLimit` — **M2**
- [x] `codemode-park.test.ts`, `workflow-park.test.ts`, `workflow-resume.test.ts`, `workflow-mcp-tasks.test.ts`, `schedules.test.ts` -> `TestWorkflowDurableSleepParkResumeAndDeterministicReplay`, `TestWorkflowRealSubprocessSIGKILLParkResume`, `TestWorkflowParallelAndMapDeterministicReplay`, `TestWorkflowReplayDivergenceAndEpochFencing`, `TestWorkflowValidateAndBudgetPauseResume`, `TestMCPTaskPollingAndElicitationAcrossRestart`, `TestIntervalScheduleFiresOnceAcrossRestart` — **M2**
- [ ] M3–M6 durability suites (`admission-queue`, `pending-cost`, `camelfs-*`, `swarm-*`, `durable-webhook-outbox`, `voice-call-*`, `oauth-token-single-use`) — **M3–M6**
