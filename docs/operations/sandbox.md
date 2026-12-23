# Sandbox

camelRun v2 runs model-written code in two places:

- **Codemode** runs JavaScript in QuickJS, inside the `CodemodeSandbox` Durable
  Object in its own Worker.
- **`bash`** runs shell commands in a Cloudflare Container, one per workspace
  VM, under the camelFS daemon.

The v1 engine (v8-exec, one confined process per execution) was deleted with
v1.

## Codemode

`v2/codemode-sandbox/src/index.ts` subclasses `CodemodeSandboxDurableObject`
from `@earendil-works/pi-codemode/cloudflare`. That runs QuickJS compiled to
WebAssembly (`quickjs-wasi`).

- **Limits**, from `v2/worker/src/pi/codemode-extension.ts`:
  - 32 MiB of memory;
  - an interrupt budget of 500,000;
  - 15 minutes of active execution time (excluding parked waits; lowerable via `// @options: {"timeout_ms": ...}`).
- **Parked script replay and upgrades (`A-H2`).**
  - Agent codemode uses Worker Web Crypto to generate a 256-bit key per task. The key lives in the
    task's replay state. QuickJS expands it with ChaCha20 for synchronous `crypto.randomUUID()` and
    `crypto.getRandomValues()`. Replay starts at the same byte. Pi's 32-bit seed for `Math.random()`
    and WASI `random_get` is separate. Scripts parked before this change retain their previous globals.
  - Both foreground codemode (`pi-durable`) and background workflows (`v2/worker/src/workflows.ts`, `v2/worker/src/agent/workflows.ts`) run via `RemoteCodemodeSandbox.start()`, so a parked script replays deterministically on wake from SQLite (`step_cache` delivery journal on background workflows; `pi-durable` journal on foreground) without holding `CodemodeSandbox`.
  - Replay refuses to continue (returning an error result in foreground or failing with `workflow_runtime_incompatible` in background, recording `codemode_resume_incompatible_total`, and logging `codemode_resume_incompatible`) when `CODEMODE_MODULE_VERSION` in `@earendil-works/pi-durable` or the workflow prelude hash (`workflow_runs.prelude_hash`) changes, or when the VM fingerprint (`workflow_runs.sandbox_fingerprint`) in `camelrun-v2-codemode-sandbox` changes (QuickJS / `quickjs-wasi` version, prelude hash, determinism version, stack size, memory limit, or interrupt budget).
  - Per-fingerprint sandbox routing is not yet implemented, so check `GET /v2/agents` (`counts.needsInput`) / open parked runs before bumping `@earendil-works/pi-durable`, `@earendil-works/pi-codemode`, or `CodemodeSandbox` limits, and watch `codemode_resume_incompatible` logs after deploy.
- **Isolation.**
  - The sandbox is a separate Worker (`camelrun-v2-codemode-sandbox`), reached
    through a cross-script DO binding.
  - Each agent has its own instance, named `${agentId}:root`
    (`v2/worker/src/pi/agent-engine.ts`).
  - Guest code reaches only the tools the agent loop exposes to it. Those tool
    calls run in `AgentDO`, under the agent's own authorization.

## Workspace shells (`bash`)

Each VM is a `CamelfsContainerDO` that owns one Cloudflare Container. It's
built from `v2/camelfsd/Dockerfile.cf-container`: `node:24-trixie-slim` with
git, Python, build tools and ripgrep.

**Image rollouts make hosts cold.** The first boots on a host after a new image
digest wait for Cloudflare to bring the image there: on the pilot (2026-12-04,
24 boots right after each rollout) p90 5.7-9 s and up to 13.5 s, against about
1 s on a host that already has it. That held when only the daemon's few-MB layer
was new and the ~600 MB base layers were unchanged (a pinned shared base,
tried and dropped), so the lever is fewer digests: the deploy rolls the image
out only for changes that reach it, never for camelfsd's tests, test data,
docs or scripts. Production starts it at instance type
`standard-2` by default (an agent's `sandbox.instanceType` picks another). A container is locked to one repo lineage.

### Workspace size

Cloudflare workspaces accept `standard-1` through `standard-4` or an explicit
`sandbox.instanceType` object. The hosted default stays at `standard-2`.
To request 8 vCPU, 24 GiB and 40 GB, send the following configuration.

```json
{"sandbox":{"instanceType":{"vcpu":8,"memoryMib":24576,"diskMb":40000}}}
```

| Custom field | Minimum | Maximum | Unit |
| --- | ---: | ---: | --- |
| `vcpu` | 0.0625 | 8 | vCPU |
| `memoryMib` | 256 | 24576 | whole MiB |
| `diskMb` | 2000 | 40000 | whole MB |

All three fields are required. The [Cloudflare image limit](https://developers.cloudflare.com/containers/platform/limits/)
equals the selected disk size, up to 40 GB. Snapshots still have a separate 20 GB limit.
Allow space for the image, environment and command output. The smallest configurations
can fail to start or run out of memory. The named `lite` and `basic` tiers remain unavailable.

**Workspace.** The daemon (`camelfs-cf-containerd`) mounts the committed tree
as a lazy, read-only FUSE lower layer, with a disk-backed overlayfs at
`/workspace` and a 512 MiB tmpfs fallback. After each command the lineage DO collects the changes in two
phases and commits them atomically. A lost container (`410 vm_lost`) boots
fresh from the committed head. Details are in `v2/README.md` and
`v2/docs/CAMELFS_CONTRACT.md`.

**Privileges.** The code is in `v2/camelfsd/cmd/camelfs-cf-containerd/security.go`.

- The daemon runs as root, because FUSE and overlayfs need it. It sets
  `PR_SET_DUMPABLE=0`, so tenant code can't read its memory or `/proc` entries.
- Its control API on `:8080` requires a daemon token.
- Tenant commands run as root of their own user namespace with uids and gids
  0-4294867294 (root inside maps to kernel uid/gid 1000 outside; 1-4294867294
  map to 100001-4294967294, ids that own nothing outside), with no supplementary groups
  and `no_new_privs` set before the command's first exec, so setuid binaries
  and file capabilities can't raise real privileges. The daemon's real uid 0 is
  not mapped.
- Tenant commands get a clean environment; the daemon token is never passed to
  them.
- The daemon never runs a program from the image as root: it mounts FUSE
  itself rather than through `fusermount3`, and it refuses to start if the image
  has an `/etc/ld.so.preload`.

**Services.** An agent's `sandbox.services` are started by the daemon with every VM, after the mount, inside the VM's
root-in-userns sandbox in process groups of their own, and supervised until the VM stops
(`v2/camelfsd/cmd/camelfs-cf-containerd/services.go`): restarts with 1-30 s backoff, logs rotated at 1 MiB under
`/run/camelrun/services` (root-owned on the container, bound read-only into the sandbox's `/run`), a VM's first commands
wait for their readiness within the command's timeout. They don't count as activity for the idle reaper, so they never
keep a VM up; a new VM starts them again. A service shares the container's CPU and memory with the agent's commands:
nothing bounds its memory but the instance type (a runaway service can get the container OOM-killed, which is a lost
VM: the next command boots a fresh one).

**Root users (root-in-userns, always-on for Cloudflare sandboxes).** Every Cloudflare sandbox VM runs its commands as
root of its own user namespace, with uids and gids 0-4294867294 (root inside is uid 1000 outside, matching workspace
file ownership; 1-4294867294 are 100001-4294967294, ids that own nothing). The VM gets a root filesystem of its own: each top-level
directory is an overlay over an idmapped, read-only clone of an allowlisted image directory (`/run` is new; `/tmp`
overlays a non-idmapped read-only clone of the image's `/tmp`), so `useradd`, `apt-get install` and `chown` work and
the image never changes. The daemon's uid 0 is not mapped, so the tenant's root cannot signal, trace or read the daemon,
and the daemon's data directory is masked. Code: `v2/camelfsd/cmd/camelfs-cf-containerd/rootns.go`; threat model:
`v2/docs/CAMELFS_SECURITY.md`, "Root users". `workspace.rootUsers` is deprecated (accepted for compatibility and
ignored on Cloudflare sandboxes). Measured on Cloudflare (`standard-2`, after the security review's fixes): +13 ms at
mount, +6 ms at shell start, nothing per command.

**Limits.**

- A command's timeout defaults to 60 s and is capped at 1,170 s
  (`MAX_EXEC_TIMEOUT_S` in `v2/worker/src/camelfs/lineage-do.ts`).
- Output keeps 512 KiB from the head and 512 KiB from the tail of each stream,
  and the Worker reads at most 8 MiB of one daemon response
  (`v2/worker/src/lib/exec-output.ts`).
- An idle VM is reaped after its idle window, counted from its last command:
  `CAMELFS_VM_IDLE_TIMEOUT_S` (60 s) for new and unfunded accounts,
  `CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S` (300 s) for funded, staff and operator
  accounts, or the agent's own `sandbox.idleTimeoutSeconds`
  (`v2/worker/src/lib/vm-idle.ts`). A running command keeps its VM out of every
  reaper, and each command extends the VM's lease past its idle window, so the
  lease never stops a VM before its idle timeout. A stopped VM's processes and `/tmp` are gone; the next command boots a
  new one (production, 7 days to 2026-12-08: p50 1.0 s, p95 8.8 s from the
  image; p50 5.3 s, p95 19.7 s from an environment's snapshot).
- Idle time is camelRun's cost, never billed. Cloudflare bills a container's
  vCPU only while it is in use, so an idle second costs memory and disk only:
  $0.00001584 at `standard-2` ($0.00095 a minute, $0.057 an hour), $0.00001056
  at `standard-1`, $0.00002112 at `standard-3`, $0.0000314 at `standard-4`.
- `sandbox.idleTimeoutSeconds` is 60 s at least (the short default; a VM's
  window only grows while it runs) and at most what one idle period costs for
  a cent at the VM's size, within 540 s (the VM's 600 s ref lease and its
  container's 10-minute orphan guard): 540 s at `standard-1` and `standard-2`,
  473 s at `standard-3`, 318 s at `standard-4`, 159 s at 24 GiB and 40 GB.
  For custom sizes the same budget limits the funded default. A cent is 1.5 times the mean
  model cost of a production run that used a VM (7 days to 2026-12-08:
  $0.0066). A new or unfunded account may set it too; its idle seconds count
  toward its daily VM minutes, as the rest of its VM time does.
- VM time is metered in milliseconds and billed at Cloudflare's cost for the sandbox's instance type, with no margin:
  $0.00003584 per second at `standard-2` (the default), $0.00002056 at `standard-1`, $0.0001114 at `standard-4`
  and $0.0002228 at the custom maximum. Multiply provisioned vCPU by $0.000020,
  memory in GiB by $0.0000025 and disk in GB by $0.00000007 and add the three
  amounts for a command second (`v2/shared/vm-size.ts`). Cloudflare bills only
  active CPU. camelRun prices command wall time at the provisioned CPU.

**Network.** Containers start with internet access (`enableInternet: true` in
`v2/worker/src/camelfs/container-do.ts`), and there is no egress allowlist.
Repo blobs are fetched through a fixed internal host that the platform binds
to the container's own DO, so no blob credential is handed to the container
(`v2/docs/CAMELFS_SECURITY.md`). VM statistics don't report egress bytes
(V2-L5 in `v2/docs/LIMITATIONS.md`).

## Worker-side fetches

`web_fetch`, webhook tools, webhooks, channels and MCP servers are fetched by
the Worker, not the container:

- `v2/worker/src/lib/webhook-url.ts` requires https, rejects URLs with
  credentials, and rejects blocked IP literals and internal hostnames.
- Redirects are never followed automatically (`v2/worker/src/lib/no-redirect.ts`).
  `web_fetch` re-checks each hop (`v2/worker/src/pi/tool-guards.ts`); MCP requests
  re-check each of up to 5 hops and send credentials only to the server's own
  origin (`v2/worker/src/lib/mcp-redirect.ts`).

The checks look at the hostname only and don't resolve DNS.
