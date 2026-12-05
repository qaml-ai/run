import type { AsyncLocalStorage } from "node:async_hooks";
import type { Registry } from "@earendil-works/pi-durable";
import type { BrowserSessionManager } from "../browser-session/engine.ts";
import type { SkillRecord } from "../skills.ts";
import type { PiAgentEngine, PiAgentHost } from "./agent-engine.ts";
import type { TmpScratchEntry } from "./camelfs-env.ts";
import type { ActiveRunTracker } from "./engine-shared.ts";
import type { PiHarnessHost } from "./harness-host.ts";
import type { buildPiModels } from "./models.ts";
import type * as billing from "./engine-billing.ts";
import type * as compaction from "./engine-compaction.ts";
import type * as extensions from "./engine-extensions.ts";
import type * as history from "./engine-history.ts";
import type * as models from "./engine-models.ts";
import type * as runTracker from "./engine-run-tracker.ts";
import type * as runs from "./engine-runs.ts";
import type * as steps from "./engine-steps.ts";

/**
 * The PiAgentEngine instance as the functions in `pi/engine-*` see it: its public members, plus the private ones
 * the class keeps. Every function takes it as `t`; the class passes itself (`engine(this)` in `agent-engine.ts`).
 * Every method, private ones included, stays on the class as a one-line delegator and is called through `t`, so a
 * test that replaces one on an instance or the prototype still takes effect.
 */
export type Engine = Omit<PiAgentEngine, never> & EngineInternals;

/** A module function `(t, ...args) => R` as the method `(...args) => R` the class delegates to it. */
type Method<F> = F extends (t: Engine, ...args: infer A) => infer R ? (...args: A) => R : never;

export interface EngineInternals {
  readonly harness: PiHarnessHost;
  readonly host: PiAgentHost;
  readonly registry: Registry;
  modelsNeedRefresh: boolean;
  currentModelId: string;
  currentModels: Awaited<ReturnType<typeof buildPiModels>> | null;
  readonly standaloneTool: AsyncLocalStorage<boolean>;
  activeTracker: ActiveRunTracker | null;
  /** Compaction tasks whose bounded summary failed and declined (`onCompactionFailed`), read by idle and manual compaction. */
  readonly failedCompactions: Map<number, { reason: string; message: string }>;
  /** Inputs whose answer is being delivered to pi in this isolate (respondToInput). */
  readonly answeringInputs: Set<string>;
  rootReady: boolean;
  historyIndexesReady: boolean;
  installedCustomFingerprint: string;
  installedMcpFingerprint: string;
  /** The MCP server list the installed `camelrun-mcp` tools were discovered from (set even when discovery failed). */
  mcpToolsFingerprint: string;
  lastAppliedAgentConfigFp: string;
  readonly tmpEntries: Map<string, TmpScratchEntry>;
  readonly activeBillingWork: Set<Promise<unknown>>;
  resolvedSkillsCache: { key: string; skills: SkillRecord[]; expiresAt: number } | null;
  blockedImagesCache: Set<string> | null;
  /** A workspace VM prewarm in flight (`prewarmVm`), awaited by the next bash command. Never rejects. */
  vmPrewarm: Promise<void> | null;
  /** How the last prewarm booted its VM, until its first command reports it (`takePrewarmBootSource`). */
  prewarmBootSource: import("../types.ts").VmBootSource | null;
  /** Until when this agent's VM is known to be up (a prewarm or a command); prewarms skip until then. */
  vmWarmUntil: number;
  historyTablesReady: boolean;
  browserSessionManager: BrowserSessionManager | null;
  /** Kept in the class: it calls the imported `accrueAgentTime` of the same name. */
  accrueAgentTime(tracker: ActiveRunTracker, now?: number): void;
  // Private methods (agent-engine.ts keeps a delegator for each):
  getBlockedImagesStore: Method<typeof extensions.getBlockedImagesStore>;
  historyPager: Method<typeof history.historyPager>;
  historySql: Method<typeof history.historySql>;
  prepareHistoryIndex: Method<typeof history.prepareHistoryIndex>;
  getRootConversation: Method<typeof history.getRootConversation>;
  getOrRehydrateActiveTracker: Method<typeof runTracker.getOrRehydrateActiveTracker>;
  rehydrateTracker: Method<typeof runTracker.rehydrateTracker>;
  trackBillingWork<T>(work: Promise<T>): Promise<T>;
  getResolvedSkills: Method<typeof extensions.getResolvedSkills>;
  updateRepoCommit: Method<typeof extensions.updateRepoCommit>;
  buildExecutionEnv: Method<typeof extensions.buildExecutionEnv>;
  resolveSandboxEnvironment: Method<typeof extensions.resolveSandboxEnvironment>;
  provisionRepoEarly: Method<typeof extensions.provisionRepoEarly>;
  recordFilesChanged: Method<typeof billing.recordFilesChanged>;
  renewConcurrencySlotIfDue: Method<typeof billing.renewConcurrencySlotIfDue>;
  renewConcurrencySlotForCommand: Method<typeof billing.renewConcurrencySlotForCommand>;
  recordVmBillableMs: Method<typeof billing.recordVmBillableMs>;
  enqueueToolUsageEvent: Method<typeof billing.enqueueToolUsageEvent>;
  recordWebSearch: Method<typeof billing.recordWebSearch>;
  recordBrowserUsage: Method<typeof billing.recordBrowserUsage>;
  enqueueSessionUsageEvent: Method<typeof billing.enqueueSessionUsageEvent>;
  sessionUsageIdentity: Method<typeof billing.sessionUsageIdentity>;
  toolTracker: Method<typeof billing.toolTracker>;
  toolKeyScope: Method<typeof billing.toolKeyScope>;
  admitPaidTool: Method<typeof billing.admitPaidTool>;
  browserProviderFor: Method<typeof billing.browserProviderFor>;
  cdpEndpointFor: Method<typeof billing.cdpEndpointFor>;
  searchCredentials: Method<typeof billing.searchCredentials>;
  reservedDelegatedCostUsd: Method<typeof billing.reservedDelegatedCostUsd>;
  serializeStreamProgress: Method<typeof runTracker.serializeStreamProgress>;
  runHasParkedWaits: Method<typeof runTracker.runHasParkedWaits>;
  persistTrackerProgress: Method<typeof runTracker.persistTrackerProgress>;
  persistStreamProgress: Method<typeof runTracker.persistStreamProgress>;
  buildCustomAndWebExtension: Method<typeof extensions.buildCustomAndWebExtension>;
  buildCodemodeFsGlobals: Method<typeof extensions.buildCodemodeFsGlobals>;
  ensureExtensionsInstalled: Method<typeof extensions.ensureExtensionsInstalled>;
  warnImagesOmitted: Method<typeof extensions.warnImagesOmitted>;
  ensureMcpExtensionReady: Method<typeof extensions.ensureMcpExtensionReady>;
  resolveEnabledTools: Method<typeof extensions.resolveEnabledTools>;
  assertPlatformLlmCredits: Method<typeof billing.assertPlatformLlmCredits>;
  assertVmComputeCredits: Method<typeof billing.assertVmComputeCredits>;
  buildAgentChange: Method<typeof models.buildAgentChange>;
  agentChangeFingerprint: Method<typeof models.agentChangeFingerprint>;
  activeRunRow: Method<typeof models.activeRunRow>;
  activeRunMaxTurns: Method<typeof models.activeRunMaxTurns>;
  syncConversationConfig: Method<typeof models.syncConversationConfig>;
  owePendingCost: Method<typeof billing.owePendingCost>;
  handleBillingUsage: Method<typeof billing.handleBillingUsage>;
  handleInputRequired: Method<typeof runs.handleInputRequired>;
  handleInputCancelled: Method<typeof runs.handleInputCancelled>;
  findMostRecentActiveRunId: Method<typeof runs.findMostRecentActiveRunId>;
  pinLegacyModel: Method<typeof models.pinLegacyModel>;
  refreshModels: Method<typeof models.refreshModels>;
  buildUserInputWithFiles: Method<typeof models.buildUserInputWithFiles>;
  latestRootEntryId: Method<typeof runTracker.latestRootEntryId>;
  refreshRunSubmission: Method<typeof runTracker.refreshRunSubmission>;
  observeFollowingRun: Method<typeof runTracker.observeFollowingRun>;
  isBeforeFollowingRun: Method<typeof runTracker.isBeforeFollowingRun>;
  addToolStart: Method<typeof runTracker.addToolStart>;
  addToolEnd: Method<typeof runTracker.addToolEnd>;
  signalThinking: Method<typeof runTracker.signalThinking>;
  broadcastRunProgress: Method<typeof runTracker.broadcastRunProgress>;
  startGenerationAttempt: Method<typeof runTracker.startGenerationAttempt>;
  appendGenerationText: Method<typeof runTracker.appendGenerationText>;
  processCommittedEntry: Method<typeof runTracker.processCommittedEntry>;
  syncRunEntriesFromPi: Method<typeof runTracker.syncRunEntriesFromPi>;
  processLiveProgress: Method<typeof runTracker.processLiveProgress>;
  startWatchForTracker: Method<typeof runTracker.startWatchForTracker>;
  countRunModelResponses: Method<typeof runTracker.countRunModelResponses>;
  reattachActiveTracker: Method<typeof runTracker.reattachActiveTracker>;
  trackSubmissionSettlement: Method<typeof runTracker.trackSubmissionSettlement>;
  owe: Method<typeof billing.owe>;
  flushSettlement: Method<typeof billing.flushSettlement>;
  gradeFinalAnswer: Method<typeof runTracker.gradeFinalAnswer>;
  finishTrackedRun: Method<typeof runTracker.finishTrackedRun>;
  finalizeAbortedInputs: Method<typeof runs.finalizeAbortedInputs>;
  stopActiveTrackerForAbort: Method<typeof runs.stopActiveTrackerForAbort>;
  raiseCmaThreadCreated: Method<typeof runs.raiseCmaThreadCreated>;
  resumeRunAfterInput: Method<typeof runs.resumeRunAfterInput>;
  compactionFailure: Method<typeof compaction.compactionFailure>;
  hasPiRootConversation: Method<typeof history.hasPiRootConversation>;
  recordRunRepoCommit: Method<typeof history.recordRunRepoCommit>;
  recordEntryMeta: Method<typeof history.recordEntryMeta>;
  loadEntryMetaFor: Method<typeof history.loadEntryMetaFor>;
  runSandboxCommand: Method<typeof steps.runSandboxCommand>;
  oweDreamCompletion: Method<typeof compaction.oweDreamCompletion>;
}
