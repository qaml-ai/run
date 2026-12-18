import "./use-old-console";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import type { AccountSettings, AgentSummary, ApiToken, Billing, Me, Model, ProviderEntry } from "../web/lib/api";
import { BillingPage } from "../web/pages/billing";
import { ModelsPage } from "../web/pages/models";
import { TokensPage } from "../web/pages/tokens";

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

const backendKey: ApiToken = {
  id: "key_1",
  name: "Backend",
  prefix: "cr_live_tnt_1.abc_1234...",
  scopes: ["*"],
  createdAt: Date.UTC(2026, 10, 30, 12),
  lastUsedAt: null,
};

const xaiModel: Model = {
  id: "xai/grok",
  provider: "xai",
  modelId: "grok",
  input: ["text"],
  cost: { input: 2, output: 10 },
  available: false,
  unavailableReason: "no_tenant_key",
};

const anthropicKey: ProviderEntry = {
  provider: "anthropic",
  baseUrl: null,
  apiStyle: null,
  updatedAt: Date.UTC(2026, 10, 30, 12),
};

const includedModel: Model = {
  id: "openai/gpt-5",
  provider: "openai",
  modelId: "gpt-5",
  input: ["text"],
  cost: { input: 1.25, output: 10 },
  available: true,
};

function renderTokens(tokens: ApiToken[], createdToken?: string) {
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/console/v2/tokens" && init?.method === "GET") return json({ tokens });
    if (path === "/console/v2/tokens" && init?.method === "POST" && createdToken) return json({ token: createdToken });
    const revoked = tokens.find(token => path === `/console/v2/tokens/${token.id}` && init?.method === "DELETE");
    if (revoked) {
      tokens.splice(tokens.indexOf(revoked), 1);
      return json({ deleted: true });
    }
    throw new Error(`Unexpected request: ${init?.method} ${path}`);
  });
  vi.stubGlobal("fetch", fetch);
  const view = render(<TokensPage />);
  return Object.assign(fetch, {
    /**
     * Runs the effects of the render that showed the list. That render follows a fetch, outside
     * `act`, so React runs its effects on a later task: until then Base UI has not attached a
     * tooltip trigger's native `mouseenter` listener, and a hover sent first never opens it (on a
     * loaded runner the test got there first). A render inside `act` runs pending effects before
     * it starts.
     */
    settle: () => view.rerender(<TokensPage />),
  });
}

function renderBilling(overrides: Partial<Billing> = {}) {
  const data: Billing = {
    balanceUsd: 25,
    monthlyCapUsd: 1000,
    tier: "pro",
    rateLimitRpm: 600,
    busyAgents: { busy: 1, limit: 25 },
    usage: [],
    ...overrides,
  };
  render(
    <BillingPage
      me={{ tenantId: "tnt_1", tenant: "tnt_1", name: "Acme", balanceUsd: data.balanceUsd, tier: "pro", busyAgents: { active: 1, limit: 25 } }}
      billing={{ data, error: undefined, loading: false, reload: async () => {} }}
    />,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("API key settings", () => {
  it("shows the short key, full access, and last-used status", async () => {
    const page = renderTokens([backendKey]);

    // The file's first render (and the tooltip's delay) can pass a second on a loaded CI runner.
    const row = within(await screen.findByRole("row", { name: /Backend/ }, { timeout: 3000 }));
    page.settle();
    expect(row.getByText("Backend")).toBeTruthy();
    // The whole hint: the stored beginning's last four, and "…" because the key goes on past them.
    const keyCell = within(row.getByRole("cell", { name: "cr_live_…1234…" }));
    expect(row.getByRole("cell", { name: "Full access" })).toBeTruthy();
    // A key that was never used shows the muted dash, read out as "Never used".
    expect(row.getByRole("cell", { name: "Never used" }).textContent).toBe("–Never used");
    expect(screen.queryByText(backendKey.prefix)).toBeNull();

    // The full stored beginning is in the hint's tooltip. Hover opens it only after Base UI's 300 ms rest timer, started
    // by a mousemove, which a loaded CI runner can stretch past the wait (the cause of an intermittent failure). The
    // hint is a tab stop, and focus opens the tooltip at once, so the test opens it the way a keyboard does.
    const keyHint = keyCell.getByText("cr_live_…1234…");
    act(() => keyHint.focus());

    expect(await screen.findByText(backendKey.prefix)).toBeTruthy();
  });

  it("lists each scope for a limited key", async () => {
    renderTokens([{ ...backendKey, scopes: ["agent:run", "agent:read"] }]);

    const row = await screen.findByRole("row", { name: /Backend/ });
    // The tags shown (an invisible copy measures them for the one-line fit).
    const shown = [...row.querySelectorAll("[data-slot=tag]")].filter(tag => !tag.closest("[aria-hidden=true]"));
    expect(shown.map(tag => tag.textContent)).toEqual(["agent:run", "agent:read"]);
  });

  it("prompts for a first key when the list is empty, without the page's sentence", async () => {
    renderTokens([]);

    expect(await screen.findByText("Create your first key")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create API key" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New key" })).toBeNull();
    expect(screen.queryByText(/Your server sends a key with every request/)).toBeNull();
  });

  it("puts the keys in a section with New key, under the page's sentence", async () => {
    renderTokens([backendKey]);

    const section = within(await screen.findByRole("region", { name: "Active keys" }));
    expect(section.getByRole("button", { name: "New key" })).toBeTruthy();
    expect(section.getByRole("row", { name: /Backend/ })).toBeTruthy();
    expect(screen.getByText(/Your server sends a key with every request/)).toBeTruthy();
  });

  it("rotates a limited key: same access prefilled, then revokes the old one after confirming", async () => {
    const ci: ApiToken = { ...backendKey, id: "key_ci", name: "ci-pr-reviewer", scopes: ["agent:admin", "agent:run", "agent:read", "tokens:read"] };
    const token = "cr_live_tnt_1.key_3_test_fixture";
    const fetch = renderTokens([backendKey, ci], token);

    fireEvent.click(await screen.findByRole("button", { name: "Actions for ci-pr-reviewer" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Rotate key/ }));

    const dialog = within(await screen.findByRole("dialog", { name: "Rotate ci-pr-reviewer" }));
    expect(dialog.getByRole<HTMLInputElement>("textbox", { name: "Name" }).value).toBe("ci-pr-reviewer (new)");
    expect(dialog.getByRole("radio", { name: /^Limited/, checked: true })).toBeTruthy();
    expect(dialog.getByRole("checkbox", { name: /^Manage agents/, checked: true })).toBeTruthy();
    expect(dialog.getByRole("checkbox", { name: /^Send runs/, checked: true })).toBeTruthy();
    expect(dialog.getByRole("checkbox", { name: /^Read agents/, checked: true })).toBeTruthy();
    expect(dialog.getByRole("checkbox", { name: /^Answer agents/, checked: false })).toBeTruthy();
    // A scope set through the API, which the list doesn't name, is kept too.
    expect(dialog.getByRole("checkbox", { name: /^tokens:read/, checked: true })).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Create key" }));

    const reveal = within(await screen.findByRole("dialog", { name: "Copy your key now" }));
    expect(reveal.getByText(token)).toBeTruthy();
    const post = fetch.mock.calls.find(([path, init]) => path === "/console/v2/tokens" && init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body ?? "null"))).toEqual({
      name: "ci-pr-reviewer (new)",
      scopes: ["agent:admin", "agent:run", "agent:read", "tokens:read"],
    });

    fireEvent.click(reveal.getByRole("button", { name: "Revoke ci-pr-reviewer" }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Revoke “ci-pr-reviewer”?" }));
    expect(fetch.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    fireEvent.click(confirm.getByRole("button", { name: "Revoke key" }));

    expect(await reveal.findByText(/is revoked/)).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith("/console/v2/tokens/key_ci", expect.objectContaining({ method: "DELETE" }));
    expect(reveal.queryByRole("button", { name: "Revoke ci-pr-reviewer" })).toBeNull();
    // The new key is still on screen until Done.
    expect(reveal.getByText(token)).toBeTruthy();
  });

  it("rotates a full-access key with Full access chosen", async () => {
    const token = "cr_live_tnt_1.key_4_test_fixture";
    const fetch = renderTokens([backendKey], token);

    fireEvent.click(await screen.findByRole("button", { name: "Actions for Backend" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Rotate key/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "Rotate Backend" }));
    expect(dialog.getByRole("radio", { name: /^Full access/, checked: true })).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Create key" }));

    await screen.findByRole("dialog", { name: "Copy your key now" });
    const post = fetch.mock.calls.find(([path, init]) => path === "/console/v2/tokens" && init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body ?? "null"))).toEqual({ name: "Backend (new)" });
  });

  const name = "Automation";
  it.each([
    { access: "Full access", body: { name } },
    { access: "Limited", body: { name, scopes: ["agent:run", "agent:read"] } },
  ])("creates a key with $access and reveals the token", async ({ access, body }) => {
    const token = "cr_live_tnt_1.key_2_test_fixture";
    const fetch = renderTokens([backendKey], token);
    fireEvent.click(await screen.findByRole("button", { name: "New key" }));

    const dialog = within(screen.getByRole("dialog", { name: "New API key" }));
    fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: name } });
    fireEvent.click(dialog.getByRole("radio", { name: new RegExp(`^${access}`) }));
    if (access === "Limited") {
      fireEvent.click(dialog.getByRole("checkbox", { name: /^Manage agents/, checked: true }));
    }
    fireEvent.click(dialog.getByRole("button", { name: "Create key" }));

    const reveal = within(await screen.findByRole("dialog", { name: "Copy your key now" }));
    expect(reveal.getByText(token)).toBeTruthy();
    expect(reveal.getByText("SHOWN ONCE")).toBeTruthy();
    expect(reveal.getByRole("button", { name: "Copy" })).toBeTruthy();
    // A plain new key has nothing to revoke.
    expect(reveal.queryByRole("button", { name: /^Revoke/ })).toBeNull();
    const post = fetch.mock.calls.find(([path, init]) => path === "/console/v2/tokens" && init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body ?? "null"))).toEqual(body);
  });
});

describe("model settings", () => {
  it("shows a model the account's own provider bills with a dash in its price", async () => {
    const own: Model = { ...includedModel, id: "openrouter/house", provider: "openrouter", modelId: "house", maxTokens: 16000, cost: null };
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/console/v2/providers") return json({ providers: [] });
      if (path === "/console/v3/models?include=unavailable&limit=100") return json({ models: [own], nextCursor: null });
      throw new Error(`Unexpected request: ${path}`);
    }));
    render(<ModelsPage />);

    const row = within(await screen.findByRole("row", { name: /openrouter\/house/ }));
    expect(row.getByText("–")).toBeTruthy();
    expect(row.queryByText("-")).toBeNull();
    const keys = within(screen.getByRole("region", { name: /^Your own model keys/ }));
    expect(await keys.findByText("No keys yet. Included models bill your credit.")).toBeTruthy();
  });

  it("lists configured providers and shows model access for Available and All", async () => {
    const anthropicModel: Model = {
      id: "anthropic/claude-sonnet-4-0",
      provider: "anthropic",
      modelId: "claude-sonnet-4-0",
      reasoning: true,
      maxTokens: 64000,
      input: ["text", "image"],
      cost: { input: 3, output: 15 },
      available: true,
    };
    const retiredModel: Model = {
      ...includedModel,
      id: "openai/gpt-4",
      modelId: "gpt-4",
      available: false,
      unavailableReason: "retired",
    };
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/console/v2/providers") return json({ providers: [anthropicKey] });
      if (path === "/console/v3/models?include=unavailable&limit=100") return json({ models: [anthropicModel, includedModel, xaiModel, retiredModel], nextCursor: null });
      throw new Error(`Unexpected request: ${path}`);
    }));
    render(<ModelsPage />);

    const keys = screen.getByRole("region", { name: /^Your own model keys/ });
    expect(await within(keys).findByText("Anthropic")).toBeTruthy();
    const anthropicRow = within(await screen.findByRole("row", { name: /anthropic\/claude-sonnet-4-0/ }));
    const openaiRow = within(screen.getByRole("row", { name: /openai\/gpt-5/ }));
    expect(anthropicRow.getByRole("cell", { name: "Your key" })).toBeTruthy();
    expect(openaiRow.getByRole("cell", { name: "Included" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Available", pressed: true })).toBeTruthy();
    expect(screen.queryByText(xaiModel.id)).toBeNull();
    expect(screen.queryByText(retiredModel.id)).toBeNull();

    expect(screen.getByRole("region", { name: "Prices and access" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "All" }));

    const xaiRow = within(screen.getByRole("row", { name: /xai\/grok/ }));
    const retiredRow = within(screen.getByRole("row", { name: /openai\/gpt-4/ }));
    expect(xaiRow.getByRole("cell", { name: /^Needs your key/ })).toBeTruthy();
    expect(retiredRow.getByRole("cell", { name: "Retired" })).toBeTruthy();
  });

  it("adds an xAI key from a model that needs one", async () => {
    const providers: ProviderEntry[] = [];
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/console/v2/providers") return json({ providers });
      if (path === "/console/v3/models?include=unavailable&limit=100") return json({ models: [xaiModel], nextCursor: null });
      if (path === "/console/v2/providers/xai" && init?.method === "PUT") {
        providers.push({ ...anthropicKey, provider: "xai" });
        return json({});
      }
      throw new Error(`Unexpected request: ${init?.method} ${path}`);
    });
    vi.stubGlobal("fetch", fetch);
    render(<ModelsPage />);

    fireEvent.click(screen.getByRole("button", { name: "All" }));
    const row = within(await screen.findByRole("row", { name: /xai\/grok/ }));
    const access = within(row.getByRole("cell", { name: /^Needs your key/ }));
    fireEvent.click(access.getByRole("button", { name: "Add key" }));

    const dialog = within(screen.getByRole("dialog", { name: "Add xAI key" }));
    // Advanced says what it holds, and the key set is a "model key set", optional.
    fireEvent.click(dialog.getByRole("button", { name: "Advanced · base URL, API style, model key set" }));
    expect(dialog.getByLabelText(/^Model key set\s*\(optional\)$/)).toBeTruthy();
    expect(dialog.getByLabelText(/^Base URL\s*\(optional\)$/)).toBeTruthy();
    const apiKey = "xai-test-fixture";
    fireEvent.change(dialog.getByLabelText("xAI API key"), { target: { value: apiKey } });
    fireEvent.click(dialog.getByRole("button", { name: "Save key" }));

    const keys = within(await screen.findByRole("region", { name: /^Your own model keys/ }));
    expect(await keys.findByText("xAI")).toBeTruthy();
    const put = fetch.mock.calls.find(([path, init]) => path === "/console/v2/providers/xai" && init?.method === "PUT");
    expect(JSON.parse(String(put?.[1]?.body ?? "null"))).toEqual({ apiKey });
  });
});

describe("billing settings", () => {
  it("counts this UTC month's spend from /v2/usage, not the billing summary's rows", async () => {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).toISOString().slice(0, 10);
    const fetch = vi.fn(async (path: string) => {
      if (path === "/console/v2/usage?days=31") {
        return json({ days: [
          { day: today, model: "openai/gpt-5", kind: "turn", cost: 1.5, platformCost: 1.5, responses: 3, input: 900, output: 90 },
          { day: today, model: "vm", kind: "vm", cost: 0.25, platformCost: 0.25, responses: 0, input: 0, output: 0 },
          { day: lastMonth, model: "openai/gpt-5", kind: "turn", cost: 9, platformCost: 9, responses: 20, input: 9000, output: 900 },
        ] });
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetch);
    // The billing summary's own rows disagree on purpose: the page must not use them.
    renderBilling({ usage: [{ day: today, model: "openai/gpt-5", runsCount: 1, inputTokens: 1, outputTokens: 1, vmMs: 0, costUsd: 0.1 }] });

    expect(await screen.findByText("$1.75")).toBeTruthy();
    expect(screen.getByText(/spent this month/)).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith("/console/v2/usage?days=31", expect.objectContaining({ method: "GET" }));
  });

  it("says at $0 with no free credit that included models can't run, as the app's credit alert does", () => {
    renderBilling({ balanceUsd: 0 });

    expect(screen.getByRole("status").textContent).toBe("Your credit is $0.00. Agents on included models can't run until you add credit.");
    expect(screen.getByRole("link", { name: "or use your own model key" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Add credit" })).toHaveLength(1);
  });

  it("shows credit, activity notes, and the concurrency limit", () => {
    renderBilling({
      recent: [{ id: "led_1", refId: "initial_grant", amountUsd: 25, kind: "grant", note: "Initial credits", createdAt: Date.UTC(2026, 10, 30, 12) }],
    });

    expect(screen.getAllByRole("heading", { level: 2 }).map(heading => heading.textContent)).toEqual(["Credit", "Plan and limits", "Activity"]);
    expect(within(screen.getByRole("region", { name: "Credit" })).getByText(/running time/)).toBeTruthy();

    expect(screen.getByText("$25.00")).toBeTruthy();
    expect(screen.getByText("Initial credits")).toBeTruthy();
    expect(screen.queryByText("Credit grant")).toBeNull();
    expect(screen.getByText("Running at once")).toBeTruthy();
    expect(screen.getByText("Up to 25")).toBeTruthy();
    expect(screen.getByText("600 a minute")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add credit" })).toBeTruthy();
  });

  it("combines consecutive same-day usage charges into one row", () => {
    renderBilling({
      recent: [
        { id: "led_1", refId: "run_1", amountUsd: -1, kind: "usage", note: "First model call", createdAt: new Date(2026, 10, 30, 12).getTime() },
        { id: "led_2", refId: "run_2", amountUsd: -2, kind: "usage", note: "Second model call", createdAt: new Date(2026, 10, 30, 13).getTime() },
      ],
    });

    const row = within(screen.getByRole("row", { name: /Agent usage/ }));
    expect(row.getByText("Agent usage")).toBeTruthy();
    expect(row.getByText(/2 charges/)).toBeTruthy();
    expect(row.getByRole("cell", { name: "−$3.00" })).toBeTruthy();
  });

  it("names a checkout \"Credit added\", keeping \"top-up\" for the automatic kind", () => {
    renderBilling({
      recent: [
        { id: "led_1", refId: "stripe:pi_1", amountUsd: 20, kind: "topup", note: null, createdAt: new Date(2026, 10, 30, 12).getTime() },
      ],
    });

    expect(within(screen.getByRole("row", { name: /\+\$20\.00/ })).getByText("Credit added")).toBeTruthy();
    expect(screen.queryByText(/top-up/i)).toBeNull();
  });

  it("says at $0 that included models need credit, and shows the free credit for own keys", () => {
    renderBilling({ balanceUsd: 0, infraCreditUsd: 5 });

    expect(screen.getByRole("status").textContent).toBe("Included models need credit. Agents on your own model key still run.");
    expect(screen.getByRole("link", { name: "or add a model key" }).getAttribute("href")).toBe("/console/models");
    expect(screen.getByText("+$5.00")).toBeTruthy();
    expect(screen.getByText("for agents using your own model key")).toBeTruthy();
  });
});

describe("default model", () => {
  const counts = (followDefault: number, ownModel: number, ownModelInKeySet = 0) => ({ followDefault, ownModel, ownModelInKeySet });
  const platform: AccountSettings = {
    defaultModel: null, platformDefaultModel: "azure/gpt-6.1-terra", effectiveDefaultModel: "azure/gpt-6.1-terra", defaultModelAvailable: true,
    agents: counts(0, 0),
  };
  const agent = (id: string, key: string, model: string, keyScope: string | null = null): AgentSummary => ({
    id, key, model, keyScope, repoId: null, branch: "refs/heads/main", definition: null, createdAt: 1, updatedAt: 2,
  });
  const me: Partial<Me> = { balanceUsd: 20, defaultModel: "azure/gpt-6.1-terra" };
  // The section is labelled "Account default" too; the picker is its button.
  const picker = () => screen.queryAllByLabelText("Account default").find(element => element.tagName === "BUTTON");

  function renderDefault(settings: AccountSettings | (() => Response), options: {
    agents?: AgentSummary[]; me?: Partial<Me>; canAddCredit?: boolean; refuse?: Record<string, string>; pageSize?: number;
  } = {}) {
    const writes: { method: string; path: string; body: unknown }[] = [];
    const pages: string[] = [];
    let current = typeof settings === "function" ? undefined : { ...settings };
    const all = options.agents ?? [];
    const size = options.pageSize ?? 200;
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (method !== "GET") writes.push({ method, path, body });
      if (path === "/console/v2/settings") {
        if (!current) return (settings as () => Response)();
        if (method === "PATCH") current = { ...current, defaultModel: body.defaultModel, effectiveDefaultModel: body.defaultModel ?? current.platformDefaultModel, defaultModelAvailable: true };
        return json(current);
      }
      if (path.startsWith("/console/v2/agents?")) {
        pages.push(path);
        const query = new URLSearchParams(path.slice(path.indexOf("?") + 1));
        const from = Number(query.get("cursor") ?? 0);
        const next = from + size;
        return json({ agents: all.slice(from, next), total: all.length, ...(next < all.length ? { nextCursor: String(next) } : {}) });
      }
      if (path === "/console/v2/me") return json(options.me ?? me);
      if (path === "/console/v2/providers") return json({ providers: [] });
      if (path.startsWith("/console/v3/models")) return json({ models: [includedModel], nextCursor: null });
      const switched = /^\/console\/v2\/agents\/([^/]+)\/model$/.exec(path);
      if (switched && method === "PATCH") {
        const code = options.refuse?.[switched[1]];
        if (code) return new Response(JSON.stringify({ error: { code, message: code } }), { status: 409 });
        return json({ model: "camelrun/default", changed: true });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    }));
    render(<ModelsPage canAddCredit={options.canAddCredit} />);
    return { writes, pages };
  }

  it("counts every agent on the server, walks them all page by page, and names who didn't switch and why", async () => {
    const many = Array.from({ length: 450 }, (_, index) => agent(`agt_${String(index).padStart(3, "0")}`, `bot-${index}`, "openai/gpt-5"));
    const { writes, pages } = renderDefault({ ...platform, agents: counts(1, 452, 1) }, {
      agents: [agent("agt_f", "follower", "camelrun/default"), ...many, agent("agt_b", "beta", "anthropic/claude-sonnet-4-5"), agent("agt_s", "scoped", "gemini/gemini-2.5-pro", "research")],
      refuse: { agt_b: "agent_busy", agt_007: "model_unavailable" },
    });

    // The line says why the key-set agent keeps its model; the button counts the rest.
    expect(await screen.findByText("452 agents have a model of their own. 1 uses a model key set, so it keeps its model.")).toBeTruthy();
    expect(picker()?.textContent).toBe("Platform default (azure/gpt-6.1-terra)");
    fireEvent.click(screen.getByRole("button", { name: "Switch 451 to the default" }));

    const dialog = within(await screen.findByRole("alertdialog", { name: "Switch 451 agents to the account default?" }));
    expect(await dialog.findByRole("button", { name: "Show the 451 agents" })).toBeTruthy();
    expect(pages).toEqual([
      "/console/v2/agents?limit=200&order=id",
      "/console/v2/agents?limit=200&order=id&cursor=200",
      "/console/v2/agents?limit=200&order=id&cursor=400",
    ]);
    expect(dialog.getByText("scoped").closest("p")?.textContent).toBe("scoped keeps its model: it uses a model key set, whose keys may not cover the default. Switch it from its settings.");
    fireEvent.click(dialog.getByRole("button", { name: "Switch 451 agents" }));

    const done = await screen.findByText("Switched 449 agents to the default.");
    const block = within(done.closest("[role=status]") as HTMLElement);
    expect(block.getByText(/is busy: switch it when its run ends\.$/).textContent).toBe("beta is busy: switch it when its run ends.");
    expect(block.getByText(/can't follow the default/).textContent).toBe("bot-7 can't follow the default: its model key set has no key for azure/gpt-6.1-terra.");
    expect(block.getByRole("link", { name: "bot-7" }).getAttribute("href")).toBe("/console/agents/agt_007/settings");
    expect(writes.filter(write => write.method === "PATCH")).toHaveLength(451);
    expect(writes.find(write => write.path === "/console/v2/agents/agt_000/model")?.body).toEqual({ model: "camelrun/default", expectedModel: "openai/gpt-5" });
  });

  it("names every key-set agent the switch leaves out, behind a fold", async () => {
    renderDefault({ ...platform, agents: counts(0, 3, 2) }, {
      agents: [agent("agt_a", "alpha", "openai/gpt-5"), agent("agt_s1", "scoped-one", "gemini/gemini-2.5-pro", "research"), agent("agt_s2", "scoped-two", "gemini/gemini-2.5-pro", "sales")],
    });

    expect(await screen.findByText("3 agents have a model of their own. 2 use model key sets, so they keep theirs.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Switch 1 to the default" }));
    const dialog = within(await screen.findByRole("alertdialog", { name: "Switch alpha to the account default?" }));
    expect(await dialog.findByText("2 agents in model key sets keep their model: those keys may not cover the default. Switch them from their settings.")).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Show the 2 in model key sets" }));
    expect(dialog.getByRole("link", { name: "scoped-one" })).toBeTruthy();
    expect(dialog.getByRole("link", { name: "scoped-two" })).toBeTruthy();
  });

  it("goes back to the platform default with Save, saying how many agents move", async () => {
    const { writes } = renderDefault({ ...platform, defaultModel: "openai/gpt-5", effectiveDefaultModel: "openai/gpt-5", agents: counts(3, 0) });

    await waitFor(() => expect(picker()?.textContent).toBe("openai/gpt-5"));
    fireEvent.click(picker()!);
    fireEvent.click(await screen.findByRole("option", { name: /^Platform default/ }));
    expect(screen.getByRole("status").textContent).toBe("3 agents that follow the default switch to azure/gpt-6.1-terra at their next run.");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Saved. Agents that follow the default use it from their next run.")).toBeTruthy();
    expect(writes).toEqual([{ method: "PATCH", path: "/console/v2/settings", body: { defaultModel: null } }]);
    expect(picker()?.textContent).toBe("Platform default (azure/gpt-6.1-terra)");
    // Nothing to switch: every agent follows the default.
    expect(screen.queryByRole("button", { name: /to the default$/ })).toBeNull();
  });

  it("warns when the default can't run, offers its fix, and doesn't offer the switch", async () => {
    renderDefault({ ...platform, defaultModel: "xai/grok", effectiveDefaultModel: "xai/grok", defaultModelAvailable: false, defaultModelUnavailableReason: "no_tenant_key", agents: counts(0, 4) });

    const warning = await screen.findByText(/needs your xAI key/);
    expect(warning.closest("p")?.textContent).toBe("xai/grok needs your xAI key, so agents that follow the default can't run. Add your xAI key or pick another model.");
    expect(screen.queryByRole("button", { name: /to the default$/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add xAI key" }));
    expect(await screen.findByRole("dialog", { name: "Add xAI key" })).toBeTruthy();
  });

  it("on starter credit: names the model agents really run on, and the server's reason a default can't run", async () => {
    renderDefault({ ...platform, effectiveDefaultModel: "azure/gpt-6-luna", starterCreditModel: "azure/gpt-6-luna" });
    await waitFor(() => expect(picker()?.textContent).toBe("Starter credit's model (azure/gpt-6-luna)"));
    expect(screen.getByRole("status").textContent).toBe("Your starter credit pays for azure/gpt-6-luna, so that's what agents that follow the default run on. Once you add credit, they move to azure/gpt-6.1-terra.");
    cleanup();

    renderDefault({ ...platform, platformDefaultModel: "azure/gpt-6-luna", effectiveDefaultModel: "azure/gpt-6-luna", starterCreditModel: "azure/gpt-6-luna" });
    await waitFor(() => expect(picker()?.textContent).toBe("Platform default (azure/gpt-6-luna)"));
    expect(screen.getByRole("status").textContent).toBe("Your starter credit pays for azure/gpt-6-luna, which is the platform default. Add credit or a provider key to run other models.");
    cleanup();

    renderDefault({ ...platform, defaultModel: "openai/gpt-5", effectiveDefaultModel: "openai/gpt-5", starterCreditModel: "azure/gpt-6-luna", defaultModelAvailable: false, defaultModelUnavailableReason: "starter_credit_only" });
    const warning = await screen.findByText(/only pays for/);
    expect(warning.closest("p")?.textContent).toBe("Your starter credit only pays for azure/gpt-6-luna. Agents that follow the default can't run on openai/gpt-5 until you add credit or a key.");
    expect(screen.getByRole("link", { name: "Add credit" }).getAttribute("href")).toBe("/console/settings/billing?add=credit");
  });

  it("offers members an admin or key when the default needs paid credit", async () => {
    renderDefault({
      ...platform, defaultModel: "openai/gpt-5", effectiveDefaultModel: "openai/gpt-5", starterCreditModel: "azure/gpt-6-luna",
      defaultModelAvailable: false, defaultModelUnavailableReason: "starter_credit_only",
    }, { canAddCredit: false });
    const warning = await screen.findByText(/only pays for/);
    expect(warning.closest("p")?.textContent).toContain("ask an admin to add credit or add a key");
    expect(screen.queryByRole("link", { name: "Add credit" })).toBeNull();
  });

  it("explains, without a picker, when the account can't set one yet", async () => {
    vi.useFakeTimers();
    let updating = true;
    renderDefault(() => Response.json({ error: { code: updating ? "settings_unavailable" : "unavailable", message: "Not yet" } }, { status: 503 }));
    await act(() => vi.advanceTimersByTimeAsync(4999));
    expect(screen.queryByText(/^You can choose one here/)).toBeNull();
    expect(picker()).toBeUndefined();
    updating = false;
    await act(() => vi.advanceTimersByTimeAsync(1));
    const note = screen.getByText(/^You can choose one here once your account finishes updating, within a day\./);
    expect(note.textContent).toContain("Until then, agents that follow the default use azure/gpt-6.1-terra.");
    expect(picker()).toBeUndefined();
  });
});
