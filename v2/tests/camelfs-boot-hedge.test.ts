import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";

/**
 * A hedged container start (`CamelfsLineageDO.startHedged`, CAMELFS_BOOT_HEDGE_MS): when the first start has not answered
 * in time, a second starts under a new VM id; the first ready wins, and the other is destroyed once it settles.
 */

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        url: `data:text/javascript,${encodeURIComponent(`
          export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
          export class RpcTarget {}
        `)}`,
        shortCircuit: true,
      };
    }
    if (specifier === "cloudflare:workflows") {
      return { shortCircuit: true, url: "data:text/javascript,export class NonRetryableError extends Error {}" };
    }
    return nextResolve(specifier, context);
  },
});
after(() => hooks.deregister());

const { CamelfsLineageDO, bootHedgeMs } = await import("../worker/src/camelfs/lineage-do.ts");
const { encodeVmId } = await import("../worker/src/camelfs/objects.ts");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function lineageDo(hedgeMs: string | undefined) {
  const destroyed: string[] = [];
  const waits: Promise<unknown>[] = [];
  const ctx = {
    storage: {
      kv: { get() { return undefined; }, put() {} },
      sql: { exec() { return { toArray: () => [], one: () => ({}), rowsWritten: 0 }; } },
      transactionSync<T>(fn: () => T): T { return fn(); },
    },
    waitUntil(p: Promise<unknown>) { waits.push(p); },
  };
  const env = {
    CAMELFS_BOOT_HEDGE_MS: hedgeMs,
    CAMELFS_CONTAINER_DO: {
      idFromName: (name: string) => name,
      get: (name: string) => ({ destroyContainer: async () => { destroyed.push(name); } }),
    },
  };
  const dobj = new CamelfsLineageDO(ctx as never, env as never) as unknown as {
    startHedged<R extends object | null>(lineage: string, vmId: string, start: (vmId: string) => Promise<R>, marks: Record<string, number>): Promise<(R & { vmId?: string }) | null>;
  };
  return { dobj, destroyed, settle: () => Promise.all(waits) };
}

describe("camelFS hedged container start", () => {
  it("reads CAMELFS_BOOT_HEDGE_MS: off unless at least 500 ms", () => {
    assert.equal(bootHedgeMs({}), 0);
    assert.equal(bootHedgeMs({ CAMELFS_BOOT_HEDGE_MS: "0" }), 0);
    assert.equal(bootHedgeMs({ CAMELFS_BOOT_HEDGE_MS: "100" }), 0);
    assert.equal(bootHedgeMs({ CAMELFS_BOOT_HEDGE_MS: "2500" }), 2500);
    assert.equal(bootHedgeMs({ CAMELFS_BOOT_HEDGE_MS: "soon" }), 0);
  });

  it("off: one start, whatever it takes", async () => {
    const { dobj } = lineageDo(undefined);
    const started: string[] = [];
    const vmId = encodeVmId("lin_hedge");
    const r = await dobj.startHedged("lin_hedge", vmId, async (id) => { started.push(id); await sleep(700); return { coldStarted: true }; }, {});
    assert.deepEqual(started, [vmId]);
    assert.equal(r?.vmId, undefined);
  });

  it("a fast first start is not hedged", async () => {
    const { dobj } = lineageDo("500");
    const started: string[] = [];
    const vmId = encodeVmId("lin_hedge");
    const marks: Record<string, number> = {};
    await dobj.startHedged("lin_hedge", vmId, async (id) => { started.push(id); await sleep(50); return { coldStarted: true }; }, marks);
    assert.deepEqual(started, [vmId]);
    assert.equal(marks.hedgeMs, undefined);
  });

  it("a slow first start is hedged: the second wins under its own VM id, and the first is destroyed when it lands", async () => {
    const { dobj, destroyed, settle } = lineageDo("500");
    const vmId = encodeVmId("lin_hedge");
    const started: string[] = [];
    const marks: Record<string, number> = {};
    const t0 = Date.now();
    const r = await dobj.startHedged("lin_hedge", vmId, async (id) => {
      started.push(id);
      await sleep(id === vmId ? 3_000 : 100); // the first landed on a host without the image
      return { coldStarted: true };
    }, marks);
    const took = Date.now() - t0;
    assert.equal(started.length, 2);
    assert.equal(r?.vmId, started[1], "the hedge's VM id is the VM");
    assert.ok(took < 1_500, `hedged boot took ${took} ms`);
    assert.ok(marks.hedgeMs! >= 500);
    await settle();
    assert.deepEqual(destroyed, [vmId], "the slow first container is destroyed once it started");
  });

  it("the first start still wins when it lands before the hedge", async () => {
    const { dobj, destroyed, settle } = lineageDo("500");
    const vmId = encodeVmId("lin_hedge");
    const started: string[] = [];
    const r = await dobj.startHedged("lin_hedge", vmId, async (id) => {
      started.push(id);
      await sleep(id === vmId ? 700 : 2_000);
      return { coldStarted: true };
    }, {});
    assert.equal(r?.vmId, undefined, "the first VM id stands");
    await settle();
    assert.deepEqual(destroyed, [started[1]]);
  });

  it("a failed hedge leaves the first start; both failing reports the first start's error", async () => {
    const { dobj } = lineageDo("500");
    const vmId = encodeVmId("lin_hedge");
    const r = await dobj.startHedged("lin_hedge", vmId, async (id) => {
      if (id !== vmId) throw new Error("hedge failed");
      await sleep(800);
      return { coldStarted: true };
    }, {});
    assert.equal(r?.vmId, undefined);
    await assert.rejects(
      dobj.startHedged("lin_hedge", vmId, async (id) => {
        await sleep(id === vmId ? 800 : 10);
        throw new Error(id === vmId ? "first failed" : "hedge failed");
      }, {}),
      /first failed/,
    );
  });
});
