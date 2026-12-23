/**
 * Sandbox instance types: the size of an agent's workspace VM (`sandbox.instanceType` on the API,
 * `AgentConfig.instanceType` stored), and what VM time costs at each size.
 *
 * A size is a Cloudflare Containers name or an explicit {vcpu, memoryMib, diskMb} (V2-L91), passed to `ctx.container.start({ instance })` when the VM's
 * container starts. Every camelRun container class uses the `durable_object` scheduling policy, under which the
 * instance type is chosen per start (developers.cloudflare.com/containers/platform/limits, 2026-12-21), so one
 * container class and one image serve every size: no class, binding or migration per size.
 *
 * | instance type | vCPU | memory | disk  |
 * | ------------- | ---- | ------ | ----- |
 * | `standard-1`  | 1/2  | 4 GiB  | 8 GB  | (the cheaper option)
 * | `standard-2`  | 1    | 6 GiB  | 12 GB | (the default)
 * | `standard-3`  | 2    | 8 GiB  | 16 GB |
 * | `standard-4`  | 4    | 12 GiB | 20 GB |
 *
 * The workspace's writable layer is on the container's disk, so its room is what the image, `/tmp`, caches and the
 * environment leave free of that disk; a 512 MiB tmpfs only where the disk cannot
 * be an overlay upper layer (camelfsd overlay.go). `lite` (1/16 vCPU, 256 MiB) and `basic` (1/4 vCPU, 1 GiB) are not
 * offered: their memory cannot hold the daemon and a command, nor their disk the image with room to work.
 *
 * The default is the deployment's `CAMELFS_CONTAINER_INSTANCE` (`standard-2` in production, and when unset). An agent
 * that names no size, or names the default, stores none and follows the deployment's default. The lineage DO resolves
 * it when a VM boots and binds the container to it by size key (the VM row's `size_key` always names the size, and an
 * exec reports it as `instanceType`, which is what VM time is billed at), so a VM booted at an earlier default is
 * replaced, never reused as the new one. Another size than the default is a sandbox policy (lib/sandbox-policy.ts):
 * the agent's object, the lineage DO and the container DO confirm it, and a VM that cannot is refused
 * (`503 sandbox_policy_unconfirmed`), never started at another size.
 *
 * A deployment applies other sizes only with `CAMELFS_VM_SIZES=on` (Cloudflare Containers). Elsewhere (a local or
 * self-hosted daemon, one fixed machine) only the default runs, and another size is `501 instance_type_unsupported`.
 * There the default is the size the operator declares in `CAMELFS_CONTAINER_INSTANCE`: the self-host configs declare
 * `standard-1`, the size their container is (`instance_type`); a local daemon override runs on the developer's
 * machine and is reported and billed as that declared size.
 *
 * Price: VM time is billed at Cloudflare's own cost for the size, with no margin (`vmUsdPerSecond`).
 */
import { ApiError, type Env } from "../types.ts";

import { CUSTOM_VM_LIMITS, DEFAULT_VM_SIZE, isVmSize, VM_SIZES, vmSizeKey, type NamedVmSize, type VmSize } from "../../../shared/vm-size.ts";

export * from "../../../shared/vm-size.ts";

export function invalidInstanceType(field: string): ApiError {
  const { vcpu, memoryMib, diskMb } = CUSTOM_VM_LIMITS;
  return new ApiError(400, "invalid_instance_type",
    `\`${field}\` must be one of ${VM_SIZES.join(", ")}, null for the default, or a custom object with ` +
    `vcpu (${vcpu.minimum}–${vcpu.maximum}), memoryMib (integer ${memoryMib.minimum}–${memoryMib.maximum}) ` +
    `and diskMb (integer ${diskMb.minimum}–${diskMb.maximum})`);
}

/** Decode the effective size persisted by the lineage. Pre-size rows have no key. */
export function vmSizeFromKey(key: string | undefined): VmSize | undefined {
  if (!key) return undefined;
  if (isVmSize(key)) return key;
  const [, cpu, memory, disk] = key.split(":");
  const size = { vcpu: Number(cpu), memoryMib: Number(memory), diskMb: Number(disk) };
  if (!isVmSize(size) || vmSizeKey(size) !== key) throw invalidInstanceType("size_key");
  return size;
}

/** The deployment's default size (`CAMELFS_CONTAINER_INSTANCE`, else `standard-2`); another value is a config error. */
export function deploymentVmSize(env: Pick<Env, "CAMELFS_CONTAINER_INSTANCE">): NamedVmSize {
  const v = env.CAMELFS_CONTAINER_INSTANCE || DEFAULT_VM_SIZE;
  if (typeof v !== "string" || !isVmSize(v)) {
    throw new ApiError(500, "instance_type_misconfigured", `CAMELFS_CONTAINER_INSTANCE '${v}' is not one of ${VM_SIZES.join(", ")}`);
  }
  return v;
}

/** The size an agent's VMs run at: its own, else the deployment's. */
export function effectiveVmSize(size: VmSize | null | undefined, env: Pick<Env, "CAMELFS_CONTAINER_INSTANCE">): VmSize {
  return size ?? deploymentVmSize(env);
}

/**
 * Validates `sandbox.instanceType` on an agent upsert: a name, custom resources, or null/absent for the deployment's default.
 * The default itself is stored as null (it needs no policy), and any other size is `501` where sizes are off.
 */
export function normalizeInstanceType(
  raw: unknown,
  env: Pick<Env, "CAMELFS_CONTAINER_INSTANCE"> & SizesEnv,
  field = "sandbox.instanceType",
): VmSize | null {
  if (raw === null || raw === undefined) return null;
  if (!isVmSize(raw)) {
    throw invalidInstanceType(field);
  }
  if (raw === deploymentVmSize(env)) return null;
  assertVmSizesSupported(env);
  return raw;
}

type SizesEnv = Pick<Env, "CAMELFS_VM_SIZES" | "CAMELFS_CONTAINER_URL" | "CAMELFS_CONTAINER_DO" | "CAMELFS_TEST_HOOKS">;

/**
 * Whether this deployment starts VMs at a chosen size (`CAMELFS_VM_SIZES=on`, Cloudflare Containers only). A local
 * daemon override (`CAMELFS_CONTAINER_URL`) is one fixed machine; only the E2E suite (`CAMELFS_TEST_HOOKS=true`) lets
 * it bind and confirm a size, so the policy, VM replacement and per-size billing run end to end without resizing it.
 */
export function vmSizesSupported(env: SizesEnv): boolean {
  if (env.CAMELFS_VM_SIZES !== "on" || !env.CAMELFS_CONTAINER_DO) return false;
  return !env.CAMELFS_CONTAINER_URL || env.CAMELFS_TEST_HOOKS === "true";
}

export function assertVmSizesSupported(env: SizesEnv): void {
  if (!vmSizesSupported(env)) {
    throw new ApiError(
      501,
      "instance_type_unsupported",
      "This camelRun deployment runs every workspace VM at its one instance type (choosing another needs Cloudflare Containers with CAMELFS_VM_SIZES=on)",
    );
  }
}

/** What `ctx.container.start({ instance })` gets: the VM's own size, else the deployment's. */
export function vmStartInstance(size: VmSize | null, env: Pick<Env, "CAMELFS_CONTAINER_INSTANCE">): VmSize {
  return size ?? deploymentVmSize(env);
}
