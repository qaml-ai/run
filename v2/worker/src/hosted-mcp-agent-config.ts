/**
 * Hosted MCP agent and definition configuration schemas, sanitization, thin adapters over core
 * normalization/lifecycle helpers, and UTF-8 byte-bounded `list_agents` / `definition_agents`.
 */
import * as z from "zod";
import { pickDefined } from "./lib/pick-defined.ts";
import type { AgentDO } from "./agent-do.ts";
import { startAgentDeletion } from "./agent-deletion.ts";
import type { RunCredentials } from "./agent-run-start.ts";
import {
  assertAgentHistoryStoresExist,
  buildAgentDreamingConfig,
  buildAgentInitConfigFields,
  buildAgentQueueConfig,
  formatAgentSandboxView,
  normalizeAgentUpsertInput,
  recordAgentCredentialAudit,
  resolveAgentHistoryStores,
  resolveAgentMemoryStores,
  resolveAgentNativeCredentials,
  resolveAgentVerifySpec,
  syncAgentHistoryStores,
  withoutGitHubRepos,
} from "./agent/config-upsert.ts";
import { getAgentStub } from "./agent/shared.ts";
import { normalizeRunLimitsConfig } from "./lib/run-limits.ts";
import { readAgentView } from "./agent/view.ts";
import { assertTenantScope } from "./auth.ts";
import { browserConfigSchema } from "./browser.ts";
import { ensureSandboxEnvironment } from "./camelfs/environments.ts";
import {
  assertCredentialsConfirmed,
  attachesCredential,
  credentialsUnconfirmed,
  normalizeCredentialAttachments,
} from "./credentials/native.ts";
import { mintAgentToken, randomId, sealSecret, vaultKeys } from "./crypto.ts";
import { parseIfNoneMatch, upsertDefinitionFor } from "./definitions.ts";
import {
  assertMcpCodingFieldsSupported,
  codingAgentFieldsSchema,
  githubReposFieldSchema,
  prepareMcpCodingFields,
  type McpCodingFields,
} from "./hosted-mcp-coding.ts";
import { BUILTIN_SUITES, resolveAgentPolicy, THINKING_LEVELS } from "./lib/agent-policy.ts";
import { isPreNativeBindingRejection, type EgressSecretBinding } from "./lib/egress-secrets.ts";
import { resolveUpsertLanguage } from "./lib/language.ts";
import { sandboxBuildSpec } from "./lib/sandbox-env.ts";
import { CREDENTIAL_SCOPES } from "./lib/scopes.ts";
import { assertModelNotRetired, concreteModelId, DEFAULT_MODEL_ID } from "./model-ids.ts";
import { MAX_RUN_REPLY_BYTES, MAX_WAIT_SECONDS, waitSecondsSchema } from "./run-poll.ts";
import { requestsDefaultModel } from "./starter-credit.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import {
  ApiError,
  extractApiError,
  type AgentUpsertInput,
  type AuthContext,
  type Env,
  type RpcStub,
} from "./types.ts";

type TenantStub = ReturnType<typeof getTenantStub>;

export { BUILTIN_SUITES, THINKING_LEVELS };

const utf8 = new TextEncoder();

const ifNoneMatchField = z.string().optional().describe('Set "*" for create-only (412)');

/**
 * Shared compact Zod raw shape reused across `upsert_definition`, `upsert_agent`, `start_agent`, and
 * `configure_agent` so `tools/list` avoids duplicating large nested object definitions. Runtime shape
 * validation is enforced strictly in `sanitizeMcpConfigInput` and shared core normalizers.
 */
export const sharedAgentConfigFields = {
  model: z.string().min(1).optional().describe("Omit for account default. Luna accepts starter credit."),
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
  instructions: z.string().optional(),
  language: z.string().nullable().optional().describe("BCP 47 tag or null"),
  builtins: z.array(z.string()).optional().describe("Include telemetry for account-wide read-only runs, issues and admission events."),
  builtinTools: z.array(z.string()).nullable().optional().describe("Allowlist incl. camelrun.decide and camelrun.extract. Null clears."),
  skills: z.array(z.string()).optional(),
  tools: z.array(z.unknown()).optional(),
  mcpServers: z.array(z.unknown()).optional(),
  approvalRequired: z.array(z.string()).optional(),
  toolIdentity: z.unknown().optional(),
  queue: z.unknown().optional(),
  dreaming: z.unknown().optional(),
  compactThresholdTokens: z.number().min(1).optional(),
  compactOnIdle: z.unknown().optional(),
  history: z.unknown().optional(),
  browser: browserConfigSchema.optional(),
  search: z.unknown().optional(),
  webProviders: z.unknown().optional().describe("enabled, order (context/firecrawl)"),
  webTools: z.unknown().optional().describe("Web domain policy"),
  workspace: z.unknown().optional(),
  sandbox: codingAgentFieldsSchema.sandbox,
  network: codingAgentFieldsSchema.network,
  memoryStores: z.unknown().optional(),
  historyStores: z.unknown().optional(),
  delegateRoster: z.unknown().optional(),
  delegate: z.unknown().optional(),
  workflowRoster: z.unknown().optional(),
  verify: z.unknown().optional(),
  credentials: z.unknown().optional().describe("Native credentials (API key only)"),
  runLimits: z.unknown().optional().describe("Run limits; null clears"),
  spendLimitUsd: z.number().min(0).optional(),
  idleTtlSeconds: z.number().min(0).optional()
    .describe("Accepted for compatibility; has no effect. Idle agents are never expired"),
  repoId: z.string().nullable().optional(),
  branch: z.string().min(1).optional(),
  keyScope: z.string().nullable().optional().describe("BYOK key scope"),
};

export const definitionUpsertFields = {
  slug: z.string().min(1).max(80).describe("Definition slug"),
  ifNoneMatch: ifNoneMatchField,
  secretsFrom: z.string().min(1).max(80).optional().describe("Copy redacted secrets from slug"),
  ...sharedAgentConfigFields,
};

export const agentUpsertFields = {
  key: z.string().min(1).max(80).describe("Agent key"),
  definition: z.string().optional().describe("Definition slug"),
  ifNoneMatch: ifNoneMatchField,
  ...sharedAgentConfigFields,
  ...githubReposFieldSchema,
};

export const startAgentFields = {
  actor: z.string().min(1).max(200).optional().describe("End-user actor ID (tenant API keys only)"),
  key: z.string().min(1).max(80).describe("Agent key"),
  message: z.string().min(1).describe("First prompt"),
  definition: z.string().optional().describe("Definition slug"),
  ifNoneMatch: ifNoneMatchField,
  wait: z.boolean().optional().describe(`Wait (max ${MAX_WAIT_SECONDS} s)`),
  waitSeconds: waitSecondsSchema.optional(),
  ...sharedAgentConfigFields,
  ...githubReposFieldSchema,
};

export const configureAgentFields = {
  ...sharedAgentConfigFields,
  systemPrompt: z.string().optional().describe("Legacy alias for instructions"),
  systemPromptAppend: z.string().optional().describe("Legacy append field; unsupported in v2. Use instructions for a complete replacement."),
  ...githubReposFieldSchema,
  expectedModel: z.string().min(1).optional().describe("CAS model"),
  expectedSpendLimitUsd: z.number().min(0).optional().describe("CAS spendLimitUsd"),
};

export const listAgentsOrderField = z.enum(["id", "recent"]).optional().describe("Order: recent or id");

const mcpCustomToolRuntimeSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  parameters: z.record(z.string(), z.unknown()).optional(),
  url: z.string().url().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  requiresApproval: z.boolean().optional(),
  deferred: z.boolean().optional(),
  async: z.boolean().optional(),
  callbackTimeoutMs: z.number().int().min(1_000).max(86_400_000).optional(),
  client: z.boolean().optional(),
  mutating: z.boolean().optional(),
  idempotent: z.boolean().optional(),
});

// Strips internal vaultOAuth/vaultWag keys so an MCP caller cannot forge vault credential bindings.
const mcpServerRuntimeSchema = z.object({
  name: z.string().min(1),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).optional(),
  deferred: z.boolean().optional(),
  auth: z.object({ type: z.literal("runtime"), tokenFormat: z.enum(["legacy", "rfc9068"]).optional() }).optional(),
  audience: z.string().optional(),
  allowTools: z.array(z.string()).optional(),
  denyTools: z.array(z.string()).optional(),
  mutatingTools: z.array(z.string()).optional(),
  idempotentTools: z.array(z.string()).optional(),
  readOnlyTools: z.array(z.string()).optional(),
});

const queueRuntimeSchema = z.object({
  mode: z.enum(["each", "batch"]).optional(),
  windowMs: z.number().int().min(0).optional(),
});

const dreamingRuntimeSchema = z.object({
  enabled: z.boolean().optional(),
  idleSeconds: z.number().int().min(0).optional(),
  instructions: z.string().optional(),
  budgetUsd: z.number().min(0).optional(),
});

const historyRuntimeSchema = z.object({
  enabled: z.boolean().optional(),
}).nullable();

function parseRuntime<T>(schema: z.ZodType<T>, value: unknown, field: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first?.path?.length ? `.${first.path.join(".")}` : "";
    throw new ApiError(400, "invalid_request", `Invalid \`${field}${path}\`: ${first?.message ?? "invalid value"}`);
  }
  return parsed.data;
}

/** Validates and sanitizes MCP config inputs before core normalization / persistence. */
export function sanitizeMcpConfigInput(raw: Record<string, unknown>): AgentUpsertInput {
  const cleaned = pickDefined(raw) as Record<string, unknown>;
  if (cleaned.runLimits !== undefined) cleaned.runLimits = normalizeRunLimitsConfig(cleaned.runLimits);
  if (cleaned.builtins !== undefined) {
    cleaned.builtins = parseRuntime(z.array(z.enum(BUILTIN_SUITES)), cleaned.builtins, "builtins");
  }
  if (cleaned.tools !== undefined) {
    cleaned.tools = parseRuntime(z.array(mcpCustomToolRuntimeSchema), cleaned.tools, "tools");
  }
  if (cleaned.mcpServers !== undefined) {
    cleaned.mcpServers = parseRuntime(z.array(mcpServerRuntimeSchema), cleaned.mcpServers, "mcpServers");
  }
  if (cleaned.queue !== undefined) {
    cleaned.queue = parseRuntime(queueRuntimeSchema, cleaned.queue, "queue");
  }
  if (cleaned.dreaming !== undefined) {
    cleaned.dreaming = parseRuntime(dreamingRuntimeSchema, cleaned.dreaming, "dreaming");
  }
  if (cleaned.history !== undefined) {
    cleaned.history = parseRuntime(historyRuntimeSchema, cleaned.history, "history");
  }
  if (cleaned.idleTtlSeconds !== undefined) {
    if (typeof cleaned.idleTtlSeconds !== "number" || !Number.isInteger(cleaned.idleTtlSeconds) || cleaned.idleTtlSeconds < 0) {
      throw new ApiError(400, "invalid_request", "`idleTtlSeconds` must be a non-negative integer");
    }
  }
  return cleaned as AgentUpsertInput;
}

/** Upserts a reusable agent definition over Hosted MCP using the shared REST core handler. */
export async function upsertMcpDefinition(
  env: Env,
  auth: AuthContext,
  args: { slug: string; ifNoneMatch?: string; secretsFrom?: string } & Record<string, unknown>,
) {
  const { slug, ifNoneMatch, secretsFrom, ...rest } = args;
  const cleaned = sanitizeMcpConfigInput(rest);
  if (auth.kind === "oauth" && cleaned.credentials !== undefined) {
    throw new ApiError(403, "forbidden", "OAuth sessions cannot manage native credentials");
  }
  const createOnly = parseIfNoneMatch(ifNoneMatch);
  return upsertDefinitionFor(env, auth, slug.trim(), cleaned, {
    createOnly,
    secretsFrom: secretsFrom?.trim() || undefined,
  });
}

export interface McpAgentConfigDeps {
  env: Env;
  auth: AuthContext;
  runCreds: RunCredentials;
  tenantStub: TenantStub;
  publicOrigin: string;
}

async function resolveDefaultModelChoice(env: Env, tenantStub: TenantStub, rawModel?: string) {
  const followsDefault = requestsDefaultModel(rawModel);
  const model = followsDefault
    ? (await tenantStub.getMe()).defaultModel ?? env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID
    : rawModel!.trim();
  return { followsDefault, model };
}

function assertNativeCredentialsAllowed(auth: AuthContext, credentials: AgentUpsertInput["credentials"]): void {
  if (auth.kind === "oauth" && credentials !== undefined) {
    throw new ApiError(403, "forbidden", "OAuth sessions cannot manage native credentials");
  }
  if (attachesCredential(normalizeCredentialAttachments(credentials))) {
    assertTenantScope(auth, CREDENTIAL_SCOPES, { disallowOAuth: true });
  }
}

function assertCloudflareSandboxSupported(env: Env, sandbox: AgentUpsertInput["sandbox"] | undefined): void {
  if (sandboxBuildSpec(sandbox) && (env.CAMELFS_CONTAINER_URL || !env.CAMELFS_CONTAINER_DO)) {
    throw new ApiError(
      501,
      "environment_unsupported",
      "Sandbox environments (packages, setup) need the Cloudflare Containers backend with snapshots",
    );
  }
}

async function prepareOAuthAgentUpsert(
  deps: McpAgentConfigDeps,
  opts: {
    trimmedKey: string;
    input: AgentUpsertInput;
    candidateAgentId: string;
    mintedTokenHash: string;
    candidateSealedToken: string;
    createOnly: boolean;
  },
) {
  const { env, auth, tenantStub } = deps;
  const { trimmedKey, input, candidateAgentId, mintedTokenHash, candidateSealedToken, createOnly } = opts;
  let defCfg: AgentUpsertInput | null = null;
  if (input.definition) {
    const def = await tenantStub.getDefinition(input.definition);
    if (!def) throw new ApiError(404, "definition_not_found", `Definition '${input.definition}' not found`);
    defCfg = def.config;
    // A connected app never wields the account's native credentials (as it cannot manage them).
    if (attachesCredential(normalizeCredentialAttachments(defCfg.credentials, "definition.credentials"))) {
      throw new ApiError(
        403,
        "forbidden",
        `Definition '${input.definition}' attaches credentials: OAuth sessions cannot create agents from it (use an API key)`,
      );
    }
  }
  const existing = await tenantStub.resolveAgent(trimmedKey);
  if (createOnly && existing) {
    throw new ApiError(412, "agent_exists", `Agent '${trimmedKey}' already exists`);
  }
  const created = !existing;
  if (created && !input.model && defCfg?.modelNeedsChoosing) {
    throw new ApiError(
      409,
      "model_required",
      `Definition '${input.definition}' came from camelRun v1 with model '${defCfg.modelNeedsChoosing}', which v2 does not offer. Choose a model for the definition or pass \`model\`.`,
    );
  }
  const agentId = existing?.id ?? candidateAgentId;
  const { followsDefault, model } = await resolveDefaultModelChoice(
    env,
    tenantStub,
    input.model ?? defCfg?.model ?? existing?.model,
  );
  if (created || input.model !== undefined || defCfg?.model !== undefined) {
    assertModelNotRetired(model, env);
  }
  const repoId = input.repoId !== undefined ? input.repoId : (defCfg?.repoId ?? existing?.repoId ?? null);
  const branch = input.branch ?? defCfg?.branch ?? existing?.branch ?? "refs/heads/main";
  const lineage = repoId ? (await tenantStub.getRepo(repoId)).lineage : null;
  const keyScope = input.keyScope !== undefined ? (input.keyScope?.trim() || null) : defCfg?.keyScope;
  await tenantStub.upsertAgentIndex({
    id: agentId,
    key: trimmedKey,
    tokenHash: existing?.tokenHash ?? mintedTokenHash,
    sealedToken: existing?.sealedToken ?? candidateSealedToken,
    model: followsDefault ? "camelrun/default" : model,
    keyScope,
    repoId,
    branch,
    definitionSlug: input.definition ?? existing?.definition ?? null,
  });
  return {
    agentId,
    tenantId: auth.tenantId,
    model,
    followsDefault,
    defaultModel: followsDefault ? model : undefined,
    repoId,
    lineage,
    branch,
    created,
    definitionConfig: defCfg,
    credentialScopeChecked: false,
    githubCredentialScopeChecked: false,
  };
}

/** Creates or updates a keyed agent over Hosted MCP with full config parity (never returning secrets). */
export async function upsertMcpAgent(
  deps: McpAgentConfigDeps,
  args: { key: string; ifNoneMatch?: string } & Record<string, unknown>,
) {
  const { env, auth, runCreds, tenantStub, publicOrigin } = deps;
  const { key, ifNoneMatch, ...rest } = args;
  const trimmedKey = key.trim();
  if (!trimmedKey) throw new ApiError(400, "invalid_request", "Agent key cannot be empty");
  const createOnly = parseIfNoneMatch(ifNoneMatch);

  const input = sanitizeMcpConfigInput(rest);
  assertNativeCredentialsAllowed(auth, input.credentials);
  // Coding fields (hosted-mcp-coding.ts): validated and their credentials resolved before claiming an agent key.
  const coding: McpCodingFields = await prepareMcpCodingFields(env, tenantStub, auth, publicOrigin, input);
  const normalized = normalizeAgentUpsertInput(env, input, { skipGitHubRepos: true, skipCoding: true });

  const candidateAgentId = randomId("agt", 8);
  const minted = await mintAgentToken(auth.tenantId, candidateAgentId);
  const candidateSealedToken = await sealSecret(minted.token, vaultKeys(env));

  const prepareParams = {
    origin: "mcp" as const,
    credKind: "tenant" as const,
    tokenHash: runCreds.kind === "tenant" ? runCreds.tokenHash : undefined,
    key: trimmedKey,
    input: withoutGitHubRepos(input),
    ...(coding.credentialRefs ? { githubCredentialRefs: true } : {}),
    defaultModel: env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID,
    candidateAgentId,
    candidateTokenHash: minted.tokenHash,
    candidateSealedToken,
  };

  const prep = runCreds.kind === "oauth"
    ? await prepareOAuthAgentUpsert(deps, {
        trimmedKey,
        input,
        candidateAgentId,
        mintedTokenHash: minted.tokenHash,
        candidateSealedToken,
        createOnly,
      })
    : createOnly
      ? await tenantStub.authorizeAndPrepareNewAgent(prepareParams)
      : await tenantStub.authorizeAndPrepareAgent(prepareParams);

  const defCfg = prep.definitionConfig;
  const agentStub = getAgentStub(env, prep.agentId);
  let cleaned = false;
  const cleanupClaim = async (deleteCreated = false) => {
    if (cleaned || !deleteCreated || !prep.created) return;
    cleaned = true;
    try {
      const started = await startAgentDeletion(env, {
        tenantId: prep.tenantId,
        agentId: prep.agentId,
        ...(createOnly ? { agentKey: trimmedKey } : {}),
      }).then(() => true, (err) => {
        if (extractApiError(err)?.status === 404) return true;
        console.error({
          message: "mcp upsert cleanup: agent deletion did not start",
          agentId: prep.agentId,
          error: err instanceof Error ? err.message : String(err),
        });
        return false;
      });
      if (started) await tenantStub.deleteAgentIndex(prep.agentId);
    } catch (error) {
      console.error({
        message: "mcp upsert cleanup failed",
        agentId: prep.agentId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  if (runCreds.kind !== "oauth") {
    const prepFlags = prep as { credentialScopeChecked?: boolean; githubCredentialScopeChecked?: boolean };
    if (
      (attachesCredential(input.credentials) && prepFlags.credentialScopeChecked !== true) ||
      (coding.credentialRefs && prepFlags.githubCredentialScopeChecked !== true)
    ) {
      await cleanupClaim(true);
      throw credentialsUnconfirmed("The account's object");
    }
  }

  let stateRead: Promise<Awaited<ReturnType<typeof agentStub.getState>> | null> | undefined;
  const existingState = () => {
    if (prep.created) return Promise.resolve(null);
    stateRead ??= agentStub.getState().catch((err: unknown) => {
      if (extractApiError(err)?.code === "agent_not_initialized") return null;
      throw err;
    });
    return stateRead;
  };

  let initResult: Awaited<ReturnType<typeof agentStub.initAgent>>;
  let nativeCredentials: { previous: EgressSecretBinding[]; next: EgressSecretBinding[] } | undefined;
  let credentialStep = false;
  try {
    await assertMcpCodingFieldsSupported(agentStub, coding);
    const resolvedLanguage = resolveUpsertLanguage({
      inputLanguage: normalized.normalizedInputLanguage,
      definitionLanguage: defCfg?.language,
      created: prep.created,
    });
    const queueCfg = buildAgentQueueConfig(input.queue, defCfg?.queue);
    const dreamingCfg = buildAgentDreamingConfig(input.dreaming, defCfg?.dreaming);
    const resolvedMemoryStores = await resolveAgentMemoryStores(
      env,
      tenantStub,
      normalized.normalizedMemoryStores,
      defCfg,
    );
    const policy = resolveAgentPolicy(env, defCfg, input);
    assertCloudflareSandboxSupported(env, policy.sandbox);

    const resolvedHistoryStores = resolveAgentHistoryStores(normalized.normalizedHistoryStores, defCfg);
    if (resolvedHistoryStores?.length) {
      await assertAgentHistoryStoresExist(env, prep.tenantId, tenantStub, resolvedHistoryStores);
    }

    nativeCredentials = await resolveAgentNativeCredentials(
      { env, tenantId: prep.tenantId, tenant: tenantStub },
      {
        input,
        defCfg,
        policy,
        created: prep.created,
        existingState,
        markCredentialStep: () => { credentialStep = true; },
      },
    );
    const resolvedVerify = await resolveAgentVerifySpec(input.verify, defCfg?.verify, existingState);

    initResult = await agentStub.initAgent({
      id: prep.agentId,
      tenantId: prep.tenantId,
      key: trimmedKey,
      initialModel: prep.model,
      followsDefault: prep.followsDefault,
      repoId: prep.repoId,
      lineage: prep.lineage,
      branch: prep.branch,
      keyScope: input.keyScope !== undefined ? (input.keyScope?.trim() || null) : defCfg?.keyScope,
      ...(input.model !== undefined || defCfg?.model !== undefined ? { model: prep.model } : {}),
      ...(prep.defaultModel !== undefined ? { defaultModel: prep.defaultModel } : {}),
      ...(input.definition !== undefined ? { definition: input.definition } : {}),
      ...buildAgentInitConfigFields({
        input,
        defCfg,
        policy,
        resolvedLanguage,
        resolvedMemoryStores,
        resolvedHistoryStores,
        normalizedInputCompactOnIdle: normalized.normalizedInputCompactOnIdle,
        queueCfg,
        dreamingCfg,
        resolvedVerify,
        nativeCredentials,
        normalizedGitHubRepos: coding.githubRepos,
      }),
    });
    if (nativeCredentials) assertCredentialsConfirmed(initResult.config, nativeCredentials.next, input.credentials);
  } catch (err) {
    const code = extractApiError(err)?.code;
    await cleanupClaim(
      createOnly ||
      credentialStep ||
      code === "redacted_value_unmatched" ||
      code === "github_repos_unavailable" ||
      code === "environment_unsupported" ||
      code === "history_store_not_found",
    );
    if (nativeCredentials && isPreNativeBindingRejection(err)) throw credentialsUnconfirmed();
    throw err;
  }

  if (nativeCredentials) {
    const actor = auth.keyId ? `key:${auth.keyId}` : auth.kind;
    await recordAgentCredentialAudit(
      { env, tenantId: prep.tenantId, tenant: tenantStub },
      actor,
      trimmedKey,
      nativeCredentials.previous,
      nativeCredentials.next,
    );
  }
  if (normalized.normalizedHistoryStores !== undefined || (prep.created && defCfg?.historyStores !== undefined)) {
    await syncAgentHistoryStores(
      env,
      initResult.config.tenantId,
      tenantStub,
      initResult.config.id,
      initResult.config.key,
      initResult.previousHistoryStores,
      initResult.config.historyStores,
    );
  }
  const buildSpec = sandboxBuildSpec(initResult.config.sandbox);
  const sandboxStatus = buildSpec
    ? await ensureSandboxEnvironment(env, initResult.config.tenantId, buildSpec, initResult.config.network, {
        retry: input.sandbox !== undefined,
      })
    : undefined;

  return {
    id: prep.agentId,
    key: trimmedKey,
    repoId: prep.repoId,
    branch: prep.branch,
    model: initResult.config.model,
    effectiveModel: initResult.config.model === "camelrun/default"
      ? (prep.defaultModel ?? (await tenantStub.getMe()).defaultModel ?? env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID)
      : concreteModelId(initResult.config.model, env),
    builtinTools: initResult.config.builtinTools ?? null,
    language: initResult.config.language ?? null,
    engine: "pi",
    created: prep.created,
    sandbox: formatAgentSandboxView(initResult.config, env),
    ...(sandboxStatus ? { sandboxStatus } : {}),
  };
}

/** Patches an existing keyed agent's configuration (including CAS `expectedModel` / `expectedSpendLimitUsd`). */
export async function configureMcpAgent(
  deps: McpAgentConfigDeps,
  target: {
    entry: NonNullable<Awaited<ReturnType<TenantStub["resolveAgent"]>>>;
    stub: RpcStub<AgentDO>;
  },
  rawPatch: Record<string, unknown>,
) {
  const { env, auth, tenantStub, publicOrigin } = deps;
  const { entry, stub } = target;
  if (Object.values(rawPatch).every((v) => v === undefined)) {
    throw new ApiError(400, "invalid_request", "Provide at least one configuration field to update");
  }

  const { expectedModel, expectedSpendLimitUsd, systemPrompt, systemPromptAppend, ...rest } = rawPatch;
  if (systemPromptAppend !== undefined) {
    throw new ApiError(400, "invalid_request", "`systemPromptAppend` is not supported in v2. Read the current instructions and use `instructions` or `systemPrompt` to replace them explicitly.");
  }
  if (systemPrompt !== undefined) {
    if (rest.instructions !== undefined && rest.instructions !== systemPrompt) {
      throw new ApiError(400, "invalid_request", "Use only one of `instructions` or `systemPrompt` when they differ");
    }
    rest.instructions = systemPrompt;
  }
  const input = sanitizeMcpConfigInput(rest);
  if (expectedModel !== undefined) {
    if (typeof expectedModel !== "string" || !expectedModel.trim() || typeof input.model !== "string" || !input.model.trim()) {
      throw new ApiError(400, "invalid_request", "`model` and `expectedModel` must be non-empty strings when using expectedModel");
    }
  }
  if (expectedSpendLimitUsd !== undefined) {
    if (
      typeof expectedSpendLimitUsd !== "number" ||
      !Number.isFinite(expectedSpendLimitUsd) ||
      expectedSpendLimitUsd < 0 ||
      typeof input.spendLimitUsd !== "number" ||
      !Number.isFinite(input.spendLimitUsd) ||
      input.spendLimitUsd < 0
    ) {
      throw new ApiError(400, "invalid_spend_limit", "Spend limits must be finite non-negative numbers");
    }
  }

  assertNativeCredentialsAllowed(auth, input.credentials);
  const coding = await prepareMcpCodingFields(env, tenantStub, auth, publicOrigin, input);
  const normalized = normalizeAgentUpsertInput(env, input, { skipGitHubRepos: true, skipCoding: true });
  await assertMcpCodingFieldsSupported(stub, coding);

  let cachedDefaultModel: string | undefined;
  const getDefaultModel = async () => {
    cachedDefaultModel ??= (await tenantStub.getMe()).defaultModel ?? env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID;
    return cachedDefaultModel;
  };
  const resolvePatchModel = async (raw: string) => {
    const followsDefault = requestsDefaultModel(raw);
    const model = followsDefault ? await getDefaultModel() : raw.trim();
    assertModelNotRetired(model, env);
    return { followsDefault, model };
  };

  // Validate repo, stores, sandbox, and model before applying any CAS or init mutation.
  let nextRepoId: string | null | undefined;
  let nextLineage: string | null | undefined;
  let nextBranch = input.branch?.trim() || undefined;
  if (input.repoId !== undefined) {
    if (input.repoId === null || input.repoId === "") {
      nextRepoId = null;
      nextLineage = null;
    } else {
      const repo = await tenantStub.getRepo(input.repoId.trim());
      nextRepoId = repo.repoId;
      nextLineage = repo.lineage;
      if (!nextBranch) nextBranch = repo.defaultRef;
    }
  }

  const resolvedMemoryStores = await resolveAgentMemoryStores(
    env,
    tenantStub,
    normalized.normalizedMemoryStores,
    undefined,
  );
  const resolvedHistoryStores = resolveAgentHistoryStores(normalized.normalizedHistoryStores, undefined);
  await assertAgentHistoryStoresExist(env, auth.tenantId, tenantStub, resolvedHistoryStores);

  const policy = resolveAgentPolicy(env, undefined, input);
  assertCloudflareSandboxSupported(env, policy.sandbox);

  const modelPatch = input.model !== undefined ? await resolvePatchModel(input.model) : undefined;

  let modelCas: { changed: boolean } | undefined;
  if (expectedModel !== undefined) {
    modelCas = await stub.updateModelIfIdle(
      modelPatch!.model,
      (expectedModel as string).trim(),
      input.keyScope === undefined ? undefined : (input.keyScope?.trim() || null),
      modelPatch!.followsDefault,
    );
  }
  let spendCas: { changed: boolean } | undefined;
  if (expectedSpendLimitUsd !== undefined) {
    spendCas = await stub.updateSpendLimitIfIdle(
      { tenantId: auth.tenantId, agentId: entry.id },
      input.spendLimitUsd!,
      expectedSpendLimitUsd as number,
    );
  }

  // Exclude fields already applied via CAS before deciding whether initAgent needs to run.
  const remaining: AgentUpsertInput = { ...input };
  if (expectedModel !== undefined) {
    delete remaining.model;
    delete remaining.keyScope;
  }
  if (expectedSpendLimitUsd !== undefined) {
    delete remaining.spendLimitUsd;
  }

  let existingRead: Promise<Awaited<ReturnType<typeof stub.getState>> | null> | undefined;
  const existingState = () => {
    existingRead ??= stub.getState().catch((err: unknown) => {
      if (extractApiError(err)?.code === "agent_not_initialized") return null;
      throw err;
    });
    return existingRead;
  };

  if (Object.keys(remaining).length > 0 || coding.githubRepos !== undefined) {
    const resolvedLanguage = resolveUpsertLanguage({
      inputLanguage: normalized.normalizedInputLanguage,
      definitionLanguage: undefined,
      created: false,
    });
    const queueCfg = buildAgentQueueConfig(remaining.queue, undefined);
    const dreamingCfg = buildAgentDreamingConfig(remaining.dreaming, undefined);
    const nativeCredentials = await resolveAgentNativeCredentials(
      { env, tenantId: auth.tenantId, tenant: tenantStub },
      { input: remaining, defCfg: undefined, policy, created: false, existingState },
    );
    const resolvedVerify = await resolveAgentVerifySpec(remaining.verify, undefined, existingState);

    let initResult: Awaited<ReturnType<typeof stub.initAgent>>;
    try {
      initResult = await stub.initAgent({
        id: entry.id,
        tenantId: auth.tenantId,
        key: entry.key,
        ...(remaining.model !== undefined && modelPatch
          ? { model: modelPatch.model, followsDefault: modelPatch.followsDefault }
          : {}),
        ...(remaining.keyScope !== undefined ? { keyScope: remaining.keyScope?.trim() || null } : {}),
        ...(nextRepoId !== undefined ? { repoId: nextRepoId, lineage: nextLineage ?? null } : {}),
        ...(nextBranch !== undefined ? { branch: nextBranch } : {}),
        ...buildAgentInitConfigFields({
          input: remaining,
          defCfg: undefined,
          policy,
          resolvedLanguage,
          resolvedMemoryStores,
          resolvedHistoryStores,
          normalizedInputCompactOnIdle: normalized.normalizedInputCompactOnIdle,
          queueCfg,
          dreamingCfg,
          resolvedVerify,
          nativeCredentials,
          normalizedGitHubRepos: coding.githubRepos,
        }),
      });
      if (nativeCredentials) assertCredentialsConfirmed(initResult.config, nativeCredentials.next, remaining.credentials);
    } catch (err) {
      if (nativeCredentials && isPreNativeBindingRejection(err)) throw credentialsUnconfirmed();
      throw err;
    }

    if (nativeCredentials) {
      const actor = auth.keyId ? `key:${auth.keyId}` : auth.kind;
      await recordAgentCredentialAudit(
        { env, tenantId: auth.tenantId, tenant: tenantStub },
        actor,
        entry.key,
        nativeCredentials.previous,
        nativeCredentials.next,
      );
    }
    if (normalized.normalizedHistoryStores !== undefined) {
      await syncAgentHistoryStores(
        env,
        initResult.config.tenantId,
        tenantStub,
        initResult.config.id,
        initResult.config.key,
        initResult.previousHistoryStores,
        initResult.config.historyStores,
      );
    }
    if (nextRepoId !== undefined || nextBranch !== undefined) {
      await tenantStub.updateAgentRepo(entry.id, initResult.config.repoId, initResult.config.branch);
    }
    const buildSpec = sandboxBuildSpec(initResult.config.sandbox);
    if (buildSpec) {
      await ensureSandboxEnvironment(env, initResult.config.tenantId, buildSpec, initResult.config.network, {
        retry: remaining.sandbox !== undefined,
      });
    }
  }

  const shouldResolveDefault = modelPatch?.followsDefault || entry.model === "camelrun/default";
  const view = await readAgentView(env, stub, {
    defaultModel: shouldResolveDefault ? await getDefaultModel() : undefined,
  });
  if (modelCas || spendCas) {
    return { ...view, changed: Boolean(modelCas?.changed || spendCas?.changed) };
  }
  return view;
}

function jsonUtf8Bytes(value: unknown): number {
  return utf8.encode(JSON.stringify(value)).byteLength;
}

/** Lists agents for MCP (`list_agents` / `definition_agents`), keeping `failures24h` and bounding output <= 40 KB. */
export async function listMcpAgentsPage(
  tenantStub: TenantStub,
  opts: {
    limit?: number;
    cursor?: string;
    order?: "id" | "recent";
    prefix?: string;
    definitionId?: string;
    includeDefinitionId?: boolean;
  },
  parseCursor: (cursor?: string) => number,
) {
  const pageLimit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
  const offset = parseCursor(opts.cursor);
  const cleanDef = opts.definitionId?.trim() || undefined;
  const page = await tenantStub.listAgents({
    limit: pageLimit,
    cursor: offset > 0 ? String(offset) : undefined,
    order: opts.order,
    prefix: opts.prefix?.trim() || undefined,
    definitionId: cleanDef,
  });
  const rawAgents = Array.isArray(page.agents) ? page.agents.slice(0, pageLimit) : [];
  const baseTotal = typeof page.total === "number" ? page.total : undefined;

  const buildPayload = (agentsSlice: unknown[], truncated: boolean) => {
    const count = agentsSlice.length;
    const rawNext = typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : undefined;
    const hasMore = truncated
      ? (baseTotal !== undefined ? offset + count < baseTotal : true)
      : Boolean(rawNext);
    const nextCursor = hasMore ? (truncated ? String(offset + count) : rawNext) : undefined;
    return {
      ...(opts.includeDefinitionId && cleanDef ? { definitionId: cleanDef } : {}),
      ...(baseTotal !== undefined ? { total: baseTotal } : {}),
      ...(page.failures24h !== undefined ? { failures24h: page.failures24h } : {}),
      ...(nextCursor ? { nextCursor } : {}),
      ...(truncated ? { truncated: true } : {}),
      agents: agentsSlice,
    };
  };

  const full = buildPayload(rawAgents, false);
  if (jsonUtf8Bytes(full) <= MAX_RUN_REPLY_BYTES) return full;

  let lo = 1;
  let hi = rawAgents.length;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (jsonUtf8Bytes(buildPayload(rawAgents.slice(0, mid), mid < rawAgents.length)) <= MAX_RUN_REPLY_BYTES) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best >= 1) return buildPayload(rawAgents.slice(0, best), best < rawAgents.length);

  // Even a single entry exceeded 40 KB (e.g. a huge providerError string): trim its error field so cursors still advance.
  const first = rawAgents[0];
  if (first && typeof first === "object") {
    const copy = structuredClone(first) as unknown as Record<string, unknown>;
    const lr = copy.latestRun as { error?: { providerError?: unknown } } | undefined;
    if (lr?.error?.providerError !== undefined) lr.error.providerError = "[truncated]";
    const single = buildPayload([copy], rawAgents.length > 1);
    if (jsonUtf8Bytes(single) <= MAX_RUN_REPLY_BYTES) return single;
  }
  return buildPayload([], rawAgents.length > 0);
}
