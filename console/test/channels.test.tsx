import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ChannelsPage } from "../web/pages/channels";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const limits = { perSenderPerMinute: 10, perSenderPerDay: 200, perChannelPerDay: 1000, proactivePerDay: 100 };

const telegram = {
  id: "ch_aaaaaaaaaaaaaaaaaaaa", kind: "telegram", adapter: "telegram", name: "Support bot", definition: "support",
  outboundUrl: null, createdAt: 1, scope: "thread", access: { mode: "owner", allow: [], approvers: [], owner: "42" },
  limits, settings: {}, account: { username: "support_bot" }, status: "active", credentials: { botToken: "1234:…abcd" },
  webhookUrl: "https://run.example.com/v2/channels/ch_aaaaaaaaaaaaaaaaaaaa/inbound",
};
const slack = {
  id: "ch_bbbbbbbbbbbbbbbbbbbb", kind: "slack", adapter: "slack", name: "Team Slack", definition: null, outboundUrl: null,
  createdAt: 2, scope: "thread", access: { mode: "workspace", allow: [], approvers: [] }, limits, settings: {}, account: {},
  status: "pending_credentials", credentials: {}, webhookUrl: "https://run.example.com/v2/channels/ch_bbbbbbbbbbbbbbbbbbbb/inbound",
  installUrl: "https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D",
};
const email = {
  id: "ch_eeeeeeeeeeeeeeeeeeee", kind: "email", adapter: "email", name: "Inbox", definition: null, outboundUrl: null,
  createdAt: 4, scope: "thread", access: { mode: "owner", allow: [], approvers: [] }, limits, settings: { address: "support@mail.example.com" },
  account: { address: "support@mail.example.com" }, status: "active", credentials: {}, address: "support@mail.example.com",
  webhookUrl: "https://run.example.com/v2/channels/ch_eeeeeeeeeeeeeeeeeeee/inbound",
};
const legacy = {
  id: "ch_tnt_1.aabbcc", kind: "http", name: "Old webhook", definition: null, outboundUrl: null, createdAt: 3,
  webhookUrl: "https://run.example.com/v2/channels/ch_tnt_1.aabbcc/inbound",
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderChannels(created?: Record<string, unknown>) {
  const requests: { method: string; path: string; body?: any }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (method !== "GET") requests.push({ method, path, body });
    if (path === "/console/v2/channels" && method === "GET") return json({ channels: [telegram, slack, email, legacy] });
    if (path === "/console/v2/definitions") return json({ definitions: [{ slug: "support", config: {}, createdAt: 1, updatedAt: 1 }] });
    if (path === "/console/v2/agents") return json({ agents: [] });
    if (path === "/console/v2/channels" && method === "POST") return json(created, 201);
    if (path === `/console/v2/channels/${legacy.id}` && method === "DELETE") return json({ deleted: true });
    throw new Error(`Unexpected ${method} ${path}`);
  }));
  render(<ChannelsPage />);
  return requests;
}

async function openTelegramForm(created?: Record<string, unknown>) {
  const requests = renderChannels(created);
  await screen.findByText("Support bot");
  fireEvent.click(screen.getByRole("button", { name: "Add channel" }));
  const sheet = within(await screen.findByRole("dialog", { name: "Add a channel" }));
  fireEvent.click(sheet.getByRole("radio", { name: /^Telegram/ }));
  fireEvent.change(sheet.getByLabelText("Name"), { target: { value: "Helper" } });
  fireEvent.change(sheet.getByLabelText("Bot token"), { target: { value: "123456789:AAbbccdd" } });
  // What answers has no default: the person picks one.
  await userEvent.click(sheet.getByLabelText("Answers with"));
  await userEvent.click(await screen.findByRole("option", { name: /^No definition/ }));
  return { requests, sheet, create: sheet.getByRole<HTMLButtonElement>("button", { name: "Create channel" }) };
}

it("lists channels with their kind, status, access, pairing and legacy rows", async () => {
  const requests = renderChannels();
  expect(await screen.findByText("Support bot")).toBeTruthy();
  const rows = screen.getAllByRole("row");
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

  expect(row("Old webhook").getByText(/legacy/)).toBeTruthy();
  fireEvent.click(row("Old webhook").getByRole("button", { name: "Actions for Old webhook" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Delete channel/ }));
  const confirm = within(await screen.findByRole("alertdialog", { name: "Delete Old webhook?" }));
  fireEvent.click(confirm.getByRole("button", { name: "Delete channel" }));
  await waitFor(() => expect(requests).toEqual([{ method: "DELETE", path: `/console/v2/channels/${legacy.id}`, body: undefined }]));
});

it("creates a Telegram channel through the sheet and shows its pairing link", async () => {
  const created = {
    ...telegram, id: "ch_cccccccccccccccccccc", name: "Helper", definition: null,
    access: { mode: "owner", allow: [], approvers: [] },
    pairUrl: "https://t.me/support_bot?start=PAIR42", pairingCode: "PAIR42", pairingExpiresAt: Date.now() + 600_000,
  };
  const { requests, create } = await openTelegramForm(created);
  fireEvent.click(create);

  const link = await screen.findByRole("link", { name: /Open bot to pair/ });
  expect(link.getAttribute("href")).toBe("https://t.me/support_bot?start=PAIR42");
  const sheet = within(screen.getByRole("dialog", { name: "Helper" }));
  expect(sheet.getByText("Added. Pair with it to start")).toBeTruthy();
  expect(sheet.getByText("PAIR42")).toBeTruthy();
  expect(requests).toEqual([{
    method: "POST",
    path: "/console/v2/channels",
    body: { kind: "telegram", name: "Helper", scope: "thread", access: { mode: "owner" }, credentials: { botToken: "123456789:AAbbccdd" } },
  }]);
});

it("requires the confirm checkbox before sending access mode anyone", async () => {
  const created = { ...telegram, id: "ch_dddddddddddddddddddd", name: "Helper", access: { mode: "anyone", allow: [], approvers: [] } };
  const { requests, sheet, create } = await openTelegramForm(created);

  fireEvent.click(sheet.getByRole("button", { name: "Anyone" }));
  expect(sheet.getByText("Anyone can use this agent")).toBeTruthy();
  fireEvent.click(create);
  expect(sheet.getByText("Confirm that anyone can use it.")).toBeTruthy();
  expect(requests).toEqual([]);

  fireEvent.click(sheet.getByRole("checkbox", { name: /I understand anyone can use it/ }));
  fireEvent.click(create);

  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]!.body.access).toEqual({ mode: "anyone", confirm: true });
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
