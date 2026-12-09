import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCamelFsExecutionEnv, type CamelFsClientLike } from "../worker/src/pi/camelfs-env.ts";
import { MemoryVmPoolStore, VmPoolAllocator, computePooledBillableMs, type AcquirePoolSlotResult } from "../worker/src/camelfs/vm-pool.ts";
import { decodeVmLineage, encodeVmId } from "../worker/src/camelfs/objects.ts";
import { resolveAgentPolicy, splitSandboxInput } from "../worker/src/lib/agent-policy.ts";
import { normalizeSandboxMode, poolLineageId, poolMaxSlotsForSize } from "../worker/src/lib/sandbox-mode.ts";
import { sandboxBuildSpec } from "../worker/src/lib/sandbox-env.ts";
import { ApiError } from "../worker/src/types.ts";

describe("sandbox.mode config normalization", () => {
  it("defaults absent, null, and 'dedicated' to null; accepts 'pooled'; rejects unknown values", () => {
    assert.equal(normalizeSandboxMode(undefined), null);
    assert.equal(normalizeSandboxMode(null), null);
    assert.equal(normalizeSandboxMode("dedicated"), null);
    assert.equal(normalizeSandboxMode("pooled"), "pooled");

    for (const bad of ["shared", "pool", "", 123, true, {}]) {
      assert.throws(
        () => normalizeSandboxMode(bad),
        (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "invalid_sandbox_mode",
      );
    }
  });

  it("splits sandbox.mode out of SandboxEnvironment without triggering an environment build", () => {
    const split = splitSandboxInput({ mode: "pooled", instanceType: "standard-4", idleTimeoutSeconds: 90 });
    assert.equal(split.mode, "pooled");
    assert.equal(split.instanceType, "standard-4");
    assert.equal(split.idleTimeoutSeconds, 90);
    assert.equal(split.environment, null);

    const resolved = resolveAgentPolicy(
      {
        CAMELFS_CONTAINER_INSTANCE: "standard-2",
        CAMELFS_VM_SIZES: "on",
        CAMELFS_CONTAINER_DO: {} as never,
      },
      { sandbox: { mode: "pooled", instanceType: "standard-4" } },
    );
    assert.equal(resolved.sandboxMode, "pooled");
    assert.equal(resolved.instanceType, "standard-4");
    assert.equal(resolved.sandbox, null);
    assert.equal(sandboxBuildSpec(resolved.sandbox), null);

    // Clearing sandbox resets mode back to dedicated (null).
    const cleared = resolveAgentPolicy(
      { CAMELFS_CONTAINER_INSTANCE: "standard-2" },
      { sandbox: { mode: "pooled" } },
      { sandbox: {} },
    );
    assert.equal(cleared.sandboxMode, null);
  });

  it("encodes tenant-scoped pool lineage ids round-trip through vmId", () => {
    const linA = poolLineageId("ten_alpha");
    const linB = poolLineageId("ten_beta");
    assert.notEqual(linA, linB);
    const vmIdA = encodeVmId(linA);
    assert.equal(decodeVmLineage(vmIdA), linA);
    assert.ok(vmIdA.length <= 128);
  });
});

describe("VmPoolAllocator", () => {
  function makeAllocator() {
    const store = new MemoryVmPoolStore();
    let vmSeq = 0;
    let slotSeq = 0;
    const allocator = new VmPoolAllocator(store, {
      mintVmId: (tenantId) => `vm_pool_${tenantId}_${++vmSeq}`,
      mintSlotId: () => `slot_${++slotSeq}`,
    });
    return { store, allocator };
  }

  it("packs N=25 concurrent agents onto M<=3 standard-4 VMs with cold-burst boot coalescing", () => {
    const { allocator } = makeAllocator();
    assert.equal(poolMaxSlotsForSize("standard-4"), 10);

    const t0 = 1_700_000_000_000;
    const assignments: AcquirePoolSlotResult[] = [];
    for (let i = 0; i < 25; i++) {
      assignments.push(
        allocator.acquireSlot({
          tenantId: "ten_swarm",
          agentId: `agt_${i}`,
          policyKey: "",
          instanceType: "standard-4",
          now: t0,
        }),
      );
    }

    const distinctVms = new Set(assignments.map((a) => a.vmId));
    assert.ok(distinctVms.size <= 3, `expected <= 3 VMs for 25 agents, got ${distinctVms.size}`);
    assert.equal(distinctVms.size, 3);

    // Exactly 1 caller per VM owns the boot; the other 22 coalesce onto the booting VMs.
    const booters = assignments.filter((a) => a.needsBoot);
    const waiters = assignments.filter((a) => a.awaitingBoot);
    assert.equal(booters.length, 3);
    assert.equal(waiters.length, 22);

    // No two agents share the same (vmId, slotIndex) concurrently.
    const slotPairs = new Set(assignments.map((a) => `${a.vmId}:${a.slotIndex}`));
    assert.equal(slotPairs.size, 25);

    // Verify per-VM slot distribution: 10, 10, 5.
    const counts = [...distinctVms].map((id) => assignments.filter((a) => a.vmId === id).length).sort((a, b) => b - a);
    assert.deepEqual(counts, [10, 10, 5]);
  });

  it("reuses warm slots for the same agent and evicts LRU idle slots with fresh slotIds without booting extra VMs", () => {
    const { allocator } = makeAllocator();
    const t0 = 1_700_000_000_000;

    // Boot a 2-slot VM (standard-1).
    const sA = allocator.acquireSlot({ tenantId: "ten_1", agentId: "agt_a", policyKey: "", instanceType: "standard-1", now: t0 });
    assert.equal(sA.needsBoot, true);
    allocator.markVmRunning(sA.vmId, t0 + 100);

    const sB = allocator.acquireSlot({ tenantId: "ten_1", agentId: "agt_b", policyKey: "", instanceType: "standard-1", now: t0 + 200 });
    assert.equal(sB.vmId, sA.vmId);
    assert.equal(sB.needsBoot, false);
    assert.notEqual(sB.slotIndex, sA.slotIndex);

    // Release both slots: A finishes first (older LRU), B finishes second.
    allocator.releaseSlot(sA.vmId, sA.slotIndex, sA.slotId, 500, { peakConcurrent: 2, now: t0 + 500 });
    allocator.releaseSlot(sB.vmId, sB.slotIndex, sB.slotId, 500, { peakConcurrent: 2, now: t0 + 600 });

    // Agent B comes back: sticky affinity reuses B's exact slot & slotId.
    const sB2 = allocator.acquireSlot({ tenantId: "ten_1", agentId: "agt_b", policyKey: "", instanceType: "standard-1", now: t0 + 700 });
    assert.equal(sB2.vmId, sB.vmId);
    assert.equal(sB2.slotIndex, sB.slotIndex);
    assert.equal(sB2.slotId, sB.slotId);
    assert.equal(sB2.reusedVm, true);
    assert.equal(sB2.reusedSlot, true);

    // Agent C arrives while A's slot is idle and B's slot is busy: evicts A's slot with a brand-new slotId (0 new VMs).
    const sC = allocator.acquireSlot({ tenantId: "ten_1", agentId: "agt_c", policyKey: "", instanceType: "standard-1", now: t0 + 800 });
    assert.equal(sC.vmId, sA.vmId);
    assert.equal(sC.slotIndex, sA.slotIndex);
    assert.equal(sC.needsBoot, false);
    assert.equal(sC.reusedVm, true);
    assert.equal(sC.reusedSlot, false);
    assert.equal(sC.evictedSlotId, sA.slotId);
    assert.notEqual(sC.slotId, sA.slotId);

    // Only 1 VM exists in total.
    assert.equal(allocator.listVms("ten_1").length, 1);
  });

  it("enforces strict tenant separation and policy/size partitioning", () => {
    const { allocator } = makeAllocator();
    const t0 = 1_700_000_000_000;

    const vmAlpha = allocator.acquireSlot({
      tenantId: "ten_alpha",
      agentId: "agt_1",
      policyKey: "netA|||",
      instanceType: "standard-2",
      now: t0,
    });
    allocator.markVmRunning(vmAlpha.vmId, t0 + 50);

    // Another tenant targeting the same pool instance MUST be rejected with 403 forbidden.
    assert.throws(
      () =>
        allocator.acquireSlot({
          tenantId: "ten_beta",
          agentId: "agt_evil",
          policyKey: "netA|||",
          instanceType: "standard-2",
          now: t0 + 100,
        }),
      (err: unknown) => err instanceof ApiError && err.status === 403 && err.code === "forbidden",
    );
    assert.throws(
      () => allocator.listVms("ten_beta"),
      (err: unknown) => err instanceof ApiError && err.status === 403 && err.code === "forbidden",
    );

    // Same tenant, different network/env policyKey -> must NOT share the VM.
    const vmDiffPolicy = allocator.acquireSlot({
      tenantId: "ten_alpha",
      agentId: "agt_2",
      policyKey: "netB|||",
      instanceType: "standard-2",
      now: t0 + 100,
    });
    assert.notEqual(vmDiffPolicy.vmId, vmAlpha.vmId);
    assert.equal(vmDiffPolicy.needsBoot, true);

    // Same tenant, same policyKey, different instanceType -> must NOT share the VM.
    const vmDiffSize = allocator.acquireSlot({
      tenantId: "ten_alpha",
      agentId: "agt_3",
      policyKey: "netA|||",
      instanceType: "standard-4",
      now: t0 + 100,
    });
    assert.notEqual(vmDiffSize.vmId, vmAlpha.vmId);
    assert.equal(vmDiffSize.needsBoot, true);
  });

  it("reclaims expired leases, handles dead VMs, reaps idle VMs, and splits billableMs across concurrent slots", () => {
    const { allocator } = makeAllocator();
    const t0 = 1_700_000_000_000;

    // 10 concurrent agents on 1 standard-4 VM each running 1000 ms -> billed 100 ms each (sum = 1000 ms).
    const slots = [];
    for (let i = 0; i < 10; i++) {
      const s = allocator.acquireSlot({
        tenantId: "ten_bill",
        agentId: `agt_${i}`,
        policyKey: "",
        instanceType: "standard-4",
        leaseMs: 10_000,
        idleTimeoutS: 60,
        now: t0,
      });
      if (s.needsBoot) allocator.markVmRunning(s.vmId, t0 + 50);
      slots.push(s);
    }
    const vmId = slots[0]!.vmId;
    assert.ok(slots.every((s) => s.vmId === vmId));

    // While slots are busy, VM is not reapable even after idleTimeoutS.
    assert.deepEqual(allocator.listReapableVms(t0 + 5_000), []);

    let totalBilled = 0;
    for (const s of slots) {
      const rel = allocator.releaseSlot(s.vmId, s.slotIndex, s.slotId, 1000, { peakConcurrent: 10, now: t0 + 1_000 });
      assert.equal(rel.billableMs, 100);
      totalBilled += rel.billableMs;
    }
    assert.equal(totalBilled, 1000);
    // Solo exec bills full duration (no arbitrage).
    assert.equal(computePooledBillableMs(1000, 1), 1000);

    // Not reapable before idle window; reapable once 60s elapses.
    assert.deepEqual(allocator.listReapableVms(t0 + 60_000), []);
    const reapable = allocator.listReapableVms(t0 + 61_000);
    assert.equal(reapable.length, 1);
    assert.equal(reapable[0]!.vmId, vmId);

    // Dead VM recovery clears all slots and boots a fresh VM on next acquire.
    allocator.markVmDead(vmId, t0 + 61_000);
    const fresh = allocator.acquireSlot({
      tenantId: "ten_bill",
      agentId: "agt_0",
      policyKey: "",
      instanceType: "standard-4",
      now: t0 + 62_000,
    });
    assert.notEqual(fresh.vmId, vmId);
    assert.equal(fresh.needsBoot, true);
  });
});

describe("createCamelFsExecutionEnv pooled vs dedicated routing", () => {
  function stubClient(overrides: Partial<CamelFsClientLike> = {}): CamelFsClientLike {
    return {
      read: async () => { throw new Error("unexpected read"); },
      write: async () => { throw new Error("unexpected write"); },
      ls: async () => { throw new Error("unexpected ls"); },
      ensureVm: async () => { throw new Error("unexpected ensureVm"); },
      execVm: async () => { throw new Error("unexpected execVm"); },
      ...overrides,
    };
  }

  it("routes sandbox.mode='pooled' bash calls through execPooledVm without booting dedicated VMs", async () => {
    const pooledCalls: Array<{ agentId: string; command: string }> = [];
    const billed: Array<{ ms: number; size: string }> = [];
    const bootSources: string[] = [];
    let repoCalled = false;

    const env = createCamelFsExecutionEnv({
      env: { CAMELFS_CONTAINER_INSTANCE: "standard-2" } as never,
      tenantId: "ten_1",
      agentId: "agt_worker_1",
      ensureRepo: async () => {
        repoCalled = true;
        return { repoId: "repo_1", lineage: "lin_1", branch: "refs/heads/main" };
      },
      getSandboxMode: () => "pooled",
      getInstanceType: () => "standard-4",
      onVmBillableMs: (ms, size) => billed.push({ ms, size }),
      onVmReady: (source) => bootSources.push(source),
      client: stubClient({
        execPooledVm: async (req) => {
          pooledCalls.push({ agentId: req.agentId, command: req.command });
          const reused = pooledCalls.length > 1;
          return {
            execId: req.execId,
            exitCode: 0,
            stdout: `ok:${req.command}\n`,
            stderr: "",
            cwd: "/workspace",
            timedOut: false,
            durationMs: 400,
            billableMs: 40,
            instanceType: "standard-4",
            commit: { changed: false, commit: "", tree: "", filesChanged: [] },
            vmId: "vm_pool_1",
            slotIndex: 0,
            slotId: "slot_1",
            reusedVm: reused,
            reusedSlot: reused,
            bootMs: reused ? 0 : 750,
            concurrentSlots: 10,
          };
        },
      }),
    });

    const out1: string[] = [];
    const r1 = await env.exec("echo hi", { onOutput: (chunk) => out1.push(chunk) }, {} as never);
    assert.equal(r1.ok, true);
    assert.equal(out1.join(""), "ok:echo hi\n");

    const r2 = await env.exec("echo again", undefined, {} as never);
    assert.equal(r2.ok, true);

    assert.equal(repoCalled, false, "ephemeral pooled exec must not acquire a repo ref lease");
    assert.equal(pooledCalls.length, 2);
    assert.deepEqual(bootSources, ["image", "warm"]);
    assert.deepEqual(billed, [
      { ms: 40, size: "standard-4" },
      { ms: 40, size: "standard-4" },
    ]);
  });

  it("keeps default (dedicated) agents on ensureVm + execVm without calling execPooledVm", async () => {
    let ensureCalled = 0;
    let execCalled = 0;
    let pooledCalled = 0;

    const env = createCamelFsExecutionEnv({
      env: { CAMELFS_CONTAINER_INSTANCE: "standard-2" } as never,
      tenantId: "ten_1",
      agentId: "agt_ded",
      ensureRepo: async () => ({ repoId: "repo_1", lineage: "lin_1", branch: "refs/heads/main" }),
      client: stubClient({
        ensureVm: async () => {
          ensureCalled++;
          return {
            vmId: "vm_ded_1",
            lineage: "lin_1",
            ref: "refs/heads/main",
            holder: "agt_ded",
            state: "running",
            headCommit: "c1",
            leaseExpiresAt: Date.now() + 60_000,
          };
        },
        execVm: async (_vmId, _lin, req) => {
          execCalled++;
          return {
            execId: req.execId,
            exitCode: 0,
            stdout: "dedicated\n",
            stderr: "",
            cwd: "/workspace",
            timedOut: false,
            durationMs: 50,
            billableMs: 50,
            instanceType: "standard-2",
            commit: { changed: false, commit: "c1", tree: "t1", filesChanged: [] },
          };
        },
        execPooledVm: async () => {
          pooledCalled++;
          throw new Error("should not call pooled exec for dedicated agent");
        },
      }),
    });

    const outDed: string[] = [];
    const r = await env.exec("echo dedicated", { onOutput: (chunk) => outDed.push(chunk) }, {} as never);
    assert.equal(r.ok, true);
    assert.equal(outDed.join(""), "dedicated\n");
    assert.equal(ensureCalled, 1);
    assert.equal(execCalled, 1);
    assert.equal(pooledCalled, 0);
  });
});
