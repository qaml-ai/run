import { DurableObject } from "cloudflare:workers";
import { getTenantStub, isMissingRpcMethod } from "../tenant-rpc.ts";
import { abuseMeteredBucket } from "../abuse-storage.ts";
import { isSuspensionEnforced, suspensionError } from "../abuse-controls.ts";
import { randomId } from "../crypto.ts";
import { recordCamelRunAnalytics } from "../analytics.ts";
import { recordCriticalSignal } from "../critical-signal.ts";
import { activationOf, newActivation, type Activation } from "../lib/isolate-first.ts";
import { BINDING_PENDING_CODE, isBindingPending, lineageBindingPending, refuseBindingPending } from "./transfer-window.ts";
import { ApiError, extractApiError, type Env, type RpcStub } from "../types.ts";
import type {
  CamelFsCommitInfo,
  CamelFsGrepResponse,
  CamelFsLsResponse,
  CamelFsReadResponse,
  CamelFsRefInfo,
  CamelFsVmExecRequest,
  CamelFsVmExecResult,
  CamelFsVmInfo,
  CamelFsWriteRequest,
  CamelFsWriteResponse,
} from "../camelfs.ts";
import {
  BINARY_DELTA_CONTENT_TYPE,
  callContainerDaemon,
  callContainerDaemonBytes,
  destroyContainerInstance,
  EXEC_CALL_GRACE_MS,
  LIMITED_EGRESS_SHELL_ENV,
  prestartContainer,
  PROXY_MAX_TIMEOUT_MS,
  type VmEnvironment,
} from "./container-do.ts";
import { reportEnvironmentRestoreFailed } from "./environments.ts";
import { parseDeltaChunk, type ContainerDeltaResponse, type SkippedFile } from "./delta-wire.ts";
import { startHedged } from "./boot-retry.ts";
import { normalizeNetworkPolicy, type NetworkPolicy } from "../lib/network-policy.ts";
import { egressSecretsShellEnv, githubTokenAliasEnv, normalizeEgressSecrets, vmEgressKey, type EgressSecretBinding } from "../lib/egress-secrets.ts";
import { assertSandboxPolicyConfirmed } from "../lib/sandbox-policy.ts";
import { sandboxServicesKey, type SandboxService } from "../lib/sandbox-env.ts";
import { effectiveVmSize, isVmSize, VM_SIZES, vmSizeKey, type VmSize } from "../lib/vm-size.ts";
import { clampVmIdleTimeoutS, VM_IDLE_TIMEOUT_HARD_MAX_S } from "../lib/vm-idle.ts";
import { logEvent, singleFlight, withTimeout } from "../lib/reliable.ts";
import {
  boundRepoEventActor,
  buildRepoCheckpointEventId,
  buildRepoRestoredEventId,
  inferRepoEventSource,
  REPO_CHECKPOINT_COALESCE_MAX_WAIT_MS,
  REPO_CHECKPOINT_COALESCE_MS,
  REPO_EVENT_ALARM_MIN_RETRY_MS,
  REPO_EVENT_CHECKPOINT,
  REPO_EVENT_DELETE_FLUSH_TIMEOUT_MS,
  REPO_EVENT_HANDOFF_MAX_ATTEMPTS,
  REPO_EVENT_MISSING_METHOD_MAX_AGE_MS,
  REPO_EVENT_MISSING_METHOD_RETRY_MS,
  REPO_EVENT_RESTORED,
  REPO_EVENTS_NO_SUBSCRIBER_TTL_MS,
  repoEventHandoffBackoffMs,
  type EmitRepoEventsResult,
  type RepoCheckpointEventData,
  type RepoEventSource,
  type RepoFileChangeCounts,
  type RepoRestoredEventData,
  type SealedRepoEvent,
} from "./repo-events.ts";
import { GC_REGISTER_MAX, gcControl, gcIndexNamespace, registerObjects, type GcItem } from "./object-index.ts";
import {
  accessFromKey,
  deniedWritePath,
  isRestricted,
  normalizeWorkspaceAccess,
  workspaceAccessKey,
  workspaceReadOnlyError,
  type WorkspaceAccess,
} from "../lib/workspace-access.ts";
import {
  base64ToBytes,
  buildReadResponse,
  READ_MANY_MAX_PATHS,
  bytesToBase64,
  isBinary,
  DEFAULT_FILE_MODE,
  DEFAULT_REF,
  encodeCommitBytes,
  encodeTreeBytes,
  encodeVmId,
  exactWorkspacePath,
  filterListEntries,
  getCommit,
  getObject,
  getTree,
  grepTextLines,
  hashObject,
  normalizeRelPath,
  objectKey,
  putObjectPrehashed,
  putObjectsParallel,
  VERIFIED_BLOB_PART_BYTES,
  type CommitObject,
  type GrepMatch,
  type ObjectKind,
  type TreeEntry,
} from "./objects.ts";

interface LineageRow {
  lineage: string;
  tenant_id: string;
  default_ref: string;
  created_at: number;
}

interface RefRow {
  name: string;
  commit_hash: string;
  tree_hash: string;
  updated_at: number;
  lease_holder: string | null;
  lease_epoch: number;
  lease_expires_at: number;
}

interface VmRow {
  vm_id: string;
  ref: string;
  holder: string;
  lease_epoch: number;
  state: "running" | "stopped" | "lost";
  head_commit: string;
  vcpus: number;
  memory_mib: number;
  idle_timeout_s: number;
  /** The idle timeout once a command has run (0: before the column); see BootVmInput.activeIdleTimeoutS. */
  active_idle_timeout_s?: number;
  created_at: number;
  last_active_at: number;
  lease_expires_at: number;
  total_duration_ms: number;
  billed_ms: number;
  sync_failures: number;
  /** Once requested, every reaper/recovery path must preserve the suspended VM's dirty data. */
  abuse_stop_requested: number;
  /** Until when a dispatched command keeps this VM busy (0 = idle); durable, unlike activeExecs. */
  busy_until: number;
  /** `vmEgressKey` of the policy and vault variables the VM was booted under ("" unrestricted, none). */
  network_key: string;
  env_key?: string;
  /** The instance type the VM's container started at, always named ("": a VM booted before sizes). */
  size_key?: string;
  /** `sandboxServicesKey` of the background services the VM's daemon runs ("" none). */
  services_key?: string;
  /** `workspaceAccessKey` of the read-only policy the VM was mounted under ("" writable). */
  access_key: string;
  /** 1 when the VM was mounted and confirmed in root-in-userns mode (0 for pre-Phase-2 non-root VMs or local dev daemons). */
  root_users?: number;
}

const stripLegacyRootUsersPrefix = (key: string): string => (key.startsWith("ru;") ? key.slice(3) : key);
const isVmRootUsers = (vm: Pick<VmRow, "root_users" | "access_key">): boolean =>
  vm.root_users === 1 || (vm.access_key ?? "").startsWith("ru;");


/** Tree edits staged from collected delta chunks; blobs are already durable when these exist. */
type TreeUpdate = { path: string; entry: TreeEntry | null };

interface StagedWorkspaceDelta {
  updates: TreeUpdate[];
  deltaIds: string[];
  chunks: number;
  twoPhase: boolean;
  /** Where the checkpoint's time went (logged as `camelfs_commit_timing`). */
  timing: CommitTiming;
  /**
   * The collect stopped before a chunk that would take this batch past MAX_DIRECT_R2_PUTS_PER_COMMIT storage requests.
   * That chunk is never acked, so the daemon reports its paths again on the next collect.
   */
  more?: boolean;
  /** Files the daemon left out as over its per-file limit (ContainerDeltaResponse.skipped), one entry per path. */
  skipped: SkippedFile[];
}

/**
 * Milliseconds per phase of one checkpoint, and its size. The phases overlap: collects run while chunks stage. The
 * Workers clock moves only across I/O, so CPU-only work (base64 decode, hashing, the SQLite transaction) shows up in
 * the next phase that waits on I/O, not as its own: `decodeHashMs` and `hotWriteMs` read 0 in production.
 */
type CommitTiming = {
  /** The daemon's collects (walk, read, hash) and encodings, all chunks, the one returned by /exec included. */
  daemonCollectMs: number;
  daemonEncodeMs: number;
  /** Time spent waiting for a chunk the daemon had not answered yet (not overlapped with staging). */
  collectWaitMs: number;
  decodeHashMs: number;
  admitMs: number;
  largePutMs: number;
  blobCopyMs: number;
  hotWriteMs: number;
  /** Blobs the daemon sent straight to R2 (the rest went through /delta_blob). */
  blobUploads: number;
  /** Parts of those uploads the daemon sent concurrently (0: each went as one stream). */
  blobParts: number;
  files: number;
  bytes: number;
  blobs: number;
  blobBytes: number;
};

/** One exec's checkpoint: CommitTiming plus the steps around it, from the exec's return (CamelFsVmExecResult.commit). */
export type ExecCommitTiming = CommitTiming & {
  chunks: number;
  /** From /exec's answer to the first chunk staging (head lookup). */
  gapMs: number;
  stageMs: number;
  publishMs: number;
  /** From /exec's answer to the commit's end, the ack excluded. */
  totalMs?: number;
};

function newCommitTiming(): CommitTiming {
  return { daemonCollectMs: 0, daemonEncodeMs: 0, collectWaitMs: 0, decodeHashMs: 0, admitMs: 0, largePutMs: 0, blobCopyMs: 0, hotWriteMs: 0, blobUploads: 0, blobParts: 0, files: 0, bytes: 0, blobs: 0, blobBytes: 0 };
}

/** Runs fn over items with at most `limit` in flight; the first failure rejects once all started calls settled. */
async function forEachLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const failures: unknown[] = [];
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (failures.length === 0 && next < items.length) {
      const item = items[next++]!;
      try {
        await fn(item);
      } catch (err) {
        failures.push(err);
      }
    }
  }));
  if (failures.length > 0) throw failures[0];
}

/** Storage requests (R2 puts and daemon range reads) staging `chunk` takes at most (stageDeltaChunk). */
function chunkStorageRequests(chunk: ContainerDeltaResponse): number {
  let n = 0;
  for (const put of chunk.puts ?? []) {
    if (put.blob) {
      const ranges = Math.max(1, Math.ceil(put.blob.size / DELTA_BLOB_RANGE_BYTES));
      n += Math.max(3, ranges === 1 ? 2 : 2 * ranges + 2); // as stageDeltaChunk counts it (an upload is three)
    } else if ((put.data?.byteLength ?? (put.base64 ? Math.floor((put.base64.length * 3) / 4) : 0)) > HOT_BLOB_MAX_BYTES) {
      n += 1;
    }
  }
  return n;
}

export interface CamelFsVmRow {
  vmId: string;
  ref: string;
  holder: string;
  state: VmRow["state"];
  headCommit: string;
  createdAt: number;
  lastActiveAt: number;
  leaseExpiresAt: number;
  idleTimeoutS: number;
  syncFailures: number;
  execInFlight: boolean;
  busyUntil: number;
  /** VM time charged for the commands this VM ran. */
  billedMs: number;
  /** The instance type its container started at ("": a VM booted before sizes). */
  sizeKey: string;
  /** Idle seconds after a command (the agent's `sandbox.idleTimeoutSeconds` or the account's default; 0: before the column). */
  activeIdleTimeoutS: number;
}

interface ContainerExecResponse {
  exitCode: number;
  stdout: string;
  stderr: string;
  cwd: string;
  timedOut: boolean;
  /** Present from daemons that bound their streams; older images send the raw text, bounded here. */
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  stdoutBytes?: number;
  stderrBytes?: number;
  /** The first delta chunk after the command, when the exec asked for it (`collect`). */
  delta?: ContainerDeltaResponse;
  /** Why `delta` is missing: the collect failed (what /collect_delta would have answered). */
  deltaError?: { status?: number; code?: string; message?: string };
  /** The command's output left no room for the first chunk in this response: collect it with /collect_delta. */
  deltaDeferred?: boolean;
}

interface WorkspaceFileOp {
  kind: "put" | "delete" | "move";
  path: string;
  from?: string;
  mode?: number;
  base64?: string;
  /** A put of an uploaded blob: the daemon fetches these bytes itself (`/apply_blob_ops`), they never ride the call. */
  blob?: string;
  size?: number;
}

export interface BootVmInput {
  lineage: string;
  ref?: string;
  holder?: string;
  vcpus?: number;
  memoryMiB?: number;
  idleTimeoutS?: number;
  /**
   * The idle timeout once a command has run on the VM (absent: `idleTimeoutS`). A prewarmed VM idles out quickly while
   * nothing uses it; its first command raises its timeout to this one. Timeouts only grow while a VM runs.
   */
  activeIdleTimeoutS?: number;
  /**
   * The agent's own idle window (`sandbox.idleTimeoutSeconds`, lib/vm-idle.ts), which replaces the deployment's
   * default for the account (activeIdleTimeoutFor). Clamped to the bounds for the VM's size.
   */
  requestedIdleTimeoutS?: number;
  leaseS?: number;
  env?: Record<string, string>;
  /** Egress limits for the VM's container (absent: unrestricted). A running VM under another policy is replaced. */
  network?: NetworkPolicy;
  /** Read-only workspace or paths, enforced by the container's mounts. A running VM under another policy is replaced. */
  access?: WorkspaceAccess;
  /** The ready environment the VM boots from (its snapshot); absent: the bare image. Another environment is replaced. */
  environment?: VmEnvironment;
  /** The instance type its container starts at (lib/vm-size.ts); absent: the deployment's default. Another is replaced. */
  size?: VmSize;
  /**
   * Vault environment variables (`lib/egress-secrets.ts`): each placeholder is in the VM's shell environment, and its
   * container's egress gateway substitutes the secrets. Part of the VM's network key: other bindings are replaced.
   */
  egressSecrets?: EgressSecretBinding[];
  /**
   * Background services the daemon starts after the mount (`sandbox.services`), and their `sandboxServicesKey`. A
   * running VM with other services is replaced; a daemon that does not echo the key is refused.
   */
  services?: SandboxService[];
  servicesKey?: string;
}

const encoder = new TextEncoder();
const HOT_BLOB_MAX_BYTES = 256 * 1024;
// A file read answers in one RPC, whose serialized value Workers caps at 32 MiB: a file over 32 MiB can never be
// answered whole (as text it is at least that many bytes, as base64 4/3 of them), so it is read in ranges
// (readLargeRange) instead of loaded whole into this object. Up to 32 MiB a whole read is tried as before (a text
// file of 24-32 MiB fits as a one-byte string). Each range is at most 8 MiB (VERIFIED_BLOB_PART_BYTES, one chunk of
// the ranged-read index), answered as base64: 10.7 MiB, well under the cap.
const READ_WHOLE_MAX_BYTES = 32 * 1024 * 1024;
const READ_RANGE_MAX_BYTES = 8 * 1024 * 1024;
// Uploaded-file bytes one write may send into a running sandbox: camelfsd holds each one in memory on the way into its
// writable layer (camelfsd MaxDeltaFileBytes). See writeOnRef.
const LIVE_BLOB_WRITE_MAX_BYTES = 512 * 1024 * 1024;

// One collected delta chunk: bounds the JSON the daemon returns (its wire size: base64, paths, framing; /exec counts
// the command's output in it too) and this isolate holds at once. One entry past it can still arrive (the first always
// fits), at most DELTA_BLOB_MIN_BYTES of base64, so the response stays under the 8 MiB read bound
// (EXEC_OUTPUT_LIMITS.daemonResponseBytes). An older daemon reads maxBytes as raw bytes and ignores the blob options.
const DELTA_CHUNK_MAX_BYTES = 6 * 1024 * 1024;
// 1000, not 400: each chunk costs a daemon round trip, a tenant admission call and a transaction, and 10,000 small
// files were 25 chunks (1.4 s of checkpoint on prod, 2026-12-09). A chunk of small files stays bounded by maxBytes.
const DELTA_CHUNK_MAX_PUTS = 1000;
// Files of at least this size travel apart from the chunk: the daemon keeps their bytes and they are read in
// DELTA_BLOB_RANGE_BYTES ranges (base64 under the read bound; also R2's multipart part size, at least 5 MiB). Not lower:
// on the pilot (2026-12-05) sending 934 files of 300 KB through gateway uploads (each a ticket, a daemon call and a head
// from here) took 84 s, against 67 s as direct puts.
const DELTA_BLOB_MIN_BYTES = 1024 * 1024;
const DELTA_CHUNK_MAX_BLOB_BYTES = 64 * 1024 * 1024;
const DELTA_BLOB_RANGE_BYTES = 5 * 1024 * 1024;
// Daemon-held blobs sent to R2 at once. An upload holds nothing here; a copy through /delta_blob (the fallback) holds
// one range (5 MiB, and its base64 on the way in), beside the chunk being staged and the one collected ahead: three
// keeps the isolate well under its 128 MB.
const DELTA_BLOB_COPIES = 3;
// One stored piece of a receipt's stream: 256 Ki UTF-16 units are at most 768 KiB of UTF-8.
const RECEIPT_OUTPUT_PART_CHARS = 256 * 1024;
const DELTA_COLLECT_OPTIONS = {
  maxBytes: DELTA_CHUNK_MAX_BYTES,
  maxPuts: DELTA_CHUNK_MAX_PUTS,
  blobMinBytes: DELTA_BLOB_MIN_BYTES,
  maxBlobBytes: DELTA_CHUNK_MAX_BLOB_BYTES,
};
// Blobs above HOT_BLOB_MAX_BYTES go straight to R2 (one subrequest each); everything else rides the
// SQLite outbox. One checkpoint batch makes at most this many storage requests (collectWorkspaceDelta ends the batch
// before a chunk that would pass it; checkpointWorkspace commits the rest in later batches).
const MAX_DIRECT_R2_PUTS_PER_COMMIT = 800;
// A running command keeps its VM alive for its own timeout plus this grace before any reaper may act.
const EXEC_LEASE_GRACE_MS = 120_000;
// Longest command the Worker can wait for: the container call bound minus its marshalling grace.
export const MAX_EXEC_TIMEOUT_S = Math.floor((PROXY_MAX_TIMEOUT_MS - EXEC_CALL_GRACE_MS) / 1000);
// A stop whose final workspace sync fails keeps the VM (and its uncommitted files) and retries from
// the alarm after this delay, up to STOP_SYNC_MAX_FAILURES times before the VM is stopped anyway.
const STOP_SYNC_RETRY_MS = 60_000;
const STOP_SYNC_MAX_FAILURES = 5;
// A failed async outbox flush retries from the alarm after this delay.
const OUTBOX_RETRY_MS = 5_000;
// Discarded hedged VM boots: durably queued in `pending_vm_destroys` so an eviction or transient
// destroy error never orphans a container that was never inserted into `vms`.
const PENDING_DESTROY_RETRY_BASE_MS = 5_000;
const PENDING_DESTROY_RETRY_MAX_MS = 60_000;
const PENDING_DESTROY_MAX_ATTEMPTS = 12;
// Matches CamelfsContainerDO's CONTAINER_ORPHAN_IDLE_MS (10 min): past this, the container's own orphan alarm owns it.
const PENDING_DESTROY_MAX_AGE_MS = 10 * 60_000;
const PENDING_DESTROY_BATCH_LIMIT = 32;
// Most outbox objects (one R2 put each) one flush writes; the rest wait for the next invocation (the alarm, armed at
// once). An invocation's subrequests are bounded: flushing a whole large workspace in one call (25k files on the pilot,
// 2026-12-05) failed with "Too many API requests by single Worker invocation", and a fork that flushed first failed
// after 220 s.
// With CHECKPOINT_MAX_BATCHES_PER_CALL batches of at most MAX_DIRECT_R2_PUTS_PER_COMMIT each (and a flush after
// each), one invocation stays near 5,200 storage requests, under the platform's 10,000 subrequests.
const OUTBOX_FLUSH_MAX_PER_CALL = 500;
// A fork flushes an outbox this small itself; a larger one is handed to the new lineage (handPendingObjectsTo), in
// pages of at most FORK_IMPORT_MAX_ROWS objects and FORK_IMPORT_MAX_BYTES (an RPC carries up to 32 MiB).
const FORK_FLUSH_INLINE_MAX = 100;
// kv: the lineage this one was forked from and whether its object handover is still open (importPendingObjects).
const FORK_PARENT_KEY = "fork_parent";
// kv: `"off"` for internal lineages (memory stores, dreams, staged files, swarm scratch forks) so repo events stay suppressed.
const REPO_EVENTS_MODE_KEY = "repo_events";
// kv: epoch ms until which source-side repo.checkpoint / repo.restored emission is muted per type.
const REPO_EVENTS_OFF_CHECKPOINT_KEY = "repo_events_off_until:checkpoint";
const REPO_EVENTS_OFF_RESTORED_KEY = "repo_events_off_until:restored";
// kv: epoch ms until which TenantDO repo-event handoffs are deferred lineage-wide after missing_rpc_method.
const REPO_EVENTS_HANDOFF_BLOCKED_UNTIL_KEY = "repo_events_handoff_blocked_until";
// kv: this lineage told the object index's control instance which tenant it belongs to (a purge finds it there).
const GC_LINEAGE_NOTED_KEY = "gc_lineage_noted";
// kv: the object index backfill of this lineage (gcBackfillStep): its phase and cursor.
const GC_BACKFILL_KEY = "gc_backfill";
// A backfill step reads at most this many commits, and stops early past GC_BACKFILL_TREE_BYTES of tree JSON.
const GC_BACKFILL_COMMITS_PER_STEP = 32;
const GC_BACKFILL_TREE_BYTES = 16 * 1024 * 1024;
const FORK_IMPORT_MAX_ROWS = 2000;
const FORK_IMPORT_MAX_BYTES = 8 * 1024 * 1024;
// Probe size for reachable-hash lookups against r2_outbox via json_each(?): keeps each probe's JSON
// argument and SQLite result batch small, well under Cloudflare DO SQLite's limits.
const FORK_IMPORT_HASH_CHUNK = 500;

interface ForkParentMeta {
  lineage: string;
  tenantId: string;
  open: boolean;
  shallow?: boolean;
  sourceCommit?: string;
  initialCommit?: string;
  initialTree?: string;
  initialRef?: string;
}
// Checkpoint batches (each at most MAX_DIRECT_R2_PUTS_PER_COMMIT storage requests) one invocation commits. A larger
// delta is committed in several commits; what is left after this many stays in the workspace for the next command or,
// for a stop, the next alarm (the VM keeps running until it is all committed).
const CHECKPOINT_MAX_BATCHES_PER_CALL = 4;
// Collected chunks one checkpoint batch stages: the daemon keeps at most 64 collected chunks unacked
// (camelfsd maxPendingDeltas) and forgets the oldest beyond that, which would fail the batch's commit (delta_unknown).
const CHECKPOINT_MAX_CHUNKS_PER_BATCH = 48;
// kv: the files a holder's VM stopped with that were over the daemon's per-file limit (never committed), reported on
// that holder's next command (CamelFsVmExecResult.commit.lostOnStop) and then cleared.
const LOST_ON_STOP_KEY_PREFIX = "lost_on_stop:";
// A stop whose final sync committed part of a large delta continues from the alarm after this delay.
const STOP_SYNC_CONTINUE_MS = 1_000;

// Storage maintenance. Everything in hot_blobs, meta_objects and exec_receipts is a cache or a
// receipt reconstructible from (or no longer needed after) R2, so the DO SQLite file must never
// reach the 10 GB cap: a busy repo commits a whole tree JSON per write_file and a blob per
// changed file. Budgets are per lineage; rows still pending in r2_outbox are never pruned.
const HOT_BLOBS_BUDGET_BYTES = 1024 * 1024 * 1024;
const META_OBJECTS_BUDGET_BYTES = 512 * 1024 * 1024;
const EXEC_RECEIPTS_TTL_MS = 24 * 60 * 60_000;
const VM_ROWS_TTL_MS = 7 * 24 * 60 * 60_000;
const MAINTENANCE_INTERVAL_MS = 15 * 60_000;
// Below this file size no byte sums are computed at all (the common small lineage).
const MAINTENANCE_SUM_MIN_BYTES = 256 * 1024 * 1024;
const MAINTENANCE_MAX_DELETES_PER_RUN = 5_000;
const STORAGE_WARN_BYTES = 5 * 1024 * 1024 * 1024;
const STORAGE_ERROR_BYTES = 8 * 1024 * 1024 * 1024;
const META_SIZE_BACKFILL_KEY = "camelfs:metaSizeBackfilled";
const META_SIZE_BACKFILL_BATCH = 500;
const LAST_MAINTENANCE_KEY = "camelfs:lastMaintenanceAt";

// Parsed trees kept on the DO instance. Trees are content-addressed and immutable, so a cached
// parse is always correct; the bound keeps a few recent trees (the ref head and the one before it
// absorb nearly every read/ls/grep) instead of parsing the whole tree JSON per call.
const TREE_CACHE_MAX_TREES = 4;
// Bounded by serialized size, not entry count: a parsed tree costs several times its JSON, and a
// write builds a second full array, so a few huge trees would peak near the 128 MB isolate limit.
const TREE_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const TREE_CACHE_MAX_TREE_BYTES = 8 * 1024 * 1024;
const TREE_ENTRY_EST_BYTES = 160;
interface CachedTree {
  entries: TreeEntry[];
  bytes: number;
}

export interface CamelFsLineageStorageStats {
  lineage: string;
  databaseSizeBytes: number;
  hotBlobs: { rows: number; bytes: number; budgetBytes: number };
  metaObjects: { rows: number; bytes: number; budgetBytes: number };
  execReceipts: { rows: number };
  vms: { rows: number; running: number };
  commitIndex: { rows: number };
  outboxPending: number;
  lastMaintenanceAt: number;
  warnBytes: number;
  errorBytes: number;
}

/**
 * One line per VM boot or reuse with its phase durations (see bootOrReuseVmOnRef), for `wrangler tail` and Logs. A boot
 * (not a reuse) also writes one Analytics Engine point (`vm_boot`: status cold | limited | environment, double1 =
 * totalMs) with the phases in double12.. (VM_BOOT_PHASES order; 0 when a boot had no such phase), since production logs
 * are sampled. blob17..18 are isolateFirst and objectFirst (lib/isolate-first.ts; docs/COLD_BOOT.md#cold-objects). Before the warm pool was removed (2026-12) an unrestricted cold boot was `off` (`miss` with the pool on),
 * a pool boot `hit`, and every reuse wrote a `reused` point:
 *   SELECT blob5 AS result, sum(_sample_interval) AS boots, quantileExactWeighted(0.5)(double1, _sample_interval) AS p50_ms,
 *          quantileExactWeighted(0.5)(double12, _sample_interval) AS start_p50_ms
 *   FROM camelrun_runs_prod WHERE blob1 = 'vm_boot' AND timestamp > NOW() - INTERVAL '1' DAY GROUP BY result
 */
/**
 * Idle seconds a VM stays up after a command.
 *
 * - The agent's own window (`sandbox.idleTimeoutSeconds`, `requested.agentS`), when it set one: for every account,
 *   clamped to the bounds for the VM's size (lib/vm-idle.ts: 60 s to 540 s, less at sizes whose idle second costs
 *   more). A new or unfunded account's idle seconds count toward its daily VM minutes, as the rest of its VM time does.
 * - Otherwise, for an account whose VM time no abuse quota counts (funded, staff or operator accounts):
 *   `CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S`, 300 by default, so its next run within five minutes finds it running.
 * - Otherwise the request's (`CAMELFS_VM_IDLE_TIMEOUT_S`, 60): a new or unfunded account's idle time counts toward its
 *   daily VM minutes.
 *
 * Never below the request's base timeout (a VM's timeout only grows while it runs). Idle time is the platform's cost:
 * $0.00001584 a second at standard-2 (memory and disk; Cloudflare bills vCPU on active use only).
 */
export function activeIdleTimeoutFor(
  env: Pick<Env, "CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S">,
  requested: number,
  // An admission from a TenantDO before this field (deferred updates) counts as counted: the short timeout.
  admission: { vmTimeCounted?: boolean } | void | undefined,
  agent?: { agentS?: number; size: VmSize },
): number {
  if (agent?.agentS && agent.agentS > 0) return Math.max(requested, clampVmIdleTimeoutS(agent.agentS, agent.size));
  if (!admission || admission.vmTimeCounted !== false) return requested;
  const n = Number(env.CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S ?? 300);
  const long = Number.isFinite(n) && n > 0 ? Math.floor(n) : 300;
  return Math.max(requested, Math.min(long, VM_IDLE_TIMEOUT_HARD_MAX_S));
}

export const VM_BOOT_PHASES = [
  "containerStartMs", // double12: prestart RPC (bind + cold start), overlapped with the flush and admission
  "containerBootMs", // double13: container.start to an authenticated /healthz, inside containerStartMs
  "execReadyMs", // double14: container.start to the first exec (the platform's own start)
  "mountMs", // double15: the daemon's mount
  "containerHopMs", // double16: reaching the new container DO (the platform creates it), inside containerStartMs
  "unusedMs", // double17: was poolClaimMs (the warm pool, removed); always 0, kept so later columns stay put
  "admitVmMs", // double18
  "parallelMs", // double19: wall time of the lease, flush, container start and admission step
  "admissionMs", // double20
] as const;

/** A VM boot's caller, for the camelfs_vm_boot log and the vm_boot point; `activation` from lib/isolate-first.ts. */
interface VmBootRef {
  vmId: string;
  tenantId: string;
  holder: string;
  activation?: { isolateFirst: boolean; objectFirst: boolean };
}

function logVmBoot(
  env: Env,
  boot: VmBootRef,
  marks: Record<string, number>,
  totalMs: number,
  /** The kind of boot; absent for a reuse of a running VM, which logs but writes no point. */
  kind?: "cold" | "limited" | "environment",
  /** What the container started from (`blob6` of the point): image or environment (an environment's snapshot). */
  bootFrom?: VmBootFrom,
): void {
  const { vmId } = boot;
  console.log(JSON.stringify({ event: "camelfs_vm_boot", vmId, reused: !kind, ...(kind ? { kind } : {}), ...(bootFrom ? { bootFrom } : {}), ...boot.activation, ...marks, totalMs }));
  if (!kind) return;
  recordCamelRunAnalytics(env, {
    event: "vm_boot",
    tenantId: boot.tenantId,
    agentId: boot.holder,
    runId: vmId,
    status: kind,
    ...(bootFrom ? { model: bootFrom } : {}),
    durationMs: totalMs,
    phaseMs: VM_BOOT_PHASES.map((name) => marks[name] ?? 0),
    ...boot.activation,
  });
}

/**
 * `blob6` of a `vm_boot` point. Until the camelFS base snapshot was removed (2026-12) it could also be `base_snapshot`
 * (`CAMELFS_BASE=snapshot`); every boot since is `image` or `environment`.
 */
type VmBootFrom = "image" | "environment";

/**
 * A boot that failed (its container did not start or mount): a `vm_boot` point with status `failed`, the error's code
 * (`blob7`) and what it started from (`blob6`), so boot failure rates compare between the image and environments.
 */
function logVmBootFailed(env: Env, boot: VmBootRef, totalMs: number, bootFrom: VmBootFrom, err: unknown): void {
  const code = extractApiError(err)?.code ?? (isBindingPending(err) ? BINDING_PENDING_CODE : "error");
  console.warn(JSON.stringify({ event: "camelfs_vm_boot_failed", vmId: boot.vmId, bootFrom, code, ...boot.activation, totalMs }));
  recordCamelRunAnalytics(env, {
    event: "vm_boot",
    tenantId: boot.tenantId,
    agentId: boot.holder,
    runId: boot.vmId,
    status: "failed",
    model: bootFrom,
    errorCode: code,
    errorSummary: err instanceof Error ? err.message : String(err),
    durationMs: totalMs,
    ...boot.activation,
  });
}

function isVmLostError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 410 && err.code === "vm_lost";
}

function isVmUnavailableError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 410);
}

function isContainerGoneError(err: unknown): boolean {
  const api = extractApiError(err);
  return api !== null && (api.status === 404 || api.status === 410);
}

function pendingDestroyBackoffMs(attempts: number): number {
  return Math.min(PENDING_DESTROY_RETRY_MAX_MS, PENDING_DESTROY_RETRY_BASE_MS * 2 ** Math.max(0, Math.min(attempts - 1, 4)));
}

/**
 * A tree every mount can hold: no file or symlink has a descendant. The daemon refuses to mount anything else
 * (`invalid_tree`), so a head that broke this would stop every later boot of the ref.
 */
function assertMountableTree(entries: TreeEntry[]): void {
  const leaves = new Set(entries.filter((e) => e.type !== "dir").map((e) => e.path));
  for (const e of entries) {
    for (let i = e.path.indexOf("/"); i > 0; i = e.path.indexOf("/", i + 1)) {
      const parent = e.path.slice(0, i);
      if (leaves.has(parent)) {
        throw new ApiError(422, "invalid_tree", `"${e.path}" would be inside "${parent}", which is a file; remove or rename one of them`);
      }
    }
  }
}

function isNonRetryableSyncError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 413;
}

/** A Workers platform limit on one invocation (subrequests): the same work succeeds in smaller invocations. */
function isInvocationLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Too many API requests by single Worker invocation|Too many subrequests/i.test(msg);
}

function toBytes(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return new Uint8Array(0);
}

export function getCamelfsLineageStub(env: Env, lineage: string): RpcStub<CamelfsLineageDO> {
  if (!env.CAMELFS_LINEAGE_DO) {
    throw new ApiError(503, "camelfs_not_configured", "CAMELFS_LINEAGE_DO binding is not configured");
  }
  return env.CAMELFS_LINEAGE_DO.get(
    env.CAMELFS_LINEAGE_DO.idFromName(lineage),
  ) as unknown as RpcStub<CamelfsLineageDO>;
}

/**
 * CamelfsLineageDO is a per-lineage Cloudflare SQLite Durable Object implementing the full
 * camelFS repository + session VM control plane with:
 *   - Atomic SQLite transactions for refs, leases, CAS, and CompleteExec idempotency receipts
 *   - Hot DO SQLite write-through cache (trees, commits, and blobs <= 256 KiB) for ~40-75ms edge ops
 *   - Non-blocking R2 archival via `ctx.waitUntil` + DO `alarm()` retry safety net
 *   - Deterministic SHA-256 parallel R2 uploads for large files, forks, and container checkpoints
 */
/** `readMany`: blob reads in flight at once. */
const READ_MANY_CONCURRENCY = 8;

interface RepoEventOutboxRow {
  row_key: string;
  event_id: string | null;
  event_type: typeof REPO_EVENT_CHECKPOINT | typeof REPO_EVENT_RESTORED;
  ref: string;
  status: "coalescing" | "ready";
  seq: number | null;
  payload_json: string;
  opened_at: number;
  due_at: number;
  attempts: number;
  next_attempt_at: number;
}

interface CoalescingCheckpointDraft {
  tenantId: string;
  ref: string;
  commit: string;
  parentCommit: string | null;
  firstCommit: string;
  commitCount: number;
  source: RepoEventSource;
  actor?: string;
  changes: RepoFileChangeCounts;
  createdAt: number;
}

export class CamelfsLineageDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private flushInFlight: Promise<number> | null = null;
  private repoEventFlushInFlight: Promise<{ hadError: boolean }> | null = null;
  /** vmIds with an exec in progress on this isolate (command + collect + commit); reapers skip them. */
  private readonly activeExecs = new Map<string, number>();
  /** Coalesces concurrent retries of the same `(vmId, execId)` (e.g. a verify step resumed after an AgentDO restart). */
  private readonly inFlightExecs = singleFlight<string, CamelFsVmExecResult>();
  /** Coalesces concurrent retries of the same shallow fork on this source lineage. */
  private readonly inFlightShallowForks = singleFlight<
    string,
    { lineage: string; ref: string; commit: string; tree: string; sourceCommit?: string }
  >();
  /** vmIds whose stop is in progress; a concurrent exec waits for it and then reports vm_stopped. */
  private readonly stopping = new Map<string, Promise<unknown>>();
  /** vmIds currently running `tryDestroyPendingVm` on this isolate, so an alarm does not overlap an eager destroy. */
  private readonly pendingDestroysInFlight = new Set<string>();
  /** VMs whose container DO or daemon predates blob uploads: their blobs go through /delta_blob (uploadDeltaBlob). */
  private readonly blobUploadUnsupported = new Set<string>();
  /** VMs whose container DO or daemon predates the binary delta framing: their chunks come as JSON. */
  private readonly binaryDeltaUnsupported = new Set<string>();
  /** Per ref: a checkpoint's commit and a live file-tool write never interleave (withRefLock). */
  private readonly refLocks = new Map<string, Promise<unknown>>();
  /** CAMELFS_TEST_HOOKS only: one-shot holds (ms) at named steps, and "drop_ack". */
  private readonly testHooks = new Map<string, number>();
  private readonly resuming = new Set<string>();
  /**
   * A VM boot leases the ref at its head and mounts that commit. A write (or restore) that committed while the mount
   * was in flight saw no running VM to sync into, so the new VM lacked its file (a file tool racing the run's
   * first boot). So a boot is exclusive on its ref: it waits for the writes already in flight and for an earlier boot,
   * and writes that arrive meanwhile wait for it, then sync into the running VM. Writes among themselves still run
   * concurrently (their compare-and-swap decides between them).
   */
  private readonly refBoots = new Map<string, Promise<unknown>>();
  private readonly refWrites = new Map<string, Set<Promise<unknown>>>();
  private readonly treeCache = new Map<string, CachedTree>();
  private treeCacheBytes = 0;

  /** This object's construction (lib/isolate-first.ts): whether a boot was its first call, and its isolate's. */
  private readonly activation: Activation;
  /** transfer-window.ts: whether this object already scheduled its reset. */
  private readonly bindingPending: { abortScheduled?: boolean } = {};

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.activation = newActivation();
    recordCamelRunAnalytics(env, { event: "camelfs_do_activation", tenantId: "", agentId: "lineage", isolateFirst: this.activation.isolateFirst, objectFirst: true });
    this.sql = ctx.storage.sql;
    this.initSchema();
    const nextPendingDestroy = this.nextPendingVmDestroyAt();
    const nextRepoEvent = this.nextRepoEventAt();
    if (this.countOutbox() > 0 || nextPendingDestroy !== null || nextRepoEvent !== null) {
      this.ctx.waitUntil(
        (async () => {
          if (this.countOutbox() > 0) {
            await this.armAlarmNoLaterThan(Date.now() + OUTBOX_RETRY_MS);
          }
          const destroyAt = this.nextPendingVmDestroyAt();
          if (destroyAt !== null) {
            await this.armAlarmNoLaterThan(Math.max(destroyAt, Date.now() + 1_000));
          }
          const repoEventAt = this.nextRepoEventAlarmTarget();
          if (repoEventAt !== null) {
            await this.armAlarmNoLaterThan(repoEventAt);
          }
        })().catch((err) => {
          console.error("camelfs: constructor recovery alarm arm failed", err instanceof Error ? err.message : String(err));
        }),
      );
    }
  }

  private get bucket(): R2Bucket {
    if (!this.env.CAMELFS_BUCKET) {
      throw new ApiError(503, "camelfs_not_configured", "CAMELFS_BUCKET R2 binding is not configured");
    }
    const meta = this.sql.exec<{tenant_id:string}>("SELECT tenant_id FROM lineage_meta WHERE id=1").toArray()[0];
    return meta ? abuseMeteredBucket(this.env,meta.tenant_id,this.env.CAMELFS_BUCKET) : this.env.CAMELFS_BUCKET;
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS lineage_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        lineage TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        default_ref TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS refs (
        name TEXT PRIMARY KEY,
        commit_hash TEXT NOT NULL,
        tree_hash TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        lease_holder TEXT,
        lease_epoch INTEGER NOT NULL DEFAULT 0,
        lease_expires_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS vms (
        vm_id TEXT PRIMARY KEY,
        ref TEXT NOT NULL,
        holder TEXT NOT NULL,
        lease_epoch INTEGER NOT NULL,
        state TEXT NOT NULL,
        head_commit TEXT NOT NULL,
        vcpus INTEGER NOT NULL,
        memory_mib INTEGER NOT NULL,
        idle_timeout_s INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        lease_expires_at INTEGER NOT NULL,
        total_duration_ms INTEGER NOT NULL DEFAULT 0,
        billed_ms INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS exec_receipts (
        vm_id TEXT NOT NULL,
        exec_id TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (vm_id, exec_id)
      );

      -- A receipt's stdout and stderr, in pieces that keep every row under SQLite's 2 MB row limit (two full streams
      -- in one JSON row did not fit). Pruned with their receipt.
      CREATE TABLE IF NOT EXISTS exec_receipt_outputs (
        vm_id TEXT NOT NULL,
        exec_id TEXT NOT NULL,
        stream TEXT NOT NULL,
        part INTEGER NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (vm_id, exec_id, stream, part)
      );

      -- Delta ids of a commit the daemon has not been told about yet. Written with the commit; the ack is retried
      -- before the VM's next command or collect, so the daemon's baseline never lags a published head.
      CREATE TABLE IF NOT EXISTS pending_acks (
        vm_id TEXT NOT NULL,
        delta_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (vm_id, delta_id)
      );

      CREATE TABLE IF NOT EXISTS meta_objects (
        hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        json_body TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hot_blobs (
        hash TEXT PRIMARY KEY,
        data BLOB NOT NULL,
        size INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS r2_outbox (
        hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        data BLOB NOT NULL,
        created_at INTEGER NOT NULL
      );

      -- Every commit hash that belongs to this lineage (64-byte rows, never pruned). Membership
      -- checks for "read at commit X" are a point lookup instead of a BFS over the whole history.
      CREATE TABLE IF NOT EXISTS commit_index (
        hash TEXT PRIMARY KEY
      );

      -- V2-L1: durable ownership, independent of the prunable blob/tree caches.
      CREATE TABLE IF NOT EXISTS blob_index (hash TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS indexed_blob_trees (hash TEXT PRIMARY KEY);

      -- Objects whose owner (this lineage's tenant) the object index has recorded (object-index.ts): a hash here
      -- needs no register call before its next put. Cleared with the lineage.
      CREATE TABLE IF NOT EXISTS gc_registered (hash TEXT PRIMARY KEY);

      -- The read-only workspace policy each holder (an agent id) writes under: workspaceAccessKey, never "".
      CREATE TABLE IF NOT EXISTS holder_access (
        holder TEXT PRIMARY KEY,
        access_key TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      -- Discarded hedged VM boots whose containers must still be destroyed across isolate eviction
      -- or transient destroy errors (they were never inserted into vms).
      CREATE TABLE IF NOT EXISTS pending_vm_destroys (
        vm_id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS repo_event_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        next_seq INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS repo_event_outbox (
        row_key TEXT PRIMARY KEY,
        event_id TEXT,
        event_type TEXT NOT NULL,
        ref TEXT NOT NULL,
        status TEXT NOT NULL,
        seq INTEGER,
        payload_json TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        due_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL
      );
    `);
    const metaColumns = new Set(
      (this.sql.exec(`PRAGMA table_info(meta_objects)`).toArray() as unknown as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!metaColumns.has("size")) {
      this.sql.exec(`ALTER TABLE meta_objects ADD COLUMN size INTEGER NOT NULL DEFAULT 0`);
    }
    if (!metaColumns.has("created_at")) {
      this.sql.exec(`ALTER TABLE meta_objects ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0`);
    }
    // Rows from before the size column exist with size 0, which makes SUM(size) (the prune's input)
    // undercount a big existing lineage. Backfill once per lineage, in bounded batches.
    if (!this.ctx.storage.kv.get(META_SIZE_BACKFILL_KEY)) {
      for (;;) {
        const wrote = this.sql.exec(
          `UPDATE meta_objects SET size = LENGTH(json_body)
           WHERE hash IN (SELECT hash FROM meta_objects WHERE size = 0 LIMIT ${META_SIZE_BACKFILL_BATCH})`,
        ).rowsWritten;
        if (wrote < META_SIZE_BACKFILL_BATCH) break;
      }
      this.ctx.storage.kv.put(META_SIZE_BACKFILL_KEY, 1);
    }
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_meta_objects_created ON meta_objects (created_at);
      CREATE INDEX IF NOT EXISTS idx_hot_blobs_updated ON hot_blobs (updated_at);
      CREATE INDEX IF NOT EXISTS idx_exec_receipts_created ON exec_receipts (created_at);
      CREATE INDEX IF NOT EXISTS idx_exec_receipt_outputs_created ON exec_receipt_outputs (created_at);
      CREATE INDEX IF NOT EXISTS idx_pending_vm_destroys_next ON pending_vm_destroys (next_attempt_at);
      CREATE INDEX IF NOT EXISTS idx_repo_event_outbox_due ON repo_event_outbox (status, next_attempt_at);
    `);
    const vmColumns = new Set(
      (this.sql.exec(`PRAGMA table_info(vms)`).toArray() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    if (!vmColumns.has("sync_failures")) {
      this.sql.exec(`ALTER TABLE vms ADD COLUMN sync_failures INTEGER NOT NULL DEFAULT 0`);
    }
    if (!vmColumns.has("busy_until")) {
      this.sql.exec(`ALTER TABLE vms ADD COLUMN busy_until INTEGER NOT NULL DEFAULT 0`);
    }
    if (!vmColumns.has("abuse_stop_requested")) {
      this.sql.exec(`ALTER TABLE vms ADD COLUMN abuse_stop_requested INTEGER NOT NULL DEFAULT 0`);
    }
    if (!vmColumns.has("network_key")) {
      this.sql.exec(`ALTER TABLE vms ADD COLUMN network_key TEXT NOT NULL DEFAULT ''`);
    }
    if (!vmColumns.has("access_key")) {
      this.sql.exec(`ALTER TABLE vms ADD COLUMN access_key TEXT NOT NULL DEFAULT ''`);
    }
    if (!vmColumns.has("env_key")) {
      this.sql.exec(`ALTER TABLE vms ADD COLUMN env_key TEXT NOT NULL DEFAULT ''`);
    }
    if (!vmColumns.has("size_key")) {
      this.sql.exec(`ALTER TABLE vms ADD COLUMN size_key TEXT NOT NULL DEFAULT ''`);
    }
    if (!vmColumns.has("services_key")) {
      this.sql.exec(`ALTER TABLE vms ADD COLUMN services_key TEXT NOT NULL DEFAULT ''`);
    }
    if (!vmColumns.has("active_idle_timeout_s")) {
      this.sql.exec(`ALTER TABLE vms ADD COLUMN active_idle_timeout_s INTEGER NOT NULL DEFAULT 0`);
    }
    if (!vmColumns.has("root_users")) {
      this.sql.exec(`ALTER TABLE vms ADD COLUMN root_users INTEGER NOT NULL DEFAULT 0`);
    }
  }

  private putMetaRow(kind: "tree" | "commit", hash: string, json: string): void {
    this.sql.exec(
      `INSERT OR IGNORE INTO meta_objects (hash, kind, json_body, size, created_at) VALUES (?, ?, ?, ?, ?)`,
      hash,
      kind,
      json,
      json.length,
      Date.now(),
    );
  }

  private getHotBlob(hash: string): Uint8Array | null {
    const rows = this.sql
      .exec(`SELECT data FROM hot_blobs WHERE hash = ?`, hash)
      .toArray() as unknown as Array<{ data: unknown }>;
    return rows[0] ? toBytes(rows[0].data) : null;
  }

  private async getBlobFast(hash: string, bypassCache = false): Promise<Uint8Array> {
    if (!bypassCache) {
      const cached = this.getHotBlob(hash);
      if (cached) return cached;
    }
    const { data } = await getObject(this.bucket, hash, "blob");
    if (!bypassCache && data.byteLength <= HOT_BLOB_MAX_BYTES) {
      this.sql.exec(
        `INSERT OR IGNORE INTO hot_blobs (hash, data, size, updated_at) VALUES (?, ?, ?, ?)`,
        hash,
        data,
        data.byteLength,
        Date.now(),
      );
    }
    return data;
  }

  /** Only hashes from this lineage's trusted trees may reach the shared object store. */
  async ownsBlob(hash: string): Promise<boolean> {
    if (!this.getLineageMeta()) return false;
    const owns = () => this.sql.exec(`SELECT 1 FROM blob_index WHERE hash = ?`, hash).toArray().length > 0;
    if (!owns()) {
      // Existing lineages predate blob_index. Backfill their current refs and live VM snapshots,
      // never a tree or hash supplied by the caller. Historical trees are indexed when read/mounted.
      const trees = this.sql.exec(`SELECT hash FROM (
          SELECT tree_hash AS hash FROM refs
          UNION
          SELECT json_extract(json_body, '$.tree') AS hash FROM meta_objects
          WHERE kind = 'commit' AND hash IN (SELECT head_commit FROM vms WHERE state = 'running')
        )
        WHERE hash IS NOT NULL AND hash != '' AND hash NOT IN (SELECT hash FROM indexed_blob_trees)`)
        .toArray() as unknown as Array<{ hash: string }>;
      for (const tree of trees) if (tree.hash) await this.getTreeFast(tree.hash);
      if (!owns()) return false;
    }
    return true;
  }

  /**
   * The container blob gateway's read (`CamelfsContainerDO.readBlob`): whether this lineage owns the blob, and its bytes
   * when this DO still holds them (not yet flushed to R2, or hot). A boot therefore mounts without waiting for its
   * outbox to reach R2: the flush runs in the background, and the lazy FUSE fetcher reads unflushed blobs from here.
   * No `data` means R2 has it.
   */
  async readOwnedBlob(hash: string): Promise<{ owned: boolean; data?: Uint8Array }> {
    if (!(await this.ownsBlob(hash))) return { owned: false };
    const pending = this.sql.exec(`SELECT data FROM r2_outbox WHERE hash = ? AND kind = 'blob'`, hash).toArray() as unknown as Array<{ data: unknown }>;
    if (pending[0]) return { owned: true, data: toBytes(pending[0].data) };
    const hot = this.getHotBlob(hash);
    return hot ? { owned: true, data: hot } : { owned: true };
  }

  /**
   * `readOwnedBlob` for a batch (`CamelfsContainerDO.readBlobs`), in the order asked. Bytes this DO holds are returned
   * up to `maxBytes` in all; past that a blob is `skip`ped (the daemon fetches it alone), as is one only the outbox
   * holds. Owned without `data` or `skip`: R2 has it.
   */
  async readOwnedBlobs(hashes: string[], maxBytes: number): Promise<Array<{ owned: boolean; data?: Uint8Array; skip?: boolean }>> {
    let budget = maxBytes;
    const out: Array<{ owned: boolean; data?: Uint8Array; skip?: boolean }> = [];
    for (const hash of hashes.slice(0, 256)) {
      if (!/^[a-f0-9]{64}$/.test(hash) || !(await this.ownsBlob(hash))) {
        out.push({ owned: false });
        continue;
      }
      const pending = this.sql.exec(`SELECT data FROM r2_outbox WHERE hash = ? AND kind = 'blob'`, hash).toArray() as unknown as Array<{ data: unknown }>;
      const data = pending[0] ? toBytes(pending[0].data) : this.getHotBlob(hash);
      if (!data) {
        out.push({ owned: true });
      } else if (data.byteLength <= budget) {
        budget -= data.byteLength;
        out.push({ owned: true, data });
      } else {
        out.push({ owned: true, skip: true });
      }
    }
    return out;
  }

  private countOutbox(): number {
    const rows = this.sql.exec(`SELECT COUNT(*) AS n FROM r2_outbox`).toArray() as unknown as Array<{ n: number }>;
    return Number(rows[0]?.n ?? 0);
  }

  async outboxStatus(opts?: { flush?: boolean }): Promise<{ pending: number; flushed: number }> {
    let flushed = 0;
    if (opts?.flush) {
      flushed = await this.flushOutboxToR2();
    }
    return { pending: this.countOutbox(), flushed };
  }

  /**
   * Writes at most `maxObjects` outbox objects to R2 (oldest first) and answers how many it wrote. Whatever is left
   * waits for the alarm, armed at once: one invocation never makes an unbounded number of R2 puts.
   */
  async flushOutboxToR2(maxObjects = OUTBOX_FLUSH_MAX_PER_CALL): Promise<number> {
    if (this.flushInFlight) {
      return this.flushInFlight;
    }
    const run = (async () => {
      let totalFlushed = 0;
      // This call's share of the outbox gets its owner recorded in the object index first, in one call per index
      // shard; each batch below re-checks (gc_registered), so rows written meanwhile register before their put too.
      if (this.countOutbox() > 0) {
        await this.gcRegister(this.sql
          .exec<{ hash: string; bytes: number }>(`SELECT hash, LENGTH(data) AS bytes FROM r2_outbox ORDER BY created_at ASC LIMIT ?`, maxObjects)
          .toArray());
      }
      while (totalFlushed < maxObjects) {
        const rows = this.sql
          .exec(`SELECT hash, kind, data FROM r2_outbox ORDER BY created_at ASC LIMIT ?`, Math.min(18, maxObjects - totalFlushed))
          .toArray() as unknown as Array<{ hash: string; kind: ObjectKind; data: unknown }>;
        if (rows.length === 0) break;
        const items = rows.map((r) => ({
          kind: r.kind,
          hash: r.hash,
          data: toBytes(r.data),
        }));
        await this.gcRegister(items.map((it) => ({ hash: it.hash, bytes: it.data.byteLength })));
        await this.testHold("after_gc_register");
        await putObjectsParallel(this.bucket, items, 6);
        this.ctx.storage.transactionSync(() => {
          for (const it of items) {
            this.sql.exec(`DELETE FROM r2_outbox WHERE hash = ?`, it.hash);
          }
        });
        totalFlushed += items.length;
      }
      // More than this call's share: the alarm writes the rest, each run in an invocation of its own.
      if (this.countOutbox() > 0) await this.armAlarmNoLaterThan(Date.now());
      return totalFlushed;
    })();
    this.flushInFlight = run;
    try {
      return await run;
    } finally {
      if (this.flushInFlight === run) {
        this.flushInFlight = null;
      }
    }
  }

  private triggerAsyncOutboxFlush(): void {
    this.scheduleMaintenanceAlarm();
    // Pre-arm the alarm before starting the fast-path flush so an eviction mid-flush still wakes
    // the DO to archive pending r2_outbox rows. Once the fast-path flush drains the outbox cleanly,
    // clear our safety-net alarm (restoring any earlier/prior alarm) so healthy writes do not cause
    // a spurious alarm wake 5 s later.
    this.ctx.waitUntil(
      (async () => {
        const prearmAt = Date.now() + OUTBOX_RETRY_MS;
        let prearmed = false;
        let previousAlarm: number | null = null;
        try {
          previousAlarm = await this.ctx.storage.getAlarm();
          if (previousAlarm === null || previousAlarm > prearmAt) {
            await this.ctx.storage.setAlarm(prearmAt);
            prearmed = true;
          }
        } catch (err) {
          console.error("camelfs: outbox alarm pre-arm failed", err instanceof Error ? err.message : String(err));
        }
        await this.flushOutboxToR2()
          .then(async () => {
            if (!prearmed || this.countOutbox() > 0) return;
            const current = await this.ctx.storage.getAlarm().catch(() => null);
            if (current !== prearmAt || this.countOutbox() > 0) return;
            const nextPendingDestroy = this.nextPendingVmDestroyAt();
            const nextRepoEvent = this.nextRepoEventAlarmTarget();
            const candidates: number[] = [];
            if (previousAlarm !== null) candidates.push(previousAlarm);
            if (nextPendingDestroy !== null) candidates.push(Math.max(nextPendingDestroy, Date.now() + 1_000));
            if (nextRepoEvent !== null) candidates.push(nextRepoEvent);
            const restoreAt = candidates.length > 0 ? Math.min(...candidates) : null;
            if (restoreAt !== null) {
              await this.ctx.storage.setAlarm(restoreAt).catch((err) => {
                console.error("camelfs: restore prior alarm after outbox drain failed", err instanceof Error ? err.message : String(err));
              });
            } else {
              await this.ctx.storage.deleteAlarm().catch((err) => {
                console.error("camelfs: clear drained outbox alarm failed", err instanceof Error ? err.message : String(err));
              });
            }
            await this.scheduleReapAlarm().catch((err) => {
              console.error("camelfs: schedule reap alarm after outbox drain failed", err instanceof Error ? err.message : String(err));
            });
            this.scheduleMaintenanceAlarm();
          })
          .catch(async (err) => {
            console.warn("camelfs: outbox flush failed; retrying from alarm", err instanceof Error ? err.message : String(err));
            await this.armAlarmNoLaterThan(Date.now() + OUTBOX_RETRY_MS).catch((armErr) => {
              console.error("camelfs: outbox retry alarm arm failed", armErr instanceof Error ? armErr.message : String(armErr));
            });
          });
      })(),
    );
  }

  /** One alarm per DO: arm it for `at` unless an earlier one is already pending. */
  private async armAlarmNoLaterThan(at: number): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing !== null && existing <= at) return;
    await this.ctx.storage.setAlarm(at);
  }

  protected checkpointCoalesceMs(): number {
    return REPO_CHECKPOINT_COALESCE_MS;
  }

  protected checkpointCoalesceMaxWaitMs(): number {
    return REPO_CHECKPOINT_COALESCE_MAX_WAIT_MS;
  }

  protected repoEventsNoSubscriberTtlMs(): number {
    return REPO_EVENTS_NO_SUBSCRIBER_TTL_MS;
  }

  protected repoEventMissingMethodRetryMs(): number {
    return REPO_EVENT_MISSING_METHOD_RETRY_MS;
  }

  protected repoEventMissingMethodMaxAgeMs(): number {
    return REPO_EVENT_MISSING_METHOD_MAX_AGE_MS;
  }

  protected deliverRepoEventsToTenant(tenantId: string, events: SealedRepoEvent[]): Promise<EmitRepoEventsResult> {
    return getTenantStub(this.env, tenantId).emitRepoEvents(events);
  }

  protected recordRepoEventCriticalSignal(tenantId: string, detail: string): void {
    recordCriticalSignal(this.env.ANALYTICS, "outbound_delivery_dropped", { tenantId, detail });
  }

  private isInternalLineage(): boolean {
    return this.ctx.storage.kv.get<string>(REPO_EVENTS_MODE_KEY) === "off";
  }

  private repoEventsMutedAt(kind: "checkpoint" | "restored", now: number): boolean {
    if (this.isInternalLineage()) return true;
    const key = kind === "checkpoint" ? REPO_EVENTS_OFF_CHECKPOINT_KEY : REPO_EVENTS_OFF_RESTORED_KEY;
    const offUntil = this.ctx.storage.kv.get<number>(key);
    return typeof offUntil === "number" && Number.isFinite(offUntil) && offUntil > now;
  }

  private repoEventsHandoffBlockedUntil(now: number): number | null {
    const until = this.ctx.storage.kv.get<number>(REPO_EVENTS_HANDOFF_BLOCKED_UNTIL_KEY);
    return typeof until === "number" && Number.isFinite(until) && until > now ? until : null;
  }

  private nextRepoEventSeqSync(): number {
    const row = this.sql
      .exec<{ next_seq: number }>(`SELECT next_seq FROM repo_event_state WHERE id = 1 LIMIT 1`)
      .toArray()[0];
    const seq = row ? Number(row.next_seq) : 1;
    this.sql.exec(
      `INSERT INTO repo_event_state (id, next_seq) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET next_seq = excluded.next_seq`,
      seq + 1,
    );
    return seq;
  }

  private nextRepoEventAt(): number | null {
    const row = this.sql
      .exec<{ next_at: number | null }>(`SELECT MIN(next_attempt_at) AS next_at FROM repo_event_outbox`)
      .toArray()[0];
    return row?.next_at === null || row?.next_at === undefined ? null : Number(row.next_at);
  }

  /** Computes the next alarm timestamp for `repo_event_outbox`, enforcing a floor after errors/overdue rows and honoring missing-method cooldowns. */
  private nextRepoEventAlarmTarget(failed = false): number | null {
    const nextAt = this.nextRepoEventAt();
    if (nextAt === null) return null;
    const nowMs = Date.now();
    const blockedUntil = this.repoEventsHandoffBlockedUntil(nowMs);
    const target = blockedUntil !== null && nextAt < blockedUntil ? blockedUntil : nextAt;
    return failed || target <= nowMs ? Math.max(target, nowMs + REPO_EVENT_ALARM_MIN_RETRY_MS) : target;
  }

  private dropCorruptRepoEventRowSync(meta: LineageRow, row: RepoEventOutboxRow, reason: string, err: unknown): void {
    this.sql.exec(`DELETE FROM repo_event_outbox WHERE row_key = ?`, row.row_key);
    console.error(JSON.stringify({
      event: "repo_event_corrupt_row_dropped",
      reason,
      tenantId: meta.tenant_id,
      lineage: meta.lineage,
      rowKey: row.row_key,
      eventType: row.event_type,
      error: err instanceof Error ? err.message : String(err),
    }));
    this.recordRepoEventCriticalSignal(meta.tenant_id, `repo event corrupt row ${row.row_key} (${reason})`);
  }

  private recordCheckpointEventSync(input: {
    lineage: string;
    tenantId: string;
    ref: string;
    commit: string;
    parentCommit: string | null;
    source: RepoEventSource;
    actor?: string;
    changes: RepoFileChangeCounts;
    now: number;
  }): number | null {
    if (this.repoEventsMutedAt("checkpoint", input.now)) return null;
    const coalesceMs = this.checkpointCoalesceMs();
    const maxWaitMs = Math.max(coalesceMs, this.checkpointCoalesceMaxWaitMs());
    const alarmTargetFor = (dueAt: number): number => {
      const blocked = this.repoEventsHandoffBlockedUntil(input.now);
      return blocked !== null ? Math.max(dueAt, blocked) : dueAt;
    };
    const rowKey = `chk:${input.ref}`;
    const existing = this.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT * FROM repo_event_outbox WHERE row_key = ? AND status = 'coalescing' LIMIT 1`,
        rowKey,
      )
      .toArray()[0] as unknown as RepoEventOutboxRow | undefined;

    if (existing) {
      let prev: CoalescingCheckpointDraft | null = null;
      try {
        prev = JSON.parse(existing.payload_json) as CoalescingCheckpointDraft;
      } catch {
        prev = null;
      }
      if (prev && typeof prev.commit === "string" && typeof prev.commitCount === "number" && prev.changes) {
        const nextDraft: CoalescingCheckpointDraft = {
          tenantId: input.tenantId,
          ref: input.ref,
          commit: input.commit,
          parentCommit: prev.parentCommit,
          firstCommit: prev.firstCommit,
          commitCount: prev.commitCount + 1,
          source: input.source,
          ...(input.actor ? { actor: input.actor } : prev.actor ? { actor: prev.actor } : {}),
          changes: {
            added: prev.changes.added + input.changes.added,
            modified: prev.changes.modified + input.changes.modified,
            deleted: prev.changes.deleted + input.changes.deleted,
          },
          createdAt: input.now,
        };
        const dueAt = Math.min(Number(existing.opened_at) + maxWaitMs, input.now + coalesceMs);
        this.sql.exec(
          `UPDATE repo_event_outbox SET payload_json = ?, due_at = ?, next_attempt_at = ? WHERE row_key = ?`,
          JSON.stringify(nextDraft),
          dueAt,
          dueAt,
          rowKey,
        );
        return alarmTargetFor(dueAt);
      }
      this.sql.exec(`DELETE FROM repo_event_outbox WHERE row_key = ?`, rowKey);
    }

    const draft: CoalescingCheckpointDraft = {
      tenantId: input.tenantId,
      ref: input.ref,
      commit: input.commit,
      parentCommit: input.parentCommit,
      firstCommit: input.commit,
      commitCount: 1,
      source: input.source,
      ...(input.actor ? { actor: input.actor } : {}),
      changes: input.changes,
      createdAt: input.now,
    };
    const dueAt = input.now + coalesceMs;
    this.sql.exec(
      `INSERT INTO repo_event_outbox (row_key, event_id, event_type, ref, status, seq, payload_json, opened_at, due_at, attempts, next_attempt_at)
       VALUES (?, NULL, ?, ?, 'coalescing', NULL, ?, ?, ?, 0, ?)`,
      rowKey,
      REPO_EVENT_CHECKPOINT,
      input.ref,
      JSON.stringify(draft),
      input.now,
      dueAt,
      dueAt,
    );
    return alarmTargetFor(dueAt);
  }

  private sealCoalescingRowSync(row: RepoEventOutboxRow, lineage: string, now: number): void {
    const draft = JSON.parse(row.payload_json) as CoalescingCheckpointDraft;
    if (
      !draft ||
      typeof draft !== "object" ||
      typeof draft.tenantId !== "string" ||
      typeof draft.ref !== "string" ||
      typeof draft.commit !== "string" ||
      !draft.commit ||
      typeof draft.commitCount !== "number" ||
      !draft.changes
    ) {
      throw new Error("invalid coalescing checkpoint draft");
    }
    const seq = this.nextRepoEventSeqSync();
    const eventId = buildRepoCheckpointEventId(lineage, seq, draft.commit);
    const coalesced = draft.commitCount > 1;
    const windowMs = coalesced ? Math.max(0, draft.createdAt - Number(row.opened_at)) : undefined;
    const data: Omit<RepoCheckpointEventData, "repoId"> = {
      lineage,
      tenantId: draft.tenantId,
      ref: draft.ref,
      commit: draft.commit,
      parentCommit: draft.parentCommit,
      ...(coalesced ? { firstCommit: draft.firstCommit } : {}),
      commitCount: draft.commitCount,
      seq,
      source: draft.source,
      ...(draft.actor ? { actor: draft.actor } : {}),
      changes: draft.changes,
      coalesced,
      ...(coalesced && windowMs !== undefined ? { windowMs } : {}),
    };
    const sealed: SealedRepoEvent = {
      eventId,
      eventType: REPO_EVENT_CHECKPOINT,
      tenantId: draft.tenantId,
      lineage,
      createdAt: draft.createdAt,
      data,
    };
    this.sql.exec(`DELETE FROM repo_event_outbox WHERE row_key = ?`, row.row_key);
    this.sql.exec(
      `INSERT OR IGNORE INTO repo_event_outbox (row_key, event_id, event_type, ref, status, seq, payload_json, opened_at, due_at, attempts, next_attempt_at)
       VALUES (?, ?, ?, ?, 'ready', ?, ?, ?, ?, 0, ?)`,
      eventId,
      eventId,
      REPO_EVENT_CHECKPOINT,
      draft.ref,
      seq,
      JSON.stringify(sealed),
      row.opened_at,
      now,
      now,
    );
  }

  private recordRestoredEventSync(input: {
    lineage: string;
    tenantId: string;
    ref: string;
    commit: string;
    previousCommit: string;
    targetCommit: string;
    source: "api" | "agent";
    actor?: string;
    now: number;
  }): boolean {
    if (this.isInternalLineage()) return false;
    const restoredMuted = this.repoEventsMutedAt("restored", input.now);
    const checkpointMuted = this.repoEventsMutedAt("checkpoint", input.now);
    if (restoredMuted && checkpointMuted) return false;
    let sealedOpenCheckpoint = false;
    const openCheckpoint = this.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT * FROM repo_event_outbox WHERE row_key = ? AND status = 'coalescing' LIMIT 1`,
        `chk:${input.ref}`,
      )
      .toArray()[0] as unknown as RepoEventOutboxRow | undefined;
    if (openCheckpoint) {
      try {
        this.sealCoalescingRowSync(openCheckpoint, input.lineage, input.now);
        sealedOpenCheckpoint = true;
      } catch {
        this.sql.exec(`DELETE FROM repo_event_outbox WHERE row_key = ?`, openCheckpoint.row_key);
      }
    }
    if (restoredMuted) return sealedOpenCheckpoint;
    const seq = this.nextRepoEventSeqSync();
    const eventId = buildRepoRestoredEventId(input.lineage, seq, input.commit);
    const data: Omit<RepoRestoredEventData, "repoId"> = {
      lineage: input.lineage,
      tenantId: input.tenantId,
      ref: input.ref,
      commit: input.commit,
      parentCommit: input.previousCommit,
      previousCommit: input.previousCommit,
      targetCommit: input.targetCommit,
      seq,
      source: input.source,
      ...(input.actor ? { actor: input.actor } : {}),
    };
    const sealed: SealedRepoEvent = {
      eventId,
      eventType: REPO_EVENT_RESTORED,
      tenantId: input.tenantId,
      lineage: input.lineage,
      createdAt: input.now,
      data,
    };
    const blockedUntil = this.repoEventsHandoffBlockedUntil(input.now);
    const nextAttemptAt = blockedUntil ?? input.now;
    this.sql.exec(
      `INSERT OR IGNORE INTO repo_event_outbox (row_key, event_id, event_type, ref, status, seq, payload_json, opened_at, due_at, attempts, next_attempt_at)
       VALUES (?, ?, ?, ?, 'ready', ?, ?, ?, ?, 0, ?)`,
      eventId,
      eventId,
      REPO_EVENT_RESTORED,
      input.ref,
      seq,
      JSON.stringify(sealed),
      input.now,
      input.now,
      nextAttemptAt,
    );
    return true;
  }

  protected async flushDueRepoEvents(now = Date.now()): Promise<{ hadError: boolean }> {
    if (this.repoEventFlushInFlight) {
      return this.repoEventFlushInFlight;
    }
    const run = (async (): Promise<{ hadError: boolean }> => {
      let hadError = false;
      for (;;) {
        const meta = this.getLineageMeta();
        if (!meta) {
          this.sql.exec(`DELETE FROM repo_event_outbox`);
          return { hadError: false };
        }
        const flushNow = Math.max(now, Date.now());
        if (this.repoEventsHandoffBlockedUntil(flushNow) !== null) {
          // Leave due coalescing rows open and defer ready batches until the lineage-wide missing-method window elapses.
          break;
        }
        const batch: Array<{ rowKey: string; attempts: number; openedAt: number; event: SealedRepoEvent }> = [];
        this.ctx.storage.transactionSync(() => {
          const dueCoalescing = this.sql
            .exec<Record<string, SqlStorageValue>>(
              `SELECT * FROM repo_event_outbox WHERE status = 'coalescing' AND due_at <= ? ORDER BY opened_at ASC`,
              flushNow,
            )
            .toArray() as unknown as RepoEventOutboxRow[];
          for (const row of dueCoalescing) {
            try {
              this.sealCoalescingRowSync(row, meta.lineage, flushNow);
            } catch (err) {
              this.dropCorruptRepoEventRowSync(meta, row, "coalesce_seal", err);
            }
          }
          const ready = this.sql
            .exec<Record<string, SqlStorageValue>>(
              `SELECT * FROM repo_event_outbox WHERE status = 'ready' AND next_attempt_at <= ? ORDER BY COALESCE(seq, 0) ASC, opened_at ASC LIMIT 20`,
              flushNow,
            )
            .toArray() as unknown as RepoEventOutboxRow[];
          if (!ready.length) return;
          const claimUntil = flushNow + 60_000;
          for (const row of ready) {
            try {
              const parsed = JSON.parse(row.payload_json) as SealedRepoEvent | null;
              if (
                !parsed ||
                typeof parsed !== "object" ||
                typeof parsed.eventId !== "string" ||
                !parsed.eventId ||
                (parsed.eventType !== REPO_EVENT_CHECKPOINT && parsed.eventType !== REPO_EVENT_RESTORED) ||
                typeof parsed.data !== "object" ||
                !parsed.data
              ) {
                throw new Error("invalid sealed repo event shape");
              }
              this.sql.exec(
                `UPDATE repo_event_outbox SET next_attempt_at = ?, attempts = attempts + 1 WHERE row_key = ?`,
                claimUntil,
                row.row_key,
              );
              batch.push({
                rowKey: row.row_key,
                attempts: Number(row.attempts),
                openedAt: Number(row.opened_at),
                event: parsed,
              });
            } catch (err) {
              this.dropCorruptRepoEventRowSync(meta, row, "ready_parse", err);
            }
          }
        });
        if (!batch.length) break;

        try {
          const res = await this.deliverRepoEventsToTenant(meta.tenant_id, batch.map((b) => b.event));
          this.ctx.storage.transactionSync(() => {
            for (const item of batch) {
              this.sql.exec(`DELETE FROM repo_event_outbox WHERE row_key = ?`, item.rowKey);
            }
            this.ctx.storage.kv.delete(REPO_EVENTS_HANDOFF_BLOCKED_UNTIL_KEY);
            if (res && typeof res === "object" && res.subscribed) {
              const offUntil = Date.now() + this.repoEventsNoSubscriberTtlMs();
              if (res.subscribed.checkpoint) {
                this.ctx.storage.kv.delete(REPO_EVENTS_OFF_CHECKPOINT_KEY);
              } else {
                this.ctx.storage.kv.put(REPO_EVENTS_OFF_CHECKPOINT_KEY, offUntil);
              }
              if (res.subscribed.restored) {
                this.ctx.storage.kv.delete(REPO_EVENTS_OFF_RESTORED_KEY);
              } else {
                this.ctx.storage.kv.put(REPO_EVENTS_OFF_RESTORED_KEY, offUntil);
              }
            }
          });
        } catch (err) {
          hadError = true;
          if (isMissingRpcMethod(err, "emitRepoEvents")) {
            const errNow = Date.now();
            const maxAgeMs = this.repoEventMissingMethodMaxAgeMs();
            const retryDelayMs = this.repoEventMissingMethodRetryMs();
            this.ctx.storage.transactionSync(() => {
              let deferredAny = false;
              const retryAt = errNow + retryDelayMs;
              for (const item of batch) {
                if (errNow - item.openedAt >= maxAgeMs) {
                  this.sql.exec(`DELETE FROM repo_event_outbox WHERE row_key = ?`, item.rowKey);
                  console.error(JSON.stringify({
                    event: "repo_event_handoff_dropped",
                    reason: "missing_rpc_method_expired",
                    tenantId: meta.tenant_id,
                    lineage: meta.lineage,
                    eventId: item.event.eventId,
                    eventType: item.event.eventType,
                    ageMs: errNow - item.openedAt,
                    error: err instanceof Error ? err.message : String(err),
                  }));
                  this.recordRepoEventCriticalSignal(
                    meta.tenant_id,
                    `repo event ${item.event.eventType} ${item.event.eventId} dropped after ${Math.round((errNow - item.openedAt) / 1000)}s (TenantDO missing emitRepoEvents)`,
                  );
                } else {
                  deferredAny = true;
                  // Undo the claim attempt increment so deferred TenantDO rollout skew does not burn the 12-attempt budget.
                  this.sql.exec(
                    `UPDATE repo_event_outbox SET attempts = ?, next_attempt_at = ? WHERE row_key = ?`,
                    item.attempts,
                    retryAt,
                    item.rowKey,
                  );
                }
              }
              if (deferredAny) {
                // Defer every ready row on this lineage and record a lineage-wide cooldown so backlogged rows never amplify RPC traffic.
                this.sql.exec(
                  `UPDATE repo_event_outbox SET next_attempt_at = ? WHERE status = 'ready' AND next_attempt_at < ?`,
                  retryAt,
                  retryAt,
                );
                this.ctx.storage.kv.put(REPO_EVENTS_HANDOFF_BLOCKED_UNTIL_KEY, retryAt);
                console.warn(JSON.stringify({
                  event: "repo_event_handoff_deferred",
                  reason: "missing_rpc_method",
                  tenantId: meta.tenant_id,
                  lineage: meta.lineage,
                  batchSize: batch.length,
                  retryAt,
                }));
              }
            });
            break;
          } else {
            const errNow = Date.now();
            this.ctx.storage.transactionSync(() => {
              for (const item of batch) {
                const nextAttemptCount = item.attempts + 1;
                if (nextAttemptCount >= REPO_EVENT_HANDOFF_MAX_ATTEMPTS) {
                  this.sql.exec(`DELETE FROM repo_event_outbox WHERE row_key = ?`, item.rowKey);
                  console.error(JSON.stringify({
                    event: "repo_event_handoff_dropped",
                    tenantId: meta.tenant_id,
                    lineage: meta.lineage,
                    eventId: item.event.eventId,
                    eventType: item.event.eventType,
                    attempts: nextAttemptCount,
                    error: err instanceof Error ? err.message : String(err),
                  }));
                  this.recordRepoEventCriticalSignal(
                    meta.tenant_id,
                    `repo event ${item.event.eventType} ${item.event.eventId} after ${nextAttemptCount} attempts`,
                  );
                } else {
                  const retryAt = errNow + repoEventHandoffBackoffMs(nextAttemptCount);
                  this.sql.exec(
                    `UPDATE repo_event_outbox SET next_attempt_at = ? WHERE row_key = ?`,
                    retryAt,
                    item.rowKey,
                  );
                }
              }
            });
            break;
          }
        }
        if (batch.length < 20) break;
      }
      const nextAt = this.nextRepoEventAlarmTarget(hadError);
      if (nextAt !== null) {
        await this.armAlarmNoLaterThan(nextAt);
      }
      return { hadError };
    })();
    this.repoEventFlushInFlight = run;
    try {
      return await run;
    } finally {
      if (this.repoEventFlushInFlight === run) {
        this.repoEventFlushInFlight = null;
      }
    }
  }

  /** Seals any open coalescing checkpoints and makes one bounded best-effort handoff before lineage deletion. */
  private async flushPendingRepoEventsBeforeDelete(): Promise<void> {
    const meta = this.getLineageMeta();
    if (!meta) return;
    if (this.sql.exec(`SELECT 1 FROM repo_event_outbox LIMIT 1`).toArray().length === 0) return;

    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const coalescing = this.sql
        .exec<Record<string, SqlStorageValue>>(
          `SELECT * FROM repo_event_outbox WHERE status = 'coalescing' ORDER BY opened_at ASC`,
        )
        .toArray() as unknown as RepoEventOutboxRow[];
      for (const row of coalescing) {
        try {
          this.sealCoalescingRowSync(row, meta.lineage, now);
        } catch (err) {
          this.dropCorruptRepoEventRowSync(meta, row, "delete_seal", err);
        }
      }
      this.sql.exec(`UPDATE repo_event_outbox SET next_attempt_at = ? WHERE status = 'ready'`, now);
    });
    try {
      await withTimeout(
        async () => {
          if (this.repoEventFlushInFlight) await this.repoEventFlushInFlight.catch(() => {});
          return this.flushDueRepoEvents(now);
        },
        REPO_EVENT_DELETE_FLUSH_TIMEOUT_MS,
        "flush pending repo events before delete",
      );
    } catch (err) {
      console.warn(
        "camelfs: best-effort repo event flush before delete failed",
        meta.lineage,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  // ---- Storage maintenance ----

  private lastMaintenanceAt(): number {
    return Number(this.ctx.storage.kv.get(LAST_MAINTENANCE_KEY) ?? 0);
  }

  /** A positive integer env override (tests only), else `dflt`. */
  private intOverride(v: string | undefined, dflt: number): number {
    const n = Number(v);
    return v !== undefined && v !== "" && Number.isInteger(n) && n > 0 ? n : dflt;
  }

  /** Budgets are constants in production; the env overrides exist so tests can exercise pruning. */
  private storageBudgets(): { hotBlobs: number; metaObjects: number; sumMin: number } {
    const num = (v: string | undefined, dflt: number): number => {
      const n = Number(v);
      return v !== undefined && v !== "" && Number.isFinite(n) && n >= 0 ? n : dflt;
    };
    return {
      hotBlobs: num(this.env.CAMELFS_LINEAGE_HOT_BLOBS_BUDGET_BYTES, HOT_BLOBS_BUDGET_BYTES),
      metaObjects: num(this.env.CAMELFS_LINEAGE_META_OBJECTS_BUDGET_BYTES, META_OBJECTS_BUDGET_BYTES),
      sumMin: num(this.env.CAMELFS_LINEAGE_MAINTENANCE_MIN_BYTES, MAINTENANCE_SUM_MIN_BYTES),
    };
  }

  /** Arms the alarm for the next maintenance slot when the file is big enough to need one. */
  private scheduleMaintenanceAlarm(): void {
    if (this.sql.databaseSize < this.storageBudgets().sumMin) return;
    const at = Math.max(this.lastMaintenanceAt() + MAINTENANCE_INTERVAL_MS, Date.now() + 1000);
    this.ctx.waitUntil(
      this.armAlarmNoLaterThan(at).catch((err) => console.error("camelfs: schedule maintenance alarm", err)),
    );
  }

  async storageStats(): Promise<CamelFsLineageStorageStats> {
    const meta = this.requireLineage();
    const one = <T>(sql: string): T => (this.sql.exec(sql).toArray() as unknown as T[])[0];
    const hot = one<{ n: number; b: number }>(`SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM hot_blobs`);
    const metaRows = one<{ n: number; b: number }>(
      `SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM meta_objects`,
    );
    const receipts = one<{ n: number }>(`SELECT COUNT(*) AS n FROM exec_receipts`);
    const vms = one<{ n: number; running: number }>(
      `SELECT COUNT(*) AS n, COALESCE(SUM(state = 'running'), 0) AS running FROM vms`,
    );
    const commits = one<{ n: number }>(`SELECT COUNT(*) AS n FROM commit_index`);
    const budgets = this.storageBudgets();
    return {
      lineage: meta.lineage,
      databaseSizeBytes: this.sql.databaseSize,
      hotBlobs: { rows: Number(hot.n), bytes: Number(hot.b), budgetBytes: budgets.hotBlobs },
      metaObjects: { rows: Number(metaRows.n), bytes: Number(metaRows.b), budgetBytes: budgets.metaObjects },
      execReceipts: { rows: Number(receipts.n) },
      vms: { rows: Number(vms.n), running: Number(vms.running) },
      commitIndex: { rows: Number(commits.n) },
      outboxPending: this.countOutbox(),
      lastMaintenanceAt: this.lastMaintenanceAt(),
      warnBytes: STORAGE_WARN_BYTES,
      errorBytes: STORAGE_ERROR_BYTES,
    };
  }

  /**
   * Prunes what is safe to drop and reports the file size. hot_blobs and meta_objects are caches
   * over R2 (rows still in r2_outbox are the only copy and are kept; a current ref's tree and
   * commit and a running VM's head commit are kept for speed); exec_receipts only need to outlive
   * a retry; stopped/lost VM rows are history. Bounded per run; the alarm comes back for the rest.
   */
  async runStorageMaintenance(opts?: { force?: boolean }): Promise<{
    ran: boolean;
    deleted: { hotBlobs: number; metaObjects: number; execReceipts: number; vms: number };
    databaseSizeBytes: number;
  }> {
    const now = Date.now();
    const deleted = { hotBlobs: 0, metaObjects: 0, execReceipts: 0, vms: 0 };
    if (!opts?.force && now - this.lastMaintenanceAt() < MAINTENANCE_INTERVAL_MS) {
      return { ran: false, deleted, databaseSizeBytes: this.sql.databaseSize };
    }
    this.ctx.storage.kv.put(LAST_MAINTENANCE_KEY, now);

    deleted.execReceipts = this.sql.exec(
      `DELETE FROM exec_receipts WHERE created_at < ?`,
      now - EXEC_RECEIPTS_TTL_MS,
    ).rowsWritten;
    this.sql.exec(`DELETE FROM exec_receipt_outputs WHERE created_at < ?`, now - EXEC_RECEIPTS_TTL_MS);
    // A VM that stopped or was lost has no daemon to tell.
    this.sql.exec(`DELETE FROM pending_acks WHERE vm_id NOT IN (SELECT vm_id FROM vms WHERE state = 'running')`);
    deleted.vms = this.sql.exec(
      `DELETE FROM vms WHERE state != 'running' AND last_active_at < ?`,
      now - VM_ROWS_TTL_MS,
    ).rowsWritten;

    const budgets = this.storageBudgets();
    let budgetLeft = MAINTENANCE_MAX_DELETES_PER_RUN;
    if (this.sql.databaseSize >= budgets.sumMin) {
      const hotBytes = Number(
        (this.sql.exec(`SELECT COALESCE(SUM(size), 0) AS b FROM hot_blobs`).toArray() as unknown as Array<{ b: number }>)[0].b,
      );
      let excess = hotBytes - budgets.hotBlobs;
      while (excess > 0 && budgetLeft > 0) {
        const victims = this.sql
          .exec(
            `SELECT hash, size FROM hot_blobs
             WHERE hash NOT IN (SELECT hash FROM r2_outbox)
             ORDER BY updated_at ASC, rowid ASC LIMIT ?`,
            Math.min(500, budgetLeft),
          )
          .toArray() as unknown as Array<{ hash: string; size: number }>;
        if (victims.length === 0) break;
        this.ctx.storage.transactionSync(() => {
          for (const v of victims) {
            if (excess <= 0) break;
            this.sql.exec(`DELETE FROM hot_blobs WHERE hash = ?`, v.hash);
            excess -= Number(v.size);
            budgetLeft--;
            deleted.hotBlobs++;
          }
        });
      }

      const metaBytes = Number(
        (this.sql.exec(`SELECT COALESCE(SUM(size), 0) AS b FROM meta_objects`).toArray() as unknown as Array<{ b: number }>)[0].b,
      );
      excess = metaBytes - budgets.metaObjects;
      while (excess > 0 && budgetLeft > 0) {
        const victims = this.sql
          .exec(
            `SELECT hash, size, LENGTH(json_body) AS len FROM meta_objects
             WHERE hash NOT IN (SELECT hash FROM r2_outbox)
               AND hash NOT IN (SELECT tree_hash FROM refs)
               AND hash NOT IN (SELECT commit_hash FROM refs)
               AND hash NOT IN (SELECT head_commit FROM vms WHERE state = 'running')
             ORDER BY created_at ASC, rowid ASC LIMIT ?`,
            Math.min(500, budgetLeft),
          )
          .toArray() as unknown as Array<{ hash: string; size: number; len: number }>;
        if (victims.length === 0) break;
        this.ctx.storage.transactionSync(() => {
          for (const v of victims) {
            if (excess <= 0) break;
            this.sql.exec(`DELETE FROM meta_objects WHERE hash = ?`, v.hash);
            // Legacy rows carry size 0; count their real length so the loop terminates.
            excess -= Number(v.size) || Number(v.len);
            budgetLeft--;
            deleted.metaObjects++;
          }
        });
      }
    }

    const size = this.sql.databaseSize;
    const total = deleted.hotBlobs + deleted.metaObjects + deleted.execReceipts + deleted.vms;
    const report = {
      event: "camelfs_lineage_storage",
      lineage: this.getLineageMeta()?.lineage ?? null,
      databaseSizeBytes: size,
      deleted,
      pruneBudgetExhausted: budgetLeft === 0,
    };
    if (size >= STORAGE_ERROR_BYTES) {
      console.error(JSON.stringify({ ...report, level: "error", note: "lineage SQLite near the 10 GB cap" }));
    } else if (size >= STORAGE_WARN_BYTES) {
      console.warn(JSON.stringify({ ...report, level: "warn" }));
    } else if (total > 0) {
      console.log(JSON.stringify(report));
    }
    if (budgetLeft === 0) this.scheduleMaintenanceAlarm();
    return { ran: true, deleted, databaseSizeBytes: size };
  }

  private indexCommits(hashes: string[]): void {
    for (const h of hashes) {
      if (h) this.sql.exec(`INSERT OR IGNORE INTO commit_index (hash) VALUES (?)`, h);
    }
  }

  private isIndexedCommit(hash: string): boolean {
    return (
      this.sql.exec(`SELECT 1 FROM commit_index WHERE hash = ? LIMIT 1`, hash).toArray().length > 0 ||
      this.sql.exec(`SELECT 1 FROM meta_objects WHERE hash = ? AND kind = 'commit' LIMIT 1`, hash).toArray().length > 0
    );
  }

  private async getCommitFast(hash: string): Promise<CommitObject> {
    const cached = this.sql
      .exec(`SELECT json_body FROM meta_objects WHERE hash = ? AND kind = 'commit'`, hash)
      .toArray() as unknown as Array<{ json_body: string }>;
    if (cached[0]) {
      return JSON.parse(cached[0].json_body) as CommitObject;
    }
    const c = await getCommit(this.bucket, hash);
    this.putMetaRow("commit", hash, JSON.stringify(c));
    return c;
  }

  private rememberTree(hash: string, entries: TreeEntry[], jsonBytes?: number): void {
    if (this.sql.exec(`SELECT 1 FROM indexed_blob_trees WHERE hash = ?`, hash).toArray().length === 0) {
      // Synchronous writes share the caller's storage transaction. Keep ownership after pruning.
      this.sql.exec(`INSERT OR IGNORE INTO blob_index (hash)
        SELECT json_extract(value, '$.hash') FROM json_each(?)
        WHERE json_extract(value, '$.type') IN ('file', 'symlink')
          AND length(json_extract(value, '$.hash')) = 64`, JSON.stringify(entries));
      this.sql.exec(`INSERT OR IGNORE INTO indexed_blob_trees (hash) VALUES (?)`, hash);
    }
    const bytes = jsonBytes ?? entries.length * TREE_ENTRY_EST_BYTES;
    const prev = this.treeCache.get(hash);
    if (prev) {
      this.treeCache.delete(hash);
      this.treeCacheBytes -= prev.bytes;
    }
    if (bytes > TREE_CACHE_MAX_TREE_BYTES) return; // too big to hold: parse per call
    while (
      this.treeCache.size > 0 &&
      (this.treeCache.size >= TREE_CACHE_MAX_TREES || this.treeCacheBytes + bytes > TREE_CACHE_MAX_BYTES)
    ) {
      const [oldestHash, oldest] = this.treeCache.entries().next().value as [string, CachedTree];
      this.treeCache.delete(oldestHash);
      this.treeCacheBytes -= oldest.bytes;
    }
    this.treeCache.set(hash, { entries, bytes });
    this.treeCacheBytes += bytes;
  }

  /** The tree's entries, parsed once per instance: memory, then SQLite JSON, then R2. Read-only. */
  private async getTreeFast(hash: string): Promise<TreeEntry[]> {
    if (!hash) return [];
    const inMemory = this.treeCache.get(hash);
    if (inMemory) {
      this.rememberTree(hash, inMemory.entries, inMemory.bytes); // refresh LRU position
      return inMemory.entries;
    }
    const cached = this.sql
      .exec(`SELECT json_body FROM meta_objects WHERE hash = ? AND kind = 'tree'`, hash)
      .toArray() as unknown as Array<{ json_body: string }>;
    if (cached[0]) {
      const entries = JSON.parse(cached[0].json_body) as TreeEntry[];
      this.rememberTree(hash, entries, cached[0].json_body.length);
      return entries;
    }
    const entries = await getTree(this.bucket, hash);
    const json = JSON.stringify(entries);
    this.putMetaRow("tree", hash, json);
    this.rememberTree(hash, entries, json.length);
    return entries;
  }

  /** One resumable operator inventory step; cursors advance only after TenantDO records the page. */
  async inventoryAbuseStorage(cursor?:{phase:"discover"|"objects";after?:string}):Promise<{
    done:boolean; cursor:{phase:"discover"|"objects";after?:string}; objects:Array<{key:string;bytes:number}>; skipped?:number;
  }> {
    this.requireLineage();
    this.sql.exec("CREATE TABLE IF NOT EXISTS abuse_inventory_commits(hash TEXT PRIMARY KEY, done INTEGER NOT NULL DEFAULT 0)");
    if(!cursor || cursor.phase==="discover") {
      this.sql.exec("INSERT OR IGNORE INTO abuse_inventory_commits(hash) SELECT hash FROM commit_index");
      this.sql.exec("INSERT OR IGNORE INTO abuse_inventory_commits(hash) SELECT commit_hash FROM refs");
      const page=this.sql.exec<{hash:string}>("SELECT hash FROM abuse_inventory_commits WHERE done=0 ORDER BY hash LIMIT 32").toArray();
      for(const {hash} of page) {
        const commit=await this.getCommitFast(hash);
        await this.getTreeFast(commit.tree);
        this.ctx.storage.transactionSync(()=>{
          for(const parent of commit.parents) this.sql.exec("INSERT OR IGNORE INTO abuse_inventory_commits(hash) VALUES(?)",parent);
          this.sql.exec("UPDATE abuse_inventory_commits SET done=1 WHERE hash=?",hash);
        });
      }
      const pending=this.sql.exec("SELECT 1 FROM abuse_inventory_commits WHERE done=0 LIMIT 1").toArray().length>0;
      return {done:false,cursor:{phase:pending?"discover":"objects"},objects:[]};
    }
    const hashes=this.sql.exec<{hash:string}>(`SELECT hash FROM (
      SELECT hash FROM abuse_inventory_commits UNION SELECT hash FROM indexed_blob_trees
      UNION SELECT hash FROM blob_index UNION SELECT hash FROM r2_outbox
    ) WHERE hash>? ORDER BY hash LIMIT 64`,cursor.after??"").toArray();
    const objects:Array<{key:string;bytes:number}>=[];
    let skipped=0;
    for(const {hash} of hashes) {
      const key=`objects/${hash.slice(0,2)}/${hash}`;
      const head=await this.env.CAMELFS_BUCKET!.head(key);
      if(head) objects.push({key,bytes:head.size});
      else {
        const pending=this.sql.exec<{bytes:number}>("SELECT LENGTH(data) bytes FROM r2_outbox WHERE hash=?",hash).toArray()[0];
        if(pending) objects.push({key,bytes:pending.bytes});
        else skipped++;
      }
    }
    return {done:hashes.length<64,cursor:{phase:"objects",after:hashes.at(-1)?.hash??cursor.after},objects,skipped};
  }

  private async admitObjects(objects: Array<{hash:string;data?:Uint8Array;size?:number}>, preserve=false):Promise<void> {
    const meta=this.requireLineage();
    const entries=objects.map(item=>({key:`objects/${item.hash.slice(0,2)}/${item.hash}`,bytes:item.size ?? item.data?.byteLength ?? 0}));
    if(preserve) await getTenantStub(this.env,meta.tenant_id).preserveAbuseStorage(entries);
    else await getTenantStub(this.env,meta.tenant_id).admitAbuseStorage(entries);
  }

  private getLineageMeta(): LineageRow | null {
    const rows = this.sql
      .exec(`SELECT lineage, tenant_id, default_ref, created_at FROM lineage_meta WHERE id = 1`)
      .toArray() as unknown as LineageRow[];
    return rows[0] ?? null;
  }

  private requireLineage(): LineageRow {
    const meta = this.getLineageMeta();
    if (!meta) {
      throw new ApiError(404, "not_found", "lineage not found");
    }
    return meta;
  }

  private rowToRefInfo(r: RefRow, now: number): CamelFsRefInfo {
    const info: CamelFsRefInfo = {
      name: r.name,
      commit: r.commit_hash,
      tree: r.tree_hash,
      updatedAt: r.updated_at,
    };
    if (r.lease_holder && r.lease_expires_at > now) {
      info.lease = {
        holder: r.lease_holder,
        epoch: r.lease_epoch,
        expiresAt: r.lease_expires_at,
      };
    }
    return info;
  }

  private getRefRow(name: string): RefRow | null {
    const rows = this.sql
      .exec(
        `SELECT name, commit_hash, tree_hash, updated_at, lease_holder, lease_epoch, lease_expires_at
         FROM refs WHERE name = ?`,
        name,
      )
      .toArray() as unknown as RefRow[];
    return rows[0] ?? null;
  }

  private getRunningVmByRef(refName: string): VmRow | null {
    const rows = this.sql
      .exec(`SELECT * FROM vms WHERE ref = ? AND state = 'running' LIMIT 1`, refName)
      .toArray() as unknown as VmRow[];
    return rows[0] ?? null;
  }

  /**
   * The read-only policies a write by `holder` must satisfy: the one its agent recorded (setHolderAccess) and the one
   * its running VM was mounted with. Restricted ones only; a write with no holder is not an agent's.
   */
  private holderPolicies(holder: string, runningVm: VmRow | null): WorkspaceAccess[] {
    if (!holder) return [];
    const out: WorkspaceAccess[] = [];
    const row = this.sql
      .exec<{ access_key: string }>(`SELECT access_key FROM holder_access WHERE holder = ?`, holder)
      .toArray()[0];
    if (row) out.push(accessFromKey(row.access_key));
    if (runningVm && runningVm.holder === holder) out.push(accessFromKey(runningVm.access_key));
    return out.filter(isRestricted);
  }

  private getVmRow(vmId: string): VmRow | null {
    const rows = this.sql
      .exec(`SELECT * FROM vms WHERE vm_id = ?`, vmId)
      .toArray() as unknown as VmRow[];
    return rows[0] ?? null;
  }

  private resolveRefName(at?: string): string | null {
    const target = (at ?? "").trim() || DEFAULT_REF;
    if (this.getRefRow(target)) return target;
    if (!target.startsWith("refs/") && target.length !== 64) {
      const qualified = `refs/heads/${target}`;
      if (this.getRefRow(qualified)) return qualified;
    }
    return null;
  }

  private async resolveCommit(refOrCommit?: string): Promise<{ hash: string; commit: CommitObject }> {
    const target = (refOrCommit ?? "").trim() || DEFAULT_REF;
    const candidates = target.startsWith("refs/") ? [target] : [target, `refs/heads/${target}`];
    for (const c of candidates) {
      const row = this.getRefRow(c);
      if (row) {
        const commit = await this.getCommitFast(row.commit_hash);
        return { hash: row.commit_hash, commit };
      }
    }
    if (target.length === 64) {
      const commit = await this.resolveLineageCommit(target);
      return { hash: target, commit };
    }
    throw new ApiError(404, "not_found", `ref or commit "${target}" not found`);
  }

  private async resolveLineageCommit(targetHash: string): Promise<CommitObject> {
    if (this.isIndexedCommit(targetHash)) {
      return this.getCommitFast(targetHash);
    }
    // Not indexed (a lineage from before commit_index existed): walk the history from the refs and
    // index everything visited so this is a one-time cost per lineage.
    const refs = this.sql.exec(`SELECT commit_hash FROM refs`).toArray() as unknown as Array<{
      commit_hash: string;
    }>;
    const queue = refs.map((r) => r.commit_hash);
    const seen = new Set<string>();
    let found: CommitObject | null = null;
    while (queue.length > 0) {
      const h = queue.shift()!;
      if (!h || seen.has(h)) continue;
      seen.add(h);
      const c = await this.getCommitFast(h);
      if (h === targetHash) found = c;
      for (const p of c.parents) {
        if (!seen.has(p)) queue.push(p);
      }
    }
    this.ctx.storage.transactionSync(() => this.indexCommits([...seen]));
    if (found) return found;
    throw new ApiError(404, "not_found", `commit "${targetHash}" not found in lineage`);
  }

  // ---- Repository / Lineage RPC methods ----

  private resolveExistingLineage(
    existing: LineageRow | null,
    req: {
      lineage: string;
      failIfExists?: boolean;
      forkedFrom?: string;
      shallowFork?: { sourceCommit: string; enqueueCommit?: boolean };
    },
    tenantId: string,
    defaultRef: string,
  ): {
    lineage: string;
    defaultRef: string;
    commit: string;
    tree: string;
    alreadyExisted?: boolean;
    handoverOpen?: boolean;
    shallow?: boolean;
  } | null {
    if (!existing) return null;
    if (req.shallowFork && req.forkedFrom) {
      const parent = this.ctx.storage.kv.get<ForkParentMeta>(FORK_PARENT_KEY);
      if (
        parent?.shallow === true &&
        existing.tenant_id === tenantId &&
        parent.tenantId === tenantId &&
        parent.lineage === req.forkedFrom &&
        parent.sourceCommit === req.shallowFork.sourceCommit &&
        existing.default_ref === defaultRef
      ) {
        const defRef = this.getRefRow(existing.default_ref);
        const commit = parent.initialCommit ?? defRef?.commit_hash;
        const tree = parent.initialTree ?? defRef?.tree_hash;
        if (!commit || !tree) throw new ApiError(500, "internal", "lineage missing default ref");
        return {
          lineage: existing.lineage,
          defaultRef: parent.initialRef ?? existing.default_ref,
          commit,
          tree,
          alreadyExisted: true,
          handoverOpen: parent.open,
          shallow: true,
        };
      }
      throw new ApiError(409, "cas_conflict", `target lineage "${req.lineage}" already exists`);
    }
    if (req.failIfExists) {
      throw new ApiError(409, "cas_conflict", `target lineage "${req.lineage}" already exists`);
    }
    const defRef = this.getRefRow(existing.default_ref);
    if (!defRef) throw new ApiError(500, "internal", "lineage missing default ref");
    return {
      lineage: existing.lineage,
      defaultRef: existing.default_ref,
      commit: defRef.commit_hash,
      tree: defRef.tree_hash,
    };
  }

  async createLineage(req: {
    lineage: string;
    tenantId?: string;
    initialCommit?: string;
    initialTree?: string;
    initialCommitObj?: CommitObject;
    initialTreeEntries?: TreeEntry[];
    defaultRef?: string;
    failIfExists?: boolean;
    /**
     * The lineage this one is forked from (forkLineage): the only one that may hand it objects (importPendingObjects),
     * until it closes the handover (finishForkImport).
     */
    forkedFrom?: string;
    /** True for internal non-workspace lineages (memory stores, dreams, staged files, swarm scratch forks). */
    internal?: boolean;
    /**
     * Set by shallow forkLineage so repeated calls with the same targetLineage, source lineage, source commit, ref,
     * and tenant are idempotent, and so a newly synthesized root commit is persisted to r2_outbox to flush to R2.
     */
    shallowFork?: {
      sourceCommit: string;
      enqueueCommit?: boolean;
    };
  }): Promise<{
    lineage: string;
    defaultRef: string;
    commit: string;
    tree: string;
    serverMs?: number;
    alreadyExisted?: boolean;
    handoverOpen?: boolean;
    shallow?: boolean;
  }> {
    const calledAt = Date.now();
    const defaultRef = (req.defaultRef ?? "").trim() || DEFAULT_REF;
    const tenantId = (req.tenantId ?? "").trim() || "default";
    const existingResult = this.resolveExistingLineage(this.getLineageMeta(), req, tenantId, defaultRef);
    if (existingResult) return existingResult;

    const now = Date.now();

    let treeHash = req.initialTree ?? "";
    let commitHash = req.initialCommit ?? "";
    let initTreeBytes: Uint8Array | null = null;
    let initCommitBytes: Uint8Array | null = null;
    let initCommitObj: CommitObject | null = req.initialCommitObj ?? null;
    let initTreeEntries: TreeEntry[] | null = req.initialTreeEntries ?? null;

    if (!commitHash) {
      initTreeEntries = [];
      initTreeBytes = encodeTreeBytes(initTreeEntries);
      treeHash = await hashObject("tree", initTreeBytes);
      initCommitObj = {
        tree: treeHash,
        parents: [],
        author: "system",
        message: "initial commit",
        createdAt: now,
      };
      initCommitBytes = encodeCommitBytes(initCommitObj);
      commitHash = await hashObject("commit", initCommitBytes);
    } else if (req.shallowFork?.enqueueCommit) {
      if (!initCommitObj) {
        throw new ApiError(400, "invalid_request", "shallowFork.enqueueCommit requires initialCommitObj");
      }
      initCommitBytes = encodeCommitBytes(initCommitObj);
      if ((await hashObject("commit", initCommitBytes)) !== commitHash) {
        throw new ApiError(400, "invalid_request", `createLineage: initialCommit ${commitHash} does not match initialCommitObj`);
      }
    }

    const storageObjects: Array<{ key: string; bytes: number }> = [];
    if (initTreeBytes) storageObjects.push({ key: `objects/${treeHash.slice(0, 2)}/${treeHash}`, bytes: initTreeBytes.byteLength });
    if (initCommitBytes) storageObjects.push({ key: `objects/${commitHash.slice(0, 2)}/${commitHash}`, bytes: initCommitBytes.byteLength });
    if (storageObjects.length > 0) {
      await getTenantStub(this.env, tenantId).admitAbuseStorage(storageObjects);
      // Re-check after awaiting admission so concurrent creates never race on INSERT INTO lineage_meta.
      // Low 9: a losing concurrent create racer has already paid ~200 B of admission for its synthesized root commit,
      // which is negligible compared to tracking/reversing per-attempt admission here.
      const racedResult = this.resolveExistingLineage(this.getLineageMeta(), req, tenantId, defaultRef);
      if (racedResult) return racedResult;
    }

    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO lineage_meta (id, lineage, tenant_id, default_ref, created_at)
         VALUES (1, ?, ?, ?, ?)`,
        req.lineage,
        tenantId,
        defaultRef,
        now,
      );
      this.sql.exec(
        `INSERT INTO refs (name, commit_hash, tree_hash, updated_at, lease_holder, lease_epoch, lease_expires_at)
         VALUES (?, ?, ?, ?, NULL, 0, 0)`,
        defaultRef,
        commitHash,
        treeHash,
        now,
      );
      if (initTreeEntries) {
        this.putMetaRow("tree", treeHash, JSON.stringify(initTreeEntries));
        this.rememberTree(treeHash, initTreeEntries);
      }
      if (initCommitObj) {
        this.putMetaRow("commit", commitHash, JSON.stringify(initCommitObj));
      }
      this.indexCommits([commitHash]);
      if (req.internal) this.ctx.storage.kv.put(REPO_EVENTS_MODE_KEY, "off");
      if (req.forkedFrom) {
        const parentMeta: ForkParentMeta = req.shallowFork
          ? {
              lineage: req.forkedFrom,
              tenantId,
              open: true,
              shallow: true,
              sourceCommit: req.shallowFork.sourceCommit,
              initialCommit: commitHash,
              initialTree: treeHash,
              initialRef: defaultRef,
            }
          : { lineage: req.forkedFrom, tenantId, open: true };
        this.ctx.storage.kv.put(FORK_PARENT_KEY, parentMeta);
      }
      if (initTreeBytes) {
        this.sql.exec(
          `INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, 'tree', ?, ?)`,
          treeHash,
          initTreeBytes,
          now,
        );
      }
      if (initCommitBytes) {
        this.sql.exec(
          `INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, 'commit', ?, ?)`,
          commitHash,
          initCommitBytes,
          now,
        );
      }
    });

    if (initTreeBytes || initCommitBytes) {
      this.triggerAsyncOutboxFlush();
    }

    return {
      lineage: req.lineage,
      defaultRef,
      commit: commitHash,
      tree: treeHash,
      serverMs: Date.now() - calledAt,
      ...(req.shallowFork ? { shallow: true } : {}),
    };
  }

  async deleteLineage(): Promise<{ deleted: boolean }> {
    if (lineageBindingPending(this.env)) refuseBindingPending(this.ctx, "lineage", this.bindingPending, "deleteLineage");
    this.requireLineage();
    const runningVms = this.sql
      .exec(`SELECT vm_id FROM vms WHERE state = 'running'`)
      .toArray() as unknown as Array<{ vm_id: string }>;
    for (const vm of runningVms) {
      await this.retireVm(vm.vm_id, {
        tenantId: this.requireLineage().tenant_id,
        containerMode: "unmount_and_destroy",
        logLabel: "destroy container on lineage delete",
      });
    }
    await this.flushPendingRepoEventsBeforeDelete();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`DELETE FROM exec_receipts`);
      this.sql.exec(`DELETE FROM exec_receipt_outputs`);
      this.sql.exec(`DELETE FROM pending_acks`);
      this.sql.exec(`DELETE FROM vms`);
      this.sql.exec(`DELETE FROM refs`);
      this.sql.exec(`DELETE FROM lineage_meta`);
      this.ctx.storage.kv.delete(FORK_PARENT_KEY);
      this.sql.exec(`DELETE FROM r2_outbox`);
      this.sql.exec(`DELETE FROM hot_blobs`);
      this.sql.exec(`DELETE FROM meta_objects`);
      this.sql.exec(`DELETE FROM commit_index`);
      this.sql.exec(`DELETE FROM blob_index`);
      this.sql.exec(`DELETE FROM indexed_blob_trees`);
      this.sql.exec(`DELETE FROM gc_registered`);
      this.sql.exec(`DELETE FROM repo_event_outbox`);
      this.sql.exec(`DELETE FROM repo_event_state`);
      this.sql.exec(`DROP TABLE IF EXISTS gc_backfill_commits`);
      this.sql.exec(`DROP TABLE IF EXISTS gc_backfill_hashes`);
      this.ctx.storage.kv.delete(GC_LINEAGE_NOTED_KEY);
      this.ctx.storage.kv.delete(GC_BACKFILL_KEY);
      this.ctx.storage.kv.delete(REPO_EVENTS_MODE_KEY);
      this.ctx.storage.kv.delete(REPO_EVENTS_OFF_CHECKPOINT_KEY);
      this.ctx.storage.kv.delete(REPO_EVENTS_OFF_RESTORED_KEY);
      this.ctx.storage.kv.delete("repo_events_off_until");
      this.ctx.storage.kv.delete(REPO_EVENTS_HANDOFF_BLOCKED_UNTIL_KEY);
    });
    this.treeCache.clear();
    this.treeCacheBytes = 0;
    return { deleted: true };
  }

  // ---- Object index (object-index.ts): owners, purge, backfill ----

  /**
   * Records this lineage's tenant as an owner of `items` in the object index, for those not recorded yet
   * (gc_registered). Called before any of them is put to R2 or deduplicated against R2; throws when the index refuses
   * or fails, and the caller then does not write. The first call also tells the index's control instance which tenant
   * this lineage belongs to. A no-op without the index binding (nothing is ever swept then).
   */
  private async gcRegister(items: GcItem[]): Promise<void> {
    if (!gcIndexNamespace(this.env) || items.length === 0) return;
    const meta = this.requireLineage();
    const seen = new Set<string>();
    const todo: GcItem[] = [];
    for (const it of items) {
      if (seen.has(it.hash)) continue;
      seen.add(it.hash);
      if (this.sql.exec(`SELECT 1 FROM gc_registered WHERE hash = ?`, it.hash).toArray().length === 0) todo.push(it);
    }
    const noteLineage = !this.ctx.storage.kv.get(GC_LINEAGE_NOTED_KEY);
    if (todo.length === 0 && !noteLineage) return;
    await Promise.all([
      registerObjects(this.env, meta.tenant_id, todo),
      noteLineage ? gcControl(this.env).noteLineage(meta.tenant_id, meta.lineage) : Promise.resolve(),
    ]);
    // Only for the lineage that registered them: deleted meanwhile, it records nothing.
    if (this.getLineageMeta()?.lineage !== meta.lineage) return;
    this.ctx.storage.transactionSync(() => {
      for (const it of todo) this.sql.exec(`INSERT OR IGNORE INTO gc_registered (hash) VALUES (?)`, it.hash);
      if (noteLineage) this.ctx.storage.kv.put(GC_LINEAGE_NOTED_KEY, 1);
    });
  }

  /**
   * A tenant purge deletes this lineage (object-index.ts), only when it is that tenant's: another tenant's lineage, or
   * one already gone, is left as it is.
   */
  async deleteLineageForPurge(tenantId: string): Promise<{ deleted: boolean; reason?: "missing" | "other_tenant" }> {
    const meta = this.getLineageMeta();
    if (!meta) return { deleted: false, reason: "missing" };
    if (meta.tenant_id !== tenantId) return { deleted: false, reason: "other_tenant" };
    await this.deleteLineage();
    return { deleted: true };
  }

  /**
   * One bounded step of this lineage's object index backfill: records its tenant as the owner of every object it
   * references (all commits reachable from its refs, its commit index and running VMs, their trees and files, and
   * everything in its outbox, hot cache, object cache and blob index). Objects written from now on register as they
   * are written. Resumable: call until `done`. A tree or commit missing from R2 is counted in `skipped`; any other
   * failure throws and the step is retried. When done, the control instance records this object id.
   */
  async gcBackfillStep(opts?: { restart?: boolean }): Promise<{ done: boolean; phase: string; registered: number; skipped: number; lineage: string | null; tenant: string | null; objects: number }> {
    if (lineageBindingPending(this.env)) refuseBindingPending(this.ctx, "lineage", this.bindingPending, "gcBackfillStep");
    if (!gcIndexNamespace(this.env)) throw new ApiError(503, "camelfs_gc_not_configured", "CAMELFS_OBJECT_INDEX_DO is not bound on the camelfs Worker");
    if (!this.env.CAMELFS_BUCKET) throw new ApiError(503, "camelfs_not_configured", "CAMELFS_BUCKET R2 binding is not configured");
    const bucket = this.env.CAMELFS_BUCKET;
    const objectId = this.ctx.id.toString();
    const meta = this.getLineageMeta();
    if (!meta) {
      // Never created, or deleted: it references nothing.
      await gcControl(this.env).noteBackfilled(objectId, null, null, 0);
      return { done: true, phase: "empty", registered: 0, skipped: 0, lineage: null, tenant: null, objects: 0 };
    }
    type State = { phase: "walk" | "register" | "done"; after?: string; skipped: number; registered: number; objects?: number };
    let state = this.ctx.storage.kv.get<State>(GC_BACKFILL_KEY);
    if (!state || opts?.restart) {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(`DROP TABLE IF EXISTS gc_backfill_commits`);
        this.sql.exec(`DROP TABLE IF EXISTS gc_backfill_hashes`);
        this.sql.exec(`CREATE TABLE gc_backfill_commits (hash TEXT PRIMARY KEY, done INTEGER NOT NULL DEFAULT 0)`);
        this.sql.exec(`CREATE TABLE gc_backfill_hashes (hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL DEFAULT -1)`);
        this.sql.exec(`INSERT OR IGNORE INTO gc_backfill_commits (hash) SELECT commit_hash FROM refs WHERE length(commit_hash) = 64`);
        this.sql.exec(`INSERT OR IGNORE INTO gc_backfill_commits (hash) SELECT hash FROM commit_index WHERE length(hash) = 64`);
        this.sql.exec(`INSERT OR IGNORE INTO gc_backfill_commits (hash) SELECT head_commit FROM vms WHERE length(head_commit) = 64`);
        state = { phase: "walk", skipped: 0, registered: 0 };
        this.ctx.storage.kv.put(GC_BACKFILL_KEY, state);
      });
    }
    const st = state!;
    const out = (done: boolean) => ({ done, phase: st.phase, registered: st.registered, skipped: st.skipped, lineage: meta.lineage, tenant: meta.tenant_id, objects: st.objects ?? 0 });
    if (st.phase === "done") {
      await gcControl(this.env).noteBackfilled(objectId, meta.lineage, meta.tenant_id, st.objects ?? 0);
      return out(true);
    }
    const missing = (err: unknown) => err instanceof ApiError && err.status === 404;
    if (st.phase === "walk") {
      const page = this.sql.exec<{ hash: string }>(
        `SELECT hash FROM gc_backfill_commits WHERE done = 0 ORDER BY hash LIMIT ?`, GC_BACKFILL_COMMITS_PER_STEP,
      ).toArray();
      let treeBytes = 0;
      for (const { hash } of page) {
        if (treeBytes > GC_BACKFILL_TREE_BYTES) break;
        const found: Array<{ hash: string; bytes: number }> = [];
        const parents: string[] = [];
        let skipped = 0;
        try {
          const cached = this.sql.exec<{ json_body: string }>(`SELECT json_body FROM meta_objects WHERE hash = ? AND kind = 'commit'`, hash).toArray()[0];
          const commit = cached ? (JSON.parse(cached.json_body) as CommitObject) : await getCommit(bucket, hash);
          found.push({ hash, bytes: encodeCommitBytes(commit).byteLength });
          for (const p of commit.parents ?? []) if (/^[0-9a-f]{64}$/.test(p)) parents.push(p);
          if (commit.tree) {
            try {
              const cachedTree = this.sql.exec<{ json_body: string }>(`SELECT json_body FROM meta_objects WHERE hash = ? AND kind = 'tree'`, commit.tree).toArray()[0];
              const entries = cachedTree ? (JSON.parse(cachedTree.json_body) as TreeEntry[]) : await getTree(bucket, commit.tree);
              treeBytes += cachedTree?.json_body.length ?? entries.length * 120;
              found.push({ hash: commit.tree, bytes: encodeTreeBytes(entries).byteLength });
              for (const e of entries) {
                if ((e.type === "file" || e.type === "symlink") && /^[0-9a-f]{64}$/.test(e.hash)) found.push({ hash: e.hash, bytes: Number(e.size) >= 0 ? Number(e.size) : -1 });
              }
            } catch (err) {
              if (!missing(err)) throw err;
              skipped++;
            }
          }
        } catch (err) {
          if (!missing(err)) throw err;
          skipped++;
        }
        this.ctx.storage.transactionSync(() => {
          for (const f of found) this.sql.exec(`INSERT OR IGNORE INTO gc_backfill_hashes (hash, bytes) VALUES (?, ?)`, f.hash, f.bytes);
          for (const p of parents) this.sql.exec(`INSERT OR IGNORE INTO gc_backfill_commits (hash) VALUES (?)`, p);
          this.sql.exec(`UPDATE gc_backfill_commits SET done = 1 WHERE hash = ?`, hash);
          st.skipped += skipped;
          this.ctx.storage.kv.put(GC_BACKFILL_KEY, st);
        });
      }
      const left = this.sql.exec(`SELECT 1 FROM gc_backfill_commits WHERE done = 0 LIMIT 1`).toArray().length > 0;
      if (!left) {
        this.ctx.storage.transactionSync(() => {
          // Everything this lineage holds besides its history: pending and cached objects and indexed blobs.
          this.sql.exec(`INSERT OR IGNORE INTO gc_backfill_hashes (hash, bytes) SELECT hash, LENGTH(data) FROM r2_outbox`);
          this.sql.exec(`INSERT OR IGNORE INTO gc_backfill_hashes (hash, bytes) SELECT hash, size FROM hot_blobs`);
          this.sql.exec(`INSERT OR IGNORE INTO gc_backfill_hashes (hash, bytes) SELECT hash, -1 FROM meta_objects`);
          this.sql.exec(`INSERT OR IGNORE INTO gc_backfill_hashes (hash, bytes) SELECT hash, -1 FROM blob_index`);
          this.sql.exec(`INSERT OR IGNORE INTO gc_backfill_hashes (hash, bytes) SELECT hash, -1 FROM indexed_blob_trees`);
          this.sql.exec(`INSERT OR IGNORE INTO gc_backfill_hashes (hash, bytes) SELECT hash, -1 FROM commit_index`);
          this.sql.exec(`DELETE FROM gc_backfill_hashes WHERE length(hash) != 64`);
          st.phase = "register";
          st.objects = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM gc_backfill_hashes`).one().n;
          this.ctx.storage.kv.put(GC_BACKFILL_KEY, st);
        });
      }
      return out(false);
    }
    // register: a page per step, then done.
    const page = this.sql.exec<{ hash: string; bytes: number }>(
      `SELECT hash, bytes FROM gc_backfill_hashes WHERE hash > ? ORDER BY hash LIMIT ?`, st.after ?? "", GC_REGISTER_MAX,
    ).toArray();
    if (page.length > 0) {
      await Promise.all([
        registerObjects(this.env, meta.tenant_id, page.map((r) => (r.bytes >= 0 ? { hash: r.hash, bytes: r.bytes } : { hash: r.hash }))),
        this.ctx.storage.kv.get(GC_LINEAGE_NOTED_KEY) ? Promise.resolve() : gcControl(this.env).noteLineage(meta.tenant_id, meta.lineage),
      ]);
      if (this.getLineageMeta()?.lineage !== meta.lineage) throw new ApiError(409, "camelfs_gc_refused", "the lineage was deleted during its backfill");
      this.ctx.storage.transactionSync(() => {
        for (const r of page) this.sql.exec(`INSERT OR IGNORE INTO gc_registered (hash) VALUES (?)`, r.hash);
        this.ctx.storage.kv.put(GC_LINEAGE_NOTED_KEY, 1);
        st.registered += page.length;
        st.after = page[page.length - 1]!.hash;
        this.ctx.storage.kv.put(GC_BACKFILL_KEY, st);
      });
    }
    if (page.length < GC_REGISTER_MAX) {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(`DROP TABLE IF EXISTS gc_backfill_commits`);
        this.sql.exec(`DROP TABLE IF EXISTS gc_backfill_hashes`);
        st.phase = "done";
        delete st.after;
        this.ctx.storage.kv.put(GC_BACKFILL_KEY, st);
      });
      await gcControl(this.env).noteBackfilled(objectId, meta.lineage, meta.tenant_id, st.objects ?? 0);
      return out(true);
    }
    return out(false);
  }

  /**
   * Shallow-forks a lineage at one commit (no parent history, idempotent on explicit `targetLineage`, only reachable
   * pending objects handed over). Separate method so deferred updates fail closed cleanly (`503 camelfs_updating`).
   */
  async forkLineageShallow(req: {
    targetLineage?: string;
    sourceRef?: string;
    targetRef?: string;
    atCommit?: string;
    tenantId?: string;
    internal?: boolean;
  }): Promise<{ lineage: string; ref: string; commit: string; tree: string; sourceCommit?: string }> {
    return this.forkLineage({ ...req, shallow: true });
  }

  async forkLineage(req: {
    targetLineage?: string;
    sourceRef?: string;
    targetRef?: string;
    atCommit?: string;
    tenantId?: string;
    internal?: boolean;
    shallow?: boolean;
  }): Promise<{ lineage: string; ref: string; commit: string; tree: string; sourceCommit?: string }> {
    if (lineageBindingPending(this.env)) refuseBindingPending(this.ctx, "lineage", this.bindingPending, "forkLineage");
    const meta = this.requireLineage();
    const targetLineage = (req.targetLineage ?? "").trim() || randomId("lin");
    if (targetLineage.includes("/")) {
      throw new ApiError(400, "invalid_request", "targetLineage must not contain '/'");
    }
    // The object index records owners per tenant (object-index.ts): a fork shares this lineage's objects without
    // registering them, which is safe only within one tenant. A lineage of the shared "default" owner (never purged)
    // may still be forked into a tenant.
    const targetTenant = (req.tenantId ?? "").trim() || meta.tenant_id;
    if (targetTenant !== meta.tenant_id && meta.tenant_id !== "default") {
      throw new ApiError(403, "fork_cross_tenant_refused", `lineage "${meta.lineage}" belongs to another tenant`);
    }
    const targetRef = (req.targetRef ?? "").trim() || DEFAULT_REF;
    const resolved = await this.resolveCommit(req.atCommit?.trim() || req.sourceRef?.trim() || DEFAULT_REF);
    if (req.shallow) {
      const explicitTarget = Boolean((req.targetLineage ?? "").trim());
      if (explicitTarget) {
        const key = `${targetLineage}\0${targetTenant}\0${targetRef}\0${resolved.hash}`;
        return this.inFlightShallowForks.run(key, () =>
          this.forkLineageShallowInternal(meta, targetLineage, targetTenant, targetRef, resolved, Boolean(req.internal)),
        );
      }
      return this.forkLineageShallowInternal(meta, targetLineage, targetTenant, targetRef, resolved, Boolean(req.internal));
    }
    const treeEntries = await this.getTreeFast(resolved.commit.tree);

    // Objects still in this lineage's outbox (not yet in R2) are handed to the new lineage below, which serves them
    // and writes them to R2 itself: a fork never waits for this lineage's flush (25k unflushed files took over 15
    // minutes on the pilot, 2026-12-05: an invocation has six R2 requests in flight at most). A small outbox is
    // flushed here instead, as before.
    if (this.countOutbox() > 0 && this.countOutbox() <= FORK_FLUSH_INLINE_MAX) await this.flushOutboxToR2(FORK_FLUSH_INLINE_MAX);

    const targetStub = getCamelfsLineageStub(this.env, targetLineage);
    await targetStub.createLineage({
      lineage: targetLineage,
      tenantId: targetTenant,
      defaultRef: targetRef,
      initialCommit: resolved.hash,
      initialTree: resolved.commit.tree,
      initialCommitObj: resolved.commit,
      initialTreeEntries: treeEntries,
      failIfExists: true,
      forkedFrom: meta.lineage,
      ...(req.internal ? { internal: true } : {}),
    });
    try {
      await this.handPendingObjectsTo(targetStub, undefined, meta);
      await targetStub.finishForkImport(meta.lineage);
    } catch (err) {
      // A fork that did not get every pending object is not handed out: the new lineage goes.
      await targetStub.deleteLineage().catch(() => {});
      throw err;
    }

    return {
      lineage: targetLineage,
      ref: targetRef,
      commit: resolved.hash,
      tree: resolved.commit.tree,
      sourceCommit: resolved.hash,
    };
  }

  private async forkLineageShallowInternal(
    meta: LineageRow,
    targetLineage: string,
    targetTenant: string,
    targetRef: string,
    resolved: { hash: string; commit: CommitObject },
    internal = false,
  ): Promise<{ lineage: string; ref: string; commit: string; tree: string; sourceCommit?: string }> {
    const treeEntries = await this.getTreeFast(resolved.commit.tree);

    // Strip parent links so the shallow fork starts as a single root commit with no source history.
    // Reuse resolved.hash if it is already a canonical root commit; otherwise synthesize a new deterministic root commit.
    const shallowCommitObj: CommitObject = {
      tree: resolved.commit.tree,
      parents: [],
      author: resolved.commit.author,
      message: resolved.commit.message,
      createdAt: resolved.commit.createdAt,
    };
    const shallowCommitBytes = encodeCommitBytes(shallowCommitObj);
    const shallowCommitHash = await hashObject("commit", shallowCommitBytes);
    const synthesizedNewCommit = shallowCommitHash !== resolved.hash;

    const reachable = new Set<string>();
    if (resolved.commit.tree) reachable.add(resolved.commit.tree);
    if (!synthesizedNewCommit) reachable.add(resolved.hash);
    for (const entry of treeEntries) {
      if ((entry.type === "file" || entry.type === "symlink") && /^[0-9a-f]{64}$/.test(entry.hash)) {
        reachable.add(entry.hash);
      }
    }

    // Same-tenant shallow forks skip the source's inline flush so unreachable history objects in a small outbox
    // never force synchronous R2 puts. Cross-tenant forks from "default" keep the inline flush because
    // importPendingObjects requires same-tenant handover.
    if (meta.tenant_id !== targetTenant && this.countOutbox() > 0 && this.countOutbox() <= FORK_FLUSH_INLINE_MAX) {
      await this.flushOutboxToR2(FORK_FLUSH_INLINE_MAX);
    }

    const targetStub = getCamelfsLineageStub(this.env, targetLineage);
    const created = await targetStub.createLineage({
      lineage: targetLineage,
      tenantId: targetTenant,
      defaultRef: targetRef,
      initialCommit: shallowCommitHash,
      initialTree: resolved.commit.tree,
      initialCommitObj: shallowCommitObj,
      initialTreeEntries: treeEntries,
      failIfExists: true,
      forkedFrom: meta.lineage,
      ...(internal ? { internal: true } : {}),
      shallowFork: {
        sourceCommit: resolved.hash,
        enqueueCommit: synthesizedNewCommit,
      },
    });

    if (synthesizedNewCommit && !created.shallow) {
      await targetStub.deleteLineage().catch(() => {});
      throw new ApiError(
        503,
        "camelfs_updating",
        "This repository's target storage is still updating to support shallow forks; retry in a minute",
      );
    }

    if (!created.alreadyExisted || created.handoverOpen) {
      try {
        await this.handPendingObjectsTo(targetStub, reachable, meta);
        if (!this.getLineageMeta()) {
          throw new ApiError(409, "fork_source_deleted", `lineage "${meta.lineage}" was deleted during the fork`);
        }
        await targetStub.finishForkImport(meta.lineage);
      } catch (err) {
        // A fork that did not finish its handover is not handed out: the new lineage goes.
        await targetStub.deleteLineage().catch(() => {});
        throw err;
      }
    }

    return {
      lineage: created.lineage,
      ref: created.defaultRef,
      commit: created.commit,
      tree: created.tree,
      sourceCommit: resolved.hash,
    };
  }

  /**
   * Copies objects still in this lineage's outbox to `target` (importPendingObjects), in pages of at most
   * FORK_IMPORT_MAX_BYTES, so a fork serves them without waiting for R2. When `onlyHashes` is given (shallow fork),
   * only those reachable objects are read and handed over. Both lineages then write them to R2 (the same keys; a
   * second put of an object is harmless).
   */
  private async handPendingObjectsTo(
    target: RpcStub<CamelfsLineageDO>,
    onlyHashes?: ReadonlySet<string>,
    sourceMeta?: LineageRow,
  ): Promise<void> {
    const meta = sourceMeta ?? this.requireLineage();
    const from = { from: meta.lineage, tenantId: meta.tenant_id };
    // This lineage can be deleted while a page is in flight: its unflushed objects would then exist nowhere, so the
    // fork fails rather than answer with a workspace it cannot serve.
    const stillHere = () => {
      if (!this.getLineageMeta()) throw new ApiError(409, "fork_source_deleted", `lineage "${meta.lineage}" was deleted during the fork`);
    };
    if (onlyHashes) {
      await this.handFilteredPendingObjectsTo(target, from, stillHere, onlyHashes);
      return;
    }
    let after = "";
    for (;;) {
      stillHere();
      const rows = this.sql
        .exec(`SELECT hash, kind, data FROM r2_outbox WHERE hash > ? ORDER BY hash LIMIT ?`, after, FORK_IMPORT_MAX_ROWS)
        .toArray() as unknown as Array<{ hash: string; kind: ObjectKind; data: unknown }>;
      if (rows.length === 0) return;
      let page: Array<{ hash: string; kind: ObjectKind; data: Uint8Array }> = [];
      let bytes = 0;
      for (const r of rows) {
        const data = toBytes(r.data);
        if (page.length > 0 && bytes + data.byteLength > FORK_IMPORT_MAX_BYTES) {
          await this.testHold("fork_import_page");
          stillHere();
          await target.importPendingObjects({ ...from, objects: page });
          page = [];
          bytes = 0;
        }
        page.push({ hash: r.hash, kind: r.kind, data });
        bytes += data.byteLength;
      }
      await this.testHold("fork_import_page");
      stillHere();
      await target.importPendingObjects({ ...from, objects: page });
      after = rows[rows.length - 1]!.hash;
    }
  }

  private async handFilteredPendingObjectsTo(
    target: RpcStub<CamelfsLineageDO>,
    from: { from: string; tenantId: string },
    stillHere: () => void,
    onlyHashes: ReadonlySet<string>,
  ): Promise<void> {
    stillHere();
    if (onlyHashes.size === 0) return;
    const outboxTotal = this.countOutbox();
    if (outboxTotal === 0) return;

    // Pass 1: query only hashes and byte lengths so we do not pull >FORK_IMPORT_MAX_BYTES of BLOBs into memory at once.
    const matches: Array<{ hash: string; size: number }> = [];
    if (outboxTotal <= onlyHashes.size) {
      let after = "";
      for (;;) {
        stillHere();
        const rows = this.sql
          .exec<{ hash: string; size: number }>(
            `SELECT hash, LENGTH(data) AS size FROM r2_outbox WHERE hash > ? ORDER BY hash LIMIT ?`,
            after,
            FORK_IMPORT_MAX_ROWS,
          )
          .toArray();
        if (rows.length === 0) break;
        for (const r of rows) {
          if (onlyHashes.has(r.hash)) matches.push({ hash: r.hash, size: Number(r.size) });
        }
        after = rows[rows.length - 1]!.hash;
      }
    } else {
      const sorted = [...onlyHashes].sort();
      for (let i = 0; i < sorted.length; i += FORK_IMPORT_HASH_CHUNK) {
        stillHere();
        const chunk = sorted.slice(i, i + FORK_IMPORT_HASH_CHUNK);
        const rows = this.sql
          .exec<{ hash: string; size: number }>(
            `SELECT hash, LENGTH(data) AS size FROM r2_outbox WHERE hash IN (SELECT value FROM json_each(?)) ORDER BY hash`,
            JSON.stringify(chunk),
          )
          .toArray();
        for (const r of rows) {
          matches.push({ hash: r.hash, size: Number(r.size) });
        }
      }
    }
    if (matches.length === 0) return;

    // Pass 2: load BLOB data only for the current page, bounded by FORK_IMPORT_MAX_ROWS and FORK_IMPORT_MAX_BYTES.
    let idx = 0;
    while (idx < matches.length) {
      const pageHashes: string[] = [];
      let pageBytes = 0;
      while (idx < matches.length && pageHashes.length < FORK_IMPORT_MAX_ROWS) {
        const m = matches[idx]!;
        if (pageHashes.length > 0 && pageBytes + m.size > FORK_IMPORT_MAX_BYTES) break;
        pageHashes.push(m.hash);
        pageBytes += m.size;
        idx++;
      }
      const objects: Array<{ hash: string; kind: ObjectKind; data: Uint8Array }> = [];
      for (let i = 0; i < pageHashes.length; i += FORK_IMPORT_HASH_CHUNK) {
        stillHere();
        const chunk = pageHashes.slice(i, i + FORK_IMPORT_HASH_CHUNK);
        const rows = this.sql
          .exec(
            `SELECT hash, kind, data FROM r2_outbox WHERE hash IN (SELECT value FROM json_each(?)) ORDER BY hash`,
            JSON.stringify(chunk),
          )
          .toArray() as unknown as Array<{ hash: string; kind: ObjectKind; data: unknown }>;
        for (const r of rows) {
          objects.push({ hash: r.hash, kind: r.kind, data: toBytes(r.data) });
        }
      }
      if (objects.length === 0) continue;
      await this.testHold("fork_import_page");
      stillHere();
      await target.importPendingObjects({ ...from, objects });
    }
  }

  /**
   * A fork's source hands over the objects it has not written to R2 yet (handPendingObjectsTo). Each must hash to its
   * name; it is kept like a fresh write (served from here, blobs also hot, and queued for R2). Called only by
   * forkLineage on the lineage it just created.
   */
  async importPendingObjects(req: {
    from: string;
    tenantId: string;
    objects: Array<{ hash: string; kind: ObjectKind; data: Uint8Array }>;
  }): Promise<{ imported: number }> {
    const meta = this.requireLineage();
    const parent = this.ctx.storage.kv.get<ForkParentMeta>(FORK_PARENT_KEY);
    // Only this lineage's own fork parent, of the same tenant, while the handover is open: no other lineage, and no
    // later call, can add objects here.
    if (!parent || !parent.open || parent.lineage !== req.from || parent.tenantId !== meta.tenant_id || req.tenantId !== meta.tenant_id) {
      throw new ApiError(403, "fork_import_refused", "only this lineage's fork parent may hand it objects, during the fork");
    }
    const objects = req.objects ?? [];
    const checked: Array<{ hash: string; kind: ObjectKind; data: Uint8Array }> = [];
    for (const o of objects) {
      if (!/^[0-9a-f]{64}$/.test(o.hash) || !["blob", "tree", "commit"].includes(o.kind)) {
        throw new ApiError(400, "invalid_request", "importPendingObjects: an object needs a hash and a kind");
      }
      const data = toBytes(o.data);
      if ((await hashObject(o.kind, data)) !== o.hash) {
        throw new ApiError(400, "invalid_request", `importPendingObjects: object ${o.hash} does not hash to its name`);
      }
      checked.push({ hash: o.hash, kind: o.kind, data });
    }
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const o of checked) {
        if (o.kind === "blob") {
          this.sql.exec(`INSERT OR IGNORE INTO hot_blobs (hash, data, size, updated_at) VALUES (?, ?, ?, ?)`, o.hash, o.data, o.data.byteLength, now);
        }
        this.sql.exec(`INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, ?, ?, ?)`, o.hash, o.kind, o.data, now);
      }
    });
    if (checked.length > 0) this.triggerAsyncOutboxFlush();
    return { imported: checked.length };
  }

  /** Closes the handover from the fork parent (forkLineage, once every pending object was handed over). */
  async finishForkImport(from: string): Promise<void> {
    this.requireLineage();
    const parent = this.ctx.storage.kv.get<{ lineage: string; tenantId: string; open: boolean }>(FORK_PARENT_KEY);
    if (!parent || parent.lineage !== from) throw new ApiError(403, "fork_import_refused", "only this lineage's fork parent may close its handover");
    this.ctx.storage.kv.put(FORK_PARENT_KEY, { ...parent, open: false });
  }

  async listRefs(prefix?: string): Promise<{ refs: CamelFsRefInfo[] }> {
    this.requireLineage();
    const now = Date.now();
    const rows = this.sql
      .exec(
        `SELECT name, commit_hash, tree_hash, updated_at, lease_holder, lease_epoch, lease_expires_at
         FROM refs ORDER BY name ASC`,
      )
      .toArray() as unknown as RefRow[];
    const pfx = (prefix ?? "").trim();
    const refs = rows
      .filter((r) => !pfx || r.name.startsWith(pfx))
      .map((r) => this.rowToRefInfo(r, now));
    return { refs };
  }

  /**
   * Records the read-only workspace policy `holder` (an agent id) runs under, `accessKey` as workspaceAccessKey
   * makes it ("" clears it). Every write, restore and ref move by that holder is then checked here, whether or not
   * a VM is running: the one check no Worker-side write path can skip. The AgentDO records it before handing out its
   * repository (ensureAgentRepository).
   */
  async setHolderAccess(req: { holder: string; accessKey: string }): Promise<{ holder: string; accessKey: string }> {
    this.requireLineage();
    const holder = (req.holder ?? "").trim();
    if (!holder) throw new ApiError(400, "invalid_request", "holder is required");
    const rawKey = req.accessKey ?? "";
    const stripped = rawKey.startsWith("ru;") ? rawKey.slice(3) : rawKey;
    const access = normalizeWorkspaceAccess(accessFromKey(rawKey));
    const accessKey = workspaceAccessKey(access);
    if (accessKey !== stripped) {
      throw new ApiError(400, "invalid_request", "accessKey: not a workspace access key");
    }
    if (accessKey) {
      this.sql.exec(
        `INSERT OR REPLACE INTO holder_access (holder, access_key, updated_at) VALUES (?, ?, ?)`,
        holder,
        accessKey,
        Date.now(),
      );
    } else {
      this.sql.exec(`DELETE FROM holder_access WHERE holder = ?`, holder);
    }
    return { holder, accessKey };
  }

  async setRef(req: {
    ref: string;
    commit?: string;
    expectedCommit?: string;
    holder?: string;
    delete?: boolean;
  }): Promise<{ ref: string; commit: string; tree: string }> {
    this.requireLineage();
    const refName = (req.ref ?? "").trim();
    if (!refName) throw new ApiError(400, "invalid_request", "ref is required");

    let treeHash = "";
    if (!req.delete) {
      if (!req.commit?.trim()) {
        throw new ApiError(400, "invalid_request", "commit is required when not deleting ref");
      }
      const c = await this.resolveLineageCommit(req.commit.trim());
      treeHash = c.tree;
    }

    const now = Date.now();
    const runningVm = this.getRunningVmByRef(refName);
    // A read-only agent moves no ref: a checkpoint or a branch reset is a write it must not make.
    if (this.holderPolicies((req.holder ?? "").trim(), runningVm).length > 0) throw workspaceReadOnlyError();
    if (runningVm && runningVm.lease_expires_at > now && runningVm.holder !== (req.holder ?? "")) {
      throw new ApiError(409, "ref_leased", `ref "${refName}" has an active VM leased by "${runningVm.holder}"`);
    }

    const existing = this.getRefRow(refName);
    if (existing && existing.lease_holder && existing.lease_expires_at > now && existing.lease_holder !== (req.holder ?? "")) {
      throw new ApiError(409, "ref_leased", `ref "${refName}" is leased by "${existing.lease_holder}"`);
    }
    if (req.expectedCommit && (!existing || existing.commit_hash !== req.expectedCommit)) {
      throw new ApiError(
        409,
        "cas_conflict",
        `expected commit "${req.expectedCommit}" on ref "${refName}", got "${existing?.commit_hash ?? ""}"`,
      );
    }

    if (req.delete) {
      if (!existing) throw new ApiError(404, "not_found", `ref "${refName}" not found`);
      this.sql.exec(`DELETE FROM refs WHERE name = ?`, refName);
      if (runningVm) {
        // The ref was deleted under this VM; stop and destroy the container so it is not orphaned.
        await this.stopVmInternal(runningVm.vm_id, false, { force: true });
      }
      return { ref: refName, commit: "", tree: "" };
    }

    const commitHash = req.commit!.trim();
    this.sql.exec(
      `INSERT INTO refs (name, commit_hash, tree_hash, updated_at, lease_holder, lease_epoch, lease_expires_at)
       VALUES (?, ?, ?, ?, NULL, 0, 0)
       ON CONFLICT(name) DO UPDATE SET
         commit_hash = excluded.commit_hash,
         tree_hash = excluded.tree_hash,
         updated_at = excluded.updated_at`,
      refName,
      commitHash,
      treeHash,
      now,
    );

    if (runningVm) {
      // The ref moved under this VM; its workspace is stale even if a command is mid-flight.
      await this.stopVmInternal(runningVm.vm_id, false, { force: true });
    }

    return { ref: refName, commit: commitHash, tree: treeHash };
  }

  async leaseRef(req: {
    ref?: string;
    holder: string;
    ttlMs?: number;
    release?: boolean;
    expectedEpoch?: number;
  }): Promise<{
    ref: string;
    commit: string;
    tree: string;
    holder: string;
    epoch: number;
    expiresAt: number;
  }> {
    this.requireLineage();
    const refName = (req.ref ?? "").trim() || DEFAULT_REF;
    const holder = (req.holder ?? "").trim();
    if (!holder) throw new ApiError(400, "invalid_request", "holder is required");
    const ttlMs = req.ttlMs && req.ttlMs > 0 ? req.ttlMs : 600_000;
    const now = Date.now();

    const row = this.getRefRow(refName);
    if (!row) throw new ApiError(404, "not_found", `ref "${refName}" not found`);

    const activeLease = row.lease_holder && row.lease_expires_at > now;
    if (req.release) {
      if (activeLease && row.lease_holder !== holder) {
        throw new ApiError(409, "ref_leased", `ref "${refName}" is leased by "${row.lease_holder}"`);
      }
      if (!req.expectedEpoch || row.lease_epoch === req.expectedEpoch) {
        this.sql.exec(`UPDATE refs SET lease_holder = NULL, lease_expires_at = 0 WHERE name = ?`, refName);
      }
      return {
        ref: refName,
        commit: row.commit_hash,
        tree: row.tree_hash,
        holder,
        epoch: row.lease_epoch,
        expiresAt: 0,
      };
    }

    if (activeLease && row.lease_holder !== holder) {
      throw new ApiError(409, "ref_leased", `ref "${refName}" is leased by "${row.lease_holder}"`);
    }

    const nextEpoch = row.lease_epoch + 1;
    const expiresAt = now + ttlMs;
    this.sql.exec(
      `UPDATE refs SET lease_holder = ?, lease_epoch = ?, lease_expires_at = ? WHERE name = ?`,
      holder,
      nextEpoch,
      expiresAt,
      refName,
    );
    return {
      ref: refName,
      commit: row.commit_hash,
      tree: row.tree_hash,
      holder,
      epoch: nextEpoch,
      expiresAt,
    };
  }

  /** Runs a write or restore of `ref` once no VM boot of it is in flight. */
  private async asRefWrite<T>(ref: string, fn: () => Promise<T>): Promise<T> {
    for (let boot = this.refBoots.get(ref); boot; boot = this.refBoots.get(ref)) await boot.catch(() => {});
    const work = fn();
    let set = this.refWrites.get(ref);
    if (!set) {
      set = new Set();
      this.refWrites.set(ref, set);
    }
    set.add(work);
    try {
      return await work;
    } finally {
      set.delete(work);
      if (set.size === 0 && this.refWrites.get(ref) === set) this.refWrites.delete(ref);
    }
  }

  /** Runs a VM boot of `ref` alone: after an earlier boot and the writes in flight, holding off new writes. */
  private async asRefBoot<T>(ref: string, fn: () => Promise<T>): Promise<T> {
    for (let boot = this.refBoots.get(ref); boot; boot = this.refBoots.get(ref)) await boot.catch(() => {});
    const writes = [...(this.refWrites.get(ref) ?? [])];
    const work = (async () => {
      if (writes.length > 0) await Promise.allSettled(writes);
      return fn();
    })();
    this.refBoots.set(ref, work);
    try {
      return await work;
    } finally {
      if (this.refBoots.get(ref) === work) this.refBoots.delete(ref);
    }
  }

  async write(req: CamelFsWriteRequest): Promise<CamelFsWriteResponse> {
    this.requireLineage();
    return this.asRefWrite((req.ref ?? "").trim() || DEFAULT_REF, () => this.writeOnRef(req));
  }

  /**
   * `write` for a request whose puts name uploaded blobs (`blob`). A separate method so that the Worker never sends
   * blob puts to a lineage object still on code from before them (deferred updates), which would ignore `blob` and
   * commit an empty file: that object has no such method and the call fails instead (CamelFsClient.write).
   */
  async writeWithBlobs(req: CamelFsWriteRequest): Promise<CamelFsWriteResponse> {
    return this.write(req);
  }

  /**
   * Records that this lineage may name `hash`: its caller has just uploaded those exact bytes (the Worker hashed them
   * on the way into R2, `PUT /v2/repos/:id/blobs/:hash`). Objects live in a bucket every lineage shares, so a hash is
   * never enough by itself: only an upload, or a tree of this lineage, puts a hash in blob_index (ownsBlob).
   */
  async stageUploadedBlob(params: { hash: string; size: number }): Promise<void> {
    this.requireLineage();
    const { hash, size } = params;
    if (!/^[0-9a-f]{64}$/.test(hash) || !Number.isSafeInteger(size) || size < 0) {
      throw new ApiError(400, "invalid_request", "a blob is named by its 64-hex object hash and its size");
    }
    const head = await this.bucket.head(objectKey(hash));
    if (!head || head.size !== size) throw new ApiError(404, "blob_not_uploaded", `blob ${hash} is not stored`);
    // An object stored before camelRun's metadata may be a packed (zlib) copy whose stored size is not the file's: a
    // write could not name it by size or read it by range, so it is refused here, before the repo can name it.
    if (head.customMetadata?.kind !== "blob") {
      throw new ApiError(409, "blob_legacy_format", `blob ${hash} is stored in an older format; write this file inline (content or base64)`);
    }
    this.sql.exec(`INSERT OR IGNORE INTO blob_index (hash) VALUES (?)`, hash);
  }

  /** The size of a blob a write names by hash; it must be this lineage's (uploaded to it, or in one of its trees). */
  private async uploadedBlobSize(hash: string): Promise<number> {
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) {
      throw new ApiError(400, "invalid_request", "`blob` is the 64-hex object hash an upload answered");
    }
    const missing = () => new ApiError(404, "blob_not_uploaded", `blob ${hash} was not uploaded to this repository (PUT /v2/repos/:id/blobs/${hash})`);
    if (!(await this.ownsBlob(hash))) throw missing();
    const local = this.sql.exec(
      `SELECT LENGTH(data) AS n FROM r2_outbox WHERE hash = ? AND kind = 'blob' UNION ALL SELECT size AS n FROM hot_blobs WHERE hash = ? LIMIT 1`,
      hash,
      hash,
    ).toArray() as unknown as Array<{ n: number }>;
    if (local[0]) return Number(local[0].n);
    const head = await this.bucket.head(objectKey(hash));
    if (!head) throw missing();
    if (head.customMetadata?.kind !== "blob") {
      // A packed legacy copy: its stored size is not the file's (see stageUploadedBlob).
      throw new ApiError(409, "blob_legacy_format", `blob ${hash} is stored in an older format; write this file inline (content or base64)`);
    }
    return head.size;
  }

  private async writeOnRef(req: CamelFsWriteRequest): Promise<CamelFsWriteResponse> {
    const refName = (req.ref ?? "").trim() || DEFAULT_REF;
    const holder = (req.holder ?? "").trim();
    const author = (req.author ?? "").trim() || (holder ? `agent:${holder}` : "system");
    const message = (req.message ?? "").trim() || "write";
    const now = Date.now();

    const curRef = this.getRefRow(refName);
    if (!curRef) throw new ApiError(404, "not_found", `ref "${refName}" not found`);
    if (curRef.lease_holder && curRef.lease_expires_at > now && curRef.lease_holder !== holder) {
      throw new ApiError(409, "ref_leased", `ref "${refName}" is leased by "${curRef.lease_holder}"`);
    }
    if (req.expectedCommit && curRef.commit_hash !== req.expectedCommit) {
      throw new ApiError(
        409,
        "cas_conflict",
        `expected commit "${req.expectedCommit}" on ref "${refName}", got "${curRef.commit_hash}"`,
      );
    }

    const runningVm = this.getRunningVmByRef(refName);
    // The holder's workspace is read-only (in whole or in part), VM or no VM: nothing it writes may change that part.
    for (const access of this.holderPolicies(holder, runningVm)) {
      const denied = deniedWritePath(access, req);
      if (denied !== null) throw workspaceReadOnlyError(denied || undefined);
    }
    if (runningVm && runningVm.holder !== holder) {
      if (runningVm.lease_expires_at <= now) {
        await this.stopVmInternal(runningVm.vm_id, true, { force: true });
      } else {
        throw new ApiError(
          409,
          "ref_leased",
          `ref "${refName}" has an active VM (${runningVm.vm_id}) leased by "${runningVm.holder}"`,
        );
      }
    }

    const latestRef = this.getRefRow(refName)!;
    const entries = await this.getTreeFast(latestRef.tree_hash);
    const treeMap = new Map<string, TreeEntry>(entries.map((e) => [e.path, e]));
    const needChangeCounts = !req.suppressEvent && !this.repoEventsMutedAt("checkpoint", now);
    const hadBefore = needChangeCounts ? new Map<string, boolean>() : null;
    const trackBefore = (path: string) => {
      if (hadBefore && !hadBefore.has(path)) hadBefore.set(path, treeMap.has(path));
    };

    const vmOps: WorkspaceFileOp[] = [];
    const changedSet = new Set<string>();
    let totalBytes = 0;

    for (const mv of req.moves ?? []) {
      const from = normalizeRelPath(mv.from, false);
      const to = normalizeRelPath(mv.to, false);
      const src = treeMap.get(from);
      if (!src) throw new ApiError(404, "not_found", `move source "${from}" does not exist`);
      trackBefore(from);
      trackBefore(to);
      treeMap.delete(from);
      treeMap.set(to, { ...src, path: to });
      changedSet.add(from);
      changedSet.add(to);
      vmOps.push({ kind: "move", from, path: to });
    }

    for (const d of req.deletes ?? []) {
      const norm = normalizeRelPath(d, false);
      trackBefore(norm);
      treeMap.delete(norm);
      changedSet.add(norm);
      vmOps.push({ kind: "delete", path: norm });
    }

    // A put carries its bytes (`content` or `base64`) or names a blob uploaded to this repo (`blob`): those bytes are
    // already in R2 and never pass through here, so only their size is looked up.
    type PreparedPut =
      | { norm: string; mode: number; data: Uint8Array; b64?: string; size: number }
      | { norm: string; mode: number; data: null; blob: string; size: number };
    const preparedPuts: PreparedPut[] = [];
    for (const p of req.puts ?? []) {
      const norm = normalizeRelPath(p.path, false);
      const mode = p.mode || DEFAULT_FILE_MODE;
      if (p.blob != null) {
        if (p.base64 != null || p.content != null) {
          throw new ApiError(400, "invalid_request", `put "${norm}": give \`blob\` or the bytes (\`content\`, \`base64\`), not both`);
        }
        preparedPuts.push({ norm, mode, data: null, blob: p.blob, size: await this.uploadedBlobSize(p.blob) });
        continue;
      }
      const data = p.base64 ? base64ToBytes(p.base64) : encoder.encode(p.content ?? "");
      preparedPuts.push({ norm, mode, data, b64: p.base64, size: data.byteLength });
    }

    const blobHashes = await Promise.all(preparedPuts.map((item) => item.data ? hashObject("blob", item.data) : item.blob));
    preparedPuts.forEach((item, idx) => {
      trackBefore(item.norm);
      treeMap.set(item.norm, {
        path: item.norm,
        type: "file",
        size: item.size,
        mode: item.mode,
        hash: blobHashes[idx],
      });
      totalBytes += item.size;
      changedSet.add(item.norm);
      vmOps.push(item.data
        ? { kind: "put", path: item.norm, mode: item.mode, base64: item.b64 ?? bytesToBase64(item.data) }
        : { kind: "put", path: item.norm, mode: item.mode, blob: item.blob, size: item.size });
    });

    const newTreeEntries = [...treeMap.values()];
    const changes: RepoFileChangeCounts = { added: 0, modified: 0, deleted: 0 };
    if (hadBefore) {
      for (const p of changedSet) {
        const had = hadBefore.get(p) ?? false;
        const has = treeMap.has(p);
        if (!had && has) changes.added++;
        else if (had && !has) changes.deleted++;
        else if (had && has) changes.modified++;
      }
    }
    // Refused before anything is written: the ref keeps its head.
    assertMountableTree(newTreeEntries);
    const newTreeBytes = encodeTreeBytes(newTreeEntries);
    const newTreeHash = await hashObject("tree", newTreeBytes);
    const newCommitObj: CommitObject = {
      tree: newTreeHash,
      parents: [latestRef.commit_hash],
      author,
      message,
      createdAt: now,
    };
    const newCommitBytes = encodeCommitBytes(newCommitObj);
    const newCommitHash = await hashObject("commit", newCommitBytes);

    // Uploaded blobs were counted when they were stored (the upload route), so only bytes this write stores count here.
    const writeObjects = [
      ...preparedPuts.flatMap((item,index)=>item.data ? [{hash:blobHashes[index]!,data:item.data}] : []),
      {hash:newTreeHash,data:newTreeBytes}, {hash:newCommitHash,data:newCommitBytes},
    ];
    const meta = this.requireLineage();
    const tenant = getTenantStub(this.env, meta.tenant_id);
    let reservations: string[] = [];
    let committed = false;
    let checkpointDueAt = null as number | null;
    try {
      // Reserve before any writes, but only charge hot/outbox objects permanently
      // after the ref CAS commits. A CAS loser must not consume ghost storage.
      // Large blobs go to R2 below: their owner is recorded in the object index first (gcRegister), alongside the
      // reservation this write already waits for. Small ones and the tree and commit register when the outbox flushes.
      const [reserved, registered] = await Promise.allSettled([
        tenant.beginAbuseStorageWrites(writeObjects.map(object=>({
          key:`objects/${object.hash.slice(0, 2)}/${object.hash}`, bytes:object.data.byteLength,
        }))),
        // (A put naming an uploaded blob has no bytes here: its upload registered it.)
        this.gcRegister(preparedPuts.flatMap((item, idx) =>
          item.data && item.data.byteLength > HOT_BLOB_MAX_BYTES ? [{ hash: blobHashes[idx]!, bytes: item.data.byteLength }] : [])),
      ]);
      if (reserved.status === "fulfilled") reservations = reserved.value;
      else throw reserved.reason;
      if (registered.status === "rejected") throw registered.reason;
      const outboxToEnqueue: Array<{ kind: ObjectKind; hash: string; data: Uint8Array }> = [];
      const largeBlobs: Array<{ kind: ObjectKind; hash: string; data: Uint8Array }> = [];
      preparedPuts.forEach((item, idx) => {
        if (!item.data) return; // an uploaded blob: already in R2
        if (item.data.byteLength > HOT_BLOB_MAX_BYTES) {
          largeBlobs.push({ kind: "blob", hash: blobHashes[idx], data: item.data });
        } else {
          outboxToEnqueue.push({ kind: "blob", hash: blobHashes[idx], data: item.data });
        }
      });
      if (largeBlobs.length > 0) {
        await putObjectsParallel(this.bucket, largeBlobs, 6);
      }
      outboxToEnqueue.push(
        { kind: "tree", hash: newTreeHash, data: newTreeBytes },
        { kind: "commit", hash: newCommitHash, data: newCommitBytes },
      );

      // The live write and its ref update hold the ref's lock: a checkpoint cannot publish between them, so a write
      // that reached the VM always reaches the ref (and the checkpoint sees it as newer, see stalePaths).
      await this.withRefLock(refName, async () => {
        const before = this.getRefRow(refName);
        if (!before || before.commit_hash !== latestRef.commit_hash) {
          // Nothing reached the VM yet: the caller retries on the new head.
          throw new ApiError(409, "cas_conflict", `concurrent write on ref "${refName}"`);
        }
        let liveVm = this.getRunningVmByRef(refName);
        if (liveVm && liveVm.holder === holder && vmOps.length > 0) {
          // Uploaded blobs reach the VM by hash: its daemon fetches them through the blob gateway (blob_index has
          // them), so a large file never rides this call. A daemon from before /apply_blob_ops answers 404: nothing
          // was applied, and the write is refused rather than leaving the VM without the file.
          const byHash = vmOps.some((op) => op.blob !== undefined);
          // The daemon holds each named blob in memory before writing it into the sandbox's writable layer, a 512 MiB
          // tmpfs (camelfsd MaxDeltaFileBytes): more than that in one write could never fit, and could exhaust the
          // sandbox's memory on the way. Nothing was applied yet; the caller splits the write.
          const blobBytes = vmOps.reduce((n, op) => n + (op.blob !== undefined ? op.size ?? 0 : 0), 0);
          if (blobBytes > LIVE_BLOB_WRITE_MAX_BYTES) {
            throw new ApiError(
              413,
              "payload_too_large",
              `This write names ${blobBytes} bytes of uploaded files for a running sandbox, whose writable layer holds ${LIVE_BLOB_WRITE_MAX_BYTES}; split it into several writes`,
            );
          }
          try {
            await this.vmDaemon(liveVm.vm_id, byHash ? "/apply_blob_ops" : "/apply_ops", { vmId: liveVm.vm_id, ops: vmOps });
          } catch (err) {
            if (byHash && err instanceof ApiError && err.status === 404 && !isVmLostError(err)) {
              throw new ApiError(
                503,
                "sandbox_update_pending",
                "This repository's running sandbox is on an older version that cannot take uploaded blobs; it updates when it next stops (after 60 s idle). Retry then",
              );
            }
            if (!isVmLostError(err)) throw err;
            liveVm = null; // the VM is gone and marked lost; the write still lands on the ref
          }
        }

        this.ctx.storage.transactionSync(() => {
          const current = this.getRefRow(refName);
          if (!current || current.commit_hash !== latestRef.commit_hash) {
            throw new ApiError(409, "cas_conflict", `concurrent write on ref "${refName}"`);
          }
          this.sql.exec(
            `UPDATE refs SET commit_hash = ?, tree_hash = ?, updated_at = ? WHERE name = ?`,
            newCommitHash,
            newTreeHash,
            now,
            refName,
          );
          this.putMetaRow("tree", newTreeHash, JSON.stringify(newTreeEntries));
          this.rememberTree(newTreeHash, newTreeEntries);
          this.putMetaRow("commit", newCommitHash, JSON.stringify(newCommitObj));
          this.indexCommits([newCommitHash]);
          preparedPuts.forEach((item, idx) => {
            if (item.data && item.data.byteLength <= HOT_BLOB_MAX_BYTES) {
              this.sql.exec(
                `INSERT OR IGNORE INTO hot_blobs (hash, data, size, updated_at) VALUES (?, ?, ?, ?)`,
                blobHashes[idx],
                item.data,
                item.data.byteLength,
                now,
              );
            }
          });
          for (const ob of outboxToEnqueue) {
            this.sql.exec(
              `INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, ?, ?, ?)`,
              ob.hash,
              ob.kind,
              ob.data,
              now,
            );
          }
          if (liveVm && liveVm.holder === holder) {
            this.sql.exec(
              `UPDATE vms SET head_commit = ?, last_active_at = ? WHERE vm_id = ?`,
              newCommitHash,
              now,
              liveVm.vm_id,
            );
          }
          if (!req.suppressEvent) {
            checkpointDueAt = this.recordCheckpointEventSync({
              lineage: meta.lineage,
              tenantId: meta.tenant_id,
              ref: refName,
              commit: newCommitHash,
              parentCommit: latestRef.commit_hash,
              source: inferRepoEventSource(req.eventSource, holder, author),
              actor: boundRepoEventActor(author),
              changes,
              now,
            });
          }
        });
      });

      committed = true;
      if(reservations.length) await tenant.finishAbuseStorageWrites(reservations);

      if (checkpointDueAt !== null) {
        await this.armAlarmNoLaterThan(checkpointDueAt).catch((err) => {
          console.warn("camelfs: arm repo event alarm failed", err instanceof Error ? err.message : String(err));
        });
      }
      if (outboxToEnqueue.length > 0) {
        this.triggerAsyncOutboxFlush();
      }
      if (checkpointDueAt !== null && checkpointDueAt <= Date.now()) {
        this.ctx.waitUntil(this.flushDueRepoEvents().catch(() => {}));
      }

      return {
        commit: newCommitHash,
        tree: newTreeHash,
        changed: [...changedSet],
        totalBytes,
      };
    } finally {
      if (!committed) {
        // R2 writes already completed retain their independent bucket accounting.
        // Failed cancellation stays reserved conservatively for operator recovery.
        try { if(reservations.length) await tenant.cancelAbuseStorageWrites(reservations); }
        catch {
          console.error({ code: "abuse_storage_cancel_failed", message: "Failed to release rejected write reservations" });
        }
      }
    }
  }

  async read(params: {
    at?: string;
    path: string;
    offset?: number;
    limit?: number;
    bypassCache?: boolean;
  }): Promise<CamelFsReadResponse> {
    this.requireLineage();
    const normPath = normalizeRelPath(params.path, false);
    const offset = params.offset ?? 0;
    const limit = params.limit ?? 0;
    if (offset < 0) throw new ApiError(400, "invalid_request", "offset must be >= 0");

    const refName = this.resolveRefName(params.at);
    if (refName) {
      const vm = this.getRunningVmByRef(refName);
      if (vm) {
        const live = await this.vmDaemon<CamelFsReadResponse>(vm.vm_id, "/read_file", {
          vmId: vm.vm_id,
          path: normPath,
          offset,
          limit,
        }).catch((err) => (isVmLostError(err) ? null : Promise.reject(err)));
        if (live) return { ...live, commit: vm.head_commit };
      }
    }

    const { hash: commitHash, commit } = await this.resolveCommit(params.at);
    const entries = await this.getTreeFast(commit.tree);
    const ent = entries.find((e) => e.path === normPath);
    if (!ent) {
      throw new ApiError(404, "not_found", `path "${normPath}" not found at "${commitHash}"`);
    }
    if (ent.size > READ_WHOLE_MAX_BYTES) return this.readLargeRange(commitHash, normPath, ent, offset, limit);
    const data = await this.getBlobFast(ent.hash, Boolean(params.bypassCache));
    return buildReadResponse(commitHash, normPath, data, ent.mode, offset, limit);
  }

  /**
   * A slice of a file too large to answer whole (READ_WHOLE_MAX_BYTES): read from R2 by range, so neither this
   * object's memory nor the answer holds more than READ_RANGE_MAX_BYTES of it. A whole read is refused with what to
   * do instead. An object without camelRun's metadata (an old packed copy) cannot be read by range and is read whole,
   * as before.
   */
  private async readLargeRange(commitHash: string, normPath: string, ent: TreeEntry, offset: number, limit: number): Promise<CamelFsReadResponse> {
    if (limit <= 0 || limit > READ_RANGE_MAX_BYTES) {
      throw new ApiError(
        413,
        "file_too_large",
        `"${normPath}" is ${ent.size} bytes: read it in ranges with offset and limit (at most ${READ_RANGE_MAX_BYTES} bytes each)`,
      );
    }
    const start = Math.min(offset, ent.size);
    const length = Math.min(limit, ent.size - start);
    if (length === 0) return { ...buildReadResponse(commitHash, normPath, new Uint8Array(0), ent.mode), size: ent.size };
    const obj = await this.bucket.get(objectKey(ent.hash), { range: { offset: start, length } });
    if (!obj || obj.customMetadata?.kind !== "blob" || !("body" in obj)) {
      const data = await this.getBlobFast(ent.hash);
      return buildReadResponse(commitHash, normPath, data, ent.mode, offset, limit);
    }
    const slice = new Uint8Array(await obj.arrayBuffer());
    if (slice.byteLength !== length) {
      throw new ApiError(502, "camelfs_unreachable", `R2 returned ${slice.byteLength} of ${length} bytes of ${ent.hash}`);
    }
    // Every range is base64 (a range may split a UTF-8 character, so text would not reassemble byte for byte), and
    // `binary` is the whole file's (its first 8000 bytes, as a whole read decides), not this range's.
    let head = slice;
    if (start > 0) {
      const first = await this.bucket.get(objectKey(ent.hash), { range: { offset: 0, length: Math.min(8000, ent.size) } });
      head = first && "body" in first ? new Uint8Array(await first.arrayBuffer()) : new Uint8Array(0);
    }
    return { commit: commitHash, path: normPath, size: ent.size, mode: ent.mode, binary: isBinary(head), content: null, base64: bytesToBase64(slice) };
  }

  /**
   * Many whole files at one commit, for `GET /v2/repos/:id/read-all` (one RPC per batch instead of one per file). The
   * commit and its tree are resolved once. At most READ_MANY_MAX_PATHS paths per call, so a call makes at most that
   * many R2 reads (blobs not in the hot cache), well within one invocation's subrequest limit; the caller batches.
   * Only stored objects are read (a commit hash never names a running VM), as `read` does for a commit. A missing
   * path is the same 404 `read` answers.
   */
  async readMany(params: { at: string; paths: string[] }): Promise<{ commit: string; files: CamelFsReadResponse[] }> {
    this.requireLineage();
    if (!Array.isArray(params.paths) || params.paths.length > READ_MANY_MAX_PATHS) {
      throw new ApiError(400, "invalid_request", `readMany takes at most ${READ_MANY_MAX_PATHS} paths`);
    }
    const paths = params.paths.map((p) => normalizeRelPath(p, false));
    const { hash: commitHash, commit } = await this.resolveCommit(params.at);
    const byPath = new Map((await this.getTreeFast(commit.tree)).map((e) => [e.path, e]));
    const files: CamelFsReadResponse[] = new Array(paths.length);
    let next = 0;
    const worker = async () => {
      while (next < paths.length) {
        const i = next++;
        const ent = byPath.get(paths[i]!);
        if (!ent) throw new ApiError(404, "not_found", `path "${paths[i]}" not found at "${commitHash}"`);
        files[i] = buildReadResponse(commitHash, paths[i]!, await this.getBlobFast(ent.hash), ent.mode);
      }
    };
    await Promise.all(Array.from({ length: Math.min(READ_MANY_CONCURRENCY, paths.length) }, worker));
    return { commit: commitHash, files };
  }

  async ls(params: {
    at?: string;
    path?: string;
    recursive?: boolean;
    glob?: string;
  }): Promise<CamelFsLsResponse> {
    this.requireLineage();
    const normDir = normalizeRelPath(params.path ?? "", true);
    const recursive = Boolean(params.recursive);

    const refName = this.resolveRefName(params.at);
    if (refName) {
      const vm = this.getRunningVmByRef(refName);
      if (vm) {
        const live = await this.vmDaemon<{ entries: TreeEntry[] }>(vm.vm_id, "/list_files", {
          vmId: vm.vm_id,
          path: normDir,
          recursive,
          glob: params.glob ?? "",
        }).catch((err) => (isVmLostError(err) ? null : Promise.reject(err)));
        if (live) return { commit: vm.head_commit, entries: live.entries ?? [] };
      }
    }

    const { hash: commitHash, commit } = await this.resolveCommit(params.at);
    const entries = await this.getTreeFast(commit.tree);
    return {
      commit: commitHash,
      entries: filterListEntries(entries, normDir, recursive, params.glob),
    };
  }

  async grep(req: {
    at?: string;
    pattern: string;
    pathPrefix?: string;
    maxMatches?: number;
    bypassCache?: boolean;
  }): Promise<CamelFsGrepResponse> {
    this.requireLineage();
    if (!req.pattern) throw new ApiError(400, "invalid_request", "pattern is required");
    let re: RegExp;
    try {
      re = new RegExp(req.pattern);
    } catch (err) {
      throw new ApiError(400, "invalid_request", `invalid regex pattern: ${String(err)}`);
    }
    const prefix = normalizeRelPath(req.pathPrefix ?? "", true);
    const dirOnly = Boolean(req.pathPrefix?.trim().endsWith("/")) && prefix !== "";
    const maxMatches = req.maxMatches && req.maxMatches > 0 ? req.maxMatches : 100;

    const refName = this.resolveRefName(req.at);
    if (refName) {
      const vm = this.getRunningVmByRef(refName);
      if (vm) {
        const live = await this.vmDaemon<{ matches: GrepMatch[] }>(vm.vm_id, "/grep_files", {
          vmId: vm.vm_id,
          pattern: req.pattern,
          path: req.pathPrefix ?? "",
          maxMatches,
        }).catch((err) => (isVmLostError(err) ? null : Promise.reject(err)));
        if (live) return { commit: vm.head_commit, matches: live.matches ?? [] };
      }
    }

    const { hash: commitHash, commit } = await this.resolveCommit(req.at);
    const entries = await this.getTreeFast(commit.tree);
    const targets = entries.filter((ent) => {
      if (ent.type !== "file") return false;
      if (!prefix) return true;
      return dirOnly
        ? ent.path.startsWith(`${prefix}/`)
        : ent.path === prefix || ent.path.startsWith(`${prefix}/`) || ent.path.startsWith(prefix);
    });
    const matches: GrepMatch[] = [];
    const bypass = Boolean(req.bypassCache);
    for (let i = 0; i < targets.length && matches.length < maxMatches; i += 6) {
      const batch = targets.slice(i, i + 6);
      const blobs = await Promise.all(batch.map((ent) => this.getBlobFast(ent.hash, bypass)));
      for (let j = 0; j < batch.length; j++) {
        if (grepTextLines(re, batch[j].path, blobs[j], maxMatches, matches)) {
          break;
        }
      }
    }
    return { commit: commitHash, matches };
  }

  async history(params: { ref?: string; limit?: number }): Promise<{ commits: CamelFsCommitInfo[] }> {
    this.requireLineage();
    const limit = Math.min(Math.max(params.limit || 20, 1), 1000);
    const { hash: headHash } = await this.resolveCommit(params.ref);
    const seen = new Set<string>();
    const queue = [headHash];
    const commits: CamelFsCommitInfo[] = [];
    while (queue.length > 0 && commits.length < limit) {
      const h = queue.shift()!;
      if (!h || seen.has(h)) continue;
      seen.add(h);
      const c = await this.getCommitFast(h);
      commits.push({
        commit: h,
        tree: c.tree,
        parents: c.parents,
        author: c.author,
        message: c.message,
        createdAt: c.createdAt,
      });
      for (const p of c.parents) {
        if (!seen.has(p)) queue.push(p);
      }
    }
    return { commits };
  }

  async restore(req: {
    ref?: string;
    targetCommit: string;
    expectedCommit?: string;
    holder?: string;
    author?: string;
    message?: string;
    eventSource?: RepoEventSource;
  }): Promise<{ commit: string; tree: string }> {
    this.requireLineage();
    return this.asRefWrite((req.ref ?? "").trim() || DEFAULT_REF, () => this.restoreOnRef(req));
  }

  private assertRestoreReady(
    refName: string,
    holder: string,
    expectedCommit?: string,
    opts?: { parentCommit?: string; requireNoVm?: boolean },
  ): RefRow {
    const now = Date.now();
    const ref = this.getRefRow(refName);
    if (!ref) throw new ApiError(404, "not_found", `ref "${refName}" not found`);
    if (expectedCommit && ref.commit_hash !== expectedCommit) {
      throw new ApiError(409, "cas_conflict", `expected commit "${expectedCommit}" on ref "${refName}", got "${ref.commit_hash}"`);
    }
    if (opts?.parentCommit && ref.commit_hash !== opts.parentCommit) {
      throw new ApiError(409, "cas_conflict", `ref "${refName}" moved from "${opts.parentCommit}" to "${ref.commit_hash}" during restore`);
    }
    if (ref.lease_holder && ref.lease_expires_at > now && ref.lease_holder !== holder) {
      throw new ApiError(409, "ref_leased", `ref "${refName}" is leased by "${ref.lease_holder}"`);
    }
    if (opts?.requireNoVm) {
      const vm = this.getRunningVmByRef(refName);
      if (vm) throw new ApiError(409, "ref_leased", `ref "${refName}" has an active VM leased by "${vm.holder}"`);
    }
    return ref;
  }

  private async restoreOnRef(req: {
    ref?: string;
    targetCommit: string;
    expectedCommit?: string;
    holder?: string;
    author?: string;
    message?: string;
    eventSource?: RepoEventSource;
  }): Promise<{ commit: string; tree: string }> {
    const refName = (req.ref ?? "").trim() || DEFAULT_REF;
    if (!req.targetCommit?.trim()) {
      throw new ApiError(400, "invalid_request", "targetCommit is required");
    }
    const { hash: targetCommitHash, commit: targetObj } = await this.resolveCommit(req.targetCommit);
    const holder = (req.holder ?? "").trim();

    this.assertRestoreReady(refName, holder, req.expectedCommit);
    const runningVm = this.getRunningVmByRef(refName);
    if (this.holderPolicies(holder, runningVm).length > 0) {
      // A restore rewrites the whole tree, read-only paths included.
      throw workspaceReadOnlyError();
    }
    if (runningVm) {
      if (runningVm.holder !== holder && runningVm.lease_expires_at > Date.now()) {
        throw new ApiError(409, "ref_leased", `ref "${refName}" has an active VM leased by "${runningVm.holder}"`);
      }
      await this.stopVmInternal(runningVm.vm_id, false, { force: true });
    }

    const postStopNow = Date.now();
    const parentCommit = this.assertRestoreReady(refName, holder, req.expectedCommit, { requireNoVm: true }).commit_hash;

    const newCommitObj: CommitObject = {
      tree: targetObj.tree,
      parents: [parentCommit],
      author: (req.author ?? "").trim() || "system",
      message: (req.message ?? "").trim() || "restore",
      createdAt: postStopNow,
    };
    const newCommitBytes = encodeCommitBytes(newCommitObj);
    const newCommit = await hashObject("commit", newCommitBytes);
    const meta = this.requireLineage();
    const tenant = getTenantStub(this.env, meta.tenant_id);
    let reservations: string[] = [];
    let committed = false;
    let restoreEventRecorded = false;
    try {
      // The admission RPC can let another writer change the ref or lease. Keep
      // this temporary until the transaction accepts the restore's new commit.
      reservations = await tenant.beginAbuseStorageWrites([{
        key: `objects/${newCommit.slice(0, 2)}/${newCommit}`, bytes: newCommitBytes.byteLength,
      }]);
      this.ctx.storage.transactionSync(() => {
        const txNow = Date.now();
        this.assertRestoreReady(refName, holder, req.expectedCommit, { parentCommit, requireNoVm: true });
        this.putMetaRow("commit", newCommit, JSON.stringify(newCommitObj));
        this.indexCommits([newCommit]);
        this.sql.exec(
          `INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, 'commit', ?, ?)`,
          newCommit,
          newCommitBytes,
          txNow,
        );
        this.sql.exec(
          `UPDATE refs SET commit_hash = ?, tree_hash = ?, updated_at = ? WHERE name = ?`,
          newCommit,
          targetObj.tree,
          txNow,
          refName,
        );
        const restoredSource = inferRepoEventSource(req.eventSource, holder, newCommitObj.author) === "agent" ? "agent" : "api";
        restoreEventRecorded = this.recordRestoredEventSync({
          lineage: meta.lineage,
          tenantId: meta.tenant_id,
          ref: refName,
          commit: newCommit,
          previousCommit: parentCommit,
          targetCommit: targetCommitHash,
          source: restoredSource,
          actor: boundRepoEventActor(newCommitObj.author),
          now: txNow,
        });
      });
      committed = true;
      if (reservations.length) await tenant.finishAbuseStorageWrites(reservations);
      if (restoreEventRecorded) {
        const blocked = this.repoEventsHandoffBlockedUntil(Date.now());
        await this.armAlarmNoLaterThan(blocked ?? Date.now()).catch((err) => {
          console.warn("camelfs: arm repo event alarm failed", err instanceof Error ? err.message : String(err));
        });
        this.triggerAsyncOutboxFlush();
        if (blocked === null) {
          this.ctx.waitUntil(this.flushDueRepoEvents().catch(() => {}));
        }
      } else {
        this.triggerAsyncOutboxFlush();
      }
      return { commit: newCommit, tree: targetObj.tree };
    } finally {
      if (!committed) {
        try { if (reservations.length) await tenant.cancelAbuseStorageWrites(reservations); }
        catch {
          console.error({ code: "abuse_storage_cancel_failed", message: "Failed to release rejected restore reservations" });
        }
      }
    }
  }

  // ---- Session VM Endpoints (Cloudflare Container + RO Lazy FUSE + Kernel OverlayFS) ----

  async bootOrReuseVm(req: BootVmInput): Promise<CamelFsVmInfo> {
    const requestedAt = Date.now();
    // Before anything else: a refused boot leaves nothing behind, and the API retries it (transfer-window.ts).
    if (lineageBindingPending(this.env)) refuseBindingPending(this.ctx, "lineage", this.bindingPending, "bootOrReuseVm");
    this.requireLineage();
    const info = await this.asRefBoot((req.ref ?? "").trim() || DEFAULT_REF, () => this.bootOrReuseVmOnRef(req, requestedAt));
    return { ...info, serverMs: Date.now() - requestedAt };
  }

  private async bootOrReuseVmOnRef(req: BootVmInput, requestedAt = Date.now()): Promise<CamelFsVmInfo> {
    const meta = this.requireLineage();
    const refName = (req.ref ?? "").trim() || DEFAULT_REF;
    const holder = (req.holder ?? "").trim() || "default";
    const activation = activationOf(this.activation, requestedAt);
    const vcpus = req.vcpus && req.vcpus > 0 ? req.vcpus : 2;
    const memoryMiB = req.memoryMiB && req.memoryMiB > 0 ? req.memoryMiB : 2048;
    const idleTimeoutS = req.idleTimeoutS && req.idleTimeoutS > 0 ? req.idleTimeoutS : 300;
    const activeIdleTimeoutS = Math.max(idleTimeoutS, req.activeIdleTimeoutS && req.activeIdleTimeoutS > 0 ? req.activeIdleTimeoutS : 0);
    const leaseS = req.leaseS && req.leaseS > 0 ? req.leaseS : 600;
    const now = Date.now();
    // Phase marks for the camelfs_vm_boot log: where a first bash command's boot time goes.
    const marks: Record<string, number> = { refWaitMs: now - requestedAt };
    let mark = now;
    const lap = (name: string) => {
      const t = Date.now();
      marks[name] = t - mark;
      mark = t;
    };
    const network = req.network ? normalizeNetworkPolicy(req.network) : null;
    const egressSecrets = normalizeEgressSecrets(req.egressSecrets);
    const networkKey = vmEgressKey(network, egressSecrets);
    const access = normalizeWorkspaceAccess(req.access);
    const accessKey = workspaceAccessKey(access);
    const environment = req.environment ?? null;
    const envKey = environment?.envKey ?? "";
    const services = req.services ?? [];
    const servicesKey = services.length ? (req.servicesKey ?? "") : "";
    if (services.length && servicesKey !== sandboxServicesKey(services)) {
      throw new ApiError(400, "invalid_request", "servicesKey does not match services");
    }
    const size = req.size ?? null;
    if (size !== null && !isVmSize(size)) throw new ApiError(400, "invalid_instance_type", `instance type must be one of ${VM_SIZES.join(", ")}`);
    // The caller's form ("" for the deployment's default) is what it confirms; the row and the container hold the
    // instance type the VM really runs at, always named, so a VM booted at another default is never reused as this one.
    const sizeKey = vmSizeKey(size);
    const effective = effectiveVmSize(size, this.env);

    // Every Cloudflare Container VM runs in root-in-userns mode ("root users") and must confirm access.rootUsers: true.
    // A local dev/test daemon reached via CAMELFS_CONTAINER_URL runs outside a dedicated container without rootns.
    const requireRootUsers = !this.env.CAMELFS_CONTAINER_URL;

    await getTenantStub(this.env,meta.tenant_id).assertAbuseAdmission();
    lap("admissionMs");
    let existing = this.getRunningVmByRef(refName);
    if (
      existing && existing.holder === holder &&
      ((existing.network_key ?? "") !== networkKey ||
        stripLegacyRootUsersPrefix(existing.access_key ?? "") !== accessKey ||
        (requireRootUsers && !isVmRootUsers(existing)) ||
        (existing.env_key ?? "") !== envKey ||
        (existing.size_key ?? "") !== effective ||
        (existing.services_key ?? "") !== servicesKey)
    ) {
      // Booted under another network, workspace, root-mode or environment policy (including warm pre-Phase-2 non-root
      // VMs with root_users=0 and no ru; prefix): sync its workspace (a read-only one has nothing to sync) and replace
      // it. A VM's policy never changes in place.
      await this.stopVmInternal(existing.vm_id, true, { force: true });
      existing = this.getRunningVmByRef(refName);
    }
    if (existing) {
      if (existing.holder === holder) {
        // The daemon keeps sessions in memory only. A restarted container (OOM, eviction, image
        // rollout) answers every call with 410 vm_lost, so confirm the session is still there
        // before handing the same vmId back; a lost VM is marked and replaced by a fresh boot.
        const alive = await this.probeVmSession(existing.vm_id);
        if (alive) {
          const reuseAdmission = await getTenantStub(this.env,meta.tenant_id).admitAbuseVm(existing.vm_id,meta.lineage);
          const reuseActiveIdleS = activeIdleTimeoutFor(this.env, activeIdleTimeoutS, reuseAdmission, {
            agentS: req.requestedIdleTimeoutS,
            size: isVmSize(existing.size_key) ? existing.size_key : effective,
          });
          const lease = await this.leaseRef({ ref: refName, holder, ttlMs: leaseS * 1000 });
          this.sql.exec(
            `UPDATE vms SET lease_epoch = ?, lease_expires_at = MAX(lease_expires_at, ?), last_active_at = ?,
               idle_timeout_s = MAX(idle_timeout_s, ?), active_idle_timeout_s = MAX(active_idle_timeout_s, ?)
             WHERE vm_id = ?`,
            lease.epoch,
            lease.expiresAt,
            now,
            idleTimeoutS,
            reuseActiveIdleS,
            existing.vm_id,
          );
          await this.scheduleReapAlarm();
          lap("reuseMs");
          logVmBoot(this.env, { vmId: existing.vm_id, tenantId: meta.tenant_id, holder, activation }, marks, Date.now() - requestedAt);
          return {
            vmId: existing.vm_id,
            lineage: meta.lineage,
            ref: existing.ref,
            holder: existing.holder,
            state: "running",
            headCommit: existing.head_commit,
            reused: true,
            leaseExpiresAt: lease.expiresAt,
            networkKey: existing.network_key ?? "",
            accessKey: stripLegacyRootUsersPrefix(existing.access_key ?? ""),
            envKey: existing.env_key ?? "",
            sizeKey,
            ...(servicesKey ? { servicesKey } : {}),
            activeIdleTimeoutS: Math.max(reuseActiveIdleS, existing.active_idle_timeout_s ?? 0),
          };
        }
        await this.markVmLost(existing.vm_id, "session missing on reuse probe");
      } else {
        if (existing.lease_expires_at > now) {
          throw new ApiError(
            409,
            "ref_leased",
            `running VM "${existing.vm_id}" on (${meta.lineage}, ${refName}) is leased by "${existing.holder}"`,
          );
        }
        await this.stopVmInternal(existing.vm_id, true, { force: true });
      }
    }

    // Everything a boot needs before its mount runs at once, each timed on its own (the marks overlap; parallelMs is
    // the wall time of the whole step), after the ref lease (DO-local, so a conflicting holder costs no container):
    //   - start the VM's container (`prestartContainer`) while the rest runs. A limited VM's starts with its internet
    //     off and its egress intercepts set before start ("limited" in the vm_boot point); an environment's VM starts
    //     from its snapshot ("environment");
    //   - admit the VM (abuse controls). A refused VM's container is destroyed: it was never mounted, so it holds
    //     nothing of the tenant.
    const parallelAt = Date.now();
    const timed = <T>(name: string, work: () => Promise<T>): Promise<T> => {
      const t = Date.now();
      return work().finally(() => { marks[name] = Date.now() - t; });
    };
    // Pending blobs go to R2 in the background: until they land, the container's blob gateway reads them from this DO
    // (readOwnedBlob), so the mount does not wait for the flush.
    if (this.countOutbox() > 0) this.triggerAsyncOutboxFlush();
    const lease = await this.leaseRef({ ref: refName, holder, ttlMs: leaseS * 1000 });
    const tree = await this.getTreeFast(lease.tree);
    marks.leaseMs = Date.now() - parallelAt;
    const kind = network ? "limited" : environment ? "environment" : "cold";
    const bootFrom: VmBootFrom = environment ? "environment" : "image";
    // A start the platform stalls (never ready, or its container DO reset under it) costs a second container, not the
    // command (boot-retry.ts): one that stalls early is started again, one still not ready after
    // CONTAINER_HEDGE_AFTER_MS gets a second beside it and the first ready wins. A given-up attempt's admission is
    // released and its container destroyed in the background; a stalled one's failure point is written.
    const tenantStub = getTenantStub(this.env, meta.tenant_id);
    const { vmId, admitted, started, retried, hedged } = await startHedged(
      () => encodeVmId(meta.lineage),
      (id) => Promise.allSettled([
        timed("admitVmMs", () => tenantStub.admitAbuseVm(id, meta.lineage)),
        timed("containerStartMs", () => prestartContainer(
          this.env, id, network, environment, effective, egressSecrets ? { tenantId: meta.tenant_id, bindings: egressSecrets } : null,
        )),
      ]),
      async (attempt, why) => {
        console.warn(JSON.stringify({ event: "camelfs_vm_boot_discard", vmId: attempt.vmId, why, elapsedMs: Date.now() - parallelAt }));
        const release = async () => {
          const d = await attempt.done;
          if (why === "stalled" && d.started.status === "rejected") {
            logVmBootFailed(this.env, { vmId: d.vmId, tenantId: meta.tenant_id, holder, activation }, Date.now() - requestedAt, bootFrom, d.started.reason);
          }
          await this.retireVm(d.vmId, {
            tenantId: meta.tenant_id,
            containerMode: "none",
            logLabel: "discarded boot",
            abuseRelease: d.admitted.status === "fulfilled",
            catchAbuseRelease: true,
          });
        };
        // Record the discarded container durably before kicking off its background destroy: it was never inserted into
        // `vms`, so an eviction or transient destroy error would otherwise leave it alive until its idle timeout.
        const queuedAt = Date.now();
        const fallbackAt = queuedAt + PENDING_DESTROY_RETRY_BASE_MS;
        this.enqueuePendingVmDestroy(attempt.vmId, queuedAt, fallbackAt);
        await this.armAlarmNoLaterThan(fallbackAt).catch((err) => {
          console.error("camelfs: arm pending vm destroy alarm failed", attempt.vmId, err);
        });
        // The container is destroyed now, whether or not its start has answered (a stalled destroy can itself hang).
        this.ctx.waitUntil(this.tryDestroyPendingVm(attempt.vmId, "discarded boot container destruction pending"));
        // A stalled attempt has settled: its admission is released before the retry, so the account's VM limit does
        // not refuse it. One that lost the race is released when it settles.
        if (why === "stalled") await release();
        else this.ctx.waitUntil(release());
      },
    );
    if (retried) marks.retried = 1;
    if (hedged) marks.hedged = 1;
    marks.parallelMs = Date.now() - parallelAt;
    mark = Date.now();
    if (started.status === "fulfilled" && started.value?.coldStarted) {
      marks.containerBootMs = started.value.bootMs;
      marks.execReadyMs = started.value.execReadyMs;
    }
    if (started.status === "fulfilled" && started.value) {
      marks.containerHopMs = started.value.hopMs;
      marks.containerInitMs = started.value.initMs;
    }
    if (admitted.status === "rejected" || started.status === "rejected") {
      // The failure is recorded first: nothing after it (a destroy, the lease release) can keep it from being written.
      if (started.status === "rejected") logVmBootFailed(this.env, { vmId, tenantId: meta.tenant_id, holder, activation }, Date.now() - requestedAt, bootFrom, started.reason);
      await this.retireVm(vmId, {
        tenantId: meta.tenant_id,
        containerMode: "destroy",
        logLabel: "failed boot container destruction pending",
        abuseRelease: admitted.status === "fulfilled",
        catchAbuseRelease: true,
        lease: { ref: refName, holder, expectedEpoch: lease.epoch },
      });
      if (environment && started.status === "rejected" && /container_start_failed|container_exited/.test(String((started.reason as { code?: string })?.code ?? started.reason))) {
        // The snapshot may be gone (30 days without a restore): its holder builds it again; this boot fails.
        await reportEnvironmentRestoreFailed(this.env, meta.tenant_id, environment, String((started.reason as Error)?.message ?? started.reason)).catch(() => {});
      }
      // The admission's refusal says why a VM may not start; report it before a start failure.
      for (const r of [admitted, started]) if (r.status === "rejected") throw r.reason;
    }

    try {
      const mounted = await callContainerDaemon<{ access?: WorkspaceAccess; envKey?: string; servicesKey?: string }>(this.env, vmId, "/mount", "POST", {
        vmId,
        lineage: meta.lineage,
        ref: refName,
        commit: lease.commit,
        tree,
        // Under limited egress (and behind the gateway of vault variables) every HTTPS connection is re-signed by the
        // platform CA; point the CA bundles at it. Vault variables hold their placeholders, never a secret.
        env: network || egressSecrets
          ? { ...githubTokenAliasEnv(egressSecrets), ...(req.env ?? {}), ...egressSecretsShellEnv(egressSecrets), ...LIMITED_EGRESS_SHELL_ENV }
          : (req.env ?? {}),
        ...(access.readOnly ? { readOnly: true } : {}),
        ...(access.readOnlyPaths?.length ? { readOnlyPaths: access.readOnlyPaths } : {}),
        ...(access.sessionDir ? { sessionDir: true } : {}),
        ...(access.memoryDir ? { memoryDir: true } : {}),
        ...(requireRootUsers ? { rootUsers: true } : {}),
        ...(this.env.CAMELFS_PREFETCH === "off" ? { prefetch: false } : {}),
        ...(services.length ? { services, servicesKey } : {}),
      }, { network });
      // The daemon echoes the access it mounted. An image from before read-only workspaces ignores the fields and
      // mounts writable: refuse it (the catch below destroys the container) rather than run writable.
      // Every Cloudflare container runs in root-in-userns mode and echoes access.rootUsers: true; an older image that
      // omits it fails closed with 503 sandbox_policy_unconfirmed.
      // The daemon also echoes the environment its container was restored with (its manifest): a VM that did not boot
      // from the environment's snapshot is refused.
      assertSandboxPolicyConfirmed(
        "the workspace container",
        { networkKey, accessKey, ...(envKey ? { envKey } : {}), ...(servicesKey ? { servicesKey } : {}), ...(requireRootUsers ? { rootUsers: true } : {}) },
        {
          networkKey,
          // A daemon from before services echoes none, so it never runs this VM without them.
          ...(mounted && typeof mounted === "object" && typeof mounted.servicesKey === "string" && mounted.servicesKey !== "" ? { servicesKey: mounted.servicesKey } : {}),
          accessKey: mounted && typeof mounted === "object" && mounted.access ? workspaceAccessKey(normalizeWorkspaceAccess(mounted.access)) : accessKey === "" ? "" : undefined,
          envKey: mounted && typeof mounted === "object" && typeof mounted.envKey === "string" ? mounted.envKey : envKey === "" ? "" : undefined,
          ...(mounted && typeof mounted === "object" && mounted.access?.rootUsers === true ? { rootUsers: true } : {}),
        },
      );
      // The container is already running (containerStartMs), so this is the daemon's mount.
      lap("mountMs");
      // Admission may have been revoked by the tenant alarm during a slow cold boot.
      await getTenantStub(this.env,meta.tenant_id).admitAbuseVm(vmId,meta.lineage);
      lap("readmitVmMs");
    } catch (err) {
      logVmBootFailed(this.env, { vmId, tenantId: meta.tenant_id, holder, activation }, Date.now() - requestedAt, bootFrom, err);
      await this.retireVm(vmId, {
        tenantId: meta.tenant_id,
        containerMode: "destroy",
        logLabel: "failed mount destruction pending",
        catchAbuseRelease: true,
        lease: { ref: refName, holder, expectedEpoch: lease.epoch },
      });
      throw err;
    }

    const bootActiveIdleS = activeIdleTimeoutFor(this.env, activeIdleTimeoutS, admitted.status === "fulfilled" ? admitted.value : undefined, {
      agentS: req.requestedIdleTimeoutS,
      size: effective,
    });
    this.sql.exec(
      `INSERT INTO vms (
         vm_id, ref, holder, lease_epoch, state, head_commit, vcpus, memory_mib,
         idle_timeout_s, created_at, last_active_at, lease_expires_at, total_duration_ms, billed_ms, network_key, access_key, env_key,
         size_key, active_idle_timeout_s, services_key, root_users
       ) VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?)`,
      vmId,
      refName,
      holder,
      lease.epoch,
      lease.commit,
      vcpus,
      memoryMiB,
      idleTimeoutS,
      now,
      now,
      lease.expiresAt,
      networkKey,
      accessKey,
      envKey,
      effective,
      bootActiveIdleS,
      servicesKey,
      requireRootUsers ? 1 : 0,
    );
    await this.scheduleReapAlarm();
    logVmBoot(this.env, { vmId, tenantId: meta.tenant_id, holder, activation }, marks, Date.now() - requestedAt, kind, bootFrom);

    return {
      vmId,
      lineage: meta.lineage,
      ref: refName,
      holder,
      state: "running",
      headCommit: lease.commit,
      reused: false,
      leaseExpiresAt: lease.expiresAt,
      networkKey,
      accessKey,
      envKey,
      sizeKey,
      ...(servicesKey ? { servicesKey } : {}),
      activeIdleTimeoutS: bootActiveIdleS,
    };
  }

  /** Daemon call scoped to a VM: a 410 vm_lost marks the row lost before the error propagates. */
  protected async vmDaemon<T>(vmId: string, path: string, payload: unknown): Promise<T> {
    try {
      return await callContainerDaemon<T>(this.env, vmId, path, "POST", payload);
    } catch (err) {
      if (isVmLostError(err)) {
        await this.markVmLost(vmId, `daemon ${path} answered vm_lost`);
      }
      throw err;
    }
  }

  /** True when the daemon still holds the session for vmId. */
  private async probeVmSession(vmId: string): Promise<boolean> {
    try {
      await callContainerDaemon(this.env, vmId, `/stats?vmId=${encodeURIComponent(vmId)}`, "GET");
      return true;
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 410)) return false;
      throw err;
    }
  }

  protected async stopVmContainer(
    vmId: string,
    mode: "destroy" | "unmount_and_destroy" | "strict" | "strict_tolerate_unavailable",
    logLabel: string,
  ): Promise<void> {
    if (mode === "strict" || mode === "strict_tolerate_unavailable") {
      if (!this.env.CAMELFS_CONTAINER_URL) {
        await destroyContainerInstance(this.env, vmId);
        return;
      }
      try {
        await callContainerDaemon(this.env, vmId, "/unmount", "POST", { vmId });
      } catch (err) {
        if (mode !== "strict_tolerate_unavailable" || !isVmUnavailableError(err)) throw err;
      }
      return;
    }
    if (mode === "unmount_and_destroy") {
      await callContainerDaemon(this.env, vmId, "/unmount", "POST", { vmId }).catch(() => {});
    }
    await destroyContainerInstance(this.env, vmId).catch((err) => {
      console.error(`camelfs: ${logLabel}`, vmId, err);
    });
  }

  private enqueuePendingVmDestroy(vmId: string, now = Date.now(), nextAttemptAt = now + PENDING_DESTROY_RETRY_BASE_MS): void {
    this.sql.exec(
      `INSERT OR IGNORE INTO pending_vm_destroys (vm_id, created_at, attempts, next_attempt_at)
       VALUES (?, ?, 0, ?)`,
      vmId,
      now,
      nextAttemptAt,
    );
  }

  private async tryDestroyPendingVm(vmId: string, logLabel: string): Promise<void> {
    if (this.pendingDestroysInFlight.has(vmId)) return;
    this.pendingDestroysInFlight.add(vmId);
    try {
      await destroyContainerInstance(this.env, vmId);
      this.sql.exec(`DELETE FROM pending_vm_destroys WHERE vm_id = ?`, vmId);
    } catch (err) {
      if (isContainerGoneError(err)) {
        this.sql.exec(`DELETE FROM pending_vm_destroys WHERE vm_id = ?`, vmId);
        return;
      }
      const now = Date.now();
      const row = (this.sql
        .exec(`SELECT created_at, attempts FROM pending_vm_destroys WHERE vm_id = ?`, vmId)
        .toArray() as unknown as Array<{ created_at: number; attempts: number }>)[0];
      if (!row) return;
      const attempts = row.attempts + 1;
      const ageMs = Math.max(0, now - row.created_at);
      if (attempts >= PENDING_DESTROY_MAX_ATTEMPTS || ageMs >= PENDING_DESTROY_MAX_AGE_MS) {
        this.sql.exec(`DELETE FROM pending_vm_destroys WHERE vm_id = ?`, vmId);
        logEvent("camelfs_pending_vm_destroy_abandoned", {
          vmId,
          attempts,
          ageMs,
          error: err,
        }, { level: "warn" });
        return;
      }
      const nextAttemptAt = now + pendingDestroyBackoffMs(attempts);
      this.sql.exec(
        `UPDATE pending_vm_destroys SET attempts = ?, next_attempt_at = ? WHERE vm_id = ?`,
        attempts,
        nextAttemptAt,
        vmId,
      );
      console.error(`camelfs: ${logLabel}`, vmId, err);
      await this.armAlarmNoLaterThan(nextAttemptAt).catch(() => {});
    } finally {
      this.pendingDestroysInFlight.delete(vmId);
    }
  }

  private async drainPendingVmDestroys(now: number): Promise<void> {
    const due = this.sql
      .exec(`SELECT vm_id FROM pending_vm_destroys WHERE next_attempt_at <= ? ORDER BY next_attempt_at ASC LIMIT ?`, now, PENDING_DESTROY_BATCH_LIMIT)
      .toArray() as unknown as Array<{ vm_id: string }>;
    for (const row of due) {
      await this.tryDestroyPendingVm(row.vm_id, "retrying discarded boot container destruction");
    }
  }

  private nextPendingVmDestroyAt(): number | null {
    const row = (this.sql
      .exec(`SELECT MIN(next_attempt_at) AS next_at FROM pending_vm_destroys`)
      .toArray() as unknown as Array<{ next_at: number | null }>)[0];
    return typeof row?.next_at === "number" ? row.next_at : null;
  }

  private async retireVm(
    vmId: string,
    opts: {
      tenantId?: string;
      reason?: string;
      state?: "stopped" | "lost";
      headCommit?: string;
      billElapsed?: boolean;
      clearAbuseStop?: boolean;
      containerMode: "none" | "destroy" | "unmount_and_destroy" | "strict" | "strict_tolerate_unavailable";
      retireBeforeDestroy?: boolean;
      logLabel: string;
      lease?: { ref: string; holder: string; expectedEpoch: number };
      strictLease?: boolean;
      abuseRelease?: boolean;
      abuseObserved?: boolean;
      catchAbuseRelease?: boolean;
    },
  ): Promise<{ unbilledMs: number }> {
    const tenantId = opts.tenantId ?? this.requireLineage().tenant_id;
    let vm: VmRow | null = null;
    if (opts.state) {
      vm = this.getVmRow(vmId);
      if (!vm || vm.state !== "running") return { unbilledMs: 0 };
    }
    if (opts.containerMode !== "none" && !opts.retireBeforeDestroy) {
      await this.stopVmContainer(vmId, opts.containerMode, opts.logLabel);
    }
    let unbilledMs = 0;
    if (vm && opts.state) {
      const now = Date.now();
      const aliveMs = Math.max(now - vm.created_at, 0);
      unbilledMs = opts.billElapsed ? Math.max(aliveMs - vm.billed_ms, 0) : 0;
      if (opts.state === "lost") {
        console.warn("camelfs: vm lost", { vmId, ref: vm.ref, holder: vm.holder, reason: opts.reason });
      }
      this.sql.exec(
        `UPDATE vms
         SET state = ?,
             head_commit = COALESCE(?, head_commit),
             abuse_stop_requested = CASE WHEN ? THEN 0 ELSE abuse_stop_requested END,
             last_active_at = ?,
             billed_ms = CASE WHEN ? THEN MAX(billed_ms, ?) ELSE billed_ms END
         WHERE vm_id = ? AND state = 'running'`,
        opts.state,
        opts.headCommit ?? null,
        opts.clearAbuseStop ? 1 : 0,
        now,
        opts.billElapsed ? 1 : 0,
        aliveMs,
        vmId,
      );
    }
    const leaseTarget = opts.lease ?? (vm ? { ref: vm.ref, holder: vm.holder, expectedEpoch: vm.lease_epoch } : undefined);
    if (leaseTarget) {
      const lp = this.leaseRef({
        ref: leaseTarget.ref,
        holder: leaseTarget.holder,
        release: true,
        expectedEpoch: leaseTarget.expectedEpoch,
      });
      if (opts.strictLease) await lp;
      else await lp.catch(() => {});
    }
    if (opts.abuseRelease !== false) {
      const p = getTenantStub(this.env, tenantId).finishAbuseVm(vmId, opts.abuseObserved ?? true);
      if (opts.catchAbuseRelease) await p.catch(() => {});
      else await p;
    }
    if (opts.containerMode !== "none" && opts.retireBeforeDestroy) {
      await this.stopVmContainer(vmId, opts.containerMode, opts.logLabel);
    }
    return { unbilledMs };
  }

  /**
   * Records that the daemon no longer has this VM's session. The files in its workspace are gone
   * with the container; the row keeps the last committed head. The lease is released so the next
   * boot on the ref starts fresh from that head (getRunningVmByRef only returns 'running' rows).
   */
  private async markVmLost(vmId: string, reason: string): Promise<void> {
    await this.retireVm(vmId, {
      state: "lost",
      reason,
      retireBeforeDestroy: true,
      containerMode: "destroy",
      logLabel: "destroy container of lost vm",
      abuseObserved: false,
    });
  }

  /** Tests only (CAMELFS_TEST_HOOKS=true): hold the next checkpoint `ms` at step `at`, or drop the next delta ack. */
  async setTestHook(at: "after_first_chunk" | "before_commit" | "drop_ack" | "fork_import_page" | "after_gc_register", ms = 0): Promise<void> {
    if (this.env.CAMELFS_TEST_HOOKS !== "true") throw new ApiError(404, "not_found", "test hooks are off");
    this.testHooks.set(at, ms);
  }

  private async testHold(at: string): Promise<void> {
    const ms = this.testHooks.get(at);
    if (ms === undefined) return;
    this.testHooks.delete(at);
    await new Promise((r) => setTimeout(r, ms));
  }

  /** Runs fn with the ref's lock held (one holder at a time, in arrival order). */
  private async withRefLock<T>(ref: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.refLocks.get(ref) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const chained = prev.then(() => mine);
    this.refLocks.set(ref, chained);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.refLocks.get(ref) === chained) this.refLocks.delete(ref);
    }
  }

  /**
   * Delivers the acks of commits whose ack did not reach the daemon. Before the VM runs or collects anything else:
   * a file committed without its ack has no baseline entry, so deleting it would never reach the next checkpoint.
   */
  private async flushPendingAcks(vmId: string): Promise<void> {
    const ids = this.sql
      .exec<{ delta_id: string }>(`SELECT delta_id FROM pending_acks WHERE vm_id = ? ORDER BY created_at`, vmId)
      .toArray()
      .map((r) => r.delta_id);
    if (ids.length === 0) return;
    let res: { acked?: number; unknown?: number };
    try {
      res = await this.vmDaemon<{ acked?: number; unknown?: number }>(vmId, "/ack_delta", { vmId, deltaIds: ids });
    } catch (err) {
      if (isVmLostError(err)) throw err;
      throw new ApiError(503, "workspace_ack_pending",
        `the sandbox has not confirmed its last commit (${err instanceof Error ? err.message : String(err)}); retry the command`);
    }
    if (res.unknown) {
      // The daemon dropped them (it keeps 64 un-acked chunks). Their paths are re-reported and match the tree; only a
      // delete of a file created and committed in those chunks could be missed (v2/docs/CAMELFS_CONTRACT.md).
      console.error("camelfs: pending acks unknown to the daemon", { vmId, unknown: res.unknown, acked: res.acked });
    }
    this.sql.exec(`DELETE FROM pending_acks WHERE vm_id = ? AND delta_id IN (${ids.map(() => "?").join(",")})`, vmId, ...ids);
  }

  private beginExec(vmId: string): void {
    this.activeExecs.set(vmId, (this.activeExecs.get(vmId) ?? 0) + 1);
  }

  /** The last command on a VM finished: it is idle again from now (its idle timeout restarts). */
  private endExec(vmId: string): void {
    const n = (this.activeExecs.get(vmId) ?? 0) - 1;
    if (n <= 0) {
      this.activeExecs.delete(vmId);
      this.sql.exec(`UPDATE vms SET busy_until = 0 WHERE vm_id = ?`, vmId);
    } else {
      this.activeExecs.set(vmId, n);
    }
  }

  /**
   * A VM with a command in flight is never idle. `activeExecs` covers this isolate; `busy_until`
   * (stamped at dispatch for the command's own deadline plus grace) covers a reaper running on a
   * fresh isolate after an eviction, when the in-memory set is empty but the shell is still working.
   */
  private isVmBusy(vm: { vm_id: string; busy_until?: number }, now: number): boolean {
    return this.activeExecs.has(vm.vm_id) || (vm.busy_until ?? 0) > now;
  }

  async execVm(vmId: string, req: CamelFsVmExecRequest): Promise<CamelFsVmExecResult> {
    if (lineageBindingPending(this.env)) refuseBindingPending(this.ctx, "lineage", this.bindingPending, "execVm");
    this.requireLineage();
    const execId = (req.execId ?? "").trim() || randomId("exec");

    const existingReceipt = this.readExecReceipt(vmId, execId);
    if (existingReceipt) return existingReceipt;

    return this.inFlightExecs.run(`${vmId}:${execId}`, async () => {
      const calledAt = Date.now();
      const settledReceipt = this.readExecReceipt(vmId, execId);
      if (settledReceipt) return settledReceipt;

      const status=await getTenantStub(this.env,this.requireLineage().tenant_id).getAbuseStatus();
      if(isSuspensionEnforced(status)) throw suspensionError(status,false);
      if(status.eligible && status.usage.vmMinutes>=status.quotas.vmMinutesPerDay) throw new ApiError(429,"new_tenant_vm_quota","New-account daily VM quota reached. Purchase credits or contact support.");
      const inProgressStop = this.stopping.get(vmId);
      if (inProgressStop) await inProgressStop.catch(() => {});

      const vm = this.getVmRow(vmId);
      if (!vm) throw new ApiError(404, "not_found", `vm "${vmId}" not found`);
      if (vm.state === "lost") throw new ApiError(410, "vm_lost", `vm "${vmId}" was lost`);
      if (vm.state !== "running") throw new ApiError(410, "vm_stopped", `vm "${vmId}" is stopped`);
      if (req.networkKey !== undefined && (vm.network_key ?? "") !== req.networkKey) {
        // The caller's network policy changed since this VM booted: it boots one under the new policy (ensureVm).
        throw new ApiError(410, "vm_stopped", `vm "${vmId}" runs under another network policy`);
      }
      if (req.envKey !== undefined && (vm.env_key ?? "") !== req.envKey) {
        throw new ApiError(410, "vm_stopped", `vm "${vmId}" runs another sandbox environment`);
      }
      if (req.sizeKey !== undefined && (vm.size_key ?? "") !== (req.sizeKey === "" ? effectiveVmSize(null, this.env) : req.sizeKey)) {
        // A VM booted before sizes (size_key "") or at another default is replaced, never run as this size.
        throw new ApiError(410, "vm_stopped", `vm "${vmId}" runs at another instance type`);
      }
      if ((vm.services_key ?? "") !== (req.servicesKey ?? "") && (req.servicesKey !== undefined || req.envKey !== undefined)) {
        // The caller's services changed since this VM booted (a caller from before services sends policy keys but no
        // servicesKey: it runs without them): it boots one with its own services (ensureVm).
        throw new ApiError(410, "vm_stopped", `vm "${vmId}" runs other sandbox services`);
      }
      const requireRootUsers = !this.env.CAMELFS_CONTAINER_URL;
      if (requireRootUsers && !isVmRootUsers(vm)) {
        // Warm pre-Phase-2 non-root VMs (root_users=0 and no ru; prefix) are never reused as-is: fail with 410
        // vm_stopped so the caller clears its cached session and boots a fresh root-mode VM via bootOrReuseVm.
        throw new ApiError(410, "vm_stopped", `vm "${vmId}" was not booted in root users mode`);
      }
      if (req.accessKey !== undefined && stripLegacyRootUsersPrefix(vm.access_key ?? "") !== stripLegacyRootUsersPrefix(req.accessKey)) {
        // The caller's read-only policy changed since this VM booted: it boots one under the new policy (ensureVm).
        throw new ApiError(410, "vm_stopped", `vm "${vmId}" runs under another workspace policy`);
      }
      if (!req.command?.trim()) throw new ApiError(400, "invalid_request", "command is required");

      this.beginExec(vmId);
      try {
        const result = await this.execVmLocked(vm, execId, req);
        // The lease the command extended, so the agent keeps its VM session (and does not stop the VM) until then.
        const leaseExpiresAt = this.getVmRow(vmId)?.lease_expires_at;
        return { ...result, ...(leaseExpiresAt ? { leaseExpiresAt } : {}), serverMs: Date.now() - calledAt };
      } finally {
        this.endExec(vmId);
        // Re-arm the reaper now that this VM counts as idle again (the alarm skips active execs).
        await this.scheduleReapAlarm().catch((err) => console.error("camelfs: schedule reap alarm", err));
      }
    });
  }

  private async execVmLocked(vm: VmRow, execId: string, req: CamelFsVmExecRequest): Promise<CamelFsVmExecResult> {
    const vmId = vm.vm_id;
    const timeoutS = Math.min(req.timeoutS && req.timeoutS > 0 ? Math.ceil(req.timeoutS) : 60, MAX_EXEC_TIMEOUT_S);
    const startedAt = Date.now();
    // The command is about to run: it counts as activity now, not when it finishes, and the row and
    // ref leases must outlive it. Otherwise the idle reaper (60 s default) SIGKILLs anything longer.
    // busy_until is the durable form of activeExecs: a reaper on a fresh isolate honours it too.
    const keepAliveUntil = startedAt + timeoutS * 1000 + EXEC_LEASE_GRACE_MS;
    // The agent's own idle window raises a VM it already holds (activeIdleTimeoutFor; never lowers it).
    let requestedIdleS = 0;
    if (req.requestedIdleTimeoutS && req.requestedIdleTimeoutS > 0) {
      const size = isVmSize(vm.size_key) ? vm.size_key : effectiveVmSize(null, this.env);
      requestedIdleS = clampVmIdleTimeoutS(req.requestedIdleTimeoutS, size);
      this.sql.exec(`UPDATE vms SET active_idle_timeout_s = MAX(active_idle_timeout_s, ?) WHERE vm_id = ?`, requestedIdleS, vmId);
    }
    // The leases outlive the command by the VM's idle window, so the reaper stops an idle VM at its idle timeout, not
    // at its lease: a lease ran 600 s from the VM's boot or reuse, so past that a VM with a 300 s or 540 s window was
    // stopped about 180 s (timeout + grace) after its last command (idle-window experiment, 2026-12-08).
    const idleS = Math.max(vm.idle_timeout_s, vm.active_idle_timeout_s ?? 0, requestedIdleS);
    const leaseUntil = keepAliveUntil + idleS * 1000;
    // A command ran: a prewarmed VM's short idle timeout becomes the active one (activeIdleTimeoutS).
    this.sql.exec(
      `UPDATE vms SET last_active_at = ?, lease_expires_at = MAX(lease_expires_at, ?), busy_until = MAX(busy_until, ?),
         idle_timeout_s = MAX(idle_timeout_s, active_idle_timeout_s)
       WHERE vm_id = ?`,
      startedAt,
      leaseUntil,
      keepAliveUntil,
      vmId,
    );
    this.sql.exec(
      `UPDATE refs SET lease_expires_at = MAX(lease_expires_at, ?) WHERE name = ? AND lease_holder = ? AND lease_epoch = ?`,
      leaseUntil,
      vm.ref,
      vm.holder,
      vm.lease_epoch,
    );

    // The exec also returns the workspace's first delta chunk, so a command and its commit take one daemon round trip
    // (a read-only workspace has nothing to collect); later chunks of a large delta come from /collect_delta.
    const collect = !req.commit?.skip && !accessFromKey(vm.access_key).readOnly;
    // Before dispatch: a failure here has not run the command.
    await this.flushPendingAcks(vmId);
    const execOut = await this.vmDaemon<ContainerExecResponse>(vmId, "/exec", {
      vmId,
      execId,
      command: req.command,
      cwd: req.cwd ?? "",
      env: req.env ?? {},
      timeoutS,
      ...(collect ? { collect: DELTA_COLLECT_OPTIONS } : {}),
    });
    const durationMs = Math.max(Date.now() - startedAt, 1);
    const execReturnedAt = Date.now();
    let commitTiming: ExecCommitTiming | undefined;
    // Collecting and committing a large delta takes its own time; stay "active" through it.
    this.sql.exec(`UPDATE vms SET last_active_at = ? WHERE vm_id = ?`, Date.now(), vmId);

    const baseCommit = vm.head_commit;
    const baseCommitObj = await this.getCommitFast(baseCommit);
    let commitRes: CamelFsVmExecResult["commit"] = {
      changed: false,
      commit: baseCommit,
      tree: baseCommitObj.tree,
      filesChanged: [],
    };
    let commitFailure: ApiError | null = null;

    const stdout = execOut.stdout ?? "";
    const stderr = execOut.stderr ?? "";
    const stdoutTruncated = Boolean(execOut.stdoutTruncated);
    const stderrTruncated = Boolean(execOut.stderrTruncated);
    const responseFor = (commit: CamelFsVmExecResult["commit"]): CamelFsVmExecResult => ({
      execId,
      // The instance type this VM runs at: what its VM time is billed at.
      ...(isVmSize(vm.size_key) ? { instanceType: vm.size_key } : {}),
      exitCode: execOut.exitCode,
      stdout,
      stderr,
      cwd: execOut.cwd || "/workspace",
      timedOut: execOut.timedOut,
      ...(stdoutTruncated || stderrTruncated
        ? {
            truncated: {
              stdout: stdoutTruncated,
              stderr: stderrTruncated,
              stdoutBytes: execOut.stdoutBytes ?? encoder.encode(stdout).byteLength,
              stderrBytes: execOut.stderrBytes ?? encoder.encode(stderr).byteLength,
            },
          }
        : {}),
      durationMs,
      billableMs: durationMs,
      commit,
    });
    // The command ran: its receipt and its VM time are written once, in the transaction that publishes its commit
    // when there is one, so a retry of this execId returns this result (and is never charged again) whatever fails
    // after the ref moved.
    let response: CamelFsVmExecResult | null = null;
    const recordExec = (commit: CamelFsVmExecResult["commit"]) => {
      response = responseFor(commit);
      this.writeExecReceiptSync(vmId, execId, response, durationMs);
    };

    if (!req.commit?.skip) {
      try {
        if (collect && !execOut.delta && !execOut.deltaDeferred) {
          // The daemon could not collect the workspace after the command (it names why), or it predates the delta in
          // /exec: either way nothing is committed, and the changes stay in the workspace for the next command.
          const e = execOut.deltaError;
          throw e?.code
            ? new ApiError(e.status && e.status >= 400 ? e.status : 500, e.code, e.message || e.code)
            : new ApiError(502, "exec_delta_missing", "The sandbox answered the command without its workspace changes");
        }
        const author = (req.commit?.author ?? "").trim() || `agent:${vm.holder}`;
        const message =
          (req.commit?.message ?? "").trim() ||
          `bash: ${req.command.replaceAll("\n", "; ").slice(0, 72)}`;
        // A large delta is committed in several batches: the first publishes the receipt, each later one brings it up
        // to date, so a retry of this execId answers what was committed.
        const stageStart = Date.now();
        const out = await this.checkpointWorkspace(vmId, author, message, {
          first: execOut.delta,
          eventSource: "agent",
          onCommitted: (commit, batch) => {
            if (batch === 0) recordExec(commit);
            else this.updateExecReceiptCommitSync(vmId, execId, commit);
          },
        });
        commitTiming = { ...out.timing, chunks: out.chunks, gapMs: stageStart - execReturnedAt, stageMs: out.stageMs, publishMs: out.publishMs };
        if (out.commit) commitRes = out.commit;
        if (out.skipped.length) commitRes = { ...commitRes, skipped: out.skipped };
        if (out.error) throw out.error;
      } catch (err) {
        // The command ran: its exit status, output and VM time are kept whatever the checkpoint met. A VM lost now
        // (the daemon marked it lost) took its uncommitted changes with it; that is this command's commit error,
        // never a reason to run the command again. Otherwise the workspace still holds every change (nothing was
        // acked) and the next command's collect picks the files up again.
        commitFailure = isVmLostError(err)
          ? new ApiError(410, "vm_lost",
            "the sandbox was lost after the command finished and before its file changes were committed; those changes are gone")
          : err instanceof ApiError ? err : new ApiError(500, "commit_failed", err instanceof Error ? err.message : String(err));
        console.error("camelfs: exec commit failed; workspace changes stay uncommitted", {
          vmId,
          execId,
          code: commitFailure.code,
          message: commitFailure.message,
        });
        // Batches committed before the failure stay committed (and acked); the rest stays in the workspace.
        commitRes = commitRes.changed
          ? { ...commitRes, error: { code: commitFailure.code, message: commitFailure.message } }
          : {
            changed: false,
            commit: baseCommit,
            tree: baseCommitObj.tree,
            filesChanged: [],
            error: { code: commitFailure.code, message: commitFailure.message },
          };
      }
    }

    // No commit published the receipt: the command ran all the same (and the VM may have been force-stopped
    // meanwhile), so it is written now, with its VM time. After a batch committed and a later one failed, the receipt
    // holds what was committed and the error.
    if (!response) this.ctx.storage.transactionSync(() => recordExec(commitRes));
    else if (commitRes.error || commitRes.pending || commitRes.skipped) this.ctx.storage.transactionSync(() => this.updateExecReceiptCommitSync(vmId, execId, commitRes));
    // Files an earlier VM of this holder stopped with, left out as over the per-file limit: told once, on the next
    // command (the stop had no command to report them on).
    const lostKey = `${LOST_ON_STOP_KEY_PREFIX}${vm.holder}`;
    const lostOnStop = this.ctx.storage.kv.get<SkippedFile[]>(lostKey);
    if (lostOnStop?.length) {
      commitRes = { ...commitRes, lostOnStop };
      this.ctx.storage.kv.delete(lostKey);
    }
    const result = responseFor(commitRes);
    if (commitTiming) {
      // On the answer only (the receipt was written with the commit): a diagnostic, not part of the command's result.
      const timing = { ...commitTiming, totalMs: Date.now() - execReturnedAt };
      result.commit = { ...result.commit, timing };
      logEvent("camelfs_commit_timing", { vmId, execId, ...timing });
    }
    return result;
  }

  /**
   * The receipt of one command and its VM time. Call inside a transaction. The streams go to their own rows, in
   * pieces of at most RECEIPT_OUTPUT_PART_CHARS UTF-16 units (at most 3 UTF-8 bytes each), so no row passes 2 MB.
   */
  private writeExecReceiptSync(vmId: string, execId: string, response: CamelFsVmExecResult, durationMs: number): void {
    const now = Date.now();
    this.sql.exec(
      `UPDATE vms
       SET last_active_at = ?, total_duration_ms = total_duration_ms + ?, billed_ms = billed_ms + ?
       WHERE vm_id = ?`,
      now,
      durationMs,
      durationMs,
      vmId,
    );
    this.sql.exec(
      `INSERT INTO exec_receipts (vm_id, exec_id, response_json, created_at) VALUES (?, ?, ?, ?)`,
      vmId,
      execId,
      JSON.stringify({ ...response, stdout: "", stderr: "", outputsStored: true }),
      now,
    );
    for (const [stream, text] of [["stdout", response.stdout], ["stderr", response.stderr]] as const) {
      for (let part = 0, at = 0; at < text.length; part++) {
        let end = Math.min(at + RECEIPT_OUTPUT_PART_CHARS, text.length);
        // Never split a surrogate pair across two rows.
        if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1]!)) end--;
        this.sql.exec(
          `INSERT INTO exec_receipt_outputs (vm_id, exec_id, stream, part, text, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
          vmId,
          execId,
          stream,
          part,
          text.slice(at, end),
          now,
        );
        at = end;
      }
    }
  }

  private readExecReceipt(vmId: string, execId: string): CamelFsVmExecResult | null {
    const row = this.sql
      .exec<{ response_json: string }>(`SELECT response_json FROM exec_receipts WHERE vm_id = ? AND exec_id = ?`, vmId, execId)
      .toArray()[0];
    if (!row) return null;
    const { outputsStored: _, ...response } = JSON.parse(row.response_json) as CamelFsVmExecResult & { outputsStored?: boolean };
    const parts = this.sql
      .exec<{ stream: string; text: string }>(
        `SELECT stream, text FROM exec_receipt_outputs WHERE vm_id = ? AND exec_id = ? ORDER BY stream, part`,
        vmId,
        execId,
      )
      .toArray();
    response.stdout = parts.filter((p) => p.stream === "stdout").map((p) => p.text).join("");
    response.stderr = parts.filter((p) => p.stream === "stderr").map((p) => p.text).join("");
    return response;
  }

  /**
   * Streams the VM's uncommitted changes out of the daemon in bounded chunks (two-phase protocol:
   * nothing is consumed until ackWorkspaceDelta). Each chunk's blobs are made durable as they
   * arrive (small ones through the SQLite write-through + outbox, large ones straight to R2), so
   * only one chunk of file data is ever in memory and the subrequest count stays bounded.
   */
  /** `first`: the first chunk, when the exec already returned it (`/exec` with `collect`); later chunks are fetched. */
  private async collectWorkspaceDelta(vmId: string, preserve=false, first?: ContainerDeltaResponse): Promise<StagedWorkspaceDelta> {
    const staged: StagedWorkspaceDelta = { updates: [], deltaIds: [], chunks: 0, twoPhase: true, timing: newCommitTiming(), skipped: [] };
    // A read-only workspace is mounted read-only: it never has changes and never produces a commit.
    // (Its daemon would refuse the collect with 409 workspace_read_only.)
    if (accessFromKey(this.getVmRow(vmId)?.access_key).readOnly) return staged;
    if (!first) await this.flushPendingAcks(vmId);
    const seen = new Set<string>();
    let directR2Puts = 0;
    let afterPath = "";
    const collect = (after: string) => this.collectDeltaChunk(vmId, after);
    // The next chunk is collected while this one stages: a collect is read-only on the daemon, and its cursor is the
    // last path of the chunk in hand. Only one collect runs ahead, and it starts once this chunk's blobs were read, so
    // a chunk's blobs are never pushed out of the daemon's store (it keeps four chunks) before they are copied.
    let ahead: Promise<ContainerDeltaResponse> | null = first?.deltaId ? Promise.resolve(first) : null;
    try {
      for (;;) {
        const waitStart = Date.now();
        const chunk = await (ahead ?? collect(afterPath));
        ahead = null;
        staged.timing.collectWaitMs += Date.now() - waitStart;
        // One batch stays within MAX_DIRECT_R2_PUTS_PER_COMMIT storage requests: a chunk that would pass it waits for
        // the next batch (checkpointWorkspace), unless it is the batch's first (a chunk is bounded by its own options).
        // Each staged chunk costs two more requests (its collect and its storage admission), and a batch stages at most
        // CHECKPOINT_MAX_CHUNKS_PER_BATCH chunks (the daemon forgets unacked chunks past 64). The chunk left out is never
        // acked, so the daemon reports its paths again on the next collect.
        if (
          staged.chunks > 0 && chunk.deltaId &&
          (directR2Puts + 2 * (staged.chunks + 1) + chunkStorageRequests(chunk) > MAX_DIRECT_R2_PUTS_PER_COMMIT ||
            staged.chunks + 1 > CHECKPOINT_MAX_CHUNKS_PER_BATCH)
        ) {
          staged.more = true;
          break;
        }
        staged.timing.daemonCollectMs += chunk.timing?.collectMs ?? 0;
        staged.timing.daemonEncodeMs += chunk.timing?.encodeMs ?? 0;
        staged.chunks++;
        for (const f of chunk.skipped ?? []) {
          if (typeof f?.path === "string" && !staged.skipped.some((x) => x.path === f.path)) staged.skipped.push(f);
        }
        if (chunk.deltaId) staged.deltaIds.push(chunk.deltaId);
        else staged.twoPhase = false; // legacy daemon: it consumed the delta, there is nothing to ack
        if (staged.chunks === 1) await this.testHold("after_first_chunk");
        let nextAfter: string | null = null;
        if (chunk.hasMore && chunk.nextAfterPath) {
          if (chunk.nextAfterPath <= afterPath) {
            throw new ApiError(500, "delta_cursor_stuck", `collect_delta cursor did not advance past "${afterPath}"`);
          }
          nextAfter = chunk.nextAfterPath;
        }
        // A legacy daemon (no deltaId) consumes what it reports: never collect ahead of a chunk not yet staged.
        const startNext = nextAfter !== null && chunk.deltaId
          ? () => {
            ahead = collect(nextAfter!);
            ahead.catch(() => {}); // awaited below; a failure while staging must not surface as unhandled
          }
          : undefined;
        directR2Puts += await this.stageDeltaChunk(vmId, chunk, staged.updates, seen, preserve, staged.timing, startNext);
        if (nextAfter === null) break;
        afterPath = nextAfter;
      }
    } finally {
      // A chunk that failed to stage leaves its read-ahead in flight: wait for it, so no daemon call outlives the commit.
      if (ahead) await (ahead as Promise<ContainerDeltaResponse>).catch(() => {});
    }
    return staged;
  }

  /**
   * One /collect_delta chunk, in the binary delta framing when the daemon and the container DO have it (raw bytes, no
   * base64: a third fewer bytes through the container-DO hop and no decode here). A daemon that does not know `binary`
   * answers JSON, which is read the same; a container DO from before proxyBytes (a deferred code update) fails the
   * call, and the chunk is asked for again as JSON. Either is remembered per VM and logged once.
   */
  protected async collectDeltaChunk(vmId: string, afterPath: string): Promise<ContainerDeltaResponse> {
    const payload = { vmId, twoPhase: true, afterPath, ...DELTA_COLLECT_OPTIONS };
    if (!this.binaryDeltaUnsupported.has(vmId)) {
      try {
        const { contentType, bytes } = await callContainerDaemonBytes(this.env, vmId, "/collect_delta", { ...payload, binary: true });
        if (!contentType.toLowerCase().startsWith(BINARY_DELTA_CONTENT_TYPE)) {
          this.binaryDeltaUnsupported.add(vmId);
          logEvent("camelfs_binary_delta_unsupported", { vmId, why: "daemon answered JSON" });
        }
        return parseDeltaChunk(contentType, bytes);
      } catch (err) {
        if (isVmLostError(err)) {
          await this.markVmLost(vmId, "daemon /collect_delta answered vm_lost");
          throw err;
        }
        // The daemon's own errors (an ApiError with its code) are the chunk's answer; only a missing path falls back.
        if (err instanceof ApiError && err.code !== "delta_frame_invalid") throw err;
        this.binaryDeltaUnsupported.add(vmId);
        logEvent("camelfs_binary_delta_unsupported", { vmId, why: err instanceof Error ? err.message : String(err) }, { level: "warn" });
      }
    }
    return this.vmDaemon<ContainerDeltaResponse>(vmId, "/collect_delta", payload);
  }

  /** Persists one chunk's blobs and appends its tree edits. Returns the number of direct R2 puts made. */
  private async stageDeltaChunk(
    vmId: string,
    chunk: ContainerDeltaResponse,
    updates: TreeUpdate[],
    seen: Set<string>,
    preserve=false,
    timing: CommitTiming = newCommitTiming(),
    /** Called once this chunk's blobs were read from the daemon (at once when it has none): the next collect may start. */
    blobsRead?: () => void,
  ): Promise<number> {
    const decodeStart = Date.now();
    const updatesBefore = updates.length;
    for (const delPath of chunk.deletes ?? []) {
      const norm = exactWorkspacePath(delPath);
      if (seen.has(norm)) continue;
      seen.add(norm);
      updates.push({ path: norm, entry: null });
    }
    const hot: Array<{ hash: string; data: Uint8Array }> = [];
    const large: Array<{ kind: ObjectKind; hash: string; data: Uint8Array }> = [];
    const blobs: Array<{ hash: string; size: number }> = [];
    let blobSubrequests = 0;
    for (const put of chunk.puts ?? []) {
      const norm = exactWorkspacePath(put.path);
      if (seen.has(norm)) continue;
      seen.add(norm);
      if (put.linkTarget) {
        const targetBytes = encoder.encode(put.linkTarget);
        const hash = await hashObject("blob", targetBytes);
        hot.push({ hash, data: targetBytes });
        updates.push({
          path: norm,
          entry: {
            path: norm,
            type: "symlink",
            size: targetBytes.byteLength,
            mode: put.mode || 0o777,
            hash,
            linkTarget: put.linkTarget,
          },
        });
        continue;
      }
      if (put.blob) {
        const { size, objectHash } = put.blob;
        if (!chunk.deltaId || !Number.isSafeInteger(size) || size < 0 || !/^[0-9a-f]{64}$/.test(objectHash)) {
          throw new ApiError(502, "delta_blob_invalid", `the sandbox described "${norm}" as a blob it cannot be read as`);
        }
        blobs.push({ hash: objectHash, size });
        // Each range is one daemon call and, past one range, one R2 part (plus the multipart create and complete). An
        // upload (uploadDeltaBlob) is three: the ticket, the daemon call and the head; count whichever is more.
        const ranges = Math.max(1, Math.ceil(size / DELTA_BLOB_RANGE_BYTES));
        blobSubrequests += Math.max(3, ranges === 1 ? 2 : 2 * ranges + 2);
        updates.push({
          path: norm,
          entry: { path: norm, type: "file", size, mode: put.mode || DEFAULT_FILE_MODE, hash: objectHash },
        });
        continue;
      }
      const data = put.data ?? (put.base64 ? base64ToBytes(put.base64) : new Uint8Array(0));
      const hash = await hashObject("blob", data);
      if (data.byteLength > HOT_BLOB_MAX_BYTES) large.push({ kind: "blob", hash, data });
      else hot.push({ hash, data });
      updates.push({
        path: norm,
        entry: { path: norm, type: "file", size: data.byteLength, mode: put.mode || DEFAULT_FILE_MODE, hash },
      });
    }
    timing.decodeHashMs += Date.now() - decodeStart;
    timing.files += updates.length - updatesBefore;
    timing.bytes += hot.reduce((n, b) => n + b.data.byteLength, 0) + large.reduce((n, b) => n + b.data.byteLength, 0);
    timing.blobs += blobs.length;
    timing.blobBytes += blobs.reduce((n, b) => n + b.size, 0);
    if (blobs.length === 0) blobsRead?.();
    // No limit here: collectWorkspaceDelta ends a batch before a chunk that would pass MAX_DIRECT_R2_PUTS_PER_COMMIT, and
    // checkpointWorkspace commits the rest in later batches. (A 413 delta_too_large here was deterministic: the same
    // delta failed every checkpoint, and the reaper then stopped the VM without its changes.)
    let phase = Date.now();
    // The objects that go to R2 here (large files, daemon-held blobs) get their owner recorded in the object index
    // before they are put or deduplicated (gcRegister), in parallel with the admission this chunk already waits for.
    const [admitted, registered] = await Promise.allSettled([
      this.admitObjects([...large,...hot,...blobs],preserve),
      this.gcRegister([...large.map((b) => ({ hash: b.hash, bytes: b.data.byteLength })), ...blobs.map((b) => ({ hash: b.hash, bytes: b.size }))]),
    ]);
    if (admitted.status === "rejected") throw admitted.reason;
    if (registered.status === "rejected") throw registered.reason;
    timing.admitMs += Date.now() - phase;
    phase = Date.now();
    // The large files and the daemon-held blobs go to R2 together: they are independent requests.
    const sent = await Promise.allSettled([
      large.length > 0 ? putObjectsParallel(this.bucket, large, 6) : Promise.resolve(),
      (async () => {
        // DELTA_BLOB_COPIES at a time: at most that many ranges (5 MiB each) of large files are in this isolate at once.
        // Blobs past one part go one at a time: each is already sent as concurrent parts, and the container DO holds
        // one part upload at once (a second would be sent whole).
        let partUploads: Promise<unknown> = Promise.resolve();
        await forEachLimit(blobs, DELTA_BLOB_COPIES, async (b) => {
          const send = () => this.uploadDeltaBlob(vmId, chunk.deltaId!, b.hash, b.size, timing);
          let uploaded: boolean;
          if (b.size > VERIFIED_BLOB_PART_BYTES) {
            const turn = partUploads.then(send);
            partUploads = turn.catch(() => {});
            uploaded = await turn;
          } else uploaded = await send();
          if (uploaded) timing.blobUploads++;
          else await this.copyDeltaBlob(vmId, chunk.deltaId!, b.hash, b.size);
        });
        if (blobs.length > 0) blobsRead?.();
      })(),
    ]);
    for (const r of sent) if (r.status === "rejected") throw r.reason;
    timing.largePutMs += large.length > 0 ? Date.now() - phase : 0;
    timing.blobCopyMs += blobs.length > 0 ? Date.now() - phase : 0;
    if (hot.length > 0) {
      phase = Date.now();
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        for (const b of hot) {
          this.sql.exec(
            `INSERT OR IGNORE INTO hot_blobs (hash, data, size, updated_at) VALUES (?, ?, ?, ?)`,
            b.hash,
            b.data,
            b.data.byteLength,
            now,
          );
          this.sql.exec(
            `INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, 'blob', ?, ?)`,
            b.hash,
            b.data,
            now,
          );
        }
      });
      timing.hotWriteMs += Date.now() - phase;
    }
    return large.length + blobSubrequests;
  }

  /**
   * Copies one blob the daemon kept for a chunk into R2 under its object hash, reading it in ranges. The bytes are
   * hashed as they pass and must match the hash the tree will name; a mismatch, a short read or a blob the daemon no
   * longer holds fails the checkpoint (nothing is acked, the next collect reports the file again).
   */
  /**
   * Has the daemon send one kept blob straight to R2 through this VM's container DO (its gateway hashes the bytes
   * and stores them only when they match; objects/storeVerifiedBlob), then confirms the object is there. Returns
   * false when this path is not available: no container DO binding (an external daemon), a container DO or daemon
   * from before uploads (remembered per VM), or an upload that failed. The caller then copies the blob through
   * /delta_blob, as before, so a failure here costs time, never the commit. Each fallback is logged.
   */
  private async uploadDeltaBlob(vmId: string, deltaId: string, objectHash: string, size: number, timing?: CommitTiming): Promise<boolean> {
    const ns = this.env.CAMELFS_CONTAINER_DO;
    if (this.env.CAMELFS_CONTAINER_URL || !ns || this.blobUploadUnsupported.has(vmId)) return false;
    const unsupported = (why: string) => {
      this.blobUploadUnsupported.add(vmId);
      logEvent("camelfs_blob_upload_unsupported", { vmId, why });
      return false;
    };
    let ticket: string;
    try {
      ({ ticket } = await ns.get(ns.idFromName(vmId)).takeBlobUpload(objectHash, size));
    } catch (err) {
      // A container DO still on code from before uploads has no such method.
      return unsupported(`container DO: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      const res = await this.vmDaemon<{ parts?: number }>(vmId, "/delta_blob_upload", { vmId, deltaId, objectHash, ticket, size });
      if (timing && typeof res?.parts === "number" && res.parts > 1) timing.blobParts += res.parts;
    } catch (err) {
      if (isVmLostError(err)) throw err;
      if (err instanceof ApiError && (err.status === 404 || err.code === "blob_upload_unsupported")) {
        return unsupported(`daemon: ${err.code}`);
      }
      if (err instanceof ApiError && err.code === "delta_blob_unknown") throw err; // /delta_blob would fail the same way
      logEvent("camelfs_blob_upload_failed", { vmId, objectHash, size, error: err }, { level: "warn" });
      return false;
    }
    // The daemon relays the gateway's answer, so it is checked here: the object exists with the size the tree names.
    const head = await this.bucket.head(objectKey(objectHash));
    if (!head || head.size !== size) {
      logEvent("camelfs_blob_upload_failed", { vmId, objectHash, size, error: head ? `stored ${head.size} bytes` : "not stored" }, { level: "warn" });
      return false;
    }
    return true;
  }

  private async copyDeltaBlob(vmId: string, deltaId: string, objectHash: string, size: number): Promise<void> {
    const read = async (offset: number): Promise<Uint8Array> => {
      const length = Math.min(DELTA_BLOB_RANGE_BYTES, size - offset);
      const res = await this.vmDaemon<{ base64?: string; size?: number }>(vmId, "/delta_blob", { vmId, deltaId, objectHash, offset, length });
      const bytes = base64ToBytes(res.base64 ?? "");
      if (res.size !== size || bytes.byteLength !== length) {
        throw new ApiError(502, "delta_blob_mismatch", `the sandbox returned ${bytes.byteLength} of ${length} bytes at ${offset} of a ${size}-byte file`);
      }
      return bytes;
    };
    const digest = new crypto.DigestStream("SHA-256");
    const hashed = digest.getWriter();
    await hashed.write(encoder.encode(`blob ${size}\0`));
    const verify = async () => {
      await hashed.close();
      const got = Array.from(new Uint8Array(await digest.digest), (b) => b.toString(16).padStart(2, "0")).join("");
      if (got !== objectHash) {
        throw new ApiError(502, "delta_blob_mismatch", `a collected file's bytes hash to ${got}, not ${objectHash}`);
      }
    };
    if (size <= DELTA_BLOB_RANGE_BYTES) {
      const data = await read(0);
      await hashed.write(data);
      await verify();
      await putObjectPrehashed(this.bucket, "blob", objectHash, data);
      return;
    }
    const upload = await this.bucket.createMultipartUpload(objectKey(objectHash), { customMetadata: { kind: "blob" } });
    try {
      const parts: R2UploadedPart[] = [];
      for (let offset = 0, n = 1; offset < size; n++) {
        const data = await read(offset);
        await hashed.write(data);
        parts.push(await upload.uploadPart(n, data));
        offset += data.byteLength;
      }
      await verify();
      await upload.complete(parts);
    } catch (err) {
      await upload.abort().catch(() => {});
      throw err;
    }
  }

  /** Builds tree + commit objects over baseTreeHash from staged updates. Pure: writes nothing. */
  private async buildCommitFromUpdates(
    baseCommit: string,
    baseTreeHash: string,
    author: string,
    message: string,
    updates: TreeUpdate[],
    now = Date.now(),
  ): Promise<{
    changed: boolean;
    commit: string;
    tree: string;
    filesChanged: string[];
    changes: RepoFileChangeCounts;
    treeEntries: TreeEntry[];
    treeBytes: Uint8Array;
    commitObj: CommitObject;
    commitBytes: Uint8Array;
  } | null> {
    const entries = await this.getTreeFast(baseTreeHash);
    const treeMap = new Map<string, TreeEntry>(entries.map((e) => [e.path, e]));
    const needChangeCounts = !this.repoEventsMutedAt("checkpoint", now);
    const hadBefore = needChangeCounts ? new Map<string, boolean>() : null;
    const changed = new Set<string>();
    for (const u of updates) {
      if (hadBefore && !hadBefore.has(u.path)) {
        hadBefore.set(u.path, treeMap.has(u.path));
      }
      if (u.entry === null) {
        if (treeMap.delete(u.path)) changed.add(u.path);
        continue;
      }
      const prev = treeMap.get(u.path);
      if (!prev || prev.hash !== u.entry.hash || prev.mode !== u.entry.mode || prev.type !== u.entry.type) {
        treeMap.set(u.path, u.entry);
        changed.add(u.path);
      }
    }
    if (changed.size === 0) return null;
    const changes: RepoFileChangeCounts = { added: 0, modified: 0, deleted: 0 };
    if (hadBefore) {
      for (const p of changed) {
        const had = hadBefore.get(p) ?? false;
        const has = treeMap.has(p);
        if (!had && has) changes.added++;
        else if (had && !has) changes.deleted++;
        else if (had && has) changes.modified++;
      }
    }
    const treeEntries = [...treeMap.values()];
    assertMountableTree(treeEntries);
    const treeBytes = encodeTreeBytes(treeEntries);
    const tree = await hashObject("tree", treeBytes);
    const commitObj: CommitObject = { tree, parents: [baseCommit], author, message, createdAt: now };
    const commitBytes = encodeCommitBytes(commitObj);
    const commit = await hashObject("commit", commitBytes);
    return { changed: true, commit, tree, filesChanged: [...changed].sort(), changes, treeEntries, treeBytes, commitObj, commitBytes };
  }

  /**
   * Commits staged updates onto the VM's ref in one transaction: CAS on the ref head and on the ref
   * and VM agreeing on the lease epoch, then tree + commit into the hot cache and outbox and the ref
   * and VM head advance together. A head moved by the same holder during the exec (a file-tool
   * write) is absorbed by rebasing the updates onto the new head once; a lease taken by someone
   * else is a conflict.
   */
  private async commitStagedDelta(
    vmId: string,
    author: string,
    message: string,
    staged: StagedWorkspaceDelta,
    preserve=false,
    /** Runs inside the transaction that moves the ref, with the commit it publishes (the exec's receipt). */
    onCommitted?: (commit: CamelFsVmExecResult["commit"]) => void,
    eventSource: RepoEventSource = "agent",
  ): Promise<CamelFsVmExecResult["commit"]> {
    await this.testHold("before_commit");
    const ref = this.getVmRow(vmId)?.ref;
    if (!ref) throw new ApiError(410, "vm_stopped", `vm "${vmId}" stopped before its workspace changes were committed`);
    return this.withRefLock(ref, () => this.commitStagedDeltaLocked(vmId, author, message, staged, preserve, onCommitted, eventSource));
  }

  /**
   * Paths of the staged chunks that a file-tool write changed after they were collected: the live workspace and the
   * daemon's baseline hold that newer write, which publishes itself, so the collected bytes must not. Empty for a
   * daemon without /check_delta (an image from before it), which keeps the earlier behaviour until it is replaced.
   */
  private async stalePaths(vmId: string, staged: StagedWorkspaceDelta): Promise<Set<string>> {
    if (!staged.twoPhase || staged.deltaIds.length === 0) return new Set();
    try {
      const res = await this.vmDaemon<{ stale?: string[]; unknown?: string[] }>(vmId, "/check_delta", { vmId, deltaIds: staged.deltaIds });
      if (res.unknown?.length) {
        throw new ApiError(409, "delta_unknown", "the sandbox no longer holds this checkpoint's collected changes; they are collected again next time");
      }
      return new Set(res.stale ?? []);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404 && err.code !== "delta_unknown") {
        console.warn("camelfs: daemon has no /check_delta (older image); the checkpoint cannot see later file-tool writes", vmId);
        return new Set();
      }
      throw err;
    }
  }

  protected async commitStagedDeltaLocked(
    vmId: string,
    author: string,
    message: string,
    staged: StagedWorkspaceDelta,
    preserve: boolean,
    onCommitted?: (commit: CamelFsVmExecResult["commit"]) => void,
    eventSource: RepoEventSource = "agent",
  ): Promise<CamelFsVmExecResult["commit"]> {
    const meta = this.requireLineage();
    for (let attempt = 0; ; attempt++) {
      const vm = this.getVmRow(vmId);
      if (!vm || vm.state !== "running") {
        throw new ApiError(410, "vm_stopped", `vm "${vmId}" stopped before its workspace changes were committed`);
      }
      // The head first, then the daemon: a file-tool write after this read moves the head and fails the CAS below.
      const base = vm.head_commit;
      const stale = await this.stalePaths(vmId, staged);
      const updates = stale.size ? staged.updates.filter((u) => !stale.has(u.path)) : staged.updates;
      const baseObj = await this.getCommitFast(base);
      const built = await this.buildCommitFromUpdates(base, baseObj.tree, author, message, updates);
      if (!built) {
        return { changed: false, commit: base, tree: baseObj.tree, filesChanged: [] };
      }
      await this.admitObjects([{hash:built.tree,data:built.treeBytes},{hash:built.commit,data:built.commitBytes}],preserve);
      const now = Date.now();
      let checkpointDueAt = null as number | null;
      try {
        this.ctx.storage.transactionSync(() => {
          const freshVm = this.getVmRow(vmId);
          if (!freshVm || freshVm.state !== "running") {
            throw new ApiError(410, "vm_stopped", `vm "${vmId}" stopped before its workspace changes were committed`);
          }
          const curRef = this.getRefRow(freshVm.ref);
          if (!curRef || curRef.lease_epoch !== freshVm.lease_epoch) {
            throw new ApiError(409, "ref_leased", `ref "${freshVm.ref}" lease changed during exec`);
          }
          if (curRef.commit_hash !== base || freshVm.head_commit !== base) {
            throw new ApiError(409, "cas_conflict", `ref "${freshVm.ref}" head changed during exec`);
          }
          // Each path this commit writes, exactly as stored, against the holder's policies as they stand now (the
          // sandbox's mounts enforce the policy it booted with; the repo is what later boots and readers see).
          const req = {
            puts: updates.filter((u) => u.entry !== null).map((u) => ({ path: u.path })),
            deletes: updates.filter((u) => u.entry === null).map((u) => u.path),
          };
          for (const access of this.holderPolicies(freshVm.holder, freshVm)) {
            const denied = deniedWritePath(access, req);
            if (denied !== null) throw workspaceReadOnlyError(denied || undefined);
          }
          this.putMetaRow("tree", built.tree, JSON.stringify(built.treeEntries));
          this.rememberTree(built.tree, built.treeEntries);
          this.putMetaRow("commit", built.commit, JSON.stringify(built.commitObj));
          this.indexCommits([built.commit]);
          this.sql.exec(
            `INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, 'tree', ?, ?)`,
            built.tree,
            built.treeBytes,
            now,
          );
          this.sql.exec(
            `INSERT OR IGNORE INTO r2_outbox (hash, kind, data, created_at) VALUES (?, 'commit', ?, ?)`,
            built.commit,
            built.commitBytes,
            now,
          );
          this.sql.exec(
            `UPDATE refs SET commit_hash = ?, tree_hash = ?, updated_at = ? WHERE name = ?`,
            built.commit,
            built.tree,
            now,
            freshVm.ref,
          );
          this.sql.exec(`UPDATE vms SET head_commit = ? WHERE vm_id = ?`, built.commit, vmId);
          if (staged.twoPhase) {
            for (const id of staged.deltaIds) {
              this.sql.exec(`INSERT OR IGNORE INTO pending_acks (vm_id, delta_id, created_at) VALUES (?, ?, ?)`, vmId, id, now);
            }
          }
          checkpointDueAt = this.recordCheckpointEventSync({
            lineage: meta.lineage,
            tenantId: meta.tenant_id,
            ref: freshVm.ref,
            commit: built.commit,
            parentCommit: base,
            source: eventSource,
            actor: boundRepoEventActor(author),
            changes: built.changes,
            now,
          });
          onCommitted?.({ changed: true, commit: built.commit, tree: built.tree, filesChanged: built.filesChanged });
        });
      } catch (err) {
        if (err instanceof ApiError && err.code === "cas_conflict" && attempt === 0) continue;
        throw err;
      }
      if (checkpointDueAt !== null) {
        await this.armAlarmNoLaterThan(checkpointDueAt).catch((err) => {
          console.warn("camelfs: arm repo event alarm failed", err instanceof Error ? err.message : String(err));
        });
      }
      this.triggerAsyncOutboxFlush();
      if (checkpointDueAt !== null && checkpointDueAt <= Date.now()) {
        this.ctx.waitUntil(this.flushDueRepoEvents().catch(() => {}));
      }
      return { changed: true, commit: built.commit, tree: built.tree, filesChanged: built.filesChanged };
    }
  }

  /**
   * Commits the VM's workspace changes in batches of at most MAX_DIRECT_R2_PUTS_PER_COMMIT storage requests (one commit
   * each, acked before the next collect, so the next batch starts where it ended), at most
   * CHECKPOINT_MAX_BATCHES_PER_CALL per call: one invocation's storage requests stay bounded whatever the delta's size.
   * Answers the last commit with every batch's files (`pending`: changes are left for the next checkpoint) and, when a
   * batch failed after an earlier one committed, that error (the committed batches stay). A failure before any batch
   * committed is thrown.
   */
  private async checkpointWorkspace(
    vmId: string,
    author: string,
    message: string,
    opts: {
      first?: ContainerDeltaResponse;
      preserve?: () => boolean;
      eventSource?: RepoEventSource;
      onCommitted?: (commit: CamelFsVmExecResult["commit"], batch: number) => void;
    } = {},
  ): Promise<{
    commit: CamelFsVmExecResult["commit"] | null;
    more: boolean;
    error?: unknown;
    /** Every batch's CommitTiming summed, its chunks, and the time spent staging and publishing (camelfs_commit_timing). */
    timing: CommitTiming;
    chunks: number;
    stageMs: number;
    publishMs: number;
    /** Files left out as over the daemon's per-file limit: everything else is committed; these stay in the live workspace only. */
    skipped: SkippedFile[];
  }> {
    const timing = newCommitTiming();
    let chunks = 0;
    let stageMs = 0;
    let publishMs = 0;
    const skipped: SkippedFile[] = [];
    const done = (r: { commit: CamelFsVmExecResult["commit"] | null; more: boolean; error?: unknown }) => ({ ...r, timing, chunks, stageMs, publishMs, skipped });
    let first = opts.first;
    let last: CamelFsVmExecResult["commit"] | null = null;
    const files: string[] = [];
    let committed = 0;
    const maxBatches = this.intOverride(this.env.CAMELFS_CHECKPOINT_BATCHES_PER_CALL, CHECKPOINT_MAX_BATCHES_PER_CALL);
    for (let batch = 0; batch < maxBatches; batch++) {
      try {
        const stageStart = Date.now();
        const staged = await this.collectWorkspaceDelta(vmId, opts.preserve?.() ?? false, first);
        stageMs += Date.now() - stageStart;
        first = undefined;
        chunks += staged.chunks;
        for (const f of staged.skipped) if (!skipped.some((x) => x.path === f.path)) skipped.push(f);
        for (const k of Object.keys(timing) as Array<keyof CommitTiming>) timing[k] += staged.timing[k];
        if (staged.updates.length > 0) {
          const n = committed;
          const withFiles = (c: CamelFsVmExecResult["commit"]): CamelFsVmExecResult["commit"] => ({
            ...c,
            filesChanged: [...files, ...c.filesChanged],
            ...(staged.more ? { pending: true } : {}),
          });
          const publishStart = Date.now();
          const cr = await this.commitStagedDelta(
            vmId,
            author,
            n === 0 ? message : `${message} (part ${n + 1})`,
            staged,
            opts.preserve?.() ?? false,
            opts.onCommitted ? (c) => opts.onCommitted!(withFiles(c), n) : undefined,
            opts.eventSource ?? "agent",
          );
          publishMs += Date.now() - publishStart;
          if (cr.changed) {
            await this.ackWorkspaceDelta(vmId, staged);
            files.push(...cr.filesChanged);
            last = { ...cr, filesChanged: [...files] };
            committed++;
          }
        }
        if (!staged.more) {
          if (last) delete last.pending;
          return done({ commit: last, more: false });
        }
        if (last) last.pending = true;
      } catch (err) {
        if (!last) throw err;
        return done({ commit: { ...last, pending: true }, more: true, error: err });
      }
    }
    if (last) last.pending = true;
    return done({ commit: last, more: true });
  }

  /** Brings an exec's receipt up to date with a later checkpoint batch's commit (checkpointWorkspace). Call inside a transaction. */
  private updateExecReceiptCommitSync(vmId: string, execId: string, commit: CamelFsVmExecResult["commit"]): void {
    const row = this.sql
      .exec<{ response_json: string }>(`SELECT response_json FROM exec_receipts WHERE vm_id = ? AND exec_id = ?`, vmId, execId)
      .toArray()[0];
    if (!row) return;
    const stored = JSON.parse(row.response_json) as CamelFsVmExecResult;
    this.sql.exec(
      `UPDATE exec_receipts SET response_json = ? WHERE vm_id = ? AND exec_id = ?`,
      JSON.stringify({ ...stored, commit }),
      vmId,
      execId,
    );
  }

  /** Tells the daemon the staged chunks are committed so its baseline advances. Best effort. */
  private async ackWorkspaceDelta(vmId: string, staged: StagedWorkspaceDelta): Promise<void> {
    if (!staged.twoPhase || staged.deltaIds.length === 0) return;
    if (this.testHooks.has("drop_ack")) {
      this.testHooks.delete("drop_ack");
      return;
    }
    try {
      await callContainerDaemon(this.env, vmId, "/ack_delta", "POST", { vmId, deltaIds: staged.deltaIds });
      const ids = staged.deltaIds;
      this.sql.exec(`DELETE FROM pending_acks WHERE vm_id = ? AND delta_id IN (${ids.map(() => "?").join(",")})`, vmId, ...ids);
    } catch (err) {
      // The commit is durable and its ids stay in pending_acks: flushPendingAcks delivers them before the VM's next
      // command or collect.
      console.warn("camelfs: ack_delta failed", vmId, err instanceof Error ? err.message : String(err));
    }
  }

  async renewVmLease(vmId: string, leaseS = 600): Promise<{ vmId: string; state: string; leaseExpiresAt: number }> {
    this.requireLineage();
    const vm = this.getVmRow(vmId);
    if (!vm) throw new ApiError(404, "not_found", `vm "${vmId}" not found`);
    if (vm.state !== "running") throw new ApiError(400, "invalid_request", `vm "${vmId}" is not running`);
    const lease = await this.leaseRef({ ref: vm.ref, holder: vm.holder, ttlMs: leaseS * 1000 });
    this.sql.exec(
      `UPDATE vms SET lease_epoch = ?, lease_expires_at = MAX(lease_expires_at, ?), last_active_at = ? WHERE vm_id = ?`,
      lease.epoch,
      lease.expiresAt,
      Date.now(),
      vmId,
    );
    await this.scheduleReapAlarm();
    return { vmId, state: "running", leaseExpiresAt: Math.max(lease.expiresAt, vm.lease_expires_at) };
  }

  async getVmAbuseStats(vmId:string):Promise<{stopped:boolean;egressBytes?:number;recoveryRequired?:boolean}> {
    return this.readVmAbuseStats(vmId,true);
  }

  /** Log-mode observation cannot trigger new stops, even against older daemon images.
   * Earlier persisted enforcement/recovery still requires the operator recovery action. */
  async getVmAbuseObservation(vmId:string):Promise<{stopped:boolean;egressBytes?:number;recoveryRequired?:boolean}> {
    return this.readVmAbuseStats(vmId,false);
  }

  private async readVmAbuseStats(vmId:string,cleanup:boolean):Promise<{stopped:boolean;egressBytes?:number;recoveryRequired?:boolean}> {
    if (lineageBindingPending(this.env)) refuseBindingPending(this.ctx, "lineage", this.bindingPending, "readVmAbuseStats");
    const vm=this.getVmRow(vmId);
    // Admission precedes /mount. A missing row can be a cold boot still in flight.
    if(!vm) return {stopped:false};
    if(vm.state!=="running") return {stopped:true};
    if(vm.abuse_stop_requested && vm.sync_failures>=STOP_SYNC_MAX_FAILURES) return {stopped:false,recoveryRequired:true};
    try {
      const stats = await callContainerDaemon<{ egressBytes?: number }>(this.env, vmId, `/stats?vmId=${encodeURIComponent(vmId)}`, "GET");
      return { stopped: false, egressBytes: stats.egressBytes };
    } catch(error) {
      if(!isVmUnavailableError(error)) throw error;
      if(!cleanup) {
        // A definite missing session can end observation accounting. A 404 may
        // instead mean an old daemon lacks the endpoint, so leave it untouched.
        if(isVmLostError(error)) return {stopped:true};
        throw error;
      }
      await this.retireUnavailableVm(vmId,error,"abuse probe found no VM session");
      return {stopped:true};
    }
  }

  private async retireUnavailableVm(vmId: string, error: unknown, reason: string): Promise<void> {
    // A 404 can mean an older daemon, with tenant processes still alive. Shut it
    // down before retiring the durable registration. A vm_lost response means
    // the daemon already confirmed that its session is gone.
    if (error instanceof ApiError && error.status === 404) {
      await this.stopVmContainer(vmId, "strict_tolerate_unavailable", "retire unavailable vm");
    }
    await this.markVmLost(vmId, reason);
  }

  /** Old daemon images lack /pause; retire those sessions instead of retrying forever. */
  private async pauseVmForAbuse(vmId:string):Promise<boolean> {
    try {
      await callContainerDaemon(this.env,vmId,"/pause","POST",{vmId});
      return true;
    } catch(error) {
      if(!isVmUnavailableError(error)) throw error;
      await this.retireUnavailableVm(vmId,error,"abuse pause found no compatible VM session");
      return false;
    }
  }

  /** Operator recovery keeps the workspace and resumes paused commands. */
  async resumeVmAfterAbuse(vmId:string):Promise<void> {
    if (lineageBindingPending(this.env)) refuseBindingPending(this.ctx, "lineage", this.bindingPending, "resumeVmAfterAbuse");
    const inProgress=this.stopping.get(vmId);
    if(inProgress) { await inProgress.catch(()=>{}); return this.resumeVmAfterAbuse(vmId); }
    this.resuming.add(vmId);
    const recovery=this.resumeVmAfterAbuseLocked(vmId);
    this.stopping.set(vmId,recovery);
    try { await recovery; }
    finally { this.stopping.delete(vmId); this.resuming.delete(vmId); }
  }

  private async resumeVmAfterAbuseLocked(vmId:string):Promise<void> {
    const vm=this.getVmRow(vmId);
    if(!vm || vm.state!=="running" || !vm.abuse_stop_requested) return;
    try { await callContainerDaemon(this.env,vmId,"/resume","POST",{vmId}); }
    catch(error) {
      if(!isVmUnavailableError(error)) throw error;
      await this.retireUnavailableVm(vmId,error,"abuse resume found no compatible VM session");
      return;
    }
    const now=Date.now();
    this.sql.exec("UPDATE vms SET abuse_stop_requested=0,sync_failures=0,last_active_at=?,lease_expires_at=MAX(lease_expires_at,?) WHERE vm_id=?",now,now+600_000,vmId);
    await this.scheduleReapAlarm();
  }

  /** Explicit operator-only escape hatch after a checkpoint cannot be recovered. */
  async forceRetireVm(vmId: string): Promise<void> {
    if (lineageBindingPending(this.env)) refuseBindingPending(this.ctx, "lineage", this.bindingPending, "forceRetireVm");
    const inProgress = this.stopping.get(vmId);
    if (inProgress) await inProgress.catch(() => {});
    await this.retireVm(vmId, {
      state: "lost",
      billElapsed: true,
      clearAbuseStop: true,
      containerMode: "strict_tolerate_unavailable",
      logLabel: "force retire vm",
      strictLease: true,
    });
  }

  async stopVmForAbuse(vmId:string):Promise<void> {
    if (lineageBindingPending(this.env)) refuseBindingPending(this.ctx, "lineage", this.bindingPending, "stopVmForAbuse");
    // A cold boot may not have published its row. The admission is still durable in TenantDO.
    if(!this.getVmRow(vmId)) { await destroyContainerInstance(this.env,vmId); return; }
    await this.stopVmInternal(vmId,true,{force:true,abuse:true});
  }

  async stopVm(vmId: string): Promise<{ vmId: string; state: string; commit: string; unbilledMs: number }> {
    if (lineageBindingPending(this.env)) refuseBindingPending(this.ctx, "lineage", this.bindingPending, "stopVm");
    this.requireLineage();
    return this.stopVmInternal(vmId, true);
  }

  /**
   * Stops a VM after committing its uncommitted workspace changes. A command in flight keeps the
   * VM (the caller sees state "running"); `force` overrides that for lineage deletion and
   * holder changes. A failed final sync keeps the VM too, so nothing is lost: the alarm retries
   * after STOP_SYNC_RETRY_MS, up to STOP_SYNC_MAX_FAILURES times for an ordinary stop. An abuse
   * stop is durable and keeps the paused VM until its checkpoint succeeds.
   */
  private async stopVmInternal(
    vmId: string,
    commitWorkspace: boolean,
    opts?: { force?: boolean; reap?: boolean; abuse?: boolean },
  ): Promise<{ vmId: string; state: string; commit: string; unbilledMs: number }> {
    if (lineageBindingPending(this.env)) refuseBindingPending(this.ctx, "lineage", this.bindingPending, "stopVmInternal");
    const vm = this.getVmRow(vmId);
    if (!vm) throw new ApiError(404, "not_found", `vm "${vmId}" not found`);
    if (vm.state !== "running") {
      await getTenantStub(this.env,this.requireLineage().tenant_id).finishAbuseVm(vmId,false);
      return { vmId: vm.vm_id, state: vm.state, commit: vm.head_commit, unbilledMs: 0 };
    }
    if (opts?.abuse) {
      // Persist before any external await: a later alarm, eviction or ordinary stop must keep
      // the same checkpoint guarantees, including when this request fails partway through.
      this.sql.exec("UPDATE vms SET abuse_stop_requested = 1 WHERE vm_id = ?", vmId);
      vm.abuse_stop_requested = 1;
    }
    const abuse = Boolean(vm.abuse_stop_requested);
    if(abuse && vm.sync_failures>=STOP_SYNC_MAX_FAILURES) {
      throw new ApiError(409,"vm_recovery_required",`VM checkpoint failed ${STOP_SYNC_MAX_FAILURES} times. The workspace is paused; an operator must resume or force-retire it.`);
    }
    if (this.isVmBusy(vm, Date.now()) && !opts?.force && !abuse) {
      return { vmId: vm.vm_id, state: "running", commit: vm.head_commit, unbilledMs: 0 };
    }
    const inProgress = this.stopping.get(vmId);
    if (inProgress) {
      // An ordinary stop can already be awaiting its snapshot. Stop execution immediately;
      // that stop rereads the durable flag before handling errors or destroying the VM.
      if (abuse && !this.resuming.has(vmId) && !await this.pauseVmForAbuse(vmId)) return {vmId,state:"lost",commit:vm.head_commit,unbilledMs:0};
      await inProgress.catch(() => {});
      return this.stopVmInternal(vmId, commitWorkspace, opts);
    }
    const run = this.stopVmLocked(vm, abuse || commitWorkspace, { ...opts, abuse });
    this.stopping.set(vmId, run);
    try {
      return await run;
    } catch(error) {
      const current=this.getVmRow(vmId);
      const code=error instanceof ApiError?error.code:undefined;
      if(current?.state==="running" && current.abuse_stop_requested && code!=="final_sync_failed" && code!=="final_sync_continuing" && code!=="vm_recovery_required") {
        // Pause and destruction failures count too; no automatic stop path may
        // retry an unavailable daemon forever.
        const failures=current.sync_failures+1;
        this.sql.exec("UPDATE vms SET sync_failures=? WHERE vm_id=?",failures,vmId);
        if(failures>=STOP_SYNC_MAX_FAILURES) {
          throw new ApiError(409,"vm_recovery_required",`VM stop failed ${STOP_SYNC_MAX_FAILURES} times. An operator must resume or force-retire it.`);
        }
        await this.scheduleReapAlarm();
      }
      throw error;
    } finally {
      this.stopping.delete(vmId);
    }
  }

  private async stopVmLocked(
    vm: VmRow,
    commitWorkspace: boolean,
    opts?: { force?: boolean; reap?: boolean; abuse?: boolean },
  ): Promise<{ vmId: string; state: string; commit: string; unbilledMs: number }> {
    const vmId = vm.vm_id;
    let abuse = opts?.abuse === true;
    const refreshAbuse = () => abuse ||= Boolean(this.getVmRow(vmId)?.abuse_stop_requested);
    let headCommit = vm.head_commit;
    if(abuse && !await this.pauseVmForAbuse(vmId)) return {vmId,state:"lost",commit:headCommit,unbilledMs:0};
    if (commitWorkspace) {
      try {
        const out = await this.checkpointWorkspace(vmId, `agent:${vm.holder}`, "vm stop: final workspace sync", {
          preserve: refreshAbuse,
          eventSource: "auto_checkpoint",
        });
        if (out.commit?.changed) headCommit = out.commit.commit;
        if (!out.more && out.skipped.length) {
          // Everything else is committed; these files are over the per-file limit and go with the VM. Recorded for
          // operators, and for the holder's next command, which tells the agent which files were not saved.
          logEvent("camelfs_final_sync_files_skipped", { vmId, holder: vm.holder, commit: headCommit, files: out.skipped }, { level: "error" });
          const lostKey = `${LOST_ON_STOP_KEY_PREFIX}${vm.holder}`;
          const prior = this.ctx.storage.kv.get<SkippedFile[]>(lostKey) ?? [];
          this.ctx.storage.kv.put(lostKey, [...prior.filter((p) => !out.skipped.some((f) => f.path === p.path)), ...out.skipped].slice(-100));
        }
        if (out.more) {
          // A delta larger than one invocation commits: what is committed stays, and the VM keeps running (with the
          // rest of its changes) while the alarm commits the next batches. Progress, not a failure: nothing counts
          // toward STOP_SYNC_MAX_FAILURES, and the VM is never stopped with changes left.
          const vmNow = this.getVmRow(vmId);
          const idleMs = (vmNow?.idle_timeout_s ?? vm.idle_timeout_s) > 0 ? (vmNow?.idle_timeout_s ?? vm.idle_timeout_s) * 1000 : 0;
          this.sql.exec(
            `UPDATE vms SET last_active_at = ? WHERE vm_id = ? AND state = 'running'`,
            Date.now() + STOP_SYNC_CONTINUE_MS - idleMs,
            vmId,
          );
          await this.armAlarmNoLaterThan(Date.now() + STOP_SYNC_CONTINUE_MS);
          logEvent("camelfs_final_sync_continuing", {
            vmId,
            commit: headCommit,
            ...(out.error ? { error: out.error } : {}),
          }, { level: "warn" });
          throw new ApiError(503, "final_sync_continuing", `vm "${vmId}" kept running: its workspace changes are being committed in batches; retry the stop shortly`);
        }
      } catch (err) {
        if (err instanceof ApiError && err.code === "final_sync_continuing") throw err;
        refreshAbuse();
        if (isVmLostError(err)) {
          // vmDaemon usually performed this cleanup already. Keep the return
          // idempotent for any other checkpoint phase reporting a lost session.
          // Never unmount it again or charge the unobserved interval.
          await this.markVmLost(vmId,"final checkpoint reported vm_lost");
          return {vmId,state:"lost",commit:headCommit,unbilledMs:0};
        } else if (isNonRetryableSyncError(err) && !abuse) {
          if (opts?.reap || opts?.force) {
            console.error(
              "camelfs: final workspace sync failed with non-retryable error; stopping vm without committing oversized workspace delta",
              {
                vmId,
                status: (err as ApiError).status,
                code: (err as ApiError).code,
                error: err instanceof Error ? err.message : String(err),
              },
            );
          } else {
            // Surface non-retryable 413 directly to explicit stopVm callers without deferring reap timers.
            throw err;
          }
        } else if ((vm.sync_failures ?? 0) + 1 < STOP_SYNC_MAX_FAILURES || abuse || isInvocationLimitError(err)) {
          // A platform limit on one invocation (its subrequests) is never a reason to drop the workspace: the VM
          // keeps running and the stop retries, however many times, with an alert each time it gives up for now.
          if (isInvocationLimitError(err)) {
            logEvent("camelfs_final_sync_limit", { vmId, failures: (vm.sync_failures ?? 0) + 1, error: err }, { level: "error" });
          }
          const retryAt = Date.now() + STOP_SYNC_RETRY_MS;
          this.sql.exec(
            `UPDATE vms SET sync_failures = sync_failures + 1, last_active_at = ?, lease_expires_at = MAX(lease_expires_at, ?)
             WHERE vm_id = ?`,
            retryAt - (vm.idle_timeout_s > 0 ? vm.idle_timeout_s * 1000 : 0),
            retryAt,
            vmId,
          );
          if(abuse && vm.sync_failures+1>=STOP_SYNC_MAX_FAILURES) {
            throw new ApiError(409,"vm_recovery_required",`VM checkpoint failed ${STOP_SYNC_MAX_FAILURES} times. The workspace is paused; an operator must resume or force-retire it.`);
          }
          await this.scheduleReapAlarm();
          const apiErr = err instanceof ApiError ? err : null;
          throw new ApiError(
            apiErr?.status && apiErr.status >= 500 ? apiErr.status : 503,
            "final_sync_failed",
            `vm "${vmId}" kept running: final workspace sync failed (${apiErr?.code ?? "error"}: ${
              err instanceof Error ? err.message : String(err)
            }); retrying`,
          );
        } else {
          console.error("camelfs: final workspace sync failed repeatedly; stopping vm with uncommitted changes", {
            vmId,
            failures: (vm.sync_failures ?? 0) + 1,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    const { unbilledMs } = await this.retireVm(vmId, {
      state: "stopped",
      headCommit,
      billElapsed: true,
      containerMode: refreshAbuse() ? "strict" : "unmount_and_destroy",
      logLabel: "destroy container on stop",
    });
    return { vmId, state: "stopped", commit: headCommit, unbilledMs };
  }

  async getVm(vmId: string): Promise<CamelFsVmInfo> {
    const meta = this.requireLineage();
    const vm = this.getVmRow(vmId);
    if (!vm) throw new ApiError(404, "not_found", `vm "${vmId}" not found`);
    return {
      vmId: vm.vm_id,
      lineage: meta.lineage,
      ref: vm.ref,
      holder: vm.holder,
      state: vm.state,
      headCommit: vm.head_commit,
      leaseExpiresAt: vm.lease_expires_at,
    };
  }

  /** Admin/ops view of this lineage's VM rows (most recent first). */
  async listVms(opts?: { limit?: number }): Promise<CamelFsVmRow[]> {
    this.requireLineage();
    const limit = opts?.limit && opts.limit > 0 ? Math.min(opts.limit, 200) : 50;
    const rows = this.sql
      .exec(`SELECT * FROM vms ORDER BY created_at DESC LIMIT ?`, limit)
      .toArray() as unknown as VmRow[];
    return rows.map((vm) => ({
      vmId: vm.vm_id,
      ref: vm.ref,
      holder: vm.holder,
      state: vm.state,
      headCommit: vm.head_commit,
      createdAt: vm.created_at,
      lastActiveAt: vm.last_active_at,
      leaseExpiresAt: vm.lease_expires_at,
      idleTimeoutS: vm.idle_timeout_s,
      syncFailures: vm.sync_failures ?? 0,
      execInFlight: this.isVmBusy(vm, Date.now()),
      busyUntil: vm.busy_until ?? 0,
      billedMs: vm.billed_ms ?? 0,
      sizeKey: vm.size_key ?? "",
      activeIdleTimeoutS: vm.active_idle_timeout_s ?? 0,
    }));
  }

  private async scheduleReapAlarm(): Promise<void> {
    const running = this.sql
      .exec(`SELECT vm_id, last_active_at, idle_timeout_s, lease_expires_at, busy_until, abuse_stop_requested, sync_failures FROM vms WHERE state = 'running'`)
      .toArray() as unknown as Array<{
      vm_id: string;
      last_active_at: number;
      idle_timeout_s: number;
      lease_expires_at: number;
      busy_until: number;
      abuse_stop_requested: number;
      sync_failures: number;
    }>;
    const now = Date.now();
    let nextAt = Number.POSITIVE_INFINITY;
    for (const vm of running) {
      if (vm.abuse_stop_requested) {
        if(vm.sync_failures>=STOP_SYNC_MAX_FAILURES) continue;
        nextAt = Math.min(nextAt, now + STOP_SYNC_RETRY_MS);
        continue;
      }
      if (this.activeExecs.has(vm.vm_id)) {
        // execVm re-arms when it finishes, but if this isolate dies mid-exec nothing will: arm at the
        // durable busy_until so the VM is reaped after its command's deadline.
        if (vm.busy_until > now) nextAt = Math.min(nextAt, vm.busy_until);
        continue;
      }
      if (vm.busy_until > now) {
        // Busy per the durable marker only (this isolate did not dispatch it): look again when the
        // command's deadline has passed.
        nextAt = Math.min(nextAt, vm.busy_until);
        continue;
      }
      if (vm.lease_expires_at > 0) nextAt = Math.min(nextAt, vm.lease_expires_at);
      if (vm.idle_timeout_s > 0) nextAt = Math.min(nextAt, vm.last_active_at + vm.idle_timeout_s * 1000);
    }
    if (Number.isFinite(nextAt)) {
      // One alarm per DO: never push out an earlier one (an outbox retry, a pending reap).
      await this.armAlarmNoLaterThan(Math.max(nextAt, Date.now() + 1000));
    }
  }

  async alarm(): Promise<void> {
    if (lineageBindingPending(this.env)) refuseBindingPending(this.ctx, "lineage", this.bindingPending, "alarm");
    let outboxFailed = false;
    if (this.countOutbox() > 0) {
      await this.flushOutboxToR2().catch((err) => {
        outboxFailed = true;
        console.warn("camelfs: alarm outbox flush failed", err instanceof Error ? err.message : String(err));
      });
    }
    const now = Date.now();
    const running = this.sql
      .exec(`SELECT vm_id, last_active_at, idle_timeout_s, lease_expires_at, busy_until, abuse_stop_requested, sync_failures FROM vms WHERE state = 'running'`)
      .toArray() as unknown as Array<{
      vm_id: string;
      last_active_at: number;
      idle_timeout_s: number;
      lease_expires_at: number;
      busy_until: number;
      abuse_stop_requested: number;
      sync_failures: number;
    }>;
    for (const vm of running) {
      if(vm.abuse_stop_requested && vm.sync_failures>=STOP_SYNC_MAX_FAILURES) continue;
      if (this.isVmBusy(vm, now) && !vm.abuse_stop_requested) continue;
      const leaseExpired = vm.lease_expires_at > 0 && now >= vm.lease_expires_at;
      const idleExpired = vm.idle_timeout_s > 0 && now - vm.last_active_at >= vm.idle_timeout_s * 1000;
      if (vm.abuse_stop_requested || leaseExpired || idleExpired) {
        await this.stopVmInternal(vm.vm_id, true, { reap: true }).catch((err) => {
          // A stop committing a large delta in batches continues at once (stopVmLocked armed it).
          if (err instanceof ApiError && err.code === "final_sync_continuing") return;
          console.error("camelfs: reaper stop failed", vm.vm_id, err instanceof Error ? err.message : String(err));
          // The row still looks reapable, so without a backoff the alarm would retry at 1 Hz
          // (one collect_delta round trip per second). The sync-failure path already deferred
          // the row to its retry time; MAX keeps that and only lifts rows nothing deferred.
          const retryAt = Date.now() + STOP_SYNC_RETRY_MS;
          this.sql.exec(
            `UPDATE vms SET lease_expires_at = MAX(lease_expires_at, ?), last_active_at = MAX(last_active_at, ?)
             WHERE vm_id = ? AND state = 'running'`,
            retryAt,
            retryAt - (vm.idle_timeout_s > 0 ? vm.idle_timeout_s * 1000 : 0),
            vm.vm_id,
          );
        });
      }
    }
    await this.drainPendingVmDestroys(now);
    let repoEventFlushFailed = false;
    await this.flushDueRepoEvents(Date.now())
      .then(({ hadError }) => {
        if (hadError) repoEventFlushFailed = true;
      })
      .catch((err) => {
        repoEventFlushFailed = true;
        console.warn("camelfs: alarm repo event flush failed", err instanceof Error ? err.message : String(err));
      });
    await this.scheduleReapAlarm();
    const nextPendingDestroy = this.nextPendingVmDestroyAt();
    if (nextPendingDestroy !== null) {
      const floor = this.pendingDestroysInFlight.size > 0
        ? Date.now() + PENDING_DESTROY_RETRY_BASE_MS
        : Date.now() + 1_000;
      await this.armAlarmNoLaterThan(Math.max(nextPendingDestroy, floor));
    }
    if (this.countOutbox() > 0) {
      // A large outbox continues at once (the flush wrote its share); a failed flush waits before it tries again.
      await this.armAlarmNoLaterThan(Date.now() + (outboxFailed ? OUTBOX_RETRY_MS : 0));
    }
    const nextRepoEvent = this.nextRepoEventAlarmTarget(repoEventFlushFailed);
    if (nextRepoEvent !== null) {
      await this.armAlarmNoLaterThan(nextRepoEvent);
    }
    await this.runStorageMaintenance().catch((err) => {
      console.error("camelfs: storage maintenance failed", err instanceof Error ? err.message : String(err));
    });
  }
}
