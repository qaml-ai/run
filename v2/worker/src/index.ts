import { SVG_RENDER_LIMITS } from "../../svg-renderer/limits.ts";
import { redactAgentConfigFields } from "./lib/redact.ts";
import {
  handleMediaDeleteRequest,
  handleMediaUploadRequest,
  readSvgRequest,
  recordSvgRenderUsage,
  renderSvg,
  resolveRenderFiles,
} from "./svg-render.ts";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { getAgentTarget } from "./api/agent-target.ts";
import { tryCamelRunApi } from "./api/index.ts";
import { readBoundedRequestText } from "./api/support.ts";
import { AgentDO, getAgentStub } from "./agent-do.ts";
import {
  assertAgentAccess,
  assertTenantScope,
  authenticateRequest,
  canReceiveAgentToken,
  hasScope,
  parseRequestCredentials,
  verifyAdminHeader,
} from "./auth.ts";
import { CamelfsBlobGateway, CamelfsContainerDO, CamelfsEgressGateway } from "./camelfs/container-do.ts";
import { CamelfsLineageDO, getCamelfsLineageStub } from "./camelfs/lineage-do.ts";
import { objectKey } from "./camelfs/objects.ts";
import { EGRESS_DEADLINES, withDeadline } from "./lib/egress.ts";
import { languageInput, resolveUpsertLanguage } from "./lib/language.ts";
import { assertSafeWebhookUrl } from "./lib/webhook-url.ts";
import { normalizeNetworkPolicy } from "./lib/network-policy.ts";
import { assertAgentPolicyStored, assertAgentPolicySupported, normalizeApprovalRequired, normalizeBuiltinTools, resolveAgentPolicy, splitSandboxInput } from "./lib/agent-policy.ts";
import { effectiveVmSize, normalizeInstanceType } from "./lib/vm-size.ts";
import { normalizeWebTools } from "./lib/web-tool-policy.ts";
import { assertEgressSecretsStored, type EgressSecretBinding } from "./lib/egress-secrets.ts";
import { normalizeSandboxEnvironment } from "./lib/sandbox-env.ts";
import { normalizeDelegateRoster } from "./lib/delegate-roster.ts";
import { ensureSandboxEnvironment, sandboxEnvironmentStatus } from "./camelfs/environments.ts";
import {
  channelEmailDomain,
  channelEvents,
  channelUsesAuthorizationSignature,
  createChannelRecord,
  deleteChannelRecord,
  getChannelRecord,
  handleAdapterInbound,
  handleChannelInbound,
  listChannelRecords,
  pairChannel,
  testChannel,
  updateChannelRecord,
  wantsStream,
  type ChannelCreateBody,
} from "./channels.ts";
import {
  hashPassword,
  mintAgentToken,
  mintTenantApiKey,
  openSecret,
  randomId,
  sealSecret,
  sha256Hex,
  verifyPassword,
  vaultSecret,
} from "./crypto.ts";
import { runDecisionClassifier, type DecisionEndpointRequest } from "./decisions.ts";
import {
  handleImageGenerateRequest,
  handleImageGetRequest,
  handleImageModerationRequest,
  handleSpeechRequest,
  handleTranscriptionRequest,
  handleVoiceSearchRequest,
} from "./media.ts";
import {
  mcpProtectedResourceMetadata,
  serveHostedTenantMcp,
  servePerAgentMcp,
} from "./hosted-mcp.ts";
import { runScheduledMonitoring } from "./canary.ts";
import { runCustomerAttentionMonitor } from "./customer-health.ts";
import { runNewCustomerAlerts } from "./new-customer-alerts.ts";
import { normalizeBrowserConfig } from "./browser.ts";
import { normalizeWorkspaceAccess } from "./lib/workspace-access.ts";
import { normalizeSearchConfig } from "./pi/web-search.ts";
import { SCAN_LOGIN_PATH } from "../../shared/scan-login.ts";
import { registerOAuthRoutes } from "./oauth.ts";
import { recordOpsTenantRegistration, registerOpsRoutes } from "./ops-api.ts";
import {
  SELF_SERVE_INFRA_CREDIT_USD,
  normalizeSignupSource,
  recordSignupSourceOnce,
} from "./ops-metadata.ts";
import { requestsDefaultModel, SELF_SERVE_STARTER_CREDIT_USD } from "./starter-credit.ts";
import { executeStatelessRun, parseStatelessRunImages, type StatelessRunInput } from "./stateless-run.ts";
import { handleScanLogin, handleScanLoginAdmin, SCAN_LOGIN_ADMIN_PATH } from "./scan-login.ts";
import { bridgeEvents } from "./sse-bridge.ts";
import { receiveChannelEmail } from "./channels/email-inbound.ts";
import { createAnthropicCompatApp } from "./compat/anthropic/routes.ts";
import { startPreparedRun } from "./agent-run-start.ts";
import { createOpenAICompatApp, fireOpenAIAutomation } from "./compat/openai/routes.ts";
import { registerCompatTimer } from "./lib/compat-timers.ts";
import { registerAutomationInternalFetch } from "./compat/openai/automation-workflow.ts";
import { concreteModelId, DEFAULT_MODEL_ID } from "./pi/models.ts";
import { normalizeSkillSelectors } from "./skills.ts";
import { correctDefaultModelSnapshot, isMissingRpcMethod } from "./tenant-rpc.ts";
import { readAgentDeletion, startAgentDeletion } from "./agent-deletion.ts";
import { getTenantStub, isScanLoginTenantId, legacyGithubMissingEmail, TenantDO } from "./tenant-do.ts";
import { assertSignupEmailAllowed, claimSignupTenant, consumeSignupInvite, enforceAuthRateLimit, signupMode, verifyTurnstile, warnAbuseConfiguration } from "./signup-guard.ts";
import { VoiceCallDO } from "./voice-call-do.ts";
import {
  claimV1Migrations,
  loadV1ExportIndex,
  loadV1ExportTenant,
  matchV1Tenants,
  planV1Migration,
  v1IdentityKeys,
  v1MatchesExcluded,
  v1MigrationEnabled,
  v1ProactiveIdentityKeys,
  type V1ClaimOutcome,
  type V1Match,
} from "./v1-migration.ts";
import { handleLanggraphImport } from "./compat/langgraph/import.ts";
import { handleAgentCore, isAgentCorePath } from "./compat/agentcore/routes.ts";
import {
  handleAdminElevenLabsDiagnostics,
  handleAdminElevenLabsReset,
  handleCreateVoiceCall,
  handleElevenLabsPostCall,
  handleElevenLabsTool,
  handleEndVoiceCall,
  handleGetVoiceCall,
  handleListVoiceCalls,
  handleUpdateVoiceCall,
  handleVoiceCallTranscript,
} from "./voice-api.ts";
import { verifyToolCallbackToken } from "./tool-identity.ts";
import {
  ApiError,
  errorResponse,
  extractApiError,
  isConsoleSignInKeyName,
  normalizeCompactOnIdleConfig,
  toApiErrorResponse,
  type AgentUpsertInput,
  type ChannelWebhookSettings,
  type Env,
  type QueueMessagePayload,
  type StartRunInput,
} from "./types.ts";
import {
  createWebhookRecord,
  deleteWebhookRecord,
  listWebhookRecords,
  parseWebhookEvents,
  sendWebhookTest,
  updateWebhookRecord,
  processEventsQueueBatch,
} from "./webhooks.ts";
import { isDeadLetterQueue, processDeadLetterBatch } from "./events-dlq.ts";

export { TenantDO, AgentDO, VoiceCallDO, CamelfsLineageDO, CamelfsContainerDO, CamelfsBlobGateway, CamelfsEgressGateway };
export { ChannelDO } from "./channels/channel-do.ts";
export { AgentDeletionWorkflow } from "./agent-deletion-workflow.ts";
export { OpenAIAutomationWorkflow } from "./compat/openai/automation-workflow.ts";
export { AbuseStopWorkflow, AbuseUnsuspendWorkflow } from "./abuse-workflows.ts";
export { SignupGuardDO } from "./signup-guard-do.ts";
export { OpsRollupWorkflow } from "./ops-rollup-workflow.ts";
// The durable_object engine of durable tasks (lib/durable-task.ts), and the class each task runs on it.
export { DurableTaskDO } from "./lib/durable-task-do.ts";
import { AgentDeletionWorkflow } from "./agent-deletion-workflow.ts";
import { OpsRollupWorkflow } from "./ops-rollup-workflow.ts";
import { OpenAIAutomationWorkflow } from "./compat/openai/automation-workflow.ts";
import { AbuseStopWorkflow, AbuseUnsuspendWorkflow } from "./abuse-workflows.ts";
import { registerDurableWorkflows } from "./lib/durable-task.ts";
registerDurableWorkflows({
  agent_deletion: AgentDeletionWorkflow, ops_rollup: OpsRollupWorkflow, openai_automation: OpenAIAutomationWorkflow,
  abuse_stop: AbuseStopWorkflow, abuse_unsuspend: AbuseUnsuspendWorkflow,
});
import { scheduleOpsRollup } from "./ops-rollup.ts";
export { AgentCoreDO } from "./compat/agentcore/store.ts";

const app = new Hono<{ Bindings: Env }>();

const defaultCors = cors();
function isHostedMcpPath(path: string): boolean {
  return (
    path === "/mcp" ||
    path === "/v2/mcp" ||
    /^\/v2\/agents\/[^/]+\/mcp$/.test(path) ||
    path === "/.well-known/oauth-authorization-server" ||
    path === "/.well-known/oauth-protected-resource" ||
    path.startsWith("/.well-known/oauth-protected-resource/") ||
    path === "/oauth" ||
    path.startsWith("/oauth/") ||
    path === "/v2/.well-known/oauth-protected-resource/mcp" ||
    /^\/v2\/\.well-known\/oauth-protected-resource\/agents\/[^/]+\/mcp$/.test(path)
  );
}

app.use("*", async (c, next) => {
  if (isHostedMcpPath(c.req.path)) return next();
  return defaultCors(c, next);
});

app.onError((err) => {
  return toApiErrorResponse(err);
});

app.notFound((c) => {
  return errorResponse(404, "not_found", `Route not found: ${c.req.method} ${c.req.path}`);
});

async function fetchRoutes(request: Request, env: Env, ctx: Parameters<typeof app.fetch>[2]): Promise<Response> {
  return await tryCamelRunApi(request, env) ?? app.fetch(request, env, ctx);
}

// ---- Internal Native Cloudflare camelFS Admin Endpoints ----
app.get("/v2/internal/camelfs/lineages/:lineage/outbox", async (c) => {
  if (!verifyAdminHeader(c.env, c.req.raw)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const lineage = c.req.param("lineage");
  const flush = c.req.query("flush") === "1" || c.req.query("flush") === "true";
  const verifyR2Hash = c.req.query("verifyR2Hash") ?? "";
  const status = await getCamelfsLineageStub(c.env, lineage).outboxStatus({ flush });
  let r2Exists: boolean | null = null;
  if (verifyR2Hash && /^[a-f0-9]{64}$/.test(verifyR2Hash) && c.env.CAMELFS_BUCKET) {
    const head = await c.env.CAMELFS_BUCKET.head(objectKey(verifyR2Hash));
    r2Exists = head !== null;
  }
  return c.json({ ...status, r2Exists });
});

app.get("/v2/internal/camelfs/lineages/:lineage/vms", async (c) => {
  if (!verifyAdminHeader(c.env, c.req.raw)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const lineage = c.req.param("lineage");
  const limit = Number(c.req.query("limit") ?? "") || undefined;
  const vms = await getCamelfsLineageStub(c.env, lineage).listVms({ limit });
  return c.json({ vms });
});

app.get("/v2/internal/camelfs/lineages/:lineage/storage", async (c) => {
  if (!verifyAdminHeader(c.env, c.req.raw)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const lineage = c.req.param("lineage");
  const stub = getCamelfsLineageStub(c.env, lineage);
  const prune = c.req.query("prune") === "1" || c.req.query("prune") === "true";
  const maintenance = prune ? await stub.runStorageMaintenance({ force: true }) : null;
  const stats = await stub.storageStats();
  return c.json({ ...stats, maintenance });
});

app.post("/v2/internal/camelfs/import-lineages", async (c) => {
  if (!verifyAdminHeader(c.env, c.req.raw)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const body = (await c.req.json()) as {
    lineages: Array<{
      lineage: string;
      tenantId: string;
      defaultRef: string;
      createdAt: number;
      refs: Array<{ name: string; commit: string; tree: string; updatedAt: number }>;
    }>;
  };
  if (!Array.isArray(body.lineages) || body.lineages.length === 0) {
    throw new ApiError(400, "invalid_request", "`lineages` non-empty array is required");
  }
  if (body.lineages.length > 50) {
    throw new ApiError(400, "invalid_request", "max 50 lineages per batch");
  }
  const results = await Promise.all(
    body.lineages.map((lin) => getCamelfsLineageStub(c.env, lin.lineage).importLineage(lin)),
  );
  let importedRefs = 0;
  let skippedNewerRefs = 0;
  for (const r of results) {
    importedRefs += r.importedRefs;
    skippedNewerRefs += r.skippedNewerRefs;
  }
  return c.json({ count: results.length, importedRefs, skippedNewerRefs });
});

app.post("/v2/internal/camelfs/put-raw-r2", async (c) => {
  if (!verifyAdminHeader(c.env, c.req.raw)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  if (!c.env.CAMELFS_BUCKET) {
    throw new ApiError(503, "camelfs_not_configured", "CAMELFS_BUCKET not configured");
  }
  const key = c.req.query("key") ?? "";
  if (!key.startsWith("objects/")) {
    throw new ApiError(400, "invalid_request", "key must start with objects/");
  }
  const kind = c.req.query("kind") ?? "";
  const body = await c.req.arrayBuffer();
  await c.env.CAMELFS_BUCKET.put(key, body, kind ? { customMetadata: { kind } } : undefined);
  return c.json({ ok: true, key, bytes: body.byteLength });
});

app.get("/v2/internal/camelfs/lineages/:lineage/verify", async (c) => {
  if (!verifyAdminHeader(c.env, c.req.raw)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const lineage = c.req.param("lineage");
  const path = c.req.query("path") ?? "";
  const at = c.req.query("at") || "refs/heads/main";
  const stub = getCamelfsLineageStub(c.env, lineage);
  const refs = await stub.listRefs();
  const ls = await stub.ls({ at, path: "", recursive: true });
  let file = null;
  if (path) {
    file = await stub.read({ at, path });
  }
  return c.json({ lineage, refs: refs.refs, entryCount: ls.entries.length, entries: ls.entries.slice(0, 20), file });
});

// ---- 0. Hosted MCP & OAuth 2.1 Authorization Server Endpoints ----

registerOAuthRoutes(app);

app.all("/v2/mcp", (c) => serveHostedTenantMcp(c.req.raw, c.env, c.executionCtx));
app.all("/mcp", (c) => serveHostedTenantMcp(c.req.raw, c.env, c.executionCtx));
app.all("/v2/agents/:idOrKey/mcp", (c) =>
  servePerAgentMcp(c.req.raw, c.env, c.executionCtx, c.req.param("idOrKey")),
);
app.on(["GET", "OPTIONS"], "/.well-known/oauth-protected-resource", (c) =>
  mcpProtectedResourceMetadata(c.req.raw, c.env, "/mcp"),
);
app.on(["GET", "OPTIONS"], "/.well-known/oauth-protected-resource/mcp", (c) =>
  mcpProtectedResourceMetadata(c.req.raw, c.env, "/mcp"),
);
app.on(["GET", "OPTIONS"], "/.well-known/oauth-protected-resource/ops/mcp", (c) =>
  mcpProtectedResourceMetadata(c.req.raw, c.env, "/ops/mcp"),
);
app.on(["GET", "OPTIONS"], "/.well-known/oauth-protected-resource/v2/mcp", (c) =>
  mcpProtectedResourceMetadata(c.req.raw, c.env, "/v2/mcp"),
);
app.on(["GET", "OPTIONS"], "/.well-known/oauth-protected-resource/v2/agents/:idOrKey/mcp", (c) =>
  mcpProtectedResourceMetadata(
    c.req.raw,
    c.env,
    `/v2/agents/${encodeURIComponent(c.req.param("idOrKey"))}/mcp`,
  ),
);
app.on(["GET", "OPTIONS"], "/v2/.well-known/oauth-protected-resource/mcp", (c) =>
  mcpProtectedResourceMetadata(c.req.raw, c.env, "/v2/mcp"),
);
app.on(["GET", "OPTIONS"], "/v2/.well-known/oauth-protected-resource/agents/:idOrKey/mcp", (c) =>
  mcpProtectedResourceMetadata(
    c.req.raw,
    c.env,
    `/v2/agents/${encodeURIComponent(c.req.param("idOrKey"))}/mcp`,
  ),
);

// ---- 1. Tenants, Keys, Providers, Billing & Definitions (Per-Tenant TenantDO RPC) ----

const createTenantHandler = async (c: { env: Env; req: { raw: Request; json: () => Promise<unknown> }; json: (data: unknown, status?: 201) => Response }) => {
  if (!verifyAdminHeader(c.env, c.req.raw)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    name?: string;
    initialCreditsUsd?: number;
    tier?: string;
    monthlyCapUsd?: number;
    concurrencyLimit?: number;
    rateLimitRpm?: number;
    kind?: "self_serve" | "operator_made" | "operator";
  };
  const name = body.name?.trim();
  if (!name) {
    throw new ApiError(400, "invalid_request", "`name` is required");
  }

  const tenantId = randomId("tnt", 8);
  const minted = await mintTenantApiKey(tenantId);
  const profile = await getTenantStub(c.env, tenantId).initTenant({
    tenantId,
    name,
    tier: body.tier,
    initialCreditsUsd: body.initialCreditsUsd,
    monthlyCapUsd: body.monthlyCapUsd,
    concurrencyLimit: body.concurrencyLimit,
    rateLimitRpm: body.rateLimitRpm,
    keyId: minted.id,
    keyPrefix: minted.prefix,
    keyHash: minted.keyHash,
    // An operator tenant is one of our own products: internal billing, never prepaid (funding-guard.ts).
    billingMode: body.kind === "operator" ? "internal" : "prepaid",
  });

  await recordOpsTenantRegistration(c.env, {
    tenantId: profile.id,
    name: profile.name,
    kind: body.kind === "operator" || body.kind === "self_serve" ? body.kind : "operator_made",
    createdAt: profile.createdAt,
  });

  return c.json(
    {
      tenantId: profile.id,
      name: profile.name,
      apiKey: minted.token,
      balanceUsd: profile.balanceUsd,
    },
    201,
  );
};

app.post("/v2/tenants", createTenantHandler);
app.post("/v2/admin/tenants", createTenantHandler);

// Provider settings are served by `api/groups/providers.ts`.
/** `models`: `{ "<model id>": { contextWindow, maxTokens, input?, reasoning? } }` for models the catalog lacks. */

// ---- 3. Durable Keyed Agents (`/v2/agents`, Native AgentDO RPC) ----

function createOnlyRequested(request: Request): boolean {
  const value = request.headers.get("If-None-Match");
  if (value === null) return false;
  if (value.trim() === "*") return true;
  throw new ApiError(400, "invalid_request", "`If-None-Match` must be `*` (create only); this API has no ETags");
}

function createOnlyRpcError(error: unknown, method: string): never {
  if (isMissingRpcMethod(error, method)) {
    throw new ApiError(503, "create_only_unavailable", "Create-only writes aren't available on this account yet, so nothing was saved. Try again later today.");
  }
  throw error;
}

app.put("/v2/agents/:key", async (c) => {
  const creds = await parseRequestCredentials(c.env, c.req.raw, { allowAdmin: true });
  if (!creds.tenantId.trim()) throw new ApiError(400, "invalid_request", "X-Tenant-Id is required");
  const key = c.req.param("key").trim();
  if (!key) {
    throw new ApiError(400, "invalid_request", "Agent key cannot be empty");
  }
  const createOnly = createOnlyRequested(c.req.raw);
  const input = (await c.req.json().catch(() => ({}))) as AgentUpsertInput;
  const out = await upsertKeyedAgent(c.env, c.executionCtx, creds, key, input, createOnly ? { createOnly: true } : undefined);
  return c.json(out.body, out.status);
});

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

app.get("/v2/agents", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth, "agent:read");
  const tenant = getTenantStub(c.env, auth.tenantId);
  const { limit, cursor, order, prefix, definitionId } = c.req.query();
  if (limit !== undefined || cursor !== undefined) {
    if (limit !== undefined && (!/^\d+$/.test(limit) || !Number.isSafeInteger(Number(limit)) || Number(limit) < 1)) {
      throw new ApiError(400, "invalid_request", "limit must be a positive integer");
    }
    if (order !== undefined && order !== "id" && order !== "recent") {
      throw new ApiError(400, "invalid_request", "order must be id or recent");
    }
    return c.json(await tenant.listAgents({ limit: limit === undefined ? undefined : Math.min(200, Number(limit)), cursor, order, prefix, definitionId }));
  }
  try {
    return c.json(await tenant.listAgentsView());
  } catch (error) {
    if (!isMissingRpcMethod(error, "listAgentsView")) throw error;
    return c.json({ agents: await tenant.listAgents() });
  }
});

app.get("/v2/agents/:idOrKey", async (c) => {
  const { stub, defaultModel } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "read");
  // MCP and webhook tool headers are write-only: agent tokens with agent:read are handed to browsers.
  const { followsDefault, ...state } = await stub.getState(defaultModel);
  const sandboxStatus = state.sandbox
    ? (await sandboxEnvironmentStatus(c.env, state.tenantId, state.sandbox, state.network).catch(() => null)) ?? { state: "pending" }
    : undefined;
  const { instanceType, ...rest } = state;
  return c.json(redactAgentConfigFields({
    ...rest,
    model: followsDefault ? "camelrun/default" : state.model,
    // The environment and the instance type the agent's VMs start at (the default when it names none).
    sandbox: { ...(state.sandbox ?? {}), instanceType: effectiveVmSize(instanceType, c.env) },
    ...(sandboxStatus ? { sandboxStatus } : {}),
  }));
});

app.patch("/v2/agents/:idOrKey/model", async (c) => {
  const { auth, stub, modelIndexUpdates, defaultModel } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "admin");
  const body = await c.req.json().catch(() => null) as { model?: unknown; expectedModel?: unknown; keyScope?: unknown } | null;
  if (typeof body?.model !== "string" || !body.model.trim() ||
      typeof body.expectedModel !== "string" || !body.expectedModel.trim()) {
    throw new ApiError(400, "invalid_request", "model and expectedModel are required");
  }
  if (body.keyScope !== undefined && body.keyScope !== null && typeof body.keyScope !== "string") {
    throw new ApiError(400, "invalid_request", "keyScope must be a string or null");
  }
  if (!modelIndexUpdates) {
    throw new ApiError(503, "model_update_unavailable", "The tenant is still using an earlier runtime version");
  }
  const followsDefault = requestsDefaultModel(body.model);
  const model = followsDefault
    ? defaultModel ?? (await getTenantStub(c.env, auth.tenantId).getMe()).defaultModel ?? c.env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID
    : body.model.trim();
  return c.json(await stub.updateModelIfIdle(
    model,
    body.expectedModel.trim(),
    body.keyScope === undefined ? undefined : (body.keyScope?.trim() || null),
    followsDefault,
  ));
});

app.patch("/v2/agents/:idOrKey/spend-limit", async (c) => {
  const { auth, agentId, stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "admin");
  const body = await c.req.json().catch(() => null) as { spendLimitUsd?: unknown; expectedSpendLimitUsd?: unknown } | null;
  if (typeof body?.spendLimitUsd !== "number" || !Number.isFinite(body.spendLimitUsd) || body.spendLimitUsd < 0 ||
      typeof body.expectedSpendLimitUsd !== "number" || !Number.isFinite(body.expectedSpendLimitUsd) || body.expectedSpendLimitUsd < 0) {
    throw new ApiError(400, "invalid_spend_limit", "Spend limits must be finite non-negative numbers");
  }
  return c.json(await stub.updateSpendLimitIfIdle({ tenantId: auth.tenantId, agentId }, body.spendLimitUsd, body.expectedSpendLimitUsd));
});

app.delete("/v2/agents/:idOrKey", async (c) => {
  const { auth, agentId } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "admin");
  const deletion = await startAgentDeletion(c.env, { tenantId: auth.tenantId, agentId });
  // 202 while the deletion Workflow runs; 200 when it had already finished (a repeated DELETE).
  return c.json(deletion, deletion.status === "deleted" ? 200 : 202, { Location: deletion.statusUrl });
});

/**
 * The agent's deletion. It answers after the agent is gone too (its index entry and storage are removed, its tombstone
 * is not), so it is looked up by id when the key no longer resolves.
 */
app.get("/v2/agents/:idOrKey/deletion", async (c) => {
  const idOrKey = c.req.param("idOrKey");
  let tenantId: string;
  let agentId: string;
  try {
    const target = await getAgentTarget(c.env, c.req.raw, idOrKey, "read");
    tenantId = target.auth.tenantId;
    agentId = target.agentId;
  } catch (error) {
    if (extractApiError(error)?.status !== 404 || !idOrKey.startsWith("agt_")) throw error;
    const auth = await authenticateRequest(c.env, c.req.raw);
    assertTenantScope(auth, "agent:read");
    tenantId = auth.tenantId;
    agentId = idOrKey;
  }
  const deletion = await readAgentDeletion(c.env, tenantId, agentId);
  if (!deletion) throw new ApiError(404, "deletion_not_found", "This agent has no deletion");
  return c.json(deletion);
});

app.put("/v2/agents/:idOrKey/repo", async (c) => {
  const { stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "admin");
  return c.json(await stub.ensureAgentRepository());
});

async function startAgentRun(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, idOrKey: string) {
  const creds = await parseRequestCredentials(env, request);
  if (creds.kind === "admin") {
    throw new ApiError(401, "unauthorized", "Missing Bearer token");
  }
  const body = (await request.json()) as StartRunInput;
  if (body.actor !== undefined && creds.kind !== "tenant") {
    throw new ApiError(403, "forbidden", "A tenant credential is required to set the run actor");
  }
  if (body.keyScope !== undefined && creds.kind !== "tenant") {
    throw new ApiError(403, "forbidden", "A tenant credential is required to override keyScope");
  }
  const preacquireRunId = body.whileRunning !== "steer" ? randomId("run", 8) : undefined;
  const tenantStub = getTenantStub(env, creds.tenantId);
  const prep = await tenantStub.authorizeAndPrepareRun({
    credKind: creds.kind,
    tokenHash: creds.tokenHash,
    agentIdFromToken: creds.kind === "agent" ? creds.agentId : undefined,
    idOrKey,
    defaultModel: env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID,
    ...(body.keyScope !== undefined ? { keyScopeOverride: body.keyScope?.trim() || null } : {}),
    operation: "run",
    includeProviderCredentials: true,
    preacquireRunId,
  });
  return Response.json(
    await startPreparedRun(env, ctx, creds.tenantId, prep, preacquireRunId, (stub, hints) => stub.startRun(body, hints)),
  );
}

app.post("/v2/agents/:idOrKey/runs", (c) => startAgentRun(c.req.raw, c.env, c.executionCtx, c.req.param("idOrKey")));

app.get("/v2/agents/:idOrKey/runs", async (c) => {
  const { stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "read");
  return c.json(await stub.getRunState());
});

app.get("/v2/agents/:idOrKey/runs/:runId", async (c) => {
  const { stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "read");
  return c.json(await stub.getRun(c.req.param("runId"), c.req.query("by") === "idempotency-key"));
});

app.post("/v2/agents/:idOrKey/abort", async (c) => {
  const { stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "run");
  const body = (await c.req.json().catch(() => ({}))) as { keepQueued?: boolean; supersedeInputs?: boolean };
  return c.json(await stub.abortRuns(body));
});

app.get("/v2/agents/:idOrKey/events", async (c) => {
  const { stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "read", true);
  const accept = c.req.header("Accept") ?? "";
  if (accept.includes("text/event-stream")) {
    const url = new URL(c.req.url);
    const after = Number(c.req.header("Last-Event-ID") ?? url.searchParams.get("after") ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) {
      throw new ApiError(400, "invalid_request", "The event cursor must be a non-negative integer");
    }
    return bridgeEvents(stub, {
      after,
      runId: url.searchParams.get("runId") || null,
      follow: url.searchParams.get("follow") === "1",
    }, c.req.raw.signal);
  }
  const cursor = c.req.query("after");
  const after = cursor === "latest" ? "latest" : cursor ? Number(cursor) : 0;
  const runId = c.req.query("runId") || null;
  return c.json(await stub.getEvents({ after, runId }));
});

app.get("/v2/agents/:idOrKey/ws", async (c) => {
  const { stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "run", true);
  return stub.fetch(new Request("https://agent.internal/ws", c.req.raw));
});

app.get("/v2/agents/:idOrKey/history", async (c) => {
  const { stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "read");
  const afterParam = c.req.query("after");
  const beforeParam = c.req.query("before");
  const before = beforeParam === "latest" ? Number.MAX_SAFE_INTEGER : beforeParam === undefined ? undefined : Number(beforeParam);
  if (before !== undefined && (afterParam !== undefined || !Number.isSafeInteger(before) || before < 1)) {
    throw new ApiError(400, "invalid_request", "Use either after or before, where before is a positive sequence or latest");
  }
  const after = afterParam ? Number(afterParam) : 0;
  const limit = c.req.query("limit") ? Number(c.req.query("limit")) : 50;
  return c.json(await stub.getHistory({ after, limit, before }));
});

// LangGraph Agent Server / Deep Agents importer (compat/langgraph). It writes through these same /v2 routes with the
// caller's own key, so it gets their auth, scopes and quotas.
app.post("/v2/import/langgraph", (c) =>
  handleLanggraphImport(c.req.raw, c.env, (request) => fetchRoutes(request, c.env, c.executionCtx)),
);

app.post("/v2/agents/:idOrKey/import-history", async (c) => {
  const { stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "admin");
  const body = (await c.req.json().catch(() => null)) as {
    messages?: unknown;
    append?: unknown;
    compaction?: { id: string; upToSeq: number; summary: string; createdAt: number } | null;
    appendFromAgentId?: unknown;
  } | null;
  if (!body || typeof body !== "object") {
    throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  if (body.messages !== undefined && !Array.isArray(body.messages)) {
    throw new ApiError(400, "invalid_request", "`messages` must be an array");
  }
  if (
    body.appendFromAgentId !== undefined &&
    body.appendFromAgentId !== null &&
    typeof body.appendFromAgentId !== "string"
  ) {
    throw new ApiError(400, "invalid_request", "`appendFromAgentId` must be a string or null");
  }
  return c.json(
    await stub.importHistory({
      messages: body.messages as import("./types.ts").StoredMessage[] | undefined,
      append: Boolean(body.append),
      compaction: body.compaction ?? null,
      appendFromAgentId: (body.appendFromAgentId as string | null | undefined) ?? null,
    }),
  );
});

app.post("/v2/agents/:idOrKey/compact", async (c) => {
  const { stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "run");
  const body = (await c.req.json().catch(() => ({}))) as { summary?: string; keepLast?: number };
  return c.json(await stub.compactHistory(body));
});

app.post("/v2/agents/:idOrKey/reset-context", async (c) => {
  const { stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "run");
  const body = (await c.req.json().catch(() => ({}))) as { summary?: string; keepLast?: number };
  return c.json(await stub.resetContext(body));
});

app.post("/v2/agents/:idOrKey/fork", async (c) => {
  const { auth, stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "admin");
  const body = (await c.req.json().catch(() => ({}))) as {
    key?: string;
    atSeq?: number;
    atCommit?: string;
    forkRepo?: boolean;
    instructions?: string;
    toolIdentity?: AgentUpsertInput["toolIdentity"];
  };
  if (body.atCommit !== undefined && (typeof body.atCommit !== "string" || !body.atCommit.trim())) {
    throw new ApiError(400, "invalid_at_commit", "`atCommit` must be a non-empty commit hash string");
  }
  const identity = body.toolIdentity;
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
  const forked = await stub.forkAgent(body);
  if (!canReceiveAgentToken(auth)) {
    const { agentToken: _redacted, ...rest } = forked;
    return c.json(rest);
  }
  return c.json(forked);
});

app.post("/v2/agents/:idOrKey/inputs/:inputId", async (c) => {
  const { auth, stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "input");
  const body = (await c.req.json().catch(() => ({}))) as {
    approved?: boolean;
    answer?: unknown;
    wait?: boolean;
    actor?: string;
    message?: string;
  };
  if (body.actor !== undefined && auth.kind !== "tenant") {
    throw new ApiError(403, "forbidden", "A tenant credential is required to set the input actor");
  }
  return c.json(await stub.respondToInput(c.req.param("inputId"), body, auth.kind === "tenant"));
});

app.get("/v2/agents/:idOrKey/inputs", async (c) => {
  const { stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "read");
  return c.json({ runs: await stub.getRunsWithPendingInputs() });
});

app.post("/v2/agents/:idOrKey/workflows", async (c) => {
  const { stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "run");
  const body = (await c.req.json()) as {
    code: string;
    idempotencyKey?: string;
    wait?: boolean;
  };
  const out = await stub.runWorkflow(body);
  // `wait: false` answers `202` with the `running` record; read it with GET .../workflows/:workflowId.
  return c.json(out, out.status === "running" ? 202 : out.status === "completed" ? 200 : 422);
});

app.get("/v2/agents/:idOrKey/workflows/:workflowId", async (c) => {
  const { stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "read");
  return c.json(await stub.getWorkflow(c.req.param("workflowId")));
});

app.post("/v2/agents/:idOrKey/dream", async (c) => {
  const { stub } = await getAgentTarget(c.env, c.req.raw, c.req.param("idOrKey"), "run");
  return c.json(await stub.triggerDream());
});

// ---- 4. Stateless Runs, Decisions, Voice (on AgentDO), Channels, Media & Webhooks ----

app.post("/v2/runs", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth, "agent:run");
  const body = (await c.req.json()) as StatelessRunInput;
  if ((body as { browserCredentials?: unknown }).browserCredentials !== undefined) {
    throw new ApiError(400, "invalid_request", "`browserCredentials` apply to an agent's browser sessions (POST /v2/agents/:id/runs); a stateless run has none");
  }
  if (body.language !== undefined) {
    body.language = languageInput(body.language);
  }
  // Same gate as an agent run: tenant rate limit and a busy slot for the run's duration. Balance and BYOK
  // resolution happen inside executeStatelessRun, before the first model call.
  const tenant = getTenantStub(c.env, auth.tenantId);
  const leaseId = randomId("srun", 8);
  await tenant.checkRateLimit("runs");
  const slot = await tenant.acquireSlot(leaseId, leaseId);
  try {
    const out = await executeStatelessRun(c.env, auth.tenantId, body, c.req.raw.signal, false, undefined, slot.defaultModel);
    return c.json(out);
  } finally {
    // The lease expires on its own (600 s) if this release is lost; nothing about money depends on it.
    await tenant.releaseSlot(leaseId).catch((error) => {
      console.warn(JSON.stringify({ event: "stateless_run_slot_release_failed", leaseId, error: error instanceof Error ? error.message : String(error) }));
    });
  }
});

app.post("/v2/runs/text", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth, "agent:run");
  if (auth.tenantId !== c.env.BUILDER_CUTOVER_CREDIT_TENANT_ID) {
    throw new ApiError(404, "not_found", "Text runs are unavailable for this tenant");
  }
  const key = c.req.header("idempotency-key")?.toLowerCase();
  if (!key || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(key)) {
    throw new ApiError(400, "invalid_request", "Text runs require a UUID v4 Idempotency-Key");
  }
  const body = await c.req.json().catch(() => null) as {
    input?: string;
    instructions?: string;
    language?: unknown;
    outputSchema?: Record<string, unknown>;
    timeoutMs?: number;
    model?: string;
    images?: unknown;
  } | null;
  const { input, instructions, language, outputSchema, timeoutMs, model, images } = body ?? {};
  const trimmedModel = model === undefined ? undefined : (typeof model === "string" ? model.trim() : null);
  if (typeof input !== "string" || !input.trim() || (instructions !== undefined && typeof instructions !== "string") ||
      (trimmedModel !== undefined && !trimmedModel) ||
      typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000 ||
      (outputSchema !== undefined && (outputSchema?.type !== "object" || outputSchema.additionalProperties !== true ||
        Object.keys(outputSchema).length !== 2))) {
    throw new ApiError(400, "invalid_request", "Text runs need text, a deadline of at most 60000 ms, and optionally JSON object output");
  }
  const validatedLanguage = language !== undefined ? languageInput(language) : undefined;
  const validatedImages = parseStatelessRunImages(images);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([c.req.raw.signal, deadline]);
  const tenant = getTenantStub(c.env, auth.tenantId);
  const leaseId = randomId("srun", 8);
  let acquired = false;
  try {
    // New duplicate claims use their own name. Existing tenant objects can still be on an older
    // version during deferred upgrades, so they only receive the original billing and quota RPCs.
    await getTenantStub(c.env, `camelrun:text-run-admission:${auth.tenantId}`).claimTextRun(key);
    await tenant.checkRateLimit("runs");
    const slot = await tenant.acquireSlot(leaseId, leaseId, timeoutMs);
    acquired = true;
    signal.throwIfAborted();
    const reply = await executeStatelessRun(c.env, auth.tenantId, {
      input,
      instructions,
      ...(validatedLanguage !== undefined ? { language: validatedLanguage } : {}),
      outputSchema,
      model: trimmedModel ?? undefined,
      ...(validatedImages
        ? { images: validatedImages.map(({ contentType, base64 }) => ({ mediaType: contentType, data: base64 })) }
        : {}),
      maxSteps: 1,
    }, signal, true, undefined, slot.defaultModel);
    signal.throwIfAborted();
    return c.json(reply);
  } catch (error) {
    if (deadline.aborted) throw new ApiError(408, "deadline_exceeded", "The model exceeded its deadline");
    throw error;
  } finally {
    if (acquired) await tenant.releaseSlot(leaseId).catch(() => {});
  }
});

app.post("/v2/decisions", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth, "agent:run");
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  const out = await runDecisionClassifier(
    c.env,
    auth.tenantId,
    body as DecisionEndpointRequest,
    withDeadline(EGRESS_DEADLINES.decisionsMs, c.req.raw.signal),
  );
  return c.json(out);
});

app.post("/v2/voice/calls", (c) => handleCreateVoiceCall(c));
app.get("/v2/voice/calls", (c) => handleListVoiceCalls(c));
app.get("/v2/voice/calls/:id", (c) => handleGetVoiceCall(c));
app.patch("/v2/voice/calls/:id", (c) => handleUpdateVoiceCall(c));
app.delete("/v2/voice/calls/:id", (c) => handleEndVoiceCall(c, false));
app.post("/v2/voice/calls/:id/end", (c) => handleEndVoiceCall(c, true));
app.post("/v2/voice/calls/:id/transcript", (c) => handleVoiceCallTranscript(c));
app.post("/v2/voice/providers/elevenlabs/post-call", (c) => handleElevenLabsPostCall(c));
app.post("/v2/voice/providers/elevenlabs/tools/:tool", (c) => handleElevenLabsTool(c));
app.get("/v2/admin/voice/elevenlabs", (c) => handleAdminElevenLabsDiagnostics(c));
app.post("/v2/admin/voice/elevenlabs/reset", (c) => handleAdminElevenLabsReset(c));

async function channelAuth(c: { env: Env; req: { raw: Request } }) {
  const auth = await authenticateRequest(c.env, c.req.raw, { allowAdmin: true });
  assertTenantScope(auth);
  if (!auth.tenantId.trim()) throw new ApiError(400, "invalid_request", "X-Tenant-Id is required");
  return auth;
}

app.post("/v2/channels", async (c) => {
  const auth = await channelAuth(c);
  const body = (await c.req.json()) as ChannelCreateBody;
  if (body.id !== undefined && auth.kind !== "admin") {
    throw new ApiError(403, "forbidden", "Only an admin can specify a channel ID");
  }
  const created = await createChannelRecord(c.env, auth.tenantId, body, c.req.raw);
  return c.json(created, 201);
});

app.get("/v2/channels", async (c) => {
  const auth = await channelAuth(c);
  const channels = await listChannelRecords(c.env, auth.tenantId, c.req.raw);
  return c.json({ channels, emailDomain: channelEmailDomain(c.env) });
});

app.get("/v2/channels/:id", async (c) => {
  const auth = await channelAuth(c);
  return c.json(await getChannelRecord(c.env, auth.tenantId, c.req.param("id"), c.req.raw));
});

app.patch("/v2/channels/:id", async (c) => {
  const auth = await channelAuth(c);
  const body = (await c.req.json()) as ChannelCreateBody & { status?: "active" | "disabled" };
  return c.json(await updateChannelRecord(c.env, auth.tenantId, c.req.param("id"), body, c.req.raw));
});

app.delete("/v2/channels/:id", async (c) => {
  const auth = await channelAuth(c);
  const result = await deleteChannelRecord(c.env, auth.tenantId, c.req.param("id"));
  if (!result.deleted) {
    throw new ApiError(404, "not_found", "Channel not found");
  }
  return c.json(result);
});

app.post("/v2/channels/:id/pair", async (c) => {
  const auth = await channelAuth(c);
  return c.json(await pairChannel(c.env, auth.tenantId, c.req.param("id")), 201);
});

app.get("/v2/channels/:id/events", async (c) => {
  const auth = await channelAuth(c);
  const limit = Number(c.req.query("limit") ?? "100");
  const before = c.req.query("before");
  return c.json(await channelEvents(c.env, auth.tenantId, c.req.param("id"), {
    limit: Number.isFinite(limit) ? limit : 100,
    ...(before && /^\d+$/.test(before) ? { before: Number(before) } : {}),
  }));
});

app.post("/v2/channels/:id/test", async (c) => {
  const auth = await channelAuth(c);
  const body = (await c.req.json().catch(() => ({}))) as { text?: unknown };
  return c.json(await testChannel(c.env, auth.tenantId, c.req.param("id"), body.text));
});

const MAX_CHANNEL_WEBHOOK_BYTES = 1024 * 1024; // 1 MiB

/**
 * The callback of an async webhook tool: the tool's server POSTs the result of a call it answered with `202 Accepted`.
 * Not a tenant API route: it is authenticated by the call's own bearer token (signed with the runtime's tool identity
 * key, see `signToolCallbackToken`), which names the tenant, agent, run and call and expires with the call's wait.
 * Idempotent: the first result wins, and a retry gets `200 {"status":"duplicate"}`.
 */
const MAX_TOOL_CALLBACK_BYTES = 1_100_000;
app.post("/v2/tool-callbacks/:callId", async (c) => {
  const header = c.req.header("authorization") ?? "";
  const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
  if (!token) throw new ApiError(401, "unauthorized", "A callback needs the bearer token sent with the call");
  const claims = await verifyToolCallbackToken(c.env, token);
  if (claims.callId !== c.req.param("callId")) {
    throw new ApiError(403, "forbidden", "The token is for another call");
  }
  const raw = await readBoundedRequestText(c.req.raw, MAX_TOOL_CALLBACK_BYTES);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new ApiError(400, "invalid_request", "The callback body must be JSON");
  }
  const record = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  const hasError = record !== null && "error" in record;
  if (!record || (!hasError && !("result" in record))) {
    throw new ApiError(400, "invalid_request", 'The callback body must be {"result": ...} or {"error": "..."}');
  }
  const outcome = await getAgentStub(c.env, claims.agent).deliverToolCallback({
    tenantId: claims.tenant,
    runId: claims.runId,
    callId: claims.callId,
    ok: !hasError,
    ...(hasError
      ? { error: typeof record.error === "string" ? record.error : JSON.stringify(record.error) }
      : { result: (record.result ?? null) as never }),
  });
  if (outcome === "delivered") return c.json({ status: "accepted" }, 200);
  if (outcome === "duplicate") return c.json({ status: "duplicate" }, 200);
  if (outcome === "rejected") throw new ApiError(403, "forbidden", "The callback does not match the parked call");
  throw new ApiError(410, "tool_call_closed", "The call is no longer waiting for a result (it finished, timed out or was cancelled)");
});

app.on("POST", ["/channels/webhook/:id", "/v2/channels/:id/inbound"], async (c) => {
  const rawBody = await readBoundedRequestText(c.req.raw, MAX_CHANNEL_WEBHOOK_BYTES);
  let authedTenantId: string | undefined;
  if (c.req.header("Authorization")) {
    try {
      const auth = await authenticateRequest(c.env, c.req.raw);
      assertTenantScope(auth);
      authedTenantId = auth.tenantId;
    } catch (error) {
      // A webhook may use Authorization for its own token or HMAC. Invalid
      // CamelRun credentials retain their error on every other channel.
      if (!(await channelUsesAuthorizationSignature(c.env, c.req.param("id")))) throw error;
    }
  }
  const channelId = c.req.param("id");
  // Telegram, Slack: verified, recorded and acknowledged by the ChannelDO, then run.
  const adapterResponse = await handleAdapterInbound(c.env, channelId, rawBody, c.req.raw, authedTenantId);
  if (adapterResponse) return adapterResponse;
  const isLegacyWebhook = c.req.path.startsWith("/channels/webhook/");
  const stream = !isLegacyWebhook && wantsStream(c.req.raw);
  const out = await handleChannelInbound(
    c.env,
    channelId,
    rawBody,
    c.req.raw.headers,
    authedTenantId,
    // Legacy v1 webhook receivers (e.g. external cron/NAS radars) expect an
    // immediate 202 Accepted while multi-agent runs execute durably in AgentDO.
    // A streamed reply starts the run without waiting and returns its events.
    { wait: !isLegacyWebhook && !stream },
  );
  if (stream && typeof out.agentId === "string" && typeof out.runId === "string" && out.duplicate !== true) {
    const upstream = await bridgeEvents(getAgentStub(c.env, out.agentId), { after: 0, runId: out.runId, follow: true }, c.req.raw.signal);
    const streamed = new Response(upstream.body, upstream);
    streamed.headers.set("X-CamelRun-Run", out.runId);
    streamed.headers.set("X-CamelRun-Agent-Key", String(out.agentKey ?? ""));
    return streamed;
  }
  // Preserve Slack's challenge response; accepted deliveries use HTTP 202 on both URLs.
  return c.json(out, typeof out.challenge === "string" ? 200 : 202);
});

app.post("/v2/transcriptions", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth);
  return handleTranscriptionRequest(c.env, auth.tenantId, c.req.raw);
});

app.post("/v2/speech", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth);
  return handleSpeechRequest(c.env, auth.tenantId, c.req.raw);
});

app.get("/v2/voices/search", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth);
  return handleVoiceSearchRequest(c.env, auth.tenantId, c.req.raw);
});

app.post("/v2/moderations/images", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth);
  return handleImageModerationRequest(c.env, auth.tenantId, c.req.raw);
});

app.post("/v2/images", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth);
  return handleImageGenerateRequest(c.env, auth.tenantId, c.req.raw);
});

app.post("/v2/media", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth);
  return handleMediaUploadRequest(c.env, auth.tenantId, c.req.raw);
});

app.delete("/v2/media/:id", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth);
  return handleMediaDeleteRequest(c.env, auth.tenantId, c.req.param("id"));
});

app.post("/v2/images/render", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth);
  const body = await readSvgRequest(c.req.raw);
  if (!body || typeof body !== "object" || body.format !== undefined && body.format !== "png") {
    throw new ApiError(400, "invalid_svg", "Supply an SVG and select PNG output");
  }
  const startedAt = Date.now();
  const deadline = {
    deadlineAt: startedAt + SVG_RENDER_LIMITS.renderTimeoutMs,
    timeoutMs: SVG_RENDER_LIMITS.renderTimeoutMs,
  };
  const tenantStub = getTenantStub(c.env, auth.tenantId);
  let rendered: Awaited<ReturnType<typeof renderSvg>>;
  try {
    const files = await resolveRenderFiles(c.env, auth.tenantId, body.files, deadline);
    rendered = await renderSvg(c.env, body.svg, files, deadline);
  } catch (error) {
    c.executionCtx.waitUntil(recordSvgRenderUsage(tenantStub, Date.now() - startedAt, "POST /v2/images/render", {
      ok: false,
      code: error instanceof ApiError ? error.code : "internal_error",
    }));
    throw error;
  }
  // Usage is recorded off the response path: the caller gets the PNG without waiting on the TenantDO call.
  c.executionCtx.waitUntil(recordSvgRenderUsage(tenantStub, Date.now() - startedAt, "POST /v2/images/render"));
  if (rendered.fallbackScripts && rendered.fallbackScripts.length > 0) {
    c.header("X-Fallback-Scripts", rendered.fallbackScripts.join(","));
  }
  return c.json(rendered);
});

const MEDIA_READ_SCOPES = ["media:read", "repo:read", "agent:read", "mcp"] as const;

const getImageHandler = async (c: {
  env: Env;
  req: {
    raw: Request;
    header: (name: string) => string | undefined;
    param: (name: string) => string;
    query: (name: string) => string | undefined;
  };
}) => {
  const exp = c.req.query("exp");
  const sig = c.req.query("sig");
  const hasSignedParams = Boolean(exp && sig);
  let tenantId: string | undefined;
  let requireSignedUrl = false;

  if (c.req.header("Authorization")) {
    let auth: Awaited<ReturnType<typeof authenticateRequest>> | null = null;
    try {
      auth = await authenticateRequest(c.env, c.req.raw);
    } catch (err) {
      if (!hasSignedParams || !(err instanceof ApiError) || err.status !== 401) {
        throw err;
      }
      // A client may attach a default/unrelated Bearer header when fetching a signed URL;
      // fall through to signed URL verification below.
    }
    if (auth) {
      tenantId = auth.tenantId;
      if (auth.kind === "agent" || !hasScope(auth, MEDIA_READ_SCOPES)) {
        if (!hasSignedParams) {
          throw new ApiError(
            403,
            "forbidden",
            auth.kind === "agent"
              ? "Agent-scoped tokens require a signed URL to read media"
              : "Missing required scope: media:read",
          );
        }
        requireSignedUrl = true;
      }
    }
  }
  return handleImageGetRequest(c.env, c.req.param("id"), tenantId, {
    exp,
    sig,
    requireSignedUrl,
  });
};

app.get("/v2/images/:id", getImageHandler);
app.get("/v2/media/:id", getImageHandler);

app.post("/v2/webhooks", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth);
  const body = (await c.req.json()) as {
    url: string;
    events?: unknown;
    secret?: string;
  };
  assertSafeWebhookUrl(body.url, c.env);
  body.events = parseWebhookEvents(body.events);
  const created = await createWebhookRecord(c.env, auth.tenantId, body);
  return c.json(created, 201);
});

app.get("/v2/webhooks", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth);
  const webhooks = await listWebhookRecords(c.env, auth.tenantId);
  return c.json({ webhooks });
});

app.patch("/v2/webhooks/:id", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth);
  const body = await c.req.json().catch(() => null);
  return c.json(await updateWebhookRecord(c.env, auth.tenantId, c.req.param("id"), body));
});

app.post("/v2/webhooks/:id/test", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth);
  const delivery = await sendWebhookTest(c.env, auth.tenantId, c.req.param("id"));
  return c.json({ delivery });
});

app.delete("/v2/webhooks/:id", async (c) => {
  const auth = await authenticateRequest(c.env, c.req.raw);
  assertTenantScope(auth);
  const deleted = await deleteWebhookRecord(c.env, auth.tenantId, c.req.param("id"));
  if (!deleted) {
    throw new ApiError(404, "not_found", "Webhook not found");
  }
  return c.json({ deleted: true });
});

// ---- 5. Console Accounts (DO-backed, zero Postgres, admin-authenticated for ingress) ----

const CONSOLE_ACCOUNTS_DO_NAME = "__console_accounts__";
const DUMMY_PASSWORD_HASH = "0".repeat(64);
const DUMMY_PASSWORD_SALT = "0".repeat(32);

function consoleAuthContext(raw: { ip?: unknown; asn?: unknown; hostname?: unknown } | undefined) {
  return {
    ip: typeof raw?.ip === "string" && raw.ip.length <= 64 ? raw.ip : "unknown",
    ...(typeof raw?.asn === "number" && Number.isInteger(raw.asn) && raw.asn >= 0 ? { asn: raw.asn } : {}),
    hostname: typeof raw?.hostname === "string" ? raw.hostname : "",
  };
}

function normalizeConsoleEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

async function selfServeSignupCredits(env: Env, email: string, tenantId: string) {
  const account = await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).lookupConsoleAccount({
    identityKeys: [`email:${email}`, `oauth_email:${email}`], email, matchNormalizedEmail: true,
  });
  // Password and OAuth may reserve different tenants before either has saved its console account.
  // A separate, cross-provider reservation makes the grant retryable for just one tenant.
  const eligible = !account && await env.SIGNUP_GUARD_DO!.getByName("signup-starter-grants")
    .claimTenantIdentities([await sha256Hex(email)], tenantId) === tenantId;
  return {
    initialStarterCreditUsd: eligible ? SELF_SERVE_STARTER_CREDIT_USD : 0,
    initialInfraCreditUsd: SELF_SERVE_INFRA_CREDIT_USD,
  };
}

async function ensureTenantConsoleKey(
  env: Env,
  tenantId: string,
  displayName: string,
  existingSealedKey: string | null,
  credits: { initialStarterCreditUsd?: number; initialInfraCreditUsd?: number } = {},
): Promise<{ apiKey: string; sealedConsoleKey: string; rotated: boolean }> {
  const tenantStub = getTenantStub(env, tenantId);
  if (existingSealedKey) {
    const apiKey = await openSecret(existingSealedKey, vaultSecret(env));
    if (await tenantStub.verifyApiKey(await sha256Hex(apiKey))) {
      return { apiKey, sealedConsoleKey: existingSealedKey, rotated: false };
    }
  }
  const owner = getTenantStub(env, `__console_session_key__:${tenantId}`);
  const sealedConsoleKey = await owner.ensureConsoleSessionKey(tenantId, displayName, credits);
  return { apiKey: await openSecret(sealedConsoleKey, vaultSecret(env)), sealedConsoleKey, rotated: existingSealedKey !== null };
}

async function committedConsoleKey(
  env: Env,
  tenantId: string,
  key: Awaited<ReturnType<typeof ensureTenantConsoleKey>>,
  savedKey: string | null,
  previousKey?: string | null,
): Promise<string> {
  // An older directory may return the revoked key. The replacement already authenticates.
  if (!savedKey || savedKey === key.sealedConsoleKey || (key.rotated && savedKey === previousKey)) return key.apiKey;
  // Another login committed first. Only its key is handed out.
  const winner = await openSecret(savedKey, vaultSecret(env));
  return await getTenantStub(env, tenantId).verifyApiKey(await sha256Hex(winner)) ? winner : key.apiKey;
}

app.post("/v2/admin/console/auth-config", async (c) => {
  if (!verifyAdminHeader(c.env, c.req.raw)) throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  return c.json({
    signupMode: signupMode(c.env),
    turnstileSiteKey: c.env.TURNSTILE_SITE_KEY && c.env.TURNSTILE_SECRET ? c.env.TURNSTILE_SITE_KEY : null,
  });
});

app.post("/v2/admin/console/oauth-login", async (c) => {
  if (!verifyAdminHeader(c.env, c.req.raw)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    provider?: unknown;
    emailVerified?: unknown;
    emailVerificationUnavailable?: unknown;
    verifiedEmails?: unknown;
    authContext?: { ip?: unknown; asn?: unknown; hostname?: unknown };
    turnstileToken?: unknown;
    inviteCode?: unknown;
    externalId?: unknown;
    email?: unknown;
    login?: unknown;
    name?: unknown;
    signupSource?: unknown;
    ref?: unknown;
    from?: unknown;
  };
  const provider = body.provider === "github" || body.provider === "google" ? body.provider : null;
  const externalId = typeof body.externalId === "string" ? body.externalId.trim() : "";
  if (!provider || !externalId) {
    throw new ApiError(400, "invalid_request", "`provider` ('github' | 'google') and `externalId` are required");
  }
  const email = body.emailVerified === true ? normalizeConsoleEmail(body.email) : null;
  const verifiedEmails = provider === "github" && Array.isArray(body.verifiedEmails)
    ? body.verifiedEmails.map(normalizeConsoleEmail).filter((value): value is string => value !== null)
    : [];
  if (email && !verifiedEmails.includes(email)) verifiedEmails.push(email);
  const login = typeof body.login === "string" && body.login.trim() ? body.login.trim() : email;
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : null;
  const rawSource =
    body.signupSource && typeof body.signupSource === "object" && !Array.isArray(body.signupSource)
      ? (body.signupSource as { ref?: unknown; from?: unknown; referrer?: unknown })
      : body.ref !== undefined || body.from !== undefined
        ? { ref: body.ref, from: body.from }
        : null;
  const signupSource = rawSource ? normalizeSignupSource(rawSource) : null;

  const providerIdentity = `${provider}:${externalId}`;
  const identityKeys = [providerIdentity];
  if (email) identityKeys.push(`oauth_email:${email}`);
  // A legacy alias can be migrated only with matching provider-verified email.
  if (provider === "github" && login) identityKeys.push(`github_login:${login.toLowerCase()}`);
  if (email) identityKeys.push(`email:${email}`);
  const unclaimedGithubLogin = provider === "github" && login ? login.toLowerCase() : null;

  const accountsStub = getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME);
  // Keep the ownership check here as well as in TenantDO: a deferred directory
  // upgrade can still be running the old username-based lookup implementation.
  const byProvider = await accountsStub.lookupConsoleAccount({ identityKeys: [providerIdentity] });
  if (!byProvider && body.emailVerificationUnavailable === true) {
    throw new ApiError(503, "provider_verification_unavailable", "GitHub email verification is temporarily unavailable. New and legacy accounts require verified email. Please retry sign-in shortly.");
  }
  const byOAuthEmail = !byProvider && email
    ? await accountsStub.lookupConsoleAccount({ identityKeys: [`oauth_email:${email}`] })
    : null;
  // A password preclaim cannot block the email owner's OAuth signup. Its account
  // stays separate; only the verified OAuth namespace joins provider identities.
  let existing = byProvider ?? byOAuthEmail ?? await accountsStub.lookupConsoleAccount({ identityKeys, email, verifiedEmails, unclaimedGithubLogin, rejectPasswordLink: true });
  if (existing?.passwordHash && !byProvider) existing = null;
  if (existing && !byProvider && !byOAuthEmail) {
    const storedEmail = normalizeConsoleEmail(existing.email);
    if (!storedEmail && provider === "github") throw legacyGithubMissingEmail(existing);
    if (!storedEmail || !verifiedEmails.includes(storedEmail)) {
      throw new ApiError(409, "account_link_required", "This sign-in matches a legacy account. Verify that account's email address with the provider, or contact support to recover and link the account.");
    }
  }
  if (!existing) {
    if (!email || body.emailVerified !== true) {
      throw new ApiError(403, "verified_email_required", "Sign up with a GitHub or Google account with a verified primary email address.");
    }
    const context = consoleAuthContext(body.authContext);
    // No Turnstile here: GitHub and Google run their own bot checks when the account is created, and this path
    // already requires the provider's verified email. Turnstile guards the email and password forms only.
    await enforceAuthRateLimit(c.env, { kind: "signup", ...context });
    assertSignupEmailAllowed(c.env, email);
    if (signupMode(c.env) === "invite") await consumeSignupInvite(c.env, body.inviteCode, `oauth:${email}`);
  }
  // v1 accounts this verified sign-in proves (docs/V1_MIGRATION.md). Read before creating a tenant: a sign-in that
  // matches an excluded v1 account gets no starter grant. A new tenant is not created without that answer.
  let v1Matches: V1Match[] = [];
  if (v1MigrationEnabled(c.env)) {
    try {
      const index = await loadV1ExportIndex(c.env);
      if (index) v1Matches = matchV1Tenants(index, await v1IdentityKeys({ provider, externalId, verifiedEmails }));
    } catch (error) {
      if (!existing) throw new ApiError(503, "v1_migration_unavailable", "Account setup is temporarily unavailable. Please retry sign-in shortly.");
      console.warn({ code: "v1_migration_index_unavailable", message: error instanceof Error ? error.message : String(error) });
    }
  }
  const v1Excluded = v1MatchesExcluded(v1Matches);
  const tenantId = existing?.tenantId ?? await claimSignupTenant(c.env, { kind: "oauth", email: email!, provider, externalId }, randomId("tnt", 8));
  const displayName = name || login || email || `${provider}-${externalId}`;
  const grantSignupCredit = !existing && !v1Excluded;
  if (!existing && signupSource) {
    // Recorded before the account exists: a failure fails this sign-up before anything is committed, and the
    // console's retry redoes the whole thing. Nothing here is swallowed.
    await recordSignupSourceOnce(c.env, tenantId, signupSource);
  }
  const consoleKey = await ensureTenantConsoleKey(
    c.env,
    tenantId,
    displayName,
    existing?.sealedConsoleKey ?? null,
    grantSignupCredit ? await selfServeSignupCredits(c.env, email!, tenantId) : {},
  );
  if (!existing || (email && body.emailVerified === true)) {
    await getTenantStub(c.env, tenantId).configureAbuseIdentity({
      kind: "self_serve", email, verified: body.emailVerified === true, provider, existingOnly: Boolean(existing),
    });
  }
  // Existing aliases are migration metadata. Never write them during OAuth:
  // an older directory's upsert could transfer another account's username.
  let saveEmail = email;
  let saveOAuthEmail = email;
  if (email) {
    try {
      const emailOwner = await accountsStub.lookupConsoleAccount({ identityKeys: [`email:${email}`], email });
      if (emailOwner && emailOwner.id !== existing?.id) {
        saveEmail = null;
        console.warn({ code: "oauth_email_identity_conflict", message: "Stable provider sign-in retained; conflicting email link skipped" });
      }
    } catch {
      saveEmail = null;
      console.warn({ code: "oauth_email_link_unavailable", message: "Stable provider sign-in retained; email link lookup unavailable" });
    }
  }
  if (byProvider && email) {
    try {
      const owner = await accountsStub.lookupConsoleAccount({ identityKeys: [`oauth_email:${email}`] });
      if (owner && owner.id !== byProvider.id) saveOAuthEmail = null;
    } catch { saveOAuthEmail = null; }
  }
  const saveIdentityKeys = [providerIdentity, ...(saveOAuthEmail ? [`oauth_email:${saveOAuthEmail}`] : []), ...(saveEmail ? [`email:${saveEmail}`] : [])];
  if (existing && !byProvider && existing.email) saveIdentityKeys.push(`email:${normalizeConsoleEmail(existing.email)!}`);
  const saved = await accountsStub.saveConsoleAccount({
    accountId: existing?.id,
    tenantId,
    identityKeys: saveIdentityKeys,
    verifiedEmails: body.emailVerificationUnavailable === true ? undefined : verifiedEmails,
    email: saveEmail,
    login,
    name,
    sealedConsoleKey: consoleKey.sealedConsoleKey,
    replaceConsoleKey: consoleKey.rotated,
    previousSealedConsoleKey: existing?.sealedConsoleKey,
    unclaimedGithubLogin,
    rejectPasswordLink: true,
  });
  let resolvedApiKey: string;
  if (saved.tenantId === tenantId) {
    resolvedApiKey = await committedConsoleKey(c.env, tenantId, consoleKey, saved.sealedConsoleKey, existing?.sealedConsoleKey);
  } else {
    const ensured = await ensureTenantConsoleKey(c.env, saved.tenantId, saved.name ?? displayName, saved.sealedConsoleKey);
    resolvedApiKey = ensured.apiKey;
    if (!saved.sealedConsoleKey || ensured.rotated) {
      const updated = await accountsStub.saveConsoleAccount({
        accountId: saved.id,
        tenantId: saved.tenantId,
        identityKeys: saveIdentityKeys,
        sealedConsoleKey: ensured.sealedConsoleKey,
        replaceConsoleKey: ensured.rotated,
        previousSealedConsoleKey: saved.sealedConsoleKey,
      });
      resolvedApiKey = await committedConsoleKey(c.env, saved.tenantId, ensured, updated.sealedConsoleKey, saved.sealedConsoleKey);
    }
  }
  await recordOpsTenantRegistration(c.env, {
    tenantId: saved.tenantId,
    name: saved.name ?? displayName,
    // A sign-in must not reclassify an operator-created account as self-serve.
    ...(!existing ? { kind: "self_serve" as const } : {}),
    signIn: provider,
    email: saved.email ?? email,
    login: saved.login,
    ...(saved.created && signupSource ? { signupSource } : {}),
  });
  let v1Migration: V1ClaimOutcome[] = [];
  if (v1Matches.length) {
    try {
      v1Migration = await claimV1Migrations(c.env, { v2Tenant: saved.tenantId, matches: v1Matches, fetchSelf: selfFetcher(c) });
    } catch (error) {
      // The claim keeps its row and released its lease: the next sign-in retries what is left. Sign-in proceeds.
      console.error({ code: "v1_migration_failed", tenantId: saved.tenantId, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return c.json({
    tenantId: saved.tenantId,
    apiKey: resolvedApiKey,
    ...(v1Migration.some(outcome => outcome.result === "migrated") ? { v1Migrated: true } : {}),
    email: saved.email ?? email,
    login: saved.login,
    name: saved.name,
    created: saved.created,
    existingByProvider: Boolean(byProvider),
    ...(body.emailVerificationUnavailable === true && byProvider?.providerVerifiedEmails?.length
      ? { previouslyVerifiedEmails: byProvider.providerVerifiedEmails }
      : {}),
  });
});

app.post("/v2/admin/console/password-signup", async (c) => {
  if (!verifyAdminHeader(c.env, c.req.raw)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  if (signupMode(c.env) === "oauth_only") {
    throw new ApiError(403, "oauth_signup_required", "Create your account with GitHub or Google. Existing accounts can still sign in with email and password.");
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    email?: unknown;
    authContext?: { ip?: unknown; asn?: unknown; hostname?: unknown };
    turnstileToken?: unknown;
    inviteCode?: unknown;
    password?: unknown;
    name?: unknown;
    signupSource?: unknown;
    ref?: unknown;
    from?: unknown;
  };
  const email = normalizeConsoleEmail(body.email);
  if (!email) {
    throw new ApiError(400, "invalid_email", "Enter a valid email address");
  }
  assertSignupEmailAllowed(c.env, email);
  const context = consoleAuthContext(body.authContext);
  await verifyTurnstile(c.env, { ...context, token: body.turnstileToken, action: "signup" });
  await enforceAuthRateLimit(c.env, { kind: "signup", ...context });
  const password = typeof body.password === "string" ? body.password : "";
  if (password.length < 8 || password.length > 256) {
    throw new ApiError(400, "invalid_password", "Password must be between 8 and 256 characters");
  }
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 120) : null;
  const rawSource =
    body.signupSource && typeof body.signupSource === "object" && !Array.isArray(body.signupSource)
      ? (body.signupSource as { ref?: unknown; from?: unknown; referrer?: unknown })
      : body.ref !== undefined || body.from !== undefined
        ? { ref: body.ref, from: body.from }
        : null;
  const signupSource = rawSource ? normalizeSignupSource(rawSource) : null;

  const accountsStub = getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME);
  const existing = await accountsStub.lookupConsoleAccount({ identityKeys: [`email:${email}`], email });
  if (existing) {
    throw new ApiError(409, "email_exists", "An account with this email already exists");
  }

  // The typed email can disqualify a grant. It never proves ownership for a migration or account link.
  let v1Excluded = false;
  if (v1MigrationEnabled(c.env)) {
    try {
      const index = await loadV1ExportIndex(c.env);
      v1Excluded = !!index && v1MatchesExcluded(matchV1Tenants(index, [`email:${email}`]));
    } catch {
      throw new ApiError(503, "v1_migration_unavailable", "Account setup is temporarily unavailable. Please retry sign-up shortly.");
    }
  }
  if (signupMode(c.env) === "invite") await consumeSignupInvite(c.env, body.inviteCode, `email:${email}`);
  const { hash, salt } = await hashPassword(password);
  const tenantId = await claimSignupTenant(c.env, { kind: "password", email }, randomId("tnt", 8));
  if (signupSource) {
    // Recorded before the account exists: a failure fails this sign-up before anything is committed, and the
    // console's retry redoes the whole thing. Nothing here is swallowed.
    await recordSignupSourceOnce(c.env, tenantId, signupSource);
  }
  const { apiKey, sealedConsoleKey } = await ensureTenantConsoleKey(
    c.env,
    tenantId,
    name || email,
    null,
    v1Excluded ? {} : await selfServeSignupCredits(c.env, email, tenantId),
  );
  await getTenantStub(c.env, tenantId).configureAbuseIdentity({ kind: "self_serve", email, verified: false, provider: "password" });
  const saved = await accountsStub.saveConsoleAccount({
    tenantId,
    identityKeys: [`email:${email}`],
    email,
    login: email,
    name,
    passwordHash: hash,
    passwordSalt: salt,
    sealedConsoleKey,
    requireNewEmail: true,
  });
  await recordOpsTenantRegistration(c.env, {
    tenantId: saved.tenantId,
    name: saved.name ?? email,
    kind: "self_serve",
    signIn: "email",
    email: saved.email,
    login: saved.login,
    ...(signupSource ? { signupSource } : {}),
  });
  return c.json(
    {
      tenantId: saved.tenantId,
      apiKey,
      email: saved.email,
      login: saved.login,
      name: saved.name,
      created: true,
    },
    201,
  );
});

app.post("/v2/admin/console/password-login", async (c) => {
  if (!verifyAdminHeader(c.env, c.req.raw)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const body = (await c.req.json().catch(() => ({}))) as { email?: unknown; password?: unknown; authContext?: { ip?: unknown; asn?: unknown; hostname?: unknown }; turnstileToken?: unknown };
  const email = normalizeConsoleEmail(body.email);
  const context = consoleAuthContext(body.authContext);
  await verifyTurnstile(c.env, { ...context, token: body.turnstileToken, action: "signin" });
  await enforceAuthRateLimit(c.env, { kind: "signin", ...context });
  const password = typeof body.password === "string" ? body.password : "";
  if (!email || !password || password.length > 256) {
    throw new ApiError(401, "unauthorized", "Wrong email or password");
  }

  const accountsStub = getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME);
  const existing = await accountsStub.lookupConsoleAccount({ identityKeys: [`email:${email}`], email });
  const ok = existing?.passwordHash && existing?.passwordSalt
    ? await verifyPassword(password, existing.passwordHash, existing.passwordSalt)
    : (await verifyPassword(password, DUMMY_PASSWORD_HASH, DUMMY_PASSWORD_SALT), false);

  if (!existing || !ok) {
    if (email) await enforceAuthRateLimit(c.env, { kind: "signin", ...context, account: email, failed: true });
    throw new ApiError(401, "unauthorized", "Wrong email or password");
  }

  const consoleKey = await ensureTenantConsoleKey(
    c.env,
    existing.tenantId,
    existing.name || existing.email || existing.tenantId,
    existing.sealedConsoleKey,
  );
  let resolvedApiKey = consoleKey.apiKey;
  if (!existing.sealedConsoleKey || consoleKey.rotated) {
    const saved = await accountsStub.saveConsoleAccount({
      accountId: existing.id,
      tenantId: existing.tenantId,
      identityKeys: [`email:${email}`],
      sealedConsoleKey: consoleKey.sealedConsoleKey,
      replaceConsoleKey: consoleKey.rotated,
      previousSealedConsoleKey: existing.sealedConsoleKey,
    });
    resolvedApiKey = await committedConsoleKey(c.env, existing.tenantId, consoleKey, saved.sealedConsoleKey, existing.sealedConsoleKey);
  }
  return c.json({
    tenantId: existing.tenantId,
    apiKey: resolvedApiKey,
    email: existing.email,
    login: existing.login ?? existing.email,
    name: existing.name,
  });
});

app.post("/v2/admin/console/link", async (c) => {
  if (!verifyAdminHeader(c.env, c.req.raw)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
  const body = (await c.req.json().catch(() => ({}))) as {
    tenantId?: unknown;
    email?: unknown;
    githubLogin?: unknown;
    githubId?: unknown;
    googleSub?: unknown;
    name?: unknown;
  };
  const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
  if (!tenantId) {
    throw new ApiError(400, "invalid_request", "`tenantId` is required");
  }
  if (isScanLoginTenantId(tenantId)) {
    throw new ApiError(403, "forbidden", "Scan accounts cannot be linked to console identities");
  }
  const email = normalizeConsoleEmail(body.email);
  const githubLogin = typeof body.githubLogin === "string" && body.githubLogin.trim() ? body.githubLogin.trim() : null;
  const githubId = typeof body.githubId === "string" && body.githubId.trim() ? body.githubId.trim() : null;
  const googleSub = typeof body.googleSub === "string" && body.googleSub.trim() ? body.googleSub.trim() : null;
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : null;

  const identityKeys: string[] = [];
  if (email) identityKeys.push(`email:${email}`);
  if (githubLogin) identityKeys.push(`github_login:${githubLogin.toLowerCase()}`);
  if (githubId) identityKeys.push(`github:${githubId}`);
  if (googleSub) identityKeys.push(`google:${googleSub}`);
  if (identityKeys.length === 0) {
    throw new ApiError(400, "invalid_request", "Provide at least one of `email`, `githubLogin`, `githubId`, or `googleSub`");
  }

  const targetProfile = await getTenantStub(c.env, tenantId).getProfile();
  if (!targetProfile) {
    throw new ApiError(404, "tenant_not_found", `Tenant '${tenantId}' not found`);
  }

  const { sealedConsoleKey } = await ensureTenantConsoleKey(c.env, tenantId, name || targetProfile.name, null);
  const linked = await getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME).linkConsoleAccountToTenant({
    tenantId,
    identityKeys,
    email,
    login: githubLogin ?? email,
    name: name ?? targetProfile.name,
    sealedConsoleKey,
  });
  await recordOpsTenantRegistration(c.env, {
    tenantId,
    name: name ?? targetProfile.name,
    signIn: githubLogin || githubId ? "github" : googleSub ? "google" : email ? "email" : null,
    email,
    login: githubLogin ?? email,
    createdAt: targetProfile.createdAt,
  });
  return c.json({ ok: true, ...linked });
});

// ---- v1 account migration (worker/src/v1-migration.ts, docs/V1_MIGRATION.md) ----

function selfFetcher(c: { env: Env; executionCtx: Parameters<typeof app.fetch>[2] }) {
  return (request: Request) => fetchRoutes(request, c.env, c.executionCtx);
}

// "Link a previous camelRun account": the console proves another provider identity while signed in; the same claim
// runs into the signed-in tenant. Only stable provider ids and provider-verified emails match, never a username.
app.post("/v2/admin/console/v1-link", async (c) => {
  if (!verifyAdminHeader(c.env, c.req.raw)) throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  if (!v1MigrationEnabled(c.env)) throw new ApiError(409, "v1_migration_off", "Linking previous camelRun accounts is not enabled on this deployment.");
  const body = (await c.req.json().catch(() => ({}))) as { tenantId?: unknown; provider?: unknown; externalId?: unknown; verifiedEmails?: unknown };
  const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
  const provider = body.provider === "github" || body.provider === "google" ? body.provider : null;
  const externalId = typeof body.externalId === "string" ? body.externalId.trim() : "";
  if (!tenantId || !provider || !externalId) throw new ApiError(400, "invalid_request", "`tenantId`, `provider` and `externalId` are required");
  if (!(await getTenantStub(c.env, tenantId).getProfile())) throw new ApiError(404, "tenant_not_found", "Tenant not found");
  const verifiedEmails = Array.isArray(body.verifiedEmails)
    ? body.verifiedEmails.map(normalizeConsoleEmail).filter((value): value is string => value !== null)
    : [];
  const index = await loadV1ExportIndex(c.env);
  const matches = index ? matchV1Tenants(index, await v1IdentityKeys({ provider, externalId, verifiedEmails })) : [];
  const outcomes = matches.length ? await claimV1Migrations(c.env, { v2Tenant: tenantId, matches, fetchSelf: selfFetcher(c) }) : [];
  // Excluded accounts look the same as no match to the person.
  const visible = outcomes.filter(outcome => outcome.result !== "excluded");
  return c.json({ matched: visible.length, results: visible.map(outcome => outcome.result) });
});

async function v1MigrationTarget(env: Env, keys: string[]): Promise<string | null> {
  if (!keys.length) return null;
  const account = await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).lookupConsoleAccount({ identityKeys: keys });
  return account?.tenantId ?? null;
}

// Dry run: what claiming this v1 account would migrate, and into which v2 tenant. Changes nothing.
app.get("/v2/admin/ops/v1-migration/:v1tenant", async (c) => {
  if (!verifyAdminHeader(c.env, c.req.raw)) throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  const v1Tenant = c.req.param("v1tenant");
  const record = await loadV1ExportTenant(c.env, v1Tenant);
  if (!record) throw new ApiError(404, "not_found", `No v1 export for '${v1Tenant}'`);
  const claim = await getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME).getV1Migration(v1Tenant);
  return c.json({
    v1Tenant,
    status: record.status,
    staff: record.staff === true,
    claim,
    existingV2Tenant: await v1MigrationTarget(c.env, v1ProactiveIdentityKeys(record)),
    plan: await planV1Migration(record, c.env),
  }, 200, { "Cache-Control": "no-store" });
});

// Runs the claim for a named v1 account: into `v2TenantId`, else the v2 account its provider identity already
// signs in to, else a new tenant linked to that identity (so the owner's first sign-in lands in it).
app.post("/v2/admin/ops/v1-migration/:v1tenant", async (c) => {
  if (!verifyAdminHeader(c.env, c.req.raw)) throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  const v1Tenant = c.req.param("v1tenant");
  const body = (await c.req.json().catch(() => ({}))) as { v2TenantId?: unknown };
  const record = await loadV1ExportTenant(c.env, v1Tenant);
  if (!record) throw new ApiError(404, "not_found", `No v1 export for '${v1Tenant}'`);
  if (record.status !== "eligible") throw new ApiError(409, "v1_account_not_eligible", `v1 account '${v1Tenant}' is ${record.status}`);
  const keys = v1ProactiveIdentityKeys(record);
  let v2Tenant = typeof body.v2TenantId === "string" && body.v2TenantId.trim() ? body.v2TenantId.trim() : await v1MigrationTarget(c.env, keys);
  let created = false;
  if (v2Tenant) {
    if (!(await getTenantStub(c.env, v2Tenant).getProfile())) throw new ApiError(404, "tenant_not_found", `Tenant '${v2Tenant}' not found`);
  } else {
    const providerKeys = keys.filter(key => key.startsWith("google:") || key.startsWith("github:"));
    if (!providerKeys.length) {
      throw new ApiError(409, "v1_account_needs_sign_in", "This v1 account has no provider identity to link; it is claimed when its owner signs in with a verified email.");
    }
    v2Tenant = randomId("tnt", 8);
    const displayName = record.identity.githubLogin ?? v1Tenant;
    const verifiedEmail = record.identity.emails.find(e => e.source === "google")?.email.toLowerCase() ?? null;
    const { sealedConsoleKey } = await ensureTenantConsoleKey(c.env, v2Tenant, displayName, null, { initialInfraCreditUsd: SELF_SERVE_INFRA_CREDIT_USD });
    await getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME).linkConsoleAccountToTenant({
      tenantId: v2Tenant, identityKeys: keys, email: verifiedEmail, login: record.identity.githubLogin ?? verifiedEmail, name: displayName, sealedConsoleKey,
    });
    await recordOpsTenantRegistration(c.env, {
      tenantId: v2Tenant, name: displayName, kind: "self_serve",
      signIn: record.identity.googleSub ? "google" : "github", email: verifiedEmail, login: record.identity.githubLogin ?? verifiedEmail,
    });
    created = true;
  }
  const outcomes = await claimV1Migrations(c.env, {
    v2Tenant,
    matches: [{ v1Tenant, matchedBy: "operator", status: "eligible" }],
    fetchSelf: selfFetcher(c),
  });
  return c.json({ v1Tenant, v2Tenant, created, outcomes });
});

registerOpsRoutes(app);

// Claude Managed Agents compatibility API: `new Anthropic({ baseURL: "<origin>/anthropic" })`.
app.route("/anthropic", createAnthropicCompatApp(fetchRoutes, { upsertKeyedAgent }));
// OpenAI Agents API compatibility: `new OpenAI({ baseURL: "<origin>/openai/v1", apiKey: "<camelRun key>" })`.
app.route("/openai/v1", createOpenAICompatApp(fetchRoutes, { upsertKeyedAgent }));
// `new_session` automations fire from TenantDO's alarm and create their session through the routes above.
registerCompatTimer("oai.automation", (env, _exec, tenantId, id, dueAt) => fireOpenAIAutomation(env, tenantId, id, dueAt));
// ...each occurrence in its own Workflow (compat/openai/automation-workflow.ts), which creates the session through them.
registerAutomationInternalFetch(fetchRoutes);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    warnAbuseConfiguration(env);
    const pathname = new URL(request.url).pathname;
    if (pathname === SCAN_LOGIN_PATH) return handleScanLogin(request, env);
    if (pathname === SCAN_LOGIN_ADMIN_PATH) return handleScanLoginAdmin(request, env);
    // AWS Bedrock AgentCore compatibility; AGENTCORE_COMPAT_ENABLED=false turns every route into a 404.
    if (isAgentCorePath(pathname)) {
      const agentCore = handleAgentCore(request, env, ctx, fetchRoutes);
      if (agentCore) return agentCore;
    }
    return fetchRoutes(request, env, ctx);
  },
  /** Email channels: Cloudflare Email Routing hands each message for a channel address to this handler. */
  async email(message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext): Promise<void> {
    await receiveChannelEmail(message, env);
  },
  async queue(
    batch: MessageBatch<QueueMessagePayload>,
    env: Env,
    _ctx: ExecutionContext,
  ): Promise<void> {
    if (isDeadLetterQueue(batch.queue)) await processDeadLetterBatch(batch, env);
    else await processEventsQueueBatch(batch, env);
  },
  // The canary and analytics alerts (`canary.ts`), the new-customer signup and first-API-run alerts
  // (`new-customer-alerts.ts`) and the ops rollup (`ops-rollup.ts`) every tick, and once an hour (the tick in the first
  // quarter of the hour) the new-customer failure alert (`customer-health.ts`); only the production config has the
  // cron trigger.
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const hourly = new Date(controller.scheduledTime).getUTCMinutes() < 15;
    await Promise.all([
      runScheduledMonitoring(env, (request) => fetchRoutes(request, env, ctx), controller.scheduledTime),
      hourly
        ? runCustomerAttentionMonitor(env, controller.scheduledTime).catch((error: unknown) => {
          console.error(JSON.stringify({ event: "customer_attention_monitor_crashed", error: error instanceof Error ? error.message : String(error) }));
        })
        : undefined,
      runNewCustomerAlerts(env, controller.scheduledTime).catch((error: unknown) => {
        console.error(JSON.stringify({ event: "new_customer_alerts_crashed", error: error instanceof Error ? error.message : String(error) }));
      }),
      // The ops rollup: this slot's Workflow, unless reports read live.
      scheduleOpsRollup(env, controller.scheduledTime),
    ]);
  },
};
