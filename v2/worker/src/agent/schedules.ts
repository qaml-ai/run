// AgentDO schedules.
import type { Agent } from "./context.ts";
import { CamelFsClient } from "../camelfs.ts";
import { workflowTaskId } from "../lib/workflow-notify.ts";
import { compileWorkflowCode } from "../lib/workflow-validate.ts";
import { assertScope } from "../lib/scopes.ts";
import type { WorkflowRunnerAuth } from "../swarm/workflow-step.ts";
import { checkWorkflowCode, checkWorkflowInput, checkWorkflowRunner, type RunWorkflowBody, WORKFLOW_CODE_MAX_BYTES } from "./workflows.ts";
import { randomId } from "../crypto.ts";
import { computeNextScheduleDue, validateCronExpression, validateScheduleTimeZone } from "../schedules.ts";
import { ApiError, type ScheduleRecord } from "../types.ts";
import { assertNotDeleting } from "./deletion.ts";

export interface ScheduleBody {
  id?: string;
  intervalSeconds?: number;
  cron?: string;
  cronExpr?: string;
  timeZone?: string;
  runAt?: string | number;
  enabled?: boolean;
  prompt?: string;
  workflow?: { code?: string; codeRef?: string; input?: unknown; budgetUsd?: number };
}

type SavedWorkflow = NonNullable<ScheduleRecord["workflow"]> & { lastWorkflowId?: string; input?: unknown; runnerAuth: WorkflowRunnerAuth };

async function snapshotWorkflow(t: Agent, request: NonNullable<ScheduleBody["workflow"]>, runnerAuth: WorkflowRunnerAuth) {
  const { codeRef, budgetUsd, input } = request;
  let code = request.code;
  if ((code === undefined) === (codeRef === undefined)) {
    throw new ApiError(400, "invalid_request", "Provide exactly one of workflow.code or workflow.codeRef");
  }
  checkWorkflowInput(input);
  const cfg = t.requireConfig();
  if (codeRef !== undefined) {
    if (runnerAuth.kind !== "oauth") assertScope(runnerAuth, "repo:read");
    if (typeof codeRef !== "string" || !codeRef.trim() || !cfg.repoId) {
      throw new ApiError(400, "invalid_request", "workflow.codeRef needs a file path in the agent's repo");
    }
    // Resolve once. Future edits by a repo writer must not change what the scheduler authorized.
    const { lineage, branch } = await t.ensureAgentRepository();
    const file = await new CamelFsClient(t.env, cfg.tenantId).read(lineage, { at: branch, path: codeRef, limit: WORKFLOW_CODE_MAX_BYTES + 1 });
    if (file.size > WORKFLOW_CODE_MAX_BYTES) throw new ApiError(413, "payload_too_large", "Workflow file exceeds 512 KiB");
    if (file.binary || file.content === null) throw new ApiError(400, "invalid_request", "Workflow file must be text");
    code = file.content;
  }
  checkWorkflowCode(code);
  const issue = await compileWorkflowCode(t.env, code, `validate:${cfg.tenantId}`);
  if (issue) throw new ApiError(400, "invalid_request", "Workflow script did not compile");
  const summary = { codeRef, budgetUsd };
  const json = JSON.stringify({ ...summary, input, runnerAuth } satisfies SavedWorkflow);
  return { code, json, summary };
}

// Check the creator before consuming a tick. A temporary outage must not lose a one-shot.
export async function prepareScheduledWorkflow(t: Agent, id: string, code: string, json: string): Promise<RunWorkflowBody | "retry" | "revoked"> {
  const saved = JSON.parse(json) as SavedWorkflow;
  const auth = await checkWorkflowRunner(t, saved.runnerAuth).catch(() => null);
  if (!auth || (!auth.ok && auth.retryable)) return "retry";
  if (!auth.ok || !auth.runnerAuth) return "revoked";
  return {
    code, input: saved.input, budgetUsd: saved.budgetUsd, runnerAuth: auth.runnerAuth,
    wait: false, name: `Schedule ${id}`.slice(0, 128),
  };
}

export async function listSchedules(t: Agent): Promise<{ schedules: ScheduleRecord[] }> {
  t.ensureSql();
  const rows = t.ctx.storage.sql
    .exec<{
      id: string;
      interval_seconds: number | null;
      cron_expr: string | null;
      time_zone: string | null;
      prompt: string;
      workflow_json: string | null;
      next_due_at: number;
      enabled: number;
    }>(`SELECT id, interval_seconds, cron_expr, time_zone, prompt, workflow_json, next_due_at, enabled
        FROM schedules ORDER BY next_due_at ASC`);
  const schedules = Array.from(rows, (r): ScheduleRecord => {
    const workflow = r.workflow_json ? JSON.parse(r.workflow_json) as SavedWorkflow : null;
    return {
      ...(workflow ? { workflow: { codeRef: workflow.codeRef, budgetUsd: workflow.budgetUsd } } : {}),
      ...(workflow?.lastWorkflowId ? {
        lastWorkflowId: workflow.lastWorkflowId,
        lastTaskId: workflowTaskId(t.requireConfig().key, workflow.lastWorkflowId),
      } : {}),
      id: r.id,
      intervalSeconds: r.interval_seconds,
      cronExpr: r.cron_expr,
      ...(r.time_zone ? { timeZone: r.time_zone } : {}),
      prompt: r.prompt,
      nextDueAt: r.next_due_at,
      enabled: Boolean(r.enabled),
    };
  });
  return { schedules };
}

export async function createSchedule(t: Agent, body: ScheduleBody, runner?: WorkflowRunnerAuth): Promise<ScheduleRecord> {
  assertNotDeleting(t);
  t.ensureSql();
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (body.workflow === undefined ? !prompt : !body.workflow || !runner || body.prompt !== undefined) {
    throw new ApiError(400, "invalid_request", "Provide exactly one of prompt or workflow");
  }
  const intervalSeconds =
    typeof body.intervalSeconds === "number" && body.intervalSeconds > 0
      ? Math.floor(body.intervalSeconds)
      : null;
  if (
    (body.cron !== undefined && typeof body.cron !== "string") ||
    (body.cronExpr !== undefined && typeof body.cronExpr !== "string")
  ) {
    throw new ApiError(400, "invalid_request", "`cron`/`cronExpr` must be a string");
  }
  const rawCron = (body.cronExpr ?? body.cron)?.trim() || null;
  const cronExpr = rawCron ? validateCronExpression(rawCron) : null;
  const timeZone = validateScheduleTimeZone(body.timeZone);
  let parsedRunAt: number | null = null;
  if (body.runAt !== undefined && body.runAt !== null && body.runAt !== "") {
    const ms = typeof body.runAt === "number" ? body.runAt : Date.parse(body.runAt);
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new ApiError(400, "invalid_request", "`runAt` must be a valid ISO timestamp or Unix ms");
    }
    parsedRunAt = Math.floor(ms);
  }
  if (!intervalSeconds && !cronExpr && parsedRunAt === null) {
    throw new ApiError(
      400,
      "invalid_request",
      "Provide `intervalSeconds`, `cron`/`cronExpr`, or `runAt`",
    );
  }

  const workflow = body.workflow && runner ? await snapshotWorkflow(t, body.workflow, runner) : null;
  assertNotDeleting(t);
  const id = body.id?.trim() || randomId("sch", 6);
  const enabled = body.enabled !== false;
  const nextDueAt =
    parsedRunAt !== null && !intervalSeconds && !cronExpr
      ? parsedRunAt
      : computeNextScheduleDue(intervalSeconds, cronExpr, Date.now(), timeZone);
  t.ctx.storage.sql.exec(
    `INSERT INTO schedules (id, interval_seconds, cron_expr, time_zone, prompt, next_due_at, enabled, workflow_code, workflow_json)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       ON CONFLICT(id) DO UPDATE SET
         interval_seconds = excluded.interval_seconds,
         cron_expr = excluded.cron_expr,
         time_zone = excluded.time_zone,
         prompt = excluded.prompt,
         workflow_code = excluded.workflow_code,
         workflow_json = excluded.workflow_json,
         next_due_at = excluded.next_due_at,
         enabled = excluded.enabled`,
    id,
    intervalSeconds,
    cronExpr,
    timeZone ?? null,
    prompt,
    nextDueAt,
    enabled ? 1 : 0,
    workflow?.code ?? null,
    workflow?.json ?? null,
  );
  await t.scheduleNextAlarm();
  return {
    id,
    ...(workflow ? { workflow: workflow.summary } : {}),
    intervalSeconds,
    cronExpr,
    ...(timeZone ? { timeZone } : {}),
    prompt,
    nextDueAt,
    enabled,
  };
}

export async function deleteSchedule(t: Agent, scheduleId: string): Promise<{ deleted: true }> {
  t.ensureSql();
  t.ctx.storage.sql.exec(`DELETE FROM schedules WHERE id = ?1`, scheduleId);
  await t.scheduleNextAlarm();
  return { deleted: true };
}
