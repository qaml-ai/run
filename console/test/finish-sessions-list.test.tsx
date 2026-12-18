import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/lib/client/api";
import type { Session } from "@/lib/client/types";
import { consumePreview } from "@/lib/preview";
import { SessionsListPage } from "@/pages/sessions/list";

vi.mock("@/lib/client/api", () => ({
  api: { useSessionIndex: vi.fn(), getSessionHistory: vi.fn(), listPendingInputs: vi.fn() },
}));

const now = +new Date(2026, 11, 17, 12);
const base: Session = {
  id: "s1", key: "Maya Bell", agent: "support", model: "example", repoId: null, branch: "main",
  createdAt: now - 86_400_000, updatedAt: now - 60_000,
};
const handed: Session = {
  ...base, state: "idle", handedOff: true, lastRun: { id: "r1", status: "completed", at: base.updatedAt },
};
const rest: Session[] = [
  { ...base, id: "s2", key: "Order lookup", state: "active", handedOff: false },
  { ...base, id: "s3", key: "Refund", state: "waiting", handedOff: false },
  { ...base, id: "s4", key: "Export", state: "queued", handedOff: false },
  { ...base, id: "s5", key: "Sync", state: "idle", handedOff: false, lastRun: { id: "r5", status: "failed", at: now - 1 } },
];

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  localStorage.setItem("camelrun.preview:test", "new-console");
  consumePreview({ tenantId: "test" });
  vi.mocked(api.getSessionHistory).mockResolvedValue({ messages: [], earlier: null });
  vi.mocked(api.listPendingInputs).mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  localStorage.removeItem("camelrun.preview:test");
  history.replaceState(null, "", "/");
});

function openList(sessions: Session[], query = "") {
  history.replaceState(null, "", "/console/sessions" + query);
  vi.mocked(api.useSessionIndex).mockReturnValue({ data: { sessions, complete: true }, loading: false, reload: vi.fn() });
  render(<SessionsListPage />);
  return userEvent.setup();
}

const button = (name: string) => screen.getByRole("button", { name });
const names = () => within(screen.getByRole("table")).getAllByRole("link").map(link => link.textContent);

it("keeps four tabs in the row and picks Handed off from More with its count", async () => {
  const user = openList([handed, ...rest]);
  const tabs = within(screen.getByRole("group", { name: "Status" })).getAllByRole("button");
  expect(tabs).toEqual(["All 5", "Running 1", "Waiting for an answer 1", "Latest run failed 1"].map(button));
  expect(button("More statuses").textContent).toBe("More");
  await user.click(button("More statuses"));
  const options = await screen.findAllByRole("menuitemradio");
  expect(options).toEqual(["Handed off 1", "Idle 2", "Queued 1"].map(name => screen.getByRole("menuitemradio", { name })));
  await user.click(options[0]);
  expect(location.search).toBe("?show=handed-off");
  expect(names()).toEqual(["Maya Bell"]);
  expect(button("More statuses: Handed off").textContent).toMatch(/^Handed off\s*1$/);
  expect(screen.getByText("1 session handed off. Its latest run passed the conversation to your team.")).toBeTruthy();
});

it("marks a completed handoff after the time in Last activity while the status stays Idle", () => {
  openList([handed, { ...handed, id: "s6", key: "Back in queue", state: "queued" }]);
  const row = within(screen.getByRole("row", { name: /Maya Bell/ }));
  expect(row.getByRole("cell", { name: "Idle" })).toBeTruthy();
  const activity = within(row.getByRole("cell", { name: "1 min ago Latest run Handed off" }));
  expect(activity.getByText("·").getAttribute("aria-hidden")).toBe("true");
  expect(activity.getByText("Latest run").classList.contains("sr-only")).toBe(true);
  expect(activity.getByText("Handed off").querySelector('[aria-hidden="true"]')!.className).toContain("transparent_50%");
  expect(within(screen.getByRole("row", { name: /Back in queue/ })).queryByText("Handed off")).toBeNull();
});

it("only offers Idle under More when the API has neither state nor handoff information", async () => {
  const user = openList([base, { ...base, id: "s2", key: "Refund", isRunning: true }]);
  await user.click(button("More statuses"));
  expect(await screen.findAllByRole("menuitemradio")).toHaveLength(1);
  expect(screen.getByRole("menuitemradio", { name: "Idle 1" })).toBeTruthy();
});

it.each([
  { query: "?show=handed-off", rows: rest, message: "No session's latest run ended in a handoff." },
  {
    query: "?agent=support&show=handed-off", rows: [...rest, { ...handed, agent: "billing" }],
    message: "None of these sessions were handed off.",
  },
])("explains the empty Handed off tab for $query", ({ query, rows, message }) => {
  openList(rows, query);
  expect(screen.getByText(message)).toBeTruthy();
  expect(button("More statuses: Handed off").textContent).toMatch(/^Handed off\s*0$/);
});

it("names a handed-off search hit outside Running and reveals it without losing the search", async () => {
  const user = openList([handed, ...rest], "?show=running");
  const search = screen.getByRole<HTMLInputElement>("searchbox", { name: "Search sessions" });
  await user.type(search, "Maya");
  const match = within(screen.getByRole("status")).getByRole("link", { name: "Maya Bell" });
  expect(match.parentElement!.textContent).toBe("Maya Bell is handed off.");
  await user.click(button("Show all statuses"));
  expect(search.value).toBe("Maya");
  expect(names()).toEqual(["Maya Bell"]);
  expect(location.search).toBe("?q=Maya");
});
