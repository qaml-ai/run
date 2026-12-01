import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Channel, Webhook } from "../web/lib/api";
import { ChannelsPage } from "../web/pages/channels";
import { WebhooksPage } from "../web/pages/webhooks";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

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
  webhookUrl: inbound("ch_email"), scope: "thread", access: { mode: "allowlist", allow: ["me@example.com"], approvers: [] }, limits,
  status: "active", settings: { address: "support@mail.example.com" }, address: "support@mail.example.com",
};
const webhook: Webhook = { id: "wh_orders", url: "https://example.com/orders", events: ["*"], enabled: true, createdAt: 1 };
const signingSecret = "test-signing-secret";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Answers `"METHOD /path"` from `routes` and records every write; anything else fails the test. */
function stubApi(routes: Record<string, unknown | (() => Response)>) {
  const writes: { method: string; path: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    if (method !== "GET") writes.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[`${method} ${path}`];
    if (route === undefined) throw new Error(`Unexpected ${method} ${path}`);
    return typeof route === "function" ? (route as () => Response)() : json(route, method === "POST" ? 201 : 200);
  }));
  return writes;
}

function renderChannels(channels: Channel[], created?: Channel, extra: Record<string, unknown> = {}) {
  const writes = stubApi({
    [`GET ${channelsPath}`]: { channels },
    "GET /console/v2/definitions": { definitions: [] },
    "GET /console/v2/agents": { agents: [] },
    ...Object.fromEntries(channels.map(channel => [`GET ${channelsPath}/${channel.id}`, channel])),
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

async function openNew(button: "Add channel" | "New webhook", title: string) {
  fireEvent.click(await screen.findByRole("button", { name: button }));
  return within(await screen.findByRole("dialog", { name: title }));
}

const addChannel = () => openNew("Add channel", "Add a channel");

/** Picks a choice under "Answers with". */
async function answerWith(sheet: ReturnType<typeof within>, option: RegExp) {
  await userEvent.click(sheet.getByLabelText("Answers with"));
  await userEvent.click(await screen.findByRole("option", { name: option }));
}

describe("channels", () => {
  it("asks for a name and an answer, then makes a Slack channel and connects its app in two steps", async () => {
    const connected: Channel = {
      ...slackApp, status: "active", credentials: { botToken: "xoxb-…abcd", signingSecret: "…beef" }, account: { team: "Acme" },
      pairingCode: "PAIR77", pairingExpiresAt: Date.now() + 600_000, pairUrl: null,
    };
    const writes = renderChannels([], slackApp, { [`PATCH ${channelsPath}/ch_slackapp`]: connected });
    const sheet = await addChannel();
    fireEvent.click(sheet.getByRole("radio", { name: /^Slack/ }));
    const create = sheet.getByRole("button", { name: "Create channel" });
    fireEvent.click(create);
    expect(sheet.getByText("Give the channel a name.")).toBeTruthy();
    expect(sheet.getByText("Pick what answers its messages: a definition, an agent's setup, or no definition.")).toBeTruthy();
    expect(writes).toEqual([]);

    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: slackApp.name } });
    await answerWith(sheet, /^No definition/);
    fireEvent.click(create);
    const setup = within(await screen.findByRole("dialog", { name: slackApp.name }));
    expect(setup.getByText("Two steps in Slack and it's live")).toBeTruthy();
    expect(setup.getByRole("link", { name: /Create the Slack app/ }).getAttribute("href")).toBe(slackApp.installUrl);
    expect(writes).toEqual([{ method: "POST", path: channelsPath, body: { kind: "slack", name: slackApp.name, scope: "thread", access: { mode: "owner" } } }]);

    fireEvent.click(setup.getByRole("button", { name: "Connect Slack" }));
    expect(setup.getByText("Paste the app's signing secret.")).toBeTruthy();
    fireEvent.change(setup.getByLabelText("Bot token"), { target: { value: "xoxb-1234567890-abcd" } });
    fireEvent.change(setup.getByLabelText("Signing secret"), { target: { value: "0123456789abcdef" } });
    fireEvent.click(setup.getByRole("button", { name: "Connect Slack" }));
    expect(await setup.findByText("PAIR77")).toBeTruthy();
    expect(setup.getByText((_, node) => node?.tagName === "CODE" && node.textContent === "pair PAIR77")).toBeTruthy();
    expect(writes.at(-1)).toEqual({
      method: "PATCH", path: `${channelsPath}/ch_slackapp`,
      body: { credentials: { botToken: "xoxb-1234567890-abcd", signingSecret: "0123456789abcdef" } },
    });
  });

  it("creates an HTTP channel with a generated signing secret and shows that secret once", async () => {
    const writes = renderChannels([], http);
    const sheet = await addChannel();
    fireEvent.click(sheet.getByRole("radio", { name: /^HTTP/ }));
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: http.name } });
    await answerWith(sheet, /^No definition/);
    // The secret sits under Advanced, which names what's inside.
    fireEvent.click(sheet.getByRole("button", { name: "Advanced · conversations, reply URL, signing secret" }));
    const secret = (sheet.getByLabelText(/^Signing secret/) as HTMLInputElement).value;
    expect(secret).toMatch(/^[0-9a-f]{48}$/);
    fireEvent.click(sheet.getByRole("button", { name: "Create channel" }));

    const setup = within(await screen.findByRole("dialog", { name: http.name }));
    expect(setup.getByText(inbound("ch_http"))).toBeTruthy();
    expect(setup.getByText("SHOWN ONCE")).toBeTruthy();
    expect(setup.getByText(secret)).toBeTruthy();
    expect(writes).toEqual([{ method: "POST", path: channelsPath, body: { kind: "http", name: http.name, scope: "thread", secret } }]);
  });

  it("warns when the secret is cleared, then creates the channel without one or a reveal", async () => {
    const writes = renderChannels([], http);
    const sheet = await addChannel();
    fireEvent.click(sheet.getByRole("radio", { name: /^HTTP/ }));
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: http.name } });
    await answerWith(sheet, /^No definition/);
    fireEvent.click(sheet.getByRole("button", { name: /^Advanced/ }));
    const warning = "Without a secret, anyone who has this channel's URL can start runs on your account.";
    expect(sheet.queryByText(warning)).toBeNull();
    fireEvent.change(sheet.getByLabelText(/^Signing secret/), { target: { value: "" } });
    expect(sheet.getByText(warning)).toBeTruthy();
    fireEvent.click(sheet.getByRole("button", { name: "Create channel" }));

    const setup = within(await screen.findByRole("dialog", { name: http.name }));
    expect(setup.queryByText("SHOWN ONCE")).toBeNull();
    expect(writes).toEqual([{ method: "POST", path: channelsPath, body: { kind: "http", name: http.name, scope: "thread" } }]);
  });

  it("makes an email channel on an allowlist, with its own address", async () => {
    const writes = renderChannels([], email);
    const sheet = await addChannel();
    fireEvent.click(sheet.getByRole("radio", { name: /^Email/ }));
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: email.name } });
    await answerWith(sheet, /^No definition/);
    fireEvent.change(sheet.getByLabelText(/^Address/), { target: { value: "support" } });
    fireEvent.change(sheet.getByLabelText(/^Sender name/), { target: { value: "Support" } });
    // Email starts on an allowlist, which needs someone on it.
    fireEvent.click(sheet.getByRole("button", { name: "Create channel" }));
    expect(sheet.getByText("Add at least one person to the allowlist.")).toBeTruthy();
    expect(writes).toEqual([]);
    fireEvent.change(sheet.getByLabelText("Allowlist"), { target: { value: "me@example.com, @example.com" } });
    fireEvent.click(sheet.getByRole("button", { name: "Create channel" }));

    const setup = within(await screen.findByRole("dialog", { name: email.name }));
    expect(setup.getByText("support@mail.example.com")).toBeTruthy();
    expect(writes).toEqual([{
      method: "POST", path: channelsPath,
      body: {
        kind: "email", name: email.name, scope: "thread",
        access: { mode: "allowlist", allow: ["me@example.com", "@example.com"] },
        settings: { address: "support", fromName: "Support" },
      },
    }]);
  });

  it("copies an agent's setup into a definition named after the agent and the channel", async () => {
    const agent = { id: "agt_1", key: "support-triage" };
    const detail = { ...agent, model: "openai/gpt-5", instructions: "Triage tickets.", builtins: ["files"] };
    const created = { ...slackApp, name: "slack", definition: "support-triage-slack" };
    const writes = renderChannels([], created, {
      "GET /console/v2/agents": { agents: [agent] },
      "GET /console/v2/definitions/support-triage-slack": () => json({ error: { code: "definition_not_found", message: "Not found" } }, 404),
      "GET /console/v2/agents/agt_1": detail,
      "PUT /console/v2/definitions/support-triage-slack": {},
    });
    const sheet = await addChannel();
    fireEvent.click(sheet.getByRole("radio", { name: /^Slack/ }));
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "slack" } });
    await answerWith(sheet, /^support-triage/);
    expect(sheet.getByText((_, node) => node?.tagName === "P" && node.textContent ===
      "Saves a copy of support-triage's setup as the definition support-triage-slack. Later changes to the agent won't apply to this channel.")).toBeTruthy();
    fireEvent.click(sheet.getByRole("button", { name: "Create channel" }));

    await screen.findByRole("dialog", { name: "slack" });
    expect(writes).toEqual([
      { method: "PUT", path: "/console/v2/definitions/support-triage-slack", body: { model: "openai/gpt-5", instructions: "Triage tickets.", builtins: ["files"] } },
      { method: "POST", path: channelsPath, body: { kind: "slack", name: "slack", definition: "support-triage-slack", scope: "thread", access: { mode: "owner" } } },
    ]);
  });

  it("never overwrites a definition that already has the copy's name", async () => {
    const agent = { id: "agt_1", key: "support-triage" };
    const writes = renderChannels([], slackApp, {
      "GET /console/v2/agents": { agents: [agent] },
      "GET /console/v2/definitions": { definitions: [{ slug: "support-triage-slack", config: {}, createdAt: 1, updatedAt: 1 }] },
    });
    const sheet = await addChannel();
    fireEvent.click(sheet.getByRole("radio", { name: /^Slack/ }));
    fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "Slack" } });
    await answerWith(sheet, /^support-triage · agent/);
    fireEvent.click(sheet.getByRole("button", { name: "Create channel" }));

    expect(sheet.getByText(/A definition named support-triage-slack already exists\./)).toBeTruthy();
    expect(writes).toEqual([]);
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
    expect(sheet.getByText("Ready")).toBeTruthy();
  });

  it("marks an older Slack channel that can't reply, and offers a new Slack channel from its sheet", async () => {
    const mute = { ...slackWebhook, outboundUrl: null };
    renderChannels([mute, http]);
    const row = await screen.findByRole("row", { name: /Support Slack/ });
    expect(within(row).getAllByText(/Can't reply/).length).toBeGreaterThan(0);
    expect(within(screen.getByRole("row", { name: /Orders/ })).queryByText(/Can't reply/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Slack webhook: Support Slack" }));
    const sheet = within(await screen.findByRole("dialog", { name: mute.name }));
    expect(sheet.getByText("Replies won't reach Slack: this channel has no incoming webhook URL.")).toBeTruthy();
    fireEvent.click(sheet.getByRole("button", { name: "New Slack channel" }));

    const form = within(await screen.findByRole("dialog", { name: "Add a channel" }));
    await waitFor(() => expect(form.getByRole("radio", { name: /^Slack/ }).getAttribute("aria-checked")).toBe("true"));
  });

  it("finishes a Slack channel that still needs its credentials from its sheet, not a new channel", async () => {
    renderChannels([slackApp]);
    const row = await screen.findByRole("row", { name: /Team Slack/ });
    expect(within(row).getAllByText("Needs setup").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Slack: Team Slack" }));
    const sheet = within(await screen.findByRole("dialog", { name: slackApp.name }));
    expect(sheet.getByText("Finish connecting it to Slack")).toBeTruthy();
    expect(sheet.getByRole("button", { name: "Connect Slack" })).toBeTruthy();
    expect(sheet.queryByRole("button", { name: "New Slack channel" })).toBeNull();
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
    fireEvent.click(form.getByRole("button", { name: "Save changes" }));
    expect(form.getByText("Add at least one person to the allowlist.")).toBeTruthy();
    fireEvent.change(form.getByLabelText("Allowlist"), { target: { value: "@alice 123456789" } });
    fireEvent.click(form.getByRole("button", { name: "Save changes" }));

    await screen.findByRole("dialog", { name: telegram.name });
    expect(writes).toEqual([{
      method: "PATCH", path: `${channelsPath}/ch_tg`,
      body: { definition: "billing", access: { mode: "allowlist", allow: ["@alice", "123456789"] } },
    }]);
  });

  it("turns a channel off from its sheet", async () => {
    const off = { ...telegram, status: "disabled" as const, statusReason: "disabled_by_owner" };
    const writes = renderChannels([telegram], undefined, { [`PATCH ${channelsPath}/ch_tg`]: off });
    fireEvent.click(await screen.findByRole("button", { name: "Telegram: Support bot" }));
    const sheet = within(await screen.findByRole("dialog", { name: telegram.name }));
    fireEvent.click(sheet.getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(writes).toEqual([{ method: "PATCH", path: `${channelsPath}/ch_tg`, body: { status: "disabled" } }]));
  });

  it("runs a test message and lists what happened in words", async () => {
    renderChannels([telegram], undefined, {
      [`POST ${channelsPath}/ch_tg/test`]: { reply: "Hello from the agent.", status: "completed", ms: 2400, runId: "run_1", agentId: "agt_test" },
      [`GET ${channelsPath}/ch_tg/events?limit=100`]: {
        events: [
          { id: 2, at: Date.now(), type: "outbound", eventId: null, conversation: "c1", outcome: "failed", detail: "429 Too Many Requests" },
          { id: 1, at: Date.now(), type: "inbound", eventId: "e1", conversation: "c1", outcome: "received", detail: "message" },
        ],
        undelivered: [{ id: 9, conversation: "c1", runId: "run_0", state: "uncertain", attempts: 1, error: "timeout", createdAt: Date.now() }],
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Telegram: Support bot" }));
    const sheet = within(await screen.findByRole("dialog", { name: telegram.name }));

    fireEvent.click(sheet.getByRole("button", { name: "Send a test message" }));
    fireEvent.change(sheet.getByLabelText("Test message"), { target: { value: "Hi" } });
    fireEvent.click(sheet.getByRole("button", { name: "Send test" }));
    expect(await sheet.findByText("Hello from the agent.")).toBeTruthy();
    expect(sheet.getByRole("link", { name: "Open run" }).getAttribute("href")).toBe("/console/agents/agt_test/runs?run=run_1");

    fireEvent.click(sheet.getByRole("button", { name: /^Activity/ }));
    expect(await sheet.findByText("Reply not delivered")).toBeTruthy();
    expect(sheet.getByText("Message received")).toBeTruthy();
    expect(sheet.getByText("1 reply may not have been delivered")).toBeTruthy();
  });
});

describe("webhooks", () => {
  it("creates a webhook for all events and shows the returned secret once", async () => {
    const writes = renderWebhooks();
    const dialog = await openNew("New webhook", "New webhook");
    fireEvent.change(dialog.getByLabelText("Endpoint URL"), { target: { value: webhook.url } });
    expect(dialog.getByRole("checkbox", { name: "All events" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(dialog.getByRole("button", { name: "Create webhook" }));

    const confirmation = within(await screen.findByRole("dialog", { name: "Copy your signing secret now" }));
    expect(writes).toEqual([{ method: "POST", path: webhooksPath, body: { url: webhook.url, events: ["*"] } }]);
    expect(confirmation.getByText("SHOWN ONCE")).toBeTruthy();
    expect(confirmation.getByText(signingSecret)).toBeTruthy();
    fireEvent.click(confirmation.getByRole("button", { name: "Done" }));
    await openNew("New webhook", "New webhook");
    expect(screen.queryByText(signingSecret)).toBeNull();
  });

  it("sends only the selected run events", async () => {
    const writes = renderWebhooks();
    const dialog = await openNew("New webhook", "New webhook");
    fireEvent.change(dialog.getByLabelText("Endpoint URL"), { target: { value: webhook.url } });
    fireEvent.click(dialog.getByRole("checkbox", { name: "All events" }));
    fireEvent.click(dialog.getByRole("checkbox", { name: /^Run finished/ }));
    fireEvent.click(dialog.getByRole("checkbox", { name: /^Run failed/ }));
    fireEvent.click(dialog.getByRole("button", { name: "Create webhook" }));

    await screen.findByRole("dialog", { name: "Copy your signing secret now" });
    expect(writes).toEqual([{ method: "POST", path: webhooksPath, body: { url: webhook.url, events: ["run.completed", "run.failed"] } }]);
  });

  it("rejects an invalid endpoint URL without posting", async () => {
    const writes = renderWebhooks();
    const dialog = await openNew("New webhook", "New webhook");
    fireEvent.change(dialog.getByLabelText("Endpoint URL"), { target: { value: "invalid-url" } });
    fireEvent.click(dialog.getByRole("button", { name: "Create webhook" }));

    expect(dialog.getByRole("alert").textContent).toBe("Use a URL that starts with https://.");
    expect(writes).toEqual([]);
  });

  it("shows each endpoint's event selection by name", async () => {
    renderWebhooks([webhook, { ...webhook, id: "wh_runs", url: "https://example.com/runs", events: ["run.completed", "run.failed"] }]);
    const all = await screen.findByRole("row", { name: /example\.com\/orders/ });
    const runs = screen.getByRole("row", { name: /example\.com\/runs/ });

    expect(within(all).getByRole("cell", { name: "All events" })).toBeTruthy();
    expect(within(runs).getByRole("cell", { name: "Run finished, Run failed" })).toBeTruthy();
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
    expect(sheet.getByText("Slack turned it off: the app was uninstalled")).toBeTruthy();
    fireEvent.click(sheet.getByRole("button", { name: "Reconnect" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Reconnect sales-slack to Slack" }));
    return { writes, sheet, dialog };
  }

  it("sends the new bot token with the signing secret, closes, and the sheet reads Ready", async () => {
    const { writes, sheet, dialog } = await openReconnect(() => json({ ...uninstalled, status: "active", statusReason: undefined }));
    expect(dialog.getByText("Slack stopped accepting this channel's bot token. Reinstall the app in Slack, then paste the new token here.")).toBeTruthy();
    expect(dialog.getByRole("link", { name: /Install the app again/ }).getAttribute("href")).toBe(uninstalled.installUrl);
    await waitFor(() => expect(document.activeElement).toBe(dialog.getByLabelText("Bot token")));

    fireEvent.change(dialog.getByLabelText("Bot token"), { target: { value: token } });
    fireEvent.change(dialog.getByLabelText("Signing secret"), { target: { value: secret } });
    fireEvent.click(dialog.getByRole("button", { name: "Reconnect" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Reconnect sales-slack to Slack" })).toBeNull());
    expect(writes).toEqual([{ method: "PATCH", path: `${channelsPath}/${uninstalled.id}`, body: { credentials: { botToken: token, signingSecret: secret } } }]);
    expect(await sheet.findByText("Ready")).toBeTruthy();
    expect(sheet.queryByText("Slack turned it off: the app was uninstalled")).toBeNull();
  });

  it("keeps the dialog open with Slack's refusal beside the bot token", async () => {
    const refusal = "Slack rejected the bot token (invalid_auth)";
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
    expect(document.getElementById(field.getAttribute("aria-describedby")!)!.textContent).toBe(refusal);
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(screen.getByRole("dialog", { name: "Reconnect sales-slack to Slack" })).toBeTruthy();
    expect(writes).toHaveLength(1);
  });

  it("asks a Telegram channel for its bot token alone", async () => {
    const revoked: Channel = { ...telegram, status: "disabled", statusReason: "credential_revoked" };
    const writes = renderChannels([revoked], undefined, { [`PATCH ${channelsPath}/ch_tg`]: { ...telegram } });
    fireEvent.click(await screen.findByRole("button", { name: "Telegram: Support bot" }));
    const sheet = within(await screen.findByRole("dialog", { name: telegram.name }));
    fireEvent.click(sheet.getByRole("button", { name: "Reconnect" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Reconnect Support bot to Telegram" }));
    expect(dialog.queryByLabelText("Signing secret")).toBeNull();
    fireEvent.change(dialog.getByLabelText("Bot token"), { target: { value: "123456789:AAnewtoken" } });
    fireEvent.click(dialog.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(writes).toEqual([{ method: "PATCH", path: `${channelsPath}/ch_tg`, body: { credentials: { botToken: "123456789:AAnewtoken" } } }]));
  });
});
