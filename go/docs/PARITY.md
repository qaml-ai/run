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
- [x] `PUT / GET / DELETE /v2/providers/:provider` and `/v2/key-scopes/:scope/providers/:provider`, `DELETE /v2/key-scopes/:scope` (AES-256-GCM vaulted secrets, `ALLOW_DEV_VAULT_SECRET` defaults `false`) — **M1** (`TestVaultSealOpenAndRotation`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestConfigDefaultsAndValidation`)
- [ ] Native credentials `PUT / GET / DELETE /v2/credentials`, `GET /v2/credentials/:key/audit`, `If-None-Match: *` — **M5/M6**
- [~] `GET /v2/models` (`provider`, `q`/`query`, `reasoning`, `keyScope`, `availableOnly`) — **M1** (`TestModelAliasRetirementAndCost`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`; live OpenRouter `/v2/models` table surfacing & pagination in **M3**)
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
- [x] `POST /v2/agents/:idOrKey/compact`, `POST /v2/agents/:idOrKey/reset-context` (LLM compaction with continuous lease renewal, BYOK billing respect, and explicit `compaction_failed` error without fake fallback) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestCompactionFailsLoudlyAndHonorsBYOK`)
- [x] `POST /v2/agents/:idOrKey/fork` (`key`, `atSeq` with dangling-tool-call safety) — **M1** (`TestStoreContractMem`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`; `atCommit`/`forkRepo` in **M4**)

### 5. Runs, Events, SSE, WebSockets & Inputs
- [x] `POST /v2/agents/:idOrKey/runs` (`prompt`, `actor`, `idempotencyKey`, `whileRunning: queue|steer|reject`, `wait`, `outputSchema`, `maxSteps`, `spendLimitUsd`, `supersedesInputs`) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestOpenAICompatSSETextAndToolCalls`; `verify`/`files` in **M2/M4**)
- [x] `GET /v2/agents/:idOrKey/runs`, `GET /v2/agents/:idOrKey/runs/:runId` (`?by=idempotency-key`) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`)
- [ ] `GET /v2/agents/:idOrKey/runs/:runId/artifacts` (`diff|patch` paged) — **M4**
- [x] `POST /v2/agents/:idOrKey/runs/:runId/cancel`, `POST /v2/agents/:idOrKey/abort` — **M1** (`s3store/runs.go`, `handlers_runs.go`)
- [x] `GET /v2/agents/:idOrKey/events` (JSON page + SSE stream with `: connected`, `retry: 100`, `Last-Event-ID`, `follow=true`, 10s heartbeat, ephemeral `text_delta`, lossless archived segment replay) — **M1** (`TestSSEReplayLiveMergeDedupeAndTerminalClose`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestBoundedHeadLosslessEventArchiveAndMissingSegmentError`)
- [x] `GET /v2/agents/:idOrKey/ws` (WebSocket live events + bidirectional `register_tools`/`tool_call`/`tool_result` + disconnect fail + stranger guard + clean restart after `SIGKILL`) — **M2** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestWSToolParkDisconnectStrangerAndRestartHTTP`, `TestM2RealSIGKILLWebSocketServerRestart`)
- [x] `GET /v2/agents/:idOrKey/inputs`, `POST /v2/agents/:idOrKey/inputs/:inputId` (approval, `ask_human`, `client: true`, MCP Task elicitation, workflow wait) — **M2** (`TestAskHumanAndClientToolParkResumeAcrossRestart`, `TestMCPTaskPollingAndElicitationAcrossRestart`, `TestM2RealSIGKILLAskHumanPark`)
- [x] `POST /v2/tool-callbacks/:callId` (EdDSA JWT authenticated async webhook callback, `200 accepted`/`duplicate`, `401`/`403`, `410 tool_call_closed`) — **M2** (`TestToolSignerCallbackTokensAndJWKS`, `TestJWKSAndAsyncWebhookCallbackHTTP`)
- [~] `POST /v2/runs` (stateless run — `TestV2CoreAPIEndpointsLifecycleAndStreaming`) & `POST /v2/runs/text` (UUIDv4 `Idempotency-Key` dedupe — `TestSkillsSchedulesWorkflowsAndTextRunsHTTP`); `/v2/decisions`, `/v2/coding-tasks`, `/v2/cancel-all` in **M4–M6**

### 6. Tools, Parking, Codemode, Workflows, Schedules & Dreams
- [~] Builtin suites: `files`, `bash`, `web_fetch` (DNS+redirect `netguard` SSRF-protected incl. `0.0.0.0/8`, `198.18/15`, `240/4`, `64:ff9b::/96`), `human`, `delegate`, `skills`, `history`, `tool_search`, `codemode` — **M2/M2.5+** (`TestSkillsSchedulesWorkflowsAndTextRunsHTTP`, `TestAskHumanAndClientToolParkResumeAcrossRestart`, `TestDelegateChildRunParkAndNoZeroSpendLimit`, `TestSSRFBlocksPrivateIPsAndLoopbackRedirects`, `TestMCPClientSSRFBlocksResolvedPrivateIPsAndRedirects`); `images`, `swarm`, `browser`, `memory_*` in **M4/M6**
- [ ] `web_search` built-in tool — returns explicit `web_search_unavailable` error until external search provider is integrated (`TestWebSearchReturnsUnavailableError`)
- [x] `SandboxDriver` (`ContainerDriver` over Docker/Moby Engine HTTP API `/v1.44` with configurable `runc`/`runsc`/`kata` runtime, hardened security defaults, `os.Root` workspace safety, configured as default driver; unknown drivers rejected; local `FakeDriver` requires explicit `CAMELRUN_SANDBOX_DRIVER=fake` AND `CAMELRUN_ALLOW_DEV_FAKE_SANDBOX=true` and strips server environment secrets) — **M2/M2.5+** (`TestFakeDriverAndPathSafety`, `TestContainerDriverLifecycleAndSecurityDefaults`, `TestContainerDriverExecStreamTimeoutAndReceipts`, `TestContainerDriverWorkspaceTraversalAndSymlinks`, `TestContainerDriverRealDockerSmoke`, `TestFakeDriverStripsServerEnvironmentSecrets`, `TestNewDriverRejectsUnknown`)
- [x] Custom webhook tools (sync HTTP w/ safe/unsafe replay & DNS/redirect SSRF guards + async `202` callbacks + `client: true` + WebSocket local tools) — **M2** (`TestAsyncWebhookParkAndResumeAcrossRestart`, `TestAsyncWebhookFastCallbackBeforePark`, `TestWSToolParkDisconnectStrangerAndRestartHTTP`, `TestM2RealSIGKILLWebhookParkAndCallback`)
- [x] Deterministic JS `codemode` sandbox (pure-Go Sobek) + foreground auto-park/journal replay — **M2** (`TestWorkflowDurableSleepParkResumeAndDeterministicReplay`, `TestWorkflowRealSubprocessSIGKILLParkResume`)
- [x] Workflows (`POST/GET /v2/agents/:id/workflows`, `/cancel`, `/resume`, `POST/GET /v2/workflows`, `/validate`, `wf.*` runtime, journaled clock/`mulberry32` PRNG, `step_cache`, S3 `ParkedWait`, MCP Tasks `2026-07-28`, `wf.sleep`) — **M2** (`TestWorkflowParallelAndMapDeterministicReplay`, `TestWorkflowReplayDivergenceAndEpochFencing`, `TestWorkflowValidateAndBudgetPauseResume`, `TestMCPClientDiscoverSyncAndTasksLifecycle`, `TestMCPTaskPollingAndElicitationAcrossRestart`, `TestM2RealSIGKILLMCPTaskPollAndElicitation`)
- [x] Schedules (`POST/GET/DELETE /v2/agents/:id/schedules`, IANA DST 5-field cron + intervals) — **M2** (`TestParseAndNextCronDue`, `TestIntervalScheduleFiresOnceAcrossRestart`, `TestSkillsSchedulesWorkflowsAndTextRunsHTTP`, `TestM2RealSIGKILLIntervalSchedule`)
- [ ] Dreams (`POST /v2/agents/:id/dream`, `/v2/dreams/*`) — **M4/M6**

### 7. Billing, Credits, Metering & Rate Limits
- [~] `POST /v2/billing/credits` (`X-Admin-Key`), `GET /v2/billing` (ledger + balance + `monthSpendUsd`) — **M1** (`TestStoreContractMem`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`; paginated cursor & `monthlyCapControl` in **M3**)
- [ ] `GET /v2/usage`, `PATCH /v2/billing`, Stripe Checkout/webhooks/auto-top-up, `GET/POST /v2/admin/pending-costs` — **M3**
- [~] OpenRouter at-cost billing: honors `usage.cost`, queues missing platform costs in `pending_costs` + polls `/api/v1/generation`, blocks on `model_cost_unresolved`, rejects unknown-price models with `model_price_unknown` (no hardcoded fallback rates; no catalog estimate as final charge) — **M1/M2** (`TestOpenAICompatSSETextAndToolCalls`, `TestModelAliasRetirementAndCost`, `TestOpenRouterPendingCostLifecycleAndModelPriceUnknown`; `pricing.go` VM/agent-time/reprice & pending-costs admin API in **M3**)
- [~] RPM token bucket, atomic CAS busy-agent concurrency slots with `SlotToken`, `spendLimitUsd` checked on arrived spend (`2×` runaway abort) — **M1** (`TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestAtomicConcurrencySlotsAndFencedJobs`; sharded ledger/RPM & FIFO `admission_queue` in **M3**)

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
- [x] `ObjectStore` (`MemObjectStore`, `FSObjectStore` cross-process `flock` CAS, pure-Go SigV4 `S3ObjectStore` with `If-None-Match: *`, `If-Match`, `ListObjectsV2`, HTTP `429`/`503` ctx-respecting backoff, thin S3 Express `CreateSession` folded into `S3ObjectStore` w/ sorted no-`start-after` directory listing, and `AzureBlobObjectStore` SharedKey w/ empty 0-byte `Content-Length` signing, Azurite path-style resource canonicalization, server-side `NextMarker` pagination, distinct lease conflict errors, and optional native `comp=lease`; fleet durability & tiered mode deleted after real-cloud ZRS/Express bakeoff) — **M1/M2.5+** (`TestMemAndFSObjectStores`, `TestS3ObjectStoreSigV4`, `TestS3ExpressObjectStoreCreateSessionAndCAS`, `TestS3ExpressListNoStartAfterUnorderedMultiPage`, `TestS3ExpressMockWithS3StoreTimersAndScans`, `TestAzureBlobObjectStoreSharedKeyCASAndLeases`, `TestAzureSharedKeyStringToSignSpec`, `TestAzureBlobObjectStoreCASListMarkerAndErrorCodes`)
- [x] Signed 1-hop HMAC owner routing (target-node-bound HMAC, 32-byte min secret, fail-closed `503 owner_unavailable` on ambiguous mutating forwards, `413` body limit >4 MiB, `Idempotency-Key` safe retries, complete-frame `lastSeq` SSE proxy fallback to S3 replay) & adaptive idle polling backoff w/ due-timer sleep — **M2.5+** (`TestPeerHMACAuthSkewReplayTargetAndMinSecret`, `TestRegistryDiscoveryAndOwnerResolution`, `TestM25OwnerRoutingAndSSEProxyFallback`, `TestOwnerRoutingForwardTimeoutDoesNotDuplicateRun`, `TestOwnerRouting502ReturnsRetryableNoDuplicate`, `TestOwnerRoutingStaleHeaderFallsBackOnlyWhenUnownedOrLocal`, `TestOwnerRoutingRejectsOver4MiBWith413`, `TestSSEProxyMidFrameDeathDoesNotAdvanceLastSeqOrCorruptFrame`, `TestWorkerIdleBackoffReducesListRateAndWakesPromptly`, `TestWorkerTimerLoopSleepsUntilNextKnownDue`)
- [x] `TenantDO` isolation, CAS `ledger/head.json` atomic balance + ledger entries + pre-eviction `ledger/refs` markers (`RecentRefIDs` cap 1024), key/secret sealing, atomic CAS `concurrency.json` slots with `SlotToken` — **M1** (`TestStoreContractMem`, `TestStoreContractFSAndCrossHandleFencing`, `TestStoreContractHTTP_S3ObjectStore`, `TestAtomicConcurrencySlotsAndFencedJobs`)
- [x] `AgentDO` single-writer serialization + `agents/<aid>/lease.json` strictly monotonic `epoch` (conditional release zeroes `expiresAt` without deleting `lease.json`) + `head.json` (`fenceOwner`, `fenceEpoch`) rejecting zombie workers on all writes, events, parks, terminals, and stale releases; bounded per-call `RenewAgentLease` deadline + expiry watchdog cancelling tools cleanly before TTL — **M1/M2/M2.5+** (`TestLeaseFencingRejectsZombieWorker`, `TestLeaseMonotonicEpochAndZombieRejectionAfterRelease`, `TestLeaseRenewalTransientFailureCancelsBeforeTTL`, `TestLeaseRenewalHangingStoreCancelsBeforeExpiry`, `TestLeaseRenewalHangingS3503RetriesRespectsDeadline`, `TestStoreContractFSAndCrossHandleFencing`)
- [x] `AgentDO` intent-before-exec `steps[]`: `unsafe` tools fail closed on mid-tool crash without re-execution; `safe` tools re-execute cleanly — **M1** (`TestKillRestartMidUnsafeToolFailsClosed`, `TestKillRestartMidSafeToolReexecutes`)
- [x] Subprocess `SIGKILL` mid-turn recovery over both `FSObjectStore` and HTTP SigV4 `S3ObjectStore` resumes cleanly with zero duplicated tool calls or double billing; 3-strike crash-loop breaker (`recovery_crash_loop`) — **M1** (`TestKillRestartMidTurnNoDuplicateToolOrBilling`, `TestKillRestartOverHTTP_S3ObjectStore`, `TestCrashLoopBreakerSealsAfterThreeStrikes`)
- [x] Transactional settlement & crash reconciliation: `PendingSettlements` stored inside terminal/compaction `head.json` CAS (`CommitCompactionFenced`, `CommitRunTerminalFenced`) + post-CAS idempotency/runnable marker & outbox materialization repaired by `ReconcileActiveAgents`, `RecordPendingCost` retry + fail-loudly on persistent failure; fault-injected kill-points at commit boundaries recover strictly once — **M1/M2/M2.5+** (`TestIdempotentRunAndSettlementOutboxRetry`, `TestKillBeforeOutboxDrainSettlesOnceOnRestart`, `TestFaultInjectionKillPointsBetweenWrites`, `TestRecordPendingCostTransientErrorRetriesAndPersistentErrorFailsRun`, `TestCompactionSettlementOutboxDurabilityAndNoDoubleCharge`)
- [x] Bounded `head.json` (`Segments` & `EventSegments` roll over into immutable `JournalArchiveKey` & `EventArchiveKey` manifest chains) + lossless paginated SSE/event replay failing loudly on missing archived segments + subscribe-before-replay dedupe + ephemeral `text_delta` — **M1/M2** (`TestSSEReplayLiveMergeDedupeAndTerminalClose`, `TestBoundedHeadLosslessEventArchiveAndMissingSegmentError`)
- [x] Context derivation (`BuildContext`) + fork dangling-tool-call extension (`ForkAgent`) — **M1** (`TestStoreContractMem`)
- [x] Canonical `jobs/<hash>.json` + 16-shard `queue/runnable/<0..f>/` & `timers/<0..f>/` minute-bucketed indexes with cursor scan (no head-of-line starvation >100 items), owner+`ClaimSeq` fenced `CompleteJobFenced`/`FailJobFenced`, atomic retry state+timer transition, duplicate `EnqueueJob` guard — **M1/M2** (`TestStoreContractMem`, `TestAtomicConcurrencySlotsAndFencedJobs`, `TestCursorPaginatedScansNoStarvationOver100`, `TestMultiWorkerScaleOutOverHTTPS3`)
- [x] Multi-worker horizontal scale-out over pure HTTP S3 (`4` OS processes, `54` concurrent sync/async/timeout/schedule runs, `3` real `SIGKILL`s + restarts, strict `concurrency_limit`, `16` runnable + timer shards, exact billing, cross-worker JSON/SSE parity) — **M2** (`TestMultiWorkerScaleOutOverHTTPS3`)
- [x] `CodemodeSandbox` -> pure-Go Sobek VM with monotonic journaled virtual `Date`, `mulberry32` PRNG, strict `DeliverySeq` replay ordering, `AttemptEpoch` fencing, `workflow_replay_divergence`, unbilled S3 CAS `ParkedWait`s (`agents/<aid>/parks/`), CAS-before-cleanup park transitions — **M2** (`TestWorkflowDurableSleepParkResumeAndDeterministicReplay`, `TestWorkflowRealSubprocessSIGKILLParkResume`, `TestWorkflowParallelAndMapDeterministicReplay`, `TestWorkflowReplayDivergenceAndEpochFencing`)
- [ ] `CamelfsLineageDO` / `ContainerDO` / `ObjectIndexDO` -> `v2/camelfsd` + S3 CAS refs, two-phase delta acks, fork handover, race-free GC — **M4**
- [ ] `SignupGuardDO`, `VoiceCallDO`, `ChannelDO`, `AgentCoreDO` -> S3 CAS objects — **M5/M6**

### 2. TS Durability Test File Mapping (`v2/tests/*.test.ts` -> Go Tests)
- [x] `pi-run-recovery.test.ts` -> `TestKillRestartMidTurnNoDuplicateToolOrBilling`, `TestKillRestartOverHTTP_S3ObjectStore`, `TestKillRestartMidUnsafeToolFailsClosed`, `TestKillRestartMidSafeToolReexecutes`, `TestLeaseFencingRejectsZombieWorker`, `TestLeaseMonotonicEpochAndZombieRejectionAfterRelease`, `TestLeaseRenewalTransientFailureCancelsBeforeTTL`, `TestCrashLoopBreakerSealsAfterThreeStrikes` — **M1**
- [x] `sse-bridge.test.ts` -> `TestSSEReplayLiveMergeDedupeAndTerminalClose`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestBoundedHeadLosslessEventArchiveAndMissingSegmentError` — **M1**
- [x] `create-only-put.test.ts` -> `TestStoreContractMem`, `TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestFaultInjectionKillPointsBetweenWrites` (`If-None-Match: *` -> 412, post-CAS idempotency) — **M1**
- [~] `agent-recovery.test.ts` & `agent-teardown.test.ts` -> crash recovery, `ReconcileActiveAgents`, & async `DELETE` (`TestV2CoreAPIEndpointsLifecycleAndStreaming`, `TestFaultInjectionKillPointsBetweenWrites`); parallel delegates / full cleanup sweeps in **M3**
- [~] `settlement-outbox.test.ts` -> outbox idempotency & transactional head outbox (`TestIdempotentRunAndSettlementOutboxRetry`, `TestKillBeforeOutboxDrainSettlesOnceOnRestart`, `TestFaultInjectionKillPointsBetweenWrites`); full M3 settlement suite in **M3**
- [x] `agent-unpinned-parks.test.ts` & `async-webhook-tool.test.ts` -> `TestAsyncWebhookParkAndResumeAcrossRestart`, `TestAsyncWebhookFastCallbackBeforePark`, `TestM2RealSIGKILLWebhookParkAndCallback`, `TestToolSignerCallbackTokensAndJWKS`, `TestJWKSAndAsyncWebhookCallbackHTTP` (real `SIGKILL`, unbilled park wait, CAS-before-cleanup, concurrency slot released) — **M2**
- [x] `ws-tool-parks.test.ts` & `ws-tool-signal.test.ts` -> `TestWSToolParkDisconnectStrangerAndRestartHTTP`, `TestM2RealSIGKILLWebSocketServerRestart` (disconnect fails call, stranger socket ignored, real `SIGKILL` restart continuity) — **M2**
- [x] `human-input-lifecycle.test.ts` & `delegate-parks.test.ts` -> `TestAskHumanAndClientToolParkResumeAcrossRestart`, `TestM2RealSIGKILLAskHumanPark`, `TestDelegateChildRunParkAndNoZeroSpendLimit`, `TestM2RealSIGKILLDelegatePark` — **M2**
- [x] `codemode-park.test.ts`, `workflow-park.test.ts`, `workflow-resume.test.ts`, `workflow-mcp-tasks.test.ts`, `schedules.test.ts` -> `TestWorkflowDurableSleepParkResumeAndDeterministicReplay`, `TestWorkflowRealSubprocessSIGKILLParkResume`, `TestWorkflowParallelAndMapDeterministicReplay`, `TestWorkflowReplayDivergenceAndEpochFencing`, `TestWorkflowValidateAndBudgetPauseResume`, `TestMCPTaskPollingAndElicitationAcrossRestart`, `TestM2RealSIGKILLMCPTaskPollAndElicitation`, `TestIntervalScheduleFiresOnceAcrossRestart`, `TestM2RealSIGKILLIntervalSchedule` — **M2**
- [~] `pending-cost.test.ts` -> `TestOpenRouterPendingCostLifecycleAndModelPriceUnknown` (`usage.cost`, `/api/v1/generation` poller, `model_cost_unresolved`, `model_price_unknown`; admin pending-cost endpoints & live OpenRouter table in **M3**)
- [ ] M3–M6 durability suites (`admission-queue`, `camelfs-*`, `swarm-*`, `durable-webhook-outbox`, `voice-call-*`, `oauth-token-single-use`) — **M3–M6**
