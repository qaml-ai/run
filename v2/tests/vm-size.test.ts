import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertSandboxPolicyConfirmed, sandboxPolicyKey, sandboxPolicyKeys } from "../worker/src/lib/sandbox-policy.ts";
import { normalizeVmSize, VM_SIZE_INSTANCES, vmSizeKey, vmSizesSupported, vmStartInstance } from "../worker/src/lib/vm-size.ts";
import { ApiError } from "../worker/src/types.ts";

/**
 * Workspace VM sizes (`AgentConfig.vmSize`, OpenAI `environment.container_size`): each size is a Cloudflare custom
 * instance passed to `ctx.container.start({ instance })`, and a sandbox policy every hop confirms, so a VM is never
 * started at another size than the one asked for.
 */

describe("normalizeVmSize", () => {
  it("takes small, medium and large, and null for the deployment's instance type", () => {
    assert.equal(normalizeVmSize("small"), "small");
    assert.equal(normalizeVmSize("medium"), "medium");
    assert.equal(normalizeVmSize("large"), "large");
    assert.equal(normalizeVmSize(null), null);
    assert.equal(normalizeVmSize(undefined), null);
  });
  it("refuses anything else with a 400 naming the field", () => {
    for (const bad of ["xlarge", "standard-1", "", 2, { vcpu: 1 }]) {
      assert.throws(() => normalizeVmSize(bad), (err: unknown) => err instanceof ApiError && err.status === 400 && /vmSize/.test(err.message));
    }
  });
});

describe("the sizes as Cloudflare custom instances", () => {
  it("match OpenAI's vCPU and memory for small and medium; large is capped at Cloudflare's 12 GiB", () => {
    assert.deepEqual(VM_SIZE_INSTANCES, {
      small: { vcpu: 1, memoryMib: 1024, diskMb: 8000 },
      medium: { vcpu: 2, memoryMib: 4096, diskMb: 8000 },
      large: { vcpu: 4, memoryMib: 12288, diskMb: 20000 },
    });
  });
  it("start a sized VM at its custom instance and any other at the deployment's named type", () => {
    assert.deepEqual(vmStartInstance("large", "standard-1"), { instance: { vcpu: 4, memoryMib: 12288, diskMb: 20000 }, label: "vm-size:large" });
    assert.deepEqual(vmStartInstance(null, "standard-2"), { instance: "standard-2", label: "standard-2" });
    assert.deepEqual(vmStartInstance(null, undefined), { instance: "standard-1", label: "standard-1" });
    // A copy: start() cannot change the table.
    const { instance } = vmStartInstance("small", undefined);
    assert.notEqual(instance, VM_SIZE_INSTANCES.small);
  });
  it("apply only on Cloudflare Containers with CAMELFS_VM_SIZES=on", () => {
    const ns = {} as never;
    assert.equal(vmSizesSupported({ CAMELFS_VM_SIZES: "on", CAMELFS_CONTAINER_DO: ns }), true);
    assert.equal(vmSizesSupported({ CAMELFS_CONTAINER_DO: ns }), false);
    assert.equal(vmSizesSupported({ CAMELFS_VM_SIZES: "on" }), false);
    assert.equal(vmSizesSupported({ CAMELFS_VM_SIZES: "on", CAMELFS_CONTAINER_DO: ns, CAMELFS_CONTAINER_URL: "http://127.0.0.1:1" }), false);
  });
});

describe("the size is part of the confirmed sandbox policy", () => {
  const unconfirmed = (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === "sandbox_policy_unconfirmed";
  it("refuses a VM that echoes no size, or another one", () => {
    const keys = sandboxPolicyKeys(null, null, null, vmSizeKey("large"));
    assertSandboxPolicyConfirmed("x", keys, { networkKey: "", accessKey: "", sizeKey: "large" });
    // Code from before sizes echoes nothing: it would have started the deployment's instance type.
    assert.throws(() => assertSandboxPolicyConfirmed("x", keys, { networkKey: "", accessKey: "" }), unconfirmed);
    assert.throws(() => assertSandboxPolicyConfirmed("x", keys, { networkKey: "", accessKey: "", sizeKey: "small" }), unconfirmed);
    // A sized VM where none was asked is refused too; an unsized one from before sizes confirms an unsized expectation.
    assert.throws(() => assertSandboxPolicyConfirmed("x", sandboxPolicyKeys(null, null), { sizeKey: "medium" }), unconfirmed);
    assertSandboxPolicyConfirmed("x", sandboxPolicyKeys(null, null), {});
    assert.throws(() => assertSandboxPolicyConfirmed("x", keys, undefined), (err: unknown) => unconfirmed(err) && /size 'large'/.test((err as Error).message));
  });
  it("keys a cached VM session by its size, and leaves unsized keys as they were", () => {
    assert.equal(sandboxPolicyKey(sandboxPolicyKeys(null, null)), "");
    assert.equal(sandboxPolicyKey(sandboxPolicyKeys(null, null, "env-a")), "||env-a");
    assert.notEqual(sandboxPolicyKey(sandboxPolicyKeys(null, null, null, "small")), sandboxPolicyKey(sandboxPolicyKeys(null, null, null, "large")));
    assert.notEqual(sandboxPolicyKey(sandboxPolicyKeys(null, null, "env-a", "small")), sandboxPolicyKey(sandboxPolicyKeys(null, null, "env-a")));
    assert.equal(sandboxPolicyKey(sandboxPolicyKeys(null, null, null, "medium")), "|||medium");
  });
});
