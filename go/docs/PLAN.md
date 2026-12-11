# camelRun Go Rewrite Architecture, S3-Only Storage Design & Cost Model (`github.com/qaml-ai/run/go`)

> **Architecture Decision (2026-12-10 Pivot, Updated 2026-12-11 Post-Bakeoff):**
> Primary persistence is **object storage CAS ONLY** — **Azure Blob Premium (ZRS/LRS)** as primary fast multi-zone backend, **AWS S3 / Cloudflare R2 / MinIO**, and thin **AWS S3 Express One Zone** — using conditional writes (`If-None-Match: *` and `If-Match` ETag CAS). **Zero PostgreSQL, zero SQLite, zero SQL.** Fast in-process/local tests use `MemObjectStore` and `flock`-serialized `FSObjectStore` implementing the exact same `store.ObjectStore` interface. External dependencies are minimal (`github.com/coder/websocket` and `github.com/grafana/sobek`; see `go.mod`).

---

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

## 2. S3-Only Durable Design & Justification

### 2.1 Zero Non-S3 Storage Components in Core Runtime
- **State Store (`internal/store/s3store` over `store.ObjectStore`)**: Every tenant profile, API key, vaulted provider credential, definition, environment, agent config, run manifest, journal segment, event batch, lease, concurrency slot, rate-limit bucket, credit ledger, settlement outbox item, and durable timer is stored in S3-compatible objects using `PutIfNotExists` (`If-None-Match: *`), `PutIfMatch` (`If-Match: <etag>`), `Get`, `Head`, and `List` (`ListObjectsV2`).
- **Transport Retry**: `S3ObjectStore` signs every request with pure-Go AWS SigV4 (canonical RFC-3986 sorted query strings for `ListObjectsV2`) and retries HTTP `429` / `503` with bounded jitter backoff.
- **When a non-object-store wake nudge is justified**: M1–M3 uses pure bucket `queue/runnable/` and `timers/` polling with adaptive exponential idle backoff (`CAMELRUN_WORKER_POLL_INTERVAL=100ms` active -> `CAMELRUN_WORKER_POLL_MAX_INTERVAL=3s` max when idle, sleeping until `min(nextKnownDue, maxBackoff)` for timers, and resetting immediately on local enqueue/wake). That drops idle 32-shard scanning from `~320 LIST/s` (`~829M/mo` at fixed `100ms`) to `~10.8 LIST/s` (`~28M/mo/pod`). Because all 16 runnable + 16 timer shards are listed per idle sweep, 3s backoff still costs `~$140/mo/pod` on S3 Standard (`$5/1M` Class A) when left running un-nudged; past `~10` pods (or to eliminate idle LIST spend), a higher idle max backoff / shard partitioning or a tiny non-durable **pub/sub wake hint** (e.g. NATS/Redis Streams wake ping — `$0` persistence needed since object storage remains 100% source of truth on missed wake) removes idle polling cost completely. It is **not** required for correctness or durability and is omitted today (`0` non-bucket stores).

### 2.2 Per-Agent Single-Writer Leases & Epoch Fencing (Zombie-Writer Protection)
- **Lease Object** (`agents/<aid>/lease.json`): `{agentId, ownerId, epoch, expiresAt}`.
  - `AcquireAgentLease`: creates with `If-None-Match: *` (`epoch = 1`) or steals an expired lease (`cur.ExpiresAt <= now || cur.OwnerID == ownerID`) via `If-Match: <etag>`, incrementing `epoch` monotonically (`cur.Epoch + 1`). Live contention returns `ErrLeaseHeld`.
  - Immediately after lease acquisition, `AcquireAgentLease` advances `head.FenceEpoch = lease.Epoch` on `agents/<aid>/head.json` via `PutIfMatch` (refusing if a higher epoch already won).
- **Authoritative Manifest** (`agents/<aid>/head.json`): single-writer CAS commit point holding `fenceEpoch`, `entrySeq`, `eventSeq`, `segments[]`, `eventSegments[]`, `inlineEvents[]`, `activeRun`, `queuedRuns[]`, `inputRuns[]`, `steps[]`, `steers[]`, `runSummaries[]`, and `crashStrikes`.
- **Fencing Invariant**: Every engine mutation (`BeginRunFenced`, `CreateRunStepFenced`, `UpdateRunStepFenced`, `CommitModelTurnFenced`, `CommitToolResultFenced`, `DrainSteersFenced`, `ParkRunForInputFenced`, `AppendEntryFenced`, `CommitRunTerminalFenced`) verifies `head.FenceEpoch == lease.Epoch` inside its `If-Match` CAS commit on `head.json`.
  - If Worker A pauses after acquiring `epoch=1`, Worker B steals the lease at `epoch=2` and stamps `FenceEpoch=2`, and Zombie Worker A wakes up and writes any immutable segment (`seg_..._e1.json`), Worker A's `head.json` `PutIfMatch` fails with `ErrPreconditionFailed` -> re-read observes `FenceEpoch=2 != 1` -> returns `ErrLeaseLost`. Orphan segments are never linked into `head.Segments` and are ignored on recovery and reads.

### 2.3 Batched / Group-Committed Journal & Crash-Recovery Tail Discovery
- **Immutable Turn/Entry Segments** (`agents/<aid>/journal/seg_<010d_first>_<010d_last>_e<epoch>.json`): appended immutably before updating `head.Segments` via `If-Match`. History pagination reads only overlapping segment ranges.
- **Batched Durable Events**: `head.InlineEvents` buffers recent events inline inside the same `head.json` CAS commit as run lifecycle updates (`run_started`, `input_required`, `run_completed`, `run_failed`, `run_cancelled`). When `len(InlineEvents) >= JournalBatchEvents` (default `32`, configurable via `CAMELRUN_JOURNAL_BATCH_EVENTS`), it seals an immutable `agents/<aid>/events/seg_<first>_<last>_e<epoch>_<ts>.json` object and records it in `head.EventSegments`.
- **Crash-Recovery Tail Discovery**:
  - Queued and running runs maintain a small marker `queue/runnable/<013d_startedAt>_<aid>_<runId>.json` until the run reaches a terminal/parked state **and** any settlement outbox item is written.
  - Any stateless worker can list `queue/runnable/` and inspect `head.json` + `lease.json`. If a run is `status == "running"` and `lease.json` is absent or expired (`ExpiresAt <= now`), the worker re-acquires the lease (`epoch++`), runs recovery (`3-strike` crash-loop breaker -> `unsafe` running tool steps fail closed -> `safe` running tool steps reset to `pending` -> `running` model steps marked `interrupted`), and finishes the run cleanly without duplicating completed tools or billing.

### 2.4 Durable Timers, Wake Queue & Async Jobs
- **Time-Bucketed Durable Timers**: `timers/<YYYYMMDDHHMM>/<013d_runAt>_<jobId>.json` + `timer_ids/<jobId>.json`.
- `ClaimJobs` lists `timers/` lexicographically up to the current UTC minute bucket `nowBucket`, locking due jobs via `If-Match` (`state = "running"`, `lockedBy`, `lockedUntil`, `attempts++`), allowing any stateless pod to recover/retry stalled workflows, delayed `wf.sleep` timers, cron schedules, webhooks, and async agent deletions.

### 2.5 Billing Settlement, Ledger, Idempotency Keys, Slots & Rate Limits
- **Authoritative Per-Tenant Ledger CAS** (`tenants/<tid>/ledger/head.json`): single-PUT CAS holding `balanceUsd`, `starterCreditUsd`, `infraCreditUsd`, `monthSpend`, `recentRefIds` (bounded sliding deduplication ring), and `recentEntries[]`, plus long-term per-ref markers `tenants/<tid>/ledger/refs/<sha256(refId)>.json` (`PutIfNotExists`).
  - `AddCredits` and `SettleUsage` atomically check dedupe (`refs/<hash>` + `recentRefIds`) and update balance + monthly spend + ledger entry in ONE `If-Match` CAS on `ledger/head.json` — eliminating partial balance-vs-ledger crash windows.
- **Settlement Outbox** (`outbox/settlements/<sha256(refId)>.json`): written **before** removing `queue/runnable/...` on terminal commit. Even if the pod is `SIGKILL`ed immediately after `CommitRunTerminalFenced` before inline `SettleUsage` runs, a restarted worker drains the outbox and debits `ledger/head.json` strictly once.
- **Idempotency Keys**: `agents/<aid>/idempotency/<sha256(key)>.json` written with `If-None-Match: *` -> on `412`, fetches the winning `RunID` and returns it idempotently.
- **Concurrency Slots & Rate Limits**: `tenants/<tid>/slots/<runId>.json` + `slots_by_run/<runId>.json` (expired TTLs lazily reaped on check) and CAS token bucket `tenants/<tid>/ratelimit/<bucket>.json`.

---

## 3. Cloudflare R2 vs AWS S3 Tradeoffs & Honest S3 Awkwardness

| Dimension | Cloudflare R2 | AWS S3 Standard (`us-east-1`) | Impact on Go Design |
| --- | --- | --- | --- |
| **Storage price** | `$0.015 / GB-mo` (moving to `$0.0185 / GB-mo` in 2027) | `$0.023 / GB-mo` (first 50 TB) | Negligible vs DO SQLite (`$0.20 / GB-mo`) — 8–13× cheaper at rest |
| **Write / List price** | **`$4.50 / 1M`** Class A (`PUT`/`LIST`/`COPY`) | **`$5.00 / 1M`** (`PUT`/`COPY`/`POST`/`LIST`) | Dominates per-run cost on very short 1-turn runs; keep PUTs low via coalesced manifests & backoff polling |
| **Read price** | **`$0.36 / 1M`** Class B (`GET`/`HEAD`) | **`$0.40 / 1M`** (`GET`/`HEAD`) | ~12× cheaper than PUTs; `GET` is cheap |
| **Egress** | **`$0.00 / GB`** globally | `$0.00 / GB` inside same AWS region; `$0.09 / GB` internet | Run Go pods in `us-east-1` with S3 to keep egress `$0` |
| **Conditional CAS** | Strong consistency; `If-None-Match` / `If-Match` at `$0` extra surcharge | Strong consistency; `If-None-Match` / `If-Match` at `$0` extra surcharge (`412` billed as PUT) | Identical protocol across R2, S3, MinIO |
| **Per-key write rate** | **1 write/sec per exact same key limit** (`429` above) | **`3,500 PUT/s`** per prefix (no 1/sec single-key cap) | **Critical constraint on R2** (see hot-key mitigations below) |

### Honest Assessment: Where S3 Is Awkward & How We Answer It
1. **Hot single-key contention under R2's 1 write/sec limit**:
   - *Where it hits*: `tenants/<tid>/ledger/head.json`, `tenants/<tid>/ratelimit/<bucket>.json`, and rapid `CreateRunStepFenced` + `CommitModelTurnFenced` updates to a single `agents/<aid>/head.json`.
   - *Design answer*:
     - (a) Immutable per-turn/per-epoch segment objects (`journal/seg_*_e<epoch>.json`, `events/seg_*`) never collide on key names.
     - (b) Bounded retry with random jitter on HTTP `429` / `503` in `S3ObjectStore`.
     - (c) **Batch/shard high-throughput keys** (in M3 if a tenant exceeds >1 settlement/sec or high RPM): shard `ledger/shards/<0..15>.json` (summed lazily or compacted periodically) and coalesce in-pod soft token-bucket refill syncing to S3 every `>= 2s`, while S3 remains exact for billing settlement.
2. **Listing & Custom Ordering**:
   - S3 only lists lexicographically by UTF-8 key (`ListObjectsV2`).
   - *Answer*: Zero-padded timestamps (`%013d`) give chronological `queue/runnable/` and minute-bucketed `timers/<YYYYMMDDHHMM>/` ordering; per-tenant lightweight summary records (`agents_idx/<aid>.json`) support `ListAgents` filtering and custom sorts in-memory without scanning journal histories.
3. **Secondary Indexes**:
   - Lookups by alternate key (`agentKey`, `apiKeyHash`, `idempotencyKey`, `deletionKey`) use O(1) pointer objects (`agent_keys/<urlSafe>`, `keys/<sha256>`, `idempotency/<sha256>`), trading 1 small `PutIfNotExists` on create for 1 `GET` at runtime.

---

## 4. Cost-Per-Run Model (Measured Op Counts & Public List Prices)

> Every derived dollar figure below is an **`ESTIMATE`** derived from published list prices (retrieved Dec 2026) and repo measurements in `~/camelrun-reports/go-rewrite/facts.md` (`do-cost-audit-2026-12-07.md`, `cheap-agents/report.md`). Excludes upstream LLM token fees (same on all stacks) and optional VM containers (`~$0.00104–$0.0053/run` when used, ~1.04% of prod runs).

### Public List Prices & Sources
- **Cloudflare Workers Paid** (`https://developers.cloudflare.com/workers/platform/pricing/`): `$5/mo` (incl. `10M` reqs), overage `$0.30/M` reqs, `$0.02/M` CPU ms.
- **Cloudflare Durable Objects** (`https://developers.cloudflare.com/durable-objects/platform/pricing/`): `$0.15/M` reqs, `$12.50/M` GB-s (`128 MiB` DO = `0.125 GiB`), `$1.00/M` SQLite rows written, `$0.001/M` SQLite rows read, `$0.20/GB-mo` SQLite storage.
- **Cloudflare R2** (`https://developers.cloudflare.com/r2/pricing/`, `https://developers.cloudflare.com/r2/platform/limits/`): `$4.50/M` Class A, `$0.36/M` Class B, `$0.015/GB-mo` storage, `$0` egress, `1 write/sec` per same object key.
- **AWS S3 Standard `us-east-1`** (`https://aws.amazon.com/s3/pricing/`): `$5.00/M` PUT/LIST, `$0.40/M` GET/HEAD, `$0.023/GB-mo`, `$0` same-region EC2/ECS egress, `$0` conditional-write surcharge.
- **Go Stateless Compute (Fly.io Machines)** (`https://fly.io/docs/about/pricing/`): `2 × shared-cpu-1x` (1 GB each, HA pair) = `~$13.40/mo` (`$6.70/mo` each); scales to `2 × performance-2x` (`~$132/mo`) at `10×`.

### Per-Run Comparison (`ESTIMATE`)

| Run Shape | Metric / Cost Component | (a) Today CF Workers + DO + `pi-durable` | (b) Go + Cloudflare R2 | (c) Go + AWS S3 (`us-east-1`) |
| --- | --- | --- | --- | --- |
| **Plain 1-turn run (0 tools, non-VM)** | **Ops per run** | `116` DO SQLite rows written (`101` AgentDO + `15` TenantDO), `~10` DO RPCs, `0.63–1.88 GB-s` DO RAM, `2` Worker reqs (`facts.md`) | **M1 uncoalesced:** `26` Class A + `18` Class B<br>**Coalesced target:** `~10` Class A + `~7` Class B | Same op count (`26 P / 18 G` uncoalesced; `~10 P / 7 G` coalesced) |
| | **State/Ops cost / run (`ESTIMATE`)** | `116×$1/M + 10×$0.15/M + 1.25×$12.50/M` = **`$0.000133/run`** marginal (`$0.000190/run` w/ storage) | Uncoalesced: `(26×$4.50 + 18×$0.36)/1M` = **`$0.000124/run`**<br>Coalesced: **`$0.0000475/run`** | Uncoalesced: **`$0.000137/run`**<br>Coalesced: **`$0.0000528/run`** |
| **5-tool / codemode run (non-VM)** | **Ops per run** | `1,151–1,153` DO SQLite rows written (`101 + 5×207 + 15`), `~25` DO RPCs, `~2.5 GB-s` (`facts.md`) | Uncoalesced: `~45` Class A + `~30` Class B<br>Coalesced: `~20` Class A + `~12` Class B | Same (`~45 P / 30 G` uncoalesced; `~20 P / 12 G` coalesced) |
| | **State/Ops cost / run (`ESTIMATE`)** | `1,153×$1/M` + DO/Workers = **`~$0.0012–$0.0015/run`** | Uncoalesced: **`$0.000213/run`**<br>Coalesced: **`$0.000094/run`** | Uncoalesced: **`$0.000237/run`**<br>Coalesced: **`$0.000105/run`** |

### Monthly Infra Total at Observed `1×` & `10×` Scale (`ESTIMATE`)
Observed baseline (`facts.md`): `1×` = `~210,000 runs/mo` (`~6,600–7,000/day`), `60 GB` stored state. (Blended prod CF DO steady state on Dec 6 post-compaction: `$6.90/day ≈ $207/mo`, or **`$0.00099–$0.00105/run`** including SSE/ops-rollups/compaction/retries.)

| Scale | Component | (a) CF Workers + DO (`facts.md`) | (b) Go + Cloudflare R2 | (c) Go + AWS S3 (`us-east-1`) |
| --- | --- | --- | --- | --- |
| **`1×` (`210k runs/mo`, `60 GB`)** | Per-run state ops (blend 80% plain / 20% multi-tool) | `~$195/mo` (incl. DO rows/duration + rollups; measured `$207/mo`) | `$30/mo` uncoalesced / **`$12/mo` coalesced** | `$33/mo` uncoalesced / **`$13/mo` coalesced** |
| | Idle background polling (`16` runnable + `16` timer shards @ `3s` adaptive max backoff, per active pod) | Included in DO alarm / requests | `~28M` LISTs = `~$126/mo/pod` (drops with NATS wake nudge / higher backoff cap) | `~28M` LISTs = `~$140/mo/pod` (drops with NATS nudge / higher backoff cap) |
| | Storage at rest (`60 GB`) | `$12.00/mo` (`$0.20/GB-mo`) | **`$0.90/mo`** (`$0.015/GB-mo`) | **`$1.38/mo`** (`$0.023/GB-mo`) |
| | Compute (Workers vs 2× HA Go pods `shared-cpu-1x`) | `$5.00/mo` | `$13.40/mo` | `$13.40/mo` (or ECS/EC2 t4g) |
| | **Monthly Total (`1×`, `ESTIMATE`)** | **`~$207 / mo`** (`$0.00099/run`) | **`$33.30–$51.30 / mo`** (`$0.00016–$0.00024/run`) | **`$35.53–$55.53 / mo`** (`$0.00017–$0.00026/run`) |
| **`10×` (`2.1M runs/mo`, `200 GB`)** | **Monthly Total (`10×`, `ESTIMATE`)** | **`~$750–$1,100 / mo`** (DO row write linear growth) | **`~$170–$360 / mo`** (2× perf-2x `$66` or auto-scale pods + ops) | **`~$185–$400 / mo`** |

**Takeaway:** Pure Go + S3/R2 removes the **85% `pi-durable` SQLite row-write amplification** (`$1/M` DO rows written) and drops per-run multi-tool state cost by **~6–12×**, reducing `1×` baseline state+control-plane cost from **`~$207/mo` to `~$33–$55/mo`** (`ESTIMATE`) with simpler operational footprint (1 binary + 1 S3 bucket, no DB servers or migrations).

---

## 5. Durable Object → S3 ObjectStore Mapping & Invariants

| Cloudflare DO / Primitive | Go S3 CAS Equivalent | Key Invariants Preserved |
| --- | --- | --- |
| `TenantDO` (`tenant-do.ts`) | `s3store` (`tenants/<tid>/profile.json`, `keys/`, `providers/`, `definitions/`, `environments/`, `ledger/head.json`, `slots/`, `ratelimit/`) | Per-tenant isolation, `cr_live_`/`agt_tok_`/`cr_repo_` SHA-256 verification, AES-256-GCM vaulted secrets, idempotent ledger `ref_id`, concurrency slots, token-bucket RPM, `If-None-Match: *` create-only CAS |
| `AgentDO` (`agent-do.ts`) | `internal/engine` + `agents/<aid>/lease.json`, `head.json`, `journal/seg_*.json`, `events/seg_*.json`, `runs/<runId>.json`, `outbox/settlements/` | Single-writer `lease.json` + monotonic `fenceEpoch`, intent-before-exec `steps[]`, 3-strike crash-loop breaker, `eventSeq` replay + SSE/WS bridge, `postTools` steer drain, unpinned parks (`input_required` releases slot & queue marker) |
| `VoiceCallDO` (`voice-call-do.ts`) | `voice/<callId>.json` CAS + `timers/` (M6) | Single-writer call lease, persistent charge retry via idempotent `ledger/refs/` keys |
| `ChannelDO` (`channels/channel-do.ts`) | `channels/<id>/head.json` CAS + `inbox/` / `outbox/` (M6) | Per-target FIFO outbox, dedupe keys, disabled channel outbox hold |
| `CamelfsLineageDO` (`camelfs/lineage-do.ts`) | `v2/camelfsd` `repo.Engine` + S3 `ObjectStore` CAS refs (M4) | Content-addressed SHA-256 trees/commits/blobs, CAS refs + fencing `leaseEpoch`, fork handover durability |
| `CamelfsContainerDO` (`camelfs/container-do.ts`) | `SandboxDriver` (`ContainerDriver` OCI Engine API + `camelfs-cf-containerd` / local driver) (M2/M4) | Hardened OCI containers (`runc`/`runsc`/`kata`), idempotent `exec_id` receipts, idle reaping without reaping active commands |
| `CamelfsObjectIndexDO` (`camelfs/object-index.ts`) | Sharded owner manifests + CAS condemned tombstones in S3 (M4) | Race-free register vs GC sweep |
| `SignupGuardDO` (`signup-guard-do.ts`) | `signup/limits/<hash>.json`, `signup/invites/<codeSafe>.json` CAS (M6) | Sliding-window rate limits, `If-None-Match: *` single-use invite claim |
| `AgentCoreDO` (`compat/agentcore/store.ts`) | `agentcore/<tid>/...` S3 objects + token dedupe (M5/M6) | `client_token` idempotency, TTL reaping |
| `DurableTaskDO` & Workflows | `timers/<YYYYMMDDHHMM>/` + workflow `head.json` CAS (M2/M5) | Step checkpointing, `attempt_epoch` fencing, async `agent_deletion` settlement flush |
| `CodemodeSandbox` (`v2/codemode-sandbox`) | `internal/sandbox/codemode` deterministic JS runtime (M2) | Virtual clock, `mulberry32` PRNG, strict `seq` delivery, `workflow_replay_divergence` guard |
| `EVENTS_QUEUE` & DLQ | `outbox/webhooks/` + DLQ S3 prefix (M6) | At-least-once delivery w/ exponential backoff & `Retry-After` |
| `MEDIA_BUCKET` & `CAMELFS_BUCKET` | `ObjectStore` (`MemObjectStore` / `FSObjectStore` / `S3ObjectStore`) | Direct pass-through S3/R2 CAS (`If-None-Match: *`, `If-Match`, ranged GET) |

---

## 6. Go Package Layout (`go/`)

```text
go/
├── go.mod                        # module github.com/qaml-ai/run/go (ONLY coder/websocket 3p dep)
├── docs/
│   ├── PLAN.md                   # S3-only architecture, tradeoffs, Cost-Per-Run model, milestones
│   └── PARITY.md                 # living parity & durability checklist
├── cmd/
│   └── camelrund/main.go         # HTTP API server + stateless S3 worker binary
└── internal/
    ├── config/                   # Bucket backend, journal batching, lease/poll/routing env + strict validation
    ├── netguard/                 # Shared outbound SSRF URL, DNS-pinning dialer & redirect guard
    ├── apierr/                   # 1:1 API_ERROR_CODES registry & HTTP JSON writer
    ├── crypto/                   # IDs, SHA-256, cr_live_/agt_tok_/cr_repo_, AES-GCM vault, Ed25519 JWKS
    ├── auth/                     # Bearer/Admin/Query token parsing & scope enforcement
    ├── model/                    # Wire-compatible v2 structs, usage, secret redaction
    ├── store/                    # Store & ObjectStore interfaces + mem/flock-fs/SigV4-S3(+Express)/Azure SharedKey impls
    │   ├── s3store/              # Pure object CAS implementation (leases, batched journals, timers, ledger)
    │   └── storetest/            # Shared Store contract suite
    ├── fleet/                    # Signed 1-hop HMAC peer owner routing & SSE proxy w/ S3 replay fallback
    ├── llm/                      # Pluggable LLM Client, OpenAI/OpenRouter SSE, FakeClient, catalog
    ├── mcpclient/                # Streamable HTTP MCP JSON-RPC + Tasks client w/ netguard SSRF enforcement
    ├── events/                   # In-process pub/sub broker + SSEBridge + WS local-tool hub
    ├── engine/                   # Durable Go agent loop, journal/compaction, tools, adaptive worker, SIGKILL tests
    ├── api/                      # net/http v2 REST & WebSocket handlers + E2E + scale-out tests
    ├── sandbox/                  # [M2] Self-managed OCI ContainerDriver + deterministic JS codemode/workflows
    ├── billing/                  # [M3] OpenRouter at-cost & generation polling, Stripe, sharded/abuse controls
    ├── camelfs/                  # [M4] Reused v2/camelfsd engine, blobs, lineage, swarms
    ├── compat/                   # [M5] CMA (/anthropic/v1), OpenAI Agents (/openai/v1), AgentCore
    └── mcp/                      # [M6] Hosted MCP (/mcp, /v2/mcp, /v2/agents/:id/mcp), OAuth 2.1, Ops API
```

---

## 7. Milestones

- **M1 (Done)**: Skeleton, config, `apierr`, `crypto`, `auth`, `ObjectStore` (Mem + cross-process `flock` FS + pure-Go SigV4 S3 with `ListObjectsV2` & `429` retry), pure-S3 `s3store` (zero SQL/Postgres/SQLite, lease epoch fencing, batched journals & events, minute-bucketed timers, CAS billing ledger & outbox), `llm`, `events` (SSE bridge), durable `engine`, core `/v2` REST + WS API, `camelrund`, `SIGKILL` subprocess & HTTP-S3 durability + zombie-writer tests, Cost-Per-Run model, draft PR.
- **M2 (Done)**: Builtin tools (`files`, `bash`, `web`, `human`, `delegate`, `skills`, `history`, `tool_search`), self-managed OCI `ContainerDriver` + fake `SandboxDriver`, deterministic JS `codemode`/workflow runtime (Sobek VM, journaled clock/PRNG, `wf.*`, `step_cache`, `attempt_epoch`, `parkWorkflowTx`), durable `wf.sleep` timers on `timers/`, async 202 webhook tools + Ed25519 JWKS callbacks, WS local tools, MCP `2026-07-28` Tasks & elicitation, auto-park/resume + real `SIGKILL` tests + Stage 1 E.17 multi-worker scale-out test.
- **M2.5 + Cleanup Round (Done)**: Added `AzureBlobObjectStore` (SharedKey 0-byte signing fixed, `NextMarker` pagination, ZRS/LRS), thin `S3ExpressObjectStore` folded into `S3ObjectStore` (`CreateSession`, unsorted/no-`start-after` Express listing handled client-side), signed 1-hop HMAC peer owner routing (target-node-bound HMAC, 32B secret floor, fail-closed `503 owner_unavailable` on ambiguous mutating forwards, 4 MiB body limit, complete-frame `lastSeq` SSE proxy fallback), adaptive idle polling backoff + due-timer sleep, lease-renewal per-call deadlines + expiry watchdog, shared `netguard` SSRF defense (incl. `mcpclient`), and billing gap fixes (`RecordPendingCost` retry/fail + compaction outbox CAS).
  > Fleet durability and tiered Express->Standard were prototyped in 39afc4cfa and removed after real-cloud measurements (Azure Premium ZRS ~= S3 Express latency with 3-zone sync durability); see git history.

---

## 8. Object Storage SLA, Real-Cloud Latency, Owner Routing & Backends

### Target SLA & Non-Negotiable Invariants
- **Single durability model (bucket CAS)**: Every committed turn, step, park, settlement outbox entry, and ledger update is acknowledged only after synchronous conditional `PutIfMatch`/`PutIfNotExists` in object storage (`0 ms` node-crash loss window against any `SIGKILL`).
- **Non-negotiable invariants across ALL backends**:
  1. Single-writer lease + monotonic epoch fencing (`agents/<aid>/lease.json` never deleted + `head.FenceEpoch`).
  2. No duplicate execution of non-idempotent (`unsafe`) tools (`steps[]` intent-before-exec fails closed), and lease renewal per-call deadlines + expiry watchdog cancel running tools before lease expiry.
  3. **Durable billing invariant**: Both normal turns and compactions record `PendingSettlements` inside fenced `head.json` CAS + `outbox/settlements/` (and fail loudly if `RecordPendingCost` cannot be persisted); ledger `RecentRefIDs` + `ledger/refs/` markers stay idempotent across replays.
  4. No stuck runs (`ReconcileActiveAgents`, `park_timeout`, lease TTL expiry).

### Real-Cloud Bake-Off Results (10 runs per backend, one pass)
> Measured on live AWS S3 Standard (`us-east-1`), AWS S3 Express One Zone, and Azure Blob Premium (East US ZRS/LRS) against real cloud endpoints — not simulated latencies.

| Backend | Commit (write) p50 / p99 ms | E2E run p50 / p99 ms | Ops/run (`P / CondP / G / H / L / D = total`) | Bytes down/run |
| :--- | :---: | :---: | :--- | ---: |
| **S3 Standard** | `34.8 / 74.5` | `4071 / 6084` | `6.0 / 36.1 / 258.7 / 0.0 / 526.8 / 5.8 = 833.4` | `1369 KB` |
| **S3 Express One Zone** | `7.3 / 11.6` | `915 / 1110` | `6.0 / 33.5 / 177.3 / 0.0 / 323.7 / 5.2 = 545.7` | `685 KB` |
| **Tiered** *(Express → Std, async)* | `8.7 / 49.2` | `1485 / 2072` | `33.1 / 35.4 / 193.0 / 9.9 / 318.7 / 8.5 = 598.6` | `752 KB` |
| **Azure Premium ZRS** | `6.6 / 27.0` | `922 / 1093` | `6.0 / 34.4 / 178.5 / 0.0 / 329.0 / 5.4 = 553.3` | `693 KB` |
| **Azure Premium LRS** | `4.9 / 11.6` | `722 / 852` | `6.0 / 34.9 / 170.2 / 0.0 / 282.8 / 5.6 = 499.5` | `636 KB` |

*Why Azure Premium ZRS won*: Azure Premium ZRS matched S3 Express E2E latency (`922 ms` vs `915 ms` p50; `6.6 ms` vs `7.3 ms` commit p50) while providing synchronous 3-zone durability (`0 ms` zone-loss window) with a single stateless bucket backend.

### Owner Routing (`Peer HTTP` + Fail-Closed Mutations + `S3 Replay` Fallback)
- **Decision**: Keep HMAC-signed 1-hop peer owner routing (`CAMELRUN_OWNER_ROUTING`), binding target node ID alongside method/URI/body SHA-256/timestamp/nonce with a minimum 32-byte `CAMELRUN_FLEET_SECRET`.
- **Correctness**: On dial failure or when the client supplied an `Idempotency-Key`, failed mutating forwards return retryable `503 owner_unavailable` + `Retry-After: 1`; if a mutating request may already have been delivered without an idempotency key, routers return non-retryable `504 owner_outcome_unknown` (never re-executing locally). Routed `wait=true` forwards `wait=false` and waits locally on bucket state (`handlers_fleet.go`). Payloads exceeding `CAMELRUN_MAX_REQUEST_BODY_BYTES` (default `8 MiB`, enforced via `http.MaxBytesReader`) return `413 payload_too_large`. Live SSE proxying (`X-CamelRun-Owner-Proxied: 1`) advances `lastSeq` only at complete SSE frame boundaries before falling back cleanly to S3 replay (`TestM25OwnerRoutingAndSSEProxyFallback`, `TestSSEProxyMidFrameDeathDoesNotAdvanceLastSeqOrCorruptFrame`).

### Bounded Per-Run Memory & BYOK Egress Hardening
- **Per-turn `O(active context)`**: `agentHead` persists `ActiveFromSeq` atomically on every compaction (`seq`) and reset (`seq+1`); `ListActiveAgentEntries` skips pre-active manifests and segments while `ListAgentEntries` / `GetHistory` retain full audit access.
- **Content-addressed blob offloading & lazy rehydration**: Inbound attachments, inline data-URLs, and tool/sandbox outputs exceeding `CAMELRUN_BLOB_SPILL_BYTES` (`32 KiB`, raw capped at `CAMELRUN_TOOL_OUTPUT_MAX_BYTES` `1 MiB`) spill immutably to `tenants/<tid>/agents/<aid>/blobs/<sha256>` before journal commits; LLM turns lazily rehydrate only the newest `CAMELRUN_ACTIVE_IMAGE_WINDOW` (`4`) images and `CAMELRUN_MAX_REHYDRATE_BYTES` (`2 MiB`).
- **Auto-compaction & rolling `head.json` caps**: Turns exceeding `80%` of model context window (or `CAMELRUN_AUTO_COMPACT_*`) auto-compact once via the fenced+billed path (failing `400 context_too_large` if still oversized without looping). `Segments`/`EventSegments` (`32`), `Steps` (`200`), `RunSummaries` (`200`), and deterministic FIFO `RecentIdempKeys` (`256`) keep `head.json` bounded across thousands of runs. `CAMELRUN_MEMORY_LIMIT` sets `debug.SetMemoryLimit`. Tenant BYOK `baseUrl` values are validated via `netguard.ValidateProviderBaseURL` and dialed via `netguard.NewSafeHTTPClient` with 512B control-char-sanitized upstream error caps.

### Supported Backends

| Backend | Env Setting | Sync Write Path | Multi-AZ Safe? | Zone-Loss Window | Recommended Use |
| :--- | :--- | :--- | :---: | :---: | :--- |
| **Azure Premium ZRS** *(primary fast)* | `CAMELRUN_STORE_BACKEND=azure` (+ `ZRS` account) | SharedKey BlockBlob CAS (`If-Match`/`If-None-Match`) | **Yes (3+ AZ sync)** | `0 ms` | Primary fast production backend (low latency + 3-zone durability) |
| **Azure Premium LRS** | `CAMELRUN_STORE_BACKEND=azure` (+ `LRS` account) | Same as above within single AZ/cluster | **No (AZ-local)** | LRS AZ exposure | Low-cost Azure dev/staging |
| **S3 Standard / R2** | `CAMELRUN_STORE_BACKEND=s3` | Direct S3/R2 `If-Match`/`If-None-Match` CAS | **Yes** | `0 ms` | Simple zero-config AWS/Cloudflare default |
| **S3 Express One Zone** *(thin)* | `CAMELRUN_STORE_BACKEND=s3-express` | Express `CreateSession` single-AZ CAS + sorted/no-`start-after` List | **No (Single-AZ)** | Single-AZ exposure | Opt-in single-AZ AWS workloads |
| **Local FS** *(dev/test)* | `CAMELRUN_STORE_BACKEND=fs` | POSIX `flock`-serialized local files | Single host | Host disk | Local development and `go test` |
- **M3**: Full billing parity: OpenRouter live price table + `/api/v1/generation` pending-cost resolver, starter/infra credits, internal/reserve billing, sharded tenant ledger/RPM under high write fan-out (`>1/s` R2 safety), monthly caps (`PATCH /v2/billing`), Stripe Checkout + webhooks + auto-top-up, FIFO admission queue, `spendLimitUsd` parallel-delegate tests, kill-restart settlement tests.
- **M4**: Reuse `v2/camelfsd` in `go/` for `/v2/repos/*` (blobs, diff, fork, shallow fork, restore, repo tokens), GitHub repo cloning/egress gateway, S3 object GC, and `/v2/swarms/*` + swarm repos.
- **M5**: Thin compatibility adapters: CMA (`/anthropic/v1/*` — 77 routes + SSE), OpenAI Agents (`/openai/v1/*` — 79 routes + SSE), `terraform-provider-camelrun` verification, AgentCore/LangGraph importer.
- **M6**: Hosted MCP server (`/mcp`, `/v2/mcp`, `/v2/agents/:id/mcp`) with full parity, OAuth 2.1 AS (R2/S3 ETag CAS), channels, webhooks, teams, evals, memory/history stores, media, voice calls, console/ops endpoints.
- **M7**: Run full `conformance/` suite (Anthropic SDK, OpenAI SDK, Anthropic TF provider) + `terraform-provider-camelrun` acceptance tests against `camelrund`; fix every gap; hardening.
