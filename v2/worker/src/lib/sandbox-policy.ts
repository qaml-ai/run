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
import { ApiError } from "../types.ts";
import { vmEgressKey, type EgressSecretBinding } from "./egress-secrets.ts";
import { type NetworkPolicy } from "./network-policy.ts";
import { workspaceAccessKey, type WorkspaceAccess } from "./workspace-access.ts";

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
  /**
   * `sandboxServicesKey` of the background services the VM starts ("" or absent: none). Code from before services
   * echoes none, so it can never boot a VM without the services it was asked for.
   */
  servicesKey?: string;
  /**
   * When true, the hop must confirm root-in-userns mode (`access.rootUsers: true`, required on every Cloudflare
   * container mount). Older container images that omit it fail closed with `503 sandbox_policy_unconfirmed`.
   */
  rootUsers?: boolean;
}

export function sandboxPolicyKeys(
  network: NetworkPolicy | null | undefined,
  access: WorkspaceAccess | null | undefined,
  envKey?: string | null,
  sizeKey?: string | null,
  /** A VM's bound vault environment variables: part of its egress key (`vmEgressKey`). */
  egressSecrets?: readonly EgressSecretBinding[] | null,
  servicesKey?: string | null,
): SandboxPolicyKeys {
  return {
    networkKey: vmEgressKey(network, egressSecrets),
    accessKey: workspaceAccessKey(access ?? {}),
    ...(envKey ? { envKey } : {}),
    ...(sizeKey ? { sizeKey } : {}),
    ...(servicesKey ? { servicesKey } : {}),
  };
}

/** One string for all ("" when the VM is unrestricted, writable and bare): what a cached VM session is keyed by. */
export function sandboxPolicyKey(keys: SandboxPolicyKeys): string {
  const net = keys.networkKey;
  const access = keys.accessKey;
  const env = keys.envKey ?? "";
  const size = keys.sizeKey ?? "";
  const services = keys.servicesKey ?? "";
  // The legacy layout is injective while no component contains its `|` delimiter. If one does, encode all five
  // components structurally under a NUL prefix no legacy key can start with.
  if ([net, access, env, size, services].some((part) => part.includes("|") || part.includes("\0"))) {
    return `\0${JSON.stringify([net, access, env, size, services])}`;
  }
  // Services extend the key only when there are some, so the keys of VMs without them stay as they were.
  if (services) return `${net}|${access}|${env}|${size}|${services}`;
  if (size) return `${net}|${access}|${env}|${size}`;
  if (env) return `${net}|${access}|${env}`;
  return net || access ? `${net}|${access}` : "";
}

/** A policy key as an error may show it: bound credentials' placeholders (in the egress part) are never shown. */
export function withoutPlaceholders(key: string): string {
  return key.replace(/camelrun_ph_[A-Za-z0-9_-]*/g, "<placeholder>");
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
  const servicesWant = expected.servicesKey ?? "";
  const servicesGot = applied?.servicesKey ?? "";
  const rootUsersUnconfirmed = expected.rootUsers === true && applied?.rootUsers !== true;
  const missing = (want: string, got: string | undefined) => want !== "" && got === undefined;
  if (missing(expected.networkKey, applied?.networkKey) || missing(expected.accessKey, applied?.accessKey) ||
    missing(envWant, applied?.envKey) || missing(sizeWant, applied?.sizeKey) || net !== expected.networkKey ||
    acc !== expected.accessKey || envGot !== envWant || sizeGot !== sizeWant || missing(servicesWant, applied?.servicesKey) ||
    servicesGot !== servicesWant || rootUsersUnconfirmed) {
    throw new ApiError(
      503,
      "sandbox_policy_unconfirmed",
      `${where} did not confirm the sandbox policy (network '${withoutPlaceholders(expected.networkKey) || "unrestricted"}', workspace ` +
        `'${expected.accessKey || "writable"}', environment '${envWant || "bare image"}', instance type '${sizeWant || "default"}'` +
        `${servicesWant ? `, services '${servicesWant}'` : ""}${expected.rootUsers ? ", rootUsers 'true'" : ""}); refused rather than run ` +
        "without it. Retry: a rollout may be in progress",
    );
  }
}
