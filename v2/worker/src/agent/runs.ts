import { toApiError } from "../effect/errors.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { randomId } from "../crypto.ts";
import { needsHeaderSealing } from "../lib/tool-header-seal.ts";
import type { PiAgentEngine } from "../pi/agent-engine.ts";
import { MAX_OUTPUT_SCHEMA_RETRIES, type OutputGrade } from "../pi/output-grader.ts";
import { normalizeRunOutcome, runOutcomeView } from "../pi/run-outcome.ts";
import { closeRunAgentSegmentSql } from "../pi/settlement-outbox.ts";
import { parseRunFiles } from "../run-files.ts";
import { requestsDefaultModel } from "../starter-credit.ts";
import { getTenantStub } from "../tenant-do.ts";
import {
  ApiError, emptyUsage, extractApiError, type AgentConfig, type Env, type PendingInputView, type RunFile,
  type RunRecord, type RunStatus, type RunUsage, type StartRunHints, type StartRunInput, type ToolCallSummary,
} from "../types.ts";

export const isRunSpendLimit = Schema.is(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)));

const isRunActor = Schema.is(Schema.String.check(
  Schema.isMaxLength(200), Schema.makeFilter((actor) => actor.trim().length > 0),
));
const isOutputSchemaRetries = Schema.is(Schema.NullishOr(Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: MAX_OUTPUT_SCHEMA_RETRIES }),
)));

export function hasQueuedRun(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM runs WHERE status = 'queued' LIMIT 1").toArray().length > 0;
}

export function isTerminalRunStatus(status: string | null): status is "completed" | "failed" | "cancelled" {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export function isRunSettlement(status: string): boolean {
  return status === "input_required" || isTerminalRunStatus(status);
}

interface AgentRunHost {
  env: Env;
  sql(): SqlStorage;
  isDeleting(): boolean;
  sqlReady(): boolean;
  storageGeneration(): number;
  activeRunId(): string | null;
  setActiveRunId(id: string | null): void;
  executeSingleRunWithLease: AgentRuns["executeSingleRunWithLease"];
  assertNotForkSeeding(): void;
  readConfigOrNull(): AgentConfig | null;
  requireConfig(): AgentConfig;
  sealStoredHeaders(): Promise<void>;
  engine(): PiAgentEngine;
  getActiveOverlay(runId: string): ReturnType<PiAgentEngine["getActiveRunOverlay"]>;
  logRunLifecycle(runId: string, event: string, code?: string): void;
  addChannelWatch(
    runId: string, watcher: NonNullable<StartRunInput["channelWatch"]>, tenantId: string, now: number, stream: boolean,
  ): void;
  broadcastEphemeralEvent(runId: string, type: string, data: Record<string, unknown>): void;
  recordAndBroadcastEvent(runId: string, type: string, data: Record<string, unknown>): void;
  recordTerminalRunAnalytics(runId: string, defaultModel?: string): void;
  transactionSync(operation: () => void): void;
  scheduleNextAlarm(): Promise<void>;
  waitUntil(work: Promise<unknown>): void;
}

export function releaseSlotBestEffort(tenant: ReturnType<typeof getTenantStub>, runId: string): Promise<void> {
  return tenant.releaseSlot(runId).catch((error: unknown) => {
    console.warn("concurrency slot release failed", runId, error instanceof Error ? error.message : String(error));
  });
}

export class AgentRuns {
  private readonly host: AgentRunHost;
  private readonly runWaiters = new Map<string, Deferred.Deferred<RunRecord>>();
  readonly preRunHints = new Map<string, StartRunHints & { refreshSlot?: boolean }>();
  private queueDrain: Promise<void> | null = null;

  get pendingDrain(): Promise<void> | null {
    return this.queueDrain;
  }

  constructor(host: AgentRunHost) {
    this.host = host;
  }

  private readRunRowOrNull(runId: string) {
    const rows = this.host.sql()
      .exec<{
        id: string;
        actor: string | null;
        idempotency_key: string | null;
        status: string;
        batched_into: string | null;
        text: string;
        output_json: string | null;
        output_grade_json: string | null;
        outcome_json: string | null;
        tool_calls_json: string;
        files_changed_json: string;
        usage_json: string;
        error_json: string | null;
        started_at: number;
        ended_at: number | null;
      }>(
        `SELECT id, actor, idempotency_key, status, batched_into, text, output_json, output_grade_json, outcome_json,
                tool_calls_json, files_changed_json, usage_json, error_json, started_at, ended_at
         FROM runs WHERE id = ?1 LIMIT 1`, runId,
      )
      .toArray();
    return rows[0] ?? null;
  }

  findIdempotentRun(key: string): string | undefined {
    return this.host.sql().exec<{ id: string }>(
      "SELECT id FROM runs WHERE idempotency_key = ?1 LIMIT 1", key,
    ).toArray()[0]?.id;
  }

  hasOpenRuns(): boolean {
    return this.host.sql().exec(
      "SELECT 1 FROM runs WHERE status IN ('queued', 'running', 'input_required') LIMIT 1",
    ).toArray().length > 0;
  }

  materializeRunRecordOrNull(runId: string): RunRecord | null {
    const row = this.readRunRowOrNull(runId);
    if (!row) return null;
    const cfg = this.host.readConfigOrNull();
    if (!cfg) return null;
    return this.materializeRunRecordFromRow(row, cfg);
  }

  materializeRunRecord(runId: string): RunRecord {
    const row = this.readRunRowOrNull(runId);
    if (!row) throw new ApiError(404, "run_not_found", `Run '${runId}' not found`);
    const cfg = this.host.requireConfig();
    return this.materializeRunRecordFromRow(row, cfg);
  }

  private materializeRunRecordFromRow(
    row: NonNullable<ReturnType<AgentRuns["readRunRowOrNull"]>>,
    cfg: AgentConfig,
  ): RunRecord {
    const runId = row.id;

    const inputRows = this.host.sql()
      .exec<{
        id: string;
        run_id: string;
        tool_call_id: string;
        kind: "approval" | "question";
        prompt_json: string;
        status: PendingInputView["status"];
        expires_at: number;
      }>(`SELECT id, run_id, tool_call_id, kind, prompt_json, status, expires_at FROM inputs WHERE run_id = ?1 ORDER BY rowid ASC`, runId)
      .toArray();

    const inputs: PendingInputView[] = inputRows.map((ir) => ({
      id: ir.id,
      runId: ir.run_id,
      toolCallId: ir.tool_call_id,
      kind: ir.kind,
      prompt: JSON.parse(ir.prompt_json) as Record<string, unknown>,
      status: ir.status,
      expiresAt: ir.expires_at,
    }));

    const liveOverlay =
      row.status === "running" || row.status === "input_required"
        ? this.host.getActiveOverlay(runId)
        : null;

    return {
      id: row.id,
      agentId: cfg.id,
      ...(row.actor ? { actor: row.actor } : {}),
      idempotencyKey: row.idempotency_key,
      startedAt: row.started_at,
      ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
      status: row.status as RunStatus,
      text: liveOverlay ? liveOverlay.text : row.text,
      output: row.output_json ? JSON.parse(row.output_json) : null,
      ...(row.output_grade_json ? { outputGrade: JSON.parse(row.output_grade_json) as OutputGrade } : {}),
      ...(row.outcome_json ? { outcome: runOutcomeView(row.outcome_json) } : {}),
      batchedInto: row.batched_into,
      inputs,
      toolCalls: liveOverlay ? liveOverlay.toolCalls : (JSON.parse(row.tool_calls_json) as ToolCallSummary[]),
      filesChanged: liveOverlay ? liveOverlay.filesChanged : (JSON.parse(row.files_changed_json) as string[]),
      usage: liveOverlay ? liveOverlay.usage : (JSON.parse(row.usage_json) as RunUsage),
      error: row.error_json ? JSON.parse(row.error_json) : null,
    };
  }

  waitForRunSettlement(runId: string): Promise<RunRecord> {
    const current = this.materializeRunRecord(runId);
    if (isRunSettlement(current.status)) {
      return Promise.resolve(current);
    }
    let waiter = this.runWaiters.get(runId);
    if (!waiter) {
      waiter = Deferred.makeUnsafe<RunRecord>();
      this.runWaiters.set(runId, waiter);
    }
    return Effect.runPromise(Deferred.await(waiter));
  }

  notifyRunWaiters(runId: string): void {
    const waiter = this.runWaiters.get(runId);
    if (!waiter) return;
    this.runWaiters.delete(runId);
    const rec = this.materializeRunRecord(runId);
    Deferred.doneUnsafe(waiter, Effect.succeed(rec));
  }

  private readExecutionPolicy(runId: string) {
    const sql = this.host.sql();
    const row = sql.exec<{
      actor: string | null;
      spend_limit_usd: number | null;
      session_budget_usd: number | null;
      output_schema_retries: number | null;
    }>(
      `SELECT actor, spend_limit_usd, session_budget_usd, output_schema_retries FROM runs WHERE id = ?1`,
      runId,
    ).one();
    let limit = row.spend_limit_usd;
    // A queued session turn starts with the budget left by all earlier turns and never above its queued limit.
    if (row.session_budget_usd !== null) {
      const left = Math.max(0, row.session_budget_usd - this.lifetimeRunSpendUsd(runId));
      limit = limit === null ? left : Math.min(limit, left);
      // A run recovered after a restart keeps the limit it actually started with.
      if (limit !== row.spend_limit_usd) sql.exec("UPDATE runs SET spend_limit_usd = ?1 WHERE id = ?2", limit, runId);
    }
    return {
      actor: row.actor ?? undefined,
      spendLimitUsd: limit,
      outputSchemaRetries: row.output_schema_retries ?? null,
    };
  }

  /**
   * What every run of this agent has cost so far (`usage_json.costUsd`), apart from `exceptRunId`. All runs, not the
   * 64 `getRunState` lists; followers (`batched_into`) mirror their primary's usage and are not counted twice.
   */
  lifetimeRunSpendUsd(exceptRunId?: string): number {
    return Number(
      this.host.sql()
        .exec<{ cost: number | null }>(
          `SELECT SUM(COALESCE(json_extract(usage_json, '$.costUsd'), 0)) AS cost FROM runs
           WHERE batched_into IS NULL AND id IS NOT ?1`,
          exceptRunId ?? null,
        )
        .one().cost ?? 0,
    );
  }

  /** A channel turn's origin (who wrote, from which channel, verified or not), for the run's tool calls. */
  runOrigin(runId: string): Record<string, unknown> | undefined {
    if (!runId) return undefined;
    const raw = this.host.sql()
      .exec<{ origin_json: string | null }>("SELECT origin_json FROM runs WHERE id = ?1", runId)
      .toArray()[0]?.origin_json;
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
  }

  runActor(runId: string): string | undefined {
    return this.host.sql()
      .exec<{ actor: string | null }>("SELECT actor FROM runs WHERE id = ?1", runId)
      .toArray()[0]?.actor ?? undefined;
  }

  markFailed(runId: string, error: { code: string; message: string }, from: "queue" | "recovery"): boolean {
    const sql = this.host.sql();
    // MONEY: raw terminal writes must close the run's open agent-time segment first.
    closeRunAgentSegmentSql(sql, runId);
    const statuses = from === "queue" ? "('queued', 'running')" : "('running', 'input_required')";
    return sql.exec(
      `UPDATE runs SET status = 'failed', error_json = ?1, ended_at = ?2 WHERE id = ?3 AND status IN ${statuses}`,
      JSON.stringify(error), Date.now(), runId,
    ).rowsWritten > 0;
  }

  followerIdsFor(runId: string): string[] {
    return this.host.sql()
      .exec<{ id: string }>(
        "SELECT id FROM runs WHERE batched_into = ?1 AND status IN ('running', 'input_required')",
        runId,
      )
      .toArray()
      .map(({ id }) => id);
  }

  finalizeFollowers(primaryRecord: RunRecord, followerIds: string[]): void {
    for (const fid of followerIds) {
      this.host.sql().exec(
        `UPDATE runs
         SET status = ?1, batched_into = ?2, text = ?3, output_json = ?4, error_json = ?5, ended_at = ?6
         WHERE id = ?7`,
        primaryRecord.status,
        primaryRecord.id,
        primaryRecord.text,
        JSON.stringify(primaryRecord.output),
        primaryRecord.error ? JSON.stringify(primaryRecord.error) : null,
        primaryRecord.status === "input_required" ? null : Date.now(),
        fid,
      );
      if (primaryRecord.status !== "input_required") {
        this.host.logRunLifecycle(fid, `run_${primaryRecord.status}`, primaryRecord.error?.code);
      }
    }
  }

  settleFollowers(runId: string, primary?: RunRecord, beforeNotify?: (followerId: string) => void): void {
    const followerIds = this.followerIdsFor(runId);
    if (followerIds.length === 0) return;
    this.finalizeFollowers(primary ?? this.materializeRunRecord(runId), followerIds);
    for (const id of followerIds) {
      beforeNotify?.(id);
      this.notifyRunWaiters(id);
    }
  }

  releaseUnusedPreacquiredHint(tenantId: string, hints?: StartRunHints): void {
    if (hints?.preacquiredSlot && hints.runId) {
      this.host.waitUntil(releaseSlotBestEffort(getTenantStub(this.host.env, tenantId), hints.runId));
    }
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
    if (spendLimitUsd !== undefined && !isRunSpendLimit(spendLimitUsd)) {
      throw new ApiError(400, "invalid_spend_limit", "spendLimitUsd must be a finite non-negative number");
    }
    if (spendLimitUsd !== undefined && whileRunning === "steer") {
      throw new ApiError(400, "invalid_spend_limit", "A run with a spend limit must use whileRunning: queue");
    }
    const actor = body.actor;
    if (actor !== undefined && !isRunActor(actor)) {
      throw new ApiError(400, "invalid_actor", "actor must be a non-empty string of at most 200 characters");
    }
    if (!isOutputSchemaRetries(body.outputSchemaRetries)) {
      throw new ApiError(
        400,
        "invalid_output_schema_retries",
        `outputSchemaRetries must be an integer from 0 to ${MAX_OUTPUT_SCHEMA_RETRIES}`,
      );
    }
    const outputSchemaRetries = body.outputSchemaRetries ?? null;
    const outcome = normalizeRunOutcome(body.outcome);
    if (outcome && whileRunning === "steer") {
      throw new ApiError(400, "invalid_outcome", "A run with an outcome must use whileRunning: queue");
    }
    const idempotencyKey = body.idempotencyKey?.trim() || null;

    const existingRun = idempotencyKey ? this.findIdempotentRun(idempotencyKey) : undefined;
    if (existingRun !== undefined) {
      this.releaseUnusedPreacquiredHint(cfg.tenantId, hints);
      return wait ? this.waitForRunSettlement(existingRun) : this.materializeRunRecord(existingRun);
    }

    const files = parseRunFiles(body.files);
    if (files.length > 0 && (whileRunning === "steer" || !cfg.lineage)) {
      throw new ApiError(400, "invalid_attachments", "Attachments require a queued turn and a configured repository");
    }

    const engine = this.host.engine();
    const keyScope = (body.keyScope !== undefined ? body.keyScope : cfg.keyScope)?.trim() || null;
    try {
      await engine.assertRunAdmission(cfg, keyScope, hints);
    } catch (error) {
      this.releaseUnusedPreacquiredHint(cfg.tenantId, hints);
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
      this.releaseUnusedPreacquiredHint(cfg.tenantId, hints);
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
        return this.materializeRunRecord(steerRunId);
      }

      const settledTarget = await this.waitForRunSettlement(targetRunId);
      this.host.sql().exec(
        `UPDATE runs SET status = ?1, text = ?2, output_json = ?3, ended_at = ?4 WHERE id = ?5`,
        settledTarget.status,
        settledTarget.text,
        JSON.stringify(settledTarget.output),
        Date.now(),
        steerRunId,
      );
      this.host.logRunLifecycle(steerRunId, `run_${settledTarget.status}`, settledTarget.error?.code);
      return this.materializeRunRecord(steerRunId);
    }

    const runId = hints?.runId ?? randomId("run", 8);
    // The Worker's authorizeAndPrepareRun admits a run it prepared; anything else is admitted here.
    if (!(hints?.runAdmitted && hints.runId === runId)) await getTenantStub(this.host.env, cfg.tenantId).admitAbuseRun(runId);

    // Supersede parked input_required runs unless explicitly suppressed
    if (body.supersedeInputs !== false) {
      const closedIds = await engine.supersedePendingInputRuns(actor);
      for (const closedId of closedIds) this.settleFollowers(closedId);
    }

    if (hints) {
      // A turn waiting behind another one takes its default and credentials when it can actually start.
      const batchWindow = cfg.queue.mode === "batch" && cfg.queue.windowMs > 0 && spendLimitUsd == null && actor == null && !outcome;
      const waiting = requestsDefaultModel(cfg.model) && (batchWindow || this.host.sql().exec(
        "SELECT 1 FROM runs WHERE status IN ('queued', 'running', 'input_required') AND batched_into IS NULL LIMIT 1",
      ).toArray().length > 0);
      this.preRunHints.set(runId, waiting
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
        this.host.addChannelWatch(runId, body.channelWatch, cfg.tenantId, now, Boolean(body.channelWatch.stream));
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
    const settlement = wait ? this.waitForRunSettlement(runId) : undefined;
    await this.host.scheduleNextAlarm();
    if (this.host.storageGeneration() !== generation) {
      if (settlement) return settlement;
      throw new ApiError(409, "agent_deleting", "The agent was deleted while queuing the run");
    }
    this.host.waitUntil(this.drainRunQueue());
    return settlement ?? this.materializeRunRecord(runId);
  }

  async drainRunQueue(): Promise<void> {
    if (this.host.isDeleting() || !this.host.sqlReady() || this.queueDrain || this.host.activeRunId()) return;
    const drain = Effect.runPromise(this.drain());
    this.queueDrain = drain;
    try {
      await drain;
    } finally {
      this.queueDrain = null;
      if (!this.host.isDeleting() && this.host.sqlReady()) {
        await this.host.scheduleNextAlarm().catch(() => {});
      }
    }
  }

  private readonly drain = Effect.fn("AgentRuns.drain")(function*(this: AgentRuns) {
    while (!this.host.isDeleting() && this.host.sqlReady()) {
      const openRun = this.host.sql()
        .exec<{ status: string }>(
          `SELECT status FROM runs WHERE status IN ('running', 'input_required') AND batched_into IS NULL LIMIT 1`,
        )
        .toArray()[0];
      if (openRun) {
        if (openRun.status === "running") yield* this.host.engine().start().pipe(Effect.mapError(toApiError));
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
          const followerHints = this.preRunHints.get(f.id);
          if (followerHints) {
            this.preRunHints.delete(f.id);
            this.releaseUnusedPreacquiredHint(cfg.tenantId, followerHints);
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
    let hints = this.preRunHints.get(runId);
    this.preRunHints.delete(runId);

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
      const finalRecord = await this.host.engine().executeRun({
        runId,
        prompt,
        ...this.readExecutionPolicy(runId),
        files,
        outputSchema,
        maxSteps: maxSteps > 0 ? maxSteps : undefined,
        keyScope,
        hints,
        slotAcquired: handedOffSlot,
      });

      this.finalizeFollowers(finalRecord, batchedFollowerIds);
    } catch (err) {
      if (slotAcquired) {
        await releaseSlotBestEffort(tenantStub, runId);
      }
      const apiErr = extractApiError(err);
      const code = apiErr ? apiErr.code : "run_failed";
      const message = apiErr ? apiErr.message : err instanceof Error ? err.message : String(err);
      let didFinish = false;
      this.host.transactionSync(() => {
        if (this.markFailed(runId, { code, message }, "queue")) {
          didFinish = true;
          this.host.recordAndBroadcastEvent(runId, "run_failed", { runId, error: { code, message } });
        }
      });
      if (didFinish) this.host.recordTerminalRunAnalytics(runId, hints?.defaultModel);
      const failedRecord = this.materializeRunRecord(runId);
      this.finalizeFollowers(failedRecord, batchedFollowerIds);
    } finally {
      if (this.host.activeRunId() === runId) {
        this.host.setActiveRunId(null);
      }
      this.notifyRunWaiters(runId);
      for (const fid of batchedFollowerIds) {
        this.notifyRunWaiters(fid);
      }
    }
  }
}
