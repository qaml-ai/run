import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentDetail, Billing, RunRecord, StoredMessage } from "@/lib/api";
import { BillingContext } from "@/lib/billing-context";
import { FOLLOW_DEFAULT } from "@/lib/default-model";
import { AgentPage } from "@/pages/agent";
import { CHAT_STARTERS, ConsoleAgentChat } from "@/pages/agent-chat";
import { errorLabel, isCreditErrorCode, sanitizeErrorSummary } from "@/pages/agent/errors";

const agentApi = "/console/v2/agents/agt_1";
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const connected = () => new Response(": connected\n\n", { headers: { "Content-Type": "text/event-stream" } });

const run = (id: string, patch: Partial<RunRecord> = {}): RunRecord => ({
  id, agentId: "agt_1", idempotencyKey: null, startedAt: Date.now() - 60_000, endedAt: Date.now() - 50_000, status: "completed",
  text: "", output: null, batchedInto: null, inputs: [], toolCalls: [], filesChanged: [],
  usage: { inputTokens: 1200, outputTokens: 300, costUsd: 0.0213, vmMs: 0 }, error: null, ...patch,
});
const message = (seq: number, runId: string, role: StoredMessage["role"], content: StoredMessage["content"]): StoredMessage =>
  ({ seq, runId, role, content, tokensEst: 1, createdAt: seq });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

describe("agent header follows a run's start (O08)", () => {
  it("says Running as soon as the stream says a run started, without waiting for its poll", async () => {
    const agent = {
      id: "agt_1", key: "support-triage", tenantId: "t", model: "anthropic/claude-sonnet-4-5", instructions: "", tools: [], mcpServers: [],
      builtins: [], queue: { mode: "each", windowMs: 0 }, repoId: null, lineage: null, branch: "refs/heads/main", spendLimitUsd: 5,
      idleTtlSeconds: 60, dreaming: { enabled: false, idleSeconds: 600 }, status: "idle", activeRunId: null, messageCount: 0,
      lastRun: null, createdAt: 1, updatedAt: 1,
    } as AgentDetail;
    let status: AgentDetail["status"] = "idle";
    let push: (event: object) => void = () => {};
    const encoder = new TextEncoder();
    const fetchMock = vi.fn(async (path: string) => {
      if (path === agentApi) return json({ ...agent, status, activeRunId: status === "running" ? "run_live" : null });
      if (path === `${agentApi}/runs`) return json({ cursor: 1, activeRunId: null, runs: [] });
      if (path.startsWith(`${agentApi}/history`)) return json({ messages: [], compaction: null });
      if (path === `${agentApi}/inputs`) return json({ runs: [] });
      if (path.startsWith(`${agentApi}/events?`)) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(": connected\n\n"));
            push = event => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          },
        }), { headers: { "Content-Type": "text/event-stream" } });
      }
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    history.replaceState(null, "", "/console/agents/agt_1");

    render(<AgentPage id="agt_1" />);
    expect(await screen.findByText("Idle")).toBeTruthy();
    await waitFor(() => expect(fetchMock.mock.calls.some(([p]) => String(p).startsWith(`${agentApi}/events?`))).toBe(true));
    const reads = () => fetchMock.mock.calls.filter(([p]) => p === agentApi).length;
    const before = reads();

    // A run starts (from this tab, a schedule or code): the agent is running, and the stream says so.
    status = "running";
    push({ seq: 2, runId: "run_live", type: "run_started", data: { runId: "run_live" }, createdAt: Date.now() });

    // The header polls every 20 s while idle; this lands well inside findBy's 1 s.
    expect(await screen.findByText("Running")).toBeTruthy();
    expect(screen.queryByText("Idle")).toBeNull();
    expect(reads()).toBeGreaterThan(before);
  });

  it("asks the page to reload the agent when a run starts or resumes", async () => {
    const encoder = new TextEncoder();
    const events = [
      { seq: 2, runId: "run_1", type: "run_started", data: {}, createdAt: 2 },
      { seq: 3, runId: "run_1", type: "run_resumed", data: {}, createdAt: 3 },
    ];
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === `${agentApi}/runs`) return json({ cursor: 1, activeRunId: null, runs: [] });
      if (path.startsWith(`${agentApi}/history`)) return json({ messages: [], compaction: null });
      if (path === `${agentApi}/inputs`) return json({ runs: [] });
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (const event of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        },
      }), { headers: { "Content-Type": "text/event-stream" } });
    }));
    const changed = vi.fn();

    render(<ConsoleAgentChat agentId="agt_1" repoId={null} branch="refs/heads/main" onAgentChanged={changed} />);

    await waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
  });
});

it("shows an idle agent's queued prompt until the stream reports run_started", async () => {
  const queued = run("run_queued", { status: "queued", queuedAt: Date.now(), endedAt: undefined });
  let sent = false;
  let events: ReadableStreamDefaultController<Uint8Array>;
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path === `${agentApi}/runs`) {
      if (init?.method === "POST") {
        sent = true;
        return Response.json(queued, { status: 202 });
      }
      return json({ cursor: 1, activeRunId: null, runs: sent ? [queued] : [] });
    }
    if (path.startsWith(`${agentApi}/history`)) return json({ messages: [], compaction: null });
    if (path === `${agentApi}/inputs`) return json({ runs: [] });
    if (path.startsWith(`${agentApi}/events?`)) {
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { events = controller; },
      }), { headers: { "Content-Type": "text/event-stream" } });
    }
    return json({});
  }));

  render(<ConsoleAgentChat agentId="agt_1" repoId={null} branch="refs/heads/main" />);
  fireEvent.click(await screen.findByRole("button", { name: CHAT_STARTERS[0] }));
  expect(await screen.findByText("Queued…")).toBeTruthy();
  expect(screen.queryByText(/Working…/)).toBeNull();

  const event = { seq: 2, runId: queued.id, type: "run_started", data: {}, createdAt: Date.now() };
  events!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
  expect(await screen.findByText("Working…")).toBeTruthy();
  expect(screen.queryByText("Queued…")).toBeNull();
  expect(screen.queryByText(/more queued/)).toBeNull();
});

describe("empty chat suggestions (O09)", () => {
  it("offers first messages that suit any agent, never its own instructions, and sends the one you pick", async () => {
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (path === `${agentApi}/runs`) {
        if (init?.method === "POST") {
          sent.push(JSON.parse(String(init.body)));
          return json(run("run_new", { status: "running" }));
        }
        return json({ cursor: 1, activeRunId: null, runs: [] });
      }
      if (path.startsWith(`${agentApi}/history`)) return json({ messages: [], compaction: null });
      if (path === `${agentApi}/inputs`) return json({ runs: [] });
      if (path.startsWith(`${agentApi}/events?`)) return connected();
      return json({});
    }));

    render(<ConsoleAgentChat agentId="agt_1" repoId={null} branch="refs/heads/main" />);

    const empty = (await screen.findByText("Start a conversation")).parentElement!;
    const starters = within(empty).getAllByRole("button").map(button => button.textContent);
    expect(starters).toStrictEqual(CHAT_STARTERS);
    expect(empty.textContent).not.toContain("triage");
    expect(empty.textContent).not.toContain("Help me get started");

    fireEvent.click(within(empty).getByRole("button", { name: CHAT_STARTERS[0] }));
    await waitFor(() => expect(sent).toStrictEqual([{ prompt: CHAT_STARTERS[0], whileRunning: "queue", wait: false }]));
  });
});

describe("each finished reply's cost and run (O11)", () => {
  function stubChat(runs: RunRecord[], messages: StoredMessage[]) {
    const fetchMock = vi.fn(async (path: string) => {
      if (path === `${agentApi}/runs`) return json({ cursor: 1, activeRunId: runs.find(r => r.status === "running")?.id ?? null, runs });
      if (path === `${agentApi}/history?before=latest&limit=200`) return json({ messages, compaction: null });
      if (path === `${agentApi}/inputs`) return json({ runs: [] });
      if (path.startsWith(`${agentApi}/events?`)) return connected();
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("puts one line under each finished run's last reply: its cost, and a link that opens the run", async () => {
    const fetchMock = stubChat(
      [run("run_1"), run("run_2", { usage: { inputTokens: 80, outputTokens: 20, costUsd: 0.0021, vmMs: 0 } }), run("run_3", { status: "running", endedAt: undefined })],
      [
        message(1, "run_1", "user", { text: "Triage ticket 48213" }),
        message(2, "run_1", "assistant", { text: "", toolCalls: [{ id: "tc_1", name: "read_file", args: { path: "rules.json" } }] }),
        message(3, "run_1", "tool", { toolCallId: "tc_1", text: "{}" }),
        message(4, "run_1", "assistant", { text: "Billing, high priority." }),
        message(5, "run_2", "user", { text: "Hold it for review" }),
        message(6, "run_2", "assistant", { text: "Held." }),
        message(7, "run_3", "user", { text: "And the queue?" }),
        message(8, "run_3", "assistant", { text: "Fourteen open so far" }),
      ],
    );

    const { container } = render(<ConsoleAgentChat agentId="agt_1" repoId={null} branch="refs/heads/main" />);

    await screen.findByText("Billing, high priority.");
    const links = await screen.findAllByRole("link", { name: "Open run" });
    // Once per finished run, never for the one still running.
    expect(links.map(link => link.getAttribute("href"))).toStrictEqual([
      "/console/agents/agt_1/runs?run=run_1",
      "/console/agents/agt_1/runs?run=run_2",
    ]);
    const lines = [...container.querySelectorAll("[data-run-line]")];
    expect(lines.map(line => line.getAttribute("data-run-line"))).toStrictEqual(["run_1", "run_2"]);
    // Two decimals; a cost under a cent says so.
    expect(lines[0]!.textContent).toContain("$0.02");
    expect(lines[1]!.textContent).toContain("<$0.01");
    // The line follows the run's last reply, not its tool call.
    const reply = screen.getByText("Billing, high priority.");
    expect(reply.compareDocumentPosition(lines[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(lines[0]!.compareDocumentPosition(screen.getByText("Hold it for review")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // No request beyond the snapshot the chat already reads, and its stream.
    const paths = new Set(fetchMock.mock.calls.map(([p]) => String(p).replace(/\?.*$/, "")));
    expect([...paths].sort()).toStrictEqual([`${agentApi}/events`, `${agentApi}/history`, `${agentApi}/inputs`, `${agentApi}/runs`]);
  });

  it("leaves the link to the failed-run alert when the latest run failed with a reply", async () => {
    stubChat(
      [run("run_1"), run("run_2", { startedAt: Date.now() - 10_000, status: "failed", error: { code: "model_error", message: "overloaded" } })],
      [
        message(1, "run_1", "user", { text: "First" }),
        message(2, "run_1", "assistant", { text: "First reply" }),
        message(3, "run_2", "user", { text: "Second" }),
        message(4, "run_2", "assistant", { text: "Partial second reply" }),
      ],
    );

    const { container } = render(<ConsoleAgentChat agentId="agt_1" repoId={null} branch="refs/heads/main" />);

    expect(await screen.findByText(/The last run failed/)).toBeTruthy();
    expect(screen.getByText("Model error: overloaded")).toBeTruthy();
    expect([...container.querySelectorAll("[data-run-line]")].map(line => line.getAttribute("data-run-line"))).toStrictEqual(["run_1"]);
    expect(screen.getAllByRole("link", { name: "Open run" }).map(link => link.getAttribute("href"))).toStrictEqual([
      "/console/agents/agt_1/runs?run=run_1",
      "/console/agents/agt_1/runs?run=run_2",
    ]);
  });

  it("shows no line for a reply whose run the runs list no longer includes", async () => {
    stubChat([], [
      message(1, "run_old", "user", { text: "Old question" }),
      message(2, "run_old", "assistant", { text: "Old answer" }),
    ]);

    const { container } = render(<ConsoleAgentChat agentId="agt_1" repoId={null} branch="refs/heads/main" />);

    expect(await screen.findByText("Old answer")).toBeTruthy();
    expect(container.querySelector("[data-run-line]")).toBeNull();
    expect(screen.queryByRole("link", { name: "Open run" })).toBeNull();
  });

  it("does not re-evaluate past tool call arguments while typing or streaming SSE deltas", async () => {
    let push: (event: object) => void = () => {};
    const encoder = new TextEncoder();
    const fetchMock = vi.fn(async (path: string) => {
      if (path === `${agentApi}/runs`) return json({ cursor: 1, activeRunId: null, runs: [run("run_1")] });
      if (path === `${agentApi}/history?before=latest&limit=200`) {
        return json({
          messages: [
            message(1, "run_1", "user", { text: "Check rules" }),
            message(2, "run_1", "assistant", { text: "", toolCalls: [{ id: "tc_1", name: "read_file", args: { path: "rules.json" } }] }),
            message(3, "run_1", "tool", { toolCallId: "tc_1", text: "{}" }),
            message(4, "run_1", "assistant", { text: "Checked." }),
          ],
          compaction: null,
        });
      }
      if (path === `${agentApi}/inputs`) return json({ runs: [] });
      if (path.startsWith(`${agentApi}/events?`)) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(": connected\n\n"));
            push = event => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          },
        }), { headers: { "Content-Type": "text/event-stream" } });
      }
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<ConsoleAgentChat agentId="agt_1" repoId={null} branch="refs/heads/main" />);
    await screen.findByText("read_file");
    await waitFor(() => expect(fetchMock.mock.calls.some(([p]) => String(p).startsWith(`${agentApi}/events?`))).toBe(true));

    const textbox = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    const stringify = vi.spyOn(JSON, "stringify");
    for (const draft of ["h", "he", "hel", "hell", "hello"]) {
      fireEvent.change(textbox, { target: { value: draft } });
    }
    push({ seq: 2, runId: "run_live", type: "run_started", data: {}, createdAt: 1 });
    for (const delta of ["w", "o", "r", "l", "d"]) {
      push({ seq: 3, runId: "run_live", type: "text_delta", data: { delta }, createdAt: 2 });
    }

    expect(await screen.findByText("world")).toBeTruthy();
    push({ seq: 4, runId: "run_live", type: "text_reset", data: { text: "recovered" }, createdAt: 3 });
    push({ seq: 5, runId: "run_live", type: "text_delta", data: { delta: " answer" }, createdAt: 4 });
    expect(await screen.findByText("recovered answer")).toBeTruthy();
    expect(textbox.value).toBe("hello");
    expect(stringify.mock.calls.filter(([arg]) => (arg as { path?: string } | undefined)?.path === "rules.json")).toHaveLength(0);
    stringify.mockRestore();
  });
});

describe("chat failure recovery", () => {
  const starter: Billing = {
    balanceUsd: 0, starterCreditUsd: 1, starterCreditModel: "azure/gpt-6-luna",
    monthlyCapUsd: 10, busyAgents: { busy: 0, limit: 2 }, usage: [],
  };
  const chat = { agentId: "agt_1", agentModel: "anthropic/claude-sonnet", repoId: "repo_1", branch: "refs/heads/main" };
  const creditError = { code: "insufficient_credits", message: "Tenant has no credit. Try BYOK." };
  const failed = run("run_failed", { status: "failed", error: creditError });
  const attachment = { path: "uploads/ticket.txt", commit: "commit_1", contentType: "text/plain", size: 6 };
  const prompt = "Review the ticket";
  const textbox = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
  const send = (text = prompt) => {
    fireEvent.change(textbox(), { target: { value: text } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
  };
  const reject = (status: number, error: object) => Response.json({ error }, { status });

  function mockChat({ runs = [], messages = [], sendResponses = [], switchResponse }: {
    runs?: RunRecord[];
    messages?: StoredMessage[];
    sendResponses?: Response[];
    switchResponse?: Response;
  } = {}) {
    const calls: string[] = [];
    const sent: unknown[] = [];
    const changed = vi.fn(async () => { await Promise.resolve(); calls.push("reload"); });
    let events: ReadableStreamDefaultController<Uint8Array>;
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === `${agentApi}/runs` && init?.method === "POST") {
        calls.push("send");
        sent.push(JSON.parse(String(init.body)));
        return sendResponses.shift() ?? json(run("run_new", { status: "running" }));
      }
      if (path === `${agentApi}/model` && init?.method === "PATCH") {
        calls.push("patch");
        return switchResponse ?? json({});
      }
      if (path === "/console/v2/repos/repo_1/write") {
        calls.push("upload");
        return json({ commit: "commit_1" });
      }
      if (path === `${agentApi}/runs`) return json({ cursor: 1, activeRunId: null, runs });
      if (path.startsWith(`${agentApi}/history?`)) return json({ messages, compaction: null });
      if (path === `${agentApi}/inputs`) return json({ runs: [] });
      if (path.startsWith(`${agentApi}/events?`)) {
        return new Response(new ReadableStream<Uint8Array>({ start(controller) { events = controller; } }));
      }
      throw new Error(`Unexpected request: ${init?.method} ${path}`);
    });
    vi.stubGlobal("fetch", fetch);
    const push = (type: string) => events.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type, seq: 2, runId: "run_new", data: {} })}\n\n`));
    return { fetch, calls, sent, changed, push };
  }

  it("switches a failed default-following agent, waits for the reload and retries its transcript with attachments", async () => {
    const { fetch, calls, sent, changed } = mockChat({
      runs: [failed],
      messages: [message(1, "old", "user", { text: "Earlier" }), message(2, failed.id, "user", { text: prompt, files: [attachment] })],
    });
    render(<BillingContext value={{ billing: starter, canAddCredit: true }}>
      <ConsoleAgentChat {...chat} agentModel={FOLLOW_DEFAULT} effectiveModel={chat.agentModel} onAgentChanged={changed} />
    </BillingContext>);
    const alert = await screen.findByRole("alert");
    expect(alert.querySelector("[data-slot=alert-title]")?.textContent).toBe("anthropic/claude-sonnet needs paid credit or your own model key");
    expect(alert.querySelector("[data-slot=alert-description]")?.textContent).toBe(
      "Your starter credit only covers azure/gpt-6-luna. Switch this agent to it, add credit, or add an Anthropic key.",
    );
    expect(screen.getByRole("link", { name: "add an Anthropic key" }).getAttribute("href")).toBe("/console/models?addKey=anthropic");
    expect(screen.getByRole("link", { name: "Add credit" }).getAttribute("href")).toBe("/console/settings/billing?add=credit");
    expect(screen.getByRole("link", { name: "Open run" }).getAttribute("href")).toBe("/console/agents/agt_1/runs?run=run_failed");
    fireEvent.click(screen.getByRole("button", { name: "Switch & retry" }));
    await waitFor(() => expect(calls).toEqual(["patch", "reload", "send"]));
    expect(fetch).toHaveBeenCalledWith(`${agentApi}/model`, expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ model: "azure/gpt-6-luna", expectedModel: FOLLOW_DEFAULT }),
    }));
    expect(sent).toEqual([{ prompt, whileRunning: "queue", wait: false, files: [attachment] }]);
    expect(await screen.findByText("Switched this agent to azure/gpt-6-luna.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/^Switched this agent/)).toBeNull();
  });

  it("restores a rejected draft and retries its existing upload once using the 402's starter model without a billing read", async () => {
    const { fetch, calls, sent, changed } = mockChat({
      runs: [run("old", { status: "failed", error: { code: "model_error", message: "Earlier problem" } })],
      messages: [message(1, "old", "user", { text: "Previous prompt", files: [attachment] })],
      sendResponses: [reject(402, { ...creditError, starterCreditModel: "azure/custom" })],
    });
    const { container } = render(<ConsoleAgentChat {...chat} onAgentChanged={changed} />);
    await screen.findByText(/The last run failed/);
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File(["report"], "report.txt", { type: "text/plain" })] } });
    send();
    const retry = await screen.findByRole("button", { name: "Switch & retry" });
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(textbox().value).toBe(prompt);
    expect(screen.getByRole("button", { name: "Remove report.txt" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Your starter credit only covers azure/custom.");
    fireEvent.click(retry);
    await waitFor(() => expect(calls).toEqual(["upload", "send", "patch", "reload", "send"]));
    expect(fetch).toHaveBeenCalledWith(`${agentApi}/model`, expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ model: "azure/custom", expectedModel: chat.agentModel }),
    }));
    expect(sent[0]).toEqual({ prompt, whileRunning: "queue", wait: false, files: [
      { path: expect.stringMatching(/^uploads\/\d+-report\.txt$/), commit: "commit_1", contentType: "text/plain" },
    ] });
    expect(sent[1]).toEqual(sent[0]);
    expect(textbox().value).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(fetch.mock.calls.some(([path]) => path === "/console/v2/billing")).toBe(false);
  });

  it("uses the server's starter hint while the account default and billing are loading", async () => {
    mockChat({ sendResponses: [reject(402, { ...creditError, starterCreditModel: "azure/gpt-6-luna" })] });
    render(<ConsoleAgentChat {...chat} agentModel={FOLLOW_DEFAULT} />);
    await screen.findByText("Start a conversation");
    send();
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("This model needs paid credit or your own model key")).toBeTruthy();
    expect(within(alert).getByRole("link", { name: "add a model key" }).getAttribute("href")).toBe("/console/models");
    expect(within(alert).getByRole("button", { name: "Switch & retry" })).toBeTruthy();
  });

  it("uses the last submitted prompt when the failed run hasn't written its history yet", async () => {
    const runs: RunRecord[] = [];
    const { sent, push } = mockChat({ runs });
    render(<ConsoleAgentChat {...chat} billing={starter} />);
    await screen.findByText("Start a conversation");
    send();
    await waitFor(() => expect(textbox().disabled).toBe(false));
    runs.push({ ...failed, id: "run_new" });
    push("run_failed");
    fireEvent.click(await screen.findByRole("button", { name: "Switch & retry" }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({ prompt, whileRunning: "queue", wait: false });
  });

  it("keeps the alert and draft after a failed switch, without reloading or resending", async () => {
    const { changed, calls } = mockChat({
      sendResponses: [reject(402, creditError)],
      switchResponse: reject(409, { code: "agent_busy", message: "A run is in progress." }),
    });
    render(<ConsoleAgentChat {...chat} billing={starter} onAgentChanged={changed} />);
    await screen.findByText("Start a conversation");
    send();
    fireEvent.click(await screen.findByRole("button", { name: "Switch & retry" }));
    expect(await screen.findByText("Couldn't switch model: A run is in progress.")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Switch & retry" }).disabled).toBe(false);
    expect(textbox().value).toBe(prompt);
    expect(calls).toEqual(["send", "patch"]);
  });

  it("lets a member retry a rejected Google model with the starter model and links to Gemini", async () => {
    const { calls, sent, changed } = mockChat({ sendResponses: [reject(402, creditError)] });
    const reloadBilling = vi.fn();
    render(<BillingContext value={{ billing: starter, canAddCredit: false, reloadBilling }}>
      <ConsoleAgentChat {...chat} agentModel="google/gemini-3.5-pro" onAgentChanged={changed} />
    </BillingContext>);
    await screen.findByText("Start a conversation");
    send();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("ask an admin to add credit, or add a Google Gemini key.");
    expect(within(alert).getByRole("link").getAttribute("href")).toBe("/console/models?addKey=gemini");
    fireEvent.click(screen.getByRole("button", { name: "Switch & retry" }));
    await waitFor(() => expect(calls).toEqual(["send", "patch", "reload", "send"]));
    expect(reloadBilling).toHaveBeenCalledOnce();
    expect(sent[1]).toEqual(sent[0]);
  });

  it.each([
    { code: "insufficient_balance", billing: { ...starter, starterCreditUsd: 0 }, keyScope: undefined },
    { code: "insufficient_credit", billing: starter, keyScope: "customer" },
  ])("offers credit and keys with the run link for $code when switching cannot help", async ({ code, billing, keyScope }) => {
    mockChat({ runs: [{ ...failed, error: { ...creditError, code } }] });
    render(<ConsoleAgentChat {...chat} billing={billing} keyScope={keyScope} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Out of credit");
    expect(alert.textContent).toContain("Add credit or add an Anthropic key to keep running.");
    expect(alert.textContent).not.toMatch(/Tenant|BYOK|Switch/);
    expect(within(alert).getByRole("link", { name: "Add credit" }).getAttribute("href")).toBe("/console/settings/billing?add=credit");
    expect(within(alert).getByRole("link", { name: "add an Anthropic key" }).getAttribute("href")).toBe("/console/models?addKey=anthropic");
    expect(within(alert).getByRole("link", { name: "Open run" }).getAttribute("href")).toBe("/console/agents/agt_1/runs?run=run_failed");
  });

  it("offers only the model key link on a member's synchronous out-of-credit error on the starter model", async () => {
    mockChat({ sendResponses: [reject(402, creditError)] });
    render(<BillingContext value={{ billing: starter, canAddCredit: false }}>
      <ConsoleAgentChat {...chat} agentModel=" AZURE/GPT-6-LUNA " />
    </BillingContext>);
    await screen.findByText("Start a conversation");
    send();
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Out of credit")).toBeTruthy();
    expect(alert.textContent).toContain("Ask an admin to add credit, or add an Azure key to keep running.");
    expect(alert.textContent).not.toMatch(/Tenant|BYOK|Switch/);
    expect(within(alert).getByRole("link").getAttribute("href")).toBe("/console/models?addKey=azure");
    expect(textbox().value).toBe(prompt);
  });

  it("cleans up the last error and keeps the link to the original run", async () => {
    const error = { code: "tool_error", message: "  Tenant\n needs  BYOK: https://run.camelai.com/console/models  " };
    mockChat({ runs: [{ ...failed, error }] });
    render(<ConsoleAgentChat {...chat} />);
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Tool error: Account needs your own model key")).toBeTruthy();
    expect(within(alert).getByRole("link", { name: "Open run" })).toBeTruthy();
  });

  it("dismisses other send errors on request, editing or a new run, keeping the draft intact", async () => {
    const error = { code: "model_error", message: " Tenant   needs BYOK " };
    const { push } = mockChat({ sendResponses: [reject(400, error), reject(400, error), reject(400, error)] });
    render(<ConsoleAgentChat {...chat} />);
    await screen.findByText("Start a conversation");
    send();
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Couldn't send message")).toBeTruthy();
    expect(within(alert).getByText("Account needs your own model key")).toBeTruthy();
    fireEvent.click(within(alert).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(textbox().value).toBe(prompt);
    send();
    await screen.findByRole("alert");
    fireEvent.change(textbox(), { target: { value: "Revised" } });
    expect(screen.queryByRole("alert")).toBeNull();
    send("Revised");
    await screen.findByRole("alert");
    push("run_started");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(textbox().value).toBe("Revised");
  });

  it("keeps uploaded attachments through a draft edit after a rejected send", async () => {
    const { calls, sent } = mockChat({ sendResponses: [reject(400, { code: "tool_error", message: "Tool error." })] });
    const { container } = render(<ConsoleAgentChat {...chat} />);
    await screen.findByText("Start a conversation");
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File(["text"], "example.txt")] } });
    send();
    expect(within(await screen.findByRole("alert")).getByText("Tool error")).toBeTruthy();
    send("Updated prompt");
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(calls).toEqual(["upload", "send", "send"]);
    expect(sent[0]).toMatchObject({ prompt, files: [{ commit: "commit_1" }] });
    expect(sent[1]).toEqual({ ...(sent[0] as object), prompt: "Updated prompt" });
  });

  it("recognizes credit codes, sanitizes jargon and truncates at a word boundary", () => {
    for (const code of ["insufficient_credits", "insufficient_credit", "insufficient_balance"]) {
      expect(errorLabel(code)).toBe("Out of credit");
      expect(isCreditErrorCode(code)).toBe(true);
    }
    expect(isCreditErrorCode("spend_limit_exceeded")).toBe(false);
    expect(sanitizeErrorSummary("Tenant needs a Provider Key. Try BYOK for this tenant."))
      .toBe("Account needs a model key. Try your own model key for this account.");
    expect(sanitizeErrorSummary(" https://run.camelai.com/console/ ")).toBeUndefined();
    expect(sanitizeErrorSummary("word ".repeat(40))).toBe("word ".repeat(36).trimEnd() + "…");
  });
});
