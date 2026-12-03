import { getTenantStub } from "../tenant-do.ts";
import { randomId } from "../crypto.ts";
import { ApiError } from "../types.ts";
import type {
  CamelFsCommitInfo,
  CamelFsGrepResponse,
  CamelFsLsResponse,
  CamelFsReadResponse,
  CamelFsRefInfo,
  CamelFsWriteRequest,
  CamelFsWriteResponse,
} from "../camelfs.ts";
import { callContainerDaemon, destroyContainerInstance } from "./container-do.ts";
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
  bytesToBase64,
  DEFAULT_FILE_MODE,
  DEFAULT_REF,
  encodeCommitBytes,
  encodeTreeBytes,
  filterListEntries,
  grepTextLines,
  hashObject,
  normalizeRelPath,
  putObject,
  putObjectsParallel,
  type CommitObject,
  type GrepMatch,
  type ObjectKind,
  type TreeEntry,
  type WriteDurabilityMode,
} from "./objects.ts";
import type { LineageRuntime } from "./lineage-runtime.ts";
import { assertMountableTree, HOT_BLOB_MAX_BYTES } from "./lineage-storage.ts";
import { getCamelfsLineageStub, isVmLostError } from "./lineage-rpc.ts";
import { RefRowSchema, type RefRow, type VmRow } from "./lineage-sql.ts";

interface WorkspaceFileOp {
  kind: "put" | "delete" | "move";
  path: string;
  from?: string;
  mode?: number;
  base64?: string;
}

const encoder = new TextEncoder();

export class LineageRepository {
  private readonly runtime: LineageRuntime;
  /** Per ref: a checkpoint's commit and a live file-tool write never interleave (withRefLock). */
  private readonly refLocks = new Map<string, Promise<unknown>>();
  /**
   * A VM boot leases the ref at its head and mounts that commit. A write (or restore) that committed while the mount
   * was in flight saw no running VM to sync into, so the new VM lacked its file (a file tool racing the run's
   * first boot). So a boot is exclusive on its ref: it waits for the writes already in flight and for an earlier boot,
   * and writes that arrive meanwhile wait for it, then sync into the running VM. Writes among themselves still run
   * concurrently (their compare-and-swap decides between them).
   */
  private readonly refBoots = new Map<string, Promise<unknown>>();
  private readonly refWrites = new Map<string, Set<Promise<unknown>>>();

  constructor(runtime: LineageRuntime) {
    this.runtime = runtime;
  }

  private get env() { return this.runtime.env; }
  private get sql() { return this.runtime.sql; }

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

  /**
   * The read-only policies a write by `holder` must satisfy: the one its agent recorded (setHolderAccess) and the one
   * its running VM was mounted with. Restricted ones only; a write with no holder is not an agent's.
   */
  holderPolicies(holder: string, runningVm: VmRow | null): WorkspaceAccess[] {
    if (!holder) return [];
    const out: WorkspaceAccess[] = [];
    const row = this.sql
      .exec<{ access_key: string }>(`SELECT access_key FROM holder_access WHERE holder = ?`, holder)
      .toArray()[0];
    if (row) out.push(accessFromKey(row.access_key));
    if (runningVm && runningVm.holder === holder) out.push(accessFromKey(runningVm.access_key));
    return out.filter(isRestricted);
  }

  private resolveRefName(at?: string): string | null {
    const target = (at ?? "").trim() || DEFAULT_REF;
    if (this.runtime.hooks.getRefRow(target)) return target;
    if (!target.startsWith("refs/") && target.length !== 64) {
      const qualified = `refs/heads/${target}`;
      if (this.runtime.hooks.getRefRow(qualified)) return qualified;
    }
    return null;
  }

  async resolveCommit(refOrCommit?: string): Promise<{ hash: string; commit: CommitObject }> {
    const target = (refOrCommit ?? "").trim() || DEFAULT_REF;
    const candidates = target.startsWith("refs/") ? [target] : [target, `refs/heads/${target}`];
    for (const c of candidates) {
      const row = this.runtime.hooks.getRefRow(c);
      if (row) {
        const commit = await this.runtime.storage.getCommitFast(row.commit_hash);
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
    if (this.runtime.storage.isIndexedCommit(targetHash)) {
      return this.runtime.storage.getCommitFast(targetHash);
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
      const c = await this.runtime.storage.getCommitFast(h);
      if (h === targetHash) found = c;
      for (const p of c.parents) {
        if (!seen.has(p)) queue.push(p);
      }
    }
    this.runtime.transactionSync(() => this.runtime.storage.indexCommits([...seen]));
    if (found) return found;
    throw new ApiError(404, "not_found", `commit "${targetHash}" not found in lineage`);
  }

  // ---- Repository / Lineage RPC methods ----

  async createLineage(req: {
    lineage: string;
    tenantId?: string;
    initialCommit?: string;
    initialTree?: string;
    initialCommitObj?: CommitObject;
    initialTreeEntries?: TreeEntry[];
    defaultRef?: string;
    failIfExists?: boolean;
  }): Promise<{ lineage: string; defaultRef: string; commit: string; tree: string; serverMs?: number }> {
    const calledAt = this.runtime.now();
    const existing = this.runtime.storage.getLineageMeta();
    if (existing) {
      if (req.failIfExists) {
        throw new ApiError(409, "cas_conflict", `target lineage "${req.lineage}" already exists`);
      }
      const defRef = this.runtime.hooks.getRefRow(existing.default_ref);
      if (!defRef) throw new ApiError(500, "internal", "lineage missing default ref");
      return {
        lineage: existing.lineage,
        defaultRef: existing.default_ref,
        commit: defRef.commit_hash,
        tree: defRef.tree_hash,
      };
    }

    const now = this.runtime.now();
    const defaultRef = (req.defaultRef ?? "").trim() || DEFAULT_REF;
    const tenantId = (req.tenantId ?? "").trim() || "default";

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
    }

    if(initTreeBytes && initCommitBytes) await getTenantStub(this.env,tenantId).admitAbuseStorage([
      {key:`objects/${treeHash.slice(0,2)}/${treeHash}`,bytes:initTreeBytes.byteLength},
      {key:`objects/${commitHash.slice(0,2)}/${commitHash}`,bytes:initCommitBytes.byteLength},
    ]);
    this.runtime.transactionSync(() => {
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
        this.runtime.storage.cacheTree(treeHash, initTreeEntries);
      }
      if (initCommitObj) {
        this.runtime.storage.putMetaRow("commit", commitHash, JSON.stringify(initCommitObj));
      }
      this.runtime.storage.indexCommits([commitHash]);
      if (initTreeBytes && initCommitBytes) {
        this.runtime.storage.enqueueObject("tree", treeHash, initTreeBytes, now);
        this.runtime.storage.enqueueObject("commit", commitHash, initCommitBytes, now);
      }
    });

    if (initTreeBytes && initCommitBytes) {
      this.runtime.storage.triggerAsyncOutboxFlush();
    }

    return { lineage: req.lineage, defaultRef, commit: commitHash, tree: treeHash, serverMs: this.runtime.now() - calledAt };
  }

  /**
   * Idempotently imports an existing lineage + refs migrated from AWS DynamoDB.
   * Never overwrites a ref that already has a strictly newer updatedAt timestamp in Cloudflare,
   * making re-runs and post-cutover delta sync passes completely safe.
   */
  async importLineage(req: {
    lineage: string;
    tenantId: string;
    defaultRef: string;
    createdAt: number;
    refs: Array<{
      name: string;
      commit: string;
      tree: string;
      updatedAt: number;
    }>;
  }): Promise<{ lineage: string; importedRefs: number; skippedNewerRefs: number }> {
    const defaultRef = (req.defaultRef ?? "").trim() || DEFAULT_REF;
    const tenantId = (req.tenantId ?? "").trim() || "default";
    const createdAt = req.createdAt || this.runtime.now();
    let importedRefs = 0;
    let skippedNewerRefs = 0;

    this.runtime.transactionSync(() => {
      this.sql.exec(
        `INSERT OR IGNORE INTO lineage_meta (id, lineage, tenant_id, default_ref, created_at)
         VALUES (1, ?, ?, ?, ?)`,
        req.lineage,
        tenantId,
        defaultRef,
        createdAt,
      );
      for (const r of req.refs) {
        const refName = (r.name ?? "").trim();
        if (!refName || !r.commit) continue;
        const existing = this.runtime.hooks.getRefRow(refName);
        if (existing && existing.updated_at >= r.updatedAt) {
          skippedNewerRefs++;
          continue;
        }
        this.sql.exec(
          `INSERT INTO refs (name, commit_hash, tree_hash, updated_at, lease_holder, lease_epoch, lease_expires_at)
           VALUES (?, ?, ?, ?, NULL, 0, 0)
           ON CONFLICT(name) DO UPDATE SET
             commit_hash = excluded.commit_hash,
             tree_hash = excluded.tree_hash,
             updated_at = excluded.updated_at`,
          refName,
          r.commit,
          r.tree ?? "",
          r.updatedAt || createdAt,
        );
        this.runtime.storage.indexCommits([r.commit]);
        importedRefs++;
      }
    });

    return { lineage: req.lineage, importedRefs, skippedNewerRefs };
  }

  async deleteLineage(): Promise<{ deleted: boolean }> {
    this.runtime.hooks.requireLineage();
    const runningVms = this.sql
      .exec(`SELECT vm_id FROM vms WHERE state = 'running'`)
      .toArray() as unknown as Array<{ vm_id: string }>;
    for (const vm of runningVms) {
      await callContainerDaemon(this.env, vm.vm_id, "/unmount", "POST", { vmId: vm.vm_id }).catch(() => {});
      // A failed destroy here leaves the container to its own orphan alarm (CamelfsContainerDO).
      await destroyContainerInstance(this.env, vm.vm_id).catch((err) => {
        console.error("camelfs: destroy container on lineage delete", vm.vm_id, err);
      });
      await getTenantStub(this.env,this.runtime.hooks.requireLineage().tenant_id).finishAbuseVm(vm.vm_id);
    }
    this.runtime.transactionSync(() => {
      this.sql.exec(`DELETE FROM exec_receipts`);
      this.sql.exec(`DELETE FROM exec_receipt_outputs`);
      this.sql.exec(`DELETE FROM pending_acks`);
      this.sql.exec(`DELETE FROM vms`);
      this.sql.exec(`DELETE FROM refs`);
      this.sql.exec(`DELETE FROM lineage_meta`);
      this.sql.exec(`DELETE FROM r2_outbox`);
      this.sql.exec(`DELETE FROM hot_blobs`);
      this.sql.exec(`DELETE FROM meta_objects`);
      this.sql.exec(`DELETE FROM commit_index`);
      this.sql.exec(`DELETE FROM blob_index`);
      this.sql.exec(`DELETE FROM indexed_blob_trees`);
    });
    this.runtime.storage.clearTreeCache();
    return { deleted: true };
  }

  async forkLineage(req: {
    targetLineage?: string;
    sourceRef?: string;
    targetRef?: string;
    atCommit?: string;
    tenantId?: string;
  }): Promise<{ lineage: string; ref: string; commit: string; tree: string }> {
    const meta = this.runtime.hooks.requireLineage();
    const targetLineage = (req.targetLineage ?? "").trim() || randomId("lin");
    if (targetLineage.includes("/")) {
      throw new ApiError(400, "invalid_request", "targetLineage must not contain '/'");
    }
    const targetRef = (req.targetRef ?? "").trim() || DEFAULT_REF;
    const resolved = await this.runtime.hooks.resolveCommit(req.atCommit?.trim() || req.sourceRef?.trim() || DEFAULT_REF);
    const treeEntries = await this.runtime.hooks.getTreeFast(resolved.commit.tree);

    // Ensure all blobs referenced by this lineage are durable in R2 before returning the fork handle.
    if (this.runtime.storage.countOutbox() > 0) {
      await this.runtime.storage.flushOutboxToR2();
    }

    const targetStub = getCamelfsLineageStub(this.env, targetLineage);
    await targetStub.createLineage({
      lineage: targetLineage,
      tenantId: req.tenantId || meta.tenant_id,
      defaultRef: targetRef,
      initialCommit: resolved.hash,
      initialTree: resolved.commit.tree,
      initialCommitObj: resolved.commit,
      initialTreeEntries: treeEntries,
      failIfExists: true,
    });

    return {
      lineage: targetLineage,
      ref: targetRef,
      commit: resolved.hash,
      tree: resolved.commit.tree,
    };
  }

  async listRefs(prefix?: string): Promise<{ refs: CamelFsRefInfo[] }> {
    this.runtime.hooks.requireLineage();
    const now = this.runtime.now();
    const rows = this.runtime.rows(RefRowSchema,
      `SELECT name, commit_hash, tree_hash, updated_at, lease_holder, lease_epoch, lease_expires_at
       FROM refs ORDER BY name ASC`);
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
    this.runtime.hooks.requireLineage();
    const holder = (req.holder ?? "").trim();
    if (!holder) throw new ApiError(400, "invalid_request", "holder is required");
    const accessKey = req.accessKey ?? "";
    const access = normalizeWorkspaceAccess(accessFromKey(accessKey));
    if (workspaceAccessKey(access) !== accessKey) {
      throw new ApiError(400, "invalid_request", "accessKey: not a workspace access key");
    }
    if (accessKey) {
      this.sql.exec(
        `INSERT OR REPLACE INTO holder_access (holder, access_key, updated_at) VALUES (?, ?, ?)`,
        holder,
        accessKey,
        this.runtime.now(),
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
    this.runtime.hooks.requireLineage();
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

    const now = this.runtime.now();
    const runningVm = this.runtime.hooks.getRunningVmByRef(refName);
    // A read-only agent moves no ref: a checkpoint or a branch reset is a write it must not make.
    if (this.holderPolicies((req.holder ?? "").trim(), runningVm).length > 0) throw workspaceReadOnlyError();
    if (runningVm && runningVm.lease_expires_at > now && runningVm.holder !== (req.holder ?? "")) {
      throw new ApiError(409, "ref_leased", `ref "${refName}" has an active VM leased by "${runningVm.holder}"`);
    }

    const existing = this.runtime.hooks.getRefRow(refName);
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
        await this.runtime.hooks.stopVmInternal(runningVm.vm_id, false, { force: true });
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
      await this.runtime.hooks.stopVmInternal(runningVm.vm_id, false, { force: true });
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
    this.runtime.hooks.requireLineage();
    const refName = (req.ref ?? "").trim() || DEFAULT_REF;
    const holder = (req.holder ?? "").trim();
    if (!holder) throw new ApiError(400, "invalid_request", "holder is required");
    const ttlMs = req.ttlMs && req.ttlMs > 0 ? req.ttlMs : 600_000;
    const now = this.runtime.now();

    const row = this.runtime.hooks.getRefRow(refName);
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
  async asRefBoot<T>(ref: string, fn: () => Promise<T>): Promise<T> {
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

  async write(req: CamelFsWriteRequest & { durability?: WriteDurabilityMode }): Promise<CamelFsWriteResponse> {
    this.runtime.hooks.requireLineage();
    return this.asRefWrite((req.ref ?? "").trim() || DEFAULT_REF, () => this.writeOnRef(req));
  }

  private async writeOnRef(req: CamelFsWriteRequest & { durability?: WriteDurabilityMode }): Promise<CamelFsWriteResponse> {
    const refName = (req.ref ?? "").trim() || DEFAULT_REF;
    const holder = (req.holder ?? "").trim();
    const author = (req.author ?? "").trim() || (holder ? `agent:${holder}` : "system");
    const message = (req.message ?? "").trim() || "write";
    const now = this.runtime.now();

    const curRef = this.runtime.hooks.getRefRow(refName);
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

    const runningVm = this.runtime.hooks.getRunningVmByRef(refName);
    // The holder's workspace is read-only (in whole or in part), VM or no VM: nothing it writes may change that part.
    for (const access of this.holderPolicies(holder, runningVm)) {
      const denied = deniedWritePath(access, req);
      if (denied !== null) throw workspaceReadOnlyError(denied || undefined);
    }
    if (runningVm && runningVm.holder !== holder) {
      if (runningVm.lease_expires_at <= now) {
        await this.runtime.hooks.stopVmInternal(runningVm.vm_id, true, { force: true });
      } else {
        throw new ApiError(
          409,
          "ref_leased",
          `ref "${refName}" has an active VM (${runningVm.vm_id}) leased by "${runningVm.holder}"`,
        );
      }
    }

    const latestRef = this.runtime.hooks.getRefRow(refName)!;
    const entries = await this.runtime.hooks.getTreeFast(latestRef.tree_hash);
    const treeMap = new Map<string, TreeEntry>(entries.map((e) => [e.path, e]));

    const vmOps: WorkspaceFileOp[] = [];
    const changedSet = new Set<string>();
    let totalBytes = 0;

    for (const mv of req.moves ?? []) {
      const from = normalizeRelPath(mv.from, false);
      const to = normalizeRelPath(mv.to, false);
      const src = treeMap.get(from);
      if (!src) throw new ApiError(404, "not_found", `move source "${from}" does not exist`);
      treeMap.delete(from);
      treeMap.set(to, { ...src, path: to });
      changedSet.add(from);
      changedSet.add(to);
      vmOps.push({ kind: "move", from, path: to });
    }

    for (const d of req.deletes ?? []) {
      const norm = normalizeRelPath(d, false);
      treeMap.delete(norm);
      changedSet.add(norm);
      vmOps.push({ kind: "delete", path: norm });
    }

    const durability: WriteDurabilityMode = req.durability ?? "sqlite_async_r2";

    const preparedPuts = (req.puts ?? []).map((p) => {
      const norm = normalizeRelPath(p.path, false);
      const data = p.base64 ? base64ToBytes(p.base64) : encoder.encode(p.content ?? "");
      const mode = p.mode || DEFAULT_FILE_MODE;
      return { norm, data, mode, b64: p.base64 };
    });

    const blobHashes = await Promise.all(preparedPuts.map((item) => hashObject("blob", item.data)));
    preparedPuts.forEach((item, idx) => {
      treeMap.set(item.norm, {
        path: item.norm,
        type: "file",
        size: item.data.byteLength,
        mode: item.mode,
        hash: blobHashes[idx],
      });
      totalBytes += item.data.byteLength;
      changedSet.add(item.norm);
      vmOps.push({
        kind: "put",
        path: item.norm,
        mode: item.mode,
        base64: item.b64 ?? bytesToBase64(item.data),
      });
    });

    const newTreeEntries = [...treeMap.values()];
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

    const writeObjects = [
      ...preparedPuts.map((item,index)=>({hash:blobHashes[index]!,data:item.data})),
      {hash:newTreeHash,data:newTreeBytes}, {hash:newCommitHash,data:newCommitBytes},
    ];
    const tenant = getTenantStub(this.env, this.runtime.hooks.requireLineage().tenant_id);
    let reservations: string[] = [];
    let committed = false;
    try {
      // Reserve before any writes, but only charge hot/outbox objects permanently
      // after the ref CAS commits. A CAS loser must not consume ghost storage.
      reservations = await tenant.beginAbuseStorageWrites(writeObjects.map(object=>({
        key:`objects/${object.hash.slice(0, 2)}/${object.hash}`, bytes:object.data.byteLength,
      })));
      const outboxToEnqueue: Array<{ kind: ObjectKind; hash: string; data: Uint8Array }> = [];

      if (durability === "serial_r2") {
        for (let i = 0; i < preparedPuts.length; i += 5) {
          const batch = preparedPuts.slice(i, i + 5);
          await Promise.all(batch.map((item) => putObject(this.runtime.storage.bucket, "blob", item.data)));
        }
        await this.runtime.storage.putTreeFast(newTreeEntries);
        await this.runtime.storage.putCommitFast(newCommitObj);
      } else if (durability === "parallel_r2") {
        const allObjects: Array<{ kind: ObjectKind; hash: string; data: Uint8Array }> = [
          ...preparedPuts.map((item, idx) => ({
            kind: "blob" as const,
            hash: blobHashes[idx],
            data: item.data,
          })),
          { kind: "tree", hash: newTreeHash, data: newTreeBytes },
          { kind: "commit", hash: newCommitHash, data: newCommitBytes },
        ];
        await putObjectsParallel(this.runtime.storage.bucket, allObjects, 6);
      } else {
        const largeBlobs: Array<{ kind: ObjectKind; hash: string; data: Uint8Array }> = [];
        preparedPuts.forEach((item, idx) => {
          if (item.data.byteLength > HOT_BLOB_MAX_BYTES) {
            largeBlobs.push({ kind: "blob", hash: blobHashes[idx], data: item.data });
          } else {
            outboxToEnqueue.push({ kind: "blob", hash: blobHashes[idx], data: item.data });
          }
        });
        if (largeBlobs.length > 0) {
          await putObjectsParallel(this.runtime.storage.bucket, largeBlobs, 6);
        }
        outboxToEnqueue.push(
          { kind: "tree", hash: newTreeHash, data: newTreeBytes },
          { kind: "commit", hash: newCommitHash, data: newCommitBytes },
        );
      }

      // The live write and its ref update hold the ref's lock: a checkpoint cannot publish between them, so a write
      // that reached the VM always reaches the ref (and the checkpoint sees it as newer, see stalePaths).
      await this.withRefLock(refName, async () => {
        const before = this.runtime.hooks.getRefRow(refName);
        if (!before || before.commit_hash !== latestRef.commit_hash) {
          // Nothing reached the VM yet: the caller retries on the new head.
          throw new ApiError(409, "cas_conflict", `concurrent write on ref "${refName}"`);
        }
        let liveVm = this.runtime.hooks.getRunningVmByRef(refName);
        if (liveVm && liveVm.holder === holder && vmOps.length > 0) {
          try {
            await this.runtime.vms.vmDaemon(liveVm.vm_id, "/apply_ops", { vmId: liveVm.vm_id, ops: vmOps });
          } catch (err) {
            if (!isVmLostError(err)) throw err;
            liveVm = null; // the VM is gone and marked lost; the write still lands on the ref
          }
        }

        this.runtime.transactionSync(() => {
          const current = this.runtime.hooks.getRefRow(refName);
          if (!current || current.commit_hash !== latestRef.commit_hash) {
            throw new ApiError(409, "cas_conflict", `concurrent write on ref "${refName}"`);
          }
          this.runtime.storage.moveRef(refName, newCommitHash, newTreeHash, now);
          if (durability !== "serial_r2") {
            this.runtime.storage.cacheTree(newTreeHash, newTreeEntries);
            this.runtime.storage.cacheCommit(newCommitHash, newCommitObj);
            preparedPuts.forEach((item, idx) => {
              if (item.data.byteLength <= HOT_BLOB_MAX_BYTES) {
                this.runtime.storage.cacheBlob(blobHashes[idx], item.data, now);
              }
            });
          }
          for (const ob of outboxToEnqueue) {
            this.runtime.storage.enqueueObject(ob.kind, ob.hash, ob.data, now);
          }
          if (liveVm && liveVm.holder === holder) {
            this.sql.exec(
              `UPDATE vms SET head_commit = ?, last_active_at = ? WHERE vm_id = ?`,
              newCommitHash,
              now,
              liveVm.vm_id,
            );
          }
        });
      });

      committed = true;
      if(reservations.length) await tenant.finishAbuseStorageWrites(reservations);

      if (outboxToEnqueue.length > 0) {
        this.runtime.storage.triggerAsyncOutboxFlush();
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
    this.runtime.hooks.requireLineage();
    const normPath = normalizeRelPath(params.path, false);
    const offset = params.offset ?? 0;
    const limit = params.limit ?? 0;
    if (offset < 0) throw new ApiError(400, "invalid_request", "offset must be >= 0");

    const refName = this.resolveRefName(params.at);
    if (refName) {
      const vm = this.runtime.hooks.getRunningVmByRef(refName);
      if (vm) {
        const live = await this.runtime.vms.vmDaemon<CamelFsReadResponse>(vm.vm_id, "/read_file", {
          vmId: vm.vm_id,
          path: normPath,
          offset,
          limit,
        }).catch((err) => (isVmLostError(err) ? null : Promise.reject(err)));
        if (live) return { ...live, commit: vm.head_commit };
      }
    }

    const { hash: commitHash, commit } = await this.runtime.hooks.resolveCommit(params.at);
    const entries = await this.runtime.hooks.getTreeFast(commit.tree);
    const ent = entries.find((e) => e.path === normPath);
    if (!ent) {
      throw new ApiError(404, "not_found", `path "${normPath}" not found at "${commitHash}"`);
    }
    const data = await this.runtime.storage.getBlobFast(ent.hash, Boolean(params.bypassCache));
    return buildReadResponse(commitHash, normPath, data, ent.mode, offset, limit);
  }

  async ls(params: {
    at?: string;
    path?: string;
    recursive?: boolean;
    glob?: string;
  }): Promise<CamelFsLsResponse> {
    this.runtime.hooks.requireLineage();
    const normDir = normalizeRelPath(params.path ?? "", true);
    const recursive = Boolean(params.recursive);

    const refName = this.resolveRefName(params.at);
    if (refName) {
      const vm = this.runtime.hooks.getRunningVmByRef(refName);
      if (vm) {
        const live = await this.runtime.vms.vmDaemon<{ entries: TreeEntry[] }>(vm.vm_id, "/list_files", {
          vmId: vm.vm_id,
          path: normDir,
          recursive,
          glob: params.glob ?? "",
        }).catch((err) => (isVmLostError(err) ? null : Promise.reject(err)));
        if (live) return { commit: vm.head_commit, entries: live.entries ?? [] };
      }
    }

    const { hash: commitHash, commit } = await this.runtime.hooks.resolveCommit(params.at);
    const entries = await this.runtime.hooks.getTreeFast(commit.tree);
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
    this.runtime.hooks.requireLineage();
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
      const vm = this.runtime.hooks.getRunningVmByRef(refName);
      if (vm) {
        const live = await this.runtime.vms.vmDaemon<{ matches: GrepMatch[] }>(vm.vm_id, "/grep_files", {
          vmId: vm.vm_id,
          pattern: req.pattern,
          path: req.pathPrefix ?? "",
          maxMatches,
        }).catch((err) => (isVmLostError(err) ? null : Promise.reject(err)));
        if (live) return { commit: vm.head_commit, matches: live.matches ?? [] };
      }
    }

    const { hash: commitHash, commit } = await this.runtime.hooks.resolveCommit(req.at);
    const entries = await this.runtime.hooks.getTreeFast(commit.tree);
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
      const blobs = await Promise.all(batch.map((ent) => this.runtime.storage.getBlobFast(ent.hash, bypass)));
      for (let j = 0; j < batch.length; j++) {
        if (grepTextLines(re, batch[j].path, blobs[j], maxMatches, matches)) {
          break;
        }
      }
    }
    return { commit: commitHash, matches };
  }

  async history(params: { ref?: string; limit?: number }): Promise<{ commits: CamelFsCommitInfo[] }> {
    this.runtime.hooks.requireLineage();
    const limit = Math.min(Math.max(params.limit || 20, 1), 1000);
    const { hash: headHash } = await this.runtime.hooks.resolveCommit(params.ref);
    const seen = new Set<string>();
    const queue = [headHash];
    const commits: CamelFsCommitInfo[] = [];
    while (queue.length > 0 && commits.length < limit) {
      const h = queue.shift()!;
      if (!h || seen.has(h)) continue;
      seen.add(h);
      const c = await this.runtime.storage.getCommitFast(h);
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
  }): Promise<{ commit: string; tree: string }> {
    this.runtime.hooks.requireLineage();
    return this.asRefWrite((req.ref ?? "").trim() || DEFAULT_REF, () => this.restoreOnRef(req));
  }

  private async restoreOnRef(req: {
    ref?: string;
    targetCommit: string;
    expectedCommit?: string;
    holder?: string;
    author?: string;
    message?: string;
  }): Promise<{ commit: string; tree: string }> {
    const refName = (req.ref ?? "").trim() || DEFAULT_REF;
    if (!req.targetCommit?.trim()) {
      throw new ApiError(400, "invalid_request", "targetCommit is required");
    }
    const { commit: targetObj } = await this.runtime.hooks.resolveCommit(req.targetCommit);
    const curRef = this.runtime.hooks.getRefRow(refName);
    if (!curRef) throw new ApiError(404, "not_found", `ref "${refName}" not found`);
    if (req.expectedCommit && curRef.commit_hash !== req.expectedCommit) {
      throw new ApiError(
        409,
        "cas_conflict",
        `expected commit "${req.expectedCommit}" on ref "${refName}", got "${curRef.commit_hash}"`,
      );
    }
    const now = this.runtime.now();
    const holder = (req.holder ?? "").trim();
    if (curRef.lease_holder && curRef.lease_expires_at > now && curRef.lease_holder !== holder) {
      throw new ApiError(409, "ref_leased", `ref "${refName}" is leased by "${curRef.lease_holder}"`);
    }

    const runningVm = this.runtime.hooks.getRunningVmByRef(refName);
    if (this.holderPolicies(holder, runningVm).length > 0) {
      // A restore rewrites the whole tree, read-only paths included.
      throw workspaceReadOnlyError();
    }
    if (runningVm) {
      if (runningVm.holder !== holder && runningVm.lease_expires_at > now) {
        throw new ApiError(409, "ref_leased", `ref "${refName}" has an active VM leased by "${runningVm.holder}"`);
      }
      await this.runtime.hooks.stopVmInternal(runningVm.vm_id, false, { force: true });
    }

    const postStopNow = this.runtime.now();
    const postStopRef = this.runtime.hooks.getRefRow(refName);
    if (!postStopRef) throw new ApiError(404, "not_found", `ref "${refName}" not found`);
    if (req.expectedCommit && postStopRef.commit_hash !== req.expectedCommit) {
      throw new ApiError(
        409,
        "cas_conflict",
        `expected commit "${req.expectedCommit}" on ref "${refName}", got "${postStopRef.commit_hash}"`,
      );
    }
    if (postStopRef.lease_holder && postStopRef.lease_expires_at > postStopNow && postStopRef.lease_holder !== holder) {
      throw new ApiError(409, "ref_leased", `ref "${refName}" is leased by "${postStopRef.lease_holder}"`);
    }
    const vmAfterStop = this.runtime.hooks.getRunningVmByRef(refName);
    if (vmAfterStop) {
      throw new ApiError(409, "ref_leased", `ref "${refName}" has an active VM leased by "${vmAfterStop.holder}"`);
    }

    const parentCommit = postStopRef.commit_hash;
    const newCommitObj: CommitObject = {
      tree: targetObj.tree,
      parents: [parentCommit],
      author: (req.author ?? "").trim() || "system",
      message: (req.message ?? "").trim() || "restore",
      createdAt: postStopNow,
    };
    const newCommitBytes = encodeCommitBytes(newCommitObj);
    const newCommit = await hashObject("commit", newCommitBytes);
    const tenant = getTenantStub(this.env, this.runtime.hooks.requireLineage().tenant_id);
    let reservations: string[] = [];
    let committed = false;
    try {
      // The admission RPC can let another writer change the ref or lease. Keep
      // this temporary until the transaction accepts the restore's new commit.
      reservations = await tenant.beginAbuseStorageWrites([{
        key: `objects/${newCommit.slice(0, 2)}/${newCommit}`, bytes: newCommitBytes.byteLength,
      }]);
      this.runtime.transactionSync(() => {
        const txNow = this.runtime.now();
        const freshRef = this.runtime.hooks.getRefRow(refName);
        if (!freshRef) throw new ApiError(404, "not_found", `ref "${refName}" not found`);
        if (req.expectedCommit && freshRef.commit_hash !== req.expectedCommit) {
          throw new ApiError(
            409,
            "cas_conflict",
            `expected commit "${req.expectedCommit}" on ref "${refName}", got "${freshRef.commit_hash}"`,
          );
        }
        if (freshRef.commit_hash !== parentCommit) {
          throw new ApiError(
            409,
            "cas_conflict",
            `ref "${refName}" moved from "${parentCommit}" to "${freshRef.commit_hash}" during restore`,
          );
        }
        if (freshRef.lease_holder && freshRef.lease_expires_at > txNow && freshRef.lease_holder !== holder) {
          throw new ApiError(409, "ref_leased", `ref "${refName}" is leased by "${freshRef.lease_holder}"`);
        }
        const freshVm = this.runtime.hooks.getRunningVmByRef(refName);
        if (freshVm) {
          throw new ApiError(409, "ref_leased", `ref "${refName}" has an active VM leased by "${freshVm.holder}"`);
        }
        this.runtime.storage.cacheCommit(newCommit, newCommitObj);
        this.runtime.storage.enqueueObject("commit", newCommit, newCommitBytes, txNow);
        this.runtime.storage.moveRef(refName, newCommit, targetObj.tree, txNow);
      });
      committed = true;
      if (reservations.length) await tenant.finishAbuseStorageWrites(reservations);
      this.runtime.storage.triggerAsyncOutboxFlush();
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

  /** Runs fn with the ref's lock held (one holder at a time, in arrival order). */
  async withRefLock<T>(ref: string, fn: () => Promise<T>): Promise<T> {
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
}
