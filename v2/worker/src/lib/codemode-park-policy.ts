/**
 * Shared park-policy module for camelRun codemode (background workflows & foreground codemode).
 *
 * Single source of truth for Class A (immediate 0 s park) vs Class B (timer-based park) vs never-park
 * classification, foreground barrier predicates, wait TTL bounds, bounded preload thresholds, per-tool
 * ceilings, and normalized `tool_timeout` error payloads. Keep internal runtime limits as code constants
 * here so `v2/config/settings.json` stays synced only with real env bindings/vars.
 */
import type { TaskId, TaskRecord } from "@earendil-works/pi-durable";
import { ApiError } from "../types.ts";
import { EGRESS_DEADLINES } from "./egress.ts";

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

export const WF_AUTO_PARK_THRESHOLD_MS = 15_000;
export const WF_CHILD_PARK_THRESHOLD_MS = 120_000;

export const WF_HUMAN_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 h
export const WF_HUMAN_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 d
export const WF_CLIENT_TOOL_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 d

export const WF_MAX_PARKED_PER_AGENT = 128;
export const WF_MAX_PARKS = 200;
export const WF_MAX_HELD_CALLS_PER_AGENT = 8;

export const WF_PRELOAD_INLINE_MAX_BYTES = 16 * 1024;
export const WF_PRELOAD_TOTAL_MAX_BYTES = 4 * 1024 * 1024;

export const WF_CEILING_GRACE_MS = 10_000;

export const WF_TOOL_CEILINGS_MS = Object.freeze({
  mcp: EGRESS_DEADLINES.mcpCallMs + WF_CEILING_GRACE_MS,
  webFetch: EGRESS_DEADLINES.webFetchMs + WF_CEILING_GRACE_MS,
  bashDefault: 60_000 + WF_CEILING_GRACE_MS,
  bashMax: 1_170_000 + WF_CEILING_GRACE_MS,
});

export type WorkflowWaitKind =
  | "human"
  | "approval"
  | "client_tool"
  | "mcp_task"
  | "webhook_callback"
  | "child_run"
  | "timer"
  | "slow_call";

export type ParkClass = "class_a" | "class_b" | "never";

export interface ToolParkClassification {
  parkClass: ParkClass;
  kind?: WorkflowWaitKind;
  thresholdMs: number;
}

const LOCAL_NEVER_PARK_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "list_files",
  "grep_files",
  "delete_file",
  "memory_list",
  "memory_read",
  "memory_write",
  "memory_delete",
  "search_skills",
  "read_skill",
  "history_search",
  "history_read",
  "history_list",
]);

const CHILD_RUN_TOOLS = new Set(["delegate", "wait_agent", "send_message"]);

export interface ToolPolicySpec {
  requiresApproval?: boolean;
  approvalRequired?: boolean;
  client?: boolean;
  url?: string;
  async?: boolean;
  mcpTasks?: boolean;
}

/** Classify a tool call into immediate Class A, timer-backed Class B, or never-park. */
export function classifyToolParkPolicy(toolName: string, spec?: ToolPolicySpec): ToolParkClassification {
  if (toolName === "ask_human") {
    return { parkClass: "class_a", kind: "human", thresholdMs: 0 };
  }
  if (spec?.requiresApproval || spec?.approvalRequired) {
    return { parkClass: "class_a", kind: "approval", thresholdMs: 0 };
  }
  if (spec?.client && !spec.url) {
    return { parkClass: "class_a", kind: "client_tool", thresholdMs: 0 };
  }
  if (spec?.async) {
    return { parkClass: "class_a", kind: "webhook_callback", thresholdMs: 0 };
  }
  if (spec?.mcpTasks) {
    return { parkClass: "class_a", kind: "mcp_task", thresholdMs: 0 };
  }
  if (LOCAL_NEVER_PARK_TOOLS.has(toolName)) {
    return { parkClass: "never", thresholdMs: Number.POSITIVE_INFINITY };
  }
  if (CHILD_RUN_TOOLS.has(toolName)) {
    return { parkClass: "class_b", kind: "child_run", thresholdMs: WF_CHILD_PARK_THRESHOLD_MS };
  }
  return { parkClass: "class_b", kind: "slow_call", thresholdMs: WF_AUTO_PARK_THRESHOLD_MS };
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

export interface NormalizedToolTimeoutError {
  ok: false;
  message: string;
  properties: {
    error: "tool_timeout";
    code: "tool_timeout";
    tool: string;
    callId?: number | string;
    stepKey?: string;
    elapsedMs: number;
    retryable: boolean;
    outcomeKnown: false;
  };
}

/** Build the normalized catchable `tool_timeout` error payload shared by sandbox calls. */
export function normalizeToolTimeoutError(input: {
  toolName: string;
  callId?: number | string;
  stepKey?: string;
  elapsedMs: number;
  retryable?: boolean;
}): NormalizedToolTimeoutError {
  const elapsedMs = Math.max(0, Math.round(input.elapsedMs));
  return {
    ok: false,
    message: `Tool ${input.toolName} timed out after ${elapsedMs}ms`,
    properties: {
      error: "tool_timeout",
      code: "tool_timeout",
      tool: input.toolName,
      ...(input.callId !== undefined ? { callId: input.callId } : {}),
      ...(input.stepKey !== undefined ? { stepKey: input.stepKey } : {}),
      elapsedMs,
      retryable: input.retryable ?? false,
      outcomeKnown: false,
    },
  };
}
