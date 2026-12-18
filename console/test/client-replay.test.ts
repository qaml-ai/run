import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { selectApi } from "@/lib/client/api";
import type { CaseResult, EvalRunView } from "../../v2/worker/src/evals/types";

const fetcher = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
beforeEach(() => { vi.stubGlobal("fetch", fetcher); });
afterEach(() => {
  selectApi();
  vi.unstubAllGlobals();
  fetcher.mockReset();
});

const id = "evr_Ab_12";
const original = { text: "Done", calls: ["lookup"] };
const replay = { agentId: "agt_1", runId: "run_1", turn: 2, atSeq: 15, original };
const trial = {
  variant: "replay", caseId: "a", score: null, runRef: null, outputExcerpt: null, graders: [],
  metrics: { costUsd: 0.03, inputTokens: 12, outputTokens: 4, cacheReadTokens: 0, durationMs: 300 },
  replay: { calls: ["read"], lastTurn: 6 },
};
const grader = { id: "lookup", type: "tool_call", required: true, status: "fail", turn: 4, score: 0, weight: 1 } as const;

describe.each(["v2", "v3"])("%s replay", version => {
  it("does not automatically resubmit a paid replay during a rollout", async () => {
    const { startReplay } = selectApi(version === "v3").api;
    fetcher.mockResolvedValueOnce(Response.json({ error: { code: "updating" } }, { status: 503 }));
    const start = startReplay({ session: "s", run: "r" }, { turn: 1, overrides: {}, trials: 1, maxSpendUsd: 2 });
    await expect(start).rejects.toMatchObject({ status: 503, code: "updating" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("reads the v2 eval view and picks the failed turn in order of divergence, required grader and last turn", async () => {
    const { getReplay } = selectApi(version === "v3").api;
    const signal = new AbortController().signal;
    const divergence = { turn: 5, expected: ["lookup"], actual: ["read"], reason: "No match" };
    const results = [
      { ...trial, trial: 1, status: "diverged", replay: { ...trial.replay, divergence }, graders: [grader],
        metrics: { ...trial.metrics, costPending: true }, error: { code: "mismatch", message: "Mismatch" } },
      { ...trial, trial: 2, status: "fail", outputExcerpt: "Partial", graders: [
        { ...grader, required: false, turn: 2 }, { ...grader, status: "pass", turn: 3 }, grader,
      ] },
      { ...trial, trial: 3, status: "run_error" },
      { ...trial, trial: 4, status: "pass" },
      { ...trial, trial: 5, status: "completed" },
      { ...trial, trial: 6, status: "skipped", replay: undefined },
    ] satisfies CaseResult[];
    fetcher.mockResolvedValueOnce(Response.json({
      id, replay, results, status: "failed", error: { code: "failure", message: "Stopped" },
    } satisfies Partial<EvalRunView>));
    const base = { costUsd: 0.03, costPending: false, calls: ["read"], lastTurn: 6 };
    expect(await getReplay(id, signal)).toStrictEqual({
      id, status: "failed", error: "Stopped", sessionId: "agt_1", runId: "run_1", turn: 2, original,
      trials: [
        { ...base, trial: 1, status: "diverged", costPending: true, divergence, error: "Mismatch", failedTurn: 5 },
        { ...base, trial: 2, status: "fail", outputExcerpt: "Partial", failedTurn: 4 },
        { ...base, trial: 3, status: "run_error", failedTurn: 6 },
        { ...base, trial: 4, status: "pass" },
        { ...base, trial: 5, status: "completed" },
        { trial: 6, status: "skipped", costUsd: 0.03, costPending: false },
      ],
    });
    expect(fetcher).toHaveBeenCalledWith("/console/v2/evals/runs/evr_Ab_12",
      expect.objectContaining({ method: "GET", signal, body: undefined }));
  });

  it("cancels through v2 and reads cancellation before results arrive", async () => {
    const { getReplay, cancelReplay } = selectApi(version === "v3").api;
    const view = { id, replay, status: "running", cancelling: true, error: null };
    fetcher.mockResolvedValueOnce(Response.json(view));
    expect(await cancelReplay(id)).toBeUndefined();
    expect(fetcher).toHaveBeenCalledWith("/console/v2/evals/runs/evr_Ab_12/cancel",
      expect.objectContaining({ method: "POST", body: "{}" }));
    fetcher.mockResolvedValueOnce(Response.json(view));
    expect(await getReplay(id)).toStrictEqual({
      id, status: "running", cancelling: true, sessionId: "agt_1", runId: "run_1", turn: 2, original, trials: [],
    });
  });

  it("rejects invalid IDs before either request and rejects ordinary eval runs", async () => {
    const { getReplay, cancelReplay } = selectApi(version === "v3").api;
    for (const invalid of ["run_1", "evr_", "evr_1/cancel", "evr_a-b", "evr_1?results=false"]) {
      for (const readOrCancel of [getReplay, cancelReplay]) {
        const error = await readOrCancel(invalid).catch(e => e);
        expect(error).toBeInstanceOf(ApiError);
        expect(error.status).toBe(400);
      }
    }
    expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockResolvedValueOnce(Response.json({ id, status: "completed", results: [] }));
    await expect(getReplay(id)).rejects.toBeInstanceOf(ApiError);
  });
});
