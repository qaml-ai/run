import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
  render(<TokensPage />);
  return fetch;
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
});

describe("API key settings", () => {
  it("shows the short key, full access, and last-used status", async () => {
    renderTokens([backendKey]);

    // The file's first render (and the tooltip's delay) can pass a second on a loaded CI runner.
    const row = within(await screen.findByRole("row", { name: /Backend/ }, { timeout: 3000 }));
    expect(row.getByText("Backend")).toBeTruthy();
    // The whole hint: the stored beginning's last four, and "…" because the key goes on past them.
    const keyCell = within(row.getByRole("cell", { name: "cr_live_…1234…" }));
    expect(row.getByRole("cell", { name: "Full access" })).toBeTruthy();
    // A key that was never used shows the muted dash, read out as "Never used".
    expect(row.getByRole("cell", { name: "Never used" }).textContent).toBe("–Never used");
    expect(screen.queryByText(backendKey.prefix)).toBeNull();

    const keyHint = keyCell.getByText("cr_live_…1234…");
    fireEvent.mouseEnter(keyHint);
    fireEvent.mouseMove(keyHint);

    expect(await screen.findByText(backendKey.prefix, {}, { timeout: 3000 })).toBeTruthy();
  });

  it("lists each scope for a limited key", async () => {
    renderTokens([{ ...backendKey, scopes: ["agent:run", "agent:read"] }]);

    const row = within(await screen.findByRole("row", { name: /Backend/ }));
    expect(row.getByText("agent:run")).toBeTruthy();
    expect(row.getByText("agent:read")).toBeTruthy();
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

    const dialog = within(await screen.findByRole("dialog", { name: "New API key" }));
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
    const dialog = within(await screen.findByRole("dialog", { name: "New API key" }));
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
      if (path === "/console/v2/models?include=unavailable") return json([own]);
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
      if (path === "/console/v2/models?include=unavailable") return json([anthropicModel, includedModel, xaiModel, retiredModel]);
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
      if (path === "/console/v2/models?include=unavailable") return json([xaiModel]);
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

  it("says at $0 that included models need credit, and shows the free credit for own keys", () => {
    renderBilling({ balanceUsd: 0, infraCreditUsd: 5 });

    expect(screen.getByRole("status").textContent).toBe("Included models need credit. Agents on your own model key still run.");
    expect(screen.getByRole("link", { name: "or add a model key" }).getAttribute("href")).toBe("/console/settings/models");
    expect(screen.getByText("+$5.00")).toBeTruthy();
    expect(screen.getByText("for agents using your own model key")).toBeTruthy();
  });
});

describe("default model", () => {
  const platform: AccountSettings = {
    defaultModel: null, platformDefaultModel: "azure/gpt-6.1-terra", effectiveDefaultModel: "azure/gpt-6.1-terra", defaultModelAvailable: true,
  };
  const agent = (id: string, key: string, model: string): AgentSummary => ({
    id, key, model, repoId: null, branch: "refs/heads/main", definition: null, createdAt: 1, updatedAt: 2,
  });
  const me: Partial<Me> = { balanceUsd: 20, defaultModel: "azure/gpt-6.1-terra" };
  // The section is labelled "Default model" too; the picker is its button.
  const picker = () => screen.queryAllByLabelText("Account default").find(element => element.tagName === "BUTTON");

  function renderDefault(settings: AccountSettings | (() => Response), options: { agents?: AgentSummary[]; me?: Partial<Me>; busy?: string[] } = {}) {
    const writes: { method: string; path: string; body: unknown }[] = [];
    let current = typeof settings === "function" ? undefined : { ...settings };
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (method !== "GET") writes.push({ method, path, body });
      if (path === "/console/v2/settings") {
        if (!current) return (settings as () => Response)();
        if (method === "PATCH") current = { ...current, defaultModel: body.defaultModel, effectiveDefaultModel: body.defaultModel ?? current.platformDefaultModel, defaultModelAvailable: true };
        return json(current);
      }
      if (path === "/console/v2/agents") return json({ agents: options.agents ?? [] });
      if (path === "/console/v2/me") return json(options.me ?? me);
      if (path === "/console/v2/providers") return json({ providers: [] });
      if (path.startsWith("/console/v2/models")) return json([includedModel]);
      const switched = /^\/console\/v2\/agents\/([^/]+)\/model$/.exec(path);
      if (switched && method === "PATCH") {
        if (options.busy?.includes(switched[1])) {
          return new Response(JSON.stringify({ error: { code: "agent_busy", message: "The agent has work in progress" } }), { status: 409 });
        }
        return json({ model: "camelrun/default", changed: true });
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    }));
    render(<ModelsPage />);
    return writes;
  }

  it("names the platform default, then switches agents with a model of their own and reports a busy one", async () => {
    const writes = renderDefault(platform, {
      agents: [
        agent("agt_f", "follower", "camelrun/default"), agent("agt_a", "alpha", "openai/gpt-5"),
        agent("agt_b", "beta", "anthropic/claude-sonnet-4-5"), { ...agent("agt_s", "scoped", "gemini/gemini-2.5-pro"), keyScope: "research" },
      ],
      busy: ["agt_b"],
    });

    // Every agent with its own model is counted; the one in a model key set can't switch here.
    expect(await screen.findByText("3 agents have a model of their own. 2 can switch.")).toBeTruthy();
    expect(picker()?.textContent).toBe("Platform default (azure/gpt-6.1-terra)");
    fireEvent.click(screen.getByRole("button", { name: "Switch 2 to the default" }));

    const dialog = within(await screen.findByRole("alertdialog", { name: "Switch 2 agents to the account default?" }));
    expect(dialog.getByText(/^From their next run they use/).textContent).toContain("azure/gpt-6.1-terra");
    // One in a model key set is left out, and the dialog says why.
    expect(dialog.getByText("scoped").closest("p")?.textContent).toBe("scoped stays as it is: it uses a model key set. Switch it from its settings.");
    expect(dialog.getByRole("link", { name: "scoped" }).getAttribute("href")).toBe("/console/agents/agt_s/settings");
    fireEvent.click(dialog.getByRole("button", { name: "Show the 2 agents" }));
    expect(dialog.getByText("alpha")).toBeTruthy();
    expect(dialog.getByText("beta")).toBeTruthy();
    expect(dialog.queryByText("follower")).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Switch 2 agents" }));

    const done = await screen.findByText(/^Switched 1 agent\./);
    expect(done.textContent).toBe("Switched 1 agent. beta is busy: switch it when its run ends. ");
    expect(within(done).getByRole("link", { name: "beta" }).getAttribute("href")).toBe("/console/agents/agt_b/settings");
    expect(writes.filter(write => write.method === "PATCH").map(write => [write.path, write.body]).sort()).toEqual([
      ["/console/v2/agents/agt_a/model", { model: "camelrun/default", expectedModel: "openai/gpt-5" }],
      ["/console/v2/agents/agt_b/model", { model: "camelrun/default", expectedModel: "anthropic/claude-sonnet-4-5" }],
    ]);
    expect(screen.getByRole("button", { name: "Switch 2 to the default" })).toBeTruthy();
  });

  it("goes back to the platform default with Save, saying when it applies", async () => {
    const writes = renderDefault({ ...platform, defaultModel: "openai/gpt-5", effectiveDefaultModel: "openai/gpt-5" });

    await waitFor(() => expect(picker()?.textContent).toBe("openai/gpt-5"));
    fireEvent.click(picker()!);
    fireEvent.click(await screen.findByRole("option", { name: /^Platform default/ }));
    expect(screen.getByRole("status").textContent).toBe("New agents use azure/gpt-6.1-terra from now on.");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Saved. Agents that follow the default use it from their next run.")).toBeTruthy();
    expect(writes).toEqual([{ method: "PATCH", path: "/console/v2/settings", body: { defaultModel: null } }]);
    expect(picker()?.textContent).toBe("Platform default (azure/gpt-6.1-terra)");
    // Nothing to switch: every listed agent follows the default.
    expect(screen.queryByRole("button", { name: /^Switch/ })).toBeNull();
  });

  it("warns when the default can't run, and why", async () => {
    renderDefault({ ...platform, defaultModel: "xai/grok", effectiveDefaultModel: "xai/grok", defaultModelAvailable: false, defaultModelUnavailableReason: "no_tenant_key" });

    const warning = await screen.findByText(/needs your xAI key/);
    expect(warning.closest("p")?.textContent).toBe("xai/grok needs your xAI key, so agents that follow the default can't run. Add your xAI key or pick another model.");
    // Nothing offers to move more agents onto it; the fix is one click away.
    expect(screen.queryByRole("button", { name: /to the default$/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add xAI key" }));
    expect(await screen.findByRole("dialog", { name: "Add xAI key" })).toBeTruthy();
  });

  it("says starter credit covers one model when the default is another", async () => {
    renderDefault({ ...platform, defaultModel: "openai/gpt-5", effectiveDefaultModel: "openai/gpt-5" }, {
      me: { balanceUsd: 0, starterCreditUsd: 1, starterCreditModel: "azure/gpt-6-luna", defaultModel: "openai/gpt-5" },
    });

    const warning = await screen.findByText(/only pays for/);
    expect(warning.closest("p")?.textContent).toBe("Your starter credit only pays for azure/gpt-6-luna. Agents that follow the default can't run on openai/gpt-5 until you add credit or a key.");
    expect(screen.getByRole("link", { name: "Add credit" }).getAttribute("href")).toBe("/console/settings/billing");
  });

  it("explains, without a picker, when the account can't set one yet", async () => {
    renderDefault(() => new Response(JSON.stringify({ error: { code: "settings_unavailable", message: "Not yet" } }), { status: 503 }));

    const note = await screen.findByText(/^You can choose one here once your account finishes updating, within a day\./);
    expect(note.textContent).toContain("Until then, agents that follow the default use azure/gpt-6.1-terra.");
    expect(picker()).toBeUndefined();
  });
});
