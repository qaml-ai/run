import "./use-old-console";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Channel, ChannelEvent, ChannelSummary, ChannelUndeliveredPart } from "../web/lib/api";
import { ChannelsPage } from "../web/pages/channels";

const page = "/console/integrations/channels";
const channelsPath = "/console/v2/channels";
const limits = { perSenderPerMinute: 10, perSenderPerDay: 200, perChannelPerDay: 1000, proactivePerDay: 100 };
const telegram: Channel = {
  id: "ch_aaaaaaaaaaaaaaaaaaaa", kind: "telegram", adapter: "telegram", name: "Support bot", definition: null,
  outboundUrl: null, createdAt: 1, scope: "thread", access: { mode: "owner", allow: [], approvers: [], owner: "42" },
  account: { username: "support_bot" }, status: "active", credentials: { botToken: "1234:…abcd" },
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
  id: "ch_tnt_1.aabbcc", kind: "http", name: "Old webhook", definition: null, outboundUrl: null, createdAt: 2,
  webhookUrl: "https://run.example.com/v2/channels/ch_tnt_1.aabbcc/inbound",
};
const telegramPath = `${channelsPath}/${telegram.id}`;

type Options = { channels?: Channel[]; routes?: Record<string, (init: RequestInit) => unknown> };

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

function renderChannels({ channels = [telegram], routes = {} }: Options = {}) {
  history.replaceState(null, "", page);
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const answer = routes[`${method} ${path}`];
    if (answer) return json(answer(init));
    if (method === "GET" && path === channelsPath) return json({ channels });
    if (method === "GET" && path === "/console/v2/definitions") return json({ definitions: [] });
    const channel = channels.find(item => path === `${channelsPath}/${item.id}`);
    if (method === "GET" && channel) return json(channel);
    throw new Error(`Unexpected ${method} ${path}`);
  }));
  render(<ChannelsPage />);
}

async function openTelegram(name = telegram.name) {
  fireEvent.click(await screen.findByRole("button", { name: `Telegram: ${name}` }));
  return screen.findByRole("dialog", { name });
}

async function openRowMenu(name: string) {
  fireEvent.click(await screen.findByRole("button", { name: `Actions for ${name}` }));
  return within(await screen.findByRole("menu"));
}

async function saveName(current: string, name: string) {
  const edit = within(await screen.findByRole("dialog", { name: `Edit ${current}` }));
  fireEvent.change(edit.getByLabelText("Name"), { target: { value: name } });
  fireEvent.click(edit.getByRole("button", { name: "Save" }));
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  history.replaceState(null, "", page);
});

const dismissedKey = `camelrun:undelivered-dismissed:${telegram.id}`;
const eventsPath = `${telegramPath}/events?limit=100`;
const summary: ChannelSummary = {
  owner: "42", paired: true, pairing: null, conversations: 2, uncertain: 0, failed: 3, pending: 0,
};

function undelivered(id: number): ChannelUndeliveredPart {
  return { id, conversation: "42", runId: `run_${id}`, state: "failed", attempts: 1, error: "Delivery failed", createdAt: id };
}

it("dismisses through the newest undelivered ID, focuses Activity and shows newer replies at the same count", async () => {
  let ids = [41, 58, 52];
  const readEvents = vi.fn(() => ({ events: [], undelivered: ids.map(undelivered) }));
  renderChannels({ routes: {
    [`GET ${telegramPath}`]: () => ({ ...telegram, summary: { ...summary, failed: ids.length } }),
    [`GET ${eventsPath}`]: readEvents,
  } });
  const sheet = within(await openTelegram());
  const alert = within(await sheet.findByRole("alert"));
  expect(alert.getByText("3 replies not delivered")).toBeTruthy();
  expect(alert.getByRole("button", { name: "Show" })).toBeTruthy();
  const dismiss = alert.getByRole("button", { name: "Dismiss" });
  act(() => dismiss.focus());
  expect(readEvents).not.toHaveBeenCalled();
  fireEvent.click(dismiss);
  await waitFor(() => expect(sheet.queryByRole("alert")).toBeNull());
  expect(readEvents).toHaveBeenCalled();
  expect(localStorage.getItem(dismissedKey)).toBe("58");
  expect(document.activeElement).toBe(sheet.getByRole("button", { name: /Activity.*3 not delivered/ }));
  fireEvent.click(sheet.getByRole("button", { name: "Done" }));

  readEvents.mockClear();
  const reopened = within(await openTelegram());
  await waitFor(() => expect(readEvents).toHaveBeenCalled());
  expect(reopened.queryByRole("alert")).toBeNull();
  fireEvent.click(reopened.getByRole("button", { name: "Done" }));

  // The oldest reply aged out and another failed. The summary still counts three.
  ids = [63, 58, 52];
  const replaced = within(await openTelegram());
  expect(within(await replaced.findByRole("alert")).getByText("1 new reply not delivered")).toBeTruthy();
  expect(replaced.getByRole("button", { name: /Activity.*3 not delivered/ })).toBeTruthy();
  expect(localStorage.getItem(dismissedKey)).toBe("58");
});

it("keeps the dismissed ID when old replies age out and counts only newer replies", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.setItem(dismissedKey, "58");
  let ids = [52];
  const readEvents = vi.fn(() => ({ events: [], undelivered: ids.map(undelivered) }));
  renderChannels({ routes: {
    [`GET ${telegramPath}`]: () => ({ ...telegram, summary: { ...summary, failed: ids.length } }),
    [`GET ${eventsPath}`]: readEvents,
  } });
  const sheet = within(await openTelegram());
  await waitFor(() => expect(readEvents).toHaveBeenCalled());
  expect(sheet.queryByRole("alert")).toBeNull();
  expect(localStorage.getItem(dismissedKey)).toBe("58");
  ids = [67, 63, 52];
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(within(await sheet.findByRole("alert")).getByText("2 new replies not delivered")).toBeTruthy();
});

it("shows the total undelivered count when the events read on reopen fails", async () => {
  localStorage.setItem(dismissedKey, "58");
  const readEvents = vi.fn(() => { throw new TypeError("Network error"); });
  renderChannels({ routes: {
    [`GET ${telegramPath}`]: () => ({ ...telegram, summary }),
    [`GET ${eventsPath}`]: readEvents,
  } });
  const sheet = within(await openTelegram());
  expect(within(await sheet.findByRole("alert")).getByText("3 replies not delivered")).toBeTruthy();
  expect(readEvents).toHaveBeenCalled();
  expect(localStorage.getItem(dismissedKey)).toBe("58");
});

it("shows focus tooltips for Needs setup and Off and renders Ready as plain text", async () => {
  const off: Channel = { ...telegram, id: "ch_off", name: "Paused bot", status: "disabled", statusReason: "disabled_by_owner" };
  renderChannels({ channels: [telegram, slack, off] });
  const openTip = { selector: '[data-slot="tooltip-content"][data-open]' };

  const slackRow = within(await screen.findByRole("row", { name: /Team Slack/ }));
  const needsSetup = within(slackRow.getByRole("cell", { name: "Needs setup" })).getByText("Needs setup");
  act(() => needsSetup.closest<HTMLElement>("[tabindex]")!.focus());
  expect(await screen.findByText("It isn't connected to Slack yet. Open it to finish setup.", openTip)).toBeTruthy();

  const offRow = within(screen.getByRole("row", { name: /Paused bot/ }));
  const offStatus = within(offRow.getByRole("cell", { name: "Off" })).getByText("Off");
  act(() => offStatus.closest<HTMLElement>("[tabindex]")!.focus());
  expect(await screen.findByText("You turned it off. Messages to it get no answer until you turn it on.", openTip)).toBeTruthy();

  const readyRow = within(screen.getByRole("row", { name: /Support bot/ }));
  const ready = within(readyRow.getByRole("cell", { name: "Ready" })).getByText("Ready");
  expect(ready.closest('[tabindex], [data-slot="tooltip-trigger"]')).toBeNull();
});

it("opens the legacy explanation without opening the channel sheet", async () => {
  renderChannels({ channels: [legacy] });
  fireEvent.click(await screen.findByRole("button", { name: "What legacy means" }));
  expect(await screen.findByText("An older kind of channel. It can't be turned off or limited, and new features need a new channel.")).toBeTruthy();
  expect(document.querySelector('[data-slot="sheet-content"]')).toBeNull();
});

it("shows the row-menu save on the list and the sheet edit save in the sheet", async () => {
  const channels = [telegram, legacy];
  renderChannels({
    channels,
    routes: {
      [`PATCH ${telegramPath}`]: ({ body }) => {
        const { name } = JSON.parse(String(body)) as { name: string };
        const renamed = { ...telegram, name };
        channels[0] = renamed;
        return renamed;
      },
    },
  });

  const rowName = "Customer support bot";
  const menu = await openRowMenu(telegram.name);
  fireEvent.click(menu.getByRole("menuitem", { name: "Edit" }));
  await saveName(telegram.name, rowName);
  expect(await screen.findByText(`Saved ${rowName}.`)).toBeTruthy();
  expect(screen.queryByRole("dialog", { hidden: true })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: `HTTP: ${legacy.name}` }));
  const other = within(await screen.findByRole("dialog", { name: legacy.name }));
  expect(screen.queryByText(`Saved ${rowName}.`)).toBeNull();
  fireEvent.click(other.getByRole("button", { name: "Done" }));

  const sheet = within(await openTelegram(rowName));
  fireEvent.click(sheet.getByRole("button", { name: "Edit" }));
  const sheetName = "Help desk bot";
  await saveName(rowName, sheetName);
  const returned = within(await screen.findByRole("dialog", { name: sheetName }));
  expect(returned.getByText("Saved.")).toBeTruthy();
});

it("explains credit use in the intro and conversation memory in the empty state", async () => {
  renderChannels({ channels: [] });
  const empty = (await screen.findByText("No channels yet")).closest<HTMLElement>('[data-slot="empty-state"]')!;
  expect(screen.getByText("Each Telegram or Slack message, email or HTTP request starts a run, which spends your credit.", {
    selector: '[data-slot="tab-intro"] p',
  })).toBeTruthy();
  expect(within(empty).getByText("Connect Telegram, Slack, email or your own app. Each conversation gets an agent that remembers it.")).toBeTruthy();
});

it("explains how turning off public Telegram and email channels affects customers", async () => {
  const access: Channel["access"] = { mode: "anyone", allow: [], approvers: [] };
  renderChannels({ channels: [{ ...telegram, access }, { ...email, access }] });

  const telegramMenu = await openRowMenu(telegram.name);
  const telegramTurnOff = telegramMenu.getByRole("menuitem", { name: /^Turn off/ });
  expect(within(telegramTurnOff).getByText("Anyone who writes to it, customers included, gets no answer while it's off.")).toBeTruthy();
  fireEvent.keyDown(telegramTurnOff, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

  const emailMenu = await openRowMenu(email.name);
  const emailTurnOff = emailMenu.getByRole("menuitem", { name: /^Turn off/ });
  expect(within(emailTurnOff).getByText("Mail to it bounces while it's off, your customers' included.")).toBeTruthy();
});

it("wraps a long definition link in the sheet's Details", async () => {
  const definition = "customer-support-triage-and-response-for-international-orders";
  renderChannels({ channels: [{ ...telegram, definition }] });
  const sheet = within(await openTelegram());
  fireEvent.click(sheet.getByRole("button", { name: "Details" }));
  const link = await sheet.findByRole("link", { name: definition });
  expect(Array.from(link.classList)).toEqual(expect.arrayContaining(["whitespace-normal", "[overflow-wrap:anywhere]"]));
});

it("gives the right sheet a fixed height on phones", async () => {
  renderChannels();
  const sheet = await openTelegram();
  expect(sheet.getAttribute("data-slot")).toBe("sheet-content");
  expect(sheet.classList.contains("h-[90dvh]")).toBe(true);
  expect(sheet.classList.contains("max-h-[90dvh]")).toBe(false);
});

it("shows a denied Telegram user's ID on the Activity row and links to ID help in Allow", async () => {
  const denied: ChannelEvent = {
    id: 1, at: 1000, type: "inbound", outcome: "access_denied", eventId: "denied-55501234",
    conversation: "55501234", detail: "not_owner",
  };
  renderChannels({ routes: { [`GET ${telegramPath}/events?limit=100`]: () => ({ events: [denied], undelivered: [] }) } });
  const sheet = within(await openTelegram());
  fireEvent.click(sheet.getByRole("button", { name: "Activity" }));
  const activity = within(await sheet.findByRole("list", { name: "Activity" }));
  const row = within(activity.getByRole("listitem"));
  expect(row.getByText("Telegram user").textContent).toBe("Telegram user 55501234");
  expect(row.getByText("55501234")).toBeTruthy();

  fireEvent.click(row.getByRole("button", { name: "Allow" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Allow this person?" });
  const description = document.getElementById(dialog.getAttribute("aria-describedby")!);
  expect(description?.textContent).toContain("ask for their user ID: messaging @userinfobot on Telegram shows it.");
  expect(within(description!).getByRole("link", { name: "@userinfobot" }).getAttribute("href")).toBe("https://t.me/userinfobot");
});
