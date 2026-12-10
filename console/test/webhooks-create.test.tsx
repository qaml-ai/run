import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebhooksPage } from "../web/pages/webhooks";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const existing = { id: "wh_1", url: "https://hooks.example.com/cr", events: ["*"], enabled: true, createdAt: 1 };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openDialog(url: string) {
  render(<WebhooksPage />);
  await screen.findByText(existing.url);
  fireEvent.click(screen.getAllByRole("button", { name: /Add webhook/ })[0]!);
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText("Endpoint URL"), { target: { value: url } });
  return dialog;
}

// POST /v2/webhooks is idempotent: the same URL and events return the existing webhook (200) without its secret.
describe("Add webhook dialog", () => {
  it("says the webhook already exists instead of showing an empty secret", async () => {
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/console/v2/webhooks" && init?.method === "POST") return json({ ...existing }, 200);
      return json({ webhooks: [existing] });
    }));
    const dialog = await openDialog(existing.url);
    expect(within(dialog).getByText(/already gets these events/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Add webhook" }));
    expect(await screen.findByText("This webhook already exists")).toBeTruthy();
    expect(screen.queryByText("Copy your signing secret now")).toBeNull();
  });

  it("shows a new webhook's secret once, even after the list reloads with it", async () => {
    const created = { id: "wh_2", url: "https://hooks.example.com/new", events: ["*"], enabled: true, createdAt: 2 };
    let hooks = [existing];
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/console/v2/webhooks" && init?.method === "POST") {
        hooks = [created, existing];
        return json({ ...created, secret: "whsec_new" }, 201);
      }
      return json({ webhooks: hooks });
    }));
    const dialog = await openDialog(created.url);
    expect(within(dialog).queryByText(/already/)).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Add webhook" }));
    expect(await screen.findByText("Copy your signing secret now")).toBeTruthy();
    expect(await screen.findByText(created.url)).toBeTruthy();  // the list reloaded with the new webhook
    expect(screen.getByText("Copy your signing secret now")).toBeTruthy();
    expect(screen.queryByText("This webhook already exists")).toBeNull();
  });
});
