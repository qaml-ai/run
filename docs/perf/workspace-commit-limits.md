# Workspace commit: known throughput limits (2026-12-05)

These are platform limits that every change to the workspace commit path runs into. They were measured on the
pilot while fixing large-workspace data loss (#1613, #1617) and forks (#1620). They are recorded here so that the
next optimization starts from them.

## 1. About 6 MB/s of new file bytes, whichever path the bytes take

A command's new files reach R2 in one of two ways:
- **Direct put:** the lineage Durable Object writes them to R2 itself. Files up to 1 MiB that travel inside the delta
  chunk go this way.
- **Gateway upload:** the daemon PUTs them through the container's outbound interception to the container DO's
  gateway, which verifies them and stores them (#1607).

Either way, a byte-heavy delta moves at about **6 MB/s**:

| 12k mix: 12,000 files, 1,000 × 300 KB, 50 × 2 MB, about 400 MB of random data | commit (`vmCommitMs`) |
|---|---|
| main: 300 KB files as direct puts from the lineage DO | 73 s (`largePutMs` 67 s) |
| every file over 256 KiB as a gateway upload, one ticket, daemon call and R2 head each (#1620, reverted) | 93 s |
| every file over 256 KiB in one batched upload round per chunk (#1621, closed) | 74.7 s (`blobCopyMs` 66 s) |

What these runs show:
- Cutting the number of requests (#1621: 3 per chunk instead of 3 per file) does not speed up a byte-bound commit.
- The pip venv case (about 105 MB, 3,723 files) commits in about 5.4–7.8 s on both paths.
- Ways forward:
  - **Less data:** keep caches and bytecode out of the workspace (#1570, #1571, the `PYTHONPYCACHEPREFIX` change).
  - **A faster ingress path** from the container to R2. That is new design work, not a tuning knob.

## 2. Six R2 requests in flight per invocation

Cloudflare Workers allow "up to six connections simultaneously waiting for response headers" per invocation. R2
`get`, `put` and `head` all count; a seventh waits in a queue. A Durable Object's alarm or RPC is an invocation of
its own.

Consequences:
- A lineage DO's own R2 traffic (outbox flush, direct puts, heads) tops out at about **25–40 small objects/s**.
  Raising its concurrency above six only adds to the queue.
- A fork of 25k files that had not reached R2 yet waited more than 15 minutes for the outbox to flush. #1620 removed
  that wait: the fork now hands the unflushed objects to the new lineage over DO RPC (which is not limited to six),
  and the fork answered in 11.4 s on the pilot.
- **To go faster, spread work across invocations or move it off R2.** Do not raise concurrency within one invocation.

## 3. Subrequests per invocation

An invocation that made about 25k R2 puts failed with "Too many API requests by single Worker invocation". This was
a fork that flushed a whole outbox before #1613.

Since #1613, each invocation's work is bounded:
- **Outbox flush:** at most 500 objects per call; the alarm continues with the rest.
- **Checkpoint:** batches of at most 800 storage requests and 48 chunks, at most 4 batches per invocation. A larger
  delta is committed by the next command or by the stop, which keeps the VM running until everything is committed.
- **Fork:** never flushes more than a small outbox itself.

Any new per-object loop in the lineage DO needs the same kind of bound.
