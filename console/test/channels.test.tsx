import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
    if (path === "/console/v2/channels" && method === "GET") return json({ channels: [telegram, slack, legacy] });
    if (path === "/console/v2/definitions") return json({ definitions: [{ slug: "support", config: {}, createdAt: 1, updatedAt: 1 }] });
    if (path === "/console/v2/channels" && method === "POST") return json(created, 201);
    throw new Error(`Unexpected ${method} ${path}`);
  }));
  render(<ChannelsPage />);
  return requests;
}

async function openTelegramForm(created?: Record<string, unknown>) {
  const requests = renderChannels(created);
  await screen.findByText("Support bot");
  fireEvent.click(screen.getByRole("button", { name: "Add channel" }));
  const dialog = await screen.findByRole("dialog", { name: "Add channel" });
  fireEvent.click(within(dialog).getByRole("button", { name: /^Telegram/ }));
  await screen.findByRole("dialog", { name: "New Telegram channel" });
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Helper" } });
  fireEvent.change(screen.getByLabelText("Bot token"), { target: { value: "123456789:AAbbccdd" } });
  return { requests, create: screen.getByRole<HTMLButtonElement>("button", { name: "Create channel" }) };
}

it("lists channels with their kind, status, access, owner and legacy rows", async () => {
  renderChannels();
  expect(await screen.findByText("Support bot")).toBeTruthy();
  const rows = screen.getAllByRole("row");
  const row = (name: string) => within(rows.find(r => within(r).queryByText(name))!);

  expect(row("Support bot").getByText("Telegram")).toBeTruthy();
  expect(row("Support bot").getByText("Active")).toBeTruthy();
  expect(row("Support bot").getByText("Only me")).toBeTruthy();
  expect(row("Support bot").getByText("Paired")).toBeTruthy();

  expect(row("Team Slack").getByText("Needs credentials")).toBeTruthy();
  expect(row("Team Slack").getByText("My workspace")).toBeTruthy();
  expect(row("Team Slack").getByText("Not paired")).toBeTruthy();

  expect(row("Old webhook").getByText("Legacy")).toBeTruthy();
  expect(row("Old webhook").getByRole("button", { name: "Delete" })).toBeTruthy();
});

it("creates a Telegram channel through the dialog and shows its pairing link", async () => {
  const created = {
    ...telegram, id: "ch_cccccccccccccccccccc", name: "Helper", definition: null,
    access: { mode: "owner", allow: [], approvers: [] },
    pairUrl: "https://t.me/support_bot?start=PAIR42", pairingCode: "PAIR42", pairingExpiresAt: Date.now() + 600_000,
  };
  const { requests, create } = await openTelegramForm(created);
  expect(create.disabled).toBe(false);
  fireEvent.click(create);

  const link = await screen.findByRole("link", { name: /Open bot to pair/ });
  expect(link.getAttribute("href")).toBe("https://t.me/support_bot?start=PAIR42");
  expect(screen.getByText("Helper is ready")).toBeTruthy();
  expect(screen.getByText("PAIR42")).toBeTruthy();
  expect(requests).toEqual([{
    method: "POST",
    path: "/console/v2/channels",
    body: { kind: "telegram", name: "Helper", scope: "thread", access: { mode: "owner" }, credentials: { botToken: "123456789:AAbbccdd" } },
  }]);
});

it("requires the confirm checkbox before sending access mode anyone", async () => {
  const created = { ...telegram, id: "ch_dddddddddddddddddddd", name: "Helper", access: { mode: "anyone", allow: [], approvers: [] } };
  const { requests, create } = await openTelegramForm(created);

  fireEvent.click(screen.getByRole("radio", { name: /^Anyone/ }));
  expect(screen.getByText("Anyone can use this agent")).toBeTruthy();
  expect(create.disabled).toBe(true);
  fireEvent.submit(create.form!);
  expect(requests).toEqual([]);

  fireEvent.click(screen.getByRole("checkbox", { name: /I understand anyone can use it/ }));
  expect(create.disabled).toBe(false);
  fireEvent.click(create);

  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]!.body.access).toEqual({ mode: "anyone", confirm: true });
  expect(await screen.findByText(/there is no owner to pair/)).toBeTruthy();
});
