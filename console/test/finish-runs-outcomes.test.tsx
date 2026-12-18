import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readHandedOff } from "@/pages/home/outcomes/handed-off";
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
const scope = { since: String(day(8)), until: String(now), agent: "support" };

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

type Part = { runs: number; echo?: boolean; truncated?: boolean } | "error";

function summaries(parts: Part[], tools: Record<string, string[]> = { support: [], other: ["transfer"] }) {
  const queries: Record<string, string>[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    const { pathname, searchParams } = new URL(url, location.origin);
    if (pathname === "/console/v3/agents") return Response.json({
      agents: Object.entries(tools).map(([slug, handoffTools]) => ({ slug, config: { handoffTools } })),
    });
    if (pathname !== "/console/v3/runs/summary") throw new Error("Unexpected request " + url);
    const q = Object.fromEntries(searchParams);
    const part = parts[queries.length];
    queries.push(q);
    if (part === "error") return Response.json({ error: { message: "Unavailable" } }, { status: 503 });
    const window = { since: +q.since, until: +q.until };
    return Response.json({
      scope: { filters: part.echo === false ? {} : { handedOff: true } },
      window, scannedWindow: window, truncated: part.truncated ?? false,
      totals: { runs: part.runs }, counts: {}, groups: [],
    });
  });
  return queries;
}

function show() {
  const onOpen = vi.fn();
  render(<RunsEnded period={period} when="in the last 7 days" loading={false} failed={false}
    onRetry={vi.fn()} onOpen={onOpen} />);
  return onOpen;
}

function runsFilter() {
  return Object.fromEntries(new URLSearchParams(new URLSearchParams(location.search).get("runs")!));
}

it("reads one summary over the totals' range and carries its truncation", async () => {
  const queries = summaries([{ runs: 11, truncated: true }]);
  const input = { since: day(0), until: now, agent: "support" };
  expect(await readHandedOff(input)).toEqual({ runs: 11, truncated: true });
  expect(queries).toEqual([{ since: String(day(0)), until: String(now - 1), agent: "support", groupBy: "model", handedOff: "true" }]);
});

it("discards the handoff count when the summary omits the echo", async () => {
  summaries([{ runs: 20, echo: false }]);
  expect(await readHandedOff({ since: day(0), until: now })).toBeNull();
});

it("measures nothing from a handoff count that stopped short", async () => {
  summaries([{ runs: 3, truncated: true }]);
  show();
  await screen.findByText("How runs ended can't be measured for this range.");
  expect(screen.queryByRole("img")).toBeNull();
});

it("splits the 20 runs into four disjoint counts and opens the matching runs for each", async () => {
  const user = userEvent.setup();
  summaries([{ runs: 3 }]);
  const onOpen = show();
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
  summaries([{ runs: 3 }]);
  show();
  const trigger = await screen.findByText(label);
  expect(screen.queryByText(meaning)).toBeNull();
  await userEvent.hover(trigger);
  await screen.findByText(meaning, { selector: '[data-slot="tooltip-content"]' });
});

it.each([
  ["the API ignores the handoff filter", { runs: 20, echo: false }],
  ["the handoff summary fails", "error"],
  ["only an agent outside the selection can hand off and the count is zero", { runs: 0 }],
] as const)("keeps the three original parts when %s", async (_, part) => {
  const queries = summaries([part]);
  const onOpen = show();
  await screen.findByRole("img", { name: "Completed 14, Failed 4, Stopped 2" });
  expect(queries).toEqual([{ ...scope, until: String(now - 1), groupBy: "model", handedOff: "true" }]);
  expect(screen.queryByRole("button", { name: /Handed off/ })).toBeNull();
  if (part !== "error" && part.runs === 0) {
    expect(screen.getByText("support has no handoff tool, so no run counts as handed off.")).toBeTruthy();
  } else {
    expect(screen.queryByText(/so no run counts as handed off/)).toBeNull();
  }
  await userEvent.click(screen.getByRole("button", { name: "Completed 14 70.0% of runs" }));
  expect(onOpen).toHaveBeenCalledWith("completed");
});

it("explains a zero count across all agents when none has a handoff tool", async () => {
  history.replaceState({ consoleIndex: 0 }, "", "/console/outcomes");
  summaries([{ runs: 0 }], { support: [], billing: [] });
  show();
  await screen.findByText("None of your agents has a handoff tool, so no run counts as handed off.");
  expect(screen.queryByRole("button", { name: /Handed off/ })).toBeNull();
});

it("keeps a zero handoff count visible when the selected agent has a handoff tool", async () => {
  summaries([{ runs: 0 }], { support: ["transfer"] });
  show();
  await screen.findByRole("img", { name: "Completed 14, Handed off 0, Failed 4, Stopped 2" });
  expect(screen.getByRole("button", { name: /^Handed off 0 / })).toBeTruthy();
  expect(screen.queryByText(/so no run counts as handed off/)).toBeNull();
});
