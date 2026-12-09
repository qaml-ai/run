import { StrictMode } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Channel, ChannelEvent, ChannelSummary } from "../web/lib/api";
import { ChannelsPage } from "../web/pages/channels";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const apiError = (status: number, code: string, message: string) => json({ error: { code, message } }, status);

const limits = { perSenderPerMinute: 10, perSenderPerDay: 200, perChannelPerDay: 1000, proactivePerDay: 100 };
const channelsPath = "/console/v2/channels";
const sampleManifestJson = JSON.stringify({
  display_information: { name: "Support Bot", description: "An agent on camelRun" },
  oauth_config: { scopes: { bot: ["app_mentions:read", "chat:write", "reactions:write"] } },
}, null, 2);

const basePending: Channel = {
  id: "ch_slack_setup_1",
  kind: "slack",
  adapter: "slack",
  name: "Support Bot",
  definition: "support-agent",
  outboundUrl: null,
  createdAt: 1,
  scope: "thread",
  access: { mode: "workspace", allow: [], approvers: [] },
  limits,
  settings: {},
  account: {},
  status: "pending_credentials",
  credentials: {},
  webhookUrl: "https://run.example.com/v2/channels/ch_slack_setup_1/inbound",
  installUrl: `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(sampleManifestJson)}`,
  setup: {
    manifestVersion: 2,
    requiredScopes: ["app_mentions:read", "chat:write", "reactions:write"],
    missingScopes: [],
    manifestJson: sampleManifestJson,
  },
};

const emptySummary: ChannelSummary = {
  owner: null, paired: false, pairing: null, conversations: 0, uncertain: 0, failed: 0, pending: 0,
};

const channelEvent = (id: number, type: string, outcome: string, fields: Partial<ChannelEvent> = {}): ChannelEvent => ({
  id, at: id * 1000, type, outcome, conversation: null, eventId: null, detail: null, ...fields,
});

function renderChannels(
  channels: Channel[],
  routes: Record<string, (init: RequestInit) => unknown> = {},
  { strict = false }: { strict?: boolean } = {},
) {
  const requests: { method: string; path: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (method !== "GET") requests.push({ method, path, body });
    const handler = routes[`${method} ${path}`];
    if (handler) {
      const value = handler(init);
      return value instanceof Response ? value : json(value);
    }
    if (method === "GET" && path === channelsPath) return json({ channels });
    if (method === "GET" && path === "/console/v2/definitions") return json({ definitions: [] });
    if (method === "GET" && path === "/console/v2/agents") return json({ agents: [] });
    const match = channels.find(c => path === `${channelsPath}/${c.id}`);
    if (method === "GET" && match) return json({ ...match, summary: emptySummary });
    if (method === "GET" && path.endsWith("/events?limit=100")) return json({ events: [], undelivered: [] });
    throw new Error(`Unexpected ${method} ${path}`);
  }));
  render(strict ? <StrictMode><ChannelsPage /></StrictMode> : <ChannelsPage />);
  return requests;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("Slack BYO setup checklist and reinstall banner", () => {
  it("shows app/agent name and manifest JSON in Step 1, validates token formats, and surfaces Slack API errors in Step 2", async () => {
    // Pending channel without handshake shows Step 1 with agent/channel name and View manifest JSON.
    const pendingNoHandshake: Channel = { ...basePending, id: "ch_step1", webhookUrl: "https://run.example.com/v2/channels/ch_step1/inbound" };
    renderChannels([pendingNoHandshake]);
    fireEvent.click(await screen.findByRole("button", { name: "Slack: Support Bot" }));
    const step1Sheet = within(await screen.findByRole("dialog", { name: "Support Bot" }));
    const step1List = within(step1Sheet.getByRole("region", { name: "Finish setup in Slack" }));
    expect(step1List.getByText("Step 1 of 3")).toBeTruthy();
    expect(step1List.getByText(/support-agent/)).toBeTruthy();
    expect(step1List.getByText("Waiting for Slack to verify the request URL…")).toBeTruthy();
    fireEvent.click(step1List.getByRole("button", { name: "View manifest JSON" }));
    expect(step1List.getByText("manifest.json")).toBeTruthy();

    // Re-render with handshake answered -> Step 2, check xoxe- validation and Slack auth.test error messages.
    cleanup();
    const path = `${channelsPath}/${basePending.id}`;
    let step2Attempts = 0;
    const requests = renderChannels([basePending], {
      [`GET ${path}/events?limit=100`]: () => ({ events: [channelEvent(1, "handshake", "answered")], undelivered: [] }),
      [`PATCH ${path}`]: () => {
        step2Attempts++;
        if (step2Attempts === 1) {
          return apiError(422, "invalid_credentials", "Slack rejected the bot token (Slack auth.test failed: not_allowed_token_type)");
        }
        if (step2Attempts === 2) {
          return apiError(422, "invalid_credentials", "Slack rejected the bot token (Slack auth.test failed: missing_scope)");
        }
        return apiError(422, "invalid_credentials", "Slack rejected the bot token (Slack auth.test failed: invalid_auth)");
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Slack: Support Bot" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Support Bot" }));
    await sheet.findByText("Step 2 of 3");
    const token = sheet.getByLabelText("Bot token");
    const secret = sheet.getByLabelText("Signing secret");
    const connect = sheet.getByRole("button", { name: "Connect Slack" });

    fireEvent.change(token, { target: { value: "xoxe-1-refresh" } });
    fireEvent.change(secret, { target: { value: "0123456789abcdef" } });
    fireEvent.click(connect);
    expect(document.getElementById(token.getAttribute("aria-describedby")!)?.textContent).toContain("xoxe-");
    expect(requests).toEqual([]);

    fireEvent.change(token, { target: { value: "xoxb-1111-2222-abcdefghijkl" } });
    fireEvent.click(connect);
    await waitFor(() => expect(token.getAttribute("aria-invalid")).toBe("true"));
    expect(document.getElementById(token.getAttribute("aria-describedby")!)?.textContent).toBe(
      "Slack rejected that token type. Paste the Bot User OAuth Token (starts with xoxb-) from OAuth & Permissions.",
    );

    fireEvent.click(connect);
    await waitFor(() => expect(document.getElementById(token.getAttribute("aria-describedby")!)?.textContent).toBe(
      "That Slack token is missing required permissions. Reinstall the app under OAuth & Permissions and try again.",
    ));

    fireEvent.click(connect);
    await waitFor(() => expect(document.getElementById(token.getAttribute("aria-describedby")!)?.textContent).toBe(
      "Slack didn't accept that bot token. Copy it again from OAuth & Permissions, after you install the app.",
    ));
    expect(requests).toHaveLength(3);
  });

  it("shows verified workspace/bot user, warns when Request URL is unverified, checks connection, and clears error on key update", async () => {
    const active: Channel = {
      ...basePending,
      status: "active",
      account: { id: "UBOT", username: "helper", teamId: "T1", team: "Acme" },
      credentials: { botToken: "xoxb-…ijkl", signingSecret: "…cdef" },
    };
    const path = `${channelsPath}/${active.id}`;
    let current = active;
    let checkAttempt = 0;
    const requests = renderChannels([active], {
      [`GET ${path}`]: () => ({ ...current, summary: emptySummary }),
      [`GET ${path}/events?limit=100`]: () => ({ events: [], undelivered: [] }),
      [`PATCH ${path}`]: ({ body }) => {
        const parsed = JSON.parse(String(body)) as { check?: boolean; credentials?: unknown };
        if (parsed.credentials) {
          current = { ...active, account: { ...active.account, username: "helper_fixed" }, credentials: { botToken: "xoxb-…9999", signingSecret: "…8888" } };
          return current;
        }
        checkAttempt++;
        if (checkAttempt === 1) {
          current = { ...active, account: { ...active.account, username: "helper_v2" } };
          return current;
        }
        return apiError(422, "invalid_credentials", "Slack rejected the bot token (Slack auth.test failed: token_revoked)");
      },
    });

    fireEvent.click(await screen.findByRole("button", { name: "Slack: Support Bot" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Support Bot" }));
    const checklist = within(await sheet.findByRole("region", { name: "Finish setup in Slack" }));

    expect(checklist.getByText("Connected to Acme as @helper")).toBeTruthy();
    expect(checklist.getByText(/Slack's Request URL hasn't been verified yet/)).toBeTruthy();
    expect(checklist.getByText(active.webhookUrl)).toBeTruthy();

    fireEvent.click(checklist.getByRole("button", { name: "Check connection" }));
    expect(await checklist.findByText("Connected to Acme as @helper_v2")).toBeTruthy();
    expect(checklist.getByText(/· verified/)).toBeTruthy();
    expect(requests.at(-1)).toEqual({ method: "PATCH", path, body: { check: true } });

    fireEvent.click(checklist.getByRole("button", { name: "Check connection" }));
    expect(await checklist.findByText("Slack connection check failed")).toBeTruthy();
    fireEvent.click(checklist.getByRole("button", { name: "Paste the keys again" }));

    const dialog = within(await screen.findByRole("dialog", { name: "Update Support Bot's Slack keys" }));
    expect(dialog.getByText(/Slack didn't accept this channel's bot token/)).toBeTruthy();
    fireEvent.change(dialog.getByLabelText("Bot token"), { target: { value: "xoxb-1111-2222-replacement9999" } });
    fireEvent.change(dialog.getByLabelText("Signing secret"), { target: { value: "0123456789abcdef8888" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save the keys" }));

    expect(await sheet.findByText("Keys saved. Connection verified.")).toBeTruthy();
    expect(checklist.queryByText("Slack connection check failed")).toBeNull();
  });

  it("shows the reinstall banner when scopes are missing, reveals Update manifest JSON, uses reinstall dialog copy, and handles permissionsUnknown", async () => {
    const missing: Channel = {
      ...basePending,
      status: "active",
      account: { id: "UBOT", username: "helper", teamId: "T1", team: "Acme", manifestVersion: "1" },
      credentials: { botToken: "xoxb-…ijkl", signingSecret: "…cdef" },
      setup: {
        ...basePending.setup,
        installedManifestVersion: 1,
        missingScopes: ["reactions:write", "mpim:history"],
      },
    };
    const path = `${channelsPath}/${missing.id}`;
    let current = missing;
    let calls = 0;
    const requests = renderChannels([missing], {
      [`GET ${path}`]: () => ({ ...current, summary: { ...emptySummary, conversations: 2 } }),
      [`PATCH ${path}`]: ({ body }) => {
        const parsed = JSON.parse(String(body)) as { check?: boolean; credentials?: unknown };
        if (parsed.credentials) {
          current = {
            ...missing,
            account: { ...missing.account, manifestVersion: "2" },
            setup: { ...missing.setup, installedManifestVersion: 2, missingScopes: [] },
          };
          return current;
        }
        calls++;
        if (calls === 1) return current;
        current = {
          ...missing,
          setup: { ...missing.setup, permissionsUnknown: true, missingScopes: [] },
        };
        return current;
      },
    });

    fireEvent.click(await screen.findByRole("button", { name: "Slack: Support Bot" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Support Bot" }));
    const banner = within(await sheet.findByRole("alert"));
    expect(banner.getByText("Your Slack app needs a reinstall to grant new permissions")).toBeTruthy();
    expect(banner.getByText("reactions:write, mpim:history")).toBeTruthy();
    expect(banner.getByText(/pasting replaces the full manifest/)).toBeTruthy();

    fireEvent.click(banner.getByRole("button", { name: "Update manifest" }));
    expect(banner.getByText("manifest.json")).toBeTruthy();

    // Check reinstall dialog copy via Paste new token.
    fireEvent.click(banner.getByRole("button", { name: "Paste new token" }));
    const reinstallDialog = within(await screen.findByRole("dialog", { name: "Update Support Bot's Slack keys" }));
    expect(reinstallDialog.getByText(/If reinstalling your Slack app issued a new bot token/)).toBeTruthy();
    fireEvent.click(reinstallDialog.getByRole("button", { name: "Cancel" }));

    fireEvent.click(banner.getByRole("button", { name: "Check connection" }));
    expect(await banner.findByText(/Checked just now — still missing:/)).toBeTruthy();

    // Check connection clears missingScopes but has permissionsUnknown -> does NOT falsely claim all permissions granted.
    fireEvent.click(banner.getByRole("button", { name: "Check connection" }));
    await waitFor(() => expect(sheet.queryByText("Your Slack app needs a reinstall to grant new permissions")).toBeNull());
    expect(sheet.getByText("Connection verified.")).toBeTruthy();
    expect(sheet.queryByText(/All Slack permissions are granted/)).toBeNull();

    // Details SlackConnectionActions also avoids claiming "All permissions verified" when permissionsUnknown is true.
    fireEvent.click(sheet.getByRole("button", { name: "Details" }));
    fireEvent.click(sheet.getByRole("button", { name: "Check connection" }));
    expect(await sheet.findByText(/permissions couldn't be read/)).toBeTruthy();
    expect(sheet.queryByText(/All permissions verified/)).toBeNull();
    expect(requests.map(r => r.body)).toEqual([{ check: true }, { check: true }, { check: true }]);
  });

  it("auto-checks an active pre-migration Slack channel with permissionsUnknown under StrictMode without dropping the result", async () => {
    const legacyActive: Channel = {
      ...basePending,
      status: "active",
      account: { id: "UBOT", username: "helper", teamId: "T1", team: "Acme" },
      credentials: { botToken: "xoxb-…ijkl", signingSecret: "…cdef" },
      setup: {
        ...basePending.setup,
        permissionsUnknown: true,
        missingScopes: [],
      },
    };
    const path = `${channelsPath}/${legacyActive.id}`;
    let current = legacyActive;
    const requests = renderChannels([legacyActive], {
      [`GET ${path}`]: () => ({ ...current, summary: { ...emptySummary, conversations: 1 } }),
      [`PATCH ${path}`]: () => {
        current = {
          ...legacyActive,
          setup: {
            ...basePending.setup,
            permissionsUnknown: false,
            missingScopes: ["reactions:write"],
          },
        };
        return current;
      },
    }, { strict: true });

    fireEvent.click(await screen.findByRole("button", { name: "Slack: Support Bot" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Support Bot" }));
    expect(await sheet.findByText("Your Slack app needs a reinstall to grant new permissions")).toBeTruthy();
    expect(sheet.getByText("reactions:write")).toBeTruthy();
    expect(requests.every(r => r.method === "PATCH" && r.path === path && (r.body as { check?: boolean }).check === true)).toBe(true);
  });

  it("formats autoCheckError with slackRefusalText and clears it on retry recovery", async () => {
    const legacyActive: Channel = {
      ...basePending,
      status: "active",
      account: { id: "UBOT", username: "helper", teamId: "T1", team: "Acme" },
      credentials: { botToken: "xoxb-…ijkl", signingSecret: "…cdef" },
      setup: {
        ...basePending.setup,
        permissionsUnknown: true,
        missingScopes: [],
      },
    };
    const path = `${channelsPath}/${legacyActive.id}`;
    let current = legacyActive;
    let shouldFail = true;
    const requests = renderChannels([legacyActive], {
      [`GET ${path}`]: () => ({ ...current, summary: { ...emptySummary, conversations: 1 } }),
      [`PATCH ${path}`]: () => {
        if (shouldFail) {
          return apiError(422, "invalid_credentials", "Slack rejected the bot token (Slack auth.test failed: ratelimited)");
        }
        current = {
          ...legacyActive,
          setup: {
            ...basePending.setup,
            permissionsUnknown: false,
            missingScopes: ["reactions:write"],
          },
        };
        return current;
      },
    });

    fireEvent.click(await screen.findByRole("button", { name: "Slack: Support Bot" }));
    const sheet = within(await screen.findByRole("dialog", { name: "Support Bot" }));
    const alert = within(await sheet.findByRole("alert"));
    expect(alert.getByText("Slack connection check failed")).toBeTruthy();
    expect(alert.getByText("Slack couldn't check the bot token just now. Try again in a moment.")).toBeTruthy();

    shouldFail = false;
    fireEvent.click(alert.getByRole("button", { name: "Check connection" }));
    expect(await sheet.findByText("Your Slack app needs a reinstall to grant new permissions")).toBeTruthy();
    expect(sheet.queryByText("Slack connection check failed")).toBeNull();
    expect(sheet.getByText("reactions:write")).toBeTruthy();
    expect(requests.map(r => r.body)).toEqual([{ check: true }, { check: true }]);
  });
});
