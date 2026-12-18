import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useApi, type Channel } from "@/lib/api";
import { api } from "@/lib/client/api";
import { ApiError } from "@/lib/client/request";
import type { Message, Run, Runs, Session } from "@/lib/client/types";
import { consumePreview } from "@/lib/preview";
import { SessionsListPage } from "@/pages/sessions/list";
import { listHref, readParams } from "@/pages/sessions/list/params";
import { rememberSentRun, SentRunScope, sentRunScope } from "@/pages/sessions/session/sent-runs";

vi.mock("@/lib/api", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/api")>(), useApi: vi.fn(),
}));
vi.mock("@/lib/client/api", () => ({
  api: {
    useSessionIndex: vi.fn(), listSessions: vi.fn(), getSession: vi.fn(), getSessionHistory: vi.fn(),
    listSessionRuns: vi.fn(), listPendingInputs: vi.fn(), answerInput: vi.fn(), cancelRun: vi.fn(),
    sendMessage: vi.fn(), followSession: vi.fn(), listSessionEvents: vi.fn(), listSessionSchedules: vi.fn(),
    listRuns: vi.fn(), summarizeRuns: vi.fn(), isAnalyticsUnavailable: vi.fn(),
  },
}));

const now = +new Date(2026, 11, 17, 12);
const minute = 60_000;
const day = 86_400_000;
const scope = sentRunScope({ tenantId: "team", accountId: "me" });
const noteKey = "camelrun.sessions-renamed-note";

function session(id: string, key: string, age: number, fields: Partial<Session> = {}): Session {
  return {
    id, key, agent: "returns-agent", model: "example", repoId: null, branch: "main",
    createdAt: now - age, updatedAt: fields.lastRun?.at ?? now - age, ...fields,
  };
}

const running = session("s_8147", "Jordan Lee", 10 * day, {
  isRunning: true, lastRun: { id: "r1", status: "running", at: now - 6 * minute },
});
const failed = session("s_2", "Invoice sync", 8 * day, {
  agent: "billing", lastRun: { id: "r2", status: "failed", at: now - 7 * minute },
});
const question = session("s_3", "Pickup time", 9 * day, {
  isRunning: true, waitingForAnswer: true, lastRun: { id: "r3", status: "input_required", at: now - day },
});
const approval = session("s_4", "Refund review", 6 * day, {
  isRunning: true, waitingForAnswer: true, lastRun: { id: "r4", status: "input_required", at: now - 2 * day },
});
const created = session("s_5", "Invoice export", 3 * day, { agent: null });
const account = [created, question, failed, approval, running];
const reload = vi.fn();
const index = vi.mocked(api.useSessionIndex);
const slack = { id: "ch_1", name: "Support Slack", kind: "slack" };

function stubChannels(channels: Pick<Channel, "id" | "name" | "kind">[]) {
  vi.mocked(useApi).mockImplementation(path => ({
    data: path === "/v2/channels" ? { channels } : undefined, loading: false, error: undefined, reload,
  }));
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  localStorage.setItem("camelrun.preview:test", "new-console");
  consumePreview({ tenantId: "test" });
  stubChannels([]);
  vi.mocked(api.listPendingInputs).mockResolvedValue([]);
  vi.mocked(api.getSessionHistory).mockResolvedValue({ messages: [], earlier: null });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  localStorage.removeItem("camelrun.preview:test");
  localStorage.removeItem(noteKey);
  localStorage.removeItem(`camelrun.sent-runs.v2:${scope}:${running.id}`);
  history.replaceState(null, "", "/");
});

function renderPage(query = "") {
  history.replaceState(null, "", "/console/sessions" + query);
  return render(<SentRunScope value={scope}><SessionsListPage /></SentRunScope>);
}

function openList(query = "", sessions = account, complete = true) {
  index.mockReturnValue({
    data: { sessions, complete, total: complete ? sessions.length : 50_000 }, loading: false, error: undefined, reload,
  });
  return renderPage(query);
}

const button = (name: string) => screen.getByRole("button", { name });
const search = () => screen.getByRole<HTMLInputElement>("searchbox", { name: "Search sessions" });
const names = () => within(screen.getByRole("table")).getAllByRole("link").map(link => link.textContent);
const statusLine = () => document.querySelector('span[aria-live="polite"]')!.textContent;

async function expectIdleOption(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(button("More statuses"));
  expect(await screen.findByRole("menuitemradio", { name })).toBeTruthy();
  await user.keyboard("{Escape}");
}

it("lists waiting and running sessions first, counts failures separately and opens a session from its status cell", async () => {
  const user = userEvent.setup();
  openList();
  expect(screen.queryByText("Most recent first")).toBeNull();
  expect(names()).toEqual(["Refund review", "Pickup time", "Jordan Lee", "Invoice sync", "Invoice export"]);
  for (const label of ["All 5", "Running 1", "Waiting for an answer 2", "Latest run failed 1"]) {
    expect(button(label)).toBeTruthy();
  }

  await expectIdleOption(user, "Idle 2");
  const jordan = within(screen.getByRole("row", { name: /Jordan Lee/ }));
  expect(jordan.getByText("Working 6 min")).toBeTruthy();
  expect(jordan.getByRole("link").getAttribute("href")).toBe("/console/sessions/s_8147");
  const sync = within(screen.getByRole("row", { name: /Invoice sync/ }));
  const activity = within(sync.getByRole("cell", { name: /7 min ago.*Failed/ }));
  expect(activity.getByText("·")).toBeTruthy();
  expect(activity.getByText("Failed")).toBeTruthy();
  const refund = within(screen.getByRole("row", { name: /Refund review/ }));
  expect(refund.getByText("Paused 2 days")).toBeTruthy();
  expect(screen.getByText("Created 3 days ago")).toBeTruthy();

  await user.click(jordan.getByRole("cell", { name: "Running" }));
  expect(location.pathname).toBe("/console/sessions/s_8147");
});

it("shows queued sessions separately from idle sessions", async () => {
  const user = userEvent.setup();
  openList("?show=queued", [created, { ...running, state: "queued" }]);
  expect(names()).toEqual(["Jordan Lee"]);
  expect(screen.getByRole("cell", { name: "Queued" })).toBeTruthy();
  expect(screen.getByText(/^Queued \d+ \w+$/)).toBeTruthy();
  const more = button("More statuses: Queued");
  expect(more.textContent).toMatch(/^Queued\s*1$/);
  await user.click(more);
  expect(await screen.findByRole("menuitemradio", { name: "Queued 1", checked: true })).toBeTruthy();
  expect(screen.getByRole("menuitemradio", { name: "Idle 1", checked: false })).toBeTruthy();
});

it("marks waiting and running in the status gutter and leaves idle unmarked", () => {
  openList();
  for (const [row, label, tone] of [
    [/Refund review/, "Waiting for an answer", "bg-foreground"], [/Jordan Lee/, "Running", "bg-chart-1"],
  ] as const) {
    const cell = within(screen.getByRole("row", { name: row })).getByRole("cell", { name: label });
    const wrapper = cell.querySelector(".-ml-4")!;
    expect(wrapper.textContent).toBe(label);
    expect(wrapper.querySelector('[aria-hidden="true"]')!.classList.contains(tone)).toBe(true);
  }
  const idle = within(screen.getByRole("row", { name: /Invoice sync/ })).getByRole("cell", { name: "Idle" });
  expect(idle.querySelector('[aria-hidden="true"], .size-2')).toBeNull();
});

it("previews pending questions and approvals, and attributes replies only to the agent", async () => {
  const pending = { id: "input", runStartedAt: now - 3 * day, expiresAt: now + day };
  vi.mocked(api.listPendingInputs).mockImplementation(async id => {
    if (id === question.id) return [{ ...pending, runId: "r3", kind: "question", prompt: { question: "Which day?" } }];
    if (id === approval.id) return [{ ...pending, runId: "r4", kind: "approval", prompt: { tool: "refund" } }];
    return [];
  });
  const message = { seq: 1, at: now - 8 * minute };
  vi.mocked(api.getSessionHistory).mockImplementation(async ({ id }) => {
    const messages: Message[] = [];
    if (id === running.id) messages.push({ ...message, runId: "r1", role: "user", text: "Where is my order?" });
    if (id === failed.id) messages.push({ ...message, runId: "r2", role: "assistant", text: "Checking invoices" });
    return { earlier: null, messages };
  });

  openList();
  const row = (name: RegExp) => within(screen.getByRole("row", { name }));
  expect(await row(/Pickup time/).findByText("Asked: Which day?")).toBeTruthy();
  expect(await row(/Refund review/).findByText("Wants to run refund")).toBeTruthy();
  expect(await row(/Invoice sync/).findByText("Agent: Checking invoices")).toBeTruthy();
  expect(await row(/Jordan Lee/).findByText("Where is my order?")).toBeTruthy();
});

it("skips both sides of a saved console exchange in the row preview", async () => {
  rememberSentRun(scope, running.id, "mine");
  const message = { at: now, runId: "mine" };
  vi.mocked(api.getSessionHistory).mockResolvedValue({ earlier: 1, messages: [
    { ...message, seq: 1, runId: "prior", role: "assistant", text: "Which order?" },
    { ...message, seq: 2, runId: "customer", role: "user", text: "It's #51302" },
    { ...message, seq: 3, role: "user", text: "Check their refund" },
    { ...message, seq: 4, role: "assistant", text: "Checking now." },
  ] });
  const page = openList("", [running]);
  const row = within(screen.getByRole("row", { name: /Jordan Lee/ }));
  expect(await row.findByText("It's #51302")).toBeTruthy();
  expect(row.queryByText(/Check their refund|Checking now/)).toBeNull();
  expect(api.getSessionHistory).toHaveBeenCalledOnce();

  const teammate = sentRunScope({ tenantId: "team", accountId: "teammate" });
  page.rerender(<SentRunScope value={teammate}><SessionsListPage /></SentRunScope>);
  expect(row.queryByText("It's #51302")).toBeNull();
  expect(await row.findByText("Agent: Checking now.")).toBeTruthy();
  expect(api.getSessionHistory).toHaveBeenCalledTimes(2);
});

it("shows 30 sessions first and offers just the remaining rows", async () => {
  const user = userEvent.setup();
  const sessions = Array.from({ length: 44 }, (_, i) => session(`s${i}`, `Ticket ${i}`, i * minute));
  openList("", sessions);
  expect(button("All 44")).toBeTruthy();
  expect(names()).toEqual(sessions.slice(0, 30).map(s => s.key));
  expect(screen.getByText("Showing 30 of 44 sessions")).toBeTruthy();
  await user.click(button("Show 14 more"));
  expect(names()).toEqual(sessions.map(s => s.key));
  expect(screen.queryByRole("button", { name: /Show .* more/ })).toBeNull();
});

it.each(["waiting", "needs-you"])("shows only waiting sessions, oldest first, for ?show=%s", show => {
  openList(`?show=${show}`);
  expect(names()).toEqual(["Refund review", "Pickup time"]);
  expect(screen.getByRole("button", { name: "Waiting for an answer 2", pressed: true })).toBeTruthy();
  expect(screen.getByText(
    "2 sessions waiting for an answer, oldest first. Each run is paused on an approval or a question. Open one to answer it here.",
  )).toBeTruthy();
});

it("lists the longest running session first, including when searching", async () => {
  const user = userEvent.setup();
  const longer = session("long", "Lee Wilson", 2 * day, {
    isRunning: true, lastRun: { id: "older", status: "running", at: now - 30 * minute },
  });
  openList("?show=running", [running, question, longer]);
  expect(names()).toEqual(["Lee Wilson", "Jordan Lee"]);
  expect(statusLine()).toBe("Longest running first");
  await user.type(search(), "Lee");
  expect(names()).toEqual(["Lee Wilson", "Jordan Lee"]);
  expect(statusLine()).toBe("2 sessions match “Lee”, longest running first");
});

it("explains how to answer a single paused run", () => {
  openList("?show=waiting", [running, question]);
  expect(names()).toEqual(["Pickup time"]);
  expect(screen.getByText(
    "1 session waiting for an answer. Its run is paused on an approval or a question. Open it to answer it here.",
  )).toBeTruthy();
});

it("distinguishes an empty waiting tab from an empty account", () => {
  openList("?show=waiting", [running, failed]);
  expect(screen.getByText("Nothing is waiting for an answer.")).toBeTruthy();
  expect(button("All 2")).toBeTruthy();
});

it("focuses search with /, replaces the URL while typing and matches inside names and IDs", async () => {
  const user = userEvent.setup();
  openList();
  const replace = vi.spyOn(history, "replaceState");
  const push = vi.spyOn(history, "pushState");
  await user.keyboard("/");
  expect(document.activeElement).toBe(search());
  await user.keyboard("voi");
  expect(names()).toEqual(["Invoice sync", "Invoice export"]);
  expect(button("All 2")).toBeTruthy();
  expect(button("Running 0")).toBeTruthy();
  await expectIdleOption(user, "Idle 2");
  expect(location.search).toBe("?q=voi");
  expect(replace).toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
  await user.click(button("Clear search"));
  expect(search().value).toBe("");
  expect(location.search).toBe("");
  expect(names()).toHaveLength(5);
  await user.type(search(), "14");
  expect(names()).toEqual(["Jordan Lee"]);
  expect(screen.getByText("1 session matches “14”")).toBeTruthy();
  expect(api.listSessions).not.toHaveBeenCalled();
});

it("counts matches in other statuses and reveals the one match without clearing the search", async () => {
  const user = userEvent.setup();
  openList();
  await user.click(button("Running 1"));
  expect(statusLine()).toBe("Longest running first");
  expect(names()).toEqual(["Jordan Lee"]);
  await user.type(search(), "Invoice");
  expect(screen.getByText("2 sessions match in other statuses.")).toBeTruthy();
  await user.keyboard(" sync");
  const match = within(screen.getByRole("status")).getByRole("link", { name: "Invoice sync" });
  expect(match.parentElement!.textContent).toBe("Invoice sync is idle.");
  expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  await user.click(button("Show all statuses"));
  expect(screen.getByRole("button", { name: "All 1", pressed: true })).toBeTruthy();
  expect(search().value).toBe("Invoice sync");
  expect(names()).toEqual(["Invoice sync"]);
});

it.each([
  { hit: question, tab: "running", words: "waiting for an answer" },
  { hit: created, tab: "waiting", words: "idle" },
  { hit: running, tab: "idle", words: "running" },
])("links to a single match that is $words on the $tab tab", ({ hit, tab, words }) => {
  openList(`?show=${tab}&q=Clara`, [{ ...hit, key: "Clara Moss" }]);
  expect(statusLine()).toBe("0 sessions match “Clara”");
  const link = within(screen.getByRole("status")).getByRole("link", { name: "Clara Moss" });
  expect(link.parentElement!.textContent).toBe(`Clara Moss is ${words}.`);
  expect(link.getAttribute("href")).toBe(`/console/sessions/${hit.id}`);
});

it("leaves off the sort order when nothing matches on a status tab", () => {
  openList("?show=waiting&q=Clara");
  expect(statusLine()).toBe("0 sessions match “Clara”");
  expect(screen.getByRole("status").textContent).toContain("No session's name or ID contains “Clara”.");
});

it("offers to clear a search with no match in any status", async () => {
  const user = userEvent.setup();
  openList("?q=xyz");
  const empty = within(screen.getByRole("status"));
  expect(empty.getByText("No session's name or ID contains “xyz”.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  await user.click(empty.getByRole("button", { name: "Clear search" }));
  expect(search().value).toBe("");
  expect(names()).toHaveLength(5);
});

it("lists each agent once and filters by the chosen slug", async () => {
  const user = userEvent.setup();
  openList();
  await user.click(button("Agent"));
  const options = await screen.findAllByRole("menuitemradio");
  expect(options.map(item => item.textContent)).toEqual(["All agents", "billing", "returns-agent"]);
  await user.click(options[2]);
  expect(location.search).toBe("?agent=returns-agent");
  expect(button("returns-agent")).toBeTruthy();
  expect(names()).toEqual(["Refund review", "Pickup time", "Jordan Lee"]);
  expect(button("All 3")).toBeTruthy();
});

it("uses the channel results even with a complete index and returns to the index on All channels", async () => {
  const user = userEvent.setup();
  stubChannels([slack]);
  const remote = session("remote", "Slack ticket", day);
  vi.mocked(api.listSessions).mockResolvedValue({ sessions: [remote], complete: true });
  openList("?channel=ch_1", [running]);
  expect(useApi).toHaveBeenCalledWith("/v2/channels");
  expect(api.listSessions).toHaveBeenCalledWith({ channel: "ch_1", limit: 200 }, expect.any(AbortSignal));
  expect(screen.queryByRole("link", { name: running.key })).toBeNull();
  await screen.findByRole("link", { name: remote.key });
  expect(names()).toEqual([remote.key]);
  await user.click(button("Support Slack"));
  await user.click(await screen.findByRole("menuitemradio", { name: "All channels" }));
  expect(location.search).toBe("");
  expect(button("Channel")).toBeTruthy();
  expect(names()).toEqual([running.key]);
});

it("sets the channel in the URL from the menu and removes it with Clear filters", async () => {
  const user = userEvent.setup();
  stubChannels([slack]);
  vi.mocked(api.listSessions).mockResolvedValue({ sessions: [running], complete: true });
  openList();
  await user.click(button("Channel"));
  await user.click(await screen.findByRole("menuitemradio", { name: /^Support Slack/ }));
  expect(location.search).toBe("?channel=ch_1");
  expect(button("Support Slack")).toBeTruthy();
  expect(names()).toEqual([running.key]);
  await user.click(button("Clear filters"));
  expect(location.search).toBe("");
  expect(button("Channel")).toBeTruthy();
  expect(names()).toHaveLength(account.length);
});

it("hides the channel menu without channels or a channel in the URL", () => {
  openList();
  expect(screen.queryByRole("button", { name: "Channel" })).toBeNull();
});

it("round-trips the channel alongside the other list filters", () => {
  const href = listHref("?agent=support", { channel: "support+email" });
  const query = new URL(href, location.href).search;
  expect(readParams(query)).toMatchObject({ agent: "support", channel: "support+email" });
  const updated = new URL(listHref(query, { show: "running" }), location.href);
  expect(readParams(updated.search)).toMatchObject({ show: "running", agent: "support", channel: "support+email" });
  expect(listHref(query, { channel: undefined })).toBe("sessions?agent=support");
});

const dayQuery = "?agent=returns-agent&day=2026-12-12";
const missing = Array.from({ length: 67 }, (_, i) => `deleted-${i}`);
const since = +new Date(2026, 11, 12);
const until = +new Date(2026, 11, 13);
function runs(ids: string[], flags: Partial<Runs> = {}): Runs {
  return {
    runs: ids.map(sessionId => ({ sessionId } as Run)), count: ids.length, nextCursor: null, truncated: false,
    scope: { filters: {}, timeRange: { since, untilExclusive: until } }, ...flags,
  };
}

it.each([
  ["?agent=returns-agent&q=sync", "Show all agents", "Invoice sync"],
  ["?day=2026-12-12&q=Jordan", "Show all days", "Jordan Lee"],
])("offers only the relevant filter action for %s", async (query, action, hit) => {
  const user = userEvent.setup();
  vi.mocked(api.listRuns).mockResolvedValue(runs([question.id]));
  openList(query);
  const panel = within(await screen.findByRole("status"));
  expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  await user.click(panel.getByRole("button", { name: action }));
  expect(names()).toEqual([hit]);
  expect(search().value).toBe(new URLSearchParams(query).get("q"));
});

it.each([
  ["?agent=returns-agent&show=waiting", "None of these sessions are waiting for an answer."],
  ["?day=2026-12-12&show=running", "None of these sessions are running."],
  ["?agent=returns-agent&show=failed", "None of these sessions had a failed latest run."],
  ["?day=2026-12-12&show=idle", "None of these sessions are idle."],
])("scopes the empty status to %s and offers Clear filters", async (query, words) => {
  vi.mocked(api.listRuns).mockResolvedValue(runs([question.id]));
  openList(query, [running, failed, { ...question, agent: "billing" }]);
  expect((await screen.findByRole("status")).textContent).toBe(words);
  expect(button("Clear filters")).toBeTruthy();
});

it("clears the search, status, agent and day together", async () => {
  const user = userEvent.setup();
  vi.mocked(api.listRuns).mockResolvedValue(runs([running.id]));
  openList(dayQuery + "&show=running&q=Jordan");
  await screen.findByRole("link", { name: "Jordan Lee" });
  await user.click(button("Clear filters"));
  expect(location.search).toBe("");
  expect(search().value).toBe("");
  expect(names()).toHaveLength(5);
});

it("walks the local day by cursor, counts distinct sessions and clears just the day from its chip", async () => {
  const user = userEvent.setup();
  const read = vi.mocked(api.listRuns)
    .mockResolvedValueOnce(runs([running.id, ...missing], { nextCursor: "next", truncated: true }))
    .mockResolvedValueOnce(runs([running.id, question.id]));
  openList(dayQuery);
  await screen.findByRole("link", { name: "Jordan Lee" });
  expect(statusLine()).toBe("2 returns-agent sessions ran on Dec 12");
  const bounds = { since, until, agent: "returns-agent", limit: 200 };
  expect(read.mock.calls.map(([query]) => query)).toEqual([bounds, { ...bounds, cursor: "next" }]);
  expect(names()).toEqual(["Pickup time", "Jordan Lee"]);
  expect(button("All 2")).toBeTruthy();
  expect(screen.getByText("67 more that ran on Dec 12 aren't in this list.")).toBeTruthy();
  expect(screen.queryByText(/Showing 2 of 69/)).toBeNull();
  await user.click(screen.getByRole("button", { name: /Showing Dec 12/ }));
  expect(location.search).toBe("?agent=returns-agent");
  expect(names()).toEqual(["Refund review", "Pickup time", "Jordan Lee"]);
});

it("counts the day's sessions without naming an agent when all agents are shown", async () => {
  vi.mocked(api.listRuns).mockResolvedValue(runs([running.id, failed.id]));
  openList("?day=2026-12-12");
  await screen.findByRole("link", { name: "Jordan Lee" });
  expect(statusLine()).toBe("2 sessions ran on Dec 12");
});

it.each([
  ["?day=2026-12-12", "No sessions ran on Dec 12."],
  [dayQuery, "No returns-agent sessions ran on Dec 12."],
])("explains an empty day for %s and offers Clear filters", async (query, words) => {
  vi.mocked(api.listRuns).mockResolvedValue(runs([]));
  openList(query);
  expect((await screen.findByRole("status")).textContent).toBe(words);
  expect(statusLine()).toBe("");
  expect(button("Clear filters")).toBeTruthy();
});

it("qualifies the count when all known sessions in a cut window are missing", async () => {
  vi.mocked(api.listRuns).mockResolvedValue(runs(missing.slice(0, 3), { cut: true }));
  openList(dayQuery);
  expect((await screen.findByRole("status")).textContent)
    .toBe("At least 3 returns-agent sessions ran on Dec 12, but none of them are in this list.");
});

it("uses singular wording for one listed session and one missing session", async () => {
  vi.mocked(api.listRuns).mockResolvedValue(runs([running.id, "deleted"]));
  openList(dayQuery);
  expect(await screen.findByText("1 more that ran on Dec 12 isn't in this list.")).toBeTruthy();
  expect(statusLine()).toBe("1 returns-agent session ran on Dec 12");
  expect(names()).toEqual(["Jordan Lee"]);
});

it.each(["truncated", "cut"])("reports a lower bound for missing sessions when the last page is %s", async flag => {
  vi.mocked(api.listRuns).mockResolvedValue(runs([running.id, question.id, ...missing], { [flag]: true }));
  openList(dayQuery);
  expect(await screen.findByText("At least 67 more that ran on Dec 12 aren't in this list.")).toBeTruthy();
  expect(statusLine()).toBe("2 returns-agent sessions ran on Dec 12");
});

it("shows and clears the last 90 days chip from Home", async () => {
  const user = userEvent.setup();
  vi.mocked(api.listRuns).mockResolvedValue(runs([running.id, failed.id]));
  openList("?range=90d");
  await screen.findByRole("link", { name: "Jordan Lee" });
  expect(statusLine()).toBe("2 sessions ran in the last 90 days");
  await user.click(screen.getByRole("button", { name: /Showing last 90 days/ }));
  expect(location.search).toBe("");
  expect(screen.queryByText("Showing last 90 days")).toBeNull();
});

it("counts the sessions listed in a range and reports missing sessions separately", async () => {
  vi.mocked(api.listRuns).mockResolvedValue(runs([running.id, question.id, ...missing]));
  openList("?range=7d");
  expect(await screen.findByText("67 more that ran in the last 7 days aren't in this list.")).toBeTruthy();
  expect(statusLine()).toBe("2 sessions ran in the last 7 days");
  expect(screen.queryByText(/Showing 2 of 69/)).toBeNull();
});

it.each([
  ["?day=2026-12-12", "69 sessions ran on Dec 12, but none of them are in this list."],
  [dayQuery, "69 returns-agent sessions ran on Dec 12, but none of them are in this list."],
])("explains an entirely missing window in the panel alone for %s", async (query, words) => {
  vi.mocked(api.listRuns).mockResolvedValue(runs([...missing, "gone", "also-gone"]));
  openList(query);
  expect((await screen.findByRole("status")).textContent).toBe(words);
  expect(statusLine()).toBe("");
});

it("reports a lower bound when there is still a cursor after ten pages", async () => {
  const read = vi.mocked(api.listRuns);
  for (let i = 1; i <= 11; i++) read.mockResolvedValueOnce(runs([running.id, `other-${i}`], { nextCursor: `c${i}` }));
  openList(dayQuery);
  expect(await screen.findByText("At least 10 more that ran on Dec 12 aren't in this list.")).toBeTruthy();
  expect(statusLine()).toBe("1 returns-agent session ran on Dec 12");
  expect(read).toHaveBeenCalledTimes(10);
});

it("remembers dismissing the rename note across visits", async () => {
  const user = userEvent.setup();
  const { unmount } = openList();
  const note = /These used to be called agents\./;
  expect(screen.getByText(note)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Open Agents" }).getAttribute("href")).toBe("/console/agents");
  await user.click(button("Dismiss"));
  expect(screen.queryByText(note)).toBeNull();
  expect(localStorage.getItem(noteKey)).not.toBeNull();
  unmount();
  openList();
  expect(screen.queryByText(note)).toBeNull();
});

it("offers a first session without a rename note on an empty account", () => {
  openList("", []);
  expect(screen.getByText("No sessions yet")).toBeTruthy();
  expect(button("New session")).toBeTruthy();
  expect(screen.queryByText(/These used to be called agents/)).toBeNull();
});

it("opens All 10 sessions for an agent older than the 2,000 most recent sessions", async () => {
  const recent = Array.from({ length: 2000 }, (_, i) => session("new" + i, "Recent " + i, i * minute));
  const older = Array.from({ length: 10 }, (_, i) => session("old" + i, "Older " + i, (30 + i) * day, { agent: "archive" }));
  const list = vi.mocked(api.listSessions)
    .mockResolvedValueOnce({ sessions: older.slice(0, 5), nextCursor: "older", complete: false })
    .mockResolvedValueOnce({ sessions: older.slice(5), complete: false });
  openList("?agent=archive", recent, false);
  expect(screen.queryByText("archive has no sessions.")).toBeNull();
  await screen.findByRole("button", { name: "All 10" });
  expect(names()).toEqual(older.map(s => s.key));
  expect(list.mock.calls.map(([query]) => query)).toEqual([
    { agent: "archive", limit: 200 }, { agent: "archive", limit: 200, cursor: "older" },
  ]);
});

it("keeps an older agent's recent sessions up to date without polling every page", async () => {
  vi.useFakeTimers();
  try {
    const list = vi.mocked(api.listSessions)
      .mockResolvedValueOnce({ sessions: [running], nextCursor: "tail", complete: false })
      .mockResolvedValueOnce({ sessions: [question], complete: false })
      .mockResolvedValueOnce({ sessions: [{ ...running, key: "Renamed" }], nextCursor: "tail", complete: false });
    openList("?agent=returns-agent", [failed], false);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(names()).toContain("Jordan Lee");
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(names()).toEqual(["Pickup time", "Renamed"]);
    expect(list.mock.calls.map(([q]) => q?.cursor)).toEqual([undefined, "tail", undefined]);
  } finally {
    vi.useRealTimers();
  }
});

it("searches by prefix on the server when the local index is incomplete", async () => {
  vi.mocked(api.listSessions).mockResolvedValue({ sessions: [session("remote", "x-ray", 20 * day)], complete: true });
  openList("?q=x", account, false);
  expect(await screen.findByText("Sessions whose name starts with “x”")).toBeTruthy();
  expect(api.listSessions).toHaveBeenCalledWith({ prefix: "x", limit: 200 }, expect.any(AbortSignal));
  expect(names()).toEqual(["x-ray"]);
});

it("keeps counts off the tabs while the table is busy", async () => {
  index.mockReturnValue({ loading: true, reload });
  renderPage();
  for (const label of ["All", "Running", "Waiting for an answer", "Latest run failed"]) {
    expect(button(label)).toBeTruthy();
  }
  await expectIdleOption(userEvent.setup(), "Idle");
  expect(screen.getByRole("table").closest('[aria-busy="true"]')).not.toBeNull();
  expect(screen.getAllByRole("row")).toHaveLength(9); // Header and eight loading rows.
});

it("replaces the table with the index error when no sessions could be read", () => {
  index.mockReturnValue({ loading: false, error: new ApiError(500, "Unable to load sessions"), reload });
  renderPage();
  expect(screen.getByRole("alert").textContent).toContain("Unable to load sessions");
  expect(screen.queryByRole("table")).toBeNull();
});
