// AgentDO workflows.
// Moved verbatim from the AgentDO class: each function takes the instance as `t` (see ./context.ts).
import type { Agent } from "./context.ts";
import { randomId } from "../crypto.ts";
import { ApiError } from "../types.ts";
import { executeAgentWorkflow, type WorkflowExecutionSummary, type WorkflowRecord } from "../workflows.ts";
import { trackAuxiliaryWork } from "./maintenance.ts";

export interface RunWorkflowBody {
  code: string;
  idempotencyKey?: string;
  wait?: boolean;
}

/** A stored workflow record (`workflow_runs.record_json`) stays well under the 2 MB DO SQLite row limit. */
export const WORKFLOW_RECORD_MAX_CHARS = 1_000_000;

/**
 * `POST /v2/agents/:id/workflows`. With `wait: false` the workflow starts in the background and the answer is its
 * `running` record, read later with `getWorkflow`; a `running` workflow under the same `idempotencyKey` is returned
 * instead of starting a second one. Otherwise (the default) the call answers when the script ends.
 */
export async function runWorkflow(t: Agent, body: RunWorkflowBody): Promise<WorkflowRecord> {
  if (body.wait !== undefined && typeof body.wait !== "boolean") {
    throw new ApiError(400, "invalid_request", "`wait` must be a boolean");
  }
  if (body.wait !== false) {
    return t.executeWorkflowInternal(body, false);
  }
  t.ensureSql();
  const key = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
  if (key) {
    const running = t.ctx.storage.sql
      .exec<{ id: string }>(
        `SELECT id FROM workflow_runs WHERE scope = ?1 AND status = 'running' ORDER BY started_at DESC LIMIT 1`,
        `wf:${key}`,
      )
      .toArray()[0];
    if (running) {
      const existing = readWorkflowRecord(t, running.id);
      if (existing?.status === "running") return existing;
    }
  }
  let started: WorkflowRecord | undefined;
  const done = t.executeWorkflowInternal(body, false, (record) => {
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

/** `GET /v2/agents/:id/workflows/:workflowId`: a workflow's record, `running` until its script ends. */
export async function getWorkflow(t: Agent, workflowId: string): Promise<WorkflowRecord> {
  t.ensureSql();
  const record = readWorkflowRecord(t, workflowId);
  if (!record) throw new ApiError(404, "workflow_not_found", "No workflow with that id on this agent");
  return record;
}

export function readWorkflowRecord(t: Agent, workflowId: string): WorkflowRecord | null {
  const row = t.ctx.storage.sql
    .exec<{ status: string; record_json: string }>(
      `SELECT status, record_json FROM workflow_runs WHERE id = ?1`,
      workflowId,
    )
    .toArray()[0];
  if (!row) return null;
  const record = JSON.parse(row.record_json) as WorkflowRecord;
  if (row.status === "running" && !t.activeWorkflows.has(workflowId)) {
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
    writeWorkflowRecord(t, interrupted);
    return interrupted;
  }
  return record;
}

export function writeWorkflowRecord(t: Agent, record: WorkflowRecord): void {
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
  t.ctx.storage.sql.exec(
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

export async function executeWorkflowInternal(t: Agent, body: RunWorkflowBody, insideActiveRun: boolean, onStarted?: (record: WorkflowRecord) => void): Promise<WorkflowRecord> {
  if (t.destroying) {
    throw new ApiError(409, "agent_deleting", "Agent deletion is in progress");
  }
  t.ensureSql();
  if (typeof body.code !== "string" || !body.code.trim()) {
    throw new ApiError(400, "invalid_request", "`code` is required");
  }
  const cfg = t.requireConfig();
  const workflowId = randomId("wf", 8);
  const scope = body.idempotencyKey?.trim()
    ? `wf:${body.idempotencyKey.trim()}`
    : `wf:${workflowId}`;
  const engine = t.ensurePiEngine();
  const startedAt = Date.now();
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
  t.activeWorkflows.add(workflowId);
  writeWorkflowRecord(t, runningRecord);
  onStarted?.(runningRecord);

  const settle = (summary: WorkflowExecutionSummary): WorkflowRecord => {
    const record: WorkflowRecord = { ...summary, startedAt, endedAt: Date.now() };
    t.activeWorkflows.delete(workflowId);
    if (!t.destroying) writeWorkflowRecord(t, record);
    return record;
  };
  const fail = (err: unknown): never => {
    t.activeWorkflows.delete(workflowId);
    if (!t.destroying) {
      writeWorkflowRecord(t, {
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

  return trackAuxiliaryWork(t, () => executeAgentWorkflow(
    workflowId,
    scope,
    body.code,
    {
      getCachedStep: (s, k) => {
        const rows = t.ctx.storage.sql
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
        t.ctx.storage.sql.exec(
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
        const run = await t.enqueueOrRunPi({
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
      runToolStep: (name, args, signal) => engine.executeRegisteredTool(name, args, randomId("wftool", 6), insideActiveRun, signal),
    },
    {
      env: t.env,
      instanceName: `${cfg.id}:wf:${workflowId}`,
    },
  ).then(settle, fail));
}
