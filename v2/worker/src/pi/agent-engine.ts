import { assertPlatformFunds, isInternalBilling, isStarterCreditModel, requestsDefaultModel } from "../starter-credit.ts";
import { reportFundingBlocked, withFundingReport } from "../funding-guard.ts";
import { abuseMeteredBucket } from "../abuse-storage.ts";
import { createChannelToolExtension } from "../channels/agent-tool.ts";
import { isMockModel, requireProductionBinding } from "../lib/runtime-env.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, ImageContent, TextContent, ToolCall } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  AssistantEntry,
  CompactionEntry,
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  section,
  ToolResultEntry,
  type AgentChange,
  type Conversation,
  type ConversationWatch,
  type EntryId,
  type EntryRecord,
  type Extension,
  type JsonObject,
  type LiveState,
  type Registry,
  type SubmissionId,
  type TaskId,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
  type UserInput,
} from "@earendil-works/pi-durable";
import type { CodemodeGlobal } from "@earendil-works/pi-durable/codemode";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { imageLimits } from "@earendil-works/pi-durable/tools";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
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
import { createCodemodeAttachmentsExtension, sqlAttachmentStore } from "./codemode-attachments.ts";
import { CamelFsClient, normalizeRepoPath } from "../camelfs.ts";
import { assertWorkspaceWritable, isRestricted } from "../lib/workspace-access.ts";
import { randomId } from "../crypto.ts";
import { imageHeader } from "../lib/image-header.ts";
import { isImageAttachment, verifyRunFiles } from "../run-files.ts";
import { logSettlementFailure } from "../settlement.ts";
import { getSkillStore, type SkillRecord } from "../skills.ts";
import { assertByokInfraFunds, getTenantStub, platformCreditReserve } from "../tenant-do.ts";
import {
  ApiError,
  DEFAULT_COMPACT_ON_IDLE_KEEP_RECENT_TOKENS,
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
  systemPromptExtension,
} from "./agent-change.ts";
import { createCamelFsExecutionEnv, createCloudflareImageProcessor, type TmpScratchEntry } from "./camelfs-env.ts";
import { createCamelRunCodemodeExtension } from "./codemode-extension.ts";
import {
  buildOutputGrade,
  createCamelRunOutputGraderExtension,
  normalizeOutputSchemaRetries,
  countCorrections,
  parseStructuredAnswer,
  type OutputGrade,
} from "./output-grader.ts";
import { createCamelRunOutcomeGraderExtension, type OutcomeEvaluation } from "./outcome-grader.ts";
import { readRunOutcome, recordOutcomeEvaluation } from "./run-outcome.ts";
import { closeRunAgentSegmentSql, deliverDueSettlements, enqueueSettlement, reconcileUnsettledRuns, readRunBilling, type OwedSettlement } from "./settlement-outbox.ts";
import { callWebhookTool, createCodemodeFsGlobals, executeWebFetch, executeWebhookTool } from "./tool-guards.ts";
import { allowsNoHost, urlHostAllowed } from "../lib/network-policy.ts";
import { domainRefusal, urlNotAllowed, webToolsNote } from "../lib/web-tool-policy.ts";
import { readySandboxEnvironment } from "../camelfs/environments.ts";
import type { VmEnvironment } from "../camelfs/container-do.ts";
import type { VmSize } from "../lib/vm-size.ts";

/** How long a bash command waits for its environment's build (packages install once, then every VM boots ready). */
const ENVIRONMENT_COMMAND_WAIT_MS = 10 * 60_000;
import {
  executeAsyncWebhookTool,
  executeClientTool,
  executeWebSocketTool,
  MAX_PARKED_RESULT_BYTES,
  type ClientToolInputs,
  type ParkMarker,
} from "./custom-tool-parks.ts";
import { signToolCallbackToken, toolCallbackUrl } from "../tool-identity.ts";
import { filterEnabledToolEntries, normalizeCheckpointRef } from "./workflow-guards.ts";
import {
  platformSearchCredentials,
  resolveSearchPlan,
  webSearch,
  WebSearchError,
  type SearchCredentialResolver,
  type SearchOutcome,
} from "./web-search.ts";
import {
  createCamelRunBillingExtension,
  createCamelRunBrowserExtension,
  createCamelRunCodingExtension,
  createCamelRunDelegateExtension,
  createCamelRunHumanExtension,
  createCamelRunImageStorageExtension,
  createCamelRunMcpExtension,
  createCamelRunRepoExtension,
  createCamelRunSkillsExtension,
  buildBillingUsageEvent,
  HumanInputSignal,
  type BillingUsageEvent,
  type HumanInputRequiredEvent,
} from "./extensions.ts";
import { PiHarnessHost } from "./harness-host.ts";
import type { AlarmJobs } from "../lib/alarm-jobs.ts";
import { ensurePiHistoryIndexes, readPiHistoryPage } from "./history.ts";
import { compactionHistoryHint, ensureHistoryTables, historyIndexStats, type HistorySql } from "./history-core.ts";
import { createCamelRunHistoryExtension } from "./history-extension.ts";
import { catchUpHistoryIndex, docsFromEntries, historyDocReader, type EntryPager } from "./history-index.ts";
import { persistPiImage, storedPiImage } from "./image-storage.ts";
import {
  cleanMemoryDoc,
  DREAM_SYSTEM_PROMPT,
  dreamChunkBudgetChars,
  dreamChunks,
  dreamItemLine,
  dreamUserPrompt,
  MEMORY_FILE_PROMPT_LINE,
} from "./dream-core.ts";

/** Chunks (model requests) one dream folds at most; the rest of the history waits for the next pass. */
const DREAM_MAX_CHUNKS = 8;
import {
  CamelRunUserEntry,
  copyPiEntriesToConversation,
  importLegacyTranscriptToPi,
  isUserContentEntry,
  mapPiHistoryMessage,
  unwrapCompactionSummary,
  wrapCompactionSummary,
  type ImportedEntryMeta,
  type LegacyCompactionRow,
  type MappedHistoryResult,
} from "./migrate.ts";
import {
  assertPlatformModelPriced,
  buildPiModels,
  concreteModelId,
  hasKnownModelPrice,
  accrueAgentTime,
  calculatePiCostUsd,
  calculateVmCostUsd,
  completePiModel,
  createProviderRequestExtension,
  agentThinkingLevel,
  assertModelCostResolved,
  getModelContextWindow,
  parsePiModelRef,
  prefetchedCredentialsFor,
  PI_COMPACT_RESERVE_TOKENS,
  compactReserveTokens,
  resolveTenantByokProvider,
  type BlockedImagesStore,
} from "./models.ts";
import { modelRetiredError } from "../model-catalog-data.ts";
import { retirementOf } from "../model-availability.ts";
import { modelErrorFromProvider, scrubProviderError } from "./provider-errors.ts";
import { approvalListMatches } from "../lib/approval.ts";
import { cmaSessionIdOfKey, cmaThreadIdOfHandle, emitCmaWebhooks } from "../compat/anthropic/webhook-events.ts";

// Concurrency lease: TenantDO.acquireSlot grants SLOT_LEASE_TTL_MS; the run renews it while active.
const SLOT_LEASE_TTL_MS = 600_000;
// Mirrors camelfs/lineage-do.ts MAX_EXEC_TIMEOUT_S (PROXY_MAX 20 min - 30 s grace): a command can never run longer, so a lease never needs more.
const MAX_COMMAND_LEASE_TIMEOUT_S = 1170;
const SLOT_RENEW_INTERVAL_MS = 120_000;

const BG = BACKGROUND_CONTEXT;

/** A fork copies at most this many entries, and this many serialized bytes, per RPC to the forked DO. */
const FORK_PAGE_ENTRIES = 128;
const FORK_PAGE_BYTES = 4 * 1024 * 1024;

export interface ForkEntryMeta {
  entryId: number;
  runId: string | null;
  meta?: Record<string, unknown>;
  repoCommit?: string | null;
}

export interface ForkPlan {
  /** The last entry id the fork includes (after tool-result extension); 0 for an empty history. */
  targetSeq: number;
  lastEntryId: number | null;
  /** Newest repo commit recorded on an included entry. */
  repoCommit: string | null;
}

export interface ForkPage {
  entries: EntryRecord[];
  entryMeta: ForkEntryMeta[];
}

function assistantToolCallIds(entry: EntryRecord): Set<string> | null {
  const msg = entry.model?.[0];
  if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return null;
  const ids = new Set<string>();
  for (const block of msg.content) {
    if (block.type === "toolCall" && typeof block.id === "string" && block.id) ids.add(block.id);
  }
  return ids.size > 0 ? ids : null;
}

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

interface PiRunProgress {
  lastEntryId: number;
  lastMessageEntryId: number | null;
  generationTaskId: number | null;
  generationAttempt: number;
  generationTextStart: number;
  attemptTextStart: number;
  partialTextLen: number;
  openToolCalls: string[];
  delegatedCostUsd?: number;
  delegatedRunCosts?: Record<string, number>;
  reservedDelegatedCosts?: Record<string, number>;
  /** Legacy pre-R7 field kept optional for backward-compatible parsing. */
  accountedChildRuns?: string[];
}

type RunProgressEvent =
  | { type: "text_delta"; data: { delta: string } }
  | { type: "tool_call_start" | "tool_call_end"; data: Record<string, unknown> };

interface ActiveRunTracker {
  runId: string;
  billingModel: string;
  needsLegacyDefault?: boolean;
  billingKeyScope: string | null;
  startedAt: number;
  /** Start of the open `running` segment billed as agent time (null while paused for input / not running). Mirrors runs.agent_seg_started_at. */
  agentSegStartedAt: number | null;
  actor?: string;
  outputSchema: Record<string, unknown> | null;
  /** Corrective retries for an invalid answer (null: default). See `output-grader.ts`. */
  outputSchemaRetries: number | null;
  spendLimitUsd: number | null;
  usage: RunUsage;
  /** Settled/reported USD spend from delegated child runs; counted against spendLimitUsd without double-billing TenantDO. */
  delegatedCostUsd: number;
  /** Per-child-run USD spend already accounted into delegatedCostUsd (tracks deltas across resumed child runs). */
  delegatedRunCosts: Record<string, number>;
  /** Per-child-run reserved USD budget for in-flight or unsettled delegated child runs. */
  reservedDelegatedCosts: Record<string, number>;
  filesChanged: Set<string>;
  toolCalls: ToolCallSummary[];
  openToolCalls: Set<string>;
  seenToolEnds: Set<string>;
  baselineEntryId: number | null;
  submissionId: SubmissionId | null;
  submissionFinished: boolean;
  answerEntryId: EntryId | null;
  nextRunEntryId: EntryId | null;
  lastEntryId: number | null;
  lastMessageEntryId: number | null;
  generationTaskId: number | null;
  generationAttempt: number;
  generationTextStart: number;
  attemptTextStart: number;
  partialTextLen: number;
  /** Thinking blocks already announced with `thinking_start` (`<task>:<attempt>:<index>`); in memory only. */
  thinkingSignaled?: Set<string>;
  lastRepoCommit: string | null;
  accumulatedText: string;
  slotAcquired: boolean;
  /** When the TenantDO concurrency lease lapses unless renewed (0 = unknown, renew at the next chance). */
  slotExpiresAt: number;
  settling: boolean;
  settled: boolean;
  pausedForInput: boolean;
  spendLimitError: { code: "spend_limit_exceeded"; message: string } | null;
  aborted: boolean;
  recovered: boolean;
  watchStarting: boolean;
  watchHandle: ConversationWatch | null;
  watchProcessing: Promise<void> | null;
  watchPromise: Promise<void> | null;
}

const RUN_ENTRY_PAGE_SIZE = 8;

type ActiveRunRow = {
  id: string;
  status: string;
  actor: string | null;
  output_schema_json: string | null;
  output_schema_retries: number | null;
  spend_limit_usd: number | null;
  baseline_entry_id: number | null;
  pi_progress_json: string | null;
  agent_seg_started_at: number | null;
  billing_model: string | null;
  billing_key_scope: string | null;
};

function extractAssistantText(msg: AssistantMessage): string {
  return msg.content
    .filter((b): b is TextContent => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

function extractAssistantToolCalls(msg: AssistantMessage): ToolCall[] {
  return msg.content.filter((b): b is ToolCall => b.type === "toolCall");
}

function commonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let length = 0;
  while (length < limit && left[length] === right[length]) length += 1;
  return length;
}

function tryParseStructuredOutput(text: string): unknown {
  const parsed = parseStructuredAnswer(text);
  return parsed.ok ? parsed.value : null;
}

/** `approvalRequired` matching (exact names, `prefix*`, `!name` exemptions): `lib/approval.ts`. */
export { approvalListMatches };

function formatCustomToolOutput(result: unknown): ToolExecutionResult {
  if (
    result &&
    typeof result === "object" &&
    "content" in result &&
    Array.isArray((result as { content: unknown }).content)
  ) {
    const rawBlocks = (result as { content: Array<Record<string, unknown>> }).content.filter(
      (b): b is Record<string, unknown> => Boolean(b && typeof b === "object"),
    );
    const blocks: Array<TextContent | ImageContent> = [];
    const imageDims: string[] = [];
    for (const b of rawBlocks) {
      if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
        const hdr = imageHeader(Buffer.from(b.data, "base64"));
        if (hdr) imageDims.push(`[image ${hdr.width}×${hdr.height}]`);
        blocks.push({ type: "image", mimeType: b.mimeType, data: b.data });
      } else {
        blocks.push({
          type: "text",
          text: typeof b.text === "string" ? b.text : JSON.stringify(b),
        });
      }
    }
    if (imageDims.length > 0) {
      const firstTextIdx = blocks.findIndex((b) => b.type === "text");
      if (firstTextIdx >= 0) {
        const prev = blocks[firstTextIdx] as TextContent;
        blocks[firstTextIdx] = { type: "text", text: `${prev.text}\n${imageDims.join("\n")}` };
      } else {
        blocks.unshift({ type: "text", text: imageDims.join("\n") });
      }
    }
    return { output: blocks };
  }
  const text = typeof result === "string" ? result : JSON.stringify(result ?? null);
  return {
    output: [{ type: "text", text }],
    structuredOutput: JSON.parse(JSON.stringify(result ?? null)),
  };
}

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

  private getBlockedImagesStore(): BlockedImagesStore {
    const load = (): Set<string> => {
      if (this.blockedImagesCache) return this.blockedImagesCache;
      const set = new Set<string>();
      try {
        const row = this.host.ctx.storage.sql
          .exec<{ v: string }>(`SELECT v FROM runtime_kv WHERE k = 'blocked_image_ids' LIMIT 1`)
          .toArray()[0];
        if (row?.v) {
          const parsed = JSON.parse(row.v) as unknown;
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (typeof item === "string" && item) set.add(item);
            }
          }
        }
      } catch {
        // Ignore malformed/missing kv entry and start fresh.
      }
      this.blockedImagesCache = set;
      return set;
    };
    return {
      isBlocked: (imageId: string) => load().has(imageId),
      block: (imageIds: readonly string[]) => {
        const set = load();
        let added = false;
        for (const id of imageIds) {
          if (id && !set.has(id)) {
            set.add(id);
            added = true;
          }
        }
        if (!added) return;
        const list = [...set].slice(-200);
        this.blockedImagesCache = new Set(list);
        try {
          this.host.ctx.storage.sql.exec(
            `INSERT OR REPLACE INTO runtime_kv (k, v) VALUES ('blocked_image_ids', ?1)`,
            JSON.stringify(list),
          );
        } catch {
          // Best-effort persistence; in-memory quarantine still prevents immediate loops.
        }
      },
    };
  }

  constructor(host: PiAgentHost) {
    this.host = host;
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

  async ensureStarted(): Promise<void> {
    if (!this.harness.isOpen()) await this.harness.pi();
    else if (this.modelsNeedRefresh) await this.refreshModels(this.host.getConfig());
    // If the DO was evicted mid-run and woken by its pi wake alarm, rehydrate the active run tracker
    // so post-eviction billing, spend limits, outputSchema, and terminal settlement continue.
    const tracker = this.activeTracker ?? this.getOrRehydrateActiveTracker();
    if (tracker?.recovered && !tracker.settled && !tracker.pausedForInput) {
      this.trackSubmissionSettlement(tracker, this.host.hasEventSubscribers());
    }
  }

  private historyTablesReady = false;

  /** The history tools are on for every agent unless `history: { enabled: false }` (only then is no index kept). */
  historyEnabled(): boolean {
    const cfg = this.host.readConfigOrNull();
    return Boolean(cfg) && cfg!.history?.enabled !== false;
  }

  private historyPager(conv: Conversation): EntryPager {
    return (query, limit, cursor) =>
      conv.entries(
        {
          order: query.order,
          ...(query.minEntryId !== undefined ? { minEntryId: query.minEntryId as EntryId } : {}),
          ...(query.maxEntryId !== undefined ? { maxEntryId: query.maxEntryId as EntryId } : {}),
        },
        limit,
        cursor,
        BG,
      );
  }

  private historySql(): HistorySql {
    const sql = this.host.ctx.storage.sql as unknown as HistorySql;
    if (!this.historyTablesReady) {
      ensureHistoryTables(sql);
      this.historyTablesReady = true;
    }
    return sql;
  }

  historyIndexStats() {
    return historyIndexStats(this.historySql());
  }

  /** Indexes history entries after the high-water mark, for at most `budgetMs`. */
  async indexHistory(budgetMs: number) {
    await this.ensureStarted();
    const conv = await this.getRootConversation();
    const sql = this.historySql();
    if (!conv) return { indexed: 0, scannedThrough: 0, newest: 0, done: true };
    return catchUpHistoryIndex({
      sql,
      transaction: (fn) => this.host.ctx.storage.transactionSync(fn),
      entries: this.historyPager(conv),
      budgetMs,
    });
  }

  /** For a history tool call: the index caught up (lazily backfilled), a reader of verbatim entries, and coverage. */
  private async prepareHistoryIndex() {
    const result = await this.indexHistory(20_000);
    const conv = await this.getRootConversation();
    const sql = this.historySql();
    if (!conv) throw new Error("history_unavailable: the agent has no conversation yet");
    return {
      sql,
      read: historyDocReader(sql, this.historyPager(conv)),
      coverage: {
        scannedThrough: result.scannedThrough,
        newest: result.newest,
        currentRunId: this.getOrRehydrateActiveTracker()?.runId ?? null,
      },
    };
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
    const tracker = this.rehydrateTracker(row);
    this.activeTracker = tracker;
    if (isRunning) {
      this.host.setActiveRunId(row.id);
      if (this.harness.isOpen()) {
        this.trackSubmissionSettlement(tracker, this.host.hasEventSubscribers());
      }
    }
    return tracker;
  }

  private rehydrateTracker(row: ActiveRunRow): ActiveRunTracker {
    const existingRec = this.host.materializeRunRecord(row.id);
    // Rolls forward from a checkpoint written with the boundary-aware tracker. Older
    // runs may already have progress in their row that cannot be attributed safely.
    const progress = row.baseline_entry_id !== null && row.pi_progress_json !== null
      ? JSON.parse(row.pi_progress_json) as PiRunProgress
      : null;
    const isRunning = row.status === "running";
    const toolCalls = progress ? existingRec.toolCalls : [];
    const delegatedRunCosts: Record<string, number> = {};
    if (progress?.delegatedRunCosts) {
      for (const [childRunId, cost] of Object.entries(progress.delegatedRunCosts)) {
        if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
          delegatedRunCosts[childRunId] = cost;
        }
      }
    }
    const reservedDelegatedCosts: Record<string, number> = {};
    if (progress?.reservedDelegatedCosts) {
      for (const [resKey, amount] of Object.entries(progress.reservedDelegatedCosts)) {
        if (typeof amount === "number" && Number.isFinite(amount) && amount > 0) {
          reservedDelegatedCosts[resKey] = amount;
        }
      }
    }
    return {
      runId: row.id,
      billingKeyScope: row.billing_key_scope,
      billingModel: concreteModelId(row.billing_model ?? this.host.getConfig().model, this.host.env),
      needsLegacyDefault: requestsDefaultModel(row.billing_model ?? this.host.getConfig().model),
      startedAt: existingRec.startedAt,
      agentSegStartedAt: isRunning ? row.agent_seg_started_at : null,
      actor: row.actor ?? undefined,
      outputSchema: row.output_schema_json ? JSON.parse(row.output_schema_json) : null,
      outputSchemaRetries: row.output_schema_retries ?? null,
      spendLimitUsd: row.spend_limit_usd ?? null,
      usage: { ...existingRec.usage },
      delegatedCostUsd: progress?.delegatedCostUsd ?? 0,
      delegatedRunCosts,
      reservedDelegatedCosts,
      filesChanged: new Set(existingRec.filesChanged),
      toolCalls,
      openToolCalls: new Set(progress?.openToolCalls),
      seenToolEnds: new Set(toolCalls.map((t) => t.id)),
      baselineEntryId: row.baseline_entry_id,
      submissionId: null,
      submissionFinished: false,
      answerEntryId: null,
      nextRunEntryId: null,
      lastEntryId: progress?.lastEntryId ?? row.baseline_entry_id,
      lastMessageEntryId: progress?.lastMessageEntryId ?? null,
      generationTaskId: progress?.generationTaskId ?? null,
      generationAttempt: progress?.generationAttempt ?? -1,
      generationTextStart: progress?.generationTextStart ?? 0,
      attemptTextStart: progress?.attemptTextStart ?? 0,
      partialTextLen: progress?.partialTextLen ?? 0,
      lastRepoCommit: null,
      accumulatedText: progress ? existingRec.text : "",
      slotAcquired: isRunning,
      slotExpiresAt: 0,
      settling: false,
      settled: false,
      pausedForInput: !isRunning,
      spendLimitError: null,
      aborted: false,
      recovered: true,
      watchStarting: false,
      watchHandle: null,
      watchProcessing: null,
      watchPromise: null,
    };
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
    this.installedMcpFingerprint = "";
    this.mcpToolsFingerprint = "";
    this.installedCustomFingerprint = "";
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

  private reservedDelegatedCostUsd(tracker: ActiveRunTracker): number {
    let total = 0;
    for (const amount of Object.values(tracker.reservedDelegatedCosts)) {
      if (Number.isFinite(amount) && amount > 0) {
        total += amount;
      }
    }
    return Number(total.toFixed(8));
  }

  private serializeStreamProgress(tracker: ActiveRunTracker): string | null {
    if (tracker.lastEntryId === null) return null;
    const hasDelegatedRunCosts = Object.keys(tracker.delegatedRunCosts).length > 0;
    const hasReservedDelegatedCosts = Object.keys(tracker.reservedDelegatedCosts).length > 0;
    return JSON.stringify({
      lastEntryId: tracker.lastEntryId,
      lastMessageEntryId: tracker.lastMessageEntryId,
      generationTaskId: tracker.generationTaskId,
      generationAttempt: tracker.generationAttempt,
      generationTextStart: tracker.generationTextStart,
      attemptTextStart: tracker.attemptTextStart,
      partialTextLen: tracker.partialTextLen,
      openToolCalls: [...tracker.openToolCalls],
      ...(tracker.delegatedCostUsd > 0 ? { delegatedCostUsd: tracker.delegatedCostUsd } : {}),
      ...(hasDelegatedRunCosts ? { delegatedRunCosts: { ...tracker.delegatedRunCosts } } : {}),
      ...(hasReservedDelegatedCosts
        ? { reservedDelegatedCosts: { ...tracker.reservedDelegatedCosts } }
        : {}),
    } satisfies PiRunProgress);
  }

  /**
   * MONEY: adds the elapsed part of the open `running` segment to tracker.usage (agentMs and its cost in costUsd) and
   * moves the segment start forward. The usage and the new marker are always persisted together (persistTrackerProgress),
   * so a crash can lose at most the time since the last persist, never count a span twice.
   */
  private accrueAgentTime(tracker: ActiveRunTracker, now = Date.now()): void {
    if (tracker.settled || tracker.pausedForInput) return;
    tracker.agentSegStartedAt = accrueAgentTime(tracker.usage, tracker.agentSegStartedAt, now);
  }

  /** Live `parked_waits` rows for a run (tombstones of answered calls have until_at < 0 and do not count). */
  private runHasParkedWaits(runId: string): boolean {
    try {
      return (
        this.host.ctx.storage.sql
          .exec(`SELECT 1 FROM parked_waits WHERE run_id = ?1 AND until_at >= 0 LIMIT 1`, runId)
          .toArray().length > 0
      );
    } catch {
      return false; // table not created yet: nothing has ever parked
    }
  }

  /**
   * MONEY: a run parked on a signal stays `running` but holds no invocation (the DO can hibernate), so it costs us
   * nothing and is not billed. Called by the host after every `parked_waits` insert/delete/tombstone: the first live
   * park closes the open segment (accrue, clear the marker, persist), and the wake of the last one reopens it.
   * A run paused for human input is left alone (its segment reopens in resumeRunAfterInput, only if nothing is parked).
   */
  syncAgentTimeToParks(runId: string): void {
    if (!runId) return;
    const tracker = this.getOrRehydrateActiveTracker();
    if (!tracker || tracker.runId !== runId || tracker.settled || tracker.pausedForInput) return;
    const parked = this.runHasParkedWaits(runId);
    if (parked && tracker.agentSegStartedAt !== null) {
      this.accrueAgentTime(tracker);
      tracker.agentSegStartedAt = null;
      this.persistTrackerProgress(tracker);
    } else if (!parked && tracker.agentSegStartedAt === null) {
      tracker.agentSegStartedAt = Date.now();
      this.persistTrackerProgress(tracker);
    }
  }

  private persistTrackerProgress(tracker: ActiveRunTracker): void {
    this.accrueAgentTime(tracker);
    this.host.ctx.storage.sql.exec(
      `UPDATE runs
       SET text = ?1, tool_calls_json = ?2, files_changed_json = ?3, usage_json = ?4,
           baseline_entry_id = ?5, pi_progress_json = ?6, agent_seg_started_at = ?8
       WHERE id = ?7 AND status IN ('running', 'input_required')`,
      tracker.accumulatedText,
      JSON.stringify(tracker.toolCalls),
      JSON.stringify([...tracker.filesChanged]),
      JSON.stringify(tracker.usage),
      tracker.baselineEntryId,
      this.serializeStreamProgress(tracker),
      tracker.runId,
      tracker.agentSegStartedAt,
    );
  }

  private persistStreamProgress(tracker: ActiveRunTracker, events: RunProgressEvent[]): boolean {
    const text = events.find((event) => event.type === "text_delta")?.data.delta ?? "";
    const toolsChanged = events.some((event) => event.type === "tool_call_end");
    const updated = this.host.ctx.storage.sql.exec(
      `UPDATE runs
       SET pi_progress_json = ?1,
           text = CASE WHEN ?2 = '' THEN text ELSE text || ?2 END,
           tool_calls_json = COALESCE(?3, tool_calls_json)
       WHERE id = ?4 AND status IN ('running', 'input_required')`,
      this.serializeStreamProgress(tracker),
      text,
      toolsChanged ? JSON.stringify(tracker.toolCalls) : null,
      tracker.runId,
    );
    return updated.rowsWritten > 0;
  }

  private buildCustomAndWebExtension(cfg: AgentConfig): Extension {
    const tools: ToolRegistration[] = [];

    tools.push(
      defineTool({
        name: "web_fetch",
        description: ["Fetch an HTTP/HTTPS URL and return its response text.", webToolsNote(cfg.webTools?.fetch)].filter(Boolean).join(" "),
        parameters: obj(
          {
            url: str({ description: "HTTP or HTTPS URL to fetch" }),
            maxChars: opt(num({ description: "Maximum characters to return (default 16000)" })),
          },
          { open: true },
        ),
        execute: async (args, _api, context) => {
          const { network, webTools } = this.host.getConfig();
          const fetched = await executeWebFetch(args, {
            signal: context.abortSignal,
            ...(network ? { network } : {}),
            ...(webTools?.fetch ? { webTools: webTools.fetch } : {}),
          });
          return {
            output: [
              {
                type: "text",
                text: JSON.stringify(fetched),
              },
            ],
          };
        },
      }) as ToolRegistration,
    );

    tools.push(
      defineTool({
        name: "web_search",
        description: [
          "Search the web for current information. Returns up to `limit` results (title, url, a snippet or highlight, and the published date when known) and the provider that answered; read a page further with web_fetch.",
          webToolsNote(cfg.webTools?.search),
        ].filter(Boolean).join(" "),
        parameters: obj(
          {
            query: str({ description: "Search query" }),
            limit: opt(num({ description: "Maximum number of results (default 5, at most 10)" })),
          },
          { open: true },
        ),
        execute: async (args, api, context) => {
          // One named provider (the agent's search.provider, else WEB_SEARCH_DEFAULT_PROVIDER, else cloudflare-ceramic),
          // then search.fallback only when the agent lists one. Throws WebSearchError (the model sees its code and
          // message) when the listed providers failed.
          const network = this.host.getConfig().network;
          // Limited networking with no allowed host: no search can return a result, so none is run (or billed).
          if (network && allowsNoHost(network)) {
            return {
              output: [{ type: "text", text: JSON.stringify({ query: (args as { query?: unknown }).query, results: [], note: "network.allowedHosts is empty: web_search returns no results" }) }],
            };
          }
          // The tool's own lists (`webTools.search`): an allowlist with nothing in common fails every call, unbilled.
          const rules = this.host.getConfig().webTools?.search;
          if (rules?.allowedDomains?.length === 0) throw urlNotAllowed(domainRefusal(rules, "https://example.invalid/")!);
          const plan = resolveSearchPlan(this.host.env, this.host.getConfig().search);
          const tracker = this.toolTracker();
          const searched = await webSearch(this.host.env, args, plan, {
            signal: context.abortSignal,
            admitPlatform: price => this.admitPaidTool(price),
            credentials: this.searchCredentials(this.host.getConfig()),
            ...(rules
              ? {
                  restrict: {
                    ...(rules.allowedDomains ? { include: rules.allowedDomains } : {}),
                    ...(rules.blockedDomains ? { exclude: rules.blockedDomains } : {}),
                    ...(rules.allowedDomains || rules.blockedDomains ? { keep: (url: string) => domainRefusal(rules, url) === null } : {}),
                    ...(rules.userLocation ? { location: rules.userLocation } : {}),
                  },
                }
              : {}),
          });
          this.recordWebSearch(searched, api.callId, tracker);
          // Results on hosts outside the agent's allowed hosts (or on its blocked hosts) are left out, as in Claude
          // Managed Agents and OpenAI's blocked_domains.
          const outcome = network
            ? { ...searched, results: searched.results.filter((r) => urlHostAllowed(r.url, network)) }
            : searched;
          return {
            output: [
              {
                type: "text",
                text: JSON.stringify({
                  query: outcome.query,
                  provider: outcome.provider,
                  ...(outcome.billing === "tenant" ? { key: "account" } : {}),
                  ...(outcome.answeredBy ? { answeredBy: outcome.answeredBy } : {}),
                  ...(outcome.fallbackFrom ? { fallbackFrom: outcome.fallbackFrom } : {}),
                  ...(outcome.userLocation ? { userLocation: outcome.userLocation } : {}),
                  results: outcome.results,
                }),
              },
            ],
          };
        },
      }) as ToolRegistration,
    );

    const host = this.host;
    const getActiveRunId = () => this.getOrRehydrateActiveTracker()?.runId;
    const parkMarker: ParkMarker = {
      mark: (info) =>
        host.markParked?.(info.taskId, getActiveRunId() ?? "", info.kind, info.until, {
          callId: info.callId,
          ...(info.detail ? { detail: info.detail } : {}),
        }),
      clear: (taskId, answered) => host.clearParked?.(taskId, answered),
    };
    const clientInputs = (
      api: ToolExecutionApi<import("@earendil-works/chord/json").JsonValue, import("@earendil-works/chord/json").JsonValue>,
      context: import("@earendil-works/chord/context").Context,
    ): ClientToolInputs => ({
      onInputRequired: (ev) => this.handleInputRequired(ev),
      onInputExpired: (inputId) => this.handleInputExpired(inputId),
      readAnswer: (inputId) => api.readSignal(HumanInputSignal, inputId, context),
      signalKey: (inputId) => HumanInputSignal.key(inputId),
    });
    const cancelClientInput = (inputId: string) => this.handleInputCancelled(inputId);
    for (const custom of cfg.tools ?? []) {
      const spec = custom;
      tools.push(
        defineTool({
          name: spec.name,
          description: spec.description || `Custom tool ${spec.name}`,
          parameters: (spec.parameters && typeof spec.parameters === "object"
            ? spec.parameters
            : { type: "object", properties: {} }) as Record<string, unknown>,
          ...(spec.deferred ? { deferred: true as const } : {}),
          async execute(args, api, context) {
            const curCfg = host.getConfig();
            const runId = getActiveRunId() ?? `run_${api.conversationId}`;
            let result: unknown;
            const origin = host.runOrigin?.(runId);
            if (spec.url && spec.async) {
              const payload = { callId: api.callId, agentId: curCfg.id, runId, name: spec.name, args: args ?? {}, ...(origin ? { origin } : {}) };
              return executeAsyncWebhookTool({
                name: spec.name,
                api,
                context,
                marker: parkMarker,
                spec,
                mintCallback: async (expiresAtMs) => ({
                  url: toolCallbackUrl(host.env, api.callId),
                  token: await signToolCallbackToken(host.env, curCfg, { runId, callId: api.callId }, expiresAtMs),
                }),
                post: (callback) =>
                  callWebhookTool(
                    spec,
                    { ...payload, callback: { ...callback, method: "POST" } },
                    { env: host.env, tenantId: curCfg.tenantId, agentId: curCfg.id, runId, signal: context.abortSignal },
                  ),
                format: formatCustomToolOutput,
              });
            }
            if (spec.url) {
              result = await executeWebhookTool(
                spec,
                {
                  callId: api.callId,
                  agentId: curCfg.id,
                  runId,
                  name: spec.name,
                  args: args ?? {},
                  ...(origin ? { origin } : {}),
                },
                {
                  env: host.env,
                  tenantId: curCfg.tenantId,
                  agentId: curCfg.id,
                  runId,
                  signal: context.abortSignal,
                },
              );
            } else if (host.hasWebSocketTool(spec.name)) {
              return executeWebSocketTool({
                name: spec.name,
                args: (args ?? {}) as Record<string, unknown>,
                api,
                context,
                marker: parkMarker,
                hasSocket: (n) => host.hasWebSocketTool(n),
                dispatch: (n, a, callId, onSocket) => host.dispatchWebSocketTool(n, a, callId, onSocket),
                format: formatCustomToolOutput,
              });
            } else if (spec.client) {
              return executeClientTool({
                name: spec.name,
                args: (args ?? {}) as Record<string, unknown>,
                api,
                context,
                inputs: clientInputs(api, context),
                newInputId: () => `inp_${randomId("c", 8)}`,
                format: formatCustomToolOutput,
              });
            } else {
              throw new Error(
                `Tool '${spec.name}' has no webhook url and no connected WebSocket client registered it`,
              );
            }

            return formatCustomToolOutput(result);
          },
          async cancel(_args, api) {
            // A client-executed call parked on its input: the input goes with it.
            const inputId = (api.checkpoint as { inputId?: unknown } | undefined)?.inputId;
            if (typeof inputId === "string" && inputId) cancelClientInput(inputId);
          },
        }) as unknown as ToolRegistration,
      );
    }

    tools.push(
      defineTool({
        name: "run_workflow",
        description:
          "Execute a deterministic replay-cached workflow script with `wf.agent`, `wf.parallel`, `wf.bash`, `wf.commit`, `wf.sleep`, `wf.tool`, `wf.step`.",
        parameters: obj(
          {
            code: str({ description: "JavaScript workflow body" }),
            idempotencyKey: opt(str({ description: "Optional idempotency scope key" })),
          },
          { open: true },
        ),
        async execute(args) {
          if (!host.runWorkflow) {
            throw new Error("Workflow execution is not configured on this agent");
          }
          const res = await host.runWorkflow({
            code: args.code,
            ...(args.idempotencyKey ? { idempotencyKey: args.idempotencyKey } : {}),
          });
          return {
            output: [{ type: "text", text: JSON.stringify(res ?? null) }],
            structuredOutput: JSON.parse(JSON.stringify(res ?? null)),
          };
        },
      }) as unknown as ToolRegistration,
    );

    return defineExtension({
      name: "camelrun-custom-and-web",
      tools,
    });
  }

  private buildCodemodeFsGlobals(): CodemodeGlobal[] {
    return createCodemodeFsGlobals({
      env: this.host.env,
      getConfig: () => this.host.getConfig(),
      ensureAgentRepository: () => this.host.ensureAgentRepository(),
      onFilesChanged: (files) => this.recordFilesChanged(files),
      onRepoCommit: (tenantId, repoId, commit) => this.updateRepoCommit(tenantId, repoId, commit),
    });
  }

  private async ensureExtensionsInstalled(cfg: AgentConfig): Promise<void> {
    const snap = this.registry.snapshot();

    if (!snap.extension("camelrun-provider-request")) {
      this.registry.install(
        createProviderRequestExtension({
          getOutputSchema: () => this.getOrRehydrateActiveTracker()?.outputSchema ?? null,
        }),
      );
    }

    if (!snap.extension("camelrun-output-grader")) {
      this.registry.install(
        createCamelRunOutputGraderExtension({
          getGradingConfig: () => {
            const tracker = this.getOrRehydrateActiveTracker();
            if (!tracker?.outputSchema) return null;
            return {
              schema: tracker.outputSchema,
              maxRetries: normalizeOutputSchemaRetries(tracker.outputSchemaRetries),
            };
          },
          onGraded: (ev) => {
            const runId = this.getOrRehydrateActiveTracker()?.runId;
            if (runId) this.host.recordAndBroadcastEvent(runId, "output_graded", { runId, ...ev });
          },
        }),
      );
    }

    if (!snap.extension("camelrun-outcome-grader")) {
      this.registry.install(
        createCamelRunOutcomeGraderExtension({
          getOutcome: () => {
            const tracker = this.getOrRehydrateActiveTracker();
            const outcome = tracker ? readRunOutcome(this.host.ctx.storage.sql, tracker.runId) : null;
            return tracker && outcome ? { runId: tracker.runId, spec: outcome } : null;
          },
          onEvaluation: (runId: string, evaluation: OutcomeEvaluation) => {
            recordOutcomeEvaluation(this.host.ctx.storage.sql, runId, evaluation);
            this.host.recordAndBroadcastEvent(runId, "outcome_evaluation", { runId, ...evaluation });
          },
          // A grader response is billed to the run like the agent's own responses.
          onResponse: (message, api) => this.trackBillingWork(this.handleBillingUsage(buildBillingUsageEvent(message, api, "response"))),
        }),
      );
    }

    if (!snap.extension("camelrun-billing")) {
      this.registry.install(
        createCamelRunBillingExtension({
          getSpendLimitUsd: () => {
            const limit = this.getOrRehydrateActiveTracker()?.spendLimitUsd;
            return limit === null || limit === undefined ? undefined : limit;
          },
          getSpentUsd: () => {
            const tracker = this.getOrRehydrateActiveTracker();
            if (tracker) this.accrueAgentTime(tracker);
            return tracker ? Number((tracker.usage.costUsd + tracker.delegatedCostUsd).toFixed(8)) : 0;
          },
          onSpendLimitExceeded: (ev) => {
            const tracker = this.getOrRehydrateActiveTracker();
            if (tracker) {
              tracker.spendLimitError = {
                code: "spend_limit_exceeded",
                message: `Run spend limit exceeded ($${ev.spentUsd.toFixed(6)} >= $${ev.spendLimitUsd.toFixed(6)})`,
              };
            }
          },
          abortTask: async (taskId) => {
            const pi = await this.harness.pi();
            await pi.abortTask(taskId as TaskId, BG).catch(() => {});
          },
          standaloneCompactionBilling: async (provider, modelId) => {
            if (this.getOrRehydrateActiveTracker()) return undefined;
            return { isByok: await this.currentModels!.usesTenantKey(provider, modelId) };
          },
          onUsageRecorded: (ev) => this.trackBillingWork(this.handleBillingUsage(ev)),
          // With the history builtin, a summary says the turns it replaced stay searchable, and names some of them.
          compactionHint: (entries) =>
            this.historyEnabled() ? compactionHistoryHint(docsFromEntries(entries, new Map(), null).docs) : undefined,
          onCompactionFailed: (ev) => {
            // Read by idle and manual compaction right after their task; a run's own compactions are never read.
            if (this.failedCompactions.size >= 32) this.failedCompactions.delete(this.failedCompactions.keys().next().value!);
            this.failedCompactions.set(ev.taskId, { reason: ev.reason, message: ev.message });
          },
        }),
      );
    }

    if (!snap.extension("camelrun-human")) {
      this.registry.install(
        createCamelRunHumanExtension({
          requiresApproval: (toolName) => {
            const curCfg = this.host.readConfigOrNull();
            const custom = curCfg?.tools?.find((t) => t.name === toolName);
            // A client-executed tool is answered by the client, which is its own decision: it never asks twice.
            if (custom?.client && !custom.url) return Boolean(custom.requiresApproval);
            return Boolean(custom?.requiresApproval) || approvalListMatches(curCfg?.approvalRequired, toolName);
          },
          onInputRequired: (ev) => this.handleInputRequired(ev),
          onInputCancelled: (inputId) => this.handleInputCancelled(inputId),
          onInputExpired: (inputId) => this.handleInputExpired(inputId),
        }),
      );
    }

    if (!snap.extension("coding")) {
      this.registry.install(
        createCamelRunCodingExtension({
          images: this.host.env.IMAGES,
          readAtCommit: async (rawPath, at) => {
            const curCfg = this.host.getConfig();
            const { lineage } = await this.host.ensureAgentRepository();
            const cfs = new CamelFsClient(this.host.env, curCfg.tenantId);
            const cleanPath = normalizeRepoPath(rawPath);
            const res = await cfs.read(lineage, { at, path: cleanPath });
            return res.content ?? res.base64 ?? "";
          },
        }),
      );
    }

    if (!snap.extension("camelrun-repo")) {
      this.registry.install(
        createCamelRunRepoExtension({
          env: this.host.env,
          tenantId: cfg.tenantId,
          agentId: cfg.id,
          ensureRepo: () => this.host.ensureAgentRepository(),
          getWorkspaceAccess: () => this.host.getConfig().workspace,
          onFilesChanged: (files) => this.recordFilesChanged(files),
          onRepoCommit: (repoId, commit) => this.updateRepoCommit(cfg.tenantId, repoId, commit),
        }),
      );
    }

    if (!snap.extension("camelrun-skills")) {
      this.registry.install(
        createCamelRunSkillsExtension({
          env: this.host.env,
          tenantId: cfg.tenantId,
          getResolvedSkills: () => this.getResolvedSkills(),
        }),
      );
    }

    if (!snap.extension("camelrun-history")) {
      this.registry.install(createCamelRunHistoryExtension({
          promptLine: () => {
            const cfg = this.host.readConfigOrNull();
            return this.historyEnabled() && Boolean(cfg) && !sendsInstructionsVerbatim(cfg!);
          },
          prepare: () => this.prepareHistoryIndex(),
        }));
    }

    if (!snap.extension("camelrun-memory-file")) {
      // After a dream wrote /workspace/MEMORY.md, one constant line says so (prompt-cache stable), when the agent has
      // a tool that can read it.
      this.registry.install(
        defineExtension({
          name: "camelrun-memory-file",
          sections: [
            section(
              "memory_file",
              async () => {
                const builtins = this.host.readConfigOrNull()?.builtins ?? [];
                const canRead = builtins.includes("files") || builtins.includes("bash") || builtins.includes("codemode");
                return canRead && this.memoryFileWritten() ? MEMORY_FILE_PROMPT_LINE : undefined;
              },
              { tag: false },
            ),
          ],
        }),
      );
    }

    if (!snap.extension("camelrun-browser")) {
      this.registry.install(
        createCamelRunBrowserExtension({
          env: this.host.env,
          tenantId: cfg.tenantId,
          agentId: cfg.id,
          ensureRepo: () => this.host.ensureAgentRepository(),
          getWorkspaceAccess: () => this.host.getConfig().workspace,
          onFilesChanged: (files) => this.recordFilesChanged(files),
          onRepoCommit: (repoId, commit) => this.updateRepoCommit(cfg.tenantId, repoId, commit),
          onBrowserUsage: (usage, callId, response) => this.recordBrowserUsage(usage, callId, response),
          getBrowserProvider: () => this.browserProviderFor(this.host.getConfig()),
          sessions: {
            getManager: () => this.browserSessions(),
            getRunId: () => this.toolTracker()?.runId ?? null,
          },
        }),
      );
    }

    if (!snap.extension("camelrun-channel")) {
      this.registry.install(
        createChannelToolExtension({
          env: this.host.env,
          getConfig: () => this.host.getConfig(),
          getRunId: () => this.getOrRehydrateActiveTracker()?.runId ?? "",
          ensureRepo: () => this.host.ensureAgentRepository(),
        }),
      );
    }

    if (!snap.extension("camelrun-delegate")) {
      const sql = this.host.ctx.storage.sql;
      this.registry.install(
        createCamelRunDelegateExtension({
          env: this.host.env,
          getConfig: () => this.host.getConfig(),
          getRunId: () => this.getOrRehydrateActiveTracker()?.runId ?? "",
          onPark: ({ taskId, kind, until }) => {
            const runId = this.getOrRehydrateActiveTracker()?.runId;
            if (runId) this.host.markParked?.(taskId, runId, kind, until);
          },
          onUnpark: (taskId) => this.host.clearParked?.(taskId),
          getRemainingBudgetUsd: (exceptReservation) => {
            const tracker = this.getOrRehydrateActiveTracker();
            if (!tracker) return undefined;
            const limit = tracker.spendLimitUsd;
            if (limit === null || !Number.isFinite(limit) || limit < 0) {
              return undefined;
            }
            const own = exceptReservation ? (tracker.reservedDelegatedCosts[exceptReservation] ?? 0) : 0;
            const committed =
              tracker.usage.costUsd +
              tracker.delegatedCostUsd +
              this.reservedDelegatedCostUsd(tracker) -
              own;
            return Math.max(0, Number((limit - committed).toFixed(8)));
          },
          reserveDelegatedBudgetUsd: (amountUsd, reservationKey) => {
            if (!reservationKey || !Number.isFinite(amountUsd) || amountUsd < 0) return;
            const tracker = this.getOrRehydrateActiveTracker();
            if (!tracker) return;
            if (amountUsd === 0) {
              if (!(reservationKey in tracker.reservedDelegatedCosts)) return;
              delete tracker.reservedDelegatedCosts[reservationKey];
            } else {
              tracker.reservedDelegatedCosts[reservationKey] = Number(amountUsd.toFixed(8));
            }
            this.persistTrackerProgress(tracker);
          },
          releaseDelegatedBudgetUsd: (reservationKey) => {
            if (!reservationKey) return;
            const tracker = this.getOrRehydrateActiveTracker();
            if (!tracker || !(reservationKey in tracker.reservedDelegatedCosts)) return;
            delete tracker.reservedDelegatedCosts[reservationKey];
            this.persistTrackerProgress(tracker);
          },
          recordDelegatedSpendUsd: (costUsd, childRunId, opts) => {
            if (!Number.isFinite(costUsd) || costUsd < 0) return;
            const tracker = this.getOrRehydrateActiveTracker();
            if (!tracker) return;
            const roundedCost = Number(costUsd.toFixed(8));
            let changed = false;
            if (childRunId) {
              const prev = tracker.delegatedRunCosts[childRunId] ?? 0;
              const delta = roundedCost > prev ? Number((roundedCost - prev).toFixed(8)) : 0;
              if (delta > 0) {
                tracker.delegatedRunCosts[childRunId] = roundedCost;
                tracker.delegatedCostUsd = Number((tracker.delegatedCostUsd + delta).toFixed(8));
                changed = true;
              }
              if (opts?.terminal) {
                if (childRunId in tracker.reservedDelegatedCosts) {
                  delete tracker.reservedDelegatedCosts[childRunId];
                  changed = true;
                }
              } else if (delta > 0 && childRunId in tracker.reservedDelegatedCosts) {
                const prevReserved = tracker.reservedDelegatedCosts[childRunId] ?? 0;
                const nextReserved = Number(Math.max(0, prevReserved - delta).toFixed(8));
                if (nextReserved > 0) {
                  tracker.reservedDelegatedCosts[childRunId] = nextReserved;
                } else {
                  delete tracker.reservedDelegatedCosts[childRunId];
                }
                changed = true;
              }
            } else if (roundedCost > 0) {
              tracker.delegatedCostUsd = Number((tracker.delegatedCostUsd + roundedCost).toFixed(8));
              changed = true;
            }
            if (changed) {
              this.persistTrackerProgress(tracker);
            }
          },
          recordChildAgent: (entry) => {
            const isNew = sql.exec(`SELECT 1 FROM children WHERE id = ?1`, entry.id).toArray().length === 0;
            if (isNew) this.raiseCmaThreadCreated(entry.id);
            sql.exec(
              `INSERT INTO children (id, child_agent_id, child_agent_key, parent_run_id, status, result_json)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6)
               ON CONFLICT(id) DO UPDATE SET status = excluded.status, result_json = excluded.result_json`,
              entry.id,
              entry.childAgentId,
              entry.childAgentKey,
              entry.parentRunId,
              entry.status,
              JSON.stringify(entry.result ?? null),
            );
          },
          getChildAgent: (idOrAgentId) => {
            const r = sql
              .exec<{
                id: string;
                child_agent_id: string;
                child_agent_key: string;
                status: string;
                result_json: string | null;
              }>(
                `SELECT * FROM children WHERE id = ?1 OR child_agent_id = ?1 OR child_agent_key = ?1 ORDER BY rowid DESC LIMIT 1`,
                idOrAgentId,
              )
              .toArray()[0];
            return r
              ? {
                  id: r.id,
                  childAgentId: r.child_agent_id,
                  childAgentKey: r.child_agent_key,
                  status: r.status,
                  result: r.result_json ? JSON.parse(r.result_json) : null,
                }
              : null;
          },
        }),
      );
    }

    if (this.host.env.CODEMODE_SANDBOX && !snap.extension("pi.codemode") && !snap.extension("codemode")) {
      this.registry.install(
        createCamelRunCodemodeExtension({
          env: this.host.env,
          instanceName: () => `${this.host.getConfig().id}:root`,
          models: false,
          globals: this.buildCodemodeFsGlobals(),
        }),
      );
    }
    if (this.host.env.CODEMODE_SANDBOX && !snap.extension("camelrun-codemode-attachments")) {
      this.registry.install(
        createCodemodeAttachmentsExtension({ tenantId: cfg.tenantId, bucket: this.host.env.MEDIA_BUCKET, store: sqlAttachmentStore(this.host.ctx.storage.sql) }),
      );
    }

    if (!snap.extension("tool-search")) {
      this.registry.install(createToolSearchExtension());
    }

    // The web tools' descriptions name their domain lists: a change to those reinstalls the extension too.
    const customFp = JSON.stringify([cfg.tools ?? [], cfg.webTools ?? null]);
    if (customFp !== this.installedCustomFingerprint || !snap.extension("camelrun-custom-and-web")) {
      this.registry.install(this.buildCustomAndWebExtension(cfg));
      this.installedCustomFingerprint = customFp;
    }

    // Install placeholder MCP extension without eager network discovery (callers like camel-bots
    // upsert agents before activating signed MCP ACLs). Real MCP discovery happens lazily in
    // `ensureMcpExtensionReady()` right before `executeRun` or `respondToInput`.
    if (!snap.extension("camelrun-mcp")) {
      this.registry.install(defineExtension({ name: "camelrun-mcp", tools: [] }));
    }
    // Hooks run in install order: fit every tool result's images to the model's limits before
    // camelrun-image-storage moves them to R2.
    if (!snap.extension("fit-images")) {
      this.registry.install(createFitImagesExtension(createCloudflareImageProcessor(this.host.env.IMAGES)));
    }
    if (!snap.extension("camelrun-image-storage")) {
      this.registry.install(createCamelRunImageStorageExtension(cfg.tenantId, requireProductionBinding(this.host.env, "MEDIA_BUCKET", this.host.env.MEDIA_BUCKET) ? abuseMeteredBucket(this.host.env, cfg.tenantId, this.host.env.MEDIA_BUCKET!) : undefined));
    }
    // Last, so a facade agent's verbatim system prompt keeps the place pi gives `instructions`: after every other section.
    if (!snap.extension("camelrun-system-prompt")) {
      this.registry.install(systemPromptExtension(() => this.host.readConfigOrNull()));
    }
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

  private async ensureMcpExtensionReady(cfg: AgentConfig): Promise<void> {
    const deferByDefault = true;
    const mcpFp = JSON.stringify({ servers: cfg.mcpServers ?? [], deferByDefault });
    if (mcpFp === this.installedMcpFingerprint) return;
    // Installed MCP tools hold the server, URL, headers and tool lists they were discovered with. When any of those
    // changed, drop them before discovering again: a server that was removed or changed is never called through its
    // earlier tools, and one whose discovery now fails simply has no tools this run (with the run_warning below).
    if (mcpFp !== this.mcpToolsFingerprint) {
      this.registry.install(defineExtension({ name: "camelrun-mcp", tools: [] }));
      this.mcpToolsFingerprint = mcpFp;
      this.installedMcpFingerprint = "";
    }
    if ((cfg.mcpServers ?? []).length > 0) {
      let hadDiscoveryError = false;
      const unreachable: Array<{ name: string; error: string }> = [];
      const mcpExt = await createCamelRunMcpExtension({
        env: this.host.env,
        agent: cfg,
        getRunId: () => this.getOrRehydrateActiveTracker()?.runId ?? "",
        getActor: () => this.getOrRehydrateActiveTracker()?.actor,
        getOrigin: () => {
          const runId = this.getOrRehydrateActiveTracker()?.runId;
          return runId ? this.host.runOrigin?.(runId) : undefined;
        },
        onInputRequired: (ev) => this.handleInputRequired(ev),
        onInputExpired: (inputId) => this.handleInputExpired(inputId),
        // A redirect to another origin drops the server's credentials: visible, never silent.
        onCredentialsDropped: (event) => {
          const runId = this.getOrRehydrateActiveTracker()?.runId ?? null;
          this.host.recordAndBroadcastEvent(runId, "run_warning", {
            ...(runId ? { runId } : {}),
            code: "mcp_redirect_credentials_dropped",
            servers: [event.server],
            message:
              `MCP server '${event.server}' redirected from ${event.fromOrigin} to ${event.toOrigin}; ` +
              `its credentials (${event.headers.join(", ")}) were not sent there. Set the server's URL to the new endpoint.`,
          });
        },
        onDiscoveryError: (name, error) => {
          hadDiscoveryError = true;
          unreachable.push({ name, error: scrubProviderError(error instanceof Error ? error.message : String(error), 200) });
        },
        deferByDefault,
      });
      // An unreachable MCP server is never silent. One the agent marks `deferred: false` (its tools are wanted up front)
      // fails the run at its start; a deferred one (the default: its tools load on demand) is a visible run_warning
      // naming it, and discovery is retried on the next run.
      if (unreachable.length > 0) {
        const servers = new Map((cfg.mcpServers ?? []).map((sv) => [sv.name, sv]));
        const required = unreachable.filter((u) => servers.get(u.name)?.deferred === false);
        const describe = (list: typeof unreachable) => list.map((u) => `'${u.name}' (${u.error})`).join(", ");
        if (required.length > 0) {
          throw new ApiError(502, "mcp_server_unavailable", `MCP server${required.length > 1 ? "s" : ""} unreachable: ${describe(required)}`);
        }
        this.host.recordAndBroadcastEvent(this.activeTracker?.runId ?? null, "run_warning", {
          ...(this.activeTracker?.runId ? { runId: this.activeTracker.runId } : {}),
          code: "mcp_server_unavailable",
          servers: unreachable.map((u) => u.name),
          message: `MCP server${unreachable.length > 1 ? "s" : ""} unreachable, ${unreachable.length > 1 ? "their" : "its"} tools are not available this run: ${describe(unreachable)}`,
        });
      }
      // Another call with a newer server list started while this one was discovering: its tools win.
      if (this.mcpToolsFingerprint !== mcpFp) return;
      // A failed rediscovery of the same server list keeps the tools found before; any change dropped them above.
      const existingToolsCount =
        this.registry.snapshot().extension("camelrun-mcp")?.tools?.length ?? 0;
      if (!hadDiscoveryError || (mcpExt.tools?.length ?? 0) > 0 || existingToolsCount === 0) {
        this.registry.install(mcpExt);
      }
      if (!hadDiscoveryError) {
        this.installedMcpFingerprint = mcpFp;
      }
    } else {
      this.registry.install(defineExtension({ name: "camelrun-mcp", tools: [] }));
      this.installedMcpFingerprint = mcpFp;
    }
  }

  private resolveEnabledTools(cfg: AgentConfig) {
    return filterEnabledToolEntries(this.registry.snapshot().tools(), cfg, {
      hasCodemodeSandbox: Boolean(this.host.env.CODEMODE_SANDBOX),
    });
  }

  async resolveDefaultConfig(cfg: AgentConfig, defaultModel?: string): Promise<AgentConfig> {
    let requested = cfg.model;
    if (requestsDefaultModel(requested)) {
      const hint = typeof defaultModel === "string" ? defaultModel.trim() : "";
      requested = hint || (await getTenantStub(this.host.env, cfg.tenantId).getMe()).defaultModel;
    }
    const model = concreteModelId(requested, this.host.env);
    return model === cfg.model ? cfg : { ...cfg, model };
  }

  async assertRunAdmission(cfg: AgentConfig, keyScope: string | null, hints?: StartRunHints): Promise<void> {
    // Channel deliveries have no prepare RPC. Read their default and admission balance together.
    const profile = requestsDefaultModel(cfg.model) && !hints?.defaultModel && !hints?.prefetchedBilling
      ? await getTenantStub(this.host.env, cfg.tenantId).getProfile() : undefined;
    cfg = await this.resolveDefaultConfig(cfg, hints?.defaultModel ?? profile?.effectiveDefaultModel ?? profile?.defaultModel);
    if (isMockModel(cfg.model)) return;
    const billing = hints?.prefetchedBilling ?? profile ?? await getTenantStub(this.host.env, cfg.tenantId).getProfile();
    try {
      assertPlatformFunds(billing, cfg.model, Boolean(platformCreditReserve(this.host.env, cfg.tenantId)));
    } catch (error) {
      // A scoped or tenant key moves this run onto BYOK billing.
      const provider = await resolveTenantByokProvider(this.host.env, cfg.tenantId, cfg.model, hints?.prefetchedProvider, keyScope);
      if (!provider.isByok) {
        // Refused before any run row exists: this point is the only record of it.
        await reportFundingBlocked(this.host.env, error, { tenantId: cfg.tenantId, model: cfg.model, billing: "platform", surface: "run" });
        throw error;
      }
    }
  }

  private async assertPlatformLlmCredits(cfg: AgentConfig) {
    const resolved = await resolveTenantByokProvider(
      this.host.env,
      cfg.tenantId,
      cfg.model,
      undefined,
      cfg.keyScope ?? null,
    );
    assertPlatformModelPriced(cfg.model, resolved.isByok, this.host.env);
    await assertModelCostResolved(this.host.env, cfg.tenantId, cfg.model, resolved.isByok);
    if (!isMockModel(cfg.model) && resolved.isByok && !platformCreditReserve(this.host.env, cfg.tenantId)) {
      await assertByokInfraFunds(this.host.env, cfg.tenantId);
    }
    if (!isMockModel(cfg.model) && !resolved.isByok && !platformCreditReserve(this.host.env, cfg.tenantId)) {
      const profile = await getTenantStub(this.host.env, cfg.tenantId).getProfile();
      await withFundingReport(this.host.env, { tenantId: cfg.tenantId, model: cfg.model, billing: "platform", surface: "run" },
        () => assertPlatformFunds(profile, cfg.model));
    }
    return resolved;
  }

  private async assertVmComputeCredits(cfg: AgentConfig) {
    cfg = await this.resolveDefaultConfig(cfg);
    const { isByok } = await resolveTenantByokProvider(
      this.host.env,
      cfg.tenantId,
      cfg.model,
      undefined,
      cfg.keyScope ?? null,
    );
    if (platformCreditReserve(this.host.env, cfg.tenantId)) {
      return { isByok, model: cfg.model };
    }
    const tenantStub = getTenantStub(this.host.env, cfg.tenantId);
    const profile = await tenantStub.getProfile();
    const report = { tenantId: cfg.tenantId, model: cfg.model, billing: isByok ? "byok" : "platform", surface: "vm" } as const;
    if (!isByok && !isMockModel(cfg.model)) {
      await withFundingReport(this.host.env, report, () => assertPlatformFunds(profile, cfg.model));
      return { isByok, model: cfg.model };
    }
    if ((profile?.balanceUsd ?? 0) > 0 || isInternalBilling(profile)) {
      return { isByok, model: cfg.model };
    }
    if (isByok) {
      const infra = await tenantStub.getInfraCredit().catch(() => null);
      if ((infra?.remainingUsd ?? 0) > 0) {
        return { isByok, model: cfg.model };
      }
    }
    const error = new ApiError(
      402,
      "insufficient_credits",
      "Tenant balance is exhausted. Top up credits or add infra credit before running VM compute.",
    );
    await reportFundingBlocked(this.host.env, error, report);
    throw error;
  }

  private buildAgentChange(
    cfg: AgentConfig,
    maxTurns?: number,
  ): AgentChange {
    const enabledTools = this.resolveEnabledTools(cfg).map(({ tool }) => tool);

    const modelRef = parsePiModelRef(cfg.model, this.host.env);
    const resolvedModel = this.currentModels?.getModel(modelRef.provider, modelRef.modelId);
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
      this.host.ctx.storage.transactionSync(() => {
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

    const initialChange = this.buildAgentChange(await this.resolveDefaultConfig(curCfg, this.currentModelId), maxTurns);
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
      this.host.ctx.storage.transactionSync(() => {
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

  /** Runs from before billing_model existed can lack their snapshot. Pin the fallback on first recovery. */
  private async pinLegacyModel(tracker: ActiveRunTracker, cfg: AgentConfig, defaultModel?: string) {
    const resolved = await this.resolveDefaultConfig(cfg, defaultModel);
    tracker.billingModel = resolved.model;
    tracker.needsLegacyDefault = false;
    this.host.ctx.storage.sql.exec(
      "UPDATE runs SET billing_model = ?1 WHERE id = ?2 AND (billing_model IS NULL OR billing_model = 'camelrun/default')",
      resolved.model, tracker.runId,
    );
  }

  private async refreshModels(
    cfg: AgentConfig,
    opts?: {
      keyScope?: string | null;
      hints?: StartRunHints;
    },
  ): Promise<void> {
    const tracker = this.getOrRehydrateActiveTracker();
    if (tracker && !opts) {
      if (tracker.needsLegacyDefault) await this.pinLegacyModel(tracker, this.host.getConfig());
      cfg = { ...cfg, model: tracker.billingModel, keyScope: tracker.billingKeyScope };
    } else {
      cfg = await this.resolveDefaultConfig(cfg, opts?.hints?.defaultModel);
    }
    const keyScope = opts?.keyScope !== undefined ? opts.keyScope : (cfg.keyScope ?? null);
    // MONEY: a run keeps the payer it started with (#1441). A tenant-key run needs its key back; a platform-funded run
    // is rebuilt on platform credentials only, so a key the tenant added while it waited (an answer, a recovery) is
    // not used under a platform charge. Every provider lookup answers "no key", aliases (google, openai-responses)
    // included. The next run reads the tenant's keys again.
    const platformPinned = Boolean(tracker && !opts && !tracker.usage.byok);
    if (tracker?.usage.byok && !opts) {
      const resolved = await resolveTenantByokProvider(this.host.env, cfg.tenantId, cfg.model, undefined, keyScope);
      if (!resolved.isByok) throw new ApiError(409, "missing_provider_key", "The original run's BYOK credentials are unavailable");
      opts = { hints: { prefetchedProvider: resolved.prefetchedProvider } };
    }
    const prefetchedCredentials = platformPinned
      ? undefined
      : prefetchedCredentialsFor(this.host.env, cfg.model, keyScope, opts?.hints?.prefetchedProvider);
    this.currentModels = await buildPiModels({
      env: this.host.env,
      tenantId: cfg.tenantId,
      analytics: this.host.env,
      agentId: cfg.id,
      definitionSlug: cfg.definition ?? "",
      getRunId: () => this.activeTracker?.runId,
      getBillingMode: () => this.activeTracker ? (this.activeTracker.usage.byok ? "byok" : "platform") : "",
      keyScope,
      rawModel: cfg.model,
      prefetchedCredentials,
      ...(platformPinned ? { credentialLookup: async () => null } : {}),
      getOutputSchema: () => this.getOrRehydrateActiveTracker()?.outputSchema ?? null,
      blockedImages: this.getBlockedImagesStore(),
      onImagesOmitted: (reasons) => this.warnImagesOmitted(reasons),
    });
    this.currentModelId = cfg.model;
    this.modelsNeedRefresh = false;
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
    const model = this.currentModels?.getModel(modelRef.provider, modelRef.modelId);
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

  private latestRootEntryId(): number {
    const latest = this.host.ctx.storage.sql.exec<{ id: number }>(
      `SELECT id FROM pi_entries WHERE conversation_id = ?1 ORDER BY id DESC LIMIT 1`,
      ROOT_CONVERSATION_ID,
    ).toArray()[0];
    return latest?.id ?? 0;
  }

  private async refreshRunSubmission(tracker: ActiveRunTracker): Promise<void> {
    if (tracker.submissionFinished || tracker.settled) return;
    // Pi indexes the original operation ID and stores the entry where it placed the prompt.
    // An unplaced or absent submission proves nothing about ownership of the transcript.
    const storage = await this.harness.storage();
    const submission = await storage.submissionByRequest(ROOT_CONVERSATION_ID, tracker.runId, BG);
    if (submission?.type !== "input" || tracker.submissionFinished || tracker.settled) return;
    tracker.submissionId = submission.id;
    tracker.submissionFinished = submission.status === "done" || submission.status === "unanswered";
    tracker.answerEntryId = submission.answer ?? null;
    if (tracker.baselineEntryId === null && submission.entry !== undefined) {
      tracker.baselineEntryId = Number(submission.entry) - 1;
      tracker.lastEntryId = tracker.baselineEntryId;
      this.persistTrackerProgress(tracker);
    }
  }

  private observeFollowingRun(tracker: ActiveRunTracker, live: LiveState | undefined): void {
    const run = live?.run;
    if (tracker.submissionFinished && tracker.submissionId !== null && tracker.baselineEntryId !== null &&
        tracker.nextRunEntryId === null && run?.first && run.first > tracker.baselineEntryId &&
        run.inputs.length > 0 && !run.inputs.includes(tracker.submissionId)) {
      tracker.nextRunEntryId = run.first;
    }
  }

  private isBeforeFollowingRun(tracker: ActiveRunTracker, entry: EntryRecord): boolean {
    if (tracker.nextRunEntryId !== null) return entry.id < tracker.nextRunEntryId;
    // A late steer can start and finish in Pi before we observe its live run. The next
    // prompt belongs to that run. Results of a tool-terminating answer can precede it.
    if (tracker.answerEntryId !== null && entry.id > tracker.answerEntryId &&
        CamelRunUserEntry.is(entry) && typeof entry.data.runId === "string" && entry.data.runId !== tracker.runId) {
      tracker.nextRunEntryId = entry.id;
      return false;
    }
    return true;
  }

  private addToolStart(
    tracker: ActiveRunTracker,
    events: RunProgressEvent[],
    data: { callId: string; name: string; parentCallId?: string; args?: unknown },
  ): void {
    if (tracker.openToolCalls.has(data.callId) || tracker.seenToolEnds.has(data.callId)) return;
    tracker.openToolCalls.add(data.callId);
    events.push({ type: "tool_call_start", data });
  }

  private addToolEnd(
    tracker: ActiveRunTracker,
    events: RunProgressEvent[],
    data: {
      callId: string;
      name: string;
      ok: boolean;
      parentCallId?: string;
      isError?: boolean;
      error?: unknown;
    },
  ): void {
    if (tracker.seenToolEnds.has(data.callId)) return;
    tracker.seenToolEnds.add(data.callId);
    tracker.openToolCalls.delete(data.callId);
    tracker.toolCalls.push({ id: data.callId, name: data.name, ok: data.ok });
    events.push({ type: "tool_call_end", data });
  }

  /**
   * `thinking_start` (ephemeral, `{ contentIndex }`): the first time a thinking block shows in a generation attempt's
   * live partial (pi's normalized `thinking_start`/`thinking_delta` stream, committed every `partialIntervalMs`). It
   * carries no thinking text. The Managed Agents facade turns it into `event_start` for `agent.thinking`. Sent before
   * the partial's text deltas, so it never follows the answer it precedes; nothing is stored.
   */
  private signalThinking(tracker: ActiveRunTracker, taskId: number, attempt: number, message: AssistantMessage): void {
    const content = Array.isArray(message?.content) ? message.content : [];
    content.forEach((block, contentIndex) => {
      if (block?.type !== "thinking") return;
      const key = `${taskId}:${attempt}:${contentIndex}`;
      const seen = (tracker.thinkingSignaled ??= new Set<string>());
      if (seen.has(key)) return;
      seen.add(key);
      if (seen.size > 256) seen.delete(seen.values().next().value as string);
      this.host.broadcastEphemeralEvent(tracker.runId, "thinking_start", { contentIndex });
    });
  }

  private broadcastRunProgress(tracker: ActiveRunTracker, events: RunProgressEvent[]): void {
    for (const { type, data } of events) {
      this.host.broadcastEphemeralEvent(tracker.runId, type, data);
    }
  }

  private startGenerationAttempt(tracker: ActiveRunTracker, taskId: number, attempt: number): void {
    if (taskId === tracker.generationTaskId && attempt === tracker.generationAttempt) return;
    if (taskId !== tracker.generationTaskId) tracker.generationTextStart = tracker.accumulatedText.length;
    tracker.generationTaskId = taskId;
    tracker.generationAttempt = attempt;
    tracker.attemptTextStart = tracker.accumulatedText.length;
    tracker.partialTextLen = 0;
  }

  private appendGenerationText(
    tracker: ActiveRunTracker,
    text: string,
    events: RunProgressEvent[],
    committed: boolean,
  ): void {
    const earlier = tracker.accumulatedText.slice(tracker.generationTextStart, tracker.attemptTextStart);
    let published = tracker.partialTextLen;
    if (committed && published > 0) {
      // A retry may have committed without a live frame. Verify the prefix instead of
      // assuming that this assistant entry came from the last observed attempt.
      const suffix = tracker.accumulatedText.slice(tracker.attemptTextStart);
      const prefix = earlier.slice(0, Math.max(0, published - suffix.length));
      published = commonPrefixLength(text, prefix + suffix);
    }
    const delta = text.slice(Math.max(published, commonPrefixLength(text, earlier)));
    tracker.partialTextLen = Math.max(tracker.partialTextLen, text.length);
    if (delta) {
      tracker.accumulatedText += delta;
      events.push({ type: "text_delta", data: { delta } });
    }
  }

  private processCommittedEntry(tracker: ActiveRunTracker, entry: EntryRecord): void {
    const entryNum = Number(entry.id);
    if (tracker.lastEntryId === null || entryNum <= tracker.lastEntryId || tracker.settled) return;
    tracker.lastEntryId = entryNum;
    const events: RunProgressEvent[] = [];

    if (AssistantEntry.is(entry)) {
      tracker.lastMessageEntryId = entryNum;
      const msg = entry.model?.[0];
      if (msg?.role === "assistant") {
        const taskId = Number(entry.byTaskId ?? entry.id);
        if (taskId !== tracker.generationTaskId) this.startGenerationAttempt(tracker, taskId, -1);
        this.appendGenerationText(tracker, extractAssistantText(msg), events, true);
        // Pi can persist the interrupted attempt as an aborted assistant entry and then
        // retry in the same task. Its streamed prefix still belongs to this generation.
        if (msg.stopReason !== "aborted" && msg.stopReason !== "error") {
          tracker.generationTaskId = null;
        }
        for (const tc of extractAssistantToolCalls(msg)) {
          this.addToolStart(tracker, events, { callId: tc.id, name: tc.name, args: tc.arguments ?? {} });
        }
      }
    } else if (ToolResultEntry.is(entry)) {
      tracker.lastMessageEntryId = entryNum;
      const msg = entry.model?.[0];
      if (msg?.role === "toolResult") {
        this.addToolEnd(tracker, events, {
          callId: msg.toolCallId,
          name: msg.toolName,
          ok: !msg.isError,
          ...(msg.isError ? { isError: true } : {}),
        });
      }
    } else if (CamelRunUserEntry.is(entry) && entry.data.runId === tracker.runId) {
      tracker.lastMessageEntryId = entryNum;
    }

    // Pi persists transcript entries before publishing them. Save our delivery cursor
    // and the progress it represents before exposing any events.
    const persisted = this.host.ctx.storage.transactionSync(() => {
      if (!this.persistStreamProgress(tracker, events)) return false;
      if (CompactionEntry.is(entry)) {
        this.host.recordAndBroadcastEvent(null, "context_compacted", {
          upToSeq: entry.head !== undefined ? Number(entry.head) : entryNum,
          reason: (entry.data as { reason?: string } | undefined)?.reason ?? "auto",
        });
      }
      if (tracker.lastMessageEntryId === entryNum && tracker.lastRepoCommit) {
        this.recordEntryMeta(entryNum, tracker.runId, undefined, tracker.lastRepoCommit);
      }
      return true;
    });
    if (persisted && !tracker.aborted) this.broadcastRunProgress(tracker, events);
  }

  private async syncRunEntriesFromPi(tracker: ActiveRunTracker, through?: EntryId): Promise<void> {
    if (tracker.nextRunEntryId !== null) {
      through = Math.min(through ?? Number.MAX_SAFE_INTEGER, tracker.nextRunEntryId - 1) as EntryId;
    }
    if (tracker.lastEntryId === null || (through !== undefined && through <= tracker.lastEntryId)) return;
    const minEntryId = (tracker.lastEntryId + 1) as EntryId;
    const conv = await this.getRootConversation();
    if (!conv) return;
    let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
    do {
      const page = await conv.entries(
        { order: "ascending", minEntryId, maxEntryId: through },
        RUN_ENTRY_PAGE_SIZE,
        cursor,
        BG,
      );
      for (const entry of page.items) {
        if (!this.isBeforeFollowingRun(tracker, entry)) return;
        this.processCommittedEntry(tracker, entry);
      }
      cursor = page.next;
    } while (cursor && !tracker.settled);
  }

  private processLiveProgress(tracker: ActiveRunTracker, live: LiveState | undefined): void {
    if (tracker.submissionId === null || !live?.run?.inputs.includes(tracker.submissionId)) return;
    const events: RunProgressEvent[] = [];

    if (live.generation?.message) {
      const taskId = Number(live.run.taskId);
      const { attempt, message } = live.generation;
      this.startGenerationAttempt(tracker, taskId, attempt);
      this.signalThinking(tracker, taskId, attempt, message as unknown as AssistantMessage);
      this.appendGenerationText(tracker, extractAssistantText(message as unknown as AssistantMessage), events, false);
    }

    for (const slot of live.tools ?? []) {
      this.addToolStart(tracker, events, { callId: slot.callId, name: slot.name });
      if (slot.status === "done") {
        const ok = !slot.diagnostics?.some((d) => d.severity === "error");
        this.addToolEnd(tracker, events, { callId: slot.callId, name: slot.name, ok });
      }
    }
    for (const nested of live.nestedTools ?? []) {
      const call = { callId: nested.callId, name: nested.name, parentCallId: nested.parentCallId };
      this.addToolStart(tracker, events, { ...call, args: nested.arguments ?? {} });
      if (nested.status === "done") {
        this.addToolEnd(tracker, events, {
          ...call,
          ok: !nested.summary?.isError,
          ...(nested.summary?.error ? { error: nested.summary.error } : {}),
        });
      }
    }

    // Pi can publish live documents before persisting them. Claim only new output from
    // this generation attempt so its next publication can resume without re-emitting it.
    if (events.length > 0 && this.persistStreamProgress(tracker, events)) {
      this.broadcastRunProgress(tracker, events);
    }
  }

  private async startWatchForTracker(tracker: ActiveRunTracker): Promise<void> {
    if (tracker.watchHandle || tracker.watchStarting || tracker.settling || tracker.settled || tracker.aborted) return;
    tracker.watchStarting = true;
    try {
      await tracker.watchProcessing?.catch(() => {});
      await this.refreshRunSubmission(tracker);
      if (tracker.lastEntryId === null || tracker.settling || tracker.settled || tracker.aborted) return;
      const watch = await this.harness.watch({
        from: (tracker.lastEntryId + 1) as EntryId,
        min: 1,
        max: RUN_ENTRY_PAGE_SIZE,
      });
      if (tracker.settling || tracker.settled || tracker.aborted) {
        await watch.stop();
        return;
      }
      tracker.watchHandle = watch;
      void watch.closed.then(() => {
        if (tracker.watchHandle === watch) tracker.watchHandle = null;
      });
      const processView = async (view: typeof watch.value) => {
        const canProcess = () => tracker.watchHandle === watch &&
          !tracker.settled && !tracker.pausedForInput && !tracker.aborted;
        if (!canProcess()) return;
        const live = view.docs["pi.live"] as LiveState | undefined;
        if (tracker.submissionId === null || !live?.run?.inputs.includes(tracker.submissionId)) {
          await this.refreshRunSubmission(tracker);
          if (!canProcess()) return;
          this.observeFollowingRun(tracker, live);
        }
        // A slow subscriber can fall behind the watch's bounded window.
        if (view.before !== undefined) await this.syncRunEntriesFromPi(tracker, view.before);
        if (!canProcess()) return;
        for (const entry of view.entries) {
          if (!this.isBeforeFollowingRun(tracker, entry)) break;
          this.processCommittedEntry(tracker, entry);
        }
        this.processLiveProgress(tracker, live);
      };

      const consume = async (view: typeof watch.value) => {
        const processing = processView(view);
        tracker.watchProcessing = processing;
        try {
          await processing;
        } finally {
          if (tracker.watchProcessing === processing) tracker.watchProcessing = null;
        }
      };
      try {
        await consume(watch.value);
      } catch (error) {
        await watch.stop();
        throw error;
      }
      if (tracker.watchHandle === watch) {
        watch.start(async (call) => {
          if (call.kind === "value") await consume(call.value);
        });
      }
    } finally {
      tracker.watchStarting = false;
    }
  }

  private countRunModelResponses(tracker: ActiveRunTracker): number | undefined {
    // V2-OPS-3: settlement is once per run; the chart counts each provider response.
    // The committed transcript survives retries and isolate restarts. A missing legacy
    // boundary cannot safely be replaced by the whole conversation's response count.
    if (tracker.baselineEntryId === null || tracker.lastEntryId === null) return undefined;
    const until = Math.min(tracker.lastEntryId, (tracker.nextRunEntryId ?? Number.MAX_SAFE_INTEGER) - 1);
    const row = this.host.ctx.storage.sql.exec<{ responses: number }>(
      `SELECT COUNT(*) AS responses FROM pi_entries
       WHERE conversation_id = ?1 AND id > ?2 AND id <= ?3
         AND json_extract(record, '$.kind') = 'pi.assistant'
         AND (
           COALESCE(json_extract(record, '$.model[0].stopReason'), 'stop') NOT IN ('aborted', 'error')
           OR COALESCE(json_extract(record, '$.model[0].usage.totalTokens'), 0) > 0
         )`,
      ROOT_CONVERSATION_ID, tracker.baselineEntryId, until,
    ).one();
    return Number(row.responses);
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
        await this.refreshRunSubmission(tracker);
        warnIfBoundaryMissing();
        if (tracker.baselineEntryId !== null && (result.status === "done" || result.reason !== "not_found")) {
          // A persisted baseline can exist even if the isolate stopped before Pi accepted the prompt.
          const pi = await this.harness.pi();
          this.observeFollowingRun(tracker, await pi.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BG));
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
        // The history builtin's index follows each run (a tool call catches up whatever this misses).
        if (!this.host.isDestroying() && this.historyEnabled()) {
          this.host.ctx.waitUntil(this.indexHistory(10_000).catch((err: unknown) => {
            console.warn("history index catch-up failed", err instanceof Error ? err.message : String(err));
          }));
        }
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
    this.host.ctx.storage.transactionSync(() => {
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
      const responseCount = this.countRunModelResponses(tracker);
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
      this.host.ctx.storage.transactionSync(() => {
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
        const providerObj = this.currentModels?.getProvider(ref.provider);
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

      const baselineEntryId = this.latestRootEntryId();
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
      const started = this.host.ctx.storage.transactionSync(() => {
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
  /** Managed Agents `session.thread_created` when a facade session's coordinator starts a child thread. */
  private raiseCmaThreadCreated(handleId: string): void {
    const cfg = this.host.readConfigOrNull();
    const sessionId = cmaSessionIdOfKey(cfg?.key);
    if (!cfg || !sessionId) return;
    this.host.ctx.waitUntil(emitCmaWebhooks(this.host.env, cfg.tenantId, [
      { type: "session.thread_created", id: sessionId, extra: { session_thread_id: cmaThreadIdOfHandle(handleId) } },
    ]));
  }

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
      tracker = this.rehydrateTracker(runRow);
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
    tracker.agentSegStartedAt = this.runHasParkedWaits(runId) ? null : Date.now();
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
        const updated = this.host.ctx.storage.transactionSync(() => {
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

  async getIdleCompactionState(
    _cfg?: AgentConfig,
  ): Promise<{ latestSeq: number; latestAt: number; activeTokens: number } | null> {
    if (!this.rootReady && !this.hasPiRootConversation()) return null;
    await this.ensureStarted();
    const conv = await this.getRootConversation();
    if (!conv) return null;

    const latest = await this.getLatestMessageMeta();
    if (!latest) return null;

    // Exact pi-durable estimateContext() logic: measured assistant usage after view.head +
    // estimateMessageTokens() for any messages after it.
    const view = await conv.context(BG);
    let measured: AssistantMessage | undefined;
    const after = view.head?.id ?? Number.NEGATIVE_INFINITY;
    for (let index = view.entries.length - 1; index >= 0 && measured === undefined; index--) {
      const entry = view.entries[index]!;
      if (entry.id <= after) continue;
      const contrib = view.contributions[index] ?? [];
      for (let j = contrib.length - 1; j >= 0; j--) {
        const msg = contrib[j]!;
        if (msg.role === "assistant" && calculateContextTokens(msg.usage) > 0) {
          measured = msg;
          break;
        }
      }
    }
    const from = measured === undefined ? 0 : view.messages.lastIndexOf(measured) + 1;
    let activeTokens = measured === undefined ? 0 : calculateContextTokens(measured.usage);
    for (const msg of view.messages.slice(from)) {
      activeTokens += estimateMessageTokens(msg);
    }

    return {
      latestSeq: latest.seq,
      latestAt: latest.createdAt,
      activeTokens,
    };
  }

  async runIdleCompaction(cfg: AgentConfig, latestAt: number): Promise<boolean> {
    const idleCfg = cfg.compactOnIdle;
    if (!idleCfg?.enabled) return false;
    cfg = await this.resolveDefaultConfig(cfg, this.getOrRehydrateActiveTracker()?.billingModel);

    await this.ensureStarted();
    await this.refreshModels(cfg);
    await this.ensureRoot(cfg);
    // Idle compaction only summarizes existing conversation history via the LLM and never invokes MCP tools
    // (matching `compactHistory()`), so MCP discovery stays lazy on run/input/tool calls and unreachable or
    // revoked MCP servers cannot break idle compaction.

    const conv = await this.getRootConversation();
    if (!conv) return false;

    await this.syncConversationConfig(conv, cfg, this.activeRunMaxTurns());

    const view = await conv.context(BG);
    const start = view.head === undefined ? 0 : 1;
    const activeEntries = view.entries.slice(start);
    const activeContributions = view.contributions.slice(start);

    let estimatedActiveTokens = 0;
    let firstNonSystemEntryTokens: number | null = null;
    const contentEntries: EntryRecord[] = [];
    for (let i = 0; i < activeEntries.length; i++) {
      const entry = activeEntries[i]!;
      const msgs = activeContributions[i] ?? [];
      let entryTokens = 0;
      for (const m of msgs) {
        if (m.role !== "system") {
          entryTokens += estimateMessageTokens(m);
        }
      }
      estimatedActiveTokens += entryTokens;
      if (entryTokens > 0 && firstNonSystemEntryTokens === null) {
        firstNonSystemEntryTokens = entryTokens;
      }
      if (isUserContentEntry(entry) || AssistantEntry.is(entry) || ToolResultEntry.is(entry)) {
        contentEntries.push(entry);
      }
    }
    if (contentEntries.length === 0) return false;

    const keepRecentTokens =
      idleCfg.keepRecentTokens ?? DEFAULT_COMPACT_ON_IDLE_KEEP_RECENT_TOKENS;
    const tailTokensAfterOldest =
      firstNonSystemEntryTokens !== null
        ? estimatedActiveTokens - firstNonSystemEntryTokens
        : 0;
    if (tailTokensAfterOldest <= 0) return false;

    await this.assertPlatformLlmCredits(cfg);

    const effectiveKeepRecentTokens = Math.min(keepRecentTokens, tailTokensAfterOldest);
    const pi = await this.harness.pi();
    const prevHeadId = view.head ? Number(view.head.id) : 0;

    await conv.configure(
      { compaction: { enabled: true, keepRecentTokens: effectiveKeepRecentTokens } },
      BG,
    );
    try {
      const taskId = await conv.compact(undefined, BG);
      const settled = await pi.waitForTask(taskId, BG);
      // A failed summary is an error for the maintenance backoff (retried, then skipped), not a no-op (#1440).
      const failure = this.compactionFailure(Number(taskId), settled.state);
      if (failure) throw new Error(`Idle compaction failed (${failure.reason}): ${failure.message}`);
      if (settled.state.status === "terminal" && settled.state.outcome.status === "completed") {
        const result = settled.state.outcome.result as
          | { entryId?: EntryId; submissionId?: SubmissionId }
          | undefined;
        if (result?.submissionId !== undefined) {
          const sub = await pi.submission(result.submissionId, BG);
          await sub?.wait(BG);
        }
        if (result?.entryId !== undefined || result?.submissionId !== undefined) {
          let compEntry: EntryRecord | undefined;
          let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
          for (;;) {
            const page = await conv.entries({ order: "descending" }, 16, cursor, BG);
            compEntry =
              result?.entryId !== undefined
                ? page.items.find((e) => Number(e.id) === Number(result.entryId))
                : page.items.find((e) => CompactionEntry.is(e));
            if (compEntry || !page.next) break;
            cursor = page.next;
          }
          if (compEntry && Number(compEntry.id) > prevHeadId) {
            const headId = Number(compEntry.head ?? compEntry.id);
            const compactedCount = contentEntries.filter((e) => Number(e.id) < headId).length;
            if (compactedCount > 0) {
              this.host.recordAndBroadcastEvent(null, "context_compacted", {
                upToSeq: headId,
                compactedCount,
                reason: "idle",
                idleSeconds: Math.max(0, Math.round((Date.now() - latestAt) / 1000)),
              });
              return true;
            }
          }
        }
      }
      return false;
    } finally {
      await conv.configure({ compaction: null }, BG).catch(() => {});
    }
  }

  /**
   * Why compaction task `taskId` produced no summary: pi's own failure (a failed, faulted, aborted or orphaned task), or
   * the bounded summary's (it declined, `onCompactionFailed`). `undefined` for a summary or a genuine no-op.
   */
  private compactionFailure(
    taskId: number,
    state: { status: string; outcome?: { status: string; error?: { message?: string; detail?: unknown }; reason?: string } },
  ): { reason: string; message: string } | undefined {
    const declined = this.failedCompactions.get(taskId);
    this.failedCompactions.delete(taskId);
    if (declined) return declined;
    if (state.status !== "terminal" || !state.outcome || state.outcome.status === "completed") return undefined;
    const detail = state.outcome.error?.detail as { reason?: unknown } | undefined;
    const reason = typeof detail?.reason === "string" ? detail.reason : state.outcome.status;
    return { reason, message: state.outcome.error?.message ?? state.outcome.reason ?? state.outcome.status };
  }

  async compactHistory(body?: {
    summary?: string;
    keepLast?: number;
  }): Promise<{ summary: string; upToSeq: number; compactedCount: number }> {
    const cfg = await this.resolveDefaultConfig(this.host.getConfig(), this.getOrRehydrateActiveTracker()?.billingModel);
    await this.refreshModels(cfg);
    await this.ensureRoot(cfg);

    const pi = await this.harness.pi();
    const conv = await this.getRootConversation();
    if (!conv) {
      return { summary: "", upToSeq: 0, compactedCount: 0 };
    }

    const activeEntries = await this.harness.messages();
    const contentEntries = activeEntries.filter(
      (e) => isUserContentEntry(e) || AssistantEntry.is(e) || ToolResultEntry.is(e),
    );
    const keepLast = Math.max(0, Math.trunc(body?.keepLast ?? 0));

    if (body?.summary?.trim()) {
      const summary = body.summary.trim();
      let safeCutIdx = Math.max(0, contentEntries.length - keepLast);
      while (safeCutIdx > 0 && ToolResultEntry.is(contentEntries[safeCutIdx]!)) {
        safeCutIdx--;
      }
      const firstKept = contentEntries[safeCutIdx];
      const compactedCount = safeCutIdx;
      const upToSeq =
        safeCutIdx > 0
          ? Number(contentEntries[safeCutIdx - 1]!.id)
          : Number(contentEntries.at(-1)?.id ?? 0);

      const sub = await conv.submit(
        {
          type: "write",
          entry: {
            kind: CompactionEntry.kind,
            head: firstKept ? firstKept.id : "self",
            model: [
              {
                role: "user",
                content: wrapCompactionSummary(summary),
                timestamp: Date.now(),
              },
            ],
            data: { reason: "manual" },
          },
        },
        BG,
      );
      await sub.wait(BG);

      this.host.recordAndBroadcastEvent(null, "context_compacted", {
        upToSeq,
        compactedCount,
      });
      return { summary, upToSeq, compactedCount };
    }

    if (contentEntries.length === 0) {
      return { summary: "", upToSeq: 0, compactedCount: 0 };
    }

    if (this.activeRunRow()) {
      throw new ApiError(
        409,
        "agent_busy",
        "Cannot run automatic compaction while an agent run is active; wait for the run to finish or provide a summary",
      );
    }

    await this.syncConversationConfig(conv, cfg, this.activeRunMaxTurns());
    await this.assertPlatformLlmCredits(cfg);

    // Run native pi-durable CompactionTask, computing keepRecentTokens from `keepLast`
    let keepRecentTokens = 0;
    if (keepLast > 0) {
      let cutIdx = Math.max(0, contentEntries.length - keepLast);
      while (cutIdx > 0 && ToolResultEntry.is(contentEntries[cutIdx]!)) {
        cutIdx--;
      }
      keepRecentTokens = contentEntries
        .slice(cutIdx)
        .reduce(
          (sum, e) => sum + (e.model ?? []).reduce((s, m) => s + estimateMessageTokens(m), 0),
          0,
        );
    }
    await conv.configure({ compaction: { enabled: true, keepRecentTokens } }, BG);

    try {
      const taskId = await conv.compact(undefined, BG);
      const settled = await pi.waitForTask(taskId, BG);
      const failure = this.compactionFailure(Number(taskId), settled.state);
      if (failure) {
        // The reason only: a provider's error text stays in the logs.
        console.warn("Manual compaction failed", { agentId: cfg.id, reason: failure.reason, error: failure.message });
        throw new ApiError(
          502,
          "compaction_failed",
          `Compaction failed: the model did not produce a summary (${failure.reason}); nothing was compacted`,
        );
      }
      if (settled.state.status === "terminal" && settled.state.outcome.status === "completed") {
        const result = settled.state.outcome.result as
          | { entryId?: EntryId; submissionId?: SubmissionId }
          | undefined;
        if (result?.submissionId !== undefined) {
          const sub = await pi.submission(result.submissionId, BG);
          await sub?.wait(BG);
        }
        if (result?.entryId !== undefined || result?.submissionId !== undefined) {
          let compEntry: EntryRecord | undefined;
          let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
          for (;;) {
            const page = await conv.entries({ order: "descending" }, 16, cursor, BG);
            compEntry =
              result?.entryId !== undefined
                ? page.items.find((e) => Number(e.id) === Number(result.entryId))
                : page.items.find((e) => CompactionEntry.is(e));
            if (compEntry || !page.next) break;
            cursor = page.next;
          }
          if (compEntry) {
            const msg = compEntry.model?.[0];
            const rawText =
              msg && msg.role === "user"
                ? typeof msg.content === "string"
                  ? msg.content
                  : msg.content
                      .filter((c): c is TextContent => c.type === "text")
                      .map((c) => c.text)
                      .join("\n")
                : "";
            const summary = unwrapCompactionSummary(rawText);
            const headId = Number(compEntry.head ?? compEntry.id);
            const compactedCount = contentEntries.filter((e) => Number(e.id) < headId).length;
            const upToSeq = headId;
            this.host.recordAndBroadcastEvent(null, "context_compacted", {
              upToSeq,
              compactedCount,
            });
            return { summary, upToSeq, compactedCount };
          }
        }
      }
      return { summary: "", upToSeq: 0, compactedCount: 0 };
    } finally {
      await conv.configure({ compaction: null }, BG).catch(() => {});
    }
  }

  async resetContext(body?: {
    summary?: string;
    keepLast?: number;
  }): Promise<{ ok: true; upToSeq: number; summary: string }> {
    const cfg = this.host.getConfig();
    await this.ensureRoot(cfg);

    const summary = body?.summary?.trim() ?? "";
    const conv = await this.getRootConversation();
    const tailPage = conv ? await conv.entries({ order: "descending" }, 1, undefined, BG) : null;
    const upToSeq = Number(tailPage?.items[0]?.id ?? 0);

    await this.harness.reset(summary || undefined);
    this.host.recordAndBroadcastEvent(null, "context_reset", { upToSeq });
    return { ok: true, upToSeq, summary };
  }

  private hasPiRootConversation(): boolean {
    const hasTable = this.host.ctx.storage.sql
      .exec<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_conversations' LIMIT 1`,
      )
      .toArray();
    if (hasTable.length === 0) return false;
    const rows = this.host.ctx.storage.sql
      .exec<{ id: number }>(`SELECT id FROM pi_conversations WHERE id = 1 LIMIT 1`)
      .toArray();
    return rows.length > 0;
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
    try {
      this.host.ctx.storage.sql.exec(
        `INSERT INTO pi_entry_meta (entry_id, run_id, meta_json, repo_commit)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(entry_id) DO UPDATE SET
           run_id = COALESCE(pi_entry_meta.run_id, excluded.run_id),
           meta_json = COALESCE(excluded.meta_json, pi_entry_meta.meta_json),
           repo_commit = COALESCE(excluded.repo_commit, pi_entry_meta.repo_commit)`,
        entryId,
        runId,
        meta ? JSON.stringify(meta) : null,
        repoCommit ?? null,
      );
    } catch {
      // Table may not exist in minimal unit harnesses
    }
  }

  async getHistory(opts?: {
    after?: number;
    before?: number;
    limit?: number;
    /** Adds assistant model usage and stop reason (see `readPiHistoryPage`). */
    usage?: boolean;
  }): Promise<MappedHistoryResult | null> {
    if (!this.rootReady && !this.hasPiRootConversation()) {
      return null;
    }
    const sql = this.host.ctx.storage.sql;
    if (!this.historyIndexesReady) {
      ensurePiHistoryIndexes(sql);
      this.historyIndexesReady = true;
    }
    return readPiHistoryPage(sql, opts);
  }

  async getMessageCount(): Promise<number | null> {
    if (!this.rootReady && !this.hasPiRootConversation()) {
      return null;
    }
    try {
      const row = this.host.ctx.storage.sql
        .exec<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM pi_entries
           WHERE conversation_id = 1
             AND json_extract(record, '$.kind') IN ('pi.user', 'camelrun.user', 'pi.assistant', 'pi.tool-result')`,
        )
        .toArray()[0];
      if (row) return Number(row.cnt ?? 0);
    } catch {
      // Fallback to paginated count below if schema differs in a test harness
    }
    await this.ensureStarted();
    const conv = await this.getRootConversation();
    if (!conv) return 0;
    let count = 0;
    let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
    for (;;) {
      const page = await conv.entries({ order: "ascending" }, 256, cursor, BG);
      for (const e of page.items) {
        if (isUserContentEntry(e) || AssistantEntry.is(e) || ToolResultEntry.is(e)) count++;
      }
      if (!page.next) break;
      cursor = page.next;
    }
    return count;
  }

  /**
   * Decides what a fork copies, without holding the history in memory: one ascending pass over
   * `conv.entries()` pages that keeps only the current anchor, plus three indexed lookups on
   * pi_entry_meta. The copy itself streams through `exportForkPages`.
   */
  async planFork(atSeq?: number, activeRunId?: string | null): Promise<ForkPlan> {
    await this.ensureRoot();
    if (atSeq !== undefined && (!Number.isInteger(atSeq) || atSeq < 0)) {
      throw new ApiError(404, "fork_point_invalid", `Fork target '${atSeq}' not found in agent history`);
    }
    if (activeRunId && atSeq === undefined) {
      throw new ApiError(409, "fork_point_running", "Cannot fork a turn that is still running");
    }
    const isContent = (e: EntryRecord) =>
      isUserContentEntry(e) || AssistantEntry.is(e) || ToolResultEntry.is(e);
    const conv = await this.getRootConversation();
    if (!conv) {
      if (atSeq !== undefined) {
        throw new ApiError(404, "fork_point_invalid", `Fork target '${atSeq}' not found in agent history`);
      }
      return { targetSeq: 0, lastEntryId: null, repoCommit: null };
    }

    // The anchor is the newest non-tool-result entry at or before the target: when the target is an
    // assistant tool call, the tool results that answer it are kept so the fork never ends on an
    // unanswered call.
    let anchorCallIds: Set<string> | null = null;
    let lastId: number | null = null;
    let targetSeq: number | null = null;
    let lastEntryId: number | null = null;
    let activeRunStartSeq: number | null = null;
    let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
    scan: for (;;) {
      const page = await conv.entries({ order: "ascending" }, 128, cursor, BG);
      for (const e of page.items) {
        const id = Number(e.id);
        lastId = id;
        if (targetSeq === null) {
          if (!ToolResultEntry.is(e)) anchorCallIds = AssistantEntry.is(e) ? assistantToolCallIds(e) : null;
          if (activeRunId && activeRunStartSeq === null && CamelRunUserEntry.is(e)) {
            const runId = (e.data as { runId?: unknown } | undefined)?.runId;
            if (runId === activeRunId) activeRunStartSeq = id;
          }
          if (atSeq !== undefined && id === atSeq) {
            if (!isContent(e)) {
              throw new ApiError(404, "fork_point_invalid", `Fork target '${atSeq}' not found in agent history`);
            }
            targetSeq = id;
            lastEntryId = id;
            if (!anchorCallIds?.size) break scan;
          }
        } else {
          // Extend over the tool results that answer the anchor's calls; stop at anything else.
          const tr = ToolResultEntry.is(e) ? e.model?.[0] : undefined;
          if (tr && tr.role === "toolResult" && anchorCallIds!.has(tr.toolCallId)) {
            targetSeq = id;
            lastEntryId = id;
          } else {
            break scan;
          }
        }
      }
      if (!page.next) break;
      cursor = page.next;
    }
    if (atSeq !== undefined && targetSeq === null) {
      throw new ApiError(404, "fork_point_invalid", `Fork target '${atSeq}' not found in agent history`);
    }
    if (targetSeq === null) {
      targetSeq = lastId ?? 0;
      lastEntryId = lastId;
    }

    if (activeRunId) {
      const metaStart = this.host.ctx.storage.sql
        .exec<{ id: number | null }>(`SELECT MIN(entry_id) AS id FROM pi_entry_meta WHERE run_id = ?1`, activeRunId)
        .toArray()[0]?.id;
      if (metaStart !== null && metaStart !== undefined) {
        activeRunStartSeq = activeRunStartSeq === null ? Number(metaStart) : Math.min(activeRunStartSeq, Number(metaStart));
      }
      if (activeRunStartSeq !== null && targetSeq >= activeRunStartSeq) {
        throw new ApiError(409, "fork_point_running", "Cannot fork a turn that is still running");
      }
    }

    const repoCommit =
      lastEntryId === null
        ? null
        : (this.host.ctx.storage.sql
            .exec<{ repo_commit: string }>(
              `SELECT repo_commit FROM pi_entry_meta
               WHERE entry_id <= ?1 AND repo_commit IS NOT NULL ORDER BY entry_id DESC LIMIT 1`,
              lastEntryId,
            )
            .toArray()[0]?.repo_commit ?? null);
    return { targetSeq, lastEntryId, repoCommit };
  }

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

  private loadEntryMetaFor(entryIds: number[]): ForkEntryMeta[] {
    if (entryIds.length === 0) return [];
    try {
      return this.host.ctx.storage.sql
        .exec<{ entry_id: number; run_id: string | null; meta_json: string | null; repo_commit: string | null }>(
          `SELECT entry_id, run_id, meta_json, repo_commit FROM pi_entry_meta
           WHERE entry_id IN (SELECT value FROM json_each(?1)) ORDER BY entry_id ASC`,
          JSON.stringify(entryIds),
        )
        .toArray()
        .map((r) => ({
          entryId: Number(r.entry_id),
          runId: r.run_id,
          ...(r.meta_json ? { meta: JSON.parse(r.meta_json) as Record<string, unknown> } : {}),
          ...(r.repo_commit ? { repoCommit: r.repo_commit } : {}),
        }));
    } catch {
      // Table absent in minimal harnesses
      return [];
    }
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
    this.host.ctx.storage.transactionSync(() => {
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
    this.modelsNeedRefresh = true;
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

  async getLatestMessageMeta(): Promise<{ seq: number; createdAt: number } | null> {
    if (!this.rootReady && !this.hasPiRootConversation()) return null;
    await this.ensureStarted();
    const conv = await this.getRootConversation();
    if (!conv) return null;
    let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
    for (;;) {
      const page = await conv.entries({ order: "descending" }, 16, cursor, BG);
      for (const e of page.items) {
        if (isUserContentEntry(e) || AssistantEntry.is(e) || ToolResultEntry.is(e)) {
          const msg = e.model?.[0] as { timestamp?: number } | undefined;
          return { seq: Number(e.id), createdAt: msg?.timestamp || Date.now() };
        }
      }
      if (!page.next) break;
      cursor = page.next;
    }
    return null;
  }

  async executeBashStep(
    command: string,
    opts?: Record<string, unknown>,
  ): Promise<{ exitCode: number; stdout: string; stderr: string; commit?: string; billableMs?: number }> {
    const cfg = this.host.getConfig();
    if (!(cfg.builtins ?? []).includes("bash")) {
      throw new ApiError(403, "tool_not_enabled", "Tool 'bash' is not enabled on this agent");
    }
    return this.runSandboxCommand(cfg, command, opts);
  }

  /**
   * A command the platform runs in the agent's sandbox to prepare its workspace (a Managed Agents session's GitHub
   * clone, `AgentDO.runWorkspaceSetup`): the same VM, policy, billing and workspace commit as a bash call, whatever
   * tools the agent has, and not part of its conversation.
   */
  async executeSetupCommand(
    command: string,
    timeoutSeconds: number,
  ): Promise<{ exitCode: number; stdout: string; stderr: string; billableMs?: number }> {
    return this.runSandboxCommand(this.host.getConfig(), command, { timeoutSeconds });
  }

  private async runSandboxCommand(
    cfg: AgentConfig,
    command: string,
    opts?: Record<string, unknown>,
  ): Promise<{ exitCode: number; stdout: string; stderr: string; commit?: string; billableMs?: number }> {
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
    const snap = this.registry.snapshot();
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
