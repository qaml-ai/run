import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolPicker } from "@/components/tool-picker";
import type { AgentDetail } from "@/lib/api";
import { TOOLS } from "@/lib/tools";
import { SessionPage } from "@/pages/sessions/session";
import { queueText } from "@/pages/agent/settings";

// Round 3: Settings › Details without what the page already says (O15), and plain words for the queue, the helper
// agent spend limit and the tools (O75).

const agentUrl = "/console/sessions/agt_1";
const agentApi = "/console/v2/agents/agt_1";
const createdAt = Date.parse("2026-11-27T09:00:00Z");
const agent: AgentDetail = {
  id: "agt_22ec0f5a9b48735",
  key: "support-triage",
  tenantId: "tenant_1",
  model: "anthropic/claude-sonnet-4-5",
  builtins: ["files", "web_fetch"],
  spendLimitUsd: 10,
  instructions: "Be brief.",
  mcpServers: [],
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
  messageCount: 14,
  lastRun: null,
  createdAt,
  updatedAt: createdAt,
};

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

function renderSettings(overrides: Partial<AgentDetail> = {}) {
  history.replaceState(null, "", `${agentUrl}/settings`);
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/console/v3/sessions/agt_1") return json({ ...agent, agent: agent.definition, ...overrides });
    if (path === "/console/v3/sessions/agt_1/schedules") return json({ schedules: [] });
    if (path === agentApi) return json({ ...agent, ...overrides });
    if (path === "/console/v2/me") return json({ defaultModel: "azure/gpt-6.1-terra" });
    if (path === "/console/v3/models?limit=100") return json({ models: [], nextCursor: null });
    return json({});
  }));
  render(<SessionPage id="agt_1" tab="settings" />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

/** The Details card's rows, as label: value. */
function details() {
  const card = screen.getByText("Details").closest("[data-slot=card]") as HTMLElement;
  return [...card.querySelectorAll("dl > div")].map(row => `${row.querySelector("dt")?.textContent}: ${row.querySelector("dd")?.textContent}`);
}

it("shows the saved allowlist beside the tool picker", async () => {
  renderSettings({ builtinTools: ["read", "camelrun.decide"] });
  expect(await screen.findByText(/allowlist limits the selected suites to read, camelrun.decide/)).toBeTruthy();
});

it("edits a saved custom size and asks before clearing an incompatible idle timeout", async () => {
  const sandbox = { instanceType: { vcpu: 8, memoryMib: 8192, diskMb: 40000 }, idleTimeoutSeconds: 300, prewarm: "never" };
  renderSettings({ id: "agt_1", sandbox });
  const memory = await screen.findByLabelText<HTMLInputElement>("Memory (MiB)");
  expect(memory.value).toBe("8192");
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  fireEvent.change(memory, { target: { value: "24576" } });
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save changes" });
  expect(save.disabled).toBe(true);
  fireEvent.click(screen.getByRole("checkbox", { name: /Use the default idle timeout.*159 seconds/ }));
  expect(save.disabled).toBe(false);
  fireEvent.click(save);
  await waitFor(() => {
    const put = vi.mocked(fetch).mock.calls.find(([path, init]) => path === "/console/v2/agents/support-triage" && init?.method === "PUT");
    expect(put).toBeDefined();
    expect(JSON.parse(String(put![1]?.body))).toEqual({
      sandbox: { instanceType: { vcpu: 8, memoryMib: 24576, diskMb: 40000 }, idleTimeoutSeconds: null, prewarm: "never" },
    });
  });
});

describe("Settings › Details (O15)", () => {
  it("keeps the agent ID to copy and drops what the page already says: the name and the definition", async () => {
    renderSettings();

    await screen.findByText("Details");
    expect(details()).toEqual([
      "Agent ID: agt_22ec…48735",
      expect.stringMatching(/^Repository: /),
      "While running: New messages wait, one run each",
      "Messages: 14",
      expect.stringMatching(/^Created: Nov 27/),
    ]);
    expect(screen.getByRole("button", { name: "Copy agent ID" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy name" })).toBeNull();
    // The definition is still linked: by the header and the Settings intro, not a third time.
    const links = screen.getAllByRole("link", { name: "support-agent" });
    expect(links.length).toBe(2);
    expect(screen.getByText(/^Started from the/)).toBeTruthy();
  });

  it("opens the agent a session started from, in the new words", async () => {
    renderSettings();

    await screen.findByText("Details");
    const intro = screen.getByText(/^Started from the/);
    expect(intro.textContent).toBe("Started from the support-agent agent. Changes here apply to this session only.");
    expect(within(intro).getByRole("link", { name: "support-agent" }).getAttribute("href")).toBe("/console/agents/support-agent");
  });
});

it("says 'deleted' in plain text when the agent a session started from is gone", async () => {
  const gone = vi.fn(async (path: string) => String(path).includes("/agents/support-agent") && !String(path).includes("agt_")
    ? new Response(JSON.stringify({ error: { code: "definition_not_found", message: "gone" } }), { status: 404, headers: { "Content-Type": "application/json" } })
    : undefined);
  history.replaceState(null, "", `${agentUrl}/settings`);
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    const missing = await gone(path);
    if (missing) return missing;
    if (path === "/console/v3/sessions/agt_1") return json({ ...agent, agent: agent.definition });
    if (path === "/console/v3/sessions/agt_1/schedules") return json({ schedules: [] });
    if (path === agentApi) return json(agent);
    if (path === "/console/v2/me") return json({ defaultModel: "azure/gpt-6.1-terra" });
    if (path === "/console/v3/models?limit=100") return json({ models: [], nextCursor: null });
    return json({});
  }));
  render(<SessionPage id="agt_1" tab="settings" />);
  const intro = await screen.findByText(/^Started from the/);
  await waitFor(() => expect(intro.textContent).toBe("Started from the support-agent agent (deleted). Changes here apply to this session only."));
  expect(within(intro).queryByRole("link")).toBeNull();
});

describe("queueText (O75)", () => {
  it("says what happens to messages sent while the agent runs", () => {
    expect(queueText({ mode: "each", windowMs: 0 })).toBe("New messages wait, one run each");
    expect(queueText({ mode: "batch", windowMs: 0 })).toBe("New messages wait, then run as one");
    expect(queueText({ mode: "batch", windowMs: 2000 })).toBe("New messages wait, then run as one, gathered for 2s");
    expect(queueText({ mode: "batch", windowMs: 1500 })).toBe("New messages wait, then run as one, gathered for 1.5s");
    expect(queueText({ mode: "batch", windowMs: 250 })).toBe("New messages wait, then run as one, gathered for 250ms");
    // The agent gathers for 5 seconds at most, whatever the window says.
    expect(queueText({ mode: "batch", windowMs: 30_000 })).toBe("New messages wait, then run as one, gathered for 5s");
  });
});

describe("Helper agent spend limit (O75)", () => {
  it("names the limit for what it caps, and ties it to the delegate tool as the form has it", async () => {
    renderSettings();

    fireEvent.click(await screen.findByRole("button", { name: "Advanced · helper agent spend limit" }));
    const field = await screen.findByLabelText<HTMLInputElement>("Helper agent spend limit");
    expect(field.value).toBe("10");
    expect(screen.queryByText(/sub-agent/i)).toBeNull();
    expect(screen.getByText(/^It starts helper agents only with the/)).toBeTruthy();

    // Turning delegate on in the form answers the note at once, before Save.
    fireEvent.click(screen.getByRole("button", { name: /^More tools/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /^delegate/ }));
    expect(screen.queryByText(/^It starts helper agents only with the/)).toBeNull();
  });
});

describe("Tool picker words (O75)", () => {
  it("describes every tool in plain words, with no infrastructure or sub-agent jargon", () => {
    for (const tool of TOOLS) {
      expect(tool.description).toMatch(/^[A-Z][^.]*\.$/);
      expect(tool.description).not.toMatch(/sandbox|workspace|sub-agent|script(s)? that call|codemode|delegate|workflow/i);
    }
  });

  it("shows each More tools id with its line", () => {
    render(<ToolPicker value={["files"]} onChange={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: /^More tools/ }));
    const line = (id: string) => within(screen.getByRole("checkbox", { name: new RegExp(`^${id}`) }).closest("label")!).getByText(TOOLS.find(tool => tool.id === id)!.description);
    expect(line("codemode").textContent).toBe("Write a short program that uses its other tools, to do many steps in one go.");
    expect(line("delegate").textContent).toBe("Hand parts of a task to helper agents and use their answers.");
    expect(line("workflows").textContent).toBe("Run a long job as a script of steps that can pick up where it stopped.");
    expect(line("human").textContent).toBe("Stop and ask a person a question, or for approval, then go on with the answer.");
  });
});
