import { DurableObject } from "cloudflare:workers";
import { AutoTopUp, AUTO_TOP_UP_JOB, type AutoTopUpAction, type AutoTopUpAuth } from "./auto-top-up.ts";
import { createConsoleSessionCookie } from "../../shared/console-session.ts";
import { SCAN_LOGIN_TTL_SECONDS } from "../../shared/scan-login.ts";
import { billingError, billingPatch, capConfirmation, monthlyCapControl } from "./billing-controls.ts";
import { decodeBillingCursor, readBillingActivity, validateBillingLimit } from "./billing-activity.ts";
import { recordDailyUsage, readUsageDays, readUsageByAgent } from "./tenant-usage.ts";
import { getTenantStub } from "./tenant-rpc.ts";
import { isRunReport, type RunReport } from "./pi/run-report-outbox.ts";
import { DEFAULT_LIMITS, type ChannelRuntimeConfig } from "./channels/types.ts";
export { getTenantStub } from "./tenant-rpc.ts";
import { CamelFsClient } from "./camelfs.ts";
import { deliverCmaWebhookMessage, deliverWebhookMessage, parseWebhookEvents, storedWebhookEvents } from "./webhooks.ts";
import * as cmaWebhooks from "./compat/anthropic/webhook-store.ts";
import type { CmaWebhookEvent } from "./compat/anthropic/webhook-events.ts";
import { TenantAbuseControls, assertNotManuallySuspended, isSuspensionEnforced, type AbuseIdentity, type AbuseQuotas, type AbuseStatus, type AbuseSuspendResult, type AbuseUnsuspendResult, type AbuseWorkflowRef } from "./abuse-controls.ts";
import { ABUSE_WORKFLOW_VERSION, type AbuseStopParams, type AbuseUnsuspendParams, type AbuseVmOutcome, type AbuseWorkflowRecord, type AbuseWorkflowVm } from "./abuse-workflow-record.ts";
import { durableTask, durableTaskEngine, durableTaskId, isDurableTaskEngine } from "./lib/durable-task.ts";
import { mintChannelId, mintTenantApiKey, openSecret, parseChannelTenantId, randomId, sealSecret, vaultSecret } from "./crypto.ts";
import { configJsonNeedsSealing, configJsonSealState, headerSealState, needsHeaderSealing, openConfigHeaders, sealConfigHeaders, sealConfigJson } from "./lib/tool-header-seal.ts";
import { languageInput } from "./lib/language.ts";
import { COMPAT_TIMER_RETRY_MS, COMPAT_TIMERS_PER_ALARM, compatTimerHandler } from "./lib/compat-timers.ts";
import { assertScope, canReceiveAgentToken, hasScope } from "./lib/scopes.ts";
import { readLegacyInfraCredit, type InfraCreditRecord } from "./ops-metadata.ts";
import { STARTER_CREDIT_MODEL, isInternalBilling, isStarterCreditModel, requestsDefaultModel, type PlatformBilling } from "./starter-credit.ts";
import { concreteModelId, expandModelAlias, getProviderLookupCandidates } from "./pi/models.ts";
import { assertModelNotRetired } from "./model-availability.ts";
import { fetchOpenRouterGenerationCost } from "./pi/openrouter-generation.ts";
import { recordCamelRunAnalytics } from "./analytics.ts";
import { sendOpsAlert } from "./canary.ts";
import { recordCriticalSignal } from "./critical-signal.ts";
import { BLOCK_ALERT_INTERVAL_MS, computeFundingHeadroom, reportFundingBlocked, fundingWarnings, isConfiguredFirstPartyTenant, type FundingHeadroom } from "./funding-guard.ts";
import { isProductionRuntime } from "./lib/runtime-env.ts";
import { foldAgentKey, prefixRangeEnd } from "./lib/agent-key-prefix.ts";
import { AlarmJobs, type AlarmJob, type AlarmJobOutcome } from "./lib/alarm-jobs.ts";
import { refreshVaultCredential, type VaultOAuthTokenRequest, type VaultOAuthTokenResult } from "./compat/vault-oauth.ts";
import { BROWSER_TENANT_SESSION_LIMIT_DEFAULT } from "./browser.ts";
import {
  compareSlug,
  normalizeAndValidateSkill,
  selectSkillsBySelectors,
  type SkillRecord,
  type SkillSummary,
  type SkillUpsertInput,
} from "./skills.ts";
import {
  ApiError,
  CONSOLE_SESSION_KEY_NAME,
  SCAN_LOGIN_SESSION_KEY_NAME,
  accountSettingsPatch,
  extractApiError,
  isConsoleSignInKeyName,
  normalizeCompactOnIdleConfig,
  type AccountSettingsPatch,
  type AgentUpsertInput,
  type AuthContext,
  type ChannelWebhookSettings,
  type Env,
  type DeclaredModelSpec,
  type ProviderApiStyle,
  type ProviderCredentials,
  type SetupState,
} from "./types.ts";

export interface TenantProfile {
  defaultModel: string | null;
  id: string;
  name: string;
  tier: string;
  balanceUsd: number;
  monthlyCapUsd: number;
  concurrencyLimit: number;
  rateLimitRpm: number;
  /**
   * Open Chromium (Browser Run) sessions the tenant may hold across all its agents: the operator-set value, else
   * `BROWSER_TENANT_SESSION_LIMIT_DEFAULT` (20). `browser_open` past it is `429 browser_session_limit`.
   */
  browserSessionLimit: number;
  createdAt: number;
  /**
   * `prepaid` (every self-serve and operator_made tenant): funding is checked before work starts. `internal`: one of
   * camelAI's own products (an operator tenant). Usage is metered and settled the same way, but funding never refuses
   * work. Set explicitly (tenant creation with kind operator, register-tenant, the ops account PATCH), never inferred.
   */
  billingMode: BillingMode;
  /** For an internal tenant: whether `monthlyCapUsd` refuses work (an operator set it with confirm) or only alerts. */
  hardMonthlyCap: boolean;
}

export type BillingMode = "prepaid" | "internal";

/** One operator change to a tenant's billing, cap, limits or credit (`ops_audit`). Values are as stored, as text. */
export interface OpsAuditEntry {
  id: number;
  at: number;
  actor: string;
  action: string;
  field: string;
  oldValue: string | null;
  newValue: string | null;
  reason: string | null;
}

export interface ApiKeyView {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt: number | null;
}

interface VerifiedApiKey {
  auth: { tenantId: string; keyId: string; scopes: string[] };
  isConsoleSignInKey: boolean;
  isLegacyConsoleKeyCandidate: boolean;
}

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

interface AgentListEntry {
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

interface AgentListOptions {
  order?: "recent" | "id";
  limit?: number;
  cursor?: string;
  prefix?: string;
  definitionId?: string;
}
interface AgentListPage {
  agents: Array<AgentListEntry & { failedRuns24h: number }>;
  nextCursor?: string;
  total: number;
  failures24h: { runs: number; agents: number };
}

export interface RepoRecord {
  repoId: string;
  name: string;
  lineage: string;
  defaultRef: string;
  commit: string;
  createdAt: number;
  /** The agent this repo was provisioned for: its deletion deletes the repo when nothing else uses it. */
  ownerAgentId?: string;
}

export interface WebhookView {
  id: string;
  url: string;
  events: string[] | null;
  enabled: boolean;
  createdAt: number;
  lastDelivery?: WebhookDelivery | null;
  lastSuccessAt?: number | null;
  consecutiveFailures?: number;
}

/** A stored `events_json` through `storedWebhookEvents`; JSON that does not parse is unusable too (V2-L20). */
function readWebhookEvents(json: string): string[] | null {
  try {
    return storedWebhookEvents(JSON.parse(json));
  } catch {
    return null;
  }
}

/** A webhook's latest delivery attempt as `GET /v2/webhooks` reports it (V2-L12). `error` is a fixed code, never text. */
export interface WebhookDelivery {
  at: number;
  eventId: string;
  eventType: string;
  ok: boolean;
  status: number | null;
  error: `http_${number}` | "timeout" | "redirect" | "invalid_webhook_url" | "network" | null;
  attempt: number;
  durationMs: number;
}

export interface WebhookDeliveryResult extends WebhookDelivery {
  webhookId: string;
  url?: string;
}

export type WebhookPatch = Partial<Pick<WebhookView, "url" | "events" | "enabled">>;

type WebhookViewRow = {
  id: string;
  url: string;
  events_json: string;
  enabled: number;
  created_at: number;
  last_delivery_json: string | null;
  last_success_at: number | null;
  consecutive_failures: number;
};

const webhookViewColumns = "id, url, events_json, enabled, created_at, last_delivery_json, last_success_at, consecutive_failures";

type WebhookTargetRow = {
  id: string;
  url: string;
  events_json: string;
  sealed_secret: string;
  last_delivery_at: number | null;
  last_success_at: number | null;
};

const webhookTargetColumns = "id, url, events_json, sealed_secret, last_delivery_at, last_success_at";

export interface WebhookTargetRecord {
  id: string;
  url: string;
  events: string[];
  sealedSecret: string;
  /** When the latest delivery was recorded and when one last worked (V2-L12); absent from TenantDOs before it. */
  lastDeliveryAt?: number | null;
  lastSuccessAt?: number | null;
}

export interface ChannelView {
  id: string;
  kind: string;
  name: string;
  definition: string | null;
  outboundUrl: string | null;
  /** Whether an http or legacy webhook channel has a signing secret. */
  hasSecret?: boolean;
  webhookSettings?: ChannelWebhookSettings;
  createdAt: number;
  /** Adapter channels (telegram, slack, email, and http created with a scope): their adapter. Legacy rows: absent. */
  adapter?: string;
  scope?: ChannelRuntimeConfig["scope"];
  keyTemplate?: string;
  access?: ChannelRuntimeConfig["access"];
  limits?: ChannelRuntimeConfig["limits"];
  settings?: Record<string, unknown>;
  account?: Record<string, string>;
  status?: ChannelRuntimeConfig["status"];
  statusReason?: string;
  /** Masked credentials, e.g. `{ botToken: "1234:…abcd" }`; never the values. */
  credentials?: Record<string, string>;
  /** The existing agent (its id) every conversation goes to, instead of agents made from `definition` (#1388). */
  agent?: string;
}

export interface ChannelInternalRecord extends ChannelView {
  tenantId: string;
  agentConfigJson: string;
  sealedSecret: string | null;
}

export interface ChannelCreateInput {
  id?: string;
  kind?: string;
  name?: string;
  definition?: string;
  agentConfig?: AgentUpsertInput;
  outboundUrl?: string;
  secret?: string;
  webhookSettings?: ChannelWebhookSettings;
  /** Set by worker/src/channels.ts for adapter channels, after it checked the credentials with the platform. */
  adapterRecord?: ChannelAdapterRecord;
  /** The id the adapter's webhook was registered with (minted for this tenant before the row exists). */
  preassignedId?: string;
  /** An existing agent's id: every conversation goes to it (#1388). Adapter channels only; the Worker checks it. */
  agentId?: string;
}

/** The adapter columns of a channel row, sealed values already sealed. */
export interface ChannelAdapterRecord {
  adapter: string;
  scope: ChannelRuntimeConfig["scope"];
  keyTemplate?: string;
  access: ChannelRuntimeConfig["access"];
  limits: ChannelRuntimeConfig["limits"];
  settings: Record<string, unknown>;
  account: Record<string, string>;
  status: ChannelRuntimeConfig["status"];
  statusReason?: string;
  sealedCredentials: string | null;
  sealedWebhookSecret: string | null;
  maskedCredentials: Record<string, string>;
}

export interface V1MigrationClaim {
  v1Tenant: string;
  /** The owning v2 tenant; null for an excluded v1 account. */
  v2Tenant: string | null;
  /** `claiming` until applied, `done` after, `manual` when migrated by hand before this flow, `excluded` for abuse. */
  state: "claiming" | "done" | "manual" | "excluded";
  at: number;
  /** True only for the caller that holds the claim's lease and must apply it now. */
  apply: boolean;
}

type V1MigrationRow = {
  v1_tenant: string;
  v2_tenant: string | null;
  state: string;
  at: number;
  matched_by: string | null;
  lease_until: number | null;
  summary_json: string | null;
};

export interface V1MigrationNoticeEntry {
  v1Tenant: string;
  at: number;
  creditUsd: number;
  definitions: number;
  agents: number;
  schedules: number;
  channels: number;
  /** Definitions kept without a model because their v1 model has no v2 equivalent. */
  modelsToChoose: string[];
  /** What to set up again because its secrets did not move: MCP servers with tokens, channels, webhooks. */
  secretsToReenter: string[];
  providerKeys: string[];
}

export interface V1MigrationNotice {
  entries: V1MigrationNoticeEntry[];
  dismissedAt: number | null;
}

export const CONSOLE_ACCOUNTS_DO_NAME = "__console_accounts__";
/**
 * Where #1510's TenantDO kept the first API-key run (KV, `{ at, credential, runId }`) before it moved to
 * `tenant_profile.first_api_key_run_at`. An object that wrote it is migrated once, at its next start (`ensureSql`).
 */
const LEGACY_FIRST_API_RUN_KV = "first_api_run";

/**
 * An account's first run started with its own API key or an agent token (`TenantDO.getFirstApiRun`): the same record
 * as `GET /v2/settings` `firstApiKeyRunAt`. `credential` is null for a mark written before it was kept.
 */
export interface FirstApiRun {
  at: number;
  credential: "api_key" | "agent_token" | null;
}

export interface OpsRegisteredTenant {
  tenantId: string;
  name: string | null;
  kind: "self_serve" | "operator_made" | "operator";
  signIn: "github" | "google" | "email" | null;
  email: string | null;
  login: string | null;
  signupSource?: { ref?: string; referrer?: string } | null;
  createdAt: number;
  updatedAt: number;
}

export interface TenantOpsSnapshot {
  starterCredit?: { grantedUsd: number; usedUsd: number; remainingUsd: number; allowedModel: string } | null;
  profile: TenantProfile;
  busyAgents: number;
  activeLeaseAgentIds: string[];
  totalAgents: number;
  configuredModels?: Array<{
    model: string;
    count: number;
  }>;
  featureCounts?: Record<string, number>;
  earliestUsageAt?: number | null;
  agentsRanCurrent?: number;
  agentsRanPrevious?: number;
  endUsersCurrent?: number;
  endUsersPrevious?: number;
  topAgentUsage?: Array<{
    agentId: string;
    agentKey: string;
    model: string;
    deleted: boolean;
    responses: number;
    activeDays: number;
    lastAt: number;
    endUsers: number;
  }>;
  agents: Array<{
    id: string;
    key: string;
    model: string;
    repoId: string | null;
    branch: string;
    definition: string | null;
    running: boolean;
    createdAt: number;
    updatedAt: number;
  }>;
  usageDaily: Array<{
    day: string;
    model: string;
    runsCount: number;
    ownKeyRuns?: number;
    inputTokens: number;
    outputTokens: number;
    vmMs: number;
    agentMs?: number;
    costUsd: number;
  }>;
  ledger: Array<{
    id: string;
    refId: string;
    amountUsd: number;
    kind: string;
    note: string | null;
    createdAt: number;
  }>;
  ledgerSummary: {
    purchasedUsd: number;
    grantedUsd: number;
    refundedUsd: number;
    usageUsd: number;
    firstTopupAt: number | null;
    stripePurchasesOnly?: true;
  };
  providers: string[];
  channels: Array<{ kind: string; name: string }>;
  counts: {
    apiKeys: number;
    definitions: number;
    repos: number;
    webhooks: number;
    channels: number;
  };
}

/** The window-dependent part of `TenantOpsSnapshot` (`TenantDO.opsWindowStats`). */
export type OpsWindowStats = Required<Pick<TenantOpsSnapshot,
  "agentsRanCurrent" | "agentsRanPrevious" | "endUsersCurrent" | "endUsersPrevious" | "topAgentUsage">>;

/**
 * The ops rollup RPC this code answers (`ops-rollup.ts`): 1 = `getOpsRollup`. The rollup Workflow asks
 * `opsRollupSupport()` first; an object still on code from before (deferred updates, up to a day) has no such method
 * and is read with the older `getOpsSnapshot`, once per window.
 */
export const OPS_ROLLUP_VERSION = 1;

/** One window the rollup captures, in the slot's clock (`parseAdminWindow(days, asOf)`). */
export interface OpsRollupWindow { days: number; currentFromMs: number; currentUntilMs: number; previousFromMs: number }

/** What `getOpsRollup` returns: the snapshot for its first window, the stats of every window, usage since a day. */
export interface OpsRollupCapture {
  snapshot: TenantOpsSnapshot;
  windows: Record<string, OpsWindowStats>;
}

/** Failed generation-cost lookups (about 4 minutes of backoff) before a pending cost is unresolved and its model paused. */
export const PENDING_COST_UNRESOLVED_ATTEMPTS = 7;

type SealedProviderRow = {
  provider: string;
  sealed_api_key: string;
  base_url: string | null;
  model_aliases_json: string | null;
  sealed_headers_json?: string | null;
  api_style?: string | null;
  model_specs_json?: string | null;
  scope?: string | null;
};

function extractAgentFeatureKeys(input: {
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

/**
 * Pruning `usage` ledger rows is OFF by default: GET /v2/billing pages a tenant's whole ledger
 * regardless of age, so pruning would take old usage rows out of its history. Turn it on
 * once customer-visible history is served from the aggregates (or a retention is agreed); the
 * totals, per-agent counts and usage_daily never depend on a pruned row either way.
 */
const LEDGER_USAGE_PRUNE_ENABLED = false;
/** `usage` ledger rows older than this are pruned when LEDGER_USAGE_PRUNE_ENABLED; funding rows never are. */
const LEDGER_USAGE_RETENTION_MS = 90 * 86_400_000;
/** Rows one prune pass deletes; getOpsSnapshot runs one pass, so a backlog drains over ops loads. */
const LEDGER_PRUNE_BATCH_ROWS = 5_000;
/** Longest `lookbackDays` getOpsSnapshot accepts (730); daily aggregates past it are pruned. */
const OPS_DAILY_RETENTION_DAYS = 730;
const USAGE_AGENT_RETENTION_DAYS = 400;
// Before #1327, self-serve console signups used the default key that initTenant created at the profile's timestamp.
const LEGACY_CONSOLE_KEY_CUTOFF = Date.UTC(2026, 11, 2);

function parseAgentUsageNote(note: string): { agentKey: string; agentId: string } | null {
  const match = /^Agent (.+) \(([^()]+)\)$/.exec(note);
  if (!match) return null;
  return { agentKey: match[1]!, agentId: match[2]! };
}

export function legacyGithubMissingEmail(account: { id: string; tenantId: string }): ApiError {
  console.warn({ code: "legacy_github_missing_email", accountId: account.id, tenantId: account.tenantId });
  return new ApiError(409, "account_link_required", "This legacy GitHub account has no email on file. Email support@camelai.com for one-time account linking.");
}

export function platformCreditReserve(env: Env, tenantId: string) {
  if (tenantId === env.BUILDER_CUTOVER_CREDIT_TENANT_ID) {
    return { prefix: "builder-cutover-reserve:", note: "Temporary Camel Bots cutover credit reserve", code: "builder_credit_reserve" };
  }
  if (env.APP_RUNTIME_CREDIT_TENANT_IDS?.split(",").includes(tenantId)) {
    return { prefix: "app-runtime-reserve:", note: "App platform runtime credit reserve", code: "app_runtime_credit_reserve" };
  }
  return null;
}

/**
 * MONEY: admission for a run on the tenant's own provider key (BYOK). Tokens cost $0 but the run still burns platform
 * infrastructure (agent time and VM), so it needs platform balance or infra credit above zero, like a platform-paid run
 * needs balance. Pass `balanceUsd` when the caller already has it. Throws `insufficient_credits` (402) otherwise. The
 * settlement clamp in settleUsage stays as the backstop for a run that outlasts its funds.
 */
export async function assertByokInfraFunds(env: Env, tenantId: string, balanceUsd?: number): Promise<void> {
  const stub = getTenantStub(env, tenantId);
  const balance = balanceUsd ?? (await stub.getProfile())?.balanceUsd ?? 0;
  if (balance > 0) return;
  const infra = await stub.getInfraCredit().catch(() => null);
  if ((infra?.remainingUsd ?? 0) > 0) return;
  // Internal (operator) tenants are never refused for funding; the profile is read only on this refusal path.
  if (isInternalBilling(await stub.getProfile(), !!platformCreditReserve(env, tenantId))) return;
  const error = new ApiError(
    402,
    "insufficient_credits",
    "Tenant balance and infra credit are exhausted. Runs on your own provider key still pay for agent time and VM compute: top up credits.",
  );
  await reportFundingBlocked(env, error, { tenantId, billing: "byok", surface: "byok_infra" });
  throw error;
}

function roundUsd(value: number): number {
  return Number(value.toFixed(8));
}

export function isScanLoginTenantId(tenantId: string): boolean {
  return /^tnt_scan_[a-f0-9]{32}$/.test(tenantId);
}

const MAX_SLOT_RENEW_TTL_MS = 30 * 60_000;
const SLOT_RELEASE_TOMBSTONE_MS = 15 * 60_000;

/** One facade document (an agent version, an environment, a session) and how many one namespace may hold. */
const COMPAT_DOC_MAX_BYTES = 512 * 1024;
const COMPAT_DOCS_PER_NAMESPACE = 100_000;


interface ChannelRow {
  id: string;
  kind: string;
  name: string;
  definition_slug: string | null;
  agent_config_json: string;
  outbound_url: string | null;
  sealed_secret: string | null;
  webhook_settings_json: string | null;
  created_at: number;
  adapter: string | null;
  adapter_json: string | null;
  sealed_credentials: string | null;
  sealed_webhook_secret: string | null;
  status: string | null;
  status_reason: string | null;
  /** Added 2026-12-02 (#1388); absent from rows read before the column exists. */
  agent_id?: string | null;
}

function adapterJsonOf(record: ChannelAdapterRecord) {
  return {
    scope: record.scope,
    ...(record.keyTemplate ? { keyTemplate: record.keyTemplate } : {}),
    access: record.access,
    limits: record.limits,
    settings: record.settings,
    account: record.account,
    masked: record.maskedCredentials,
  };
}

function channelViewOf(row: ChannelRow): ChannelView {
  const base: ChannelView = {
    id: row.id,
    kind: row.kind,
    name: row.name,
    definition: row.definition_slug,
    outboundUrl: row.outbound_url,
    ...(!row.adapter || row.adapter === "http" ? { hasSecret: Boolean(row.sealed_secret) } : {}),
    ...(row.webhook_settings_json === null ? {} : { webhookSettings: JSON.parse(row.webhook_settings_json) as ChannelWebhookSettings }),
    createdAt: row.created_at,
  };
  if (!row.adapter || !row.adapter_json) return base;
  const json = JSON.parse(row.adapter_json) as ReturnType<typeof adapterJsonOf>;
  return {
    ...base,
    adapter: row.adapter,
    scope: json.scope,
    ...(json.keyTemplate ? { keyTemplate: json.keyTemplate } : {}),
    access: json.access,
    limits: json.limits,
    settings: json.settings,
    account: json.account,
    status: (row.status ?? "active") as ChannelRuntimeConfig["status"],
    ...(row.status_reason ? { statusReason: row.status_reason } : {}),
    credentials: json.masked ?? {},
    ...(row.agent_id ? { agent: row.agent_id } : {}),
  };
}

function channelRuntimeOf(row: ChannelRow, tenantId: string): ChannelRuntimeConfig {
  const json = row.adapter_json ? JSON.parse(row.adapter_json) as ReturnType<typeof adapterJsonOf> : null;
  return {
    id: row.id,
    tenantId,
    kind: row.kind,
    adapter: (row.adapter as ChannelRuntimeConfig["adapter"]) ?? null,
    name: row.name,
    definition: row.definition_slug,
    agentConfigJson: row.agent_config_json,
    scope: json?.scope ?? "thread",
    ...(json?.keyTemplate ? { keyTemplate: json.keyTemplate } : {}),
    access: json?.access ?? { mode: "anyone", allow: [], approvers: [] },
    limits: json?.limits ?? DEFAULT_LIMITS,
    settings: json?.settings ?? {},
    account: json?.account ?? {},
    status: (row.status ?? "active") as ChannelRuntimeConfig["status"],
    ...(row.status_reason ? { statusReason: row.status_reason } : {}),
    sealedCredentials: row.sealed_credentials,
    sealedWebhookSecret: row.sealed_webhook_secret,
    outboundUrl: row.outbound_url,
    sealedSecret: row.sealed_secret,
    ...(row.webhook_settings_json === null ? {} : { webhookSettings: JSON.parse(row.webhook_settings_json) as ChannelWebhookSettings }),
    createdAt: row.created_at,
    ...(row.adapter && row.agent_id ? { agent: row.agent_id } : {}),
  };
}

/**
 * TenantDO's jobs on its one alarm (`lib/alarm-jobs.ts`). Each keeps its own due time, so scheduling one never moves
 * another: before 2026-12-02 every caller set the shared alarm by hand, and `unsuspendAbuse` setting it a minute out
 * postponed a pending-cost lookup due in two seconds; facade timers (`compat_timers`) could fire a minute late.
 */
export const TENANT_ABUSE_JOB = "tenant:abuse";
export const TENANT_PENDING_COSTS_JOB = "tenant:pending-costs";
export const TENANT_COMPAT_TIMERS_JOB = "tenant:compat-timers";
export const TENANT_ALARM_JOBS = [TENANT_ABUSE_JOB, TENANT_PENDING_COSTS_JOB, TENANT_COMPAT_TIMERS_JOB] as const;
export type TenantAlarmJobId = (typeof TENANT_ALARM_JOBS)[number] | typeof AUTO_TOP_UP_JOB;
/** A job that threw runs again this much later (or sooner, when a caller asked for it while it ran). */
const TENANT_JOB_RETRY_MS = 60_000;

export class TenantDO extends DurableObject<Env> {
  private readonly autoTopUp = new AutoTopUp(this.env, this.ctx.storage, () => this.requireProfile(),
    () => this.getMonthSpendUsd(), async time => {
      // An existing attempt already owns its job. Restore a lost lookup without pulling a retry forward.
      const due = this.alarmJobs.dueAt(AUTO_TOP_UP_JOB);
      if (due === undefined || time !== undefined && (time < due || this.runningJobs.has(AUTO_TOP_UP_JOB))) {
        await this.alarmJobs.push({ id: AUTO_TOP_UP_JOB, fn: AUTO_TOP_UP_JOB, time: Math.min(time ?? Date.now(), due ?? Infinity), retry: "retry" });
      }
    }, input => this.addCreditsSync(input), auth => this.canEnableCharges(auth));

  protected canEnableCharges(_auth: AutoTopUpAuth): boolean {
    // No caller may enable charges until the founder decides who can.
    return false;
  }

  async changeAutoTopUp(auth: AutoTopUpAuth, action: AutoTopUpAction, body: unknown, requestUrl: string) {
    return this.autoTopUp.change(auth, action, body, requestUrl);
  }

  async disputeAutoTopUp() { return this.autoTopUp.dispute(); }

  async unlockAutoTopUp(actor: string, reason: string, attemptId: string | undefined, revision: number) {
    if (this.env.STRIPE_AUTO_TOP_UP !== "on") return null;
    this.requireProfile();
    const cleared = this.ctx.storage.transactionSync(() => {
      const { locked, clearedAttempt } = this.autoTopUp.unlock(revision, attemptId);
      const action = "auto_top_up_unlock";
      this.recordOpsAuditSync([{ action, field: "locked", oldValue: locked, newValue: 0 },
        ...(clearedAttempt ? [{ action, field: "unknown_attempt", oldValue: clearedAttempt, newValue: null }] : [])], actor, reason);
      return clearedAttempt;
    });
    if (cleared) await this.alarmJobs.cancel(AUTO_TOP_UP_JOB);
    return this.autoTopUp.summary();
  }

  private schemaReady = false;
  protected readonly alarmJobs = new AlarmJobs(this.ctx.storage);
  /** Jobs running in this isolate, with the earliest time a caller asked for while each ran. */
  private readonly runningJobs = new Map<string, number | null>();
  private abuseState?: TenantAbuseControls;
  private abuseInventoryStep?: Promise<{done:boolean;phase:string;objects:number;bytes:number;skipped:number;status:AbuseStatus}>;
  private textRunSchemaReady = false;
  private voiceSchemaReady = false;
  private consoleAccountsSchemaReady = false;
  private scanLoginSchemaReady = false;
  private firstApiKeyRunKnown = false;
  /** The abuse identity kind, once known, for a legacy console key (`recordFirstApiKeyRun`). */
  private legacyKeyIdentityKind?: "self_serve" | "operator_made" | "operator";
  private lastKeyTouchAt = new Map<string, number>();
  private channelMutation: Promise<unknown> = Promise.resolve();
  /** Vault OAuth refreshes running in this object, one per credential (`compat/vault-oauth.ts`). */
  private readonly vaultOAuthInFlight = new Map<string, Promise<VaultOAuthTokenResult>>();

  private ensureSql(): void {
    if (this.schemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS tenant_profile (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        tier TEXT NOT NULL DEFAULT 'pro',
        balance_usd REAL NOT NULL DEFAULT 0,
        monthly_cap_usd REAL NOT NULL DEFAULT 1000,
        concurrency_limit INTEGER NOT NULL DEFAULT 250,
        rate_limit_rpm INTEGER NOT NULL DEFAULT 6000,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT 'default',
        prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        scopes_json TEXT NOT NULL DEFAULT '["*"]',
        created_at INTEGER NOT NULL,
        last_used_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
      CREATE TABLE IF NOT EXISTS provider_keys (
        provider TEXT PRIMARY KEY,
        sealed_api_key TEXT NOT NULL,
        base_url TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS credit_ledger (
        id TEXT PRIMARY KEY,
        ref_id TEXT NOT NULL UNIQUE,
        amount_usd REAL NOT NULL,
        kind TEXT NOT NULL,
        note TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_credit_ledger_kind_created ON credit_ledger(kind, created_at);
      CREATE TABLE IF NOT EXISTS stripe_checkout_orders (
        request_id TEXT NOT NULL,
        live INTEGER NOT NULL,
        order_id TEXT NOT NULL UNIQUE,
        credit_micros INTEGER NOT NULL,
        billing_url TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (request_id, live)
      );
      CREATE TABLE IF NOT EXISTS stripe_credit_reversals (
        ref_id TEXT PRIMARY KEY,
        payment_intent TEXT NOT NULL,
        amount_cents INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_stripe_reversal_payment ON stripe_credit_reversals(payment_intent);
      CREATE TABLE IF NOT EXISTS agent_actors_daily (
        day TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        PRIMARY KEY (day, agent_id, actor)
      );
      CREATE TABLE IF NOT EXISTS usage_daily (
        day TEXT NOT NULL,
        model TEXT NOT NULL,
        runs_count INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        vm_ms INTEGER NOT NULL DEFAULT 0,
        agent_ms INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (day, model)
      );
      CREATE TABLE IF NOT EXISTS definitions (
        slug TEXT PRIMARY KEY,
        config_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS compat_docs (
        namespace TEXT NOT NULL,
        id TEXT NOT NULL,
        parent TEXT,
        doc_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (namespace, id)
      );
      CREATE INDEX IF NOT EXISTS compat_docs_by_created ON compat_docs (namespace, created_at, id);
      CREATE INDEX IF NOT EXISTS compat_docs_by_parent ON compat_docs (namespace, parent, created_at, id);
      CREATE TABLE IF NOT EXISTS compat_timers (
        namespace TEXT NOT NULL,
        id TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        PRIMARY KEY (namespace, id)
      );
      CREATE INDEX IF NOT EXISTS compat_timers_by_due ON compat_timers (due_at);
      CREATE TABLE IF NOT EXISTS skills (
        slug TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        version INTEGER NOT NULL DEFAULT 1,
        content_hash TEXT NOT NULL,
        markdown TEXT NOT NULL,
        files_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agents_index (
        id TEXT PRIMARY KEY,
        agent_key TEXT NOT NULL UNIQUE,
        token_hash TEXT NOT NULL UNIQUE,
        sealed_token TEXT NOT NULL,
        model TEXT NOT NULL,
        model_revision INTEGER NOT NULL DEFAULT 0,
        repo_id TEXT,
        branch TEXT NOT NULL DEFAULT 'refs/heads/main',
        definition_slug TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agent_run_failures (
        run_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        error_code TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_agent_run_failures_at ON agent_run_failures(at);
      CREATE INDEX IF NOT EXISTS idx_agents_token ON agents_index(token_hash);
      CREATE TABLE IF NOT EXISTS repos (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        lineage TEXT NOT NULL,
        default_ref TEXT NOT NULL DEFAULT 'refs/heads/main',
        commit_hash TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_repos_lineage ON repos(lineage);
      CREATE TABLE IF NOT EXISTS webhooks (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        events_json TEXT NOT NULL DEFAULT '["*"]',
        sealed_secret TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        definition_slug TEXT,
        agent_config_json TEXT NOT NULL DEFAULT '{}',
        outbound_url TEXT,
        sealed_secret TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS channel_deliveries (
        delivery_key TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_channel_deliveries_created ON channel_deliveries(created_at);
      CREATE TABLE IF NOT EXISTS active_leases (
        run_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS browser_session_leases (
        agent_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (agent_id, session_id)
      );
      CREATE TABLE IF NOT EXISTS rate_buckets (
        bucket_key TEXT PRIMARY KEY,
        tokens REAL NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS scoped_provider_keys (
        scope TEXT NOT NULL,
        provider TEXT NOT NULL,
        sealed_api_key TEXT NOT NULL,
        base_url TEXT,
        updated_at INTEGER NOT NULL,
        model_aliases_json TEXT,
        sealed_headers_json TEXT,
        api_style TEXT,
        PRIMARY KEY (scope, provider)
      );
      CREATE TABLE IF NOT EXISTS starter_credit (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        granted_usd REAL NOT NULL DEFAULT 0,
        used_usd REAL NOT NULL DEFAULT 0,
        allowed_model TEXT NOT NULL DEFAULT '${STARTER_CREDIT_MODEL}',
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS starter_credit_refs (
        ref_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        amount_usd REAL NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS infra_credit (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        granted_usd REAL NOT NULL DEFAULT 0,
        used_usd REAL NOT NULL DEFAULT 0,
        note TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS infra_credit_refs (
        ref_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        amount_usd REAL NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tenant_kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
    `);
    // V2-L12: keep only the latest delivery on each existing endpoint.
    const webhookColumns = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(webhooks)").toArray();
    for (const [column, type] of [
      ["last_delivery_json", "TEXT"],
      ["last_delivery_at", "INTEGER"],
      ["last_success_at", "INTEGER"],
      ["consecutive_failures", "INTEGER NOT NULL DEFAULT 0"],
    ]) {
      if (!webhookColumns.some(({ name }) => name === column)) {
        this.ctx.storage.sql.exec(`ALTER TABLE webhooks ADD COLUMN ${column} ${type}`);
      }
    }
    cmaWebhooks.ensureCmaWebhookSchema(this.ctx.storage.sql);
    // `headerSealState` of each stored config (V2-L16): the key ids that sealed its MCP and webhook header values,
    // "plain" while any is plain, "" none. NULL: written by code from before sealing, not yet checked.
    const definitionColumns = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(definitions)").toArray();
    if (!definitionColumns.some(({ name }) => name === "headers_sealed_by")) {
      this.ctx.storage.sql.exec("ALTER TABLE definitions ADD COLUMN headers_sealed_by TEXT");
    }
    const channelColumns = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(channels)").toArray();
    if (!channelColumns.some(({ name }) => name === "headers_sealed_by")) {
      this.ctx.storage.sql.exec("ALTER TABLE channels ADD COLUMN headers_sealed_by TEXT");
    }
    if (!channelColumns.some(({ name }) => name === "webhook_settings_json")) {
      this.ctx.storage.sql.exec("ALTER TABLE channels ADD COLUMN webhook_settings_json TEXT");
    }
    // Adapter channels (2026-12-01). Legacy rows keep these null. agent_id: a channel that answers as an existing
    // agent (2026-12-02, #1388).
    for (const column of ["adapter", "adapter_json", "sealed_credentials", "sealed_webhook_secret", "status", "status_reason", "agent_id"]) {
      if (!channelColumns.some(({ name }) => name === column)) {
        this.ctx.storage.sql.exec(`ALTER TABLE channels ADD COLUMN ${column} TEXT`);
      }
    }
    const providerColumns = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(provider_keys)").toArray();
    if (!providerColumns.some(({ name }) => name === "model_aliases_json")) {
      this.ctx.storage.sql.exec("ALTER TABLE provider_keys ADD COLUMN model_aliases_json TEXT");
    }
    if (!providerColumns.some(({ name }) => name === "sealed_headers_json")) {
      this.ctx.storage.sql.exec("ALTER TABLE provider_keys ADD COLUMN sealed_headers_json TEXT");
    }
    if (!providerColumns.some(({ name }) => name === "api_style")) {
      this.ctx.storage.sql.exec("ALTER TABLE provider_keys ADD COLUMN api_style TEXT");
    }
    if (!providerColumns.some(({ name }) => name === "model_specs_json")) {
      this.ctx.storage.sql.exec("ALTER TABLE provider_keys ADD COLUMN model_specs_json TEXT");
    }
    const scopedColumns = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(scoped_provider_keys)").toArray();
    if (!scopedColumns.some(({ name }) => name === "model_specs_json")) {
      this.ctx.storage.sql.exec("ALTER TABLE scoped_provider_keys ADD COLUMN model_specs_json TEXT");
    }
    // The agent a repo was provisioned for (`createRepo({ forAgent })`): its deletion deletes the repo when nothing else
    // uses it. Repos from before the column, and repos a caller created, have none and are never deleted with an agent.
    const repoColumns = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(repos)").toArray();
    if (!repoColumns.some(({ name }) => name === "owner_agent_id")) {
      this.ctx.storage.sql.exec("ALTER TABLE repos ADD COLUMN owner_agent_id TEXT");
    }
    // A repo row removed with its agent, its lineage not yet deleted (a retried step finishes it).
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS repo_lineage_deletions (
      lineage TEXT PRIMARY KEY, repo_id TEXT NOT NULL, agent_id TEXT NOT NULL, created_at INTEGER NOT NULL
    )`);
    const agentColumns = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(agents_index)").toArray();
    if (!agentColumns.some(({ name }) => name === "model_revision")) {
      this.ctx.storage.sql.exec("ALTER TABLE agents_index ADD COLUMN model_revision INTEGER NOT NULL DEFAULT 0");
    }
    if (!agentColumns.some(({ name }) => name === "key_scope")) {
      this.ctx.storage.sql.exec("ALTER TABLE agents_index ADD COLUMN key_scope TEXT");
    }
    if (!agentColumns.some(({ name }) => name === "features_json")) {
      this.ctx.storage.sql.exec("ALTER TABLE agents_index ADD COLUMN features_json TEXT");
    }
    for (const [column, type] of [
      ["last_run_id", "TEXT"], ["last_run_status", "TEXT"], ["last_run_at", "INTEGER"],
      ["last_run_error_code", "TEXT"], ["last_run_provider_error", "TEXT"], ["last_run_seq", "INTEGER NOT NULL DEFAULT 0"],
    ]) {
      if (!agentColumns.some(({ name }) => name === column)) {
        this.ctx.storage.sql.exec(`ALTER TABLE agents_index ADD COLUMN ${column} ${type}`);
      }
    }
    this.ensureAgentKeyFolded(agentColumns.some(({ name }) => name === "agent_key_lc"));
    // V2-L13: start attributing new settlements at table creation. Old usage remains unattributed.
    const sql = this.ctx.storage.sql;
    if (!sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_agent_daily'").toArray().length) {
      this.ctx.storage.transactionSync(() => {
        sql.exec(`CREATE TABLE IF NOT EXISTS usage_agent_daily (
          day TEXT NOT NULL, agent_id TEXT NOT NULL, model TEXT NOT NULL,
          runs_count INTEGER NOT NULL DEFAULT 0, own_key_runs INTEGER NOT NULL DEFAULT 0,
          input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0, vm_ms INTEGER NOT NULL DEFAULT 0,
          agent_ms INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0,
          PRIMARY KEY (day, agent_id, model)
        )`);
        sql.exec("INSERT OR IGNORE INTO tenant_kv (k, v) VALUES ('usage_by_agent_since', ?1)", String(Date.now()));
      });
    }
    // V2-L17: GET /v2/usage?agent= reads one agent's days through this index. Outside the block above so a table from
    // before it gets it too: built once, one written row per existing row. Then one written row when a settlement
    // starts a row and one when pruning removes it. A revert must keep readUsageByAgent's `GROUP BY +agent_id`.
    sql.exec("CREATE INDEX IF NOT EXISTS idx_usage_agent_daily_agent_day ON usage_agent_daily (agent_id, day)");
    const usageColumns = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(usage_daily)").toArray();
    if (!usageColumns.some(({ name }) => name === "cache_read_tokens")) {
      this.ctx.storage.sql.exec("ALTER TABLE usage_daily ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0");
    }
    if (!usageColumns.some(({ name }) => name === "own_key_runs")) {
      this.ctx.storage.sql.exec("ALTER TABLE usage_daily ADD COLUMN own_key_runs INTEGER NOT NULL DEFAULT 0");
    }
    if (!usageColumns.some(({ name }) => name === "agent_ms")) {
      this.ctx.storage.sql.exec("ALTER TABLE usage_daily ADD COLUMN agent_ms INTEGER NOT NULL DEFAULT 0");
    }
    const profileColumns = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(tenant_profile)").toArray();
    if (!profileColumns.some(({ name }) => name === "default_model")) {
      this.ctx.storage.sql.exec("ALTER TABLE tenant_profile ADD COLUMN default_model TEXT");
    }
    // Internal billing (2026-12-01): existing tenants stay prepaid until an operator marks them.
    if (!profileColumns.some(({ name }) => name === "billing_mode")) {
      this.ctx.storage.sql.exec("ALTER TABLE tenant_profile ADD COLUMN billing_mode TEXT NOT NULL DEFAULT 'prepaid'");
    }
    if (!profileColumns.some(({ name }) => name === "hard_monthly_cap")) {
      this.ctx.storage.sql.exec("ALTER TABLE tenant_profile ADD COLUMN hard_monthly_cap INTEGER NOT NULL DEFAULT 0");
    }
    if (!profileColumns.some(({ name }) => name === "limits_updated_at")) {
      this.ctx.storage.sql.exec("ALTER TABLE tenant_profile ADD COLUMN limits_updated_at INTEGER");
    }
    // #1445: a facade timer whose handler threw is retried at `retry_at`; its `due_at` (the occurrence) stays.
    const timerColumns = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(compat_timers)").toArray();
    if (!timerColumns.some(({ name }) => name === "retry_at")) {
      this.ctx.storage.sql.exec("ALTER TABLE compat_timers ADD COLUMN retry_at INTEGER");
    }
    this.adoptLegacyAutomationSchedules();
    // Browser billing (2026-12-02): null is the default cap (BROWSER_TENANT_SESSION_LIMIT_DEFAULT).
    if (!profileColumns.some(({ name }) => name === "browser_session_limit")) {
      this.ctx.storage.sql.exec("ALTER TABLE tenant_profile ADD COLUMN browser_session_limit INTEGER");
    }
    // Get started (2026-12-02, V2-L20): when a run was first started with an API key or agent token. No backfill.
    if (!profileColumns.some(({ name }) => name === "first_api_key_run_at")) {
      this.ctx.storage.sql.exec("ALTER TABLE tenant_profile ADD COLUMN first_api_key_run_at INTEGER");
    }
    // Which credential that first run used ('api_key' or 'agent_token'), for the ops new-customer alert.
    if (!profileColumns.some(({ name }) => name === "first_api_key_run_credential")) {
      this.ctx.storage.sql.exec("ALTER TABLE tenant_profile ADD COLUMN first_api_key_run_credential TEXT");
    }
    // An object that ran #1510's code alone kept the mark in KV: move it into the column once (the column wins when
    // both are set; an object runs one code version at a time and never goes back, so nothing writes the KV again).
    // `kv?`: SQLite-backed objects always have it; some unit-test storages don't.
    const legacyMark = this.ctx.storage.kv?.get<{ at?: unknown; credential?: unknown }>(LEGACY_FIRST_API_RUN_KV);
    if (legacyMark) {
      if (typeof legacyMark.at === "number" && Number.isFinite(legacyMark.at)) {
        const credential = legacyMark.credential === "api_key" || legacyMark.credential === "agent_token" ? legacyMark.credential : null;
        this.ctx.storage.sql.exec(
          `UPDATE tenant_profile SET first_api_key_run_at = ?1, first_api_key_run_credential = ?2
           WHERE id = 1 AND first_api_key_run_at IS NULL`, legacyMark.at, credential,
        );
      }
      this.ctx.storage.kv.delete(LEGACY_FIRST_API_RUN_KV);
    }
    // Get started (2026-12-02, V2-L20): 'skipped' or 'done' (PATCH /v2/settings), null before or once cleared.
    if (!profileColumns.some(({ name }) => name === "setup_state")) {
      this.ctx.storage.sql.exec("ALTER TABLE tenant_profile ADD COLUMN setup_state TEXT");
    }
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS ops_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        field TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT,
        reason TEXT
      );
      CREATE TABLE IF NOT EXISTS funding_alerts (
        key TEXT PRIMARY KEY,
        last_at INTEGER NOT NULL
      );
    `);
    this.ensureOpsAggregates();
    this.schemaReady = true;
  }

  /**
   * V2-L27: `agent_key_lc` is the key lowercased (foldAgentKey), with its own index, so `GET /v2/agents?prefix=`
   * matches keys ignoring case through an index range instead of a scan. Both agents_index inserts set it; no
   * statement changes `agent_key`. Rows with no folded key are filled at every start, through the index (a start with
   * none reads no rows): the first start on this code fills every row (two rows written per agent, once), and a start
   * after a rollback fills the rows the older code inserted without it. Folding runs in JavaScript, not SQLite's
   * lower() (ASCII only), so a backfilled row folds as a newly inserted one does.
   */
  private ensureAgentKeyFolded(hasColumn: boolean): void {
    const sql = this.ctx.storage.sql;
    if (!hasColumn) sql.exec("ALTER TABLE agents_index ADD COLUMN agent_key_lc TEXT");
    sql.exec("CREATE INDEX IF NOT EXISTS idx_agents_key_lc ON agents_index(agent_key_lc)");
    const unfolded = sql.exec<{ id: string; agent_key: string }>(
      "SELECT id, agent_key FROM agents_index WHERE agent_key_lc IS NULL",
    ).toArray();
    if (!unfolded.length) return;
    this.ctx.storage.transactionSync(() => {
      for (const row of unfolded) {
        sql.exec("UPDATE agents_index SET agent_key_lc = ?1 WHERE id = ?2", foldAgentKey(row.agent_key), row.id);
      }
    });
  }

  /**
   * Running aggregates for the ops snapshot, so /ops never scans credit_ledger on the hottest DO.
   *
   * `ledger_totals` (per kind: sum, first row time, row count) and `agent_usage_daily` (per day and
   * agent note: response rows, newest row time) are maintained by an AFTER INSERT trigger on
   * credit_ledger, so every writer, present and future, keeps them current without touching the
   * money path. Rows that predate the trigger are folded in once by `backfillOpsAggregates`
   * (rowid <= the cutoff recorded here); rows after it are the trigger's. Deleting a ledger row
   * never changes the totals, which is what lets `pruneUsageLedger` drop old usage rows.
   */
  private ensureOpsAggregates(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS ledger_totals (
        kind TEXT PRIMARY KEY,
        total_usd REAL NOT NULL DEFAULT 0,
        first_at INTEGER,
        row_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS agent_usage_daily (
        day TEXT NOT NULL,
        note TEXT NOT NULL,
        responses INTEGER NOT NULL DEFAULT 0,
        last_at INTEGER NOT NULL,
        PRIMARY KEY (day, note)
      );
      CREATE TABLE IF NOT EXISTS ops_aggregate_state (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS credit_ledger_ops_aggregates_ai AFTER INSERT ON credit_ledger BEGIN
        INSERT INTO ledger_totals (kind, total_usd, first_at, row_count)
          VALUES (NEW.kind, NEW.amount_usd, NEW.created_at, 1)
          ON CONFLICT(kind) DO UPDATE SET
            total_usd = total_usd + excluded.total_usd,
            first_at = MIN(first_at, excluded.first_at),
            row_count = row_count + 1;
        INSERT INTO agent_usage_daily (day, note, responses, last_at)
          SELECT strftime('%Y-%m-%d', NEW.created_at / 1000, 'unixepoch'), NEW.note, 1, NEW.created_at
          WHERE NEW.kind = 'usage' AND NEW.note LIKE 'Agent %(%)'
          ON CONFLICT(day, note) DO UPDATE SET
            responses = responses + 1,
            last_at = MAX(last_at, excluded.last_at);
      END;
    `);
    const state = sql.exec<{ v: string }>(`SELECT v FROM ops_aggregate_state WHERE k = 'backfill_cutoff_rowid'`).toArray();
    if (state.length === 0) {
      const maxRowid = Number(
        sql.exec<{ max_rowid: number | null }>(`SELECT MAX(rowid) AS max_rowid FROM credit_ledger`).one().max_rowid ?? 0,
      );
      sql.exec(`INSERT INTO ops_aggregate_state (k, v) VALUES ('backfill_cutoff_rowid', ?1)`, String(maxRowid));
    }
  }

  /** Folds the ledger rows that predate the aggregate trigger into the aggregates, once (a full scan, off the money path). */
  private backfillOpsAggregates(): void {
    const sql = this.ctx.storage.sql;
    const cutoffRow = sql
      .exec<{ v: string }>(`SELECT v FROM ops_aggregate_state WHERE k = 'backfill_cutoff_rowid'`)
      .toArray()[0];
    if (!cutoffRow) return;
    const cutoff = Number(cutoffRow.v);
    this.ctx.storage.transactionSync(() => {
      if (cutoff > 0) {
        sql.exec(
          `INSERT INTO ledger_totals (kind, total_usd, first_at, row_count)
           SELECT kind, COALESCE(SUM(amount_usd), 0), MIN(created_at), COUNT(*) FROM credit_ledger
           WHERE rowid <= ?1 GROUP BY kind
           ON CONFLICT(kind) DO UPDATE SET
             total_usd = total_usd + excluded.total_usd,
             first_at = MIN(COALESCE(first_at, excluded.first_at), excluded.first_at),
             row_count = row_count + excluded.row_count`,
          cutoff,
        );
        sql.exec(
          `INSERT INTO agent_usage_daily (day, note, responses, last_at)
           SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day, note, COUNT(*), MAX(created_at)
           FROM credit_ledger
           WHERE rowid <= ?1 AND kind = 'usage' AND note LIKE 'Agent %(%)'
           GROUP BY day, note
           ON CONFLICT(day, note) DO UPDATE SET
             responses = responses + excluded.responses,
             last_at = MAX(last_at, excluded.last_at)`,
          cutoff,
        );
      }
      sql.exec(`DELETE FROM ops_aggregate_state WHERE k = 'backfill_cutoff_rowid'`);
    });
  }

  /**
   * Drops `usage` ledger rows older than LEDGER_USAGE_RETENTION_MS in one bounded batch, and
   * agent_actors_daily days past the longest ops lookback. The balance is `tenant_profile.balance_usd`,
   * kept per charge; the kind totals and per-agent counts live in the aggregates; usage_daily keeps the
   * per-day cost. A pruned row is needed by none of them. Funding rows (topup, purchase, grant, refund)
   * are never pruned: they are few and the ops ledger lists them. Settlement replays are deduplicated
   * on ref_id, so retention must outlast any retry window: 90 days does, by far.
   */
  private pruneUsageLedger(now: number): void {
    const sql = this.ctx.storage.sql;
    if (LEDGER_USAGE_PRUNE_ENABLED) {
      const before = now - LEDGER_USAGE_RETENTION_MS;
      sql.exec(
        `DELETE FROM credit_ledger WHERE rowid IN (
           SELECT rowid FROM credit_ledger WHERE kind = 'usage' AND created_at < ?1 ORDER BY created_at ASC LIMIT ?2
         )`,
        before,
        LEDGER_PRUNE_BATCH_ROWS,
      );
    }
    const oldestDay = new Date(now - OPS_DAILY_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
    sql.exec(`DELETE FROM agent_actors_daily WHERE day < ?1`, oldestDay);
    sql.exec(`DELETE FROM agent_usage_daily WHERE day < ?1`, oldestDay);
    const oldestUsageDay = new Date(now - USAGE_AGENT_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10);
    sql.exec(`DELETE FROM usage_agent_daily WHERE day < ?1`, oldestUsageDay);
  }

  /**
   * True when this object never held a tenant (no tenant_profile table). It only reads sqlite_master, so credential
   * checks addressed to a made-up tenant id (forged API keys and agent tokens on any route) return without creating
   * the schema. A real tenant's object has the table, and its checks still run ensureSql and its migrations.
   */
  private neverInitialized(): boolean {
    if (this.schemaReady) return false;
    return this.ctx.storage.sql
      .exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tenant_profile' LIMIT 1`)
      .toArray().length === 0;
  }

  private readProfileOrNull(): TenantProfile | null {
    this.ensureSql();
    const row = this.ctx.storage.sql
      .exec<{
        tenant_id: string;
        name: string;
        tier: string;
        balance_usd: number;
        monthly_cap_usd: number;
        concurrency_limit: number;
        rate_limit_rpm: number;
        created_at: number;
        billing_mode: string | null;
        hard_monthly_cap: number | null;
        default_model: string | null;
        browser_session_limit?: number | null;
        first_api_key_run_at?: number | null;
      }>(`SELECT * FROM tenant_profile WHERE id = 1`)
      .toArray()[0];
    if (!row) return null;
    if (isScanLoginTenantId(row.tenant_id) && this.scanLoginAccountStatus() === "removed") return null;
    this.firstApiKeyRunKnown = row.first_api_key_run_at != null;
    return {
      defaultModel: row.default_model,
      id: row.tenant_id,
      name: row.name,
      tier: row.tier,
      balanceUsd: Number(row.balance_usd),
      monthlyCapUsd: Number(row.monthly_cap_usd),
      concurrencyLimit: Number(row.concurrency_limit),
      rateLimitRpm: Number(row.rate_limit_rpm),
      browserSessionLimit: row.browser_session_limit === null || row.browser_session_limit === undefined ? BROWSER_TENANT_SESSION_LIMIT_DEFAULT : Number(row.browser_session_limit),
      createdAt: Number(row.created_at),
      billingMode: row.billing_mode === "internal" ? "internal" : "prepaid",
      hardMonthlyCap: Number(row.hard_monthly_cap ?? 0) === 1,
    };
  }

  private requireProfile(): TenantProfile {
    const profile = this.readProfileOrNull();
    if (!profile) {
      throw new ApiError(404, "tenant_not_found", "Tenant not found");
    }
    return profile;
  }

  /**
   * The account's first run started with an API key or agent token, not the console's own sign-in key (V2-L20). One
   * row written per account, ever. `readProfileOrNull`, which every run authorization calls, sets the flag from the
   * column, so later runs run no statement for it, an evicted object included. A legacy console key reads the
   * identity kind once per object life while the fact is unset (a reclassification shows after the object restarts).
   */
  private recordFirstApiKeyRun(credential: "agent_token" | VerifiedApiKey): void {
    if (this.firstApiKeyRunKnown) return;
    if (credential !== "agent_token") {
      if (credential.isConsoleSignInKey) return;
      if (credential.isLegacyConsoleKeyCandidate) {
        const kind = this.legacyKeyIdentityKind ?? this.abuseControls().identityKind();
        if (kind === null) return;
        this.legacyKeyIdentityKind = kind;
        if (kind === "self_serve") return;
      }
    }
    this.ctx.storage.sql.exec(
      `UPDATE tenant_profile SET first_api_key_run_at = ?1, first_api_key_run_credential = ?2
       WHERE id = 1 AND first_api_key_run_at IS NULL`,
      Date.now(), credential === "agent_token" ? "agent_token" : "api_key",
    );
    this.firstApiKeyRunKnown = true;
  }

  private pruneExpiredLeases(now = Date.now()): void {
    this.ctx.storage.sql.exec(`DELETE FROM active_leases WHERE expires_at <= ?1`, now);
  }

  private countBusyAgents(now = Date.now()): number {
    this.pruneExpiredLeases(now);
    const rows = this.ctx.storage.sql
      .exec<{ cnt: number }>(`SELECT COUNT(DISTINCT agent_id) AS cnt FROM active_leases`)
      .toArray();
    return Number(rows[0]?.cnt ?? 0);
  }

  // ---- 1. Tenant Lifecycle & Auth ----

  async initTenant(input: {
    tenantId: string;
    name: string;
    tier?: string;
    initialCreditsUsd?: number;
    initialStarterCreditUsd?: number;
    starterCreditModel?: string;
    /** BYOK infra (VM time) starter credit, granted in the same transaction that creates the tenant. */
    initialInfraCreditUsd?: number;
    monthlyCapUsd?: number;
    concurrencyLimit?: number;
    rateLimitRpm?: number;
    keyId: string;
    keyPrefix: string;
    keyHash: string;
    consoleSession?: boolean;
    /** `internal` only for a tenant created as kind operator (one of camelAI's own products). */
    billingMode?: BillingMode;
  }): Promise<TenantProfile> {
    this.ensureSql();
    const now = Date.now();
    const initialCredits = Number(input.initialCreditsUsd ?? 0);
    const initialStarterCredit = roundUsd(Number(input.initialStarterCreditUsd ?? 0));
    if (!Number.isFinite(initialStarterCredit) || initialStarterCredit < 0 || !isStarterCreditModel(input.starterCreditModel ?? STARTER_CREDIT_MODEL)) {
      throw new ApiError(400, "invalid_request", `Starter credit requires a non-negative amount and model ${STARTER_CREDIT_MODEL}`);
    }
    const initialInfraCredit = roundUsd(Number(input.initialInfraCreditUsd ?? 0));
    if (!Number.isFinite(initialInfraCredit) || initialInfraCredit < 0) {
      throw new ApiError(400, "invalid_request", "`initialInfraCreditUsd` must be a non-negative number");
    }

    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `INSERT INTO tenant_profile (id, tenant_id, name, tier, balance_usd, monthly_cap_usd, concurrency_limit, rate_limit_rpm, created_at, billing_mode)
         VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
        input.tenantId,
        input.name,
        input.tier ?? "pro",
        initialCredits,
        input.monthlyCapUsd ?? 1000,
        input.concurrencyLimit ?? 250,
        input.rateLimitRpm ?? 6000,
        now,
        input.billingMode === "internal" ? "internal" : "prepaid",
      );
      this.ctx.storage.sql.exec(
        `INSERT INTO api_keys (id, name, prefix, key_hash, scopes_json, created_at)
         VALUES (?1, ?5, ?2, ?3, '["*"]', ?4)`,
        input.keyId,
        input.keyPrefix,
        input.keyHash,
        now,
        input.consoleSession ? CONSOLE_SESSION_KEY_NAME : "default",
      );
      if (initialCredits !== 0) {
        this.ctx.storage.sql.exec(
          `INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at)
           VALUES (?1, 'initial_grant', ?2, 'grant', 'Initial tenant credits', ?3)`,
          randomId("led", 8),
          initialCredits,
          now,
        );
      }
      // Commit both signup grants with the tenant so concurrent attempts cannot miss or repeat them.
      if (initialStarterCredit > 0) {
        this.ctx.storage.sql.exec(
          `INSERT INTO starter_credit (id, granted_usd, allowed_model, note, created_at, updated_at)
           VALUES (1, ?1, ?2, 'Self-serve starter credit', ?3, ?3)`, initialStarterCredit, STARTER_CREDIT_MODEL, now,
        );
        this.ctx.storage.sql.exec(
          `INSERT INTO starter_credit_refs (ref_id, kind, amount_usd, created_at) VALUES ('initial_starter_grant', 'grant', ?1, ?2)`,
          initialStarterCredit, now,
        );
      }
      if (initialInfraCredit > 0) {
        this.applyInfraCreditGrantSync(initialInfraCredit, "initial_infra_grant", "Initial BYOK infra credit", now);
      }
      // A tenant created here is new: there is no legacy R2 record to import.
      this.ctx.storage.sql.exec(
        `INSERT OR IGNORE INTO tenant_kv (k, v) VALUES ('infra_credit_imported', ?1)`,
        String(now),
      );
    });

    this.lastKeyTouchAt.set(input.keyId, now);
    return this.requireProfile();
  }

  private readStarterCredit() {
    const row = this.ctx.storage.sql.exec<{ granted_usd: number; used_usd: number; allowed_model: string }>(
      "SELECT granted_usd, used_usd, allowed_model FROM starter_credit WHERE id = 1",
    ).toArray()[0];
    return row ? {
      grantedUsd: row.granted_usd, usedUsd: row.used_usd,
      remainingUsd: roundUsd(Math.max(0, row.granted_usd - row.used_usd)), allowedModel: row.allowed_model,
    } : null;
  }

  getMonthSpendUsd(now = Date.now()): number {
    this.ensureSql();
    const firstDay = new Date(now).toISOString().slice(0, 7) + "-01";
    return roundUsd(this.ctx.storage.sql.exec<{ total: number }>(
      "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM usage_daily WHERE day >= ?1", firstDay,
    ).one().total);
  }

  private starterOnly(profile: TenantProfile, starterCreditUsd: number) {
    return profile.balanceUsd <= 0 && starterCreditUsd > 0 && profile.billingMode !== "internal" && !platformCreditReserve(this.env, profile.id);
  }

  private starterModelSettings(profile: TenantProfile, workerDefault = this.env.DEFAULT_MODEL) {
    const starter = this.readStarterCredit();
    const starterCreditUsd = starter?.remainingUsd ?? 0;
    const starterCreditModel = starter?.allowedModel ?? STARTER_CREDIT_MODEL;
    const platformDefaultModel = expandModelAlias("camelrun/default", { DEFAULT_MODEL: workerDefault });
    const defaultModel = profile.defaultModel
      ? expandModelAlias(profile.defaultModel, { DEFAULT_MODEL: workerDefault })
      : this.starterOnly(profile, starterCreditUsd) ? starterCreditModel : platformDefaultModel;
    return { starterCreditUsd, starterCreditModel, defaultModel, accountDefaultModel: profile.defaultModel, platformDefaultModel };
  }

  async getSettings() {
    const profile = this.requireProfile();
    const settings = this.starterModelSettings(profile);
    const starterOnly = this.starterOnly(profile, settings.starterCreditUsd);
    const defaultModelBlockedByStarterCredit = starterOnly && settings.accountDefaultModel !== null &&
      settings.defaultModel !== settings.starterCreditModel &&
      !this.findSealedProviderRow(getProviderLookupCandidates(this.env, settings.defaultModel).candidates);
    const agents = this.ctx.storage.sql.exec<{ followDefault: number; ownModel: number; ownModelInKeySet: number }>(
      `SELECT COUNT(*) FILTER (WHERE model = 'camelrun/default') AS followDefault,
              COUNT(*) FILTER (WHERE model <> 'camelrun/default') AS ownModel,
              COUNT(*) FILTER (WHERE model <> 'camelrun/default' AND key_scope IS NOT NULL) AS ownModelInKeySet
       FROM agents_index`,
    ).one();
    const { setup_state, first_api_key_run_at } = this.ctx.storage.sql.exec<{ setup_state: string | null; first_api_key_run_at: number | null }>(
      "SELECT setup_state, first_api_key_run_at FROM tenant_profile WHERE id = 1",
    ).one();
    const setup: SetupState | null = setup_state === "skipped" || setup_state === "done" ? setup_state : null;
    if (first_api_key_run_at !== null) this.firstApiKeyRunKnown = true;
    return {
      agents,
      defaultModelBlockedByStarterCredit,
      ...(starterOnly && { starterCreditModel: settings.starterCreditModel }),
      defaultModel: settings.accountDefaultModel,
      platformDefaultModel: settings.platformDefaultModel,
      effectiveDefaultModel: settings.defaultModel,
      setup,
      firstApiKeyRunAt: first_api_key_run_at,
    };
  }

  async patchSettings(patch: AccountSettingsPatch) {
    this.requireProfile();
    const { defaultModel, setup } = accountSettingsPatch(patch);
    assertModelNotRetired(defaultModel, this.env);
    this.ctx.storage.transactionSync(() => {
      if (defaultModel !== undefined) {
        this.ctx.storage.sql.exec("UPDATE tenant_profile SET default_model = ?1 WHERE id = 1", defaultModel);
      }
      if (setup !== undefined) {
        this.ctx.storage.sql.exec("UPDATE tenant_profile SET setup_state = ?1 WHERE id = 1", setup);
      }
    });
    return this.getSettings();
  }

  async updateSettings(patch: { defaultModel?: string | null }) {
    return this.patchSettings(patch);
  }

  async getMe(): Promise<{
    starterCreditUsd: number;
    starterCreditModel: string;
    defaultModel: string;
    accountDefaultModel?: string | null;
    platformDefaultModel?: string;
    tenantId: string;
    tenant: string;
    name: string;
    balanceUsd: number;
    tier: string;
    busyAgents: { active: number; limit: number };
  }> {
    const p = this.requireProfile();
    return {
      tenantId: p.id,
      tenant: p.id,
      ...this.starterModelSettings(p),
      name: p.name,
      balanceUsd: p.balanceUsd,
      tier: p.tier,
      busyAgents: {
        active: this.countBusyAgents(),
        limit: p.concurrencyLimit,
      },
    };
  }

  async getProfile(): Promise<(TenantProfile & PlatformBilling & {
    defaultModel: string;
    effectiveDefaultModel?: string;
    starterCreditModel: string;
    accountDefaultModel?: string | null;
    platformDefaultModel?: string;
  }) | null> {
    if (this.neverInitialized()) return null;
    const profile = this.readProfileOrNull();
    if (!profile) return null;
    const settings = this.starterModelSettings(profile);
    return {
      ...profile,
      ...settings,
      // A rolled-back Decisions Worker uses this field for its starter/platform routing.
      defaultModel: this.starterOnly(profile, settings.starterCreditUsd) ? settings.starterCreditModel : settings.platformDefaultModel,
      effectiveDefaultModel: settings.defaultModel,
      monthSpendUsd: this.getMonthSpendUsd(),
    };
  }

  private abuseControls(): TenantAbuseControls {
    this.ensureSql();
    return this.abuseState ??= new TenantAbuseControls(this.ctx.storage, this.env, () => this.requireProfile());
  }

  private async ensureAbuseIdentity():Promise<TenantAbuseControls> {
    const controls=this.abuseControls();
    if(!controls.hasIdentity()) {
      const tenantId = this.requireProfile().id;
      if (isScanLoginTenantId(tenantId) && this.scanLoginAccountStatus() === "active") {
        // Dedicated scan accounts stay out of the signup directory and use normal new-tenant admission.
        controls.configure({ kind: "self_serve", email: null, verified: false, provider: null });
      } else {
        const identity = await getTenantStub(this.env, CONSOLE_ACCOUNTS_DO_NAME).getAbuseRegistration(tenantId);
        if (identity === undefined) throw new Error("Abuse registration temporarily unavailable");
        controls.configure(identity ?? { kind: "operator_made", email: null, verified: false, provider: null });
      }
    }
    controls.expireStorageReservations();
    await this.scheduleAbuseStorageMaintenance(controls);
    return controls;
  }

  private async scheduleAbuseStorageMaintenance(controls:TenantAbuseControls):Promise<void> {
    const next=this.abuseStorageMaintenanceAt(controls);
    if(next!==null) await this.scheduleJob(TENANT_ABUSE_JOB,next);
  }

  private abuseStorageMaintenanceAt(controls:TenantAbuseControls):number|null {
    const expiry=controls.nextStorageReservationExpiry();
    const reconcile=controls.storageReconciliationKeys(1).length>0;
    if(expiry===null && !reconcile) return null;
    return Math.max(Date.now()+1000,Math.min(expiry??Infinity,reconcile?Date.now()+60_000:Infinity));
  }

  /**
   * Run job `id` no later than `at`. An earlier due time wins; a job running now takes the request into the time it
   * reschedules itself to, so a request made while it runs is never lost.
   */
  private async scheduleJob(id:TenantAlarmJobId,at:number):Promise<void> {
    if(this.runningJobs.has(id)) {
      const asked=this.runningJobs.get(id);
      this.runningJobs.set(id,asked==null?at:Math.min(asked,at));
      return;
    }
    const due=this.alarmJobs.dueAt(id);
    if(due!==undefined && due<=at) return;
    await this.alarmJobs.push({id,fn:id,time:at,retry:"retry"});
  }

  /** Make every TenantDO job due now, as the shared alarm ran them all before (test fixtures drive the alarm by hand). */
  protected async makeAlarmJobsDue():Promise<void> {
    for(const id of TENANT_ALARM_JOBS) await this.alarmJobs.push({id,fn:id,time:Date.now(),retry:"retry"});
  }

  /**
   * Whether this account may run mock/* models on a production runtime: only an operator-made account (created by an
   * operator through the admin API, as the ops account report classifies it), e.g. the production smoke probe.
   */
  async mockModelsAllowed():Promise<boolean> {
    if(!this.readProfileOrNull()) return false;
    return (await this.ensureAbuseIdentity()).identityKind()==="operator_made";
  }

  async getAbuseRegistration(tenantId:string):Promise<AbuseIdentity|null|undefined> {
    this.ensureConsoleAccountTables();
    const row=this.ctx.storage.sql.exec<{kind:string;email:string|null;sign_in:string|null}>("SELECT kind,email,sign_in FROM ops_tenants WHERE tenant_id=?",tenantId).toArray()[0];
    if(!row) return null;
    return {kind:row.kind==="self_serve"?"self_serve":"operator_made",email:row.email,verified:false,provider:row.sign_in==="github"?"github":row.sign_in==="google"?"google":row.sign_in==="email"?"password":null};
  }

  /** Advances a bounded inventory page. Safe to retry after an interrupted operator request. */
  async inventoryAbuseStorage():Promise<{done:boolean;phase:string;objects:number;bytes:number;skipped:number;status:AbuseStatus}> {
    if(this.abuseInventoryStep) return this.abuseInventoryStep;
    const step=this.inventoryAbuseStorageStep();
    this.abuseInventoryStep=step;
    try { return await step; }
    finally { if(this.abuseInventoryStep===step) this.abuseInventoryStep=undefined; }
  }

  private async inventoryAbuseStorageStep():Promise<{done:boolean;phase:string;objects:number;bytes:number;skipped:number;status:AbuseStatus}> {
    const controls=await this.ensureAbuseIdentity();
    const tenantId=this.requireProfile().id;
    type Cursor={phase:"media"|"repos"|"complete";media?:string;repoAfter?:string;lineage?:{phase:"discover"|"objects";after?:string};skipped?:number};
    const state=this.ctx.storage.kv.get<Cursor>("abuse-storage-inventory")??{phase:"media" as const};
    let objects:Array<{key:string;bytes:number}>=[];
    if(state.phase==="media") {
      if(this.env.MEDIA_BUCKET) {
        const page=await this.env.MEDIA_BUCKET.list({cursor:state.media,limit:1000,include:["customMetadata"]});
        objects=page.objects.filter(o=>o.customMetadata?.tenantId===tenantId || o.key.startsWith(`${tenantId}/`) || o.key.startsWith(`skills/${tenantId}/`)).map(o=>({key:o.key,bytes:o.size}));
        if(page.truncated) state.media=page.cursor;
        else { state.phase="repos"; delete state.media; }
      } else state.phase="repos";
    } else if(state.phase==="repos") {
      const repo=this.ctx.storage.sql.exec<{id:string;lineage:string}>("SELECT id,lineage FROM repos WHERE id>? ORDER BY id LIMIT 1",state.repoAfter??"").toArray()[0];
      if(!repo) state.phase="complete";
      else {
        if(!this.env.CAMELFS_LINEAGE_DO) throw new ApiError(503,"storage_inventory_unavailable","Native camelFS binding is required for storage inventory");
        try {
          const result=await this.env.CAMELFS_LINEAGE_DO.getByName(repo.lineage).inventoryAbuseStorage(state.lineage);
          objects=result.objects;
          state.skipped=(state.skipped??0)+(result.skipped??0);
          if(result.done) { state.repoAfter=repo.id; delete state.lineage; }
          else state.lineage=result.cursor;
        } catch(error) {
          if(extractApiError(error)?.status!==404) throw error;
          state.skipped=(state.skipped??0)+1; state.repoAfter=repo.id; delete state.lineage;
        }
      }
    }
    // Data first, cursor second: a lost response repeats a safe, idempotent page.
    this.ctx.storage.transactionSync(()=>{
      controls.preserveStorage(objects,true);
      this.ctx.storage.kv.put("abuse-storage-inventory",state);
    });
    return {done:state.phase==="complete",phase:state.phase,objects:objects.length,bytes:objects.reduce((sum,o)=>sum+o.bytes,0),skipped:state.skipped??0,status:controls.status()};
  }

  async configureAbuseIdentity(input: AbuseIdentity): Promise<void> {
    // Legacy accounts have registry metadata but no abuse state yet. Read that
    // classification before applying fresh provider proof or changing the registry.
    const controls = input.existingOnly ? await this.ensureAbuseIdentity() : this.abuseControls();
    controls.configure(input);
  }

  async getAbuseStatus(): Promise<AbuseStatus> { return (await this.ensureAbuseIdentity()).status(); }
  async markAbuseOperator(kind:"operator"|"operator_made",operator?:string):Promise<AbuseStatus> {
    if(kind!=="operator" && kind!=="operator_made") throw new ApiError(400,"invalid_request","An operator kind is required");
    return (await this.ensureAbuseIdentity()).markOperator(kind,operator);
  }
  async assertAbuseAdmission(): Promise<void> { (await this.ensureAbuseIdentity()).assertAdmission(); }
  /** Credential gate for OAuth callers; API keys and agent tokens check inside verification. */
  async assertAccountAccess(): Promise<void> {
    if (this.neverInitialized()) return;
    assertNotManuallySuspended(this.ctx.storage.sql);
  }
  async admitAbuseRun(id: string): Promise<void> { (await this.ensureAbuseIdentity()).admitRun(id); }
  async admitAbuseStorage(objects: Array<{key:string;bytes:number}>): Promise<void> {
    (await this.ensureAbuseIdentity()).admitStorage(objects);
  }
  async preserveAbuseStorage(objects:Array<{key:string;bytes:number}>):Promise<void> {
    this.abuseControls().preserveStorage(objects);
  }
  async beginAbuseStorageWrite(key:string,bytes:number):Promise<string> {
    const controls=await this.ensureAbuseIdentity();
    const token=controls.beginStorageWrite(key,bytes);
    if(token) await this.scheduleAbuseStorageMaintenance(controls);
    return token;
  }
  async beginAbuseStorageWrites(objects:Array<{key:string;bytes:number}>):Promise<string[]> {
    const controls=await this.ensureAbuseIdentity();
    if(!controls.status().eligible) return [];
    const tokens=this.ctx.storage.transactionSync(()=>objects.map(object=>controls.beginStorageWrite(object.key,object.bytes)));
    if(tokens.length) await this.scheduleAbuseStorageMaintenance(controls);
    return tokens;
  }
  async finishAbuseStorageWrites(tokens:string[]):Promise<void> {
    if(!tokens.length) return;
    const controls=this.abuseControls();
    this.ctx.storage.transactionSync(()=>{ for(const token of tokens) if(token) controls.finishStorageWrite(token); });
  }
  async cancelAbuseStorageWrites(tokens:string[]):Promise<void> {
    if(!tokens.length) return;
    const controls=this.abuseControls();
    this.ctx.storage.transactionSync(()=>{ for(const token of tokens) if(token) controls.cancelStorageWrite(token); });
  }
  async beginAbuseStorageDelete(key:string):Promise<string> {
    const controls=await this.ensureAbuseIdentity();
    const token=controls.beginStorageDelete(key);
    if(token) await this.scheduleAbuseStorageMaintenance(controls);
    return token;
  }
  async getAbuseStorageReconciliation(key:string):Promise<{revision:number;pending:boolean}> {
    return this.abuseControls().storageReconciliation(key);
  }
  async reconcileAbuseStorage(key:string,revision:number,bytes:number):Promise<boolean> {
    return this.abuseControls().reconcileStorage(key,revision,bytes);
  }
  async finishAbuseStorageWrite(token:string):Promise<void> {
    if(!token) return;
    this.abuseControls().finishStorageWrite(token);
  }
  async cancelAbuseStorageWrite(token:string):Promise<void> {
    if(!token) return;
    this.abuseControls().cancelStorageWrite(token);
  }
  async failAbuseStorageWrite(token:string):Promise<void> {
    if(!token) return;
    this.abuseControls().failStorageWrite(token);
  }
  async recordAbuseStorageSize(key:string,bytes:number):Promise<void> {
    this.abuseControls().recordStorageSize(key,bytes);
  }
  async resetAbuseUsage(reason?:string,operator?:string):Promise<AbuseStatus> {
    return (await this.ensureAbuseIdentity()).resetUsage(reason,operator);
  }
  async admitAbuseVm(id: string, lineage: string): Promise<void> {
    const deadline=(await this.ensureAbuseIdentity()).admitVm(id,lineage);
    if(deadline===null) return;
    await this.scheduleJob(TENANT_ABUSE_JOB,deadline);
  }
  async finishAbuseVm(id: string, account = true): Promise<void> { this.abuseControls().finishVm(id,account); }
  async sampleAbuseVm(id:string,egressBytes?:number):Promise<AbuseStatus> {
    return (await this.ensureAbuseIdentity()).sampleVm(id,egressBytes);
  }
  /**
   * Operator suspension: blocks every credential, run and VM start at once, whatever
   * AUTO_SUSPEND_MODE says. Running VMs stop through the alarm's abuse stop, which takes the
   * final checkpoint, exactly as an enforced automatic suspension does.
   */
  async suspendAbuse(reason:string,operator?:string):Promise<AbuseSuspendResult> {
    const note=typeof reason==="string"?reason.trim():"";
    if(!note) throw new ApiError(400,"invalid_request","Give a reason for suspending the account");
    const controls=await this.ensureAbuseIdentity();
    controls.suspendManually(note,operator);
    this.autoTopUp.turnOff("suspended",true);
    // Exempt accounts register no VMs at admission. Register every running VM so the alarm stops it.
    let vmLookupFailures=0;
    const namespace=this.env.CAMELFS_LINEAGE_DO;
    const lineages=this.ctx.storage.sql.exec<{lineage:string}>("SELECT DISTINCT lineage FROM repos").toArray();
    if(namespace) for(const {lineage} of lineages) {
      try {
        for(const vm of await namespace.get(namespace.idFromName(lineage)).listVms({limit:200})) {
          if(vm.state==="running") controls.trackVm(vm.vmId,lineage);
        }
      } catch(error) {
        if(extractApiError(error)?.status===404) continue;
        vmLookupFailures++;
        console.error(JSON.stringify({event:"tenant_operator_suspend_vm_lookup_failed",tenantId:this.requireProfile().id}));
      }
    }
    const vms=controls.vms();
    const vmsStopping=vms.map(vm=>vm.id);
    // The VMs stop in the Workflow abuse-stop-<tenant>-<event>, each with its final checkpoint; the alarm keeps sampling.
    const workflow=vms.length?await this.startAbuseStop(this.latestAbuseEventId("operator_suspended")??crypto.randomUUID(),vms.map(vm=>({vmId:vm.id,lineage:vm.lineage}))):null;
    if(vmsStopping.length) await this.scheduleJob(TENANT_ABUSE_JOB,Date.now()+60_000);
    return {...controls.status(),vmsStopping,vmLookupFailures,workflow};
  }
  /**
   * Operator recovery. The suspension lifts at once when no VM is held; otherwise the Workflow
   * abuse-unsuspend-<tenant>-<n> resumes each held VM in its own step and lifts it at the end (the
   * alarm stops nothing while it runs). A second call while one runs joins it.
   */
  async unsuspendAbuse(reason?:string,operator?:string):Promise<AbuseUnsuspendResult> {
    const controls=await this.ensureAbuseIdentity();
    const running=this.runningAbuseRecovery();
    if(running) return {...controls.status(),vmRecovery:[],workflow:this.abuseWorkflowRef(running.instance_id,"unsuspend","joined")};
    const vms=controls.vms().map(vm=>({vmId:vm.id,lineage:vm.lineage}));
    if(!vms.length) return {...controls.unsuspend(reason,operator),vmRecovery:[],workflow:null};
    // No inline fallback: without the Workflow the operator is told, and nothing changes.
    const task=durableTask<AbuseUnsuspendParams>(this.env,"abuse_unsuspend");
    const tenantId=this.requireProfile().id;
    const n=(this.ensureAbuseWorkflowTable().exec<{n:number}>("SELECT COALESCE(MAX(n),0) AS n FROM abuse_workflows WHERE kind='unsuspend'").one().n)+1;
    const instanceId=await durableTaskId("abuse-unsuspend",tenantId,n);
    this.ctx.storage.sql.exec("INSERT INTO abuse_workflows(instance_id,kind,event_id,n,vms_json,reason,operator,started_at) VALUES(?,?,?,?,?,?,?,?)",
      instanceId,"unsuspend",null,n,JSON.stringify(vms),reason??null,operator??null,Date.now());
    const started=await task.start(instanceId,{v:1,tenantId,n,vms});
    return {...controls.status(),vmRecovery:[],workflow:this.abuseWorkflowRef(instanceId,"unsuspend",started.created?"started":"joined")};
  }

  // ---- Abuse Workflows (abuse-workflows.ts): the steps call these ----

  /** The abuse Workflow steps this code runs; the Workflow asks first (deferred updates). */
  async abuseWorkflowSupport():Promise<{version:number}> { return {version:ABUSE_WORKFLOW_VERSION}; }

  private ensureAbuseWorkflowTable():SqlStorage {
    const sql=this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS abuse_workflows(instance_id TEXT PRIMARY KEY, kind TEXT NOT NULL, event_id TEXT, n INTEGER,
      vms_json TEXT NOT NULL, reason TEXT, operator TEXT, started_at INTEGER NOT NULL, finished_at INTEGER, outcomes_json TEXT)`);
    return sql;
  }

  private abuseWorkflowRef(instanceId:string,kind:"stop"|"unsuspend",status:AbuseWorkflowRef["status"]):AbuseWorkflowRef {
    return {instanceId,kind,status,statusPath:`/v2/admin/ops/account/abuse-workflow?tenantId=${encodeURIComponent(this.requireProfile().id)}&instanceId=${encodeURIComponent(instanceId)}`};
  }

  private runningAbuseRecovery():{instance_id:string}|null {
    return this.ensureAbuseWorkflowTable().exec<{instance_id:string}>("SELECT instance_id FROM abuse_workflows WHERE kind='unsuspend' AND finished_at IS NULL ORDER BY started_at DESC LIMIT 1").toArray()[0]??null;
  }

  private latestAbuseEventId(...kinds:string[]):string|null {
    return this.ctx.storage.sql.exec<{id:string}>(`SELECT id FROM abuse_events WHERE kind IN (${kinds.map(()=>"?").join(",")}) ORDER BY at DESC LIMIT 1`,...kinds).toArray()[0]?.id??null;
  }

  /**
   * Starts the stop of `vms` for one event, as abuse-stop-<tenant>-<event>. VMs another stop already carries are left
   * to it; VMs of an event whose instance exists without them get an instance of their own (…-<vmId>).
   */
  private async startAbuseStop(eventId:string,vms:AbuseWorkflowVm[]):Promise<AbuseWorkflowRef|null> {
    const sql=this.ensureAbuseWorkflowTable();
    const tenantId=this.requireProfile().id;
    const covered=new Set<string>();
    for(const row of sql.exec<{vms_json:string}>("SELECT vms_json FROM abuse_workflows WHERE kind='stop' AND finished_at IS NULL").toArray()) {
      for(const vm of JSON.parse(row.vms_json) as AbuseWorkflowVm[]) covered.add(vm.vmId);
    }
    const todo=vms.filter(vm=>!covered.has(vm.vmId));
    if(!todo.length) return null;
    let instanceId=await durableTaskId("abuse-stop",tenantId,eventId);
    if(sql.exec("SELECT 1 FROM abuse_workflows WHERE instance_id=?",instanceId).toArray().length) instanceId=await durableTaskId("abuse-stop",tenantId,eventId,todo.map(vm=>vm.vmId).join("-"));
    const engine=durableTaskEngine(this.env,"abuse_stop");
    if(!isDurableTaskEngine(engine)) {
      // Reported, never stopped inline: the operator sees not_configured and /v2/health/deep names the problem.
      console.error(JSON.stringify({event:"abuse_stop_workflows_not_configured",tenantId,vms:todo.length,engine}));
      return this.abuseWorkflowRef(instanceId,"stop","not_configured");
    }
    sql.exec("INSERT OR IGNORE INTO abuse_workflows(instance_id,kind,event_id,vms_json,started_at) VALUES(?,?,?,?,?)",instanceId,"stop",eventId,JSON.stringify(todo),Date.now());
    const started=await durableTask<AbuseStopParams>(this.env,"abuse_stop").start(instanceId,{v:1,tenantId,eventId,vms:todo});
    return this.abuseWorkflowRef(instanceId,"stop",started.created?"started":"joined");
  }

  /** Stop step: the VM is stopped with its checkpoint, and no longer held for the tenant. */
  async abuseWorkflowVmStopped(vmId:string):Promise<void> {
    (await this.ensureAbuseIdentity()).finishVm(vmId);
  }

  /** Resume step: the VM runs again; its recovery requirement goes. */
  async abuseWorkflowVmResumed(vmId:string):Promise<void> {
    const controls=await this.ensureAbuseIdentity();
    controls.clearVmRecovery(vmId);
  }

  /** A VM whose step failed for good: an operator resumes or force-retires it (and the alert says so). */
  async abuseWorkflowVmNeedsRecovery(vmId:string,reason:string):Promise<void> {
    (await this.ensureAbuseIdentity()).requireVmRecovery(vmId,reason);
  }

  /**
   * The last step: records the outcome, lifts the suspension of a recovery, and sends the ops alert (retried by the
   * alarm if it cannot be sent now). Idempotent: a retried step finds it finished.
   */
  async abuseWorkflowFinished(instanceId:string,outcomes:AbuseVmOutcome[]):Promise<void> {
    const sql=this.ensureAbuseWorkflowTable();
    const row=sql.exec<{kind:string;reason:string|null;operator:string|null;finished_at:number|null}>("SELECT kind,reason,operator,finished_at FROM abuse_workflows WHERE instance_id=?",instanceId).toArray()[0];
    if(!row || row.finished_at!==null) return;
    const controls=await this.ensureAbuseIdentity();
    const failed=outcomes.filter(vm=>!vm.ok);
    this.ctx.storage.transactionSync(()=>{
      sql.exec("UPDATE abuse_workflows SET finished_at=?,outcomes_json=? WHERE instance_id=?",Date.now(),JSON.stringify(outcomes),instanceId);
      if(row.kind==="unsuspend") controls.unsuspend(row.reason??undefined,row.operator??undefined);
      const summary=`${row.kind==="stop"?"Stopped":"Resumed"} ${outcomes.length-failed.length} of ${outcomes.length} VMs (${instanceId})`+
        (failed.length?`; needs recovery: ${failed.map(vm=>`${vm.vmId} (${vm.error?.message??"failed"})`).join(", ")}`:"");
      sql.exec("INSERT INTO abuse_events(id,at,kind,reason,operator) VALUES(?,?,?,?,?)",crypto.randomUUID(),Date.now(),
        row.kind==="stop"?"vms_stopped":"vms_resumed",summary.slice(0,1000),row.operator);
    });
    // Earliest wins: the alarm delivers what could not be sent now, and rechecks failed VMs a minute out.
    await this.deliverAbuseAlerts();
    await this.scheduleJob(TENANT_ABUSE_JOB,Date.now()+(failed.length?60_000:1_000));
  }

  /** The abuse Workflows still running, newest first. */
  async listOpenAbuseWorkflows(kind?:"stop"|"unsuspend"):Promise<string[]> {
    return this.ensureAbuseWorkflowTable().exec<{instance_id:string}>("SELECT instance_id FROM abuse_workflows WHERE finished_at IS NULL AND (?1 IS NULL OR kind=?1) ORDER BY started_at DESC",kind??null).toArray().map(r=>r.instance_id);
  }

  /** One abuse Workflow's record (ops status tool and console), or null. */
  async getAbuseWorkflow(instanceId:string):Promise<AbuseWorkflowRecord|null> {
    const row=this.ensureAbuseWorkflowTable().exec<{instance_id:string;kind:string;event_id:string|null;vms_json:string;started_at:number;finished_at:number|null;outcomes_json:string|null}>(
      "SELECT instance_id,kind,event_id,vms_json,started_at,finished_at,outcomes_json FROM abuse_workflows WHERE instance_id=?",instanceId).toArray()[0];
    if(!row) return null;
    return {
      instanceId:row.instance_id, kind:row.kind==="unsuspend"?"unsuspend":"stop", eventId:row.event_id,
      vms:JSON.parse(row.vms_json) as AbuseWorkflowVm[], startedAt:row.started_at, finishedAt:row.finished_at,
      outcomes:row.outcomes_json?JSON.parse(row.outcomes_json) as AbuseVmOutcome[]:null,
      engine:durableTaskEngine(this.env,row.kind==="unsuspend"?"abuse_unsuspend":"abuse_stop"),
    };
  }

  /** The ops alerts of abuse events not yet delivered (OPS_ABUSE_ALERT_TENANT_ID). Returns whether any remain. */
  private async deliverAbuseAlerts():Promise<boolean> {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS abuse_alert_deliveries(id TEXT PRIMARY KEY)");
    if(!this.env.OPS_ABUSE_ALERT_TENANT_ID) return false;
    const kinds="('suspended','would_suspend','vm_recovery_required','vms_stopped','vms_resumed')";
    const pending=this.ctx.storage.sql.exec<{id:string;at:number;kind:string;reason:string}>(`SELECT id,at,kind,reason FROM abuse_events WHERE kind IN ${kinds} AND id NOT IN (SELECT id FROM abuse_alert_deliveries)`).toArray();
    const types:Record<string,string>={would_suspend:"tenant.suspension_detected",vm_recovery_required:"tenant.vm_recovery_required",vms_stopped:"tenant.vms_stopped",vms_resumed:"tenant.vms_resumed",suspended:"tenant.suspended"};
    for(const event of pending) {
      try {
        const message={kind:"webhook" as const,tenantId:this.env.OPS_ABUSE_ALERT_TENANT_ID,eventType:types[event.kind]??"tenant.suspended",eventId:event.id,createdAt:event.at,payload:{tenantId:this.requireProfile().id,reason:event.reason}};
        if(this.env.EVENTS_QUEUE) await this.env.EVENTS_QUEUE.send(message);
        else await deliverWebhookMessage(this.env,message,true);
        this.ctx.storage.sql.exec("INSERT OR IGNORE INTO abuse_alert_deliveries(id) VALUES(?)",event.id);
      } catch {
        console.error(JSON.stringify({event:"abuse_alert_delivery_failed",tenantId:this.requireProfile().id}));
        recordCriticalSignal(this.env.ANALYTICS,"abuse_alert_delivery_failed",{tenantId:this.requireProfile().id,detail:`${event.kind} ${event.id}`});
      }
    }
    return this.ctx.storage.sql.exec(`SELECT 1 FROM abuse_events WHERE kind IN ${kinds} AND id NOT IN (SELECT id FROM abuse_alert_deliveries) LIMIT 1`).toArray().length>0;
  }
  async forceRetireAbuseVm(vmId:string,reason:string,operator?:string):Promise<AbuseStatus> {
    const controls=await this.ensureAbuseIdentity();
    const vm=controls.vms().find(candidate=>candidate.id===vmId);
    if(!vm) throw new ApiError(404,"not_found","No tracked VM with this ID belongs to the tenant");
    const namespace=this.env.CAMELFS_LINEAGE_DO;
    if(!namespace) throw new ApiError(503,"camelfs_not_configured","VM control is unavailable");
    await namespace.get(namespace.idFromName(vm.lineage)).forceRetireVm(vmId);
    controls.finishVm(vmId);
    this.ctx.storage.sql.exec("INSERT INTO abuse_events(id,at,kind,reason,operator) VALUES(?,?,?,?,?)",crypto.randomUUID(),Date.now(),"vm_force_retired",`${vmId}: ${reason}`,operator??null);
    return controls.status();
  }
  async raiseAbuseQuota(input:Partial<AbuseQuotas>,operator?:string):Promise<AbuseStatus> {
    return (await this.ensureAbuseIdentity()).raiseQuota(input,operator);
  }

  override async alarm(): Promise<void> {
    this.alarmJobs.noteAlarmFired();
    // An alarm set by hand before the jobs existed (the release before 2026-12-02) finds no job rows: run both once,
    // as that alarm did; each reschedules itself if it has more to do.
    if(this.alarmJobs.list().length===0 && this.readProfileOrNull()) {
      for(const id of TENANT_ALARM_JOBS) this.alarmJobs.pushSync({id,fn:id,time:Date.now(),retry:"retry"});
    }
    await this.alarmJobs.runDue((job)=>this.runAlarmJob(job));
  }

  private async runAlarmJob(job:AlarmJob):Promise<AlarmJobOutcome> {
    const id=job.id as TenantAlarmJobId;
    this.runningJobs.set(id,null);
    let next:number|null;
    try {
      if(id===TENANT_ABUSE_JOB) next=await this.abuseAlarm();
      else if (id === AUTO_TOP_UP_JOB) next = await this.autoTopUp.run();
      else if(id===TENANT_PENDING_COSTS_JOB) next=await this.resolvePendingCosts();
      else if(id===TENANT_COMPAT_TIMERS_JOB) next=await this.fireCompatTimers();
      else {
        console.error(JSON.stringify({ event: "tenant_alarm_job_unknown", jobId: job.id, fn: job.fn }));
        next=null;
      }
    } catch(error) {
      const event=id===TENANT_PENDING_COSTS_JOB?"pending_cost_resolve_failed":id===TENANT_COMPAT_TIMERS_JOB?"compat_timers_failed":"tenant_alarm_job_failed";
      console.error(JSON.stringify({ event, jobId: job.id, error: error instanceof Error ? error.message : String(error) }));
      next=Date.now()+TENANT_JOB_RETRY_MS;
    }
    const asked=this.runningJobs.get(id) ?? null;
    this.runningJobs.delete(id);
    const at=next===null?asked:asked===null?next:Math.min(next,asked);
    return at===null?undefined:{rescheduleAt:at};
  }

  // ---- Facade timers (`lib/compat-timers.ts`): the OpenAI Agents facade's new-session automations ----

  /**
   * What this object's facade timers do (its own code's handlers): version 2 fires `existing_session` automations and
   * keeps an occurrence's `due_at` across retries (#1445). A caller on newer code than a deferred object checks this
   * before moving work onto a timer; an object on older code has no such method.
   */
  async compatTimerFeatures(): Promise<{ version: number }> {
    return { version: 2 };
  }

  /** Sets (or, with null, removes) a facade timer, and arms the alarm for it. A change clears a pending retry. */
  async compatTimerSet(namespace: string, id: string, dueAt: number | null): Promise<void> {
    this.requireProfile();
    const sql = this.ctx.storage.sql;
    if (dueAt === null) {
      sql.exec(`DELETE FROM compat_timers WHERE namespace = ?1 AND id = ?2`, namespace, id);
      return;
    }
    if (!Number.isFinite(dueAt)) throw new ApiError(400, "invalid_request", "A timer's due time must be a number");
    sql.exec(
      `INSERT INTO compat_timers (namespace, id, due_at, retry_at) VALUES (?1, ?2, ?3, NULL)
       ON CONFLICT(namespace, id) DO UPDATE SET due_at = excluded.due_at, retry_at = NULL`,
      namespace,
      id,
      Math.floor(dueAt),
    );
    await this.scheduleJob(TENANT_COMPAT_TIMERS_JOB, this.nextCompatTimerAt() ?? Date.now());
  }

  /** When a facade timer is due next, or null (for tests and ops). */
  async compatTimerGet(namespace: string, id: string): Promise<number | null> {
    if (!this.readProfileOrNull()) return null;
    return this.ctx.storage.sql
      .exec<{ due_at: number }>(`SELECT due_at FROM compat_timers WHERE namespace = ?1 AND id = ?2`, namespace, id)
      .toArray()[0]?.due_at ?? null;
  }

  /** When the facade timers' job is due next (at least 250 ms out), or null when no timer waits. */
  private nextCompatTimerAt(): number | null {
    const next = this.ctx.storage.sql.exec<{ due: number | null }>(`SELECT MIN(COALESCE(retry_at, due_at)) AS due FROM compat_timers`).one().due;
    return next === null ? null : Math.max(next, Date.now() + 250);
  }

  /**
   * #1445: an OpenAI `existing_session` automation armed by code from before 2026-12-02 fires as a camelRun schedule on
   * its session's agent, which skips the session's spend limit. Each active one gets a facade timer due now; its handler
   * (`fireOpenAIAutomation`) removes that schedule and re-arms the automation on the timer. Runs when the object loads
   * its schema; the namespace is the OpenAI facade's (`oai.automation`).
   */
  private adoptLegacyAutomationSchedules(): void {
    const sql = this.ctx.storage.sql;
    const adopted = sql.exec(
      `INSERT OR IGNORE INTO compat_timers (namespace, id, due_at)
       SELECT namespace, id, ?1 FROM compat_docs
        WHERE namespace = 'oai.automation'
          AND json_extract(doc_json, '$.automation.target.type') = 'existing_session'
          AND json_extract(doc_json, '$.automation.status') = 'active'
          AND json_extract(doc_json, '$.camel.scheduleId') IS NOT NULL`,
      Date.now(),
    ).rowsWritten;
    if (adopted > 0) this.ctx.waitUntil(this.scheduleJob(TENANT_COMPAT_TIMERS_JOB, Date.now()).catch(() => {}));
  }

  /**
   * Fires the facade timers that are due, oldest first, each through the handler its facade registered. A timer
   * moves to the time its handler returns only if nothing changed it meanwhile (an update, pause or delete during the
   * fire wins), so a fire never undoes a change made while it ran. A handler that throws is retried at `retry_at` with
   * the same `due_at`: the occurrence keeps its time (and its durable task id), however often its start is retried.
   * Returns when the job is due next, or null.
   */
  private async fireCompatTimers(): Promise<number | null> {
    if (!this.readProfileOrNull()) return null;
    const sql = this.ctx.storage.sql;
    const due = sql
      .exec<{ namespace: string; id: string; due_at: number }>(
        `SELECT namespace, id, due_at FROM compat_timers WHERE COALESCE(retry_at, due_at) <= ?1
          ORDER BY COALESCE(retry_at, due_at) LIMIT ?2`,
        Date.now(),
        COMPAT_TIMERS_PER_ALARM,
      )
      .toArray();
    const tenantId = this.requireProfile().id;
    const exec = { waitUntil: (p: Promise<unknown>) => this.ctx.waitUntil(p), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
    for (const row of due) {
      const handler = compatTimerHandler(row.namespace);
      let next: number | null = null;
      let failed = false;
      if (!handler) {
        console.error(JSON.stringify({ event: "compat_timer_no_handler", namespace: row.namespace, id: row.id }));
        failed = true;
      } else {
        try {
          next = await handler(this.env, exec, tenantId, row.id, row.due_at);
        } catch (error) {
          console.error(JSON.stringify({
            event: "compat_timer_failed",
            namespace: row.namespace,
            id: row.id,
            error: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300),
          }));
          failed = true;
        }
      }
      if (failed) {
        sql.exec(
          `UPDATE compat_timers SET retry_at = ?4 WHERE namespace = ?1 AND id = ?2 AND due_at = ?3`,
          row.namespace,
          row.id,
          row.due_at,
          Date.now() + COMPAT_TIMER_RETRY_MS,
        );
      } else if (next === null) {
        sql.exec(`DELETE FROM compat_timers WHERE namespace = ?1 AND id = ?2 AND due_at = ?3`, row.namespace, row.id, row.due_at);
      } else {
        sql.exec(
          `UPDATE compat_timers SET due_at = ?4, retry_at = NULL WHERE namespace = ?1 AND id = ?2 AND due_at = ?3`,
          row.namespace,
          row.id,
          row.due_at,
          Math.floor(next),
        );
      }
    }
    return this.nextCompatTimerAt();
  }

  // ---- Costs settled after the response (P4): a cost_reported model's response without usage.cost ----

  private ensurePendingCostTable(): void {
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS pending_costs (
      ref_id TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      generation_id TEXT,
      input_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      next_attempt_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      unresolved_at INTEGER
    )`);
  }

  /**
   * Owe a charge whose amount is not known yet: OpenRouter's response for a 0-priced or variable-priced model carried
   * no usage.cost. The exact cost is read from OpenRouter's generation record (GET /api/v1/generation) by the alarm,
   * with backoff, and settled under `refId`. Never guessed: after PENDING_COST_UNRESOLVED_ATTEMPTS failed lookups
   * (or with no generation id at all) the row is marked unresolved, alerted, and the model is refused for this
   * tenant (assertModelCostResolved) until it settles. Idempotent on refId.
   */
  async owePendingCost(input: {
    refId: string;
    model: string;
    generationId: string | null;
    note?: string;
    agentId?: string;
    actor?: string;
  }): Promise<{ queued: true }> {
    this.requireProfile();
    this.ensurePendingCostTable();
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO pending_costs (ref_id, model, generation_id, input_json, created_at, next_attempt_at, attempts, unresolved_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5, 0, ?6)`,
      input.refId,
      input.model,
      input.generationId,
      JSON.stringify({ note: input.note, agentId: input.agentId, actor: input.actor }),
      now,
      input.generationId ? null : now,
    );
    if (!input.generationId) this.alertUnresolvedCost(input.refId, input.model, "no generation id");
    await this.scheduleJob(TENANT_PENDING_COSTS_JOB, now + 1_000);
    return { queued: true };
  }

  /** Refuse a model while a charge for it could not be resolved (see owePendingCost). */
  async assertModelCostResolved(model: string): Promise<void> {
    this.ensurePendingCostTable();
    const row = this.ctx.storage.sql
      .exec<{ ref_id: string }>("SELECT ref_id FROM pending_costs WHERE model = ?1 AND unresolved_at IS NOT NULL LIMIT 1", model)
      .toArray()[0];
    if (row) {
      throw new ApiError(
        503,
        "model_cost_unresolved",
        `Model '${model}' is paused for this account: the cost of an earlier call (${row.ref_id}) could not be read from the provider yet`,
      );
    }
  }

  private alertUnresolvedCost(refId: string, model: string, reason: string): void {
    const tenantId = this.readProfileOrNull()?.id ?? "";
    console.error(JSON.stringify({ event: "model_cost_unresolved", tenantId, refId, model, reason }));
    if (this.env.ANALYTICS) {
      try {
        recordCamelRunAnalytics(this.env, {
          event: "model_cost_unresolved", tenantId, agentId: "", model, errorCode: "model_cost_unresolved", errorSummary: `${refId}: ${reason}`,
        });
      } catch {}
    }
  }

  /** Settles the pending costs that are due; returns when the next lookup is due, or null when none waits. */
  private async resolvePendingCosts(): Promise<number | null> {
    if (!this.readProfileOrNull()) return null;
    this.ensurePendingCostTable();
    const now = Date.now();
    const due = this.ctx.storage.sql
      .exec<{ ref_id: string; model: string; generation_id: string | null; input_json: string; attempts: number; unresolved_at: number | null }>(
        "SELECT ref_id, model, generation_id, input_json, attempts, unresolved_at FROM pending_costs WHERE generation_id IS NOT NULL AND next_attempt_at <= ?1 ORDER BY next_attempt_at LIMIT 20",
        now,
      )
      .toArray();
    for (const row of due) {
      const apiKey = this.env.OPENROUTER_API_KEY;
      const cost = apiKey ? await fetchOpenRouterGenerationCost(apiKey, row.generation_id!) : null;
      if (cost !== null) {
        const extra = JSON.parse(row.input_json) as { note?: string; agentId?: string; actor?: string };
        await this.settleUsage({
          refId: row.ref_id,
          model: row.model,
          inputTokens: 0,
          outputTokens: 0,
          vmMs: 0,
          costUsd: cost,
          responseCount: 0,
          note: extra.note ?? `OpenRouter generation ${row.generation_id}`,
          ...(extra.agentId ? { agentId: extra.agentId } : {}),
          ...(extra.actor ? { actor: extra.actor } : {}),
        });
        this.ctx.storage.sql.exec("DELETE FROM pending_costs WHERE ref_id = ?1", row.ref_id);
        if (row.unresolved_at !== null) console.warn(JSON.stringify({ event: "model_cost_resolved", refId: row.ref_id, model: row.model, costUsd: cost }));
        continue;
      }
      const attempts = row.attempts + 1;
      const next = now + Math.min(3_600_000, this.pendingCostRetryBaseMs() * 2 ** Math.min(attempts, 11));
      const unresolved = row.unresolved_at === null && attempts >= PENDING_COST_UNRESOLVED_ATTEMPTS;
      this.ctx.storage.sql.exec(
        "UPDATE pending_costs SET attempts = ?1, next_attempt_at = ?2, unresolved_at = CASE WHEN ?3 = 1 THEN ?4 ELSE unresolved_at END WHERE ref_id = ?5",
        attempts, next, unresolved ? 1 : 0, now, row.ref_id,
      );
      if (unresolved) this.alertUnresolvedCost(row.ref_id, row.model, `generation ${row.generation_id} has no cost after ${attempts} lookups`);
    }
    const nextDue = this.ctx.storage.sql
      .exec<{ at: number | null }>("SELECT MIN(next_attempt_at) AS at FROM pending_costs WHERE generation_id IS NOT NULL")
      .one().at;
    return nextDue === null ? null : Math.max(nextDue, now + 1_000);
  }

  /** 2 s, doubling. Tests (never production) may shorten it with PENDING_COST_RETRY_BASE_MS. */
  private pendingCostRetryBaseMs(): number {
    const override = Number(this.env.PENDING_COST_RETRY_BASE_MS);
    return !isProductionRuntime(this.env) && Number.isFinite(override) && override > 0 ? override : 2_000;
  }

  /** The charges owed with an amount not settled yet, for operators (ops pending-costs). */
  async listPendingCosts(): Promise<Array<{
    refId: string; model: string; generationId: string | null; createdAt: number; attempts: number; unresolvedAt: number | null;
  }>> {
    this.requireProfile();
    this.ensurePendingCostTable();
    return this.ctx.storage.sql
      .exec<{ ref_id: string; model: string; generation_id: string | null; created_at: number; attempts: number; unresolved_at: number | null }>(
        "SELECT ref_id, model, generation_id, created_at, attempts, unresolved_at FROM pending_costs ORDER BY created_at",
      )
      .toArray()
      .map((r) => ({ refId: r.ref_id, model: r.model, generationId: r.generation_id, createdAt: r.created_at, attempts: r.attempts, unresolvedAt: r.unresolved_at }));
  }

  /**
   * An operator settles a pending charge at an amount they established (e.g. from OpenRouter's dashboard) or clears it
   * without charging. Either way the model is unpaused for the tenant, and the action is audited: a row in
   * pending_cost_audit (who, why, what) and a structured log line.
   */
  async operatorResolvePendingCost(input: {
    refId: string;
    action: "settle" | "clear";
    costUsd?: number;
    reason: string;
    operator: string;
  }): Promise<{ refId: string; action: "settle" | "clear"; costUsd: number | null }> {
    const profile = this.requireProfile();
    this.ensurePendingCostTable();
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS pending_cost_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ref_id TEXT NOT NULL, model TEXT NOT NULL, action TEXT NOT NULL,
      cost_usd REAL, reason TEXT NOT NULL, operator TEXT NOT NULL, at INTEGER NOT NULL
    )`);
    const row = this.ctx.storage.sql
      .exec<{ model: string; generation_id: string | null; input_json: string }>(
        "SELECT model, generation_id, input_json FROM pending_costs WHERE ref_id = ?1",
        input.refId,
      )
      .toArray()[0];
    if (!row) throw new ApiError(404, "pending_cost_not_found", `No pending charge '${input.refId}'`);
    if (input.action === "settle") {
      if (input.costUsd === undefined || !Number.isFinite(input.costUsd) || input.costUsd < 0) {
        throw new ApiError(400, "invalid_request", "`costUsd` (a non-negative amount) is required to settle");
      }
      const extra = JSON.parse(row.input_json) as { agentId?: string; actor?: string };
      await this.settleUsage({
        refId: input.refId,
        model: row.model,
        inputTokens: 0,
        outputTokens: 0,
        vmMs: 0,
        costUsd: input.costUsd,
        responseCount: 0,
        note: `Pending cost settled by ${input.operator}: ${input.reason}`,
        ...(extra.agentId ? { agentId: extra.agentId } : {}),
        ...(extra.actor ? { actor: extra.actor } : {}),
      });
    }
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM pending_costs WHERE ref_id = ?1", input.refId);
    this.ctx.storage.sql.exec(
      "INSERT INTO pending_cost_audit (ref_id, model, action, cost_usd, reason, operator, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
      input.refId, row.model, input.action, input.action === "settle" ? input.costUsd! : null, input.reason, input.operator, now,
    );
    console.warn(JSON.stringify({
      event: "pending_cost_operator_resolved", tenantId: profile.id, refId: input.refId, model: row.model,
      action: input.action, costUsd: input.action === "settle" ? input.costUsd : null, operator: input.operator,
    }));
    return { refId: input.refId, action: input.action, costUsd: input.action === "settle" ? input.costUsd! : null };
  }

  /** The abuse maintenance job: checks tracked VMs, reconciles storage, delivers alerts. Returns when it is due next. */
  private async abuseAlarm(): Promise<number|null> {
    // A recovery Workflow is resuming VMs: stop nothing under it.
    try { if(this.readProfileOrNull() && this.runningAbuseRecovery()) return Date.now()+5_000; } catch {}
    let controls:TenantAbuseControls;
    try {
      this.ensureSql();
      if (this.scanLoginAccountStatus() === "removed") return null;
      controls=await this.ensureAbuseIdentity();
    }
    catch {
      console.warn({event:"abuse_alarm_unavailable"});
      return Date.now()+60_000;
    }
    const toStop:Array<AbuseWorkflowVm&{suspended:boolean}>=[];
    for(const vm of controls.vms()) {
      try {
        const namespace=this.env.CAMELFS_LINEAGE_DO;
        if(!namespace) continue;
        const lineage=namespace.get(namespace.idFromName(vm.lineage));
        // Funding and operator/staff exemptions disable both controls. Quota
        // flags and account age alone must not disable anomaly observation.
        let status=controls.status();
        if(!status.eligible && !status.anomalyEligible && !isSuspensionEnforced(status)) {
          await lineage.resumeVmAfterAbuse(vm.id);
          controls.finishVm(vm.id,false);
          continue;
        }
        let sample: {stopped:boolean;egressBytes?:number;recoveryRequired?:boolean}|undefined;
        let probeError:unknown;
        try {
          sample=status.autoSuspendMode === "log" && !isSuspensionEnforced(status)
            ? await lineage.getVmAbuseObservation(vm.id)
            : await lineage.getVmAbuseStats(vm.id);
        } catch(error) { probeError=error; }
        // A recovery started while this probe was out: stop nothing under it.
        if(this.runningAbuseRecovery()) return Date.now()+5_000;
        // Remove a confirmed lost VM before computing elapsed usage or anomalies. The
        // unobserved interval may include downtime and must not trigger suspension.
        if(sample?.stopped) { controls.finishVm(vm.id,false); continue; }
        if(sample?.recoveryRequired) {
          controls.requireVmRecovery(vm.id,"The VM checkpoint could not be completed. Resume or force-retire this VM.");
          continue;
        }
        status=controls.status();
        if(!status.eligible && !status.anomalyEligible && !isSuspensionEnforced(status)) { await lineage.resumeVmAfterAbuse(vm.id); controls.finishVm(vm.id,false); continue; }
        if(sample) status=controls.sampleVm(vm.id,sample.egressBytes);
        const suspensionEnforced=isSuspensionEnforced(status);
        let stop=suspensionEnforced || (status.eligible && status.usage.vmMinutes>=status.quotas.vmMinutesPerDay);
        if(!stop) {
          try { controls.admitVm(vm.id,vm.lineage); }
          catch(error) {
            if(error instanceof ApiError && error.code==="new_tenant_vm_quota") stop=true;
            else throw error;
          }
        }
        // A broken stats endpoint must not prevent an already required stop, but
        // an unobserved VM never supplies evidence for automatic suspension.
        if(!sample && !stop) throw probeError;
        // The stop itself (final checkpoint, then release) is a Workflow step, per event (below).
        if(stop) toStop.push({vmId:vm.id,lineage:vm.lineage,suspended:suspensionEnforced});
      } catch(error) {
        const api=extractApiError(error);
        if(api?.code==="vm_recovery_required") controls.requireVmRecovery(vm.id,api.message);
        // Keep the durable VM row and retry; an unavailable container must not escape enforcement.
        console.error(JSON.stringify({event:"tenant_abuse_vm_check_failed",tenantId:this.requireProfile().id,vmId:vm.id}));
      }
    }
    for(const key of controls.storageReconciliationKeys()) {
      try {
        const bucket=key.startsWith("objects/")?this.env.CAMELFS_BUCKET:this.env.MEDIA_BUCKET;
        if(!bucket) continue;
        const snapshot=controls.storageReconciliation(key);
        if(snapshot.pending) continue;
        const object=await bucket.head(key);
        controls.reconcileStorage(key,snapshot.revision,object?.size??0);
      } catch { console.warn({event:"abuse_expired_write_reconciliation_failed",tenantId:this.requireProfile().id}); }
    }
    if(toStop.length && this.runningAbuseRecovery()) return Date.now()+5_000;
    // One stop per event: the suspension's, else today's quota stop.
    const suspendedVms=toStop.filter(vm=>vm.suspended).map(({vmId,lineage})=>({vmId,lineage}));
    const quotaVms=toStop.filter(vm=>!vm.suspended).map(({vmId,lineage})=>({vmId,lineage}));
    try {
      if(suspendedVms.length) await this.startAbuseStop(this.latestAbuseEventId("suspended","operator_suspended")??`suspension-${new Date().toISOString().slice(0,10)}`,suspendedVms);
      if(quotaVms.length) await this.startAbuseStop(`vm-quota-${new Date().toISOString().slice(0,10)}`,quotaVms);
    } catch(error) {
      console.error(JSON.stringify({event:"abuse_stop_start_failed",tenantId:this.requireProfile().id,error:error instanceof Error?error.message.slice(0,300):String(error)}));
    }
    const pendingAlerts=await this.deliverAbuseAlerts();
    const activeVms=controls.vms();
    let next=this.abuseStorageMaintenanceAt(controls);
    if(activeVms.length || pendingAlerts || controls.storageReconciliationKeys(1).length) {
      const deadlines=activeVms.map(vm=>vm.reserved_until).filter(at=>at>Date.now());
      const check=Math.min(Date.now()+60_000,...deadlines);
      next=next===null?check:Math.min(next,check);
    }
    return next;
  }


  private activeApiKeySync(column: "key_hash" | "id", value: string) {
    const row = this.ctx.storage.sql
      .exec<{ id: string; name: string; prefix: string; scopes_json: string; created_at: number; last_used_at: number | null }>(
        `SELECT id, name, prefix, scopes_json, created_at, last_used_at FROM api_keys WHERE ${column} = ?1 LIMIT 1`,
        value,
      )
      .toArray()[0];
    if (!row) return null;
    // A valid key of an operator-suspended account is refused (403), never treated as unknown.
    assertNotManuallySuspended(this.ctx.storage.sql);
    let scopes: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.scopes_json);
      if (Array.isArray(parsed)) scopes = parsed.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
    } catch {
      // Unreadable scopes fall back below, as verification always has.
    }
    // A key stored without usable scopes is a full-access key: the same rule for authentication and for the cap write.
    return { id: row.id, name: row.name, createdAt: row.created_at, prefix: row.prefix, lastUsedAt: row.last_used_at, scopes: scopes.length ? scopes : ["*"] };
  }

  private verifyApiKeySync(
    profile: TenantProfile,
    keyHash: string,
  ): VerifiedApiKey | null {
    const row = this.activeApiKeySync("key_hash", keyHash);
    if (!row) return null;
    const now = Date.now();
    const lastTouched = this.lastKeyTouchAt.get(row.id) ?? row.lastUsedAt ?? 0;
    if (now - lastTouched >= 300_000) {
      this.lastKeyTouchAt.set(row.id, now);
      this.ctx.waitUntil(
        Promise.resolve().then(() => {
          try {
            this.ctx.storage.sql.exec(
              `UPDATE api_keys SET last_used_at = ?1 WHERE id = ?2`,
              now,
              row.id,
            );
          } catch {
            // Non-critical telemetry timestamp
          }
        }),
      );
    }

    return {
      auth: { tenantId: profile.id, keyId: row.id, scopes: row.scopes },
      isConsoleSignInKey: isConsoleSignInKeyName(row.name),
      isLegacyConsoleKeyCandidate: row.name === "default" && row.createdAt === profile.createdAt && profile.createdAt < LEGACY_CONSOLE_KEY_CUTOFF,
    };
  }

  async verifyApiKey(
    keyHash: string,
  ): Promise<{ tenantId: string; keyId: string; scopes: string[] } | null> {
    if (this.neverInitialized()) return null;
    const profile = this.readProfileOrNull();
    if (!profile) return null;
    return this.verifyApiKeySync(profile, keyHash)?.auth ?? null;
  }

  private verifyAgentTokenSync(
    profile: TenantProfile,
    agentId: string,
    tokenHash: string,
  ): { tenantId: string; agentId: string } | null {
    const row = this.ctx.storage.sql
      .exec<{ id: string }>(
        `SELECT id FROM agents_index WHERE id = ?1 AND token_hash = ?2 LIMIT 1`,
        agentId,
        tokenHash,
      )
      .toArray()[0];
    if (!row) return null;
    assertNotManuallySuspended(this.ctx.storage.sql);

    return {
      tenantId: profile.id,
      agentId: row.id,
    };
  }

  async verifyAgentToken(
    agentId: string,
    tokenHash: string,
  ): Promise<{ tenantId: string; agentId: string } | null> {
    if (this.neverInitialized()) return null;
    const profile = this.readProfileOrNull();
    if (!profile) return null;
    return this.verifyAgentTokenSync(profile, agentId, tokenHash);
  }

  private insertApiKey(input: {
    id: string;
    name: string;
    prefix: string;
    keyHash: string;
    scopes: string[];
  }): ApiKeyView {
    const createdAt = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO api_keys (id, name, prefix, key_hash, scopes_json, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      input.id,
      input.name,
      input.prefix,
      input.keyHash,
      JSON.stringify(input.scopes),
      createdAt,
    );
    return {
      id: input.id,
      name: input.name,
      prefix: input.prefix,
      scopes: input.scopes,
      createdAt,
      lastUsedAt: null,
    };
  }

  async createApiKey(input: Parameters<TenantDO["insertApiKey"]>[0]): Promise<ApiKeyView> {
    this.requireProfile();
    const key = this.insertApiKey(input);
    this.lastKeyTouchAt.set(input.id, key.createdAt);
    return key;
  }

  /** A dedicated object per tenant serializes signups and rotations while both the account
   * directory and the tenant holding api_keys can still be serving the previous version. */
  async ensureConsoleSessionKey(
    tenantId: string,
    name: string,
    credits: { initialStarterCreditUsd?: number; initialInfraCreditUsd?: number },
  ): Promise<string> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const tenant = getTenantStub(this.env, tenantId);
      const profile = await tenant.getProfile();
      const saved = this.ctx.storage.kv.get<{ id: string; sealed: string }>("console_session_key");
      if (profile) {
        const keys = await tenant.listApiKeys();
        const active = saved && keys.some(key => key.id === saved.id);
        for (const key of keys) {
          if (key.name === CONSOLE_SESSION_KEY_NAME && key.id !== saved?.id) await tenant.deleteApiKey(key.id);
        }
        if (saved && active) return saved.sealed;
      }
      const key = await mintTenantApiKey(tenantId);
      const sealed = await sealSecret(key.token, vaultSecret(this.env));
      // Save first. After interruption, membership in api_keys decides whether this key was issued.
      this.ctx.storage.kv.put("console_session_key", { id: key.id, sealed });
      if (profile) {
        await tenant.createApiKey({ id: key.id, name: CONSOLE_SESSION_KEY_NAME, prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
      } else {
        await tenant.initTenant({
          tenantId, name, tier: "pro", initialCreditsUsd: 0, ...credits, starterCreditModel: STARTER_CREDIT_MODEL,
          keyId: key.id, keyPrefix: key.prefix, keyHash: key.keyHash, consoleSession: true,
        });
      }
      return sealed;
    });
  }

  async listApiKeys(): Promise<ApiKeyView[]> {
    this.requireProfile();
    const rows = this.ctx.storage.sql
      .exec<{
        id: string;
        name: string;
        prefix: string;
        scopes_json: string;
        created_at: number;
        last_used_at: number | null;
      }>(`SELECT id, name, prefix, scopes_json, created_at, last_used_at FROM api_keys ORDER BY created_at DESC`)
      .toArray();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      prefix: r.prefix,
      scopes: JSON.parse(r.scopes_json) as string[],
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    }));
  }

  async deleteApiKey(keyId: string): Promise<boolean> {
    this.requireProfile();
    const existing = this.ctx.storage.sql
      .exec<{ id: string }>(`SELECT id FROM api_keys WHERE id = ?1 LIMIT 1`, keyId)
      .toArray();
    if (existing.length === 0) return false;
    this.ctx.storage.sql.exec(`DELETE FROM api_keys WHERE id = ?1`, keyId);
    return true;
  }

  // ---- 2. Provider Keys ----

  async setProviderSecret(
    provider: string,
    apiKey: string,
    baseUrl?: string | null,
    modelAliases?: Record<string, string>,
    options?: {
      scope?: string | null;
      headers?: Record<string, string> | null;
      apiStyle?: ProviderApiStyle | null;
      models?: Record<string, DeclaredModelSpec>;
    },
  ): Promise<{
    provider: string;
    scope?: string;
    baseUrl: string | null;
    apiStyle?: ProviderApiStyle | null;
    modelAliases?: Record<string, string>;
    updated: true;
  }> {
    this.requireProfile();
    const norm = provider.toLowerCase();
    const scope = options?.scope?.trim() || null;
    const sealed = apiKey ? await sealSecret(apiKey, vaultSecret(this.env)) : "";
    const sealedHeaders = options?.headers !== undefined
      ? (options.headers && Object.keys(options.headers).length > 0
        ? await sealSecret(JSON.stringify(options.headers), vaultSecret(this.env))
        : null)
      : undefined;
    const apiStyle = options?.apiStyle === undefined ? undefined : (options.apiStyle ?? null);
    const now = Date.now();
    if (scope) {
      this.ctx.storage.sql.exec(
        `INSERT INTO scoped_provider_keys (scope, provider, sealed_api_key, base_url, updated_at, model_aliases_json, sealed_headers_json, api_style, model_specs_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?11)
         ON CONFLICT(scope, provider) DO UPDATE SET
           model_specs_json = coalesce(excluded.model_specs_json, scoped_provider_keys.model_specs_json),
           sealed_api_key = excluded.sealed_api_key,
           base_url = excluded.base_url,
           updated_at = excluded.updated_at,
           model_aliases_json = coalesce(excluded.model_aliases_json, scoped_provider_keys.model_aliases_json),
           sealed_headers_json = CASE WHEN ?9 = 1 THEN excluded.sealed_headers_json ELSE scoped_provider_keys.sealed_headers_json END,
           api_style = CASE WHEN ?10 = 1 THEN excluded.api_style ELSE scoped_provider_keys.api_style END`,
        scope,
        norm,
        sealed,
        baseUrl ?? null,
        now,
        modelAliases === undefined ? null : JSON.stringify(modelAliases),
        sealedHeaders ?? null,
        apiStyle ?? null,
        options?.headers !== undefined ? 1 : 0,
        options?.apiStyle !== undefined ? 1 : 0,
        options?.models === undefined ? null : JSON.stringify(options.models),
      );
    } else {
      this.ctx.storage.sql.exec(
        `INSERT INTO provider_keys (provider, sealed_api_key, base_url, updated_at, model_aliases_json, sealed_headers_json, api_style, model_specs_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?10)
         ON CONFLICT(provider) DO UPDATE SET
           model_specs_json = coalesce(excluded.model_specs_json, provider_keys.model_specs_json),
           sealed_api_key = excluded.sealed_api_key,
           base_url = excluded.base_url,
           updated_at = excluded.updated_at,
           model_aliases_json = coalesce(excluded.model_aliases_json, provider_keys.model_aliases_json),
           sealed_headers_json = CASE WHEN ?8 = 1 THEN excluded.sealed_headers_json ELSE provider_keys.sealed_headers_json END,
           api_style = CASE WHEN ?9 = 1 THEN excluded.api_style ELSE provider_keys.api_style END`,
        norm,
        sealed,
        baseUrl ?? null,
        now,
        modelAliases === undefined ? null : JSON.stringify(modelAliases),
        sealedHeaders ?? null,
        apiStyle ?? null,
        options?.headers !== undefined ? 1 : 0,
        options?.apiStyle !== undefined ? 1 : 0,
        options?.models === undefined ? null : JSON.stringify(options.models),
      );
    }
    return {
      provider: norm,
      ...(scope ? { scope } : {}),
      baseUrl: baseUrl ?? null,
      ...(apiStyle !== undefined ? { apiStyle } : {}),
      ...(modelAliases && { modelAliases }),
      updated: true,
    };
  }

  async getProviderSecret(provider: string, scope?: string | null): Promise<ProviderCredentials | null> {
    if (!this.readProfileOrNull()) return null;
    const row = this.findSealedProviderRow([provider], scope);
    return row && await this.openProviderCredentials(row);
  }

  private async openProviderCredentials(row: SealedProviderRow): Promise<ProviderCredentials> {
    const headers = row.sealed_headers_json
      ? JSON.parse(await openSecret(row.sealed_headers_json, vaultSecret(this.env))) as Record<string, string>
      : undefined;
    return {
      provider: row.provider,
      apiKey: row.sealed_api_key ? await openSecret(row.sealed_api_key, vaultSecret(this.env)) : "",
      baseUrl: row.base_url,
      ...(row.model_aliases_json && { modelAliases: JSON.parse(row.model_aliases_json) as Record<string, string> }),
      ...(headers && Object.keys(headers).length > 0 && { headers }),
      ...(row.api_style && { apiStyle: row.api_style as ProviderApiStyle }),
      ...(row.model_specs_json && { models: JSON.parse(row.model_specs_json) as Record<string, DeclaredModelSpec> }),
      ...(row.scope && { scope: row.scope }),
    };
  }

  async listProviders(scope?: string | null): Promise<
    Array<{
      provider: string;
      baseUrl: string | null;
      apiStyle: ProviderApiStyle | null;
      modelAliases?: Record<string, string>;
      models?: Record<string, DeclaredModelSpec>;
      updatedAt: number;
    }>
  > {
    this.requireProfile();
    const normScope = scope?.trim() || null;
    const rows = normScope
      ? this.ctx.storage.sql
        .exec<{ provider: string; base_url: string | null; api_style: string | null; model_aliases_json: string | null; model_specs_json: string | null; updated_at: number }>(
          `SELECT provider, base_url, api_style, model_aliases_json, model_specs_json, updated_at FROM scoped_provider_keys WHERE scope = ?1 ORDER BY provider ASC`,
          normScope,
        )
        .toArray()
      : this.ctx.storage.sql
        .exec<{ provider: string; base_url: string | null; api_style: string | null; model_aliases_json: string | null; model_specs_json: string | null; updated_at: number }>(
          `SELECT provider, base_url, api_style, model_aliases_json, model_specs_json, updated_at FROM provider_keys ORDER BY provider ASC`,
        )
        .toArray();
    return rows.map((r) => ({
      provider: r.provider,
      baseUrl: r.base_url,
      apiStyle: (r.api_style as ProviderApiStyle | null) ?? null,
      ...(r.model_aliases_json ? { modelAliases: JSON.parse(r.model_aliases_json) as Record<string, string> } : {}),
      ...(r.model_specs_json ? { models: JSON.parse(r.model_specs_json) as Record<string, DeclaredModelSpec> } : {}),
      updatedAt: r.updated_at,
    }));
  }

  async deleteProvider(provider: string, scope?: string | null): Promise<void> {
    this.requireProfile();
    const normScope = scope?.trim() || null;
    if (normScope) {
      this.ctx.storage.sql.exec(
        `DELETE FROM scoped_provider_keys WHERE scope = ?1 AND provider = ?2`,
        normScope,
        provider.toLowerCase(),
      );
    } else {
      this.ctx.storage.sql.exec(
        `DELETE FROM provider_keys WHERE provider = ?1`,
        provider.toLowerCase(),
      );
    }
  }

  async deleteKeyScope(scope: string): Promise<void> {
    this.requireProfile();
    const normScope = scope.trim();
    if (!normScope) return;
    this.ctx.storage.sql.exec(`DELETE FROM scoped_provider_keys WHERE scope = ?1`, normScope);
  }

  // ---- 3. Billing, Credits, Concurrency Slots & Rate Limits ----

  private billingSummarySync(): {
    autoTopUp?: ReturnType<AutoTopUp["summary"]>;
    starterCreditUsd: number;
    starterCreditModel: string;
    defaultModel: string;
    platformDefaultModel?: string;
    accountDefaultModel?: string | null;
    monthSpendUsd: number;
    balanceUsd: number;
    monthlyCapUsd: number;
    tier: string;
    rateLimitRpm: number;
    busyAgents: { busy: number; limit: number | null };
    usage: Array<{
      day: string;
      model: string;
      runsCount: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      vmMs: number;
      agentMs: number;
      costUsd: number;
    }>;
  } {
    const p = this.requireProfile();
    const now = Date.now();
    this.ctx.storage.sql.exec(`DELETE FROM active_leases WHERE expires_at <= ?1`, now);
    const busyRow = this.ctx.storage.sql
      .exec<{ busy: number }>(`SELECT COUNT(DISTINCT agent_id) AS busy FROM active_leases WHERE expires_at > ?1`, now)
      .toArray()[0];
    const rows = this.ctx.storage.sql
      .exec<{
        day: string;
        model: string;
        runs_count: number;
        input_tokens: number;
        output_tokens: number;
        cache_read_tokens: number;
        vm_ms: number;
        agent_ms: number;
        cost_usd: number;
      }>(`SELECT * FROM usage_daily WHERE day >= ?1 ORDER BY day DESC, model ASC`, new Date(now - 30 * 86_400_000).toISOString().slice(0, 10))
      .toArray();
    const monthSpendUsd = this.getMonthSpendUsd(now);
    return {
      ...(this.autoTopUp.tracksCharges() ? { autoTopUp: this.autoTopUp.summary(p.monthlyCapUsd, monthSpendUsd) } : {}),
      balanceUsd: p.balanceUsd,
      monthlyCapUsd: p.monthlyCapUsd,
      monthSpendUsd,
      ...this.starterModelSettings(p),
      tier: p.tier,
      rateLimitRpm: p.rateLimitRpm,
      busyAgents: {
        busy: Number(busyRow?.busy ?? 0),
        limit: p.concurrencyLimit > 0 ? p.concurrencyLimit : null,
      },
      usage: rows.map((u) => ({
        day: u.day,
        model: u.model,
        runsCount: u.runs_count,
        inputTokens: u.input_tokens,
        outputTokens: u.output_tokens,
        cacheReadTokens: Number(u.cache_read_tokens ?? 0),
        vmMs: u.vm_ms,
        agentMs: Number(u.agent_ms ?? 0),
        costUsd: u.cost_usd,
      })),
    };
  }

  /** For Workers from before getBillingPage (a rollout or a rollback); remove a release after V2-L18 ships. */
  async getBillingSummary() {
    const summary = this.billingSummarySync();
    const ledgerRows = this.ctx.storage.sql
      .exec<{
        id: string;
        ref_id: string;
        amount_usd: number;
        kind: string;
        note: string | null;
        created_at: number;
      }>(`SELECT id, ref_id, amount_usd, kind, note, created_at FROM credit_ledger ORDER BY created_at DESC LIMIT 50`)
      .toArray();
    return {
      ...summary,
      recent: ledgerRows.map((l) => ({
        id: l.id,
        refId: l.ref_id,
        amountUsd: Number(l.amount_usd),
        kind: l.kind,
        note: l.note,
        createdAt: Number(l.created_at),
      })),
    };
  }

  async getBillingPage(input: { limit: number; cursor?: string }) {
    const limit = validateBillingLimit(input.limit);
    const before = decodeBillingCursor(input.cursor);
    return {
      ...this.billingSummarySync(),
      ...readBillingActivity(this.ctx.storage.sql, { limit, before }, () => this.ensureVoiceTables()),
    };
  }

  private selfServeCap(profile: TenantProfile) {
    return !isInternalBilling(profile, isConfiguredFirstPartyTenant(this.env, profile.id));
  }

  async getBillingControls() {
    return { monthlyCapControl: monthlyCapControl(this.selfServeCap(this.requireProfile())) };
  }

  // V2-L24. The key, spend and audit are checked or written before the first await.
  async applyBillingPatch(body: unknown, keyId: string) {
    const profile = this.readProfileOrNull();
    const key = profile && this.activeApiKeySync("id", keyId);
    if (!profile || !key) throw new ApiError(401, "unauthorized", "Invalid API key");
    assertScope({ kind: "tenant", tenantId: profile.id, scopes: key.scopes }, "billing:write");
    if (!this.selfServeCap(profile)) throw billingError("cap_managed_by_camelrun");
    const { monthlyCapUsd, confirm } = billingPatch(body);
    const previous = profile.monthlyCapUsd;
    return this.ctx.storage.transactionSync(() => {
      if (monthlyCapUsd !== previous) {
        const now = Date.now();
        if (!confirm) {
          const preview = capConfirmation(previous, monthlyCapUsd, this.getMonthSpendUsd(now), now);
          if (preview) return preview;
        }

        this.ctx.storage.sql.exec("UPDATE tenant_profile SET monthly_cap_usd=?, limits_updated_at=? WHERE id=1", monthlyCapUsd, now);
        this.recordOpsAuditSync([{ action: "self_serve", field: "monthly_cap_usd", oldValue: previous, newValue: monthlyCapUsd }],
          `api_key:${key.prefix}`, null);
      }
      return { monthlyCapUsd, monthlyCapControl: monthlyCapControl(true) };
    });
  }

  async getUsageDays(days = 30) {
    this.requireProfile();
    return readUsageDays(this.ctx.storage.sql, days);
  }

  async getUsageByAgent(days: number, limit: number) {
    this.requireProfile();
    return readUsageByAgent(this.ctx.storage.sql, days, limit);
  }

  async getAgentUsageDays(idOrKey: string, days: number) {
    const profile = this.requireProfile();
    const agentId = this.resolveAgentSync(profile, idOrKey)?.id ?? (idOrKey.startsWith("agt_") ? idOrKey : null);
    if (!agentId) throw new ApiError(404, "agent_not_found", `Agent '${idOrKey}' not found`);
    return readUsageDays(this.ctx.storage.sql, days, agentId);
  }

  async prepareStripeCheckout(input: { requestId: string; live: boolean; creditMicros: number; billingUrl: string }): Promise<{ orderId: string; billingUrl: string }> {
    this.requireProfile();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec(`INSERT OR IGNORE INTO stripe_checkout_orders (request_id, live, order_id, credit_micros, billing_url, created_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6)`, input.requestId, Number(input.live), crypto.randomUUID(), input.creditMicros, input.billingUrl, Date.now());
      const row = sql.exec<{ order_id: string; credit_micros: number; billing_url: string; created_at: number }>(
        `SELECT order_id, credit_micros, billing_url, created_at FROM stripe_checkout_orders WHERE request_id = ?1 AND live = ?2`, input.requestId, Number(input.live),
      ).one();
      if (row.credit_micros !== input.creditMicros) throw new ApiError(409, "checkout_conflict", "requestId was already used for another credit amount");
      // Stripe can forget idempotency keys after 24h. An ambiguous old create must never be repeated.
      if (Date.now() - row.created_at >= 23 * 60 * 60_000) throw new ApiError(409, "checkout_expired", "Refresh your balance and start a new purchase");
      return { orderId: row.order_id, billingUrl: row.billing_url };
    });
  }

  async reverseStripeCredit(input: { paymentIntent: string; refId: string; creditMicros: number; totalCents: number; amountCents: number; automatic?: boolean }): Promise<{ balanceUsd: number }> {
    this.requireProfile();
    const sql = this.ctx.storage.sql;
    const paid = sql.exec<{ amount_usd: number }>(`SELECT amount_usd FROM credit_ledger WHERE ref_id = ?1 AND kind = 'topup'`, `stripe:${input.paymentIntent}`).toArray()[0];
    if (!paid) {
      if (input.automatic) this.autoTopUp.turnOff("refunded");
      throw new ApiError(503, "stripe_payment_pending", "The original Stripe credit has not arrived; retry");
    }
    // MONEY: receipt, cumulative proportional debit and balance commit together. Out-of-order refunds retry.
    this.ctx.storage.transactionSync(() => {
      if (Math.round(paid.amount_usd * 1e6) !== input.creditMicros) throw new ApiError(502, "stripe_credit_conflict", "The original Stripe credit amount differs");
      const existing = sql.exec<{ payment_intent: string; amount_cents: number }>(`SELECT payment_intent, amount_cents FROM stripe_credit_reversals WHERE ref_id = ?1`, input.refId).toArray()[0];
      if (existing) {
        if (existing.payment_intent !== input.paymentIntent || existing.amount_cents !== input.amountCents) throw new ApiError(502, "stripe_credit_conflict", "Stripe reversal differs from its receipt");
        return;
      }
      const before = sql.exec<{ cents: number }>(`SELECT COALESCE(SUM(amount_cents), 0) AS cents FROM stripe_credit_reversals WHERE payment_intent = ?1`, input.paymentIntent).one().cents;
      const proportional = (cents: number) => Number((BigInt(input.creditMicros) * BigInt(Math.min(cents, input.totalCents)) + BigInt(Math.floor(input.totalCents / 2))) / BigInt(input.totalCents));
      const debitMicros = proportional(before + input.amountCents) - proportional(before);
      sql.exec(`INSERT INTO stripe_credit_reversals (ref_id, payment_intent, amount_cents) VALUES (?1, ?2, ?3)`, input.refId, input.paymentIntent, input.amountCents);
      // A lost dispute overlapping a refund cannot remove more than the originally purchased credit.
      sql.exec(`INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at) VALUES (?1, ?2, ?3, 'refund', ?4, ?5)`,
        randomId("led", 8), input.refId, -debitMicros / 1e6, `Stripe reversal of ${input.paymentIntent}`, Date.now());
      sql.exec(`UPDATE tenant_profile SET balance_usd = balance_usd - ?1 WHERE id = 1`, debitMicros / 1e6);
      if (input.automatic) this.autoTopUp.turnOff("refunded");
    });
    return { balanceUsd: this.requireProfile().balanceUsd };
  }

  async addCredits(input: {
    amountUsd: number;
    refId: string;
    autoTopUpCustomer?: string | null;
    note?: string;
    kind?: "topup" | "grant";
    /** An operator's adjustment: recorded in ops_audit with the balance before and after. */
    audit?: { actor: string; reason?: string | null };
  }): Promise<{ balanceUsd: number }> {
    this.ctx.storage.transactionSync(() => this.addCreditsSync(input));
    return { balanceUsd: this.requireProfile().balanceUsd };
  }

  private addCreditsSync(input: Parameters<TenantDO["addCredits"]>[0]) {
    const profile = this.requireProfile();
    const refId = input.refId.trim();
    if (input.autoTopUpCustomer !== undefined) this.autoTopUp.assertCreditCustomer(input.autoTopUpCustomer, refId);
    const kind = input.kind === "grant" ? "grant" : "topup";
    const reserve = platformCreditReserve(this.env, profile.id);
    if (reserve && refId.startsWith(reserve.prefix)) {
      throw new ApiError(400, "invalid_credit_ref", "The credit reserve reference is reserved");
    }
    const existing = this.ctx.storage.sql
      .exec<{ id: string; amount_usd: number; kind: string }>(`SELECT id, amount_usd, kind FROM credit_ledger WHERE ref_id = ?1 LIMIT 1`, refId)
      .toArray();
    if (refId.startsWith("stripe:") && existing.length && (existing[0].amount_usd !== input.amountUsd || existing[0].kind !== kind)) {
      throw new ApiError(502, "stripe_credit_conflict", "Stripe payment differs from its receipt");
    }
    if (existing.length === 0) {
      if (reserve && input.amountUsd < 0 && profile.balanceUsd + input.amountUsd <= 0) {
        throw new ApiError(409, reserve.code, "The reserve tenant must retain a positive balance");
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
        randomId("led", 8),
        refId,
        input.amountUsd,
        kind,
        input.note ?? null,
        Date.now(),
      );
      this.ctx.storage.sql.exec(
        `UPDATE tenant_profile SET balance_usd = balance_usd + ?1 WHERE id = 1`,
        input.amountUsd,
      );
      if (input.audit) {
        this.recordOpsAuditSync([{
          action: `credit_${kind}`, field: "balance_usd", oldValue: profile.balanceUsd, newValue: roundUsd(profile.balanceUsd + input.amountUsd),
        }], input.audit.actor, input.audit.reason ?? `${input.amountUsd > 0 ? "+" : ""}${input.amountUsd} USD (${refId})`);
      }
    }
  }

  /**
   * MONEY: a downward correction of a usage charge already settled under `originalRefId` (an ElevenLabs estimate
   * replaced by the provider's shorter duration, #1442). In one transaction: one credit under `refId`
   * (`<originalRefId>:<suffix>`; a retry is a no-op), all corrections of a charge together capped at the charge, and
   * the same amount taken off the original charge's UTC day for `model` (and `agentId`) in usage_daily, so the
   * monthly cap and /v2/usage see the corrected spend. A missing original charge is an error the caller retries,
   * never a credit against nothing. Writes: the ledger row, the balance and one or two usage rows, once per refund.
   */
  async correctUsageCharge(input: {
    originalRefId: string;
    refId: string;
    amountUsd: number;
    model: string;
    agentId?: string;
    note?: string;
  }): Promise<{ creditedUsd: number; balanceUsd: number }> {
    this.requireProfile();
    if (!Number.isFinite(input.amountUsd) || input.amountUsd < 0) {
      throw new ApiError(400, "invalid_amount", "A usage correction must be a non-negative amount");
    }
    if (!input.refId.startsWith(`${input.originalRefId}:`)) {
      throw new ApiError(400, "invalid_credit_ref", "A usage correction's refId extends the original charge's refId");
    }
    const creditedUsd = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const prior = sql.exec<{ amount_usd: number }>(`SELECT amount_usd FROM credit_ledger WHERE ref_id = ?1`, input.refId).toArray()[0];
      if (prior) return roundUsd(prior.amount_usd);
      const original = sql.exec<{ amount_usd: number; created_at: number }>(
        `SELECT amount_usd, created_at FROM credit_ledger WHERE ref_id = ?1 AND kind = 'usage'`, input.originalRefId,
      ).toArray()[0];
      if (!original) throw new ApiError(409, "usage_charge_not_found", `No usage charge ${input.originalRefId} to correct`);
      const corrected = sql.exec<{ total: number }>(
        `SELECT COALESCE(SUM(amount_usd), 0) AS total FROM credit_ledger WHERE kind = 'grant' AND ref_id GLOB ?1`,
        `${input.originalRefId.replace(/[*?[]/g, "[$&]")}:*`,
      ).one().total;
      const credit = roundUsd(Math.min(input.amountUsd, Math.max(0, -original.amount_usd - corrected)));
      if (credit <= 0) return 0;
      sql.exec(`INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at) VALUES (?1, ?2, ?3, 'grant', ?4, ?5)`,
        randomId("led", 8), input.refId, credit, input.note ?? null, Date.now());
      sql.exec(`UPDATE tenant_profile SET balance_usd = balance_usd + ?1 WHERE id = 1`, credit);
      const day = new Date(original.created_at).toISOString().slice(0, 10);
      sql.exec(`UPDATE usage_daily SET cost_usd = MAX(0, cost_usd - ?1) WHERE day = ?2 AND model = ?3`, credit, day, input.model);
      if (input.agentId) {
        sql.exec(`UPDATE usage_agent_daily SET cost_usd = MAX(0, cost_usd - ?1) WHERE day = ?2 AND agent_id = ?3 AND model = ?4`,
          credit, day, input.agentId, input.model);
      }
      return credit;
    });
    return { creditedUsd, balanceUsd: this.requireProfile().balanceUsd };
  }

  /**
   * v1 migration credit, once per v1 tenant (refIds `v1-migrate:<v1>:paid` and `:grant`), in one transaction so
   * concurrent claims into this tenant cannot exceed the cap. Unused paid credit moves in full. The unused free grant
   * moves only when this tenant never received a v2 starter grant (cash or Luna), and all v1 grants into this
   * tenant together stay within `grantCapUsd`. A retry returns what the first call recorded.
   */
  async applyV1MigrationCredits(input: { v1Tenant: string; paidUsd: number; grantUsd: number; grantCapUsd: number }): Promise<{
    paidUsd: number;
    grantUsd: number;
    grantSkipped: "v2_starter_credit" | "cap_reached" | null;
    balanceUsd: number;
  }> {
    this.requireProfile();
    const paidRef = `v1-migrate:${input.v1Tenant}:paid`;
    const grantRef = `v1-migrate:${input.v1Tenant}:grant`;
    const money = (value: number) => (Number.isFinite(value) && value > 0 ? Math.floor(value * 1_000_000) / 1_000_000 : 0);
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const find = (refId: string) =>
        sql.exec<{ amount_usd: number }>(`SELECT amount_usd FROM credit_ledger WHERE ref_id = ?1 LIMIT 1`, refId).toArray()[0];
      const insert = (refId: string, amountUsd: number, kind: "topup" | "grant", note: string) => {
        sql.exec(
          `INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
          randomId("led", 8), refId, amountUsd, kind, note, Date.now(),
        );
        sql.exec(`UPDATE tenant_profile SET balance_usd = balance_usd + ?1 WHERE id = 1`, amountUsd);
      };
      const decision = (refId: string) =>
        sql.exec<{ v: string }>(`SELECT v FROM tenant_kv WHERE k = ?1`, `decision:${refId}`).toArray()[0]?.v ?? null;

      let paidUsd = Number(find(paidRef)?.amount_usd ?? 0);
      if (!find(paidRef) && money(input.paidUsd) > 0) {
        paidUsd = money(input.paidUsd);
        insert(paidRef, paidUsd, "topup", "Unused paid credit from your previous camelRun account");
      }

      const priorGrant = find(grantRef);
      let grantUsd = Number(priorGrant?.amount_usd ?? 0);
      let grantSkipped = (decision(grantRef) as "v2_starter_credit" | "cap_reached" | null) ?? null;
      if (!priorGrant && !grantSkipped && money(input.grantUsd) > 0) {
        const starter = sql.exec(`SELECT 1 FROM credit_ledger WHERE (ref_id = 'initial_grant' OR ref_id GLOB 'starter_grant:*') AND amount_usd > 0
          UNION ALL SELECT 1 FROM starter_credit WHERE granted_usd > 0 LIMIT 1`).toArray().length > 0;
        const granted = Number(sql.exec<{ total: number | null }>(
          `SELECT SUM(amount_usd) AS total FROM credit_ledger WHERE ref_id LIKE 'v1-migrate:%:grant'`,
        ).toArray()[0]?.total ?? 0);
        const room = money(Math.max(0, input.grantCapUsd - granted));
        grantUsd = starter ? 0 : Math.min(money(input.grantUsd), room);
        grantSkipped = starter ? "v2_starter_credit" : grantUsd <= 0 ? "cap_reached" : null;
        if (grantUsd > 0) insert(grantRef, grantUsd, "grant", "Unused free credit from your previous camelRun account");
        else sql.exec(`INSERT OR REPLACE INTO tenant_kv (k, v) VALUES (?1, ?2)`, `decision:${grantRef}`, grantSkipped);
      }
      return { paidUsd, grantUsd, grantSkipped };
    });
    return { ...result, balanceUsd: this.requireProfile().balanceUsd };
  }

  /** The one-time console notice of what moved from v1 accounts (merged per v1 tenant), until dismissed. */
  async recordV1MigrationNotice(entry: V1MigrationNoticeEntry): Promise<void> {
    this.requireProfile();
    this.ctx.storage.transactionSync(() => {
      const raw = this.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM tenant_kv WHERE k = 'v1_migration_notice'`).toArray()[0]?.v;
      const notice = (raw ? JSON.parse(raw) : { entries: [], dismissedAt: null }) as V1MigrationNotice;
      const entries = notice.entries.filter(existing => existing.v1Tenant !== entry.v1Tenant);
      entries.push(entry);
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO tenant_kv (k, v) VALUES ('v1_migration_notice', ?1)`,
        JSON.stringify({ entries, dismissedAt: null } satisfies V1MigrationNotice),
      );
    });
  }

  async getV1MigrationNotice(): Promise<V1MigrationNotice | null> {
    this.requireProfile();
    const raw = this.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM tenant_kv WHERE k = 'v1_migration_notice'`).toArray()[0]?.v;
    return raw ? (JSON.parse(raw) as V1MigrationNotice) : null;
  }

  async dismissV1MigrationNotice(): Promise<boolean> {
    this.requireProfile();
    const raw = this.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM tenant_kv WHERE k = 'v1_migration_notice'`).toArray()[0]?.v;
    if (!raw) return false;
    const notice = JSON.parse(raw) as V1MigrationNotice;
    this.ctx.storage.sql.exec(
      `UPDATE tenant_kv SET v = ?1 WHERE k = 'v1_migration_notice'`,
      JSON.stringify({ ...notice, dismissedAt: notice.dismissedAt ?? Date.now() }),
    );
    return true;
  }

  // ---- Infra credit (BYOK VM time) ----
  //
  // MONEY: infra credit lives here, in the tenant's own SQLite, so a BYOK settlement consumes it in the SAME
  // transaction that writes the ledger row. It used to be an R2 JSON read-modify-write with no etag, where parallel
  // runs lost decrements and a transient read error turned covered cost into a platform charge.

  private readInfraCreditSync(): InfraCreditRecord | null {
    const profile = this.readProfileOrNull();
    const row = this.ctx.storage.sql
      .exec<{ granted_usd: number; used_usd: number; note: string | null; created_at: number; updated_at: number }>(
        `SELECT granted_usd, used_usd, note, created_at, updated_at FROM infra_credit WHERE id = 1`,
      )
      .toArray()[0];
    if (!row) return null;
    const grantedUsd = roundUsd(Number(row.granted_usd));
    const usedUsd = roundUsd(Number(row.used_usd));
    return {
      tenantId: profile?.id ?? (this.ctx.id.name ?? ""),
      grantedUsd,
      usedUsd,
      remainingUsd: roundUsd(Math.max(0, grantedUsd - usedUsd)),
      note: row.note,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private infraCreditRemainingSync(): number {
    const row = this.ctx.storage.sql
      .exec<{ remaining: number | null }>(`SELECT granted_usd - used_usd AS remaining FROM infra_credit WHERE id = 1`)
      .toArray()[0];
    return roundUsd(Math.max(0, Number(row?.remaining ?? 0)));
  }

  /** Apply a signed grant inside the caller's transaction. Idempotent on `refId`; returns false when already applied. */
  private applyInfraCreditGrantSync(amountUsd: number, refId: string, note: string | null, now: number): boolean {
    const existing = this.ctx.storage.sql
      .exec(`SELECT 1 FROM infra_credit_refs WHERE ref_id = ?1 LIMIT 1`, refId)
      .toArray();
    if (existing.length > 0) return false;
    this.ctx.storage.sql.exec(
      `INSERT INTO infra_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, 'grant', ?2, ?3)`,
      refId,
      amountUsd,
      now,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO infra_credit (id, granted_usd, used_usd, note, created_at, updated_at)
       VALUES (1, MAX(0, ?1), 0, ?2, ?3, ?3)
       ON CONFLICT(id) DO UPDATE SET
         granted_usd = MAX(0, infra_credit.granted_usd + ?1),
         note = COALESCE(?2, infra_credit.note),
         updated_at = ?3`,
      amountUsd,
      note,
      now,
    );
    return true;
  }

  /**
   * One-time import of the legacy R2 record (`ops/infra-credits/<tenant>.json`). Runs before the first infra-credit
   * read or write of this object; a failing R2 read THROWS so the caller retries (the settlement outbox, an operator)
   * instead of silently starting the tenant at $0.
   */
  private async ensureInfraCreditImported(tenantId: string): Promise<void> {
    this.ensureSql();
    const done = this.ctx.storage.sql
      .exec(`SELECT 1 FROM tenant_kv WHERE k = 'infra_credit_imported' LIMIT 1`)
      .toArray();
    if (done.length > 0) return;
    const legacy = await readLegacyInfraCredit(this.env, tenantId);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const again = this.ctx.storage.sql
        .exec(`SELECT 1 FROM tenant_kv WHERE k = 'infra_credit_imported' LIMIT 1`)
        .toArray();
      if (again.length > 0) return;
      if (legacy) {
        this.ctx.storage.sql.exec(
          `INSERT INTO infra_credit (id, granted_usd, used_usd, note, created_at, updated_at)
           VALUES (1, ?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(id) DO UPDATE SET
             granted_usd = infra_credit.granted_usd + ?1,
             used_usd = infra_credit.used_usd + ?2,
             note = COALESCE(infra_credit.note, ?3),
             updated_at = ?5`,
          legacy.grantedUsd,
          legacy.usedUsd,
          legacy.note ?? null,
          legacy.createdAt,
          now,
        );
        // The legacy record kept only the ids of applied grants/settlements; carry them so a late retry of an
        // already-applied ref is still a no-op.
        for (const ref of legacy.grantRefs ?? []) {
          this.ctx.storage.sql.exec(
            `INSERT OR IGNORE INTO infra_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, 'grant', 0, ?2)`,
            ref,
            now,
          );
        }
        for (const ref of legacy.settledRefs ?? []) {
          this.ctx.storage.sql.exec(
            `INSERT OR IGNORE INTO infra_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, 'usage', 0, ?2)`,
            ref,
            now,
          );
        }
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO tenant_kv (k, v) VALUES ('infra_credit_imported', ?1)`,
        String(now),
      );
    });
  }

  async getInfraCredit(): Promise<InfraCreditRecord | null> {
    const profile = this.readProfileOrNull();
    if (!profile) return null;
    await this.ensureInfraCreditImported(profile.id);
    return this.readInfraCreditSync();
  }

  async grantInfraCredit(input: {
    amountUsd: number;
    refId: string;
    note?: string | null;
    audit?: { actor: string; reason?: string | null };
  }): Promise<InfraCreditRecord> {
    const profile = this.requireProfile();
    const amountUsd = roundUsd(Number(input.amountUsd));
    if (!Number.isFinite(amountUsd) || amountUsd === 0) {
      throw new ApiError(400, "invalid_request", "`amountUsd` must be a non-zero number");
    }
    const refId = input.refId.trim();
    if (!refId) {
      throw new ApiError(400, "invalid_request", "`refId` is required");
    }
    await this.ensureInfraCreditImported(profile.id);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      const before = this.readInfraCreditSync()?.remainingUsd ?? 0;
      this.applyInfraCreditGrantSync(amountUsd, refId, input.note ?? null, now);
      const after = this.readInfraCreditSync()?.remainingUsd ?? 0;
      if (input.audit && after !== before) {
        this.recordOpsAuditSync([{ action: "infra_credit_grant", field: "infra_credit_usd", oldValue: before, newValue: after }],
          input.audit.actor, input.audit.reason ?? `${amountUsd} USD (${refId})`, now);
      }
    });
    return this.readInfraCreditSync()!;
  }

  async settleUsage(input: {
    refId: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    vmMs: number;
    /** Wall-clock ms a run spent in `running` status; already priced into `costUsd` (and for BYOK, into the infra charge). */
    agentMs?: number;
    /**
     * Platform-paid amount. For a BYOK settlement this is the infra (VM) cost: infra credit covers it first, and
     * only the uncovered remainder is charged to the balance (never below zero).
     */
    costUsd: number;
    note?: string;
    agentId?: string;
    actor?: string;
    byok?: boolean;
    skipLedger?: boolean;
    /** pending_cost rows only (owePendingCost): the OpenRouter generation whose cost is settled. Ignored here. */
    generationId?: string | null;
    /** Individual model responses; auxiliary metering passes zero. Omitted by legacy callers. */
    responseCount?: number;
  }): Promise<{ settled: true; infraCoveredUsd?: number }> {
    const profile = this.readProfileOrNull();
    if (!profile) {
      // A charge addressed to a tenant that never ran initTenant (or was deleted) has nowhere to land. Acknowledge
      // it so outboxes do not retry forever, but say so.
      console.error(JSON.stringify({
        event: "settlement_dropped",
        source: "tenant-do",
        reason: "tenant_not_initialized",
        refId: input.refId,
        costUsd: input.costUsd,
      }));
      recordCriticalSignal(this.env.ANALYTICS, "settlement_dropped", { costUsd: input.costUsd, detail: `tenant-do ${input.refId}: tenant_not_initialized` });
      return { settled: true };
    }
    const now = Date.now();
    const day = new Date(now).toISOString().slice(0, 10);
    const isByok = input.byok === true;
    const responseCount = input.responseCount ?? 1;
    if (!Number.isSafeInteger(responseCount) || responseCount < 0) {
      throw new ApiError(400, "invalid_response_count", "responseCount must be a non-negative integer");
    }

    // Free/zero-cost metered events (e.g. image:resvg renders) record usage_daily without polluting
    // credit_ledger / /v2/billing's money ledger with $0 entries.
    if (input.skipLedger && Math.abs(input.costUsd) === 0) {
      this.ctx.storage.transactionSync(() => {
        recordDailyUsage(this.ctx.storage.sql, day, input, responseCount, 0);
      });
      return { settled: true };
    }

    const rawCharge = Math.abs(input.costUsd);
    if (isByok && rawCharge > 0) {
      // The legacy R2 record must be in SQLite before infra credit is consumed; a failed read throws and the
      // outbox retries the whole settlement.
      await this.ensureInfraCreditImported(profile.id);
    }

    let infraCoveredUsd = 0;
    const wroteLedgerRow = this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec(`SELECT 1 FROM credit_ledger WHERE ref_id = ?1
               UNION ALL SELECT 1 FROM starter_credit_refs WHERE kind = 'usage' AND ref_id = ?1 LIMIT 1`, input.refId)
        .toArray();
      if (existing.length === 0) {
        const currentProfile = this.readProfileOrNull();
        if (!currentProfile) return;
        const currentBalance = currentProfile.balanceUsd;
        // MONEY: Record the infra-credit draw, the usage charge, and any internal reserve grant atomically.
        // A BYOK settlement's costUsd is infra (VM) cost: infra credit covers it first, then the remainder is
        // clamped to the balance so BYOK never drives platform balanceUsd negative.
        let platformDue = rawCharge;
        let starterCoveredUsd = 0;
        if (!isByok && rawCharge > 0 && isStarterCreditModel(input.model)) {
          const starter = this.readStarterCredit();
          if (starter) {
            starterCoveredUsd = roundUsd(Math.min(starter.remainingUsd, rawCharge));
            if (starterCoveredUsd > 0) {
              this.ctx.storage.sql.exec(
                "INSERT INTO starter_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, 'usage', ?2, ?3)",
                input.refId, starterCoveredUsd, now,
              );
              this.ctx.storage.sql.exec("UPDATE starter_credit SET used_usd = used_usd + ?1, updated_at = ?2 WHERE id = 1", starterCoveredUsd, now);
            }
            // Waive only the spillover on the draw that exhausts starter funds at zero cash.
            platformDue = starterCoveredUsd > 0 && currentBalance <= 0 ? 0 : roundUsd(Math.max(0, rawCharge - starterCoveredUsd));
          }
        }
        if (isByok && rawCharge > 0) {
          const alreadyDrawn = this.ctx.storage.sql
            .exec(`SELECT 1 FROM infra_credit_refs WHERE ref_id = ?1 LIMIT 1`, input.refId)
            .toArray();
          if (alreadyDrawn.length === 0) {
            infraCoveredUsd = roundUsd(Math.min(this.infraCreditRemainingSync(), rawCharge));
            if (infraCoveredUsd > 0) {
              this.ctx.storage.sql.exec(
                `UPDATE infra_credit SET used_usd = used_usd + ?1, updated_at = ?2 WHERE id = 1`,
                infraCoveredUsd,
                now,
              );
            }
            this.ctx.storage.sql.exec(
              `INSERT INTO infra_credit_refs (ref_id, kind, amount_usd, created_at) VALUES (?1, 'usage', ?2, ?3)`,
              input.refId,
              infraCoveredUsd,
              now,
            );
          }
          platformDue = roundUsd(Math.max(0, rawCharge - infraCoveredUsd));
        }
        const charge = isByok
          ? Math.min(Math.max(0, currentBalance), roundUsd(platformDue))
          : platformDue;
        const remaining = currentBalance - charge;
        this.ctx.storage.sql.exec(
          `INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at)
           VALUES (?1, ?2, ?3, 'usage', ?4, ?5)`,
          randomId("led", 8),
          input.refId,
          -charge,
          input.note ?? null,
          now,
        );
        // BYOK meters the cash charge after infra credit and clamping. Platform usage includes starter-covered spend.
        recordDailyUsage(this.ctx.storage.sql, day, input, responseCount, isByok ? charge : rawCharge);
        if (input.agentId && input.actor && input.actor.trim()) {
          this.ctx.storage.sql.exec(
            `INSERT OR IGNORE INTO agent_actors_daily (day, agent_id, actor) VALUES (?1, ?2, ?3)`,
            day,
            input.agentId,
            input.actor.trim(),
          );
        }
        if (input.agentId) {
          this.ctx.storage.sql.exec(
            `UPDATE agents_index SET updated_at = MAX(updated_at, ?1) WHERE id = ?2`,
            now,
            input.agentId,
          );
        }
        const reserve = platformCreditReserve(this.env, currentProfile.id);
        if (reserve && remaining < 15) {
          this.ctx.storage.sql.exec(
            `INSERT INTO credit_ledger (id, ref_id, amount_usd, kind, note, created_at)
             VALUES (?1, ?2, ?3, 'grant', ?4, ?5)`,
            randomId("led", 8),
            reserve.prefix + input.refId,
            25 - remaining,
            reserve.note,
            now,
          );
          this.ctx.storage.sql.exec(`UPDATE tenant_profile SET balance_usd = 25 WHERE id = 1`);
        } else if (charge > 0) {
          this.ctx.storage.sql.exec(`UPDATE tenant_profile SET balance_usd = balance_usd - ?1 WHERE id = 1`, charge);
        }
        return true;
      }
    });
    if (wroteLedgerRow && this.env.STRIPE_AUTO_TOP_UP === "on") await this.autoTopUp.maybeTopUp();
    return { settled: true, ...(isByok ? { infraCoveredUsd } : {}) };
  }

  private acquireSlotSync(
    profile: TenantProfile | null,
    runId: string,
    agentId: string,
    ttlMs = 600_000,
  ): { acquired: true; balanceUsd: number; active: number; limit: number } {
    const limit = profile?.concurrencyLimit ?? 25;
    const balanceUsd = profile?.balanceUsd ?? 0;
    const now = Date.now();
    this.pruneExpiredLeases(now);

    const existingAgentLease = this.ctx.storage.sql
      .exec<{ run_id: string }>(
        `SELECT run_id FROM active_leases WHERE agent_id = ?1 LIMIT 1`,
        agentId,
      )
      .toArray();

    const currentActive = this.countBusyAgents(now);
    if (existingAgentLease.length === 0 && currentActive >= limit) {
      throw new ApiError(
        429,
        "concurrency_limit_exceeded",
        `Busy agent concurrency limit reached (${currentActive}/${limit})`,
      );
    }

    const expiresAt = now + ttlMs;
    this.ctx.storage.sql.exec(
      `INSERT INTO active_leases (run_id, agent_id, acquired_at, expires_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(run_id) DO UPDATE SET expires_at = excluded.expires_at`,
      runId,
      agentId,
      now,
      expiresAt,
    );

    return {
      acquired: true,
      balanceUsd,
      active: this.countBusyAgents(now),
      limit,
    };
  }

  async acquireSlot(
    runId: string,
    agentId: string,
    ttlMs = 600_000,
    prefetchDefaultFor?: { keyScope: string | null },
  ): Promise<{
    acquired: true; balanceUsd: number; active: number; limit: number; defaultModel?: string;
    prefetchedProvider?: { model: string; keyScope: string | null; credentials: ProviderCredentials | null };
  }> {
    try {
      (await this.ensureAbuseIdentity()).assertAdmission();
    } catch(error) {
      const api=extractApiError(error);
      if(api && api.status>=400 && api.status<500) throw error;
      console.warn({event:"abuse_admission_fail_open",tenantId:this.readProfileOrNull()?.id,method:"acquireSlot"});
    }
    const profile = this.readProfileOrNull();
    const defaultModel = profile ? this.starterModelSettings(profile).defaultModel : concreteModelId("camelrun/default", this.env);
    // A delayed turn needs the credential for its scope at execution time. Read it with the lease.
    const prefetchedProvider = prefetchDefaultFor && await this.prefetchProvider(defaultModel, prefetchDefaultFor.keyScope);
    return {
      ...this.acquireSlotSync(profile, runId, agentId, ttlMs),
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
  async renewSlot(runId: string, agentId: string, ttlMs = 600_000): Promise<{ expiresAt: number }> {
    this.ensureSql();
    const now = Date.now();
    const tomb = this.ctx.storage.kv.get<number>(`slot_released:${runId}`);
    if (tomb !== undefined && tomb > now) return { expiresAt: now }; // released: a late renew must not resurrect it
    const expiresAt = now + Math.min(Math.max(ttlMs, 0), MAX_SLOT_RENEW_TTL_MS);
    this.ctx.storage.sql.exec(
      `INSERT INTO active_leases (run_id, agent_id, acquired_at, expires_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(run_id) DO UPDATE SET expires_at = excluded.expires_at`,
      runId,
      agentId,
      now,
      expiresAt,
    );
    return { expiresAt };
  }

  async releaseSlot(runId: string): Promise<void> {
    this.ensureSql();
    this.ctx.storage.sql.exec(`DELETE FROM active_leases WHERE run_id = ?1`, runId);
    const now = Date.now();
    this.ctx.storage.kv.put(`slot_released:${runId}`, now + SLOT_RELEASE_TOMBSTONE_MS);
    // Drop expired tombstones so the kv doesn't grow without bound.
    for (const [k, v] of this.ctx.storage.kv.list<number>({ prefix: "slot_released:" })) {
      if (v <= now) this.ctx.storage.kv.delete(k);
    }
  }

  /**
   * A lease on one open Chromium (Browser Run) session of `agentId`, counted against the tenant's
   * `browserSessionLimit` across all its agents. Answers `ok: false` (nothing taken) at the cap; the same session
   * asking again refreshes its lease. A lease lapses at `ttlMs` (the session's maximum lifetime plus a grace) if its
   * release never arrives; every close releases it, and deleting the agent drops all of its leases.
   */
  async acquireBrowserSessionLease(agentId: string, sessionId: string, ttlMs: number): Promise<{ ok: boolean; open: number; limit: number }> {
    this.ensureSql();
    const limit = this.readProfileOrNull()?.browserSessionLimit ?? BROWSER_TENANT_SESSION_LIMIT_DEFAULT;
    const now = Date.now();
    this.ctx.storage.sql.exec(`DELETE FROM browser_session_leases WHERE expires_at <= ?1`, now);
    const held = this.ctx.storage.sql
      .exec(`SELECT 1 FROM browser_session_leases WHERE agent_id = ?1 AND session_id = ?2`, agentId, sessionId)
      .toArray().length > 0;
    const open = this.openBrowserSessionCount();
    if (!held && open >= limit) {
      console.info(JSON.stringify({ event: "browser_session_limit", tenantId: this.readProfileOrNull()?.id, agentId, open, limit }));
      return { ok: false, open, limit };
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO browser_session_leases (agent_id, session_id, opened_at, expires_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(agent_id, session_id) DO UPDATE SET expires_at = excluded.expires_at`,
      agentId, sessionId, now, now + Math.max(0, ttlMs),
    );
    return { ok: true, open: this.openBrowserSessionCount(), limit };
  }

  async releaseBrowserSessionLease(agentId: string, sessionId: string): Promise<void> {
    this.ensureSql();
    this.ctx.storage.sql.exec(`DELETE FROM browser_session_leases WHERE agent_id = ?1 AND session_id = ?2`, agentId, sessionId);
  }

  /** The tenant's open Chromium sessions (unexpired leases), across its agents. */
  async openBrowserSessions(): Promise<{ open: number; limit: number }> {
    this.ensureSql();
    this.ctx.storage.sql.exec(`DELETE FROM browser_session_leases WHERE expires_at <= ?1`, Date.now());
    return { open: this.openBrowserSessionCount(), limit: this.readProfileOrNull()?.browserSessionLimit ?? BROWSER_TENANT_SESSION_LIMIT_DEFAULT };
  }

  private openBrowserSessionCount(): number {
    return Number(this.ctx.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM browser_session_leases`).one().n);
  }

  async claimTextRun(key: string): Promise<void> {
    if (!this.textRunSchemaReady) {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS text_run_starts (
          request_key TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL
        );
      `);
      this.textRunSchemaReady = true;
    }
    const now = Date.now();
    // Keep only opaque keys. Expire them after 60s of work plus 60s of replay protection and prune on the next call.
    this.ctx.storage.sql.exec(`DELETE FROM text_run_starts WHERE expires_at <= ?1`, now);
    const rows = this.ctx.storage.sql.exec(
      `INSERT INTO text_run_starts (request_key, expires_at) VALUES (?1, ?2)
       ON CONFLICT DO NOTHING RETURNING request_key`,
      key, now + 120_000,
    ).toArray();
    if (rows.length === 0) throw new ApiError(409, "duplicate_request", "This text run has already been requested");
  }

  async checkRateLimit(bucketKey = "api", cost = 1): Promise<void> {
    const profile = this.readProfileOrNull();
    const capacity = Math.max(10, profile?.rateLimitRpm ?? 600);
    const refillPerMs = capacity / 60_000;
    const now = Date.now();

    const row = this.ctx.storage.sql
      .exec<{ tokens: number; updated_at: number }>(
        `SELECT tokens, updated_at FROM rate_buckets WHERE bucket_key = ?1`,
        bucketKey,
      )
      .toArray()[0];

    let tokens = capacity;
    if (row) {
      const elapsed = Math.max(0, now - row.updated_at);
      tokens = Math.min(capacity, row.tokens + elapsed * refillPerMs);
    }

    if (tokens < cost) {
      throw new ApiError(429, "rate_limited", "Tenant rate limit exceeded");
    }

    tokens -= cost;
    this.ctx.storage.sql.exec(
      `INSERT INTO rate_buckets (bucket_key, tokens, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(bucket_key) DO UPDATE SET tokens = excluded.tokens, updated_at = excluded.updated_at`,
      bucketKey,
      tokens,
      now,
    );
  }

  // ---- 4. Definitions ----

  private normalizeDefinitionConfig(config: AgentUpsertInput): AgentUpsertInput {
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
    assertModelNotRetired(normalizedConfig.model, this.env);
    return normalizedConfig;
  }

  async upsertDefinition(
    slug: string,
    config: AgentUpsertInput,
  ): Promise<{ slug: string; config: AgentUpsertInput; updatedAt: number }> {
    this.requireProfile();
    const normalizedConfig = this.normalizeDefinitionConfig(config);
    // Stored with its header values sealed; the result carries them as given.
    const stored = await sealConfigHeaders(this.env, this.requireProfile().id, normalizedConfig);
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO definitions (slug, config_json, created_at, updated_at, headers_sealed_by)
       VALUES (?1, ?2, ?3, ?3, ?4)
       ON CONFLICT(slug) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at,
         headers_sealed_by = excluded.headers_sealed_by`,
      slug,
      JSON.stringify(stored),
      now,
      headerSealState(stored),
    );
    return { slug, config: await openConfigHeaders(this.env, this.requireProfile().id, stored), updatedAt: now };
  }

  /**
   * A stored definition as an RPC result carries it: header values opened, so no sealed value leaves this object (an
   * AgentDO still on code from before sealing could not open one). A row from before sealing is sealed in place
   * first (lazy migration, V2-L16), unless a write changed it meanwhile.
   */
  private async definitionForRpc(row: { slug: string; config_json: string; updated_at: number }): Promise<AgentUpsertInput> {
    const tenantId = this.requireProfile().id;
    const config = JSON.parse(row.config_json) as AgentUpsertInput;
    if (needsHeaderSealing(this.env, config)) {
      const sealed = await sealConfigHeaders(this.env, tenantId, config);
      this.ctx.storage.sql.exec(
        `UPDATE definitions SET config_json = ?2, headers_sealed_by = ?3 WHERE slug = ?1 AND config_json = ?4`,
        row.slug,
        JSON.stringify(sealed),
        headerSealState(sealed),
        row.config_json,
      );
    }
    return openConfigHeaders(this.env, tenantId, config);
  }

  /** `PUT /v2/definitions/:slug` with `If-None-Match: *` (V2-L22): an existing slug is `412 definition_exists`. */
  async createDefinition(
    slug: string,
    config: AgentUpsertInput,
  ): Promise<{ slug: string; config: AgentUpsertInput; updatedAt: number }> {
    this.requireProfile();
    const normalizedConfig = this.normalizeDefinitionConfig(config);
    const stored = await sealConfigHeaders(this.env, this.requireProfile().id, normalizedConfig);
    // The check and the insert run with no await between them, so two create-only PUTs for one slug get one 412.
    const existing = this.ctx.storage.sql.exec(`SELECT 1 FROM definitions WHERE slug = ?1 LIMIT 1`, slug).toArray();
    if (existing.length) throw new ApiError(412, "definition_exists", `Definition '${slug}' already exists`);
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO definitions (slug, config_json, created_at, updated_at, headers_sealed_by) VALUES (?1, ?2, ?3, ?3, ?4)`,
      slug,
      JSON.stringify(stored),
      now,
      headerSealState(stored),
    );
    return { slug, config: await openConfigHeaders(this.env, this.requireProfile().id, stored), updatedAt: now };
  }

  async getDefinition(slug: string): Promise<{
    slug: string;
    config: AgentUpsertInput;
    createdAt: number;
    updatedAt: number;
  } | null> {
    if (!this.readProfileOrNull()) return null;
    const row = this.ctx.storage.sql
      .exec<{ slug: string; config_json: string; created_at: number; updated_at: number }>(
        `SELECT slug, config_json, created_at, updated_at FROM definitions WHERE slug = ?1 LIMIT 1`,
        slug,
      )
      .toArray()[0];
    if (!row) return null;
    return {
      slug: row.slug,
      config: await this.definitionForRpc(row),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async listDefinitions(): Promise<
    Array<{ slug: string; config: AgentUpsertInput; createdAt: number; updatedAt: number }>
  > {
    this.requireProfile();
    const rows = this.ctx.storage.sql
      .exec<{ slug: string; config_json: string; created_at: number; updated_at: number }>(
        `SELECT slug, config_json, created_at, updated_at FROM definitions ORDER BY slug ASC`,
      )
      .toArray();
    return Promise.all(rows.map(async (r) => ({
      slug: r.slug,
      config: await this.definitionForRpc(r),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })));
  }

  async deleteDefinition(slug: string): Promise<boolean> {
    this.requireProfile();
    const existing = this.ctx.storage.sql
      .exec<{ slug: string }>(`SELECT slug FROM definitions WHERE slug = ?1 LIMIT 1`, slug)
      .toArray();
    if (existing.length === 0) return false;
    this.ctx.storage.sql.exec(`DELETE FROM definitions WHERE slug = ?1`, slug);
    return true;
  }

  // ---- 4a. Compatibility-layer documents (the `/anthropic/v1/*` and `/openai/v1/*` facades' objects) ----
  //
  // Each tenant's documents live in its own TenantDO, so one tenant can never name another's. A facade owns its
  // namespaces (`cma.*` for worker/src/compat/anthropic/, `oai.*` for worker/src/compat/openai/). The Anthropic facade
  // drops credentials before it writes; the OpenAI facade seals MCP credentials with VAULT_SECRET (AES-GCM) first, and
  // both facades' vault credentials are sealed the same way (worker/src/compat/vaults.ts).

  async compatPut(
    namespace: string,
    id: string,
    doc: Record<string, unknown>,
    parent?: string | null,
    opts?: { ifAbsent?: boolean; createdAt?: number },
  ): Promise<{ createdAt: number; updatedAt: number; written: boolean }> {
    this.requireProfile();
    return this.compatPutSync(namespace, id, doc, parent, opts);
  }

  private compatPutSync(
    namespace: string,
    id: string,
    doc: Record<string, unknown>,
    parent?: string | null,
    opts?: { ifAbsent?: boolean; createdAt?: number },
  ): { createdAt: number; updatedAt: number; written: boolean } {
    const json = JSON.stringify(doc);
    if (json.length > COMPAT_DOC_MAX_BYTES) {
      throw new ApiError(413, "compat_doc_too_large", `Compatibility object exceeds ${COMPAT_DOC_MAX_BYTES} bytes`);
    }
    const sql = this.ctx.storage.sql;
    const existing = sql
      .exec<{ created_at: number }>(`SELECT created_at FROM compat_docs WHERE namespace = ?1 AND id = ?2`, namespace, id)
      .toArray()[0];
    if (existing && opts?.ifAbsent) return { createdAt: existing.created_at, updatedAt: existing.created_at, written: false };
    if (!existing) {
      const count = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM compat_docs WHERE namespace = ?1`, namespace).one().n;
      if (count >= COMPAT_DOCS_PER_NAMESPACE) {
        throw new ApiError(429, "compat_doc_limit", `This account has reached ${COMPAT_DOCS_PER_NAMESPACE} ${namespace} objects`);
      }
    }
    const now = Date.now();
    // `createdAt` sets the list order of a new document (an imported object keeps its source's); an update keeps it.
    const createdAt = existing?.created_at ?? opts?.createdAt ?? now;
    sql.exec(
      `INSERT INTO compat_docs (namespace, id, parent, doc_json, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(namespace, id) DO UPDATE SET doc_json = excluded.doc_json, parent = excluded.parent,
         updated_at = excluded.updated_at`,
      namespace,
      id,
      parent ?? null,
      json,
      createdAt,
      now,
    );
    return { createdAt, updatedAt: now, written: true };
  }

  /**
   * Replaces a vault credential document only when the stored credential still has `expectedUpdatedAt` (`compat/vaults.ts`
   * and the OAuth refresh write through this, so neither overwrites the other's tokens). False when it changed or is gone.
   */
  async vaultCredentialCas(namespace: string, id: string, expectedUpdatedAt: number, credential: Record<string, unknown>, parent: string): Promise<boolean> {
    this.requireProfile();
    return this.vaultCredentialCasSync(namespace, id, expectedUpdatedAt, credential, parent);
  }

  private vaultCredentialCasSync(namespace: string, id: string, expectedUpdatedAt: number, credential: Record<string, unknown>, parent: string | null): boolean {
    if (!/^(cma|oai)\.vault_credential$/.test(namespace)) throw new ApiError(400, "invalid_request", "vaultCredentialCas: not a vault credential namespace");
    const row = this.ctx.storage.sql
      .exec<{ doc_json: string; parent: string | null }>(`SELECT doc_json, parent FROM compat_docs WHERE namespace = ?1 AND id = ?2`, namespace, id)
      .toArray()[0];
    if (!row) return false;
    const stored = (JSON.parse(row.doc_json) as { credential?: { updated_at?: unknown } }).credential;
    if (!stored || stored.updated_at !== expectedUpdatedAt) return false;
    this.compatPutSync(namespace, id, { credential }, parent ?? row.parent);
    return true;
  }

  /** Vault OAuth refresh in this code (`compat/vault-oauth.ts`); code from before it has no such method. */
  async vaultOAuthSupport(): Promise<{ version: number }> {
    return { version: 1 };
  }

  /**
   * A vault `mcp_oauth` credential's access token, refreshed first when `req` calls for it. Concurrent requests for one
   * credential share one refresh, so a rotating refresh token is spent once.
   */
  async vaultOAuthToken(req: VaultOAuthTokenRequest): Promise<VaultOAuthTokenResult> {
    const profile = this.requireProfile();
    if (req.tenantId !== profile.id) throw new ApiError(403, "forbidden", "vaultOAuthToken: another account's credential");
    const key = `${req.facade}:${req.credentialId}`;
    const running = this.vaultOAuthInFlight.get(key);
    if (running) return running;
    const task = refreshVaultCredential(
      {
        env: this.env,
        get: (ns, id) => {
          const row = this.ctx.storage.sql.exec<{ doc_json: string }>(`SELECT doc_json FROM compat_docs WHERE namespace = ?1 AND id = ?2`, ns, id).toArray()[0];
          return row ? (JSON.parse(row.doc_json) as Record<string, unknown>) : null;
        },
        cas: (ns, id, expected, credential) => this.vaultCredentialCasSync(ns, id, expected, credential, null),
        // Managed Agents vaults only (`cma`): `vault_credential.refresh_failed`.
        onRefreshRefused: req.facade === "cma"
          ? (cred) => this.ctx.waitUntil(this.emitCmaWebhooks([{ type: "vault_credential.refresh_failed", id: cred.id, extra: { vault_id: cred.vault_id } }]).catch(() => 0))
          : undefined,
      },
      req,
    ).finally(() => this.vaultOAuthInFlight.delete(key));
    this.vaultOAuthInFlight.set(key, task);
    return task;
  }

  async compatGet(namespace: string, id: string): Promise<Record<string, unknown> | null> {
    if (!this.readProfileOrNull()) return null;
    const row = this.ctx.storage.sql
      .exec<{ doc_json: string }>(
        `SELECT doc_json FROM compat_docs WHERE namespace = ?1 AND id = ?2 LIMIT 1`,
        namespace,
        id,
      )
      .toArray()[0];
    return row ? (JSON.parse(row.doc_json) as Record<string, unknown>) : null;
  }

  /**
   * Lists by creation order. `after` is an opaque `${createdAt}:${id}` cursor from a previous page; `afterId` is the id
   * of the last document of the previous page (OpenAI's cursor pages), and an unknown one is an empty page.
   */
  async compatList(
    namespace: string,
    opts?: { parent?: string | null; limit?: number; after?: string; afterId?: string | null; order?: "asc" | "desc" },
  ): Promise<{ docs: Array<Record<string, unknown>>; next: string | null }> {
    this.requireProfile();
    const limit = Math.min(Math.max(Math.floor(opts?.limit ?? 20), 1), 1000);
    const desc = opts?.order === "desc";
    let afterTs = NaN;
    let afterId = "";
    if (opts?.afterId) {
      const row = this.ctx.storage.sql
        .exec<{ created_at: number }>(
          `SELECT created_at FROM compat_docs WHERE namespace = ?1 AND id = ?2`,
          namespace,
          opts.afterId,
        )
        .toArray()[0];
      if (!row) return { docs: [], next: null };
      afterTs = row.created_at;
      afterId = opts.afterId;
    } else {
      const sep = opts?.after ? opts.after.indexOf(":") : -1;
      afterTs = sep > 0 ? Number(opts!.after!.slice(0, sep)) : NaN;
      afterId = sep > 0 ? opts!.after!.slice(sep + 1) : "";
    }
    const hasAfter = Number.isFinite(afterTs);
    const cmp = desc ? "<" : ">";
    const rows = this.ctx.storage.sql
      .exec<{ id: string; doc_json: string; created_at: number }>(
        `SELECT id, doc_json, created_at FROM compat_docs
         WHERE namespace = ?1
           AND (?2 IS NULL OR parent = ?2)
           AND (?3 = 0 OR (created_at, id) ${cmp} (?4, ?5))
         ORDER BY created_at ${desc ? "DESC" : "ASC"}, id ${desc ? "DESC" : "ASC"}
         LIMIT ?6`,
        namespace,
        opts?.parent ?? null,
        hasAfter ? 1 : 0,
        hasAfter ? afterTs : 0,
        afterId,
        limit + 1,
      )
      .toArray();
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      docs: page.map((r) => JSON.parse(r.doc_json) as Record<string, unknown>),
      next: rows.length > limit && last ? `${last.created_at}:${last.id}` : null,
    };
  }

  async compatDelete(namespace: string, id: string): Promise<boolean> {
    this.requireProfile();
    // A document's timer goes with it.
    this.ctx.storage.sql.exec(`DELETE FROM compat_timers WHERE namespace = ?1 AND id = ?2`, namespace, id);
    return this.ctx.storage.sql.exec(`DELETE FROM compat_docs WHERE namespace = ?1 AND id = ?2`, namespace, id).rowsWritten > 0;
  }

  /** Several documents of one namespace in one call, in the order of `ids` (null where absent). At most 1000. */
  async compatGetMany(namespace: string, ids: string[]): Promise<Array<Record<string, unknown> | null>> {
    if (!this.readProfileOrNull()) return ids.map(() => null);
    if (ids.length > 1000) throw new ApiError(400, "invalid_request", "compatGetMany: at most 1000 ids");
    const sql = this.ctx.storage.sql;
    return ids.map((id) => {
      const row = sql.exec<{ doc_json: string }>(`SELECT doc_json FROM compat_docs WHERE namespace = ?1 AND id = ?2 LIMIT 1`, namespace, id).toArray()[0];
      return row ? (JSON.parse(row.doc_json) as Record<string, unknown>) : null;
    });
  }

  /** Writes and deletes documents in one transaction (a memory store's index after one camelFS commit). */
  async compatBatch(ops: Array<{ namespace: string; id: string; doc?: Record<string, unknown> | null; parent?: string | null }>): Promise<void> {
    this.requireProfile();
    this.ctx.storage.transactionSync(() => {
      for (const op of ops) {
        if (op.doc) this.compatPutSync(op.namespace, op.id, op.doc, op.parent);
        else this.ctx.storage.sql.exec(`DELETE FROM compat_docs WHERE namespace = ?1 AND id = ?2`, op.namespace, op.id);
      }
    });
  }

  /**
   * Deletes one version of a facade skill in one transaction (`compat/anthropic/skills.ts`, #1447): the skill must keep
   * at least one other version, and when the deleted version was its `latest_version_id`, the newest remaining version
   * becomes latest. Concurrent deletes are serialized here, so they can never leave a skill without a version. The
   * version's files (its camelRun skill) are removed by the caller after this commits.
   *
   * `skill` documents are `{ skill: { id, latest_version_id, updated_at, … }, … }`; `version` documents are
   * `{ version: { id, skill_id, … }, … }` with the skill id as their parent.
   */
  async compatDeleteSkillVersion(params: {
    skillNamespace: string;
    versionNamespace: string;
    skillId: string;
    versionId: string;
    now: string;
  }): Promise<
    | { status: "deleted"; version: Record<string, unknown>; skill: Record<string, unknown> }
    | { status: "not_found" }
    | { status: "last_version" }
  > {
    this.requireProfile();
    const sql = this.ctx.storage.sql;
    const read = (namespace: string, id: string) => {
      const row = sql.exec<{ doc_json: string }>(`SELECT doc_json FROM compat_docs WHERE namespace = ?1 AND id = ?2 LIMIT 1`, namespace, id).toArray()[0];
      return row ? (JSON.parse(row.doc_json) as Record<string, unknown>) : null;
    };
    return this.ctx.storage.transactionSync(() => {
      const skillDoc = read(params.skillNamespace, params.skillId);
      const versionDoc = read(params.versionNamespace, params.versionId);
      const skill = skillDoc?.skill as Record<string, unknown> | undefined;
      if (!skillDoc || !skill || !versionDoc || (versionDoc.version as Record<string, unknown> | undefined)?.skill_id !== params.skillId) {
        return { status: "not_found" as const };
      }
      const count = sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM compat_docs WHERE namespace = ?1 AND parent = ?2`, params.versionNamespace, params.skillId)
        .one().n;
      if (count < 2) return { status: "last_version" as const };
      sql.exec(`DELETE FROM compat_docs WHERE namespace = ?1 AND id = ?2`, params.versionNamespace, params.versionId);
      let nextSkill = skillDoc;
      if (skill.latest_version_id === params.versionId) {
        const newest = sql
          .exec<{ id: string }>(
            `SELECT id FROM compat_docs WHERE namespace = ?1 AND parent = ?2 ORDER BY created_at DESC, id DESC LIMIT 1`,
            params.versionNamespace,
            params.skillId,
          )
          .one();
        nextSkill = { ...skillDoc, skill: { ...skill, latest_version_id: newest.id, updated_at: params.now } };
        this.compatPutSync(params.skillNamespace, params.skillId, nextSkill);
      }
      return { status: "deleted" as const, version: versionDoc, skill: nextSkill };
    });
  }

  /** Deletes every document of `namespace` whose parent is `parent` (a deleted memory store's memories). */
  async compatDeleteByParent(namespace: string, parent: string): Promise<number> {
    this.requireProfile();
    return this.ctx.storage.sql.exec(`DELETE FROM compat_docs WHERE namespace = ?1 AND parent = ?2`, namespace, parent).rowsWritten;
  }

  /**
   * One round trip for a facade request (`compat/anthropic/routes.ts`) instead of one per read: verifies the tenant
   * API key exactly as `authenticateRequest` does (`verifyApiKey`), then, only when its scopes allow `scope`, reads the
   * named documents, the provider list, claims a document (read and delete, for a spare id), and prepares a run with
   * `authorizeAndPrepareRun` once per operation, in order, as the facade's internal `/v2` calls did. The run is
   * prepared only when the document at `run.requireDoc` exists, so a missing session never takes a slot.
   */
  async compatAuthorize(params: {
    tokenHash: string;
    scope: string | readonly string[];
    docs?: Array<{ namespace: string; id: string }>;
    providers?: boolean;
    claim?: { namespace: string; id: string };
    run?: {
      requireDoc: number;
      idOrKey: string;
      defaultModel: string;
      operations: Array<"read" | "run" | "input">;
      includeProviderCredentials?: boolean;
      preacquireRunId?: string;
    };
  }): Promise<{
    auth: AuthContext;
    scopeDenied?: true;
    docs: Array<Record<string, unknown> | null>;
    providers?: Array<{ provider: string }>;
    providersFailed?: true;
    claimed?: Record<string, unknown> | null;
    run?: Awaited<ReturnType<TenantDO["authorizeAndPrepareRun"]>>;
  }> {
    const verified = await this.verifyApiKey(params.tokenHash);
    if (!verified) throw new ApiError(401, "unauthorized", "Invalid API key");
    const auth: AuthContext = { kind: "tenant", tenantId: verified.tenantId, keyId: verified.keyId, scopes: verified.scopes };
    if (!hasScope(auth, params.scope)) return { auth, scopeDenied: true, docs: [] };
    const docs: Array<Record<string, unknown> | null> = [];
    for (const d of params.docs ?? []) docs.push(await this.compatGet(d.namespace, d.id));
    const out: Awaited<ReturnType<TenantDO["compatAuthorize"]>> = { auth, docs };
    if (params.providers) {
      try {
        out.providers = (await this.listProviders()).map((p) => ({ provider: p.provider }));
      } catch (error) {
        // A failed lookup is not "no key": the caller refuses rather than route a BYOK tenant onto the platform's key.
        console.error(JSON.stringify({ event: "provider_key_lookup_failed", source: "compat:authorize", error: error instanceof Error ? error.message : String(error) }));
        out.providersFailed = true;
      }
    }
    if (params.claim) {
      const sql = this.ctx.storage.sql;
      const row = sql
        .exec<{ doc_json: string }>(`SELECT doc_json FROM compat_docs WHERE namespace = ?1 AND id = ?2 LIMIT 1`, params.claim.namespace, params.claim.id)
        .toArray()[0];
      if (row) sql.exec(`DELETE FROM compat_docs WHERE namespace = ?1 AND id = ?2`, params.claim.namespace, params.claim.id);
      out.claimed = row ? (JSON.parse(row.doc_json) as Record<string, unknown>) : null;
    }
    const run = params.run;
    if (run && docs[run.requireDoc]) {
      for (let i = 0; i < run.operations.length; i++) {
        const last = i === run.operations.length - 1;
        out.run = await this.authorizeAndPrepareRun({
          credKind: "tenant",
          tokenHash: params.tokenHash,
          idOrKey: run.idOrKey,
          defaultModel: run.defaultModel,
          operation: run.operations[i],
          includeProviderCredentials: last ? (run.includeProviderCredentials ?? false) : false,
          ...(last && run.preacquireRunId ? { preacquireRunId: run.preacquireRunId } : {}),
        });
      }
    }
    return out;
  }

  // ---- 4b. Tenant-Scoped Skills ----

  async upsertSkill(slug: string, input: SkillUpsertInput): Promise<SkillSummary> {
    this.requireProfile();
    const normalized = await normalizeAndValidateSkill(slug, input);
    const now = Date.now();
    const tagsJson = JSON.stringify(normalized.tags);
    const filesJson = JSON.stringify(normalized.files);
    const fileList = Object.keys(normalized.files).sort(compareSlug);

    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{
          version: number;
          content_hash: string;
          created_at: number;
          updated_at: number;
        }>(
          `SELECT version, content_hash, created_at, updated_at FROM skills WHERE slug = ?1 LIMIT 1`,
          normalized.slug,
        )
        .toArray()[0];

      if (existing && existing.content_hash === normalized.contentHash) {
        return {
          slug: normalized.slug,
          name: normalized.name,
          description: normalized.description,
          tags: normalized.tags,
          version: Number(existing.version),
          contentHash: existing.content_hash,
          files: fileList,
          createdAt: Number(existing.created_at),
          updatedAt: Number(existing.updated_at),
        };
      }

      const version = existing ? Number(existing.version) + 1 : 1;
      const createdAt = existing ? Number(existing.created_at) : now;
      const updatedAt = now;

      this.ctx.storage.sql.exec(
        `INSERT INTO skills (slug, name, description, tags_json, version, content_hash, markdown, files_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(slug) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           tags_json = excluded.tags_json,
           version = excluded.version,
           content_hash = excluded.content_hash,
           markdown = excluded.markdown,
           files_json = excluded.files_json,
           updated_at = excluded.updated_at`,
        normalized.slug,
        normalized.name,
        normalized.description,
        tagsJson,
        version,
        normalized.contentHash,
        normalized.markdown,
        filesJson,
        createdAt,
        updatedAt,
      );

      return {
        slug: normalized.slug,
        name: normalized.name,
        description: normalized.description,
        tags: normalized.tags,
        version,
        contentHash: normalized.contentHash,
        files: fileList,
        createdAt,
        updatedAt,
      };
    });
  }

  async listSkills(opts?: { prefix?: string; tag?: string }): Promise<SkillSummary[]> {
    this.requireProfile();
    const rows = this.ctx.storage.sql
      .exec<{
        slug: string;
        name: string;
        description: string;
        tags_json: string;
        version: number;
        content_hash: string;
        files_json: string;
        created_at: number;
        updated_at: number;
      }>(
        `SELECT slug, name, description, tags_json, version, content_hash, files_json, created_at, updated_at
         FROM skills ORDER BY slug ASC`,
      )
      .toArray();

    const prefix = opts?.prefix?.trim() || "";
    const tagLower = opts?.tag?.trim().toLowerCase() || "";

    const out: SkillSummary[] = [];
    for (const r of rows) {
      if (prefix && !r.slug.startsWith(prefix)) continue;
      const tags = JSON.parse(r.tags_json) as string[];
      if (tagLower && !tags.some((t) => t.toLowerCase() === tagLower)) continue;
      const filesMap = JSON.parse(r.files_json) as Record<string, string>;
      out.push({
        slug: r.slug,
        name: r.name,
        description: r.description,
        tags,
        version: Number(r.version),
        contentHash: r.content_hash,
        files: Object.keys(filesMap).sort(compareSlug),
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
      });
    }
    return out;
  }

  async getSkill(slug: string): Promise<SkillRecord | null> {
    if (!this.readProfileOrNull()) return null;
    const clean = slug.trim();
    if (!clean) return null;
    const row = this.ctx.storage.sql
      .exec<{
        slug: string;
        name: string;
        description: string;
        tags_json: string;
        version: number;
        content_hash: string;
        markdown: string;
        files_json: string;
        created_at: number;
        updated_at: number;
      }>(
        `SELECT slug, name, description, tags_json, version, content_hash, markdown, files_json, created_at, updated_at
         FROM skills WHERE slug = ?1 LIMIT 1`,
        clean,
      )
      .toArray()[0];
    if (!row) return null;
    return {
      slug: row.slug,
      name: row.name,
      description: row.description,
      tags: JSON.parse(row.tags_json) as string[],
      version: Number(row.version),
      contentHash: row.content_hash,
      markdown: row.markdown,
      files: JSON.parse(row.files_json) as Record<string, string>,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  async deleteSkill(slug: string): Promise<{ deleted: boolean }> {
    this.requireProfile();
    const clean = slug.trim();
    if (!clean) return { deleted: false };
    const existing = this.ctx.storage.sql
      .exec<{ slug: string }>(`SELECT slug FROM skills WHERE slug = ?1 LIMIT 1`, clean)
      .toArray();
    if (existing.length === 0) return { deleted: false };
    this.ctx.storage.sql.exec(`DELETE FROM skills WHERE slug = ?1`, clean);
    return { deleted: true };
  }

  async resolveSkills(selectors: string[]): Promise<SkillRecord[]> {
    if (!this.readProfileOrNull()) return [];
    if (!Array.isArray(selectors) || selectors.length === 0) return [];
    const cleaned = selectors.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean);
    if (cleaned.length === 0) return [];

    const rows = this.ctx.storage.sql
      .exec<{
        slug: string;
        name: string;
        description: string;
        tags_json: string;
        version: number;
        content_hash: string;
        markdown: string;
        files_json: string;
        created_at: number;
        updated_at: number;
      }>(
        `SELECT slug, name, description, tags_json, version, content_hash, markdown, files_json, created_at, updated_at
         FROM skills ORDER BY slug ASC`,
      )
      .toArray();

    const matchedRows = selectSkillsBySelectors(rows, cleaned);
    return matchedRows.map((row) => ({
      slug: row.slug,
      name: row.name,
      description: row.description,
      tags: JSON.parse(row.tags_json) as string[],
      version: Number(row.version),
      contentHash: row.content_hash,
      markdown: row.markdown,
      files: JSON.parse(row.files_json) as Record<string, string>,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }));
  }

  // ---- 5. Agents Directory (`agents_index`) ----

  private findSealedProviderRow(candidates: string[], scope?: string | null): SealedProviderRow | null {
    const normScope = scope?.trim() || null;
    if (normScope) {
      for (const candidate of candidates) {
        const row = this.ctx.storage.sql
          .exec<SealedProviderRow>(
            `SELECT scope, provider, sealed_api_key, base_url, model_aliases_json, sealed_headers_json, api_style, model_specs_json
             FROM scoped_provider_keys WHERE scope = ?1 AND provider = ?2 LIMIT 1`,
            normScope,
            candidate.toLowerCase(),
          )
          .toArray()[0];
        if (row) return row;
      }
      return null;
    }
    for (const candidate of candidates) {
      const row = this.ctx.storage.sql
        .exec<SealedProviderRow>(
          `SELECT provider, sealed_api_key, base_url, model_aliases_json, sealed_headers_json, api_style, model_specs_json
           FROM provider_keys WHERE provider = ?1 LIMIT 1`,
          candidate.toLowerCase(),
        )
        .toArray()[0];
      if (row) return row;
    }
    return null;
  }

  private resolveAgentSync(profile: TenantProfile, idOrKey: string): AgentIndexEntry | null {
    const row = this.ctx.storage.sql
      .exec<{
        id: string;
        agent_key: string;
        token_hash: string;
        sealed_token: string;
        model: string;
        key_scope: string | null;
        repo_id: string | null;
        branch: string;
        definition_slug: string | null;
        created_at: number;
        updated_at: number;
      }>(
        `SELECT * FROM agents_index WHERE id = ?1 OR agent_key = ?1 LIMIT 1`,
        idOrKey,
      )
      .toArray()[0];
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

  async resolveAgent(idOrKey: string): Promise<AgentIndexEntry | null> {
    const profile = this.readProfileOrNull();
    if (!profile) return null;
    return this.resolveAgentSync(profile, idOrKey);
  }

  /**
   * Single-RPC fast path for `PUT /v2/agents/:key`:
   * verifies tenant API key + loads optional definition & repo + upserts `agents_index`
   * inside one `transactionSync()`, plus pre-reads provider secret if `preacquireRunId` is set.
   */
  async authorizeAndPrepareAgent(params: PrepareAgentParams): Promise<PreparedAgent> {
    return this.prepareAgentUpsert(params, false);
  }

  /**
   * The create-only form of `authorizeAndPrepareAgent`, for `If-None-Match: *` (V2-L22): an existing key or id is
   * `412 agent_exists`, checked in the same transaction that claims the key, so nothing is written. A separate name,
   * so a Worker never asks an older TenantDO for create-only and gets an upsert.
   */
  async authorizeAndPrepareNewAgent(params: PrepareAgentParams): Promise<PreparedAgent> {
    return this.prepareAgentUpsert(params, true);
  }

  private async prepareAgentUpsert(params: PrepareAgentParams, createOnly: boolean): Promise<PreparedAgent> {
    const profile = this.neverInitialized() ? null : this.readProfileOrNull();
    if (!profile) {
      throw new ApiError(401, "unauthorized", "Invalid API key");
    }

    if (params.credKind === "agent") {
      const ok = this.verifyAgentTokenSync(
        profile,
        params.agentIdFromToken ?? "",
        params.tokenHash ?? "",
      );
      if (!ok) throw new ApiError(401, "unauthorized", "Invalid agent token");
      throw new ApiError(
        403,
        "forbidden",
        "Agent-scoped tokens cannot access tenant management routes",
      );
    }

    // The HTTP boundary verifies the admin secret before making this RPC.
    let allowAgentToken = true;
    let verifiedKey: VerifiedApiKey | null = null;
    if (params.credKind !== "admin") {
      verifiedKey = this.verifyApiKeySync(profile, params.tokenHash ?? "");
      if (!verifiedKey) {
        throw new ApiError(401, "unauthorized", "Invalid API key");
      }
      const callerAuth: AuthContext = { kind: "tenant", ...verifiedKey.auth };
      assertScope(callerAuth, "agent:admin");
      if (params.preacquireRunId || typeof params.input.prompt === "string") {
        assertScope(callerAuth, "agent:run");
      }
      allowAgentToken = canReceiveAgentToken(callerAuth);
    }

    const settings = this.starterModelSettings(profile, params.defaultModel);
    const txResult = this.ctx.storage.transactionSync(() => {
      let defCfg: AgentUpsertInput | null = null;
      if (params.input.definition) {
        const defRow = this.ctx.storage.sql
          .exec<{ config_json: string }>(
            `SELECT config_json FROM definitions WHERE slug = ?1 LIMIT 1`,
            params.input.definition,
          )
          .toArray()[0];
        if (!defRow) {
          throw new ApiError(
            404,
            "definition_not_found",
            `Definition '${params.input.definition}' not found`,
          );
        }
        defCfg = JSON.parse(defRow.config_json) as AgentUpsertInput;
      }

      const existing = this.resolveAgentSync(profile, params.key);
      if (createOnly && existing) throw new ApiError(412, "agent_exists", `Agent '${params.key}' already exists`);
      const created = !existing;
      if (created && !params.input.model && defCfg?.modelNeedsChoosing) {
        throw new ApiError(
          409,
          "model_required",
          `Definition '${params.input.definition}' came from camelRun v1 with model '${defCfg.modelNeedsChoosing}', which v2 does not offer. Choose a model for the definition or pass \`model\`.`,
        );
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
        const repoRow = this.ctx.storage.sql
          .exec<{ lineage: string }>(`SELECT lineage FROM repos WHERE id = ?1 LIMIT 1`, repoId)
          .toArray()[0];
        if (!repoRow) {
          throw new ApiError(404, "repo_not_found", `Repository '${repoId}' not found`);
        }
        lineage = repoRow.lineage;
      }

      // A builtin whose binding this runtime lacks is refused at upsert, not silently left out of the agent's tools.
      const requestedBuiltins = params.input.builtins ?? defCfg?.builtins;
      if (Array.isArray(requestedBuiltins) && requestedBuiltins.includes("codemode") && !this.env.CODEMODE_SANDBOX) {
        throw new ApiError(400, "builtin_unavailable", "Builtin 'codemode' is not available on this runtime (no CODEMODE_SANDBOX binding)");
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

      const now = Date.now();
      this.ctx.storage.sql.exec(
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
        if (!created) throw new ApiError(409, "agent_exists", `Agent '${params.key}' already exists`);
        const c = params.compatPut;
        this.compatPutSync(c.namespace, c.id, { ...c.doc, [c.agentIdField]: agentId }, c.parent);
      }

      let slotAcquired = false;
      let sealedProviderRow: SealedProviderRow | null = null;

      if (params.preacquireRunId) {
        this.acquireSlotSync(profile, params.preacquireRunId, agentId);
        slotAcquired = true;
        const lookup = getProviderLookupCandidates(this.env, concrete, keyScope);
        if (!lookup.isMock) {
          sealedProviderRow = this.findSealedProviderRow(lookup.candidates, keyScope);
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
    if (txResult.slotAcquired && verifiedKey) this.recordFirstApiKeyRun(verifiedKey);

    let prefetchedProvider: { model: string; keyScope?: string | null; credentials: ProviderCredentials | null } | undefined;
    if (params.preacquireRunId) {
      const row = txResult.sealedProviderRow;
      prefetchedProvider = {
        model: txResult.concrete,
        keyScope: txResult.keyScope,
        credentials: row && await this.openProviderCredentials(row),
      };
    }

    return {
      tenantId: profile.id,
      balanceUsd: profile.balanceUsd,
      ...(typeof params.input.prompt === "string" ? { billing: {
        balanceUsd: profile.balanceUsd, monthlyCapUsd: profile.monthlyCapUsd,
        billingMode: profile.billingMode, hardMonthlyCap: profile.hardMonthlyCap,
        starterCreditUsd: settings.starterCreditUsd, monthSpendUsd: this.getMonthSpendUsd(),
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
      definitionConfig: txResult.defCfg && await openConfigHeaders(this.env, profile.id, txResult.defCfg),
      slotAcquired: txResult.slotAcquired,
      prefetchedProvider,
    };
  }

  /**
   * Single-RPC fast path for agent-scoped routes & `POST /v2/agents/:idOrKey/runs`:
   * verifies credentials, enforces operation ACL, resolves agentId, optionally
   * pre-acquires a concurrency slot, and loads provider credentials in one TenantDO call.
   */
  async authorizeAndPrepareRun(params: {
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
    const profile = this.neverInitialized() ? null : this.readProfileOrNull();
    if (!profile) {
      throw new ApiError(
        401,
        "unauthorized",
        params.credKind === "agent" ? "Invalid agent token" : "Invalid API key",
      );
    }

    let auth: AuthContext;
    let verifiedKey: VerifiedApiKey | null = null;
    if (params.credKind === "admin") {
      // The HTTP boundary verifies the admin secret before making this RPC.
      auth = { kind: "admin", tenantId: profile.id, scopes: ["*"] };
    } else if (params.credKind === "tenant") {
      verifiedKey = this.verifyApiKeySync(profile, params.tokenHash ?? "");
      if (!verifiedKey) throw new ApiError(401, "unauthorized", "Invalid API key");
      auth = { kind: "tenant", ...verifiedKey.auth };
      if (params.operation) {
        assertScope(auth, `agent:${params.operation}`);
      }
    } else {
      const verified = this.verifyAgentTokenSync(
        profile,
        params.agentIdFromToken ?? "",
        params.tokenHash ?? "",
      );
      if (!verified) throw new ApiError(401, "unauthorized", "Invalid agent token");
      auth = {
        kind: "agent",
        tenantId: verified.tenantId,
        agentId: verified.agentId,
        scopes: ["agent:run", "agent:read", "agent:input"],
      };
      if (params.operation === "admin") {
        throw new ApiError(403, "forbidden", "Agent token cannot perform admin operations");
      }
      if (params.keyScopeOverride !== undefined) {
        throw new ApiError(403, "forbidden", "A tenant credential is required to override keyScope");
      }
    }

    let agentId: string;
    let model: string;
    let keyScope: string | null = null;

    if (auth.kind === "agent" && auth.agentId === params.idOrKey) {
      const row = this.resolveAgentSync(profile, auth.agentId);
      agentId = auth.agentId;
      model = row?.model ?? params.defaultModel;
      keyScope = row?.keyScope ?? null;
    } else {
      const row = this.resolveAgentSync(profile, params.idOrKey);
      if (!row) {
        throw new ApiError(404, "agent_not_found", `Agent '${params.idOrKey}' not found`);
      }
      if (auth.kind === "agent" && auth.agentId !== row.id) {
        throw new ApiError(403, "forbidden", "Agent token is scoped to a different agent");
      }
      agentId = row.id;
      model = row.model;
      keyScope = row.keyScope ?? null;
    }
    const settings = this.starterModelSettings(profile, params.defaultModel);
    if (requestsDefaultModel(model)) model = settings.defaultModel;
    if (params.keyScopeOverride !== undefined) {
      keyScope = params.keyScopeOverride?.trim() || null;
    }

    // A run start is admitted here, in the same call, instead of by the agent's own admitAbuseRun round trip. Before
    // the slot: a refused run must not hold one.
    let runAdmitted = false;
    if (params.operation === "run" && params.preacquireRunId) {
      (await this.ensureAbuseIdentity()).admitRun(params.preacquireRunId);
      runAdmitted = true;
    }
    let slotAcquired = false;
    if (params.preacquireRunId) {
      this.acquireSlotSync(profile, params.preacquireRunId, agentId);
      if (runAdmitted && auth.kind === "agent") this.recordFirstApiKeyRun("agent_token");
      else if (runAdmitted && verifiedKey) this.recordFirstApiKeyRun(verifiedKey);
      slotAcquired = true;
    }

    const wantProvider = params.includeProviderCredentials ?? Boolean(params.preacquireRunId);
    const concrete = concreteModelId(model, { DEFAULT_MODEL: params.defaultModel });
    const prefetchedProvider = wantProvider ? await this.prefetchProvider(concrete, keyScope) : undefined;

    return {
      auth,
      agentId,
      defaultModel: settings.defaultModel,
      balanceUsd: profile.balanceUsd,
      ...(params.operation === "run" ? { billing: {
        balanceUsd: profile.balanceUsd, monthlyCapUsd: profile.monthlyCapUsd,
        billingMode: profile.billingMode, hardMonthlyCap: profile.hardMonthlyCap,
        starterCreditUsd: settings.starterCreditUsd, monthSpendUsd: this.getMonthSpendUsd(),
      } } : {}),
      slotAcquired,
      prefetchedProvider,
      ...(params.operation === "admin" ? { modelIndexUpdates: true } : {}),
      ...(runAdmitted ? { runAdmitted: true as const } : {}),
    };
  }

  private async prefetchProvider(model: string, keyScope: string | null) {
    const lookup = getProviderLookupCandidates(this.env, model, keyScope);
    const row = lookup.isMock ? null : this.findSealedProviderRow(lookup.candidates, keyScope);
    return { model, keyScope, credentials: row && await this.openProviderCredentials(row) };
  }

  async upsertAgentIndex(entry: {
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
    this.requireProfile();
    const now = Date.now();
    this.ctx.storage.sql.exec(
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

  async updateAgentModel(agentId: string, model: string, revision: number, keyScope?: string | null): Promise<void> {
    this.requireProfile();
    if (keyScope !== undefined) {
      this.ctx.storage.sql.exec(
        "UPDATE agents_index SET model = ?1, model_revision = ?2, key_scope = ?3 WHERE id = ?4 AND model_revision <= ?2",
        model,
        revision,
        keyScope?.trim() || null,
        agentId,
      );
      return;
    }
    this.ctx.storage.sql.exec(
      "UPDATE agents_index SET model = ?1, model_revision = ?2 WHERE id = ?3 AND model_revision <= ?2",
      model,
      revision,
      agentId,
    );
  }

  async updateAgentRepo(agentId: string, repoId: string | null, branch: string): Promise<void> {
    if (!this.readProfileOrNull()) return;
    this.ctx.storage.sql.exec(
      `UPDATE agents_index SET repo_id = ?1, branch = ?2, updated_at = ?3 WHERE id = ?4`,
      repoId,
      branch,
      Date.now(),
      agentId,
    );
  }

  /**
   * Each agent's latest run (V2-L14). A report needs a newer seq, or a time more than a minute newer: an agent
   * destroyed and recreated under the same id (a delete whose index step failed) starts its seq again.
   */
  async reportRunStates(agentId: string, reports: RunReport[]): Promise<void> {
    if (!Array.isArray(reports) || !reports.length || reports.length > 50 || this.neverInitialized() || !this.readProfileOrNull()) return;
    const sql = this.ctx.storage.sql;
    const cutoff = Date.now() - 48 * 3_600_000;
    this.ctx.storage.transactionSync(() => {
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

  async listAgents(): Promise<AgentListEntry[]>;
  async listAgents(opts: AgentListOptions): Promise<AgentListPage>;
  async listAgents(opts?: AgentListOptions): Promise<AgentListEntry[] | AgentListPage> {
    const { defaultModel } = this.starterModelSettings(this.requireProfile());
    const now = Date.now();
    this.pruneExpiredLeases(now);
    const activeRows = this.ctx.storage.sql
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
      effectiveModel: requestsDefaultModel(r.model) ? defaultModel : concreteModelId(r.model, this.env),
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
      const rows = this.ctx.storage.sql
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

    const totalRow = this.ctx.storage.sql
      .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM agents_index ${whereSql}`, ...params)
      .one();
    const total = Number(totalRow.cnt ?? 0);

    const order = opts.order === "id" ? "id ASC" : "updated_at DESC, id DESC";
    const pageParams = [...params, limit, offset];
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;
    const rows = this.ctx.storage.sql
      .exec<AgentIndexRow>(
        `SELECT * FROM agents_index ${whereSql} ORDER BY ${order} LIMIT ?${limitIdx} OFFSET ?${offsetIdx}`,
        ...pageParams,
      )
      .toArray();

    // Include the account-wide failure counts even on filtered pages (V2-L19).
    const { counts, failures24h } = this.readAgentFailures24h();
    const agents = rows.map(row => ({ ...mapRow(row), failedRuns24h: counts.get(row.id) ?? 0 }));
    const nextOffset = offset + agents.length;
    return {
      agents,
      ...(nextOffset < total ? { nextCursor: String(nextOffset) } : {}),
      total,
      failures24h,
    };
  }

  async listAgentsView() {
    const agents = await this.listAgents();
    const { counts, failures24h } = this.readAgentFailures24h();
    return {
      agents: agents.map(agent => ({ ...agent, failedRuns24h: counts.get(agent.id) ?? 0 })),
      failures24h,
      counts: this.readAgentStatusCounts(),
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
  private readAgentStatusCounts(): { total: number; needsInput: number; latestFailed: number } {
    const listed = (key: string) => `NOT (${key} GLOB 'ch_?*_console-test' OR (${key} GLOB 'ch_?*_console-test_??????????'
      AND substr(${key}, -10) NOT GLOB '*[^0-9a-f]*'))`;
    const row = this.ctx.storage.sql.exec<{ total: number; needs_input: number | null; failed: number | null; failed_running: number }>(
      `SELECT COUNT(*) AS total,
         SUM(last_run_status = 'input_required') AS needs_input,
         SUM(last_run_status = 'failed') AS failed,
         (SELECT COUNT(DISTINCT l.agent_id) FROM active_leases l JOIN agents_index a ON a.id = l.agent_id
           WHERE l.expires_at > ?1 AND a.last_run_status = 'failed' AND ${listed("a.agent_key")}) AS failed_running
       FROM agents_index
       WHERE ${listed("agent_key")}`,
      Date.now(),
    ).one();
    return {
      total: Number(row.total),
      needsInput: Number(row.needs_input ?? 0),
      latestFailed: Number(row.failed ?? 0) - Number(row.failed_running),
    };
  }

  private readAgentFailures24h() {
    const rows = this.ctx.storage.sql.exec<{ agent_id: string; n: number }>(
      "SELECT agent_id, COUNT(*) AS n FROM agent_run_failures WHERE at > ? GROUP BY agent_id",
      Date.now() - 24 * 3_600_000,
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
  async disableAgentChannels(agentId: string): Promise<void> {
    if (!this.readProfileOrNull()) return;
    this.disableAgentChannelsSync(agentId);
  }

  private disableAgentChannelsSync(agentId: string): void {
    this.ctx.storage.sql.exec("UPDATE channels SET status = 'disabled', status_reason = 'agent_deleted' WHERE agent_id = ?1 AND adapter IS NOT NULL", agentId);
  }

  async deleteAgentIndex(agentId: string): Promise<void> {
    if (!this.readProfileOrNull()) return;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM agents_index WHERE id = ?", agentId);
      sql.exec("DELETE FROM agent_run_failures WHERE agent_id = ?", agentId);
      // A channel that answered as this agent stops, and says why (#1388). Its ChannelDO learns it at its next message.
      this.disableAgentChannelsSync(agentId);
      // The agent's browser sessions were closed. Drop any lease whose release never arrived.
      sql.exec("DELETE FROM browser_session_leases WHERE agent_id = ?", agentId);
    });
  }

  // ---- 6. Repos Directory (`repos`) ----

  async createRepo(body?: {
    repoId?: string;
    name?: string;
    existingLineage?: string;
    defaultRef?: string;
    commit?: string;
    /** Also points this agent at the new repo (what `updateAgentRepo` does), in the same call; `branch` defaults to the repo's. */
    forAgent?: { agentId: string; branch?: string };
  }): Promise<RepoRecord & { agentIndexed?: true }> {
    const profile = this.requireProfile();
    const repoId = body?.repoId || randomId("repo", 8);
    const name = body?.name?.trim() || repoId;
    const createdAt = Date.now();

    let lineage = body?.existingLineage ?? "";
    let defaultRef = body?.defaultRef ?? "refs/heads/main";
    let commit = body?.commit ?? "";

    if (!lineage) {
      const cfs = new CamelFsClient(this.env, profile.id);
      const calledAt = Date.now();
      const created = await cfs.createLineage();
      const lineageMs = Date.now() - calledAt;
      const serverMs = (created as { serverMs?: number }).serverMs;
      // A new repository's lineage: the call into its new Durable Object (lineageHopMs, its creation) and the lineage's
      // own work (lineageServerMs).
      console.log(JSON.stringify({
        event: "camelfs_repo_create",
        lineageMs,
        ...(serverMs !== undefined ? { lineageServerMs: serverMs, lineageHopMs: Math.max(0, lineageMs - serverMs) } : {}),
      }));
      lineage = created.lineage;
      defaultRef = created.defaultRef || "refs/heads/main";
      commit = created.commit;
    }

    this.ctx.storage.sql.exec(
      `INSERT INTO repos (id, name, lineage, default_ref, commit_hash, created_at, owner_agent_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      repoId,
      name,
      lineage,
      defaultRef,
      commit,
      createdAt,
      body?.forAgent?.agentId ?? null,
    );
    if (body?.forAgent) {
      this.ctx.storage.sql.exec(
        `UPDATE agents_index SET repo_id = ?1, branch = ?2, updated_at = ?3 WHERE id = ?4`,
        repoId,
        body.forAgent.branch || defaultRef,
        Date.now(),
        body.forAgent.agentId,
      );
    }

    return {
      repoId,
      name,
      lineage,
      defaultRef,
      commit,
      createdAt,
      // The acknowledgement that the agent's index row points at this repo (#1444). A TenantDO from before forAgent
      // returns the repo without it, and the AgentDO then records the repo itself.
      ...(body?.forAgent ? { agentIndexed: true as const } : {}),
    };
  }

  async listRepos(): Promise<RepoRecord[]>;
  async listRepos(opts: {
    limit?: number;
    cursor?: string;
    prefix?: string;
  }): Promise<{
    repos: RepoRecord[];
    nextCursor?: string;
    total: number;
  }>;
  async listRepos(opts?: {
    limit?: number;
    cursor?: string;
    prefix?: string;
  }): Promise<RepoRecord[] | { repos: RepoRecord[]; nextCursor?: string; total: number }> {
    this.requireProfile();
    type RepoRow = {
      id: string;
      name: string;
      lineage: string;
      default_ref: string;
      commit_hash: string;
      created_at: number;
      owner_agent_id: string | null;
    };
    const mapRow = (r: RepoRow): RepoRecord => ({
      repoId: r.id,
      name: r.name,
      lineage: r.lineage,
      defaultRef: r.default_ref,
      commit: r.commit_hash,
      createdAt: r.created_at,
      ...(r.owner_agent_id ? { ownerAgentId: r.owner_agent_id } : {}),
    });

    if (opts === undefined) {
      const rows = this.ctx.storage.sql
        .exec<RepoRow>(`SELECT * FROM repos ORDER BY created_at DESC, id DESC`)
        .toArray();
      return rows.map(mapRow);
    }

    const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
    const offset = parsePaginationCursor(opts.cursor);
    const prefix = opts.prefix?.trim() || "";

    const clauses: string[] = [];
    const params: unknown[] = [];
    if (prefix) {
      params.push(prefix.length, prefix, prefix.length, prefix);
      clauses.push(`(substr(id, 1, ?1) = ?2 OR substr(name, 1, ?3) = ?4)`);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

    const totalRow = this.ctx.storage.sql
      .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM repos ${whereSql}`, ...params)
      .one();
    const total = Number(totalRow.cnt ?? 0);

    const pageParams = [...params, limit, offset];
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;
    const rows = this.ctx.storage.sql
      .exec<RepoRow>(
        `SELECT * FROM repos ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?${limitIdx} OFFSET ?${offsetIdx}`,
        ...pageParams,
      )
      .toArray();

    const repos = rows.map(mapRow);
    const nextOffset = offset + repos.length;
    return {
      repos,
      ...(nextOffset < total ? { nextCursor: String(nextOffset) } : {}),
      total,
    };
  }

  async getRepo(repoId: string): Promise<RepoRecord> {
    this.requireProfile();
    const row = this.ctx.storage.sql
      .exec<{
        id: string;
        name: string;
        lineage: string;
        default_ref: string;
        commit_hash: string;
        created_at: number;
        owner_agent_id: string | null;
      }>(`SELECT * FROM repos WHERE id = ?1 LIMIT 1`, repoId)
      .toArray()[0];
    if (!row) {
      throw new ApiError(404, "not_found", `Repository '${repoId}' not found`);
    }
    return {
      repoId: row.id,
      name: row.name,
      lineage: row.lineage,
      defaultRef: row.default_ref,
      commit: row.commit_hash,
      createdAt: row.created_at,
      ...(row.owner_agent_id ? { ownerAgentId: row.owner_agent_id } : {}),
    };
  }

  async updateRepoCommit(repoId: string, commit: string): Promise<void> {
    if (!this.readProfileOrNull() || !commit) return;
    this.ctx.storage.sql.exec(
      `UPDATE repos SET commit_hash = ?1 WHERE id = ?2`,
      commit,
      repoId,
    );
  }

  /**
   * The agent-deletion step after its index entry is gone (`agent-deletion.ts`): deletes the repos provisioned for
   * `agentId` (`owner_agent_id`) that nothing else uses (no agent's index entry, definition or channel config names
   * it), with their lineages. Others are kept and reported. The row goes first, in one transaction with the check, so
   * nothing can attach to a repo being deleted; its lineage is queued and deleted after, and a retried call finishes
   * the queue. Repos without an owner (created by a caller, or before the column) are never touched.
   */
  async deleteAgentOwnedRepos(agentId: string): Promise<{
    v: 1;
    deleted: string[];
    kept: Array<{ repoId: string; reason: string }>;
  }> {
    const profile = this.readProfileOrNull();
    if (!profile) return { v: 1, deleted: [], kept: [] };
    const sql = this.ctx.storage.sql;
    const kept: Array<{ repoId: string; reason: string }> = [];
    const deleted: string[] = [];
    this.ctx.storage.transactionSync(() => {
      const owned = sql.exec<{ id: string; lineage: string }>(
        `SELECT id, lineage FROM repos WHERE owner_agent_id = ?1 ORDER BY id`, agentId,
      ).toArray();
      for (const repo of owned) {
        const agent = sql.exec<{ id: string }>(
          `SELECT id FROM agents_index WHERE repo_id = ?1 AND id != ?2 LIMIT 1`, repo.id, agentId,
        ).toArray()[0];
        const definition = sql.exec<{ slug: string }>(
          `SELECT slug FROM definitions WHERE json_extract(config_json, '$.repoId') = ?1 LIMIT 1`, repo.id,
        ).toArray()[0];
        const channel = sql.exec<{ id: string }>(
          `SELECT id FROM channels WHERE json_extract(agent_config_json, '$.repoId') = ?1 LIMIT 1`, repo.id,
        ).toArray()[0];
        const reason = agent ? `used by agent ${agent.id}` : definition ? `named by definition ${definition.slug}` : channel ? `named by channel ${channel.id}` : null;
        if (reason) {
          kept.push({ repoId: repo.id, reason });
          continue;
        }
        sql.exec(`DELETE FROM repos WHERE id = ?1`, repo.id);
        sql.exec(
          `INSERT OR IGNORE INTO repo_lineage_deletions (lineage, repo_id, agent_id, created_at) VALUES (?1, ?2, ?3, ?4)`,
          repo.lineage, repo.id, agentId, Date.now(),
        );
        deleted.push(repo.id);
      }
    });
    const pending = sql.exec<{ lineage: string; repo_id: string }>(
      `SELECT lineage, repo_id FROM repo_lineage_deletions WHERE agent_id = ?1`, agentId,
    ).toArray();
    const cfs = new CamelFsClient(this.env, profile.id);
    for (const { lineage, repo_id } of pending) {
      try {
        await cfs.deleteLineage(lineage);
      } catch (err) {
        const apiErr = extractApiError(err);
        if (!apiErr || apiErr.status !== 404) throw err;
      }
      sql.exec(`DELETE FROM repo_lineage_deletions WHERE lineage = ?1`, lineage);
      if (!deleted.includes(repo_id)) deleted.push(repo_id);
    }
    return { v: 1, deleted, kept };
  }

  async deleteRepo(repoId: string): Promise<{ deleted: true }> {
    const profile = this.requireProfile();
    const repo = await this.getRepo(repoId);
    const cfs = new CamelFsClient(this.env, profile.id);
    try {
      await cfs.deleteLineage(repo.lineage);
    } catch (err) {
      const apiErr = extractApiError(err);
      if (!apiErr || apiErr.status !== 404) {
        throw err;
      }
    }
    this.ctx.storage.sql.exec(`DELETE FROM repos WHERE id = ?1`, repoId);
    return { deleted: true };
  }

  // ---- 7. Webhooks & Channels ----

  async createWebhook(input: {
    url: string;
    events?: unknown;
    secret?: string;
  }): Promise<WebhookView & { secret: string }> {
    this.requireProfile();
    const events = parseWebhookEvents(input.events);
    const id = randomId("wh", 8);
    const secret = input.secret?.trim() || randomId("whsec", 16);
    const sealedSecret = await sealSecret(secret, vaultSecret(this.env));
    const createdAt = Date.now();

    this.ctx.storage.sql.exec(
      `INSERT INTO webhooks (id, url, events_json, sealed_secret, enabled, created_at)
       VALUES (?1, ?2, ?3, ?4, 1, ?5)`,
      id,
      input.url,
      JSON.stringify(events),
      sealedSecret,
      createdAt,
    );

    return { id, url: input.url, events, enabled: true, createdAt, secret };
  }

  private webhookView(r: WebhookViewRow): WebhookView {
    return {
      id: r.id,
      url: r.url,
      events: readWebhookEvents(r.events_json),
      enabled: Boolean(r.enabled),
      createdAt: r.created_at,
      lastDelivery: r.last_delivery_json === null ? null : JSON.parse(r.last_delivery_json) as WebhookDelivery,
      lastSuccessAt: r.last_success_at,
      consecutiveFailures: r.consecutive_failures,
    };
  }

  async listWebhooks(): Promise<WebhookView[]> {
    this.requireProfile();
    return this.ctx.storage.sql.exec<WebhookViewRow>(
      `SELECT ${webhookViewColumns} FROM webhooks ORDER BY created_at DESC`,
    ).toArray().map(row => this.webhookView(row));
  }

  async updateWebhook(webhookId: string, patch: WebhookPatch): Promise<WebhookView | null> {
    this.requireProfile();
    if (typeof webhookId !== "string") throw new ApiError(400, "invalid_request", "Webhook id must be a string");
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new ApiError(400, "invalid_request", "Send a JSON object with url, events or enabled");
    }
    const updates: string[] = [];
    const bindings: SqlStorageValue[] = [];
    if (patch.url !== undefined) {
      if (typeof patch.url !== "string") throw new ApiError(400, "invalid_request", "url must be a string");
      updates.push("url = ?");
      bindings.push(patch.url);
    }
    if (patch.events !== undefined) {
      const events = parseWebhookEvents(patch.events);
      updates.push("events_json = ?");
      bindings.push(JSON.stringify(events.length ? events : ["*"]));
    }
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== "boolean") throw new ApiError(400, "invalid_request", "enabled must be true or false");
      updates.push("enabled = ?");
      bindings.push(Number(patch.enabled));
    }
    if (!updates.length) throw new ApiError(400, "invalid_request", "Send at least one of url, events or enabled");

    const sql = this.ctx.storage.sql;
    const existing = sql.exec<{ url: string }>("SELECT url FROM webhooks WHERE id = ?", webhookId).toArray()[0];
    if (!existing) return null;
    if (patch.url !== undefined && patch.url !== existing.url) {
      updates.push("last_delivery_json = NULL", "last_delivery_at = NULL", "last_success_at = NULL", "consecutive_failures = 0");
    }
    const row = sql.exec<WebhookViewRow>(
      `UPDATE webhooks SET ${updates.join(", ")} WHERE id = ? RETURNING ${webhookViewColumns}`, ...bindings, webhookId,
    ).one();
    return this.webhookView(row);
  }

  async recordWebhookDeliveries(results: WebhookDeliveryResult[]): Promise<void> {
    if (!Array.isArray(results) || !results.length || this.neverInitialized() || !this.readProfileOrNull()) return;
    this.ctx.storage.transactionSync(() => {
      for (const result of results.slice(0, 100)) {
        if (!result || typeof result !== "object") continue;
        const { webhookId, url, at, eventId, eventType, ok, status, error, attempt, durationMs } = result;
        if (
          (url !== undefined && typeof url !== "string") ||
          typeof webhookId !== "string" || typeof eventId !== "string" || typeof eventType !== "string" ||
          typeof ok !== "boolean" || !Number.isSafeInteger(at) || !Number.isSafeInteger(attempt) || attempt < 1 ||
          !Number.isSafeInteger(durationMs) || durationMs < 0 || (status !== null && !Number.isSafeInteger(status))
        ) continue;
        if (
          error !== null && error !== "timeout" && error !== "redirect" && error !== "invalid_webhook_url" &&
          error !== "network" && !(status !== null && error === `http_${status}`)
        ) continue;
        this.ctx.storage.sql.exec(
          `UPDATE webhooks SET last_delivery_json = ?1, last_delivery_at = ?2,
             last_success_at = CASE WHEN ?3 THEN ?2 ELSE last_success_at END,
             consecutive_failures = CASE WHEN ?3 THEN 0 ELSE consecutive_failures + 1 END
           WHERE id = ?4 AND (?5 IS NULL OR url = ?5) AND (last_delivery_at IS NULL OR last_delivery_at <= ?2)`,
          JSON.stringify({ at, eventId, eventType, ok, status, error, attempt, durationMs }), at, Number(ok), webhookId, url ?? null,
        );
      }
    });
  }

  private webhookTarget(r: WebhookTargetRow, events: string[]): WebhookTargetRecord {
    return {
      id: r.id,
      url: r.url,
      events,
      sealedSecret: r.sealed_secret,
      lastDeliveryAt: r.last_delivery_at,
      lastSuccessAt: r.last_success_at,
    };
  }

  async listEnabledWebhookTargets(): Promise<WebhookTargetRecord[]> {
    const profile = this.readProfileOrNull();
    if (!profile) return [];
    const rows = this.ctx.storage.sql.exec<WebhookTargetRow>(
      `SELECT ${webhookTargetColumns} FROM webhooks WHERE enabled = 1`,
    ).toArray();
    const targets: WebhookTargetRecord[] = [];
    for (const r of rows) {
      const events = readWebhookEvents(r.events_json);
      // Left out, not sent as []: an older AgentDO or Worker delivering from this list reads [] as every event.
      if (events === null) {
        console.warn({ message: "Webhook skipped: its events are not a list of event types", webhookId: r.id, tenantId: profile.id });
        continue;
      }
      targets.push(this.webhookTarget(r, events));
    }
    return targets;
  }

  /** One webhook, paused or not, for `POST /v2/webhooks/:id/test`. A test ignores `events`, so unusable ones are []. */
  async getWebhookTarget(webhookId: string): Promise<(WebhookTargetRecord & { enabled: boolean }) | null> {
    this.requireProfile();
    const row = this.ctx.storage.sql.exec<WebhookTargetRow & { enabled: number }>(
      `SELECT ${webhookTargetColumns}, enabled FROM webhooks WHERE id = ?`, webhookId,
    ).toArray()[0];
    return row ? { ...this.webhookTarget(row, readWebhookEvents(row.events_json) ?? []), enabled: Boolean(row.enabled) } : null;
  }

  async deleteWebhook(webhookId: string): Promise<boolean> {
    this.requireProfile();
    const existing = this.ctx.storage.sql
      .exec<{ id: string }>(`SELECT id FROM webhooks WHERE id = ?1 LIMIT 1`, webhookId)
      .toArray();
    if (existing.length === 0) return false;
    this.ctx.storage.sql.exec(`DELETE FROM webhooks WHERE id = ?1`, webhookId);
    return true;
  }

  // ---- Managed Agents webhook endpoints (compat/anthropic/webhook-store.ts) ----

  async createCmaWebhookEndpoint(input: { url: string; name?: string; description?: string; enabledEvents: string[] }) {
    this.requireProfile();
    return cmaWebhooks.createCmaWebhookEndpoint(this.ctx.storage.sql, vaultSecret(this.env), input);
  }

  async listCmaWebhookEndpoints(): Promise<cmaWebhooks.CmaWebhookEndpointView[]> {
    this.requireProfile();
    return cmaWebhooks.listCmaWebhookEndpoints(this.ctx.storage.sql);
  }

  async getCmaWebhookEndpoint(id: string): Promise<cmaWebhooks.CmaWebhookEndpointView | null> {
    this.requireProfile();
    return cmaWebhooks.getCmaWebhookEndpoint(this.ctx.storage.sql, id);
  }

  async updateCmaWebhookEndpoint(id: string, patch: cmaWebhooks.CmaWebhookPatch): Promise<cmaWebhooks.CmaWebhookEndpointView | null> {
    this.requireProfile();
    return cmaWebhooks.updateCmaWebhookEndpoint(this.ctx.storage.sql, id, patch);
  }

  async deleteCmaWebhookEndpoint(id: string): Promise<boolean> {
    this.requireProfile();
    return cmaWebhooks.deleteCmaWebhookEndpoint(this.ctx.storage.sql, id);
  }

  async regenerateCmaWebhookSecret(id: string): Promise<string | null> {
    this.requireProfile();
    return cmaWebhooks.regenerateCmaWebhookSecret(this.ctx.storage.sql, vaultSecret(this.env), id);
  }

  async getCmaWebhookTarget(id: string): Promise<cmaWebhooks.CmaWebhookTarget | null> {
    if (!this.readProfileOrNull()) return null;
    return cmaWebhooks.getCmaWebhookTarget(this.ctx.storage.sql, id);
  }

  async recordCmaWebhookDelivery(result: WebhookDeliveryResult, disableReason?: string): Promise<void> {
    if (this.neverInitialized() || !this.readProfileOrNull()) return;
    cmaWebhooks.recordCmaWebhookDelivery(this.ctx.storage.sql, result, disableReason);
  }

  /**
   * Raises Managed Agents events (`compat/anthropic/webhook-events.ts`): one events-queue message per event and endpoint
   * subscribed to it now, or nothing. Without a queue (local runs) each is delivered once, after this returns.
   */
  async emitCmaWebhooks(events: CmaWebhookEvent[]): Promise<number> {
    if (!Array.isArray(events) || this.neverInitialized()) return 0;
    const profile = this.readProfileOrNull();
    if (!profile) return 0;
    const messages = await cmaWebhooks.cmaWebhookMessages(this.ctx.storage.sql, profile.id, events);
    if (!messages.length) return 0;
    if (this.env.EVENTS_QUEUE) {
      for (let i = 0; i < messages.length; i += 100) {
        await this.env.EVENTS_QUEUE.sendBatch(messages.slice(i, i + 100).map((body) => ({ body })));
      }
    } else {
      this.ctx.waitUntil(Promise.all(messages.map((m) => deliverCmaWebhookMessage(this.env, m).catch((error: unknown) => {
        console.error({ message: "Managed Agents webhook delivery failed (no events queue, not retried)", tenantId: profile.id, eventId: m.eventId, endpointId: m.endpointId, error: error instanceof Error ? error.message : String(error) });
      }))));
    }
    return messages.length;
  }

  private serializeChannelMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.channelMutation.then(operation);
    // A failed import must not prevent subsequent channel operations.
    this.channelMutation = result.catch(() => undefined);
    return result;
  }

  async createRoutedChannel(input: ChannelCreateInput): Promise<ChannelView> {
    return this.serializeChannelMutation(async () => {
      const profile = this.requireProfile();
      if (input.id !== undefined) {
        if (typeof input.id !== "string" || !/^ch_[a-f0-9]{20}$/.test(input.id)) {
          throw new ApiError(400, "invalid_request", "Channel id must match ch_ followed by 20 lowercase hex characters");
        }
        // Reserve before creating the row. A failed import keeps its reservation
        // for this tenant to retry; another tenant cannot claim its public URL.
        await getTenantStub(this.env, CONSOLE_ACCOUNTS_DO_NAME).registerChannelRoute(input.id, profile.id);
      }
      return this.createChannel(input);
    });
  }

  async deleteRoutedChannel(channelId: string): Promise<boolean> {
    return this.serializeChannelMutation(async () => {
      const profile = this.requireProfile();
      const deleted = await this.deleteChannel(channelId);
      if (!parseChannelTenantId(channelId)) {
        // Retry registry cleanup even if a previous attempt already removed the row.
        await getTenantStub(this.env, CONSOLE_ACCOUNTS_DO_NAME).deleteChannelRoute(channelId, profile.id);
      }
      return deleted;
    });
  }

  async createChannel(input: ChannelCreateInput): Promise<ChannelView> {
    const profile = this.requireProfile();
    if (input.id !== undefined && (typeof input.id !== "string" || !/^ch_[a-f0-9]{20}$/.test(input.id))) {
      throw new ApiError(400, "invalid_request", "Channel id must match ch_ followed by 20 lowercase hex characters");
    }
    const settings = input.webhookSettings;
    if (settings !== undefined) {
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
        throw new ApiError(400, "invalid_request", "webhookSettings must be an object");
      }
      if (settings.signatureType !== undefined && !["hmac-sha256", "token"].includes(settings.signatureType)) {
        throw new ApiError(400, "invalid_request", "Invalid webhook signatureType");
      }
      if (settings.signatureEncoding !== undefined && !["hex", "base64"].includes(settings.signatureEncoding)) {
        throw new ApiError(400, "invalid_request", "Invalid webhook signatureEncoding");
      }
      for (const field of ["signatureHeader", "signaturePrefix", "promptPrefix", "sender", "idHeader", "conversationKey"] as const) {
        if (settings[field] !== undefined && typeof settings[field] !== "string") {
          throw new ApiError(400, "invalid_request", `webhookSettings.${field} must be a string`);
        }
      }
      for (const field of ["signatureHeader", "idHeader"] as const) {
        if (settings[field] !== undefined && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(settings[field])) {
          throw new ApiError(400, "invalid_request", `webhookSettings.${field} must be a valid header name`);
        }
      }
      if ([settings.signatureType, settings.signatureHeader, settings.signaturePrefix, settings.signatureEncoding].some(value => value !== undefined)
        && (typeof input.secret !== "string" || !input.secret.trim())) {
        throw new ApiError(400, "invalid_request", "A webhook signature requires a non-empty secret");
      }
    }
    if (input.preassignedId !== undefined && parseChannelTenantId(input.preassignedId) !== profile.id) {
      throw new ApiError(400, "invalid_request", "A preassigned channel id must belong to this tenant");
    }
    const id = input.id ?? input.preassignedId ?? mintChannelId(profile.id);
    const adapterRecord = input.adapterRecord;
    const kind = adapterRecord
      ? (input.kind ?? adapterRecord.adapter)
      : input.kind === "slack" || input.kind === "email" ? input.kind : "http";
    const name = input.name?.trim() || `${kind}-${id}`;
    const sealedSecret = input.secret
      ? await sealSecret(input.secret, vaultSecret(this.env))
      : null;
    const createdAt = Date.now();
    // MCP and webhook header values sealed at rest (V2-L16). The channel's ChannelDO keeps them sealed, and
    // ensureChannelAgent opens them for the agent it creates.
    const agentConfigJson = await sealConfigJson(this.env, profile.id, JSON.stringify(input.agentConfig ?? {}));

    if (input.agentId !== undefined && (!adapterRecord || typeof input.agentId !== "string" || !input.agentId || input.definition)) {
      throw new ApiError(400, "invalid_request", "An agent is for adapter channels, instead of a definition");
    }
    this.ctx.storage.sql.exec(
      `INSERT INTO channels (id, kind, name, definition_slug, agent_config_json, outbound_url, sealed_secret, webhook_settings_json, created_at,
         adapter, adapter_json, sealed_credentials, sealed_webhook_secret, status, status_reason, headers_sealed_by, agent_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)`,
      id,
      kind,
      name,
      input.definition ?? null,
      agentConfigJson,
      input.outboundUrl ?? null,
      sealedSecret,
      settings === undefined ? null : JSON.stringify(settings),
      createdAt,
      adapterRecord?.adapter ?? null,
      adapterRecord ? JSON.stringify(adapterJsonOf(adapterRecord)) : null,
      adapterRecord?.sealedCredentials ?? null,
      adapterRecord?.sealedWebhookSecret ?? null,
      adapterRecord?.status ?? null,
      adapterRecord?.statusReason ?? null,
      configJsonSealState(agentConfigJson),
      input.agentId ?? null,
    );
    const row = this.readChannelRow(id);
    return channelViewOf(row!);
  }

  private readChannelRow(channelId: string): ChannelRow | null {
    return (this.ctx.storage.sql.exec(`SELECT * FROM channels WHERE id = ?1 LIMIT 1`, channelId).toArray()[0] as unknown as ChannelRow | undefined) ?? null;
  }

  /** The row, with a pre-sealing agent config sealed in place first (lazy migration, V2-L16). */
  private async readSealedChannelRow(channelId: string, tenantId: string): Promise<ChannelRow | null> {
    const row = this.readChannelRow(channelId);
    if (!row || !configJsonNeedsSealing(this.env, row.agent_config_json)) return row;
    const sealed = await sealConfigJson(this.env, tenantId, row.agent_config_json);
    this.ctx.storage.sql.exec(
      `UPDATE channels SET agent_config_json = ?2, headers_sealed_by = ?3 WHERE id = ?1 AND agent_config_json = ?4`,
      channelId,
      sealed,
      configJsonSealState(sealed),
      row.agent_config_json,
    );
    return this.readChannelRow(channelId);
  }

  async listChannels(): Promise<ChannelView[]> {
    this.requireProfile();
    const rows = this.ctx.storage.sql
      .exec(`SELECT * FROM channels ORDER BY created_at DESC`)
      .toArray() as unknown as ChannelRow[];
    return rows.map(channelViewOf);
  }

  async getChannel(channelId: string): Promise<ChannelView | null> {
    this.requireProfile();
    const row = this.readChannelRow(channelId);
    return row ? channelViewOf(row) : null;
  }

  async getChannelInternal(channelId: string): Promise<ChannelInternalRecord | null> {
    // Reached before authentication (channel ingress and its Authorization-signature check), with a tenant id taken
    // from the channel id: a made-up tenant must not get a schema.
    if (this.neverInitialized()) return null;
    const profile = this.readProfileOrNull();
    if (!profile) return null;
    const row = await this.readSealedChannelRow(channelId, profile.id);
    if (!row) return null;
    return {
      ...channelViewOf(row),
      tenantId: profile.id,
      agentConfigJson: row.agent_config_json,
      sealedSecret: row.sealed_secret,
    };
  }

  /** What a ChannelDO runs on: the row with its sealed values, as one snapshot. */
  async getChannelRuntime(channelId: string): Promise<ChannelRuntimeConfig | null> {
    if (this.neverInitialized()) return null;
    const profile = this.readProfileOrNull();
    if (!profile) return null;
    const row = await this.readSealedChannelRow(channelId, profile.id);
    return row ? channelRuntimeOf(row, profile.id) : null;
  }

  /**
   * Update an adapter channel's mutable fields. Returns the new runtime snapshot so the caller can push it to the
   * ChannelDO. `adapterPatch` carries already-sealed credentials when they changed.
   */
  async updateChannel(channelId: string, patch: {
    name?: string;
    definition?: string | null;
    agentConfig?: AgentUpsertInput;
    adapterRecord?: ChannelAdapterRecord;
  }): Promise<{ view: ChannelView; runtime: ChannelRuntimeConfig } | null> {
    const profile = this.requireProfile();
    const row = await this.readSealedChannelRow(channelId, profile.id);
    if (!row) return null;
    const agentConfigJson = patch.agentConfig !== undefined
      ? await sealConfigJson(this.env, profile.id, JSON.stringify(patch.agentConfig))
      : row.agent_config_json;
    this.ctx.storage.sql.exec(
      `UPDATE channels SET name = ?2, definition_slug = ?3, agent_config_json = ?4,
         adapter_json = coalesce(?5, adapter_json), sealed_credentials = coalesce(?6, sealed_credentials),
         status = coalesce(?7, status), status_reason = ?8, headers_sealed_by = ?9
       WHERE id = ?1`,
      channelId,
      patch.name?.trim() || row.name,
      patch.definition !== undefined ? patch.definition : row.definition_slug,
      agentConfigJson,
      patch.adapterRecord ? JSON.stringify(adapterJsonOf(patch.adapterRecord)) : null,
      patch.adapterRecord?.sealedCredentials ?? null,
      patch.adapterRecord?.status ?? null,
      patch.adapterRecord ? patch.adapterRecord.statusReason ?? null : row.status_reason,
      configJsonSealState(agentConfigJson),
    );
    const updated = this.readChannelRow(channelId)!;
    return { view: channelViewOf(updated), runtime: channelRuntimeOf(updated, profile.id) };
  }

  /** A new signing secret for an http channel, sealed by the Worker. The old one stops verifying at once. */
  async replaceChannelSecret(channelId: string, sealedSecret: string): Promise<{ view: ChannelView; runtime: ChannelRuntimeConfig } | null> {
    const profile = this.requireProfile();
    if (typeof sealedSecret !== "string" || !sealedSecret) throw new ApiError(400, "invalid_request", "sealedSecret must be a non-empty string");
    const row = this.readChannelRow(channelId);
    if (!row) return null;
    if (row.kind !== "http") throw new ApiError(400, "invalid_request", "secret can't be changed; create a new channel");
    this.ctx.storage.sql.exec("UPDATE channels SET sealed_secret = ?2 WHERE id = ?1", channelId, sealedSecret);
    const updated = this.readChannelRow(channelId)!;
    return { view: channelViewOf(updated), runtime: channelRuntimeOf(updated, profile.id) };
  }

  /** Pairing in the ChannelDO names the owner; it is kept here so updates and a fresh ChannelDO know it. */
  async setChannelOwner(channelId: string, owner: string | null): Promise<void> {
    this.requireProfile();
    const row = this.readChannelRow(channelId);
    if (!row?.adapter_json) return;
    const json = JSON.parse(row.adapter_json) as ReturnType<typeof adapterJsonOf>;
    json.access = { ...json.access, ...(owner ? { owner } : {}) };
    if (!owner) delete json.access.owner;
    this.ctx.storage.sql.exec(`UPDATE channels SET adapter_json = ?2 WHERE id = ?1`, channelId, JSON.stringify(json));
  }

  async setChannelStatus(channelId: string, status: ChannelRuntimeConfig["status"], reason: string | null): Promise<void> {
    this.requireProfile();
    this.ctx.storage.sql.exec(`UPDATE channels SET status = ?2, status_reason = ?3 WHERE id = ?1 AND adapter IS NOT NULL`, channelId, status, reason);
  }

  /**
   * #1388: whether this TenantDO stores a channel's agent. The Worker asks before it creates or changes a channel with
   * `agent`, so a TenantDO still on older code (up to a day after a deploy) refuses instead of dropping the field and
   * leaving a channel that makes its own agents from no definition. A missing method is the refusal.
   */
  async channelAgentsSupported(): Promise<true> {
    return true;
  }

  /**
   * Point an adapter channel at an existing agent (its id), or back at its definition (`null`). Choosing an agent
   * clears the definition and the agentConfig overlay, which no longer apply; going back sets the given definition.
   */
  async setChannelAgent(channelId: string, agentId: string | null, definition?: string | null): Promise<{ view: ChannelView; runtime: ChannelRuntimeConfig } | null> {
    const profile = this.requireProfile();
    const row = this.readChannelRow(channelId);
    if (!row) return null;
    if (!row.adapter) throw new ApiError(400, "invalid_request", "agent is for adapter channels; this is a legacy channel");
    if (agentId !== null) {
      if (typeof agentId !== "string" || !agentId) throw new ApiError(400, "invalid_request", "agent must be an agent id");
      this.ctx.storage.sql.exec(
        "UPDATE channels SET agent_id = ?2, definition_slug = NULL, agent_config_json = '{}', headers_sealed_by = ?3 WHERE id = ?1",
        channelId, agentId, configJsonSealState("{}"),
      );
    } else {
      this.ctx.storage.sql.exec(
        "UPDATE channels SET agent_id = NULL, definition_slug = ?2 WHERE id = ?1", channelId, definition ?? row.definition_slug,
      );
    }
    const updated = this.readChannelRow(channelId)!;
    return { view: channelViewOf(updated), runtime: channelRuntimeOf(updated, profile.id) };
  }

  async deleteChannel(channelId: string): Promise<boolean> {
    this.requireProfile();
    const existing = this.ctx.storage.sql
      .exec<{ id: string }>(`SELECT id FROM channels WHERE id = ?1 LIMIT 1`, channelId)
      .toArray();
    if (existing.length === 0) return false;
    this.ctx.storage.sql.exec(`DELETE FROM channels WHERE id = ?1`, channelId);
    this.ctx.storage.sql.exec(`DELETE FROM channel_deliveries WHERE channel_id = ?1`, channelId);
    return true;
  }

  async claimChannelDelivery(channelId: string, deliveryKey: string): Promise<boolean> {
    this.requireProfile();
    const now = Date.now();
    // JSON tuple encoding keeps arbitrary caller keys isolated by channel.
    const key = JSON.stringify([channelId, deliveryKey]);
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`DELETE FROM channel_deliveries WHERE created_at < ?1`, now - 7 * 86_400_000);
      return this.ctx.storage.sql.exec(
        `INSERT INTO channel_deliveries (delivery_key, channel_id, created_at) VALUES (?1, ?2, ?3)
         ON CONFLICT DO NOTHING RETURNING delivery_key`,
        key, channelId, now,
      ).toArray().length > 0;
    });
  }

  async releaseChannelDelivery(channelId: string, deliveryKey: string): Promise<void> {
    this.requireProfile();
    this.ctx.storage.sql.exec(`DELETE FROM channel_deliveries WHERE delivery_key = ?1`, JSON.stringify([channelId, deliveryKey]));
  }

  // ---- Voice Calls Index & ElevenLabs Provisioning Index ----

  private ensureVoiceTables(): void {
    if (this.voiceSchemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS voice_calls (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        provider_call TEXT,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_voice_calls_created ON voice_calls(created_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS elevenlabs_call_webhooks (
        key_hash TEXT PRIMARY KEY,
        webhook_id TEXT NOT NULL,
        sealed_secret TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS elevenlabs_call_agents (
        agent_id TEXT PRIMARY KEY,
        key_hash TEXT NOT NULL,
        model TEXT NOT NULL,
        persona_hash TEXT NOT NULL,
        sealed_tool_secret TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_elevenlabs_agents_identity
        ON elevenlabs_call_agents(key_hash, model, persona_hash);
      CREATE TABLE IF NOT EXISTS elevenlabs_conversations (
        provider_call TEXT PRIMARY KEY,
        call_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        state TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    this.voiceSchemaReady = true;
  }

  async reserveVoiceCall(input: {
    id: string;
    agentId: string;
    provider: string;
    limit: number;
  }): Promise<{ ok: true } | { ok: false; liveCount: number }> {
    this.ensureVoiceTables();
    return this.ctx.storage.transactionSync(() => {
      const live = this.ctx.storage.sql
        .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM voice_calls WHERE state != 'ended'`)
        .one();
      const liveCount = Number(live.cnt ?? 0);
      if (liveCount >= input.limit) {
        return { ok: false as const, liveCount };
      }
      const now = Date.now();
      this.ctx.storage.sql.exec(
        `INSERT INTO voice_calls (id, agent_id, provider, provider_call, state, created_at, updated_at)
         VALUES (?1, ?2, ?3, NULL, 'connecting', ?4, ?4)`,
        input.id,
        input.agentId,
        input.provider,
        now,
      );
      return { ok: true as const };
    });
  }

  async updateVoiceCallIndex(input: {
    id: string;
    state: string;
    providerCall?: string | null;
  }): Promise<void> {
    this.ensureVoiceTables();
    this.ctx.storage.sql.exec(
      `UPDATE voice_calls
       SET state = ?2,
           provider_call = COALESCE(?3, provider_call),
           updated_at = ?4
       WHERE id = ?1`,
      input.id,
      input.state,
      input.providerCall ?? null,
      Date.now(),
    );
  }

  async listVoiceCallIds(input: { state?: "live" | "ended" | null; limit: number }): Promise<string[]> {
    this.ensureVoiceTables();
    const limit = Math.max(1, Math.min(100, Math.trunc(input.limit || 50)));
    const rows = input.state === "ended"
      ? this.ctx.storage.sql
          .exec<{ id: string }>(
            `SELECT id FROM voice_calls WHERE state = 'ended' ORDER BY created_at DESC, id DESC LIMIT ?1`,
            limit,
          )
          .toArray()
      : input.state === "live"
        ? this.ctx.storage.sql
            .exec<{ id: string }>(
              `SELECT id FROM voice_calls WHERE state != 'ended' ORDER BY created_at DESC, id DESC LIMIT ?1`,
              limit,
            )
            .toArray()
        : this.ctx.storage.sql
            .exec<{ id: string }>(
              `SELECT id FROM voice_calls ORDER BY created_at DESC, id DESC LIMIT ?1`,
              limit,
            )
            .toArray();
    return rows.map((r) => r.id);
  }

  async getElevenLabsWebhook(keyHash: string): Promise<{ webhookId: string; sealedSecret: string } | null> {
    this.ensureVoiceTables();
    const row = this.ctx.storage.sql
      .exec<{ webhook_id: string; sealed_secret: string }>(
        `SELECT webhook_id, sealed_secret FROM elevenlabs_call_webhooks WHERE key_hash = ?1 LIMIT 1`,
        keyHash,
      )
      .toArray()[0];
    return row ? { webhookId: row.webhook_id, sealedSecret: row.sealed_secret } : null;
  }

  async putElevenLabsWebhook(input: {
    keyHash: string;
    webhookId: string;
    sealedSecret: string;
  }): Promise<{ webhookId: string; sealedSecret: string }> {
    this.ensureVoiceTables();
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{ webhook_id: string; sealed_secret: string }>(
          `SELECT webhook_id, sealed_secret FROM elevenlabs_call_webhooks WHERE key_hash = ?1 LIMIT 1`,
          input.keyHash,
        )
        .toArray()[0];
      if (existing) return { webhookId: existing.webhook_id, sealedSecret: existing.sealed_secret };
      this.ctx.storage.sql.exec(
        `INSERT INTO elevenlabs_call_webhooks (key_hash, webhook_id, sealed_secret, created_at)
         VALUES (?1, ?2, ?3, ?4)`,
        input.keyHash,
        input.webhookId,
        input.sealedSecret,
        Date.now(),
      );
      return { webhookId: input.webhookId, sealedSecret: input.sealedSecret };
    });
  }

  async findElevenLabsAgent(input: {
    keyHash: string;
    model: string;
    personaHash: string;
  }): Promise<{ agentId: string; sealedToolSecret: string } | null> {
    this.ensureVoiceTables();
    const row = this.ctx.storage.sql
      .exec<{ agent_id: string; sealed_tool_secret: string }>(
        `SELECT agent_id, sealed_tool_secret FROM elevenlabs_call_agents
         WHERE key_hash = ?1 AND model = ?2 AND persona_hash = ?3 LIMIT 1`,
        input.keyHash,
        input.model,
        input.personaHash,
      )
      .toArray()[0];
    if (!row) return null;
    this.ctx.storage.sql.exec(
      `UPDATE elevenlabs_call_agents SET last_used_at = ?2 WHERE agent_id = ?1`,
      row.agent_id,
      Date.now(),
    );
    return { agentId: row.agent_id, sealedToolSecret: row.sealed_tool_secret };
  }

  async putElevenLabsAgent(input: {
    keyHash: string;
    model: string;
    personaHash: string;
    agentId: string;
    sealedToolSecret: string;
  }): Promise<{ agentId: string; sealedToolSecret: string }> {
    this.ensureVoiceTables();
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{ agent_id: string; sealed_tool_secret: string }>(
          `SELECT agent_id, sealed_tool_secret FROM elevenlabs_call_agents
           WHERE key_hash = ?1 AND model = ?2 AND persona_hash = ?3 LIMIT 1`,
          input.keyHash,
          input.model,
          input.personaHash,
        )
        .toArray()[0];
      if (existing) return { agentId: existing.agent_id, sealedToolSecret: existing.sealed_tool_secret };
      const now = Date.now();
      this.ctx.storage.sql.exec(
        `INSERT INTO elevenlabs_call_agents (agent_id, key_hash, model, persona_hash, sealed_tool_secret, created_at, last_used_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
        input.agentId,
        input.keyHash,
        input.model,
        input.personaHash,
        input.sealedToolSecret,
        now,
      );
      return { agentId: input.agentId, sealedToolSecret: input.sealedToolSecret };
    });
  }

  async getElevenLabsAgentById(agentId: string): Promise<{ keyHash: string; sealedToolSecret: string } | null> {
    this.ensureVoiceTables();
    const row = this.ctx.storage.sql
      .exec<{ key_hash: string; sealed_tool_secret: string }>(
        `SELECT key_hash, sealed_tool_secret FROM elevenlabs_call_agents WHERE agent_id = ?1 LIMIT 1`,
        agentId,
      )
      .toArray()[0];
    return row ? { keyHash: row.key_hash, sealedToolSecret: row.sealed_tool_secret } : null;
  }

  async deleteElevenLabsAgent(agentId: string): Promise<boolean> {
    this.ensureVoiceTables();
    const existing = this.ctx.storage.sql
      .exec<{ agent_id: string }>(`SELECT agent_id FROM elevenlabs_call_agents WHERE agent_id = ?1 LIMIT 1`, agentId)
      .toArray();
    if (existing.length === 0) return false;
    this.ctx.storage.sql.exec(`DELETE FROM elevenlabs_call_agents WHERE agent_id = ?1`, agentId);
    return true;
  }

  async listElevenLabsCache(): Promise<{
    agents: Array<{
      agentId: string;
      keyHash: string;
      model: string;
      personaHash: string;
      createdAt: number;
      lastUsedAt: number;
    }>;
    webhooks: Array<{
      keyHash: string;
      webhookId: string;
      createdAt: number;
    }>;
  }> {
    this.ensureVoiceTables();
    const agents = this.ctx.storage.sql
      .exec<{
        agent_id: string;
        key_hash: string;
        model: string;
        persona_hash: string;
        created_at: number;
        last_used_at: number;
      }>(
        `SELECT agent_id, key_hash, model, persona_hash, created_at, last_used_at
         FROM elevenlabs_call_agents
         ORDER BY last_used_at DESC
         LIMIT 100`,
      )
      .toArray()
      .map((r) => ({
        agentId: r.agent_id,
        keyHash: r.key_hash,
        model: r.model,
        personaHash: r.persona_hash,
        createdAt: Number(r.created_at),
        lastUsedAt: Number(r.last_used_at),
      }));
    const webhooks = this.ctx.storage.sql
      .exec<{ key_hash: string; webhook_id: string; created_at: number }>(
        `SELECT key_hash, webhook_id, created_at FROM elevenlabs_call_webhooks ORDER BY created_at DESC LIMIT 50`,
      )
      .toArray()
      .map((r) => ({
        keyHash: r.key_hash,
        webhookId: r.webhook_id,
        createdAt: Number(r.created_at),
      }));
    return { agents, webhooks };
  }

  async clearElevenLabsCache(filter?: {
    agentId?: string;
    model?: string;
    includeWebhooks?: boolean;
  }): Promise<{ deletedAgents: number; deletedWebhooks: number }> {
    this.ensureVoiceTables();
    return this.ctx.storage.transactionSync(() => {
      let deletedAgents = 0;
      if (filter?.agentId) {
        const count = this.ctx.storage.sql
          .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM elevenlabs_call_agents WHERE agent_id = ?1`, filter.agentId)
          .one().cnt;
        this.ctx.storage.sql.exec(`DELETE FROM elevenlabs_call_agents WHERE agent_id = ?1`, filter.agentId);
        deletedAgents = Number(count ?? 0);
      } else if (filter?.model) {
        const count = this.ctx.storage.sql
          .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM elevenlabs_call_agents WHERE model = ?1`, filter.model)
          .one().cnt;
        this.ctx.storage.sql.exec(`DELETE FROM elevenlabs_call_agents WHERE model = ?1`, filter.model);
        deletedAgents = Number(count ?? 0);
      } else {
        const count = this.ctx.storage.sql
          .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM elevenlabs_call_agents`)
          .one().cnt;
        this.ctx.storage.sql.exec(`DELETE FROM elevenlabs_call_agents`);
        deletedAgents = Number(count ?? 0);
      }
      let deletedWebhooks = 0;
      if (filter?.includeWebhooks) {
        const count = this.ctx.storage.sql
          .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM elevenlabs_call_webhooks`)
          .one().cnt;
        this.ctx.storage.sql.exec(`DELETE FROM elevenlabs_call_webhooks`);
        deletedWebhooks = Number(count ?? 0);
      }
      return { deletedAgents, deletedWebhooks };
    });
  }

  async upsertElevenLabsConversation(input: {
    providerCall: string;
    callId: string;
    tenantId: string;
    state: string;
  }): Promise<void> {
    this.ensureVoiceTables();
    this.ctx.storage.sql.exec(
      `INSERT INTO elevenlabs_conversations (provider_call, call_id, tenant_id, state, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT(provider_call) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
      input.providerCall,
      input.callId,
      input.tenantId,
      input.state,
      Date.now(),
    );
  }

  async findElevenLabsConversation(
    providerCall: string,
    liveOnly = false,
  ): Promise<{ callId: string; tenantId: string; state: string } | null> {
    this.ensureVoiceTables();
    const row = liveOnly
      ? this.ctx.storage.sql
          .exec<{ call_id: string; tenant_id: string; state: string }>(
            `SELECT call_id, tenant_id, state FROM elevenlabs_conversations WHERE provider_call = ?1 AND state = 'live' LIMIT 1`,
            providerCall,
          )
          .toArray()[0]
      : this.ctx.storage.sql
          .exec<{ call_id: string; tenant_id: string; state: string }>(
            `SELECT call_id, tenant_id, state FROM elevenlabs_conversations WHERE provider_call = ?1 LIMIT 1`,
            providerCall,
          )
          .toArray()[0];
    return row ? { callId: row.call_id, tenantId: row.tenant_id, state: row.state } : null;
  }

  // ---- Scan login (dedicated tenant) ----

  private ensureScanLoginTables(): void {
    if (this.scanLoginSchemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS scan_login_tokens (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS scan_login_audit (
        id INTEGER PRIMARY KEY,
        account_id TEXT NOT NULL,
        ip TEXT NOT NULL,
        token_hash_prefix TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    this.scanLoginSchemaReady = true;
  }

  private scanLoginAccountStatus(): string | undefined {
    return this.ctx.storage.sql.exec<{ v: string }>(
      "SELECT v FROM tenant_kv WHERE k = 'scan_login_account'",
    ).toArray()[0]?.v;
  }

  private readScanLoginAccount() {
    const profile = this.readProfileOrNull();
    if (!profile || !isScanLoginTenantId(profile.id) || this.scanLoginAccountStatus() !== "active") return null;
    return { id: profile.id, name: profile.name, createdAt: profile.createdAt };
  }

  async listScanLoginAccounts() {
    const account = this.readScanLoginAccount();
    return { accounts: account ? [account] : [] };
  }

  async createScanLoginAccount(tenantId: string) {
    this.ensureSql();
    if (!isScanLoginTenantId(tenantId) || this.ctx.id.toString() !== this.env.TENANT_DO.idFromName(tenantId).toString()) {
      return null;
    }
    return this.ctx.storage.transactionSync(() => {
      const account = this.readScanLoginAccount();
      if (account) return { account, created: false };
      if (this.scanLoginAccountStatus() || this.readProfileOrNull()) return null;
      const createdAt = Date.now();
      const name = "Scan login";
      const sql = this.ctx.storage.sql;
      sql.exec(
        `INSERT INTO tenant_profile
           (id, tenant_id, name, tier, balance_usd, monthly_cap_usd, concurrency_limit, rate_limit_rpm, created_at)
         VALUES (1, ?1, ?2, 'pro', 0, 1, 1, 120, ?3)`,
        tenantId, name, createdAt,
      );
      sql.exec("INSERT INTO tenant_kv (k, v) VALUES ('scan_login_account', 'active')");
      sql.exec("INSERT INTO tenant_kv (k, v) VALUES ('infra_credit_imported', ?1)", String(createdAt));
      return { account: { id: tenantId, name, createdAt }, created: true };
    });
  }

  async removeScanLoginAccount(): Promise<boolean> {
    if (!this.readScanLoginAccount()) return false;
    this.ensureScanLoginTables();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec("UPDATE tenant_kv SET v = 'removed' WHERE k = 'scan_login_account'");
      sql.exec("DELETE FROM scan_login_tokens");
      sql.exec("DELETE FROM api_keys");
      return true;
    });
  }

  async storeScanLoginToken(id: string, hash: string): Promise<number | null> {
    if (!this.readScanLoginAccount()) return null;
    this.ensureScanLoginTables();
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const expiresAt = now + SCAN_LOGIN_TTL_SECONDS * 1000;
      this.ctx.storage.sql.exec("DELETE FROM scan_login_tokens WHERE expires_at <= ?1", now);
      this.ctx.storage.sql.exec(
        "INSERT INTO scan_login_tokens (id, token_hash, expires_at) VALUES (?1, ?2, ?3)", id, hash, expiresAt,
      );
      return expiresAt;
    });
  }

  async revokeScanLoginToken(id: string): Promise<boolean> {
    if (!this.readScanLoginAccount()) return false;
    this.ensureScanLoginTables();
    return this.ctx.storage.sql.exec(
      "DELETE FROM scan_login_tokens WHERE id = ?1 RETURNING id", id,
    ).toArray().length > 0;
  }

  async redeemScanLoginToken(hash: string, ip: string, requestUrl: string): Promise<string | null> {
    const account = this.readScanLoginAccount();
    const secret = this.env.CONSOLE_SESSION_SECRET;
    if (!account || !secret) return null;
    this.ensureScanLoginTables();
    const sql = this.ctx.storage.sql;
    if (!sql.exec(
      "SELECT 1 FROM scan_login_tokens WHERE token_hash = ?1 AND expires_at > ?2", hash, Date.now(),
    ).toArray().length) return null;

    // Prepare the normal stateless cookie before modifying SQLite. Its API key is the durable
    // session credential, so the cookie becomes usable only when this transaction commits.
    const key = await mintTenantApiKey(account.id);
    const cookie = await createConsoleSessionCookie(
      { tenantId: account.id, apiKey: key.token, name: account.name },
      secret,
      new URL(requestUrl),
    );
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      if (!this.readScanLoginAccount()) return null;
      const redeemed = sql.exec(
        "DELETE FROM scan_login_tokens WHERE token_hash = ?1 AND expires_at > ?2 RETURNING id", hash, now,
      ).toArray();
      if (!redeemed.length) return null;
      this.insertApiKey({ id: key.id, name: SCAN_LOGIN_SESSION_KEY_NAME, prefix: key.prefix, keyHash: key.keyHash, scopes: ["*"] });
      sql.exec(
        "INSERT INTO scan_login_audit (account_id, ip, token_hash_prefix, created_at) VALUES (?1, ?2, ?3, ?4)",
        account.id, ip, hash.slice(0, 12), now,
      );
      return cookie;
    });
  }

  // ---- 10. Console Accounts Directory (used on singleton TenantDO "__console_accounts__") ----

  async hasScanLoginAccountConflict(tenantId: string): Promise<boolean> {
    this.ensureConsoleAccountTables();
    return this.ctx.storage.sql.exec(
      `SELECT 1 FROM ops_tenants WHERE tenant_id = ?1
       UNION ALL SELECT 1 FROM console_accounts WHERE tenant_id = ?1 LIMIT 1`,
      tenantId,
    ).toArray().length > 0;
  }

  private ensureConsoleAccountTables(): void {
    if (this.consoleAccountsSchemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS console_accounts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        email TEXT,
        login TEXT,
        name TEXT,
        password_hash TEXT,
        password_salt TEXT,
        sealed_console_key TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      DROP INDEX IF EXISTS idx_console_accounts_email;
      CREATE INDEX IF NOT EXISTS idx_console_accounts_email_lookup
        ON console_accounts(email) WHERE email IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_console_accounts_normalized_email ON console_accounts(lower(trim(email))) WHERE email IS NOT NULL;
      CREATE TABLE IF NOT EXISTS console_identities (
        identity_key TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_console_identities_account
        ON console_identities(account_id);
      CREATE TABLE IF NOT EXISTS console_identity_proofs (
        identity_key TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        verified_emails TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ops_tenants (
        tenant_id TEXT PRIMARY KEY,
        name TEXT,
        kind TEXT NOT NULL DEFAULT 'self_serve',
        sign_in TEXT,
        email TEXT,
        login TEXT,
        signup_source_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS channel_routes (
        channel_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS channel_email_routes (
        address TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS v1_migrations (
        v1_tenant TEXT PRIMARY KEY,
        v2_tenant TEXT,
        state TEXT NOT NULL,
        at INTEGER NOT NULL,
        matched_by TEXT,
        lease_until INTEGER,
        summary_json TEXT
      );
    `);
    const opsCols = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(ops_tenants)").toArray();
    if (!opsCols.some(({ name }) => name === "signup_source_json")) {
      this.ctx.storage.sql.exec("ALTER TABLE ops_tenants ADD COLUMN signup_source_json TEXT");
    }
    this.consoleAccountsSchemaReady = true;
  }

  // ---- v1 account migration claims (singleton "__console_accounts__") ----
  // One row per v1 tenant, written compare-and-set: the first v2 tenant to claim it owns it for good. `claiming`
  // carries a lease so a concurrent claim for the same v2 tenant waits instead of applying twice; an expired lease
  // (a crashed attempt) is taken over by the same v2 tenant's next sign-in. See worker/src/v1-migration.ts.

  async claimV1Migration(input: {
    v1Tenant: string;
    v2Tenant: string;
    matchedBy: string;
    disposition: "migrate" | "excluded" | "premigrated";
    premigratedTo?: string | null;
    leaseMs?: number;
  }): Promise<V1MigrationClaim> {
    this.ensureConsoleAccountTables();
    if (!input.v1Tenant || !input.v2Tenant) throw new ApiError(400, "invalid_request", "v1Tenant and v2Tenant are required");
    const now = Date.now();
    const leaseUntil = now + Math.max(1_000, input.leaseMs ?? 5 * 60_000);
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const row = sql.exec<V1MigrationRow>(`SELECT * FROM v1_migrations WHERE v1_tenant = ?1`, input.v1Tenant).toArray()[0];
      if (!row) {
        const state = input.disposition === "excluded" ? "excluded" : input.disposition === "premigrated" ? "manual" : "claiming";
        const owner = input.disposition === "excluded" ? null : input.disposition === "premigrated" ? (input.premigratedTo ?? null) : input.v2Tenant;
        sql.exec(
          `INSERT INTO v1_migrations (v1_tenant, v2_tenant, state, at, matched_by, lease_until) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
          input.v1Tenant, owner, state, now, input.matchedBy, state === "claiming" ? leaseUntil : null,
        );
        return { v1Tenant: input.v1Tenant, v2Tenant: owner, state, at: now, apply: state === "claiming" };
      }
      const view = { v1Tenant: row.v1_tenant, v2Tenant: row.v2_tenant, state: row.state as V1MigrationClaim["state"], at: Number(row.at) };
      if (row.state === "claiming" && row.v2_tenant === input.v2Tenant && Number(row.lease_until ?? 0) <= now) {
        sql.exec(`UPDATE v1_migrations SET lease_until = ?2 WHERE v1_tenant = ?1`, input.v1Tenant, leaseUntil);
        return { ...view, apply: true };
      }
      return { ...view, apply: false };
    });
  }

  async completeV1Migration(input: { v1Tenant: string; v2Tenant: string; summary: unknown }): Promise<boolean> {
    this.ensureConsoleAccountTables();
    const cursor = this.ctx.storage.sql.exec(
      `UPDATE v1_migrations SET state = 'done', at = ?3, lease_until = NULL, summary_json = ?4
       WHERE v1_tenant = ?1 AND v2_tenant = ?2 AND state = 'claiming'`,
      input.v1Tenant, input.v2Tenant, Date.now(), JSON.stringify(input.summary ?? null),
    );
    return cursor.rowsWritten > 0;
  }

  async releaseV1MigrationLease(input: { v1Tenant: string; v2Tenant: string }): Promise<void> {
    this.ensureConsoleAccountTables();
    this.ctx.storage.sql.exec(
      `UPDATE v1_migrations SET lease_until = 0 WHERE v1_tenant = ?1 AND v2_tenant = ?2 AND state = 'claiming'`,
      input.v1Tenant, input.v2Tenant,
    );
  }

  async getV1Migration(v1Tenant: string): Promise<(V1MigrationClaim & { matchedBy: string | null; summary: unknown }) | null> {
    this.ensureConsoleAccountTables();
    const row = this.ctx.storage.sql.exec<V1MigrationRow>(`SELECT * FROM v1_migrations WHERE v1_tenant = ?1`, v1Tenant).toArray()[0];
    if (!row) return null;
    return {
      v1Tenant: row.v1_tenant, v2Tenant: row.v2_tenant, state: row.state as V1MigrationClaim["state"], at: Number(row.at), apply: false,
      matchedBy: row.matched_by, summary: row.summary_json ? JSON.parse(row.summary_json) : null,
    };
  }

  async listV1Migrations(): Promise<Array<Omit<V1MigrationClaim, "apply"> & { matchedBy: string | null }>> {
    this.ensureConsoleAccountTables();
    return this.ctx.storage.sql.exec<V1MigrationRow>(`SELECT * FROM v1_migrations ORDER BY at`).toArray().map(row => ({
      v1Tenant: row.v1_tenant, v2Tenant: row.v2_tenant, state: row.state as V1MigrationClaim["state"], at: Number(row.at), matchedBy: row.matched_by,
    }));
  }

  async registerChannelRoute(channelId: string, tenantId: string): Promise<{ created: boolean }> {
    this.ensureConsoleAccountTables();
    if (!/^ch_[a-f0-9]{20}$/.test(channelId) || !tenantId) {
      throw new ApiError(400, "invalid_request", "A legacy channel id and tenant id are required");
    }
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql.exec<{ tenant_id: string }>(
        `SELECT tenant_id FROM channel_routes WHERE channel_id = ?1`, channelId,
      ).toArray()[0];
      if (existing) {
        if (existing.tenant_id !== tenantId) {
          throw new ApiError(409, "channel_id_conflict", "Channel id is already registered to another tenant");
        }
        return { created: false };
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO channel_routes (channel_id, tenant_id, created_at) VALUES (?1, ?2, ?3)`,
        channelId, tenantId, Date.now(),
      );
      return { created: true };
    });
  }

  async resolveChannelRoute(channelId: string): Promise<string | null> {
    this.ensureConsoleAccountTables();
    const row = this.ctx.storage.sql.exec<{ tenant_id: string }>(
      `SELECT tenant_id FROM channel_routes WHERE channel_id = ?1`, channelId,
    ).toArray()[0];
    return row?.tenant_id ?? null;
  }

  /** Email channels: an address belongs to one channel, across every tenant (the registry lives here). */
  async registerChannelEmailRoute(address: string, channelId: string, tenantId: string): Promise<void> {
    this.ensureConsoleAccountTables();
    const value = address.trim().toLowerCase();
    this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql.exec<{ channel_id: string }>(
        `SELECT channel_id FROM channel_email_routes WHERE address = ?1`, value,
      ).toArray()[0];
      if (existing && existing.channel_id !== channelId) {
        throw new ApiError(409, "email_address_taken", `The address ${value} is already used by another channel`);
      }
      if (!existing) {
        this.ctx.storage.sql.exec(
          `INSERT INTO channel_email_routes (address, channel_id, tenant_id, created_at) VALUES (?1, ?2, ?3, ?4)`,
          value, channelId, tenantId, Date.now(),
        );
      }
    });
  }

  async resolveChannelEmailRoute(address: string): Promise<{ channelId: string; tenantId: string } | null> {
    this.ensureConsoleAccountTables();
    const row = this.ctx.storage.sql.exec<{ channel_id: string; tenant_id: string }>(
      `SELECT channel_id, tenant_id FROM channel_email_routes WHERE address = ?1`, address.trim().toLowerCase(),
    ).toArray()[0];
    return row ? { channelId: row.channel_id, tenantId: row.tenant_id } : null;
  }

  async deleteChannelEmailRoutes(channelId: string, tenantId: string): Promise<number> {
    this.ensureConsoleAccountTables();
    return this.ctx.storage.sql.exec(
      `DELETE FROM channel_email_routes WHERE channel_id = ?1 AND tenant_id = ?2 RETURNING address`, channelId, tenantId,
    ).toArray().length;
  }

  async deleteChannelRoute(channelId: string, tenantId?: string): Promise<boolean> {
    this.ensureConsoleAccountTables();
    return this.ctx.storage.sql.exec(
      `DELETE FROM channel_routes WHERE channel_id = ?1 AND (?2 IS NULL OR tenant_id = ?2) RETURNING channel_id`,
      channelId, tenantId ?? null,
    ).toArray().length > 0;
  }

  private readConsoleAccountById(accountId: string): {
    id: string;
    tenantId: string;
    email: string | null;
    login: string | null;
    name: string | null;
    passwordHash: string | null;
    passwordSalt: string | null;
    sealedConsoleKey: string | null;
    createdAt: number;
    updatedAt: number;
  } | null {
    const row = this.ctx.storage.sql
      .exec<{
        id: string;
        tenant_id: string;
        email: string | null;
        login: string | null;
        name: string | null;
        password_hash: string | null;
        password_salt: string | null;
        sealed_console_key: string | null;
        created_at: number;
        updated_at: number;
      }>(`SELECT * FROM console_accounts WHERE id = ?1 LIMIT 1`, accountId)
      .toArray()[0];
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      email: row.email,
      login: row.login,
      name: row.name,
      passwordHash: row.password_hash,
      passwordSalt: row.password_salt,
      sealedConsoleKey: row.sealed_console_key,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  private consoleOAuthKey(keys: string[]): string | undefined {
    return keys.find(key => /^(github|google):/.test(key));
  }

  private saveConsoleIdentityProof(keys: string[], accountId: string, emails: string[] | undefined): void {
    const key = this.consoleOAuthKey(keys);
    if (!key || emails === undefined) return;
    this.ctx.storage.sql.exec("INSERT INTO console_identity_proofs(identity_key, account_id, verified_emails) VALUES (?, ?, ?) ON CONFLICT(identity_key) DO UPDATE SET account_id=excluded.account_id, verified_emails=excluded.verified_emails", key, accountId, JSON.stringify(emails));
  }

  private assertConsoleOAuthLink(account: NonNullable<ReturnType<TenantDO["readConsoleAccountById"]>>, keys: string[]): void {
    const oauthKey = this.consoleOAuthKey(keys);
    if (!oauthKey || !account.passwordHash) return;
    const alreadyLinked = this.ctx.storage.sql.exec(
      "SELECT 1 FROM console_identities WHERE identity_key = ?1 AND account_id = ?2", oauthKey, account.id,
    ).toArray().length > 0;
    if (!alreadyLinked) {
      // No sender currently verifies password signups. Email ownership alone must
      // not retain a password that somebody else may have registered first.
      throw new ApiError(409, "account_link_required", "This email already has a password account. Sign in with its password, or contact support to recover the account and link GitHub or Google.");
    }
  }

  private saveConsoleIdentity(key: string, accountId: string, now: number): void {
    const previous = this.ctx.storage.sql.exec<{ account_id: string }>(
      "SELECT account_id FROM console_identities WHERE identity_key = ?1", key,
    ).toArray()[0];
    if (previous && previous.account_id !== accountId) {
      // Usernames can be recycled. A new account can authenticate by its stable
      // provider ID without transferring an older account's username alias.
      if (key.startsWith("github_login:")) return;
      if (key.startsWith("email:")) {
        console.warn({ code: "oauth_email_identity_conflict", message: "Existing email identity retained" });
        return;
      }
      throw new ApiError(409, "identity_conflict", "This sign-in identity changed during account creation. Please sign in again.");
    }
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO console_identities (identity_key, account_id, created_at) VALUES (?1, ?2, ?3)", key, accountId, now,
    );
  }

  private findConsoleAccountByIdentityKeys(keys: string[], verifiedEmails: string[] = []): ReturnType<TenantDO["readConsoleAccountById"]> {
    // A bound immutable provider ID wins over display aliases and changed emails.
    for (const key of keys.filter(key => key && !key.startsWith("github_login:") && !key.startsWith("email:"))) {
      const ident = this.ctx.storage.sql
        .exec<{ account_id: string }>(`SELECT account_id FROM console_identities WHERE identity_key = ?1 LIMIT 1`, key)
        .toArray()[0];
      if (ident) {
        const acct = this.readConsoleAccountById(ident.account_id);
        if (!acct) continue;
        this.assertConsoleOAuthLink(acct, keys);
        return acct;
      }
    }
    if (keys.some(key => key.startsWith("github:"))) {
      for (const alias of keys.filter(key => key.startsWith("github_login:"))) {
        const row = this.ctx.storage.sql.exec<{ account_id: string }>(
          "SELECT account_id FROM console_identities WHERE identity_key = ?", alias,
        ).toArray()[0];
        if (!row) continue;
        const bound = this.ctx.storage.sql.exec(
          "SELECT 1 FROM console_identities WHERE account_id = ? AND identity_key LIKE 'github:%' LIMIT 1", row.account_id,
        ).toArray().length > 0;
        if (bound) continue;
        const account = this.readConsoleAccountById(row.account_id);
        if (!account) continue;
        if (!account.email) throw legacyGithubMissingEmail(account);
        if (!verifiedEmails.includes(account.email.trim().toLowerCase())) {
          throw new ApiError(409, "account_link_required", "This GitHub username belongs to a legacy account. Verify that account's email address on GitHub, or contact support to recover and link the account.");
        }
        this.assertConsoleOAuthLink(account, keys);
        return account;
      }
    }
    for (const key of keys.filter(key => key.startsWith("email:"))) {
      const row = this.ctx.storage.sql.exec<{ account_id: string }>("SELECT account_id FROM console_identities WHERE identity_key = ?", key).toArray()[0];
      const account = row ? this.readConsoleAccountById(row.account_id) : null;
      if (account) { this.assertConsoleOAuthLink(account, keys); return account; }
    }
    return null;
  }

  async consoleIdentityInventory(): Promise<{ githubAliasOnlyAccounts: number }> {
    this.ensureConsoleAccountTables();
    const row = this.ctx.storage.sql.exec<{ count: number }>(
      "SELECT COUNT(*) AS count FROM console_accounts a WHERE EXISTS (SELECT 1 FROM console_identities i WHERE i.account_id = a.id AND i.identity_key LIKE 'github_login:%') AND NOT EXISTS (SELECT 1 FROM console_identities i WHERE i.account_id = a.id AND i.identity_key LIKE 'github:%')",
    ).one();
    return { githubAliasOnlyAccounts: Number(row.count) };
  }

  async lookupConsoleAccount(input: {
    identityKeys: string[];
    email?: string | null;
    matchNormalizedEmail?: boolean;
    verifiedEmails?: string[];
    unclaimedGithubLogin?: string | null;
    rejectPasswordLink?: boolean;
  }): Promise<{
    id: string;
    tenantId: string;
    email: string | null;
    login: string | null;
    name: string | null;
    passwordHash: string | null;
    passwordSalt: string | null;
    sealedConsoleKey: string | null;
    providerVerifiedEmails?: string[];
  } | null> {
    this.ensureConsoleAccountTables();
    const lookupKeys = input.rejectPasswordLink ? input.identityKeys.filter(key => !key.startsWith("email:")) : [...input.identityKeys];
    if (input.unclaimedGithubLogin && !lookupKeys.some(key => key.startsWith("github_login:"))) lookupKeys.push(`github_login:${input.unclaimedGithubLogin.trim().toLowerCase()}`);
    const byIdent = this.findConsoleAccountByIdentityKeys(lookupKeys, input.verifiedEmails);
    if (byIdent) {
      const key = this.consoleOAuthKey(input.identityKeys);
      const proof = key ? this.ctx.storage.sql.exec<{ verified_emails: string }>("SELECT verified_emails FROM console_identity_proofs WHERE identity_key = ? AND account_id = ?", key, byIdent.id).toArray()[0] : null;
      return { ...byIdent, ...(proof ? { providerVerifiedEmails: JSON.parse(proof.verified_emails) as string[] } : {}) };
    }
    if (input.email) {
      // Grant eligibility also checks historical directory rows saved before email normalization.
      const emailColumn = input.matchNormalizedEmail ? "lower(trim(email))" : "email";
      const email = input.matchNormalizedEmail ? input.email.trim().toLowerCase() : input.email;
      const row = this.ctx.storage.sql
        .exec<{ id: string }>(`SELECT id FROM console_accounts WHERE email IS NOT NULL AND ${emailColumn} = ?1
          AND (?2 = 0 OR password_hash IS NULL) LIMIT 1`, email, input.rejectPasswordLink ? 1 : 0)
        .toArray()[0];
      if (row) {
        const account = this.readConsoleAccountById(row.id);
        if (account) this.assertConsoleOAuthLink(account, input.identityKeys);
        return account;
      }
    }
    return null;
  }

  async saveConsoleAccount(input: {
    accountId?: string;
    tenantId: string;
    identityKeys: string[];
    email?: string | null;
    login?: string | null;
    name?: string | null;
    passwordHash?: string | null;
    passwordSalt?: string | null;
    sealedConsoleKey?: string | null;
    replaceConsoleKey?: boolean;
    previousSealedConsoleKey?: string | null;
    requireNewEmail?: boolean;
    verifiedEmails?: string[];
    unclaimedGithubLogin?: string | null;
    rejectPasswordLink?: boolean;
  }): Promise<{
    id: string;
    tenantId: string;
    email: string | null;
    login: string | null;
    name: string | null;
    sealedConsoleKey: string | null;
    created: boolean;
  }> {
    this.ensureConsoleAccountTables();
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => {
      let existing = input.accountId ? this.readConsoleAccountById(input.accountId) : null;
      if (!existing) {
        existing = this.findConsoleAccountByIdentityKeys(input.rejectPasswordLink ? input.identityKeys.filter(key => !key.startsWith("email:")) : input.identityKeys, input.verifiedEmails);
      }
      if (!existing && input.email) {
        const row = this.ctx.storage.sql
          .exec<{ id: string }>(`SELECT id FROM console_accounts WHERE email = ?1 AND (?2 = 0 OR password_hash IS NULL) LIMIT 1`, input.email, input.rejectPasswordLink ? 1 : 0)
          .toArray()[0];
        if (row) existing = this.readConsoleAccountById(row.id);
      }

      if (input.requireNewEmail && existing) {
        throw new ApiError(409, "email_exists", "An account with this email already exists");
      }
      if (existing && existing.tenantId !== input.tenantId) {
        throw new ApiError(409, "account_changed", "This account changed during sign-in. Please sign in again.");
      }
      if (existing) {
        this.assertConsoleOAuthLink(existing, input.identityKeys);
        if (input.accountId && this.consoleOAuthKey(input.identityKeys)) {
          const current = this.findConsoleAccountByIdentityKeys(input.identityKeys, input.verifiedEmails);
          if (!current || current.id !== existing.id) {
            throw new ApiError(409, "identity_changed", "This sign-in identity changed during sign-in. Please sign in again.");
          }
        }
      }

      const bindsImmutableGithubId = input.identityKeys.some((k) => k.startsWith("github:"));

      if (existing) {
        const oauthKey = this.consoleOAuthKey(input.identityKeys);
        const stableMatch = oauthKey && this.ctx.storage.sql.exec("SELECT 1 FROM console_identities WHERE identity_key = ? AND account_id = ?", oauthKey, existing.id).toArray().length > 0;
        const skippedEmails = new Set<string>();
        const identityKeys = input.identityKeys.filter(key => {
          if (!stableMatch || (!key.startsWith("email:") && !key.startsWith("oauth_email:"))) return true;
          const owner = this.ctx.storage.sql.exec<{ account_id: string }>("SELECT account_id FROM console_identities WHERE identity_key = ?", key).toArray()[0];
          if (!owner || owner.account_id === existing.id) return true;
          skippedEmails.add(key.slice(key.startsWith("oauth_email:") ? "oauth_email:".length : "email:".length));
          console.warn({ code: "oauth_email_identity_conflict", message: "Stable provider sign-in retained; conflicting email link skipped" });
          return false;
        });
        const nextEmail = existing.email ?? (input.email && !skippedEmails.has(input.email) ? input.email : null);
        const nextLogin = input.login ?? existing.login ?? null;
        const nextName = input.name ?? existing.name ?? null;
        const nextPasswordHash = input.passwordHash ?? existing.passwordHash ?? null;
        const nextPasswordSalt = input.passwordSalt ?? existing.passwordSalt ?? null;
        // If concurrent sign-ins repaired the same key, keep the first committed replacement.
        const replaceKey = input.replaceConsoleKey && (input.previousSealedConsoleKey === undefined ||
          input.previousSealedConsoleKey === existing.sealedConsoleKey);
        const nextKey = replaceKey && input.sealedConsoleKey
          ? input.sealedConsoleKey : existing.sealedConsoleKey ?? input.sealedConsoleKey ?? null;
        this.ctx.storage.sql.exec(
          `UPDATE console_accounts
           SET email = ?1, login = ?2, name = ?3, password_hash = ?4, password_salt = ?5,
               sealed_console_key = ?6, updated_at = ?7
           WHERE id = ?8`,
          nextEmail,
          nextLogin,
          nextName,
          nextPasswordHash,
          nextPasswordSalt,
          nextKey,
          now,
          existing.id,
        );
        for (const key of identityKeys) {
          if (!key) continue;
          this.saveConsoleIdentity(key, existing.id, now);
        }
        this.saveConsoleIdentityProof(input.identityKeys, existing.id, input.verifiedEmails);
        if (bindsImmutableGithubId) this.ctx.storage.sql.exec("DELETE FROM console_identities WHERE account_id = ? AND identity_key LIKE 'github_login:%'", existing.id);
        return {
          id: existing.id,
          tenantId: existing.tenantId,
          email: nextEmail,
          login: nextLogin,
          name: nextName,
          sealedConsoleKey: nextKey,
          created: false,
        };
      }

      const accountId = input.accountId || randomId("usr", 8);
      this.ctx.storage.sql.exec(
        `INSERT INTO console_accounts
          (id, tenant_id, email, login, name, password_hash, password_salt, sealed_console_key, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)`,
        accountId,
        input.tenantId,
        input.email ?? null,
        input.login ?? null,
        input.name ?? null,
        input.passwordHash ?? null,
        input.passwordSalt ?? null,
        input.sealedConsoleKey ?? null,
        now,
      );
      for (const key of input.identityKeys) {
        if (!key) continue;
        this.saveConsoleIdentity(key, accountId, now);
      }
      this.saveConsoleIdentityProof(input.identityKeys, accountId, input.verifiedEmails);
      return {
        id: accountId,
        tenantId: input.tenantId,
        email: input.email ?? null,
        login: input.login ?? null,
        name: input.name ?? null,
        sealedConsoleKey: input.sealedConsoleKey ?? null,
        created: true,
      };
    });
  }

  async linkConsoleAccountToTenant(input: {
    tenantId: string;
    identityKeys: string[];
    email?: string | null;
    login?: string | null;
    name?: string | null;
    sealedConsoleKey?: string | null;
  }): Promise<{ id: string; tenantId: string; linkedKeys: string[] }> {
    if (isScanLoginTenantId(input.tenantId)) {
      throw new ApiError(403, "forbidden", "Scan accounts cannot be linked to console identities");
    }
    this.ensureConsoleAccountTables();
    const now = Date.now();
    const keys = [...new Set(input.identityKeys.filter(Boolean))];
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{ id: string; email: string | null; login: string | null; name: string | null; sealed_console_key: string | null }>(
          `SELECT id, email, login, name, sealed_console_key FROM console_accounts WHERE tenant_id = ?1 LIMIT 1`,
          input.tenantId,
        )
        .toArray()[0];

      let accountId: string;
      if (existing) {
        accountId = existing.id;
        this.ctx.storage.sql.exec(
          `UPDATE console_accounts
           SET email = COALESCE(?1, email), login = COALESCE(?2, login), name = COALESCE(?3, name),
               sealed_console_key = COALESCE(?4, sealed_console_key), updated_at = ?5
           WHERE id = ?6`,
          input.email ?? null,
          input.login ?? null,
          input.name ?? null,
          input.sealedConsoleKey ?? null,
          now,
          accountId,
        );
      } else {
        accountId = randomId("usr", 8);
        this.ctx.storage.sql.exec(
          `INSERT INTO console_accounts
            (id, tenant_id, email, login, name, password_hash, password_salt, sealed_console_key, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, ?6, ?7, ?7)`,
          accountId,
          input.tenantId,
          input.email ?? null,
          input.login ?? null,
          input.name ?? null,
          input.sealedConsoleKey ?? null,
          now,
        );
      }

      for (const key of keys) {
        this.ctx.storage.sql.exec(
          `INSERT INTO console_identities (identity_key, account_id, created_at)
           VALUES (?1, ?2, ?3)
           ON CONFLICT(identity_key) DO UPDATE SET account_id = excluded.account_id`,
          key,
          accountId,
          now,
        );
      }
      return { id: accountId, tenantId: input.tenantId, linkedKeys: keys };
    });
  }

  // ---- 11. Ops Registry & Per-Tenant Ops Snapshot ----

  async registerOpsTenant(input: {
    tenantId: string;
    name?: string | null;
    kind?: "self_serve" | "operator_made" | "operator";
    signIn?: "github" | "google" | "email" | null;
    email?: string | null;
    login?: string | null;
    signupSource?: { ref?: string; referrer?: string } | null;
    createdAt?: number;
  }): Promise<OpsRegisteredTenant> {
    this.ensureConsoleAccountTables();
    const now = Date.now();
    const tenantId = input.tenantId.trim();
    if (!tenantId) {
      throw new ApiError(400, "invalid_request", "`tenantId` is required");
    }
    if (isScanLoginTenantId(tenantId)) {
      throw new ApiError(403, "forbidden", "Scan accounts cannot be registered in operations");
    }
    const existing = this.ctx.storage.sql
      .exec<{
        tenant_id: string;
        name: string | null;
        kind: string;
        sign_in: string | null;
        email: string | null;
        login: string | null;
        signup_source_json: string | null;
        created_at: number;
      }>(`SELECT * FROM ops_tenants WHERE tenant_id = ?1 LIMIT 1`, tenantId)
      .toArray()[0];

    const kind: OpsRegisteredTenant["kind"] =
      input.kind ??
      (existing?.kind === "operator" || existing?.kind === "operator_made" || existing?.kind === "self_serve"
        ? existing.kind
        : input.signIn
          ? "self_serve"
          : "operator_made");
    const name = input.name !== undefined ? input.name : (existing?.name ?? null);
    const signIn = input.signIn !== undefined
      ? input.signIn
      : ((existing?.sign_in as OpsRegisteredTenant["signIn"]) ?? null);
    const email = input.email !== undefined ? input.email : (existing?.email ?? null);
    const login = input.login !== undefined ? input.login : (existing?.login ?? null);
    const signupSourceJson =
      existing?.signup_source_json ??
      (input.signupSource !== undefined && input.signupSource !== null ? JSON.stringify(input.signupSource) : null);
    const createdAt = existing
      ? Math.min(Number(existing.created_at), input.createdAt ?? Number(existing.created_at))
      : (input.createdAt ?? now);

    this.ctx.storage.sql.exec(
      `INSERT INTO ops_tenants (tenant_id, name, kind, sign_in, email, login, signup_source_json, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       ON CONFLICT(tenant_id) DO UPDATE SET
         name = COALESCE(excluded.name, ops_tenants.name),
         kind = excluded.kind,
         sign_in = COALESCE(excluded.sign_in, ops_tenants.sign_in),
         email = COALESCE(excluded.email, ops_tenants.email),
         login = COALESCE(excluded.login, ops_tenants.login),
         signup_source_json = COALESCE(ops_tenants.signup_source_json, excluded.signup_source_json),
         created_at = MIN(ops_tenants.created_at, excluded.created_at),
         updated_at = excluded.updated_at`,
      tenantId,
      name,
      kind,
      signIn,
      email,
      login,
      signupSourceJson,
      createdAt,
      now,
    );

    let parsedSource: { ref?: string; referrer?: string } | null = null;
    if (signupSourceJson) {
      try {
        parsedSource = JSON.parse(signupSourceJson) as { ref?: string; referrer?: string };
      } catch {
        parsedSource = null;
      }
    }

    return {
      tenantId,
      name,
      kind,
      signIn,
      email,
      login,
      ...(parsedSource !== null ? { signupSource: parsedSource } : {}),
      createdAt,
      updatedAt: now,
    };
  }

  async listOpsTenants(): Promise<OpsRegisteredTenant[]> {
    this.ensureConsoleAccountTables();
    const byId = new Map<string, OpsRegisteredTenant>();

    const registered = this.ctx.storage.sql
      .exec<{
        tenant_id: string;
        name: string | null;
        kind: string;
        sign_in: string | null;
        email: string | null;
        login: string | null;
        signup_source_json: string | null;
        created_at: number;
        updated_at: number;
      }>(`SELECT * FROM ops_tenants ORDER BY created_at DESC`)
      .toArray();
    for (const row of registered) {
      const kind: OpsRegisteredTenant["kind"] =
        row.kind === "operator" || row.kind === "operator_made" ? row.kind : "self_serve";
      const signIn: OpsRegisteredTenant["signIn"] =
        row.sign_in === "github" || row.sign_in === "google" || row.sign_in === "email" ? row.sign_in : null;
      let signupSource: { ref?: string; referrer?: string } | null | undefined;
      if (row.signup_source_json) {
        try {
          signupSource = JSON.parse(row.signup_source_json) as { ref?: string; referrer?: string };
        } catch {
          signupSource = null;
        }
      }
      byId.set(row.tenant_id, {
        tenantId: row.tenant_id,
        name: row.name,
        kind,
        signIn,
        email: row.email,
        login: row.login,
        ...(signupSource !== undefined ? { signupSource } : {}),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
      });
    }

    // Automatically include every console_accounts entry (including accounts created before ops_tenants existed)
    const consoleAccounts = this.ctx.storage.sql
      .exec<{
        id: string;
        tenant_id: string;
        email: string | null;
        login: string | null;
        name: string | null;
        password_hash: string | null;
        created_at: number;
        updated_at: number;
      }>(`SELECT id, tenant_id, email, login, name, password_hash, created_at, updated_at FROM console_accounts ORDER BY created_at DESC`)
      .toArray();
    const identRows = this.ctx.storage.sql
      .exec<{ account_id: string; identity_key: string }>(`SELECT account_id, identity_key FROM console_identities`)
      .toArray();
    const identByAccount = new Map<string, string[]>();
    for (const row of identRows) {
      const list = identByAccount.get(row.account_id) ?? [];
      list.push(row.identity_key);
      identByAccount.set(row.account_id, list);
    }

    for (const acct of consoleAccounts) {
      const keys = identByAccount.get(acct.id) ?? [];
      let inferredSignIn: OpsRegisteredTenant["signIn"] = null;
      if (keys.some((k) => k.startsWith("github:") || k.startsWith("github_login:"))) inferredSignIn = "github";
      else if (keys.some((k) => k.startsWith("google:"))) inferredSignIn = "google";
      else if (acct.password_hash || keys.some((k) => k.startsWith("email:"))) inferredSignIn = "email";

      const prev = byId.get(acct.tenant_id);
      if (prev) {
        byId.set(acct.tenant_id, {
          ...prev,
          name: prev.name ?? acct.name,
          signIn: prev.signIn ?? inferredSignIn,
          email: prev.email ?? acct.email,
          login: prev.login ?? acct.login,
          createdAt: Math.min(prev.createdAt, Number(acct.created_at)),
          updatedAt: Math.max(prev.updatedAt, Number(acct.updated_at)),
        });
      } else {
        byId.set(acct.tenant_id, {
          tenantId: acct.tenant_id,
          name: acct.name,
          kind: "self_serve",
          signIn: inferredSignIn,
          email: acct.email,
          login: acct.login,
          createdAt: Number(acct.created_at),
          updatedAt: Number(acct.updated_at),
        });
      }
    }

    return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  /** The ops rollup RPC this code answers (`OPS_ROLLUP_VERSION`); code from before has no such method. */
  async opsRollupSupport(): Promise<{ version: number }> {
    return { version: OPS_ROLLUP_VERSION };
  }

  /**
   * One read for the ops rollup (`ops-rollup.ts`): `getOpsSnapshot` for the first window, the window stats of each
   * other window, and `usageDaily` only from `usageSinceDay` (the rollup keeps older days in D1).
   */
  async getOpsRollup(req: { lookbackDays: number; usageSinceDay: string; windows: OpsRollupWindow[] }): Promise<OpsRollupCapture | null> {
    const [first, ...rest] = req.windows;
    if (!first) throw new Error("getOpsRollup needs at least one window");
    const snapshot = await this.getOpsSnapshot(req.lookbackDays, first);
    if (!snapshot) return null;
    const windows: Record<string, OpsWindowStats> = {
      [String(first.days)]: {
        agentsRanCurrent: snapshot.agentsRanCurrent ?? 0,
        agentsRanPrevious: snapshot.agentsRanPrevious ?? 0,
        endUsersCurrent: snapshot.endUsersCurrent ?? 0,
        endUsersPrevious: snapshot.endUsersPrevious ?? 0,
        topAgentUsage: snapshot.topAgentUsage ?? [],
      },
    };
    for (const w of rest) windows[String(w.days)] = this.opsWindowStats(w.currentFromMs, w.currentUntilMs, w.previousFromMs);
    snapshot.usageDaily = snapshot.usageDaily.filter((row) => row.day >= req.usageSinceDay);
    return { snapshot, windows };
  }

  async getOpsSnapshot(
    lookbackDays = 400,
    opts?: { currentFromMs?: number; currentUntilMs?: number; previousFromMs?: number },
  ): Promise<TenantOpsSnapshot | null> {
    const profile = this.readProfileOrNull();
    if (!profile) return null;
    const now = Date.now();
    this.pruneExpiredLeases(now);
    this.backfillOpsAggregates();
    this.pruneUsageLedger(now);

    const activeRows = this.ctx.storage.sql
      .exec<{ agent_id: string }>(`SELECT DISTINCT agent_id FROM active_leases WHERE expires_at > ?1`, now)
      .toArray();
    const activeLeaseAgentIds = activeRows.map((r) => r.agent_id);
    const activeSet = new Set(activeLeaseAgentIds);

    const totalAgentsRow = this.ctx.storage.sql
      .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM agents_index`)
      .one();
    const configuredModelRows = this.ctx.storage.sql
      .exec<{ model: string; cnt: number }>(
        `SELECT model, COUNT(*) AS cnt FROM agents_index GROUP BY model ORDER BY cnt DESC`,
      )
      .toArray();

    // Aggregate agent features across all live agents via features_json, definitions, and repo_id
    const defFeatureMap = new Map<string, string[]>();
    const defRows = this.ctx.storage.sql
      .exec<{ slug: string; config_json: string }>(`SELECT slug, config_json FROM definitions`)
      .toArray();
    for (const def of defRows) {
      try {
        const parsed = JSON.parse(def.config_json) as {
          builtins?: unknown;
          mcpServers?: unknown;
          tools?: unknown;
          repoId?: string | null;
        };
        defFeatureMap.set(def.slug, extractAgentFeatureKeys(parsed));
      } catch {
        // Ignore malformed definition JSON
      }
    }
    const featureGroups = this.ctx.storage.sql
      .exec<{
        features_json: string | null;
        definition_slug: string | null;
        has_repo: number;
        cnt: number;
      }>(
        `SELECT features_json, definition_slug, CASE WHEN repo_id IS NOT NULL THEN 1 ELSE 0 END AS has_repo, COUNT(*) AS cnt
         FROM agents_index
         GROUP BY features_json, definition_slug, has_repo`,
      )
      .toArray();
    const featureCounts: Record<string, number> = {};
    for (const group of featureGroups) {
      const keys = new Set<string>();
      if (group.features_json) {
        try {
          const parsed = JSON.parse(group.features_json) as unknown;
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (typeof item === "string" && item.trim()) keys.add(item.trim());
            }
          }
        } catch {
          // Ignore malformed features_json
        }
      } else if (group.definition_slug && defFeatureMap.has(group.definition_slug)) {
        for (const key of defFeatureMap.get(group.definition_slug)!) {
          keys.add(key);
        }
      }
      if (group.has_repo) keys.add("workspace");
      const cnt = Number(group.cnt ?? 0);
      for (const key of keys) {
        featureCounts[key] = (featureCounts[key] ?? 0) + cnt;
      }
    }

    const agentRows = this.ctx.storage.sql
      .exec<{
        id: string;
        agent_key: string;
        model: string;
        repo_id: string | null;
        branch: string;
        definition_slug: string | null;
        created_at: number;
        updated_at: number;
      }>(`SELECT id, agent_key, model, repo_id, branch, definition_slug, created_at, updated_at FROM agents_index ORDER BY updated_at DESC LIMIT 200`)
      .toArray();

    const clampedDays = Math.min(730, Math.max(1, Math.floor(lookbackDays)));
    const since = new Date(now - clampedDays * 86_400_000).toISOString().slice(0, 10);
    const usageRows = this.ctx.storage.sql
      .exec<{
        day: string;
        model: string;
        runs_count: number;
        own_key_runs: number;
        input_tokens: number;
        output_tokens: number;
        vm_ms: number;
        agent_ms: number;
        cost_usd: number;
      }>(`SELECT day, model, runs_count, own_key_runs, input_tokens, output_tokens, vm_ms, agent_ms, cost_usd FROM usage_daily WHERE day >= ?1 ORDER BY day DESC, model ASC`, since)
      .toArray();

    // Filter to funding/refund ledger rows so high-volume `usage` and reserve `grant` rows never crowd out topups/purchases/refunds
    const ledgerRows = this.ctx.storage.sql
      .exec<{
        id: string;
        ref_id: string;
        amount_usd: number;
        kind: string;
        note: string | null;
        created_at: number;
      }>(
        `SELECT id, ref_id, amount_usd, kind, note, created_at
         FROM credit_ledger
         WHERE kind IN ('topup', 'purchase', 'refund')
         ORDER BY created_at DESC
         LIMIT 500`,
      )
      .toArray();

    const ledgerAgg = this.ctx.storage.sql
      .exec<{
        kind: string;
        total: number;
        first_at: number | null;
      }>(`SELECT kind, total_usd AS total, first_at FROM ledger_totals`)
      .toArray();

    // Funding rows are retained forever and indexed by kind. Classify the complete funding
    // history separately from the display's 500 rows, without scanning high-volume usage.
    const funding = this.ctx.storage.sql.exec<{
      purchased: number; adjustments: number; refunded: number; first_at: number | null;
    }>(`SELECT
      COALESCE(SUM(CASE WHEN kind IN ('topup', 'purchase') AND amount_usd > 0 AND ref_id GLOB 'stripe:*' THEN amount_usd ELSE 0 END), 0) AS purchased,
      COALESCE(SUM(CASE WHEN kind IN ('topup', 'purchase') AND amount_usd > 0 AND ref_id NOT GLOB 'stripe:*' THEN amount_usd ELSE 0 END), 0) AS adjustments,
      COALESCE(SUM(CASE WHEN kind = 'refund' AND amount_usd < 0 AND ref_id GLOB 'stripe:*' THEN -amount_usd ELSE 0 END), 0) AS refunded,
      MIN(CASE WHEN kind IN ('topup', 'purchase') AND amount_usd > 0 AND ref_id GLOB 'stripe:*' THEN created_at END) AS first_at
      FROM credit_ledger WHERE kind IN ('topup', 'purchase', 'refund')`).one();
    const purchasedUsd = Number(funding.purchased);
    let grantedUsd = Number(funding.adjustments);
    const refundedUsd = Number(funding.refunded);
    const firstTopupAt = funding.first_at === null ? null : Number(funding.first_at);
    let usageUsd = 0;
    let earliestUsageAt: number | null = null;
    for (const row of ledgerAgg) {
      if (row.kind === "grant") {
        grantedUsd += Number(row.total);
      } else if (row.kind === "usage") {
        usageUsd += Math.abs(Number(row.total));
        if (row.first_at !== null) {
          earliestUsageAt =
            earliestUsageAt === null ? Number(row.first_at) : Math.min(earliestUsageAt, Number(row.first_at));
        }
      }
    }

    // Per-agent response counts, active days, and distinct agents ran come from agent_usage_daily
    // (one row per day and agent note, kept by the credit_ledger trigger), by day like end users.
    const currentFromMs = opts?.currentFromMs ?? now - clampedDays * 86_400_000;
    const currentUntilMs = opts?.currentUntilMs ?? now + 86_400_000;
    const previousFromMs = opts?.previousFromMs ?? currentFromMs - (currentUntilMs - currentFromMs);
    const { agentsRanCurrent, agentsRanPrevious, endUsersCurrent, endUsersPrevious, topAgentUsage } =
      this.opsWindowStats(currentFromMs, currentUntilMs, previousFromMs);

    const providerRows = this.ctx.storage.sql
      .exec<{ provider: string }>(`SELECT provider FROM provider_keys ORDER BY provider ASC`)
      .toArray();
    const channelRows = this.ctx.storage.sql
      .exec<{ kind: string; name: string }>(`SELECT kind, name FROM channels ORDER BY created_at DESC`)
      .toArray();

    const apiKeyCount = Number(this.ctx.storage.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM api_keys`).one().cnt ?? 0);
    const defCount = Number(this.ctx.storage.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM definitions`).one().cnt ?? 0);
    const repoCount = Number(this.ctx.storage.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM repos`).one().cnt ?? 0);
    const webhookCount = Number(this.ctx.storage.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM webhooks`).one().cnt ?? 0);

    return {
      profile,
      starterCredit: this.readStarterCredit(),
      busyAgents: activeLeaseAgentIds.length,
      activeLeaseAgentIds,
      totalAgents: Number(totalAgentsRow.cnt ?? 0),
      configuredModels: configuredModelRows.map((r) => ({ model: r.model, count: Number(r.cnt) })),
      featureCounts,
      earliestUsageAt,
      agentsRanCurrent,
      agentsRanPrevious,
      endUsersCurrent,
      endUsersPrevious,
      topAgentUsage,
      agents: agentRows.map((r) => ({
        id: r.id,
        key: r.agent_key,
        model: r.model,
        repoId: r.repo_id,
        branch: r.branch,
        definition: r.definition_slug,
        running: activeSet.has(r.id),
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
      })),
      usageDaily: usageRows.map((u) => ({
        day: u.day,
        model: u.model,
        runsCount: Number(u.runs_count),
        ownKeyRuns: Number(u.own_key_runs ?? 0),
        inputTokens: Number(u.input_tokens),
        outputTokens: Number(u.output_tokens),
        vmMs: Number(u.vm_ms),
        agentMs: Number(u.agent_ms ?? 0),
        costUsd: Number(u.cost_usd),
      })),
      ledger: ledgerRows.map((l) => ({
        id: l.id,
        refId: l.ref_id,
        amountUsd: Number(l.amount_usd),
        kind: l.kind,
        note: l.note,
        createdAt: Number(l.created_at),
      })),
      ledgerSummary: {
        purchasedUsd,
        grantedUsd,
        refundedUsd,
        usageUsd,
        firstTopupAt,
        stripePurchasesOnly: true,
      },
      providers: providerRows.map((p) => p.provider),
      channels: channelRows.map((c) => ({ kind: c.kind, name: c.name })),
      counts: {
        apiKeys: apiKeyCount,
        definitions: defCount,
        repos: repoCount,
        webhooks: webhookCount,
        channels: channelRows.length,
      },
    };
  }

  /**
   * The ops figures that depend on a window: distinct agents that ran and end users (current and previous window),
   * and the top 50 agents by responses in the current window. `getOpsSnapshot` and `getOpsRollup` share it.
   */
  private opsWindowStats(currentFromMs: number, currentUntilMs: number, previousFromMs: number): OpsWindowStats {
    const curFromDay = new Date(currentFromMs).toISOString().slice(0, 10);
    const curUntilDay = new Date(Math.max(currentFromMs, currentUntilMs - 1)).toISOString().slice(0, 10);
    const prevFromDay = new Date(previousFromMs).toISOString().slice(0, 10);

    const agentsRanCurrent = Number(
      this.ctx.storage.sql
        .exec<{ cnt: number }>(
          `SELECT COUNT(DISTINCT note) AS cnt FROM agent_usage_daily WHERE day >= ?1 AND day <= ?2`,
          curFromDay,
          curUntilDay,
        )
        .one().cnt ?? 0,
    );
    const agentsRanPrevious = Number(
      this.ctx.storage.sql
        .exec<{ cnt: number }>(
          `SELECT COUNT(DISTINCT note) AS cnt FROM agent_usage_daily WHERE day >= ?1 AND day < ?2`,
          prevFromDay,
          curFromDay,
        )
        .one().cnt ?? 0,
    );
    const endUsersCurrent = Number(
      this.ctx.storage.sql
        .exec<{ cnt: number }>(
          `SELECT COUNT(DISTINCT actor) AS cnt FROM agent_actors_daily WHERE day >= ?1 AND day <= ?2`,
          curFromDay,
          curUntilDay,
        )
        .one().cnt ?? 0,
    );
    const endUsersPrevious = Number(
      this.ctx.storage.sql
        .exec<{ cnt: number }>(
          `SELECT COUNT(DISTINCT actor) AS cnt FROM agent_actors_daily WHERE day >= ?1 AND day < ?2`,
          prevFromDay,
          curFromDay,
        )
        .one().cnt ?? 0,
    );

    const rawTopAgentUsage = this.ctx.storage.sql
      .exec<{
        note: string;
        responses: number;
        active_days: number;
        last_at: number;
      }>(
        `SELECT note,
                SUM(responses) AS responses,
                COUNT(*) AS active_days,
                MAX(last_at) AS last_at
         FROM agent_usage_daily
         WHERE day >= ?1 AND day <= ?2
         GROUP BY note
         ORDER BY responses DESC, last_at DESC
         LIMIT 50`,
        curFromDay,
        curUntilDay,
      )
      .toArray();

    const parsedTop = rawTopAgentUsage
      .map((row) => {
        const parsed = parseAgentUsageNote(row.note);
        if (!parsed) return null;
        return {
          agentId: parsed.agentId,
          agentKey: parsed.agentKey,
          responses: Number(row.responses),
          activeDays: Number(row.active_days),
          lastAt: Number(row.last_at),
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    const liveModelById = new Map<string, { model: string; key: string }>();
    const actorsByAgentId = new Map<string, number>();
    if (parsedTop.length > 0) {
      const ids = parsedTop.map((item) => item.agentId);
      const placeholders = ids.map((_, idx) => `?${idx + 1}`).join(", ");
      const liveRows = this.ctx.storage.sql
        .exec<{ id: string; agent_key: string; model: string }>(
          `SELECT id, agent_key, model FROM agents_index WHERE id IN (${placeholders})`,
          ...ids,
        )
        .toArray();
      for (const r of liveRows) {
        liveModelById.set(r.id, { model: r.model, key: r.agent_key });
      }
      const actorRows = this.ctx.storage.sql
        .exec<{ agent_id: string; cnt: number }>(
          `SELECT agent_id, COUNT(DISTINCT actor) AS cnt
           FROM agent_actors_daily
           WHERE day >= ?1 AND day <= ?2 AND agent_id IN (${ids.map((_, idx) => `?${idx + 3}`).join(", ")})
           GROUP BY agent_id`,
          curFromDay,
          curUntilDay,
          ...ids,
        )
        .toArray();
      for (const r of actorRows) {
        actorsByAgentId.set(r.agent_id, Number(r.cnt));
      }
    }

    const topAgentUsage = parsedTop.map((item) => {
      const live = liveModelById.get(item.agentId);
      return {
        agentId: item.agentId,
        agentKey: live?.key ?? item.agentKey,
        model: live?.model ?? "",
        deleted: !live,
        responses: item.responses,
        activeDays: item.activeDays,
        lastAt: item.lastAt,
        endUsers: actorsByAgentId.get(item.agentId) ?? 0,
      };
    });
    return { agentsRanCurrent, agentsRanPrevious, endUsersCurrent, endUsersPrevious, topAgentUsage };
  }

  /**
   * An operator change to billing, cap or limits, with an `ops_audit` row per changed field (who, when, old, new,
   * why) in the same transaction. Validation of what the change would refuse is the ops route's
   * (`capChangeEffect`); this only applies it.
   */
  async updateTenantLimits(input: {
    tier?: string;
    monthlyCapUsd?: number;
    concurrencyLimit?: number;
    rateLimitRpm?: number;
    name?: string;
    billingMode?: BillingMode;
    hardMonthlyCap?: boolean;
    /** Open Chromium sessions across the tenant's agents; `null` puts it back to the default. */
    browserSessionLimit?: number | null;
    audit?: { actor: string; reason?: string | null };
  }): Promise<TenantProfile> {
    const profile = this.requireProfile();
    const nextTier = typeof input.tier === "string" && input.tier.trim() ? input.tier.trim().slice(0, 64) : profile.tier;
    const nextCap = input.monthlyCapUsd !== undefined && Number.isFinite(input.monthlyCapUsd) && input.monthlyCapUsd >= 0
      ? Number(input.monthlyCapUsd)
      : profile.monthlyCapUsd;
    const nextConcurrency = input.concurrencyLimit !== undefined && Number.isInteger(input.concurrencyLimit) && input.concurrencyLimit >= 1
      ? input.concurrencyLimit
      : profile.concurrencyLimit;
    const nextRpm = input.rateLimitRpm !== undefined && Number.isInteger(input.rateLimitRpm) && input.rateLimitRpm >= 1
      ? input.rateLimitRpm
      : profile.rateLimitRpm;
    const nextName = typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, 120) : profile.name;
    const nextBilling: BillingMode = input.billingMode === "internal" || input.billingMode === "prepaid" ? input.billingMode : profile.billingMode;
    const nextHard = typeof input.hardMonthlyCap === "boolean" ? input.hardMonthlyCap : profile.hardMonthlyCap;
    const storedBrowserLimit = this.ctx.storage.sql
      .exec<{ v: number | null }>(`SELECT browser_session_limit AS v FROM tenant_profile WHERE id = 1`).one().v;
    const nextBrowserLimit: number | null = input.browserSessionLimit === null
      ? null
      : input.browserSessionLimit !== undefined && Number.isInteger(input.browserSessionLimit) && input.browserSessionLimit >= 0
        ? input.browserSessionLimit
        : storedBrowserLimit;

    const changes: Array<[field: string, oldValue: unknown, newValue: unknown]> = (
      [
        ["name", profile.name, nextName],
        ["tier", profile.tier, nextTier],
        ["monthly_cap_usd", profile.monthlyCapUsd, nextCap],
        ["concurrency_limit", profile.concurrencyLimit, nextConcurrency],
        ["rate_limit_rpm", profile.rateLimitRpm, nextRpm],
        ["billing_mode", profile.billingMode, nextBilling],
        ["hard_monthly_cap", profile.hardMonthlyCap, nextHard],
        ["browser_session_limit", storedBrowserLimit, nextBrowserLimit],
      ] as Array<[string, unknown, unknown]>
    ).filter(([, before, after]) => before !== after);
    if (!changes.length) return profile;
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `UPDATE tenant_profile
         SET name = ?1, tier = ?2, monthly_cap_usd = ?3, concurrency_limit = ?4, rate_limit_rpm = ?5,
             billing_mode = ?6, hard_monthly_cap = ?7, limits_updated_at = ?8, browser_session_limit = ?9
         WHERE id = 1`,
        nextName,
        nextTier,
        nextCap,
        nextConcurrency,
        nextRpm,
        nextBilling,
        nextHard ? 1 : 0,
        now,
        nextBrowserLimit,
      );
      if (nextCap === 0 && profile.monthlyCapUsd !== 0) this.autoTopUp.turnOff("cap_removed");
      this.recordOpsAuditSync(changes.map(([field, oldValue, newValue]) => ({
        action: "update_limits", field, oldValue, newValue,
      })), input.audit?.actor ?? "system", input.audit?.reason ?? null, now);
    });
    console.info(JSON.stringify({
      event: "tenant_limits_updated", tenantId: profile.id, operator: input.audit?.actor ?? "system",
      changes: changes.map(([field, oldValue, newValue]) => ({ field, oldValue, newValue })),
    }));
    return this.requireProfile();
  }

  private recordOpsAuditSync(
    rows: Array<{ action: string; field: string; oldValue: unknown; newValue: unknown }>,
    actor: string,
    reason: string | null,
    at = Date.now(),
  ): void {
    const text = (v: unknown) => v === null || v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v);
    for (const row of rows) {
      this.ctx.storage.sql.exec(
        `INSERT INTO ops_audit (at, actor, action, field, old_value, new_value, reason) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
        at, actor.slice(0, 200), row.action, row.field, text(row.oldValue), text(row.newValue), reason?.slice(0, 500) ?? null,
      );
    }
  }

  /**
   * An operator's read of this tenant's data (`ops-transcripts.ts`: one row per transcript page or summary), in the
   * same `ops_audit` table as changes. `detail` names what was read (agent, run, page), never its content.
   */
  async recordOpsRead(input: { action: string; field: string; detail: string; actor: string; reason: string }): Promise<{ at: number }> {
    this.ensureSql();
    this.requireProfile();
    const at = Date.now();
    this.recordOpsAuditSync([{ action: input.action, field: input.field, oldValue: null, newValue: input.detail.slice(0, 500) }],
      input.actor, input.reason, at);
    return { at };
  }

  /** The newest operator changes to (and reads of) this tenant's billing, cap, limits, credit and transcripts. */
  async listOpsAudit(limit = 50): Promise<OpsAuditEntry[]> {
    this.ensureSql();
    return this.ctx.storage.sql
      .exec<{ id: number; at: number; actor: string; action: string; field: string; old_value: string | null; new_value: string | null; reason: string | null }>(
        `SELECT * FROM ops_audit ORDER BY id DESC LIMIT ?1`, Math.max(1, Math.min(500, Math.floor(limit))),
      )
      .toArray()
      .map((r) => ({ id: Number(r.id), at: Number(r.at), actor: r.actor, action: r.action, field: r.field, oldValue: r.old_value, newValue: r.new_value, reason: r.reason }));
  }

  // ---- Funding guard (`funding-guard.ts`) ----

  private isOperatorTenantSync(profile: TenantProfile, operatorHint = false): boolean {
    if (operatorHint || profile.billingMode === "internal" || isConfiguredFirstPartyTenant(this.env, profile.id)) return true;
    try {
      return this.abuseControls().identityKind() === "operator";
    } catch {
      return false;
    }
  }

  private fundingHeadroomSync(operatorHint = false, now = Date.now()): FundingHeadroom {
    const profile = this.requireProfile();
    const today = new Date(now).toISOString().slice(0, 10);
    const weekAgo = new Date(now - 7 * 86_400_000).toISOString().slice(0, 10);
    const spend = this.ctx.storage.sql.exec<{ today: number; week: number }>(
      `SELECT COALESCE(SUM(CASE WHEN day = ?1 THEN cost_usd END), 0) AS today,
              COALESCE(SUM(CASE WHEN day >= ?2 AND day < ?1 THEN cost_usd END), 0) AS week
       FROM usage_daily WHERE day >= ?2`, today, weekAgo,
    ).one();
    return computeFundingHeadroom({
      tenantId: profile.id,
      billingMode: profile.billingMode,
      configuredFirstParty: isConfiguredFirstPartyTenant(this.env, profile.id),
      operator: this.isOperatorTenantSync(profile, operatorHint),
      hardMonthlyCap: profile.hardMonthlyCap,
      balanceUsd: profile.balanceUsd,
      monthlyCapUsd: profile.monthlyCapUsd,
      monthSpendUsd: this.getMonthSpendUsd(now),
      todaySpendUsd: Number(spend.today),
      trailingDailyUsd: Number(spend.week) / 7,
      now,
    });
  }

  /** Balance, cap and spend headroom at the trailing 7-day rate; null for a tenant that was never created. */
  async getFundingHeadroom(options: { operator?: boolean; now?: number } = {}): Promise<FundingHeadroom | null> {
    if (this.neverInitialized() || !this.readProfileOrNull()) return null;
    return this.fundingHeadroomSync(options.operator, options.now);
  }

  /** True once per `key` per interval (or ever, for intervalMs Infinity): the alert dedupe. */
  private claimFundingAlertSync(key: string, now: number, intervalMs: number): boolean {
    const last = this.ctx.storage.sql.exec<{ last_at: number }>(`SELECT last_at FROM funding_alerts WHERE key = ?1`, key).toArray()[0];
    if (last && now - Number(last.last_at) < intervalMs) return false;
    this.ctx.storage.sql.exec(
      `INSERT INTO funding_alerts (key, last_at) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET last_at = excluded.last_at`, key, now,
    );
    // Keys carry their day or month; anything older than 40 days is dead.
    this.ctx.storage.sql.exec(`DELETE FROM funding_alerts WHERE last_at < ?1`, now - 40 * 86_400_000);
    return true;
  }

  /**
   * The customer-attention alert's dedupe (`customer-health.ts`): true at most once per `intervalMs` for this tenant,
   * and never twice for the same `fingerprint` (the evidence: reasons and failure counts). Claims both when true.
   */
  async claimCustomerAttentionAlert(input: { fingerprint: string; now?: number; intervalMs: number }): Promise<boolean> {
    this.ensureSql();
    const now = input.now ?? Date.now();
    const evidenceKey = `customer_attention_fp:${input.fingerprint.slice(0, 200)}`;
    const rows = this.ctx.storage.sql.exec<{ key: string; last_at: number }>(
      `SELECT key, last_at FROM funding_alerts WHERE key IN ('customer_attention', ?1)`, evidenceKey,
    ).toArray();
    if (rows.some((row) => row.key === evidenceKey)) return false;
    const last = rows.find((row) => row.key === "customer_attention");
    if (last && now - Number(last.last_at) < input.intervalMs) return false;
    this.claimFundingAlertSync("customer_attention", now, 0);
    this.claimFundingAlertSync(evidenceKey, now, Infinity);
    return true;
  }

  /**
   * The account's first run with its own API key or agent token (`recordFirstApiKeyRun`), or null: none yet, or only
   * before it was recorded. The same row `getSettings` answers `firstApiKeyRunAt` from.
   */
  async getFirstApiRun(): Promise<FirstApiRun | null> {
    this.ensureSql();
    return this.firstApiRunSync();
  }

  private firstApiRunSync(): FirstApiRun | null {
    const row = this.ctx.storage.sql.exec<{ at: number | null; credential: string | null }>(
      "SELECT first_api_key_run_at AS at, first_api_key_run_credential AS credential FROM tenant_profile WHERE id = 1",
    ).toArray()[0];
    if (!row || row.at === null) return null;
    return { at: Number(row.at), credential: row.credential === "api_key" || row.credential === "agent_token" ? row.credential : null };
  }

  /**
   * The new-customer alerts' dedupe (`new-customer-alerts.ts`): which of this account's once-ever events are due, each
   * claimed as it is returned so it is never reported twice. `signup` asks for the signup event (the caller decides
   * whether the signup is recent enough to report); the first API-key run is due once it was recorded. `dryRun`
   * answers what is due without claiming it (the alert destination is missing, so nothing will be sent).
   */
  async claimNewCustomerAlerts(input: { signup: boolean; now?: number; dryRun?: boolean }): Promise<{ signup: boolean; firstApiRun: FirstApiRun | null }> {
    this.ensureSql();
    const profile = this.neverInitialized() ? null : this.readProfileOrNull();
    // Internal billing is an operator account: never a new customer.
    if (!profile || profile.billingMode === "internal") return { signup: false, firstApiRun: null };
    const now = input.now ?? Date.now();
    const claimedEver = (key: string) => {
      const seen = this.ctx.storage.kv.get<number>(key);
      if (seen) return false;
      if (!input.dryRun) this.ctx.storage.kv.put(key, now);
      return true;
    };
    const signup = input.signup && claimedEver("new_customer_alert:signup");
    const mark = this.firstApiRunSync();
    const firstApiRun = mark && claimedEver("new_customer_alert:first_api_run") ? mark : null;
    return { signup, firstApiRun };
  }

  /** The monitor's check: warnings for an operator tenant, each sent once (per month or day, by its key). */
  async checkFundingAlerts(options: { operator?: boolean; now?: number } = {}): Promise<FundingHeadroom | null> {
    if (this.neverInitialized() || !this.readProfileOrNull()) return null;
    const now = options.now ?? Date.now();
    const headroom = this.fundingHeadroomSync(options.operator, now);
    const due = fundingWarnings(headroom, now).filter((w) => this.claimFundingAlertSync(w.key, now, Infinity));
    if (due.length) {
      await sendOpsAlert(this.env, "ops.funding_warning", `funding_warning:${headroom.tenantId}:${due.map((w) => w.key).join(",")}`, {
        tenantId: headroom.tenantId, warnings: due.map(({ kind, detail }) => ({ kind, detail })), headroom,
      });
    }
    return headroom;
  }

  /**
   * One funding refusal (402 monthly_cap_exceeded or insufficient_credits): a `funding_blocked` analytics point
   * always, and for an operator tenant an `ops.funding_blocked` alert at most once an hour.
   */
  async noteFundingBlocked(input: { tenantId: string; code: string; message: string; model?: string; billing: "platform" | "byok"; surface: string }): Promise<{ alerted: boolean }> {
    recordCamelRunAnalytics(this.env, {
      event: "funding_blocked",
      tenantId: input.tenantId,
      agentId: `funding:${input.surface}`,
      model: input.model ?? "",
      errorCode: input.code,
      errorSummary: input.message,
      billingMode: input.billing,
    });
    console.warn(JSON.stringify({ event: "funding_blocked", tenantId: input.tenantId, code: input.code, model: input.model ?? null, billing: input.billing, surface: input.surface }));
    if (this.neverInitialized() || !this.readProfileOrNull()) return { alerted: false };
    const now = Date.now();
    const headroom = this.fundingHeadroomSync(false, now);
    if (!headroom.operator || !this.claimFundingAlertSync("blocked", now, BLOCK_ALERT_INTERVAL_MS)) return { alerted: false };
    await sendOpsAlert(this.env, "ops.funding_blocked", `funding_blocked:${input.tenantId}:${Math.floor(now / BLOCK_ALERT_INTERVAL_MS)}`, {
      tenantId: input.tenantId, code: input.code, message: input.message, model: input.model ?? null, billing: input.billing,
      surface: input.surface, headroom,
    });
    return { alerted: true };
  }
}

function parsePaginationCursor(cursor?: string): number {
  if (cursor === undefined || cursor === null || cursor === "") return 0;
  const trimmed = String(cursor).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new ApiError(400, "invalid_cursor", `Invalid pagination cursor '${cursor}'`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ApiError(400, "invalid_cursor", `Invalid pagination cursor '${cursor}'`);
  }
  return parsed;
}
