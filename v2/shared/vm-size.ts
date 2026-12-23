/** Workspace VM sizes and prices shared by the Worker and console (V2-L91). */
export const VM_SIZES = ["standard-1", "standard-2", "standard-3", "standard-4"] as const;
export type NamedVmSize = (typeof VM_SIZES)[number];
export interface CustomVmSize {
  vcpu: number;
  memoryMib: number;
  diskMb: number;
}
export type VmSize = NamedVmSize | CustomVmSize;

// durable_object scheduling, https://developers.cloudflare.com/containers/platform/limits/
export const CUSTOM_VM_LIMITS = {
  vcpu: { minimum: 0.0625, maximum: 8 },
  memoryMib: { minimum: 256, maximum: 24576 },
  diskMb: { minimum: 2000, maximum: 40000 },
} as const;

/** The size VMs start at when an agent names none, unless the deployment's `CAMELFS_CONTAINER_INSTANCE` says otherwise. */
export const DEFAULT_VM_SIZE: NamedVmSize = "standard-2";

export interface VmInstanceSpec {
  /** Provisioned vCPU. */
  vcpu: number;
  memoryGib: number;
  diskGb: number;
}

/** Cloudflare's named instance types (developers.cloudflare.com/containers/platform/limits, updated 2026-12-21). */
export const VM_SIZE_SPECS: Record<NamedVmSize, VmInstanceSpec> = {
  "standard-1": { vcpu: 0.5, memoryGib: 4, diskGb: 8 },
  "standard-2": { vcpu: 1, memoryGib: 6, diskGb: 12 },
  "standard-3": { vcpu: 2, memoryGib: 8, diskGb: 16 },
  "standard-4": { vcpu: 4, memoryGib: 12, diskGb: 20 },
};

/** Cloudflare uses binary MiB for RAM and decimal MB for disk. */
export function vmInstanceSpec(size: VmSize): VmInstanceSpec {
  if (typeof size === "string") return VM_SIZE_SPECS[size];
  return { vcpu: size.vcpu, memoryGib: size.memoryMib / 1024, diskGb: size.diskMb / 1000 };
}

export function isCustomVmResource(field: keyof CustomVmSize, n: number): boolean {
  const { minimum, maximum } = CUSTOM_VM_LIMITS[field];
  return Number.isFinite(n) && n >= minimum && n <= maximum && (field === "vcpu" || Number.isInteger(n));
}

export function isVmSize(value: unknown): value is VmSize {
  if (typeof value === "string") return (VM_SIZES as readonly string[]).includes(value);
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3) return false;
  for (const field of ["vcpu", "memoryMib", "diskMb"] as const) {
    if (!Object.hasOwn(value, field)) return false;
    if (!isCustomVmResource(field, (value as CustomVmSize)[field])) return false;
  }
  return true;
}

/** Stable across JSON field order, for policy confirmation, VM reuse and usage breakdowns. */
export function vmSizeKey(size: VmSize | null | undefined): string {
  if (!size || typeof size === "string") return size ?? "";
  return `custom:${size.vcpu}:${size.memoryMib}:${size.diskMb}`;
}

/**
 * Cloudflare Containers' published rates on the Workers Paid plan (developers.cloudflare.com/containers/platform/pricing,
 * page modified 2026-11-13), USD:
 * - vCPU $0.000020 per vCPU-second, billed on **active** use;
 * - memory $0.0000025 per GiB-second, billed on provisioned memory;
 * - disk $0.00000007 per GB-second, billed on provisioned disk;
 * - no per-container or per-instance fee.
 * The monthly included amounts (375 vCPU-minutes, 25 GiB-hours, 200 GB-hours) are camelRun's account's, not passed on.
 */
export const CF_CONTAINER_RATES = {
  vcpuSecondUsd: 0.00002,
  memoryGibSecondUsd: 0.0000025,
  diskGbSecondUsd: 0.00000007,
  pricingPageDate: "2026-11-13",
} as const;

/**
 * VM time for one second at `size`, USD: Cloudflare's cost with no margin,
 *
 *   vcpu × $0.000020 + memoryGib × $0.0000025 + diskGb × $0.00000007
 *
 * CPU is priced at the **provisioned** vCPU. Cloudflare bills vCPU only while it is in use, and camelRun sees a
 * command's wall time, not its CPU time, so this rate is an upper bound on Cloudflare's cost for that second (a command
 * that waits on the network costs Cloudflare less). Rounded to 12 decimals to drop float noise: standard-1 is
 * $0.00002056, standard-2 $0.00003584, standard-3 $0.00006112, standard-4 $0.0001114.
 */
export function vmUsdPerSecond(size: VmSize): number {
  const spec = vmInstanceSpec(size);
  const r = CF_CONTAINER_RATES;
  return Number((spec.vcpu * r.vcpuSecondUsd + spec.memoryGib * r.memoryGibSecondUsd + spec.diskGb * r.diskGbSecondUsd).toFixed(12));
}

export const VM_IDLE_TIMEOUT_MIN_S = 60;
export const VM_IDLE_TIMEOUT_HARD_MAX_S = 540;
export const VM_IDLE_PERIOD_BUDGET_USD = 0.01;

/**
 * What one idle second of a VM at `size` costs Cloudflare (and so camelRun), USD: provisioned memory and disk; no
 * vCPU, which Cloudflare bills on active use only. standard-1 $0.00001056, standard-2 $0.00001584, standard-3
 * $0.00002112, standard-4 $0.0000314.
 */
export function vmIdleUsdPerSecond(size: VmSize): number {
  const spec = vmInstanceSpec(size);
  const r = CF_CONTAINER_RATES;
  return Number((spec.memoryGib * r.memoryGibSecondUsd + spec.diskGb * r.diskGbSecondUsd).toFixed(12));
}

/** The longest idle window a VM at `size` may have: the cost budget per idle period, within the lease bound. */
export function maxVmIdleTimeoutS(size: VmSize): number {
  return Math.min(VM_IDLE_TIMEOUT_HARD_MAX_S, Math.floor(VM_IDLE_PERIOD_BUDGET_USD / vmIdleUsdPerSecond(size)));
}
