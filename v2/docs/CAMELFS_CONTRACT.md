# `camelfsd` v2 Wire Contract (`worker` <-> `camelfsd`)

`camelfsd` is a standalone Go service providing **Git-backed content-addressable repositories** (lineages, refs, leases, commits, trees, blobs, grep) and **session VMs** (persistent bash shells over `/workspace` with atomic post-command commits).

---

## 1. Authentication

Every request from the Worker carries `Authorization: Bearer <token>`:
- **Ed25519 JWT (`alg: "EdDSA"`, `typ: "camelfs+jwt"`, `kid: "<keyId>"`)**:
  - Claims: `{ "iss": "camelrun", "sub": "<tenantId>", "lin": "<lineage>|*", "scopes": ["repo:read", "repo:write", "vm:exec"], "exp": <unixSec> }`
  - `camelfsd` verifies signatures against `--public-keys <kid>:<base64url-32-byte-ed25519-pubkey>[,...]`.
- **Dev/local shared secret fallback**: when `--dev-token <secret>` is configured on `camelfsd`, `Authorization: Bearer <secret>` is also accepted (with optional `X-Camel-Tenant` header).
- `GET /healthz` -> `200 {"ok": true}` (unauthenticated).

Errors always return JSON:
```json
{ "error": { "code": "not_found | cas_conflict | ref_leased | invalid_request | unauthorized | timeout | internal", "message": "..." } }
```

When another holder owns the workspace, VM boot and conflicting writes return `409 ref_leased` with the message
"The workspace VM is currently in use by another agent. Retry shortly or use a separate branch or workspace."
The holder, VM, lineage and ref stay in logs.

---

## 2. Repository / Lineage Endpoints

### `POST /v1/lineages`
Creates or ensures a lineage with an initial empty commit on `refs/heads/main`.
- Request: `{ "lineage"?: string, "tenantId"?: string }` (generates `lin_<hex>` if omitted)
- Response `200`:
```json
{ "lineage": "lin_...", "defaultRef": "refs/heads/main", "commit": "<sha256>", "tree": "<sha256>" }
```

### `DELETE /v1/lineages/{lineage}`
Stops any active VMs on the lineage, marks it deleted, and purges refs/objects.
- Response `200`: `{ "deleted": true }`

### `POST /v1/lineages/{lineage}/fork`
Creates `targetLineage` initialized from `sourceRef` (default `refs/heads/main`), copying/sharing reachable objects so both lineages evolve independently.
- Request: `{ "targetLineage"?: string, "sourceRef"?: string, "targetRef"?: string, "atCommit"?: string }`
  - On the Cloudflare `CamelfsLineageDO` backend, `forkLineage` also accepts `shallow?: boolean` (`shallow: true` creates a single root commit with `parents: []` at the resolved tree with no parent history, hands over only pending objects reachable from that tree plus the root commit, and makes explicit `targetLineage` forks idempotent across retries for the same source lineage, resolved source commit, target ref, and tenant, returning `409 cas_conflict` on mismatch — pin `atCommit` for retries when `sourceRef` moves). The Worker `CamelFsClient` refuses `shallow` on the standalone backend (`501 shallow_fork_unsupported`); `camelfsd` itself does not implement `shallow` and ignores the field.
- Response `200`: `{ "lineage": "lin_...", "ref": "refs/heads/main", "commit": "<sha256>", "tree": "<sha256>" }`

### `GET /v1/lineages/{lineage}/refs?prefix=refs/heads/`
- Response `200`:
```json
{
  "refs": [
    {
      "name": "refs/heads/main",
      "commit": "<sha256>",
      "tree": "<sha256>",
      "updatedAt": 1763400000000,
      "lease": { "holder": "agt_123", "epoch": 2, "expiresAt": 1763400600000 }
    }
  ]
}
```

### `POST /v1/lineages/{lineage}/refs`
Creates, branches, updates, or deletes a ref with optional CAS & lease checks.
- Request: `{ "ref": "refs/heads/feat", "commit": "<sha256>", "expectedCommit"?: "<sha256>", "holder"?: string, "delete"?: boolean }`
- Response `200`: `{ "ref": "refs/heads/feat", "commit": "<sha256>", "tree": "<sha256>" }`

### `POST /v1/lineages/{lineage}/lease`
Acquires, renews, or releases a writer lease on `ref`.
- Request: `{ "ref": "refs/heads/main", "holder": "agt_123", "ttlMs": 600000, "release"?: boolean }`
- Response `200`: `{ "ref": "refs/heads/main", "commit": "<sha256>", "tree": "<sha256>", "holder": "agt_123", "epoch": 3, "expiresAt": 1763400600000 }`

### `POST /v1/lineages/{lineage}/write`
Atomic multi-file write/delete/move producing a commit on `ref`.
- **Important seamless VM rule**: if an active VM leased by the **same `holder`** is currently running on `(lineage, ref)`, `camelfsd` applies the file changes directly into that VM's live `/workspace` AND commits the updated tree to `ref` — so file tools (`write`/`edit`/`delete`/`mv`) and `bash` never conflict for the owning agent! If leased by a *different* holder, returns `409 { "error": { "code": "ref_leased", ... } }`.
- Request:
```json
{
  "ref": "refs/heads/main",
  "expectedCommit": "<optional sha256>",
  "holder": "agt_123",
  "author": "agent:agt_123",
  "message": "write src/index.ts",
  "puts": [{ "path": "src/index.ts", "content": "console.log(1)\n", "base64": "<optional>", "mode": 420 }],
  "deletes": ["old.txt"],
  "moves": [{ "from": "a.txt", "to": "b.txt" }]
}
```
- Response `200`:
```json
{ "commit": "<sha256>", "tree": "<sha256>", "changed": ["src/index.ts", "old.txt", "a.txt", "b.txt"], "totalBytes": 15 }
```

### `GET /v1/lineages/{lineage}/read?at=refs/heads/main&path=src/index.ts&offset=0&limit=65536`
- Response `200`:
```json
{ "commit": "<sha256>", "path": "src/index.ts", "size": 15, "mode": 420, "binary": false, "content": "console.log(1)\n", "base64": null }
```

### `GET /v1/lineages/{lineage}/ls?at=refs/heads/main&path=&recursive=1&glob=**/*.ts`
- Response `200`:
```json
{ "commit": "<sha256>", "entries": [{ "path": "src/index.ts", "type": "file", "size": 15, "mode": 420, "hash": "<sha256>" }] }
```

### `POST /v1/lineages/{lineage}/grep`
- Request: `{ "at": "refs/heads/main", "pattern": "console\\.log", "pathPrefix"?: "src/", "maxMatches"?: 100 }`
- Response `200`:
```json
{ "commit": "<sha256>", "matches": [{ "path": "src/index.ts", "line": 1, "column": 1, "text": "console.log(1)" }] }
```

### `GET /v1/lineages/{lineage}/history?ref=refs/heads/main&limit=20`
- Response `200`:
```json
{ "commits": [{ "commit": "<sha256>", "tree": "<sha256>", "parents": ["<sha256>"], "author": "agent:agt_123", "message": "...", "createdAt": 1763400000000 }] }
```

### `POST /v1/lineages/{lineage}/restore`
- Request: `{ "ref": "refs/heads/main", "targetCommit": "<sha256>", "holder"?: "agt_123", "author": "agent:agt_123", "message": "restore" }`
- Response `200`: `{ "commit": "<sha256>", "tree": "<sha256>" }` (also updates live VM `/workspace` or stops/replaces active Firecracker session if held by `holder`).

---

## 3. Session VM Endpoints (1 VM per `(lineage, ref)`, Atomic Exec + Commit)

### `POST /v1/vms`
Finds the running VM for `(lineage, ref)` when `holder` matches, or starts one from the ref's head commit. The direct Firecracker driver sends the commit's file tree metadata to the guest, which mounts a lazy read-only FUSE lowerdir (fetching blobs on demand over virtio-vsock) under a writable `overlayfs` at `/workspace`. The local and outbound host drivers receive the file tree.
- Request:
```json
{
  "lineage": "lin_...",
  "ref": "refs/heads/main",
  "holder": "agt_123",
  "vcpus": 2,
  "memoryMiB": 2048,
  "idleTimeoutS": 30,
  "leaseS": 600,
  "env": { "CI": "1" }
}
```
- Response `200`:
```json
{
  "vmId": "vm_...",
  "lineage": "lin_...",
  "ref": "refs/heads/main",
  "holder": "agt_123",
  "state": "running",
  "headCommit": "<sha256>",
  "reused": false,
  "leaseExpiresAt": 1763400600000
}
```

### Read-only workspaces (Cloudflare container daemon)

The Worker's `/mount` call to `camelfs-cf-containerd` takes `"readOnly": true` (whole workspace) or
`"readOnlyPaths": ["ref", ...]` (subtrees, workspace-relative). In the kernel overlay mode a read-only workspace is the
overlay mounted `MS_RDONLY`; each read-only path is a bind mount of that path remounted
`MS_RDONLY|MS_NOSUID|MS_NODEV`, resolved beneath the workspace without following symlinks. Every write from any process
fails with `EROFS`. The tenant shell has no capabilities and `no_new_privs`, and the kernel locks a read-only mount
flag in any user namespace the tenant creates, so it cannot remount or unmount them. In the unprivileged CowFuse
fallback the FUSE server refuses the writes itself (`EROFS`). A policy that cannot be applied fails the mount
(`fuse_mount_failed`); it never falls back to a writable mount.

- `/collect_delta` on a read-only workspace: `409 workspace_read_only` (the Worker never asks: nothing to commit).
  A delta that touches a read-only path is refused the same way (that would mean enforcement failed).
- `/apply_ops` into read-only content: `403 workspace_read_only`.
- A retried `/mount` for a live session with another policy: `409 access_mismatch` (the Worker boots a new VM).
- The mount response carries `"access": { "readOnly"?, "readOnlyPaths"? }`, the policy it applied. The Worker refuses
  a restricted mount whose response does not echo the same policy (`503 sandbox_policy_unconfirmed`), so an older
  image can never mount a read-only workspace writable.
- The daemon reports `X-Camelfs-Daemon-Protocol: 8` (4: read-only workspaces; 5: environments, below; 6: the session
  directory; 7: memory store mounts; 8: system packages, below). The Worker
  replaces a container whose daemon reports another protocol before mounting anything on it.
- With `readOnly` the shell's `HOME` is `<session>/home`, tenant-owned, beside the workspace and never collected.
  `/tmp` is the container's own and is never collected either.
- Every session's shell has `XDG_CACHE_HOME=<session>/cache` and `npm_config_cache=<session>/cache/npm`
  (tenant-owned, beside the workspace, never collected) under the environment's manifest and the mount's `env`,
  which win over them.

### Environments (protocol 5)

An agent's `sandbox` (packages and setup commands) is built once per account, environment and image, in a container
of its own that never mounts a VM, then the container's root filesystem is snapshotted (`snapshotContainer`) and VMs
start from the snapshot (`start({ containerSnapshot })`). The holder is a `CamelfsContainerDO` named
`env:<tenant>:<envKey>`; it keys its snapshot by the image reference and the daemon protocol, so a deploy of another
image builds again.

- `POST /env/install` `{ envKey, packages: { pip, npm, cargo, go, gem }, setup: [{ command, cwd? }], files: [{ path,
  data }], env, shellEnv, timeoutS }` starts the build and answers `202` with the status. Refused with `409
  container_occupied` once a VM is mounted (the snapshot must hold nothing of a workspace) and `409
  environment_build_started` for a second build. Every tenant step runs as uid 1000 with `no_new_privs`, never as
  root (system packages, below, are the one root step): pip into a venv at `/opt/camelrun/env/python`, `npm install -g --prefix /opt/camelrun/env/npm`, `cargo
  install --root` (bootstrapping rustup from `static.rust-lang.org` when the image has no cargo), `go install` (fetching
  the Go toolchain module from `proxy.golang.org` when the image has no go), gem only when the image has Ruby. Setup
  commands run with `bash -e` in a scratch directory that stands in for `/workspace` (with the `files`), deleted after.
  Each step's program is looked up on the environment's own `PATH` (its `pathPrefix`, then `/usr/local/bin:/usr/bin:/bin`),
  never the daemon's, so `cargo` and `go` run from the prefix right after their bootstrap installed them; a program
  that is on neither fails the step with exit 127 and names the `PATH` it searched. The Go toolchain's module zip keeps
  no file modes: the programs in its `bin` and `pkg/tool` are made executable when it is unpacked.
- `GET /env/status` → `{ state: idle | running | ready | failed, envKey, step, exitCode, error, code, logTail,
  durationMs, stage?, systemInstalled? }` (`logTail`: the last 8 KiB of the install's output; `code` names a failure:
  `environment_package_not_found`, `environment_package_install_failed`, `environment_package_unsafe`,
  `environment_build_timeout`, `environment_build_failed`).
- On success the daemon (as root) writes `/etc/camelrun/env.json` `{ envKey, env, pathPrefix }`, outside the tenant's
  prefix. A daemon started on a snapshot with that manifest prepends `pathPrefix` to every tenant command's `PATH`, adds
  its `env` (then the mount's own `env` wins), and answers `"envKey"` in every `/mount` response ("" on the bare image).
  A manifest that exists but does not parse stops the daemon.
- The Worker binds an environment's VM to its snapshot in `initializeLineage` (`envKey` echoed), never gives it a pool
  container, and refuses a `/mount` whose `envKey` differs (`503 sandbox_policy_unconfirmed`). A container that fails to
  start from the snapshot (expired after 30 days without a restore) makes the holder build again; that boot fails.

### Path layout (protocol 9)

`/env/install` also takes `layout: { paths: { "<abs>": { source: "workspace" | "env" | "tmp", path? } }, workdir? }`
(validated again by the daemon, `layout.go validateLayout`, as `lib/sandbox-layout.ts` does: absolute clean paths of at
most 4 plain names, 1 to 16, not nested, none of, inside none of, above none of the system's and the sandbox's own trees).

- Build: before the files and setup steps, the daemon (root) makes each path a tenant-owned directory (missing parents
  root-owned 0755); a path the image already has (anything but a directory the tenant owns) fails the build. A setup
  step's `cwd` may be a layout path. After the steps, `tmp` directories are emptied (as the tenant), and a `workspace`
  directory holding more than 64 MiB fails the build. The manifest records the layout: `{ envKey, env, pathPrefix,
  layout }`.
- Mount: a daemon whose manifest has a layout refuses a mount outside a dedicated container (`409 layout_unsupported`).
  After the workspace is mounted, for each path in order: the directory is made if missing (same rule); a `workspace`
  source makes the workspace's directory (`path`, default the layout path without its `/`; tenant-owned), seeds it from
  the snapshot's directory when it is empty and the snapshot's is not (`cp -a`, run as the tenant, never followed by a
  root process), and bind-mounts it on the layout path. A read-only workspace without the directory gets no bind.
  Every path the daemon resolves as root (the layout path from `/`, the workspace directory from the mount directory)
  is walked one component at a time from a held directory fd with `openat2(RESOLVE_NO_SYMLINKS |
  RESOLVE_NO_MAGICLINKS | RESOLVE_BENEATH)` and `O_PATH|O_NOFOLLOW|O_DIRECTORY`, inside the workspace also
  `RESOLVE_NO_XDEV`: a symlink in any component, or a mount inside the workspace, fails the mount, and the bind is
  made from those fds (`open_tree(OPEN_TREE_CLONE)` + `move_mount`), so a component swapped for a link after the
  check changes nothing. The build makes its layout directories the same way. Any failure fails the mount (`500 layout_failed`). `/unmount` detaches the binds (`MNT_DETACH|UMOUNT_NOFOLLOW`) before the
  workspace. The shell starts in `workdir` when the layout has one. The layout is made before the mount's services
  start, so services see its paths; a failed services start undoes the layout's binds with the session. Each mount logs `camelfs_layout_applied` with
  its duration.

### System packages (protocol 8)

`/env/install` also takes `system: { packages, pins?, pinnedAt? }` (Debian names, `name` or `name=version`; `pins`:
the `name=version` list an earlier build of the environment installed, and `pinnedAt` its time, `YYYYMMDDTHHMMSSZ`),
`stage: "system"` and `systemInstalled: true`. `/env/status` reports `systemInstalled`: every package the step
installed or changed, `name=version`.

- The system step runs first and is the daemon's only run of an image program as root: `apt-get update` and
  `apt-get install -y --no-install-recommends --no-remove`, with no_new_privs, `DEBIAN_FRONTEND=noninteractive` and no
  tenant variable. Its sources (`/etc/camelrun/apt/sources.list`, the image's own are not read) are trixie, trixie-updates
  and trixie-security from `https://deb.debian.org/{debian,debian-security}`, each
  `[signed-by=/usr/share/keyrings/debian-archive-keyring.pgp]` (deb.debian.org answers itself, through its CDN; no
  redirect to another host). With `pins`, the same three at `https://snapshot.debian.org/archive/{debian,debian-security}/<pinnedAt>/`
  follow, `[signed-by=… check-valid-until=no]` (a past snapshot's Release file has expired by design; its signature is
  still checked), for pinned versions the CDN no longer has. apt is given the requested packages, each at its pinned
  version when a pin names it, and every other pinned package the image does not have, at its pinned version; the
  image's own packages keep the image's version. Insecure, weak and unauthenticated repositories are
  refused (`Acquire::AllowInsecureRepositories=false`, `AllowWeakRepositories=false`,
  `AllowDowngradeToInsecureRepositories=false`, `APT::Get::AllowUnauthenticated=false`, `update --error-on=any`).
  Unpinned packages dpkg already has installed are skipped (no network then).
- It is refused (`environment_build_failed`) unless the daemon runs as root in a container where no tenant process has
  started and no environment is active.
- After apt: processes the install left are killed; `/etc/ld.so.preload` fails the build with
  `environment_package_unsafe` naming the file and the package that owns it (or the maintainer scripts of the packages
  just installed); a changed or group/world-writable daemon binary fails it the same way; the setuid, setgid and
  `security.capability` bits of every file that was not privileged before the install (on the root filesystem's own
  device) are stripped and named in the log; the egress CA the build trusted is removed; apt's lists and downloads are
  deleted. `/etc/camelrun/env-system.json` (root-owned) records `{ envKey, packages, pins, installed, stripped }`.
- `stage: "system"` stops there (no manifest; status `stage: "system"`). Another tenant step in that request is a 400.
  `systemInstalled: true` (a container restored from that stage's snapshot) never runs apt: the record must name the
  same `envKey` and packages, or the build fails.
- Errors: apt's "Unable to locate package", "has no installation candidate", "Version … was not found" →
  `environment_package_not_found`; any other apt failure (a dependency, the mirror unreachable) →
  `environment_package_install_failed`; both carry apt's `E:`/`W:` lines, clipped to 1500 bytes.

The holder (`CamelfsContainerDO`, role environment) runs an environment with system packages and tenant steps in two
containers, in one alarm when the second has at least 6 of its 14 minutes left (else the next alarm; a build whose
alarm was lost resumes at the second container on its next use): the first from the image with egress limited to
`deb.debian.org` (`DEBIAN_MIRROR_HOSTS`; plus `snapshot.debian.org` on a pinned rebuild), snapshotted as
`<envKey>-system`; the second restored from it under the agent's network policy, snapshotted for VMs. The holder keeps
the first successful build's `systemInstalled` and its time (`env-system-pins-v1`, across image changes) and sends them
as `pins` and `pinnedAt` on every rebuild. An environment of system packages alone is one container under the mirror's egress. Its
status carries `envProtocol: 2`; the Worker refuses a holder status without it for such an environment
(`503 sandbox_policy_unconfirmed`), and the agent's object must report sandbox policy 6 before such a config is stored.

### Services (Cloudflare container daemon)

`/mount` takes `services: [{ name, command, cwd?, env?, ready?: { command?, port?, timeoutS? }, restart? }]` with
`servicesKey` (the Worker's `sandboxServicesKey`, required with services), and echoes `servicesKey` ("" without
services). The Worker refuses a mount with services whose response does not echo the key (`503
sandbox_policy_unconfirmed`): a daemon from before services ignores the fields. A retried mount with another key is
`409 access_mismatch`; invalid services are `400 invalid_request` and mount nothing; a services directory that cannot
be made is `500 services_start_failed` and unmounts.

- The daemon starts each service after the mount as the tenant (`bash --noprofile --norc -c`, started in `/` and
  changing into `cwd` itself, like the shell), with the shell's environment, the mount's `env` and the service's own,
  in a process group of its own. Output goes to `<dir>/<name>.log` through a pipe the daemon copies, rotated at 1 MiB
  to `<name>.log.1`; `<dir>/status.json` is rewritten on every state change. `<dir>` is `/run/camelrun/services` in a
  dedicated container (`--container-process-scope`), else `<session>/services`; it is root-owned `0755`, files `0644`,
  opened with `O_NOFOLLOW`. The shell gets `CAMELRUN_SERVICES_DIR=<dir>`.
- Readiness is checked every 250 ms (a ready command at most 5 s per try, as the tenant; a port with a 500 ms TCP dial).
  At its `timeoutS` (default 30) from the mount a service that is not ready becomes `unready` and is still checked.
  An exit restarts it under `restart` after 1 s, doubling to 30 s, back to 1 s after a run of 60 s; on each exit the
  rest of its process group is killed.
- `/exec` waits until every service settled (ready, past its ready timeout, or exited for good), at most the longest
  ready timeout from the mount and `timeoutS - 1` s, and takes the wait off the command's timeout. It then runs the
  command and prepends one line per service that is not ready to its `stderr`.
- `/unmount` (and the daemon's SIGTERM) stops the services first: SIGTERM to each group, SIGKILL after 5 s.
- `POST /services { vmId, logs?: { name, tailBytes? } }` → `{ services: [status], log?: { name, tail } }` (`tailBytes`
  default 64 KiB, at most 256 KiB, the older file first when the current one is shorter); `404 service_not_found`.

### Workspace deltas (Cloudflare container daemon)

The Worker collects a VM's changes in two phases: `/collect_delta` (`twoPhase: true`) or the `collect` of `/exec`
returns a bounded chunk with a `deltaId`, and `/ack_delta { deltaIds }` moves the daemon's baseline once the commit is
durable. All of the following are optional fields and endpoints; a Worker or a daemon without them keeps working with
the other side (no protocol change).

- `maxBytes` bounds the chunk's wire size (base64 data, paths and JSON framing), not its raw bytes; in `/exec` the
  command's output counts against it first. One entry past it can still arrive (the first entry always fits).
- `blobMinBytes`, `maxBlobBytes`: a file of at least `blobMinBytes` arrives as `{ path, mode, blob: { size, objectHash
  } }` without `base64`; `objectHash` is its repository hash (`sha256("blob <size>\0" + bytes)`). The daemon keeps the
  collected bytes under the session's root-only state directory, and the Worker reads them with `POST /delta_blob {
  vmId, deltaId, objectHash, offset, length }` → `{ size, offset, base64 }` (`length` at most 6 MiB) and checks the
  hash. The bytes go when the chunk is acked, when the session unmounts, or when four newer chunks pushed them out:
  then `409 delta_blob_unknown`, and the checkpoint fails (nothing is acked; the next collect reports the file again).
  The chunk stops once its blob files hold `maxBlobBytes`.
- `POST /delta_blob_upload { vmId, deltaId, objectHash, ticket, size }` → `{ objectHash, size, status, ms, attempts }`
  (daemons from 2026-12-05): the daemon PUTs the kept blob's raw bytes to `http://camelfs.internal/uploads/<objectHash>`
  with `X-Camelfs-Upload-Ticket: <ticket>`. The container DO's gateway stores them under `objects/<objectHash>` only
  when the ticket (taken by the lineage DO with `takeBlobUpload`, valid 5 min, for that hash and size, used once)
  matches and the bytes hash to the object; a multipart upload is completed only after the whole body verified. It
  answers `422` for bytes that do not verify (not retried: the lineage DO falls back) and `403` for a missing
  or wrong ticket. The daemon answers `502 blob_upload_unsupported` when the gateway has no upload endpoint (`404`),
  `502 blob_upload_failed` otherwise. The lineage DO then checks the object with an R2 `head`. On a daemon without the
  endpoint (`404`), a container DO without `takeBlobUpload`, or any failed upload, the lineage DO reads the blob
  through `/delta_blob` as before.
  A blob over 8 MiB goes as concurrent parts under the same ticket (daemons and Workers from 2026-12-09; the answer
  then carries `parts`): `POST .../uploads/<objectHash>/parts` with `X-Camelfs-Upload-Size` begins it (`201 {
  partBytes, parts, inFlight }`, `200 exists` when the object is stored already, `503` while another part upload is
  open in that container DO, `409` for a ticket that began one already), up to `inFlight` (4) `PUT .../parts/<n>`
  (each exactly `partBytes`, the last shorter) go at once, and `POST .../complete` ends it (`201`). The container DO
  puts each part to R2 as it arrives but hashes the parts in order, answers a part only once it is hashed, holds at
  most `inFlight` parts (a part past that, outside the window, twice or of the wrong length fails the upload), and
  completes the multipart upload only after the whole object verified; any failure aborts it (after the part puts in
  flight settled). The lineage DO sends its blobs over 8 MiB one at a time. A gateway or container DO without part
  uploads answers `404`, and on that, a `503`, or any failure (after which it sends `DELETE .../parts`) the daemon
  sends the blob whole under the same ticket. A ticket lives at least 5 min, longer for large files (twice the
  daemon's upload bound plus a minute); an expired one aborts its open part upload.
- `/collect_delta` with `"binary": true` (two-phase only; daemons from 2026-12-05) answers `Content-Type:
  application/vnd.camelfs.delta-v1`: a 4-byte big-endian length, that many bytes of the JSON answer whose file puts
  carry `offset` and `length` into the data section instead of `base64`, then the data section (the files' raw bytes,
  back to back). An older daemon ignores the field and answers JSON. The lineage DO reads either, and falls back to the
  JSON call for a VM whose container DO has no `proxyBytes` (logged as `camelfs_binary_delta_unsupported`). `/exec`'s
  `delta` stays JSON.
- `/exec` answers `"deltaDeferred": true` and no `delta` when the request had `blobMinBytes` and the command's output
  left less than 256 KiB of `maxBytes`: the Worker collects the first chunk with `/collect_delta`.
- `POST /check_delta { vmId, deltaIds }` → `{ stale: [paths], unknown: [deltaIds] }`: the paths of those chunks that
  `/apply_ops` changed after they were collected. The Worker leaves them out of the commit (the newer write holds
  them), as the ack would.
- `/mount` of a tree with a file or symlink that has descendants answers `422 invalid_tree` and mounts nothing.
- A collect reads and hashes only the upper files whose stat (inode, size, mode, mtime, ctime) differs from the stat
  the daemon kept when it last knew the file matched the committed baseline. It keeps a file's stat when the ack of
  its put arrives, or at once when a collect finds the file equal to the baseline, and never for a file whose ctime is
  within 2 s of the scan (it could change again in the same timestamp tick). File-tool writes clear the path's stat.
  The cache lives in the daemon's memory: a restarted daemon hashes every file once again. A process that writes
  through a long-lived shared `mmap` of a workspace file without moving its mtime is not seen until the file changes
  otherwise (git has the same limit).
- Every path is collected, the workspace's own `.git` included (until 2026-12-09 a top-level `.git` was left out, a
  rule from the v1 design that kept it on a disk image v2 does not have, so `git init` at `/workspace` was lost at
  the next boot). A tree stores files, not empty directories, so `/mount` gives every `.git` directory that holds a
  `HEAD` file `refs/` and `objects/` in the lower layer when the tree has none (git refuses a `.git` without them: a
  fresh `git init`, or a repository whose refs `git gc` packed). They are not changes and are never collected. File
  tools keep hiding `.git`: workspace `ls`, daemon grep and the facades' file lists leave it out, and layout and
  facade uploads cannot target it.
- One walk of the upper layer serves every chunk of a collect: the daemon keeps the last chunk's scan for the chunk
  whose `afterPath` continues it, while no ack and no `/apply_ops` moved the baseline, for at most 2 minutes. Files
  are read when their chunk is built; a file created after the walk is reported by the next collect.

`v2/camelfsd/scripts/readonly-e2e.sh` runs the attack list (writes, `git`, remount, unmount, user-namespace
remounts, the overlay upper and FUSE lower, the setuid `fusermount3`) in the real image.

### Lower-layer reads (Cloudflare container daemon)

The daemon reads the mounted commit's files from the container DO's blob gateway (`http://camelfs.internal`, reachable
only from inside the container; the container DO checks that its lineage owns each hash, and a foreign hash looks
missing): `GET /objects/<hash>` (the whole blob), `POST /objects/batch` (many small blobs, framed), and for ranged
reads (daemons from 2026-12-07):

- `GET /objects/<hash>/chunks` → the blob's chunk index `{ v: 1, hash, size, chunkBytes, chunks: [sha256 hex of each
  chunkBytes slice] }`, or `404` when there is none. The Worker stores it at `chunks/v1/<hash>` for blobs of at least
  16 MiB, only after the whole object verified against its hash: `storeVerifiedBlob` (uploads, 8 MiB chunks = its
  multipart parts) writes it after completing the upload, and a full `GET /objects/<hash>` of an indexless blob streams
  through `chunkIndexingStream` and writes it if the bytes verify.
- `GET /objects/<hash>` with `Range: bytes=<first>-<last>` (at most 64 MiB) → `206` with `Content-Range`, for blobs
  stored with `kind: blob` in R2 (not a packed legacy copy, not one only the lineage DO holds); `416` for a malformed or
  out-of-bounds range.

The daemon (`cfcontainer/ranged.go`) reads a lower file of at least 16 MiB in chunks when its index matches the tree
entry (hash, size, chunk count). It checks every chunk against the index before any of its bytes answer a read. Once
every chunk is there, it checks the whole file against the object hash before moving it into the blob cache. Without
an index, after a chunk fails its hash three times, or after a whole-file mismatch, it reads the blob whole as before.
A copy-up of a partly read file fills and verifies the rest first.

### `POST /v1/vms/{vmId}/exec`
Runs `command` in the VM's **persistent bash shell** (preserving `cwd` and exported environment variables across calls!) and publishes any `/workspace` changes, updated VM accounting, and the execution receipt in one transaction before returning. Idempotent by `execId`.
- Request:
```json
{
  "execId": "exec_...",
  "command": "echo hi > hello.txt && pwd",
  "cwd": "/workspace",
  "env": {},
  "timeoutS": 60,
  "commit": { "author": "agent:agt_123", "message": "bash: echo hi", "skip": false }
}
```
- When `Accept: text/event-stream`: emits SSE events `event: stdout` (`{"chunk":"..."}`), `event: stderr` (`{"chunk":"..."}`), and final `event: result` (`{...}`).
- When `Accept: application/json` (default): returns `200`:
```json
{
  "execId": "exec_...",
  "exitCode": 0,
  "stdout": "/workspace\n",
  "stderr": "",
  "cwd": "/workspace",
  "timedOut": false,
  "durationMs": 14,
  "billableMs": 14,
  "commit": {
    "changed": true,
    "commit": "<newSha256>",
    "tree": "<newTreeSha256>",
    "filesChanged": ["hello.txt"]
  }
}
```

A replay with an existing execution receipt returns that receipt. An exec against a
lost VM without a receipt returns HTTP 410 with code `vm_lost`. The interrupted
command may have run. A new boot starts from the last committed workspace.

Each stream is bounded: the daemon keeps the first 512 KiB and the last 512 KiB of
`stdout` and of `stderr` and replaces the middle with
`\n[camelfs: output truncated, N bytes omitted]\n`. A bounded response carries
`"truncated": { "stdout": bool, "stderr": bool, "stdoutBytes": N, "stderrBytes": N }`
with the full sizes the command produced; the field is absent when nothing was cut.
A command that needs its whole output should write it to a file in `/workspace`.

### `POST /v1/vms/{vmId}/lease`
- Request: `{ "leaseS": 600 }`
- Response `200`: `{ "vmId": "vm_...", "state": "running", "leaseExpiresAt": 1763400600000 }`

### `POST /v1/vms/{vmId}/stop`
Commits any uncommitted `/workspace` edits on a running VM, releases the ref lease, and stops it.
If the VM was lost, returns its `lost` state and the last committed workspace.
- Response `200`: `{ "vmId": "vm_...", "state": "stopped", "commit": "<sha256>", "unbilledMs": 120 }`

### `GET /v1/vms/{vmId}`
- Response `200`: `{ "vmId": "vm_...", "lineage": "lin_...", "ref": "refs/heads/main", "holder": "agt_123", "state": "running | stopped | lost", "headCommit": "<sha256>", "leaseExpiresAt": 1763400600000 }`

---

## 4. Outbound Compute Host Multiplexing (`/v1/hosts/*`)

Compute hosts need **zero inbound open ports and zero Private CA**:
- Hosts register/heartbeat outbound via `POST /v1/hosts/heartbeat` + long-poll/stream `GET /v1/hosts/{hostId}/commands` + `POST /v1/hosts/{hostId}/results` authenticated with `--host-token` or AWS STS identity.
- When `camelfsd` runs in single-node mode (`--vm-driver=local` or `--vm-driver=firecracker` directly), it executes VM operations locally via the same `vm.Driver` interface with zero network hops.
