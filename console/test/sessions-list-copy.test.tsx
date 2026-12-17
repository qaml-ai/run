import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeleteAgentDialog, DuplicateAgentDialog } from "@/components/agent-dialogs";
import { NewAgentSheet } from "@/components/agent-new-sheet";
import { consumePreview } from "@/lib/preview";

const agent = { id: "agt_1", key: "ticket-123" };
const me = { tenantId: "test", accountId: "alice" };
const previewKey = `camelrun.preview:${me.accountId}`;

function openSheet(definitions: { slug: string }[]) {
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/console/v2/definitions") return Response.json({ definitions });
    if (path === "/console/v3/models?limit=100") return Response.json({ models: [], nextCursor: null });
    if (path === "/console/v2/me") return Response.json({ defaultModel: "example" });
    if (path === "/console/v2/repos") return Response.json({ repos: [] });
    throw new Error(`Unexpected read of ${path}`);
  }));
  render(<NewAgentSheet open onOpenChange={vi.fn()} />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.removeItem(previewKey);
});

describe.each([
  { preview: "new-console", noun: "session", start: "Start from an agent" },
  { preview: "off", noun: "agent", start: "Start from a definition" },
])("with preview $preview", ({ preview, noun, start }) => {
  beforeEach(() => {
    localStorage.setItem(previewKey, preview);
    consumePreview(me);
  });

  it(`offers to create the ${noun} from an existing setup`, async () => {
    openSheet([{ slug: "returns-agent" }]);
    expect(await screen.findByText(start)).toBeTruthy();
    expect(screen.getByRole("heading", { name: `New ${noun}` })).toBeTruthy();
    expect(screen.getByRole("button", { name: `Create ${noun}` })).toBeTruthy();
  });

  it("omits the starting setup when the account has no definitions", async () => {
    await act(async () => openSheet([]));
    expect(screen.queryByText(start)).toBeNull();
  });

  it(`names the ${noun} in the delete confirmation`, () => {
    render(<DeleteAgentDialog open agent={agent} onOpenChange={vi.fn()} onDeleted={vi.fn()} />);
    expect(screen.getByRole("button", { name: `Delete ${noun}` })).toBeTruthy();
  });

  it(`explains that the copy includes the ${noun}'s conversation`, () => {
    render(<DuplicateAgentDialog open agent={agent} onOpenChange={vi.fn()} />);
    expect(screen.getByText(`this ${noun}'s conversation`, { exact: false })).toBeTruthy();
  });
});
