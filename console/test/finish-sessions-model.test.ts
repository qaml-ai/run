import { expect, it } from "vitest";
import type { Session } from "@/lib/client/types";
import {
  countShows, knowsHandoffs, knowsStates, lastRunHandedOff, matchesShow, parseShow, sessionStatus, sortSessions,
} from "@/pages/sessions/model";

const base: Session = {
  id: "s1", key: "Ben Walsh", agent: "support", model: "example", repoId: null, branch: "main", createdAt: 1, updatedAt: 90,
};
const completed = { id: "r1", status: "completed", at: 20 } as const;
const handed: Session = { ...base, lastRun: completed, state: "idle", handedOff: true };

it("uses the session state even when the run flags contradict it", () => {
  const busy = { ...base, isRunning: true, waitingForAnswer: true };
  const quiet = { ...base, isRunning: false, waitingForAnswer: false };
  expect(sessionStatus({ ...busy, state: "idle" })).toBe("idle");
  expect(sessionStatus({ ...quiet, state: "active" })).toBe("running");
  expect(sessionStatus({ ...quiet, state: "waiting" })).toBe("waiting");
  expect(sessionStatus({ ...busy, state: "queued" })).toBe("queued");
  expect(sessionStatus(busy)).toBe("waiting");
  expect(sessionStatus({ ...busy, waitingForAnswer: false })).toBe("running");
  expect(sessionStatus(quiet)).toBe("idle");
});

it("requires a handoff on a completed latest run in an idle session", () => {
  expect(lastRunHandedOff(handed)).toBe(true);
  for (const state of ["active", "waiting", "queued"] as const) {
    expect(lastRunHandedOff({ ...handed, state })).toBe(false);
  }
  expect(lastRunHandedOff({ ...handed, state: undefined, isRunning: true })).toBe(false);
  expect(lastRunHandedOff({ ...handed, state: undefined, waitingForAnswer: true })).toBe(false);
  expect(lastRunHandedOff({ ...handed, lastRun: { ...completed, status: "failed" } })).toBe(false);
  expect(lastRunHandedOff({ ...handed, lastRun: null })).toBe(false);
  expect(lastRunHandedOff({ ...handed, handedOff: false })).toBe(false);
  expect(lastRunHandedOff({ ...handed, handedOff: undefined })).toBe(false);
});

it("detects each field independently, even if only a later row reports a negative handoff", () => {
  expect(knowsHandoffs([base])).toBe(false);
  expect(knowsStates([base])).toBe(false);
  const handoffs = [base, { ...base, handedOff: false }];
  expect(knowsHandoffs(handoffs)).toBe(true);
  expect(knowsStates(handoffs)).toBe(false);
  const states: Session[] = [base, { ...base, state: "idle" }];
  expect(knowsStates(states)).toBe(true);
  expect(knowsHandoffs(states)).toBe(false);
});

it("counts handed-off sessions as idle too and orders handoffs by latest run", () => {
  const recent = { ...handed, id: "s2", lastRun: { ...completed, id: "r2", at: 50 } };
  const queued: Session = { ...handed, id: "s3", state: "queued" };
  const rows = [handed, { ...base, id: "s4" }, queued, recent];
  expect(parseShow("handed-off")).toBe("handed-off");
  expect(matchesShow(handed, "idle")).toBe(true);
  expect(matchesShow(queued, "queued")).toBe(true);
  expect(countShows(rows)).toEqual({ all: 4, running: 0, waiting: 0, failed: 0, "handed-off": 2, idle: 3, queued: 1 });
  const matches = rows.filter(row => matchesShow(row, "handed-off"));
  expect(sortSessions(matches, "handed-off")).toEqual([recent, handed]);
});
