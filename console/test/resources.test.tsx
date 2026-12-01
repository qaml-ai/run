import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalApiOrigin } from "../web/lib/api";
import { BillingPage } from "../web/pages/billing";
import { ChannelsPage } from "../web/pages/channels";
import { DefinitionsPage } from "../web/pages/definitions";
import { ModelsPage } from "../web/pages/models";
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
    expect(screen.getByText("cr_live_tnt_1.abc_1234...")).toBeTruthy();
    expect(screen.queryByText("console-session")).toBeNull();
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
    const row = await screen.findByRole("row", { name: /cr_live_tnt_1\.user_1234/ });
    expect(within(row).getByText(name)).toBeTruthy();
    expect(screen.queryByText(session.prefix)).toBeNull();

    fireEvent.click(within(row).getByRole("button", { name: "Revoke" }));
    const dialog = screen.getByRole("alertdialog", { name: `Revoke “${name}”?` });
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke key" }));

    expect(await screen.findByText("No API keys")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith("/console/v2/tokens/key_user", expect.objectContaining({ method: "DELETE" }));
  });

  it("shows the No API keys empty state when only the console session token exists", async () => {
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
    expect(await screen.findByText("No API keys")).toBeTruthy();
    expect(screen.queryByText("console-session")).toBeNull();
  });

  it("renders ModelsPage from /console/v2/providers and /console/v2/models", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path.includes("/providers")) return json({ providers: [{ provider: "anthropic", baseUrl: null, apiStyle: null, updatedAt: Date.now() }] });
        if (path.includes("/models")) {
          return json([
            { id: "anthropic/claude-sonnet-4-0", provider: "anthropic", modelId: "claude-sonnet-4-0", reasoning: true, maxTokens: 64000, input: ["text", "image"], cost: { input: 3, output: 15 }, available: true },
          ]);
        }
        return json({});
      }),
    );
    render(<ModelsPage />);
    expect(await screen.findByText("anthropic/claude-sonnet-4-0")).toBeTruthy();
    expect(screen.getByText("Configured")).toBeTruthy();
  });

  it("renders DefinitionsPage, ReposPage, ChannelsPage, WebhooksPage, and BillingPage", async () => {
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
          return json({ channels: [{ id: "ch_tnt_1.aabbcc", kind: "http", name: "Support Webhook", definition: "support-v2", outboundUrl: null, createdAt: 1 }] });
        }
        if (path === "/console/v2/webhooks") {
          return json({ webhooks: [{ id: "wh_1", url: "https://hooks.example.com/cr", events: ["run_completed"], enabled: true, createdAt: 1 }] });
        }
        return json({});
      }),
    );

    render(<DefinitionsPage />);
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
    cleanup();

    render(
      <BillingPage
        me={{ tenantId: "tnt_1", tenant: "tnt_1", name: "Acme", balanceUsd: 25, tier: "pro", busyAgents: { active: 1, limit: 25 } }}
        billing={{
          data: {
            balanceUsd: 25,
            monthlyCapUsd: 1000,
            tier: "pro",
            rateLimitRpm: 600,
            busyAgents: { busy: 1, limit: 25 },
            usage: [],
            recent: [{ id: "led_1", refId: "initial_grant", amountUsd: 25, kind: "grant", note: "Initial credits", createdAt: Date.now() }],
          },
          error: undefined,
          loading: false,
          reload: async () => {},
        }}
      />,
    );
    expect(screen.getByText("$25.00")).toBeTruthy();
    expect(screen.getByText("Initial credits")).toBeTruthy();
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
