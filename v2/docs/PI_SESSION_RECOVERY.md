# V2-L98 — Recovery after a Pi session failure

On December 24, 2026, a run failed after 34 tool calls. Three later runs
failed in 0.68–2.08 seconds with no model or tool work. A second agent
reported the same Pi error on December 20. The available Worker events
confirm the failure times. They do not contain the first exception or a
trace showing the failing statement. The two incidents could have different
initial causes.

## Why reopening could fail repeatedly

1. Pi 1.10.0 saves the first failure and **starts closing immediately**.
   `dist/session/session.js:302–315,505–566,643–646` runs close listeners
   synchronously. `closed` resolves after cleanup. A failed session skips the
   normal task rewrite at close (`session.js:585–593`). Submission waiters
   receive `SessionFailed` with the original cause
   (`dist/harness/submissions.js:29–32`, `dist/harness/util.js:59–62`).
2. At camelRun base `7a745da4b`, `v2/worker/src/pi/harness-host.ts:272–297,342–359`
   normally cleared both cached references on close. A separate race could
   publish a closed handle if close ran during the final alarm rearm. The
   failed handle alone cannot explain the same failure after an eviction.
3. The submission or turn failure marked the camelRun run failed
   (`pi/engine-runs.ts:441–479`, `pi/engine-run-tracker.ts:1092–1102`).
   The failed session could no longer end its generation. Its last committed
   Pi task, placed submission, and any queued follow-ups survived. On open,
   `dist/harness/scheduler.js:245–277,382–397` scans live tasks and makes
   running ones pending again. The host resumed them immediately. The same
   failing write could recur before a new user turn reached the model.
   While busy, Pi queues a `followUp` (`dist/harness/submissions.js:190–244`).
   The engine uses `afterFailedRun: "keep"` and a restart limit of 25
   (`pi/agent-engine.ts:183–184,205–206`).
4. `pi:active` survives an interrupted turn. Every open that finds it armed
   counts toward the three-strike breaker, even in the same isolate. Strikes
   expire after 15 minutes. Settlement clears the count. Default history
   indexing calls `ensureStarted` and can cause the first immediate reopen
   (`pi/engine-run-tracker.ts:1169`, `pi/engine-history.ts:26–29,55–58`,
   `pi/engine-models.ts:26–31`). The alarm fires on 30-second boundaries.
   This explains how the following sequence can occur, in UTC.

   | Turn failure | Possible next two ticks | Observed breaker log |
   | --- | --- | --- |
   | 20:19:33 | 20:20:00, 20:20:30 | 20:20:30 |
   | 20:20:57 | 20:21:00, 20:21:30 | 20:21:30 |
   | 20:22:14 | 20:22:30, 20:23:00 | 20:23:00 |

   The breaker log lacks an agent ID. These times support this sequence
   without proving the identity of every wake or any out-of-memory kill.
   Sealing cancels Pi alarms. A new user run already clears both strike and
   seal keys (`agent/runs.ts:1634–1640`, `pi/harness-host.ts:213–251`).
   Clearing those keys alone leaves the old task intact.
5. A periodic job can run 250 ms after settlement and clear an active run
   ID whose row is already terminal (`agent/maintenance.ts:216–231,715–720`,
   `agent/runs.ts:1498–1508`). This repairs the outer queue pointer only.

## What produces SessionFailed

Pi paths below are relative to `v2/node_modules/@earendil-works/pi-durable/dist/`.
The installed source maps point to `src/session/session.ts:445–457` for
failure, `src/session/writer.ts:234,289–313` for publication failures and
`src/harness/scheduler.ts:1110,1965,2557` for scheduler failures.
`errors.js:42–47` wraps the first error. Jobs already in flight, later
operations, watches and submission waiters can all see that one failure.
The initiating operation may receive the raw error.

| Origin | Conditions |
| --- | --- |
| `session/session.js:1598–1616,1688–1716` | Storage reads and ID allocation throw or reject, including backend SQL and decode errors. A cancelled read or a read rejected with `StorageRequestError` only fails that call. |
| `session/writer.js:100–118,147–155,171–225,244–256` | Commit rejection, refusal, missing receipt, failure to adopt committed or held state, read cache update, internal commit listener failure, or unexpected writer error. Some writes can already be durable. |
| `session/session.js:535–552` | A backend close error also marks the session failed if there is no earlier cause. |
| `harness/scheduler.js:898,1612–1615,1758–1769,1838,2262,2351` | Exceptions escaping scheduler reconciliation, reservation or internal step commits. This includes a registry snapshot throwing during reservation or a progress check. A normal task exception is handled as a task fault. |

The initial registry snapshot is taken before a session exists
(`harness/harness.js:417–438`). The stock reader returns its current snapshot
(`harness/registry.js:50–52`). The blocked-task and wake probes catch
snapshot errors (`harness/scheduler.js:301–311,361–368`). Pi's own
`followCommits` must keep memory in
sync. A public `observeCommits` listener such as camelRun's tool tracker
(`pi/engine-run-tracker.ts:492–509`) is guarded, detached and reported on
throw (`session/session.js:615–637`). A throwing `onWake` is reported as
a host error (`harness/scheduler.js:1651–1666`).

## Reproduced SQLite trigger

Pi uses `storage/sqlite/cloudflare.js:8–9` and
`@earendil-works/chord/dist/sqlite/cloudflare.js:127–136`. A rejected DO
transaction rolls back. Pi sends receipts after commit
(`storage/sqlite/storage.js:99–132`). Statement batching limits the number
of parameters but cannot split one serialized task record
(`storage/sqlite/statements.js:25–68`, `storage/sqlite/commit.js:300–309`).

In workerd, a nested codemode call with a 4,300,000-character ASCII argument
produced a 4,300,341-byte task record. Pi kept the input and copied the
arguments into the execution checkpoint in that same record
(`harness/tool.js:109–117,269–281,1051–1104`). SQLite rejected the
8,600,410-byte record with `SQLITE_TOOBIG`. Cloudflare lists an
[8 MB row or value limit](https://developers.cloudflare.com/durable-objects/platform/limits/).
The next open attempted the same write. This is a reproducible trigger for the incident pattern.
The production events cannot identify the original payload.

## V2-L99 — Large codemode fetch responses

Two production failures followed short scripts calling `fetch()` and
`res.json()` on roughly 4.7 MB of JSON. In workerd, a 4,700,000-byte ASCII
fixture reproduced the session error. All 12 `__get` and `__next` page
deltas succeeded. Then `Blob.text()` sent the whole body back to `__decode`.
Pi 1.10.0 appended both the base64 argument and the returned text in one
journal entry (`dist/codemode/codemode.js:610–622,773–790`). The insert into
`pi_document_revisions` failed with `SQLITE_TOOBIG` on its 10,966,805-byte
`content` delta, before the script returned. The next prompt succeeded under
V2-L98. The production events alone cannot confirm the failing statement.

New scripts decode the downloaded bytes inside QuickJS. Only the original
pages cross the bridge. On resume the guest repeats any previously journaled
`__decode` calls so Pi can replay their answers in order. The 15 MiB fetch
limit is unchanged. The decoded text and parsed objects still have to fit
the script's 32 MiB heap.

## Recovery and diagnostics

- `pi/harness-host.ts:308–383` waits for the previous close, defers wake
  handling until recovery, closes timed-out attempts and checks ownership
  after the final await. A failed submission never retries a possibly
  committed write. `pi/engine-runs.ts:458–481` records failure before
  awaiting watcher or slot cleanup.
- `pi/session-recovery.ts:28–65` matches open root submissions to their
  camelRun owner, including batched steers. It withdraws failed queued
  inputs. Only when every input belongs to a failed owner does it abort
  the generation and wait for Pi's own tool and generation cleanup
  (`harness/tool.js:185–219`, `harness/generation.js:305–334`,
  `harness/live.js:84–114`). A still-running follow-up can continue from
  the existing queue without a duplicate user entry. When an abort opens
  Pi after eviction, `pi/engine-runs.ts:901–909` marks the tracker aborted
  before recovery so the queued prompt stays out of history. No direct Pi
  state edits, history reset or migration are needed.
- `pi/codemode-extension.ts:67–70,697–710` checks the UTF-8 JSON size
  before admitting a new nested call. Two copies of 4,000,000 bytes leave
  room for metadata within the workerd row limit. An oversized call
  returns a catchable error. Existing replay identities remain intact.
- Previously the run tracker saved the wrapper message and
  `agent/runs.ts:1367–1373` logged the error code and IDs. The engine did
  not install Pi's report hook. `pi/agent-engine.ts:148–152` now handles
  `storage_failed` at the source. Search logs for `pi_storage_failed`
  and the agent ID. The event includes the run ID when available and a
  bounded, redacted name, message and stack. It omits arbitrary error fields.
  Worker log sampling remains at 10% (`v2/worker/wrangler.production.jsonc:251–261`).

Recovery requires readable Pi metadata and the ability to commit cleanup.
If the storage backend remains unavailable, the schema cannot be read, or
an abort itself cannot be persisted, use the underlying diagnostic before
attempting any repair. Do not clear the conversation to lift the breaker.
