import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type { PiAgentEngine } from "../pi/agent-engine.ts";
import type { OutputGrade } from "../pi/output-grader.ts";
import { runOutcomeView } from "../pi/run-outcome.ts";
import { ApiError, type AgentConfig, type PendingInputView, type RunRecord, type RunStatus, type RunUsage, type ToolCallSummary } from "../types.ts";

interface RunRecordHost {
  sql(): SqlStorage;
  readConfigOrNull(): AgentConfig | null;
  requireConfig(): AgentConfig;
  getActiveOverlay(runId: string): ReturnType<PiAgentEngine["getActiveRunOverlay"]>;
}

export class AgentRunRecords {
  private readonly host: RunRecordHost;
  private runWaiters = new Map<string, Deferred.Deferred<RunRecord>>();

  constructor(host: RunRecordHost) {
    this.host = host;
  }

  private readRunRowOrNull(runId: string) {
    const rows = this.host.sql()
      .exec<{
        id: string;
        actor: string | null;
        idempotency_key: string | null;
        status: string;
        while_running: string;
        prompt: string;
        output_schema_json: string | null;
        batched_into: string | null;
        text: string;
        output_json: string | null;
        output_grade_json: string | null;
        outcome_json: string | null;
        tool_calls_json: string;
        files_changed_json: string;
        usage_json: string;
        error_json: string | null;
        max_steps: number;
        started_at: number;
        ended_at: number | null;
      }>(`SELECT * FROM runs WHERE id = ?1 LIMIT 1`, runId)
      .toArray();
    return rows[0] ?? null;
  }

  private readRunRowOrThrow(runId: string) {
    const row = this.readRunRowOrNull(runId);
    if (!row) {
      throw new ApiError(404, "run_not_found", `Run '${runId}' not found`);
    }
    return row;
  }

  materializeRunRecordOrNull(runId: string): RunRecord | null {
    const row = this.readRunRowOrNull(runId);
    if (!row) return null;
    const cfg = this.host.readConfigOrNull();
    if (!cfg) return null;
    return this.materializeRunRecordFromRow(row, cfg);
  }

  materializeRunRecord(runId: string): RunRecord {
    const row = this.readRunRowOrThrow(runId);
    const cfg = this.host.requireConfig();
    return this.materializeRunRecordFromRow(row, cfg);
  }

  private materializeRunRecordFromRow(
    row: NonNullable<ReturnType<AgentRunRecords["readRunRowOrNull"]>>,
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
    if (
      current.status === "completed" ||
      current.status === "failed" ||
      current.status === "cancelled" ||
      current.status === "input_required"
    ) {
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
}
