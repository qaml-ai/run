import { v3Routes, type V3Operation } from "./v3-routes.ts";
import { experiment } from "./experiments.ts";
import { normalizeHostedOrigin } from "../../shared/public-hosts.ts";
import { queryIssues } from "./observability/issues.ts";
import { registerObsUsersGoalsRoutes } from "./obs-users-goals.ts";
import { executeAnalyticsSql } from "./observability/sql-query.ts";
import { queryRuns, summarizeRuns } from "./runs-observability.ts";
import {
  deleteKeyScope,
  deleteProvider,
  normalizeProviderScope,
  upsertProvider,
  type ProviderUpsertBody,
} from "./providers.ts";
import {
  createRepoToken,
  createTenantToken,
  deleteTenantToken,
  listRepoTokens,
  revokeRepoToken,
} from "./tokens.ts";
import { registerTeamRoutes } from "./team-routes.ts";
import { dismissV1Migration, getV1MigrationStatus, listTenantProviders, listTenantTokens } from "./tenant/account-view.ts";
import { readTenantUsage } from "./tenant-usage.ts";
import { checkSpeedAlert } from "./speed.ts";
import { redactDefinition, publicRunRecord } from "./lib/redact.ts";
import {
  handleMediaDeleteRequest,
  handleMediaUploadRequest,
  readSvgRequest,
} from "./svg-render.ts";
import { Hono, type Context } from "hono";
import { rethrowNonErrorThrow } from "./lib/hono-compat.ts";
import { FUNDING_BLOCK_CODES } from "./funding-guard.ts";
import { emitObsError } from "./observability/emit-error.ts";
import { parseBillingLimit, readBillingView } from "./billing-activity.ts";
import { billingPatch } from "./billing-controls.ts";
import { changeAutoTopUp, createStripeCheckout, handleStripeWebhook } from "./billing-stripe.ts";
import { cors } from "hono/cors";
import { AgentDO, getAgentStub } from "./agent-do.ts";
import {
  assertTenantScope,
  authenticateRequest,
  agentPutCredentials,
  canReceiveAgentToken,
  hasScope,
  parseRequestCredentials,
  rejectRepoToken,
  verifyAdminHeader,
} from "./auth.ts";
import { CamelFsClient } from "./camelfs.ts";
import { CamelfsBlobGateway, CamelfsContainerDO, CamelfsEgressGateway } from "./camelfs/container-do.ts";
import { CamelfsLineageDO, getCamelfsLineageStub } from "./camelfs/lineage-do.ts";
import { registerVaultResealRoute } from "./vault-reseal-routes.ts";
import { registerCamelfsGcRoutes } from "./camelfs-gc-routes.ts";
import { objectKey } from "./camelfs/objects.ts";
import {
  diffRepo,
  forkRepo,
  getRepoHistory,
  getRepoWithRefs,
  leaseRepoRef,
  readAllRepoFiles,
  REPO_WRITE_JSON_MAX_BYTES,
  type RepoBatchWriteInput,
  restoreRepo,
  updateRepoRef,
  uploadRepoBlob,
  writeRepoBatch,
} from "./camelfs/repo-ops.ts";
import { EGRESS_DEADLINES, withDeadline } from "./lib/egress.ts";
import { API_ERROR_CODES, apiError, logEvent, readStreamBounded, StreamTooLargeError, withTimeout } from "./lib/reliable.ts";
import { languageInput, resolveUpsertLanguage } from "./lib/language.ts";
import { readRunArtifact } from "./lib/run-artifacts.ts";
import { resolveAgentPolicy } from "./lib/agent-policy.ts";
import { registerDreamRoutes } from "./dream-routes.ts";
import { registerSwarmRoutes } from "./swarm/routes.ts";
import { registerWorkflowRoutes, saveAgentSchedule, startAgentWorkflow, workflowStatusCode } from "./workflow-routes.ts";
import { workflowBudgetRequired } from "./lib/workflow-host.ts";
import { isInteractiveWorkflowWait } from "./lib/codemode-park-policy.ts";
import { workflowRunnerAuth } from "./swarm/workflow-step.ts";
import { registerEvalRoutes } from "./evals/routes.ts";
import { cancelAllTasks } from "./task-control.ts";
import { registerHistoryStoreRoutes } from "./history-store-routes.ts";
import { registerMemoryStoreRoutes } from "./memory-store-routes.ts";
import { egressSecretsUnconfirmed, isPreNativeBindingRejection, type EgressSecretBinding } from "./lib/egress-secrets.ts";
import { assertAgentSupportsGitHubRepos, resolveGitHubRepoCredentials } from "./lib/github-repos.ts";
import { assertCredentialsConfirmed, attachesCredential, credentialsUnconfirmed, referencesMcpCredential } from "./credentials/native.ts";
import { registerCredentialRoutes } from "./credential-routes.ts";
import { translateDockerfileRequest } from "./lib/sandbox-dockerfile-api.ts";
import {
  assertAgentHistoryStoresExist,
  assertValidToolIdentity,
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
import { readAgentView } from "./agent/view.ts";
import { parseIfNoneMatch, upsertDefinitionFor } from "./definitions.ts";
import { readMeView } from "./tenant/me-view.ts";
import { sandboxBuildSpec } from "./lib/sandbox-env.ts";
import { codingTaskView, getPreset, PRESETS } from "./lib/coding-task.ts";
import { codingTaskExtras, startCodingTask, waitForCodingRunCapped } from "./coding-tasks.ts";
import { isRunInFlight, MAX_WAIT_SECONDS, resolveWaitMs } from "./run-poll.ts";
import { ensureSandboxEnvironment } from "./camelfs/environments.ts";
import { normalizeImportHistoryInput } from "./agent/import-history-input.ts";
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
  vaultKeys,
} from "./crypto.ts";
import { runDecisionClassifier, type DecisionEndpointRequest } from "./decisions.ts";
import { renderSvgForTenant } from "./media-core.ts";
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
import { ensureOpenRouterPrices } from "./pi/openrouter-prices.ts";
import { SCAN_LOGIN_PATH } from "../../shared/scan-login.ts";
import { registerOAuthRoutes } from "./oauth.ts";
import { recordOpsTenantRegistration, registerOpsRoutes } from "./ops-api.ts";
import {
  SELF_SERVE_INFRA_CREDIT_USD,
  normalizeSignupSource,
  recordSignupSourceOnce,
} from "./ops-metadata.ts";
import { requestsDefaultModel, SELF_SERVE_STARTER_CREDIT_USD } from "./starter-credit.ts";
import { recordAccountSignedUp, recordSignupRefused, type SignupCreditOutcome } from "./funnel-analytics.ts";
import { parseOnboardingEvents, recordOnboardingEvents } from "./onboarding-analytics.ts";
import { executeStatelessRun, parseStatelessRunImages, runStateless, withStatelessRunAdmission } from "./stateless-run.ts";
import { handleScanLogin, handleScanLoginAdmin, SCAN_LOGIN_ADMIN_PATH } from "./scan-login.ts";
import { eventSchema, v3Record } from "./event-schema.ts";
import { bridgeEvents } from "./sse-bridge.ts";
import { receiveChannelEmail } from "./channels/email-inbound.ts";
import { registerAccountEmailRoutes } from "./account-email/routes.ts";
import { queueSignupVerification, queueWelcomeEmail } from "./account-email/send.ts";
import { emailConfigured, sendEmail } from "./email/index.ts";
import { adminTestMessage } from "./email/admin-test.ts";
import { memoryOutbox } from "./email/outbox.ts";
import { validAddress } from "./email/validation.ts";
import { releasePreacquiredSlot, startAgentRun } from "./agent-run-start.ts";
import { registerCompatTimer } from "./lib/compat-timers.ts";
import { registerAutomationInternalFetch } from "./compat/openai/automation-workflow.ts";
import { concreteModelId, DEFAULT_MODEL_ID } from "./model-ids.ts";
import { getSkillStore, type SkillUpsertInput } from "./skills.ts";
import type { ConsoleAccountInput } from "./tenant/accounts.ts";
import { inviteErrorPath, isTeamInviteError } from "../../shared/team-invites.ts";
import { consoleKeyCurrent } from "./console-key.ts";
import { acceptPendingInviteOnVerified, acceptTeamInvite, assertSessionCurrent, consoleInviteStatus, consoleTeamSession, invitedSignup, listConsoleTeams, memberSession, teamInviteToken } from "./console-teams.ts";
import { createTeamInvitesFor } from "./team-service.ts";
import { teamRpc, teamsEnabled } from "./teams.ts";
import { callTenantRpcOrPending, isMissingRpcMethod } from "./tenant-rpc.ts";
import { admissionParams, queryAdmissionEvents, summarizeAdmissionEvents } from "./admission-events.ts";
import { readAgentDeletion, startAgentDeletion } from "./agent-deletion.ts";
import { getCookie, setCookie } from "hono/cookie";
import { contextTenant } from "./context-oauth.ts";
import { getTenantStub, isScanLoginTenantId, TenantDO } from "./tenant-do.ts";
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
import { toolIdentityKeys, toolIdentityMetadata, verifyToolCallbackToken } from "./tool-identity.ts";
import { verifyConsoleOAuthProof } from "./console-oauth-proof.ts";
import { errorResponse, toApiErrorResponse } from "./lib/api-error-response.ts";
import {
  ApiError,
  extractApiError,
  parseAdmissionMode,
  type AgentUpsertInput,
  type AuthContext,
  type Env,
  type QueueMessagePayload,
  type StartRunInput,
} from "./types.ts";
import {
  createWebhookRecord,
  deleteWebhookRecord,
  listWebhookRecords,
  sendOpsAlertTest,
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

const defaultCors = cors({ exposeHeaders: ["Retry-After"] });
function isHostedMcpPath(path: string): boolean {
  return (
    path === "/mcp" ||
    path === "/v2/mcp" ||
    path === "/v3/mcp" ||
    path === "/v3/.well-known/oauth-protected-resource/mcp" ||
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
  return toApiErrorResponse(err);
});

app.notFound((c) => {
  return errorResponse(404, "not_found", `Route not found: ${c.req.method} ${c.req.path}`);
});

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

async function readOptionalJson<T extends object = Record<string, unknown>>(c: Context, required = false, maxBytes?: number): Promise<T> {
  const text = maxBytes === undefined ? await c.req.text() : await readBoundedRequestText(c.req.raw, maxBytes);
  if (!required && !text.trim()) return {} as T;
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

type TenantRouteOpts = { oauthScope?: string; disallowOAuth?: boolean; allowAdmin?: boolean };
type TenantHandler = (c: Context<{ Bindings: Env }>, auth: AuthContext) => Response | Promise<Response>;

function safeWaitUntil(c: Context, p: Promise<unknown>): void {
  try { c.executionCtx.waitUntil(p); } catch { /* Hono test request without ExecutionContext */ }
}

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
    assertTenantScope(auth, auth.kind === "oauth" && opts?.oauthScope ? opts.oauthScope : scope, opts?.disallowOAuth ? { disallowOAuth: true } : undefined);
    if (opts?.allowAdmin && !auth.tenantId.trim()) {
      throw new ApiError(400, "invalid_request", "X-Tenant-Id is required");
    }
    try {
      return await fn(c, auth);
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      const apiErr = extractApiError(err);
      if (auth.tenantId && !FUNDING_BLOCK_CODES.has(apiErr?.code ?? "")) {
        emitObsError(c.env, {
          source: "api",
          sourceId: `${c.req.method}:${c.req.path}:${crypto.randomUUID()}`,
          tenantId: auth.tenantId,
          code: apiErr?.code ?? "internal_error",
          message: err.message,
          errorLayer: "api",
          httpStatus: apiErr?.status ?? 500,
        }, (p) => safeWaitUntil(c, p));
      }
      throw err;
    }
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
app.get("/v2/.well-known/openid-configuration", (c) =>
  c.json(toolIdentityMetadata(c.env), 200, { "Cache-Control": "public, max-age=60" }));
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

app.all("/v3/mcp", (c) => serveHostedTenantMcp(c.req.raw, c.env, c.executionCtx, (request) => Promise.resolve(app.fetch(request, c.env, c.executionCtx)), true));
app.all("/v2/mcp", (c) => serveHostedTenantMcp(c.req.raw, c.env, c.executionCtx, (request) => Promise.resolve(app.fetch(request, c.env, c.executionCtx))));
app.all("/mcp", (c) => serveHostedTenantMcp(c.req.raw, c.env, c.executionCtx, (request) => Promise.resolve(app.fetch(request, c.env, c.executionCtx))));
app.all("/v2/agents/:idOrKey/mcp", (c) =>
  servePerAgentMcp(c.req.raw, c.env, c.executionCtx, c.req.param("idOrKey")),
);
for (const [path, resource] of [
  ["/.well-known/oauth-protected-resource/ops/mcp", "/ops/mcp"],
  ["/.well-known/oauth-protected-resource/v3/mcp", "/v3/mcp"],
  ["/v3/.well-known/oauth-protected-resource/mcp", "/v3/mcp"],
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

app.get("/v2/me", tenantRoute("tenant:read", { disallowOAuth: true }, async (c, auth) =>
  c.json(await readMeView(c.env, auth)),
));

const MAX_ONBOARDING_EVENTS_BYTES = 16 * 1024;
app.post("/v2/onboarding/events", tenantRoute("tenant:read", { disallowOAuth: true }, async (c, auth) => {
  const batch = parseOnboardingEvents(await readOptionalJson(c, true, MAX_ONBOARDING_EVENTS_BYTES));
  // A missing or slow profile costs us only the time since signup.
  const profile = await withTimeout(
    () => getTenantStub(c.env, auth.tenantId).getProfile(), 2_000, "onboarding profile",
  ).catch(() => null);
  recordOnboardingEvents(c.env, auth, batch, profile?.createdAt);
  return c.json({ recorded: batch.events.length }, 202);
}));

app.get("/v2/settings", tenantRoute("tenant:read", { disallowOAuth: true }, async (c, auth) =>
  c.json(await getAccountSettings(c.env, auth.tenantId)),
));

app.patch("/v2/settings", tenantRoute("*", { disallowOAuth: true }, async (c, auth) =>
  c.json(await updateAccountSettings(c.env, auth.tenantId, await c.req.json().catch(() => null))),
));

app.post("/v2/tokens", tenantRoute(["tokens:write", "admin"], { disallowOAuth: true }, async (c, auth) => {
  const body = await readOptionalJson<{ name?: string; scopes?: unknown }>(c);
  return c.json(await createTenantToken(c.env, auth, body), 201);
}));

app.get("/v2/tokens", tenantRoute(["tokens:read", "tokens:write", "admin"], { disallowOAuth: true }, async (c, auth) =>
  c.json({ tokens: await listTenantTokens(c.env, auth) }),
));

app.delete("/v2/tokens/:id", tenantRoute(["tokens:write", "admin"], { disallowOAuth: true }, async (c, auth) =>
  c.json(await deleteTenantToken(c.env, auth, param(c, "id"))),
));

app.get("/v2/providers/context", tenantRoute("*", { disallowOAuth: true }, async (c, auth) =>
  c.json(await getTenantStub(c.env, auth.tenantId).contextStatus()),
));
const contextCookie = "__Host-context-oauth";
const contextCookieOptions = { httpOnly: true, secure: true, sameSite: "Lax", path: "/" } as const;
app.post("/v2/providers/context/oauth/start", tenantRoute("*", { disallowOAuth: true }, async (c, auth) => {
  const tenant = getTenantStub(c.env, auth.tenantId);
  c.header("Cache-Control", "no-store");
  // Only the console's authenticated navigation gets a provider redirect. API clients get the console link.
  if (!verifyAdminHeader(c.env, c.req.raw)) return c.json(await tenant.startContextOAuth());
  const nonce = crypto.randomUUID();
  const { authorizeUrl } = await tenant.startContextOAuth(nonce);
  setCookie(c, contextCookie, nonce, { ...contextCookieOptions, maxAge: 600 });
  return c.redirect(authorizeUrl, 303);
}));
app.delete("/v2/providers/context/oauth", tenantRoute("*", { disallowOAuth: true }, async (c, auth) =>
  c.json(await getTenantStub(c.env, auth.tenantId).disconnectContextOAuth()),
));
app.get("/v2/providers/context/oauth/callback", async c => {
  const state = c.req.query("state") ?? "";
  const nonce = getCookie(c, contextCookie) ?? "";
  c.header("Referrer-Policy", "no-referrer");
  c.header("Cache-Control", "no-store");
  setCookie(c, contextCookie, "", { ...contextCookieOptions, maxAge: 0 });
  try {
    if (!nonce) throw apiError("invalid_request", "Start Context.dev authorization in this browser.");
    const tenantId = await contextTenant(c.env, state);
    await getTenantStub(c.env, tenantId).finishContextOAuth(state, c.req.query("error") ? "" : c.req.query("code") ?? "", nonce);
  } catch (error) {
    c.res = toApiErrorResponse(error);
    return c.res;
  }
  return c.redirect("/console/models", 303);
});

const putProviderHandler = tenantRoute(async (c, auth) => {
  const scope = normalizeProviderScope(c.req.param("scope"), 100);
  const provider = c.req.param("provider")!;
  const body = (await c.req.json()) as ProviderUpsertBody;
  return c.json(await upsertProvider(c.env, auth, provider, body, scope));
});

const listProvidersHandler = tenantRoute("*", { disallowOAuth: true }, async (c, auth) =>
  c.json(await listTenantProviders(c.env, auth.tenantId, c.req.param("scope"))),
);

const deleteProviderHandler = tenantRoute(async (c, auth) =>
  c.json(await deleteProvider(c.env, auth, c.req.param("provider")!, c.req.param("scope"))),
);

for (const base of ["/v2/providers", "/v2/key-scopes/:scope/providers"]) {
  app.put(`${base}/:provider`, putProviderHandler);
  app.get(base, listProvidersHandler);
  app.delete(`${base}/:provider`, deleteProviderHandler);
}

const createOnlyRequested = (request: Request): boolean => parseIfNoneMatch(request.headers.get("If-None-Match"));

// ---- Native proxied credentials (`/v2/credentials`, credentials/native.ts) ----
registerCredentialRoutes(app, tenantRoute, createOnlyRequested);

app.delete("/v2/key-scopes/:scope", tenantRoute(async (c, auth) =>
  c.json(await deleteKeyScope(c.env, auth, param(c, "scope"))),
));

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
  const by = c.req.query("by");
  const agent = c.req.query("agent");
  const rawLimit = c.req.query("limit");
  if (by === "agent" && agent === undefined && rawLimit !== undefined && !/^\d+$/.test(rawLimit)) {
    throw new ApiError(400, "invalid_request", "limit must be an integer from 1 to 1000");
  }
  return c.json(await readTenantUsage(c.env, auth.tenantId, {
    days: rawDays,
    by,
    agent,
    limit: rawLimit === undefined ? undefined : Number(rawLimit),
  }));
}));

app.get("/v2/billing", tenantRoute("billing:read", { disallowOAuth: true }, async (c, auth) => {
  const detail = c.req.query("detail");
  if (detail !== undefined && detail !== "true" && detail !== "false") {
    throw new ApiError(400, "invalid_request", "detail must be true or false");
  }
  const rawLimit = c.req.query("limit");
  const page = await readBillingView(c.env, auth.tenantId, {
    detail: detail !== "false",
    limit: rawLimit === undefined ? undefined : parseBillingLimit(rawLimit),
    cursor: c.req.query("cursor"),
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

// OAuth REST writes accept the same public bindings as hosted MCP. Only a facade can set private vault refs.
function assertPublicAgentConfig(input: AgentUpsertInput): void {
  if ("egressSecrets" in input || (Array.isArray(input.mcpServers) && input.mcpServers.some(s => s?.vaultOAuth || s?.vaultWag))) {
    throw new ApiError(400, "invalid_request", "Use credentials and mcpServers[].auth for credential bindings");
  }
}

app.put("/v2/definitions/:slug", tenantRoute("*", { allowAdmin: true, oauthScope: "agents" }, async (c, auth) => {
  if (auth.kind === "oauth") assertTenantScope(auth, "credential:write");
  const createOnly = createOnlyRequested(c.req.raw);
  const slug = c.req.param("slug")!;
  const config = await readOptionalJson<AgentUpsertInput>(c, true);
  if (auth.kind === "oauth") assertPublicAgentConfig(config);
  return c.json(await upsertDefinitionFor(c.env, auth, slug, config, {
    createOnly,
    secretsFrom: c.req.query("secretsFrom"),
  }));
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

app.get("/v2/repos/:repoId", repoRoute("repo:read", { allowRepoToken: true }, async (c, { auth, repo, cfs }) =>
  c.json(await getRepoWithRefs(cfs, repo, auth)),
));

app.delete("/v2/repos/:repoId", tenantRoute("repo:write", async (c, auth) =>
  c.json(await getTenantStub(c.env, auth.tenantId).deleteRepo(c.req.param("repoId")!)),
));

app.post("/v2/repos/:repoId/tokens", tenantRoute("repo:write", { disallowOAuth: true }, async (c, auth) =>
  c.json(
    await createRepoToken(c.env, auth, param(c, "repoId"), await readOptionalJson(c)),
    201,
    { "Cache-Control": "no-store" },
  ),
));

app.get("/v2/repos/:repoId/tokens", tenantRoute("repo:write", { disallowOAuth: true }, async (c, auth) => {
  const includeRevoked = c.req.query("includeRevoked") === "1" || c.req.query("includeRevoked") === "true";
  return c.json(
    await listRepoTokens(c.env, auth, param(c, "repoId"), { includeRevoked }),
    200,
    { "Cache-Control": "no-store" },
  );
}));

app.delete("/v2/repos/:repoId/tokens/:tokenId", tenantRoute("repo:write", { disallowOAuth: true }, async (c, auth) =>
  c.json(
    await revokeRepoToken(c.env, auth, param(c, "repoId"), param(c, "tokenId")),
    200,
    { "Cache-Control": "no-store" },
  ),
));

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

app.get("/v2/repos/:repoId/read-all", repoRoute("repo:read", { allowRepoToken: true }, async (c, { repo, cfs }) =>
  c.json(await readAllRepoFiles(cfs, repo, {
    at: c.req.query("at") || undefined,
    path: c.req.query("path") || undefined,
  })),
));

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
  const out = await uploadRepoBlob(c.env, auth, tenantStub, cfs, repo, {
    hash,
    size,
    body: c.req.raw.body ?? new Blob([]).stream(),
    onRefuse: () => discardRequestBody(c),
  });
  return c.json(out, out.stored ? 201 : 200);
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
  const body = (await c.req.json()) as RepoBatchWriteInput;
  return c.json(await writeRepoBatch(auth, tenantStub, cfs, repo, { ...body, eventSource: "api" }));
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
  c.json(await getRepoHistory(cfs, repo, {
    ref: c.req.query("ref") || undefined,
    limit: c.req.query("limit") ? Number(c.req.query("limit")) : undefined,
  })),
));

app.post("/v2/repos/:repoId/fork", repoRoute("repo:write", async (c, { auth, tenantStub, repo, cfs }) => {
  const body = await readOptionalJson<{ name?: string; sourceRef?: string; atCommit?: string; shallow?: unknown }>(c);
  return c.json(await forkRepo(auth, tenantStub, cfs, repo, body), 201);
}));

app.post("/v2/repos/:repoId/refs", repoRoute("repo:write", { allowRepoToken: true }, async (c, { auth, tenantStub, repo, cfs }) => {
  const body = await readOptionalJson<{
    ref?: unknown;
    commit?: unknown;
    expectedCommit?: unknown;
    holder?: unknown;
    delete?: unknown;
  }>(c);
  return c.json(await updateRepoRef(auth, tenantStub, cfs, repo, body));
}));

app.post("/v2/repos/:repoId/lease", repoRoute("repo:write", { allowRepoToken: true }, async (c, { auth, repo, cfs }) => {
  const body = await readOptionalJson<{ ref?: unknown; holder?: unknown; ttlMs?: unknown; release?: unknown }>(c);
  return c.json(await leaseRepoRef(auth, cfs, repo, body));
}));

app.get("/v2/repos/:repoId/diff", repoRoute("repo:read", { allowRepoToken: true }, async (c, { repo, cfs }) => {
  const statRaw = (c.req.query("statOnly") ?? "").trim().toLowerCase();
  const maxBytesRaw = c.req.query("maxBytes");
  const ctxRaw = c.req.query("contextLines");
  return c.json(await diffRepo(cfs, repo, {
    from: c.req.query("from"),
    to: c.req.query("to"),
    path: c.req.query("path") || undefined,
    statOnly: statRaw === "1" || statRaw === "true",
    maxBytes: maxBytesRaw !== undefined && maxBytesRaw !== "" ? Number(maxBytesRaw) : undefined,
    contextLines: ctxRaw !== undefined && ctxRaw !== "" ? Number(ctxRaw) : undefined,
  }));
}));

app.post("/v2/repos/:repoId/restore", repoRoute("repo:write", { allowRepoToken: true }, async (c, { auth, tenantStub, repo, cfs }) => {
  const body = (await c.req.json()) as { ref?: string; targetCommit: string; expectedCommit?: string; holder?: string; message?: string };
  return c.json(await restoreRepo(auth, tenantStub, cfs, repo, { ...body, eventSource: "api" }));
}));

// ---- 3. Durable Keyed Agents (`/v2/agents`, Native AgentDO RPC) ----

// Only a verified v3 OAuth request delegated in-process can carry this context.
// An external v2 request cannot opt in with a header or a body field.
const v3OAuth = new WeakMap<Request, AuthContext>();
for (const [operation, [method, path]] of Object.entries(v3Routes)) {
  app.on(method, path, async c => {
    const { handleV3 } = await import("./v3/rest.ts");
    return handleV3(c, operation as V3Operation, {
      upsertKeyedAgent, readOptionalJson, assertPublicAgentConfig,
      dispatch(request, oauth) {
        if (oauth) v3OAuth.set(request, oauth);
        return app.fetch(request, c.env, c.executionCtx);
      },
    });
  });
}

async function getAgentTarget(
  env: Env,
  req: Request,
  idOrKey: string,
  operation: "read" | "run" | "input" | "admin",
  allowQueryToken = false,
  allowAdmin = false,
) {
  const oauth = v3OAuth.get(req);
  if (oauth) {
    assertTenantScope(oauth, `agent:${operation}`);
    const tenant = getTenantStub(env, oauth.tenantId);
    const entry = await tenant.resolveAgent(idOrKey);
    if (!entry) throw apiError("agent_not_found", "Agent not found");
    const profile = await tenant.getProfile(entry.id);
    return { auth: oauth, agentId: entry.id, balanceUsd: profile?.balanceUsd,
      defaultModel: profile?.effectiveDefaultModel ?? profile?.defaultModel, stub: getAgentStub(env, entry.id) };
  }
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
  const creds = await agentPutCredentials(c.env, c.req.raw);
  if (!creds.tenantId.trim()) throw new ApiError(400, "invalid_request", "X-Tenant-Id is required");
  const key = c.req.param("key").trim();
  if (!key) {
    throw new ApiError(400, "invalid_request", "Agent key cannot be empty");
  }
  const createOnly = createOnlyRequested(c.req.raw);
  const input = await readOptionalJson<AgentUpsertInput>(c);
  if (creds.kind === "oauth") assertPublicAgentConfig(input);
  const out = await upsertKeyedAgent(c.env, c.executionCtx, creds, key, input, createOnly ? { createOnly: true } : undefined);
  return c.json(out.body, out.status);
});

/** Options for `upsertKeyedAgent`: the route's create-only flag, and what the Managed Agents facade passes (see `compat/anthropic/routes.ts`). */
export interface UpsertKeyedAgentOptions {
  v3?: import("./tenant/agents.ts").V3SessionOptions;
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
  creds: Awaited<ReturnType<typeof agentPutCredentials>>,
  key: string,
  input: AgentUpsertInput,
  opts: UpsertKeyedAgentOptions = {},
): Promise<{ body: Record<string, unknown> & { id: string }; status: 200 | 201 | 202 }> {
  if (creds.kind === "repo") {
    return await rejectRepoToken(env, creds, "Repository-scoped tokens cannot access agent endpoints");
  }
  if (input.credentials !== undefined) {
    // Agent-scoped tokens cannot attach credentials.
    if (creds.kind === "agent") throw new ApiError(403, "forbidden", "Agent-scoped tokens cannot attach credentials");
  }
  let {
    normalizedInputLanguage,
    normalizedGitHubRepos,
    githubCredentialRefs,
    githubReadOnlyRepos,
    normalizedMemoryStores,
    normalizedHistoryStores,
    normalizedInputCompactOnIdle,
  } = normalizeAgentUpsertInput(env, input);
  const candidateAgentId = opts.candidateAgentId ?? randomId("agt", 8);
  const minted = await mintAgentToken(creds.tenantId, candidateAgentId);
  const candidateSealedToken = await sealSecret(minted.token, vaultKeys(env));

  const hasInitialPrompt = typeof input.prompt === "string";
  const admission = parseAdmissionMode(input.admission);
  const preacquireRunId =
    hasInitialPrompt && input.whileRunning !== "steer" && !input.idempotencyKey?.trim() ? randomId("run", 8) : undefined;

  const tenantStub = getTenantStub(env, creds.tenantId);
  const params = {
    ...(opts.compatPut && { origin: "compat" as const }),
    credKind: creds.kind,
    tokenHash: creds.kind === "admin" || creds.kind === "oauth" ? undefined : creds.tokenHash,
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
    ...(admission !== "reject" ? { allowQueue: true } : {}),
    ...(opts.compatPut ? { compatPut: opts.compatPut } : {}),
  };
  const prep = opts.v3
    ? await tenantStub.authorizeAndPrepareSession(params, opts.v3)
    : opts.createOnly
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
      if (started) {
        if (opts.v3) await tenantStub.deleteAgentIndex(prep.agentId, true);
        else await tenantStub.deleteAgentIndex(prep.agentId);
      }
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

  const agentToken = creds.kind !== "oauth" && prep.canReceiveAgentToken
    ? prep.created
      ? minted.token
      : prep.sealedToken
        ? await openSecret(prep.sealedToken, vaultKeys(env))
        : undefined
    : undefined;

  const defCfg = prep.definitionConfig;
  let initResult: Awaited<ReturnType<ReturnType<typeof getAgentStub>["initAgent"]>>;
  let initDispatched = false;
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
    if (creds.kind === "tenant" && (
      (attachesCredential(input.credentials) && prep.credentialScopeChecked !== true) ||
      ((referencesMcpCredential(input) || (defCfg && referencesMcpCredential(defCfg))) && !prep.mcpCredentialScopeChecked) ||
      (githubCredentialRefs && prep.githubCredentialScopeChecked !== true)
    )) {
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
    const queueCfg = buildAgentQueueConfig(input.queue, defCfg?.queue);
    const dreamingCfg = buildAgentDreamingConfig(input.dreaming, defCfg?.dreaming);

    // Resolve any `agent:<idOrKey>` aliases in memoryStores to their concrete `memstore_...` ids (lazily creating if needed).
    const resolvedMemoryStores = await resolveAgentMemoryStores(env, tenantStub, normalizedMemoryStores, defCfg);

    // The policy fields as the definition and the request resolve them (lib/agent-policy.ts): the policy check, the
    // stored config and the environment build all use these.
    const policy = resolveAgentPolicy(env, defCfg, input);
    if (sandboxBuildSpec(policy.sandbox) && (env.CAMELFS_CONTAINER_URL || !env.CAMELFS_CONTAINER_DO)) {
      await cleanupClaim(true);
      throw new ApiError(501, "environment_unsupported", "Sandbox environments (packages, setup) need the Cloudflare Containers backend with snapshots");
    }

    const resolvedHistoryStores = resolveAgentHistoryStores(normalizedHistoryStores, defCfg);
    if (resolvedHistoryStores?.length && !opts.compatPut) {
      try {
        await assertAgentHistoryStoresExist(env, prep.tenantId, tenantStub, resolvedHistoryStores);
      } catch (err) {
        await cleanupClaim(true);
        throw err;
      }
    }

    // Native credentials (credentials/native.ts): the definition's attachments, then the agent's, resolved now into
    // bindings, as `network` and `sandbox` are; the facades' bindings (or this agent's existing ones) are kept beside
    // them.
    nativeCredentials = await resolveAgentNativeCredentials(
      { env, tenantId: prep.tenantId, tenant: tenantStub },
      {
        input,
        defCfg,
        policy,
        created: prep.created,
        existingState,
        baseEgressSecrets: opts.egressSecrets,
        markCredentialStep: () => { credentialStep = true; },
      },
    );

    const resolvedVerify = await resolveAgentVerifySpec(input.verify, defCfg?.verify, existingState);

    const initArgs: Parameters<typeof agentStub.initAgent> = [
      {
        id: prep.agentId,
        tenantId: prep.tenantId,
        key,
        model: input.model !== undefined || defCfg?.model !== undefined ? model : undefined,
        keyScope: input.keyScope !== undefined ? (input.keyScope?.trim() || null) : defCfg?.keyScope,
        initialModel: model,
        followsDefault,
        defaultModel: prep.defaultModel,
        repoId: prep.repoId,
        lineage: prep.lineage,
        branch: prep.branch,
        ...(opts.v3 && { handoffTools: input.handoffTools ?? defCfg?.handoffTools }),
        ...buildAgentInitConfigFields({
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
          baseEgressSecrets: opts.egressSecrets,
          normalizedGitHubRepos,
        }),
      },
      hasInitialPrompt
        ? {
            input: {
              prompt: input.prompt!,
              idempotencyKey: input.idempotencyKey,
              whileRunning: input.whileRunning,
              admission,
              wait: input.wait,
              outputSchema: input.outputSchema,
              maxSteps: input.maxSteps,
              supersedeInputs: input.supersedeInputs,
              ...(opts.initialRunSpendLimitUsd !== undefined ? { spendLimitUsd: opts.initialRunSpendLimitUsd } : {}),
            },
            hints: {
              origin: params.origin,
              runId: preacquireRunId,
              ...(input.whileRunning !== "steer" && input.wait !== false && admission !== "reject" ? { waitForQueued: true } : {}),
              preacquiredSlot: prep.slotAcquired,
              defaultModel: prep.defaultModel,
              prefetchedProvider: prep.prefetchedProvider,
              prefetchedBilling: prep.billing,
              prefetchedBalanceUsd: prep.balanceUsd,
              ...(prep.activeBusyAgents !== undefined ? { activeBusyAgents: prep.activeBusyAgents } : {}),
            },
          }
        : undefined,
    ];
    initDispatched = true;
    initResult = opts.v3
      ? await agentStub.initV3Session(opts.v3.requestHash, ...initArgs)
      : await agentStub.initAgent(...initArgs);
    // An AgentDO on code from before native credentials refuses a `v2` binding or drops `credentials`: never run
    // without them (lib/sandbox-policy.ts pattern).
    if (nativeCredentials) assertCredentialsConfirmed(initResult.config, nativeCredentials.next, input.credentials);
  } catch (err) {
    // A lost init reply must not delete a committed session or release its live slot.
    // A fresh stub can still read the receipt when the original RPC connection failed.
    if (opts.v3 && initDispatched && !isMissingRpcMethod(err, "initV3Session")) {
      const receipt = await getAgentStub(env, prep.agentId).hasV3SessionReceipt(opts.v3.requestHash).catch(() => null);
      if (receipt !== false) throw err;
    }
    // A failed credential step (or a refused `githubRepos`) removes a newly created agent, so a retry starts clean (an
    // index row without an initialized object would otherwise answer every later upsert with 404 agent_not_initialized).
    const code = extractApiError(err)?.code;
    await cleanupClaim(Boolean(opts.createOnly) || credentialStep || code === "redacted_value_unmatched" || code === "github_repos_unavailable");
    if (nativeCredentials && isPreNativeBindingRejection(err)) throw credentialsUnconfirmed();
    throw err;
  }
  if (nativeCredentials) {
    const actor = creds.kind === "oauth" ? `oauth:${creds.grantId}` : prep.keyId ? `key:${prep.keyId}` : creds.kind;
    await recordAgentCredentialAudit(
      { env, tenantId: prep.tenantId, tenant: tenantStub },
      actor,
      key,
      nativeCredentials.previous,
      nativeCredentials.next,
    );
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
  if (!opts.v3 && !opts.compatPut && (normalizedHistoryStores !== undefined || (prep.created && defCfg?.historyStores !== undefined))) {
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
  // The environment builds once per account and image; saving the agent starts it (and retries a failed build).
  const buildSpec = sandboxBuildSpec(initResult.config.sandbox);
  const sandboxStatus = buildSpec
    ? await ensureSandboxEnvironment(env, initResult.config.tenantId, buildSpec, initResult.config.network, { retry: input.sandbox !== undefined })
    : undefined;

  // Only publish a v3 creation to readers once init and all rollback checks have succeeded.
  if (opts.v3) await tenantStub.completeV3Session(prep.agentId, opts.v3.requestHash);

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
      builtinTools: initResult.config.builtinTools ?? null,
      language: initResult.config.language ?? null,
      engine: "pi",
      created: prep.created,
      // The environment and the instance type the agent's VMs start at (the default when it names none).
      sandbox: formatAgentSandboxView(initResult.config, env),
      ...(sandboxStatus ? { sandboxStatus } : {}),
      ...(initResult.run ? { run: publicRunRecord(initResult.run) } : {}),
    },
    status: initResult.run?.status === "queued" && initResult.run.queuedAt !== undefined
      ? 202
      : prep.created ? 201 : 200,
  };
}

app.post("/v2/experiments", tenantRoute("agent:admin", async (c, a) =>
  c.json(await experiment(c.env, a, "save", undefined, await c.req.json().catch(() => null)), 201)));
app.get("/v2/experiments", tenantRoute("agent:read", async (c, a) =>
  c.json(await experiment(c.env, a, "list"))));
app.get("/v2/experiments/:id", tenantRoute("agent:read", async (c, a) =>
  c.json(await experiment(c.env, a, "get", c.req.param("id")))));
app.get("/v2/experiments/:id/results", tenantRoute("agent:read", async (c, a) =>
  c.json(await experiment(c.env, a, "results", c.req.param("id")))));
const experimentAction = (action: string) => tenantRoute("agent:admin", async (c, a) =>
  c.json(await experiment(c.env, a, action, c.req.param("id"), await c.req.json().catch(() => null)), action === "test" ? 202 : 200));
const goLive = experimentAction("go_live"), applyExperiment = experimentAction("apply");
app.post("/v2/experiments/:id/test", experimentAction("test"));
app.post("/v2/experiments/:id/go-live", goLive);
app.post("/v2/experiments/:id/start", goLive);
app.post("/v2/experiments/:id/stop", experimentAction("stop"));
app.post("/v2/experiments/:id/apply", applyExperiment);
app.post("/v2/experiments/:id/promote", applyExperiment);
app.post("/v2/experiments/:id/undo", experimentAction("undo"));
app.post("/v2/experiments/:id/discard", experimentAction("discard"));

registerObsUsersGoalsRoutes(app, (scope, opts, fn) => tenantRoute(scope, opts, fn));

app.get("/v2/runs", tenantRoute("agent:read", async (c, auth) =>
  c.json(await queryRuns(c.env, auth.tenantId, c.req.query(), {
    publicOrigin: normalizeHostedOrigin(c.req.url, c.env),
  }))));

app.get("/v2/runs/summary", tenantRoute("agent:read", async (c, auth) =>
  c.json(await summarizeRuns(c.env, auth.tenantId, c.req.query(), {
    publicOrigin: normalizeHostedOrigin(c.req.url, c.env),
  }))));

app.get("/v2/admission-events", tenantRoute("agent:read", async (c, auth) => {
  const q = admissionParams(c.req.query(), false);
  return c.json(await queryAdmissionEvents(c.env, auth.tenantId, q, c.req.url));
}));

app.get("/v2/admission-events/summary", tenantRoute("agent:read", async (c, auth) => {
  const q = admissionParams(c.req.query(), true);
  return c.json(await summarizeAdmissionEvents(c.env, auth.tenantId, q, c.req.url));
}));

app.get("/v2/issues", tenantRoute("agent:read", async (c, auth) =>
  c.json(await queryIssues(c.env, auth.tenantId, c.req.query(), {
    publicOrigin: normalizeHostedOrigin(c.req.url, c.env),
    oauth: auth.kind === "oauth",
  }))));

app.post("/v2/analytics/sql", tenantRoute("agent:read", async (c, auth) =>
  c.json(await executeAnalyticsSql(c.env, auth.tenantId, await c.req.json().catch(() => null), {
    publicOrigin: normalizeHostedOrigin(c.req.url, c.env),
    oauth: auth.kind === "oauth",
  }))));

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

app.get("/v2/agents/:idOrKey", agentRoute("read", async (c, { auth, stub, defaultModel }) =>
  c.json(await readAgentView(c.env, stub, { defaultModel, includeOperatorSecrets: auth.kind === "admin" })),
{ allowAdmin: true }));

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

app.post("/v2/agents/:idOrKey/runs", async (c) => {
  const creds = await parseRequestCredentials(c.env, c.req.raw);
  if (creds.kind === "repo") {
    return await rejectRepoToken(c.env, creds, "Repository-scoped tokens cannot access agent endpoints");
  }
  if (creds.kind === "admin") {
    throw new ApiError(401, "unauthorized", "Missing Bearer token");
  }
  const body = (await c.req.json()) as StartRunInput;
  const rec = publicRunRecord(await startAgentRun(c.env, c.executionCtx, creds, c.req.param("idOrKey"), body));
  const status = rec.status === "queued" && rec.queuedAt !== undefined ? 202 : 200;
  return Response.json(rec, { status });
});

app.get("/v2/agents/:idOrKey/runs", agentRoute("read", async (c, { stub }) => {
  const state = await stub.getRunState();
  return c.json({ ...state, runs: state.runs.map(publicRunRecord) });
}));

app.get("/v2/agents/:idOrKey/runs/:runId", agentRoute("read", async (c, { auth, stub }) => {
  const offset = c.req.query("include") === "responses" ? Number(c.req.query("responseOffset") ?? 0) : undefined;
  if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
    throw new ApiError(400, "invalid_request", "responseOffset must be a non-negative integer");
  }
  const run = publicRunRecord(await stub.getRun(param(c, "runId"), c.req.query("by") === "idempotency-key", offset));
  if (c.req.query("include") === "children") {
    assertTenantScope(auth, "agent:read");
    return c.json({ ...run, ...await stub.getRunChildren(run.id, run.usage.costUsd) });
  }
  return c.json(c.req.query("include") === "replayPoints" ? { ...run, replayPoints: await stub.replayPoints(run.id) } : run);
}));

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
  const schema = eventSchema(c.req.query("schema"));
  const accept = c.req.header("Accept") ?? "";
  if (accept.includes("text/event-stream")) {
    const url = new URL(c.req.url);
    const after = Number(c.req.header("Last-Event-ID") ?? url.searchParams.get("after") ?? 0);
    if (!Number.isSafeInteger(after) || after < 0) {
      throw new ApiError(400, "invalid_request", "The event cursor must be a non-negative integer");
    }
    return bridgeEvents(stub, {
      schema,
      after,
      runId: url.searchParams.get("runId") || null,
      follow: url.searchParams.get("follow") === "1",
    }, c.req.raw.signal);
  }
  const cursor = c.req.query("after");
  const after = cursor === "latest" ? "latest" : cursor ? Number(cursor) : 0;
  const runId = c.req.query("runId") || null;
  const page = await stub.getEvents({ after, runId });
  return c.json(schema === "v3" ? { ...page, events: page.events.map(v3Record) } : page);
}, { allowQueryToken: true }));

app.get("/v2/agents/:idOrKey/ws", agentRoute("run", async (c, { stub }) => {
  const v3 = eventSchema(c.req.query("schema")) === "v3";
  const response = await stub.fetch(new Request(v3 ? "https://agent.internal/ws/v3" : "https://agent.internal/ws", c.req.raw));
  if (v3 && response.status === 404) throw apiError("do_update_pending", "Agent is updating. Retry shortly.");
  return response;
}, { allowQueryToken: true }));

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
  const raw = await c.req.json().catch(() => null);
  return c.json(await stub.importHistory(normalizeImportHistoryInput(raw)));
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
  const forked = v3OAuth.has(c.req.raw) && !hasScope(auth, "credential:write")
    ? await stub.forkSessionWithoutCredentials(body) : await stub.forkAgent(body);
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
      return c.json(await stub.respondToWorkflowWait(inputId, body, auth.kind === "tenant"));
    } catch (waitErr) {
      if (isMissingRpcMethod(waitErr, "respondToWorkflowWait") || extractApiError(waitErr)?.code === "workflow_wait_not_found") {
        throw err;
      }
      throw waitErr;
    }
  }
}));

app.get("/v2/agents/:idOrKey/inputs", agentRoute("read", async (c, { stub }) => {
  const [runs, rawWorkflowWaits] = await Promise.all([
    stub.getRunsWithPendingInputs(),
    stub.getWorkflowWaits({ status: "waiting", interactiveOnly: true }).catch((err) => {
      if (isMissingRpcMethod(err, "getWorkflowWaits")) return [];
      throw err;
    }),
  ]);
  const workflowWaits = rawWorkflowWaits.filter(isInteractiveWorkflowWait);
  return c.json({ runs: runs.map(publicRunRecord), workflowWaits });
}));

app.post("/v2/agents/:idOrKey/schedules", agentRoute("admin", async (c, { auth, stub }) =>
  c.json(await saveAgentSchedule(stub, auth, await c.req.json()), 201),
{ allowAdmin: true }));

app.get("/v2/agents/:idOrKey/schedules", agentRoute("read", async (c, { stub }) => c.json(await stub.listSchedules())));

app.delete("/v2/agents/:idOrKey/schedules/:scheduleId", agentRoute("admin", async (c, { stub }) =>
  c.json(await stub.deleteSchedule(param(c, "scheduleId"))),
));

app.post("/v2/agents/:idOrKey/workflows", agentRoute("run", async (c, { auth, stub }) => {
  const body = (await c.req.json()) as {
    code: string;
    input?: unknown;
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
  // Strip internal/host-only fields from client request bodies (`runnerAuth` is always minted server-side).
  const {
    allowInteractivePark: _stripAllow,
    codeHash: _stripCodeHash,
    preludeHash: _stripPreludeHash,
    runnerAuth: _stripRunnerAuth,
    ...safeBody
  } = body as Record<string, unknown>;
  const out = await startAgentWorkflow(stub, { ...(safeBody as typeof body), runnerAuth: workflowRunnerAuth(auth) });
  // `wait: false` answers `202` with the `running` / `parked` / `idle` record; read it with GET .../workflows/:workflowId.
  return c.json(out, workflowStatusCode(out.status));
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
  c.json((await stub.stopWorkflow(param(c, "workflowId"))).record),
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
  const body = await c.req.json();
  const waitUntil = (p: Promise<unknown>) => {
    try { c.executionCtx.waitUntil(p); } catch {}
  };
  return c.json(await runStateless(c.env, auth.tenantId, body, c.req.raw.signal, waitUntil));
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
  const waitUntil = (p: Promise<unknown>) => {
    try { c.executionCtx.waitUntil(p); } catch {}
  };
  try {
    const reply = await withStatelessRunAdmission(c.env, auth.tenantId, {
      leaseId: randomId("srun", 8),
      ttlMs: timeoutMs,
      maxWaitMs: timeoutMs,
      allowQueue: true,
      signal,
      waitUntil,
      model: trimmedModel ?? null,
      onBeforeAcquire: (tenant) => tenant.claimTextRun(key),
    }, (defaultModel, runLimits) => executeStatelessRun(c.env, auth.tenantId, {
      input,
      instructions,
      ...(validatedLanguage !== undefined ? { language: validatedLanguage } : {}),
      outputSchema,
      model: trimmedModel ?? undefined,
      ...(validatedImages
        ? { images: validatedImages.map(({ contentType, base64 }) => ({ mediaType: contentType, data: base64 })) }
        : {}),
      maxSteps: 1,
    }, signal, true, undefined, defaultModel, undefined, runLimits));
    signal.throwIfAborted();
    return c.json(reply);
  } catch (error) {
    if (deadline.aborted) throw new ApiError(408, "deadline_exceeded", "The model exceeded its deadline");
    throw error;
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
    const schema = c.req.query("schema") === "v3" ? "v3" : "v2";
    const upstream = await bridgeEvents(getAgentStub(c.env, out.agentId), { schema, after: 0, runId: out.runId, follow: true }, c.req.raw.signal);
    const streamed = new Response(upstream.body, upstream);
    streamed.headers.set("X-CamelRun-Run", out.runId);
    streamed.headers.set(schema === "v3" ? "X-CamelRun-Session-Key" : "X-CamelRun-Agent-Key", String(out.agentKey ?? ""));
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
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "invalid_svg", "Supply an SVG and select PNG output");
  }
  const rendered = await renderSvgForTenant(c.env, c.executionCtx, auth.tenantId, {
    ...(body as Record<string, unknown>),
    note: "POST /v2/images/render",
  });
  if (rendered.fallbackScripts && rendered.fallbackScripts.length > 0) {
    c.header("X-Fallback-Scripts", rendered.fallbackScripts.join(","));
  }
  return c.json(rendered);
}));

const MEDIA_READ_SCOPES = ["media:read", "repo:read", "agent:read", "mcp"] as const;

const makeMediaGetHandler = (allowSpeech: boolean) => async (c: {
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
    allowSpeech,
  });
};

app.get("/v2/images/:id", makeMediaGetHandler(false));
app.get("/v2/media/:id", makeMediaGetHandler(true));

// A missed agent selector would change export for the whole account. Reject ambiguous scopes.
function otelRoute(action: "get" | "set" | "delete" | "test") {
  return tenantRoute("admin", { disallowOAuth: true }, async (c, auth) => {
    const query = [...new URL(c.req.url).searchParams];
    const agentId = query[0]?.[1];
    if (query.length && (query.length !== 1 || query[0][0] !== "agentId" || !agentId?.trim())) {
      throw apiError("invalid_request", "Use only ?agentId=<id> for an override or omit the query for the account");
    }
    const input = action === "get" ? {} : await readOptionalJson(c);
    if (action !== "set" && Object.keys(input).length) {
      throw apiError("invalid_request", "Use the agentId query parameter and omit the body");
    }
    const tenant = getTenantStub(c.env, auth.tenantId);
    return c.json(await callTenantRpcOrPending("otelExport", () => tenant.otelExport(action, agentId, input)));
  });
}

app.get("/v2/otel", otelRoute("get"));
app.put("/v2/otel", otelRoute("set"));
app.delete("/v2/otel", otelRoute("delete"));
app.post("/v2/otel/test", otelRoute("test"));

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
    schemaVersion?: unknown;
  };
  // An identical create (same URL, events and schema) returns the existing endpoint with 200 instead of adding one: a retry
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

app.post("/v2/ops-alerts/test", tenantRoute(async (c, auth) =>
  c.json(await sendOpsAlertTest(c.env, auth.tenantId)),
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

// Invite people to any tenant's team (operator tenants may have no console members). The same path as
// POST /v2/team/invites, as a trusted platform admin: invites only, accepted by the invitee's verified email.
app.post("/v2/admin/tenants/:tenantId/team/invites", adminRoute(async c => {
  if (!teamsEnabled(c.env)) return c.notFound();
  const tenantId = param(c, "tenantId");
  if (isScanLoginTenantId(tenantId)) throw new ApiError(403, "forbidden", "Scan accounts have no team");
  if (!(await getTenantStub(c.env, tenantId).getProfile())) throw new ApiError(404, "tenant_not_found", "Tenant not found");
  const body = await readOptionalJson(c);
  const auth = { kind: "admin" as const, tenantId, scopes: ["*"] };
  return c.json(await createTeamInvitesFor(c.env, auth, { emails: body.emails, role: body.role }), 200, { "Cache-Control": "no-store" });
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
  const oauthMigrationKeys = () => v1IdentityKeys({ provider, externalId, verifiedEmails });
  if (teamInvite && !existing) {
    const invited = await invitedSignup(c.env, teamInvite, { tenantId: "", identityKeys: saveIdentityKeys,
      email, login, name, verifiedEmails, unclaimedGithubLogin, rejectPasswordLink: true }, provider);
    if ("accountId" in invited && invited.accountId) {
      const env = c.env;
      queueWelcomeEmail(c.executionCtx, env, invited.accountId, async () => {
        if (!v1MigrationEnabled(env)) return true;
        try {
          const index = await withTimeout(() => loadV1ExportIndex(env), 5_000, "v1_export_index");
          return !index || matchV1Tenants(index, await oauthMigrationKeys()).length === 0;
        } catch (error) {
          logEvent("v1_migration_index_unavailable", { reason: "welcome_check", error: error instanceof Error ? error.name : "unknown" }, { level: "warn" });
          return false;
        }
      });
    }
    return c.json(invited);
  }
  // v1 accounts this verified sign-in proves (docs/V1_MIGRATION.md). Read before creating a tenant: a sign-in that
  // matches an excluded v1 account gets no starter grant. A new tenant is not created without that answer.
  let v1Matches: V1Match[] = [];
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
    if (v1Matches.length === 0) queueWelcomeEmail(c.executionCtx, c.env, saved.id);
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

app.get("/v2/me/v1-migration", tenantRoute("*", { disallowOAuth: true }, async (c, auth) =>
  c.json(await getV1MigrationStatus(c.env, auth.tenantId), 200, { "Cache-Control": "no-store" }),
));

app.post("/v2/me/v1-migration/dismiss", tenantRoute("*", { disallowOAuth: true }, async (c, auth) =>
  c.json(await dismissV1Migration(c.env, auth.tenantId)),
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
export function registeredAppRoutes(): Array<{ method: string; path: string; allowRepoToken: boolean; handler: unknown }> {
  return app.routes.map((r) => ({
    method: r.method,
    path: r.path,
    handler: r.handler,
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
      ensureOpenRouterPrices(),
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
