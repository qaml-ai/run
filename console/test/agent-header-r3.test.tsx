import "./use-old-console";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DefinitionChannels } from "@/components/agent-channels";
import { NewAgentSheet } from "@/components/agent-new-sheet";
import { AGENT_IS, AGENT_PATTERNS } from "@/lib/agents";
import type { AgentDetail, AgentSummary, Channel } from "@/lib/api";
import { AgentPage } from "@/pages/agent";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

// ---- New agent

const definition = {
  slug: "support-agent", name: "support-agent", version: 1, createdAt: 1, updatedAt: 1,
  config: { model: "anthropic/claude-sonnet-4-5", instructions: "Triage tickets.", builtins: ["files", "bash", "web_fetch"] },
};

function openSheet(agents: AgentSummary[] = []) {
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/console/v3/models?limit=100") return json({ models: [], nextCursor: null });
    if (path === "/console/v2/me") return json({ defaultModel: "azure/gpt-6.1-terra" });
    if (path === "/console/v2/definitions") return json({ definitions: [definition] });
    if (path === "/console/v2/repos") return json({ repos: [] });
    throw new Error(`Unexpected ${path}`);
  }));
  render(<NewAgentSheet open onOpenChange={() => {}} agents={agents} />);
  return within(screen.getByRole("dialog", { name: "New agent" }));
}

/** The curl in "Create from code", opened. */
function createCode(sheet: ReturnType<typeof within>) {
  return sheet.getByRole("tabpanel", { name: "curl" }).querySelector("pre code")!.textContent!;
}

describe("New agent", () => {
  it("says what an agent is and that both patterns are right, with a name for either", () => {
    const sheet = openSheet();
    expect(sheet.getByText(`${AGENT_IS} ${AGENT_PATTERNS}`)).toBeTruthy();
    expect(sheet.getByLabelText("Name").getAttribute("placeholder")).toBe("e.g. support-triage or ticket-123");
  });

  it("keeps Create from code closed, then shows the PUT for the form as it changes", async () => {
    const sheet = openSheet();
    const toggle = sheet.getByRole("button", { name: /^Create from code/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(sheet.queryByRole("tabpanel", { name: "curl" })).toBeNull();

    fireEvent.click(toggle);
    // A PUT replaces a taken name's setup: the request waits for a name.
    expect(sheet.getByText("Give the agent a name, and the request that makes it shows here.")).toBeTruthy();
    expect(sheet.queryByRole("tabpanel", { name: "curl" })).toBeNull();

    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "my-agent" } });
    expect(createCode(sheet)).toContain("AGENT=http://localhost:3000/v2/agents/my-agent");
    expect(createCode(sheet)).toContain(`-d '{\n  "builtins": ["files", "web_fetch"]\n}'`);
    expect(sheet.getByRole("link", { name: "API keys" }).getAttribute("href")).toBe("/console/api-keys");

    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "ticket-123" } });
    fireEvent.change(sheet.getByLabelText(/^Instructions/), { target: { value: "Don't guess." } });
    const code = createCode(sheet);
    expect(code).toContain("AGENT=http://localhost:3000/v2/agents/ticket-123");
    expect(code).toContain(`"instructions": "Don'\\''t guess.",`);
    expect(sheet.getByRole("tab", { name: "TypeScript" })).toBeTruthy();
    expect(sheet.getByRole("tab", { name: "Python" })).toBeTruthy();
  });

  it("sends the definition alone and links to editing it", async () => {
    const sheet = openSheet();
    await userEvent.click(await sheet.findByLabelText(/^Start from a definition/));
    await userEvent.click(await screen.findByRole("option", { name: "support-agent" }));

    expect(sheet.getByText("Uses this definition's model, instructions and tools.")).toBeTruthy();
    expect(sheet.getByRole("link", { name: /^Edit definition/ }).getAttribute("href")).toBe("/console/definitions?edit=support-agent");
    expect(sheet.getByRole("link", { name: /^Edit definition/ }).getAttribute("target")).toBe("_blank");

    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "triage-2" } });
    fireEvent.click(sheet.getByRole("button", { name: /^Create from code/ }));
    expect(createCode(sheet)).toContain(`-d '{\n  "definition": "support-agent"\n}'`);
  });

  it("never shows the request for a name that's taken, since it would replace that agent's setup", () => {
    const taken = { id: "agt_9", key: "support-triage", model: "m", repoId: null, branch: "main", definition: null, createdAt: 1, updatedAt: 1 };
    const sheet = openSheet([taken]);
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "support-triage" } });
    fireEvent.click(sheet.getByRole("button", { name: /^Create from code/ }));
    expect(sheet.getByText("This request would replace support-triage's setup, so it shows once the name is free.")).toBeTruthy();
    expect(sheet.queryByRole("tabpanel", { name: "curl" })).toBeNull();
  });
});

// ---- The agent page

const agent: AgentDetail = {
  id: "agt_1", key: "support-triage", tenantId: "tnt_1", model: "anthropic/claude-sonnet-4-5", builtins: ["files"],
  spendLimitUsd: 10, instructions: "", mcpServers: [], tools: [], status: "idle", definition: "support-agent", repoId: null,
  lineage: null, branch: "refs/heads/main", queue: { mode: "each", windowMs: 0 }, idleTtlSeconds: 60,
  dreaming: { enabled: false, idleSeconds: 600 }, activeRunId: null, messageCount: 0, lastRun: null, createdAt: 1, updatedAt: 1,
};

const channel = (fields: Partial<Channel> & Pick<Channel, "id" | "name">): Channel => ({
  kind: "telegram", adapter: "telegram", definition: "support-agent", outboundUrl: null, createdAt: 1, webhookUrl: "", ...fields,
});
const channels = [
  channel({ id: "ch_aaa", name: "support-bot" }),
  channel({ id: "ch_bbb", name: "in-app-help", kind: "http", adapter: "http" }),
  channel({ id: "ch_ccc", name: "team-slack", kind: "slack", adapter: "slack", definition: "code-reviewer" }),
];

function renderAgent(overrides: Partial<AgentDetail>, channelList: Channel[] | null = channels) {
  const requests: string[] = [];
  history.replaceState(null, "", "/console/agents/agt_1");
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    requests.push(path);
    if (path === "/console/v2/agents/agt_1") return json({ ...agent, ...overrides });
    if (path === "/console/v2/channels") return channelList ? json({ channels: channelList }) : json({ error: { message: "Down" } }, 500);
    if (path === "/console/v2/me") return json({ defaultModel: "azure/gpt-6.1-terra" });
    if (path.includes("/history?")) return json({ messages: [] });
    return json({});
  }));
  render(<AgentPage id="agt_1" />);
  return requests;
}

const meta = () => document.querySelector("[data-slot=detail-meta]") as HTMLElement;

describe("Agent page", () => {
  it("says what an agent is, and which channels answer with its definition", async () => {
    renderAgent({});
    expect(await screen.findByRole("heading", { level: 1, name: "support-triage" })).toBeTruthy();
    const link = await within(meta()).findByRole("link", { name: "2 channels" });
    expect(link.getAttribute("href")).toBe("/console/integrations/channels");
    expect(meta().textContent).toContain("from support-agent · 2 channels answer with it too");

    fireEvent.click(screen.getByRole("button", { name: "About this agent" }));
    expect((await screen.findByText(`${AGENT_IS} Your code reaches it by its name.`))).toBeTruthy();
  });

  it("links each channel that answers with the definition straight to its sheet", async () => {
    const using = channels.filter(row => row.definition === "support-agent");
    renderAgent({});
    await screen.findByRole("heading", { level: 1, name: "support-triage" });
    const count = await within(meta()).findByRole("link", { name: "2 channels" });
    await userEvent.hover(count);
    const card = within((await screen.findByText(/answer with/, { selector: "p" })).parentElement!);
    const rows = card.getAllByRole("link");
    expect(rows.map(row => row.getAttribute("href"))).toEqual(
      using.map(channel => `/console/integrations/channels?channel=${encodeURIComponent(channel.id)}`),
    );
    // Plain navigation: a click goes there in the console, no new tab.
    expect(rows.every(row => row.getAttribute("target") === null)).toBe(true);
    fireEvent.click(rows[0]);
    expect(location.pathname + location.search).toBe(`/console/integrations/channels?channel=${encodeURIComponent(using[0].id)}`);
  });

  it("opens the one channel itself when only one answers with the definition", () => {
    render(<DefinitionChannels definition="support-agent" channels={[channels[0]]} />);
    expect(screen.getByRole("link", { name: "1 channel" }).getAttribute("href"))
      .toBe(`/console/integrations/channels?channel=${encodeURIComponent(channels[0].id)}`);
  });

  it("reads no channels for an agent without a definition, and shows none", async () => {
    const requests = renderAgent({ definition: null });
    await screen.findByRole("heading", { level: 1, name: "support-triage" });
    expect(requests).not.toContain("/console/v2/channels");
    expect(meta().textContent).not.toContain("channel");
  });

  it("says nothing of channels when none uses the definition", async () => {
    renderAgent({ definition: "extractor" });
    await screen.findByRole("heading", { level: 1, name: "support-triage" });
    await waitFor(() => expect(meta().textContent).toContain("from extractor"));
    expect(meta().textContent).not.toContain("answer with it too");
  });

  it("names a channel's agent by its channel and conversation, and links to that channel's sheet", async () => {
    const key = "ch_ch_aaa_t_5550001_-_0123456789";
    const requests = renderAgent({ key });
    const title = await screen.findByRole("heading", { level: 1 });
    expect(title.textContent).toBe("support-bot · 5550001");
    expect(screen.getByRole("navigation", { name: "Breadcrumb" }).textContent).toContain("Agents");
    expect(screen.queryByText(key)).toBeNull();
    expect(meta().textContent).toContain("One conversation in support-bot");
    expect(within(meta()).getByRole("link", { name: "support-bot" }).getAttribute("href")).toBe("/console/integrations/channels?channel=ch_aaa");
    // Its own channel only: not the other channels on its definition.
    expect(meta().textContent).not.toContain("answer with it too");
    expect(requests.filter(path => path === "/console/v2/channels")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "About this agent" }));
    expect((await screen.findByText(key)).tagName).toBe("CODE");
  });

  it("says a channel's test agent is its test conversation, with the way back", async () => {
    renderAgent({ key: "ch_ch_aaa_console-test_0123456789" });
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("support-bot · Test conversation");
    const note = screen.getByRole("note");
    expect(note.textContent).toContain("This is the support-bot channel's test conversation: “Send a test message” writes here");
    expect(within(note).getByRole("link", { name: "Back to support-bot" }).getAttribute("href")).toBe("/console/integrations/channels?channel=ch_aaa");
    const crumbs = within(screen.getByRole("navigation", { name: "Breadcrumb" }));
    expect(crumbs.getByRole("link", { name: "Channels" }).getAttribute("href")).toBe("/console/integrations/channels");
    expect(crumbs.queryByRole("link", { name: "Agents" })).toBeNull();
  });

  it("falls back to the key when the channel can't be found", async () => {
    const key = "ch_ch_gone_t_5550001_-_0123456789";
    renderAgent({ key });
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe(key);
    expect(meta().textContent).not.toContain("conversation in");
  });

  it("falls back to the key when channels can't be read", async () => {
    const key = "ch_ch_aaa_t_5550001_-_0123456789";
    renderAgent({ key }, null);
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe(key);
  });

  it("offers the call that runs this agent from code, in the … menu", async () => {
    renderAgent({});
    fireEvent.click(await screen.findByRole("button", { name: "More actions for support-triage" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Call from code/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "Call support-triage from code" }));
    const code = dialog.getByRole("tabpanel", { name: "curl" }).querySelector("pre code")!.textContent!;
    expect(code).toContain("AGENT=http://localhost:3000/v2/agents/support-triage");
    expect(code).toContain(`curl -sS $AGENT/runs -H "$AUTH" -H "$JSON" \\\n  -d '{"prompt": "Say hello.", "wait": true}'`);
    expect(dialog.getByRole("link", { name: "API keys" }).getAttribute("href")).toBe("/console/api-keys");
  });
});
