import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeleteAgentDialog, DuplicateAgentDialog } from "@/components/agent-dialogs";
import { NewAgentSheet } from "@/components/agent-new-sheet";

const agent = { id: "agt_1", key: "ticket-123" };

function openSheet(definitions: { slug: string }[]) {
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/console/v2/definitions") return Response.json({ definitions });
    if (path === "/console/v3/models?limit=100") return Response.json({ models: [], nextCursor: null });
    if (path === "/console/v2/me") return Response.json({ defaultModel: "example" });
    if (path === "/console/v2/repos") return Response.json({ repos: [] });
    throw new Error("Unexpected read of ${path}");
  }));
  render(<NewAgentSheet open onOpenChange={vi.fn()} />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Session actions", () => {
  it("offers to create the session from an existing setup", async () => {
    openSheet([{ slug: "returns-agent" }]);
    expect(await screen.findByText("Start from an agent")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "New session" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create session" })).toBeTruthy();
  });

  it("omits the starting setup when the account has no definitions", async () => {
    await act(async () => openSheet([]));
    expect(screen.queryByText("Start from an agent")).toBeNull();
  });

  it("names the session in the delete confirmation", () => {
    render(<DeleteAgentDialog open agent={agent} onOpenChange={vi.fn()} onDeleted={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Delete session" })).toBeTruthy();
  });

  it("explains that the copy includes the session's conversation", () => {
    render(<DuplicateAgentDialog open agent={agent} onOpenChange={vi.fn()} />);
    expect(screen.getByText("this session's conversation", { exact: false })).toBeTruthy();
  });
});
