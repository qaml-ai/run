import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
const sqlPage = (rows: object[]) => ({ scope: { tables: ["runs"] }, coverage: { dataStartAt: null }, rows });

// The v2 run index includes both endpoints.
function summary(runs: number, { failed = 0, sessions = runs ? 1 : 0, costUsd = 0, truncated = false } = {}) {
  const window = { since: dec(11), until: now - 1 };
  return json({
    scope: { filters: {} }, window, scannedWindow: window, truncated,
    counts: { groupsTotal: sessions, groupsReturned: runs ? 1 : 0 }, groups: runs ? [{ key: "first" }] : [],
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
  vi.unstubAllGlobals();
  summarize.mockReset();
  localStorage.clear();
  history.replaceState(null, "", "/console/");
});

describe("AgentsListPage", () => {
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
    expect(within(second).getByRole("link").textContent).toBe("billing");
    const [, modelCell, sessions, runs, failures, reply, perSession, spend] = within(first).getAllByRole("cell");
    expect([modelCell, sessions, runs, reply, perSession, spend].map(cell => cell.textContent))
      .toEqual(["gpt-5-mini", "4", "40", "4.0s", "$2.25", "$9.00"]);
    expect(within(failures).getByText("5")).toBeTruthy();
    expect(within(failures).getByText("12.5% of runs")).toBeTruthy();
    expect(screen.queryByText(/20,000 runs/)).toBeNull();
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
    expect(await screen.findByText(/Figures for a busy week cover the newest 20,000 runs\./)).toBeTruthy();
  });

  it("puts the only New agent button in the empty state", async () => {
    render(<AgentsListPage />);
    const empty = await screen.findByText("No agents yet");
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

// SQL returns the oldest setup first. Use distinct slugs because the client caches versions per agent.
function twoVersions(slug: string, failures: number) {
  const version = (hash: string, first: number, last: number) => ({
    definition_slug: slug, config_hash: hash, runs: 40,
    first_at: new Date(dec(first, 10)).toISOString(), last_at: new Date(dec(last, 15)).toISOString(),
  });
  responses.versions = sqlPage([version("aaaa1234", 1, 13), version("bbbb5678", 14, 16)]);
  summarize.mockImplementation(({ configHash }) => summary(40, { failed: configHash === "bbbb5678" ? failures : 6 }));
}

describe("AgentDetailPage", () => {
  it("names the missing agent on a 404", async () => {
    responses["definitions/gone"] = new Response(null, { status: 404 });
    render(<AgentDetailPage slug="gone" />);
    expect(await screen.findByText("There's no agent called gone")).toBeTruthy();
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
    expect(await screen.findByText("2 tools · 3 built-ins")).toBeTruthy();
    expect(screen.getByText(model)).toBeTruthy();
    expect(screen.getByText("“Help customers.”")).toBeTruthy();
    expect(screen.queryByText(/Escalate/)).toBeNull();
  });

  it.each([
    { slug: "up", failures: 9, rate: "22.5% · up from 15.0%" },
    { slug: "down", failures: 2, rate: "5.0% · down from 15.0%" },
    { slug: "steady", failures: 6, rate: "15.0% · same as 15.0%" },
  ])("lists newest first and compares its failure rate with the previous setup ($slug)", async ({ slug, failures, rate }) => {
    responses["definitions/" + slug] = definition(slug);
    twoVersions(slug, failures);
    render(<AgentDetailPage slug={slug} />);
    const table = (await screen.findByText("Failure rate")).closest("table")!;
    const [, newest, oldest] = within(table).getAllByRole("row");
    expect(within(newest).getByText("Newest")).toBeTruthy();
    expect(await within(newest).findByRole("cell", { name: rate })).toBeTruthy();
    expect(within(oldest).getByText("cfg aaaa")).toBeTruthy();
    expect(within(oldest).queryByRole("button")).toBeNull();
    expect(within(oldest).queryByRole("link")).toBeNull();
    fireEvent.click(oldest);
    expect(new URLSearchParams(location.search).has("change")).toBe(false);
    fireEvent.click(within(newest).getByRole("button", { name: "cfg bbbb" }));
    expect(new URLSearchParams(location.search).get("change")).toBe(slug + ":bbbb5678");
  });

  it("explains the analytics outage in Versions and the calendar while setup and sessions stay visible", async () => {
    responses["definitions/offline"] = definition("offline");
    responses["analytics/sql"] = offline();
    responses.agents = { agents: [session("ticket", { definition: "offline" })] };
    render(<AgentDetailPage slug="offline" />);
    expect(await screen.findByText(/Run analytics isn't answering right now, so versions can't be listed/)).toBeTruthy();
    expect(await screen.findByText("Run analytics isn't answering right now, so this calendar can't be drawn.")).toBeTruthy();
    expect(screen.getByText(model)).toBeTruthy();
    expect(screen.getByRole("link", { name: "ticket" })).toBeTruthy();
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
    await screen.findByText("welcome");
    expect(screen.getByText(/25% of its runs try a new setup/)).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "See experiment" })).toHaveLength(1);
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

  it.each([
    { slug: "inbox", failures: 9, verdict: "Failed runs went from 2 to 3 a day." },
    { slug: "orders", failures: 7, verdict: "Failed runs stayed about the same, 2 a day before and 2.3 after." },
  ])("compares equal spans on either side of the change for $slug", async ({ slug, failures, verdict }) => {
    twoVersions(slug, failures);
    openChange(slug, "bbbb5678");
    const dialog = within(await screen.findByRole("dialog", { name: slug + ": cfg aaaa → cfg bbbb" }));
    expect(dialog.getByText("Dec 11–13 against Dec 14–16 · 3 days each")).toBeTruthy();
    expect(await dialog.findByText(verdict)).toBeTruthy();
    expect(summarize).toHaveBeenCalledWith(expect.objectContaining({
      definitionSlug: slug, configHash: "aaaa1234", since: String(dec(11)), until: String(dec(14) - 1),
    }));
    expect(summarize).toHaveBeenCalledWith(expect.objectContaining({
      definitionSlug: slug, configHash: "bbbb5678", since: String(dec(14)), until: String(dec(17) - 1),
    }));
  });

  it("labels the oldest setup as the earliest recorded version with no comparison", async () => {
    twoVersions("first", 9);
    openChange("first", "aaaa1234");
    expect(await screen.findByText(/the earliest version recorded/)).toBeTruthy();
    await screen.findByText("4.0s");
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Failed runs/)).toBeNull();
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
