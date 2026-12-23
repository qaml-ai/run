import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { billedInstanceType } from "../worker/src/pi/camelfs-env.ts";
import { assertSandboxPolicyConfirmed, sandboxPolicyKey, sandboxPolicyKeys } from "../worker/src/lib/sandbox-policy.ts";
import {
  CF_CONTAINER_RATES,
  deploymentVmSize,
  effectiveVmSize,
  normalizeInstanceType,
  VM_SIZE_SPECS,
  VM_SIZES,
  vmSizeFromKey,
  vmSizeKey,
  vmSizesSupported,
  vmStartInstance,
  vmUsdPerSecond,
} from "../worker/src/lib/vm-size.ts";
import { calculatePiCostUsd, calculateVmCostUsd, VM_USD_PER_SECOND } from "../worker/src/pi/models.ts";
import { containerSizeInstanceType } from "../worker/src/compat/openai/mapping.ts";
import { ApiError } from "../worker/src/types.ts";

/**
 * Sandbox instance types (`sandbox.instanceType`, OpenAI `environment.container_size`): a Cloudflare named instance
 * type passed to `ctx.container.start({ instance })`, part of the sandbox policy every hop confirms, and VM time billed
 * at exactly Cloudflare's cost for the size.
 */

const SIZES_ON = { CAMELFS_VM_SIZES: "on", CAMELFS_CONTAINER_DO: {} as never };

describe("the instance types", () => {
  it("are Cloudflare's standard-1 to standard-4 (limits page, 2026-11-30)", () => {
    assert.deepEqual(VM_SIZES, ["standard-1", "standard-2", "standard-3", "standard-4"]);
    assert.deepEqual(VM_SIZE_SPECS, {
      "standard-1": { vcpu: 0.5, memoryGib: 4, diskGb: 8 },
      "standard-2": { vcpu: 1, memoryGib: 6, diskGb: 12 },
      "standard-3": { vcpu: 2, memoryGib: 8, diskGb: 16 },
      "standard-4": { vcpu: 4, memoryGib: 12, diskGb: 20 },
    });
  });
  it("default to the deployment's CAMELFS_CONTAINER_INSTANCE, standard-2 when unset, and refuse an unknown one", () => {
    assert.equal(deploymentVmSize({}), "standard-2");
    assert.equal(deploymentVmSize({ CAMELFS_CONTAINER_INSTANCE: "standard-1" }), "standard-1");
    assert.throws(() => deploymentVmSize({ CAMELFS_CONTAINER_INSTANCE: "basic" }), (err: unknown) => err instanceof ApiError && err.code === "instance_type_misconfigured");
    assert.equal(effectiveVmSize(null, {}), "standard-2");
    assert.equal(effectiveVmSize("standard-3", {}), "standard-3");
  });
  it("start a VM at its own type, else the deployment's", () => {
    assert.equal(vmStartInstance("standard-4", { CAMELFS_CONTAINER_INSTANCE: "standard-1" }), "standard-4");
    assert.equal(vmStartInstance(null, { CAMELFS_CONTAINER_INSTANCE: "standard-2" }), "standard-2");
    assert.equal(vmStartInstance(null, {}), "standard-2");
  });
  it("apply only on Cloudflare Containers with CAMELFS_VM_SIZES=on", () => {
    const ns = {} as never;
    assert.equal(vmSizesSupported({ CAMELFS_VM_SIZES: "on", CAMELFS_CONTAINER_DO: ns }), true);
    assert.equal(vmSizesSupported({ CAMELFS_CONTAINER_DO: ns }), false);
    assert.equal(vmSizesSupported({ CAMELFS_VM_SIZES: "on" }), false);
    assert.equal(vmSizesSupported({ CAMELFS_VM_SIZES: "on", CAMELFS_CONTAINER_DO: ns, CAMELFS_CONTAINER_URL: "http://127.0.0.1:1" }), false);
  });
});

describe("custom Cloudflare instance types (V2-L91)", () => {
  const min = { vcpu: 0.0625, memoryMib: 256, diskMb: 2000 };
  const max = { vcpu: 8, memoryMib: 24576, diskMb: 40000 };

  it("accepts the full per-resource ranges and passes the exact Cloudflare units at start", () => {
    for (const size of [min, max, { vcpu: 4.5, memoryMib: 12289, diskMb: 20001 }]) {
      const stored = normalizeInstanceType(size, SIZES_ON);
      assert.deepEqual(stored, size);
      assert.deepEqual(vmStartInstance(stored, {}), size);
      assert.deepEqual(vmSizeFromKey(vmSizeKey(size)), size);
      assert.deepEqual(billedInstanceType({ instanceType: size }, null, {} as never), size);
    }
    assert.throws(() => normalizeInstanceType(max, {}), (err: unknown) => err instanceof ApiError && err.status === 501);
  });

  it("rejects missing, malformed, non-finite, out-of-range and extra fields", () => {
    for (const bad of [
      { ...min, vcpu: 0.0624 }, { ...max, vcpu: 8.01 }, { ...min, vcpu: "1" }, { ...min, vcpu: NaN },
      { ...min, vcpu: Infinity }, { ...min, memoryMib: 255 }, { ...max, memoryMib: 24577 },
      { ...max, memoryMib: 512.5 }, { ...min, diskMb: 1999 }, { ...max, diskMb: 40001 },
      { ...max, diskMb: 2000.5 }, { ...max, diskMb: null }, { ...max, diskGb: 40 },
      { vcpu: 1, memoryMib: 512 }, { vcpu: 8, memory_mib: 24576, disk_mb: 40000 }, [max], vmSizeKey(max),
    ]) {
      assert.throws(() => normalizeInstanceType(bad, SIZES_ON), (err: unknown) =>
        err instanceof ApiError && err.status === 400 && err.code === "invalid_instance_type" && /memoryMib/.test(err.message));
    }
  });

  it("uses a canonical policy and usage key that cannot alias a different size", () => {
    const key = "custom:8:24576:40000";
    assert.equal(vmSizeKey({ diskMb: 40000, memoryMib: 24576, vcpu: 8 }), key);
    assert.deepEqual(vmSizeFromKey(key), max);
    assert.equal(vmSizeFromKey("standard-4"), "standard-4");
    assert.equal(vmSizeFromKey(""), undefined);
    assert.throws(() => vmSizeFromKey("custom:9:24576:40000"), /size_key/);
    const policy = sandboxPolicyKeys(null, null, null, key);
    for (const size of [{ ...max, vcpu: 7 }, { ...max, memoryMib: 24575 }, { ...max, diskMb: 39999 }]) {
      assert.throws(() => assertSandboxPolicyConfirmed("VM", policy, { sizeKey: vmSizeKey(size) }), /instance type/);
    }
  });

  it("charges custom CPU, binary RAM and decimal disk at the existing rates", () => {
    assert.equal(vmUsdPerSecond(max), 0.0002228);
    assert.equal(vmUsdPerSecond(min), 0.000002015);
    assert.equal(vmUsdPerSecond({ vcpu: 1.5, memoryMib: 1536, diskMb: 2500 }), 0.000033925);
    assert.equal(calculateVmCostUsd(3_600_000, max), 0.80208);
    assert.equal(vmUsdPerSecond({ vcpu: 4, memoryMib: 12288, diskMb: 20000 }), vmUsdPerSecond("standard-4"));
  });
});

describe("normalizeInstanceType", () => {
  it("takes a size, stores the default (standard-2) as none, and null for the default", () => {
    assert.equal(normalizeInstanceType("standard-1", SIZES_ON), "standard-1");
    assert.equal(normalizeInstanceType("standard-4", SIZES_ON), "standard-4");
    assert.equal(normalizeInstanceType("standard-2", SIZES_ON), null);
    // A deployment whose default is standard-1 stores standard-2 as a size of its own.
    assert.equal(normalizeInstanceType("standard-2", { ...SIZES_ON, CAMELFS_CONTAINER_INSTANCE: "standard-1" }), "standard-2");
    assert.equal(normalizeInstanceType(null, SIZES_ON), null);
    assert.equal(normalizeInstanceType(undefined, SIZES_ON), null);
  });
  it("refuses an unknown size with a 400 naming the field", () => {
    for (const bad of ["standard-5", "small", "basic", "", 2, { vcpu: 1 }]) {
      assert.throws(
        () => normalizeInstanceType(bad, SIZES_ON),
        (err: unknown) => err instanceof ApiError && err.status === 400 && err.code === "invalid_instance_type" && /sandbox\.instanceType/.test(err.message),
      );
    }
  });
  it("refuses another size than the default where sizes are off (a self-hosted daemon), never runs the default instead", () => {
    assert.equal(normalizeInstanceType("standard-2", {}), null);
    // The self-host configs declare standard-1, the size their container is: that is their one size.
    assert.equal(normalizeInstanceType("standard-1", { CAMELFS_CONTAINER_INSTANCE: "standard-1" }), null);
    assert.throws(() => normalizeInstanceType("standard-2", { CAMELFS_CONTAINER_INSTANCE: "standard-1" }), (err: unknown) => err instanceof ApiError && err.code === "instance_type_unsupported");
    assert.throws(() => normalizeInstanceType("standard-1", {}), (err: unknown) => err instanceof ApiError && err.code === "instance_type_unsupported");
    assert.throws(() => normalizeInstanceType("standard-3", {}), (err: unknown) => err instanceof ApiError && err.status === 501 && err.code === "instance_type_unsupported");
    assert.throws(
      () => normalizeInstanceType("standard-3", { CAMELFS_VM_SIZES: "on", CAMELFS_CONTAINER_DO: {} as never, CAMELFS_CONTAINER_URL: "http://127.0.0.1:1" }),
      (err: unknown) => err instanceof ApiError && err.code === "instance_type_unsupported",
    );
  });
});

describe("VM time is billed at Cloudflare's cost for the size, with no margin", () => {
  // Cloudflare Containers pricing (2026-11-13): $0.000020 per vCPU-second, $0.0000025 per GiB-second of memory,
  // $0.00000007 per GB-second of disk, no per-container fee. CPU is priced at the provisioned vCPU.
  const formula = (vcpu: number, gib: number, gb: number) => vcpu * 0.00002 + gib * 0.0000025 + gb * 0.00000007;
  it("uses the published rates", () => {
    assert.deepEqual(CF_CONTAINER_RATES, { vcpuSecondUsd: 0.00002, memoryGibSecondUsd: 0.0000025, diskGbSecondUsd: 0.00000007, pricingPageDate: "2026-11-13" });
  });
  it("prices each size per second exactly by the formula", () => {
    const expected = { "standard-1": 0.00002056, "standard-2": 0.00003584, "standard-3": 0.00006112, "standard-4": 0.0001114 };
    for (const size of VM_SIZES) {
      const s = VM_SIZE_SPECS[size];
      assert.equal(vmUsdPerSecond(size), expected[size], size);
      assert.ok(Math.abs(vmUsdPerSecond(size) - formula(s.vcpu, s.memoryGib, s.diskGb)) < 1e-15, size);
    }
  });
  it("bills the default (standard-2) at $0.00003584 per second, down from $0.00005 for the smaller standard-1", () => {
    assert.equal(VM_USD_PER_SECOND, 0.00003584);
    assert.equal(Number((VM_USD_PER_SECOND * 3600).toFixed(6)), 0.129024);
    assert.ok(VM_USD_PER_SECOND < 0.00005);
  });
  it("charges a command's VM time at its size, rounded to the ledger's 8 decimals", () => {
    // 100 seconds at each size.
    assert.equal(calculateVmCostUsd(100_000, "standard-1"), 0.002056);
    assert.equal(calculateVmCostUsd(100_000, "standard-2"), 0.003584);
    assert.equal(calculateVmCostUsd(100_000, "standard-3"), 0.006112);
    assert.equal(calculateVmCostUsd(100_000, "standard-4"), 0.01114);
    // One hour at standard-1 is $0.074016; at standard-4 $0.40104.
    assert.equal(calculateVmCostUsd(3_600_000, "standard-1"), 0.074016);
    assert.equal(calculateVmCostUsd(3_600_000, "standard-4"), 0.40104);
    // 1.5 s at standard-3: 0.00009168.
    assert.equal(calculateVmCostUsd(1_500, "standard-3"), 0.00009168);
    assert.equal(calculateVmCostUsd(0, "standard-4"), 0);
    assert.equal(calculateVmCostUsd(-5, "standard-4"), 0);
    assert.equal(calculateVmCostUsd(Number.NaN, "standard-4"), 0);
  });
  it("prices VM time passed to calculatePiCostUsd at the default size", () => {
    assert.equal(calculatePiCostUsd("mock", 0, 0, 100_000), 0.003584);
  });
});

describe("OpenAI container_size", () => {
  it("maps each tier to the smallest size with at least its vCPU (small never on standard-1's half vCPU); none is the default", () => {
    assert.equal(containerSizeInstanceType("small"), "standard-2");
    assert.equal(containerSizeInstanceType("medium"), "standard-3");
    assert.equal(containerSizeInstanceType("large"), "standard-4");
    assert.equal(containerSizeInstanceType(null), null);
    assert.equal(containerSizeInstanceType(undefined), null);
  });
});

describe("the instance type is part of the confirmed sandbox policy", () => {
  const unconfirmed = (err: unknown) => err instanceof ApiError && err.status === 503 && err.code === "sandbox_policy_unconfirmed";
  it("refuses a VM that echoes no size, or another one", () => {
    const keys = sandboxPolicyKeys(null, null, null, vmSizeKey("standard-4"));
    assertSandboxPolicyConfirmed("x", keys, { networkKey: "", accessKey: "", sizeKey: "standard-4" });
    // Code from before sizes echoes nothing: it would have started the deployment's instance type.
    assert.throws(() => assertSandboxPolicyConfirmed("x", keys, { networkKey: "", accessKey: "" }), unconfirmed);
    assert.throws(() => assertSandboxPolicyConfirmed("x", keys, { networkKey: "", accessKey: "", sizeKey: "standard-2" }), unconfirmed);
    // A sized VM where none was asked is refused too; an unsized one from before sizes confirms an unsized expectation.
    assert.throws(() => assertSandboxPolicyConfirmed("x", sandboxPolicyKeys(null, null), { sizeKey: "standard-3" }), unconfirmed);
    assertSandboxPolicyConfirmed("x", sandboxPolicyKeys(null, null), {});
    assert.throws(
      () => assertSandboxPolicyConfirmed("x", keys, undefined),
      (err: unknown) => unconfirmed(err) && /instance type 'standard-4'/.test((err as Error).message),
    );
  });
  it("keys a cached VM session by its size, and leaves default-size keys as they were", () => {
    assert.equal(vmSizeKey(null), "");
    assert.equal(sandboxPolicyKey(sandboxPolicyKeys(null, null)), "");
    assert.equal(sandboxPolicyKey(sandboxPolicyKeys(null, null, "env-a")), "||env-a");
    assert.equal(sandboxPolicyKey(sandboxPolicyKeys(null, null, "env-a", "")), "||env-a");
    assert.notEqual(
      sandboxPolicyKey(sandboxPolicyKeys(null, null, null, "standard-2")),
      sandboxPolicyKey(sandboxPolicyKeys(null, null, null, "standard-4")),
    );
    assert.equal(sandboxPolicyKey(sandboxPolicyKeys(null, null, null, "standard-3")), "|||standard-3");
  });
});

describe("billedInstanceType", () => {
  const cf = { CAMELFS_BACKEND: "cloudflare", CAMELFS_LINEAGE_DO: {} as never, CAMELFS_BUCKET: {} as never };
  it("bills the size the lineage reports its VM ran at", () => {
    assert.equal(billedInstanceType({ instanceType: "standard-3" }, null, cf as never), "standard-3");
    assert.equal(billedInstanceType({ instanceType: "standard-1" }, "standard-1", cf as never), "standard-1");
  });
  it("bills an external camelfsd (one fixed machine) at the size the deployment declares", () => {
    assert.equal(billedInstanceType({}, null, { CAMELFS_URL: "http://127.0.0.1:1" } as never), "standard-2");
    assert.equal(billedInstanceType({}, null, { CAMELFS_URL: "http://127.0.0.1:1", CAMELFS_CONTAINER_INSTANCE: "standard-1" } as never), "standard-1");
  });
  it("bills a Cloudflare lineage on code from before sizes at the cheapest size, never above the VM's cost", () => {
    assert.equal(billedInstanceType({}, null, cf as never), "standard-1");
  });
});
