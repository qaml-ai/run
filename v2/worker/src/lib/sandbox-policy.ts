/**
 * A VM's sandbox policy (network egress + workspace access) must be confirmed by every hop that applies it.
 *
 * Durable Objects update lazily (`code_update_strategy: deferred`, up to a day), and a running container can run an
 * image from before a deploy. Code from before a policy existed ignores the field it does not know, so without a
 * confirmation a limited or read-only VM could boot open or writable during a rollout. Each hop therefore echoes
 * what it applied (the lineage DO its VM's keys, the container DO its egress and environment keys, the daemon its
 * mount's access and environment), and
 * the caller refuses a missing or different echo with `503 sandbox_policy_unconfirmed` instead of running.
 */
import * as Effect from "effect/Effect";
import { ServiceUnavailableError, toApiError } from "../effect/errors.ts";
import { vmEgressKey, type EgressSecretBinding } from "./egress-secrets.ts";
import { isDenylist, type NetworkPolicy } from "./network-policy.ts";
import { isRestricted, workspaceAccessKey, type WorkspaceAccess } from "./workspace-access.ts";

/**
 * The sandbox policies an AgentDO's code understands: 1 = `network` and `workspace`, 2 = `sandbox` (environments),
 * 3 = `workspace.sessionDir`, 4 = a read-only `workspace` is also the agent's holder policy in its lineage
 * (`setHolderAccess`), so writes as the agent outside its VM are refused there too, 5 = `workspace.memoryDir`, 6 =
 * `sandbox.packages.system` (its environment checks that the builder confirms system packages), 7 =
 * `sandbox.instanceType` (lib/vm-size.ts), 8 = a denylist `network` (`blockedHosts`: open egress except those hosts,
 * enforced by the gateway, web_fetch and web_search). The Worker asks the agent's object
 * (`sandboxPolicySupport`) before writing a config that carries a policy, on a direct create or update and on a
 * delegated child's, so an object still on older code (with no such method, or a lower version) is refused before
 * anything is stored, rather than storing a weaker config that could run.
 */
export const SANDBOX_POLICY_VERSION = 8;

/**
 * The oldest AgentDO policy version that stores a config with this workspace policy, environment, instance type
 * (`instanceType`: a non-default size; the deployment's default needs nothing new) and network.
 */
export function requiredSandboxPolicyVersion(
  access: WorkspaceAccess | null | undefined,
  sandbox?: unknown,
  instanceType?: string | null,
  network?: NetworkPolicy | null,
): number {
  if (isDenylist(network)) return 8;
  if (instanceType) return 7;
  if (((sandbox as { packages?: { system?: unknown[] } } | null | undefined)?.packages?.system?.length ?? 0) > 0) return 6;
  if (access?.memoryDir) return 5;
  if (isRestricted(access ?? undefined)) return 4;
  if (access?.sessionDir) return 3;
  return sandbox ? 2 : 1;
}

export interface SandboxPolicyKeys {
  /** `vmEgressKey`: the network policy's key and any bound vault variables ("" unrestricted, none). */
  networkKey: string;
  /** `workspaceAccessKey` ("" writable). */
  accessKey: string;
  /**
   * `sandboxEnvKey` of the environment the VM boots from ("" or absent: the bare image). Code from before environments
   * echoes none, so it can never boot the bare image for an environment's VM.
   */
  envKey?: string;
  /**
   * `vmSizeKey` of the instance type the VM's container starts at ("" or absent: the deployment's default). Code from
   * before sizes echoes none, so it can never start a sized VM at the default size.
   */
  sizeKey?: string;
}

export function sandboxPolicyKeys(
  network: NetworkPolicy | null | undefined,
  access: WorkspaceAccess | null | undefined,
  envKey?: string | null,
  sizeKey?: string | null,
  /** A VM's bound vault environment variables: part of its egress key (`vmEgressKey`). */
  egressSecrets?: readonly EgressSecretBinding[] | null,
): SandboxPolicyKeys {
  return {
    networkKey: vmEgressKey(network, egressSecrets),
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
export const assertSandboxPolicyConfirmed = (
  where: string, expected: SandboxPolicyKeys, applied: Partial<SandboxPolicyKeys> | null | undefined,
): void => Effect.runSync(assertSandboxPolicyConfirmedEffect(where, expected, applied).pipe(Effect.mapError(toApiError)));

export const assertSandboxPolicyConfirmedEffect = Effect.fn("SandboxPolicy.assertConfirmed")(function*(
  where: string, expected: SandboxPolicyKeys, applied: Partial<SandboxPolicyKeys> | null | undefined,
) {
  const environment = expected.envKey ?? "";
  const instanceType = expected.sizeKey ?? "";
  if ((applied?.networkKey ?? "") === expected.networkKey && (applied?.accessKey ?? "") === expected.accessKey &&
    (applied?.envKey ?? "") === environment && (applied?.sizeKey ?? "") === instanceType) {
    return;
  }
  return yield* new ServiceUnavailableError({
    code: "sandbox_policy_unconfirmed",
    message: `${where} did not confirm the sandbox policy (network '${expected.networkKey || "unrestricted"}', workspace ` +
      `'${expected.accessKey || "writable"}', environment '${environment || "bare image"}', instance type '${instanceType || "default"}'); refused rather than run ` +
      "without it. Retry: a rollout may be in progress",
  });
});
