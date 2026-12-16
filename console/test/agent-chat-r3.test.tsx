import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentDetail, RunRecord, StoredMessage } from "@/lib/api";
import { AgentPage } from "@/pages/agent";
import { CHAT_STARTERS, ConsoleAgentChat } from "@/pages/agent-chat";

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
