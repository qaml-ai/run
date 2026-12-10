/**
 * Shared park-policy module for camelRun codemode (background workflows & foreground codemode).
 *
 * Single source of truth for foreground Class A barrier predicates, wait/input TTL bounds,
 * workflow wait kinds, and bounded preload thresholds. Keep internal runtime limits as code
 * constants here so `v2/config/settings.json` stays synced only with real env bindings/vars.
 */
import type { TaskId, TaskRecord } from "@earendil-works/pi-durable";
import { ApiError } from "../types.ts";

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

export type WorkflowWaitKind =
  | "human"
  | "approval"
  | "client_tool"
  | "mcp_task"
  | "webhook_callback"
  | "child_run"
  | "timer"
  | "slow_call";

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
