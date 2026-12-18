import type { Replay, ReplayTrial } from "@/lib/client/types";

/** A replay's own status, in words. */
export const replayStatusWords: Record<string, string> = {
  queued: "Queued",
  running: "Running",
  completed: "Finished",
  completed_with_errors: "Finished with errors",
  budget_exhausted: "Stopped at your spend limit",
  cancelled: "Stopped",
  failed: "Failed",
};

/** One trial's outcome, in words. */
export const trialWords: Record<string, string> = {
  pass: "Passed",
  fail: "Failed",
  grader_error: "Couldn't be checked",
  run_error: "Run failed",
  skipped: "Skipped",
  completed: "Finished",
  diverged: "Stopped, no recorded match",
};

export const isActiveReplay = (replay?: Pick<Replay, "status">) => replay?.status === "queued" || replay?.status === "running";

export const callNames = (calls: string[]) => calls.join(" → ");

export const trialsCost = (trials: ReplayTrial[]) => trials.reduce((sum, trial) => sum + trial.costUsd, 0);
