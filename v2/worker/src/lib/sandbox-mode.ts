/**
 * Sandbox execution mode (`sandbox.mode` on the API, `AgentConfig.sandboxMode` stored):
 * - `"dedicated"` (default, stored as absent): 1 VM per agent/branch, existing behavior unchanged.
 * - `"pooled"` (opt-in): N agents of the same tenant share M << N pooled VMs in isolated per-slot
 *   UID/directory sandboxes (docs/design/vm-pool.md).
 */
import { ApiError } from "../types.ts";
import type { VmSize } from "./vm-size.ts";

export const SANDBOX_MODES = ["dedicated", "pooled"] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

/** Default concurrent slot capacity per pooled VM size (derived from vCPU and memory). */
export const POOL_SLOTS_BY_SIZE: Record<VmSize, number> = {
  "standard-1": 2,
  "standard-2": 4,
  "standard-3": 8,
  "standard-4": 10,
};

/** Hard ceiling enforced by both allocator and daemon (UIDs 2000..2063). */
export const POOL_MAX_SLOTS_HARD_CAP = 64;

/** Default idle timeout (seconds) for pooled VMs when no explicit `sandbox.idleTimeoutSeconds` is set. */
export const POOL_DEFAULT_IDLE_TIMEOUT_S = 60;

export function isSandboxMode(v: unknown): v is SandboxMode {
  return typeof v === "string" && (SANDBOX_MODES as readonly string[]).includes(v);
}

/**
 * Validates `sandbox.mode` on an agent upsert: `"dedicated"` (or null/absent) returns `null` so default agents store
 * nothing and behave identically; `"pooled"` returns `"pooled"`; anything else is `400 invalid_sandbox_mode`.
 */
export function normalizeSandboxMode(raw: unknown, field = "sandbox.mode"): SandboxMode | null {
  if (raw === null || raw === undefined) return null;
  if (!isSandboxMode(raw)) {
    throw new ApiError(400, "invalid_sandbox_mode", `\`${field}\` must be one of ${SANDBOX_MODES.join(", ")}, or null for the default`);
  }
  return raw === "dedicated" ? null : raw;
}

/** Maximum concurrent slots per pooled VM of `size`. */
export function poolMaxSlotsForSize(size: VmSize, override?: number): number {
  const raw = override !== undefined && Number.isFinite(override) && override >= 1
    ? Math.floor(override)
    : POOL_SLOTS_BY_SIZE[size];
  return Math.max(1, Math.min(POOL_MAX_SLOTS_HARD_CAP, raw));
}

/**
 * Tenant-scoped CamelfsLineageDO key for a tenant's VM pool.
 * Uses the reserved `pool:` prefix so it can never collide with repository lineages (`lin_*`), and encodes
 * cleanly inside `encodeVmId` (`vm_<base64url(pool:<tenantId>)>_<rand>`).
 */
export function poolLineageId(tenantId: string): string {
  const trimmed = tenantId.trim();
  if (!trimmed) throw new ApiError(400, "invalid_request", "tenantId is required for pooled sandbox");
  return `pool:${trimmed}`;
}
