import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";

/**
 * A container `destroy()` that never returns cannot wedge a boot, its bash command or its run (2026-12-04: a failed
 * start's destroy hung and the run stayed "running", unabortable). The container DO bounds the platform's destroy, the
 * lineage bounds the call into the container DO, and a whole prestart is bounded too; past each deadline the caller gets
 * an error and the container's orphan alarm destroys it later.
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

const { CamelfsContainerDO, destroyContainerInstance, prestartContainer } = await import("../worker/src/camelfs/container-do.ts");
const { encodeVmId } = await import("../worker/src/camelfs/objects.ts");

const never = () => new Promise<never>(() => {});

/** A container DO over in-memory storage and a fake container whose start fails and whose destroy never returns. */
function hangingDestroyContainerDo() {
  const vmId = encodeVmId("lin_destroy_deadline");
  const id = { name: vmId, toString: () => "container-id", equals: (other: unknown) => other === id };
  const data = new Map<string, unknown>();
  let alarmAt: number | null = null;
  const storage = {
    async get(key: string) { return data.get(key); },
    async put(key: string | Record<string, unknown>, value?: unknown) {
      if (typeof key === "string") data.set(key, value);
      else for (const [k, v] of Object.entries(key)) data.set(k, v);
    },
    async delete(key: string) { return data.delete(key); },
    async setAlarm(at: number) { alarmAt = at; },
    async deleteAlarm() { alarmAt = null; },
    async getAlarm() { return alarmAt; },
  };
  let destroyCalls = 0;
  const container = {
    running: false,
    start() { this.running = true; },
    // The platform reports the start failed at once (a host that never ran the process).
    monitor: () => Promise.reject(new Error("host lost")),
    getTcpPort: () => ({ fetch: () => Promise.reject(new Error("connection refused")) }),
    interceptOutboundHttp: async () => {},
    destroy() { destroyCalls++; return never(); },
  };
  const ctx = {
    id,
    storage,
    container,
    exports: { CamelfsBlobGateway: () => ({}) },
    waitUntil() {},
  };
  const env = { CAMELFS_CONTAINER_DO: { idFromName: (name: string) => (name === vmId ? id : {}) } };
  const dobj = new CamelfsContainerDO(ctx as never, env as never);
  (dobj as unknown as { destroyDeadlineMs: number }).destroyDeadlineMs = 150;
  return { dobj, vmId, alarm: () => alarmAt, destroyCalls: () => destroyCalls };
}

describe("camelFS container destroy deadline", () => {
  it("a failed start whose destroy never returns fails the prestart with the start's error, and arms the orphan alarm", async () => {
    const { dobj, vmId, alarm, destroyCalls } = hangingDestroyContainerDo();
    const t0 = Date.now();
    await assert.rejects(dobj.prestart(vmId, null, null), (err: { code?: string }) => err.code === "container_start_failed");
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 5_000, `prestart took ${elapsed} ms: the hanging destroy held it`);
    assert.equal(destroyCalls(), 1);
    const at = alarm();
    assert.ok(at !== null && at > Date.now(), "the orphan alarm retries the destroy");
  });

  it("the orphan alarm's own destroy is bounded and re-arms", async () => {
    const { dobj, vmId, alarm } = hangingDestroyContainerDo();
    await dobj.prestart(vmId, null, null).catch(() => {});
    const t0 = Date.now();
    await dobj.alarm();
    assert.ok(Date.now() - t0 < 5_000, "alarm() waited on the hanging destroy");
    assert.ok((alarm() ?? 0) > Date.now(), "a destroy that timed out re-arms the alarm");
  });

  it("destroyContainerInstance gives up on a container DO that never answers (504 container_destroy_timeout)", async () => {
    const env = {
      CAMELFS_CONTAINER_DO: {
        idFromName: (name: string) => name,
        get: () => ({ destroyContainer: never }),
      },
    };
    const t0 = Date.now();
    await assert.rejects(
      destroyContainerInstance(env as never, encodeVmId("lin_x"), 100),
      (err: { status?: number; code?: string }) => err.status === 504 && err.code === "container_destroy_timeout",
    );
    assert.ok(Date.now() - t0 < 2_000);
  });

  it("prestartContainer gives up on a prestart that never returns (504 container_start_timeout)", async () => {
    const env = {
      CAMELFS_CONTAINER_DO: {
        idFromName: (name: string) => name,
        get: () => ({ prestart: never }),
      },
    };
    const t0 = Date.now();
    await assert.rejects(
      prestartContainer(env as never, encodeVmId("lin_y"), null, null, null, null, 100),
      (err: { status?: number; code?: string }) => err.status === 504 && err.code === "container_start_timeout",
    );
    assert.ok(Date.now() - t0 < 2_000);
  });
});
