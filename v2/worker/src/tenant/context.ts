import type { AutoTopUp, AutoTopUpAuth } from "../auto-top-up.ts";
import type { AbuseStatus, TenantAbuseControls } from "../abuse-controls.ts";
import type { VaultOAuthTokenResult } from "../compat/vault-oauth.ts";
import type { AlarmJobs } from "../lib/alarm-jobs.ts";
import type { TenantDO } from "../tenant-do.ts";
import type { Env } from "../types.ts";
import type * as abuse from "./abuse.ts";
import type * as accounts from "./accounts.ts";
import type * as agents from "./agents.ts";
import type * as channels from "./channels.ts";
import type * as compat from "./compat.ts";
import type * as keys from "./keys.ts";
import type * as ledger from "./ledger.ts";
import type * as ops from "./ops.ts";
import type * as runtime from "./runtime.ts";
import type * as voice from "./voice.ts";

/**
 * The TenantDO instance as the functions in `tenant/*` see it: its public methods, plus the protected and private
 * members the class keeps. Every function takes it as `t`; the class passes itself (`tenant(this)` in
 * `tenant-do.ts`). Every method, private ones included, stays on the class as a one-line delegator and is called
 * through `t`, so a subclass override or a test that replaces one on an instance still takes effect.
 */
export type Tenant = Omit<TenantDO, never> & TenantInternals;

/** A module function `(t, ...args) => R` as the method `(...args) => R` the class delegates to it. */
type Method<F> = F extends (t: Tenant, ...args: infer A) => infer R ? (...args: A) => R : never;

export interface TenantInternals {
  readonly ctx: DurableObjectState;
  readonly env: Env;
  readonly autoTopUp: AutoTopUp;
  canEnableCharges(auth: AutoTopUpAuth): boolean;
  schemaReady: boolean;
  readonly alarmJobs: AlarmJobs;
  /** Jobs running in this isolate, with the earliest time a caller asked for while each ran. */
  readonly runningJobs: Map<string, number | null>;
  abuseState?: TenantAbuseControls;
  abuseInventoryStep?: Promise<{done:boolean;phase:string;objects:number;bytes:number;skipped:number;status:AbuseStatus}>;
  textRunSchemaReady: boolean;
  voiceSchemaReady: boolean;
  consoleAccountsSchemaReady: boolean;
  scanLoginSchemaReady: boolean;
  firstApiKeyRunKnown: boolean;
  /** The abuse identity kind, once known, for a legacy console key (`recordFirstApiKeyRun`). */
  legacyKeyIdentityKind?: "self_serve" | "operator_made" | "operator";
  lastKeyTouchAt: Map<string, number>;
  channelMutation: Promise<unknown>;
  /** Vault OAuth refreshes running in this object, one per credential (`compat/vault-oauth.ts`). */
  readonly vaultOAuthInFlight: Map<string, Promise<VaultOAuthTokenResult>>;
  // Private and protected methods (tenant-do.ts keeps a delegator for each):
  ensureSql: Method<typeof runtime.ensureSql>;
  ensureAgentKeyFolded: Method<typeof runtime.ensureAgentKeyFolded>;
  ensureOpsAggregates: Method<typeof ops.ensureOpsAggregates>;
  backfillOpsAggregates: Method<typeof ops.backfillOpsAggregates>;
  pruneUsageLedger: Method<typeof ledger.pruneUsageLedger>;
  neverInitialized: Method<typeof runtime.neverInitialized>;
  readProfileOrNull: Method<typeof accounts.readProfileOrNull>;
  requireProfile: Method<typeof accounts.requireProfile>;
  recordFirstApiKeyRun: Method<typeof accounts.recordFirstApiKeyRun>;
  pruneExpiredLeases: Method<typeof agents.pruneExpiredLeases>;
  countBusyAgents: Method<typeof agents.countBusyAgents>;
  readStarterCredit: Method<typeof ledger.readStarterCredit>;
  starterOnly: Method<typeof ledger.starterOnly>;
  starterModelSettings: Method<typeof ledger.starterModelSettings>;
  abuseControls: Method<typeof abuse.abuseControls>;
  ensureAbuseIdentity: Method<typeof abuse.ensureAbuseIdentity>;
  scheduleAbuseStorageMaintenance: Method<typeof abuse.scheduleAbuseStorageMaintenance>;
  abuseStorageMaintenanceAt: Method<typeof abuse.abuseStorageMaintenanceAt>;
  scheduleJob: Method<typeof runtime.scheduleJob>;
  makeAlarmJobsDue: Method<typeof runtime.makeAlarmJobsDue>;
  inventoryAbuseStorageStep: Method<typeof abuse.inventoryAbuseStorageStep>;
  ensureAbuseWorkflowTable: Method<typeof abuse.ensureAbuseWorkflowTable>;
  abuseWorkflowRef: Method<typeof abuse.abuseWorkflowRef>;
  runningAbuseRecovery: Method<typeof abuse.runningAbuseRecovery>;
  latestAbuseEventId: Method<typeof abuse.latestAbuseEventId>;
  startAbuseStop: Method<typeof abuse.startAbuseStop>;
  deliverAbuseAlerts: Method<typeof abuse.deliverAbuseAlerts>;
  runAlarmJob: Method<typeof runtime.runAlarmJob>;
  nextCompatTimerAt: Method<typeof compat.nextCompatTimerAt>;
  adoptLegacyAutomationSchedules: Method<typeof compat.adoptLegacyAutomationSchedules>;
  fireCompatTimers: Method<typeof compat.fireCompatTimers>;
  ensurePendingCostTable: Method<typeof ledger.ensurePendingCostTable>;
  alertUnresolvedCost: Method<typeof ledger.alertUnresolvedCost>;
  resolvePendingCosts: Method<typeof ledger.resolvePendingCosts>;
  pendingCostRetryBaseMs: Method<typeof ledger.pendingCostRetryBaseMs>;
  abuseAlarm: Method<typeof abuse.abuseAlarm>;
  activeApiKeySync: Method<typeof keys.activeApiKeySync>;
  verifyApiKeySync: Method<typeof keys.verifyApiKeySync>;
  verifyAgentTokenSync: Method<typeof keys.verifyAgentTokenSync>;
  insertApiKey: Method<typeof keys.insertApiKey>;
  openProviderCredentials: Method<typeof keys.openProviderCredentials>;
  billingSummarySync: Method<typeof ledger.billingSummarySync>;
  selfServeCap: Method<typeof ledger.selfServeCap>;
  addCreditsSync: Method<typeof ledger.addCreditsSync>;
  readInfraCreditSync: Method<typeof ledger.readInfraCreditSync>;
  infraCreditRemainingSync: Method<typeof ledger.infraCreditRemainingSync>;
  applyInfraCreditGrantSync: Method<typeof ledger.applyInfraCreditGrantSync>;
  ensureInfraCreditImported: Method<typeof ledger.ensureInfraCreditImported>;
  acquireSlotSync: Method<typeof agents.acquireSlotSync>;
  openBrowserSessionCount: Method<typeof agents.openBrowserSessionCount>;
  normalizeDefinitionConfig: Method<typeof agents.normalizeDefinitionConfig>;
  definitionForRpc: Method<typeof agents.definitionForRpc>;
  compatPutSync: Method<typeof compat.compatPutSync>;
  vaultCredentialCasSync: Method<typeof compat.vaultCredentialCasSync>;
  findSealedProviderRow: Method<typeof keys.findSealedProviderRow>;
  resolveAgentSync: Method<typeof agents.resolveAgentSync>;
  prepareAgentUpsert: Method<typeof agents.prepareAgentUpsert>;
  prefetchProvider: Method<typeof agents.prefetchProvider>;
  readAgentStatusCounts: Method<typeof ops.readAgentStatusCounts>;
  readAgentFailures24h: Method<typeof ops.readAgentFailures24h>;
  disableAgentChannelsSync: Method<typeof agents.disableAgentChannelsSync>;
  webhookView: Method<typeof channels.webhookView>;
  webhookTarget: Method<typeof channels.webhookTarget>;
  serializeChannelMutation<T>(operation: () => Promise<T>): Promise<T>;
  readChannelRow: Method<typeof channels.readChannelRow>;
  readSealedChannelRow: Method<typeof channels.readSealedChannelRow>;
  ensureVoiceTables: Method<typeof voice.ensureVoiceTables>;
  ensureScanLoginTables: Method<typeof accounts.ensureScanLoginTables>;
  scanLoginAccountStatus: Method<typeof accounts.scanLoginAccountStatus>;
  readScanLoginAccount: Method<typeof accounts.readScanLoginAccount>;
  ensureConsoleAccountTables: Method<typeof accounts.ensureConsoleAccountTables>;
  readConsoleAccountById: Method<typeof accounts.readConsoleAccountById>;
  consoleOAuthKey: Method<typeof accounts.consoleOAuthKey>;
  saveConsoleIdentityProof: Method<typeof accounts.saveConsoleIdentityProof>;
  assertConsoleOAuthLink: Method<typeof accounts.assertConsoleOAuthLink>;
  saveConsoleIdentity: Method<typeof accounts.saveConsoleIdentity>;
  findConsoleAccountByIdentityKeys: Method<typeof accounts.findConsoleAccountByIdentityKeys>;
  opsWindowStats: Method<typeof ops.opsWindowStats>;
  recordOpsAuditSync: Method<typeof ops.recordOpsAuditSync>;
  isOperatorTenantSync: Method<typeof ledger.isOperatorTenantSync>;
  fundingHeadroomSync: Method<typeof ledger.fundingHeadroomSync>;
  claimFundingAlertSync: Method<typeof ledger.claimFundingAlertSync>;
  firstApiRunSync: Method<typeof accounts.firstApiRunSync>;
}
