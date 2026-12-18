import { act, cleanup, fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/lib/client/api";
import { ApiError } from "@/lib/client/request";
import type { Issue, IssueGroup, Issues, RecordedRuns } from "@/lib/client/types";
import { useRunIssues } from "@/pages/sessions/session/conversation/issues";
import { now, renderConversation, run, session } from "./finish-sessions-fixtures";

vi.mock("@/lib/client/api", () => import("./finish-sessions-api"));

const since = +new Date(2026, 11, 17);
const key = (tool: string) => `tool:timeout:${tool}`;
const issue = (tool: string, state?: Issue["state"]) => ({ key: key(tool), state, sampleSummary: "Raw timeout message" });

function group(toolName: string, runs = 3): IssueGroup {
  return {
    key: key(toolName), source: "errors", layer: "tool", category: "timeout", toolName, summary: "",
    errors: runs, runs, people: Math.min(2, runs), failedRuns: runs, finishedRuns: 0,
    daily: [0, 0, 0, 0, 0, 0, runs], firstSeen: since, lastSeen: now - 1,
  };
}

function matches(...ids: string[]) {
  return { runs: ids.map(id => ({ id, sessionId: session.id })) } as RecordedRuns;
}

// The Issues list caches a range by agent. Give each case its own range read.
function setup(agent: string) {
  history.replaceState(null, "", `/console/sessions/s1?range=today&agent=${agent}`);
  vi.mocked(api.listIssues).mockResolvedValue({ issues: [issue("lookup", "open")] } as Issues);
  vi.mocked(api.listIssueGroups).mockResolvedValue({ groups: [group("lookup")], truncated: false, freshnessLagMs: null });
  vi.mocked(api.findRuns).mockResolvedValue(matches("r1", "r3"));
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  history.replaceState(null, "", "/");
});

it("looks up the first five open issues in the selected window and links only titles on Issues", async () => {
  setup("support");
  vi.mocked(api.listIssues).mockResolvedValue({ issues: [
    { key: "admission:queued", state: "open" }, issue("done", "resolved"), issue("lookup", "open"), issue("muted", "ignored"), issue("refund", "regressed"),
    issue("legacy"), issue("missing", "open"), issue("single", "open"), issue("sixth", "open"),
  ] } as Issues);
  vi.mocked(api.listIssueGroups).mockResolvedValue({
    groups: [
      group("lookup"), group("refund"), group("legacy"), group("done"), group("muted"), group("single", 1), group("sixth"),
    ],
    truncated: false, freshnessLagMs: null,
  });
  vi.mocked(api.findRuns).mockImplementation(async query => matches(`run-${query.issue!.split(":").at(-1)}`));

  const { result } = renderHook(() => useRunIssues(session.id));
  await waitFor(() => expect(result.current.size).toBe(3));
  const bounds = { session: session.id, since, until: now };
  // The shared Issues list also reads the team's issue states; the session's own read is the one scoped to it.
  expect(vi.mocked(api.listIssues).mock.calls.find(([query]) => query.session)?.[0]).toEqual({ ...bounds, limit: 51 });
  expect(vi.mocked(api.listIssueGroups).mock.calls[0][0]).toMatchObject({ since, until: now, agent: "support" });
  expect(vi.mocked(api.findRuns).mock.calls.map(([query]) => query)).toEqual(
    ["lookup", "refund", "legacy", "missing", "single"].map(tool => ({ ...bounds, issue: key(tool), limit: 200 })),
  );
  for (const tool of ["lookup", "refund", "legacy"]) {
    expect(result.current.get(`run-${tool}`)).toEqual({
      key: key(tool), titleText: `2 people hit ${tool} timeouts`,
      title: [{ text: "2 people hit " }, { text: tool, code: true }, { text: " timeouts" }],
    });
  }
});

it.each(["listIssues", "listIssueGroups", "findRuns"] as const)("leaves every run unlinked when %s fails", async read => {
  setup(read);
  const pending = Promise.withResolvers<never>();
  if (read === "listIssues") {
    // Only the session's own read hangs and fails; the shared Issues list's team read still answers.
    vi.mocked(api.listIssues).mockImplementation(async query =>
      query.session ? pending.promise : { issues: [issue("lookup", "open")] } as Issues);
  } else {
    vi.mocked(api[read]).mockReturnValueOnce(pending.promise);
  }
  const { result } = renderHook(() => useRunIssues(session.id));
  await waitFor(() => expect(read === "listIssues"
    ? vi.mocked(api.listIssues).mock.calls.filter(([query]) => query.session)
    : vi.mocked(api[read]).mock.calls).toHaveLength(1));
  expect(result.current.size).toBe(0);
  await act(async () => pending.reject(new ApiError(503, "Unavailable", "analytics_backend_unavailable")));
  expect(result.current.size).toBe(0);
});

it("names the issue in exactly the matching run footers and opens its drawer", async () => {
  setup("returns");
  const figures = { durationMs: 4_000, costUsd: 0.05, toolStepCount: 3, toolErrorCount: 2 };
  renderConversation([
    run("r3", now - 5_000, figures), run("r2", now - 10_000), run("r1", now - 15_000, { ...figures, handedOff: true }),
  ]);
  const title = "2 people hit lookup timeouts";
  const links = await screen.findAllByRole("button", { name: title });
  expect(links).toHaveLength(2);
  for (const id of ["r1", "r3"]) {
    const block = within(document.getElementById(id)!);
    const link = block.getByRole("button", { name: title });
    expect(link.parentElement!.textContent).toBe(`Part of an open issue: ${title}`);
    expect(link.querySelector("code")!.textContent).toBe("lookup");
    // The figures and Open run move together when the issue title takes a whole line.
    const group = block.getByRole("button", { name: "Open run" }).parentElement!;
    expect(group.previousElementSibling).toBe(link.parentElement);
    const outcome = id === "r1" ? "Handed off after 2 failed steps" : "Completed after 2 failed steps";
    for (const part of [outcome, "4s", "$0.0500"]) expect(within(group).getByText(part)).toBeTruthy();
  }
  expect(within(document.getElementById("r2")!).queryByText(/Part of an open issue/)).toBeNull();
  fireEvent.click(links[0]);
  expect(new URLSearchParams(location.search).get("issue")).toBe(key("lookup"));
});

it("reports a handoff as one phrase, adding only the steps that failed", async () => {
  renderConversation([
    run("clean", now - 2_000, { handedOff: true, toolStepCount: 1 }),
    run("retry", now - 1_000, { handedOff: true, toolStepCount: 3, toolErrorCount: 1 }),
  ]);
  const handoff = await screen.findByText("Handed off after 1 failed step");
  expect(handoff.querySelector('[aria-hidden="true"]')!.className).toContain("transparent_50%");
  expect(within(document.getElementById("clean")!).getByText("Handed off")).toBeTruthy();
  expect(screen.queryByText(/^Completed/)).toBeNull();
});
