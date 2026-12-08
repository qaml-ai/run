/**
 * The workspace VM's idle window: how long a VM stays up after its last command before the lineage reaper syncs and
 * stops it (`sandbox.idleTimeoutSeconds` on the API, `AgentConfig.vmIdleTimeoutS` stored).
 *
 * Without the agent's own setting the deployment decides (camelfs/lineage-do.ts activeIdleTimeoutFor): 60 s
 * (`CAMELFS_VM_IDLE_TIMEOUT_S`) for new and unfunded accounts, 300 s (`CAMELFS_VM_ACTIVE_IDLE_TIMEOUT_S`) for funded,
 * staff and operator accounts.
 *
 * Idle time is camelRun's cost, not the customer's: VM time is billed per command (lib/vm-size.ts), and the seconds a
 * VM waits for its next command are not. Cloudflare bills a container's vCPU only while it is in use and its memory
 * and disk while it runs, so an idle second costs memory and disk only (`vmIdleUsdPerSecond`): $0.00001584 at
 * `standard-2`, $0.00095 a minute. For a new or unfunded account the idle seconds count toward its daily VM minutes
 * (`NEW_TENANT_VM_MINUTES_PER_DAY`), as the rest of its VM time does.
 *
 * Bounds (docs/operations/sandbox.md has the measurements):
 * - At least `VM_IDLE_TIMEOUT_MIN_S` (60): the deployment's short timeout, which a VM is never stopped before (a VM's
 *   idle timeout only grows while it runs). Going lower would save at most $0.00048 per idle period at standard-2.
 * - At most `VM_IDLE_TIMEOUT_HARD_MAX_S` (540): a VM's ref lease is 600 s from its last command and its container's
 *   orphan guard destroys a container nobody addressed for 10 minutes, so a longer window would be cut there anyway.
 * - At most what one idle period costs for `VM_IDLE_PERIOD_BUDGET_USD` ($0.01) at the VM's size: 540 s at standard-1
 *   and standard-2, 473 s at standard-3, 318 s at standard-4. A cent is 1.5 times the mean model cost of a production
 *   run that used a VM (7 days to 2026-12-08: $0.0066), so an idle period never costs more than the run it follows,
 *   and a size that costs more per second idles for less.
 */
import { ApiError } from "../types.ts";
import { CF_CONTAINER_RATES, VM_SIZE_SPECS, type VmSize } from "./vm-size.ts";

export const VM_IDLE_TIMEOUT_MIN_S = 60;
export const VM_IDLE_TIMEOUT_HARD_MAX_S = 540;
export const VM_IDLE_PERIOD_BUDGET_USD = 0.01;

/**
 * What one idle second of a VM at `size` costs Cloudflare (and so camelRun), USD: provisioned memory and disk; no
 * vCPU, which Cloudflare bills on active use only. standard-1 $0.00001056, standard-2 $0.00001584, standard-3
 * $0.00002112, standard-4 $0.0000314.
 */
export function vmIdleUsdPerSecond(size: VmSize): number {
  const spec = VM_SIZE_SPECS[size];
  const r = CF_CONTAINER_RATES;
  return Number((spec.memoryGib * r.memoryGibSecondUsd + spec.diskGb * r.diskGbSecondUsd).toFixed(12));
}

/** The longest idle window a VM at `size` may have: the cost budget per idle period, within the lease bound. */
export function maxVmIdleTimeoutS(size: VmSize): number {
  return Math.min(VM_IDLE_TIMEOUT_HARD_MAX_S, Math.floor(VM_IDLE_PERIOD_BUDGET_USD / vmIdleUsdPerSecond(size)));
}

/**
 * Validates `sandbox.idleTimeoutSeconds` on an agent upsert for a VM at `size` (the agent's effective instance type):
 * a whole number of seconds from VM_IDLE_TIMEOUT_MIN_S to maxVmIdleTimeoutS(size), or null/absent for the
 * deployment's default. Anything else is `400 invalid_idle_timeout`, naming the range.
 */
export function normalizeVmIdleTimeout(raw: unknown, size: VmSize, field = "sandbox.idleTimeoutSeconds"): number | null {
  if (raw === null || raw === undefined) return null;
  const max = maxVmIdleTimeoutS(size);
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < VM_IDLE_TIMEOUT_MIN_S || raw > max) {
    throw new ApiError(
      400,
      "invalid_idle_timeout",
      `\`${field}\` must be a whole number of seconds from ${VM_IDLE_TIMEOUT_MIN_S} to ${max} at ${size} ` +
        `(an idle period costs camelRun at most $${VM_IDLE_PERIOD_BUDGET_USD.toFixed(2)}), or null for the default`,
    );
  }
  return raw;
}

/**
 * The idle window a VM at `size` gets for an agent that asked for `requested` seconds: clamped into the bounds again
 * when the VM boots, since the size (a changed deployment default) or the bounds may have moved since the upsert.
 */
export function clampVmIdleTimeoutS(requested: number, size: VmSize): number {
  return Math.max(VM_IDLE_TIMEOUT_MIN_S, Math.min(Math.floor(requested), maxVmIdleTimeoutS(size)));
}
