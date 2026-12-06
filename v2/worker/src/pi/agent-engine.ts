import { AsyncLocalStorage } from "node:async_hooks";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createRegistry, Harness, type AgentChange, type Conversation, type EntryId, type EntryRecord, type Extension, type LiveState, type Registry, type UserInput } from "@earendil-works/pi-durable";
import type { CodemodeGlobal } from "@earendil-works/pi-durable/codemode";
import { cdpEndpointFromRecord, type BrowserProvider, type BrowserUsage } from "../browser.ts";
import type { BrowserSessionManager } from "../browser-session/engine.ts";
import type { SessionBill } from "../browser-session/manager.ts";
import type { SessionUsageIdentity } from "../browser-session/store.ts";
import { randomId } from "../crypto.ts";
import type { SkillRecord } from "../skills.ts";
import { ApiError, type AgentConfig, type RunErrorShape, type RunFile, type RunRecord, type RunUsage, type StartRunHints, type StoredMessage, type StoredRunFile, type ToolCallSummary } from "../types.ts";
import type { TmpScratchEntry } from "./camelfs-env.ts";
import type { OutputGrade } from "./output-grader.ts";
import type { OwedSettlement } from "./settlement-outbox.ts";
import type { VmEnvironment } from "../camelfs/container-do.ts";
import type { VmSize } from "../lib/vm-size.ts";
import type { SearchCredentialResolver, SearchOutcome } from "./web-search.ts";
import type { BillingUsageEvent, HumanInputRequiredEvent } from "./extensions.ts";
import { PiHarnessHost } from "./harness-host.ts";
import { historyIndexStats, type HistorySql } from "./history-core.ts";
import type { EntryPager } from "./history-index.ts";
import type { LegacyCompactionRow, MappedHistoryResult } from "./migrate.ts";
import { buildPiModels, accrueAgentTime, completePiModel, getModelContextWindow, PI_COMPACT_RESERVE_TOKENS, compactReserveTokens, type BlockedImagesStore } from "./models.ts";
import { parsePiModelRef } from "../model-ids.ts";
import { approvalListMatches } from "../lib/approval.ts";
import { type ActiveRunRow, type ActiveRunTracker, BG, FORK_PAGE_BYTES, FORK_PAGE_ENTRIES, type ForkEntryMeta, type ForkPage, type ForkPlan, type PiAgentHost, type RunProgressEvent } from "./engine-shared.ts";
import type { Engine } from "./engine-context.ts";
import * as billing from "./engine-billing.ts";
import * as compaction from "./engine-compaction.ts";
import * as extensions from "./engine-extensions.ts";
import * as history from "./engine-history.ts";
import * as models from "./engine-models.ts";
import * as runTracker from "./engine-run-tracker.ts";
import * as runs from "./engine-runs.ts";
import * as steps from "./engine-steps.ts";

export { approvalListMatches };
export { type ForkEntryMeta, type ForkPlan, type ForkPage, type PiPendingInputMetadata, type PiAgentHost } from "./engine-shared.ts";
export { SLOT_RELEASE_JOB_FN } from "./engine-runs.ts";

function engine(self: PiAgentEngine): Engine {
  return self as unknown as Engine;
}

export class PiAgentEngine {
  readonly harness: PiHarnessHost;

  private readonly host: PiAgentHost;
  private readonly registry: Registry = createRegistry();
  private modelsNeedRefresh = false;
  private currentModelId!: string; // Installed together with currentModels, before the harness opens.
  private currentModels: Awaited<ReturnType<typeof buildPiModels>> | null = null;
  // Workflow tool steps may run while this agent also has a parked or running model turn.
  private readonly standaloneTool = new AsyncLocalStorage<boolean>();
  private activeTracker: ActiveRunTracker | null = null;
  /** Compaction tasks whose bounded summary failed and declined (`onCompactionFailed`), read by idle and manual compaction. */
  private readonly failedCompactions = new Map<number, { reason: string; message: string }>();
  /** Inputs whose answer is being delivered to pi in this isolate (respondToInput). */
  private readonly answeringInputs = new Set<string>();
  private rootReady = false;
  private historyIndexesReady = false;
  private installedCustomFingerprint = "";
  private installedMcpFingerprint = "";
  /** The MCP server list the installed `camelrun-mcp` tools were discovered from (set even when discovery failed). */
  private mcpToolsFingerprint = "";
  private lastAppliedAgentConfigFp = "";
  private readonly tmpEntries = new Map<string, TmpScratchEntry>();
  private readonly activeBillingWork = new Set<Promise<unknown>>();
  private resolvedSkillsCache: { key: string; skills: SkillRecord[]; expiresAt: number } | null = null;
  private blockedImagesCache: Set<string> | null = null;
  private vmPrewarm: Promise<void> | null = null;
  private prewarmBootSource: import("../types.ts").VmBootSource | null = null;
  private vmWarmUntil = 0;
  private getBlockedImagesStore(): BlockedImagesStore { return extensions.getBlockedImagesStore(engine(this)); }

  constructor(host: PiAgentHost) {
    this.host = host;
    this.harness = new PiHarnessHost({
      ctx: host.ctx,
      jobs: host.alarmJobs,
      isDestroying: () => host.isDestroying(),
      onIdle: () => host.scheduleNextAlarm(),
      onActive: () => void runTracker.reattachActiveTracker(engine(this)).catch(() => {}),
      kv: {
        get: (k) => host.ctx.storage.sql.exec<{ v: string }>("SELECT v FROM runtime_kv WHERE k = ?1", k).toArray()[0]?.v,
        set: (k, v) => void host.ctx.storage.sql.exec("INSERT OR REPLACE INTO runtime_kv (k, v) VALUES (?1, ?2)", k, v),
        delete: (k) => void host.ctx.storage.sql.exec("DELETE FROM runtime_kv WHERE k = ?1", k),
      },
      onCrashLoop: (strikes) => host.failRunsForCrashLoop(strikes),
      open: async (storage, onWake) => {
        const cfg = this.host.getConfig();
        if (!this.currentModels || this.modelsNeedRefresh) {
          await this.refreshModels(cfg);
        }

        await this.ensureExtensionsInstalled(cfg);

        return Harness.open(
          storage,
          {
            models: () => this.currentModels!,
            registry: this.registry,
            onWake,
            settings: () => {
              const cur = this.host.readConfigOrNull();
              const override = cur?.compactThresholdTokens;
              if (typeof override === "number" && Number.isFinite(override) && override > 0) {
                const modelStr = this.currentModelId;
                const ref = parsePiModelRef(modelStr, this.host.env);
                const realContextWindow =
                  this.currentModels?.getModel(ref.provider, ref.modelId)?.contextWindow ??
                  getModelContextWindow(modelStr);
                if (!realContextWindow) {
                  throw new ApiError(400, "model_context_unknown", `Model '${modelStr}' has no declared context window`);
                }
                const minThreshold = 8_000;
                const maxThreshold = Math.max(minThreshold, Math.floor(realContextWindow * 0.8));
                const effectiveThreshold = Math.min(
                  maxThreshold,
                  Math.max(minThreshold, Math.floor(override)),
                );
                return {
                  compaction: {
                    enabled: true,
                    reserveTokens: Math.max(
                      PI_COMPACT_RESERVE_TOKENS,
                      realContextWindow - effectiveThreshold,
                    ),
                    keepRecentTokens: Math.min(12_000, Math.floor(effectiveThreshold / 2)),
                    backgroundTokens: Math.min(8_000, Math.floor(effectiveThreshold * 0.2)),
                  },
                  progress: { partialIntervalMs: 250, outputIntervalMs: 250, persistWithinMs: 30_000 },
                  afterFailedRun: "keep",
                  restartLimit: 25,
                };
              }
              // Compact at 85% of the window, not at window - 16k: a thread with no real usage yet (an imported
              // history, a long tool round) is only estimated, and dense text tokenizes past pi's estimate.
              const modelStr = this.currentModelId;
              let contextWindow: number | undefined;
              try {
                const ref = parsePiModelRef(modelStr, this.host.env);
                contextWindow = this.currentModels?.getModel(ref.provider, ref.modelId)?.contextWindow;
              } catch {
                contextWindow = undefined;
              }
              return {
                compaction: {
                  enabled: true,
                  ...(contextWindow && contextWindow > 0
                    ? { reserveTokens: compactReserveTokens(contextWindow) }
                    : {}),
                },
                progress: { partialIntervalMs: 250, outputIntervalMs: 250, persistWithinMs: 30_000 },
                afterFailedRun: "keep",
                restartLimit: 25,
              };
            },
            env: async () => this.buildExecutionEnv(),
          },
          BG,
        );
      },
    });
  }
  ensureStarted(): Promise<void> { return models.ensureStarted(engine(this)); }

  private historyTablesReady = false;
  historyEnabled(): boolean { return history.historyEnabled(engine(this)); }
  private historyPager(conv: Conversation): EntryPager { return history.historyPager(engine(this), conv); }
  private historySql(): HistorySql { return history.historySql(engine(this)); }

  historyIndexStats() {
    return historyIndexStats(this.historySql());
  }
  indexHistory(budgetMs: number) { return history.indexHistory(engine(this), budgetMs); }
  private prepareHistoryIndex() { return history.prepareHistoryIndex(engine(this)); }
  private getRootConversation(): Promise<Conversation | undefined> { return history.getRootConversation(engine(this)); }
  getActiveKeyScope(): string | null { return runTracker.getActiveKeyScope(engine(this)); }
  getActiveActor(): string | undefined { return runTracker.getActiveActor(engine(this)); }
  pausedInputRun(): { runId: string; actor: string | undefined; keyScope: string | null } | null { return runTracker.pausedInputRun(engine(this)); }
  hasActiveRunningTurn(): boolean { return runTracker.hasActiveRunningTurn(engine(this)); }
  getActiveRunOverlay(runId: string): {
    text: string;
    toolCalls: ToolCallSummary[];
    filesChanged: string[];
    usage: RunUsage;
  } | null { return runTracker.getActiveRunOverlay(engine(this), runId); }
  steerActiveRun(prompt: string, steerRunId: string, actor?: string): Promise<void> { return runTracker.steerActiveRun(engine(this), prompt, steerRunId, actor); }
  private getOrRehydrateActiveTracker(): ActiveRunTracker | null { return runTracker.getOrRehydrateActiveTracker(engine(this)); }
  private rehydrateTracker(row: ActiveRunRow): ActiveRunTracker { return runTracker.rehydrateTracker(engine(this), row); }
  private trackBillingWork<T>(work: Promise<T>): Promise<T> { return runTracker.trackBillingWork<T>(engine(this), work); }
  hasActiveSettlementWork(): boolean { return runTracker.hasActiveSettlementWork(engine(this)); }
  waitForActiveSettlement(): Promise<void> { return runTracker.waitForActiveSettlement(engine(this)); }
  dispose(): Promise<void> { return models.dispose(engine(this)); }
  private getResolvedSkills(): Promise<SkillRecord[]> { return extensions.getResolvedSkills(engine(this)); }
  private updateRepoCommit(tenantId: string, repoId: string, commit: string): Promise<void> { return extensions.updateRepoCommit(engine(this), tenantId, repoId, commit); }
  private buildExecutionEnv(opts?: {
    standaloneByok?: boolean;
    standaloneModel?: string;
    onStandaloneSettlement?: (promise: Promise<void>) => void;
    onBillableMs?: (billableMs: number) => void;
  }) { return extensions.buildExecutionEnv(engine(this), opts); }
  private resolveSandboxEnvironment(waitMs: number): Promise<VmEnvironment | null> { return extensions.resolveSandboxEnvironment(engine(this), waitMs); }
  private provisionRepoEarly(cfg: AgentConfig): void { return extensions.provisionRepoEarly(engine(this), cfg); }
  /** Boots the workspace VM ahead of the first bash command (`extensions.prewarmVm`); gated, fire-and-forget. */
  prewarmVm(cfg: AgentConfig, trigger: "run" | "upsert"): void { return extensions.prewarmVm(engine(this), cfg, trigger); }
  private recordFilesChanged(files: string[]): void { return billing.recordFilesChanged(engine(this), files); }
  private renewConcurrencySlotIfDue(tracker: ActiveRunTracker, needUntil = 0, now = Date.now()): void { return billing.renewConcurrencySlotIfDue(engine(this), tracker, needUntil, now); }
  private renewConcurrencySlotForCommand(timeoutS: number): void { return billing.renewConcurrencySlotForCommand(engine(this), timeoutS); }
  private recordVmBillableMs(billableMs: number, size: VmSize, standaloneByok?: boolean, standaloneModel?: string): Promise<void> { return billing.recordVmBillableMs(engine(this), billableMs, size, standaloneByok, standaloneModel); }
  private enqueueToolUsageEvent(cfg: AgentConfig, tracker: ActiveRunTracker, key: string, fields: Record<string, unknown> & { costUsd: number }): void { return billing.enqueueToolUsageEvent(engine(this), cfg, tracker, key, fields); }
  private recordWebSearch(outcome: Pick<SearchOutcome, "provider" | "billing" | "priceUsd" | "fallbackFrom">, callId: string, tracker: ActiveRunTracker | null): void { return billing.recordWebSearch(engine(this), outcome, callId, tracker); }
  private recordBrowserUsage(usage: BrowserUsage, callId: string, response = 0, session?: SessionBill): void { return billing.recordBrowserUsage(engine(this), usage, callId, response, session); }
  private enqueueSessionUsageEvent(cfg: AgentConfig, session: SessionBill, fields: { callId: string; costUsd: number } & Record<string, unknown>): void { return billing.enqueueSessionUsageEvent(engine(this), cfg, session, fields); }
  private sessionUsageIdentity(runId: string | null): SessionUsageIdentity | null { return billing.sessionUsageIdentity(engine(this), runId); }
  private toolTracker(): ActiveRunTracker | null { return billing.toolTracker(engine(this)); }
  private toolKeyScope(cfg: AgentConfig): string | null { return billing.toolKeyScope(engine(this), cfg); }
  private admitPaidTool(priceUsd = 0): Promise<void> { return billing.admitPaidTool(engine(this), priceUsd); }
  private browserProviderFor(cfg: AgentConfig): Promise<BrowserProvider> { return billing.browserProviderFor(engine(this), cfg); }
  private cdpEndpointFor(cfg: AgentConfig): Promise<ReturnType<typeof cdpEndpointFromRecord>> { return billing.cdpEndpointFor(engine(this), cfg); }

  private browserSessionManager: BrowserSessionManager | null = null;
  browserSessions(): BrowserSessionManager { return billing.browserSessions(engine(this)); }
  private searchCredentials(cfg: AgentConfig): SearchCredentialResolver { return billing.searchCredentials(engine(this), cfg); }
  private reservedDelegatedCostUsd(tracker: ActiveRunTracker): number { return billing.reservedDelegatedCostUsd(engine(this), tracker); }
  private serializeStreamProgress(tracker: ActiveRunTracker): string | null { return runTracker.serializeStreamProgress(engine(this), tracker); }

  /**
   * MONEY: adds the elapsed part of the open `running` segment to tracker.usage (agentMs and its cost in costUsd) and
   * moves the segment start forward. The usage and the new marker are always persisted together (persistTrackerProgress),
   * so a crash can lose at most the time since the last persist, never count a span twice.
   */
  private accrueAgentTime(tracker: ActiveRunTracker, now = Date.now()): void {
    if (tracker.settled || tracker.pausedForInput) return;
    tracker.agentSegStartedAt = accrueAgentTime(tracker.usage, tracker.agentSegStartedAt, now);
  }
  private runHasParkedWaits(runId: string): boolean { return runTracker.runHasParkedWaits(engine(this), runId); }
  syncAgentTimeToParks(runId: string): void { return runTracker.syncAgentTimeToParks(engine(this), runId); }
  private persistTrackerProgress(tracker: ActiveRunTracker): void { return runTracker.persistTrackerProgress(engine(this), tracker); }
  private persistStreamProgress(tracker: ActiveRunTracker, events: RunProgressEvent[]): boolean { return runTracker.persistStreamProgress(engine(this), tracker, events); }
  willPiggybackSlotRelease(runId: string): boolean { return Boolean(this.activeTracker && this.activeTracker.runId === runId && this.activeTracker.slotAcquired); }
  private buildCustomAndWebExtension(cfg: AgentConfig): Extension { return extensions.buildCustomAndWebExtension(engine(this), cfg); }
  private buildCodemodeFsGlobals(): CodemodeGlobal[] { return extensions.buildCodemodeFsGlobals(engine(this)); }
  private ensureExtensionsInstalled(cfg: AgentConfig): Promise<void> { return extensions.ensureExtensionsInstalled(engine(this), cfg); }
  private warnImagesOmitted(reasons: string[]): void { return extensions.warnImagesOmitted(engine(this), reasons); }
  private ensureMcpExtensionReady(cfg: AgentConfig): Promise<void> { return extensions.ensureMcpExtensionReady(engine(this), cfg); }
  private resolveEnabledTools(cfg: AgentConfig) { return extensions.resolveEnabledTools(engine(this), cfg); }
  resolveDefaultConfig(cfg: AgentConfig, defaultModel?: string): Promise<AgentConfig> { return extensions.resolveDefaultConfig(engine(this), cfg, defaultModel); }
  assertRunAdmission(cfg: AgentConfig, keyScope: string | null, hints?: StartRunHints): Promise<void> { return billing.assertRunAdmission(engine(this), cfg, keyScope, hints); }
  private assertPlatformLlmCredits(cfg: AgentConfig) { return billing.assertPlatformLlmCredits(engine(this), cfg); }
  private assertVmComputeCredits(cfg: AgentConfig) { return billing.assertVmComputeCredits(engine(this), cfg); }
  private buildAgentChange(cfg: AgentConfig, maxTurns?: number): AgentChange { return models.buildAgentChange(engine(this), cfg, maxTurns); }
  private agentChangeFingerprint(change: AgentChange): string { return models.agentChangeFingerprint(engine(this), change); }
  private activeRunRow(): { id: string; status: string; max_steps: number } | undefined { return models.activeRunRow(engine(this)); }
  private activeRunMaxTurns(): number | undefined { return models.activeRunMaxTurns(engine(this)); }
  private syncConversationConfig(conv: NonNullable<Awaited<ReturnType<PiAgentEngine["getRootConversation"]>>>, cfg: AgentConfig, maxTurns?: number): Promise<void> { return models.syncConversationConfig(engine(this), conv, cfg, maxTurns); }
  private owePendingCost(cfg: AgentConfig, ev: BillingUsageEvent, key: string, actor?: string): Promise<void> { return billing.owePendingCost(engine(this), cfg, ev, key, actor); }
  private handleBillingUsage(ev: BillingUsageEvent): Promise<void> { return billing.handleBillingUsage(engine(this), ev); }
  private handleInputRequired(ev: HumanInputRequiredEvent): Promise<void> { return runs.handleInputRequired(engine(this), ev); }
  private handleInputCancelled(inputId: string): void { return runs.handleInputCancelled(engine(this), inputId); }
  handleInputExpired(inputId: string): Promise<void> { return runs.handleInputExpired(engine(this), inputId); }
  private findMostRecentActiveRunId(): string | null { return runs.findMostRecentActiveRunId(engine(this)); }
  ensureRoot(cfg?: AgentConfig, maxTurns?: number): Promise<{ created: boolean }> { return models.ensureRoot(engine(this), cfg, maxTurns); }
  importV1Messages(cfg: AgentConfig, messages: readonly StoredMessage[], opts?: { append?: boolean; compaction?: LegacyCompactionRow | null }): Promise<{ imported: number; alreadyImported: boolean; messageCount: number }> { return models.importV1Messages(engine(this), cfg, messages, opts); }
  private pinLegacyModel(tracker: ActiveRunTracker, cfg: AgentConfig, defaultModel?: string) { return models.pinLegacyModel(engine(this), tracker, cfg, defaultModel); }
  private refreshModels(cfg: AgentConfig, opts?: {
      keyScope?: string | null;
      hints?: StartRunHints;
    }): Promise<void> { return models.refreshModels(engine(this), cfg, opts); }
  private buildUserInputWithFiles(cfg: AgentConfig, prompt: string, refs: Array<{ lineage: string; file: RunFile }>): Promise<{ userInput: UserInput; verifiedFiles: StoredRunFile[] }> { return models.buildUserInputWithFiles(engine(this), cfg, prompt, refs); }
  ensureWatchingActiveRun(): void { return runTracker.ensureWatchingActiveRun(engine(this)); }
  private latestRootEntryId(): number { return runTracker.latestRootEntryId(engine(this)); }
  private refreshRunSubmission(tracker: ActiveRunTracker): Promise<void> { return runTracker.refreshRunSubmission(engine(this), tracker); }
  private observeFollowingRun(tracker: ActiveRunTracker, live: LiveState | undefined): void { return runTracker.observeFollowingRun(engine(this), tracker, live); }
  private isBeforeFollowingRun(tracker: ActiveRunTracker, entry: EntryRecord): boolean { return runTracker.isBeforeFollowingRun(engine(this), tracker, entry); }
  private addToolStart(tracker: ActiveRunTracker, events: RunProgressEvent[], data: { callId: string; name: string; parentCallId?: string; args?: unknown }): void { return runTracker.addToolStart(engine(this), tracker, events, data); }
  private addToolEnd(tracker: ActiveRunTracker, events: RunProgressEvent[], data: {
      callId: string;
      name: string;
      ok: boolean;
      parentCallId?: string;
      isError?: boolean;
      error?: unknown;
    }): void { return runTracker.addToolEnd(engine(this), tracker, events, data); }
  private signalThinking(tracker: ActiveRunTracker, taskId: number, attempt: number, message: AssistantMessage): void { return runTracker.signalThinking(engine(this), tracker, taskId, attempt, message); }
  private broadcastRunProgress(tracker: ActiveRunTracker, events: RunProgressEvent[]): void { return runTracker.broadcastRunProgress(engine(this), tracker, events); }
  private startGenerationAttempt(tracker: ActiveRunTracker, taskId: number, attempt: number): void { return runTracker.startGenerationAttempt(engine(this), tracker, taskId, attempt); }
  private appendGenerationText(tracker: ActiveRunTracker, text: string, events: RunProgressEvent[], committed: boolean): void { return runTracker.appendGenerationText(engine(this), tracker, text, events, committed); }
  private processCommittedEntry(tracker: ActiveRunTracker, entry: EntryRecord): void { return runTracker.processCommittedEntry(engine(this), tracker, entry); }
  private syncRunEntriesFromPi(tracker: ActiveRunTracker, through?: EntryId): Promise<void> { return runTracker.syncRunEntriesFromPi(engine(this), tracker, through); }
  private processLiveProgress(tracker: ActiveRunTracker, live: LiveState | undefined): void { return runTracker.processLiveProgress(engine(this), tracker, live); }
  private startWatchForTracker(tracker: ActiveRunTracker): Promise<void> { return runTracker.startWatchForTracker(engine(this), tracker); }
  private countRunModelResponses(tracker: ActiveRunTracker): number | undefined { return runTracker.countRunModelResponses(engine(this), tracker); }
  private reattachActiveTracker(): Promise<void> { return runTracker.reattachActiveTracker(engine(this)); }
  private trackSubmissionSettlement(tracker: ActiveRunTracker, attachWatch = false): Promise<void> { return runTracker.trackSubmissionSettlement(engine(this), tracker, attachWatch); }
  private owe(owed: OwedSettlement): Promise<void> { return billing.owe(engine(this), owed); }
  private flushSettlement(refId: string): Promise<void> { return billing.flushSettlement(engine(this), refId); }
  reconcileTerminalRuns(): Promise<void> { return runTracker.reconcileTerminalRuns(engine(this)); }
  private gradeFinalAnswer(tracker: ActiveRunTracker, schema: Record<string, unknown>, text: string): Promise<OutputGrade> { return runTracker.gradeFinalAnswer(engine(this), tracker, schema, text); }
  private finishTrackedRun(tracker: ActiveRunTracker, terminal: { status: "completed"; text: string; output: unknown; outputGrade?: OutputGrade } |
      { status: "failed" | "cancelled"; error: RunErrorShape }): void { return runTracker.finishTrackedRun(engine(this), tracker, terminal); }
  executeRun(params: {
    runId: string;
    prompt: string;
    actor?: string;
    files: Array<{ lineage: string; file: RunFile }>;
    outputSchema: Record<string, unknown> | null;
    outputSchemaRetries?: number | null;
    maxSteps?: number;
    spendLimitUsd: number | null;
    keyScope?: string | null;
    hints?: StartRunHints;
    slotAcquired: boolean;
  }): Promise<{ record: RunRecord; parked: boolean }> { return runs.executeRun(engine(this), params); }
  private finalizeAbortedInputs(runId: string, inputs: Array<{ id: string; tool_call_id: string; prompt_json: string | null }>, reasonText: string): Promise<void> { return runs.finalizeAbortedInputs(engine(this), runId, inputs, reasonText); }
  private stopActiveTrackerForAbort(runId?: string): Promise<string | null> { return runs.stopActiveTrackerForAbort(engine(this), runId); }
  private raiseCmaThreadCreated(handleId: string): void { return runs.raiseCmaThreadCreated(engine(this), handleId); }
  deliverSignal<T>(taskId: number, token: import("@earendil-works/pi-durable").SignalToken<T>, key: string, value: T): Promise<import("@earendil-works/pi-durable").SignalResult> { return runs.deliverSignal<T>(engine(this), taskId, token, key, value); }
  supersedePendingInputRuns(actor?: string): Promise<string[]> { return runs.supersedePendingInputRuns(engine(this), actor); }
  private resumeRunAfterInput(runId: string, inputId: string, cfg: AgentConfig): Promise<void> { return runs.resumeRunAfterInput(engine(this), runId, inputId, cfg); }
  respondToInput(inputRow: {
      id: string;
      run_id: string;
      tool_call_id: string;
      kind: "approval" | "question";
      status: string;
      prompt_json: string | null;
      pending_turn_json: string | null;
      expires_at: number;
    }, body?: { approved?: boolean; answer?: unknown; wait?: boolean; actor?: string; message?: string }, trustedResponder = false): Promise<RunRecord> { return runs.respondToInput(engine(this), inputRow, body, trustedResponder); }
  abortRuns(body?: { keepQueued?: boolean; supersedeInputs?: boolean }): Promise<{
    aborted: true;
    cancelledRunIds: string[];
  }> { return runs.abortRuns(engine(this), body); }
  getIdleCompactionState(_cfg?: AgentConfig): Promise<{ latestSeq: number; latestAt: number; activeTokens: number } | null> { return compaction.getIdleCompactionState(engine(this), _cfg); }
  runIdleCompaction(cfg: AgentConfig, latestAt: number): Promise<boolean> { return compaction.runIdleCompaction(engine(this), cfg, latestAt); }
  private compactionFailure(taskId: number, state: { status: string; outcome?: { status: string; error?: { message?: string; detail?: unknown }; reason?: string } }): { reason: string; message: string } | undefined { return compaction.compactionFailure(engine(this), taskId, state); }
  compactHistory(body?: {
    summary?: string;
    keepLast?: number;
  }): Promise<{ summary: string; upToSeq: number; compactedCount: number }> { return compaction.compactHistory(engine(this), body); }
  resetContext(body?: {
    summary?: string;
    keepLast?: number;
  }): Promise<{ ok: true; upToSeq: number; summary: string }> { return compaction.resetContext(engine(this), body); }
  private hasPiRootConversation(): boolean { return history.hasPiRootConversation(engine(this)); }
  private recordRunRepoCommit(tracker: ActiveRunTracker, cfg: AgentConfig): Promise<void> { return history.recordRunRepoCommit(engine(this), tracker, cfg); }
  private recordEntryMeta(entryId: number, runId: string | null, meta?: Record<string, unknown>, repoCommit?: string | null): void { return history.recordEntryMeta(engine(this), entryId, runId, meta, repoCommit); }
  getHistory(opts?: {
    after?: number;
    before?: number;
    limit?: number;
    /** Adds assistant model usage and stop reason (see `readPiHistoryPage`). */
    usage?: boolean;
  }): Promise<MappedHistoryResult | null> { return history.getHistory(engine(this), opts); }
  getMessageCount(): Promise<number | null> { return history.getMessageCount(engine(this)); }
  planFork(atSeq?: number, activeRunId?: string | null): Promise<ForkPlan> { return history.planFork(engine(this), atSeq, activeRunId); }

  /**
   * The entries a fork copies, oldest first, in pages bounded by count and by serialized bytes so
   * one page is one RPC well under the 32 MiB payload ceiling, with the pi_entry_meta rows of
   * exactly those entries. Nothing beyond one page is held at a time.
   */
  async *exportForkPages(plan: ForkPlan): AsyncGenerator<ForkPage> {
    if (plan.lastEntryId === null) return;
    await this.ensureStarted();
    const conv = await this.getRootConversation();
    if (!conv) return;
    let batch: EntryRecord[] = [];
    let batchBytes = 0;
    let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
    const flush = (): ForkPage => {
      const page: ForkPage = { entries: batch, entryMeta: this.loadEntryMetaFor(batch.map((e) => Number(e.id))) };
      batch = [];
      batchBytes = 0;
      return page;
    };
    for (;;) {
      const page = await conv.entries({ order: "ascending" }, FORK_PAGE_ENTRIES, cursor, BG);
      let done = false;
      for (const e of page.items) {
        if (Number(e.id) > plan.lastEntryId) {
          done = true;
          break;
        }
        const bytes = JSON.stringify(e).length;
        if (batch.length > 0 && (batch.length >= FORK_PAGE_ENTRIES || batchBytes + bytes > FORK_PAGE_BYTES)) {
          yield flush();
        }
        batch.push(e);
        batchBytes += bytes;
      }
      if (done || !page.next) break;
      cursor = page.next;
    }
    if (batch.length > 0) yield flush();
  }
  private loadEntryMetaFor(entryIds: number[]): ForkEntryMeta[] { return history.loadEntryMetaFor(engine(this), entryIds); }
  seedForkEntries(cfg: AgentConfig, entries: EntryRecord[], entryMeta?: ForkEntryMeta[], page: { first: boolean; last: boolean } = { first: true, last: true }): Promise<void> { return history.seedForkEntries(engine(this), cfg, entries, entryMeta, page); }
  invalidateModel(): void { return models.invalidateModel(engine(this)); }
  appendPassiveNote(text: string, meta?: Record<string, unknown>): Promise<void> { return history.appendPassiveNote(engine(this), text, meta); }
  getLatestMessageMeta(): Promise<{ seq: number; createdAt: number } | null> { return history.getLatestMessageMeta(engine(this)); }
  executeBashStep(command: string, opts?: Record<string, unknown>): Promise<{ exitCode: number; stdout: string; stderr: string; commit?: string; billableMs?: number }> { return steps.executeBashStep(engine(this), command, opts); }
  executeSetupCommand(command: string, timeoutSeconds: number): Promise<{ exitCode: number; stdout: string; stderr: string; billableMs?: number }> { return steps.executeSetupCommand(engine(this), command, timeoutSeconds); }
  private runSandboxCommand(cfg: AgentConfig, command: string, opts?: Record<string, unknown>): Promise<{ exitCode: number; stdout: string; stderr: string; commit?: string; billableMs?: number }> { return steps.runSandboxCommand(engine(this), cfg, command, opts); }
  executeCommitStep(message: string): Promise<{ ref: string; commit: string }> { return steps.executeCommitStep(engine(this), message); }
  executeRegisteredTool(toolName: string, args: Record<string, unknown>, callId = randomId("tool", 6), insideActiveRun = false): Promise<unknown> { return steps.executeRegisteredTool(engine(this), toolName, args, callId, insideActiveRun); }
  consolidateDream(): Promise<{
    ok: boolean;
    path: string;
    commit: string;
    summary: string;
    /** Model requests this pass made (one per chunk of new history). */
    chunks: number;
    /** The newest history position folded into MEMORY.md so far. */
    consolidatedThrough: number;
    /** History is left for the next pass (a pass folds at most `DREAM_MAX_CHUNKS` chunks). */
    remaining: boolean;
  }> { return compaction.consolidateDream(engine(this)); }
  memoryFileWritten(): boolean { return compaction.memoryFileWritten(engine(this)); }
  private oweDreamCompletion(cfg: AgentConfig, completion: Awaited<ReturnType<typeof completePiModel>>, isByok: boolean): Promise<void> { return compaction.oweDreamCompletion(engine(this), cfg, completion, isByok); }
}
