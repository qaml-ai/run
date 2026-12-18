import { apiError } from "./lib/error-codes.ts";
import type { Base as ImprovementBase, Patch as ImprovementPatch } from "./evals/improvement-store.ts";
import type { RunsListQuery, RunsSummaryQuery } from "./runs-observability.ts";
import * as admission from "./tenant/admission-events.ts";
import type { AdmissionInput, AdmissionOrigin, AdmissionParams } from "./admission-events.ts";
import { DurableObject } from "cloudflare:workers";
import { recordCamelRunAnalytics } from "./analytics.ts";
import { AutoTopUp, AUTO_TOP_UP_JOB, type AutoTopUpAction, type AutoTopUpAuth } from "./auto-top-up.ts";
import { vaultKeyStatus } from "./crypto.ts";
import { newActivation } from "./lib/isolate-first.ts";
import type { RunReport } from "./pi/run-report-outbox.ts";
import type { ChannelRuntimeConfig } from "./channels/types.ts";
import * as cmaWebhooks from "./compat/anthropic/webhook-store.ts";
import type { CmaWebhookEvent } from "./compat/anthropic/webhook-events.ts";
import { assertNotManuallySuspended, TenantAbuseControls, type AbuseControlsOptions, type AbuseIdentity, type AbuseQuotas, type AbuseStatus, type AbuseSuspendResult, type AbuseUnsuspendResult } from "./abuse-controls.ts";
import type { AbuseVmOutcome, AbuseWorkflowRecord } from "./abuse-workflow-record.ts";
import type { InfraCreditRecord } from "./ops-metadata.ts";
import type { FundingHeadroom } from "./funding-guard.ts";
import { AlarmJobs } from "./lib/alarm-jobs.ts";
import { ContextConnection } from "./context-oauth.ts";
import type { VaultOAuthTokenRequest, VaultOAuthTokenResult } from "./compat/vault-oauth.ts";
// Types only: the exchange code is loaded on the first `vaultWagToken` (tenant/compat.ts), off the cold-isolate path.
import type { VaultWagTokenRequest, VaultWagTokenResult, WagTokenBroker } from "./credentials/wag-exchange.ts";
import type { SkillRecord, SkillSummary, SkillUpsertInput } from "./skills.ts";
import type { AccountSettingsPatch, AgentUpsertInput, Env, ProviderCredentials, QueueMessagePayload } from "./types.ts";
import { TENANT_REPO_DELETIONS_JOB, TENANT_REPO_TOKENS_SWEEP_JOB, type AgentIndexEntry, type AgentListEntry, type AgentListOptions, type AgentListPage, type ApiKeyView, type ChannelCreateInput, type ChannelInternalRecord, type ChannelView, type CreateRepoTokenInput, type FirstApiRun, type OpsAuditEntry, type OpsRegisteredTenant, type OpsRollupCapture, type OpsRollupWindow, type PrepareAgentParams, type PreparedAgent, type RepoRecord, type RepoTokenView, type RevokeRepoTokenResult, type TenantProfile, type V1MigrationClaim, type V1MigrationNotice, type V1MigrationNoticeEntry, type VerifiedApiKey, type VerifiedRepoToken, type WebhookCreateResult, type WebhookDeliveryResult, type WebhookPatch, type WebhookTargetRecord, type WebhookView } from "./tenant/shared.ts";
import type { Tenant } from "./tenant/context.ts";
import * as abuse from "./tenant/abuse.ts";
import * as accountEmail from "./tenant/account-email.ts";
import * as accountSessions from "./tenant/account-sessions.ts";
import * as accounts from "./tenant/accounts.ts";
import * as admissionQueue from "./tenant/admission-queue.ts";
import type * as users from "./tenant/users.ts";
import type * as goals from "./tenant/goals.ts";
import * as agents from "./tenant/agents.ts";
import type * as channels from "./tenant/channels.ts";
import * as cmaEndpoints from "./tenant/cma-webhooks.ts";
import * as compat from "./tenant/compat.ts";
import * as invites from "./tenant/team-invites.ts";
import { formatTeamAuditActor, type TeamRole } from "./teams.ts";
import * as members from "./tenant/team-members.ts";
import type { MemberRevision, MembershipChange, OAuthAccess, OAuthCutoffs } from "./teams.ts";
import * as keys from "./tenant/keys.ts";
import * as ledger from "./tenant/ledger.ts";
import * as obsOutbox from "./tenant/obs-outbox.ts";
import * as ops from "./tenant/ops.ts";
import * as repos from "./tenant/repos.ts";
import * as runtime from "./tenant/runtime.ts";
import * as swarms from "./tenant/swarms.ts";
import * as taskControl from "./tenant/task-control.ts";
import * as voice from "./tenant/voice.ts";
import type { Observation, Change } from "./tenant/issues.ts";
import type * as v3 from "./tenant/v3.ts";

// Neither channel delivery nor v3 projections belong on the tenant signup path.
const loadChannels = () => import("./tenant/channels.ts");
const loadV3 = () => import("./tenant/v3.ts");

export { getTenantStub } from "./tenant-rpc.ts";
export { type TenantProfile, type BillingMode, type OpsAuditEntry, type ApiKeyView, type AgentIndexEntry, type RepoRecord, type RepoTokenView, type VerifiedRepoToken, type CreateRepoTokenInput, type RevokeRepoTokenResult, type WebhookView, type WebhookCreateResult, type WebhookDelivery, type WebhookDeliveryResult, type WebhookPatch, type WebhookTargetRecord, type ChannelView, type ChannelInternalRecord, type ChannelCreateInput, type ChannelAdapterRecord, type V1MigrationClaim, type V1MigrationNoticeEntry, type V1MigrationNotice, CONSOLE_ACCOUNTS_DO_NAME, type FirstApiRun, type OpsRegisteredTenant, type TenantOpsSnapshot, type OpsWindowStats, type OpsRollupWindow, type OpsRollupCapture, platformCreditReserve, assertByokInfraFunds, isScanLoginTenantId, TENANT_ABUSE_JOB, TENANT_PENDING_COSTS_JOB, TENANT_COMPAT_TIMERS_JOB, TENANT_WEBHOOK_OUTBOX_JOB, TENANT_ADMISSION_QUEUE_JOB, TENANT_REPO_DELETIONS_JOB, TENANT_ALARM_JOBS, type TenantAlarmJobId } from "./tenant/shared.ts";
export type { ReleaseSlotReportOpts, ReleaseSlotResult } from "./tenant/agents.ts";
export { PENDING_COST_UNRESOLVED_ATTEMPTS } from "./tenant/ledger.ts";
export { legacyGithubMissingEmail } from "./tenant/accounts.ts";

function tenant(self: TenantDO): Tenant {
  return self as unknown as Tenant;
}

export class TenantDO extends DurableObject<Env> {
  private readonly changingExperiments = new Set<string>();
  async experiment(action: string, id?: string, draft?: import("./tenant/experiments.ts").Draft,
    change?: import("./tenant/experiments.ts").Change) {
    return (await import("./tenant/experiments.ts")).experiment(tenant(this), this.changingExperiments, action, id, draft, change);
  }
  async runningExperiment(agentId: string) {
    return (await import("./tenant/experiments.ts")).runningExperiment(tenant(this), agentId);
  }
  vaultKeyStatus() { return vaultKeyStatus(this.env); }

  async vaultResealStep(input: import("./lib/vault-reseal.ts").ResealInput) {
    const { vaultResealStep } = await import("./lib/vault-reseal.ts");
    return vaultResealStep(this.ctx.storage, this.env, "TenantDO", input);
  }

  /** transfer-window.ts: whether this object already scheduled its reset. */
  private readonly bindingPending: { abortScheduled?: boolean } = {};
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const { isolateFirst } = newActivation();
    recordCamelRunAnalytics(env, {
      event: "tenant_do_activation",
      tenantId: "",
      agentId: "tenant",
      isolateFirst,
      objectFirst: true,
    });
  }
  private readonly autoTopUp = new AutoTopUp(this.env, this.ctx.storage, () => accounts.requireProfile(tenant(this)),
    () => this.getMonthSpendUsd(), async time => {
      // An existing attempt already owns its job. Restore a lost lookup without pulling a retry forward.
      const due = this.alarmJobs.dueAt(AUTO_TOP_UP_JOB);
      if (due === undefined || time !== undefined && (time < due || this.runningJobs.has(AUTO_TOP_UP_JOB))) {
        await this.alarmJobs.push({ id: AUTO_TOP_UP_JOB, fn: AUTO_TOP_UP_JOB, time: Math.min(time ?? Date.now(), due ?? Infinity), retry: "retry" });
      }
    }, input => ledger.addCreditsSync(tenant(this), input), auth => this.canEnableCharges(auth));

  protected canEnableCharges(_auth: AutoTopUpAuth): boolean {
    // No caller may enable charges until the founder decides who can.
    return false;
  }
  changeAutoTopUp(auth: AutoTopUpAuth, action: AutoTopUpAction, body: unknown, requestUrl: string) { return ledger.changeAutoTopUp(tenant(this), auth, action, body, requestUrl); }
  disputeAutoTopUp() { return ledger.disputeAutoTopUp(tenant(this)); }
  unlockAutoTopUp(actor: string, reason: string, attemptId: string | undefined, revision: number) { return ledger.unlockAutoTopUp(tenant(this), actor, reason, attemptId, revision); }

  async recordAdmissionEvent(input: AdmissionInput) { admission.recordAdmissionEventSync(tenant(this), input); }
  async queryAdmissionEvents(input: AdmissionParams) {
    accounts.requireProfile(tenant(this));
    return admission.queryAdmissionEvents(tenant(this), input);
  }
  async summarizeAdmissionEvents(input: AdmissionParams) {
    accounts.requireProfile(tenant(this));
    return admission.summarizeAdmissionEvents(tenant(this), input);
  }

  private schemaReady = false;
  protected readonly alarmJobs = new AlarmJobs(this.ctx.storage);
  /** Jobs running in this isolate, with the earliest time a caller asked for while each ran. */
  private readonly runningJobs = new Map<string, number | null>();
  private abuseState?: TenantAbuseControls;
  /** Options for the abuse controls; a test fixture pins the quota day here. */
  protected readonly abuseControlsOptions: AbuseControlsOptions = {};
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
  /** Vault `wag` credentials' access tokens, per (credential, agent), in memory only (credentials/wag-exchange.ts). */
  private wagBroker: WagTokenBroker | null = null;
  private awsSessions?: import("./credentials/aws-role.ts").AwsSessions;
  private mayHaveAdmissionQueue = true;
  private admissionAlarmDirty = false;
  private readonly statelessAdmissionWaiters = new Map<string, Set<(outcome: admissionQueue.StatelessWaitOutcome) => void>>();
  private readonly statelessAdmissionFailures = new Map<string, { code: string; message: string }>();
  private ensureSql(): void { return runtime.ensureSql(tenant(this)); }
  initTenant(input: Parameters<typeof accounts.initTenant>[1]): Promise<TenantProfile> { return accounts.initTenant(tenant(this), input); }
  getMonthSpendUsd(now = Date.now()): number { return ledger.getMonthSpendUsd(tenant(this), now); }
  getSettings() { return accounts.getSettings(tenant(this)); }
  patchRunLimitsSettings(patch: AccountSettingsPatch) { return accounts.patchSettings(tenant(this), patch); }
  patchWebSettings(patch: AccountSettingsPatch) { return accounts.patchSettings(tenant(this), patch); }
  patchSettings(patch: AccountSettingsPatch) { return accounts.patchSettings(tenant(this), patch); }
  updateSettings(patch: { defaultModel?: string | null }) { return this.patchSettings(patch); }
  getMe(): ReturnType<typeof accounts.getMe> { return accounts.getMe(tenant(this)); }
  getProfile(agentId?: string): ReturnType<typeof accounts.getProfile> { return accounts.getProfile(tenant(this), agentId); }
  protected makeAlarmJobsDue(): Promise<void> { return runtime.makeAlarmJobsDue(tenant(this)); }
  mockModelsAllowed(): Promise<boolean> { return abuse.mockModelsAllowed(tenant(this)); }
  getAbuseRegistration(tenantId:string): Promise<AbuseIdentity|null|undefined> { return abuse.getAbuseRegistration(tenant(this), tenantId); }
  inventoryAbuseStorage(): Promise<{done:boolean;phase:string;objects:number;bytes:number;skipped:number;status:AbuseStatus}> { return abuse.inventoryAbuseStorage(tenant(this)); }
  configureAbuseIdentity(input: AbuseIdentity): Promise<void> { return abuse.configureAbuseIdentity(tenant(this), input); }
  getAbuseStatus(): Promise<AbuseStatus> { return abuse.getAbuseStatus(tenant(this)); }
  markAbuseOperator(kind:"operator"|"operator_made", operator?:string): Promise<AbuseStatus> { return abuse.markAbuseOperator(tenant(this), kind, operator); }
  assertAbuseAdmission(): Promise<void> { return abuse.assertAbuseAdmission(tenant(this)); }
  async checkOAuthAccess(input: OAuthAccess) { return abuse.checkOAuthAccess(tenant(this), input); }
  oauthGrantMayUseCredentials(accountId: string | null) { return abuse.oauthGrantMayUseCredentials(tenant(this), accountId); }
  assertAccountAccess(): Promise<void> { return abuse.assertAccountAccess(tenant(this)); }
  admitAbuseRun(id: string, origin?: AdmissionOrigin, agentId?: string, actor?: string): Promise<void> { return abuse.admitAbuseRun(tenant(this), id, origin, agentId, actor); }
  admitAbuseStorage(objects: Array<{key:string;bytes:number}>): Promise<void> { return abuse.admitAbuseStorage(tenant(this), objects); }
  preserveAbuseStorage(objects:Array<{key:string;bytes:number}>): Promise<void> { return abuse.preserveAbuseStorage(tenant(this), objects); }
  beginAbuseStorageWrite(key:string, bytes:number): Promise<string> { return abuse.beginAbuseStorageWrite(tenant(this), key, bytes); }
  beginAbuseStorageWrites(objects:Array<{key:string;bytes:number}>): Promise<string[]> { return abuse.beginAbuseStorageWrites(tenant(this), objects); }
  finishAbuseStorageWrites(tokens:string[]): Promise<void> { return abuse.finishAbuseStorageWrites(tenant(this), tokens); }
  cancelAbuseStorageWrites(tokens:string[]): Promise<void> { return abuse.cancelAbuseStorageWrites(tenant(this), tokens); }
  beginAbuseStorageDelete(key:string): Promise<string> { return abuse.beginAbuseStorageDelete(tenant(this), key); }
  getAbuseStorageReconciliation(key:string): Promise<{revision:number;pending:boolean}> { return abuse.getAbuseStorageReconciliation(tenant(this), key); }
  reconcileAbuseStorage(key:string, revision:number, bytes:number): Promise<boolean> { return abuse.reconcileAbuseStorage(tenant(this), key, revision, bytes); }
  finishAbuseStorageWrite(token:string): Promise<void> { return abuse.finishAbuseStorageWrite(tenant(this), token); }
  cancelAbuseStorageWrite(token:string): Promise<void> { return abuse.cancelAbuseStorageWrite(tenant(this), token); }
  failAbuseStorageWrite(token:string): Promise<void> { return abuse.failAbuseStorageWrite(tenant(this), token); }
  resetAbuseUsage(reason?:string, operator?:string): Promise<AbuseStatus> { return abuse.resetAbuseUsage(tenant(this), reason, operator); }
  admitAbuseVm(id: string, lineage: string): Promise<{ vmTimeCounted: boolean }> { return abuse.admitAbuseVm(tenant(this), id, lineage); }
  /** Nothing: a just-used agent calls it while it stays resident, so its tenant's object stays resident too. */
  async keepAlive(): Promise<void> {}
  finishAbuseVm(id: string, account = true): Promise<void> { return abuse.finishAbuseVm(tenant(this), id, account); }
  suspendAbuse(reason:string, operator?:string): Promise<AbuseSuspendResult> { return abuse.suspendAbuse(tenant(this), reason, operator); }
  unsuspendAbuse(reason?:string, operator?:string): Promise<AbuseUnsuspendResult> { return abuse.unsuspendAbuse(tenant(this), reason, operator); }
  abuseWorkflowVmStopped(vmId:string): Promise<void> { return abuse.abuseWorkflowVmStopped(tenant(this), vmId); }
  abuseWorkflowVmResumed(vmId:string): Promise<void> { return abuse.abuseWorkflowVmResumed(tenant(this), vmId); }
  abuseWorkflowVmNeedsRecovery(vmId:string, reason:string): Promise<void> { return abuse.abuseWorkflowVmNeedsRecovery(tenant(this), vmId, reason); }
  abuseWorkflowFinished(instanceId:string, outcomes:AbuseVmOutcome[]): Promise<void> { return abuse.abuseWorkflowFinished(tenant(this), instanceId, outcomes); }
  getAbuseWorkflow(instanceId:string): Promise<AbuseWorkflowRecord|null> { return abuse.getAbuseWorkflow(tenant(this), instanceId); }
  forceRetireAbuseVm(vmId:string, reason:string, operator?:string): Promise<AbuseStatus> { return abuse.forceRetireAbuseVm(tenant(this), vmId, reason, operator); }
  raiseAbuseQuota(input:Partial<AbuseQuotas>, operator?:string): Promise<AbuseStatus> { return abuse.raiseAbuseQuota(tenant(this), input, operator); }
  override alarm(): Promise<void> { return runtime.alarm(tenant(this)); }
  compatTimerSet(namespace: string, id: string, dueAt: number | null): Promise<void> { return compat.compatTimerSet(tenant(this), namespace, id, dueAt); }
  owePendingCost(input: Parameters<typeof ledger.owePendingCost>[1]): Promise<{ queued: true }> { return ledger.owePendingCost(tenant(this), input); }
  assertModelCostResolved(model: string): Promise<void> { return ledger.assertModelCostResolved(tenant(this), model); }
  runGenerationCosts(refs: string[]): ReturnType<typeof ledger.runGenerationCosts> { return ledger.runGenerationCosts(tenant(this), refs); }
  listPendingCosts(): ReturnType<typeof ledger.listPendingCosts> { return ledger.listPendingCosts(tenant(this)); }
  operatorResolvePendingCost(input: Parameters<typeof ledger.operatorResolvePendingCost>[1]): ReturnType<typeof ledger.operatorResolvePendingCost> { return ledger.operatorResolvePendingCost(tenant(this), input); }
  getTeamRoster(tenantId: string, viewer: string | null, canWrite: boolean) { return invites.teamRoster(tenant(this), tenantId, viewer, canWrite); }
  async getTeamMember(tenantId: string, accountId: string, viewer: string | null) {
    return invites.memberViews(tenant(this), tenantId, viewer, accountId)[0] ?? null;
  }
  createTeamInvites(tenantId: string, actorId: string, emails: string[], role: TeamRole, opts?: { trustedAdmin?: boolean }) { return invites.createTeamInvites(tenant(this), tenantId, actorId, emails, role, opts); }
  resendTeamInvite(tenantId: string, actorId: string, id: string, opts?: { trustedAdmin?: boolean }) { return invites.resendTeamInvite(tenant(this), tenantId, actorId, id, opts); }
  revokeTeamInvite(tenantId: string, actorId: string, id: string, opts?: { trustedAdmin?: boolean }) { return invites.revokeTeamInvite(tenant(this), tenantId, actorId, id, opts); }
  lookupInvite(token: string, accountId?: string) { return invites.lookupInvite(tenant(this), token, accountId); }
  saveTeamSignIn(input: accounts.ConsoleAccountInput) { return accounts.saveTeamSignIn(tenant(this), input); }
  async resolveLegacySessionAccount(provider: "google" | "github" | "password", email: string | null, providerId?: string) {
    return accounts.resolveLegacySessionAccount(tenant(this), provider, email, providerId);
  }
  createAccountFromEmailInvite(token: string, input: accounts.ConsoleAccountInput) { return invites.createAccountFromEmailInvite(tenant(this), token, input); }
  async listAccountTeams(accountId: string) { return members.listAccountTeams(tenant(this), accountId); }
  async landingMembership(accountId: string) { return members.landingMembership(tenant(this), accountId); }
  async rememberTeam(tenantId: string, accountId: string, rev: number) { return members.rememberTeam(tenant(this), tenantId, accountId, rev); }
  async reservePersonalTeam(accountId: string, proposed: string, email: string) { return members.reservePersonalTeam(tenant(this), accountId, proposed, email); }
  async commitPersonalTeam(accountId: string, tenantId: string) { return members.commitPersonalTeam(tenant(this), accountId, tenantId); }
  initPersonalTeam(input: Parameters<typeof accounts.initPersonalTeam>[1]) { return accounts.initPersonalTeam(tenant(this), input); }
  pendingPasswordInviteToken(accountId: string) { return invites.pendingPasswordInviteToken(tenant(this), accountId); }
  async pendingAccountEmailInvite(accountId: string) { return invites.pendingAccountEmailInvite(tenant(this), accountId); }
  acceptPendingInviteOnVerified(accountId: string) { return invites.acceptPendingInviteOnVerified(tenant(this), accountId); }
  acceptVerifiedInvite(token: string, accountId: string) {
    return invites.acceptVerifiedInvite(tenant(this), token, accountId);
  }
  // A directory on an older release must refuse a change before mutating membership without its OAuth cutoff.
  changeMembershipWithOAuthCutoffs(input: MembershipChange) { return members.changeMembership(tenant(this), input); }
  applyMemberWithOAuthCutoffs(input: MemberRevision & OAuthCutoffs) {
    return keys.applyMember(tenant(this), input, input.revokeKeysRev ?? 0, input);
  }
  applyMemberWithKeyRevocation(input: MemberRevision, revokeKeysRev: number) { return keys.applyMember(tenant(this), input, revokeKeysRev); }
  async renameTeam(actorId: string, name: string, opts?: { trustedAdmin?: boolean; auditActor?: string }) { return members.renameTeam(tenant(this), actorId, name, opts); }
  async recordTeamAudit(actorId: string, action: string, ids: string[], value: string | null) {
    accounts.requireProfile(tenant(this));
    ops.recordOpsAuditSync(tenant(this), ids.map(field => ({ action, field, oldValue: null, newValue: value })), formatTeamAuditActor(actorId), null);
  }
  async listMemberships(accountId: string) { return members.listMemberships(tenant(this), accountId); }
  async listTeamMembers(tenantId: string) { return members.listTeamMembers(tenant(this), tenantId); }
  async getMembership(tenantId: string, accountId: string) { return members.getMembership(tenant(this), tenantId, accountId); }
  async ackTeamSync(tenantId: string, accountId: string, rev: number) { return members.ackTeamSync(tenant(this), tenantId, accountId, rev); }
  async getAccountNames(ids: string[]) { return members.getAccountNames(tenant(this), ids); }
  applyMember(input: MemberRevision) { return keys.applyMember(tenant(this), input, input.revokeKeysRev ?? 0); }
  rotateMemberKey(accountId: string, notBefore: number) { return keys.rotateMemberKey(tenant(this), accountId, notBefore); }
  async getMemberMirror(accountId: string) { return keys.getMemberMirror(tenant(this), accountId); }
  createTeamApiKey(input: Parameters<typeof keys.insertApiKey>[1], memberGrant: boolean) {
    return keys.createApiKey(tenant(this), input, memberGrant);
  }
  listVisibleTokens() { return keys.listApiKeys(tenant(this), true); }
  async deleteVisibleToken(id: string, activeId?: string) { return keys.deleteVisibleToken(tenant(this), id, activeId); }
  verifyApiKey(keyHash: string): Promise<VerifiedApiKey["auth"] | null> { return keys.verifyApiKey(tenant(this), keyHash); }
  inspectApiKeyById(keyId: string): Promise<{ active: boolean; scopes?: string[]; memberGrant?: true; accountId?: string }> { return keys.inspectApiKeyById(tenant(this), keyId); }
  verifyAgentToken(agentId: string, tokenHash: string): Promise<{ tenantId: string; agentId: string } | null> { return keys.verifyAgentToken(tenant(this), agentId, tokenHash); }
  createApiKey(input: Parameters<typeof keys.insertApiKey>[1]): Promise<ApiKeyView> { return keys.createApiKey(tenant(this), input); }
  ensureConsoleSessionKey(tenantId: string, name: string, credits: { initialStarterCreditUsd?: number; initialInfraCreditUsd?: number }): Promise<string> { return keys.ensureConsoleSessionKey(tenant(this), tenantId, name, credits); }
  listApiKeys(): Promise<ApiKeyView[]> { return keys.listApiKeys(tenant(this)); }
  deleteApiKey(keyId: string): Promise<boolean> { return keys.deleteApiKey(tenant(this), keyId); }
  setProviderSecret(provider: string, apiKey: string, baseUrl?: string | null, modelAliases?: Record<string, string>, options?: Parameters<typeof keys.setProviderSecret>[5]): ReturnType<typeof keys.setProviderSecret> { return keys.setProviderSecret(tenant(this), provider, apiKey, baseUrl, modelAliases, options); }
  private readonly contextConnection = new ContextConnection(this.env, this.ctx.storage.kv);
  contextStatus() {
    return {
      provider: "context",
      apiKeyConfigured: !!keys.findSealedProviderRow(tenant(this), ["context"])?.sealed_api_key,
      oauth: this.contextConnection.status(),
    };
  }
  startContextOAuth(nonce?: string) {
    return nonce ? this.contextConnection.start(accounts.requireProfile(tenant(this)).id, nonce) : this.contextConnection.handoff();
  }
  finishContextOAuth(state: string, code: string, nonce: string) { return this.contextConnection.finish(state, code, nonce); }
  disconnectContextOAuth() { return this.contextConnection.disconnect(); }
  async webProviderState(scope: string | null) {
    // Read presence only, in the same scope as getProviderSecret. Search also supports headers-only credentials.
    const keyScope = scope?.trim();
    const rows = this.ctx.storage.sql.exec<{ provider: string }>(
      `SELECT provider FROM ${keyScope ? "scoped_provider_keys" : "provider_keys"}
       WHERE ${keyScope ? "scope = ?1 AND" : ""} provider IN ('context','firecrawl','exa','brave','parallel')
       AND (sealed_api_key <> '' OR (provider IN ('exa','brave','parallel') AND sealed_headers_json IS NOT NULL))`,
      ...(keyScope ? [keyScope] : []),
    );
    const configured = new Set(rows.toArray().map(row => row.provider));
    const has = (id: string) => configured.has(id);
    return {
      settings: this.ctx.storage.kv.get<import("./types.ts").WebProviders>("webProviders"),
      context: has("context") || (!scope && this.contextConnection.status().connected),
      firecrawl: has("firecrawl"),
      search: (["exa", "brave", "parallel"] as const).find(has),
    };
  }
  async scrapeCredential(provider: "context" | "firecrawl", scope: string | null, rejected?: string) {
    const key = await this.getProviderSecret(provider, scope);
    if (key?.apiKey) return rejected ? null : { token: key.apiKey, oauth: false };
    if (scope || provider !== "context") return null;
    const token = await this.contextConnection.access(rejected);
    return token ? { token, oauth: true } : null;
  }

  getProviderSecret(provider: string, scope?: string | null): Promise<ProviderCredentials | null> { return keys.getProviderSecret(tenant(this), provider, scope); }
  listProviders(scope?: string | null): ReturnType<typeof keys.listProviders> { return keys.listProviders(tenant(this), scope); }
  deleteProvider(provider: string, scope?: string | null): Promise<void> { return keys.deleteProvider(tenant(this), provider, scope); }
  deleteKeyScope(scope: string): Promise<void> { return keys.deleteKeyScope(tenant(this), scope); }
  // Operator credential management (`/v2/admin/ops/tenants/:tenant/...`): audited, never returns secret values.
  opsListProviderKeys(actor: string, reason: string) { return keys.opsListProviderKeys(tenant(this), actor, reason); }
  opsDeleteProviderKey(provider: string, scope: string | null, actor: string, reason: string) { return keys.opsDeleteProviderKey(tenant(this), provider, scope, actor, reason); }
  opsListApiKeys(actor: string, reason: string) { return keys.opsListApiKeys(tenant(this), actor, reason); }
  opsCreateApiKey(input: { id: string; name: string; prefix: string; keyHash: string }, actor: string, reason: string) { return keys.opsCreateApiKey(tenant(this), input, actor, reason); }
  opsRevokeApiKey(id: string, actor: string, reason: string) { return keys.opsRevokeApiKey(tenant(this), id, actor, reason); }
  getBillingPage(input: { limit: number; cursor?: string }) { return ledger.getBillingPage(tenant(this), input); }
  getBillingControls() { return ledger.getBillingControls(tenant(this)); }
  applyBillingPatch(body: unknown, keyId: string) { return ledger.applyBillingPatch(tenant(this), body, keyId); }
  getUsageDays(days = 30) { return ledger.getUsageDays(tenant(this), days); }
  getUsageByAgent(days: number, limit: number) { return ledger.getUsageByAgent(tenant(this), days, limit); }
  getAgentUsageDays(idOrKey: string, days: number) { return ledger.getAgentUsageDays(tenant(this), idOrKey, days); }
  prepareStripeCheckout(input: Parameters<typeof ledger.prepareStripeCheckout>[1]): Promise<{ orderId: string; billingUrl: string }> { return ledger.prepareStripeCheckout(tenant(this), input); }
  reverseStripeCredit(input: Parameters<typeof ledger.reverseStripeCredit>[1]): Promise<{ balanceUsd: number }> { return ledger.reverseStripeCredit(tenant(this), input); }
  addCredits(input: ledger.AddCreditsInput): Promise<{ balanceUsd: number }> { return ledger.addCredits(tenant(this), input); }
  correctUsageCharge(input: Parameters<typeof ledger.correctUsageCharge>[1]): Promise<{ creditedUsd: number; balanceUsd: number }> { return ledger.correctUsageCharge(tenant(this), input); }
  applyV1MigrationCredits(input: Parameters<typeof ledger.applyV1MigrationCredits>[1]): ReturnType<typeof ledger.applyV1MigrationCredits> { return ledger.applyV1MigrationCredits(tenant(this), input); }
  recordV1MigrationNotice(entry: V1MigrationNoticeEntry): Promise<void> { return accounts.recordV1MigrationNotice(tenant(this), entry); }
  getV1MigrationNotice(): Promise<V1MigrationNotice | null> { return accounts.getV1MigrationNotice(tenant(this)); }
  dismissV1MigrationNotice(): Promise<boolean> { return accounts.dismissV1MigrationNotice(tenant(this)); }
  getInfraCredit(): Promise<InfraCreditRecord | null> { return ledger.getInfraCredit(tenant(this)); }
  grantInfraCredit(input: Parameters<typeof ledger.grantInfraCredit>[1]): Promise<InfraCreditRecord> { return ledger.grantInfraCredit(tenant(this), input); }
  settleUsage(input: Parameters<typeof ledger.settleUsage>[1]): Promise<{ settled: true; infraCoveredUsd?: number }> { return ledger.settleUsage(tenant(this), input); }
  acquireSlot(runId: string, agentId: string, ttlMs = 600_000, prefetchDefaultFor?: { keyScope: string | null }, opts?: { consumeRateToken?: boolean; origin?: AdmissionOrigin; actor?: string }): ReturnType<typeof agents.acquireSlot> { return agents.acquireSlot(tenant(this), runId, agentId, ttlMs, prefetchDefaultFor, opts); }
  renewSlot(runId: string, agentId: string, ttlMs = 600_000): Promise<{ expiresAt: number }> { return agents.renewSlot(tenant(this), runId, agentId, ttlMs); }
  releaseSlot(runId: string, reportOpts?: agents.ReleaseSlotReportOpts): Promise<agents.ReleaseSlotResult> {
    return agents.releaseSlot(tenant(this), runId, reportOpts);
  }
  acquireOrEnqueueRun(input: Parameters<typeof admissionQueue.acquireOrEnqueueRun>[1] & { origin?: AdmissionOrigin }): ReturnType<typeof admissionQueue.acquireOrEnqueueRun> {
    return admissionQueue.acquireOrEnqueueRun(tenant(this), input)
      .catch(error => abuse.rethrowQuota(tenant(this), error, input.origin, input.runId, input.agentId, input.actor));
  }
  acquireOrEnqueueStatelessRun(input: Parameters<typeof admissionQueue.acquireOrEnqueueStatelessRun>[1]) {
    return admissionQueue.acquireOrEnqueueStatelessRun(tenant(this), input);
  }
  confirmStatelessAdmission(runId: string) {
    return admissionQueue.confirmStatelessAdmission(tenant(this), runId);
  }
  waitForQueuedStatelessRun(runId: string, waitSliceMs?: number) {
    return admissionQueue.waitForQueuedStatelessRun(tenant(this), runId, waitSliceMs);
  }
  getAdmissionQueuePosition(runId: string): ReturnType<typeof admissionQueue.getAdmissionQueuePosition> {
    return admissionQueue.getAdmissionQueuePosition(tenant(this), runId);
  }
  acquireBrowserSessionLease(agentId: string, sessionId: string, ttlMs: number): Promise<{ ok: boolean; open: number; limit: number }> { return agents.acquireBrowserSessionLease(tenant(this), agentId, sessionId, ttlMs); }
  releaseBrowserSessionLease(agentId: string, sessionId: string): Promise<void> { return agents.releaseBrowserSessionLease(tenant(this), agentId, sessionId); }
  openBrowserSessions(): Promise<{ open: number; limit: number }> { return agents.openBrowserSessions(tenant(this)); }
  claimTextRun(key: string): Promise<void> { return agents.claimTextRun(tenant(this), key); }
  checkRateLimit(bucketKey = "api", cost = 1, origin?: AdmissionOrigin): Promise<void> { return agents.checkRateLimit(tenant(this), bucketKey, cost, origin); }
  async confirmDefinitionImprovement(slug: string, base: ImprovementBase, patch: ImprovementPatch, id: string) {
    const { changeDefinition } = await import("./tenant/definition-improvement.ts");
    return changeDefinition(tenant(this), slug, id, { base, patch });
  }
  async canUndoDefinitionApply(slug: string, id: string) {
    const { hasUndo } = await import("./agent/config-undo.ts");
    return hasUndo(this.ctx.storage.sql, id, slug);
  }
  async undoDefinitionApply(slug: string, id: string) {
    const { changeDefinition } = await import("./tenant/definition-improvement.ts");
    return changeDefinition(tenant(this), slug, id);
  }
  async issueGroup(id: string) { return (await import("./tenant/issues.ts")).issueGroup(tenant(this), id); }
  async issueSessions(id: string) { return (await import("./tenant/issues.ts")).issueSessions(tenant(this), id); }
  async observeIssues(rows: Observation[], detail: boolean, change?: Change) {
    return (await import("./tenant/issues.ts")).observeIssues(tenant(this), rows, detail, change);
  }
  async getV3Agent(ref: string) { return (await loadV3()).getV3Agent(tenant(this), ref); }
  async listV3Agents() { return (await loadV3()).listV3Agents(tenant(this)); }
  async renameV3Agent(id: string, name: string) { return (await loadV3()).renameV3Agent(tenant(this), id, name); }
  async saveV3Agent(slug: string, config: AgentUpsertInput, opts: v3.V3AgentOptions) { return (await loadV3()).saveV3Agent(tenant(this), slug, config, opts); }
  async deleteV3Agent(ref: string, withoutCredentials = true) { return (await loadV3()).deleteV3Agent(tenant(this), ref, withoutCredentials); }
  async completeV3Session(id: string, requestHash: string) {
    return (await loadV3()).completeV3Session(tenant(this), id, requestHash);
  }
  async getV3Session(idOrKey: string) { return (await loadV3()).getV3Session(tenant(this), idOrKey); }
  async getSlotHistory(query: import("./tenant/slot-history.ts").SlotHistoryQuery) {
    return (await import("./tenant/slot-history.ts")).slotHistory(tenant(this), query);
  }
  async sessionModelTargets(opts: Parameters<typeof v3.sessionModelTargets>[1]) { return (await loadV3()).sessionModelTargets(tenant(this), opts); }
  async listV3Sessions(opts: v3.V3ListOptions) { return (await loadV3()).listV3Sessions(tenant(this), opts); }
  async v3RunSession(runId: string) { return (await loadV3()).v3RunSession(tenant(this), runId); }
  authorizeAndPrepareSession(params: PrepareAgentParams, opts: v3.V3SessionOptions): Promise<PreparedAgent> {
    return agents.prepareAgentUpsert(tenant(this), params, true, opts);
  }
  upsertDefinition(slug: string, config: AgentUpsertInput): Promise<{ slug: string; config: AgentUpsertInput; updatedAt: number }> { return agents.upsertDefinition(tenant(this), slug, config); }
  createDefinition(slug: string, config: AgentUpsertInput): Promise<{ slug: string; config: AgentUpsertInput; updatedAt: number }> { return agents.createDefinition(tenant(this), slug, config); }
  getDefinition(slug: string, includeBinding = false): ReturnType<typeof agents.getDefinition> { return agents.getDefinition(tenant(this), slug, includeBinding); }
  listDefinitions(): ReturnType<typeof agents.listDefinitions> { return agents.listDefinitions(tenant(this)); }
  deleteDefinition(slug: string): Promise<boolean> { return agents.deleteDefinition(tenant(this), slug); }
  compatPut(namespace: string, id: string, doc: Record<string, unknown>, parent?: string | null, opts?: { ifAbsent?: boolean; createdAt?: number }): Promise<{ createdAt: number; updatedAt: number; written: boolean }> { return compat.compatPut(tenant(this), namespace, id, doc, parent, opts); }
  vaultCredentialCas(namespace: string, id: string, expectedUpdatedAt: number, credential: Record<string, unknown>, parent: string, expectedSealed?: Array<string | null>): Promise<boolean> { return compat.vaultCredentialCas(tenant(this), namespace, id, expectedUpdatedAt, credential, parent, expectedSealed); }
  vaultOAuthToken(req: VaultOAuthTokenRequest): Promise<VaultOAuthTokenResult> { return compat.vaultOAuthToken(tenant(this), req); }
  vaultWagToken(req: VaultWagTokenRequest): Promise<VaultWagTokenResult> { return compat.vaultWagToken(tenant(this), req); }
  async awsRoleSession(tenantId: string, id: string, host: string) {
    const { AwsSessions } = await import("./credentials/aws-role.ts");
    this.awsSessions ??= new AwsSessions();
    return compat.awsRoleSession(tenant(this), this.awsSessions, tenantId, id, host);
  }
  compatGet(namespace: string, id: string): Promise<Record<string, unknown> | null> { return compat.compatGet(tenant(this), namespace, id); }
  compatList(namespace: string, opts?: { parent?: string | null; limit?: number; after?: string; afterId?: string | null; order?: "asc" | "desc" }): Promise<{ docs: Array<Record<string, unknown>>; next: string | null }> { return compat.compatList(tenant(this), namespace, opts); }
  compatDelete(namespace: string, id: string): Promise<boolean> { return compat.compatDelete(tenant(this), namespace, id); }
  nativeCredentialCreate(key: string, record: Record<string, unknown> & { id: string }): Promise<boolean> { return compat.nativeCredentialCreate(tenant(this), key, record); }
  nativeCredentialDelete(key: string, id: string, tombstone: Record<string, unknown>): Promise<boolean> { return compat.nativeCredentialDelete(tenant(this), key, id, tombstone); }
  compatGetMany(namespace: string, ids: string[]): Promise<Array<Record<string, unknown> | null>> { return compat.compatGetMany(tenant(this), namespace, ids); }
  compatBatch(ops: Array<{ namespace: string; id: string; doc?: Record<string, unknown> | null; parent?: string | null }>): Promise<void> { return compat.compatBatch(tenant(this), ops); }
  compatDeleteSkillVersion(params: Parameters<typeof compat.compatDeleteSkillVersion>[1]): ReturnType<typeof compat.compatDeleteSkillVersion> { return compat.compatDeleteSkillVersion(tenant(this), params); }
  compatDeleteByParent(namespace: string, parent: string): Promise<number> { return compat.compatDeleteByParent(tenant(this), namespace, parent); }
  compatAuthorize(params: compat.CompatAuthorizeParams): Promise<compat.CompatAuthorizeResult> { return compat.compatAuthorize(tenant(this), params); }
  upsertSkill(slug: string, input: SkillUpsertInput): Promise<SkillSummary> { return repos.upsertSkill(tenant(this), slug, input); }
  listSkills(opts?: { prefix?: string; tag?: string }): Promise<SkillSummary[]> { return repos.listSkills(tenant(this), opts); }
  getSkill(slug: string): Promise<SkillRecord | null> { return repos.getSkill(tenant(this), slug); }
  deleteSkill(slug: string): Promise<{ deleted: boolean }> { return repos.deleteSkill(tenant(this), slug); }
  resolveSkills(selectors: string[]): Promise<SkillRecord[]> { return repos.resolveSkills(tenant(this), selectors); }
  resolveAgent(idOrKey: string): Promise<AgentIndexEntry | null> { return agents.resolveAgent(tenant(this), idOrKey); }
  authorizeAndPrepareAgent(params: PrepareAgentParams): Promise<PreparedAgent> { return agents.authorizeAndPrepareAgent(tenant(this), params); }
  authorizeAndPrepareNewAgent(params: PrepareAgentParams): Promise<PreparedAgent> { return agents.authorizeAndPrepareNewAgent(tenant(this), params); }
  authorizeAndPrepareRun(params: agents.AuthorizeAndPrepareRunParams & { origin?: AdmissionOrigin }): Promise<agents.AuthorizeAndPrepareRunResult> {
    return agents.authorizeAndPrepareRun(tenant(this), params)
      .catch(error => abuse.rethrowQuota(tenant(this), error, params.origin, params.preacquireRunId, undefined, params.actor));
  }
  upsertAgentIndex(entry: Parameters<typeof agents.upsertAgentIndex>[1]): Promise<void> { return agents.upsertAgentIndex(tenant(this), entry); }
  updateAgentModel(agentId: string, model: string, revision: number, keyScope?: string | null): Promise<void> { return agents.updateAgentModel(tenant(this), agentId, model, revision, keyScope); }
  updateAgentRepo(agentId: string, repoId: string | null, branch: string): Promise<void> { return agents.updateAgentRepo(tenant(this), agentId, repoId, branch); }
  registerSwarm(input: Parameters<typeof swarms.registerSwarm>[1]): ReturnType<typeof swarms.registerSwarm> { return swarms.registerSwarm(tenant(this), input); }
  getSwarmIndex(swarmId: string): ReturnType<typeof swarms.getSwarmIndex> { return swarms.getSwarmIndex(tenant(this), swarmId); }
  findSwarmByIdempotencyKey(key: string): ReturnType<typeof swarms.findSwarmByIdempotencyKey> { return swarms.findSwarmByIdempotencyKey(tenant(this), key); }
  updateSwarmIndex(patch: Parameters<typeof swarms.updateSwarmIndex>[1]): Promise<void> { return swarms.updateSwarmIndex(tenant(this), patch); }
  listSwarms(opts?: Parameters<typeof swarms.listSwarms>[1]): ReturnType<typeof swarms.listSwarms> { return swarms.listSwarms(tenant(this), opts); }
  deleteSwarmIndex(swarmId: string): ReturnType<typeof swarms.deleteSwarmIndex> { return swarms.deleteSwarmIndex(tenant(this), swarmId); }
  /** Running and queued runs' agents and running swarms, for the `cancel_all` kill switch (task-control.ts). */
  listActiveWork(opts?: { afterAgentId?: string }): Promise<taskControl.ActiveWork> { return taskControl.listActiveWork(tenant(this), opts); }
  async markWorkflowAgent(agentId: string, mark?: string): Promise<void> {
    this.ensureSql();
    taskControl.markWorkflowAgent(tenant(this), agentId, mark);
  }
  async workflowsIdle(agentId: string, mark: string): Promise<void> {
    this.ensureSql();
    taskControl.workflowsIdle(tenant(this), agentId, mark);
  }
  async clearWorkflowAgents(agentIds: string[], listedAt: number): Promise<void> { taskControl.clearWorkflowAgents(tenant(this), agentIds, listedAt); }
  /** The sealed task notification secret (lib/task-notify.ts), created on first use. */
  getTaskNotifySecret(): Promise<string> { return taskControl.getTaskNotifySecret(tenant(this)); }
  revealTaskNotifySecret(): Promise<{ secret: string }> { return taskControl.revealTaskNotifySecret(tenant(this)); }
  rotateTaskNotifySecret(): Promise<{ secret: string }> { return taskControl.rotateTaskNotifySecret(tenant(this)); }
  async scanOpsRuns(q: Parameters<typeof import("./tenant/runs-index.ts").scanOpsRuns>[2]) {
    const { scanOpsRuns } = await import("./tenant/runs-index.ts");
    if (runtime.neverInitialized(tenant(this))) return null;
    const { id } = accounts.requireProfile(tenant(this));
    const sql = this.ctx.storage.sql;
    return { ...scanOpsRuns(sql, id, q), admission: q.failures ? null : admission.opsAdmissionCounts(sql, q) };
  }
  async listUsers(query: users.UsersListQuery = {}) {
    const users = await import("./tenant/users.ts");
    accounts.requireProfile(tenant(this));
    return users.listUsers(this.ctx.storage.sql, query);
  }
  async getUser(id: string) {
    const users = await import("./tenant/users.ts");
    accounts.requireProfile(tenant(this));
    return users.getUser(this.ctx.storage.sql, id);
  }
  async linkUserAliases(userId: string, aliases: string[]) {
    const users = await import("./tenant/users.ts");
    accounts.requireProfile(tenant(this));
    return this.ctx.storage.transactionSync(() => users.linkUserAliases(this.ctx.storage.sql, userId, aliases));
  }
  async unlinkUserAlias(userId: string, alias: string) {
    const users = await import("./tenant/users.ts");
    accounts.requireProfile(tenant(this));
    return this.ctx.storage.transactionSync(() => users.unlinkUserAlias(this.ctx.storage.sql, userId, alias));
  }
  async purgeUser(userId: string) {
    const users = await import("./tenant/users.ts");
    accounts.requireProfile(tenant(this));
    return this.ctx.storage.transactionSync(() => users.purgeUser(this.ctx.storage.sql, userId));
  }
  async listGoals(opts?: Parameters<typeof goals.listGoals>[1]) {
    const goals = await import("./tenant/goals.ts");
    accounts.requireProfile(tenant(this));
    return goals.listGoals(this.ctx.storage.sql, opts);
  }
  async getGoal(slug: string) {
    const goals = await import("./tenant/goals.ts");
    accounts.requireProfile(tenant(this));
    return goals.getGoal(this.ctx.storage.sql, slug);
  }
  async upsertGoal(slug: string, raw: unknown) {
    const goals = await import("./tenant/goals.ts");
    accounts.requireProfile(tenant(this));
    return this.ctx.storage.transactionSync(() => goals.upsertGoal(this.ctx.storage.sql, slug, raw));
  }
  async deleteGoal(slug: string) {
    const goals = await import("./tenant/goals.ts");
    accounts.requireProfile(tenant(this));
    return goals.deleteGoal(this.ctx.storage.sql, slug);
  }
  async recordCustomerEvent(input: unknown) {
    const goals = await import("./tenant/goals.ts");
    accounts.requireProfile(tenant(this));
    return goals.recordCustomerEvent(tenant(this), input);
  }
  async listCustomerEvents(query: goals.EventsListQuery = {}) {
    const goals = await import("./tenant/goals.ts");
    accounts.requireProfile(tenant(this));
    return goals.listEvents(this.ctx.storage.sql, query);
  }
  // A user purge removes the indexed run even when the agent still exists.
  async liveRunIds(ids: string[], agentId?: string): Promise<string[]> {
    accounts.requireProfile(tenant(this));
    return this.ctx.storage.sql.exec<{ run_id: string }>(`SELECT run_id FROM runs_index r JOIN agents_index a ON a.id = r.agent_id
      WHERE run_id IN (SELECT value FROM json_each(?1)) AND (?2 IS NULL OR r.agent_id = ?2)`, JSON.stringify(ids), agentId ?? null).toArray().map(r => r.run_id);
  }
  // Keep listing and aggregation off the cold path. Report ingestion imports only the synchronous writer.
  async queryRuns(query: RunsListQuery) {
    accounts.requireProfile(tenant(this));
    const { listRuns } = await import("./tenant/runs-index.ts");
    return listRuns(this.ctx.storage.sql, query);
  }
  async summarizeRuns(query: RunsSummaryQuery) {
    accounts.requireProfile(tenant(this));
    const { summarize } = await import("./tenant/runs-index.ts");
    return summarize(this.ctx.storage.sql, query);
  }
  async v3HandoffReady() { return true; }
  async v3QueryRuns(query: RunsListQuery) {
    accounts.requireProfile(tenant(this));
    return (await import("./tenant/runs-index.ts")).listRuns(this.ctx.storage.sql, query, true);
  }
  async v3SummarizeRuns(query: RunsSummaryQuery) {
    accounts.requireProfile(tenant(this));
    return (await import("./tenant/runs-index.ts")).summarize(this.ctx.storage.sql, query, true);
  }
  async otelExport(action: "get" | "set" | "delete" | "test", agentId?: string, input?: unknown) {
    return (await import("./tenant/otel.ts")).otelExport(tenant(this), action, agentId, input);
  }
  reportRunStates(agentId: string, reports: RunReport[]): Promise<void> { return agents.reportRunStates(tenant(this), agentId, reports); }

  async listAgents(): Promise<AgentListEntry[]>;
  async listAgents(opts: AgentListOptions): Promise<AgentListPage>;
  listAgents(opts?: AgentListOptions): Promise<AgentListEntry[] | AgentListPage> { return agents.listAgents(tenant(this), opts); }
  listAgentsView() { return agents.listAgentsView(tenant(this)); }
  disableAgentChannels(agentId: string): Promise<void> { return agents.disableAgentChannels(tenant(this), agentId); }
  detachAgentHistoryStores(agentId: string): Promise<void> { return agents.detachAgentHistoryStores(tenant(this), agentId); }
  deleteAgentIndex(agentId: string, cleanupInline?: boolean): Promise<void> { return agents.deleteAgentIndex(tenant(this), agentId, cleanupInline); }
  async cleanupEphemeralAgent(agentId: string): Promise<ReturnType<typeof repos.deleteAgentOwnedRepos>> {
    await agents.deleteAgentIndex(tenant(this), agentId);
    return repos.deleteAgentOwnedRepos(tenant(this), agentId);
  }
  createRepo(body?: Parameters<typeof repos.createRepo>[1]): Promise<RepoRecord> { return repos.createRepo(tenant(this), body); }
  createSwarmOwnedRepo(body: Parameters<typeof repos.createSwarmOwnedRepo>[1]): Promise<RepoRecord> { return repos.createSwarmOwnedRepo(tenant(this), body); }

  async listRepos(): Promise<RepoRecord[]>;
  async listRepos(opts: { limit?: number; cursor?: string; prefix?: string }): Promise<{ repos: RepoRecord[]; nextCursor?: string; total: number }>;
  listRepos(opts?: { limit?: number; cursor?: string; prefix?: string }): Promise<RepoRecord[] | { repos: RepoRecord[]; nextCursor?: string; total: number }> { return repos.listRepos(tenant(this), opts); }
  getRepo(repoId: string): Promise<RepoRecord> { return repos.getRepo(tenant(this), repoId); }
  updateRepoCommit(repoId: string, commit: string): Promise<void> { return repos.updateRepoCommit(tenant(this), repoId, commit); }
  deleteAgentOwnedRepos(agentId: string): ReturnType<typeof repos.deleteAgentOwnedRepos> { return repos.deleteAgentOwnedRepos(tenant(this), agentId); }
  deleteSwarmOwnedRepo(swarmId: string, repoId: string): ReturnType<typeof repos.deleteSwarmOwnedRepo> { return repos.deleteSwarmOwnedRepo(tenant(this), swarmId, repoId); }
  deleteSwarmOwnedRepos(swarmId: string): ReturnType<typeof repos.deleteSwarmOwnedRepos> { return repos.deleteSwarmOwnedRepos(tenant(this), swarmId); }
  deleteRepo(repoId: string): Promise<{ deleted: true }> { return repos.deleteRepo(tenant(this), repoId); }
  async verifyRepoToken(tokenHash: string): Promise<VerifiedRepoToken | null> {
    const t = tenant(this);
    if (runtime.neverInitialized(t)) return null;
    const profile = accounts.readProfileOrNull(t);
    if (!profile) return null;
    return (await import("./tenant/repo-tokens.ts")).verifyRepoTokenSync(t, profile, tokenHash, assertNotManuallySuspended);
  }
  async createRepoToken(input: CreateRepoTokenInput): Promise<RepoTokenView> {
    const t = tenant(this);
    accounts.requireProfile(t);
    const created = (await import("./tenant/repo-tokens.ts")).createRepoToken(t, input, ops.recordOpsAuditSync);
    if (typeof this.ctx.storage.setAlarm === "function") {
      await runtime.scheduleJob(t, TENANT_REPO_TOKENS_SWEEP_JOB, created.expiresAt);
    }
    return created;
  }
  async listRepoTokens(repoId: string, opts?: { includeRevoked?: boolean }): Promise<RepoTokenView[]> {
    const t = tenant(this);
    accounts.requireProfile(t);
    return (await import("./tenant/repo-tokens.ts")).listRepoTokens(t, repoId, opts);
  }
  async revokeRepoToken(repoId: string, tokenId: string, actorKeyId?: string | null): Promise<RevokeRepoTokenResult> {
    const t = tenant(this);
    accounts.requireProfile(t);
    return (await import("./tenant/repo-tokens.ts")).revokeRepoToken(t, repoId, tokenId, actorKeyId, ops.recordOpsAuditSync);
  }
  // An older TenantDO would silently create a v2 subscription.
  createVersionedWebhook(input: Parameters<typeof channels.createWebhook>[1]): Promise<WebhookCreateResult> { return this.createWebhook(input); }
  async createWebhook(input: Parameters<typeof channels.createWebhook>[1]): Promise<WebhookCreateResult> { return (await loadChannels()).createWebhook(tenant(this), input); }
  async listWebhooks(): Promise<WebhookView[]> { return (await loadChannels()).listWebhooks(tenant(this)); }
  async updateWebhook(webhookId: string, patch: WebhookPatch): Promise<WebhookView | null> { return (await loadChannels()).updateWebhook(tenant(this), webhookId, patch); }
  async recordWebhookDeliveries(results: WebhookDeliveryResult[]): Promise<void> { return (await loadChannels()).recordWebhookDeliveries(tenant(this), results); }
  // Old outbox consumers must retry instead of sending v2 bodies or acknowledging a skipped v3 delivery.
  async listEnabledWebhookTargets(supports?: "v3"): Promise<WebhookTargetRecord[]> {
    const hooks = await (await loadChannels()).listEnabledWebhookTargets(tenant(this));
    if (!supports && hooks.some(h => h.schemaVersion === "v3")) throw apiError("do_update_pending", "Webhook sender is updating");
    return hooks;
  }
  async getWebhookTarget(webhookId: string, supports?: "v3"): Promise<(WebhookTargetRecord & { enabled: boolean }) | null> {
    const hook = await (await loadChannels()).getWebhookTarget(tenant(this), webhookId);
    if (!supports && hook?.schemaVersion === "v3") throw apiError("do_update_pending", "Webhook sender is updating");
    return hook;
  }
  async deleteWebhook(webhookId: string): Promise<boolean> { return (await loadChannels()).deleteWebhook(tenant(this), webhookId); }
  createCmaWebhookEndpoint(input: Parameters<typeof cmaEndpoints.createCmaWebhookEndpoint>[1]) { return cmaEndpoints.createCmaWebhookEndpoint(tenant(this), input); }
  listCmaWebhookEndpoints(): Promise<cmaWebhooks.CmaWebhookEndpointView[]> { return cmaEndpoints.listCmaWebhookEndpoints(tenant(this)); }
  getCmaWebhookEndpoint(id: string): Promise<cmaWebhooks.CmaWebhookEndpointView | null> { return cmaEndpoints.getCmaWebhookEndpoint(tenant(this), id); }
  updateCmaWebhookEndpoint(id: string, patch: cmaWebhooks.CmaWebhookPatch): Promise<cmaWebhooks.CmaWebhookEndpointView | null> { return cmaEndpoints.updateCmaWebhookEndpoint(tenant(this), id, patch); }
  deleteCmaWebhookEndpoint(id: string): Promise<boolean> { return cmaEndpoints.deleteCmaWebhookEndpoint(tenant(this), id); }
  regenerateCmaWebhookSecret(id: string): Promise<string | null> { return cmaEndpoints.regenerateCmaWebhookSecret(tenant(this), id); }
  getCmaWebhookTarget(id: string): Promise<cmaWebhooks.CmaWebhookTarget | null> { return cmaEndpoints.getCmaWebhookTarget(tenant(this), id); }
  recordCmaWebhookDelivery(result: WebhookDeliveryResult, disableReason?: string): Promise<void> { return cmaEndpoints.recordCmaWebhookDelivery(tenant(this), result, disableReason); }
  emitCmaWebhooks(events: CmaWebhookEvent[]): Promise<number> { return cmaEndpoints.emitCmaWebhooks(tenant(this), events); }
  async emitRepoEvents(events: import("./camelfs/repo-events.ts").SealedRepoEvent[]): Promise<import("./camelfs/repo-events.ts").EmitRepoEventsResult> {
    return (await import("./tenant/repo-events.ts")).emitRepoEvents(tenant(this), events, runtime.neverInitialized, accounts.readProfileOrNull, cmaEndpoints.kickTenantWebhookOutbox);
  }
  enqueueWebhookDelivery(message: Extract<QueueMessagePayload, { kind: "webhook" }>, required: boolean | "server_errors" = "server_errors"): Promise<{ id: string }> { return cmaEndpoints.enqueueWebhookDelivery(tenant(this), message, required); }
  async createRoutedChannel(input: ChannelCreateInput): Promise<ChannelView> { return (await loadChannels()).createRoutedChannel(tenant(this), input); }
  async deleteRoutedChannel(channelId: string): Promise<boolean> { return (await loadChannels()).deleteRoutedChannel(tenant(this), channelId); }
  async createChannel(input: ChannelCreateInput): Promise<ChannelView> { return (await loadChannels()).createChannel(tenant(this), input); }
  async listChannels(): Promise<ChannelView[]> { return (await loadChannels()).listChannels(tenant(this)); }
  async getChannel(channelId: string): Promise<ChannelView | null> { return (await loadChannels()).getChannel(tenant(this), channelId); }
  async getChannelInternal(channelId: string): Promise<ChannelInternalRecord | null> { return (await loadChannels()).getChannelInternal(tenant(this), channelId); }
  async getChannelRuntime(channelId: string): Promise<ChannelRuntimeConfig | null> { return (await loadChannels()).getChannelRuntime(tenant(this), channelId); }
  async updateChannel(channelId: string, patch: Parameters<typeof channels.updateChannel>[2]): ReturnType<typeof channels.updateChannel> { return (await loadChannels()).updateChannel(tenant(this), channelId, patch); }
  async replaceChannelSecret(channelId: string, sealedSecret: string): Promise<{ view: ChannelView; runtime: ChannelRuntimeConfig } | null> { return (await loadChannels()).replaceChannelSecret(tenant(this), channelId, sealedSecret); }
  async setChannelOwner(channelId: string, owner: string | null): Promise<void> { return (await loadChannels()).setChannelOwner(tenant(this), channelId, owner); }
  async setChannelStatus(channelId: string, status: ChannelRuntimeConfig["status"], reason: string | null): Promise<void> { return (await loadChannels()).setChannelStatus(tenant(this), channelId, status, reason); }
  async setChannelAgent(channelId: string, agentId: string | null, definition?: string | null): Promise<{ view: ChannelView; runtime: ChannelRuntimeConfig } | null> { return (await loadChannels()).setChannelAgent(tenant(this), channelId, agentId, definition); }
  async deleteChannel(channelId: string): Promise<boolean> { return (await loadChannels()).deleteChannel(tenant(this), channelId); }
  async claimChannelDelivery(channelId: string, deliveryKey: string): Promise<boolean> { return (await loadChannels()).claimChannelDelivery(tenant(this), channelId, deliveryKey); }
  async releaseChannelDelivery(channelId: string, deliveryKey: string): Promise<void> { return (await loadChannels()).releaseChannelDelivery(tenant(this), channelId, deliveryKey); }
  reserveVoiceCall(input: Parameters<typeof voice.reserveVoiceCall>[1]): ReturnType<typeof voice.reserveVoiceCall> { return voice.reserveVoiceCall(tenant(this), input); }
  updateVoiceCallIndex(input: Parameters<typeof voice.updateVoiceCallIndex>[1]): Promise<void> { return voice.updateVoiceCallIndex(tenant(this), input); }
  listVoiceCallIds(input: { state?: "live" | "ended" | null; limit: number }): Promise<string[]> { return voice.listVoiceCallIds(tenant(this), input); }
  getElevenLabsWebhook(keyHash: string): Promise<{ webhookId: string; sealedSecret: string } | null> { return voice.getElevenLabsWebhook(tenant(this), keyHash); }
  putElevenLabsWebhook(input: Parameters<typeof voice.putElevenLabsWebhook>[1]): ReturnType<typeof voice.putElevenLabsWebhook> { return voice.putElevenLabsWebhook(tenant(this), input); }
  findElevenLabsAgent(input: Parameters<typeof voice.findElevenLabsAgent>[1]): ReturnType<typeof voice.findElevenLabsAgent> { return voice.findElevenLabsAgent(tenant(this), input); }
  putElevenLabsAgent(input: Parameters<typeof voice.putElevenLabsAgent>[1]): ReturnType<typeof voice.putElevenLabsAgent> { return voice.putElevenLabsAgent(tenant(this), input); }
  getElevenLabsAgentById(agentId: string): Promise<{ keyHash: string; sealedToolSecret: string } | null> { return voice.getElevenLabsAgentById(tenant(this), agentId); }
  deleteElevenLabsAgent(agentId: string): Promise<boolean> { return voice.deleteElevenLabsAgent(tenant(this), agentId); }
  listElevenLabsCache(): ReturnType<typeof voice.listElevenLabsCache> { return voice.listElevenLabsCache(tenant(this)); }
  clearElevenLabsCache(filter?: Parameters<typeof voice.clearElevenLabsCache>[1]): ReturnType<typeof voice.clearElevenLabsCache> { return voice.clearElevenLabsCache(tenant(this), filter); }
  upsertElevenLabsConversation(input: Parameters<typeof voice.upsertElevenLabsConversation>[1]): Promise<void> { return voice.upsertElevenLabsConversation(tenant(this), input); }
  findElevenLabsConversation(providerCall: string, liveOnly = false): Promise<{ callId: string; tenantId: string; state: string } | null> { return voice.findElevenLabsConversation(tenant(this), providerCall, liveOnly); }
  listScanLoginAccounts() { return accounts.listScanLoginAccounts(tenant(this)); }
  createScanLoginAccount(tenantId: string) { return accounts.createScanLoginAccount(tenant(this), tenantId); }
  removeScanLoginAccount(): Promise<boolean> { return accounts.removeScanLoginAccount(tenant(this)); }
  storeScanLoginToken(id: string, hash: string): Promise<number | null> { return accounts.storeScanLoginToken(tenant(this), id, hash); }
  revokeScanLoginToken(id: string): Promise<boolean> { return accounts.revokeScanLoginToken(tenant(this), id); }
  redeemScanLoginToken(hash: string, ip: string, requestUrl: string): Promise<string | null> { return accounts.redeemScanLoginToken(tenant(this), hash, ip, requestUrl); }
  hasScanLoginAccountConflict(tenantId: string): Promise<boolean> { return accounts.hasScanLoginAccountConflict(tenant(this), tenantId); }
  claimV1Migration(input: Parameters<typeof accounts.claimV1Migration>[1]): Promise<V1MigrationClaim> { return accounts.claimV1Migration(tenant(this), input); }
  completeV1Migration(input: Parameters<typeof accounts.completeV1Migration>[1]): Promise<boolean> { return accounts.completeV1Migration(tenant(this), input); }
  releaseV1MigrationLease(input: Parameters<typeof accounts.releaseV1MigrationLease>[1]): Promise<void> { return accounts.releaseV1MigrationLease(tenant(this), input); }
  getV1Migration(v1Tenant: string): Promise<(V1MigrationClaim & { matchedBy: string | null; summary: unknown }) | null> { return accounts.getV1Migration(tenant(this), v1Tenant); }
  async registerChannelRoute(channelId: string, tenantId: string): Promise<{ created: boolean }> { return (await loadChannels()).registerChannelRoute(tenant(this), channelId, tenantId); }
  async resolveChannelRoute(channelId: string): Promise<string | null> { return (await loadChannels()).resolveChannelRoute(tenant(this), channelId); }
  async registerChannelEmailRoute(address: string, channelId: string, tenantId: string): Promise<void> { return (await loadChannels()).registerChannelEmailRoute(tenant(this), address, channelId, tenantId); }
  async resolveChannelEmailRoute(address: string): Promise<{ channelId: string; tenantId: string } | null> { return (await loadChannels()).resolveChannelEmailRoute(tenant(this), address); }
  async deleteChannelEmailRoutes(channelId: string, tenantId: string): Promise<number> { return (await loadChannels()).deleteChannelEmailRoutes(tenant(this), channelId, tenantId); }
  async deleteChannelRoute(channelId: string, tenantId?: string): Promise<boolean> { return (await loadChannels()).deleteChannelRoute(tenant(this), channelId, tenantId); }
  consoleIdentityInventory(): Promise<{ githubAliasOnlyAccounts: number }> { return accounts.consoleIdentityInventory(tenant(this)); }
  async lookupAccountEmail(email: string) { return accountEmail.lookupAccountEmail(tenant(this), email); }
  async accountEmailStatus(input: Parameters<typeof accountEmail.accountEmailStatus>[1]) { return accountEmail.accountEmailStatus(tenant(this), input); }
  async issueAccountEmailToken(input: Parameters<typeof accountEmail.issueAccountEmailToken>[1]) { return accountEmail.issueAccountEmailToken(tenant(this), input); }
  async verifyTokenAccount(hash: string) { return accountEmail.verifyTokenAccount(tenant(this), hash); }
  async redeemAccountVerifyToken(hash: string, binding?: accountEmail.VerifyBinding) {
    const result = accountEmail.redeemAccountVerifyToken(tenant(this), hash, binding);
    await this.alarmJobs.rearm();
    return result;
  }
  async checkAccountResetToken(hash: string) { return accountEmail.checkAccountResetToken(tenant(this), hash); }
  async passwordChangeAccount(input: Parameters<typeof accountEmail.passwordChangeAccount>[1]) {
    return accountEmail.passwordChangeAccount(tenant(this), input);
  }
  async changeAccountPassword(input: Parameters<typeof accountEmail.changeAccountPassword>[1]) {
    const result = accountEmail.changeAccountPassword(tenant(this), input);
    if (result.status === "changed") await this.alarmJobs.rearm();
    return result;
  }
  async redeemAccountResetToken(input: Parameters<typeof accountEmail.redeemAccountResetToken>[1]) {
    const result = accountEmail.redeemAccountResetToken(tenant(this), input);
    if (result.status === "reset") await this.alarmJobs.rearm();
    return result;
  }
  async claimWelcomeEmail(accountId: string) { return accountEmail.claimWelcomeEmail(tenant(this), accountId); }
  rotateConsoleSessionKey(tenantId: string, notBefore: number) { return accountSessions.rotateConsoleSessionKey(tenant(this), tenantId, notBefore); }
  finishAccountSessionsEnd(rotation: accountSessions.SessionRotation) { return accountSessions.finishAccountSessionsEnd(tenant(this), rotation); }
  async accountSessionsNotBefore(accountId: string) { return accountSessions.accountSessionsNotBefore(tenant(this), accountId); }
  legacyConsoleAccount(tenantId: string) { return accounts.legacyConsoleAccount(tenant(this), tenantId); }
  consoleOperatorIdentity(accountId: string) { return accounts.consoleOperatorIdentity(tenant(this), accountId); }
  lookupConsoleAccount(input: Parameters<typeof accounts.lookupConsoleAccount>[1]): ReturnType<typeof accounts.lookupConsoleAccount> { return accounts.lookupConsoleAccount(tenant(this), input); }
  saveConsoleAccount(input: Parameters<typeof accounts.saveConsoleAccount>[1]): ReturnType<typeof accounts.saveConsoleAccount> { return accounts.saveConsoleAccount(tenant(this), input); }
  linkConsoleAccountToTenant(input: Parameters<typeof accounts.linkConsoleAccountToTenant>[1]): ReturnType<typeof accounts.linkConsoleAccountToTenant> { return accounts.linkConsoleAccountToTenant(tenant(this), input); }
  registerOpsTenant(input: Parameters<typeof ops.registerOpsTenant>[1]): Promise<OpsRegisteredTenant> { return ops.registerOpsTenant(tenant(this), input); }
  listOpsSearchTenants(start: string, limit: number) { return ops.listOpsSearchTenants(tenant(this), start, limit); }
  listOpsTenants(): Promise<OpsRegisteredTenant[]> { return ops.listOpsTenants(tenant(this)); }
  getOpsRollup(req: { lookbackDays: number; usageSinceDay: string; windows: OpsRollupWindow[] }): Promise<OpsRollupCapture | null> { return ops.getOpsRollup(tenant(this), req); }
  getOpsSnapshot(lookbackDays = 400, opts?: { currentFromMs?: number; currentUntilMs?: number; previousFromMs?: number }): ReturnType<typeof ops.getOpsSnapshot> { return ops.getOpsSnapshot(tenant(this), lookbackDays, opts); }
  updateTenantLimits(input: Parameters<typeof ops.updateTenantLimits>[1]): Promise<TenantProfile> { return ops.updateTenantLimits(tenant(this), input); }
  recordOpsRead(input: Parameters<typeof ops.recordOpsRead>[1]): Promise<{ at: number }> { return ops.recordOpsRead(tenant(this), input); }
  listOpsAudit(limit = 50): Promise<OpsAuditEntry[]> { return ops.listOpsAudit(tenant(this), limit); }
  getFundingHeadroom(options: { operator?: boolean; now?: number } = {}): Promise<FundingHeadroom | null> { return ledger.getFundingHeadroom(tenant(this), options); }
  claimCustomerAttentionAlert(input: Parameters<typeof ledger.claimCustomerAttentionAlert>[1]): Promise<boolean> { return ledger.claimCustomerAttentionAlert(tenant(this), input); }
  getFirstApiRun(): Promise<FirstApiRun | null> { return accounts.getFirstApiRun(tenant(this)); }
  claimNewCustomerAlerts(input: { signup: boolean; now?: number; dryRun?: boolean }): Promise<{ signup: boolean; firstApiRun: FirstApiRun | null }> { return ops.claimNewCustomerAlerts(tenant(this), input); }
  checkFundingAlerts(options: { operator?: boolean; now?: number } = {}): Promise<FundingHeadroom | null> { return ledger.checkFundingAlerts(tenant(this), options); }
  noteFundingBlocked(input: Parameters<typeof ledger.noteFundingBlocked>[1]): Promise<{ alerted: boolean }> { return ledger.noteFundingBlocked(tenant(this), input); }
  async enqueueObsRecords(envelopes: import("./observability/records.ts").ObsOutboxEnvelope[], options?: { now?: number; flushNow?: boolean }): Promise<{ enqueued: number; deduplicated: number; dropped: number }> {
    const res = await obsOutbox.enqueueObsRecords(tenant(this), envelopes, options);
    if (res.enqueued > 0 && !options?.flushNow) {
      this.ctx.waitUntil(obsOutbox.drainObsOutbox(tenant(this)).catch(() => {}));
    }
    return res;
  }
  flushObsOutbox(options?: { now?: number }): Promise<number | null> {
    return obsOutbox.drainObsOutbox(tenant(this), options);
  }
  getObsCoverage(options?: { now?: number }): Promise<ReturnType<typeof obsOutbox.readObsDeliveryCoverage>> {
    return Promise.resolve(obsOutbox.readObsDeliveryCoverage(tenant(this), options));
  }
}
