import { approvalPerson } from "../lib/approval.ts";
import { resolveRunLimits, type RunLimitsConfig } from "../lib/run-limits.ts";
// PiAgentEngine run execution, pending inputs, resume after input, abort.
// Moved verbatim from the PiAgentEngine class: each function takes the instance as `t` (see ./engine-context.ts).
import type { Engine } from "./engine-context.ts";
import { assertPlatformFunds } from "../starter-credit.ts";
import { reportFundingBlocked } from "../funding-guard.ts";
import { isMockModel } from "../lib/runtime-env.ts";
import { ROOT_CONVERSATION_ID, type JsonObject, type TaskId } from "@earendil-works/pi-durable";
import { assertByokInfraFunds, platformCreditReserve } from "../tenant/shared.ts";
import { getTenantStub } from "../tenant-rpc.ts";
import { ApiError, emptyUsage, extractApiError, type AgentConfig, type RunFile, type RunRecord, type StartRunHints } from "../types.ts";
import { closedSegmentUsage, closeRunAgentSegmentSql } from "./settlement-outbox.ts";
import { MAX_PARKED_RESULT_BYTES } from "./custom-tool-parks.ts";
import { mapWithConcurrency } from "../lib/reliable.ts";
import { cancelChildRun, HumanInputSignal, type HumanInputRequiredEvent } from "./extensions.ts";
import { CamelRunUserEntry } from "./migrate.ts";
import { hasKnownModelPrice, assertModelCostResolved, resolveTenantByokProvider } from "./models.ts";
import { modelRetiredError, parsePiModelRef, retirementOf } from "../model-ids.ts";
import { cmaSessionIdOfKey, cmaThreadIdOfHandle } from "../compat/anthropic/webhook-events.ts";
import { BG, type ActiveRunRow, type ActiveRunTracker, type PiPendingInputMetadata, SLOT_LEASE_TTL_MS } from "./engine-shared.ts";
import { ensureMcpExtensionReady, provisionRepoEarly } from "./engine-extensions.ts";
import { buildUserInputWithFiles, pinLegacyModel, refreshModels, syncConversationConfig } from "./engine-models.ts";
import { accrueTrackerAgentTime, finishRunObservations, getOrRehydrateActiveTracker, latestRootEntryId, persistTrackerProgress, reattachActiveTracker, rehydrateTracker, runHasParkedWaits, serializeStreamProgress, startWatchForTracker } from "./engine-run-tracker.ts";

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

export async function handleInputRequired(t: Engine, ev: HumanInputRequiredEvent): Promise<void> {
  if (ev.taskId === 0) {
    t.standaloneInputCaptures.get(ev.toolCallId)?.(ev);
    return;
  }
  const tracker = t.activeTracker?.settled ? null : t.activeTracker;
  const runId = tracker?.runId ?? findMostRecentActiveRunId(t);
  if (!runId) return;

  const meta: PiPendingInputMetadata = {
    engine: "pi",
    piTaskId: ev.taskId,
    piConversationId: ev.conversationId,
    toolName: ev.toolName,
    ...(ev.mcpInput ? { mcpInput: ev.mcpInput } : {}),
  };

  let prompt = ev.prompt;
  if (ev.kind === "approval") {
    // Read both from the same persisted run, including after a wake or a change of speaker.
    const row = t.host.ctx.storage.sql.exec<{ actor: string | null; name: string | null }>(
      `SELECT actor, CASE WHEN json_extract(origin_json, '$.from.verified') = 1
                          THEN json_extract(origin_json, '$.from.name') END AS name
         FROM runs WHERE id = ?1`, runId,
    ).toArray()[0];
    const person = row && approvalPerson(row.actor, row.name);
    if (person) prompt = { ...prompt, person };
  }
  const background = ev.prompt.clientTool === true && ev.prompt.background === true;
  const inserted = t.host.ctx.storage.sql.exec(
    `INSERT OR IGNORE INTO inputs (id, run_id, tool_call_id, kind, prompt_json, status, answer_json, pending_turn_json, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'pending', NULL, ?6, ?7)`,
    ev.inputId,
    runId,
    ev.toolCallId,
    ev.kind,
    JSON.stringify(prompt),
    background ? null : JSON.stringify(meta),
    ev.expiresAt,
  );
  // A background call has no sleeping pi task. Leave the turn, its time meter and slot alone.
  if (!inserted.rowsWritten || background) return;

  // MONEY: close the running segment (agent time stops while waiting on a human) in the same synchronous block as
  // the status flip: accrue, clear the marker and persist usage first, no await in between.
  if (tracker) {
    accrueTrackerAgentTime(tracker);
    tracker.agentSegStartedAt = null;
    persistTrackerProgress(t, tracker);
  } else {
    closeRunAgentSegmentSql(t.host.ctx.storage.sql, runId);
  }
  t.host.ctx.storage.sql.exec(
    `UPDATE runs SET status = 'input_required' WHERE id = ?1`,
    runId,
  );
  let release: Promise<unknown> | undefined;
  if (tracker) {
    tracker.pausedForInput = true;
    if (tracker.slotAcquired) {
      tracker.slotAcquired = false;
      const cfg = t.host.getConfig();
      release = getTenantStub(t.host.env, cfg.tenantId)
        .releaseSlot(runId)
        .catch((err: unknown) => {
          console.warn("concurrency slot release failed", runId, err instanceof Error ? err.message : String(err));
        });
    }
  }

  t.host.recordAndBroadcastEvent(runId, "input_required", {
    inputId: ev.inputId,
    kind: ev.kind,
    toolCallId: ev.toolCallId,
    prompt,
    expiresAt: ev.expiresAt,
    input: {
      id: ev.inputId,
      runId,
      toolCallId: ev.toolCallId,
      kind: ev.kind,
      prompt,
      status: "pending",
      expiresAt: ev.expiresAt,
    },
  });
  if (release) await release;
  t.host.setActiveRunId(null);
  t.host.onRunInputRequired?.(runId);
  t.host.notifyRunWaiters(runId);
}

export function handleInputCancelled(t: Engine, inputId: string): void {
  t.host.ctx.storage.sql.exec(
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
export async function handleInputExpired(t: Engine, inputId: string): Promise<void> {
  try {
    const sql = t.host.ctx.storage.sql;
    const row = sql
      .exec<{ run_id: string; status: string }>(`SELECT run_id, status FROM inputs WHERE id = ?1 LIMIT 1`, inputId)
      .toArray()[0];
    if (!row) return;
    const won = sql.exec(
      `UPDATE inputs SET status = 'expired', pending_turn_json = NULL WHERE id = ?1 AND status = 'pending'`,
      inputId,
    ).rowsWritten > 0;
    if (won) {
      t.host.recordAndBroadcastEvent(row.run_id, "input_resolved", { id: inputId, status: "expired" });
    } else if (row.status !== "expired") {
      return; // answered or cancelled: that path owns the run
    }
    const paused = sql
      .exec(`SELECT 1 FROM runs WHERE id = ?1 AND status = 'input_required' LIMIT 1`, row.run_id)
      .toArray().length > 0;
    if (paused) await resumeRunAfterInput(t, row.run_id, inputId, t.host.getConfig());
  } catch (error) {
    console.error("input expiry bookkeeping failed", inputId, error);
  }
}

function findMostRecentActiveRunId(t: Engine): string | null {
  const row = t.host.ctx.storage.sql
    .exec<{ id: string }>(
      `SELECT id FROM runs WHERE status IN ('running', 'input_required') AND batched_into IS NULL ORDER BY started_at DESC LIMIT 1`,
    )
    .toArray()[0];
  return row?.id ?? null;
}

/**
 * Executes a single already-admitted queued run (owned by `AgentDO.drainRunQueue`)
 * with full Pi durability, billing, spend-limit enforcement, and streaming events.
 * Returns once the run reaches a terminal or `input_required` state, or `{ parked: true }`
 * when Pi goes inactive across a parked wait/sleep so nothing stays pinned.
 */
export async function executeRun(t: Engine, params: {
    runId: string;
    prompt: string;
    actor?: string;
    files: Array<{ lineage: string; file: RunFile }>;
    outputSchema: Record<string, unknown> | null;
    outputSchemaRetries?: number | null;
    maxSteps?: number;
    spendLimitUsd: number | null;
    runLimitsOverride?: RunLimitsConfig | null;
    keyScope?: string | null;
    hints?: StartRunHints;
    slotAcquired: boolean;
  }): Promise<{ record: RunRecord; parked: boolean }> {
  const config = t.host.getConfig();
  const tenantStub = getTenantStub(t.host.env, config.tenantId);
  let billingModel: string | null = null;
  const { runId, prompt, actor, outputSchema, maxSteps, hints } = params;
  let { spendLimitUsd } = params;
  let slotAcquired = params.slotAcquired;

  const failImmediately = (code: string, message: string): { record: RunRecord; parked: boolean } => {
    if (slotAcquired) {
      slotAcquired = false;
      void tenantStub.releaseSlot(runId).catch((err: unknown) => {
        console.warn("concurrency slot release failed", runId, err instanceof Error ? err.message : String(err));
      });
    }
    let didFinish = false;
    t.host.ctx.storage.transactionSync(() => {
      closeRunAgentSegmentSql(t.host.ctx.storage.sql, runId);
      const updated = t.host.ctx.storage.sql.exec(
        `UPDATE runs SET status = 'failed', error_json = ?1, ended_at = ?2, billing_model = COALESCE(billing_model, ?4)
           WHERE id = ?3 AND status IN ('queued', 'running')`,
        JSON.stringify({ code, message }),
        Date.now(),
        runId,
        billingModel,
      );
      if (updated.rowsWritten > 0) {
        didFinish = true;
        t.host.recordAndBroadcastEvent(runId, "run_failed", { runId, error: { code, message } });
      }
    });
    if (didFinish) t.host.recordTerminalRunAnalytics(runId);
    t.host.notifyRunWaiters(runId);
    return { record: t.host.materializeRunRecord(runId), parked: false };
  };

  try {
    const cfg = await t.resolveDefaultConfig(config, hints?.defaultModel);
    billingModel = cfg.model;
    // A replacement must itself be active. Fail before funding or provider setup if the registry is inconsistent.
    const retirement = retirementOf(cfg.model, t.host.env);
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
      t.host.env,
      cfg.tenantId,
      cfg.model,
      hints?.prefetchedProvider,
      effectiveScope,
    );

    if (!isMockModel(cfg.model) && !isByok && !hasKnownModelPrice(cfg.model, t.host.env)) {
      return failImmediately(
        "model_price_unknown",
        `Model '${cfg.model}' has no known price, so it cannot be billed to platform credits. Choose a model from GET /v2/models, or add your own provider key (BYOK) to use it.`,
      );
    }
    // A model whose cost the provider reports afterwards (OpenRouter) with an earlier cost still unresolved: no new
    // platform-billed call until it is, as at stateless admission (#1441). Immediate, queued and scheduled runs.
    if (!isMockModel(cfg.model) && !isByok) {
      try {
        await assertModelCostResolved(t.host.env, cfg.tenantId, cfg.model, isByok);
      } catch (err) {
        if (err instanceof ApiError) return failImmediately(err.code, err.message);
        throw err;
      }
    }

    // Platform funding always needs fresh balances. Reuse that read for account defaults.
    const prefetched = hints?.prefetchedBilling;
    const platform = !isMockModel(cfg.model) && !isByok;
    const billing = platform || prefetched?.runLimits === undefined ? await tenantStub.getProfile(cfg.id) : prefetched;
    const runLimits = resolveRunLimits({ run: params.runLimitsOverride, agent: cfg.runLimits, tenant: billing?.runLimits });
    spendLimitUsd ??= runLimits.maxCostUsd;

    if (!isMockModel(cfg.model) && isByok && !platformCreditReserve(t.host.env, cfg.tenantId)) {
      const balanceUsd =
        hints?.prefetchedBalanceUsd !== undefined
          ? hints.prefetchedBalanceUsd
          : billing?.balanceUsd;
      try {
        await assertByokInfraFunds(t.host.env, cfg.tenantId, balanceUsd);
      } catch (err) {
        if (err instanceof ApiError && err.code === "insufficient_credits") {
          return failImmediately("insufficient_credits", err.message);
        }
        throw err;
      }
    }

    if (platform) {
      try {
        // Queued and scheduled runs can start after other usage has settled.
        const available = assertPlatformFunds(billing, cfg.model, Boolean(platformCreditReserve(t.host.env, cfg.tenantId)));
        if (billing && Number.isFinite(available) && (billing.balanceUsd <= 0 || billing.monthlyCapUsd > 0)) {
          spendLimitUsd = Math.min(spendLimitUsd ?? available, available);
        }
      } catch (err) {
        await reportFundingBlocked(t.host.env, err, { tenantId: cfg.tenantId, model: cfg.model, billing: "platform", surface: "run" });
        if (err instanceof ApiError) return failImmediately(err.code, err.message);
        throw err;
      }
    }

    await refreshModels(t, cfg, {
      keyScope: effectiveScope,
      hints: { ...(hints ?? {}), prefetchedProvider },
    });
    await t.ensureStarted();
    if (!isMockModel(cfg.model)) {
      const ref = parsePiModelRef(cfg.model, t.host.env);
      const providerObj = t.currentModels?.getProvider(ref.provider);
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
    await t.ensureRoot(cfg, maxSteps);
    await ensureMcpExtensionReady(t, cfg);

    const { userInput, verifiedFiles } = await buildUserInputWithFiles(t, 
      cfg,
      prompt,
      params.files,
    );

    const conv = await t.getRootConversation();
    if (conv) {
      await syncConversationConfig(t, conv, cfg, maxSteps);
    }

    const runRow = t.host.ctx.storage.sql
      .exec<{ idempotency_key: string | null; started_at: number }>(
        `SELECT idempotency_key, started_at FROM runs WHERE id = ?1 LIMIT 1`,
        runId,
      )
      .toArray()[0];

    const baselineEntryId = latestRootEntryId(t);
    const tracker: ActiveRunTracker = {
      runId,
      otel: billing?.otel,
      billingModel: cfg.model,
      billingKeyScope: effectiveScope,
      startedAt: runRow?.started_at ?? Date.now(),
      agentSegStartedAt: Date.now(),
      actor,
      outputSchema,
      outputSchemaRetries: params.outputSchemaRetries ?? null,
      spendLimitUsd,
      runLimits: { ...runLimits, maxCostUsd: spendLimitUsd },
      limitError: null,
      usage: isByok ? { ...emptyUsage(), byok: true } : emptyUsage(),
      delegatedCostUsd: 0,
      delegatedRunCosts: {},
      reservedDelegatedCosts: {},
      filesChanged: new Set(),
      toolCalls: [],
      openToolCalls: new Set(),
      seenToolEnds: new Set(),
      baselineEntryId,
      promptPending: true,
      submitting: true,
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
    const started = t.host.ctx.storage.transactionSync(() => {
      const updated = t.host.ctx.storage.sql.exec(
        `UPDATE runs SET status = 'running', prompt_pending = 1, baseline_entry_id = ?1, usage_json = ?2, agent_seg_started_at = ?4,
               billing_model = ?5, spend_limit_usd = ?6, billing_key_scope = ?7, run_limits_json = ?8,
               pi_progress_json = coalesce(?9, pi_progress_json)
           WHERE id = ?3 AND status = 'queued'`,
        baselineEntryId,
        JSON.stringify(tracker.usage),
        runId,
        tracker.agentSegStartedAt,
        tracker.billingModel,
        tracker.spendLimitUsd,
        tracker.billingKeyScope,
        JSON.stringify(tracker.runLimits),
        // Preserve call capture if the isolate disappears before the first response.
        tracker.otel ? serializeStreamProgress(tracker) : null,
      );
      if (updated.rowsWritten === 0) return false;
      slotAcquired = false; // Ownership transferred to tracker
      t.activeTracker = tracker;
      t.host.setActiveRunId(runId);
      t.host.recordAndBroadcastEvent(runId, "run_started", {
        runId,
        ...(hints?.queueReason ? {
          queueReason: hints.queueReason,
          ...(hints.queueWaitMs !== undefined ? { queueWaitMs: hints.queueWaitMs } : {}),
        } : {}),
        prompt,
        ...(actor ? { actor } : {}),
      });
      return true;
    });
    if (!started) return failImmediately("cancelled", "Run stopped before Pi accepted the prompt");
    // On failure keep ownership until the catch below has released the slot and detached the tracker.
    await submitPendingPrompt(t, tracker, cfg, { userInput, verifiedFiles }, runRow?.idempotency_key, maxSteps, hints);
    tracker.submitting = false;
    if (tracker.promptPending) return { record: t.host.materializeRunRecord(runId), parked: false };

    const waitPromise = t.host.waitForRunSettlement(runId);
    const trackPromise = t.trackSubmissionSettlement(tracker);
    return await Promise.race([
      waitPromise.then((record) => ({ record, parked: false })),
      trackPromise.then(() => {
        const record = t.host.materializeRunRecord(runId);
        return {
          record,
          parked: !tracker.settled && !tracker.pausedForInput && record.status === "running",
        };
      }),
    ]);
  } catch (err) {
    const tracker = t.activeTracker?.runId === runId ? t.activeTracker : null;
    const apiErr = extractApiError(err);
    try {
      // V2-L98. A lost receipt can leave a durable submission. Mark its owner
      // failed before a wake can reopen Pi during watcher or slot cleanup.
      return failImmediately(
        apiErr?.code ?? "run_failed",
        apiErr?.message ?? (err instanceof Error ? err.message : String(err)),
      );
    } finally {
      if (tracker?.watchHandle) {
        await tracker.watchHandle.stop().catch(() => {});
      }
      if (tracker?.slotAcquired) {
        tracker.slotAcquired = false;
        await tenantStub.releaseSlot(runId).catch((err: unknown) => {
          console.warn("concurrency slot release failed", runId, err instanceof Error ? err.message : String(err));
        });
      }
      if (t.activeTracker === tracker) t.activeTracker = null;
      if (t.host.getActiveRunId() === runId) t.host.setActiveRunId(null);
    }
  }
}

function markSubmitted(t: Engine, tracker: ActiveRunTracker): void {
  t.host.ctx.storage.sql.exec("UPDATE runs SET prompt_pending = 0 WHERE id = ?", tracker.runId);
  tracker.promptPending = false;
}

async function submitPendingPrompt(
  t: Engine, tracker: ActiveRunTracker, cfg: AgentConfig,
  { userInput, verifiedFiles }: Awaited<ReturnType<typeof buildUserInputWithFiles>>,
  requestId?: string | null, maxSteps?: number, hints?: StartRunHints,
): Promise<void> {
  const { runId, actor } = tracker;
  const stopped = () => t.activeTracker !== tracker || tracker.aborted || tracker.settled || t.host.isDestroying();
  if (stopped()) return;
  if (cfg.githubRepos?.length && await t.host.prepareGitHubRepos?.(runId)) {
    if (stopped()) return;
    const root = await t.getRootConversation();
    if (root) await syncConversationConfig(t, root, cfg, maxSteps);
  }
  if (stopped()) return;
  provisionRepoEarly(t, cfg, "run");
  t.prewarmVm(cfg, "run", { activeBusyAgents: hints?.activeBusyAgents });
  if (t.host.hasEventSubscribers()) await startWatchForTracker(t, tracker);
  if (stopped() || !t.host.ctx.storage.sql.exec(
    "SELECT 1 FROM runs WHERE id = ? AND status = 'running' AND prompt_pending = 1", runId,
  ).toArray().length) return;

  const entryData: JsonObject = {
    runId,
    ...(actor ? { actor, requestId: requestId ?? null } : {}),
    ...(verifiedFiles.length ? { files: JSON.parse(JSON.stringify(verifiedFiles)) } : {}),
  };
  await t.harness.submit(userInput, {
    operationId: runId,
    whenBusy: "followUp",
    entry: { kind: CamelRunUserEntry.kind, data: entryData },
  });
  markSubmitted(t, tracker);
}

// V2-L96. Pi may have accepted the request just before eviction, before markSubmitted ran.
export async function recoverPendingPrompt(t: Engine, tracker: ActiveRunTracker): Promise<void> {
  const { runId } = tracker;
  const storage = await t.harness.storage();
  if (await storage.submissionByRequest(ROOT_CONVERSATION_ID, runId, BG)) {
    markSubmitted(t, tracker);
    return;
  }
  if (tracker.aborted || t.activeTracker !== tracker) return;
  // Rebuild the admitted batch in queue order, including attachments but excluding later steers.
  const rows = t.host.ctx.storage.sql.exec<{
    id: string; prompt: string; max_steps: number; idempotency_key: string | null; files_json: string | null;
  }>(`SELECT r.id, r.prompt, r.max_steps, r.idempotency_key, f.files_json
       FROM runs r LEFT JOIN run_files f ON f.run_id = r.id
       WHERE r.status = 'running' AND (r.id = ?1 OR (r.batched_into = ?1 AND r.while_running <> 'steer'))
       ORDER BY r.id = ?1 DESC, r.started_at, r.rowid`, runId).toArray();
  const leader = rows[0];
  if (leader?.id !== runId) return;
  const files = rows.flatMap(row => {
    if (!row.files_json) return [];
    const batch = JSON.parse(row.files_json) as { lineage: string; files: RunFile[] };
    return batch.files.map(file => ({ lineage: batch.lineage, file }));
  });
  const cfg = { ...t.host.getConfig(), model: tracker.billingModel, keyScope: tracker.billingKeyScope };
  const maxSteps = leader.max_steps || undefined;
  await refreshModels(t, cfg);
  await t.ensureRoot(cfg, maxSteps);
  await ensureMcpExtensionReady(t, cfg);
  const input = await buildUserInputWithFiles(t, cfg, rows.map(row => row.prompt).join("\n\n"), files);
  const root = await t.getRootConversation();
  if (root) await syncConversationConfig(t, root, cfg, maxSteps);
  await submitPendingPrompt(t, tracker, cfg, input, leader.idempotency_key, maxSteps);
}

async function finalizeAbortedInputs(t: Engine, runId: string, inputs: Array<{ id: string; tool_call_id: string; prompt_json: string | null }>, reasonText: string): Promise<void> {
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

    t.host.broadcastEphemeralEvent(runId, "tool_call_end", {
      callId: inp.tool_call_id,
      name: toolName,
      ok: false,
      error: reasonText,
    });
  }
}

async function stopActiveTrackerForAbort(t: Engine, runId?: string): Promise<string | null> {
  const tracker = t.activeTracker;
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
export function raiseCmaThreadCreated(t: Engine, handleId: string): void {
  const cfg = t.host.readConfigOrNull();
  const sessionId = cmaSessionIdOfKey(cfg?.key);
  if (!cfg || !sessionId) return;
  t.host.enqueueCmaWebhooks?.(cfg.tenantId, [
    { type: "session.thread_created", id: sessionId, extra: { session_thread_id: cmaThreadIdOfHandle(handleId) } },
  ]);
}

export async function deliverSignal<T>(t: Engine, taskId: number, token: import("@earendil-works/pi-durable").SignalToken<T>, key: string, value: T): Promise<import("@earendil-works/pi-durable").SignalResult> {
  await t.ensureStarted();
  const result = await t.harness.signal(taskId as import("@earendil-works/pi-durable").TaskId, token, key, value);
  await reattachActiveTracker(t);
  return result;
}

export async function supersedePendingInputRuns(t: Engine, actor?: string): Promise<string[]> {
  const pausedRuns = t.host.ctx.storage.sql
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
    const pendingInputs = t.host.ctx.storage.sql
      .exec<{ id: string; tool_call_id: string; prompt_json: string | null }>(
        `SELECT id, tool_call_id, prompt_json FROM inputs WHERE run_id = ?1 AND status = 'pending' AND pending_turn_json IS NOT NULL`,
        paused.id,
      )
      .toArray();
    pendingByRun.set(paused.id, pendingInputs);
    t.host.ctx.storage.sql.exec(
      `UPDATE inputs SET status = 'superseded', pending_turn_json = NULL WHERE run_id = ?1 AND status = 'pending' AND pending_turn_json IS NOT NULL`,
      paused.id,
    );
    await stopActiveTrackerForAbort(t, paused.id);
  }

  await t.ensureStarted();
  await t.harness.abort().catch(() => {});
  const now = Date.now();
  const closedIds: string[] = [];
  for (const paused of matching) {
    const pendingInputs = pendingByRun.get(paused.id) ?? [];
    await finalizeAbortedInputs(t, paused.id, pendingInputs, reasonText);
    for (const inp of pendingInputs) {
      t.host.recordAndBroadcastEvent(paused.id, "input_resolved", {
        id: inp.id,
        status: "superseded",
      });
    }
    const updated = t.host.ctx.storage.sql.exec(
      `UPDATE runs SET status = 'cancelled', error_json = ?1, ended_at = ?2 WHERE id = ?3 AND status = 'input_required'`,
      JSON.stringify({ code: "superseded", message: "Superseded by a new message" }),
      now,
      paused.id,
    );
    if (updated.rowsWritten > 0) t.host.recordTerminalRunAnalytics(paused.id);
    closedIds.push(paused.id);
    t.host.recordAndBroadcastEvent(paused.id, "run_cancelled", {
      runId: paused.id,
      code: "superseded",
    });
    if (updated.rowsWritten > 0) finishRunObservations(t, { runId: paused.id, status: "cancelled" });
    t.host.notifyRunWaiters(paused.id);
  }
  await t.reconcileTerminalRuns();
  return closedIds;
}

/**
 * The run's input is resolved (answered, or expired in pi): re-attach its tracker (also after an eviction),
 * take its concurrency slot back, and mark it running again.
 */
export async function resumeRunAfterInput(t: Engine, runId: string, inputId: string, cfg: AgentConfig): Promise<void> {
  const tenantStub = getTenantStub(t.host.env, cfg.tenantId);

  // Re-attach or resume tracker for this run (handles both in-memory & post-eviction resume!)
  let tracker = t.activeTracker;
  const reattach = !tracker || tracker.runId !== runId || tracker.settled;
  if (reattach) {
    const runRow = t.host.ctx.storage.sql.exec<ActiveRunRow>(
      `SELECT id, status, actor, output_schema_json, output_schema_retries, spend_limit_usd, baseline_entry_id, pi_progress_json, prompt_pending, agent_seg_started_at, billing_model, billing_key_scope
         FROM runs WHERE id = ?1 LIMIT 1`,
      runId,
    ).one();
    tracker = rehydrateTracker(t, runRow);
  }
  tracker = tracker!;

  // The slot before anything changes: a 429 here leaves the run paused and its tracker as it was (#1444).
  if (!tracker.slotAcquired) {
    const slot = await tenantStub.acquireSlot(runId, cfg.id, SLOT_LEASE_TTL_MS);
    if (tracker.needsLegacyDefault) await pinLegacyModel(t, tracker, t.host.getConfig(), slot.defaultModel);
    tracker.slotAcquired = true;
    tracker.slotExpiresAt = Date.now() + SLOT_LEASE_TTL_MS;
  }

  tracker.pausedForInput = false;
  if (reattach) t.activeTracker = tracker;
  if (!tracker.watchPromise && t.harness.isActive()) {
    t.trackSubmissionSettlement(tracker, t.host.hasEventSubscribers());
  }

  t.host.setActiveRunId(runId);
  // MONEY: a new running segment opens here (answer or pi-owned expiry) unless a sibling tool is still parked; the marker is durable with the status flip.
  tracker.agentSegStartedAt = runHasParkedWaits(t, runId) ? null : Date.now();
  t.host.ctx.storage.sql.exec(
    `UPDATE runs SET status = 'running', agent_seg_started_at = ?2 WHERE id = ?1`,
    runId,
    tracker.agentSegStartedAt,
  );
  t.host.recordAndBroadcastEvent(runId, "run_resumed", {
    runId: runId,
    inputId: inputId,
  });
}

export async function respondToInput(t: Engine, inputRow: {
      id: string;
      run_id: string;
      tool_call_id: string;
      kind: "approval" | "question";
      status: string;
      prompt_json: string | null;
      pending_turn_json: string | null;
      expires_at: number;
    }, body?: { approved?: boolean; answer?: unknown; wait?: boolean; actor?: string; message?: string }, trustedResponder = false): Promise<RunRecord> {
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

  await t.ensureStarted();
  const tracker = getOrRehydrateActiveTracker(t);
  if (tracker?.runId !== inputRow.run_id) throw new ApiError(409, "run_changed", "The run owning this input is no longer active");
  const cfg = { ...t.host.getConfig(), model: tracker.billingModel, keyScope: tracker.billingKeyScope };
  await refreshModels(t, cfg);
  await t.ensureRoot(cfg);
  await ensureMcpExtensionReady(t, cfg);

  // One answer at a time per input: the input stays pending until pi holds the answer (below).
  if (t.answeringInputs.has(inputRow.id)) {
    throw new ApiError(409, "input_answer_in_progress", "An answer to this input is being delivered");
  }
  t.answeringInputs.add(inputRow.id);
  try {
    const answeredAt = Date.now();
    const newStatus = approved ? "answered" : "denied";

    // The concurrency slot is taken back first (#1444). At the tenant's limit this throws 429 and the input stays
    // pending, so the same answer can be sent again; nothing is marked resolved that pi never received.
    await resumeRunAfterInput(t, inputRow.run_id, inputRow.id, cfg);

    const wait = body?.wait !== undefined ? Boolean(body.wait) : true;
    const settlement = wait ? t.host.waitForRunSettlement(inputRow.run_id) : undefined;

    // pi stores the signal durably under the input's key; a repeat after an eviction returns `duplicate`.
    const delivery = await t.harness.signal(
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
    const updated = t.host.ctx.storage.sql.exec(
      `UPDATE inputs SET status = ?1, answer_json = ?2, pending_turn_json = NULL WHERE id = ?3 AND status = 'pending'`,
      newStatus,
      JSON.stringify(body?.answer ?? approved),
      inputRow.id,
    );
    if (updated.rowsWritten) {
      t.host.recordAndBroadcastEvent(inputRow.run_id, "input_resolved", {
        id: inputRow.id,
        status: newStatus,
      });
    }
    await reattachActiveTracker(t);

    if (!wait) {
      return t.host.materializeRunRecord(inputRow.run_id);
    }
    await settlement!;
    return t.host.materializeRunRecord(inputRow.run_id);
  } finally {
    t.answeringInputs.delete(inputRow.id);
  }
}

export async function abortRuns(t: Engine, body?: { keepQueued?: boolean; supersedeInputs?: boolean; failWith?: { code: string; message: string } }): Promise<{
    aborted: true;
    cancelledRunIds: string[];
  }> {
  const cancelledRunIds: string[] = [];
  const inputStatus = body?.supersedeInputs ? "superseded" : "cancelled";
  const reasonText = body?.supersedeInputs
    ? "Not answered: the user sent a new message instead (next)."
    : "Cancelled by the application before anyone answered.";
  const errorObj = body?.failWith
    ? body.failWith
    : body?.supersedeInputs
      ? { code: "superseded", message: "Superseded by a new message" }
      : { code: "cancelled", message: "Cancelled via abort" };
  // `failWith`: the open runs end `failed` with that error (the stalled-run backstop), not `cancelled`.
  const endStatus = body?.failWith ? "failed" : "cancelled";

  // A background client call can outlive the run that issued it. An interrupt cancels it too.
  t.host.ctx.storage.sql.exec(
    `UPDATE inputs SET status = ?1 WHERE status = 'pending' AND pending_turn_json IS NULL AND json_extract(prompt_json, '$.background') = 1`,
    inputStatus,
  );
  const activeOrPaused = t.host.ctx.storage.sql
    .exec<{ id: string; actor: string | null; billing_model: string | null; config_hash: string | null; prompt_pending: number }>(
      `SELECT id, actor, billing_model, config_hash, prompt_pending FROM runs WHERE status IN ('running', 'input_required')`,
    )
    .toArray();

  const pendingByRun = new Map<
    string,
    Array<{ id: string; tool_call_id: string; prompt_json: string | null }>
  >();

  // Update pending inputs BEFORE harness.abort() so handleInputCancelled never clobbers 'superseded'
  for (const row of activeOrPaused) {
    const pendingInputs = t.host.ctx.storage.sql
      .exec<{ id: string; tool_call_id: string; prompt_json: string | null }>(
        `SELECT id, tool_call_id, prompt_json FROM inputs WHERE run_id = ?1 AND status = 'pending'`,
        row.id,
      )
      .toArray();
    pendingByRun.set(row.id, pendingInputs);
    t.host.ctx.storage.sql.exec(
      `UPDATE inputs SET status = ?1, pending_turn_json = NULL WHERE run_id = ?2 AND status = 'pending'`,
      inputStatus,
      row.id,
    );
  }

  // V2-L76. Start cancellation before waiting for Pi to unwind: an inline send_message
  // can itself be waiting for one of these runs. Only launch records confer ownership.
  const children = activeOrPaused.flatMap(({ id }) => t.host.ctx.storage.sql
    .exec<{ agentId: string; runId: string }>(
      `SELECT c.child_agent_id AS agentId, r.run_id AS runId
         FROM child_runs r JOIN children c ON c.id = r.handle_id WHERE r.parent_run_id = ?`, id,
    ).toArray());
  const cancelling = mapWithConcurrency(children, 6, link =>
    cancelChildRun(t.host.env, t.host.getConfig().tenantId, link.agentId, link.runId));
  // V2-L96, V2-L98. Opening Pi can place a queued prompt even after we
  // acknowledged its receipt. Mark the tracker aborted before either recovery path.
  if (!t.activeTracker && activeOrPaused.length && (!t.harness.isOpen() || activeOrPaused.some(row => row.prompt_pending))) {
    getOrRehydrateActiveTracker(t);
  }
  const stoppedRunId = await stopActiveTrackerForAbort(t);
  if (stoppedRunId) cancelledRunIds.push(stoppedRunId);

  await t.ensureStarted();
  if (!stoppedRunId) {
    await stopActiveTrackerForAbort(t);
  }
  // V2-L44. Pi marks cancelled tasks abort_requested, indistinguishable from tasks
  // started only to abort. Preserve an uncheckpointed start before losing that evidence.
  if (t.activeTracker?.usage.firstToolMs !== undefined) {
    t.host.ctx.storage.sql.exec(
      `UPDATE runs SET usage_json = json_insert(usage_json, '$.firstToolMs', ?1)
        WHERE id = ?2 AND status = 'running' AND json_type(usage_json, '$.firstToolMs') IS NULL`,
      t.activeTracker.usage.firstToolMs, t.activeTracker.runId,
    );
  }
  if (body?.keepQueued && t.activeTracker) {
    await t.harness.abort(t.activeTracker.runId).catch(() => {});
  } else {
    await t.harness.abort().catch(() => {});
  }

  // MONEY: the abort listener registers before the stream reports usage. Drain both before closing the row.
  while (t.activeBillingWork.size > 0) await Promise.all([...t.activeBillingWork]);

  const now = Date.now();
  const settledUnwatchedRunIds: string[] = [];
  for (const row of activeOrPaused) {
    const hadWatchPromise = Boolean(t.activeTracker?.runId === row.id && t.activeTracker.watchPromise);
    if (!cancelledRunIds.includes(row.id)) cancelledRunIds.push(row.id);
    const pendingInputs = pendingByRun.get(row.id) ?? [];
    await finalizeAbortedInputs(t, row.id, pendingInputs, reasonText);
    for (const inp of pendingInputs) {
      t.host.recordAndBroadcastEvent(row.id, "input_resolved", {
        id: inp.id,
        status: inputStatus,
      });
    }
    // MONEY: close the segment with the terminal transition, after all interrupted usage landed.
    const usage = closedSegmentUsage(t.host.ctx.storage.sql, row.id, now);
    const res = t.host.ctx.storage.sql.exec(
      `UPDATE runs SET status = ?4, error_json = ?1, ended_at = ?2,
              usage_json = COALESCE(?5, usage_json), agent_seg_started_at = NULL
        WHERE id = ?3 AND status IN ('running', 'input_required')`,
      JSON.stringify(errorObj),
      now,
      row.id,
      endStatus,
      usage,
    );
    if (res.rowsWritten > 0) {
      t.host.recordTerminalRunAnalytics(row.id);
      if (endStatus === "failed") t.host.recordAndBroadcastEvent(row.id, "run_failed", { runId: row.id, error: errorObj });
      else t.host.recordAndBroadcastEvent(row.id, "run_cancelled", { runId: row.id });
      finishRunObservations(t, {
        runId: row.id, status: endStatus, errorCode: errorObj.code, errorMessage: errorObj.message,
        actor: row.actor ?? undefined, model: row.billing_model ?? undefined, configHash: row.config_hash ?? undefined,
      });
    }
    if (t.activeTracker?.runId === row.id && !t.activeTracker.watchPromise) {
      const parkedTracker = t.activeTracker;
      parkedTracker.settled = true;
      if (parkedTracker.slotAcquired) {
        parkedTracker.slotAcquired = false;
        const cfg = t.host.readConfigOrNull();
        if (cfg) {
          await getTenantStub(t.host.env, cfg.tenantId)
            .releaseSlot(row.id)
            .catch((err: unknown) => {
              console.warn("concurrency slot release failed", row.id, err instanceof Error ? err.message : String(err));
            });
        }
      }
      t.activeTracker = null;
      if (t.host.getActiveRunId() === row.id) {
        t.host.setActiveRunId(null);
      }
    }
    if (!hadWatchPromise && res.rowsWritten > 0) {
      settledUnwatchedRunIds.push(row.id);
    }
    t.host.notifyRunWaiters(row.id);
  }

  if (!body?.keepQueued) {
    const queuedRows = t.host.ctx.storage.sql
      .exec<{ id: string }>(`SELECT id FROM runs WHERE status = 'queued'`)
      .toArray();
    for (const qr of queuedRows) {
      if (!cancelledRunIds.includes(qr.id)) cancelledRunIds.push(qr.id);
      // A queued turn may hold the slot its admission took (a 10-minute lease). Its release is recorded with the
      // cancellation and retried until it lands, also after a restart (#1444). Releasing a run that holds no lease
      // is a no-op.
      const updated = t.host.ctx.storage.transactionSync(() => {
        const res = t.host.ctx.storage.sql.exec(
          `UPDATE runs SET status = 'cancelled', error_json = ?1, ended_at = ?2 WHERE id = ?3`,
          JSON.stringify(errorObj),
          now,
          qr.id,
        );
        t.host.alarmJobs.pushSync({
          id: `${SLOT_RELEASE_JOB_FN}:${qr.id}`,
          fn: SLOT_RELEASE_JOB_FN,
          time: now,
          payload: { runId: qr.id },
          retry: "retry",
        });
        return res;
      });
      if (updated.rowsWritten > 0) t.host.recordTerminalRunAnalytics(qr.id);
      t.host.recordAndBroadcastEvent(qr.id, "run_cancelled", { runId: qr.id });
      t.host.notifyRunWaiters(qr.id);
    }
  }

  if (!body?.keepQueued) await t.host.alarmJobs.rearm();
  await t.reconcileTerminalRuns();
  for (const id of settledUnwatchedRunIds) {
    t.host.onRunSettled?.(id);
  }
  await cancelling;
  return { aborted: true, cancelledRunIds };
}
