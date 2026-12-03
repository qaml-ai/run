import * as Effect from "effect/Effect";
import { randomId } from "../crypto.ts";
import { needsHeaderSealing } from "../lib/tool-header-seal.ts";
import type { PiAgentEngine } from "../pi/agent-engine.ts";
import { MAX_OUTPUT_SCHEMA_RETRIES } from "../pi/output-grader.ts";
import { normalizeRunOutcome } from "../pi/run-outcome.ts";
import { closeRunAgentSegmentSql } from "../pi/settlement-outbox.ts";
import { parseRunFiles } from "../run-files.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { getTenantStub } from "../tenant-do.ts";
import { ApiError, emptyUsage, extractApiError, type AgentConfig, type Env, type RunFile, type RunRecord, type StartRunHints, type StartRunInput } from "../types.ts";

interface RunQueueHost {
  env: Env;
  sql(): SqlStorage;
  isDeleting(): boolean;
  sqlReady(): boolean;
  storageGeneration(): number;
  preRunHints: Map<string, StartRunHints & { refreshSlot?: boolean }>;
  activeRunId(): string | null;
  setActiveRunId(id: string | null): void;
  drain(): Promise<void> | null;
  setDrain(work: Promise<void> | null): void;
  startDrain(): Promise<void>;
  executeSingleRunWithLease: AgentRunQueue["executeSingleRunWithLease"];
  assertNotForkSeeding(): void;
  readConfigOrNull(): AgentConfig | null;
  requireConfig(): AgentConfig;
  sealStoredHeaders(): Promise<void>;
  ensurePiEngine(): PiAgentEngine;
  waitForRunSettlement(runId: string): Promise<RunRecord>;
  notifyRunWaiters(runId: string): void;
  releaseUnusedPreacquiredHint(tenantId: string, hints?: StartRunHints): void;
  materializeRunRecord(runId: string): RunRecord;
  followerIdsFor(runId: string): string[];
  finalizeFollowers(run: RunRecord, runIds: string[]): void;
  logRunLifecycle(runId: string, event: string, code?: string): void;
  runActor(runId: string): string | undefined;
  runSpendLimit(runId: string): number | null;
  runOutputSchemaRetries(runId: string): number | null;
  noteNewWatch(): void;
  broadcastEphemeralEvent(runId: string, type: string, data: Record<string, unknown>): void;
  recordAndBroadcastEvent(runId: string, type: string, data: Record<string, unknown>): void;
  recordTerminalRunAnalytics(runId: string, defaultModel?: string): void;
  transactionSync(operation: () => void): void;
  scheduleNextAlarm(): Promise<void>;
  waitUntil(work: Promise<unknown>): void;
}

export class AgentRunQueue {
  private readonly host: RunQueueHost;

  constructor(host: RunQueueHost) {
    this.host = host;
  }

  async enqueueOrRunPi(
    body: StartRunInput,
    hints?: StartRunHints,
    sessionBudgetUsd?: number,
  ): Promise<RunRecord> {
    this.host.assertNotForkSeeding();
    if (this.host.isDeleting()) {
      throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
    }
    // A run is the read that seals a config from before header sealing (awaited only when there is something to seal).
    const unsealed = this.host.readConfigOrNull();
    if (unsealed && needsHeaderSealing(this.host.env, unsealed)) await this.host.sealStoredHeaders();
    const cfg = this.host.requireConfig();
    const prompt = String(body.prompt ?? "");
    const whileRunning = body.whileRunning === "steer" ? "steer" : "queue";
    const wait = body.wait !== undefined ? Boolean(body.wait) : true;
    // 0 = unlimited turns (stored in NOT NULL max_steps column for backwards-compatible DO SQLite schema);
    // explicit positive maxSteps still enforces a per-run turn cap (any positive integer).
    const parsedMaxSteps =
      body.maxSteps !== undefined && body.maxSteps !== null ? Number(body.maxSteps) : Number.NaN;
    const maxSteps = Number.isFinite(parsedMaxSteps)
      ? Math.max(1, Math.trunc(parsedMaxSteps))
      : 0;
    const spendLimitUsd = body.spendLimitUsd;
    if (spendLimitUsd !== undefined && (!Number.isFinite(spendLimitUsd) || spendLimitUsd < 0)) {
      throw new ApiError(400, "invalid_spend_limit", "spendLimitUsd must be a finite non-negative number");
    }
    if (spendLimitUsd !== undefined && whileRunning === "steer") {
      throw new ApiError(400, "invalid_spend_limit", "A run with a spend limit must use whileRunning: queue");
    }
    const actor = body.actor;
    if (actor !== undefined && (typeof actor !== "string" || !actor.trim() || actor.length > 200)) {
      throw new ApiError(400, "invalid_actor", "actor must be a non-empty string of at most 200 characters");
    }
    const rawRetries = body.outputSchemaRetries;
    if (
      rawRetries !== undefined &&
      rawRetries !== null &&
      (typeof rawRetries !== "number" || !Number.isInteger(rawRetries) || rawRetries < 0 || rawRetries > MAX_OUTPUT_SCHEMA_RETRIES)
    ) {
      throw new ApiError(
        400,
        "invalid_output_schema_retries",
        `outputSchemaRetries must be an integer from 0 to ${MAX_OUTPUT_SCHEMA_RETRIES}`,
      );
    }
    const outputSchemaRetries = rawRetries ?? null;
    const outcome = normalizeRunOutcome(body.outcome);
    if (outcome && whileRunning === "steer") {
      throw new ApiError(400, "invalid_outcome", "A run with an outcome must use whileRunning: queue");
    }
    const idempotencyKey = body.idempotencyKey?.trim() || null;

    if (idempotencyKey) {
      const existing = this.host.sql()
        .exec<{ id: string }>(
          `SELECT id FROM runs WHERE idempotency_key = ?1 LIMIT 1`,
          idempotencyKey,
        )
        .toArray();
      if (existing[0]) {
        this.host.releaseUnusedPreacquiredHint(cfg.tenantId, hints);
        if (wait) {
          return this.host.waitForRunSettlement(existing[0].id);
        }
        return this.host.materializeRunRecord(existing[0].id);
      }
    }

    const files = parseRunFiles(body.files);
    if (files.length > 0 && (whileRunning === "steer" || !cfg.lineage)) {
      throw new ApiError(400, "invalid_attachments", "Attachments require a queued turn and a configured repository");
    }

    const engine = this.host.ensurePiEngine();
    const keyScope = (body.keyScope !== undefined ? body.keyScope : cfg.keyScope)?.trim() || null;
    try {
      await engine.assertRunAdmission(cfg, keyScope, hints);
    } catch (error) {
      this.host.releaseUnusedPreacquiredHint(cfg.tenantId, hints);
      throw error;
    }

    // A steer with `supersedeInputs: false` while the turn is parked on a pending input (a client tool call or an
    // approval) joins that turn instead of superseding it: pi places it after the current tool round, so the model
    // reads it after the tool result, in the same run.
    const parked =
      whileRunning === "steer" && body.supersedeInputs === false && !engine.hasActiveRunningTurn() ? engine.pausedInputRun() : null;
    const activeRunId = this.host.activeRunId();
    const steerTarget =
      whileRunning === "steer" &&
      activeRunId &&
      engine.hasActiveRunningTurn() &&
      keyScope === engine.getActiveKeyScope() &&
      actor === engine.getActiveActor()
        ? activeRunId
        : parked && keyScope === parked.keyScope && actor === parked.actor
          ? parked.runId
          : null;
    // Mid-turn steer into an active (or parked) Pi turn
    if (steerTarget) {
      this.host.releaseUnusedPreacquiredHint(cfg.tenantId, hints);
      const targetRunId = steerTarget;
      const steerRunId = randomId("run", 8);
      await getTenantStub(this.host.env, cfg.tenantId).admitAbuseRun(steerRunId);
      const now = Date.now();

      this.host.sql().exec(
        `INSERT INTO runs (id, idempotency_key, status, while_running, prompt, batched_into, text, usage_json, max_steps, started_at, ended_at, spend_limit_usd, actor)
         VALUES (?1, ?2, ?3, 'steer', ?4, ?5, '', ?6, ?7, ?8, ?9, ?10, ?11)`,
        steerRunId,
        idempotencyKey,
        wait ? "running" : "completed",
        prompt,
        targetRunId,
        JSON.stringify(emptyUsage()),
        maxSteps,
        now,
        wait ? null : now,
        null,
        actor ?? null,
      );
      this.host.logRunLifecycle(steerRunId, "run_queued");

      await engine.steerActiveRun(prompt, steerRunId, actor);

      if (!wait) {
        this.host.logRunLifecycle(steerRunId, "run_completed");
        return this.host.materializeRunRecord(steerRunId);
      }

      const settledTarget = await this.host.waitForRunSettlement(targetRunId);
      this.host.sql().exec(
        `UPDATE runs SET status = ?1, text = ?2, output_json = ?3, ended_at = ?4 WHERE id = ?5`,
        settledTarget.status,
        settledTarget.text,
        JSON.stringify(settledTarget.output),
        Date.now(),
        steerRunId,
      );
      this.host.logRunLifecycle(steerRunId, `run_${settledTarget.status}`, settledTarget.error?.code);
      return this.host.materializeRunRecord(steerRunId);
    }

    const runId = hints?.runId ?? randomId("run", 8);
    // The Worker's authorizeAndPrepareRun admits a run it prepared; anything else is admitted here.
    if (!(hints?.runAdmitted && hints.runId === runId)) await getTenantStub(this.host.env, cfg.tenantId).admitAbuseRun(runId);

    // Supersede parked input_required runs unless explicitly suppressed
    if (body.supersedeInputs !== false) {
      const closedIds = await engine.supersedePendingInputRuns(actor);
      for (const closedId of closedIds) {
        const followers = this.host.followerIdsFor(closedId);
        if (followers.length > 0) {
          this.host.finalizeFollowers(this.host.materializeRunRecord(closedId), followers);
          for (const fid of followers) this.host.notifyRunWaiters(fid);
        }
      }
    }

    if (hints) {
      // A turn waiting behind another one takes its default and credentials when it can actually start.
      const batchWindow = cfg.queue.mode === "batch" && cfg.queue.windowMs > 0 && spendLimitUsd == null && actor == null && !outcome;
      const waiting = requestsDefaultModel(cfg.model) && (batchWindow || this.host.sql().exec(
        "SELECT 1 FROM runs WHERE status IN ('queued', 'running', 'input_required') AND batched_into IS NULL LIMIT 1",
      ).toArray().length > 0);
      this.host.preRunHints.set(runId, waiting
        ? { runId, preacquiredSlot: hints.preacquiredSlot, refreshSlot: true }
        : hints);
    }

    const now = Date.now();
    this.host.transactionSync(() => {
      this.host.sql().exec(
        `INSERT INTO runs (id, idempotency_key, status, while_running, prompt, output_schema_json, text, usage_json, max_steps, started_at, spend_limit_usd, actor, output_schema_retries, billing_key_scope, origin_json, outcome_json, session_budget_usd)
         VALUES (?1, ?2, 'queued', ?3, ?4, ?5, '', ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`,
        runId,
        idempotencyKey,
        whileRunning,
        prompt,
        body.outputSchema ? JSON.stringify(body.outputSchema) : null,
        JSON.stringify(emptyUsage()),
        maxSteps,
        now,
        spendLimitUsd ?? null,
        actor ?? null,
        outputSchemaRetries,
        keyScope,
        body.origin ? JSON.stringify(body.origin) : null,
        outcome ? JSON.stringify({ ...outcome, evaluations: [] }) : null,
        sessionBudgetUsd ?? null,
      );
      if (body.channelWatch) {
        if (body.channelWatch.tenantId !== cfg.tenantId) throw new ApiError(403, "forbidden", "A channel may only watch its own tenant's runs");
        this.host.noteNewWatch();
        this.host.sql().exec(
          `INSERT INTO channel_run_watches (run_id, channel_id, tenant_id, created_at, stream) VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(run_id) DO NOTHING`,
          runId, body.channelWatch.channelId, body.channelWatch.tenantId, now, body.channelWatch.stream ? 1 : 0,
        );
      }
      if (files.length > 0) {
        this.host.sql().exec(
          `INSERT INTO run_files (run_id, files_json) VALUES (?1, ?2)`,
          runId,
          JSON.stringify({ lineage: cfg.lineage, files }),
        );
      }
    });

    this.host.broadcastEphemeralEvent(runId, "run_queued", {
      runId,
      queueMode: cfg.queue.mode,
    });

    const generation = this.host.storageGeneration();
    const settlement = wait ? this.host.waitForRunSettlement(runId) : undefined;
    await this.host.scheduleNextAlarm();
    if (this.host.storageGeneration() !== generation) {
      if (settlement) return settlement;
      throw new ApiError(409, "agent_deleting", "The agent was deleted while queuing the run");
    }
    this.host.waitUntil(this.host.startDrain());
    return settlement ?? this.host.materializeRunRecord(runId);
  }

  async drainRunQueue(): Promise<void> {
    if (this.host.isDeleting() || !this.host.sqlReady() || this.host.drain() || this.host.activeRunId()) return;
    const drain = Effect.runPromise(this.drain());
    this.host.setDrain(drain);
    try {
      await drain;
    } finally {
      this.host.setDrain(null);
      if (!this.host.isDeleting() && this.host.sqlReady()) {
        await this.host.scheduleNextAlarm().catch(() => {});
      }
    }
  }

  private readonly drain = Effect.fn("AgentRuns.drain")(function*(this: AgentRunQueue) {
    while (!this.host.isDeleting() && this.host.sqlReady()) {
      const openRun = this.host.sql()
        .exec<{ status: string }>(
          `SELECT status FROM runs WHERE status IN ('running', 'input_required') AND batched_into IS NULL LIMIT 1`,
        )
        .toArray()[0];
      if (openRun) {
        if (openRun.status === "running") yield* Effect.promise(() => this.host.ensurePiEngine().ensureStarted());
        break;
      }
      const cfg = this.host.readConfigOrNull();
      if (!cfg) break;
      const readQueued = () =>
        this.host.sql()
          .exec<{
            id: string;
            prompt: string;
            output_schema_json: string | null;
            max_steps: number;
            billing_key_scope: string | null;
            spend_limit_usd: number | null;
            actor: string | null;
            has_outcome: number;
          }>(
            `SELECT id, prompt, output_schema_json, max_steps, spend_limit_usd, actor, billing_key_scope, outcome_json IS NOT NULL AS has_outcome FROM runs WHERE status = 'queued' ORDER BY started_at ASC`,
          )
          .toArray();
      let queued = readQueued();
      if (queued.length === 0) break;
      const canBatch = (run: (typeof queued)[number]) =>
        run.spend_limit_usd === null && run.actor === null && !run.has_outcome;
      if (canBatch(queued[0]!) && cfg.queue.mode === "batch" && cfg.queue.windowMs > 0) {
        yield* Effect.sleep(Math.min(cfg.queue.windowMs, 5_000));
        if (this.host.isDeleting() || !this.host.sqlReady()) break;
        queued = readQueued();
        if (queued.length === 0) break;
      }
      const primary = queued[0]!;
      const firstIndividual = queued.findIndex((run) => !canBatch(run) || run.billing_key_scope !== primary.billing_key_scope);
      const joining =
        cfg.queue.mode === "batch" && firstIndividual !== 0
          ? queued.slice(1, firstIndividual === -1 ? undefined : firstIndividual)
          : [];
      if (joining.length > 0) {
        for (const f of joining) {
          const followerHints = this.host.preRunHints.get(f.id);
          if (followerHints) {
            this.host.preRunHints.delete(f.id);
            this.host.releaseUnusedPreacquiredHint(cfg.tenantId, followerHints);
          }
        }
        this.host.transactionSync(() => {
          for (const f of joining) {
            this.host.sql().exec(
              `UPDATE runs SET status = 'running', batched_into = ?1 WHERE id = ?2`,
              primary.id,
              f.id,
            );
          }
        });
      }
      // The batch is what is stored, not what this isolate gathered (#1444): a leader still queued after a restart
      // (one during its slot acquisition) keeps the followers assigned to it then, with their prompts and files.
      const followers = this.host.sql()
        .exec<{ id: string; prompt: string }>(
          `SELECT id, prompt FROM runs WHERE batched_into = ?1 AND status = 'running' AND coalesce(while_running, '') <> 'steer' ORDER BY started_at ASC, rowid ASC`,
          primary.id,
        )
        .toArray();
      const combinedPrompt =
        followers.length > 0
          ? [primary.prompt, ...followers.map((f) => f.prompt)].join("\n\n")
          : primary.prompt;
      yield* Effect.promise(() => this.host.executeSingleRunWithLease(
        primary.id,
        combinedPrompt,
        primary.output_schema_json
          ? (JSON.parse(primary.output_schema_json) as Record<string, unknown>)
          : null,
        primary.max_steps,
        primary.billing_key_scope,
        followers.map((f) => f.id),
      ));
    }
  });

  async executeSingleRunWithLease(
    runId: string,
    prompt: string,
    outputSchema: Record<string, unknown> | null,
    maxSteps: number,
    keyScope: string | null,
    batchedFollowerIds: string[],
  ): Promise<void> {
    const cfg = this.host.requireConfig();
    const tenantStub = getTenantStub(this.host.env, cfg.tenantId);

    let slotAcquired = false;
    this.host.setActiveRunId(runId);
    let hints = this.host.preRunHints.get(runId);
    this.host.preRunHints.delete(runId);

    try {
      slotAcquired = hints?.preacquiredSlot ?? false;
      if (!slotAcquired || hints?.refreshSlot) {
        try {
          const slot = hints?.refreshSlot
            ? await tenantStub.acquireSlot(runId, cfg.id, undefined, { keyScope })
            : await tenantStub.acquireSlot(runId, cfg.id);
          hints = {
            ...hints,
            defaultModel: slot.defaultModel,
            prefetchedBalanceUsd: slot.balanceUsd,
            prefetchedProvider: slot.prefetchedProvider ?? hints?.prefetchedProvider,
          };
          slotAcquired = true;
        } catch (error) {
          if (!slotAcquired || extractApiError(error)?.status !== 429) throw error;
          // This turn was admitted before it queued. Its lease can expire while waiting.
          hints = undefined;
        }
      }

      const files: Array<{ lineage: string; file: RunFile }> = [];
      for (const id of [runId, ...batchedFollowerIds]) {
        const row = this.host.sql()
          .exec<{ files_json: string }>(`SELECT files_json FROM run_files WHERE run_id = ?1`, id)
          .toArray()[0];
        if (!row) continue;
        const queued = JSON.parse(row.files_json) as { lineage: string; files: RunFile[] };
        for (const file of queued.files) files.push({ lineage: queued.lineage, file });
      }

      const handedOffSlot = slotAcquired;
      slotAcquired = false; // Ownership transferred to PiAgentEngine.executeRun
      const finalRecord = await this.host.ensurePiEngine().executeRun({
        runId,
        prompt,
        actor: this.host.runActor(runId),
        files,
        outputSchema,
        maxSteps: maxSteps > 0 ? maxSteps : undefined,
        spendLimitUsd: this.host.runSpendLimit(runId),
        outputSchemaRetries: this.host.runOutputSchemaRetries(runId),
        keyScope,
        hints,
        slotAcquired: handedOffSlot,
      });

      this.host.finalizeFollowers(finalRecord, batchedFollowerIds);
    } catch (err) {
      if (slotAcquired) {
        await tenantStub.releaseSlot(runId).catch((releaseErr: unknown) => {
          console.warn("concurrency slot release failed", runId, releaseErr instanceof Error ? releaseErr.message : String(releaseErr));
        });
      }
      const apiErr = extractApiError(err);
      const code = apiErr ? apiErr.code : "run_failed";
      const message = apiErr ? apiErr.message : err instanceof Error ? err.message : String(err);
      let didFinish = false;
      this.host.transactionSync(() => {
        closeRunAgentSegmentSql(this.host.sql(), runId);
        const updated = this.host.sql().exec(
          `UPDATE runs SET status = 'failed', error_json = ?1, ended_at = ?2
           WHERE id = ?3 AND status IN ('queued', 'running')`,
          JSON.stringify({ code, message }),
          Date.now(),
          runId,
        );
        if (updated.rowsWritten > 0) {
          didFinish = true;
          this.host.recordAndBroadcastEvent(runId, "run_failed", { runId, error: { code, message } });
        }
      });
      if (didFinish) this.host.recordTerminalRunAnalytics(runId, hints?.defaultModel);
      const failedRecord = this.host.materializeRunRecord(runId);
      this.host.finalizeFollowers(failedRecord, batchedFollowerIds);
    } finally {
      if (this.host.activeRunId() === runId) {
        this.host.setActiveRunId(null);
      }
      this.host.notifyRunWaiters(runId);
      for (const fid of batchedFollowerIds) {
        this.host.notifyRunWaiters(fid);
      }
    }
  }
}
