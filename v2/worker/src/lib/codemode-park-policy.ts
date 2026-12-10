import type { TaskId } from "@earendil-works/pi-durable";

/** Task statuses reported by `pi-durable` `TaskRecord.state.status`. */
export type CodemodeNestedTaskStatus =
  | "pending"
  | "running"
  | "sleeping"
  | "waiting"
  | "completing"
  | "terminal"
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
