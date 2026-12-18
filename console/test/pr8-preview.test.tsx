import "./use-v2-client";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agentItem, FIND_PAGES, keywordsMatching, modelItem, rankFind, runItem, sessionItem, SidebarSearch, type FindItem,
} from "@/components/command-search";
import type { ExperimentDetail, ExperimentResults, Session } from "@/lib/client/types";
import { consumePreview } from "@/lib/preview";
import { AccountPage } from "@/pages/account";
import { BillingPage } from "@/pages/billing";
import { describeChange, ExperimentsPage, firstNewLine, resultWords } from "@/pages/experiments";

const me = {
  tenantId: "team", tenant: "team", accountId: "maya", name: "Maya", tier: "pro",
  balanceUsd: 40, busyAgents: { active: 2, limit: 25 },
};
const previewKey = `camelrun.preview:${me.accountId}`;

function openConsole(path: string, preview = true) {
  history.replaceState(null, "", "/console/" + path);
  localStorage.setItem(previewKey, preview ? "new-console" : "off");
  consumePreview(me);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.removeItem(previewKey);
  history.replaceState(null, "", "/");
  consumePreview(me);
});

const now = Date.UTC(2026, 11, 15, 12);
const model = "anthropic/claude-sonnet-4-5";
const session: Session = {
  id: "agt_123456", key: "ticket-42", agent: "support", model, repoId: null, branch: "main",
  createdAt: now - 3_600_000, updatedAt: now,
};

describe("rankFind", () => {
  it("ranks exact titles, exact fields, prefixes, words, title substrings and field substrings in that order", () => {
    const items: FindItem[] = [
      sessionItem({ ...session, id: "agt_billing42" }, now),
      { kind: "Agent", title: "rebilling", to: "agents/rebilling" },
      { kind: "Agent", title: "monthly billing", to: "agents/monthly" },
      agentItem({ slug: "billing-helper", config: { model }, createdAt: now, updatedAt: now }),
      modelItem({ id: model, provider: "anthropic", aliases: ["billing"] }),
      ...FIND_PAGES,
    ];
    const hits = rankFind(items, " billing ");
    expect(hits.map(hit => hit.title)).toEqual([
      "Billing", "claude-sonnet-4-5", "billing-helper", "monthly billing", "rebilling", "ticket-42",
    ]);
    expect(hits[1].why).toEqual(["Also called", "billing"]);
    expect(hits[5].why).toEqual(["Session ID", "agt_billing42"]);
    expect(rankFind(items, "billing", 2)).toEqual(hits.slice(0, 2));
  });

  it("breaks ties by kind and ignores empty queries", () => {
    const items: FindItem[] = (["Page", "Model", "Session", "Agent", "Run"] as const)
      .map(kind => ({ kind, title: "match", to: "" }));
    expect(rankFind(items, "match").map(hit => hit.kind)).toEqual(["Run", "Agent", "Session", "Model", "Page"]);
    expect(rankFind(items, "")).toEqual([]);
    expect(rankFind(items, "  ")).toEqual([]);
  });

  it("matches a session by key or ID only and explains an ID match", () => {
    const item = sessionItem(session, now);
    expect(rankFind([item], "ticket-42")).toHaveLength(1);
    expect(rankFind([item], session.id)[0].why).toEqual(["Session ID", session.id]);
    expect(rankFind([item], "support")).toEqual([]);
    expect(rankFind([item], "sonnet")).toEqual([]);
  });

  it.each([
    ["settings", ["Billing", "Team", "Account"]],
    ["queue", ["Billing"]],
    ["evals", ["Experiments"]],
  ] as const)("finds pages by the keyword %s", (query, pages) => {
    expect(rankFind(FIND_PAGES, query).map(hit => hit.title)).toEqual(pages);
  });
});

it("shows at most two matching page keywords, preserving their order and spelling", () => {
  expect(keywordsMatching("settings, credit, limits, queue, raise limit, monthly limit", " LiMit "))
    .toBe("limits, raise limit");
});

describe("runItem", () => {
  it.each(["run_aB1234", "run_123456789"])("offers a whole run ID %s", id => {
    expect(runItem(id)).toMatchObject({ kind: "Run", title: id, detail: "Look up this run ID" });
  });

  it.each(["run_", "run_12345", "123456", "pre_run_123456", "run_123456!", "run_123_456", "run_123456 more"])(
    "ignores %s", query => expect(runItem(query)).toBeUndefined(),
  );
});

describe("sessionItem", () => {
  const last = { id: "run_123456", at: now - 120_000 };
  it.each<[Partial<Session>, string]>([
    [{ isRunning: true }, "support · Running"],
    [{ waitingForAnswer: true }, "support · Waiting for an answer"],
    [{ lastRun: { ...last, status: "failed" } }, "support · Last run failed 2 min ago"],
    [{ lastRun: { ...last, status: "completed" } }, "support · Last run 2 min ago"],
    [{ agent: null }, "No agent · Started 1 hr ago"],
  ])("describes %j as %s", (state, detail) => {
    expect(sessionItem({ ...session, ...state }, now).detail).toBe(detail);
  });
});

describe("describeChange", () => {
  it("joins the changed settings and drops the provider from the model name", () => {
    expect(describeChange({ instructions: "Be brief.", model })).toEqual({
      title: "New instructions and model", detail: "Model claude-sonnet-4-5",
    });
    expect(describeChange({ model, thinkingLevel: "high", skills: [] })).toEqual({
      title: "New model, thinking level and skills", detail: "Model claude-sonnet-4-5 · Thinking high",
    });
  });

  it("describes each tool setting as tools, only once", () => {
    for (const key of ["tools", "builtins", "builtinTools"]) {
      expect(describeChange({ [key]: [] }).title).toBe("New tools");
    }
    expect(describeChange({ tools: [], builtins: [], builtinTools: null }).title).toBe("New tools");
  });

  it("names an empty candidate", () => {
    expect(describeChange({}).title).toBe("No changes");
  });
});

describe("firstNewLine", () => {
  it("skips existing lines in any order, blank lines and Markdown prefixes on either side", () => {
    const current = "## Support  \n> Be brief.\n* Be kind.";
    const candidate = { instructions: "  - Be kind.\nSupport\n\n* Be brief.\n > - \n  > ## * - Ask first.  \nThen reply." };
    expect(firstNewLine(candidate, current)).toBe("Ask first.");
  });

  it("uses the first nonempty line without current instructions", () => {
    expect(firstNewLine({ instructions: "\n  # Start here\nNext" })).toBe("Start here");
  });

  it("returns undefined when there are no new instructions", () => {
    expect(firstNewLine(undefined)).toBeUndefined();
    expect(firstNewLine({ model })).toBeUndefined();
    expect(firstNewLine({ instructions: "  \n---" })).toBeUndefined();
    expect(firstNewLine({ instructions: "- Be brief." }, "Be kind.\n# Be brief.")).toBeUndefined();
  });
});

const noRate = { rate: null, low: null, high: null };
function arm(runs: number, failed: number, p50Ms: number | null, costUsd = 0): ExperimentResults["candidate"] {
  return {
    runs, completed: runs - failed, failed, goalHits: 0, costUsd, p50Ms, p90Ms: null,
    completionRate: noRate, goalRate: noRate, failureRate: { ...noRate, rate: runs ? failed / runs : null },
  };
}
const results: ExperimentResults = {
  candidate: arm(645, 19, 9_000), control: arm(640, 16, 7_000), significance: "Not significant yet",
};
const noRuns = { ...results, candidate: arm(0, 0, null), control: arm(0, 0, null) };
const comparison = "645 runs with the change · 2.9% failed (2.5% without) · typical reply 9s (7s without)";

describe("resultWords", () => {
  it("counts finished runs and compares the change to the current setup", () => {
    expect(resultWords(results)).toBe(comparison);
    expect(resultWords(noRuns)).toBe("No finished runs yet");
    expect(resultWords({ ...noRuns, candidate: arm(1, 0, 100) })).toBe("1 run with the change");
  });

  it("omits the typical reply when different medians round to the same duration", () => {
    expect(resultWords({ ...results, control: arm(640, 16, 9_020) }))
      .toBe("645 runs with the change · 2.9% failed (2.5% without)");
  });

  it("omits just the comparison missing a rate or a median", () => {
    expect(resultWords({ ...results, candidate: { ...results.candidate, failureRate: noRate } }))
      .toBe("645 runs with the change · typical reply 9s (7s without)");
    expect(resultWords({ ...results, control: { ...results.control, p50Ms: null } }))
      .toBe("645 runs with the change · 2.9% failed (2.5% without)");
  });
});

function renderQuickFind() {
  openConsole("");
  const user = userEvent.setup();
  const { agent, ...recent } = session;
  const ticket = { ...recent, definition: agent };
  const shared = { ...ticket, id: "agt_shared", key: "patel-returns" };
  const index = [
    ticket, shared, { ...ticket, id: "agt_other", key: "orders" },
    { ...ticket, id: "agt_older", key: "maya-patel-42", updatedAt: now - 60_000 },
  ];
  const server = [
    { ...shared, running: true }, { ...ticket, id: "agt_new", key: "patel-chat" },
    { ...ticket, key: "sonnet-chat", id: "agt_chat" },
  ];
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    const { pathname, searchParams } = new URL(path, location.origin);
    if (pathname === "/console/v2/definitions") return Response.json({ definitions: [{ slug: "sonnet", config: {} }] });
    if (path === "/console/v2/agents") return Response.json({ agents: index });
    const prefix = searchParams.get("prefix");
    if (pathname === "/console/v2/agents" && prefix) {
      return Response.json({ agents: server.filter(row => row.key.startsWith(prefix)) });
    }
    if (pathname === "/console/v2/models") {
      return Response.json(searchParams.get("q") === "sonnet" ? [{ id: model, provider: "anthropic" }] : []);
    }
    throw new Error("Unexpected request " + path);
  }));
  render(<SidebarSearch />);
  return user;
}

it("opens Quick find with Cmd+K and Ctrl+K, dismisses with Escape and opens the selected match", async () => {
  const user = renderQuickFind();
  await user.keyboard("{Meta>}k{/Meta}");
  const dialog = within(await screen.findByRole("dialog", { name: "Quick find" }));
  expect(await dialog.findByText("Recent sessions")).toBeTruthy();
  expect(dialog.getByText("ticket-42")).toBeTruthy();
  expect(dialog.getByText("Pages")).toBeTruthy();
  expect(dialog.getByText("Billing")).toBeTruthy();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  await user.keyboard("{Control>}k{/Control}");
  const search = within(await screen.findByRole("dialog", { name: "Quick find" }));
  await user.type(search.getByRole("combobox"), "sonnet");
  await waitFor(() => expect(search.getAllByRole("option")).toHaveLength(3));
  expect(search.queryByText("Billing")).toBeNull();
  expect(search.queryByText("ticket-42")).toBeNull();
  expect(search.getByRole("option", { name: /^sonnet\b.*Agent/, selected: true })).toBeTruthy();
  expect(search.getByRole("option", { name: /Model/ }).textContent).toContain("claude-sonnet-4-5");
  await user.keyboard("{ArrowDown}");
  expect(search.getByRole("option", { selected: true }).textContent).toContain("sonnet-chat");
  await user.keyboard("{Enter}");
  expect(location.pathname).toBe("/console/sessions/agt_chat");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("explains a page keyword match in Quick find and hides the footer hints for no matches", async () => {
  const user = renderQuickFind();
  await user.keyboard("{Control>}k{/Control}");
  const dialog = within(await screen.findByRole("dialog", { name: "Quick find" }));
  const input = dialog.getByRole("combobox");
  await user.type(input, "credit");
  const page = dialog.getByRole("option", { name: /Billing/, selected: true });
  const keyword = within(page).getByText("credit", { selector: "mark" });
  expect(keyword.parentElement?.textContent).toBe("Settings · credit");
  expect(page.textContent).not.toContain("About");
  expect(keyword.closest(".font-mono")).toBeNull();
  const hints = ["to move", "to open", "to close"];
  for (const hint of hints) expect(dialog.getByText(hint)).toBeTruthy();

  await user.clear(input);
  await user.type(input, "zzzz");
  expect(await dialog.findByText(/^Nothing matches “zzzz”\. Try a session's name or ID,/)).toBeTruthy();
  expect(dialog.queryByRole("option")).toBeNull();
  for (const hint of hints) expect(dialog.queryByText(hint)).toBeNull();
});

it("merges a surname anywhere in the session index with server prefix matches once per session", async () => {
  const user = renderQuickFind();
  await user.keyboard("{Control>}k{/Control}");
  const dialog = within(await screen.findByRole("dialog", { name: "Quick find" }));
  expect(await dialog.findByText("patel-returns")).toBeTruthy();
  expect(dialog.queryByText("maya-patel-42")).toBeNull();
  await user.type(dialog.getByRole("combobox"), "patel");
  await waitFor(() => expect(dialog.getAllByRole("option").map(row => row.textContent)).toEqual([
    expect.stringContaining("patel-returns"),
    expect.stringContaining("patel-chat"),
    expect.stringContaining("maya-patel-42"),
  ]));
  expect(dialog.getByRole("option", { selected: true }).textContent).toContain("Running");
});

const limitLabel = "Sessions at the same time";
function billing(limit: number | null) {
  return { balanceUsd: 40, monthlyCapUsd: 100, monthSpendUsd: 3, busyAgents: { busy: 2, limit }, usage: [] };
}

function mockLimits(limit: number | null, active = 2, queued = 0) {
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/console/v2/me") return Response.json({ ...me, busyAgents: { active, limit: limit ?? 0, queued } });
    if (path === "/console/v2/billing?detail=false") return Response.json(billing(limit));
    throw new Error("Unexpected request " + path);
  }));
}

describe("Billing", () => {
  function expectLimitEmail(link: HTMLElement, limit: number) {
    const href = link.getAttribute("href")!;
    expect(href).toMatch(/^mailto:support@camelai\.com\?/);
    const body = new URL(href).searchParams.get("body");
    expect(body).toContain(`Account ID: ${me.tenantId}`);
    expect(body).toContain(`Current limit: ${limit} sessions at the same time`);
  }

  function renderBilling(limit: number | null) {
    const recent = [{ id: "entry", refId: "run_1", amountUsd: -0.25, kind: "usage", note: null, createdAt: now }];
    const data = { ...billing(limit), recent };
    render(<BillingPage me={me} billing={{ data, error: undefined, loading: false, reload: vi.fn() }} />);
  }

  it("highlights the account's billing limit after Credit when arriving from Raise your limit", () => {
    openConsole("settings/billing?from=limit");
    mockLimits(1250);
    renderBilling(1250);
    const credit = screen.getByRole("region", { name: "Credit" });
    const limits = screen.getByRole("region", { name: "Limits" });
    expect(credit.textContent).toContain("while a session works");
    expect(within(credit).getByRole("button", { name: "Add credit" }).getAttribute("data-variant")).toBe("outline");
    expect(screen.getAllByRole("region").slice(0, 2)).toEqual([credit, limits]);
    expect(limits.querySelector('[data-slot="card"]')?.classList).toContain("bg-accent");
    expect(within(limits).getByText(limitLabel)).toBeTruthy();
    expect(within(limits).getByText("1,250")).toBeTruthy();
    expectLimitEmail(within(limits).getByRole("link", { name: "Need more? Contact us" }), 1250);
    expect(screen.queryByText("Plan")).toBeNull();
    expect(screen.queryByText("Plan and limits")).toBeNull();
  });

  it.each([
    [7, 0, "7 of 37 sessions are busy now."],
    [37, 1, "37 of 37 sessions are busy now, and 1 run is waiting for a free slot."],
    [37, 3, "37 of 37 sessions are busy now, and 3 runs are waiting for a free slot."],
  ] as const)("shows live counts from Raise your limit with %i busy and %i queued", async (active, queued, message) => {
    openConsole("settings/billing?from=limit");
    mockLimits(37, active, queued);
    renderBilling(37);
    const status = screen.getByRole("status");
    expect(within(status).getByText("Raising your limit")).toBeTruthy();
    await waitFor(() => expect(status.textContent).toContain(message));
    if (!queued) expect(status.textContent).not.toContain("waiting");
    expectLimitEmail(within(status).getByRole("link", { name: "contact us" }), 37);
  });

  it("shows sentence-case Activity headers and no limit alert on a regular visit", () => {
    openConsole("settings/billing");
    renderBilling(37);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText("Raising your limit")).toBeNull();
    expect(screen.getByRole("button", { name: "Add credit" }).getAttribute("data-variant")).toBe("default");
    const activity = within(screen.getByRole("region", { name: "Activity" }));
    const headers = activity.getAllByRole("columnheader");
    expect(headers.map(header => header.textContent)).toEqual(["Description", "Date", "Amount"]);
    // The shared head takes the preview's sentence case in CSS, under <html data-preview>.
    expect(document.documentElement.hasAttribute("data-preview")).toBe(true);
    for (const header of headers) expect(header.classList).toContain("preview:normal-case");
    expect(activity.getByRole("cell", { name: /^Usage\b/ })).toBeTruthy();
  });

  it("shows No limit without a contact link or highlight for an unlimited account", () => {
    openConsole("settings/billing");
    renderBilling(null);
    const limits = screen.getByRole("region", { name: "Limits" });
    expect(within(limits).getByText("No limit")).toBeTruthy();
    expect(within(limits).queryByRole("link")).toBeNull();
    expect(limits.querySelector(".bg-accent")).toBeNull();
  });

  it("keeps Plan and limits outside the preview", () => {
    openConsole("settings/billing?from=limit", false);
    renderBilling(37);
    expect(screen.queryByText("Raising your limit")).toBeNull();
    const plan = within(screen.getByRole("region", { name: "Plan and limits" }));
    expect(plan.getByText("Plan")).toBeTruthy();
    expect(plan.getByText("Running at once")).toBeTruthy();
    expect(plan.getByText("Up to 37")).toBeTruthy();
    expect(screen.queryByText(limitLabel)).toBeNull();
  });
});

describe("Account", () => {
  it.each([37, null])("replaces Plan with the fetched session limit (%s)", async limit => {
    openConsole("settings/account");
    mockLimits(limit);
    render(<AccountPage me={me} />);
    const profile = within(screen.getByRole("region", { name: "Profile" }));
    const row = within(profile.getByText(limitLabel).parentElement!);
    expect(await row.findByText(limit === null ? "No limit" : "37")).toBeTruthy();
    expect(profile.queryByText("Plan")).toBeNull();
    if (limit === null) expect(row.queryByRole("link")).toBeNull();
    else expect(row.getByRole("link", { name: "Raise your limit" }).getAttribute("href"))
      .toBe("/console/settings/billing?from=limit");
  });

  it("keeps the plan and the regular Billing link outside the preview", () => {
    openConsole("settings/account", false);
    render(<AccountPage me={me} />);
    const profile = within(screen.getByRole("region", { name: "Profile" }));
    const plan = within(profile.getByText("Plan").parentElement!);
    expect(plan.getByText("Pro")).toBeTruthy();
    expect(plan.getByRole("link", { name: "See limits and credit in Billing" }).getAttribute("href"))
      .toBe("/console/settings/billing");
    expect(profile.queryByText(limitLabel)).toBeNull();
  });
});

describe("preview experiments", () => {
  type Experiment = Omit<ExperimentDetail, "sessionId" | "sessionKey"> & { agentId: string; agentKey: string };
  const base = "/console/v2/experiments";
  const draft: Experiment = {
    id: "exp_1", agentId: "agt_1", agentKey: "tickets", state: "draft", lifecycle: "Draft",
    candidate: { instructions: "* Be brief.\n- Ask for the order number." }, candidatePercent: 50, createdAt: now,
  };
  const tested: Experiment = {
    ...draft, id: "exp_2", agentId: "agt_2", agentKey: "orders", lifecycle: "Tested",
    evalRunId: "evr_1", evalSet: "returns", confirmation: "review-draft", candidate: { model },
  };
  const live: Experiment = {
    ...draft, id: "exp_3", agentId: "agt_3", agentKey: "shipping", state: "running", lifecycle: "Live",
    candidate: { instructions: "Track delivery.\n> Include the tracking link.", model }, candidatePercent: 25,
  };
  const stopped: Experiment = {
    ...draft, id: "exp_4", agentId: "agt_4", agentKey: "refunds", state: "stopped", lifecycle: "Tested",
    confirmation: "review-stopped", candidate: { thinkingLevel: "high" },
  };
  const applied: Experiment = {
    ...draft, id: "exp_5", agentId: "agt_5", agentKey: "sales", state: "promoted", lifecycle: "Applied",
    candidate: { builtins: ["files"] }, confirmation: "review-applied", canUndo: false,
  };
  const testing: Experiment = {
    ...draft, id: "exp_6", agentId: "agt_6", agentKey: "exchanges", evalRunId: "evr_2", evalSet: "sizes",
    candidate: { instructions: "# Be brief." },
  };
  const discarded: Experiment = {
    ...draft, id: "exp_7", agentId: "agt_7", agentKey: "feedback", state: "discarded", candidate: { skills: [] },
  };

  function renderExperiments(view: Experiment[] | Experiment, outcome = results, visible = true) {
    // jsdom has no viewport. By default the full results column is in view.
    if (visible) vi.stubGlobal("IntersectionObserver", undefined);
    openConsole(Array.isArray(view) ? "experiments" : `experiments?id=${view.id}`);
    let items = Array.isArray(view) ? view : [view];
    const posts: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (path: string, { method }: RequestInit) => {
      if (method === "GET") {
        // The list omits the change and confirmation. Each row reads its own detail.
        if (path === base) return Response.json({
          experiments: items.map(({ candidate, confirmation, ...summary }) => summary),
        });
        for (const item of items) {
          if (path === `${base}/${item.id}`) return Response.json(item);
          if (path === `${base}/${item.id}/results`) return Response.json(outcome);
          if (path === `/console/v2/agents/${item.agentId}`) return Response.json({
            id: item.agentId, key: item.agentKey, definition: item.id === discarded.id ? null : "support",
            instructions: item.agentId === live.agentId ? "## Track delivery." : "Be brief.",
          });
        }
      }
      if (method === "POST") {
        posts.push(path);
        if (path === `${base}/${live.id}/stop`) {
          const updated: Experiment = { ...live, state: "stopped", lifecycle: "Tested", confirmation: "review-stop" };
          items = items.map(item => item.id === updated.id ? updated : item);
          return Response.json(updated);
        }
      }
      throw new Error(`Unexpected ${method} ${path}`);
    }));
    render(<ExperimentsPage />);
    return posts;
  }

  it("shares sessions across 30 live experiments and reads results only when their cells become visible", async () => {
    const show: (() => void)[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe() { show.push(() => this.callback([{ isIntersecting: true }])); }
      disconnect() {}
    });
    const items = Array.from({ length: 30 }, (_, i) => ({ ...live, id: "live-" + i }));
    renderExperiments(items, results, false);
    const requests = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    await waitFor(() => expect(screen.getAllByText("Include the tracking link.")).toHaveLength(30));
    expect(requests().filter(path => path.includes("/agents/"))).toEqual(["/console/v2/agents/" + live.agentId]);
    expect(requests().filter(path => path.endsWith("/results"))).toEqual([]);
    expect(requests()).toHaveLength(32);
    act(() => show[0]());
    await screen.findByText(comparison);
    expect(requests().filter(path => path.endsWith("/results"))).toEqual([base + "/live-0/results"]);
  });

  it("shows each change, its session, status, result and next step, with a dot only for Live", async () => {
    renderExperiments([draft, tested, testing, live, stopped, applied, discarded]);
    const table = within(await screen.findByRole("table"));
    expect(table.getAllByRole("columnheader").map(header => header.textContent))
      .toEqual(["Experiment", "Session", "Status", "Result", "Created", "Next step"]);
    for (const [item, change, meta, status, step, result] of [
      [draft, "Ask for the order number.", undefined, "Draft", "Test", "Not tested yet"],
      [tested, "New model", "Model claude-sonnet-4-5", "Tested", "Go live", "Tested on the returns eval set · See results"],
      [testing, "New instructions", testing.id, "Draft", null, "Testing on the sizes eval set · See progress"],
      [live, "Include the tracking link.", "New instructions and model · Model claude-sonnet-4-5", "Live", "Stop", comparison],
      [stopped, "New thinking level", "Thinking high", "Tested", "Apply", `Stopped · ${comparison}`],
      [applied, "New tools", applied.id, "Applied", "Done", `Applied to every run · while live, ${comparison}`],
      [discarded, "New skills", discarded.id, "Discarded", null, "Discarded without applying"],
    ] as const) {
      const link = await table.findByRole("link", { name: change });
      expect(link.getAttribute("href")).toBe(`/console/experiments?id=${item.id}`);
      expect(link.classList).toContain("line-clamp-2");
      const row = within(link.closest("tr")!);
      const [experiment, target, state, resultCell] = row.getAllByRole("cell");
      expect(experiment.classList).toContain("whitespace-normal");
      expect(experiment.querySelector('[data-slot="table-name"]')).toBeNull();
      expect(experiment.querySelector('[data-slot="table-meta"]')?.textContent).toBe(meta);
      expect(within(target).getByRole("link", { name: item.agentKey }).getAttribute("href"))
        .toBe(`/console/sessions/${item.agentId}`);
      const agent = item === discarded ? "No agent" : "support";
      const agentLine = within(target).getByText(agent);
      expect(agentLine.classList).toContain("text-muted-foreground");
      expect(agentLine.classList).toContain("block");
      const word = within(state).getByText(status);
      expect(!!word.querySelector('[aria-hidden="true"].bg-chart-1')).toBe(status === "Live");
      if (!step || step === "Done") {
        if (step) expect(row.getByText("Done")).toBeTruthy();
        expect(row.queryByRole("button")).toBeNull();
      } else {
        expect(row.getByRole("button", { name: step })).toBeTruthy();
      }
      await waitFor(() => expect(resultCell.textContent).toBe(result));
      if (item.evalRunId) {
        const name = item === tested ? "See results" : "See progress";
        expect(within(resultCell).getByRole("link", { name }).getAttribute("href"))
          .toBe(`/console/evals?set=${item.evalSet}&run=${item.evalRunId}`);
      }
    }
  });

  it.each<[Experiment["candidate"], string]>([
    [{ thinkingLevel: "high" }, "New instructions and thinking level · Thinking high"],
    [{ tools: [] }, "New instructions and tools"],
  ])("shows other changes below an instruction title for %j", async (extra, meta) => {
    renderExperiments([{ ...draft, candidate: { ...draft.candidate, ...extra } }]);
    const title = await screen.findByRole("link", { name: "Ask for the order number." });
    expect(title.closest("td")?.querySelector('[data-slot="table-meta"]')?.textContent).toBe(meta);
  });

  it("omits the while-live comparison for an applied change without finished runs", async () => {
    renderExperiments([applied], noRuns);
    expect(await screen.findByRole("cell", { name: "Applied to every run" })).toBeTruthy();
  });

  it.each([
    ["Go live", tested, "Go live on session “orders”?"],
    ["Apply", stopped, "Apply to session “refunds”?"],
  ] as const)("names the session when confirming %s from the list", async (name, item, title) => {
    const posts = renderExperiments([item]);
    await userEvent.click(await screen.findByRole("button", { name }));
    const dialog = await screen.findByRole("alertdialog", { name: title });
    expect(within(dialog).getByRole("button", { name })).toBeTruthy();
    expect(posts).toEqual([]);
  });

  it.each(["list", "detail"])("confirms Stop before POSTing and reloading the %s page", async page => {
    const user = userEvent.setup();
    const posts = renderExperiments(page === "list" ? [live] : live);
    await user.click(await screen.findByRole("button", { name: "Stop" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Stop the experiment on session “shipping”?" });
    expect(posts).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));
    expect(await screen.findByRole("button", { name: "Apply" })).toBeTruthy();
    expect(posts).toEqual(["/console/v2/experiments/exp_3/stop"]);
    expect(screen.getByText("Tested")).toBeTruthy();
    if (page === "list") expect(await screen.findByText(`Stopped · ${comparison}`)).toBeTruthy();
    else expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
  });

  it("offers a new experiment on a session when the list is empty", async () => {
    renderExperiments([]);
    expect(await screen.findByText("No experiments yet")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "New experiment" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New experiment" }));
    expect(dialog.getByLabelText("Session key")).toBeTruthy();
    expect(dialog.getByLabelText("The change (JSON)")).toBeTruthy();
    expect(dialog.getByRole("button", { name: "Save draft" })).toBeTruthy();
  });

  it.each([
    ["Ask for the order number.", draft, "New instructions · On session tickets · When it goes live, 50% of its runs get the change"],
    ["New model", tested, "On session orders · When it goes live, 50% of its runs get the change"],
    ["New instructions", testing, "On session exchanges · When it goes live, 50% of its runs get the change"],
    ["Include the tracking link.", live, "New instructions and model · Model claude-sonnet-4-5 · On session shipping · 25% of its runs get the change"],
    ["New thinking level", stopped, "On session refunds · Stopped: every run uses its current setup"],
    ["New tools", applied, "On session sales · Applied to every run"],
    ["New skills", discarded, "On session feedback · Discarded without applying"],
  ] as const)("uses the list title “%s” on the detail page", async (title, item, description) => {
    renderExperiments(item);
    expect(await screen.findByRole("heading", { level: 1, name: title })).toBeTruthy();
    const link = screen.getByRole("link", { name: item.agentKey });
    expect(link.getAttribute("href")).toBe(`/console/sessions/${item.agentId}`);
    expect(link.closest("p")?.textContent).toBe(`${description} · ${item.id}`);
  });

  it.each([
    ["draft", draft, ["Discard", "Test"], false],
    ["tested draft", tested, ["Discard", "Go live"], false],
    ["live", live, ["Stop"], true],
    ["stopped", stopped, ["Discard", "Apply"], true],
    ["applied", applied, [], true],
    ["discarded", discarded, [], false],
  ] as const)("shows the actions and results for a %s experiment", async (_, item, actions, hasResults) => {
    renderExperiments(item);
    const header = within(await screen.findByRole("banner"));
    expect(header.queryAllByRole("button").map(button => button.textContent)).toEqual(actions);
    expect(!!screen.queryByRole("heading", { name: "Results" })).toBe(hasResults);
    expect(!!screen.queryByRole("button", { name: "Refresh" })).toBe(item === live);
    if (hasResults) expect(await screen.findByRole("table")).toBeTruthy();
    else expect(screen.queryByRole("table")).toBeNull();
  });

  it("keeps Test primary and offers Go live as an outline action for a draft with confirmation", async () => {
    renderExperiments({ ...draft, confirmation: "review-draft" });
    const header = within(await screen.findByRole("banner"));
    expect(header.getByRole("button", { name: "Test" }).getAttribute("data-variant")).toBe("default");
    expect(header.getByRole("button", { name: "Go live" }).getAttribute("data-variant")).toBe("outline");
    await userEvent.click(header.getByRole("button", { name: "Discard" }));
    const dialog = within(await screen.findByRole("alertdialog", { name: "Discard this experiment?" }));
    expect(dialog.getByText("This session keeps its current setup, and the experiment closes.")).toBeTruthy();
    expect(dialog.getByRole("button", { name: "Discard" })).toBeTruthy();
  });

  it("links to the eval run and makes Go live primary for a tested draft", async () => {
    renderExperiments(tested);
    const link = await screen.findByRole("link", { name: "See test results" });
    expect(link.closest("p")?.textContent).toBe("Tested on the returns eval set · See test results");
    expect(link.getAttribute("href")).toBe("/console/evals?set=returns&run=evr_1");
    expect(screen.getByRole("button", { name: "Go live" }).getAttribute("data-variant")).toBe("default");
  });

  it("makes Apply primary for a stopped experiment", async () => {
    renderExperiments(stopped);
    expect((await screen.findByRole("button", { name: "Apply" })).getAttribute("data-variant")).toBe("default");
  });

  it("offers Undo apply when the previous settings can be restored", async () => {
    renderExperiments({ ...applied, canUndo: true });
    await userEvent.click(await screen.findByRole("button", { name: "Undo apply" }));
    expect(await screen.findByRole("alertdialog", { name: "Undo the change on session “sales”?" })).toBeTruthy();
  });

  it.each([
    ["live", live, "No finished runs with the change yet."],
    ["stopped", stopped, "No finished runs with the change were recorded."],
    ["applied", applied, "No finished runs with the change were recorded."],
  ] as const)("replaces the %s comparison table when neither arm has runs", async (_, item, message) => {
    renderExperiments(item, noRuns);
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("shows each side's spend per run to four decimal places", async () => {
    renderExperiments(live, { ...results, control: arm(2, 0, 700, 0.05), candidate: arm(3, 0, 900, 0.02) });
    const table = within(await screen.findByRole("table"));
    expect(screen.getByText("Too early to call: the differences could still be chance.")).toBeTruthy();
    expect(table.getAllByRole("columnheader").map(header => header.textContent))
      .toEqual(["Metric", "Current setup", "With the change"]);
    const spend = within(table.getByRole("row", { name: /^Spend per run/ }));
    expect(spend.getAllByRole("cell").map(cell => cell.textContent)).toEqual(["Spend per run", "$0.0250", "$0.0067"]);
  });

  it("keeps the table when only the current setup has finished runs", async () => {
    renderExperiments(live, { ...noRuns, control: arm(1, 0, 700, 0.01) });
    const spend = within(await screen.findByRole("row", { name: /^Spend per run/ }));
    expect(spend.getAllByRole("cell").map(cell => cell.textContent)).toEqual(["Spend per run", "$0.0100", "–"]);
  });
});
