import { expect, it } from "vitest";
import { isHandedOff, runReason, runTitle, type ListRun } from "@/components/obs/drawers/run-list";

const run: ListRun = {
  id: "refund", sessionId: "ticket", agent: "support", personId: "p", actor: "Sam",
  status: "completed", startedAt: 0, durationMs: 200, costUsd: 0,
  failedTools: ["create_refund", "notify"], errorCode: null, errorCategory: null, errorSummary: null,
};

it("counts only an explicitly handed-off completion", () => {
  expect(isHandedOff({ status: "completed", handedOff: true })).toBe(true);
  expect(isHandedOff({ status: "completed", handedOff: false })).toBe(false);
  expect(isHandedOff({ status: "completed" })).toBe(false);
  for (const status of ["queued", "running", "input_required", "failed", "cancelled"] as const) {
    expect(isHandedOff({ status, handedOff: true })).toBe(false);
  }
});

it("names the first failed tool in relation to how the run ended", () => {
  expect(runReason({ ...run, handedOff: true })).toBe("create_refund failed before the handoff");
  expect(runReason({ ...run, handedOff: true, failedTools: [] })).toBeUndefined();
  expect(runReason({ ...run, handedOff: false })).toBe("create_refund failed along the way");
  expect(runReason(run)).toBe("create_refund failed along the way");
  expect(runReason({ ...run, status: "failed", handedOff: true, errorCategory: "timeout" })).toBe("create_refund timed out");
});

it("marks a possibly cut title at 120 Unicode code points, without cutting the message again", () => {
  const short = "a".repeat(118) + "🐪";
  expect(runTitle(short)).toBe(short);
  expect(runTitle(short + "!")).toBe(short + "!…");
  expect(runTitle(short + " ")).toBe(short + "…");
  expect(runTitle(short + "!?")).toBe(short + "!?…");
  for (const empty of [undefined, null, ""]) expect(runTitle(empty)).toBeUndefined();
});
