import "./use-old-console";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentDetail, Billing, ApiToken, Model, ProviderEntry } from "../web/lib/api";
import { BillingContext } from "../web/lib/billing-context";
import { FOLLOW_DEFAULT } from "../web/lib/default-model";
import { NewAgentSheet } from "../web/components/agent-new-sheet";
import { BalanceAlert } from "../web/components/billing-banner";
import { AgentSettings } from "../web/pages/agent/settings";
import type { Role } from "../web/lib/team";
import { canonicalKeyProvider, keyProviders, PROVIDERS, providerName, secretLabel } from "../web/lib/providers";
import { ModelCombobox } from "../web/components/model-combobox";
import { DefinitionSheet } from "../web/pages/definitions";
import { ModelsPage } from "../web/pages/models";
import { tagsThatFit, TokensPage } from "../web/pages/tokens";
import { samKey } from "./team-fixtures";

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

const memberAccessDescription = "Everything a member can do, including making keys. Not people or billing.";
const createdMemberDescription = "You won't see it again. It can do everything a member can, including making keys. Not people or billing.";

const backendKey: ApiToken = {
  id: "key_1",
  name: "Backend",
  prefix: "cr_live_tnt_1.abc_1234...",
  scopes: ["*"],
  createdAt: Date.UTC(2026, 10, 30, 12),
  lastUsedAt: null,
};

function renderTokens(tokens: ApiToken[], role: Role = "admin") {
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/console/v2/tokens" && init?.method === "GET") return json({ tokens });
    if (path === "/console/v2/tokens" && init?.method === "POST") return json({ token: "test-key" });
    throw new Error(`Unexpected request: ${init?.method} ${path}`);
  });
  vi.stubGlobal("fetch", fetch);
  render(<TokensPage role={role} />);
  return fetch;
}

function mockModels(models: Model[], providers: ProviderEntry[] = [], connected = false, status = "") {
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/console/v2/me") return json({ defaultModel: "azure/gpt-6-luna" });
    if (path === "/console/v2/settings") return json({ platformDefaultModel: "azure/gpt-6-luna", defaultModelAvailable: true });
    if (path === "/console/v2/definitions") return json({ definitions: [] });
    if (path === "/console/v2/repos") return json({ repos: [] });
    if (path === "/console/v3/models?limit=100" || path.startsWith("/console/v3/models?include=unavailable&keyScope=")) return json({ models, nextCursor: null });
    if (path === "/console/v2/providers") return json({ providers });
    if (path === "/console/v2/providers/context" && init?.method !== "PUT") return json({ oauth: { configured: true, connected, status } });
    if (path === "/console/v2/providers/context/oauth" && init?.method === "DELETE") {
      connected = false;
      return json({ revoked: true });
    }
    if (path === "/console/v3/models?include=unavailable&limit=100") return json({ models, nextCursor: null });
    if (path.startsWith("/console/v2/providers/") && init?.method === "PUT") return json({});
    throw new Error(`Unexpected request: ${init?.method} ${path}`);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function renderModels(models: Model[], providers: ProviderEntry[] = [], connected = false, status = "") {
  const fetch = mockModels(models, providers, connected, status);
  render(<ModelsPage />);
  return fetch;
}

const writes = (fetch: ReturnType<typeof vi.fn>) =>
  (fetch.mock.calls as [string, RequestInit | undefined][]).filter(([, init]) => init?.method && init.method !== "GET");

afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("API key scopes on one line", () => {
  it("shows a member their key's access, last use and creator", async () => {
    renderTokens([samKey, { ...backendKey, scopes: [], createdBy: null }], "member");

    const memberKey = within(await screen.findByRole("row", { name: /Build server/ }));
    expect(memberKey.getByRole("cell", { name: "Member access" })).toBeTruthy();
    const nameCell = memberKey.getByRole("cell", { name: /^Build server/ });
    expect(within(nameCell).getAllByText("Made by Sam Lee")).toHaveLength(2);
    for (const fact of ["cr_live_…sam_", "Member access", "Never used"]) {
      expect(nameCell.textContent).toContain(fact);
    }
    const legacyKey = within(screen.getByRole("row", { name: /Backend/ }));
    expect(legacyKey.getByRole("cell", { name: "Full access" })).toBeTruthy();
    expect(legacyKey.queryByText(/^Made by/)).toBeNull();
  });

  it("shows Member access on desktop and phone and explains the scope to an admin", async () => {
    renderTokens([samKey], "admin");
    const row = within(await screen.findByRole("row", { name: /Build server/ }));
    const phone = within(row.getByRole("cell", { name: /^Build server/ }));
    expect(phone.getByText("Member access")).toBeTruthy();

    const access = within(row.getByRole("cell", { name: "Member access" })).getByText("Member access");
    fireEvent.focus(access);
    fireEvent.mouseEnter(access);
    fireEvent.mouseMove(access);
    expect(await screen.findByText(memberAccessDescription, {
      selector: "[data-slot=tooltip-content]",
    })).toBeTruthy();
  });

  it("fits as many tags as leave room for +N, and always the first", () => {
    expect(tagsThatFit([80, 70, 75], 24, 300)).toBe(3);
    // 80 + 4 + 70 + 4 + 24 = 182 fits in 190; the third would not.
    expect(tagsThatFit([80, 70, 75], 24, 190)).toBe(2);
    expect(tagsThatFit([80, 70, 75], 24, 120)).toBe(1);
    expect(tagsThatFit([80, 70, 75], 24, 40)).toBe(1);
    expect(tagsThatFit([80], 24, 60)).toBe(1);
  });

  it("shows the first scopes and +N, with every scope in the tooltip, when they don't fit", async () => {
    // Each tag is 8px a character plus its padding; the cell's line is 150px wide.
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.slot === "tag" ? (this.textContent ?? "").length * 8 + 14 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(150);
    renderTokens([{ ...backendKey, scopes: ["agent:admin", "agent:run", "agent:read"] }]);

    const row = await screen.findByRole("row", { name: /Backend/ });
    const shown = [...row.querySelectorAll("[data-slot=tag]")].filter(tag => !tag.closest("[aria-hidden=true]"));
    expect(shown.map(tag => tag.textContent)).toEqual(["agent:admin", "+2"]);
    const more = within(row).getByLabelText("2 more: agent:run, agent:read");
    fireEvent.focus(more);
    fireEvent.mouseEnter(more);
    fireEvent.mouseMove(more);
    const tip = await screen.findByText("agent:read", { selector: "[data-slot=tooltip-content] span span" }, { timeout: 3000 });
    expect(tip.parentElement?.textContent).toBe("agent:adminagent:runagent:read");
  });
});

describe("revoking a key", () => {
  it("names the key by its hint and says when it was last used", async () => {
    renderTokens([{ ...backendKey, lastUsedAt: Date.now() - 3 * 3_600_000 }]);
    fireEvent.click(await screen.findByRole("button", { name: "Actions for Backend" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Revoke key/ }));

    const confirm = await screen.findByRole("alertdialog", { name: "Revoke “Backend”?" });
    const text = (confirm.textContent ?? "").replace(/\s+/g, " ");
    expect(within(confirm).getByText("cr_live_…1234…").tagName).toBe("CODE");
    expect(text).toContain("This key, cr_live_…1234…, was last used 3h ago");
    expect(text).toContain("Anything still using it stops working right away. This can't be undone.");
  });

  it("says plainly when the key was never used", async () => {
    renderTokens([backendKey]);
    fireEvent.click(await screen.findByRole("button", { name: "Actions for Backend" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Revoke key/ }));

    const confirm = await screen.findByRole("alertdialog", { name: "Revoke “Backend”?" });
    expect((confirm.textContent ?? "").replace(/\s+/g, " ")).toContain("This key, cr_live_…1234…, has never been used. This can't be undone.");
  });
});

describe("New key", () => {
  it("offers Member access first and explains the created key to a member", async () => {
    renderTokens([samKey], "member");
    fireEvent.click(await screen.findByRole("button", { name: "New key" }));
    const dialog = within(screen.getByRole("dialog", { name: "New API key" }));
    const access = within(dialog.getByRole("radiogroup", { name: "Access" }));
    const member = access.getByRole("radio", { name: /^Member access/, checked: true });
    expect(access.getAllByRole("radio")[0]).toBe(member);
    expect(within(member).getByText(memberAccessDescription)).toBeTruthy();
    fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: "Deploys" } });
    fireEvent.click(dialog.getByRole("button", { name: "Create key" }));

    const created = within(await screen.findByRole("dialog", { name: "Copy your key now" }));
    expect(created.getByText(createdMemberDescription)).toBeTruthy();
  });

  it("keeps member access when an admin rotates a member key", async () => {
    const fetch = renderTokens([samKey], "admin");
    fireEvent.click(await screen.findByRole("button", { name: "Actions for Build server" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Rotate key/ }));

    const dialog = within(await screen.findByRole("dialog", { name: "Rotate Build server" }));
    expect(dialog.getByText("The new key starts with the same access as Build server. You'll see it once, then you can revoke the old one.")).toBeTruthy();
    const access = within(dialog.getByRole("radiogroup", { name: "Access" }));
    const member = access.getByRole("radio", { name: /^Member access/, checked: true });
    expect(access.getAllByRole("radio")[0]).toBe(member);
    expect(within(member).getByText(memberAccessDescription)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Create key" }));

    const created = within(await screen.findByRole("dialog", { name: "Copy your key now" }));
    expect(created.getByText(createdMemberDescription)).toBeTruthy();
    expect(writes(fetch)).toEqual([["/console/v2/tokens", expect.objectContaining({
      method: "POST", body: JSON.stringify({ name: "Build server (new)", scopes: ["member"] }),
    })]]);
  });

  it("checks on Create: a missing name says so at the field and takes focus, and nothing is sent", async () => {
    const fetch = renderTokens([backendKey]);
    fireEvent.click(await screen.findByRole("button", { name: "New key" }));
    const dialog = within(screen.getByRole("dialog", { name: "New API key" }));
    const create = dialog.getByRole<HTMLButtonElement>("button", { name: "Create key" });
    expect(create.disabled).toBe(false);
    // Full access says what it allows, keys included.
    expect(dialog.getByText("Everything your account can do, including making other keys.")).toBeTruthy();

    const name = dialog.getByRole("textbox", { name: "Name" });
    fireEvent.blur(name);
    fireEvent.click(create);
    expect(dialog.getByRole("alert").textContent).toBe("Give the key a name.");
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(name.getAttribute("aria-describedby")).toBe("key-name-error");
    await waitFor(() => expect(document.activeElement).toBe(name));
    expect(writes(fetch)).toEqual([]);

    // Fixing it clears the error.
    fireEvent.change(name, { target: { value: "Deploys" } });
    expect(dialog.queryByRole("alert")).toBeNull();
  });

  it("checks on Create that a limited key can do something", async () => {
    const fetch = renderTokens([backendKey]);
    fireEvent.click(await screen.findByRole("button", { name: "New key" }));
    const dialog = within(screen.getByRole("dialog", { name: "New API key" }));
    fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: "Deploys" } });
    fireEvent.click(dialog.getByRole("radio", { name: /^Limited/ }));
    for (const scope of [/^Manage agents/, /^Send runs/, /^Read agents/]) {
      fireEvent.click(dialog.getByRole("checkbox", { name: scope, checked: true }));
    }
    fireEvent.click(dialog.getByRole("button", { name: "Create key" }));

    expect(dialog.getByRole("alert").textContent).toBe("Choose at least one.");
    const first = dialog.getByRole("checkbox", { name: /^Manage agents/ });
    expect(first.getAttribute("aria-invalid")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(first));
    expect(writes(fetch)).toEqual([]);
  });
});

describe("API keys page copy", () => {
  it("keeps the page's sentence on where keys belong, and says every key is live", async () => {
    renderTokens([backendKey]);
    expect(await screen.findByText("Your server sends a key with every request. Keep it there, never in a browser or app.")).toBeTruthy();
    cleanup();
    renderTokens([]);
    expect(await screen.findByText(/Your server uses a key to start agents and send them runs\. Every key is live: there's no test mode\./)).toBeTruthy();
  });

  it("says in two sentences that there's no test mode and how a browser or app gets an agent token, with the docs", async () => {
    renderTokens([backendKey]);
    fireEvent.click(await screen.findByRole("button", { name: "About api keys" }));
    expect(await screen.findByText("Every key is live: there's no test mode.")).toBeTruthy();
    const tip = await screen.findByText(/uses an agent token/);
    expect(tip.textContent).toBe(
      "A browser or phone app uses an agent token (agt_tok_…) instead: your server gets one when it creates an agent, and it reaches only that agent.",
    );
    expect(screen.getByRole("link", { name: /API keys docs/ }).getAttribute("href")).toBe("https://camelai.com/docs/camelrun/authentication");
  });
});

describe("provider keys", () => {
  it("uses canonical dialog ids and matches both key aliases in either direction", () => {
    expect(canonicalKeyProvider("google")).toBe("gemini");
    expect(canonicalKeyProvider("openai-responses")).toBe("openai");
    expect(canonicalKeyProvider(" Anthropic ")).toBe("anthropic");
    for (const name of ["google", "gemini"]) expect(keyProviders(name)).toEqual(["gemini", "google"]);
    for (const name of ["openai", "openai-responses"]) expect(keyProviders(name)).toEqual(["openai", "openai-responses"]);
    expect(keyProviders("XAI")).toEqual(["xai"]);
  });

  it("offers to reconnect Context.dev", async () => {
    renderModels([], [], false, "reconnect_required");
    expect(await screen.findByText(/Reconnect required/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect with Context.dev" }).hasAttribute("disabled")).toBe(false);
  });

  it("confirms Context.dev revocation and reloads connection status", async () => {
    const fetch = renderModels([], [], true);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect Context.dev" }));
    expect(writes(fetch)).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(await screen.findByRole("button", { name: "Connect with Context.dev" })).toBeTruthy();
    expect(writes(fetch).map(([path]) => path)).toEqual(["/console/v2/providers/context/oauth"]);
  });

  it("names OpenAI's two kinds of key apart, and drops the duplicate OpenAI Responses", () => {
    const ids = PROVIDERS.map(provider => provider.id);
    expect(ids).not.toContain("openai-responses");
    expect(ids.indexOf("openai-codex")).toBe(ids.indexOf("openai") + 1);
    expect(providerName("openai-codex")).toBe("ChatGPT plan");
    expect(secretLabel("openai-codex")).toBe("ChatGPT access token");
    expect(secretLabel("anthropic")).toBe("Anthropic API key");
    // A key saved under the old name still has a name.
    expect(providerName("openai-responses")).toBe("OpenAI Responses");
  });

  it("offers OpenAI's API key and ChatGPT plan in the picker, and saves a ChatGPT access token as openai-codex", async () => {
    const fetch = renderModels([]);
    fireEvent.click(await screen.findByRole("button", { name: "Add provider key" }));
    const dialog = within(screen.getByRole("dialog", { name: "Add provider key" }));
    fireEvent.click(dialog.getByRole("button", { name: "Provider" }));

    const options = (await screen.findAllByRole("option")).map(option => option.textContent);
    expect(options).toContain("Context.dev · Web tools");
    expect(options).toContain("Firecrawl · Web tools");
    expect(options).toContain("OpenAI · API key");
    expect(options).toContain("ChatGPT plan · access token");
    expect(options.some(option => option?.includes("Responses"))).toBe(false);
    fireEvent.change(screen.getByRole("combobox", { name: "Search providers" }), { target: { value: "codex" } });
    expect((await screen.findAllByRole("option")).map(option => option.textContent)).toEqual(["ChatGPT plan · access token"]);
    fireEvent.click(screen.getByRole("option", { name: /ChatGPT plan/ }));

    const titled = within(await screen.findByRole("dialog", { name: "Add ChatGPT plan key" }));
    fireEvent.change(titled.getByLabelText("ChatGPT access token"), { target: { value: "chatgpt-token-fixture" } });
    fireEvent.click(titled.getByRole("button", { name: "Save key" }));
    await waitFor(() => expect(writes(fetch).map(([path]) => path)).toEqual(["/console/v2/providers/openai-codex"]));
  });

  it("checks on Save: no provider, then no key, each said at its field with focus, and nothing sent", async () => {
    const fetch = renderModels([]);
    fireEvent.click(await screen.findByRole("button", { name: "Add provider key" }));
    const dialog = within(screen.getByRole("dialog", { name: "Add provider key" }));
    const save = dialog.getByRole<HTMLButtonElement>("button", { name: "Save key" });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);

    expect(dialog.getAllByRole("alert").map(alert => alert.textContent)).toEqual(["Choose a provider.", "Paste the API key."]);
    const picker = dialog.getByRole("button", { name: "Provider" });
    expect(picker.getAttribute("aria-invalid")).toBe("true");
    expect(dialog.getByLabelText("Provider API key").getAttribute("aria-invalid")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(picker));

    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("option", { name: /^Anthropic/ }));
    const titled = within(await screen.findByRole("dialog", { name: "Add Anthropic key" }));
    expect(titled.getAllByRole("alert").map(alert => alert.textContent)).toEqual(["Paste the API key."]);
    fireEvent.click(titled.getByRole("button", { name: "Save key" }));
    const key = titled.getByLabelText("Anthropic API key");
    await waitFor(() => expect(document.activeElement).toBe(key));
    expect(writes(fetch)).toEqual([]);
  });

  it("asks a custom endpoint for its base URL on Save", async () => {
    renderModels([]);
    fireEvent.click(await screen.findByRole("button", { name: "Add provider key" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Provider" }));
    fireEvent.click(await screen.findByRole("option", { name: /^Custom endpoint/ }));
    const dialog = within(await screen.findByRole("dialog", { name: "Add Custom endpoint key" }));
    fireEvent.change(dialog.getByLabelText("Custom endpoint API key"), { target: { value: "sk-fixture" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save key" }));
    expect(dialog.getByRole("alert").textContent).toBe("Add your endpoint's base URL.");
    expect(dialog.getByLabelText(/^Base URL/).getAttribute("aria-invalid")).toBe("true");
  });

  it("counts a key saved as OpenAI Responses as your OpenAI key", async () => {
    const gpt: Model = { id: "openai/gpt-5", provider: "openai", modelId: "gpt-5", input: ["text"], cost: { input: 1.25, output: 10 }, available: true };
    renderModels([gpt], [{ provider: "openai-responses", baseUrl: null, apiStyle: null, updatedAt: Date.UTC(2026, 10, 30) }]);
    const row = within(await screen.findByRole("row", { name: /openai\/gpt-5/ }));
    expect(await row.findByRole("cell", { name: "Your key" })).toBeTruthy();
  });

  it("sets a model id in Geist Mono as the row's name, with a copy button that fits the line", async () => {
    const gpt: Model = { id: "openai/gpt-5", provider: "openai", modelId: "gpt-5", input: ["text"], cost: { input: 1.25, output: 10 }, available: true };
    renderModels([gpt]);
    const row = within(await screen.findByRole("row", { name: /openai\/gpt-5/ }));
    const name = row.getByText("openai/gpt-5");
    expect(name.className).toContain("font-mono");
    expect(name.className).toContain("text-[13px]/5");
    expect(row.getByRole("button", { name: "Copy openai/gpt-5" }).className).toContain("sm:size-5");
  });

  it("displays 'At cost via OpenRouter' linking to openrouter.ai/models for OpenRouter models", async () => {
    const deepseek: Model = {
      id: "openrouter/deepseek/deepseek-v4.1-flash-1214",
      aliases: ["camelrun/deepseek-flash"],
      provider: "openrouter",
      modelId: "deepseek/deepseek-v4.1-flash-1214",
      input: ["text"],
      cost: null,
      pricingNote: "At cost via OpenRouter",
      pricingUrl: "https://openrouter.ai/models",
      available: true,
    };
    renderModels([deepseek]);
    const row = within(await screen.findByRole("row", { name: /openrouter\/deepseek\/deepseek-v4\.1-flash/ }));
    expect(row.getByText(/camelrun\/deepseek-flash/)).toBeTruthy();
    const links = row.getAllByRole("link", { name: "At cost via OpenRouter" });
    expect(links.length).toBeGreaterThanOrEqual(1);
    for (const link of links) {
      expect(link.getAttribute("href")).toBe("https://openrouter.ai/models");
    }
    expect(await row.findByRole("cell", { name: "Included" })).toBeTruthy();

    cleanup();
    const pick = vi.fn();
    render(<ModelCombobox value="" onChange={pick} models={[deepseek]} aria-label="Pick model" />);
    fireEvent.click(screen.getByRole("combobox", { name: "Pick model" }));
    const alias = await screen.findByRole("option", { name: /camelrun\/deepseek-flash/ });
    expect(within(alias).getByText("At cost via OpenRouter")).toBeTruthy();
    fireEvent.click(alias);
    expect(pick).toHaveBeenCalledWith("camelrun/deepseek-flash");
  });
});

describe("starter credit on Models", () => {
  const starter: Billing = {
    balanceUsd: 0, starterCreditUsd: 0.75, starterCreditModel: "azure/gpt-6-luna",
    monthlyCapUsd: 10, busyAgents: { busy: 0, limit: 2 }, usage: [],
  };
  const model = (provider: string, modelId: string, extra: Partial<Model> = {}): Model => ({
    id: `${provider}/${modelId}`, provider, modelId, available: true, input: ["text"], cost: { input: 1, output: 2 }, ...extra,
  });
  const luna = model("azure", "gpt-6-luna");
  const paid = model("anthropic", "claude-sonnet");
  const free = model("openrouter", "example:free", { cost: { input: 0, output: 0 } });
  const own = model("openai", "gpt-5");
  const unavailable = model("xai", "grok", { available: false, unavailableReason: "no_tenant_key" });
  const catalog = [unavailable, paid, free, own, luna];
  const key: ProviderEntry = { provider: "openai", baseUrl: null, apiStyle: null, updatedAt: 1 };

  it("uses the shell's balance, labels the empty key list and explains access in two paragraphs", async () => {
    const fetch = mockModels(catalog);
    render(<BillingContext value={{ billing: starter, canAddCredit: true }}><ModelsPage /></BillingContext>);
    const notice = screen.getByRole("alert");
    expect(notice.querySelector("[data-slot=alert-title]")?.textContent).toBe("Starter credit covers azure/gpt-6-luna");
    expect(notice.querySelector("[data-slot=alert-description]")?.textContent)
      .toBe("$0.75 left. Add credit for other models, or add a provider key below.");
    expect(within(notice).getByRole("link", { name: "Add credit" }).getAttribute("href")).toBe("/console/settings/billing?add=credit");
    expect((await screen.findByText(/^No keys yet/)).textContent).toBe("No keys yet.");
    fireEvent.click(screen.getByRole("button", { name: "About access" }));
    const first = await screen.findByText(/Other models need/);
    expect([...first.parentElement!.querySelectorAll("p")].map(p => p.textContent)).toEqual([
      "Starter credit covers azure/gpt-6-luna. Other models need paid credit or a provider key.",
      "Your key: your provider bills you, and your credit pays only for running time.",
    ]);
    expect(fetch.mock.calls.filter(([path]) => path === "/console/v2/providers")).toHaveLength(1);
    expect(fetch.mock.calls.some(([path]) => path === "/console/v2/billing")).toBe(false);
  });

  it("respects member and model overrides and leaves low credit to the balance notice", async () => {
    mockModels(catalog);
    const custom = { ...starter, starterCreditModel: paid.id };
    const { rerender } = render(
      <BillingContext value={{ billing: starter, canAddCredit: true }}>
        <ModelsPage billing={custom} canAddCredit={false} />
      </BillingContext>,
    );
    expect(screen.getByRole("alert").textContent).toContain("Starter credit covers anthropic/claude-sonnet");
    expect(screen.getByRole("alert").textContent).toContain("$0.75 left. Ask an admin to add credit for other models, or add a provider key below.");
    expect(screen.queryByRole("link", { name: "Add credit" })).toBeNull();
    expect(within(await screen.findByRole("row", { name: /claude-sonnet/ })).getByRole("cell", { name: "Starter credit" })).toBeTruthy();
    const low = { ...starter, starterCreditUsd: 0.1 };
    rerender(<><BalanceAlert billing={low} /><ModelsPage billing={low} /></>);
    await screen.findByText(/^No keys yet/);
    expect(screen.getByRole("alert").textContent).toContain("Your starter credit is running low");
    expect(screen.getAllByRole("link", { name: "Add credit" })).toHaveLength(1);
  });

  it("orders and filters ready, paid (including free OpenRouter), and unavailable models and opens the right key dialog", async () => {
    mockModels(catalog, [key]);
    render(<ModelsPage billing={starter} />);
    const list = within(screen.getByRole("region", { name: "Prices and access" }));
    await list.findByText(own.id);
    const ids = () => list.getAllByRole("button", { name: /^Copy / }).map(button => button.getAttribute("aria-label")?.slice(5));
    expect(list.getByRole("button", { name: "With credit", pressed: true })).toBeTruthy();
    expect(ids()).toEqual([luna.id, own.id, paid.id, free.id]);
    const access = (id: string) => within(list.getByText(id).closest("tr")!).getAllByRole("cell").at(-1)!;
    expect(access(luna.id).textContent).toBe("Starter credit");
    expect(access(own.id).textContent).toBe("Your key");
    expect(access(free.id).textContent).toBe("Paid credit or key · Add key");
    fireEvent.click(list.getByRole("button", { name: "Ready now" }));
    expect(ids()).toEqual([luna.id, own.id]);
    fireEvent.click(list.getByRole("button", { name: "All" }));
    expect(ids()).toEqual([luna.id, own.id, paid.id, free.id, unavailable.id]);
    expect(access(unavailable.id).textContent).toContain("Needs your key");
    fireEvent.click(list.getByRole("button", { name: "With credit" }));
    expect(access(paid.id).textContent).toBe("Paid credit or key · Add key");
    fireEvent.click(within(access(paid.id)).getByRole("button", { name: "Add key" }));
    expect(await screen.findByRole("dialog", { name: "Add Anthropic key" })).toBeTruthy();
  });

  const google = model("google", "gemini-3.5-pro");

  it.each([true, false])("opens Google Gemini from a Google row (available %s)", async available => {
    mockModels([{ ...google, available }]);
    render(<ModelsPage billing={starter} />);
    if (!available) fireEvent.click(screen.getByRole("button", { name: "All" }));
    const row = within((await screen.findByText(google.id)).closest("tr")!);
    const access = row.getAllByRole("cell").at(-1)!;
    expect(access.textContent).toBe((available ? "Paid credit or key" : "Needs your key") + " · Add key");
    fireEvent.click(within(access).getByRole("button", { name: "Add key" }));
    expect(await screen.findByRole("dialog", { name: "Add Google Gemini key" })).toBeTruthy();
  });

  it("canonicalizes ?addKey=google and keeps unrelated URL state", async () => {
    history.replaceState(null, "", "/console/models?addKey=google&source=chat#keys");
    renderModels([google]);
    expect(await screen.findByRole("dialog", { name: "Add Google Gemini key" })).toBeTruthy();
    expect(location.search + location.hash).toBe("?source=chat#keys");
  });

  it("recognizes a Gemini key on Google rows and removes starter UI when the balance is funded", async () => {
    mockModels([google, luna], [{ ...key, provider: "gemini" }]);
    const view = render(<ModelsPage billing={starter} />);
    fireEvent.click(screen.getByRole("button", { name: "Ready now" }));
    const row = within((await screen.findByText(google.id)).closest("tr")!);
    expect(row.getByRole("cell", { name: "Your key" })).toBeTruthy();
    expect(row.queryByRole("button", { name: "Add key" })).toBeNull();
    view.rerender(<ModelsPage billing={{ ...starter, balanceUsd: 1 }} />);
    expect(screen.queryByText(/Starter credit/)).toBeNull();
    expect(screen.getByRole("button", { name: "Available", pressed: true })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ready now" })).toBeNull();
    expect(screen.queryByRole("button", { name: "With credit" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Add credit" })).toBeNull();
  });

  it("uses a Gemini key for google models in the picker too", async () => {
    render(<ModelCombobox value={google.id} onChange={vi.fn()} models={[google]} billing={starter}
      ownProviders={new Set(["gemini"])} aria-label="Model" uncoveredNote={<p>Uncovered</p>} />);
    expect(screen.queryByText("Uncovered")).toBeNull();
    fireEvent.click(screen.getByRole("combobox", { name: "Model" }));
    expect((await screen.findByRole("option")).textContent).toBe(google.id + "Your key");
  });

  it("gives the next filter to try for each empty search", async () => {
    mockModels(catalog);
    render(<ModelsPage billing={starter} />);
    await screen.findByText(paid.id);
    fireEvent.change(screen.getByLabelText("Search models"), { target: { value: "no-such-model" } });
    expect(screen.getByText("No model matching With credit. Try All, or another provider.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Ready now" }));
    expect(screen.getByText("No model ready right now matches. Try With credit or All, or add a provider key.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(screen.getByText("No model matches. Try another search or provider.")).toBeTruthy();
  });

  it("consumes only addKey on mount and on navigation, ignoring unknown providers", async () => {
    history.replaceState({ consoleIndex: 2 }, "", "/console/models?addKey=anthropic&keep=1#keys");
    renderModels(catalog);
    expect(await screen.findByRole("dialog", { name: "Add Anthropic key" })).toBeTruthy();
    expect(location.search + location.hash).toBe("?keep=1#keys");
    expect(history.state).toEqual({ consoleIndex: 2 });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    history.replaceState(null, "", "/console/models?addKey=unknown");
    act(() => { dispatchEvent(new PopStateEvent("popstate")); });
    await waitFor(() => expect(location.search).toBe(""));
    expect(screen.queryByRole("dialog")).toBeNull();
    history.replaceState(null, "", "/console/models?addKey=openai");
    act(() => { dispatchEvent(new PopStateEvent("popstate")); });
    expect(await screen.findByRole("dialog", { name: "Add OpenAI key" })).toBeTruthy();
    expect(location.search).toBe("");
  });

  it("keeps the default and ready providers first, and lets an admin select a paid model", async () => {
    const fetch = mockModels(catalog);
    const pick = vi.fn();
    render(<ModelCombobox value="" onChange={pick} models={[...catalog, model("azure", "another")]} billing={starter}
      ownProviders={new Set(["openai"])} defaultOption={{ label: "Account default", model: luna.id, value: "" }} aria-label="Model" />);
    fireEvent.click(screen.getByRole("combobox", { name: "Model" }));
    const options = await screen.findAllByRole("option");
    expect(options[0].textContent).toContain("Account default");
    expect(options[0].textContent).toContain(luna.id);
    expect(within(options[0]).getByText("Starter credit")).toBeTruthy();
    expect(options.slice(1).map(option => option.textContent)).toEqual([
      luna.id + "Starter credit", "azure/anotherPaid credit or key", own.id + "Your key",
      paid.id + "Paid credit or key", free.id + "Paid credit or key", unavailable.id + "Needs your key",
    ]);
    const link = screen.getByRole("link", { name: "Add credit" });
    expect(link.getAttribute("href")).toBe("/console/settings/billing?add=credit");
    expect(link.parentElement?.textContent).toBe("Starter credit covers azure/gpt-6-luna. Add credit or add a model key for others.");
    expect(screen.getByRole("link", { name: "add a model key" }).getAttribute("href")).toBe("/console/models");
    fireEvent.click(options[4]);
    expect(pick).toHaveBeenCalledWith(paid.id);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("looks up keys only for starter accounts and gives members the model key link", async () => {
    const fetch = mockModels(catalog, [key]);
    render(<BillingContext value={{ billing: starter, canAddCredit: false }}>
      <ModelCombobox value="" onChange={vi.fn()} models={catalog} aria-label="Model"
        defaultOption={{ label: "Account default", model: own.id, value: "" }} />
    </BillingContext>);
    fireEvent.click(screen.getByRole("combobox", { name: "Model" }));
    const option = await screen.findByRole("option", { name: /^Account default/ });
    expect(await within(option).findByText("Your key")).toBeTruthy();
    expect(option.textContent).toContain(own.id);
    expect(screen.getByRole("link", { name: "add a model key" }).parentElement?.textContent)
      .toBe("Starter credit covers azure/gpt-6-luna. Ask an admin to add credit, or add a model key for others.");
    expect(screen.queryByRole("link", { name: "Add credit" })).toBeNull();
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/console/v2/providers"]);
  });

  it("distinguishes an own alias from an OpenRouter pass-through and marks an uncovered account default", async () => {
    const alias = model("custom", "house", { cost: null });
    const passThrough = model("openrouter", "test/model", { cost: null, pricingNote: "At cost via OpenRouter" });
    render(<ModelCombobox value="" onChange={vi.fn()} models={[alias, passThrough]} billing={starter}
      ownProviders={new Set<string>()} defaultOption={{ label: "Account default", model: passThrough.id, value: "" }} aria-label="Model" />);
    fireEvent.click(screen.getByRole("combobox", { name: "Model" }));
    const options = await screen.findAllByRole("option");
    expect(within(options[0]).getByText("Paid credit or key")).toBeTruthy();
    expect(within(options[1]).getByText("Your key")).toBeTruthy();
    expect(within(options[2]).getByText("Paid credit or key")).toBeTruthy();
  });

  it.each([
    { name: "outside Console", billing: undefined, keyScoped: false },
    { name: "funded", billing: { ...starter, balanceUsd: 5 }, keyScoped: false },
    { name: "in a model key set", billing: starter, keyScoped: true },
  ])("keeps prices and skips the footer and provider request when $name", async ({ billing, keyScoped }) => {
    const fetch = mockModels(catalog);
    render(<ModelCombobox value="" onChange={vi.fn()} models={[paid]} aria-label="Model" billing={billing} keyScoped={keyScoped} />);
    fireEvent.click(screen.getByRole("combobox", { name: "Model" }));
    expect((await screen.findByRole("option")).textContent).toContain("$1 / $2 per 1M");
    expect(screen.queryByText(/Starter credit covers/)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("warns under the new agent picker only for an explicit uncovered choice, without blocking creation", async () => {
    mockModels(catalog, [key]);
    render(<NewAgentSheet open onOpenChange={vi.fn()} billing={starter} />);
    const picker = screen.getByLabelText("Model");
    const warning = /^Won't run on starter credit/;
    expect(screen.queryByText(warning)).toBeNull();
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("option", { name: /claude-sonnet/ }));
    expect((await screen.findByText(warning)).textContent)
      .toBe("Won't run on starter credit — add credit or a model key after creating, or use Account default (azure/gpt-6-luna).");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Create agent" }).disabled).toBe(false);
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("option", { name: /gpt-5/ }));
    expect(screen.queryByText(warning)).toBeNull();
  });

  it.each(["creating", "saving"])("gives a member the admin instruction after %s", async after => {
    mockModels(catalog);
    render(
      <BillingContext value={{ billing: starter, canAddCredit: false }}>
        {after === "creating"
          ? <NewAgentSheet open onOpenChange={vi.fn()} />
          : <DefinitionSheet editing={{ mode: "new" }} definitions={[]} onEdit={vi.fn()} onClose={vi.fn()} onSaved={vi.fn()} />}
      </BillingContext>,
    );
    fireEvent.click(screen.getByLabelText("Model"));
    fireEvent.click(await screen.findByRole("option", { name: /claude-sonnet/ }));
    const warning = await screen.findByText(/^Won't run on starter credit/);
    expect(warning.textContent).toBe(
      `Won't run on starter credit — ask an admin to add credit or add a model key after ${after}, or use Account default (azure/gpt-6-luna).`,
    );
    expect(within(warning).getByText(luna.id).className).toContain("whitespace-nowrap");
    expect(screen.queryByRole("link", { name: "Add credit" })).toBeNull();
  });

  it("warns for an uncovered model in agent settings and skips the warning in a model key set", async () => {
    mockModels(catalog, [key]);
    const agent: AgentDetail = {
      id: "agt_1", key: "example", tenantId: "t", model: FOLLOW_DEFAULT, instructions: "", tools: [], mcpServers: [], builtins: [],
      queue: { mode: "each", windowMs: 0 }, repoId: null, lineage: null, branch: "refs/heads/main", spendLimitUsd: 5,
      idleTtlSeconds: 60, dreaming: { enabled: false, idleSeconds: 600 }, status: "idle", activeRunId: null, messageCount: 0,
      lastRun: null, createdAt: 1, updatedAt: 1,
    };
    const props = { billing: starter, onDraftChange: vi.fn(), onClear: vi.fn(), onDelete: vi.fn(), onSaved: async () => {} };
    const { rerender } = render(<AgentSettings {...props} agent={agent} draft={{ model: paid.id }} />);
    const warning = /^Won't run on starter credit/;
    expect((await screen.findByText(warning)).textContent)
      .toBe("Won't run on starter credit — add credit or add a model key.");
    const note = within(screen.getByText(warning));
    expect(note.getByRole("link", { name: "add credit" }).getAttribute("href")).toBe("/console/settings/billing?add=credit");
    expect(note.getByRole("link", { name: "add a model key" }).getAttribute("href")).toBe("/console/models?addKey=anthropic");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save changes" }).disabled).toBe(false);
    rerender(<AgentSettings {...props} agent={agent} canAddCredit={false} draft={{ model: google.id }} />);
    const member = screen.getByText(warning);
    expect(member.textContent).toBe("Won't run on starter credit — ask an admin to add credit, or add a model key.");
    expect(within(member).getByRole("link").getAttribute("href")).toBe("/console/models?addKey=gemini");
    rerender(<AgentSettings {...props} agent={agent} draft={{ model: own.id }} />);
    expect(screen.queryByText(warning)).toBeNull();
    rerender(<AgentSettings {...props} agent={{ ...agent, keyScope: "customer" }} draft={{ model: paid.id }} />);
    expect(screen.queryByText(warning)).toBeNull();
  });
});
