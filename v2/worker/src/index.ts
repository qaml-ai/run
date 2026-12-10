import { CREDENTIAL_PROVIDER_PREFIX, validateCredentialRecordUpsert } from "./browser-session/origin-credentials.ts";
import { registerTeamRoutes } from "./team-routes.ts";
import { checkSpeedAlert } from "./speed.ts";
import { SVG_RENDER_LIMITS } from "../../svg-renderer/limits.ts";
import { redactAgentConfigFields, redactDefinition, publicRunRecord, restoreDefinitionForWrite, restoreVerifySpec, verifyHasRedactedValue } from "./lib/redact.ts";
import {
  handleMediaDeleteRequest,
  handleMediaUploadRequest,
  readSvgRequest,
  recordSvgRenderUsage,
  renderSvg,
  resolveRenderFiles,
} from "./svg-render.ts";
import { Hono, type Context } from "hono";
import { rethrowNonErrorThrow } from "./lib/hono-compat.ts";
import { parseBillingLimit, readBillingView } from "./billing-activity.ts";
import { billingPatch } from "./billing-controls.ts";
import { changeAutoTopUp, createStripeCheckout, handleStripeWebhook } from "./billing-stripe.ts";
import { cors } from "hono/cors";
import { AgentDO, getAgentStub } from "./agent-do.ts";
import {
  assertAgentAccess,
  assertCanMintScopes,
  assertTenantScope,
  authenticateRequest,
  canReceiveAgentToken,
  hasScope,
  parseRequestCredentials,
  rejectRepoToken,
  verifyAdminHeader,
} from "./auth.ts";
import { recordCamelRunAnalytics } from "./analytics.ts";
import { CamelFsClient, useCloudflareCamelfsBackend } from "./camelfs.ts";
import { CamelfsBlobGateway, CamelfsContainerDO, CamelfsEgressGateway } from "./camelfs/container-do.ts";
import { CamelfsLineageDO, getCamelfsLineageStub } from "./camelfs/lineage-do.ts";
import { registerVaultResealRoute } from "./vault-reseal-routes.ts";
import { registerCamelfsGcRoutes } from "./camelfs-gc-routes.ts";
import { registerObjects } from "./camelfs/object-index.ts";
import { objectKey, storeVerifiedBlob } from "./camelfs/objects.ts";
import { EGRESS_DEADLINES, withDeadline } from "./lib/egress.ts";
import { API_ERROR_CODES, apiError, logEvent, readStreamBounded, StreamTooLargeError } from "./lib/reliable.ts";
import { languageInput, resolveUpsertLanguage } from "./lib/language.ts";
import { readRunArtifact } from "./lib/run-artifacts.ts";
import { assertSafeWebhookUrl } from "./lib/webhook-url.ts";
import { normalizeNetworkPolicy } from "./lib/network-policy.ts";
import { normalizeApprovalRequired, normalizeAsyncToolsConfig, normalizeBuiltinTools, normalizeDelegateConfig, normalizeHistoryStoreBindings, normalizeMemoryStoreBindings, normalizeSandboxInput, resolveAgentPolicy } from "./lib/agent-policy.ts";
import { registerDreamRoutes } from "./dream-routes.ts";
import { registerSwarmRoutes } from "./swarm/routes.ts";
import { registerWorkflowRoutes } from "./workflow-routes.ts";
import { workflowBudgetRequired } from "./lib/workflow-host.ts";
import { workflowRunnerAuth } from "./swarm/workflow-step.ts";
import { registerEvalRoutes } from "./evals/routes.ts";
import { cancelAllTasks } from "./task-control.ts";
import { AGENT_DEFAULT_STORE_PREFIX } from "./memory-stores.ts";
import { assertHistoryStoresExist, attachAgentToHistoryStore, detachAgentFromHistoryStoreIfPresent, historyErrorToApiError } from "./history-stores.ts";
import { registerHistoryStoreRoutes } from "./history-store-routes.ts";
import { registerMemoryStoreRoutes } from "./memory-store-routes.ts";
import { effectiveVmSize } from "./lib/vm-size.ts";
import { normalizeVmPrewarm } from "./lib/vm-prewarm.ts";
import { normalizeWebTools } from "./lib/web-tool-policy.ts";
import { egressSecretsUnconfirmed, isPreNativeBindingRejection, type EgressSecretBinding } from "./lib/egress-secrets.ts";
import { assertAgentSupportsGitHubRepos, normalizeGitHubReposInput, referencesGitHubCredential, referencesReadOnlyGitHubRepo, refuseGitHubRepos, resolveGitHubRepoCredentials } from "./lib/github-repos.ts";
import { actorOf, assertCredentialsConfirmed, attachesCredential, attachmentChanges, combineBindings, credentialsUnconfirmed, findCredentials, normalizeCredentialAttachments, recordAudit, resolveNativeBindings } from "./credentials/native.ts";
import { registerCredentialRoutes } from "./credential-routes.ts";
import { translateDockerfileRequest } from "./lib/sandbox-dockerfile-api.ts";
import { normalizeRunVerify, type RunVerifySpec } from "./lib/run-verify.ts";
import { sandboxBuildSpec } from "./lib/sandbox-env.ts";
import { codingTaskView, getPreset, PRESETS } from "./lib/coding-task.ts";
import { codingTaskExtras, startCodingTask, waitForCodingRunCapped } from "./coding-tasks.ts";
import { isRunInFlight, MAX_WAIT_SECONDS, resolveWaitMs } from "./run-poll.ts";
import { normalizeDelegateRoster } from "./lib/delegate-roster.ts";
import { ensureSandboxEnvironment, sandboxEnvironmentStatus } from "./camelfs/environments.ts";
import {
  computeRepoDiff,
  DIFF_DEFAULT_CONTEXT_LINES,
  DIFF_DEFAULT_MAX_BYTES,
  validateRefName,
} from "./lib/repo-diff.ts";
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
  mintRepoToken,
  mintTenantApiKey,
  openSecret,
  randomId,
  sealSecret,
  sha256Hex,
  verifyPassword,
  vaultKeys,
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
// Hosted MCP (the MCP SDK, zod, ajv: about 700 KiB) loads on its first request, not at isolate start.
const hostedMcp = () => import("./hosted-mcp.ts");
const mcpProtectedResourceMetadata = async (...a: Parameters<typeof import("./hosted-mcp.ts").mcpProtectedResourceMetadata>) =>
  (await hostedMcp()).mcpProtectedResourceMetadata(...a);
const serveHostedTenantMcp = async (...a: Parameters<typeof import("./hosted-mcp.ts").serveHostedTenantMcp>) =>
  (await hostedMcp()).serveHostedTenantMcp(...a);
const servePerAgentMcp = async (...a: Parameters<typeof import("./hosted-mcp.ts").servePerAgentMcp>) =>
  (await hostedMcp()).servePerAgentMcp(...a);
import { runScheduledMonitoring } from "./canary.ts";
import { runCustomerAttentionMonitor } from "./customer-health.ts";
import { runNewCustomerAlerts } from "./new-customer-alerts.ts";
import { deepHealth } from "./health-deep.ts";
import { getAccountSettings, updateAccountSettings } from "./account-settings.ts";
import { compactModelView, listV2Models, listV2ModelsPage } from "./models.ts";
import { normalizeBrowserConfig } from "./browser.ts";
import { assertRootUsersSupported, normalizeWorkspaceAccess } from "./lib/workspace-access.ts";
import { normalizeSearchConfig } from "./pi/web-search.ts";
import { SCAN_LOGIN_PATH } from "../../shared/scan-login.ts";
import { registerOAuthRoutes } from "./oauth.ts";
import { CREDENTIAL_SCOPES } from "./lib/scopes.ts";
import { recordOpsTenantRegistration, registerOpsRoutes } from "./ops-api.ts";
import {
  SELF_SERVE_INFRA_CREDIT_USD,
  normalizeSignupSource,
  recordSignupSourceOnce,
} from "./ops-metadata.ts";
import { requestsDefaultModel, SELF_SERVE_STARTER_CREDIT_USD } from "./starter-credit.ts";
import { recordAccountSignedUp, recordSignupRefused, type SignupCreditOutcome } from "./funnel-analytics.ts";
import { executeStatelessRun, parseStatelessRunImages, type StatelessRunInput } from "./stateless-run.ts";
import { handleScanLogin, handleScanLoginAdmin, SCAN_LOGIN_ADMIN_PATH } from "./scan-login.ts";
import { bridgeEvents } from "./sse-bridge.ts";
import { receiveChannelEmail } from "./channels/email-inbound.ts";
import { registerAccountEmailRoutes } from "./account-email/routes.ts";
import { queueSignupVerification } from "./account-email/send.ts";
import { emailConfigured, sendEmail } from "./email/index.ts";
import { adminTestMessage } from "./email/admin-test.ts";
import { memoryOutbox } from "./email/outbox.ts";
import { validAddress } from "./email/validation.ts";
import { anthropicIdentity } from "./compat/anthropic/identity.ts";
import { releasePreacquiredSlot, startPreparedRun } from "./agent-run-start.ts";
import { registerCompatTimer } from "./lib/compat-timers.ts";
import { registerAutomationInternalFetch } from "./compat/openai/automation-workflow.ts";
import { concreteModelId, DEFAULT_MODEL_ID } from "./model-ids.ts";
import { getSkillStore, normalizeSkillSelectors, type SkillUpsertInput } from "./skills.ts";
import type { ConsoleAccountInput } from "./tenant/accounts.ts";
import { inviteErrorPath, isTeamInviteError } from "../../shared/team-invites.ts";
import { consoleKeyCurrent } from "./console-key.ts";
import { acceptPendingInviteOnVerified, acceptTeamInvite, assertSessionCurrent, consoleInviteStatus, consoleTeamSession, invitedSignup, listConsoleTeams, memberSession, teamInviteToken } from "./console-teams.ts";
import { storeIssuedKey, teamRpc, teamsEnabled } from "./teams.ts";
import { isMissingRpcMethod } from "./tenant-rpc.ts";
import { readAgentDeletion, startAgentDeletion } from "./agent-deletion.ts";
import { getTenantStub, isScanLoginTenantId, TenantDO } from "./tenant-do.ts";
import { parseRepoTokenCreateBody } from "./lib/repo-token-input.ts";
import { assertSignupEmailAllowed, claimSignupTenant, consumeSignupInvite, enforceAuthRateLimit, normalizeConsoleEmail, signupMode, verifyTurnstile, warnAbuseConfiguration } from "./signup-guard.ts";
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
import { isAgentCorePath } from "./compat/agentcore/paths.ts";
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
import { toolIdentityKeys, verifyToolCallbackToken } from "./tool-identity.ts";
import { verifyConsoleOAuthProof } from "./console-oauth-proof.ts";
import {
  ApiError,
  errorResponse,
  extractApiError,
  isConsoleSignInKeyName,
  normalizeCompactOnIdleConfig,
  toApiErrorResponse,
  type AgentUpsertInput,
  type AuthContext,
  type ChannelWebhookSettings,
  type DeclaredModelSpec,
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
// Bound locally only by a single-script deployment (wrangler.example.jsonc); production binds it from the camelfs script.
export { CamelfsObjectIndexDO } from "./camelfs/object-index.ts";
export { ChannelDO } from "./channels/channel-do.ts";
export { AgentDeletionWorkflow } from "./agent-deletion-workflow.ts";
export { OpenAIAutomationWorkflow } from "./compat/openai/automation-workflow.ts";
export { AnthropicDeploymentWorkflow } from "./compat/anthropic/deployment-workflow.ts";
export { AbuseStopWorkflow, AbuseUnsuspendWorkflow } from "./abuse-workflows.ts";
export { SignupGuardDO } from "./signup-guard-do.ts";
export { OpsRollupWorkflow } from "./ops-rollup-workflow.ts";
// The durable_object engine of durable tasks (lib/durable-task.ts), and the class each task runs on it.
export { DurableTaskDO } from "./lib/durable-task-do.ts";
import { AgentDeletionWorkflow } from "./agent-deletion-workflow.ts";
import { OpsRollupWorkflow } from "./ops-rollup-workflow.ts";
import { OpenAIAutomationWorkflow } from "./compat/openai/automation-workflow.ts";
import { AnthropicDeploymentWorkflow, registerDeploymentInternalFetch } from "./compat/anthropic/deployment-workflow.ts";
import { fireAnthropicDeployment } from "./compat/anthropic/deployments.ts";
import { onDeploymentEvent, type DeploymentLifecycleType, type DeploymentRunEventType } from "./compat/anthropic/deployment-events.ts";
import { cmaDeploymentRunWebhook, cmaDeploymentWebhook } from "./compat/anthropic/webhook-events.ts";
import { AbuseStopWorkflow, AbuseUnsuspendWorkflow } from "./abuse-workflows.ts";
import { registerDurableWorkflows } from "./lib/durable-task.ts";
import { versionInfo } from "./version.ts";
registerDurableWorkflows({
  agent_deletion: AgentDeletionWorkflow, ops_rollup: OpsRollupWorkflow, openai_automation: OpenAIAutomationWorkflow,
  anthropic_deployment: AnthropicDeploymentWorkflow,
  abuse_stop: AbuseStopWorkflow, abuse_unsuspend: AbuseUnsuspendWorkflow,
});
import { scheduleOpsRollup } from "./ops-rollup.ts";
import { issuerForPath, usableWagJwks, wagIssuerMetadata } from "./wag-issuer.ts";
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
  rethrowNonErrorThrow(err);
  if (isMissingRpcMethod(err)) {
    return errorResponse(503, "do_update_pending", "Service is completing an upgrade; retry shortly.");
  }
  return toApiErrorResponse(err);
});

app.notFound((c) => {
  return errorResponse(404, "not_found", `Route not found: ${c.req.method} ${c.req.path}`);
});

async function newRpc<T>(method: string, call: () => T | Promise<T>): Promise<Awaited<T>> {
  try {
    return await call();
  } catch (err) {
    if (isMissingRpcMethod(err, method)) {
      throw new ApiError(503, "do_update_pending", "This agent is still running the previous release; retry in a minute");
    }
    throw err;
  }
}

function requireAdmin(c: Context<{ Bindings: Env }>) {
  if (!verifyAdminHeader(c.env, c.req.raw)) {
    throw new ApiError(401, "unauthorized", "Invalid or missing X-Admin-Key");
  }
}

const adminRoute = (fn: (c: Context<{ Bindings: Env }>) => Response | Promise<Response>) => (c: Context<{ Bindings: Env }>) => {
  requireAdmin(c);
  return fn(c);
};

function param(c: Context, name: string): string {
  return c.req.param(name) ?? "";
}

async function readOptionalJson<T extends object = Record<string, unknown>>(c: Context): Promise<T> {
  const text = await c.req.text();
  if (!text.trim()) return {} as T;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_request", "Request body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
  }
  return parsed as T;
}

type TenantRouteOpts = { disallowOAuth?: boolean; allowAdmin?: boolean };
type TenantHandler = (c: Context<{ Bindings: Env }>, auth: AuthContext) => Response | Promise<Response>;

function tenantRoute(fn: TenantHandler): (c: Context<{ Bindings: Env }>) => Promise<Response>;
function tenantRoute(scope: string | readonly string[], fn: TenantHandler): (c: Context<{ Bindings: Env }>) => Promise<Response>;
function tenantRoute(scope: string | readonly string[], opts: TenantRouteOpts, fn: TenantHandler): (c: Context<{ Bindings: Env }>) => Promise<Response>;
function tenantRoute(
  scopeOrFn: string | readonly string[] | TenantHandler,
  optsOrFn?: TenantRouteOpts | TenantHandler,
  maybeFn?: TenantHandler,
) {
  const fn = typeof scopeOrFn === "function" ? scopeOrFn : typeof optsOrFn === "function" ? optsOrFn : maybeFn!;
  const scope = typeof scopeOrFn === "function" ? "*" : scopeOrFn;
  const opts = typeof optsOrFn === "object" && optsOrFn !== null && typeof scopeOrFn !== "function" ? optsOrFn : undefined;
  return async (c: Context<{ Bindings: Env }>) => {
    const auth = await authenticateRequest(c.env, c.req.raw, opts?.allowAdmin ? { allowAdmin: true } : undefined);
    assertTenantScope(auth, scope, opts?.disallowOAuth ? { disallowOAuth: true } : undefined);
    if (opts?.allowAdmin && !auth.tenantId.trim()) {
      throw new ApiError(400, "invalid_request", "X-Tenant-Id is required");
    }
    return fn(c, auth);
  };
}

app.get("/healthz", (c) => c.json({ ok: true, service: "camelrun-worker-v2" }));
app.get("/v2", (c) => c.json({ ok: true, service: "camelrun-worker-v2" }));
app.get("/v2/health", (c) => c.json({ ok: true, service: "camelrun-worker-v2" }));
app.get("/v2/version", (c) => c.json(versionInfo(c.env.CF_VERSION_METADATA), 200, { "Cache-Control": "no-store" }));
app.get("/v2/health/deep", adminRoute(async (c) => {
  const report = await deepHealth(c.env, { refresh: c.req.query("refresh") === "1" });
  return c.json(report, report.ok ? 200 : 503, { "Cache-Control": "no-store" });
}));
app.get("/v2/.well-known/jwks.json", (c) => c.json(toolIdentityKeys(c.env), 200, { "Cache-Control": "public, max-age=60" }));

// ---- Workload authorization grant issuers (wag-issuer.ts) ----
// An issuer `https://<host>/v2/issuers/<id>` publishes its metadata where an authorization server looks for it:
// appended to the issuer, as OpenID Connect Discovery §4 and Anthropic's WAG docs do
// (`<issuer>/.well-known/openid-configuration`), and at the RFC 8414 §3 location, `/.well-known/<suffix>` inserted
// between the host and the issuer's path, for both suffixes the draft's §6.1 allows. All three return the same
// document; its `issuer` is the issuer exactly, as the AS must compare it. Unknown issuers are a 404.
const wagMetadata = async (c: Context<{ Bindings: Env }>) => {
  const issuer = issuerForPath(c.env, c.req.param("id") ?? "");
  if (!issuer) return errorResponse(404, "not_found", "No such grant issuer");
  // The keys must be valid before anything points at them: a broken key is a named 503, not metadata without keys.
  await usableWagJwks(c.env);
  return c.json(wagIssuerMetadata(issuer), 200, { "Cache-Control": "public, max-age=60" });
};
app.get("/v2/issuers/:id/.well-known/openid-configuration", wagMetadata);
app.get("/.well-known/openid-configuration/v2/issuers/:id", wagMetadata);
app.get("/.well-known/oauth-authorization-server/v2/issuers/:id", wagMetadata);
app.get("/v2/issuers/:id/jwks.json", async (c) => {
  if (!issuerForPath(c.env, c.req.param("id") ?? "")) return errorResponse(404, "not_found", "No such grant issuer");
  return c.json(await usableWagJwks(c.env), 200, { "Cache-Control": "public, max-age=60" });
});

// ---- Internal Native Cloudflare camelFS Admin Endpoints ----
app.get("/v2/internal/camelfs/lineages/:lineage/outbox", adminRoute(async (c) => {
  const lineage = param(c, "lineage");
  const flush = c.req.query("flush") === "1" || c.req.query("flush") === "true";
  const verifyR2Hash = c.req.query("verifyR2Hash") ?? "";
  const status = await getCamelfsLineageStub(c.env, lineage).outboxStatus({ flush });
  let r2Exists: boolean | null = null;
  if (verifyR2Hash && /^[a-f0-9]{64}$/.test(verifyR2Hash) && c.env.CAMELFS_BUCKET) {
    const head = await c.env.CAMELFS_BUCKET.head(objectKey(verifyR2Hash));
    r2Exists = head !== null;
  }
  return c.json({ ...status, r2Exists });
}));

app.get("/v2/internal/camelfs/lineages/:lineage/vms", adminRoute(async (c) => {
  const limit = Number(c.req.query("limit") ?? "") || undefined;
  return c.json({ vms: await getCamelfsLineageStub(c.env, param(c, "lineage")).listVms({ limit }) });
}));

app.get("/v2/internal/camelfs/lineages/:lineage/storage", adminRoute(async (c) => {
  const stub = getCamelfsLineageStub(c.env, param(c, "lineage"));
  const prune = c.req.query("prune") === "1" || c.req.query("prune") === "true";
  const maintenance = prune ? await stub.runStorageMaintenance({ force: true }) : null;
  return c.json({ ...(await stub.storageStats()), maintenance });
}));

app.get("/v2/internal/camelfs/lineages/:lineage/verify", adminRoute(async (c) => {
  const lineage = param(c, "lineage");
  const path = c.req.query("path") ?? "";
  const at = c.req.query("at") || "refs/heads/main";
  const stub = getCamelfsLineageStub(c.env, lineage);
  const refs = await stub.listRefs();
  const ls = await stub.ls({ at, path: "", recursive: true });
  const file = path ? await stub.read({ at, path }) : null;
  return c.json({ lineage, refs: refs.refs, entryCount: ls.entries.length, entries: ls.entries.slice(0, 20), file });
}));

// ---- 0. Hosted MCP & OAuth 2.1 Authorization Server Endpoints ----

// Authorize is often the first request on a cold ingress isolate. Advertise the rollout flag on its response.
app.use("/oauth/authorize", async (c, next) => {
  await next();
  if (teamsEnabled(c.env)) c.header("X-Console-Teams", "on");
});
registerOAuthRoutes(app);

app.all("/v2/mcp", (c) => serveHostedTenantMcp(c.req.raw, c.env, c.executionCtx));
app.all("/mcp", (c) => serveHostedTenantMcp(c.req.raw, c.env, c.executionCtx));
app.all("/v2/agents/:idOrKey/mcp", (c) =>
  servePerAgentMcp(c.req.raw, c.env, c.executionCtx, c.req.param("idOrKey")),
);
for (const [path, resource] of [
  ["/.well-known/oauth-protected-resource/ops/mcp", "/ops/mcp"],
  ["/.well-known/oauth-protected-resource/v2/mcp", "/v2/mcp"],
  ["/v2/.well-known/oauth-protected-resource/mcp", "/v2/mcp"],
] as const) {
  app.on(["GET", "OPTIONS"], path, (c) => mcpProtectedResourceMetadata(c.req.raw, c.env, resource));
}
for (const path of [
  "/.well-known/oauth-protected-resource/v2/agents/:idOrKey/mcp",
  "/v2/.well-known/oauth-protected-resource/agents/:idOrKey/mcp",
] as const) {
  app.on(["GET", "OPTIONS"], path, (c) =>
    mcpProtectedResourceMetadata(c.req.raw, c.env, `/v2/agents/${encodeURIComponent(param(c, "idOrKey"))}/mcp`),
  );
}

// ---- 1. Tenants, Keys, Providers, Billing & Definitions (Per-Tenant TenantDO RPC) ----

const createTenantHandler = adminRoute(async (c) => {
  const body = await readOptionalJson<{
    name?: string;
    initialCreditsUsd?: number;
    tier?: string;
    monthlyCapUsd?: number;
    concurrencyLimit?: number;
    rateLimitRpm?: number;
    kind?: "self_serve" | "operator_made" | "operator";
  }>(c);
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

  return c.json({ tenantId: profile.id, name: profile.name, apiKey: minted.token, balanceUsd: profile.balanceUsd }, 201);
});

app.post("/v2/tenants", createTenantHandler);
app.post("/v2/admin/tenants", createTenantHandler);

app.post("/v2/admin/email/test", adminRoute(async (c) => {
  const { to } = await readOptionalJson(c);
  if (!validAddress(to)) throw apiError("invalid_email", "invalid_email");
  const result = await sendEmail(c.env, adminTestMessage(to), { signal: c.req.raw.signal });
  if (result.status === "not_configured") throw apiError("email_not_configured", "email_not_configured");
  if (result.status === "failed") {
    return c.json({ error: { code: "email_send_failed", message: result.error, retryable: result.retryable } }, API_ERROR_CODES.email_send_failed.status);
  }
  return c.json({ status: result.status, ...(result.messageId && { messageId: result.messageId }) });
}));

app.get("/v2/admin/email/outbox", adminRoute((c) => {
  const messages = memoryOutbox(c.env);
  if (!messages) throw apiError("not_found", "not_found");
  return c.json({ messages }, 200, { "Cache-Control": "no-store" });
}));

app.delete("/v2/admin/email/outbox", adminRoute((c) => {
  const messages = memoryOutbox(c.env);
  if (!messages) throw apiError("not_found", "not_found");
  messages.length = 0;
  return c.body(null, 204);
}));

registerTeamRoutes(app, tenantRoute);

app.get("/v2/me", tenantRoute("tenant:read", { disallowOAuth: true }, async (c, auth) => {
  const me = await getTenantStub(c.env, auth.tenantId).getMe();
  // The account's Claude Managed Agents organization and workspace ids (compat/anthropic/identity.ts): the
  // `organization_id` and `workspace_id` of Anthropic's Terraform provider.
  const result = { ...me, ...(await anthropicIdentity(auth.tenantId)) };
  if (!teamsEnabled(c.env) || !auth.accountId) return c.json(result);
  const accountId = auth.accountId;
  const memberships = await teamRpc(() => getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME).listMemberships(accountId));
  const active = memberships.find(row => row.tenantId === auth.tenantId);
  if (!active) throw apiError("unauthorized", "Team membership is no longer active");
  return c.json({ ...result, accountId, team: { id: me.tenantId, name: me.name, role: active.role }, teamCount: memberships.length });
}));

app.get("/v2/settings", tenantRoute("tenant:read", { disallowOAuth: true }, async (c, auth) =>
  c.json(await getAccountSettings(c.env, auth.tenantId)),
));

app.patch("/v2/settings", tenantRoute("*", { disallowOAuth: true }, async (c, auth) =>
  c.json(await updateAccountSettings(c.env, auth.tenantId, await c.req.json().catch(() => null))),
));

app.post("/v2/tokens", tenantRoute(["tokens:write", "admin"], { disallowOAuth: true }, async (c, auth) => {
  const body = await readOptionalJson<{ name?: string; scopes?: unknown }>(c);
  let scopes: string[];
  if (body.scopes === undefined || (Array.isArray(body.scopes) && body.scopes.length === 0)) {
    scopes = auth.memberGrant && auth.scopes.includes("member") && !auth.scopes.includes("*") ? ["member"] : ["*"];
  } else if (
    Array.isArray(body.scopes) &&
    body.scopes.every((s): s is string => typeof s === "string" && s.trim().length > 0)
  ) {
    scopes = body.scopes.map((s) => s.trim());
  } else {
    throw new ApiError(400, "invalid_request", "`scopes` must be an array of non-empty strings");
  }
  assertCanMintScopes(auth, scopes);
  const name = body.name?.trim() || "api-key";
  // The TenantDO tells the console's own keys apart by these names (a console run is not a run from code, V2-L20).
  if (name === "console-member" && teamsEnabled(c.env)) {
    throw apiError("invalid_request", "The name 'console-member' is reserved for console sign-in keys");
  }
  if (name !== "console-member" && isConsoleSignInKeyName(name)) {
    throw new ApiError(400, "invalid_request", "`name` can't be 'console-session' or 'scan-login-session': those name the console's own sign-in keys");
  }
  const minted = await mintTenantApiKey(auth.tenantId);
  const created = await storeIssuedKey(c.env, getTenantStub(c.env, auth.tenantId), auth, {
    id: minted.id,
    name,
    prefix: minted.prefix,
    keyHash: minted.keyHash,
    scopes,
  });

  return c.json(
    { id: created.id, name: created.name, token: minted.token, prefix: created.prefix, scopes: created.scopes, createdAt: created.createdAt },
    201,
  );
}));

app.get("/v2/tokens", tenantRoute(["tokens:read", "tokens:write", "admin"], { disallowOAuth: true }, async (c, auth) => {
  const tenant = getTenantStub(c.env, auth.tenantId);
  const enabled = teamsEnabled(c.env);
  const tokens = enabled ? await teamRpc(() => tenant.listVisibleTokens()) : await tenant.listApiKeys();
  const ids = [...new Set(tokens.flatMap(t => t.createdBy ? [t.createdBy.accountId] : []))];
  const names = enabled && ids.length
    ? await teamRpc(() => getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME).getAccountNames(ids)).catch(() => {
      logEvent("team_token_creator_lookup_failed", { tenantId: auth.tenantId, accounts: ids.length });
      return [];
    })
    : [];
  const byId = new Map(names.map(row => [row.accountId, row.name]));
  return c.json({ tokens: tokens.map(t => ({
    ...t, createdBy: t.createdBy ? { accountId: t.createdBy.accountId, name: byId.get(t.createdBy.accountId) ?? null } : null,
    current: auth.kind === "tenant" && t.id === auth.keyId,
  })) });
}));

app.delete("/v2/tokens/:id", tenantRoute(["tokens:write", "admin"], { disallowOAuth: true }, async (c, auth) => {
  const id = param(c, "id");
  const tenant = getTenantStub(c.env, auth.tenantId);
  if (teamsEnabled(c.env)) {
    if (!await teamRpc(() => tenant.deleteVisibleToken(id, auth.keyId))) throw apiError("not_found", `Token '${id}' not found`);
    return c.json({ deleted: true });
  }
  if (auth.kind === "tenant" && auth.keyId === id) {
    throw new ApiError(409, "cannot_revoke_active_key", "Cannot revoke the API key authenticating this request.");
  }
  if (!(await tenant.deleteApiKey(id))) {
    throw new ApiError(404, "not_found", `Token '${id}' not found`);
  }
  return c.json({ deleted: true });
}));

const ALLOWED_API_STYLES = new Set([
  "openai-chat",
  "openai-responses",
  "openai-codex",
  "anthropic",
  "gemini",
]);

function parseProviderUpsertBody(provider: string, body: {
  apiKey?: unknown;
  baseUrl?: unknown;
  modelAliases?: unknown;
  headers?: unknown;
  apiStyle?: unknown;
  models?: unknown;
}) {
  const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  const headersRaw = body.headers;
  let headers: Record<string, string> | null | undefined = undefined;
  if (headersRaw !== undefined) {
    if (headersRaw === null) {
      headers = null;
    } else if (typeof headersRaw !== "object" || Array.isArray(headersRaw)) {
      throw new ApiError(400, "invalid_request", "`headers` must be a map of header names to string values");
    } else {
      headers = {};
      for (const [k, v] of Object.entries(headersRaw as Record<string, unknown>)) {
        if (!k.trim() || typeof v !== "string" || !v.trim()) {
          throw new ApiError(400, "invalid_request", "`headers` must map non-empty header names to non-empty strings");
        }
        headers[k.trim()] = v.trim();
      }
    }
  }
  const baseUrlText = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
  if (provider === "exa" || provider === "brave" || provider === "parallel") {
    // A web_search provider: a key (or headers) and optionally an https endpoint of the tenant's own; nothing model-shaped.
    if (body.modelAliases !== undefined || body.apiStyle !== undefined) {
      throw new ApiError(400, "invalid_request", `${provider} is a web_search provider: \`modelAliases\` and \`apiStyle\` do not apply`);
    }
    if (baseUrlText && !/^https:\/\//i.test(baseUrlText) && !/^http:\/\/127\.0\.0\.1:\d+/.test(baseUrlText)) {
      throw new ApiError(400, "invalid_request", `${provider}'s \`baseUrl\` must be an https URL`);
    }
  }
  if (provider.startsWith(CREDENTIAL_PROVIDER_PREFIX)) {
    // A per-origin browser credential (browser-session/credentials.ts): the exact origin, headers, cookies in apiKey.
    validateCredentialRecordUpsert(provider, body);
  }
  if (provider === "cdp") {
    // A tenant's own browser: the DevTools WebSocket URL is the record; a token goes in apiKey (as {apiKey} in the
    // URL, or Bearer) or headers, both sealed. An unauthenticated endpoint (a private Chrome container) needs neither.
    if (!baseUrlText) throw new ApiError(400, "invalid_request", "a cdp provider needs `baseUrl`: the browser's DevTools WebSocket URL");
  } else if (!apiKey && (!headers || Object.keys(headers).length === 0)) {
    throw new ApiError(400, "invalid_request", "`apiKey` or non-empty `headers` is required");
  }
  const aliases = body.modelAliases;
  if (aliases !== undefined && (
    aliases === null || typeof aliases !== "object" || Array.isArray(aliases) ||
    Object.entries(aliases as Record<string, unknown>).some(([model, deployment]) =>
      !model.trim() || model !== model.trim() || typeof deployment !== "string" ||
      !deployment.trim() || deployment !== deployment.trim())
  )) {
    throw new ApiError(400, "invalid_request", "`modelAliases` must map model IDs to non-empty upstream model names");
  }
  let apiStyle: "openai-chat" | "openai-responses" | "openai-codex" | "anthropic" | "gemini" | null | undefined = undefined;
  if (body.apiStyle !== undefined) {
    if (body.apiStyle === null || body.apiStyle === "") {
      apiStyle = null;
    } else if (typeof body.apiStyle === "string" && ALLOWED_API_STYLES.has(body.apiStyle)) {
      apiStyle = body.apiStyle as "openai-chat" | "openai-responses" | "openai-codex" | "anthropic" | "gemini";
    } else {
      throw new ApiError(400, "invalid_request", "`apiStyle` must be one of openai-chat, openai-responses, openai-codex, anthropic, gemini");
    }
  }
  return {
    apiKey,
    baseUrl: typeof body.baseUrl === "string" ? body.baseUrl.trim() || null : null,
    modelAliases: aliases as Record<string, string> | undefined,
    headers,
    apiStyle,
    models: parseDeclaredModels(body.models),
  };
}

/** `models`: `{ "<model id>": { contextWindow, maxTokens, input?, reasoning? } }` for models the catalog lacks. */
function parseDeclaredModels(raw: unknown): Record<string, DeclaredModelSpec> | undefined {
  if (raw === undefined) return undefined;
  const bad = () => new ApiError(400, "invalid_request", "`models` must map model IDs to { contextWindow, maxTokens, input?, reasoning? } with positive integer contextWindow and maxTokens");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad();
  const out: Record<string, DeclaredModelSpec> = {};
  for (const [id, spec] of Object.entries(raw as Record<string, unknown>)) {
    if (!id.trim() || id !== id.trim() || !spec || typeof spec !== "object" || Array.isArray(spec)) throw bad();
    const { contextWindow, maxTokens, input, reasoning } = spec as Record<string, unknown>;
    const posInt = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
    if (!posInt(contextWindow) || !posInt(maxTokens) || (maxTokens as number) > (contextWindow as number)) throw bad();
    if (input !== undefined && (!Array.isArray(input) || input.length === 0 || input.some((m) => m !== "text" && m !== "image"))) throw bad();
    if (reasoning !== undefined && typeof reasoning !== "boolean") throw bad();
    out[id] = {
      contextWindow: contextWindow as number,
      maxTokens: maxTokens as number,
      ...(input ? { input: input as Array<"text" | "image"> } : {}),
      ...(reasoning !== undefined ? { reasoning: reasoning as boolean } : {}),
    };
  }
  return out;
}

const parseProviderScope = (c: Context, maxLen?: number): string | undefined => {
  const raw = c.req.param("scope");
  if (raw === undefined) return undefined;
  const scope = raw.trim();
  if (!scope || (maxLen !== undefined && scope.length > maxLen)) {
    throw new ApiError(400, "invalid_request", maxLen ? `Key scope must be 1-${maxLen} characters` : "Key scope is required");
  }
  return scope;
};

const putProviderHandler = tenantRoute(async (c, auth) => {
  const scope = parseProviderScope(c, 100);
  const provider = c.req.param("provider")!.toLowerCase();
  const parsed = parseProviderUpsertBody(provider, await c.req.json());
  return c.json(await getTenantStub(c.env, auth.tenantId).setProviderSecret(
    provider,
    parsed.apiKey,
    parsed.baseUrl,
    parsed.modelAliases,
    {
      ...(scope !== undefined ? { scope } : {}),
      ...(parsed.headers !== undefined ? { headers: parsed.headers } : {}),
      ...(parsed.apiStyle !== undefined ? { apiStyle: parsed.apiStyle } : {}),
      ...(parsed.models !== undefined ? { models: parsed.models } : {}),
    },
  ));
});

const listProvidersHandler = tenantRoute(async (c, auth) => {
  const scope = parseProviderScope(c);
  const providers = await getTenantStub(c.env, auth.tenantId).listProviders(scope);
  return c.json(scope !== undefined ? { scope, providers } : { providers });
});

const deleteProviderHandler = tenantRoute(async (c, auth) => {
  const rawScope = c.req.param("scope");
  await getTenantStub(c.env, auth.tenantId).deleteProvider(c.req.param("provider")!, rawScope?.trim());
  return c.json({ deleted: true });
});

for (const base of ["/v2/providers", "/v2/key-scopes/:scope/providers"]) {
  app.put(`${base}/:provider`, putProviderHandler);
  app.get(base, listProvidersHandler);
  app.delete(`${base}/:provider`, deleteProviderHandler);
}

// ---- Native proxied credentials (`/v2/credentials`, credentials/native.ts) ----
registerCredentialRoutes(app, (scope, opts, fn) => tenantRoute(scope, opts, fn), createOnlyRequested);

app.delete("/v2/key-scopes/:scope", tenantRoute(async (c, auth) => {
  await getTenantStub(c.env, auth.tenantId).deleteKeyScope(param(c, "scope").trim());
  return c.json({ deleted: true });
}));

app.get("/v2/models", tenantRoute(["models:read", "agent:read"], async (c, auth) => {
  // Usable models only by default; `?include=unavailable` (or `?available=false`) adds the rest, each with its
  // `unavailableReason`. `q` and `reasoning` narrow the list. Like GET /v2/agents, `limit` or `cursor` opts into a
  // page ({ models, total, nextCursor, defaultModel }); without them the reply is the whole array, as before.
  const { limit, cursor, detail, reasoning } = c.req.query();
  const include = (c.req.query("include") ?? "").split(",").map((v) => v.trim().toLowerCase());
  if (reasoning !== undefined && reasoning !== "true" && reasoning !== "false") {
    throw new ApiError(400, "invalid_request", "reasoning must be true or false");
  }
  const filters = {
    provider: c.req.query("provider"),
    availableOnly: !include.includes("unavailable") && c.req.query("available") !== "false",
    keyScope: c.req.query("keyScope"),
    query: c.req.query("q"),
    reasoning: reasoning === undefined ? null : reasoning === "true",
  };
  if (detail !== undefined && detail !== "true" && detail !== "false") {
    throw new ApiError(400, "invalid_request", "detail must be true or false");
  }
  // REST keeps the full objects unless asked for the compact view (`detail=false`), paged or not.
  if (limit === undefined && cursor === undefined) {
    const models = await listV2Models(c.env, auth.tenantId, filters);
    return c.json(detail === "false" ? models.map(compactModelView) : models);
  }
  if (limit !== undefined && (!/^\d+$/.test(limit) || !Number.isSafeInteger(Number(limit)) || Number(limit) < 1)) {
    throw new ApiError(400, "invalid_request", "limit must be a positive integer");
  }
  // limit is capped at 100 (MODELS_PAGE_MAX).
  return c.json(await listV2ModelsPage(c.env, auth.tenantId, {
    ...filters,
    limit: limit === undefined ? undefined : Number(limit),
    cursor,
    detail: detail !== "false",
  }));
}));

// Built-in agent presets (lib/coding-task.ts): the configuration Hosted MCP's delegate_task uses, readable so the API
// and the CLI can make the same agent with PUT /v2/agents/:key.
app.get("/v2/presets", tenantRoute(["agent:read"], async (c) => c.json({ presets: Object.values(PRESETS) })));
app.get("/v2/presets/:scope/:name", tenantRoute(["agent:read"], async (c) => c.json(getPreset(`${param(c, "scope")}/${param(c, "name")}`))));

// Coding handoff (coding-tasks.ts): REST counterpart to Hosted MCP's delegate_task (pr or patch mode).
app.post("/v2/coding-tasks", tenantRoute("agent:admin", { disallowOAuth: true }, async (c, auth) => {
  assertTenantScope(auth, "agent:run");
  const creds = await parseRequestCredentials(c.env, c.req.raw);
  if (creds.kind !== "tenant") throw new ApiError(403, "forbidden", "A tenant API key is required");
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError(400, "invalid_request", "JSON object required");
  if (body.wait !== undefined && typeof body.wait !== "boolean") throw new ApiError(400, "invalid_request", "wait: boolean");
  if (body.waitSeconds !== undefined && (typeof body.waitSeconds !== "number" || !Number.isInteger(body.waitSeconds) || body.waitSeconds < 0 || body.waitSeconds > MAX_WAIT_SECONDS)) {
    throw new ApiError(400, "invalid_request", `waitSeconds: 0..${MAX_WAIT_SECONDS}`);
  }
  const waitMs = resolveWaitMs({ wait: body.wait as boolean | undefined, waitSeconds: body.waitSeconds as number | undefined }, 0);
  const publicOrigin = c.env.VOICE_PUBLIC_URL?.trim().replace(/\/+$/, "") || new URL(c.req.url).origin;
  const started = await startCodingTask({
    env: c.env, ctx: c.executionCtx, auth, runCreds: { kind: "tenant", tenantId: creds.tenantId, tokenHash: creds.tokenHash },
    tenantStub: getTenantStub(c.env, auth.tenantId), publicOrigin,
    upsertAgent: async ({ key, ...rest }) => {
      const { body: agent } = await upsertKeyedAgent(c.env, c.executionCtx, creds, key, rest as AgentUpsertInput);
      return { id: agent.id, key: String(agent.key), model: String(agent.model) };
    },
  }, body);
  const run = await waitForCodingRunCapped(getAgentStub(c.env, started.agentId), started.run, waitMs, c.req.raw.signal);
  const view = codingTaskView(started.agentKey, publicRunRecord(run), { branch: started.branch, mode: started.mode });
  return c.json({ ...view, ...codingTaskExtras(started) }, started.retried || !isRunInFlight(run.status) ? 200 : 202);
}));

// Dockerfile to sandbox environment, without side effects: what `sandbox.dockerfile` would store, and the lines it
// does not reproduce (lib/sandbox-dockerfile-api.ts).
app.post("/v2/sandbox/dockerfile", tenantRoute(["agent:read", "agent:write"], async (c) => {
  const body = await c.req.json().catch(() => {
    throw new ApiError(400, "invalid_request", "The body must be JSON: { dockerfile, buildContext?, layout? }");
  });
  return c.json(translateDockerfileRequest(body));
}));

app.get("/v2/usage", tenantRoute("billing:read", { disallowOAuth: true }, async (c, auth) => {
  const rawDays = Number(c.req.query("days") ?? 30);
  const days = Number.isFinite(rawDays) ? Math.min(365, Math.max(1, Math.floor(rawDays))) : 30;
  const by = c.req.query("by");
  const agent = c.req.query("agent");
  const tenant = getTenantStub(c.env, auth.tenantId);
  if (by !== undefined) {
    if (by !== "agent") throw new ApiError(400, "invalid_request", "by must be agent");
    if (agent !== undefined) throw new ApiError(400, "invalid_request", "Supply only one of by and agent");
    // Only read with by=agent: a request without the opt-ins answers exactly as before, whatever else it carries.
    const rawLimit = c.req.query("limit");
    const limit = Number(rawLimit ?? 100);
    if (rawLimit !== undefined && (!/^\d+$/.test(rawLimit) || limit < 1 || limit > 1000)) {
      throw new ApiError(400, "invalid_request", "limit must be an integer from 1 to 1000");
    }
    // One call reads the days and the split together, so the parts add up to the days.
    return c.json(await tenant.getUsageByAgent(days, limit));
  }
  const rows = agent === undefined ? await tenant.getUsageDays(days) : await tenant.getAgentUsageDays(agent, days);
  return c.json({ days: rows });
}));

app.get("/v2/billing", tenantRoute("billing:read", { disallowOAuth: true }, async (c, auth) => {
  const page = await readBillingView(c.env, auth.tenantId, {
    limit: parseBillingLimit(c.req.query("limit")), cursor: c.req.query("cursor"),
  });
  const { monthlyCapControl } = await getTenantStub(c.env, auth.tenantId).getBillingControls();
  return c.json({ ...page, monthlyCapControl });
}));

app.patch("/v2/billing", tenantRoute("billing:write", { disallowOAuth: true }, async (c, auth) => {
  const raw = await readBoundedRequestText(c.req.raw, 16 * 1024);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError(400, "invalid_request", "Expected a JSON object.");
  }
  const body = billingPatch(parsed);
  const result = await getTenantStub(c.env, auth.tenantId).applyBillingPatch(body, auth.keyId ?? "");
  return c.json(result, "effect" in result ? 409 : 200);
}));

for (const [method, path, action] of [
  ["GET", "", "read"], ["PATCH", "", "settings"], ["POST", "/card", "card"], ["POST", "/card/complete", "complete"], ["DELETE", "/card", "remove"],
] as const) {
  app.on(method, `/v2/billing/auto-top-up${path}`, async c => {
    const state = await changeAutoTopUp(c.env, c.req.raw, action);
    return state === null ? c.notFound() : c.json(state);
  });
}
app.post("/v2/billing/checkout", async (c) => c.json(await createStripeCheckout(c.env, c.req.raw)));
app.post("/v2/billing/stripe/webhook", async (c) => c.json(await handleStripeWebhook(c.env, c.req.raw)));

app.post("/v2/billing/credits", async (c) => {
  if (!verifyAdminHeader(c.env, c.req.raw)) {
    throw new ApiError(403, "forbidden", "Only an admin can add credits");
  }
  const body = (await c.req.json()) as {
    tenantId?: string;
    amountUsd: number;
    refId: string;
    note?: string;
  };
  let targetTenantId = body.tenantId?.trim();
  if (!targetTenantId) {
    const caller = await authenticateRequest(c.env, c.req.raw).catch(() => null);
    if (!caller || caller.kind === "repo") throw new ApiError(400, "invalid_request", "`tenantId` is required with X-Admin-Key");
    targetTenantId = caller.tenantId;
  }

  const amountUsd = Number(body.amountUsd);
  if (!Number.isFinite(amountUsd) || amountUsd === 0) {
    throw new ApiError(400, "invalid_request", "`amountUsd` must be a non-zero number");
  }
  if (!body.refId?.trim()) {
    throw new ApiError(400, "invalid_request", "`refId` is required");
  }
  if (body.refId.trim().startsWith("stripe:")) {
    throw new ApiError(400, "invalid_credit_ref", "Stripe references are reserved for verified payment events");
  }

  const out = await getTenantStub(c.env, targetTenantId).addCredits({
    amountUsd,
    refId: body.refId.trim(),
    note: body.note,
  });
  return c.json(out);
});

function createOnlyRequested(request: Request): boolean {
  const value = request.headers.get("If-None-Match");
  if (value === null) return false;
  if (value.trim() === "*") return true;
  throw new ApiError(400, "invalid_request", "`If-None-Match` must be `*` (create only); this API has no ETags");
}

app.put("/v2/definitions/:slug", tenantRoute("*", { allowAdmin: true }, async (c, auth) => {
  const createOnly = createOnlyRequested(c.req.raw);
  const slug = c.req.param("slug")!;
  const config = (await c.req.json()) as AgentUpsertInput;
  refuseGitHubRepos(config, "definitions");
  const normalizeField = <K extends keyof AgentUpsertInput>(key: K, fn: (val: never) => AgentUpsertInput[K] | null | undefined) => {
    if (config[key] === undefined) return;
    const normalized = fn(config[key] as never);
    if (normalized == null) delete config[key];
    else config[key] = normalized;
  };
  normalizeField("language", languageInput);
  normalizeField("browser", normalizeBrowserConfig);
  normalizeField("search", normalizeSearchConfig);
  // Validated here too: a delegated child applies its definition's lists as stored (combineWebTools).
  normalizeField("webTools", normalizeWebTools);
  normalizeField("compactOnIdle", normalizeCompactOnIdleConfig);
  normalizeField("verify", normalizeRunVerify);
  normalizeField("delegate", normalizeDelegateConfig);
  normalizeField("credentials", normalizeCredentialAttachments);
  if (config.workspace !== undefined && config.workspace !== null) {
    const rawWorkspace = config.workspace;
    config.workspace = normalizeWorkspaceAccess(rawWorkspace);
    assertRootUsersSupported(rawWorkspace, useCloudflareCamelfsBackend(c.env));
  }
  const tenantForCredentials = getTenantStub(c.env, auth.tenantId);
  const nctx = { env: c.env, tenantId: auth.tenantId, tenant: tenantForCredentials };
  // For the audit's attach/detach events (keys only).
  const previousDefinitionCredentials = normalizeCredentialAttachments((await tenantForCredentials.getDefinition(slug))?.config.credentials) ?? [];
  // Record ids by key, for the audit's attach events.
  const credentialIds = new Map<string, string>();
  if (config.credentials?.length) {
    // Attaching wields a credential: a tenant API key with a credential scope, as on an agent (a member's session key
    // holds none; an OAuth token never manages credentials).
    if (attachesCredential(config.credentials)) assertTenantScope(auth, CREDENTIAL_SCOPES, { disallowOAuth: true });
    // Every key must exist now (an agent made from this definition resolves them at its upsert).
    const keys = [...new Set(config.credentials.map((a) => a.credential).filter((k): k is string => k !== null))];
    const found = await findCredentials(nctx, keys);
    const missing = keys.find((_, i) => !found[i]);
    if (missing) throw new ApiError(404, "credential_not_found", `Credential '${missing}' not found`);
    keys.forEach((k, i) => credentialIds.set(k, found[i]!.id));
  }
  if (config.sandbox !== undefined && config.sandbox !== null && typeof config.sandbox === "object" && !Array.isArray(config.sandbox)) {
    const rawPrewarm = (config.sandbox as Record<string, unknown>).prewarm;
    if (rawPrewarm !== undefined) normalizeVmPrewarm(rawPrewarm);
  }
  const tenant = getTenantStub(c.env, auth.tenantId);
  const restored = await restoreDefinitionForWrite(tenant, slug, config, c.req.query("secretsFrom"));
  const saved = createOnly
    ? await tenant.createDefinition(slug, restored)
    : await tenant.upsertDefinition(slug, restored);
  const nextKeys = new Set((config.credentials ?? []).map((a) => a.credential).filter((k): k is string => k !== null));
  const prevKeys = new Set(previousDefinitionCredentials.map((a) => a.credential).filter((k): k is string => k !== null));
  const actor = actorOf(auth);
  const detached = [...prevKeys].filter((k) => !nextKeys.has(k));
  // A detached key's record id as it is now (null when the credential is gone).
  const detachedRecords = detached.length ? await findCredentials(nctx, detached).catch(() => detached.map(() => null)) : [];
  for (const k of nextKeys) if (!prevKeys.has(k)) await recordAudit(nctx, { actor, action: "attach", credential: k, credentialId: credentialIds.get(k) ?? "", scope: `definition:${slug}` }).catch(() => {});
  for (const [i, k] of detached.entries()) await recordAudit(nctx, { actor, action: "detach", credential: k, credentialId: detachedRecords[i]?.id ?? "", scope: `definition:${slug}` }).catch(() => {});
  return c.json(redactDefinition(saved));
}));

app.get("/v2/definitions", tenantRoute(async (c, auth) =>
  c.json({ definitions: (await getTenantStub(c.env, auth.tenantId).listDefinitions()).map(redactDefinition) }),
));

app.get("/v2/definitions/:slug", tenantRoute(async (c, auth) => {
  const slug = c.req.param("slug")!;
  const def = await getTenantStub(c.env, auth.tenantId).getDefinition(slug);
  if (!def) throw new ApiError(404, "not_found", `Definition '${slug}' not found`);
  return c.json(redactDefinition(def));
}));

app.delete("/v2/definitions/:slug", tenantRoute(async (c, auth) => {
  const slug = c.req.param("slug")!;
  if (!(await getTenantStub(c.env, auth.tenantId).deleteDefinition(slug))) {
    throw new ApiError(404, "not_found", `Definition '${slug}' not found`);
  }
  return c.json({ deleted: true });
}));

// ---- 1b. Tenant-Scoped Skills (`/v2/skills`) ----

function extractSkillSlugParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

app.get("/v2/skills", tenantRoute(async (c, auth) =>
  c.json({
    skills: await getSkillStore(c.env).listSkills(auth.tenantId, {
      prefix: c.req.query("prefix") || undefined,
      tag: c.req.query("tag") || undefined,
    }),
  }),
));

app.put("/v2/skills/:slug{.+}", tenantRoute(async (c, auth) => {
  const slug = extractSkillSlugParam(c.req.param("slug")!);
  const body = (await c.req.json().catch(() => null)) as SkillUpsertInput | null;
  if (!body || typeof body !== "object") {
    throw new ApiError(400, "invalid_request", "JSON request body is required");
  }
  return c.json(await getSkillStore(c.env).upsertSkill(auth.tenantId, slug, body));
}));

app.get("/v2/skills/:slug{.+}", tenantRoute(async (c, auth) => {
  const slug = extractSkillSlugParam(c.req.param("slug")!);
  const skill = await getSkillStore(c.env).getSkill(auth.tenantId, slug);
  if (!skill) throw new ApiError(404, "skill_not_found", `Skill '${slug}' not found`);
  return c.json(skill);
}));

app.delete("/v2/skills/:slug{.+}", tenantRoute(async (c, auth) => {
  const res = await getSkillStore(c.env).deleteSkill(auth.tenantId, extractSkillSlugParam(c.req.param("slug")!));
  return c.json({ ok: true, deleted: res.deleted });
}));

// ---- 1c. Core Memory Stores (`/v2/memory-stores`) and Dream Jobs (`/v2/dreams`) ----
registerMemoryStoreRoutes(app, tenantRoute);
registerDreamRoutes(app, tenantRoute);
registerSwarmRoutes(app, tenantRoute);
registerEvalRoutes(app, tenantRoute);

// ---- 1d. Core History Stores (`/v2/history-stores`) ----
registerHistoryStoreRoutes(app, tenantRoute);

// ---- 2. Repos (`/v2/repos`) ----

type RepoTarget = {
  auth: AuthContext;
  tenantStub: ReturnType<typeof getTenantStub>;
  repo: Awaited<ReturnType<ReturnType<typeof getTenantStub>["getRepo"]>>;
  cfs: CamelFsClient;
};

type RepoRouteOpts = { allowRepoToken?: boolean };
type RepoHandler = (c: Context<{ Bindings: Env }>, target: RepoTarget) => Response | Promise<Response>;

const repoTokenAllowedHandlers = new WeakSet<Function>();

function scopedRepoHolder(auth: AuthContext, holder: string | undefined): string | undefined {
  if (!holder) return undefined;
  return auth.kind === "repo" ? `repo-token:${auth.keyId}:${holder}` : holder;
}

function repoRoute(scope: string, fn: RepoHandler): (c: Context<{ Bindings: Env }>) => Promise<Response>;
function repoRoute(scope: string, opts: RepoRouteOpts, fn: RepoHandler): (c: Context<{ Bindings: Env }>) => Promise<Response>;
function repoRoute(
  scope: string,
  optsOrFn: RepoRouteOpts | RepoHandler,
  maybeFn?: RepoHandler,
) {
  const fn = typeof optsOrFn === "function" ? optsOrFn : maybeFn!;
  const opts = typeof optsOrFn === "function" ? undefined : optsOrFn;
  const handler = async (c: Context<{ Bindings: Env }>) => {
    const auth = await authenticateRequest(c.env, c.req.raw);
    const requestedRepoId = c.req.param("repoId") ?? "";
    if (auth.kind === "repo") {
      if (!opts?.allowRepoToken) {
        throw new ApiError(403, "forbidden", "Repository-scoped tokens cannot access this endpoint");
      }
      const rawRepoSeg = new URL(c.req.url).pathname.slice("/v2/repos/".length).split("/")[0] ?? "";
      if (!requestedRepoId || auth.repoId !== requestedRepoId || rawRepoSeg !== auth.repoId) {
        throw new ApiError(403, "forbidden", "Repository token is not authorized for this repository");
      }
      if (scope === "repo:write" && auth.repoMode !== "write") {
        throw new ApiError(403, "forbidden", "Read-only repository token cannot perform write operations");
      }
    } else {
      assertTenantScope(auth, scope);
    }
    const tenantStub = getTenantStub(c.env, auth.tenantId);
    const repo = await tenantStub.getRepo(requestedRepoId);
    return fn(c, { auth, tenantStub, repo, cfs: new CamelFsClient(c.env, auth.tenantId) });
  };
  if (opts?.allowRepoToken) {
    repoTokenAllowedHandlers.add(handler);
  }
  return handler;
}

app.post("/v2/repos", tenantRoute("repo:write", async (c, auth) => {
  const body = await readOptionalJson<{ name?: string }>(c);
  return c.json(await getTenantStub(c.env, auth.tenantId).createRepo({ name: body.name }), 201);
}));

app.get("/v2/repos", tenantRoute("repo:read", async (c, auth) =>
  c.json({ repos: await getTenantStub(c.env, auth.tenantId).listRepos() }),
));

app.get("/v2/repos/:repoId", repoRoute("repo:read", { allowRepoToken: true }, async (c, { auth, repo, cfs }) => {
  let refs: unknown[] = [];
  try {
    refs = (await cfs.listRefs(repo.lineage)).refs;
  } catch {
    refs = [];
  }
  if (auth.kind === "repo") {
    const { lineage: _lineage, ownerAgentId: _ownerAgentId, ...publicRepo } = repo;
    return c.json({ ...publicRepo, refs });
  }
  return c.json({ ...repo, refs });
}));

app.delete("/v2/repos/:repoId", tenantRoute("repo:write", async (c, auth) =>
  c.json(await getTenantStub(c.env, auth.tenantId).deleteRepo(c.req.param("repoId")!)),
));

app.post("/v2/repos/:repoId/tokens", tenantRoute("repo:write", { disallowOAuth: true }, async (c, auth) => {
  if (auth.kind !== "tenant") {
    throw new ApiError(403, "forbidden", "Only tenant API keys can manage repository tokens");
  }
  const repoId = param(c, "repoId");
  const parsed = parseRepoTokenCreateBody(await readOptionalJson(c));
  const minted = await mintRepoToken(auth.tenantId);
  const created = await getTenantStub(c.env, auth.tenantId).createRepoToken({
    id: minted.id,
    repoId,
    tokenHash: minted.tokenHash,
    mode: parsed.mode,
    label: parsed.label,
    createdByKeyId: auth.keyId ?? null,
    ttlSeconds: parsed.ttlSeconds,
  });
  logEvent("repo_token_minted", {
    tenantId: auth.tenantId,
    repoId,
    tokenId: created.id,
    mode: created.mode,
    ttlSeconds: parsed.ttlSeconds,
    createdBy: auth.keyId ?? null,
  });
  recordCamelRunAnalytics(c.env, {
    event: "repo_token_minted",
    tenantId: auth.tenantId,
    agentId: `repo:${repoId}`,
    runId: created.id,
    model: created.mode,
    durationMs: parsed.ttlSeconds * 1000,
  });
  return c.json(
    {
      id: created.id,
      token: minted.token,
      repoId: created.repoId,
      mode: created.mode,
      label: created.label,
      createdAt: created.createdAt,
      expiresAt: created.expiresAt,
      createdBy: created.createdBy,
    },
    201,
    { "Cache-Control": "no-store" },
  );
}));

app.get("/v2/repos/:repoId/tokens", tenantRoute("repo:write", { disallowOAuth: true }, async (c, auth) => {
  if (auth.kind !== "tenant") {
    throw new ApiError(403, "forbidden", "Only tenant API keys can manage repository tokens");
  }
  const repoId = param(c, "repoId");
  const includeRevoked = c.req.query("includeRevoked") === "1" || c.req.query("includeRevoked") === "true";
  const tokens = await getTenantStub(c.env, auth.tenantId).listRepoTokens(repoId, { includeRevoked });
  return c.json({ tokens }, 200, { "Cache-Control": "no-store" });
}));

app.delete("/v2/repos/:repoId/tokens/:tokenId", tenantRoute("repo:write", { disallowOAuth: true }, async (c, auth) => {
  if (auth.kind !== "tenant") {
    throw new ApiError(403, "forbidden", "Only tenant API keys can manage repository tokens");
  }
  const repoId = param(c, "repoId");
  const tokenId = param(c, "tokenId");
  const result = await getTenantStub(c.env, auth.tenantId).revokeRepoToken(repoId, tokenId, auth.keyId ?? null);
  if (!result.alreadyRevoked) {
    logEvent("repo_token_revoked", {
      tenantId: auth.tenantId,
      repoId,
      tokenId: result.id,
      revokedBy: auth.keyId ?? null,
    });
    recordCamelRunAnalytics(c.env, {
      event: "repo_token_revoked",
      tenantId: auth.tenantId,
      agentId: `repo:${repoId}`,
      runId: result.id,
    });
  }
  return c.json(
    { id: result.id, repoId: result.repoId, revoked: result.revoked, revokedAt: result.revokedAt },
    200,
    { "Cache-Control": "no-store" },
  );
}));

app.get("/v2/repos/:repoId/files", repoRoute("repo:read", { allowRepoToken: true }, async (c, { repo, cfs }) => {
  const path = c.req.query("path") ?? "";
  if (!path) throw new ApiError(400, "invalid_request", "`path` query parameter is required");
  return c.json(await cfs.read(repo.lineage, {
    at: c.req.query("at") || repo.defaultRef,
    path,
    offset: c.req.query("offset") ? Number(c.req.query("offset")) : undefined,
    limit: c.req.query("limit") ? Number(c.req.query("limit")) : undefined,
  }));
}));

const READ_ALL_MAX_FILES = 1_000;
const READ_ALL_MAX_BYTES = 16 * 1024 * 1024;

app.get("/v2/repos/:repoId/read-all", repoRoute("repo:read", { allowRepoToken: true }, async (c, { repo, cfs }) => {
  const listed = await cfs.ls(repo.lineage, { at: c.req.query("at") || repo.defaultRef, path: c.req.query("path") || "", recursive: true });
  const fileEntries = listed.entries.filter((e) => e.type === "file");
  if (fileEntries.length > READ_ALL_MAX_FILES) {
    throw new ApiError(413, "repo_too_many_files", `Repository has ${fileEntries.length} files (limit ${READ_ALL_MAX_FILES})`);
  }
  let totalBytes = 0;
  for (const e of fileEntries) totalBytes += e.size;
  if (totalBytes > READ_ALL_MAX_BYTES) {
    throw new ApiError(413, "repo_too_large", `Repository total size ${totalBytes} exceeds ${READ_ALL_MAX_BYTES} bytes`);
  }
  // One Lineage RPC per batch of files, not one per file (docs/perf/worker-profile-2026-12-05.md).
  const reads = await cfs.readMany(repo.lineage, listed.commit, fileEntries.map((e) => e.path));
  const files = fileEntries.map((entry, i) => {
    const read = reads[i]!;
    return { path: entry.path, size: read.size, mode: read.mode, hash: entry.hash, binary: read.binary, content: read.content, base64: read.base64 };
  });
  return c.json({ commit: listed.commit, files });
}));

// A JSON write reaches the repository's Durable Object in one RPC, whose serialized arguments Workers caps at 32 MiB
// (base64 file bytes included). A larger body could never be written, and parsing it whole can exhaust the Worker's
// 128 MB, so it is refused up front with the way to send large files instead (blob uploads, below).
const REPO_WRITE_JSON_MAX_BYTES = 32 * 1024 * 1024;
// One uploaded file. Its bytes stream from the request into R2 (8 MiB multipart parts) and are hashed on the way, so
// neither the Worker nor any RPC holds the file. The limit is the request body run.camelai.com's Cloudflare plan
// accepts: measured 2026-12-08, a 499 MiB body reached the Worker and 501 MiB was refused at the edge (413). It also
// stays under the 512 MiB a sandbox can hold and commit for one file (the overlay's writable tmpfs and camelfsd's
// MaxDeltaFileBytes), so every file uploaded here can be edited in a sandbox and checkpointed again.
const REPO_BLOB_MAX_BYTES = 500 * 1024 * 1024;

/**
 * Reads a refused request's body to its end, keeping nothing, so the client gets the error answer instead of a reset
 * connection while it is still sending (a client mid-upload sees a cancelled body as ECONNRESET).
 */
async function discardRequestBody(c: Context): Promise<void> {
  const body = c.req.raw.body;
  if (!body) return;
  const reader = body.getReader();
  try {
    for (;;) if ((await reader.read()).done) return;
  } catch {
    // The client went away: nothing to answer.
  } finally {
    reader.releaseLock();
  }
}

app.put("/v2/repos/:repoId/blobs/:hash", repoRoute("repo:write", { allowRepoToken: true }, async (c, { auth, tenantStub, repo, cfs }) => {
  const hash = c.req.param("hash") ?? "";
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    throw new ApiError(400, "invalid_request", "The blob is named by its object hash: lowercase hex sha256 of \"blob <size>\\0\" followed by the bytes");
  }
  const length = c.req.header("content-length") ?? "";
  if (!/^\d+$/.test(length)) {
    await discardRequestBody(c);
    throw new ApiError(400, "object_length_required", "A blob upload needs a Content-Length header (the file's size in bytes)");
  }
  const size = Number(length);
  if (size > REPO_BLOB_MAX_BYTES) {
    await discardRequestBody(c);
    throw new ApiError(413, "file_too_large", `A file is at most ${REPO_BLOB_MAX_BYTES} bytes (500 MiB); this one is ${size}`);
  }
  const bucket = c.env.CAMELFS_BUCKET;
  if (!bucket) throw new ApiError(503, "camelfs_not_configured", "CAMELFS_BUCKET R2 binding is not configured");
  // Counted against the tenant's storage before a byte is stored; a refused or failed upload gives it back.
  const key = objectKey(hash);
  let token: string;
  // The tenant is recorded as the object's owner in the object index (camelfs/object-index.ts) before the object is
  // stored or found already there, alongside the reservation: from then on no tenant purge deletes it from under us.
  const [reserved, registered] = await Promise.allSettled([
    tenantStub.beginAbuseStorageWrite(key, size),
    registerObjects(c.env, auth.tenantId, [{ hash, bytes: size }]),
  ]);
  if (reserved.status === "rejected" || registered.status === "rejected") {
    if (reserved.status === "fulfilled" && reserved.value) await tenantStub.cancelAbuseStorageWrite(reserved.value).catch(() => {});
    await discardRequestBody(c); // over the storage quota (507), suspended, or a purged tenant: answered, not reset
    throw reserved.status === "rejected" ? reserved.reason : (registered as PromiseRejectedResult).reason;
  }
  token = reserved.value;
  let stored: "stored" | "exists";
  try {
    // The bucket is shared by every tenant: an object already there is still hashed from this body (proveExisting),
    // so only a caller holding the bytes can name the hash in its repo.
    stored = await storeVerifiedBlob(bucket, hash, size, c.req.raw.body ?? new Blob([]).stream(), undefined, { proveExisting: true });
  } catch (err) {
    // Refused bytes (4xx) stored nothing: the reservation is given back. Any other failure may have stored the object
    // (R2 can commit a multipart upload and still fail the call), so the reservation stays until reconciled.
    if (token) {
      if (err instanceof ApiError && err.status < 500) await tenantStub.cancelAbuseStorageWrite(token).catch(() => {});
      else await tenantStub.failAbuseStorageWrite(token).catch(() => {});
    }
    throw err;
  }
  if (token) await tenantStub.finishAbuseStorageWrite(token);
  await cfs.stageUploadedBlob(repo.lineage, hash, size);
  return c.json({ hash, size, stored: stored === "stored" }, stored === "stored" ? 201 : 200);
}));

app.post("/v2/repos/:repoId/write", repoRoute("repo:write", { allowRepoToken: true }, async (c, { auth, tenantStub, repo, cfs }) => {
  const declared = Number(c.req.header("content-length") ?? "0");
  if (declared > REPO_WRITE_JSON_MAX_BYTES) {
    await discardRequestBody(c);
    throw new ApiError(
      413,
      "request_too_large",
      `A JSON write is at most ${REPO_WRITE_JSON_MAX_BYTES} bytes; upload large files with PUT /v2/repos/:repoId/blobs/:hash and write them as {"path", "blob": "<hash>"}`,
    );
  }
  const body = (await c.req.json()) as {
    ref?: string;
    expectedCommit?: string;
    holder?: string;
    author?: string;
    message?: string;
    puts?: Array<{ path: string; content?: string; base64?: string; blob?: string; mode?: number }>;
    deletes?: string[];
    moves?: Array<{ from: string; to: string }>;
  };
  const rawHolder = typeof body.holder === "string" && body.holder.trim() ? body.holder.trim() : undefined;
  const out = await cfs.write(repo.lineage, {
    ref: body.ref || repo.defaultRef,
    expectedCommit: body.expectedCommit,
    holder: scopedRepoHolder(auth, rawHolder),
    author: auth.kind === "repo" ? `repo-token:${auth.keyId}` : (body.author || `tenant:${auth.tenantId}`),
    message: body.message || "api write",
    puts: body.puts,
    deletes: body.deletes,
    moves: body.moves,
  });
  await tenantStub.updateRepoCommit(repo.repoId, out.commit);
  return c.json(out);
}));

app.get("/v2/repos/:repoId/ls", repoRoute("repo:read", { allowRepoToken: true }, async (c, { repo, cfs }) =>
  c.json(await cfs.ls(repo.lineage, {
    at: c.req.query("at") || repo.defaultRef,
    path: c.req.query("path") || "",
    recursive: c.req.query("recursive") !== "0",
    glob: c.req.query("glob") || undefined,
  })),
));

app.post("/v2/repos/:repoId/grep", repoRoute("repo:read", { allowRepoToken: true }, async (c, { repo, cfs }) => {
  const body = (await c.req.json()) as { at?: string; pattern: string; pathPrefix?: string; maxMatches?: number };
  return c.json(await cfs.grep(repo.lineage, {
    at: body.at || repo.defaultRef,
    pattern: body.pattern,
    pathPrefix: body.pathPrefix,
    maxMatches: body.maxMatches,
  }));
}));

app.get("/v2/repos/:repoId/history", repoRoute("repo:read", { allowRepoToken: true }, async (c, { repo, cfs }) =>
  c.json(await cfs.history(repo.lineage, {
    ref: c.req.query("ref") || repo.defaultRef,
    limit: c.req.query("limit") ? Number(c.req.query("limit")) : 20,
  })),
));

app.post("/v2/repos/:repoId/fork", repoRoute("repo:write", async (c, { tenantStub, repo, cfs }) => {
  const body = await readOptionalJson<{ name?: string; sourceRef?: string; atCommit?: string; shallow?: unknown }>(c);
  if (body.shallow !== undefined && typeof body.shallow !== "boolean") {
    throw new ApiError(400, "invalid_request", "`shallow` must be a boolean");
  }
  const forked = await cfs.forkLineage(repo.lineage, {
    sourceRef: body.sourceRef || repo.defaultRef,
    atCommit: body.atCommit,
    ...(body.shallow !== undefined ? { shallow: body.shallow } : {}),
  });
  return c.json(await tenantStub.createRepo({
    name: body.name || `${repo.name}-fork`,
    existingLineage: forked.lineage,
    defaultRef: forked.ref,
    commit: forked.commit,
  }), 201);
}));

function rethrowConflictAs409(err: unknown): never {
  const apiErr = extractApiError(err);
  if (
    apiErr &&
    (apiErr.status === 409 ||
      apiErr.code === "cas_conflict" ||
      apiErr.code === "ref_conflict" ||
      apiErr.code === "ref_leased" ||
      apiErr.code === "conflict")
  ) {
    throw new ApiError(409, apiErr.code, apiErr.message);
  }
  throw err;
}

app.post("/v2/repos/:repoId/refs", repoRoute("repo:write", { allowRepoToken: true }, async (c, { auth, tenantStub, repo, cfs }) => {
  const body = await readOptionalJson<{
    ref?: unknown;
    commit?: unknown;
    expectedCommit?: unknown;
    holder?: unknown;
    delete?: unknown;
  }>(c);
  const ref = validateRefName(body.ref);
  const isDelete = Boolean(body.delete);
  const commit = typeof body.commit === "string" ? body.commit.trim() : undefined;
  if (!isDelete && !commit) {
    throw new ApiError(400, "invalid_request", "`commit` is required unless `delete` is true");
  }
  const expectedCommit = typeof body.expectedCommit === "string" && body.expectedCommit.trim() ? body.expectedCommit.trim() : undefined;
  const rawHolder = typeof body.holder === "string" && body.holder.trim() ? body.holder.trim() : undefined;
  const holder = scopedRepoHolder(auth, rawHolder);

  try {
    const out = await cfs.updateRef(repo.lineage, {
      ref,
      ...(commit ? { commit } : {}),
      ...(expectedCommit ? { expectedCommit } : {}),
      ...(holder ? { holder } : {}),
      ...(isDelete ? { delete: true } : {}),
    });
    if (!isDelete && out.ref === repo.defaultRef && out.commit) {
      await tenantStub.updateRepoCommit(repo.repoId, out.commit);
    }
    return c.json(out);
  } catch (err) {
    rethrowConflictAs409(err);
  }
}));

app.post("/v2/repos/:repoId/lease", repoRoute("repo:write", { allowRepoToken: true }, async (c, { auth, repo, cfs }) => {
  const body = await readOptionalJson<{ ref?: unknown; holder?: unknown; ttlMs?: unknown; release?: unknown }>(c);
  const ref = body.ref !== undefined ? validateRefName(body.ref) : repo.defaultRef;
  const rawHolder = typeof body.holder === "string" ? body.holder.trim() : "";
  if (!rawHolder) throw new ApiError(400, "invalid_request", "`holder` is required");
  const holder = scopedRepoHolder(auth, rawHolder)!;
  let ttlMs: number | undefined;
  if (body.ttlMs !== undefined) {
    const parsedTtl = Number(body.ttlMs);
    if (!Number.isFinite(parsedTtl) || parsedTtl <= 0) {
      throw new ApiError(400, "invalid_request", "`ttlMs` must be a positive number");
    }
    ttlMs = Math.floor(parsedTtl);
  }
  try {
    return c.json(await cfs.leaseRef(repo.lineage, {
      ref,
      holder,
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(body.release ? { release: true } : {}),
    }));
  } catch (err) {
    rethrowConflictAs409(err);
  }
}));

app.get("/v2/repos/:repoId/diff", repoRoute("repo:read", { allowRepoToken: true }, async (c, { repo, cfs }) => {
  const from = c.req.query("from")?.trim() ?? "";
  if (!from) throw new ApiError(400, "invalid_request", "`from` query parameter is required");
  const statRaw = (c.req.query("statOnly") ?? "").trim().toLowerCase();
  const maxBytesRaw = c.req.query("maxBytes");
  let maxBytes = DIFF_DEFAULT_MAX_BYTES;
  if (maxBytesRaw !== undefined && maxBytesRaw !== "") {
    maxBytes = Number(maxBytesRaw);
    if (!Number.isFinite(maxBytes) || maxBytes < 0) {
      throw new ApiError(400, "invalid_request", "`maxBytes` must be a non-negative integer");
    }
  }
  const ctxRaw = c.req.query("contextLines");
  let contextLines = DIFF_DEFAULT_CONTEXT_LINES;
  if (ctxRaw !== undefined && ctxRaw !== "") {
    contextLines = Number(ctxRaw);
    if (!Number.isFinite(contextLines) || contextLines < 0 || contextLines > 20) {
      throw new ApiError(400, "invalid_request", "`contextLines` must be between 0 and 20");
    }
  }
  return c.json(await computeRepoDiff(cfs, repo.lineage, {
    from,
    to: c.req.query("to")?.trim() || repo.defaultRef,
    defaultRef: repo.defaultRef,
    path: c.req.query("path") || undefined,
    statOnly: statRaw === "1" || statRaw === "true",
    maxBytes,
    contextLines,
  }));
}));

app.post("/v2/repos/:repoId/restore", repoRoute("repo:write", { allowRepoToken: true }, async (c, { auth, tenantStub, repo, cfs }) => {
  const body = (await c.req.json()) as { ref?: string; targetCommit: string; expectedCommit?: string; holder?: string; message?: string };
  if (!body.targetCommit || typeof body.targetCommit !== "string" || !body.targetCommit.trim()) {
    throw new ApiError(400, "invalid_request", "`targetCommit` is required");
  }
  const targetRef = body.ref?.trim() || repo.defaultRef;
  const expectedCommit = typeof body.expectedCommit === "string" && body.expectedCommit.trim() ? body.expectedCommit.trim() : undefined;
  const rawHolder = typeof body.holder === "string" && body.holder.trim() ? body.holder.trim() : undefined;
  const holder = scopedRepoHolder(auth, rawHolder);
  if (expectedCommit) {
    const current = (await cfs.listRefs(repo.lineage, targetRef)).refs.find((r) => r.name === targetRef);
    if (!current || current.commit !== expectedCommit) {
      throw new ApiError(
        409,
        "conflict",
        `Expected commit '${expectedCommit}' on ref '${targetRef}', got '${current?.commit ?? "missing"}'`,
      );
    }
  }

  let out: { commit: string; tree: string };
  try {
    out = await cfs.restore(repo.lineage, {
      ref: targetRef,
      targetCommit: body.targetCommit.trim(),
      ...(expectedCommit ? { expectedCommit } : {}),
      ...(holder ? { holder } : {}),
      author: auth.kind === "repo" ? `repo-token:${auth.keyId}` : `tenant:${auth.tenantId}`,
      message: body.message || "restore",
    });
  } catch (err) {
    const apiErr = extractApiError(err);
    if (apiErr && (apiErr.status === 409 || apiErr.code === "cas_conflict")) {
      throw new ApiError(409, apiErr.code === "ref_leased" ? "ref_leased" : "conflict", apiErr.message);
    }
    throw err;
  }
  await tenantStub.updateRepoCommit(repo.repoId, out.commit);
  return c.json(out);
}));

// ---- 3. Durable Keyed Agents (`/v2/agents`, Native AgentDO RPC) ----

async function getAgentTarget(
  env: Env,
  req: Request,
  idOrKey: string,
  operation: "read" | "run" | "input" | "admin",
  allowQueryToken = false,
  allowAdmin = false,
) {
  const creds = await parseRequestCredentials(env, req, { allowQueryToken, allowAdmin });
  if (creds.kind === "repo") {
    return await rejectRepoToken(env, creds, "Repository-scoped tokens cannot access agent endpoints");
  }
  if (!creds.tenantId.trim()) throw new ApiError(400, "invalid_request", "X-Tenant-Id is required");
  const prep = await getTenantStub(env, creds.tenantId).authorizeAndPrepareRun({
    credKind: creds.kind,
    tokenHash: creds.kind === "admin" ? undefined : creds.tokenHash,
    agentIdFromToken: creds.kind === "agent" ? creds.agentId : undefined,
    idOrKey,
    defaultModel: env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID,
    operation,
    includeProviderCredentials: false,
  });
  return {
    auth: prep.auth,
    agentId: prep.agentId,
    balanceUsd: prep.balanceUsd,
    defaultModel: prep.defaultModel,
    stub: getAgentStub(env, prep.agentId),
  };
}

app.put("/v2/agents/:key", async (c) => {
  const creds = await parseRequestCredentials(c.env, c.req.raw, { allowAdmin: true });
  if (!creds.tenantId.trim()) throw new ApiError(400, "invalid_request", "X-Tenant-Id is required");
  const key = c.req.param("key").trim();
  if (!key) {
    throw new ApiError(400, "invalid_request", "Agent key cannot be empty");
  }
  const createOnly = createOnlyRequested(c.req.raw);
  const input = await readOptionalJson<AgentUpsertInput>(c);
  const out = await upsertKeyedAgent(c.env, c.executionCtx, creds, key, input, createOnly ? { createOnly: true } : undefined);
  return c.json(out.body, out.status);
});

function assertValidToolIdentity(identity: AgentUpsertInput["toolIdentity"]) {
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

function withoutGitHubRepos(input: AgentUpsertInput): AgentUpsertInput {
  if (input.githubRepos === undefined) return input;
  const { githubRepos: _repos, ...rest } = input;
  return rest;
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
  _executionCtx: Pick<ExecutionContext, "waitUntil">,
  creds: Awaited<ReturnType<typeof parseRequestCredentials>>,
  key: string,
  input: AgentUpsertInput,
  opts: UpsertKeyedAgentOptions = {},
): Promise<{ body: Record<string, unknown> & { id: string }; status: 200 | 201 | 202 }> {
  if (creds.kind === "repo") {
    return await rejectRepoToken(env, creds, "Repository-scoped tokens cannot access agent endpoints");
  }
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
  // GitHub repositories (lib/github-repos.ts): validated before anything is claimed; tokens are sealed by the agent.
  let normalizedGitHubRepos = input.githubRepos !== undefined ? normalizeGitHubReposInput(input.githubRepos) : undefined;
  const githubCredentialRefs = referencesGitHubCredential(input.githubRepos);
  const githubReadOnlyRepos = referencesReadOnlyGitHubRepo(input.githubRepos);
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
  }
  if (input.network !== undefined) {
    input.network = normalizeNetworkPolicy(input.network);
  }
  if (input.webTools !== undefined) {
    input.webTools = normalizeWebTools(input.webTools);
  }
  if (input.credentials !== undefined) {
    // Native proxied credentials: tenant API keys (and operators) only, never an agent-scoped token.
    if (creds.kind === "agent") throw new ApiError(403, "forbidden", "Agent-scoped tokens cannot attach credentials");
    input.credentials = normalizeCredentialAttachments(input.credentials);
  }
  if (input.workspace !== undefined && input.workspace !== null) {
    const rawWorkspace = input.workspace;
    input.workspace = normalizeWorkspaceAccess(rawWorkspace);
    assertRootUsersSupported(rawWorkspace, useCloudflareCamelfsBackend(env));
  }
  if (input.sandbox !== undefined) {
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
    input.compactOnIdle !== undefined
      ? normalizeCompactOnIdleConfig(input.compactOnIdle)
      : undefined;
  if (normalizedInputCompactOnIdle !== undefined) {
    input.compactOnIdle = normalizedInputCompactOnIdle;
  }
  // Strict before anything is written: an unknown key or a non-boolean `enabled` is a 400 (lib/agent-policy.ts).
  if (input.asyncTools !== undefined) normalizeAsyncToolsConfig(input.asyncTools);
  const identity = input.toolIdentity;
  assertValidToolIdentity(identity);
  const candidateAgentId = opts.candidateAgentId ?? randomId("agt", 8);
  const minted = await mintAgentToken(creds.tenantId, candidateAgentId);
  const candidateSealedToken = await sealSecret(minted.token, vaultKeys(env));

  const hasInitialPrompt = typeof input.prompt === "string";
  if (input.admission !== undefined && input.admission !== "reject" && input.admission !== "queue") {
    throw new ApiError(400, "invalid_request", '`admission` must be "reject" or "queue"');
  }
  const preacquireRunId =
    hasInitialPrompt && input.whileRunning !== "steer" ? randomId("run", 8) : undefined;

  const tenantStub = getTenantStub(env, creds.tenantId);
  const params = {
    credKind: creds.kind,
    tokenHash: creds.kind === "admin" ? undefined : creds.tokenHash,
    agentIdFromToken: creds.kind === "agent" ? creds.agentId : undefined,
    key,
    // GitHub tokens never cross into the TenantDO's preparation (it does not use them).
    input: withoutGitHubRepos(input),
    // ...but whether one names a stored credential does: using it needs a credential scope.
    ...(githubCredentialRefs ? { githubCredentialRefs: true } : {}),
    defaultModel: env.DEFAULT_MODEL ?? DEFAULT_MODEL_ID,
    candidateAgentId,
    candidateTokenHash: minted.tokenHash,
    candidateSealedToken,
    preacquireRunId,
    ...(input.admission === "queue" ? { allowQueue: true } : {}),
    ...(opts.compatPut ? { compatPut: opts.compatPut } : {}),
  };
  const prep = opts.createOnly
    ? await tenantStub.authorizeAndPrepareNewAgent(params)
    : await tenantStub.authorizeAndPrepareAgent(params);
  opts.mark?.("prepare");
  const agentStub = getAgentStub(env, prep.agentId);
  // Create-only failures remove a newly created agent so retries can reclaim the key (V2-L22);
  // plain PUT keeps the row unless rejected for an unsupported sandbox before initAgent runs.
  let cleaned = false;
  const cleanupClaim = async (deleteCreated = false) => {
    if (cleaned) return;
    cleaned = true;
    if (prep.slotAcquired && preacquireRunId) {
      await releasePreacquiredSlot(tenantStub, preacquireRunId, {
        tenantId: creds.tenantId,
        reason: "upsert_agent_failed",
      });
    }
    if (!deleteCreated || !prep.created) return;
    try {
      const started = await startAgentDeletion(env, { tenantId: creds.tenantId, agentId: prep.agentId, ...(opts.createOnly ? { agentKey: key } : {}) })
        .then(() => true, (err) => {
          if (extractApiError(err)?.status === 404) return true;
          if (opts.createOnly) throw err;
          // Never silent: a half-made agent whose deletion could not start is logged for cleanup.
          console.error({ message: "upsert cleanup: agent deletion did not start", agentId: prep.agentId, error: err instanceof Error ? err.message : String(err) });
          return false;
        });
      // Its index row stays while its deletion (and its sealed GitHub tokens' cleanup) has not run, so it can be retried.
      if (started) await tenantStub.deleteAgentIndex(prep.agentId);
    } catch (error) {
      if (opts.createOnly) {
        console.error({
          message: "create-only cleanup failed",
          agentId: prep.agentId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  const agentToken = prep.canReceiveAgentToken
    ? prep.created
      ? minted.token
      : prep.sealedToken
        ? await openSecret(prep.sealedToken, vaultKeys(env))
        : undefined
    : undefined;

  const defCfg = prep.definitionConfig;
  let initResult: Awaited<ReturnType<ReturnType<typeof getAgentStub>["initAgent"]>>;
  let nativeCredentials: { previous: EgressSecretBinding[]; next: EgressSecretBinding[] } | undefined;
  /** Set once native credentials are resolved: a failure from here on removes a newly created agent (retry clean). */
  let credentialStep = false;
  const { model, followsDefault } = prep;
  // The agent's stored state, read once when needed. An index row whose object was never initialized (an earlier
  // attempt failed before its init) has none: treated as new, never `404 agent_not_initialized` on every retry.
  let stateRead: Promise<Awaited<ReturnType<typeof agentStub.getState>> | null> | undefined;
  const existingState = () => {
    if (prep.created) return Promise.resolve(null);
    stateRead ??= agentStub.getState().catch((err: unknown) => {
      if (extractApiError(err)?.code === "agent_not_initialized") return null;
      throw err;
    });
    return stateRead;
  };
  try {
    // An agent object on code from before `githubRepos` (deferred updates during a rollout) would drop the field:
    // refused first, before any side effect (a default memory store), config write or run.
    if (normalizedGitHubRepos !== undefined) await assertAgentSupportsGitHubRepos(agentStub, githubCredentialRefs, githubReadOnlyRepos);
    // An attachment needs a credential scope, which the TenantDO checks before it writes anything: one on code from
    // before that check does not confirm it, and the attachment is refused (503, retry) rather than unchecked.
    if (creds.kind === "tenant" && ((attachesCredential(input.credentials) && prep.credentialScopeChecked !== true) || (githubCredentialRefs && prep.githubCredentialScopeChecked !== true))) {
      credentialStep = true;
      throw credentialsUnconfirmed("The account's object");
    }
    // Repos whose token is a stored credential: each key resolved now (a missing one is refused with how to store it).
    if (githubCredentialRefs) {
      credentialStep = true;
      normalizedGitHubRepos = await resolveGitHubRepoCredentials(tenantStub, normalizedGitHubRepos ?? null);
    }
    const resolvedLanguage = resolveUpsertLanguage({
      inputLanguage: normalizedInputLanguage,
      definitionLanguage: defCfg?.language,
      created: prep.created,
    });
    const queueCfg = input.queue
      ? { mode: input.queue.mode ?? "each", windowMs: input.queue.windowMs ?? 0 }
      : defCfg?.queue
        ? { mode: defCfg.queue.mode ?? "each", windowMs: defCfg.queue.windowMs ?? 0 }
        : undefined;
    const dreamingCfg = input.dreaming
      ? {
          enabled: input.dreaming.enabled ?? false,
          idleSeconds: input.dreaming.idleSeconds ?? 3600,
          ...(input.dreaming.instructions !== undefined ? { instructions: input.dreaming.instructions } : {}),
          ...(input.dreaming.budgetUsd !== undefined ? { budgetUsd: input.dreaming.budgetUsd } : {}),
        }
      : defCfg?.dreaming
        ? {
            enabled: defCfg.dreaming.enabled ?? false,
            idleSeconds: defCfg.dreaming.idleSeconds ?? 3600,
            ...(defCfg.dreaming.instructions !== undefined ? { instructions: defCfg.dreaming.instructions } : {}),
            ...(defCfg.dreaming.budgetUsd !== undefined ? { budgetUsd: defCfg.dreaming.budgetUsd } : {}),
          }
        : undefined;

    // Resolve any `agent:<idOrKey>` aliases in memoryStores to their concrete `memstore_...` ids (lazily creating if needed).
    const rawBindings =
      normalizedMemoryStores !== undefined
        ? normalizedMemoryStores
        : defCfg?.memoryStores !== undefined
          ? normalizeMemoryStoreBindings(defCfg.memoryStores)
          : undefined;
    let resolvedMemoryStores = rawBindings;
    if (rawBindings && rawBindings.some((b) => b.storeId.startsWith(AGENT_DEFAULT_STORE_PREFIX))) {
      const seenResolved = new Set<string>();
      resolvedMemoryStores = [];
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
        resolvedMemoryStores.push({ ...b, storeId });
      }
    }

    // The policy fields as the definition and the request resolve them (lib/agent-policy.ts): the policy check, the
    // stored config and the environment build all use these.
    const policy = resolveAgentPolicy(env, defCfg, input);
    if (sandboxBuildSpec(policy.sandbox) && (env.CAMELFS_CONTAINER_URL || !env.CAMELFS_CONTAINER_DO)) {
      await cleanupClaim(true);
      throw new ApiError(501, "environment_unsupported", "Sandbox environments (packages, setup) need the Cloudflare Containers backend with snapshots");
    }

    const resolvedHistoryStores =
      normalizedHistoryStores !== undefined
        ? normalizedHistoryStores
        : defCfg?.historyStores !== undefined
          ? normalizeHistoryStoreBindings(defCfg.historyStores)
          : undefined;
    if (resolvedHistoryStores?.length && !opts.compatPut) {
      const hCtx = { env, tenantId: prep.tenantId, tenant: tenantStub };
      try {
        await assertHistoryStoresExist(hCtx, resolvedHistoryStores.map((b) => b.storeId));
      } catch (err) {
        await cleanupClaim(true);
        throw historyErrorToApiError(err);
      }
    }

    // Native credentials (credentials/native.ts): the definition's attachments, then the agent's, resolved now into
    // bindings, as `network` and `sandbox` are; the facades' bindings (or this agent's existing ones) are kept beside
    // them. Re-resolved whenever an input they depend on changes (the attachments, the definition, `network`,
    // `sandbox`), so an update never leaves a binding its network cannot reach, a variable `sandbox.env` also sets,
    // or a definition's credentials the definition no longer has. Without `definition` in the request, an agent
    // made from one keeps that definition's current credentials.
    const definitionCredentials = defCfg ? (normalizeCredentialAttachments(defCfg.credentials, "definition.credentials") ?? []) : undefined;
    const touchesBindings = input.credentials !== undefined || input.definition !== undefined || input.network !== undefined || input.sandbox !== undefined;
    const state = touchesBindings && !prep.created ? await existingState() : null;
    const hadNative = Boolean(state?.credentials?.length) || Boolean(state?.egressSecrets?.some((b) => b.facade === "v2"));
    if (input.credentials !== undefined || attachesCredential(definitionCredentials) || (touchesBindings && hadNative)) {
      credentialStep = true;
      // `definition: null` detaches the definition, its credentials with it.
      let definitionList = input.definition === null ? [] : definitionCredentials;
      if (definitionList === undefined && input.definition === undefined && state?.definition) {
        const current = await tenantStub.getDefinition(state.definition);
        definitionList = normalizeCredentialAttachments(current?.config.credentials, "definition.credentials") ?? [];
      }
      const native = await resolveNativeBindings(
        { env, tenantId: prep.tenantId, tenant: tenantStub },
        { definition: definitionList, agent: input.credentials !== undefined ? input.credentials : (state?.credentials as typeof input.credentials) },
        {
          network: policy.network !== undefined ? policy.network : state?.network,
          sandboxEnv: (policy.sandbox !== undefined ? policy.sandbox : state?.sandbox)?.env ?? null,
          previous: state?.egressSecrets,
        },
      );
      // The agent's own repos' bindings are left to its AgentDO, which keeps or replaces them following `githubRepos`
      // (agent/lifecycle.ts) and counts them there: counted here too, detaching repos while attaching credentials
      // would be refused for bindings the agent is about to lose.
      const ownRepos = new Set((state?.githubRepos ?? []).map((r) => r.id));
      const base = opts.egressSecrets !== undefined
        ? (opts.egressSecrets ?? [])
        : (state?.egressSecrets ?? []).filter((b) => b.facade !== "v2" && !(b.kind === "github" && ownRepos.has(b.credentialId)));
      nativeCredentials = { previous: state?.egressSecrets ?? [], next: combineBindings(base, native) };
    }

    const defVerify = defCfg?.verify !== undefined ? normalizeRunVerify(defCfg.verify) : undefined;
    let resolvedVerify: RunVerifySpec | null | undefined =
      input.verify !== undefined ? (input.verify as RunVerifySpec | null) : defVerify;
    if (verifyHasRedactedValue(resolvedVerify)) {
      const existingVerify = (await existingState())?.verify;
      resolvedVerify = restoreVerifySpec(resolvedVerify, [existingVerify, defVerify]);
    }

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
        ...(resolvedMemoryStores !== undefined ? { memoryStores: resolvedMemoryStores } : {}),
        ...(resolvedHistoryStores !== undefined ? { historyStores: resolvedHistoryStores } : {}),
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
        ...((input.history !== undefined ? input.history : defCfg?.history) !== undefined
          ? { history: (input.history !== undefined ? input.history : defCfg?.history)! }
          : {}),
        ...(input.asyncTools !== undefined ? { asyncTools: input.asyncTools } : {}),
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
        ...((input.delegate !== undefined ? input.delegate : defCfg?.delegate) !== undefined
          ? {
              delegate:
                input.delegate !== undefined
                  ? input.delegate
                  : normalizeDelegateConfig(defCfg?.delegate),
            }
          : {}),
        ...(input.workflowRoster !== undefined ? { workflowRoster: input.workflowRoster } : {}),
        ...(resolvedVerify !== undefined ? { verify: resolvedVerify } : {}),
        ...(nativeCredentials
          ? { egressSecrets: nativeCredentials.next.length ? nativeCredentials.next : null }
          : opts.egressSecrets !== undefined ? { egressSecrets: opts.egressSecrets } : {}),
        ...(input.credentials !== undefined ? { credentials: input.credentials } : {}),
        ...(normalizedGitHubRepos !== undefined ? { githubRepos: normalizedGitHubRepos } : {}),
      },
      hasInitialPrompt
        ? {
            input: {
              prompt: input.prompt!,
              idempotencyKey: input.idempotencyKey,
              whileRunning: input.whileRunning,
              ...(input.admission !== undefined ? { admission: input.admission } : {}),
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
              ...(prep.activeBusyAgents !== undefined ? { activeBusyAgents: prep.activeBusyAgents } : {}),
            },
          }
        : undefined,
    );
    // An AgentDO on code from before native credentials refuses a `v2` binding or drops `credentials`: never run
    // without them (lib/sandbox-policy.ts pattern).
    if (nativeCredentials) assertCredentialsConfirmed(initResult.config, nativeCredentials.next, input.credentials);
  } catch (err) {
    // A failed credential step (or a refused `githubRepos`) removes a newly created agent, so a retry starts clean (an
    // index row without an initialized object would otherwise answer every later upsert with 404 agent_not_initialized).
    const code = extractApiError(err)?.code;
    await cleanupClaim(Boolean(opts.createOnly) || credentialStep || code === "redacted_value_unmatched" || code === "github_repos_unavailable");
    if (nativeCredentials && isPreNativeBindingRejection(err)) throw credentialsUnconfirmed();
    throw err;
  }
  if (nativeCredentials) {
    const actor = prep.keyId ? `key:${prep.keyId}` : creds.kind;
    const nctx = { env, tenantId: prep.tenantId, tenant: tenantStub };
    for (const { action, binding } of attachmentChanges(nativeCredentials.previous, nativeCredentials.next)) {
      await recordAudit(nctx, { actor, action, credential: binding.key ?? binding.credentialId, credentialId: binding.credentialId, scope: `agent:${key}`, env: binding.name })
        .catch((error) => console.error({ message: "credential audit write failed", error: error instanceof Error ? error.message : String(error) }));
    }
  }
  opts.mark?.("init");
  // The agent's object must have stored the egress bindings it was given: an AgentDO on older code (a pre-warmed spare
  // under deferred updates) drops fields it does not know (e.g. a github binding's `ghEnv`), and the VM would boot
  // without them. Fail closed; the caller retries once the object runs current code. Bindings sent with native
  // credentials were confirmed inside the try above (assertCredentialsConfirmed).
  const unconfirmed = nativeCredentials ? null : egressSecretsUnconfirmed(opts.egressSecrets, initResult.config.egressSecrets);
  if (unconfirmed) {
    await cleanupClaim(true);
    throw unconfirmed;
  }
  if (!opts.compatPut && (normalizedHistoryStores !== undefined || (prep.created && defCfg?.historyStores !== undefined))) {
    const hCtx = { env, tenantId: initResult.config.tenantId, tenant: tenantStub };
    const prevWriteIds = new Set(
      (initResult.previousHistoryStores ?? [])
        .filter((b) => b.access === "read_write")
        .map((b) => b.storeId),
    );
    const nextWriteIds = new Set(
      (initResult.config.historyStores ?? [])
        .filter((b) => b.access === "read_write")
        .map((b) => b.storeId),
    );
    for (const storeId of nextWriteIds) {
      try {
        await attachAgentToHistoryStore(hCtx, storeId, { agentId: initResult.config.id, agentKey: initResult.config.key });
      } catch (err) {
        throw historyErrorToApiError(err);
      }
    }
    for (const storeId of prevWriteIds) {
      if (!nextWriteIds.has(storeId)) {
        await detachAgentFromHistoryStoreIfPresent(hCtx, storeId, initResult.config.id);
      }
    }
  }
  // The environment builds once per account and image; saving the agent starts it (and retries a failed build).
  const buildSpec = sandboxBuildSpec(initResult.config.sandbox);
  const sandboxStatus = buildSpec
    ? await ensureSandboxEnvironment(env, initResult.config.tenantId, buildSpec, initResult.config.network, { retry: input.sandbox !== undefined })
    : undefined;

  return {
    body: {
      id: prep.agentId,
      key,
      ...(agentToken ? { agentToken } : {}),
      repoId: prep.repoId,
      branch: prep.branch,
      model: initResult.config.model,
      effectiveModel: initResult.config.model === "camelrun/default"
        ? prep.effectiveModel
        : concreteModelId(initResult.config.model, env),
      language: initResult.config.language ?? null,
      engine: "pi",
      created: prep.created,
      // The environment and the instance type the agent's VMs start at (the default when it names none).
      sandbox: {
        ...(initResult.config.sandbox ?? {}),
        instanceType: effectiveVmSize(initResult.config.instanceType, env),
        // Only when the agent set it: the default depends on the account (lib/vm-idle.ts).
        ...(initResult.config.vmIdleTimeoutS ? { idleTimeoutSeconds: initResult.config.vmIdleTimeoutS } : {}),
        // Only when explicitly set: absent defaults to `"auto"` (lib/vm-prewarm.ts).
        ...(initResult.config.vmPrewarm ? { prewarm: initResult.config.vmPrewarm } : {}),
      },
      ...(sandboxStatus ? { sandboxStatus } : {}),
      // Only when on (an agent with it off answers as before).
      ...(initResult.config.asyncTools?.enabled ? { asyncTools: { enabled: true } } : {}),
      ...(initResult.run ? { run: publicRunRecord(initResult.run) } : {}),
    },
    status: initResult.run?.status === "queued" && initResult.run.queuedAt !== undefined
      ? 202
      : prep.created ? 201 : 200,
  };
}

app.get("/v2/agents", tenantRoute("agent:read", async (c, auth) => {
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
  return c.json(await tenant.listAgentsView());
}));

type AgentTarget = Awaited<ReturnType<typeof getAgentTarget>>;
function agentRoute(
  operation: "read" | "run" | "input" | "admin",
  fn: (c: Context<{ Bindings: Env }>, target: AgentTarget) => Response | Promise<Response>,
  opts?: { allowQueryToken?: boolean; allowAdmin?: boolean },
) {
  return async (c: Context<{ Bindings: Env }>) => {
    const target = await getAgentTarget(c.env, c.req.raw, param(c, "idOrKey"), operation, opts?.allowQueryToken, opts?.allowAdmin);
    return fn(c, target);
  };
}

app.get("/v2/agents/:idOrKey", agentRoute("read", async (c, { auth, stub, defaultModel }) => {
  // MCP and webhook tool headers are write-only: agent tokens with agent:read are handed to browsers.
  const { followsDefault, ...state } = await stub.getState(defaultModel);
  // Bound credentials' placeholders (`egressSecrets`) are stripped from every read; an operator (admin key) sees them.
  const operatorView = auth.kind === "admin" && state.egressSecrets?.length ? { egressSecrets: state.egressSecrets } : {};
  const buildSpec = sandboxBuildSpec(state.sandbox);
  const sandboxStatus = buildSpec
    ? (await sandboxEnvironmentStatus(c.env, state.tenantId, buildSpec, state.network).catch(() => null)) ?? { state: "pending" }
    : undefined;
  const { instanceType, vmIdleTimeoutS, vmPrewarm, ...rest } = state;
  return c.json({
    ...redactAgentConfigFields({
    ...rest,
    model: followsDefault ? "camelrun/default" : state.model,
    // The environment and the instance type the agent's VMs start at (the default when it names none), plus the idle
    // window and prewarm mode when explicitly set (lib/vm-idle.ts, lib/vm-prewarm.ts).
    sandbox: {
      ...(state.sandbox ?? {}),
      instanceType: effectiveVmSize(instanceType, c.env),
      ...(vmIdleTimeoutS ? { idleTimeoutSeconds: vmIdleTimeoutS } : {}),
      ...(vmPrewarm ? { prewarm: vmPrewarm } : {}),
    },
    ...(sandboxStatus ? { sandboxStatus } : {}),
  }),
    ...operatorView,
  });
}, { allowAdmin: true }));

app.patch("/v2/agents/:idOrKey/model", agentRoute("admin", async (c, { auth, stub, defaultModel }) => {
  const body = await c.req.json().catch(() => null) as { model?: unknown; expectedModel?: unknown; keyScope?: unknown } | null;
  if (typeof body?.model !== "string" || !body.model.trim() ||
      typeof body.expectedModel !== "string" || !body.expectedModel.trim()) {
    throw new ApiError(400, "invalid_request", "model and expectedModel are required");
  }
  if (body.keyScope !== undefined && body.keyScope !== null && typeof body.keyScope !== "string") {
    throw new ApiError(400, "invalid_request", "keyScope must be a string or null");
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
}));

app.patch("/v2/agents/:idOrKey/spend-limit", agentRoute("admin", async (c, { auth, agentId, stub }) => {
  const body = await c.req.json().catch(() => null) as { spendLimitUsd?: unknown; expectedSpendLimitUsd?: unknown } | null;
  if (typeof body?.spendLimitUsd !== "number" || !Number.isFinite(body.spendLimitUsd) || body.spendLimitUsd < 0 ||
      typeof body.expectedSpendLimitUsd !== "number" || !Number.isFinite(body.expectedSpendLimitUsd) || body.expectedSpendLimitUsd < 0) {
    throw new ApiError(400, "invalid_spend_limit", "Spend limits must be finite non-negative numbers");
  }
  return c.json(await stub.updateSpendLimitIfIdle({ tenantId: auth.tenantId, agentId }, body.spendLimitUsd, body.expectedSpendLimitUsd));
}));

/** `keepRepo` from `?keepRepo=true|false` and/or a JSON body `{ "keepRepo": boolean }`; they must agree. */
async function parseKeepRepo(req: Request): Promise<boolean> {
  const q = new URL(req.url).searchParams.get("keepRepo");
  let fromQuery: boolean | undefined;
  if (q !== null) {
    if (q === "true" || q === "1") fromQuery = true;
    else if (q === "false" || q === "0") fromQuery = false;
    else throw new ApiError(400, "invalid_request", "`keepRepo` must be true or false");
  }
  let fromBody: boolean | undefined;
  const text = await req.text().catch(() => "");
  if (text.trim()) {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ApiError(400, "invalid_request", "The request body must be JSON, e.g. { \"keepRepo\": true }");
    }
    const v = body && typeof body === "object" && !Array.isArray(body) ? (body as { keepRepo?: unknown }).keepRepo : undefined;
    if (v !== undefined && typeof v !== "boolean") throw new ApiError(400, "invalid_request", "`keepRepo` must be a boolean");
    fromBody = v as boolean | undefined;
  }
  if (fromQuery !== undefined && fromBody !== undefined && fromQuery !== fromBody) {
    throw new ApiError(400, "invalid_request", "`keepRepo` differs between the query and the body");
  }
  return fromQuery ?? fromBody ?? false;
}

app.delete("/v2/agents/:idOrKey", agentRoute("admin", async (c, { auth, agentId }) => {
  const keepRepo = await parseKeepRepo(c.req.raw);
  const deletion = await startAgentDeletion(c.env, { tenantId: auth.tenantId, agentId, keepRepo });
  // 202 while the deletion Workflow runs; 200 when it had already finished (a repeated DELETE).
  return c.json(deletion, deletion.status === "deleted" ? 200 : 202, { Location: deletion.statusUrl });
}));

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

app.put("/v2/agents/:idOrKey/repo", agentRoute("admin", async (c, { stub }) => c.json(await stub.ensureAgentRepository())));

async function startAgentRun(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, idOrKey: string) {
  const creds = await parseRequestCredentials(env, request);
  if (creds.kind === "repo") {
    return await rejectRepoToken(env, creds, "Repository-scoped tokens cannot access agent endpoints");
  }
  if (creds.kind === "admin") {
    throw new ApiError(401, "unauthorized", "Missing Bearer token");
  }
  const body = (await request.json()) as StartRunInput;
  if (body.admission !== undefined && body.admission !== "reject" && body.admission !== "queue") {
    throw new ApiError(400, "invalid_request", '`admission` must be "reject" or "queue"');
  }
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
    ...(body.admission === "queue" ? { allowQueue: true } : {}),
  });
  const rec = publicRunRecord(
    await startPreparedRun(env, ctx, creds.tenantId, prep, preacquireRunId, async (stub, hints) => {
      if (body.verify !== undefined) {
        const normalized = normalizeRunVerify(body.verify);
        if (normalized && body.whileRunning !== "steer" && verifyHasRedactedValue(normalized)) {
          const current = await stub.getState();
          body.verify = restoreVerifySpec(normalized, [current.verify], { requireSameCommandAndCwd: true });
        }
      }
      return stub.startRun(body, hints);
    }),
  );
  const status = rec.status === "queued" && rec.queuedAt !== undefined ? 202 : 200;
  return Response.json(rec, { status });
}

app.post("/v2/agents/:idOrKey/runs", (c) => startAgentRun(c.req.raw, c.env, c.executionCtx, c.req.param("idOrKey")));

app.get("/v2/agents/:idOrKey/runs", agentRoute("read", async (c, { stub }) => {
  const state = await stub.getRunState();
  return c.json({ ...state, runs: state.runs.map(publicRunRecord) });
}));

app.get("/v2/agents/:idOrKey/runs/:runId", agentRoute("read", async (c, { stub }) =>
  c.json(publicRunRecord(await stub.getRun(param(c, "runId"), c.req.query("by") === "idempotency-key"))),
));

// A settled run's changes in the agent's git working copy: a diff or a format-patch mbox, paged (lib/run-artifacts.ts).
app.get("/v2/agents/:idOrKey/runs/:runId/artifacts", agentRoute("read", async (c, { stub }) => {
  const q = (name: string) => c.req.query(name) || undefined;
  // Digits only: Number() would read "" or " " as 0.
  const num = (name: string) => { const v = q(name); return v === undefined ? undefined : /^\d+$/.test(v) ? Number(v) : Number.NaN; };
  return c.json(await readRunArtifact(stub, param(c, "runId"), {
    kind: q("kind"), branch: q("branch"), base: q("base"), mountPath: q("mountPath"), offset: num("offset"), limit: num("limit"),
  }));
}));

app.post("/v2/agents/:idOrKey/runs/:runId/cancel", agentRoute("run", async (c, { stub }) => {
  try {
    return c.json(publicRunRecord(await stub.cancelRun(param(c, "runId"))));
  } catch (err) {
    if (isMissingRpcMethod(err, "cancelRun")) {
      throw apiError("do_update_pending", "Agent is updating. Retry shortly.");
    }
    throw err;
  }
}));

app.post("/v2/agents/:idOrKey/abort", agentRoute("run", async (c, { stub }) =>
  c.json(await stub.abortRuns(await readOptionalJson<{ keepQueued?: boolean; supersedeInputs?: boolean }>(c))),
));

app.get("/v2/agents/:idOrKey/events", agentRoute("read", async (c, { stub }) => {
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
}, { allowQueryToken: true }));

app.get("/v2/agents/:idOrKey/ws", agentRoute("run", (c, { stub }) =>
  stub.fetch(new Request("https://agent.internal/ws", c.req.raw)),
{ allowQueryToken: true }));

app.get("/v2/agents/:idOrKey/history", agentRoute("read", async (c, { stub }) => {
  const afterParam = c.req.query("after");
  const beforeParam = c.req.query("before");
  const before = beforeParam === "latest" ? Number.MAX_SAFE_INTEGER : beforeParam === undefined ? undefined : Number(beforeParam);
  if (before !== undefined && (afterParam !== undefined || !Number.isSafeInteger(before) || before < 1)) {
    throw new ApiError(400, "invalid_request", "Use either after or before, where before is a positive sequence or latest");
  }
  const after = afterParam ? Number(afterParam) : 0;
  const limit = c.req.query("limit") ? Number(c.req.query("limit")) : 50;
  return c.json(await stub.getHistory({ after, limit, before }));
}));

// LangGraph Agent Server / Deep Agents importer (compat/langgraph). It writes through these same /v2 routes with the
// caller's own key, so it gets their auth, scopes and quotas.
app.post("/v2/import/langgraph", (c) =>
  import("./compat/langgraph/import.ts").then(({ handleLanggraphImport }) =>
    handleLanggraphImport(c.req.raw, c.env, (request) => Promise.resolve(app.fetch(request, c.env, c.executionCtx)))),
);

app.post("/v2/agents/:idOrKey/import-history", agentRoute("admin", async (c, { stub }) => {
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
}));

app.post("/v2/agents/:idOrKey/compact", agentRoute("run", async (c, { stub }) =>
  c.json(await stub.compactHistory(await readOptionalJson<{ summary?: string; keepLast?: number }>(c))),
));

app.post("/v2/agents/:idOrKey/reset-context", agentRoute("run", async (c, { stub }) =>
  c.json(await stub.resetContext(await readOptionalJson<{ summary?: string; keepLast?: number }>(c))),
));

app.post("/v2/agents/:idOrKey/fork", agentRoute("admin", async (c, { auth, stub }) => {
  const body = await readOptionalJson<{
    key?: string;
    atSeq?: number;
    atCommit?: string;
    forkRepo?: boolean;
    instructions?: string;
    toolIdentity?: AgentUpsertInput["toolIdentity"];
  }>(c);
  if (body.atCommit !== undefined && (typeof body.atCommit !== "string" || !body.atCommit.trim())) {
    throw new ApiError(400, "invalid_at_commit", "`atCommit` must be a non-empty commit hash string");
  }
  assertValidToolIdentity(body.toolIdentity);
  const forked = await stub.forkAgent(body);
  if (!canReceiveAgentToken(auth)) {
    const { agentToken: _redacted, ...rest } = forked;
    return c.json(rest);
  }
  return c.json(forked);
}));

app.post("/v2/agents/:idOrKey/inputs/:inputId", agentRoute("input", async (c, { auth, stub }) => {
  const inputId = param(c, "inputId");
  const body = await readOptionalJson<{
    approved?: boolean;
    answer?: unknown;
    wait?: boolean;
    actor?: string;
    message?: string;
  }>(c);
  if (body.actor !== undefined && auth.kind !== "tenant") {
    throw new ApiError(403, "forbidden", "A tenant credential is required to set the input actor");
  }
  try {
    return c.json(publicRunRecord(await stub.respondToInput(inputId, body, auth.kind === "tenant")));
  } catch (err) {
    if (extractApiError(err)?.code !== "input_not_found") throw err;
    try {
      return c.json(
        await newRpc("respondToWorkflowWait", () =>
          stub.respondToWorkflowWait(inputId, body, auth.kind === "tenant"),
        ),
      );
    } catch (waitErr) {
      if (extractApiError(waitErr)?.code === "workflow_wait_not_found") throw err;
      throw waitErr;
    }
  }
}));

app.get("/v2/agents/:idOrKey/inputs", agentRoute("read", async (c, { stub }) => {
  const [runs, workflowWaits] = await Promise.all([
    stub.getRunsWithPendingInputs(),
    stub.getWorkflowWaits({ status: "waiting" }).catch((err) => {
      if (isMissingRpcMethod(err, "getWorkflowWaits")) return [];
      throw err;
    }),
  ]);
  return c.json({ runs: runs.map(publicRunRecord), workflowWaits });
}));

app.get("/v2/agents/:idOrKey/waits", agentRoute("read", async (c, { stub }) => {
  const workflowId = c.req.query("workflowId")?.trim() || undefined;
  const statusRaw = c.req.query("status")?.trim();
  if (
    statusRaw !== undefined &&
    statusRaw !== "" &&
    statusRaw !== "waiting" &&
    statusRaw !== "resolved" &&
    statusRaw !== "expired" &&
    statusRaw !== "cancelled"
  ) {
    throw new ApiError(400, "invalid_request", "`status` must be waiting, resolved, expired, or cancelled");
  }
  const status =
    statusRaw === "waiting" || statusRaw === "resolved" || statusRaw === "expired" || statusRaw === "cancelled"
      ? statusRaw
      : undefined;
  return c.json({
    waits: await newRpc("getWorkflowWaits", () =>
      stub.getWorkflowWaits({
        ...(workflowId ? { workflowId } : {}),
        ...(status ? { status } : {}),
      }),
    ),
  });
}));

app.post("/v2/agents/:idOrKey/waits/:waitId", agentRoute("input", async (c, { auth, stub }) => {
  const body = await readOptionalJson<{
    approved?: boolean;
    answer?: unknown;
    wait?: boolean;
    actor?: string;
    message?: string;
  }>(c);
  if (body.actor !== undefined && auth.kind !== "tenant") {
    throw new ApiError(403, "forbidden", "A tenant credential is required to set the wait actor");
  }
  return c.json(
    await newRpc("respondToWorkflowWait", () =>
      stub.respondToWorkflowWait(param(c, "waitId"), body, auth.kind === "tenant"),
    ),
  );
}));

app.post("/v2/agents/:idOrKey/schedules", agentRoute("admin", async (c, { stub }) => {
  const body = (await c.req.json()) as {
    id?: string;
    intervalSeconds?: number;
    cron?: string;
    cronExpr?: string;
    timeZone?: string;
    runAt?: string | number;
    enabled?: boolean;
    prompt: string;
  };
  return c.json(await stub.createSchedule(body), 201);
}, { allowAdmin: true }));

app.get("/v2/agents/:idOrKey/schedules", agentRoute("read", async (c, { stub }) => c.json(await stub.listSchedules())));

app.delete("/v2/agents/:idOrKey/schedules/:scheduleId", agentRoute("admin", async (c, { stub }) =>
  c.json(await stub.deleteSchedule(param(c, "scheduleId"))),
));

app.post("/v2/agents/:idOrKey/workflows", agentRoute("run", async (c, { auth, stub }) => {
  const body = (await c.req.json()) as {
    code: string;
    idempotencyKey?: string;
    wait?: boolean;
    name?: string;
    description?: string | null;
    phases?: Array<{ id?: string; name: string; description?: string | null }>;
    budgetUsd?: number | null;
    spendLimitUsd?: number | null;
    timeoutSeconds?: number;
    maxChildren?: number;
    pauseOnBudget?: boolean;
    actor?: string;
    notify?: { webhook: string } | null;
  };
  if (body.actor !== undefined) {
    if (auth.kind !== "tenant") {
      throw new ApiError(403, "forbidden", "A tenant credential is required to set the workflow actor");
    }
    if (typeof body.actor !== "string" || !body.actor.trim() || body.actor.length > 200) {
      throw new ApiError(400, "invalid_request", "`actor` must be a non-empty string of at most 200 characters");
    }
  }
  // `runnerAuth` is the caller's, never the body's (wf.run({ definition }) credential check, swarm/workflow-step.ts).
  const out = await stub.runWorkflow({ ...body, runnerAuth: workflowRunnerAuth(auth) });
  // `wait: false` answers `202` with the `running` / `parked` / `idle` record; read it with GET .../workflows/:workflowId.
  const statusCode =
    out.status === "running" || out.status === "idle" || out.status === "parked"
      ? 202
      : out.status === "completed" || out.status === "stopped"
        ? 200
        : 422;
  return c.json(out, statusCode);
}));

app.get("/v2/agents/:idOrKey/workflows", agentRoute("read", async (c, { stub }) => {
  const limitRaw = c.req.query("limit");
  const statusRaw = c.req.query("status");
  const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
  const status =
    statusRaw === "running" || statusRaw === "idle" || statusRaw === "parked" || statusRaw === "completed" || statusRaw === "stopped" || statusRaw === "failed"
      ? statusRaw
      : undefined;
  return c.json(await stub.listWorkflows({ ...(Number.isFinite(limit) ? { limit } : {}), ...(status ? { status } : {}) }));
}));

app.get("/v2/agents/:idOrKey/workflows/:workflowId", agentRoute("read", async (c, { stub }) =>
  c.json(await stub.getWorkflow(param(c, "workflowId"))),
));

app.post("/v2/agents/:idOrKey/workflows/:workflowId/cancel", agentRoute("run", async (c, { stub }) =>
  c.json(await stub.cancelWorkflow(param(c, "workflowId"))),
));

app.post("/v2/agents/:idOrKey/workflows/:workflowId/resume", agentRoute("run", async (c, { auth, stub }) => {
  const body = (await c.req.json().catch(() => ({}))) as { budgetUsd?: number | null };
  // A caller who must start a workflow with a budget may raise it, not remove it.
  if (body.budgetUsd === null && workflowBudgetRequired(auth)) {
    throw new ApiError(400, "budget_required", "`budgetUsd: null` removes the budget; this key may only raise it (a number greater than the spend so far)");
  }
  return c.json(await stub.resumeWorkflow(param(c, "workflowId"), body));
}));

// `/v2/workflows`: a workflow on an auto-managed host agent, its handle, events, cancel and validation (workflow-routes.ts).
registerWorkflowRoutes(app, {
  tenantRoute,
  agentStub: async (c, agentKey, operation) => (await getAgentTarget(c.env, c.req.raw, agentKey, operation)).stub,
  upsertAgent: async (c, key, input) => {
    const creds = await parseRequestCredentials(c.env, c.req.raw);
    return (await upsertKeyedAgent(c.env, c.executionCtx, creds, key, input)).body;
  },
});

app.post("/v2/agents/:idOrKey/dream", agentRoute("run", async (c, { stub }) => c.json(await stub.triggerDream())));

// ---- 4. Stateless Runs, Decisions, Voice (on AgentDO), Channels, Media & Webhooks ----

app.post("/v2/runs", tenantRoute("agent:run", async (c, auth) => {
  const body = (await c.req.json()) as StatelessRunInput;
  const rawAdmission = (body as { admission?: unknown }).admission;
  if (rawAdmission === "queue") {
    throw new ApiError(
      400,
      "invalid_request",
      'Stateless runs (POST /v2/runs) do not support admission: "queue"; use an agent run (POST /v2/agents/:idOrKey/runs) or omit admission',
    );
  }
  if (rawAdmission !== undefined && rawAdmission !== "reject") {
    throw new ApiError(400, "invalid_request", '`admission` on stateless runs must be "reject"');
  }
  if ((body as { notify?: unknown }).notify !== undefined && (body as { notify?: unknown }).notify !== null) {
    throw new ApiError(400, "invalid_request", "`notify` applies to agent runs (POST /v2/agents/:idOrKey/runs) and swarms; a stateless run answers in its response");
  }
  if ((body as { browserCredentials?: unknown }).browserCredentials !== undefined) {
    throw new ApiError(400, "invalid_request", "`browserCredentials` apply to an agent's browser sessions (POST /v2/agents/:id/runs); a stateless run has none");
  }
  if (body.language !== undefined) {
    body.language = languageInput(body.language);
  }
  // Same gate as an agent run: tenant rate limit and a busy slot for the run's duration. Balance and BYOK
  // resolution happen inside executeStatelessRun.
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
}));

app.post("/v2/runs/text", tenantRoute("agent:run", async (c, auth) => {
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
    await tenant.claimTextRun(key);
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
}));

app.post("/v2/decisions", tenantRoute("agent:run", async (c, auth) => {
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
}));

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

app.post("/v2/channels", tenantRoute("*", { allowAdmin: true }, async (c, auth) => {
  const body = (await c.req.json()) as ChannelCreateBody;
  if (body.id !== undefined && auth.kind !== "admin") {
    throw new ApiError(403, "forbidden", "Only an admin can specify a channel ID");
  }
  return c.json(await createChannelRecord(c.env, auth.tenantId, body, c.req.raw), 201);
}));

app.get("/v2/channels", tenantRoute("*", { allowAdmin: true }, async (c, auth) =>
  c.json({ channels: await listChannelRecords(c.env, auth.tenantId, c.req.raw), emailDomain: channelEmailDomain(c.env) }),
));

app.get("/v2/channels/:id", tenantRoute("*", { allowAdmin: true }, async (c, auth) =>
  c.json(await getChannelRecord(c.env, auth.tenantId, param(c, "id"), c.req.raw)),
));

app.patch("/v2/channels/:id", tenantRoute("*", { allowAdmin: true }, async (c, auth) => {
  const body = (await c.req.json()) as ChannelCreateBody & { status?: "active" | "disabled" };
  return c.json(await updateChannelRecord(c.env, auth.tenantId, param(c, "id"), body, c.req.raw));
}));

app.delete("/v2/channels/:id", tenantRoute("*", { allowAdmin: true }, async (c, auth) => {
  const result = await deleteChannelRecord(c.env, auth.tenantId, param(c, "id"));
  if (!result.deleted) throw new ApiError(404, "not_found", "Channel not found");
  return c.json(result);
}));

app.post("/v2/channels/:id/pair", tenantRoute("*", { allowAdmin: true }, async (c, auth) =>
  c.json(await pairChannel(c.env, auth.tenantId, param(c, "id")), 201),
));

app.get("/v2/channels/:id/events", tenantRoute("*", { allowAdmin: true }, async (c, auth) => {
  const limit = Number(c.req.query("limit") ?? "100");
  const before = c.req.query("before");
  return c.json(await channelEvents(c.env, auth.tenantId, param(c, "id"), {
    limit: Number.isFinite(limit) ? limit : 100,
    ...(before && /^\d+$/.test(before) ? { before: Number(before) } : {}),
  }));
}));

app.post("/v2/channels/:id/test", tenantRoute("*", { allowAdmin: true }, async (c, auth) => {
  const body = await readOptionalJson<{ text?: unknown }>(c);
  return c.json(await testChannel(c.env, auth.tenantId, param(c, "id"), body.text));
}));

const MAX_CHANNEL_WEBHOOK_BYTES = 1024 * 1024; // 1 MiB

async function readBoundedRequestText(request: Request, maxBytes: number): Promise<string> {
  try {
    const bytes = await readStreamBounded(request.body, request.headers.get("content-length"), maxBytes);
    return new TextDecoder().decode(bytes);
  } catch (err) {
    if (err instanceof StreamTooLargeError) {
      throw new ApiError(413, "payload_too_large", `Request body exceeds ${maxBytes} bytes`);
    }
    throw err;
  }
}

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

for (const [method, path, handler] of [
  ["POST", "/v2/transcriptions", handleTranscriptionRequest],
  ["POST", "/v2/speech", handleSpeechRequest],
  ["GET", "/v2/voices/search", handleVoiceSearchRequest],
  ["POST", "/v2/moderations/images", handleImageModerationRequest],
  ["POST", "/v2/images", handleImageGenerateRequest],
  ["POST", "/v2/media", handleMediaUploadRequest],
] as const) {
  app.on(method, path, tenantRoute((c, auth) => handler(c.env, auth.tenantId, c.req.raw)));
}

app.delete("/v2/media/:id", tenantRoute((c, auth) => handleMediaDeleteRequest(c.env, auth.tenantId, param(c, "id"))));

app.post("/v2/images/render", tenantRoute(async (c, auth) => {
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
}));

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
      if (auth.kind === "agent" || auth.kind === "repo" || !hasScope(auth, MEDIA_READ_SCOPES)) {
        if (!hasSignedParams) {
          throw new ApiError(
            403,
            "forbidden",
            auth.kind === "agent"
              ? "Agent-scoped tokens require a signed URL to read media"
              : auth.kind === "repo"
                ? "Repository-scoped tokens cannot access media endpoints"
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

// The task notification secret (lib/task-notify.ts): signs every `notify: { webhook }` delivery of this account. The
// account's own key or an admin's (scope `admin`): never an OAuth session, a team member's key or a narrower scoped key,
// so never a local agent's MCP session.
app.get("/v2/webhooks/notify-secret", tenantRoute("admin", { disallowOAuth: true }, async (c, auth) =>
  c.json(await getTenantStub(c.env, auth.tenantId).revealTaskNotifySecret()),
));
app.post("/v2/webhooks/notify-secret/rotate", tenantRoute("admin", { disallowOAuth: true }, async (c, auth) =>
  c.json(await getTenantStub(c.env, auth.tenantId).rotateTaskNotifySecret()),
));

// Kill switch (task-control.ts): cancel every running swarm and abort every running or queued run of this account.
app.post("/v2/cancel-all", tenantRoute("agent:run", async (c, auth) => {
  const body = await c.req.json().catch(() => null) as { confirm?: unknown; cursor?: unknown } | null;
  if (body?.confirm !== true) {
    throw new ApiError(400, "confirmation_required", "Send {\"confirm\": true} to cancel every running swarm and abort every running or queued run of this account");
  }
  return c.json(await cancelAllTasks(c.env, auth.tenantId, typeof body.cursor === "string" && body.cursor ? { cursor: body.cursor } : {}));
}));

app.post("/v2/webhooks", tenantRoute(async (c, auth) => {
  const body = (await c.req.json()) as {
    url: string;
    events?: unknown;
    secret?: string;
  };
  assertSafeWebhookUrl(body.url, c.env);
  body.events = parseWebhookEvents(body.events);
  // An identical create (same URL and events) returns the existing endpoint with 200 instead of adding one: a retry
  // after a lost 201 must not double every delivery. A Durable Object still on older code sends no `created`.
  const { created, ...hook } = await createWebhookRecord(c.env, auth.tenantId, body);
  return c.json(hook, created === false ? 200 : 201);
}));

app.get("/v2/webhooks", tenantRoute(async (c, auth) =>
  c.json({ webhooks: await listWebhookRecords(c.env, auth.tenantId) }),
));

app.patch("/v2/webhooks/:id", tenantRoute(async (c, auth) => {
  const body = await c.req.json().catch(() => null);
  return c.json(await updateWebhookRecord(c.env, auth.tenantId, param(c, "id"), body));
}));

app.post("/v2/webhooks/:id/test", tenantRoute(async (c, auth) =>
  c.json({ delivery: await sendWebhookTest(c.env, auth.tenantId, param(c, "id")) }),
));

app.delete("/v2/webhooks/:id", tenantRoute(async (c, auth) => {
  const deleted = await deleteWebhookRecord(c.env, auth.tenantId, param(c, "id"));
  if (!deleted) {
    throw new ApiError(404, "not_found", "Webhook not found");
  }
  return c.json({ deleted: true });
}));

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

function signupCreditOutcome(v1Excluded: boolean, credits: { initialStarterCreditUsd?: number }): SignupCreditOutcome {
  if (v1Excluded) return "v1_excluded";
  return (credits.initialStarterCreditUsd ?? 0) > 0 ? "starter_credit" : "no_starter_credit";
}

async function ensureTenantConsoleKey(
  env: Env,
  tenantId: string,
  displayName: string,
  existingSealedKey: string | null,
  credits: { initialStarterCreditUsd?: number; initialInfraCreditUsd?: number } = {},
): Promise<{ apiKey: string; sealedConsoleKey: string; rotated: boolean }> {
  if (!tenantId) throw apiError("missing_tenant", "Missing tenant identifier");
  const tenantStub = getTenantStub(env, tenantId);
  if (existingSealedKey) {
    const apiKey = await openSecret(existingSealedKey, vaultKeys(env));
    if (await tenantStub.verifyApiKey(await sha256Hex(apiKey))) {
      return { apiKey, sealedConsoleKey: existingSealedKey, rotated: false };
    }
  }
  const owner = getTenantStub(env, `__console_session_key__:${tenantId}`);
  const sealedConsoleKey = await owner.ensureConsoleSessionKey(tenantId, displayName, credits);
  return { apiKey: await openSecret(sealedConsoleKey, vaultKeys(env)), sealedConsoleKey, rotated: existingSealedKey !== null };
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
  const winner = await openSecret(savedKey, vaultKeys(env));
  return await getTenantStub(env, tenantId).verifyApiKey(await sha256Hex(winner)) ? winner : key.apiKey;
}

function extractSignupSource(body: { signupSource?: unknown; ref?: unknown; from?: unknown }) {
  const rawSource =
    body.signupSource && typeof body.signupSource === "object" && !Array.isArray(body.signupSource)
      ? (body.signupSource as { ref?: unknown; from?: unknown; referrer?: unknown })
      : body.ref !== undefined || body.from !== undefined
        ? { ref: body.ref, from: body.from }
        : null;
  return rawSource ? normalizeSignupSource(rawSource) : null;
}

export type AccountEmailRouteHelpers = {
  adminRoute: typeof adminRoute;
  readOptionalJson: typeof readOptionalJson;
  consoleAuthContext: typeof consoleAuthContext;
  normalizeConsoleEmail: typeof normalizeConsoleEmail;
  ensureTenantConsoleKey: typeof ensureTenantConsoleKey;
  finishTeamSignIn: typeof finishTeamSignIn;
};
registerAccountEmailRoutes(app, { adminRoute, readOptionalJson, consoleAuthContext, normalizeConsoleEmail, ensureTenantConsoleKey, finishTeamSignIn });

app.post("/v2/admin/console/auth-config", adminRoute(async (c) => {
  return c.json({
    signupMode: signupMode(c.env),
    passwordReset: emailConfigured(c.env),
    turnstileSiteKey: c.env.TURNSTILE_SITE_KEY && c.env.TURNSTILE_SECRET ? c.env.TURNSTILE_SITE_KEY : null,
  });
}));

app.post("/v2/admin/console/session", adminRoute(async c =>
  c.json(await consoleTeamSession(c.env, await readOptionalJson(c)))));

app.post("/v2/admin/console/teams", adminRoute(async c => {
  if (!teamsEnabled(c.env)) return c.notFound();
  return c.json(await listConsoleTeams(c.env, await readOptionalJson(c)));
}));

app.post("/v2/admin/console/invite-status", adminRoute(async c => {
  if (!teamsEnabled(c.env)) return c.notFound();
  return c.json(await consoleInviteStatus(c.env, await readOptionalJson(c)));
}));

app.post("/v2/admin/console/invite-accept", adminRoute(async c => {
  if (!teamsEnabled(c.env)) return c.notFound();
  const { accountId, token, issuedAt } = await readOptionalJson(c);
  if (typeof accountId !== "string" || !accountId) throw apiError("unauthorized", "Sign in to accept an invite");
  if (typeof token !== "string") throw apiError("team_invite_not_found", "Invite not found");
  await assertSessionCurrent(c.env, accountId, issuedAt);
  return c.json(await acceptTeamInvite(c.env, token, accountId, "session"));
}));

type SignInAccount = { id: string; name: string | null; email: string | null; login: string | null };

async function finishTeamSignIn(c: Context<{ Bindings: Env }>, account: SignInAccount, input: {
  provider: "google" | "github" | "password"; email: string | null; oauthMigrationKeys?: () => Promise<string[]>;
  teamInvite?: string; inviteCode?: unknown; authContext?: Parameters<typeof consoleAuthContext>[0];
  signupSource?: ReturnType<typeof extractSignupSource>;
  freebuffClickId?: string | null;
}) {
  const env = c.env;
  let inviteError: string | undefined;
  if (input.teamInvite) {
    try {
      return await acceptTeamInvite(env, input.teamInvite, account.id, input.provider);
    } catch (error) {
      const code = extractApiError(error)?.code;
      if (!isTeamInviteError(code)) throw error;
      inviteError = code;
    }
  }
  let session = await memberSession(env, account.id);
  if (!session) {
    const email = normalizeConsoleEmail(input.email);
    if (!email) throw apiError("verified_email_required", "A verified email is required to create a team");
    if (input.provider === "password" && signupMode(env) === "oauth_only") throw apiError("oauth_signup_required", "Use a provider to create a team");
    await assertSignupEmailAllowed(env, email);
    await enforceAuthRateLimit(env, { kind: "signup", ...consoleAuthContext(input.authContext) });
    const dir = getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME);
    const pending = await teamRpc(() => dir.reservePersonalTeam(account.id, randomId("tnt", 8), email));
    if (pending) {
      if (signupMode(env) === "invite") await consumeSignupInvite(env, input.inviteCode, `personal:${pending.id}`);
      let matches: V1Match[] = [];
      if (v1MigrationEnabled(env)) {
        try {
          const index = await loadV1ExportIndex(env);
          const keys = input.oauthMigrationKeys ? await input.oauthMigrationKeys() : [`email:${email}`];
          if (index) matches = matchV1Tenants(index, keys);
        } catch {
          throw apiError("v1_migration_unavailable", "Account setup is temporarily unavailable. Retry sign-in shortly.");
        }
      }
      const grant = !pending.first && !v1MatchesExcluded(matches);
      const starter = grant && !pending.otherEmail && await env.SIGNUP_GUARD_DO!.getByName("signup-starter-grants")
        .claimTenantIdentities([await sha256Hex(email)], pending.id) === pending.id;
      const name = account.name || account.login || email;
      const tenant = getTenantStub(env, pending.id);
      if (input.signupSource) await recordSignupSourceOnce(env, pending.id, input.signupSource);
      await teamRpc(() => tenant.initPersonalTeam({ tenantId: pending.id, name,
        initialInfraCreditUsd: grant ? SELF_SERVE_INFRA_CREDIT_USD : 0, initialStarterCreditUsd: starter ? SELF_SERVE_STARTER_CREDIT_USD : 0 }));
      await tenant.configureAbuseIdentity({ kind: "self_serve", email, verified: input.provider !== "password", provider: input.provider });
      try {
        const created = await teamRpc(() => dir.commitPersonalTeam(account.id, pending.id));
        if (created) recordAccountSignedUp(env, { tenantId: pending.id, provider: input.provider === "password" ? "email" : input.provider,
          credit: signupCreditOutcome(v1MatchesExcluded(matches), { initialStarterCreditUsd: Number(starter) }), ref: input.signupSource?.ref });
      } catch (error) {
        logEvent("personal_team_commit_pending", { tenantId: pending.id, accountId: account.id });
        throw error;
      }
      await recordOpsTenantRegistration(env, { tenantId: pending.id, name, email, login: account.login, kind: "self_serve",
        signIn: input.provider === "password" ? "email" : input.provider, ...(input.signupSource && { signupSource: input.signupSource }),
        ...(input.freebuffClickId && { freebuffClickId: input.freebuffClickId }) });
      if (input.provider !== "password" && matches.length) {
        try {
          await claimV1Migrations(env, { v2Tenant: pending.id, matches, fetchSelf: selfFetcher(c) });
        } catch {
          logEvent("v1_migration_failed", { tenantId: pending.id });
        }
      }
    }
    session = await memberSession(env, account.id);
  }
  if (!session) throw apiError("unauthorized", "No active team");
  return { ...session, ...(inviteError && { inviteError }) };
}

app.post("/v2/admin/console/oauth-login", adminRoute(async (c) => {
  const body = await readOptionalJson<{
    provider?: unknown;
    emailVerified?: unknown;
    emailVerificationUnavailable?: unknown;
    verifiedEmails?: unknown;
    authContext?: { ip?: unknown; asn?: unknown; hostname?: unknown };
    turnstileToken?: unknown;
    inviteCode?: unknown;
    teamInvite?: unknown;
    externalId?: unknown;
    email?: unknown;
    login?: unknown;
    name?: unknown;
    signupSource?: unknown;
    ref?: unknown;
    from?: unknown;
    freebuffClickId?: unknown;
    proof?: unknown;
  }>(c);
  const provider = body.provider === "github" || body.provider === "google" ? body.provider : null;
  if (provider) {
    // Security review R2: the identity comes from the provider's proof, never from the body alone (console-oauth-proof.ts).
    const proven = await verifyConsoleOAuthProof(c.env, provider, body.proof);
    if (proven) {
      const claimed = typeof body.externalId === "string" ? body.externalId.trim() : "";
      if (claimed && claimed !== proven.externalId) {
        throw new ApiError(403, "provider_proof_invalid", "The sign-in provider did not confirm this identity. Sign in again.");
      }
      Object.assign(body, {
        externalId: proven.externalId, email: proven.email, emailVerified: proven.emailVerified, verifiedEmails: proven.verifiedEmails,
        emailVerificationUnavailable: proven.emailVerificationUnavailable, login: proven.login, name: proven.name,
      });
    } else {
      logEvent("console_oauth_login_unproven", { provider });
    }
  }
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
  const signupSource = extractSignupSource(body);
  // The ingress sends one only from a hosted `run.camelai.com` deployment and an allowed country. Validated where it is
  // stored (freebuff-conversions.ts, loaded only then); also refuse non-run.camelai.com hosts here in depth.
  const freebuffHost = typeof body.authContext?.hostname === "string" ? body.authContext.hostname.trim().toLowerCase() : "";
  const freebuffClick = typeof body.freebuffClickId === "string" && (!freebuffHost || freebuffHost === "run.camelai.com")
    ? body.freebuffClickId
    : null;

  const providerIdentity = `${provider}:${externalId}`;
  const identityKeys = [providerIdentity];
  if (email) identityKeys.push(`oauth_email:${email}`);
  // A legacy alias can be migrated only with matching provider-verified email.
  if (provider === "github" && login) identityKeys.push(`github_login:${login.toLowerCase()}`);
  if (email) identityKeys.push(`email:${email}`);
  const unclaimedGithubLogin = provider === "github" && login ? login.toLowerCase() : null;

  const accountsStub = getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME);
  const byProvider = await accountsStub.lookupConsoleAccount({ identityKeys: [providerIdentity] });
  if (!byProvider && body.emailVerificationUnavailable === true) {
    throw new ApiError(503, "provider_verification_unavailable", "GitHub email verification is temporarily unavailable. New and legacy accounts require verified email. Please retry sign-in shortly.");
  }
  const existing = byProvider ?? await accountsStub.lookupConsoleAccount({ identityKeys, email, verifiedEmails, unclaimedGithubLogin, rejectPasswordLink: true });
  const enabled = teamsEnabled(c.env);
  const teamInvite = teamInviteToken(c.env, body.teamInvite);
  if (!existing) {
    try {
      if (!email || body.emailVerified !== true) {
        throw new ApiError(403, "verified_email_required", "Sign up with a GitHub or Google account with a verified primary email address.");
      }
      const context = consoleAuthContext(body.authContext);
      // No Turnstile here: GitHub and Google run their own bot checks when the account is created, and this path
      // already requires the provider's verified email. Turnstile guards the email and password forms only.
      await enforceAuthRateLimit(c.env, { kind: "signup", ...context });
      await assertSignupEmailAllowed(c.env, email);
      if (!teamInvite && signupMode(c.env) === "invite") await consumeSignupInvite(c.env, body.inviteCode, `oauth:${email}`);
    } catch (error) {
      recordSignupRefused(c.env, provider, error);
      throw error;
    }
  }
  const saveIdentityKeys = [providerIdentity, ...(email ? [`oauth_email:${email}`, `email:${email}`] : [])];
  if (existing && !byProvider && existing.email) saveIdentityKeys.push(`email:${normalizeConsoleEmail(existing.email)!}`);
  if (teamInvite && !existing) {
    return c.json(await invitedSignup(c.env, teamInvite, { tenantId: "", identityKeys: saveIdentityKeys,
      email, login, name, verifiedEmails, unclaimedGithubLogin, rejectPasswordLink: true }, provider));
  }
  // v1 accounts this verified sign-in proves (docs/V1_MIGRATION.md). Read before creating a tenant: a sign-in that
  // matches an excluded v1 account gets no starter grant. A new tenant is not created without that answer.
  let v1Matches: V1Match[] = [];
  const oauthMigrationKeys = () => v1IdentityKeys({ provider, externalId, verifiedEmails });
  if (v1MigrationEnabled(c.env) && (!enabled || !existing || existing.tenantId)) {
    try {
      const index = await loadV1ExportIndex(c.env);
      if (index) v1Matches = matchV1Tenants(index, await oauthMigrationKeys());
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
  const signupCredits = grantSignupCredit ? await selfServeSignupCredits(c.env, email!, tenantId) : {};
  if (enabled && !existing) {
    await teamRpc(() => getTenantStub(c.env, tenantId).initPersonalTeam({ tenantId, name: displayName, ...signupCredits }));
  }
  const consoleKey = enabled ? null : await ensureTenantConsoleKey(
    c.env,
    tenantId,
    displayName,
    existing?.sealedConsoleKey ?? null,
    signupCredits,
  );
  const accountInput: ConsoleAccountInput = {
    accountId: existing?.id,
    tenantId,
    identityKeys: saveIdentityKeys,
    verifiedEmails: body.emailVerificationUnavailable === true ? undefined : verifiedEmails,
    email,
    login,
    name,
    sealedConsoleKey: consoleKey?.sealedConsoleKey,
    replaceConsoleKey: consoleKey?.rotated,
    previousSealedConsoleKey: existing?.sealedConsoleKey,
    unclaimedGithubLogin,
    rejectPasswordLink: true,
  };
  const updateAbuse = !existing || (email && body.emailVerified === true);
  const abuseIdentity = { kind: "self_serve", email, verified: body.emailVerified === true, provider, existingOnly: Boolean(existing) } as const;
  if (!enabled && tenantId && updateAbuse) await getTenantStub(c.env, tenantId).configureAbuseIdentity(abuseIdentity);
  const saved = enabled ? await teamRpc(() => accountsStub.saveTeamSignIn(accountInput)) : await accountsStub.saveConsoleAccount(accountInput);
  if (enabled && saved.tenantId && updateAbuse) await getTenantStub(c.env, saved.tenantId).configureAbuseIdentity(abuseIdentity);
  const teamSession = enabled ? await finishTeamSignIn(c, saved, { provider, email, oauthMigrationKeys, teamInvite, signupSource,
    freebuffClickId: existing ? null : freebuffClick, inviteCode: body.inviteCode, authContext: body.authContext }) : null;
  let resolvedApiKey: string;
  if (teamSession) {
    resolvedApiKey = teamSession.apiKey;
  } else if (saved.tenantId === tenantId && consoleKey) {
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
  if (saved.tenantId) await recordOpsTenantRegistration(c.env, {
    tenantId: saved.tenantId,
    name: saved.name ?? displayName,
    // A sign-in must not reclassify an operator-created account as self-serve.
    ...(!existing ? { kind: "self_serve" as const } : {}),
    signIn: provider,
    email: saved.email ?? email,
    login: saved.login,
    ...(saved.created && signupSource ? { signupSource } : {}),
    ...(!existing && saved.created && freebuffClick ? { freebuffClickId: freebuffClick } : {}),
  });
  if (!existing && saved.created) {
    recordAccountSignedUp(c.env, {
      tenantId: saved.tenantId, provider, credit: signupCreditOutcome(v1Excluded, signupCredits), ref: signupSource?.ref,
    });
  }
  let v1Migration: V1ClaimOutcome[] = [];
  if (saved.tenantId && v1Matches.length) {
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
    ...teamSession,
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
}));

app.post("/v2/admin/console/password-signup", adminRoute(async (c) => {
  // Every refusal before the tenant is claimed is a `signup_refused` point (funnel-analytics.ts).
  const stage = { claimed: false };
  try {
    return await passwordSignup(c, stage);
  } catch (error) {
    if (!stage.claimed) recordSignupRefused(c.env, "email", error);
    throw error;
  }
}));

async function passwordSignup(c: Context<{ Bindings: Env }>, stage: { claimed: boolean }): Promise<Response> {
  if (signupMode(c.env) === "oauth_only") {
    throw new ApiError(403, "oauth_signup_required", "Create your account with GitHub or Google. Existing accounts can still sign in with email and password.");
  }
  const body = await readOptionalJson<{
    email?: unknown;
    authContext?: { ip?: unknown; asn?: unknown; hostname?: unknown };
    turnstileToken?: unknown;
    inviteCode?: unknown;
    teamInvite?: unknown;
    password?: unknown;
    name?: unknown;
    signupSource?: unknown;
    ref?: unknown;
    from?: unknown;
    freebuffClickId?: unknown;
  }>(c);
  const email = normalizeConsoleEmail(body.email);
  if (!email) {
    throw new ApiError(400, "invalid_email", "Enter a valid email address");
  }
  await assertSignupEmailAllowed(c.env, email);
  const context = consoleAuthContext(body.authContext);
  await verifyTurnstile(c.env, { ...context, token: body.turnstileToken, action: "signup" });
  await enforceAuthRateLimit(c.env, { kind: "signup", ...context });
  const password = typeof body.password === "string" ? body.password : "";
  if (password.length < 8 || password.length > 256) {
    throw new ApiError(400, "invalid_password", "Password must be between 8 and 256 characters");
  }
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 120) : null;
  const signupSource = extractSignupSource(body);
  const freebuffHost = typeof body.authContext?.hostname === "string" ? body.authContext.hostname.trim().toLowerCase() : "";
  const freebuffClick = typeof body.freebuffClickId === "string" && (!freebuffHost || freebuffHost === "run.camelai.com")
    ? body.freebuffClickId
    : null;

  const accountsStub = getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME);
  const existing = await accountsStub.lookupConsoleAccount({ identityKeys: [`email:${email}`], email });
  if (existing) {
    throw new ApiError(409, "email_exists", "An account with this email already exists");
  }

  const teamInvite = teamInviteToken(c.env, body.teamInvite);
  if (teamInvite) {
    if (!emailConfigured(c.env)) {
      throw apiError("team_invite_email_signup_unavailable", "Email verification is unavailable. Use Google or GitHub to join this team.");
    }
    const { hash, salt } = await hashPassword(password);
    const result = await invitedSignup(c.env, teamInvite, { tenantId: "", identityKeys: [`email:${email}`], email,
      login: email, name, passwordHash: hash, passwordSalt: salt }, "password");
    stage.claimed = true;
    if (result.pendingVerification) {
      queueSignupVerification(c.executionCtx, c.env, context.hostname || new URL(c.req.url).hostname, result.signupAccountId, email);
    }
    return c.json(result, 201);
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
  stage.claimed = true;
  if (signupSource) {
    // Recorded before the account exists: a failure fails this sign-up before anything is committed, and the
    // console's retry redoes the whole thing. Nothing here is swallowed.
    await recordSignupSourceOnce(c.env, tenantId, signupSource);
  }
  const signupCredits = v1Excluded ? {} : await selfServeSignupCredits(c.env, email, tenantId);
  const enabled = teamsEnabled(c.env);
  if (enabled) await teamRpc(() => getTenantStub(c.env, tenantId).initPersonalTeam({ tenantId, name: name || email, ...signupCredits }));
  const consoleKey = enabled ? null : await ensureTenantConsoleKey(c.env, tenantId, name || email, null, signupCredits);
  await getTenantStub(c.env, tenantId).configureAbuseIdentity({ kind: "self_serve", email, verified: false, provider: "password" });
  const accountInput: ConsoleAccountInput = {
    tenantId,
    identityKeys: [`email:${email}`],
    email,
    login: email,
    name,
    passwordHash: hash,
    passwordSalt: salt,
    sealedConsoleKey: consoleKey?.sealedConsoleKey,
    requireNewEmail: true,
  };
  const saved = enabled ? await teamRpc(() => accountsStub.saveTeamSignIn(accountInput)) : await accountsStub.saveConsoleAccount(accountInput);
  queueSignupVerification(c.executionCtx, c.env, context.hostname || new URL(c.req.url).hostname, saved.id, email);
  await recordOpsTenantRegistration(c.env, {
    tenantId: saved.tenantId,
    name: saved.name ?? email,
    kind: "self_serve",
    signIn: "email",
    email: saved.email,
    login: saved.login,
    ...(signupSource ? { signupSource } : {}),
    // Counted once the address is verified (freebuff-conversions.ts): Freebuff's signup_completed is a verified account.
    ...(freebuffClick ? { freebuffClickId: freebuffClick, freebuffAwaitAccountId: saved.id } : {}),
  });
  recordAccountSignedUp(c.env, {
    tenantId: saved.tenantId, provider: "email", credit: signupCreditOutcome(v1Excluded, signupCredits), ref: signupSource?.ref,
  });
  return c.json(
    {
      ...(consoleKey ? { tenantId: saved.tenantId, apiKey: consoleKey.apiKey } : await finishTeamSignIn(c, saved, { provider: "password", email, authContext: body.authContext })),
      email: saved.email,
      login: saved.login,
      name: saved.name,
      created: true,
      // For ingress's signup cookie: its verification link verifies in this browser without the password.
      signupAccountId: saved.id,
    },
    201,
  );
}

app.post("/v2/admin/console/password-login", adminRoute(async (c) => {
  const body = await readOptionalJson<{ email?: unknown; password?: unknown; authContext?: { ip?: unknown; asn?: unknown; hostname?: unknown }; turnstileToken?: unknown; teamInvite?: unknown; inviteCode?: unknown }>(c);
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

  if (teamsEnabled(c.env)) {
    const profile = { email: existing.email, login: existing.login ?? existing.email, name: existing.name };
    const token = await teamRpc(() => accountsStub.pendingPasswordInviteToken(existing.id));
    if (token) {
      try {
        const result = await acceptPendingInviteOnVerified(c.env, existing.id);
        if (result.status === "joined") return c.json({ ...result.session, joinedTeamId: result.tenantId, ...profile });
        if (result.status === "unverified") throw apiError("team_invite_email_unverified", "Verify the invited email address to join");
      } catch (error) {
        const failure = extractApiError(error);
        if (!failure || !isTeamInviteError(failure.code)) throw error;
        const { code, message, status } = failure;
        // The password was right: this browser gets the signup cookie, so the verification link joins here in one click.
        const signupAccountId = code === "team_invite_email_unverified" ? existing.id : undefined;
        return Response.json({ error: { code, message }, next: inviteErrorPath(token, code), ...(signupAccountId && { signupAccountId }) },
          { status, headers: { "Cache-Control": "no-store" } });
      }
    }
    const session = await finishTeamSignIn(c, existing, { provider: "password", email, authContext: body.authContext,
      inviteCode: body.inviteCode, teamInvite: teamInviteToken(c.env, body.teamInvite) });
    return c.json({ ...session, ...profile });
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
}));

app.post("/v2/admin/console/link", adminRoute(async (c) => {
  const body = await readOptionalJson<{
    tenantId?: unknown;
    email?: unknown;
    githubLogin?: unknown;
    githubId?: unknown;
    googleSub?: unknown;
    name?: unknown;
  }>(c);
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

  const consoleKey = teamsEnabled(c.env) ? null : await ensureTenantConsoleKey(c.env, tenantId, name || targetProfile.name, null);
  const linked = await getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME).linkConsoleAccountToTenant({
    tenantId,
    identityKeys,
    email,
    login: githubLogin ?? email,
    name: name ?? targetProfile.name,
    sealedConsoleKey: consoleKey?.sealedConsoleKey,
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
}));

// ---- v1 account migration (worker/src/v1-migration.ts, docs/V1_MIGRATION.md) ----

function selfFetcher(c: { env: Env; executionCtx: Parameters<typeof app.fetch>[2] }) {
  return (request: Request) => Promise.resolve(app.fetch(request, c.env, c.executionCtx));
}

// "Link a previous camelRun account": the console proves another provider identity while signed in; the same claim
// runs into the signed-in tenant. Only stable provider ids and provider-verified emails match, never a username.
app.post("/v2/admin/console/v1-link", adminRoute(async (c) => {
  if (!v1MigrationEnabled(c.env)) throw new ApiError(409, "v1_migration_off", "Linking previous camelRun accounts is not enabled on this deployment.");
  const body = await readOptionalJson<{ tenantId?: unknown; accountId?: unknown; apiKeyHash?: unknown; provider?: unknown; externalId?: unknown; verifiedEmails?: unknown }>(c);
  const tenantId = typeof body.tenantId === "string" ? body.tenantId.trim() : "";
  const provider = body.provider === "github" || body.provider === "google" ? body.provider : null;
  const externalId = typeof body.externalId === "string" ? body.externalId.trim() : "";
  if (!tenantId || !provider || !externalId) throw new ApiError(400, "invalid_request", "`tenantId`, `provider` and `externalId` are required");
  // The signed-in cookie's key must still be that account's key on this team, as for an API call.
  const accountClaim = typeof body.accountId === "string" ? body.accountId : undefined;
  if (!await consoleKeyCurrent(c.env, { tenantId, accountId: accountClaim, apiKeyHash: typeof body.apiKeyHash === "string" ? body.apiKeyHash : undefined })) {
    throw apiError("unauthorized", "Sign in before linking a previous account");
  }
  if (teamsEnabled(c.env)) {
    const accountId = typeof body.accountId === "string" ? body.accountId : "";
    const member = accountId && await teamRpc(() => getTenantStub(c.env, CONSOLE_ACCOUNTS_DO_NAME).getMembership(tenantId, accountId));
    if (!member || member.role !== "admin") throw apiError("forbidden", "Only a team admin can link an account");
  }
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
}));

app.get("/v2/me/v1-migration", tenantRoute(async (c, auth) => {
  const notice = await getTenantStub(c.env, auth.tenantId).getV1MigrationNotice();
  return c.json({ notice: notice && !notice.dismissedAt && notice.entries.length ? notice : null }, 200, { "Cache-Control": "no-store" });
}));

app.post("/v2/me/v1-migration/dismiss", tenantRoute(async (c, auth) =>
  c.json({ dismissed: await getTenantStub(c.env, auth.tenantId).dismissV1MigrationNotice() }),
));

async function v1MigrationTarget(env: Env, keys: string[]): Promise<string | null> {
  if (!keys.length) return null;
  const account = await getTenantStub(env, CONSOLE_ACCOUNTS_DO_NAME).lookupConsoleAccount({ identityKeys: keys });
  return account?.tenantId ?? null;
}

// Dry run: what claiming this v1 account would migrate, and into which v2 tenant. Changes nothing.
app.get("/v2/admin/ops/v1-migration/:v1tenant", adminRoute(async (c) => {
  const v1Tenant = param(c, "v1tenant");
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
}));

// Runs the claim for a named v1 account: into `v2TenantId`, else the v2 account its provider identity already
// signs in to, else a new tenant linked to that identity (so the owner's first sign-in lands in it).
app.post("/v2/admin/ops/v1-migration/:v1tenant", adminRoute(async (c) => {
  const v1Tenant = param(c, "v1tenant");
  const body = await readOptionalJson<{ v2TenantId?: unknown }>(c);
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
}));

registerOpsRoutes(app);
registerCamelfsGcRoutes(app, adminRoute);
registerVaultResealRoute(app, adminRoute);

/**
 * A sub-app mounted at `prefix` (as `app.route` does: the prefix is stripped) whose module loads on its first request,
 * not when an isolate starts: the compatibility facades are a few hundred KiB that most isolates never use.
 */
function lazyRoute(prefix: string, load: () => Promise<{ fetch: Hono<{ Bindings: Env }>["fetch"] }>) {
  let sub: ReturnType<typeof load> | null = null;
  const handler = async (c: Context<{ Bindings: Env }>) => {
    sub ??= load().catch((err: unknown) => { sub = null; throw err; });
    const url = new URL(c.req.url);
    url.pathname = url.pathname.slice(prefix.length) || "/";
    return (await sub).fetch(new Request(url, c.req.raw), c.env, c.executionCtx);
  };
  app.all(prefix, handler);
  app.all(`${prefix}/*`, handler);
}

// Claude Managed Agents compatibility API: `new Anthropic({ baseURL: "<origin>/anthropic" })`.
lazyRoute("/anthropic", async () => (await import("./compat/anthropic/routes.ts")).createAnthropicCompatApp((request, env, ctx) => app.fetch(request, env, ctx), { upsertKeyedAgent }));
// OpenAI Agents API compatibility: `new OpenAI({ baseURL: "<origin>/openai/v1", apiKey: "<camelRun key>" })`.
lazyRoute("/openai/v1", async () => (await import("./compat/openai/routes.ts")).createOpenAICompatApp((request, env, ctx) => app.fetch(request, env, ctx), { upsertKeyedAgent }));
// `new_session` automations fire from TenantDO's alarm and create their session through the routes above.
registerCompatTimer("oai.automation", async (env, _exec, tenantId, id, dueAt) => (await import("./compat/openai/routes.ts")).fireOpenAIAutomation(env, tenantId, id, dueAt));
// ...each occurrence in its own Workflow (compat/openai/automation-workflow.ts), which creates the session through them.
registerAutomationInternalFetch((request, env, ctx) => app.fetch(request, env, ctx));
// Managed Agents scheduled deployments: each slot fires from TenantDO's alarm and runs in its own durable task
// (compat/anthropic/deployment-workflow.ts), which creates the session through the routes above.
registerCompatTimer("cma.deployment", (env, _exec, tenantId, id, dueAt) => fireAnthropicDeployment(env, tenantId, id, dueAt));
registerDeploymentInternalFetch((request, env, ctx) => app.fetch(request, env, ctx));
// ...and their lifecycle and run events are Managed Agents webhooks; the event's stable id keys the webhook event, so a
// retried step raises the same one.
onDeploymentEvent((env, e) => e.data.type === "deployment_run"
  ? cmaDeploymentRunWebhook(env, e.tenantId, e.type as DeploymentRunEventType, e.data.id, e.id)
  : cmaDeploymentWebhook(env, e.tenantId, e.type as DeploymentLifecycleType, e.data.id, e.id));

/** Registered Hono routes and whether each explicitly opted into repo-scoped tokens (for default-deny tests). */
export function registeredAppRoutes(): Array<{ method: string; path: string; allowRepoToken: boolean }> {
  return app.routes.map((r) => ({
    method: r.method,
    path: r.path,
    allowRepoToken: repoTokenAllowedHandlers.has(r.handler),
  }));
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    warnAbuseConfiguration(env);
    const pathname = new URL(request.url).pathname;
    if (pathname === SCAN_LOGIN_PATH) return handleScanLogin(request, env);
    if (pathname === SCAN_LOGIN_ADMIN_PATH) return handleScanLoginAdmin(request, env);
    // AWS Bedrock AgentCore compatibility; AGENTCORE_COMPAT_ENABLED=false turns every route into a 404.
    // Its routes load on the first such request, not when an isolate starts.
    if (isAgentCorePath(pathname)) {
      return import("./compat/agentcore/routes.ts").then(({ handleAgentCore }) =>
        handleAgentCore(request, env, ctx, (req, e, c) => app.fetch(req, e, c)) ?? app.fetch(request, env, ctx));
    }
    return app.fetch(request, env, ctx);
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
  // (`new-customer-alerts.ts`) and the ops rollup (`ops-rollup.ts`) every tick; once an hour at :00 (`minute < 15`)
  // the speed alert (`speed.ts`); once an hour at :15 (`15 <= minute < 30`) the new-customer failure alert
  // (`customer-health.ts`) so it reuses the completed :00 `OPS_DB` customer-health rollup. Only production has the cron trigger.
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const minute = new Date(controller.scheduledTime).getUTCMinutes();
    const hourly = minute < 15;
    const attentionHourly = minute >= 15 && minute < 30;
    await Promise.all([
      runScheduledMonitoring(env, async (request) => app.fetch(request, env, ctx), controller.scheduledTime),
      attentionHourly
        ? runCustomerAttentionMonitor(env, controller.scheduledTime).catch((error: unknown) => {
          console.error(JSON.stringify({ event: "customer_attention_monitor_crashed", error: error instanceof Error ? error.message : String(error) }));
        })
        : undefined,
      // The speed alert (`speed.ts`): p90 time to first tool over the last hour.
      hourly ? checkSpeedAlert(env, controller.scheduledTime) : undefined,
      runNewCustomerAlerts(env, controller.scheduledTime).catch((error: unknown) => {
        console.error(JSON.stringify({ event: "new_customer_alerts_crashed", error: error instanceof Error ? error.message : String(error) }));
      }),
      // The ops rollup: this slot's Workflow, unless reports read live.
      scheduleOpsRollup(env, controller.scheduledTime),
    ]);
  },
};
