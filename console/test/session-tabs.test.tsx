import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NavigationPrompt } from "@/components/navigation-prompt";
import type { AgentDetail, RunRecord, ScheduleRecord, StoredMessage } from "@/lib/api";
import { navigate, usePath } from "@/lib/router";
import { SessionPage } from "@/pages/sessions/session";

function SessionTabs() {
  return <SessionPage id="agt_1" tab={usePath().split("/")[2]} />;
}

const sessionUrl = "/console/sessions/agt_1";
const agentApi = "/console/v2/agents/agt_1";
const startedAt = Date.parse("2026-11-27T09:00:00Z");
const agent: AgentDetail = {
  id: "agt_1",
  key: "support-triage",
  tenantId: "tenant_1",
  model: "anthropic/claude-sonnet-4-5",
  builtins: ["files", "web_fetch"],
  spendLimitUsd: 10,
  instructions: "Be brief.",
  mcpServers: [{ name: "github", url: "https://mcp.example/sse" }],
  tools: [],
  status: "idle",
  definition: "support-agent",
  repoId: null,
  lineage: null,
  branch: "refs/heads/main",
  queue: { mode: "each", windowMs: 0 },
  idleTtlSeconds: 60,
  dreaming: { enabled: false, idleSeconds: 600 },
  activeRunId: null,
  messageCount: 1,
  lastRun: null,
  createdAt: startedAt,
  updatedAt: startedAt,
};

const completedRun: RunRecord = {
  id: "run_completed",
  agentId: agent.id,
  actor: "schedule",
  idempotencyKey: null,
  startedAt,
  endedAt: startedAt + 1000,
  status: "completed",
  text: "Three tickets need a reply.",
  output: null,
  batchedInto: null,
  inputs: [],
  toolCalls: [],
  filesChanged: [],
  usage: { inputTokens: 10, outputTokens: 5, costUsd: 0, vmMs: 4_000 },
  error: null,
};
const failedRun: RunRecord = {
  ...completedRun,
  id: "run_failed",
  startedAt: startedAt + 2000,
  endedAt: startedAt + 3000,
  status: "failed",
  text: "",
  error: { code: "tool_error", message: "bash: exited 1" },
  toolCalls: [{ id: "tc_1", name: "bash", ok: false }],
};
/** Older than the history the page reads: its prompt isn't known. */
const oldRun: RunRecord = {
  ...completedRun,
  actor: undefined,
  id: "run_old",
  startedAt: startedAt - 86_400_000,
  endedAt: startedAt - 86_399_000,
  text: "Archived 12 tickets.\nThe rest need a person.",
};
const messages: StoredMessage[] = [
  {
    seq: 1,
    runId: completedRun.id,
    role: "user",
    content: { text: "Which support tickets need a reply?" },
    tokensEst: 7,
    createdAt: startedAt,
  },
];
const schedules: ScheduleRecord[] = [
  {
    id: "sched_interval",
    intervalSeconds: 900,
    cronExpr: null,
    prompt: "Check for new tickets.",
    nextDueAt: Date.parse("2026-11-27T09:15:00Z"),
    enabled: true,
  },
  {
    id: "sched_cron",
    intervalSeconds: null,
    cronExpr: "0 9 * * 1",
    prompt: "Summarize the backlog.",
    nextDueAt: Date.parse("2026-11-30T09:00:00Z"),
    enabled: true,
  },
  {
    id: "sched_file",
    intervalSeconds: null,
    cronExpr: null,
    prompt: "",
    workflow: { codeRef: "workflows/report.js", budgetUsd: 0.5 },
    nextDueAt: startedAt,
    enabled: false,
  },
];

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

function renderSessionTabs(suffix = "", status: AgentDetail["status"] = "idle", overrides: Partial<AgentDetail> = {}, scopedRead?: Promise<Response>) {
  history.replaceState(null, "", sessionUrl + suffix);
  const writes: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "POST" && path === "/console/v3/analytics/sql") return json({ columns: [], rows: [] });
    if (method !== "GET") {
      writes.push(`${method} ${path}${init?.body ? ` ${init.body}` : ""}`);
      return json({});
    }
    if (path === "/console/v3/sessions/agt_1") return json({ ...agent, agent: agent.definition, status, ...overrides });
    if (path === "/console/v3/sessions/agt_1/schedules") return json({ schedules: [] });
    if (path === agentApi) return json({ ...agent, status, ...overrides });
    if (path === `${agentApi}/runs`) return json({ cursor: 1, activeRunId: null, runs: [oldRun, completedRun, failedRun] });
    if (path === `${agentApi}/history?before=latest&limit=200`) return json({ messages });
    if (path === `${agentApi}/schedules`) return json({ schedules });
    if (path === "/console/v3/models?limit=100") return json({ models: [], nextCursor: null });
    if (path === "/console/v2/me") return json({ defaultModel: "azure/gpt-6.1-terra" });
    // The research model key set holds no Azure key: it can't run the account default.
    if (path === "/console/v3/models?include=unavailable&keyScope=research&limit=100") {
      if (scopedRead) return scopedRead;
      return json({ models: [{ id: "azure/gpt-6.1-terra", provider: "azure", modelId: "gpt-6.1-terra", input: ["text"], cost: { input: 1, output: 2 }, available: false, unavailableReason: "scope_excludes_platform" }], nextCursor: null });
    }
    return json({});
  }));

  render(<><SessionTabs /><NavigationPrompt /></>);
  return writes;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

describe("SessionTabs", () => {
  it.each([
    ["Conversation", ""],
    ["Runs", "/runs"],
  ])("marks the %s link as the current page", async (active, suffix) => {
    renderSessionTabs(suffix);

    const tabs = within(await screen.findByRole("navigation", { name: "Session" }));
    for (const [name, path] of [
      ["Conversation", ""],
      ["Runs", "/runs"],
      ["Evals", "/evals"],
      ["Files", "/files"],
      ["Schedules", "/schedules"],
      ["Settings", "/settings"],
    ]) {
      const link = tabs.getByRole("link", { name });
      expect(link.getAttribute("href")).toBe(sessionUrl + path);
      expect(link.getAttribute("aria-current")).toBe(name === active ? "page" : null);
    }
  });

  it("shows run prompts and failures and opens the clicked run in a drawer", async () => {
    renderSessionTabs("/runs");

    const completed = await screen.findByRole("row", { name: "Open run: Which support tickets need a reply?" });
    expect(within(completed).getByText("Which support tickets need a reply?")).toBeTruthy();
    const failed = screen.getByRole("row", { name: "Open run: bash: exited 1" });
    expect(within(failed).getByText("Failed")).toBeTruthy();
    expect(within(failed).getByText("Tool error")).toBeTruthy();

    fireEvent.click(failed);

    expect(location.search).toBe(`?run=${failedRun.id}`);
  });

  it("shows a run whose prompt isn't kept by its reply alone", async () => {
    renderSessionTabs("/runs");

    const row = await screen.findByRole("row", { name: "Open run: Archived 12 tickets." });
    const first = within(row).getAllByRole("cell")[0];
    const lines = first.querySelectorAll("[data-slot=table-name], [data-slot=table-meta]");
    expect([...lines].map(line => line.textContent)).toEqual(["Archived 12 tickets.", expect.stringContaining("tokens")]);
    expect(screen.queryByText("Prompt not in recent history")).toBeNull();

    fireEvent.click(row);
    expect(location.search).toBe("?run=" + oldRun.id);
  });

  it("names a finished run Done", async () => {
    renderSessionTabs("/runs");
    const row = await screen.findByRole("row", { name: "Open run: Which support tickets need a reply?" });
    expect(within(row).getByText("Done")).toBeTruthy();
    fireEvent.click(row);
    expect(location.search).toBe("?run=" + completedRun.id);
  });

  it("shows interval and default-UTC cron schedules in words", async () => {
    renderSessionTabs("/schedules");

    expect(await screen.findByText("Every 15 minutes")).toBeTruthy();
    expect(screen.getByText("Every Monday at 9:00 AM UTC")).toBeTruthy();
  });

  it("checks workflow input and per-run budget before scheduling code without a prompt", async () => {
    const writes = renderSessionTabs("/schedules");
    fireEvent.click(await screen.findByRole("button", { name: "New schedule" }));
    const form = within(await screen.findByRole("dialog", { name: "New schedule" }));
    fireEvent.change(form.getByLabelText("Prompt"), { target: { value: "Draft prompt" } });
    fireEvent.click(form.getByRole("button", { name: "Workflow code" }));
    fireEvent.click(form.getByRole("button", { name: "Interval" }));
    fireEvent.change(form.getByLabelText("Workflow code"), { target: { value: "return input;" } });
    const input = form.getByLabelText(/^Input \(JSON\)/);
    const budget = form.getByLabelText("Budget per run (USD)");
    const save = form.getByRole("button", { name: "Create schedule" });
    fireEvent.change(input, { target: { value: "{" } });
    fireEvent.change(budget, { target: { value: "0" } });
    fireEvent.click(save);
    expect(form.getByText("Enter valid JSON or leave input empty.")).toBeTruthy();
    expect(form.getByText("Enter a budget greater than zero.")).toBeTruthy();
    expect(writes).toEqual([]);
    fireEvent.change(input, { target: { value: "false" } });
    fireEvent.change(budget, { target: { value: "0.5" } });
    fireEvent.click(save);
    await waitFor(() => expect(writes).toEqual([
      `POST ${agentApi}/schedules {"workflow":{"code":"return input;","input":false,"budgetUsd":0.5},"intervalSeconds":900}`,
    ]));
  });

  it("can schedule a repository workflow without input", async () => {
    const writes = renderSessionTabs("/schedules");
    fireEvent.click(await screen.findByRole("button", { name: "New schedule" }));
    const form = within(await screen.findByRole("dialog", { name: "New schedule" }));
    fireEvent.click(form.getByRole("button", { name: "Repo file" }));
    fireEvent.change(form.getByLabelText(/^Workflow file/), { target: { value: "workflows/report.js" } });
    fireEvent.change(form.getByLabelText("Budget per run (USD)"), { target: { value: "1" } });
    fireEvent.click(form.getByRole("button", { name: "Create schedule" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(JSON.parse(writes[0].slice(`POST ${agentApi}/schedules `.length))).toEqual({
      workflow: { codeRef: "workflows/report.js", budgetUsd: 1 }, cronExpr: "0 9 * * *", timeZone: expect.any(String),
    });
  });

  it("identifies a workflow when listing and deleting its schedule", async () => {
    const writes = renderSessionTabs("/schedules");
    const label = "Workflow · workflows/report.js · $0.5 per run";
    const row = (await screen.findByText(label)).closest("tr")!;
    fireEvent.click(within(row).getByRole("button", { name: "Actions for this schedule" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete schedule" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Delete this schedule?" });
    expect(confirm.textContent).toContain(label);
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete schedule" }));
    await waitFor(() => expect(writes).toEqual([`DELETE ${agentApi}/schedules/sched_file`]));
  });

  it("patches the spend limit before sending only the instructions to session config", async () => {
    const writes = renderSessionTabs("/settings");

    fireEvent.change(await screen.findByLabelText("Instructions"), { target: { value: "Triage urgent tickets first." } });
    fireEvent.click(screen.getByRole("button", { name: /^Advanced · helper agent spend limit/ }));
    fireEvent.change(await screen.findByLabelText("Helper agent spend limit"), { target: { value: "12.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByText("Saved. Changes apply from the next run.")).toBeTruthy();
    expect(writes).toStrictEqual([
      'PATCH /console/v2/agents/agt_1/spend-limit {"spendLimitUsd":12.5,"expectedSpendLimitUsd":10}',
      'PATCH /console/v3/sessions/agt_1/config {"instructions":"Triage urgent tickets first."}',
    ]);
  });

  it("blocks saving a spend limit edit while the agent runs", async () => {
    const writes = renderSessionTabs("/settings", "running");

    fireEvent.click(await screen.findByRole("button", { name: /^Advanced/ }));
    fireEvent.change(await screen.findByLabelText("Helper agent spend limit"), { target: { value: "12.5" } });

    expect(screen.getByText(/The model and helper agent spend limit can only change between runs/, { selector: '[role="status"]' }).textContent).toBe(
      "support-triage is running. The model and helper agent spend limit can only change between runs; Save comes back when this run ends.",
    );
    const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save changes" });
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(writes).toStrictEqual([]);
  });

  it("links a waiting run's blocked save to the approval in Chat", async () => {
    const waiting = { ...completedRun, status: "input_required" as const, endedAt: undefined, inputs: [
      { id: "inp_1", runId: completedRun.id, toolCallId: "tc_1", kind: "approval" as const, prompt: { tool: "merge_pull_request" }, status: "pending" as const, expiresAt: startedAt + 86_400_000 },
    ] };
    const writes = renderSessionTabs("/settings", "idle", { lastRun: waiting });

    fireEvent.click(await screen.findByRole("button", { name: /^Advanced/ }));
    fireEvent.change(await screen.findByLabelText("Helper agent spend limit"), { target: { value: "12.5" } });

    const status = screen.getByText(/The model and helper agent spend limit can only change between runs/, { selector: '[role="status"]' });
    expect(status.textContent).toBe(
      "The model and helper agent spend limit can only change between runs. Save comes back when this run ends. It's waiting for your approval in Chat.",
    );
    expect(within(status).getByRole("link", { name: "Chat" }).getAttribute("href")).toBe(sessionUrl);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save changes" }).disabled).toBe(true);
    expect(writes).toStrictEqual([]);
  });

  it("asks before leaving with unsaved settings, but not for the agent's own tabs", async () => {
    renderSessionTabs("/settings");

    fireEvent.change(await screen.findByLabelText("Instructions"), { target: { value: "Triage urgent tickets first." } });
    expect(await screen.findByText("(unsaved changes)")).toBeTruthy();

    // Another tab of this agent keeps the draft and asks nothing.
    act(() => navigate("sessions/agt_1/runs"));
    expect(location.pathname).toBe(`${sessionUrl}/runs`);
    expect(screen.queryByRole("alertdialog")).toBeNull();

    // Anywhere else asks first; Keep editing stays.
    act(() => navigate("usage"));
    const prompt = within(await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" }));
    expect(prompt.getByText("Your edits to this session's settings haven't been saved.")).toBeTruthy();
    expect(location.pathname).toBe(`${sessionUrl}/runs`);
    fireEvent.click(prompt.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(location.pathname).toBe(`${sessionUrl}/runs`);

    // Discard leaves.
    act(() => navigate("usage"));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(location.pathname).toBe("/console/usage"));
  });

  it("keeps a model on the agent and links its definition to the agent page", async () => {
    renderSessionTabs("/settings");

    expect((await screen.findByLabelText("Model")).textContent).toBe("anthropic/claude-sonnet-5-5");
    expect(screen.queryByRole("button", { name: "Use the default model" })).toBeNull();
    // The header's meta line and the Settings intro link it (Details no longer repeats it).
    const links = screen.getAllByRole("link", { name: "support-agent" });
    expect(links.length).toBe(2);
    for (const link of links) expect(link.getAttribute("href")).toBe("/console/agents/support-agent");
  });

  it("says an agent follows the account default and shows what it runs on", async () => {
    renderSessionTabs("/settings", "idle", { model: "camelrun/default" });

    const field = await screen.findByLabelText("Model");
    await waitFor(() => expect(field.textContent).toBe("Account default (azure/gpt-6.1-terra)"));
    expect(screen.getByText(/^Follows the account default\. Change it in/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Models" }).getAttribute("href")).toBe("/console/models");
    expect(screen.queryByRole("button", { name: /^Use account default/ })).toBeNull();
    expect(screen.queryByText("camelrun/default")).toBeNull();
  });

  it("never fetches account models while the scoped catalog is pending or failed", async () => {
    const scoped = Promise.withResolvers<Response>();
    renderSessionTabs("/settings", "idle", { keyScope: "research" }, scoped.promise);
    const modelReads = () => vi.mocked(fetch).mock.calls.map(([path]) => String(path))
      .filter(path => path.startsWith("/console/v3/models"));
    const expected = ["/console/v3/models?include=unavailable&keyScope=research&limit=100"];
    await screen.findByText("Loading models…");
    expect(modelReads()).toEqual(expected);
    scoped.resolve(Response.json({ error: { message: "Denied" } }, { status: 403 }));
    await screen.findByText("Could not load models for research.");
    expect(modelReads()).toEqual(expected);
    expect(screen.queryByRole("button", { name: /^Use account default/ })).toBeNull();
  });

  it("doesn't offer the account default to an agent whose model key set can't run it, and says why", async () => {
    renderSessionTabs("/settings", "idle", { keyScope: "research" });

    const line = await screen.findByText(/^Has a model of its own\. Its model key set/);
    expect(line.textContent).toBe("Has a model of its own. Its model key set research has no Azure key, so it can't use the account default (azure/gpt-6.1-terra).");
    expect(screen.queryByRole("button", { name: /^Use account default/ })).toBeNull();
  });

  it("switches an agent with its own model to the account default on Save", async () => {
    const writes = renderSessionTabs("/settings");

    expect(await screen.findByText("Has a model of its own.")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Use account default (azure/gpt-6.1-terra)" }));
    await waitFor(() => expect(screen.getByLabelText("Model").textContent).toBe("Account default (azure/gpt-6.1-terra)"));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(writes.some(write => write.startsWith(`PATCH ${agentApi}/model`))).toBe(true));
    const patch = writes.find(write => write.startsWith(`PATCH ${agentApi}/model`))!;
    expect(JSON.parse(patch.slice(patch.indexOf("{")))).toMatchObject({ model: "camelrun/default", expectedModel: agent.model });
  });

  it("shows the github MCP server in the read-only Also connected list", async () => {
    renderSessionTabs("/settings");

    const heading = await screen.findByText("Also connected");
    const connected = within(heading.parentElement!.parentElement!);
    const item = within(connected.getByRole("listitem"));
    expect(item.getByText("github")).toBeTruthy();
    expect(item.getByText("MCP server · mcp.example")).toBeTruthy();
    expect(item.queryByRole("button")).toBeNull();
    expect(item.queryByRole("textbox")).toBeNull();
  });

  it("offers the call that runs this session from code, in the … menu", async () => {
    renderSessionTabs();
    fireEvent.click(await screen.findByRole("button", { name: "More actions for support-triage" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Call from code/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "Call support-triage from code" }));
    const code = dialog.getByRole("tabpanel", { name: "curl" }).querySelector("pre code")!.textContent!;
    expect(code).toContain("AGENT=http://localhost:3000/v2/agents/support-triage");
    expect(code).toContain(`curl -sS $AGENT/runs -H "$AUTH" -H "$JSON" \\\n  -d '{"prompt": "Say hello.", "wait": true}'`);
    expect(dialog.getByRole("link", { name: "API keys" }).getAttribute("href")).toBe("/console/api-keys");
  });

  it("deletes the session after confirmation from the header menu and returns to the list", async () => {
    const writes = renderSessionTabs();

    fireEvent.click(await screen.findByRole("button", { name: "More actions for support-triage" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Delete session/ }));
    const dialog = within(await screen.findByRole("alertdialog", { name: "Delete support-triage?" }));
    expect(writes).toStrictEqual([]);
    fireEvent.click(dialog.getByRole("button", { name: "Delete session" }));

    await waitFor(() => expect(location.pathname).toBe("/console/sessions"));
    expect(writes).toStrictEqual(["DELETE /console/v2/agents/agt_1"]);
  });
});
