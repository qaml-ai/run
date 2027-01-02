import { blankDecision } from "./blank-stop-analytics.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, type Conversation, type EntryId, type EntryRecord, type Registry } from "@earendil-works/pi-durable";
import type { BrowserSessionManager } from "../browser-session/engine.ts";
import { randomId } from "../crypto.ts";
import type { SkillRecord } from "../skills.ts";
import { ApiError, type AgentConfig, type RunErrorShape, type RunRecord, type StartRunHints, type StoredMessage } from "../types.ts";
import type { TmpScratchEntry } from "./camelfs-env.ts";
import type { OutputGrade } from "./output-grader.ts";
import type { VmEnvironment } from "../camelfs/container-do.ts";
import type { VmSize } from "../lib/vm-size.ts";
import type { BillingUsageEvent, HumanInputRequiredEvent } from "./extensions.ts";
import { PiHarnessHost } from "./harness-host.ts";
import { logPiStorageFailure, recoverSubmissions } from "./session-recovery.ts";
import { historyIndexStats } from "./history-core.ts";
import type { LegacyCompactionRow, MappedHistoryResult } from "./migrate.ts";
import { buildPiModels, getModelContextWindow, PI_COMPACT_RESERVE_TOKENS, compactReserveTokens } from "./models.ts";
import { parsePiModelRef } from "../model-ids.ts";
import { approvalListMatches } from "../lib/approval.ts";
import { LongMcpCalls } from "../lib/codemode-park-policy.ts";
import { type ActiveRunTracker, BG, FORK_PAGE_BYTES, FORK_PAGE_ENTRIES, type ForkEntryMeta, type ForkPage, type ForkPlan, type PiAgentHost } from "./engine-shared.ts";
import type { Engine } from "./engine-context.ts";
import { hasObsCapture, ObsCaptureCoordinator } from "../observability/call-capture.ts";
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
  readonly longMcpCalls = new LongMcpCalls();

  private readonly host: PiAgentHost;
  private readonly registry: Registry = createRegistry();
  private modelsNeedRefresh = false;
  private currentModelId!: string; // Installed together with currentModels, before the harness opens.
  private currentModels: Awaited<ReturnType<typeof buildPiModels>> | null = null;
  // Workflow tool steps may run while this agent also has a parked or running model turn.
  private readonly standaloneTool = new AsyncLocalStorage<boolean>();
  private readonly standaloneInputCaptures = new Map<string, (ev: HumanInputRequiredEvent) => void>();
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
  private readonly mcpToolMeta = new Map<string, import("../lib/mcp-tasks.ts").DiscoveredMcpToolMeta>();
  private lastAppliedAgentConfigFp = "";
  private readonly tmpEntries = new Map<string, TmpScratchEntry>();
  private readonly activeBillingWork = new Set<Promise<unknown>>();
  private resolvedSkillsCache: { key: string; skills: SkillRecord[]; expiresAt: number } | null = null;
  private blockedImagesCache: Set<string> | null = null;
  private vmPrewarm: Promise<void> | null = null;
  private prewarmBootSource: import("../types.ts").VmBootSource | null = null;
  private vmWarmUntil = 0;
  readonly obsCapture?: ObsCaptureCoordinator;

  constructor(host: PiAgentHost) {
    // Standalone tools (including concurrent workflow steps) always use the stored agent.
    const config = (cfg: AgentConfig) => this.standaloneTool.getStore() ? cfg : host.runConfig?.(cfg) ?? cfg;
    this.host = {
      ...host,
      getConfig: () => config(host.getConfig()),
      readConfigOrNull: () => {
        const cfg = host.readConfigOrNull();
        return cfg && config(cfg);
      },
    };
    const configHashByRun = new Map<string, string>();
    if (hasObsCapture(host.env)) this.obsCapture = new ObsCaptureCoordinator({
      sql: host.ctx.storage.sql,
      env: host.env,
      getRunContext: () => {
        const tracker = this.activeTracker;
        const cfg = this.host.readConfigOrNull();
        if (!tracker || !cfg) return null;
        let configHash = configHashByRun.get(tracker.runId);
        if (configHash === undefined) {
          configHash = host.ctx.storage.sql.exec<{ config_hash: string | null }>(
            "SELECT config_hash FROM runs WHERE id = ?", tracker.runId,
          ).toArray()[0]?.config_hash ?? "";
          if (configHashByRun.size > 32) configHashByRun.clear();
          configHashByRun.set(tracker.runId, configHash);
        }
        return {
          runId: tracker.runId,
          tenantId: cfg.tenantId,
          agentId: cfg.id,
          actor: tracker.actor ?? "",
          definitionSlug: cfg.definition ?? "",
          configHash,
          billingMode: tracker.usage.byok ? "byok" : "platform",
          byok: Boolean(tracker.usage.byok),
        };
      },
    });
    this.harness = new PiHarnessHost({
      onCommittedBlank: (runId, message) => {
        const cfg = host.getConfig();
        blankDecision({ analytics: host.env, tenantId: cfg.tenantId, agentId: cfg.id, getRunId: () => runId },
          `${message.provider}/${message.model}`, message, false)("skipped:committed_validation");
      },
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
      beforeResume: async (pi) => {
        runTracker.observeToolStarts(engine(this), pi);
        if (!this.host.isDestroying()) {
          await recoverSubmissions(host.ctx.storage.sql, pi, runId =>
            this.activeTracker?.runId === runId && this.activeTracker.aborted);
          await extensions.restoreMcpToolsBeforeResume(engine(this));
        }
      },
      open: async (storage, onWake) => {
        const cfg = this.host.getConfig();
        // V2-L65. After eviction, abort still needs the parked tools' cancel hooks. Open
        // with no providers or model-dependent compaction settings during deletion.
        const deleting = this.host.isDestroying();
        if (!deleting && (!this.currentModels || this.modelsNeedRefresh)) {
          await models.refreshModels(engine(this), cfg);
        }

        await extensions.ensureExtensionsInstalled(engine(this), cfg);

        return Harness.open(
          storage,
          {
            models: deleting ? createModels() : () => this.currentModels!,
            registry: this.registry,
            onWake,
            onReport: ({ kind, error }) => {
              if (kind === "storage_failed") {
                logPiStorageFailure(cfg.id, this.activeTracker?.runId ?? host.getActiveRunId(), error);
              }
            },
            settings: () => {
              if (deleting) return {};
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
            env: async () => extensions.buildExecutionEnv(engine(this)),
          },
          BG,
        );
      },
    });
  }
  /** Build declarations in a disposable registry. Never open the harness or run discovery, hooks or tools. */
  async replayBuiltins(cfg: AgentConfig) {
    const catalog = engine(new PiAgentEngine(this.host));
    await extensions.ensureExtensionsInstalled(catalog, { ...cfg, tools: [], mcpServers: [], webProviders: { enabled: false } });
    return catalog.registry.snapshot().tools().map(({ extension, tool }) => ({
      extension: { name: extension.name },
      tool: { name: tool.name, description: tool.description, parameters: tool.parameters, callers: tool.callers },
    }));
  }

  ensureStarted(): Promise<void> { return models.ensureStarted(engine(this)); }

  private historyTablesReady = false;
  historyEnabled(): boolean { return history.historyEnabled(engine(this)); }

  historyIndexStats() {
    return historyIndexStats(history.historySql(engine(this)));
  }
  indexHistory(budgetMs: number) { return history.indexHistory(engine(this), budgetMs); }
  searchTranscript(args: Parameters<typeof history.searchTranscript>[1]) { return history.searchTranscript(engine(this), args); }
  readTranscript(args: Parameters<typeof history.readTranscript>[1]) { return history.readTranscript(engine(this), args); }
  private getRootConversation(): Promise<Conversation | undefined> { return history.getRootConversation(engine(this)); }
  getActiveKeyScope(): string | null { return runTracker.getActiveKeyScope(engine(this)); }
  getActiveActor(): string | undefined { return runTracker.getActiveActor(engine(this)); }
  pausedInputRun(): { runId: string; actor: string | undefined; keyScope: string | null } | null { return runTracker.pausedInputRun(engine(this)); }
  hasActiveRunningTurn(): boolean { return runTracker.hasActiveRunningTurn(engine(this)); }
  getActiveRunOverlay(runId: string): ReturnType<typeof runTracker.getActiveRunOverlay> { return runTracker.getActiveRunOverlay(engine(this), runId); }
  steerActiveRun(prompt: string, steerRunId: string, actor?: string): Promise<void> { return runTracker.steerActiveRun(engine(this), prompt, steerRunId, actor); }
  hasActiveSettlementWork(): boolean { return runTracker.hasActiveSettlementWork(engine(this)); }
  waitForActiveSettlement(): Promise<void> { return runTracker.waitForActiveSettlement(engine(this)); }
  dispose(): Promise<void> { return models.dispose(engine(this)); }
  private resolveSandboxEnvironment(waitMs: number): Promise<VmEnvironment | null> { return extensions.resolveSandboxEnvironment(engine(this), waitMs); }
  /** Boots the workspace VM ahead of the first bash command (`extensions.prewarmVm`); gated, fire-and-forget. */
  prewarmVm(cfg: AgentConfig, trigger: extensions.PrewarmTrigger, opts?: extensions.PrewarmVmOptions): void {
    return extensions.prewarmVm(engine(this), cfg, trigger, opts);
  }
  private recordVmBillableMs(billableMs: number, size: VmSize, standaloneByok?: boolean, standaloneModel?: string): Promise<void> { return billing.recordVmBillableMs(engine(this), billableMs, size, standaloneByok, standaloneModel); }

  private browserSessionManager: BrowserSessionManager | null = null;
  browserSessions(): BrowserSessionManager { return billing.browserSessions(engine(this)); }
  syncAgentTimeToParks(runId: string): void { return runTracker.syncAgentTimeToParks(engine(this), runId); }
  willPiggybackSlotRelease(runId: string): boolean { return Boolean(this.activeTracker && this.activeTracker.runId === runId && this.activeTracker.slotAcquired); }
  resolveDefaultConfig(cfg: AgentConfig, defaultModel?: string): Promise<AgentConfig> { return extensions.resolveDefaultConfig(engine(this), cfg, defaultModel); }
  assertRunAdmission(cfg: AgentConfig, keyScope: string | null, hints?: StartRunHints): Promise<void> { return billing.assertRunAdmission(engine(this), cfg, keyScope, hints); }
  private assertVmComputeCredits(cfg: AgentConfig) { return billing.assertVmComputeCredits(engine(this), cfg); }
  private handleBillingUsage(ev: BillingUsageEvent): Promise<void> { return billing.handleBillingUsage(engine(this), ev); }
  handleInputExpired(inputId: string): Promise<void> { return runs.handleInputExpired(engine(this), inputId); }
  ensureRoot(cfg?: AgentConfig, maxTurns?: number): Promise<{ created: boolean }> { return models.ensureRoot(engine(this), cfg, maxTurns); }
  importV1Messages(cfg: AgentConfig, messages: readonly StoredMessage[], opts?: { append?: boolean; compaction?: LegacyCompactionRow | null }): Promise<{ imported: number; alreadyImported: boolean; messageCount: number }> { return models.importV1Messages(engine(this), cfg, messages, opts); }
  ensureWatchingActiveRun(): void { return runTracker.ensureWatchingActiveRun(engine(this)); }
  private syncRunEntriesFromPi(tracker: ActiveRunTracker, through?: EntryId): Promise<void> { return runTracker.syncRunEntriesFromPi(engine(this), tracker, through); }
  private trackSubmissionSettlement(tracker: ActiveRunTracker, attachWatch = false): Promise<void> { return runTracker.trackSubmissionSettlement(engine(this), tracker, attachWatch); }
  reconcileTerminalRuns(): Promise<void> { return runTracker.reconcileTerminalRuns(engine(this)); }
  private finishTrackedRun(tracker: ActiveRunTracker, terminal: { status: "completed"; text: string; output: unknown; outputGrade?: OutputGrade } | { status: "failed" | "cancelled"; error: RunErrorShape }): void { return runTracker.finishTrackedRun(engine(this), tracker, terminal); }
  executeRun(params: Parameters<typeof runs.executeRun>[1]): Promise<{ record: RunRecord; parked: boolean }> { return runs.executeRun(engine(this), params); }
  deliverSignal<T>(taskId: number, token: import("@earendil-works/pi-durable").SignalToken<T>, key: string, value: T): Promise<import("@earendil-works/pi-durable").SignalResult> { return runs.deliverSignal<T>(engine(this), taskId, token, key, value); }
  promoteWaitingDelegateSlots(): Promise<void> { return extensions.promoteWaitingDelegateSlots(engine(this)); }
  supersedePendingInputRuns(actor?: string): Promise<string[]> { return runs.supersedePendingInputRuns(engine(this), actor); }
  respondToInput(inputRow: Parameters<typeof runs.respondToInput>[1], body?: Parameters<typeof runs.respondToInput>[2], trustedResponder = false): Promise<RunRecord> { return runs.respondToInput(engine(this), inputRow, body, trustedResponder); }
  abortRuns(body?: Parameters<typeof runs.abortRuns>[1]): ReturnType<typeof runs.abortRuns> { return runs.abortRuns(engine(this), body); }
  getIdleCompactionState(_cfg?: AgentConfig): ReturnType<typeof compaction.getIdleCompactionState> { return compaction.getIdleCompactionState(engine(this), _cfg); }
  runIdleCompaction(cfg: AgentConfig, latestAt: number): Promise<boolean> { return compaction.runIdleCompaction(engine(this), cfg, latestAt); }
  compactHistory(body?: Parameters<typeof compaction.compactHistory>[1]): ReturnType<typeof compaction.compactHistory> { return compaction.compactHistory(engine(this), body); }
  resetContext(body?: Parameters<typeof compaction.resetContext>[1]): ReturnType<typeof compaction.resetContext> { return compaction.resetContext(engine(this), body); }
  private recordRunRepoCommit(tracker: ActiveRunTracker, cfg: AgentConfig): Promise<void> { return history.recordRunRepoCommit(engine(this), tracker, cfg); }
  getHistory(opts?: Parameters<typeof history.getHistory>[1]): Promise<MappedHistoryResult | null> { return history.getHistory(engine(this), opts); }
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
      const page: ForkPage = { entries: batch, entryMeta: history.loadEntryMetaFor(engine(this), batch.map((e) => Number(e.id))) };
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
  seedForkEntries(cfg: AgentConfig, entries: EntryRecord[], entryMeta?: ForkEntryMeta[], page: { first: boolean; last: boolean } = { first: true, last: true }): Promise<void> { return history.seedForkEntries(engine(this), cfg, entries, entryMeta, page); }
  invalidateModel(): void { return models.invalidateModel(engine(this)); }
  appendPassiveNote(text: string, meta?: Record<string, unknown>): Promise<void> { return history.appendPassiveNote(engine(this), text, meta); }
  getLatestMessageMeta(): Promise<{ seq: number; createdAt: number } | null> { return history.getLatestMessageMeta(engine(this)); }
  executeBashStep(command: string, opts?: Record<string, unknown>, abortSignal?: AbortSignal): ReturnType<typeof steps.executeBashStep> { return steps.executeBashStep(engine(this), command, opts, abortSignal); }
  executeSetupCommand(command: string, timeoutSeconds: number): ReturnType<typeof steps.executeSetupCommand> { return steps.executeSetupCommand(engine(this), command, timeoutSeconds); }
  executeCommitStep(message: string): Promise<{ ref: string; commit: string }> { return steps.executeCommitStep(engine(this), message); }
  async workflowToolPolicy(toolName: string, insideActiveRun: boolean, signal?: AbortSignal) {
    return this.standaloneTool.run(!insideActiveRun, async () => {
      const cfg = this.host.getConfig();
      // A cold workflow needs signed tool declarations before arming its durable timer.
      if (cfg.mcpServers?.some(s => s.auth?.type === "runtime" && toolName.startsWith(`${s.name}__`))) {
        await extensions.ensureMcpExtensionReady(engine(this), cfg, signal);
      }
      const entry = extensions.resolveEnabledTools(engine(this), cfg).find(e => e.tool.name === toolName);
      return { extensionName: entry?.extension.name, mcpTimeoutMs: this.mcpToolMeta.get(toolName)?.callTimeoutMs };
    });
  }
  executeRegisteredTool(toolName: string, args: Record<string, unknown>, callId = randomId("tool", 6), insideActiveRun = false, signal?: AbortSignal, workflowInteractive?: steps.WorkflowToolInteractiveOptions): Promise<unknown> {
    return this.standaloneTool.run(!insideActiveRun, () =>
      steps.executeRegisteredTool(engine(this), toolName, args, callId, insideActiveRun, signal, workflowInteractive));
  }
  consolidateDream(): ReturnType<typeof compaction.consolidateDream> { return compaction.consolidateDream(engine(this)); }
  memoryFileWritten(): boolean { return compaction.memoryFileWritten(engine(this)); }
}
