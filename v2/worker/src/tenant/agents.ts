import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DoSqlite } from "../effect/do-sqlite.ts";
import type { TenantState } from "./runtime.ts";
import { isRunReport, type RunReport } from "../pi/run-report-outbox.ts";
import { headerSealState, needsHeaderSealing, openConfigHeaders, sealConfigHeaders } from "../lib/tool-header-seal.ts";
import { languageInput } from "../lib/language.ts";
import { assertScope, canReceiveAgentToken } from "../lib/scopes.ts";
import { requestsDefaultModel, type PlatformBilling } from "../starter-credit.ts";
import { concreteModelId, getProviderLookupCandidates } from "../pi/models.ts";
import { assertModelNotRetired } from "../model-availability.ts";
import { foldAgentKey, prefixRangeEnd } from "../lib/agent-key-prefix.ts";
import { ApiError, normalizeCompactOnIdleConfig, type AgentUpsertInput, type AuthContext, type ProviderCredentials } from "../types.ts";
import { type TenantProfile, requireProfile, readProfileOrNull, recordFirstApiKeyRun } from "./profile.ts";
import { type VerifiedApiKey, verifyAgentTokenSync, verifyApiKeySync } from "./keys.ts";
import { type SealedProviderRow, findSealedProviderRow, openProviderCredentials } from "./providers.ts";
import { starterModelSettings } from "./ledger.ts";
import { acquireSlotSync, pruneExpiredLeases } from "./slots.ts";
import { compatPutSync } from "./compat.ts";
import { parsePaginationCursor } from "./pagination.ts";
import { neverInitialized } from "./schema.ts";
import { ensureAbuseIdentity } from "./abuse.ts";
import { BadRequestError, UnauthorizedError, ForbiddenError, NotFoundError, ConflictError } from "../effect/errors.ts";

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

// ---- 4. Definitions ----

const DefinitionRow = Schema.Struct({
  slug: Schema.String,
  config_json: Schema.String,
  created_at: Schema.Number,
  updated_at: Schema.Number,
});

const readDefinitions = Effect.fn("TenantAgents.readDefinitions")(function*(filter?: { slug: string }) {
  const db = yield* DoSqlite;
  return yield* (filter === undefined
    ? db.queryDecoded(DefinitionRow, "SELECT slug, config_json, created_at, updated_at FROM definitions ORDER BY slug ASC")
    : db.queryDecoded(DefinitionRow, "SELECT slug, config_json, created_at, updated_at FROM definitions WHERE slug = ?1 LIMIT 1", filter.slug));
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

export async function upsertDefinition(
  runtime: TenantState,
  slug: string,
  config: AgentUpsertInput,
): Promise<{ slug: string; config: AgentUpsertInput; updatedAt: number }> {
  requireProfile(runtime);
  const normalizedConfig = normalizeDefinitionConfig(runtime, config);
  // Stored with its header values sealed; the result carries them as given.
  const stored = await sealConfigHeaders(runtime.env, requireProfile(runtime).id, normalizedConfig);
  const now = runtime.now();
  runtime.sql.exec(
    `INSERT INTO definitions (slug, config_json, created_at, updated_at, headers_sealed_by)
     VALUES (?1, ?2, ?3, ?3, ?4)
     ON CONFLICT(slug) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at,
       headers_sealed_by = excluded.headers_sealed_by`,
    slug,
    JSON.stringify(stored),
    now,
    headerSealState(stored),
  );
  return { slug, config: await openConfigHeaders(runtime.env, requireProfile(runtime).id, stored), updatedAt: now };
}

/**
 * A stored definition as an RPC result carries it: header values opened, so no sealed value leaves this object (an
 * AgentDO still on code from before sealing could not open one). A row from before sealing is sealed in place
 * first (lazy migration, V2-L16), unless a write changed it meanwhile.
 */
async function definitionForRpc(runtime: TenantState, row: { slug: string; config_json: string; updated_at: number }): Promise<AgentUpsertInput> {
  const tenantId = requireProfile(runtime).id;
  const config = JSON.parse(row.config_json) as AgentUpsertInput;
  if (needsHeaderSealing(runtime.env, config)) {
    const sealed = await sealConfigHeaders(runtime.env, tenantId, config);
    runtime.sql.exec(
      `UPDATE definitions SET config_json = ?2, headers_sealed_by = ?3 WHERE slug = ?1 AND config_json = ?4`,
      row.slug,
      JSON.stringify(sealed),
      headerSealState(sealed),
      row.config_json,
    );
  }
  return openConfigHeaders(runtime.env, tenantId, config);
}

/** `PUT /v2/definitions/:slug` with `If-None-Match: *` (V2-L22): an existing slug is `412 definition_exists`. */
export async function createDefinition(
  runtime: TenantState,
  slug: string,
  config: AgentUpsertInput,
): Promise<{ slug: string; config: AgentUpsertInput; updatedAt: number }> {
  requireProfile(runtime);
  const normalizedConfig = normalizeDefinitionConfig(runtime, config);
  const stored = await sealConfigHeaders(runtime.env, requireProfile(runtime).id, normalizedConfig);
  // The check and the insert run with no await between them, so two create-only PUTs for one slug get one 412.
  const existing = runtime.exec(`SELECT 1 FROM definitions WHERE slug = ?1 LIMIT 1`, slug);
  if (existing.length) throw new ApiError(412, "definition_exists", `Definition '${slug}' already exists`);
  const now = runtime.now();
  runtime.exec(
    `INSERT INTO definitions (slug, config_json, created_at, updated_at, headers_sealed_by) VALUES (?1, ?2, ?3, ?3, ?4)`,
    slug,
    JSON.stringify(stored),
    now,
    headerSealState(stored),
  );
  return { slug, config: await openConfigHeaders(runtime.env, requireProfile(runtime).id, stored), updatedAt: now };
}

export async function getDefinition(runtime: TenantState, slug: string): Promise<{
  slug: string;
  config: AgentUpsertInput;
  createdAt: number;
  updatedAt: number;
} | null> {
  if (!readProfileOrNull(runtime)) return null;
  const [row] = runtime.runSync(readDefinitions({ slug }));
  if (!row) return null;
  return {
    slug: row.slug,
    config: await definitionForRpc(runtime, row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listDefinitions(runtime: TenantState): Promise<
  Array<{ slug: string; config: AgentUpsertInput; createdAt: number; updatedAt: number }>
> {
  requireProfile(runtime);
  const rows = runtime.runSync(readDefinitions());
  return Promise.all(rows.map(async (r) => ({
    slug: r.slug,
    config: await definitionForRpc(runtime, r),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  })));
}

export async function deleteDefinition(runtime: TenantState, slug: string): Promise<boolean> {
  requireProfile(runtime);
  const existing = runtime.sql
    .exec<{ slug: string }>(`SELECT slug FROM definitions WHERE slug = ?1 LIMIT 1`, slug)
    .toArray();
  if (existing.length === 0) return false;
  runtime.sql.exec(`DELETE FROM definitions WHERE slug = ?1`, slug);
  return true;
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

const readAgentIndex = Effect.fn("TenantAgents.readAgentIndex")(function*(idOrKey: string) {
  const db = yield* DoSqlite;
  const [row] = yield* db.queryDecoded(AgentIndexRow, "SELECT * FROM agents_index WHERE id = ?1 OR agent_key = ?1 LIMIT 1", idOrKey);
  return row;
});

export function resolveAgentSync(runtime: TenantState, profile: TenantProfile, idOrKey: string): AgentIndexEntry | null {
  const row = runtime.runSync(readAgentIndex(idOrKey));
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

interface PrepareAgentParams {
  credKind: "tenant" | "agent" | "admin";
  tokenHash?: string;
  agentIdFromToken?: string;
  key: string;
  input: AgentUpsertInput;
  defaultModel: string;
  candidateAgentId: string;
  candidateTokenHash: string;
  candidateSealedToken: string;
  preacquireRunId?: string;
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

async function prepareAgentUpsert(runtime: TenantState, params: PrepareAgentParams, createOnly: boolean): Promise<PreparedAgent> {
  const profile = neverInitialized(runtime) ? null : readProfileOrNull(runtime);
  if (!profile) {
    throw new UnauthorizedError({ code: "unauthorized", message: "Invalid API key" });
  }

  if (params.credKind === "agent") {
    const ok = verifyAgentTokenSync(runtime,
      profile,
      params.agentIdFromToken ?? "",
      params.tokenHash ?? "",
    );
    if (!ok) throw new UnauthorizedError({ code: "unauthorized", message: "Invalid agent token" });
    throw new ForbiddenError({ code: "forbidden", message: "Agent-scoped tokens cannot access tenant management routes" });
  }

  // The HTTP boundary verifies the admin secret before making this RPC.
  let allowAgentToken = true;
  let verifiedKey: VerifiedApiKey | null = null;
  if (params.credKind !== "admin") {
    verifiedKey = verifyApiKeySync(runtime, profile, params.tokenHash ?? "");
    if (!verifiedKey) {
      throw new UnauthorizedError({ code: "unauthorized", message: "Invalid API key" });
    }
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
    const keyScope =
      params.input.keyScope !== undefined
        ? (params.input.keyScope?.trim() || null)
        : (defCfg?.keyScope !== undefined ? (defCfg.keyScope?.trim() || null) : (existing?.keyScope ?? null));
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

    const now = runtime.now();
    runtime.sql.exec(
      `INSERT INTO agents_index (id, agent_key, token_hash, sealed_token, model, key_scope, repo_id, branch, definition_slug, features_json, created_at, updated_at, agent_key_lc)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?12)
       ON CONFLICT(id) DO UPDATE SET
         key_scope = excluded.key_scope,
         repo_id = excluded.repo_id,
         branch = excluded.branch,
         definition_slug = COALESCE(excluded.definition_slug, agents_index.definition_slug),
         features_json = COALESCE(excluded.features_json, agents_index.features_json),
         updated_at = excluded.updated_at`,
      agentId,
      params.key,
      tokenHash,
      sealedToken,
      followsDefault ? "camelrun/default" : model,
      keyScope,
      repoId,
      branch,
      definitionSlug,
      featuresJson,
      now,
      foldAgentKey(params.key),
    );

    if (params.compatPut) {
      if (!created) throw new ConflictError({ code: "agent_exists", message: `Agent '${params.key}' already exists` });
      const c = params.compatPut;
      compatPutSync(runtime, c.namespace, c.id, { ...c.doc, [c.agentIdField]: agentId }, c.parent);
    }

    let slotAcquired = false;
    let sealedProviderRow: SealedProviderRow | null = null;

    if (params.preacquireRunId) {
      acquireSlotSync(runtime, profile, params.preacquireRunId, agentId);
      slotAcquired = true;
      const lookup = getProviderLookupCandidates(runtime.env, concrete, keyScope);
      if (!lookup.isMock) {
        sealedProviderRow = findSealedProviderRow(runtime, lookup.candidates, keyScope);
      }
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
    ...(typeof params.input.prompt === "string" ? { billing: {
      balanceUsd: profile.balanceUsd, monthlyCapUsd: profile.monthlyCapUsd,
      billingMode: profile.billingMode, hardMonthlyCap: profile.hardMonthlyCap,
      starterCreditUsd: settings.starterCreditUsd, monthSpendUsd: runtime.rpc.getMonthSpendUsd(),
    } } : {}),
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
export async function authorizeAndPrepareRun(runtime: TenantState, params: {
  credKind: "tenant" | "agent" | "admin";
  tokenHash?: string;
  agentIdFromToken?: string;
  idOrKey: string;
  defaultModel: string;
  keyScopeOverride?: string | null;
  operation?: "read" | "run" | "input" | "admin";
  includeProviderCredentials?: boolean;
  preacquireRunId?: string;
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
  const profile = neverInitialized(runtime) ? null : readProfileOrNull(runtime);
  if (!profile) {
    throw new UnauthorizedError({ code: "unauthorized", message: params.credKind === "agent" ? "Invalid agent token" : "Invalid API key" });
  }

  let auth: AuthContext;
  let verifiedKey: VerifiedApiKey | null = null;
  if (params.credKind === "admin") {
    // The HTTP boundary verifies the admin secret before making this RPC.
    auth = { kind: "admin", tenantId: profile.id, scopes: ["*"] };
  } else if (params.credKind === "tenant") {
    verifiedKey = verifyApiKeySync(runtime, profile, params.tokenHash ?? "");
    if (!verifiedKey) throw new UnauthorizedError({ code: "unauthorized", message: "Invalid API key" });
    auth = { kind: "tenant", ...verifiedKey.auth };
    if (params.operation) {
      assertScope(auth, `agent:${params.operation}`);
    }
  } else {
    const verified = verifyAgentTokenSync(runtime,
      profile,
      params.agentIdFromToken ?? "",
      params.tokenHash ?? "",
    );
    if (!verified) throw new UnauthorizedError({ code: "unauthorized", message: "Invalid agent token" });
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

  let agentId: string;
  let model: string;
  let keyScope: string | null = null;

  if (auth.kind === "agent" && auth.agentId === params.idOrKey) {
    const row = resolveAgentSync(runtime, profile, auth.agentId);
    agentId = auth.agentId;
    model = row?.model ?? params.defaultModel;
    keyScope = row?.keyScope ?? null;
  } else {
    const row = resolveAgentSync(runtime, profile, params.idOrKey);
    if (!row) {
      throw new NotFoundError({ code: "agent_not_found", message: `Agent '${params.idOrKey}' not found` });
    }
    if (auth.kind === "agent" && auth.agentId !== row.id) {
      throw new ForbiddenError({ code: "forbidden", message: "Agent token is scoped to a different agent" });
    }
    agentId = row.id;
    model = row.model;
    keyScope = row.keyScope ?? null;
  }
  const settings = starterModelSettings(runtime, profile, params.defaultModel);
  if (requestsDefaultModel(model)) model = settings.defaultModel;
  if (params.keyScopeOverride !== undefined) {
    keyScope = params.keyScopeOverride?.trim() || null;
  }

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
    ...(params.operation === "run" ? { billing: {
      balanceUsd: profile.balanceUsd, monthlyCapUsd: profile.monthlyCapUsd,
      billingMode: profile.billingMode, hardMonthlyCap: profile.hardMonthlyCap,
      starterCreditUsd: settings.starterCreditUsd, monthSpendUsd: runtime.rpc.getMonthSpendUsd(),
    } } : {}),
    slotAcquired,
    prefetchedProvider,
    ...(params.operation === "admin" ? { modelIndexUpdates: true } : {}),
    ...(runAdmitted ? { runAdmitted: true as const } : {}),
  };
}

export async function prefetchProvider(runtime: TenantState, model: string, keyScope: string | null) {
  const lookup = getProviderLookupCandidates(runtime.env, model, keyScope);
  const row = lookup.isMock ? null : findSealedProviderRow(runtime, lookup.candidates, keyScope);
  return { model, keyScope, credentials: row && await openProviderCredentials(runtime, row) };
}

export async function upsertAgentIndex(runtime: TenantState, entry: {
  id: string;
  key: string;
  tokenHash: string;
  sealedToken: string;
  model: string;
  keyScope?: string | null;
  repoId: string | null;
  branch: string;
  definitionSlug: string | null;
}): Promise<void> {
  requireProfile(runtime);
  const now = runtime.now();
  runtime.sql.exec(
    `INSERT INTO agents_index (id, agent_key, token_hash, sealed_token, model, key_scope, repo_id, branch, definition_slug, created_at, updated_at, agent_key_lc)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?12)
     ON CONFLICT(id) DO UPDATE SET
       model = excluded.model,
       key_scope = CASE WHEN ?11 THEN excluded.key_scope ELSE agents_index.key_scope END,
       repo_id = excluded.repo_id,
       branch = excluded.branch,
       definition_slug = COALESCE(excluded.definition_slug, agents_index.definition_slug),
       updated_at = excluded.updated_at`,
    entry.id,
    entry.key,
    entry.tokenHash,
    entry.sealedToken,
    entry.model,
    entry.keyScope?.trim() || null,
    entry.repoId,
    entry.branch,
    entry.definitionSlug,
    now,
    entry.keyScope === undefined ? 0 : 1,
    foldAgentKey(entry.key),
  );
}

export async function updateAgentModel(runtime: TenantState, agentId: string, model: string, revision: number, keyScope?: string | null): Promise<void> {
  requireProfile(runtime);
  if (keyScope !== undefined) {
    runtime.sql.exec(
      "UPDATE agents_index SET model = ?1, model_revision = ?2, key_scope = ?3 WHERE id = ?4 AND model_revision <= ?2",
      model,
      revision,
      keyScope?.trim() || null,
      agentId,
    );
    return;
  }
  runtime.sql.exec(
    "UPDATE agents_index SET model = ?1, model_revision = ?2 WHERE id = ?3 AND model_revision <= ?2",
    model,
    revision,
    agentId,
  );
}

export async function updateAgentRepo(runtime: TenantState, agentId: string, repoId: string | null, branch: string): Promise<void> {
  if (!readProfileOrNull(runtime)) return;
  runtime.sql.exec(
    `UPDATE agents_index SET repo_id = ?1, branch = ?2, updated_at = ?3 WHERE id = ?4`,
    repoId,
    branch,
    runtime.now(),
    agentId,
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
  const activeRows = runtime.sql
    .exec<{ agent_id: string }>(`SELECT DISTINCT agent_id FROM active_leases WHERE expires_at > ?1`, now)
    .toArray();
  const activeIds = new Set(activeRows.map((r) => r.agent_id));

  type AgentIndexRow = {
    id: string;
    agent_key: string;
    model: string;
    key_scope: string | null;
    repo_id: string | null;
    branch: string;
    definition_slug: string | null;
    created_at: number;
    updated_at: number;
    last_run_id: string | null;
    last_run_status: RunReport["status"] | null;
    last_run_at: number | null;
    last_run_error_code: string | null;
    last_run_provider_error: string | null;
  };
  const mapRow = (r: AgentIndexRow): AgentListEntry => ({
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
      .exec<AgentIndexRow>(`SELECT * FROM agents_index ORDER BY updated_at DESC, id DESC LIMIT 200`)
      .toArray();
    return rows.map(mapRow);
  }

  const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
  const offset = parsePaginationCursor(opts.cursor);
  const prefix = opts.prefix?.trim() || "";
  const definitionId = opts.definitionId?.trim() || "";

  const clauses: string[] = [];
  const params: unknown[] = [];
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

  const totalRow = runtime.sql
    .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM agents_index ${whereSql}`, ...params)
    .one();
  const total = Number(totalRow.cnt ?? 0);

  const order = opts.order === "id" ? "id ASC" : "updated_at DESC, id DESC";
  const pageParams = [...params, limit, offset];
  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;
  const rows = runtime.sql
    .exec<AgentIndexRow>(
      `SELECT * FROM agents_index ${whereSql} ORDER BY ${order} LIMIT ?${limitIdx} OFFSET ?${offsetIdx}`,
      ...pageParams,
    )
    .toArray();

  // Include the account-wide failure counts even on filtered pages (V2-L19).
  const { counts, failures24h } = readAgentFailures24h(runtime);
  const agents = rows.map(row => ({ ...mapRow(row), failedRuns24h: counts.get(row.id) ?? 0 }));
  const nextOffset = offset + agents.length;
  return {
    agents,
    ...(nextOffset < total ? { nextCursor: String(nextOffset) } : {}),
    total,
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
