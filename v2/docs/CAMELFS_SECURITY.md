# camelFS security fixes, 2026-11-29

## Limitations ledger

- V2-L1 (critical): containers receive a platform-wide blob token and the object route
  does not check lineage membership. The authorized pentest read tenant B's private
  blob with tenant A's token (HTTP 200). Fixed in code: lineage-owned blob index and container-DO outbound proxy;
  both public blob routes are removed. Deployment pending.
- V2-L2 (high): live repo reads follow committed symlinks outside the workspace,
  including `/etc/passwd`, `/etc/shadow`, and `/proc/self/environ`. Fixed in code:
  descriptor-relative no-follow reads, walks, grep, and snapshot payload reads.
  Immutable reads return stored link bytes; live reads refuse links. Deployment pending.
- V2-L3 (high): the container daemon accepts unauthenticated control requests and
  tenant commands run as root in its PID namespace. Tenant code can read the daemon's
  memory and change its mount. Fixed in the separate daemon isolation commit:
  authenticated control, unprivileged shells, protected process memory and state,
  and safe root writes through tenant-controlled paths. Deployment pending.

- V2-L4 (defense in depth): even a scoped blob capability unnecessarily lives
  inside an untrusted VM. Fixed in code: the daemon fetches a fixed internal host,
  and the platform binds requests to that container's own DO. No blob credential
  or configurable blob URL is delivered to the container. Deployment pending.

## Blob ownership

`blob_index` and `indexed_blob_trees` are new per-lineage SQLite tables. They are
populated when that lineage writes, imports, reads, forks, or mounts a trusted
tree. The index survives cache pruning and retains historical ownership. Existing
lineages lazily backfill from their current refs; older snapshots are indexed when
read or mounted. No global bucket lookup establishes ownership. A missing or
foreign hash returns the same empty 404. Successful responses are `private, no-store`.

## Container outbound proxy

The daemon requests `http://camelfs.internal/objects/<hash>`. The raw Container API
`interceptOutboundHttp` routes that host through the exported `CamelfsBlobGateway`
Worker entrypoint. Its trusted `ctx.props.containerId` is set by the container DO,
not by tenant headers or URL parameters. The gateway calls that same DO. The DO
stores the lineage derived from its verified VM identity, asks the lineage DO for
ownership, then reads R2 through its own binding. The internal hostname has no
public route. Tenant processes can call it, but only for blobs owned by their own
lineage. Redirects are refused, and `/mount` has no `blobBaseUrl` or `internalToken`.

This uses the installed raw API, not `@cloudflare/containers`: workers-types
`5.20261104.1`, workerd `1.20261103.1`, Wrangler `4.157.0`, and Miniflare
`5.20261103.0-beta`. The API supports registration before start; it is reinstalled
after a stop and on DO activation. The entrypoint/props pattern is documented at
https://developers.cloudflare.com/containers/configuration/workers-connections/.

## Human-operated rollout

1. Build and upload the new container image first, without starting instances or
   changing the running Worker. Pause new tenant work, checkpoint trusted pending
   changes, and drain/stop all existing workspace containers. Uncommitted changes
   can be lost when stopping a compromised container.
2. Deploy the new Worker selecting that new image in the same release. It requires
   authenticated daemon protocol **3**; older images fail readiness. The image and
   Worker must change together: an old image expects a supplied blob URL, while an
   old Worker cannot provide the new outbound binding. Both former public blob
   routes are absent; requests to them return 404 through the normal router.
3. Let lineage and container DOs sleep so deferred code updates activate before
   reopening starts. Verify every pre-release container is replaced; a Worker
   upload alone does not replace running containers or deferred DO code. Keep the
   configured deferred-update policy. Purge cached responses under the former
   `/v2/internal/camelfs/objects/` URL space, which once used public caching.
4. Delete `CAMELFS_INTERNAL_SECRET` from deployment secrets and remove stale
   `CAMELFS_SELF_URL` overrides. Neither is used. No replacement blob secret or
   blob-secret rotation is needed: the old token and all scoped capabilities are
   dead because there is no HTTP route that accepts them. If the exposed secret
   was reused elsewhere, rotate it there. An exposed derived token does not reveal
   `VAULT_SECRET`; do not rotate that unrelated encryption key for this finding.
5. In newly created containers verify own-lineage blob success, other-lineage 404,
   forged lineage/VM headers still denied, and both public routes 404. Verify normal
   reads, writes, reboot/restore, symlink refusal, authenticated control, UID 1000,
   zero tenant capabilities, `NoNewPrivs: 1`, and denied opens of `/proc/1/environ`
   and `/proc/1/mem`. Reopen tenant work only after these checks.

Do not roll back to a Worker exposing the former blob routes. These are operator
actions, not actions executed by this change.

## Daemon isolation

The Worker generates a fresh 256-bit daemon token on each container start and
stores it only in that container DO. It passes the token in the daemon's startup
environment, then on internal HTTP requests. The daemon fails startup without a
token, removes it from the environment inherited by children, and authenticates
every endpoint, including health and probe. No operator-managed daemon secret is
needed in production. `CAMELFS_CONTAINER_TOKEN` is only for the local daemon URL
override and must match the local daemon's `CAMELFS_DAEMON_TOKEN`.

Before serving requests, the daemon refuses to start if `/etc/ld.so.preload`
exists, then disables process dumpability. The image is outside the daemon's
trust boundary: the daemon is a static Go binary and never executes a program
from the image as root. As root it mounts FUSE itself (`/dev/fuse` and
`mount(2)`, never `fusermount3`), and it copies and edits files in Go. Tenant
launches run the tenant program directly at UID/GID 1000 with no supplementary
groups and `no_new_privs`, which the daemon sets in-process: a dedicated OS thread
sets the flag, forks the tenant and is then discarded, so the daemon's other
threads keep their privilege state. No launcher from the image (`setpriv`, `env`)
runs before the flag, and the tenant gets only its own environment, so
`LD_PRELOAD` reaches only the tenant program. Root retains the capabilities
required for FUSE/overlay mounts. FUSE/workspace files belong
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

## Base snapshot (CAMELFS_BASE=snapshot)

`CAMELFS_BASE=snapshot` boots containers from a snapshot of Cloudflare's stock image with our daemon installed
(`COLD_BOOT.md`, Base snapshot). Everything above holds unchanged at serve time: the restored snapshot's command is the
same daemon (`DAEMON_ENTRYPOINT`), it is the only program from the snapshot that runs as root, it refuses
`/etc/ld.so.preload`, runs tenant programs at UID/GID 1000 with `no_new_privs`, and every hop echoes the policy it
applied (`lib/sandbox-policy.ts`). A VM's container also echoes the base it was bound to (`baseKey`); a missing or
different echo is `503 sandbox_base_unconfirmed`, and a snapshot-mode container bound without a base refuses to start
rather than boot the image (`sandbox_base_unbound`).

What the snapshot contains is platform-owned and verified four times:

- **Built from pinned sources**: the daemon reproducibly from this repository, the tools as Debian packages pinned by
  sha256 and the Node.js release pinned by sha256 (`camelfsd/base/`). CI checks the daemon's digest
  (`check-daemon`); the deploy rebuilds both and stops unless they match `worker/src/camelfs/base-manifest.ts`.
- **Stored where tenants cannot write**: `CAMELFS_BASE_BUCKET`, a bucket of its own that only the deploy writes, keyed
  by digest. Tenant blobs live in `CAMELFS_BUCKET`, which this path never reads.
- **Checked by the Worker** while it streams them to the build (`CamelfsBaseArtifactGateway`): wrong size is refused,
  wrong bytes end the stream with an error. The gateway is reachable only from a builder container (it is the one host
  intercepted for it); a tenant container has no route to it.
- **Checked in the container** before use, by the fetch itself and again by `sha256sum`; after installing, the build
  checks `id node` is 1000:1000, that `/etc/ld.so.preload` does not exist, and that `camelfs-cf-containerd digest` is
  the compiled digest. Every new snapshot, and the hourly canary, restores it in a throwaway container and checks the
  daemon's protocol (`/healthz`) and digest again.

**The one change in who runs what as root**: the build runs the stock image's `sh`, `node`, `tar`, `apt` and `dpkg`
(and our packages' maintainer scripts) as root, once per base, in a container with the internet off, no tenant code or
data, and no route but the artifact gateway; it is destroyed after its snapshot. This is what `docker build` did for the
image. The stock image itself is Cloudflare's (`cloudflare/debian-trixie`), which runs Cloudflare's own runtime anyway;
each build records its fingerprint. The test hook `CAMELFS_BASE_TEST_HOOKS=true` (pilot only) can point the base at a
missing snapshot id, nothing else.

## Validation

Regression coverage includes credential-free mount payloads, the real Worker
entrypoint loopback binding, own/foreign/missing blobs, forged tenant headers,
durable ownership across pruning/forks, removed public routes, committed absolute
and relative symlinks, daemon authentication, and root-write confinement. The Go
fetcher tests reject redirection through legacy mount fields, redirects, and hash
path injection. Native filesystem suites use one local daemon and outbound proxy
per VM; they do not contact production. The process test verifies trusted helpers
retain the daemon's original `no_new_privs` state while tenant shells have it set.
Its root-run case denies daemon-PID and PID-1 memory/environment reads.
The real local Containers test uses tenant-UID `curl` through the platform
interceptor: own blobs succeed, foreign hashes and forged identity headers fail,
and access remains scoped after restart and warm protocol replacement. The native
FUSE suites also run as UID 1000, which exercises the setuid `fusermount3` path
(an unprivileged local daemon only). As root, `TestRootMountNeverRunsMountHelper`
puts a `fusermount3` and a `fusermount` first on `PATH` and proves neither runs, and
`TestImageWithLoaderPreloadIsRefused` covers the `/etc/ld.so.preload` refusal.

The 2026-11-29 CI regression reproduced in both native FUSE suites under a local
UID-1000 Docker runner: setting `no_new_privs` on the daemon prevented setuid
`fusermount3` from gaining mount privileges. Root-only local tests missed this
path. The fix confines that flag to tenant launches; the daemon stays non-dumpable.
Since 2026-12-02 the flag is set in-process on a discarded thread instead of by the
image's `setpriv`, which also removed the last root use of the image's `fusermount3`.
Replace running containers with the fixed image: an already-set `no_new_privs` bit
cannot be cleared in a running daemon. Actual Cloudflare deployment and fleet
replacement remain operator work.
