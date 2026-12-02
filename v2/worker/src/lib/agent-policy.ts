/**
 * An agent's policy fields: `builtinTools`, `approvalRequired`, `network`, `workspace` and `sandbox`.
 *
 * An agent can be made from several layers of config: a definition, then a channel's config or an import's, then the
 * request. Every way of making an agent resolves these fields here, once, before its object is initialized, and uses
 * the result for the policy check, the stored config and provisioning alike. A layer that sets a field wins, an
 * explicit empty list and `null` included; a field no layer sets is absent (the agent keeps what it has).
 */
import { ApiError, type AgentUpsertInput } from "../types.ts";
import { normalizeNetworkPolicy, sandboxNetworkKey, type NetworkPolicy } from "./network-policy.ts";
import { normalizeSandboxEnvironment, type SandboxEnvironment } from "./sandbox-env.ts";
import { assertSandboxPolicyConfirmed, requiredSandboxPolicyVersion, sandboxPolicyKeys } from "./sandbox-policy.ts";
import { hasWorkspacePolicy, normalizeWorkspaceAccess, workspaceAccessKey, type WorkspaceAccess } from "./workspace-access.ts";

export interface AgentPolicy {
  builtinTools?: string[] | null;
  approvalRequired?: string[];
  network?: NetworkPolicy | null;
  workspace?: WorkspaceAccess | null;
  sandbox?: SandboxEnvironment | null;
}

/**
 * `approvalRequired`: up to 256 tool names, `prefix*` entries or `!name` exemptions (one exact tool taken out of a
 * prefix entry), each 1-128 characters of `[A-Za-z0-9_.:*!-]`. Matching: `lib/approval.ts`.
 */
export function normalizeApprovalRequired(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > 256) {
    throw new ApiError(400, "invalid_request", "`approvalRequired` must be an array of at most 256 tool names");
  }
  const out = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string" || !/^[A-Za-z0-9_.:-]{1,127}\*?$|^\*$|^![A-Za-z0-9_.:-]{1,127}$/.test(entry)) {
      throw new ApiError(
        400,
        "invalid_request",
        "`approvalRequired` entries are tool names, optionally ending in `*`, or `!name` to exempt one tool from a `*` entry",
      );
    }
    out.add(entry);
  }
  return [...out];
}

/** `builtinTools`: up to 256 builtin tool names; `null` clears the list. */
export function normalizeBuiltinTools(raw: unknown): string[] | null {
  if (raw === null) return null;
  if (!Array.isArray(raw) || raw.length > 256) {
    throw new ApiError(400, "invalid_request", "`builtinTools` must be an array of at most 256 tool names, or null");
  }
  const out = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(entry)) {
      throw new ApiError(400, "invalid_request", "`builtinTools` entries are builtin tool names");
    }
    out.add(entry);
  }
  return [...out];
}

/** The policy fields of `layers` (earliest first: definition, channel or import, request), each validated. */
export function resolveAgentPolicy(...layers: Array<Partial<AgentUpsertInput> | null | undefined>): AgentPolicy {
  const out: AgentPolicy = {};
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.builtinTools !== undefined) out.builtinTools = normalizeBuiltinTools(layer.builtinTools);
    if (layer.approvalRequired !== undefined) out.approvalRequired = normalizeApprovalRequired(layer.approvalRequired);
    if (layer.network !== undefined) out.network = normalizeNetworkPolicy(layer.network);
    if (layer.workspace !== undefined) out.workspace = layer.workspace === null ? null : normalizeWorkspaceAccess(layer.workspace);
    if (layer.sandbox !== undefined) out.sandbox = normalizeSandboxEnvironment(layer.sandbox);
  }
  return out;
}

/** What of `policy` the agent's object must confirm: the restrictions it sets (clearing one asks nothing of it). */
function wanted(policy: AgentPolicy) {
  return {
    network: policy.network || undefined,
    workspace: policy.workspace && hasWorkspacePolicy(policy.workspace) ? policy.workspace : undefined,
    sandbox: policy.sandbox || undefined,
  };
}

/**
 * Before an agent's object is given `policy`: throws `503 sandbox_policy_unconfirmed` unless its code applies it
 * (`lib/sandbox-policy.ts`). Code from before policies has no `sandboxPolicySupport` and would store a weaker config.
 */
export async function assertAgentPolicySupported(
  stub: { sandboxPolicySupport(): Promise<{ version: number }> },
  policy: AgentPolicy,
): Promise<void> {
  const want = wanted(policy);
  if (!want.network && !want.workspace && !want.sandbox) return;
  const support = await stub.sandboxPolicySupport().catch(() => null);
  if (support && support.version >= requiredSandboxPolicyVersion(want.workspace, want.sandbox)) return;
  throw new ApiError(
    503,
    "sandbox_policy_unconfirmed",
    `The agent's object runs code from before sandbox policies (a rollout is in progress), so its ${want.sandbox ? "sandbox environment" : want.network ? "network" : "workspace"} ` +
      "policy cannot be applied; nothing was changed. Retry shortly",
  );
}

/** After: throws `503 sandbox_policy_unconfirmed` unless the config the object stored has `policy`'s restrictions. */
export function assertAgentPolicyStored(
  policy: AgentPolicy,
  stored: { network?: NetworkPolicy | null; workspace?: WorkspaceAccess | null; sandbox?: SandboxEnvironment | null },
): void {
  const want = wanted(policy);
  assertSandboxPolicyConfirmed(
    "the agent",
    sandboxPolicyKeys(want.network ?? null, want.workspace),
    {
      networkKey: want.network ? (stored.network ? sandboxNetworkKey(stored.network) : undefined) : "",
      accessKey: want.workspace ? (stored.workspace ? workspaceAccessKey(stored.workspace) : undefined) : "",
    },
  );
  if (want.sandbox && !stored.sandbox) {
    throw new ApiError(503, "sandbox_policy_unconfirmed", "The agent's object did not store the sandbox environment (a rollout is in progress); retry shortly");
  }
}
