/**
 * Transfer-window resilience for TenantDO (`worker/src/tenant/transfer-window.ts`, `worker/src/tenant-rpc.ts`,
 * docs/operations/tenant-do-split-runbook.md) and `isolateFirst` activation analytics on TenantDO and SignupGuardDO.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";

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

const { ApiError } = await import("../worker/src/types.ts");
type Env = import("../worker/src/types.ts").Env;
const { resetIsolateFirstForTest } = await import("../worker/src/lib/isolate-first.ts");
const { getRawTenantStub, getTenantStub } = await import("../worker/src/tenant-rpc.ts");
const {
  isTenantBindingPending,
  refuseTenantBindingPending,
  retryWhileTenantBindingPending,
  TENANT_ABORT_DELAY_MS,
  TENANT_BINDING_PENDING_CODE,
  tenantBindingPending,
  tenantBindingPendingDelayMs,
  tenantBindingPendingError,
} = await import("../worker/src/tenant/transfer-window.ts");
const { TenantDO } = await import("../worker/src/tenant-do.ts");
const { SignupGuardDO } = await import("../worker/src/signup-guard-do.ts");
const { createRoutedChannel, deleteRoutedChannel } = await import("../worker/src/tenant/channels.ts");
const { createScanLoginAccount } = await import("../worker/src/tenant/accounts.ts");
const { fireCompatTimers } = await import("../worker/src/tenant/compat.ts");
type Tenant = import("../worker/src/tenant/context.ts").Tenant;

describe("tenant/transfer-window helpers", () => {
  it("detects missing TENANT_DO binding and formats a retryable 503 error", () => {
    assert.equal(tenantBindingPending({ TENANT_DO: undefined as unknown as Env["TENANT_DO"] }), true);
    assert.equal(tenantBindingPending({ TENANT_DO: {} as Env["TENANT_DO"] }), false);
    const err = tenantBindingPendingError();
    assert.equal(err.status, 503);
    assert.equal(err.code, TENANT_BINDING_PENDING_CODE);
    assert.equal(isTenantBindingPending(err), true);
    assert.equal(isTenantBindingPending(new Error("tenant_binding_pending: tenant object reset")), true);
    assert.equal(isTenantBindingPending(new ApiError(401, "unauthorized", "nope")), false);
    assert.equal(isTenantBindingPending(new Error("network failure")), false);
  });

  it("refuseTenantBindingPending throws 503 and schedules ctx.abort once via ctx.waitUntil", async () => {
    const aborts: string[] = [];
    const waited: Promise<unknown>[] = [];
    const scheduled: Array<{ fn: () => void; ms: number }> = [];
    const ctx = {
      abort: (reason?: unknown) => {
        aborts.push(String(reason));
        throw new Error("abort unwind");
      },
      waitUntil: (p: Promise<unknown>) => {
        waited.push(p);
      },
    };
    const state: { abortScheduled?: boolean } = {};
    assert.throws(
      () => refuseTenantBindingPending(ctx, state, "createRoutedChannel", (fn, ms) => { scheduled.push({ fn, ms }); }),
      (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === "tenant_binding_pending",
    );
    // Second call on the same object throws 503 without scheduling a second abort.
    assert.throws(
      () => refuseTenantBindingPending(ctx, state, "deleteRoutedChannel", (fn, ms) => { scheduled.push({ fn, ms }); }),
      (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === "tenant_binding_pending",
    );
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0]!.ms, TENANT_ABORT_DELAY_MS);
    assert.equal(waited.length, 1);
    assert.equal(aborts.length, 0);
    scheduled[0]!.fn();
    await waited[0];
    assert.equal(aborts.length, 1);
    assert.match(aborts[0]!, /^tenant_binding_pending:/);
  });

  it("retryWhileTenantBindingPending retries with backoff and recovers", async () => {
    assert.deepEqual(
      [1, 2, 3, 4, 5, 6].map((n) => tenantBindingPendingDelayMs(n)),
      [250, 500, 1000, 2000, 4000, 4000],
    );
    let clock = 0;
    const sleeps: number[] = [];
    const attempts: number[] = [];
    const result = await retryWhileTenantBindingPending(
      async (attempt) => {
        attempts.push(attempt);
        if (attempt === 1) throw tenantBindingPendingError();
        if (attempt === 2) throw new Error("tenant_binding_pending: tenant object reset");
        return "ok";
      },
      {
        budgetMs: 10_000,
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
        label: "verifyApiKey",
      },
    );
    assert.equal(result, "ok");
    assert.deepEqual(attempts, [1, 2, 3]);
    assert.deepEqual(sleeps, [250, 500]);
  });

  it("retryWhileTenantBindingPending does not retry non-pending errors and gives up past budget", async () => {
    let calls = 0;
    await assert.rejects(
      () => retryWhileTenantBindingPending(async () => {
        calls++;
        throw new ApiError(401, "unauthorized", "bad key");
      }),
      (err: unknown) => err instanceof ApiError && err.status === 401 && err.code === "unauthorized",
    );
    assert.equal(calls, 1);

    let clock = 0;
    const sleeps: number[] = [];
    await assert.rejects(
      () => retryWhileTenantBindingPending(
        async () => { throw tenantBindingPendingError(); },
        {
          budgetMs: 2_000,
          now: () => clock,
          sleep: async (ms) => {
            sleeps.push(ms);
            clock += ms;
          },
        },
      ),
      (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === "tenant_binding_pending",
    );
    // 250 + 500 + 1000 = 1750 <= 2000; next 2000 would exceed budget.
    assert.deepEqual(sleeps, [250, 500, 1000]);
  });
});

describe("getTenantStub transfer-window retry proxy", () => {
  it("retries auth and other RPCs with a fresh stub on tenant_binding_pending and abort errors", async () => {
    let getCalls = 0;
    const ns = {
      idFromName: (name: string) => ({ toString: () => `id:${name}` }),
      get: () => {
        const instance = ++getCalls;
        return {
          verifyApiKey: async (hash: string) => {
            if (instance === 1) throw tenantBindingPendingError();
            if (instance === 2) throw new Error("tenant_binding_pending: tenant object reset to pick up the newest Worker version");
            return { tenantId: "ten_1", keyId: "key_1", scopes: ["*"], hash, instance };
          },
          getProfile: async () => {
            throw new ApiError(404, "tenant_not_found", "missing");
          },
        };
      },
    } as unknown as Env["TENANT_DO"];

    const stub = getTenantStub({ TENANT_DO: ns }, "ten_1");
    // Proxy must not look like a Promise/thenable when returned from an async function.
    assert.equal((stub as unknown as { then?: unknown }).then, undefined);
    const verified = await stub.verifyApiKey("h_123");
    assert.deepEqual(verified, { tenantId: "ten_1", keyId: "key_1", scopes: ["*"], hash: "h_123", instance: 3 });
    assert.equal(getCalls, 3, "fetched a fresh stub on each retry");

    // Non-pending errors do not retry and do not call get() again.
    await assert.rejects(
      () => stub.getProfile(),
      (err: unknown) => err instanceof ApiError && err.code === "tenant_not_found",
    );
    assert.equal(getCalls, 3);
  });

  it("getRawTenantStub does not retry, and missing TENANT_DO throws 503 tenant_binding_pending", async () => {
    assert.throws(
      () => getTenantStub({ TENANT_DO: undefined as unknown as Env["TENANT_DO"] }, "ten_1"),
      (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === "tenant_binding_pending",
    );
    let getCalls = 0;
    const ns = {
      idFromName: (name: string) => name,
      get: () => {
        getCalls++;
        return {
          verifyApiKey: async () => { throw tenantBindingPendingError(); },
        };
      },
    } as unknown as Env["TENANT_DO"];
    await assert.rejects(
      () => getRawTenantStub({ TENANT_DO: ns }, "ten_1").verifyApiKey("h"),
      (err: unknown) => err instanceof ApiError && err.code === "tenant_binding_pending",
    );
    assert.equal(getCalls, 1);
  });
});

describe("TenantDO methods refuse with tenant_binding_pending when TENANT_DO is absent", () => {
  function fakeTenant(dueTimer = false) {
    const aborts: string[] = [];
    const waited: Promise<unknown>[] = [];
    const rows = dueTimer ? [{ namespace: "oai.automation", id: "auto_1", due_at: 1 }] : [];
    const t = {
      ctx: {
        id: { toString: () => "id" },
        abort: (r?: unknown) => { aborts.push(String(r)); },
        waitUntil: (p: Promise<unknown>) => { waited.push(p); },
        storage: {
          sql: {
            exec: (sql: string) => ({
              toArray: () => {
                if (sql.includes("FROM tenant_profile")) {
                  return [{
                    tenant_id: "ten_1", name: "Test", tier: "pro", balance_usd: 10, monthly_cap_usd: 100,
                    concurrency_limit: 5, rate_limit_rpm: 60, created_at: 1,
                  }];
                }
                if (sql.includes("FROM compat_timers")) return rows;
                return [];
              },
              one: () => ({ due: null }),
            }),
          },
        },
      },
      env: { TENANT_DO: undefined } as unknown as Env,
      bindingPending: {},
      schemaReady: true,
      channelMutation: Promise.resolve(),
    } as unknown as Tenant;
    return { t, aborts, waited };
  }

  it("createRoutedChannel, deleteRoutedChannel, createScanLoginAccount and fireCompatTimers refuse and reset", async () => {
    {
      const { t, waited } = fakeTenant();
      await assert.rejects(
        () => createRoutedChannel(t, { id: "ch_0123456789abcdef0123", kind: "webhook", name: "x" }),
        (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === "tenant_binding_pending",
      );
      assert.equal(waited.length, 1);
    }
    {
      const { t, waited } = fakeTenant();
      await assert.rejects(
        () => deleteRoutedChannel(t, "ch_0123456789abcdef0123"),
        (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === "tenant_binding_pending",
      );
      assert.equal(waited.length, 1);
    }
    {
      const { t, waited } = fakeTenant();
      await assert.rejects(
        () => createScanLoginAccount(t, `tnt_scan_${"a".repeat(32)}`),
        (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === "tenant_binding_pending",
      );
      assert.equal(waited.length, 1);
    }
    {
      const { t, waited } = fakeTenant(true);
      await assert.rejects(
        () => fireCompatTimers(t),
        (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === "tenant_binding_pending",
      );
      assert.equal(waited.length, 1);
    }
  });
});

describe("TenantDO and SignupGuardDO isolateFirst activation analytics", () => {
  it("records tenant_do_activation with isolateFirst true on the first object and false after", () => {
    resetIsolateFirstForTest();
    const points: Array<{ blobs?: unknown[] }> = [];
    const env = {
      ANALYTICS: { writeDataPoint: (p: { blobs?: unknown[] }) => { points.push(p); } },
    } as unknown as Env;
    const state = {
      storage: {
        sql: { exec: () => ({ toArray: () => [], one: () => ({}) }) },
        getAlarm: async () => null,
        setAlarm: async () => {},
        deleteAlarm: async () => {},
      },
      waitUntil: () => {},
    } as unknown as DurableObjectState;

    new TenantDO(state, env);
    new SignupGuardDO(state, env);
    new TenantDO(state, env);

    assert.equal(points.length, 3);
    assert.equal(points[0]!.blobs?.[0], "tenant_do_activation");
    assert.equal(points[0]!.blobs?.[2], "tenant");
    assert.equal(points[0]!.blobs?.[16], "true");
    assert.equal(points[0]!.blobs?.[17], "true");

    assert.equal(points[1]!.blobs?.[0], "tenant_do_activation");
    assert.equal(points[1]!.blobs?.[2], "signup_guard");
    assert.equal(points[1]!.blobs?.[16], "false");
    assert.equal(points[1]!.blobs?.[17], "true");

    assert.equal(points[2]!.blobs?.[2], "tenant");
    assert.equal(points[2]!.blobs?.[16], "false");
  });
});
