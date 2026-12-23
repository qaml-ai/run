import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiToken, Model, ProviderEntry } from "../web/lib/api";
import type { Role } from "../web/lib/team";
import { PROVIDERS, providerName, secretLabel } from "../web/lib/providers";
import { ModelCombobox } from "../web/components/model-combobox";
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

function renderModels(models: Model[], providers: ProviderEntry[] = [], connected = false, status = "") {
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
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
  render(<ModelsPage />);
  return fetch;
}

const writes = (fetch: ReturnType<typeof vi.fn>) =>
  (fetch.mock.calls as [string, RequestInit | undefined][]).filter(([, init]) => init?.method && init.method !== "GET");

afterEach(() => {
  cleanup();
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
    for (const scope of [/^Manage sessions/, /^Send runs/, /^Read sessions/]) {
      fireEvent.click(dialog.getByRole("checkbox", { name: scope, checked: true }));
    }
    fireEvent.click(dialog.getByRole("button", { name: "Create key" }));

    expect(dialog.getByRole("alert").textContent).toBe("Choose at least one.");
    const first = dialog.getByRole("checkbox", { name: /^Manage sessions/ });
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
    expect(await screen.findByText(/Your server uses a key to start sessions and send them runs\. Every key is live: there's no test mode\./)).toBeTruthy();
  });

  it("says in two sentences that there's no test mode and how a browser or app gets an agent token, with the docs", async () => {
    renderTokens([backendKey]);
    fireEvent.click(await screen.findByRole("button", { name: "About api keys" }));
    expect(await screen.findByText("Every key is live: there's no test mode.")).toBeTruthy();
    const tip = await screen.findByText(/uses a token for one session/);
    expect(tip.textContent).toBe(
      "A browser or phone app uses a token for one session (agt_tok_…) instead: your server gets one when it creates a session, and it reaches only that session.",
    );
    expect(screen.getByRole("link", { name: /API keys docs/ }).getAttribute("href")).toBe("https://camelai.com/docs/camelrun/authentication");
  });
});

describe("provider keys", () => {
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

  it("keeps a saved retired id readable without offering it as a pasted id", async () => {
    const pick = vi.fn();
    render(<ModelCombobox value="openai/gpt-5-nano" onChange={pick} models={[]} aria-label="Pick model" />);
    const field = screen.getByRole("combobox", { name: "Pick model" });
    expect(field.textContent).toContain("openai/gpt-5-nano");
    fireEvent.click(field);
    const input = await screen.findByPlaceholderText("Search, or paste a model id");
    for (const id of ["openai/gpt-5-nano", "openai-responses/gpt-5-nano-2025-08-07", "google/gemini-2.5-flash"]) {
      fireEvent.change(input, { target: { value: id } });
      const row = await screen.findByRole("option", { name: /Retired · use/ });
      expect(row.textContent).toContain(id);
      expect(row.getAttribute("aria-disabled")).toBe("true");
      expect(screen.queryByText("Use this id")).toBeNull();
      fireEvent.click(row);
      expect(pick).not.toHaveBeenCalled();
    }
    for (const id of ["openai/gpt-image-1", "gemini/gemini-3-pro-image-preview", "google/text-embedding-004"]) {
      fireEvent.change(input, { target: { value: id } });
      const row = await screen.findByRole("option", { name: /Retired/ });
      expect(row.textContent).toContain(id);
      expect(row.getAttribute("aria-disabled")).toBe("true");
      expect(screen.queryByText("Use this id")).toBeNull();
    }
    fireEvent.change(input, { target: { value: "custom/gpt-5-nano" } });
    fireEvent.click(await screen.findByRole("option", { name: /Use this id/ }));
    expect(pick).toHaveBeenCalledWith("custom/gpt-5-nano");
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
