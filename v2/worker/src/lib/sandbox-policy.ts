/**
 * A VM's sandbox policy (network egress + workspace access) must be confirmed by every hop that applies it.
 *
 * Durable Objects update lazily (`code_update_strategy: deferred`, up to a day), and a warm-pool container can run an
 * image from before a deploy. Code from before a policy existed ignores the field it does not know, so without a
 * confirmation a limited or read-only VM could boot open or writable during a rollout. Each hop therefore echoes
 * what it applied (the lineage DO its VM's keys, the container DO its egress key, the daemon its mount's access), and
 * the caller refuses a missing or different echo with `503 sandbox_policy_unconfirmed` instead of running.
 */
import { ApiError } from "../types.ts";
import { sandboxNetworkKey, type NetworkPolicy } from "./network-policy.ts";
import { workspaceAccessKey, type WorkspaceAccess } from "./workspace-access.ts";

/**
 * The sandbox policies an AgentDO's code understands: 1 = `network` and `workspace`. The Worker asks the agent's object
 * (`sandboxPolicySupport`) before writing a config that carries a policy, so an object still on older code (which has
 * no such method) is refused before anything is stored, rather than storing a weaker config that could run.
 */
export const SANDBOX_POLICY_VERSION = 1;

export interface SandboxPolicyKeys {
  /** `sandboxNetworkKey` ("" unrestricted). */
  networkKey: string;
  /** `workspaceAccessKey` ("" writable). */
  accessKey: string;
}

export function sandboxPolicyKeys(network: NetworkPolicy | null | undefined, access: WorkspaceAccess | null | undefined): SandboxPolicyKeys {
  return { networkKey: sandboxNetworkKey(network), accessKey: workspaceAccessKey(access ?? {}) };
}

/** One string for both ("" when the VM is unrestricted and writable): what a cached VM session is keyed by. */
export function sandboxPolicyKey(keys: SandboxPolicyKeys): string {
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
  const missing = (want: string, got: string | undefined) => want !== "" && got === undefined;
  if (missing(expected.networkKey, applied?.networkKey) || missing(expected.accessKey, applied?.accessKey) ||
    net !== expected.networkKey || acc !== expected.accessKey) {
    throw new ApiError(
      503,
      "sandbox_policy_unconfirmed",
      `${where} did not confirm the sandbox policy (network '${expected.networkKey || "unrestricted"}', workspace ` +
        `'${expected.accessKey || "writable"}'); refused rather than run without it. Retry: a rollout may be in progress`,
    );
  }
}
