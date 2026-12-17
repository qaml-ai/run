// Types and helpers the TenantDO modules share (and tenant-do.ts re-exports).
import { AUTO_TOP_UP_JOB } from "../auto-top-up.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import type { RunReport } from "../pi/run-report-outbox.ts";
import type { ChannelRuntimeConfig } from "../channels/types.ts";
import { isInternalBilling, type PlatformBilling } from "../starter-credit.ts";
import { reportFundingBlocked } from "../funding-guard.ts";
import { ApiError, type AgentUpsertInput, type ChannelWebhookSettings, type Env, type ProviderCredentials, type RepoTokenMode } from "../types.ts";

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
  createdBy?: { accountId: string; name: string | null } | null;
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt: number | null;
}

export interface VerifiedApiKey {
  auth: { tenantId: string; keyId: string; scopes: string[]; accountId?: string; createdByAccountId?: string; memberGrant?: true };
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

export interface PrepareAgentParams {
  origin?: import("../admission-events.ts").AdmissionOrigin;
  /** OAuth: the Worker verified both agents and credential:write. */
  credKind: "tenant" | "agent" | "admin" | "oauth";
  tokenHash?: string;
  agentIdFromToken?: string;
  key: string;
  input: AgentUpsertInput;
  defaultModel: string;
  candidateAgentId: string;
  candidateTokenHash: string;
  candidateSealedToken: string;
  preacquireRunId?: string;
  /** When true, over-limit runs queue in TenantDO instead of failing with 429 concurrency_limit_exceeded. */
  allowQueue?: boolean;
  /**
   * A compat document written in the same transaction as the index row (a Managed Agents session), with the
   * resolved agent id at `agentIdField`. Refused (409) unless the agent is new.
   */
  compatPut?: { namespace: string; id: string; parent?: string | null; doc: Record<string, unknown>; agentIdField: string };
  /**
   * Some `githubRepos` entry names a stored credential (`githubRepos[].credential`). Sent apart because the Worker
   * leaves `githubRepos` (and its tokens) out of `input`; the credential scope is checked on it.
   */
  githubCredentialRefs?: boolean;
}

export interface PreparedAgent {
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
  activeBusyAgents?: number;
  prefetchedProvider?: { model: string; keyScope?: string | null; credentials: ProviderCredentials | null };
  /** The caller's API key id (audit actor `key:<id>`); absent for the admin key. */
  keyId?: string;
  /**
   * True: this object checked that a caller attaching native credentials (`input.credentials`) holds a credential
   * scope. Absent from code before that check, so the Worker refuses the attachment (503) rather than skip it.
   */
  credentialScopeChecked?: true;
  mcpCredentialScopeChecked?: true;
  /** True: this object also checked the scope for `githubRepos[].credential` references (absent before: 503). */
  githubCredentialScopeChecked?: true;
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

export interface RepoRecord {
  repoId: string;
  name: string;
  lineage: string;
  defaultRef: string;
  commit: string;
  createdAt: number;
  /** The agent this repo was provisioned for: its deletion deletes the repo when nothing else uses it. */
  ownerAgentId?: string;
  /** The swarm this repo was provisioned for: hidden from default repo lists and deleted with the swarm. */
  ownerSwarmId?: string;
}

export interface RepoTokenView {
  id: string;
  repoId: string;
  mode: RepoTokenMode;
  label: string | null;
  createdAt: number;
  expiresAt: number;
  createdBy: string | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
}

export interface VerifiedRepoToken {
  id: string;
  tenantId: string;
  repoId: string;
  mode: RepoTokenMode;
}

export interface CreateRepoTokenInput {
  id: string;
  repoId: string;
  tokenHash: string;
  mode: RepoTokenMode;
  label: string | null;
  createdByKeyId: string | null;
  ttlSeconds: number;
}

export interface RevokeRepoTokenResult {
  id: string;
  repoId: string;
  revoked: true;
  revokedAt: number;
  alreadyRevoked: boolean;
}

export interface WebhookView {
  schemaVersion?: import("../event-schema.ts").EventSchema;
  id: string;
  url: string;
  events: string[] | null;
  enabled: boolean;
  createdAt: number;
  lastDelivery?: WebhookDelivery | null;
  lastSuccessAt?: number | null;
  consecutiveFailures?: number;
}

/**
 * What TenantDO.createWebhook returns: the endpoint, `created: false` when an identical earlier create made it (the
 * route answers 200 instead of 201), and its `secret` unless it is an old endpoint matched without one (see createWebhook).
 */
export type WebhookCreateResult = Omit<WebhookView, "lastDelivery" | "lastSuccessAt" | "consecutiveFailures"> & {
  secret?: string;
  created: boolean;
};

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

export type WebhookViewRow = {
  schema_version: import("../event-schema.ts").EventSchema;
  id: string;
  url: string;
  events_json: string;
  enabled: number;
  created_at: number;
  last_delivery_json: string | null;
  last_success_at: number | null;
  consecutive_failures: number;
};

export type WebhookTargetRow = {
  schema_version: import("../event-schema.ts").EventSchema;
  id: string;
  url: string;
  events_json: string;
  sealed_secret: string;
  last_delivery_at: number | null;
  last_success_at: number | null;
};

export interface WebhookTargetRecord {
  schemaVersion?: import("../event-schema.ts").EventSchema;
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

/** One window the rollup captures, in the slot's clock (`parseAdminWindow(days, asOf)`). */
export interface OpsRollupWindow { days: number; currentFromMs: number; currentUntilMs: number; previousFromMs: number }

/** What `getOpsRollup` returns: the snapshot for its first window, the stats of every window, usage since a day. */
export interface OpsRollupCapture {
  snapshot: TenantOpsSnapshot;
  windows: Record<string, OpsWindowStats>;
}

export type SealedProviderRow = {
  provider: string;
  sealed_api_key: string;
  base_url: string | null;
  model_aliases_json: string | null;
  sealed_headers_json?: string | null;
  api_style?: string | null;
  model_specs_json?: string | null;
  scope?: string | null;
};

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
  let profilePromise: ReturnType<typeof stub.getProfile> | undefined;
  const getProfile = () => (profilePromise ??= stub.getProfile());
  const balance = balanceUsd ?? (await getProfile())?.balanceUsd ?? 0;
  if (balance > 0) return;
  const infra = await stub.getInfraCredit().catch(() => null);
  if ((infra?.remainingUsd ?? 0) > 0) return;
  // The profile is read only past the cash and infra checks. Starter credit funds BYOK agent time and VM on every
  // provider (the model is on the tenant's own key); internal (operator) tenants are never refused for funding.
  const profile = await getProfile();
  if ((profile?.starterCreditUsd ?? 0) > 0) return;
  if (isInternalBilling(profile, !!platformCreditReserve(env, tenantId))) return;
  const error = new ApiError(
    402,
    "insufficient_credits",
    "Tenant balance, starter credit and infra credit are exhausted. Runs on your own provider key still pay for agent time and VM compute: top up credits.",
  );
  await reportFundingBlocked(env, error, { tenantId, billing: "byok", surface: "byok_infra" });
  throw error;
}

export function roundUsd(value: number): number {
  return Number(value.toFixed(8));
}

export function isScanLoginTenantId(tenantId: string): boolean {
  return /^tnt_scan_[a-f0-9]{32}$/.test(tenantId);
}

export interface ChannelRow {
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

export function adapterJsonOf(record: ChannelAdapterRecord) {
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

/**
 * TenantDO's jobs on its one alarm (`lib/alarm-jobs.ts`). Each keeps its own due time, so scheduling one never moves
 * another: before 2026-12-02 every caller set the shared alarm by hand, and `unsuspendAbuse` setting it a minute out
 * postponed a pending-cost lookup due in two seconds; facade timers (`compat_timers`) could fire a minute late.
 */
export const TENANT_ABUSE_JOB = "tenant:abuse";

export const TENANT_PENDING_COSTS_JOB = "tenant:pending-costs";

export const TENANT_COMPAT_TIMERS_JOB = "tenant:compat-timers";

export const TENANT_OTEL_JOB = "tenant:otel";

export const TENANT_WEBHOOK_OUTBOX_JOB = "tenant:webhook-outbox";
/** Freebuff signup conversions in `__console_accounts__` (freebuff-conversions.ts, loaded only when there is one). */
export const FREEBUFF_CONVERSION_JOB = "directory:freebuff-conversions";

export const TENANT_ADMISSION_QUEUE_JOB = "tenant:admission-queue";

export const TENANT_REPO_TOKENS_SWEEP_JOB = "tenant:repo-tokens-sweep";

export const TENANT_REPO_DELETIONS_JOB = "tenant:repo-deletions";

export const TENANT_OBS_OUTBOX_JOB = "tenant:obs-outbox";

export const TENANT_ALARM_JOBS = [TENANT_ABUSE_JOB, TENANT_PENDING_COSTS_JOB, TENANT_COMPAT_TIMERS_JOB, TENANT_WEBHOOK_OUTBOX_JOB, TENANT_ADMISSION_QUEUE_JOB] as const;

export type TenantAlarmJobId =
  | (typeof TENANT_ALARM_JOBS)[number]
  | typeof TENANT_OTEL_JOB
  | typeof AUTO_TOP_UP_JOB
  | typeof TENANT_REPO_TOKENS_SWEEP_JOB
  | typeof TENANT_REPO_DELETIONS_JOB
  | typeof TENANT_OBS_OUTBOX_JOB;

export function parsePaginationCursor(cursor?: string): number {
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
