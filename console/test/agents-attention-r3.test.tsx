import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MainNav } from "@/components/console-nav";
import type { AgentSummary, Channel } from "@/lib/api";
import { AgentsPage } from "@/pages/agents";
import { DefinitionsPage } from "@/pages/definitions";
import { OverviewPage } from "@/pages/overview";

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const now = Date.now();
const HOUR = 3_600_000;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

function agent(key: string, extra: Partial<AgentSummary> = {}): AgentSummary {
  return {
    id: `agt_${key}`, key, model: "openai/gpt-5-mini", repoId: null, branch: "refs/heads/main", definition: null,
    running: false, createdAt: now - 48 * HOUR, updatedAt: now - HOUR,
    latestRun: { id: `run_${key}`, status: "completed", at: now - HOUR }, needsInput: false, failedRuns24h: 0, ...extra,
  };
}

const waiting = (key: string, at: number) => agent(key, { updatedAt: at, latestRun: { id: `run_${key}`, status: "input_required", at }, needsInput: true });
const failed = (key: string, at: number) => agent(key, {
  updatedAt: at, latestRun: { id: `run_${key}`, status: "failed", at, error: { code: "model_error" } }, failedRuns24h: 1,
});

const slack: Channel = {
  id: "ch_northwind.0a1b2c3d4e5f", kind: "slack", adapter: "slack", name: "support-slack", definition: "support-agent",
  outboundUrl: null, createdAt: now, webhookUrl: "https://run.example/hook",
};

/** A full account: the unpaged list holds the 200 most recent; the paged one walks every agent, newest first. */
function stubAccount(every: AgentSummary[], { failures = { runs: 0, agents: 0 }, extra }: {
  failures?: { runs: number; agents: number };
  extra?: (path: string) => Response | undefined;
} = {}) {
  const sorted = [...every].sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    calls.push(path);
    const handled = extra?.(path);
    if (handled) return handled;
    const url = new URL(path, "http://console.test");
    if (url.pathname === "/console/v2/agents") {
      if (!url.searchParams.has("limit")) return json({ agents: sorted.slice(0, 200), failures24h: failures });
      const prefix = url.searchParams.get("prefix") ?? "";
      const matching = sorted.filter(row => row.key.startsWith(prefix) || row.id.startsWith(prefix));
      const from = Number(url.searchParams.get("cursor") ?? 0);
      const limit = Number(url.searchParams.get("limit"));
      const page = matching.slice(from, from + limit).map(({ failedRuns24h: _, ...rest }) => rest);
      return json({ agents: page, total: matching.length, ...(from + limit < matching.length ? { nextCursor: String(from + limit) } : {}) });
    }
    if (url.pathname.endsWith("/history")) return json({ messages: [] });
    if (url.pathname === "/console/v2/channels") return json({ channels: [slack] });
    if (url.pathname === "/console/v2/definitions") return json({ definitions: [] });
    if (url.pathname === "/console/v2/usage") return json({ days: [] });
    return json({});
  }));
  return calls;
}

/** `count` agents active in the last few hours, newest first, so older ones fall past the first 200. */
const fleet = (count: number) => Array.from({ length: count }, (_, at) => agent(`fleet-${String(at + 1).padStart(4, "0")}`, {
  updatedAt: now - (at + 1) * 30_000, latestRun: { id: `run_f${at}`, status: "completed", at: now - (at + 1) * 30_000 },
}));

describe("Agents list (O03, O05, O20, O21)", () => {
  it("names a channel's agents by channel and conversation, leaves out its test agent, and shows when each last ran", async () => {
    stubAccount([
      agent("support-triage", { latestRun: { id: "run_1", status: "completed", at: now - 3 * HOUR } }),
      agent("ch_ch_northwind_0a1b2c3d4e5f_t_C05SUPPORT_1733112233_000100_1a2b3c4d5e"),
      agent("ch_ch_northwind_0a1b2c3d4e5f_console-test_9f8e7d6c5b"),
      agent("never-ran", { latestRun: null }),
    ]);
    render(<AgentsPage />);

    // Under All, the channel's quiet conversation folds into one row for the channel; the test agent isn't counted.
    const folded = await screen.findByRole("button", { name: "Show support-slack's 1 conversation" });
    expect(screen.queryByRole("row", { name: /C05SUPPORT/ })).toBeNull();
    expect(screen.queryByText(/console-test/)).toBeNull();
    expect(screen.getByText("3 agents")).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Last run" })).toBeTruthy();
    // In its column, and on the phone's line under the name.
    expect(within(screen.getByRole("row", { name: /support-triage/ })).getAllByText("3h ago")).toHaveLength(2);
    expect(within(screen.getByRole("row", { name: /never-ran/ })).getByText("No run reported yet")).toBeTruthy();

    // Opening the folded row searches for the channel, which lists its conversations by name.
    fireEvent.click(folded);
    expect(screen.getByRole<HTMLInputElement>("searchbox", { name: "Search agents" }).value).toBe("support-slack");
    const channelRow = await screen.findByRole("row", { name: /support-slack · C05SUPPORT_1733112233_000100/ });
    expect(within(channelRow).getByRole("link", { name: /support-slack/ }).getAttribute("href")).toBe("/console/agents/agt_ch_ch_northwind_0a1b2c3d4e5f_t_C05SUPPORT_1733112233_000100_1a2b3c4d5e");
  });

  it("says what an agent is, and that one per job and one per user or ticket are both right (O40)", async () => {
    stubAccount([agent("support-triage")]);
    render(<AgentsPage />);
    expect(await screen.findByText(
      "An agent is one ongoing conversation with its own memory and files. Make one per job, or one per user or ticket when each needs its own memory.",
    )).toBeTruthy();
  });

  it("loads every agent of a large account, so an agent past the first 200 still needs you", async () => {
    const old = waiting("old-approval", now - 30 * HOUR);
    const calls = stubAccount([...fleet(450), old], { failures: { runs: 0, agents: 0 } });
    render(<AgentsPage />);

    expect(await screen.findByText("451 agents")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("1 agent needs you");
    expect(screen.getByRole("row", { name: /old-approval/ })).toBeTruthy();
    // The head, then three pages of 200: never a request per agent beyond the 30 shown rows' previews.
    expect(calls.filter(path => path.startsWith("/console/v2/agents?")).length).toBe(3);
    // Thirty rows at a time.
    expect(screen.getAllByRole("row").length).toBe(31);
    fireEvent.click(screen.getByRole("button", { name: "Show 30 more" }));
    expect(screen.getAllByRole("row").length).toBe(61);
    expect(screen.getByRole("button", { name: "Show 30 more" })).toBeTruthy();
  });

  it("says when only the most recent agents are loaded, and searches the rest by the start of a name", async () => {
    const calls = stubAccount(fleet(2_300));
    render(<AgentsPage />);

    expect(await screen.findByText("Your 2,000 most recently active agents are loaded, of 2,300. Search finds any agent by the start of its name.")).toBeTruthy();
    expect(screen.getByText("2,000 of 2,300 agents")).toBeTruthy();

    fireEvent.change(screen.getByRole("searchbox", { name: "Search agents" }), { target: { value: "fleet-229" } });
    expect(await screen.findByRole("row", { name: /fleet-2295/ })).toBeTruthy();
    expect(calls).toContain("/console/v2/agents?limit=200&order=recent&prefix=fleet-229");
  });

  it("says Needs you covers only the agents loaded, when that's not all of them", async () => {
    stubAccount([...fleet(2_300), waiting("old-approval", now - 30 * 60_000 - 300 * 30_000)]);
    render(<AgentsPage />);
    const strip = await screen.findByText(/1 agent needs you/);
    expect(strip.textContent).toContain("That's among your 2,000 most recently active.");
  });

  it("counts an agent past the first 200 whose latest run failed today under Failed · 24h, and says when the account has more", async () => {
    history.replaceState(null, "", "/console/agents?show=failed");
    // Past the first 200, the list doesn't count failed runs: the latest run that failed today is what tells.
    stubAccount([...fleet(450), failed("old-failure", now - 5 * HOUR)], { failures: { runs: 3, agents: 2 } });
    render(<AgentsPage />);

    expect(await screen.findByRole("row", { name: /old-failure/ })).toBeTruthy();
    expect(screen.getByText(
      "2 agents had a failed run in the last 24 hours, and 1 is listed. The others have run fine since, and only your 200 most recently active agents say how many of their runs failed.",
    )).toBeTruthy();
  });

  it("gives a folded channel row the same cells as an agent's, so columns line up at every width", async () => {
    stubAccount([agent("support-triage"), agent("ch_ch_northwind_0a1b2c3d4e5f_t_C05SUPPORT_1733112233_000100_1a2b3c4d5e")]);
    render(<AgentsPage />);
    const folded = (await screen.findByRole("button", { name: "Show support-slack's 1 conversation" })).closest("tr")!;
    const agentRow = screen.getByRole("row", { name: /support-triage/ });
    expect(within(folded).getAllByRole("cell")).toHaveLength(within(agentRow).getAllByRole("cell").length);
    expect(within(folded).getByRole("link", { name: "support-agent" }).getAttribute("href")).toBe("/console/definitions?edit=support-agent");
  });
});

describe("Overview (O01, O67)", () => {
  it("opens with what needs you: answer the waiting agent, open the failed run", async () => {
    stubAccount([
      agent("support-triage"),
      waiting("pr-reviewer", now - 2 * HOUR),
      failed("data-janitor", now - 5 * HOUR),
    ], { failures: { runs: 1, agents: 1 } });
    render(<OverviewPage />);

    const panel = within((await screen.findByRole("heading", { name: "Needs you" })).closest("[data-slot=table-frame]") as HTMLElement);
    expect(panel.getByText("1 waiting for an answer, 1 whose latest run failed.")).toBeTruthy();
    const rows = panel.getAllByRole("row");
    expect(rows.map(row => row.textContent)).toEqual([
      expect.stringContaining("pr-reviewer"),
      expect.stringContaining("data-janitor"),
    ]);
    expect(within(rows[0]).getByRole("link", { name: "Answer" }).getAttribute("href")).toBe("/console/agents/agt_pr-reviewer");
    expect(within(rows[1]).getByText(/Model error/)).toBeTruthy();
    expect(within(rows[1]).getByRole("link", { name: "Open run" }).getAttribute("href")).toBe("/console/agents/agt_data-janitor/runs?run=run_data-janitor");
  });

  it("has no Needs you panel while nothing needs you, and Running now says its limit without an (i)", async () => {
    stubAccount([agent("support-triage", { running: true })]);
    render(<OverviewPage billing={{ busyAgents: { active: 1, limit: 10 } } as never} />);

    expect(await screen.findByText("Your plan runs up to 10 at once")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Needs you" })).toBeNull();
    expect(screen.queryByRole("button", { name: "About running at once" })).toBeNull();
  });
});

describe("the sidebar's Agents item (O02)", () => {
  it("counts the agents that need you, and says nothing while none do", () => {
    const { rerender } = render(<MainNav current="" needsYou={3} />);
    expect(screen.getByRole("link", { name: "Agents 3 need you" })).toBeTruthy();
    rerender(<MainNav current="" needsYou={0} />);
    expect(screen.getByRole("link", { name: "Agents" })).toBeTruthy();
  });
});

describe("Definitions › Used by (O03)", () => {
  it("counts agents past the first 200", async () => {
    const made = Array.from({ length: 3 }, (_, at) => agent(`old-support-${at}`, { definition: "support-agent", updatedAt: now - 40 * HOUR }));
    stubAccount([...fleet(300), ...made], {
      extra: path => path === "/console/v2/definitions"
        ? json({ definitions: [{ slug: "support-agent", config: { model: "openai/gpt-5" }, createdAt: now, updatedAt: now }] })
        : undefined,
    });
    render(<DefinitionsPage />);

    const row = await screen.findByRole("row", { name: /support-agent/ });
    expect(await within(row).findByRole("cell", { name: /^3 agents.*1 channel$/ })).toBeTruthy();
  });
});
