import { normalizeRunLimitsConfig } from "../lib/run-limits.ts";
/**
 * Shared Response-free helpers for agent configuration normalization, store binding resolution,
 * native credential attachment resolution, and `initAgent` payload construction.
 * Used by both REST (`PUT /v2/agents/:key`) and Hosted MCP (`upsert_agent`, `start_agent`, `configure_agent`).
 */
import { getAgentStub } from "./shared.ts";
import type { InitAgentIncoming } from "./lifecycle.ts";
import { normalizeBrowserConfig } from "../browser.ts";
import { useCloudflareCamelfsBackend } from "../camelfs.ts";
import {
  attachmentChanges,
  attachesCredential,
  combineBindings,
  normalizeCredentialAttachments,
  recordAudit,
  resolveNativeBindings,
  type NativeCtx,
} from "../credentials/native.ts";
import {
  assertHistoryStoresExist,
  attachAgentToHistoryStore,
  detachAgentFromHistoryStoreIfPresent,
  historyErrorToApiError,
} from "../history-stores.ts";
import {
  normalizeApprovalRequired,
  normalizeBuiltinTools,
  normalizeDelegateConfig,
  normalizeHistoryStoreBindings,
  normalizeMemoryStoreBindings,
  normalizeSandboxInput,
  type AgentPolicy,
} from "../lib/agent-policy.ts";
import { assertToolLists } from "../lib/agent-tool-lists.ts";
import { normalizeDelegateRoster } from "../lib/delegate-roster.ts";
import type { EgressSecretBinding } from "../lib/egress-secrets.ts";
import {
  normalizeGitHubReposInput,
  referencesGitHubCredential,
  referencesReadOnlyGitHubRepo,
  type AgentGitHubRepoUpsert,
} from "../lib/github-repos.ts";
import { languageInput } from "../lib/language.ts";
import { normalizeNetworkPolicy } from "../lib/network-policy.ts";
import { REDACTED, restoreRedactedSecrets, restoreVerifySpec, verifyHasRedactedValue } from "../lib/redact.ts";
import { normalizeRunVerify, type RunVerifySpec } from "../lib/run-verify.ts";
import { effectiveVmSize } from "../lib/vm-size.ts";
import { normalizeWebTools } from "../lib/web-tool-policy.ts";
import { assertRootUsersSupported, normalizeWorkspaceAccess } from "../lib/workspace-access.ts";
import { AGENT_DEFAULT_STORE_PREFIX } from "../memory-stores.ts";
import { normalizeWebProviders } from "../types.ts";
import { normalizeSearchConfig } from "../pi/web/search.ts";
import { normalizeSkillSelectors } from "../skills.ts";
import type { getTenantStub } from "../tenant-rpc.ts";
import {
  ApiError,
  normalizeCompactOnIdleConfig,
  type AgentConfig,
  type AgentHistoryStoreBinding,
  type AgentMemoryStoreBinding,
  type AgentUpsertInput,
  type CompactOnIdleConfig,
  type DreamingConfig,
  type Env,
  type QueueModeConfig,
} from "../types.ts";

type TenantStub = ReturnType<typeof getTenantStub>;

/** Validates `toolIdentity` shape (`{ subject, context? }`). */
export function assertValidToolIdentity(identity: AgentUpsertInput["toolIdentity"]): void {
  if (
    identity !== undefined &&
    (!identity ||
      typeof identity.subject !== "string" ||
      !identity.subject.trim() ||
      (identity.context !== undefined &&
        (!identity.context || typeof identity.context !== "object" || Array.isArray(identity.context))))
  ) {
    throw new ApiError(400, "invalid_tool_identity", "Tool identity needs a subject and optional context object");
  }
}

/** Strips `githubRepos` before sending `input` to `TenantDO` (which never stores or opens repo tokens). */
export function withoutGitHubRepos(input: AgentUpsertInput): AgentUpsertInput {
  if (input.githubRepos === undefined) return input;
  const { githubRepos: _repos, ...rest } = input;
  return rest;
}

export interface NormalizedAgentUpsertFields {
  normalizedInputLanguage: string | null | undefined;
  normalizedGitHubRepos: AgentGitHubRepoUpsert[] | null | undefined;
  githubCredentialRefs: boolean;
  githubReadOnlyRepos: boolean;
  normalizedMemoryStores: AgentMemoryStoreBinding[] | undefined;
  normalizedHistoryStores: AgentHistoryStoreBinding[] | undefined;
  normalizedInputCompactOnIdle: CompactOnIdleConfig | null | undefined;
}

/**
 * Validates and normalizes `AgentUpsertInput` in place, matching `PUT /v2/agents/:key` rules.
 * Callers must check token-kind restrictions on `credentials` before or alongside this call.
 */
export function normalizeAgentUpsertInput(
  env: Env,
  input: AgentUpsertInput,
  opts: { skipGitHubRepos?: boolean; skipCoding?: boolean } = {},
): NormalizedAgentUpsertFields {
  assertToolLists(input);
  if (input.engine !== undefined && input.engine !== "pi") {
    throw new ApiError(400, "invalid_request", "`engine` must be 'pi'");
  }
  const normalizedInputLanguage = input.language !== undefined ? languageInput(input.language) : undefined;
  if (normalizedInputLanguage !== undefined) {
    input.language = normalizedInputLanguage;
  }
  if (input.skills !== undefined) {
    input.skills = normalizeSkillSelectors(input.skills);
  }

  let normalizedGitHubRepos: AgentGitHubRepoUpsert[] | null | undefined;
  let githubCredentialRefs = false;
  let githubReadOnlyRepos = false;
  if (!opts.skipGitHubRepos) {
    normalizedGitHubRepos = input.githubRepos !== undefined ? normalizeGitHubReposInput(input.githubRepos) : undefined;
    githubCredentialRefs = referencesGitHubCredential(input.githubRepos);
    githubReadOnlyRepos = referencesReadOnlyGitHubRepo(input.githubRepos);
  }

  const normalizedMemoryStores =
    input.memoryStores !== undefined ? normalizeMemoryStoreBindings(input.memoryStores) : undefined;
  if (normalizedMemoryStores !== undefined) {
    input.memoryStores = normalizedMemoryStores;
  }
  const normalizedHistoryStores =
    input.historyStores !== undefined ? normalizeHistoryStoreBindings(input.historyStores) : undefined;
  if (normalizedHistoryStores !== undefined) {
    input.historyStores = normalizedHistoryStores;
  }
  if (input.approvalRequired !== undefined) {
    input.approvalRequired = normalizeApprovalRequired(input.approvalRequired);
  }
  if (input.builtinTools !== undefined) {
    input.builtinTools = normalizeBuiltinTools(input.builtinTools);
    // V2-L80: helpers are already on. Never widen a saved allowlist on read.
    if (input.builtinTools?.length && input.builtinTools.every(name => name === "camelrun.decide" || name === "camelrun.extract") &&
        (!Array.isArray(input.builtins) || input.builtins.some(suite => suite !== "codemode"))) {
      throw new ApiError(400, "invalid_request", 'builtinTools replaces the tool list. Helpers alone disable files and bash. Omit it or use null for defaults including both helpers, list individual tools too, or set builtins: ["codemode"] for helpers only.');
    }
  }
  if (!opts.skipCoding && input.network !== undefined) {
    input.network = normalizeNetworkPolicy(input.network);
  }
  if (input.runLimits !== undefined) input.runLimits = normalizeRunLimitsConfig(input.runLimits);
  if (input.webProviders !== undefined) input.webProviders = normalizeWebProviders(input.webProviders);
  if (input.webTools !== undefined) {
    input.webTools = normalizeWebTools(input.webTools);
  }
  if (input.credentials !== undefined) {
    input.credentials = normalizeCredentialAttachments(input.credentials);
  }
  if (input.workspace !== undefined && input.workspace !== null) {
    const rawWorkspace = input.workspace;
    input.workspace = normalizeWorkspaceAccess(rawWorkspace);
    assertRootUsersSupported(rawWorkspace, useCloudflareCamelfsBackend(env));
  }
  if (!opts.skipCoding && input.sandbox !== undefined) {
    input.sandbox = normalizeSandboxInput(env, input.sandbox);
  }
  if (input.delegateRoster !== undefined) {
    input.delegateRoster = normalizeDelegateRoster(input.delegateRoster);
  }
  if (input.delegate !== undefined) {
    input.delegate = normalizeDelegateConfig(input.delegate);
  }
  if (input.workflowRoster !== undefined) {
    input.workflowRoster = normalizeDelegateRoster(input.workflowRoster);
  }
  if (input.verify !== undefined) {
    input.verify = normalizeRunVerify(input.verify);
  }
  if (input.browser !== undefined) {
    input.browser = normalizeBrowserConfig(input.browser);
  }
  if (input.search !== undefined) {
    input.search = normalizeSearchConfig(input.search);
  }
  if (input.compactThresholdTokens !== undefined) {
    if (
      typeof input.compactThresholdTokens !== "number" ||
      !Number.isFinite(input.compactThresholdTokens) ||
      input.compactThresholdTokens <= 0
    ) {
      throw new ApiError(400, "invalid_request", "`compactThresholdTokens` must be a positive number");
    }
    input.compactThresholdTokens = Math.floor(input.compactThresholdTokens);
  }
  const normalizedInputCompactOnIdle =
    input.compactOnIdle !== undefined ? normalizeCompactOnIdleConfig(input.compactOnIdle) : undefined;
  if (normalizedInputCompactOnIdle !== undefined) {
    input.compactOnIdle = normalizedInputCompactOnIdle;
  }
  assertValidToolIdentity(input.toolIdentity);

  return {
    normalizedInputLanguage,
    normalizedGitHubRepos,
    githubCredentialRefs,
    githubReadOnlyRepos,
    normalizedMemoryStores,
    normalizedHistoryStores,
    normalizedInputCompactOnIdle,
  };
}

/** Merges `queue` config from the request over an optional definition fallback. */
export function buildAgentQueueConfig(
  inputQueue: AgentUpsertInput["queue"],
  defQueue: AgentUpsertInput["queue"],
): QueueModeConfig | undefined {
  const source = inputQueue ?? defQueue;
  if (!source) return undefined;
  return { mode: source.mode ?? "each", windowMs: source.windowMs ?? 0 };
}

/** Merges `dreaming` config (including `instructions` and `budgetUsd`) over an optional definition fallback. */
export function buildAgentDreamingConfig(
  inputDreaming: AgentUpsertInput["dreaming"],
  defDreaming: AgentUpsertInput["dreaming"],
): DreamingConfig | undefined {
  const source = inputDreaming ?? defDreaming;
  if (!source) return undefined;
  return {
    enabled: source.enabled ?? false,
    idleSeconds: source.idleSeconds ?? 3600,
    ...(source.instructions !== undefined ? { instructions: source.instructions } : {}),
    ...(source.budgetUsd !== undefined ? { budgetUsd: source.budgetUsd } : {}),
  };
}

/** Resolves `memoryStores`, expanding any `agent:<idOrKey>` aliases to concrete `memstore_...` IDs. */
export async function resolveAgentMemoryStores(
  env: Env,
  tenantStub: TenantStub,
  normalizedMemoryStores: AgentMemoryStoreBinding[] | undefined,
  defCfg: AgentUpsertInput | null | undefined,
): Promise<AgentMemoryStoreBinding[] | undefined> {
  const rawBindings =
    normalizedMemoryStores !== undefined
      ? normalizedMemoryStores
      : defCfg?.memoryStores !== undefined
        ? normalizeMemoryStoreBindings(defCfg.memoryStores)
        : undefined;
  if (!rawBindings || !rawBindings.some((b) => b.storeId.startsWith(AGENT_DEFAULT_STORE_PREFIX))) {
    return rawBindings;
  }
  const seenResolved = new Set<string>();
  const resolved: AgentMemoryStoreBinding[] = [];
  for (const b of rawBindings) {
    let storeId = b.storeId;
    if (storeId.startsWith(AGENT_DEFAULT_STORE_PREFIX)) {
      const ref = storeId.slice(AGENT_DEFAULT_STORE_PREFIX.length).trim();
      const target = await tenantStub.resolveAgent(ref);
      if (!target) {
        throw new ApiError(404, "agent_not_found", `Agent '${ref}' not found for memory store alias '${storeId}'`);
      }
      const ensured = await getAgentStub(env, target.id).ensureDefaultMemoryStore();
      storeId = ensured.store.id;
    }
    if (seenResolved.has(storeId)) {
      throw new ApiError(400, "invalid_request", `Duplicate memory store id '${storeId}'`);
    }
    seenResolved.add(storeId);
    resolved.push({ ...b, storeId });
  }
  return resolved;
}

/** Resolves `historyStores` from the request or definition fallback. */
export function resolveAgentHistoryStores(
  normalizedHistoryStores: AgentHistoryStoreBinding[] | undefined,
  defCfg: AgentUpsertInput | null | undefined,
): AgentHistoryStoreBinding[] | undefined {
  return normalizedHistoryStores !== undefined
    ? normalizedHistoryStores
    : defCfg?.historyStores !== undefined
      ? normalizeHistoryStoreBindings(defCfg.historyStores)
      : undefined;
}

/** Validates that every referenced history store exists, mapping domain errors to `ApiError`. */
export async function assertAgentHistoryStoresExist(
  env: Env,
  tenantId: string,
  tenantStub: TenantStub,
  stores: AgentHistoryStoreBinding[] | undefined,
): Promise<void> {
  if (!stores?.length) return;
  try {
    await assertHistoryStoresExist({ env, tenantId, tenant: tenantStub }, stores.map((b) => b.storeId));
  } catch (err) {
    throw historyErrorToApiError(err);
  }
}

/** Synchronizes `read_write` agent memberships in history stores after `initAgent`. */
export async function syncAgentHistoryStores(
  env: Env,
  tenantId: string,
  tenantStub: TenantStub,
  agentId: string,
  agentKey: string,
  previousHistoryStores: AgentConfig["historyStores"] | undefined,
  nextHistoryStores: AgentConfig["historyStores"] | undefined,
): Promise<void> {
  const hCtx = { env, tenantId, tenant: tenantStub };
  const prevWriteIds = new Set(
    (previousHistoryStores ?? []).filter((b) => b.access === "read_write").map((b) => b.storeId),
  );
  const nextWriteIds = new Set(
    (nextHistoryStores ?? []).filter((b) => b.access === "read_write").map((b) => b.storeId),
  );
  for (const storeId of nextWriteIds) {
    try {
      await attachAgentToHistoryStore(hCtx, storeId, { agentId, agentKey });
    } catch (err) {
      throw historyErrorToApiError(err);
    }
  }
  for (const storeId of prevWriteIds) {
    if (!nextWriteIds.has(storeId)) {
      await detachAgentFromHistoryStoreIfPresent(hCtx, storeId, agentId);
    }
  }
}

/**
 * Resolves native credential bindings for an agent upsert, merging the definition's attachments
 * and the agent's own attachments alongside any facade bindings.
 */
export async function resolveAgentNativeCredentials(
  ctx: NativeCtx,
  opts: {
    input: AgentUpsertInput;
    defCfg: AgentUpsertInput | null | undefined;
    policy: AgentPolicy;
    created: boolean;
    oauthCanAttach?: boolean;
    existingState: () => Promise<Pick<AgentConfig, "tools" | "mcpServers" | "definition" | "credentials" | "egressSecrets" | "network" | "sandbox" | "githubRepos"> | null>;
    baseEgressSecrets?: EgressSecretBinding[] | null;
    markCredentialStep?: () => void;
  },
): Promise<{ previous: EgressSecretBinding[]; next: EgressSecretBinding[] } | undefined> {
  const { input, defCfg, policy, created, existingState, baseEgressSecrets, markCredentialStep } = opts;
  // Restore masked headers and URLs before initAgent seals the replacement lists.
  const { tools, mcpServers } = input;
  if ((tools || mcpServers) && JSON.stringify([tools, mcpServers]).includes(REDACTED)) {
    const current = created ? null : await existingState();
    const restored = restoreRedactedSecrets({ tools, mcpServers }, [
      { tools: current?.tools, mcpServers: current?.mcpServers }, defCfg,
    ]);
    if (tools) input.tools = restored.tools;
    if (mcpServers) input.mcpServers = restored.mcpServers;
  }
  const definitionCredentials = defCfg ? (normalizeCredentialAttachments(defCfg.credentials, "definition.credentials") ?? []) : undefined;
  const touchesBindings =
    input.credentials !== undefined ||
    input.definition !== undefined ||
    input.network !== undefined ||
    input.sandbox !== undefined;
  const state = touchesBindings && !created ? await existingState() : null;
  const hadNative = Boolean(state?.credentials?.length) || Boolean(state?.egressSecrets?.some((b) => b.facade === "v2"));
  if (!(input.credentials !== undefined || attachesCredential(definitionCredentials) || (touchesBindings && hadNative))) {
    return undefined;
  }
  // Changing sandbox/network or removing a definition can also rebind or detach a credential.
  if (opts.oauthCanAttach === false) throw new ApiError(403, "forbidden", "Changing credential bindings requires credential:write");
  markCredentialStep?.();
  // `definition: null` detaches the definition, its credentials with it.
  let definitionList = input.definition === null ? [] : definitionCredentials;
  if (definitionList === undefined && input.definition === undefined && state?.definition) {
    const current = await ctx.tenant.getDefinition(state.definition);
    definitionList = normalizeCredentialAttachments(current?.config.credentials, "definition.credentials") ?? [];
  }
  const native = await resolveNativeBindings(
    ctx,
    { definition: definitionList, agent: input.credentials !== undefined ? input.credentials : (state?.credentials as typeof input.credentials) },
    {
      network: policy.network !== undefined ? policy.network : state?.network,
      sandboxEnv: (policy.sandbox !== undefined ? policy.sandbox : state?.sandbox)?.env ?? null,
      previous: state?.egressSecrets,
    },
  );
  const ownRepos = new Set((state?.githubRepos ?? []).map((r) => r.id));
  const base = baseEgressSecrets !== undefined
    ? (baseEgressSecrets ?? [])
    : (state?.egressSecrets ?? []).filter((b) => b.facade !== "v2" && !(b.kind === "github" && ownRepos.has(b.credentialId)));
  return { previous: state?.egressSecrets ?? [], next: combineBindings(base, native) };
}

/** Records attach/detach credential audit events after `initAgent`. */
export async function recordAgentCredentialAudit(
  ctx: NativeCtx,
  actor: string,
  agentKey: string,
  previous: readonly EgressSecretBinding[],
  next: readonly EgressSecretBinding[],
): Promise<void> {
  for (const { action, binding } of attachmentChanges(previous, next)) {
    await recordAudit(ctx, {
      actor,
      action,
      credential: binding.key ?? binding.credentialId,
      credentialId: binding.credentialId,
      scope: `agent:${agentKey}`,
      env: binding.name,
    }).catch((error) => console.error({
      message: "credential audit write failed",
      error: error instanceof Error ? error.message : String(error),
    }));
  }
}

/** Resolves `verify` from input or definition fallback, restoring `"***"` placeholders if needed. */
export async function resolveAgentVerifySpec(
  inputVerify: AgentUpsertInput["verify"],
  defCfgVerify: AgentUpsertInput["verify"],
  existingState: () => Promise<Pick<AgentConfig, "verify"> | null>,
): Promise<RunVerifySpec | null | undefined> {
  const defVerify = defCfgVerify !== undefined ? normalizeRunVerify(defCfgVerify) : undefined;
  let resolvedVerify: RunVerifySpec | null | undefined =
    inputVerify !== undefined ? (inputVerify as RunVerifySpec | null) : defVerify;
  if (verifyHasRedactedValue(resolvedVerify)) {
    const existingVerify = (await existingState())?.verify;
    resolvedVerify = restoreVerifySpec(resolvedVerify, [existingVerify, defVerify]);
  }
  return resolvedVerify;
}

/** Builds the shared configuration payload passed into `AgentDO.initAgent`. */
export function buildAgentInitConfigFields(opts: {
  input: AgentUpsertInput;
  defCfg: AgentUpsertInput | null | undefined;
  policy: AgentPolicy;
  resolvedLanguage: string | null | undefined;
  resolvedMemoryStores: AgentMemoryStoreBinding[] | undefined;
  resolvedHistoryStores: AgentHistoryStoreBinding[] | undefined;
  normalizedInputCompactOnIdle: CompactOnIdleConfig | null | undefined;
  queueCfg: QueueModeConfig | undefined;
  dreamingCfg: DreamingConfig | undefined;
  resolvedVerify: RunVerifySpec | null | undefined;
  nativeCredentials?: { next: EgressSecretBinding[] };
  baseEgressSecrets?: EgressSecretBinding[] | null;
  normalizedGitHubRepos?: AgentGitHubRepoUpsert[] | null;
}): Omit<InitAgentIncoming, "id" | "tenantId" | "key" | "model" | "initialModel" | "followsDefault" | "defaultModel" | "repoId" | "lineage" | "branch"> {
  const {
    input,
    defCfg,
    policy,
    resolvedLanguage,
    resolvedMemoryStores,
    resolvedHistoryStores,
    normalizedInputCompactOnIdle,
    queueCfg,
    dreamingCfg,
    resolvedVerify,
    nativeCredentials,
    baseEgressSecrets,
    normalizedGitHubRepos,
  } = opts;
  const thinkingLevel = input.thinkingLevel !== undefined ? input.thinkingLevel : defCfg?.thinkingLevel;
  const toolIdentity = input.toolIdentity !== undefined ? input.toolIdentity : defCfg?.toolIdentity;
  const delegateRoster = input.delegateRoster !== undefined ? input.delegateRoster : defCfg?.delegateRoster;
  const workflowRoster = input.workflowRoster !== undefined ? input.workflowRoster : defCfg?.workflowRoster;
  const history = input.history !== undefined ? input.history : defCfg?.history;
  const delegate = input.delegate !== undefined ? input.delegate : defCfg?.delegate !== undefined ? normalizeDelegateConfig(defCfg.delegate) : undefined;

  return {
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    instructions: input.instructions ?? defCfg?.instructions,
    ...(resolvedLanguage !== undefined ? { language: resolvedLanguage } : {}),
    definition: input.definition,
    tools: input.tools ?? defCfg?.tools,
    mcpServers: input.mcpServers ?? defCfg?.mcpServers,
    toolIdentity,
    builtins: input.builtins ?? defCfg?.builtins,
    ...policy,
    skills: input.skills !== undefined ? input.skills : defCfg?.skills,
    ...(resolvedMemoryStores !== undefined ? { memoryStores: resolvedMemoryStores } : {}),
    ...(resolvedHistoryStores !== undefined ? { historyStores: resolvedHistoryStores } : {}),
    queue: queueCfg,
    spendLimitUsd: input.spendLimitUsd ?? defCfg?.spendLimitUsd,
    idleTtlSeconds: input.idleTtlSeconds ?? defCfg?.idleTtlSeconds,
    compactThresholdTokens:
      input.compactThresholdTokens !== undefined ? input.compactThresholdTokens : defCfg?.compactThresholdTokens,
    compactOnIdle:
      normalizedInputCompactOnIdle !== undefined
        ? normalizedInputCompactOnIdle
        : defCfg?.compactOnIdle !== undefined
          ? normalizeCompactOnIdleConfig(defCfg.compactOnIdle)
          : undefined,
    dreaming: dreamingCfg,
    ...(history !== undefined ? { history } : {}),
    browser:
      input.browser !== undefined
        ? input.browser
        : defCfg?.browser !== undefined && defCfg.browser !== null
          ? normalizeBrowserConfig(defCfg.browser)
          : undefined,
    runLimits: input.runLimits !== undefined ? input.runLimits : defCfg?.runLimits,
    webProviders: input.webProviders !== undefined ? input.webProviders : defCfg?.webProviders,
    search:
      input.search !== undefined
        ? input.search
        : defCfg?.search !== undefined && defCfg.search !== null
          ? normalizeSearchConfig(defCfg.search)
          : undefined,
    ...(delegateRoster !== undefined ? { delegateRoster } : {}),
    ...(delegate !== undefined ? { delegate } : {}),
    ...(workflowRoster !== undefined ? { workflowRoster } : {}),
    ...(resolvedVerify !== undefined ? { verify: resolvedVerify } : {}),
    ...(nativeCredentials
      ? { egressSecrets: nativeCredentials.next.length ? nativeCredentials.next : null }
      : baseEgressSecrets !== undefined
        ? { egressSecrets: baseEgressSecrets }
        : {}),
    ...(input.credentials !== undefined ? { credentials: input.credentials } : {}),
    ...(normalizedGitHubRepos !== undefined ? { githubRepos: normalizedGitHubRepos } : {}),
  };
}

/** Formats the normalized `sandbox` response block shared by `PUT /v2/agents/:key` and MCP `upsert_agent`. */
export function formatAgentSandboxView(config: Pick<AgentConfig, "sandbox" | "instanceType" | "vmIdleTimeoutS" | "vmPrewarm">, env: Env) {
  return {
    ...(config.sandbox ?? {}),
    instanceType: effectiveVmSize(config.instanceType, env),
    // Only when the agent set it: the default depends on the account (lib/vm-idle.ts).
    ...(config.vmIdleTimeoutS ? { idleTimeoutSeconds: config.vmIdleTimeoutS } : {}),
    // Only when explicitly set: absent defaults to `"auto"` (lib/vm-prewarm.ts).
    ...(config.vmPrewarm ? { prewarm: config.vmPrewarm } : {}),
  };
}
