import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { api as consoleApi } from "@/lib/api";
import type { Issue, IssueGroup } from "@/lib/client/types";
import { closeDrawer } from "@/lib/drawers";
import { useHomeState } from "@/lib/home-state";
import type { IssueStateRow } from "@/lib/issue-model";
import { navigate, useSearch } from "@/lib/router";

const api = vi.hoisted(() => ({
  getLimits: vi.fn(), listIssueGroups: vi.fn(), listIssues: vi.fn(), sql: vi.fn(), literal: (value: string) => `'${value}'`, timeFilter: () => "1 = 1", getIssue: vi.fn(), getIssueDetail: vi.fn(),
  setIssueState: vi.fn(), summarizeRuns: vi.fn(), isAnalyticsUnavailable: () => false,
}));
vi.mock("@/lib/client/api", () => ({ api, columns: { agent: "definition_slug", sessionId: "agent_id", activeMs: "agent_ms" } }));
vi.mock("@/lib/api", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/api")>(), api: vi.fn(),
}));
vi.mock("@/lib/drawers", async importOriginal => {
  const drawers = await importOriginal<typeof import("@/lib/drawers")>();
  return { ...drawers, closeDrawer: vi.fn(drawers.closeDrawer) };
});
// jsdom has no layout for the drawer's unrelated Recharts plot.
vi.mock("@/components/obs/chart", async importOriginal => ({
  ...await importOriginal<typeof import("@/components/obs/chart")>(), ObsChart: () => null,
}));

// The toast owns a separate React root. Unmount it too, including its portal, observer and timer.
vi.mock("react-dom/client", async importOriginal => {
  const client = await importOriginal<typeof import("react-dom/client")>();
  return {
    ...client,
    createRoot(host: HTMLElement) {
      const root = client.createRoot(host);
      if (host.dataset.slot === "issue-toast") onTestFinished(() => {
        act(() => root.unmount());
        host.remove();
      });
      return root;
    },
  };
});

const minute = 60_000;
const now = +new Date(2026, 11, 14, 13);
const dec = (day: number) => +new Date(2026, 11, day, 12);
type Fixture = { group: IssueGroup; change: IssueStateRow; history?: Issue["history"] };
const open: Fixture = {
  group: {
    source: "errors", key: "tool:timeout:lookup", layer: "tool", category: "timeout", toolName: "lookup",
    summary: "lookup timed out", errors: 5, runs: 5, people: 4, failedRuns: 5, finishedRuns: 0,
    firstSeen: dec(11), lastSeen: now - 180 * minute, daily: [0, 0, 0, 1, 1, 1, 2],
  },
  change: { id: "iss_lookup", state: "open", actor: "system", at: dec(11), version: 1 },
};
const silent: Fixture = {
  group: { ...open.group, key: "tool:timeout:refund", toolName: "refund", summary: "", failedRuns: 0, finishedRuns: 5 },
  change: { ...open.change, id: "iss_refund" },
};
const resolved: Fixture = {
  group: { ...open.group, key: "model:timeout", layer: "model", toolName: "", summary: "", people: 5 },
  change: { id: "iss_model", state: "resolved", actor: "ken", at: now - 30 * minute, version: 2 },
};
const ignored: Fixture = { ...resolved, change: { ...resolved.change, state: "ignored" } };
const regressed: Fixture = {
  group: { ...open.group, firstSeen: +new Date(2026, 10, 1), lastSeen: now - 40 * minute },
  change: { ...open.change, state: "regressed", at: dec(11), version: 5 },
  history: [
    { state: "open", actor: "system", at: +new Date(2026, 10, 1), version: 1 },
    { state: "ignored", actor: "ken", at: +new Date(2026, 10, 2), version: 2 },
    { state: "open", actor: "ken", at: +new Date(2026, 10, 2) + 90_000, version: 3 },
    { state: "resolved", actor: "ken", at: +new Date(2026, 10, 3), version: 4 },
    { state: "regressed", actor: "system", at: dec(11), version: 5 },
  ],
};

let showToast: typeof import("@/pages/home/issues/toast").showToast;
beforeEach(async () => {
  vi.resetModules();
  ({ showToast } = await import("@/pages/home/issues/toast"));
  vi.spyOn(Date, "now").mockReturnValue(now);
  vi.mocked(consoleApi).mockResolvedValue({ members: [{ accountId: "ken", name: "Ken Ito", you: false }] });
  api.getLimits.mockResolvedValue({ concurrentSessions: { limit: 10 } });
  api.summarizeRuns.mockResolvedValue({ totals: { runs: 5, costUsd: 0 }, groups: [], truncated: false });
  // The failed-runs chart's daily read: nothing failed on any day.
  api.sql.mockResolvedValue({ rows: [], cut: false, truncated: false, coverage: { truncated: false } });
  api.getIssueDetail.mockResolvedValue({ agents: [], models: [], first: null, latest: null, calls: null, waits: null, failedRunSpend: null });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  history.replaceState(null, "", "/console/");
});

function serve(items: Fixture[]) {
  api.listIssueGroups.mockResolvedValue({ groups: items.map(item => item.group), freshnessLagMs: 0, truncated: false });
  api.listIssues.mockResolvedValue({ issues: items.map(({ group, change }) => ({ ...group, ...change })), truncated: false });
}

// Reimport the consumers after resetModules so each test gets fresh range, change, team and toast state.
async function showIssues(items: Fixture[], drawer?: Fixture) {
  const { IssuesTab } = await import("@/pages/home/issues");
  const { IssueDrawer } = await import("@/components/obs/drawers/issue");
  serve(items);
  if (drawer) api.getIssue.mockResolvedValue({ ...drawer.change, history: drawer.history });
  history.replaceState(null, "", "/console/issues" + (drawer ? "?issue=" + encodeURIComponent(drawer.group.key) : ""));
  function Issues() {
    const state = useHomeState();
    const key = new URLSearchParams(useSearch()).get("issue");
    return <><IssuesTab state={state} />{key && <IssueDrawer value={key} />}</>;
  }
  render(<Issues />);
  return userEvent.setup();
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const rowCells = (title: string) => within(button(title).closest("tr")!).getAllByRole("cell");
const cellLines = (cell: HTMLElement) => [...cell.children].map(line => line.textContent);
const mark = () => screen.findByRole("button", { name: "Mark as resolved" });
const lookup = "4 people hit lookup timeouts";
const model = "5 people hit model timeouts";

async function replaceToast() {
  await act(async () => showToast({ text: "Another notification" }));
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

it("calls onLeave once after four seconds without an action", async () => {
  vi.useFakeTimers();
  const onLeave = vi.fn();
  act(() => showToast({ text: "Saved", onLeave }));
  await advance(3999);
  expect(onLeave).not.toHaveBeenCalled();
  await advance(1);
  expect(onLeave).toHaveBeenCalledOnce();
  await advance(1000);
  expect(screen.queryByRole("status")).toBeNull();
  expect(onLeave).toHaveBeenCalledOnce();
});

it("keeps the eight-second action timer paused while hovered or focused", async () => {
  vi.useFakeTimers();
  const onLeave = vi.fn();
  act(() => showToast({ text: "Saved", action: { label: "Undo", run: vi.fn() }, onLeave }));
  const toast = screen.getByRole("status");
  const undo = button("Undo");
  fireEvent.pointerEnter(toast);
  await advance(8000);
  expect(onLeave).not.toHaveBeenCalled();
  act(() => undo.focus());
  fireEvent.pointerLeave(toast);
  await advance(8000);
  expect(document.activeElement).toBe(undo);
  expect(onLeave).not.toHaveBeenCalled();
  fireEvent.pointerEnter(toast);
  act(() => undo.blur());
  await advance(8000);
  expect(onLeave).not.toHaveBeenCalled();
  fireEvent.pointerLeave(toast);
  await advance(7999);
  expect(onLeave).not.toHaveBeenCalled();
  await advance(1);
  expect(onLeave).toHaveBeenCalledOnce();
});

it("calls onLeave once when replacing a focused action and starts the next toast's timer", async () => {
  vi.useFakeTimers();
  const first = vi.fn(), second = vi.fn();
  act(() => showToast({ text: "First", action: { label: "Undo", run: vi.fn() }, onLeave: first }));
  await advance(3000);
  act(() => button("Undo").focus());
  act(() => showToast({ text: "Second", onLeave: second }));
  expect(first).toHaveBeenCalledOnce();
  await advance(1000);
  expect(screen.getByRole("status").textContent).toBe("Second");
  expect(second).not.toHaveBeenCalled();
  await advance(3000);
  expect(first).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledOnce();
});

it("calls onLeave once after the action and never again at the original deadline", async () => {
  vi.useFakeTimers();
  const run = vi.fn(), onLeave = vi.fn();
  act(() => showToast({ text: "Saved", action: { label: "Undo", run }, onLeave }));
  fireEvent.click(button("Undo"));
  expect(run).toHaveBeenCalledOnce();
  expect(run).toHaveBeenCalledBefore(onLeave);
  expect(onLeave).toHaveBeenCalledOnce();
  expect(screen.queryByRole("status")).toBeNull();
  await advance(8000);
  expect(onLeave).toHaveBeenCalledOnce();
});

it("counts each state under the silent and kind filters", async () => {
  const user = await showIssues([open, silent, resolved]);
  await screen.findByRole("button", { name: lookup });
  expect(button(/^Open\s*2$/).getAttribute("aria-pressed")).toBe("true");
  expect(button(/^Resolved\s*1$/)).toBeTruthy();
  expect(button(/^Ignored\s*0$/)).toBeTruthy();
  expect(button(/Sort/)).toBeTruthy();
  const filter = screen.getByRole("switch", { name: /Silent failures/ });
  await user.click(filter);
  expect(button(/^Open\s*1$/)).toBeTruthy();
  expect(button(/^Resolved\s*0$/)).toBeTruthy();
  expect(button(/^Ignored\s*0$/)).toBeTruthy();
  expect(button("4 people hit refund timeouts")).toBeTruthy();
  await user.click(filter);
  await user.click(button("All kinds"));
  await user.click(await screen.findByRole("menuitemradio", { name: "Model error" }));
  expect(button(/^Open\s*0$/)).toBeTruthy();
  await user.click(button(/^Resolved\s*1$/));
  expect(button(model)).toBeTruthy();
});

it("links from empty Open to the latest resolutions first and explains an empty Ignored tab", async () => {
  const latest: Fixture = { group: open.group, change: { ...resolved.change, id: open.change.id, at: now - minute } };
  const user = await showIssues([resolved, latest]);
  expect(await screen.findByText("No open issues in the last 7 days. The rest are resolved or ignored.")).toBeTruthy();
  expect(screen.queryByRole("columnheader")).toBeNull();
  await user.click(button("See resolved"));
  expect(button(/^Resolved\s*2$/).getAttribute("aria-pressed")).toBe("true");
  expect(screen.queryByRole("button", { name: /Sort/ })).toBeNull();
  expect(screen.getAllByRole("columnheader").map(header => header.textContent)).toEqual(["Issue", "Last 7 days", "Runs", "Resolved"]);
  const cells = rowCells(model);
  expect(cells).toHaveLength(4);
  expect(cellLines(cells[3])).toEqual(["30 min ago", "by Ken Ito"]);
  expect(screen.getByText("None of these has happened since it was resolved. If one does, it reopens as Regressed and keeps its history.")).toBeTruthy();
  expect(within(screen.getByRole("table")).getAllByRole("button").map(b => b.textContent)).toEqual([lookup, model]);
  expect(consoleApi).toHaveBeenCalledWith("/v2/team");
  await user.click(button(/^Ignored\s*0$/));
  expect(screen.getByText("Nothing ignored.")).toBeTruthy();
  expect(screen.queryByRole("columnheader")).toBeNull();
});

it("links to Ignored with an activity status and the actor under Last seen", async () => {
  const user = await showIssues([ignored]);
  expect(await screen.findByText("No open issues in the last 7 days. The rest are ignored.")).toBeTruthy();
  await user.click(button("See ignored"));
  expect(button(/^Ignored\s*1$/).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("Ignored issues stay out of Open and the Issues count, even if they happen again.")).toBeTruthy();
  expect(screen.getAllByRole("columnheader").map(header => header.textContent)).toEqual(["Issue", "Status", "Last 7 days", "Runs", "Last seen"]);
  const cells = rowCells(model);
  expect(cells).toHaveLength(5);
  expect(cells[1].textContent).toBe("New");
  expect(cellLines(cells[4])).toEqual(["3 hr ago", "Ignored by Ken Ito"]);
  await user.click(button(/^Resolved\s*0$/));
  expect(screen.getByText("Nothing resolved.")).toBeTruthy();
  expect(screen.queryByRole("columnheader")).toBeNull();
});

it("keeps the activity status and shows the day under Last seen when the actor is unknown", async () => {
  const unnamed: Fixture = {
    group: { ...ignored.group, firstSeen: dec(1) },
    change: { ...ignored.change, actor: "former", at: dec(12) },
  };
  const user = await showIssues([unnamed]);
  await user.click(await screen.findByRole("button", { name: /^Ignored\s*1$/ }));
  const cells = rowCells(model);
  expect(cells[1].textContent).toBe("Ongoing");
  expect(cellLines(cells[4])).toEqual(["3 hr ago", "Ignored Dec 12"]);
});

it.each([
  ["v3 ID", resolved, resolved.change.id, /^Resolved\s*1$/],
  ["key", ignored, ignored.group.key, /^Ignored\s*1$/],
] as const)("opens a drawer by %s and selects the linked issue’s tab", async (_, item, value, tab) => {
  await showIssues([open, item]);
  await screen.findByRole("button", { name: lookup });
  expect(button(/^Open\s*1$/).getAttribute("aria-pressed")).toBe("true");
  api.getIssue.mockResolvedValue(item.change);
  act(() => navigate("issues?issue=" + encodeURIComponent(value)));
  expect(await screen.findByRole("dialog", { name: model })).toBeTruthy();
  expect(api.getIssue).toHaveBeenCalledWith(item.change.id, expect.any(AbortSignal));
  expect(screen.getByRole("button", { name: tab, pressed: true, hidden: true })).toBeTruthy();
});

it("stays on Open when the linked issue is resolved while its drawer is open", async () => {
  await showIssues([open], open);
  await mark();
  // Resolve through the client so the drawer stays open with the same issue in the URL.
  const { changeIssueState } = await import("@/lib/client/issues");
  api.setIssueState.mockResolvedValueOnce({ ...open.change, state: "resolved", actor: "ken", version: 2, at: now });
  await act(async () => { await changeIssueState(open.change, "resolved"); });
  expect(button("Reopen")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Open\s*0$/, pressed: true, hidden: true })).toBeTruthy();
  expect(screen.getByText("See resolved")).toBeTruthy();
});

it("explains when states fail and shows the groups without state tabs", async () => {
  api.listIssues.mockRejectedValueOnce(new Error("offline"));
  const user = await showIssues([resolved]);
  const note = await screen.findByText("Resolved and ignored issues can't load right now, so every issue shows here.");
  expect(button(model)).toBeTruthy();
  expect(screen.queryByLabelText("Issue state")).toBeNull();
  await user.click(within(note).getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("button", { name: /^Resolved\s*1$/ })).toBeTruthy();
  expect(screen.queryByRole("button", { name: model })).toBeNull();
});

it("stages a resolution without asking for an older issue and undoes it without a write", async () => {
  const user = await showIssues([open], open);
  await user.click(await mark());
  expect(api.setIssueState).not.toHaveBeenCalled();
  expect(closeDrawer).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("Marked resolved. If this happens again, we’ll reopen it as Regressed and keep its history.")).toBeTruthy();
  expect(button(/^Open\s*0$/)).toBeTruthy();
  expect(button("See resolved")).toBeTruthy();
  await user.click(button("Undo"));
  expect(api.setIssueState).not.toHaveBeenCalled();
  expect(screen.getByText("Undone. It’s back in Open.")).toBeTruthy();
  expect(button(lookup)).toBeTruthy();
});

it("ignores a regression from More actions and restores Regressed on Undo", async () => {
  const user = await showIssues([regressed], regressed);
  const more = await screen.findByRole("button", { name: "More actions" });
  await user.hover(more);
  expect(await screen.findByText("More actions")).toBeTruthy();
  await user.click(more);
  const ignore = await screen.findByRole("menuitem");
  expect(within(ignore).getByText("Ignore")).toBeTruthy();
  expect(within(ignore).getByText("Moves it to Ignored. It stays there even if it happens again.")).toBeTruthy();
  await user.click(ignore);
  expect(closeDrawer).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Ignored. It won’t show in Open or count toward Issues.")).toBeTruthy();
  expect(button(/^Ignored\s*1$/)).toBeTruthy();
  await user.click(button("Undo"));
  expect(api.setIssueState).not.toHaveBeenCalled();
  expect(screen.getByText("Undone. It’s back in Open.")).toBeTruthy();
  expect(within(button(lookup).closest("tr")!).getByText("Regressed")).toBeTruthy();
});

it("explains in the drawer how Ignored affects Open and the Issues count", async () => {
  const user = await showIssues([ignored], ignored);
  const drawer = within(await screen.findByRole("dialog", { name: model }));
  await user.hover(drawer.getByText("Ignored"));
  expect(await screen.findByText("Ignored: it stays out of Open and the Issues count, even if it happens again.")).toBeTruthy();
});

it.each([
  ["Resolved", resolved, "Reopen", "Reopened"],
  ["Ignored", ignored, "Stop ignoring", "No longer ignored"],
] as const)("returns an issue from %s to Open and offers Undo", async (tab, item, action, verb) => {
  const user = await showIssues([item], item);
  expect(await screen.findByText(`${tab} 30 min ago by Ken Ito · first seen Dec 11 · last seen 3 hr ago`)).toBeTruthy();
  await user.click(await screen.findByRole("button", { name: action }));
  expect(closeDrawer).toHaveBeenCalledTimes(1);
  expect(screen.getByText(`${verb}. It’s back in Open.`)).toBeTruthy();
  expect(button(/^Open\s*1$/)).toBeTruthy();
  expect(screen.getByText(`Nothing ${item.change.state}.`)).toBeTruthy();
  await user.click(button("Undo"));
  expect(screen.getByText(`Undone. It’s back in ${tab}.`)).toBeTruthy();
  expect(button(model)).toBeTruthy();
  expect(api.setIssueState).not.toHaveBeenCalled();
});

it.each(["a second click", "Escape", "Cancel"])("folds the last-hour question with %s and keeps the drawer open", async how => {
  const recent = { ...open, group: { ...open.group, lastSeen: now - 7 * minute } };
  const user = await showIssues([recent], recent);
  const trigger = await mark();
  await user.click(trigger);
  const name = "This happened 7 min ago, so it will likely reopen. Mark it as resolved anyway?";
  const confirm = await screen.findByRole("group", { name });
  const proceed = within(confirm).getByRole("button", { name: "Mark as resolved", description: name });
  expect(document.activeElement).toBe(proceed);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  if (how === "Escape") await user.keyboard("{Escape}");
  else if (how === "Cancel") await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
  else await user.click(trigger);
  await waitFor(() => expect(screen.queryByRole("group", { name })).toBeNull());
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger);
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  expect(closeDrawer).not.toHaveBeenCalled();
  expect(api.setIssueState).not.toHaveBeenCalled();
});

it.each(["resolved", "ignored", "open"] as const)("PATCHes the listed queue ID to %s", async state => {
  const queue: Fixture = {
    group: { ...regressed.group, source: "queue", key: "admission:queued", layer: "admission", category: "queued", toolName: "" },
    change: { ...(state === "open" ? resolved : regressed).change, id: "iss_queue" },
  };
  const { api: client } = await vi.importActual<typeof import("@/lib/client/api")>("@/lib/client/api");
  api.setIssueState.mockImplementation(client.setIssueState);
  const user = await showIssues([queue], queue);
  if (state === "resolved") {
    await user.click(await mark());
    const question = await screen.findByRole("group", { name: /already came back once/ });
    expect(api.setIssueState).not.toHaveBeenCalled();
    await user.click(within(question).getByRole("button", { name: "Mark as resolved" }));
  } else if (state === "ignored") {
    await user.click(await screen.findByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Ignore / }));
  } else {
    await user.click(await screen.findByRole("button", { name: "Reopen" }));
  }
  vi.mocked(consoleApi).mockResolvedValueOnce({ ...queue.change, state, version: queue.change.version + 1 });
  await replaceToast();
  expect(consoleApi).toHaveBeenCalledWith("/v3/issues/iss_queue", expect.objectContaining({ method: "PATCH", body: { state } }));
});

it("warns about another regression and commits the confirmed resolution only when Undo expires", async () => {
  api.setIssueState.mockResolvedValueOnce({ ...regressed.change, state: "resolved", actor: "ken", version: 6, at: now });
  const user = await showIssues([regressed], regressed);
  await user.click(await mark());
  const question = await screen.findByRole("group", {
    name: "This happened 40 min ago and already came back once after it was resolved, so it will likely reopen. Mark it as resolved anyway?",
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  fireEvent.click(within(question).getByRole("button", { name: "Mark as resolved" }));
  expect(closeDrawer).toHaveBeenCalledOnce();
  expect(button("Undo")).toBeTruthy();
  await advance(7999);
  expect(api.setIssueState).not.toHaveBeenCalled();
  await advance(1);
  expect(api.setIssueState).toHaveBeenCalledExactlyOnceWith(regressed.change.id, "resolved");
});

it("restores Open after a failed PATCH and stages a fresh resolution on Try again", async () => {
  api.setIssueState.mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ ...open.change, state: "resolved", actor: "ken", version: 2, at: now });
  const user = await showIssues([open], open);
  await user.click(await mark());
  expect(button(/^Open\s*0$/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: lookup })).toBeNull();
  expect(api.setIssueState).not.toHaveBeenCalled();
  await replaceToast();
  expect(api.setIssueState).toHaveBeenCalledExactlyOnceWith(open.change.id, "resolved");
  expect(screen.getByText(`Couldn’t mark “${lookup}” resolved. It’s still open.`)).toBeTruthy();
  expect(button(/^Open\s*1$/).getAttribute("aria-pressed")).toBe("true");
  expect(button(lookup)).toBeTruthy();
  await user.click(button("Try again"));
  expect(button("Undo")).toBeTruthy();
  expect(button(/^Resolved\s*1$/)).toBeTruthy();
  expect(api.setIssueState).toHaveBeenCalledOnce();
  await replaceToast();
  expect(api.setIssueState.mock.calls).toEqual([[open.change.id, "resolved"], [open.change.id, "resolved"]]);
});

it.each([
  ["Ignore", regressed, "ignored", `Couldn’t ignore “${lookup}”. It’s still open.`],
  ["Reopen", resolved, "open", `Couldn’t reopen “${model}”. It’s still resolved.`],
  ["Stop ignoring", ignored, "open", `Couldn’t stop ignoring “${model}”. It’s still ignored.`],
] as const)("names the issue and offers a retry when %s fails", async (action, item, next, message) => {
  api.setIssueState.mockRejectedValueOnce(new Error("offline"));
  const user = await showIssues([item], item);
  if (action === "Ignore") {
    await user.click(await screen.findByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Ignore / }));
  } else {
    await user.click(await screen.findByRole("button", { name: action }));
  }
  expect(api.setIssueState).not.toHaveBeenCalled();
  await replaceToast();
  expect(api.setIssueState).toHaveBeenCalledExactlyOnceWith(item.change.id, next);
  expect(screen.getByText(message)).toBeTruthy();
  expect(button("Try again")).toBeTruthy();
});

it.each([
  ["Stopped ignoring", ignored],
  ["Reopened", resolved],
] as const)("shows %s in the drawer and History and dates the reopening in the list", async (word, previous) => {
  const before = { ...previous.change, actor: "former" };
  const change: IssueStateRow = { ...before, state: "open", actor: "ken", at: now - 10 * minute, version: 3 };
  const item = { group: previous.group, change, history: [{ ...open.change, id: change.id }, before, change] };
  const user = await showIssues([item], item);
  expect(await screen.findByText(`${word} 10 min ago by Ken Ito · first seen Dec 11 · last seen 3 hr ago`)).toBeTruthy();
  const section = screen.getByRole("heading", { name: "History" }).closest("section")!;
  const rows = await within(section).findAllByRole("listitem");
  expect(within(rows[0]).getByText(word)).toBeTruthy();
  expect(within(rows[0]).getByText("By Ken Ito")).toBeTruthy();
  expect(rows[1].children[2].textContent).toBe("");
  await user.click(button("Close"));
  expect(cellLines(rowCells(model)[4])).toEqual(["3 hr ago", "Reopened today"]);
});

it("holds the regressed meta line until the history supplies the resolution", async () => {
  const record = { ...regressed.change, history: regressed.history };
  const pending = Promise.withResolvers<typeof record>();
  api.getIssue.mockReturnValueOnce(pending.promise);
  await showIssues([regressed], regressed);
  const drawer = within(await screen.findByRole("dialog", { name: lookup }));
  const meta = drawer.getByText("5 runs in the last 7 days").parentElement!;
  expect(meta.querySelector('[data-slot="skeleton"]')).toBeTruthy();
  expect(meta.textContent).not.toContain("Regressed");
  await act(async () => pending.resolve(record));
  expect(meta.querySelector('[data-slot="skeleton"]')).toBeNull();
  expect(within(meta).getByText("Regressed Dec 11 · resolved Nov 3 by Ken Ito · last seen 40 min ago")).toBeTruthy();
});

it("shows the last resolver and the full history newest first, including a quick Ignore and Stop ignoring", async () => {
  await showIssues([regressed], regressed);
  expect(await screen.findByText("Regressed Dec 11 · resolved Nov 3 by Ken Ito · last seen 40 min ago")).toBeTruthy();
  expect(api.getIssue).toHaveBeenCalledWith("iss_lookup", expect.any(AbortSignal));
  expect(screen.getByText("iss_lookup").parentElement?.textContent).toMatch(/^Issue\s*iss_lookup$/);
  const section = (await screen.findByRole("heading", { name: "History" })).closest("section")!;
  const rows = within(section).getAllByRole("listitem");
  expect(rows.map(row => [...row.children].map(cell => cell.textContent))).toEqual([
    ["Dec 11, 12:00 PM", "Regressed", "Happened again after it was resolved, so it reopened."],
    ["Nov 3, 12:00 AM", "Resolved", "By Ken Ito"],
    ["Nov 2, 12:01 AM", "Stopped ignoring", "By Ken Ito"],
    ["Nov 2, 12:00 AM", "Ignored", "By Ken Ito"],
    ["Nov 1, 12:00 AM", "New", "First seen."],
  ]);
});

it("shows a staged resolution above the API history when the drawer opens again", async () => {
  const item = { ...open, history: [open.change] };
  const user = await showIssues([item], item);
  await user.click(await mark());
  await user.click(button("See resolved"));
  await user.click(button(lookup));
  expect(await screen.findByText("By you")).toBeTruthy();
  const section = screen.getByRole("heading", { name: "History" }).closest("section")!;
  const rows = within(section).getAllByRole("listitem");
  expect(rows).toHaveLength(2);
  expect(within(rows[0]).getByText("Today, 1:00 PM")).toBeTruthy();
  expect(within(rows[0]).getByText("Resolved")).toBeTruthy();
  expect(within(rows[1]).getByText("First seen.")).toBeTruthy();
  await user.click(button("Undo"));
  expect(within(section).getAllByRole("listitem")).toHaveLength(1);
  expect(screen.queryByText("By you")).toBeNull();
  expect(api.setIssueState).not.toHaveBeenCalled();
});

it("keeps a regression on Overview with its date and red square and drops the resolved issue", async () => {
  const { OpenIssuesSection } = await import("@/components/obs/open-issues");
  serve([resolved, regressed]);
  function Overview() {
    return <OpenIssuesSection state={useHomeState()} />;
  }
  render(<Overview />);
  await screen.findByRole("button", { name: lookup });
  expect(screen.queryByRole("button", { name: model })).toBeNull();
  expect(screen.getByRole("link", { name: "Go to Issues" })).toBeTruthy();
  expect(screen.getByText("Regressed").querySelector("[aria-hidden]")?.className).toContain("bg-destructive");
  expect(screen.getByText("Regressed Dec 11")).toBeTruthy();
});
