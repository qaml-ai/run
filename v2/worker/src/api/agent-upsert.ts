import { runApiSync } from "../effect/errors.ts";
import * as Schema from "effect/Schema";
import { startAgentDeletion } from "../agent-deletion.ts";
import { getAgentStub } from "../agent-do.ts";
import type { ParsedRequestCredentials } from "../auth.ts";
import { normalizeBrowserConfig } from "../browser.ts";
import { ensureSandboxEnvironment } from "../camelfs/environments.ts";
import { mintSealedAgentToken, openSecret, randomId, vaultSecret } from "../crypto.ts";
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
import { requestsDefaultModel } from "../starter-credit.ts";
import { getTenantStub } from "../tenant-do.ts";
import { correctDefaultModelSnapshot } from "../tenant-rpc.ts";
import { ApiError, extractApiError, normalizeCompactOnIdleConfig, type AgentUpsertInput, type Env } from "../types.ts";
import { createOnlyRpcError } from "./support.ts";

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

type TenantStub = ReturnType<typeof getTenantStub>;
type PrepareAgentParams = Parameters<TenantStub["authorizeAndPrepareAgent"]>[0];
type PreparedAgent = Omit<Awaited<ReturnType<TenantStub["authorizeAndPrepareAgent"]>>, "followsDefault"> & {
  followsDefault?: boolean;
};

export async function resolveTenantDefaultModel(env: Env, tenant: TenantStub): Promise<string> {
  return (await tenant.getMe()).defaultModel ?? env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID;
}

export function normalizeAgentField<K extends keyof AgentUpsertInput, T extends AgentUpsertInput[K]>(
  input: AgentUpsertInput,
  key: K,
  decode: (raw: unknown) => T,
  omitNull = false,
): T | undefined {
  const raw = input[key];
  if (raw === undefined) return undefined;
  const decoded = decode(raw);
  if (omitNull && decoded == null) delete input[key];
  else input[key] = decoded;
  return decoded;
}

const positiveThreshold = Schema.is(Schema.Finite.check(Schema.isGreaterThan(0)));

function compactThreshold(raw: unknown): number {
  if (!positiveThreshold(raw)) {
    throw new ApiError(400, "invalid_request", "`compactThresholdTokens` must be a positive number");
  }
  return Math.floor(raw);
}

export function agentQueueConfig(input: AgentUpsertInput["queue"]) {
  return input ? { mode: input.mode ?? "each", windowMs: input.windowMs ?? 0 } : undefined;
}

export function agentDreamingConfig(input: AgentUpsertInput["dreaming"]) {
  return input ? { enabled: input.enabled ?? false, idleSeconds: input.idleSeconds ?? 3600 } : undefined;
}

type HostedMcpCredentials = Extract<ParsedRequestCredentials, { kind: "tenant" }>
  | { kind: "oauth"; tenantId: string };

type UpsertResult = { body: Record<string, unknown> & { id: string }; status: 200 | 201 };

/** OAuth grants have already been authorized for tenant MCP. TenantDO's prepare RPC takes API keys and agent tokens. */
async function prepareOAuthAgent(
  env: Env,
  tenant: TenantStub,
  tenantId: string,
  params: Pick<PrepareAgentParams, "key" | "input" | "candidateAgentId" | "candidateTokenHash" | "candidateSealedToken">,
): Promise<Omit<PreparedAgent, "balanceUsd"> & { balanceUsd?: undefined }> {
  const { key, input, candidateAgentId, candidateTokenHash, candidateSealedToken } = params;
  let definitionConfig: AgentUpsertInput | null = null;
  if (input.definition) {
    const definition = await tenant.getDefinition(input.definition);
    if (!definition) throw new ApiError(404, "definition_not_found", `Definition '${input.definition}' not found`);
    definitionConfig = definition.config;
  }
  const existing = await tenant.resolveAgent(key);
  const agentId = existing?.id ?? candidateAgentId;
  const requestedModel = input.model ?? definitionConfig?.model ?? existing?.model;
  const followsDefault = requestsDefaultModel(requestedModel);
  const model = followsDefault ? await resolveTenantDefaultModel(env, tenant) : requestedModel!;
  const repoId = input.repoId !== undefined ? input.repoId : definitionConfig?.repoId ?? existing?.repoId ?? null;
  const branch = input.branch ?? definitionConfig?.branch ?? existing?.branch ?? "refs/heads/main";
  const lineage = repoId ? (await tenant.getRepo(repoId)).lineage : null;
  const definitionSlug = input.definition ?? existing?.definition ?? null;
  const keyScope = input.keyScope !== undefined ? input.keyScope : definitionConfig?.keyScope;
  await tenant.upsertAgentIndex({
    id: agentId,
    key,
    tokenHash: existing?.tokenHash ?? candidateTokenHash,
    sealedToken: existing?.sealedToken ?? candidateSealedToken,
    model: followsDefault ? "camelrun/default" : model,
    keyScope,
    repoId,
    branch,
    definitionSlug,
  });
  return {
    agentId, tenantId, model, followsDefault, repoId, lineage, branch, definitionSlug, definitionConfig,
    defaultModel: followsDefault ? model : undefined,
    keyScope: keyScope ?? null,
    created: !existing,
    canReceiveAgentToken: false,
    slotAcquired: false,
  };
}

/**
 * `PUT /v2/agents/:key` after its credentials are parsed: the route and the Managed Agents facade both call this, so
 * the facade's session creation runs the same validation and authorization without a second HTTP pass.
 */
export async function upsertKeyedAgent(
  env: Env,
  executionCtx: Pick<ExecutionContext, "waitUntil">,
  creds: ParsedRequestCredentials,
  key: string,
  input: AgentUpsertInput,
  opts: UpsertKeyedAgentOptions = {},
): Promise<UpsertResult> {
  return upsertAgent(env, executionCtx, creds, key, input, opts);
}

export function upsertHostedMcpAgent(
  env: Env,
  executionCtx: Pick<ExecutionContext, "waitUntil">,
  creds: HostedMcpCredentials,
  key: string,
  input: AgentUpsertInput,
): Promise<UpsertResult> {
  return upsertAgent(env, executionCtx, creds, key, input, {}, true);
}

async function upsertAgent(
  env: Env,
  executionCtx: Pick<ExecutionContext, "waitUntil">,
  creds: ParsedRequestCredentials | HostedMcpCredentials,
  key: string,
  input: AgentUpsertInput,
  opts: UpsertKeyedAgentOptions,
  hostedMcp = false,
): Promise<UpsertResult> {
  if (input.engine !== undefined && input.engine !== "pi") {
    throw new ApiError(400, "invalid_request", "`engine` must be 'pi'");
  }
  if (hostedMcp) normalizeAgentField(input, "skills", normalizeSkillSelectors);
  const normalizedInputLanguage = normalizeAgentField(input, "language", languageInput);
  if (!hostedMcp) normalizeAgentField(input, "skills", normalizeSkillSelectors);
  normalizeAgentField(input, "approvalRequired", (value) => runApiSync(normalizeApprovalRequired(value)));
  normalizeAgentField(input, "builtinTools", (value) => runApiSync(normalizeBuiltinTools(value)));
  normalizeAgentField(input, "network", normalizeNetworkPolicy);
  normalizeAgentField(input, "webTools", normalizeWebTools);
  if (input.workspace !== null) normalizeAgentField(input, "workspace", normalizeWorkspaceAccess);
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
  normalizeAgentField(input, "delegateRoster", (value) => runApiSync(normalizeDelegateRoster(value)));
  normalizeAgentField(input, "browser", normalizeBrowserConfig);
  normalizeAgentField(input, "search", normalizeSearchConfig);
  normalizeAgentField(input, "compactThresholdTokens", compactThreshold);
  const normalizedInputCompactOnIdle = hostedMcp
    ? undefined
    : normalizeAgentField(input, "compactOnIdle", normalizeCompactOnIdleConfig);
  const identity = input.toolIdentity;
  if (identity !== undefined && (!identity || typeof identity.subject !== "string" || !identity.subject.trim() ||
    (identity.context !== undefined && (!identity.context || typeof identity.context !== "object" || Array.isArray(identity.context))))) {
    throw new ApiError(400, "invalid_tool_identity", "Tool identity needs a subject and optional context object");
  }
  const candidateAgentId = opts.candidateAgentId ?? randomId("agt", 8);
  const { token, tokenHash: candidateTokenHash, sealedToken: candidateSealedToken } =
    await mintSealedAgentToken(env, creds.tenantId, candidateAgentId);

  const hasInitialPrompt = !hostedMcp && typeof input.prompt === "string";
  const preacquireRunId =
    hasInitialPrompt && input.whileRunning !== "steer" ? randomId("run", 8) : undefined;

  const tenantStub = getTenantStub(env, creds.tenantId);
  const candidate = { key, input, candidateAgentId, candidateTokenHash, candidateSealedToken };
  const prepare = () => {
    if (creds.kind === "oauth") return prepareOAuthAgent(env, tenantStub, creds.tenantId, candidate);
    const params = {
      ...candidate,
      credKind: creds.kind,
      tokenHash: creds.kind === "admin" ? undefined : creds.tokenHash,
      agentIdFromToken: creds.kind === "agent" ? creds.agentId : undefined,
      defaultModel: env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID,
      ...(hostedMcp ? {} : { preacquireRunId }),
      ...(opts.compatPut ? { compatPut: opts.compatPut } : {}),
    };
    return opts.createOnly
      ? tenantStub.authorizeAndPrepareNewAgent(params).catch(error => createOnlyRpcError(error, "authorizeAndPrepareNewAgent"))
      : tenantStub.authorizeAndPrepareAgent(params);
  };
  const prep = await prepare();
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

  const agentToken = !hostedMcp && prep.canReceiveAgentToken
    ? prep.created
      ? token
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
  const queue = agentQueueConfig(input.queue || defCfg?.queue);
  const dreaming = agentDreamingConfig(input.dreaming || defCfg?.dreaming);
  // The history tools are on unless opted out (`lib/agent-policy.ts`); only an explicit value is sent.
  const history = input.history !== undefined ? input.history : defCfg?.history;

  // The policy fields as the definition and the request resolve them (lib/agent-policy.ts): the policy check, the
  // stored config and the environment build all use these. Sandbox policies are confirmed before anything runs
  // (lib/sandbox-policy.ts): an unconfirmed one leaves nothing runnable. The agent's object is asked first, before any
  // config is written, and anything this upsert created is removed again if the stored config does not confirm it.
  const policy = await afterClaim(() => resolveAgentPolicy(env, defCfg, input));
  const undoUnconfirmed = async () => {
    if (opts.createOnly && prep.created) return undoCreateOnly();
    if (prep.slotAcquired && preacquireRunId) await tenantStub.releaseSlot(preacquireRunId).catch(() => {});
    if (prep.created) {
      const tenantId = hostedMcp ? prep.tenantId : creds.tenantId;
      await startAgentDeletion(env, { tenantId, agentId: prep.agentId }).catch(() => {});
      await tenantStub.deleteAgentIndex(prep.agentId).catch(() => {});
    }
  };
  try {
    if (!hostedMcp && policy.sandbox && (env.CAMELFS_CONTAINER_URL || !env.CAMELFS_CONTAINER_DO)) {
      throw new ApiError(501, "environment_unsupported", "Sandbox environments (packages, setup) need the Cloudflare Containers backend with snapshots");
    }
    await assertAgentPolicySupported(agentStub, policy, history);
  } catch (err) {
    await undoUnconfirmed();
    throw err;
  }

  let initResult: Awaited<ReturnType<ReturnType<typeof getAgentStub>["initAgent"]>>;
  const { model, followsDefault } = prep;
  try {
    const config: Parameters<typeof agentStub.initAgent>[0] = {
      id: prep.agentId,
      tenantId: prep.tenantId,
      key,
      model: input.model !== undefined || defCfg?.model !== undefined ? model : undefined,
      keyScope: input.keyScope !== undefined ? (input.keyScope?.trim() || null) : defCfg?.keyScope,
      initialModel: model,
      followsDefault,
      defaultModel: prep.defaultModel,
      instructions: input.instructions ?? defCfg?.instructions,
      ...(resolvedLanguage !== undefined ? { language: resolvedLanguage } : {}),
      definition: input.definition,
      tools: input.tools ?? defCfg?.tools,
      mcpServers: input.mcpServers ?? defCfg?.mcpServers,
      builtins: input.builtins ?? defCfg?.builtins,
      ...policy,
      skills: input.skills !== undefined ? input.skills : defCfg?.skills,
      queue,
      repoId: prep.repoId,
      lineage: prep.lineage,
      branch: prep.branch,
      spendLimitUsd: input.spendLimitUsd ?? defCfg?.spendLimitUsd,
      idleTtlSeconds: input.idleTtlSeconds ?? defCfg?.idleTtlSeconds,
      compactThresholdTokens: input.compactThresholdTokens ?? defCfg?.compactThresholdTokens,
      compactOnIdle: normalizedInputCompactOnIdle !== undefined
        ? normalizedInputCompactOnIdle
        : normalizeCompactOnIdleConfig(input.compactOnIdle !== undefined ? input.compactOnIdle : defCfg?.compactOnIdle),
      dreaming,
      ...(history !== undefined ? { history } : {}),
      // Hosted MCP keeps its existing config surface when it inherits a definition.
      ...(!hostedMcp && {
        thinkingLevel: input.thinkingLevel !== undefined ? input.thinkingLevel : defCfg?.thinkingLevel,
        toolIdentity: identity,
        browser: input.browser !== undefined
          ? input.browser
          : defCfg?.browser != null ? normalizeBrowserConfig(defCfg.browser) : undefined,
        search: input.search !== undefined
          ? input.search
          : defCfg?.search != null ? normalizeSearchConfig(defCfg.search) : undefined,
      }),
      ...(input.delegateRoster !== undefined ? { delegateRoster: input.delegateRoster } : {}),
      ...(opts.egressSecrets !== undefined ? { egressSecrets: opts.egressSecrets } : {}),
    };
    initResult = hostedMcp ? await agentStub.initAgent(config) : await agentStub.initAgent(
      config,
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
  const fields = {
    id: prep.agentId, key, repoId: prep.repoId, branch: prep.branch,
    model: initResult.config.model, language: initResult.config.language ?? null, created: prep.created,
  };
  const status = prep.created ? 201 : 200;
  if (hostedMcp) {
    if (followsDefault) await correctDefaultModelSnapshot(tenantStub, initResult.config);
    return { body: fields, status };
  }

  // The environment builds once per account and image; saving the agent starts it (and retries a failed build).
  const sandboxStatus = initResult.config.sandbox
    ? await ensureSandboxEnvironment(env, initResult.config.tenantId, initResult.config.sandbox, initResult.config.network, { retry: input.sandbox !== undefined })
    : undefined;

  const snapshot = followsDefault ? await correctDefaultModelSnapshot(tenantStub, initResult.config) : undefined;
  return {
    body: {
      id: fields.id,
      key,
      ...(agentToken ? { agentToken } : {}),
      repoId: fields.repoId,
      branch: fields.branch,
      model: fields.model,
      effectiveModel: snapshot ? concreteModelId(snapshot, env) : prep.effectiveModel,
      language: fields.language,
      engine: "pi",
      created: fields.created,
      // The environment and the instance type the agent's VMs start at (the default when it names none).
      sandbox: { ...(initResult.config.sandbox ?? {}), instanceType: effectiveVmSize(initResult.config.instanceType, env) },
      ...(sandboxStatus ? { sandboxStatus } : {}),
      ...(initResult.run ? { run: initResult.run } : {}),
    },
    status,
  };
}
