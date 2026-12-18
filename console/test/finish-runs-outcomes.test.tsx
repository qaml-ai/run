import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RunsEnded } from "@/pages/home/outcomes/runs-ended";

vi.mock("@/lib/client/api", async importOriginal => {
  const { selectApi } = await importOriginal<typeof import("@/lib/client/api")>();
  return selectApi(true);
});

const day = (date: number) => +new Date(2026, 11, date);
const now = +new Date(2026, 11, 14, 13);
const period = {
  runs: 20, completed: 14, failed: 4, stopped: 2, active: 0,
  goalHits: 0, reachedRuns: 0, rate: null, truncated: false,
};
const scope = { ended: "true", since: String(day(8)), until: String(now), agent: "support" };

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  history.replaceState({ consoleIndex: 0 }, "", "/console/outcomes?agent=support");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/console/");
});

function show(handedOff: number | undefined, tools: Record<string, string[]> = { support: [], other: ["transfer"] }, truncated = false) {
  vi.stubGlobal("fetch", async (url: string) => {
    expect(new URL(url, location.origin).pathname).toBe("/console/v3/agents");
    return Response.json({ agents: Object.entries(tools).map(([slug, handoffTools]) => ({ slug, config: { handoffTools } })) });
  });
  const onOpen = vi.fn();
  render(<RunsEnded period={{ ...period, costUsd: 0, handedOff, truncated }} when="in the last 7 days" loading={false} failed={false}
    onRetry={vi.fn()} onOpen={onOpen} />);
  return onOpen;
}

function runsFilter() {
  return Object.fromEntries(new URLSearchParams(new URLSearchParams(location.search).get("runs")!));
}

it("measures nothing from a terminal count that stopped short", async () => {
  show(3, undefined, true);
  await screen.findByText("How runs ended can't be measured for this range.");
  expect(screen.queryByRole("img")).toBeNull();
});

it("splits the 20 runs into four disjoint counts and opens the matching runs for each", async () => {
  const user = userEvent.setup();
  const onOpen = show(3);
  await screen.findByRole("img", { name: "Completed 11, Handed off 3, Failed 4, Stopped 2" });
  expect(screen.getByText("20 runs in the last 7 days")).toBeTruthy();
  expect(screen.queryByText(/so no run counts as handed off/)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Handed off 3 15.0% of runs" }));
  expect(runsFilter()).toEqual({ ...scope, handedOff: "true" });
  await user.click(screen.getByRole("button", { name: "Completed 11 55.0% of runs" }));
  expect(runsFilter()).toEqual({ ...scope, status: "completed", handedOff: "false" });
  await user.click(screen.getByRole("button", { name: "Failed 4 20.0% of runs" }));
  await user.click(screen.getByRole("button", { name: "Stopped 2 10.0% of runs" }));
  expect(onOpen.mock.calls).toEqual([["failed"], ["cancelled"]]);
});

it.each([
  ["Completed", "The agent finished without an error or a handoff. That doesn't mean the person's problem was solved."],
  ["Handed off", "The agent ended the run with its handoff tool, passing the person to your team."],
  ["Failed", "The run ended with an error before the agent could finish."],
  ["Stopped", "Someone stopped the run before it finished."],
])("defines %s when its label is hovered", async (label, meaning) => {
  show(3);
  const trigger = await screen.findByText(label);
  expect(screen.queryByText(meaning)).toBeNull();
  await userEvent.hover(trigger);
  await screen.findByText(meaning, { selector: '[data-slot="tooltip-content"]' });
});

it.each([
  ["handoff receipts are incomplete", undefined],
  ["only an agent outside the selection can hand off and the count is zero", 0],
] as const)("keeps the three original parts when %s", async (_, handedOff) => {
  const onOpen = show(handedOff);
  await screen.findByRole("img", { name: "Completed 14, Failed 4, Stopped 2" });
  expect(screen.queryByRole("button", { name: /Handed off/ })).toBeNull();
  if (handedOff === 0) {
    expect(screen.getByText("support has no handoff tool, so no run counts as handed off.")).toBeTruthy();
  } else {
    expect(screen.queryByText(/so no run counts as handed off/)).toBeNull();
  }
  await userEvent.click(screen.getByRole("button", { name: "Completed 14 70.0% of runs" }));
  expect(onOpen).toHaveBeenCalledWith("completed");
});

it("explains a zero count across all agents when none has a handoff tool", async () => {
  history.replaceState({ consoleIndex: 0 }, "", "/console/outcomes");
  show(0, { support: [], billing: [] });
  await screen.findByText("None of your agents has a handoff tool, so no run counts as handed off.");
  expect(screen.queryByRole("button", { name: /Handed off/ })).toBeNull();
});

it("keeps a zero handoff count visible when the selected agent has a handoff tool", async () => {
  show(0, { support: ["transfer"] });
  await screen.findByRole("img", { name: "Completed 14, Handed off 0, Failed 4, Stopped 2" });
  expect(screen.getByRole("button", { name: /^Handed off 0 / })).toBeTruthy();
  expect(screen.queryByText(/so no run counts as handed off/)).toBeNull();
});
