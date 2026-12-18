import "./use-old-console";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { Channel, ChannelSummary } from "../web/lib/api";
import { ChannelsPage } from "../web/pages/channels";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const limits = { perSenderPerMinute: 10, perSenderPerDay: 200, perChannelPerDay: 1000, proactivePerDay: 100 };

const telegram: Channel = {
  id: "ch_aaaaaaaaaaaaaaaaaaaa", kind: "telegram", adapter: "telegram", name: "Support bot", definition: "support",
  outboundUrl: null, createdAt: 1, scope: "thread", access: { mode: "owner", allow: [], approvers: [], owner: "42" },
  limits, settings: {}, account: { username: "support_bot" }, status: "active", credentials: { botToken: "1234:…abcd" },
  webhookUrl: "https://run.example.com/v2/channels/ch_aaaaaaaaaaaaaaaaaaaa/inbound",
};
const slack: Channel = {
  id: "ch_bbbbbbbbbbbbbbbbbbbb", kind: "slack", adapter: "slack", name: "Team Slack", definition: null, outboundUrl: null,
  createdAt: 2, scope: "thread", access: { mode: "workspace", allow: [], approvers: [] }, limits, settings: {}, account: {},
  status: "pending_credentials", credentials: {}, webhookUrl: "https://run.example.com/v2/channels/ch_bbbbbbbbbbbbbbbbbbbb/inbound",
  installUrl: "https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D",
};
const email: Channel = {
  id: "ch_eeeeeeeeeeeeeeeeeeee", kind: "email", adapter: "email", name: "Inbox", definition: null, outboundUrl: null,
  createdAt: 4, scope: "thread", access: { mode: "owner", allow: [], approvers: [] }, limits, settings: { address: "support@mail.example.com" },
  account: { address: "support@mail.example.com" }, status: "active", credentials: {}, address: "support@mail.example.com",
  webhookUrl: "https://run.example.com/v2/channels/ch_eeeeeeeeeeeeeeeeeeee/inbound",
};
const legacy: Channel = {
  id: "ch_tnt_1.aabbcc", kind: "http", name: "Old webhook", definition: null, outboundUrl: null, createdAt: 3,
  webhookUrl: "https://run.example.com/v2/channels/ch_tnt_1.aabbcc/inbound",
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const channelsPath = "/console/v2/channels";
const disconnected: Channel = { ...telegram, id: "ch_revoked", name: "Revoked bot", status: "disabled", statusReason: "credential_revoked" };
const cantReply: Channel = { ...legacy, id: "ch_silent", kind: "slack", name: "Silent webhook" };
const listed = [telegram, slack, email, legacy, disconnected, cantReply];

type Options = { channels?: Channel[]; created?: Channel; routes?: Record<string, () => unknown> };

function renderChannels({ channels = listed, created, routes = {} }: Options = {}) {
  const requests: { method: string; path: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (method !== "GET") requests.push({ method, path, body });
    const answer = routes[`${method} ${path}`];
    if (answer) return json(answer());
    if (path === channelsPath && method === "GET") return json({ channels });
    if (path === "/console/v2/definitions") return json({ definitions: [{ slug: "support", config: {}, createdAt: 1, updatedAt: 1 }] });
    if (path === "/console/v2/agents") return json({ agents: [] });
    if (created && path === channelsPath && method === "POST") return json(created, 201);
    if (created && path === `${channelsPath}/${created.id}` && method === "GET") return json(created);
    const channel = channels.find(item => path === `${channelsPath}/${item.id}`);
    if (channel && method === "GET") return json(channel);
    if (path === `${channelsPath}/${legacy.id}` && method === "DELETE") return json({ deleted: true });
    throw new Error(`Unexpected ${method} ${path}`);
  }));
  render(<ChannelsPage />);
  return requests;
}

async function openTelegramForm(options?: Options) {
  const requests = renderChannels(options);
  await screen.findByText("Support bot");
  fireEvent.click(screen.getByRole("button", { name: "Add channel" }));
  const sheet = within(await screen.findByRole("dialog", { name: "Add channel" }));
  fireEvent.click(sheet.getByRole("radio", { name: /^Telegram/ }));
  fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "Helper" } });
  fireEvent.change(sheet.getByLabelText("Bot token"), { target: { value: "123456789:AAbbccddeeffgghhiijj" } });
  // This account has a definition, so the person chooses what answers.
  await userEvent.click(sheet.getByLabelText("Answers with"));
  await userEvent.click(await screen.findByRole("option", { name: /^No definition/ }));
  return { requests, sheet, create: sheet.getByRole<HTMLButtonElement>("button", { name: "Add channel" }) };
}

async function sheetNamed(name: string) {
  return within(await screen.findByRole("dialog", { name }));
}

it("lists channels with their kind, status, access, pairing and legacy rows", async () => {
  const requests = renderChannels();
  expect(await screen.findByText("Support bot")).toBeTruthy();
  const rows = screen.getAllByRole("row");
  expect(screen.getAllByRole("columnheader").map(cell => cell.textContent)).toEqual([
    "Name", "Status", "Who can use it", "Answers with", "Added", "Actions",
  ]);
  expect(rows.slice(1).map(row => within(row).getAllByRole("button")[0].textContent)).toEqual([
    "Slack: Team Slack", "Telegram: Revoked bot", "Slack webhook: Silent webhook", "Email: Inbox", "HTTP: Old webhook", "Telegram: Support bot",
  ]);
  const rowOf = (name: string) => rows.find(r => within(r).queryByText(name))!;
  const row = (name: string) => within(rowOf(name));
  // The kind, and who people talk to there, under the name.
  expect(rowOf("Support bot").querySelector("[data-slot=table-meta]")!.textContent).toBe("Telegram · @support_bot");
  // Paired with its owner: ready, nothing to do.
  expect(row("Support bot").getByText("Ready")).toBeTruthy();
  expect(row("Support bot").getByText("Only me")).toBeTruthy();

  expect(row("Team Slack").getAllByText("Needs setup").length).toBeGreaterThan(0);
  expect(row("Team Slack").getByText("Workspace")).toBeTruthy();

  // "Only me" with nobody paired answers no one.
  expect(row("Inbox").getAllByText("Not paired").length).toBeGreaterThan(0);

  const legacyMeta = rowOf("Old webhook").querySelector<HTMLElement>("[data-slot=table-meta]")!;
  const kind = within(legacyMeta).getByText("HTTP", { exact: true });
  const badge = within(legacyMeta).getByText("· legacy");
  expect(kind.classList.contains("truncate")).toBe(true);
  expect(kind.contains(badge)).toBe(false);
  fireEvent.click(row("Old webhook").getByRole("button", { name: "Actions for Old webhook" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Delete channel/ }));
  const confirm = within(await screen.findByRole("alertdialog", { name: "Delete Old webhook?" }));
  fireEvent.click(confirm.getByRole("button", { name: "Delete channel" }));
  await waitFor(() => expect(requests).toEqual([{ method: "DELETE", path: `/console/v2/channels/${legacy.id}`, body: undefined }]));
});

it("creates an owner-only Telegram channel and shows when its pairing code is used", async () => {
  const created: Channel = {
    ...telegram, id: "ch_cccccccccccccccccccc", name: "Helper", definition: null,
    access: { mode: "owner", allow: [], approvers: [] },
    pairUrl: "https://t.me/support_bot?start=PAIR42", pairingCode: "PAIR42", pairingExpiresAt: Date.now() + 600_000,
  };
  const detail = { ...telegram, id: created.id, name: created.name, definition: null, access: created.access };
  let summary: ChannelSummary = {
    pairing: { expiresAt: created.pairingExpiresAt! }, paired: false, owner: null,
    conversations: 0, uncertain: 0, failed: 0, pending: 0,
  };
  const read = vi.fn(() => ({ ...detail, summary }));
  const { requests, create } = await openTelegramForm({ created, routes: { [`GET ${channelsPath}/${created.id}`]: read } });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame"] });
  fireEvent.click(create);

  const link = await screen.findByRole("link", { name: "Open the bot to pair" });
  expect(link.getAttribute("href")).toBe("https://t.me/support_bot?start=PAIR42");
  const sheet = within(screen.getByRole("dialog", { name: "Helper" }));
  expect(sheet.getByText("Pair with it to start")).toBeTruthy();
  expect(sheet.getByText("pair PAIR42")).toBeTruthy();
  expect(sheet.getByText("Waiting for you to send the code…")).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(1);
  const hidden = vi.spyOn(document, "hidden", "get");
  try {
    hidden.mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    const readsWhenHidden = read.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(read).toHaveBeenCalledTimes(readsWhenHidden);

    hidden.mockReturnValue(false);
    fireEvent(document, new Event("visibilitychange"));
  } finally {
    hidden.mockRestore();
  }
  summary = { ...summary, pairing: null, paired: true, owner: "42" };
  await act(() => vi.advanceTimersByTimeAsync(3000));
  expect(sheet.getByText("Paired with your Telegram account. It's ready.")).toBeTruthy();
  expect(sheet.getByText("Ready")).toBeTruthy();
  expect(sheet.queryByText("pair PAIR42")).toBeNull();
  expect(requests).toEqual([{
    method: "POST",
    path: "/console/v2/channels",
    body: { kind: "telegram", name: "Helper", scope: "thread", access: { mode: "owner" }, credentials: { botToken: "123456789:AAbbccddeeffgghhiijj" } },
  }]);
});

it("closes the Add sheet, stops polling and restores focus after deleting the bot it just made", async () => {
  const created: Channel = { ...telegram, id: "ch_new", name: "Helper", access: { mode: "owner", allow: [], approvers: [] } };
  const path = `${channelsPath}/${created.id}`;
  let channels = [telegram];
  const read = vi.fn(() => created);
  const { requests, create } = await openTelegramForm({ routes: {
    [`GET ${channelsPath}`]: () => ({ channels }),
    [`POST ${channelsPath}`]: () => {
      channels = [telegram, created];
      return { ...created, pairingCode: "NEW42", pairingExpiresAt: Date.now() + 600_000 };
    },
    [`GET ${path}`]: read,
    [`DELETE ${path}`]: () => {
      channels = [telegram];
      return { deleted: true };
    },
  } });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame"] });
  fireEvent.click(create);
  const sheet = within(await screen.findByRole("dialog", { name: created.name }));
  expect(await sheet.findByText("pair NEW42")).toBeTruthy();
  await act(() => vi.advanceTimersToNextFrame());
  fireEvent.click(sheet.getByRole("button", { name: "More actions for Helper" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Delete channel/ }));
  const confirm = within(await screen.findByRole("alertdialog", { name: "Delete Helper?" }));
  const readsBeforeDelete = read.mock.calls.length;
  fireEvent.click(confirm.getByRole("button", { name: "Delete channel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(requests.at(-1)).toEqual({ method: "DELETE", path, body: undefined });
  const add = screen.getByRole("button", { name: "Add channel" });
  await act(() => vi.advanceTimersByTimeAsync(6000));
  expect(document.activeElement).toBe(add);
  expect(read).toHaveBeenCalledTimes(readsBeforeDelete);
});

it("requires the confirm checkbox before sending access mode anyone", async () => {
  const created: Channel = { ...telegram, id: "ch_dddddddddddddddddddd", name: "Helper", access: { mode: "anyone", allow: [], approvers: [] } };
  const { requests, sheet, create } = await openTelegramForm({ created });

  fireEvent.click(sheet.getByRole("button", { name: "Anyone" }));
  expect(sheet.getByText("Anyone can message this bot")).toBeTruthy();
  fireEvent.click(create);
  expect(sheet.getByText("Confirm that anyone can use it.")).toBeTruthy();
  expect(requests).toEqual([]);

  fireEvent.click(sheet.getByRole("checkbox", { name: /I understand anyone can use it/ }));
  fireEvent.click(create);

  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]!.body).toEqual({ kind: "telegram", name: "Helper", scope: "thread", credentials: { botToken: "123456789:AAbbccddeeffgghhiijj" }, access: { mode: "anyone", confirm: true } });
  expect(await screen.findByText(/nothing to pair/)).toBeTruthy();
});

it("takes an invalid submit to its first invalid field: scrolled into view, focused, its error beside it", async () => {
  const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
  const { requests, sheet, create } = await openTelegramForm();

  // Anyone, without its consent: the checkbox sits below the fold of a long sheet.
  fireEvent.click(sheet.getByRole("button", { name: "Anyone" }));
  create.focus();
  fireEvent.click(create);
  const consent = sheet.getByRole("checkbox", { name: /I understand anyone can use it/ });
  await waitFor(() => expect(document.activeElement).toBe(consent));
  expect(scrolled.mock.contexts).toContain(consent);
  expect(scrolled).toHaveBeenCalledWith(expect.objectContaining({ block: "center" }));
  expect(consent.getAttribute("aria-invalid")).toBe("true");
  expect(document.getElementById(consent.getAttribute("aria-describedby")!)!.textContent).toBe("Confirm that anyone can use it.");

  // An empty allowlist: the same, on the list.
  scrolled.mockClear();
  fireEvent.click(sheet.getByRole("button", { name: "Allowlist" }));
  create.focus();
  fireEvent.click(create);
  const allowlist = sheet.getByLabelText("Allowlist");
  await waitFor(() => expect(document.activeElement).toBe(allowlist));
  expect(scrolled.mock.contexts).toContain(allowlist);
  expect(document.getElementById(allowlist.getAttribute("aria-describedby")!)!.textContent).toBe("Add at least one person to the allowlist.");
  expect(requests).toEqual([]);
  scrolled.mockRestore();
});

it("folds the kind cards into a summary and lets the user change kinds", async () => {
  renderChannels();
  fireEvent.click(await screen.findByRole("button", { name: "Add channel" }));
  const sheet = within(await screen.findByRole("dialog", { name: "Add channel" }));
  expect(sheet.getAllByRole("radio")).toHaveLength(4);
  fireEvent.click(sheet.getByRole("radio", { name: /^Telegram/ }));
  expect(sheet.queryByRole("radiogroup", { hidden: true })).toBeNull();
  expect(sheet.getByText("Telegram").parentElement?.textContent).toBe("Telegram · A bot people message on Telegram.");

  fireEvent.click(sheet.getByRole("button", { name: "Change" }));
  expect(sheet.getAllByRole("radio")).toHaveLength(4);
  expect(sheet.getByRole("radio", { name: /^Telegram/ }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(sheet.getByRole("radio", { name: /^Email/ }));
  expect(sheet.getByText("Email").parentElement?.textContent).toBe("Email · An address of its own that answers emails.");
  expect(sheet.getByLabelText(/^Address/)).toBeTruthy();
});

it("shows the Slack setup steps below the folded kind and updates them with access", async () => {
  renderChannels();
  fireEvent.click(await screen.findByRole("button", { name: "Add channel" }));
  const sheet = within(await screen.findByRole("dialog", { name: "Add channel" }));
  fireEvent.click(sheet.getByRole("radio", { name: /^Slack/ }));
  const change = sheet.getByRole("button", { name: "Change" });
  const folded = within(change.closest<HTMLElement>('[data-slot="collapsible-content"]')!);
  const four = folded.getByText("Four steps after you add it: create the Slack app from our link, paste its bot token and signing secret, pair with it from Slack, then invite it to a channel.");
  expect(change.compareDocumentPosition(four) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(sheet.getByRole("button", { name: "Workspace" }));
  expect(folded.getByText("Three steps after you add it: create the Slack app from our link, paste its bot token and signing secret, then invite it to a channel.")).toBeTruthy();
  expect(folded.queryByText(/^Four steps/)).toBeNull();
});

it("blocks a duplicate name in Add channel even when the case differs", async () => {
  const { requests, sheet, create } = await openTelegramForm();
  const name = sheet.getByRole("textbox", { name: "Name" });
  fireEvent.change(name, { target: { value: "sUpPoRt BoT" } });
  expect(sheet.getByRole("alert").textContent).toBe("A channel named Support bot already exists.");
  expect(name.getAttribute("aria-describedby")).toBe(sheet.getByRole("alert").id);
  fireEvent.click(create);
  expect(requests).toEqual([]);
});

it("blocks another channel's name in Edit and accepts its own name with new casing", async () => {
  const path = `${channelsPath}/${telegram.id}`;
  const requests = renderChannels({ routes: { [`PATCH ${path}`]: () => ({ ...telegram, name: "SUPPORT BOT" }) } });
  fireEvent.click(await screen.findByRole("button", { name: "Actions for Support bot" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
  const sheet = await sheetNamed("Edit Support bot");
  const name = sheet.getByRole("textbox", { name: "Name" });
  fireEvent.change(name, { target: { value: "inBOX" } });
  expect(sheet.getByRole("alert").textContent).toBe("A channel named Inbox already exists.");
  expect(name.getAttribute("aria-describedby")).toBe(sheet.getByRole("alert").id);
  fireEvent.click(sheet.getByRole("button", { name: "Save" }));
  expect(requests).toEqual([]);

  fireEvent.change(name, { target: { value: "SUPPORT BOT" } });
  expect(sheet.queryByRole("alert")).toBeNull();
  fireEvent.click(sheet.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(requests).toEqual([{ method: "PATCH", path, body: { name: "SUPPORT BOT" } }]);
});

it("clears the previous allowlist when Edit switches a channel to Only me", async () => {
  const channel: Channel = { ...telegram, access: { ...telegram.access!, mode: "allowlist", allow: ["@alice"] } };
  const path = `${channelsPath}/${channel.id}`;
  const requests = renderChannels({ channels: [channel], routes: { [`PATCH ${path}`]: () => telegram } });
  fireEvent.click(await screen.findByRole("button", { name: "Actions for Support bot" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
  const form = await sheetNamed("Edit Support bot");
  expect(form.getByLabelText<HTMLTextAreaElement>("Allowlist").value).toBe("@alice");
  fireEvent.click(form.getByRole("button", { name: "Only me" }));
  expect(form.getByText(/Saving removes the person on its list \(@alice\)\./)).toBeTruthy();
  fireEvent.click(form.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(requests).toEqual([{ method: "PATCH", path, body: { access: { mode: "owner", allow: [] } } }]);
});

it("shows who still has access to an Only me channel and clears that list on an unchanged save", async () => {
  const channel: Channel = { ...telegram, access: { ...telegram.access!, allow: ["@alice", "77"] } };
  const path = `${channelsPath}/${channel.id}`;
  const requests = renderChannels({ channels: [channel], routes: { [`PATCH ${path}`]: () => telegram } });
  const row = within(await screen.findByRole("row", { name: /Support bot/ }));
  expect(row.getByRole("cell", { name: "Only me and 2 listed" })).toBeTruthy();
  fireEvent.click(row.getByRole("button", { name: "Telegram: Support bot" }));
  const sheet = within(await screen.findByRole("dialog", { name: channel.name }));
  fireEvent.click(sheet.getByRole("button", { name: "Details" }));
  expect(sheet.getByText("Only me and 2 listed")).toBeTruthy();
  expect(sheet.getByText("@alice, 77")).toBeTruthy();
  fireEvent.click(sheet.getByRole("button", { name: "Edit" }));
  const form = await sheetNamed("Edit Support bot");
  expect(form.getByText(/Saving removes the 2 people on its list \(@alice, 77\)\./)).toBeTruthy();
  fireEvent.click(form.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("Saved.")).toBeTruthy();
  expect(requests).toEqual([{ method: "PATCH", path, body: { access: { mode: "owner", allow: [] } } }]);
});

it("keeps the pairing code from saving a new bot token on a disabled Only me channel", async () => {
  const off: Channel = { ...telegram, status: "disabled", access: { mode: "owner", allow: [], approvers: [] } };
  const path = `${channelsPath}/${off.id}`;
  let current = off;
  const requests = renderChannels({ channels: [off], routes: {
    [`GET ${path}`]: () => current,
    [`PATCH ${path}`]: () => {
      current = { ...off, status: "active" };
      return { ...current, pairingCode: "SAVED42", pairingExpiresAt: Date.now() + 600_000 };
    },
  } });
  fireEvent.click(await screen.findByRole("button", { name: "Telegram: Support bot" }));
  const sheet = within(await screen.findByRole("dialog", { name: off.name }));
  expect(sheet.getByText("It's off")).toBeTruthy();
  fireEvent.click(sheet.getByRole("button", { name: "Edit" }));
  const form = await sheetNamed("Edit Support bot");
  fireEvent.click(form.getByRole("button", { name: /^Advanced/ }));
  fireEvent.change(form.getByLabelText(/^New bot token/), { target: { value: "123456789:AAnewtokennewtokennewtok" } });
  fireEvent.click(form.getByRole("button", { name: "Save" }));
  const saved = await sheetNamed(off.name);
  const pairing = within(await saved.findByLabelText("Pairing code"));
  expect(pairing.getByText("pair SAVED42")).toBeTruthy();
  expect(requests).toEqual([{ method: "PATCH", path, body: { credentials: { botToken: "123456789:AAnewtokennewtokennewtok" } } }]);
});

it("keeps an unexpired pairing code when reopening the sheet", async () => {
  const channel: Channel = { ...telegram, access: { mode: "owner", allow: [], approvers: [] } };
  const path = `${channelsPath}/${channel.id}`;
  const pairing = { code: "PAIR42", expiresAt: Date.now() + 600_000, pairUrl: "https://t.me/support_bot?start=PAIR42" };
  const requests = renderChannels({ routes: {
    [`GET ${channelsPath}`]: () => ({ channels: [channel] }),
    [`GET ${path}`]: () => channel,
    [`POST ${path}/pair`]: () => pairing,
  } });
  async function openPair() {
    fireEvent.click(await screen.findByRole("button", { name: "Actions for Support bot" }));
    const menu = within(await screen.findByRole("menu"));
    expect(menu.getAllByRole("menuitem")[0].textContent).toBe("Pair");
    fireEvent.click(menu.getByRole("menuitem", { name: "Pair" }));
    return within(await screen.findByRole("dialog", { name: channel.name }));
  }

  const sheet = await openPair();
  expect(await sheet.findByText("pair PAIR42")).toBeTruthy();
  fireEvent.click(sheet.getByRole("button", { name: "Done" }));
  const reopened = await openPair();
  expect(await reopened.findByText("pair PAIR42")).toBeTruthy();
  expect(reopened.getByRole("link", { name: "Open the bot to pair" }).getAttribute("href")).toBe(pairing.pairUrl);
  expect(requests).toEqual([{ method: "POST", path: `${path}/pair`, body: undefined }]);
});

it("forgets the held pairing code when an unpaired bot is turned off", async () => {
  const channel: Channel = { ...telegram, access: { mode: "owner", allow: [], approvers: [] } };
  const path = `${channelsPath}/${channel.id}`;
  let current = channel;
  const requests = renderChannels({ routes: {
    [`GET ${channelsPath}`]: () => ({ channels: [current] }),
    [`GET ${path}`]: () => current,
    [`POST ${path}/pair`]: () => ({ code: "PAIR42", expiresAt: Date.now() + 600_000 }),
    [`PATCH ${path}`]: () => {
      current = current.status === "active" ? { ...channel, status: "disabled", statusReason: "disabled_by_owner" } : channel;
      return current;
    },
  } });
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Telegram: Support bot" }));
  const dialog = await screen.findByRole("dialog", { name: channel.name });
  const sheet = within(dialog);
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  await user.click(sheet.getByRole("button", { name: "Pair" }));
  expect(await sheet.findByText("pair PAIR42")).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(sheet.getByLabelText("Pairing code")));
  await user.click(sheet.getByRole("button", { name: "More actions for Support bot" }));
  await user.click(await screen.findByRole("menuitem", { name: /^Turn off/ }));
  await user.click(await sheet.findByRole("button", { name: "Turn on" }));
  expect(await sheet.findByText("Turned on. Pair with it, and it answers you.")).toBeTruthy();
  expect(sheet.queryByText("pair PAIR42")).toBeNull();
  expect(sheet.getByRole("button", { name: "Pair" })).toBeTruthy();
  expect(requests).toEqual([
    { method: "POST", path: `${path}/pair`, body: undefined },
    { method: "PATCH", path, body: { status: "disabled" } },
    { method: "PATCH", path, body: { status: "active" } },
  ]);
});

it.each([
  [slack.name, "Finish setup"],
  [disconnected.name, "Reconnect"],
  [cantReply.name, "New Slack channel"],
])("puts the action for %s first in its row menu", async (name, action) => {
  renderChannels();
  fireEvent.click(await screen.findByRole("button", { name: `Actions for ${name}` }));
  const menu = within(await screen.findByRole("menu"));
  expect(menu.getAllByRole("menuitem")[0]).toBe(menu.getByRole("menuitem", { name: action }));
});
