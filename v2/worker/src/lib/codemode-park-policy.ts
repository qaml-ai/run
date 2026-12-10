/**
 * Shared park-policy module for camelRun codemode (background workflows & foreground codemode).
 *
 * Single source of truth for foreground Class A barrier predicates, wait/input TTL bounds,
 * workflow wait kinds, and bounded preload thresholds. Keep internal runtime limits as code
 * constants here so `v2/config/settings.json` stays synced only with real env bindings/vars.
 */
import type { TaskId, TaskRecord } from "@earendil-works/pi-durable";
import { ApiError, type AgentConfig } from "../types.ts";

/** Task statuses reported by `pi-durable` `TaskRecord.state.status`. */
export type CodemodeNestedTaskStatus =
  | TaskRecord<unknown, unknown, unknown>["state"]["status"]
  | undefined;

/** Snapshot of an in-flight nested tool call evaluated by a codemode park barrier predicate. */
export interface CodemodeBarrierCallState {
  readonly taskId: TaskId;
  readonly toolName: string;
  readonly status: CodemodeNestedTaskStatus;
  readonly abortRequested: boolean;
  readonly startedAt: number;
  readonly now: number;
}

/** Predicate deciding whether one outstanding nested call qualifies the outer codemode run to park. */
export type CodemodeParkBarrierPredicate = (call: CodemodeBarrierCallState) => boolean;

/**
 * Class A park policy: only nested calls already parked at pi-durable (`sleeping` or `waiting`,
 * and not abort-marked) satisfy the barrier. Class B timer policies compose on top of this later.
 */
export function isClassAParkedCall(call: CodemodeBarrierCallState): boolean {
  return !call.abortRequested && (call.status === "sleeping" || call.status === "waiting");
}

/** Default TTL for foreground human inputs (`ask_human`, signed-MCP elicitation) and client-executed tools (14 d). */
export const DEFAULT_HUMAN_INPUT_TTL_MS = 14 * 24 * 60 * 60 * 1000;

export const WF_HUMAN_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 h
export const WF_HUMAN_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 d

export const WF_MAX_PARKED_PER_AGENT = 128;
export const WF_MAX_PARKS = 200;

export const WF_PRELOAD_INLINE_MAX_BYTES = 16 * 1024;
export const WF_PRELOAD_TOTAL_MAX_BYTES = 4 * 1024 * 1024;

export const WF_SLEEP_PARK_THRESHOLD_MS = 2_000;
export const WF_SLEEP_PARK_MAX_MS = WF_HUMAN_MAX_TTL_MS;

export function shouldParkSleep(ms: number): boolean {
  return Number.isFinite(ms) && ms > WF_SLEEP_PARK_THRESHOLD_MS;
}

export function isInteractiveWaitKind(kind: WorkflowWaitKind): boolean {
  return kind === "human" || kind === "approval" || kind === "client_tool";
}

export function isInteractiveWorkflowWait(wait: {
  kind: WorkflowWaitKind;
  prompt?: Record<string, unknown>;
  mcpTask?: { status?: string };
}): boolean {
  if (wait.kind === "mcp_task") {
    return wait.mcpTask?.status === "input_required" || wait.prompt !== undefined;
  }
  return isInteractiveWaitKind(wait.kind) && !(wait.kind === "client_tool" && wait.prompt?.wsTool === true);
}

export function hasInteractiveWait(
  waits?: ReadonlyArray<{ kind: WorkflowWaitKind; prompt?: Record<string, unknown>; mcpTask?: { status?: string } }>,
): boolean {
  return Boolean(waits?.some(isInteractiveWorkflowWait));
}

/**
 * Owner-declared mutating classification for `wf.tool`: checks `tools[].mutating` and
 * `mcpServers[].mutatingTools` (overriding untrusted MCP `ToolAnnotations`).
 */
export function isOwnerMutatingTool(
  toolName: string,
  cfg?: Pick<AgentConfig, "tools" | "mcpServers"> | null,
): boolean {
  if (!cfg) return false;
  if (cfg.tools?.some((t) => t.name === toolName && t.mutating === true)) {
    return true;
  }
  for (const server of cfg.mcpServers ?? []) {
    if (!server.mutatingTools?.length) continue;
    const prefix = `${server.name}__`;
    if (!toolName.startsWith(prefix)) continue;
    const bare = toolName.slice(prefix.length);
    if (
      server.mutatingTools.includes("*") ||
      server.mutatingTools.includes(toolName) ||
      server.mutatingTools.includes(bare)
    ) {
      return true;
    }
  }
  return false;
}

export const MCP_TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
export const WF_MAX_CONCURRENT_MCP_TASKS = 32;
export const WF_MCP_TASK_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 h
export const WF_MCP_TASK_MAX_TTL_MS = 24 * 60 * 60 * 1000; // 24 h
export const WF_MCP_TASK_DEFAULT_POLL_MS = 5_000;
export const WF_MCP_TASK_MIN_POLL_MS = 1_000;
export const WF_MCP_TASK_MAX_POLL_MS = 60_000;
export const WF_MCP_TASK_MAX_ERROR_BACKOFF_MS = 5 * 60 * 1000; // 5 min

export const WORKFLOW_WAIT_KINDS = [
  "human",
  "approval",
  "client_tool",
  "mcp_task",
  "webhook_callback",
  "child_run",
  "timer",
  "slow_call",
] as const;

export type WorkflowWaitKind = (typeof WORKFLOW_WAIT_KINDS)[number];

export type McpToolTaskSupport = "forbidden" | "optional" | "required";

export interface McpTaskNegotiationInput {
  serverSupportsTasks: boolean;
  toolTaskSupport?: McpToolTaskSupport;
  callerCanPark: boolean;
}

export type McpTaskNegotiationDecision =
  | { mode: "task_augmented" }
  | { mode: "standard" }
  | { mode: "reject_unsupported"; code: "mcp_task_unsupported"; message: string };

/**
 * Pre-send MCP Tasks negotiation (spec 2026-07-28, B-M3): decide BEFORE sending `tools/call`
 * whether to attach the `io.modelcontextprotocol/tasks` client capability. Never upgrades a
 * non-task call mid-flight.
 */
export function decideMcpTaskAugmentation(input: McpTaskNegotiationInput): McpTaskNegotiationDecision {
  if (!input.serverSupportsTasks || input.toolTaskSupport === "forbidden") {
    return { mode: "standard" };
  }
  if (!input.callerCanPark) {
    if (input.toolTaskSupport === "required") {
      return {
        mode: "reject_unsupported",
        code: "mcp_task_unsupported",
        message: "This MCP tool requires asynchronous task execution (run in a background workflow with wait: false)",
      };
    }
    return { mode: "standard" };
  }
  return { mode: "task_augmented" };
}

/** Bound an MCP Task's TTL by 24 h (falls back to 24 h when null/absent; >= 50 ms for tests). */
export function normalizeMcpTaskTtlMs(serverTtlMs: unknown): number {
  if (serverTtlMs === null || serverTtlMs === undefined) {
    return WF_MCP_TASK_DEFAULT_TTL_MS;
  }
  if (typeof serverTtlMs === "number" && Number.isFinite(serverTtlMs) && serverTtlMs > 0) {
    return Math.min(Math.max(50, Math.round(serverTtlMs)), WF_MCP_TASK_MAX_TTL_MS);
  }
  return WF_MCP_TASK_DEFAULT_TTL_MS;
}

/** Clamp server-advised `pollIntervalMs` into [1 s, 60 s] (default 5 s). */
export function clampMcpTaskPollIntervalMs(pollIntervalMs: unknown): number {
  if (typeof pollIntervalMs === "number" && Number.isFinite(pollIntervalMs) && pollIntervalMs > 0) {
    return Math.min(Math.max(WF_MCP_TASK_MIN_POLL_MS, Math.round(pollIntervalMs)), WF_MCP_TASK_MAX_POLL_MS);
  }
  return WF_MCP_TASK_DEFAULT_POLL_MS;
}
/**
 * Normalize an `ask_human` / interactive wait TTL (`timeoutSeconds`): defaults to 24 h, capped at 30 d.
 * Allows sub-second finite values (>= 50 ms) for deterministic tests.
 */
export function normalizeHumanWaitTtlMs(timeoutSeconds?: unknown): number {
  if (timeoutSeconds === undefined || timeoutSeconds === null) {
    return WF_HUMAN_DEFAULT_TTL_MS;
  }
  const n = typeof timeoutSeconds === "number" ? timeoutSeconds : Number(timeoutSeconds);
  if (!Number.isFinite(n) || n <= 0) {
    throw new ApiError(400, "invalid_request", "`timeoutSeconds` must be a positive number");
  }
  return Math.min(Math.max(50, Math.round(n * 1000)), WF_HUMAN_MAX_TTL_MS);
}
