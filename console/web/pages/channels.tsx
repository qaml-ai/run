import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  AlertTriangle, ArrowRight, ArrowUpRight, Check, Copy, ExternalLink, Globe, Loader2, Mail, MessageSquare,
  KeyRound, Pencil, PlugZap, Plus, Power, Send, Slack, Trash2, type LucideIcon,
} from "lucide-react";
import { AgentMarkdown } from "@/components/agent-markdown";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupCard } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, RefLink, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Advanced } from "@/components/advanced";
import { CodeBlock, CopyButton, EmptyState, ErrorAlert, TabIntro } from "@/components/common";
import { Disclosure } from "@/components/disclosure";
import { InfoTip } from "@/components/info-tip";
import { RelativeTime } from "@/components/relative-time";
import { RowMenu, type RowMenuItem } from "@/components/row-menu";
import { SecretReveal } from "@/components/secret-reveal";
import { Status, StatusBadge } from "@/components/status";
import {
  api, canonicalApiOrigin, CHANNEL_ACCESS, CHANNEL_SCOPES, isLegacyChannel, useApi,
  type AgentSummary, type Channel, type ChannelAccessMode, type ChannelAdapter, type ChannelEvent, type ChannelLimits,
  type ChannelPairing, type ChannelScope, type ChannelSummary, type ChannelTestResult, type ChannelUndeliveredPart,
  type Definition,
} from "@/lib/api";
import { activityRows, rowAgentKey, slackAppMade, slackChannelMessageSeen, slackRejectingSignature, type ActivityRow } from "@/lib/channel-activity";
import { revealFirstInvalid, revealSoon } from "@/lib/focus";
import { formatDateTime, formatDuration } from "@/lib/format";
import { Link } from "@/lib/router";
import { runStatus, type StatusDisplay } from "@/lib/status";
import { cn } from "@/lib/utils";
import { agentSetup, ownAgents } from "@/pages/definitions";

/**
 * Integrations › Channels: where messages come in. Telegram, Slack (your own app, made from a manifest), email (an
 * address of its own) and HTTP (your app posts) run on the channel core; older Slack-webhook, email-webhook and plain
 * HTTP rows still list, open, test and delete. API: /v2/channels (docs/guides/channels.md).
 *
 * A channel's sheet reads top to bottom: its state (the list's word, beside its name) with at most one alert and that
 * state's one action; where people reach it; a test; its activity; then details and limits, folded.
 */

type Kind = ChannelAdapter;

const KINDS: Record<Kind, { label: string; icon: LucideIcon; card: string; placeholders: string[] }> = {
  telegram: { label: "Telegram", icon: Send, card: "A bot people message on Telegram.", placeholders: ["help-bot", "support-bot", "team-bot"] },
  slack: { label: "Slack", icon: Slack, card: "Answers @mentions and DMs, through a Slack app you make.", placeholders: ["support-slack", "help-slack", "team-help"] },
  email: { label: "Email", icon: Mail, card: "An address of its own that answers emails.", placeholders: ["support-email", "help-inbox", "inbox"] },
  http: { label: "HTTP", icon: Globe, card: "Your app posts messages and gets the reply back.", placeholders: ["in-app-help", "app-help", "web-help"] },
};
const KIND_ORDER: Kind[] = ["telegram", "slack", "email", "http"];

/** The older JSON-posting kinds: stored as slack, email or http rows with no adapter. */
const LEGACY_LABEL: Record<string, string> = { slack: "Slack webhook", email: "Email webhook", http: "HTTP" };

const channelPath = (id: string) => `/v2/channels/${encodeURIComponent(id)}`;

const kindOf = (channel: Channel) => channel.adapter ?? channel.kind;

function kindLabel(channel: Channel) {
  if (isLegacyChannel(channel)) return LEGACY_LABEL[channel.kind] ?? channel.kind;
  return KINDS[channel.adapter!]?.label ?? channel.kind;
}

/** The platform a channel lives on, for sentences: Telegram or Slack. Email and HTTP have none to name. */
const platformOf = (channel: Channel) =>
  channel.adapter === "telegram" ? "Telegram" : kindOf(channel) === "slack" ? "Slack" : undefined;

/** "bot", "app" or "address": what people write to, in sentences. */
const thingOf = (kind: string) => (kind === "email" ? "address" : kind === "slack" ? "app" : "bot");

const NONE = "__default__";
const AGENT = "agent:";
const DAY_MS = 86_400_000;

function KindIcon({ kind, className }: { kind: string; className?: string }) {
  const Icon = KINDS[kind as Kind]?.icon ?? Globe;
  return <Icon className={cn("text-muted-foreground size-4 shrink-0", className)} aria-hidden="true" />;
}

/**
 * Where messages go. The API gives each channel its `webhookUrl`, on the deployment's public origin. An older Slack
 * webhook row uses the address that answers at once (`/channels/webhook/:id`, 202), since Slack waits at most 3 seconds
 * and sends the event again after that.
 */
function inboundUrl(channel: Channel) {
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

const emailAddress = (channel: Channel) =>
  channel.address ?? (typeof channel.settings?.address === "string" ? channel.settings.address : undefined) ?? channel.account?.address;

/** The bot's @username on Telegram, or the workspace on Slack: who people talk to. */
function accountLine(channel: Channel): string | undefined {
  const account = channel.account ?? {};
  if (channel.adapter === "telegram" && account.username) return `@${account.username}`;
  if (channel.adapter === "slack") return account.team ?? undefined;
  if (channel.adapter === "email") return emailAddress(channel);
  return undefined;
}

/** The link to a Telegram bot, or undefined before Telegram has told us its username. */
const botLink = (channel: Channel) => (channel.adapter === "telegram" && channel.account?.username ? `https://t.me/${channel.account.username}` : undefined);

const isHttpUrl = (value: string) => /^https?:\/\/\S+$/i.test(value.trim());

/** "Support Slack" → "support-slack", for the definition a copied agent setup is saved as. */
const slugPart = (value: string) =>
  value.trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");

/** 48 hex characters. No `whsec_` prefix: the API would read such a secret as base64, and signing code would not. */
function randomSecret() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

const splitEntries = (text: string) => text.split(/[\s,]+/).map(entry => entry.trim()).filter(Boolean);

/** A channel name someone already uses (names are only for telling channels apart, so case doesn't count). */
const takenName = (name: string, channels: Channel[] | undefined, except?: string) =>
  channels?.find(channel => channel.id !== except && channel.name.trim().toLowerCase() === name.trim().toLowerCase());

/** The first of a kind's example names that no channel has, shown as "e.g. help-bot". */
function examplePlaceholder(kind: Kind, channels: Channel[] | undefined) {
  const free = KINDS[kind].placeholders.find(name => !takenName(name, channels));
  return `e.g. ${free ?? `${KINDS[kind].placeholders[0]}-2`}`;
}

// ---- what a channel is doing

/** Telegram, Slack and email channels pair: the first person to send the pairing code becomes the owner. */
const pairs = (channel: Channel) => !isLegacyChannel(channel) && channel.adapter !== "http" && channel.access?.mode !== "anyone";

/** Access that answers no one until an owner pairs: "only me", and email's "my domain" (the owner's domain). */
const ownerNeeded = (channel: Channel) =>
  pairs(channel) && (channel.access?.mode === "owner" || (channel.adapter === "email" && channel.access?.mode === "workspace"));

/**
 * Pairing that's optional: on an allowlist the listed people get in without it, and pairing lets you in too. Slack's
 * workspace mode lets everyone in the workspace in, so nobody pairs.
 */
const pairingOptional = (channel: Channel) => pairs(channel) && channel.access?.mode === "allowlist";

/** Active, but nobody it would answer yet: it needs an owner and none has paired. */
function needsPairing(channel: Channel, paired = !!channel.access?.owner) {
  return ownerNeeded(channel) && channel.status === "active" && !paired;
}

/** An older Slack webhook row with no incoming webhook has nowhere to post its replies. */
const cantReply = (channel: Channel) => isLegacyChannel(channel) && channel.kind === "slack" && !channel.outboundUrl;

/** Off by the owner's choice, or by the platform (the app was uninstalled, the token revoked). */
const disconnected = (channel: Channel) =>
  channel.status === "disabled" && !!channel.statusReason && channel.statusReason !== "disabled_by_owner";

/**
 * Turning off works where the API refuses messages to an off channel: Telegram, Slack and email. An HTTP channel takes
 * requests whatever its status, so it isn't offered there.
 */
const switchable = (channel: Channel) =>
  !isLegacyChannel(channel) && channel.adapter !== "http" && (channel.status === "active" || channel.status === "disabled") && !disconnected(channel);

/** The list's status, and the sheet's: muted words when all is well or it was turned off, a badge when it needs you. */
function channelStatus(channel: Channel, paired?: boolean): StatusDisplay {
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
const attentionRank = (channel: Channel) => ATTENTION[channelStatus(channel).label] ?? 4;

/**
 * What forwarding mail to an email channel does, for its access: forwarded mail keeps its original sender, so the
 * channel answers it only when Who can use it lets that sender in.
 */
function emailReachHelp(channel: Channel, domain?: string) {
  const forwarding = "Email it, or forward your own address to it. Forwarded mail keeps its original sender, and replies go to them from this address";
  switch (channel.access?.mode) {
    case "anyone": return `${forwarding}: the agent answers your customers.`;
    case "allowlist": return `${forwarding}, but only senders on the allowlist get an answer. To answer your customers, set Who can use it to Anyone under Edit.`;
    case "workspace": return `${forwarding}, but only senders at ${domain ?? "your domain"} get an answer. To answer your customers, set Who can use it to Anyone under Edit.`;
    default: return `${forwarding}, but only your own address gets an answer. To answer your customers, set Who can use it to Anyone under Edit.`;
  }
}

/** Who reaches a Slack channel, and how, for its access. */
function slackReachLine(channel: Channel, team: string) {
  switch (channel.access?.mode) {
    case "owner": return `Only you, once you've paired: @mention the app in a channel it's in, or message it directly.`;
    case "allowlist": return "You and the people on the list @mention the app in a channel it's in, or message it directly.";
    case "anyone": return "Anyone who can reach the app, in a channel it's in or directly, including people from other workspaces in shared channels.";
    default: return `In ${team}, people @mention the app in a channel it's in, or message it directly.`;
  }
}

/** What being off means for the people who write to it. */
function offSentence(channel: Channel) {
  if (channel.adapter === "email") return "Mail to it bounces until you turn it on.";
  return "Messages to it get no answer until you turn it on.";
}

// ---- who can write, and which agent answers

const ACCESS_LABEL: Record<ChannelAccessMode, string> = { owner: "Only me", allowlist: "Allowlist", workspace: "Workspace", anyone: "Anyone" };

const accessLabel = (kind: string, mode: ChannelAccessMode) =>
  mode === "workspace" && kind === "email" ? "My domain" : ACCESS_LABEL[mode];

/** The domain "My domain" lets in: the one of the address that paired. */
const ownerDomain = (owner: string | null | undefined) => (owner?.includes("@") ? owner.slice(owner.lastIndexOf("@") + 1) : undefined);

/** Who each choice lets in. `created` is false on a channel that exists (Edit), where pairing may already be done. */
function accessHelp(kind: Kind, mode: ChannelAccessMode, options: { created: boolean; domain?: string; team?: string }): string {
  switch (mode) {
    case "owner":
      if (!options.created) return kind === "email" ? "Only the address that paired with it." : `Only the ${kind === "slack" ? "Slack" : "Telegram"} account that paired with it.`;
      return kind === "email" ? "Only your own address. You pair from it after you add the channel." : `Only you. You pair with the ${thingOf(kind)} after you add it.`;
    case "allowlist":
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

const ALLOW_HELP: Record<Kind, ReactNode> = {
  telegram: "Separate them with commas or new lines. Don't know someone's username? Ask them to message the bot. They'll show up in Activity, where you can allow them.",
  slack: "Separate them with commas or new lines. A member ID is in each person's Slack profile, under ⋮ › Copy member ID.",
  email: "Separate them with commas or new lines. @example.com lets in everyone at that domain.",
  http: "",
};

const ALLOW_PLACEHOLDER: Record<Kind, string> = {
  telegram: "@alice, 123456789",
  slack: "U0123ABCD, U0456EFGH",
  email: "me@example.com, @example.com",
  http: "",
};

interface AccessState {
  mode: ChannelAccessMode;
  allow: string;
  confirmed: boolean;
}

/**
 * The access a create or save sends. `clearAllow`: leaving an allowlist empties it, because the API keeps a list across
 * modes and Only me still lets everyone on it in.
 */
function accessBody(state: AccessState, clearAllow = false) {
  if (state.mode === "anyone") return { mode: "anyone" as const, confirm: true, ...(clearAllow ? { allow: [] } : {}) };
  if (state.mode === "allowlist") return { mode: "allowlist" as const, allow: splitEntries(state.allow) };
  return { mode: state.mode, ...(clearAllow ? { allow: [] } : {}) };
}

/** People an old list still lets into an Only me channel (Only me admits the owner and anyone on `allow`). */
const extraAllowed = (channel: Channel) => (channel.access?.mode === "owner" ? channel.access.allow : []);

/** Who can use it, in the list's and Details' words: true about a list Only me still lets in. */
function accessSummary(channel: Channel) {
  const mode = channel.access!.mode;
  const extra = extraAllowed(channel).length;
  if (extra) return `Only me and ${extra} listed`;
  return accessLabel(kindOf(channel), mode);
}

/** What stops the access settings from being sent, or undefined when they can be. */
function accessProblem(state: AccessState): string | undefined {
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

const scopeLabel = (scope: ChannelScope) => SCOPE_LABEL[scope] ?? scope;

/** What a scope means for whoever writes in, in one sentence, in the platform's own words. */
function scopeLine(kind: string, scope: ChannelScope) {
  switch (scope) {
    case "thread":
      if (kind === "telegram") return "Each chat gets its own agent (each topic, in a group with topics), so it remembers that conversation.";
      if (kind === "slack") return "Each thread gets its own agent: an @mention starts a thread, and the agent remembers it.";
      if (kind === "email") return "Each email thread gets its own agent, which remembers it.";
      return "Messages with the same threadId share an agent, which remembers the conversation.";
    case "chat":
      return kind === "slack"
        ? "Each Slack channel or direct message gets one agent, which remembers everything said there."
        : "Each chat gets one agent, which remembers everything said there.";
    case "user":
      return kind === "http" ? "Each endUser gets an agent of their own, which remembers them." : "Each person gets an agent of their own, which remembers them across chats.";
    case "shared":
      return "One agent answers everyone, in the right place, and remembers every conversation.";
    case "key":
      return "Your key template decides which agent answers.";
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
const limitFields = (kind: Kind) => (kind === "http" ? LIMIT_FIELDS.slice(0, 3) : LIMIT_FIELDS);

/** The API's defaults (v2/worker/src/channels/types.ts): email is stricter, since anyone can write to an address. */
const DEFAULT_LIMITS: Record<Kind, ChannelLimits> = {
  telegram: { perSenderPerMinute: 10, perSenderPerDay: 200, perChannelPerDay: 1000, proactivePerDay: 100 },
  slack: { perSenderPerMinute: 10, perSenderPerDay: 200, perChannelPerDay: 1000, proactivePerDay: 100 },
  http: { perSenderPerMinute: 10, perSenderPerDay: 200, perChannelPerDay: 1000, proactivePerDay: 100 },
  email: { perSenderPerMinute: 3, perSenderPerDay: 50, perChannelPerDay: 500, proactivePerDay: 100 },
};

type LimitInputs = Record<keyof ChannelLimits, string>;

const limitInputs = (limits: Partial<ChannelLimits> | undefined): LimitInputs => {
  const out = {} as LimitInputs;
  for (const field of LIMIT_FIELDS) out[field.key] = String(limits?.[field.key] ?? "");
  return out;
};

const badLimit = (value: string) => value.trim() !== "" && !/^[1-9]\d*$/.test(value.trim());

/** The limits that differ from `from`, as numbers: what a create or a save sends. */
function changedLimits(kind: Kind, inputs: LimitInputs, from: Partial<ChannelLimits> | undefined): Partial<ChannelLimits> {
  const out: Partial<ChannelLimits> = {};
  for (const field of limitFields(kind)) {
    const value = Number(inputs[field.key]);
    if (inputs[field.key].trim() && value !== from?.[field.key]) out[field.key] = value;
  }
  return out;
}

/** The inputs as numbers, where they are numbers. */
const numericLimits = (inputs: LimitInputs): Partial<ChannelLimits> =>
  Object.fromEntries(Object.entries(inputs).filter(([, value]) => /^[1-9]\d*$/.test(value.trim())).map(([key, value]) => [key, Number(value)]));

/** "10 a minute and 200 a day per sender · 1,000 a day in total": a channel's limits, in Details. */
function limitsLine(limits: ChannelLimits) {
  const n = (value: number) => value.toLocaleString("en-US");
  return `${n(limits.perSenderPerMinute)} a minute and ${n(limits.perSenderPerDay)} a day per sender · ${n(limits.perChannelPerDay)} a day in total`;
}

/** The four limits (three for HTTP), each with what it caps in an InfoTip. */
function LimitsFieldset({ kind, value, onChange, checked, idPrefix }: {
  kind: Kind;
  value: LimitInputs;
  onChange: (next: LimitInputs) => void;
  checked: boolean;
  idPrefix: string;
}) {
  const invalid = checked && limitFields(kind).some(field => badLimit(value[field.key]));
  return (
    <fieldset className="grid gap-3">
      <legend className="mb-2 text-[13px]/5 font-medium">Limits</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        {limitFields(kind).map(field => (
          <div key={field.key} className="grid content-end gap-1.5">
            <div className="flex items-center gap-1">
              <Label htmlFor={`${idPrefix}-limit-${field.key}`} className="font-normal">{field.label}</Label>
              <InfoTip label={`About ${field.label.toLowerCase()}`}>{field.tip}</InfoTip>
            </div>
            <Input
              id={`${idPrefix}-limit-${field.key}`}
              inputMode="numeric"
              className="font-mono"
              value={value[field.key]}
              {...invalidProps(checked && badLimit(value[field.key]), `${idPrefix}-limits`)}
              onChange={event => onChange({ ...value, [field.key]: event.target.value })}
            />
          </div>
        ))}
      </div>
      {invalid
        ? <p id={errorId(`${idPrefix}-limits`)} role="alert" className="text-destructive text-xs/4">Limits are whole numbers from 1.</p>
        : <p className="text-muted-foreground text-xs/4">Past a limit per sender, that sender is told once, then ignored until it resets. Past the daily total, only the first sender over it is told.</p>}
    </fieldset>
  );
}

const CREDENTIAL_LABEL: Record<string, string> = { botToken: "Bot token", signingSecret: "Signing secret" };

/** How each kind works, in two sentences: the header's InfoTip. */
function howItWorks(channel: Channel): string {
  if (isLegacyChannel(channel)) {
    if (channel.kind === "slack") return "An older Slack channel: Slack posts @mentions to its URL, and replies go to its incoming webhook. It keeps working, but new features need a new Slack channel.";
    if (channel.kind === "email") return "An older email channel with no address: your mail service posts each email to its URL, and you send the replies.";
    return "An older HTTP channel: your server posts each message to its URL and gets the reply in the response. It keeps working, but it can't be limited; a new HTTP channel can.";
  }
  switch (channel.adapter) {
    case "telegram": return "In a direct message it answers everything. In a group it answers when someone mentions it or replies to it, and photos, documents and voice notes up to 20 MB are saved to the agent's files.";
    case "slack": return "It answers when someone @mentions it in a channel it's in, in a thread under that message, and when someone messages it directly. Files people share are saved to the agent's files.";
    case "email": return "Each email thread is one conversation, and replies come from its address in the same thread. Attachments are saved to the agent's files.";
    default: return "Your server posts each message to its URL and gets the reply in the response. Messages with the same threadId share an agent that remembers them.";
  }
}

const LIMITS: Record<string, string[]> = {
  telegram: [
    "In groups it only answers mentions and replies to it.",
    "Files over 20 MB don't reach the agent.",
    "It can't answer as an agent you already have: each conversation gets its own.",
  ],
  slack: [
    "There's no Add to Slack button yet: you make the Slack app yourself, for one workspace.",
    "In a channel it answers @mentions only; the rest of a thread is context.",
    "It can't answer as an agent you already have: each conversation gets its own.",
  ],
  email: [
    "Replies come from this address, not your own domain.",
    "Automatic mail (auto-replies, bounces, mailing lists) is dropped.",
    "It can't answer as an agent you already have: each email thread gets its own.",
  ],
  http: [
    "It can't answer as an agent you already have: each threadId or endUser gets its own.",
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
};

// ---- small pieces

/** A numbered list of plain steps (how to use an HTTP channel). */
function Steps({ children }: { children: ReactNode }) {
  return <ol className="grid gap-3">{children}</ol>;
}

function Step({ n, children }: { n: number; children: ReactNode }) {
  return (
    <li className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-3 text-[13px]/5">
      <span aria-hidden="true" className="text-muted-foreground flex size-6 items-center justify-center border font-mono text-xs">{n}</span>
      <div className="grid min-w-0 gap-2 pt-0.5 [&_code]:font-mono [&_code]:text-xs [&_strong]:font-medium">{children}</div>
    </li>
  );
}

type StepState = "done" | "current" | "next";

/** A checklist step that ticks from the channel's real state. Only the current one shows what to do; opening animates. */
function CheckStep({ n, title, state, children }: { n: number; title: string; state: StepState; children?: ReactNode }) {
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
function CopyField({ label, value, help, copyLabel }: { label?: string; value: string; help?: ReactNode; copyLabel?: string }) {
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
function LiveLine({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="text-muted-foreground flex items-center gap-2.5 text-[13px]/5">
      <span aria-hidden="true" className="bg-chart-1 size-1.5 shrink-0 motion-safe:animate-pulse" />
      {children}
    </p>
  );
}

/** Something that just worked, in muted words with a check. With an `id`, it can take focus (`tabIndex -1`). */
function DoneLine({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <p id={id} tabIndex={id ? -1 : undefined} role="status" className="text-muted-foreground flex items-start gap-1.5 text-[13px]/5 outline-none">
      <Check className="text-foreground mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

function ExternalButton({ href, children, variant = "default", size = "default" }: {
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

const botFather = (
  <a href="https://t.me/BotFather" target="_blank" rel="noreferrer" className="text-foreground inline-flex items-center gap-0.5 underline underline-offset-4">
    @BotFather<ExternalLink className="size-3" aria-hidden="true" />
  </a>
);

/** The id of the error `Field` shows under the field with this id. */
const errorId = (id: string) => `${id}-error`;

/**
 * What marks a field invalid and ties it to its error, which `Field` (or the field itself) shows beside it with the id
 * `errorId(describedBy)`. A submit that stops goes to the first such field (`revealFirstInvalid`).
 */
function invalidProps(invalid: unknown, describedBy: string) {
  return invalid ? { "aria-invalid": true as const, "aria-describedby": errorId(describedBy) } : {};
}

function Field({ id, label, optional, info, help, warning, error, children }: {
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
const sheetTitle = () => document.querySelector<HTMLElement>('[data-slot="sheet-content"] [data-slot="sheet-title"]');

/** Phones only: a field that a change just showed is scrolled to, without opening the keyboard. */
const isPhone = () => typeof matchMedia === "function" && matchMedia("(max-width: 639px)").matches;

// ---- who can use it

function AccessField({ kind, value, onChange, error, idPrefix, created, domain, team, limits, listed }: {
  kind: Kind;
  value: AccessState;
  onChange: (next: AccessState) => void;
  /** Shown after a submit that it stopped. */
  error?: string;
  idPrefix: string;
  /** Adding a channel (pairing comes after), rather than editing one. */
  created: boolean;
  /** Email: the domain "My domain" lets in, once someone has paired. */
  domain?: string;
  /** Slack: the workspace the app is in. */
  team?: string;
  /** The per-sender limits, for Anyone's warning. */
  limits?: Partial<ChannelLimits>;
  /** Edit: the list the channel has now (saving a mode other than Allowlist empties it). */
  listed?: string[];
}) {
  const modes = CHANNEL_ACCESS[kind];
  const labelId = `${idPrefix}-access-label`;
  const blockRef = useRef<HTMLDivElement>(null);

  function choose(mode: ChannelAccessMode) {
    onChange({ ...value, mode });
    // What the choice adds (the allowlist, Anyone's consent) can open below the fold: bring it into view.
    if (mode === "allowlist" || mode === "anyone") revealSoon(() => blockRef.current, "nearest");
  }

  return (
    <div className="grid gap-2">
      <div className="flex items-center gap-1">
        <span id={labelId} className="text-[13px]/5 font-medium">Who can use it</span>
        {kind === "email" && (
          <InfoTip label="About who can email it" docs="channels">
            We answer only mail we can confirm came from its sender. Unless anyone can use it, mail we can't confirm (some
            forwarding breaks that proof) never reaches the agent, and forwarded mail is answered only when Who can use it
            lets its original sender in.
          </InfoTip>
        )}
      </div>
      <ToggleGroup value={[value.mode]} onValueChange={next => { if (next[0]) choose(next[0] as ChannelAccessMode); }} aria-labelledby={labelId} className="w-full">
        {modes.map(mode => <ToggleGroupItem key={mode} value={mode} className="flex-1 px-2">{accessLabel(kind, mode)}</ToggleGroupItem>)}
      </ToggleGroup>
      {/* "Anyone" says it in its warning, below. */}
      {value.mode !== "anyone" && (
        <p className="text-muted-foreground text-xs/4 text-pretty">
          {accessHelp(kind, value.mode, { created, domain, team })}
          {value.mode !== "allowlist" && listed && listed.length > 0 && ` Saving removes the ${listed.length === 1 ? "person" : `${listed.length} people`} on its list (${listed.join(", ")}).`}
        </p>
      )}
      <div ref={blockRef} className="mt-1 grid scroll-mb-4 gap-2 empty:hidden">
        {value.mode === "allowlist" && (
          <Field
            id={`${idPrefix}-allow`}
            label="Allowlist"
            error={error && splitEntries(value.allow).length === 0 ? error : undefined}
            help={ALLOW_HELP[kind]}
          >
            <Textarea
              id={`${idPrefix}-allow`}
              rows={2}
              className="font-mono"
              spellCheck={false}
              placeholder={ALLOW_PLACEHOLDER[kind]}
              value={value.allow}
              {...invalidProps(error && splitEntries(value.allow).length === 0, `${idPrefix}-allow`)}
              onChange={event => onChange({ ...value, allow: event.target.value })}
            />
          </Field>
        )}
        {value.mode === "anyone" && (
          <Alert variant="warning" className="mt-1">
            <AlertTriangle />
            <AlertTitle>Anyone can message this {thingOf(kind)}</AlertTitle>
            <AlertDescription>
              <p>
                {kind === "slack"
                  ? "Anyone who can reach the app can message it, including people from other workspaces in shared channels, and every message spends your credit."
                  : kind === "email"
                    ? "Anyone who finds the address can write to it, including the customers whose mail you forward, and every message spends your credit."
                    : "Anyone who finds the bot can message it, and every message spends your credit."}
                {limits?.perSenderPerMinute && limits.perSenderPerDay
                  ? ` Each sender can send ${limits.perSenderPerMinute} a minute and ${limits.perSenderPerDay} a day; change that under Advanced.`
                  : " The channel's limits still apply."}
              </p>
              <label className="text-foreground mt-2.5 flex items-start gap-2">
                <Checkbox
                  className="mt-0.5"
                  checked={value.confirmed}
                  onCheckedChange={checked => onChange({ ...value, confirmed: checked === true })}
                  {...invalidProps(error && !value.confirmed, `${idPrefix}-confirm`)}
                />
                I understand anyone can use it and spend my credit
              </label>
              {error && !value.confirmed && <p id={errorId(`${idPrefix}-confirm`)} role="alert" className="text-destructive mt-1.5 text-xs/4">{error}</p>}
            </AlertDescription>
          </Alert>
        )}
      </div>
    </div>
  );
}

function ScopeField({ kind, value, onChange, id }: { kind: Kind; value: ChannelScope; onChange: (scope: ChannelScope) => void; id: string }) {
  const scopes = CHANNEL_SCOPES[kind].includes(value) ? CHANNEL_SCOPES[kind] : [...CHANNEL_SCOPES[kind], value];
  const items = scopes.map(scope => ({ value: scope, label: scopeLabel(scope) }));
  return (
    <Field
      id={id}
      label="Conversations"
      info={
        <InfoTip label="About conversations" docs="channels">
          {kind === "http"
            ? "Send a threadId with each message to keep a conversation together, or an endUser for one agent per person. Each conversation is an agent of its own, listed in Agents."
            : "Each conversation gets an agent of its own, so it remembers what was said there. They're listed in Agents, with names that start with ch_."}
        </InfoTip>
      }
      help={scopeLine(kind, value)}
    >
      <Select value={value} onValueChange={next => onChange(next as ChannelScope)} items={items}>
        <SelectTrigger id={id} className="w-full"><SelectValue /></SelectTrigger>
        <SelectContent>
          {items.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
        </SelectContent>
      </Select>
    </Field>
  );
}

// ---- pairing

/**
 * A pairing code this page holds: the API shows a code once (when it's made), so the page keeps it while it's open.
 * `repair`: made while someone was already paired (someone else pairing in their place).
 */
type HeldCode = ChannelPairing & { madeAt?: number; repair?: boolean };

/**
 * The code a create, connect, turn-on or save response came with. The API makes one whenever nobody is paired, in every
 * mode; the page keeps it only where pairing decides who gets in (Only me, My domain). Elsewhere pairing is optional,
 * and a code is made when the person asks for one.
 */
const heldCode = (channel: Channel): HeldCode | undefined => channel.pairingCode && ownerNeeded(channel)
  ? { code: channel.pairingCode, expiresAt: channel.pairingExpiresAt ?? 0, pairUrl: channel.pairUrl ?? null, madeAt: Date.now(), repair: false }
  : undefined;

/** Whether the tab is in view: polls pause while it's hidden. */
function useTabVisible() {
  const [visible, setVisible] = useState(() => typeof document === "undefined" || !document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

/** A per-browser flag (Slack setup seen finished), when storage allows it. */
const readFlag = (key: string) => {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};
const writeFlag = (key: string) => {
  try {
    localStorage.setItem(key, "1");
  } catch {
    // Private mode: it's remembered for this sheet only.
  }
};

/** Who the owner is, in words: an address is shown, a platform's user id never is. */
function ownerWords(channel: Channel, owner: string) {
  if (owner.includes("@")) return owner;
  return `your ${channel.adapter === "slack" ? "Slack" : "Telegram"} account`;
}

/** Who pairs, as the API defines it: only the owner pairs; the people it lets in never do. */
function whoPairs(channel: Channel, repairing: boolean): string {
  const you = channel.adapter === "email" ? "which address is yours" : `which ${channel.adapter === "slack" ? "Slack" : "Telegram"} account is you`;
  if (repairing) return "A new code lets someone else pair. Whoever sends it first becomes the owner in your place.";
  switch (channel.access?.mode) {
    case "allowlist": return `Pairing tells camelRun ${you}, so you can use it too. The people on the list don't pair.`;
    case "workspace": return "Pairing tells camelRun which address is yours. Everyone at its domain can then write to it.";
    default: return `Pairing tells camelRun ${you}, so Only me works. Other people don't pair.`;
  }
}

/** The code, shown once, with exactly what to send; and a live line until it's used. */
function PairingPanel({ channel, pairing }: { channel: Channel; pairing: ChannelPairing }) {
  const message = `pair ${pairing.code}`;
  return (
    <div id={`pairing-${channel.id}`} tabIndex={-1} aria-label="Pairing code" className="bg-card grid gap-3 border p-3.5 outline-none">
      {channel.adapter === "telegram" && pairing.pairUrl ? (
        <>
          <div><ExternalButton href={pairing.pairUrl}>Open the bot to pair</ExternalButton></div>
          <p className="text-muted-foreground text-xs/4 text-pretty">
            It opens Telegram, where you press Start and the code is sent for you. Or send the bot this message yourself:
          </p>
          <CopyField value={message} copyLabel="Copy the pairing message" />
        </>
      ) : channel.adapter === "email" ? (
        <>
          <p className="text-[13px]/5">From your own address, send it an email with this subject:</p>
          <CopyField value={message} copyLabel="Copy the subject" />
          {pairing.pairUrl && <div><ExternalButton href={pairing.pairUrl} variant="outline" size="sm">Write the email</ExternalButton></div>}
        </>
      ) : (
        <>
          <p className="text-[13px]/5">In Slack, send the app this direct message:</p>
          <CopyField value={message} copyLabel="Copy the pairing message" />
        </>
      )}
      <LiveLine>Waiting for you to send the code…</LiveLine>
      {pairing.expiresAt > 0 && <p className="text-muted-foreground text-xs/4">The code works once, until {formatDateTime(pairing.expiresAt)}.</p>}
    </div>
  );
}

// ---- Slack: one checklist, from the app to its first message

const slackTokenProblem = (token: string) => {
  const value = token.trim();
  if (!value) return "Paste the app's bot token. It starts with xoxb-.";
  if (value.startsWith("xapp-")) return "That's an app-level token (xapp-). Paste the bot token: it starts with xoxb-, under OAuth & Permissions.";
  if (value.startsWith("xoxp-")) return "That's a user token (xoxp-). Paste the bot token: it starts with xoxb-.";
  if (!value.startsWith("xoxb-")) return "That isn't a bot token. Bot tokens start with xoxb-.";
  return undefined;
};

const slackSecretProblem = (secret: string) => {
  const value = secret.trim();
  if (!value) return "Paste the app's signing secret.";
  if (!/^[a-f0-9]{16,128}$/.test(value)) return "That isn't a signing secret: it's a string of letters a–f and digits, under Basic Information › App Credentials.";
  return undefined;
};

/** What Slack (or our check) said about the pasted keys, beside the field it's about, in plain words. */
function slackRefusal(message: string): { field: "token" | "secret"; message: string } {
  if (/signingSecret|signing secret/i.test(message)) return { field: "secret", message: "That signing secret wasn't accepted. Copy it again from Basic Information › App Credentials." };
  if (/does not look like/i.test(message)) return { field: "token", message: "That isn't a bot token. Bot tokens start with xoxb-." };
  return { field: "token", message: `Slack didn't accept the bot token: ${message.replace(/^[^:]*credentials[^:]*:\s*/i, "")}` };
}

function SlackConnect({ channel, onConnected }: { channel: Channel; onConnected: (channel: Channel) => void }) {
  const [botToken, setBotToken] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<{ field: "token" | "secret"; message: string }>();
  const tokenId = `slack-token-${channel.id}`;
  const secretId = `slack-secret-${channel.id}`;
  const tokenError = (checked ? slackTokenProblem(botToken) : undefined) ?? (refused?.field === "token" ? refused.message : undefined);
  const secretError = (checked ? slackSecretProblem(signingSecret) : undefined) ?? (refused?.field === "secret" ? refused.message : undefined);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    setChecked(true);
    setRefused(undefined);
    if (slackTokenProblem(botToken) || slackSecretProblem(signingSecret)) {
      revealFirstInvalid(form);
      return;
    }
    setBusy(true);
    try {
      onConnected(await api<Channel>(channelPath(channel.id), {
        method: "PATCH",
        body: { credentials: { botToken: botToken.trim(), signingSecret: signingSecret.trim() } },
      }));
    } catch (caught) {
      setRefused(slackRefusal((caught as Error).message));
      revealFirstInvalid(form);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="grid gap-4">
      <Field
        id={tokenId}
        label="Bot token"
        error={tokenError}
        help={<>In the app, under <strong>OAuth &amp; Permissions</strong>, after you install it. It starts with xoxb-.</>}
      >
        <Input
          id={tokenId}
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="xoxb-…"
          className="font-mono"
          value={botToken}
          {...invalidProps(tokenError, tokenId)}
          onChange={event => {
            setBotToken(event.target.value);
            if (refused?.field === "token") setRefused(undefined);
          }}
        />
      </Field>
      <Field
        id={secretId}
        label="Signing secret"
        error={secretError}
        help={<>In the app, under <strong>Basic Information</strong>. It lets camelRun check that messages come from Slack.</>}
      >
        <Input
          id={secretId}
          type="password"
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          value={signingSecret}
          {...invalidProps(secretError, secretId)}
          onChange={event => {
            setSigningSecret(event.target.value);
            if (refused?.field === "secret") setRefused(undefined);
          }}
        />
      </Field>
      <div>
        <Button type="submit" disabled={busy}>
          {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}Connect Slack
        </Button>
      </div>
    </form>
  );
}

/**
 * Slack's setup as one checklist that ticks from what the channel has seen: Slack checking the app's address (as the app
 * is made from our link), the keys being accepted, pairing (Only me needs it before it answers anyone), and a first
 * message from a Slack channel (the app is in one).
 */
function SlackChecklist({ channel, events, onConnected, pair, rejecting, onFixKeys }: {
  channel: Channel;
  events?: ChannelEvent[];
  onConnected: (channel: Channel) => void;
  /** Only me: pairing is a step. Its state, and what to show while it's the current one. */
  pair?: { paired: boolean; content: ReactNode };
  /** Slack's requests arrive but fail the signing-secret check. */
  rejecting?: boolean;
  onFixKeys: () => void;
}) {
  const pending = channel.status === "pending_credentials";
  // Made in Slack: Slack checked the app's address. Or the person says so (the check can come late, or not at all).
  const [madeAnyway, setMadeAnyway] = useState(false);
  const made = !pending || madeAnyway || (!!events && slackAppMade(events));
  const paired = !pair || pair.paired;
  const steps: { title: string; state: StepState; body: ReactNode }[] = [
    {
      title: "Create the Slack app",
      state: made ? "done" : "current",
      body: (
        <>
          <p className="text-muted-foreground">
            Our link opens Slack with the app already filled in for this channel. Pick your workspace, create the app, then
            install it to the workspace.
          </p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {channel.installUrl && <ExternalButton href={channel.installUrl}>Create the Slack app</ExternalButton>}
            <button type="button" className="text-foreground cursor-pointer text-[13px]/5 underline underline-offset-4" onClick={() => setMadeAnyway(true)}>
              I've made it
            </button>
          </div>
        </>
      ),
    },
    {
      title: "Connect it",
      state: !pending ? "done" : made ? "current" : "next",
      body: (
        <>
          <p className="text-muted-foreground">
            Paste two values from the app's pages in Slack (find the app at{" "}
            <a href="https://api.slack.com/apps" target="_blank" rel="noreferrer" className="text-foreground inline-flex items-center gap-0.5 underline underline-offset-4">
              your Slack apps<ExternalLink className="size-3" aria-hidden="true" />
            </a>).
          </p>
          <SlackConnect channel={channel} onConnected={onConnected} />
        </>
      ),
    },
    ...(pair ? [{
      title: "Pair with it",
      state: (pending ? "next" : pair.paired ? "done" : "current") as StepState,
      body: pair.content,
    }] : []),
    {
      title: "Invite it to a channel",
      state: !pending && paired ? "current" : "next",
      body: (
        <>
          <p className="text-muted-foreground">
            In Slack, open the channel your team will use and send this message (or type /invite and pick the app). Then
            @mention the app there: it answers in a thread.
          </p>
          <CopyField value={`/invite @${channel.account?.username ?? channel.name}`} copyLabel="Copy the invite command" />
          {rejecting ? (
            <div className="text-foreground grid gap-2">
              <p className="flex items-start gap-1.5">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  Slack's messages are reaching it, but they're turned away: their signature doesn't match the signing
                  secret pasted here. Copy the secret from the app's Basic Information page and paste the keys again.
                </span>
              </p>
              <div><Button size="sm" variant="outline" onClick={onFixKeys}>Paste the keys again</Button></div>
            </div>
          ) : (
            <LiveLine>Waiting for its first message from a Slack channel…</LiveLine>
          )}
        </>
      ),
    },
  ];
  const step = steps.findIndex(item => item.state === "current") + 1;
  // A step done here (Connect Slack's button goes with it): the keyboard moves to the next step's title. A tick that
  // came from Slack only takes focus that was dropped.
  const sectionRef = useRef<HTMLElement>(null);
  const lastStep = useRef(step);
  useEffect(() => {
    if (lastStep.current === step) return;
    lastStep.current = step;
    revealSoon(() => sectionRef.current?.querySelector<HTMLElement>("[data-current-step]"), "nearest", element => {
      const active = document.activeElement;
      if (active && active !== document.body && active.isConnected) return;
      element.focus({ preventScroll: true });
    });
  }, [step]);
  return (
    <section
      ref={sectionRef}
      aria-label="Finish setup in Slack"
      className={cn("bg-card grid gap-3.5 border px-3.5 py-3", (pending || !paired) && "border-l-foreground border-l-3")}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <h3 className="text-[13px]/5 font-medium">Finish setup in Slack</h3>
        <span className="text-muted-foreground text-xs/4 tabular-nums">Step {step} of {steps.length}</span>
      </div>
      <ol className="grid gap-3">
        {steps.map((item, index) => (
          <CheckStep key={item.title} n={index + 1} title={item.title} state={item.state}>{item.body}</CheckStep>
        ))}
      </ol>
    </section>
  );
}

// ---- reconnect a channel its platform turned off

/**
 * A channel Slack or Telegram turned off (the app was uninstalled, its token revoked) comes back with a new bot token.
 * The API takes a channel's credentials whole, so Slack's signing secret goes with the token.
 */
function ReconnectDialog({ channel, reason, onClose, onReconnected }: {
  channel: Channel;
  /** "signature": the channel is on, but Slack's requests fail the signing-secret check. */
  reason?: "signature";
  onClose: () => void;
  onReconnected: (channel: Channel) => void;
}) {
  const slack = channel.adapter === "slack";
  const tokenRef = useRef<HTMLInputElement>(null);
  const [botToken, setBotToken] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  // What the API said when it refused them, shown beside the field it's about.
  const [refused, setRefused] = useState<{ field: "token" | "secret"; message: string }>();
  const tokenId = `reconnect-token-${channel.id}`;
  const secretId = `reconnect-secret-${channel.id}`;
  const tokenMissing = !botToken.trim();
  const secretMissing = slack && !signingSecret.trim();
  const tokenError = checked && tokenMissing
    ? slack ? "Paste the new bot token. It starts with xoxb-." : "Paste the new bot token from @BotFather."
    : refused?.field === "token" ? refused.message : undefined;
  const secretError = checked && secretMissing ? "Paste the app's signing secret." : refused?.field === "secret" ? refused.message : undefined;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    setChecked(true);
    setRefused(undefined);
    if (tokenMissing || secretMissing) {
      revealFirstInvalid(form);
      return;
    }
    setBusy(true);
    try {
      const credentials = slack ? { botToken: botToken.trim(), signingSecret: signingSecret.trim() } : { botToken: botToken.trim() };
      onReconnected(await api<Channel>(channelPath(channel.id), { method: "PATCH", body: { credentials } }));
    } catch (caught) {
      const message = (caught as Error).message;
      setRefused({ field: /signingSecret|signing secret/i.test(message) ? "secret" : "token", message });
      revealFirstInvalid(form);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent mobile="sheet" initialFocus={tokenRef}>
        <form onSubmit={submit} noValidate className="grid gap-5">
          <DialogHeader>
            <DialogTitle>{reason === "signature" ? `Paste ${channel.name}'s Slack keys again` : `Reconnect ${channel.name} to ${slack ? "Slack" : "Telegram"}`}</DialogTitle>
            <DialogDescription>
              {reason === "signature"
                ? "Slack's messages reach this channel, but their signature doesn't match its signing secret. Copy the bot token and the signing secret from your app's pages in Slack, and paste both here."
                : slack
                  ? "Slack stopped accepting this channel's bot token. Reinstall your app from its page in Slack, then paste the new bot token and signing secret here."
                  : "Telegram stopped accepting this channel's bot token. Get a new one from BotFather, then paste it here."}
            </DialogDescription>
          </DialogHeader>
          {/* The app's own page, not the manifest link: that would make a second app. */}
          {slack && <div><ExternalButton href="https://api.slack.com/apps" variant="outline">Open your Slack apps</ExternalButton></div>}
          <Field
            id={tokenId}
            label="Bot token"
            error={tokenError}
            help={slack
              ? <>In the app, under <strong className="font-medium">OAuth &amp; Permissions</strong>{reason === "signature" ? "" : ", after you reinstall it"}.</>
              : <>Send <code className="text-foreground font-mono">/token</code> to {botFather} and pick this bot.</>}
          >
            <Input
              ref={tokenRef}
              id={tokenId}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={slack ? "xoxb-…" : "123456789:AA…"}
              className="font-mono"
              value={botToken}
              {...invalidProps(tokenError, tokenId)}
              onChange={event => {
                setBotToken(event.target.value);
                if (refused?.field === "token") setRefused(undefined);
              }}
            />
          </Field>
          {slack && (
            <Field id={secretId} label="Signing secret" error={secretError} help={<>In the app, under <strong className="font-medium">Basic Information</strong>.</>}>
              <Input
                id={secretId}
                type="password"
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                value={signingSecret}
                {...invalidProps(secretError, secretId)}
                onChange={event => {
                  setSigningSecret(event.target.value);
                  if (refused?.field === "secret") setRefused(undefined);
                }}
              />
            </Field>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy}>
              {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}{reason === "signature" ? "Save the keys" : "Reconnect"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---- how to use an HTTP channel (or an older webhook row)

function SigningHelp({ url }: { url: string }) {
  const code = `import { createHmac } from "node:crypto";

// Sign the exact body you send, with this channel's signing secret.
const body = JSON.stringify({ text: "Where is order 1042?", threadId: "customer-81" });
const signature = createHmac("sha256", process.env.CHANNEL_SECRET).update(body).digest("hex");

await fetch("${url}", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-CamelRun-Signature": signature },
  body,
});`;
  return (
    <Disclosure title="Sign requests instead of sending your API key">
      <p className="text-muted-foreground text-[13px]/5">
        For a service that can't hold your API key. It works if the channel has a signing secret: put a SHA-256 signature of the body in an <code className="text-foreground font-mono text-xs">X-CamelRun-Signature</code> header.
      </p>
      <CodeBlock code={code} filename="send.ts" language="typescript" />
    </Disclosure>
  );
}

/** How to send an HTTP channel (or an older email webhook) messages: three steps. */
function HttpSteps({ channel, url }: { channel: Channel; url: string }) {
  const email = channel.kind === "email";
  const perUser = channel.scope === "user";
  const reply = channel.outboundUrl;
  const example = email
    ? `URL=${url}

curl -X POST "$URL" \\
  -H "Authorization: Bearer $CAMELRUN_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "from": "ada@example.com",
    "subject": "Charged twice",
    "text": "Hi, I was charged twice for November.",
    "threadId": "<first-message-id@example.com>"
  }'`
    : `URL=${url}

curl -X POST "$URL" \\
  -H "Authorization: Bearer $CAMELRUN_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"text": "Where is order 1042?", ${perUser ? '"endUser": "customer-81"' : '"threadId": "customer-81"'}}'`;
  return (
    <>
      <Steps>
        <Step n={1}>
          <p>{email ? "Post each email as JSON:" : "Post a message as JSON:"}</p>
          <CodeBlock code={example} language="curl" />
        </Step>
        <Step n={2}>
          <p>
            {perUser
              ? <>Each <code>endUser</code> gets an agent of their own, which remembers them.</>
              : <>Messages with the same <code>threadId</code> go to the same agent, which remembers the conversation.</>}
            {email
              ? " Use one per email thread, such as the first message's Message-ID."
              : perUser ? "" : " Leave it out and every message goes to one shared agent."}
          </p>
        </Step>
        <Step n={3}>
          <p>
            The response waits for the run and includes the agent's <code>reply</code>.
            {!isLegacyChannel(channel) && <> Add <code>?stream=1</code> to get the reply as it's written.</>}
            {reply
              ? <> Each reply is also posted to your reply URL as JSON{email ? ", for you to send as an email." : "."}</>
              : email ? " Send it to the person as an email." : ""}
          </p>
        </Step>
      </Steps>
      <SigningHelp url={url} />
    </>
  );
}

/** An older Slack webhook row: point Slack's events at it, then say hello. */
function SlackWebhookSteps() {
  return (
    <Steps>
      <Step n={1}>
        <p>
          In your Slack app, open <strong>Event Subscriptions</strong>, turn events on and paste the request URL above; Slack
          checks it straight away. Under <strong>Subscribe to bot events</strong>, add <code>app_mention</code> and save.
        </p>
      </Step>
      <Step n={2}>
        <p>In Slack, invite the app to the channel its incoming webhook posts to (<code>/invite @your-app</code>), then mention it. It answers in a thread under your message.</p>
      </Step>
    </Steps>
  );
}

function CantDoYet({ channel }: { channel: Channel }) {
  const key = isLegacyChannel(channel) ? `legacy-${channel.kind}` : channel.adapter!;
  const limits = LIMITS[key];
  if (!limits) return null;
  return (
    <Disclosure title="What this channel can't do yet" reveal>
      <ul className="text-muted-foreground grid list-disc gap-1.5 pl-4 text-[13px]/5">
        {limits.map(limit => <li key={limit}>{limit}</li>)}
      </ul>
    </Disclosure>
  );
}

// ---- test it

function TestPanel({ channel, onTested }: { channel: Channel; onTested: () => void }) {
  const [text, setText] = useState("");
  const [result, setResult] = useState<ChannelTestResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const id = `test-${channel.id}`;
  const platform = platformOf(channel);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      setResult(await api<ChannelTestResult>(`${channelPath(channel.id)}/test`, { method: "POST", body: { text } }));
      onTested();
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby={`${id}-title`} className="grid gap-3">
      <div className="grid gap-1">
        <h3 id={`${id}-title`} className="text-[13px]/5 font-medium">Send a test message</h3>
        <p className="text-muted-foreground text-[13px]/5 text-pretty">
          Runs this channel's agent on a private test conversation. {platform ? `Nothing is sent to ${platform}.` : "Nothing is sent out."}
        </p>
      </div>
      <form onSubmit={submit} className="grid gap-3">
        <ErrorAlert error={error} title="The test didn't run" className="mb-0" />
        <Label htmlFor={id} className="sr-only">Test message</Label>
        <Textarea id={id} rows={2} placeholder="Write what someone might send…" value={text} onChange={event => setText(event.target.value)} />
        <div>
          <Button type="submit" variant="outline" disabled={!text.trim()} aria-busy={busy || undefined}>
            {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}Send test
          </Button>
        </div>
      </form>
      {result && (
        <div className="bg-card grid gap-2 border p-3.5" aria-live="polite">
          <div className="text-muted-foreground flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs/4">
            <Status status={runStatus(result.status)} className="text-xs" />
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">{formatDuration(result.ms)}</span>
            {result.agentId && (
              <>
                <span aria-hidden="true">·</span>
                <Link to={`agents/${encodeURIComponent(result.agentId)}/runs?run=${encodeURIComponent(result.runId)}`} className="text-foreground underline-offset-4 hover:underline">
                  Open run
                </Link>
              </>
            )}
          </div>
          {result.reply ? <AgentMarkdown text={result.reply} /> : <p className="text-muted-foreground text-[13px]/5">No reply text.</p>}
        </div>
      )}
    </section>
  );
}

// ---- what happened: one row per message

type EventsResponse = { events: ChannelEvent[]; undelivered: ChannelUndeliveredPart[] };

const eventsPath = (channel: Channel) => `${channelPath(channel.id)}/events?limit=100`;

/**
 * Where a message came from, in words, numbered per conversation so two people (or two Slack channels) read apart. The
 * platform's own id goes in a tooltip; the log doesn't name senders or channels.
 */
function conversationPlace(channel: Channel, conversation: string | null, n?: number): { words: string; mono?: boolean; id?: string } {
  const nth = n ? ` ${n}` : "";
  if (!conversation) return { words: channel.adapter === "http" || isLegacyChannel(channel) ? "A request" : "A message" };
  if (channel.adapter === "telegram") {
    return /^\d+$/.test(conversation)
      ? { words: `Person${nth} · direct message`, id: `Telegram user ${conversation}` }
      : { words: `Group chat${nth}`, id: `Telegram chat ${conversation}` };
  }
  if (kindOf(channel) === "slack" && !isLegacyChannel(channel)) {
    if (conversation.startsWith("D")) return { words: `Person${nth} · direct message`, id: `Slack conversation ${conversation}` };
    if (conversation.startsWith("G")) return { words: `Private channel${nth}`, id: `Slack channel ${conversation}` };
    return { words: `Slack channel${nth}`, id: `Slack channel ${conversation}` };
  }
  if (channel.adapter === "email") return { words: `Email thread${nth}`, id: `Thread ${conversation}` };
  // HTTP: the ids your own server sent, so they're shown as they are.
  if (conversation === "shared") return { words: "Shared conversation" };
  if (conversation.startsWith("u_")) return { words: conversation.slice(2), mono: true, id: "endUser" };
  return { words: conversation, mono: true, id: "threadId" };
}

/** The kind of place a conversation is, for numbering: people, groups, channels and threads each count from 1. */
function placeKind(channel: Channel, conversation: string) {
  if (channel.adapter === "telegram") return /^\d+$/.test(conversation) ? "person" : "group";
  if (channel.adapter === "slack") return conversation.startsWith("D") ? "person" : conversation.startsWith("G") ? "private" : "channel";
  return channel.adapter === "email" ? "thread" : undefined;
}

/** A limit's name from the event log, in words. */
function limitWords(channel: Channel, which: string | null) {
  const limits = channel.limits;
  if (which === "s1m") return `They sent more than ${limits?.perSenderPerMinute ?? "the allowed number of"} messages in a minute.`;
  if (which === "s1d") return `They sent more than ${limits?.perSenderPerDay ?? "the allowed number of"} messages in a day.`;
  if (which === "c1d") return limits?.perChannelPerDay ? `The channel took its ${limits.perChannelPerDay} messages for the day.` : "The channel took all its messages for the day.";
  return "It was over one of the channel's limits.";
}

/** Why someone was turned away, in plain words. */
function deniedWords(channel: Channel, reason: string | null) {
  switch (reason) {
    case "not_owner": return "Only the account that paired can use it.";
    case "not_paired": return "Nobody has paired yet, so it answers no one.";
    case "not_on_allowlist": return "They aren't on the allowlist.";
    case "outside_workspace": return channel.adapter === "email" ? "Their address is outside your domain." : "They're outside the workspace.";
    case "unverified_sender": return "Their address couldn't be confirmed, so it could be anyone.";
    default: return "Who can use it doesn't include them.";
  }
}

/** Why a reply didn't arrive, in plain words. */
function undeliveredWords(channel: Channel, row: Extract<ActivityRow, { kind: "message" }>) {
  const platform = platformOf(channel) ?? (channel.adapter === "email" ? "The mail service" : "The other side");
  const tries = row.attempts && row.attempts > 1 ? ` after ${row.attempts} tries` : "";
  if (row.undeliveredState === "uncertain") {
    return "We can't confirm it arrived: the connection dropped while it was being sent. It may still have, so it isn't sent again and nobody gets it twice.";
  }
  const detail = row.detail ?? "";
  if (/RECIPIENT|550|mailbox/i.test(detail)) return `The recipient's mail server refused it${tries}.`;
  if (/blocked|forbidden|403/i.test(detail)) return `${platform} refused it: the person blocked the ${thingOf(kindOf(channel))}.`;
  if (/not_in_channel|channel_not_found|chat not found/i.test(detail)) return `${platform} refused it: the ${thingOf(kindOf(channel))} can't post there anymore.`;
  if (/429|rate|too many/i.test(detail)) return `${platform} was busy, and retrying stopped${tries}.`;
  return `${platform} refused it${tries}.`;
}

/** A run's error code in words: "model_error" → "a model error". */
const codeWords = (code: string) => (code === "model_error" ? "a model error" : code.replace(/[_-]+/g, " "));

/** A message's outcome as one word: a badge when it needs you, muted words otherwise. */
function OutcomeWord({ row }: { row: Extract<ActivityRow, { kind: "message" }> }) {
  switch (row.outcome) {
    case "delivered": return <Word>Delivered</Word>;
    case "not_delivered": return <StatusBadge tone="destructive">Not delivered</StatusBadge>;
    case "running": return <StatusBadge tone="live">Running</StatusBadge>;
    case "needs_input": return <StatusBadge tone="attention">Needs input</StatusBadge>;
    case "replying": return <Word>Replying</Word>;
    case "no_reply": return <Word>No reply</Word>;
    case "run_failed": return <StatusBadge tone="destructive">Failed</StatusBadge>;
    case "answered": return <Word>Answered</Word>;
    case "started": return <Word>Started</Word>;
    case "not_allowed": return <Word>Not allowed</Word>;
    case "over_limit": return <Word>Over a limit</Word>;
    case "context": return <Word>Read as context</Word>;
    case "refused": return <Word>Refused</Word>;
    default: return <Word>Waiting</Word>;
  }
}

function Word({ children }: { children: string }) {
  return <span className="text-muted-foreground text-[13px]/5 whitespace-nowrap">{children}</span>;
}

/** Why a message ended as it did, in a sentence under it (visible everywhere: no hover needed, on a phone too). */
function outcomeReason(channel: Channel, row: Extract<ActivityRow, { kind: "message" }>): string | undefined {
  const http = channel.adapter === "http" || isLegacyChannel(channel);
  switch (row.outcome) {
    case "not_delivered": return undeliveredWords(channel, row);
    case "needs_input": return "The agent asked a question or for an approval, and is waiting for the answer.";
    case "no_reply": return "The agent finished without a reply, or the run was stopped.";
    case "started": return "It started a run. The request didn't wait for the reply, so open the conversation to see it.";
    case "run_failed": {
      const code = row.detail?.split(":")[0];
      return http ? "The run failed, and the request got the error." : `The agent couldn't finish${code ? ` (${codeWords(code)})` : ""}. The sender was told.`;
    }
    case "not_allowed": return deniedWords(channel, row.detail);
    case "over_limit": return row.detail === "c1d"
      ? `${limitWords(channel, row.detail)} The first sender over it was told; the rest are ignored until it resets.`
      : `${limitWords(channel, row.detail)} They were told once, then ignored until it reset.`;
    case "context": return "A message in a thread the agent is in, not addressed to it. The agent reads it with the next one that is.";
    case "refused": {
      const detail = row.detail ?? "";
      return detail.startsWith("disabled") ? "The channel was off." : detail === "pending_credentials" ? "It wasn't connected yet."
        : /signature/.test(detail) ? "The request's signature didn't match." : "The request was refused.";
    }
    default: return undefined;
  }
}

const SETTINGS_WORDS: Record<string, string> = {
  added: "Channel added",
  connected: "Connected to Slack",
  turned_on: "Turned on",
  turned_off: "Turned off",
  reconnected: "Reconnected",
  changed: "Settings changed",
};

function settingsWords(channel: Channel, row: Extract<ActivityRow, { kind: "settings" }>) {
  if (row.change !== "disconnected") return SETTINGS_WORDS[row.change] ?? "Settings changed";
  if (row.detail === "app_uninstalled") return "Slack disconnected it: the app was uninstalled";
  if (row.detail === "credential_revoked") return `${platformOf(channel) ?? "The platform"} stopped accepting its bot token`;
  return `${platformOf(channel) ?? "The platform"} turned it off`;
}

/**
 * Lets someone the channel turned away in. Only Telegram private chats can: their chat id is the sender's user id,
 * which the allowlist takes. Slack and email logs don't name the sender.
 */
function allowableSender(channel: Channel, row: ActivityRow): string | undefined {
  if (row.kind !== "message" || row.outcome !== "not_allowed" || channel.adapter !== "telegram") return undefined;
  if (!row.conversation || !/^\d+$/.test(row.conversation)) return undefined;
  if (row.detail === "unverified_sender" || channel.access?.mode === "anyone") return undefined;
  return row.conversation;
}

function ActivityList({ channel, refresh, showUndelivered, onChanged }: {
  channel: Channel;
  /** Bumped after a test: read again now. */
  refresh: number;
  /** Bumped by the undelivered alert's Show: scroll to the first reply that didn't arrive. */
  showUndelivered: number;
  onChanged: () => void;
}) {
  // Re-read every 10 seconds while it's open (this list unmounts when the section closes), and right after a test.
  const res = useApi<EventsResponse>(eventsPath(channel), 10_000);
  const [shown, setShown] = useState(20);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [allowing, setAllowing] = useState<{ sender: string; at: number }>();
  const [allowed, setAllowed] = useState<string[]>([]);
  const [allowedNote, setAllowedNote] = useState<string>();
  const [error, setError] = useState<string>();
  const first = useRef(true);
  const listRef = useRef<HTMLUListElement>(null);

  const { reload } = res;
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    void reload();
  }, [refresh, reload]);

  const rows = useMemo(
    () => (res.data ? activityRows(channel, res.data.events, res.data.undelivered) : undefined),
    [channel, res.data],
  );
  const visible = useMemo(() => rows?.slice(0, shown), [rows, shown]);

  // Each conversation's number, by the order they first appear (oldest first), per kind of place.
  const numbers = useMemo(() => {
    const out = new Map<string, number>();
    const counts = new Map<string, number>();
    for (const row of [...(rows ?? [])].reverse()) {
      if ((row.kind !== "message" && row.kind !== "proactive") || !row.conversation || out.has(row.conversation)) continue;
      const kind = placeKind(channel, row.conversation);
      if (!kind) continue;
      const n = (counts.get(kind) ?? 0) + 1;
      counts.set(kind, n);
      out.set(row.conversation, n);
    }
    return out;
  }, [channel, rows]);

  // Which agent each row's run lives on, where the log makes that certain (`rowAgentKey`). Worked out once per read.
  useEffect(() => {
    if (!visible?.length) return;
    let cancelled = false;
    void (async () => {
      const next: Record<string, string> = {};
      for (const row of visible) {
        try {
          const key = await rowAgentKey(channel, row);
          if (key) next[row.key] = key;
        } catch {
          // No hashing here (an old browser): the row just has no link.
        }
      }
      if (!cancelled) setKeys(current => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
    })();
    return () => { cancelled = true; };
  }, [channel, visible]);

  // "Show" from the alert: once the rows are in, bring the first reply that didn't arrive into view.
  const firstUndelivered = rows?.findIndex(row => row.kind === "message" && row.outcome === "not_delivered") ?? -1;
  useEffect(() => {
    if (!showUndelivered || firstUndelivered < 0) return;
    if (firstUndelivered >= shown) setShown(firstUndelivered + 1);
    revealSoon(() => listRef.current?.querySelector<HTMLElement>("[data-undelivered]"), "center");
    // Only a new Show (or the rows arriving for it) scrolls.
  }, [showUndelivered, firstUndelivered >= 0]);

  const listed = new Set([...(channel.access?.allow ?? []), ...allowed].map(entry => entry.toLowerCase()));

  async function allow(sender: string) {
    setError(undefined);
    // The list as this sheet last read it, plus everyone allowed here since (a read may not have landed yet).
    const modeChanges = channel.access?.mode !== "allowlist" && allowed.length === 0;
    try {
      const current = channel.access?.allow ?? [];
      await api(channelPath(channel.id), {
        method: "PATCH",
        body: { access: { mode: "allowlist", allow: [...new Set([...current, ...allowed, sender])] } },
      });
      setAllowed(list => [...list, sender]);
      setAllowedNote(modeChanges
        ? "Allowed. Who can use it is now Allowlist: you, and the people on it."
        : "Allowed. They're on the allowlist now.");
      revealSoon(() => document.getElementById(`allowed-${channel.id}`), "nearest", element => element.focus({ preventScroll: true }));
      onChanged();
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  function runLink(row: ActivityRow) {
    const agent = keys[row.key];
    if (!agent) return null;
    const runId = row.kind === "message" || row.kind === "test" ? row.runId : null;
    if (!runId && !(row.kind === "message" && (row.outcome === "answered" || row.outcome === "run_failed" || row.outcome === "no_reply" || row.outcome === "running" || row.outcome === "started"))) return null;
    const to = `agents/${encodeURIComponent(agent)}/runs${runId ? `?run=${encodeURIComponent(runId)}` : ""}`;
    return (
      <Link to={to} className="text-foreground inline-flex shrink-0 items-center gap-0.5 underline-offset-4 hover:underline">
        {runId ? "Open run" : "Open conversation"}<ArrowRight className="size-3" aria-hidden="true" />
      </Link>
    );
  }

  function title(row: ActivityRow) {
    switch (row.kind) {
      case "message":
      case "proactive": {
        const place = conversationPlace(channel, row.conversation, row.conversation ? numbers.get(row.conversation) : undefined);
        const words = row.kind === "proactive" ? `Message it sent first · ${place.words}` : place.words;
        const text = <span className={cn(place.mono && "font-mono text-xs/5")}>{words}</span>;
        if (!place.id) return text;
        return (
          <Tooltip>
            <TooltipTrigger delay={300} render={<span />} className="cursor-default">{text}</TooltipTrigger>
            <TooltipContent side="top">{place.mono ? `${place.id}: ${place.words}` : place.id}</TooltipContent>
          </Tooltip>
        );
      }
      case "test": return "Test from the console";
      case "pairing": return "Pairing message";
      case "answer": return "Answer to the agent's question";
      case "settings": return settingsWords(channel, row);
    }
  }

  /** The word on the right, and the sentence under the row that says why (when there's something to say). */
  function outcome(row: ActivityRow): { word: ReactNode; reason?: string } {
    switch (row.kind) {
      case "message": {
        const sender = allowableSender(channel, row);
        if (sender && listed.has(sender.toLowerCase())) return { word: <Word>Allowed</Word>, reason: "They're on the allowlist now." };
        return { word: <OutcomeWord row={row} />, reason: outcomeReason(channel, row) };
      }
      case "test": return { word: <Status status={runStatus(row.status as ChannelTestResult["status"])} /> };
      case "pairing":
        return row.result === "paired" ? { word: <Word>Paired</Word> }
          : row.result === "wrong_code" ? { word: <Word>Wrong code</Word>, reason: "The code was wrong, used or expired." }
          : { word: <Word>Not confirmed</Word>, reason: "The sender couldn't be confirmed, so the code wasn't accepted." };
      case "proactive":
        return row.outcome === "delivered" ? { word: <Word>Delivered</Word> }
          : row.outcome === "queued" ? { word: <Word>Sending</Word> }
          : { word: <StatusBadge tone="destructive">Not delivered</StatusBadge>, reason: `${platformOf(channel) ?? "The other side"} refused it.` };
      case "answer":
        return row.result === "answered" ? { word: <Word>Answered</Word> }
          : { word: <Word>Refused</Word>, reason: "Only the person who asked, the owner or an approver can answer." };
      case "settings": return { word: null };
    }
  }

  return (
    <>
      <p className="text-muted-foreground text-[13px]/5 text-pretty">
        Recent messages and what happened to each. It never keeps what was said: open a run to read it.
      </p>
      <ErrorAlert error={res.error} title="Activity didn't load" className="mb-0" />
      <ErrorAlert error={error} title="They weren't allowed" className="mb-0" />
      {allowedNote && <DoneLine id={`allowed-${channel.id}`}>{allowedNote}</DoneLine>}
      {!visible ? (
        res.error ? null : <Skeleton className="h-24 w-full" />
      ) : visible.length === 0 ? (
        <p className="text-muted-foreground text-[13px]/5">Nothing yet. Messages show up here as they arrive.</p>
      ) : (
        <ul ref={listRef} className="divide-y border-y" aria-label="Activity">
          {visible.map((row, index) => {
            const sender = allowableSender(channel, row);
            const canAllow = sender && !listed.has(sender.toLowerCase());
            const link = runLink(row);
            const { word, reason } = outcome(row);
            return (
              <li
                key={row.key}
                data-undelivered={index === firstUndelivered ? "" : undefined}
                className="grid min-h-11 scroll-my-6 gap-1 py-2.5"
              >
                <div className="flex items-start justify-between gap-3">
                  <p className={cn("min-w-0 text-[13px]/5", row.kind === "settings" && "text-muted-foreground")}>{title(row)}</p>
                  <div className="flex shrink-0 items-center gap-3 pt-px">
                    {word}
                    <RelativeTime value={row.at} className="text-muted-foreground w-14 text-right text-xs/5" />
                  </div>
                </div>
                {(reason || link || canAllow) && (
                  <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs/4">
                    {reason && <span className="min-w-0 text-pretty">{reason}</span>}
                    {link}
                    {canAllow && (
                      <Button size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={() => setAllowing({ sender: sender!, at: row.at })}>
                        Allow
                      </Button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {rows && rows.length > shown && (
        <div><Button size="sm" variant="outline" onClick={() => setShown(count => count + 20)}>Show more</Button></div>
      )}
      <AlertDialog open={!!allowing} onOpenChange={open => { if (!open) setAllowing(undefined); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Allow this person?</AlertDialogTitle>
            <AlertDialogDescription>
              Telegram user <span className="text-foreground font-mono">{allowing?.sender}</span> wrote at {allowing ? formatDateTime(allowing.at) : ""}.
              Only allow someone you asked to message the bot: the bot answers them from their next message, on your credit.
              {channel.access?.mode !== "allowlist" && " Who can use it changes from Only me to Allowlist: you, and the people on the list."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => { if (allowing) void allow(allowing.sender); }}>Allow</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

// ---- a channel, top to bottom

type ChannelDetail = Channel & { summary?: ChannelSummary };

/** What the sheet of a channel made just now adds: the copied setup, and the older channel it replaces. */
export interface JustAdded {
  copied?: { slug: string; skipped: string[] };
  replaces?: Channel;
  /** An HTTP channel made with a signing secret (shown once, a step before). */
  secret?: boolean;
}

/** What opening a channel asks for first: a pairing code, or the Reconnect dialog (from the list's row menu). */
type Intent = "pair" | "reconnect";

/**
 * One channel's sheet contents (header, body, footer), inside a `SheetContent` its opener owns: the list's sheet, or
 * the Add channel sheet once the channel exists, so that sheet never slides out and back in.
 */
function ChannelView({ listed, pairing, onPairing, created, intent, notice, onClose, onEdit, onDelete, onNewSlack, onChanged }: {
  listed: Channel;
  /** A code made for it while this page is open (kept across closing and opening its sheet). */
  pairing?: HeldCode;
  onPairing: (pairing: HeldCode | undefined) => void;
  created?: JustAdded;
  intent?: Intent;
  /** What just worked before this sheet opened (Edit's save), said under the alert. */
  notice?: string;
  onClose: () => void;
  onEdit: (channel: Channel) => void;
  onDelete: (channel: Channel) => void;
  onNewSlack: (from: Channel) => void;
  /** Something changed here: the list reads again. */
  onChanged: () => void;
}) {
  const [local, setLocal] = useState<Channel>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [reconnecting, setReconnecting] = useState(false);
  // Slack's requests fail the signing-secret check: the same dialog, to paste the app's keys again.
  const [fixingKeys, setFixingKeys] = useState(false);
  // Opened from the list's "Reconnect": the dialog opens once the sheet has focus, so closing it returns there (not to
  // the list behind the sheet).
  useEffect(() => {
    if (intent !== "reconnect") return;
    const timer = setTimeout(() => setReconnecting(true), 150);
    return () => clearTimeout(timer);
  }, [intent]);
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState<string>();
  const [repairing, setRepairing] = useState(false);
  const [justPaired, setJustPaired] = useState<string>();
  const [activityOpen, setActivityOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);
  // What just worked here (turned on, reconnected, Slack's first message), said once under the alert.
  const [justDone, setJustDone] = useState<string | undefined>(notice);
  // Bumped by the undelivered alert's Show: Activity scrolls to the first reply that didn't arrive.
  const [showUndelivered, setShowUndelivered] = useState(0);
  /** The line that says what just worked takes focus, so a keyboard isn't left on a button that went away. */
  const focusDone = (onlyIfLost = false) => revealSoon(() => document.getElementById(`done-${listed.id}`), "nearest", element => {
    // Something that happened elsewhere (a pairing) only takes focus that the change dropped, never focus in use.
    const active = document.activeElement;
    if (onlyIfLost && active && active !== document.body && active.isConnected) return;
    element.focus({ preventScroll: true });
  });

  const live = pairing && pairing.expiresAt > Date.now() ? pairing : undefined;
  const tabVisible = useTabVisible();
  // Holding a code (one this page shows): re-read the channel every 3 seconds until it's used, while the tab is in view.
  const res = useApi<ChannelDetail>(channelPath(listed.id), live && tabVisible ? 3_000 : undefined);
  // When this read arrived, to tell a read made after a code from one made before it.
  const readAt = useMemo(() => (res.data ? Date.now() : 0), [res.data]);
  const channel: Channel = local ?? res.data ?? listed;
  const summary = res.data?.summary;
  const legacy = isLegacyChannel(channel);
  const kind = kindOf(channel);
  const url = inboundUrl(channel);
  const owner = summary?.owner ?? channel.access?.owner ?? null;
  const paired = summary?.paired ?? !!owner;
  const status = channelStatus(channel, paired);
  const unpaired = needsPairing(channel, paired);
  const pending = channel.status === "pending_credentials";
  const undelivered = (summary?.uncertain ?? 0) + (summary?.failed ?? 0);
  const address = emailAddress(channel);
  const credentials = Object.entries(channel.credentials ?? {});
  const fromName = typeof channel.settings?.fromName === "string" ? channel.settings.fromName : undefined;
  const reconnectable = disconnected(channel) && (channel.adapter === "slack" || channel.adapter === "telegram");

  // Slack's checklist ticks from the event log (re-read every 5 seconds while it shows) until people reach the app: a
  // message from a Slack channel, or any conversation besides the owner's pairing DM. Once seen, it's remembered here.
  const slackApp = channel.adapter === "slack" && !legacy && !disconnected(channel) && channel.status !== "disabled";
  const doneKey = `camelrun:slack-setup-done:${listed.id}`;
  const [slackDone, setSlackDone] = useState(() => readFlag(doneKey));
  const reached = !!summary && summary.conversations > (ownerNeeded(channel) && paired ? 1 : 0);
  const watchSlack = slackApp && !slackDone && (pending || (!!summary && !reached));
  const slackEvents = useApi<EventsResponse>(watchSlack ? eventsPath(channel) : undefined, watchSlack && tabVisible ? 5_000 : undefined);
  const channelMessage = !!slackEvents.data && slackChannelMessageSeen(slackEvents.data.events);
  const showSlackChecklist = watchSlack && !channelMessage;
  // Slack's requests arrive but fail the signing-secret check: the keys need pasting again.
  const rejectingSignature = showSlackChecklist && !pending && !!slackEvents.data && slackRejectingSignature(slackEvents.data.events);
  // Finished while this sheet showed the checklist: say it worked, then fold the checklist away.
  const checklistShown = useRef(false);
  if (showSlackChecklist) checklistShown.current = true;
  useEffect(() => {
    if (!slackApp || pending || slackDone || !(channelMessage || reached)) return;
    setSlackDone(true);
    writeFlag(doneKey);
    if (checklistShown.current) setJustDone("It's live in Slack: it answered its first message.");
  }, [slackApp, pending, slackDone, channelMessage, reached, doneKey]);

  // A held code is done with once a read shows it no longer waiting: for a channel nobody had paired, as soon as a read
  // shows an owner; when someone else is pairing in the owner's place, once a read made after the code shows it gone.
  // If this sheet saw it waiting, say so; opened again after it was used, the sheet just shows the paired state.
  const [seen, setSeen] = useState<string>();
  useEffect(() => {
    if (!live || !summary) return;
    if (summary.pairing?.expiresAt === live.expiresAt) {
      setSeen(live.code);
      return;
    }
    const used = live.repair ? readAt > (live.madeAt ?? 0) + 2_000 : summary.paired;
    if (!used) return;
    if (seen === live.code && summary.paired) {
      setJustPaired(summary.owner ? ownerWords(channel, summary.owner) : `your ${platformOf(channel) ?? "own"} account`);
      // The code's panel (and the button in it) goes away: the keyboard lands on the line that says it worked.
      focusDone(true);
    }
    setRepairing(false);
    onPairing(undefined);
    onChanged();
  }, [live, summary, seen, readAt, channel, onPairing, onChanged]);

  async function makeCode() {
    setPairBusy(true);
    setPairError(undefined);
    try {
      const code = await api<ChannelPairing>(`${channelPath(channel.id)}/pair`, { method: "POST" });
      onPairing({ ...code, madeAt: Date.now(), repair: paired });
      setJustPaired(undefined);
      // The button that asked goes away: the keyboard goes to the code.
      revealSoon(() => document.getElementById(`pairing-${channel.id}`), "nearest", element => element.focus({ preventScroll: true }));
    } catch (caught) {
      setPairError((caught as Error).message);
    } finally {
      setPairBusy(false);
    }
  }

  // Opened from the list's "Pair": make the code straight away, unless one is waiting already.
  const asked = useRef(false);
  const detail = res.data;
  useEffect(() => {
    if (intent !== "pair" || asked.current || live || !detail) return;
    asked.current = true;
    if (needsPairing(detail, detail.summary?.paired)) void makeCode();
  });

  /** It changed here (Slack connected, reconnected): show the new channel, keep a code it came with, read it again. */
  function changed(updated: Channel) {
    setLocal(updated);
    const code = heldCode(updated);
    if (code) onPairing(code);
    void res.reload().then(() => setLocal(undefined));
    onChanged();
  }

  async function setStatus(next: "active" | "disabled") {
    setBusy(true);
    setError(undefined);
    try {
      const updated = await api<Channel>(channelPath(channel.id), { method: "PATCH", body: { status: next } });
      // Off, a code can't be used: let it go (turning on makes a new one if nobody is paired).
      if (next === "disabled") onPairing(undefined);
      setJustDone(next === "active"
        ? needsPairing(updated, paired) ? "Turned on. Pair with it, and it answers you." : "Turned on. It answers messages again."
        : undefined);
      changed(updated);
      if (next === "active") focusDone();
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  // ---- the state's one alert, and its one action

  const stale = !live && summary?.pairing;
  const staleLine = stale && !pairBusy && (
    <p>You made a code at {formatDateTime(stale.expiresAt - DAY_MS)} that hasn't been used. Codes are shown only once, so get a new one here.</p>
  );
  // Slack with Only me pairs inside its checklist, as a step; everything else pairs from the alert.
  const pairInChecklist = showSlackChecklist && ownerNeeded(channel);
  const pairStep = pairInChecklist ? {
    paired,
    content: (
      <>
        <p className="text-muted-foreground">{whoPairs(channel, false)}</p>
        {live ? <PairingPanel channel={channel} pairing={live} /> : (
          <div className="grid gap-2">
            {stale && <div className="text-muted-foreground">{staleLine}</div>}
            <div>
              <Button size="sm" disabled={pairBusy} onClick={() => void makeCode()}>
                {pairBusy && <Loader2 data-icon="inline-start" className="animate-spin" />}{stale ? "Get a new code" : "Get a pairing code"}
              </Button>
            </div>
          </div>
        )}
        <ErrorAlert error={pairError} title="No pairing code" className="mb-0" />
      </>
    ),
  } : undefined;

  const pairAlert = unpaired && !pairInChecklist && (
    <div className="grid gap-3">
      <Alert variant="warning">
        <AlertTriangle />
        <AlertTitle>Pair with it to start</AlertTitle>
        <AlertDescription>
          <p>{whoPairs(channel, false)} Until you pair, it answers no one.</p>
          {staleLine}
        </AlertDescription>
        {!live && (
          <AlertAction>
            <Button size="sm" variant="outline" disabled={pairBusy} onClick={() => void makeCode()}>
              {pairBusy && <Loader2 data-icon="inline-start" className="animate-spin" />}{stale ? "Get a new code" : "Pair"}
            </Button>
          </AlertAction>
        )}
      </Alert>
      <ErrorAlert error={pairError} title="No pairing code" className="mb-0" />
      {live && <PairingPanel channel={channel} pairing={live} />}
    </div>
  );

  const failedReplies = summary?.failed ?? 0;
  const alert = cantReply(channel) ? (
    <Alert variant="warning">
      <AlertTriangle />
      <AlertTitle>Replies can't reach Slack</AlertTitle>
      <AlertDescription>This older channel has no incoming webhook, and one can't be added. A new Slack channel replies through your own Slack app.</AlertDescription>
      <AlertAction><Button size="sm" variant="outline" onClick={() => onNewSlack(channel)}><Plus data-icon="inline-start" />New Slack channel</Button></AlertAction>
    </Alert>
  ) : disconnected(channel) ? (
    <Alert variant="warning">
      <AlertTriangle />
      <AlertTitle>
        {channel.statusReason === "app_uninstalled"
          ? "Slack disconnected it: the app was uninstalled"
          : `${platformOf(channel) ?? "The platform"} stopped accepting its bot token`}
      </AlertTitle>
      <AlertDescription>
        {channel.adapter === "slack"
          ? "Reinstall the app in Slack, then paste its new bot token and signing secret to turn it back on."
          : "Get a new token from @BotFather and paste it to turn it back on."}
      </AlertDescription>
      {reconnectable && <AlertAction><Button size="sm" variant="outline" onClick={() => setReconnecting(true)}>Reconnect</Button></AlertAction>}
    </Alert>
  ) : channel.status === "disabled" && !legacy ? (
    <Alert>
      <Power />
      <AlertTitle>It's off</AlertTitle>
      <AlertDescription>{offSentence(channel)}</AlertDescription>
      <AlertAction>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void setStatus("active")}>
          {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}Turn on
        </Button>
      </AlertAction>
    </Alert>
  ) : unpaired && !pairInChecklist ? pairAlert : undelivered > 0 && !pending ? (
    <Alert variant="warning">
      <AlertTriangle />
      <AlertTitle>{undelivered} {undelivered === 1 ? "reply" : "replies"} not delivered</AlertTitle>
      <AlertDescription>
        {failedReplies === 0
          ? `We can't confirm ${undelivered === 1 ? "it" : "they"} arrived. Activity shows which, and why.`
          : "Activity shows which, and why."}
      </AlertDescription>
      <AlertAction>
        <Button size="sm" variant="outline" onClick={() => {
          setActivityOpen(true);
          setShowUndelivered(count => count + 1);
        }}>
          Show
        </Button>
      </AlertAction>
    </Alert>
  ) : null;

  // ---- the line under it, when something just worked

  const just = justPaired ? <DoneLine id={`done-${channel.id}`}>Paired with {justPaired}. It's ready.</DoneLine>
    : justDone ? <DoneLine id={`done-${channel.id}`}>{justDone}</DoneLine>
    : created && status.label === "Ready" && !showSlackChecklist ? (
      <DoneLine>
        {channel.access?.mode === "anyone" && pairs({ ...channel, access: undefined })
          ? "Added. Anyone can message it now, so there's nothing to pair."
          : channel.access?.mode === "allowlist" ? `Added. It's ready for the ${channel.adapter === "email" ? "addresses" : "people"} you listed.`
          : channel.access?.mode === "workspace" && channel.adapter === "slack" ? "Added. Everyone in the workspace can use it."
          : "Added. It's ready."}
      </DoneLine>
    ) : null;

  // ---- where people reach it

  const reach = channel.adapter === "telegram" ? (
    botLink(channel) && <CopyField label="Bot link" value={botLink(channel)!} copyLabel="Copy bot link" help="People open this link in Telegram to message the bot." />
  ) : channel.adapter === "email" && address ? (
    <CopyField label="Address" value={address} help={emailReachHelp(channel, ownerDomain(owner))} />
  ) : channel.adapter === "slack" ? (
    channel.status === "active" && channel.account?.team ? (
      <div className="grid gap-1">
        <span className="text-[13px]/5 font-medium">In Slack</span>
        <p className="text-muted-foreground text-[13px]/5 text-pretty">{slackReachLine(channel, channel.account.team)}</p>
      </div>
    ) : null
  ) : kind === "slack" ? (
    <CopyField label="Request URL" value={url} help="Slack sends each @mention here." />
  ) : (
    <CopyField
      label="URL"
      value={url}
      help={created?.secret
        ? "Requests need your API key, or a signature made with the secret you just copied. Keep both on your server."
        : created?.secret === false
          ? "It has no signing secret, so anyone who has this URL can start runs on your account. Keep it private, or add a new channel with a secret."
          : "Requests need your API key, or a signature if the channel has a signing secret. Keep it on your server."}
    />
  );

  // ---- details: what's rarely needed, folded once it's ready

  // Open for a state that needs you: decided when the sheet opens, and once more when the channel is first read (the
  // list may be behind), never on every change after. Once the person opens or closes it, their choice stands.
  const detailsKey = res.data ? "read" : "listed";
  const detailsOpen = useRef({ key: "", open: false });
  if (detailsOpen.current.key !== detailsKey) detailsOpen.current = { key: detailsKey, open: status.label !== "Ready" && !pending };
  const [detailsChoice, setDetailsChoice] = useState<boolean>();

  // Pairing matters where it decides who gets in: Only me, My domain, and (for you) an allowlist. Slack's workspace mode
  // lets the workspace in, so it isn't talked about there.
  const pairingMatters = ownerNeeded(channel) || pairingOptional(channel);
  const pairingInDetails = !unpaired && pairingMatters && channel.status === "active";
  const accessWords = channel.access && (() => {
    const mode = channel.access.mode;
    if (mode === "workspace" && channel.adapter === "email") return `My domain · ${ownerDomain(owner) ?? "set when you pair"}`;
    if (mode === "workspace" && channel.adapter === "slack") return `Workspace · everyone in ${channel.account?.team ?? "it"}`;
    return accessSummary(channel);
  })();
  const details = (
    <dl className="grid grid-cols-[8.5rem_minmax(0,1fr)] gap-x-4 gap-y-2.5 text-[13px]/5">
      <dt className="text-muted-foreground">Answers with</dt>
      <dd className="min-w-0">
        {channel.definition
          ? <RefLink to={`definitions?edit=${encodeURIComponent(channel.definition)}`}>{channel.definition}</RefLink>
          : <span>No definition <span className="text-muted-foreground">(default model, no instructions)</span></span>}
      </dd>
      {channel.access && kind !== "http" && !legacy && (
        <>
          <dt className="text-muted-foreground">Who can use it</dt>
          <dd className="grid min-w-0 gap-1">
            <span>
              {accessWords}
              {pairingMatters && (paired ? <span className="text-muted-foreground"> · paired with {owner ? ownerWords(channel, owner) : "you"}</span>
                : ownerNeeded(channel) ? <span className="text-muted-foreground"> · not paired</span> : null)}
            </span>
            {(channel.access.mode === "allowlist" || extraAllowed(channel).length > 0) && channel.access.allow.length > 0 && (
              <Tooltip>
                <TooltipTrigger delay={300} render={<span tabIndex={0} />} className="text-muted-foreground block cursor-default truncate font-mono text-xs/5 outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  {channel.access.allow.join(", ")}
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-72 font-mono text-xs">{channel.access.allow.join(", ")}</TooltipContent>
              </Tooltip>
            )}
            {pairingInDetails && !live && (
              <span>
                <button type="button" className="text-foreground cursor-pointer text-[13px]/5 underline underline-offset-4 disabled:opacity-50" disabled={pairBusy} onClick={() => {
                  setRepairing(paired);
                  void makeCode();
                }}>
                  {paired ? "Let someone else pair" : "Pair, to use it yourself"}
                </button>
              </span>
            )}
          </dd>
        </>
      )}
      {channel.scope && (
        <>
          <dt className="text-muted-foreground">Conversations</dt>
          <dd className="min-w-0">
            {scopeLabel(channel.scope)}
            {summary && (
              <span className="text-muted-foreground"> · {summary.conversations ? `${summary.conversations.toLocaleString("en-US")} so far` : "none yet"}</span>
            )}
          </dd>
        </>
      )}
      {channel.limits && !legacy && (
        <>
          <dt className="text-muted-foreground">Limits</dt>
          <dd className="min-w-0">{limitsLine(channel.limits)}</dd>
        </>
      )}
      {channel.adapter === "slack" && channel.account?.team && channel.access?.mode !== "workspace" && (
        <>
          <dt className="text-muted-foreground">Workspace</dt>
          <dd className="min-w-0 truncate">{channel.account.team}</dd>
        </>
      )}
      {channel.adapter === "email" && address && (
        <>
          <dt className="text-muted-foreground">Replies come from</dt>
          <dd className="min-w-0 break-words">
            {fromName ? <>{fromName} <span className="text-muted-foreground font-mono text-xs/5">&lt;{address}&gt;</span></> : <span className="font-mono text-xs/5">{address}</span>}
          </dd>
        </>
      )}
      {credentials.map(([name, masked]) => (
        <div key={name} className="contents">
          <dt className="text-muted-foreground">{CREDENTIAL_LABEL[name] ?? name}</dt>
          <dd className="min-w-0"><code className="font-mono text-xs/5">{masked}</code></dd>
        </div>
      ))}
      {(kind === "http" || legacy) && channel.outboundUrl && (
        <>
          <dt className="text-muted-foreground">{kind === "slack" ? "Incoming webhook" : "Reply URL"}</dt>
          <dd className="min-w-0"><code className="block truncate font-mono text-xs/5">{channel.outboundUrl}</code></dd>
        </>
      )}
      {channel.webhookSettings?.signatureHeader && (
        <>
          <dt className="text-muted-foreground">Signature</dt>
          <dd className="min-w-0"><code className="font-mono text-xs">{channel.webhookSettings.signatureHeader}</code> header</dd>
        </>
      )}
      <dt className="text-muted-foreground">Added</dt>
      <dd className="min-w-0"><RelativeTime value={channel.createdAt} /></dd>
    </dl>
  );

  const menu: RowMenuItem[] = [];
  if (switchable(channel)) {
    menu.push(channel.status === "active"
      ? { label: "Turn off", description: offSentence(channel).replace("until you turn it on", "while it's off"), icon: <Power />, onSelect: () => void setStatus("disabled") }
      : { label: "Turn on", icon: <Power />, onSelect: () => void setStatus("active") });
  }
  const link = botLink(channel);
  if (link) menu.push({ label: "Copy bot link", icon: <Copy />, onSelect: () => void navigator.clipboard?.writeText(link) });
  else if (channel.adapter === "email" && address) menu.push({ label: "Copy address", icon: <Copy />, onSelect: () => void navigator.clipboard?.writeText(address) });
  else if (channel.adapter === "http" || legacy) menu.push({ label: "Copy URL", icon: <Copy />, onSelect: () => void navigator.clipboard?.writeText(url) });
  menu.push({ label: "Delete channel", description: "Stops it for good; its agents keep their conversations.", icon: <Trash2 />, destructive: true, onSelect: () => onDelete(channel) });

  const description = [kindLabel(channel), accountLine(channel), legacy ? "legacy" : undefined].filter(Boolean).join(" · ");
  const howTo = kind === "http" || legacy;

  return (
    <>
      <SheetHeader>
        <div className="flex min-w-0 items-center gap-2.5">
          <SheetTitle tabIndex={-1} className="flex min-w-0 items-center gap-2 outline-none">
            <KindIcon kind={kind} className="text-foreground" />
            <span className="truncate">{channel.name}</span>
          </SheetTitle>
          <Status status={status} className="shrink-0" />
          <RowMenu label={`More actions for ${channel.name}`} items={menu} align="end" className="-my-1 ml-auto shrink-0" />
        </div>
        <div className="flex min-w-0 items-center gap-1">
          <SheetDescription className="min-w-0 truncate">{description}</SheetDescription>
          <InfoTip label={`How ${kindLabel(channel)} channels work`} docs="channels">{howItWorks(channel)}</InfoTip>
        </div>
      </SheetHeader>
      <SheetBody>
        <ErrorAlert error={error} title={channel.status === "disabled" ? "It didn't turn on" : "It didn't turn off"} className="mb-0" />
        <ErrorAlert error={res.error} title="This channel didn't load" className="mb-0" />
        <ErrorAlert error={showSlackChecklist ? slackEvents.error : undefined} title="Slack's progress didn't load" className="mb-0" />
        {alert}
        {just}
        {created?.copied && (
          <p className="text-muted-foreground text-[13px]/5 text-pretty">
            The agent's setup is saved as the definition <RefLink to={`definitions?edit=${encodeURIComponent(created.copied.slug)}`}>{created.copied.slug}</RefLink>; edit it to change how this channel answers.
            {created.copied.skipped.length ? ` Its ${created.copied.skipped.join(" and ")} weren't copied, because their keys can't be read back: add them to the definition.` : ""}
          </p>
        )}
        {created?.replaces && (
          <p className="text-muted-foreground text-[13px]/5 text-pretty">
            Once this one works, delete {created.replaces.name}.{" "}
            <button type="button" className="text-foreground cursor-pointer underline underline-offset-4" onClick={() => onDelete(created.replaces!)}>
              Delete {created.replaces.name}
            </button>
          </p>
        )}
        {showSlackChecklist && (
          <SlackChecklist
            channel={channel}
            events={slackEvents.data?.events}
            onConnected={changed}
            pair={pairStep}
            rejecting={rejectingSignature}
            onFixKeys={() => setFixingKeys(true)}
          />
        )}
        {reach}
        {howTo && (
          <Disclosure title="How to use it" defaultOpen={!!created}>
            {kind === "slack" && legacy ? <SlackWebhookSteps /> : <HttpSteps channel={channel} url={url} />}
          </Disclosure>
        )}
        {/* A test runs the channel's definition, so it works before Slack is connected too. */}
        <TestPanel channel={channel} onTested={() => { setRefresh(count => count + 1); void res.reload(); }} />
        <div id={`activity-${channel.id}`} className="scroll-mt-4">
          <Disclosure title="Activity" meta={undelivered > 0 ? `${undelivered} not delivered` : undefined} open={activityOpen} onOpenChange={setActivityOpen} reveal>
            <ActivityList channel={channel} refresh={refresh} showUndelivered={showUndelivered} onChanged={() => void res.reload().then(onChanged)} />
          </Disclosure>
        </div>
        <Disclosure title="Details" open={detailsChoice ?? detailsOpen.current.open} onOpenChange={setDetailsChoice} reveal>
          {details}
          {pairingInDetails && (
            <div className="grid gap-3 empty:hidden">
              {(live || repairing) && <p className="text-muted-foreground text-[13px]/5 text-pretty">{whoPairs(channel, repairing)}</p>}
              <ErrorAlert error={pairError} title="No pairing code" className="mb-0" />
              {live && <PairingPanel channel={channel} pairing={live} />}
            </div>
          )}
        </Disclosure>
        <CantDoYet channel={channel} />
      </SheetBody>
      {/* The same two on every channel, so nothing shifts when its state does. One row on phones. */}
      <SheetFooter className="max-sm:flex-row max-sm:[&>*]:flex-1">
        <Button id={`edit-${channel.id}`} variant="outline" className="sm:mr-auto" onClick={() => onEdit(channel)}><Pencil data-icon="inline-start" />Edit</Button>
        <Button variant="outline" onClick={onClose}>Done</Button>
      </SheetFooter>
      {fixingKeys && (
        <ReconnectDialog
          channel={channel}
          reason="signature"
          onClose={() => setFixingKeys(false)}
          onReconnected={updated => {
            setFixingKeys(false);
            setJustDone("Keys saved. Slack's next message is checked with the new signing secret.");
            changed(updated);
            focusDone();
          }}
        />
      )}
      {reconnecting && reconnectable && (
        <ReconnectDialog
          channel={channel}
          onClose={() => setReconnecting(false)}
          onReconnected={updated => {
            setReconnecting(false);
            setJustDone("Reconnected. It answers messages again.");
            changed(updated);
            focusDone();
          }}
        />
      )}
    </>
  );
}

// ---- edit a channel

function EditChannelSheet({ channel, channels, definitions, onClose, onSaved }: {
  channel: Channel;
  channels?: Channel[];
  definitions?: Definition[];
  onClose: () => void;
  /** Saved: the channel as the API returned it (a new token turns it on, and the response can carry a pairing code). */
  onSaved: (updated?: Channel) => void;
}) {
  const legacy = isLegacyChannel(channel);
  const kind = (channel.adapter ?? "http") as Kind;
  const initialMode = channel.access?.mode ?? CHANNEL_ACCESS[kind][0] ?? "owner";
  const [name, setName] = useState(channel.name);
  const [definition, setDefinition] = useState(channel.definition ?? NONE);
  const [scope, setScope] = useState<ChannelScope>(channel.scope ?? CHANNEL_SCOPES[kind][0]!);
  const [access, setAccess] = useState<AccessState>({
    mode: initialMode, allow: (channel.access?.allow ?? []).join(", "), confirmed: initialMode === "anyone",
  });
  const [limits, setLimits] = useState<LimitInputs>(() => limitInputs(channel.limits));
  const [botToken, setBotToken] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const hasAccess = !legacy && kind !== "http";
  const secrets = !legacy && (kind === "telegram" || kind === "slack");
  const clash = name.trim() ? takenName(name, channels, channel.id) : undefined;
  const nameError = !name.trim() ? "Give the channel a name." : clash ? `A channel named ${clash.name} already exists.` : undefined;
  const accessError = hasAccess ? accessProblem(access) : undefined;
  const limitError = limitFields(kind).some(field => badLimit(limits[field.key])) ? "Limits are whole numbers from 1." : undefined;
  const credentialError = kind === "slack" && !legacy && !!botToken.trim() !== !!signingSecret.trim()
    ? "Paste both the bot token and the signing secret." : undefined;
  const choices = [...(definitions ?? [])];
  if (channel.definition && !choices.some(def => def.slug === channel.definition)) {
    choices.unshift({ slug: channel.definition } as Definition);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    setChecked(true);
    if (nameError || accessError || limitError || credentialError) {
      if (limitError || credentialError) setAdvanced(true);
      revealFirstInvalid(form);
      return;
    }
    const body: Record<string, unknown> = {};
    if (name.trim() !== channel.name) body.name = name.trim();
    const slug = definition === NONE ? null : definition;
    if (slug !== (channel.definition ?? null)) body.definition = slug;
    if (!legacy) {
      if (scope !== channel.scope) body.scope = scope;
      if (hasAccess) {
        const allow = splitEntries(access.allow);
        const was = channel.access;
        const leftOver = access.mode !== "allowlist" && (was?.allow.length ?? 0) > 0;
        if (access.mode !== was?.mode || leftOver || (access.mode === "allowlist" && allow.join("\n") !== (was?.allow ?? []).join("\n"))) {
          body.access = accessBody(access, access.mode !== "allowlist");
        }
      }
      const limitBody = changedLimits(kind, limits, channel.limits);
      if (Object.keys(limitBody).length) body.limits = limitBody;
      if (kind === "telegram" && botToken.trim()) body.credentials = { botToken: botToken.trim() };
      if (kind === "slack" && botToken.trim() && signingSecret.trim()) body.credentials = { botToken: botToken.trim(), signingSecret: signingSecret.trim() };
    }
    if (Object.keys(body).length === 0) {
      onClose();
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      onSaved(await api<Channel>(channelPath(channel.id), { method: "PATCH", body }));
    } catch (caught) {
      setError((caught as Error).message);
      revealFirstInvalid(form);
    } finally {
      setBusy(false);
    }
  }

  const contents = [
    ...(!legacy ? ["conversations", "limits"] : []),
    ...(secrets ? [kind === "slack" ? "new bot token and signing secret" : "new bot token"] : []),
  ].join(", ");
  const masked = channel.credentials ?? {};

  return (
    <Sheet open onOpenChange={open => { if (!open) onClose(); }}>
      <SheetContent>
        <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col">
          <SheetHeader>
            <SheetTitle>Edit {channel.name}</SheetTitle>
            <SheetDescription>{[kindLabel(channel), channel.adapter === "email" ? emailAddress(channel) : accountLine(channel)].filter(Boolean).join(" · ")}</SheetDescription>
          </SheetHeader>
          <SheetBody>
            <ErrorAlert error={error} title="Nothing was saved" className="mb-0" />
            <Field id="edit-channel-name" label="Name" error={checked ? nameError : clash ? nameError : undefined} help="Only you see it, to tell channels apart.">
              <Input
                id="edit-channel-name"
                autoComplete="off"
                spellCheck={false}
                value={name}
                {...invalidProps((checked && nameError) || clash, "edit-channel-name")}
                onChange={event => setName(event.target.value)}
              />
            </Field>
            <Field
              id="edit-channel-definition"
              label="Answers with"
              help={definition === NONE
                ? "Each conversation's agent uses the default model, with no instructions or tools, from its next message."
                : "Each conversation's agent uses it from its next message, including conversations already going."}
            >
              <Select value={definition} onValueChange={value => setDefinition(String(value))}>
                <SelectTrigger id="edit-channel-definition" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>No definition: default model, no instructions</SelectItem>
                  {choices.length > 0 && (
                    <>
                      <SelectSeparator />
                      <SelectGroup>
                        <SelectLabel>Definitions</SelectLabel>
                        {choices.map(def => <SelectItem key={def.slug} value={def.slug}><span className="font-mono">{def.slug}</span></SelectItem>)}
                      </SelectGroup>
                    </>
                  )}
                </SelectContent>
              </Select>
            </Field>
            {hasAccess && (
              <AccessField
                kind={kind}
                value={access}
                onChange={setAccess}
                error={checked ? accessError : undefined}
                idPrefix="edit-channel"
                created={false}
                domain={ownerDomain(channel.access?.owner)}
                team={channel.account?.team}
                limits={channel.limits}
                listed={channel.access?.allow}
              />
            )}
            {contents && (
              <Advanced contents={contents} open={advanced} onOpenChange={setAdvanced} className="border-t pt-4">
                {!legacy && <ScopeField kind={kind} value={scope} onChange={setScope} id="edit-channel-scope" />}
                {!legacy && <LimitsFieldset kind={kind} value={limits} onChange={setLimits} checked={checked} idPrefix="edit-channel" />}
                {secrets && (
                  <Field
                    id="edit-channel-token"
                    label="New bot token"
                    optional
                    help={masked.botToken ? <>Replaces <code className="font-mono">{masked.botToken}</code>. Saving checks it with {kind === "slack" ? "Slack" : "Telegram"} and turns the channel on.</> : undefined}
                  >
                    <Input
                      id="edit-channel-token"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      className="font-mono"
                      placeholder={kind === "slack" ? "xoxb-…" : "123456789:AA…"}
                      value={botToken}
                      {...invalidProps(checked && credentialError && !botToken.trim(), "edit-channel-secret")}
                      onChange={event => setBotToken(event.target.value)}
                    />
                  </Field>
                )}
                {secrets && kind === "slack" && (
                  <Field id="edit-channel-secret" label="New signing secret" optional error={checked ? credentialError : undefined} help="Send both together.">
                    <Input
                      id="edit-channel-secret"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      className="font-mono"
                      value={signingSecret}
                      {...invalidProps(checked && credentialError && !signingSecret.trim(), "edit-channel-secret")}
                      onChange={event => setSigningSecret(event.target.value)}
                    />
                  </Field>
                )}
              </Advanced>
            )}
          </SheetBody>
          <SheetFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy}>
              {busy && <Loader2 className="animate-spin" data-icon="inline-start" />}Save changes
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}

// ---- add a channel

/** What Add channel can start with: a kind (the empty state's buttons), or a replacement for an older Slack channel. */
interface Starting {
  kind?: Kind;
  name?: string;
  definition?: string;
  replaces?: Channel;
}

/** Props the channel's own sheet needs once Add channel has made it. */
type ViewHandlers = Pick<Parameters<typeof ChannelView>[0], "onEdit" | "onDelete" | "onNewSlack" | "onChanged">;

function NewChannelSheet({ starting, channels, definitions, agents, pairings, onPairing, onClose, onCreated, handlers }: {
  starting: Starting;
  channels?: Channel[];
  definitions?: Definition[];
  agents?: AgentSummary[];
  pairings: Record<string, HeldCode>;
  onPairing: (id: string, pairing: HeldCode | undefined) => void;
  onClose: () => void;
  onCreated: (channel: Channel) => void;
  handlers: ViewHandlers;
}) {
  const initialKind = starting.kind;
  const [kind, setKind] = useState<Kind | undefined>(initialKind);
  // The four cards fold into one line once a kind is picked; Change opens them again.
  const [picking, setPicking] = useState(!initialKind);
  const [name, setName] = useState(starting.name ?? "");
  // Nothing is picked until the person picks: a definition, an agent's setup to copy, or no definition.
  const [definition, setDefinition] = useState(starting.definition ?? "");
  const [access, setAccess] = useState<AccessState>({ mode: initialKind === "email" ? "allowlist" : "owner", allow: "", confirmed: false });
  const [scope, setScope] = useState<ChannelScope>("thread");
  const [limits, setLimits] = useState<LimitInputs>(() => limitInputs(initialKind ? DEFAULT_LIMITS[initialKind] : undefined));
  const [botToken, setBotToken] = useState("");
  const [address, setAddress] = useState("");
  const [fromName, setFromName] = useState("");
  const [replyUrl, setReplyUrl] = useState("");
  // HTTP channels start with a signing secret of ours, so their URL alone can't start runs; people can clear it.
  const [secret, setSecret] = useState(randomSecret);
  const [advanced, setAdvanced] = useState(false);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [created, setCreated] = useState<Channel>();
  // The secret made with an HTTP channel: its own step, until Continue.
  const [secretStep, setSecretStep] = useState<string>();
  const [sentSecret, setSentSecret] = useState(false);
  // Set when the channel answers with an agent's setup: the definition made from it, and what couldn't be copied.
  const [copied, setCopied] = useState<{ slug: string; skipped: string[] }>();
  const startable = ownAgents(agents);
  // Definition → the agents of yours that run on it ("support-agent · support-triage runs on it").
  const runsOn = useMemo(() => {
    const out = new Map<string, string[]>();
    for (const agent of startable) if (agent.definition) out.set(agent.definition, [...(out.get(agent.definition) ?? []), agent.key]);
    return out;
  }, [startable]);
  // What the closed Select shows for each choice: the name alone.
  const answerItems = [
    { value: NONE, label: "No definition: default model, no instructions" },
    ...(definitions ?? []).map(def => ({ value: def.slug, label: <span className="font-mono">{def.slug}</span> })),
    ...startable.map(agent => ({ value: `${AGENT}${agent.id}`, label: <span><span className="font-mono">{agent.key}</span><span className="text-muted-foreground"> · a copy</span></span> })),
  ];
  // Nothing to choose from but "No definition" (a new account): it's chosen.
  useEffect(() => {
    if (definition === "" && definitions?.length === 0 && agents && startable.length === 0) setDefinition(NONE);
  }, [definition, definitions, agents, startable.length]);
  const pickedAgent = definition.startsWith(AGENT) ? startable.find(agent => agent.id === definition.slice(AGENT.length)) : undefined;
  // The definition the picked agent runs on, when it still exists: copying would freeze what using it keeps in step.
  const agentDefinition = pickedAgent?.definition && definitions?.some(def => def.slug === pickedAgent.definition) ? pickedAgent.definition : undefined;

  const http = kind === "http";
  // A copied setup is saved as `<agent>-<channel>`, so each channel gets its own and none is overwritten.
  const namePart = slugPart(name);
  const copySlug = pickedAgent && namePart ? `${pickedAgent.key}-${namePart}` : undefined;
  const takenSlug = copySlug && definitions?.some(def => def.slug === copySlug) ? copySlug : undefined;
  // The domain new addresses get, when an email channel already shows it.
  const mailDomain = useMemo(() => {
    const known = channels?.map(emailAddress).find(value => value?.includes("@"));
    return known ? known.slice(known.lastIndexOf("@") + 1) : undefined;
  }, [channels]);

  const clash = name.trim() ? takenName(name, channels) : undefined;
  const nameError = !name.trim() ? "Give the channel a name." : clash ? `A channel named ${clash.name} already exists.` : undefined;
  const answerError = !definition ? "Pick what answers its messages: a definition, an agent's setup, or no definition." : undefined;
  const tokenError = kind === "telegram" && !botToken.trim() ? "Paste the bot token from @BotFather." : undefined;
  const accessError = kind && !http ? accessProblem(access) : undefined;
  const replyError = http && replyUrl.trim() && !isHttpUrl(replyUrl) ? "Use a URL that starts with https://." : undefined;
  const limitError = kind && limitFields(kind).some(field => badLimit(limits[field.key])) ? "Limits are whole numbers from 1." : undefined;
  const invalid = !!(nameError || answerError || tokenError || accessError || replyError || limitError);

  function choose(next: Kind) {
    setKind(next);
    setPicking(false);
    setScope(CHANNEL_SCOPES[next][0]!);
    setLimits(limitInputs(DEFAULT_LIMITS[next]));
    // Email is a public source: it starts on an allowlist. The others start with "only me".
    setAccess({ mode: next === "email" ? "allowlist" : "owner", allow: "", confirmed: false });
    setChecked(false);
    setError(undefined);
    // The fields start where the cards were: take the person to the first one (on phones, without the keyboard).
    revealSoon(() => document.getElementById("channel-name"), "start", element => {
      if (!isPhone()) element.focus({ preventScroll: true });
    });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!kind) return;
    setChecked(true);
    if (invalid || takenSlug) {
      if (replyError || limitError) setAdvanced(true);
      revealFirstInvalid(form);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      // Answering with an agent's setup: save it as a definition of its own, then use that.
      let slug = definition !== NONE && !pickedAgent ? definition : undefined;
      if (pickedAgent && copySlug) {
        // Read the list again (not the slug, which 404s by design): one made since this sheet opened is never overwritten.
        const { definitions: now } = await api<{ definitions: Definition[] }>("/v2/definitions");
        if (now.some(def => def.slug === copySlug)) {
          throw new Error(`A definition named ${copySlug} already exists. Give the channel another name, or pick that definition instead.`);
        }
        const setup = await agentSetup(pickedAgent.id);
        await api(`/v2/definitions/${encodeURIComponent(copySlug)}`, { method: "PUT", body: setup.config });
        slug = copySlug;
        setCopied({ slug, skipped: setup.skipped });
        setDefinition(slug);
      }
      const settings = {
        ...(address.trim() ? { address: address.trim() } : {}),
        ...(fromName.trim() ? { fromName: fromName.trim() } : {}),
      };
      const sent = http ? secret.trim() : "";
      const limitBody = changedLimits(kind, limits, DEFAULT_LIMITS[kind]);
      const channel = await api<Channel>("/v2/channels", {
        method: "POST",
        body: {
          kind,
          name: name.trim(),
          ...(slug ? { definition: slug } : {}),
          scope,
          ...(!http ? { access: accessBody(access) } : {}),
          ...(kind === "telegram" ? { credentials: { botToken: botToken.trim() } } : {}),
          ...(kind === "email" && Object.keys(settings).length ? { settings } : {}),
          ...(Object.keys(limitBody).length ? { limits: limitBody } : {}),
          ...(http && replyUrl.trim() ? { outboundUrl: replyUrl.trim() } : {}),
          ...(sent ? { secret: sent } : {}),
        },
      });
      const code = heldCode(channel);
      if (code) onPairing(channel.id, code);
      // Our secret is shown once, in a step of its own.
      if (sent) {
        setSecretStep(sent);
        setSentSecret(true);
      }
      setCreated(channel);
      // The form becomes the channel's view (or the secret step): focus goes to its first thing, not to the page.
      revealSoon(
        () => (sent ? document.querySelector<HTMLElement>('[data-slot="sheet-content"] [data-slot="secret-reveal"] button') : sheetTitle()),
        "start",
        element => element.focus({ preventScroll: true }),
      );
      onCreated(channel);
    } catch (caught) {
      setError((caught as Error).message);
      revealFirstInvalid(form);
    } finally {
      setBusy(false);
    }
  }

  // Only Continue leaves the secret: Escape, a click outside and the close button don't.
  const dismissable = !secretStep;

  const secretView = created && secretStep && (
    <>
      <SheetHeader>
        <SheetTitle>Copy your signing secret now</SheetTitle>
        <SheetDescription>You won't see it again. If you lose it, add a new channel: a channel's secret can't be changed.</SheetDescription>
      </SheetHeader>
      <SheetBody>
        <SecretReveal value={secretStep} docs="channels" docsLabel="Channels docs">
          Keep it on the server that posts to {created.name}. Sign each request with it, or send your API key instead.
        </SecretReveal>
      </SheetBody>
      <SheetFooter>
        <Button variant="outline" onClick={() => {
          setSecretStep(undefined);
          revealSoon(() => sheetTitle(), "start", element => element.focus({ preventScroll: true }));
        }}>
          Continue
        </Button>
      </SheetFooter>
    </>
  );

  const definitionField = (
    <div className="grid gap-2">
      <Label htmlFor="channel-definition">Answers with</Label>
      <p className="text-muted-foreground -mt-1 text-xs/4 text-pretty">
        Each conversation gets its own agent, made from a definition. A channel can't answer as an agent you already have.
      </p>
      <Select value={definition} onValueChange={value => setDefinition(String(value))} items={answerItems}>
        <SelectTrigger id="channel-definition" className="w-full" {...invalidProps((checked && answerError) || takenSlug, "channel-definition")}>
          <SelectValue placeholder="Pick one" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>No definition: default model, no instructions</SelectItem>
          {(definitions ?? []).length > 0 && (
            <>
              <SelectSeparator />
              <SelectGroup>
                <SelectLabel>Definitions</SelectLabel>
                {(definitions ?? []).map(def => {
                  // Which of your agents run on it: the option that stays in step with them.
                  const users = runsOn.get(def.slug);
                  return (
                    <SelectItem key={def.slug} value={def.slug}>
                      <span>
                        <span className="font-mono">{def.slug}</span>
                        {users && <span className="text-muted-foreground"> · {users[0]}{users.length > 1 ? ` and ${users.length - 1} more` : ""} {users.length > 1 ? "run" : "runs"} on it</span>}
                      </span>
                    </SelectItem>
                  );
                })}
              </SelectGroup>
            </>
          )}
          {startable.length > 0 && (
            <>
              <SelectSeparator />
              <SelectGroup>
                <SelectLabel>Copy an agent's setup</SelectLabel>
                {startable.map(agent => (
                  <SelectItem key={agent.id} value={`${AGENT}${agent.id}`}>
                    <span><span className="font-mono">{agent.key}</span><span className="text-muted-foreground"> · a copy that won't follow its changes</span></span>
                  </SelectItem>
                ))}
              </SelectGroup>
            </>
          )}
        </SelectContent>
      </Select>
      {checked && answerError ? (
        <p id={errorId("channel-definition")} role="alert" className="text-destructive text-xs/4">{answerError}</p>
      ) : takenSlug ? (
        <p id={errorId("channel-definition")} role="alert" className="text-destructive text-xs/4">
          A definition named {takenSlug} already exists. Give the channel another name, or pick that definition instead.
        </p>
      ) : pickedAgent ? (
        <div className="grid gap-2">
          {agentDefinition && (
            <div className="bg-card flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border px-3 py-2.5">
              <p className="min-w-0 flex-1 text-[13px]/5 text-pretty">
                <span className="font-mono text-xs whitespace-nowrap">{pickedAgent.key}</span> runs on the definition{" "}
                <span className="font-mono text-xs whitespace-nowrap">{agentDefinition}</span>. Use it, and later edits reach this channel too.
              </p>
              <Button type="button" size="sm" onClick={() => setDefinition(agentDefinition)}>
                Use {agentDefinition}
              </Button>
            </div>
          )}
          <p className="text-muted-foreground text-xs/4 text-pretty">
            Saves a copy of <span className="text-foreground font-mono">{pickedAgent.key}</span>'s setup as the definition <span className="text-foreground font-mono">{copySlug ?? `${pickedAgent.key}-…`}</span>. Later changes to the agent won't apply to this channel.
          </p>
        </div>
      ) : definition === NONE ? (
        <p className="text-muted-foreground text-xs/4">
          Its agents use the default model, with no instructions or tools.
          {definitions?.length === 0 && <> To give them instructions and tools, <Link to="definitions" className="text-foreground underline underline-offset-4">make a definition</Link> first.</>}
        </p>
      ) : definition ? (
        <p className="text-muted-foreground text-xs/4">Edits to the definition reach its conversations from their next message.</p>
      ) : null}
    </div>
  );

  const picked = kind ? KINDS[kind] : undefined;
  const kindInfo = kind && (
    <InfoTip label={`What ${kind === "email" ? "an" : "a"} ${KINDS[kind].label} channel can't do yet`} docs="channels">
      {(LIMITS[kind] ?? []).join(" ")}
    </InfoTip>
  );

  const form = (
    <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col">
      <SheetHeader>
        <SheetTitle>Add channel</SheetTitle>
        <SheetDescription>Each message that arrives starts a run.</SheetDescription>
      </SheetHeader>
      <SheetBody>
        <ErrorAlert error={error} title="The channel wasn't added" className="mb-0" />
        <div className="grid gap-2">
          <div className="flex items-center gap-1">
            <span id="channel-kind-label" className="text-[13px]/5 font-medium">Where do messages come from?</span>
            <InfoTip label="What each kind needs" docs="channels">
              Telegram needs a bot token from @BotFather, and Slack an app you create from our link. Email needs nothing: it
              gets an address of its own. HTTP is for your own server.
            </InfoTip>
          </div>
          <Collapsible open={picking}>
            <CollapsibleContent>
              <RadioGroup
                id="channel-kind"
                aria-labelledby="channel-kind-label"
                value={kind ?? null}
                onValueChange={value => choose(value as Kind)}
                className="grid-cols-1 sm:grid-cols-2"
              >
                {KIND_ORDER.map(value => {
                  const Icon = KINDS[value].icon;
                  return <RadioGroupCard key={value} value={value} icon={<Icon />} title={KINDS[value].label} description={KINDS[value].card} />;
                })}
              </RadioGroup>
            </CollapsibleContent>
          </Collapsible>
          <Collapsible open={!picking && !!picked}>
            <CollapsibleContent>
              {picked && kind && (
                <div className="bg-card flex min-w-0 items-center gap-3 border px-3 py-2.5">
                  <KindIcon kind={kind} className="text-foreground" />
                  <p className="min-w-0 flex-1 text-[13px]/5">
                    <span className="font-medium">{picked.label}</span>
                    <span className="text-muted-foreground"> · {picked.card}</span>
                  </p>
                  {kindInfo}
                  <Button type="button" size="sm" variant="outline" onClick={() => setPicking(true)}>Change</Button>
                </div>
              )}
              {/* What comes after adding it, said with the kind it belongs to. */}
              {kind === "slack" && (
                <p className="text-muted-foreground pt-2 text-xs/4 text-pretty">
                  {access.mode === "owner"
                    ? "Four steps after you add it: create the Slack app from our link, paste its bot token and signing secret, pair with it from Slack, then invite it to a channel."
                    : "Three steps after you add it: create the Slack app from our link, paste its bot token and signing secret, then invite it to a channel."}
                </p>
              )}
            </CollapsibleContent>
          </Collapsible>
        </div>
        {kind && (
          <>
            <Field id="channel-name" label="Name" error={checked ? nameError : clash ? nameError : undefined} help="Only you see it, to tell channels apart.">
              <Input
                id="channel-name"
                autoComplete="off"
                spellCheck={false}
                placeholder={examplePlaceholder(kind, channels)}
                className="scroll-mt-4"
                value={name}
                {...invalidProps((checked && nameError) || clash, "channel-name")}
                onChange={event => setName(event.target.value)}
              />
            </Field>
            {kind === "telegram" && (
              <Field
                id="channel-bot-token"
                label="Bot token"
                error={checked ? tokenError : undefined}
                help={<>Message {botFather} on Telegram, send <code className="text-foreground font-mono">/newbot</code>, and paste the token it gives you.</>}
              >
                <Input
                  id="channel-bot-token"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="123456789:AA…"
                  className="font-mono"
                  value={botToken}
                  {...invalidProps(checked && tokenError, "channel-bot-token")}
                  onChange={event => setBotToken(event.target.value)}
                />
              </Field>
            )}
            {kind === "email" && (
              <div className="grid gap-5">
                <Field id="channel-address" label="Address" optional help="Leave it empty and we pick one.">
                  <div className="flex min-w-0 items-stretch">
                    <Input
                      id="channel-address"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="support"
                      className={cn("min-w-0 font-mono", mailDomain && "border-r-0")}
                      value={address}
                      onChange={event => setAddress(event.target.value)}
                    />
                    {mailDomain && (
                      <span className="bg-muted text-muted-foreground flex shrink-0 items-center border px-2 font-mono text-xs">@{mailDomain}</span>
                    )}
                  </div>
                </Field>
                <Field id="channel-from-name" label="Sender name" optional help="Shown on its replies.">
                  <Input id="channel-from-name" autoComplete="off" placeholder="Support" value={fromName} onChange={event => setFromName(event.target.value)} />
                </Field>
                <p className="text-muted-foreground text-[13px]/5 text-pretty">
                  To answer mail sent to your own address (like support@yourcompany.com), forward it here. Forwarded mail keeps
                  the customer as its sender, so choose Anyone below to answer your customers.
                </p>
              </div>
            )}
            {definitionField}
            {!http && (
              <AccessField kind={kind} value={access} onChange={setAccess} error={checked ? accessError : undefined} idPrefix="channel" created limits={numericLimits(limits)} />
            )}
            <Advanced
              contents={http ? "conversations, limits, reply URL, signing secret" : "conversations, limits"}
              open={advanced}
              onOpenChange={setAdvanced}
              className="border-t pt-4"
            >
              <ScopeField kind={kind} value={scope} onChange={setScope} id="channel-scope" />
              <LimitsFieldset kind={kind} value={limits} onChange={setLimits} checked={checked} idPrefix="channel" />
              {http && (
                <>
                  <Field
                    id="channel-reply"
                    label="Reply URL"
                    optional
                    error={checked ? replyError : undefined}
                    help="We also POST each reply here as JSON, signed. Without one, read the reply from the response."
                  >
                    <Input
                      id="channel-reply"
                      type="url"
                      autoComplete="off"
                      spellCheck={false}
                      className="font-mono"
                      placeholder="https://example.com/replies"
                      value={replyUrl}
                      {...invalidProps(checked && replyError, "channel-reply")}
                      onChange={event => setReplyUrl(event.target.value)}
                    />
                  </Field>
                  <Field
                    id="channel-secret"
                    label="Signing secret"
                    optional
                    warning={!secret.trim() ? "Without a secret, anyone who has this channel's URL can start runs on your account." : undefined}
                    help="Locks the URL: only requests with your API key or a valid signature get in. You'll see it once more after you add the channel."
                  >
                    <div className="flex gap-2">
                      <Input
                        id="channel-secret"
                        autoComplete="off"
                        spellCheck={false}
                        className="font-mono"
                        placeholder="No secret"
                        value={secret}
                        onChange={event => setSecret(event.target.value)}
                      />
                      <Button type="button" variant="outline" onClick={() => setSecret(randomSecret())}>Generate</Button>
                    </div>
                  </Field>
                </>
              )}
            </Advanced>
          </>
        )}
      </SheetBody>
      <SheetFooter>
        <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
        <Button type="submit" disabled={busy || !kind}>
          {busy && <Loader2 className="animate-spin" data-icon="inline-start" />}Add channel
        </Button>
      </SheetFooter>
    </form>
  );

  const content = secretView || (created ? (
    <ChannelView
      listed={created}
      pairing={pairings[created.id]}
      onPairing={pairing => onPairing(created.id, pairing)}
      created={{ copied, replaces: starting.replaces, secret: http ? sentSecret : undefined }}
      onClose={onClose}
      {...handlers}
    />
  ) : form);

  return (
    <Sheet open onOpenChange={(open, details) => {
      if (open) return;
      if (!dismissable && (details?.reason === "escape-key" || details?.reason === "outside-press" || details?.reason === "close-press")) return;
      onClose();
    }}>
      <SheetContent
        showCloseButton={dismissable}
        // A kind given (the empty state's buttons, a replacement): its first field. Otherwise the first kind.
        initialFocus={() => (starting.kind ? document.getElementById("channel-name") : document.querySelector<HTMLElement>("#channel-kind [role=radio]")) ?? true}
      >
        {content}
      </SheetContent>
    </Sheet>
  );
}

// ---- the page

export function ChannelsPage() {
  const channelsRes = useApi<{ channels: Channel[] }>("/v2/channels");
  const defsRes = useApi<{ definitions: Definition[] }>("/v2/definitions");
  // Add channel, maybe with a kind (the empty state), or prefilled to replace an older Slack channel.
  const [creating, setCreating] = useState<Starting>();
  // The agent list is only for "copy an agent's setup" in Add channel: fetched once, when that opens.
  const agentsRes = useApi<{ agents: AgentSummary[] }>(creating ? "/v2/agents" : undefined);
  // The open channel; `from: "edit"` when Edit sent it back (focus returns to its Edit button), with what was saved.
  const [open, setOpen] = useState<{ channel: Channel; intent?: Intent; from?: "edit"; notice?: string }>();
  // Editing, and whether to go back to the channel's sheet after.
  const [editing, setEditing] = useState<{ channel: Channel; back: boolean }>();
  const [deleting, setDeleting] = useState<Channel>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  // Pairing codes made while this page is open: the API never shows a code again, so a sheet opened again keeps it here.
  const [pairings, setPairings] = useState<Record<string, HeldCode>>({});
  // The channel the Add sheet made and now shows, so deleting it can close that sheet.
  const [createdId, setCreatedId] = useState<string>();

  const channels = useMemo(() => {
    const list = channelsRes.data?.channels;
    return list && [...list].sort((a, b) => attentionRank(a) - attentionRank(b) || a.name.localeCompare(b.name));
  }, [channelsRes.data]);
  const reload = () => void channelsRes.reload();

  function setPairing(id: string, pairing: HeldCode | undefined) {
    setPairings(current => {
      const next = { ...current };
      if (pairing) next[id] = pairing;
      else delete next[id];
      return next;
    });
  }

  async function remove(channel: Channel) {
    setError(undefined);
    setNotice(undefined);
    try {
      const result = await api<{ deleted: boolean; disconnected?: boolean; disconnectError?: string }>(channelPath(channel.id), { method: "DELETE" });
      // A Slack channel never connected has nothing on Slack's side to disconnect (the API skips it and says false).
      const leftConnected = result.disconnectError || (result.disconnected === false && channel.status !== "pending_credentials");
      if (leftConnected) {
        setNotice(`We couldn't tell ${platformOf(channel) ?? "the platform"} to stop sending it messages${result.disconnectError ? ` (${result.disconnectError})` : ""}. ${channel.adapter === "slack" ? "Delete the app from your Slack apps page" : "Remove it there"} to stop messages arriving.`);
      }
      if (open?.channel.id === channel.id) setOpen(undefined);
      // Deleted from the Add sheet's own view (its `…` menu): that sheet closes too.
      if (createdId === channel.id) setCreating(undefined);
      setPairing(channel.id, undefined);
      await channelsRes.reload();
      // The row is gone: the keyboard goes to Add channel (or the empty state's first kind).
      revealSoon(() => document.getElementById("add-channel") ?? document.querySelector<HTMLElement>('[data-slot="empty-state"] button'), "nearest", element => element.focus({ preventScroll: true }));
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function turn(channel: Channel, status: "active" | "disabled") {
    setError(undefined);
    try {
      const updated = await api<Channel>(channelPath(channel.id), { method: "PATCH", body: { status } });
      if (status === "disabled") setPairing(channel.id, undefined);
      const code = heldCode(updated);
      if (code) setPairing(channel.id, code);
      await channelsRes.reload();
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  /** A legacy Slack channel that can't reply: a new Slack channel with its name and definition. */
  function replace(from: Channel) {
    setOpen(undefined);
    setCreating({ kind: "slack", name: /\s/.test(from.name) ? `${from.name} app` : `${from.name}-app`, definition: from.definition ?? undefined, replaces: from });
  }

  function rowItems(channel: Channel): RowMenuItem[] {
    const items: RowMenuItem[] = [];
    // What needs doing comes first.
    const label = channelStatus(channel).label;
    if (label === "Needs setup") items.push({ label: "Finish setup", icon: <PlugZap />, onSelect: () => setOpen({ channel }) });
    if (label === "Disconnected" && (channel.adapter === "slack" || channel.adapter === "telegram")) {
      items.push({ label: "Reconnect", icon: <PlugZap />, onSelect: () => setOpen({ channel, intent: "reconnect" }) });
    }
    if (label === "Not paired") items.push({ label: "Pair", icon: <KeyRound />, onSelect: () => setOpen({ channel, intent: "pair" }) });
    if (label === "Can't reply") items.push({ label: "New Slack channel", icon: <Plus />, onSelect: () => replace(channel) });
    items.push(
      { label: "Open", icon: <ArrowRight />, onSelect: () => setOpen({ channel }) },
      { label: "Edit", icon: <Pencil />, onSelect: () => setEditing({ channel, back: false }) },
    );
    if (switchable(channel) && channel.status === "active") {
      items.push({ label: "Turn off", description: offSentence(channel).replace("until you turn it on", "while it's off"), icon: <Power />, onSelect: () => void turn(channel, "disabled") });
    } else if (switchable(channel) && channel.status === "disabled") {
      items.push({ label: "Turn on", icon: <Power />, onSelect: () => void turn(channel, "active") });
    }
    const link = botLink(channel);
    const address = channel.adapter === "email" ? emailAddress(channel) : undefined;
    if (link) {
      items.push({ label: "Copy bot link", icon: <Copy />, onSelect: () => void navigator.clipboard?.writeText(link) });
    } else if (address) {
      items.push({ label: "Copy address", icon: <Copy />, onSelect: () => void navigator.clipboard?.writeText(address) });
    } else if (channel.adapter === "http" || isLegacyChannel(channel)) {
      const url = inboundUrl(channel);
      items.push({ label: "Copy URL", icon: <Copy />, onSelect: () => void navigator.clipboard?.writeText(url) });
    }
    items.push({ label: "Delete channel", description: "Stops it for good; its agents keep their conversations.", icon: <Trash2 />, destructive: true, onSelect: () => setDeleting(channel) });
    return items;
  }

  const handlers: ViewHandlers = {
    onEdit: channel => {
      setOpen(undefined);
      setCreating(undefined);
      setEditing({ channel, back: true });
    },
    onDelete: channel => setDeleting(channel),
    onNewSlack: from => replace(from),
    onChanged: reload,
  };

  const addButton = <Button id="add-channel" onClick={() => setCreating({})}><Plus data-icon="inline-start" />Add channel</Button>;

  return (
    <>
      <TabIntro action={channels?.length ? addButton : undefined}>
        Each Telegram or Slack message, email or HTTP request starts a run.
      </TabIntro>
      <ErrorAlert error={channelsRes.error ?? error} />
      {notice && (
        <Alert variant="warning" className="mb-4">
          <AlertTriangle />
          <AlertTitle>Deleted, but it may still get messages</AlertTitle>
          <AlertDescription>{notice}</AlertDescription>
          <AlertAction><Button size="sm" variant="ghost" onClick={() => setNotice(undefined)}>Dismiss</Button></AlertAction>
        </Alert>
      )}
      {!channels ? (
        channelsRes.error ? null : <Skeleton className="h-48 w-full" />
      ) : channels.length === 0 ? (
        <EmptyState
          icon={<MessageSquare />}
          title="No channels yet"
          action={KIND_ORDER.map(value => {
            const Icon = KINDS[value].icon;
            return <Button key={value} variant="outline" onClick={() => setCreating({ kind: value })}><Icon data-icon="inline-start" />{KINDS[value].label}</Button>;
          })}
          docs="channels"
          docsLabel="Channels docs"
        >
          Connect Telegram, Slack, email or your own app. Each message starts a run, and each conversation gets an agent that remembers it.
        </EmptyState>
      ) : (
        <TableFrame>
          <Table>
            <TableHeader className="max-sm:hidden">
              <TableRow className="hover:bg-transparent">
                <TableHead>Name</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Who can use it</TableHead>
                <TableHead>Answers with</TableHead>
                <TableHead numeric>Added</TableHead>
                <TableHead className="w-12"><span className="sr-only">Actions</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {channels.map(channel => {
                const kind = kindOf(channel);
                const label = kindLabel(channel);
                const legacy = isLegacyChannel(channel);
                const account = accountLine(channel);
                const status = channelStatus(channel);
                return (
                  <TableRow key={channel.id} lines={2} className="cursor-pointer max-sm:h-auto" onClick={() => setOpen({ channel })}>
                    <TableCell className="max-sm:w-full max-sm:max-w-0 max-sm:py-2.5 sm:max-w-72">
                      <button
                        type="button"
                        className="group/name focus-visible:ring-ring focus-visible:ring-offset-background flex max-w-full min-w-0 cursor-pointer items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
                        onClick={event => {
                          event.stopPropagation();
                          setOpen({ channel });
                        }}
                      >
                        <KindIcon kind={kind} />
                        <span className="sr-only">{label}: </span>
                        <TableName className="underline-offset-4 group-hover/name:underline">{channel.name}</TableName>
                      </button>
                      <TableMeta className="flex min-w-0 items-center gap-1.5 pl-6">
                        {/* Phones have no Status column: a state that needs you leads the line as a badge. */}
                        {status.tone && <StatusBadge status={status} className="sm:hidden" />}
                        <span className="min-w-0 truncate">
                          {!status.tone && status.label !== "Ready" && <span className="sm:hidden">{status.label} · </span>}
                          {label}
                          {legacy && <> · legacy</>}
                          {account && <> · <span className={cn(channel.adapter === "email" && "font-mono text-xs")}>{account}</span></>}
                        </span>
                      </TableMeta>
                    </TableCell>
                    <TableCell className="max-sm:hidden"><Status status={status} /></TableCell>
                    <TableCell className="max-sm:hidden">
                      {channel.access && !legacy && kind !== "http" ? accessSummary(channel) : <EmptyCell label="No access settings" />}
                    </TableCell>
                    <TableCell className="max-sm:hidden">
                      {channel.definition
                        ? <RefLink to={`definitions?edit=${encodeURIComponent(channel.definition)}`}>{channel.definition}</RefLink>
                        : <EmptyCell label="No definition" />}
                    </TableCell>
                    <TableCell numeric className="text-muted-foreground max-sm:hidden"><RelativeTime value={channel.createdAt} /></TableCell>
                    <TableCell className="text-right max-sm:align-top max-sm:pt-2.5">
                      <RowMenu label={`Actions for ${channel.name}`} items={rowItems(channel)} />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableFrame>
      )}
      {open && (
        <Sheet open onOpenChange={value => { if (!value) setOpen(undefined); }}>
          <SheetContent initialFocus={() => (open.from === "edit" ? document.getElementById(`edit-${open.channel.id}`) : null) ?? true}>
            <ChannelView
              key={open.channel.id}
              listed={open.channel}
              intent={open.intent}
              notice={open.notice}
              pairing={pairings[open.channel.id]}
              onPairing={pairing => setPairing(open.channel.id, pairing)}
              onClose={() => setOpen(undefined)}
              {...handlers}
            />
          </SheetContent>
        </Sheet>
      )}
      {editing && (
        <EditChannelSheet
          channel={editing.channel}
          channels={channelsRes.data?.channels}
          definitions={defsRes.data?.definitions}
          onClose={() => {
            if (editing.back) setOpen({ channel: editing.channel, from: "edit" });
            setEditing(undefined);
          }}
          onSaved={updated => {
            const code = updated && heldCode(updated);
            if (code) setPairing(editing.channel.id, code);
            if (editing.back) setOpen({ channel: editing.channel, from: "edit", notice: "Saved." });
            setEditing(undefined);
            reload();
          }}
        />
      )}
      {creating && (
        <NewChannelSheet
          starting={creating}
          channels={channelsRes.data?.channels}
          definitions={defsRes.data?.definitions}
          agents={agentsRes.data?.agents}
          pairings={pairings}
          onPairing={setPairing}
          onClose={() => setCreating(undefined)}
          onCreated={channel => {
            setCreatedId(channel.id);
            reload();
            void defsRes.reload();
          }}
          handlers={handlers}
        />
      )}
      <AlertDialog open={!!deleting} onOpenChange={value => { if (!value) setDeleting(undefined); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleting && deleteSentence(deleting)} The agents it made keep their conversations.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => { if (deleting) void remove(deleting); }}>Delete channel</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** What deleting a channel does on its platform. */
function deleteSentence(channel: Channel) {
  if (isLegacyChannel(channel)) return "Messages sent to its URL will be turned away.";
  switch (channel.adapter) {
    case "telegram": return "The bot stops answering, and Telegram stops sending it messages.";
    case "slack": return "The Slack app stops getting answers. Delete the app itself from your Slack apps page.";
    case "email": return "Its address stops taking mail, and can be given to a new channel.";
    default: return "Messages sent to its URL will be turned away.";
  }
}
