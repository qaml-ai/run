import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import {
  AlertTriangle, ArrowUpRight, Check, ExternalLink, Eye, EyeOff, Globe, Link2, Mail, Send, Slack, type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CopyButton } from "@/components/common";
import {
  canonicalApiOrigin, isLegacyChannel, type Channel, type ChannelAccessMode, type ChannelAdapter, type ChannelLimits,
  type ChannelScope,
} from "@/lib/api";
import { type StatusDisplay } from "@/lib/status";
import { cn } from "@/lib/utils";

/**
 * Integrations › Channels: where messages come in. Telegram, Slack (your own app, made from a manifest), email (an
 * address of its own) and HTTP (your app posts) run on the channel core; older Slack-webhook, email-webhook and plain
 * HTTP rows still list, open, test and delete. API: /v2/channels (docs/guides/channels.md).
 *
 * A channel's sheet reads top to bottom: its state (the list's word, beside its name) with at most one alert and that
 * state's one action; where people reach it; a test; its activity; then details and limits, folded.
 */

export type Kind = ChannelAdapter;

export const KINDS: Record<Kind, { label: string; icon: LucideIcon; card: string; placeholders: string[] }> = {
  telegram: { label: "Telegram", icon: Send, card: "A bot people message on Telegram.", placeholders: ["help-bot", "support-bot", "team-bot"] },
  slack: { label: "Slack", icon: Slack, card: "Answers @mentions and DMs, through a Slack app you make.", placeholders: ["support-slack", "help-slack", "team-help"] },
  email: { label: "Email", icon: Mail, card: "An address of its own that answers emails.", placeholders: ["support-email", "help-inbox", "inbox"] },
  http: { label: "HTTP", icon: Globe, card: "Your app posts messages and gets the reply back.", placeholders: ["in-app-help", "app-help", "web-help"] },
};
export const KIND_ORDER: Kind[] = ["telegram", "slack", "email", "http"];

/** The older JSON-posting kinds: stored as slack, email or http rows with no adapter. */
const LEGACY_LABEL: Record<string, string> = { slack: "Slack webhook", email: "Email webhook", http: "HTTP" };

export const channelPath = (id: string) => `/v2/channels/${encodeURIComponent(id)}`;
export const definitionPath = (slug: string, preview = false) =>
  preview ? `agents/${encodeURIComponent(slug)}` : `definitions?edit=${encodeURIComponent(slug)}`;

export const kindOf = (channel: Channel) => channel.adapter ?? channel.kind;

export function kindLabel(channel: Channel) {
  if (isLegacyChannel(channel)) return LEGACY_LABEL[channel.kind] ?? channel.kind;
  return KINDS[channel.adapter!]?.label ?? channel.kind;
}

/** The platform a channel lives on, for sentences: Telegram or Slack. Email and HTTP have none to name. */
export const platformOf = (channel: Channel) =>
  channel.adapter === "telegram" ? "Telegram" : kindOf(channel) === "slack" ? "Slack" : undefined;

/** "bot", "app" or "address": what people write to, in sentences. */
export const thingOf = (kind: string) => (kind === "email" ? "address" : kind === "slack" ? "app" : "bot");

export const NONE = "__default__";
export const AGENT = "agent:";
export const DAY_MS = 86_400_000;

export function KindIcon({ kind, className }: { kind: string; className?: string }) {
  const Icon = KINDS[kind as Kind]?.icon ?? Globe;
  return <Icon className={cn("text-muted-foreground size-4 shrink-0", className)} aria-hidden="true" />;
}

/**
 * Where messages go. The API gives each channel its `webhookUrl`, on the deployment's public origin. An older Slack
 * webhook row uses the address that answers at once (`/channels/webhook/:id`, 202), since Slack waits at most 3 seconds
 * and sends the event again after that.
 */
export function inboundUrl(channel: Channel) {
  const url = channel.webhookUrl || `${canonicalApiOrigin()}${channelPath(channel.id)}/inbound`;
  if (!(isLegacyChannel(channel) && channel.kind === "slack")) return url;
  let origin = canonicalApiOrigin();
  try {
    origin = new URL(url).origin;
  } catch {
    // Keep the console's own origin.
  }
  return `${origin}/channels/webhook/${encodeURIComponent(channel.id)}`;
}

export const emailAddress = (channel: Channel) =>
  channel.address ?? (typeof channel.settings?.address === "string" ? channel.settings.address : undefined) ?? channel.account?.address;

/** The bot's @username on Telegram, or the workspace on Slack: who people talk to. */
export function accountLine(channel: Channel): string | undefined {
  const account = channel.account ?? {};
  if (channel.adapter === "telegram" && account.username) return `@${account.username}`;
  if (channel.adapter === "slack") return account.team ?? undefined;
  if (channel.adapter === "email") return emailAddress(channel);
  return undefined;
}

/** The link to a Telegram bot, or undefined before Telegram has told us its username. */
export const botLink = (channel: Channel) => (channel.adapter === "telegram" && channel.account?.username ? `https://t.me/${channel.account.username}` : undefined);

/** 48 hex characters. No `whsec_` prefix: the API would read such a secret as base64, and signing code would not. */
export function randomSecret() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export const splitEntries = (text: string) => text.split(/[\s,]+/).map(entry => entry.trim()).filter(Boolean);

/** A channel name someone already uses (names are only for telling channels apart, so case doesn't count). */
export const takenName = (name: string, channels: Channel[] | undefined, except?: string) =>
  channels?.find(channel => channel.id !== except && channel.name.trim().toLowerCase() === name.trim().toLowerCase());

/** The first of a kind's example names that no channel has, shown as "e.g. help-bot". */
export function examplePlaceholder(kind: Kind, channels: Channel[] | undefined) {
  const free = KINDS[kind].placeholders.find(name => !takenName(name, channels));
  return `e.g. ${free ?? `${KINDS[kind].placeholders[0]}-2`}`;
}

// ---- what a channel is doing

/** Telegram, Slack and email channels pair: the first person to send the pairing code becomes the owner. */
export const pairs = (channel: Channel) => !isLegacyChannel(channel) && channel.adapter !== "http" && channel.access?.mode !== "anyone";

/** Access that answers no one until an owner pairs: "only me", and email's "my domain" (the owner's domain). */
export const ownerNeeded = (channel: Channel) =>
  pairs(channel) && (channel.access?.mode === "owner" || (channel.adapter === "email" && channel.access?.mode === "workspace"));

/**
 * Pairing that's optional: on an allowlist the listed people get in without it, and pairing lets you in too. Slack's
 * workspace mode lets everyone in the workspace in, so nobody pairs.
 */
export const pairingOptional = (channel: Channel) => pairs(channel) && channel.access?.mode === "allowlist";

/** Active, but nobody it would answer yet: it needs an owner and none has paired. */
export function needsPairing(channel: Channel, paired = !!channel.access?.owner) {
  return ownerNeeded(channel) && channel.status === "active" && !paired;
}

/** An older Slack webhook row with no incoming webhook has nowhere to post its replies. */
export const cantReply = (channel: Channel) => isLegacyChannel(channel) && channel.kind === "slack" && !channel.outboundUrl;

/** Off by the owner's choice, or by the platform (the app was uninstalled, the token revoked). */
export const disconnected = (channel: Channel) =>
  channel.status === "disabled" && !!channel.statusReason && channel.statusReason !== "disabled_by_owner";

/**
 * Turning off works where the API refuses messages to an off channel: Telegram, Slack and email. An HTTP channel takes
 * requests whatever its status, so it isn't offered there.
 */
export const switchable = (channel: Channel) =>
  !isLegacyChannel(channel) && channel.adapter !== "http" && (channel.status === "active" || channel.status === "disabled") && !disconnected(channel);

/** The list's status, and the sheet's: muted words when all is well or it was turned off, a badge when it needs you. */
export function channelStatus(channel: Channel, paired?: boolean): StatusDisplay {
  if (cantReply(channel)) return { tone: "attention", label: "Can't reply" };
  if (isLegacyChannel(channel)) return { tone: null, label: "Ready" };
  if (channel.status === "pending_credentials") return { tone: "attention", label: "Needs setup" };
  if (disconnected(channel)) return { tone: "attention", label: "Disconnected" };
  if (channel.status === "disabled") return { tone: null, label: "Off" };
  if (needsPairing(channel, paired)) return { tone: "attention", label: "Not paired" };
  return { tone: null, label: "Ready" };
}

/** The list puts what needs you first: setup, then a platform that let go, then replies with nowhere to go, then pairing. */
const ATTENTION: Record<string, number> = { "Needs setup": 0, Disconnected: 1, "Can't reply": 2, "Not paired": 3 };
export const attentionRank = (channel: Channel) => ATTENTION[channelStatus(channel).label] ?? 4;

/**
 * What forwarding mail to an email channel does, for its access: forwarded mail keeps its original sender, so the
 * channel answers it only when Who can use it lets that sender in.
 */
export function emailReachHelp(channel: Channel, domain?: string) {
  const forwarding = "Email it, or forward your own address to it. Gmail and Google Workspace forwarding can't be confirmed yet. Forwarded mail keeps its original sender, and replies go to them from this address";
  switch (channel.access?.mode) {
    case "anyone": return `${forwarding}: the agent answers your customers.`;
    case "allowlist": return `${forwarding}, but only senders on the allowlist get an answer. To answer your customers, set Who can use it to Anyone under Edit.`;
    case "workspace": return `${forwarding}, but only senders at ${domain ?? "your domain"} get an answer. To answer your customers, set Who can use it to Anyone under Edit.`;
    default: return `${forwarding}, but only your own address gets an answer. To answer your customers, set Who can use it to Anyone under Edit.`;
  }
}

/** Who reaches a Slack channel, and how, for its access. */
export function slackReachLine(channel: Channel, team: string) {
  switch (channel.access?.mode) {
    case "owner": return `Only you, once you've paired: @mention the app in a channel it's in, or message it directly.`;
    case "allowlist": return "You and the people on the list @mention the app in a channel it's in, or message it directly.";
    case "anyone": return "Anyone who can reach the app, in a channel it's in or directly, including people from other workspaces in shared channels.";
    default: return `In ${team}, people @mention the app in a channel it's in, or message it directly.`;
  }
}

/** "Copy link" in a channel's menus: its page here, `integrations/channels?channel=<id>`, to send a teammate. */
export function copyLinkItem(channel: Channel) {
  const href = `${location.origin}/console/integrations/channels?channel=${encodeURIComponent(channel.id)}`;
  return { label: "Copy link", description: "To this channel, here in the console.", icon: <Link2 />, onSelect: () => void navigator.clipboard?.writeText(href) };
}

/**
 * What being off means for the people who write to it, said with "until you turn it on" (the menus' Turn off swaps
 * that for "while it's off"). A channel anyone can use names the customers it leaves without an answer.
 */
export function offSentence(channel: Channel) {
  const anyone = channel.access?.mode === "anyone";
  if (channel.adapter === "email") return anyone ? "Mail to it bounces until you turn it on, your customers' included." : "Mail to it bounces until you turn it on.";
  if (anyone && (channel.adapter === "telegram" || channel.adapter === "slack")) return "Anyone who writes to it, customers included, gets no answer until you turn it on.";
  return "Messages to it get no answer until you turn it on.";
}

// ---- who can write, and which agent answers

const ACCESS_LABEL: Record<ChannelAccessMode, string> = { owner: "Only me", allowlist: "Allowlist", workspace: "Workspace", anyone: "Anyone" };

export const accessLabel = (kind: string, mode: ChannelAccessMode) =>
  mode === "workspace" && kind === "email" ? "My domain" : ACCESS_LABEL[mode];

/** The domain "My domain" lets in: the one of the address that paired. */
export const ownerDomain = (owner: string | null | undefined) => (owner?.includes("@") ? owner.slice(owner.lastIndexOf("@") + 1) : undefined);

/** Who each choice lets in. `created` is false on a channel that exists (Edit), where pairing may already be done. */
export function accessHelp(kind: Kind, mode: ChannelAccessMode, options: { created: boolean; domain?: string; team?: string }): string {
  switch (mode) {
    case "owner":
      if (!options.created) return kind === "email" ? "Only the address that paired with it." : `Only the ${kind === "slack" ? "Slack" : "Telegram"} account that paired with it.`;
      return kind === "email" ? "Only your own address. You pair from it after you add the channel." : `Only you. You pair with the ${thingOf(kind)} after you add it.`;
    case "allowlist":
      if (kind === "email" && options.created) {
        return "Any sender can reach an address, so email starts on Allowlist: you, and the addresses or @domains you list. Forwarded customer mail is answered only when its sender is on the list.";
      }
      return kind === "email"
        ? "You, and the addresses or @domains you list. Forwarded customer mail is answered only when its sender is on the list."
        : kind === "slack" ? "You, and the people you list by Slack member ID." : "You, and the people you list by @username or user ID.";
    case "workspace":
      if (kind === "email") {
        return `${options.domain ? `Everyone with an address at ${options.domain}` : "Everyone at the domain of the address you pair from"}, writing from their own mailbox. Forwarded customer mail isn't answered.`;
      }
      return `Everyone in ${options.team ?? "the Slack workspace the app is installed in"}. Nobody needs to pair.`;
    case "anyone":
      return `Anyone who finds the ${thingOf(kind)}. Every message spends your credit; the limits still apply.`;
  }
}

export const ALLOW_HELP: Record<Kind, ReactNode> = {
  telegram: "Separate them with commas or new lines. Don't know someone's username? Ask them to message the bot. They'll show up in Activity, where you can allow them.",
  slack: "Separate them with commas or new lines. A member ID is in each person's Slack profile, under ⋮ › Copy member ID.",
  email: "Separate them with commas or new lines. @example.com lets in everyone at that domain.",
  http: "",
};

export const ALLOW_PLACEHOLDER: Record<Kind, string> = {
  telegram: "@alice, 123456789",
  slack: "U0123ABCD, U0456EFGH",
  email: "me@example.com, @example.com",
  http: "",
};

export interface AccessState {
  mode: ChannelAccessMode;
  allow: string;
  confirmed: boolean;
}

/**
 * The access a create or save sends. `clearAllow`: leaving an allowlist empties it, because the API keeps a list across
 * modes and Only me still lets everyone on it in.
 */
export function accessBody(state: AccessState, clearAllow = false) {
  if (state.mode === "anyone") return { mode: "anyone" as const, confirm: true, ...(clearAllow ? { allow: [] } : {}) };
  if (state.mode === "allowlist") return { mode: "allowlist" as const, allow: splitEntries(state.allow) };
  return { mode: state.mode, ...(clearAllow ? { allow: [] } : {}) };
}

/** People an old list still lets into an Only me channel (Only me admits the owner and anyone on `allow`). */
export const extraAllowed = (channel: Channel) => (channel.access?.mode === "owner" ? channel.access.allow : []);

/** Who can use it, in the list's and Details' words: true about a list Only me still lets in. */
export function accessSummary(channel: Channel) {
  const mode = channel.access!.mode;
  const extra = extraAllowed(channel).length;
  if (extra) return `Only me and ${extra} listed`;
  return accessLabel(kindOf(channel), mode);
}

/** What stops the access settings from being sent, or undefined when they can be. */
export function accessProblem(state: AccessState): string | undefined {
  if (state.mode === "anyone" && !state.confirmed) return "Confirm that anyone can use it.";
  if (state.mode === "allowlist" && splitEntries(state.allow).length === 0) return "Add at least one person to the allowlist.";
  return undefined;
}

const SCOPE_LABEL: Record<ChannelScope, string> = {
  thread: "One agent per thread",
  chat: "One agent per chat",
  user: "One agent per person",
  shared: "One agent for everyone",
  key: "Your own rule",
};

/** Telegram has no threads: a direct message is one chat, and a group's topics are what split it. */
const TELEGRAM_SCOPE_LABEL: Partial<Record<ChannelScope, string>> = {
  thread: "One agent per chat or topic",
  chat: "One agent per chat, across topics",
};

const PREVIEW_SCOPE_LABEL: Record<ChannelScope, string> = {
  thread: "One session per thread",
  chat: "One session per chat",
  user: "One session per person",
  shared: "One session for everyone",
  key: "Your own rule",
};

const PREVIEW_TELEGRAM_SCOPE_LABEL: Partial<Record<ChannelScope, string>> = {
  thread: "One session per chat or topic",
  chat: "One session per chat, across topics",
};

/** A scope's name. Pass the channel's kind: Telegram names its own. */
export function scopeLabel(scope: ChannelScope, kind?: string, preview = false) {
  const labels = preview ? PREVIEW_SCOPE_LABEL : SCOPE_LABEL;
  const telegram = preview ? PREVIEW_TELEGRAM_SCOPE_LABEL : TELEGRAM_SCOPE_LABEL;
  return (kind === "telegram" ? telegram[scope] : undefined) ?? labels[scope] ?? scope;
}

/** What a scope means for whoever writes in, in one sentence, in the platform's own words. */
export function scopeLine(kind: string, scope: ChannelScope, preview = false) {
  const noun = preview ? "session" : "agent";
  const one = preview ? "a session" : "an agent";
  switch (scope) {
    case "thread":
      if (kind === "telegram") return `Each chat gets its own ${noun}, and so does each topic in a group with topics, so it remembers that conversation.`;
      if (kind === "slack") return `Each thread gets its own ${noun}: an @mention starts a thread, and the ${noun} remembers it.`;
      if (kind === "email") return `Each email thread gets its own ${noun}, which remembers it.`;
      return `Messages with the same threadId share ${one}, which remembers the conversation.`;
    case "chat":
      if (kind === "telegram") return `Each chat gets one ${noun}, which remembers everything said there, in every topic.`;
      return kind === "slack"
        ? `Each Slack channel or direct message gets one ${noun}, which remembers everything said there.`
        : `Each chat gets one ${noun}, which remembers everything said there.`;
    case "user":
      return kind === "http"
        ? `Each endUser gets ${one} of their own, which remembers them.`
        : `Each person gets ${one} of their own, which remembers them across chats.`;
    case "shared":
      return preview
        ? "Everyone shares one session, which answers in the right place and remembers every conversation."
        : "One agent answers everyone, in the right place, and remembers every conversation.";
    case "key":
      return `Your key template decides which ${noun} answers.`;
  }
}

const LIMIT_FIELDS: { key: keyof ChannelLimits; label: string; tip: string }[] = [
  {
    key: "perSenderPerMinute",
    label: "Messages per sender per minute",
    tip: "How many messages one person can send in a minute. Past it, they're told once to slow down, then ignored until it resets.",
  },
  {
    key: "perSenderPerDay",
    label: "Messages per sender per day",
    tip: "How many messages one person can send in a day. Past it, they're told once, then ignored until it resets.",
  },
  {
    key: "perChannelPerDay",
    label: "Messages per day in total",
    tip: "How many messages the channel takes in a day, from everyone together. Past it, the first sender over is told, and messages are turned away until it resets.",
  },
  {
    key: "proactivePerDay",
    label: "Messages it sends first, per day",
    tip: "Reminders and follow-ups the agent sends on its own, without being asked.",
  },
];

/** Proactive messages (`send_channel_message`) are for Telegram, Slack and email agents. */
export const limitFields = (kind: Kind) => (kind === "http" ? LIMIT_FIELDS.slice(0, 3) : LIMIT_FIELDS);

/** The API's defaults (v2/worker/src/channels/types.ts): email is stricter, since anyone can write to an address. */
export const DEFAULT_LIMITS: Record<Kind, ChannelLimits> = {
  telegram: { perSenderPerMinute: 10, perSenderPerDay: 200, perChannelPerDay: 1000, proactivePerDay: 100 },
  slack: { perSenderPerMinute: 10, perSenderPerDay: 200, perChannelPerDay: 1000, proactivePerDay: 100 },
  http: { perSenderPerMinute: 10, perSenderPerDay: 200, perChannelPerDay: 1000, proactivePerDay: 100 },
  email: { perSenderPerMinute: 3, perSenderPerDay: 50, perChannelPerDay: 500, proactivePerDay: 100 },
};

export type LimitInputs = Record<keyof ChannelLimits, string>;

export const limitInputs = (limits: Partial<ChannelLimits> | undefined): LimitInputs => {
  const out = {} as LimitInputs;
  for (const field of LIMIT_FIELDS) out[field.key] = String(limits?.[field.key] ?? "");
  return out;
};

export const badLimit = (value: string) => value.trim() !== "" && !/^[1-9]\d*$/.test(value.trim());

/** The limits that differ from `from`, as numbers: what a create or a save sends. */
export function changedLimits(kind: Kind, inputs: LimitInputs, from: Partial<ChannelLimits> | undefined): Partial<ChannelLimits> {
  const out: Partial<ChannelLimits> = {};
  for (const field of limitFields(kind)) {
    const value = Number(inputs[field.key]);
    if (inputs[field.key].trim() && value !== from?.[field.key]) out[field.key] = value;
  }
  return out;
}

/** The inputs as numbers, where they are numbers. */
export const numericLimits = (inputs: LimitInputs): Partial<ChannelLimits> =>
  Object.fromEntries(Object.entries(inputs).filter(([, value]) => /^[1-9]\d*$/.test(value.trim())).map(([key, value]) => [key, Number(value)]));

/** "10 a minute and 200 a day per sender · 1,000 a day in total": a channel's limits, in Details. */
export function limitsLine(limits: ChannelLimits) {
  const n = (value: number) => value.toLocaleString("en-US");
  return `${n(limits.perSenderPerMinute)} a minute and ${n(limits.perSenderPerDay)} a day per sender · ${n(limits.perChannelPerDay)} a day in total`;
}

export const CREDENTIAL_LABEL: Record<string, string> = { botToken: "Bot token", signingSecret: "Signing secret" };

// ---- pasted keys: a bot token, Slack's signing secret

export type CredentialField = "botToken" | "signingSecret";

/** What was wrong with pasted keys, for the field it's about; no field when the platform couldn't be asked. */
export interface CredentialRefusal {
  field?: CredentialField;
  message: string;
}

/** The API's own check on a Telegram bot token (v2/worker/src/channels/adapters/telegram.ts). */
const TELEGRAM_TOKEN = /^\d{1,20}:[A-Za-z0-9_-]{20,100}$/;
const TELEGRAM_TOKEN_SHAPE = "That doesn't look like a bot token from @BotFather. It's a number, a colon, then a long run of letters and digits.";
const SLACK_TOKEN_SHAPE = "That isn't a bot token. Bot tokens start with xoxb-.";
/** The API's own check on a Slack bot token (v2/worker/src/channels/adapters/slack.ts). */
const SLACK_TOKEN = /^xoxb-[A-Za-z0-9-]{10,250}$/;
const SLACK_TOKEN_CUT = "That bot token looks cut short, or has spaces or other characters in it. Copy it again from OAuth & Permissions.";

/**
 * What's wrong with a pasted bot token or signing secret, checked before it's sent; undefined when it looks right. An
 * empty value gets `missing` (each form asks in its own words), or nothing where the form then sends nothing.
 */
export function credentialProblem(kind: string, field: CredentialField, input: string, missing?: string): string | undefined {
  const value = input.trim();
  if (!value) return missing;
  if (kind === "telegram") return TELEGRAM_TOKEN.test(value) ? undefined : TELEGRAM_TOKEN_SHAPE;
  if (kind !== "slack") return undefined;
  if (field === "signingSecret") {
    return /^[a-f0-9]{16,128}$/.test(value) ? undefined : "That isn't a signing secret: it's a string of letters a–f and digits, under Basic Information › App Credentials.";
  }
  if (value.startsWith("xapp-")) return "That's an app-level token (xapp-). Paste the bot token: it starts with xoxb-, under OAuth & Permissions.";
  if (value.startsWith("xoxp-")) return "That's a user token (xoxp-). Paste the bot token: it starts with xoxb-.";
  if (value.startsWith("xoxe-")) return "That's a configuration/refresh token (xoxe-). Paste the bot token: it starts with xoxb-, under OAuth & Permissions.";
  if (!value.startsWith("xoxb-")) return SLACK_TOKEN_SHAPE;
  if (!SLACK_TOKEN.test(value)) return SLACK_TOKEN_CUT;
  return undefined;
}

/**
 * An API error about pasted keys, in plain words for the field it's about: the API's own check (400 "credentials.botToken
 * does not look like …") or the platform's refusal (422 "Slack rejected the bot token (…)"). Without a field when the
 * platform couldn't be asked (the form says so above its fields); undefined for an error that isn't about the keys.
 */
export function credentialRefusal(kind: string, message: string): CredentialRefusal | undefined {
  if (!/credential|bot token|signing ?secret|auth\.test|getMe/i.test(message)) return undefined;
  const slack = kind === "slack";
  if (slack && /signingSecret|signing secret/i.test(message)) {
    return { field: "signingSecret", message: "That signing secret wasn't accepted. Copy it again from Basic Information › App Credentials." };
  }
  if (/does not look like/i.test(message)) return { field: "botToken", message: slack ? SLACK_TOKEN_SHAPE : TELEGRAM_TOKEN_SHAPE };
  if (slack && /\bnot_allowed_token_type\b/i.test(message)) {
    return { field: "botToken", message: "Slack rejected that token type. Paste the Bot User OAuth Token (starts with xoxb-) from OAuth & Permissions." };
  }
  if (slack && /\bmissing_scope\b/i.test(message)) {
    return { field: "botToken", message: "That Slack token is missing required permissions. Reinstall the app under OAuth & Permissions and try again." };
  }
  // The API wraps every failed check in "rejected the bot token (…)", a dropped connection or a busy platform too: only
  // an answer about the token itself means the token is wrong.
  const refusedToken = /invalid_auth|not_authed|account_inactive|token_revoked|token_expired|not_allowed_token_type|the bot token was rejected|HTTP 40[134]\b|did not name the bot|did not return a bot/i;
  if (/rejected the bot token/i.test(message) && !refusedToken.test(message)) {
    return { message: `${slack ? "Slack" : "Telegram"} couldn't check the bot token just now. Try again in a moment.` };
  }
  if (refusedToken.test(message)) {
    return {
      field: "botToken",
      message: slack
        ? "Slack didn't accept that bot token. Copy it again from OAuth & Permissions, after you install the app."
        : "Telegram didn't accept that bot token. Copy it again from @BotFather.",
    };
  }
  return { field: "botToken", message: `${slack ? "Slack" : "Telegram"} didn't accept the bot token: ${message.replace(/^credentials\.\w+\s+/i, "")}` };
}

/**
 * A bot token or signing secret: masked, with a button inside its right edge that shows what was pasted (and hides it
 * again). Not for a secret that's shown in clear on purpose, like an HTTP channel's.
 */
export function SecretInput({ label = "bot token", className, ...props }: Omit<ComponentProps<typeof Input>, "type"> & {
  /** What it holds, for the button: "Show bot token". */
  label?: string;
}) {
  const [shown, setShown] = useState(false);
  return (
    <div className="relative min-w-0">
      <Input
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        {...props}
        type={shown ? "text" : "password"}
        className={cn("pr-9 font-mono", className)}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={`Show ${label}`}
        aria-pressed={shown}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-offset-0 focus-visible:ring-inset absolute top-0.5 right-0.5"
        onClick={() => setShown(value => !value)}
      >
        {shown ? <EyeOff /> : <Eye />}
      </Button>
    </div>
  );
}

/** How each kind works, in two sentences: the header's InfoTip. */
export function howItWorks(channel: Channel, preview = false): string {
  const noun = preview ? "session" : "agent";
  if (isLegacyChannel(channel)) {
    if (channel.kind === "slack") return "An older Slack channel: Slack posts @mentions to its URL, and replies go to its incoming webhook. It keeps working, but new features need a new Slack channel.";
    if (channel.kind === "email") return "An older email channel with no address: your mail service posts each email to its URL, and you send the replies.";
    return "An older HTTP channel: your server posts each message to its URL and gets the reply in the response. It keeps working, but it can't be limited; a new HTTP channel can.";
  }
  switch (channel.adapter) {
    case "telegram": return `In a direct message it answers everything. In a group it answers when someone mentions it or replies to it, and photos, documents and voice notes up to 20 MB are saved to the ${noun}'s files.`;
    case "slack": return `It answers when someone @mentions it in a channel it's in, in a thread under that message, and when someone messages it directly. Files people share are saved to the ${noun}'s files.`;
    case "email": return `Each email thread is one conversation, and replies come from its address in the same thread. Attachments are saved to the ${noun}'s files.`;
    default: return `Your server posts each message to its URL and gets the reply in the response. Messages with the same threadId share ${preview ? "a session" : "an agent"} that remembers them.`;
  }
}

const channelLimits = (answer: string): Record<string, string[]> => ({
  telegram: [
    "In groups it only answers mentions and replies to it.",
    "Files over 20 MB don't reach the agent.",
    `It can't answer ${answer} you already have: each conversation gets its own.`,
  ],
  slack: [
    "There's no Add to Slack button yet: you make the Slack app yourself, for one workspace.",
    "In a channel it answers @mentions only; the rest of a thread is context.",
    `It can't answer ${answer} you already have: each conversation gets its own.`,
  ],
  email: [
    "Replies come from this address, not your own domain.",
    "Automatic mail (auto-replies, bounces, mailing lists) is dropped.",
    `It can't answer ${answer} you already have: each email thread gets its own.`,
  ],
  http: [
    `It can't answer ${answer} you already have: each threadId or endUser gets its own.`,
    "Its URL, reply URL and signing secret can't be changed: add a new channel for new ones.",
    "It can't be turned off: it takes requests until you delete it.",
  ],
  "legacy-slack": [
    "It answers @mentions in the one Slack channel its incoming webhook posts to. Direct messages don't reach it.",
    "Its incoming webhook and signing secret can't be changed. A new Slack channel replies through your own Slack app instead.",
  ],
  "legacy-email": [
    "It has no address: your mail service, or a script of yours, posts each email here, and you send the replies.",
    "A new Email channel gets an address of its own.",
  ],
  "legacy-http": [
    "Its URL, reply URL and signing secret can't be changed.",
    "It can't be turned off, limited, or answer one person at a time. A new HTTP channel can.",
  ],
});

export const LIMITS = channelLimits("as an agent");
export const PREVIEW_LIMITS = channelLimits("in a session");

// ---- small pieces

/** A numbered list of plain steps (how to use an HTTP channel). */
export function Steps({ children }: { children: ReactNode }) {
  return <ol className="grid gap-3">{children}</ol>;
}

export function Step({ n, children }: { n: number; children: ReactNode }) {
  return (
    <li className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-3 text-[13px]/5">
      <span aria-hidden="true" className="text-muted-foreground flex size-6 items-center justify-center border font-mono text-xs">{n}</span>
      <div className="grid min-w-0 gap-2 pt-0.5 [&_code]:font-mono [&_code]:text-xs [&_strong]:font-medium">{children}</div>
    </li>
  );
}

export type StepState = "done" | "current" | "next";

/** A checklist step that ticks from the channel's real state. Only the current one shows what to do; opening animates. */
export function CheckStep({ n, title, state, children }: { n: number; title: string; state: StepState; children?: ReactNode }) {
  return (
    <li className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-3 text-[13px]/5">
      <span
        aria-hidden="true"
        className={cn(
          "flex size-6 items-center justify-center border font-mono text-xs",
          state === "done" && "border-foreground bg-foreground text-background",
          state === "next" && "text-muted-foreground",
        )}
      >
        {state === "done" ? <Check className="size-3.5" /> : n}
      </span>
      <div className="min-w-0 pt-0.5">
        <p
          data-current-step={state === "current" ? "" : undefined}
          tabIndex={state === "current" ? -1 : undefined}
          className={cn("font-medium outline-none", state === "next" && "text-muted-foreground font-normal", state === "done" && "text-muted-foreground")}
        >
          {title}
          <span className="sr-only">{state === "done" ? ", done" : state === "current" ? ", to do now" : ""}</span>
        </p>
        <Collapsible open={state === "current" && !!children}>
          <CollapsibleContent>
            <div className="grid gap-3 pt-2 [&_code]:font-mono [&_code]:text-xs [&_strong]:font-medium">{children}</div>
          </CollapsibleContent>
        </Collapsible>
      </div>
    </li>
  );
}

/** A value to copy: its label, the value in Geist Mono, a copy button, and an optional line under it. */
export function CopyField({ label, value, help, copyLabel }: { label?: string; value: string; help?: ReactNode; copyLabel?: string }) {
  return (
    <div className="grid gap-2">
      {label && <span className="text-[13px]/5 font-medium">{label}</span>}
      <div className="bg-muted flex min-h-9 min-w-0 items-center gap-1 border py-1 pr-0.5 pl-3">
        <code className="min-w-0 flex-1 font-mono text-[13px]/5 break-all">{value}</code>
        <CopyButton value={value} label={copyLabel ?? `Copy ${(label ?? "it").toLowerCase()}`} />
      </div>
      {help && <p className="text-muted-foreground text-xs/4 text-pretty">{help}</p>}
    </div>
  );
}

/** A live wait (pairing, Slack's first message): the signal-blue pixel Get started uses for "waiting". */
export function LiveLine({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="text-muted-foreground flex items-center gap-2.5 text-[13px]/5">
      <span aria-hidden="true" className="bg-chart-1 size-1.5 shrink-0 motion-safe:animate-pulse" />
      {children}
    </p>
  );
}

/** Something that just worked, in muted words with a check. With an `id`, it can take focus (`tabIndex -1`). */
export function DoneLine({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <p id={id} tabIndex={id ? -1 : undefined} role="status" className="text-muted-foreground flex items-start gap-1.5 text-[13px]/5 outline-none">
      <Check className="text-foreground mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

export function ExternalButton({ href, children, variant = "default", size = "default" }: {
  href: string;
  children: ReactNode;
  variant?: "default" | "outline";
  size?: "default" | "sm";
}) {
  return (
    <Button variant={variant} size={size} render={<a href={href} target="_blank" rel="noreferrer" />}>
      {children}
      <ArrowUpRight data-icon="inline-end" />
    </Button>
  );
}

export const botFather = (
  <a href="https://t.me/BotFather" target="_blank" rel="noreferrer" className="text-foreground inline-flex items-center gap-0.5 underline underline-offset-4">
    @BotFather<ExternalLink className="size-3" aria-hidden="true" />
  </a>
);

/** The id of the error `Field` shows under the field with this id. */
export const errorId = (id: string) => `${id}-error`;

/**
 * What marks a field invalid and ties it to its error, which `Field` (or the field itself) shows beside it with the id
 * `errorId(describedBy)`. A submit that stops goes to the first such field (`revealFirstInvalid`).
 */
export function invalidProps(invalid: unknown, describedBy: string) {
  return invalid ? { "aria-invalid": true as const, "aria-describedby": errorId(describedBy) } : {};
}

export function Field({ id, label, optional, info, help, warning, error, children }: {
  id?: string;
  label: string;
  optional?: boolean;
  /** An InfoTip beside the label. */
  info?: ReactNode;
  help?: ReactNode;
  /** Said in place of the help when a choice leaves something open. */
  warning?: string;
  error?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-2">
      <div className="flex items-center gap-1">
        <Label htmlFor={id} optional={optional}>{label}</Label>
        {info}
      </div>
      {children}
      {error
        ? <p id={id && errorId(id)} role="alert" className="text-destructive text-xs/4">{error}</p>
        : warning
          ? (
            <p className="text-foreground flex items-start gap-1.5 text-xs/4">
              <AlertTriangle className="size-3.5 shrink-0 translate-y-px" aria-hidden="true" />
              {warning}
            </p>
          )
          : help && <p className="text-muted-foreground text-xs/4 text-pretty">{help}</p>}
    </div>
  );
}

/** The open sheet's title (it takes focus when a sheet's contents change under the keyboard, as after Add channel). */
export const sheetTitle = () => document.querySelector<HTMLElement>('[data-slot="sheet-content"] [data-slot="sheet-title"]');

/** Phones only: a field that a change just showed is scrolled to, without opening the keyboard. */
export const isPhone = () => typeof matchMedia === "function" && matchMedia("(max-width: 639px)").matches;

/** Whether the tab is in view: polls pause while it's hidden. */
export function useTabVisible() {
  const [visible, setVisible] = useState(() => typeof document === "undefined" || !document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

/** A per-browser flag (Slack setup seen finished), when storage allows it. */
export const readFlag = (key: string) => {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};
export const writeFlag = (key: string) => {
  try {
    localStorage.setItem(key, "1");
  } catch {
    // Private mode: it's remembered for this sheet only.
  }
};

/** A per-browser number (the newest undelivered reply dismissed), 0 when storage has none or refuses. */
export const readNumber = (key: string) => {
  try {
    const value = Number(localStorage.getItem(key));
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
};
export const writeNumber = (key: string, value: number) => {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // Private mode: it's remembered for this sheet only.
  }
};
