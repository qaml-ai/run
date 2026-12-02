/**
 * An agent's workspace VM size (`AgentConfig.vmSize`): the CPU, memory and disk its Cloudflare container starts with
 * (`ctx.container.start({ instance })`, the `durable_object` scheduling policy's per-start size). Absent: the
 * deployment's `CAMELFS_CONTAINER_INSTANCE` (`standard-1`: 1/2 vCPU, 4 GiB, 8 GB).
 *
 * The tiers are OpenAI's hosted-sandbox sizes (`environment.container_size`), as Cloudflare custom instance types:
 *
 * | size     | OpenAI            | camelRun (Cloudflare custom instance)  |
 * | -------- | ----------------- | -------------------------------------- |
 * | `small`  | 1 vCPU, 1 GB      | 1 vCPU, 1 GiB, 8 GB disk               |
 * | `medium` | 2 vCPU, 4 GB      | 2 vCPU, 4 GiB, 8 GB disk               |
 * | `large`  | 4 vCPU, 16 GB     | 4 vCPU, 12 GiB, 20 GB disk             |
 *
 * `large` has 12 GiB, not 16: Cloudflare's per-instance maximum (4 vCPU, 12 GiB, 20 GB) unless the account's limits are
 * raised. Disk is at least `standard-1`'s 8 GB, so an environment snapshot (taken on the deployment's instance) fits.
 *
 * A size is a sandbox policy (lib/sandbox-policy.ts): the lineage DO and the container DO echo the size they applied,
 * and a VM that cannot confirm it is refused, never booted at another size. A deployment applies sizes only with
 * `CAMELFS_VM_SIZES=on` (Cloudflare Containers); elsewhere a size is `501 vm_size_unsupported`.
 */
import { ApiError, type Env } from "../types.ts";

export const VM_SIZES = ["small", "medium", "large"] as const;
export type VmSize = (typeof VM_SIZES)[number];

export interface VmInstance {
  vcpu: number;
  memoryMib: number;
  diskMb: number;
}

export const VM_SIZE_INSTANCES: Record<VmSize, VmInstance> = {
  small: { vcpu: 1, memoryMib: 1024, diskMb: 8000 },
  medium: { vcpu: 2, memoryMib: 4096, diskMb: 8000 },
  large: { vcpu: 4, memoryMib: 12288, diskMb: 20000 },
};

export function isVmSize(v: unknown): v is VmSize {
  return typeof v === "string" && (VM_SIZES as readonly string[]).includes(v);
}

/** Validates `vmSize` on an agent upsert: a size, or `null` (the deployment's instance type). */
export function normalizeVmSize(raw: unknown, field = "vmSize"): VmSize | null {
  if (raw === null || raw === undefined) return null;
  if (!isVmSize(raw)) throw new ApiError(400, "invalid_request", `\`${field}\` must be one of ${VM_SIZES.join(", ")}, or null`);
  return raw;
}

/** Whether this deployment starts VMs at a size (`CAMELFS_VM_SIZES=on`, Cloudflare Containers only). */
export function vmSizesSupported(env: Pick<Env, "CAMELFS_VM_SIZES" | "CAMELFS_CONTAINER_URL" | "CAMELFS_CONTAINER_DO">): boolean {
  return env.CAMELFS_VM_SIZES === "on" && !env.CAMELFS_CONTAINER_URL && Boolean(env.CAMELFS_CONTAINER_DO);
}

export function assertVmSizesSupported(env: Pick<Env, "CAMELFS_VM_SIZES" | "CAMELFS_CONTAINER_URL" | "CAMELFS_CONTAINER_DO">): void {
  if (!vmSizesSupported(env)) {
    throw new ApiError(501, "vm_size_unsupported", "This camelRun deployment cannot start a workspace VM at a chosen size (it needs Cloudflare Containers with CAMELFS_VM_SIZES=on)");
  }
}

/** The policy key of a size ("" for none: the deployment's instance type). */
export function vmSizeKey(size: VmSize | null | undefined): string {
  return size ?? "";
}

/**
 * What `ctx.container.start({ instance })` gets: a sized VM's custom instance, else the deployment's named type
 * (`CAMELFS_CONTAINER_INSTANCE`, default `standard-1`). `label` names it in logs.
 */
export function vmStartInstance(size: VmSize | null, deploymentInstance: string | undefined): { instance: string | VmInstance; label: string } {
  if (size) return { instance: { ...VM_SIZE_INSTANCES[size] }, label: `vm-size:${size}` };
  const named = deploymentInstance || "standard-1";
  return { instance: named, label: named };
}
