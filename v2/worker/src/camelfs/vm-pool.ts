/**
 * Tenant-scoped VM pool allocator (docs/design/vm-pool.md).
 *
 * Packs N agents of the same tenant onto M = ceil(N / k) pooled VMs partitioned by `(tenantId, policyKey, instanceType)`.
 * Never mixes tenants or incompatible sandbox policies (`networkKey`, `accessKey`, `envKey`, `sizeKey`).
 */
import { randomId } from "../crypto.ts";
import { ApiError } from "../types.ts";
import { POOL_DEFAULT_IDLE_TIMEOUT_S, poolLineageId, poolMaxSlotsForSize } from "../lib/sandbox-mode.ts";
import type { VmSize } from "../lib/vm-size.ts";
import { encodeVmId } from "./objects.ts";

export type PoolVmState = "booting" | "running" | "stopped" | "lost";
export type PoolSlotState = "busy" | "idle";

export interface PoolVmRecord {
  vmId: string;
  tenantId: string;
  policyKey: string;
  instanceType: VmSize;
  maxSlots: number;
  state: PoolVmState;
  createdAt: number;
  lastActiveAt: number;
  idleTimeoutS: number;
  totalSlotMs: number;
  billedMs: number;
}

export interface PoolSlotRecord {
  vmId: string;
  slotIndex: number;
  slotId: string;
  agentId: string;
  state: PoolSlotState;
  leasedAt: number;
  lastActiveAt: number;
  leaseExpiresAt: number;
}

export interface AcquirePoolSlotInput {
  tenantId: string;
  agentId: string;
  policyKey: string;
  instanceType: VmSize;
  /** Optional slot-capacity override (clamped to [1, 64]); defaults to `poolMaxSlotsForSize(instanceType)`. */
  maxSlots?: number;
  /** Lease duration in ms while the exec is in flight (default 90_000). */
  leaseMs?: number;
  /** Idle timeout in seconds for newly booted VMs (default 60). */
  idleTimeoutS?: number;
  now?: number;
}

export interface AcquirePoolSlotResult {
  vmId: string;
  slotIndex: number;
  slotId: string;
  maxSlots: number;
  /** True only for the single caller responsible for booting this new VM container. */
  needsBoot: boolean;
  /** True when another caller is currently booting this VM; caller must await that boot promise before exec. */
  awaitingBoot: boolean;
  reusedVm: boolean;
  reusedSlot: boolean;
  /** Busy slot count on this VM immediately after acquiring this slot (>= 1). */
  concurrentBusy: number;
  evictedSlotId?: string;
}

export interface ReleasePoolSlotResult {
  billableMs: number;
  concurrentSlots: number;
  idleTimeoutS: number;
}

export interface VmPoolStore {
  getBoundTenant(): string | null;
  bindTenant(tenantId: string, now: number): void;
  listActiveVms(): PoolVmRecord[];
  getVm(vmId: string): PoolVmRecord | null;
  insertVm(vm: PoolVmRecord): void;
  updateVmState(vmId: string, state: PoolVmState, lastActiveAt: number): void;
  recordVmUsage(vmId: string, lastActiveAt: number, addSlotMs: number, addBilledMs: number, raiseIdleTimeoutS?: number): void;
  listSlotsForVm(vmId: string): PoolSlotRecord[];
  upsertSlot(slot: PoolSlotRecord): void;
  deleteSlot(vmId: string, slotIndex: number): void;
  deleteSlotsForVm(vmId: string): void;
}

/**
 * Computes an agent's billed VM time share for a pooled exec: active wall duration divided by concurrent
 * busy slots observed on the VM, with a floor of 1 ms when `durationMs > 0` so no active exec bills 0.
 */
export function computePooledBillableMs(durationMs: number, concurrentSlots: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  const denom = Math.max(1, Math.floor(concurrentSlots));
  return Math.max(1, Math.round(durationMs / denom));
}

export class VmPoolAllocator {
  private readonly store: VmPoolStore;
  private readonly mintVmId: (tenantId: string) => string;
  private readonly mintSlotId: () => string;

  constructor(
    store: VmPoolStore,
    opts?: {
      mintVmId?: (tenantId: string) => string;
      mintSlotId?: () => string;
    },
  ) {
    this.store = store;
    this.mintVmId = opts?.mintVmId ?? ((tenantId) => encodeVmId(poolLineageId(tenantId)));
    this.mintSlotId = opts?.mintSlotId ?? (() => randomId("slot", 8));
  }

  private assertTenant(tenantId: string, now: number): void {
    const clean = tenantId.trim();
    if (!clean) throw new ApiError(400, "invalid_request", "tenantId is required");
    const bound = this.store.getBoundTenant();
    if (bound === null) {
      this.store.bindTenant(clean, now);
      return;
    }
    if (bound !== clean) {
      throw new ApiError(403, "forbidden", "VM pool belongs to another tenant");
    }
  }

  /**
   * Acquires a slot on an existing compatible pooled VM when capacity exists (or coalesces onto a
   * compatible booting VM), booting a new VM only when every compatible VM is at `maxSlots`.
   */
  acquireSlot(input: AcquirePoolSlotInput): AcquirePoolSlotResult {
    const now = input.now ?? Date.now();
    this.assertTenant(input.tenantId, now);
    const maxSlots = poolMaxSlotsForSize(input.instanceType, input.maxSlots);
    const leaseMs = Math.max(5_000, input.leaseMs ?? 90_000);
    const idleTimeoutS = Math.max(15, Math.floor(input.idleTimeoutS ?? POOL_DEFAULT_IDLE_TIMEOUT_S));

    const vms = this.store
      .listActiveVms()
      .filter((v) => v.tenantId === input.tenantId && v.policyKey === input.policyKey && v.instanceType === input.instanceType);

    // 1. Reclaim expired busy leases across compatible VMs so crashed callers never leak slots.
    const slotsByVm = new Map<string, PoolSlotRecord[]>();
    for (const vm of vms) {
      const slots = this.store.listSlotsForVm(vm.vmId);
      for (const s of slots) {
        if (s.state === "busy" && s.leaseExpiresAt <= now) {
          s.state = "idle";
          this.store.upsertSlot(s);
        }
      }
      slotsByVm.set(vm.vmId, slots);
    }

    const runningVms = vms.filter((v) => v.state === "running");
    const bootingVms = vms.filter((v) => v.state === "booting");

    // 2. Sticky affinity: reuse this agent's own idle slot on a running compatible VM.
    for (const vm of runningVms) {
      const slots = slotsByVm.get(vm.vmId) ?? [];
      const own = slots.find((s) => s.agentId === input.agentId && s.state === "idle");
      if (own) {
        const updated: PoolSlotRecord = {
          ...own,
          state: "busy",
          leasedAt: now,
          lastActiveAt: now,
          leaseExpiresAt: now + leaseMs,
        };
        this.store.upsertSlot(updated);
        this.store.recordVmUsage(vm.vmId, now, 0, 0, idleTimeoutS);
        const busyCount = slots.filter((s) => s.state === "busy").length + 1;
        return {
          vmId: vm.vmId,
          slotIndex: own.slotIndex,
          slotId: own.slotId,
          maxSlots: vm.maxSlots,
          needsBoot: false,
          awaitingBoot: false,
          reusedVm: true,
          reusedSlot: true,
          concurrentBusy: busyCount,
        };
      }
    }

    // 3. Running VM with a completely unallocated slot index (least-busy tie-breaker spreads CPU without booting new VMs).
    let bestFree: { vm: PoolVmRecord; slotIndex: number; busyCount: number } | null = null;
    for (const vm of runningVms) {
      const slots = slotsByVm.get(vm.vmId) ?? [];
      const busyCount = slots.filter((s) => s.state === "busy").length;
      if (busyCount >= vm.maxSlots) continue;
      const usedIndices = new Set(slots.map((s) => s.slotIndex));
      let freeIndex = -1;
      for (let i = 0; i < vm.maxSlots; i++) {
        if (!usedIndices.has(i)) {
          freeIndex = i;
          break;
        }
      }
      if (freeIndex >= 0 && (!bestFree || busyCount < bestFree.busyCount)) {
        bestFree = { vm, slotIndex: freeIndex, busyCount };
      }
    }
    if (bestFree) {
      const slotId = this.mintSlotId();
      this.store.upsertSlot({
        vmId: bestFree.vm.vmId,
        slotIndex: bestFree.slotIndex,
        slotId,
        agentId: input.agentId,
        state: "busy",
        leasedAt: now,
        lastActiveAt: now,
        leaseExpiresAt: now + leaseMs,
      });
      this.store.recordVmUsage(bestFree.vm.vmId, now, 0, 0, idleTimeoutS);
      return {
        vmId: bestFree.vm.vmId,
        slotIndex: bestFree.slotIndex,
        slotId,
        maxSlots: bestFree.vm.maxSlots,
        needsBoot: false,
        awaitingBoot: false,
        reusedVm: true,
        reusedSlot: false,
        concurrentBusy: bestFree.busyCount + 1,
      };
    }

    // 4. Running VM with all indices allocated, but at least one idle slot: evict LRU idle slot with a fresh slotId.
    let lruVictim: { vm: PoolVmRecord; slot: PoolSlotRecord; busyCount: number } | null = null;
    for (const vm of runningVms) {
      const slots = slotsByVm.get(vm.vmId) ?? [];
      const busyCount = slots.filter((s) => s.state === "busy").length;
      if (busyCount >= vm.maxSlots) continue;
      for (const s of slots) {
        if (s.state !== "idle") continue;
        if (!lruVictim || s.lastActiveAt < lruVictim.slot.lastActiveAt) {
          lruVictim = { vm, slot: s, busyCount };
        }
      }
    }
    if (lruVictim) {
      const slotId = this.mintSlotId();
      this.store.upsertSlot({
        vmId: lruVictim.vm.vmId,
        slotIndex: lruVictim.slot.slotIndex,
        slotId,
        agentId: input.agentId,
        state: "busy",
        leasedAt: now,
        lastActiveAt: now,
        leaseExpiresAt: now + leaseMs,
      });
      this.store.recordVmUsage(lruVictim.vm.vmId, now, 0, 0, idleTimeoutS);
      return {
        vmId: lruVictim.vm.vmId,
        slotIndex: lruVictim.slot.slotIndex,
        slotId,
        maxSlots: lruVictim.vm.maxSlots,
        needsBoot: false,
        awaitingBoot: false,
        reusedVm: true,
        reusedSlot: false,
        concurrentBusy: lruVictim.busyCount + 1,
        evictedSlotId: lruVictim.slot.slotId,
      };
    }

    // 5. Cold-burst coalescing: join a compatible VM already booting if it has unreserved slot capacity.
    let bestBooting: { vm: PoolVmRecord; slotIndex: number; busyCount: number } | null = null;
    for (const vm of bootingVms) {
      const slots = slotsByVm.get(vm.vmId) ?? [];
      const usedIndices = new Set(slots.map((s) => s.slotIndex));
      let freeIndex = -1;
      for (let i = 0; i < vm.maxSlots; i++) {
        if (!usedIndices.has(i)) {
          freeIndex = i;
          break;
        }
      }
      if (freeIndex >= 0 && (!bestBooting || slots.length < bestBooting.busyCount)) {
        bestBooting = { vm, slotIndex: freeIndex, busyCount: slots.filter((s) => s.state === "busy").length };
      }
    }
    if (bestBooting) {
      const slotId = this.mintSlotId();
      this.store.upsertSlot({
        vmId: bestBooting.vm.vmId,
        slotIndex: bestBooting.slotIndex,
        slotId,
        agentId: input.agentId,
        state: "busy",
        leasedAt: now,
        lastActiveAt: now,
        leaseExpiresAt: now + leaseMs,
      });
      this.store.recordVmUsage(bestBooting.vm.vmId, now, 0, 0, idleTimeoutS);
      return {
        vmId: bestBooting.vm.vmId,
        slotIndex: bestBooting.slotIndex,
        slotId,
        maxSlots: bestBooting.vm.maxSlots,
        needsBoot: false,
        awaitingBoot: true,
        reusedVm: true,
        reusedSlot: false,
        concurrentBusy: bestBooting.busyCount + 1,
      };
    }

    // 6. All compatible VMs are full: allocate a brand-new pooled VM and take slot 0.
    const vmId = this.mintVmId(input.tenantId);
    const slotId = this.mintSlotId();
    this.store.insertVm({
      vmId,
      tenantId: input.tenantId,
      policyKey: input.policyKey,
      instanceType: input.instanceType,
      maxSlots,
      state: "booting",
      createdAt: now,
      lastActiveAt: now,
      idleTimeoutS,
      totalSlotMs: 0,
      billedMs: 0,
    });
    this.store.upsertSlot({
      vmId,
      slotIndex: 0,
      slotId,
      agentId: input.agentId,
      state: "busy",
      leasedAt: now,
      lastActiveAt: now,
      leaseExpiresAt: now + leaseMs,
    });
    return {
      vmId,
      slotIndex: 0,
      slotId,
      maxSlots,
      needsBoot: true,
      awaitingBoot: false,
      reusedVm: false,
      reusedSlot: false,
      concurrentBusy: 1,
    };
  }

  markVmRunning(vmId: string, now = Date.now()): void {
    const vm = this.store.getVm(vmId);
    if (!vm || vm.state !== "booting") return;
    this.store.updateVmState(vmId, "running", now);
  }

  markVmDead(vmId: string, now = Date.now()): { hadVm: boolean; tenantId: string | null } {
    const vm = this.store.getVm(vmId);
    if (!vm) return { hadVm: false, tenantId: null };
    const hadVm = vm.state === "running" || vm.state === "booting";
    this.store.deleteSlotsForVm(vmId);
    this.store.updateVmState(vmId, "lost", now);
    return { hadVm, tenantId: vm.tenantId };
  }

  markVmStopped(vmId: string, now = Date.now()): { hadVm: boolean; tenantId: string | null } {
    const vm = this.store.getVm(vmId);
    if (!vm) return { hadVm: false, tenantId: null };
    const hadVm = vm.state === "running" || vm.state === "booting";
    this.store.deleteSlotsForVm(vmId);
    this.store.updateVmState(vmId, "stopped", now);
    return { hadVm, tenantId: vm.tenantId };
  }

  releaseSlot(
    vmId: string,
    slotIndex: number,
    slotId: string,
    execDurationMs: number,
    opts?: { peakConcurrent?: number; discard?: boolean; now?: number },
  ): ReleasePoolSlotResult {
    const now = opts?.now ?? Date.now();
    const vm = this.store.getVm(vmId);
    if (!vm) return { billableMs: computePooledBillableMs(execDurationMs, opts?.peakConcurrent ?? 1), concurrentSlots: Math.max(1, opts?.peakConcurrent ?? 1), idleTimeoutS: POOL_DEFAULT_IDLE_TIMEOUT_S };
    const slots = this.store.listSlotsForVm(vmId);
    const busyNow = slots.filter((s) => s.state === "busy").length;
    const concurrentSlots = Math.max(1, busyNow, opts?.peakConcurrent ?? 1);
    const billableMs = computePooledBillableMs(execDurationMs, concurrentSlots);

    const slot = slots.find((s) => s.slotIndex === slotIndex && s.slotId === slotId);
    if (slot) {
      if (opts?.discard) {
        this.store.deleteSlot(vmId, slotIndex);
      } else {
        this.store.upsertSlot({
          ...slot,
          state: "idle",
          lastActiveAt: now,
          leaseExpiresAt: 0,
        });
      }
    }
    if (vm.state === "running" || vm.state === "booting") {
      this.store.recordVmUsage(vmId, now, Math.max(0, Math.round(execDurationMs)), billableMs);
    }
    return { billableMs, concurrentSlots, idleTimeoutS: vm.idleTimeoutS };
  }

  /** Returns running pool VMs with zero busy slots whose idle timeout has elapsed. */
  listReapableVms(now = Date.now()): PoolVmRecord[] {
    const out: PoolVmRecord[] = [];
    for (const vm of this.store.listActiveVms()) {
      if (vm.state !== "running") continue;
      const slots = this.store.listSlotsForVm(vm.vmId);
      const hasBusy = slots.some((s) => s.state === "busy" && s.leaseExpiresAt > now);
      if (hasBusy) continue;
      if (vm.idleTimeoutS > 0 && now - vm.lastActiveAt >= vm.idleTimeoutS * 1000) {
        out.push(vm);
      }
    }
    return out;
  }

  /** Earliest timestamp at which a running/booting pool VM should next be checked by the DO alarm. */
  nextAlarmAt(now = Date.now()): number | null {
    let earliest = Number.POSITIVE_INFINITY;
    for (const vm of this.store.listActiveVms()) {
      if (vm.state === "booting") {
        earliest = Math.min(earliest, vm.createdAt + 60_000);
        continue;
      }
      if (vm.state !== "running") continue;
      const slots = this.store.listSlotsForVm(vm.vmId);
      let maxBusyExpiry = 0;
      for (const s of slots) {
        if (s.state === "busy" && s.leaseExpiresAt > now) {
          maxBusyExpiry = Math.max(maxBusyExpiry, s.leaseExpiresAt);
        }
      }
      if (maxBusyExpiry > 0) {
        earliest = Math.min(earliest, maxBusyExpiry);
      } else if (vm.idleTimeoutS > 0) {
        earliest = Math.min(earliest, vm.lastActiveAt + vm.idleTimeoutS * 1000);
      }
    }
    return Number.isFinite(earliest) ? earliest : null;
  }

  listVms(tenantId: string): Array<PoolVmRecord & { busySlots: number; allocatedSlots: number }> {
    const bound = this.store.getBoundTenant();
    if (bound !== null && bound !== tenantId.trim()) {
      throw new ApiError(403, "forbidden", "VM pool belongs to another tenant");
    }
    return this.store.listActiveVms().map((vm) => {
      const slots = this.store.listSlotsForVm(vm.vmId);
      return {
        ...vm,
        busySlots: slots.filter((s) => s.state === "busy").length,
        allocatedSlots: slots.length,
      };
    });
  }
}

/** SQLite schema for CamelfsLineageDO's tenant-scoped pool allocator tables. */
export const POOL_SQL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS pool_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    tenant_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pool_vms (
    vm_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    policy_key TEXT NOT NULL,
    instance_type TEXT NOT NULL,
    max_slots INTEGER NOT NULL,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_active_at INTEGER NOT NULL,
    idle_timeout_s INTEGER NOT NULL,
    total_slot_ms INTEGER NOT NULL DEFAULT 0,
    billed_ms INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS pool_slots (
    vm_id TEXT NOT NULL,
    slot_index INTEGER NOT NULL,
    slot_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    state TEXT NOT NULL,
    leased_at INTEGER NOT NULL,
    last_active_at INTEGER NOT NULL,
    lease_expires_at INTEGER NOT NULL,
    PRIMARY KEY (vm_id, slot_index)
  );
  CREATE INDEX IF NOT EXISTS idx_pool_vms_state ON pool_vms(state, policy_key, instance_type);
  CREATE INDEX IF NOT EXISTS idx_pool_slots_agent ON pool_slots(agent_id, state);
`;

interface RawPoolVmRow {
  vm_id: string;
  tenant_id: string;
  policy_key: string;
  instance_type: string;
  max_slots: number;
  state: string;
  created_at: number;
  last_active_at: number;
  idle_timeout_s: number;
  total_slot_ms: number;
  billed_ms: number;
}

interface RawPoolSlotRow {
  vm_id: string;
  slot_index: number;
  slot_id: string;
  agent_id: string;
  state: string;
  leased_at: number;
  last_active_at: number;
  lease_expires_at: number;
}

function rowToPoolVm(r: RawPoolVmRow): PoolVmRecord {
  return {
    vmId: r.vm_id,
    tenantId: r.tenant_id,
    policyKey: r.policy_key,
    instanceType: r.instance_type as VmSize,
    maxSlots: r.max_slots,
    state: r.state as PoolVmState,
    createdAt: r.created_at,
    lastActiveAt: r.last_active_at,
    idleTimeoutS: r.idle_timeout_s,
    totalSlotMs: r.total_slot_ms,
    billedMs: r.billed_ms,
  };
}

function rowToPoolSlot(r: RawPoolSlotRow): PoolSlotRecord {
  return {
    vmId: r.vm_id,
    slotIndex: r.slot_index,
    slotId: r.slot_id,
    agentId: r.agent_id,
    state: r.state as PoolSlotState,
    leasedAt: r.leased_at,
    lastActiveAt: r.last_active_at,
    leaseExpiresAt: r.lease_expires_at,
  };
}

/** DO SQLite-backed implementation of VmPoolStore. */
export class SqlVmPoolStore implements VmPoolStore {
  private readonly sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.sql = sql;
  }

  getBoundTenant(): string | null {
    const rows = this.sql.exec(`SELECT tenant_id FROM pool_meta WHERE id = 1 LIMIT 1`).toArray() as unknown as Array<{ tenant_id: string }>;
    return rows[0]?.tenant_id ?? null;
  }

  bindTenant(tenantId: string, now: number): void {
    this.sql.exec(`INSERT INTO pool_meta (id, tenant_id, created_at) VALUES (1, ?, ?)`, tenantId, now);
  }

  listActiveVms(): PoolVmRecord[] {
    const rows = this.sql
      .exec(`SELECT * FROM pool_vms WHERE state IN ('booting', 'running') ORDER BY created_at ASC`)
      .toArray() as unknown as RawPoolVmRow[];
    return rows.map(rowToPoolVm);
  }

  getVm(vmId: string): PoolVmRecord | null {
    const rows = this.sql.exec(`SELECT * FROM pool_vms WHERE vm_id = ? LIMIT 1`, vmId).toArray() as unknown as RawPoolVmRow[];
    return rows[0] ? rowToPoolVm(rows[0]) : null;
  }

  insertVm(vm: PoolVmRecord): void {
    this.sql.exec(
      `INSERT INTO pool_vms (
         vm_id, tenant_id, policy_key, instance_type, max_slots, state,
         created_at, last_active_at, idle_timeout_s, total_slot_ms, billed_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      vm.vmId,
      vm.tenantId,
      vm.policyKey,
      vm.instanceType,
      vm.maxSlots,
      vm.state,
      vm.createdAt,
      vm.lastActiveAt,
      vm.idleTimeoutS,
      vm.totalSlotMs,
      vm.billedMs,
    );
  }

  updateVmState(vmId: string, state: PoolVmState, lastActiveAt: number): void {
    this.sql.exec(`UPDATE pool_vms SET state = ?, last_active_at = ? WHERE vm_id = ?`, state, lastActiveAt, vmId);
  }

  recordVmUsage(vmId: string, lastActiveAt: number, addSlotMs: number, addBilledMs: number, raiseIdleTimeoutS?: number): void {
    if (raiseIdleTimeoutS && raiseIdleTimeoutS > 0) {
      this.sql.exec(
        `UPDATE pool_vms
         SET last_active_at = ?, total_slot_ms = total_slot_ms + ?, billed_ms = billed_ms + ?,
             idle_timeout_s = MAX(idle_timeout_s, ?)
         WHERE vm_id = ?`,
        lastActiveAt,
        addSlotMs,
        addBilledMs,
        raiseIdleTimeoutS,
        vmId,
      );
    } else {
      this.sql.exec(
        `UPDATE pool_vms
         SET last_active_at = ?, total_slot_ms = total_slot_ms + ?, billed_ms = billed_ms + ?
         WHERE vm_id = ?`,
        lastActiveAt,
        addSlotMs,
        addBilledMs,
        vmId,
      );
    }
  }

  listSlotsForVm(vmId: string): PoolSlotRecord[] {
    const rows = this.sql
      .exec(`SELECT * FROM pool_slots WHERE vm_id = ? ORDER BY slot_index ASC`, vmId)
      .toArray() as unknown as RawPoolSlotRow[];
    return rows.map(rowToPoolSlot);
  }

  upsertSlot(slot: PoolSlotRecord): void {
    this.sql.exec(
      `INSERT INTO pool_slots (
         vm_id, slot_index, slot_id, agent_id, state, leased_at, last_active_at, lease_expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(vm_id, slot_index) DO UPDATE SET
         slot_id = excluded.slot_id,
         agent_id = excluded.agent_id,
         state = excluded.state,
         leased_at = excluded.leased_at,
         last_active_at = excluded.last_active_at,
         lease_expires_at = excluded.lease_expires_at`,
      slot.vmId,
      slot.slotIndex,
      slot.slotId,
      slot.agentId,
      slot.state,
      slot.leasedAt,
      slot.lastActiveAt,
      slot.leaseExpiresAt,
    );
  }

  deleteSlot(vmId: string, slotIndex: number): void {
    this.sql.exec(`DELETE FROM pool_slots WHERE vm_id = ? AND slot_index = ?`, vmId, slotIndex);
  }

  deleteSlotsForVm(vmId: string): void {
    this.sql.exec(`DELETE FROM pool_slots WHERE vm_id = ?`, vmId);
  }
}

/** In-memory VmPoolStore for deterministic unit testing of the allocator without SQLite/Miniflare. */
export class MemoryVmPoolStore implements VmPoolStore {
  private tenantId: string | null = null;
  private readonly vms = new Map<string, PoolVmRecord>();
  private readonly slots = new Map<string, Map<number, PoolSlotRecord>>();

  getBoundTenant(): string | null {
    return this.tenantId;
  }

  bindTenant(tenantId: string): void {
    this.tenantId = tenantId;
  }

  listActiveVms(): PoolVmRecord[] {
    return [...this.vms.values()]
      .filter((v) => v.state === "booting" || v.state === "running")
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((v) => ({ ...v }));
  }

  getVm(vmId: string): PoolVmRecord | null {
    const v = this.vms.get(vmId);
    return v ? { ...v } : null;
  }

  insertVm(vm: PoolVmRecord): void {
    this.vms.set(vm.vmId, { ...vm });
  }

  updateVmState(vmId: string, state: PoolVmState, lastActiveAt: number): void {
    const v = this.vms.get(vmId);
    if (!v) return;
    v.state = state;
    v.lastActiveAt = lastActiveAt;
  }

  recordVmUsage(vmId: string, lastActiveAt: number, addSlotMs: number, addBilledMs: number, raiseIdleTimeoutS?: number): void {
    const v = this.vms.get(vmId);
    if (!v) return;
    v.lastActiveAt = lastActiveAt;
    v.totalSlotMs += addSlotMs;
    v.billedMs += addBilledMs;
    if (raiseIdleTimeoutS && raiseIdleTimeoutS > v.idleTimeoutS) {
      v.idleTimeoutS = raiseIdleTimeoutS;
    }
  }

  listSlotsForVm(vmId: string): PoolSlotRecord[] {
    const m = this.slots.get(vmId);
    if (!m) return [];
    return [...m.values()].sort((a, b) => a.slotIndex - b.slotIndex).map((s) => ({ ...s }));
  }

  upsertSlot(slot: PoolSlotRecord): void {
    let m = this.slots.get(slot.vmId);
    if (!m) {
      m = new Map();
      this.slots.set(slot.vmId, m);
    }
    m.set(slot.slotIndex, { ...slot });
  }

  deleteSlot(vmId: string, slotIndex: number): void {
    this.slots.get(vmId)?.delete(slotIndex);
  }

  deleteSlotsForVm(vmId: string): void {
    this.slots.delete(vmId);
  }
}
