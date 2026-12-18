import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityList } from "@/pages/channels/activity";
import { WebhooksPage } from "@/pages/webhooks";
import { json, now, slack } from "./agent-fixtures";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  history.replaceState(null, "", "/");
});

describe("waiting in integrations", () => {
  it("distinguishes a run waiting for input from a message just received", async () => {
    const events = [
      { id: 1, at: now - 3000, type: "turn", outcome: "run_started", eventId: "a", conversation: "C01", detail: "run_a:running" },
      { id: 2, at: now - 2000, type: "turn", outcome: "input_required", eventId: "a", conversation: "C01", detail: "run_a:question" },
      { id: 3, at: now - 1000, type: "inbound", outcome: "received", eventId: "b", conversation: "C02", detail: "message" },
    ];
    vi.stubGlobal("fetch", vi.fn(async () => json({ events, undelivered: [] })));
    render(<ActivityList channel={slack} refresh={0} showUndelivered={0} onChanged={vi.fn()} />);
    const word = await screen.findByText("Waiting");
    expect(word.classList.contains("text-muted-foreground")).toBe(true);
    expect(word.closest("[data-slot=status-badge]")).toBeNull();
    expect(screen.getByText("Received")).toBeTruthy();
  });

  it("labels the run.input_required webhook event", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ webhooks: [] })));
    render(<WebhooksPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Add webhook" }));
    const event = await screen.findByRole("checkbox", { name: /^Run waiting for a reply/ });
    expect(event.closest("label")?.textContent).toContain("run.input_required");
  });
});
