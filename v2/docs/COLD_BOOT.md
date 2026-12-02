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

## Base snapshot

`CAMELFS_BASE=snapshot` (default `image`) boots a workspace container from a **container snapshot** of Cloudflare's
stock `cloudflare/debian-trixie` image with our daemon and tools installed, instead of from our 709 MB image. The stock
image is already on every host, so the first boot on a host that has not seen our image no longer waits for the pull.

Measured on the pilot (24 boots, 8 at a time, container start to an authenticated daemon `/healthz`):

| Series (2026-12-02, 24 boots per run) | Runs | OK | p50 | p90 | max |
| --- | --- | --- | --- | --- | --- |
| Experiment: snapshot on hosts that had not seen it | 2 | 48/48 | 0.5-3.6 s | 4.9-6.0 s | 6.6-6.8 s |
| Experiment: our 709 MB image on hosts that had not seen it | 1 | 23/24 | 3.4 s | 11.9 s | 12.3 s |
| Base snapshot, a fresh generation | 3 | 63/72 | 0.30-0.55 s | 6.3-13.4 s | 7.0-28.8 s |
| Base snapshot, on hosts that have it | 6 | 136/144 | 0.27-4.7 s | 0.38-13.1 s | 0.95-18.1 s |
| Our image, on hosts that have it | 4 | 90/96 | 0.30-4.2 s | 7.0-9.1 s | 7.4-11.7 s |

The snapshot is 338 MB (the experiment's 254 MB kept the stock Node.js; ours replaces it). The failures above are
starts that had not answered at the 30 s readiness deadline. With the start instrumented (the `bench-boot` test hook,
180 s), every slow start answered in the end, after 13-51 s for the snapshot and 32 s for the image: `start()`
returned at once, and the container accepted its first exec at the same moment its daemon first answered `/healthz`,
so the time is the platform's, before our process runs. Three snapshot starts in one colo begun within 3 s all took
48-51 s, as if they waited for one fetch of the snapshot. Every container start (image, snapshot restore and the
canary's restore) is therefore given 120 s to answer (`CONTAINER_READY_TIMEOUT_MS`), not 30 s.

Our image cannot simply be built `FROM` the stock image to share its layers: `cloudflare/debian-trixie` is a managed
identifier with no registry reference, digest or layer list (Cloudflare's registry refuses it to an account's pull
credential, it is not on Docker Hub), and Cloudflare rebuilds it without notice (the docs name Node 24.20.0, hosts run
24.22.1).

### What is in it

- **The daemon**: `camelfs-cf-containerd`, built reproducibly (`v2/camelfsd/base/camelfs_base.py`: a pinned Go
  toolchain, `-trimpath`, no build id), the same source as the image's.
- **The tools tarball**: the image's package set (`camelfsd/Dockerfile.cf-container`), as the exact Debian packages
  of one snapshot.debian.org timestamp (`camelfsd/base/base.lock.json`: version and sha256 of each of the 175
  packages, the suites' Release files), and the official Node.js release pinned by sha256. It is installed with apt
  from the tarball's own repository; the build has no internet.
- Their sha256 are compiled into the Worker (`worker/src/camelfs/base-manifest.ts`), checked by CI
  (`check-daemon`), by the deploy (`publish.sh` refuses other bytes), by the Worker serving them to the build, and by
  the build container before it uses them (`CAMELFS_SECURITY.md`, Base snapshot).

**Differences from the image**, both Debian trixie with the same packages:

| | Image | Base snapshot |
| --- | --- | --- |
| Base | `node:24-trixie-slim` (unpinned) | Cloudflare's `cloudflare/debian-trixie` (updated by Cloudflare) |
| Node.js | 24.23.0 | 24.23.0 (ours, over the stock 24.22.1) |
| Debian packages | whatever apt served when the image was built | pinned at `debianSnapshot` (`base.config.json`); git 2.47.3, Python 3.13.5, gh 2.46.0, ripgrep 14.1.1, gcc 14.2.0, curl 8.14.1, jq 1.7.1 |
| Updates | rebuilt on a camelfsd change | bump `debianSnapshot` (or the Node pin), `lock`, `build`, commit |

The stock image's own files (libc and the rest of Debian slim) are Cloudflare's: a build records them (`stock`:
Debian version, stock Node, libc6) in the registry and in `camelfs_base_build_ready`. Our packages upgrade any of them
they need (apt), never downgrade one.

### Lifecycle

- **Key**: (stock image, daemon digest, tarball digest, daemon protocol), `base-<32 hex>`. Another key is another base.
- **One base per deployment.** A snapshot handle restores from any Durable Object, it holds nothing of a tenant, and
  every restore refreshes its 30-day TTL, so one base serves every account and stays alive while anything boots. Per
  account, every new account's first boot would pay a 60-90 s build, and quiet accounts' bases would expire. The
  registry is one `CamelfsContainerDO` (`camelfs-base-registry`); boots read its handle through an isolate cache (at
  most one call a minute per isolate).
- **Builds are Workflows** (`CamelfsBaseWorkflow`, instance `<key>-g<generation>`): verify the artifacts, start a
  stock builder container (internet off, only the artifact gateway reachable), install and verify, snapshot,
  test-restore the snapshot in a throwaway container (daemon protocol and digest), record it. Boots, the canary and the
  tick asking at once join one instance. A failed build is recorded with its reason, alerts ops
  (`ops.base_snapshot_build_failed`), and is retried after 10 minutes.
- **After a deploy** that changes the key, the first scheduled tick (every 15 minutes) builds the new base, so few boots
  wait for it.
- **The canary**: once an hour (and weekly from the registry's own alarm), the base is test-restored in a throwaway
  container. A snapshot that does not restore twice (Cloudflare updated the stock image, or it expired) is rebuilt at
  once, alerts ops (`ops.base_snapshot_restore_failed`), and the environments built on it are rebuilt after it, five a
  minute. A boot whose container cannot start from the base reports it, and the registry runs the canary (at most every
  5 minutes).
- **A boot that meets no ready base** waits for the build (up to 120 s; `camelfs_base_wait`), then fails with
  `503 sandbox_base_rebuilding`; a failed build answers `503 sandbox_base_failed`; a boot whose restore failed answers
  `503 sandbox_base_restore_failed`. Nothing boots the image instead. `CAMELFS_BASE=image` is the explicit way back
  (every container start logs `bootFrom`).
- **Environments** (`sandbox`) are built on the base snapshot (`CamelfsEnvironmentWorkflow`), and their VMs boot from
  their own snapshot; the environment's scope is the base key, so a new key rebuilds them on their next use, as a new
  image does. With `CAMELFS_BASE=image` they build as before, in their holder's alarm, on the image.

### Operating it

- `GET /v2/internal/camelfs/base` (`X-Admin-Key`): the mode, key, manifest and the registry's row (state, generation,
  snapshot, stock, last canary). `POST /v2/internal/camelfs/base/ensure`, `/canary`, `/rebuild`. With
  `CAMELFS_BASE_TEST_HOOKS=true` (the pilot only) also `/test-invalidate` and `/bench-boot` (`{ "from": "snapshot" }` or
  `"image"`: one fresh container start, timed), and a tenant key may call them.
- Analytics Engine: `blob1 = 'base_snapshot'`, `blob3` `base:canary` or `base:build`, `blob5` `ok`, `rebuilt`,
  `restore_failed` or `failed`, `blob4` the key and generation, `double1` the duration.
- Logs: `camelfs_base_build_queued`, `camelfs_base_build_ready`, `camelfs_base_build_failed`, `camelfs_base_canary`,
  `camelfs_base_restore_reported`, `camelfs_base_wait` / `camelfs_base_waited`, and `bootFrom` on
  `camelfs_container_start`.
- Costs and limits: one 254 MB snapshot per generation (20 GB maximum per snapshot; snapshots cannot be listed or
  deleted, they expire 30 days after their last restore), one builder container for about 90 s per build, one 1-10 s
  throwaway restore an hour. Snapshots are a public beta feature and do not support jurisdictions.

## Measuring

Every boot or reuse logs `camelfs_vm_boot` (`reused`, `kind`, the phase marks, `totalMs`). Every boot (not a reuse)
also writes an Analytics Engine point to `camelrun_runs_prod`: `blob1 = 'vm_boot'`, `blob5` the kind (`cold`,
`limited` for a limited-network boot, `environment` for a boot from an environment's snapshot, `failed` for a boot
whose container did not start or mount, with `blob7` its error code), `blob6` what the container started from
(`image`, `base_snapshot` or `environment`; empty before 2026-12-03), `double1` the boot's total ms, `blob2` the
tenant, `blob3` the agent and `blob4` the VM id. The phases are in `double12`.. (`VM_BOOT_PHASES`
in `lineage-do.ts`: `containerStartMs`, `containerBootMs`, `execReadyMs`, `mountMs`, `containerHopMs`, `unusedMs`,
`admitVmMs`, `parallelMs`, `admissionMs`).

Before the removal, `blob5` was `off` for an unrestricted cold boot (`miss` with the pool on), `hit` for a pool boot,
and `reused` for a reuse (one point per command); `double17` was the pool claim and is now always 0. Read `off` and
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
that started. Compare a day before and after a `CAMELFS_BASE` change.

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

The tail that remains is the first boot on a host that has not pulled the image yet (6-13 s with the 709 MB image);
`CAMELFS_BASE=snapshot` removes most of it ([Base snapshot](#base-snapshot)).

**Cost.** Containers bill memory and disk for every second they run, and CPU only for active use. No container runs
while no workspace is in use: a VM stops `CAMELFS_VM_IDLE_TIMEOUT_S` (60) seconds after its last command. Tenants are
billed VM time per command (each exec's `billableMs`), never for boots or idle time.
