/**
 * An agent's policy fields: `builtinTools`, `approvalRequired`, `network`, `webTools`, `workspace` and `sandbox` (its environment,
 * and `sandbox.instanceType`, the VM's size, held apart as `instanceType`).
 *
 * An agent can be made from several layers of config: a definition, then a channel's config or an import's, then the
 * request. Every way of making an agent resolves these fields here, once, before its object is initialized, and uses
 * the result for the policy check, the stored config and provisioning alike. A layer that sets a field wins, an
 * explicit empty list and `null` included; a field no layer sets is absent (the agent keeps what it has).
 */
import { ApiError, type AgentUpsertInput, type Env } from "../types.ts";
import { normalizeNetworkPolicy, sandboxNetworkKey, type NetworkPolicy } from "./network-policy.ts";
import { normalizeSandboxEnvironment, type SandboxEnvironment } from "./sandbox-env.ts";
import { assertSandboxPolicyConfirmed, requiredSandboxPolicyVersion, sandboxPolicyKeys } from "./sandbox-policy.ts";
import { isVmSize, normalizeInstanceType, VM_SIZES, type VmSize } from "./vm-size.ts";
import { normalizeWebTools, WEB_TOOLS_POLICY_VERSION, webToolsKey, type WebToolsPolicy } from "./web-tool-policy.ts";
import { hasWorkspacePolicy, normalizeWorkspaceAccess, workspaceAccessKey, type WorkspaceAccess } from "./workspace-access.ts";

export interface AgentPolicy {
  builtinTools?: string[] | null;
  approvalRequired?: string[];
  network?: NetworkPolicy | null;
  webTools?: WebToolsPolicy | null;
  workspace?: WorkspaceAccess | null;
  sandbox?: SandboxEnvironment | null;
  /** `sandbox.instanceType`: null is the deployment's default (stored as none). Set whenever `sandbox` is. */
  instanceType?: VmSize | null;
}

/**
 * Splits a request's `sandbox` into its environment (`packages`, `setup`, `env`, `files`) and its `instanceType`. The
 * two are one object on the API, but only the environment is built and snapshotted: an environment's snapshot serves
 * every size. `sandbox` replaces both: one that names no `instanceType` returns to the default, `null` clears both.
 */
export function splitSandboxInput(raw: unknown, field = "sandbox"): { environment: unknown; instanceType: VmSize | null } {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return { environment: raw ?? null, instanceType: null };
  const { instanceType, ...environment } = raw as Record<string, unknown>;
  if (instanceType !== undefined && instanceType !== null && !isVmSize(instanceType)) {
    throw new ApiError(400, "invalid_instance_type", `\`${field}.instanceType\` must be one of ${VM_SIZES.join(", ")}, or null for the default`);
  }
  return { environment: Object.keys(environment).length ? environment : null, instanceType: (instanceType as VmSize | null | undefined) ?? null };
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

type InstanceTypeEnv = Pick<Env, "CAMELFS_CONTAINER_INSTANCE" | "CAMELFS_VM_SIZES" | "CAMELFS_CONTAINER_URL" | "CAMELFS_CONTAINER_DO" | "CAMELFS_TEST_HOOKS">;

/**
 * The policy fields of `layers` (earliest first: definition, channel or import, request), each validated. A size other
 * than `env`'s default is `501 instance_type_unsupported` where the deployment cannot apply one.
 */
export function resolveAgentPolicy(env: InstanceTypeEnv, ...layers: Array<Partial<AgentUpsertInput> | null | undefined>): AgentPolicy {
  const out: AgentPolicy = {};
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.builtinTools !== undefined) out.builtinTools = normalizeBuiltinTools(layer.builtinTools);
    if (layer.approvalRequired !== undefined) out.approvalRequired = normalizeApprovalRequired(layer.approvalRequired);
    if (layer.network !== undefined) out.network = normalizeNetworkPolicy(layer.network);
    if (layer.webTools !== undefined) out.webTools = normalizeWebTools(layer.webTools);
    if (layer.workspace !== undefined) out.workspace = layer.workspace === null ? null : normalizeWorkspaceAccess(layer.workspace);
    if (layer.sandbox !== undefined) {
      const { environment, instanceType } = splitSandboxInput(layer.sandbox);
      out.sandbox = normalizeSandboxEnvironment(environment);
      out.instanceType = instanceType;
    }
  }
  if (out.instanceType) out.instanceType = normalizeInstanceType(out.instanceType, env);
  return out;
}

/** What of `policy` the agent's object must confirm: the restrictions it sets (clearing one asks nothing of it). */
function wanted(policy: AgentPolicy) {
  return {
    network: policy.network || undefined,
    webTools: policy.webTools || undefined,
    workspace: policy.workspace && hasWorkspacePolicy(policy.workspace) ? policy.workspace : undefined,
    sandbox: policy.sandbox || undefined,
    instanceType: policy.instanceType || undefined,
  };
}

/**
 * Before an agent's object is given `policy`: throws `503 sandbox_policy_unconfirmed` unless its code applies it
 * (`lib/sandbox-policy.ts`). Code from before policies has no `sandboxPolicySupport` and would store a weaker config.
 */
export async function assertAgentPolicySupported(
  stub: {
    sandboxPolicySupport(): Promise<{ version: number }>;
    webToolsSupport?(): Promise<{ version: number }>;
    historySupport?(): Promise<{ version: number }>;
  },
  policy: AgentPolicy,
  history?: unknown,
): Promise<void> {
  await assertHistorySupported(stub, history);
  const want = wanted(policy);
  if (want.webTools) await assertWebToolsSupported(stub);
  if (!want.network && !want.workspace && !want.sandbox && !want.instanceType) return;
  const support = await stub.sandboxPolicySupport().catch(() => null);
  if (support && support.version >= requiredSandboxPolicyVersion(want.workspace, want.sandbox, want.instanceType, want.network)) return;
  throw new ApiError(
    503,
    "sandbox_policy_unconfirmed",
    `The agent's object runs code from before sandbox policies (a rollout is in progress), so its ${want.instanceType ? "instance type" : want.sandbox ? "sandbox environment" : want.network ? "network" : "workspace"} ` +
      "policy cannot be applied; nothing was changed. Retry shortly",
  );
}

/**
 * Throws `503 web_tools_unconfirmed` unless the agent's object applies per-tool web options (`lib/web-tool-policy.ts`).
 * Code from before them has no `webToolsSupport` and would store the config without its domain lists.
 */
export async function assertWebToolsSupported(stub: { webToolsSupport?(): Promise<{ version: number }> }): Promise<void> {
  const support = await Promise.resolve()
    .then(() => stub.webToolsSupport!())
    .catch(() => null);
  if (support && support.version >= WEB_TOOLS_POLICY_VERSION) return;
  throw new ApiError(
    503,
    "web_tools_unconfirmed",
    "The agent's object runs code from before per-tool web options (a rollout is in progress), so its web_search and " +
      "web_fetch domain lists cannot be applied; nothing was changed. Retry shortly",
  );
}

/** After: throws `503 sandbox_policy_unconfirmed` unless the config the object stored has `policy`'s restrictions. */
export function assertAgentPolicyStored(
  policy: AgentPolicy,
  stored: { network?: NetworkPolicy | null; webTools?: WebToolsPolicy | null; workspace?: WorkspaceAccess | null; sandbox?: SandboxEnvironment | null; instanceType?: VmSize | null },
): void {
  const want = wanted(policy);
  if (want.webTools && webToolsKey(stored.webTools) !== webToolsKey(want.webTools)) {
    throw new ApiError(503, "web_tools_unconfirmed", "The agent's object did not store the per-tool web options (a rollout is in progress); retry shortly");
  }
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
  if (want.instanceType && stored.instanceType !== want.instanceType) {
    // An object on code from before sizes drops the field: refused, never run at another size.
    throw new ApiError(503, "sandbox_policy_unconfirmed", "The agent's object did not store the instance type (a rollout is in progress); retry shortly");
  }
}

/** What `historySupport()` answers on code that has the history tools (`pi/history-extension.ts`). */
export const HISTORY_BUILTIN_VERSION = 1;

/** `history`: `{ enabled?: boolean }` or `null` (the default: on). Anything else is a 400. */
export function normalizeHistoryConfig(raw: unknown): { enabled: boolean } {
  if (raw === null) return { enabled: true };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", "`history` must be an object like { \"enabled\": false }, or null");
  }
  const enabled = (raw as { enabled?: unknown }).enabled;
  if (enabled !== undefined && typeof enabled !== "boolean") {
    throw new ApiError(400, "invalid_request", "`history.enabled` must be a boolean");
  }
  return { enabled: enabled !== false };
}

/**
 * Throws `503 history_unconfirmed` when `history` is given explicitly and the agent's object runs code from before
 * the history tools. Durable Objects take a deploy up to a day later; an older object would drop the field, so an
 * opt-out would be lost (and the tools would appear once it updates). Without the field nothing is asked: such an
 * object just has no history tools until it updates.
 */
export async function assertHistorySupported(
  stub: { historySupport?(): Promise<{ version: number }> },
  history: unknown,
): Promise<void> {
  if (history === undefined) return;
  const support = await Promise.resolve()
    .then(() => stub.historySupport!())
    .catch(() => null);
  if (support && support.version >= HISTORY_BUILTIN_VERSION) return;
  throw new ApiError(
    503,
    "history_unconfirmed",
    "The agent's object runs code from before the history tools (a rollout is in progress, up to 24 hours), so " +
      "it would not keep the `history` setting; nothing was changed. Retry later, or leave `history` out",
  );
}
