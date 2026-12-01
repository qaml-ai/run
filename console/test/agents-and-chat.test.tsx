import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentsPage } from "../web/pages/agents";
import { ConsoleAgentChat } from "../web/pages/agent-chat";

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

function stubAgentList() {
  const idle = {
    id: "agt_idle", key: "queue-reviewer", model: "azure/gpt-6.2-sol", repoId: null, branch: "refs/heads/main",
    definition: null, running: false, createdAt: 1, updatedAt: 2,
  };
  const running = { ...idle, id: "agt_running", key: "queue-worker", running: true };
  const recent = { ...idle, id: "agt_recent", key: "digest-writer", definition: "digest", updatedAt: 5 };
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/console/v2/agents") return json({ agents: [idle, running, recent] });
    if (path === "/console/v2/agents/agt_idle/history?before=latest&limit=6") {
      return json({
        messages: [{
          seq: 1, runId: "run_1", role: "assistant", tokensEst: 15, createdAt: 2,
          content: { text: "Current queue:\n\n| Queue | Open |\n|---|---|\n| billing | 14 |\n\nAll good." },
        }],
      });
    }
    if (path === "/console/v2/agents/agt_running/history?before=latest&limit=6") return json({ messages: [] });
    if (path === "/console/v2/agents/agt_recent/history?before=latest&limit=6") return json({ messages: [] });
    if (path === "/console/v2/models") return json([]);
    if (path === "/console/v2/definitions") return json({ definitions: [] });
    if (path === "/console/v2/repos") return json({ repos: [] });
    return json({});
  }));
}

describe("v2 agents & streaming chat", () => {
  it("lists agents from /console/v2/agents and loads previews from /history", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/console/v2/agents") {
          return json({
            agents: [
              { id: "agt_1", key: "code-reviewer", model: "azure/gpt-6.2-sol", repoId: "repo_1", branch: "refs/heads/main", definition: "reviewer", running: false, createdAt: 1, updatedAt: Date.now() },
            ],
          });
        }
        if (path.includes("/history")) {
          return json({
            messages: [{ seq: 1, runId: "run_1", role: "assistant", content: { text: "LGTM on PR #42" }, tokensEst: 10, createdAt: 2 }],
            compaction: null,
            nextAfter: 1,
          });
        }
        return json({});
      }),
    );

    render(<AgentsPage />);
    expect(await screen.findByText("code-reviewer")).toBeTruthy();
    expect(await screen.findByText("LGTM on PR #42")).toBeTruthy();
  });

  it("keeps prose and drops table cells from agent previews", async () => {
    stubAgentList();
    render(<AgentsPage />);

    const idle = within(await screen.findByRole("row", { name: /queue-reviewer/ }));
    expect(await idle.findByText("Current queue: All good.")).toBeTruthy();
    expect(idle.queryByText(/billing/)).toBeNull();
  });

  it("lists running agents first, then the most recently active", async () => {
    stubAgentList();
    render(<AgentsPage />);

    await screen.findByRole("row", { name: /queue-reviewer/ });
    const names = [...document.querySelectorAll("tbody [data-slot=table-name]")].map(name => name.textContent);
    expect(names).toEqual(["queue-worker", "digest-writer", "queue-reviewer"]);
  });

  it("says Not running for an agent that isn't running and links a definition to its edit sheet", async () => {
    stubAgentList();
    render(<AgentsPage />);

    const recent = within(await screen.findByRole("row", { name: /digest-writer/ }));
    expect(recent.getByText("Not running")).toBeTruthy();
    expect(recent.getByRole("link", { name: "digest" }).getAttribute("href")).toBe("/console/definitions?edit=digest");
    // No definition: a muted dash, read as "None".
    expect(within(screen.getByRole("row", { name: /queue-reviewer/ })).getByText("None")).toBeTruthy();
  });

  it("names the row menu's delete Delete agent", async () => {
    stubAgentList();
    render(<AgentsPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Actions for queue-reviewer" }));
    expect(await screen.findByRole("menuitem", { name: "Delete agent" })).toBeTruthy();
  });

  it("marks running agents and filters out idle agents when Running is selected", async () => {
    stubAgentList();
    render(<AgentsPage />);

    const idle = within(await screen.findByRole("row", { name: /queue-reviewer/ }));
    const running = within(screen.getByRole("row", { name: /queue-worker/ }));
    expect(idle.queryByText("Running")).toBeNull();
    expect(running.getAllByText("Running").length).toBeGreaterThan(0);

    const filter = within(screen.getByRole("group", { name: "Show" }));
    fireEvent.click(filter.getByRole("button", { name: /^Running/ }));

    expect(screen.queryByRole("link", { name: "queue-reviewer" })).toBeNull();
    expect(screen.getByRole("link", { name: "queue-worker" })).toBeTruthy();
  });

  it("opens a New agent sheet with a Name field", async () => {
    stubAgentList();
    render(<AgentsPage />);

    fireEvent.click(await screen.findByRole("button", { name: "New agent" }));

    const sheet = within(await screen.findByRole("dialog", { name: "New agent" }));
    expect(sheet.getByRole("textbox", { name: "Name" })).toBeTruthy();
  });

  it("loads chat history, displays pending approval input, and sends prompts to /v2/agents/:id/runs", async () => {
    const encoder = new TextEncoder();
    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`: connected\n\n`));
        controller.enqueue(
          encoder.encode(
            `id: 2\nevent: text_delta\ndata: ${JSON.stringify({ seq: 2, runId: "run_2", type: "text_delta", data: { delta: "Streaming hello!" }, createdAt: 3 })}\n\n`,
          ),
        );
      },
    });

    let answered = false;
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.includes("/events?")) {
        return new Response(sseBody, { headers: { "Content-Type": "text/event-stream" } });
      }
      if (path.includes("/history")) {
        return json({
          messages: [{ seq: 1, runId: "run_1", role: "user", content: { text: "Initial question" }, tokensEst: 5, createdAt: 1 }],
          compaction: null,
          nextAfter: 1,
        });
      }
      if (path.endsWith("/runs") && (!init?.method || init.method === "GET")) {
        return json({ cursor: 1, activeRunId: null, runs: [] });
      }
      if (path.endsWith("/inputs")) {
        if (answered) return json({ runs: [] });
        return json({
          runs: [
            {
              id: "run_1",
              agentId: "agt_1",
              status: "input_required",
              inputs: [
                { id: "inp_1", runId: "run_1", toolCallId: "tc_1", kind: "approval", prompt: { tool: "deploy_prod" }, status: "pending", expiresAt: Date.now() + 60000 },
              ],
            },
          ],
        });
      }
      if (path.endsWith("/runs") && init?.method === "POST") {
        return json({ id: "run_2", agentId: "agt_1", status: "running", text: "", inputs: [], toolCalls: [], filesChanged: [], usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0 }, error: null });
      }
      if (path.endsWith("/inputs/inp_1") && init?.method === "POST") {
        answered = true;
        return json({ id: "run_1", status: "running" });
      }
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<ConsoleAgentChat agentId="agt_1" repoId={null} branch="refs/heads/main" />);

    expect(await screen.findByText("Initial question")).toBeTruthy();
    expect(await screen.findByText("Streaming hello!")).toBeTruthy();
    expect(await screen.findByText("deploy_prod")).toBeTruthy();
    expect(screen.getByText(/wants to run/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([p, init]) => String(p).endsWith("/inputs/inp_1") && init?.method === "POST")).toBe(true),
    );
    // The card goes, and the transcript keeps what you decided.
    expect((await screen.findByText(/You approved/)).textContent).toBe("You approved deploy_prod");
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();

    const textarea = screen.getByLabelText("Message");
    fireEvent.change(textarea, { target: { value: "Follow-up prompt" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([p, init]) => String(p).endsWith("/v2/agents/agt_1/runs") && init?.method === "POST")).toBe(true),
    );
  });

  it("leaves a line in the transcript for an approval answered earlier, after its tool call", async () => {
    const agentApi = "/console/v2/agents/agt_1";
    const run = {
      id: "run_1", agentId: "agt_1", status: "completed", startedAt: 1, text: "Merged.",
      inputs: [
        { id: "inp_1", runId: "run_1", toolCallId: "tc_merge", kind: "approval", prompt: { tool: "merge_pull_request" }, status: "answered", expiresAt: 9 },
        { id: "inp_2", runId: "run_1", toolCallId: "tc_deploy", kind: "approval", prompt: {}, status: "denied", expiresAt: 9 },
      ],
    };
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === `${agentApi}/runs`) return json({ cursor: 1, activeRunId: null, runs: [run] });
      if (path === `${agentApi}/history?before=latest&limit=200`) {
        return json({
          messages: [
            { seq: 1, runId: "run_1", role: "user", content: { text: "Merge it" }, tokensEst: 2, createdAt: 1 },
            { seq: 2, runId: "run_1", role: "assistant", content: { text: "", toolCalls: [{ id: "tc_merge", name: "merge_pull_request" }, { id: "tc_deploy", name: "deploy_prod" }] }, tokensEst: 2, createdAt: 2 },
            { seq: 3, runId: "run_1", role: "assistant", content: { text: "Merged, and left the deploy alone." }, tokensEst: 2, createdAt: 3 },
          ],
          compaction: null,
        });
      }
      if (path === `${agentApi}/inputs`) return json({ runs: [] });
      if (path.startsWith(`${agentApi}/events?`)) return new Response(": connected\n\n", { headers: { "Content-Type": "text/event-stream" } });
      return json({});
    }));

    render(<ConsoleAgentChat agentId="agt_1" repoId={null} branch="refs/heads/main" />);

    const approved = await screen.findByText(/You approved/);
    expect(approved.textContent).toBe("You approved merge_pull_request");
    // A request that doesn't name its tool takes the name from the tool call.
    expect(screen.getByText(/You denied/).textContent).toBe("You denied deploy_prod");
    // Both sit after the tool calls and before the reply that followed.
    const reply = screen.getByText("Merged, and left the deploy alone.");
    expect(approved.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("focuses the composer when the chat opens on a desktop", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("pointer: fine"), media: query, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path.endsWith("/runs")) return json({ cursor: 1, activeRunId: null, runs: [] });
      if (path.includes("/history")) return json({ messages: [], compaction: null });
      if (path.endsWith("/inputs")) return json({ runs: [] });
      return new Response(": connected\n\n", { headers: { "Content-Type": "text/event-stream" } });
    }));

    render(<ConsoleAgentChat agentId="agt_1" repoId={null} branch="refs/heads/main" />);

    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message" }));
  });

  it("shows the working status and steers an active run when Interrupt is selected", async () => {
    const agentApi = "/console/v2/agents/agt_1";
    const run = { id: "run_1", agentId: "agt_1", status: "running" };
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (path === `${agentApi}/runs`) {
        if (init?.method === "POST") {
          sent.push(JSON.parse(String(init.body)));
          return json(run);
        }
        return json({ cursor: 1, activeRunId: run.id, runs: [run] });
      }
      if (path === `${agentApi}/history?before=latest&limit=200`) return json({ messages: [], compaction: null });
      if (path === `${agentApi}/inputs`) return json({ runs: [] });
      if (path.startsWith(`${agentApi}/events?`)) {
        return new Response(": connected\n\n", { headers: { "Content-Type": "text/event-stream" } });
      }
      return json({});
    }));

    render(<ConsoleAgentChat agentId="agt_1" repoId={null} branch="refs/heads/main" />);

    const composerMode = within(await screen.findByRole("group", { name: "While it's working" }));
    expect(composerMode.getByRole("button", { name: "Queue", pressed: true })).toBeTruthy();
    expect(screen.getByText("Working…").closest('[role="status"]')).toBeTruthy();
    expect(screen.queryByText("Steer instead")).toBeNull();
    expect(screen.queryByText("Ready")).toBeNull();

    fireEvent.click(composerMode.getByRole("button", { name: "Interrupt" }));
    expect(composerMode.getByRole("button", { name: "Interrupt", pressed: true })).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "Focus on urgent tickets" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(sent).toStrictEqual([{ prompt: "Focus on urgent tickets", whileRunning: "steer", wait: false }]));
  });
});
