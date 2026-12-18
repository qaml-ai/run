import type { CaseResult, EvalRunView } from "../../../../v2/worker/src/evals/types";
import { ApiError } from "../api";
import { request } from "./adapter-request";
import type { Replay, ReplayStart, ReplayTrial } from "./types";

export async function postReplay(path: string, { turn, overrides, trials, maxSpendUsd }: ReplayStart) {
  const body = { turn, overrides, tools: "recorded", trials, budget: { maxSpendUsd } };
  // Retrying a start can create a second billed eval run.
  const { id } = await request<{ id: string }>(path, undefined, { method: "POST", body, manualRetry: true });
  return { id };
}

function evalRunPath(id: string) {
  if (!/^evr_\w+$/.test(id)) throw new ApiError(400, "Invalid replay ID");
  return `/v2/evals/runs/${id}`;
}

function replayTrial({ trial, status, metrics, replay, graders, error, outputExcerpt }: CaseResult): ReplayTrial {
  const failedTurn = status === "pass" || status === "completed" ? undefined
    : replay?.divergence?.turn
      ?? graders.find(g => g.required && g.status === "fail" && g.turn)?.turn
      ?? replay?.lastTurn;
  return {
    trial, status, costUsd: metrics.costUsd, costPending: !!metrics.costPending,
    ...(replay && { calls: replay.calls }),
    ...(replay?.lastTurn !== undefined && { lastTurn: replay.lastTurn }),
    ...(replay?.divergence && { divergence: replay.divergence }),
    ...(error && { error: error.message }),
    ...(outputExcerpt != null && { outputExcerpt }),
    ...(failedTurn !== undefined && { failedTurn }),
  };
}

function replayView({ id, status, cancelling, error, replay, results }: EvalRunView): Replay {
  if (!replay) throw new ApiError(400, "Eval run is not a replay");
  const { agentId, runId, turn, original } = replay;
  return {
    id, status, sessionId: agentId, runId, turn, original,
    ...(cancelling !== undefined && { cancelling }),
    ...(error && { error: error.message }),
    trials: (results ?? []).map(replayTrial),
  };
}

export async function getReplay(id: string, signal?: AbortSignal): Promise<Replay> {
  return replayView(await request<EvalRunView>(evalRunPath(id), signal));
}

export async function cancelReplay(id: string): Promise<void> {
  await request(evalRunPath(id) + "/cancel", undefined, { method: "POST", body: {} });
}
