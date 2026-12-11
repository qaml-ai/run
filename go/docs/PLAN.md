# camelRun Go Rewrite Architecture & Plan (`github.com/qaml-ai/run/go`)

## 1. Codebase Measurements (Baseline `origin/next` @ `716af4559`)

| Area | Files | Lines | Notes |
| --- | ---: | ---: | --- |
| `v2/worker/src` | 442 | 182,246 | Hono routes, 13 DOs, Workflows, pi-durable integration, compat facades, Hosted MCP |
| `v2/ingress` | 6 | 2,614 | Edge console proxy, `/ops` door, `/v1` retirement |
| `v2/ops-mcp` | 5 | 350 | Operator MCP server |
| `v2/camelfsd` (Go) | 89 | 30,305 | Content-addressed Git-like repos, `camelfsd`, `camelfs-cf-containerd`, FUSE/overlay |
| `v2/tests` | 501 | 170,087 | Miniflare/workerd E2E + durability + onboarding suites |
| `conformance` | 18 | 11,542 | Anthropic SDK (200), OpenAI SDK (107), Anthropic TF provider (48) |
| `console/web` | 166 | 35,670 | React console SPA + ops UI |
| `terraform-provider-camelrun` (Go) | 23 | 5,539 | 9 resources, 5 data sources over `/v2/*` |

---

## 2. Portable Design & Justification (Zero Cloudflare Primitives, Zero `pi-durable`)

### 2.1 System of Record: PostgreSQL (`pgx/v5`) + SQLite (`modernc.org/sqlite`)
- **Production**: PostgreSQL via `github.com/jackc/pgx/v5/pgxpool`. Single-database ACID transactions across tenants, agents, runs, entries, leases, credit ledger, and durable jobs eliminate cross-DO RPC partial-failure windows and outbox reconciliation gaps where appropriate, while keeping outboxes for external deliveries (webhooks, OpenRouter async generation lookups, cross-service sync).
- **Dev / Test Default**: Pure-Go SQLite (`modernc.org/sqlite`) with `WAL` mode, `busy_timeout=10000`, and `foreign_keys=ON`. Keeps unit, API, and multi-process `SIGKILL` crash tests sub-second with zero external DB server, while exercising real multi-process file locking and ACID persistence. Both drivers implement `internal/store.Store` and run the shared `storetest` contract suite.

### 2.2 Single-Writer Serialization & Lease Fencing (Replaces DO Single-Threaded Isolation)
- Cloudflare Durable Objects enforce one logical writer per `agentId` or `tenantId`. In Go, multiple API/worker replicas may run concurrently.
- **Per-Agent Fencing**: Table `agent_leases(agent_id PK, owner_id, epoch, expires_at)` plus `pg_advisory_xact_lock(hashtext(agent_id))` on Postgres (and `BEGIN IMMEDIATE` on SQLite). Acquiring a lease checks `expires_at <= now` (or matching `owner_id`), increments `epoch` monotonically, and returns `AgentLease{AgentID, OwnerID, Epoch}`.
- **Fenced Commits**: Every engine mutation (`CreateRunStepFenced`, `UpdateRunStepFenced`, `CommitModelTurnFenced`, `CommitToolResultFenced`, `CommitRunTerminalFenced`, `AppendEntryFenced`) asserts `WHERE agent_id = $1 AND owner_id = $2 AND epoch = $3` inside the SQL transaction. If a paused worker wakes up after its lease expired and another worker incremented `epoch`, all stale writes fail immediately with `ErrLeaseLost`, preventing split-brain corruption or duplicate tool calls.

### 2.3 Durable Queue & Timers (Replaces `AlarmJobs`, `EVENTS_QUEUE`, `compat_timers`, Workflows)
- Table `durable_jobs(id PK, kind, key, payload_json, state, run_at, attempts, max_attempts, locked_by, locked_until, created_at, updated_at)`.
- **Postgres**: claimed via `UPDATE ... WHERE id = (SELECT id FROM durable_jobs ... FOR UPDATE SKIP LOCKED LIMIT N)`.
- **SQLite**: claimed atomically inside `BEGIN IMMEDIATE`.
- Handles delayed timers (`wf.sleep`), cron/interval schedules, async `agent_deletion` steps, webhook deliveries (with exponential backoff and dead-letter retention), and stalled-run watchdogs.

### 2.4 Fresh Go Agent Loop (Replaces `@earendil-works/pi-durable`)
No code from `pi/` or `pi-durable` is ported. Instead, `internal/engine` implements a clean explicit state machine over 6 tables (`runs`, `run_steps`, `agent_entries`, `agent_events`, `agent_inputs`, `agent_steers`):
1. **Intent-before-exec**: Before calling a tool, `run_steps` transitions `pending -> running` (`attempts++`) in SQLite/Postgres.
   - `replay_policy = "unsafe"` (side-effecting tools, default for webhooks/bash): if the worker is `SIGKILL`'d mid-tool, recovery sees `status = 'running'` and fails closed (`interrupted` synthetic tool result) instead of re-executing.
   - `replay_policy = "safe"` (idempotent read tools): resets `running -> pending` and executes cleanly.
2. **Turn boundary & steers**: Model call steps commit `AssistantEntry` + `usage` + `pending` child `tool_call` steps atomically (`CommitModelTurnFenced`). Queued steers in `agent_steers` drain strictly at the `postTools` boundary before the next model request.
3. **Crash-loop breaker**: `agents.crash_strikes` counts consecutive recovery openings within a 15-minute window while a run is `running`; at 3 strikes it seals (`recovery_crash_loop`) and fails the run safely.
4. **Context derivation**: `BuildContext` walks from the latest `compaction` or `reset` `head_seq`, orders tool results directly after their `assistant` calls, and synthesizes error results for any dangling call so providers never reject history after crashes or forks.
5. **Atomic settlement**: `CommitRunTerminalFenced` writes terminal run state, `settlement_outbox` row (`ref_id = "run:" + runId`), durable terminal event, and releases `active_slots` in a **single** SQL transaction.

### 2.5 Billing, Idempotent Settlement & Spend Limits
- **Zero up-front reservations**: Matching `AGENTS.md`, `spendLimitUsd` is never reserved up front and never handed out as fractional budgets that starve parallel delegates. Admission checks positive platform funds (or starter/infra credit) and monthly cap; live spend is checked against actual accumulated `costUsd` before each model/tool turn, with runaway stopped at `2x`.
- **Exactly-once settlement**: `settlement_outbox` delivers to `Store.SettleUsage`, which inserts `credit_ledger(tenant_id, ref_id UNIQUE)` with `ON CONFLICT DO NOTHING` and debits `tenants.balance_usd` + `usage_daily` + `usage_agent_daily` **only** when the ledger insert succeeds.

### 2.6 Object Storage & Sandboxes
- **ObjectStore (`internal/store/blob.go`)**: Minimal `Put`, `PutIfNotExists`, `PutIfMatch` (ETag CAS for OAuth single-use codes/tokens), `Get`, `GetRange`, `Head`, `Delete`. Implemented for in-memory (`MemObjectStore`), local filesystem (`FSObjectStore`), and pure-Go AWS SigV4 S3/R2/MinIO (`S3ObjectStore`).
- **camelFS (M4)** & **Sandboxes (M2)**: Reuse existing Go packages in `v2/camelfsd` (`internal/store`, `internal/repo`, `internal/vm`, `internal/cfcontainer` promoted/shared) and implement `SandboxDriver` for Fly Sprites/Machines alongside a fast local/fake driver for tests.

---

## 3. Durable Object → Go Equivalent Mapping & Invariants

| Cloudflare DO / Primitive | Go Equivalent | Key Invariants Preserved |
| --- | --- | --- |
| `TenantDO` (`tenant-do.ts`) | `internal/store` (`tenants`, `api_keys`, `provider_keys`, `credit_ledger`, `active_slots`, `rate_buckets`, `admission_queue`, `webhooks`, `definitions`, `skills`, `repos`, `repo_tokens`, `channels`, `compat_docs`) | Per-tenant isolation, `cr_live_`/`agt_tok_`/`cr_repo_` SHA-256 verification, AES-256-GCM vaulted secrets, idempotent `credit_ledger.ref_id`, FIFO `admission_queue`, token-bucket RPM, `If-None-Match: *` create-only CAS |
| `AgentDO` (`agent-do.ts`) | `internal/engine` + `agent_leases`, `runs`, `run_steps`, `agent_entries`, `agent_events`, `agent_inputs`, `agent_steers`, `settlement_outbox`, `workflow_runs`, `step_cache`, `workflow_waits`, `parked_waits` | Single-writer `agent_leases` + `epoch` fencing, intent-before-exec `run_steps`, 3-strike crash-loop breaker, `EVENTS_RETAINED` replay ring + monotonic `event_seq`, `postTools` steer drain, unpinned parks (`input_required` releases slot & pauses `agentMs`) |
| `VoiceCallDO` (`voice-call-do.ts`) | `voice_calls` + `voice_charges` + `durable_jobs` (M6) | Single-writer lease per call, persistent charge retry via `credit_ledger` idempotency keys, watchdog & ask-agent reconciliation |
| `ChannelDO` (`channels/channel-do.ts`) | `channels` + `channel_inbox`/`channel_outbox` + `durable_jobs` (M6) | Per-target FIFO outbox, dedupe keys, disabled channel inbox drop & outbox hold |
| `CamelfsLineageDO` (`camelfs/lineage-do.ts`) | `v2/camelfsd` `repo.Engine` + Postgres/SQLite + S3 `ObjectStore` (M4) | Content-addressed SHA-256 trees/commits/blobs, CAS refs + fencing `lease_epoch`, two-phase delta acks, fork handover durability |
| `CamelfsContainerDO` (`camelfs/container-do.ts`) | `SandboxDriver` (Fly Sprites/Machines + `camelfs-cf-containerd` / local driver) (M2/M4) | Policy-isolated VMs (network/readonly/env/size), idempotent `exec_id` receipts, idle reaping while never reaping active `busy_until` commands |
| `CamelfsObjectIndexDO` (`camelfs/object-index.ts`) | `camelfs_object_owners` + `camelfs_condemned` + `durable_jobs` GC sweep (M4) | Race-free `register` vs `sweep` (revives condemned objects atomically in SQL tx) |
| `SignupGuardDO` (`signup-guard-do.ts`) | `auth_attempts`, `signup_invites`, `invite_claims`, `signup_reservations` | Atomic sliding-window rate limits, single-use invites, cross-provider identity conflict check |
| `AgentCoreDO` (`compat/agentcore/store.ts`) | `agentcore_memories`, `agentcore_events`, `agentcore_records` (TSVECTOR/FTS5) | `client_token` idempotency, batched TTL expiry |
| `DurableTaskDO` & CF Workflows (`AgentDeletionWorkflow`, `OpsRollupWorkflow`, `OpenAIAutomationWorkflow`, `AnthropicDeploymentWorkflow`, `AbuseStop/UnsuspendWorkflow`) | `durable_tasks` + `durable_task_steps` + `durable_jobs` | Step checkpointing (`in_flight` guard), retry backoff, generation fencing, async `DELETE /v2/agents/:id` settlement-flush-before-wipe |
| `CodemodeSandbox` (`v2/codemode-sandbox`) | `internal/sandbox/codemode` (embedded JS runtime with deterministic virtual clock + `mulberry32` PRNG + journal replay) (M2) | Exact deterministic replay, strict `seq` delivery, `attempt_epoch` fencing, `parkWorkflowTx` barrier, `workflow_replay_divergence` guard |
| `BrowserShimSessionDO` / `R2ShimDO` | `internal/browser` + `ObjectStore` | Session lease cap & cleanup, atomic object storage |
| `EVENTS_QUEUE` & DLQ (`webhooks.ts`, `events-dlq.ts`) | `durable_jobs(kind='webhook_delivery')` + DLQ audit table | At-least-once delivery, 5-6 retries w/ exponential backoff & `Retry-After`, DLQ alert without infinite loop |
| `MEDIA_BUCKET` & `CAMELFS_BUCKET` | `ObjectStore` (`MemObjectStore` / `FSObjectStore` / `S3ObjectStore`) | `PutIfMatch` ETag CAS (OAuth codes/tokens), `PutIfNotExists` content-addressed uploads, ranged reads |
| `OPS_DB` (D1 RCU slots) | Postgres/SQLite ops rollup tables (`ops_rollup_slots`, `ops_tenant_snapshots`, `ops_usage_daily`) | Atomic slot publication without regressing newer slots |

---

## 4. Go Package Layout (`go/`)

```text
go/
├── go.mod                        # module github.com/qaml-ai/run/go
├── docs/
│   ├── PLAN.md                   # this architecture & milestone plan
│   └── PARITY.md                 # living parity & durability checklist
├── migrations/
│   ├── sqlite/0001_initial.sql   # SQLite WAL schema
│   └── postgres/0001_initial.sql # PostgreSQL schema
├── cmd/
│   └── camelrund/main.go         # HTTP API server + durable worker pool binary
└── internal/
    ├── config/                   # Env configuration & defaults
    ├── apierr/                   # 1:1 API_ERROR_CODES registry & HTTP JSON writer
    ├── crypto/                   # IDs, SHA-256, cr_live_/agt_tok_/cr_repo_, AES-GCM vault, Anthropic IDs
    ├── auth/                     # Bearer/Admin/Query token parsing & scope enforcement
    ├── model/                    # Wire-compatible v2 structs, usage, secret redaction
    ├── store/                    # Store & ObjectStore interfaces + mem/fs/S3 impls
    │   ├── storetest/            # Shared SQLite + Postgres contract test suite
    │   ├── sqlite/               # SQLite WAL implementation
    │   └── postgres/             # PostgreSQL pgxpool + advisory lock + SKIP LOCKED impl
    ├── llm/                      # Pluggable LLM Client, OpenAI/OpenRouter SSE, FakeClient, catalog
    ├── events/                   # In-process pub/sub broker + SSEBridge (replay + Last-Event-ID + heartbeat)
    ├── engine/                   # Fresh Go durable agent loop, journal, tools, background worker, SIGKILL tests
    ├── api/                      # net/http v2 REST & WebSocket handlers
    ├── sandbox/                  # [M2] Fly Sprites/Machines SandboxDriver + deterministic JS codemode/workflows
    ├── billing/                  # [M3] OpenRouter at-cost & generation polling, Stripe, rate/abuse controls
    ├── camelfs/                  # [M4] Reused v2/camelfsd engine, blobs, lineage, swarms
    ├── compat/                   # [M5] CMA (/anthropic/v1), OpenAI Agents (/openai/v1), AgentCore
    └── mcp/                      # [M6] Hosted MCP (/mcp, /v2/mcp, /v2/agents/:id/mcp), OAuth 2.1, Ops API
```

---

## 5. Milestones

- **M1 (Current)**: Skeleton, config, `apierr`, `crypto`, `auth`, dual `store` (SQLite + Postgres + `ObjectStore`), migrations, `llm` (OpenAI/OpenRouter + fake), `events` (SSE bridge), durable `engine` (lease fencing, intent-before-exec, crash recovery, settlement outbox), core `/v2` REST + WS API, `camelrund`, `SIGKILL` subprocess durability tests, draft PR.
- **M2**: Builtin tools (`files`, `bash`, `web_search`, `web_fetch`, `human`, `delegate`, `skills`, `history`, `tool_search`), Fly Sprites/Machines + fake `SandboxDriver`, deterministic JS codemode/workflow runtime (journaled clock/random, `wf.*`, `step_cache`, `attempt_epoch`, `parkWorkflowTx`), durable `wf.sleep` timers, async 202 webhook tools, WS local tools, MCP Tasks (`2026-07-28`), auto-park/resume + durability tests.
- **M3**: Full billing parity: OpenRouter live price table + `/api/v1/generation` pending-cost resolver, starter/infra credits, internal/reserve billing, monthly caps (`PATCH /v2/billing`), Stripe Checkout + webhooks + auto-top-up, RPM & concurrency quotas, `spendLimitUsd` parallel-delegate tests, kill-restart settlement tests.
- **M4**: Reuse `v2/camelfsd` in `go/` for `/v2/repos/*` (blobs, diff, fork, shallow fork, restore, repo tokens), GitHub repo cloning/egress gateway, object GC, and `/v2/swarms/*` + swarm repos.
- **M5**: Thin compatibility adapters: CMA (`/anthropic/v1/*` — 77 routes + SSE), OpenAI Agents (`/openai/v1/*` — 79 routes + SSE), `terraform-provider-camelrun` verification, AgentCore/LangGraph importer.
- **M6**: Hosted MCP server (`/mcp`, `/v2/mcp`, `/v2/agents/:id/mcp`) with full 84-tool parity, OAuth 2.1 AS (DCR, PKCE, rotating refresh tokens), channels, webhooks, teams, evals, memory/history stores, media, voice calls, console/ops endpoints.
- **M7**: Run full `conformance/` suite (Anthropic SDK, OpenAI SDK, Anthropic TF provider) + `terraform-provider-camelrun` acceptance tests against `camelrund`; fix every gap; hardening.
