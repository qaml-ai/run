import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunRecord } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { ConsoleAgentChat } from "@/pages/agent-chat";
import { AgentsPage } from "@/pages/agents";
import { ActivityList } from "@/pages/channels/activity";
import { OverviewPage } from "@/pages/overview";
import { WebhooksPage } from "@/pages/webhooks";
import { agent, failed, HOUR, json, now, pendingRun, slack, stubAccount, waiting } from "./agent-fixtures";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

describe("Waiting on the Agents list", () => {
  it("opens old filter links on Waiting and reads each question and reply source from inputs", async () => {
    history.replaceState(null, "", "/console/agents?show=needs-you");
    const account = waiting("reviewer", now - HOUR);
    const app = waiting("support", now - 2 * HOUR);
    const calls = stubAccount([account, app, failed("broken", now), agent("done")], {
      failures: { runs: 1, agents: 1 },
      extra(path) {
        if (path === "/console/v2/agents/agt_reviewer/inputs") return json({ runs: [
          pendingRun("older", { question: "Older question?" }, { agentId: account.id, actor: "user:1", startedAt: now - 3 * HOUR }),
          pendingRun("run_reviewer", { question: "Which branch?" }, { agentId: account.id }),
        ] });
        if (path === "/console/v2/agents/agt_support/inputs") return json({ runs: [
          pendingRun("run_support", { question: "Which ticket?" }, { agentId: app.id, actor: "user:2", startedAt: now - 2 * HOUR }),
        ] });
      },
    });
    render(<AgentsPage />);

    expect(await screen.findByRole("button", { name: /^Waiting\s*2$/, pressed: true })).toBeTruthy();
    expect(screen.getByText("2 of 4 agents")).toBeTruthy();
    const reviewer = within(screen.getByRole("row", { name: /reviewer/ }));
    expect(await reviewer.findByText("Which branch?")).toBeTruthy();
    expect(reviewer.getAllByRole("cell")[1].textContent).toContain("You or your app replies · 1h ago");
    const support = within(screen.getByRole("row", { name: /support/ }));
    expect(await support.findByText("Which ticket?")).toBeTruthy();
    expect(support.getAllByRole("cell")[1].textContent).toContain("Your app's user replies · 2h ago");
    expect(calls.filter(path => path.includes("/history"))).toEqual([]);
    expect(calls.filter(path => path.endsWith("/inputs"))).toHaveLength(2);
  });

  it("shows a neutral reply source until the pending approval loads", async () => {
    history.replaceState(null, "", "/console/agents?show=waiting");
    const response = Promise.withResolvers<Response>();
    const path = "/console/v2/agents/agt_reviewer/inputs";
    stubAccount([waiting("reviewer", now - HOUR)], { extra: url => url === path ? response.promise : undefined });
    render(<AgentsPage />);

    const row = await screen.findByRole("row", { name: /reviewer/ });
    expect(row.textContent).toContain("For a reply · 1h ago");
    expect(fetch).toHaveBeenCalledWith(path, expect.objectContaining({ method: "GET" }));
    const run = pendingRun("run_reviewer", { tool: "merge" }, { agentId: "agt_reviewer", kind: "approval" });
    response.resolve(json({ runs: [run] }));
    expect(await within(row).findByText("Wants to run merge")).toBeTruthy();
    expect(row.textContent).toContain("You or your app replies · 1h ago");
    expect(row.textContent).not.toContain("For a reply");
  });

  it("folds waiting Slack conversations under All and Waiting, leaving running and failed conversations separate", async () => {
    const thread = (name: string) => `ch_ch_northwind_0a1b2c3d4e5f_t_${name}_1a2b3c4d5e`;
    stubAccount([
      waiting(thread("C01"), now), waiting(thread("C02"), now), agent(thread("C03")),
      failed(thread("C04"), now), agent(thread("C05"), { running: true }),
    ], { failures: { runs: 1, agents: 1 } });
    render(<AgentsPage />);

    const all = await screen.findByRole("button", { name: "Show support-slack's 3 conversations" });
    expect(within(all.closest("tr")!).getByText("2 waiting for a reply")).toBeTruthy();
    expect(screen.getByRole("row", { name: /C04/ }).textContent).toContain("Failed");
    expect(screen.getByRole("row", { name: /C05/ }).textContent).toContain("Running");
    fireEvent.click(screen.getByRole("button", { name: /^Waiting\s*2$/ }));
    const folded = screen.getByRole("button", { name: "Show support-slack's 2 conversations" }).closest("tr")!;
    expect(within(folded).getByText("Waiting").getAttribute("data-slot")).toBe("status-text");
    expect(within(folded).getByText("Senders reply in Slack")).toBeTruthy();
    expect(screen.queryByRole("row", { name: /C0/ })).toBeNull();

    fireEvent.click(within(folded).getByRole("button"));
    expect(screen.getByRole("row", { name: /C01/ })).toBeTruthy();
    expect(screen.getByRole("row", { name: /C02/ })).toBeTruthy();
    expect(screen.queryByRole("row", { name: /C03/ })).toBeNull();
  });
});

describe("Waiting on Overview", () => {
  it("reserves the first five rows for the newest failures and links separately to waiting agents", async () => {
    const failures = Array.from({ length: 6 }, (_, i) => failed(`failed-${i}`, now - (i + 1) * HOUR));
    stubAccount([...failures, waiting("reviewer", now), waiting("support", now - HOUR)], { failures: { runs: 6, agents: 6 } });
    render(<OverviewPage />);

    const heading = await screen.findByRole("heading", { name: "Latest run failed" });
    const panel = within(heading.closest<HTMLElement>("[data-slot=table-frame]")!);
    expect(panel.getByText("6 agents, newest first.")).toBeTruthy();
    expect(panel.getAllByRole("link", { name: "Open run" }).map(link => link.getAttribute("href"))).toEqual(
      failures.slice(0, 5).map(row => `/console/agents/${row.id}/runs?run=${row.latestRun!.id}`),
    );
    expect(panel.getByRole("link", { name: "All failed" }).getAttribute("href")).toBe("/console/agents?show=failed");
    expect(panel.queryByText("Waiting")).toBeNull();

    const agents = within(screen.getByRole("heading", { name: "Agents" }).closest<HTMLElement>("[data-slot=table-frame]")!);
    expect(agents.getByRole("link", { name: "2 waiting for a reply" }).getAttribute("href")).toBe("/console/agents?show=waiting");
    expect(agents.getByRole("link", { name: "All agents" }).getAttribute("href")).toBe("/console/agents");
    for (const name of [/reviewer/, /support/]) {
      const row = agents.getByRole("row", { name });
      expect(within(row).getByText("Waiting").classList.contains("text-muted-foreground")).toBe(true);
      expect(row.querySelector("[data-slot=status-badge]")).toBeNull();
    }
  });

  it("has no failure panel when the only agent is waiting", async () => {
    stubAccount([waiting("reviewer", now)]);
    render(<OverviewPage />);
    expect(await screen.findByRole("link", { name: "1 waiting for a reply" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Latest run failed" })).toBeNull();
  });
});

function renderChat(runs: readonly RunRecord[], channelName?: string) {
  const path = "/console/v2/agents/agt_1";
  const posts: { url: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return json({ id: runs[0].id, status: "running" });
    }
    if (url === `${path}/inputs`) return json({ runs: posts.length ? [] : runs });
    if (url === `${path}/runs`) return json({ cursor: 1, activeRunId: null, runs: [] });
    if (url.startsWith(`${path}/history`)) return json({ messages: [], compaction: null });
    if (url.startsWith(`${path}/events?`)) return new Response(": connected\n\n", { headers: { "Content-Type": "text/event-stream" } });
    throw new Error(`Unexpected fetch: ${url}`);
  }));
  render(<ConsoleAgentChat agentId="agt_1" agentName="reviewer" channelName={channelName} repoId={null} branch="refs/heads/main" />);
  return posts;
}

describe("pending inputs in Chat", () => {
  const question = { question: "Which branch?" };
  const approval = { tool: "merge", args: { branch: "next", checks: ["lint", "test"] } };

  it("lets anyone on the account send a suggested reply in one click", async () => {
    const run = pendingRun("run_1", { ...question, options: ["main", "next"] });
    const posts = renderChat([run]);
    const heading = await screen.findByText("Waiting for a reply");
    expect(heading.closest("[data-input-id]")!.querySelector("[data-slot=status-badge]")).toBeNull();
    expect(screen.getByText("Which branch?")).toBeTruthy();
    expect(screen.getByText(
      `Anyone on your account can reply here. With no reply by ${formatDateTime(run.inputs[0].expiresAt)}, it goes on without one.`,
    )).toBeTruthy();
    const options = within(screen.getByRole("group", { name: "Suggested replies" }));
    expect(options.getAllByRole("button").map(button => button.textContent)).toEqual(["main", "next"]);
    expect(screen.getByRole("textbox", { name: "Your reply" }).getAttribute("placeholder")).toBe("Or type a reply…");
    fireEvent.click(options.getByRole("button", { name: "next" }));

    await waitFor(() => expect(screen.queryByText("Waiting for a reply")).toBeNull());
    expect(posts).toEqual([{
      url: "/console/v2/agents/agt_1/inputs/inp_run_1",
      body: { approved: true, answer: "next", wait: false },
    }]);
  });

  it("leaves a Slack question for the sender until Reply here instead is opened", async () => {
    renderChat([pendingRun("run_1", question, { actor: "channel:slack:U123" })], slack.name);
    const toggle = await screen.findByRole("button", { name: "Reply here instead" });
    expect(screen.getByText(/The person who wrote in/).textContent).toContain("The person who wrote in support-slack replies in Slack.");
    expect(screen.queryByRole("textbox", { name: "Your reply" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
    fireEvent.click(toggle);
    expect(await screen.findByText("Your reply goes to the agent, not to the person who wrote.")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Your reply" }).getAttribute("placeholder")).toBe("Type your reply…");
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
  });

  it("explains why the console cannot reply for the app's user, even with suggested replies", async () => {
    renderChat([pendingRun("run_1", { ...question, options: ["next"] }, { actor: "user:42" })]);
    expect((await screen.findByText(/The console can't reply for them/)).textContent).toContain(
      "Your app started this for its user user:42, who replies through your app. The console can't reply for them.",
    );
    expect(screen.getByRole("link", { name: /Human input docs/ }).getAttribute("href")).toMatch(/\/human-input$/);
    expect(screen.queryByRole("textbox", { name: "Your reply" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Suggested replies" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reply here instead" })).toBeNull();
  });

  it("shows a tool's flat arguments and what happens when an approval expires", async () => {
    const run = pendingRun("run_1", approval, { kind: "approval" });
    renderChat([run]);
    expect(await screen.findByText("Waiting for an approval")).toBeTruthy();
    expect(screen.getByText(/reviewer wants to run/).textContent).toBe("reviewer wants to run merge");
    expect(screen.getAllByRole("term").map(term => term.textContent)).toEqual(["branch", "checks"]);
    expect(screen.getAllByRole("definition").map(value => value.textContent)).toEqual(["next", "lint, test"]);
    expect(screen.getByText(/Anyone on your account/).textContent).toBe(
      `Anyone on your account can approve or deny it here. With no reply by ${formatDateTime(run.inputs[0].expiresAt)}, it goes on without running merge.`,
    );
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });

  it("names the Slack approvers and shows nested arguments as JSON", async () => {
    const args = { source: { branch: "next" } };
    renderChat([pendingRun("run_1", { tool: "merge", args }, { actor: "channel:slack:U123", kind: "approval" })], slack.name);
    const toggle = await screen.findByRole("button", { name: "Reply here instead" });
    expect(screen.getByText(/one of its approvers/).textContent).toContain("support-slack's owner or one of its approvers replies in Slack.");
    expect(screen.getByText(/"source"/, { selector: "pre" }).textContent).toBe(JSON.stringify(args, null, 2));
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    fireEvent.click(toggle);
    expect(await screen.findByRole("button", { name: "Approve" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });

  it.each([
    ["question", [pendingRun("run_1", question)]],
    ["approval request", [pendingRun("run_1", approval, { kind: "approval" })]],
    ["questions", [pendingRun("run_1", question), pendingRun("run_2", { question: "Which repo?" })]],
  ] as const)("leaves the desktop composer unfocused and warns about cancelling the %s only while drafting", async (what, runs) => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("pointer: fine"), media: query, addEventListener() {}, removeEventListener() {} }));
    renderChat(runs);
    expect(await screen.findAllByText(/^Anyone on your account/)).toHaveLength(runs.length);
    const message = screen.getByRole("textbox", { name: "Message" });
    expect(document.activeElement).not.toBe(message);
    expect(message.getAttribute("placeholder")).toBe("Message the agent…");
    expect(screen.queryByText(/Sending this cancels/)).toBeNull();
    fireEvent.change(message, { target: { value: "Start over" } });
    expect(screen.getByRole("status").textContent).toBe(`Sending this cancels the ${what} above.`);
    fireEvent.change(message, { target: { value: "" } });
    expect(screen.queryByText(/Sending this cancels/)).toBeNull();
  });
});

describe("waiting in integrations", () => {
  it("distinguishes a run waiting for input from a message just received", async () => {
    const events = [
      { id: 1, at: now - 3000, type: "turn", outcome: "run_started", eventId: "a", conversation: "C01", detail: "run_a:running" },
      { id: 2, at: now - 2000, type: "turn", outcome: "input_required", eventId: "a", conversation: "C01", detail: "run_a:question" },
      { id: 3, at: now - 1000, type: "inbound", outcome: "received", eventId: "b", conversation: "C02", detail: "message" },
    ];
    vi.stubGlobal("fetch", vi.fn(async () => json({ events, undelivered: [] })));
    render(<ActivityList channel={slack} refresh={0} showUndelivered={0} onChanged={vi.fn()} />);
    const word = await screen.findByText("Waiting");
    expect(word.classList.contains("text-muted-foreground")).toBe(true);
    expect(word.closest("[data-slot=status-badge]")).toBeNull();
    expect(screen.getByText("Received")).toBeTruthy();
  });

  it("labels the run.input_required webhook event", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ webhooks: [] })));
    render(<WebhooksPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Add webhook" }));
    const event = await screen.findByRole("checkbox", { name: /^Run waiting for a reply/ });
    expect(event.closest("label")?.textContent).toContain("run.input_required");
  });
});
