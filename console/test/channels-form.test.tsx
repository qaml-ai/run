import "./use-old-console";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSummary, Channel, Definition } from "../web/lib/api";
import { ChannelsPage } from "../web/pages/channels";
import {
  accessHelp, credentialProblem, credentialRefusal, offSentence, scopeLabel, scopeLine,
} from "../web/pages/channels/shared";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const apiError = (status: number, code: string, message: string) => json({ error: { code, message } }, status);

const limits = { perSenderPerMinute: 10, perSenderPerDay: 200, perChannelPerDay: 1000, proactivePerDay: 100 };
const telegram: Channel = {
  id: "ch_tg", kind: "telegram", adapter: "telegram", name: "Support bot", definition: "support", outboundUrl: null,
  createdAt: 1, scope: "thread", access: { mode: "owner", allow: [], approvers: [], owner: "42" }, limits, settings: {},
  account: { username: "support_bot" }, status: "active", credentials: { botToken: "1234:…abcd" },
  webhookUrl: "https://run.example.com/v2/channels/ch_tg/inbound",
};
const slack: Channel = {
  id: "ch_sl", kind: "slack", adapter: "slack", name: "Team Slack", definition: null, outboundUrl: null, createdAt: 2,
  scope: "thread", access: { mode: "workspace", allow: [], approvers: [] }, limits, settings: {}, account: { team: "Northwind" },
  status: "active", credentials: { botToken: "xoxb-…abcd", signingSecret: "…1234" },
  webhookUrl: "https://run.example.com/v2/channels/ch_sl/inbound",
};
const revokedTelegram: Channel = { ...telegram, id: "ch_tg_off", name: "Revoked bot", status: "disabled", statusReason: "credential_revoked" };
const revokedSlack: Channel = { ...slack, id: "ch_sl_off", name: "Sales Slack", status: "disabled", statusReason: "credential_revoked" };

const SLACK_TOKEN = "xoxb-1234567890-0987654321-abcdefghij";
const SLACK_SECRET = "0123456789abcdef0123";
const TELEGRAM_TOKEN = "123456789:AAbbccddeeffgghhiijj";

const definitions: Definition[] = [
  { slug: "support", config: { model: "anthropic/claude-sonnet-4-5", builtins: ["files", "web_fetch"] }, createdAt: 1, updatedAt: 1 },
  { slug: "support-triage-telegram", config: {}, createdAt: 1, updatedAt: 1 },
];
const agent = (id: string, key: string, definition: string | null = null): AgentSummary =>
  ({ id, key, definition, model: "camelrun/default", repoId: null, branch: "main", createdAt: 1, updatedAt: 1 });
const agents = [agent("agt_1", "support-triage", "support"), agent("agt_2", "weekly-digest"), agent("agt_3", "ch_tg_conversation")];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Answer = () => unknown;
const channelsPath = "/console/v2/channels";

function renderChannels({ channels = [telegram], routes = {}, defs = () => definitions }: {
  channels?: Channel[];
  routes?: Record<string, Answer>;
  defs?: () => Definition[];
} = {}) {
  const requests: { method: string; path: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (method !== "GET") requests.push({ method, path, body });
    const answer = routes[`${method} ${path}`];
    if (answer) {
      const value = await answer();
      return value instanceof Response ? value : json(value);
    }
    if (path === channelsPath && method === "GET") return json({ channels });
    if (path === "/console/v2/definitions") return json({ definitions: defs() });
    if (path === "/console/v2/agents") return json({ agents });
    const channel = channels.find(item => path === `${channelsPath}/${item.id}`);
    if (channel && method === "GET") return json(channel);
    return json({ error: { code: "not_found", message: `Unexpected ${method} ${path}` } }, 404);
  }));
  render(<ChannelsPage />);
  return requests;
}

/**
 * The next frame comes before React draws a state set after an await, as it can under load: a refusal's reveal must find
 * what it reveals already drawn (`revealRefusal`), or focus stays on the submit button.
 */
const framesBeforeRender = () =>
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(performance.now());
    return 0;
  });

/** Answers in turn, the last one again after that. */
const inTurn = (...answers: unknown[]) => {
  let next = 0;
  return () => answers[Math.min(next++, answers.length - 1)];
};

async function openAdd(kind: RegExp, user = userEvent.setup()) {
  await user.click(await screen.findByRole("button", { name: "Add channel" }));
  const sheet = within(await screen.findByRole("dialog", { name: "Add channel" }));
  await user.click(sheet.getByRole("radio", { name: kind }));
  return { user, sheet };
}

const optionNames = () => screen.getAllByRole("option").map(option => option.textContent);

async function openEdit(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole("button", { name: `Actions for ${name}` }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
  return within(await screen.findByRole("dialog", { name: `Edit ${name}` }));
}

describe("Answers with", () => {
  it("lists no definition, then definitions and agents in their groups, and searches them", async () => {
    renderChannels();
    const { user, sheet } = await openAdd(/^Telegram/);
    const field = sheet.getByLabelText("Answers with");
    expect(field.textContent).toBe("Pick one");
    await user.click(field);
    const popup = within(await screen.findByRole("dialog", { name: "Definitions and agents" }));
    expect(optionNames()).toEqual([
      "No definition · default model, no instructions",
      "support · support-triage runs on it",
      "support-triage-telegram",
      "support-triage · a copy that won't follow its changes",
      "weekly-digest · a copy that won't follow its changes",
    ]);
    expect(within(popup.getByRole("group", { name: "Definitions" })).getAllByRole("option")).toHaveLength(2);
    expect(within(popup.getByRole("group", { name: "Copy an agent's setup" })).getAllByRole("option")).toHaveLength(2);

    const search = popup.getByPlaceholderText("Search definitions and agents");
    await user.type(search, "weekly");
    expect(optionNames()).toEqual(["weekly-digest · a copy that won't follow its changes"]);
    // An agent's name also finds the definition it runs on.
    await user.clear(search);
    await user.type(search, "support-triage");
    expect(optionNames()).toEqual([
      "support · support-triage runs on it",
      "support-triage-telegram",
      "support-triage · a copy that won't follow its changes",
    ]);
    await user.type(search, "zzz");
    expect(screen.queryAllByRole("option")).toEqual([]);
    expect(popup.getByText("Nothing matches.")).toBeTruthy();
  });

  it.each(["Add", "Edit"])("shows loading definitions in the open %s picker until the read finishes", async mode => {
    const read = Promise.withResolvers<{ definitions: Definition[] }>();
    renderChannels({ routes: { "GET /console/v2/definitions": () => read.promise } });
    const user = userEvent.setup();
    const sheet = mode === "Add" ? (await openAdd(/^Telegram/, user)).sheet : await openEdit(user, telegram.name);
    await user.click(sheet.getByLabelText("Answers with"));
    const popup = within(await screen.findByRole("dialog", { name: /^Definitions/ }));
    expect(popup.getByText("Loading definitions…")).toBeTruthy();
    expect(popup.queryByRole("option", { name: "support-triage-telegram" })).toBeNull();

    await act(async () => read.resolve({ definitions }));
    expect(await popup.findByRole("option", { name: "support-triage-telegram" })).toBeTruthy();
    expect(popup.queryByText("Loading definitions…")).toBeNull();
  });

  it("sums up a chosen definition: its model, its tools, and when edits arrive", async () => {
    renderChannels();
    const { user, sheet } = await openAdd(/^Telegram/);
    expect(sheet.getByText(/made from a definition: a saved model, instructions and tools\. A channel can't answer as an agent you already have\./)).toBeTruthy();
    await user.click(sheet.getByLabelText("Answers with"));
    await user.click(await screen.findByRole("option", { name: /^support · / }));
    expect(sheet.getByLabelText("Answers with").textContent).toBe("support");
    const summary = sheet.getByText("Edits to the definition reach each conversation from its next message.").parentElement!;
    expect(summary.textContent).toBe("anthropic/claude-sonnet-4-5 · 2 toolsEdits to the definition reach each conversation from its next message.");

    // No definition keeps its own words, and no summary.
    await user.click(sheet.getByLabelText("Answers with"));
    await user.click(await screen.findByRole("option", { name: /^No definition/ }));
    expect(sheet.getByLabelText("Answers with").textContent).toBe("No definition");
    expect(sheet.getByText("Its agents use the default model, with no instructions or tools.")).toBeTruthy();
    expect(sheet.queryByText(/2 tools/)).toBeNull();
  });

  it("copies an agent's setup as <agent>-<kind>, on the first free name, read again before saving", async () => {
    let defs = definitions;
    const created: Channel = { ...telegram, id: "ch_new", name: "Helper", definition: "support-triage-telegram-3", access: { mode: "owner", allow: [], approvers: [] } };
    const requests = renderChannels({
      defs: () => defs,
      routes: {
        "GET /console/v2/agents/agt_1": () => ({ id: "agt_1", key: "support-triage", model: "anthropic/claude-sonnet-4-5", builtins: ["files"] }),
        "PUT /console/v2/definitions/support-triage-telegram-3": () => ({ slug: "support-triage-telegram-3" }),
        [`POST ${channelsPath}`]: () => json(created, 201),
        [`GET ${channelsPath}/ch_new`]: () => created,
      },
    });
    const { user, sheet } = await openAdd(/^Telegram/);
    await user.click(sheet.getByLabelText("Answers with"));
    await user.click(await screen.findByRole("option", { name: /^weekly-digest/ }));
    expect(sheet.getByLabelText("Answers with").textContent).toBe("weekly-digest · a copy");
    expect(sheet.getByText(/^Saves a copy of/).textContent).toBe(
      "Saves a copy of weekly-digest's setup as the definition weekly-digest-telegram. Later changes to the agent won't apply to this channel.",
    );

    await user.click(sheet.getByLabelText("Answers with"));
    await user.click(await screen.findByRole("option", { name: /^support-triage · / }));
    // support-triage-telegram is taken: the copy takes -2.
    expect(sheet.getByText(/^Saves a copy of/).textContent).toBe(
      "Saves a copy of support-triage's setup as the definition support-triage-telegram-2. Later changes to the agent won't apply to this channel.",
    );
    expect(sheet.getByRole("button", { name: "Use support" })).toBeTruthy();

    await user.type(sheet.getByLabelText("Name"), "Helper");
    await user.type(sheet.getByLabelText("Bot token"), TELEGRAM_TOKEN);
    // Someone made -2 since the sheet opened: the save takes -3.
    defs = [...definitions, { slug: "support-triage-telegram-2", config: {}, createdAt: 2, updatedAt: 2 }];
    await user.click(sheet.getByRole("button", { name: "Add channel" }));
    await screen.findByRole("dialog", { name: "Helper" });
    expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "PUT /console/v2/definitions/support-triage-telegram-3",
      `POST ${channelsPath}`,
    ]);
    expect(requests[0]!.body).toEqual({ model: "anthropic/claude-sonnet-4-5", builtins: ["files"] });
    expect(requests[1]!.body).toMatchObject({ definition: "support-triage-telegram-3" });
  });

  it("keeps the kind already in an agent's name and skips taken copy names on save", async () => {
    const source = agent("agt_help", "help-slack");
    const created = { ...slack, name: "Help desk", definition: "help-slack-3" };
    let defs: Definition[] = [];
    const requests = renderChannels({ defs: () => defs, routes: {
      "GET /console/v2/agents": () => ({ agents: [source] }),
      "GET /console/v2/agents/agt_help": () => source,
      "PUT /console/v2/definitions/help-slack-3": () => ({ slug: "help-slack-3" }),
      [`POST ${channelsPath}`]: () => json(created, 201),
      [`GET ${channelsPath}/${created.id}`]: () => created,
      [`GET ${channelsPath}/${created.id}/events?limit=100`]: () => ({ events: [], undelivered: [] }),
    } });
    const { user, sheet } = await openAdd(/^Slack/);
    await user.click(sheet.getByLabelText("Answers with"));
    await user.click(await screen.findByRole("option", { name: /^help-slack/ }));
    expect(sheet.getByText(/^Saves a copy of/).textContent).toContain("as the definition help-slack.");
    await user.type(sheet.getByLabelText("Name"), created.name);

    defs = ["help-slack", "help-slack-2"].map(slug => ({ slug, config: {}, createdAt: 1, updatedAt: 1 }));
    await user.click(sheet.getByRole("button", { name: "Add channel" }));
    await screen.findByRole("dialog", { name: created.name });
    expect(requests).toEqual([
      { method: "PUT", path: "/console/v2/definitions/help-slack-3", body: { model: source.model, builtins: [] } },
      { method: "POST", path: channelsPath, body: expect.objectContaining({ definition: "help-slack-3" }) },
    ]);
  });
});

describe("pasted keys", () => {
  it("checks a Telegram token's shape in Add and shows what Telegram refused beside it", async () => {
    const requests = renderChannels({ routes: {
      [`POST ${channelsPath}`]: () => apiError(422, "invalid_credentials", "Telegram rejected the bot token (Telegram getMe: the bot token was rejected (HTTP 401))"),
    } });
    const { user, sheet } = await openAdd(/^Telegram/);
    await user.type(sheet.getByLabelText("Name"), "Helper");
    await user.click(sheet.getByLabelText("Answers with"));
    await user.click(await screen.findByRole("option", { name: /^No definition/ }));
    const token = sheet.getByLabelText("Bot token");
    await user.type(token, "123456:short");
    await user.click(sheet.getByRole("button", { name: "Add channel" }));
    expect(document.getElementById(token.getAttribute("aria-describedby")!)!.textContent).toBe(
      "That doesn't look like a bot token from @BotFather. It's a number, a colon, then a long run of letters and digits.",
    );
    expect(requests).toEqual([]);

    await user.clear(token);
    await user.type(token, TELEGRAM_TOKEN);
    framesBeforeRender();
    await user.click(sheet.getByRole("button", { name: "Add channel" }));
    await waitFor(() => expect(token.getAttribute("aria-invalid")).toBe("true"));
    expect(document.getElementById(token.getAttribute("aria-describedby")!)!.textContent).toBe(
      "Telegram didn't accept that bot token. Copy it again from @BotFather.",
    );
    expect(sheet.queryByText("The channel wasn't added")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(token));
  });

  it("says in plain words what the API and Telegram refused in Reconnect", async () => {
    const path = `${channelsPath}/${revokedTelegram.id}`;
    const requests = renderChannels({ channels: [revokedTelegram], routes: {
      [`PATCH ${path}`]: inTurn(
        apiError(400, "invalid_credentials", "credentials.botToken does not look like Bot token from @BotFather"),
        apiError(422, "invalid_credentials", "Telegram rejected the bot token (Telegram getMe: the bot token was rejected (HTTP 401))"),
        apiError(422, "invalid_credentials", "Telegram rejected the bot token (Telegram getMe failed: HTTP 502 Bad Gateway)"),
        apiError(500, "internal_error", "Something broke"),
      ),
    } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Actions for Revoked bot" }));
    await user.click(await screen.findByRole("menuitem", { name: "Reconnect" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Reconnect Revoked bot to Telegram" }));
    const token = dialog.getByLabelText("Bot token");
    const reconnect = dialog.getByRole("button", { name: "Reconnect" });
    const said = () => document.getElementById(token.getAttribute("aria-describedby")!)?.textContent;

    await user.click(reconnect);
    expect(said()).toBe("Paste the new bot token from @BotFather.");
    await user.type(token, "not a token");
    await user.click(reconnect);
    expect(said()).toBe("That doesn't look like a bot token from @BotFather. It's a number, a colon, then a long run of letters and digits.");
    expect(requests).toEqual([]);

    await user.clear(token);
    await user.type(token, TELEGRAM_TOKEN);
    await user.click(reconnect);
    await waitFor(() => expect(said()).toBe("That doesn't look like a bot token from @BotFather. It's a number, a colon, then a long run of letters and digits."));
    await user.click(reconnect);
    await waitFor(() => expect(said()).toBe("Telegram didn't accept that bot token. Copy it again from @BotFather."));
    // Anything that isn't about the token goes above the fields.
    await user.click(reconnect);
    const alert = within(await dialog.findByRole("alert"));
    expect(alert.getByText("Telegram couldn't check the bot token just now. Try again in a moment.")).toBeTruthy();
    expect(token.getAttribute("aria-invalid")).toBeNull();
    await user.click(reconnect);
    expect(await dialog.findByText("Nothing was saved")).toBeTruthy();
    expect(dialog.getByText("Something broke")).toBeTruthy();
    expect(token.getAttribute("aria-invalid")).toBeNull();
    expect(requests).toHaveLength(4);
  });

  it("puts Slack's refusal of a reconnect beside the field it's about", async () => {
    const path = `${channelsPath}/${revokedSlack.id}`;
    renderChannels({ channels: [revokedSlack], routes: {
      [`PATCH ${path}`]: inTurn(
        apiError(422, "invalid_credentials", "Slack rejected the bot token (Slack auth.test: invalid_auth)"),
        apiError(400, "invalid_credentials", "credentials.signingSecret does not look like Signing Secret (Basic Information)"),
      ),
    } });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Actions for Sales Slack" }));
    await user.click(await screen.findByRole("menuitem", { name: "Reconnect" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Reconnect Sales Slack to Slack" }));
    const token = dialog.getByLabelText("Bot token");
    const secret = dialog.getByLabelText("Signing secret");
    await user.type(token, SLACK_TOKEN);
    await user.type(secret, SLACK_SECRET);
    await user.click(dialog.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(token.getAttribute("aria-invalid")).toBe("true"));
    expect(document.getElementById(token.getAttribute("aria-describedby")!)!.textContent).toBe(
      "Slack didn't accept that bot token. Copy it again from OAuth & Permissions, after you install the app.",
    );
    expect(secret.getAttribute("aria-invalid")).toBeNull();

    await user.click(dialog.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(secret.getAttribute("aria-invalid")).toBe("true"));
    expect(document.getElementById(secret.getAttribute("aria-describedby")!)!.textContent).toBe(
      "That signing secret wasn't accepted. Copy it again from Basic Information › App Credentials.",
    );
    expect(token.getAttribute("aria-invalid")).toBeNull();
  });

  it("shows a refused token beside it in Edit, opening Advanced to it, and other errors at the top", async () => {
    const path = `${channelsPath}/${slack.id}`;
    const requests = renderChannels({ channels: [slack], routes: {
      [`PATCH ${path}`]: inTurn(
        apiError(422, "invalid_credentials", "Slack rejected the bot token (Slack auth.test: invalid_auth)"),
        apiError(422, "invalid_credentials", "Slack rejected the bot token (Slack auth.test failed: ratelimited)"),
        apiError(500, "internal_error", "Something broke"),
      ),
    } });
    const user = userEvent.setup();
    const sheet = await openEdit(user, "Team Slack");
    const advanced = sheet.getByRole("button", { name: /^Advanced/ });
    await user.click(advanced);
    // A token that isn't one is caught before it's sent.
    await user.type(sheet.getByLabelText(/^New bot token/), "xoxp-123");
    await user.type(sheet.getByLabelText(/^New signing secret/), SLACK_SECRET);
    await user.click(sheet.getByRole("button", { name: "Save" }));
    expect(sheet.getByText("That's a user token (xoxp-). Paste the bot token: it starts with xoxb-.")).toBeTruthy();
    expect(requests).toEqual([]);

    await user.clear(sheet.getByLabelText(/^New bot token/));
    await user.type(sheet.getByLabelText(/^New bot token/), SLACK_TOKEN);
    await user.click(advanced);
    expect(sheet.queryByLabelText(/^New bot token/)).toBeNull();
    framesBeforeRender();
    await user.click(sheet.getByRole("button", { name: "Save" }));
    const token = await sheet.findByLabelText(/^New bot token/);
    await waitFor(() => expect(document.activeElement).toBe(token));
    expect(document.getElementById(token.getAttribute("aria-describedby")!)!.textContent).toBe(
      "Slack didn't accept that bot token. Copy it again from OAuth & Permissions, after you install the app.",
    );
    expect(sheet.queryByText("Nothing was saved")).toBeNull();
    expect(requests[0]!.body).toEqual({ credentials: { botToken: SLACK_TOKEN, signingSecret: SLACK_SECRET } });

    await user.click(sheet.getByRole("button", { name: "Save" }));
    const alert = within(await sheet.findByRole("alert"));
    expect(alert.getByText("Slack couldn't check the bot token just now. Try again in a moment.")).toBeTruthy();
    expect(token.getAttribute("aria-invalid")).toBeNull();
    await user.click(sheet.getByRole("button", { name: "Save" }));
    expect(await sheet.findByText("Nothing was saved")).toBeTruthy();
    expect(sheet.getByText("Something broke")).toBeTruthy();
    expect(token.getAttribute("aria-invalid")).toBeNull();
  });

  it("shows the API's own check of a new Telegram token in plain words in Edit", async () => {
    const path = `${channelsPath}/${telegram.id}`;
    renderChannels({ routes: {
      [`PATCH ${path}`]: () => apiError(400, "invalid_credentials", "credentials.botToken does not look like Bot token from @BotFather"),
    } });
    const user = userEvent.setup();
    const sheet = await openEdit(user, "Support bot");
    await user.click(sheet.getByRole("button", { name: /^Advanced/ }));
    const token = sheet.getByLabelText(/^New bot token/);
    await user.type(token, TELEGRAM_TOKEN);
    await user.click(sheet.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(token.getAttribute("aria-invalid")).toBe("true"));
    expect(document.getElementById(token.getAttribute("aria-describedby")!)!.textContent).toBe(
      "That doesn't look like a bot token from @BotFather. It's a number, a colon, then a long run of letters and digits.",
    );
  });

  it("shows and hides what was pasted", async () => {
    renderChannels();
    const { user, sheet } = await openAdd(/^Telegram/);
    const token = sheet.getByLabelText("Bot token");
    const show = sheet.getByRole("button", { name: "Show bot token" });
    expect(token.getAttribute("type")).toBe("password");
    expect(show.getAttribute("aria-pressed")).toBe("false");
    await user.click(show);
    expect(token.getAttribute("type")).toBe("text");
    expect(show.getAttribute("aria-pressed")).toBe("true");
    await user.click(show);
    expect(token.getAttribute("type")).toBe("password");
    expect(show.getAttribute("aria-pressed")).toBe("false");
  });

  // The sheet guard asks before dropping edits: showing a token isn't one, a pasted value is.
  const discardPrompt = () => screen.queryByRole("alertdialog", { name: "Discard unsaved changes?" });

  it("doesn't count showing a token as an edit in Add, and counts a pasted one", async () => {
    renderChannels();
    let { user, sheet } = await openAdd(/^Telegram/);
    await user.click(sheet.getByRole("button", { name: "Show bot token" }));
    await user.click(sheet.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add channel" })).toBeNull());
    expect(discardPrompt()).toBeNull();

    ({ user, sheet } = await openAdd(/^Telegram/, user));
    await user.click(sheet.getByRole("button", { name: "Show bot token" }));
    await user.type(sheet.getByLabelText("Bot token"), "123456789:AA");
    await user.click(sheet.getByRole("button", { name: "Show bot token" }));
    await user.click(sheet.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" })).toBeTruthy();
  });

  it("doesn't count showing a token or secret as an edit in Edit, and counts a changed one", async () => {
    const slack: Channel = {
      ...telegram, id: "ch_ssssssssssssssssssss", kind: "slack", adapter: "slack", name: "Team Slack",
      access: { mode: "workspace", allow: [], approvers: [] }, account: { team: "Northwind Labs" },
      credentials: { botToken: "xoxb-…9f2c", signingSecret: "…a1b2" },
    };
    renderChannels({ channels: [slack] });
    const user = userEvent.setup();
    let edit = await openEdit(user, slack.name);
    await user.click(edit.getByRole("button", { name: /^Advanced/ }));
    await user.click(edit.getByRole("button", { name: "Show bot token" }));
    await user.click(edit.getByRole("button", { name: "Show signing secret" }));
    await user.click(edit.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: `Edit ${slack.name}` })).toBeNull());
    expect(discardPrompt()).toBeNull();

    edit = await openEdit(user, slack.name);
    await user.click(edit.getByRole("button", { name: /^Advanced/ }));
    await user.type(edit.getByLabelText(/^New signing secret/), "8f14e45f");
    await user.click(edit.getByRole("button", { name: "Show signing secret" }));
    await user.click(edit.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" })).toBeTruthy();
  });
});

describe("Edit", () => {
  it("is titled with the channel's name, saves with Save, and starts on Name from 640px", async () => {
    renderChannels();
    const user = userEvent.setup();
    const sheet = await openEdit(user, "Support bot");
    const heading = sheet.getByRole("heading", { name: "Edit Support bot" });
    expect(within(heading).getByText("Edit").classList.contains("sr-only")).toBe(true);
    expect(sheet.getByRole("button", { name: "Save" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(sheet.getByLabelText("Name")));
  });

  it("starts on its title on a phone, so the keyboard doesn't open over the form", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 639px)", media: query, onchange: null,
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
    }));
    renderChannels();
    const user = userEvent.setup();
    const sheet = await openEdit(user, "Support bot");
    const title = sheet.getByRole("heading", { name: "Edit Support bot" });
    await waitFor(() => expect(document.activeElement).toBe(title));
    expect(title.getAttribute("tabindex")).toBe("-1");
  });

  it("names a Telegram channel's conversations by chat and topic", async () => {
    renderChannels();
    const user = userEvent.setup();
    const sheet = await openEdit(user, "Support bot");
    await user.click(sheet.getByRole("button", { name: /^Advanced/ }));
    expect(sheet.getByLabelText("Conversations").textContent).toBe("One agent per chat or topic");
    expect(sheet.getByText("Each chat gets its own agent, and so does each topic in a group with topics, so it remembers that conversation.")).toBeTruthy();
  });
});

describe("Add channel's words", () => {
  it("says a run spends credit, why email starts on Allowlist, and that the address is yours alone", async () => {
    renderChannels();
    const { sheet } = await openAdd(/^Email/);
    expect(sheet.getByText("Each message that arrives starts a run, which spends your credit.")).toBeTruthy();
    expect(sheet.getByText("Leave it empty and we pick one. It's yours alone: no other channel, on any account, can use it.")).toBeTruthy();
    expect(sheet.getByText(/^Any sender can reach an address, so email starts on Allowlist: you, and the addresses or @domains you list\./)).toBeTruthy();
  });

  it("shows a taken email address beside Address and clears the error when it changes", async () => {
    const requests = renderChannels({ routes: {
      [`POST ${channelsPath}`]: () => apiError(409, "email_address_taken", "The address support@mail.example.com is already used by another channel"),
    } });
    const { user, sheet } = await openAdd(/^Email/);
    await user.type(sheet.getByLabelText("Name"), "Inbox");
    await user.click(sheet.getByLabelText("Answers with"));
    await user.click(await screen.findByRole("option", { name: /^No definition/ }));
    await user.type(sheet.getByLabelText("Allowlist"), "me@example.com");
    const address = sheet.getByLabelText(/^Address/);
    await user.type(address, "support");
    await user.click(sheet.getByRole("button", { name: "Add channel" }));
    const message = "Another channel already has that address. Try another, or leave it empty and we pick one.";
    const alert = await sheet.findByRole("alert");
    expect(alert.textContent).toBe(message);
    expect(address.getAttribute("aria-invalid")).toBe("true");
    expect(address.getAttribute("aria-describedby")).toBe(alert.id);
    expect(sheet.queryByText("The channel wasn't added")).toBeNull();

    await user.type(address, "2");
    expect(sheet.queryByRole("alert")).toBeNull();
    expect(address.getAttribute("aria-invalid")).toBeNull();
    expect(requests).toHaveLength(1);
  });
});

describe("shared words", () => {
  it("names Telegram's scopes by chat and topic, and leaves the others", () => {
    expect(scopeLabel("thread", "telegram")).toBe("One agent per chat or topic");
    expect(scopeLabel("chat", "telegram")).toBe("One agent per chat, across topics");
    expect(scopeLabel("user", "telegram")).toBe("One agent per person");
    expect(scopeLabel("thread", "slack")).toBe("One agent per thread");
    expect(scopeLabel("thread")).toBe("One agent per thread");
    expect(scopeLine("telegram", "chat")).toBe("Each chat gets one agent, which remembers everything said there, in every topic.");
    expect(scopeLine("slack", "chat")).toBe("Each Slack channel or direct message gets one agent, which remembers everything said there.");
  });

  it("warns that turning off a public channel leaves customers without an answer", () => {
    const off = (channel: Channel) => offSentence(channel).replace("until you turn it on", "while it's off");
    const anyone = { mode: "anyone" as const, allow: [], approvers: [] };
    expect(offSentence({ ...telegram, access: anyone })).toBe("Anyone who writes to it, customers included, gets no answer until you turn it on.");
    expect(off({ ...slack, access: anyone })).toBe("Anyone who writes to it, customers included, gets no answer while it's off.");
    const email: Channel = { ...telegram, kind: "email", adapter: "email" };
    expect(offSentence({ ...email, access: anyone })).toBe("Mail to it bounces until you turn it on, your customers' included.");
    expect(off({ ...email, access: anyone })).toBe("Mail to it bounces while it's off, your customers' included.");
    expect(offSentence(email)).toBe("Mail to it bounces until you turn it on.");
    expect(offSentence(telegram)).toBe("Messages to it get no answer until you turn it on.");
  });

  it("says why email starts on Allowlist only while adding it", () => {
    expect(accessHelp("email", "allowlist", { created: true })).toBe(
      "Any sender can reach an address, so email starts on Allowlist: you, and the addresses or @domains you list. Forwarded customer mail is answered only when its sender is on the list.",
    );
    expect(accessHelp("email", "allowlist", { created: false })).toBe(
      "You, and the addresses or @domains you list. Forwarded customer mail is answered only when its sender is on the list.",
    );
  });

  it("checks the length and allowed characters after the Slack bot token prefix", () => {
    const check = (suffix: string) => credentialProblem("slack", "botToken", `xoxb-${suffix}`);
    expect(check("Aa12345-67")).toBeUndefined();
    expect(check("A".repeat(250))).toBeUndefined();
    for (const suffix of ["123456789", "a".repeat(251), "12345 67890", "12345_67890"]) {
      expect(check(suffix)).toBe("That bot token looks cut short, or has spaces or other characters in it. Copy it again from OAuth & Permissions.");
    }
  });

  it.each(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired"])(
    "attributes Slack's %s refusal to the bot token", reason => {
      expect(credentialRefusal("slack", `Slack rejected the bot token (Slack auth.test: ${reason})`)).toEqual({
        field: "botToken", message: "Slack didn't accept that bot token. Copy it again from OAuth & Permissions, after you install the app.",
      });
    },
  );

  it("leaves a network error checking the bot token off the credential fields", () => {
    expect(credentialRefusal("slack", "Slack rejected the bot token (Slack auth.test failed: network error)")).toEqual({
      message: "Slack couldn't check the bot token just now. Try again in a moment.",
    });
  });

  it("checks pasted keys and turns the API's refusals into plain words", () => {
    expect(credentialProblem("telegram", "botToken", "", "Paste it.")).toBe("Paste it.");
    expect(credentialProblem("telegram", "botToken", "  ")).toBeUndefined();
    expect(credentialProblem("telegram", "botToken", ` ${TELEGRAM_TOKEN} `)).toBeUndefined();
    expect(credentialProblem("telegram", "botToken", "AAbbccddeeffgghhiijjkk")).toMatch(/^That doesn't look like a bot token/);
    expect(credentialProblem("slack", "botToken", SLACK_TOKEN)).toBeUndefined();
    expect(credentialProblem("slack", "botToken", "xapp-1-abc")).toMatch(/^That's an app-level token/);
    expect(credentialProblem("slack", "signingSecret", "NOT-HEX")).toMatch(/^That isn't a signing secret/);

    expect(credentialRefusal("slack", "credentials.botToken does not look like Bot User OAuth Token (xoxb-…)")).toEqual({
      field: "botToken", message: "That isn't a bot token. Bot tokens start with xoxb-.",
    });
    expect(credentialRefusal("slack", "Slack auth.test did not name the bot user; use a bot token (xoxb-…)")?.message).toBe(
      "Slack didn't accept that bot token. Copy it again from OAuth & Permissions, after you install the app.",
    );
    expect(credentialRefusal("telegram", "Telegram getMe did not return a bot")?.message).toBe(
      "Telegram didn't accept that bot token. Copy it again from @BotFather.",
    );
    expect(credentialRefusal("telegram", "credentials.botToken is required: Bot token from @BotFather")?.message).toBe(
      "Telegram didn't accept the bot token: is required: Bot token from @BotFather",
    );
    expect(credentialRefusal("slack", "Something broke")).toBeUndefined();
  });
});
