# Warm sandboxes: the container pool and keep-warm

A bash agent's first command used to wait for its workspace VM to boot. In production on 2026-12-01 the VM was ready
2.9 s (p50) and up to 12.8 s after the run started; the command itself took about 0.1 s. Two mechanisms take the
container cold start off that path. Both live in `worker/src/camelfs/` and are configured per deployment.

## Warm container pool (`WARM_POOL_SIZE`)

`CamelfsContainerDO` runs one Cloudflare Container. A VM used to be named after the container it cold-started
(`idFromName(vmId)`). Now a boot first asks the pool manager (one `CamelfsContainerDO` instance named
`warm-pool:default`) for a slot:

- **Hit.** The slot's container is already started and its daemon answers `/healthz`. The VM id carries the slot
  (`vm_<lineage>_p<16 hex>`), every daemon call routes to `pool-<slot>` (`containerKeyForVm`), and the boot only binds
  the container to the VM (`initializeLineage`) and mounts the tree.
- **Miss** (pool empty). The boot cold-starts its own container, as before. Nothing else changes.
- **Off** (`WARM_POOL_SIZE=0`). The pool is never asked.
- **Limited networking.** A VM under a `network` policy never claims a slot: pool containers start with open egress,
  and a limited VM needs its internet off and its egress intercepts set before start, so it boots cold. A paused
  (keep-warm) VM resumes only for the network policy it booted under; otherwise it is stopped and replaced.
- **Read-only workspaces** use the pool: read-only is applied when the pooled container is mounted. A paused VM resumes
  only for the workspace policy it was mounted under. A pooled container started on an older daemon image (protocol
  below 4) is replaced when claimed, so it never mounts a read-only workspace writable.

Every boot logs `camelfs_vm_boot` with `warmPool: "hit" | "miss" | "off" | "limited"` and its phase times (`poolClaimMs`,
`mountMs`, ...), and writes an Analytics Engine point to `camelrun_runs_prod`: `blob1 = 'vm_boot'`, `blob5` the result
(`hit`, `miss`, `off`, `limited` for a limited-network cold boot, or `reused` for a VM that was already running), `double1` the boot's total ms, `blob2` the
tenant, `blob3` the agent and `blob4` the VM id. The daily hit rate and boot latency:

```sql
SELECT blob5 AS result, sum(_sample_interval) AS boots,
       quantileWeighted(0.5)(double1, _sample_interval) AS p50_ms, max(double1) AS max_ms
FROM camelrun_runs_prod
WHERE blob1 = 'vm_boot' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY result
```

`GET /v2/internal/camelfs/warm-pool` (admin key) reports the pool itself: `{ target, ready, starting, hits, misses,
hitRate, startFailures, since }`, counters since the manager's first claim. `POST /v2/internal/camelfs/warm-pool/kick` starts the refill loop at once
(it also starts on the first boot after a deploy).

**Isolation.** Only containers that were never mounted are in the pool. An unclaimed slot is bound to no VM and no
lineage, so its blob gateway serves nothing. A claim removes the slot from the pool for good, and `initializeLineage`
binds the container to that one VM: a second VM id on it is refused (`container_already_used`). When the VM stops, the
container is destroyed with it, like a cold-booted one. A fresh slot replaces every claimed one.

**Refill.** The manager's alarm runs every 60 s while the target is above 0. It starts missing slots, checks each
ready slot (`poolHeartbeat`, which also keeps the container's 10-minute orphan alarm away), drops dead ones, trims
extras, and recycles a slot after 30 minutes unclaimed, so a new image reaches the pool within half an hour of a deploy.

**Size and placement.** Production sets `WARM_POOL_SIZE=0` (off since cold boots became fast; see "The cold boot path") and
`CAMELFS_PREWARM=off`; pilot and staging use the default (2). `WARM_POOL_SIZE` is unset = 2, `0` = off, at most 20; anything else is logged
(`camelfs_warm_pool_config_invalid`) and treated as 0. There is one pool per deployment. A slot's Durable Object is
created next to the manager, or at `CAMELFS_WARM_POOL_LOCATION` (a location hint such as `wnam`) when set; a cold
container is created next to its lineage DO instead. Per-region pools need the boot to know its caller's region,
which the lineage DO does not; that is a follow-up.

**Cost.** Containers bill memory and disk for every second they run, and CPU only for active use (Cloudflare list
price, 2026-11: $0.0000025 per GiB-second, $0.00000007 per GB-second, $0.000020 per active vCPU-second). An idle
`standard-1` (1/2 vCPU, 4 GiB, 8 GB) costs about $0.038 an hour, so the pool costs at most
`WARM_POOL_SIZE` × $0.038 an hour (about $55 a month at production's 2; $110 at 4), plus the overlap while a claimed slot is
replaced. The platform pays it: a pooled container is not VM time for any tenant.

## The cold boot path

A boot that does not claim a pool slot (a miss, the pool off, or a limited-network VM) used to run its steps one after
another: admission, the outbox flush to R2, the lease, the pool claim, the VM's admission, and then `/mount`, which first
created the container's Durable Object, started the container and only then mounted. On the pilot with the pool off,
a cold boot took 0.79 s at p50 and 1.14 s at p95 on 2026-12-02 (15 boots; limited-network: 0.83 s and 1.18 s), against
1.46 s and 1.71 s before (limited-network: 1.96 s and 2.67 s):

- **The container starts first.** `prestartContainer` (`CamelfsContainerDO.prestart`) binds the container to its VM,
  under its network policy, and starts it, while the VM's admission runs. `/mount` then finds it running
  (`prestarted`, no second binding). A refused VM's container is destroyed: it was never mounted.
- **The container object exists ahead of time.** The first call into a container Durable Object that does not exist
  yet took 360-940 ms on the pilot, longer than the container start (a `newUniqueId()` object took as long, so it is
  the object's creation, not the name lookup). A lineage creates its next cold boot's container object after it is
  created and after each cold boot (`pretouchNextContainer` → `CamelfsContainerDO.pretouch`: nothing starts, nothing is
  bound, it costs nothing idle), and the next cold boot takes that VM id once. A pretouched object minutes old still
  takes about 300 ms on its first call (p50, pilot); `containerPretouched` in `camelfs_vm_boot` says which boots had one.
- **No flush on the boot path.** The blob gateway asks the lineage for each blob (`readOwnedBlob`), and gets its bytes
  back when it is not in R2 yet (or is hot), so the outbox flush runs in the background.
- **Limited networking.** The interception CA is installed by the container's readiness probe itself (`EGRESS_CA_PROBE`:
  the certificate, its links and the bundle, about 40 ms) instead of `update-ca-certificates` (0.7-1.7 s), and the
  daemon's `/healthz` is polled while that probe runs.

The `vm_boot` point carries the phases in `double12`.. (`VM_BOOT_PHASES` in `lineage-do.ts`: `containerStartMs`,
`containerBootMs`, `execReadyMs`, `mountMs`, `containerHopMs`, `poolClaimMs`, `admitVmMs`, `parallelMs`,
`admissionMs`), since production logs are sampled:

```sql
SELECT blob5 AS result, sum(_sample_interval) AS boots,
       quantileExactWeighted(0.5)(double1, _sample_interval) AS total_p50,
       quantileExactWeighted(0.95)(double1, _sample_interval) AS total_p95,
       quantileExactWeighted(0.5)(double13, _sample_interval) AS container_boot_p50,
       quantileExactWeighted(0.5)(double15, _sample_interval) AS mount_p50
FROM camelrun_runs_prod
WHERE blob1 = 'vm_boot' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY result
```

## Keep-warm (`CAMELFS_VM_KEEPWARM_S`)

The idle reaper stopped a VM `CAMELFS_VM_IDLE_TIMEOUT_S` (60 s) after its last command, and the next command booted a
new one. With `CAMELFS_VM_KEEPWARM_S` above 0 the reaper pauses it instead (`CamelfsLineageDO.pauseIdleVm`):

1. It commits the workspace, exactly as a stop's final sync would, so the repo view is the same.
2. `/pause` stops the tenant's processes (SIGSTOP): a paused VM uses no CPU, and nothing keeps running unbilled.
3. It closes the VM's abuse accounting (`finishAbuseVm`): paused time does not count toward new-account VM minutes.

The next command, or a boot that reuses the VM, resumes it (`resumePausedVm`): the VM is admitted again (quotas,
suspension; a refusal stops it and fails the command with that error), `/resume` continues its processes, and the
command runs in the same shell, with its working directory and variables. A VM still paused `CAMELFS_VM_KEEPWARM_S`
after it was paused is stopped as before (final sync, unmount, container destroyed). Every pause and resume logs
`camelfs_vm_paused` and `camelfs_vm_resumed`.

**Bound.** At most 540 s: a paused VM must stop before `CamelfsContainerDO`'s 10-minute orphan alarm. Its ref lease
(600 s from its boot or last reuse) still applies, so a VM is never kept beyond its lease either. Unset or `0` keeps the
old behaviour. Production sets 540: an idle VM lives at most about 10 minutes.

**Billing.** Unchanged for tenants: VM time is billed per command (each exec's `billableMs`), never for boots, pauses or
idle time. Keep-warm costs the platform an idle container for up to `CAMELFS_VM_KEEPWARM_S` per idle period, about
$0.0057 at 540 s on `standard-1`. A tenant whose agent comes back within that window skips a cold boot (2–12 s).

## Prewarm, and the plan to remove it (`CAMELFS_PREWARM`)

Before the pool, two prewarms hid part of the cold start: one when a run starts (`PiAgentEngine.prewarmVm`, overlapping
the first model call) and one when a Managed Agents session is created. `CAMELFS_PREWARM=on|off` (unset = on; the
older `CAMELFS_VM_PREWARM=off` also turns them off) controls both. With it off, a bash agent's first command boots its
own VM, and that boot claims a pool container when one is ready, so it is only a mount.

A prewarm boots a VM that a run may never use (it is reaped after the idle timeout, at the platform's cost) and takes a
pool slot for it. Once the pool covers boots on its own, prewarm is only cost. The plan:

1. Deploy with `CAMELFS_PREWARM=on` and `WARM_POOL_SIZE=2`.
2. Watch the `vm_boot` hit rate (query above) for a day. Prewarm boots count too; they claim like any boot.
3. When the hit rate (`hit` / (`hit` + `miss`)) is at least 95% over a day, set `CAMELFS_PREWARM=off` and keep watching
   the rate and the first bash command's wait (`camelfs_exec_vm_wait`). Raise `WARM_POOL_SIZE` instead if misses rise.

## Measuring in production

The client probe from the first-turn profile (fresh agents, a "write and verify a file with bash" turn and a read
turn, on `/anthropic/v1` and `/v2`) gives each turn's split from the run's live events: model calls, the first bash
command including its VM wait, and `vmMs`. To compare before and after a deploy, run it with the same agent counts and
read, from `wrangler tail camelrun-v2-prod --format json`:

- `camelfs_vm_boot`: `warmPool` and `totalMs` per boot (hit p50 should be the mount, a few hundred ms);
- `camelfs_container_start`: cold starts only (`bootMs`, `execReadyMs`), which should now be pool refills;
- `camelfs_exec_vm_wait`: how long a command waited for a VM (`prewarmWaitMs`, `bootMs`);
- `camelfs_vm_paused` / `camelfs_vm_resumed`: keep-warm hits (`pausedMs`).

and `GET /v2/internal/camelfs/warm-pool` for the hit rate. A pool of 2 empties under a burst of more than 2 boots
within a refill (one cold start, a few seconds); the misses in the hit rate say when it should be larger.
