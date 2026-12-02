/**
 * A VM's sandbox policy (network egress + workspace access) must be confirmed by every hop that applies it.
 *
 * Durable Objects update lazily (`code_update_strategy: deferred`, up to a day), and a warm-pool container can run an
 * image from before a deploy. Code from before a policy existed ignores the field it does not know, so without a
 * confirmation a limited or read-only VM could boot open or writable during a rollout. Each hop therefore echoes
 * what it applied (the lineage DO its VM's keys, the container DO its egress and environment keys, the daemon its
 * mount's access and environment), and
 * the caller refuses a missing or different echo with `503 sandbox_policy_unconfirmed` instead of running.
 */
import { ApiError } from "../types.ts";
import { sandboxNetworkKey, type NetworkPolicy } from "./network-policy.ts";
import { workspaceAccessKey, type WorkspaceAccess } from "./workspace-access.ts";

/**
 * The sandbox policies an AgentDO's code understands: 1 = `network` and `workspace`, 2 = `sandbox` (environments),
 * 3 = `vmSize` (lib/vm-size.ts). The Worker asks the agent's object
 * (`sandboxPolicySupport`) before writing a config that carries a policy, so an object still on older code (which has
 * no such method) is refused before anything is stored, rather than storing a weaker config that could run.
 */
export const SANDBOX_POLICY_VERSION = 3;
/** The version that first stored `sandbox` (environments). */
export const SANDBOX_ENV_POLICY_VERSION = 2;

export interface SandboxPolicyKeys {
  /** `sandboxNetworkKey` ("" unrestricted). */
  networkKey: string;
  /** `workspaceAccessKey` ("" writable). */
  accessKey: string;
  /**
   * `sandboxEnvKey` of the environment the VM boots from ("" or absent: the bare image). Code from before environments
   * echoes none, so it can never boot the bare image for an environment's VM.
   */
  envKey?: string;
  /**
   * `vmSizeKey` of the size the VM's container starts at ("" or absent: the deployment's instance type). Code from
   * before sizes echoes none, so it can never start a sized VM at the default size.
   */
  sizeKey?: string;
}

export function sandboxPolicyKeys(
  network: NetworkPolicy | null | undefined,
  access: WorkspaceAccess | null | undefined,
  envKey?: string | null,
  sizeKey?: string | null,
): SandboxPolicyKeys {
  return {
    networkKey: sandboxNetworkKey(network),
    accessKey: workspaceAccessKey(access ?? {}),
    ...(envKey ? { envKey } : {}),
    ...(sizeKey ? { sizeKey } : {}),
  };
}

/** One string for all ("" when the VM is unrestricted, writable and bare): what a cached VM session is keyed by. */
export function sandboxPolicyKey(keys: SandboxPolicyKeys): string {
  if (keys.sizeKey) return `${keys.networkKey}|${keys.accessKey}|${keys.envKey ?? ""}|${keys.sizeKey}`;
  if (keys.envKey) return `${keys.networkKey}|${keys.accessKey}|${keys.envKey}`;
  return keys.networkKey || keys.accessKey ? `${keys.networkKey}|${keys.accessKey}` : "";
}

/**
 * Throws unless `applied` confirms `expected`. An unrestricted, writable expectation accepts a missing echo (code from
 * before policies applies exactly that); any restriction needs the same key echoed back.
 */
export function assertSandboxPolicyConfirmed(
  where: string,
  expected: SandboxPolicyKeys,
  applied: Partial<SandboxPolicyKeys> | null | undefined,
): void {
  const net = applied?.networkKey ?? "";
  const acc = applied?.accessKey ?? "";
  const envWant = expected.envKey ?? "";
  const envGot = applied?.envKey ?? "";
  const sizeWant = expected.sizeKey ?? "";
  const sizeGot = applied?.sizeKey ?? "";
  const missing = (want: string, got: string | undefined) => want !== "" && got === undefined;
  if (missing(expected.networkKey, applied?.networkKey) || missing(expected.accessKey, applied?.accessKey) ||
    missing(envWant, applied?.envKey) || missing(sizeWant, applied?.sizeKey) || net !== expected.networkKey ||
    acc !== expected.accessKey || envGot !== envWant || sizeGot !== sizeWant) {
    throw new ApiError(
      503,
      "sandbox_policy_unconfirmed",
      `${where} did not confirm the sandbox policy (network '${expected.networkKey || "unrestricted"}', workspace ` +
        `'${expected.accessKey || "writable"}', environment '${envWant || "bare image"}', size '${sizeWant || "default"}'); refused rather than run ` +
        "without it. Retry: a rollout may be in progress",
    );
  }
}
