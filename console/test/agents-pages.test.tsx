import "./use-v2-client";
import { cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityGrid, activityShape, missedDays } from "@/components/obs/activity-grid";
import { DrawerHost } from "@/components/obs/drawer-host";
import { useChangeDetail } from "@/lib/config-changes";
import { AgentDetailPage } from "@/pages/agents-next/agent";
import { AgentsListPage } from "@/pages/agents-next/list";
import { agent as session, failed, HOUR, json, waiting } from "./agent-fixtures";
import { waitForDrawerFocus } from "./drawer-fixtures";

// Thursday, local time.
const dec = (day: number, hour = 0) => +new Date(2026, 11, day, hour);
const now = dec(17, 12);
const model = "openai/gpt-5-mini";
const definition = (slug: string) => ({ slug, config: { model }, createdAt: dec(1), updatedAt: dec(12) });
const offline = () => Response.json({ error: { code: "analytics_backend_unavailable" } }, { status: 503 });
const sqlPage = (rows: object[], dataStartAt: string | null = null) => ({ scope: { tables: ["runs"] }, coverage: { dataStartAt }, rows });

// The v2 run index includes both endpoints.
function summary(runs: number, {
  failed = 0, sessions = runs ? 1 : 0, costUsd = 0, p50 = 4000, truncated = false, groups = runs ? [{ key: "first", runs }] : [],
} = {}) {
  const window = { since: dec(11), until: now - 1 };
  return json({
    scope: { filters: {} }, window, scannedWindow: window, truncated,
    counts: { groupsTotal: Math.max(sessions, groups.length), groupsReturned: groups.length }, groups,
    totals: { runs, failed, failureRate: runs ? failed / runs : 0, durationMs: { p50 }, costUsd },
  });
}

const summarize = vi.fn<(query: Record<string, string>) => Response | Promise<Response>>();
const listRuns = vi.fn<(query: Record<string, string>) => Response>();
function failedRuns(...tools: string[][]) {
  listRuns.mockImplementation(() => json({
    scope: { filters: {} }, runs: tools.map((failedTools, i) => ({ runId: "run_" + i, status: "failed", failedTools })),
  }));
}

const writes: { method: string; path: string; search: string; body?: unknown }[] & { failWith?: () => Response } = [];
let responses: Record<string, unknown>;
beforeEach(() => {
  writes.length = 0;
  writes.failWith = undefined;
  vi.setSystemTime(now);
  responses = {
    definitions: { definitions: [] }, channels: { channels: [] }, agents: { agents: [] }, experiments: { experiments: [] },
    "analytics/sql": sqlPage([]),
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(url, location.origin);
    const path = pathname.replace("/console/v2/", "");
    const method = (init?.method ?? "GET").toUpperCase();
    // Warehouse reads are POSTs; any other non-GET is a write.
    if (method !== "GET" && path !== "analytics/sql") {
      writes.push({ method, path, search: searchParams.toString(), body: init.body ? JSON.parse(String(init.body)) : undefined });
      return writes.failWith ? writes.failWith() : json({});
    }
    if (path === "runs/summary") return summarize(Object.fromEntries(searchParams));
    if (path === "runs") return listRuns(Object.fromEntries(searchParams));
    if (path === "analytics/sql" && String(init.body).includes("config_hash") && responses.versions) {
      return json(await responses.versions);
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
  listRuns.mockReset();
  localStorage.clear();
  history.replaceState(null, "", "/console/");
});

describe("AgentsListPage", () => {
  const description = "Each agent's sessions, runs, failures and spend over the last 7 days.";

  it("keeps at most four summaries in flight for 500 agents", async () => {
    responses.definitions = { definitions: Array.from({ length: 500 }, (_, i) => definition("agent-" + i)) };
    let active = 0, peak = 0;
    const started = Promise.withResolvers<void>();
    summarize.mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      await started.promise;
      active--;
      return summary(0);
    });
    render(<AgentsListPage />);
    await waitFor(() => expect(active).toBe(4));
    started.resolve();
    // Each agent is read for this week and the week before, within the same four.
    await waitFor(() => expect(summarize).toHaveBeenCalledTimes(1000), { timeout: 15000 });
    expect(peak).toBe(4);
    expect(new Set(summarize.mock.calls.map(([q]) => q.definitionSlug)).size).toBe(500);
  }, 20000);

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

  it("keeps both the link and row click on the agent page for a slug that looks like a session id", async () => {
    responses.definitions = { definitions: [definition("agt_support")] };
    summarize.mockImplementation(() => summary(40));
    render(<AgentsListPage />);
    const link = await screen.findByRole("link", { name: "agt_support" });
    expect(link.getAttribute("href")).toBe("/console/agents/agt_support?definition=1");
    fireEvent.click(link.closest("tr")!);
    expect(location.pathname + location.search).toBe("/console/agents/agt_support?definition=1");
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
    agent: slug, config_hash: hash, runs,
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
    expect(await screen.findByRole("heading", { level: 1, name: "Agent not found" })).toBeTruthy();
    const slug = screen.getByText("gone", { selector: "code" });
    expect(slug.classList).toContain("font-mono");
    expect(slug.closest("p")?.textContent).toBe("There's no agent called gone");
  });

  it("shows the same two-row skeleton while loading the agent and then its versions", async () => {
    responses["definitions/loading"] = definition("loading");
    const pending = Promise.withResolvers<ReturnType<typeof sqlPage>>();
    responses.versions = pending.promise;
    render(<AgentDetailPage slug="loading" />);
    const skeletons = () => screen.getByText("Versions").closest("section")!.querySelectorAll('[data-slot="skeleton"]');
    function expectRows() {
      const cells = skeletons();
      expect(cells).toHaveLength(8);
      expect(new Set(Array.from(cells, cell => cell.parentElement)).size).toBe(2);
    }
    expectRows();
    await screen.findByText("gpt-5-mini");
    expectRows();
    pending.resolve(sqlPage([]));
    await screen.findByText(/No runs yet\. Each setup/);
    expect(skeletons()).toHaveLength(0);
  });

  it("links to filtered Home in the dates line and leaves only Copy as prompt in the header actions", async () => {
    responses["definitions/billing"] = definition("billing");
    render(<AgentDetailPage slug="billing" />);
    const header = within(screen.getByRole("banner"));
    const home = await header.findByRole("link", { name: "See on Home" });
    expect(home.getAttribute("href")).toBe("/console/overview?agent=billing");
    expect(home.closest("p")?.textContent).toBe("Created Dec 1 · edited Dec 12 · See on Home");
    expect(header.getAllByRole("button")).toEqual([
      header.getByRole("button", { name: "Copy as prompt" }), header.getByRole("button", { name: "Actions for billing" }),
    ]);
  });

  async function openMenu(slug: string) {
    responses["definitions/" + slug] = definition(slug);
    render(<AgentDetailPage slug={slug} />);
    await userEvent.click(await screen.findByRole("button", { name: "Actions for " + slug }));
    await screen.findByRole("menu");
  }

  it("deletes an agent after a confirmation that names it and says its sessions stay", async () => {
    await openMenu("billing");
    expect(screen.getAllByRole("menuitem").map(item => item.textContent)).toEqual([
      "Duplicate agentCopy this agent, with its saved secrets, under a new name.", "Delete agent",
    ]);
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete agent" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByRole("heading").textContent).toBe("Delete billing?");
    expect(dialog.textContent).toContain("Its sessions stay and keep their setup");
    // No channel uses it, so the dialog doesn't mention channels at all.
    expect(dialog.textContent).not.toContain("hannel");
    expect(writes).toEqual([]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete agent" }));
    await waitFor(() => expect(location.pathname).toBe("/console/agents"));
    expect(writes).toEqual([{ method: "DELETE", path: "definitions/billing", search: "", body: undefined }]);
  });

  const channel = (name: string, definition: string) => ({ name, definition });
  const openDelete = async () => {
    await openMenu("billing");
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete agent" }));
    return screen.findByRole("alertdialog");
  };

  it("names the channels that answer with the agent, up to three", async () => {
    responses.channels = { channels: [channel("Support email", "billing"), channel("Web chat", "billing"), channel("Other", "sales")] };
    const dialog = await openDelete();
    await within(dialog).findByText(/2 channels use it: Support email and Web chat\. They'll reply with the default model, no instructions and no tools\./);
  });

  it("says 'and N more' past three channels and uses the singular for one", async () => {
    responses.channels = { channels: ["a", "b", "c", "d", "e"].map(name => channel("Channel " + name, "billing")) };
    let dialog = await openDelete();
    await within(dialog).findByText(/5 channels use it: Channel a, Channel b, Channel c and 2 more\./);
    cleanup();
    responses.channels = { channels: [channel("Web chat", "billing")] };
    dialog = await openDelete();
    await within(dialog).findByText(/1 channel uses it: Web chat\. It'll reply/);
  });

  it("keeps the general channel sentence when the channels can't be read", async () => {
    responses.channels = new Response(null, { status: 500 });
    const dialog = await openDelete();
    await within(dialog).findByText(/Channels that use it reply with the default model, no instructions and no tools\./);
  });

  it("deletes nothing when the confirmation is cancelled", async () => {
    await openMenu("billing");
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete agent" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(writes).toEqual([]);
    expect(location.pathname).not.toBe("/console/agents");
  });

  it("keeps the confirmation open with the reason when the delete fails", async () => {
    await openMenu("billing");
    writes.failWith = () => Response.json({ error: { code: "boom", message: "Try again later" } }, { status: 500 });
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete agent" }));
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete agent" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("Couldn't delete it: ");
    expect(location.pathname).not.toBe("/console/agents");
    expect(within(dialog).getByRole("button", { name: "Delete agent" }).hasAttribute("disabled")).toBe(false);
  });

  it("treats an agent that is already gone as deleted", async () => {
    await openMenu("billing");
    writes.failWith = () => new Response(null, { status: 404 });
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete agent" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete agent" }));
    await waitFor(() => expect(location.pathname).toBe("/console/agents"));
  });

  it("duplicates an agent with its saved secrets and lands on the copy's page", async () => {
    responses["definitions/billing-copy"] = new Response(null, { status: 404 });
    await openMenu("billing");
    await userEvent.click(screen.getByRole("menuitem", { name: /^Duplicate agent/ }));
    const name = await screen.findByDisplayValue("billing-copy");
    expect(name).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /^(Save|Create|Duplicate)/ }));
    await waitFor(() => expect(location.pathname).toBe("/console/agents/billing-copy"));
    expect(writes).toEqual([expect.objectContaining({ method: "PUT", path: "definitions/billing-copy", search: "secretsFrom=billing" })]);
  });

  it("counts tools including MCP servers separately from built-ins and quotes the first instruction", async () => {
    responses["definitions/support"] = {
      ...definition("support"),
      config: {
        model, instructions: "\n  Help customers.  \nEscalate urgent cases.",
        sandbox: { instanceType: { vcpu: 8, memoryMib: 24576, diskMb: 40000 } },
        tools: [{ name: "lookup" }], mcpServers: [{ name: "tickets", url: "https://example.org/mcp" }],
        builtins: ["files", "history", "web_search"],
      },
    };
    render(<AgentDetailPage slug="support" />);
    expect(await screen.findByText("2 tools + 3 built-in")).toBeTruthy();
    const tools = within(screen.getByText("Your tools").parentElement!);
    expect(tools.getByText("lookup")).toBeTruthy();
    expect(tools.getByText("tickets")).toBeTruthy();
    expect(tools.getByText("MCP")).toBeTruthy();
    const builtins = within(screen.getByText("Built-in tools").parentElement!);
    for (const name of ["files", "history", "web_search"]) expect(builtins.getByText(name)).toBeTruthy();
    expect(screen.getByText("gpt-5-mini", { selector: "code" })).toBeTruthy();
    expect(screen.queryByText(model)).toBeNull();
    expect(screen.getByText("“Help customers.”")).toBeTruthy();
    expect(screen.getByText(/8 vCPU · 24576 MiB · 40000 MB · \$0\.0002228 per second/)).toBeTruthy();
    expect(screen.queryByText(/Escalate/)).toBeNull();
  });

  it.each([
    { slug: "up", failures: 16, rate: "40.0% · up from 15.0%", answer: "the failure rate went up from 15.0% to 40.0%" },
    { slug: "down", failures: 0, rate: "0.0% · down from 15.0%", answer: "the failure rate went down from 15.0% to 0.0%" },
    { slug: "steady", failures: 9, rate: "22.5% · about the same as 15.0%", answer: "no clear change in the failure rate (15.0% → 22.5%)" },
  ])("lists newest first and compares its failure rate with the previous setup ($slug)", async ({ slug, failures, rate, answer }) => {
    responses["definitions/" + slug] = definition(slug);
    twoVersions(slug, failures);
    render(<AgentDetailPage slug={slug} />);
    const table = (await screen.findByText("Failure rate")).closest("table")!;
    const [, newest, oldest] = within(table).getAllByRole("row");
    expect(within(newest).getByText("Newest")).toBeTruthy();
    expect(await within(newest).findByRole("cell", { name: rate })).toBeTruthy();
    const compare = await screen.findByText("Compare runs");
    expect(compare.closest("p")?.textContent).toBe(
      `Since its newest setup first ran Dec 14, ${answer}. Compare runs`);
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
    const answer = await screen.findByText("Since its newest setup first ran Dec 14, too few runs to compare yet (40 before, 10 after).");
    const row = screen.getByText("Newest").closest("tr")!;
    expect(within(row).getByRole("cell", { name: "50.0%" })).toBeTruthy();
    fireEvent.click(within(answer).getByRole("button", { name: "Compare runs" }));
    expect(new URLSearchParams(location.search).get("change")).toBe("few:bbbb5678");
  });

  it("uses a single cell for a version with no indexed run details", async () => {
    responses["definitions/gap"] = definition("gap");
    twoVersions("gap", 9);
    summarize.mockImplementation(({ configHash, groupBy }) => summary(configHash === "aaaa1234" || groupBy === "errorCode" ? 0 : 40));
    render(<AgentDetailPage slug="gap" />);
    const missing = await screen.findByText("No run details were recorded for these days");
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
    const notice = await screen.findByText(/so versions and runs a day can't load/);
    await waitFor(() => expect(screen.queryByText("Runs a day, last 12 months")).toBeNull());
    expect(screen.getAllByText(/Run analytics isn't answering/)).toHaveLength(1);
    expect(screen.getByText("gpt-5-mini")).toBeTruthy();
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
    const legend = await screen.findByText("New setup");
    const grid = within(screen.getByRole("group", { name: /calendar's runs a day/ }));
    const marked = grid.getAllByLabelText(/· new setup cfg/);
    expect(marked).toHaveLength(2);
    expect(marked[0].getAttribute("aria-label")).toMatch(/^Mon, Dec 7 .* · new setup cfg bbbb$/);
    expect(marked[1].getAttribute("aria-label")).toMatch(/^Mon, Dec 14 .* · new setup cfg cccc$/);
    for (const item of [legend, ...marked]) expect(item.querySelector(".rotate-45")?.classList).toContain("size-[7px]");
    expect(grid.getByLabelText(/^Tue, Dec 1 ·/).querySelector(".rotate-45")).toBeNull();
  });

  it("shows running, waiting and idle sessions with their last activity and links to all sessions for the agent", async () => {
    responses["definitions/help"] = definition("help");
    responses.agents = {
      total: 12, nextCursor: "next",
      agents: [
        session("live", { id: "agt_a/b% c", running: true, latestRun: { id: "run", status: "running", at: now - 30_000 } }),
        waiting("question", now - 2 * HOUR), failed("timeout", now - 3 * HOUR),
      ].map(row => ({ ...row, definition: "help", createdAt: dec(10), updatedAt: now })),
    };
    render(<AgentDetailPage slug="help" />);
    const all = await screen.findByRole("link", { name: "All 12 sessions" });
    expect(all.getAttribute("href")).toBe("/console/sessions?agent=help");
    expect(screen.getByText("The most recent first. Each keeps the setup it started with.").classList).toContain("text-muted-foreground");
    const live = screen.getByRole("row", { name: /live Running .* Working 30 sec/ });
    expect(within(live).getByRole("link").getAttribute("href")).toBe("/console/sessions/agt_a%2Fb%25%20c");
    expect(screen.getByRole("row", { name: /question Waiting for an answer .* Paused 2 hr/ })).toBeTruthy();
    expect(screen.getByRole("row", { name: /timeout Idle .* 3 hr ago · Failed/ })).toBeTruthy();
    fireEvent.click(live);
    expect(location.pathname).toBe("/console/sessions/agt_a%2Fb%25%20c");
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
    responses["experiments/three/results"] = { control: { runs: 40, failed: 2 }, candidate: { runs: 0, failed: 0 } };
    render(<AgentDetailPage slug="chat" />);
    const key = await screen.findByText("welcome");
    expect(key.parentElement?.textContent).toBe("Experiment in one session, welcome: 25% of its runs try a new setup");
    expect(screen.getByRole("link", { name: "See experiment" }).getAttribute("href")).toBe("/console/experiments?id=three");
    expect(screen.queryByText("other")).toBeNull();
    expect(screen.queryByText("draft")).toBeNull();
  });

  it.each([
    ["Not significant yet", ", not a clear difference yet"],
    ["Completion intervals do not overlap", ""],
  ])("shows the new and current failure rates for a live experiment (%s)", async (significance, suffix) => {
    responses["definitions/trial"] = definition("trial");
    responses.experiments = { experiments: [
      { id: "exp_1", agentId: "agt_1", agentKey: "refunds", lifecycle: "Live", candidatePercent: 20 },
    ] };
    responses["agents/agt_1"] = { definition: "trial" };
    responses["experiments/exp_1/results"] = {
      candidate: { runs: 40, failed: 1 }, control: { runs: 160, failed: 12 }, significance,
    };
    render(<AgentDetailPage slug="trial" />);
    const result = await screen.findByText(/· New setup/);
    expect(result.parentElement?.textContent).toBe(
      "Experiment in one session, refunds: 20% of its runs try a new setup · New setup 2.5% failed, current 7.5%" + suffix);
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
    // Near the left edge its left side lines up with the day's, without centring.
    const first = screen.getByRole("tooltip");
    expect(first.style.left).not.toBe("");
    expect(first.classList).not.toContain("-translate-x-1/2");
    fireEvent.mouseEnter(right);
    const tip = screen.getByRole("tooltip");
    expect(tip.textContent).toBe("Today · 3 runs · 1 failed · new setup cfg bbbb");
    // Near the right edge the tooltip is placed by its right side.
    expect(tip.style.right).not.toBe("");
  });

  it("keeps the whole tooltip inside the frame over the rightmost day", () => {
    const { right } = gridEdges();
    fireEvent.mouseEnter(right);
    const tip = screen.getByRole("tooltip");
    // Its right side lines up with the day's, so it never spills past the frame.
    expect(parseFloat(tip.style.right)).toBeGreaterThanOrEqual(0);
    expect(tip.style.left).toBe("");
  });

  it("distinguishes unrecorded days from empty days and only opens days with runs", () => {
    const onPickDay = vi.fn();
    render(<ActivityGrid span="year" label="Runs" days={[today]} recordedSince={dec(16, 9)} onPickDay={onPickDay} />);
    const [before, empty, busy] = screen.getAllByRole("button", { hidden: true }).slice(-3);
    fireEvent.mouseEnter(before);
    expect(screen.getByRole("tooltip").textContent).toBe("Tue, Dec 15 · not recorded");
    expect(before.style.background).toBe("");
    expect(before.className).not.toMatch(/\bbg-/);
    expect(empty.getAttribute("aria-label")).toBe("Wed, Dec 16 · no runs");
    expect(empty.classList).toContain("bg-background");
    fireEvent.click(before);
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

// Both v2 summaries include the final millisecond of the version's window.
function expectSide(definitionSlug: string, configHash: string, since: number, lastAt: number) {
  const bounds = { definitionSlug, configHash, since: String(since), until: String(lastAt) };
  const queries = summarize.mock.calls.map(([query]) => query).filter(query => query.configHash === configHash);
  // The Versions rows and answer request totals separately. Every read must cover the same window.
  for (const query of queries) expect(query).toMatchObject(bounds);
  expect(queries).toContainEqual({ ...bounds, groupBy: "model", limit: "1" });
  expect(queries).toContainEqual({ ...bounds, groupBy: "errorCode", status: "failed", limit: "8" });
}

describe("useChangeDetail", () => {
  const agent = "support";
  const previous = { agent, hash: "aaaa1234", firstAt: dec(1, 9), lastAt: dec(15, 14), runs: 700 };
  const next = { agent, hash: "bbbb5678", firstAt: dec(14, 10), lastAt: now - HOUR / 2, runs: 400 };

  it.each([
    { share: "half", timeouts: 28, tools: [["lookup", "refund"], ["refund"], ["send"], []], tool: "refund" },
    { share: "more than half", timeouts: 12, tools: [["refund"], [], ["refund"], ["refund"]], tool: "refund" },
    { share: "less than half", timeouts: 28, tools: [["refund", "refund"], ["send"], [], []], tool: undefined },
  ])("samples the higher side and counts each tool once per run ($share)", async ({ timeouts, tools, tool }) => {
    // Model errors fall by 30 in total but stay at 10 a day. Timeouts can rise per day even with fewer failures.
    summarize.mockImplementation(({ configHash, groupBy }) => {
      const old = configHash === previous.hash;
      const groups = [{ key: "model_error", runs: old ? 70 : 40 }, { key: "tool_timeout", runs: old ? 35 : timeouts }];
      const failed = groups[0].runs + groups[1].runs;
      return groupBy === "errorCode" ? summary(failed, { failed, groups }) : summary(old ? 700 : 400, { failed });
    });
    failedRuns(...tools);
    const { result } = renderHook(() => useChangeDetail(agent, next, previous));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeUndefined();
    expect(summarize).toHaveBeenCalledTimes(4);
    expectSide(agent, previous.hash, dec(9), previous.lastAt);
    expectSide(agent, next.hash, dec(14), next.lastAt);
    const higher = timeouts === 28 ? next : previous;
    expect(listRuns).toHaveBeenCalledExactlyOnceWith({
      definitionSlug: agent, configHash: higher.hash, since: String(higher === next ? dec(14) : dec(9)), until: String(higher.lastAt),
      errorCode: "tool_timeout", status: "failed", limit: "100",
    });
    expect(result.current.data?.driver).toEqual({ code: "tool_timeout", before: 5, after: timeouts / 4, tool });
  });

  it("does not sample failed runs if daily error counts are unchanged", async () => {
    summarize.mockImplementation(({ configHash, groupBy }) => {
      const days = configHash === previous.hash ? 7 : 4;
      return groupBy === "errorCode" ? summary(days, { failed: days, groups: [{ key: "tool_error", runs: days }] })
        : summary(days * 100, { failed: days });
    });
    const { result } = renderHook(() => useChangeDetail(agent, next, previous));
    await waitFor(() => expect(result.current.data?.after.totals.failed).toBe(4));
    expect(result.current.data?.driver).toBeUndefined();
    expect(listRuns).not.toHaveBeenCalled();
  });
});

describe("ChangeDrawer", () => {
  afterAll(waitForDrawerFocus);

  function openChange(slug: string, hash: string) {
    history.replaceState({}, "", `/console/agents/${slug}?change=${slug}:${hash}`);
    render(<DrawerHost />);
  }

  function renderAgent(slug: string) {
    responses["definitions/" + slug] = definition(slug);
    history.replaceState({}, "", "/console/agents/" + slug);
    render(<><AgentDetailPage slug={slug} /><DrawerHost /></>);
  }

  const figures = (row: HTMLElement) => within(row).getAllByRole("cell").slice(2).map(cell => cell.textContent);

  it("agrees with the Versions answer and both rows even when the versions overlap and today is partial", async () => {
    const slug = "support-agent";
    const lastAt = now - HOUR / 2;
    responses.versions = sqlPage([
      version(slug, "7c1a1234", dec(1, 9), dec(15, 14), 7000),
      version(slug, "9e405678", dec(14, 10), lastAt, 5000),
    ]);
    summarize.mockImplementation(({ configHash, groupBy }) => {
      const before = configHash === "7c1a1234";
      const failed = before ? 133 : 170;
      if (groupBy === "errorCode") return summary(failed, { failed, groups: [
        { key: "model_error", runs: before ? 117 : 70 }, { key: "tool_timeout", runs: before ? 16 : 100 },
      ] });
      return before ? summary(7000, { failed, costUsd: 1750 }) : summary(5000, { failed, costUsd: 1200, p50: 4200 });
    });
    failedRuns(["create_refund"], ["create_refund"], ["lookup"]);
    renderAgent(slug);
    const compare = await screen.findByRole("button", { name: "Compare runs" });
    const driver = "Most of the rise is tool timeouts in create_refund (2.3 → 25 a day).";
    expect(compare.closest("p")?.textContent).toBe(
      `Since its newest setup first ran Dec 14, the failure rate went up from 1.9% to 3.4%. ${driver} Compare runs`);
    const guide = screen.getByText("A version is one setup of model, instructions and tools. Each row covers its last 7 days of runs. Open one to compare it with the version before.");
    expect(guide.classList).toContain("text-muted-foreground");
    const [, newest, previous] = within(guide.closest("section")!).getAllByRole("row");
    expect(figures(newest)).toEqual(["1,250", "3.4% · up from 1.9%", "4.2s", "$0.2400"]);
    expect(figures(previous)).toEqual(["1,000", "1.9%", "4.0s", "$0.2500"]);
    expectSide(slug, "7c1a1234", dec(9), dec(15, 14));
    expectSide(slug, "9e405678", dec(14), lastAt);
    summarize.mockClear();
    fireEvent.click(compare);
    const dialog = within(await screen.findByRole("dialog", { name: "cfg 7c1a → cfg 9e40" }));
    expect(dialog.getByText("support-agent · new setup first ran Dec 14, 10:00 AM")).toBeTruthy();
    expect(dialog.getByText("Each version over its last 7 days of runs, as in the Versions table.")).toBeTruthy();
    const verdict = await dialog.findByText(
      `The failure rate went up from 1.9% to 3.4%. ${driver} Reply time and spend a run are about the same.`);
    expectSide(slug, "7c1a1234", dec(9), dec(15, 14));
    expectSide(slug, "9e405678", dec(14), lastAt);
    const table = within(verdict.closest("section")!).getByRole("table");
    expect(verdict.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const [, before, after] = within(table).getAllByRole("row");
    expect(within(before).getByRole("cell", { name: "Dec 9–15 7 days" })).toBeTruthy();
    expect(within(after).getByRole("cell", { name: "Dec 14–17 4 days, to now" })).toBeTruthy();
    expect(figures(before)).toEqual(["1,000", "19", "4.0s", "$0.2500"]);
    expect(figures(after)).toEqual(["1,250", "43", "4.2s", "$0.2400"]);
  });

  it("shows the same runs a day in both tables for a low-volume version", async () => {
    twoVersions("inbox", 16);
    renderAgent("inbox");
    const compare = await screen.findByRole("button", { name: "Compare runs" });
    const daily = figures(screen.getByText("cfg aaaa").closest("tr")!)[0];
    fireEvent.click(compare);
    const dialog = within(await screen.findByRole("dialog", { name: "cfg aaaa → cfg bbbb" }));
    await dialog.findByText(/The failure rate went up/);
    expect(figures(dialog.getByText("cfg aaaa").closest("tr")!)[0]).toBe(daily);
  });

  it("compares a past setup's three days with its predecessor's last seven", async () => {
    responses.versions = sqlPage([
      version("past", "aaaa1234", dec(1), dec(13, 15)),
      version("past", "bbbb5678", dec(14, 10), dec(16, 15)),
      version("past", "cccc9012", dec(17, 8), dec(17, 11)),
    ]);
    summarize.mockImplementation(({ configHash, groupBy }) =>
      groupBy === "errorCode" ? summary(0) : summary(40, { failed: configHash === "bbbb5678" ? 0 : 6 }));
    openChange("past", "bbbb5678");
    expect(await screen.findByText("The failure rate went down from 15.0% to 0.0%. Reply time is about the same.")).toBeTruthy();
    expect(screen.getByRole("cell", { name: "Dec 7–13 7 days" })).toBeTruthy();
    expect(screen.getByRole("cell", { name: "Dec 14–16 3 days" })).toBeTruthy();
    expectSide("past", "aaaa1234", dec(7), dec(13, 15));
    expectSide("past", "bbbb5678", dec(14), dec(16, 15));
    expect(summarize).toHaveBeenCalledTimes(4);
  });

  it("ends a quiet agent's newest window at yesterday's last run", async () => {
    twoVersions("quiet", 16, { lastAt: dec(16, 15) });
    openChange("quiet", "bbbb5678");
    await screen.findByText(/The failure rate went up/);
    expectSide("quiet", "bbbb5678", dec(14), dec(16, 15));
    expect(screen.getByRole("cell", { name: "Dec 14–16 3 days" })).toBeTruthy();
    expect(screen.queryByText(/to now/)).toBeNull();
  });

  it("counts a partial first day as one day and drops 'to now' at exactly an hour", async () => {
    twoVersions("orders", 9, { firstAt: dec(17, 10) });
    openChange("orders", "bbbb5678");
    expect(await screen.findByText("No clear change in the failure rate (15.0% → 22.5%). Reply time and spend a run are about the same.")).toBeTruthy();
    expectSide("orders", "aaaa1234", dec(10), dec(16, 10));
    expectSide("orders", "bbbb5678", dec(17), dec(17, 11));
    const day = screen.getByRole("cell", { name: "Dec 17 1 day" });
    expect(figures(day.closest("tr")!).slice(0, 2)).toEqual(["40", "9"]);
    expect(screen.getByRole("columnheader", { name: "Runs a day" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Failed a day" })).toBeTruthy();
  });

  it("starts the previous seven days at local midnight across a 23-hour Sunday", async () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const march = (day: number, hour = 0) => +new Date(2026, 2, day, hour);
    vi.setSystemTime(march(9, 12));
    responses.versions = sqlPage([
      version("spring", "aaaa1234", march(1), march(9, 7)),
      version("spring", "bbbb5678", march(9, 8), march(9, 11)),
    ]);
    summarize.mockImplementation(({ groupBy }) => summary(groupBy === "errorCode" ? 0 : 40));
    openChange("spring", "bbbb5678");
    await screen.findByText(/No clear change in the failure rate/);
    expectSide("spring", "aaaa1234", march(3), march(9, 7));
    expectSide("spring", "bbbb5678", march(9), march(9, 11));
    expect(screen.getByText("7 days")).toBeTruthy();
  });

  it("orders errors by absolute daily change and links a daily figure to the matching failed runs", async () => {
    twoVersions("errors", 32);
    failedRuns(["create_refund"], ["lookup"], ["create_refund"], []);
    summarize.mockImplementation(({ configHash, groupBy }) => {
      const before = configHash === "aaaa1234";
      const failed = before ? 37 : 32;
      // Model errors move most in total, but tool timeouts move most per day.
      const groups = before
        ? [{ key: "model_error", runs: 21 }, { key: "tool_timeout", runs: 16 }]
        : [{ key: "tool_timeout", runs: 28 }, { key: "bad_input", runs: 4 }];
      return groupBy === "errorCode" ? summary(failed, { failed, groups }) : summary(40, { failed });
    });
    openChange("errors", "bbbb5678");
    const section = (await screen.findByRole("heading", { name: "Failed runs a day, by error" })).closest("section")!;
    const rows = within(section).getAllByRole("row").slice(1);
    expect(within(rows[0]).getByRole("cell", { name: "Tool timed out tool_timeout · mostly create_refund" })).toBeTruthy();
    expect(within(rows[1]).getByRole("cell", { name: "Model error model_error" })).toBeTruthy();
    expect(within(rows[2]).getByRole("cell", { name: "Bad input bad_input" })).toBeTruthy();
    expect(rows.map(row => within(row).getAllByRole("cell").slice(1).map(cell => cell.textContent)))
      .toEqual([["2.3", "7"], ["3", "0"], ["0", "1"]]);
    const note = screen.getByText(/camelRun keeps each version's runs but not its settings/);
    expect(section.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(within(rows[0]).getByRole("button", { name: "7" }));
    const runs = new URLSearchParams(location.search).get("runs");
    expect(Object.fromEntries(new URLSearchParams(runs!))).toEqual({
      agent: "errors", configHash: "bbbb5678", status: "failed", errorCode: "tool_timeout",
      since: String(dec(14)), until: String(dec(17, 11) + 1),
    });
  });

  it("shows the earliest version's own last seven days with the year and no comparison", async () => {
    const previousYear = (day: number, hour = 0) => +new Date(2025, 11, day, hour);
    responses.versions = sqlPage([
      version("first", "aaaa1234", previousYear(1), previousYear(13, 15)),
      version("first", "bbbb5678", dec(14), dec(16)),
    ]);
    summarize.mockImplementation(({ groupBy }) => summary(groupBy === "errorCode" ? 0 : 40));
    openChange("first", "aaaa1234");
    const dialog = within(await screen.findByRole("dialog", { name: "cfg aaaa" }));
    expect(dialog.getByText("The earliest version recorded, over its last 7 days of runs.")).toBeTruthy();
    expect(dialog.getByRole("cell", { name: "Dec 7–13, 2025 7 days" })).toBeTruthy();
    expect(dialog.getByText("camelRun keeps each version's runs but not its settings.")).toBeTruthy();
    await screen.findByText("4.0s");
    expectSide("first", "aaaa1234", previousYear(7), previousYear(13, 15));
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(listRuns).not.toHaveBeenCalled();
    expect(screen.queryByText(/failure rate|Failed runs a day, by error|Runs before and after/)).toBeNull();
  });

  it("explains missing run details in the affected row without a verdict", async () => {
    twoVersions("no-index", 0);
    summarize.mockImplementation(({ configHash, groupBy }) => summary(configHash === "aaaa1234" || groupBy === "errorCode" ? 0 : 40));
    openChange("no-index", "bbbb5678");
    const missing = await screen.findByText("No run details were recorded for these days");
    expect(missing.getAttribute("colspan")).toBe("4");
    expect(within(missing.closest("tr")!).getByText("cfg aaaa")).toBeTruthy();
    expect(screen.queryByText(/failure rate|too few runs/i)).toBeNull();
  });

  it("explains when the hash has no runs", async () => {
    twoVersions("agt_missing", 9);
    openChange("agt_missing", "deadbeef");
    expect(await screen.findByText("agt_missing has no runs on this version.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open agt_missing" }).getAttribute("href")).toBe("/console/agents/agt_missing?definition=1");
    expect(summarize).not.toHaveBeenCalled();
  });

  it("explains why versions can't be compared when SQL is unavailable", async () => {
    responses["analytics/sql"] = offline();
    openChange("unavailable", "bbbb5678");
    expect(await screen.findByText(/Run analytics isn't answering right now, so versions can't be compared/)).toBeTruthy();
  });
});
