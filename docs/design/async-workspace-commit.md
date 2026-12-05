# Asynchronous workspace commit (design, not built)

Status: proposal for a decision (2026-12-05). Nothing here is built. It follows
`docs/perf/sandbox-profile-2026-12-05.md` (bottleneck 1, fix a). Three changes make the commit itself cheaper and
ship separately: the stat cache (#1593), Python bytecode outside the workspace (#1594), and the read-ahead and
parallel blob copies (#1597). This document is about not waiting for the commit at all.

## Today

`CamelfsLineageDO.execVm` runs the command, then does all of the following before it answers the tool call:

1. Collects the workspace delta from the daemon. The first chunk comes with `/exec`, then the DO fetches more chunks
   of at most 400 puts and 6 MB each, and reads files over 1 MiB in 5 MiB ranges through `/delta_blob`.
2. Stores the objects: small blobs in `hot_blobs` and `r2_outbox`, large ones in R2.
3. Publishes the commit under the ref lock: a CAS on the ref head and the lease epoch, the tree and commit rows, the
   ref and `vms.head_commit`, and the exec receipt, in one transaction.
4. Acks the delta. The daemon then moves its baseline, and only then does it forget the changes.

The model waits for all four. On `standard-2` the profile measured:

| Case | Command | Commit (blocking) | Share of tool latency |
|---|---|---|---|
| pip venv, 6.1–6.8k files, 163 MB | 11–17 s | 25.8–34.9 s | 60–65% |
| npm, 2.5k files, 43 MB | 6–10 s | 8.3–9.6 s | 45–60% |
| git clone flask | 3–4 s | 2.7–3.8 s | 40–50% |
| `true` after a venv | 0.02 s | 1.4–1.9 s (rescan; #1593 removes it) | about 95% |

The protocol already has the parts an asynchronous commit needs:

- **The daemon is the durable holder until the ack.** A collect never moves the baseline. A commit that never
  completes gets its changes reported again by the next collect.
- **The ref lock and the CAS order writers.** A file-tool write that lands between a collect and its publish
  shows up through `/check_delta` and wins.
- **Acks that are lost are redelivered.** `pending_acks` is flushed before the VM's next command or collect.

## Proposal

The tool result returns as soon as the command has finished and its delta is **sealed**. The commit (steps 2 to
4) runs in the background in the lineage DO, one commit at a time per VM. The next command does not wait for it.
Any operation that reads the repository at that ref does wait for it (the barriers below).

### 1. Seal the delta at the command boundary

A background commit cannot keep collecting from the live upper layer the way it does today, because the next
command is already writing there. A later chunk would mix files from two commands. If the VM were lost between the
two commits, the repository would hold a state that never existed at any command boundary.

So `/exec` with `collect: { seal: true }` makes the daemon do the whole collect locally before it answers. It walks
the upper layer (with the stat cache, only the changed files are read), hashes the changed files, and copies their
bytes into the session's delta store on the container disk. The delta store already does this for files of 1 MiB
or more (`delta_blobs.go`); sealing extends it to every file of the delta. It then returns:

- a `deltaId`,
- the manifest: `(path, mode, objectHash, size)` and the deletes, with no file data,
- the first file bytes inline, as today, so small deltas still need one round trip.

The DO then reads the sealed bytes at its own pace through `/delta_blob`, or through a batched `/delta_objects`
read. That is the same path as today's large files, so a sealed delta is frozen even while the next command
rewrites the same paths.

- **Cost at the boundary:** reading and copying the changed bytes once, from tmpfs to the container disk. For a pip
  venv that is 163 MB. An estimate from the profile's I/O numbers is 1–2 s on `standard-2`, against 26–35 s of
  commit today. That is an estimate and has to be measured.
- **Disk:** a sealed delta stays on disk until its ack. The store keeps at most N unacked sealed deltas per
  session. When it is full, `/exec` seals nothing and answers `deltaDeferred`, and the DO falls back to a
  synchronous commit for that command. That fallback is visible in `camelfs_commit_timing` (`mode: "sync"`) and
  is not silent.

### 2. Background commit queue in the lineage DO

- `execVm` writes the exec receipt (exit code, output, VM time) and a `pending_commits` row
  `(vm_id, exec_id, delta_id, seq, state, attempts, created_at)` in one transaction, and returns. The receipt's
  `commit` is `{ pending: true, deltaId }`.
- A per-VM queue runs the commits in `seq` order: stage the sealed objects, publish under the ref lock (the same
  CAS and `/check_delta` stale-path filtering), ack, then delete the row. When a later sealed delta covers the same
  paths, the newer bytes win, because commits apply in order.
- The DO arms an alarm whenever `pending_commits` is not empty. If the DO restarts (code update, eviction, crash),
  the alarm picks up the queue from SQLite. The daemon still holds the sealed bytes, and staging is idempotent:
  objects are content-addressed, and a CAS failure on publish rebases once, as today.
- Subrequests: each commit runs in its own alarm or request invocation. The 1,000 per-invocation limit then
  applies per commit, not per command chain. This fits the outbox and subrequest work running in parallel on
  `flushOutboxToR2` and the `413 delta_too_large` path. A sealed delta that would exceed the per-commit budget is
  split across invocations by chunk (the manifest makes that possible without asking the daemon again).

### 3. Barriers: what waits for pending commits

| Operation | Waits for | Why |
|---|---|---|
| Next bash command on the same VM | Nothing (it runs at once) | It reads the live workspace, which is already ahead of the repository |
| File-tool read (`read`, `ls`, `grep`, `download`, codemode `fs.read*`) | All pending commits of the holder's ref | These read the repository (`cfs.read` at the branch), so read-your-writes needs the command's files published |
| File-tool write (`write`, `edit`, `delete_file`, …) | All pending commits of the ref | Keeps "later wins" simple. The stale-path check alone would also be correct, but a write ordered after the commit never needs it |
| `repo_checkpoint`, `repo_restore`, `/v2/repos/:id/read`, history, fork (`forkLineage`, agent fork), environment snapshot of the workspace | All pending commits of the ref | Each one names or copies the ref head |
| VM stop (idle reap, lease expiry, explicit stop, holder change, abuse stop) | All pending commits of that VM, then the usual final sync | The VM must not be destroyed while it holds the only copy of a sealed delta. `isVmBusy` counts pending commits |
| Run completion (`wait: true` returns, `run.completed` event) | All pending commits started by the run | A finished run reports `filesChanged` and a repository that matches. This is a product choice; see "Decision" |
| Another holder's lease of the ref | All pending commits of the current holder | Same reason as fork |

A barrier is a promise per ref in the DO's memory, backed by the `pending_commits` rows. After a restart, a barrier
that finds rows waits for the alarm-driven queue. It never reads past it.

### 4. Crash and loss semantics

| Event | Today | With async commit |
|---|---|---|
| Lineage DO restarts during the commit | The exec RPC fails. The command ran, its receipt may be missing, and the next command re-collects | The receipt and the `pending_commits` row are already durable. The alarm resumes the commit from the sealed delta. Nothing is lost and nothing runs twice |
| Commit fails, retryably (R2 5xx, CAS conflict twice, `delta_unknown`) | The tool result carries `commit.error`, and the changes stay in the workspace for the next collect | The queue retries with backoff, up to K attempts. After that the row is marked `failed`, the delta is dropped from the daemon's sealed store (its paths are reported again by the next collect, as an unacked collect is today), and the error is surfaced (§5) |
| Commit fails, permanently (`413 delta_too_large`, a read-only policy denial, `invalid_tree`) | Tool result error | The row is marked `failed`, the error is surfaced, and nothing is published. Same as today, one tool call later |
| VM or container lost before the commit completes | The tool result says "the sandbox was lost … those changes are gone" | **Same loss, wider window.** The model has already been told the command succeeded. The loss covers every command whose sealed delta was not yet published. It is surfaced on the next tool result and as an event (§5) |
| Daemon restarted, the VM is not lost | Unacked deltas are re-collected | Sealed deltas are on disk, but the in-memory index is lost, so `delta_unknown` is returned. The queue falls back to a fresh full collect of the live workspace (two-phase, as today), which still holds every change |

The real cost is the wider loss window. Today a `vm_lost` takes at most the changes of the command that just ran,
and the model hears about it in the same tool result. With async commit, a container that dies 10 s after
`pip install` returned can take the venv with it, after the model has moved on. How long the window lasts is the
residual commit time once #1593, #1594 and #1597 land. Measure that before deciding (see "Gain").

### 5. What the agent and the API see when a background commit fails

- **The next tool result of the same agent** (bash or a file tool) gets a note before its own output, like today's
  `commit.error` note:
  - for a lost VM: `camelfs: the file changes from your earlier command "<first 72 chars>" were lost with the sandbox before they were saved. Check the files you expect and redo what is needed.`
  - for any other failure: `camelfs: the file changes from your earlier command "<…>" were not saved (<code>: <message>); …`
  The note is delivered once (the row is marked `reported`).
- **If the run ends first,** the run-completion barrier (§3) waits for the commit. A failure becomes
  `run.workspaceCommitError` in the run record and a `workspace.commit_failed` event. A non-blocking run-end design
  would instead put the note into the agent's next turn.
- **Events:** `workspace.commit_pending` (deltaId, files, bytes) when a commit is queued, and
  `workspace.committed` or `workspace.commit_failed` when it ends. `GET /v2/agents/:id` exposes
  `workspace.pendingCommits`.
- **Billing:** commit time is not VM time today and stays that way. VM time is the command's duration.

### 6. Version skew

- **New Worker, old daemon:** the daemon ignores `seal`, and its `/exec` answer has no `sealed: true`. The DO commits
  synchronously, as today. The capability is the presence of `sealed` in the answer, plus `daemonProtocol >= N` in
  `/healthz`.
- **Old Worker, new daemon:** an old Worker never asks for `seal`, and the daemon behaves as today.
- **A lineage DO still on old code after a deploy** (deferred code updates): it has no queue and no
  `pending_commits` table, so it never asks for `seal`. A new lineage DO that finds an old container DO proxy keeps
  working, because the transport is unchanged.
- **Rollback:** a new DO that queued commits and is then rolled back would leave `pending_commits` rows that the
  old code ignores. The rollback plan is to drain first: set `CAMELFS_ASYNC_COMMIT=off`, wait for the queues to
  empty, then roll back. Rows that are left are picked up by the final sync of a VM stop, which collects the live
  workspace anyway.

## Gain

From the profile's synchronous commit times, and assuming the model's next step does not hit a barrier:

| Case | Commit today | Left in the tool result (seal cost, estimated) | Gain per command |
|---|---|---|---|
| pip venv | 25.8–34.9 s | 1–2 s | about 24–33 s |
| npm | 8.3–9.6 s | about 0.5 s | about 8–9 s |
| git clone | 2.7–3.8 s | about 0.2 s | about 2.5–3.5 s |
| Small edits (a few files) | 0.1–0.6 s | about 0.05 s | 0.1–0.5 s |

What this means for a whole task depends on the barriers:

- **Install, then run it in bash** (`pip install …`, then `python -c 'import pandas'`): the second command does not
  wait, so the gain is the whole commit, minus CPU contention. On `standard-2` the commit's staging runs in the DO,
  but sealing and the daemon's `/delta_blob` reads share the tenant's one vCPU.
- **Install, then a file-tool read:** the read waits for the commit. The gain is whatever the model's own time
  between the two calls hid: typically 2–10 s per model turn. With the mock model it is zero.
- **A benchmark that ends right after the install:** with a blocking run end, the gain is zero. With a non-blocking
  run end, it is the whole commit. This is the case that decides whether async commit closes the public benchmark
  gap on its own.

The cheaper commit from #1593, #1594 and #1597 lowers both what async commit gains and the loss window it opens.
Re-measure the commit on the pilot with those three deployed before building this. If pip's commit lands under
about 5 s, the async design is mostly about hiding the model's turn time, and its loss window is small.

## Effort and risk

- **Daemon:**
  - sealing (extending `deltaBlobStore` to all files, a manifest answer and a bound on unacked sealed bytes),
  - a batched object read,
  - tests.
  - Medium.
- **Lineage DO:**
  - the `pending_commits` table and queue,
  - alarm resume,
  - barriers on every repository read path and on stop, lease and fork,
  - surfacing the failure note.
  - Medium to large. The barrier list is where bugs hide: every repository read has to go through it.
- **Agent DO and run API:** the run-completion barrier, the note on the next tool result, and the events. Small.
- **Risk:** the wider loss window above, plus a missed barrier giving a stale read. That stale read would not be
  silent corruption: the commit still lands, but a read can miss a file the model just made.

## Decision needed

1. Build async commit at all, or stop after #1593, #1594 and #1597 plus a faster transport (direct R2 puts, or
   binary chunks)?
2. If yes, does a run's completion wait for its pending commits? Waiting is safer and keeps the API simple, but it
   gives up the gain on single-command benchmarks. Not waiting gets the whole gain and widens the loss window past
   the end of the run.
