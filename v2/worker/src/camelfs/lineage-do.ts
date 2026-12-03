import { DurableObject } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import type { Env } from "../types.ts";
import type { LineageStorage } from "./lineage-storage.ts";
import type { LineageRepository } from "./lineage-repository.ts";
import type { LineageVms } from "./lineage-vms.ts";
import type { LineageCheckpoint } from "./lineage-checkpoint.ts";
import { LineageRuntime } from "./lineage-runtime.ts";
import { lineageRpc } from "./lineage-rpc.ts";

export { getCamelfsLineageStub } from "./lineage-rpc.ts";
export { MAX_EXEC_TIMEOUT_S } from "./lineage-checkpoint.ts";
export { VM_BOOT_PHASES, type BootVmInput, type CamelFsVmRow } from "./lineage-vms.ts";
export type { CamelFsLineageStorageStats } from "./lineage-storage.ts";

/**
 * CamelfsLineageDO is a per-lineage Cloudflare SQLite Durable Object implementing the full
 * camelFS repository + session VM control plane with:
 *   - Atomic SQLite transactions for refs, leases, CAS, and CompleteExec idempotency receipts
 *   - Hot DO SQLite write-through cache (trees, commits, and blobs <= 256 KiB) for ~40-75ms edge ops
 *   - Non-blocking R2 archival via `ctx.waitUntil` + DO `alarm()` retry safety net
 *   - Deterministic SHA-256 parallel R2 uploads for large files, forks, and container checkpoints
 */
export class CamelfsLineageDO extends DurableObject<Env> {
  readonly #runtime: LineageRuntime;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#runtime = LineageRuntime.make(ctx, env, {
      getTreeFast: (hash) => this.getTreeFast(hash),
      requireLineage: () => this.requireLineage(),
      resolveCommit: (at) => this.resolveCommit(at),
      getRefRow: (name) => this.getRefRow(name),
      getRunningVmByRef: (ref) => this.getRunningVmByRef(ref),
      stopVmInternal: (vmId, commit, opts) => this.stopVmInternal(vmId, commit, opts),
    });
    this.initSchema();
  }

  // Keep the existing local fixture seams private to the DO.
  private get sql() { return this.#runtime.sql; }
  private get treeCache() { return this.#runtime.storage.treeCache; }
  private initSchema() { this.#runtime.storage.initSchema(); }
  private requireLineage() { return this.#runtime.storage.requireLineage(); }
  private getTreeFast(hash: string) { return this.#runtime.storage.getTreeFast(hash); }
  private getRefRow(name: string) { return this.#runtime.storage.getRefRow(name); }
  private getRunningVmByRef(ref: string) { return this.#runtime.storage.getRunningVmByRef(ref); }
  private resolveCommit(at?: string) { return this.#runtime.repository.resolveCommit(at); }
  private stopVmInternal(...args: Parameters<LineageVms["stopVmInternal"]>) {
    return this.#runtime.vms.stopVmInternal(...args);
  }

  #run<A>(work: () => Promise<A>): Promise<A> { return Effect.runPromise(lineageRpc(work)); }

  ownsBlob(...args: Parameters<LineageStorage["ownsBlob"]>) { return this.#run(() => this.#runtime.storage.ownsBlob(...args)); }
  readOwnedBlob(...args: Parameters<LineageStorage["readOwnedBlob"]>) { return this.#run(() => this.#runtime.storage.readOwnedBlob(...args)); }
  outboxStatus(...args: Parameters<LineageStorage["outboxStatus"]>) { return this.#run(() => this.#runtime.storage.outboxStatus(...args)); }
  flushOutboxToR2(...args: Parameters<LineageStorage["flushOutboxToR2"]>) { return this.#run(() => this.#runtime.storage.flushOutboxToR2(...args)); }
  storageStats(...args: Parameters<LineageStorage["storageStats"]>) { return this.#run(() => this.#runtime.storage.storageStats(...args)); }
  runStorageMaintenance(...args: Parameters<LineageStorage["runStorageMaintenance"]>) { return this.#run(() => this.#runtime.storage.runStorageMaintenance(...args)); }
  inventoryAbuseStorage(...args: Parameters<LineageStorage["inventoryAbuseStorage"]>) { return this.#run(() => this.#runtime.storage.inventoryAbuseStorage(...args)); }
  createLineage(...args: Parameters<LineageRepository["createLineage"]>) { return this.#run(() => this.#runtime.repository.createLineage(...args)); }
  importLineage(...args: Parameters<LineageRepository["importLineage"]>) { return this.#run(() => this.#runtime.repository.importLineage(...args)); }
  deleteLineage(...args: Parameters<LineageRepository["deleteLineage"]>) { return this.#run(() => this.#runtime.repository.deleteLineage(...args)); }
  forkLineage(...args: Parameters<LineageRepository["forkLineage"]>) { return this.#run(() => this.#runtime.repository.forkLineage(...args)); }
  listRefs(...args: Parameters<LineageRepository["listRefs"]>) { return this.#run(() => this.#runtime.repository.listRefs(...args)); }
  setHolderAccess(...args: Parameters<LineageRepository["setHolderAccess"]>) { return this.#run(() => this.#runtime.repository.setHolderAccess(...args)); }
  setRef(...args: Parameters<LineageRepository["setRef"]>) { return this.#run(() => this.#runtime.repository.setRef(...args)); }
  leaseRef(...args: Parameters<LineageRepository["leaseRef"]>) { return this.#run(() => this.#runtime.repository.leaseRef(...args)); }
  write(...args: Parameters<LineageRepository["write"]>) { return this.#run(() => this.#runtime.repository.write(...args)); }
  read(...args: Parameters<LineageRepository["read"]>) { return this.#run(() => this.#runtime.repository.read(...args)); }
  ls(...args: Parameters<LineageRepository["ls"]>) { return this.#run(() => this.#runtime.repository.ls(...args)); }
  grep(...args: Parameters<LineageRepository["grep"]>) { return this.#run(() => this.#runtime.repository.grep(...args)); }
  history(...args: Parameters<LineageRepository["history"]>) { return this.#run(() => this.#runtime.repository.history(...args)); }
  restore(...args: Parameters<LineageRepository["restore"]>) { return this.#run(() => this.#runtime.repository.restore(...args)); }
  bootOrReuseVm(...args: Parameters<LineageVms["bootOrReuseVm"]>) { return this.#run(() => this.#runtime.vms.bootOrReuseVm(...args)); }
  execVm(...args: Parameters<LineageVms["execVm"]>) { return this.#run(() => this.#runtime.vms.execVm(...args)); }
  renewVmLease(...args: Parameters<LineageVms["renewVmLease"]>) { return this.#run(() => this.#runtime.vms.renewVmLease(...args)); }
  getVmAbuseStats(...args: Parameters<LineageVms["getVmAbuseStats"]>) { return this.#run(() => this.#runtime.vms.getVmAbuseStats(...args)); }
  getVmAbuseObservation(...args: Parameters<LineageVms["getVmAbuseObservation"]>) { return this.#run(() => this.#runtime.vms.getVmAbuseObservation(...args)); }
  resumeVmAfterAbuse(...args: Parameters<LineageVms["resumeVmAfterAbuse"]>) { return this.#run(() => this.#runtime.vms.resumeVmAfterAbuse(...args)); }
  forceRetireVm(...args: Parameters<LineageVms["forceRetireVm"]>) { return this.#run(() => this.#runtime.vms.forceRetireVm(...args)); }
  stopVmForAbuse(...args: Parameters<LineageVms["stopVmForAbuse"]>) { return this.#run(() => this.#runtime.vms.stopVmForAbuse(...args)); }
  stopVm(...args: Parameters<LineageVms["stopVm"]>) { return this.#run(() => this.#runtime.vms.stopVm(...args)); }
  getVm(...args: Parameters<LineageVms["getVm"]>) { return this.#run(() => this.#runtime.vms.getVm(...args)); }
  listVms(...args: Parameters<LineageVms["listVms"]>) { return this.#run(() => this.#runtime.vms.listVms(...args)); }
  alarm(...args: Parameters<LineageVms["alarm"]>) { return this.#run(() => this.#runtime.vms.alarm(...args)); }
  setTestHook(...args: Parameters<LineageCheckpoint["setTestHook"]>) { return this.#run(() => this.#runtime.checkpoint.setTestHook(...args)); }
}
