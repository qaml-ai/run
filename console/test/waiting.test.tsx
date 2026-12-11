import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { refreshAgentIndex } from "@/lib/agent-index";
import type { RunRecord } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { navigate } from "@/lib/router";
import { ConsoleAgentChat } from "@/pages/agent-chat";
import { AgentsPage } from "@/pages/agents";
import { ActivityList } from "@/pages/channels/activity";
import { OverviewPage } from "@/pages/overview";
import { WebhooksPage } from "@/pages/webhooks";
import { agent, failed, HOUR, json, now, pendingRun, slack, stubAccount, waiting } from "./agent-fixtures";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  history.replaceState(null, "", "/");
});

describe("Waiting on the Agents list", () => {
  it("opens the Waiting filter and reads each question and reply source from inputs", async () => {
    history.replaceState(null, "", "/console/agents?show=waiting");
    const account = { ...waiting("reviewer", now - HOUR), running: true };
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

  it("follows the Agents link and Back and Forward while the list stays mounted", async () => {
    history.replaceState(null, "", "/console/agents?show=waiting");
    stubAccount([waiting("reviewer", now), agent("done")]);
    render(<AgentsPage />);
    const selected = (name: RegExp) => screen.findByRole("button", { name, pressed: true });
    expect(await selected(/^Waiting/)).toBeTruthy();
    expect(screen.queryByText("done")).toBeNull();

    act(() => navigate("agents"));
    expect(await selected(/^All$/)).toBeTruthy();
    expect(screen.getByText("done")).toBeTruthy();
    history.back();
    expect(await selected(/^Waiting/)).toBeTruthy();
    expect(screen.queryByText("done")).toBeNull();
    history.forward();
    expect(await selected(/^All$/)).toBeTruthy();
    expect(screen.getByText("done")).toBeTruthy();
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

  it("reuses the first four input reads when paging before they finish", async () => {
    const agents = Array.from({ length: 31 }, (_, i) => waiting(`reviewer-${i}`, now - i));
    const release = Promise.withResolvers<void>();
    const calls = stubAccount(agents, {
      extra(path) {
        if (!path.endsWith("/inputs")) return;
        return release.promise.then(() => json({ runs: [pendingRun("run", { question: "Which branch?" })] }));
      },
    });
    const reads = () => calls.filter(path => path.endsWith("/inputs"));
    render(<AgentsPage />);
    const more = await screen.findByRole("button", { name: "Show 1 more" });
    expect(reads()).toHaveLength(4);
    fireEvent.click(more);
    expect(reads()).toHaveLength(4);
    await act(async () => { release.resolve(); });
    expect(screen.getAllByText("Which branch?")).toHaveLength(31);
    expect(reads()).toHaveLength(31);
    expect(new Set(reads()).size).toBe(31);
  });

  it("retries a failed read on the next unchanged list poll and keeps successful empty reads", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const calls = stubAccount([waiting("reviewer", now), waiting("answered", now)], {
      extra(path) {
        if (path.endsWith("/agt_answered/inputs")) return json({ runs: [] });
        if (!path.endsWith("/agt_reviewer/inputs")) return;
        if (++attempts === 1) return new Response("", { status: 503 });
        return json({ runs: [pendingRun("run", { question: "Which branch?" }, { actor: "user:42" })] });
      },
    });
    await act(async () => { render(<AgentsPage />); });
    expect(attempts).toBe(1);
    expect(screen.queryByText("Which branch?")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.getByText("Which branch?").closest("tr")!.textContent).toContain("Your app's user replies");
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(calls.filter(path => path === "/console/v2/agents")).toHaveLength(3);
    expect(calls.filter(path => path.endsWith("/agt_answered/inputs"))).toHaveLength(1);
    expect(attempts).toBe(2);
  });

  it("hides both the old question and responder until the newer version loads", async () => {
    const reviewer = waiting("reviewer", now - HOUR);
    const response = Promise.withResolvers<Response>();
    const calls = stubAccount([reviewer], {
      extra(path) {
        if (!path.endsWith("/inputs")) return;
        if (reviewer.updatedAt === now) return response.promise;
        return json({ runs: [pendingRun("old", { question: "Which ticket?" }, { actor: "user:42" })] });
      },
    });
    render(<AgentsPage />);
    const row = (await screen.findByText("Which ticket?")).closest("tr")!;
    expect(row.textContent).toContain("Your app's user replies");
    reviewer.updatedAt = now;
    await act(refreshAgentIndex);
    expect(calls.filter(path => path.endsWith("/inputs"))).toHaveLength(2);
    expect(row.textContent).not.toContain("Which ticket?");
    expect(row.textContent).not.toContain("Your app's user replies");
    expect(row.textContent).toContain("Loading…");
    expect(row.textContent).toContain("For a reply");
    response.resolve(json({ runs: [pendingRun("new", { question: "Which branch?" })] }));
    expect(await within(row).findByText("Which branch?")).toBeTruthy();
    expect(row.textContent).toContain("You or your app replies");
  });

  it("ignores a late response for a version superseded while its read was in flight", async () => {
    const reviewer = waiting("reviewer", now - HOUR);
    const old = Promise.withResolvers<Response>();
    stubAccount([reviewer], {
      extra(path) {
        if (!path.endsWith("/inputs")) return;
        if (reviewer.updatedAt !== now) return old.promise;
        return json({ runs: [pendingRun("new", { question: "Which branch?" })] });
      },
    });
    render(<AgentsPage />);
    const row = await screen.findByRole("row", { name: /reviewer/ });
    const first = vi.mocked(fetch).mock.calls.find(([path]) => String(path).endsWith("/inputs"));
    reviewer.updatedAt = now;
    await act(refreshAgentIndex);
    expect(first?.[1]?.signal?.aborted).toBe(true);
    expect(row.textContent).toContain("Which branch?");
    await act(async () => { old.resolve(json({ runs: [pendingRun("old", { question: "Which ticket?" })] })); });
    expect(row.textContent).toContain("Which branch?");
    expect(row.textContent).not.toContain("Which ticket?");
  });

  it("folds waiting Slack conversations under All and Waiting, leaving running and failed conversations separate", async () => {
    const thread = (name: string) => `ch_ch_northwind_0a1b2c3d4e5f_t_${name}_1a2b3c4d5e`;
    stubAccount([
      waiting(thread("C01"), now), waiting(thread("C02"), now), agent(thread("C03")),
      failed(thread("C04"), now), agent(thread("C05"), { running: true }),
    ], {
      failures: { runs: 1, agents: 1 },
      extra(path) {
        if (path === `/console/v2/agents/agt_${thread("C01")}/inputs`) return json({ runs: [
          pendingRun("merge", { tool: "merge" }, { actor: "channel:slack:U123", kind: "approval" }),
        ] });
      },
    });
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
    const approval = screen.getByRole("row", { name: /C01/ });
    expect(await within(approval).findByText("Wants to run merge")).toBeTruthy();
    expect(approval.textContent).toContain("Approver replies in Slack");
    expect(approval.textContent).not.toContain("Sender replies");
    expect(screen.getByRole("row", { name: /C02/ })).toBeTruthy();
    expect(screen.queryByRole("row", { name: /C03/ })).toBeNull();
  });
});

describe("Waiting on Overview", () => {
  it("counts a waiting agent past the 2,000 loaded on both Overview and the Agents filter", async () => {
    const recent = Array.from({ length: 2_000 }, (_, i) => agent(`done-${i}`));
    const counts = { total: 2_001, needsInput: 1, latestFailed: 0 };
    stubAccount([...recent, waiting("old", now - 2 * HOUR)], {
      extra: path => path === "/console/v2/agents"
        ? json({ agents: recent.slice(0, 200), counts, failures24h: { runs: 0, agents: 0 } })
        : undefined,
    });
    render(<><OverviewPage /><AgentsPage /></>);
    expect(await screen.findByText("2,000 of 2,001 agents")).toBeTruthy();
    expect(screen.getByRole("link", { name: "1 waiting for a reply" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Waiting\s*1$/ })).toBeTruthy();
  });

  it("uses the listed agents on both pages when the index is complete", async () => {
    const agents = [waiting("reviewer", now), agent("done")];
    const counts = { total: 2, needsInput: 2, latestFailed: 0 };
    stubAccount(agents, {
      extra: path => path === "/console/v2/agents" ? json({ agents, counts, failures24h: { runs: 0, agents: 0 } }) : undefined,
    });
    render(<><OverviewPage /><AgentsPage /></>);
    expect(await screen.findByRole("link", { name: "1 waiting for a reply" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Waiting\s*1$/ })).toBeTruthy();
  });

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

function renderChat(runs: readonly RunRecord[], channelName?: string, postResponse?: Response) {
  const path = "/console/v2/agents/agt_1";
  const posts: { url: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return postResponse ?? json({ id: runs[0].id, status: "running" });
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

  it.each([
    [403, "input_actor_mismatch", "Only the person this question is for can reply. The console can't reply for them."],
    [403, "forbidden", "Server message"],
    [409, "input_actor_mismatch", "Server message"],
  ] as const)("shows the inline reply error for %s %s", async (status, code, message) => {
    const run = pendingRun("run_1", question, { actor: "channel:slack:U123" });
    const response = new Response(JSON.stringify({ error: { code, message: "Server message" } }), { status });
    renderChat([run], undefined, response);
    fireEvent.click(await screen.findByRole("button", { name: "Reply here instead" }));
    const reply = await screen.findByRole<HTMLInputElement>("textbox", { name: "Your reply" });
    fireEvent.change(reply, { target: { value: "next" } });
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect((await within(reply.closest<HTMLElement>("[data-input-id]")!).findByRole("alert")).textContent).toBe(message);
    expect(reply.value).toBe("next");
  });

  it("directs a channel form to the API with the human input docs and no reply controls", async () => {
    const elicitation = { mode: "form", requestedSchema: { type: "object" } };
    renderChat([pendingRun("run_1", { ...question, elicitation }, { actor: "channel:slack:U123" })], slack.name);
    expect((await screen.findByText(/This question is a form/)).textContent).toContain(
      "This question is a form, which can't be answered from Slack or here. Answer it through the API.",
    );
    expect(screen.getByRole("link", { name: /Human input docs/ }).getAttribute("href")).toMatch(/\/human-input$/);
    expect(screen.queryByText(/The person who wrote/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Reply here instead" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Your reply" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
  });

  it("keeps a channel URL sign-in with the sender", async () => {
    const elicitation = { mode: "url", url: "https://example.org/sign-in" };
    renderChat([pendingRun("run_1", { ...question, elicitation }, { actor: "channel:slack:U123" })], slack.name);
    expect((await screen.findByText(/The person who wrote/)).textContent).toContain("The person who wrote in support-slack replies in Slack.");
    expect(screen.queryByText(/This question is a form/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Reply here instead" })).toBeNull();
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

  it("lays out a multi-line or long value as code, and keeps short values, short arrays included, in the line", async () => {
    const command = "  echo  first\npwd\n";
    const long = `curl -sS https://api.example.com/v1/reports/export?format=csv&from=2026-11-01&to=2026-11-30 -o report.csv`;
    const big = Array.from({ length: 8 }, (_, at) => `REPORT_SECTION_${at}=enabled`);
    const args = { command, long, big, list: ["a, b", 1, "1", null], short: "  echo  hi", count: 0, flag: false, empty: null };
    renderChat([pendingRun("run_1", { tool: "bash", args }, { kind: "approval" })]);
    const values = await screen.findAllByRole("definition");
    const names = screen.getAllByRole("term");
    expect(names.map(term => term.textContent)).toEqual(Object.keys(args));
    // Names break between words, never inside one; only values may break anywhere.
    for (const name of names) {
      expect(name.classList.contains("break-words")).toBe(true);
      expect(name.classList.contains("wrap-anywhere")).toBe(false);
    }
    expect(values.map(value => value.textContent)).toEqual([
      command, long, JSON.stringify(big, null, 2), JSON.stringify(args.list), "  echo  hi", "0", "false", "null",
    ]);
    // Code keeps its exact lines and scrolls sideways: no soft wrap that reads as a line break, and no second box.
    for (const value of values.slice(0, 3)) {
      const code = value.querySelector("pre");
      expect(code).not.toBeNull();
      expect(code!.className).toMatch(/whitespace-pre(\s|$)/);
      expect(code!.className).toMatch(/overflow-x-auto/);
      expect(value.querySelector("[data-slot=code-block]")).toBeNull();
    }
    for (const value of values.slice(3)) {
      expect(value.querySelector("pre")).toBeNull();
      expect([...value.classList]).toEqual(expect.arrayContaining(["font-mono", "whitespace-pre-wrap", "wrap-anywhere"]));
    }
  });

  it("shows a tool's arguments and what happens when an approval expires", async () => {
    const run = pendingRun("run_1", approval, { kind: "approval" });
    renderChat([run]);
    expect(await screen.findByText("Waiting for an approval")).toBeTruthy();
    expect(screen.getByText(/reviewer wants to run/).textContent).toBe("reviewer wants to run merge");
    expect(screen.getAllByRole("term").map(term => term.textContent)).toEqual(["branch", "checks"]);
    expect(screen.getAllByRole("definition").map(value => value.textContent)).toEqual(["next", JSON.stringify(approval.args.checks)]);
    expect(screen.getByText(/Anyone on your account/).textContent).toBe(
      `Anyone on your account can approve or deny it here. With no reply by ${formatDateTime(run.inputs[0].expiresAt)}, it goes on without running merge.`,
    );
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });

  it.each([
    ["slack", "Slack"], ["telegram", "Telegram"], ["email", "Email"],
  ])("names an approver in %s and shows a short nested argument as JSON in the line", async (adapter, platform) => {
    const args = { source: { branch: "next" } };
    const channel = `support-${adapter}`;
    renderChat([pendingRun("run_1", { tool: "merge", args }, { actor: `channel:${adapter}:U123`, kind: "approval" })], channel);
    const toggle = await screen.findByRole("button", { name: "Approve or deny here instead" });
    expect(screen.queryByRole("button", { name: "Reply here instead" })).toBeNull();
    expect(screen.getByText(/An approver in/).textContent).toContain(`An approver in ${channel} replies in ${platform}.`);
    expect(screen.getByText(channel).classList.contains("font-mono")).toBe(true);
    expect(screen.getByRole("term").textContent).toBe("source");
    expect(screen.getByRole("definition").textContent).toBe(JSON.stringify(args.source));
    expect(screen.getByRole("definition").querySelector("pre")).toBeNull();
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
