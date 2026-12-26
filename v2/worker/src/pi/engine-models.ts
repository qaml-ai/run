// PiAgentEngine engine start and dispose, the root conversation, model install and refresh, agent config changes.
// Moved verbatim from the PiAgentEngine class: each function takes the instance as `t` (see ./engine-context.ts).
import type { Engine } from "./engine-context.ts";
import { abuseMeteredBucket } from "../abuse-storage.ts";
import { requireProductionBinding } from "../lib/runtime-env.ts";
import { agentInstructionsWithRepos, readReusedGitHubRepos } from "../lib/github-repos.ts";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { ROOT_CONVERSATION_ID, type AgentChange, type UserInput } from "@earendil-works/pi-durable";
import { imageLimits } from "@earendil-works/pi-durable/tools";
import { CamelFsClient } from "../camelfs.ts";
import { isImageAttachment, verifyRunFiles } from "../run-files.ts";
import { ApiError, type AgentConfig, type RunFile, type StartRunHints, type StoredMessage, type StoredRunFile } from "../types.ts";
import { agentChangeFingerprint as computeAgentChangeFingerprint, buildAgentChangePayload, sendsInstructionsVerbatim } from "./agent-change.ts";
import { createCloudflareImageProcessor } from "./camelfs-env.ts";
import { persistPiImage, storedPiImage } from "./image-storage.ts";
import { importChunks, importLegacyTranscriptToPi, type ImportedEntryMeta, type LegacyCompactionRow } from "./migrate.ts";
import { buildPiModels, refreshGenerationSpend, agentThinkingLevel, prefetchedCredentialsFor, resolveTenantByokProvider } from "./models.ts";
import { supportsApplyPatch } from "./responses-code-tools.ts";
import { parsePiModelRef } from "../model-ids.ts";
import { type ActiveRunTracker, BG } from "./engine-shared.ts";
import { ensureExtensionsInstalled, getBlockedImagesStore, resolveEnabledTools, warnImagesOmitted } from "./engine-extensions.ts";
import { hasPiRootConversation, recordEntryMeta } from "./engine-history.ts";
import { buildBillingUsageEvent } from "./extensions.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { assertPlatformFunds } from "../starter-credit.ts";
import { platformCreditReserve } from "../tenant/shared.ts";
import { claimBlankRetry, getOrRehydrateActiveTracker, accrueTrackerAgentTime, reattachActiveTracker, streamPartial, runSpendUsd, trackBillingWork } from "./engine-run-tracker.ts";

export async function ensureStarted(t: Engine): Promise<void> {
  if (!t.harness.isOpen()) await t.harness.pi();
  else if (t.modelsNeedRefresh && !t.host.isDestroying()) await refreshModels(t, t.host.getConfig());
  // Rehydrate and attach the active run tracker whenever pi is active or already settled
  // (e.g., alarm wake after DO eviction or sleep/park in the same isolate).
  await reattachActiveTracker(t);
}

export async function dispose(t: Engine): Promise<void> {
  if (t.activeTracker?.watchHandle) {
    await t.activeTracker.watchHandle.stop().catch(() => {});
    t.activeTracker.watchHandle = null;
  }
  t.activeTracker = null;
  t.rootReady = false;
  t.lastAppliedAgentConfigFp = "";
  t.installedMcpFingerprint = "";
  t.mcpToolsFingerprint = "";
  t.installedCustomFingerprint = "";
  t.tmpEntries.clear();
  await t.harness.dispose().catch(() => {});
}

export function buildAgentChange(t: Engine, cfg: AgentConfig, maxTurns?: number): AgentChange {
  const modelRef = parsePiModelRef(cfg.model, t.host.env);
  const resolvedModel = t.currentModels?.getModel(modelRef.provider, modelRef.modelId);
  // Keep edit executable across model switches. Only the Responses request hides its declaration.
  const applyPatch = !!resolvedModel && supportsApplyPatch(resolvedModel);
  const enabledTools = resolveEnabledTools(t, cfg, { applyPatch }).map(({ tool }) => tool);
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
    instructions: agentInstructionsWithRepos(cfg.instructions, cfg.githubRepos, cfg.githubRepos?.length ? readReusedGitHubRepos(t.host.ctx.storage.sql) : undefined),
    language: cfg.language,
    tools: enabledTools,
    maxTurns,
    verbatimInstructions: sendsInstructionsVerbatim(cfg),
  });
}

export function agentChangeFingerprint(t: Engine, change: AgentChange): string {
  return computeAgentChangeFingerprint(change);
}

export function activeRunRow(t: Engine): { id: string; status: string; max_steps: number } | undefined {
  return t.host.ctx.storage.sql
    .exec<{ id: string; status: string; max_steps: number }>(
      `SELECT id, status, max_steps FROM runs
         WHERE status IN ('running', 'input_required') AND batched_into IS NULL
         ORDER BY started_at DESC
         LIMIT 1`,
    )
    .toArray()[0];
}

export function activeRunMaxTurns(t: Engine): number | undefined {
  const row = activeRunRow(t);
  return row && row.max_steps > 0 ? row.max_steps : undefined;
}

export async function syncConversationConfig(t: Engine, conv: NonNullable<Awaited<ReturnType<Engine["getRootConversation"]>>>, cfg: AgentConfig, maxTurns?: number): Promise<void> {
  const nextChange = buildAgentChange(t, cfg, maxTurns);
  const nextFp = agentChangeFingerprint(t, nextChange);
  if (nextFp !== t.lastAppliedAgentConfigFp) {
    await conv.configure(nextChange, BG);
    t.lastAppliedAgentConfigFp = nextFp;
  }
}

/**
 * Ensures the Pi root conversation exists. Idempotent: if the Pi root already
 * exists, `harness.root` is skipped.
 */
export async function ensureRoot(t: Engine, cfg?: AgentConfig, maxTurns?: number): Promise<{ created: boolean }> {
  await t.ensureStarted();
  const curCfg = cfg ?? t.host.getConfig();
  await ensureExtensionsInstalled(t, curCfg);

  if (t.rootReady || hasPiRootConversation(t)) {
    t.rootReady = true;
    return { created: false };
  }

  const initialChange = buildAgentChange(t, await t.resolveDefaultConfig(curCfg, t.currentModelId), maxTurns);
  const { created } = await t.harness.root({
    agent: initialChange,
  });
  if (created) {
    t.lastAppliedAgentConfigFp = agentChangeFingerprint(t, initialChange);
  }

  t.rootReady = true;
  return { created };
}

/**
 * Imports legacy/v1 or exported messages directly into `pi-durable` (either creating
 * the root conversation or appending to an existing root conversation for chunked imports).
 * Splits large imports into memory-safe batches without breaking tool-call/result pairs.
 */
export async function importV1Messages(t: Engine, cfg: AgentConfig, messages: readonly StoredMessage[], opts?: { append?: boolean; compaction?: LegacyCompactionRow | null }): Promise<{ imported: number; alreadyImported: boolean; messageCount: number }> {
  cfg = await t.resolveDefaultConfig(cfg);
  await t.ensureStarted();
  await ensureExtensionsInstalled(t, cfg);
  const modelRef = parsePiModelRef(cfg.model, t.host.env);

  const rootExists = t.rootReady || hasPiRootConversation(t);
  if (!opts?.append && rootExists) {
    t.rootReady = true;
    const existingCount = (await t.getMessageCount()) ?? 0;
    if (existingCount > 0) {
      return { imported: 0, alreadyImported: true, messageCount: existingCount };
    }
  }

  const batches = importChunks(messages);

  const persistMeta = (importedMeta: ImportedEntryMeta[]) => {
    if (importedMeta.length === 0) return;
    t.host.ctx.storage.transactionSync(() => {
      for (const item of importedMeta) {
        recordEntryMeta(t, item.entryId, item.runId, item.meta);
      }
    });
  };

  let imported = 0;
  const commitBatch = async (
    batch: readonly StoredMessage[],
    compaction: LegacyCompactionRow | null,
    createRoot: boolean,
  ): Promise<boolean> => {
    let res: Awaited<ReturnType<typeof importLegacyTranscriptToPi>> | undefined;
    if (createRoot) {
      const initialChange = buildAgentChange(t, cfg);
      const { created } = await t.harness.root({
        agent: initialChange,
        init: async (tx, convId) => {
          if (batch.length > 0 || compaction) {
            res = await importLegacyTranscriptToPi(tx, convId, compaction, batch, modelRef);
          }
        },
      });
      if (!created) return false;
      t.lastAppliedAgentConfigFp = agentChangeFingerprint(t, initialChange);
    } else {
      const pi = await t.harness.pi();
      await pi.commit(async (tx) => {
        res = await importLegacyTranscriptToPi(tx, ROOT_CONVERSATION_ID, compaction, batch, modelRef);
      }, BG);
    }
    if (res) {
      persistMeta(res.importedMeta);
      imported += res.importedEntries;
    }
    return true;
  };

  let startIndex = 0;
  if (!rootExists) {
    if (await commitBatch(batches[0] ?? [], opts?.compaction ?? null, true)) {
      startIndex = 1;
    }
  }
  t.rootReady = true;

  if (startIndex < batches.length) {
    for (let i = startIndex; i < batches.length; i++) {
      await commitBatch(batches[i]!, i === 0 ? (opts?.compaction ?? null) : null, false);
    }
  } else if (startIndex === 0 && opts?.compaction) {
    await commitBatch([], opts.compaction, false);
  }

  const messageCount = (await t.getMessageCount()) ?? imported;
  return { imported, alreadyImported: false, messageCount };
}

/** Runs from before billing_model existed can lack their snapshot. Pin the fallback on first recovery. */
export async function pinLegacyModel(t: Engine, tracker: ActiveRunTracker, cfg: AgentConfig, defaultModel?: string) {
  const resolved = await t.resolveDefaultConfig(cfg, defaultModel);
  tracker.billingModel = resolved.model;
  tracker.needsLegacyDefault = false;
  t.host.ctx.storage.sql.exec(
    "UPDATE runs SET billing_model = ?1 WHERE id = ?2 AND (billing_model IS NULL OR billing_model = 'camelrun/default')",
    resolved.model, tracker.runId,
  );
}

export async function refreshModels(t: Engine, cfg: AgentConfig, opts?: {
      keyScope?: string | null;
      hints?: StartRunHints;
    }): Promise<void> {
  const tracker = getOrRehydrateActiveTracker(t);
  if (tracker && !opts) {
    if (tracker.needsLegacyDefault) await pinLegacyModel(t, tracker, t.host.getConfig());
    cfg = { ...cfg, model: tracker.billingModel, keyScope: tracker.billingKeyScope };
  } else {
    cfg = await t.resolveDefaultConfig(cfg, opts?.hints?.defaultModel);
  }
  const keyScope = opts?.keyScope !== undefined ? opts.keyScope : (cfg.keyScope ?? null);
  // MONEY: a run keeps the payer it started with (#1441). A tenant-key run needs its key back; a platform-funded run
  // is rebuilt on platform credentials only, so a key the tenant added while it waited (an answer, a recovery) is
  // not used under a platform charge. Every provider lookup answers "no key", aliases (google, openai-responses)
  // included. The next run reads the tenant's keys again.
  const platformPinned = Boolean(tracker && !opts && !tracker.usage.byok);
  if (tracker?.usage.byok && !opts) {
    const resolved = await resolveTenantByokProvider(t.host.env, cfg.tenantId, cfg.model, undefined, keyScope);
    if (!resolved.isByok) throw new ApiError(409, "missing_provider_key", "The original run's BYOK credentials are unavailable");
    opts = { hints: { prefetchedProvider: resolved.prefetchedProvider } };
  }
  const prefetchedCredentials = platformPinned
    ? undefined
    : prefetchedCredentialsFor(t.host.env, cfg.model, keyScope, opts?.hints?.prefetchedProvider);
  t.currentModels = await buildPiModels({
    env: t.host.env,
    tenantId: cfg.tenantId,
    analytics: t.host.env,
    agentId: cfg.id,
    definitionSlug: cfg.definition ?? "",
    getRunId: () => t.activeTracker?.runId,
    getActiveRunId: () => t.host.getActiveRunId(),
    getRunStreamLimits: () => {
      const tracker = getOrRehydrateActiveTracker(t);
      if (!tracker) return null;
      const { maxOutputTokens, maxTurnOutputTokens, streamIdleTimeoutSeconds, maxTurnDurationSeconds } = tracker.runLimits;
      return {
        toolsRan: tracker.toolCalls.length > 0, blankRetryTask: tracker.blankRetryTask,
        spendLimitUsd: tracker.spendLimitUsd, priorRunSpendUsd: runSpendUsd(tracker),
        maxOutputTokens, priorRunOutputTokens: tracker.usage.outputTokens,
        maxTurnOutputTokens, streamIdleTimeoutSeconds, maxTurnDurationSeconds,
      };
    },
    claimBlankRetry: (taskId, denied) => taskId !== undefined && claimBlankRetry(t, taskId, denied),
    async checkRetryFunds() {
      const tracker = getOrRehydrateActiveTracker(t);
      if (!tracker || tracker.aborted) throw new Error("Run ended during model retry");
      if (tracker.usage.byok) return;
      const profile = await getTenantStub(t.host.env, cfg.tenantId).getProfile(cfg.id);
      const available = assertPlatformFunds(profile, tracker.billingModel, Boolean(platformCreditReserve(t.host.env, cfg.tenantId)));
      // Confirmed OpenRouter receipts already reduced the fresh profile balance.
      if (tracker.usage.costUsd >= available) {
        throw new Error("insufficient_credits: Tenant balance exhausted during model retry");
      }
    },
    onAbortSettling: (done) => { trackBillingWork(t, done); },
    onPartial: (taskId, message) => streamPartial(t, taskId, message),
    onRunawayRetry: retry => {
      const tracker = t.activeTracker;
      if (tracker) t.host.recordAndBroadcastEvent(tracker.runId, "runaway.retry", {
        runId: tracker.runId, ...retry, replaceFrom: tracker.accumulatedText.length,
      });
    },
    onAbortedUsage: async (message, discarded) => {
      const tracker = getOrRehydrateActiveTracker(t);
      if (!tracker) return;
      // MONEY: discarded attempts have no transcript entry. Count and settle each generation separately.
      if (discarded) tracker.discardedResponses = (tracker.discardedResponses ?? 0) + 1;
      await trackBillingWork(t, t.handleBillingUsage({
        ...buildBillingUsageEvent(message, { conversationId: 0, taskId: tracker.generationTaskId ?? 0 }, "response"),
        responseIndex: discarded ? `runaway-${tracker.discardedResponses}`
          : tracker.generationAttempt > 0 ? `aborted-${tracker.generationAttempt}` : "aborted",
      }));
      // V2-L80. Pi skips afterResponse for caller aborts as well as discarded attempts.
      const id = tracker.generationTaskId ?? 0;
      t.obsCapture?.onAfterResponse(message, id);
      if (discarded) {
        if (tracker.generationSpend) await refreshGenerationSpend(t.host.env, cfg.tenantId, tracker.generationSpend);
        accrueTrackerAgentTime(tracker);
        t.obsCapture?.onBeforeRequest(id);
      }
    },
    getBillingMode: () => t.activeTracker ? (t.activeTracker.usage.byok ? "byok" : "platform") : "",
    keyScope,
    rawModel: cfg.model,
    prefetchedCredentials,
    ...(platformPinned ? { credentialLookup: async () => null } : {}),
    getOutputSchema: () => getOrRehydrateActiveTracker(t)?.outputSchema ?? null,
    // A mock directive can target an advertised namespace (including deferred MCP).
    // Unlisted deferred custom tools still require explicit discovery in a script.
    getMockCallableTools: () => resolveEnabledTools(t, t.host.getConfig(), { applyPatch: false })
      .filter(({ extension, tool }) => (!tool.callers || tool.callers.includes("tools")) &&
        (!tool.deferred || tool.namespace || extension.namespace))
      .map(({ tool }) => tool),
    blockedImages: getBlockedImagesStore(t),
    onImagesOmitted: (reasons) => warnImagesOmitted(t, reasons),
    onToolCallStart: (toolName) => {
      if (toolName === "bash") t.prewarmVm(t.host.getConfig(), "toolcall");
    },
    onModelRetryAttempt: (event) => t.obsCapture?.recordModelRetryAttempt(event),
  });
  t.currentModelId = cfg.model;
  t.modelsNeedRefresh = false;
}

export async function buildUserInputWithFiles(t: Engine, cfg: AgentConfig, prompt: string, refs: Array<{ lineage: string; file: RunFile }>): Promise<{ userInput: UserInput; verifiedFiles: StoredRunFile[] }> {
  if (refs.length === 0) {
    return { userInput: prompt, verifiedFiles: [] };
  }
  const cfs = new CamelFsClient(t.host.env, cfg.tenantId);
  // Fit image attachments to the conversation model's limits (pi-durable `fitImage`), unless the
  // model cannot take images, which keeps the fixed-side resize of oversize images.
  const modelRef = parsePiModelRef(cfg.model, t.host.env);
  const model = t.currentModels?.getModel(modelRef.provider, modelRef.modelId);
  const fit = model && !model.input.includes("image")
    ? undefined
    : { limits: imageLimits(model), processor: createCloudflareImageProcessor(t.host.env.IMAGES) };
  const verified = await verifyRunFiles(cfs, refs, {
    env: t.host.env,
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
    const bucket = requireProductionBinding(t.host.env, "MEDIA_BUCKET", t.host.env.MEDIA_BUCKET) ? abuseMeteredBucket(t.host.env, cfg.tenantId, t.host.env.MEDIA_BUCKET!) : undefined;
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

export function invalidateModel(t: Engine): void {
  // Keep the installed registry usable by in-flight compaction. The next start rebuilds it.
  t.modelsNeedRefresh = true;
  t.lastAppliedAgentConfigFp = "";
}
