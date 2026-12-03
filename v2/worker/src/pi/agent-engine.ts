import { toApiError } from "../effect/errors.ts";
import { PiCompaction, type CompactionInput, type CompactionResult, type IdleCompactionState } from "./engine-compaction.ts";
import { PiModels } from "./engine-models.ts";
import { buildCustomAndWebExtension } from "./engine-custom-tools.ts";
import { PiExtensions } from "./engine-extensions.ts";
import { PiRunTracker, type ActiveRunRow, type ActiveRunTracker } from "./engine-run-tracker.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { DoSqlite } from "../effect/do-sqlite.ts";
import { PiHistory, type ForkEntryMeta, type ForkPage, type ForkPlan } from "./engine-history.ts";
import { assertPlatformFunds, isStarterCreditModel, requestsDefaultModel } from "../starter-credit.ts";
import { reportFundingBlocked, withFundingReport } from "../funding-guard.ts";
import { abuseMeteredBucket } from "../abuse-storage.ts";
import { isMockModel, requireProductionBinding } from "../lib/runtime-env.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
  Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type AgentChange,
  type Conversation,
  type EntryId,
  type EntryRecord,
  type JsonObject,
  type TaskId,
  type ToolExecutionResult,
  type UserInput,
} from "@earendil-works/pi-durable";
import { imageLimits } from "@earendil-works/pi-durable/tools";
import { recordCamelRunAnalytics } from "../analytics.ts";
import {
  BROWSER_PRICE_USD_PER_HOUR,
  browserCostUsd,
  cdpBrowserProvider,
  cdpEndpointFromRecord,
  cloudflareBrowserProvider,
  type BrowserProvider,
  type BrowserUsage,
} from "../browser.ts";
import { createBrowserSessionManager, type BrowserSessionManager } from "../browser-session/engine.ts";
import type { SessionBill } from "../browser-session/manager.ts";
import type { SessionUsageIdentity } from "../browser-session/store.ts";
import { CamelFsClient } from "../camelfs.ts";
import { assertWorkspaceWritable, isRestricted } from "../lib/workspace-access.ts";
import { randomId } from "../crypto.ts";
import { isImageAttachment, verifyRunFiles } from "../run-files.ts";
import { logSettlementFailure } from "../settlement.ts";
import { getSkillStore, type SkillRecord } from "../skills.ts";
import { assertByokInfraFunds, getTenantStub, platformCreditReserve } from "../tenant-do.ts";
import {
  ApiError,
  emptyUsage,
  extractApiError,
  type AgentConfig,
  type AgentEventRecord,
  type Env,
  type RunErrorShape,
  type RunFile,
  type RunRecord,
  type RunUsage,
  type StartRunHints,
  type StoredMessage,
  type StoredRunFile,
  type ToolCallSummary,
} from "../types.ts";
import {
  agentChangeFingerprint as computeAgentChangeFingerprint,
  buildAgentChangePayload,
  sendsInstructionsVerbatim,
} from "./agent-change.ts";
import { createCamelFsExecutionEnv, createCloudflareImageProcessor, type TmpScratchEntry } from "./camelfs-env.ts";
import {
  buildOutputGrade,
  normalizeOutputSchemaRetries,
  countCorrections,
  parseStructuredAnswer,
  type OutputGrade,
} from "./output-grader.ts";
import { readRunOutcome } from "./run-outcome.ts";
import { closeRunAgentSegmentSql, deliverDueSettlements, enqueueSettlement, reconcileUnsettledRuns, readRunBilling, type OwedSettlement } from "./settlement-outbox.ts";
import { readySandboxEnvironment } from "../camelfs/environments.ts";
import type { VmEnvironment } from "../camelfs/container-do.ts";
import type { VmSize } from "../lib/vm-size.ts";

/** How long a bash command waits for its environment's build (packages install once, then every VM boots ready). */
const ENVIRONMENT_COMMAND_WAIT_MS = 10 * 60_000;
import { MAX_PARKED_RESULT_BYTES } from "./custom-tool-parks.ts";
import { normalizeCheckpointRef } from "./workflow-guards.ts";
import {
  platformSearchCredentials,
  WebSearchError,
  type SearchCredentialResolver,
  type SearchOutcome,
} from "./web-search.ts";
import {
  HumanInputSignal,
  type BillingUsageEvent,
  type HumanInputRequiredEvent,
} from "./extensions.ts";
import { PiHarnessHost } from "./harness-host.ts";
import type { AlarmJobs } from "../lib/alarm-jobs.ts";
import { persistPiImage, storedPiImage } from "./image-storage.ts";
import {
  cleanMemoryDoc,
  DREAM_SYSTEM_PROMPT,
  dreamChunkBudgetChars,
  dreamChunks,
  dreamItemLine,
  dreamUserPrompt,
} from "./dream-core.ts";

/** Chunks (model requests) one dream folds at most; the rest of the history waits for the next pass. */
const DREAM_MAX_CHUNKS = 8;
import {
  CamelRunUserEntry,
  copyPiEntriesToConversation,
  importLegacyTranscriptToPi,
  mapPiHistoryMessage,
  type ImportedEntryMeta,
  type LegacyCompactionRow,
  type MappedHistoryResult,
} from "./migrate.ts";
import {
  concreteModelId,
  hasKnownModelPrice,
  calculatePiCostUsd,
  calculateVmCostUsd,
  completePiModel,
  agentThinkingLevel,
  assertModelCostResolved,
  getModelContextWindow,
  parsePiModelRef,
  prefetchedCredentialsFor,
  resolveTenantByokProvider,
} from "./models.ts";
import { modelRetiredError } from "../model-catalog-data.ts";
import { retirementOf } from "../model-availability.ts";
import { modelErrorFromProvider, scrubProviderError } from "./provider-errors.ts";
import { approvalListMatches } from "../lib/approval.ts";

// Concurrency lease: TenantDO.acquireSlot grants SLOT_LEASE_TTL_MS; the run renews it while active.
const SLOT_LEASE_TTL_MS = 600_000;
// Mirrors camelfs/lineage-do.ts MAX_EXEC_TIMEOUT_S (PROXY_MAX 20 min - 30 s grace): a command can never run longer, so a lease never needs more.
const MAX_COMMAND_LEASE_TIMEOUT_S = 1170;
const SLOT_RENEW_INTERVAL_MS = 120_000;

const BG = BACKGROUND_CONTEXT;

export type { ForkEntryMeta, ForkPage, ForkPlan } from "./engine-history.ts";

export interface PiPendingInputMetadata {
  engine?: "pi";
  piTaskId: number;
  piConversationId: number;
  toolName: string;
  mcpInput?: Record<string, unknown>;
}

export interface PiAgentHost {
  /** The object's alarm jobs; pi's wake jobs live there beside camelRun's own. */
  readonly alarmJobs: AlarmJobs;
  readonly env: Env;
  readonly ctx: DurableObjectState;
  getConfig(): AgentConfig;
  readConfigOrNull(): AgentConfig | null;
  /** A channel turn's origin, stored with the run (absent for every other run). */
  runOrigin?(runId: string): Record<string, unknown> | undefined;
  isDestroying(): boolean;
  ensureAgentRepository(): Promise<{ repoId: string; lineage: string; branch: string }>;
  hasWebSocketTool(name: string): boolean;
  /** Sends a tool call to the client socket that registered `name`; `onSocket` runs first with that socket's id. */
  dispatchWebSocketTool(
    name: string,
    args: Record<string, unknown>,
    callId: string,
    onSocket: (socketId: string) => void,
  ): void;
  recordAndBroadcastEvent(
    runId: string | null,
    type: string,
    data: Record<string, unknown>,
  ): AgentEventRecord;
  broadcastEphemeralEvent(
    runId: string | null,
    type: string,
    data: Record<string, unknown>,
  ): AgentEventRecord;
  hasEventSubscribers(): boolean;
  /**
   * `options.eventId`: a stable event id, so enqueueing the same event twice delivers it once. `options.retry`:
   * `"server_errors"` retries 5xx/429/transport failures only, a 4xx being final (default: any non-2xx).
   * `options.outlivesAgent`: an event raised while the agent is being deleted (its outbox is wiped with it) goes to the
   * events queue instead of being dropped. See AgentDO.
   */
  enqueueAppWebhook(
    tenantId: string,
    eventType: string,
    payload: Record<string, unknown>,
    options?: { eventId?: string; retry?: "server_errors"; outlivesAgent?: boolean },
  ): void;
  scheduleNextAlarm(): Promise<void>;
  materializeRunRecord(runId: string): RunRecord;
  recordTerminalRunAnalytics(runId: string): void;
  waitForRunSettlement(runId: string): Promise<RunRecord>;
  notifyRunWaiters(runId: string): void;
  setActiveRunId(runId: string | null): void;
  getActiveRunId(): string | null;
  /** Runs synchronously inside the terminal run SQLite transaction when a run transitions to terminal. */
  onRunTerminalInTx?(runId: string, replyText: string): void;
  onRunSettled?(runId: string): void;
  /** pi's recovery crashed repeatedly and its wake was stopped: fail the runs it was working on. */
  failRunsForCrashLoop(strikes: number): void | Promise<void>;
  /** A tool call parked on a signal until `untilAt`: the run watch leaves the run alone meanwhile. */
  markParked?(
    taskId: number,
    runId: string,
    kind: string,
    untilAt: number,
    extra?: { callId?: string; detail?: string },
  ): void;
  clearParked?(taskId: number, answered?: boolean): void;
  runWorkflow?(body: { code: string; idempotencyKey?: string }): Promise<unknown>;
}

function tryParseStructuredOutput(text: string): unknown {
  const parsed = parseStructuredAnswer(text);
  return parsed.ok ? parsed.value : null;
}

/** `approvalRequired` matching (exact names, `prefix*`, `!name` exemptions): `lib/approval.ts`. */
export { approvalListMatches };

function isPiPendingInputMetadata(value: unknown): value is PiPendingInputMetadata {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as { piTaskId?: unknown }).piTaskId === "number",
  );
}

/**
 * Pi durable agent engine owned lazily by `AgentDO`.
 *
 * Opens pi-durable directly (`PiHarnessHost`, over `openDurableObjectSqliteStorage(ctx.storage,
 * { prefix: "pi_" })`) and wakes it through the object's alarm jobs.
 */
/** Alarm job that releases the concurrency lease of a run cancelled while queued (payload `{ runId }`). */
export const SLOT_RELEASE_JOB_FN = "camelrun_release_slot";

export class PiAgentEngine {
  readonly harness: PiHarnessHost;

  private readonly host: PiAgentHost;
  private readonly sqlite: typeof DoSqlite.Service;
  private readonly history: typeof PiHistory.Service;
  private readonly extensions: typeof PiExtensions.Service;
  private readonly models: typeof PiModels.Service;
  private readonly compaction: typeof PiCompaction.Service;
  private readonly progress: typeof PiRunTracker.Service;
  // Workflow tool steps may run while this agent also has a parked or running model turn.
  private readonly standaloneTool = new AsyncLocalStorage<boolean>();
  private activeTracker: ActiveRunTracker | null = null;
  /** Inputs whose answer is being delivered to pi in this isolate (respondToInput). */
  private readonly answeringInputs = new Set<string>();
  private rootReady = false;
  private lastAppliedAgentConfigFp = "";
  private readonly tmpEntries = new Map<string, TmpScratchEntry>();
  private readonly activeBillingWork = new Set<Promise<unknown>>();
  private resolvedSkillsCache: { key: string; skills: SkillRecord[]; expiresAt: number } | null = null;

  constructor(host: PiAgentHost) {
    this.host = host;
    const historyLayer = PiHistory.layer({
      getSql: () => host.ctx.storage.sql,
      isRootReady: () => this.rootReady,
      ensureRoot: () => this.ensureRoot(),
      ensureStarted: () => this.ensureStarted(),
      getRootConversation: () => this.getRootConversation(),
    });
    const modelsLayer = PiModels.layer({
      host,
      getOrRehydrateActiveTracker: () => this.getOrRehydrateActiveTracker(),
      getActiveTracker: () => this.activeTracker,
      warnImagesOmitted: reasons => this.warnImagesOmitted(reasons),
    });
    const extensionsLayer = PiExtensions.layer({
      host,
      getActiveRunId: () => this.activeTracker?.runId,
      getOrRehydrateActiveTracker: () => this.getOrRehydrateActiveTracker(),
      recordFilesChanged: files => this.recordFilesChanged(files),
      updateRepoCommit: (tenantId, repoId, commit) => this.updateRepoCommit(tenantId, repoId, commit),
      trackBillingWork: work => this.trackBillingWork(work),
      handleBillingUsage: event => this.handleBillingUsage(event),
      accrueAgentTime: tracker => this.accrueAgentTime(tracker),
      abortTask: async (taskId) => {
        const pi = await this.harness.pi();
        await pi.abortTask(taskId, BG).catch(() => {});
      },
      usesTenantKey: (provider, modelId) => this.models.currentModels!.usesTenantKey(provider, modelId),
      handleCompactionFailure: ev => this.compaction.recordFailure(ev),
      handleInputRequired: event => this.handleInputRequired(event),
      handleInputCancelled: inputId => this.handleInputCancelled(inputId),
      handleInputExpired: inputId => this.handleInputExpired(inputId),
      getResolvedSkills: () => this.getResolvedSkills(),
      recordBrowserUsage: (usage, callId, response) => this.recordBrowserUsage(usage, callId, response),
      browserProviderFor: cfg => this.browserProviderFor(cfg),
      browserSessions: () => this.browserSessions(),
      toolTracker: () => this.toolTracker(),
      reservedDelegatedCostUsd: tracker => this.progress.reservedDelegatedCostUsd(tracker),
      persistTrackerProgress: tracker => this.persistTrackerProgress(tracker),
      buildCustomAndWebExtension: cfg => buildCustomAndWebExtension(cfg, host, {
        toolTracker: () => this.toolTracker(),
        admitPaidTool: priceUsd => this.admitPaidTool(priceUsd),
        searchCredentials: current => this.searchCredentials(current),
        recordWebSearch: (outcome, callId, tracker) => this.recordWebSearch(outcome, callId, tracker),
        getOrRehydrateActiveTracker: () => this.getOrRehydrateActiveTracker(),
        handleInputRequired: event => this.handleInputRequired(event),
        handleInputExpired: inputId => this.handleInputExpired(inputId),
        handleInputCancelled: inputId => this.handleInputCancelled(inputId),
      }),
      memoryFileWritten: () => this.memoryFileWritten(),
    });
    const progressLayer = PiRunTracker.layer({
      host,
      harness: () => this.harness,
      getRootConversation: () => this.getRootConversation(),
      getOrRehydrateActiveTracker: () => this.getOrRehydrateActiveTracker(),
      syncRunEntriesFromPi: (tracker, through) => this.syncRunEntriesFromPi(tracker, through),
      transactionSync: <A>(apply: (sql: SqlStorage) => A & (A extends PromiseLike<unknown> ? never : unknown)) =>
        this.transactionSync<A>(apply),
      recordEntryMeta: (entryId, runId, meta, repoCommit) => this.recordEntryMeta(entryId, runId, meta, repoCommit),
    });
    const compactionLayer = PiCompaction.layer({
      host,
      hasRoot: () => this.rootReady || this.hasPiRootConversation(),
      isRunActive: () => Boolean(this.activeRunRow()),
      harness: () => this.harness,
      ensureStarted: () => this.ensureStarted(),
      ensureRoot: cfg => this.ensureRoot(cfg),
      getRootConversation: () => this.getRootConversation(),
      getLatestMessageMeta: () => this.getLatestMessageMeta(),
      resolveConfig: cfg => this.resolveDefaultConfig(cfg, this.getOrRehydrateActiveTracker()?.billingModel),
      refreshModels: cfg => this.refreshModels(cfg),
      syncConversationConfig: (conv, cfg) => this.syncConversationConfig(conv, cfg, this.activeRunMaxTurns()),
      assertPlatformLlmCredits: cfg => this.assertPlatformLlmCredits(cfg),
    });
    const services = Layer.mergeAll(historyLayer, modelsLayer, extensionsLayer, progressLayer, compactionLayer).pipe(
      Layer.provideMerge(DoSqlite.fromStorage(host.ctx.storage)),
    );
    [this.sqlite, this.history, this.models, this.extensions, this.progress, this.compaction] = Effect.runSync(
      Effect.all([DoSqlite, PiHistory, PiModels, PiExtensions, PiRunTracker, PiCompaction]).pipe(Effect.provide(services)),
    );
    this.harness = new PiHarnessHost({
      ctx: host.ctx,
      jobs: host.alarmJobs,
      isDestroying: () => host.isDestroying(),
      onIdle: () => host.scheduleNextAlarm(),
      kv: {
        get: (k) => host.ctx.storage.sql.exec<{ v: string }>("SELECT v FROM runtime_kv WHERE k = ?1", k).toArray()[0]?.v,
        set: (k, v) => void host.ctx.storage.sql.exec("INSERT OR REPLACE INTO runtime_kv (k, v) VALUES (?1, ?2)", k, v),
        delete: (k) => void host.ctx.storage.sql.exec("DELETE FROM runtime_kv WHERE k = ?1", k),
      },
      onCrashLoop: (strikes) => host.failRunsForCrashLoop(strikes),
      open: async (storage, onWake) => {
        const cfg = this.host.getConfig();
        if (!this.models.currentModels || this.models.needsRefresh) {
          await this.refreshModels(cfg);
        }

        await this.ensureExtensionsInstalled(cfg);

        return Harness.open(
          storage,
          {
            models: () => this.models.currentModels!,
            registry: this.extensions.registry,
            onWake,
            settings: this.models.settings,
            env: async () => this.buildExecutionEnv(),
          },
          BG,
        );
      },
    });
  }

  private transactionSync<A>(apply: (sql: SqlStorage) => A & (A extends PromiseLike<unknown> ? never : unknown)): A {
    return Effect.runSync(this.sqlite.transactionSync<A>(apply).pipe(
      Effect.mapError(error => error.cause),
    ));
  }

  async ensureStarted(): Promise<void> {
    if (!this.harness.isOpen()) await this.harness.pi();
    else if (this.models.needsRefresh) await this.refreshModels(this.host.getConfig());
    // If the DO was evicted mid-run and woken by its pi wake alarm, rehydrate the active run tracker
    // so post-eviction billing, spend limits, outputSchema, and terminal settlement continue.
    const tracker = this.activeTracker ?? this.getOrRehydrateActiveTracker();
    if (tracker?.recovered && !tracker.settled && !tracker.pausedForInput) {
      this.trackSubmissionSettlement(tracker, this.host.hasEventSubscribers());
    }
  }

  private async getRootConversation(): Promise<Conversation | undefined> {
    const pi = await this.harness.pi();
    return pi.conversation(ROOT_CONVERSATION_ID, BG);
  }

  getActiveKeyScope(): string | null {
    return this.getOrRehydrateActiveTracker()?.billingKeyScope ?? null;
  }

  getActiveActor(): string | undefined {
    if (this.activeTracker && !this.activeTracker.settled && !this.activeTracker.pausedForInput) {
      return this.activeTracker.actor;
    }
    return undefined;
  }

  /** The run parked on a pending input (`input_required`), with its actor and key scope; null when there is none. */
  pausedInputRun(): { runId: string; actor: string | undefined; keyScope: string | null } | null {
    const tracker = this.getOrRehydrateActiveTracker();
    if (!tracker || tracker.settled || !tracker.pausedForInput) return null;
    return { runId: tracker.runId, actor: tracker.actor, keyScope: tracker.billingKeyScope ?? null };
  }

  hasActiveRunningTurn(): boolean {
    return Boolean(
      this.activeTracker && !this.activeTracker.settled && !this.activeTracker.pausedForInput,
    );
  }

  getActiveRunOverlay(runId: string): {
    text: string;
    toolCalls: ToolCallSummary[];
    filesChanged: string[];
    usage: RunUsage;
  } | null {
    const tracker = this.activeTracker;
    if (!tracker || tracker.settled || tracker.runId !== runId) return null;
    return {
      text: tracker.accumulatedText,
      toolCalls: [...tracker.toolCalls],
      filesChanged: [...tracker.filesChanged],
      usage: { ...tracker.usage },
    };
  }

  async steerActiveRun(prompt: string, steerRunId: string, actor?: string): Promise<void> {
    await this.ensureStarted();
    await this.harness.steer(prompt, {
      operationId: steerRunId,
      entry: {
        kind: CamelRunUserEntry.kind,
        data: { runId: steerRunId, ...(actor ? { actor } : {}) },
      },
    });
  }

  private getOrRehydrateActiveTracker(): ActiveRunTracker | null {
    if (this.activeTracker && !this.activeTracker.settled) {
      if (
        this.activeTracker.recovered &&
        !this.activeTracker.pausedForInput &&
        !this.activeTracker.watchPromise &&
        this.harness.isOpen()
      ) {
        this.trackSubmissionSettlement(this.activeTracker, this.host.hasEventSubscribers());
      }
      return this.activeTracker;
    }
    if (!this.host.readConfigOrNull()) return null;

    const row = this.host.ctx.storage.sql.exec<ActiveRunRow>(
      `SELECT id, status, actor, output_schema_json, output_schema_retries, spend_limit_usd, baseline_entry_id, pi_progress_json, agent_seg_started_at, billing_model, billing_key_scope
       FROM runs
       WHERE status IN ('running', 'input_required') AND batched_into IS NULL
       ORDER BY started_at DESC
       LIMIT 1`,
    ).toArray()[0];
    if (!row) return null;

    const isRunning = row.status === "running";
    const tracker = this.progress.rehydrateTracker(row);
    this.activeTracker = tracker;
    if (isRunning) {
      this.host.setActiveRunId(row.id);
      if (this.harness.isOpen()) {
        this.trackSubmissionSettlement(tracker, this.host.hasEventSubscribers());
      }
    }
    return tracker;
  }

  private trackBillingWork<T>(work: Promise<T>): Promise<T> {
    const settled = work.catch(() => {});
    this.activeBillingWork.add(settled);
    void settled.finally(() => {
      this.activeBillingWork.delete(settled);
    });
    return work;
  }

  hasActiveSettlementWork(): boolean {
    return Boolean(this.activeTracker?.watchPromise) || this.activeBillingWork.size > 0;
  }

  async waitForActiveSettlement(): Promise<void> {
    for (;;) {
      const pending: Array<Promise<unknown>> = [];
      if (this.activeTracker?.watchPromise) {
        pending.push(this.activeTracker.watchPromise.catch(() => {}));
      }
      for (const work of this.activeBillingWork) {
        pending.push(work);
      }
      if (pending.length === 0) break;
      await Promise.all(pending);
      if (!this.hasActiveSettlementWork()) break;
    }
  }

  async dispose(): Promise<void> {
    if (this.activeTracker?.watchHandle) {
      await this.activeTracker.watchHandle.stop().catch(() => {});
      this.activeTracker.watchHandle = null;
    }
    this.activeTracker = null;
    this.rootReady = false;
    this.lastAppliedAgentConfigFp = "";
    this.extensions.reset();
    this.tmpEntries.clear();
    await this.harness.dispose().catch(() => {});
  }

  private async getResolvedSkills(): Promise<SkillRecord[]> {
    const cfg = this.host.getConfig();
    const selectors = cfg.skills ?? [];
    if (selectors.length === 0) return [];
    const key = `${cfg.tenantId}:${selectors.join(",")}`;
    const now = Date.now();
    if (this.resolvedSkillsCache && this.resolvedSkillsCache.key === key && this.resolvedSkillsCache.expiresAt > now) {
      return this.resolvedSkillsCache.skills;
    }
    const skills = await getSkillStore(this.host.env).resolveSkills(cfg.tenantId, selectors);
    this.resolvedSkillsCache = { key, skills, expiresAt: now + 30_000 };
    return skills;
  }

  private updateRepoCommit(tenantId: string, repoId: string, commit: string): Promise<void> {
    if (commit && this.activeTracker && !this.activeTracker.settled) {
      this.activeTracker.lastRepoCommit = commit;
    }
    return getTenantStub(this.host.env, tenantId)
      .updateRepoCommit(repoId, commit)
      .then(() => undefined)
      .catch(() => undefined);
  }

  private buildExecutionEnv(opts?: {
    standaloneByok?: boolean;
    standaloneModel?: string;
    onStandaloneSettlement?: (promise: Promise<void>) => void;
    onBillableMs?: (billableMs: number) => void;
  }) {
    const cfg = this.host.getConfig();
    const sql = this.host.ctx.storage.sql;
    return createCamelFsExecutionEnv({
      env: this.host.env,
      tenantId: cfg.tenantId,
      agentId: cfg.id,
      tmpEntries: this.tmpEntries,
      ensureRepo: () => this.host.ensureAgentRepository(),
      getNetwork: () => this.host.getConfig().network,
      getEgressSecrets: () => this.host.getConfig().egressSecrets,
      // Read per call: a config change takes effect at the next command (the VM is replaced, never reused).
      getWorkspaceAccess: () => this.host.getConfig().workspace,
      resolveEnvironment: () => this.resolveSandboxEnvironment(ENVIRONMENT_COMMAND_WAIT_MS),
      getInstanceType: () => this.host.getConfig().instanceType,
      getResolvedSkills: () => this.getResolvedSkills(),
      onFilesChanged: (files) => this.recordFilesChanged(files),
      onRepoCommit: (repoId, commit) => this.updateRepoCommit(cfg.tenantId, repoId, commit),
      getVmSession: (branch, policyKey) => {
        const row = sql
          .exec<{ vm_id: string; lease_expires_at: number }>(
            `SELECT vm_id, lease_expires_at FROM vm_session WHERE branch = ?1 AND policy_key = ?2 LIMIT 1`,
            branch,
            policyKey,
          )
          .toArray()[0];
        return row ? { vmId: row.vm_id, leaseExpiresAt: row.lease_expires_at } : null;
      },
      saveVmSession: (branch, vmId, leaseExpiresAt, policyKey) => {
        sql.exec(
          `INSERT INTO vm_session (branch, vm_id, lease_expires_at, policy_key)
           VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(branch) DO UPDATE SET vm_id = excluded.vm_id, lease_expires_at = excluded.lease_expires_at, policy_key = excluded.policy_key`,
          branch,
          vmId,
          leaseExpiresAt,
          policyKey,
        );
        void this.host.scheduleNextAlarm().catch((error) => console.error("scheduleNextAlarm failed", error));
      },
      clearVmSession: (branch, vmId) => {
        sql.exec("DELETE FROM vm_session WHERE branch = ?1 AND vm_id = ?2", branch, vmId);
      },
      onVmBillableMs: (billableMs, size) => {
        if (Number.isFinite(billableMs) && billableMs > 0) {
          opts?.onBillableMs?.(billableMs);
        }
        const pending = this.recordVmBillableMs(billableMs, size, opts?.standaloneByok, opts?.standaloneModel);
        this.host.ctx.waitUntil(pending);
        opts?.onStandaloneSettlement?.(pending);
      },
      onVmExecStart: (timeoutS) => this.renewConcurrencySlotForCommand(timeoutS),
      onVmWait: ({ environmentWaitMs, bootMs }) => {
        const tracker = this.getOrRehydrateActiveTracker();
        if (!tracker) return;
        if (environmentWaitMs > 0) tracker.usage.environmentWaitMs = (tracker.usage.environmentWaitMs ?? 0) + environmentWaitMs;
        if (bootMs > 0) tracker.usage.vmBootMs = (tracker.usage.vmBootMs ?? 0) + bootMs;
        this.persistTrackerProgress(tracker);
      },
    });
  }

  /** The ready environment of this agent's `sandbox` (null: none, the bare image); see readySandboxEnvironment. */
  private async resolveSandboxEnvironment(waitMs: number): Promise<VmEnvironment | null> {
    const cfg = this.host.getConfig();
    if (!cfg.sandbox) return null;
    return readySandboxEnvironment(this.host.env, cfg.tenantId, cfg.sandbox, cfg.network, waitMs);
  }

  /**
   * A workspace agent's first run creates its repository (a new lineage: 0.4-1 s, most of it the platform creating the
   * Durable Object) while the model thinks, instead of when the first workspace tool call needs it. Nothing waits for
   * it here: every user of the repository still calls `ensureAgentRepository`, which joins this one in-flight creation
   * or, if it failed, tries again and reports that error to the tool call. A failure here is logged, never hidden.
   */
  private provisionRepoEarly(cfg: AgentConfig): void {
    const builtins = cfg.builtins ?? [];
    if (!builtins.includes("bash") && !builtins.includes("files")) return;
    if (cfg.repoId) return;
    this.host.ctx.waitUntil(this.host.ensureAgentRepository().then(
      () => {},
      (err: unknown) => {
        console.warn(JSON.stringify({
          event: "agent_repo_early_provision_failed",
          agentId: cfg.id,
          error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
        }));
      },
    ));
  }

  private recordFilesChanged(files: string[]): void {
    const tracker = this.getOrRehydrateActiveTracker();
    if (!tracker) return;
    for (const f of files) tracker.filesChanged.add(f);
    this.persistTrackerProgress(tracker);
  }

  /**
   * Keeps the run's TenantDO concurrency lease alive while it works. Called on every model
   * response and around every bash command. A renewal happens once SLOT_RENEW_INTERVAL_MS of the
   * lease is used up, or whenever the lease would lapse before `needUntil` (a long command's own
   * deadline), so at most one TenantDO call per interval and never on the critical path: a failure
   * is logged and the next opportunity retries.
   */
  private renewConcurrencySlotIfDue(tracker: ActiveRunTracker, needUntil = 0, now = Date.now()): void {
    if (!tracker.slotAcquired || tracker.settling || tracker.settled) return;
    const remaining = tracker.slotExpiresAt - now;
    const ttl = Math.max(SLOT_LEASE_TTL_MS, needUntil - now);
    if (remaining > SLOT_LEASE_TTL_MS - SLOT_RENEW_INTERVAL_MS && (needUntil === 0 || needUntil <= tracker.slotExpiresAt)) {
      return;
    }
    tracker.slotExpiresAt = now + ttl;
    const cfg = this.host.getConfig();
    this.host.ctx.waitUntil(
      getTenantStub(this.host.env, cfg.tenantId)
        .renewSlot(tracker.runId, cfg.id, ttl)
        .catch((err: unknown) => {
          tracker.slotExpiresAt = 0; // retry at the next opportunity
          console.warn("concurrency slot renew failed", tracker.runId, err instanceof Error ? err.message : String(err));
        }),
    );
  }

  /** A bash command is about to run for up to timeoutS: the lease must outlive it. */
  private renewConcurrencySlotForCommand(timeoutS: number): void {
    const tracker = this.getOrRehydrateActiveTracker();
    if (!tracker) return;
    const boundedS = Math.min(Math.max(Number.isFinite(timeoutS) ? timeoutS : 60, 1), MAX_COMMAND_LEASE_TIMEOUT_S);
    this.renewConcurrencySlotIfDue(tracker, Date.now() + boundedS * 1000 + SLOT_RENEW_INTERVAL_MS);
  }

  /** MONEY: a command's VM time, at the price of the instance type it ran at (lib/vm-size.ts, Cloudflare's cost). */
  private async recordVmBillableMs(billableMs: number, size: VmSize, standaloneByok?: boolean, standaloneModel?: string): Promise<void> {
    if (!Number.isFinite(billableMs) || billableMs <= 0) return;
    const tracker = this.getOrRehydrateActiveTracker();
    const cfg = this.host.readConfigOrNull();
    if (!cfg) return;
    if (tracker?.needsLegacyDefault) await this.pinLegacyModel(tracker, cfg);
    const model = tracker?.billingModel ?? standaloneModel ?? (await this.resolveDefaultConfig(cfg)).model;
    const addedCost = calculateVmCostUsd(billableMs, size);
    if (!tracker) {
      // MONEY: standalone VM execution (e.g. workflow bash step outside an active run) must still
      // record a durable charge-owed row in SQLite and flush it to TenantDO.
      const owed: OwedSettlement = {
        refId: `vm:${cfg.id}:${randomId("vm", 8)}`,
        tenantId: cfg.tenantId,
        kind: "vm",
        input: {
          responseCount: 0,
          model,
          inputTokens: 0,
          outputTokens: 0,
          vmMs: billableMs,
          vmUsd: addedCost,
          costUsd: addedCost,
          note: `Workflow VM ${cfg.key} (${cfg.id}) at ${size}`,
          agentId: cfg.id,
          ...(standaloneByok ? { byok: true } : {}),
        },
      };
      return this.owe(owed);
    }
    this.renewConcurrencySlotIfDue(tracker);
    tracker.usage.vmMs += billableMs;
    tracker.usage.vmUsd = Number(((tracker.usage.vmUsd ?? 0) + addedCost).toFixed(8));
    tracker.usage.vmMsByInstanceType = { ...tracker.usage.vmMsByInstanceType, [size]: (tracker.usage.vmMsByInstanceType?.[size] ?? 0) + billableMs };
    tracker.usage.costUsd = Number((tracker.usage.costUsd + addedCost).toFixed(8));
    this.persistTrackerProgress(tracker);
  }

  /**
   * One `usage.tool_recorded` event for a tool's own usage (a web search, a browser call): an opt-in type (only
   * endpoints that name it get it, never `*`), on the outbox and signing model responses' `usage.recorded` use, with
   * their run identity (gated on the run's actor, as those are). Retried on 5xx/429/transport failures; a 4xx is the
   * receiver's final answer. Its id is stable (`evt_usage_<key>_<runId>`, the key naming the tool call), so a
   * re-executed call or a retried delivery is one event a receiver counts once. `cost.usd` repeats `costUsd`.
   */
  private enqueueToolUsageEvent(
    cfg: AgentConfig,
    tracker: ActiveRunTracker,
    key: string,
    fields: Record<string, unknown> & { costUsd: number },
  ): void {
    if (!tracker.actor) return;
    const keyScope = tracker.billingKeyScope;
    this.host.enqueueAppWebhook(
      cfg.tenantId,
      "usage.tool_recorded",
      {
        agentId: cfg.id,
        runId: tracker.runId,
        actor: tracker.actor,
        context: cfg.toolIdentity?.context,
        ...(keyScope ? { keyScope } : {}),
        ...fields,
        cost: { usd: fields.costUsd, source: "catalog" },
      },
      { eventId: `evt_usage_${key}_${tracker.runId}`, retry: "server_errors" },
    );
  }

  /**
   * MONEY: one answered web search on the platform's key, at its provider's price. It is a platform cost whatever the
   * run's model billing is: in a platform-billed run it joins the run's `costUsd` (settled with the run, counted by its
   * spend limit); a BYOK run's settlement bills only VM and agent time, so there it is owed as its own settlement (and
   * still shown in the run's usage). Outside a run it is owed on its own.
   */
  private recordWebSearch(
    outcome: Pick<SearchOutcome, "provider" | "billing" | "priceUsd" | "fallbackFrom">,
    callId: string,
    tracker: ActiveRunTracker | null,
  ): void {
    const { provider, priceUsd } = outcome;
    const cfg = this.host.readConfigOrNull();
    // $0 is a search on the tenant's own key (counted below, never billed); anything else not billable is logged.
    if (!Number.isFinite(priceUsd) || priceUsd < 0 || !cfg) {
      // Never silent: an answered search that is not billed is logged with why.
      console.error(JSON.stringify({
        event: "web_search_unbilled",
        tenantId: cfg?.tenantId ?? "",
        agentId: cfg?.id ?? "",
        provider,
        callId,
        reason: !cfg ? "agent config missing" : `invalid price (${String(priceUsd)})`,
      }));
      return;
    }
    if (tracker) {
      this.enqueueToolUsageEvent(cfg, tracker, `search_${callId ? encodeURIComponent(callId) : randomId("call", 8)}`, {
        kind: "search",
        model: `web_search:${provider}`,
        provider,
        ...(outcome.fallbackFrom?.length
          ? { fallbackFrom: outcome.fallbackFrom.map((failure) => ({ provider: failure.provider, code: failure.code })) }
          : {}),
        searches: 1,
        billingMode: outcome.billing === "tenant" ? "byok" : "platform",
        costUsd: priceUsd,
        callId,
      });
    }
    if (priceUsd === 0) {
      // On the tenant's own key: counted, never billed.
      if (!tracker) return;
      tracker.usage.webSearches = (tracker.usage.webSearches ?? 0) + 1;
      this.persistTrackerProgress(tracker);
      return;
    }
    const owedSeparately = !tracker || tracker.usage.byok === true;
    if (owedSeparately) {
      const owed: OwedSettlement = {
        refId: `search:${cfg.id}:${tracker?.runId ?? "none"}:${callId || randomId("call", 8)}`,
        tenantId: cfg.tenantId,
        kind: "search",
        input: {
          responseCount: 0,
          model: `web_search:${provider}`,
          inputTokens: 0,
          outputTokens: 0,
          vmMs: 0,
          costUsd: priceUsd,
          note: `Web search (${provider}) ${cfg.key} (${cfg.id})`,
          agentId: cfg.id,
          ...(tracker?.actor ? { actor: tracker.actor } : {}),
        },
      };
      this.host.ctx.waitUntil(this.owe(owed));
    }
    if (!tracker) return;
    tracker.usage.webSearches = (tracker.usage.webSearches ?? 0) + 1;
    tracker.usage.webSearchUsd = Number(((tracker.usage.webSearchUsd ?? 0) + priceUsd).toFixed(8));
    tracker.usage.costUsd = Number((tracker.usage.costUsd + priceUsd).toFixed(8));
    this.renewConcurrencySlotIfDue(tracker);
    this.persistTrackerProgress(tracker);
  }

  /**
   * MONEY: one Browser Run response of a browser tool call, billed by its engine's per-hour price on the browser time
   * Cloudflare reported (`X-Browser-Ms-Used`). It is a platform cost whatever the run's model billing is, settled the way
   * a web search is: in a platform-billed run it joins `costUsd`; a BYOK run (or no run) owes it as its own settlement.
   * A response without the header is billed nothing and reported as `browser_ms_unreported`: browser time is never
   * guessed. An interactive session's time (`session` given, `callId` is `session:<id>`) is billed once, at its close; it
   * joins only the run that opened it, when closed there.
   * Each one with a run is also a `usage.tool_recorded` browser event (`response` numbers a call's responses); a session's
   * is sent wherever it closes, on the identity stored when it opened (`enqueueSessionUsageEvent`).
   */
  private recordBrowserUsage(
    usage: BrowserUsage,
    callId: string,
    response = 0,
    session?: SessionBill,
  ): void {
    const cfg = this.host.readConfigOrNull();
    if (!cfg) return;
    const active = this.toolTracker();
    // Fold session time into its owning run when it closes there. A later close settles separately
    // using the opening run's durable funding identity.
    const tracker = session
      ? (session.runId !== null && session.ownerRunId === session.runId && active?.runId === session.runId ? active : null)
      : active;
    const ms = usage.browserMsUsed;
    if (ms === undefined && usage.billing === "platform") {
      console.warn(JSON.stringify({ event: "browser_ms_unreported", engine: usage.engine, agentId: cfg.id, runId: tracker?.runId ?? null, callId }));
      recordCamelRunAnalytics(this.host.env, {
        event: "browser_ms_unreported",
        tenantId: cfg.tenantId,
        agentId: cfg.id,
        model: `browser:${usage.engine}`,
      });
    }
    // A tenant's own (cdp) browser is the tenant's cost: recorded, never billed. A session is billed at the rate it
    // opened at (captured on its row), never at a price set while it was open.
    const priceUsd = ms === undefined || usage.billing !== "platform" ? 0 : browserCostUsd(usage.engine, ms, session?.usdPerHour);
    const fields = {
      kind: "browser",
      model: `browser:${usage.engine}`,
      provider: usage.provider,
      engine: usage.engine,
      // null: Browser Run did not report this call's browser time (billed nothing, never guessed).
      browserMs: ms ?? null,
      billingMode: usage.billing === "tenant" ? "byok" : "platform",
      costUsd: priceUsd,
      callId,
    };
    if (session) {
      this.enqueueSessionUsageEvent(cfg, session, fields);
    } else if (tracker) {
      this.enqueueToolUsageEvent(cfg, tracker, `browser_${callId ? encodeURIComponent(callId) : randomId("call", 8)}_${response}`, fields);
    }
    if (priceUsd > 0 && (!tracker || tracker.usage.byok === true)) {
      const owner = session?.ownerRunId ? readRunBilling(this.host.ctx.storage.sql, session.ownerRunId) : null;
      const owed: OwedSettlement = {
        refId: `browser:${cfg.id}:${tracker?.runId ?? "none"}:${callId || "call"}:${randomId("brw", 8)}`,
        tenantId: cfg.tenantId,
        kind: "browser",
        input: {
          responseCount: 0,
          model: owner?.model && !owner.byok && isStarterCreditModel(owner.model) ? owner.model : `browser:${usage.engine}`,
          inputTokens: 0,
          outputTokens: 0,
          vmMs: 0,
          costUsd: priceUsd,
          note: `Browser (${usage.engine}, ${ms} ms${session ? `, session closed by ${session.closedBy}, ${session.idleMs} ms idle` : ""}) ${cfg.key} (${cfg.id})`,
          agentId: cfg.id,
          ...(tracker?.actor ? { actor: tracker.actor } : {}),
        },
      };
      this.host.ctx.waitUntil(this.owe(owed));
    }
    if (!tracker) return;
    tracker.usage.browserCalls = (tracker.usage.browserCalls ?? 0) + 1;
    if (ms !== undefined) tracker.usage.browserMs = (tracker.usage.browserMs ?? 0) + ms;
    if (priceUsd > 0) {
      tracker.usage.browserUsd = Number(((tracker.usage.browserUsd ?? 0) + priceUsd).toFixed(8));
      tracker.usage.costUsd = Number((tracker.usage.costUsd + priceUsd).toFixed(8));
    }
    this.renewConcurrencySlotIfDue(tracker);
    this.persistTrackerProgress(tracker);
  }

  /**
   * An interactive session's one `usage.tool_recorded` browser event, sent when its time is billed at close wherever that
   * is (the opening run, a later run, the idle reaper, the opening run's end, agent delete), on the identity stored when
   * it opened: `runId` is the opening run, `closedInRunId` a later run it closed in, `closedBy` how it closed, `idleMs`
   * its open time with no action in flight. Its id is
   * the one a close in the opening run always had (`evt_usage_browser_session%3A<id>_0_<openingRunId>`), so a retried
   * bill or delivery is one event. A session opened by a run without an actor sends none, as that run's model responses.
   */
  private enqueueSessionUsageEvent(cfg: AgentConfig, session: SessionBill, fields: { callId: string; costUsd: number } & Record<string, unknown>): void {
    const { identity, ownerRunId, runId } = session;
    if (!identity?.actor || !ownerRunId) return;
    this.host.enqueueAppWebhook(
      cfg.tenantId,
      "usage.tool_recorded",
      {
        agentId: cfg.id,
        runId: ownerRunId,
        ...(runId && runId !== ownerRunId ? { closedInRunId: runId } : {}),
        actor: identity.actor,
        context: identity.context,
        ...(identity.keyScope ? { keyScope: identity.keyScope } : {}),
        ...fields,
        closedBy: session.closedBy,
        idleMs: session.idleMs,
        cost: { usd: fields.costUsd, source: "catalog" },
      },
      {
        eventId: `evt_usage_browser_${encodeURIComponent(fields.callId)}_0_${ownerRunId}`,
        retry: "server_errors",
        outlivesAgent: session.closedBy === "agent_delete",
      },
    );
  }

  /** The event identity a session opened in `runId` keeps (see `SessionUsageIdentity`): null without the run's actor. */
  private sessionUsageIdentity(runId: string | null): SessionUsageIdentity | null {
    const tracker = this.toolTracker();
    if (!runId || !tracker || tracker.runId !== runId || !tracker.actor) return null;
    const context = this.host.readConfigOrNull()?.toolIdentity?.context;
    return {
      actor: tracker.actor,
      ...(context ? { context } : {}),
      ...(tracker.billingKeyScope ? { keyScope: tracker.billingKeyScope } : {}),
    };
  }

  private toolTracker(): ActiveRunTracker | null {
    return this.standaloneTool.getStore() ? null : this.getOrRehydrateActiveTracker();
  }

  private toolKeyScope(cfg: AgentConfig): string | null {
    const tracker = this.toolTracker();
    return tracker ? tracker.billingKeyScope : cfg.keyScope ?? null;
  }

  private async admitPaidTool(priceUsd = 0): Promise<void> {
    const cfg = this.host.getConfig();
    const tracker = this.toolTracker();
    const profile = await getTenantStub(this.host.env, cfg.tenantId).getProfile();
    const billingModel = tracker?.usage.byok ? undefined : tracker?.billingModel;
    await withFundingReport(this.host.env, { tenantId: cfg.tenantId, model: billingModel, billing: tracker?.usage.byok ? "byok" : "platform", surface: "tool" }, () => {
      const available = assertPlatformFunds(profile, billingModel, Boolean(platformCreditReserve(this.host.env, cfg.tenantId)));
      const incurred = tracker && !tracker.usage.byok ? tracker.usage.costUsd : 0;
      if (incurred >= available || priceUsd > available - incurred) {
        throw new ApiError(402, "insufficient_credits", "Insufficient platform credit or monthly headroom for this tool");
      }
    });
  }

  /**
   * The agent's browser: Cloudflare Browser Run (default, with its `browser.engine` as the default engine), or with
   * `browser: { provider: "cdp" }` the tenant's own `cdp` provider record (the key scope's when the run has one). A
   * missing record is an error, never camelRun's browser in its place.
   */
  private async browserProviderFor(cfg: AgentConfig): Promise<BrowserProvider> {
    const setting = cfg.browser;
    if (!setting || setting.provider === "cloudflare") {
      const provider = cloudflareBrowserProvider(this.host.env, setting?.engine ? { defaultEngine: setting.engine } : {});
      return {
        ...provider,
        quickAction: async (action, payload, engine, opts) => {
          if (engine !== "cdp" && BROWSER_PRICE_USD_PER_HOUR[engine] > 0) await this.admitPaidTool();
          return provider.quickAction(action, payload, engine, opts);
        },
      };
    }
    return cdpBrowserProvider(await this.cdpEndpointFor(cfg));
  }

  /** The tenant's `cdp` provider record as an endpoint (the key scope's when the run has one), or a specific error. */
  private async cdpEndpointFor(cfg: AgentConfig): Promise<ReturnType<typeof cdpEndpointFromRecord>> {
    const scope = this.toolKeyScope(cfg);
    let cred;
    try {
      cred = await getTenantStub(this.host.env, cfg.tenantId).getProviderSecret("cdp", scope);
    } catch (error) {
      console.error({ message: "cdp provider lookup failed", agentId: cfg.id, error: error instanceof Error ? error.message : String(error) });
      throw new ApiError(503, "browser_provider_lookup_failed", "browser_provider_lookup_failed: could not read this account's cdp browser record; try again");
    }
    if (!cred) {
      const where = scope ? `key scope '${scope}'` : "this account";
      const route = scope ? `/v2/key-scopes/${scope}/providers/cdp` : "/v2/providers/cdp";
      throw new ApiError(
        400,
        "browser_provider_not_configured",
        `browser_provider_not_configured: this agent's browser is provider "cdp", but ${where} has no cdp provider record (PUT ${route} with the browser's DevTools WebSocket URL as baseUrl). camelRun's own browser is not used in its place.`,
      );
    }
    return cdpEndpointFromRecord(cred, this.host.env);
  }

  private browserSessionManager: BrowserSessionManager | null = null;

  /** This agent's interactive browser sessions (`browser-session/`): one manager per object. */
  browserSessions(): BrowserSessionManager {
    this.browserSessionManager ??= createBrowserSessionManager({
      env: this.host.env,
      sql: this.host.ctx.storage.sql,
      alarmJobs: this.host.alarmJobs,
      getConfig: () => this.host.getConfig(),
      keyScope: () => this.toolKeyScope(this.host.getConfig()),
      admitPaidBrowser: () => this.admitPaidTool(),
      cdpEndpoint: () => this.cdpEndpointFor(this.host.getConfig()),
      onUsage: (usage, ref, bill) => this.recordBrowserUsage(usage, ref, 0, bill),
      usageIdentity: (runId) => this.sessionUsageIdentity(runId),
      ensureRepo: () => this.host.ensureAgentRepository(),
      onFilesChanged: (files) => this.recordFilesChanged(files),
      onRepoCommit: (tenantId, repoId, commit) => this.updateRepoCommit(tenantId, repoId, commit),
    });
    return this.browserSessionManager;
  }

  /**
   * Direct search providers' credentials, decided as model keys are: the tenant's own record for the provider (the
   * run's key scope's when it has one) is used with $0 billing, and a record never borrows a platform key (headers-only
   * records send only their headers). With no record, an unscoped agent uses the platform key at the platform price;
   * a key scope never uses a platform key.
   */
  private searchCredentials(cfg: AgentConfig): SearchCredentialResolver {
    const env = this.host.env;
    const scope = this.toolKeyScope(cfg);
    const platform = platformSearchCredentials(env);
    return async (id) => {
      let rec;
      try {
        rec = await getTenantStub(env, cfg.tenantId).getProviderSecret(id, scope);
      } catch (error) {
        // Treating a failed lookup as "no tenant key" would silently put a BYOK tenant on the platform's key.
        console.error({ message: "search provider key lookup failed", provider: id, error: error instanceof Error ? error.message : String(error) });
        throw new WebSearchError("search_provider_lookup_failed", `could not read the account's ${id} key; try again`, id);
      }
      if (rec) {
        const headers = rec.headers && Object.keys(rec.headers).length > 0 ? rec.headers : undefined;
        if (!rec.apiKey && !headers) {
          throw new WebSearchError("search_provider_key_missing", `the ${scope ? `key scope '${scope}'` : "account"}'s ${id} record has no key or headers`, id);
        }
        return { source: "tenant", apiKey: rec.apiKey, ...(headers ? { headers } : {}), baseUrl: rec.baseUrl };
      }
      if (scope) {
        throw new WebSearchError(
          "search_provider_key_missing",
          `key scope '${scope}' has no ${id} key (PUT /v2/key-scopes/${scope}/providers/${id}); a key scope never uses the platform's key`,
          id,
        );
      }
      return platform(id);
    };
  }

  private accrueAgentTime(tracker: ActiveRunTracker, now?: number): void {
    this.progress.accrueAgentTime(tracker, now);
  }

  syncAgentTimeToParks(runId: string): void {
    this.progress.syncAgentTimeToParks(runId);
  }

  private persistTrackerProgress(tracker: ActiveRunTracker): void {
    this.progress.persistTrackerProgress(tracker);
  }

  private ensureExtensionsInstalled(cfg: AgentConfig): Promise<void> {
    return Effect.runPromise(this.extensions.ensureExtensionsInstalled(cfg));
  }

  /** T5: an image the model did not get is a visible run event, not only text in the request. */
  private warnImagesOmitted(reasons: string[]): void {
    const runId = this.activeTracker?.runId;
    if (!runId) return;
    this.host.recordAndBroadcastEvent(runId, "run_warning", {
      runId,
      code: "image_omitted",
      message: `${reasons.length} image${reasons.length === 1 ? "" : "s"} left out of the model request: ${[...new Set(reasons)].join("; ")}`,
    });
  }

  private ensureMcpExtensionReady(cfg: AgentConfig): Promise<void> {
    return Effect.runPromise(this.extensions.ensureMcpExtensionReady(cfg).pipe(Effect.mapError(toApiError)));
  }

  private resolveEnabledTools(cfg: AgentConfig) {
    return this.extensions.resolveEnabledTools(cfg);
  }

  resolveDefaultConfig(cfg: AgentConfig, defaultModel?: string): Promise<AgentConfig> {
    return Effect.runPromise(this.models.resolveDefaultConfig(cfg, defaultModel));
  }

  assertRunAdmission(cfg: AgentConfig, keyScope: string | null, hints?: StartRunHints): Promise<void> {
    return Effect.runPromise(this.models.assertRunAdmission(cfg, keyScope, hints).pipe(Effect.mapError(toApiError)));
  }

  private assertPlatformLlmCredits(cfg: AgentConfig) {
    return Effect.runPromise(this.models.assertPlatformLlmCredits(cfg).pipe(Effect.mapError(toApiError)));
  }

  private assertVmComputeCredits(cfg: AgentConfig) {
    return Effect.runPromise(this.models.assertVmComputeCredits(cfg).pipe(Effect.mapError(toApiError)));
  }

  private buildAgentChange(
    cfg: AgentConfig,
    maxTurns?: number,
  ): AgentChange {
    const enabledTools = this.resolveEnabledTools(cfg).map(({ tool }) => tool);

    const modelRef = parsePiModelRef(cfg.model, this.host.env);
    const resolvedModel = this.models.currentModels?.getModel(modelRef.provider, modelRef.modelId);
    // A reasoning model with no thinking level gets "low", never "off": pi-ai sends "off" as `reasoning: none` (or
    // thinking disabled), which about a third of OpenRouter's reasoning models and OpenAI's chat-latest refuse with a
    // 400 ("Reasoning is mandatory"). An explicit "off" is kept; the provider wrapper retries it once at "low".
    const thinkingLevel: AgentChange["thinkingLevel"] = agentThinkingLevel(
      cfg.thinkingLevel,
      `${modelRef.provider}/${modelRef.modelId}`,
      resolvedModel?.reasoning,
    );

    return buildAgentChangePayload({
      model: modelRef,
      thinkingLevel,
      instructions: cfg.instructions,
      language: cfg.language,
      tools: enabledTools,
      maxTurns,
      verbatimInstructions: sendsInstructionsVerbatim(cfg),
    });
  }

  private agentChangeFingerprint(change: AgentChange): string {
    return computeAgentChangeFingerprint(change);
  }

  private activeRunRow(): { id: string; status: string; max_steps: number } | undefined {
    return this.host.ctx.storage.sql
      .exec<{ id: string; status: string; max_steps: number }>(
        `SELECT id, status, max_steps FROM runs
         WHERE status IN ('running', 'input_required') AND batched_into IS NULL
         ORDER BY started_at DESC
         LIMIT 1`,
      )
      .toArray()[0];
  }

  private activeRunMaxTurns(): number | undefined {
    const row = this.activeRunRow();
    return row && row.max_steps > 0 ? row.max_steps : undefined;
  }

  private async syncConversationConfig(
    conv: NonNullable<Awaited<ReturnType<PiAgentEngine["getRootConversation"]>>>,
    cfg: AgentConfig,
    maxTurns?: number,
  ): Promise<void> {
    const nextChange = this.buildAgentChange(cfg, maxTurns);
    const nextFp = this.agentChangeFingerprint(nextChange);
    if (nextFp !== this.lastAppliedAgentConfigFp) {
      await conv.configure(nextChange, BG);
      this.lastAppliedAgentConfigFp = nextFp;
    }
  }

  /**
   * MONEY: a platform-billed response whose cost is pending (OpenRouter reported none) or unknown is owed through the
   * outbox; TenantDO reads the exact cost afterwards, or alerts and pauses the model. Never billed at a guess.
   */
  private async owePendingCost(cfg: AgentConfig, ev: BillingUsageEvent, key: string, actor?: string): Promise<void> {
    await this.owe({
      refId: `cost:${cfg.id}:${key}`,
      tenantId: cfg.tenantId,
      kind: "pending_cost",
      input: {
        responseCount: 0,
        model: `${ev.provider}/${ev.model}`,
        inputTokens: 0,
        outputTokens: 0,
        vmMs: 0,
        costUsd: 0,
        generationId: ev.costPending?.generationId ?? null,
        note: `Agent ${cfg.key} (${cfg.id}) ${ev.costPending?.generationId ? `generation ${ev.costPending.generationId}` : "unpriced response"}`,
        agentId: cfg.id,
        ...(actor ? { actor } : {}),
      },
    });
  }

  private async handleBillingUsage(ev: BillingUsageEvent): Promise<void> {
    const tracker = ev.standaloneCompaction ? null : this.getOrRehydrateActiveTracker();
    // MONEY: a compaction task can make several paid responses; each settles under its own id. The first keeps the id
    // a task's only response always had, so a settlement queued before this change is still the same one (#1440).
    const response = ev.responseIndex ? `:${ev.responseIndex}` : "";
    if (!tracker) {
      if (!ev.standaloneCompaction) return;
      if (ev.inputTokens <= 0 && ev.outputTokens <= 0 && ev.costUsd <= 0) return;
      const cfg = this.host.getConfig();
      const { isByok } = ev.standaloneCompaction;
      const costUsd = isByok ? 0 : ev.costUsd;
      if ((ev.costPending || ev.costUnknown) && !isByok) await this.owePendingCost(cfg, ev, `compaction:${ev.taskId}${response}`);
      // MONEY: the charge-owed row is the durable record; delivery to TenantDO may fail and is retried.
      await this.owe({
        refId: `compaction:${cfg.id}:${ev.taskId}${response}`,
        tenantId: cfg.tenantId,
        kind: "compaction",
        input: {
          responseCount: 0,
          model: `${ev.provider}/${ev.model}`,
          inputTokens: ev.inputTokens,
          outputTokens: ev.outputTokens,
          cacheReadTokens: ev.cacheReadTokens,
          vmMs: 0,
          costUsd,
          note: `Compaction ${cfg.key} (${cfg.id})`,
          agentId: cfg.id,
          ...(isByok ? { byok: true } : {}),
        },
      });
      return;
    }
    const cfg = this.host.getConfig();
    this.renewConcurrencySlotIfDue(tracker);
    tracker.usage.inputTokens += ev.inputTokens;
    tracker.usage.outputTokens += ev.outputTokens;
    tracker.usage.cacheReadTokens = (tracker.usage.cacheReadTokens ?? 0) + ev.cacheReadTokens;
    if (ev.cacheWriteTokens) {
      tracker.usage.cacheWriteTokens = (tracker.usage.cacheWriteTokens ?? 0) + ev.cacheWriteTokens;
    }
    tracker.usage.costUsd = Number((tracker.usage.costUsd + ev.costUsd).toFixed(8));
    if (ev.reasoningRetried) tracker.usage.reasoningRetries = (tracker.usage.reasoningRetries ?? 0) + 1;
    if ((ev.costPending || ev.costUnknown) && !tracker.usage.byok) {
      await this.owePendingCost(cfg, ev, `${tracker.runId}:${ev.taskId}${response}`, tracker.actor);
    }

    if (tracker.actor) {
      this.transactionSync(() => {
        this.persistTrackerProgress(tracker);
        this.host.enqueueAppWebhook(cfg.tenantId, "usage.recorded", {
          agentId: cfg.id,
          runId: tracker.runId,
          actor: tracker.actor,
          context: cfg.toolIdentity?.context,
          model: tracker.billingModel,
          kind: ev.kind ?? "response",
          input: ev.inputTokens,
          output: ev.outputTokens,
          cacheRead: ev.cacheReadTokens,
          cost: { usd: ev.costUsd, source: "catalog" },
        });
      });
      void this.host.scheduleNextAlarm().catch((error) => console.error("scheduleNextAlarm failed", error));
    } else {
      this.persistTrackerProgress(tracker);
    }
  }

  private async handleInputRequired(ev: HumanInputRequiredEvent): Promise<void> {
    const tracker = this.activeTracker;
    const runId = tracker?.runId ?? this.findMostRecentActiveRunId();
    if (!runId) return;

    const meta: PiPendingInputMetadata = {
      engine: "pi",
      piTaskId: ev.taskId,
      piConversationId: ev.conversationId,
      toolName: ev.toolName,
      ...(ev.mcpInput ? { mcpInput: ev.mcpInput } : {}),
    };

    const inserted = this.host.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO inputs (id, run_id, tool_call_id, kind, prompt_json, status, answer_json, pending_turn_json, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'pending', NULL, ?6, ?7)`,
      ev.inputId,
      runId,
      ev.toolCallId,
      ev.kind,
      JSON.stringify(ev.prompt),
      JSON.stringify(meta),
      ev.expiresAt,
    );
    if (!inserted.rowsWritten) return;

    // MONEY: close the running segment (agent time stops while waiting on a human) in the same synchronous block as
    // the status flip: accrue, clear the marker and persist usage first, no await in between.
    if (tracker) {
      this.accrueAgentTime(tracker);
      tracker.agentSegStartedAt = null;
      this.persistTrackerProgress(tracker);
    } else {
      closeRunAgentSegmentSql(this.host.ctx.storage.sql, runId);
    }
    this.host.ctx.storage.sql.exec(
      `UPDATE runs SET status = 'input_required' WHERE id = ?1`,
      runId,
    );
    let release: Promise<void> | undefined;
    if (tracker) {
      tracker.pausedForInput = true;
      this.persistTrackerProgress(tracker);
      if (tracker.slotAcquired) {
        tracker.slotAcquired = false;
        const cfg = this.host.getConfig();
        release = getTenantStub(this.host.env, cfg.tenantId)
          .releaseSlot(runId)
          .catch((err: unknown) => {
            console.warn("concurrency slot release failed", runId, err instanceof Error ? err.message : String(err));
          });
      }
    }

    this.host.recordAndBroadcastEvent(runId, "input_required", {
      inputId: ev.inputId,
      kind: ev.kind,
      toolCallId: ev.toolCallId,
      prompt: ev.prompt,
      expiresAt: ev.expiresAt,
      input: {
        id: ev.inputId,
        runId,
        toolCallId: ev.toolCallId,
        kind: ev.kind,
        prompt: ev.prompt,
        status: "pending",
        expiresAt: ev.expiresAt,
      },
    });
    if (release) await release;
    this.host.setActiveRunId(null);
    this.host.notifyRunWaiters(runId);
  }

  private handleInputCancelled(inputId: string): void {
    this.host.ctx.storage.sql.exec(
      `UPDATE inputs SET status = 'cancelled', pending_turn_json = NULL WHERE id = ?1 AND status = 'pending'`,
      inputId,
    );
  }

  /**
   * pi owns the expiry of human input: its parked tool or gate woke past `until` and is about to return the
   * expired result, so the run goes on (docs/guides/human-input.md: "the runtime answers for the person, and
   * the model goes on with its turn"). Mark the row expired and say so, exactly once, then put the run back
   * to running. Replay-safe: a rerun finds the row resolved and the run running, and does nothing.
   */
  async handleInputExpired(inputId: string): Promise<void> {
    try {
      const sql = this.host.ctx.storage.sql;
      const row = sql
        .exec<{ run_id: string; status: string }>(`SELECT run_id, status FROM inputs WHERE id = ?1 LIMIT 1`, inputId)
        .toArray()[0];
      if (!row) return;
      const won = sql.exec(
        `UPDATE inputs SET status = 'expired', pending_turn_json = NULL WHERE id = ?1 AND status = 'pending'`,
        inputId,
      ).rowsWritten > 0;
      if (won) {
        this.host.recordAndBroadcastEvent(row.run_id, "input_resolved", { id: inputId, status: "expired" });
      } else if (row.status !== "expired") {
        return; // answered or cancelled: that path owns the run
      }
      const paused = sql
        .exec(`SELECT 1 FROM runs WHERE id = ?1 AND status = 'input_required' LIMIT 1`, row.run_id)
        .toArray().length > 0;
      if (paused) await this.resumeRunAfterInput(row.run_id, inputId, this.host.getConfig());
    } catch (error) {
      console.error("input expiry bookkeeping failed", inputId, error);
    }
  }

  private findMostRecentActiveRunId(): string | null {
    const row = this.host.ctx.storage.sql
      .exec<{ id: string }>(
        `SELECT id FROM runs WHERE status IN ('running', 'queued', 'input_required') ORDER BY started_at DESC LIMIT 1`,
      )
      .toArray()[0];
    return row?.id ?? null;
  }

  /**
   * Ensures the Pi root conversation exists. Idempotent: if the Pi root already
   * exists, `harness.root` is skipped.
   */
  async ensureRoot(cfg?: AgentConfig, maxTurns?: number): Promise<{ created: boolean }> {
    await this.ensureStarted();
    const curCfg = cfg ?? this.host.getConfig();
    await this.ensureExtensionsInstalled(curCfg);

    if (this.rootReady || this.hasPiRootConversation()) {
      this.rootReady = true;
      return { created: false };
    }

    const initialChange = this.buildAgentChange(await this.resolveDefaultConfig(curCfg, this.models.currentModelId), maxTurns);
    const { created } = await this.harness.root({
      agent: initialChange,
    });
    if (created) {
      this.lastAppliedAgentConfigFp = this.agentChangeFingerprint(initialChange);
    }

    this.rootReady = true;
    return { created };
  }

  /**
   * Imports legacy/v1 or exported messages directly into `pi-durable` (either creating
   * the root conversation or appending to an existing root conversation for chunked imports).
   * Splits large imports into memory-safe batches without breaking tool-call/result pairs.
   */
  async importV1Messages(
    cfg: AgentConfig,
    messages: readonly StoredMessage[],
    opts?: { append?: boolean; compaction?: LegacyCompactionRow | null },
  ): Promise<{ imported: number; alreadyImported: boolean; messageCount: number }> {
    cfg = await this.resolveDefaultConfig(cfg);
    await this.ensureStarted();
    await this.ensureExtensionsInstalled(cfg);
    const modelRef = parsePiModelRef(cfg.model, this.host.env);

    const rootExists = this.rootReady || this.hasPiRootConversation();
    if (!opts?.append && rootExists) {
      this.rootReady = true;
      const existingCount = (await this.getMessageCount()) ?? 0;
      if (existingCount > 0) {
        return { imported: 0, alreadyImported: true, messageCount: existingCount };
      }
    }

    const MAX_BATCH_ROWS = 100;
    const MAX_BATCH_BYTES = 2 * 1024 * 1024;
    const batches: StoredMessage[][] = [];
    let currentBatch: StoredMessage[] = [];
    let currentBytes = 0;

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!;
      const msgBytes = JSON.stringify(msg.content ?? {}).length;
      const shouldFlush =
        currentBatch.length > 0 &&
        msg.role !== "tool" &&
        (currentBatch.length >= MAX_BATCH_ROWS || currentBytes + msgBytes > MAX_BATCH_BYTES);
      if (shouldFlush) {
        batches.push(currentBatch);
        currentBatch = [];
        currentBytes = 0;
      }
      currentBatch.push(msg);
      currentBytes += msgBytes;
    }
    if (currentBatch.length > 0) {
      batches.push(currentBatch);
    }

    const persistMeta = (importedMeta: ImportedEntryMeta[]) => {
      if (importedMeta.length === 0) return;
      this.transactionSync(() => {
        for (const item of importedMeta) {
          this.recordEntryMeta(item.entryId, item.runId, item.meta);
        }
      });
    };

    let imported = 0;
    let startIndex = 0;
    if (!rootExists) {
      const firstBatch = batches[0] ?? [];
      const initialChange = this.buildAgentChange(cfg);
      let importedMeta: ImportedEntryMeta[] = [];
      let batchImported = 0;
      const { created } = await this.harness.root({
        agent: initialChange,
        init: async (tx, convId) => {
          if (firstBatch.length > 0 || opts?.compaction) {
            const res = await importLegacyTranscriptToPi(
              tx,
              convId,
              opts?.compaction ?? null,
              firstBatch,
              modelRef,
            );
            importedMeta = res.importedMeta;
            batchImported = res.importedEntries;
          }
        },
      });
      if (created) {
        this.lastAppliedAgentConfigFp = this.agentChangeFingerprint(initialChange);
        persistMeta(importedMeta);
        imported += batchImported;
        startIndex = 1;
      }
      this.rootReady = true;
    } else {
      this.rootReady = true;
    }

    if (startIndex < batches.length) {
      const pi = await this.harness.pi();
      for (let i = startIndex; i < batches.length; i++) {
        const batch = batches[i]!;
        if (batch.length === 0) continue;
        let importedMeta: ImportedEntryMeta[] = [];
        let batchImported = 0;
        await pi.commit(async (tx) => {
          const res = await importLegacyTranscriptToPi(
            tx,
            ROOT_CONVERSATION_ID,
            i === 0 ? (opts?.compaction ?? null) : null,
            batch,
            modelRef,
          );
          importedMeta = res.importedMeta;
          batchImported = res.importedEntries;
        }, BG);
        persistMeta(importedMeta);
        imported += batchImported;
      }
    } else if (startIndex === 0 && opts?.compaction) {
      const pi = await this.harness.pi();
      await pi.commit(async (tx) => {
        const res = await importLegacyTranscriptToPi(
          tx,
          ROOT_CONVERSATION_ID,
          opts.compaction ?? null,
          [],
          modelRef,
        );
        imported += res.importedEntries;
      }, BG);
    }

    const messageCount = (await this.getMessageCount()) ?? imported;
    return { imported, alreadyImported: false, messageCount };
  }

  private pinLegacyModel(tracker: ActiveRunTracker, cfg: AgentConfig, defaultModel?: string) {
    return Effect.runPromise(this.models.pinLegacyModel(tracker, cfg, defaultModel));
  }

  private refreshModels(cfg: AgentConfig, opts?: { keyScope?: string | null; hints?: StartRunHints }): Promise<void> {
    return Effect.runPromise(this.models.refreshModels(cfg, opts).pipe(Effect.mapError(toApiError)));
  }

  private async buildUserInputWithFiles(
    cfg: AgentConfig,
    prompt: string,
    refs: Array<{ lineage: string; file: RunFile }>,
  ): Promise<{ userInput: UserInput; verifiedFiles: StoredRunFile[] }> {
    if (refs.length === 0) {
      return { userInput: prompt, verifiedFiles: [] };
    }
    const cfs = new CamelFsClient(this.host.env, cfg.tenantId);
    // Fit image attachments to the conversation model's limits (pi-durable `fitImage`), unless the
    // model cannot take images, which keeps the fixed-side resize of oversize images.
    const modelRef = parsePiModelRef(cfg.model, this.host.env);
    const model = this.models.currentModels?.getModel(modelRef.provider, modelRef.modelId);
    const fit = model && !model.input.includes("image")
      ? undefined
      : { limits: imageLimits(model), processor: createCloudflareImageProcessor(this.host.env.IMAGES) };
    const verified = await verifyRunFiles(cfs, refs, {
      env: this.host.env,
      tenantId: cfg.tenantId,
      ...(fit ? { fit } : {}),
    });

    const blocks: (TextContent | ImageContent)[] = [];
    const lines = [
      prompt,
      ...verified.map(
        (f) =>
          `Workspace attachment ${JSON.stringify(f.path)} at commit ${f.commit} (${f.contentType}, ${f.size} bytes).`,
      ),
    ].filter(Boolean);
    blocks.push({ type: "text", text: lines.join("\n") });

    for (const f of verified) {
      if (!isImageAttachment(f)) continue;
      const bucket = requireProductionBinding(this.host.env, "MEDIA_BUCKET", this.host.env.MEDIA_BUCKET) ? abuseMeteredBucket(this.host.env, cfg.tenantId, this.host.env.MEDIA_BUCKET!) : undefined;
      if (f.resized && bucket) {
        blocks.push(storedPiImage(cfg.tenantId, f.resized));
        continue;
      }
      const read = await cfs.read(f.lineage, { at: f.commit, path: f.path, limit: f.size + 1 });
      if (read.base64) {
        blocks.push(await persistPiImage(
          { type: "image", mimeType: f.contentType, data: read.base64 },
          cfg.tenantId,
          bucket,
        ));
      }
    }

    return { userInput: blocks, verifiedFiles: verified };
  }

  ensureWatchingActiveRun(): void {
    const tracker = this.activeTracker;
    if (
      !tracker ||
      tracker.settling ||
      tracker.settled ||
      tracker.pausedForInput ||
      tracker.aborted ||
      tracker.watchHandle ||
      tracker.watchStarting ||
      !this.harness.isOpen()
    ) {
      return;
    }
    void this.startWatchForTracker(tracker).catch(() => {});
  }

  private syncRunEntriesFromPi(tracker: ActiveRunTracker, through?: EntryId): Promise<void> {
    return Effect.runPromise(this.progress.syncRunEntriesFromPi(tracker, through));
  }

  private startWatchForTracker(tracker: ActiveRunTracker): Promise<void> {
    return this.progress.startWatchForTracker(tracker);
  }

  private trackSubmissionSettlement(
    tracker: ActiveRunTracker,
    attachWatch = false,
  ): Promise<void> {
    if (tracker.watchPromise) return tracker.watchPromise;
    const work = (async () => {
      const cfg = this.host.getConfig();
      const tenantStub = getTenantStub(this.host.env, cfg.tenantId);
      let warnedAboutBoundary = false;
      const warnIfBoundaryMissing = () => {
        if (tracker.baselineEntryId !== null || warnedAboutBoundary) return;
        warnedAboutBoundary = true;
        console.warn(JSON.stringify({
          event: "run_recovery_boundary_missing",
          agentId: cfg.id,
          runId: tracker.runId,
        }));
      };

      try {
        if (attachWatch && !tracker.watchHandle) {
          await this.startWatchForTracker(tracker).catch(() => {});
        }
        const result = await this.harness.wait(tracker.runId);

        // Give the last watch publication a chance to flush, then finish from Pi's committed transcript.
        tracker.settling = true;
        if (tracker.watchHandle) {
          await new Promise((r) => setTimeout(r, 0));
          const watch = tracker.watchHandle;
          tracker.watchHandle = null;
          await watch?.stop();
        }
        await tracker.watchProcessing;
        await Effect.runPromise(this.progress.refreshRunSubmission(tracker));
        warnIfBoundaryMissing();
        if (tracker.baselineEntryId !== null && (result.status === "done" || result.reason !== "not_found")) {
          // A persisted baseline can exist even if the isolate stopped before Pi accepted the prompt.
          const pi = await this.harness.pi();
          this.progress.observeFollowingRun(tracker, await pi.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BG));
          await this.syncRunEntriesFromPi(tracker);
        }

        if (tracker.settled) return;

        await this.recordRunRepoCommit(tracker, this.host.readConfigOrNull() ?? cfg);

        const effectiveSpentUsd = Number((tracker.usage.costUsd + tracker.delegatedCostUsd).toFixed(8));
        const postRunSpendError =
          tracker.spendLimitError ??
          (tracker.spendLimitUsd !== null &&
          tracker.spendLimitUsd >= 0 &&
          effectiveSpentUsd > tracker.spendLimitUsd
            ? {
                code: "spend_limit_exceeded",
                message: `Run spend limit exceeded ($${effectiveSpentUsd.toFixed(6)} > $${tracker.spendLimitUsd.toFixed(6)})`,
              }
            : null);

        // An outcome the grader could not evaluate fails the run: the answer stood, but no verdict was made.
        const graderError = result.status === "done" && !postRunSpendError
          ? readRunOutcome(this.host.ctx.storage.sql, tracker.runId)?.evaluations.at(-1)?.error
          : undefined;
        if (graderError) {
          this.finishTrackedRun(tracker, { status: "failed", error: { code: "outcome_grader_failed", message: graderError } });
        } else if (result.status === "done" && !postRunSpendError) {
          const text = result.text || tracker.accumulatedText;
          const output = tracker.outputSchema ? tryParseStructuredOutput(text) : null;
          const outputGrade = tracker.outputSchema ? await this.gradeFinalAnswer(tracker, tracker.outputSchema, text) : undefined;
          this.finishTrackedRun(tracker, { status: "completed", text, output, outputGrade });
        } else {
          const isCancelled =
            !postRunSpendError &&
            (tracker.aborted || (result.status !== "done" && result.reason === "aborted"));
          const error = postRunSpendError
            ? postRunSpendError
            : isCancelled
              ? { code: "cancelled", message: "Cancelled via abort" }
              : (() => {
                  const code = (result.status !== "done" ? result.reason : null) || "run_failed";
                  const detail = result.status !== "done" ? result.detail : undefined;
                  // The provider's own message (scrubbed, truncated), not just the reason.
                  if (code === "model_error") {
                    const modelError = modelErrorFromProvider(detail);
                    // An explicit "off" the provider refuses is the caller's setting, not retried at another level.
                    if (modelError.providerError === "reasoning_required" && cfg.thinkingLevel === "off") {
                      return { ...modelError, code: "reasoning_required" };
                    }
                    return modelError;
                  }
                  return {
                    code,
                    message: detail
                      ? `Run ended unanswered (${code}): ${scrubProviderError(detail)}`
                      : `Run ended unanswered (${code})`,
                  };
                })();
          this.finishTrackedRun(tracker, { status: isCancelled ? "cancelled" : "failed", error });
        }
        tracker.settled = true;
      } catch (err) {
        warnIfBoundaryMissing();
        tracker.settling = true;
        const apiErr = extractApiError(err);
        const code = apiErr?.code ?? "run_failed";
        const message = apiErr?.message ?? (err instanceof Error ? err.message : String(err));
        this.finishTrackedRun(tracker, {
          status: "failed",
          error: { code, message, ...(apiErr?.providerError ? { providerError: apiErr.providerError } : {}) },
        });
        tracker.settled = true;
      } finally {
        if (tracker.watchHandle) {
          await tracker.watchHandle.stop().catch(() => {});
          tracker.watchHandle = null;
        }
        // MONEY: finishTrackedRun wrote the charge-owed row with the terminal state (on every branch above).
        // Deliver it now; a failure leaves the row for the periodic retry armed by scheduleNextAlarm below.
        await this.flushSettlement(`run:${tracker.runId}`);
        if (tracker.slotAcquired) {
          tracker.slotAcquired = false;
          await tenantStub.releaseSlot(tracker.runId).catch((err: unknown) => {
          console.warn("concurrency slot release failed", tracker.runId, err instanceof Error ? err.message : String(err));
        });
        }
        if (this.activeTracker === tracker) {
          this.activeTracker = null;
        }
        if (this.host.getActiveRunId() === tracker.runId) {
          this.host.setActiveRunId(null);
        }
        if (!this.host.isDestroying()) {
          await this.host.scheduleNextAlarm().catch(() => {});
        }
        this.host.onRunSettled?.(tracker.runId);
        this.host.notifyRunWaiters(tracker.runId);
      }
    })();

    tracker.watchPromise = work;
    this.host.ctx.waitUntil(work);
    return work;
  }

  /**
   * Record a charge owed outside a run (compaction, dream): the row is the durable fact, then one delivery is
   * attempted right away. The row survives a failed delivery for the periodic retry.
   */
  private owe(owed: OwedSettlement): Promise<void> {
    return this.trackBillingWork(
      (async () => {
        enqueueSettlement(this.host.ctx.storage.sql, owed);
        await this.flushSettlement(owed.refId);
        if (!this.host.isDestroying()) {
          await this.host.scheduleNextAlarm().catch(() => {});
        }
      })(),
    );
  }

  /** Deliver one charge-owed row now. Never throws: a failure is logged and the row waits for the periodic retry. */
  private async flushSettlement(refId: string): Promise<void> {
    if (this.host.isDestroying()) return;
    try {
      await deliverDueSettlements(
        this.host.env,
        this.host.ctx.storage.sql,
        Date.now(),
        () => this.host.isDestroying(),
        { refId },
      );
    } catch (error) {
      // deliverDueSettlements only throws on a storage failure; the RPC failures are handled (and logged) inside.
      logSettlementFailure({
        event: "settlement_retry_scheduled",
        source: "agent:flush",
        tenantId: this.host.readConfigOrNull()?.tenantId ?? "",
        refId,
        costUsd: 0,
        error,
      });
    }
  }

  /**
   * MONEY: settle runs made terminal outside `finishTrackedRun` (abort/supersede of a paused run). Stamps every
   * such run, writes a charge-owed row for the billable ones and delivers them now; the periodic job is the net
   * for whatever this misses. Never throws.
   */
  async reconcileTerminalRuns(): Promise<void> {
    if (this.host.isDestroying()) return;
    const cfg = this.host.readConfigOrNull();
    if (!cfg) return;
    let enqueued: string[] = [];
    try {
      enqueued = await reconcileUnsettledRuns(this.host.ctx.storage.sql, {
        tenantId: cfg.tenantId,
        agentId: cfg.id,
        agentKey: cfg.key,
        fallbackModel: async () => (await this.resolveDefaultConfig(cfg)).model,
      });
    } catch (error) {
      logSettlementFailure({
        event: "settlement_retry_scheduled",
        source: "agent:reconcile",
        tenantId: cfg.tenantId,
        refId: "",
        costUsd: 0,
        error,
      });
      return;
    }
    for (const refId of enqueued) await this.flushSettlement(refId);
    if (enqueued.length > 0 && !this.host.isDestroying()) {
      await this.host.scheduleNextAlarm().catch(() => {});
    }
  }

  /** Final grade of a run's answer: a pure re-check of the answer that stood, plus the durable retry count. */
  private async gradeFinalAnswer(
    tracker: ActiveRunTracker,
    schema: Record<string, unknown>,
    text: string,
  ): Promise<OutputGrade> {
    const maxRetries = normalizeOutputSchemaRetries(tracker.outputSchemaRetries);
    let retries = 0;
    try {
      const conv = await this.getRootConversation();
      if (conv) {
        retries = await countCorrections(
          (query, limit, cursor) => conv.entries(query, limit, cursor, BG),
          tracker.answerEntryId ?? undefined,
        );
      }
    } catch {
      // A failed scan only understates `retries`; the verdict comes from the answer itself.
    }
    return buildOutputGrade(text, schema, retries, maxRetries);
  }

  private finishTrackedRun(
    tracker: ActiveRunTracker,
    terminal: { status: "completed"; text: string; output: unknown; outputGrade?: OutputGrade } |
      { status: "failed" | "cancelled"; error: RunErrorShape },
  ): void {
    const completed = terminal.status === "completed";
    const endedAt = Date.now();
    let didFinish = false;
    const billingCfg = this.host.readConfigOrNull();
    // MONEY: bill the final running segment (a run that ends while paused has no open segment).
    this.accrueAgentTime(tracker, endedAt);
    tracker.agentSegStartedAt = null;
    this.transactionSync(() => {
      const updated = this.host.ctx.storage.sql.exec(
        `UPDATE runs
         SET status = ?1, text = ?2, output_json = ?3, tool_calls_json = ?4,
             files_changed_json = ?5, usage_json = ?6, error_json = ?7, ended_at = ?8,
             pi_progress_json = NULL, settlement_enqueued_at = ?8, output_grade_json = ?10, agent_seg_started_at = NULL
         WHERE id = ?9 AND status IN ('running', 'input_required')`,
        terminal.status,
        completed ? terminal.text : tracker.accumulatedText,
        completed && terminal.output !== null ? JSON.stringify(terminal.output) : null,
        JSON.stringify(tracker.toolCalls),
        JSON.stringify([...tracker.filesChanged]),
        JSON.stringify(tracker.usage),
        completed ? null : JSON.stringify(terminal.error),
        endedAt,
        tracker.runId,
        completed && terminal.outputGrade ? JSON.stringify(terminal.outputGrade) : null,
      );
      if (updated.rowsWritten === 0) return;
      didFinish = true;
      this.host.onRunTerminalInTx?.(
        tracker.runId,
        completed ? terminal.text : tracker.accumulatedText,
      );
      // MONEY: the charge owed for this run is committed with its terminal state, on every terminal branch
      // (completed, failed, cancelled). Delivery to TenantDO happens after the transaction and is retried.
      const usage = tracker.usage;
      const responseCount = this.progress.countRunModelResponses(tracker);
      if (
        (responseCount ?? 0) > 0 ||
        usage.inputTokens > 0 ||
        usage.outputTokens > 0 ||
        usage.vmMs > 0 ||
        (usage.agentMs ?? 0) > 0 ||
        usage.costUsd > 0
      ) {
        if (billingCfg) {
          enqueueSettlement(this.host.ctx.storage.sql, {
            refId: `run:${tracker.runId}`,
            tenantId: billingCfg.tenantId,
            kind: "run",
            input: {
              responseCount,
              model: tracker.billingModel,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              cacheReadTokens: usage.cacheReadTokens ?? 0,
              vmMs: usage.vmMs,
              ...(usage.vmUsd !== undefined ? { vmUsd: usage.vmUsd } : {}),
              agentMs: usage.agentMs ?? 0,
              costUsd: usage.costUsd,
              note: `Agent ${billingCfg.key} (${billingCfg.id})`,
              agentId: billingCfg.id,
              actor: tracker.actor,
              ...(usage.byok === true ? { byok: true } : {}),
            },
          }, endedAt);
        } else {
          logSettlementFailure({
            event: "settlement_dropped",
            source: "agent:run",
            tenantId: "",
            refId: `run:${tracker.runId}`,
            costUsd: usage.costUsd,
            error: new Error("agent config missing at run end"),
            analytics: this.host.env.ANALYTICS,
          });
        }
      }
      if (completed) {
        const delta = terminal.text.slice(tracker.accumulatedText.length);
        if (delta && tracker.baselineEntryId !== null) {
          this.host.broadcastEphemeralEvent(tracker.runId, "text_delta", { delta });
        }
        this.host.recordAndBroadcastEvent(tracker.runId, "run_completed", {
          runId: tracker.runId,
          text: terminal.text,
          output: terminal.output,
          ...(terminal.outputGrade ? { outputGrade: terminal.outputGrade } : {}),
          usage: tracker.usage,
        });
      } else {
        this.host.recordAndBroadcastEvent(
          tracker.runId,
          terminal.status === "cancelled" ? "run_cancelled" : "run_failed",
          terminal.status === "cancelled" ? { runId: tracker.runId } : {
            runId: tracker.runId,
            error: terminal.error,
          },
        );
      }
    });
    if (didFinish && this.host.env.ANALYTICS) {
      try {
        const cfg = this.host.readConfigOrNull();
        if (!cfg) return;
        recordCamelRunAnalytics(this.host.env, {
          event: completed ? "run_completed" : terminal.status === "cancelled" ? "run_cancelled" : "run_failed",
          tenantId: cfg.tenantId,
          agentId: cfg.id,
          runId: tracker.runId,
          status: terminal.status,
          model: tracker.billingModel,
          errorCode: completed ? "" : terminal.error.code,
          errorSummary: completed ? "" : terminal.error.message,
          definitionSlug: cfg.definition ?? "",
          billingMode: tracker.usage.byok ? "byok" : "platform",
          durationMs: Math.max(0, endedAt - tracker.startedAt),
          ...tracker.usage,
          toolCallCount: tracker.toolCalls.length,
          filesChangedCount: tracker.filesChanged.size,
        });
      } catch {
        // Optional analytics must never affect settlement.
      }
    }
  }

  /**
   * Executes a single already-admitted queued run (owned by `AgentDO.drainRunQueue`)
   * with full Pi durability, billing, spend-limit enforcement, and streaming events.
   * Returns once the run reaches a terminal or `input_required` state.
   */
  async executeRun(params: {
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
  }): Promise<RunRecord> {
    const config = this.host.getConfig();
    const tenantStub = getTenantStub(this.host.env, config.tenantId);
    let billingModel: string | null = null;
    const { runId, prompt, actor, outputSchema, maxSteps, hints } = params;
    let { spendLimitUsd } = params;
    let slotAcquired = params.slotAcquired;

    const failImmediately = (code: string, message: string): RunRecord => {
      if (slotAcquired) {
        slotAcquired = false;
        void tenantStub.releaseSlot(runId).catch((err: unknown) => {
          console.warn("concurrency slot release failed", runId, err instanceof Error ? err.message : String(err));
        });
      }
      let didFinish = false;
      this.transactionSync(() => {
        closeRunAgentSegmentSql(this.host.ctx.storage.sql, runId);
        const updated = this.host.ctx.storage.sql.exec(
          `UPDATE runs SET status = 'failed', error_json = ?1, ended_at = ?2, billing_model = COALESCE(billing_model, ?4)
           WHERE id = ?3 AND status IN ('queued', 'running')`,
          JSON.stringify({ code, message }),
          Date.now(),
          runId,
          billingModel,
        );
        if (updated.rowsWritten > 0) {
          didFinish = true;
          this.host.recordAndBroadcastEvent(runId, "run_failed", { runId, error: { code, message } });
        }
      });
      if (didFinish) this.host.recordTerminalRunAnalytics(runId);
      this.host.notifyRunWaiters(runId);
      return this.host.materializeRunRecord(runId);
    };

    try {
      const cfg = await this.resolveDefaultConfig(config, hints?.defaultModel);
      billingModel = cfg.model;
      // An agent made before its model was retired: the run fails, on the run, with model_retired and the replacement.
      // Nothing is sent to the provider, and no other model is used in its place.
      const retirement = retirementOf(cfg.model, this.host.env);
      if (retirement) {
        const err = modelRetiredError(retirement);
        return failImmediately(err.code, err.message);
      }
      if (spendLimitUsd !== null && spendLimitUsd <= 0) {
        return failImmediately(
          "spend_limit_exceeded",
          `Run spend limit exceeded ($0.000000 >= $${spendLimitUsd.toFixed(6)})`,
        );
      }

      const effectiveScope = params.keyScope !== undefined ? params.keyScope : cfg.keyScope ?? null;
      const { isByok, prefetchedProvider } = await resolveTenantByokProvider(
        this.host.env,
        cfg.tenantId,
        cfg.model,
        hints?.prefetchedProvider,
        effectiveScope,
      );

      if (!isMockModel(cfg.model) && !isByok && !hasKnownModelPrice(cfg.model, this.host.env)) {
        return failImmediately(
          "model_price_unknown",
          `Model '${cfg.model}' has no known price, so it cannot be billed to platform credits. Choose a model from GET /v2/models, or add your own provider key (BYOK) to use it.`,
        );
      }
      // A model whose cost the provider reports afterwards (OpenRouter) with an earlier cost still unresolved: no new
      // platform-billed call until it is, as at stateless admission (#1441). Immediate, queued and scheduled runs.
      if (!isMockModel(cfg.model) && !isByok) {
        try {
          await assertModelCostResolved(this.host.env, cfg.tenantId, cfg.model, isByok);
        } catch (err) {
          if (err instanceof ApiError) return failImmediately(err.code, err.message);
          throw err;
        }
      }

      if (!isMockModel(cfg.model) && isByok && !platformCreditReserve(this.host.env, cfg.tenantId)) {
        const balanceUsd =
          hints?.prefetchedBalanceUsd !== undefined
            ? hints.prefetchedBalanceUsd
            : (await tenantStub.getProfile())?.balanceUsd;
        try {
          await assertByokInfraFunds(this.host.env, cfg.tenantId, balanceUsd);
        } catch (err) {
          if (err instanceof ApiError && err.code === "insufficient_credits") {
            return failImmediately("insufficient_credits", err.message);
          }
          throw err;
        }
      }

      if (!isMockModel(cfg.model) && !isByok) {
        try {
          // Queued and scheduled runs can start after other usage has settled.
          const billing = await tenantStub.getProfile();
          const available = assertPlatformFunds(billing, cfg.model, Boolean(platformCreditReserve(this.host.env, cfg.tenantId)));
          if (billing && Number.isFinite(available) && (billing.balanceUsd <= 0 || billing.monthlyCapUsd > 0)) {
            spendLimitUsd = Math.min(spendLimitUsd ?? available, available);
          }
        } catch (err) {
          await reportFundingBlocked(this.host.env, err, { tenantId: cfg.tenantId, model: cfg.model, billing: "platform", surface: "run" });
          if (err instanceof ApiError) return failImmediately(err.code, err.message);
          throw err;
        }
      }

      await this.refreshModels(cfg, {
        keyScope: effectiveScope,
        hints: { ...(hints ?? {}), prefetchedProvider },
      });
      await this.ensureStarted();
      if (!isMockModel(cfg.model)) {
        const ref = parsePiModelRef(cfg.model, this.host.env);
        const providerObj = this.models.currentModels?.getProvider(ref.provider);
        const resolvedAuth = providerObj?.auth?.apiKey
          ? await providerObj.auth.apiKey.resolve({
              ctx: {},
              signal: new AbortController().signal,
            } as never)
          : undefined;
        if (!resolvedAuth) {
          return failImmediately(
            "missing_provider_key",
            `No API key configured for provider '${ref.provider}'`,
          );
        }
      }
      await this.ensureRoot(cfg, maxSteps);
      await this.ensureMcpExtensionReady(cfg);

      const { userInput, verifiedFiles } = await this.buildUserInputWithFiles(
        cfg,
        prompt,
        params.files,
      );

      const conv = await this.getRootConversation();
      if (conv) {
        await this.syncConversationConfig(conv, cfg, maxSteps);
      }

      const runRow = this.host.ctx.storage.sql
        .exec<{ idempotency_key: string | null; started_at: number }>(
          `SELECT idempotency_key, started_at FROM runs WHERE id = ?1 LIMIT 1`,
          runId,
        )
        .toArray()[0];

      const baselineEntryId = this.progress.latestRootEntryId();
      const tracker: ActiveRunTracker = {
        runId,
        billingModel: cfg.model,
        billingKeyScope: effectiveScope,
        startedAt: runRow?.started_at ?? Date.now(),
        agentSegStartedAt: Date.now(),
        actor,
        outputSchema,
        outputSchemaRetries: params.outputSchemaRetries ?? null,
        spendLimitUsd,
        usage: isByok ? { ...emptyUsage(), byok: true } : emptyUsage(),
        delegatedCostUsd: 0,
        delegatedRunCosts: {},
        reservedDelegatedCosts: {},
        filesChanged: new Set(),
        toolCalls: [],
        openToolCalls: new Set(),
        seenToolEnds: new Set(),
        baselineEntryId,
        submissionId: null,
        submissionFinished: false,
        answerEntryId: null,
        nextRunEntryId: null,
        lastEntryId: baselineEntryId,
        lastMessageEntryId: null,
        generationTaskId: null,
        generationAttempt: -1,
        generationTextStart: 0,
        attemptTextStart: 0,
        partialTextLen: 0,
        lastRepoCommit: null,
        accumulatedText: "",
        slotAcquired,
        slotExpiresAt: slotAcquired ? Date.now() + SLOT_LEASE_TTL_MS : 0,
        settling: false,
        settled: false,
        pausedForInput: false,
        spendLimitError: null,
        aborted: false,
        recovered: false,
        watchStarting: false,
        watchHandle: null,
        watchProcessing: null,
        watchPromise: null,
      };
      const started = this.transactionSync(() => {
        const updated = this.host.ctx.storage.sql.exec(
          `UPDATE runs SET status = 'running', baseline_entry_id = ?1, usage_json = ?2, agent_seg_started_at = ?4,
               billing_model = ?5, spend_limit_usd = ?6, billing_key_scope = ?7
           WHERE id = ?3 AND status = 'queued'`,
          baselineEntryId,
          JSON.stringify(tracker.usage),
          runId,
          tracker.agentSegStartedAt,
          tracker.billingModel,
          tracker.spendLimitUsd,
          tracker.billingKeyScope,
        );
        if (updated.rowsWritten === 0) return false;
        slotAcquired = false; // Ownership transferred to tracker
        this.activeTracker = tracker;
        this.host.setActiveRunId(runId);
        this.host.recordAndBroadcastEvent(runId, "run_started", {
          runId,
          prompt,
          ...(actor ? { actor } : {}),
        });
        return true;
      });
      if (!started) return failImmediately("cancelled", "Run stopped before Pi accepted the prompt");
      this.provisionRepoEarly(cfg);

      if (this.host.hasEventSubscribers()) {
        await this.startWatchForTracker(tracker);
      }

      const entryData: JsonObject = {
        runId,
        ...(actor ? { actor, requestId: runRow?.idempotency_key ?? null } : {}),
        ...(verifiedFiles.length > 0
          ? { files: JSON.parse(JSON.stringify(verifiedFiles)) }
          : {}),
      };
      await this.harness.submit(userInput, {
        operationId: runId,
        whenBusy: "followUp",
        entry: { kind: CamelRunUserEntry.kind, data: entryData },
      });

      const waitPromise = this.host.waitForRunSettlement(runId);
      this.trackSubmissionSettlement(tracker);
      return await waitPromise;
    } catch (err) {
      if (this.activeTracker?.runId === runId) {
        if (this.activeTracker.watchHandle) {
          await this.activeTracker.watchHandle.stop().catch(() => {});
        }
        if (this.activeTracker.slotAcquired) {
          this.activeTracker.slotAcquired = false;
          await tenantStub.releaseSlot(runId).catch((err: unknown) => {
            console.warn("concurrency slot release failed", runId, err instanceof Error ? err.message : String(err));
          });
        }
        this.activeTracker = null;
      }
      if (this.host.getActiveRunId() === runId) {
        this.host.setActiveRunId(null);
      }
      const apiErr = extractApiError(err);
      return failImmediately(
        apiErr?.code ?? "run_failed",
        apiErr?.message ?? (err instanceof Error ? err.message : String(err)),
      );
    }
  }

  private async finalizeAbortedInputs(
    runId: string,
    inputs: Array<{ id: string; tool_call_id: string; prompt_json: string | null }>,
    reasonText: string,
  ): Promise<void> {
    for (const inp of inputs) {
      let toolName = "ask_human";
      if (inp.prompt_json) {
        try {
          const parsed = JSON.parse(inp.prompt_json) as { tool?: string };
          if (typeof parsed.tool === "string" && parsed.tool) toolName = parsed.tool;
        } catch {
          // ignore
        }
      }

      this.host.broadcastEphemeralEvent(runId, "tool_call_end", {
        callId: inp.tool_call_id,
        name: toolName,
        ok: false,
        error: reasonText,
      });
    }
  }

  private async stopActiveTrackerForAbort(runId?: string): Promise<string | null> {
    const tracker = this.activeTracker;
    if (!tracker || tracker.settled || (runId !== undefined && tracker.runId !== runId)) {
      return null;
    }
    tracker.aborted = true;
    if (tracker.watchHandle) {
      const handle = tracker.watchHandle;
      tracker.watchHandle = null;
      await handle.stop().catch(() => {});
    }
    return tracker.runId;
  }

  /**
   * Deliver a signal to a parked pi task (a child run that settled, a client tool result, a webhook callback).
   * The caller has authenticated the sender; pi keeps a value that arrives before the task parks.
   */
  async deliverSignal<T>(
    taskId: number,
    token: import("@earendil-works/pi-durable").SignalToken<T>,
    key: string,
    value: T,
  ): Promise<import("@earendil-works/pi-durable").SignalResult> {
    const result = await this.harness.signal(taskId as import("@earendil-works/pi-durable").TaskId, token, key, value);
    // Opening the harness inside signal() may have rehydrated activeTracker before isOpen() became true.
    if (this.harness.isOpen()) {
      this.getOrRehydrateActiveTracker();
    }
    return result;
  }

  async supersedePendingInputRuns(actor?: string): Promise<string[]> {
    const pausedRuns = this.host.ctx.storage.sql
      .exec<{ id: string; actor: string | null }>(
        `SELECT id, actor FROM runs WHERE status = 'input_required' AND batched_into IS NULL ORDER BY started_at ASC`,
      )
      .toArray();
    const matching = pausedRuns.filter((r) => !actor || !r.actor || r.actor === actor);
    if (matching.length === 0) return [];

    const reasonText = "Not answered: the user sent a new message instead (next).";
    const pendingByRun = new Map<
      string,
      Array<{ id: string; tool_call_id: string; prompt_json: string | null }>
    >();

    // Update inputs to 'superseded' BEFORE harness.abort() so handleInputCancelled never clobbers them
    for (const paused of matching) {
      const pendingInputs = this.host.ctx.storage.sql
        .exec<{ id: string; tool_call_id: string; prompt_json: string | null }>(
          `SELECT id, tool_call_id, prompt_json FROM inputs WHERE run_id = ?1 AND status = 'pending'`,
          paused.id,
        )
        .toArray();
      pendingByRun.set(paused.id, pendingInputs);
      this.host.ctx.storage.sql.exec(
        `UPDATE inputs SET status = 'superseded', pending_turn_json = NULL WHERE run_id = ?1 AND status = 'pending'`,
        paused.id,
      );
      await this.stopActiveTrackerForAbort(paused.id);
    }

    await this.ensureStarted();
    await this.harness.abort().catch(() => {});
    const now = Date.now();
    const closedIds: string[] = [];
    for (const paused of matching) {
      const pendingInputs = pendingByRun.get(paused.id) ?? [];
      await this.finalizeAbortedInputs(paused.id, pendingInputs, reasonText);
      for (const inp of pendingInputs) {
        this.host.recordAndBroadcastEvent(paused.id, "input_resolved", {
          id: inp.id,
          status: "superseded",
        });
      }
      const updated = this.host.ctx.storage.sql.exec(
        `UPDATE runs SET status = 'cancelled', error_json = ?1, ended_at = ?2 WHERE id = ?3 AND status = 'input_required'`,
        JSON.stringify({ code: "superseded", message: "Superseded by a new message" }),
        now,
        paused.id,
      );
      if (updated.rowsWritten > 0) this.host.recordTerminalRunAnalytics(paused.id);
      closedIds.push(paused.id);
      this.host.recordAndBroadcastEvent(paused.id, "run_cancelled", {
        runId: paused.id,
        code: "superseded",
      });
      this.host.notifyRunWaiters(paused.id);
    }
    await this.reconcileTerminalRuns();
    return closedIds;
  }

  /**
   * The run's input is resolved (answered, or expired in pi): re-attach its tracker (also after an eviction),
   * take its concurrency slot back, and mark it running again.
   */
  private async resumeRunAfterInput(runId: string, inputId: string, cfg: AgentConfig): Promise<void> {
    const tenantStub = getTenantStub(this.host.env, cfg.tenantId);

    // Re-attach or resume tracker for this run (handles both in-memory & post-eviction resume!)
    let tracker = this.activeTracker;
    const reattach = !tracker || tracker.runId !== runId || tracker.settled;
    if (reattach) {
      const runRow = this.host.ctx.storage.sql.exec<ActiveRunRow>(
        `SELECT id, status, actor, output_schema_json, output_schema_retries, spend_limit_usd, baseline_entry_id, pi_progress_json, agent_seg_started_at, billing_model, billing_key_scope
         FROM runs WHERE id = ?1 LIMIT 1`,
        runId,
      ).one();
      tracker = this.progress.rehydrateTracker(runRow);
    }
    tracker = tracker!;

    // The slot before anything changes: a 429 here leaves the run paused and its tracker as it was (#1444).
    if (!tracker.slotAcquired) {
      const slot = await tenantStub.acquireSlot(runId, cfg.id, SLOT_LEASE_TTL_MS);
      if (tracker.needsLegacyDefault) await this.pinLegacyModel(tracker, this.host.getConfig(), slot.defaultModel);
      tracker.slotAcquired = true;
      tracker.slotExpiresAt = Date.now() + SLOT_LEASE_TTL_MS;
    }

    if (reattach) {
      tracker.pausedForInput = false;
      this.activeTracker = tracker;
      if (this.host.hasEventSubscribers()) {
        await this.startWatchForTracker(tracker);
      }
      this.trackSubmissionSettlement(tracker);
    } else {
      tracker.pausedForInput = false;
      if (!tracker.watchHandle && this.host.hasEventSubscribers()) {
        await this.startWatchForTracker(tracker);
      }
      if (!tracker.watchPromise) {
        this.trackSubmissionSettlement(tracker);
      }
    }

    this.host.setActiveRunId(runId);
    // MONEY: a new running segment opens here (answer or pi-owned expiry) unless a sibling tool is still parked; the marker is durable with the status flip.
    tracker.agentSegStartedAt = this.progress.runHasParkedWaits(runId) ? null : Date.now();
    this.host.ctx.storage.sql.exec(
      `UPDATE runs SET status = 'running', agent_seg_started_at = ?2 WHERE id = ?1`,
      runId,
      tracker.agentSegStartedAt,
    );
    this.host.recordAndBroadcastEvent(runId, "run_resumed", {
      runId: runId,
      inputId: inputId,
    });
  }

  async respondToInput(
    inputRow: {
      id: string;
      run_id: string;
      tool_call_id: string;
      kind: "approval" | "question";
      status: string;
      prompt_json: string | null;
      pending_turn_json: string | null;
      expires_at: number;
    },
    body?: { approved?: boolean; answer?: unknown; wait?: boolean; actor?: string; message?: string },
    trustedResponder = false,
  ): Promise<RunRecord> {
    const parsedMeta = inputRow.pending_turn_json ? JSON.parse(inputRow.pending_turn_json) : null;
    if (!isPiPendingInputMetadata(parsedMeta)) {
      throw new ApiError(500, "missing_turn_state", "Pi task state missing for pending input");
    }

    if (body?.approved !== undefined && typeof body.approved !== "boolean") {
      throw new ApiError(400, "invalid_approval", "The approval decision must be a boolean");
    }
    if (inputRow.kind === "approval" && body?.approved === undefined) {
      throw new ApiError(400, "invalid_approval", "Approve or decline the tool explicitly");
    }
    const approved = body?.approved ?? true;
    if (body?.message !== undefined && (typeof body.message !== "string" || body.message.length > 4_000)) {
      throw new ApiError(400, "invalid_request", "`message` must be a string of at most 4000 characters");
    }
    // `message` is the reason for a decline; the model sees it with the denial. Refused, not dropped, elsewhere.
    if (body?.message !== undefined && approved) {
      throw new ApiError(400, "invalid_request", "`message` is a reason for a decline: send it with `approved: false`");
    }
    // The answer lives in the parked task's record (a SQLite cell holds 2 MB): bound it like a parked tool result.
    const answerBytes = body?.answer === undefined ? 0 : (JSON.stringify(body.answer)?.length ?? 0);
    if (answerBytes > MAX_PARKED_RESULT_BYTES) {
      throw new ApiError(
        413,
        "input_answer_too_large",
        `The answer is too large (${answerBytes} bytes; the limit is ${MAX_PARKED_RESULT_BYTES})`,
      );
    }
    if (parsedMeta.mcpInput && !trustedResponder) {
      throw new ApiError(403, "forbidden", "A tenant credential must respond to signed tool inputs");
    }
    if (
      approved &&
      parsedMeta.mcpInput?.mode === "form" &&
      (!body?.answer || typeof body.answer !== "object" || Array.isArray(body.answer))
    ) {
      throw new ApiError(400, "invalid_approval", "Answer the tool form with an object");
    }

    await this.ensureStarted();
    const tracker = this.getOrRehydrateActiveTracker();
    if (tracker?.runId !== inputRow.run_id) throw new ApiError(409, "run_changed", "The run owning this input is no longer active");
    const cfg = { ...this.host.getConfig(), model: tracker.billingModel, keyScope: tracker.billingKeyScope };
    await this.refreshModels(cfg);
    await this.ensureRoot(cfg);
    await this.ensureMcpExtensionReady(cfg);

    // One answer at a time per input: the input stays pending until pi holds the answer (below).
    if (this.answeringInputs.has(inputRow.id)) {
      throw new ApiError(409, "input_answer_in_progress", "An answer to this input is being delivered");
    }
    this.answeringInputs.add(inputRow.id);
    try {
      const answeredAt = Date.now();
      const newStatus = approved ? "answered" : "denied";

      // The concurrency slot is taken back first (#1444). At the tenant's limit this throws 429 and the input stays
      // pending, so the same answer can be sent again; nothing is marked resolved that pi never received.
      await this.resumeRunAfterInput(inputRow.run_id, inputRow.id, cfg);

      const wait = body?.wait !== undefined ? Boolean(body.wait) : true;
      const settlement = wait ? this.host.waitForRunSettlement(inputRow.run_id) : undefined;

      // pi stores the signal durably under the input's key; a repeat after an eviction returns `duplicate`.
      const delivery = await this.harness.signal(
        parsedMeta.piTaskId as TaskId,
        HumanInputSignal,
        inputRow.id,
        {
          approved,
          ...(body?.answer !== undefined ? { answer: body.answer as import("@earendil-works/chord/json").JsonValue } : {}),
          action: approved ? "accept" : "decline",
          ...(body?.actor ? { actor: body.actor } : {}),
          ...(body?.message ? { message: body.message } : {}),
          at: answeredAt,
        },
      );
      if (delivery !== "delivered" && delivery !== "duplicate") {
        settlement?.catch(() => {});
        throw delivery === "closed"
          ? new ApiError(409, "input_closed", "The task waiting for this input has ended")
          : new ApiError(500, "input_delivery_failed", `The answer could not be delivered to the task (${delivery})`);
      }

      // Resolved once pi accepted the answer.
      const updated = this.host.ctx.storage.sql.exec(
        `UPDATE inputs SET status = ?1, answer_json = ?2, pending_turn_json = NULL WHERE id = ?3 AND status = 'pending'`,
        newStatus,
        JSON.stringify(body?.answer ?? approved),
        inputRow.id,
      );
      if (updated.rowsWritten) {
        this.host.recordAndBroadcastEvent(inputRow.run_id, "input_resolved", {
          id: inputRow.id,
          status: newStatus,
        });
      }

      if (!wait) {
        return this.host.materializeRunRecord(inputRow.run_id);
      }
      return settlement!;
    } finally {
      this.answeringInputs.delete(inputRow.id);
    }
  }

  async abortRuns(body?: { keepQueued?: boolean; supersedeInputs?: boolean }): Promise<{
    aborted: true;
    cancelledRunIds: string[];
  }> {
    const cancelledRunIds: string[] = [];
    const inputStatus = body?.supersedeInputs ? "superseded" : "cancelled";
    const reasonText = body?.supersedeInputs
      ? "Not answered: the user sent a new message instead (next)."
      : "Cancelled by the application before anyone answered.";
    const errorObj = body?.supersedeInputs
      ? { code: "superseded", message: "Superseded by a new message" }
      : { code: "cancelled", message: "Cancelled via abort" };

    const activeOrPaused = this.host.ctx.storage.sql
      .exec<{ id: string }>(
        `SELECT id FROM runs WHERE status IN ('running', 'input_required')`,
      )
      .toArray();

    const pendingByRun = new Map<
      string,
      Array<{ id: string; tool_call_id: string; prompt_json: string | null }>
    >();

    // Update pending inputs BEFORE harness.abort() so handleInputCancelled never clobbers 'superseded'
    for (const row of activeOrPaused) {
      const pendingInputs = this.host.ctx.storage.sql
        .exec<{ id: string; tool_call_id: string; prompt_json: string | null }>(
          `SELECT id, tool_call_id, prompt_json FROM inputs WHERE run_id = ?1 AND status = 'pending'`,
          row.id,
        )
        .toArray();
      pendingByRun.set(row.id, pendingInputs);
      this.host.ctx.storage.sql.exec(
        `UPDATE inputs SET status = ?1, pending_turn_json = NULL WHERE run_id = ?2 AND status = 'pending'`,
        inputStatus,
        row.id,
      );
    }

    const stoppedRunId = await this.stopActiveTrackerForAbort();
    if (stoppedRunId) cancelledRunIds.push(stoppedRunId);

    await this.ensureStarted();
    if (body?.keepQueued && this.activeTracker) {
      await this.harness.abort(this.activeTracker.runId).catch(() => {});
    } else {
      await this.harness.abort().catch(() => {});
    }

    const now = Date.now();
    for (const row of activeOrPaused) {
      if (!cancelledRunIds.includes(row.id)) cancelledRunIds.push(row.id);
      const pendingInputs = pendingByRun.get(row.id) ?? [];
      await this.finalizeAbortedInputs(row.id, pendingInputs, reasonText);
      for (const inp of pendingInputs) {
        this.host.recordAndBroadcastEvent(row.id, "input_resolved", {
          id: inp.id,
          status: inputStatus,
        });
      }
      closeRunAgentSegmentSql(this.host.ctx.storage.sql, row.id, now);
      const res = this.host.ctx.storage.sql.exec(
        `UPDATE runs SET status = 'cancelled', error_json = ?1, ended_at = ?2 WHERE id = ?3 AND status IN ('running', 'input_required')`,
        JSON.stringify(errorObj),
        now,
        row.id,
      );
      if (res.rowsWritten > 0) {
        this.host.recordTerminalRunAnalytics(row.id);
        this.host.recordAndBroadcastEvent(row.id, "run_cancelled", { runId: row.id });
      }
      this.host.notifyRunWaiters(row.id);
    }

    if (!body?.keepQueued) {
      const queuedRows = this.host.ctx.storage.sql
        .exec<{ id: string }>(`SELECT id FROM runs WHERE status = 'queued'`)
        .toArray();
      for (const qr of queuedRows) {
        if (!cancelledRunIds.includes(qr.id)) cancelledRunIds.push(qr.id);
        // A queued turn may hold the slot its admission took (a 10-minute lease). Its release is recorded with the
        // cancellation and retried until it lands, also after a restart (#1444). Releasing a run that holds no lease
        // is a no-op.
        const updated = this.transactionSync(() => {
          const res = this.host.ctx.storage.sql.exec(
            `UPDATE runs SET status = 'cancelled', error_json = ?1, ended_at = ?2 WHERE id = ?3`,
            JSON.stringify(errorObj),
            now,
            qr.id,
          );
          this.host.alarmJobs.pushSync({
            id: `${SLOT_RELEASE_JOB_FN}:${qr.id}`,
            fn: SLOT_RELEASE_JOB_FN,
            time: now,
            payload: { runId: qr.id },
            retry: "retry",
          });
          return res;
        });
        if (updated.rowsWritten > 0) this.host.recordTerminalRunAnalytics(qr.id);
        this.host.recordAndBroadcastEvent(qr.id, "run_cancelled", { runId: qr.id });
        this.host.notifyRunWaiters(qr.id);
      }
    }

    if (!body?.keepQueued) await this.host.alarmJobs.rearm();
    await this.reconcileTerminalRuns();
    return { aborted: true, cancelledRunIds };
  }

  getIdleCompactionState(_cfg?: AgentConfig): Promise<IdleCompactionState | null> {
    return Effect.runPromise(this.compaction.getIdleCompactionState());
  }

  runIdleCompaction(cfg: AgentConfig, latestAt: number): Promise<boolean> {
    return Effect.runPromise(this.compaction.runIdleCompaction(cfg, latestAt));
  }

  compactHistory(body?: CompactionInput): Promise<CompactionResult> {
    return Effect.runPromise(this.compaction.compactHistory(body).pipe(Effect.mapError(toApiError)));
  }

  resetContext(body?: CompactionInput): Promise<{ ok: true; upToSeq: number; summary: string }> {
    return Effect.runPromise(this.compaction.resetContext(body));
  }

  private hasPiRootConversation(): boolean {
    return this.history.hasPiRootConversation();
  }

  private async recordRunRepoCommit(tracker: ActiveRunTracker, cfg: AgentConfig): Promise<void> {
    const targetEntryId = tracker.lastMessageEntryId;
    if (targetEntryId === null) return;
    let commit = tracker.lastRepoCommit;
    if (!commit && cfg.repoId) {
      commit =
        (
          await getTenantStub(this.host.env, cfg.tenantId)
            .getRepo(cfg.repoId)
            .catch(() => null)
        )?.commit || null;
    }
    if (commit) {
      this.recordEntryMeta(targetEntryId, tracker.runId, undefined, commit);
    }
  }

  private recordEntryMeta(
    entryId: number,
    runId: string | null,
    meta?: Record<string, unknown>,
    repoCommit?: string | null,
  ): void {
    this.history.recordEntryMeta(entryId, runId, meta, repoCommit);
  }

  getHistory(opts?: {
    after?: number;
    before?: number;
    limit?: number;
    usage?: boolean;
  }): Promise<MappedHistoryResult | null> {
    return Effect.runPromise(this.history.getHistory(opts));
  }

  getMessageCount(): Promise<number | null> {
    return Effect.runPromise(this.history.getMessageCount());
  }

  planFork(atSeq?: number, activeRunId?: string | null): Promise<ForkPlan> {
    return Effect.runPromise(this.history.planFork(atSeq, activeRunId).pipe(Effect.mapError(toApiError)));
  }

  async *exportForkPages(plan: ForkPlan): AsyncGenerator<ForkPage> {
    yield* Stream.toAsyncIterable(this.history.exportForkPages(plan));
  }

  /**
   * Seeds a forked conversation from one page of the source's entries. The first page creates the
   * root conversation; later pages append under `pi.commit`. The source→target entry id map lives in
   * `fork_seed_idmap` between pages (a `head` may point at an entry copied pages earlier) and is
   * dropped with the last page.
   */
  async seedForkEntries(
    cfg: AgentConfig,
    entries: EntryRecord[],
    entryMeta?: ForkEntryMeta[],
    page: { first: boolean; last: boolean } = { first: true, last: true },
  ): Promise<void> {
    await this.ensureStarted();
    const sql = this.host.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS fork_seed_idmap (source_id INTEGER PRIMARY KEY, target_id INTEGER NOT NULL)`);
    const resolveHead = (sourceId: number): number | undefined => {
      const row = sql
        .exec<{ target_id: number }>(`SELECT target_id FROM fork_seed_idmap WHERE source_id = ?1`, sourceId)
        .toArray()[0];
      return row ? Number(row.target_id) : undefined;
    };
    let idMap = new Map<number, number>();
    if (page.first) {
      cfg = await this.resolveDefaultConfig(cfg);
      sql.exec(`DELETE FROM fork_seed_idmap`);
      await this.refreshModels(cfg);
      await this.ensureExtensionsInstalled(cfg);
      const initialChange = this.buildAgentChange(cfg);
      await this.harness.root({
        agent: initialChange,
        init: async (tx, convId) => {
          if (entries.length > 0) {
            idMap = await copyPiEntriesToConversation(tx, convId, entries, resolveHead);
          }
        },
      });
      this.lastAppliedAgentConfigFp = this.agentChangeFingerprint(initialChange);
      this.rootReady = true;
    } else if (entries.length > 0) {
      const pi = await this.harness.pi();
      await pi.commit(async (tx) => {
        idMap = await copyPiEntriesToConversation(tx, ROOT_CONVERSATION_ID, entries, resolveHead);
      }, BG);
    }
    this.transactionSync(() => {
      for (const [sourceId, targetId] of idMap) {
        sql.exec(
          `INSERT OR REPLACE INTO fork_seed_idmap (source_id, target_id) VALUES (?1, ?2)`,
          sourceId,
          targetId,
        );
      }
      for (const m of entryMeta ?? []) {
        const mappedId = idMap.get(m.entryId);
        if (mappedId !== undefined) {
          this.recordEntryMeta(mappedId, m.runId, m.meta, m.repoCommit);
        }
      }
      if (page.last) sql.exec(`DROP TABLE IF EXISTS fork_seed_idmap`);
    });
  }

  invalidateModel(): void {
    // Keep the installed registry usable by in-flight compaction. The next start rebuilds it.
    this.models.invalidate();
    this.lastAppliedAgentConfigFp = "";
  }

  async appendPassiveNote(text: string, meta?: Record<string, unknown>): Promise<void> {
    await this.ensureRoot();
    const conv = await this.getRootConversation();
    if (!conv) return;
    const data: JsonObject = {
      runId: null,
      ...(meta ? { meta: JSON.parse(JSON.stringify(meta)) } : {}),
    };
    const sub = await conv.submit(
      {
        type: "write",
        entry: {
          kind: CamelRunUserEntry.kind,
          model: [{ role: "user", content: text, timestamp: Date.now() }],
          data,
        },
      },
      BG,
    );
    await sub.wait(BG);
  }

  getLatestMessageMeta(): Promise<{ seq: number; createdAt: number } | null> {
    return Effect.runPromise(this.history.getLatestMessageMeta());
  }

  async executeBashStep(
    command: string,
    opts?: Record<string, unknown>,
  ): Promise<{ exitCode: number; stdout: string; stderr: string; commit?: string; billableMs?: number }> {
    const cfg = this.host.getConfig();
    if (!(cfg.builtins ?? []).includes("bash")) {
      throw new ApiError(403, "tool_not_enabled", "Tool 'bash' is not enabled on this agent");
    }
    const { isByok, model } = await this.assertVmComputeCredits(cfg);
    const pendingSettlements: Promise<void>[] = [];
    let recordedBillableMs = 0;
    const execEnv = this.buildExecutionEnv({
      standaloneByok: isByok,
      standaloneModel: model,
      onStandaloneSettlement: (p) => pendingSettlements.push(p),
      onBillableMs: (ms) => {
        recordedBillableMs += ms;
      },
    });
    const timeoutSeconds =
      typeof opts?.timeoutSeconds === "number" && opts.timeoutSeconds > 0
        ? opts.timeoutSeconds
        : 60;
    let stdout = "";
    let stderr = "";
    try {
      const res = await execEnv.exec(
        command,
        {
          timeout: timeoutSeconds,
          ...(typeof opts?.cwd === "string" ? { cwd: opts.cwd } : {}),
          onOutput: (chunk, _ctx, meta) => {
            if (meta?.stream === "stderr") stderr += chunk;
            else stdout += chunk;
          },
        },
        BG,
      );
      if (!res.ok) {
        throw new Error(res.error.message || "Bash command failed");
      }
      return {
        exitCode: res.value.exitCode,
        stdout,
        stderr,
        ...(recordedBillableMs > 0 ? { billableMs: recordedBillableMs } : {}),
      };
    } finally {
      if (pendingSettlements.length > 0) {
        await Promise.all(pendingSettlements);
      }
    }
  }

  async executeCommitStep(message: string): Promise<{ ref: string; commit: string }> {
    const checkpointRef = normalizeCheckpointRef(message);
    const cfg = this.host.getConfig();
    const { lineage, branch } = await this.host.ensureAgentRepository();
    const cfs = new CamelFsClient(this.host.env, cfg.tenantId);
    const refsRes = await cfs.listRefs(lineage, branch);
    const head = refsRes.refs.find((r) => r.name === branch) ?? refsRes.refs[0];
    if (!head) {
      throw new Error(`Branch '${branch}' not found`);
    }
    return cfs.updateRef(lineage, {
      ref: checkpointRef,
      commit: head.commit,
      holder: cfg.id,
    });
  }

  async executeRegisteredTool(
    toolName: string,
    args: Record<string, unknown>,
    callId = randomId("tool", 6),
    insideActiveRun = false,
  ): Promise<unknown> {
    const cfg = this.host.getConfig();
    await this.ensureExtensionsInstalled(cfg);
    if ((cfg.mcpServers?.length ?? 0) > 0) {
      await this.ensureMcpExtensionReady(cfg);
    }
    const snap = this.extensions.registry.snapshot();
    const enabled = this.resolveEnabledTools(cfg);
    const entry = enabled.find((t) => t.tool.name === toolName);
    if (!entry) {
      const existsInRegistry = [...snap.tools()].some((t) => t.tool.name === toolName);
      if (existsInRegistry) {
        throw new ApiError(403, "tool_not_enabled", `Tool '${toolName}' is not enabled on this agent`);
      }
      throw new ApiError(404, "unknown_tool", `Tool '${toolName}' is not registered on this agent`);
    }
    const customSpec = cfg.tools?.find((t) => t.name === toolName);
    if (customSpec?.requiresApproval || approvalListMatches(cfg.approvalRequired, toolName)) {
      throw new ApiError(409, "tool_requires_input", `Tool '${toolName}' requires interactive approval`);
    }
    if (customSpec?.client && !customSpec.url) {
      throw new ApiError(409, "tool_requires_input", `Tool '${toolName}' is executed by the client and cannot be invoked directly`);
    }
    const vmBilling = toolName === "bash" ? await this.assertVmComputeCredits(cfg) : undefined;
    const pendingSettlements: Promise<void>[] = [];
    const execEnv = this.buildExecutionEnv({
      standaloneByok: vmBilling?.isByok,
      standaloneModel: vmBilling?.model,
      onStandaloneSettlement: (p) => pendingSettlements.push(p),
    });
    const fakeApi = {
      callId,
      conversationId: ROOT_CONVERSATION_ID,
      taskId: 0 as TaskId,
      env: execEnv,
      now: () => Date.now(),
      memo: async <T>(_key: string, val: T) => val,
      readSignal: async () => undefined,
      snapshot: async () => undefined,
    };
    try {
      const out = await this.standaloneTool.run(!insideActiveRun, () => entry.tool.execute(args as never, fakeApi as never, BG));
      if (out && typeof out === "object" && "kind" in out && (out.kind === "sleep" || out.kind === "wait")) {
        throw new ApiError(409, "tool_requires_input", `Tool '${toolName}' requires interactive input`);
      }
      const result = out as ToolExecutionResult;
      if (result.structuredOutput !== undefined) {
        return result.structuredOutput;
      }
      const text = (result.output ?? [])
        .filter((b): b is TextContent => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n");
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    } finally {
      if (pendingSettlements.length > 0) {
        await Promise.all(pendingSettlements);
      }
    }
  }

  async consolidateDream(): Promise<{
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
  }> {
    const cfg = await this.resolveDefaultConfig(this.host.getConfig());
    // Before the model call: a read-only MEMORY.md would be refused by the lineage after it was paid for.
    assertWorkspaceWritable(cfg.workspace, { puts: [{ path: "MEMORY.md" }] });
    const { isByok, prefetchedProvider } = await this.assertPlatformLlmCredits(cfg);
    const { repoId, lineage, branch } = await this.host.ensureAgentRepository();
    const cfs = new CamelFsClient(this.host.env, cfg.tenantId);

    let existingMemory = "";
    try {
      const readRes = await cfs.read(lineage, { at: branch, path: "MEMORY.md" });
      if (readRes.content) existingMemory = readRes.content;
    } catch {
      // MEMORY.md doesn't exist yet
    }

    // The history this file has not seen: every message after the last pass, verbatim, oldest first (pi's public
    // entry pages; compacted turns included). Before 2026-12, a dream read only the newest 100 messages.
    const ref = parsePiModelRef(cfg.model, this.host.env);
    const contextWindow = getModelContextWindow(cfg.model) ?? (ref.provider === "mock" ? 128_000 : null);
    if (!contextWindow) {
      throw new ApiError(502, "dream_model_window_unknown", `Dreaming needs the context window of ${cfg.model}, which is not known`);
    }
    const budget = dreamChunkBudgetChars({ contextWindow, maxTokens: 16_000 }, existingMemory.length);
    const doneThrough = Number(
      this.host.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'dream_consolidated_through'`).toArray()[0]?.v ?? 0,
    );
    await this.ensureStarted();
    const conv = await this.getRootConversation();
    const lines: string[] = [];
    const seqs: number[] = [];
    let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
    let run: string | null = null;
    let more = false;
    if (conv) {
      for (;;) {
        const page = await conv.entries({ order: "ascending", minEntryId: (doneThrough + 1) as EntryId }, 128, cursor, BG);
        for (const e of page.items) {
          const m = mapPiHistoryMessage(e, undefined, run);
          if (!m) continue;
          if (m.role === "user") run = m.runId;
          const c = m.content as { text?: string; toolCalls?: Array<{ name: string; argumentsJson: string }>; toolName?: string };
          let text = c.text ?? "";
          if (m.role === "assistant" && c.toolCalls?.length) {
            text = [text, ...c.toolCalls.map((t) => `[tool call ${t.name}] ${t.argumentsJson.slice(0, 500)}`)].filter(Boolean).join("\n");
          }
          if (!text.trim() || (m.role !== "user" && m.role !== "assistant" && m.role !== "tool")) continue;
          lines.push(dreamItemLine({ seq: m.seq, role: m.role, createdAt: m.createdAt, text, toolName: c.toolName }));
          seqs.push(m.seq);
        }
        if (!page.next || page.items.length === 0) break;
        cursor = page.next;
        // Stop reading once this pass has its chunks: the rest waits for the next pass.
        if (lines.reduce((n, l) => n + l.length + 2, 0) > budget * DREAM_MAX_CHUNKS) {
          more = true;
          break;
        }
      }
    }
    const allChunks = dreamChunks(lines, budget);
    const chunks = allChunks.slice(0, DREAM_MAX_CHUNKS);
    more ||= allChunks.length > chunks.length;
    const lastSeq = chunks.length ? seqs[chunks.slice(0, chunks.length).reduce((n, c) => n + c.length, 0) - 1]! : doneThrough;

    const prefetchedCredentials = prefetchedCredentialsFor(this.host.env, cfg.model, cfg.keyScope, prefetchedProvider);
    let memory = existingMemory;
    for (let i = 0; i < chunks.length; i++) {
      const completion = await completePiModel({
        env: this.host.env,
        tenantId: cfg.tenantId,
        agentId: cfg.id,
        definitionSlug: cfg.definition ?? "",
        billingMode: isByok ? "byok" : "platform",
        model: cfg.model,
        keyScope: cfg.keyScope ?? null,
        prefetchedCredentials,
        instructions: DREAM_SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: dreamUserPrompt(memory, chunks[i]!, i + 1, chunks.length, more),
            timestamp: Date.now(),
          },
        ],
      });
      // MONEY: each chunk's charge is recorded as soon as its call returns, before the next call or the write.
      await this.oweDreamCompletion(cfg, completion, isByok);
      const next = cleanMemoryDoc(completion.text);
      if (!next) {
        throw new ApiError(502, "dream_empty", "The model answered an empty MEMORY.md; nothing was written");
      }
      memory = next;
    }
    const finalDoc = memory.trim() || "# Consolidated Agent Memory";

    const writeOut = await cfs.write(lineage, {
      ref: branch,
      holder: cfg.id,
      author: `agent:${cfg.id}`,
      message: "dream: consolidate MEMORY.md",
      puts: [{ path: "MEMORY.md", content: finalDoc + "\n", mode: 0o644 }],
    });

    const tenantStub = getTenantStub(this.host.env, cfg.tenantId);
    void tenantStub.updateRepoCommit(repoId, writeOut.commit).catch(() => {});

    this.host.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('dream_consolidated_through', ?1)`,
      String(lastSeq),
    );
    this.host.ctx.storage.sql.exec(`INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('memory_file_written', '1')`);

    this.host.recordAndBroadcastEvent(null, "dream_completed", {
      path: "MEMORY.md",
      commit: writeOut.commit,
      chunks: chunks.length,
      consolidatedThrough: lastSeq,
      remaining: more,
    });

    return {
      ok: true,
      path: "MEMORY.md",
      commit: writeOut.commit,
      summary: finalDoc,
      chunks: chunks.length,
      consolidatedThrough: lastSeq,
      remaining: more,
    };
  }

  /** True once a dream wrote MEMORY.md: the system prompt then says it exists (`MEMORY_FILE_PROMPT_LINE`). */
  memoryFileWritten(): boolean {
    return this.host.ctx.storage.sql.exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'memory_file_written'`).toArray().length > 0;
  }

  private async oweDreamCompletion(
    cfg: AgentConfig,
    completion: Awaited<ReturnType<typeof completePiModel>>,
    isByok: boolean,
  ): Promise<void> {
    const dreamCostUsd = isByok ? 0 : completion.costUsd;
    if ((completion.costPending || completion.costUnknown) && !isByok) {
      await this.owePendingCost(
        cfg,
        { provider: completion.message.provider, model: completion.message.model, costPending: completion.costPending } as BillingUsageEvent,
        `dream:${randomId("drm", 8)}`,
      );
    }
    if (completion.inputTokens > 0 || completion.outputTokens > 0 || dreamCostUsd > 0) {
      await this.owe({
        refId: `dream:${cfg.id}:${randomId("drm", 8)}`,
        tenantId: cfg.tenantId,
        kind: "dream",
        input: {
          responseCount: 0,
          model: cfg.model,
          inputTokens: completion.inputTokens,
          outputTokens: completion.outputTokens,
          cacheReadTokens: completion.cacheReadTokens,
          vmMs: 0,
          costUsd: dreamCostUsd,
          note: `Dream ${cfg.key} (${cfg.id})`,
          agentId: cfg.id,
          ...(isByok ? { byok: true } : {}),
        },
      });
    }
  }
}
