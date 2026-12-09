# Pooled Workspace VMs (`sandbox.mode: "pooled"`)

**Status:** Draft design + smallest end-to-end slice for security review (default off; production behavior unchanged when omitted or `"dedicated"`).

## 1. Problem and Motivation

Today every agent that runs `bash` gets its own dedicated Cloudflare Container VM (`1.00 VM/agent`). Live measurements on production (`be369d247`, 2026-12-09) showed:

- **1:1 container coupling at 3 layers:**
  1. `CamelfsLineageDO.bootOrReuseVmOnRef` (`v2/worker/src/camelfs/lineage-do.ts`) enforces one running VM per `(lineage, ref)` and refuses a second holder with `409 ref_leased`.
  2. `CamelfsContainerDO.initializeLineage` (`v2/worker/src/camelfs/container-do.ts`) binds one `CamelfsContainerDO` to one `vmId` (`409 container_already_used`).
  3. `camelfs-cf-containerd` `handleMount` (`v2/camelfsd/cmd/camelfs-cf-containerd/main.go`) accepts one VM session per dedicated container (`409 container_occupied`) and serializes commands behind a single `persistentShell` and `execMu` (10 parallel `sleep 1` calls took `10.05 s`).
- **Measured swarm footprint:** `S3-bash` at `N=10` booted 10 distinct VMs (`1.00 VM/agent`), and at `N=25` booted 25 distinct VMs (`1.00 VM/agent`, `4.45 s` billed active exec time).
- **Hidden idle and prewarm cost:** Each booted `standard-2` VM stays alive for `300 s` idle on funded accounts (`$0.00475` unbilled memory/disk per VM -> `~$0.48` per 100-VM burst even for a 200 ms test command), and `prewarmVm` eagerly boots VMs on `upsert` and `run` start even if the agent never runs `bash`.

For lightweight bash swarms (running unit tests, linters, static checks, short Python/Node scripts across `N = 25..100` workers of the same tenant), booting `N` separate containers wastes cold-boot time, container capacity, and idle memory/disk.

**Goal:** An opt-in `sandbox.mode: "pooled"` mode (core `/v2` API first; adapters untouched) where `N` agents of the **same tenant** share `M << N` pooled VMs, keeping `sandbox.mode: "dedicated"` (absent / default) completely unchanged.

---

## 2. API Surface

`sandbox.mode` sits alongside `sandbox.instanceType` and `sandbox.idleTimeoutSeconds` on agent upsert (`PUT /v2/agents/:key`, `POST /v2/agents`, definitions) and is split in `splitSandboxInput` (`v2/worker/src/lib/agent-policy.ts`) and validated by `v2/worker/src/lib/sandbox-mode.ts`:

```json
{
  "sandbox": {
    "mode": "pooled",
    "instanceType": "standard-4",
    "idleTimeoutSeconds": 60
  }
}
```

- Allowed values: `"dedicated"` (default, stored as absent on `AgentConfig.sandboxMode`) and `"pooled"`. Any other non-null value returns `400 invalid_sandbox_mode`.
- `sandbox: null` or `sandbox: {}` resets `mode` back to `"dedicated"`.
- `GET /v2/agents/:idOrKey` and upsert responses include `sandbox.mode: "pooled"` only when opted in, so existing API consumers see zero shape change.
- **Prewarm suppressed:** `vmPrewarmAllowed` (`v2/worker/src/pi/engine-extensions.ts`) returns `false` when `cfg.sandboxMode === "pooled"`, eliminating unused prewarm boots on swarm workers.
- **Unsupported combinations in Phase 1 (fail closed):**
  - `sandbox.services` (container-global supervisor and `/tmp/camelfs-services`) is refused on pooled exec.
  - `workspace.sessionDir` (`/mnt/session` container-global symlink) and `workspace.memoryDir` (`/mnt/memory` container-global symlink) are refused on pooled exec.
  - Non-Cloudflare backends (`CAMELFS_BACKEND=http`) return `501 pooled_sandbox_unsupported`.

---

## 3. Scheduling (`M = ceil(N / k)`)

### 3.1 Per-VM Concurrency Cap (`k`) from vCPU and RAM

Cloudflare Containers instance types (`v2/worker/src/lib/vm-size.ts`) bound how many slots fit safely on one VM:

| Instance type | vCPU | Memory | Disk | Default `maxSlots` (`k`) | Memory / slot | vCPU / slot | Hourly cost | 100 workers (`M` VMs) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `standard-1` | 0.5 | 4 GiB | 8 GB | **2** | 2.0 GiB | 0.25 | $0.074/h | 50 VMs ($3.70/h) |
| `standard-2` | 1.0 | 6 GiB | 12 GB | **4** | 1.5 GiB | 0.25 | $0.129/h | 25 VMs ($3.23/h) |
| `standard-3` | 2.0 | 8 GiB | 16 GB | **8** | 1.0 GiB | 0.25 | $0.220/h | 13 VMs ($2.86/h) |
| `standard-4` | 4.0 | 12 GiB | 20 GB | **10** | 1.2 GiB | 0.40 | $0.401/h | **10 VMs ($4.01/h)** vs 100 `standard-2` ($12.90/h) |

Hard ceiling inside the daemon: `poolMaxSlotsHardCap = 64` (UIDs `2000..2063`).

*Note:* For CPU-bound workloads (100% CPU saturation per worker), sharing slows wall time proportionally to oversubscription (`4 vCPU` caps parallel CPU throughput to 4 cores). Pooled mode targets bursty/mixed swarms (LLM think time >> bash exec time, or short test/verify commands). Heavy stateful coding agents should stay on `"dedicated"`.

### 3.2 Tenant-Scoped Pool Allocator

The pool allocator state machine lives in `v2/worker/src/camelfs/vm-pool.ts` and runs inside a tenant-scoped `CamelfsLineageDO` addressed by `poolLineageId(tenantId) = "pool:" + tenantId` (hosted in the `camelrun-v2-prod-camelfs` Worker alongside `CamelfsContainerDO`, with no new Wrangler bindings or Durable Object migrations required for the draft slice).

Each VM in the pool is partitioned by `(tenantId, policyKey, instanceType)`, where:
- `policyKey` is `sandboxPolicyKey({ networkKey, accessKey, envKey, sizeKey })` (`v2/worker/src/lib/sandbox-policy.ts`).
- `networkKey = vmEgressKey(network, egressSecrets)`.
- Agents with different network policies, egress secret bindings, sandbox environment snapshots, workspace access flags, or instance sizes **never share a VM**.

### 3.3 Allocation Algorithm (`acquireSlot`)

Given `(tenantId, agentId, policyKey, instanceType, maxSlots, leaseMs, now)`:

1. **Tenant guard:** Assert `pool_meta.tenant_id === tenantId` (fail closed `403 forbidden` on mismatch).
2. **Stale-lease reclamation:** Any `'busy'` slot whose `lease_expires_at <= now` is reclaimed to `'idle'` so a crashed Worker never leaks capacity permanently.
3. **Sticky affinity:** If `agentId` already owns an `'idle'` slot on a `'running'` VM matching `(policyKey, instanceType)`, transition that slot to `'busy'` and reuse both the VM and the slot's private workdir.
4. **Pack onto an existing VM with capacity (`busySlots < maxSlots`):**
   - Prefer `'running'` VMs over `'booting'` VMs.
   - Among VMs with capacity, prefer one with an **unallocated** slot index first (least-busy tie-breaker so CPU load spreads evenly across already-running VMs without booting new ones).
   - If all slot indices on running VMs are allocated but some are `'idle'` (previous agents finished their commands), **evict the LRU `'idle'` slot** (oldest `last_active_at`), mint a **brand-new `slotId`**, and assign it to `agentId`. The daemon wipes and recreates the slot's directory whenever `slotId` changes.
   - **Cold-burst boot coalescing:** If no `'running'` VM has capacity but a `'booting'` VM for the same `(policyKey, instanceType)` has `reservedSlots < maxSlots`, reserve the next slot on that `'booting'` VM and await its single-flight boot promise. Under a simultaneous burst of `N=25` agents at `k=10`:
     - Agents 0..9 reserve VM 1 (only agent 0 boots it; agents 1..9 join the boot promise).
     - Agents 10..19 reserve VM 2.
     - Agents 20..24 reserve VM 3.
     - Result: strictly `M = ceil(25 / 10) = 3` VMs.
5. **Scale out:** Only when every `'running'`/`'booting'` VM for `(policyKey, instanceType)` has `busySlots >= maxSlots` does the allocator mint `vmId = encodeVmId("pool:" + tenantId)` in state `'booting'` and boot a new container.

---

## 4. Per-Agent Isolation Inside a Shared VM

Pooled containers run `camelfs-cf-containerd` (root PID 1 inside a Cloudflare Container microVM) with dedicated `/pool/*` endpoints (`v2/camelfsd/cmd/camelfs-cf-containerd/pool_slots.go`). Single-holder `/mount` and pooled `/pool/init` are **mutually exclusive** on a container (`409 container_occupied`).

### 4.1 What Is Enforced Today (Draft Slice)

| Boundary | Mechanism | Enforcement |
|---|---|---|
| **Daemon control plane** | `X-Camelfs-Daemon-Token` checked in constant time on every `/pool/*` endpoint; `os.Unsetenv("CAMELFS_DAEMON_TOKEN")` at startup; `PR_SET_DUMPABLE = 0` (`hardenDaemon`). | Kernel + daemon. Tenant commands cannot read `/proc/1/environ` or `/proc/1/mem` and never inherit daemon env vars. |
| **Per-slot UID/GID** | Slot `i` (`0 <= i < maxSlots <= 64`) runs with `Credential{Uid: 2000 + i, Gid: 2000 + i, Groups: []}` when daemon runs as root. Distinct from root (`0`) and dedicated tenant (`1000`). | Linux kernel DAC. |
| **No privilege escalation** | Every slot exec launches via `startTenantCommand` (`PR_SET_NO_NEW_PRIVS = 1` on a locked, discarded OS thread before `execve`, no image launcher). | Linux kernel. |
| **Private directories** | `<rootDir>/pool/<vmId>/slots` is `0711` (searchable, non-listable). Each slot `s<i>` has root, `work/`, `home/`, `tmp/`, `cache/` all `0700` owned by `(2000+i):(2000+i)`. | Linux kernel DAC: slot A (`uid 2000`) gets `EACCES` on any read/write/traverse into slot B (`uid 2001`). |
| **Path traversal guard** | `/pool/exec` resolves `cwd` strictly inside the slot's `work/` directory (`resolveSlotCwd`) and rejects escapes with `400 invalid_request`. | Daemon. |
| **Environment & secret separation** | One-shot `bash --noprofile --norc -c <cmd>` per exec with freshly constructed `cmd.Env`: `HOME=<slot>/home`, `TMPDIR=<slot>/tmp`, `XDG_CACHE_HOME=<slot>/cache`, plus only that request's `env`. Previous commands' exported variables never persist across execs or slots. | Daemon + OS process boundary. |
| **Slot recycling wipe** | When `slotId` changes on `slotIndex` (eviction/reassignment) or `/pool/release_slot` is called, the daemon kills all processes owned by `slotUID` (and process group) and `os.RemoveAll`s the slot directory before creating a fresh `0700` directory tree. | Daemon. |
| **IPC / UTS namespaces** | When running as root and kernel permits (`CLONE_NEWIPC`), each slot exec receives its own SysV IPC / POSIX mqueue namespace so slots cannot attach to sibling shared memory or queues. | Linux kernel (probed; falls back gracefully when unprivileged). |
| **Post-exec process cleanup** | `Setpgid: true`; after command completion, timeout, or cancellation, the daemon kills `-pgid` and (when root) any remaining processes with `uid == 2000 + slotIndex`, preventing background zombies/spies from surviving after exec return. | Linux kernel signals. |

### 4.2 Stronger Isolation Layers (Evaluated for Hardening / Phase 2)

1. **Mount namespace (`CLONE_NEWNS`) + private `/tmp` and `/workspace` bind mount:**
   - Today, global `/tmp` (sticky `1777`) is shared across slots even though `TMPDIR` points to the slot's private `0700` `tmp/`. A cooperative tool uses `$TMPDIR`, but a malicious or hardcoded script writing `/tmp/foo` writes to the shared `/tmp`.
   - With a static self-reexec helper (`/proc/self/exe slot-run` — never an image binary, preserving `security.go`'s trust model), the daemon can `unshare(CLONE_NEWNS | CLONE_NEWPID | CLONE_NEWIPC)` as root, bind-mount `<slot>/tmp` over `/tmp`, bind-mount `<slot>/work` over `/workspace`, mount a private `/proc` (`hidepid=2`), drop to `uid/gid 2000+i` + `PR_SET_NO_NEW_PRIVS`, and `execve("/bin/bash", ...)`.
   - **Tradeoff:** Adds a small per-exec fork/mount cost (~2-5 ms) and requires verifying Cloudflare Containers' container seccomp/capability profile permits nested `mount("proc", ...)` and `pivot_root`/`MS_BIND` inside the microVM.
2. **PID namespace (`CLONE_NEWPID`) + `hidepid=2`:**
   - Without `CLONE_NEWPID` or `hidepid=2` on `/proc`, slot A can read `/proc/<pid>/cmdline` (though NOT `/proc/<pid>/environ` or `/proc/<pid>/mem`, which are `0400` owned by slot B's UID). If a sibling passes a secret on a command line (`curl -H "Authorization: Bearer ..."`), `/proc/<pid>/cmdline` would expose it!
   - Mounting `/proc` with `hidepid=2` (or per-slot `CLONE_NEWPID` + private `/proc`) closes `/proc/<pid>/cmdline` completely.
3. **Per-slot cgroup v2 (`pids.max`, `memory.max`, `cpu.weight`) / `RLIMIT_NPROC`:**
   - Without per-slot cgroup limits, one slot can fork-bomb or allocate all 12 GiB RAM, triggering the container OOM killer and taking down sibling slots on that VM.
   - If the container exposes a writable cgroup v2 subtree (`/sys/fs/cgroup`), the daemon can create `slot-<i>` child cgroups with `pids.max = 256`, `memory.max = floor(mem / maxSlots) * 1.5`, and `cpu.weight = 100`. Where cgroups are read-only, `setrlimit(RLIMIT_NPROC)` per slot UID (since `RLIMIT_NPROC` is accounted per real UID on Linux!) naturally caps fork bombs per slot because every slot has a distinct UID `2000+i`!
4. **Network namespace (`CLONE_NEWNET`):**
   - Slots currently share the container's loopback interface (`127.0.0.1`), so a server bound to `127.0.0.1:PORT` in slot A is reachable by slot B while both run concurrently. (Note: post-exec process cleanup kills slot processes on command exit, narrowing the window to simultaneous execs.) Full loopback isolation would require per-slot `CLONE_NEWNET` + veth/slirp routing to the container egress proxy.

---

## 5. Workspace & Commit Semantics

### Phase 1 (Implemented in Draft Slice): Ephemeral / No-Commit Mode

- Pooled bash commands run in the slot's private workdir (`work/`, exposed as `/workspace` in reported `cwd`) with `commit.skip = true`.
- Results return via `stdout`, `stderr`, and `exitCode`.
- Files written inside `/workspace` persist across consecutive bash commands of the **same agent** while it retains its warm slot, and are wiped when the slot is evicted or the VM idles out.
- **No repo ref lease is taken**, so `N=100` agents sharing the same repo/branch (or having no repo) never hit `409 ref_leased`.
- This directly serves test/verify/lint/eval/compute swarms where workers run code and return structured answers to a leader.

### Phase 2 (Planned Follow-Up): Per-Slot Workdir Delta Commit onto Agent's Own Branch

To support coding swarms that modify repository files on pooled VMs:
1. Mount one **read-only lazy FUSE lowerdir** per base commit (or per lineage) shared across slots on the VM, with a **per-slot writable overlayfs upperdir** on the container's disk (not the shared 512 MiB RAM tmpfs, which would exhaust at `10 × 512 MiB` or starve siblings; `standard-4` has 20 GB disk -> up to ~1.5 GB quota per slot).
2. Each slot's overlayfs mounts at `<slot>/work`, owned by `2000+slotIndex`.
3. On exec completion, `/pool/collect_delta` walks **only** `<slot>/upper` and commits the delta to the agent's own `(lineage, branch)` via `LineageDO`, never touching sibling slots.
4. Requires each worker agent to have its own branch (owned by the separate `swarm/primitive-*` effort for `delegate` per-child branches).

---

## 6. Tenant Isolation

**Invariant: Tenants NEVER share a pooled VM, DO, or container.**

1. **DO addressing:** `CamelFsClient.execPooledVm` computes `poolLineageId(this.tenantId) = "pool:" + this.tenantId` using the authenticated `tenantId` from the request/agent context. Tenant A and Tenant B always route to disjoint `CamelfsLineageDO` instances.
2. **Stored tenant assertion:** On first use, `pool_meta` persists `tenant_id`. Every `execPooledVm` / `releasePoolSlot` / `listPoolVms` / `stopPoolVm` verifies `req.tenantId === pool_meta.tenant_id` and rejects any mismatch with `403 forbidden`.
3. **Container identity:** `vmId = encodeVmId("pool:" + tenantId)` embeds the tenant-scoped pool lineage ID. `CamelfsContainerDO.initializeLineage` binds `bound-vm-v1` and `blob-lineage-v1` immutably for the container's lifetime.
4. **Abuse & billing attribution:** Every pooled VM calls `tenantStub.admitAbuseVm(vmId, "pool:" + tenantId)` on boot and `finishAbuseVm` on stop/loss under that tenant's own `TenantDO`.

---

## 7. Failure Blast Radius & Recovery

| Failure mode | Dedicated VM blast radius | Pooled VM blast radius | Recovery |
|---|---|---|---|
| Container OOM / kernel panic / CF eviction | 1 agent | Up to `k` agents sharing that VM (`k <= 10`), **0 other tenants** | In-flight execs fail with `410 vm_lost` or `5xx`; allocator calls `markVmDead(vmId)` (clearing all slots on that VM and enqueueing container destroy + abuse release); caller retries once onto a healthy/new VM. |
| Single command timeout / hang | 1 agent | **1 slot** (isolated by per-slot mutex + `Setpgid` + UID kill) | Daemon kills `-pgid` and all `uid == 2000+slotIndex` processes, returns `timedOut: true` (exit 124). Sibling slots are unaffected. |
| Disk / tmpfs exhaustion by one slot | 1 agent | Up to `k` agents on that VM until per-slot quotas/cgroups land | Short-term: container-level disk limit + slot wipe on eviction. Follow-up: per-slot disk quota / tmpfs size cap. |
| CPU / fork storm by one slot | 1 agent | CPU contention across `k` slots on that VM | Follow-up: per-slot `RLIMIT_NPROC` (per UID) + cgroup v2 `pids.max` / `cpu.weight`. |

---

## 8. Idle Lifecycle and Reuse

- **Slot lease:** Held for `timeoutS * 1000 + 30_000 ms` while an exec is running (`state = 'busy'`). Immediately released to `state = 'idle'` when the exec returns (or reclaimed if expired).
- **Warm slot affinity:** Idle slots stay associated with their last `agentId` until either (a) the same agent runs again (instant reuse, zero directory churn), (b) another agent needs a slot when all indices are occupied (LRU eviction + fresh `slotId` + directory wipe), or (c) the VM idles out.
- **Pool VM idle timeout:** Default `60 s` (respecting `sandbox.idleTimeoutSeconds` up to the size cap, never inheriting the `300 s` funded dedicated default unless explicitly requested — keeping idle memory/disk footprint 5× lower for bursty swarms).
- **Reaping:** `CamelfsLineageDO.alarm()` calls `reapIdlePoolVms(now)`. A `'running'` pool VM with `0` busy slots and `now - last_active_at >= idle_timeout_s * 1000` is stopped (`/pool/unmount`, container destroyed, `finishAbuseVm`), and all its slot rows are deleted.

---

## 9. Billing Split of VM-Seconds Across Slots

Cloudflare Containers bills a running container at `vmUsdPerSecond(size)` (`v2/worker/src/lib/vm-size.ts`), e.g. `$0.0001114/s` for `standard-4` (`4 vCPU / 12 GiB / 20 GB`).

Three candidate billing models for pooled execs:

1. **Active-concurrency wall split (implemented in draft slice):**
   - When a slot completes an exec of wall duration `durationMs`, the allocator records the concurrency `c = max(1, peakOrCurrentBusySlotsOnVm)` observed on that VM and attributes `billableMs = Math.max(1, Math.round(durationMs / c))` at `instanceType` to that agent's run (`onVmBillableMs`).
   - *Pros:* When `10` agents run concurrently on 1 `standard-4` for `1.0 s`, each agent is billed `0.1 s` of `standard-4` -> sum across the 10 agents equals `1.0 s` of `standard-4` (`$0.0001114`), matching Cloudflare's actual bill! When only `1` agent uses the pooled VM, it pays `1.0 s` (no under-billing / arbitrage).
   - *Cons:* Slight variance per agent depending on instantaneous overlap; a true integral `∫ dt / c(t)` over slot start/end events is even more exact (easy to compute inside the single-threaded pool DO on every acquire/release transition!).
2. **Fixed fractional slot rate (`durationMs / maxSlots`):**
   - Predictable per-agent price regardless of concurrency, but if a tenant runs 1 agent in `"pooled"` mode on `standard-4`, they would pay `1/10` of Cloudflare's container cost (economic arbitrage).
3. **Exact interval integration (`∫ dt / c(t)`):**
   - On every slot `busy` start or end at timestamp `t`, the pool DO credits `(t - lastTickAt) / busyCount` ms to every currently busy slot. Sum of billed ms across all slots is mathematically identical to active VM wall time (zero drift, zero arbitrage).

The draft slice uses **concurrent-slot split (`Math.max(1, Math.round(durationMs / concurrentSlots))`)** using `max(busyAtStart, busyAtEnd)` as a simple, deterministic starting point; upgrading to exact `∫ dt / c(t)` tracking in `vm-pool.ts` is ~20 lines if Miguel approves the model.

---

## 10. Threat Model & Open Security Questions for Miguel

### Threat Model

- **Trust boundary 1 (cross-tenant):** Untrusted Tenant A vs Tenant B. **Mitigation:** Hard separation by DO ID (`pool:<tenantId>`), stored `pool_meta.tenant_id`, and container ID (`vm_<b64(pool:<tenantId>)>_<rand>`). Never shared.
- **Trust boundary 2 (tenant vs daemon/platform):** Prompt-injected agent attempting to steal `CAMELFS_DAEMON_TOKEN`, read `/proc/1/*`, escape container, or bypass egress controls. **Mitigation:** Identical to dedicated containers (`PR_SET_DUMPABLE=0`, `CAMELFS_DAEMON_TOKEN` unset, UID `2000+i`, zero groups, `PR_SET_NO_NEW_PRIVS`, `CamelfsContainerDO` egress gateway, immutable policy keys).
- **Trust boundary 3 (intra-tenant agent A vs agent B on the same pooled VM):**
  - *Scenario:* Within one tenant's swarm, Agent A processes untrusted external content (e.g., an untrusted GitHub issue or web page) and gets prompt-injected, while Agent B on the same VM holds sensitive workspace data or per-exec env vars.
  - *Protected in draft slice:*
    - Agent A cannot read/write/list Agent B's `work/`, `home/`, `tmp/`, `cache/` (`0700` owned by distinct UIDs `2000+i`, parent `0711`).
    - Agent A cannot read Agent B's `/proc/<pid>/environ` or `/proc/<pid>/mem` (different UIDs).
    - Agent A cannot signal/ptrace Agent B's processes (different UIDs).
    - Agent A cannot access Agent B's SysV IPC / POSIX mqueues (`CLONE_NEWIPC` when root).
    - Agent A cannot read Agent B's leftover files after slot eviction (full kill + `os.RemoveAll` on `slotId` change).
    - Agents with different `network`, `egressSecrets`, `sandbox` environment, or `workspace` access never share a VM (`policyKey` partitioning).
  - *Residual risks (known gaps in draft slice — why this PR is DRAFT for security review):*
    1. **Global `/proc` cmdline visibility:** Without `hidepid=2` or `CLONE_NEWPID` + private `/proc`, Agent A can read `/proc/<B_pid>/cmdline` (command arguments, though not env vars) of concurrently running Agent B.
    2. **Global `/tmp` and `/dev/shm`:** Although `$TMPDIR` points to the slot's private `0700` dir, `/tmp` (mode `1777`) and `/dev/shm` are still shared across slots unless wrapped in `CLONE_NEWNS` with per-slot bind mounts.
    3. **Shared loopback network (`127.0.0.1`):** Without `CLONE_NEWNET`, a short-lived localhost server started during Agent B's exec could be probed by concurrently running Agent A.
    4. **Resource DoS (OOM / fork bomb / disk fill):** Without per-slot cgroups (`memory.max`, `pids.max`) and `RLIMIT_NPROC`, one runaway slot can OOM-kill the container or fill container disk, affecting up to `k-1` sibling slots of the same tenant.
    5. **Shared `egressSecrets` gateway:** All slots on a VM share the `CamelfsContainerDO` egress proxy. Partitioning by `vmEgressKey` ensures only agents with identical secret bindings share a VM, so Agent A already had those same bindings — unless a tenant expects per-agent revocation granularity.

### Open Questions for Miguel

1. **Minimum isolation bar for GA opt-in:** Is per-slot UID (`2000+i`) + `0700` dirs + `PR_SET_NO_NEW_PRIVS` + `CLONE_NEWIPC` + same-tenant/same-policy partitioning sufficient for an opt-in `"pooled"` mode, or do we require a self-reexec `CLONE_NEWNS | CLONE_NEWPID` wrapper (private `/tmp`, private `/proc` with `hidepid=2`) before removing the draft/feature gate?
2. **Loopback isolation (`CLONE_NEWNET`):** Do we need per-slot network namespaces to isolate `127.0.0.1` between same-tenant swarm workers, or is documenting "same-tenant pooled workers share localhost during overlapping execs" acceptable for opt-in pooled mode?
3. **`egressSecrets` in pooled mode:** Should pooled mode allow `egressSecrets` when `vmEgressKey` matches identically (current draft), or forbid `egressSecrets` on pooled agents entirely so vault-bound agents always use dedicated VMs?
4. **Default `instanceType` for pooled mode:** When an agent sets `sandbox: { mode: "pooled" }` without `instanceType`, should it follow `CAMELFS_CONTAINER_INSTANCE` (`standard-2`, `k=4`, current draft) or auto-select `standard-4` (`k=10`) when `CAMELFS_VM_SIZES=on`?
5. **Billing model:** Approve active-concurrency wall split (`∫ dt / c(t)` / `durationMs / concurrentSlots`), or prefer another split (e.g., billing idle tail to the pool's tenant)?
6. **DO placement:** Hosting the tenant pool allocator in `CamelfsLineageDO` at `idFromName("pool:" + tenantId)` avoids a new DO class/migration during review. Before GA, should it stay there or move to a dedicated `CamelfsPoolDO` class in `camelrun-v2-prod-camelfs`?
7. **Phase 2 commits:** For coding swarms that need file persistence from pooled VMs, should Phase 2 build per-slot overlayfs upperdirs committed onto each agent's own branch, or keep `"pooled"` strictly ephemeral/no-commit and steer stateful coding swarms to dedicated VMs + branch merge?
