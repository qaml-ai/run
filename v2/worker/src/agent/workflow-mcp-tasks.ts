/**
 * Durable background MCP Tasks (`io.modelcontextprotocol/tasks`, spec 2026-07-28):
 * concurrency cap (`32`), batched alarm polling (`tasks/get`), input fulfillment (`tasks/update`),
 * and cooperative cancellation (`tasks/cancel`).
 */
import { approvalPerson } from "../lib/approval.ts";
import {
  clampMcpTaskPollIntervalMs,
  normalizeMcpTaskTtlMs,
  WF_MAX_CONCURRENT_MCP_TASKS,
  WF_MCP_TASK_MAX_ERROR_BACKOFF_MS,
  WF_MCP_TASK_MAX_TTL_MS,
} from "../lib/codemode-park-policy.ts";
import { MAX_PARKED_RESULT_BYTES } from "../pi/custom-tool-parks.ts";
import { apiError } from "../lib/error-codes.ts";
import {
  cancelMcpTask,
  closeMcpSessionBestEffort,
  extractMcpCallToolOutput,
  getMcpTask,
  McpAuthExpiredError,
  McpHttpStatusError,
  McpJsonRpcError,
  updateMcpTask,
  validateMcpTaskInputRequests,
  type McpInputRequest,
  type McpTaskPayload,
} from "../lib/mcp-tasks.ts";
import { inTransaction, queueWorkflowInputRequiredOutbox } from "../lib/workflow-notify.ts";
import { ApiError, extractApiError } from "../types.ts";
import type { WorkflowRecord } from "../workflows.ts";
import type { Agent } from "./context.ts";
import type {
  ParkedWaitSpec,
  WaitOutcome,
  WorkflowWaitAnswerBody,
  WorkflowWaitResponse,
  WorkflowWaitRow,
  WorkflowWakeLauncher,
} from "./workflow-waits.ts";

export const WORKFLOW_MCP_TASK_POLL_JOB = "camelrun:workflow_mcp_task_poll";
export const WORKFLOW_MCP_TASK_POLL_FN = "camelrun_workflow_mcp_task_poll";
export const MCP_TASK_POLL_BATCH_CONCURRENCY = 6;

export interface WorkflowMcpTaskMeta {
  serverName: string;
  serverUrl: string;
  remoteName: string;
  taskId: string;
  protocolVersion: string;
  sessionId?: string;
  status: "working" | "input_required";
  statusMessage?: string;
  pollIntervalMs: number;
  ttlMs: number;
  createdAt?: string;
  lastUpdatedAt?: string;
  pendingInputKey?: string;
  pendingInputMode?: "approval" | "form" | "url";
  answeredInputKeys: string[];
  consecutivePollErrors: number;
  lastPollError?: string;
}

export interface WorkflowMcpTaskSummary {
  taskId: string;
  status: "working" | "input_required";
  statusMessage?: string;
  pollIntervalMs?: number;
  nextPollAt?: number | null;
}

export interface McpTaskCancelTarget {
  serverName: string;
  serverUrl: string;
  taskId: string;
  protocolVersion: string;
  sessionId?: string;
}

const inFlightMcpTaskCreations = new WeakMap<Agent, number>();
const answeringMcpTaskWaits = new WeakMap<Agent, Set<string>>();

function parseJsonObj(raw: string | null | undefined): Record<string, unknown> | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function extractMcpTaskMetaFromRow(row: Pick<WorkflowWaitRow, "meta_json">): WorkflowMcpTaskMeta | undefined {
  const obj = parseJsonObj(row.meta_json);
  if (!obj || obj.source !== "mcp_task" || !obj.mcpTask || typeof obj.mcpTask !== "object") {
    return undefined;
  }
  const mt = obj.mcpTask as Partial<WorkflowMcpTaskMeta>;
  if (
    typeof mt.serverName !== "string" ||
    typeof mt.serverUrl !== "string" ||
    typeof mt.remoteName !== "string" ||
    typeof mt.taskId !== "string"
  ) {
    return undefined;
  }
  return {
    serverName: mt.serverName,
    serverUrl: mt.serverUrl,
    remoteName: mt.remoteName,
    taskId: mt.taskId,
    protocolVersion: typeof mt.protocolVersion === "string" ? mt.protocolVersion : "2026-07-28",
    ...(typeof mt.sessionId === "string" ? { sessionId: mt.sessionId } : {}),
    status: mt.status === "input_required" ? "input_required" : "working",
    ...(typeof mt.statusMessage === "string" ? { statusMessage: mt.statusMessage } : {}),
    pollIntervalMs: clampMcpTaskPollIntervalMs(mt.pollIntervalMs),
    ttlMs: normalizeMcpTaskTtlMs(mt.ttlMs),
    ...(typeof mt.createdAt === "string" ? { createdAt: mt.createdAt } : {}),
    ...(typeof mt.lastUpdatedAt === "string" ? { lastUpdatedAt: mt.lastUpdatedAt } : {}),
    ...(typeof mt.pendingInputKey === "string" ? { pendingInputKey: mt.pendingInputKey } : {}),
    ...(mt.pendingInputMode === "approval" || mt.pendingInputMode === "form" || mt.pendingInputMode === "url"
      ? { pendingInputMode: mt.pendingInputMode }
      : {}),
    answeredInputKeys: Array.isArray(mt.answeredInputKeys)
      ? mt.answeredInputKeys.filter((k): k is string => typeof k === "string")
      : [],
    consecutivePollErrors:
      typeof mt.consecutivePollErrors === "number" && Number.isFinite(mt.consecutivePollErrors)
        ? mt.consecutivePollErrors
        : 0,
    ...(typeof mt.lastPollError === "string" ? { lastPollError: mt.lastPollError } : {}),
  };
}

export function toMcpTaskSummary(
  row: Pick<WorkflowWaitRow, "meta_json" | "next_poll_at">,
): WorkflowMcpTaskSummary | undefined {
  const mt = extractMcpTaskMetaFromRow(row);
  if (!mt) return undefined;
  return {
    taskId: mt.taskId,
    status: mt.status,
    ...(mt.statusMessage ? { statusMessage: mt.statusMessage } : {}),
    pollIntervalMs: mt.pollIntervalMs,
    nextPollAt: row.next_poll_at,
  };
}

export function extractMcpCancelTargetsFromRows(
  rows: ReadonlyArray<Pick<WorkflowWaitRow, "kind" | "meta_json">>,
): McpTaskCancelTarget[] {
  const out: McpTaskCancelTarget[] = [];
  for (const row of rows) {
    if (row.kind !== "mcp_task") continue;
    const mt = extractMcpTaskMetaFromRow(row);
    if (!mt) continue;
    out.push({
      serverName: mt.serverName,
      serverUrl: mt.serverUrl,
      taskId: mt.taskId,
      protocolVersion: mt.protocolVersion,
      ...(mt.sessionId ? { sessionId: mt.sessionId } : {}),
    });
  }
  return out;
}

export function extractMcpCancelTargetsFromSpecs(specs: Iterable<ParkedWaitSpec>): McpTaskCancelTarget[] {
  const out: McpTaskCancelTarget[] = [];
  for (const spec of specs) {
    if (spec.kind !== "mcp_task") continue;
    const mt = spec.meta?.mcpTask;
    if (!mt) continue;
    out.push({
      serverName: mt.serverName,
      serverUrl: mt.serverUrl,
      taskId: mt.taskId,
      protocolVersion: mt.protocolVersion,
      ...(mt.sessionId ? { sessionId: mt.sessionId } : {}),
    });
  }
  return out;
}

export function buildMcpTaskPrompt(
  toolName: string,
  taskId: string,
  key: string,
  input: McpInputRequest,
): { prompt: Record<string, unknown>; mode: "approval" | "form" | "url" } {
  if (input.method === "agent-runtime/approval") {
    return {
      mode: "approval",
      prompt: {
        tool: toolName,
        taskId,
        mcpTask: true,
        key,
        ...(input.summary && { summary: input.summary }),
        message: `Approve continuation of MCP task '${toolName}' (${taskId})?`,
      },
    };
  }
  return {
    mode: input.params.mode,
    prompt: {
      tool: toolName,
      taskId,
      mcpTask: true,
      key,
      question: input.params.message,
      elicitation: input.params,
    },
  };
}

/**
 * Reserve a slot toward the 32 concurrent polled MCP tasks cap before sending `tools/call`.
 * Returns an idempotent release function.
 */
export function reserveMcpTaskSlot(
  t: Agent,
  countPendingMcpTaskParks: (t: Agent) => number,
): () => void {
  const waitingRow = t.ctx.storage.sql
    .exec<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM workflow_waits WHERE status = 'waiting' AND kind = 'mcp_task'`,
    )
    .one();
  const inFlight = inFlightMcpTaskCreations.get(t) ?? 0;
  const total = Number(waitingRow?.cnt ?? 0) + countPendingMcpTaskParks(t) + inFlight;
  if (total >= WF_MAX_CONCURRENT_MCP_TASKS) {
    throw apiError(
      "mcp_task_limit_exceeded",
      `Agent has reached the limit of ${WF_MAX_CONCURRENT_MCP_TASKS} concurrent polled MCP tasks`,
    );
  }
  inFlightMcpTaskCreations.set(t, inFlight + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const cur = inFlightMcpTaskCreations.get(t) ?? 0;
    if (cur <= 1) inFlightMcpTaskCreations.delete(t);
    else inFlightMcpTaskCreations.set(t, cur - 1);
  };
}

export function scheduleMcpTaskPollAlarmSync(t: Agent): void {
  if (t.destroying) return;
  const now = Date.now();
  const nextRow = t.ctx.storage.sql
    .exec<{ next_at: number | null }>(
      `SELECT MIN(next_poll_at) AS next_at
         FROM workflow_waits
        WHERE status = 'waiting'
          AND kind = 'mcp_task'
          AND next_poll_at IS NOT NULL
          AND expires_at > ?1`,
      now,
    )
    .toArray()[0];
  const nextAt = nextRow?.next_at;
  if (typeof nextAt !== "number" || !Number.isFinite(nextAt)) {
    t.alarmJobs.cancelSync(WORKFLOW_MCP_TASK_POLL_JOB);
    return;
  }
  const dueAt = Math.max(now, nextAt);
  const existing = t.alarmJobs.get(WORKFLOW_MCP_TASK_POLL_JOB);
  if (existing && existing.time === dueAt) return;
  t.alarmJobs.pushSync({
    id: WORKFLOW_MCP_TASK_POLL_JOB,
    fn: WORKFLOW_MCP_TASK_POLL_FN,
    time: dueAt,
    retry: "retry",
  });
}

const mcpTaskUtf8 = new TextEncoder();

function truncateErrText(msg: string, max = 500): string {
  return msg.length > max ? `${msg.slice(0, max - 1)}…` : msg;
}

function buildTerminalTaskErrorOutcome(
  code: Parameters<typeof apiError>[0],
  message: string,
  toolName: string,
  taskId: string,
  extra?: Record<string, unknown>,
): WaitOutcome {
  return {
    kind: "error",
    code,
    message: truncateErrText(message, 4_000),
    properties: {
      error: code,
      code,
      tool: toolName,
      taskId,
      ...(extra ?? {}),
    },
  };
}

function buildMetaJson(meta: WorkflowMcpTaskMeta): string {
  const clean: Record<string, unknown> = {
    source: "mcp_task",
    mcpTask: {
      serverName: meta.serverName,
      serverUrl: meta.serverUrl,
      remoteName: meta.remoteName,
      taskId: meta.taskId,
      protocolVersion: meta.protocolVersion,
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
      status: meta.status,
      ...(meta.statusMessage ? { statusMessage: meta.statusMessage } : {}),
      pollIntervalMs: meta.pollIntervalMs,
      ttlMs: meta.ttlMs,
      ...(meta.createdAt ? { createdAt: meta.createdAt } : {}),
      ...(meta.lastUpdatedAt ? { lastUpdatedAt: meta.lastUpdatedAt } : {}),
      ...(meta.pendingInputKey ? { pendingInputKey: meta.pendingInputKey } : {}),
      ...(meta.pendingInputMode ? { pendingInputMode: meta.pendingInputMode } : {}),
      answeredInputKeys: meta.answeredInputKeys,
      consecutivePollErrors: meta.consecutivePollErrors,
      ...(meta.lastPollError ? { lastPollError: meta.lastPollError } : {}),
    },
  };
  return JSON.stringify(clean);
}

export function buildTaskTerminalOutcome(
  task: McpTaskPayload,
  toolName: string,
): WaitOutcome {
  if (task.status === "completed") {
    try {
      const value = extractMcpCallToolOutput(task.result ?? {}, {
        structuredTaskError: {
          toolName,
          taskId: task.taskId,
          ...(task.statusMessage ? { statusMessage: task.statusMessage } : {}),
        },
      });
      const bytes = mcpTaskUtf8.encode(JSON.stringify(value ?? null) ?? "null").byteLength;
      if (bytes > MAX_PARKED_RESULT_BYTES) {
        return buildTerminalTaskErrorOutcome(
          "mcp_task_result_too_large",
          `MCP task '${task.taskId}' result is too large (${bytes} bytes; limit is ${MAX_PARKED_RESULT_BYTES})`,
          toolName,
          task.taskId,
          { bytes, limitBytes: MAX_PARKED_RESULT_BYTES },
        );
      }
      return { kind: "value", value };
    } catch (err) {
      const apiErr = extractApiError(err);
      const props = (err as { properties?: Record<string, unknown> } | null)?.properties;
      return buildTerminalTaskErrorOutcome(
        (apiErr?.code ?? "mcp_tool_error") as Parameters<typeof apiError>[0],
        err instanceof Error ? err.message : String(err),
        toolName,
        task.taskId,
        props,
      );
    }
  }
  if (task.status === "failed") {
    const message = task.error?.message || task.statusMessage || `MCP task '${task.taskId}' failed`;
    return buildTerminalTaskErrorOutcome("mcp_task_failed", message, toolName, task.taskId, {
      ...(task.error?.code !== undefined ? { rpcCode: task.error.code } : {}),
      ...(task.statusMessage ? { statusMessage: task.statusMessage } : {}),
      ...(task.error?.data !== undefined ? { data: task.error.data } : {}),
    });
  }
  const message = task.statusMessage || `MCP task '${task.taskId}' was cancelled`;
  return buildTerminalTaskErrorOutcome("mcp_task_cancelled", message, toolName, task.taskId, {
    ...(task.statusMessage ? { statusMessage: task.statusMessage } : {}),
  });
}

function classifyPollError(
  err: unknown,
):
  | { kind: "permanent"; code: Parameters<typeof apiError>[0]; message: string }
  | { kind: "transient"; message: string } {
  if (err instanceof McpAuthExpiredError) {
    return { kind: "permanent", code: "mcp_auth_expired", message: err.message };
  }
  if (err instanceof McpJsonRpcError) {
    if (err.code === -32602) {
      return { kind: "permanent", code: "mcp_task_expired", message: err.message };
    }
    if (err.code === -32021 || err.code === -32600 || err.code === -32601) {
      return { kind: "permanent", code: "mcp_task_protocol_error", message: err.message };
    }
    return { kind: "transient", message: err.message };
  }
  const apiErr = extractApiError(err);
  if (apiErr) {
    if (
      apiErr.code === "mcp_task_protocol_error" ||
      apiErr.code === "invalid_webhook_url" ||
      apiErr.code === "invalid_tool_auth" ||
      apiErr.code === "mcp_redirect_credentials_dropped" ||
      apiErr.code.startsWith("tool_header_")
    ) {
      return { kind: "permanent", code: apiErr.code as Parameters<typeof apiError>[0], message: apiErr.message };
    }
    if (apiErr.code === "mcp_oauth_reauth_required" || apiErr.code === "mcp_authentication_failed_error") {
      return { kind: "permanent", code: "mcp_auth_expired", message: apiErr.message };
    }
    return { kind: "transient", message: apiErr.message };
  }
  if (err instanceof McpHttpStatusError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
    return { kind: "permanent", code: "mcp_task_protocol_error", message: err.message };
  }
  return { kind: "transient", message: err instanceof Error ? err.message : String(err) };
}

export interface McpTaskPollerDeps {
  wakeWorkflow: WorkflowWakeLauncher;
  readWorkflowWait: (t: Agent, waitId: string) => WorkflowWaitRow | null;
  resolveWorkflowWait: (
    t: Agent,
    waitId: string,
    outcome: WaitOutcome,
    options?: { answerJson?: string | null; wakeWorkflow?: WorkflowWakeLauncher },
  ) => Promise<{ status: "delivered" | "duplicate" | "closed"; workflowId?: string; stillParked?: boolean }>;
  scheduleExpiryAlarmSync: (t: Agent) => void;
  expireDueWaits: (t: Agent) => Promise<number>;
  armDeliveryAlarmAndDrain?: (t: Agent) => Promise<void>;
}

/**
 * Batched `$0` alarm handler polling every due `mcp_task` wait (`tasks/get`) with fresh
 * `openToolHeaders`, OAuth/WAG refresh, `input_required` outbox delivery, and `mcp_auth_expired` mapping.
 */
export async function pollDueMcpTasks(t: Agent, deps: McpTaskPollerDeps): Promise<number> {
  if (t.destroying || !t.sqlReady) return 0;
  const cfg = t.readConfigOrNull();
  if (!cfg) return 0;

  const now = Date.now();
  const due = t.ctx.storage.sql
    .exec<WorkflowWaitRow>(
      `SELECT * FROM workflow_waits
        WHERE status = 'waiting'
          AND kind = 'mcp_task'
          AND next_poll_at IS NOT NULL
          AND next_poll_at <= ?1
          AND expires_at > ?1
        ORDER BY next_poll_at ASC, rowid ASC
        LIMIT ?2`,
      now,
      WF_MAX_CONCURRENT_MCP_TASKS,
    )
    .toArray();

  if (due.length === 0) {
    inTransaction(t, () => {
      scheduleMcpTaskPollAlarmSync(t);
      deps.scheduleExpiryAlarmSync(t);
    });
    await t.alarmJobs.rearm().catch(() => {});
    await deps.expireDueWaits(t).catch(() => {});
    return 0;
  }

  let polled = 0;
  let queuedOutbox = false;
  let nextIdx = 0;

  const safeResolveWait = async (
    waitId: string,
    outcome: WaitOutcome,
    taskId: string,
    toolName: string,
  ): Promise<void> => {
    try {
      await deps.resolveWorkflowWait(t, waitId, outcome, { wakeWorkflow: deps.wakeWorkflow });
    } catch (resolveErr) {
      const msg = resolveErr instanceof Error ? resolveErr.message : String(resolveErr);
      await deps
        .resolveWorkflowWait(
          t,
          waitId,
          buildTerminalTaskErrorOutcome(
            "mcp_task_result_too_large",
            `MCP task '${taskId}' outcome exceeded storage bounds: ${truncateErrText(msg, 400)}`,
            toolName,
            taskId,
          ),
          { wakeWorkflow: deps.wakeWorkflow },
        )
        .catch(() => {});
    }
  };

  const pollOne = async (row: WorkflowWaitRow): Promise<void> => {
    if (t.destroying) return;
    const freshRow = deps.readWorkflowWait(t, row.wait_id);
    if (!freshRow || freshRow.status !== "waiting" || freshRow.next_poll_at === null) return;

    const meta = extractMcpTaskMetaFromRow(freshRow);
    const toolName = freshRow.tool_name ?? meta?.remoteName ?? "mcp_tool";
    if (!meta) {
      await safeResolveWait(
        freshRow.wait_id,
        buildTerminalTaskErrorOutcome("mcp_task_protocol_error", "Corrupt MCP task metadata", toolName, "unknown"),
        "unknown",
        toolName,
      );
      return;
    }

    const server = (cfg.mcpServers ?? []).find(
      (s) => s.name === meta.serverName && s.url === meta.serverUrl,
    );
    if (!server) {
      await safeResolveWait(
        freshRow.wait_id,
        buildTerminalTaskErrorOutcome(
          "mcp_task_failed",
          `MCP server '${meta.serverName}' is no longer configured or its URL changed`,
          toolName,
          meta.taskId,
        ),
        meta.taskId,
        toolName,
      );
      return;
    }

    polled++;
    try {
      const { task, sessionId } = await getMcpTask(
        server,
        {
          taskId: meta.taskId,
          protocolVersion: meta.protocolVersion,
          ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
        },
        { env: t.env, agent: cfg },
      );
      if (t.destroying) return;

      const effectiveSessionId = sessionId ?? meta.sessionId;
      if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
        t.ctx.waitUntil(
          closeMcpSessionBestEffort(server, effectiveSessionId, meta.protocolVersion, {
            env: t.env,
            agent: cfg,
          }),
        );
        const outcome = buildTaskTerminalOutcome(task, toolName);
        await safeResolveWait(freshRow.wait_id, outcome, meta.taskId, toolName);
        return;
      }

      const pollNow = Date.now();
      const pollIntervalMs = clampMcpTaskPollIntervalMs(task.pollIntervalMs ?? meta.pollIntervalMs);
      const boundedExpiresAt =
        task.ttlMs !== null
          ? Math.min(freshRow.created_at + WF_MCP_TASK_MAX_TTL_MS, freshRow.created_at + normalizeMcpTaskTtlMs(task.ttlMs))
          : freshRow.expires_at;

      if (task.status === "working") {
        const nextMeta: WorkflowMcpTaskMeta = {
          ...meta,
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          status: "working",
          ...(task.statusMessage ? { statusMessage: task.statusMessage } : { statusMessage: undefined }),
          pollIntervalMs,
          ...(task.ttlMs !== null ? { ttlMs: normalizeMcpTaskTtlMs(task.ttlMs) } : {}),
          ...(task.lastUpdatedAt ? { lastUpdatedAt: task.lastUpdatedAt } : {}),
          consecutivePollErrors: 0,
        };
        delete nextMeta.lastPollError;
        inTransaction(t, () => {
          t.ctx.storage.sql.exec(
            `UPDATE workflow_waits
                SET meta_json = ?2,
                    next_poll_at = ?3,
                    expires_at = ?4
              WHERE wait_id = ?1 AND status = 'waiting'`,
            freshRow.wait_id,
            buildMetaJson(nextMeta),
            pollNow + pollIntervalMs,
            boundedExpiresAt,
          );
        });
        return;
      }

      // task.status === "input_required"
      const validated = validateMcpTaskInputRequests(task.inputRequests);
      if (!validated.ok) {
        t.ctx.waitUntil(
          cancelMcpTask(
            server,
            {
              taskId: meta.taskId,
              protocolVersion: meta.protocolVersion,
              ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
            },
            { env: t.env, agent: cfg },
          ).catch(() => {}),
        );
        await safeResolveWait(
          freshRow.wait_id,
          buildTerminalTaskErrorOutcome("mcp_task_input_unsupported", validated.reason, toolName, meta.taskId),
          meta.taskId,
          toolName,
        );
        return;
      }

      const answeredSet = new Set(meta.answeredInputKeys);
      const nextEntry = validated.entries.find((e) => !answeredSet.has(e.key));
      if (!nextEntry) {
        // Eventual consistency after tasks/update: keep polling until server drops the answered key.
        const nextMeta: WorkflowMcpTaskMeta = {
          ...meta,
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          status: "working",
          pollIntervalMs,
          consecutivePollErrors: 0,
        };
        delete nextMeta.lastPollError;
        inTransaction(t, () => {
          t.ctx.storage.sql.exec(
            `UPDATE workflow_waits
                SET meta_json = ?2,
                    next_poll_at = ?3,
                    expires_at = ?4
              WHERE wait_id = ?1 AND status = 'waiting'`,
            freshRow.wait_id,
            buildMetaJson(nextMeta),
            pollNow + pollIntervalMs,
            boundedExpiresAt,
          );
        });
        return;
      }

      const { prompt, mode } = buildMcpTaskPrompt(toolName, meta.taskId, nextEntry.key, nextEntry.input);
      const person = mode === "approval" && approvalPerson(freshRow.actor);
      if (person) prompt.person = person;
      const nextMeta: WorkflowMcpTaskMeta = {
        ...meta,
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        status: "input_required",
        ...(task.statusMessage ? { statusMessage: task.statusMessage } : {}),
        pollIntervalMs,
        ...(task.ttlMs !== null ? { ttlMs: normalizeMcpTaskTtlMs(task.ttlMs) } : {}),
        ...(task.lastUpdatedAt ? { lastUpdatedAt: task.lastUpdatedAt } : {}),
        pendingInputKey: nextEntry.key,
        pendingInputMode: mode,
        consecutivePollErrors: 0,
      };
      delete nextMeta.lastPollError;
      inTransaction(t, () => {
        const cur = deps.readWorkflowWait(t, freshRow.wait_id);
        if (!cur || cur.status !== "waiting") return;
        const upd = t.ctx.storage.sql.exec(
          `UPDATE workflow_waits
              SET prompt_json = ?2,
                  meta_json = ?3,
                  next_poll_at = NULL,
                  expires_at = ?4
            WHERE wait_id = ?1 AND status = 'waiting'`,
          freshRow.wait_id,
          JSON.stringify(prompt),
          buildMetaJson(nextMeta),
          boundedExpiresAt,
        );
        if (upd.rowsWritten > 0) {
          if (
            queueWorkflowInputRequiredOutbox(
              t,
              freshRow.workflow_id,
              {
                waitId: freshRow.wait_id,
                kind: "mcp_task",
                toolName,
                prompt,
                expiresAt: boundedExpiresAt,
              },
              { eventSuffix: nextEntry.key },
            )
          ) {
            queuedOutbox = true;
          }
        }
      });
    } catch (err) {
      if (t.destroying) return;
      const classified = classifyPollError(err);
      if (classified.kind === "permanent") {
        await safeResolveWait(
          freshRow.wait_id,
          buildTerminalTaskErrorOutcome(classified.code, classified.message, toolName, meta.taskId),
          meta.taskId,
          toolName,
        );
        return;
      }
      const nextErrors = meta.consecutivePollErrors + 1;
      const errNow = Date.now();
      const lastPollError = truncateErrText(classified.message, 500);
      if (errNow >= freshRow.expires_at) {
        await safeResolveWait(
          freshRow.wait_id,
          buildTerminalTaskErrorOutcome(
            "mcp_task_poll_failed",
            `Polling MCP task '${meta.taskId}' failed after ${nextErrors} consecutive attempt(s): ${lastPollError}`,
            toolName,
            meta.taskId,
            { attempts: nextErrors, lastPollError },
          ),
          meta.taskId,
          toolName,
        );
        return;
      }
      const backoffMs = Math.min(
        WF_MCP_TASK_MAX_ERROR_BACKOFF_MS,
        meta.pollIntervalMs * 2 ** Math.min(nextErrors - 1, 10),
      );
      const nextMeta: WorkflowMcpTaskMeta = {
        ...meta,
        consecutivePollErrors: nextErrors,
        lastPollError,
      };
      inTransaction(t, () => {
        t.ctx.storage.sql.exec(
          `UPDATE workflow_waits SET meta_json = ?2, next_poll_at = ?3 WHERE wait_id = ?1 AND status = 'waiting'`,
          freshRow.wait_id,
          buildMetaJson(nextMeta),
          errNow + backoffMs,
        );
      });
    }
  };

  const width = Math.min(MCP_TASK_POLL_BATCH_CONCURRENCY, due.length);
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (!t.destroying) {
        const idx = nextIdx++;
        if (idx >= due.length) return;
        await pollOne(due[idx]!);
      }
    }),
  );

  inTransaction(t, () => {
    scheduleMcpTaskPollAlarmSync(t);
    deps.scheduleExpiryAlarmSync(t);
  });
  await t.alarmJobs.rearm().catch(() => {});
  if (queuedOutbox && deps.armDeliveryAlarmAndDrain) {
    await deps.armDeliveryAlarmAndDrain(t).catch(() => {});
  }
  await deps.expireDueWaits(t).catch(() => {});
  return polled;
}

export async function answerMcpTaskInputWait(
  t: Agent,
  row: WorkflowWaitRow,
  body: WorkflowWaitAnswerBody | undefined,
  trustedResponder: boolean,
  deps: {
    wakeWorkflow: WorkflowWakeLauncher;
    readWorkflow: (t: Agent, workflowId: string) => WorkflowRecord | null;
    readWorkflowWait: (t: Agent, waitId: string) => WorkflowWaitRow | null;
    resolveWorkflowWait: (
      t: Agent,
      waitId: string,
      outcome: WaitOutcome,
      options?: { answerJson?: string | null; wakeWorkflow?: WorkflowWakeLauncher },
    ) => Promise<{ status: "delivered" | "duplicate" | "closed"; workflowId?: string; stillParked?: boolean }>;
    scheduleExpiryAlarmSync: (t: Agent) => void;
  },
): Promise<WorkflowWaitResponse> {
  const cfg = t.requireConfig();
  const meta = extractMcpTaskMetaFromRow(row);
  if (!meta) {
    throw apiError("mcp_task_protocol_error", `MCP task wait '${row.wait_id}' is missing metadata`);
  }
  if (meta.status !== "input_required" || !meta.pendingInputKey) {
    throw apiError(
      "task_running",
      `MCP task wait '${row.wait_id}' is currently running (${meta.status}) and not requesting input`,
    );
  }

  let activeSet = answeringMcpTaskWaits.get(t);
  if (activeSet?.has(row.wait_id)) {
    throw new ApiError(409, "input_answer_in_progress", "An answer for this MCP task input is already in progress");
  }
  if (!activeSet) {
    activeSet = new Set();
    answeringMcpTaskWaits.set(t, activeSet);
  }
  activeSet.add(row.wait_id);

  try {
    const approved = body?.approved ?? true;
    if (body?.message !== undefined && approved) {
      throw new ApiError(400, "invalid_request", "`message` is a reason for a decline: send it with `approved: false`");
    }

    const server = (cfg.mcpServers ?? []).find(
      (s) => s.name === meta.serverName && s.url === meta.serverUrl,
    );
    if (server?.auth?.type === "runtime" && !trustedResponder) {
      throw new ApiError(403, "forbidden", "A tenant credential must respond to signed tool inputs");
    }
    if (
      approved &&
      meta.pendingInputMode === "form" &&
      (!body?.answer || typeof body.answer !== "object" || Array.isArray(body.answer))
    ) {
      throw new ApiError(400, "invalid_approval", "Answer the tool form with an object");
    }

    const toolName = row.tool_name ?? meta.remoteName;
    if (!server) {
      await deps.resolveWorkflowWait(
        t,
        row.wait_id,
        buildTerminalTaskErrorOutcome(
          "mcp_task_failed",
          `MCP server '${meta.serverName}' is no longer configured or its URL changed`,
          toolName,
          meta.taskId,
        ),
        { wakeWorkflow: deps.wakeWorkflow },
      );
      const workflow = deps.readWorkflow(t, row.workflow_id);
      if (!workflow) throw apiError("workflow_not_found", "No workflow with that id on this agent");
      return {
        ok: true,
        status: "delivered",
        waitId: row.wait_id,
        inputId: row.wait_id,
        workflowId: row.workflow_id,
        workflow,
      };
    }

    const inputKey = meta.pendingInputKey;
    const inputResponse: { action: "accept" | "decline"; content?: unknown } = approved
      ? {
          action: "accept",
          ...(body?.answer !== undefined ? { content: body.answer } : {}),
        }
      : { action: "decline" };

    const approvalCall =
      meta.pendingInputMode === "approval" && approved && server.auth?.type === "runtime"
        ? {
            runId: row.workflow_id,
            callId: row.wait_id,
            ...(row.actor ? { actor: row.actor } : {}),
            approval: {
              input: row.wait_id,
              by: { id: body?.actor || cfg.id },
              at: Date.now(),
            },
          }
        : undefined;

    try {
      await updateMcpTask(
        server,
        {
          taskId: meta.taskId,
          protocolVersion: meta.protocolVersion,
          ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
        },
        { [inputKey]: inputResponse },
        { env: t.env, agent: cfg, ...(approvalCall ? { call: approvalCall } : {}) },
      );
    } catch (err) {
      if (err instanceof McpAuthExpiredError) {
        await deps.resolveWorkflowWait(
          t,
          row.wait_id,
          buildTerminalTaskErrorOutcome("mcp_auth_expired", err.message, toolName, meta.taskId),
          { wakeWorkflow: deps.wakeWorkflow },
        );
        const workflow = deps.readWorkflow(t, row.workflow_id);
        if (!workflow) throw apiError("workflow_not_found", "No workflow with that id on this agent");
        return {
          ok: true,
          status: "delivered",
          waitId: row.wait_id,
          inputId: row.wait_id,
          workflowId: row.workflow_id,
          workflow,
        };
      }
      if (err instanceof McpJsonRpcError && err.code === -32602) {
        await deps.resolveWorkflowWait(
          t,
          row.wait_id,
          buildTerminalTaskErrorOutcome("mcp_task_expired", err.message, toolName, meta.taskId),
          { wakeWorkflow: deps.wakeWorkflow },
        );
        const workflow = deps.readWorkflow(t, row.workflow_id);
        if (!workflow) throw apiError("workflow_not_found", "No workflow with that id on this agent");
        return {
          ok: true,
          status: "delivered",
          waitId: row.wait_id,
          inputId: row.wait_id,
          workflowId: row.workflow_id,
          workflow,
        };
      }
      if (err instanceof McpJsonRpcError) {
        if (err.code === -32021 || err.code === -32600 || err.code === -32601) {
          throw apiError("mcp_task_protocol_error", err.message);
        }
        throw apiError("mcp_task_poll_failed", err.message);
      }
      if (err instanceof McpHttpStatusError) {
        if (err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
          throw apiError("mcp_task_protocol_error", err.message);
        }
        throw apiError("mcp_task_poll_failed", err.message);
      }
      throw err;
    }

    const now = Date.now();
    const nextPollAt = now + meta.pollIntervalMs;
    const answeredKeys = meta.answeredInputKeys.includes(inputKey)
      ? meta.answeredInputKeys
      : [...meta.answeredInputKeys, inputKey];
    const nextMeta: WorkflowMcpTaskMeta = {
      ...meta,
      status: "working",
      answeredInputKeys: answeredKeys,
      consecutivePollErrors: 0,
    };
    delete nextMeta.pendingInputKey;
    delete nextMeta.pendingInputMode;

    const answerJson = JSON.stringify({
      ...(body?.approved !== undefined ? { approved: body.approved } : {}),
      ...(body?.answer !== undefined ? { answer: body.answer } : {}),
      ...(typeof body?.message === "string" && body.message.trim() ? { message: body.message.trim() } : {}),
      ...(body?.actor ? { actor: body.actor } : {}),
    });

    const outcome = inTransaction(t, () => {
      const fresh = deps.readWorkflowWait(t, row.wait_id);
      if (!fresh) return "closed" as const;
      if (fresh.status !== "waiting") {
        return fresh.status === "resolved" ? ("duplicate" as const) : ("closed" as const);
      }
      t.ctx.storage.sql.exec(
        `UPDATE workflow_waits
            SET prompt_json = NULL,
                meta_json = ?2,
                answer_json = ?3,
                next_poll_at = ?4
          WHERE wait_id = ?1 AND status = 'waiting'`,
        row.wait_id,
        buildMetaJson(nextMeta),
        answerJson,
        nextPollAt,
      );
      scheduleMcpTaskPollAlarmSync(t);
      deps.scheduleExpiryAlarmSync(t);
      return "delivered" as const;
    });

    await t.alarmJobs.rearm().catch(() => {});

    if (outcome === "closed") {
      throw apiError("workflow_wait_closed", `Workflow wait '${row.wait_id}' is closed`);
    }

    const workflow = deps.readWorkflow(t, row.workflow_id);
    if (!workflow) throw apiError("workflow_not_found", "No workflow with that id on this agent");
    return {
      ok: true,
      status: outcome,
      waitId: row.wait_id,
      inputId: row.wait_id,
      workflowId: row.workflow_id,
      workflow,
    };
  } finally {
    activeSet.delete(row.wait_id);
    if (activeSet.size === 0) answeringMcpTaskWaits.delete(t);
  }
}

/** Fire best-effort `tasks/cancel` calls for cancelled/expired MCP task waits. */
export async function cancelMcpTasksBestEffort(
  t: Agent,
  targets: readonly McpTaskCancelTarget[],
): Promise<void> {
  if (targets.length === 0 || t.destroying) return;
  const cfg = t.readConfigOrNull();
  if (!cfg) return;
  const servers = cfg.mcpServers ?? [];
  const seen = new Set<string>();
  const unique: Array<{ server: (typeof servers)[number]; target: McpTaskCancelTarget }> = [];
  for (const target of targets) {
    const key = `${target.serverName}\0${target.taskId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const server = servers.find((s) => s.name === target.serverName && s.url === target.serverUrl);
    if (!server) continue;
    unique.push({ server, target });
  }
  if (unique.length === 0) return;

  let nextIdx = 0;
  const width = Math.min(MCP_TASK_POLL_BATCH_CONCURRENCY, unique.length);
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (!t.destroying) {
        const idx = nextIdx++;
        if (idx >= unique.length) return;
        const item = unique[idx]!;
        await cancelMcpTask(
          item.server,
          {
            taskId: item.target.taskId,
            protocolVersion: item.target.protocolVersion,
            ...(item.target.sessionId ? { sessionId: item.target.sessionId } : {}),
          },
          { env: t.env, agent: cfg },
        ).catch(() => {});
      }
    }),
  );
}
