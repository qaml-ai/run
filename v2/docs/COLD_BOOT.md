# Workspace cold boot

A bash agent's first command boots its workspace VM: one Cloudflare Container (`CamelfsContainerDO`) started, its
daemon checked and the workspace mounted. Every VM boots cold. On the pilot a cold boot took 0.79 s at p50 and 1.14 s at
p95 on 2026-12-02 (15 boots; limited-network: 0.83 s and 1.18 s); production sees 0.8-1.2 s on our side.

## What was removed (2026-12)

Three mechanisms used to hide a slower cold start (2-12 s). Production ran with all three off from 2026-12-02 (#1353,
#1355), and they were then deleted:

- **The warm container pool** (`WARM_POOL_SIZE`, `CAMELFS_WARM_POOL_LOCATION`, the `/v2/internal/camelfs/warm-pool`
  routes): started, never-mounted containers a boot could claim, so it was only a mount. A pool hit was 0.37 s against
  0.79 s cold, for about $55 a month of idle containers at a pool of 2.
- **Keep-warm** (`CAMELFS_VM_KEEPWARM_S`): the idle reaper paused a VM (SIGSTOP) instead of stopping it, and the next
  command resumed it. A resumed turn took 1.1 s against 2.4 s cold, for a paused container held up to 540 s per idle
  period.
- **Prewarm** (`CAMELFS_PREWARM`, `CAMELFS_VM_PREWARM`): a run's start and a Managed Agents session's creation booted
  the VM ahead of the first command, often for runs that never used it.

A VM's container is always the `CamelfsContainerDO` named by its VM id, and serves that one VM. The daemon's `/pause`
and `/resume` stay: abuse suspension uses them. Setting a removed variable does nothing.

## The boot path

`CamelfsLineageDO.bootOrReuseVmOnRef` reuses a running VM of the same holder and policy, else boots one:

- **The container starts first.** `prestartContainer` (`CamelfsContainerDO.prestart`) binds the container to its VM,
  under its network policy and environment, and starts it, while the ref lease and the VM's admission run. `/mount`
  then finds it running (`prestarted`, no second binding). A refused VM's container is destroyed: it was never mounted.
- **No flush on the boot path.** The blob gateway asks the lineage for each blob (`readOwnedBlob`), and gets its bytes
  back when it is not in R2 yet (or is hot), so the outbox flush runs in the background.
- **Limited networking.** The container starts with its internet off and its egress intercepts set. The interception
  CA is installed by the container's readiness probe itself (`EGRESS_CA_PROBE`: the certificate, its links and the
  bundle, about 40 ms) instead of `update-ca-certificates` (0.7-1.7 s), and the daemon's `/healthz` is polled while that
  probe runs.
- **Environments** boot from their snapshot (`start({ containerSnapshot })`), never from the bare image.
- **One round trip per command.** `/exec` with `collect` returns the workspace's first delta chunk with the command's
  result, or `deltaError` naming why it could not collect (reported as the command's `commit.error`). There is no
  fallback to a separate `/collect_delta` for the first chunk; later chunks of a large delta come from it.

## Hedged start (`CAMELFS_BOOT_HEDGE_MS`)

When set (at least 500), a container start that has not answered within that many milliseconds gets a second start
under a new VM id (`CamelfsLineageDO.startHedged`); the first ready is the VM, the other is destroyed once its start
settles, and the VM's abuse admission moves to the winner. `hedgeMs` (`double17`) says when the hedge began.

## Readiness deadline

A starting container has 120 s (`CONTAINER_READY_TIMEOUT_MS` in `worker/src/camelfs/container-do.ts`) to run the
readiness probe and answer an authenticated `/healthz`, whether it starts from the image or from an environment's
snapshot. On the pilot (2026-12-02) some starts did not answer within the former 30 s deadline; instrumented, every one
answered in the end, after 32 s for the image and 13-51 s for a snapshot on a host that had not seen it: `start()`
returned at once and the first exec ran when the daemon first answered, so the time is the platform's, before our
process runs.

From 2026-12-02 to 2026-12-03 workspaces could boot from a snapshot of Cloudflare's stock image with our daemon and
tools installed (`CAMELFS_BASE=snapshot`). It was removed in favour of the one image path: every workspace boots from
the camelFS image, or from its environment's snapshot.

## Destroy deadline

A container whose start failed (or whose mount failed) is destroyed before the boot reports the failure. Cloudflare's
`destroy()` has hung for minutes, so every destroy is bounded: `CONTAINER_DESTROY_DEADLINE_MS` (15 s) inside
`CamelfsContainerDO`, 5 s more for `destroyContainerInstance`'s call into it, and `CONTAINER_PRESTART_DEADLINE_MS`
(readiness + destroy + 30 s) for a whole prestart. Past a deadline the caller gets `504 container_destroy_timeout` or
`504 container_start_timeout`, and the container's orphan alarm (itself bounded, and re-armed after a timeout) destroys
it later. A failed boot's `vm_boot` point is written before the destroy.

## Measuring

Every boot or reuse logs `camelfs_vm_boot` (`reused`, `kind`, the phase marks, `totalMs`). Every boot (not a reuse)
also writes an Analytics Engine point to `camelrun_runs_prod`: `blob1 = 'vm_boot'`, `blob5` the kind (`cold`,
`limited` for a limited-network boot, `environment` for a boot from an environment's snapshot, `failed` for a boot
whose container did not start or mount, with `blob7` its error code), `blob6` what the container started from
(`image` or `environment`; empty before 2026-12-03, and
`base_snapshot` for the snapshot base's boots until its removal), `double1` the boot's total ms, `blob2` the
tenant, `blob3` the agent and `blob4` the VM id. The phases are in `double12`.. (`VM_BOOT_PHASES`
in `lineage-do.ts`: `containerStartMs`, `containerBootMs`, `execReadyMs`, `mountMs`, `containerHopMs`, `hedgeMs`,
`admitVmMs`, `parallelMs`, `admissionMs`).

Before the removal, `blob5` was `off` for an unrestricted cold boot (`miss` with the pool on), `hit` for a pool boot,
and `reused` for a reuse (one point per command); `double17` was the pool claim, then 0, and since 2026-12-04 is `hedgeMs` (0 when a boot was not hedged). Read `off` and
`cold` together across the change:

```sql
SELECT if(blob5 = 'off', 'cold', blob5) AS kind, sum(_sample_interval) AS boots,
       quantileExactWeighted(0.5)(double1, _sample_interval) AS total_p50,
       quantileExactWeighted(0.95)(double1, _sample_interval) AS total_p95,
       quantileExactWeighted(0.5)(double13, _sample_interval) AS container_boot_p50,
       quantileExactWeighted(0.5)(double15, _sample_interval) AS mount_p50
FROM camelrun_runs_prod
WHERE blob1 = 'vm_boot' AND blob5 NOT IN ('reused', 'hit', 'miss') AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY kind
```

Boots by what they started from (`blob6`; empty before 2026-12-03): the failure rate, then the boot time of the ones
that started.

```sql
SELECT blob6 AS boot_from, sum(_sample_interval) AS boots,
       sum(if(blob5 = 'failed', _sample_interval, 0)) / sum(_sample_interval) AS failure_rate
FROM camelrun_runs_prod
WHERE blob1 = 'vm_boot' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY boot_from;

SELECT blob6 AS boot_from, sum(_sample_interval) AS boots,
       quantileExactWeighted(0.5)(double1, _sample_interval) AS total_p50,
       quantileExactWeighted(0.9)(double1, _sample_interval) AS total_p90,
       quantileExactWeighted(0.99)(double1, _sample_interval) AS total_p99
FROM camelrun_runs_prod
WHERE blob1 = 'vm_boot' AND blob5 != 'failed' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY boot_from
```

From `wrangler tail camelrun-v2-prod --format json`:

- `camelfs_vm_boot`: per boot or reuse, `totalMs` and its phases;
- `camelfs_container_start`: each container start (`bootMs`, `execReadyMs`, `healthzMs`);
- `camelfs_exec_vm_wait`: how long a command waited for its repository and VM (`repoMs`, `bootMs`).

The tail that remains is the first boot on a host that has not pulled the image yet (6-13 s with the 709 MB image).

**Cost.** Containers bill memory and disk for every second they run, and CPU only for active use. No container runs
while no workspace is in use: a VM stops `CAMELFS_VM_IDLE_TIMEOUT_S` (60) seconds after its last command. Tenants are
billed VM time per command (each exec's `billableMs`), never for boots or idle time.
