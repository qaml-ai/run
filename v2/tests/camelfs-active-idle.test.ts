import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, it } from "node:test";

/**
 * A VM that ran a command idles CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S (300 s) for accounts no VM quota counts, and the short
 * timeout for new and unfunded accounts, whose idle VM time counts toward their daily VM minutes (2026-12-04 decision).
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

const { activeIdleTimeoutFor } = await import("../worker/src/camelfs/lineage-do.ts");

describe("camelFS active idle timeout", () => {
  it("is 300 s for an account whose VM time no quota counts", () => {
    assert.equal(activeIdleTimeoutFor({}, 60, { vmTimeCounted: false }), 300);
  });
  it("stays at the requested timeout for a new or unfunded account", () => {
    assert.equal(activeIdleTimeoutFor({}, 60, { vmTimeCounted: true }), 60);
  });
  it("stays short when the TenantDO is older than the field (deferred updates) or the admission failed", () => {
    assert.equal(activeIdleTimeoutFor({}, 60, undefined), 60);
    assert.equal(activeIdleTimeoutFor({}, 60, {}), 60);
  });
  it("follows CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S, never below the request and at most 540 s (the lease and orphan alarm)", () => {
    assert.equal(activeIdleTimeoutFor({ CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S: "120" }, 60, { vmTimeCounted: false }), 120);
    assert.equal(activeIdleTimeoutFor({ CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S: "30" }, 60, { vmTimeCounted: false }), 60);
    assert.equal(activeIdleTimeoutFor({ CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S: "3600" }, 60, { vmTimeCounted: false }), 540);
    assert.equal(activeIdleTimeoutFor({ CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S: "x" }, 60, { vmTimeCounted: false }), 300);
  });
});
