import "./use-old-console";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileTopBar } from "@/components/app-sidebar";
import { MainNav } from "@/components/console-nav";
import { utcDay } from "@/lib/usage";
import { AgentsPage } from "@/pages/agents";
import { DefinitionsPage } from "@/pages/definitions";
import { OverviewPage } from "@/pages/overview";
import { agent, failed, HOUR, json, now, stubAccount, waiting } from "./agent-fixtures";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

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

  it("counts and filters to a waiting agent past the first 200 without loading its preview early", async () => {
    const old = waiting("old-approval", now - 30 * HOUR);
    const calls = stubAccount([...fleet(450), old], { failures: { runs: 0, agents: 0 } });
    render(<AgentsPage />);

    expect(await screen.findByText("451 agents")).toBeTruthy();
    const filter = within(screen.getByRole("group", { name: "Show" }));
    const waitingFilter = filter.getByRole("button", { name: /^Waiting\s*1$/ });
    expect(screen.queryByText("old-approval")).toBeNull();
    // The head, then three pages of 200: never a request per agent beyond the 30 shown rows' previews.
    expect(calls.filter(path => path.startsWith("/console/v2/agents?")).length).toBe(3);
    // Thirty rows at a time.
    expect(screen.getAllByRole("row").length).toBe(31);
    fireEvent.click(screen.getByRole("button", { name: "Show 30 more" }));
    expect(screen.getAllByRole("row").length).toBe(61);
    expect(screen.getByRole("button", { name: "Show 30 more" })).toBeTruthy();
    expect(calls).not.toContain("/console/v2/agents/agt_old-approval/inputs");
    fireEvent.click(waitingFilter);
    expect(await screen.findByRole("row", { name: /old-approval/ })).toBeTruthy();
    expect(calls).toContain("/console/v2/agents/agt_old-approval/inputs");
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

  it("says Waiting covers only the agents loaded on a partial list", async () => {
    history.replaceState(null, "", "/console/agents?show=waiting");
    stubAccount([...fleet(2_300), waiting("old-approval", now - 30 * 60_000 - 300 * 30_000)]);
    render(<AgentsPage />);
    expect(await screen.findByText(
      "Under each status: who's expected to reply. After 14 days with no reply, an agent goes on without one. Among your 2,000 most recently active agents.",
    )).toBeTruthy();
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
  it("keeps the failed and the waiting agent in Agents, each with its status, and links to failures only from the figure", async () => {
    // Nothing spent: the failed run stopped before its first model call. The figures still show, to say it failed.
    stubAccount([
      agent("support-triage"),
      waiting("pr-reviewer", now - 2 * HOUR),
      failed("data-janitor", now - 5 * HOUR),
    ], { failures: { runs: 1, agents: 1 } });
    render(<OverviewPage />);

    const panel = within((await screen.findByRole("heading", { name: "Agents" })).closest<HTMLElement>("[data-slot=table-frame]")!);
    const broken = await panel.findByRole("row", { name: /data-janitor/ });
    expect(within(broken).getByText("Failed").closest("[data-slot=status-badge]")).toBeTruthy();
    expect(broken.textContent).toContain("Model error · 5h ago");
    expect(within(panel.getByRole("row", { name: /pr-reviewer/ })).getByText("Waiting").classList.contains("text-muted-foreground")).toBe(true);
    expect((await screen.findAllByRole("link", { name: /Show them|All failed|Open run/ })).map(link => link.textContent)).toEqual(["Show them"]);
    expect(screen.queryByText("Nothing has run yet")).toBeNull();
    expect(screen.getByRole("link", { name: "pr-reviewer" }).getAttribute("href")).toBe("/console/agents/agt_pr-reviewer");
  });

  it("omits the waiting link for a running agent and shows its plan limit", async () => {
    // The plan limit lives in the usage figures, which disappear on a quiet account.
    stubAccount([agent("support-triage", { running: true })], {
      extra: path => path.startsWith("/console/v2/usage?") ? json({ days: [
        { day: utcDay(now), model: "openai/gpt-5-mini", kind: "turn", cost: 1, platformCost: 1, responses: 1, input: 10, output: 5 },
      ] }) : undefined,
    });
    render(<OverviewPage billing={{ busyAgents: { active: 1, limit: 10 } } as never} />);

    expect(await screen.findByRole("link", { name: "support-triage" })).toBeTruthy();
    expect(screen.getByText("Your plan runs up to 10 at once")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /waiting for a reply/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "About running at once" })).toBeNull();
  });
});

describe("the sidebar's Agents item (O02)", () => {
  it.each([
    [0, ""],
    [1, "1 agent's latest run failed"],
    [3, "3 agents' latest run failed"],
  ] as const)("announces %i latest failures in the sidebar and the mobile menu", (count, label) => {
    render(<><MainNav current="" needsYou={count} /><MobileTopBar needsYou={count} onOpenNav={vi.fn()} /></>);
    expect(screen.getByRole("link", { name: label ? `Agents ${label}` : "Agents" })).toBeTruthy();
    expect(screen.getByRole("button", { name: label ? `Open navigation (${label})` : "Open navigation" })).toBeTruthy();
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
