# Sandbox profile: where the time goes (2026-12-05)

The public benchmark puts camelRun behind Claude Managed Agents on pip, npm, git clone and apt environment
builds. This profile breaks each of those cases into its parts, from inside the sandbox and from the Worker's own
timing events, to find where the time goes rather than how much there is.

**Short answer:** the install itself is not where most of the time goes. Every bash command is followed by a
**synchronous workspace commit** that moves every new file's bytes from the container through the lineage Durable
Object at about 5 MB/s. That commit takes 26 to 34 s for a pip venv, against 11 to 17 s for the install itself.
Two more costs follow from the same design. **Every later command rescans and re-hashes the whole workspace**,
which adds 1.4 to 1.9 s per command once a venv is there. And **after the VM restarts, the committed files come
back one HTTP request at a time through FUSE**: `import pandas` took 44 s instead of 0.8 s. CPU comes fourth:
`standard-2` is one vCPU, and pip spends about 80% of its install time compiling `.pyc` files on it.

## Method

- **Where:**
  - **The pilot** (`run-v2-pilot`, main `48f1f45cb`, image `61eb401a`) on `standard-2` (the default) and
    `standard-4`.
  - **A production confirmation run** with the eval tenant on `standard-2`.
  - Agents used the `mock/default` model, with prompts of the form `[CALL:bash({...})]`, so every turn is exactly
    one bash command and costs no model time.
  - Every agent was deleted afterwards. Spend was well under $1: mock model, and about 40 sandbox-minutes.
- **Inside the sandbox:** the image ships without `strace`, GNU `time` or `sudo`. Their Debian trixie `.deb`
  packages were unpacked into `/tmp/tools` (non-root, outside the workspace). Each measured command ran under:
  - `time -v`: wall, user, sys, context switches, file system I/O.
  - `/proc/stat` deltas: user, sys, iowait and steal jiffies.
  - cgroup `cpu.stat`.
  - `strace -f -c -w` on a separate run.
  - Per-line timestamps on pip, git and npm output, for their phases.
  - `GIT_TRACE_PERFORMANCE`.
- **From the Worker:** `wrangler tail` gives these events:
  - `camelfs_bash_timing`:
    - `commandMs` is the daemon's `/exec`, which includes the first delta chunk's collect.
    - `execMs - commandMs` is the rest of the commit: further chunks, blob copies and the DO's commit.
  - `camelfs_vm_boot` and `camelfs_container_start`: boot phases.
  - `camelfs_env_build_ready`: environment build phases.
- **Workspace and `/tmp`:**
  - The workspace (cwd and `$HOME`) is a kernel **overlayfs** whose upper layer is a **512 MiB tmpfs**. Its lower
    layer is the read-only lazy FUSE (`camelfs-cow`), which holds the committed tree.
  - `/tmp` is the container's root disk, btrfs with `compress=zstd:1`.
  - `XDG_CACHE_HOME` and `npm_config_cache` point outside the workspace, so the pip and npm caches are never
    committed.

Workloads:

- **pip:** `python3 -m venv` followed by `pip install --no-cache-dir requests numpy pandas`. This installs 9 wheels
  (28 MB). The venv holds 6,102 to 6,788 files and 163 MB, of which 2,383 are `.pyc` files (55 MB).
- **npm:** `npm install express lodash axios typescript` into a fresh `npm init -y` project. This adds 80 packages:
  2,540 files, 43 MB.
- **git:** `git clone https://github.com/pallets/flask`: 26,408 objects, a 12 MB pack, and 333 paths in the work
  tree.
- **apt:** an agent environment with `sandbox.packages.system: ["units"]`, with a nonce env var so that each run
  builds from scratch.

## Breakdown per case (standard-2 unless stated)

Ranges cover the pilot runs (2 to 5 per case) and the production run. "Commit" is `execMs - commandMs` from
`camelfs_bash_timing`. It runs before the tool result is returned, so the model waits for it.

| Case | Total tool latency | CPU user | CPU sys | Network | FUSE / file I/O | Commit (blocking) | Boot |
|---|---|---|---|---|---|---|---|
| **pip venv in workspace** | **42.6–53.3 s** | venv 2.6–3.9 s; pip 10.3–15.2 s | 0.2–0.4 s; 1.1–1.7 s | 1.4–1.7 s (resolve plus 28 MB download, about 100 MB/s) | writes to tmpfs: about 0.5 s of syscalls, no FUSE | **25.8–31.8 s** | 0 (warm) |
| pip venv in `/tmp` | 19.1–25.1 s | 2.9 + 11.5–15.3 s | 0.4 + 1.5–2.0 s | same | btrfs+zstd: slightly *slower* than the workspace | 0.2–0.5 s | 0 |
| pip, install phase only (local wheels) | 10.4–12.9 s | 9.3–10.0 s, of which **about 10 s is `.pyc` compile** (`--no-compile`: 2.7 s) | 1.0–1.3 s | 0 | 0.5 s | (same as above) | — |
| **npm install in workspace** | **15.2–21.5 s** | 3.2–3.6 s (cold), 2.6 s (warm cache) | 1.1–1.3 s | about 2.5 s of 80 sequential fetches (CPU at 73–75% while running) | 0.5 s of syscalls; workspace equal to or faster than `/tmp` | **8.5–9.6 s** | 0 |
| npm in `/tmp` | 6.0–10.0 s | 3.6 s | 1.3 s | same | — | 0.1–0.2 s | 0 |
| **git clone flask in workspace** | **6.8–7.7 s** | 1.3 s | 0.2 s | about 1.0–1.4 s (12 MB at 23–25 MB/s) | checkout 0.04 s | **2.7–3.8 s** (the nested `.git` pack is committed) | 0 |
| git clone in `/tmp` | 3.3–4.7 s | 1.3 s | 0.3 s | same | — | 0.1 s | 0 |
| **apt `units` environment, first command** | **11.9–13.1 s** | (build container) | — | `apt-get update` 10.2 MB in about 1 s | — | — | build container start 0.26–0.34 s, apt install 6.6–8.5 s, status poll ≤ 0.45 s, **snapshot 2.8 s**, then a boot from the snapshot in 0.8–1.0 s |
| Any command after a pip venv (`true`) | 1.5–2.3 s (was 0.15–0.2 s) | — | — | — | **1.4–1.9 s re-reading and re-hashing every upper file** | — | — |
| `import pandas, numpy, requests` after a VM restart | **44–47 s** (warm: 0.4–0.8 s) | 2.7 s | 0.6 s | — | **lazy FUSE blob fetch, CPU at 7%**; reading all 163 MB took 166 s cold and 2.1 s warm | — | 1.4 s |

On `standard-4` the commit cost is the same: pip 31.4–34.9 s, npm 8.3–8.6 s, git 3.8 s. Commands take less wall
time there when the host is quiet:

| Case | standard-2 | standard-4 |
|---|---|---|
| pip in `/tmp` | 14.7 s | 8.9 s |
| npm | 6.8 s | 2.9 s |
| git | 2.1 s | 1.2 s |

### Commit cost compared with size (pilot, same VM, measured after the walk)

| Workspace change | Commit (`execMs - commandMs`) |
|---|---|
| 100 × 1 KB files | 0.55–0.66 s |
| 1,000 × 1 KB | 0.87 s (fresh workspace) |
| 5,000 × 1 KB | 2.7–3.4 s (about 0.6 ms per file) |
| 1 × 50 MB file | 7.2 s (about 7 MB/s, blob path) |
| pip venv, 6,102–6,788 files, 163 MB | 25.8–34.9 s (about 5 MB/s) |
| npm, 2,540 files, 43 MB | 8.3–9.6 s |

### Boot and first command (fresh agents, `standard-2`)

| | Pilot (10 agents) | Production (6 agents, plus 1 from the confirmation run) |
|---|---|---|
| Create agent (API) | p50 760 ms (590–1,040) | p50 750 ms (490–950) |
| First `true` after create returns | p50 2.2 s (1.7–3.0) | p50 2.2 s (1.9–2.3); **tail: 8.8 s and 12.4 s** |
| Repo creation | p50 610 ms | p50 620 ms |
| VM boot | prewarmed on upsert; the command waited 1.06–2.2 s for it | no prewarm seen; boot 0.84–0.96 s, outliers 6.9 s and 12.4 s |
| containerStart, of which hop to the new container DO | 1.0 s, of which **0.6 s** is the hop | 0.75 s, of which 0.41 s is the hop |
| Container boot (start to `/healthz`) / `execReady` | 0.32 s / 0.27 s | 0.34 s / 0.30 s (outlier 6.8 s) |
| Mount | 32 ms | 20 ms |
| First exec | 160 ms | 150 ms |

Boot matters for the first command only, and it is not where the benchmark gap is. The production tail, 2 of 7 boots
at 9 to 12 s, came from the platform's container start (`containerBootMs` and `execReadyMs`), likely an image pull
on a cold host.

### CPU

- **Model:** AMD EPYC 7713 at 2.0 GHz on both sizes.
- **`nproc`:** 1 on `standard-2` and 4 on `standard-4`.
- **cgroup:** `cpu.max` is `max` and `nr_throttled` is 0.
- **Steal:** at most 1% in `/proc/stat` during installs. That `/proc/stat` is served by `cpuview`, so treat it as
  the guest's view.
- **Contention:** on `standard-2`, pip shows about 3,600 involuntary context switches per install, against about
  20 on `standard-4`. The tenant process shares its single vCPU with the daemon and kernel threads.
- **Host variance:** per-core speed varied by up to 2× between hosts. The same local pip install used 6.6 s of user
  CPU in one `standard-4` VM and 14.9 s in another. Single-threaded installers therefore gain from `standard-4`
  only sometimes.
- **What a bigger size cannot fix:** most of the latency is in the commit, so moving pip to `standard-4` saves
  4–6 s out of more than 43 s.

### FUSE and file I/O while installing

FUSE is **not** in the install path. Writes go to the overlay's tmpfs upper layer. With `strace -c -w`, a local
pip install makes 93.7k syscalls, of which about 2 s are not waits (write, newfstatat, openat, lseek). Workspace
and `/tmp` are within 10% of each other, and the workspace is the faster of the two:

| | Workspace | `/tmp` (btrfs+zstd) |
|---|---|---|
| openat (µs per call) | 40 | 52 |
| write (µs per call) | 76 | 122 |
| fsync calls | 0 | 18 |

In npm, 96% of traced time is futex and epoll waits in its thread pool. FUSE costs time **when the VM restarts**:
the committed tree then sits in the lazy lower layer, where each file is one `GET camelfs.internal/objects/<hash>`
through the platform's outbound interception, the container DO and then the lineage DO or R2. That works out to
about 41 files/s. An `import` that touches a few hundred files therefore takes tens of seconds.

## Top bottlenecks

### 1. The synchronous workspace commit (pip: 26–35 s, npm: 8.5–9.6 s, git: 2.7–3.8 s per call)

**Evidence:**

- `execMs - commandMs` is the same on `standard-2`, `standard-4` and in production, so it does not depend on the
  sandbox CPU.
- It scales with bytes (about 5–7 MB/s) and with files (about 0.6 ms each).
- The same commands in `/tmp`, which is not committed, show 0.1–0.5 s.

**Code path** (`lineage-do.ts` `collectWorkspaceDelta` and `stageDeltaChunk`, `overlay.go`
`collectDeltaChunk`):

- The delta comes in serial chunks of at most 400 puts and 6 MB. Each chunk is a daemon round trip that:
  - re-walks the upper layer,
  - re-reads and SHA-256s the files after the cursor,
  - base64-encodes them into JSON.
- The DO then:
  - decodes each file and hashes it again (`hashObject`),
  - writes every small blob **twice** into DO SQLite (`hot_blobs` and `r2_outbox`),
  - copies files over 1 MB one at a time, in serial 5 MB base64 ranges (`copyDeltaBlob`).

**Fixes, with expected gains:**

- **a. Return the tool result before the commit (async commit).** The daemon already holds the delta until
  `/ack_delta`, so the changes are safe in the VM. The next command, a file tool read, or a stop would wait for the
  pending commit (the ref lock already orders them). *Gain: the whole commit leaves the tool's latency: about 30 s
  on pip, 9 s on npm, 3 s on git. This alone closes the benchmark gap on all three.* There are correctness points to
  design for: a `vm_lost` during the background commit loses those changes, as it does today mid-commit, and the
  repo view lags by one command.
- **b. A faster commit path.** The daemon would upload content-addressed blobs straight to R2 in parallel, through
  a presigned or capability URL or a bulk endpoint, and send only `(path, mode, hash, size)` to the DO. That
  removes the base64 JSON, the second hash, and the double SQLite write. *Gain: about 5–10× throughput, so pip
  commits in about 3–6 s.* It also fixes the fork failure below.
- **c. Keep regenerable bytes out of the workspace.** `.pyc` files are 39% of a venv's files and 34% of its bytes.
  Setting `PYTHONPYCACHEPREFIX` to the VM's cache directory (beside the existing `XDG_CACHE_HOME`) gave these
  results, measured on the pilot:

  | | Without the prefix | With the prefix |
  |---|---|---|
  | Files in the venv | 6,102 | 3,719 |
  | Venv size | 163 MB | 109 MB |
  | Commit | 25.8 s | 16.5 s |
  | Rescan tax per later command | 1.36 s | 0.59 s |

  `.pyc` files are rebuilt on import after a VM restart, only for the modules that are used. *Gain: about 9 s per
  pip install, with no code change beyond one environment variable* (`camelfsd` shell env). (Setting
  `PIP_NO_COMPILE=1` in the environment did not stop pip from compiling, so the prefix is the lever to use.)

### 2. The per-command full rescan of the workspace (+1.4–1.9 s on every command after a venv, growing with workspace bytes)

**Evidence:**

| | `true`, command time |
|---|---|
| Before the pip install | 19–55 ms |
| After it (236 MB, 12.8k files) | 1.36–1.9 s |
| After a VM restart (the files move to the lower layer, the upper is empty) | back to 0.6 s wall |

**Code:** `overlay.go` `collectDeltaChunk` runs on every `/exec` (its `collect` field). It walks the whole upper
layer and calls `ReadFileLimit` and `sha256.Sum256` on **every regular file**, changed or not, to compare it with
`ovBaseline`. It does no stat shortcut.

**Fix:** keep `(size, mtime_ns, ctime_ns, ino)` in `commitSig` or the baseline, and read and hash a file only when
those differ. Use git's racy-index rule: treat a file whose mtime is within about 1 s of the last collect as dirty,
because tmpfs timestamps are coarse. *Gain: a command after an install drops from 1.5–2.3 s to about 0.2–0.3 s
(the walk alone; `find` over 6.8k files took 0.15 s). It also removes the same re-hash from each extra commit
chunk.*

### 3. Lazy FUSE restore after a VM restart (`import pandas`: 44 s; reading the venv: 166 s, about 1 MB/s)

**Evidence:** pilot, `standard-2`. The agent installed a venv and then idled past the 300 s VM idle timeout. On the
next VM:

| | Wall | CPU | Voluntary context switches |
|---|---|---|---|
| `import pandas, numpy, requests`, first time | 43.7 s | 7% | 7,828 |
| The same import again | 0.84 s | | |
| Read every venv file, first time | 165.8 s | | |
| The same read again | 2.1 s | | |

**Code:** `cowfuse.go` `handleRead` leads to `fetchBlobSingleFlight`, which calls
`httpBlobFetcher.FetchBlob`. That makes one HTTP GET per file, on demand, serialised by the reader (Python imports
one module at a time).

**Fix:** after mount, prefetch the tree's blobs in the background with high concurrency (32–64), smallest and
most-recent first. Better still, add a batch objects endpoint, or pack the small blobs of each commit into one R2
object, and keep a container-disk blob cache. *Gain: a restored 163 MB venv in about 3–5 s instead of minutes;
the first import after a restart in about 1–2 s instead of 44 s.* This does not show in a single-session benchmark,
but it is what every returning agent with installed dependencies pays.

### Also found

- **CPU on `standard-2`:**
  - Measured numbers:

    | | Time |
    |---|---|
    | pip `.pyc` compile, serial | about 10 s of the 12.9 s install phase |
    | `python3 -m venv` | 2.9–3.9 s |
    | npm install (CPU-bound) | 73–75% |

  - `standard-4` halved these on a quiet host, but per-host variance was as large as the size effect.
  - *Fix: either make installs commit less (above), or bring in build-heavy steps through the environment
    (`packages.pip` and `npm`), which already runs in a build container and is snapshotted. A pre-created venv in
    the image would remove 3–4 s from every pip case. Expected gain: 4–10 s on pip.*
- **apt environment build (12–13 s):**
  - The install phase takes 6.6–8.5 s inside the daemon. In a sandbox, `apt-get update` (10.2 MB of indexes) took
    1.8 s, downloading the `.deb` took 1.0 s, and a filesystem walk like `scanPrivileged` took 0.45 s. That leaves
    about 3–5 s for dpkg unpack, configure and triggers, plus the second scan.
  - `snapshotContainer` takes a fixed 2.8 s.
  - *Fixes:*
    - Bake fresh apt lists into the image, or cache them in a shared base snapshot: about 2 s.
    - Pass `-o DPkg::Options::=--force-unsafe-io`, which is safe because the snapshot is the commit point: about
      1 s.
    - Run the build on `standard-4`: about 1–2 s.
    - Expected total: 12 s down to about 7–8 s. The snapshot and the boot from it, about 3.7 s, remain.
- **Capacity:**
  - The 512 MiB tmpfs upper filled up in both long pilot runs, with three venvs plus node_modules. Writes then
    fail with `ENOSPC` (`big50m` returned rc=1).
  - A real workload (pandas plus torch) needs more than 512 MiB.
  - *Fix: size the upper layer from the instance's disk (it can live on the container disk), or make it at least
    2–4 GiB on `standard-2` and larger.*
- **Fork fails on a workspace with a venv.**
  - `POST /v2/agents/:id/fork` on an agent with the 163 MB venv returned
    `500 "Too many API requests by single Worker invocation"` after 221 s. That is the Workers subrequest limit,
    almost certainly `flushOutboxToR2` putting one object per blob.
  - It happened twice, on the pilot.
  - Fix b (direct R2 or packed blobs) resolves it. It deserves its own issue.

## Proposed order

| # | Fix | Effort | Expected gain on the benchmark |
|---|---|---|---|
| 1 | Async commit (return the tool result before the commit) | Medium (Worker and DO ordering) | pip −26 to −32 s, npm −9 s, git −3 s |
| 2 | Stat cache in `collectDeltaChunk` | Small (Go, with racy-mtime handling and tests) | −1.4 to −1.9 s on every command after an install |
| 3 | `PYTHONPYCACHEPREFIX` to the VM cache dir | Tiny (shell env), needs a daemon image | pip commit −9 s, rescan −0.8 s per command |
| 4 | Direct-to-R2 or packed blob commit | Large | Commit 5–10× faster; fixes fork |
| 5 | Parallel or batched blob prefetch after mount | Medium | First import after a restart: 44 s down to about 2 s |
| 6 | Larger upper layer | Small | Removes `ENOSPC` above 512 MiB |
| 7 | apt lists in the image, unsafe-io, larger build instance | Small | apt environment −3 to −5 s |

## pprof for camelfsd

`camelfs-cf-containerd` exposes no pprof, and no environment variable turns it on, so the daemon's CPU profile
needs an image change. The proposal, not deployed:

- Mount `net/http/pprof` handlers under `/debug/pprof/` inside `srv.handler(controlToken)`. That keeps them behind
  the same control-token authentication as `/exec`, never on a port the tenant shell can reach.
- Register them only when `CAMELFS_PPROF=1` is set on the container.
- Add an operator-only Worker route that proxies `GET /debug/pprof/profile?seconds=N` for a given VM.

The code reading above already pins down the hot paths: the walk, read and SHA-256 in `collectDeltaChunk`, and
the JSON and base64 in `collectWire`. A profile would size their split, but would not change the fixes.

## Reproducing

The scripts were run from an operator VM (not checked in) and did the following:

1. Create agents with `PUT /v2/agents/:key` and `{"model":"mock/default","builtins":["bash","files"]}`, optionally
   with `"sandbox":{"instanceType":"standard-4"}`.
2. Drive each command with
   `POST /v2/agents/:key/runs {"prompt":"[CALL:bash({\"command\":...,\"timeout\":600})]","wait":true}`.
3. Join the `runs` `startedAt` and `endedAt` window with the `camelfs_bash_timing` event in
   `wrangler tail <worker> --format json`.
4. Inside the sandbox, fetch the tools without root, from
   `deb.debian.org/debian/dists/trixie/main/binary-amd64/Packages.xz`, then `dpkg-deb -x` the `strace`, `time`,
   `libdw1t64`, `libelf1t64` and `libunwind8` packages into `/tmp/tools`.

Run the measured command inside a subshell. A `set -e` in the persistent shell kills the session.
