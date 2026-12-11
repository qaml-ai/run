import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";

/**
 * The window of a Durable Object script transfer (docs/operations/do-script-split-runbook.md, "The window between
 * steps 3 and 4"): a Lineage or Container object that wakes on the receiving script's step-2 version has no
 * CAMELFS_LINEAGE_DO / CAMELFS_CONTAINER_DO. In the 2026-12-05 rehearsal a new VM boot there failed with invalid_vm or
 * compute_not_configured for ~21 s. Now the object answers 503 camelfs_binding_pending and resets (ctx.abort), and the
 * API retries the boot for about a minute (worker/src/lib/transfer-window.ts).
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

const { CamelfsContainerDO, callContainerDaemon, destroyContainerInstance, prestartContainer } = await import("../worker/src/camelfs/container-do.ts");
const { CamelfsLineageDO } = await import("../worker/src/camelfs/lineage-do.ts");
const { encodeVmId } = await import("../worker/src/camelfs/objects.ts");
const { CamelFsClient } = await import("../worker/src/camelfs.ts");
const tw = await import("../worker/src/lib/transfer-window.ts");
const { API_ERROR_CODES } = await import("../worker/src/lib/error-codes.ts");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const isPending = (err: { status?: number; code?: string }) => err.status === 503 && err.code === "camelfs_binding_pending";

/** A container DO as the step-2 camelfs version runs it (or, with `env`, any other config). */
function containerDo(env: Record<string, unknown>) {
  const vmId = encodeVmId("lin_transfer");
  const id = { name: vmId, toString: () => "container-id", equals: (other: unknown) => other === id };
  const data = new Map<string, unknown>();
  const storage = {
    async get(key: string) { return data.get(key); },
    async put(key: string | Record<string, unknown>, value?: unknown) {
      if (typeof key === "string") data.set(key, value);
      else for (const [k, v] of Object.entries(key)) data.set(k, v);
    },
    async delete(key: string) { return data.delete(key); },
    async setAlarm() {},
    async deleteAlarm() {},
    async getAlarm() { return null; },
  };
  const aborts: string[] = [];
  const waited: Promise<unknown>[] = [];
  const ctx = {
    id,
    storage,
    container: { running: false },
    exports: {},
    waitUntil(p?: Promise<unknown>) { if (p) waited.push(p); },
    abort(reason: string) { aborts.push(reason); throw new Error(`camelfs_binding_pending: aborted`); },
  };
  const dobj = new CamelfsContainerDO(ctx as never, env as never);
  return { dobj, vmId, aborts, waited, data };
}

/** The receiving side of bootOrReuseVm only: everything after the binding check is stubbed. */
function lineageThis(env: Record<string, unknown>) {
  const aborts: string[] = [];
  const waited: Promise<unknown>[] = [];
  const self = {
    env,
    ctx: {
      waitUntil(p?: Promise<unknown>) { if (p) waited.push(p); },
      abort(reason: string) { aborts.push(reason); throw new Error(`camelfs_binding_pending: aborted`); },
    },
    bindingPending: {},
    requireLineage() { return { lineage: "lin_transfer", tenant_id: "ten_1" }; },
    async asRefBoot(_ref: string, fn: () => Promise<unknown>) { return fn(); },
    async bootOrReuseVmOnRef() { return { vmId: "vm_booted", reused: false }; },
  };
  const boot = () => (CamelfsLineageDO.prototype.bootOrReuseVm as (this: unknown, req: unknown) => Promise<{ vmId: string }>).call(self, { ref: "refs/heads/main", holder: "h" });
  return { self, aborts, waited, boot };
}

describe("camelFS transfer window: the receiving objects", () => {
  it("registers camelfs_binding_pending as a retryable 503", () => {
    assert.deepEqual(API_ERROR_CODES.camelfs_binding_pending, { status: 503, retryable: true });
  });

  it("isBindingPending also matches a ctx.abort error whose message names the code", () => {
    assert.equal(tw.isBindingPending(tw.bindingPendingError("lineage")), true);
    assert.equal(tw.isBindingPending(new Error("camelfs_binding_pending: lineage object reset to pick up the newest Worker version")), true);
    assert.equal(tw.isBindingPending(new Error("Durable Object reset: camelfs_binding_pending: container object reset")), true);
    assert.equal(tw.isBindingPending(new Error("aborted")), false);
    assert.equal(tw.isBindingPending(new Error("something else")), false);
  });

  it("retryWhileBindingPending retries a ctx.abort-shaped error and then succeeds", async () => {
    let attempts = 0;
    const result = await tw.retryWhileBindingPending(async () => {
      attempts++;
      if (attempts === 1) throw new Error("camelfs_binding_pending: lineage object reset to pick up the newest Worker version");
      return "ok";
    }, { sleep: async () => {}, now: (() => { let t = 0; return () => (t += 1); })() });
    assert.equal(result, "ok");
    assert.equal(attempts, 2);
  });

  it("a Container object without its binding answers 503 camelfs_binding_pending, binds nothing, and resets once", async () => {
    const { dobj, vmId, aborts, data } = containerDo({});
    await assert.rejects(dobj.prestart(vmId, null, null), isPending);
    await assert.rejects(dobj.prestart(vmId, null, null), isPending);
    assert.equal(data.size, 0, "nothing is bound to a VM");
    assert.equal(aborts.length, 0, "the reset waits for the answer to go out");
    await sleep(tw.TRANSFER_ABORT_DELAY_MS + 50);
    assert.equal(aborts.length, 1, "one reset per object");
    assert.match(aborts[0]!, /camelfs_binding_pending/);
  });

  it("a Lineage object without its binding refuses a boot and an exec before doing anything, and resets once", async () => {
    const { aborts, boot, self } = lineageThis({});
    let reached = false;
    self.requireLineage = () => { reached = true; return { lineage: "lin_transfer", tenant_id: "ten_1" }; };
    await assert.rejects(boot(), isPending);
    await assert.rejects(
      (CamelfsLineageDO.prototype.execVm as (this: unknown, vmId: string, req: unknown) => Promise<unknown>).call(self, "vm_x", { command: "true" }),
      isPending,
    );
    assert.equal(reached, false, "no lease, admission or VM row is touched");
    await sleep(tw.TRANSFER_ABORT_DELAY_MS + 50);
    assert.equal(aborts.length, 1);
  });

  it("the shared container helpers answer camelfs_binding_pending, not a 501 or compute_not_configured, on such a Lineage", async () => {
    await assert.rejects(prestartContainer({} as never, encodeVmId("lin_a"), { allowedHosts: ["example.com"] }, null, null, null), isPending);
    await assert.rejects(callContainerDaemon({} as never, encodeVmId("lin_a"), "/stats", "GET"), isPending);
  });
});

describe("camelFS transfer window: other RPC entry points and waitUntil", () => {
  it("registers the delayed abort with ctx.waitUntil so the timer outlives the 503", async () => {
    const { dobj, aborts, waited } = containerDo({});
    await assert.rejects(dobj.initializeLineage(encodeVmId("lin_transfer")), isPending);
    assert.equal(waited.length, 1, "abort is held with waitUntil");
    assert.equal(aborts.length, 0, "the reset waits for the answer to go out");
    await waited[0];
    assert.equal(aborts.length, 1);
  });

  it("a Container object without its binding also refuses proxy, blob reads, and environment holder calls", async () => {
    const { dobj, aborts } = containerDo({});
    await assert.rejects(dobj.proxy("/stats", "GET"), isPending);
    await assert.rejects(dobj.proxyBytes("/blob", "GET"), isPending);
    await assert.rejects(dobj.readBlob("a".repeat(64)), isPending);
    await assert.rejects(dobj.readBlobs(["a".repeat(64)]), isPending);
    await assert.rejects(dobj.environmentStatus("ten_1", "env-" + "a".repeat(32)), isPending);
    await sleep(tw.TRANSFER_ABORT_DELAY_MS + 50);
    assert.equal(aborts.length, 1, "one reset per object even when several methods refuse");
  });

  it("destroyContainerInstance answers camelfs_binding_pending instead of silently skipping", async () => {
    await assert.rejects(destroyContainerInstance({} as never, encodeVmId("lin_transfer")), isPending);
    // A deployment without containers still binds CAMELFS_LINEAGE_DO, so this stays a no-op.
    await destroyContainerInstance({ CAMELFS_LINEAGE_DO: {} } as never, encodeVmId("lin_transfer"));
  });

  it("a Lineage object without its binding also refuses fork, stop, abuse, and alarm", async () => {
    const aborts: string[] = [];
    const waited: Promise<unknown>[] = [];
    const self = {
      env: {},
      ctx: {
        waitUntil(p?: Promise<unknown>) { if (p) waited.push(p); },
        abort(reason: string) { aborts.push(reason); throw new Error(`camelfs_binding_pending: aborted`); },
      },
      bindingPending: {},
      requireLineage() { return { lineage: "lin_transfer", tenant_id: "ten_1" }; },
      getVmRow() { return { vm_id: "vm_1", state: "running" }; },
    };
    const call = (name: string, ...args: unknown[]) =>
      (CamelfsLineageDO.prototype as unknown as Record<string, (this: unknown, ...a: unknown[]) => unknown>)[name].call(self, ...args);
    await assert.rejects(() => Promise.resolve(call("deleteLineage")), isPending);
    await assert.rejects(() => Promise.resolve(call("forceRetireVm", "vm_1")), isPending);
    await assert.rejects(() => Promise.resolve(call("forkLineage", {})), isPending);
    await assert.rejects(() => Promise.resolve(call("stopVm", "vm_1")), isPending);
    await assert.rejects(() => Promise.resolve(call("stopVmForAbuse", "vm_1")), isPending);
    await assert.rejects(() => Promise.resolve(call("resumeVmAfterAbuse", "vm_1")), isPending);
    await assert.rejects(() => Promise.resolve(call("readVmAbuseStats", "vm_1", true)), isPending);
    await assert.rejects(() => Promise.resolve(call("alarm")), isPending);
    await sleep(tw.TRANSFER_ABORT_DELAY_MS + 50);
    assert.equal(aborts.length, 1);
    assert.equal(waited.length, 1);
  });
});

describe("camelFS transfer window: unchanged outside it", () => {
  it("bindings present: a boot goes ahead and nothing resets", async () => {
    const { aborts, boot } = lineageThis({ CAMELFS_LINEAGE_DO: {}, CAMELFS_CONTAINER_DO: {} });
    assert.equal((await boot()).vmId, "vm_booted");
    await sleep(tw.TRANSFER_ABORT_DELAY_MS + 50);
    assert.equal(aborts.length, 0);
  });

  it("the local daemon override (tests, dev): never pending, the old errors stand", async () => {
    const lineage = lineageThis({ CAMELFS_CONTAINER_URL: "http://127.0.0.1:1" });
    assert.equal((await lineage.boot()).vmId, "vm_booted");
    const container = containerDo({ CAMELFS_CONTAINER_URL: "http://127.0.0.1:1" });
    await assert.rejects(container.dobj.prestart(container.vmId, null, null), (err: { status?: number; code?: string }) => err.status === 400 && err.code === "invalid_vm");
    await assert.rejects(
      prestartContainer({ CAMELFS_CONTAINER_URL: "http://127.0.0.1:1" } as never, encodeVmId("lin_a"), { allowedHosts: ["example.com"] }, null, null, null),
      (err: { status?: number; code?: string }) => err.status === 501 && err.code === "network_policy_unsupported",
    );
    await sleep(tw.TRANSFER_ABORT_DELAY_MS + 50);
    assert.equal(lineage.aborts.length + container.aborts.length, 0);
  });

  it("a deployment without containers (the Lineage binding only): compute_not_configured and the 501s as before", async () => {
    const env = { CAMELFS_LINEAGE_DO: {} } as never;
    await assert.rejects(callContainerDaemon(env, encodeVmId("lin_a"), "/stats", "GET"), (err: { status?: number; code?: string }) => err.status === 503 && err.code === "compute_not_configured");
    await assert.rejects(
      prestartContainer(env, encodeVmId("lin_a"), null, { envKey: "e", snapshotId: "s" } as never, null, null),
      (err: { status?: number; code?: string }) => err.status === 501 && err.code === "environment_unsupported",
    );
    assert.equal(await prestartContainer(env, encodeVmId("lin_a"), null, null, null, null), null);
  });

  it("the API with no camelFS binding at all still reports camelfs_not_configured, without retrying", async () => {
    const client = new CamelFsClient({ CAMELFS_BACKEND: "cloudflare" } as never, "ten_1");
    const t0 = Date.now();
    await assert.rejects(client.ensureVm({ lineage: "lin_a", ref: "refs/heads/main", holder: "h" }), (err: { code?: string }) => err.code === "camelfs_not_configured");
    assert.ok(Date.now() - t0 < 200);
  });
});

/** An RPC error as the caller sees it: a plain Error with the ApiError's fields (enhanced_error_serialization). */
function rpcPending(): Error {
  return Object.assign(new Error("This camelFS lineage object runs a Worker version without its Durable Object bindings"), { status: 503, code: "camelfs_binding_pending" });
}

describe("camelFS transfer window: the API retries a VM boot", () => {
  it("retries with a new stub each time and succeeds once the binding appears", async () => {
    // Each attempt reaches a new object instance (the previous one reset); from the third on it runs the version that
    // binds the classes (step 4 deployed).
    let attempts = 0;
    const ns = {
      idFromName: (name: string) => name,
      get: () => {
        const n = ++attempts;
        const { boot } = lineageThis(n >= 3 ? { CAMELFS_LINEAGE_DO: {}, CAMELFS_CONTAINER_DO: {} } : {});
        return { bootOrReuseVm: () => boot().catch((err: { status: number; code: string; message: string }) => { throw Object.assign(new Error(err.message), { status: err.status, code: err.code }); }) };
      },
    };
    const client = new CamelFsClient({ CAMELFS_BACKEND: "cloudflare", CAMELFS_LINEAGE_DO: ns } as never, "ten_1");
    const t0 = Date.now();
    const vm = await client.ensureVm({ lineage: "lin_a", ref: "refs/heads/main", holder: "h" });
    assert.equal(vm.vmId, "vm_booted");
    assert.equal(attempts, 3);
    const waited = Date.now() - t0;
    assert.ok(waited >= 1_400 && waited < 3_000, `waited ${waited} ms (0.5 s + 1 s of backoff)`);
  });

  it("gives up after about 60 s with a clear error", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    let calls = 0;
    await assert.rejects(
      tw.retryWhileBindingPending(async () => { calls++; clock += 200; throw rpcPending(); }, {
        now: () => clock,
        sleep: async (ms) => { sleeps.push(ms); clock += ms; },
      }),
      (err: { status?: number; code?: string; message?: string }) =>
        isPending(err as never) && /still switching Worker versions after \d+ attempts over \d+ s/.test(err.message ?? ""),
    );
    assert.deepEqual(sleeps.slice(0, 5), [500, 1_000, 2_000, 4_000, 8_000]);
    assert.ok(sleeps.every((ms) => ms <= 8_000));
    assert.ok(clock <= 60_000 + 200, `stopped at ${clock} ms`);
    assert.ok(clock >= 50_000, `kept trying for about a minute (${clock} ms)`);
    assert.equal(calls, sleeps.length + 1);
  });

  it("does not retry any other error", async () => {
    let calls = 0;
    const other = Object.assign(new Error("ref leased"), { status: 409, code: "ref_leased" });
    await assert.rejects(tw.retryWhileBindingPending(async () => { calls++; throw other; }, { sleep: async () => assert.fail("no sleep") }), (err) => err === other);
    const misconfigured = Object.assign(new Error("no compute"), { status: 503, code: "compute_not_configured" });
    await assert.rejects(tw.retryWhileBindingPending(async () => { calls++; throw misconfigured; }, { sleep: async () => assert.fail("no sleep") }), (err) => err === misconfigured);
    assert.equal(calls, 2);
  });
});
