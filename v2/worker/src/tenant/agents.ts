import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite } from "../effect/do-sqlite.ts";
import { offsetPageOptions, readOffsetPage, type TenantState, ensureSql, neverInitialized } from "./runtime.ts";
import { BROWSER_TENANT_SESSION_LIMIT_DEFAULT } from "../browser.ts";
import { isRunReport, type RunReport } from "../pi/run-report-outbox.ts";
import { headerSealState, needsHeaderSealing, openConfigHeaders, sealConfigHeaders } from "../lib/tool-header-seal.ts";
import { languageInput } from "../lib/language.ts";
import { assertScope, canReceiveAgentToken } from "../lib/scopes.ts";
import { requestsDefaultModel, type PlatformBilling } from "../starter-credit.ts";
import { concreteModelId, getProviderLookupCandidates } from "../pi/models.ts";
import { assertModelNotRetired } from "../model-availability.ts";
import { foldAgentKey, prefixRangeEnd } from "../lib/agent-key-prefix.ts";
import { ApiError, extractApiError, normalizeCompactOnIdleConfig, type AgentUpsertInput, type AuthContext, type ProviderCredentials } from "../types.ts";
import { type TenantProfile, requireProfile, readProfileOrNull, recordFirstApiKeyRun } from "./accounts.ts";
import { type SealedProviderRow, type VerifiedApiKey, findSealedProviderRow, openProviderCredentials, readCredentialProfile, verifyAgentTokenSync, verifyApiKeySync } from "./keys.ts";
import { starterModelSettings } from "./ledger.ts";
import { compatPutSync } from "./compat.ts";
import { ensureAbuseIdentity } from "./abuse.ts";
import { BadRequestError, UnauthorizedError, ForbiddenError, NotFoundError, ConflictError, RateLimitError, isDomainError, toApiError } from "../effect/errors.ts";

export interface AgentIndexEntry {
  id: string;
  tenantId: string;
  key: string;
  tokenHash: string;
  sealedToken: string;
  model: string;
  keyScope?: string | null;
  repoId: string | null;
  branch: string;
  definition: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AgentListEntry {
  effectiveModel?: string;
  keyScope?: string | null;
  id: string;
  key: string;
  model: string;
  repoId: string | null;
  branch: string;
  definition: string | null;
  running: boolean;
  createdAt: number;
  updatedAt: number;
  latestRun: {
    id: string;
    status: RunReport["status"];
    at: number;
    error?: { code: string; providerError?: string };
  } | null;
  needsInput: boolean;
}

export interface AgentListOptions {
  order?: "recent" | "id";
  limit?: number;
  cursor?: string;
  prefix?: string;
  definitionId?: string;
}

export interface AgentListPage {
  agents: Array<AgentListEntry & { failedRuns24h: number }>;
  nextCursor?: string;
  total: number;
  failures24h: { runs: number; agents: number };
}

export function extractAgentFeatureKeys(input: {
  builtins?: unknown;
  skills?: unknown;
  mcpServers?: unknown;
  tools?: unknown;
  repoId?: string | null;
}): string[] {
  const keys = new Set<string>();
  if (Array.isArray(input.builtins)) {
    for (const item of input.builtins) {
      if (typeof item === "string" && item.trim()) keys.add(item.trim());
    }
  }
  if (Array.isArray(input.skills) && input.skills.length > 0) {
    keys.add("skills");
  }
  if (Array.isArray(input.mcpServers) && input.mcpServers.length > 0) {
    keys.add("mcp");
  }
  if (Array.isArray(input.tools) && input.tools.length > 0) {
    keys.add("app_tools");
  }
  if (input.repoId) {
    keys.add("workspace");
  }
  return [...keys].sort();
}

// Definitions

const DefinitionRow = Schema.Struct({
  slug: Schema.String,
  config_json: Schema.String,
  created_at: Schema.Number,
  updated_at: Schema.Number,
});

function normalizeDefinitionConfig(runtime: TenantState, config: AgentUpsertInput): AgentUpsertInput {
  const normalizedConfig: AgentUpsertInput = { ...config };
  if (normalizedConfig.language !== undefined) {
    const normalizedLanguage = languageInput(normalizedConfig.language);
    if (normalizedLanguage === null) {
      delete normalizedConfig.language;
    } else {
      normalizedConfig.language = normalizedLanguage;
    }
  }
  if (normalizedConfig.compactOnIdle !== undefined) {
    const normalized = normalizeCompactOnIdleConfig(normalizedConfig.compactOnIdle);
    if (normalized === null || normalized === undefined) {
      delete normalizedConfig.compactOnIdle;
    } else {
      normalizedConfig.compactOnIdle = normalized;
    }
  }
  // A definition's model is every new agent's default: a retired one is refused here, not at each agent's first run.
  assertModelNotRetired(normalizedConfig.model, runtime.env);
  return normalizedConfig;
}

type DefinitionWriteResult = { slug: string; config: AgentUpsertInput; updatedAt: number };

export async function upsertDefinition(runtime: TenantState, slug: string, config: AgentUpsertInput): Promise<DefinitionWriteResult> {
  return writeDefinition(runtime, slug, config, false);
}

/** `PUT /v2/definitions/:slug` with `If-None-Match: *` (V2-L22): an existing slug is `412 definition_exists`. */
export async function createDefinition(runtime: TenantState, slug: string, config: AgentUpsertInput): Promise<DefinitionWriteResult> {
  return writeDefinition(runtime, slug, config, true);
}

async function writeDefinition(runtime: TenantState, slug: string, config: AgentUpsertInput, createOnly: boolean): Promise<DefinitionWriteResult> {
  const { id: tenantId } = requireProfile(runtime);
  const stored = await sealConfigHeaders(runtime.env, tenantId, normalizeDefinitionConfig(runtime, config));
  // The check and insert run without an await, so two create-only PUTs for one slug get one 412.
  if (createOnly && runtime.exec("SELECT 1 FROM definitions WHERE slug = ?1 LIMIT 1", slug).length) {
    throw new ApiError(412, "definition_exists", `Definition '${slug}' already exists`);
  }
  const now = runtime.now();
  const update = createOnly ? "" : `ON CONFLICT(slug) DO UPDATE SET config_json = excluded.config_json,
    updated_at = excluded.updated_at, headers_sealed_by = excluded.headers_sealed_by`;
  runtime.sql.exec(
    `INSERT INTO definitions (slug, config_json, created_at, updated_at, headers_sealed_by)
     VALUES (?1, ?2, ?3, ?3, ?4) ${update}`,
    slug, JSON.stringify(stored), now, headerSealState(stored),
  );
  return { slug, config: await openConfigHeaders(runtime.env, requireProfile(runtime).id, stored), updatedAt: now };
}

/**
 * A stored definition as an RPC result carries it: header values opened, so no sealed value leaves this object (an
 * AgentDO still on code from before sealing could not open one). A row from before sealing is sealed in place
 * first (lazy migration, V2-L16), unless a write changed it meanwhile.
 */
async function definitionForRpc(runtime: TenantState, tenantId: string, row: typeof DefinitionRow.Type) {
  const config = JSON.parse(row.config_json) as AgentUpsertInput;
  if (needsHeaderSealing(runtime.env, config)) {
    const sealed = await sealConfigHeaders(runtime.env, tenantId, config);
    runtime.sql.exec(
      `UPDATE definitions SET config_json = ?2, headers_sealed_by = ?3 WHERE slug = ?1 AND config_json = ?4`,
      row.slug, JSON.stringify(sealed), headerSealState(sealed), row.config_json,
    );
  }
  return {
    slug: row.slug,
    config: await openConfigHeaders(runtime.env, tenantId, config),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function getDefinition(runtime: TenantState, slug: string): Promise<(DefinitionWriteResult & { createdAt: number }) | null> {
  const profile = readProfileOrNull(runtime);
  if (!profile) return null;
  const row = runtime.queryOne(DefinitionRow, "SELECT slug, config_json, created_at, updated_at FROM definitions WHERE slug = ?1 LIMIT 1", slug);
  return row ? definitionForRpc(runtime, profile.id, row) : null;
}

export async function listDefinitions(runtime: TenantState): Promise<Array<DefinitionWriteResult & { createdAt: number }>> {
  const { id } = requireProfile(runtime);
  const rows = runtime.queryDecoded(DefinitionRow, "SELECT slug, config_json, created_at, updated_at FROM definitions ORDER BY slug ASC");
  return Promise.all(rows.map(row => definitionForRpc(runtime, id, row)));
}

export async function deleteDefinition(runtime: TenantState, slug: string): Promise<boolean> {
  requireProfile(runtime);
  return runtime.sql.exec("DELETE FROM definitions WHERE slug = ?1", slug).rowsWritten > 0;
}

const AgentIndexRow = Schema.Struct({
  id: Schema.String,
  agent_key: Schema.String,
  token_hash: Schema.String,
  sealed_token: Schema.String,
  model: Schema.String,
  key_scope: Schema.optionalKey(Schema.NullOr(Schema.String)),
  repo_id: Schema.NullOr(Schema.String),
  branch: Schema.String,
  definition_slug: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  updated_at: Schema.Number,
});

export function resolveAgentSync(runtime: TenantState, profile: TenantProfile, idOrKey: string): AgentIndexEntry | null {
  const row = runtime.queryOne(AgentIndexRow, "SELECT * FROM agents_index WHERE id = ?1 OR agent_key = ?1 LIMIT 1", idOrKey);
  if (!row) return null;
  return {
    id: row.id,
    tenantId: profile.id,
    key: row.agent_key,
    tokenHash: row.token_hash,
    sealedToken: row.sealed_token,
    model: row.model,
    keyScope: row.key_scope ?? null,
    repoId: row.repo_id,
    branch: row.branch,
    definition: row.definition_slug,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function resolveAgent(runtime: TenantState, idOrKey: string): Promise<AgentIndexEntry | null> {
  const profile = readProfileOrNull(runtime);
  if (!profile) return null;
  return resolveAgentSync(runtime, profile, idOrKey);
}

interface PrepareRequest {
  credKind: "tenant" | "agent" | "admin";
  tokenHash?: string;
  agentIdFromToken?: string;
  defaultModel: string;
  preacquireRunId?: string;
}

interface PrepareAgentParams extends PrepareRequest {
  key: string;
  input: AgentUpsertInput;
  candidateAgentId: string;
  candidateTokenHash: string;
  candidateSealedToken: string;
  /**
   * A compat document written in the same transaction as the index row (a Managed Agents session), with the
   * resolved agent id at `agentIdField`. Refused (409) unless the agent is new.
   */
  compatPut?: { namespace: string; id: string; parent?: string | null; doc: Record<string, unknown>; agentIdField: string };
}

interface PreparedAgent {
  tenantId: string;
  balanceUsd: number;
  billing?: PlatformBilling;
  created: boolean;
  agentId: string;
  canReceiveAgentToken: boolean;
  sealedToken?: string;
  effectiveModel?: string;
  followsDefault?: true;
  defaultModel?: string;
  model: string;
  keyScope: string | null;
  repoId: string | null;
  lineage: string | null;
  branch: string;
  definitionSlug: string | null;
  definitionConfig: AgentUpsertInput | null;
  slotAcquired: boolean;
  prefetchedProvider?: { model: string; keyScope?: string | null; credentials: ProviderCredentials | null };
}

/**
 * Single-RPC fast path for `PUT /v2/agents/:key`:
 * verifies tenant API key + loads optional definition & repo + upserts `agents_index`
 * inside one `transactionSync()`, plus pre-reads provider secret if `preacquireRunId` is set.
 */
export async function authorizeAndPrepareAgent(runtime: TenantState, params: PrepareAgentParams): Promise<PreparedAgent> {
  return prepareAgentUpsert(runtime, params, false);
}

/**
 * The create-only form of `authorizeAndPrepareAgent`, for `If-None-Match: *` (V2-L22): an existing key or id is
 * `412 agent_exists`, checked in the same transaction that claims the key, so nothing is written. A separate name,
 * so a Worker never asks an older TenantDO for create-only and gets an upsert.
 */
export async function authorizeAndPrepareNewAgent(runtime: TenantState, params: PrepareAgentParams): Promise<PreparedAgent> {
  return prepareAgentUpsert(runtime, params, true);
}

function runBilling(runtime: TenantState, profile: TenantProfile, starterCreditUsd: number): PlatformBilling {
  return {
    balanceUsd: profile.balanceUsd,
    monthlyCapUsd: profile.monthlyCapUsd,
    billingMode: profile.billingMode,
    hardMonthlyCap: profile.hardMonthlyCap,
    starterCreditUsd,
    monthSpendUsd: runtime.rpc.getMonthSpendUsd(),
  };
}

function requireAgentCredential(runtime: TenantState, profile: TenantProfile, params: PrepareRequest) {
  const token = verifyAgentTokenSync(runtime, profile, params.agentIdFromToken ?? "", params.tokenHash ?? "");
  if (!token) throw new UnauthorizedError({ code: "unauthorized", message: "Invalid agent token" });
  return token;
}

function requireTenantCredential(runtime: TenantState, profile: TenantProfile, params: PrepareRequest): VerifiedApiKey {
  const key = verifyApiKeySync(runtime, profile, params.tokenHash ?? "");
  if (!key) throw new UnauthorizedError({ code: "unauthorized", message: "Invalid API key" });
  return key;
}

async function prepareAgentUpsert(runtime: TenantState, params: PrepareAgentParams, createOnly: boolean): Promise<PreparedAgent> {
  const profile = readCredentialProfile(runtime);
  if (!profile) {
    throw new UnauthorizedError({ code: "unauthorized", message: "Invalid API key" });
  }

  if (params.credKind === "agent") {
    requireAgentCredential(runtime, profile, params);
    throw new ForbiddenError({ code: "forbidden", message: "Agent-scoped tokens cannot access tenant management routes" });
  }

  // The HTTP boundary verifies the admin secret before making this RPC.
  let allowAgentToken = true;
  let verifiedKey: VerifiedApiKey | null = null;
  if (params.credKind !== "admin") {
    verifiedKey = requireTenantCredential(runtime, profile, params);
    const callerAuth: AuthContext = { kind: "tenant", ...verifiedKey.auth };
    assertScope(callerAuth, "agent:admin");
    if (params.preacquireRunId || typeof params.input.prompt === "string") {
      assertScope(callerAuth, "agent:run");
    }
    allowAgentToken = canReceiveAgentToken(callerAuth);
  }

  const settings = starterModelSettings(runtime, profile, params.defaultModel);
  const txResult = runtime.transactionSync(() => {
    let defCfg: AgentUpsertInput | null = null;
    if (params.input.definition) {
      const defRow = runtime.sql
        .exec<{ config_json: string }>(
          `SELECT config_json FROM definitions WHERE slug = ?1 LIMIT 1`,
          params.input.definition,
        )
        .toArray()[0];
      if (!defRow) {
        throw new NotFoundError({ code: "definition_not_found", message: `Definition '${params.input.definition}' not found` });
      }
      defCfg = JSON.parse(defRow.config_json) as AgentUpsertInput;
    }

    const existing = resolveAgentSync(runtime, profile, params.key);
    if (createOnly && existing) throw new ApiError(412, "agent_exists", `Agent '${params.key}' already exists`);
    const created = !existing;
    if (created && !params.input.model && defCfg?.modelNeedsChoosing) {
      throw new ConflictError({ code: "model_required", message: `Definition '${params.input.definition}' came from camelRun v1 with model '${defCfg.modelNeedsChoosing}', which v2 does not offer. Choose a model for the definition or pass \`model\`.` });
    }
    const agentId = existing?.id ?? params.candidateAgentId;
    const tokenHash = existing?.tokenHash ?? params.candidateTokenHash;
    const sealedToken = existing?.sealedToken ?? params.candidateSealedToken;

    const requestedModel = params.input.model ?? defCfg?.model ?? existing?.model;
    const followsDefault = requestsDefaultModel(requestedModel);
    const model = followsDefault ? settings.defaultModel : requestedModel!;
    const concrete = concreteModelId(model, { DEFAULT_MODEL: params.defaultModel });
    // A create, or an update that names a model (itself or through its definition), on a model its provider retired
    // is refused before anything is written. An update that leaves a retired model alone (to change its model
    // elsewhere, or anything else) goes through; that agent's runs fail with model_retired until its model changes.
    if (created || params.input.model !== undefined || defCfg?.model !== undefined) assertModelNotRetired(concrete);
    const configuredScope = params.input.keyScope !== undefined ? params.input.keyScope : defCfg?.keyScope;
    const keyScope = configuredScope === undefined ? existing?.keyScope ?? null : configuredScope?.trim() || null;
    const repoId =
      params.input.repoId !== undefined
        ? params.input.repoId
        : (defCfg?.repoId ?? existing?.repoId ?? null);
    const branch = params.input.branch ?? defCfg?.branch ?? existing?.branch ?? "refs/heads/main";
    const definitionSlug = params.input.definition ?? existing?.definition ?? null;

    let lineage: string | null = null;
    if (repoId) {
      const repoRow = runtime.sql
        .exec<{ lineage: string }>(`SELECT lineage FROM repos WHERE id = ?1 LIMIT 1`, repoId)
        .toArray()[0];
      if (!repoRow) {
        throw new NotFoundError({ code: "repo_not_found", message: `Repository '${repoId}' not found` });
      }
      lineage = repoRow.lineage;
    }

    // A builtin whose binding this runtime lacks is refused at upsert, not silently left out of the agent's tools.
    const requestedBuiltins = params.input.builtins ?? defCfg?.builtins;
    if (Array.isArray(requestedBuiltins) && requestedBuiltins.includes("codemode") && !runtime.env.CODEMODE_SANDBOX) {
      throw new BadRequestError({ code: "builtin_unavailable", message: "Builtin 'codemode' is not available on this runtime (no CODEMODE_SANDBOX binding)" });
    }

    const hasExplicitFeatures =
      params.input.builtins !== undefined ||
      params.input.skills !== undefined ||
      params.input.mcpServers !== undefined ||
      params.input.tools !== undefined ||
      defCfg !== null ||
      created;
    const featuresJson = hasExplicitFeatures
      ? JSON.stringify(
          extractAgentFeatureKeys({
            builtins: params.input.builtins ?? defCfg?.builtins,
            skills: params.input.skills ?? defCfg?.skills,
            mcpServers: params.input.mcpServers ?? defCfg?.mcpServers,
            tools: params.input.tools ?? defCfg?.tools,
            repoId,
          }),
        )
      : null;

    writeAgentIndex(runtime, {
      id: agentId, key: params.key, tokenHash, sealedToken, keyScope, repoId, branch, definitionSlug,
      model: followsDefault ? "camelrun/default" : model,
    }, { updateModel: false, featuresJson });

    if (params.compatPut) {
      if (!created) throw new ConflictError({ code: "agent_exists", message: `Agent '${params.key}' already exists` });
      const c = params.compatPut;
      compatPutSync(runtime, c.namespace, c.id, { ...c.doc, [c.agentIdField]: agentId }, c.parent);
    }

    const slotAcquired = Boolean(params.preacquireRunId);
    let sealedProviderRow: SealedProviderRow | null = null;
    if (params.preacquireRunId) {
      acquireSlotSync(runtime, profile, params.preacquireRunId, agentId);
      sealedProviderRow = providerRowForModel(runtime, concrete, keyScope);
    }

    return {
      created,
      agentId,
      sealedToken,
      model,
      followsDefault,
      keyScope,
      repoId,
      lineage,
      branch,
      definitionSlug,
      defCfg,
      slotAcquired,
      sealedProviderRow,
      concrete,
    };
  });
  if (txResult.slotAcquired && verifiedKey) recordFirstApiKeyRun(runtime, verifiedKey);

  let prefetchedProvider: { model: string; keyScope?: string | null; credentials: ProviderCredentials | null } | undefined;
  if (params.preacquireRunId) {
    const row = txResult.sealedProviderRow;
    prefetchedProvider = {
      model: txResult.concrete,
      keyScope: txResult.keyScope,
      credentials: row && await openProviderCredentials(runtime, row),
    };
  }

  return {
    tenantId: profile.id,
    balanceUsd: profile.balanceUsd,
    ...(typeof params.input.prompt === "string" ? { billing: runBilling(runtime, profile, settings.starterCreditUsd) } : {}),
    created: txResult.created,
    agentId: txResult.agentId,
    canReceiveAgentToken: allowAgentToken,
    ...(allowAgentToken ? { sealedToken: txResult.sealedToken } : {}),
    effectiveModel: txResult.concrete,
    defaultModel: settings.defaultModel,
    model: txResult.model,
    ...(txResult.followsDefault && { followsDefault: true }),
    keyScope: txResult.keyScope,
    repoId: txResult.repoId,
    lineage: txResult.lineage,
    branch: txResult.branch,
    definitionSlug: txResult.definitionSlug,
    // Opened for the AgentDO it is copied into, which seals it again.
    definitionConfig: txResult.defCfg && await openConfigHeaders(runtime.env, profile.id, txResult.defCfg),
    slotAcquired: txResult.slotAcquired,
    prefetchedProvider,
  };
}

/**
 * Single-RPC fast path for agent-scoped routes & `POST /v2/agents/:idOrKey/runs`:
 * verifies credentials, enforces operation ACL, resolves agentId, optionally
 * pre-acquires a concurrency slot, and loads provider credentials in one TenantDO call.
 */
export async function authorizeAndPrepareRun(runtime: TenantState, params: PrepareRequest & {
  idOrKey: string;
  keyScopeOverride?: string | null;
  operation?: "read" | "run" | "input" | "admin";
  includeProviderCredentials?: boolean;
}): Promise<{
  auth: AuthContext;
  agentId: string;
  balanceUsd: number;
  billing?: PlatformBilling;
  slotAcquired: boolean;
  prefetchedProvider: { model: string; keyScope?: string | null; credentials: ProviderCredentials | null } | undefined;
  modelIndexUpdates?: true;
  /** The run `preacquireRunId` is admitted (abuse controls), so the agent does not call `admitAbuseRun` again. */
  runAdmitted?: true;
  defaultModel?: string;
}> {
  const profile = readCredentialProfile(runtime);
  if (!profile) {
    throw new UnauthorizedError({ code: "unauthorized", message: params.credKind === "agent" ? "Invalid agent token" : "Invalid API key" });
  }

  let auth: AuthContext;
  let verifiedKey: VerifiedApiKey | null = null;
  if (params.credKind === "admin") {
    // The HTTP boundary verifies the admin secret before making this RPC.
    auth = { kind: "admin", tenantId: profile.id, scopes: ["*"] };
  } else if (params.credKind === "tenant") {
    verifiedKey = requireTenantCredential(runtime, profile, params);
    auth = { kind: "tenant", ...verifiedKey.auth };
    if (params.operation) {
      assertScope(auth, `agent:${params.operation}`);
    }
  } else {
    const verified = requireAgentCredential(runtime, profile, params);
    auth = {
      kind: "agent",
      tenantId: verified.tenantId,
      agentId: verified.agentId,
      scopes: ["agent:run", "agent:read", "agent:input"],
    };
    if (params.operation === "admin") {
      throw new ForbiddenError({ code: "forbidden", message: "Agent token cannot perform admin operations" });
    }
    if (params.keyScopeOverride !== undefined) {
      throw new ForbiddenError({ code: "forbidden", message: "A tenant credential is required to override keyScope" });
    }
  }

  const row = resolveAgentSync(runtime, profile, params.idOrKey);
  const tokenNamesAgent = auth.kind === "agent" && auth.agentId === params.idOrKey;
  const agentId = tokenNamesAgent ? params.idOrKey : row?.id;
  if (agentId === undefined) {
    throw new NotFoundError({ code: "agent_not_found", message: `Agent '${params.idOrKey}' not found` });
  }
  if (auth.kind === "agent" && auth.agentId !== agentId) {
    throw new ForbiddenError({ code: "forbidden", message: "Agent token is scoped to a different agent" });
  }
  const settings = starterModelSettings(runtime, profile, params.defaultModel);
  const requestedModel = row?.model ?? params.defaultModel;
  const model = requestsDefaultModel(requestedModel) ? settings.defaultModel : requestedModel;
  const keyScope = params.keyScopeOverride === undefined ? row?.keyScope ?? null : params.keyScopeOverride?.trim() || null;

  // A run start is admitted here, in the same call, instead of by the agent's own admitAbuseRun round trip. Before
  // the slot: a refused run must not hold one.
  let runAdmitted = false;
  if (params.operation === "run" && params.preacquireRunId) {
    (await ensureAbuseIdentity(runtime)).admitRun(params.preacquireRunId);
    runAdmitted = true;
  }
  let slotAcquired = false;
  if (params.preacquireRunId) {
    acquireSlotSync(runtime, profile, params.preacquireRunId, agentId);
    if (runAdmitted && auth.kind === "agent") recordFirstApiKeyRun(runtime, "agent_token");
    else if (runAdmitted && verifiedKey) recordFirstApiKeyRun(runtime, verifiedKey);
    slotAcquired = true;
  }

  const wantProvider = params.includeProviderCredentials ?? Boolean(params.preacquireRunId);
  const concrete = concreteModelId(model, { DEFAULT_MODEL: params.defaultModel });
  const prefetchedProvider = wantProvider ? await prefetchProvider(runtime, concrete, keyScope) : undefined;

  return {
    auth,
    agentId,
    defaultModel: settings.defaultModel,
    balanceUsd: profile.balanceUsd,
    ...(params.operation === "run" ? { billing: runBilling(runtime, profile, settings.starterCreditUsd) } : {}),
    slotAcquired,
    prefetchedProvider,
    ...(params.operation === "admin" ? { modelIndexUpdates: true } : {}),
    ...(runAdmitted ? { runAdmitted: true as const } : {}),
  };
}

function providerRowForModel(runtime: TenantState, model: string, keyScope: string | null): SealedProviderRow | null {
  const lookup = getProviderLookupCandidates(runtime.env, model, keyScope);
  return lookup.isMock ? null : findSealedProviderRow(runtime, lookup.candidates, keyScope);
}

async function prefetchProvider(runtime: TenantState, model: string, keyScope: string | null) {
  const row = providerRowForModel(runtime, model, keyScope);
  return { model, keyScope, credentials: row && await openProviderCredentials(runtime, row) };
}

interface AgentIndexWrite {
  id: string;
  key: string;
  tokenHash: string;
  sealedToken: string;
  model: string;
  keyScope?: string | null;
  repoId: string | null;
  branch: string;
  definitionSlug: string | null;
}

export async function upsertAgentIndex(runtime: TenantState, entry: AgentIndexWrite): Promise<void> {
  requireProfile(runtime);
  writeAgentIndex(runtime, { ...entry, keyScope: entry.keyScope?.trim() || null }, {
    updateModel: true,
    keepKeyScope: entry.keyScope === undefined,
  });
}

function writeAgentIndex(
  runtime: TenantState,
  entry: AgentIndexWrite,
  options: { updateModel: boolean; keepKeyScope?: boolean; featuresJson?: string | null },
): void {
  runtime.sql.exec(
    `INSERT INTO agents_index (id, agent_key, token_hash, sealed_token, model, key_scope, repo_id, branch, definition_slug, features_json, created_at, updated_at, agent_key_lc)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?12)
     ON CONFLICT(id) DO UPDATE SET
       model = CASE WHEN ?13 THEN excluded.model ELSE agents_index.model END,
       key_scope = CASE WHEN ?14 THEN agents_index.key_scope ELSE excluded.key_scope END,
       repo_id = excluded.repo_id,
       branch = excluded.branch,
       definition_slug = COALESCE(excluded.definition_slug, agents_index.definition_slug),
       features_json = COALESCE(excluded.features_json, agents_index.features_json),
       updated_at = excluded.updated_at`,
    entry.id, entry.key, entry.tokenHash, entry.sealedToken, entry.model, entry.keyScope ?? null,
    entry.repoId, entry.branch, entry.definitionSlug, options.featuresJson ?? null,
    runtime.now(), foldAgentKey(entry.key), Number(options.updateModel), Number(options.keepKeyScope ?? false),
  );
}

export async function updateAgentModel(runtime: TenantState, agentId: string, model: string, revision: number, keyScope?: string | null): Promise<void> {
  requireProfile(runtime);
  runtime.sql.exec(
    `UPDATE agents_index SET model = ?1, model_revision = ?2,
      key_scope = CASE WHEN ?3 THEN ?4 ELSE key_scope END
     WHERE id = ?5 AND model_revision <= ?2`,
    model, revision, Number(keyScope !== undefined), keyScope?.trim() || null, agentId,
  );
}

export async function updateAgentRepo(runtime: TenantState, agentId: string, repoId: string | null, branch: string): Promise<void> {
  if (readProfileOrNull(runtime)) updateAgentRepoSync(runtime, agentId, repoId, branch);
}

export function updateAgentRepoSync(runtime: TenantState, agentId: string, repoId: string | null, branch: string): void {
  runtime.sql.exec(
    "UPDATE agents_index SET repo_id = ?1, branch = ?2, updated_at = ?3 WHERE id = ?4",
    repoId, branch, runtime.now(), agentId,
  );
}

/**
 * Each agent's latest run (V2-L14). A report needs a newer seq, or a time more than a minute newer: an agent
 * destroyed and recreated under the same id (a delete whose index step failed) starts its seq again.
 */
export async function reportRunStates(runtime: TenantState, agentId: string, reports: RunReport[]): Promise<void> {
  if (!Array.isArray(reports) || !reports.length || reports.length > 50 || neverInitialized(runtime) || !readProfileOrNull(runtime)) return;
  const sql = runtime.sql;
  const cutoff = runtime.now() - 48 * 3_600_000;
  runtime.transactionSync(() => {
    for (const report of reports.filter(isRunReport).sort((a, b) => a.seq - b.seq)) {
      const { runId, status, at, seq } = report;
      const code = status === "failed" || status === "cancelled" ? report.errorCode?.slice(0, 64) ?? null : null;
      const provider = status === "failed" && code === "model_error" ? report.providerError?.slice(0, 64) ?? null : null;
      if (status === "failed") {
        const inserted = sql.exec(
          `INSERT OR IGNORE INTO agent_run_failures (run_id, agent_id, at, error_code)
           SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM agents_index WHERE id = ?2)`,
          runId, agentId, at, code,
        );
        if (inserted.rowsWritten) {
          sql.exec(
            `DELETE FROM agent_run_failures WHERE rowid IN (
               SELECT rowid FROM agent_run_failures WHERE at < ? ORDER BY at LIMIT 500
             )`, cutoff,
          );
        }
      }
      sql.exec(
        `UPDATE agents_index SET last_run_id = ?1, last_run_status = ?2, last_run_at = ?3, last_run_error_code = ?4,
           last_run_provider_error = ?5, last_run_seq = ?6, updated_at = MAX(updated_at, ?3)
         WHERE id = ?7 AND (last_run_seq < ?6 OR ?3 > last_run_at + 60000)`,
        runId, status, at, code, provider, seq, agentId,
      );
    }
  });
}

export async function listAgents(runtime: TenantState, opts?: AgentListOptions): Promise<AgentListEntry[] | AgentListPage> {
  const { defaultModel } = starterModelSettings(runtime, requireProfile(runtime));
  const now = runtime.now();
  pruneExpiredLeases(runtime, now);
  const activeIds = new Set(readActiveAgentIds(runtime, now));

  type AgentListRow = Omit<typeof AgentIndexRow.Type, "token_hash" | "sealed_token"> & {
    last_run_id: string | null;
    last_run_status: RunReport["status"] | null;
    last_run_at: number | null;
    last_run_error_code: string | null;
    last_run_provider_error: string | null;
  };
  const mapRow = (r: AgentListRow): AgentListEntry => ({
    id: r.id,
    key: r.agent_key,
    model: r.model,
    effectiveModel: requestsDefaultModel(r.model) ? defaultModel : concreteModelId(r.model, runtime.env),
    keyScope: r.key_scope ?? null,
    repoId: r.repo_id,
    branch: r.branch,
    definition: r.definition_slug,
    running: activeIds.has(r.id),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    latestRun: r.last_run_id !== null && r.last_run_status !== null && r.last_run_at !== null ? {
      id: r.last_run_id,
      status: r.last_run_status,
      at: r.last_run_at,
      ...((r.last_run_status === "failed" || r.last_run_status === "cancelled") && r.last_run_error_code ? {
        error: { code: r.last_run_error_code, ...(r.last_run_provider_error ? { providerError: r.last_run_provider_error } : {}) },
      } : {}),
    } : null,
    needsInput: r.last_run_status === "input_required",
  });

  if (opts === undefined) {
    const rows = runtime.sql
      .exec<AgentListRow>(`SELECT * FROM agents_index ORDER BY updated_at DESC, id DESC LIMIT 200`)
      .toArray();
    return rows.map(mapRow);
  }

  const page = offsetPageOptions(opts);
  const prefix = opts.prefix?.trim() || "";
  const definitionId = opts.definitionId?.trim() || "";

  const clauses: string[] = [];
  const params: SqlStorageValue[] = [];
  if (prefix) {
    // V2-L27: the key ignoring case, through idx_agents_key_lc; the id as given or lowercased, through its primary
    // key. Each is an index range [prefix, the next string after every string starting with it).
    const ranges: string[] = [];
    const range = (column: string, start: string) => {
      params.push(start);
      const end = prefixRangeEnd(start);
      if (end === null) {
        ranges.push(`${column} >= ?${params.length}`);
      } else {
        params.push(end);
        ranges.push(`(${column} >= ?${params.length - 1} AND ${column} < ?${params.length})`);
      }
    };
    const folded = foldAgentKey(prefix);
    range("agent_key_lc", folded);
    range("id", prefix);
    if (folded !== prefix) range("id", folded);
    clauses.push(`(${ranges.join(" OR ")})`);
  }
  if (definitionId) {
    params.push(definitionId);
    clauses.push(`definition_slug = ?${params.length}`);
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  const order = opts.order === "id" ? "id ASC" : "updated_at DESC, id DESC";
  const { rows, ...pagination } = readOffsetPage(runtime, page, {
    table: "agents_index", order, whereSql, bindings: params,
  }, (query, ...bindings) => runtime.sql.exec<AgentListRow>(query, ...bindings).toArray());

  // Include the account-wide failure counts even on filtered pages (V2-L19).
  const { counts, failures24h } = readAgentFailures24h(runtime);
  return {
    agents: rows.map(row => ({ ...mapRow(row), failedRuns24h: counts.get(row.id) ?? 0 })),
    ...pagination,
    failures24h,
  };
}

export async function listAgentsView(runtime: TenantState) {
  const agents = await runtime.rpc.listAgents();
  const { counts, failures24h } = readAgentFailures24h(runtime);
  return {
    agents: agents.map(agent => ({ ...agent, failedRuns24h: counts.get(agent.id) ?? 0 })),
    failures24h,
    counts: readAgentStatusCounts(runtime),
  };
}

/**
 * Account-wide agent counts for the unpaged list (V2-L26), so the console's Needs you counts every agent, not the
 * ones it loaded. One scan of `agents_index` (about one row read per agent), less the failed agents that hold a live
 * lease, found from the leases (about two rows read per lease), so a failed agent costs no lookup of its own. No
 * index on `last_run_status`: run reports set it twice per run, and an index would add rows written to every run.
 * `latestFailed` matches the console's Failed status: the latest run failed and the agent holds no run slot.
 * Channel test agents (`ch_<channel>_console-test[_<10 hex>]`, isChannelTestAgent in console/web/lib/agents.ts)
 * are left out, as the console's lists leave them out. The GLOB patterns stay short: Durable Object SQLite refuses
 * long ones ("LIKE or GLOB pattern too complex").
 */
function readAgentStatusCounts(runtime: TenantState): { total: number; needsInput: number; latestFailed: number } {
  const listed = (key: string) => `NOT (${key} GLOB 'ch_?*_console-test' OR (${key} GLOB 'ch_?*_console-test_??????????'
    AND substr(${key}, -10) NOT GLOB '*[^0-9a-f]*'))`;
  const row = runtime.sql.exec<{ total: number; needs_input: number | null; failed: number | null; failed_running: number }>(
    `SELECT COUNT(*) AS total,
       SUM(last_run_status = 'input_required') AS needs_input,
       SUM(last_run_status = 'failed') AS failed,
       (SELECT COUNT(DISTINCT l.agent_id) FROM active_leases l JOIN agents_index a ON a.id = l.agent_id
         WHERE l.expires_at > ?1 AND a.last_run_status = 'failed' AND ${listed("a.agent_key")}) AS failed_running
     FROM agents_index
     WHERE ${listed("agent_key")}`,
    runtime.now(),
  ).one();
  return {
    total: Number(row.total),
    needsInput: Number(row.needs_input ?? 0),
    latestFailed: Number(row.failed ?? 0) - Number(row.failed_running),
  };
}

function readAgentFailures24h(runtime: TenantState) {
  const rows = runtime.sql.exec<{ agent_id: string; n: number }>(
    "SELECT agent_id, COUNT(*) AS n FROM agent_run_failures WHERE at > ? GROUP BY agent_id",
    runtime.now() - 24 * 3_600_000,
  ).toArray();
  const counts = new Map(rows.map(row => [row.agent_id, row.n]));
  return {
    counts,
    failures24h: { runs: rows.reduce((sum, row) => sum + row.n, 0), agents: rows.length },
  };
}

/**
 * The channels that answer as `agentId` turn off with `agent_deleted` (#1388). Called as the agent's deletion begins
 * (agent-deletion.ts), so no channel sends turns to an agent that refuses them, and again when its index entry goes.
 */
export async function disableAgentChannels(runtime: TenantState, agentId: string): Promise<void> {
  if (!readProfileOrNull(runtime)) return;
  disableAgentChannelsSync(runtime, agentId);
}

function disableAgentChannelsSync(runtime: TenantState, agentId: string): void {
  runtime.sql.exec("UPDATE channels SET status = 'disabled', status_reason = 'agent_deleted' WHERE agent_id = ?1 AND adapter IS NOT NULL", agentId);
}

export async function deleteAgentIndex(runtime: TenantState, agentId: string): Promise<void> {
  if (!readProfileOrNull(runtime)) return;
  runtime.transactionSync(() => {
    const sql = runtime.sql;
    sql.exec("DELETE FROM agents_index WHERE id = ?", agentId);
    sql.exec("DELETE FROM agent_run_failures WHERE agent_id = ?", agentId);
    // A channel that answered as this agent stops, and says why (#1388). Its ChannelDO learns it at its next message.
    disableAgentChannelsSync(runtime, agentId);
    // The agent's browser sessions were closed. Drop any lease whose release never arrived.
    sql.exec("DELETE FROM browser_session_leases WHERE agent_id = ?", agentId);
  });
}

// Run and browser admission

const MAX_SLOT_RENEW_TTL_MS = 30 * 60_000;

const SLOT_RELEASE_TOMBSTONE_MS = 15 * 60_000;

export function pruneExpiredLeases(runtime: TenantState, now = runtime.now()): void {
  runtime.sql.exec(`DELETE FROM active_leases WHERE expires_at <= ?1`, now);
}

export function readActiveAgentIds(runtime: TenantState, now: number): string[] {
  return runtime.sql.exec<{ agent_id: string }>("SELECT DISTINCT agent_id FROM active_leases WHERE expires_at > ?1", now)
    .toArray().map(row => row.agent_id);
}

export function countBusyAgents(runtime: TenantState, now = runtime.now()): number {
  pruneExpiredLeases(runtime, now);
  return countActiveAgents(runtime);
}

function countActiveAgents(runtime: TenantState): number {
  const [row] = runtime.sql.exec<{ cnt: number }>("SELECT COUNT(DISTINCT agent_id) AS cnt FROM active_leases").toArray();
  return Number(row?.cnt ?? 0);
}

function writeSlot(runtime: TenantState, runId: string, agentId: string, now: number, expiresAt: number): void {
  runtime.sql.exec(
    `INSERT INTO active_leases (run_id, agent_id, acquired_at, expires_at)
     VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(run_id) DO UPDATE SET expires_at = excluded.expires_at`,
    runId, agentId, now, expiresAt,
  );
}

function acquireSlotSync(
  runtime: TenantState,
  profile: TenantProfile | null,
  runId: string,
  agentId: string,
  ttlMs = 600_000,
): { acquired: true; balanceUsd: number; active: number; limit: number } {
  const limit = profile?.concurrencyLimit ?? 25;
  const balanceUsd = profile?.balanceUsd ?? 0;
  const now = runtime.now();
  pruneExpiredLeases(runtime, now);

  const [existingAgentLease] = runtime.sql.exec("SELECT run_id FROM active_leases WHERE agent_id = ?1 LIMIT 1", agentId).toArray();
  const currentActive = countActiveAgents(runtime);
  if (!existingAgentLease && currentActive >= limit) {
    throw new RateLimitError({ code: "concurrency_limit_exceeded", message: `Busy agent concurrency limit reached (${currentActive}/${limit})` });
  }

  writeSlot(runtime, runId, agentId, now, now + ttlMs);

  return { acquired: true, balanceUsd, active: countBusyAgents(runtime, now), limit };
}

export async function acquireSlot(
  runtime: TenantState,
  runId: string,
  agentId: string,
  ttlMs = 600_000,
  prefetchDefaultFor?: { keyScope: string | null },
): Promise<{
  acquired: true; balanceUsd: number; active: number; limit: number; defaultModel?: string;
  prefetchedProvider?: { model: string; keyScope: string | null; credentials: ProviderCredentials | null };
}> {
  try {
    (await ensureAbuseIdentity(runtime)).assertAdmission();
  } catch (error) {
    const api = extractApiError(isDomainError(error) ? toApiError(error) : error);
    if (api && api.status >= 400 && api.status < 500) throw error;
    console.warn({ event: "abuse_admission_fail_open", tenantId: readProfileOrNull(runtime)?.id, method: "acquireSlot" });
  }
  const profile = readProfileOrNull(runtime);
  const defaultModel = profile ? starterModelSettings(runtime, profile).defaultModel : concreteModelId("camelrun/default", runtime.env);
  // A delayed turn needs the credential for its scope at execution time. Read it with the lease.
  const prefetchedProvider = prefetchDefaultFor && await prefetchProvider(runtime, defaultModel, prefetchDefaultFor.keyScope);
  return {
    ...acquireSlotSync(runtime, profile, runId, agentId, ttlMs),
    defaultModel,
    ...(prefetchedProvider && { prefetchedProvider }),
  };
}

/**
 * Extends an admitted run's concurrency lease. The 600 s TTL used to be the whole budget: a run
 * past 10 minutes stopped counting towards concurrency_limit and the /ops busy count exactly when
 * it was expensive. Renewal never re-checks the limit (the run was admitted; refusing now would
 * not stop it) and re-inserts a lease the pruner already dropped.
 */
export async function renewSlot(runtime: TenantState, runId: string, agentId: string, ttlMs = 600_000): Promise<{ expiresAt: number }> {
  ensureSql(runtime);
  const now = runtime.now();
  const tomb = runtime.ctx.storage.kv.get<number>(`slot_released:${runId}`);
  if (tomb !== undefined && tomb > now) return { expiresAt: now }; // released: a late renew must not resurrect it
  const expiresAt = now + Math.min(Math.max(ttlMs, 0), MAX_SLOT_RENEW_TTL_MS);
  writeSlot(runtime, runId, agentId, now, expiresAt);
  return { expiresAt };
}

export async function releaseSlot(runtime: TenantState, runId: string): Promise<void> {
  ensureSql(runtime);
  runtime.sql.exec(`DELETE FROM active_leases WHERE run_id = ?1`, runId);
  const now = runtime.now();
  runtime.ctx.storage.kv.put(`slot_released:${runId}`, now + SLOT_RELEASE_TOMBSTONE_MS);
  // Drop expired tombstones so the kv doesn't grow without bound.
  for (const [k, v] of runtime.ctx.storage.kv.list<number>({ prefix: "slot_released:" })) {
    if (v <= now) runtime.ctx.storage.kv.delete(k);
  }
}

/**
 * A lease on one open Chromium (Browser Run) session of `agentId`, counted against the tenant's
 * `browserSessionLimit` across all its agents. Answers `ok: false` (nothing taken) at the cap; the same session
 * asking again refreshes its lease. A lease lapses at `ttlMs` (the session's maximum lifetime plus a grace) if its
 * release never arrives; every close releases it, and deleting the agent drops all of its leases.
 */
export async function acquireBrowserSessionLease(runtime: TenantState, agentId: string, sessionId: string, ttlMs: number): Promise<{ ok: boolean; open: number; limit: number }> {
  ensureSql(runtime);
  const limit = readProfileOrNull(runtime)?.browserSessionLimit ?? BROWSER_TENANT_SESSION_LIMIT_DEFAULT;
  const now = runtime.now();
  runtime.sql.exec(`DELETE FROM browser_session_leases WHERE expires_at <= ?1`, now);
  const held = runtime.sql
    .exec(`SELECT 1 FROM browser_session_leases WHERE agent_id = ?1 AND session_id = ?2`, agentId, sessionId)
    .toArray().length > 0;
  const open = openBrowserSessionCount(runtime);
  if (!held && open >= limit) {
    console.info(JSON.stringify({ event: "browser_session_limit", tenantId: readProfileOrNull(runtime)?.id, agentId, open, limit }));
    return { ok: false, open, limit };
  }
  runtime.sql.exec(
    `INSERT INTO browser_session_leases (agent_id, session_id, opened_at, expires_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(agent_id, session_id) DO UPDATE SET expires_at = excluded.expires_at`,
    agentId, sessionId, now, now + Math.max(0, ttlMs),
  );
  return { ok: true, open: openBrowserSessionCount(runtime), limit };
}

export async function releaseBrowserSessionLease(runtime: TenantState, agentId: string, sessionId: string): Promise<void> {
  ensureSql(runtime);
  runtime.sql.exec(`DELETE FROM browser_session_leases WHERE agent_id = ?1 AND session_id = ?2`, agentId, sessionId);
}

/** The tenant's open Chromium sessions (unexpired leases), across its agents. */
export async function openBrowserSessions(runtime: TenantState): Promise<{ open: number; limit: number }> {
  ensureSql(runtime);
  runtime.sql.exec(`DELETE FROM browser_session_leases WHERE expires_at <= ?1`, runtime.now());
  return { open: openBrowserSessionCount(runtime), limit: readProfileOrNull(runtime)?.browserSessionLimit ?? BROWSER_TENANT_SESSION_LIMIT_DEFAULT };
}

function openBrowserSessionCount(runtime: TenantState): number {
  return Number(runtime.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM browser_session_leases`).one().n);
}

export async function claimTextRun(runtime: TenantState, key: string): Promise<void> {
  if (!runtime.textRunSchemaReady) {
    runtime.sql.exec(`
      CREATE TABLE IF NOT EXISTS text_run_starts (
        request_key TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
    `);
    runtime.textRunSchemaReady = true;
  }
  const now = runtime.now();
  // Keep only opaque keys. Expire them after 60s of work plus 60s of replay protection and prune on the next call.
  runtime.sql.exec(`DELETE FROM text_run_starts WHERE expires_at <= ?1`, now);
  const rows = runtime.sql.exec(
    `INSERT INTO text_run_starts (request_key, expires_at) VALUES (?1, ?2)
     ON CONFLICT DO NOTHING RETURNING request_key`,
    key, now + 120_000,
  ).toArray();
  if (rows.length === 0) throw new ConflictError({ code: "duplicate_request", message: "This text run has already been requested" });
}

const RateBucketRow = Schema.Struct({ tokens: Schema.Number, updated_at: Schema.Number });
const checkRateLimitEffect = Effect.fn("TenantSlots.checkRateLimit")(function*(capacity: number, bucketKey: string, cost: number) {
  const db = yield* DoSqlite;
  const refillPerMs = capacity / 60_000;
  const now = yield* Clock.currentTimeMillis;
  const [row] = yield* db.queryDecoded(RateBucketRow, "SELECT tokens, updated_at FROM rate_buckets WHERE bucket_key = ?1", bucketKey);

  let tokens = capacity;
  if (row) {
    const elapsed = Math.max(0, now - row.updated_at);
    tokens = Math.min(capacity, row.tokens + elapsed * refillPerMs);
  }

  if (tokens < cost) {
    return yield* new RateLimitError({ code: "rate_limited", message: "Tenant rate limit exceeded" });
  }

  tokens -= cost;
  yield* db.exec(
    `INSERT INTO rate_buckets (bucket_key, tokens, updated_at)
     VALUES (?1, ?2, ?3)
     ON CONFLICT(bucket_key) DO UPDATE SET tokens = excluded.tokens, updated_at = excluded.updated_at`,
    bucketKey,
    tokens,
    now,
  );
});

export async function checkRateLimit(runtime: TenantState, bucketKey = "api", cost = 1): Promise<void> {
  const profile = readProfileOrNull(runtime);
  const capacity = Math.max(10, profile?.rateLimitRpm ?? 600);
  runtime.runSync(checkRateLimitEffect(capacity, bucketKey, cost));
}
