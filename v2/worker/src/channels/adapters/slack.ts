import { runTitle } from "../../agent/run-title.ts";
import { bytesToHex, constantTimeEqual } from "../../crypto.ts";
import {
  CHANNEL_CONTRACT,
  CredentialRevokedError,
  SendError,
  TRIGGER_SETTING,
  CONVERSATION_SETTING,
  type ChannelAdapter,
  type Ctx,
  type InboundEvent,
  type OutboundPart,
  type Target,
} from "../contract.ts";
import { cardToMarkdown, markdownToSlackMrkdwn } from "../render.ts";
import { FetchError, throwIfNotOk } from "../../lib/reliable.ts";

/**
 * Slack, one workspace, bring-your-own app (started from v1's src/core/channels/slack.ts).
 *
 * Setup is a manifest link (`slackManifestUrl`) with the scopes, events and both request URLs filled in. The user
 * creates and installs the app, then pastes its bot token and signing secret. Requests are verified with the v0
 * signature over the raw body. A mention opens a thread that stays with one agent; later messages in that thread
 * without a mention reach the agent as context, or start turns, as the channel's `trigger` setting says. Progress shows with `assistant.threads.setStatus`, replies stream
 * with `chat.startStream`/`appendStream`/`stopStream`, and approvals are Block Kit buttons.
 */

const API = "https://slack.com/api";
const FILE_HOST = "files.slack.com";
/** Where an interaction's `response_url` points: it replaces an ephemeral message after a button press on it. */
const HOOKS_HOST = "hooks.slack.com";
/** chat.postEphemeral can't reach the person there (not a member, or the bot isn't): a DM instead. */
const NOT_REACHABLE_IN_PLACE = new Set(["user_not_in_channel", "channel_not_found", "not_in_channel"]);
const MAX_SKEW_S = 5 * 60;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const TRANSIENT = new Set(["ratelimited", "internal_error", "fatal_error", "service_unavailable", "request_timeout"]);
const REVOKED = new Set(["invalid_auth", "account_inactive", "token_revoked", "token_expired", "not_authed"]);
const TS = /^\d{1,12}\.\d{1,9}$/;

/**
 * Bump when `SLACK_BOT_SCOPES` or `SLACK_BOT_EVENTS` changes so existing BYO apps can detect reinstalls.
 * Note for later PRs: optional scopes added here (such as `reactions:write`, `mpim:history`, `mpim:read`) must
 * degrade gracefully on existing installations whose apps have not been reinstalled yet (e.g. skip reactions when
 * `missing_scope` is returned, while showing the console reinstall banner).
 */
export const SLACK_MANIFEST_VERSION = 2;

export const SLACK_BOT_SCOPES = [
  "app_mentions:read",
  "chat:write",
  "im:history",
  "im:read",
  "im:write",
  "mpim:history",
  "mpim:read",
  "channels:history",
  "channels:read",
  "groups:history",
  "groups:read",
  "files:read",
  "files:write",
  "reactions:write",
  "assistant:write",
  "users:read",
] as const;

export const SLACK_BOT_EVENTS = [
  "app_mention",
  "message.im",
  "message.mpim",
  "message.channels",
  "message.groups",
  "app_uninstalled",
  "tokens_revoked",
] as const;

export const SLACK_MANIFEST = {
  contract: CHANNEL_CONTRACT,
  id: "slack",
  version: "1.0.0",
  label: "Slack",
  egressHosts: ["slack.com", FILE_HOST, HOOKS_HOST],
  secrets: [
    { name: "botToken", label: "Bot User OAuth Token (xoxb-…)", pattern: "^xoxb-[A-Za-z0-9-]{10,250}$", hosts: ["slack.com", FILE_HOST] },
    // Never sent anywhere: it verifies Slack's signatures.
    { name: "signingSecret", label: "Signing Secret (Basic Information)", pattern: "^[a-f0-9]{16,128}$", hosts: [] },
  ],
  settings: { type: "object", properties: { trigger: TRIGGER_SETTING, conversation: CONVERSATION_SETTING }, additionalProperties: false },
  capabilities: {
    threads: true,
    edit: true,
    typing: true,
    buttons: true,
    files: { in: true, out: true, maxOutBytes: MAX_FILE_BYTES, maxInBytes: MAX_DOWNLOAD_BYTES },
    // Slack accepts more, but truncates past 40,000 and advises staying near 4,000.
    maxTextLength: 3900,
    streaming: "native",
    proactive: "any",
    idempotentSend: false,
    // Slack drops a thread status after two minutes without a message: set it again before then.
    typingIntervalMs: 90_000,
    stopControl: true,
    privateSend: "ephemeral",
  },
  // chat.postMessage: about one a second per channel; Tier 3 (50 a minute) for the rest.
  rateLimits: [
    { scope: "channel", perSecond: 1, burst: 3 },
    { scope: "bot", perSecond: 5, burst: 20 },
  ],
  verifySecret: "signingSecret",
  ack: { deadlineMs: 3_000 },
  scopes: ["thread", "chat", "user", "shared", "key"],
  access: ["owner", "allowlist", "workspace", "anyone"],
} as const satisfies ChannelAdapter["manifest"];

/** Parse Slack's `x-oauth-scopes` response header into a sorted, deduplicated list (undefined if absent). */
export function parseSlackScopes(header: string | null | undefined): string[] | undefined {
  if (header == null) return undefined;
  return [...new Set(header.split(/[,\s]+/).map(s => s.trim()).filter(Boolean))].sort();
}

/** Required `SLACK_BOT_SCOPES` missing from `granted` (empty when `granted` is unknown/undefined). */
export function missingSlackScopes(granted: readonly string[] | undefined): string[] {
  if (granted === undefined) return [];
  const have = new Set(granted);
  return SLACK_BOT_SCOPES.filter(scope => !have.has(scope));
}

/**
 * The Slack app manifest object for BYO setups.
 *
 * `features.assistant_view` and its legacy `assistant_thread_*` events are intentionally omitted: Slack deprecated
 * `assistant_view` (removal Feb 2027) and restricts new apps to `features.agent_view`, and switching an app between
 * them is irreversible (`invalid_manifest` if both are set). `assistant:write` stays in scopes for `setStatus`.
 */
export function slackManifest(inboundUrl: string, appName: string) {
  const trimmed = appName.trim();
  return {
    display_information: { name: trimmed.slice(0, 35) || "camelRun agent", description: "An agent on camelRun" },
    features: {
      bot_user: { display_name: trimmed.slice(0, 80) || "camelRun agent", always_online: true },
      app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false },
    },
    oauth_config: { scopes: { bot: [...SLACK_BOT_SCOPES] } },
    settings: {
      event_subscriptions: { request_url: inboundUrl, bot_events: [...SLACK_BOT_EVENTS] },
      interactivity: { is_enabled: true, request_url: inboundUrl },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };
}

/** The "Create app from manifest" link, with the channel's inbound URL as both request URLs. */
export function slackManifestUrl(inboundUrl: string, appName: string): string {
  const manifest = slackManifest(inboundUrl, appName);
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`;
}

function base(ctx: Ctx): string {
  return (ctx.apiBase ?? API).replace(/\/+$/, "");
}

async function callWithHeaders(
  ctx: Ctx,
  method: string,
  body: Record<string, unknown> | URLSearchParams = {},
  signal?: AbortSignal,
): Promise<{ data: any; headers: Headers }> {
  const form = body instanceof URLSearchParams;
  let response: Response;
  try {
    response = await ctx.fetch(`${base(ctx)}/${method}`, {
      method: "POST",
      headers: {
        "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8",
        Authorization: `Bearer ${ctx.secret("botToken")}`,
      },
      body: form ? body : JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if ((error as Error)?.name === "EgressBlockedError") throw new SendError((error as Error).message, { permanent: true });
    throw new SendError(`Slack ${method} failed: ${(error as Error)?.name ?? "network error"}`, { permanent: false, uncertain: true });
  }
  const answer = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string; [key: string]: unknown };
  if (response.ok && answer.ok) return { data: answer, headers: response.headers };
  const error = answer.error ?? (response.status === 429 ? "ratelimited" : `HTTP ${response.status}`);
  if (REVOKED.has(error)) throw new CredentialRevokedError(`Slack ${method}: ${error}`);
  const retryAfter = Number(response.headers.get("retry-after"));
  throw new SendError(`Slack ${method} failed: ${error}`, {
    permanent: response.status < 500 && response.status !== 429 && !TRANSIENT.has(error),
    ...(retryAfter > 0 ? { retryAfterMs: retryAfter * 1000 } : {}),
    code: error,
  });
}

async function call(ctx: Ctx, method: string, body: Record<string, unknown> | URLSearchParams = {}, signal?: AbortSignal): Promise<any> {
  return (await callWithHeaders(ctx, method, body, signal)).data;
}

function where(to: Target): { channel: string; thread_ts?: string } {
  const thread = to.thread && to.thread !== "new" && TS.test(to.thread) ? to.thread : undefined;
  return { channel: to.conversation, ...(thread ? { thread_ts: thread } : {}) };
}

function blocksFor(part: OutboundPart): { text: string; blocks?: unknown[] } {
  if (part.type === "text") return { text: markdownToSlackMrkdwn(part.markdown) };
  if (part.type === "card") {
    const card = part.card;
    const blocks: unknown[] = [];
    const body = [card.title ? `*${card.title}*` : "", card.text ? markdownToSlackMrkdwn(card.text) : ""].filter(Boolean).join("\n");
    if (body) blocks.push({ type: "section", text: { type: "mrkdwn", text: body.slice(0, 3000) } });
    if (card.fields?.length) {
      blocks.push({ type: "section", fields: card.fields.slice(0, 10).map(([k, v]) => ({ type: "mrkdwn", text: `*${k}*\n${v}`.slice(0, 2000) })) });
    }
    if (card.imageUrl) blocks.push({ type: "image", image_url: card.imageUrl, alt_text: card.title ?? "image" });
    // A link button opens its URL; Slack still posts a block_actions for it, without a value, which parse ignores.
    const link = card.link && card.link.url.length <= 3000
      ? [{ type: "button", action_id: "camelrun_link", text: { type: "plain_text", text: card.link.label.slice(0, 75) }, url: card.link.url }]
      : [];
    if (card.actions?.length || link.length) {
      blocks.push({
        type: "actions",
        elements: [...link, ...(card.actions ?? []).slice(0, 25 - link.length).map((action, index) => ({
          type: "button",
          action_id: `camelrun_${index}`,
          text: { type: "plain_text", text: action.label.slice(0, 75) },
          value: action.value.slice(0, 2000),
          ...(action.style ? { style: action.style } : {}),
        }))],
      });
    }
    // The fallback text (notifications, previews) never carries a link the button already shows.
    return { text: markdownToSlackMrkdwn(cardToMarkdown({ ...card, actions: [], ...(link.length ? { link: undefined } : {}) })), blocks };
  }
  return { text: part.caption ?? part.file.name };
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message))));
}

function senderOf(user: string, team: string | undefined) {
  return { id: user, isBot: false, verified: true, ...(team ? { workspace: team } : {}) };
}

function parseEventCallback(payload: any, account: Record<string, string>): InboundEvent | null {
  const event = payload?.event;
  if (!event || typeof event.type !== "string") return null;
  if (event.type === "app_uninstalled" || event.type === "tokens_revoked") {
    return {
      id: `slack:${payload.event_id ?? event.type}`, kind: "uninstall",
      conversation: { id: "-", type: "channel" }, sender: { id: "slack", isBot: true, verified: true },
      mentionsBot: false, text: "", files: [], at: Date.now(),
    };
  }
  if (typeof event.channel !== "string" || typeof event.user !== "string" || typeof event.ts !== "string") return null;
  // Bots (this one included) and edits, deletions and joins are not messages to answer.
  // Slackbot (reminders) and app or workflow posts that carry a bot_profile count as bots too.
  if (event.bot_id || event.bot_profile || event.user === "USLACKBOT" || (account.id && event.user === account.id)) return null;
  if (event.subtype && event.subtype !== "file_share" && event.subtype !== "thread_broadcast") return null;
  const isDm = event.channel_type === "im";
  const isMention = event.type === "app_mention" || (account.id ? String(event.text ?? "").includes(`<@${account.id}>`) : false);
  if (event.type !== "app_mention" && event.type !== "message") return null;
  const inThread = typeof event.thread_ts === "string" && event.thread_ts !== event.ts;
  // Every channel message the bot sees comes through, mentionsBot false unless it is a mention: the channel's trigger
  // mode (core) decides whether it starts a turn, is context, or is dropped. Slack only delivers message.channels
  // and message.groups for conversations the bot is a member of.
  // Only the bot's own mention goes: "<@UALICE> can you deploy?" must still say it was meant for Alice.
  const ownMention = account.id ? new RegExp(`<@${account.id.replace(/[^A-Z0-9]/gi, "")}(?:\\|[^>]*)?>`, "g") : null;
  const rawText = String(event.text ?? "");
  const text = (ownMention ? rawText.replace(ownMention, "") : rawText).replace(/\s+/g, " ").trim();
  const files = (Array.isArray(event.files) ? event.files : [])
    .filter((file: any) => file && typeof (file.url_private_download ?? file.url_private) === "string")
    .map((file: any) => ({
      ref: String(file.url_private_download ?? file.url_private),
      name: typeof file.name === "string" ? file.name : "file",
      ...(typeof file.size === "number" ? { size: file.size } : {}),
      ...(typeof file.mimetype === "string" ? { contentType: file.mimetype } : {}),
    }));
  if (!text && !files.length) return null;
  const team = typeof event.team === "string" ? event.team : typeof payload.team_id === "string" ? payload.team_id : undefined;
  return {
    // Not the event id: a mention in a thread arrives as both app_mention and message, and must count once.
    id: `slack:${event.channel}:${event.ts}`,
    kind: "message",
    conversation: { id: event.channel, type: isDm ? "dm" : "channel" },
    ...(isDm && !inThread ? {} : { thread: { id: inThread ? event.thread_ts : event.ts, isNew: !inThread } }),
    sender: senderOf(event.user, team),
    mentionsBot: isDm || isMention,
    runTitle: runTitle(event.text, "slack"),
    text,
    files,
    messageRef: `${event.channel}:${event.ts}`,
    at: Math.round(Number(event.ts) * 1000) || Date.now(),
  };
}

function parseBlockActions(payload: any): InboundEvent | null {
  const action = Array.isArray(payload?.actions) ? payload.actions[0] : undefined;
  const channel = payload?.channel?.id ?? payload?.container?.channel_id;
  const messageTs = payload?.message?.ts ?? payload?.container?.message_ts;
  if (!action || typeof action.value !== "string" || typeof channel !== "string" || typeof payload?.user?.id !== "string") return null;
  const thread = payload?.message?.thread_ts ?? payload?.container?.thread_ts;
  // The press's response_url, with which ackAction replaces a private card (an ephemeral message can't be edited).
  const responseUrl = typeof payload?.response_url === "string" ? payload.response_url : undefined;
  return {
    id: `slack:action:${payload.trigger_id ?? `${channel}:${messageTs}:${action.action_ts}`}`,
    kind: "action",
    conversation: { id: channel, type: payload?.channel?.name === "directmessage" ? "dm" : "channel" },
    ...(typeof thread === "string" ? { thread: { id: thread, isNew: false } } : {}),
    sender: senderOf(payload.user.id, payload?.user?.team_id ?? payload?.team?.id),
    mentionsBot: true,
    text: "",
    files: [],
    action: { id: String(action.action_id ?? ""), value: action.value, messageRef: `${channel}:${messageTs}` },
    at: Date.now(),
    ...(responseUrl ? { meta: { responseUrl } } : {}),
  };
}

export const slackAdapter: ChannelAdapter = {
  manifest: SLACK_MANIFEST,

  async connect(ctx) {
    let me: any;
    let headers: Headers;
    try {
      ({ data: me, headers } = await callWithHeaders(ctx, "auth.test"));
    } catch (error) {
      throw new SendError(`Slack rejected the bot token (${(error as Error).message})`, { permanent: true, code: "invalid_credentials" });
    }
    if (typeof me.user_id !== "string") {
      throw new SendError("Slack auth.test did not name the bot user; use a bot token (xoxb-…)", { permanent: true, code: "invalid_credentials" });
    }
    const granted = parseSlackScopes(headers.get("x-oauth-scopes"));
    const missing = missingSlackScopes(granted);
    // The event URL is the app's own setting (from the manifest link): there is nothing to register.
    return {
      account: {
        id: me.user_id,
        ...(typeof me.user === "string" ? { username: me.user } : {}),
        ...(typeof me.team_id === "string" ? { teamId: me.team_id, workspace: me.team_id } : {}),
        ...(typeof me.team === "string" ? { team: me.team } : {}),
        ...(typeof me.bot_id === "string" ? { botId: me.bot_id } : {}),
        ...(granted !== undefined && missing.length === 0
          ? { manifestVersion: String(SLACK_MANIFEST_VERSION) }
          : ctx.account.manifestVersion ? { manifestVersion: ctx.account.manifestVersion } : {}),
        ...(granted !== undefined ? { grantedScopes: granted.join(",") } : {}),
        ...(granted !== undefined && missing.length > 0 ? { missingScopes: missing.join(",") } : {}),
      },
    };
  },

  async disconnect() {
    // The app belongs to the user; deleting the channel makes its request URL answer 404.
  },

  async lookupName(ctx, what, signal) {
    if ("user" in what) {
      const { user } = await call(ctx, "users.info", new URLSearchParams(what), signal);
      for (const name of [user?.profile?.display_name, user?.profile?.real_name, user?.real_name]) {
        if (typeof name === "string" && name.trim()) return name.trim();
      }
      return null;
    }
    const { channel } = await call(ctx, "conversations.info", new URLSearchParams({ channel: what.conversation }), signal);
    if (channel?.is_im || channel?.is_mpim) return null;
    return typeof channel?.name === "string" ? channel.name.trim() || null : null;
  },

  async verify(_ctx, req, signingSecret) {
    const timestamp = req.headers["x-slack-request-timestamp"] ?? "";
    if (!/^\d{1,12}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > MAX_SKEW_S) return false;
    const signature = req.headers["x-slack-signature"] ?? "";
    if (!signature.startsWith("v0=") || !signingSecret) return false;
    const expected = `v0=${await hmacHex(signingSecret, `v0:${timestamp}:${req.body}`)}`;
    return constantTimeEqual(signature, expected);
  },

  async parse(ctx, req) {
    const type = (req.headers["content-type"] ?? "").toLowerCase();
    let payload: any;
    try {
      if (type.includes("application/x-www-form-urlencoded")) {
        const form = new URLSearchParams(req.body);
        payload = JSON.parse(form.get("payload") ?? "{}");
      } else {
        payload = JSON.parse(req.body);
      }
    } catch {
      return { events: [], respond: { status: 400, body: "invalid payload" } };
    }
    if (payload?.type === "url_verification" && typeof payload.challenge === "string") {
      return { events: [], respond: { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ challenge: payload.challenge }) } };
    }
    if (payload?.type === "block_actions") {
      const event = parseBlockActions(payload);
      return { events: event ? [event] : [] };
    }
    if (payload?.type === "event_callback") {
      const event = parseEventCallback(payload, ctx.account);
      return { events: event ? [event] : [] };
    }
    return { events: [] };
  },

  async fetchFile(ctx, ref) {
    // The bot token goes with the download: only ever to Slack's file host.
    const url = new URL(ref);
    const allowedHost = ctx.apiBase ? new URL(ctx.apiBase).host : FILE_HOST;
    if (url.host !== FILE_HOST && url.host !== allowedHost) throw new Error("Not a Slack file URL");
    const response = await ctx.fetch(ref, { headers: { Authorization: `Bearer ${ctx.secret("botToken")}` } });
    // Without files:read Slack answers with its sign-in page instead of the file.
    if ((response.headers.get("content-type") ?? "").startsWith("text/html")) {
      throw new Error("Slack answered with a sign-in page: does the app have files:read?");
    }
    return response;
  },

  async send(ctx, to, part) {
    if (part.type === "file") {
      const file = part.file;
      if (file.data.byteLength > MAX_FILE_BYTES) throw new SendError("File is over the 100 MB limit", { permanent: true, code: "file_too_large" });
      const { upload_url, file_id } = await call(ctx, "files.getUploadURLExternal", new URLSearchParams({ filename: file.name, length: String(file.data.byteLength) }));
      if (typeof upload_url !== "string") throw new SendError("Slack gave no upload URL", { permanent: false });
      let uploaded: Response;
      try {
        uploaded = await ctx.fetch(upload_url, { method: "POST", body: file.data });
      } catch (error) {
        throw new SendError(`Slack file upload failed: ${(error as Error)?.name ?? "network error"}`, { permanent: false });
      }
      try {
        // The status first; an error body is read small and briefly for Slack's reason, then released.
        await throwIfNotOk(uploaded, { label: "Slack file upload" });
      } catch (error) {
        const reason = error instanceof FetchError && error.diagnostic ? `: ${error.diagnostic.slice(0, 200)}` : "";
        throw new SendError(`Slack file upload failed: HTTP ${uploaded.status}${reason}`, { permanent: false });
      }
      uploaded.body?.cancel().catch(() => {});
      const { channel, thread_ts } = where(to);
      await call(ctx, "files.completeUploadExternal", {
        files: [{ id: file_id, title: file.name }], channel_id: channel,
        ...(thread_ts ? { thread_ts } : {}), ...(part.caption ? { initial_comment: part.caption } : {}),
      });
      return { ref: `${channel}:file:${file_id}` };
    }
    const place = where(to);
    const sent = await call(ctx, "chat.postMessage", { ...place, ...blocksFor(part), unfurl_links: false, unfurl_media: false });
    return { ref: `${sent.channel ?? to.conversation}:${sent.ts}`, ...(!place.thread_ts && typeof sent.ts === "string" ? { thread: sent.ts } : {}) };
  },

  async sendPrivate(ctx, to, userId, part) {
    if (part.type === "file") throw new SendError("Slack can't send a file privately", { permanent: true });
    const content = blocksFor(part);
    try {
      const sent = await call(ctx, "chat.postEphemeral", { ...where(to), user: userId, ...content });
      return { ref: `${to.conversation}:${sent.message_ts ?? ""}` };
    } catch (error) {
      if (!NOT_REACHABLE_IN_PLACE.has((error as SendError).code ?? "")) throw error;
    }
    // Not reachable in the conversation: their DM with the bot (im:write).
    const { channel } = await call(ctx, "conversations.open", { users: userId });
    const dm = typeof channel?.id === "string" ? channel.id : null;
    if (!dm) throw new SendError("Slack conversations.open gave no channel", { permanent: true });
    const sent = await call(ctx, "chat.postMessage", { channel: dm, ...content, unfurl_links: false, unfurl_media: false });
    return { ref: `${dm}:${sent.ts}` };
  },

  async ackAction(ctx, event, text, options) {
    // Slack shows nothing for a plain acknowledgement; `tell` is a message only the person who pressed sees, there.
    if (options?.tell && text) {
      const at: Target = { conversation: event.conversation.id, ...(event.thread ? { thread: event.thread.id } : {}) };
      await call(ctx, "chat.postEphemeral", { ...where(at), user: event.sender.id, text });
      return;
    }
    // `replace` is for a private card, which chat.update can't reach: with the press's response_url. Elsewhere the
    // core edits the message itself.
    const responseUrl = event.meta?.responseUrl;
    if (!options?.replace || !responseUrl || !text) return;
    let url: URL;
    try {
      url = new URL(responseUrl);
    } catch {
      return;
    }
    const testHost = ctx.apiBase ? new URL(ctx.apiBase).host : null;
    if (url.username || url.password) return;
    if (!(url.host === HOOKS_HOST && url.protocol === "https:") && url.host !== testHost) return;
    const response = await ctx.fetch(url.href, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ replace_original: true, text }),
    });
    response.body?.cancel().catch(() => {});
  },

  async edit(ctx, to, ref, part) {
    const ts = ref.slice(ref.indexOf(":") + 1);
    const update = blocksFor(part);
    // Without blocks, chat.update keeps the old ones (a card's buttons); an empty array removes them.
    await call(ctx, "chat.update", { channel: to.conversation, ts, text: update.text, blocks: update.blocks ?? [] });
  },

  async delete(ctx, to, ref) {
    try {
      await call(ctx, "chat.delete", { channel: to.conversation, ts: ref.slice(ref.indexOf(":") + 1) });
    } catch (error) {
      // Already gone (a retried delete, or someone removed it): the state we wanted.
      if ((error as SendError).code === "message_not_found") return;
      throw error;
    }
  },

  async typing(ctx, to, status) {
    const { channel, thread_ts } = where(to);
    // A status lives on a thread; a top-level DM has none to show it on.
    if (!thread_ts) return;
    // An empty status clears it (Slack also clears it when the app replies).
    await call(ctx, "assistant.threads.setStatus", { channel_id: channel, thread_ts, status: status ?? "is thinking…" });
  },

  async react(ctx, to, messageRef, emoji, on) {
    const ts = messageRef.slice(messageRef.indexOf(":") + 1);
    if (!TS.test(ts)) return;
    try {
      await call(ctx, on ? "reactions.add" : "reactions.remove", { channel: to.conversation, timestamp: ts, name: emoji });
    } catch (error) {
      // Already there, or already gone: the state we wanted.
      if ((error as SendError).code === "already_reacted" || (error as SendError).code === "no_reaction") return;
      throw error;
    }
  },

  stream: {
    appendOnly: true,
    async start(ctx, to, firstMarkdown) {
      const { channel, thread_ts } = where(to);
      // chat.startStream needs a thread to stream into.
      if (!thread_ts) return null;
      const started = await call(ctx, "chat.startStream", {
        channel, thread_ts, markdown_text: firstMarkdown,
        ...(to.meta?.senderId ? { recipient_user_id: to.meta.senderId } : {}),
        ...(to.meta?.workspace ? { recipient_team_id: to.meta.workspace } : {}),
      });
      return { ref: `${channel}:${started.ts}` };
    },
    async append(ctx, to, ref, update) {
      if (!update.delta) return;
      await call(ctx, "chat.appendStream", { channel: to.conversation, ts: ref.slice(ref.indexOf(":") + 1), markdown_text: update.delta });
    },
    async end(ctx, to, ref, update) {
      await call(ctx, "chat.stopStream", {
        channel: to.conversation, ts: ref.slice(ref.indexOf(":") + 1), ...(update.delta ? { markdown_text: update.delta } : {}),
      });
      return { ref, sendFinal: false };
    },
  },

  pairLink() {
    return null;
  },

  installLink(webhookUrl, channelName) {
    return slackManifestUrl(webhookUrl, channelName);
  },

  setupStatus({ webhookUrl, channelName, account, status }) {
    const manifestJson = JSON.stringify(slackManifest(webhookUrl, channelName), null, 2);
    const granted = account.grantedScopes !== undefined ? parseSlackScopes(account.grantedScopes) : undefined;
    const missingScopes = missingSlackScopes(granted);
    const parsedVersion = account.manifestVersion !== undefined ? Number(account.manifestVersion) : Number.NaN;
    const installedManifestVersion = Number.isInteger(parsedVersion) && parsedVersion > 0 ? parsedVersion : undefined;
    return {
      manifestVersion: SLACK_MANIFEST_VERSION,
      ...(installedManifestVersion !== undefined ? { installedManifestVersion } : {}),
      requiredScopes: [...SLACK_BOT_SCOPES],
      ...(granted !== undefined ? { grantedScopes: granted } : {}),
      missingScopes,
      ...(status === "active" && granted === undefined ? { permissionsUnknown: true } : {}),
      manifestJson,
    };
  },
};

export const slackInternals = { parseEventCallback, parseBlockActions, hmacHex };
