import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityGrid, activityShape, missedDays } from "@/components/obs/activity-grid";
import { DrawerHost } from "@/components/obs/drawer-host";
import { AgentDetailPage } from "@/pages/agents-next/agent";
import { AgentsListPage } from "@/pages/agents-next/list";
import { agent as session, failed, HOUR, json, waiting } from "./agent-fixtures";

// Thursday, local time.
const dec = (day: number, hour = 0) => +new Date(2026, 11, day, hour);
const now = dec(17, 12);
const model = "openai/gpt-5-mini";
const definition = (slug: string) => ({ slug, config: { model }, createdAt: dec(1), updatedAt: dec(12) });
const offline = () => Response.json({ error: { code: "analytics_backend_unavailable" } }, { status: 503 });
const sqlPage = (rows: object[], dataStartAt: string | null = null) => ({ scope: { tables: ["runs"] }, coverage: { dataStartAt }, rows });

// The v2 run index includes both endpoints.
function summary(runs: number, {
  failed = 0, sessions = runs ? 1 : 0, costUsd = 0, truncated = false, groups = runs ? [{ key: "first", runs }] : [],
} = {}) {
  const window = { since: dec(11), until: now - 1 };
  return json({
    scope: { filters: {} }, window, scannedWindow: window, truncated,
    counts: { groupsTotal: Math.max(sessions, groups.length), groupsReturned: groups.length }, groups,
    totals: { runs, failed, failureRate: runs ? failed / runs : 0, durationMs: { p50: 4000 }, costUsd },
  });
}

const summarize = vi.fn<(query: Record<string, string>) => Response>();
let responses: Record<string, unknown>;
beforeEach(() => {
  vi.setSystemTime(now);
  responses = {
    definitions: { definitions: [] }, agents: { agents: [] }, experiments: { experiments: [] },
    "analytics/sql": sqlPage([]),
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(url, location.origin);
    const path = pathname.replace("/console/v2/", "");
    if (path === "runs/summary") return summarize(Object.fromEntries(searchParams));
    if (path === "analytics/sql" && String(init.body).includes("config_hash") && responses.versions) {
      return json(responses.versions);
    }
    if (!(path in responses)) throw new Error("Unexpected request " + path);
    const data = responses[path];
    return data instanceof Response ? data.clone() : json(data);
  }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  summarize.mockReset();
  localStorage.clear();
  history.replaceState(null, "", "/console/");
});

describe("AgentsListPage", () => {
  const description = "Each agent's sessions, runs, failures and spend over the last 7 days.";

  it("sorts by runs over the last seven days and uses all sessions for spend per session", async () => {
    responses.definitions = { definitions: [definition("billing"), definition("support")] };
    summarize.mockImplementation(({ definitionSlug }) =>
      definitionSlug === "support" ? summary(40, { failed: 5, sessions: 4, costUsd: 9 }) : summary(10, { sessions: 8, costUsd: 12 }));
    render(<AgentsListPage />);

    await screen.findByText("12.5% of runs");
    expect(summarize).toHaveBeenCalledWith(expect.objectContaining({
      definitionSlug: "support", groupBy: "agent", since: String(dec(11)), until: String(now - 1),
    }));
    const [, first, second] = screen.getAllByRole("row");
    expect(within(first).getByRole("link").textContent).toBe("support");
    expect(within(first).getByText("Edited Dec 12")).toBeTruthy();
    expect(within(second).getByRole("link").textContent).toBe("billing");
    const [, modelCell, sessions, runs, failures, reply, perSession, spend] = within(first).getAllByRole("cell");
    expect([modelCell, sessions, runs, reply, perSession, spend].map(cell => cell.textContent))
      .toEqual(["gpt-5-mini", "4", "40", "4.0s", "$2.25", "$9.00"]);
    expect(within(failures).getByText("5")).toBeTruthy();
    expect(within(failures).getByText("12.5% of runs")).toBeTruthy();
    for (const name of ["Typical reply", "Spend a session"]) {
      expect(screen.getByRole("columnheader", { name }).classList).toContain("max-xl:hidden");
    }
    for (const cell of [reply, perSession]) expect(cell.classList).toContain("max-xl:hidden");
    expect(screen.queryByText(/20,000 runs/)).toBeNull();
  });

  it("explains sessions in the title tip and leaves off the footer for complete figures", async () => {
    responses.definitions = { definitions: [definition("chat")] };
    summarize.mockImplementation(() => summary(40));
    render(<AgentsListPage />);
    await screen.findByText("4.0s");
    expect(screen.getByText(description)).toBeTruthy();
    expect(screen.getByRole("table").closest('[data-slot="table-frame"]')!.querySelector("p")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "About agents" }));
    expect(await screen.findByText(/A session is one agent working with one person or job over time/)).toBeTruthy();
  });

  it("shows zero sessions, runs and spend with dashes for an unused agent", async () => {
    responses.definitions = { definitions: [definition("unused")] };
    summarize.mockImplementation(() => summary(0));
    render(<AgentsListPage />);
    await screen.findByText("$0.00");
    const [, , sessions, runs, failures, reply, perSession, spend] = screen.getAllByRole("cell");
    expect([sessions.textContent, runs.textContent, spend.textContent]).toEqual(["0", "0", "$0.00"]);
    for (const cell of [failures, reply, perSession]) {
      expect(within(cell).getByText("–")).toBeTruthy();
      expect(within(cell).getByText("No runs")).toBeTruthy();
    }
    expect(screen.queryByText(/couldn't load/)).toBeNull();
  });

  it("marks a failed summary without losing the other agent's figures", async () => {
    responses.definitions = { definitions: [definition("broken"), definition("working")] };
    summarize.mockImplementation(({ definitionSlug }) =>
      definitionSlug === "broken" ? new Response(null, { status: 500 }) : summary(12));
    render(<AgentsListPage />);
    await screen.findByText(/Some figures couldn't load; reload to try again\./);
    const broken = screen.getByRole("row", { name: /broken/ });
    expect(within(broken).getAllByText("–")).toHaveLength(6);
    expect(within(broken).getAllByText("Couldn't load")).toHaveLength(6);
    expect(within(screen.getByRole("row", { name: /working/ })).getByText("12")).toBeTruthy();
  });

  it("explains the 20,000-run cutoff when a summary is truncated", async () => {
    responses.definitions = { definitions: [definition("busy")] };
    summarize.mockImplementation(() => summary(20_000, { truncated: true }));
    render(<AgentsListPage />);
    expect(await screen.findByText("Figures for a busy week cover its newest 20,000 runs.")).toBeTruthy();
  });

  it("shows New agent while loading, then moves it into the empty state and hides the description", async () => {
    render(<AgentsListPage />);
    const header = within(screen.getByRole("banner"));
    expect(header.getByRole("button", { name: "New agent" })).toBeTruthy();
    expect(header.getByText(description)).toBeTruthy();
    const empty = await screen.findByText("No agents yet");
    expect(screen.queryByText(description)).toBeNull();
    const create = screen.getByRole("button", { name: "New agent" });
    expect(create.closest('[data-slot="empty-state"]')?.contains(empty)).toBe(true);
    expect(create.closest("header")).toBeNull();
  });

  it("hides the Sessions note when there are agents but no sessions", async () => {
    responses.definitions = { definitions: [definition("new")] };
    summarize.mockImplementation(() => summary(0));
    render(<AgentsListPage />);
    await screen.findByText("$0.00");
    expect(screen.queryByRole("link", { name: "Open Sessions" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  });

  it("shows the Sessions note for existing sessions and remembers Dismiss across mounts", async () => {
    responses.agents = { agents: [session("ticket")] };
    const page = render(<AgentsListPage />);
    expect((await screen.findByRole("link", { name: "Open Sessions" })).getAttribute("href")).toBe("/console/sessions");
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("link", { name: "Open Sessions" })).toBeNull();
    page.unmount();
    render(<AgentsListPage />);
    await screen.findByText("No agents yet");
    expect(screen.queryByRole("link", { name: "Open Sessions" })).toBeNull();
    expect(localStorage.getItem("camelrun.agents-sessions-note")).toBe("dismissed");
  });
});

function version(slug: string, hash: string, firstAt: number, lastAt: number, runs = 40) {
  return {
    definition_slug: slug, config_hash: hash, runs,
    first_at: new Date(firstAt).toISOString(), last_at: new Date(lastAt).toISOString(),
  };
}

// SQL returns the oldest setup first. Use distinct slugs because the client caches versions per agent.
function twoVersions(slug: string, failures: number, { firstAt = dec(14, 10), lastAt = dec(17, 11), runs = 40 } = {}) {
  responses.versions = sqlPage([
    version(slug, "aaaa1234", dec(1, 10), firstAt - 24 * HOUR),
    version(slug, "bbbb5678", firstAt, lastAt, runs),
  ]);
  summarize.mockImplementation(({ configHash, groupBy }) => {
    if (groupBy === "errorCode") return summary(0);
    return configHash === "bbbb5678" ? summary(runs, { failed: failures, costUsd: runs / 4 }) : summary(40, { failed: 6, costUsd: 10 });
  });
}

describe("AgentDetailPage", () => {
  it("titles a 404 Agent not found and names the missing agent in the message", async () => {
    responses["definitions/gone"] = new Response(null, { status: 404 });
    render(<AgentDetailPage slug="gone" />);
    expect(await screen.findByText("There's no agent called gone")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Agent not found");
  });

  it("links to filtered Home in the dates line and leaves only Copy as prompt in the header actions", async () => {
    responses["definitions/billing"] = definition("billing");
    render(<AgentDetailPage slug="billing" />);
    const header = within(screen.getByRole("banner"));
    const home = await header.findByRole("link", { name: "See on Home" });
    expect(home.getAttribute("href")).toBe("/console/overview?agent=billing");
    expect(home.closest("p")?.textContent).toBe("Created Dec 1 · edited Dec 12 · See on Home");
    expect(header.getAllByRole("button")).toEqual([header.getByRole("button", { name: "Copy as prompt" })]);
  });

  it("counts tools including MCP servers separately from built-ins and quotes the first instruction", async () => {
    responses["definitions/support"] = {
      ...definition("support"),
      config: {
        model, instructions: "\n  Help customers.  \nEscalate urgent cases.",
        tools: [{ name: "lookup" }], mcpServers: [{ name: "tickets", url: "https://example.org/mcp" }],
        builtins: ["files", "history", "web_search"],
      },
    };
    render(<AgentDetailPage slug="support" />);
    expect(await screen.findByText("2 tools · 3 built-in")).toBeTruthy();
    const tools = within(screen.getByText("Your tools").parentElement!);
    expect(tools.getByText("lookup")).toBeTruthy();
    expect(tools.getByText("tickets")).toBeTruthy();
    expect(tools.getByText("MCP")).toBeTruthy();
    const builtins = within(screen.getByText("Built-in tools").parentElement!);
    for (const name of ["files", "history", "web_search"]) expect(builtins.getByText(name)).toBeTruthy();
    expect(screen.getByText(model)).toBeTruthy();
    expect(screen.getByText("“Help customers.”")).toBeTruthy();
    expect(screen.queryByText(/Escalate/)).toBeNull();
  });

  it.each([
    { slug: "up", failures: 16, rate: "40.0% · up from 15.0%", answer: "went up from 15.0% to 40.0%" },
    { slug: "down", failures: 0, rate: "0.0% · down from 15.0%", answer: "went down from 15.0% to 0.0%" },
    { slug: "steady", failures: 9, rate: "22.5% · about the same as 15.0%", answer: "held steady at 22.5% (it was 15.0%)" },
  ])("lists newest first and compares its failure rate with the previous setup ($slug)", async ({ slug, failures, rate, answer }) => {
    responses["definitions/" + slug] = definition(slug);
    twoVersions(slug, failures);
    render(<AgentDetailPage slug={slug} />);
    const table = (await screen.findByText("Failure rate")).closest("table")!;
    const [, newest, oldest] = within(table).getAllByRole("row");
    expect(within(newest).getByText("Newest")).toBeTruthy();
    expect(await within(newest).findByRole("cell", { name: rate })).toBeTruthy();
    const compare = screen.getByText("Compare runs");
    expect(compare.closest("p")?.textContent).toBe(
      `Since its newest setup first ran Dec 14, its failure rate ${answer}. Reply time and spend a run held steady. Compare runs`);
    expect(within(oldest).getByText("cfg aaaa")).toBeTruthy();
    expect(within(oldest).queryByRole("button")).toBeNull();
    expect(within(oldest).queryByRole("link")).toBeNull();
    fireEvent.click(oldest);
    expect(new URLSearchParams(location.search).has("change")).toBe(false);
    fireEvent.click(within(newest).getByRole("button", { name: "Compare runs on cfg bbbb with the version before" }));
    expect(new URLSearchParams(location.search).get("change")).toBe(slug + ":bbbb5678");
  });

  it("shows only the rate while the newest setup has too few runs to compare", async () => {
    responses["definitions/few"] = definition("few");
    twoVersions("few", 5, { runs: 10 });
    render(<AgentDetailPage slug="few" />);
    const answer = await screen.findByText(/it has too few runs to compare yet \(10 so far\)\./);
    const row = screen.getByText("Newest").closest("tr")!;
    expect(within(row).getByRole("cell", { name: "50.0%" })).toBeTruthy();
    fireEvent.click(within(answer).getByRole("button", { name: "Compare runs" }));
    expect(new URLSearchParams(location.search).get("change")).toBe("few:bbbb5678");
  });

  it("uses a single cell for a version with no indexed run details", async () => {
    responses["definitions/gap"] = definition("gap");
    twoVersions("gap", 9);
    summarize.mockImplementation(({ configHash }) => summary(configHash === "aaaa1234" ? 0 : 40));
    render(<AgentDetailPage slug="gap" />);
    const missing = await screen.findByText("No run details for these dates");
    expect(missing.getAttribute("colspan")).toBe("4");
    expect(within(missing.closest("tr")!).getByText("cfg aaaa")).toBeTruthy();
    expect(screen.queryByText(/Since its newest setup/)).toBeNull();
  });

  it.each([
    { slug: "older", createdAt: dec(1), label: "Dec 10 or earlier" },
    { slug: "day-old", createdAt: dec(9), label: "Dec 10" },
  ])("qualifies a first run at the start of recording only for agents older than a day ($slug)", async ({ slug, createdAt, label }) => {
    responses["definitions/" + slug] = { ...definition(slug), createdAt };
    responses.versions = sqlPage([version(slug, "aaaa1234", dec(10, 9), dec(15))], new Date(dec(10)).toISOString());
    summarize.mockImplementation(() => summary(40));
    render(<AgentDetailPage slug={slug} />);
    const row = (await screen.findByText("cfg aaaa")).closest("tr")!;
    expect(within(row).getByRole("cell", { name: label })).toBeTruthy();
  });

  it("shows one analytics outage notice, keeps setup and sessions, and retries both versions and the calendar", async () => {
    responses["definitions/offline"] = definition("offline");
    responses["analytics/sql"] = offline();
    responses.agents = { agents: [session("ticket", { definition: "offline" })] };
    render(<AgentDetailPage slug="offline" />);
    const notice = await screen.findByText(/so versions and the runs calendar can't load/);
    await waitFor(() => expect(screen.queryByText("Runs a day, last 12 months")).toBeNull());
    expect(screen.getAllByText(/Run analytics isn't answering/)).toHaveLength(1);
    expect(screen.getByText(model)).toBeTruthy();
    expect(screen.getByRole("link", { name: "ticket" })).toBeTruthy();
    twoVersions("offline", 9);
    responses["analytics/sql"] = sqlPage([]);
    await userEvent.click(within(notice.closest("section")!).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("cfg bbbb")).toBeTruthy();
    expect(await screen.findByRole("group", { name: "offline's runs a day, last 12 months" })).toBeTruthy();
    expect(screen.queryByText(/Run analytics isn't answering/)).toBeNull();
  });

  it("marks each newer setup's first day on the calendar and leaves the original setup unmarked", async () => {
    responses["definitions/calendar"] = definition("calendar");
    responses.versions = sqlPage([
      version("calendar", "aaaa1234", dec(1, 9), dec(6)),
      version("calendar", "bbbb5678", dec(7, 9), dec(13)),
      version("calendar", "cccc9012", dec(14, 9), dec(16)),
    ]);
    summarize.mockImplementation(() => summary(40));
    render(<AgentDetailPage slug="calendar" />);
    expect(await screen.findByText("New setup")).toBeTruthy();
    const grid = within(screen.getByRole("group", { name: /calendar's runs a day/ }));
    const marked = grid.getAllByLabelText(/· new setup cfg/);
    expect(marked).toHaveLength(2);
    expect(marked[0].getAttribute("aria-label")).toMatch(/^Mon, Dec 7 .* · new setup cfg bbbb$/);
    expect(marked[1].getAttribute("aria-label")).toMatch(/^Mon, Dec 14 .* · new setup cfg cccc$/);
    for (const day of marked) expect(day.querySelector(".rotate-45")).toBeTruthy();
    expect(grid.getByLabelText(/^Tue, Dec 1 ·/).querySelector(".rotate-45")).toBeNull();
  });

  it("shows running, waiting and idle sessions with their last activity and links to all sessions for the agent", async () => {
    responses["definitions/help"] = definition("help");
    responses.agents = {
      total: 12, nextCursor: "next",
      agents: [
        session("live", { running: true, latestRun: { id: "run", status: "running", at: now - 30_000 } }),
        waiting("question", now - 2 * HOUR), failed("timeout", now - 3 * HOUR),
      ].map(row => ({ ...row, definition: "help", createdAt: dec(10), updatedAt: now })),
    };
    render(<AgentDetailPage slug="help" />);
    const all = await screen.findByRole("link", { name: "All 12 sessions" });
    expect(all.getAttribute("href")).toBe("/console/sessions?agent=help");
    expect(screen.getByRole("row", { name: /live Running .* Working 30 sec/ })).toBeTruthy();
    expect(screen.getByRole("row", { name: /question Waiting for an answer .* Paused 2 hr/ })).toBeTruthy();
    expect(screen.getByRole("row", { name: /timeout Idle .* 3 hr ago · Failed/ })).toBeTruthy();
  });

  it("shows only a live experiment whose session runs this agent", async () => {
    responses["definitions/chat"] = definition("chat");
    responses.experiments = { experiments: [
      { id: "one", agentId: "agt_1", agentKey: "other", lifecycle: "Live", candidatePercent: 50 },
      { id: "two", agentId: "agt_2", agentKey: "draft", lifecycle: "Draft", candidatePercent: 10 },
      { id: "three", agentId: "agt_3", agentKey: "welcome", lifecycle: "Live", candidatePercent: 25 },
    ] };
    responses["agents/agt_1"] = { definition: "billing" };
    responses["agents/agt_2"] = responses["agents/agt_3"] = { definition: "chat" };
    render(<AgentDetailPage slug="chat" />);
    const key = await screen.findByText("welcome");
    expect(key.parentElement?.textContent).toBe("Experiment in session welcome · 25% of that session's runs try a new setup");
    expect(screen.getByRole("link", { name: "See experiment" }).getAttribute("href")).toBe("/console/experiments?id=three");
    expect(screen.queryByText("other")).toBeNull();
    expect(screen.queryByText("draft")).toBeNull();
  });
});

describe("ActivityGrid", () => {
  const today = { date: "2026-12-17", runs: 3, failed: 0 };

  it("shows 53 Monday-first weeks ending today, partway through the last week", () => {
    render(<ActivityGrid span="year" label="Runs" days={[today]} />);
    const days = screen.getAllByRole("button", { hidden: true });
    expect(days).toHaveLength(52 * 7 + 4);
    expect(days[0].getAttribute("aria-label")).toBe("Mon, Dec 15, 2025 · no runs");
    const mondays = days.filter((_, index) => index % 7 === 0);
    expect(mondays).toHaveLength(53);
    expect(mondays.every(day => day.getAttribute("aria-label")?.startsWith("Mon,"))).toBe(true);
    fireEvent.mouseEnter(days.at(-1)!);
    expect(screen.getByRole("tooltip").textContent).toBe("Today · 3 runs");
  });

  function gridEdges() {
    render(<ActivityGrid span="year" label="Runs" days={[{ ...today, failed: 1 }]} marks={{ [today.date]: "new setup cfg bbbb" }} />);
    const frame = screen.getByRole("group", { name: "Runs" });
    const days = within(frame).getAllByRole("button", { hidden: true });
    const left = days[0], right = days.at(-1)!;
    // jsdom has no layout. Place the cells near the ends of an 800px frame offset from the viewport.
    vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(200, 0, 800, 200));
    vi.spyOn(left, "getBoundingClientRect").mockReturnValue(new DOMRect(240, 50, 12, 12));
    vi.spyOn(right, "getBoundingClientRect").mockReturnValue(new DOMRect(988, 50, 12, 12));
    return { frame, left, right };
  }

  it("adds the setup to the tooltip and anchors it inward at either edge of the grid", () => {
    const { left, right } = gridEdges();
    fireEvent.mouseEnter(left);
    expect(screen.getByRole("tooltip").classList).toContain("-translate-x-3");
    fireEvent.mouseEnter(right);
    const tip = screen.getByRole("tooltip");
    expect(tip.textContent).toBe("Today · 3 runs · 1 failed · new setup cfg bbbb");
    expect(tip.className).toMatch(/-translate-x-(full|\[calc\(100%)/);
  });

  // activity-grid.tsx:104 leaves 12px past the center of a 12px cell, spilling 6px outside the grid.
  it.fails("keeps the whole tooltip inside the frame over the rightmost day", () => {
    const { frame, right } = gridEdges();
    fireEvent.mouseEnter(right);
    const tip = screen.getByRole("tooltip");
    // Translating left by the tooltip width minus N pixels puts its right edge N pixels past the anchor.
    const overhang = tip.className.match(/-translate-x-\[calc\(100%-(\d+)px\)\]/)?.[1] ?? 0;
    expect(parseFloat(tip.style.left) + Number(overhang)).toBeLessThanOrEqual(frame.getBoundingClientRect().width);
  });

  it("distinguishes unrecorded days from empty days and only opens days with runs", () => {
    const onPickDay = vi.fn();
    render(<ActivityGrid span="year" label="Runs" days={[today]} recordedSince={dec(16, 9)} onPickDay={onPickDay} />);
    const [before, empty, busy] = screen.getAllByRole("button", { hidden: true }).slice(-3);
    fireEvent.mouseEnter(before);
    expect(screen.getByRole("tooltip").textContent).toBe("Tue, Dec 15 · not recorded");
    expect(empty.getAttribute("aria-label")).toBe("Wed, Dec 16 · no runs");
    fireEvent.click(empty);
    expect(onPickDay).not.toHaveBeenCalled();
    fireEvent.click(busy);
    expect(onPickDay).toHaveBeenCalledWith("2026-12-17");
  });

  it("moves focus by one day vertically and one week horizontally in the year", async () => {
    const user = userEvent.setup();
    render(<ActivityGrid span="year" label="Runs" days={[today]} />);
    const focused = () => document.activeElement?.getAttribute("aria-label");
    await user.tab();
    expect(focused()).toBe("Today · 3 runs");
    await user.keyboard("{ArrowUp}");
    expect(focused()).toBe("Wed, Dec 16 · no runs");
    await user.keyboard("{ArrowLeft}");
    expect(focused()).toBe("Wed, Dec 9 · no runs");
    await user.keyboard("{ArrowDown}");
    expect(focused()).toBe("Thu, Dec 10 · no runs");
    await user.keyboard("{ArrowRight}");
    expect(focused()).toBe("Today · 3 runs");
  });

  const series = (...counts: number[]) => counts.map((runs, i) => ({ date: "2026-12-" + (10 + i), runs, failed: 0 }));

  it("uses one shade for a steady job even when daily counts vary", () => {
    const days = series(10, 11, 10, 12, 11, 10, 12, 11);
    expect(activityShape(days).steady).toBe(true);
    render(<ActivityGrid span="year" label="Runs" days={days} />);
    const cells = screen.getAllByRole("button", { hidden: true }).slice(-days.length);
    expect(cells[0].style.background).toBeTruthy();
    expect(new Set(cells.map(cell => cell.style.background)).size).toBe(1);
  });

  it("finds only a steady job's few missed days between runs", () => {
    const days = series(0, 10, 0, 11, 12, 0, 10, 0);
    expect(missedDays(days)).toEqual(["2026-12-12", "2026-12-15"]);
    expect(missedDays(days, dec(13))).toEqual(["2026-12-15"]);
    expect(missedDays(series(10, 0, 0, 0, 0, 10))).toEqual([]);
    expect(missedDays(series(1, 0, 100))).toEqual([]);
  });

  it("starts the six-month calendar on the Sunday of the first week and marks failed days", () => {
    const days = [{ date: "2026-12-09", runs: 4, failed: 1 }, today];
    render(<ActivityGrid span="6-months" label="Runs" days={days} />);
    const buttons = screen.getAllByRole("button");
    const slots = Array.from(buttons[0].parentElement!.children);
    expect(slots[3]).toBe(buttons[0]);
    expect(buttons[0].getAttribute("aria-label")).toBe("Wed, Dec 9 · 4 runs · 1 failed");
    expect(buttons[0].classList).toContain("bg-destructive");
    expect(slots[7].getAttribute("aria-label")).toBe("Sun, Dec 13 · no runs");
    expect(buttons.at(-1)!.classList).not.toContain("bg-destructive");
  });
});

describe("ChangeDrawer", () => {
  function openChange(slug: string, hash: string) {
    history.replaceState({}, "", `/console/agents/${slug}?change=${slug}:${hash}`);
    render(<DrawerHost />);
  }

  // The drawer uses half-open spans. Both v2 queries must include the same final millisecond.
  function expectSide(definitionSlug: string, configHash: string, since: number, until: number) {
    const bounds = { definitionSlug, configHash, since: String(since), until: String(until - 1) };
    expect(summarize).toHaveBeenCalledWith(expect.objectContaining({ ...bounds, groupBy: "model" }));
    expect(summarize).toHaveBeenCalledWith(expect.objectContaining({ ...bounds, groupBy: "errorCode", status: "failed" }));
  }

  it("compares four whole days before with the change day through noon today, dividing by 3.5 days", async () => {
    twoVersions("inbox", 16);
    openChange("inbox", "bbbb5678");
    const dialog = within(await screen.findByRole("dialog", { name: "inbox: cfg aaaa → cfg bbbb" }));
    expect(dialog.getByText("Dec 10–13 against Dec 14 to now")).toBeTruthy();
    const verdict = await dialog.findByText("The failure rate went up from 15.0% to 40.0% (1.5 → 4.6 failed runs a day).");
    expectSide("inbox", "aaaa1234", dec(10), dec(14));
    expectSide("inbox", "bbbb5678", dec(14), now);
    const table = dialog.getByRole("table");
    expect(verdict.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const [, before, after] = within(table).getAllByRole("row");
    const daily = (row: HTMLElement) => within(row).getAllByRole("cell").slice(2, 4).map(cell => cell.textContent);
    expect(daily(before)).toEqual(["10", "1.5"]);
    expect(daily(after)).toEqual(["11", "4.6"]);
  });

  it("keeps equal whole days for a past setup that stopped running yesterday", async () => {
    responses.versions = sqlPage([
      version("past", "aaaa1234", dec(1), dec(13, 15)),
      version("past", "bbbb5678", dec(14, 10), dec(16, 15)),
      version("past", "cccc9012", dec(17, 8), dec(17, 11)),
    ]);
    summarize.mockImplementation(({ configHash }) => summary(40, { failed: configHash === "bbbb5678" ? 0 : 6 }));
    openChange("past", "bbbb5678");
    expect(await screen.findByText("Dec 11–13 against Dec 14–16 · 3 days each")).toBeTruthy();
    expect(await screen.findByText("The failure rate went down from 15.0% to 0.0% (2 → 0 failed runs a day).")).toBeTruthy();
    expectSide("past", "aaaa1234", dec(11), dec(14));
    expectSide("past", "bbbb5678", dec(14), dec(17));
  });

  // change.tsx:56 stops at the last run's day, dropping today's elapsed hours for a quiet agent.
  it.fails("includes today in the newest setup's span even when its last run was yesterday", async () => {
    twoVersions("quiet", 16, { lastAt: dec(16, 15) });
    openChange("quiet", "bbbb5678");
    await screen.findByText(/The failure rate went up/);
    expectSide("quiet", "bbbb5678", dec(14), now);
  });

  it("compares the same hours yesterday for a setup first run today and reports raw counts", async () => {
    twoVersions("orders", 9, { firstAt: dec(17, 10) });
    openChange("orders", "bbbb5678");
    expect(await screen.findByText("Today so far against the same hours yesterday")).toBeTruthy();
    expect(await screen.findByText("The failure rate held steady: 15.0% before, 22.5% after (6 → 9 failed runs).")).toBeTruthy();
    expectSide("orders", "aaaa1234", dec(16), dec(16, 12));
    expectSide("orders", "bbbb5678", dec(17), now);
    expect(screen.getByRole("columnheader", { name: "Runs" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Failed" })).toBeTruthy();
  });

  // change.tsx:51 subtracts 24 hours across a 23-hour Sunday, including Saturday's final hour.
  it.fails("uses yesterday's local midnight after a daylight saving change", async () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const march = (day: number, hour = 0) => +new Date(2026, 2, day, hour);
    vi.setSystemTime(march(9, 12));
    responses.versions = sqlPage([
      version("spring", "aaaa1234", march(1), march(8, 10)),
      version("spring", "bbbb5678", march(9, 8), march(9, 11)),
    ]);
    summarize.mockImplementation(() => summary(40));
    openChange("spring", "bbbb5678");
    await screen.findByText(/The failure rate held steady/);
    expectSide("spring", "aaaa1234", march(8), march(8, 12));
  });

  it("lists errors by increase, includes codes unique to either side, and links the count to failed runs", async () => {
    twoVersions("errors", 18);
    summarize.mockImplementation(({ configHash, groupBy }) => {
      const before = configHash === "aaaa1234";
      const failed = before ? 14 : 18;
      const groups = before
        ? [{ key: "timeout", runs: 10 }, { key: "quota", runs: 4 }]
        : [{ key: "timeout", runs: 12 }, { key: "bad_input", runs: 6 }];
      return groupBy === "errorCode" ? summary(failed, { failed, groups }) : summary(40, { failed });
    });
    openChange("errors", "bbbb5678");
    const section = (await screen.findByRole("heading", { name: "Failed runs by error" })).closest("section")!;
    const rows = within(section).getAllByRole("row").slice(1);
    expect(rows.map(row => within(row).getAllByRole("cell").map(cell => cell.textContent))).toEqual([
      ["bad_input", "0", "6"],
      ["timeout", "10", "12"],
      ["quota", "4", "0"],
    ]);
    const note = screen.getByText(/camelRun keeps each version's runs but not its settings/);
    expect(section.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(within(rows[0]).getByRole("button", { name: "6" }));
    const runs = new URLSearchParams(location.search).get("runs");
    expect(Object.fromEntries(new URLSearchParams(runs!))).toEqual({
      agent: "errors", configHash: "bbbb5678", status: "failed", errorCode: "bad_input",
      since: String(dec(14)), until: String(now),
    });
  });

  it("shows the earliest version's own last seven days with the year and no comparison", async () => {
    const previousYear = (day: number, hour = 0) => +new Date(2025, 11, day, hour);
    responses.versions = sqlPage([
      version("first", "aaaa1234", previousYear(1), previousYear(13, 15)),
      version("first", "bbbb5678", dec(14), dec(16)),
    ]);
    summarize.mockImplementation(() => summary(40));
    openChange("first", "aaaa1234");
    expect(await screen.findByText("Dec 7–13, 2025 · the earliest version recorded")).toBeTruthy();
    await screen.findByText("4.0s");
    expectSide("first", "aaaa1234", previousYear(7), previousYear(13, 15) + 1);
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/The failure rate|Failed runs by error|Runs before and after/)).toBeNull();
  });

  it("explains when the hash has no runs", async () => {
    twoVersions("missing", 9);
    openChange("missing", "deadbeef");
    expect(await screen.findByText("missing has no runs on this version.")).toBeTruthy();
    expect(summarize).not.toHaveBeenCalled();
  });

  it("explains why versions can't be compared when SQL is unavailable", async () => {
    responses["analytics/sql"] = offline();
    openChange("unavailable", "bbbb5678");
    expect(await screen.findByText(/Run analytics isn't answering right now, so versions can't be compared/)).toBeTruthy();
  });
});
