import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { agentItem, SidebarSearch } from "@/components/command-search";
import { DrawerHost } from "@/components/obs/drawer-host";
import { TooltipProvider } from "@/components/ui/tooltip";
import { rangeWindow, type HomeState } from "@/lib/home-state";
import { WhereItWent } from "@/pages/home/spend/where-it-went";
import { AgentsTable } from "@/pages/home/usage/agents-table";
import { waitForDrawerFocus } from "./drawer-fixtures";

afterAll(waitForDrawerFocus);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/console/");
});

it.each(["Quick find", "link"])("resolves a run owned by B while viewing A via %s", async entry => {
  const run = entry === "link" ? "run_remote1" : "run_remote2";
  const paths: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = new URL(url, location.origin).pathname;
    paths.push(path);
    if (path === "/console/v3/agents") return Response.json({ agents: [] });
    if (path === "/console/v3/sessions") return Response.json({ sessions: [] });
    if (path === "/console/v2/models") return Response.json([]);
    if (path === "/console/v3/me") return Response.json({ name: "Test" });
    if (path === "/console/v3/runs/" + run) return Response.json({
      id: run, sessionId: "agt_B", status: "running", startedAt: Date.now() - 1000,
      inputs: [], toolCalls: [], usage: { inputTokens: 1, outputTokens: 2, costUsd: 0 },
    });
    if (path === "/console/v3/sessions/agt_B") return Response.json({ agent: "support" });
    if (path === "/console/v3/sessions/agt_B/history") return Response.json({
      messages: [{ seq: 1, runId: run, role: "user", content: { text: "A question from B" }, createdAt: Date.now() }],
    });
    return Response.json({ error: { message: "Not found" } }, { status: 404 });
  }));
  history.replaceState(null, "", "/console/sessions/agt_A" + (entry === "link" ? "?run=" + run : ""));
  render(<><SidebarSearch /><DrawerHost /></>);
  if (entry === "Quick find") {
    const user = userEvent.setup();
    await user.keyboard("{Meta>}k{/Meta}");
    const dialog = within(await screen.findByRole("dialog", { name: "Quick find" }));
    await user.click(dialog.getByRole("combobox"));
    await user.paste(run);
    await user.keyboard("{Enter}");
  }
  const link = await screen.findByRole("link", { name: "Open session" });
  expect(link.getAttribute("href")).toBe("/console/sessions/agt_B#" + run);
  expect(paths).toContain("/console/v3/runs/" + run);
  expect(paths).toContain("/console/v3/sessions/agt_B/history");
  expect(paths.some(path => path.includes("/agt_A/") || path.includes("analytics/sql"))).toBe(false);
});

it("links session-like slugs to the agent from Quick find, Usage and Spend", () => {
  const slug = "agt_support";
  const expected = "agents/agt_support?definition=1";
  expect(agentItem({ slug, config: {}, createdAt: 1, updatedAt: 1 }).to).toBe(expected);
  const row = { agent: slug, runs: 2, previousRuns: 1, people: 1, failedRuns: 0, spend: 2, p50Ms: 100, p95Ms: 200 };
  const state = { range: "7d", window: rangeWindow("7d", Date.now()) } as HomeState;
  render(<TooltipProvider>
    <AgentsTable data={{ rows: [row], total: row }} column="Change" comparable />
    <WhereItWent state={state} setBy={vi.fn()} shown={1} comparable data={{
      by: "agent", total: { spend: 2, previous: 1 },
      rows: [{ key: slug, name: slug, kind: "agent", runs: 2, spend: 2, previous: 1 }],
    }} />
  </TooltipProvider>);
  expect(screen.getAllByRole("link", { name: slug }).map(link => link.getAttribute("href")))
    .toEqual(["/console/" + expected, "/console/" + expected]);
});
