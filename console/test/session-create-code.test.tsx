import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NewAgentSheet } from "@/components/agent-new-sheet";
import type { AgentSummary, SandboxConfig } from "@/lib/api";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "/");
});

// ---- New session

const definition = {
  slug: "support-agent", name: "support-agent", version: 1, createdAt: 1, updatedAt: 1,
  config: { model: "anthropic/claude-sonnet-4-5", instructions: "Triage tickets.", builtins: ["files", "bash", "web_fetch"] },
};

function openSheet(agents: AgentSummary[] = [], sandbox?: SandboxConfig) {
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/console/v3/models?limit=100") return json({ models: [], nextCursor: null });
    if (path === "/console/v2/me") return json({ defaultModel: "azure/gpt-6.1-terra" });
    if (path === "/console/v2/definitions") return json({ definitions: [{ ...definition, config: { ...definition.config, sandbox } }] });
    if (path === "/console/v2/repos") return json({ repos: [] });
    throw new Error(`Unexpected ${path}`);
  }));
  render(<NewAgentSheet open onOpenChange={() => {}} agents={agents} />);
  return within(screen.getByRole("dialog", { name: "New session" }));
}

/** The curl in "Create from code", opened. */
function createCode(sheet: ReturnType<typeof within>) {
  return sheet.getByRole("tabpanel", { name: "curl" }).querySelector("pre code")!.textContent!;
}

describe("New session", () => {
  it("says what a session is and that both patterns are right, with a name for either", () => {
    const sheet = openSheet();
    expect(sheet.getByText("A session is one ongoing conversation with its own memory and files. Make one per job, or one per user or ticket when each needs its own memory.")).toBeTruthy();
    expect(sheet.getByLabelText("Name").getAttribute("placeholder")).toBe("e.g. support-triage or ticket-123");
  });

  it("keeps Create from code closed, then shows the PUT for the form as it changes", async () => {
    const sheet = openSheet();
    const toggle = sheet.getByRole("button", { name: /^Create from code/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(sheet.queryByRole("tabpanel", { name: "curl" })).toBeNull();

    fireEvent.click(toggle);
    // A PUT replaces a taken name's setup: the request waits for a name.
    expect(sheet.getByText("Give the session a name, and the request that makes it shows here.")).toBeTruthy();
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
    await userEvent.click(await sheet.findByLabelText(/^Start from an agent/));
    await userEvent.click(await screen.findByRole("option", { name: "support-agent" }));

    expect(sheet.getByText("Uses this agent's model, instructions and tools.")).toBeTruthy();
    expect(sheet.getByText("anthropic/claude-sonnet-5-5")).toBeTruthy();
    expect(sheet.getByRole("link", { name: /^Edit agent/ }).getAttribute("href")).toBe("/console/agents/support-agent");
    expect(sheet.getByRole("link", { name: /^Edit agent/ }).getAttribute("target")).toBe("_blank");

    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "triage-2" } });
    fireEvent.click(sheet.getByRole("button", { name: /^Create from code/ }));
    expect(createCode(sheet)).toContain(`-d '{\n  "definition": "support-agent"\n}'`);
  });

  it("shows the inherited price and keeps the environment when customizing a session", async () => {
    const sandbox = { instanceType: { vcpu: 8, memoryMib: 24576, diskMb: 40000 }, prewarm: "never" };
    const sheet = openSheet([], sandbox);
    await userEvent.click(await sheet.findByLabelText(/^Start from an agent/));
    await userEvent.click(await screen.findByRole("option", { name: "support-agent" }));
    expect(sheet.getByText(/8 vCPU · 24576 MiB · 40000 MB · \$0\.0002228 per second/)).toBeTruthy();
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "my-session" } });
    fireEvent.click(sheet.getByRole("button", { name: /^Create from code/ }));
    fireEvent.click(sheet.getByRole("button", { name: "Customize" }));
    expect(createCode(sheet)).toContain('"model": "anthropic/claude-sonnet-5-5"');
    expect(createCode(sheet)).not.toContain('"sandbox"');
    fireEvent.change(sheet.getByLabelText("vCPU"), { target: { value: "6" } });
    expect(createCode(sheet)).toContain('"instanceType": {"vcpu": 6, "memoryMib": 24576, "diskMb": 40000}');
    expect(createCode(sheet)).toContain('"prewarm": "never"');
    fireEvent.click(sheet.getByRole("button", { name: "Use the agent as it is" }));
    expect(createCode(sheet)).not.toContain('"sandbox"');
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
