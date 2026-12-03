/**
 * An agent's policy fields: `builtinTools`, `approvalRequired`, `network`, `webTools`, `workspace` and `sandbox` (its environment,
 * and `sandbox.instanceType`, the VM's size, held apart as `instanceType`).
 *
 * An agent can be made from several layers of config: a definition, then a channel's config or an import's, then the
 * request. Every way of making an agent resolves these fields here, once, before its object is initialized, and uses
 * the result for the policy check, the stored config and provisioning alike. A layer that sets a field wins, an
 * explicit empty list and `null` included; a field no layer sets is absent (the agent keeps what it has).
 */
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import { ServiceUnavailableError, ValidationError, toApiError } from "../effect/errors.ts";
import type { AgentUpsertInput, Env } from "../types.ts";
import { normalizeNetworkPolicyEffect, sandboxNetworkKey, type NetworkPolicy } from "./network-policy.ts";
import { normalizeSandboxEnvironmentEffect, type SandboxEnvironment } from "./sandbox-env.ts";
import { assertSandboxPolicyConfirmedEffect, requiredSandboxPolicyVersion, sandboxPolicyKeys } from "./sandbox-policy.ts";
import { isVmSize, normalizeInstanceTypeEffect, VM_SIZES, type VmSize } from "./vm-size.ts";
import { normalizeWebToolsEffect, WEB_TOOLS_POLICY_VERSION, webToolsKey, type WebToolsPolicy } from "./web-tool-policy.ts";
import { hasWorkspacePolicy, normalizeWorkspaceAccessEffect, workspaceAccessKey, type WorkspaceAccess } from "./workspace-access.ts";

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
  return Effect.runSync(splitSandboxInputEffect(raw, field).pipe(Effect.mapError(toApiError)));
}

export const splitSandboxInputEffect = Effect.fn("AgentPolicy.splitSandboxInput")(function*(raw: unknown, field = "sandbox") {
  if (!Predicate.isObject(raw)) return { environment: raw ?? null, instanceType: null };
  const { instanceType, ...environment } = raw;
  if (instanceType !== undefined && instanceType !== null && !isVmSize(instanceType)) {
    return yield* new ValidationError({
      code: "invalid_instance_type",
      message: `\`${field}.instanceType\` must be one of ${VM_SIZES.join(", ")}, or null for the default`,
    });
  }
  return { environment: Object.keys(environment).length ? environment : null, instanceType: instanceType ?? null };
});

const ToolListLimit = Schema.declare<readonly unknown[]>(Array.isArray).check(Schema.isMaxLength(256));
const isToolList = Schema.is(ToolListLimit);
const toolList = (pattern: RegExp) => ToolListLimit.pipe(
  Schema.decodeTo(Schema.Array(Schema.String.check(Schema.isPattern(pattern)))),
  Schema.decodeTo(Schema.mutable(Schema.Array(Schema.String)), {
    decode: SchemaGetter.transform((names: readonly string[]) => [...new Set(names)]),
    encode: SchemaGetter.passthroughSubtype<readonly string[], string[]>(),
  }),
);

const listError = (raw: unknown, field: string, entry: string, nullable = false) =>
  new ValidationError({
    code: "invalid_request",
    message: isToolList(raw)
      ? entry
      : `\`${field}\` must be an array of at most 256 tool names${nullable ? ", or null" : ""}`,
  });

/**
 * `approvalRequired`: up to 256 tool names, `prefix*` entries or `!name` exemptions (one exact tool taken out of a
 * prefix entry), each 1-128 characters of `[A-Za-z0-9_.:*!-]`. Matching: `lib/approval.ts`.
 */
export const ApprovalRequiredSchema = toolList(/^[A-Za-z0-9_.:-]{1,127}\*?$|^\*$|^![A-Za-z0-9_.:-]{1,127}$/);
const decodeApprovals = Schema.decodeUnknownEffect(ApprovalRequiredSchema);
export const normalizeApprovalRequiredEffect = Effect.fn("AgentPolicy.normalizeApprovalRequired")((raw: unknown) =>
  decodeApprovals(raw).pipe(Effect.mapError(() => listError(raw, "approvalRequired",
    "`approvalRequired` entries are tool names, optionally ending in `*`, or `!name` to exempt one tool from a `*` entry",
  ))),
);
export const normalizeApprovalRequired = (raw: unknown): string[] =>
  Effect.runSync(normalizeApprovalRequiredEffect(raw).pipe(Effect.mapError(toApiError)));

/** `builtinTools`: up to 256 builtin tool names; `null` clears the list. */
export const BuiltinToolsSchema = Schema.NullOr(toolList(/^[A-Za-z0-9_.:-]{1,128}$/));
const decodeBuiltins = Schema.decodeUnknownEffect(BuiltinToolsSchema);
export const normalizeBuiltinToolsEffect = Effect.fn("AgentPolicy.normalizeBuiltinTools")((raw: unknown) =>
  decodeBuiltins(raw).pipe(Effect.mapError(() => listError(raw, "builtinTools", "`builtinTools` entries are builtin tool names", true))),
);
export const normalizeBuiltinTools = (raw: unknown): string[] | null =>
  Effect.runSync(normalizeBuiltinToolsEffect(raw).pipe(Effect.mapError(toApiError)));

type InstanceTypeEnv = Pick<Env, "CAMELFS_CONTAINER_INSTANCE" | "CAMELFS_VM_SIZES" | "CAMELFS_CONTAINER_URL" | "CAMELFS_CONTAINER_DO" | "CAMELFS_TEST_HOOKS">;

/**
 * The policy fields of `layers` (earliest first: definition, channel or import, request), each validated. A size other
 * than `env`'s default is `501 instance_type_unsupported` where the deployment cannot apply one.
 */
export function resolveAgentPolicy(env: InstanceTypeEnv, ...layers: Array<Partial<AgentUpsertInput> | null | undefined>): AgentPolicy {
  return Effect.runSync(resolveAgentPolicyEffect(env, ...layers).pipe(Effect.mapError(toApiError)));
}

export const resolveAgentPolicyEffect = Effect.fn("AgentPolicy.resolve")(function*(
  env: InstanceTypeEnv, ...layers: Array<Partial<AgentUpsertInput> | null | undefined>
) {
  const out: AgentPolicy = {};
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.builtinTools !== undefined) out.builtinTools = yield* normalizeBuiltinToolsEffect(layer.builtinTools);
    if (layer.approvalRequired !== undefined) out.approvalRequired = yield* normalizeApprovalRequiredEffect(layer.approvalRequired);
    if (layer.network !== undefined) out.network = yield* normalizeNetworkPolicyEffect(layer.network);
    if (layer.webTools !== undefined) out.webTools = yield* normalizeWebToolsEffect(layer.webTools);
    if (layer.workspace !== undefined) out.workspace = layer.workspace === null ? null : yield* normalizeWorkspaceAccessEffect(layer.workspace);
    if (layer.sandbox !== undefined) {
      const { environment, instanceType } = yield* splitSandboxInputEffect(layer.sandbox);
      out.sandbox = yield* normalizeSandboxEnvironmentEffect(environment);
      out.instanceType = instanceType;
    }
  }
  if (out.instanceType) out.instanceType = yield* normalizeInstanceTypeEffect(out.instanceType, env);
  return out;
});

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

type WebToolsSupport = { webToolsSupport?(): Promise<{ version: number }> };
type AgentPolicySupport = WebToolsSupport & { sandboxPolicySupport(): Promise<{ version: number }> };
type StoredPolicy = Pick<AgentPolicy, "network" | "webTools" | "workspace" | "sandbox" | "instanceType">;
const sandboxUnconfirmed = (message: string) => new ServiceUnavailableError({ code: "sandbox_policy_unconfirmed", message });
const webToolsUnconfirmed = (message: string) => new ServiceUnavailableError({ code: "web_tools_unconfirmed", message });

/**
 * Before an agent's object is given `policy`: throws `503 sandbox_policy_unconfirmed` unless its code applies it
 * (`lib/sandbox-policy.ts`). Code from before policies has no `sandboxPolicySupport` and would store a weaker config.
 */
export const assertAgentPolicySupported = (stub: AgentPolicySupport, policy: AgentPolicy): Promise<void> =>
  Effect.runPromise(assertAgentPolicySupportedEffect(stub, policy).pipe(Effect.mapError(toApiError)));

function* assertSupported(
  request: () => Promise<{ version: number } | undefined>,
  version: () => number,
  unavailable: () => ServiceUnavailableError,
) {
  const support = yield* Effect.tryPromise({ try: request, catch: unavailable });
  if (!support || !(support.version >= version())) yield* unavailable();
}

export const assertAgentPolicySupportedEffect = Effect.fn("AgentPolicy.assertSupported")(function*(
  stub: AgentPolicySupport, policy: AgentPolicy,
) {
  const want = wanted(policy);
  if (want.webTools) yield* assertWebToolsSupportedEffect(stub);
  if (!want.network && !want.workspace && !want.sandbox && !want.instanceType) return;
  const unavailable = () => sandboxUnconfirmed(
    `The agent's object runs code from before sandbox policies (a rollout is in progress), so its ${want.instanceType ? "instance type" : want.sandbox ? "sandbox environment" : want.network ? "network" : "workspace"} ` +
      "policy cannot be applied; nothing was changed. Retry shortly",
  );
  const pending = stub.sandboxPolicySupport();
  yield* assertSupported(() => pending,
    () => requiredSandboxPolicyVersion(want.workspace, want.sandbox, want.instanceType, want.network), unavailable);
});

/**
 * Throws `503 web_tools_unconfirmed` unless the agent's object applies per-tool web options (`lib/web-tool-policy.ts`).
 * Code from before them has no `webToolsSupport` and would store the config without its domain lists.
 */
export const assertWebToolsSupported = (stub: WebToolsSupport): Promise<void> =>
  Effect.runPromise(assertWebToolsSupportedEffect(stub).pipe(Effect.mapError(toApiError)));

export const assertWebToolsSupportedEffect = Effect.fn("AgentPolicy.assertWebToolsSupported")(function*(stub: WebToolsSupport) {
  const unavailable = () => webToolsUnconfirmed(
    "The agent's object runs code from before per-tool web options (a rollout is in progress), so its web_search and " +
      "web_fetch domain lists cannot be applied; nothing was changed. Retry shortly",
  );
  yield* assertSupported(() => Promise.resolve().then(() => stub.webToolsSupport?.()), () => WEB_TOOLS_POLICY_VERSION, unavailable);
});

/** After: throws `503 sandbox_policy_unconfirmed` unless the config the object stored has `policy`'s restrictions. */
export function assertAgentPolicyStored(policy: AgentPolicy, stored: StoredPolicy): void {
  Effect.runSync(assertAgentPolicyStoredEffect(policy, stored).pipe(Effect.mapError(toApiError)));
}

export const assertAgentPolicyStoredEffect = Effect.fn("AgentPolicy.assertStored")(function*(policy: AgentPolicy, stored: StoredPolicy) {
  const want = wanted(policy);
  if (want.webTools && webToolsKey(stored.webTools) !== webToolsKey(want.webTools)) {
    return yield* webToolsUnconfirmed("The agent's object did not store the per-tool web options (a rollout is in progress); retry shortly");
  }
  yield* assertSandboxPolicyConfirmedEffect(
    "the agent",
    sandboxPolicyKeys(want.network ?? null, want.workspace),
    {
      networkKey: want.network ? (stored.network ? sandboxNetworkKey(stored.network) : undefined) : "",
      accessKey: want.workspace ? (stored.workspace ? workspaceAccessKey(stored.workspace) : undefined) : "",
    },
  );
  if (want.sandbox && !stored.sandbox) {
    return yield* sandboxUnconfirmed("The agent's object did not store the sandbox environment (a rollout is in progress); retry shortly");
  }
  if (want.instanceType && stored.instanceType !== want.instanceType) {
    // An object on code from before sizes drops the field: refused, never run at another size.
    return yield* sandboxUnconfirmed("The agent's object did not store the instance type (a rollout is in progress); retry shortly");
  }
});
