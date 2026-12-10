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

### System packages: root at build time only (2026-12-03)

An environment's `packages.system` (Claude Managed Agents `apt`, OpenAI `packages.system`) is the one place the daemon
runs programs from the image as root: `apt-get` and dpkg, and the packages' maintainer scripts. The trade-off and its
limits:

- **When.** Only in an environment build container started from the bare image, before any tenant process has run
  there (the daemon refuses otherwise), never in a VM. VMs boot from the finished snapshot; their tenant commands are
  uid 1000 with `no_new_privs` as before.
- **What.** Only Debian trixie's signed archive, from the Debian CDN (`deb.debian.org`), and on a rebuild that pins the
  first build's exact versions, from snapshot.debian.org for those the CDN dropped; `signed-by` the image's
  `debian-archive-keyring`; unsigned, weak or unauthenticated sources refused; the image's own
  apt sources are not read. Names and versions are validated against Debian's grammar (no URLs, files, PPAs,
  architectures, globs or options), so the root step's inputs are Debian packages and nothing else. No `.deb` uploads,
  third-party repositories or `apt-key`.
- **Network.** That container's egress reaches only `deb.debian.org` (and `snapshot.debian.org` on a pinned rebuild),
  through the platform's egress gateway, as for a limited agent. deb.debian.org serves from its CDN without a
  redirect to another host. The tenant's own steps run in a second container under the agent's network policy, restored from the
  first one's snapshot, where apt never runs. The interception CA the apt container trusted is removed before its
  snapshot.
- **After.** A package that writes `/etc/ld.so.preload` (which the image-trust check would refuse at every boot) or
  changes the daemon binary fails the build with `environment_package_unsafe` at build time, naming the file and the
  package. Setuid, setgid and file-capability bits on files that were not privileged before the install are
  **stripped** (decided over refusing: `sudo`, `cron` (a setgid `crontab`) and other common packages ship them, and under
  `no_new_privs` they never take effect anyway; stripping keeps that true if the flag were ever lost). The image's own
  setuid programs are unchanged. Processes a maintainer script left running are killed. A failure at any step leaves
  nothing: the build container is discarded and no snapshot is taken.
- **Residual.** A Debian package's maintainer scripts can change anything in that container's filesystem, and the
  snapshot keeps it; the checks above cover the known escalation paths into tenant or daemon code. Trust is Debian's
  archive signing key, as for the image itself.

## Vault secrets at egress (2026-12-03)

`environment_variable` vault credentials of the compatibility APIs (`worker/src/lib/egress-secrets.ts`) put a
secret into requests the sandbox makes without giving the sandbox the secret.

- **What the sandbox holds.** `NAME=camelrun_ph_<43 random characters>` in the VM's shell environment (the `/mount`
  env), one placeholder per credential and session. The agent's config holds the name, the placeholder and the
  credential id (`egressSecrets`), never the secret. The placeholder is useless outside its own VM's gateway: the
  gateway's bindings come from the container DO's storage (set by the lineage DO from the agent's config, with the
  lineage's own tenant), not from the request.
- **Where the secret is.** Sealed in the tenant's vault (`VAULT_SECRET`, AES-GCM, additional data tenant, facade and
  credential id). `CamelfsEgressGateway` reads the credential from the TenantDO and decrypts it per request, only when a
  request carries a bound placeholder in a location the credential enables and goes to a host it allows. Nothing
  caches it, so a rotation, archive or delete applies to the next request.
- **Host scoping.** Substitution happens only on HTTPS requests whose URL host (the one the gateway actually fetches)
  matches the credential's `allowed_hosts`; the TLS server name the sandbox chose plays no part, and the fetch never
  follows a redirect (`redirect: "manual"`), so the secret cannot ride a redirect to another host. Plain HTTP is never
  substituted. To any other host the placeholder is sent unchanged.
- **Routing.** A VM with bindings intercepts all HTTPS (`interceptOutboundHttps("*")`) even under unrestricted
  networking, and its readiness probe installs the interception CA, as for limited VMs; under unrestricted networking
  plain HTTP and other protocols leave directly. The bindings are part of the VM's egress key (`vmEgressKey`), so a
  cached VM is never reused with other bindings and every hop (agent, lineage DO, container DO) must echo them: an
  object on older code is `503 sandbox_policy_unconfirmed`, never a VM without its gateway.
- **Failure.** A bound placeholder whose credential is gone or does not decrypt, or a vault that cannot be read, is a
  `502` from the gateway (`X-Camelrun-Egress: credential_unavailable`) naming the variable; the request is not sent.
  The placeholder is never sent in place of a secret the gateway was supposed to substitute.
- **Residual.** Whoever controls the sandbox can make requests with the secret to the allowed hosts (the purpose of
  the credential): scope `allowed_hosts` and the key's permissions. A service that echoes the secret in its response
  puts it in the sandbox; responses are not rewritten. `networking: unrestricted` on a credential lets the secret go to
  any host the session reaches, as at both vendors.

### GitHub repository tokens (2026-12-04)

The Claude facade's `github_repository` session resources (`worker/src/compat/anthropic/github.ts`) use the same
mechanism with one more kind of binding (`kind: "github"`). The token is sealed per resource (additional data tenant
and resource id) in `cma.github_token`; the sandbox holds `CMA_GITHUB_TOKEN_<suffix>=camelrun_ph_…`, and the clone's
`.git/config` holds a credential helper that prints that variable at the time git asks. The gateway substitutes the
token only on HTTPS requests to exactly `github.com` and `api.github.com`, in the `Authorization` header only (as it
is, e.g. `token …`/`Bearer …`, and inside `Authorization: Basic`, git's form: decoded, replaced, encoded again). Any
other header keeps the placeholder: GitHub reflects some request headers in its responses (api.github.com echoes an
invalid `X-GitHub-Api-Version` in its 400 body), so substituting there would hand the token to the sandbox (fixed
2026-12-09; before, every header was substituted).
Vault credentials are never substituted inside an encoding. A deleted resource, or one without a token, fails a
request that carries its placeholder (502, not sent). The `github:` mark in the VM's egress key keeps code from before
it from booting or confirming such a VM.
The session's first repository with a token (`ghEnv` on its binding, chosen at session create) also has its
placeholder in `GH_TOKEN` and `GITHUB_TOKEN`, for `gh` and curl. It is the same placeholder, substituted under the
same rules (Authorization only, the two hosts only). A vault binding with either name keeps it: the alias is applied
below the VM request's `env` and the bindings. `ghEnv` is marked in the egress key (`github+gh:`), and session create
checks that the agent object stored exactly the bindings it was given (503 `sandbox_policy_unconfirmed` otherwise),
so code that drops the flag cannot run such a session. Residual: whoever controls the sandbox can use the token against GitHub (its
purpose; scope it, e.g. a fine-grained token on one repository).

## Root users (always-on for Cloudflare sandboxes)

Every Cloudflare sandbox VM runs its commands as root of its own user namespace with uids and gids 0-4294867294:
Terminal-Bench verifiers (rewardkit's `Worker` picks a random uid from 10000 up), `useradd`/`su`, `apt-get install`,
Postgres and nginx dropping privileges all work out of the box. Code: `camelfsd/cmd/camelfs-cf-containerd/rootns.go`.
Root-in-userns is the only sandbox mode in dedicated Cloudflare containers (`--container-process-scope`): there is no
feature flag or tenant allowlist. The API field `workspace.rootUsers` is deprecated (accepted for compatibility and
ignored on Cloudflare backends; still `501 workspace_root_users_unsupported` if explicitly set on a non-Cloudflare
backend). Every Cloudflare container mount echoes `access.rootUsers: true`, and the lineage DO fails closed with
`503 sandbox_policy_unconfirmed` if an older image omits it. A shared/local daemon outside `--container-process-scope`
still refuses explicit `rootUsers: true`: every root-users VM has the same kernel ids.

**What the platform gives us.** Measured in a Cloudflare container (`standard-2`, kernel 6.18.66 microVM): the daemon
is uid 0 in the initial user namespace with every capability and no seccomp filter; `/` is ext4 (idmapped mounts
supported); `max_user_namespaces` 24964; no `newuidmap` (not needed: the daemon is root and writes the maps itself).

**Design.**

- **Identity.** The shell is the daemon binary re-executed (`__sandbox-init`, a static binary from the trusted image
  layer) with `CLONE_NEWUSER|CLONE_NEWNS`. The daemon writes the maps: inside 0 -> 1000 (the tenant's uid today, so the
  workspace belongs to root inside), inside 1-4294867294 -> 100001-4294967294 (ids that own nothing in the
  container; programs pick ids anywhere in Docker's 32-bit range, and an unmapped one is EINVAL). The
  daemon's uid and gid 0 are **not mapped**: inside they are the overflow id 65534. Supplementary groups are cleared
  before the first exec (the daemon's group 0 never reaches the tenant). `no_new_privs` stays set, so setuid binaries
  and file capabilities never raise privileges; root inside has every capability, but only in its own user namespace.
- **Filesystem.** At mount the daemon builds `<vm>/sbx/root`. Only an allowlist of top-level image directories gets an
  overlay (`usr etc var opt home srv root media mnt boot`, and `bin sbin lib*` where they are directories, not links),
  and only while the directory is on the root filesystem's own mount (statx mount id). The lower layer is a read-only,
  nosuid, nodev, **idmapped** clone of that directory (on-disk uid 0 reads as root inside)
  and whose upper layer is `<vm>/sbx/upper/<dir>` on the container's disk. The image's files never change: writes to
  `/etc/passwd`, `/usr/local/bin` or `/etc/ld.so.preload` land in the VM's own layer, which the daemon never executes or
  reads as configuration. (One overlay over all of `/` is impossible: the upper layer would be inside the lower one.)
  `/proc`, `/sys` and `/dev` are recursive binds of the container's. `/tmp` is an overlay over a read-only, nosuid,
  nodev, **non-idmapped** clone of the image's `/tmp` (only when `/tmp` is on the root filesystem's own mount and does
  not hold the daemon's data directory or sandbox layers; otherwise it falls back to a new, empty `01777` directory).
  The daemon's `--data-dir` lives at `/camelfs` (outside `/tmp`, and blocked from `sandbox.layout`), so it never
  overlaps `/tmp`. Because environment build steps run as uid 1000 — which maps directly to root inside without
  idmapping — files the build placed in `/tmp` read as `root:root` and can be modified (copy-up) or deleted (whiteout)
  in the VM's `01777` upper layer (owned by uid 1000, so tenant root owns `/tmp` and can clean up files created by
  worker uids `10000+`), while any real uid 0 file in `/tmp` stays unmapped (`65534:65534`) and root-only files remain
  unreadable even to tenant root. `/run` is a **new tmpfs** owned by
  root inside, with `/run/lock`: never the container's `/run`, which is the platform's tmpfs with the container
  runtime's state (see C1 below). Everything else at the top level (`lost+found`, `/camelfs` outside its masked tmpfs,
  anything added later) is left out.
  The platform's file mounts inside allowlisted image directories (`/etc/resolv.conf`, `/etc/hosts`, `/etc/hostname`)
  are bound read-only (file mounts under `/run` or any non-allowlisted top-level path are never carried over); a failed
  read-only remount fails the mount. The daemon's data directory is masked by an empty root-owned tmpfs that holds only
  this VM's workspace, cache and home, bound nosuid,nodev; the workspace mount itself is made nosuid,nodev too.
- **Entering.** `__sandbox-init` makes its mount namespace private, binds the prepared root onto itself, `pivot_root`s
  into it and detaches the old root with everything the daemon had mounted. The helper makes itself non-dumpable first,
  and the daemon stops every tenant process while a helper starts and continues them once it has executed the shell:
  no leftover process of an earlier shell can open `/proc/<helper>/root` or ptrace it before `pivot_root`. The shell
  is `/bin/bash` by absolute path. Its mount namespace was copied into a
  less privileged user namespace, so every mount in it is locked: the tenant's root can add mounts in its own namespace
  but cannot unmount or remount the daemon's to uncover what they hide (the masked data directory, the read-only
  workspace), and a non-recursive bind cannot reveal locked submounts.

- **Services.** An agent's `sandbox.services` in a root-users VM start through the same helper, as root of a user
  namespace with the same mapping, in the VM's root (`services.go`). Every helper start (shell or service) is
  serialized and runs under the tenant-process freeze. The services' logs directory (`/run/camelrun/services`, in the
  container's `/run`) is bound read-only, nosuid, nodev, noexec into the tenant's fresh `/run`.

**Escape paths and why they are closed.**

- **The daemon process.** Signals need a matching uid or `CAP_KILL` in the daemon's user namespace: root inside is
  uid 1000 with capabilities only in a child namespace, so `kill`, `ptrace`, `/proc/1/{environ,mem,maps,root,cwd}` and
  `nsenter -t 1` are refused (checked live). The daemon also stays non-dumpable (`PR_SET_DUMPABLE=0`).
- **Credentials.** The daemon holds one: its per-container control token. The start token arrives in the container's
  start environment, and that environment **stays readable inside the container** in two places: the runtime's OCI
  config (`/run/crun/cloudchamber/config.json`, root 0700) and the daemon's `/proc/<pid>/environ`. So the Worker
  rotates the token right after the first authenticated `/healthz` (`POST /rotate_token`, before any other request;
  `rotateControlToken` in `container-do.ts`), and the copies left there open nothing. The rotated token is only in the
  daemon's memory and the container DO's storage. The tenant's root cannot reach either copy anyway: its `/run` is a new
  tmpfs, and `/proc/<daemon>/environ` is refused. There is no R2 or blob credential in the container (blobs come
  through `camelfs.internal`, bound to the container's own DO), and the egress interception CA's private key is the
  platform's.
- **Daemon files and sockets.** The daemon's state (`<vm>/state`, the FUSE layer, `sbx` layers) is under the masked
  data directory and owned by unmapped uid 0. The daemon listens on TCP only (no Unix socket to tamper with).
- **setuid binaries.** Inert: `no_new_privs`, plus nosuid on every lower layer and overlay. A file the tenant makes
  setuid in its layer is owned by a tenant id (1000 or 100001+) outside, never by 0: the tenant cannot `chown` to an
  unmapped id.
- **Mounts.** The tenant may mount (tmpfs, bind, proc for its own PID namespace, overlay, FUSE where `/dev/fuse` is
  usable) only in mount namespaces it owns; none of it is visible to the daemon (checked live).
- **`/proc` and `/sys`.** The container's, as uid 1000 sees them today. Writes need ownership or capabilities in the
  initial namespace: `/proc/sys`, `/proc/sysrq-trigger`, `/sys/kernel/*` are refused. `/dev` holds the container's
  device nodes, owned by uid 0 and 0600 for the dangerous ones (`/dev/mem`, `/dev/kvm`, `/dev/vd[a-d]`, `/dev/fuse`):
  root inside gets no more on a file owned by an unmapped id than its "other" bits, which uid 1000 already had; `mknod`
  of a real device is refused in a user namespace.
- **Capability leaks.** Capabilities are relative to the tenant's user namespace: `CAP_NET_ADMIN`/`CAP_NET_RAW` do not
  apply to the container's network namespace (owned by the initial one), so the egress policy and the egress byte
  count are unchanged; `CAP_SYS_MODULE`, `CAP_SYS_RAWIO`, `CAP_MKNOD` for devices, `CAP_SYS_TIME` have no effect.
- **Kernel attack surface.** Unchanged: every tenant can already create user namespaces (`unshare -Urm` works for
  uid 1000), and with them get the same namespaced capabilities. What is new is only that the daemon maps the other
  ids, owning nothing, and builds overlays over the image for the VM.
- **The platform's runtime state.** `/run` (crun's state, `cloudchamber.pid`, `/run/cloudchamber/{proc,sys}`) is not
  in the tenant's root at all. An image directory with another filesystem mounted over it is never cloned.
- **Cross-tenant reach.** None added. A container is one VM of one lineage (`container_occupied`), and root users needs
  a dedicated container. The microVM is the isolation boundary between tenants. Nothing here changes the network or
  the DO; the platform's runtime state inside the VM is excluded as above.
- **Resources.** The VM's layer is on the container's disk, as `/tmp` already was for uid 1000, and so is the
  workspace's writable layer (`<vm>/state/ovstate`, under the masked root-only data directory) in a dedicated
  container (`--container-process-scope`): filling it fails this VM only. A daemon shared by several VMs keeps each
  writable layer a 512 MiB tmpfs, so one VM cannot fill the disk of the others (as also where the disk cannot be an
  overlay upper). Overlay writes run with the daemon's credentials and so also take ext4's root-reserved blocks;
  instead, so that a full workspace still checkpoints, the session reserves 576 MiB of the disk for the blobs a
  checkpoint keeps for the Worker (`delta_blobs.go`), and a blob the disk has no room for pushes out older chunks,
  takes that reserve, and last stays in memory (512 MiB at most). The daemon's process scope (pause, kill) covers the
  mapped uids (`isTenantUID`).

**Residual risks.**
- A kernel bug in user namespaces, overlayfs or idmapped mounts: the same exposure as unprivileged user namespaces
  today, plus overlay copy-up performed with the daemon's credentials, as in Docker's userns-remap and Kubernetes user
  namespaces.
- Root inside reads, as root, the root-only files of the allowlisted image directories: `/etc/shadow` and `gshadow`
  (no passwords set), `/var/cache/debconf/passwords.dat` (empty), `/var/log/apt/term.log`, dpkg and apt lock files,
  `/root`. They are image content and hold no secret.
- The lower layers are a live view, not a snapshot: whatever the daemon later writes into those directories is
  visible too. Today that is the per-boot machine id and, in images with openssh-server, the VM's own SSH host keys
  (`identity.go`); both describe the tenant's own VM. Anything secret must stay out of the allowlisted directories.
- A privileged service the tenant starts runs under the same rules.
- **Resources (review I3).** Per-uid kernel limits (signal queues, mqueue, keys, inotify) now apply per uid across
  the ~4.29 billion mapped uids (0-4294867294); since Linux 5.14 those counts are also charged up the user-namespace
  hierarchy (`ucounts`), so they stay bounded by the tenant's own namespace, and what remains per uid (`user_struct`,
  key quotas) is bounded by the VM's memory and pids. The VM's layer shares the container's disk with the daemon's
  state. Both hit only the tenant's own VM (one VM per container), as filling `/tmp` already could for uid 1000. A pids/memory cgroup for the tenant scope
  and a quota for `sbx/upper` are follow-ups, not blockers. Not done: per-VM seccomp, a PID
namespace (tenant processes see the daemon's PID, as today), environment builds as root (setup steps still run as
uid 1000).

**Security review (2026-12-08).** An independent adversarial review found C1 (critical): the first version overlaid
the container's `/run`, and the idmap made crun's `config.json`, with the container's start environment and so the
daemon token, readable to the tenant's root, which then got the daemon control API and real root. It also found M1
(no gate), L1-L5 and I1-I4. All are fixed or answered above: `/run` is never cloned, top-level directories are
allowlisted, the start token is rotated, the gate, the dedicated-container rule, the fail-closed key parser (L2), the
pre-pivot freeze (L3), fail-closed remounts (L4), nosuid/nodev binds (L5) and the absolute shell path (I4). The review
and its live re-test are in PR #1729.

**Rollback (review L2).** **Rollback must not go past #1729.** Stored `holder_access` or VM rows from #1729 may carry
the `ru;` access-key prefix, and code from before #1729 reads `ru;ro` as writable and does not understand root
workspaces. From #1729 on, an unknown `xx;` prefix reads as read-only; Phase 2 strips any legacy `ru;` prefix when
reading stored keys and emits no `ru;` prefix on new keys.

**Checkpoints.** camelFS keeps content and the executable bit, never owners or other mode bits: a file chowned to
10001 commits like any other and comes back owned by root inside (`TestRootUsersCheckpointRoundTrip`). Changes outside
`/workspace` (users added to `/etc/passwd`, packages) are not checkpointed.

**Tests.** `rootns_test.go` (as root; skipped elsewhere, required with `CAMELFS_REQUIRE_ROOT_USERS=1`): `useradd` and
`su` to 10001, `chown` seen from both users and from the daemon (kernel uid 110001), a privilege-dropping child at uid
43210, `chown` and setuid to 1000010000 and 4294867294 (kernel 1000110000 and 4294967294), EINVAL for 4294867295, writes that never reach the image, the daemon's process, memory,
environment, root and data directory refused, sysrq, uevent_helper, `mknod`, unmounting or rebinding to uncover the
masked paths, the process scope covering uid 10001, a locked read-only workspace, only allowlisted top-level
directories and a fresh `/run` (root-only canaries in the container's `/run` and the data directory unreadable;
`config.json` absent), `/tmp` non-idmapped overlay (env-build uid-1000 files visible, readable, copy-up writable and
deletable without mutating container `/tmp`; real-root `0700` files/dirs unmapped and unreadable; sticky `/tmp`
cleanup of worker-uid files; overlap fallback when `dataDir` is under `/tmp`), nosuid/nodev on the workspace, the
refusal in a shared daemon, a leftover process surviving
a shell restart, the checkpoint round trip, Postgres
from apt started as `postgres` and queried (`CAMELFS_ROOT_USERS_POSTGRES=1`), and an overhead benchmark
(`CAMELFS_ROOT_USERS_BENCH=1`). All ran in a real Cloudflare container on 2026-12-08.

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
Vault secrets at egress: `tests/egress-secrets.test.ts` covers host scoping (exact, `*.`, IPv4, unrestricted),
headers versus body, plain HTTP, rotation per request, and the 502 on an archived, deleted or undecryptable
credential; `tests/camelfs-outbound-container.test.ts` runs the real image (Docker) and checks that `echo $VAR` shows
the placeholder, that an allowed host receives the secret and another host the placeholder (unrestricted and limited
VMs), rotation, the archived 502, and that no secret is in the sandbox's environment or files.
GitHub repository tokens: `tests/anthropic-github-repos.test.ts` covers the Basic substitution for `github.com` and
`api.github.com` only, the `Authorization` header only (`X-GitHub-Api-Version` and other headers keep the placeholder), vault bindings never decoded, rotation and the 502 on a deleted or tokenless resource, and the
seal's binding to tenant and resource, the `ghEnv` binding's placeholder in `GH_TOKEN`/`GITHUB_TOKEN` (one at most,
a vault credential of either name wins, `github+gh:` in the VM key) and the default commit identity (blank and
`--global` cases); `tests/github-repos-core.test.ts` covers native `githubRepos` (validation, the upsert merge keeping
ids and placeholders, `ghEnv` moving only when its repo loses its token or is detached, the 64-binding cap, the
`Authorization`-only substitution of a native agent's token, rotation); `tests/camelfs-outbound-container.test.ts` clones and pushes with git in the
real image against a git-over-HTTPS server standing in for github.com (the server receives the token, the sandbox
and the clone's files hold neither it nor the placeholder, rotation in the same VM, the deleted resource's push not
sent, anonymous public and refused private clones).
The real local Containers test uses tenant-UID `curl` through the platform
interceptor: own blobs succeed, foreign hashes and forged identity headers fail,
and access remains scoped after restart and warm protocol replacement. The native
FUSE suites also run as UID 1000, which exercises the setuid `fusermount3` path
(an unprivileged local daemon only). As root, `TestRootMountNeverRunsMountHelper`
puts a `fusermount3` and a `fusermount` first on `PATH` and proves neither runs, and
`TestImageWithLoaderPreloadIsRefused` covers the `/etc/ld.so.preload` refusal.
System packages: `environment_system_test.go` (as root, against a recording `apt-get`) checks the signature options,
the sources, apt as root with `no_new_privs` and without tenant variables, the setuid/setgid/capability stripping,
`environment_package_unsafe` for `/etc/ld.so.preload` (by a package and by a maintainer script) and for the daemon
binary, the refusal after tenant code, and that tenant commands afterwards are uid 1000 with `no_new_privs`.
`camelfsd/scripts/env-system-e2e.sh` runs the real image with real apt against deb.debian.org: units, tree and
sudo install and run as uid 1000, sudo's setuid bit is stripped and `sudo -n` fails, an unknown package is
`environment_package_not_found`, a rebuild with the first build's pins (snapshot.debian.org lines added) installs
exactly those versions, a build without network is `environment_package_install_failed`, and the two-stage
build's second container runs setup commands without apt.

The 2026-11-29 CI regression reproduced in both native FUSE suites under a local
UID-1000 Docker runner: setting `no_new_privs` on the daemon prevented setuid
`fusermount3` from gaining mount privileges. Root-only local tests missed this
path. The fix confines that flag to tenant launches; the daemon stays non-dumpable.
Since 2026-12-02 the flag is set in-process on a discarded thread instead of by the
image's `setpriv`, which also removed the last root use of the image's `fusermount3`.
Replace running containers with the fixed image: an already-set `no_new_privs` bit
cannot be cleared in a running daemon. Actual Cloudflare deployment and fleet
replacement remain operator work.
