import "./use-v2-client";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalApiOrigin } from "../web/lib/api";
import { ChannelsPage } from "../web/pages/channels";
import { AgentsListPage } from "../web/pages/agents-next/list";
import { ReposPage } from "../web/pages/repos";
import { TokensPage } from "../web/pages/tokens";
import { WebhooksPage } from "../web/pages/webhooks";

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("v2 console resource pages", () => {
  it("renders TokensPage from /console/v2/tokens and hides internal console session keys", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({
          tokens: [
            { id: "key_sess", name: "console-session", prefix: "cr_live_tnt_1.sess_0000...", scopes: ["*"], current: true, createdAt: Date.now(), lastUsedAt: Date.now() },
            { id: "key_1", name: "Backend", prefix: "cr_live_tnt_1.abc_1234...", scopes: ["*"], current: false, createdAt: Date.now(), lastUsedAt: null },
          ],
        }),
      ),
    );
    render(<TokensPage tenant="tnt_1234567890abcdef" />);
    expect(await screen.findByText("Backend")).toBeTruthy();
    // The key column shows the stored hint's last four (cr_live_…1234…); the full prefix is in its tooltip.
    expect(screen.getAllByText("cr_live_…1234…").length).toBeGreaterThan(0);
    expect(screen.queryByText("console-session")).toBeNull();
    expect(screen.queryByText("cr_live_…0000…")).toBeNull();
  });

  it.each(["default", "console-session"])("shows and revokes a user key named %s while hiding the current key", async (name) => {
    const session = { id: "key_sess", name: "console-session", prefix: "cr_live_tnt_1.sess_0000...", scopes: ["*"], current: true, createdAt: 1, lastUsedAt: 2 };
    const userKey = { id: "key_user", name, prefix: "cr_live_tnt_1.user_1234...", scopes: ["*"], current: false, createdAt: 1, lastUsedAt: null };
    let tokens = [session, userKey];
    const fetchMock = vi.fn(async (path: string, init: RequestInit) => {
      if (path === "/console/v2/tokens/key_user" && init.method === "DELETE") {
        tokens = [session];
        return json({ ok: true });
      }
      return json({ tokens });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<TokensPage tenant="tnt_1234567890abcdef" />);
    const row = await screen.findByRole("row", { name: /cr_live_…1234…/ });
    expect(within(row).getByText(name)).toBeTruthy();
    expect(screen.queryByText("cr_live_…0000…")).toBeNull();

    fireEvent.click(within(row).getByRole("button", { name: `Actions for ${name}` }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Revoke key/ }));
    const dialog = await screen.findByRole("alertdialog", { name: `Revoke “${name}”?` });
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke key" }));

    expect(await screen.findByText("Create your first key")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith("/console/v2/tokens/key_user", expect.objectContaining({ method: "DELETE" }));
  });

  it("shows the first-key panel when only the console session token exists", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({
          tokens: [
            { id: "key_sess", name: "console-session", prefix: "cr_live_tnt_1.sess_0000...", scopes: ["*"], current: true, createdAt: Date.now(), lastUsedAt: Date.now() },
          ],
        }),
      ),
    );
    render(<TokensPage tenant="tnt_1234567890abcdef" />);
    expect(await screen.findByText("Create your first key")).toBeTruthy();
    expect(screen.queryByText("console-session")).toBeNull();
  });

  it("renders AgentsListPage, ReposPage, ChannelsPage, and WebhooksPage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/console/v2/definitions") {
          return json({ definitions: [{ slug: "support-v2", config: { model: "openai/gpt-5", builtins: ["files"] }, createdAt: 1, updatedAt: 2 }] });
        }
        if (path === "/console/v2/repos") {
          return json({ repos: [{ repoId: "repo_abc", name: "workspace-main", lineage: "lin_1", defaultRef: "refs/heads/main", commit: "abcdef123456", createdAt: 1 }] });
        }
        if (path === "/console/v2/channels") {
          return json({ channels: [{ id: "ch_tnt_1.aabbcc", kind: "http", name: "Support Webhook", definition: "support-v2", outboundUrl: null, createdAt: 1, webhookUrl: "https://run.example.com/v2/channels/ch_tnt_1.aabbcc/inbound" }] });
        }
        if (path === "/console/v2/webhooks") {
          return json({ webhooks: [{ id: "wh_1", url: "https://hooks.example.com/cr", events: ["run_completed"], enabled: true, createdAt: 1 }] });
        }
        if (path === "/console/v2/agents") return json({ agents: [] });
        return json({});
      }),
    );

    render(<AgentsListPage />);
    expect(await screen.findByText("support-v2")).toBeTruthy();
    cleanup();

    render(<ReposPage />);
    expect(await screen.findByText("workspace-main")).toBeTruthy();
    cleanup();

    render(<ChannelsPage />);
    expect(await screen.findByText("Support Webhook")).toBeTruthy();
    cleanup();

    render(<WebhooksPage />);
    expect(await screen.findByText("https://hooks.example.com/cr")).toBeTruthy();
  });
});

describe("canonicalApiOrigin", () => {
  it.each([
    ["https://agents.camelai.dev", "https://run.camelai.com"],
    ["https://run.camelai.com", "https://run.camelai.com"],
    ["https://run-v2-pilot.camelai.dev", "https://run-v2-pilot.camelai.dev"],
    ["https://run.example.com:8443", "https://run.example.com:8443"],
    ["http://localhost:5173", "http://localhost:5173"],
    ["http://127.0.0.1:5173", "http://127.0.0.1:5173"],
    ["http://[::1]:5173", "http://[::1]:5173"],
  ])("maps %s to %s", (origin, expected) => {
    vi.stubGlobal("location", new URL(origin));
    expect(canonicalApiOrigin()).toBe(expected);
  });
});
