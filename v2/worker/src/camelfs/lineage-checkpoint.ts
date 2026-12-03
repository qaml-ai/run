import { ApiError } from "../types.ts";
import type { CamelFsVmExecRequest, CamelFsVmExecResult } from "../camelfs.ts";
import {
  callContainerDaemon,
  EXEC_CALL_GRACE_MS,
  PROXY_MAX_TIMEOUT_MS,
} from "./container-do.ts";
import { isVmSize } from "../lib/vm-size.ts";
import { boundExecOutput } from "../lib/exec-output.ts";
import {
  accessFromKey,
  deniedWritePath,
  workspaceReadOnlyError,
} from "../lib/workspace-access.ts";
import {
  base64ToBytes,
  DEFAULT_FILE_MODE,
  encodeCommitBytes,
  encodeTreeBytes,
  exactWorkspacePath,
  hashObject,
  objectKey,
  putObjectPrehashed,
  putObjectsParallel,
  type CommitObject,
  type ObjectKind,
  type TreeEntry,
} from "./objects.ts";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type { LineageRuntime } from "./lineage-runtime.ts";
import { isVmLostError, lineageFailure, restoreLineageFailure } from "./lineage-rpc.ts";
import { assertMountableTree, HOT_BLOB_MAX_BYTES } from "./lineage-storage.ts";
import type { VmRow } from "./lineage-sql.ts";

const encoder = new TextEncoder();

interface ContainerDeltaResponse {
  /**
   * `blob`: a file of at least DELTA_BLOB_MIN_BYTES that the daemon kept apart (daemons with /delta_blob). Its bytes
   * are read in ranges under the chunk's deltaId; objectHash is their repository hash, checked on arrival.
   */
  puts: Array<{ path: string; mode: number; base64?: string; linkTarget?: string; blob?: { size: number; objectHash: string } }>;
  deletes: string[];
  /** Two-phase protocol (daemons with /ack_delta): absent from a legacy daemon, which consumed the delta. */
  deltaId?: string;
  hasMore?: boolean;
  nextAfterPath?: string;
}

/** Tree edits staged from collected delta chunks; blobs are already durable when these exist. */
type TreeUpdate = { path: string; entry: TreeEntry | null };

interface StagedWorkspaceDelta {
  updates: TreeUpdate[];
  deltaIds: string[];
  chunks: number;
  twoPhase: boolean;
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

// One collected delta chunk: bounds the JSON the daemon returns (its wire size: base64, paths, framing; /exec counts
// the command's output in it too) and this isolate holds at once. One entry past it can still arrive (the first always
// fits), at most DELTA_BLOB_MIN_BYTES of base64, so the response stays under the 8 MiB read bound
// (EXEC_OUTPUT_LIMITS.daemonResponseBytes). An older daemon reads maxBytes as raw bytes and ignores the blob options.
const DELTA_CHUNK_MAX_BYTES = 6 * 1024 * 1024;
const DELTA_CHUNK_MAX_PUTS = 400;
// Files of at least this size travel apart from the chunk: the daemon keeps their bytes and they are read in
// DELTA_BLOB_RANGE_BYTES ranges (base64 under the read bound; also R2's multipart part size, at least 5 MiB).
const DELTA_BLOB_MIN_BYTES = 1024 * 1024;
const DELTA_CHUNK_MAX_BLOB_BYTES = 64 * 1024 * 1024;
const DELTA_BLOB_RANGE_BYTES = 5 * 1024 * 1024;
// One stored piece of a receipt's stream: 256 Ki UTF-16 units are at most 768 KiB of UTF-8.
const RECEIPT_OUTPUT_PART_CHARS = 256 * 1024;
const DELTA_COLLECT_OPTIONS = {
  maxBytes: DELTA_CHUNK_MAX_BYTES,
  maxPuts: DELTA_CHUNK_MAX_PUTS,
  blobMinBytes: DELTA_BLOB_MIN_BYTES,
  maxBlobBytes: DELTA_CHUNK_MAX_BLOB_BYTES,
};
// Blobs above HOT_BLOB_MAX_BYTES go straight to R2 (one subrequest each); everything else rides the
// SQLite outbox. Stay well under the per-invocation subrequest limit (1000).
const MAX_DIRECT_R2_PUTS_PER_COMMIT = 800;
// A running command keeps its VM alive for its own timeout plus this grace before any reaper may act.
const EXEC_LEASE_GRACE_MS = 120_000;
// Longest command the Worker can wait for: the container call bound minus its marshalling grace.
export const MAX_EXEC_TIMEOUT_S = Math.floor((PROXY_MAX_TIMEOUT_MS - EXEC_CALL_GRACE_MS) / 1000);

class CheckpointCasConflict extends Schema.TaggedError<CheckpointCasConflict>()("CheckpointCasConflict", {
  cause: Schema.Defect(),
}) {}

export class LineageCheckpoint {
  private readonly runtime: LineageRuntime;
  /** CAMELFS_TEST_HOOKS only: one-shot holds (ms) at named steps, and "drop_ack". */
  private readonly testHooks = new Map<string, number>();

  constructor(runtime: LineageRuntime) {
    this.runtime = runtime;
  }

  private get env() { return this.runtime.env; }
  private get sql() { return this.runtime.sql; }

  /** Tests only (CAMELFS_TEST_HOOKS=true): hold the next checkpoint `ms` at step `at`, or drop the next delta ack. */
  async setTestHook(at: "after_first_chunk" | "before_commit" | "drop_ack", ms = 0): Promise<void> {
    if (this.env.CAMELFS_TEST_HOOKS !== "true") throw new ApiError(404, "not_found", "test hooks are off");
    this.testHooks.set(at, ms);
  }

  private async testHold(at: string): Promise<void> {
    const ms = this.testHooks.get(at);
    if (ms === undefined) return;
    this.testHooks.delete(at);
    await new Promise((r) => setTimeout(r, ms));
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
      res = await this.runtime.vms.vmDaemon<{ acked?: number; unknown?: number }>(vmId, "/ack_delta", { vmId, deltaIds: ids });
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

  async execVmLocked(vm: VmRow, execId: string, req: CamelFsVmExecRequest): Promise<CamelFsVmExecResult> {
    const vmId = vm.vm_id;
    const timeoutS = Math.min(req.timeoutS && req.timeoutS > 0 ? Math.ceil(req.timeoutS) : 60, MAX_EXEC_TIMEOUT_S);
    const startedAt = this.runtime.now();
    // The command is about to run: it counts as activity now, not when it finishes, and the row and
    // ref leases must outlive it. Otherwise the idle reaper (60 s default) SIGKILLs anything longer.
    // busy_until is the durable form of activeExecs: a reaper on a fresh isolate honours it too.
    const keepAliveUntil = startedAt + timeoutS * 1000 + EXEC_LEASE_GRACE_MS;
    this.sql.exec(
      `UPDATE vms SET last_active_at = ?, lease_expires_at = MAX(lease_expires_at, ?), busy_until = MAX(busy_until, ?)
       WHERE vm_id = ?`,
      startedAt,
      keepAliveUntil,
      keepAliveUntil,
      vmId,
    );
    this.sql.exec(
      `UPDATE refs SET lease_expires_at = MAX(lease_expires_at, ?) WHERE name = ? AND lease_holder = ? AND lease_epoch = ?`,
      keepAliveUntil,
      vm.ref,
      vm.holder,
      vm.lease_epoch,
    );

    // The exec also returns the workspace's first delta chunk, so a command and its commit take one daemon round trip
    // (a read-only workspace has nothing to collect); later chunks of a large delta come from /collect_delta.
    const collect = !req.commit?.skip && !accessFromKey(vm.access_key).readOnly;
    // Before dispatch: a failure here has not run the command.
    await this.flushPendingAcks(vmId);
    const execOut = await this.runtime.vms.vmDaemon<ContainerExecResponse>(vmId, "/exec", {
      vmId,
      execId,
      command: req.command,
      cwd: req.cwd ?? "",
      env: req.env ?? {},
      timeoutS,
      ...(collect ? { collect: DELTA_COLLECT_OPTIONS } : {}),
    });
    const durationMs = Math.max(this.runtime.now() - startedAt, 1);
    // Collecting and committing a large delta takes its own time; stay "active" through it.
    this.sql.exec(`UPDATE vms SET last_active_at = ? WHERE vm_id = ?`, this.runtime.now(), vmId);

    const baseCommit = vm.head_commit;
    const baseCommitObj = await this.runtime.storage.getCommitFast(baseCommit);
    let commitRes: CamelFsVmExecResult["commit"] = {
      changed: false,
      commit: baseCommit,
      tree: baseCommitObj.tree,
      filesChanged: [],
    };
    let staged: StagedWorkspaceDelta | null = null;
    let commitFailure: ApiError | null = null;

    // The daemon bounds each stream itself; re-applying the bound here keeps an older image, or a
    // stream that is all tail, from putting an unbounded string into the receipt and the RPC.
    const stdout = boundExecOutput(execOut.stdout ?? "", undefined, Boolean(execOut.stdoutTruncated));
    const stderr = boundExecOutput(execOut.stderr ?? "", undefined, Boolean(execOut.stderrTruncated));
    const stdoutTruncated = Boolean(execOut.stdoutTruncated) || stdout.truncated;
    const stderrTruncated = Boolean(execOut.stderrTruncated) || stderr.truncated;
    const responseFor = (commit: CamelFsVmExecResult["commit"]): CamelFsVmExecResult => ({
      execId,
      // The instance type this VM runs at: what its VM time is billed at.
      ...(isVmSize(vm.size_key) ? { instanceType: vm.size_key } : {}),
      exitCode: execOut.exitCode,
      stdout: stdout.text,
      stderr: stderr.text,
      cwd: execOut.cwd || "/workspace",
      timedOut: execOut.timedOut,
      ...(stdoutTruncated || stderrTruncated
        ? {
            truncated: {
              stdout: stdoutTruncated,
              stderr: stderrTruncated,
              stdoutBytes: execOut.stdoutBytes ?? stdout.bytes,
              stderrBytes: execOut.stderrBytes ?? stderr.bytes,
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
        staged = await this.collectWorkspaceDelta(vmId, false, execOut.delta);
        if (staged.updates.length > 0) {
          const author = (req.commit?.author ?? "").trim() || `agent:${vm.holder}`;
          const message =
            (req.commit?.message ?? "").trim() ||
            `bash: ${req.command.replaceAll("\n", "; ").slice(0, 72)}`;
          commitRes = await this.commitStagedDelta(vmId, author, message, staged, false, recordExec);
        }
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
        commitRes = {
          changed: false,
          commit: baseCommit,
          tree: baseCommitObj.tree,
          filesChanged: [],
          error: { code: commitFailure.code, message: commitFailure.message },
        };
      }
    }

    // No commit published the receipt: the command ran all the same (and the VM may have been force-stopped
    // meanwhile), so it is written now, with its VM time.
    if (!response) this.runtime.transactionSync(() => recordExec(commitRes));
    const result = response as unknown as CamelFsVmExecResult;

    if (commitRes.changed && staged) {
      await this.ackWorkspaceDelta(vmId, staged);
    }
    return result;
  }

  /**
   * The receipt of one command and its VM time. Call inside a transaction. The streams go to their own rows, in
   * pieces of at most RECEIPT_OUTPUT_PART_CHARS UTF-16 units (at most 3 UTF-8 bytes each), so no row passes 2 MB.
   */
  private writeExecReceiptSync(vmId: string, execId: string, response: CamelFsVmExecResult, durationMs: number): void {
    const now = this.runtime.now();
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

  readExecReceipt(vmId: string, execId: string): CamelFsVmExecResult | null {
    const row = this.sql
      .exec<{ response_json: string }>(`SELECT response_json FROM exec_receipts WHERE vm_id = ? AND exec_id = ?`, vmId, execId)
      .toArray()[0];
    if (!row) return null;
    const stored = JSON.parse(row.response_json) as CamelFsVmExecResult & { outputsStored?: boolean };
    if (!stored.outputsStored) return stored; // a receipt from before exec_receipt_outputs holds its streams inline
    const { outputsStored: _, ...response } = stored;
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
  async collectWorkspaceDelta(vmId: string, preserve=false, first?: ContainerDeltaResponse): Promise<StagedWorkspaceDelta> {
    const staged: StagedWorkspaceDelta = { updates: [], deltaIds: [], chunks: 0, twoPhase: true };
    // A read-only workspace is mounted read-only: it never has changes and never produces a commit.
    // (Its daemon would refuse the collect with 409 workspace_read_only.)
    if (accessFromKey(this.runtime.storage.getVmRow(vmId)?.access_key).readOnly) return staged;
    if (!first) await this.flushPendingAcks(vmId);
    const seen = new Set<string>();
    let directR2Puts = 0;
    let afterPath = "";
    for (let pending = first?.deltaId ? first : undefined; ; pending = undefined) {
      const chunk = pending ?? await this.runtime.vms.vmDaemon<ContainerDeltaResponse>(vmId, "/collect_delta", {
        vmId,
        twoPhase: true,
        afterPath,
        ...DELTA_COLLECT_OPTIONS,
      });
      staged.chunks++;
      if (chunk.deltaId) staged.deltaIds.push(chunk.deltaId);
      else staged.twoPhase = false; // legacy daemon: it consumed the delta, there is nothing to ack
      directR2Puts += await this.stageDeltaChunk(vmId, chunk, staged.updates, seen, directR2Puts, preserve);
      if (staged.chunks === 1) await this.testHold("after_first_chunk");
      if (!chunk.hasMore || !chunk.nextAfterPath) break;
      if (chunk.nextAfterPath <= afterPath) {
        throw new ApiError(500, "delta_cursor_stuck", `collect_delta cursor did not advance past "${afterPath}"`);
      }
      afterPath = chunk.nextAfterPath;
    }
    return staged;
  }

  /** Persists one chunk's blobs and appends its tree edits. Returns the number of direct R2 puts made. */
  private async stageDeltaChunk(
    vmId: string,
    chunk: ContainerDeltaResponse,
    updates: TreeUpdate[],
    seen: Set<string>,
    directR2PutsSoFar: number,
    preserve=false,
  ): Promise<number> {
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
        // Each range is one daemon call and, past one range, one R2 part (plus the multipart create and complete).
        const ranges = Math.max(1, Math.ceil(size / DELTA_BLOB_RANGE_BYTES));
        blobSubrequests += ranges === 1 ? 2 : 2 * ranges + 2;
        updates.push({
          path: norm,
          entry: { path: norm, type: "file", size, mode: put.mode || DEFAULT_FILE_MODE, hash: objectHash },
        });
        continue;
      }
      const data = put.base64 ? base64ToBytes(put.base64) : new Uint8Array(0);
      const hash = await hashObject("blob", data);
      if (data.byteLength > HOT_BLOB_MAX_BYTES) large.push({ kind: "blob", hash, data });
      else hot.push({ hash, data });
      updates.push({
        path: norm,
        entry: { path: norm, type: "file", size: data.byteLength, mode: put.mode || DEFAULT_FILE_MODE, hash },
      });
    }
    if (directR2PutsSoFar + large.length + blobSubrequests > MAX_DIRECT_R2_PUTS_PER_COMMIT) {
      throw new ApiError(
        413,
        "delta_too_large",
        `workspace delta needs more than ${MAX_DIRECT_R2_PUTS_PER_COMMIT} storage requests for its files over ${HOT_BLOB_MAX_BYTES} bytes; commit them in smaller steps`,
      );
    }
    await this.runtime.storage.admitObjects([...large,...hot,...blobs],preserve);
    if (large.length > 0) {
      await putObjectsParallel(this.runtime.storage.bucket, large, 6);
    }
    // One blob at a time: at most one range (5 MiB) of a large file is in this isolate at once.
    for (const b of blobs) await this.copyDeltaBlob(vmId, chunk.deltaId!, b.hash, b.size);
    if (hot.length > 0) {
      const now = this.runtime.now();
      this.runtime.transactionSync(() => {
        for (const b of hot) {
          this.runtime.storage.cacheBlob(b.hash, b.data, now);
          this.runtime.storage.enqueueObject("blob", b.hash, b.data, now);
        }
      });
    }
    return large.length + blobSubrequests;
  }

  /**
   * Copies one blob the daemon kept for a chunk into R2 under its object hash, reading it in ranges. The bytes are
   * hashed as they pass and must match the hash the tree will name; a mismatch, a short read or a blob the daemon no
   * longer holds fails the checkpoint (nothing is acked, the next collect reports the file again).
   */
  private async copyDeltaBlob(vmId: string, deltaId: string, objectHash: string, size: number): Promise<void> {
    const read = async (offset: number): Promise<Uint8Array> => {
      const length = Math.min(DELTA_BLOB_RANGE_BYTES, size - offset);
      const res = await this.runtime.vms.vmDaemon<{ base64?: string; size?: number }>(vmId, "/delta_blob", { vmId, deltaId, objectHash, offset, length });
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
      await putObjectPrehashed(this.runtime.storage.bucket, "blob", objectHash, data);
      return;
    }
    const upload = await this.runtime.storage.bucket.createMultipartUpload(objectKey(objectHash), { customMetadata: { kind: "blob" } });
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
  ): Promise<{
    changed: boolean;
    commit: string;
    tree: string;
    filesChanged: string[];
    treeEntries: TreeEntry[];
    treeBytes: Uint8Array;
    commitObj: CommitObject;
    commitBytes: Uint8Array;
  } | null> {
    const entries = await this.runtime.hooks.getTreeFast(baseTreeHash);
    const treeMap = new Map<string, TreeEntry>(entries.map((e) => [e.path, e]));
    const changed = new Set<string>();
    for (const u of updates) {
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
    const treeEntries = [...treeMap.values()];
    assertMountableTree(treeEntries);
    const treeBytes = encodeTreeBytes(treeEntries);
    const tree = await hashObject("tree", treeBytes);
    const commitObj: CommitObject = { tree, parents: [baseCommit], author, message, createdAt: this.runtime.now() };
    const commitBytes = encodeCommitBytes(commitObj);
    const commit = await hashObject("commit", commitBytes);
    return { changed: true, commit, tree, filesChanged: [...changed].sort(), treeEntries, treeBytes, commitObj, commitBytes };
  }

  /**
   * Commits staged updates onto the VM's ref in one transaction: CAS on the ref head and on the ref
   * and VM agreeing on the lease epoch, then tree + commit into the hot cache and outbox and the ref
   * and VM head advance together. A head moved by the same holder during the exec (a file-tool
   * write) is absorbed by rebasing the updates onto the new head once; a lease taken by someone
   * else is a conflict.
   */
  async commitStagedDelta(
    vmId: string,
    author: string,
    message: string,
    staged: StagedWorkspaceDelta,
    preserve=false,
    /** Runs inside the transaction that moves the ref, with the commit it publishes (the exec's receipt). */
    onCommitted?: (commit: CamelFsVmExecResult["commit"]) => void,
  ): Promise<CamelFsVmExecResult["commit"]> {
    await this.testHold("before_commit");
    const ref = this.runtime.storage.getVmRow(vmId)?.ref;
    if (!ref) throw new ApiError(410, "vm_stopped", `vm "${vmId}" stopped before its workspace changes were committed`);
    return this.runtime.repository.withRefLock(ref, () => Effect.runPromise(
      Effect.retry(this.commitStagedDeltaAttempt(vmId, author, message, staged, preserve, onCommitted), {
        schedule: Schedule.recurs(1),
        while: (error) => error._tag === "CheckpointCasConflict",
      }).pipe(Effect.mapError((error) =>
        error._tag === "CheckpointCasConflict" ? error.cause : restoreLineageFailure(error)
      )),
    ));
  }

  /**
   * Paths of the staged chunks that a file-tool write changed after they were collected: the live workspace and the
   * daemon's baseline hold that newer write, which publishes itself, so the collected bytes must not. Empty for a
   * daemon without /check_delta (an image from before it), which keeps the earlier behaviour until it is replaced.
   */
  private async stalePaths(vmId: string, staged: StagedWorkspaceDelta): Promise<Set<string>> {
    if (!staged.twoPhase || staged.deltaIds.length === 0) return new Set();
    try {
      const res = await this.runtime.vms.vmDaemon<{ stale?: string[]; unknown?: string[] }>(vmId, "/check_delta", { vmId, deltaIds: staged.deltaIds });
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

  private readonly commitStagedDeltaAttempt = Effect.fn("CamelfsLineage.commitStagedDelta")(function*(
    this: LineageCheckpoint,
    vmId: string,
    author: string,
    message: string,
    staged: StagedWorkspaceDelta,
    preserve: boolean,
    onCommitted?: (commit: CamelFsVmExecResult["commit"]) => void,
  ) {
    const vm = this.runtime.storage.getVmRow(vmId);
    if (!vm || vm.state !== "running") {
      return yield* Effect.fail(lineageFailure(new ApiError(410, "vm_stopped", `vm "${vmId}" stopped before its workspace changes were committed`)));
    }
    // The head first, then the daemon: a file-tool write after this read moves the head and fails the CAS below.
    const base = vm.head_commit;
    const stale = yield* Effect.tryPromise({ try: () => this.stalePaths(vmId, staged), catch: lineageFailure });
    const updates = stale.size ? staged.updates.filter((u) => !stale.has(u.path)) : staged.updates;
    const baseObj = yield* Effect.tryPromise({ try: () => this.runtime.storage.getCommitFast(base), catch: lineageFailure });
    const built = yield* Effect.tryPromise({
      try: () => this.buildCommitFromUpdates(base, baseObj.tree, author, message, updates),
      catch: lineageFailure,
    });
    if (!built) {
      return { changed: false, commit: base, tree: baseObj.tree, filesChanged: [] };
    }
    yield* Effect.tryPromise({
      try: () => this.runtime.storage.admitObjects([
        { hash: built.tree, data: built.treeBytes }, { hash: built.commit, data: built.commitBytes },
      ], preserve),
      catch: lineageFailure,
    });
    const now = this.runtime.now();
    yield* Effect.try({
      try: () => this.runtime.transactionSync(() => {
        const freshVm = this.runtime.storage.getVmRow(vmId);
        if (!freshVm || freshVm.state !== "running") {
          throw new ApiError(410, "vm_stopped", `vm "${vmId}" stopped before its workspace changes were committed`);
        }
        const curRef = this.runtime.hooks.getRefRow(freshVm.ref);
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
        for (const access of this.runtime.repository.holderPolicies(freshVm.holder, freshVm)) {
          const denied = deniedWritePath(access, req);
          if (denied !== null) throw workspaceReadOnlyError(denied || undefined);
        }
        this.runtime.storage.cacheTree(built.tree, built.treeEntries);
        this.runtime.storage.cacheCommit(built.commit, built.commitObj);
        this.runtime.storage.enqueueObject("tree", built.tree, built.treeBytes, now);
        this.runtime.storage.enqueueObject("commit", built.commit, built.commitBytes, now);
        this.runtime.storage.moveRef(freshVm.ref, built.commit, built.tree, now);
        this.sql.exec(`UPDATE vms SET head_commit = ? WHERE vm_id = ?`, built.commit, vmId);
        if (staged.twoPhase) {
          for (const id of staged.deltaIds) {
            this.sql.exec(`INSERT OR IGNORE INTO pending_acks (vm_id, delta_id, created_at) VALUES (?, ?, ?)`, vmId, id, now);
          }
        }
        onCommitted?.({ changed: true, commit: built.commit, tree: built.tree, filesChanged: built.filesChanged });
      }),
      catch: (cause) => cause instanceof ApiError && cause.code === "cas_conflict"
        ? new CheckpointCasConflict({ cause })
        : lineageFailure(cause),
    });
    this.runtime.storage.triggerAsyncOutboxFlush();
    return { changed: true, commit: built.commit, tree: built.tree, filesChanged: built.filesChanged };
  });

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
}
