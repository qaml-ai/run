import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { randomId } from "../crypto.ts";
import { BadRequestError, ConflictError, toApiError } from "../effect/errors.ts";
import type { PiAgentEngine } from "../pi/agent-engine.ts";
import { ApiError, type AgentConfig, type Env, type RunRecord, type StartRunInput } from "../types.ts";
import { executeAgentWorkflow, type WorkflowExecutionSummary, type WorkflowRecord } from "../workflows.ts";

/** A stored workflow record (`workflow_runs.record_json`) stays well under the 2 MB DO SQLite row limit. */
const WORKFLOW_RECORD_MAX_CHARS = 1_000_000;

export interface WorkflowInput {
  code: string;
  idempotencyKey?: string;
  wait?: boolean;
}

interface WorkflowHost {
  env(): Env;
  sql(): SqlStorage;
  isDeleting(): boolean;
  ensureSql(): void;
  requireConfig(): AgentConfig;
  engine(): PiAgentEngine;
  trackAuxiliaryWork<A>(work: () => Promise<A>): Promise<A>;
  startRun(body: StartRunInput): Promise<RunRecord>;
}

export class AgentWorkflows {
  private readonly host: WorkflowHost;
  private readonly activeWorkflows = new Set<string>();

  constructor(host: WorkflowHost) {
    this.host = host;
  }

  async runWorkflow(body: WorkflowInput): Promise<WorkflowRecord> {
    if (body.wait !== undefined && typeof body.wait !== "boolean") {
      throw new ApiError(400, "invalid_request", "`wait` must be a boolean");
    }
    if (body.wait !== false) {
      return this.executeWorkflowInternal(body, false);
    }
    this.host.ensureSql();
    const key = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
    if (key) {
      const running = this.host.sql()
        .exec<{ id: string }>(
          `SELECT id FROM workflow_runs WHERE scope = ?1 AND status = 'running' ORDER BY started_at DESC LIMIT 1`,
          `wf:${key}`,
        )
        .toArray()[0];
      if (running) {
        const existing = this.readWorkflowRecord(running.id);
        if (existing?.status === "running") return existing;
      }
    }
    let started: WorkflowRecord | undefined;
    const done = this.executeWorkflowInternal(body, false, (record) => {
      started = record;
    });
    // Failures are recorded on the workflow's row; nothing waits on this promise.
    done.catch(() => {});
    if (!started) {
      // executeWorkflowInternal records the row synchronously before its first await, or throws before it.
      await done;
      throw new ApiError(500, "workflow_not_started", "The workflow did not record a start");
    }
    return started;
  }

  async getWorkflow(workflowId: string): Promise<WorkflowRecord> {
    this.host.ensureSql();
    const record = this.readWorkflowRecord(workflowId);
    if (!record) throw new ApiError(404, "workflow_not_found", "No workflow with that id on this agent");
    return record;
  }

  private readWorkflowRecord(workflowId: string): WorkflowRecord | null {
    const row = this.host.sql()
      .exec<{ status: string; record_json: string }>(
        `SELECT status, record_json FROM workflow_runs WHERE id = ?1`,
        workflowId,
      )
      .toArray()[0];
    if (!row) return null;
    const record = JSON.parse(row.record_json) as WorkflowRecord;
    if (row.status === "running" && !this.activeWorkflows.has(workflowId)) {
      // The object restarted while the script ran (a deploy or an eviction): the script is gone. Say so.
      const interrupted: WorkflowRecord = {
        ...record,
        status: "failed",
        endedAt: Date.now(),
        error: {
          code: "workflow_interrupted",
          message: "The agent restarted while this workflow ran; run it again (with the same idempotencyKey, finished steps replay from the cache)",
        },
      };
      this.writeWorkflowRecord(interrupted);
      return interrupted;
    }
    return record;
  }

  private writeWorkflowRecord(record: WorkflowRecord): void {
    let json = JSON.stringify(record);
    if (json.length > WORKFLOW_RECORD_MAX_CHARS) {
      // A DO SQLite row holds at most 2 MB. Keep the record and say what was left out.
      json = JSON.stringify({
        ...record,
        result: null,
        output: null,
        logs: [],
        status: "failed",
        error: {
          code: "workflow_result_too_large",
          message: `The workflow's result and logs are ${json.length} characters as JSON; a stored workflow record holds at most ${WORKFLOW_RECORD_MAX_CHARS}. Run it with wait: true to receive the result in the response.`,
        },
      } satisfies WorkflowRecord);
    }
    this.host.sql().exec(
      `INSERT INTO workflow_runs (id, scope, status, record_json, started_at, ended_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, record_json = excluded.record_json, ended_at = excluded.ended_at`,
      record.workflowId,
      record.scope,
      record.status,
      json,
      record.startedAt,
      record.endedAt,
    );
  }

  executeWorkflowInternal(
    body: WorkflowInput,
    insideActiveRun: boolean,
    onStarted?: (record: WorkflowRecord) => void,
  ): Promise<WorkflowRecord> {
    return Effect.runPromise(this.execute(body, insideActiveRun, onStarted).pipe(Effect.mapError(toApiError)));
  }

  private readonly execute = Effect.fn("AgentWorkflows.execute")(function*(
    this: AgentWorkflows,
    body: WorkflowInput,
    insideActiveRun: boolean,
    onStarted?: (record: WorkflowRecord) => void,
  ): Effect.fn.Return<WorkflowRecord, ConflictError | BadRequestError> {
    if (this.host.isDeleting()) {
      return yield* new ConflictError({ code: "agent_deleting", message: "Agent deletion is in progress" });
    }
    this.host.ensureSql();
    if (typeof body.code !== "string" || !body.code.trim()) {
      return yield* new BadRequestError({ code: "invalid_request", message: "`code` is required" });
    }
    const cfg = this.host.requireConfig();
    const workflowId = randomId("wf", 8);
    const scope = body.idempotencyKey?.trim()
      ? `wf:${body.idempotencyKey.trim()}`
      : `wf:${workflowId}`;
    const engine = this.host.engine();
    const startedAt = yield* Clock.currentTimeMillis;
    const runningRecord: WorkflowRecord = {
      workflowId,
      scope,
      status: "running",
      result: null,
      output: null,
      logs: [],
      stepsExecuted: 0,
      cachedSteps: 0,
      error: null,
      startedAt,
      endedAt: null,
    };
    this.activeWorkflows.add(workflowId);
    this.writeWorkflowRecord(runningRecord);
    onStarted?.(runningRecord);

    const settle = (summary: WorkflowExecutionSummary): WorkflowRecord => {
      const record: WorkflowRecord = { ...summary, startedAt, endedAt: Date.now() };
      this.activeWorkflows.delete(workflowId);
      if (!this.host.isDeleting()) this.writeWorkflowRecord(record);
      return record;
    };
    const fail = (err: unknown): never => {
      this.activeWorkflows.delete(workflowId);
      if (!this.host.isDeleting()) {
        this.writeWorkflowRecord({
          ...runningRecord,
          status: "failed",
          endedAt: Date.now(),
          error: {
            code: err instanceof ApiError ? err.code : "workflow_failed",
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      throw err;
    };

    return yield* Effect.promise(() => this.host.trackAuxiliaryWork(() => executeAgentWorkflow(
      workflowId,
      scope,
      body.code,
      {
        getCachedStep: (s, k) => {
          const rows = this.host.sql()
            .exec<{ result_json: string }>(
              `SELECT result_json FROM step_cache WHERE scope = ?1 AND step_key = ?2 LIMIT 1`,
              s,
              k,
            )
            .toArray();
          if (!rows[0]) return undefined;
          return JSON.parse(rows[0].result_json) as unknown;
        },
        putCachedStep: (s, k, v) => {
          this.host.sql().exec(
            `INSERT INTO step_cache (scope, step_key, result_json, created_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(scope, step_key) DO UPDATE SET result_json = excluded.result_json`,
            s,
            k,
            JSON.stringify(v ?? null),
            Date.now(),
          );
        },
        runAgentStep: async (prompt, opts) => {
          if (insideActiveRun) {
            throw new ApiError(
              409,
              "workflow_reentrant_agent",
              "wf.agent() cannot be called from inside an active run on the same agent (would deadlock waiting for the current run). Run the workflow via POST /v2/agents/:id/workflows or delegate to a child agent instead.",
            );
          }
          const run = await this.host.startRun({
            prompt,
            wait: true,
            outputSchema:
              opts?.outputSchema && typeof opts.outputSchema === "object"
                ? (opts.outputSchema as Record<string, unknown>)
                : null,
          });
          return {
            id: run.id,
            status: run.status,
            text: run.text,
            output: run.output,
          };
        },
        runBashStep: (cmd, opts) => engine.executeBashStep(cmd, opts),
        runCommitStep: (msg) => engine.executeCommitStep(msg),
        runToolStep: (name, args) => engine.executeRegisteredTool(name, args, randomId("wftool", 6), insideActiveRun),
      },
      {
        env: this.host.env(),
        instanceName: `${cfg.id}:wf:${workflowId}`,
      },
    ).then(settle, fail)));
  });
}
