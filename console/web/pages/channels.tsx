import { useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  AlertTriangle, ArrowUpRight, Check, ChevronRight, Copy, ExternalLink, Globe, ListChecks, Loader2, Mail, MessageSquare,
  Pencil, Plus, Power, RefreshCw, Send, Slack, Trash2, type LucideIcon,
} from "lucide-react";
import { AgentMarkdown } from "@/components/agent-markdown";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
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
import { Advanced } from "@/components/advanced";
import { CodeBlock, CopyButton, EmptyState, ErrorAlert, TabIntro } from "@/components/common";
import { RelativeTime } from "@/components/relative-time";
import { RowMenu, type RowMenuItem } from "@/components/row-menu";
import { SecretReveal } from "@/components/secret-reveal";
import { Status, StatusBadge } from "@/components/status";
import {
  api, ApiError, canonicalApiOrigin, CHANNEL_ACCESS, CHANNEL_SCOPES, isLegacyChannel, useApi,
  type AgentSummary, type Channel, type ChannelAccessMode, type ChannelAdapter, type ChannelEvent, type ChannelLimits,
  type ChannelPairing, type ChannelScope, type ChannelSummary, type ChannelTestResult, type ChannelUndeliveredPart,
  type Definition,
} from "@/lib/api";
import { revealFirstInvalid } from "@/lib/focus";
import { formatDateTime, formatDuration } from "@/lib/format";
import { Link } from "@/lib/router";
import { runStatus, type StatusDisplay } from "@/lib/status";
import { cn } from "@/lib/utils";
import { agentSetup, ownAgents } from "@/pages/definitions";

/**
 * Integrations › Channels: where messages come in. Telegram, Slack (your own app, made from a manifest), email (an
 * address of its own) and HTTP (your app posts) run on the channel core; older Slack-webhook, email-webhook and plain
 * HTTP rows still list, open, test and delete. API: /v2/channels (docs/guides/channels.md).
 */

type Kind = ChannelAdapter;

const KINDS: Record<Kind, { label: string; icon: LucideIcon; card: string; placeholder: string }> = {
  telegram: { label: "Telegram", icon: Send, card: "A bot people message on Telegram.", placeholder: "support-bot" },
  slack: { label: "Slack", icon: Slack, card: "Answers @mentions and DMs, through a Slack app you make.", placeholder: "support-slack" },
  email: { label: "Email", icon: Mail, card: "An address of its own that answers emails.", placeholder: "support-email" },
  http: { label: "HTTP", icon: Globe, card: "Your app posts messages and gets the reply back.", placeholder: "in-app-help" },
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

const NONE = "__default__";
const AGENT = "agent:";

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

/** The URL without its origin, which every channel shares: what tells channels apart in a list. */
function urlPath(url: string) {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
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

const isHttpsUrl = (value: string) => /^https:\/\/\S+$/i.test(value.trim());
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

// ---- what a channel is doing

/** Telegram, Slack and email channels pair: the first person to send the pairing code becomes the owner. */
const pairs = (channel: Channel) => !isLegacyChannel(channel) && channel.adapter !== "http" && channel.access?.mode !== "anyone";

/** Access that answers no one until an owner pairs: "only me", and email's "my domain" (the owner's domain). */
const ownerNeeded = (channel: Channel) =>
  pairs(channel) && (channel.access?.mode === "owner" || (channel.adapter === "email" && channel.access?.mode === "workspace"));

/** Active, but nobody it would answer yet: it needs an owner and none has paired. */
function needsPairing(channel: Channel, paired = !!channel.access?.owner) {
  return ownerNeeded(channel) && channel.status === "active" && !paired;
}

/** An older Slack webhook row with no incoming webhook has nowhere to post its replies. */
const cantReply = (channel: Channel) => isLegacyChannel(channel) && channel.kind === "slack" && !channel.outboundUrl;

/** Off by the owner's choice, or by the platform (the app was uninstalled, the token revoked). */
const disconnected = (channel: Channel) =>
  channel.status === "disabled" && !!channel.statusReason && channel.statusReason !== "disabled_by_owner";

/** The list's status: muted words when all is well or it was turned off, a badge when it needs you. */
function channelStatus(channel: Channel, paired?: boolean): StatusDisplay {
  if (cantReply(channel)) return { tone: "attention", label: "Can't reply" };
  if (isLegacyChannel(channel)) return { tone: null, label: "Ready" };
  if (channel.status === "pending_credentials") return { tone: "attention", label: "Needs setup" };
  if (disconnected(channel)) return { tone: "attention", label: "Disconnected" };
  if (channel.status === "disabled") return { tone: null, label: "Off" };
  if (needsPairing(channel, paired)) return { tone: "attention", label: "Not paired" };
  return { tone: null, label: "Ready" };
}

// ---- who can write, and which agent answers

const ACCESS_LABEL: Record<ChannelAccessMode, string> = { owner: "Only me", allowlist: "Allowlist", workspace: "Workspace", anyone: "Anyone" };

const accessLabel = (kind: string, mode: ChannelAccessMode) =>
  mode === "workspace" && kind === "email" ? "My domain" : ACCESS_LABEL[mode];

function accessHelp(kind: Kind, mode: ChannelAccessMode): string {
  switch (mode) {
    case "owner":
      return kind === "email"
        ? "Only your own address, once you pair with it."
        : `Only you, once you pair with the ${kind === "slack" ? "app" : "bot"}.`;
    case "allowlist":
      return kind === "email"
        ? "You, and the addresses or @domains you list."
        : kind === "slack" ? "You, and the people you list by @handle or member ID." : "You, and the people you list by @username or user ID.";
    case "workspace":
      return kind === "email" ? "Anyone at your own address's domain, once you pair." : "Everyone in the workspace the app is installed in.";
    case "anyone":
      return "Anyone who finds it. Every message spends your credit; the limits still apply.";
  }
}

const ALLOW_PLACEHOLDER: Record<Kind, string> = {
  telegram: "@alice, 123456789",
  slack: "@alice, U0123ABCD",
  email: "me@example.com, @example.com",
  http: "",
};

interface AccessState {
  mode: ChannelAccessMode;
  allow: string;
  confirmed: boolean;
}

function accessBody(state: AccessState) {
  if (state.mode === "anyone") return { mode: "anyone" as const, confirm: true };
  if (state.mode === "allowlist") return { mode: "allowlist" as const, allow: splitEntries(state.allow) };
  return { mode: state.mode };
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

function scopeLabel(kind: string, scope: ChannelScope) {
  if (kind === "http" && scope === "thread") return "One agent per threadId";
  if (kind === "http" && scope === "user") return "One agent per endUser";
  return SCOPE_LABEL[scope] ?? scope;
}

/** What a scope means for whoever writes in, in one sentence. */
function scopeLine(kind: string | undefined, scope: ChannelScope) {
  switch (scope) {
    case "thread":
      return kind === "http"
        ? "Each threadId gets its own agent, so it remembers that conversation."
        : "Each thread becomes its own agent, so it remembers that conversation.";
    case "chat": return "Each chat or channel gets its own agent, so it remembers everything said there.";
    case "user": return kind === "http" ? "Each endUser gets their own agent, which remembers them." : "Each person gets their own agent, which remembers them across chats.";
    case "shared": return "One agent answers everyone, in the right thread, and remembers every conversation.";
    case "key": return "Your key template decides which agent answers.";
  }
}

const LIMIT_FIELDS: { key: keyof ChannelLimits; label: string }[] = [
  { key: "perSenderPerMinute", label: "Per person, each minute" },
  { key: "perSenderPerDay", label: "Per person, each day" },
  { key: "perChannelPerDay", label: "Everyone, each day" },
  { key: "proactivePerDay", label: "Messages it starts, each day" },
];

/** Proactive messages (`send_channel_message`) are for Telegram, Slack and email agents. */
const limitFields = (kind: Kind) => (kind === "http" ? LIMIT_FIELDS.slice(0, 3) : LIMIT_FIELDS);

const CREDENTIAL_LABEL: Record<string, string> = { botToken: "Bot token", signingSecret: "Signing secret" };

// ---- small pieces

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

/** A closed section that names what's in it; opening and closing animate. */
function Disclosure({ title, meta, defaultOpen, children }: { title: string; meta?: ReactNode; defaultOpen?: boolean; children: ReactNode }) {
  return (
    <Collapsible defaultOpen={defaultOpen}>
      <CollapsibleTrigger className="group/disclosure text-foreground focus-visible:ring-ring focus-visible:ring-offset-background flex w-full min-w-0 cursor-pointer items-center gap-1.5 text-left text-[13px]/5 font-medium outline-none focus-visible:ring-2 focus-visible:ring-offset-2">
        <ChevronRight className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open/disclosure:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
        {title}
        {meta && <span className="text-muted-foreground min-w-0 truncate font-normal">· {meta}</span>}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="grid gap-4 pt-3 pl-5">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** A value to copy: its label, the value in Geist Mono, a copy button, and an optional line under it. */
function CopyField({ label, value, help, copyLabel }: { label: string; value: string; help?: ReactNode; copyLabel?: string }) {
  return (
    <div className="grid gap-2">
      <span className="text-[13px]/5 font-medium">{label}</span>
      <div className="bg-muted flex min-h-9 min-w-0 items-center gap-1 border py-1 pr-0.5 pl-3">
        <code className="min-w-0 flex-1 font-mono text-[13px]/5 break-all">{value}</code>
        <CopyButton value={value} label={copyLabel ?? `Copy ${label.toLowerCase()}`} />
      </div>
      {help && <p className="text-muted-foreground text-xs/4">{help}</p>}
    </div>
  );
}

/** The first line of a channel's sheet when all is well, or it's off by choice: muted, with an icon that says so. */
function StatusLine({ icon, children, action }: { icon: ReactNode; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
      <p className="text-muted-foreground flex items-center gap-1.5 text-[13px]/5 [&_svg]:size-3.5 [&_svg]:shrink-0">
        {icon}
        {children}
      </p>
      {action}
    </div>
  );
}

function ExternalButton({ href, children, variant = "default" }: { href: string; children: ReactNode; variant?: "default" | "outline" }) {
  return (
    <Button variant={variant} render={<a href={href} target="_blank" rel="noreferrer" />}>
      {children}
      <ArrowUpRight data-icon="inline-end" />
    </Button>
  );
}

const slackApps = (
  <a href="https://api.slack.com/apps" target="_blank" rel="noreferrer" className="text-foreground inline-flex items-center gap-0.5 underline underline-offset-4">
    api.slack.com/apps<ExternalLink className="size-3" aria-hidden="true" />
  </a>
);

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

function Field({ id, label, optional, help, warning, error, children }: {
  id?: string;
  label: string;
  optional?: boolean;
  help?: ReactNode;
  /** Said in place of the help when a choice leaves something open. */
  warning?: string;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-2">
      <Label htmlFor={id} optional={optional}>{label}</Label>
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
          : help && <p className="text-muted-foreground text-xs/4">{help}</p>}
    </div>
  );
}

// ---- who can use it

function AccessField({ kind, value, onChange, error, idPrefix }: {
  kind: Kind;
  value: AccessState;
  onChange: (next: AccessState) => void;
  /** Shown after a submit that it stopped. */
  error?: string;
  idPrefix: string;
}) {
  const modes = CHANNEL_ACCESS[kind];
  const labelId = `${idPrefix}-access-label`;
  return (
    <div className="grid gap-2">
      <span id={labelId} className="text-[13px]/5 font-medium">Who can use it</span>
      <ToggleGroup
        value={[value.mode]}
        onValueChange={next => onChange({ ...value, mode: next[0] as ChannelAccessMode })}
        aria-labelledby={labelId}
        className="w-full"
      >
        {modes.map(mode => <ToggleGroupItem key={mode} value={mode} className="flex-1 px-2">{accessLabel(kind, mode)}</ToggleGroupItem>)}
      </ToggleGroup>
      {/* "Anyone" says it in its warning, below. */}
      {value.mode !== "anyone" && <p className="text-muted-foreground text-xs/4">{accessHelp(kind, value.mode)}</p>}
      {value.mode === "allowlist" && (
        <Field
          id={`${idPrefix}-allow`}
          label="Allowlist"
          error={error && splitEntries(value.allow).length === 0 ? error : undefined}
          help={kind === "email" ? "Separate them with commas or new lines." : "Separate them with commas or new lines. You can use it as well, once you pair."}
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
          <AlertTitle>Anyone can use this agent</AlertTitle>
          <AlertDescription>
            <p>
              Anyone who finds the {kind === "email" ? "address" : kind === "slack" ? "app" : "bot"} can message it, and every message
              spends your credit. The channel's limits still apply.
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
  );
}

function ScopeField({ kind, value, onChange, id }: { kind: Kind; value: ChannelScope; onChange: (scope: ChannelScope) => void; id: string }) {
  const scopes = CHANNEL_SCOPES[kind].includes(value) ? CHANNEL_SCOPES[kind] : [...CHANNEL_SCOPES[kind], value];
  const items = scopes.map(scope => ({ value: scope, label: scopeLabel(kind, scope) }));
  return (
    <Field id={id} label="Conversations" help={scopeLine(kind, value)}>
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

function PairingPanel({ channel, pairing }: { channel: Channel; pairing: ChannelPairing }) {
  const kind = channel.adapter;
  return (
    <div className="bg-card grid gap-3 border p-3.5">
      {kind === "telegram" && pairing.pairUrl ? (
        <>
          <p className="text-[13px]/5">Open the bot and press <strong className="font-medium">Start</strong>. You become its owner, and your messages reach the agent.</p>
          <div><ExternalButton href={pairing.pairUrl}>Open bot to pair</ExternalButton></div>
          <p className="text-muted-foreground text-xs/4">Or send the bot <code className="text-foreground font-mono">/start {pairing.code}</code>.</p>
        </>
      ) : kind === "email" ? (
        <>
          <p className="text-[13px]/5">From your own address, send the channel an email with <code className="font-mono text-xs">pair {pairing.code}</code> as its subject. Your address becomes its owner.</p>
          {pairing.pairUrl && <div><ExternalButton href={pairing.pairUrl} variant="outline">Write the email</ExternalButton></div>}
        </>
      ) : (
        <p className="text-[13px]/5">In Slack, send the app a direct message: <code className="font-mono text-xs">pair {pairing.code}</code>. You become its owner, and your messages reach the agent.</p>
      )}
      <div className="bg-muted flex min-h-9 min-w-0 items-center gap-1 border py-1 pr-0.5 pl-3">
        <code className="min-w-0 flex-1 font-mono text-[13px]/5 break-all">{pairing.code}</code>
        <CopyButton value={pairing.code} label="Copy pairing code" />
      </div>
      {pairing.expiresAt > 0 && <p className="text-muted-foreground text-xs/4">The code works once, until {formatDateTime(pairing.expiresAt)}.</p>}
    </div>
  );
}

/** Pair with a channel: the code from create (or a new one), or who is paired now. */
function Pairing({ channel, owner, pairing, onPairing }: {
  channel: Channel;
  owner?: string | null;
  pairing?: ChannelPairing;
  onPairing: (pairing: ChannelPairing) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function make() {
    setBusy(true);
    setError(undefined);
    try {
      onPairing(await api<ChannelPairing>(`${channelPath(channel.id)}/pair`, { method: "POST" }));
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {owner ? (
        <p className="text-[13px]/5">
          Paired with <code className="font-mono text-xs">{owner}</code>, its owner. A new code lets someone else pair instead.
        </p>
      ) : !pairing && (
        <p className="text-[13px]/5">Pairing makes you its owner: send it a one-time code, and your messages reach the agent.</p>
      )}
      {pairing && <PairingPanel channel={channel} pairing={pairing} />}
      <ErrorAlert error={error} title="No pairing code" className="mb-0" />
      {channel.status === "active" && (
        <div>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void make()}>
            {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}
            {pairing || owner ? "New pairing code" : "Get a pairing code"}
          </Button>
        </div>
      )}
    </>
  );
}

// ---- Slack: the app from its manifest, then its credentials

function SlackConnect({ channel, onConnected }: { channel: Channel; onConnected: (channel: Channel) => void }) {
  const [botToken, setBotToken] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const tokenError = !botToken.trim() ? "Paste the app's bot token. It starts with xoxb-." : undefined;
  const secretError = !signingSecret.trim() ? "Paste the app's signing secret." : undefined;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    setChecked(true);
    if (tokenError || secretError) {
      revealFirstInvalid(form);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      onConnected(await api<Channel>(channelPath(channel.id), {
        method: "PATCH",
        body: { credentials: { botToken: botToken.trim(), signingSecret: signingSecret.trim() } },
      }));
    } catch (caught) {
      setError((caught as Error).message);
      revealFirstInvalid(form);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Steps>
      <Step n={1}>
        <p>Make the Slack app from its manifest and install it to your workspace. The manifest already points Slack at this channel.</p>
        {channel.installUrl && <div><ExternalButton href={channel.installUrl} variant="outline">Create the Slack app</ExternalButton></div>}
      </Step>
      <Step n={2}>
        <p>Paste the app's bot token and signing secret.</p>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <ErrorAlert error={error} title="Slack didn't accept them" className="mb-0" />
          <Field
            id={`slack-token-${channel.id}`}
            label="Bot token"
            error={checked ? tokenError : undefined}
            help={<>In the app, under <strong>OAuth &amp; Permissions</strong>, after you install it.</>}
          >
            <Input
              id={`slack-token-${channel.id}`}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="xoxb-…"
              className="font-mono"
              value={botToken}
              {...invalidProps(checked && tokenError, `slack-token-${channel.id}`)}
              onChange={event => setBotToken(event.target.value)}
            />
          </Field>
          <Field
            id={`slack-secret-${channel.id}`}
            label="Signing secret"
            error={checked ? secretError : undefined}
            help={<>In the app, under <strong>Basic Information</strong>. It lets camelRun check that messages come from Slack.</>}
          >
            <Input
              id={`slack-secret-${channel.id}`}
              type="password"
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
              value={signingSecret}
              {...invalidProps(checked && secretError, `slack-secret-${channel.id}`)}
              onChange={event => setSigningSecret(event.target.value)}
            />
          </Field>
          <div>
            <Button type="submit" disabled={busy}>
              {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}Connect Slack
            </Button>
          </div>
        </form>
      </Step>
    </Steps>
  );
}

// ---- reconnect a channel its platform turned off

/**
 * A channel Slack or Telegram turned off (the app was uninstalled, its token revoked) comes back with a new bot token.
 * The API takes a channel's credentials whole, so Slack's signing secret goes with the token.
 */
function ReconnectDialog({ channel, onClose, onReconnected }: {
  channel: Channel;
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
            <DialogTitle>Reconnect {channel.name} to {slack ? "Slack" : "Telegram"}</DialogTitle>
            <DialogDescription>
              {slack
                ? "Slack stopped accepting this channel's bot token. Reinstall the app in Slack, then paste the new token here."
                : "Telegram stopped accepting this channel's bot token. Get a new one from BotFather, then paste it here."}
            </DialogDescription>
          </DialogHeader>
          {slack && <div><ExternalButton href={channel.installUrl ?? "https://api.slack.com/apps"} variant="outline">Install the app again</ExternalButton></div>}
          <Field
            id={tokenId}
            label="Bot token"
            error={tokenError}
            help={slack
              ? <>In the app, under <strong className="font-medium">OAuth &amp; Permissions</strong>, after you install it.</>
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
              {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}Reconnect
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---- how to use each kind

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
          In your Slack app at {slackApps}, open <strong>Event Subscriptions</strong>, turn events on and paste the request URL above;
          Slack checks it straight away. Under <strong>Subscribe to bot events</strong>, add <code>app_mention</code> and save.
        </p>
      </Step>
      <Step n={2}>
        <p>In Slack, invite the app to the channel its incoming webhook posts to (<code>/invite @your-app</code>), then mention it. It answers in a thread under your message.</p>
      </Step>
    </Steps>
  );
}

function HowItWorks({ channel }: { channel: Channel }) {
  const shared = channel.scope === "shared";
  if (channel.adapter === "telegram") {
    return (
      <ul className="grid list-disc gap-1.5 pl-4 text-[13px]/5">
        <li>In a direct message it answers everything, and the reply appears as it's written.</li>
        <li>In a group it answers when someone mentions it or replies to it. To let it read the rest as context, turn off privacy mode in {botFather}.</li>
        <li>Photos, documents and voice notes up to 20 MB are saved to the agent's files.</li>
        <li>{shared ? "One agent answers every chat." : "Each conversation shows up in Agents, as an agent whose name starts with ch_."}</li>
      </ul>
    );
  }
  if (channel.adapter === "slack") {
    return (
      <ul className="grid list-disc gap-1.5 pl-4 text-[13px]/5">
        <li>Invite the app to a channel and mention it: it answers in a thread. Later messages in that thread reach it as context; mention it again to ask.</li>
        <li>Direct messages to the app reach it too.</li>
        <li>Files people share are saved to the agent's files.</li>
        <li>To change the app's name or icon, open it at {slackApps}.</li>
      </ul>
    );
  }
  if (channel.adapter === "email") {
    return (
      <ul className="grid list-disc gap-1.5 pl-4 text-[13px]/5">
        <li>Email the address. The reply comes from it, in the same thread, and a reply to any message joins that conversation.</li>
        <li>Attachments are saved to the agent's files.</li>
        <li>To use your own domain, forward its mail to this address. Replies still come from this address.</li>
      </ul>
    );
  }
  return null;
}

const LIMITS: Record<string, string[]> = {
  telegram: [
    "In groups it only answers mentions and replies to it.",
    "Files over 20 MB don't reach the agent.",
    "It can't answer as an agent you already made: each conversation gets its own.",
  ],
  slack: [
    "There's no Add to Slack button yet: you make the Slack app yourself, for one workspace.",
    "In a channel it answers @mentions only; the rest of a thread is context.",
    "It can't answer as an agent you already made: each conversation gets its own.",
  ],
  email: [
    "Replies come from this address, not your own domain.",
    "Automatic mail (auto-replies, bounces, mailing lists) is dropped.",
    "It can't answer as an agent you already made: each email thread gets its own.",
  ],
  http: [
    "It can't answer as an agent you already made: each threadId or endUser gets its own.",
    "Its URL, reply URL and signing secret can't be changed: add a new channel for new ones.",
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

function Limits({ channel, kind }: { channel?: Channel; kind?: Kind }) {
  const key = channel ? (isLegacyChannel(channel) ? `legacy-${channel.kind}` : channel.adapter!) : kind!;
  const limits = LIMITS[key];
  if (!limits) return null;
  return (
    <Disclosure title="What this channel can't do yet">
      <ul className="text-muted-foreground grid list-disc gap-1.5 pl-4 text-[13px]/5">
        {limits.map(limit => <li key={limit}>{limit}</li>)}
      </ul>
    </Disclosure>
  );
}

// ---- test it, and what happened

function TestPanel({ channel }: { channel: Channel }) {
  const [text, setText] = useState("");
  const [result, setResult] = useState<ChannelTestResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const id = `test-${channel.id}`;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      setResult(await api<ChannelTestResult>(`${channelPath(channel.id)}/test`, { method: "POST", body: { text } }));
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-3">
      <p className="text-muted-foreground text-[13px]/5">
        Runs this channel's agent on a private test conversation. {platformOf(channel) ? `Nothing is sent to ${platformOf(channel)}.` : "Nothing is sent out."}
      </p>
      <ErrorAlert error={error} title="The test didn't run" className="mb-0" />
      <Label htmlFor={id} className="sr-only">Test message</Label>
      <Textarea id={id} rows={2} placeholder="Write what someone might send…" value={text} onChange={event => setText(event.target.value)} />
      <div>
        <Button type="submit" variant="outline" disabled={busy || !text.trim()}>
          {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}Send test
        </Button>
      </div>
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
    </form>
  );
}

/** An event's type and outcome, in words. */
const EVENT_WORDS: Record<string, string> = {
  "inbound received": "Message received",
  "inbound duplicate": "Same message again, ignored",
  "inbound access_denied": "Turned away: not allowed",
  "inbound rate_limited": "Turned away: over a limit",
  "inbound rejected": "Refused",
  "inbound dropped": "Ignored",
  "inbound context_note": "Kept as context",
  "turn run_started": "Run started",
  "turn completed": "Run finished",
  "turn failed": "Run failed",
  "turn retry": "Run retried",
  "turn cancelled": "Run stopped",
  "turn input_required": "Waiting for an answer",
  "turn empty_reply": "Run gave no reply",
  "outbound sent": "Reply sent",
  "outbound retry": "Reply retried",
  "outbound uncertain": "Reply may not have arrived",
  "outbound failed": "Reply not delivered",
  "pairing code_issued": "Pairing code made",
  "pairing paired": "Paired",
  "pairing no_match": "Wrong pairing code",
  "pairing rejected": "Pairing refused",
  "input answered": "Question answered",
  "action denied": "Answer refused",
  "config updated": "Settings saved",
  "channel disabled": "Turned off",
  "proactive queued": "Message it started",
};

function eventWords(event: ChannelEvent) {
  if (event.type === "test") return "Test run";
  return EVENT_WORDS[`${event.type} ${event.outcome ?? ""}`] ?? [event.type, event.outcome].filter(Boolean).join(" ");
}

const failedEvent = (event: ChannelEvent) =>
  event.outcome === "failed" || event.outcome === "uncertain" || event.outcome === "rejected" || event.outcome === "access_denied";

function Activity({ channel }: { channel: Channel }) {
  const res = useApi<{ events: ChannelEvent[]; undelivered: ChannelUndeliveredPart[] }>(`${channelPath(channel.id)}/events?limit=100`);
  const events = res.data?.events;
  const undelivered = res.data?.undelivered ?? [];
  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <p className="text-muted-foreground text-[13px]/5">The last 14 days: what arrived, what ran and what was sent. Never what was said.</p>
        <Button size="sm" variant="outline" onClick={() => void res.reload()} disabled={res.loading}>
          <RefreshCw data-icon="inline-start" className={cn(res.loading && "animate-spin")} />Refresh
        </Button>
      </div>
      <ErrorAlert error={res.error} title="Activity didn't load" className="mb-0" />
      {undelivered.length > 0 && (
        <Alert variant="warning">
          <AlertTriangle />
          <AlertTitle>{undelivered.length} {undelivered.length === 1 ? "reply" : "replies"} may not have been delivered</AlertTitle>
          <AlertDescription>
            <p>
              Not sure: it may or may not have arrived, and it isn't sent again, so nobody gets it twice. Not delivered: it was
              refused, or retrying stopped.
            </p>
            <ul className="mt-2 grid gap-1.5">
              {undelivered.map(part => (
                <li key={part.id} className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs/4">
                  {part.state === "failed"
                    ? <StatusBadge tone="destructive">Not delivered</StatusBadge>
                    : <StatusBadge tone="attention">Not sure</StatusBadge>}
                  <RelativeTime value={part.createdAt} className="text-muted-foreground" />
                  <span className="text-muted-foreground">{part.attempts} {part.attempts === 1 ? "try" : "tries"}</span>
                  {part.error && <code className="text-foreground min-w-0 font-mono break-all">{part.error}</code>}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      {!events ? (
        res.error ? null : <Skeleton className="h-24 w-full" />
      ) : events.length === 0 ? (
        <p className="text-muted-foreground text-[13px]/5">Nothing yet. Messages, runs and replies show up here.</p>
      ) : (
        <TableFrame className="max-h-80 overflow-y-auto">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>What happened</TableHead>
                <TableHead numeric>When</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {events.map(event => (
                <TableRow key={event.id} lines={event.detail || event.conversation ? 2 : 1}>
                  <TableCell className="max-w-0 w-full">
                    <span className="flex min-w-0 items-center gap-1.5">
                      {failedEvent(event) && <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />}
                      <span className="min-w-0 truncate">{eventWords(event)}</span>
                    </span>
                    {(event.detail || event.conversation) && (
                      <TableMeta className="font-mono text-xs/[18px]">{[event.detail, event.conversation].filter(Boolean).join(" · ")}</TableMeta>
                    )}
                  </TableCell>
                  <TableCell numeric className="text-muted-foreground align-top pt-3.5"><RelativeTime value={event.at} /></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableFrame>
      )}
    </>
  );
}

// ---- a channel, top to bottom

type ChannelDetail = Channel & { summary?: ChannelSummary };

/**
 * A channel, top to bottom: its status (with what to do when something's wrong), where people reach it, a few details,
 * then pairing and setup (open until it's ready), a test, its activity, and what it can't do yet (closed).
 */
function ChannelBody({ channel, summary, created, secret, note, pairing, onPairing, onChanged, onTurnOn, onReconnect, onNewSlack }: {
  channel: Channel;
  summary?: ChannelSummary;
  /** Just made: setup starts open, and there's no test or activity yet. */
  created?: boolean;
  /** The signing secret it was made with, shown this once. */
  secret?: string;
  /** Under the status: what else happened when it was made. */
  note?: ReactNode;
  pairing?: ChannelPairing;
  onPairing: (pairing: ChannelPairing) => void;
  /** It changed here (Slack connected): the new channel. */
  onChanged: (channel: Channel) => void;
  onTurnOn?: () => void;
  /** Turned off by its platform: paste a new token. */
  onReconnect?: () => void;
  onNewSlack?: () => void;
}) {
  const legacy = isLegacyChannel(channel);
  const kind = kindOf(channel);
  const url = inboundUrl(channel);
  const owner = summary?.owner ?? channel.access?.owner;
  const paired = summary?.paired ?? !!owner;
  const unpaired = needsPairing(channel, paired);
  const pending = channel.status === "pending_credentials";
  const undelivered = (summary?.uncertain ?? 0) + (summary?.failed ?? 0);
  const address = emailAddress(channel);
  const credentials = Object.entries(channel.credentials ?? {});

  const status = cantReply(channel) ? (
    <Alert variant="warning">
      <AlertTriangle />
      <AlertTitle>Replies won't reach Slack: this channel has no incoming webhook URL.</AlertTitle>
      <AlertDescription>
        <p>An older Slack channel's webhook can't be added later. A new Slack channel replies through your own Slack app.</p>
        {onNewSlack && <Button size="sm" className="mt-2.5" onClick={onNewSlack}><Plus data-icon="inline-start" />New Slack channel</Button>}
      </AlertDescription>
    </Alert>
  ) : pending ? (
    <Alert variant="warning">
      <ListChecks />
      <AlertTitle>{created ? "Two steps in Slack and it's live" : "Finish connecting it to Slack"}</AlertTitle>
      <AlertDescription>Make the Slack app from its manifest, then paste its credentials below. Until then it answers no one.</AlertDescription>
    </Alert>
  ) : disconnected(channel) ? (
    <Alert variant="warning">
      <AlertTriangle />
      <AlertTitle>
        {channel.statusReason === "app_uninstalled"
          ? "Slack turned it off: the app was uninstalled"
          : `${platformOf(channel) ?? "The platform"} stopped accepting its bot token, so it's off`}
      </AlertTitle>
      <AlertDescription>
        {channel.statusReason === "app_uninstalled"
          ? "Install the app again, then paste its new bot token to turn it back on."
          : "Paste a new bot token to turn it back on."}
      </AlertDescription>
      {onReconnect && (
        <AlertAction><Button size="sm" variant="outline" onClick={onReconnect}>Reconnect</Button></AlertAction>
      )}
    </Alert>
  ) : channel.status === "disabled" ? (
    <StatusLine
      icon={<Power />}
      action={onTurnOn && <Button size="sm" variant="outline" onClick={onTurnOn}>Turn on</Button>}
    >
      Off: messages to it are turned away.
    </StatusLine>
  ) : unpaired ? (
    <Alert variant="warning">
      <ListChecks />
      <AlertTitle>{created ? "Added. Pair with it to start" : "Not paired yet"}</AlertTitle>
      <AlertDescription>Until you pair as its owner, it answers no one.</AlertDescription>
    </Alert>
  ) : created && channel.access?.mode === "anyone" && !legacy && kind !== "http" ? (
    <StatusLine icon={<Check />}>Ready. Anyone can message it now, so there's nothing to pair.</StatusLine>
  ) : (
    <StatusLine icon={<Check />}>Ready</StatusLine>
  );

  // Where people reach it, with copy.
  const reach = channel.adapter === "telegram" && channel.account?.username ? (
    <CopyField label="Bot" value={`https://t.me/${channel.account.username}`} copyLabel="Copy bot link" help="People open this link in Telegram to message the bot." />
  ) : channel.adapter === "email" && address ? (
    <CopyField label="Address" value={address} help="Email it, or forward mail from your own domain to it." />
  ) : channel.adapter === "slack" ? null : kind === "slack" ? (
    <CopyField label="Request URL" value={url} help="Slack sends each @mention here." />
  ) : (
    <CopyField
      label="URL"
      value={url}
      help={
        !created ? "Keep it private. Unless the channel has a signing secret, anyone who has the URL can message your agent."
          : secret ? "Requests need your API key or a signature made with the secret above."
            : "Keep it private: without a signing secret, anyone who has the URL can message your agent."
      }
    />
  );

  // An older Slack channel that can't reply is fixed by a new channel, not by its steps: they stay closed.
  const setupOpen = created || pending || unpaired || !!pairing;

  return (
    <>
      {status}
      {undelivered > 0 && !created && (
        <Alert variant="warning">
          <AlertTriangle />
          <AlertTitle>{undelivered} {undelivered === 1 ? "reply" : "replies"} may not have been delivered</AlertTitle>
          <AlertDescription>Activity, below, says which.</AlertDescription>
        </Alert>
      )}
      {note}
      {secret && (
        <div className="grid gap-2">
          <span className="text-[13px]/5 font-medium">Signing secret</span>
          <SecretReveal value={secret} docs="channels" docsLabel="Channels docs">
            Keep it on the server that posts to this channel: it signs each request, so the URL alone can't start runs.
          </SecretReveal>
        </div>
      )}
      {reach}
      <dl className="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4 gap-y-2 text-[13px]/5">
        <dt className="text-muted-foreground">Answers with</dt>
        <dd className="min-w-0">
          {channel.definition
            ? <RefLink to={`definitions?edit=${encodeURIComponent(channel.definition)}`}>{channel.definition}</RefLink>
            : <span>No definition <span className="text-muted-foreground">(default model, no instructions)</span></span>}
        </dd>
        {channel.access && kind !== "http" && (
          <>
            <dt className="text-muted-foreground">Who can use it</dt>
            <dd className="min-w-0">
              {accessLabel(kind, channel.access.mode)}
              {channel.access.mode === "allowlist" && channel.access.allow.length > 0 && (
                <span className="text-muted-foreground block truncate font-mono text-xs/5">{channel.access.allow.join(", ")}</span>
              )}
              {pairs(channel) && (paired || ownerNeeded(channel)) && <span className="text-muted-foreground"> · {paired ? "paired" : "not paired"}</span>}
            </dd>
          </>
        )}
        {channel.scope && (
          <>
            <dt className="text-muted-foreground">Conversations</dt>
            <dd className="min-w-0">
              {scopeLabel(kind, channel.scope)}
              {summary && (
                <span className="text-muted-foreground"> · {summary.conversations ? `${summary.conversations.toLocaleString("en-US")} so far` : "none yet"}</span>
              )}
            </dd>
          </>
        )}
        {channel.adapter === "slack" && channel.account?.team && (
          <>
            <dt className="text-muted-foreground">Workspace</dt>
            <dd className="min-w-0 truncate">{channel.account.team}</dd>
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
        <dt className="text-muted-foreground">Created</dt>
        <dd className="min-w-0"><RelativeTime value={channel.createdAt} /></dd>
      </dl>

      {pending ? (
        <Disclosure title="Connect it to Slack" defaultOpen>
          <SlackConnect channel={channel} onConnected={onChanged} />
        </Disclosure>
      ) : pairs(channel) && channel.status === "active" ? (
        <Disclosure title="Pairing" meta={paired ? "paired" : undefined} defaultOpen={unpaired || !!pairing}>
          <Pairing channel={channel} owner={owner} pairing={pairing} onPairing={onPairing} />
        </Disclosure>
      ) : null}
      {kind === "slack" && legacy ? (
        <Disclosure title="Connect it to Slack" defaultOpen={setupOpen}><SlackWebhookSteps /></Disclosure>
      ) : kind === "http" || legacy ? (
        <Disclosure title="How to use it" defaultOpen={created}><HttpSteps channel={channel} url={url} /></Disclosure>
      ) : !pending && (
        <Disclosure title="How it works"><HowItWorks channel={channel} /></Disclosure>
      )}
      {!created && (
        <>
          <Disclosure title="Send a test message"><TestPanel channel={channel} /></Disclosure>
          <Disclosure title="Activity" meta={undelivered > 0 ? `${undelivered} not delivered` : undefined}>
            <Activity channel={channel} />
          </Disclosure>
        </>
      )}
      <Limits channel={channel} />
    </>
  );
}

function SheetTitleRow({ channel }: { channel: Channel }) {
  return (
    <SheetTitle className="flex min-w-0 items-center gap-2">
      <KindIcon kind={kindOf(channel)} className="text-foreground" />
      <span className="truncate">{channel.name}</span>
    </SheetTitle>
  );
}

function sheetDescription(channel: Channel, suffix?: string) {
  const account = accountLine(channel);
  const legacy = isLegacyChannel(channel);
  return [`${kindLabel(channel)} channel${legacy ? " (legacy)" : ""}`, channel.adapter === "email" ? undefined : account, suffix].filter(Boolean).join(" · ");
}

// ---- one channel's sheet

function ChannelSheet({ listed, onClose, onEdit, onDelete, onNewSlack, onChanged }: {
  listed: Channel;
  onClose: () => void;
  onEdit: (channel: Channel) => void;
  onDelete: (channel: Channel) => void;
  onNewSlack: () => void;
  /** Something changed here: the list reads again. */
  onChanged: () => void;
}) {
  // One request when it opens: the channel with its summary (owner, conversations, undelivered replies).
  const res = useApi<ChannelDetail>(channelPath(listed.id));
  const [local, setLocal] = useState<Channel>();
  const [pairing, setPairing] = useState<ChannelPairing>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [reconnecting, setReconnecting] = useState(false);
  const channel: Channel = local ?? res.data ?? listed;
  const summary = res.data?.summary;
  const legacy = isLegacyChannel(channel);
  const switchable = !legacy && (channel.status === "active" || channel.status === "disabled") && !disconnected(channel);
  // Slack or Telegram turned it off: a new bot token turns it back on.
  const reconnectable = disconnected(channel) && (channel.adapter === "slack" || channel.adapter === "telegram");

  /** It changed here (Slack connected, or reconnected): show the new channel, then read it again with its summary. */
  function changed(updated: Channel) {
    setLocal(updated);
    if (updated.pairingCode) setPairing({ code: updated.pairingCode, expiresAt: updated.pairingExpiresAt ?? 0, pairUrl: updated.pairUrl ?? null });
    void res.reload().then(() => setLocal(undefined));
    onChanged();
  }

  async function setStatus(status: "active" | "disabled") {
    setBusy(true);
    setError(undefined);
    try {
      setLocal(await api<Channel>(channelPath(channel.id), { method: "PATCH", body: { status } }));
      setPairing(undefined);
      await res.reload();
      setLocal(undefined);
      onChanged();
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open onOpenChange={open => { if (!open) onClose(); }}>
      <SheetContent>
        <SheetHeader>
          <SheetTitleRow channel={channel} />
          <SheetDescription>{sheetDescription(channel)}</SheetDescription>
        </SheetHeader>
        <SheetBody>
          <ErrorAlert error={error} title={channel.status === "disabled" ? "It didn't turn on" : "It didn't turn off"} className="mb-0" />
          <ChannelBody
            channel={channel}
            summary={summary}
            pairing={pairing}
            onPairing={setPairing}
            onChanged={changed}
            onTurnOn={() => void setStatus("active")}
            onReconnect={reconnectable ? () => setReconnecting(true) : undefined}
            onNewSlack={onNewSlack}
          />
          <div className="border-t pt-4">
            <Button variant="outline" size="sm" onClick={() => onDelete(channel)}><Trash2 data-icon="inline-start" />Delete channel</Button>
          </div>
        </SheetBody>
        {/* One row on phones too: three stacked buttons would take a third of the sheet. */}
        <SheetFooter className="max-sm:flex-row max-sm:[&>*]:flex-1">
          {switchable && channel.status === "active" && (
            <Button variant="outline" className="sm:mr-auto" disabled={busy} onClick={() => void setStatus("disabled")}>
              {busy ? <Loader2 data-icon="inline-start" className="animate-spin" /> : <Power data-icon="inline-start" />}Turn off
            </Button>
          )}
          <Button variant="outline" onClick={() => onEdit(channel)}><Pencil data-icon="inline-start" />Edit</Button>
          <Button variant="outline" onClick={onClose}>Done</Button>
        </SheetFooter>
        {reconnecting && (
          <ReconnectDialog
            channel={channel}
            onClose={() => setReconnecting(false)}
            onReconnected={updated => {
              setReconnecting(false);
              changed(updated);
            }}
          />
        )}
      </SheetContent>
    </Sheet>
  );
}

// ---- edit a channel

function EditChannelSheet({ channel, definitions, onClose, onSaved }: {
  channel: Channel;
  definitions?: Definition[];
  onClose: () => void;
  onSaved: () => void;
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
  const [limits, setLimits] = useState<Record<keyof ChannelLimits, string>>(() => {
    const out = {} as Record<keyof ChannelLimits, string>;
    for (const field of LIMIT_FIELDS) out[field.key] = String(channel.limits?.[field.key] ?? "");
    return out;
  });
  const [botToken, setBotToken] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const hasAccess = !legacy && kind !== "http";
  const secrets = !legacy && (kind === "telegram" || kind === "slack");
  const nameError = !name.trim() ? "Give the channel a name." : undefined;
  const accessError = hasAccess ? accessProblem(access) : undefined;
  const badLimit = (key: keyof ChannelLimits) => {
    const value = limits[key].trim();
    return value !== "" && !/^[1-9]\d*$/.test(value);
  };
  const limitError = limitFields(kind).some(field => badLimit(field.key)) ? "Limits are whole numbers from 1." : undefined;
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
        if (access.mode !== was?.mode || (access.mode === "allowlist" && allow.join("\n") !== (was?.allow ?? []).join("\n"))) {
          body.access = accessBody(access);
        }
      }
      const limitBody: Partial<ChannelLimits> = {};
      for (const field of limitFields(kind)) {
        const value = Number(limits[field.key]);
        if (limits[field.key].trim() && value !== channel.limits?.[field.key]) limitBody[field.key] = value;
      }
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
      await api(channelPath(channel.id), { method: "PATCH", body });
      onSaved();
    } catch (caught) {
      setError((caught as Error).message);
      revealFirstInvalid(form);
    } finally {
      setBusy(false);
    }
  }

  const contents = [
    ...(!legacy ? ["conversations", "limits"] : []),
    ...(secrets ? [kind === "slack" ? "credentials" : "bot token"] : []),
  ].join(", ");
  const masked = channel.credentials ?? {};

  return (
    <Sheet open onOpenChange={open => { if (!open) onClose(); }}>
      <SheetContent>
        <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col">
          <SheetHeader>
            <SheetTitle>Edit {channel.name}</SheetTitle>
            <SheetDescription>{sheetDescription(channel)}</SheetDescription>
          </SheetHeader>
          <SheetBody>
            <ErrorAlert error={error} title="Nothing was saved" className="mb-0" />
            <Field id="edit-channel-name" label="Name" error={checked ? nameError : undefined} help="Only you see it, to tell channels apart.">
              <Input
                id="edit-channel-name"
                autoComplete="off"
                spellCheck={false}
                value={name}
                {...invalidProps(checked && nameError, "edit-channel-name")}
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
            {hasAccess && <AccessField kind={kind} value={access} onChange={setAccess} error={checked ? accessError : undefined} idPrefix="edit-channel" />}
            {contents && (
              <Advanced contents={contents} open={advanced} onOpenChange={setAdvanced} className="border-t pt-4">
                {!legacy && <ScopeField kind={kind} value={scope} onChange={setScope} id="edit-channel-scope" />}
                {!legacy && (
                  <fieldset className="grid gap-3">
                    <legend className="mb-2 text-[13px]/5 font-medium">Limits</legend>
                    <div className="grid gap-3 sm:grid-cols-2">
                      {limitFields(kind).map(field => (
                        <div key={field.key} className="grid gap-1.5">
                          <Label htmlFor={`limit-${field.key}`} className="font-normal">{field.label}</Label>
                          <Input
                            id={`limit-${field.key}`}
                            inputMode="numeric"
                            className="font-mono"
                            value={limits[field.key]}
                            {...invalidProps(checked && badLimit(field.key), "edit-channel-limits")}
                            onChange={event => setLimits(current => ({ ...current, [field.key]: event.target.value }))}
                          />
                        </div>
                      ))}
                    </div>
                    {checked && limitError
                      ? <p id={errorId("edit-channel-limits")} role="alert" className="text-destructive text-xs/4">{limitError}</p>
                      : <p className="text-muted-foreground text-xs/4">Messages a sender can start. Past a limit they're told once, then ignored until it resets.</p>}
                  </fieldset>
                )}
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

function NewChannelSheet({ initialKind, definitions, agents, onClose, onCreated }: {
  initialKind?: Kind;
  definitions?: Definition[];
  agents?: AgentSummary[];
  onClose: () => void;
  onCreated: () => void;
}) {
  const [kind, setKind] = useState<Kind | undefined>(initialKind);
  const [name, setName] = useState("");
  // Nothing is picked until the person picks: a definition, an agent's setup to copy, or no definition.
  const [definition, setDefinition] = useState("");
  const [access, setAccess] = useState<AccessState>({ mode: initialKind === "email" ? "allowlist" : "owner", allow: "", confirmed: false });
  const [scope, setScope] = useState<ChannelScope>("thread");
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
  const [created, setCreated] = useState<{ channel: Channel; secret?: string }>();
  const [pairing, setPairing] = useState<ChannelPairing>();
  // Set when the channel answers with an agent's setup: the definition made from it, and what couldn't be copied.
  const [copied, setCopied] = useState<{ slug: string; skipped: string[] }>();
  const startable = ownAgents(agents);
  const pickedAgent = definition.startsWith(AGENT) ? startable.find(agent => agent.id === definition.slice(AGENT.length)) : undefined;

  const http = kind === "http";
  // A copied setup is saved as `<agent>-<channel>`, so each channel gets its own and none is overwritten.
  const namePart = slugPart(name);
  const copySlug = pickedAgent && namePart ? `${pickedAgent.key}-${namePart}` : undefined;
  const takenSlug = copySlug && definitions?.some(def => def.slug === copySlug) ? copySlug : undefined;

  const nameError = !name.trim() ? "Give the channel a name." : undefined;
  const answerError = !definition ? "Pick what answers its messages: a definition, an agent's setup, or no definition." : undefined;
  const tokenError = kind === "telegram" && !botToken.trim() ? "Paste the bot token from @BotFather." : undefined;
  const accessError = kind && !http ? accessProblem(access) : undefined;
  const replyError = http && replyUrl.trim() && !isHttpUrl(replyUrl) ? "Use a URL that starts with https://." : undefined;
  const invalid = !!(nameError || answerError || tokenError || accessError || replyError);

  function choose(next: Kind) {
    setKind(next);
    setScope(CHANNEL_SCOPES[next][0]!);
    // Email is a public source: it starts on an allowlist. The others start with "only me".
    setAccess({ mode: next === "email" ? "allowlist" : "owner", allow: "", confirmed: false });
    setChecked(false);
    setError(undefined);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!kind) return;
    setChecked(true);
    if (invalid || takenSlug) {
      if (replyError) setAdvanced(true);
      revealFirstInvalid(form);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      // Answering with an agent's setup: save it as a definition of its own, then use that.
      let slug = definition !== NONE && !pickedAgent ? definition : undefined;
      if (pickedAgent && copySlug) {
        const path = `/v2/definitions/${encodeURIComponent(copySlug)}`;
        try {
          await api<Definition>(path);
          throw new Error(`A definition named ${copySlug} already exists. Give the channel another name, or pick that definition instead.`);
        } catch (caught) {
          if (!(caught instanceof ApiError && caught.status === 404)) throw caught;
        }
        const setup = await agentSetup(pickedAgent.id);
        await api(path, { method: "PUT", body: setup.config });
        slug = copySlug;
        setCopied({ slug, skipped: setup.skipped });
        setDefinition(slug);
      }
      const settings = {
        ...(address.trim() ? { address: address.trim() } : {}),
        ...(fromName.trim() ? { fromName: fromName.trim() } : {}),
      };
      const sent = http ? secret.trim() : "";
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
          ...(http && replyUrl.trim() ? { outboundUrl: replyUrl.trim() } : {}),
          ...(sent ? { secret: sent } : {}),
        },
      });
      // Our secret is shown once, now.
      setCreated({ channel, secret: sent || undefined });
      if (channel.pairingCode) setPairing({ code: channel.pairingCode, expiresAt: channel.pairingExpiresAt ?? 0, pairUrl: channel.pairUrl ?? null });
      onCreated();
    } catch (caught) {
      setError((caught as Error).message);
      revealFirstInvalid(form);
    } finally {
      setBusy(false);
    }
  }

  if (created) {
    const channel = created.channel;
    return (
      <Sheet open onOpenChange={open => { if (!open) onClose(); }}>
        <SheetContent>
          <SheetHeader>
            <SheetTitleRow channel={channel} />
            <SheetDescription>{sheetDescription(channel, "just added")}</SheetDescription>
          </SheetHeader>
          <SheetBody>
            <ChannelBody
              channel={channel}
              created
              secret={created.secret}
              pairing={pairing}
              onPairing={setPairing}
              onChanged={updated => {
                setCreated(current => current && { ...current, channel: updated });
                if (updated.pairingCode) setPairing({ code: updated.pairingCode, expiresAt: updated.pairingExpiresAt ?? 0, pairUrl: updated.pairUrl ?? null });
                onCreated();
              }}
              note={copied && (
                <p className="text-muted-foreground text-[13px]/5">
                  The agent's setup is saved as the definition <RefLink to={`definitions?edit=${encodeURIComponent(copied.slug)}`}>{copied.slug}</RefLink>; edit it to change how this channel answers.
                  {copied.skipped.length ? ` Its ${copied.skipped.join(" and ")} weren't copied, because their keys can't be read back: add them to the definition.` : ""}
                </p>
              )}
            />
          </SheetBody>
          <SheetFooter>
            <Button variant="outline" onClick={onClose}>Done</Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    );
  }

  const definitionField = (
    <Field
      id="channel-definition"
      label="Answers with"
      error={
        checked && answerError ? answerError
          : takenSlug ? `A definition named ${takenSlug} already exists. Give the channel another name, or pick that definition instead.`
            : undefined
      }
      help={
        pickedAgent
          ? <>Saves a copy of <span className="text-foreground font-mono">{pickedAgent.key}</span>'s setup as the definition <span className="text-foreground font-mono">{copySlug ?? `${pickedAgent.key}-…`}</span>. Later changes to the agent won't apply to this channel.</>
          : definition === NONE
            ? "Each conversation's agent uses the default model, with no instructions or tools."
            : definition
              ? "Each conversation gets its own agent, made from this definition. Edits to the definition reach them from their next message."
              : "The model, instructions and tools its agents start with."
      }
    >
      <Select value={definition} onValueChange={value => setDefinition(String(value))}>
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
                {(definitions ?? []).map(def => <SelectItem key={def.slug} value={def.slug}><span className="font-mono">{def.slug}</span></SelectItem>)}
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
                    <span><span className="font-mono">{agent.key}</span><span className="text-muted-foreground"> · agent</span></span>
                  </SelectItem>
                ))}
              </SelectGroup>
            </>
          )}
        </SelectContent>
      </Select>
    </Field>
  );

  return (
    <Sheet open onOpenChange={open => { if (!open) onClose(); }}>
      <SheetContent>
        <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col">
          <SheetHeader>
            <SheetTitle>Add a channel</SheetTitle>
            <SheetDescription>Each message that arrives starts a run.</SheetDescription>
          </SheetHeader>
          <SheetBody>
            <ErrorAlert error={error} title="The channel wasn't added" className="mb-0" />
            <div className="grid gap-2">
              <span id="channel-kind-label" className="text-[13px]/5 font-medium">Where do messages come from?</span>
              <RadioGroup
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
              <p className="text-muted-foreground text-xs/4">{scopeLine(kind, scope)}</p>
            </div>
            {kind && (
              <>
                <Field id="channel-name" label="Name" error={checked ? nameError : undefined} help="Only you see it, to tell channels apart.">
                  <Input
                    id="channel-name"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={KINDS[kind].placeholder}
                    value={name}
                    {...invalidProps(checked && nameError, "channel-name")}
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
                {kind === "slack" && (
                  <p className="text-muted-foreground flex items-start gap-2 text-[13px]/5">
                    <ListChecks aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                    <span>Two steps after you add it: make the Slack app from a link we give you, then paste its bot token and signing secret.</span>
                  </p>
                )}
                {kind === "email" && (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field id="channel-address" label="Address" optional help="The part before the @. Leave it empty and we pick one.">
                      <Input id="channel-address" autoComplete="off" spellCheck={false} placeholder="support" className="font-mono" value={address} onChange={event => setAddress(event.target.value)} />
                    </Field>
                    <Field id="channel-from-name" label="Sender name" optional help="Shown on its replies.">
                      <Input id="channel-from-name" autoComplete="off" placeholder="Support" value={fromName} onChange={event => setFromName(event.target.value)} />
                    </Field>
                  </div>
                )}
                {definitionField}
                {!http && (
                  <AccessField kind={kind} value={access} onChange={setAccess} error={checked ? accessError : undefined} idPrefix="channel" />
                )}
                {kind === "email" && (
                  <p className="text-muted-foreground text-xs/4">
                    Anyone can send email to an address, so mail whose sender can't be verified never reaches the agent unless it's open to anyone.
                  </p>
                )}
                <Advanced
                  contents={http ? "conversations, reply URL, signing secret" : "conversations"}
                  open={advanced}
                  onOpenChange={setAdvanced}
                  className="border-t pt-4"
                >
                  <ScopeField kind={kind} value={scope} onChange={setScope} id="channel-scope" />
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
                <Limits kind={kind} />
              </>
            )}
          </SheetBody>
          <SheetFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy || !kind}>
              {busy && <Loader2 className="animate-spin" data-icon="inline-start" />}Create channel
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}

// ---- the page

export function ChannelsPage() {
  const channelsRes = useApi<{ channels: Channel[] }>("/v2/channels");
  const defsRes = useApi<{ definitions: Definition[] }>("/v2/definitions");
  // Add a channel, with Slack already chosen when it comes from a Slack channel that can't reply.
  const [creating, setCreating] = useState<{ kind?: Kind }>();
  // The agent list is only for "copy an agent's setup" in Add a channel: fetched once, when that opens.
  const agentsRes = useApi<{ agents: AgentSummary[] }>(creating ? "/v2/agents" : undefined);
  const [open, setOpen] = useState<Channel>();
  // Editing, and whether to go back to the channel's sheet after.
  const [editing, setEditing] = useState<{ channel: Channel; back: boolean }>();
  const [deleting, setDeleting] = useState<Channel>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const channels = channelsRes.data?.channels;
  const reload = () => void channelsRes.reload();

  async function remove(channel: Channel) {
    setError(undefined);
    setNotice(undefined);
    try {
      const result = await api<{ deleted: boolean; disconnected?: boolean; disconnectError?: string }>(channelPath(channel.id), { method: "DELETE" });
      if (result.disconnectError || result.disconnected === false) {
        setNotice(`We couldn't remove its webhook from ${platformOf(channel) ?? "the platform"}${result.disconnectError ? ` (${result.disconnectError})` : ""}. Remove it there to stop messages arriving.`);
      }
      setOpen(undefined);
      await channelsRes.reload();
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function turn(channel: Channel, status: "active" | "disabled") {
    setError(undefined);
    try {
      await api(channelPath(channel.id), { method: "PATCH", body: { status } });
      await channelsRes.reload();
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  function rowItems(channel: Channel): RowMenuItem[] {
    const items: RowMenuItem[] = [
      { label: "Open", icon: <ListChecks />, onSelect: () => setOpen(channel) },
      { label: "Edit", icon: <Pencil />, onSelect: () => setEditing({ channel, back: false }) },
    ];
    if (!isLegacyChannel(channel) && channel.status === "active") {
      items.push({ label: "Turn off", description: "Messages to it are turned away until you turn it on.", icon: <Power />, onSelect: () => void turn(channel, "disabled") });
    } else if (!isLegacyChannel(channel) && channel.status === "disabled" && !disconnected(channel)) {
      items.push({ label: "Turn on", icon: <Power />, onSelect: () => void turn(channel, "active") });
    }
    const address = channel.adapter === "email" ? emailAddress(channel) : undefined;
    if (address) {
      items.push({ label: "Copy address", icon: <Copy />, onSelect: () => void navigator.clipboard?.writeText(address) });
    } else if (channel.adapter === "http" || isLegacyChannel(channel)) {
      const url = inboundUrl(channel);
      items.push({ label: "Copy URL", icon: <Copy />, onSelect: () => void navigator.clipboard?.writeText(url) });
    }
    items.push({ label: "Delete channel", icon: <Trash2 />, destructive: true, onSelect: () => setDeleting(channel) });
    return items;
  }

  const addButton = <Button onClick={() => setCreating({})}><Plus data-icon="inline-start" />Add channel</Button>;

  return (
    <>
      <TabIntro action={channels?.length ? addButton : undefined}>
        Messages in: each Telegram or Slack message, email or HTTP request starts a run.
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
        <EmptyState icon={<MessageSquare />} title="No channels yet" action={addButton} docs="channels" docsLabel="Channels docs">
          Connect Telegram, Slack, email or your own app. Each message starts a run, and each conversation gets an agent that remembers it.
        </EmptyState>
      ) : (
        <TableFrame>
          <Table>
            <TableHeader className="max-sm:hidden">
              <TableRow className="hover:bg-transparent">
                <TableHead>Name</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Access</TableHead>
                <TableHead>Definition</TableHead>
                <TableHead numeric>Created</TableHead>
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
                  <TableRow key={channel.id} lines={2} className="cursor-pointer max-sm:h-auto" onClick={() => setOpen(channel)}>
                    <TableCell className="max-sm:w-full max-sm:max-w-0 max-sm:py-2.5 sm:max-w-72">
                      <button
                        type="button"
                        className="group/name focus-visible:ring-ring focus-visible:ring-offset-background flex max-w-full min-w-0 cursor-pointer items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
                        onClick={event => {
                          event.stopPropagation();
                          setOpen(channel);
                        }}
                      >
                        <KindIcon kind={kind} />
                        <span className="sr-only">{label}: </span>
                        <TableName className="underline-offset-4 group-hover/name:underline">{channel.name}</TableName>
                      </button>
                      <TableMeta className="pl-6">
                        {/* Phones have no Status column: anything but Ready leads the line, so it's never cut off. */}
                        {status.label !== "Ready" && <span className={cn("sm:hidden", status.tone && "text-foreground")}>{status.label} · </span>}
                        {label}
                        {legacy && <> · legacy</>}
                        {account && <> · <span className={cn(channel.adapter === "email" && "font-mono text-xs")}>{account}</span></>}
                      </TableMeta>
                    </TableCell>
                    <TableCell className="max-sm:hidden"><Status status={status} /></TableCell>
                    <TableCell className="max-sm:hidden">
                      {channel.access && !legacy && kind !== "http" ? accessLabel(kind, channel.access.mode) : <EmptyCell label="No access settings" />}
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
        <ChannelSheet
          key={open.id}
          listed={open}
          onClose={() => setOpen(undefined)}
          onEdit={channel => {
            setOpen(undefined);
            setEditing({ channel, back: true });
          }}
          onDelete={channel => setDeleting(channel)}
          onNewSlack={() => {
            setOpen(undefined);
            setCreating({ kind: "slack" });
          }}
          onChanged={reload}
        />
      )}
      {editing && (
        <EditChannelSheet
          channel={editing.channel}
          definitions={defsRes.data?.definitions}
          onClose={() => {
            if (editing.back) setOpen(editing.channel);
            setEditing(undefined);
          }}
          onSaved={() => {
            if (editing.back) setOpen(editing.channel);
            setEditing(undefined);
            reload();
          }}
        />
      )}
      {creating && (
        <NewChannelSheet
          initialKind={creating.kind}
          definitions={defsRes.data?.definitions}
          agents={agentsRes.data?.agents}
          onClose={() => setCreating(undefined)}
          onCreated={() => {
            reload();
            void defsRes.reload();
          }}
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
    case "telegram": return "The bot stops answering, and its webhook is removed from Telegram.";
    case "slack": return "The Slack app stops getting answers; delete the app itself at api.slack.com/apps.";
    case "email": return "Its address stops taking mail, and can be given to a new channel.";
    default: return "Messages sent to its URL will be turned away.";
  }
}
