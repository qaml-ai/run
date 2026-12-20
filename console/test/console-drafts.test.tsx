import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NewAgentSheet } from "@/components/agent-new-sheet";
import { NavigationPrompt } from "@/components/navigation-prompt";
import { useSheetGuard } from "@/components/sheet-guard";
import { createAgentSnippets, newAgentBody } from "@/lib/agent-code";
import type { AgentDetail } from "@/lib/api";
import { navigate, useNavigationGuard } from "@/lib/router";
import { SessionPage } from "@/pages/sessions/session";

// #1453: agent settings and drafts survive creating, saving and moving around the console.

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const notFound = (name: string) => json({ error: { code: "agent_not_found", message: `Agent '${name}' not found` } }, 404);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

// ---- Settings save

const agent: AgentDetail = {
  id: "agt_22ec0f5a9b48735", key: "support-triage", tenantId: "tenant_1", model: "anthropic/claude-sonnet-4-5",
  builtins: ["files", "web_fetch"], spendLimitUsd: 10, instructions: "Be brief.", mcpServers: [], tools: [], status: "idle",
  definition: null, repoId: null, lineage: null, branch: "refs/heads/main", queue: { mode: "each", windowMs: 0 },
  idleTtlSeconds: 60, dreaming: { enabled: false, idleSeconds: 600 }, activeRunId: null, messageCount: 0, lastRun: null,
  createdAt: 1, updatedAt: 1,
};

describe("Settings save", () => {
  it("keeps edits typed while a save is on its way: visible, unsaved and guarded", async () => {
    history.replaceState(null, "", "/console/sessions/agt_1/settings");
    let stored = { ...agent };
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const writes: string[] = [];
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      if (path === "/console/v3/sessions/agt_1") return json(stored);
      if (path === "/console/v3/sessions/agt_1/schedules") return json({ schedules: [] });
      if (method === "GET" && path === "/console/v2/agents/agt_1") { reads++; return json(stored); }
      if (method === "GET" && path === `/console/v2/agents/${agent.id}`) return json(stored);
      if (method === "PATCH" && path === `/console/v3/sessions/${agent.id}/config`) {
        writes.push(String(init.body));
        await held;
        stored = { ...stored, ...JSON.parse(String(init.body)) };
        return json(stored);
      }
      if (path === "/console/v2/me") return json({ defaultModel: "azure/gpt-6.1-terra" });
      if (path === "/console/v3/models?limit=100") return json({ models: [], nextCursor: null });
      return json({});
    }));
    render(<SessionPage id="agt_1" tab="settings" />);

    const field = await screen.findByLabelText<HTMLTextAreaElement>("Instructions");
    fireEvent.change(field, { target: { value: "First." } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(writes).toEqual([JSON.stringify({ instructions: "First." })]));

    // While the PATCH is on its way: more instructions, and a second field.
    fireEvent.change(field, { target: { value: "Second." } });
    fireEvent.click(screen.getByRole("button", { name: /^Advanced · helper agent spend limit/ }));
    fireEvent.change(await screen.findByLabelText<HTMLInputElement>("Helper agent spend limit"), { target: { value: "20" } });

    const readsBefore = reads;
    await act(async () => { release(); await held; });
    await waitFor(() => expect(reads).toBeGreaterThan(readsBefore));
    await act(async () => {});

    expect(stored.instructions).toBe("First.");
    expect(screen.getByLabelText<HTMLTextAreaElement>("Instructions").value).toBe("Second.");
    expect(screen.getByLabelText<HTMLInputElement>("Helper agent spend limit").value).toBe("20");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save changes" }).disabled).toBe(false);
    // Still unsaved: leaving the agent asks first.
    navigate("billing");
    expect(location.pathname).toBe("/console/sessions/agt_1/settings");
  });
});

// ---- Definition overrides

const definition = {
  slug: "support-agent", name: "support-agent", version: 1, createdAt: 1, updatedAt: 1,
  config: { model: "anthropic/claude-sonnet-4-5", instructions: "Triage tickets.", builtins: ["files", "bash", "web_fetch"] },
};

function stubSheetApi(name: string, lookup: () => Promise<Response>) {
  const writes: { method: string; path: string; body?: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    if (path === "/console/v3/models?limit=100") return json({ models: [], nextCursor: null });
    if (path === "/console/v2/me") return json({ defaultModel: "azure/gpt-6.1-terra" });
    if (path === "/console/v2/definitions") return json({ definitions: [definition] });
    if (path === "/console/v2/repos") return json({ repos: [] });
    if (path === `/console/v2/agents/${name}`) {
      if (method === "GET") return lookup();
      writes.push({ method, path, body: JSON.parse(String(init.body)) });
      return json({ id: "agt_new" });
    }
    throw new Error(`Unexpected ${method} ${path}`);
  }));
  return writes;
}

describe("Definition overrides", () => {
  it("sends Account default and cleared instructions for a customized definition, in the PUT and its code", async () => {
    const writes = stubSheetApi("custom-bot", async () => notFound("custom-bot"));
    render(<NewAgentSheet open onOpenChange={() => {}} />);
    const sheet = within(screen.getByRole("dialog", { name: "New session" }));
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "custom-bot" } });
    await userEvent.click(await sheet.findByLabelText(/^Start from an agent/));
    await userEvent.click(await screen.findByRole("option", { name: "support-agent" }));
    fireEvent.click(sheet.getByRole("button", { name: "Customize" }));

    fireEvent.click(sheet.getByRole("button", { name: "Use the account default" }));
    fireEvent.change(sheet.getByLabelText(/^Instructions/), { target: { value: "" } });

    fireEvent.click(sheet.getByRole("button", { name: /^Create from code/ }));
    const curl = sheet.getByRole("tabpanel", { name: "curl" }).querySelector("pre code")!.textContent!;
    expect(curl).toContain(`"model": "camelrun/default"`);
    expect(curl).toContain(`"instructions": ""`);

    fireEvent.click(sheet.getByRole("button", { name: "Create session" }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]!.body).toEqual({
      definition: "support-agent", model: "camelrun/default", instructions: "", builtins: ["files", "bash", "web_fetch"],
    });
  });

  it("puts both overrides in all three snippets, and still omits them to inherit", () => {
    const fields = { definition: "support-agent", model: "", instructions: "  ", builtins: ["files" as const] };
    const body = newAgentBody({ ...fields, ownSetup: true });
    expect(body).toEqual({ definition: "support-agent", model: "camelrun/default", instructions: "", builtins: ["files"] });
    const code = createAgentSnippets("https://run.example.com", "custom-bot", body);
    expect(code.curl).toContain(`"model": "camelrun/default"`);
    expect(code.curl).toContain(`"instructions": ""`);
    expect(code.typescript).toContain(`model: "camelrun/default"`);
    expect(code.typescript).toContain(`instructions: ""`);
    expect(code.python).toContain(`"model": "camelrun/default"`);
    expect(code.python).toContain(`"instructions": ""`);
    // The definition as it is: nothing of the form's goes, so the agent takes the definition's values.
    expect(newAgentBody({ ...fields, ownSetup: false })).toEqual({ definition: "support-agent" });
    // Blank start: no model still means the account default, and no instructions stay out.
    expect(newAgentBody({ ...fields, definition: undefined, ownSetup: true })).toEqual({ builtins: ["files"] });
  });
});

// ---- Discard during create

describe("Discard during create", () => {
  it("keeps the sheet open without a prompt while creating, then creates and opens the agent once", async () => {
    let answer!: (response: Response) => void;
    const writes = stubSheetApi("held-bot", () => new Promise(resolve => { answer = resolve; }));
    const onOpenChange = vi.fn();
    render(<NewAgentSheet open onOpenChange={onOpenChange} />);
    const sheet = within(screen.getByRole("dialog", { name: "New session" }));
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "held-bot" } });
    fireEvent.click(sheet.getByRole("button", { name: "Create session" }));

    const cancel = sheet.getByRole<HTMLButtonElement>("button", { name: "Cancel" });
    await waitFor(() => expect(cancel.disabled).toBe(true));
    fireEvent.click(cancel);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog", { name: "Discard unsaved changes?" })).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();

    await act(async () => { answer(notFound("held-bot")); });
    await waitFor(() => expect(location.pathname).toBe("/console/sessions/agt_new"));
    expect(writes.map(write => write.method)).toEqual(["PUT"]);
    expect(onOpenChange.mock.calls).toEqual([[false]]);
  });

  it("does not ask, or close, through confirm while busy", () => {
    const close = vi.fn();
    function Guarded() {
      const guard = useSheetGuard(true, close, "Your new agent hasn't been created.", { busy: true });
      return <><button type="button" onClick={() => guard.confirm(close)}>Cancel</button>{guard.prompt}</>;
    }
    render(<Guarded />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog", { name: "Discard unsaved changes?" })).toBeNull();
    expect(close).not.toHaveBeenCalled();
  });
});

// ---- Forward history

describe("Forward history", () => {
  /** Run a browser traversal and wait until the address settles on `path`. */
  async function traverse(move: () => void, path: string) {
    await act(async () => { move(); });
    await waitFor(() => expect(location.pathname).toBe(path));
  }

  function Draft() {
    useNavigationGuard(true, { title: "Discard unsaved changes?", description: "Your draft hasn't been saved." });
    return <NavigationPrompt />;
  }

  it("Keep editing after Forward stays put and keeps every later entry, in order", async () => {
    // Every entry the console makes carries its place (the first one is numbered when the router loads).
    navigate("agents");
    navigate("settings/billing");
    navigate("usage");
    await traverse(() => history.back(), "/console/settings/billing");
    await traverse(() => history.back(), "/console/agents");

    const draft = render(<Draft />);
    await act(async () => { history.forward(); });
    const asked = within(await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" }));
    // The blocked move is undone: the address comes back to Agents.
    await waitFor(() => expect(location.pathname).toBe("/console/agents"));
    fireEvent.click(asked.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(location.pathname).toBe("/console/agents");

    draft.unmount();
    await traverse(() => history.forward(), "/console/settings/billing");
    await traverse(() => history.forward(), "/console/usage");
  });

  it("Discard after Forward makes the original move", async () => {
    // Every entry the console makes carries its place (the first one is numbered when the router loads).
    navigate("agents");
    navigate("settings/billing");
    navigate("usage");
    await traverse(() => history.back(), "/console/settings/billing");
    await traverse(() => history.back(), "/console/agents");

    render(<Draft />);
    await act(async () => { history.go(2); });
    const asked = within(await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" }));
    await waitFor(() => expect(location.pathname).toBe("/console/agents"));
    fireEvent.click(asked.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(location.pathname).toBe("/console/usage"));
    await traverse(() => history.back(), "/console/settings/billing");
  });
});
