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
const { clampVmIdleTimeoutS, maxVmIdleTimeoutS, normalizeVmIdleTimeout, vmIdleUsdPerSecond, VM_IDLE_PERIOD_BUDGET_USD } = await import(
  "../worker/src/lib/vm-idle.ts"
);
const { metadataIdleTimeout } = await import("../worker/src/compat/anthropic/workspace.ts");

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

  it("takes the agent's own window for every account, clamped to its size's bounds and never below the request", () => {
    const std2 = { size: "standard-2" as const };
    assert.equal(activeIdleTimeoutFor({}, 60, { vmTimeCounted: false }, { ...std2, agentS: 540 }), 540);
    // A new or unfunded account may ask too: its idle seconds count toward its daily VM minutes.
    assert.equal(activeIdleTimeoutFor({}, 60, { vmTimeCounted: true }, { ...std2, agentS: 420 }), 420);
    assert.equal(activeIdleTimeoutFor({}, 60, undefined, { ...std2, agentS: 420 }), 420);
    // Shorter than the funded default is honoured (cheaper), never below the request's base timeout.
    assert.equal(activeIdleTimeoutFor({}, 60, { vmTimeCounted: false }, { ...std2, agentS: 90 }), 90);
    assert.equal(activeIdleTimeoutFor({}, 120, { vmTimeCounted: false }, { ...std2, agentS: 90 }), 120);
    // Clamped at boot again: a size whose idle second costs more idles less.
    assert.equal(activeIdleTimeoutFor({}, 60, { vmTimeCounted: false }, { size: "standard-4", agentS: 540 }), 318);
    assert.equal(activeIdleTimeoutFor({}, 60, { vmTimeCounted: false }, { ...std2, agentS: 99_999 }), 540);
    // No setting: the account's default, as before.
    assert.equal(activeIdleTimeoutFor({}, 60, { vmTimeCounted: false }, std2), 300);
    assert.equal(activeIdleTimeoutFor({}, 60, { vmTimeCounted: true }, std2), 60);
  });
});

describe("the idle window's bounds (lib/vm-idle.ts)", () => {
  it("prices an idle second at provisioned memory and disk only (Cloudflare bills vCPU on active use)", () => {
    assert.equal(vmIdleUsdPerSecond("standard-1"), 0.00001056);
    assert.equal(vmIdleUsdPerSecond("standard-2"), 0.00001584);
    assert.equal(vmIdleUsdPerSecond("standard-3"), 0.00002112);
    assert.equal(vmIdleUsdPerSecond("standard-4"), 0.0000314);
  });
  it("caps a window at a cent per idle period and at 540 s (the ref lease and the container's orphan guard)", () => {
    assert.equal(maxVmIdleTimeoutS("standard-1"), 540);
    assert.equal(maxVmIdleTimeoutS("standard-2"), 540);
    assert.equal(maxVmIdleTimeoutS("standard-3"), 473);
    assert.equal(maxVmIdleTimeoutS("standard-4"), 318);
    for (const size of ["standard-1", "standard-2", "standard-3", "standard-4"] as const) {
      assert.ok(maxVmIdleTimeoutS(size) * vmIdleUsdPerSecond(size) <= VM_IDLE_PERIOD_BUDGET_USD, size);
    }
  });
  it("validates an upsert's value and clamps a stored one", () => {
    assert.equal(normalizeVmIdleTimeout(null, "standard-2"), null);
    assert.equal(normalizeVmIdleTimeout(undefined, "standard-2"), null);
    assert.equal(normalizeVmIdleTimeout(60, "standard-2"), 60);
    assert.equal(normalizeVmIdleTimeout(540, "standard-2"), 540);
    for (const bad of [59, 541, 1.5, "300", Number.NaN]) assert.throws(() => normalizeVmIdleTimeout(bad, "standard-2"), /invalid|60 to 540/);
    assert.throws(() => normalizeVmIdleTimeout(400, "standard-4"), /60 to 318 at standard-4/);
    assert.equal(clampVmIdleTimeoutS(10, "standard-2"), 60);
    assert.equal(clampVmIdleTimeoutS(400, "standard-4"), 318);
  });
  it("reads the Managed Agents facade's camelrun.idle_timeout_seconds metadata", () => {
    assert.equal(metadataIdleTimeout({}, "environment"), undefined);
    assert.equal(metadataIdleTimeout(null, "session"), undefined);
    assert.equal(metadataIdleTimeout({ "camelrun.idle_timeout_seconds": "540" }, "session"), 540);
    assert.equal(metadataIdleTimeout({ "camelrun.idle_timeout_seconds": 300 }, "environment"), 300);
    assert.throws(() => metadataIdleTimeout({ "camelrun.idle_timeout_seconds": "5m" }, "session"), /whole number of seconds/);
    assert.throws(() => metadataIdleTimeout({ "camelrun.idle_timeout_seconds": "0" }, "environment"), /whole number of seconds/);
  });
});
