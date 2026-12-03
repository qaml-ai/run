import { startAgentDeletion } from "../agent-deletion.ts";
import { getAgentStub } from "../agent-do.ts";
import type { parseRequestCredentials } from "../auth.ts";
import { normalizeBrowserConfig } from "../browser.ts";
import { ensureSandboxEnvironment } from "../camelfs/environments.ts";
import { mintAgentToken, openSecret, randomId, sealSecret, vaultSecret } from "../crypto.ts";
import {
  assertAgentPolicyStored,
  assertAgentPolicySupported,
  normalizeApprovalRequired,
  normalizeBuiltinTools,
  resolveAgentPolicy,
  splitSandboxInput,
} from "../lib/agent-policy.ts";
import { normalizeDelegateRoster } from "../lib/delegate-roster.ts";
import { assertEgressSecretsStored, type EgressSecretBinding } from "../lib/egress-secrets.ts";
import { languageInput, resolveUpsertLanguage } from "../lib/language.ts";
import { normalizeNetworkPolicy } from "../lib/network-policy.ts";
import { normalizeSandboxEnvironment } from "../lib/sandbox-env.ts";
import { effectiveVmSize, normalizeInstanceType } from "../lib/vm-size.ts";
import { normalizeWebTools } from "../lib/web-tool-policy.ts";
import { normalizeWorkspaceAccess } from "../lib/workspace-access.ts";
import { concreteModelId, DEFAULT_MODEL_ID } from "../pi/models.ts";
import { normalizeSearchConfig } from "../pi/web-search.ts";
import { normalizeSkillSelectors } from "../skills.ts";
import { getTenantStub } from "../tenant-do.ts";
import { correctDefaultModelSnapshot, isMissingRpcMethod } from "../tenant-rpc.ts";
import { ApiError, extractApiError, normalizeCompactOnIdleConfig, type AgentUpsertInput, type Env } from "../types.ts";

function createOnlyRpcError(error: unknown, method: string): never {
  if (isMissingRpcMethod(error, method)) {
    throw new ApiError(503, "create_only_unavailable", "Create-only writes aren't available on this account yet, so nothing was saved. Try again later today.");
  }
  throw error;
}

/** Options for `upsertKeyedAgent`: the route's create-only flag, and what the Managed Agents facade passes (see `compat/anthropic/routes.ts`). */
export interface UpsertKeyedAgentOptions {
  /** `If-None-Match: *`: claim a new key, or fail with `412 agent_exists` and write nothing (V2-L22). */
  createOnly?: boolean;
  /** The new agent's id, when the caller already created its Durable Object (`AgentDO.warm`). */
  candidateAgentId?: string;
  /** A compat document written with the index row; see `TenantDO.authorizeAndPrepareAgent`. */
  compatPut?: { namespace: string; id: string; parent?: string | null; doc: Record<string, unknown>; agentIdField: string };
  /** Called after the TenantDO step and after the AgentDO step (Server-Timing). */
  mark?: (step: "prepare" | "init") => void;
  /** The initial run's own spend limit (`input.prompt`); the OpenAI Agents facade's session `spend_control`. */
  initialRunSpendLimitUsd?: number;
  /**
   * The facades' `environment_variable` vault credentials for the agent's sandbox (`lib/egress-secrets.ts`): never
   * part of the public `/v2` input. Confirmed stored, like a sandbox policy.
   */
  egressSecrets?: EgressSecretBinding[] | null;
}

/**
 * `PUT /v2/agents/:key` after its credentials are parsed: the route and the Managed Agents facade both call this, so
 * the facade's session creation runs the same validation and authorization without a second HTTP pass.
 */
export async function upsertKeyedAgent(
  env: Env,
  executionCtx: Pick<ExecutionContext, "waitUntil">,
  creds: Awaited<ReturnType<typeof parseRequestCredentials>>,
  key: string,
  input: AgentUpsertInput,
  opts: UpsertKeyedAgentOptions = {},
): Promise<{ body: Record<string, unknown> & { id: string }; status: 200 | 201 }> {
  if (input.engine !== undefined && input.engine !== "pi") {
    throw new ApiError(400, "invalid_request", "`engine` must be 'pi'");
  }
  const normalizedInputLanguage =
    input.language !== undefined ? languageInput(input.language) : undefined;
  if (normalizedInputLanguage !== undefined) {
    input.language = normalizedInputLanguage;
  }
  if (input.skills !== undefined) {
    input.skills = normalizeSkillSelectors(input.skills);
  }
  if (input.approvalRequired !== undefined) {
    input.approvalRequired = normalizeApprovalRequired(input.approvalRequired);
  }
  if (input.builtinTools !== undefined) {
    input.builtinTools = normalizeBuiltinTools(input.builtinTools);
  }
  if (input.network !== undefined) {
    input.network = normalizeNetworkPolicy(input.network);
  }
  if (input.webTools !== undefined) {
    input.webTools = normalizeWebTools(input.webTools);
  }
  if (input.workspace !== undefined && input.workspace !== null) {
    input.workspace = normalizeWorkspaceAccess(input.workspace);
  }
  if (input.sandbox !== undefined) {
    // `sandbox` is the environment and the VM's instance type, set together (lib/agent-policy.ts splits them).
    const split = splitSandboxInput(input.sandbox);
    const environment = normalizeSandboxEnvironment(split.environment);
    const instanceType = normalizeInstanceType(split.instanceType, env);
    input.sandbox = environment || instanceType ? { ...environment, ...(instanceType ? { instanceType } : {}) } : null;
    if (environment && (env.CAMELFS_CONTAINER_URL || !env.CAMELFS_CONTAINER_DO)) {
      throw new ApiError(501, "environment_unsupported", "Sandbox environments (packages, setup) need the Cloudflare Containers backend with snapshots");
    }
  }
  if (input.delegateRoster !== undefined) {
    input.delegateRoster = normalizeDelegateRoster(input.delegateRoster);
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
    input.compactOnIdle !== undefined
      ? normalizeCompactOnIdleConfig(input.compactOnIdle)
      : undefined;
  if (normalizedInputCompactOnIdle !== undefined) {
    input.compactOnIdle = normalizedInputCompactOnIdle;
  }
  const identity = input.toolIdentity;
  if (identity !== undefined && (!identity || typeof identity.subject !== "string" || !identity.subject.trim() ||
    (identity.context !== undefined && (!identity.context || typeof identity.context !== "object" || Array.isArray(identity.context))))) {
    throw new ApiError(400, "invalid_tool_identity", "Tool identity needs a subject and optional context object");
  }
  const candidateAgentId = opts.candidateAgentId ?? randomId("agt", 8);
  const minted = await mintAgentToken(creds.tenantId, candidateAgentId);
  const candidateSealedToken = await sealSecret(minted.token, vaultSecret(env));

  const hasInitialPrompt = typeof input.prompt === "string";
  const preacquireRunId =
    hasInitialPrompt && input.whileRunning !== "steer" ? randomId("run", 8) : undefined;

  const tenantStub = getTenantStub(env, creds.tenantId);
  const params = {
    credKind: creds.kind,
    tokenHash: creds.kind === "admin" ? undefined : creds.tokenHash,
    agentIdFromToken: creds.kind === "agent" ? creds.agentId : undefined,
    key,
    input,
    defaultModel: env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID,
    candidateAgentId,
    candidateTokenHash: minted.tokenHash,
    candidateSealedToken,
    preacquireRunId,
    ...(opts.compatPut ? { compatPut: opts.compatPut } : {}),
  };
  const prep = opts.createOnly
    ? await tenantStub.authorizeAndPrepareNewAgent(params).catch(error => createOnlyRpcError(error, "authorizeAndPrepareNewAgent"))
    : await tenantStub.authorizeAndPrepareAgent(params);
  opts.mark?.("prepare");
  const agentStub = getAgentStub(env, prep.agentId);
  // A create-only PUT that fails after claiming the key removes the new agent again, so its retry can claim the key
  // (V2-L22); a plain PUT keeps the row and its retry completes the agent. The row goes only once the agent is marked
  // deleting (it then refuses every run, input and upsert, and its deletion Workflow finishes the rest) or when it
  // never stored a config (initAgent refused before writing: `beginDeletion` answers 404). Otherwise the key stays.
  const undoCreateOnly = async () => {
    if (prep.slotAcquired && preacquireRunId) await tenantStub.releaseSlot(preacquireRunId).catch(() => {});
    try {
      try {
        await startAgentDeletion(env, { tenantId: creds.tenantId, agentId: prep.agentId, agentKey: key });
      } catch (error) {
        if (extractApiError(error)?.status !== 404) throw error;
      }
      await tenantStub.deleteAgentIndex(prep.agentId);
    } catch (error) {
      console.error({
        message: "create-only cleanup failed",
        agentId: prep.agentId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  // Steps between the claim and initAgent that can refuse a definition's stored field (language, network).
  const afterClaim = async <T>(step: () => T): Promise<T> => {
    try {
      return step();
    } catch (error) {
      if (opts.createOnly && prep.created) await undoCreateOnly();
      throw error;
    }
  };

  const agentToken = prep.canReceiveAgentToken
    ? prep.created
      ? minted.token
      : prep.sealedToken
        ? await openSecret(prep.sealedToken, vaultSecret(env))
        : undefined
    : undefined;

  const defCfg = prep.definitionConfig;
  const resolvedLanguage = await afterClaim(() => resolveUpsertLanguage({
    inputLanguage: normalizedInputLanguage,
    definitionLanguage: defCfg?.language,
    created: prep.created,
  }));
  const queueCfg = input.queue
    ? { mode: input.queue.mode ?? "each", windowMs: input.queue.windowMs ?? 0 }
    : defCfg?.queue
      ? { mode: defCfg.queue.mode ?? "each", windowMs: defCfg.queue.windowMs ?? 0 }
      : undefined;
  const dreamingCfg = input.dreaming
    ? {
        enabled: input.dreaming.enabled ?? false,
        idleSeconds: input.dreaming.idleSeconds ?? 3600,
      }
    : defCfg?.dreaming
      ? {
          enabled: defCfg.dreaming.enabled ?? false,
          idleSeconds: defCfg.dreaming.idleSeconds ?? 3600,
        }
      : undefined;

  // The policy fields as the definition and the request resolve them (lib/agent-policy.ts): the policy check, the
  // stored config and the environment build all use these. Sandbox policies are confirmed before anything runs
  // (lib/sandbox-policy.ts): an unconfirmed one leaves nothing runnable. The agent's object is asked first, before any
  // config is written, and anything this upsert created is removed again if the stored config does not confirm it.
  const policy = await afterClaim(() => resolveAgentPolicy(env, defCfg, input));
  const undoUnconfirmed = async () => {
    if (opts.createOnly && prep.created) return undoCreateOnly();
    if (prep.slotAcquired && preacquireRunId) await tenantStub.releaseSlot(preacquireRunId).catch(() => {});
    if (prep.created) {
      await startAgentDeletion(env, { tenantId: creds.tenantId, agentId: prep.agentId }).catch(() => {});
      await tenantStub.deleteAgentIndex(prep.agentId).catch(() => {});
    }
  };
  try {
    if (policy.sandbox && (env.CAMELFS_CONTAINER_URL || !env.CAMELFS_CONTAINER_DO)) {
      throw new ApiError(501, "environment_unsupported", "Sandbox environments (packages, setup) need the Cloudflare Containers backend with snapshots");
    }
    await assertAgentPolicySupported(agentStub, policy);
  } catch (err) {
    await undoUnconfirmed();
    throw err;
  }

  let initResult: Awaited<ReturnType<ReturnType<typeof getAgentStub>["initAgent"]>>;
  const { model, followsDefault } = prep;
  try {
    initResult = await agentStub.initAgent(
      {
        id: prep.agentId,
        tenantId: prep.tenantId,
        key,
        model: input.model !== undefined || defCfg?.model !== undefined ? model : undefined,
        thinkingLevel: input.thinkingLevel !== undefined ? input.thinkingLevel : defCfg?.thinkingLevel,
        keyScope: input.keyScope !== undefined ? (input.keyScope?.trim() || null) : defCfg?.keyScope,
        initialModel: model,
        followsDefault,
        defaultModel: prep.defaultModel,
        instructions: input.instructions ?? defCfg?.instructions,
        ...(resolvedLanguage !== undefined ? { language: resolvedLanguage } : {}),
        definition: input.definition,
        tools: input.tools ?? defCfg?.tools,
        mcpServers: input.mcpServers ?? defCfg?.mcpServers,
        toolIdentity: identity,
        builtins: input.builtins ?? defCfg?.builtins,
        ...policy,
        skills: input.skills !== undefined ? input.skills : defCfg?.skills,
        queue: queueCfg,
        repoId: prep.repoId,
        lineage: prep.lineage,
        branch: prep.branch,
        spendLimitUsd: input.spendLimitUsd ?? defCfg?.spendLimitUsd,
        idleTtlSeconds: input.idleTtlSeconds ?? defCfg?.idleTtlSeconds,
        compactThresholdTokens:
          input.compactThresholdTokens !== undefined
            ? input.compactThresholdTokens
            : defCfg?.compactThresholdTokens,
        compactOnIdle:
          normalizedInputCompactOnIdle !== undefined
            ? normalizedInputCompactOnIdle
            : defCfg?.compactOnIdle !== undefined
              ? normalizeCompactOnIdleConfig(defCfg.compactOnIdle)
              : undefined,
        dreaming: dreamingCfg,
        browser:
          input.browser !== undefined
            ? input.browser
            : defCfg?.browser !== undefined && defCfg.browser !== null
              ? normalizeBrowserConfig(defCfg.browser)
              : undefined,
        search:
          input.search !== undefined
            ? input.search
            : defCfg?.search !== undefined && defCfg.search !== null
              ? normalizeSearchConfig(defCfg.search)
              : undefined,
        ...(input.delegateRoster !== undefined ? { delegateRoster: input.delegateRoster } : {}),
        ...(opts.egressSecrets !== undefined ? { egressSecrets: opts.egressSecrets } : {}),
      },
      hasInitialPrompt
        ? {
            input: {
              prompt: input.prompt!,
              idempotencyKey: input.idempotencyKey,
              whileRunning: input.whileRunning,
              wait: input.wait,
              outputSchema: input.outputSchema,
              maxSteps: input.maxSteps,
              supersedeInputs: input.supersedeInputs,
              ...(opts.initialRunSpendLimitUsd !== undefined ? { spendLimitUsd: opts.initialRunSpendLimitUsd } : {}),
            },
            hints: {
              runId: preacquireRunId,
              preacquiredSlot: prep.slotAcquired,
              defaultModel: prep.defaultModel,
              prefetchedProvider: prep.prefetchedProvider,
              prefetchedBilling: prep.billing,
              prefetchedBalanceUsd: prep.balanceUsd,
            },
          }
        : undefined,
    );
  } catch (err) {
    if (opts.createOnly && prep.created) {
      await undoCreateOnly();
    } else if (prep.slotAcquired && preacquireRunId) {
      executionCtx.waitUntil(tenantStub.releaseSlot(preacquireRunId).catch(() => {}));
    }
    throw err;
  }
  opts.mark?.("init");
  // The agent's object must have stored the sandbox policy it was given. An AgentDO still on code from before
  // network or workspace policies drops the field and would run unrestricted (lib/sandbox-policy.ts).
  try {
    assertAgentPolicyStored(policy, initResult.config);
    if (opts.egressSecrets !== undefined) assertEgressSecretsStored(opts.egressSecrets, initResult.config.egressSecrets);
  } catch (err) {
    await undoUnconfirmed();
    throw err;
  }
  // The environment builds once per account and image; saving the agent starts it (and retries a failed build).
  const sandboxStatus = initResult.config.sandbox
    ? await ensureSandboxEnvironment(env, initResult.config.tenantId, initResult.config.sandbox, initResult.config.network, { retry: input.sandbox !== undefined })
    : undefined;

  const snapshot = followsDefault ? await correctDefaultModelSnapshot(tenantStub, initResult.config) : undefined;
  return {
    body: {
      id: prep.agentId,
      key,
      ...(agentToken ? { agentToken } : {}),
      repoId: prep.repoId,
      branch: prep.branch,
      model: initResult.config.model,
      effectiveModel: snapshot ? concreteModelId(snapshot, env) : prep.effectiveModel,
      language: initResult.config.language ?? null,
      engine: "pi",
      created: prep.created,
      // The environment and the instance type the agent's VMs start at (the default when it names none).
      sandbox: { ...(initResult.config.sandbox ?? {}), instanceType: effectiveVmSize(initResult.config.instanceType, env) },
      ...(sandboxStatus ? { sandboxStatus } : {}),
      ...(initResult.run ? { run: initResult.run } : {}),
    },
    status: prep.created ? 201 : 200,
  };
}
