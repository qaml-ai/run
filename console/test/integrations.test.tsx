import { createHash, webcrypto } from "node:crypto";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Channel, ChannelEvent, ChannelSummary, Webhook } from "../web/lib/api";
import { formatDateTime } from "../web/lib/format";
import { ChannelsPage } from "../web/pages/channels";
import { deliveryProblem, WebhooksPage } from "../web/pages/webhooks";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const slackToken = "xoxb-1234567890-0987654321-abcdefghij";
const channelsPath = "/console/v2/channels";
const webhooksPath = "/console/v2/webhooks";
const origin = "https://run.example.com";
const inbound = (id: string) => `${origin}/v2/channels/${id}/inbound`;
const limits = { perSenderPerMinute: 10, perSenderPerDay: 200, perChannelPerDay: 1000, proactivePerDay: 100 };
const outboundUrl = "https://hooks.slack.com/services/T/B/X";
/** An older Slack webhook row (no adapter). */
const slackWebhook: Channel = { id: "ch_slack", name: "Support Slack", kind: "slack", definition: null, outboundUrl, createdAt: 1, webhookUrl: inbound("ch_slack"), legacy: true };
const http: Channel = {
  id: "ch_http", name: "Orders", kind: "http", adapter: "http", definition: null, outboundUrl: null, createdAt: 1, webhookUrl: inbound("ch_http"),
  scope: "thread", access: { mode: "anyone", allow: [], approvers: [] }, limits, status: "active",
};
const slackApp: Channel = {
  id: "ch_slackapp", name: "Team Slack", kind: "slack", adapter: "slack", definition: null, outboundUrl: null, createdAt: 1,
  webhookUrl: inbound("ch_slackapp"), scope: "thread", access: { mode: "owner", allow: [], approvers: [] }, limits,
  status: "pending_credentials", credentials: {}, installUrl: "https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D",
};
const telegram: Channel = {
  id: "ch_tg", name: "Support bot", kind: "telegram", adapter: "telegram", definition: "support", outboundUrl: null, createdAt: 1,
  webhookUrl: inbound("ch_tg"), scope: "thread", access: { mode: "owner", allow: [], approvers: [], owner: "42" }, limits,
  status: "active", credentials: { botToken: "1234:…abcd" }, account: { username: "support_bot" },
};
const email: Channel = {
  id: "ch_email", name: "Inbox", kind: "email", adapter: "email", definition: null, outboundUrl: null, createdAt: 1,
  webhookUrl: inbound("ch_email"), scope: "thread", access: { mode: "allowlist", allow: ["me@example.com"], approvers: [] },
  limits: { perSenderPerMinute: 3, perSenderPerDay: 50, perChannelPerDay: 500, proactivePerDay: 100 },
  status: "active", settings: { address: "support@mail.example.com" }, address: "support@mail.example.com",
};
const webhook: Webhook = { id: "wh_orders", url: "https://example.com/orders", events: ["*"], enabled: true, createdAt: 1 };
const signingSecret = "test-signing-secret";
const emailForwarding = "Email it, or forward your own address to it. If Gmail or Google Workspace asks for a confirmation code, it's under Activity below. Forwarded mail keeps its original sender, and replies go to them from this address";
const emptySummary: ChannelSummary = { paired: false, owner: null, pairing: null, conversations: 0, uncertain: 0, failed: 0, pending: 0 };

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Answers `"METHOD /path"` from `routes` and records every write; anything else fails the test. */
function stubApi(routes: Record<string, unknown>) {
  const writes: { method: string; path: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    if (method !== "GET") writes.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[`${method} ${path}`];
    if (route === undefined) throw new Error(`Unexpected ${method} ${path}`);
    return typeof route === "function" ? route() : json(route, method === "POST" ? 201 : 200);
  }));
  return writes;
}

function renderChannels(channels: Channel[], created?: Channel, extra: Record<string, unknown> = {}) {
  const known = created ? [...channels, created] : channels;
  const writes = stubApi({
    [`GET ${channelsPath}`]: { channels },
    "GET /console/v2/definitions": { definitions: [] },
    "GET /console/v2/agents": { agents: [] },
    ...Object.fromEntries(known.map(channel => [`GET ${channelsPath}/${channel.id}`, channel])),
    ...Object.fromEntries(known.filter(channel => channel.adapter === "slack").map(channel => [
      `GET ${channelsPath}/${channel.id}/events?limit=100`, { events: [], undelivered: [] },
    ])),
    ...(created ? { [`POST ${channelsPath}`]: created } : {}),
    ...extra,
  });
  render(<ChannelsPage />);
  return writes;
}

function renderWebhooks(webhooks: Webhook[] = []) {
  const writes = stubApi({
    [`GET ${webhooksPath}`]: { webhooks },
    [`POST ${webhooksPath}`]: { ...webhook, secret: signingSecret },
  });
  render(<WebhooksPage />);
  return writes;
}

async function openNew(button: string, title: string) {
  fireEvent.click(await screen.findByRole("button", { name: button }));
  return within(await screen.findByRole("dialog", { name: title }));
}

const addChannel = (kind: "Slack" | "HTTP" | "Email" | "Telegram") => openNew(kind, "Add channel");

/** Picks a choice under "Answers with". */
async function answerWith(sheet: ReturnType<typeof within>, option: RegExp) {
  await userEvent.click(sheet.getByLabelText("Answers with"));
  await userEvent.click(await screen.findByRole("option", { name: option }));
}

function channelEvent(id: number, type: string, outcome: string, fields: Partial<ChannelEvent> = {}): ChannelEvent {
  return { id, at: id * 1000, type, outcome, conversation: null, eventId: null, detail: null, ...fields };
}

describe("channels", () => {
  it("requires a name and an answer, then walks an Only me Slack channel through all four steps", async () => {
    const connected: Channel = {
      ...slackApp, status: "active", credentials: { botToken: "xoxb-…abcd", signingSecret: "…beef" }, account: { team: "Acme" },
      pairingCode: "PAIR77", pairingExpiresAt: Date.now() + 600_000, pairUrl: null,
    };
    let current = slackApp;
    let paired = false;
    const events: ChannelEvent[] = [];
    const writes = renderChannels([telegram], slackApp, {
      "GET /console/v2/definitions": { definitions: [{ slug: "support" }] },
      [`GET ${channelsPath}/ch_slackapp`]: () => json({ ...current, summary: {
        paired, owner: paired ? "U42" : null, conversations: paired ? 1 : 0, uncertain: 0, failed: 0, pending: 0,
        pairing: !paired && current === connected ? { expiresAt: connected.pairingExpiresAt } : null,
      } }),
      [`GET ${channelsPath}/ch_slackapp/events?limit=100`]: () => json({ events, undelivered: [] }),
      [`PATCH ${channelsPath}/ch_slackapp`]: () => {
        current = connected;
        return json(current);
      },
    });
    const sheet = await openNew("Add channel", "Add channel");
    fireEvent.click(sheet.getByRole("radio", { name: /^Slack/ }));
    const create = sheet.getByRole("button", { name: "Add channel" });
    fireEvent.click(create);
    expect(sheet.getByText("Give the channel a name.")).toBeTruthy();
    expect(sheet.getByText("Pick what answers its messages: an agent, a session's setup, or the default model only.")).toBeTruthy();
    expect(writes).toEqual([]);

    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: slackApp.name } });
    await answerWith(sheet, /^Default model only/);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame"] });
    fireEvent.click(create);
    const setup = within(await screen.findByRole("dialog", { name: slackApp.name }));
    const checklist = within(setup.getByRole("region", { name: "Finish setup in Slack" }));
    const steps = checklist.getAllByRole("listitem").map(step => within(step));
    expect(steps).toHaveLength(4);
    expect(checklist.getByText("Step 1 of 4")).toBeTruthy();
    expect(steps[0].getByRole("link", { name: "Create the Slack app" }).getAttribute("href")).toBe(slackApp.installUrl);
    expect(checklist.queryByRole("button", { name: "Connect Slack" })).toBeNull();
    expect(writes).toEqual([{ method: "POST", path: channelsPath, body: { kind: "slack", name: slackApp.name, scope: "thread", access: { mode: "owner" } } }]);

    events.push(channelEvent(1, "handshake", "answered"));
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(checklist.getByText("Step 2 of 4")).toBeTruthy();
    expect(steps[1].getByText("Connect it").textContent).toBe("Connect it, to do now");
    fireEvent.click(setup.getByRole("button", { name: "Connect Slack" }));
    expect(setup.getByText("Paste the app's bot token. It starts with xoxb-.")).toBeTruthy();
    expect(setup.getByText("Paste the app's signing secret.")).toBeTruthy();
    fireEvent.change(setup.getByLabelText("Bot token"), { target: { value: slackToken } });
    fireEvent.change(setup.getByLabelText("Signing secret"), { target: { value: "0123456789abcdef" } });
    fireEvent.click(setup.getByRole("button", { name: "Connect Slack" }));
    expect(await steps[2].findByText("pair PAIR77", { selector: "code" })).toBeTruthy();
    expect(checklist.getByText("Step 3 of 4")).toBeTruthy();
    expect(steps[2].getByText("Pair with it").textContent).toBe("Pair with it, to do now");
    expect(steps[2].getByText("Waiting for you to send the code…")).toBeTruthy();
    expect(setup.queryByText("Pair with it to start")).toBeNull();
    expect(writes.at(-1)).toEqual({
      method: "PATCH", path: `${channelsPath}/ch_slackapp`,
      body: { credentials: { botToken: slackToken, signingSecret: "0123456789abcdef" } },
    });
    paired = true;
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(checklist.getByText("Step 4 of 4")).toBeTruthy();
    expect(steps[2].getByText("Pair with it").textContent).toBe("Pair with it, done");
    expect(steps[3].getByText("Invite it to a channel").textContent).toBe("Invite it to a channel, to do now");
    expect(steps[3].getByRole("button", { name: "Copy the invite command" })).toBeTruthy();
  });

  it("creates an HTTP channel with a generated signing secret and shows that secret once", async () => {
    const writes = renderChannels([telegram], http);
    const sheet = await openNew("Add channel", "Add channel");
    fireEvent.click(sheet.getByRole("radio", { name: /^HTTP/ }));
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: http.name } });
    await answerWith(sheet, /^Default model only/);
    // The secret sits under Advanced, which names what's inside.
    fireEvent.click(sheet.getByRole("button", { name: "Advanced · conversations, limits, reply URL, signing secret" }));
    expect(sheet.getByLabelText<HTMLInputElement>("Messages per sender per minute").value).toBe("10");
    expect(sheet.getByLabelText<HTMLInputElement>("Messages per sender per day").value).toBe("200");
    expect(sheet.getByLabelText<HTMLInputElement>("Messages per day in total").value).toBe("1000");
    expect(sheet.getByText(/Past the daily total, only the first sender over it is told\./)).toBeTruthy();
    const secret = (sheet.getByLabelText(/^Signing secret/) as HTMLInputElement).value;
    expect(secret).toMatch(/^[0-9a-f]{48}$/);
    fireEvent.click(sheet.getByRole("button", { name: "Add channel" }));

    const reveal = within(await screen.findByRole("dialog", { name: "Copy your signing secret now" }));
    expect(reveal.getByText("SHOWN ONCE")).toBeTruthy();
    expect(reveal.getByText(secret)).toBeTruthy();
    expect(reveal.queryByText(inbound(http.id))).toBeNull();
    expect(reveal.queryByRole("button", { name: "Close" })).toBeNull();
    await userEvent.keyboard("{Escape}");
    await userEvent.click(document.querySelector<HTMLElement>("[data-slot=sheet-overlay]")!);
    const locked = within(screen.getByRole("dialog", { name: "Copy your signing secret now" }));
    const next = locked.getByRole("button", { name: "Continue" });
    expect(next.getAttribute("data-variant")).toBe("outline");
    fireEvent.click(next);

    const setup = within(await screen.findByRole("dialog", { name: http.name }));
    expect(setup.getByText(inbound(http.id))).toBeTruthy();
    expect(setup.queryByText(secret)).toBeNull();
    expect(writes).toEqual([{ method: "POST", path: channelsPath, body: { kind: "http", name: http.name, scope: "thread", secret } }]);
  });

  it("warns when the secret is cleared, then creates the channel without one or a reveal", async () => {
    const writes = renderChannels([], http);
    const sheet = await addChannel("HTTP");
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: http.name } });
    expect(sheet.getByLabelText("Answers with").textContent).toBe("Default model only");
    fireEvent.click(sheet.getByRole("button", { name: /^Advanced/ }));
    const warning = "Without a secret, only requests with your API key get in: you can't sign requests to this URL.";
    expect(sheet.queryByText(warning)).toBeNull();
    fireEvent.change(sheet.getByLabelText(/^Signing secret/), { target: { value: "" } });
    expect(sheet.getByText(warning)).toBeTruthy();
    fireEvent.click(sheet.getByRole("button", { name: "Add channel" }));

    const setup = within(await screen.findByRole("dialog", { name: http.name }));
    expect(setup.queryByText("SHOWN ONCE")).toBeNull();
    expect(setup.getByText(inbound(http.id))).toBeTruthy();
    expect(setup.getByText("It has no signing secret, so requests need your API key. To sign requests instead, add a new channel with a secret.")).toBeTruthy();
    expect(writes).toEqual([{ method: "POST", path: channelsPath, body: { kind: "http", name: http.name, scope: "thread" } }]);
  });

  it("makes an email channel on an allowlist, with its own address", async () => {
    const writes = renderChannels([telegram], email);
    const sheet = await openNew("Add channel", "Add channel");
    fireEvent.click(sheet.getByRole("radio", { name: /^Email/ }));
    expect(sheet.getByText("To answer mail sent to your own address (like support@yourcompany.com), forward it here. " +
      "Forwarded mail keeps the customer as its sender, so choose Anyone below to answer your customers. " +
      "Gmail and Google Workspace send a confirmation code here first: once the channel is added, you'll find it under Activity.")).toBeTruthy();
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: email.name } });
    await answerWith(sheet, /^Default model only/);
    fireEvent.change(sheet.getByLabelText(/^Address/), { target: { value: "support" } });
    fireEvent.change(sheet.getByLabelText(/^Sender name/), { target: { value: "Support" } });
    // Email starts on an allowlist, which needs someone on it.
    fireEvent.click(sheet.getByRole("button", { name: "Add channel" }));
    expect(sheet.getByText("Add at least one person to the allowlist.")).toBeTruthy();
    expect(writes).toEqual([]);
    fireEvent.change(sheet.getByLabelText("Allowlist"), { target: { value: "me@example.com, @example.com" } });
    fireEvent.click(sheet.getByRole("button", { name: "Add channel" }));

    const setup = within(await screen.findByRole("dialog", { name: email.name }));
    expect(setup.getByText("Email · support@mail.example.com")).toBeTruthy();
    expect(setup.getByText("support@mail.example.com", { selector: "code" })).toBeTruthy();
    expect(setup.getByRole("button", { name: /^Activity/ })).toBeTruthy();
    expect(setup.getByText(`${emailForwarding}, but only senders on the allowlist get an answer. To answer your customers, set Who can use it to Anyone under Edit.`)).toBeTruthy();
    expect(writes).toEqual([{
      method: "POST", path: channelsPath,
      body: {
        kind: "email", name: email.name, scope: "thread",
        access: { mode: "allowlist", allow: ["me@example.com", "@example.com"] },
        settings: { address: "support", fromName: "Support" },
      },
    }]);
  });

  it("creates an Anyone email channel with only the changed limits and explains who gets a reply", async () => {
    const created: Channel = { ...email, access: { mode: "anyone", allow: [], approvers: [] }, limits: { ...email.limits!, perSenderPerDay: 80 } };
    const writes = renderChannels([], created);
    const sheet = await addChannel("Email");
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: email.name } });
    fireEvent.click(sheet.getByRole("button", { name: "Anyone" }));
    fireEvent.click(sheet.getByRole("checkbox", { name: /I understand anyone can use it/ }));
    fireEvent.click(sheet.getByRole("button", { name: "Advanced · conversations, limits" }));
    const daily = sheet.getByLabelText<HTMLInputElement>("Messages per sender per day");
    expect(daily.value).toBe("50");
    expect(sheet.getByLabelText<HTMLInputElement>("Messages per sender per minute").value).toBe("3");
    expect(sheet.getByLabelText<HTMLInputElement>("Messages per day in total").value).toBe("500");
    expect(sheet.getByLabelText<HTMLInputElement>("Messages it sends first, per day").value).toBe("100");
    fireEvent.change(daily, { target: { value: "80" } });
    fireEvent.click(sheet.getByRole("button", { name: "Add channel" }));

    const setup = within(await screen.findByRole("dialog", { name: email.name }));
    expect(setup.getByText(`${emailForwarding}: the agent answers your customers.`)).toBeTruthy();
    expect(writes).toEqual([{ method: "POST", path: channelsPath, body: {
      kind: "email", name: email.name, scope: "thread", access: { mode: "anyone", confirm: true }, limits: { perSenderPerDay: 80 },
    } }]);
  });

  it.each([
    { kind: "Telegram", base: telegram, sender: "42" },
    { kind: "Email", base: email, sender: "me@example.com" },
  ] as const)("discards the pairing code returned by a $kind Allowlist create", async ({ kind, base, sender }) => {
    const channel: Channel = { ...base, definition: null, access: { mode: "allowlist", allow: [sender], approvers: [] } };
    const created = { ...channel, pairingCode: "OPTIONAL42", pairingExpiresAt: Date.now() + 600_000 };
    const read = vi.fn(() => json({ ...channel, summary: { ...emptySummary, pairing: { expiresAt: created.pairingExpiresAt } } }));
    const writes = renderChannels([], created, { [`GET ${channelsPath}/${channel.id}`]: read });
    const form = await addChannel(kind);
    fireEvent.change(form.getByLabelText("Name"), { target: { value: channel.name } });
    if (kind === "Telegram") {
      fireEvent.change(form.getByLabelText("Bot token"), { target: { value: "123456789:AAexampleexampleexample" } });
      fireEvent.click(form.getByRole("button", { name: "Allowlist" }));
    }
    fireEvent.change(form.getByLabelText("Allowlist"), { target: { value: sender } });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame"] });
    fireEvent.click(form.getByRole("button", { name: "Add channel" }));
    const sheet = within(await screen.findByRole("dialog", { name: channel.name }));
    expect(writes[0].body).toMatchObject({ access: { mode: "allowlist", allow: [sender] } });
    fireEvent.click(sheet.getByRole("button", { name: "Details" }));
    expect(sheet.getByRole("button", { name: "Pair, to use it yourself" })).toBeTruthy();
    expect(sheet.queryByLabelText("Pairing code")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("copies an agent's setup into a definition named after the agent and the kind", async () => {
    const agent = { id: "agt_1", key: "support-triage" };
    const detail = { ...agent, model: "openai/gpt-5", instructions: "Triage tickets.", builtins: ["files"] };
    const created = { ...slackApp, name: "slack", definition: "support-triage-slack" };
    const writes = renderChannels([], created, {
      "GET /console/v2/agents": { agents: [agent] },
      "GET /console/v2/agents/agt_1": detail,
      "PUT /console/v2/definitions/support-triage-slack": {},
    });
    const sheet = await addChannel("Slack");
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "slack" } });
    await answerWith(sheet, /^support-triage · a copy that won't follow its changes$/);
    expect(sheet.getByLabelText("Answers with").textContent).toBe("support-triage · a copy");
    expect(sheet.getByText((_, node) => node?.tagName === "P" && node.textContent ===
      "Saves a copy of support-triage's setup as the agent support-triage-slack. Later changes to the session won't apply to this channel.")).toBeTruthy();
    fireEvent.click(sheet.getByRole("button", { name: "Add channel" }));

    await screen.findByRole("dialog", { name: "slack" });
    expect(writes).toEqual([
      { method: "PUT", path: "/console/v2/definitions/support-triage-slack", body: { model: "openai/gpt-6.2-sol", instructions: "Triage tickets.", builtins: ["files"] } },
      { method: "POST", path: channelsPath, body: { kind: "slack", name: "slack", definition: "support-triage-slack", scope: "thread", access: { mode: "owner" } } },
    ]);
  });

  it("uses the selected agent's existing definition when suggested", async () => {
    const agent = { id: "agt_1", key: "triage", definition: "support" };
    const created = { ...slackApp, definition: agent.definition };
    const writes = renderChannels([], created, {
      "GET /console/v2/agents": { agents: [agent] },
      "GET /console/v2/definitions": { definitions: [{ slug: agent.definition }] },
    });
    const sheet = await addChannel("Slack");
    const help = "Each conversation gets its own session of the agent you pick, with its model, instructions and tools.";
    expect(sheet.getByText(help)).toBeTruthy();
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: slackApp.name } });
    await userEvent.click(sheet.getByLabelText("Answers with"));
    expect(await screen.findByRole("option", { name: "support · 1 session" })).toBeTruthy();
    await userEvent.click(screen.getByRole("option", { name: "triage · a copy that won't follow its changes" }));
    const use = sheet.getByRole("button", { name: "Use support" });
    expect(use.getAttribute("data-variant")).toBe("outline");
    expect(sheet.getByText(/is a session of/).textContent).toBe("triage is a session of support. Use the agent, and later edits reach this channel too.");
    fireEvent.click(use);
    expect(sheet.getByLabelText("Answers with").textContent).toBe("support");
    expect(sheet.getByText(help)).toBeTruthy();
    fireEvent.click(sheet.getByRole("button", { name: "Add channel" }));
    await screen.findByRole("dialog", { name: slackApp.name });
    expect(writes).toEqual([{
      method: "POST", path: channelsPath,
      body: { kind: "slack", name: slackApp.name, definition: "support", scope: "thread", access: { mode: "owner" } },
    }]);
  });

  it.each(["when the sheet opens", "just before submit"])("copies into the next free name past a definition made %s", async when => {
    const agent = { id: "agt_1", key: "support-triage" };
    let definitions = when === "when the sheet opens" ? [{ slug: "support-triage-slack" }] : [];
    const read = vi.fn(() => json({ definitions }));
    const writes = renderChannels([], slackApp, {
      "GET /console/v2/agents": { agents: [agent] },
      "GET /console/v2/definitions": read,
      "GET /console/v2/agents/agt_1": { ...agent, builtins: ["files"] },
      "PUT /console/v2/definitions/support-triage-slack-2": {},
    });
    const sheet = await addChannel("Slack");
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "Slack" } });
    await answerWith(sheet, /^support-triage · a copy that won't follow its changes$/);
    expect(sheet.getByText(/^Saves a copy of/).textContent).toContain(
      `as the agent ${when === "when the sheet opens" ? "support-triage-slack-2" : "support-triage-slack"}.`,
    );
    definitions = [{ slug: "support-triage-slack" }];
    fireEvent.click(sheet.getByRole("button", { name: "Add channel" }));

    await screen.findByRole("dialog", { name: slackApp.name });
    // Read again at submit (and once more by the list, after the create).
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(writes.map(({ method, path }) => `${method} ${path}`)).toEqual(["PUT /console/v2/definitions/support-triage-slack-2", `POST ${channelsPath}`]);
    expect(writes[1].body).toMatchObject({ definition: "support-triage-slack-2" });
  });

  it.each([
    { channel: slackWebhook, label: "Slack webhook: Support Slack", text: `${origin}/channels/webhook/ch_slack` },
    { channel: http, label: "HTTP: Orders", text: inbound("ch_http") },
    { channel: email, label: "Email: Inbox", text: "support@mail.example.com" },
    { channel: telegram, label: "Telegram: Support bot", text: "https://t.me/support_bot" },
  ])("opens $label from the list with where it's reached", async ({ channel, label, text }) => {
    renderChannels([slackWebhook, http, email, telegram]);
    fireEvent.click(await screen.findByRole("button", { name: label }));

    const sheet = within(await screen.findByRole("dialog", { name: channel.name }));
    expect(sheet.getByText(text)).toBeTruthy();
    expect(sheet.getByText("Ready").getAttribute("data-slot")).toBe("status-text");
    expect(sheet.getByRole("button", { name: "Details" }).getAttribute("aria-expanded")).toBe("false");
    const user = userEvent.setup();
    await user.click(sheet.getByRole("button", { name: `More actions for ${channel.name}` }));
    const menu = within(await screen.findByRole("menu"));
    const copy = channel.adapter === "telegram" ? "Copy bot link" : channel.adapter === "email" ? "Copy address" : "Copy URL";
    expect(!!menu.queryByRole("menuitem", { name: /^Turn off/ })).toBe(channel.adapter === "telegram" || channel.adapter === "email");
    expect(menu.getByRole("menuitem", { name: /^Delete channel/ })).toBeTruthy();
    await user.click(menu.getByRole("menuitem", { name: copy }));
    expect(await navigator.clipboard.readText()).toBe(text);
  });

  it("marks an older Slack channel that can't reply, and offers a new Slack channel from its sheet", async () => {
    const mute = { ...slackWebhook, outboundUrl: null, definition: "support" };
    renderChannels([mute, http], undefined, { "GET /console/v2/definitions": { definitions: [{ slug: "support" }] } });
    const row = await screen.findByRole("row", { name: /Support Slack/ });
    expect(within(row).getAllByText(/Can't reply/).length).toBeGreaterThan(0);
    expect(within(screen.getByRole("row", { name: /Orders/ })).queryByText(/Can't reply/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Slack webhook: Support Slack" }));
    const sheet = within(await screen.findByRole("dialog", { name: mute.name }));
    expect(sheet.getByText("Replies can't reach Slack")).toBeTruthy();
    expect(sheet.getByText(/This older channel has no incoming webhook/)).toBeTruthy();
    fireEvent.click(sheet.getByRole("button", { name: "New Slack channel" }));

    const form = within(await screen.findByRole("dialog", { name: "Add channel" }));
    expect(form.getByText("Slack").parentElement?.textContent).toBe("Slack · Answers @mentions and DMs, through a Slack app you make.");
    expect(form.getByLabelText<HTMLInputElement>("Name").value).toBe("Support Slack app");
    expect(form.getByLabelText("Answers with").textContent).toBe("support");
  });

  it("shows a failed detail GET in the open channel's sheet", async () => {
    renderChannels([http], undefined, {
      [`GET ${channelsPath}/${http.id}`]: () => json({ error: { message: "Channel unavailable" } }, 503),
    });
    const sheet = await openNew("HTTP: Orders", http.name);
    const alert = within(await sheet.findByRole("alert"));
    expect(alert.getByText("This channel didn't load")).toBeTruthy();
    expect(alert.getByText("Channel unavailable")).toBeTruthy();
  });

  it.each(["pending_credentials", "active"] as const)("handles disconnected: false after deleting a %s Slack channel", async status => {
    const channel: Channel = { ...slackApp, status };
    const path = `${channelsPath}/${channel.id}`;
    let channels = [channel];
    const writes = renderChannels(channels, undefined, {
      [`GET ${channelsPath}`]: () => json({ channels }),
      [`DELETE ${path}`]: () => {
        channels = [];
        return json({ deleted: true, disconnected: false });
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Actions for Team Slack" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Delete channel/ }));
    const confirm = within(await screen.findByRole("alertdialog", { name: "Delete Team Slack?" }));
    fireEvent.click(confirm.getByRole("button", { name: "Delete channel" }));
    expect(await screen.findByText("No channels yet")).toBeTruthy();
    expect(writes).toEqual([{ method: "DELETE", path, body: undefined }]);
    const warning = screen.queryByText("Deleted, but it may still get messages");
    if (status === "active") expect(warning).toBeTruthy();
    else expect(warning).toBeNull();
  });

  it("prefills a replacement Slack app from the legacy row menu", async () => {
    const mute = { ...slackWebhook, name: "help-slack", definition: "triage", outboundUrl: null };
    renderChannels([mute], undefined, { "GET /console/v2/definitions": { definitions: [{ slug: "triage" }] } });
    fireEvent.click(await screen.findByRole("button", { name: "Actions for help-slack" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "New Slack channel" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Add channel" }));
    expect(sheet.getByLabelText<HTMLInputElement>("Name").value).toBe("help-slack-app");
    expect(sheet.getByLabelText("Answers with").textContent).toBe("triage");
    expect(sheet.getByText(/Answers @mentions and DMs/)).toBeTruthy();
  });

  it.each([
    ["owner", 4], ["workspace", 3], ["allowlist", 3], ["anyone", 3],
  ] as const)("opens Connect it after the handshake on a pending %s Slack channel", async (mode, count) => {
    const pending: Channel = { ...slackApp, access: { mode, allow: mode === "allowlist" ? ["U42"] : [], approvers: [] } };
    renderChannels([pending], undefined, {
      [`GET ${channelsPath}/${slackApp.id}/events?limit=100`]: {
        events: [channelEvent(1, "handshake", "answered")], undelivered: [],
      },
    });
    const row = await screen.findByRole("row", { name: /Team Slack/ });
    expect(within(row).getAllByText("Needs setup").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Slack: Team Slack" }));
    const sheet = within(await screen.findByRole("dialog", { name: slackApp.name }));
    expect(sheet.getByRole("region", { name: "Finish setup in Slack" })).toBeTruthy();
    expect(await sheet.findByText(`Step 2 of ${count}`)).toBeTruthy();
    expect(!!sheet.queryByText("Pair with it")).toBe(mode === "owner");
    expect(sheet.getByText("Create the Slack app").textContent).toBe("Create the Slack app, done");
    expect(sheet.getByRole("region", { name: "Send a test message" })).toBeTruthy();
    expect(sheet.getByRole("button", { name: "Activity" })).toBeTruthy();
    expect(sheet.getByRole("button", { name: "Connect Slack" })).toBeTruthy();
    expect(sheet.queryByRole("button", { name: "New Slack channel" })).toBeNull();
  });

  it("opens pending Slack setup with Details closed and lets the user confirm they've made the app", async () => {
    renderChannels([slackApp]);
    fireEvent.click(await screen.findByRole("button", { name: "Slack: Team Slack" }));
    const sheet = within(await screen.findByRole("dialog", { name: slackApp.name }));
    expect(sheet.getByRole("button", { name: "Details" }).getAttribute("aria-expanded")).toBe("false");
    const checklist = within(sheet.getByRole("region", { name: "Finish setup in Slack" }));
    expect(checklist.getByText("Step 1 of 4")).toBeTruthy();
    expect(checklist.queryByRole("button", { name: "Connect Slack" })).toBeNull();
    fireEvent.click(checklist.getByRole("button", { name: "I've made it" }));
    expect(checklist.getByText("Step 2 of 4")).toBeTruthy();
    expect(checklist.getByRole("button", { name: "Connect Slack" })).toBeTruthy();
  });

  it("discards a Workspace connect's pairing code and pauses Slack checklist polling in a hidden tab", async () => {
    const pending: Channel = { ...slackApp, access: { mode: "workspace", allow: [], approvers: [] } };
    const connected: Channel = { ...pending, status: "active", account: { team: "Acme" } };
    let current = pending;
    const path = `${channelsPath}/${pending.id}`;
    const read = vi.fn(() => json({ ...current, summary: emptySummary }));
    const events = vi.fn(() => json({ events: [channelEvent(1, "handshake", "answered")], undelivered: [] }));
    renderChannels([pending], undefined, {
      [`GET ${path}`]: read,
      [`GET ${path}/events?limit=100`]: events,
      [`PATCH ${path}`]: () => {
        current = connected;
        return json({ ...connected, pairingCode: "WORK42", pairingExpiresAt: Date.now() + 600_000 });
      },
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame"] });
    const sheet = await openNew("Slack: Team Slack", pending.name);
    fireEvent.change(await sheet.findByLabelText("Bot token"), { target: { value: slackToken } });
    fireEvent.change(sheet.getByLabelText("Signing secret"), { target: { value: "0123456789abcdef" } });
    fireEvent.click(sheet.getByRole("button", { name: "Connect Slack" }));
    expect(await sheet.findByText("Step 3 of 3")).toBeTruthy();
    expect(sheet.queryByLabelText("Pairing code")).toBeNull();
    const readsAfterConnect = read.mock.calls.length;
    const eventsAfterConnect = events.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(read).toHaveBeenCalledTimes(readsAfterConnect);
    expect(events).toHaveBeenCalledTimes(eventsAfterConnect + 1);

    const hidden = vi.spyOn(document, "hidden", "get");
    try {
      hidden.mockReturnValue(true);
      fireEvent(document, new Event("visibilitychange"));
      const eventsWhenHidden = events.mock.calls.length;
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(events).toHaveBeenCalledTimes(eventsWhenHidden);
      hidden.mockReturnValue(false);
      fireEvent(document, new Event("visibilitychange"));
      const eventsWhenVisible = events.mock.calls.length;
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(events).toHaveBeenCalledTimes(eventsWhenVisible + 1);
    } finally {
      hidden.mockRestore();
    }
  });

  it("rejects invalid Slack credentials beside their fields before connecting", async () => {
    const writes = renderChannels([slackApp], undefined, {
      [`GET ${channelsPath}/${slackApp.id}/events?limit=100`]: { events: [channelEvent(1, "handshake", "answered")], undelivered: [] },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Slack: Team Slack" }));
    const checklist = within(await screen.findByRole("region", { name: "Finish setup in Slack" }));
    await checklist.findByText("Step 2 of 4");
    const bot = checklist.getByLabelText("Bot token");
    const secret = checklist.getByLabelText("Signing secret");
    const connect = checklist.getByRole("button", { name: "Connect Slack" });
    fireEvent.change(secret, { target: { value: "0123456789abcdef" } });
    for (const [value, reason] of [
      ["xapp-example", "That's an app-level token (xapp-)."],
      ["xoxp-example", "That's a user token (xoxp-)."],
      ["other", "That isn't a bot token."],
      ["xoxb-short", "That bot token looks cut short, or has spaces or other characters in it. Copy it again from OAuth & Permissions."],
    ]) {
      fireEvent.change(bot, { target: { value } });
      fireEvent.click(connect);
      expect(document.getElementById(bot.getAttribute("aria-describedby")!)?.textContent).toContain(reason);
    }

    fireEvent.change(bot, { target: { value: slackToken } });
    for (const value of ["0123456789ABCDEF", "f".repeat(15), "f".repeat(129)]) {
      fireEvent.change(secret, { target: { value } });
      fireEvent.click(connect);
      expect(document.getElementById(secret.getAttribute("aria-describedby")!)?.textContent).toContain("That isn't a signing secret");
    }
    expect(writes).toEqual([]);
  });

  it("gets a pairing code within step three when an Only me Slack channel has no held code", async () => {
    const connected: Channel = { ...slackApp, status: "active" };
    const path = `${channelsPath}/${connected.id}/pair`;
    const writes = renderChannels([connected], undefined, {
      [`GET ${channelsPath}/${connected.id}`]: { ...connected, summary: emptySummary },
      [`POST ${path}`]: { code: "PAIR88", expiresAt: Date.now() + 600_000 },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Slack: Team Slack" }));
    const sheet = within(await screen.findByRole("dialog", { name: connected.name }));
    const checklist = within(await sheet.findByRole("region", { name: "Finish setup in Slack" }));
    expect(checklist.getByText("Step 3 of 4")).toBeTruthy();
    expect(sheet.queryByText("Pair with it to start")).toBeNull();
    const step = within(checklist.getAllByRole("listitem")[2]);
    fireEvent.click(step.getByRole("button", { name: "Get a pairing code" }));
    expect(await step.findByText("pair PAIR88", { selector: "code" })).toBeTruthy();
    expect(writes).toEqual([{ method: "POST", path, body: undefined }]);
  });

  it("removes the Slack invite step after the first inbound channel message", async () => {
    const ready: Channel = { ...slackApp, status: "active", access: { mode: "workspace", allow: [], approvers: [], owner: "U42" }, account: { username: "helper", team: "Acme" } };
    const events = [channelEvent(1, "inbound", "received", { eventId: "dm", conversation: "D123" })];
    const read = vi.fn(() => json({ events, undelivered: [] }));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame"] });
    renderChannels([ready], undefined, {
      [`GET ${channelsPath}/${ready.id}`]: { ...ready, summary: { ...emptySummary, paired: true, owner: "U42" } },
      [`GET ${channelsPath}/${ready.id}/events?limit=100`]: read,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Slack: Team Slack" }));
    const sheet = within(await screen.findByRole("dialog", { name: ready.name }));
    const checklist = within(await sheet.findByRole("region", { name: "Finish setup in Slack" }));
    expect(sheet.getByText("Ready")).toBeTruthy();
    expect(checklist.getByText("Step 3 of 3")).toBeTruthy();
    expect(checklist.getByText("Connect it").textContent).toBe("Connect it, done");
    expect(checklist.getByText("/invite @helper", { selector: "code" })).toBeTruthy();
    expect(checklist.getByRole("button", { name: "Copy the invite command" })).toBeTruthy();
    expect(checklist.queryByText("Pair with it")).toBeNull();

    events.push(channelEvent(2, "inbound", "received", { eventId: "mention", conversation: "C123" }));
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(sheet.queryByRole("region", { name: "Finish setup in Slack" })).toBeNull();
    expect(sheet.getByText("It's live in Slack: it answered its first message.")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(read).toHaveBeenCalledTimes(2);

    fireEvent.click(sheet.getByRole("button", { name: "Details" }));
    expect(sheet.getByText("Who can use it", { selector: "dt" }).nextElementSibling?.textContent).toBe("Workspace · everyone in Acme");
    expect(sheet.queryByRole("button", { name: "Let someone else pair" })).toBeNull();
    expect(sheet.queryByText("Workspace", { selector: "dt" })).toBeNull();
    expect(sheet.getByText("Limits", { selector: "dt" }).nextElementSibling?.textContent).toBe("10 a minute and 200 a day per sender · 1,000 a day in total");
  });

  it("remembers Slack Workspace setup is done after one conversation, even with an empty event log", async () => {
    const channel: Channel = { ...slackApp, status: "active", access: { mode: "workspace", allow: [], approvers: [] } };
    let conversations = 1;
    renderChannels([channel], undefined, {
      [`GET ${channelsPath}/${channel.id}`]: () => json({ ...channel, summary: { ...emptySummary, conversations } }),
    });
    const key = `camelrun:slack-setup-done:${channel.id}`;
    expect(localStorage.getItem(key)).toBeNull();
    const sheet = await openNew("Slack: Team Slack", channel.name);
    await waitFor(() => expect(localStorage.getItem(key)).toBe("1"));
    expect(sheet.queryByRole("region", { name: "Finish setup in Slack" })).toBeNull();
    fireEvent.click(sheet.getByRole("button", { name: "Done" }));

    conversations = 0;
    const reopened = await openNew("Slack: Team Slack", channel.name);
    fireEvent.click(reopened.getByRole("button", { name: "Details" }));
    expect(await reopened.findByText(/· none yet/)).toBeTruthy();
    expect(reopened.queryByRole("region", { name: "Finish setup in Slack" })).toBeNull();
  });

  it("names Slack's bad signing secret and saves both replacement keys", async () => {
    const channel: Channel = { ...slackApp, status: "active", access: { mode: "workspace", allow: [], approvers: [] } };
    const path = `${channelsPath}/${channel.id}`;
    const events = [
      channelEvent(3, "config", "updated"),
      channelEvent(2, "inbound", "rejected", { detail: "invalid_signature" }),
      channelEvent(1, "inbound", "received", { conversation: "D123", eventId: "dm" }),
    ];
    const writes = renderChannels([channel], undefined, {
      [`GET ${path}`]: { ...channel, summary: emptySummary },
      [`GET ${path}/events?limit=100`]: { events, undelivered: [] },
      [`PATCH ${path}`]: channel,
    });
    const sheet = await openNew("Slack: Team Slack", channel.name);
    expect(await sheet.findByText(/Slack's messages are reaching it, but they're turned away: their signature doesn't match the signing secret pasted here\./)).toBeTruthy();
    fireEvent.click(sheet.getByRole("button", { name: "Paste the keys again" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Paste Team Slack's Slack keys again" }));
    const credentials = { botToken: slackToken, signingSecret: "0123456789abcdef" };
    fireEvent.change(dialog.getByLabelText("Bot token"), { target: { value: credentials.botToken } });
    fireEvent.change(dialog.getByLabelText("Signing secret"), { target: { value: credentials.signingSecret } });
    fireEvent.click(dialog.getByRole("button", { name: "Save the keys" }));
    expect(await sheet.findByText("Keys saved. Slack's next message is checked with the new signing secret.")).toBeTruthy();
    expect(writes).toEqual([{ method: "PATCH", path, body: { credentials } }]);
  });

  it("edits who can use a channel and what answers it, sending only what changed", async () => {
    const writes = renderChannels([telegram], undefined, {
      "GET /console/v2/definitions": { definitions: [{ slug: "support", config: {}, createdAt: 1, updatedAt: 1 }, { slug: "billing", config: {}, createdAt: 1, updatedAt: 1 }] },
      [`PATCH ${channelsPath}/ch_tg`]: { ...telegram, definition: "billing" },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Telegram: Support bot" }));
    const sheet = within(await screen.findByRole("dialog", { name: telegram.name }));
    fireEvent.click(sheet.getByRole("button", { name: "Edit" }));

    const form = within(await screen.findByRole("dialog", { name: `Edit ${telegram.name}` }));
    await answerWith(form, /^billing/);
    fireEvent.click(form.getByRole("button", { name: "Allowlist" }));
    fireEvent.click(form.getByRole("button", { name: "Save" }));
    expect(form.getByText("Add at least one person to the allowlist.")).toBeTruthy();
    fireEvent.change(form.getByLabelText("Allowlist"), { target: { value: "@alice 123456789" } });
    fireEvent.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).toBeNull());
    const saved = within(await screen.findByRole("dialog", { name: telegram.name }));
    expect(saved.getByText("Saved.")).toBeTruthy();
    expect(writes).toEqual([{
      method: "PATCH", path: `${channelsPath}/ch_tg`,
      body: { definition: "billing", access: { mode: "allowlist", allow: ["@alice", "123456789"] } },
    }]);
  });

  it("turns a paired channel off and back on from its sheet", async () => {
    const off = { ...telegram, status: "disabled" as const, statusReason: "disabled_by_owner" };
    let current = telegram;
    const writes = renderChannels([telegram], undefined, {
      [`GET ${channelsPath}/ch_tg`]: () => json(current),
      [`PATCH ${channelsPath}/ch_tg`]: () => {
        current = current === telegram ? off : telegram;
        return json(current);
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Telegram: Support bot" }));
    const sheet = within(await screen.findByRole("dialog", { name: telegram.name }));
    fireEvent.click(sheet.getByRole("button", { name: "More actions for Support bot" }));
    const menu = within(await screen.findByRole("menu"));
    expect(menu.getByRole("menuitem", { name: "Copy bot link" })).toBeTruthy();
    fireEvent.click(menu.getByRole("menuitem", { name: /^Turn off/ }));
    expect(await sheet.findByText("It's off")).toBeTruthy();
    expect(sheet.getByText("Off").getAttribute("data-slot")).toBe("status-text");
    await waitFor(() => expect(writes).toEqual([{ method: "PATCH", path: `${channelsPath}/ch_tg`, body: { status: "disabled" } }]));
    fireEvent.click(sheet.getByRole("button", { name: "Turn on" }));
    expect(await sheet.findByText("Turned on. It answers messages again.")).toBeTruthy();
    expect(writes[1]).toEqual({ method: "PATCH", path: `${channelsPath}/ch_tg`, body: { status: "active" } });
  });

  it("runs a test message and shows the undelivered reply as one Activity row with its run", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const path = `${channelsPath}/${telegram.id}`;
    const message = { eventId: "e1", conversation: "42" };
    const writes = renderChannels([telegram], undefined, {
      [`GET ${path}`]: { ...telegram, summary: { owner: "42", paired: true, pairing: null, conversations: 1, uncertain: 1, failed: 0, pending: 0 } },
      [`POST ${path}/test`]: { reply: "Hello from the agent.", status: "completed", ms: 2400, runId: "run_1", agentId: "agt_test" },
      [`GET ${path}/events?limit=100`]: {
        events: [
          channelEvent(3, "outbound", "failed", { conversation: "42", detail: "429 Too Many Requests" }),
          channelEvent(2, "turn", "run_started", { ...message, detail: "run_0:running" }),
          channelEvent(1, "inbound", "received", { ...message, detail: "message" }),
        ],
        undelivered: [{ id: 9, conversation: "42", runId: "run_0", state: "uncertain", attempts: 1, error: "timeout", createdAt: 3000 }],
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Telegram: Support bot" }));
    const sheet = within(await screen.findByRole("dialog", { name: telegram.name }));
    const panel = within(sheet.getByRole("region", { name: "Send a test message" }));
    fireEvent.change(panel.getByLabelText("Test message"), { target: { value: "Hi" } });
    const send = panel.getByRole<HTMLButtonElement>("button", { name: "Send test" });
    fireEvent.click(send);
    expect(send.getAttribute("aria-busy")).toBe("true");
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    expect(await panel.findByText("Hello from the agent.")).toBeTruthy();
    expect(panel.getByRole("link", { name: "Open run" }).getAttribute("href")).toBe("/console/sessions/agt_test/runs?run=run_1");
    expect(writes).toEqual([{ method: "POST", path: `${path}/test`, body: { text: "Hi" } }]);

    expect(sheet.getByText("1 reply not delivered")).toBeTruthy();
    expect(sheet.getByText("We can't confirm it arrived. Activity shows which, and why.")).toBeTruthy();
    const toggle = sheet.getByRole("button", { name: /^Activity/ });
    expect(within(toggle).getByText("· 1 not delivered")).toBeTruthy();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(sheet.getByRole("button", { name: "Show" }));
    const activity = within(await sheet.findByRole("list", { name: "Activity" }));
    const rows = activity.getAllByRole("listitem");
    expect(rows).toHaveLength(1);
    const row = within(rows[0]);
    expect(row.getByText("Person 1 · direct message")).toBeTruthy();
    expect(row.getByText("Not delivered").getAttribute("data-slot")).toBe("status-badge");
    expect(row.getByText("We can't confirm it arrived: the connection dropped while it was being sent. It may still have, so it isn't sent again and nobody gets it twice.")).toBeTruthy();
    expect(row.getByRole("time").getAttribute("datetime")).toBe(new Date(1000).toISOString());
    const digest = createHash("sha256").update("t:42:-").digest("hex").slice(0, 10);
    const link = await row.findByRole("link", { name: "Open run" });
    expect(link.getAttribute("href")).toBe(`/console/sessions/ch_ch_tg_t_42_-_${digest}/runs?run=run_0`);
  });

  it("describes an HTTP run_started as Started and explains where to find its reply", async () => {
    renderChannels([http], undefined, {
      [`GET ${channelsPath}/${http.id}/events?limit=100`]: {
        events: [channelEvent(1, "inbound", "run_started", { detail: "running", conversation: "u_ada" })], undelivered: [],
      },
    });
    const sheet = await openNew("HTTP: Orders", http.name);
    fireEvent.click(sheet.getByRole("button", { name: "Activity" }));
    expect(sheet.getByText(/^Recent messages and what happened to each\./)).toBeTruthy();
    const activity = within(await sheet.findByRole("list", { name: "Activity" }));
    const row = within(activity.getByRole("listitem"));
    expect(row.getByText("Started")).toBeTruthy();
    expect(row.getByText("It started a run. The request didn't wait for the reply, so open the conversation to see it.")).toBeTruthy();
    expect(row.queryByText("Running")).toBeNull();
  });

  it("scrolls past newer Activity to the first reply that wasn't delivered", async () => {
    const path = `${channelsPath}/${telegram.id}`;
    renderChannels([telegram], undefined, {
      [`GET ${path}`]: { ...telegram, summary: { paired: true, owner: "42", conversations: 2, uncertain: 0, failed: 1, pending: 0 } },
      [`GET ${path}/events?limit=100`]: { events: [
        channelEvent(1, "turn", "run_started", { eventId: "old", conversation: "42", detail: "run_old:running" }),
        channelEvent(2, "inbound", "received", { eventId: "new", conversation: "77" }),
        channelEvent(3, "turn", "failed", { eventId: "new", detail: "model_error:unavailable" }),
      ], undelivered: [{ id: 1, conversation: "42", runId: "run_old", state: "failed", attempts: 3, error: "429", createdAt: 1000 }] },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Telegram: Support bot" }));
    const sheet = within(await screen.findByRole("dialog", { name: telegram.name }));
    expect(await sheet.findByText("1 reply not delivered")).toBeTruthy();
    expect(sheet.getByText("Activity shows which, and why.")).toBeTruthy();
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    try {
      fireEvent.click(sheet.getByRole("button", { name: "Show" }));
      const activity = within(await sheet.findByRole("list", { name: "Activity" }));
      const rows = activity.getAllByRole("listitem");
      expect(rows).toHaveLength(2);
      const newer = within(rows[0]);
      expect(newer.getByText("Person 2 · direct message")).toBeTruthy();
      expect(newer.getByText("Failed")).toBeTruthy();
      expect(newer.getByText("The agent couldn't finish (a model error). The sender was told.")).toBeTruthy();
      const older = within(rows[1]);
      expect(older.getByText("Person 1 · direct message")).toBeTruthy();
      expect(older.getByText("Not delivered")).toBeTruthy();
      expect(older.getByText("Telegram was busy, and retrying stopped after 3 tries.")).toBeTruthy();
      await waitFor(() => expect(scroll.mock.contexts).toContain(rows[1]));
      expect(scroll.mock.contexts).not.toContain(rows[0]);
    } finally {
      scroll.mockRestore();
    }
  });

  it("refreshes Activity every ten seconds while it is open", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame"] });
    const events = [
      channelEvent(1, "inbound", "received", { conversation: "-42", eventId: "group" }),
      channelEvent(2, "outbound", "sent", { conversation: "-42" }),
    ];
    const read = vi.fn(() => json({ events, undelivered: [] }));
    renderChannels([telegram], undefined, { [`GET ${channelsPath}/${telegram.id}/events?limit=100`]: read });
    fireEvent.click(await screen.findByRole("button", { name: "Telegram: Support bot" }));
    const sheet = within(await screen.findByRole("dialog", { name: telegram.name }));
    const toggle = sheet.getByRole("button", { name: "Activity" });
    expect(read).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    const activity = within(await sheet.findByRole("list", { name: "Activity" }));
    expect(activity.getAllByRole("listitem")).toHaveLength(1);
    expect(activity.getByText("Group chat 1")).toBeTruthy();
    expect(activity.getByText("Delivered")).toBeTruthy();

    events.push(channelEvent(3, "inbound", "rate_limited", { conversation: "42", eventId: "dm", detail: "s1m" }));
    await act(() => vi.advanceTimersByTimeAsync(9999));
    expect(read).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    const latest = within(activity.getAllByRole("listitem")[0]);
    expect(latest.getByText("Person 1 · direct message")).toBeTruthy();
    expect(latest.getByText("Over a limit")).toBeTruthy();
    expect(latest.getByText("They sent more than 10 messages in a minute. They were told once, then ignored until it reset.")).toBeTruthy();

    fireEvent.click(toggle);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([
    {
      channel: { ...slackApp, status: "active" as const }, label: "Slack: Team Slack",
      conversations: ["C88", "G99", "D42", "C11", "C88"],
      newestFirst: ["Slack channel 1", "Slack channel 2", "Person 1 · direct message", "Private channel 1", "Slack channel 1"],
    },
    {
      channel: email, label: "Email: Inbox", conversations: ["thread-b", "thread-a", "thread-b"],
      newestFirst: ["Email thread 1", "Email thread 2", "Email thread 1"],
    },
  ])("numbers $label Activity by first appearance within each kind of conversation", async ({ channel, label, conversations, newestFirst }) => {
    const events = conversations.map((conversation, i) => channelEvent(i + 1, "inbound", "received", { eventId: `e${i}`, conversation }));
    renderChannels([channel], undefined, { [`GET ${channelsPath}/${channel.id}/events?limit=100`]: { events, undelivered: [] } });
    fireEvent.click(await screen.findByRole("button", { name: label }));
    const sheet = within(await screen.findByRole("dialog", { name: channel.name }));
    fireEvent.click(sheet.getByRole("button", { name: "Activity" }));
    const activity = within(await sheet.findByRole("list", { name: "Activity" }));
    const rows = activity.getAllByRole("listitem");
    expect(rows).toHaveLength(newestFirst.length);
    rows.forEach((row, i) => expect(within(row).getByText(newestFirst[i])).toBeTruthy());
  });

  it("preserves the existing list and both newly allowed senders while detail reloads are pending", async () => {
    const channel: Channel = { ...telegram, access: { mode: "allowlist", allow: ["@alice"], approvers: [] } };
    const path = `${channelsPath}/${channel.id}`;
    const events = ["42", "77"].map((sender, index) => channelEvent(index + 1, "inbound", "access_denied", {
      eventId: `denied-${sender}`, conversation: sender, detail: "not_on_allowlist",
    }));
    const release = Promise.withResolvers<void>();
    const read = vi.fn(async () => {
      await release.promise;
      return json({ ...channel, access: { ...channel.access, allow: ["@alice", "42", "77"] } });
    }).mockResolvedValueOnce(json(channel));
    const writes = renderChannels([channel], undefined, {
      [`GET ${path}`]: read,
      [`GET ${path}/events?limit=100`]: { events, undelivered: [] },
      [`PATCH ${path}`]: {},
    });
    const sheet = await openNew("Telegram: Support bot", channel.name);
    fireEvent.click(sheet.getByRole("button", { name: "Activity" }));
    const activity = within(await sheet.findByRole("list", { name: "Activity" }));
    async function allow(person: number) {
      const row = within(activity.getByText(`Person ${person} · direct message`).closest("li")!);
      fireEvent.click(row.getByRole("button", { name: "Allow" }));
      const dialog = within(await screen.findByRole("alertdialog", { name: "Allow this person?" }));
      fireEvent.click(dialog.getByRole("button", { name: "Allow" }));
      expect(await row.findByText("Allowed")).toBeTruthy();
    }
    await allow(1);
    expect(read).toHaveBeenCalledTimes(2);
    await allow(2);
    expect(writes).toEqual([
      { method: "PATCH", path, body: { access: { mode: "allowlist", allow: ["@alice", "42"] } } },
      { method: "PATCH", path, body: { access: { mode: "allowlist", allow: ["@alice", "42", "77"] } } },
    ]);
    await act(async () => release.resolve());
  });

  it.each([
    { mode: "allowlist" as const, allow: ["@alice", "77"], reason: "not_on_allowlist", explanation: "They aren't on the allowlist.", note: "Allowed. They're on the allowlist now." },
    { mode: "owner" as const, allow: [], reason: "not_owner", explanation: "Only the account that paired can use it.", note: "Allowed. Who can use it is now Allowlist: you, and the people on it." },
  ])("confirms a denied Telegram sender before allowing them from $mode access", async ({ mode, allow, reason, explanation, note }) => {
    const channel: Channel = { ...telegram, access: { mode, allow, approvers: [], owner: "99" } };
    const path = `${channelsPath}/${channel.id}`;
    const access = { mode: "allowlist", allow: [...allow, "42"] };
    const events = [
      channelEvent(1, "config", "updated", { detail: "status=active" }),
      channelEvent(2, "config", "updated", { detail: "status=disabled" }),
      channelEvent(3, "config", "updated", { detail: "status=active" }),
      channelEvent(4, "config", "updated", { detail: "status=active" }),
      channelEvent(5, "inbound", "access_denied", { eventId: "e1", conversation: "42", detail: reason }),
    ];
    const writes = renderChannels([channel], undefined, {
      [`GET ${path}/events?limit=100`]: { events, undelivered: [] },
      [`PATCH ${path}`]: { ...channel, access: { ...channel.access, ...access } },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Telegram: Support bot" }));
    const sheet = within(await screen.findByRole("dialog", { name: telegram.name }));
    fireEvent.click(sheet.getByRole("button", { name: "Activity" }));
    const activity = within(await sheet.findByRole("list", { name: "Activity" }));
    for (const words of ["Channel added", "Turned off", "Turned on", "Settings changed"]) {
      expect(activity.getByText(words)).toBeTruthy();
    }
    const row = within(activity.getByText("Person 1 · direct message").closest("li")!);
    expect(row.getByText("Not allowed")).toBeTruthy();
    expect(row.getByText(explanation)).toBeTruthy();
    fireEvent.click(row.getByRole("button", { name: "Allow" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Allow this person?" });
    const description = document.getElementById(dialog.getAttribute("aria-describedby")!)!.textContent;
    expect(description).toContain(`Telegram user 42 wrote at ${formatDateTime(events[4].at)}.`);
    expect(description).toContain("The bot answers them from their next message, on your credit.");
    // How to check it's the person they asked to write, before letting them in.
    expect(description).toContain("ask for their user ID: messaging @userinfobot on Telegram shows it.");
    // The ID is on the row too, not only in a tooltip.
    expect(row.getByText("42")).toBeTruthy();
    expect(writes).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow" }));
    expect(await row.findByText("Allowed")).toBeTruthy();
    expect(sheet.getByText(note)).toBeTruthy();
    expect(row.queryByRole("button", { name: "Allow" })).toBeNull();
    expect(writes).toEqual([{ method: "PATCH", path, body: { access } }]);
  });
});

describe("webhooks", () => {
  it("creates a webhook for all events and shows the returned secret once", async () => {
    const writes = renderWebhooks();
    const dialog = await openNew("Add webhook", "Add webhook");
    fireEvent.change(dialog.getByLabelText("Endpoint URL"), { target: { value: webhook.url } });
    expect(dialog.getByRole("checkbox", { name: "All events" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(dialog.getByRole("button", { name: "Add webhook" }));

    const confirmation = within(await screen.findByRole("dialog", { name: "Copy your signing secret now" }));
    expect(writes).toEqual([{ method: "POST", path: webhooksPath, body: { url: webhook.url, events: ["*"] } }]);
    expect(confirmation.getByText("SHOWN ONCE")).toBeTruthy();
    expect(confirmation.getByText(signingSecret)).toBeTruthy();
    fireEvent.click(confirmation.getByRole("button", { name: "Done" }));
    await openNew("Add webhook", "Add webhook");
    expect(screen.queryByText(signingSecret)).toBeNull();
  });

  it("sends only the selected run events", async () => {
    const writes = renderWebhooks();
    const dialog = await openNew("Add webhook", "Add webhook");
    fireEvent.change(dialog.getByLabelText("Endpoint URL"), { target: { value: webhook.url } });
    fireEvent.click(dialog.getByRole("checkbox", { name: "All events" }));
    fireEvent.click(dialog.getByRole("checkbox", { name: /^Run finished/ }));
    fireEvent.click(dialog.getByRole("checkbox", { name: /^Run failed/ }));
    fireEvent.click(dialog.getByRole("button", { name: "Add webhook" }));

    await screen.findByRole("dialog", { name: "Copy your signing secret now" });
    expect(writes).toEqual([{ method: "POST", path: webhooksPath, body: { url: webhook.url, events: ["run.completed", "run.failed"] } }]);
  });

  it("rejects an invalid endpoint URL without posting", async () => {
    const writes = renderWebhooks();
    const dialog = await openNew("Add webhook", "Add webhook");
    fireEvent.change(dialog.getByLabelText("Endpoint URL"), { target: { value: "invalid-url" } });
    fireEvent.click(dialog.getByRole("button", { name: "Add webhook" }));

    expect(dialog.getByRole("alert").textContent).toBe("Use a URL that starts with https://.");
    expect(writes).toEqual([]);
  });

  it("puts focus on the field a stopped submit names", async () => {
    renderWebhooks();
    const dialog = await openNew("Add webhook", "Add webhook");
    const url = dialog.getByLabelText("Endpoint URL");
    fireEvent.change(url, { target: { value: "invalid-url" } });
    dialog.getByRole("button", { name: "Add webhook" }).focus();
    fireEvent.click(dialog.getByRole("button", { name: "Add webhook" }));
    await waitFor(() => expect(document.activeElement).toBe(url));
  });

  it("says in a sentence what webhooks send", async () => {
    renderWebhooks([webhook]);
    expect(await screen.findByText("When a run finishes, fails or needs input, we send a signed event to your URL.")).toBeTruthy();
    expect(screen.queryByText(/Events out/)).toBeNull();
  });

  it("shows each endpoint's event selection by name", async () => {
    renderWebhooks([webhook, { ...webhook, id: "wh_runs", url: "https://example.com/runs", events: ["run.completed", "run.failed"] }]);
    const all = await screen.findByRole("row", { name: /example\.com\/orders/ });
    const runs = screen.getByRole("row", { name: /example\.com\/runs/ });

    expect(within(all).getByRole("cell", { name: "All events" })).toBeTruthy();
    expect(within(runs).getByRole("cell", { name: "Run finished, Run failed" })).toBeTruthy();
  });

  const at = Date.now() - 2 * 3_600_000;
  const delivered = { at: Date.now() - 4 * 60_000, eventId: "evt_ok", eventType: "run.completed", ok: true, status: 200, error: null, attempt: 1, durationMs: 120 };
  const failedDelivery = { at, eventId: "evt_bad", eventType: "run.failed", ok: false, status: 500, error: "http_500", attempt: 3, durationMs: 90 };
  /** The Last delivery cell as it reads on screen (relative times; their exact times are for screen readers). */
  const lastDeliveryText = (row: HTMLElement) => {
    const cell = within(row).getAllByRole("cell")[3].cloneNode(true) as HTMLElement;
    cell.querySelectorAll(".sr-only").forEach(node => node.remove());
    return cell.textContent;
  };

  it("reads a healthy webhook quietly: Ready, and when it last delivered", async () => {
    renderWebhooks([{ ...webhook, lastDelivery: delivered, lastSuccessAt: delivered.at, consecutiveFailures: 0 }]);
    const element = await screen.findByRole("row", { name: /example\.com\/orders/ });
    const row = within(element);
    expect(row.getByText("Ready").getAttribute("data-slot")).toBe("status-text");
    expect(lastDeliveryText(element)).toBe("Delivered · 4m ago");
    expect(row.queryByText("Failed")).toBeNull();
    // Phones have no Last delivery column: the name's second line says it, before the events.
    const meta = element.querySelector<HTMLElement>("[data-slot=table-meta].sm\\:hidden")!.cloneNode(true) as HTMLElement;
    meta.querySelectorAll(".sr-only").forEach(node => node.remove());
    expect(meta.textContent).toMatch(/^Delivered 4m ago · /);
  });

  it("puts a failing webhook first, with a Failed badge, the problem in words, and how long it has failed", async () => {
    renderWebhooks([
      { ...webhook, id: "wh_ok", url: "https://example.com/ok", createdAt: 5, lastDelivery: delivered, lastSuccessAt: delivered.at, consecutiveFailures: 0 },
      { ...webhook, lastDelivery: failedDelivery, lastSuccessAt: at - 86_400_000, consecutiveFailures: 3 },
    ]);
    const rows = await screen.findAllByRole("row");
    expect(rows[1].textContent).toMatch(/example\.com\/orders/);
    const row = within(rows[1]);
    expect(row.getAllByText("Failed")[0].closest("[data-slot=status-badge]")?.getAttribute("data-tone")).toBe("destructive");
    expect(lastDeliveryText(rows[1])).toBe("Server error (500) · 2h ago3 failed attempts in a row · last delivered 1d ago");
  });

  it("never claims a webhook never worked, and shows nothing sent as an en dash", async () => {
    renderWebhooks([
      { ...webhook, lastDelivery: { ...failedDelivery, status: null, error: "timeout" }, lastSuccessAt: null, consecutiveFailures: 1 },
      { ...webhook, id: "wh_new", url: "https://example.com/new", lastDelivery: null, lastSuccessAt: null, consecutiveFailures: 0 },
    ]);
    // Successes are only on record since delivery status began: no success on record says nothing about before.
    expect(lastDeliveryText(await screen.findByRole("row", { name: /example\.com\/orders/ })))
      .toBe("No answer in 10 seconds · 2h ago1 failed attempt");
    const fresh = within(screen.getByRole("row", { name: /example\.com\/new/ }));
    expect(fresh.getByText("Nothing sent yet")).toBeTruthy();
  });

  it("reads Ready with no delivery figures while the account's data runs older code", async () => {
    renderWebhooks([webhook]);
    const element = await screen.findByRole("row", { name: /example\.com\/orders/ });
    expect(within(element).getByText("Ready")).toBeTruthy();
    expect(within(element).getByText("Not reported yet")).toBeTruthy();
  });

  it("shows a switched-off webhook as Off in muted words, never a badge", async () => {
    renderWebhooks([{ ...webhook, enabled: false, lastDelivery: null, lastSuccessAt: null, consecutiveFailures: 0 }]);
    const row = within(await screen.findByRole("row", { name: /example\.com\/orders/ }));
    expect(row.getAllByText(/^Off/)[0]).toBeTruthy();
    expect(row.getByText("Off").getAttribute("data-slot")).toBe("status-text");
    expect(row.queryByText("Paused")).toBeNull();
  });
});

describe("deliveryProblem", () => {
  const base = { at: 0, eventId: "evt", eventType: "run.completed", ok: false, attempt: 1, durationMs: 1 };
  it.each([
    [{ status: 503, error: "http_503" }, "Server error (503)"],
    [{ status: 404, error: "http_404" }, "Not found (404)"],
    [{ status: 401, error: "http_401" }, "Not allowed (401)"],
    [{ status: 429, error: "http_429" }, "Too many requests (429)"],
    [{ status: 400, error: "http_400" }, "Refused (400)"],
    [{ status: null, error: "timeout" }, "No answer in 10 seconds"],
    [{ status: null, error: "redirect" }, "Redirect not followed"],
    [{ status: null, error: "invalid_webhook_url" }, "Blocked URL"],
    [{ status: null, error: "network" }, "Couldn't connect"],
  ])("says %j as %s", (delivery, words) => {
    expect(deliveryProblem({ ...base, ...delivery })).toBe(words);
  });
});

describe("reconnecting a channel its platform turned off", () => {
  const uninstalled: Channel = {
    ...slackApp, name: "sales-slack", status: "disabled", statusReason: "app_uninstalled", access: { mode: "workspace", allow: [], approvers: [] },
    credentials: { botToken: "xoxb-…71d0", signingSecret: "…c3d4" }, account: { team: "Acme" },
  };
  const token = "xoxb-1234567890-newtoken";
  const secret = "0123456789abcdef";

  /** The channel's sheet, with GET answering whatever the channel is now and PATCH answering `patch`. */
  async function openReconnect(patch: () => Response) {
    let current = uninstalled;
    const writes = renderChannels([uninstalled], undefined, {
      [`GET ${channelsPath}/${uninstalled.id}`]: () => json(current),
      [`PATCH ${channelsPath}/${uninstalled.id}`]: () => {
        const response = patch();
        if (response.ok) current = { ...uninstalled, status: "active", statusReason: undefined, credentials: { botToken: "xoxb-…oken", signingSecret: "…cdef" } };
        return response;
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Slack: sales-slack" }));
    const sheet = within(await screen.findByRole("dialog", { name: "sales-slack" }));
    expect(sheet.getByText("Slack disconnected it: the app was uninstalled")).toBeTruthy();
    fireEvent.click(sheet.getByRole("button", { name: "Reconnect" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Reconnect sales-slack to Slack" }));
    return { writes, sheet, dialog };
  }

  it("sends the new bot token with the signing secret, closes, and the sheet reads Ready", async () => {
    const { writes, sheet, dialog } = await openReconnect(() => json({ ...uninstalled, status: "active", statusReason: undefined }));
    expect(dialog.getByText("Slack stopped accepting this channel's bot token. Reinstall your app from its page in Slack, then paste the new bot token and signing secret here.")).toBeTruthy();
    expect(dialog.getByRole("link", { name: "Open your Slack apps" }).getAttribute("href")).toBe("https://api.slack.com/apps");
    await waitFor(() => expect(document.activeElement).toBe(dialog.getByLabelText("Bot token")));

    fireEvent.change(dialog.getByLabelText("Bot token"), { target: { value: token } });
    fireEvent.change(dialog.getByLabelText("Signing secret"), { target: { value: secret } });
    fireEvent.click(dialog.getByRole("button", { name: "Reconnect" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Reconnect sales-slack to Slack" })).toBeNull());
    expect(writes).toEqual([{ method: "PATCH", path: `${channelsPath}/${uninstalled.id}`, body: { credentials: { botToken: token, signingSecret: secret } } }]);
    expect(await sheet.findByText("Ready")).toBeTruthy();
    expect(sheet.getByText("Reconnected. It answers messages again.")).toBeTruthy();
    expect(sheet.queryByText("Slack disconnected it: the app was uninstalled")).toBeNull();
  });

  it("keeps the dialog open with Slack's refusal beside the bot token", async () => {
    const refusal = "Slack rejected the bot token (Slack auth.test: invalid_auth)";
    const { writes, dialog } = await openReconnect(() => json({ error: { code: "invalid_credentials", message: refusal } }, 422));
    fireEvent.click(dialog.getByRole("button", { name: "Reconnect" }));
    expect(dialog.getByText("Paste the new bot token. It starts with xoxb-.")).toBeTruthy();
    expect(writes).toEqual([]);

    fireEvent.change(dialog.getByLabelText("Bot token"), { target: { value: token } });
    fireEvent.change(dialog.getByLabelText("Signing secret"), { target: { value: secret } });
    // A real click leaves focus on the button.
    dialog.getByRole("button", { name: "Reconnect" }).focus();
    fireEvent.click(dialog.getByRole("button", { name: "Reconnect" }));

    const field = dialog.getByLabelText("Bot token");
    await waitFor(() => expect(field.getAttribute("aria-invalid")).toBe("true"));
    expect(document.getElementById(field.getAttribute("aria-describedby")!)!.textContent).toBe(
      "Slack didn't accept that bot token. Copy it again from OAuth & Permissions, after you install the app.",
    );
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(screen.getByRole("dialog", { name: "Reconnect sales-slack to Slack" })).toBeTruthy();
    expect(writes).toHaveLength(1);
  });

  it("asks a Telegram channel for its bot token alone", async () => {
    const revoked: Channel = { ...telegram, status: "disabled", statusReason: "credential_revoked" };
    const writes = renderChannels([revoked], undefined, { [`PATCH ${channelsPath}/ch_tg`]: { ...telegram } });
    fireEvent.click(await screen.findByRole("button", { name: "Telegram: Support bot" }));
    const sheet = within(await screen.findByRole("dialog", { name: telegram.name }));
    expect(sheet.getByText("Telegram stopped accepting its bot token")).toBeTruthy();
    fireEvent.click(sheet.getByRole("button", { name: "Reconnect" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Reconnect Support bot to Telegram" }));
    expect(dialog.queryByLabelText("Signing secret")).toBeNull();
    fireEvent.change(dialog.getByLabelText("Bot token"), { target: { value: "123456789:AAnewtokennewtokennewtok" } });
    fireEvent.click(dialog.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(writes).toEqual([{ method: "PATCH", path: `${channelsPath}/ch_tg`, body: { credentials: { botToken: "123456789:AAnewtokennewtokennewtok" } } }]));
  });
});
