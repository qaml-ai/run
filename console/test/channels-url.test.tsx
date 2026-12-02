import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { Channel, ChannelSummary } from "../web/lib/api";
import { ChannelsPage } from "../web/pages/channels";

const page = "/console/integrations/channels";
const channelsPath = "/console/v2/channels";
const telegram: Channel = {
  id: "ch_aaaaaaaaaaaaaaaaaaaa", kind: "telegram", adapter: "telegram", name: "Support bot", definition: null,
  outboundUrl: null, createdAt: 1, scope: "thread", access: { mode: "owner", allow: [], approvers: [], owner: "42" },
  account: { username: "support_bot" }, status: "active", credentials: { botToken: "1234:…abcd" },
  webhookUrl: "https://run.example.com/v2/channels/ch_aaaaaaaaaaaaaaaaaaaa/inbound",
};
const legacy: Channel = {
  id: "ch_tnt_1.aabbcc", kind: "http", name: "Old webhook", definition: null, outboundUrl: null, createdAt: 2,
  webhookUrl: "https://run.example.com/v2/channels/ch_tnt_1.aabbcc/inbound",
};
const created: Channel = { ...telegram, id: "ch_new", name: "Helper" };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const channelParam = () => new URLSearchParams(location.search).get("channel");

function renderChannels(query = "", { read = (channel: Channel) => channel, listCreated = true }: {
  read?: (channel: Channel) => Channel;
  listCreated?: boolean;
} = {}) {
  history.replaceState(null, "", page + query);
  let channels = [telegram, legacy];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    if (method === "GET" && path === "/console/v2/definitions") return json({ definitions: [] });
    if (method === "GET" && path === "/console/v2/agents") return json({ agents: [] });
    if (method === "GET" && path === channelsPath) {
      return json({ channels: listCreated ? channels : channels.filter(item => item.id !== created.id) });
    }
    if (method === "GET" && path === `${channelsPath}/${telegram.id}/events?limit=100`) return json({ events: [], undelivered: [] });
    if (method === "POST" && path === channelsPath) {
      channels.push(created);
      return json(created, 201);
    }
    const channel = channels.find(item => path === `${channelsPath}/${item.id}`);
    if (channel && method === "GET") return json(read(channel));
    if (channel && method === "DELETE") {
      channels = channels.filter(item => item.id !== channel.id);
      return json({ deleted: true });
    }
    throw new Error(`Unexpected ${method} ${path}`);
  }));
  render(<ChannelsPage />);
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, "", page);
});

it("opens the linked channel once the list loads", async () => {
  renderChannels(`?channel=${legacy.id}`);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(channelParam()).toBe(legacy.id);
  expect(await screen.findByRole("dialog", { name: legacy.name })).toBeTruthy();
  expect(channelParam()).toBe(legacy.id);
});

it("mirrors a row click and Done in the current history entry", async () => {
  renderChannels("?x=1#details");
  const row = await screen.findByRole("row", { name: /Support bot/ });
  history.replaceState({ entry: 1 }, "", location.href);
  const length = history.length;
  const dispatch = vi.spyOn(window, "dispatchEvent");
  fireEvent.click(row);
  const sheet = within(await screen.findByRole("dialog", { name: telegram.name }));
  expect(channelParam()).toBe(telegram.id);
  expect(history.length).toBe(length);
  fireEvent.click(sheet.getByRole("button", { name: "Done" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(location.search + location.hash).toBe("?x=1#details");
  expect(history.state).toEqual({ entry: 1 });
  expect(history.length).toBe(length);
  expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "popstate" }));
});

it("removes an unknown channel id after loading the list", async () => {
  renderChannels("?channel=ch_missing&x=1#details");
  await screen.findByRole("row", { name: /Support bot/ });
  await waitFor(() => expect(location.search + location.hash).toBe("?x=1#details"));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("clears the URL when the open channel is deleted", async () => {
  renderChannels(`?channel=${telegram.id}`);
  const sheet = within(await screen.findByRole("dialog", { name: telegram.name }));
  fireEvent.click(sheet.getByRole("button", { name: `More actions for ${telegram.name}` }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Delete channel/ }));
  const confirm = within(await screen.findByRole("alertdialog", { name: `Delete ${telegram.name}?` }));
  expect(channelParam()).toBe(telegram.id);
  fireEvent.click(confirm.getByRole("button", { name: "Delete channel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.queryByRole("row", { name: /Support bot/ })).toBeNull();
  expect(channelParam()).toBeNull();
});

it("keeps the channel id through Edit and Cancel from the sheet", async () => {
  renderChannels(`?channel=${telegram.id}`);
  const sheet = within(await screen.findByRole("dialog", { name: telegram.name }));
  fireEvent.click(sheet.getByRole("button", { name: "Edit" }));
  const edit = within(await screen.findByRole("dialog", { name: `Edit ${telegram.name}` }));
  expect(screen.getAllByRole("dialog", { hidden: true })).toHaveLength(1);
  expect(channelParam()).toBe(telegram.id);
  fireEvent.click(edit.getByRole("button", { name: "Cancel" }));
  expect(await screen.findByRole("dialog", { name: telegram.name })).toBeTruthy();
  expect(channelParam()).toBe(telegram.id);
});

it("leaves the channel id out of the URL when editing from the row menu", async () => {
  renderChannels();
  fireEvent.click(await screen.findByRole("button", { name: `Actions for ${telegram.name}` }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
  const edit = within(await screen.findByRole("dialog", { name: `Edit ${telegram.name}` }));
  expect(channelParam()).toBeNull();
  fireEvent.click(edit.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(channelParam()).toBeNull();
});

async function createTelegram() {
  fireEvent.click(await screen.findByRole("button", { name: "Add channel" }));
  const dialog = await screen.findByRole("dialog", { name: "Add channel" });
  const add = within(dialog);
  fireEvent.click(add.getByRole("radio", { name: /^Telegram/ }));
  fireEvent.change(add.getByLabelText("Name"), { target: { value: created.name } });
  fireEvent.change(add.getByLabelText("Bot token"), { target: { value: "123456789:AAbbccddeeffgghhiijjkk" } });
  expect(channelParam()).toBeNull();
  fireEvent.click(add.getByRole("button", { name: "Add channel" }));
  expect(await screen.findByRole("dialog", { name: created.name })).toBe(dialog);
  expect(screen.getAllByRole("dialog", { hidden: true })).toHaveLength(1);
  expect(channelParam()).toBe(created.id);
  return add;
}

it("mirrors the channel created in the Add sheet until Done closes it", async () => {
  renderChannels();
  const add = await createTelegram();
  fireEvent.click(add.getByRole("button", { name: "Done" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(channelParam()).toBeNull();
});

it("keeps the created channel open after Edit and Cancel while the list is stale", async () => {
  const read = vi.fn((channel: Channel) => channel);
  renderChannels("", { read, listCreated: false });
  const sheet = await createTelegram();
  fireEvent.click(sheet.getByRole("button", { name: "Edit" }));
  const edit = within(await screen.findByRole("dialog", { name: `Edit ${created.name}` }));
  read.mockClear();
  fireEvent.click(edit.getByRole("button", { name: "Cancel" }));

  await waitFor(() => expect(read).toHaveBeenCalledWith(created));
  const returned = within(screen.getByRole("dialog", { name: created.name }));
  expect(returned.getByRole("button", { name: "Edit" })).toBeTruthy();
  expect(location.search).toBe(`?channel=${created.id}`);
});

it("adds and removes Activity in the current history entry", async () => {
  renderChannels(`?channel=${telegram.id}#details`);
  const sheet = within(await screen.findByRole("dialog", { name: telegram.name }));
  const activity = sheet.getByRole("button", { name: "Activity" });
  history.replaceState({ entry: 1 }, "", location.href);
  const length = history.length;
  expect(activity.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(activity);
  expect(activity.getAttribute("aria-expanded")).toBe("true");
  expect(location.search + location.hash).toBe(`?channel=${telegram.id}&activity=1#details`);
  fireEvent.click(activity);
  expect(activity.getAttribute("aria-expanded")).toBe("false");
  expect(location.search + location.hash).toBe(`?channel=${telegram.id}#details`);
  expect(history.length).toBe(length);
  expect(history.state).toEqual({ entry: 1 });
});

it("restores Activity from a channel link and clears it when the sheet closes", async () => {
  renderChannels(`?channel=${telegram.id}&activity=1&x=1`);
  const sheet = within(await screen.findByRole("dialog", { name: telegram.name }));
  expect(sheet.getByRole("button", { name: "Activity" }).getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(sheet.getByRole("button", { name: "Done" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(location.search).toBe("?x=1");
});

it("drops Activity when opening a different channel", async () => {
  renderChannels();
  const other = await screen.findByRole("button", { name: `HTTP: ${legacy.name}` });
  fireEvent.click(screen.getByRole("button", { name: `Telegram: ${telegram.name}` }));
  const first = within(await screen.findByRole("dialog", { name: telegram.name }));
  fireEvent.click(first.getByRole("button", { name: "Activity" }));
  expect(location.search).toBe(`?channel=${telegram.id}&activity=1`);

  fireEvent.click(other);
  const second = within(await screen.findByRole("dialog", { name: legacy.name }));
  expect(second.getByRole("button", { name: "Activity" }).getAttribute("aria-expanded")).toBe("false");
  expect(location.search).toBe(`?channel=${legacy.id}`);
});

it.each(["row", "sheet"])("copies the channel link from the %s menu", async menu => {
  const user = userEvent.setup();
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  renderChannels(menu === "sheet" ? `?channel=${telegram.id}&activity=1` : "?x=1");
  const name = menu === "sheet" ? `More actions for ${telegram.name}` : `Actions for ${telegram.name}`;
  await user.click(await screen.findByRole("button", { name }));
  const actions = within(await screen.findByRole("menu"));
  await user.click(actions.getByRole("menuitem", { name: /^Copy link\b/ }));
  expect(write.mock.calls).toEqual([[`${location.origin}${page}?channel=${telegram.id}`]]);
});

it("closes and reopens channel sheets on Back and Forward", async () => {
  renderChannels();
  fireEvent.click(await screen.findByRole("row", { name: /Support bot/ }));
  expect(await screen.findByRole("dialog", { name: telegram.name })).toBeTruthy();
  act(() => {
    history.replaceState(null, "", page);
    dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => {
    history.replaceState(null, "", `${page}?channel=${legacy.id}`);
    dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(await screen.findByRole("dialog", { name: legacy.name })).toBeTruthy();
});

it("refreshes the summary every ten seconds while the channel sheet is visible", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const summary: ChannelSummary = { owner: "42", paired: true, pairing: null, conversations: 0, uncertain: 0, failed: 0, pending: 0 };
  const read = vi.fn(() => ({ ...telegram, summary: { ...summary, conversations: 1, failed: 1 } }))
    .mockReturnValueOnce({ ...telegram, summary });
  renderChannels("", { read });
  fireEvent.click(await screen.findByRole("row", { name: /Support bot/ }));
  const sheet = within(await screen.findByRole("dialog", { name: telegram.name }));
  fireEvent.click(sheet.getByRole("button", { name: "Details" }));
  expect(await sheet.findByText(/none yet/)).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(read).toHaveBeenCalledTimes(2);
  expect(sheet.getByText(/1 so far/)).toBeTruthy();
  expect(within(sheet.getByRole("alert")).getByText("1 reply not delivered")).toBeTruthy();

  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  // useApi reads once when the polling interval changes.
  const readsWhenHidden = read.mock.calls.length;
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(read).toHaveBeenCalledTimes(readsWhenHidden);

  hidden.mockReturnValue(false);
  fireEvent(document, new Event("visibilitychange"));
  const readsWhenVisible = read.mock.calls.length;
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(read).toHaveBeenCalledTimes(readsWhenVisible + 1);
  fireEvent.click(sheet.getByRole("button", { name: "Done" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  const readsWhenClosed = read.mock.calls.length;
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(read).toHaveBeenCalledTimes(readsWhenClosed);
});
