import { DurableObject } from "cloudflare:workers";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite } from "../effect/do-sqlite.ts";
import { fromApiError, isDomainError, toApiError, type DomainError } from "../effect/errors.ts";
import { ApiError, type Env } from "../types.ts";
import { getCamelfsLineageStub as lookupLineageStub } from "../camelfs.ts";
import { LineageCheckpoint } from "./lineage-checkpoint.ts";
import { LineageRepository } from "./lineage-repository.ts";
import { LineageStorage } from "./lineage-storage.ts";
import { LineageVms } from "./lineage-vms.ts";

class LineageFailure extends Schema.TaggedError<LineageFailure>()("LineageFailure", {
  cause: Schema.Defect(),
}) {}

export function lineageFailure(cause: unknown): DomainError | LineageFailure {
  if (isDomainError(cause)) return cause;
  if (cause instanceof ApiError) return fromApiError(cause);
  return new LineageFailure({ cause });
}

export const restoreLineageFailure = (error: DomainError | LineageFailure): unknown =>
  error._tag === "LineageFailure" ? error.cause : toApiError(error);

export function isVmLostError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 410 && err.code === "vm_lost";
}

export function isVmUnavailableError(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 410);
}

interface LineageHooks extends Pick<LineageStorage, "getTreeFast" | "requireLineage" | "getRefRow" | "getRunningVmByRef">,
  Pick<LineageRepository, "resolveCommit">, Pick<LineageVms, "stopVmInternal"> {}

export class LineageRuntime {
  readonly ctx: DurableObjectState;
  readonly env: Env;
  readonly hooks: LineageHooks;
  readonly sql: SqlStorage;
  readonly storage: LineageStorage;
  readonly repository: LineageRepository;
  readonly vms: LineageVms;
  readonly checkpoint: LineageCheckpoint;
  readonly #database: typeof DoSqlite.Service;
  readonly #clock: Clock.Clock;

  private constructor(
    ctx: DurableObjectState,
    env: Env,
    hooks: LineageHooks,
    database: typeof DoSqlite.Service,
    clock: Clock.Clock,
  ) {
    this.ctx = ctx;
    this.env = env;
    this.hooks = hooks;
    this.sql = ctx.storage.sql;
    this.#database = database;
    this.#clock = clock;
    this.storage = new LineageStorage(this);
    this.repository = new LineageRepository(this);
    this.vms = new LineageVms(this);
    this.checkpoint = new LineageCheckpoint(this);
  }

  static make(ctx: DurableObjectState, env: Env, hooks: LineageHooks): LineageRuntime {
    return Effect.runSync(Effect.gen(function*() {
      return new LineageRuntime(ctx, env, hooks, yield* DoSqlite, yield* Clock.Clock);
    }).pipe(Effect.provide(DoSqlite.fromStorage(ctx.storage))));
  }

  now(): number { return this.#clock.currentTimeMillisUnsafe(); }

  rows<A>(schema: Schema.ConstraintDecoder<A>, query: string, ...bindings: SqlStorageValue[]): ReadonlyArray<A> {
    return Effect.runSync(this.#database.queryDecoded(schema, query, ...bindings).pipe(
      Effect.catchTag("SqlStorageError", ({ cause }) => Effect.fail(cause)),
    ));
  }

  transactionSync<A>(work: () => A & (A extends PromiseLike<unknown> ? never : unknown)): A {
    return Effect.runSync(this.#database.transactionSync<A>(work).pipe(
      Effect.mapError(({ cause }) => cause),
    ));
  }
}

export function getCamelfsLineageStub(env: Env, lineage: string) {
  return lookupLineageStub(env, lineage);
}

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

  async #run<A>(work: () => Promise<A>): Promise<A> {
    try {
      return await work();
    } catch (cause) {
      throw restoreLineageFailure(lineageFailure(cause));
    }
  }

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
