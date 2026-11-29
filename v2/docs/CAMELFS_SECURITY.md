# camelFS security fixes, 2026-11-29

## Limitations ledger

- V2-L1 (critical): containers receive a platform-wide blob token and the object route
  does not check lineage membership. The authorized pentest read tenant B's private
  blob with tenant A's token (HTTP 200). Fixed in code: scoped HMAC capability,
  lineage-owned blob index, retired unscoped route. Deployment pending.
- V2-L2 (high): live repo reads follow committed symlinks outside the workspace,
  including `/etc/passwd`, `/etc/shadow`, and `/proc/self/environ`. Fixed in code:
  descriptor-relative no-follow reads, walks, grep, and snapshot payload reads.
  Immutable reads return stored link bytes; live reads refuse links. Deployment pending.
- V2-L3 (high): the container daemon accepts unauthenticated control requests and
  tenant commands run as root in its PID namespace. Tenant code can read the daemon's
  memory and change its mount. Fixed in the separate daemon isolation commit:
  authenticated control, unprivileged shells, protected process memory and state,
  and safe root writes through tenant-controlled paths. Deployment pending.

## Blob ownership

`blob_index` and `indexed_blob_trees` are new per-lineage SQLite tables. They are
populated when that lineage writes, imports, reads, forks, or mounts a trusted
tree. The index survives cache pruning and retains historical ownership. Existing
lineages lazily backfill from their current refs; older snapshots are indexed when
read or mounted. No global bucket lookup establishes ownership. A missing or
foreign hash returns the same empty 404. Successful responses are `private, no-store`.

The container receives only `HMAC-SHA256(key, "camelfs-blob-v2:" + lineage)`.
The dedicated key is `CAMELFS_INTERNAL_SECRET`; when absent, the key is derived
from `VAULT_SECRET` with the new `camelfs-blob-v2-key` label. No development fallback
is accepted without either configured secret.

## Human-operated rollout: A+B

1. Pause tenant runs/container starts and drain/checkpoint existing sessions before
   rotating secrets. **Replace `CAMELFS_INTERNAL_SECRET` together with the Worker
   deployment. Do not let old Worker/DO code issue mount payloads with the new key:**
   it would expose the replacement as another raw global token. Keep starts paused
   until the new Worker and deferred DO code are active.
   Its previous value was sent verbatim to containers and must be treated as
   compromised. Reusing it permits forging the new capabilities. Use a fresh random
   key, or remove it and use the new VAULT-derived key. If the old configuration
   already used the derived token, that token does not reveal `VAULT_SECRET`;
   rotating the vault itself is not required by this finding and would affect
   unrelated encrypted credentials.
2. Deploy the A+B Worker first, without a container rollout. The old
   `/v2/internal/camelfs/objects/:hash` route now unconditionally returns 404.
   Old containers' blob requests fail closed until replaced. Purge any cached
   responses for that old URL space because it previously advertised public caching.
3. Roll out the A+B container image for the no-follow filesystem fixes. A+B does
   not depend on daemon authentication. A+B changes the mount URL and capability,
   which the existing daemon fetcher already consumes without a protocol change.
4. Drain/checkpoint trusted pending work and stop/recreate existing workspace
   containers; do not leave compromised tenant processes running. Durable Objects
   use deferred code updates, so a Worker upload alone does not prove all active
   lineage/container objects or images have been replaced. Coordinate a maintenance
   window if needed; do not change the deferred-update configuration.
5. Verify old URL rejection, two-lineage denial/own-blob success, link refusal on
   live workspaces, and normal file reads on newly booted containers. The secret
   rotation must precede this verification. Never roll back to the global route
   or restore the compromised key.

These are operator actions, not actions executed by this change.

## Human-operated rollout: C

1. Finish the A+B rollout first. Drain/checkpoint legitimate running work and stop
   existing sessions before changing daemon authentication. Destroying an old
   container can discard its uncommitted workspace.
2. Build and upload the C image, then deploy the C Worker selecting that image as
   one coordinated release. Do not switch the image alone under the A+B Worker:
   it cannot supply the new daemon credential. The new Worker requires protocol
   version 2 in authenticated readiness responses, so an old image fails closed.
3. Replace every pre-C container and let its Durable Objects sleep so deferred
   updates activate. The new container DO also destroys a running instance that
   has no persisted control token before proxying any request. This is a safety
   net, not a substitute for draining work or verifying fleet replacement.
4. Smoke-test an actual new Cloudflare container: authorized exec and checkpoint,
   unauthenticated control rejection, tenant UID 1000, zero effective capabilities,
   `NoNewPrivs: 1`, and denied opens of `/proc/1/environ` and `/proc/1/mem`. Verify
   normal file edits and a subsequent reboot/restore before reopening access.

The Worker generates a fresh 256-bit daemon token on each container start and
stores it only in that container DO. It passes the token in the daemon's startup
environment, then on internal HTTP requests. The daemon fails startup without a
token, removes it from the environment inherited by children, and authenticates
every endpoint, including health and probe. No operator-managed daemon secret is
needed in production. `CAMELFS_CONTAINER_TOKEN` is only for the local daemon URL
override and must match the local daemon's `CAMELFS_DAEMON_TOKEN`.

Before serving requests, the daemon disables process dumpability. It retains
the privileges needed by FUSE mount helpers. Only tenant launches use
`setpriv --no-new-privs`, at UID/GID 1000 with no supplementary groups. The launcher
gets a trusted environment; `env -i` applies tenant variables after the privilege
restriction is active, so `LD_PRELOAD` cannot run before it. Root retains
the capabilities required for FUSE/overlay mounts. FUSE/workspace files belong
to the tenant; daemon state is root-only. Root file operations use no-follow
directory descriptors and atomic replacement so symlinks or hardlinks cannot
turn a file edit into a write to daemon-owned files.

Residual boundary: tenant and daemon share the container kernel, PID namespace,
and network namespace. Tenant code can see process IDs and contact port 8080,
but cannot authenticate, read daemon memory/environment, or regain privileges
through setuid/file-capability executables. HTTP is confined to this VM; tenant
processes lack raw-socket/network-admin capabilities. Kernel vulnerabilities and
resource exhaustion remain outside this fix. Do not grant tenant processes root
or additional capabilities.

## Validation

The local suite covers scoped blob reads, old-route rejection, distinct mount
capabilities, durable ownership across pruning/forks, committed absolute and
relative symlinks, daemon authentication, root-write confinement, and real shell
process isolation. The process test verifies that trusted helper processes retain the daemon's
original `no_new_privs` state while tenant shells have it set. The root-run case
denies both daemon-PID and PID-1 environment/memory opens and writes successfully to its tenant-owned workspace.
The container image builds. A smoke test of that exact image with the daemon as
PID 1 verifies UID 1000, zero effective capabilities, `no_new_privs`, denied PID-1
memory/environment access, authenticated control, real FUSE writes and symlink
refusal. All five native Cloudflare camelFS integration tests
and all three VM recovery tests pass using local workerd and a privileged
Docker/FUSE test container. The scoped-blob and lineage-maintenance workerd tests,
the complete camelfsd Go suite, and the v2 typecheck also pass. Checks ran one at
a time. Actual Cloudflare deployment and fleet replacement remain operator work.

The 2026-11-29 CI regression reproduced in both native FUSE suites under a local
UID-1000 Docker runner: setting `no_new_privs` on the daemon prevented setuid
`fusermount3` from gaining mount privileges. Root-only local tests missed this
path. The fix confines that flag to tenant launches; the daemon stays non-dumpable.
Replace running containers with the fixed image: an already-set `no_new_privs` bit
cannot be cleared in a running daemon.
