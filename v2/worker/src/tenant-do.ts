import { DurableObject } from "cloudflare:workers";
import { AutoTopUp, AUTO_TOP_UP_JOB, type AutoTopUpAction, type AutoTopUpAuth } from "./auto-top-up.ts";
import type { RunReport } from "./pi/run-report-outbox.ts";
import type { ChannelRuntimeConfig } from "./channels/types.ts";
import * as cmaWebhooks from "./compat/anthropic/webhook-store.ts";
import type { CmaWebhookEvent } from "./compat/anthropic/webhook-events.ts";
import { TenantAbuseControls, type AbuseIdentity, type AbuseQuotas, type AbuseStatus, type AbuseSuspendResult, type AbuseUnsuspendResult, type AbuseWorkflowRef } from "./abuse-controls.ts";
import type { AbuseVmOutcome, AbuseWorkflowRecord, AbuseWorkflowVm } from "./abuse-workflow-record.ts";
import type { InfraCreditRecord } from "./ops-metadata.ts";
import type { PlatformBilling } from "./starter-credit.ts";
import type { FundingHeadroom } from "./funding-guard.ts";
import { AlarmJobs, type AlarmJob, type AlarmJobOutcome } from "./lib/alarm-jobs.ts";
import type { VaultOAuthTokenRequest, VaultOAuthTokenResult } from "./compat/vault-oauth.ts";
import type { SkillRecord, SkillSummary, SkillUpsertInput } from "./skills.ts";
import type { AccountSettingsPatch, AgentUpsertInput, AuthContext, Env, DeclaredModelSpec, ProviderApiStyle, ProviderCredentials } from "./types.ts";
import type { AgentIndexEntry, AgentListEntry, AgentListOptions, AgentListPage, ApiKeyView, BillingMode, ChannelAdapterRecord, ChannelCreateInput, ChannelInternalRecord, ChannelRow, ChannelView, FirstApiRun, OpsAuditEntry, OpsRegisteredTenant, OpsRollupCapture, OpsRollupWindow, OpsWindowStats, PrepareAgentParams, PreparedAgent, RepoRecord, SealedProviderRow, TenantAlarmJobId, TenantOpsSnapshot, TenantProfile, V1MigrationClaim, V1MigrationNotice, V1MigrationNoticeEntry, VerifiedApiKey, WebhookDeliveryResult, WebhookPatch, WebhookTargetRecord, WebhookTargetRow, WebhookView, WebhookViewRow } from "./tenant/shared.ts";
import type { Tenant } from "./tenant/context.ts";
import * as abuse from "./tenant/abuse.ts";
import * as accounts from "./tenant/accounts.ts";
import * as agents from "./tenant/agents.ts";
import * as channels from "./tenant/channels.ts";
import * as cmaEndpoints from "./tenant/cma-webhooks.ts";
import * as compat from "./tenant/compat.ts";
import * as keys from "./tenant/keys.ts";
import * as ledger from "./tenant/ledger.ts";
import * as ops from "./tenant/ops.ts";
import * as repos from "./tenant/repos.ts";
import * as runtime from "./tenant/runtime.ts";
import * as voice from "./tenant/voice.ts";

export { getTenantStub } from "./tenant-rpc.ts";
export { type TenantProfile, type BillingMode, type OpsAuditEntry, type ApiKeyView, type AgentIndexEntry, type RepoRecord, type WebhookView, type WebhookDelivery, type WebhookDeliveryResult, type WebhookPatch, type WebhookTargetRecord, type ChannelView, type ChannelInternalRecord, type ChannelCreateInput, type ChannelAdapterRecord, type V1MigrationClaim, type V1MigrationNoticeEntry, type V1MigrationNotice, CONSOLE_ACCOUNTS_DO_NAME, type FirstApiRun, type OpsRegisteredTenant, type TenantOpsSnapshot, type OpsWindowStats, type OpsRollupWindow, type OpsRollupCapture, platformCreditReserve, assertByokInfraFunds, isScanLoginTenantId, TENANT_ABUSE_JOB, TENANT_PENDING_COSTS_JOB, TENANT_COMPAT_TIMERS_JOB, TENANT_ALARM_JOBS, type TenantAlarmJobId } from "./tenant/shared.ts";
export { OPS_ROLLUP_VERSION } from "./tenant/ops.ts";
export type { ReleaseSlotReportOpts, ReleaseSlotResult } from "./tenant/agents.ts";
export { PENDING_COST_UNRESOLVED_ATTEMPTS } from "./tenant/ledger.ts";
export { legacyGithubMissingEmail } from "./tenant/accounts.ts";

function tenant(self: TenantDO): Tenant {
  return self as unknown as Tenant;
}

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
  changeAutoTopUp(auth: AutoTopUpAuth, action: AutoTopUpAction, body: unknown, requestUrl: string) { return ledger.changeAutoTopUp(tenant(this), auth, action, body, requestUrl); }
  disputeAutoTopUp() { return ledger.disputeAutoTopUp(tenant(this)); }
  unlockAutoTopUp(actor: string, reason: string, attemptId: string | undefined, revision: number) { return ledger.unlockAutoTopUp(tenant(this), actor, reason, attemptId, revision); }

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
  private ensureSql(): void { return runtime.ensureSql(tenant(this)); }
  private ensureAgentKeyFolded(hasColumn: boolean): void { return runtime.ensureAgentKeyFolded(tenant(this), hasColumn); }
  private ensureOpsAggregates(): void { return ops.ensureOpsAggregates(tenant(this)); }
  private backfillOpsAggregates(): void { return ops.backfillOpsAggregates(tenant(this)); }
  private pruneUsageLedger(now: number): void { return ledger.pruneUsageLedger(tenant(this), now); }
  private neverInitialized(): boolean { return runtime.neverInitialized(tenant(this)); }
  private readProfileOrNull(): TenantProfile | null { return accounts.readProfileOrNull(tenant(this)); }
  private requireProfile(): TenantProfile { return accounts.requireProfile(tenant(this)); }
  private recordFirstApiKeyRun(credential: "agent_token" | VerifiedApiKey): void { return accounts.recordFirstApiKeyRun(tenant(this), credential); }
  private pruneExpiredLeases(now = Date.now()): void { return agents.pruneExpiredLeases(tenant(this), now); }
  private countBusyAgents(now = Date.now()): number { return agents.countBusyAgents(tenant(this), now); }
  initTenant(input: {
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
  }): Promise<TenantProfile> { return accounts.initTenant(tenant(this), input); }
  private readStarterCredit() { return ledger.readStarterCredit(tenant(this)); }
  getMonthSpendUsd(now = Date.now()): number { return ledger.getMonthSpendUsd(tenant(this), now); }
  private starterOnly(profile: TenantProfile, starterCreditUsd: number) { return ledger.starterOnly(tenant(this), profile, starterCreditUsd); }
  private starterModelSettings(profile: TenantProfile, workerDefault = this.env.DEFAULT_MODEL) { return ledger.starterModelSettings(tenant(this), profile, workerDefault); }
  getSettings() { return accounts.getSettings(tenant(this)); }
  patchSettings(patch: AccountSettingsPatch) { return accounts.patchSettings(tenant(this), patch); }
  updateSettings(patch: { defaultModel?: string | null }) { return accounts.updateSettings(tenant(this), patch); }
  getMe(): Promise<{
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
  }> { return accounts.getMe(tenant(this)); }
  getProfile(): Promise<(TenantProfile & PlatformBilling & {
    defaultModel: string;
    effectiveDefaultModel?: string;
    starterCreditModel: string;
    accountDefaultModel?: string | null;
    platformDefaultModel?: string;
  }) | null> { return accounts.getProfile(tenant(this)); }
  private abuseControls(): TenantAbuseControls { return abuse.abuseControls(tenant(this)); }
  private ensureAbuseIdentity(): Promise<TenantAbuseControls> { return abuse.ensureAbuseIdentity(tenant(this)); }
  private scheduleAbuseStorageMaintenance(controls:TenantAbuseControls): Promise<void> { return abuse.scheduleAbuseStorageMaintenance(tenant(this), controls); }
  private abuseStorageMaintenanceAt(controls:TenantAbuseControls): number|null { return abuse.abuseStorageMaintenanceAt(tenant(this), controls); }
  private scheduleJob(id:TenantAlarmJobId, at:number): Promise<void> { return runtime.scheduleJob(tenant(this), id, at); }
  protected makeAlarmJobsDue(): Promise<void> { return runtime.makeAlarmJobsDue(tenant(this)); }
  mockModelsAllowed(): Promise<boolean> { return abuse.mockModelsAllowed(tenant(this)); }
  getAbuseRegistration(tenantId:string): Promise<AbuseIdentity|null|undefined> { return abuse.getAbuseRegistration(tenant(this), tenantId); }
  inventoryAbuseStorage(): Promise<{done:boolean;phase:string;objects:number;bytes:number;skipped:number;status:AbuseStatus}> { return abuse.inventoryAbuseStorage(tenant(this)); }
  private inventoryAbuseStorageStep(): Promise<{done:boolean;phase:string;objects:number;bytes:number;skipped:number;status:AbuseStatus}> { return abuse.inventoryAbuseStorageStep(tenant(this)); }
  configureAbuseIdentity(input: AbuseIdentity): Promise<void> { return abuse.configureAbuseIdentity(tenant(this), input); }
  getAbuseStatus(): Promise<AbuseStatus> { return abuse.getAbuseStatus(tenant(this)); }
  markAbuseOperator(kind:"operator"|"operator_made", operator?:string): Promise<AbuseStatus> { return abuse.markAbuseOperator(tenant(this), kind, operator); }
  assertAbuseAdmission(): Promise<void> { return abuse.assertAbuseAdmission(tenant(this)); }
  assertAccountAccess(): Promise<void> { return abuse.assertAccountAccess(tenant(this)); }
  admitAbuseRun(id: string): Promise<void> { return abuse.admitAbuseRun(tenant(this), id); }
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
  recordAbuseStorageSize(key:string, bytes:number): Promise<void> { return abuse.recordAbuseStorageSize(tenant(this), key, bytes); }
  resetAbuseUsage(reason?:string, operator?:string): Promise<AbuseStatus> { return abuse.resetAbuseUsage(tenant(this), reason, operator); }
  admitAbuseVm(id: string, lineage: string): Promise<{ vmTimeCounted: boolean }> { return abuse.admitAbuseVm(tenant(this), id, lineage); }
  /** Nothing: a just-used agent calls it while it stays resident, so its tenant's object stays resident too. */
  async keepAlive(): Promise<void> {}
  finishAbuseVm(id: string, account = true): Promise<void> { return abuse.finishAbuseVm(tenant(this), id, account); }
  sampleAbuseVm(id:string, egressBytes?:number): Promise<AbuseStatus> { return abuse.sampleAbuseVm(tenant(this), id, egressBytes); }
  suspendAbuse(reason:string, operator?:string): Promise<AbuseSuspendResult> { return abuse.suspendAbuse(tenant(this), reason, operator); }
  unsuspendAbuse(reason?:string, operator?:string): Promise<AbuseUnsuspendResult> { return abuse.unsuspendAbuse(tenant(this), reason, operator); }
  abuseWorkflowSupport(): Promise<{version:number}> { return abuse.abuseWorkflowSupport(tenant(this)); }
  private ensureAbuseWorkflowTable(): SqlStorage { return abuse.ensureAbuseWorkflowTable(tenant(this)); }
  private abuseWorkflowRef(instanceId:string, kind:"stop"|"unsuspend", status:AbuseWorkflowRef["status"]): AbuseWorkflowRef { return abuse.abuseWorkflowRef(tenant(this), instanceId, kind, status); }
  private runningAbuseRecovery(): {instance_id:string}|null { return abuse.runningAbuseRecovery(tenant(this)); }
  private latestAbuseEventId(...kinds:string[]): string|null { return abuse.latestAbuseEventId(tenant(this), ...kinds); }
  private startAbuseStop(eventId:string, vms:AbuseWorkflowVm[]): Promise<AbuseWorkflowRef|null> { return abuse.startAbuseStop(tenant(this), eventId, vms); }
  abuseWorkflowVmStopped(vmId:string): Promise<void> { return abuse.abuseWorkflowVmStopped(tenant(this), vmId); }
  abuseWorkflowVmResumed(vmId:string): Promise<void> { return abuse.abuseWorkflowVmResumed(tenant(this), vmId); }
  abuseWorkflowVmNeedsRecovery(vmId:string, reason:string): Promise<void> { return abuse.abuseWorkflowVmNeedsRecovery(tenant(this), vmId, reason); }
  abuseWorkflowFinished(instanceId:string, outcomes:AbuseVmOutcome[]): Promise<void> { return abuse.abuseWorkflowFinished(tenant(this), instanceId, outcomes); }
  listOpenAbuseWorkflows(kind?:"stop"|"unsuspend"): Promise<string[]> { return abuse.listOpenAbuseWorkflows(tenant(this), kind); }
  getAbuseWorkflow(instanceId:string): Promise<AbuseWorkflowRecord|null> { return abuse.getAbuseWorkflow(tenant(this), instanceId); }
  private deliverAbuseAlerts(): Promise<boolean> { return abuse.deliverAbuseAlerts(tenant(this)); }
  forceRetireAbuseVm(vmId:string, reason:string, operator?:string): Promise<AbuseStatus> { return abuse.forceRetireAbuseVm(tenant(this), vmId, reason, operator); }
  raiseAbuseQuota(input:Partial<AbuseQuotas>, operator?:string): Promise<AbuseStatus> { return abuse.raiseAbuseQuota(tenant(this), input, operator); }
  override alarm(): Promise<void> { return runtime.alarm(tenant(this)); }
  private runAlarmJob(job:AlarmJob): Promise<AlarmJobOutcome> { return runtime.runAlarmJob(tenant(this), job); }
  compatTimerFeatures(): Promise<{ version: number }> { return compat.compatTimerFeatures(tenant(this)); }
  compatTimerSet(namespace: string, id: string, dueAt: number | null): Promise<void> { return compat.compatTimerSet(tenant(this), namespace, id, dueAt); }
  compatTimerGet(namespace: string, id: string): Promise<number | null> { return compat.compatTimerGet(tenant(this), namespace, id); }
  private nextCompatTimerAt(): number | null { return compat.nextCompatTimerAt(tenant(this)); }
  private adoptLegacyAutomationSchedules(): void { return compat.adoptLegacyAutomationSchedules(tenant(this)); }
  private fireCompatTimers(): Promise<number | null> { return compat.fireCompatTimers(tenant(this)); }
  private ensurePendingCostTable(): void { return ledger.ensurePendingCostTable(tenant(this)); }
  owePendingCost(input: {
    refId: string;
    model: string;
    generationId: string | null;
    note?: string;
    agentId?: string;
    actor?: string;
  }): Promise<{ queued: true }> { return ledger.owePendingCost(tenant(this), input); }
  assertModelCostResolved(model: string): Promise<void> { return ledger.assertModelCostResolved(tenant(this), model); }
  private alertUnresolvedCost(refId: string, model: string, reason: string): void { return ledger.alertUnresolvedCost(tenant(this), refId, model, reason); }
  private resolvePendingCosts(): Promise<number | null> { return ledger.resolvePendingCosts(tenant(this)); }
  private pendingCostRetryBaseMs(): number { return ledger.pendingCostRetryBaseMs(tenant(this)); }
  listPendingCosts(): Promise<Array<{
    refId: string; model: string; generationId: string | null; createdAt: number; attempts: number; unresolvedAt: number | null;
  }>> { return ledger.listPendingCosts(tenant(this)); }
  operatorResolvePendingCost(input: {
    refId: string;
    action: "settle" | "clear";
    costUsd?: number;
    reason: string;
    operator: string;
  }): Promise<{ refId: string; action: "settle" | "clear"; costUsd: number | null }> { return ledger.operatorResolvePendingCost(tenant(this), input); }
  private abuseAlarm(): Promise<number|null> { return abuse.abuseAlarm(tenant(this)); }
  private activeApiKeySync(column: "key_hash" | "id", value: string) { return keys.activeApiKeySync(tenant(this), column, value); }
  private verifyApiKeySync(profile: TenantProfile, keyHash: string): VerifiedApiKey | null { return keys.verifyApiKeySync(tenant(this), profile, keyHash); }
  verifyApiKey(keyHash: string): Promise<{ tenantId: string; keyId: string; scopes: string[] } | null> { return keys.verifyApiKey(tenant(this), keyHash); }
  private verifyAgentTokenSync(profile: TenantProfile, agentId: string, tokenHash: string): { tenantId: string; agentId: string } | null { return keys.verifyAgentTokenSync(tenant(this), profile, agentId, tokenHash); }
  verifyAgentToken(agentId: string, tokenHash: string): Promise<{ tenantId: string; agentId: string } | null> { return keys.verifyAgentToken(tenant(this), agentId, tokenHash); }
  private insertApiKey(input: {
    id: string;
    name: string;
    prefix: string;
    keyHash: string;
    scopes: string[];
  }): ApiKeyView { return keys.insertApiKey(tenant(this), input); }
  createApiKey(input: Parameters<TenantDO["insertApiKey"]>[0]): Promise<ApiKeyView> { return keys.createApiKey(tenant(this), input); }
  ensureConsoleSessionKey(tenantId: string, name: string, credits: { initialStarterCreditUsd?: number; initialInfraCreditUsd?: number }): Promise<string> { return keys.ensureConsoleSessionKey(tenant(this), tenantId, name, credits); }
  listApiKeys(): Promise<ApiKeyView[]> { return keys.listApiKeys(tenant(this)); }
  deleteApiKey(keyId: string): Promise<boolean> { return keys.deleteApiKey(tenant(this), keyId); }
  setProviderSecret(provider: string, apiKey: string, baseUrl?: string | null, modelAliases?: Record<string, string>, options?: {
      scope?: string | null;
      headers?: Record<string, string> | null;
      apiStyle?: ProviderApiStyle | null;
      models?: Record<string, DeclaredModelSpec>;
    }): Promise<{
    provider: string;
    scope?: string;
    baseUrl: string | null;
    apiStyle?: ProviderApiStyle | null;
    modelAliases?: Record<string, string>;
    updated: true;
  }> { return keys.setProviderSecret(tenant(this), provider, apiKey, baseUrl, modelAliases, options); }
  getProviderSecret(provider: string, scope?: string | null): Promise<ProviderCredentials | null> { return keys.getProviderSecret(tenant(this), provider, scope); }
  private openProviderCredentials(row: SealedProviderRow): Promise<ProviderCredentials> { return keys.openProviderCredentials(tenant(this), row); }
  listProviders(scope?: string | null): Promise<
    Array<{
      provider: string;
      baseUrl: string | null;
      apiStyle: ProviderApiStyle | null;
      modelAliases?: Record<string, string>;
      models?: Record<string, DeclaredModelSpec>;
      updatedAt: number;
    }>
  > { return keys.listProviders(tenant(this), scope); }
  deleteProvider(provider: string, scope?: string | null): Promise<void> { return keys.deleteProvider(tenant(this), provider, scope); }
  deleteKeyScope(scope: string): Promise<void> { return keys.deleteKeyScope(tenant(this), scope); }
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
  } { return ledger.billingSummarySync(tenant(this)); }
  getBillingSummary() { return ledger.getBillingSummary(tenant(this)); }
  getBillingPage(input: { limit: number; cursor?: string }) { return ledger.getBillingPage(tenant(this), input); }
  private selfServeCap(profile: TenantProfile) { return ledger.selfServeCap(tenant(this), profile); }
  getBillingControls() { return ledger.getBillingControls(tenant(this)); }
  applyBillingPatch(body: unknown, keyId: string) { return ledger.applyBillingPatch(tenant(this), body, keyId); }
  getUsageDays(days = 30) { return ledger.getUsageDays(tenant(this), days); }
  getUsageByAgent(days: number, limit: number) { return ledger.getUsageByAgent(tenant(this), days, limit); }
  getAgentUsageDays(idOrKey: string, days: number) { return ledger.getAgentUsageDays(tenant(this), idOrKey, days); }
  prepareStripeCheckout(input: { requestId: string; live: boolean; creditMicros: number; billingUrl: string }): Promise<{ orderId: string; billingUrl: string }> { return ledger.prepareStripeCheckout(tenant(this), input); }
  reverseStripeCredit(input: { paymentIntent: string; refId: string; creditMicros: number; totalCents: number; amountCents: number; automatic?: boolean }): Promise<{ balanceUsd: number }> { return ledger.reverseStripeCredit(tenant(this), input); }
  addCredits(input: {
    amountUsd: number;
    refId: string;
    autoTopUpCustomer?: string | null;
    note?: string;
    kind?: "topup" | "grant";
    /** An operator's adjustment: recorded in ops_audit with the balance before and after. */
    audit?: { actor: string; reason?: string | null };
  }): Promise<{ balanceUsd: number }> { return ledger.addCredits(tenant(this), input); }
  private addCreditsSync(input: Parameters<TenantDO["addCredits"]>[0]) { return ledger.addCreditsSync(tenant(this), input); }
  correctUsageCharge(input: {
    originalRefId: string;
    refId: string;
    amountUsd: number;
    model: string;
    agentId?: string;
    note?: string;
  }): Promise<{ creditedUsd: number; balanceUsd: number }> { return ledger.correctUsageCharge(tenant(this), input); }
  applyV1MigrationCredits(input: { v1Tenant: string; paidUsd: number; grantUsd: number; grantCapUsd: number }): Promise<{
    paidUsd: number;
    grantUsd: number;
    grantSkipped: "v2_starter_credit" | "cap_reached" | null;
    balanceUsd: number;
  }> { return ledger.applyV1MigrationCredits(tenant(this), input); }
  recordV1MigrationNotice(entry: V1MigrationNoticeEntry): Promise<void> { return accounts.recordV1MigrationNotice(tenant(this), entry); }
  getV1MigrationNotice(): Promise<V1MigrationNotice | null> { return accounts.getV1MigrationNotice(tenant(this)); }
  dismissV1MigrationNotice(): Promise<boolean> { return accounts.dismissV1MigrationNotice(tenant(this)); }
  private readInfraCreditSync(): InfraCreditRecord | null { return ledger.readInfraCreditSync(tenant(this)); }
  private infraCreditRemainingSync(): number { return ledger.infraCreditRemainingSync(tenant(this)); }
  private applyInfraCreditGrantSync(amountUsd: number, refId: string, note: string | null, now: number): boolean { return ledger.applyInfraCreditGrantSync(tenant(this), amountUsd, refId, note, now); }
  private ensureInfraCreditImported(tenantId: string): Promise<void> { return ledger.ensureInfraCreditImported(tenant(this), tenantId); }
  getInfraCredit(): Promise<InfraCreditRecord | null> { return ledger.getInfraCredit(tenant(this)); }
  grantInfraCredit(input: {
    amountUsd: number;
    refId: string;
    note?: string | null;
    audit?: { actor: string; reason?: string | null };
  }): Promise<InfraCreditRecord> { return ledger.grantInfraCredit(tenant(this), input); }
  settleUsage(input: {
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
  }): Promise<{ settled: true; infraCoveredUsd?: number }> { return ledger.settleUsage(tenant(this), input); }
  private acquireSlotSync(profile: TenantProfile | null, runId: string, agentId: string, ttlMs = 600_000): { acquired: true; balanceUsd: number; active: number; limit: number } { return agents.acquireSlotSync(tenant(this), profile, runId, agentId, ttlMs); }
  acquireSlot(runId: string, agentId: string, ttlMs = 600_000, prefetchDefaultFor?: { keyScope: string | null }): Promise<{
    acquired: true; balanceUsd: number; active: number; limit: number; defaultModel?: string;
    prefetchedProvider?: { model: string; keyScope: string | null; credentials: ProviderCredentials | null };
  }> { return agents.acquireSlot(tenant(this), runId, agentId, ttlMs, prefetchDefaultFor); }
  renewSlot(runId: string, agentId: string, ttlMs = 600_000): Promise<{ expiresAt: number }> { return agents.renewSlot(tenant(this), runId, agentId, ttlMs); }
  releaseSlot(runId: string, reportOpts?: agents.ReleaseSlotReportOpts): Promise<agents.ReleaseSlotResult> {
    return agents.releaseSlot(tenant(this), runId, reportOpts);
  }
  acquireBrowserSessionLease(agentId: string, sessionId: string, ttlMs: number): Promise<{ ok: boolean; open: number; limit: number }> { return agents.acquireBrowserSessionLease(tenant(this), agentId, sessionId, ttlMs); }
  releaseBrowserSessionLease(agentId: string, sessionId: string): Promise<void> { return agents.releaseBrowserSessionLease(tenant(this), agentId, sessionId); }
  openBrowserSessions(): Promise<{ open: number; limit: number }> { return agents.openBrowserSessions(tenant(this)); }
  private openBrowserSessionCount(): number { return agents.openBrowserSessionCount(tenant(this)); }
  claimTextRun(key: string): Promise<void> { return agents.claimTextRun(tenant(this), key); }
  checkRateLimit(bucketKey = "api", cost = 1): Promise<void> { return agents.checkRateLimit(tenant(this), bucketKey, cost); }
  private normalizeDefinitionConfig(config: AgentUpsertInput): AgentUpsertInput { return agents.normalizeDefinitionConfig(tenant(this), config); }
  upsertDefinition(slug: string, config: AgentUpsertInput): Promise<{ slug: string; config: AgentUpsertInput; updatedAt: number }> { return agents.upsertDefinition(tenant(this), slug, config); }
  private definitionForRpc(row: { slug: string; config_json: string; updated_at: number }): Promise<AgentUpsertInput> { return agents.definitionForRpc(tenant(this), row); }
  createDefinition(slug: string, config: AgentUpsertInput): Promise<{ slug: string; config: AgentUpsertInput; updatedAt: number }> { return agents.createDefinition(tenant(this), slug, config); }
  getDefinition(slug: string): Promise<{
    slug: string;
    config: AgentUpsertInput;
    createdAt: number;
    updatedAt: number;
  } | null> { return agents.getDefinition(tenant(this), slug); }
  listDefinitions(): Promise<
    Array<{ slug: string; config: AgentUpsertInput; createdAt: number; updatedAt: number }>
  > { return agents.listDefinitions(tenant(this)); }
  deleteDefinition(slug: string): Promise<boolean> { return agents.deleteDefinition(tenant(this), slug); }
  compatPut(namespace: string, id: string, doc: Record<string, unknown>, parent?: string | null, opts?: { ifAbsent?: boolean; createdAt?: number }): Promise<{ createdAt: number; updatedAt: number; written: boolean }> { return compat.compatPut(tenant(this), namespace, id, doc, parent, opts); }
  private compatPutSync(namespace: string, id: string, doc: Record<string, unknown>, parent?: string | null, opts?: { ifAbsent?: boolean; createdAt?: number }): { createdAt: number; updatedAt: number; written: boolean } { return compat.compatPutSync(tenant(this), namespace, id, doc, parent, opts); }
  vaultCredentialCas(namespace: string, id: string, expectedUpdatedAt: number, credential: Record<string, unknown>, parent: string): Promise<boolean> { return compat.vaultCredentialCas(tenant(this), namespace, id, expectedUpdatedAt, credential, parent); }
  private vaultCredentialCasSync(namespace: string, id: string, expectedUpdatedAt: number, credential: Record<string, unknown>, parent: string | null): boolean { return compat.vaultCredentialCasSync(tenant(this), namespace, id, expectedUpdatedAt, credential, parent); }
  vaultOAuthSupport(): Promise<{ version: number }> { return compat.vaultOAuthSupport(tenant(this)); }
  vaultOAuthToken(req: VaultOAuthTokenRequest): Promise<VaultOAuthTokenResult> { return compat.vaultOAuthToken(tenant(this), req); }
  compatGet(namespace: string, id: string): Promise<Record<string, unknown> | null> { return compat.compatGet(tenant(this), namespace, id); }
  compatList(namespace: string, opts?: { parent?: string | null; limit?: number; after?: string; afterId?: string | null; order?: "asc" | "desc" }): Promise<{ docs: Array<Record<string, unknown>>; next: string | null }> { return compat.compatList(tenant(this), namespace, opts); }
  compatDelete(namespace: string, id: string): Promise<boolean> { return compat.compatDelete(tenant(this), namespace, id); }
  compatGetMany(namespace: string, ids: string[]): Promise<Array<Record<string, unknown> | null>> { return compat.compatGetMany(tenant(this), namespace, ids); }
  compatBatch(ops: Array<{ namespace: string; id: string; doc?: Record<string, unknown> | null; parent?: string | null }>): Promise<void> { return compat.compatBatch(tenant(this), ops); }
  compatDeleteSkillVersion(params: {
    skillNamespace: string;
    versionNamespace: string;
    skillId: string;
    versionId: string;
    now: string;
  }): Promise<
    | { status: "deleted"; version: Record<string, unknown>; skill: Record<string, unknown> }
    | { status: "not_found" }
    | { status: "last_version" }
  > { return compat.compatDeleteSkillVersion(tenant(this), params); }
  compatDeleteByParent(namespace: string, parent: string): Promise<number> { return compat.compatDeleteByParent(tenant(this), namespace, parent); }
  compatAuthorize(params: {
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
  }> { return compat.compatAuthorize(tenant(this), params); }
  upsertSkill(slug: string, input: SkillUpsertInput): Promise<SkillSummary> { return repos.upsertSkill(tenant(this), slug, input); }
  listSkills(opts?: { prefix?: string; tag?: string }): Promise<SkillSummary[]> { return repos.listSkills(tenant(this), opts); }
  getSkill(slug: string): Promise<SkillRecord | null> { return repos.getSkill(tenant(this), slug); }
  deleteSkill(slug: string): Promise<{ deleted: boolean }> { return repos.deleteSkill(tenant(this), slug); }
  resolveSkills(selectors: string[]): Promise<SkillRecord[]> { return repos.resolveSkills(tenant(this), selectors); }
  private findSealedProviderRow(candidates: string[], scope?: string | null): SealedProviderRow | null { return keys.findSealedProviderRow(tenant(this), candidates, scope); }
  private resolveAgentSync(profile: TenantProfile, idOrKey: string): AgentIndexEntry | null { return agents.resolveAgentSync(tenant(this), profile, idOrKey); }
  resolveAgent(idOrKey: string): Promise<AgentIndexEntry | null> { return agents.resolveAgent(tenant(this), idOrKey); }
  authorizeAndPrepareAgent(params: PrepareAgentParams): Promise<PreparedAgent> { return agents.authorizeAndPrepareAgent(tenant(this), params); }
  authorizeAndPrepareNewAgent(params: PrepareAgentParams): Promise<PreparedAgent> { return agents.authorizeAndPrepareNewAgent(tenant(this), params); }
  private prepareAgentUpsert(params: PrepareAgentParams, createOnly: boolean): Promise<PreparedAgent> { return agents.prepareAgentUpsert(tenant(this), params, createOnly); }
  authorizeAndPrepareRun(params: {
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
  }> { return agents.authorizeAndPrepareRun(tenant(this), params); }
  private prefetchProvider(model: string, keyScope: string | null) { return agents.prefetchProvider(tenant(this), model, keyScope); }
  upsertAgentIndex(entry: {
    id: string;
    key: string;
    tokenHash: string;
    sealedToken: string;
    model: string;
    keyScope?: string | null;
    repoId: string | null;
    branch: string;
    definitionSlug: string | null;
  }): Promise<void> { return agents.upsertAgentIndex(tenant(this), entry); }
  updateAgentModel(agentId: string, model: string, revision: number, keyScope?: string | null): Promise<void> { return agents.updateAgentModel(tenant(this), agentId, model, revision, keyScope); }
  updateAgentRepo(agentId: string, repoId: string | null, branch: string): Promise<void> { return agents.updateAgentRepo(tenant(this), agentId, repoId, branch); }
  reportRunStates(agentId: string, reports: RunReport[]): Promise<void> { return agents.reportRunStates(tenant(this), agentId, reports); }

  async listAgents(): Promise<AgentListEntry[]>;
  async listAgents(opts: AgentListOptions): Promise<AgentListPage>;
  listAgents(opts?: AgentListOptions): Promise<AgentListEntry[] | AgentListPage> { return agents.listAgents(tenant(this), opts); }
  listAgentsView() { return agents.listAgentsView(tenant(this)); }
  private readAgentStatusCounts(): { total: number; needsInput: number; latestFailed: number } { return ops.readAgentStatusCounts(tenant(this)); }
  private readAgentFailures24h() { return ops.readAgentFailures24h(tenant(this)); }
  disableAgentChannels(agentId: string): Promise<void> { return agents.disableAgentChannels(tenant(this), agentId); }
  private disableAgentChannelsSync(agentId: string): void { return agents.disableAgentChannelsSync(tenant(this), agentId); }
  deleteAgentIndex(agentId: string): Promise<void> { return agents.deleteAgentIndex(tenant(this), agentId); }
  createRepo(body?: {
    repoId?: string;
    name?: string;
    existingLineage?: string;
    defaultRef?: string;
    commit?: string;
    /** Also points this agent at the new repo (what `updateAgentRepo` does), in the same call; `branch` defaults to the repo's. */
    forAgent?: { agentId: string; branch?: string };
  }): Promise<RepoRecord & { agentIndexed?: true }> { return repos.createRepo(tenant(this), body); }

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
  listRepos(opts?: {
    limit?: number;
    cursor?: string;
    prefix?: string;
  }): Promise<RepoRecord[] | { repos: RepoRecord[]; nextCursor?: string; total: number }> { return repos.listRepos(tenant(this), opts); }
  getRepo(repoId: string): Promise<RepoRecord> { return repos.getRepo(tenant(this), repoId); }
  updateRepoCommit(repoId: string, commit: string): Promise<void> { return repos.updateRepoCommit(tenant(this), repoId, commit); }
  deleteAgentOwnedRepos(agentId: string): Promise<{
    v: 1;
    deleted: string[];
    kept: Array<{ repoId: string; reason: string }>;
  }> { return repos.deleteAgentOwnedRepos(tenant(this), agentId); }
  deleteRepo(repoId: string): Promise<{ deleted: true }> { return repos.deleteRepo(tenant(this), repoId); }
  createWebhook(input: {
    url: string;
    events?: unknown;
    secret?: string;
  }): Promise<WebhookView & { secret: string }> { return channels.createWebhook(tenant(this), input); }
  private webhookView(r: WebhookViewRow): WebhookView { return channels.webhookView(tenant(this), r); }
  listWebhooks(): Promise<WebhookView[]> { return channels.listWebhooks(tenant(this)); }
  updateWebhook(webhookId: string, patch: WebhookPatch): Promise<WebhookView | null> { return channels.updateWebhook(tenant(this), webhookId, patch); }
  recordWebhookDeliveries(results: WebhookDeliveryResult[]): Promise<void> { return channels.recordWebhookDeliveries(tenant(this), results); }
  private webhookTarget(r: WebhookTargetRow, events: string[]): WebhookTargetRecord { return channels.webhookTarget(tenant(this), r, events); }
  listEnabledWebhookTargets(): Promise<WebhookTargetRecord[]> { return channels.listEnabledWebhookTargets(tenant(this)); }
  getWebhookTarget(webhookId: string): Promise<(WebhookTargetRecord & { enabled: boolean }) | null> { return channels.getWebhookTarget(tenant(this), webhookId); }
  deleteWebhook(webhookId: string): Promise<boolean> { return channels.deleteWebhook(tenant(this), webhookId); }
  createCmaWebhookEndpoint(input: { url: string; name?: string; description?: string; enabledEvents: string[] }) { return cmaEndpoints.createCmaWebhookEndpoint(tenant(this), input); }
  listCmaWebhookEndpoints(): Promise<cmaWebhooks.CmaWebhookEndpointView[]> { return cmaEndpoints.listCmaWebhookEndpoints(tenant(this)); }
  getCmaWebhookEndpoint(id: string): Promise<cmaWebhooks.CmaWebhookEndpointView | null> { return cmaEndpoints.getCmaWebhookEndpoint(tenant(this), id); }
  updateCmaWebhookEndpoint(id: string, patch: cmaWebhooks.CmaWebhookPatch): Promise<cmaWebhooks.CmaWebhookEndpointView | null> { return cmaEndpoints.updateCmaWebhookEndpoint(tenant(this), id, patch); }
  deleteCmaWebhookEndpoint(id: string): Promise<boolean> { return cmaEndpoints.deleteCmaWebhookEndpoint(tenant(this), id); }
  regenerateCmaWebhookSecret(id: string): Promise<string | null> { return cmaEndpoints.regenerateCmaWebhookSecret(tenant(this), id); }
  getCmaWebhookTarget(id: string): Promise<cmaWebhooks.CmaWebhookTarget | null> { return cmaEndpoints.getCmaWebhookTarget(tenant(this), id); }
  recordCmaWebhookDelivery(result: WebhookDeliveryResult, disableReason?: string): Promise<void> { return cmaEndpoints.recordCmaWebhookDelivery(tenant(this), result, disableReason); }
  emitCmaWebhooks(events: CmaWebhookEvent[]): Promise<number> { return cmaEndpoints.emitCmaWebhooks(tenant(this), events); }
  private serializeChannelMutation<T>(operation: () => Promise<T>): Promise<T> { return channels.serializeChannelMutation<T>(tenant(this), operation); }
  createRoutedChannel(input: ChannelCreateInput): Promise<ChannelView> { return channels.createRoutedChannel(tenant(this), input); }
  deleteRoutedChannel(channelId: string): Promise<boolean> { return channels.deleteRoutedChannel(tenant(this), channelId); }
  createChannel(input: ChannelCreateInput): Promise<ChannelView> { return channels.createChannel(tenant(this), input); }
  private readChannelRow(channelId: string): ChannelRow | null { return channels.readChannelRow(tenant(this), channelId); }
  private readSealedChannelRow(channelId: string, tenantId: string): Promise<ChannelRow | null> { return channels.readSealedChannelRow(tenant(this), channelId, tenantId); }
  listChannels(): Promise<ChannelView[]> { return channels.listChannels(tenant(this)); }
  getChannel(channelId: string): Promise<ChannelView | null> { return channels.getChannel(tenant(this), channelId); }
  getChannelInternal(channelId: string): Promise<ChannelInternalRecord | null> { return channels.getChannelInternal(tenant(this), channelId); }
  getChannelRuntime(channelId: string): Promise<ChannelRuntimeConfig | null> { return channels.getChannelRuntime(tenant(this), channelId); }
  updateChannel(channelId: string, patch: {
    name?: string;
    definition?: string | null;
    agentConfig?: AgentUpsertInput;
    adapterRecord?: ChannelAdapterRecord;
  }): Promise<{ view: ChannelView; runtime: ChannelRuntimeConfig } | null> { return channels.updateChannel(tenant(this), channelId, patch); }
  replaceChannelSecret(channelId: string, sealedSecret: string): Promise<{ view: ChannelView; runtime: ChannelRuntimeConfig } | null> { return channels.replaceChannelSecret(tenant(this), channelId, sealedSecret); }
  setChannelOwner(channelId: string, owner: string | null): Promise<void> { return channels.setChannelOwner(tenant(this), channelId, owner); }
  setChannelStatus(channelId: string, status: ChannelRuntimeConfig["status"], reason: string | null): Promise<void> { return channels.setChannelStatus(tenant(this), channelId, status, reason); }
  channelAgentsSupported(): Promise<true> { return channels.channelAgentsSupported(tenant(this)); }
  setChannelAgent(channelId: string, agentId: string | null, definition?: string | null): Promise<{ view: ChannelView; runtime: ChannelRuntimeConfig } | null> { return channels.setChannelAgent(tenant(this), channelId, agentId, definition); }
  deleteChannel(channelId: string): Promise<boolean> { return channels.deleteChannel(tenant(this), channelId); }
  claimChannelDelivery(channelId: string, deliveryKey: string): Promise<boolean> { return channels.claimChannelDelivery(tenant(this), channelId, deliveryKey); }
  releaseChannelDelivery(channelId: string, deliveryKey: string): Promise<void> { return channels.releaseChannelDelivery(tenant(this), channelId, deliveryKey); }
  private ensureVoiceTables(): void { return voice.ensureVoiceTables(tenant(this)); }
  reserveVoiceCall(input: {
    id: string;
    agentId: string;
    provider: string;
    limit: number;
  }): Promise<{ ok: true } | { ok: false; liveCount: number }> { return voice.reserveVoiceCall(tenant(this), input); }
  updateVoiceCallIndex(input: {
    id: string;
    state: string;
    providerCall?: string | null;
  }): Promise<void> { return voice.updateVoiceCallIndex(tenant(this), input); }
  listVoiceCallIds(input: { state?: "live" | "ended" | null; limit: number }): Promise<string[]> { return voice.listVoiceCallIds(tenant(this), input); }
  getElevenLabsWebhook(keyHash: string): Promise<{ webhookId: string; sealedSecret: string } | null> { return voice.getElevenLabsWebhook(tenant(this), keyHash); }
  putElevenLabsWebhook(input: {
    keyHash: string;
    webhookId: string;
    sealedSecret: string;
  }): Promise<{ webhookId: string; sealedSecret: string }> { return voice.putElevenLabsWebhook(tenant(this), input); }
  findElevenLabsAgent(input: {
    keyHash: string;
    model: string;
    personaHash: string;
  }): Promise<{ agentId: string; sealedToolSecret: string } | null> { return voice.findElevenLabsAgent(tenant(this), input); }
  putElevenLabsAgent(input: {
    keyHash: string;
    model: string;
    personaHash: string;
    agentId: string;
    sealedToolSecret: string;
  }): Promise<{ agentId: string; sealedToolSecret: string }> { return voice.putElevenLabsAgent(tenant(this), input); }
  getElevenLabsAgentById(agentId: string): Promise<{ keyHash: string; sealedToolSecret: string } | null> { return voice.getElevenLabsAgentById(tenant(this), agentId); }
  deleteElevenLabsAgent(agentId: string): Promise<boolean> { return voice.deleteElevenLabsAgent(tenant(this), agentId); }
  listElevenLabsCache(): Promise<{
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
  }> { return voice.listElevenLabsCache(tenant(this)); }
  clearElevenLabsCache(filter?: {
    agentId?: string;
    model?: string;
    includeWebhooks?: boolean;
  }): Promise<{ deletedAgents: number; deletedWebhooks: number }> { return voice.clearElevenLabsCache(tenant(this), filter); }
  upsertElevenLabsConversation(input: {
    providerCall: string;
    callId: string;
    tenantId: string;
    state: string;
  }): Promise<void> { return voice.upsertElevenLabsConversation(tenant(this), input); }
  findElevenLabsConversation(providerCall: string, liveOnly = false): Promise<{ callId: string; tenantId: string; state: string } | null> { return voice.findElevenLabsConversation(tenant(this), providerCall, liveOnly); }
  private ensureScanLoginTables(): void { return accounts.ensureScanLoginTables(tenant(this)); }
  private scanLoginAccountStatus(): string | undefined { return accounts.scanLoginAccountStatus(tenant(this)); }
  private readScanLoginAccount() { return accounts.readScanLoginAccount(tenant(this)); }
  listScanLoginAccounts() { return accounts.listScanLoginAccounts(tenant(this)); }
  createScanLoginAccount(tenantId: string) { return accounts.createScanLoginAccount(tenant(this), tenantId); }
  removeScanLoginAccount(): Promise<boolean> { return accounts.removeScanLoginAccount(tenant(this)); }
  storeScanLoginToken(id: string, hash: string): Promise<number | null> { return accounts.storeScanLoginToken(tenant(this), id, hash); }
  revokeScanLoginToken(id: string): Promise<boolean> { return accounts.revokeScanLoginToken(tenant(this), id); }
  redeemScanLoginToken(hash: string, ip: string, requestUrl: string): Promise<string | null> { return accounts.redeemScanLoginToken(tenant(this), hash, ip, requestUrl); }
  hasScanLoginAccountConflict(tenantId: string): Promise<boolean> { return accounts.hasScanLoginAccountConflict(tenant(this), tenantId); }
  private ensureConsoleAccountTables(): void { return accounts.ensureConsoleAccountTables(tenant(this)); }
  claimV1Migration(input: {
    v1Tenant: string;
    v2Tenant: string;
    matchedBy: string;
    disposition: "migrate" | "excluded" | "premigrated";
    premigratedTo?: string | null;
    leaseMs?: number;
  }): Promise<V1MigrationClaim> { return accounts.claimV1Migration(tenant(this), input); }
  completeV1Migration(input: { v1Tenant: string; v2Tenant: string; summary: unknown }): Promise<boolean> { return accounts.completeV1Migration(tenant(this), input); }
  releaseV1MigrationLease(input: { v1Tenant: string; v2Tenant: string }): Promise<void> { return accounts.releaseV1MigrationLease(tenant(this), input); }
  getV1Migration(v1Tenant: string): Promise<(V1MigrationClaim & { matchedBy: string | null; summary: unknown }) | null> { return accounts.getV1Migration(tenant(this), v1Tenant); }
  listV1Migrations(): Promise<Array<Omit<V1MigrationClaim, "apply"> & { matchedBy: string | null }>> { return accounts.listV1Migrations(tenant(this)); }
  registerChannelRoute(channelId: string, tenantId: string): Promise<{ created: boolean }> { return channels.registerChannelRoute(tenant(this), channelId, tenantId); }
  resolveChannelRoute(channelId: string): Promise<string | null> { return channels.resolveChannelRoute(tenant(this), channelId); }
  registerChannelEmailRoute(address: string, channelId: string, tenantId: string): Promise<void> { return channels.registerChannelEmailRoute(tenant(this), address, channelId, tenantId); }
  resolveChannelEmailRoute(address: string): Promise<{ channelId: string; tenantId: string } | null> { return channels.resolveChannelEmailRoute(tenant(this), address); }
  deleteChannelEmailRoutes(channelId: string, tenantId: string): Promise<number> { return channels.deleteChannelEmailRoutes(tenant(this), channelId, tenantId); }
  deleteChannelRoute(channelId: string, tenantId?: string): Promise<boolean> { return channels.deleteChannelRoute(tenant(this), channelId, tenantId); }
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
  } | null { return accounts.readConsoleAccountById(tenant(this), accountId); }
  private consoleOAuthKey(keys: string[]): string | undefined { return accounts.consoleOAuthKey(tenant(this), keys); }
  private saveConsoleIdentityProof(keys: string[], accountId: string, emails: string[] | undefined): void { return accounts.saveConsoleIdentityProof(tenant(this), keys, accountId, emails); }
  private assertConsoleOAuthLink(account: NonNullable<ReturnType<TenantDO["readConsoleAccountById"]>>, keys: string[]): void { return accounts.assertConsoleOAuthLink(tenant(this), account, keys); }
  private saveConsoleIdentity(key: string, accountId: string, now: number): void { return accounts.saveConsoleIdentity(tenant(this), key, accountId, now); }
  private findConsoleAccountByIdentityKeys(keys: string[], verifiedEmails: string[] = []): ReturnType<TenantDO["readConsoleAccountById"]> { return accounts.findConsoleAccountByIdentityKeys(tenant(this), keys, verifiedEmails); }
  consoleIdentityInventory(): Promise<{ githubAliasOnlyAccounts: number }> { return accounts.consoleIdentityInventory(tenant(this)); }
  lookupConsoleAccount(input: {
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
  } | null> { return accounts.lookupConsoleAccount(tenant(this), input); }
  saveConsoleAccount(input: {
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
  }> { return accounts.saveConsoleAccount(tenant(this), input); }
  linkConsoleAccountToTenant(input: {
    tenantId: string;
    identityKeys: string[];
    email?: string | null;
    login?: string | null;
    name?: string | null;
    sealedConsoleKey?: string | null;
  }): Promise<{ id: string; tenantId: string; linkedKeys: string[] }> { return accounts.linkConsoleAccountToTenant(tenant(this), input); }
  registerOpsTenant(input: {
    tenantId: string;
    name?: string | null;
    kind?: "self_serve" | "operator_made" | "operator";
    signIn?: "github" | "google" | "email" | null;
    email?: string | null;
    login?: string | null;
    signupSource?: { ref?: string; referrer?: string } | null;
    createdAt?: number;
  }): Promise<OpsRegisteredTenant> { return ops.registerOpsTenant(tenant(this), input); }
  listOpsTenants(): Promise<OpsRegisteredTenant[]> { return ops.listOpsTenants(tenant(this)); }
  opsRollupSupport(): Promise<{ version: number }> { return ops.opsRollupSupport(tenant(this)); }
  getOpsRollup(req: { lookbackDays: number; usageSinceDay: string; windows: OpsRollupWindow[] }): Promise<OpsRollupCapture | null> { return ops.getOpsRollup(tenant(this), req); }
  getOpsSnapshot(lookbackDays = 400, opts?: { currentFromMs?: number; currentUntilMs?: number; previousFromMs?: number }): Promise<TenantOpsSnapshot | null> { return ops.getOpsSnapshot(tenant(this), lookbackDays, opts); }
  private opsWindowStats(currentFromMs: number, currentUntilMs: number, previousFromMs: number): OpsWindowStats { return ops.opsWindowStats(tenant(this), currentFromMs, currentUntilMs, previousFromMs); }
  updateTenantLimits(input: {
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
  }): Promise<TenantProfile> { return ops.updateTenantLimits(tenant(this), input); }
  private recordOpsAuditSync(rows: Array<{ action: string; field: string; oldValue: unknown; newValue: unknown }>, actor: string, reason: string | null, at = Date.now()): void { return ops.recordOpsAuditSync(tenant(this), rows, actor, reason, at); }
  recordOpsRead(input: { action: string; field: string; detail: string; actor: string; reason: string }): Promise<{ at: number }> { return ops.recordOpsRead(tenant(this), input); }
  listOpsAudit(limit = 50): Promise<OpsAuditEntry[]> { return ops.listOpsAudit(tenant(this), limit); }
  private isOperatorTenantSync(profile: TenantProfile, operatorHint = false): boolean { return ledger.isOperatorTenantSync(tenant(this), profile, operatorHint); }
  private fundingHeadroomSync(operatorHint = false, now = Date.now()): FundingHeadroom { return ledger.fundingHeadroomSync(tenant(this), operatorHint, now); }
  getFundingHeadroom(options: { operator?: boolean; now?: number } = {}): Promise<FundingHeadroom | null> { return ledger.getFundingHeadroom(tenant(this), options); }
  private claimFundingAlertSync(key: string, now: number, intervalMs: number): boolean { return ledger.claimFundingAlertSync(tenant(this), key, now, intervalMs); }
  claimCustomerAttentionAlert(input: { fingerprint: string; now?: number; intervalMs: number }): Promise<boolean> { return ledger.claimCustomerAttentionAlert(tenant(this), input); }
  getFirstApiRun(): Promise<FirstApiRun | null> { return accounts.getFirstApiRun(tenant(this)); }
  private firstApiRunSync(): FirstApiRun | null { return accounts.firstApiRunSync(tenant(this)); }
  claimNewCustomerAlerts(input: { signup: boolean; now?: number; dryRun?: boolean }): Promise<{ signup: boolean; firstApiRun: FirstApiRun | null }> { return ops.claimNewCustomerAlerts(tenant(this), input); }
  checkFundingAlerts(options: { operator?: boolean; now?: number } = {}): Promise<FundingHeadroom | null> { return ledger.checkFundingAlerts(tenant(this), options); }
  noteFundingBlocked(input: { tenantId: string; code: string; message: string; model?: string; billing: "platform" | "byok"; surface: string }): Promise<{ alerted: boolean }> { return ledger.noteFundingBlocked(tenant(this), input); }
}
