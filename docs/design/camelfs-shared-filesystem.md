# camelFS vs Render Shared Filesystems: measured comparison and options

**Status: deferred, documentation only (as of Dec 9, 2026).**
Decision (Miguel, Dec 9, 2026): "Let's just document for now on the render thing." Nothing in this doc is scheduled. Options A, B, C, D1 and D2 are listed for reference with Gemini's estimates. None is recommended for building now.

Measurements were taken on prod on Dec 9, 2026 with the eval tenant. Render facts come from https://render.com/docs/shared-filesystems, fetched Dec 9, 2026. Render Shared Filesystems (SFS) was in public alpha at the time.

Source material (raw outputs, scripts, PR notes, Gemini analysis and reviews) lives on Miguel's VM at `~/camelrun-reports/camelfs-vs-render/`. It is not in this repo.

## How camelFS shares files today

- One VM per `(lineage, ref)` holds the ref lease. A second agent on the same branch gets `409 ref_leased`.
- Each VM mounts a fixed commit: a lazy read-only FUSE lower layer plus a 512 MiB tmpfs upper layer (overlay). The VM commits its delta after every command.
- Sandboxes share work through branches and merges. There is no live shared mount.

## Render's claims vs our measurements (prod, Dec 9, 2026)

| Dimension | Render SFS (documented) | camelFS (measured) |
|---|---|---|
| Concurrent sandboxes on one filesystem / branch | "Any number of sandboxes can mount the same SFS." | **Same branch (E1):** N=10: 1 ok, 9 × 409. N=50: 1 ok, 49 × 409. N=100: 1 ok, 99 × 409 `ref_leased`. **Branch per sandbox (E1):** 10/10, 50/50 and 100/100 ok. p50 was 11.3–11.7 s for a 10 s command, and each sandbox saw only its own files. |
| Visibility of writes | "Near real-time". No numbers published. | **E2:** a write was readable through the repo API 378.4 ms (~0.4 s) after the command returned, and 833.2 ms after the write. A sandbox on another branch never sees it. A second sandbox on the same branch can't start (409). |
| Locking | File-based advisory locks (`flock`) work across sandboxes. | **Inside one sandbox:** `flock` and `fcntl` work. The second `flock` waited 2006 ms, and a blocking `fcntl` waited 1702 ms. **Across sandboxes:** no exclusion. Sandbox B got the lock while A held it. |
| Git | "Compatible". Git lockfiles coordinate across sandboxes. | Works inside a sandbox: `git init` + add + commit of 500 files took 129 ms, and `fsck` passed. Bug found: a repo at `/workspace` lost its `.git` when the sandbox stopped (E5; nested repos kept theirs). Fixed by #1770, merged on `next` as `e1d78a5f3`, not yet promoted to prod `main`. |
| SQLite | Rollback journal supported. **WAL not supported** ("might result in data corruption"). | **E2:** WAL 21,997.9 tx/s (~22.0k) vs rollback (`journal_mode=delete`) 4,574.9 tx/s (~4.6k). 4 writers × 500 tx each, 0 busy errors, `integrity_check` ok in both modes. E3: commits taken while a live writer was running were all consistent (WAL 7/7 snapshots, rollback 8/8). |
| Writable capacity | 100 GB per SFS, 200 GB per workspace. | The writable layer is a 512 MiB tmpfs. Writes past it fail with `ENOSPC`. PR #1768 (disk-backed writable layer) is open, not merged. |
| Checkpoint / commit throughput | Not published. | **E4:** a checkpoint adds 6.5 s for 64 MiB, 20.8 s for 256 MiB (~12 MB/s) and 1.4 s for 10k × 1 KiB files. A cold lazy read of 256 MiB takes 4.2 s. PR #1772 (checkpoints as concurrent verified parts) is open, not merged. |
| Versioning / history | None mentioned. No built-in backup. Sandbox snapshots exclude the SFS. | Every command produces a commit. History, diff, fork and restore are available through the repo API. |
| Cross-sandbox inotify | Not supported (same sandbox only). | Not applicable (no shared mount). |
| `O_APPEND` from several sandboxes | "Might result in data loss or corruption". | Not applicable (no shared mount). |
| Availability | Public alpha, Oregon only, not billed during the alpha. Can't be deleted during the alpha. One SFS per sandbox, attached only at creation. | — |

## Where camelFS does better today

- **SQLite WAL works.** We measured ~22.0k tx/s in WAL mode with integrity ok. Render documents WAL as unsupported.
- **Versioning.** Each command commits, with history and restore. Render mentions no versioning or backup.
- **Git persists across restarts** once #1770 reaches prod. It is on `next` now.
- **Full per-sandbox isolation at scale.** With one branch per sandbox, 100 out of 100 sandboxes ran (p50 11.7 s for a 10 s command). Each sandbox has its own VM, egress gateway and policy.

## Gaps vs Render

- No live shared mount. Same-branch concurrency is 1 (N−1 × 409).
- No cross-sandbox `flock` / `fcntl`.
- Writable capacity is 512 MiB today (Render: 100 GB). #1768 is open.
- Large checkpoints are slow (~12 MB/s). #1772 is open.

## Options (Gemini analysis, Dec 9, 2026; all deferred)

The effort estimates and tradeoffs below are Gemini's. They have not been validated.

| Option | What it is | Gemini effort | Gains | Costs / risks | Gemini verdict |
|---|---|---|---|---|---|
| **A** Shared sandbox per branch | Several holders share one VM on `(lineage, ref)`, each with its own shell. | 4–6 engineer-days | 0 ms visibility. Native `flock` / `fcntl`. SQLite WAL and rollback. Git. 1× container cost. Also fixes `409 ref_leased` for `delegate` children on `branch: "shared"` and `swarm` `branch: "inherit"`. | Limited to ~2–16 agents with the same tenant and the same policy. Changes isolation: co-holders share kernel namespaces, and one runaway process affects all of them. | Build |
| **B** Multi-writer branch with live sync | Many VMs on one ref. Each delta is rebased onto head and fanned out to peers via `/apply_ops`. | 10–15 engineer-days | Keeps per-VM isolation. | No cross-sandbox `flock`. Breaks SQLite and git. Silent last-writer-wins clobbering. DO fan-out saturates at N=50–100. N× container cost. | Skip |
| **C** Real shared network filesystem | A FUSE client in each sandbox talking to a central file and lock server (DO + R2 variant preferred). | 25–40 engineer-days | The only design that matches Render's full matrix, including 100 GB, cross-sandbox locks and SQLite rollback. Keeps full isolation. | 5–30 ms per FUSE op through the Containers HTTP intercept. DO request cost on chatty workloads. Distributed-lock failure modes. | Defer |
| **D1** First-class repo merge | `POST /v2/repos/:repoId/merge` plus a `repo_merge` tool: a 3-way merge that detects conflicts and creates 2-parent commits. | 2–3 engineer-days | Keeps full isolation. Works with 100+ isolated branches. Atomic, conflict-detecting integration with history. | Not a live shared filesystem: no visibility mid-run and no cross-sandbox locks. | Build |
| **D2** Coordination primitive | A small DO-backed kv / lock tool, or named lock keys on `/v2/repos/:repoId/lease`. | ~1–2 engineer-days | A shared mutex, queue or barrier for agents on separate branches. | Does not provide POSIX / SQLite / git semantics. | Optional |

**Gemini's recommendation:** A + D1, 6–9 engineer-days in total. Skip B and defer C.
**Decision (Miguel, Dec 9, 2026):** deferred, documentation only. Nothing is being built.

## Rerunning the measurements

The scripts are in `~/camelrun-reports/camelfs-vs-render/scripts/` on Miguel's VM. They run against **prod** with the eval tenant. Credentials are read from `/home/exedev/.config/camelrun-eval/v2-tenant`. The scripts never print keys, and keys must never be copied into docs or logs. Agent keys are prefixed `cfsr-`.

| Script | What it measures |
|---|---|
| `cfs.py` | Shared harness: creates repos, agents, branches and bash/workflow calls, and reads files through the API. Writes redacted output to `raw/` and keeps `raw/ledger.jsonl`. |
| `smoke.py` | Sanity check: two agents on two branches of one repo, mount and `df` output. |
| `e1_mount.py [tag] [N list]` | E1 mount scaling. For each N, all N sandboxes on the same branch vs one branch per sandbox, each running a 10 s command. Records ok/409 counts, committed files and p50. |
| `e2_semantics.py [tag]` | E2 semantics: visibility through the API and in other sandboxes, git, SQLite WAL vs rollback throughput, `flock` / `fcntl` within and across sandboxes, the 512 MiB limit. |
| `e3_sqlite_tp.py [tag]` | E3: consistency of commits taken while a live SQLite writer runs (WAL and rollback), small/big file throughput, cold read. |
| `e4_throughput.py [tag]` | E4: checkpoint overhead for 10k × 1 KiB, 64 MiB and 256 MiB in `/workspace` vs `/tmp`, and cold lazy read. |
| `e4_profile.py [tag]` | E4 profile: per-command timings for the same workloads. |
| `e5_git_persist.py` | E5: does `/workspace/.git` (and a nested repo) survive a sandbox stop? |
| `cost.py` | Sums eval-tenant usage for `cfsr-` agents from `/v2/billing`. |

Example:

```sh
cd ~/camelrun-reports/camelfs-vs-render
python3 scripts/e1_mount.py after 1,10,50,100
python3 scripts/e2_semantics.py after
python3 scripts/e4_throughput.py after
python3 scripts/e5_git_persist.py
python3 scripts/cost.py
```

Output goes to `raw/eN-<tag>*.json`, for example `raw/e1-after-N100-same.json` and `raw/e2-after.json`. The Dec 9 baseline files use the tag `before`. `e5_git_persist.py` writes `raw/e5-git-persist.json`.

The whole Dec 9 run used about $0.06 of eval-tenant usage (`cost.py`: $0.0642 over 244 entries).
