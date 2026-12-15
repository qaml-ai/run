# Workspace cold boot

A bash agent's first command needs its workspace VM: one Cloudflare Container (`CamelfsContainerDO`) started, its
daemon checked and the workspace mounted. On the pilot a cold boot took 0.79 s at p50 and 1.14 s at p95 on 2026-12-02
(15 boots). Production over the 7 days to 2026-12-04 saw 1.0 s at p50, 4.5 s at p75 and 8.4 s at p90: about a quarter
of boots land on a host that has not pulled the image yet and wait 7-8 s for it. A fresh agent's first command ran
2.4-3.6 s after its run was requested, 10.3 s on such a host.

## Prewarm (2026-12-04; lazy swarm gating 2026-12-09)

A bash agent's VM boots while the model runs, so the first command usually finds it running, without booting VMs for
swarm workers that never execute a shell command:

- **Policy (`sandbox.prewarm`).** `"auto"` (default when absent), `"always"`, or `"never"`:
  - `"auto"`: does **not** boot on `upsert`; boots on `run` start only for single/low-concurrency interactive agents
    (`activeBusyAgents <= 3`, not a delegated child, fewer than `PREWARM_MAX_UNUSED` (2) consecutive unused prewarms);
    and **always** starts booting the moment a model stream begins emitting a `bash` tool call (`toolcall_start`, zero
    wasted VMs).
  - `"always"`: boots eagerly on `upsert`, `run`, and streamed `bash` tool calls, bypassing child/burst/unused gating.
  - `"never"`: never prewarms (`upsert`, `run`, or `toolcall`); the VM boots strictly when a command executes.
- **Gate.** Requires the `bash` tool enabled (`builtins` includes `"bash"` and `builtinTools`, if set, includes `"bash"`),
  `CAMELFS_PREWARM !== "off"`, VM credits, none already in flight, and no VM already known up. An agent whose last
  `PREWARM_MAX_UNUSED` (2) speculative prewarms booted a VM no command used gets no more speculative run-start prewarms
  until it runs a command (`camelfs:prewarm_unused` in the AgentDO's KV, reset by every command); streamed `bash`
  tool-call prewarms still fire.
- **One VM.** The prewarm boots exactly the VM the command would (`vmRequestFor` in `pi/camelfs-env.ts`: the same
  network, workspace, environment, size, services and vault policy) and saves its session; a command that starts while
  the prewarm runs waits for it (`awaitVmPrewarm`) instead of booting a second.
- **Cost.** A prewarmed VM idles out after `PREWARM_IDLE_TIMEOUT_S` (30 s, or `CAMELFS_VM_IDLE_TIMEOUT_S` when that is
  shorter) unless a command runs; the first command raises it to the usual idle timeout (the lineage's
  `active_idle_timeout_s`). An unused prewarm costs the platform about $0.0005 at `standard-2`. Tenants are billed VM
  time per command as before, never for a prewarm.
- **Logs.** `camelfs_vm_prewarm` (`trigger` `run`, `upsert`, or `toolcall`, `reused`, `repoMs`, `bootMs`, `totalMs`),
  `camelfs_vm_prewarm_skipped` and `camelfs_vm_prewarm_failed`. A command that waited for a prewarm still in flight
  counts that wait in its run's `vmBootMs` (and `prewarmWaitMs` in `camelfs_bash_timing`); one that found its VM up
  counts none.
- **Which features need a VM.** Pure model turns (`builtins: []`), file tools (`builtins: ["files"]`: `read`, `write`,
  `edit`, `delete_file`, `list_files`, `grep_files`, `view_image`, `render_image`, `repo_checkpoint`, `repo_restore`,
  `repo_history`, `repo_diff`), `codemode` (including `fs.readFile` / `fs.writeFile` / `fs.readdir`), workspace memory
  mounts (`/workspace/MEMORY.md`), skills (`/.skills`), `workspace.readOnly`/`readOnlyPaths`, `run_files` attachments,
  `wf.commit`, `delegate` child branches/`forkRepo`, and `sandbox.services` alone (until a command runs) boot **0 VMs**.
  A VM is booted only for `bash`, `wf.bash`, a run's `verify` command, `AgentDO.runWorkspaceSetup` (Managed Agents
  `github_repository` git clones), or a one-time environment snapshot build when `sandbox.packages` / `setup` / `env` /
  `files` / `layout` / `dockerfile` is configured.
- **Measured** on the pilot (2026-12-04, fresh agents, upsert then run, a mock model answering with bash after 900 ms):
  first command p50 2.48-2.56 s before, 2.07-2.10 s after; p90 5.6 s before, 2.6 s after (warm hosts). Local Miniflare +
  `camelfs-cf-containerd` before/after (2026-12-09, `mock/default`): 50 delegated bash workers at 0% exec dropped from
  50 -> 0 VMs (-100%), 50 at 20% exec from 50 -> 10 VMs (-80%, 0 wasted); 50 external fan-out workers at 0% exec from
  50 -> 9 VMs (`auto`, -82%) and 50 -> 0 VMs (`never`, -100%); single interactive agent (`[DELAY:900]`) stayed at
  `vmBootMs p50 = 0 ms` (`runMs p50 = 993 ms` vs `991 ms` before).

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
  the VM ahead of the first command, often for runs that never used it. It is back, gated, since 2026-12-04 (above);
  `CAMELFS_VM_PREWARM` stays removed.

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

## Isolate startup: the Worker as separate modules

Every cold isolate, the front Worker's and each Durable Object's after eviction, parses the Worker's code before it
runs anything. One 5.6 MB bundle was parsed whole: about 187 ms on a GitHub runner and 310-360 ms on a pool sprite
(`wrangler check startup`, v2/perf/README.md), most of it parse and compile rather than our top-level code. The
deployed configs build the Worker with `scripts/split-build.mjs` (esbuild code splitting) into separate ES modules and
upload them as they are (`no_bundle`, `find_additional_modules`). Whatever sits behind a dynamic `import()` is its own
module, parsed only when first used: hosted MCP, the
`/anthropic` and `/openai/v1` facades (`lazyRoute` in `index.ts`), the LangGraph importer, postal-mime and the
disposable-domain list. A cold isolate loads about 4.5 MB of 5.3 MB. The model provider SDKs stay static: pi-ai's
`api/*.lazy` wrappers broke the single-bundle builds the tests use (esbuild's lazy init of `models.js`). Keep new rarely used subsystems behind such an
import; a static import from `index.ts` puts them back on every cold start. A class the entry exports (a Durable
Object or a Workflow) is always loaded, so it reaches the rest of its subsystem through `import()` too: the OpenAI
automation Workflow loads the facade's routes in its steps, and the AgentCore routes load on the first `/agentcore`
or `/v2/agentcore` request (`compat/agentcore/paths.ts` is all the entry imports). The top level of every loaded module
runs at startup as well: build zod schemas and other tables on first use (`lib/lazy.ts`), not at import. Since
2026-12-05 a cold isolate loads 4,298 KiB, 174 ms against 184 ms before on one sprite (`tests/cold-load.test.ts` pins
what stays out; `docs/perf/worker-profile-2026-12-05.md` has the profile).

## Idle timeout after a command

A VM stops after its idle timeout. It boots with `CAMELFS_VM_IDLE_TIMEOUT_S` (60 s; a prewarm with 30 s), and its first
command raises it to its active idle timeout (`vms.active_idle_timeout_s`). The agent's `sandbox.idleTimeoutSeconds`
takes precedence (60–540 s at the default size, less at larger sizes). Otherwise, for accounts whose VM time no abuse quota
counts (funded, staff and operator accounts: the TenantDO's admission answers `vmTimeCounted: false`) that is
`CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S` (300 s, at most 540 for the ref lease and the container's orphan alarm), so a run
within five minutes finds its VM running (first command about 1.2 s instead of a boot). New and unfunded accounts keep
60 s by default. Their idle VM time counts toward any applicable daily VM quota and anomaly checks.
The platform pays for idle time.

## Keeping a just-used agent resident

A follow-up run's first cost is often not the VM but the AgentDO: the platform evicts an idle object after about
70-140 s, and re-activating it took 350-600 ms (up to 1.8 s) before `startRun` ran (production, 2026-12-04). When a run
ends and the agent's VM stays up after its last command longer than 60 s (its active idle timeout, kept in the
AgentDO's KV as `camelfs:vm_active_idle_s`), the AgentDO pushes the alarm job `camelrun:keep_resident`
(`agent/maintenance.ts`): a tick every 30 s until that window ends, never more than 6 minutes after the run, deleted
when the window ends and replaced by the next run's end.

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

### Cold objects

From 2026-12-06 the camelFS Durable Objects say whether a call hit a cold object (`worker/src/lib/isolate-first.ts`),
to compare before and after camelFS moved into its own Worker script (`camelrun-v2-prod-camelfs`):

- A `vm_boot` point has `blob17` isolateFirst (`true`: the boot was the first call of the first camelFS Durable Object
  its isolate constructed, so it paid for loading the script) and `blob18` objectFirst (`true`: the boot was its
  Lineage object's first call). `blob11`..`blob16` are empty on these points. `camelfs_vm_boot` and
  `camelfs_vm_boot_failed` log the same two fields.
- Every construction of a Lineage or Container object writes a `camelfs_do_activation` point: `blob3` the class
  (`lineage` or `container`), `blob17` isolateFirst, `blob18` `true`. No tenant, lineage or object id.
- Every construction of a `TenantDO` or `SignupGuardDO` object writes a `tenant_do_activation` point: `blob3` the class
  (`tenant` or `signup_guard`), `blob17` isolateFirst, `blob18` `true`. No tenant or object id.

Only the split classes (`CamelfsLineageDO` and `CamelfsContainerDO` in `camelrun-v2-prod-camelfs`; `TenantDO` and
`SignupGuardDO` in `camelrun-v2-prod-tenant`) claim the isolate in their constructors. Before each split, an isolate an
`AgentDO` (or another non-split class) already warmed can still count a later object as cold. After each split they run
in their own Worker, so the claim is exact for that script. objectFirst is "began within 5 ms of the object's
construction" (a Worker's clock does not move between the constructor and the first call it delivers).

```sql
-- Boots that hit a cold object or isolate
SELECT blob5 AS kind, sum(_sample_interval) AS boots,
       sum(if(blob18 = 'true', _sample_interval, 0)) / sum(_sample_interval) AS cold_object,
       sum(if(blob17 = 'true', _sample_interval, 0)) / sum(_sample_interval) AS cold_isolate,
       quantileExactWeighted(0.5)(double1, _sample_interval) AS total_p50
FROM camelrun_runs_prod
WHERE blob1 = 'vm_boot' AND blob17 != '' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY kind;

-- Activations per class and how many loaded the script
SELECT blob3 AS class, sum(_sample_interval) AS activations,
       sum(if(blob17 = 'true', _sample_interval, 0)) AS cold_isolate
FROM camelrun_runs_prod
WHERE blob1 = 'camelfs_do_activation' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY class
```

The share of all calls (reads included) that hit a cold object is the activations over the class's requests, which
GraphQL Analytics counts per namespace (`durableObjectsInvocationsAdaptiveGroups`, the query in the script-split
runbook); the namespace ids stay the same across the move.

From `wrangler tail camelrun-v2-prod --format json`:

- `camelfs_vm_boot`: per boot or reuse, `totalMs`, its phases, `isolateFirst` and `objectFirst`;
- `camelfs_container_start`: each container start (`bootMs`, `execReadyMs`, `healthzMs`);
- `camelfs_exec_vm_wait`: how long a command waited for its repository and VM (`repoMs`, `bootMs`).

The tail that remains is the first boot on a host that has not pulled the image yet (6-13 s with the 709 MB image).

**Cost.** Containers bill memory and disk for every second they run, and CPU only for active use. After the last
command, a VM stops after `sandbox.idleTimeoutSeconds` or the account default (60 s for new and unfunded accounts,
300 s for funded, staff and operator accounts). Tenants are billed VM time per command (each exec's `billableMs`),
never for boots or idle time.
