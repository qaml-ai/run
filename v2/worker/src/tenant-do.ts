import { DurableObject } from "cloudflare:workers";
import type { AutoTopUp, AutoTopUpAuth } from "./auto-top-up.ts";
import { AlarmJobs } from "./lib/alarm-jobs.ts";
import type { Env } from "./types.ts";
import { TenantState, runTenantRpc, runTenantRpcSync, ensureSql, makeAlarmJobsDue, alarm, type TenantArgs } from "./tenant/runtime.ts";
import * as accounts from "./tenant/accounts.ts";
import * as ledger from "./tenant/ledger.ts";
import * as abuse from "./tenant/abuse.ts";
import * as keys from "./tenant/keys.ts";
import * as agents from "./tenant/agents.ts";
import * as compat from "./tenant/compat.ts";
import * as repos from "./tenant/repos.ts";
import * as channels from "./tenant/channels.ts";
import * as voice from "./tenant/voice.ts";
import * as ops from "./tenant/ops.ts";
import * as cmaWebhooks from "./tenant/cma-webhooks.ts";
import type { AgentListEntry, AgentListOptions, AgentListPage } from "./tenant/agents.ts";
import type { RepoRecord } from "./tenant/repos.ts";

export { getTenantStub } from "./tenant-rpc.ts";
export { type TenantProfile, type BillingMode, type OpsAuditEntry, type FirstApiRun } from "./tenant/accounts.ts";
export { type ApiKeyView } from "./tenant/keys.ts";
export { type AgentIndexEntry } from "./tenant/agents.ts";
export { type RepoRecord } from "./tenant/repos.ts";
export { type WebhookView, type WebhookDelivery, type WebhookDeliveryResult, type WebhookTargetRecord, type WebhookPatch } from "./tenant/channels.ts";
export { type ChannelView, type ChannelInternalRecord, type ChannelCreateInput, type ChannelAdapterRecord } from "./tenant/channels.ts";
export { type V1MigrationClaim, type V1MigrationNoticeEntry, type V1MigrationNotice, CONSOLE_ACCOUNTS_DO_NAME, legacyGithubMissingEmail, isScanLoginTenantId } from "./tenant/accounts.ts";
export { type OpsRegisteredTenant, type TenantOpsSnapshot, type OpsWindowStats, OPS_ROLLUP_VERSION, type OpsRollupWindow, type OpsRollupCapture } from "./tenant/ops.ts";
export { PENDING_COST_UNRESOLVED_ATTEMPTS } from "./tenant/ledger.ts";
export { platformCreditReserve, assertByokInfraFunds } from "./tenant/ledger.ts";
export { TENANT_ABUSE_JOB, TENANT_PENDING_COSTS_JOB, TENANT_COMPAT_TIMERS_JOB, TENANT_ALARM_JOBS, type TenantAlarmJobId } from "./tenant/runtime.ts";

export class TenantDO extends DurableObject<Env> {
  protected readonly alarmJobs = new AlarmJobs(this.ctx.storage);
  readonly #tenant = new TenantState(this.ctx, this.env, this.alarmJobs, this, (auth) => this.canEnableCharges(auth));

  private get autoTopUp() { return this.#tenant.autoTopUp; }

  protected canEnableCharges(_auth: AutoTopUpAuth): boolean {
    // No caller may enable charges until the founder decides who can.
    return false;
  }

  // Kept for subclasses that replay a migration or drive one alarm job.
  private set schemaReady(ready: boolean) { this.#tenant.schemaReady = ready; }
  private get schemaReady() { return this.#tenant.schemaReady; }
  private ensureSql(): void { ensureSql(this.#tenant); }
  private fireCompatTimers(): Promise<number | null> { return compat.fireCompatTimers(this.#tenant); }
  private recordFirstApiKeyRun(...args: TenantArgs<typeof accounts.recordFirstApiKeyRun>): void {
    accounts.recordFirstApiKeyRun(this.#tenant, ...args);
  }

  #call<Args extends unknown[], A>(handler: (tenant: TenantState, ...args: Args) => Promise<A>, ...args: Args): Promise<A> {
    return runTenantRpc(() => handler(this.#tenant, ...args));
  }

  // Tenant profile and settings
  initTenant(...args: TenantArgs<typeof accounts.initTenant>) { return this.#call(accounts.initTenant, ...args); }
  getSettings() { return this.#call(accounts.getSettings); }
  patchSettings(...args: TenantArgs<typeof accounts.patchSettings>) { return this.#call(accounts.patchSettings, ...args); }
  updateSettings(...args: TenantArgs<typeof accounts.updateSettings>) { return this.#call(accounts.updateSettings, ...args); }
  getFirstApiRun() { return this.#call(accounts.getFirstApiRun); }
  getMe() { return this.#call(accounts.getMe); }
  getProfile() { return this.#call(accounts.getProfile); }

  // Ledger, credits and usage
  getMonthSpendUsd(...args: TenantArgs<typeof ledger.getMonthSpendUsd>) {
    return runTenantRpcSync(() => ledger.getMonthSpendUsd(this.#tenant, ...args));
  }
  changeAutoTopUp(...args: Parameters<AutoTopUp["change"]>) {
    return runTenantRpc(async () => this.#tenant.autoTopUp.change(...args));
  }
  disputeAutoTopUp() {
    return runTenantRpc(async () => this.#tenant.autoTopUp.dispute());
  }
  unlockAutoTopUp(...args: TenantArgs<typeof ledger.unlockAutoTopUp>) { return this.#call(ledger.unlockAutoTopUp, ...args); }
  getBillingSummary() { return this.#call(ledger.getBillingSummary); }
  getBillingPage(...args: TenantArgs<typeof ledger.getBillingPage>) { return this.#call(ledger.getBillingPage, ...args); }
  getBillingControls() { return this.#call(ledger.getBillingControls); }
  applyBillingPatch(...args: TenantArgs<typeof ledger.applyBillingPatch>) { return this.#call(ledger.applyBillingPatch, ...args); }
  getUsageDays(...args: TenantArgs<typeof ledger.getUsageDays>) { return this.#call(ledger.getUsageDays, ...args); }
  getUsageByAgent(...args: TenantArgs<typeof ledger.getUsageByAgent>) { return this.#call(ledger.getUsageByAgent, ...args); }
  getAgentUsageDays(...args: TenantArgs<typeof ledger.getAgentUsageDays>) { return this.#call(ledger.getAgentUsageDays, ...args); }
  prepareStripeCheckout(...args: TenantArgs<typeof ledger.prepareStripeCheckout>) { return this.#call(ledger.prepareStripeCheckout, ...args); }
  reverseStripeCredit(...args: TenantArgs<typeof ledger.reverseStripeCredit>) { return this.#call(ledger.reverseStripeCredit, ...args); }
  addCredits(...args: TenantArgs<typeof ledger.addCredits>) { return this.#call(ledger.addCredits, ...args); }
  correctUsageCharge(...args: TenantArgs<typeof ledger.correctUsageCharge>) { return this.#call(ledger.correctUsageCharge, ...args); }
  applyV1MigrationCredits(...args: TenantArgs<typeof ledger.applyV1MigrationCredits>) { return this.#call(ledger.applyV1MigrationCredits, ...args); }
  getInfraCredit() { return this.#call(ledger.getInfraCredit); }
  grantInfraCredit(...args: TenantArgs<typeof ledger.grantInfraCredit>) { return this.#call(ledger.grantInfraCredit, ...args); }
  settleUsage(...args: TenantArgs<typeof ledger.settleUsage>) { return this.#call(ledger.settleUsage, ...args); }

  protected makeAlarmJobsDue() { return this.#call(makeAlarmJobsDue); }
  override alarm() { return this.#call(alarm); }

  // Abuse controls and workflows
  mockModelsAllowed() { return this.#call(abuse.mockModelsAllowed); }
  getAbuseRegistration(...args: TenantArgs<typeof abuse.getAbuseRegistration>) { return this.#call(abuse.getAbuseRegistration, ...args); }
  inventoryAbuseStorage() { return this.#call(abuse.inventoryAbuseStorage); }
  configureAbuseIdentity(...args: TenantArgs<typeof abuse.configureAbuseIdentity>) { return this.#call(abuse.configureAbuseIdentity, ...args); }
  getAbuseStatus() { return this.#call(abuse.getAbuseStatus); }
  markAbuseOperator(...args: TenantArgs<typeof abuse.markAbuseOperator>) { return this.#call(abuse.markAbuseOperator, ...args); }
  assertAbuseAdmission() { return this.#call(abuse.assertAbuseAdmission); }
  assertAccountAccess() { return this.#call(abuse.assertAccountAccess); }
  admitAbuseRun(...args: TenantArgs<typeof abuse.admitAbuseRun>) { return this.#call(abuse.admitAbuseRun, ...args); }
  admitAbuseStorage(...args: TenantArgs<typeof abuse.admitAbuseStorage>) { return this.#call(abuse.admitAbuseStorage, ...args); }
  preserveAbuseStorage(...args: TenantArgs<typeof abuse.preserveAbuseStorage>) { return this.#call(abuse.preserveAbuseStorage, ...args); }
  beginAbuseStorageWrite(...args: TenantArgs<typeof abuse.beginAbuseStorageWrite>) { return this.#call(abuse.beginAbuseStorageWrite, ...args); }
  beginAbuseStorageWrites(...args: TenantArgs<typeof abuse.beginAbuseStorageWrites>) { return this.#call(abuse.beginAbuseStorageWrites, ...args); }
  finishAbuseStorageWrites(...args: TenantArgs<typeof abuse.finishAbuseStorageWrites>) { return this.#call(abuse.finishAbuseStorageWrites, ...args); }
  cancelAbuseStorageWrites(...args: TenantArgs<typeof abuse.cancelAbuseStorageWrites>) { return this.#call(abuse.cancelAbuseStorageWrites, ...args); }
  beginAbuseStorageDelete(...args: TenantArgs<typeof abuse.beginAbuseStorageDelete>) { return this.#call(abuse.beginAbuseStorageDelete, ...args); }
  getAbuseStorageReconciliation(...args: TenantArgs<typeof abuse.getAbuseStorageReconciliation>) { return this.#call(abuse.getAbuseStorageReconciliation, ...args); }
  reconcileAbuseStorage(...args: TenantArgs<typeof abuse.reconcileAbuseStorage>) { return this.#call(abuse.reconcileAbuseStorage, ...args); }
  finishAbuseStorageWrite(...args: TenantArgs<typeof abuse.finishAbuseStorageWrite>) { return this.#call(abuse.finishAbuseStorageWrite, ...args); }
  cancelAbuseStorageWrite(...args: TenantArgs<typeof abuse.cancelAbuseStorageWrite>) { return this.#call(abuse.cancelAbuseStorageWrite, ...args); }
  failAbuseStorageWrite(...args: TenantArgs<typeof abuse.failAbuseStorageWrite>) { return this.#call(abuse.failAbuseStorageWrite, ...args); }
  recordAbuseStorageSize(...args: TenantArgs<typeof abuse.recordAbuseStorageSize>) { return this.#call(abuse.recordAbuseStorageSize, ...args); }
  resetAbuseUsage(...args: TenantArgs<typeof abuse.resetAbuseUsage>) { return this.#call(abuse.resetAbuseUsage, ...args); }
  admitAbuseVm(...args: TenantArgs<typeof abuse.admitAbuseVm>) { return this.#call(abuse.admitAbuseVm, ...args); }
  finishAbuseVm(...args: TenantArgs<typeof abuse.finishAbuseVm>) { return this.#call(abuse.finishAbuseVm, ...args); }
  sampleAbuseVm(...args: TenantArgs<typeof abuse.sampleAbuseVm>) { return this.#call(abuse.sampleAbuseVm, ...args); }
  suspendAbuse(...args: TenantArgs<typeof abuse.suspendAbuse>) { return this.#call(abuse.suspendAbuse, ...args); }
  unsuspendAbuse(...args: TenantArgs<typeof abuse.unsuspendAbuse>) { return this.#call(abuse.unsuspendAbuse, ...args); }
  abuseWorkflowSupport() { return this.#call(abuse.abuseWorkflowSupport); }
  abuseWorkflowVmStopped(...args: TenantArgs<typeof abuse.abuseWorkflowVmStopped>) { return this.#call(abuse.abuseWorkflowVmStopped, ...args); }
  abuseWorkflowVmResumed(...args: TenantArgs<typeof abuse.abuseWorkflowVmResumed>) { return this.#call(abuse.abuseWorkflowVmResumed, ...args); }
  abuseWorkflowVmNeedsRecovery(...args: TenantArgs<typeof abuse.abuseWorkflowVmNeedsRecovery>) { return this.#call(abuse.abuseWorkflowVmNeedsRecovery, ...args); }
  abuseWorkflowFinished(...args: TenantArgs<typeof abuse.abuseWorkflowFinished>) { return this.#call(abuse.abuseWorkflowFinished, ...args); }
  listOpenAbuseWorkflows(...args: TenantArgs<typeof abuse.listOpenAbuseWorkflows>) { return this.#call(abuse.listOpenAbuseWorkflows, ...args); }
  getAbuseWorkflow(...args: TenantArgs<typeof abuse.getAbuseWorkflow>) { return this.#call(abuse.getAbuseWorkflow, ...args); }
  forceRetireAbuseVm(...args: TenantArgs<typeof abuse.forceRetireAbuseVm>) { return this.#call(abuse.forceRetireAbuseVm, ...args); }
  raiseAbuseQuota(...args: TenantArgs<typeof abuse.raiseAbuseQuota>) { return this.#call(abuse.raiseAbuseQuota, ...args); }

  // Compatibility timers
  compatTimerFeatures() { return this.#call(compat.compatTimerFeatures); }
  compatTimerSet(...args: TenantArgs<typeof compat.compatTimerSet>) { return this.#call(compat.compatTimerSet, ...args); }
  compatTimerGet(...args: TenantArgs<typeof compat.compatTimerGet>) { return this.#call(compat.compatTimerGet, ...args); }

  // Deferred provider charges
  owePendingCost(...args: TenantArgs<typeof ledger.owePendingCost>) { return this.#call(ledger.owePendingCost, ...args); }
  assertModelCostResolved(...args: TenantArgs<typeof ledger.assertModelCostResolved>) { return this.#call(ledger.assertModelCostResolved, ...args); }
  listPendingCosts() { return this.#call(ledger.listPendingCosts); }
  operatorResolvePendingCost(...args: TenantArgs<typeof ledger.operatorResolvePendingCost>) { return this.#call(ledger.operatorResolvePendingCost, ...args); }

  // API keys and tokens
  verifyApiKey(...args: TenantArgs<typeof keys.verifyApiKey>) { return this.#call(keys.verifyApiKey, ...args); }
  verifyAgentToken(...args: TenantArgs<typeof keys.verifyAgentToken>) { return this.#call(keys.verifyAgentToken, ...args); }
  createApiKey(...args: TenantArgs<typeof keys.createApiKey>) { return this.#call(keys.createApiKey, ...args); }
  ensureConsoleSessionKey(...args: TenantArgs<typeof keys.ensureConsoleSessionKey>) { return this.#call(keys.ensureConsoleSessionKey, ...args); }
  listApiKeys() { return this.#call(keys.listApiKeys); }
  deleteApiKey(...args: TenantArgs<typeof keys.deleteApiKey>) { return this.#call(keys.deleteApiKey, ...args); }

  // Provider credentials and scopes
  setProviderSecret(...args: TenantArgs<typeof keys.setProviderSecret>) { return this.#call(keys.setProviderSecret, ...args); }
  getProviderSecret(...args: TenantArgs<typeof keys.getProviderSecret>) { return this.#call(keys.getProviderSecret, ...args); }
  listProviders(...args: TenantArgs<typeof keys.listProviders>) { return this.#call(keys.listProviders, ...args); }
  deleteProvider(...args: TenantArgs<typeof keys.deleteProvider>) { return this.#call(keys.deleteProvider, ...args); }
  deleteKeyScope(...args: TenantArgs<typeof keys.deleteKeyScope>) { return this.#call(keys.deleteKeyScope, ...args); }

  // Console accounts and scan login
  recordV1MigrationNotice(...args: TenantArgs<typeof accounts.recordV1MigrationNotice>) { return this.#call(accounts.recordV1MigrationNotice, ...args); }
  getV1MigrationNotice() { return this.#call(accounts.getV1MigrationNotice); }
  dismissV1MigrationNotice() { return this.#call(accounts.dismissV1MigrationNotice); }
  listScanLoginAccounts() { return this.#call(accounts.listScanLoginAccounts); }
  createScanLoginAccount(...args: TenantArgs<typeof accounts.createScanLoginAccount>) { return this.#call(accounts.createScanLoginAccount, ...args); }
  removeScanLoginAccount() { return this.#call(accounts.removeScanLoginAccount); }
  storeScanLoginToken(...args: TenantArgs<typeof accounts.storeScanLoginToken>) { return this.#call(accounts.storeScanLoginToken, ...args); }
  revokeScanLoginToken(...args: TenantArgs<typeof accounts.revokeScanLoginToken>) { return this.#call(accounts.revokeScanLoginToken, ...args); }
  redeemScanLoginToken(...args: TenantArgs<typeof accounts.redeemScanLoginToken>) { return this.#call(accounts.redeemScanLoginToken, ...args); }
  hasScanLoginAccountConflict(...args: TenantArgs<typeof accounts.hasScanLoginAccountConflict>) { return this.#call(accounts.hasScanLoginAccountConflict, ...args); }
  claimV1Migration(...args: TenantArgs<typeof accounts.claimV1Migration>) { return this.#call(accounts.claimV1Migration, ...args); }
  completeV1Migration(...args: TenantArgs<typeof accounts.completeV1Migration>) { return this.#call(accounts.completeV1Migration, ...args); }
  releaseV1MigrationLease(...args: TenantArgs<typeof accounts.releaseV1MigrationLease>) { return this.#call(accounts.releaseV1MigrationLease, ...args); }
  getV1Migration(...args: TenantArgs<typeof accounts.getV1Migration>) { return this.#call(accounts.getV1Migration, ...args); }
  listV1Migrations() { return this.#call(accounts.listV1Migrations); }
  consoleIdentityInventory() { return this.#call(accounts.consoleIdentityInventory); }
  lookupConsoleAccount(...args: TenantArgs<typeof accounts.lookupConsoleAccount>) { return this.#call(accounts.lookupConsoleAccount, ...args); }
  saveConsoleAccount(...args: TenantArgs<typeof accounts.saveConsoleAccount>) { return this.#call(accounts.saveConsoleAccount, ...args); }
  linkConsoleAccountToTenant(...args: TenantArgs<typeof accounts.linkConsoleAccountToTenant>) { return this.#call(accounts.linkConsoleAccountToTenant, ...args); }

  // Admission leases and rate limits
  acquireSlot(...args: TenantArgs<typeof agents.acquireSlot>) { return this.#call(agents.acquireSlot, ...args); }
  renewSlot(...args: TenantArgs<typeof agents.renewSlot>) { return this.#call(agents.renewSlot, ...args); }
  releaseSlot(...args: TenantArgs<typeof agents.releaseSlot>) { return this.#call(agents.releaseSlot, ...args); }
  acquireBrowserSessionLease(...args: TenantArgs<typeof agents.acquireBrowserSessionLease>) { return this.#call(agents.acquireBrowserSessionLease, ...args); }
  releaseBrowserSessionLease(...args: TenantArgs<typeof agents.releaseBrowserSessionLease>) { return this.#call(agents.releaseBrowserSessionLease, ...args); }
  openBrowserSessions() { return this.#call(agents.openBrowserSessions); }
  claimTextRun(...args: TenantArgs<typeof agents.claimTextRun>) { return this.#call(agents.claimTextRun, ...args); }
  checkRateLimit(...args: TenantArgs<typeof agents.checkRateLimit>) { return this.#call(agents.checkRateLimit, ...args); }

  // Agent registry and definitions
  upsertDefinition(...args: TenantArgs<typeof agents.upsertDefinition>) { return this.#call(agents.upsertDefinition, ...args); }
  createDefinition(...args: TenantArgs<typeof agents.createDefinition>) { return this.#call(agents.createDefinition, ...args); }
  getDefinition(...args: TenantArgs<typeof agents.getDefinition>) { return this.#call(agents.getDefinition, ...args); }
  listDefinitions() { return this.#call(agents.listDefinitions); }
  deleteDefinition(...args: TenantArgs<typeof agents.deleteDefinition>) { return this.#call(agents.deleteDefinition, ...args); }
  resolveAgent(...args: TenantArgs<typeof agents.resolveAgent>) { return this.#call(agents.resolveAgent, ...args); }
  authorizeAndPrepareAgent(...args: TenantArgs<typeof agents.authorizeAndPrepareAgent>) { return this.#call(agents.authorizeAndPrepareAgent, ...args); }
  authorizeAndPrepareNewAgent(...args: TenantArgs<typeof agents.authorizeAndPrepareNewAgent>) { return this.#call(agents.authorizeAndPrepareNewAgent, ...args); }
  authorizeAndPrepareRun(...args: TenantArgs<typeof agents.authorizeAndPrepareRun>) { return this.#call(agents.authorizeAndPrepareRun, ...args); }
  upsertAgentIndex(...args: TenantArgs<typeof agents.upsertAgentIndex>) { return this.#call(agents.upsertAgentIndex, ...args); }
  updateAgentModel(...args: TenantArgs<typeof agents.updateAgentModel>) { return this.#call(agents.updateAgentModel, ...args); }
  updateAgentRepo(...args: TenantArgs<typeof agents.updateAgentRepo>) { return this.#call(agents.updateAgentRepo, ...args); }
  reportRunStates(...args: TenantArgs<typeof agents.reportRunStates>) { return this.#call(agents.reportRunStates, ...args); }
  listAgents(): Promise<AgentListEntry[]>;
  listAgents(opts: AgentListOptions): Promise<AgentListPage>;
  listAgents(opts?: AgentListOptions): Promise<AgentListEntry[] | AgentListPage> { return this.#call(agents.listAgents, opts); }
  listAgentsView() { return this.#call(agents.listAgentsView); }
  disableAgentChannels(...args: TenantArgs<typeof agents.disableAgentChannels>) { return this.#call(agents.disableAgentChannels, ...args); }
  deleteAgentIndex(...args: TenantArgs<typeof agents.deleteAgentIndex>) { return this.#call(agents.deleteAgentIndex, ...args); }

  // Compatibility documents and vault OAuth
  compatPut(...args: TenantArgs<typeof compat.compatPut>) { return this.#call(compat.compatPut, ...args); }
  vaultCredentialCas(...args: TenantArgs<typeof compat.vaultCredentialCas>) { return this.#call(compat.vaultCredentialCas, ...args); }
  vaultOAuthSupport() { return this.#call(compat.vaultOAuthSupport); }
  vaultOAuthToken(...args: TenantArgs<typeof compat.vaultOAuthToken>) { return this.#call(compat.vaultOAuthToken, ...args); }
  compatGet(...args: TenantArgs<typeof compat.compatGet>) { return this.#call(compat.compatGet, ...args); }
  compatList(...args: TenantArgs<typeof compat.compatList>) { return this.#call(compat.compatList, ...args); }
  compatDelete(...args: TenantArgs<typeof compat.compatDelete>) { return this.#call(compat.compatDelete, ...args); }
  compatGetMany(...args: TenantArgs<typeof compat.compatGetMany>) { return this.#call(compat.compatGetMany, ...args); }
  compatBatch(...args: TenantArgs<typeof compat.compatBatch>) { return this.#call(compat.compatBatch, ...args); }
  compatDeleteSkillVersion(...args: TenantArgs<typeof compat.compatDeleteSkillVersion>) { return this.#call(compat.compatDeleteSkillVersion, ...args); }
  compatDeleteByParent(...args: TenantArgs<typeof compat.compatDeleteByParent>) { return this.#call(compat.compatDeleteByParent, ...args); }
  compatAuthorize(...args: TenantArgs<typeof compat.compatAuthorize>) { return this.#call(compat.compatAuthorize, ...args); }

  // Tenant skills
  upsertSkill(...args: TenantArgs<typeof repos.upsertSkill>) { return this.#call(repos.upsertSkill, ...args); }
  listSkills(...args: TenantArgs<typeof repos.listSkills>) { return this.#call(repos.listSkills, ...args); }
  getSkill(...args: TenantArgs<typeof repos.getSkill>) { return this.#call(repos.getSkill, ...args); }
  deleteSkill(...args: TenantArgs<typeof repos.deleteSkill>) { return this.#call(repos.deleteSkill, ...args); }
  resolveSkills(...args: TenantArgs<typeof repos.resolveSkills>) { return this.#call(repos.resolveSkills, ...args); }

  // Repository registry
  createRepo(...args: TenantArgs<typeof repos.createRepo>) { return this.#call(repos.createRepo, ...args); }
  listRepos(): Promise<RepoRecord[]>;
  listRepos(opts: {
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
  }): Promise<RepoRecord[] | { repos: RepoRecord[]; nextCursor?: string; total: number }> {
    return runTenantRpc(() => repos.listRepos(this.#tenant, opts));
  }
  getRepo(...args: TenantArgs<typeof repos.getRepo>) { return this.#call(repos.getRepo, ...args); }
  updateRepoCommit(...args: TenantArgs<typeof repos.updateRepoCommit>) { return this.#call(repos.updateRepoCommit, ...args); }
  deleteRepo(...args: TenantArgs<typeof repos.deleteRepo>) { return this.#call(repos.deleteRepo, ...args); }
  deleteAgentOwnedRepos(...args: TenantArgs<typeof repos.deleteAgentOwnedRepos>) { return this.#call(repos.deleteAgentOwnedRepos, ...args); }

  // Managed Agents webhook endpoints (compat/anthropic/webhook-store.ts)
  createCmaWebhookEndpoint(...args: TenantArgs<typeof cmaWebhooks.createCmaWebhookEndpoint>) { return this.#call(cmaWebhooks.createCmaWebhookEndpoint, ...args); }
  listCmaWebhookEndpoints() { return this.#call(cmaWebhooks.listCmaWebhookEndpoints); }
  getCmaWebhookEndpoint(...args: TenantArgs<typeof cmaWebhooks.getCmaWebhookEndpoint>) { return this.#call(cmaWebhooks.getCmaWebhookEndpoint, ...args); }
  updateCmaWebhookEndpoint(...args: TenantArgs<typeof cmaWebhooks.updateCmaWebhookEndpoint>) { return this.#call(cmaWebhooks.updateCmaWebhookEndpoint, ...args); }
  deleteCmaWebhookEndpoint(...args: TenantArgs<typeof cmaWebhooks.deleteCmaWebhookEndpoint>) { return this.#call(cmaWebhooks.deleteCmaWebhookEndpoint, ...args); }
  regenerateCmaWebhookSecret(...args: TenantArgs<typeof cmaWebhooks.regenerateCmaWebhookSecret>) { return this.#call(cmaWebhooks.regenerateCmaWebhookSecret, ...args); }
  getCmaWebhookTarget(...args: TenantArgs<typeof cmaWebhooks.getCmaWebhookTarget>) { return this.#call(cmaWebhooks.getCmaWebhookTarget, ...args); }
  recordCmaWebhookDelivery(...args: TenantArgs<typeof cmaWebhooks.recordCmaWebhookDelivery>) { return this.#call(cmaWebhooks.recordCmaWebhookDelivery, ...args); }
  emitCmaWebhooks(...args: TenantArgs<typeof cmaWebhooks.emitCmaWebhooks>) { return this.#call(cmaWebhooks.emitCmaWebhooks, ...args); }

  // Webhooks
  createWebhook(...args: TenantArgs<typeof channels.createWebhook>) { return this.#call(channels.createWebhook, ...args); }
  listWebhooks() { return this.#call(channels.listWebhooks); }
  updateWebhook(...args: TenantArgs<typeof channels.updateWebhook>) { return this.#call(channels.updateWebhook, ...args); }
  recordWebhookDeliveries(...args: TenantArgs<typeof channels.recordWebhookDeliveries>) { return this.#call(channels.recordWebhookDeliveries, ...args); }
  listEnabledWebhookTargets() { return this.#call(channels.listEnabledWebhookTargets); }
  getWebhookTarget(...args: TenantArgs<typeof channels.getWebhookTarget>) { return this.#call(channels.getWebhookTarget, ...args); }
  deleteWebhook(...args: TenantArgs<typeof channels.deleteWebhook>) { return this.#call(channels.deleteWebhook, ...args); }

  // Channels and routing
  createRoutedChannel(...args: TenantArgs<typeof channels.createRoutedChannel>) { return this.#call(channels.createRoutedChannel, ...args); }
  deleteRoutedChannel(...args: TenantArgs<typeof channels.deleteRoutedChannel>) { return this.#call(channels.deleteRoutedChannel, ...args); }
  createChannel(...args: TenantArgs<typeof channels.createChannel>) { return this.#call(channels.createChannel, ...args); }
  listChannels() { return this.#call(channels.listChannels); }
  getChannel(...args: TenantArgs<typeof channels.getChannel>) { return this.#call(channels.getChannel, ...args); }
  getChannelInternal(...args: TenantArgs<typeof channels.getChannelInternal>) { return this.#call(channels.getChannelInternal, ...args); }
  getChannelRuntime(...args: TenantArgs<typeof channels.getChannelRuntime>) { return this.#call(channels.getChannelRuntime, ...args); }
  updateChannel(...args: TenantArgs<typeof channels.updateChannel>) { return this.#call(channels.updateChannel, ...args); }
  replaceChannelSecret(...args: TenantArgs<typeof channels.replaceChannelSecret>) { return this.#call(channels.replaceChannelSecret, ...args); }
  setChannelOwner(...args: TenantArgs<typeof channels.setChannelOwner>) { return this.#call(channels.setChannelOwner, ...args); }
  setChannelStatus(...args: TenantArgs<typeof channels.setChannelStatus>) { return this.#call(channels.setChannelStatus, ...args); }
  channelAgentsSupported() { return this.#call(channels.channelAgentsSupported); }
  setChannelAgent(...args: TenantArgs<typeof channels.setChannelAgent>) { return this.#call(channels.setChannelAgent, ...args); }
  deleteChannel(...args: TenantArgs<typeof channels.deleteChannel>) { return this.#call(channels.deleteChannel, ...args); }
  claimChannelDelivery(...args: TenantArgs<typeof channels.claimChannelDelivery>) { return this.#call(channels.claimChannelDelivery, ...args); }
  releaseChannelDelivery(...args: TenantArgs<typeof channels.releaseChannelDelivery>) { return this.#call(channels.releaseChannelDelivery, ...args); }
  registerChannelRoute(...args: TenantArgs<typeof channels.registerChannelRoute>) { return this.#call(channels.registerChannelRoute, ...args); }
  resolveChannelRoute(...args: TenantArgs<typeof channels.resolveChannelRoute>) { return this.#call(channels.resolveChannelRoute, ...args); }
  registerChannelEmailRoute(...args: TenantArgs<typeof channels.registerChannelEmailRoute>) { return this.#call(channels.registerChannelEmailRoute, ...args); }
  resolveChannelEmailRoute(...args: TenantArgs<typeof channels.resolveChannelEmailRoute>) { return this.#call(channels.resolveChannelEmailRoute, ...args); }
  deleteChannelEmailRoutes(...args: TenantArgs<typeof channels.deleteChannelEmailRoutes>) { return this.#call(channels.deleteChannelEmailRoutes, ...args); }
  deleteChannelRoute(...args: TenantArgs<typeof channels.deleteChannelRoute>) { return this.#call(channels.deleteChannelRoute, ...args); }

  // Voice and ElevenLabs indexes
  reserveVoiceCall(...args: TenantArgs<typeof voice.reserveVoiceCall>) { return this.#call(voice.reserveVoiceCall, ...args); }
  updateVoiceCallIndex(...args: TenantArgs<typeof voice.updateVoiceCallIndex>) { return this.#call(voice.updateVoiceCallIndex, ...args); }
  listVoiceCallIds(...args: TenantArgs<typeof voice.listVoiceCallIds>) { return this.#call(voice.listVoiceCallIds, ...args); }
  getElevenLabsWebhook(...args: TenantArgs<typeof voice.getElevenLabsWebhook>) { return this.#call(voice.getElevenLabsWebhook, ...args); }
  putElevenLabsWebhook(...args: TenantArgs<typeof voice.putElevenLabsWebhook>) { return this.#call(voice.putElevenLabsWebhook, ...args); }
  findElevenLabsAgent(...args: TenantArgs<typeof voice.findElevenLabsAgent>) { return this.#call(voice.findElevenLabsAgent, ...args); }
  putElevenLabsAgent(...args: TenantArgs<typeof voice.putElevenLabsAgent>) { return this.#call(voice.putElevenLabsAgent, ...args); }
  getElevenLabsAgentById(...args: TenantArgs<typeof voice.getElevenLabsAgentById>) { return this.#call(voice.getElevenLabsAgentById, ...args); }
  deleteElevenLabsAgent(...args: TenantArgs<typeof voice.deleteElevenLabsAgent>) { return this.#call(voice.deleteElevenLabsAgent, ...args); }
  listElevenLabsCache() { return this.#call(voice.listElevenLabsCache); }
  clearElevenLabsCache(...args: TenantArgs<typeof voice.clearElevenLabsCache>) { return this.#call(voice.clearElevenLabsCache, ...args); }
  upsertElevenLabsConversation(...args: TenantArgs<typeof voice.upsertElevenLabsConversation>) { return this.#call(voice.upsertElevenLabsConversation, ...args); }
  findElevenLabsConversation(...args: TenantArgs<typeof voice.findElevenLabsConversation>) { return this.#call(voice.findElevenLabsConversation, ...args); }

  // Ops registry and aggregates
  registerOpsTenant(...args: TenantArgs<typeof ops.registerOpsTenant>) { return this.#call(ops.registerOpsTenant, ...args); }
  listOpsTenants() { return this.#call(ops.listOpsTenants); }
  opsRollupSupport() { return this.#call(ops.opsRollupSupport); }
  getOpsRollup(...args: TenantArgs<typeof ops.getOpsRollup>) { return this.#call(ops.getOpsRollup, ...args); }
  getOpsSnapshot(...args: TenantArgs<typeof ops.getOpsSnapshot>) { return this.#call(ops.getOpsSnapshot, ...args); }
  updateTenantLimits(...args: TenantArgs<typeof ops.updateTenantLimits>) { return this.#call(ops.updateTenantLimits, ...args); }
  recordOpsRead(...args: TenantArgs<typeof ops.recordOpsRead>) { return this.#call(ops.recordOpsRead, ...args); }
  listOpsAudit(...args: TenantArgs<typeof ops.listOpsAudit>) { return this.#call(ops.listOpsAudit, ...args); }

  // Funding alerts
  getFundingHeadroom(...args: TenantArgs<typeof ledger.getFundingHeadroom>) { return this.#call(ledger.getFundingHeadroom, ...args); }
  claimCustomerAttentionAlert(...args: TenantArgs<typeof ledger.claimCustomerAttentionAlert>) { return this.#call(ledger.claimCustomerAttentionAlert, ...args); }
  claimNewCustomerAlerts(...args: TenantArgs<typeof ops.claimNewCustomerAlerts>) { return this.#call(ops.claimNewCustomerAlerts, ...args); }
  checkFundingAlerts(...args: TenantArgs<typeof ledger.checkFundingAlerts>) { return this.#call(ledger.checkFundingAlerts, ...args); }
  noteFundingBlocked(...args: TenantArgs<typeof ledger.noteFundingBlocked>) { return this.#call(ledger.noteFundingBlocked, ...args); }
}
