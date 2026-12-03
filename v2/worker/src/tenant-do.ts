import { DurableObject } from "cloudflare:workers";
import type { AutoTopUpAuth } from "./auto-top-up.ts";
import { AlarmJobs } from "./lib/alarm-jobs.ts";
import type { Env } from "./types.ts";
import { TenantState, runTenantRpc, runTenantRpcSync, type TenantArgs } from "./tenant/runtime.ts";
import * as profile from "./tenant/profile.ts";
import * as ledger from "./tenant/ledger.ts";
import * as autoTopUp from "./tenant/auto-top-up.ts";
import * as alarms from "./tenant/alarms.ts";
import * as abuse from "./tenant/abuse.ts";
import * as timers from "./tenant/timers.ts";
import * as pendingCosts from "./tenant/pending-costs.ts";
import * as keys from "./tenant/keys.ts";
import * as providers from "./tenant/providers.ts";
import * as consoleAuth from "./tenant/console-auth.ts";
import * as slots from "./tenant/slots.ts";
import * as agents from "./tenant/agents.ts";
import * as compat from "./tenant/compat.ts";
import * as skills from "./tenant/skills.ts";
import * as repos from "./tenant/repos.ts";
import * as webhooks from "./tenant/webhooks.ts";
import * as channels from "./tenant/channels.ts";
import * as voice from "./tenant/voice.ts";
import * as ops from "./tenant/ops.ts";
import * as funding from "./tenant/funding.ts";
import { ensureSql } from "./tenant/schema.ts";
import type { AgentListEntry, AgentListOptions, AgentListPage } from "./tenant/agents.ts";
import type { RepoRecord } from "./tenant/repos.ts";

export { getTenantStub } from "./tenant-rpc.ts";
export { type TenantProfile, type BillingMode, type OpsAuditEntry, type FirstApiRun } from "./tenant/profile.ts";
export { type ApiKeyView } from "./tenant/keys.ts";
export { type AgentIndexEntry } from "./tenant/agents.ts";
export { type RepoRecord } from "./tenant/repos.ts";
export { type WebhookView, type WebhookDelivery, type WebhookDeliveryResult, type WebhookTargetRecord, type WebhookPatch } from "./tenant/webhooks.ts";
export { type ChannelView, type ChannelInternalRecord, type ChannelCreateInput, type ChannelAdapterRecord } from "./tenant/channels.ts";
export { type V1MigrationClaim, type V1MigrationNoticeEntry, type V1MigrationNotice, CONSOLE_ACCOUNTS_DO_NAME, legacyGithubMissingEmail, isScanLoginTenantId } from "./tenant/console-auth.ts";
export { type OpsRegisteredTenant, type TenantOpsSnapshot, type OpsWindowStats, OPS_ROLLUP_VERSION, type OpsRollupWindow, type OpsRollupCapture } from "./tenant/ops.ts";
export { PENDING_COST_UNRESOLVED_ATTEMPTS } from "./tenant/pending-costs.ts";
export { platformCreditReserve, assertByokInfraFunds } from "./tenant/ledger.ts";
export { TENANT_ABUSE_JOB, TENANT_PENDING_COSTS_JOB, TENANT_COMPAT_TIMERS_JOB, TENANT_ALARM_JOBS, type TenantAlarmJobId } from "./tenant/alarms.ts";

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
  private fireCompatTimers(): Promise<number | null> { return timers.fireCompatTimers(this.#tenant); }
  private recordFirstApiKeyRun(...args: TenantArgs<typeof profile.recordFirstApiKeyRun>): void {
    profile.recordFirstApiKeyRun(this.#tenant, ...args);
  }

  // Tenant profile and settings
  initTenant(...args: TenantArgs<typeof profile.initTenant>) {
    return runTenantRpc(() => profile.initTenant(this.#tenant, ...args));
  }
  getSettings() {
    return runTenantRpc(() => profile.getSettings(this.#tenant));
  }
  patchSettings(...args: TenantArgs<typeof profile.patchSettings>) {
    return runTenantRpc(() => profile.patchSettings(this.#tenant, ...args));
  }
  updateSettings(...args: TenantArgs<typeof profile.updateSettings>) {
    return runTenantRpc(() => profile.updateSettings(this.#tenant, ...args));
  }
  getFirstApiRun() {
    return runTenantRpc(() => profile.getFirstApiRun(this.#tenant));
  }
  getMe() {
    return runTenantRpc(() => profile.getMe(this.#tenant));
  }
  getProfile() {
    return runTenantRpc(() => profile.getProfile(this.#tenant));
  }

  // Ledger, credits and usage
  getMonthSpendUsd(...args: TenantArgs<typeof ledger.getMonthSpendUsd>) {
    return runTenantRpcSync(() => ledger.getMonthSpendUsd(this.#tenant, ...args));
  }
  changeAutoTopUp(...args: TenantArgs<typeof autoTopUp.changeAutoTopUp>) {
    return runTenantRpc(() => autoTopUp.changeAutoTopUp(this.#tenant, ...args));
  }
  disputeAutoTopUp() {
    return runTenantRpc(() => autoTopUp.disputeAutoTopUp(this.#tenant));
  }
  unlockAutoTopUp(...args: TenantArgs<typeof autoTopUp.unlockAutoTopUp>) {
    return runTenantRpc(() => autoTopUp.unlockAutoTopUp(this.#tenant, ...args));
  }
  getBillingSummary() {
    return runTenantRpc(() => ledger.getBillingSummary(this.#tenant));
  }
  getBillingPage(...args: TenantArgs<typeof ledger.getBillingPage>) {
    return runTenantRpc(() => ledger.getBillingPage(this.#tenant, ...args));
  }
  getBillingControls() {
    return runTenantRpc(() => ledger.getBillingControls(this.#tenant));
  }
  applyBillingPatch(...args: TenantArgs<typeof ledger.applyBillingPatch>) {
    return runTenantRpc(() => ledger.applyBillingPatch(this.#tenant, ...args));
  }
  getUsageDays(...args: TenantArgs<typeof ledger.getUsageDays>) {
    return runTenantRpc(() => ledger.getUsageDays(this.#tenant, ...args));
  }
  getUsageByAgent(...args: TenantArgs<typeof ledger.getUsageByAgent>) {
    return runTenantRpc(() => ledger.getUsageByAgent(this.#tenant, ...args));
  }
  getAgentUsageDays(...args: TenantArgs<typeof ledger.getAgentUsageDays>) {
    return runTenantRpc(() => ledger.getAgentUsageDays(this.#tenant, ...args));
  }
  prepareStripeCheckout(...args: TenantArgs<typeof ledger.prepareStripeCheckout>) {
    return runTenantRpc(() => ledger.prepareStripeCheckout(this.#tenant, ...args));
  }
  reverseStripeCredit(...args: TenantArgs<typeof ledger.reverseStripeCredit>) {
    return runTenantRpc(() => ledger.reverseStripeCredit(this.#tenant, ...args));
  }
  addCredits(...args: TenantArgs<typeof ledger.addCredits>) {
    return runTenantRpc(() => ledger.addCredits(this.#tenant, ...args));
  }
  correctUsageCharge(...args: TenantArgs<typeof ledger.correctUsageCharge>) {
    return runTenantRpc(() => ledger.correctUsageCharge(this.#tenant, ...args));
  }
  applyV1MigrationCredits(...args: TenantArgs<typeof ledger.applyV1MigrationCredits>) {
    return runTenantRpc(() => ledger.applyV1MigrationCredits(this.#tenant, ...args));
  }
  getInfraCredit() {
    return runTenantRpc(() => ledger.getInfraCredit(this.#tenant));
  }
  grantInfraCredit(...args: TenantArgs<typeof ledger.grantInfraCredit>) {
    return runTenantRpc(() => ledger.grantInfraCredit(this.#tenant, ...args));
  }
  settleUsage(...args: TenantArgs<typeof ledger.settleUsage>) {
    return runTenantRpc(() => ledger.settleUsage(this.#tenant, ...args));
  }

  protected makeAlarmJobsDue() {
    return runTenantRpc(() => alarms.makeAlarmJobsDue(this.#tenant));
  }
  override alarm() {
    return runTenantRpc(() => alarms.alarm(this.#tenant));
  }

  // Abuse controls and workflows
  mockModelsAllowed() {
    return runTenantRpc(() => abuse.mockModelsAllowed(this.#tenant));
  }
  getAbuseRegistration(...args: TenantArgs<typeof abuse.getAbuseRegistration>) {
    return runTenantRpc(() => abuse.getAbuseRegistration(this.#tenant, ...args));
  }
  inventoryAbuseStorage() {
    return runTenantRpc(() => abuse.inventoryAbuseStorage(this.#tenant));
  }
  configureAbuseIdentity(...args: TenantArgs<typeof abuse.configureAbuseIdentity>) {
    return runTenantRpc(() => abuse.configureAbuseIdentity(this.#tenant, ...args));
  }
  getAbuseStatus() {
    return runTenantRpc(() => abuse.getAbuseStatus(this.#tenant));
  }
  markAbuseOperator(...args: TenantArgs<typeof abuse.markAbuseOperator>) {
    return runTenantRpc(() => abuse.markAbuseOperator(this.#tenant, ...args));
  }
  assertAbuseAdmission() {
    return runTenantRpc(() => abuse.assertAbuseAdmission(this.#tenant));
  }
  assertAccountAccess() {
    return runTenantRpc(() => abuse.assertAccountAccess(this.#tenant));
  }
  admitAbuseRun(...args: TenantArgs<typeof abuse.admitAbuseRun>) {
    return runTenantRpc(() => abuse.admitAbuseRun(this.#tenant, ...args));
  }
  admitAbuseStorage(...args: TenantArgs<typeof abuse.admitAbuseStorage>) {
    return runTenantRpc(() => abuse.admitAbuseStorage(this.#tenant, ...args));
  }
  preserveAbuseStorage(...args: TenantArgs<typeof abuse.preserveAbuseStorage>) {
    return runTenantRpc(() => abuse.preserveAbuseStorage(this.#tenant, ...args));
  }
  beginAbuseStorageWrite(...args: TenantArgs<typeof abuse.beginAbuseStorageWrite>) {
    return runTenantRpc(() => abuse.beginAbuseStorageWrite(this.#tenant, ...args));
  }
  beginAbuseStorageWrites(...args: TenantArgs<typeof abuse.beginAbuseStorageWrites>) {
    return runTenantRpc(() => abuse.beginAbuseStorageWrites(this.#tenant, ...args));
  }
  finishAbuseStorageWrites(...args: TenantArgs<typeof abuse.finishAbuseStorageWrites>) {
    return runTenantRpc(() => abuse.finishAbuseStorageWrites(this.#tenant, ...args));
  }
  cancelAbuseStorageWrites(...args: TenantArgs<typeof abuse.cancelAbuseStorageWrites>) {
    return runTenantRpc(() => abuse.cancelAbuseStorageWrites(this.#tenant, ...args));
  }
  beginAbuseStorageDelete(...args: TenantArgs<typeof abuse.beginAbuseStorageDelete>) {
    return runTenantRpc(() => abuse.beginAbuseStorageDelete(this.#tenant, ...args));
  }
  getAbuseStorageReconciliation(...args: TenantArgs<typeof abuse.getAbuseStorageReconciliation>) {
    return runTenantRpc(() => abuse.getAbuseStorageReconciliation(this.#tenant, ...args));
  }
  reconcileAbuseStorage(...args: TenantArgs<typeof abuse.reconcileAbuseStorage>) {
    return runTenantRpc(() => abuse.reconcileAbuseStorage(this.#tenant, ...args));
  }
  finishAbuseStorageWrite(...args: TenantArgs<typeof abuse.finishAbuseStorageWrite>) {
    return runTenantRpc(() => abuse.finishAbuseStorageWrite(this.#tenant, ...args));
  }
  cancelAbuseStorageWrite(...args: TenantArgs<typeof abuse.cancelAbuseStorageWrite>) {
    return runTenantRpc(() => abuse.cancelAbuseStorageWrite(this.#tenant, ...args));
  }
  failAbuseStorageWrite(...args: TenantArgs<typeof abuse.failAbuseStorageWrite>) {
    return runTenantRpc(() => abuse.failAbuseStorageWrite(this.#tenant, ...args));
  }
  recordAbuseStorageSize(...args: TenantArgs<typeof abuse.recordAbuseStorageSize>) {
    return runTenantRpc(() => abuse.recordAbuseStorageSize(this.#tenant, ...args));
  }
  resetAbuseUsage(...args: TenantArgs<typeof abuse.resetAbuseUsage>) {
    return runTenantRpc(() => abuse.resetAbuseUsage(this.#tenant, ...args));
  }
  admitAbuseVm(...args: TenantArgs<typeof abuse.admitAbuseVm>) {
    return runTenantRpc(() => abuse.admitAbuseVm(this.#tenant, ...args));
  }
  finishAbuseVm(...args: TenantArgs<typeof abuse.finishAbuseVm>) {
    return runTenantRpc(() => abuse.finishAbuseVm(this.#tenant, ...args));
  }
  sampleAbuseVm(...args: TenantArgs<typeof abuse.sampleAbuseVm>) {
    return runTenantRpc(() => abuse.sampleAbuseVm(this.#tenant, ...args));
  }
  suspendAbuse(...args: TenantArgs<typeof abuse.suspendAbuse>) {
    return runTenantRpc(() => abuse.suspendAbuse(this.#tenant, ...args));
  }
  unsuspendAbuse(...args: TenantArgs<typeof abuse.unsuspendAbuse>) {
    return runTenantRpc(() => abuse.unsuspendAbuse(this.#tenant, ...args));
  }
  abuseWorkflowSupport() {
    return runTenantRpc(() => abuse.abuseWorkflowSupport(this.#tenant));
  }
  abuseWorkflowVmStopped(...args: TenantArgs<typeof abuse.abuseWorkflowVmStopped>) {
    return runTenantRpc(() => abuse.abuseWorkflowVmStopped(this.#tenant, ...args));
  }
  abuseWorkflowVmResumed(...args: TenantArgs<typeof abuse.abuseWorkflowVmResumed>) {
    return runTenantRpc(() => abuse.abuseWorkflowVmResumed(this.#tenant, ...args));
  }
  abuseWorkflowVmNeedsRecovery(...args: TenantArgs<typeof abuse.abuseWorkflowVmNeedsRecovery>) {
    return runTenantRpc(() => abuse.abuseWorkflowVmNeedsRecovery(this.#tenant, ...args));
  }
  abuseWorkflowFinished(...args: TenantArgs<typeof abuse.abuseWorkflowFinished>) {
    return runTenantRpc(() => abuse.abuseWorkflowFinished(this.#tenant, ...args));
  }
  listOpenAbuseWorkflows(...args: TenantArgs<typeof abuse.listOpenAbuseWorkflows>) {
    return runTenantRpc(() => abuse.listOpenAbuseWorkflows(this.#tenant, ...args));
  }
  getAbuseWorkflow(...args: TenantArgs<typeof abuse.getAbuseWorkflow>) {
    return runTenantRpc(() => abuse.getAbuseWorkflow(this.#tenant, ...args));
  }
  forceRetireAbuseVm(...args: TenantArgs<typeof abuse.forceRetireAbuseVm>) {
    return runTenantRpc(() => abuse.forceRetireAbuseVm(this.#tenant, ...args));
  }
  raiseAbuseQuota(...args: TenantArgs<typeof abuse.raiseAbuseQuota>) {
    return runTenantRpc(() => abuse.raiseAbuseQuota(this.#tenant, ...args));
  }

  // Compatibility timers
  compatTimerFeatures() {
    return runTenantRpc(() => timers.compatTimerFeatures(this.#tenant));
  }
  compatTimerSet(...args: TenantArgs<typeof timers.compatTimerSet>) {
    return runTenantRpc(() => timers.compatTimerSet(this.#tenant, ...args));
  }
  compatTimerGet(...args: TenantArgs<typeof timers.compatTimerGet>) {
    return runTenantRpc(() => timers.compatTimerGet(this.#tenant, ...args));
  }

  // Deferred provider charges
  owePendingCost(...args: TenantArgs<typeof pendingCosts.owePendingCost>) {
    return runTenantRpc(() => pendingCosts.owePendingCost(this.#tenant, ...args));
  }
  assertModelCostResolved(...args: TenantArgs<typeof pendingCosts.assertModelCostResolved>) {
    return runTenantRpc(() => pendingCosts.assertModelCostResolved(this.#tenant, ...args));
  }
  listPendingCosts() {
    return runTenantRpc(() => pendingCosts.listPendingCosts(this.#tenant));
  }
  operatorResolvePendingCost(...args: TenantArgs<typeof pendingCosts.operatorResolvePendingCost>) {
    return runTenantRpc(() => pendingCosts.operatorResolvePendingCost(this.#tenant, ...args));
  }

  // API keys and tokens
  verifyApiKey(...args: TenantArgs<typeof keys.verifyApiKey>) {
    return runTenantRpc(() => keys.verifyApiKey(this.#tenant, ...args));
  }
  verifyAgentToken(...args: TenantArgs<typeof keys.verifyAgentToken>) {
    return runTenantRpc(() => keys.verifyAgentToken(this.#tenant, ...args));
  }
  createApiKey(...args: TenantArgs<typeof keys.createApiKey>) {
    return runTenantRpc(() => keys.createApiKey(this.#tenant, ...args));
  }
  ensureConsoleSessionKey(...args: TenantArgs<typeof keys.ensureConsoleSessionKey>) {
    return runTenantRpc(() => keys.ensureConsoleSessionKey(this.#tenant, ...args));
  }
  listApiKeys() {
    return runTenantRpc(() => keys.listApiKeys(this.#tenant));
  }
  deleteApiKey(...args: TenantArgs<typeof keys.deleteApiKey>) {
    return runTenantRpc(() => keys.deleteApiKey(this.#tenant, ...args));
  }

  // Provider credentials and scopes
  setProviderSecret(...args: TenantArgs<typeof providers.setProviderSecret>) {
    return runTenantRpc(() => providers.setProviderSecret(this.#tenant, ...args));
  }
  getProviderSecret(...args: TenantArgs<typeof providers.getProviderSecret>) {
    return runTenantRpc(() => providers.getProviderSecret(this.#tenant, ...args));
  }
  listProviders(...args: TenantArgs<typeof providers.listProviders>) {
    return runTenantRpc(() => providers.listProviders(this.#tenant, ...args));
  }
  deleteProvider(...args: TenantArgs<typeof providers.deleteProvider>) {
    return runTenantRpc(() => providers.deleteProvider(this.#tenant, ...args));
  }
  deleteKeyScope(...args: TenantArgs<typeof providers.deleteKeyScope>) {
    return runTenantRpc(() => providers.deleteKeyScope(this.#tenant, ...args));
  }

  // Console accounts and scan login
  recordV1MigrationNotice(...args: TenantArgs<typeof consoleAuth.recordV1MigrationNotice>) {
    return runTenantRpc(() => consoleAuth.recordV1MigrationNotice(this.#tenant, ...args));
  }
  getV1MigrationNotice() {
    return runTenantRpc(() => consoleAuth.getV1MigrationNotice(this.#tenant));
  }
  dismissV1MigrationNotice() {
    return runTenantRpc(() => consoleAuth.dismissV1MigrationNotice(this.#tenant));
  }
  listScanLoginAccounts() {
    return runTenantRpc(() => consoleAuth.listScanLoginAccounts(this.#tenant));
  }
  createScanLoginAccount(...args: TenantArgs<typeof consoleAuth.createScanLoginAccount>) {
    return runTenantRpc(() => consoleAuth.createScanLoginAccount(this.#tenant, ...args));
  }
  removeScanLoginAccount() {
    return runTenantRpc(() => consoleAuth.removeScanLoginAccount(this.#tenant));
  }
  storeScanLoginToken(...args: TenantArgs<typeof consoleAuth.storeScanLoginToken>) {
    return runTenantRpc(() => consoleAuth.storeScanLoginToken(this.#tenant, ...args));
  }
  revokeScanLoginToken(...args: TenantArgs<typeof consoleAuth.revokeScanLoginToken>) {
    return runTenantRpc(() => consoleAuth.revokeScanLoginToken(this.#tenant, ...args));
  }
  redeemScanLoginToken(...args: TenantArgs<typeof consoleAuth.redeemScanLoginToken>) {
    return runTenantRpc(() => consoleAuth.redeemScanLoginToken(this.#tenant, ...args));
  }
  hasScanLoginAccountConflict(...args: TenantArgs<typeof consoleAuth.hasScanLoginAccountConflict>) {
    return runTenantRpc(() => consoleAuth.hasScanLoginAccountConflict(this.#tenant, ...args));
  }
  claimV1Migration(...args: TenantArgs<typeof consoleAuth.claimV1Migration>) {
    return runTenantRpc(() => consoleAuth.claimV1Migration(this.#tenant, ...args));
  }
  completeV1Migration(...args: TenantArgs<typeof consoleAuth.completeV1Migration>) {
    return runTenantRpc(() => consoleAuth.completeV1Migration(this.#tenant, ...args));
  }
  releaseV1MigrationLease(...args: TenantArgs<typeof consoleAuth.releaseV1MigrationLease>) {
    return runTenantRpc(() => consoleAuth.releaseV1MigrationLease(this.#tenant, ...args));
  }
  getV1Migration(...args: TenantArgs<typeof consoleAuth.getV1Migration>) {
    return runTenantRpc(() => consoleAuth.getV1Migration(this.#tenant, ...args));
  }
  listV1Migrations() {
    return runTenantRpc(() => consoleAuth.listV1Migrations(this.#tenant));
  }
  consoleIdentityInventory() {
    return runTenantRpc(() => consoleAuth.consoleIdentityInventory(this.#tenant));
  }
  lookupConsoleAccount(...args: TenantArgs<typeof consoleAuth.lookupConsoleAccount>) {
    return runTenantRpc(() => consoleAuth.lookupConsoleAccount(this.#tenant, ...args));
  }
  saveConsoleAccount(...args: TenantArgs<typeof consoleAuth.saveConsoleAccount>) {
    return runTenantRpc(() => consoleAuth.saveConsoleAccount(this.#tenant, ...args));
  }
  linkConsoleAccountToTenant(...args: TenantArgs<typeof consoleAuth.linkConsoleAccountToTenant>) {
    return runTenantRpc(() => consoleAuth.linkConsoleAccountToTenant(this.#tenant, ...args));
  }

  // Admission leases and rate limits
  acquireSlot(...args: TenantArgs<typeof slots.acquireSlot>) {
    return runTenantRpc(() => slots.acquireSlot(this.#tenant, ...args));
  }
  renewSlot(...args: TenantArgs<typeof slots.renewSlot>) {
    return runTenantRpc(() => slots.renewSlot(this.#tenant, ...args));
  }
  releaseSlot(...args: TenantArgs<typeof slots.releaseSlot>) {
    return runTenantRpc(() => slots.releaseSlot(this.#tenant, ...args));
  }
  acquireBrowserSessionLease(...args: TenantArgs<typeof slots.acquireBrowserSessionLease>) {
    return runTenantRpc(() => slots.acquireBrowserSessionLease(this.#tenant, ...args));
  }
  releaseBrowserSessionLease(...args: TenantArgs<typeof slots.releaseBrowserSessionLease>) {
    return runTenantRpc(() => slots.releaseBrowserSessionLease(this.#tenant, ...args));
  }
  openBrowserSessions() {
    return runTenantRpc(() => slots.openBrowserSessions(this.#tenant));
  }
  claimTextRun(...args: TenantArgs<typeof slots.claimTextRun>) {
    return runTenantRpc(() => slots.claimTextRun(this.#tenant, ...args));
  }
  checkRateLimit(...args: TenantArgs<typeof slots.checkRateLimit>) {
    return runTenantRpc(() => slots.checkRateLimit(this.#tenant, ...args));
  }

  // Agent registry and definitions
  upsertDefinition(...args: TenantArgs<typeof agents.upsertDefinition>) {
    return runTenantRpc(() => agents.upsertDefinition(this.#tenant, ...args));
  }
  createDefinition(...args: TenantArgs<typeof agents.createDefinition>) {
    return runTenantRpc(() => agents.createDefinition(this.#tenant, ...args));
  }
  getDefinition(...args: TenantArgs<typeof agents.getDefinition>) {
    return runTenantRpc(() => agents.getDefinition(this.#tenant, ...args));
  }
  listDefinitions() {
    return runTenantRpc(() => agents.listDefinitions(this.#tenant));
  }
  deleteDefinition(...args: TenantArgs<typeof agents.deleteDefinition>) {
    return runTenantRpc(() => agents.deleteDefinition(this.#tenant, ...args));
  }
  resolveAgent(...args: TenantArgs<typeof agents.resolveAgent>) {
    return runTenantRpc(() => agents.resolveAgent(this.#tenant, ...args));
  }
  authorizeAndPrepareAgent(...args: TenantArgs<typeof agents.authorizeAndPrepareAgent>) {
    return runTenantRpc(() => agents.authorizeAndPrepareAgent(this.#tenant, ...args));
  }
  authorizeAndPrepareNewAgent(...args: TenantArgs<typeof agents.authorizeAndPrepareNewAgent>) {
    return runTenantRpc(() => agents.authorizeAndPrepareNewAgent(this.#tenant, ...args));
  }
  authorizeAndPrepareRun(...args: TenantArgs<typeof agents.authorizeAndPrepareRun>) {
    return runTenantRpc(() => agents.authorizeAndPrepareRun(this.#tenant, ...args));
  }
  upsertAgentIndex(...args: TenantArgs<typeof agents.upsertAgentIndex>) {
    return runTenantRpc(() => agents.upsertAgentIndex(this.#tenant, ...args));
  }
  updateAgentModel(...args: TenantArgs<typeof agents.updateAgentModel>) {
    return runTenantRpc(() => agents.updateAgentModel(this.#tenant, ...args));
  }
  updateAgentRepo(...args: TenantArgs<typeof agents.updateAgentRepo>) {
    return runTenantRpc(() => agents.updateAgentRepo(this.#tenant, ...args));
  }
  reportRunStates(...args: TenantArgs<typeof agents.reportRunStates>) {
    return runTenantRpc(() => agents.reportRunStates(this.#tenant, ...args));
  }
  listAgents(): Promise<AgentListEntry[]>;
  listAgents(opts: AgentListOptions): Promise<AgentListPage>;
  listAgents(opts?: AgentListOptions): Promise<AgentListEntry[] | AgentListPage> {
    return runTenantRpc(() => agents.listAgents(this.#tenant, opts));
  }
  listAgentsView() {
    return runTenantRpc(() => agents.listAgentsView(this.#tenant));
  }
  disableAgentChannels(...args: TenantArgs<typeof agents.disableAgentChannels>) {
    return runTenantRpc(() => agents.disableAgentChannels(this.#tenant, ...args));
  }
  deleteAgentIndex(...args: TenantArgs<typeof agents.deleteAgentIndex>) {
    return runTenantRpc(() => agents.deleteAgentIndex(this.#tenant, ...args));
  }

  // Compatibility documents and vault OAuth
  compatPut(...args: TenantArgs<typeof compat.compatPut>) {
    return runTenantRpc(() => compat.compatPut(this.#tenant, ...args));
  }
  vaultCredentialCas(...args: TenantArgs<typeof compat.vaultCredentialCas>) {
    return runTenantRpc(() => compat.vaultCredentialCas(this.#tenant, ...args));
  }
  vaultOAuthSupport() {
    return runTenantRpc(() => compat.vaultOAuthSupport(this.#tenant));
  }
  vaultOAuthToken(...args: TenantArgs<typeof compat.vaultOAuthToken>) {
    return runTenantRpc(() => compat.vaultOAuthToken(this.#tenant, ...args));
  }
  compatGet(...args: TenantArgs<typeof compat.compatGet>) {
    return runTenantRpc(() => compat.compatGet(this.#tenant, ...args));
  }
  compatList(...args: TenantArgs<typeof compat.compatList>) {
    return runTenantRpc(() => compat.compatList(this.#tenant, ...args));
  }
  compatDelete(...args: TenantArgs<typeof compat.compatDelete>) {
    return runTenantRpc(() => compat.compatDelete(this.#tenant, ...args));
  }
  compatGetMany(...args: TenantArgs<typeof compat.compatGetMany>) {
    return runTenantRpc(() => compat.compatGetMany(this.#tenant, ...args));
  }
  compatBatch(...args: TenantArgs<typeof compat.compatBatch>) {
    return runTenantRpc(() => compat.compatBatch(this.#tenant, ...args));
  }
  compatDeleteSkillVersion(...args: TenantArgs<typeof compat.compatDeleteSkillVersion>) {
    return runTenantRpc(() => compat.compatDeleteSkillVersion(this.#tenant, ...args));
  }
  compatDeleteByParent(...args: TenantArgs<typeof compat.compatDeleteByParent>) {
    return runTenantRpc(() => compat.compatDeleteByParent(this.#tenant, ...args));
  }
  compatAuthorize(...args: TenantArgs<typeof compat.compatAuthorize>) {
    return runTenantRpc(() => compat.compatAuthorize(this.#tenant, ...args));
  }

  // Tenant skills
  upsertSkill(...args: TenantArgs<typeof skills.upsertSkill>) {
    return runTenantRpc(() => skills.upsertSkill(this.#tenant, ...args));
  }
  listSkills(...args: TenantArgs<typeof skills.listSkills>) {
    return runTenantRpc(() => skills.listSkills(this.#tenant, ...args));
  }
  getSkill(...args: TenantArgs<typeof skills.getSkill>) {
    return runTenantRpc(() => skills.getSkill(this.#tenant, ...args));
  }
  deleteSkill(...args: TenantArgs<typeof skills.deleteSkill>) {
    return runTenantRpc(() => skills.deleteSkill(this.#tenant, ...args));
  }
  resolveSkills(...args: TenantArgs<typeof skills.resolveSkills>) {
    return runTenantRpc(() => skills.resolveSkills(this.#tenant, ...args));
  }

  // Repository registry
  createRepo(...args: TenantArgs<typeof repos.createRepo>) {
    return runTenantRpc(() => repos.createRepo(this.#tenant, ...args));
  }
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
  getRepo(...args: TenantArgs<typeof repos.getRepo>) {
    return runTenantRpc(() => repos.getRepo(this.#tenant, ...args));
  }
  updateRepoCommit(...args: TenantArgs<typeof repos.updateRepoCommit>) {
    return runTenantRpc(() => repos.updateRepoCommit(this.#tenant, ...args));
  }
  deleteRepo(...args: TenantArgs<typeof repos.deleteRepo>) {
    return runTenantRpc(() => repos.deleteRepo(this.#tenant, ...args));
  }

  // Webhooks
  createWebhook(...args: TenantArgs<typeof webhooks.createWebhook>) {
    return runTenantRpc(() => webhooks.createWebhook(this.#tenant, ...args));
  }
  listWebhooks() {
    return runTenantRpc(() => webhooks.listWebhooks(this.#tenant));
  }
  updateWebhook(...args: TenantArgs<typeof webhooks.updateWebhook>) {
    return runTenantRpc(() => webhooks.updateWebhook(this.#tenant, ...args));
  }
  recordWebhookDeliveries(...args: TenantArgs<typeof webhooks.recordWebhookDeliveries>) {
    return runTenantRpc(() => webhooks.recordWebhookDeliveries(this.#tenant, ...args));
  }
  listEnabledWebhookTargets() {
    return runTenantRpc(() => webhooks.listEnabledWebhookTargets(this.#tenant));
  }
  getWebhookTarget(...args: TenantArgs<typeof webhooks.getWebhookTarget>) {
    return runTenantRpc(() => webhooks.getWebhookTarget(this.#tenant, ...args));
  }
  deleteWebhook(...args: TenantArgs<typeof webhooks.deleteWebhook>) {
    return runTenantRpc(() => webhooks.deleteWebhook(this.#tenant, ...args));
  }

  // Channels and routing
  createRoutedChannel(...args: TenantArgs<typeof channels.createRoutedChannel>) {
    return runTenantRpc(() => channels.createRoutedChannel(this.#tenant, ...args));
  }
  deleteRoutedChannel(...args: TenantArgs<typeof channels.deleteRoutedChannel>) {
    return runTenantRpc(() => channels.deleteRoutedChannel(this.#tenant, ...args));
  }
  createChannel(...args: TenantArgs<typeof channels.createChannel>) {
    return runTenantRpc(() => channels.createChannel(this.#tenant, ...args));
  }
  listChannels() {
    return runTenantRpc(() => channels.listChannels(this.#tenant));
  }
  getChannel(...args: TenantArgs<typeof channels.getChannel>) {
    return runTenantRpc(() => channels.getChannel(this.#tenant, ...args));
  }
  getChannelInternal(...args: TenantArgs<typeof channels.getChannelInternal>) {
    return runTenantRpc(() => channels.getChannelInternal(this.#tenant, ...args));
  }
  getChannelRuntime(...args: TenantArgs<typeof channels.getChannelRuntime>) {
    return runTenantRpc(() => channels.getChannelRuntime(this.#tenant, ...args));
  }
  updateChannel(...args: TenantArgs<typeof channels.updateChannel>) {
    return runTenantRpc(() => channels.updateChannel(this.#tenant, ...args));
  }
  replaceChannelSecret(...args: TenantArgs<typeof channels.replaceChannelSecret>) {
    return runTenantRpc(() => channels.replaceChannelSecret(this.#tenant, ...args));
  }
  setChannelOwner(...args: TenantArgs<typeof channels.setChannelOwner>) {
    return runTenantRpc(() => channels.setChannelOwner(this.#tenant, ...args));
  }
  setChannelStatus(...args: TenantArgs<typeof channels.setChannelStatus>) {
    return runTenantRpc(() => channels.setChannelStatus(this.#tenant, ...args));
  }
  channelAgentsSupported() {
    return runTenantRpc(() => channels.channelAgentsSupported(this.#tenant));
  }
  setChannelAgent(...args: TenantArgs<typeof channels.setChannelAgent>) {
    return runTenantRpc(() => channels.setChannelAgent(this.#tenant, ...args));
  }
  deleteChannel(...args: TenantArgs<typeof channels.deleteChannel>) {
    return runTenantRpc(() => channels.deleteChannel(this.#tenant, ...args));
  }
  claimChannelDelivery(...args: TenantArgs<typeof channels.claimChannelDelivery>) {
    return runTenantRpc(() => channels.claimChannelDelivery(this.#tenant, ...args));
  }
  releaseChannelDelivery(...args: TenantArgs<typeof channels.releaseChannelDelivery>) {
    return runTenantRpc(() => channels.releaseChannelDelivery(this.#tenant, ...args));
  }
  registerChannelRoute(...args: TenantArgs<typeof channels.registerChannelRoute>) {
    return runTenantRpc(() => channels.registerChannelRoute(this.#tenant, ...args));
  }
  resolveChannelRoute(...args: TenantArgs<typeof channels.resolveChannelRoute>) {
    return runTenantRpc(() => channels.resolveChannelRoute(this.#tenant, ...args));
  }
  registerChannelEmailRoute(...args: TenantArgs<typeof channels.registerChannelEmailRoute>) {
    return runTenantRpc(() => channels.registerChannelEmailRoute(this.#tenant, ...args));
  }
  resolveChannelEmailRoute(...args: TenantArgs<typeof channels.resolveChannelEmailRoute>) {
    return runTenantRpc(() => channels.resolveChannelEmailRoute(this.#tenant, ...args));
  }
  deleteChannelEmailRoutes(...args: TenantArgs<typeof channels.deleteChannelEmailRoutes>) {
    return runTenantRpc(() => channels.deleteChannelEmailRoutes(this.#tenant, ...args));
  }
  deleteChannelRoute(...args: TenantArgs<typeof channels.deleteChannelRoute>) {
    return runTenantRpc(() => channels.deleteChannelRoute(this.#tenant, ...args));
  }

  // Voice and ElevenLabs indexes
  reserveVoiceCall(...args: TenantArgs<typeof voice.reserveVoiceCall>) {
    return runTenantRpc(() => voice.reserveVoiceCall(this.#tenant, ...args));
  }
  updateVoiceCallIndex(...args: TenantArgs<typeof voice.updateVoiceCallIndex>) {
    return runTenantRpc(() => voice.updateVoiceCallIndex(this.#tenant, ...args));
  }
  listVoiceCallIds(...args: TenantArgs<typeof voice.listVoiceCallIds>) {
    return runTenantRpc(() => voice.listVoiceCallIds(this.#tenant, ...args));
  }
  getElevenLabsWebhook(...args: TenantArgs<typeof voice.getElevenLabsWebhook>) {
    return runTenantRpc(() => voice.getElevenLabsWebhook(this.#tenant, ...args));
  }
  putElevenLabsWebhook(...args: TenantArgs<typeof voice.putElevenLabsWebhook>) {
    return runTenantRpc(() => voice.putElevenLabsWebhook(this.#tenant, ...args));
  }
  findElevenLabsAgent(...args: TenantArgs<typeof voice.findElevenLabsAgent>) {
    return runTenantRpc(() => voice.findElevenLabsAgent(this.#tenant, ...args));
  }
  putElevenLabsAgent(...args: TenantArgs<typeof voice.putElevenLabsAgent>) {
    return runTenantRpc(() => voice.putElevenLabsAgent(this.#tenant, ...args));
  }
  getElevenLabsAgentById(...args: TenantArgs<typeof voice.getElevenLabsAgentById>) {
    return runTenantRpc(() => voice.getElevenLabsAgentById(this.#tenant, ...args));
  }
  deleteElevenLabsAgent(...args: TenantArgs<typeof voice.deleteElevenLabsAgent>) {
    return runTenantRpc(() => voice.deleteElevenLabsAgent(this.#tenant, ...args));
  }
  listElevenLabsCache() {
    return runTenantRpc(() => voice.listElevenLabsCache(this.#tenant));
  }
  clearElevenLabsCache(...args: TenantArgs<typeof voice.clearElevenLabsCache>) {
    return runTenantRpc(() => voice.clearElevenLabsCache(this.#tenant, ...args));
  }
  upsertElevenLabsConversation(...args: TenantArgs<typeof voice.upsertElevenLabsConversation>) {
    return runTenantRpc(() => voice.upsertElevenLabsConversation(this.#tenant, ...args));
  }
  findElevenLabsConversation(...args: TenantArgs<typeof voice.findElevenLabsConversation>) {
    return runTenantRpc(() => voice.findElevenLabsConversation(this.#tenant, ...args));
  }

  // Ops registry and aggregates
  registerOpsTenant(...args: TenantArgs<typeof ops.registerOpsTenant>) {
    return runTenantRpc(() => ops.registerOpsTenant(this.#tenant, ...args));
  }
  listOpsTenants() {
    return runTenantRpc(() => ops.listOpsTenants(this.#tenant));
  }
  opsRollupSupport() {
    return runTenantRpc(() => ops.opsRollupSupport(this.#tenant));
  }
  getOpsRollup(...args: TenantArgs<typeof ops.getOpsRollup>) {
    return runTenantRpc(() => ops.getOpsRollup(this.#tenant, ...args));
  }
  getOpsSnapshot(...args: TenantArgs<typeof ops.getOpsSnapshot>) {
    return runTenantRpc(() => ops.getOpsSnapshot(this.#tenant, ...args));
  }
  updateTenantLimits(...args: TenantArgs<typeof ops.updateTenantLimits>) {
    return runTenantRpc(() => ops.updateTenantLimits(this.#tenant, ...args));
  }
  recordOpsRead(...args: TenantArgs<typeof ops.recordOpsRead>) {
    return runTenantRpc(() => ops.recordOpsRead(this.#tenant, ...args));
  }
  listOpsAudit(...args: TenantArgs<typeof ops.listOpsAudit>) {
    return runTenantRpc(() => ops.listOpsAudit(this.#tenant, ...args));
  }

  // Funding alerts
  getFundingHeadroom(...args: TenantArgs<typeof funding.getFundingHeadroom>) {
    return runTenantRpc(() => funding.getFundingHeadroom(this.#tenant, ...args));
  }
  claimCustomerAttentionAlert(...args: TenantArgs<typeof funding.claimCustomerAttentionAlert>) {
    return runTenantRpc(() => funding.claimCustomerAttentionAlert(this.#tenant, ...args));
  }
  claimNewCustomerAlerts(...args: TenantArgs<typeof ops.claimNewCustomerAlerts>) {
    return runTenantRpc(() => ops.claimNewCustomerAlerts(this.#tenant, ...args));
  }
  checkFundingAlerts(...args: TenantArgs<typeof funding.checkFundingAlerts>) {
    return runTenantRpc(() => funding.checkFundingAlerts(this.#tenant, ...args));
  }
  noteFundingBlocked(...args: TenantArgs<typeof funding.noteFundingBlocked>) {
    return runTenantRpc(() => funding.noteFundingBlocked(this.#tenant, ...args));
  }
}
