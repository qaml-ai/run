import { useState, type FormEvent, type ReactNode } from "react";
import { AlertTriangle, ArrowLeft, ArrowUpRight, Globe, Hash, Loader2, Mail, MessageCircle, Plus, RefreshCw, Send } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Eyebrow } from "@/components/ui/eyebrow";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { CodeBlock, ConfirmButton, CopyButton, EmptyState, ErrorAlert, PageHeader } from "@/components/common";
import {
  api, CHANNEL_ACCESS, CHANNEL_SCOPES, formatAgo, formatTime, isLegacyChannel, useApi,
  type Channel, type ChannelAccessMode, type ChannelAdapter, type ChannelEvent, type ChannelLimits, type ChannelPairing,
  type ChannelScope, type ChannelSummary, type ChannelTestResult, type ChannelUndeliveredPart, type Definition,
} from "@/lib/api";

const NONE = "__none__";

const KINDS: { kind: ChannelAdapter; label: string; icon: ReactNode; help: string }[] = [
  { kind: "telegram", label: "Telegram", icon: <Send />, help: "A bot people message on Telegram. Paste its token from @BotFather." },
  { kind: "slack", label: "Slack", icon: <Hash />, help: "A Slack app in your workspace, created from a manifest." },
  { kind: "http", label: "HTTP", icon: <Globe />, help: "Your own server posts messages; the reply comes back in the response." },
  { kind: "email", label: "Email", icon: <Mail />, help: "An address that answers email." },
];

const KIND_LABEL: Record<string, string> = { telegram: "Telegram", slack: "Slack", http: "HTTP", email: "Email" };

const SCOPE_LABEL: Record<ChannelScope, string> = {
  thread: "Thread: one agent per thread",
  chat: "Chat: one agent per chat or channel",
  user: "User: one agent per person",
  shared: "Shared: one agent for everything",
  key: "Key: a custom template",
};
const HTTP_SCOPE_LABEL: Partial<Record<ChannelScope, string>> = {
  thread: "Thread: one agent per thread id",
  user: "User: one agent per end user",
};

const ACCESS_LABEL: Record<ChannelAccessMode, string> = {
  owner: "Only me",
  allowlist: "Allowlist",
  workspace: "My workspace",
  anyone: "Anyone",
};

function accessHelp(kind: ChannelAdapter, mode: ChannelAccessMode) {
  switch (mode) {
    case "owner": return kind === "email" ? "Only your paired address." : "Only you, once you pair with the bot.";
    case "allowlist": return kind === "email" ? "Addresses or @domains you list." : "People you list (ids or @handles).";
    case "workspace": return kind === "email" ? "Anyone at your paired address's domain." : "Anyone in the Slack workspace the app is in.";
    case "anyone": return "Anyone who finds it, on your credit.";
  }
}

const LIMIT_FIELDS: { key: keyof ChannelLimits; label: string }[] = [
  { key: "perSenderPerMinute", label: "Per sender a minute" },
  { key: "perSenderPerDay", label: "Per sender a day" },
  { key: "perChannelPerDay", label: "Turns a day" },
  { key: "proactivePerDay", label: "Proactive sends a day" },
];

const channelPath = (id: string) => `/v2/channels/${encodeURIComponent(id)}`;

const splitEntries = (text: string) => text.split(/[\s,]+/).map(entry => entry.trim()).filter(Boolean);

function kindOf(channel: Channel): string {
  return channel.adapter ?? channel.kind;
}

function StatusBadge({ channel }: { channel: Channel }) {
  if (isLegacyChannel(channel) || !channel.status) return null;
  if (channel.status === "active") return <Badge>Active</Badge>;
  if (channel.status === "pending_credentials") return <Badge variant="outline">Needs credentials</Badge>;
  return <Badge variant="secondary">Disabled</Badge>;
}

function KindBadges({ channel }: { channel: Channel }) {
  return (
    <div className="flex flex-wrap gap-1">
      <Badge variant="outline">{KIND_LABEL[kindOf(channel)] ?? kindOf(channel)}</Badge>
      {isLegacyChannel(channel) && <Badge variant="secondary">Legacy</Badge>}
    </div>
  );
}

function ownerLabel(channel: Channel) {
  if (isLegacyChannel(channel) || channel.adapter === "http") return <span className="text-muted-foreground">—</span>;
  return channel.access?.owner ? "Paired" : <span className="text-muted-foreground">Not paired</span>;
}

/** A value to copy, in Geist Mono since it keeps its case. */
function CopyValue({ value, label }: { value: string; label: string }) {
  return (
    <div className="bg-muted flex min-w-0 items-center gap-1 border py-1 pr-1 pl-2">
      <code className="min-w-0 flex-1 truncate font-mono text-xs">{value}</code>
      <CopyButton value={value} label={label} />
    </div>
  );
}

function ExternalButton({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Button asChild>
      <a href={href} target="_blank" rel="noreferrer">{children}<ArrowUpRight /></a>
    </Button>
  );
}

function Field({ label, htmlFor, hint, children }: { label: string; htmlFor?: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={htmlFor}>{label}</Label>
      {children}
      {hint && <p className="text-muted-foreground text-xs">{hint}</p>}
    </div>
  );
}

// ---- Access ----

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
  if (state.mode === "anyone" && !state.confirmed) return "Confirm that anyone may use the agent.";
  if (state.mode === "allowlist" && splitEntries(state.allow).length === 0) return "Add at least one allowlist entry.";
  return undefined;
}

function AccessEditor({ kind, value, onChange, idPrefix }: {
  kind: ChannelAdapter; value: AccessState; onChange: (next: AccessState) => void; idPrefix: string;
}) {
  const modes = CHANNEL_ACCESS[kind];
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-2 text-xs font-medium">Who can use it</legend>
      {modes.map(mode => (
        <label key={mode} className="flex items-start gap-2 text-sm">
          <input
            type="radio"
            name={`${idPrefix}-access`}
            className="mt-1"
            checked={value.mode === mode}
            onChange={() => onChange({ ...value, mode })}
          />
          <span>
            {ACCESS_LABEL[mode]}
            <span className="text-muted-foreground block text-xs">{accessHelp(kind, mode)}</span>
          </span>
        </label>
      ))}
      {value.mode === "allowlist" && (
        <Field
          label="Allowlist entries"
          htmlFor={`${idPrefix}-allow`}
          hint={kind === "email" ? "Addresses or @domains, separated by commas or new lines." : "Platform user ids or @handles, separated by commas or new lines."}
        >
          <Textarea
            id={`${idPrefix}-allow`}
            rows={2}
            className="font-mono"
            placeholder={kind === "email" ? "me@example.com, @example.com" : "@alice, 123456789"}
            value={value.allow}
            onChange={event => onChange({ ...value, allow: event.target.value })}
          />
        </Field>
      )}
      {value.mode === "anyone" && (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertTitle>Anyone can use this agent</AlertTitle>
          <AlertDescription>
            <p>Anyone who finds the {kind === "email" ? "address" : "bot"} can start turns, and every turn spends your credit. The channel's limits still apply.</p>
            <label className="text-foreground mt-2 flex items-center gap-2">
              <input
                type="checkbox"
                checked={value.confirmed}
                onChange={event => onChange({ ...value, confirmed: event.target.checked })}
              />
              I understand anyone can use it and spend my credit
            </label>
          </AlertDescription>
        </Alert>
      )}
    </fieldset>
  );
}

function ScopeSelect({ kind, value, onChange, id }: { kind: ChannelAdapter; value: ChannelScope; onChange: (scope: ChannelScope) => void; id: string }) {
  const scopes = CHANNEL_SCOPES[kind].includes(value) ? CHANNEL_SCOPES[kind] : [...CHANNEL_SCOPES[kind], value];
  return (
    <Field label="Scope" htmlFor={id} hint="How conversations map to agents.">
      <Select value={value} onValueChange={next => onChange(next as ChannelScope)}>
        <SelectTrigger id={id} className="w-full"><SelectValue /></SelectTrigger>
        <SelectContent>
          {scopes.map(scope => (
            <SelectItem key={scope} value={scope}>{(kind === "http" ? HTTP_SCOPE_LABEL[scope] : undefined) ?? SCOPE_LABEL[scope]}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

// ---- Shared panels ----

function EmailWarning() {
  return (
    <Alert>
      <AlertTriangle />
      <AlertTitle>Email is a public source</AlertTitle>
      <AlertDescription>
        Anyone can send to an address. camelRun verifies senders only by SPF, DKIM and DMARC, so keep access to an allowlist unless the agent is meant for the public.
      </AlertDescription>
    </Alert>
  );
}

function PairingPanel({ pairUrl, code, expiresAt, kind }: { pairUrl?: string | null; code: string; expiresAt?: number; kind: string }) {
  return (
    <div className="bg-card flex flex-col gap-3 border p-3">
      <Eyebrow>Pair</Eyebrow>
      {pairUrl ? (
        <>
          <p className="text-sm">Open the bot and press Start to make yourself its owner.</p>
          <div><ExternalButton href={pairUrl}>Open bot to pair</ExternalButton></div>
          <p className="text-muted-foreground text-xs">Or send the bot <code className="font-mono">/start {code}</code>.</p>
        </>
      ) : (
        <p className="text-sm">
          {kind === "email" ? "Send an email to the address with" : "DM the bot"} <code className="font-mono">pair {code}</code> {kind === "email" ? "as its text" : ""} to make yourself its owner.
        </p>
      )}
      <CopyValue value={code} label="Copy pairing code" />
      {expiresAt && <p className="text-muted-foreground text-xs">Expires {formatTime(expiresAt)}.</p>}
    </div>
  );
}

function curlExample(webhookUrl: string) {
  return [
    `curl -X POST ${webhookUrl} \\`,
    `  -H "Authorization: Bearer $CAMELRUN_API_KEY" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '{ "text": "Hello!", "endUser": "user-1" }'`,
  ].join("\n");
}

function SlackCredentialsForm({ channelId, onConnected }: { channelId: string; onConnected: (channel: Channel) => void }) {
  const [botToken, setBotToken] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      onConnected(await api<Channel>(channelPath(channelId), {
        method: "PATCH",
        body: { credentials: { botToken: botToken.trim(), signingSecret: signingSecret.trim() } },
      }));
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <ErrorAlert error={error} className="mb-0" />
      <Field label="Bot token" htmlFor={`slack-token-${channelId}`} hint="OAuth & Permissions → Bot User OAuth Token, after you install the app.">
        <Input id={`slack-token-${channelId}`} type="password" autoComplete="off" placeholder="xoxb-…" className="font-mono text-xs"
          value={botToken} onChange={event => setBotToken(event.target.value)} />
      </Field>
      <Field label="Signing secret" htmlFor={`slack-secret-${channelId}`} hint="Basic Information → App Credentials → Signing Secret.">
        <Input id={`slack-secret-${channelId}`} type="password" autoComplete="off" className="font-mono text-xs"
          value={signingSecret} onChange={event => setSigningSecret(event.target.value)} />
      </Field>
      <div>
        <Button type="submit" disabled={busy || !botToken.trim() || !signingSecret.trim()}>
          {busy && <Loader2 className="animate-spin" />}Connect Slack
        </Button>
      </div>
    </form>
  );
}

/** Slack's two steps: the app from its manifest, then the credentials it shows. */
function SlackSetup({ channel, onConnected }: { channel: Channel; onConnected: (channel: Channel) => void }) {
  return (
    <div className="flex flex-col gap-4">
      <div className="bg-card flex flex-col gap-3 border p-3">
        <Eyebrow>Step 1</Eyebrow>
        <p className="text-sm">Create the Slack app from its manifest, then install it to your workspace. The manifest already points Slack at this channel's URL.</p>
        {channel.installUrl && <div><ExternalButton href={channel.installUrl}>Create the Slack app from manifest</ExternalButton></div>}
        <Field label="Request URL"><CopyValue value={channel.webhookUrl} label="Copy request URL" /></Field>
      </div>
      <div className="bg-card flex flex-col gap-3 border p-3">
        <Eyebrow>Step 2</Eyebrow>
        <p className="text-sm">Paste the app's bot token and signing secret.</p>
        <SlackCredentialsForm channelId={channel.id} onConnected={onConnected} />
      </div>
    </div>
  );
}

// ---- Add channel ----

function AddChannelDialog({ definitions, onClose, onCreated }: { definitions: Definition[]; onClose: () => void; onCreated: () => void }) {
  const [kind, setKind] = useState<ChannelAdapter>();
  const [name, setName] = useState("");
  const [definition, setDefinition] = useState(NONE);
  const [scope, setScope] = useState<ChannelScope>("thread");
  const [access, setAccess] = useState<AccessState>({ mode: "owner", allow: "", confirmed: false });
  const [botToken, setBotToken] = useState("");
  const [secret, setSecret] = useState("");
  const [address, setAddress] = useState("");
  const [fromName, setFromName] = useState("");
  const [created, setCreated] = useState<Channel>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  function choose(next: ChannelAdapter) {
    setKind(next);
    setScope(CHANNEL_SCOPES[next][0]!);
    setAccess({ mode: next === "email" ? "allowlist" : "owner", allow: "", confirmed: false });
    setError(undefined);
  }

  const problem = !kind ? undefined
    : kind === "telegram" && !botToken.trim() ? "Paste the bot token."
    : kind !== "http" ? accessProblem(access)
    : undefined;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!kind || problem) return;
    setBusy(true);
    setError(undefined);
    const settings = {
      ...(address.trim() ? { address: address.trim() } : {}),
      ...(fromName.trim() ? { fromName: fromName.trim() } : {}),
    };
    try {
      const channel = await api<Channel>("/v2/channels", {
        method: "POST",
        body: {
          kind,
          ...(name.trim() ? { name: name.trim() } : {}),
          ...(definition !== NONE ? { definition } : {}),
          scope,
          ...(kind !== "http" ? { access: accessBody(access) } : {}),
          ...(kind === "telegram" ? { credentials: { botToken: botToken.trim() } } : {}),
          ...(kind === "http" && secret.trim() ? { secret: secret.trim() } : {}),
          ...(kind === "email" && Object.keys(settings).length ? { settings } : {}),
        },
      });
      setCreated(channel);
      onCreated();
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const label = kind ? KIND_LABEL[kind] : undefined;

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        {created ? (
          <div className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>{created.name} is ready</DialogTitle>
              <DialogDescription>
                {created.status === "pending_credentials" ? "Finish connecting it to Slack." : `Your ${label} channel is live.`}
              </DialogDescription>
            </DialogHeader>
            <CreatedChannel channel={created} onUpdated={channel => { setCreated(channel); onCreated(); }} />
            <DialogFooter><Button onClick={onClose}>Done</Button></DialogFooter>
          </div>
        ) : !kind ? (
          <div className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>Add channel</DialogTitle>
              <DialogDescription>Where people reach the agent. Each conversation gets a durable agent of its own.</DialogDescription>
            </DialogHeader>
            <div className="grid gap-2 sm:grid-cols-2">
              {KINDS.map(option => (
                <button
                  key={option.kind}
                  type="button"
                  onClick={() => choose(option.kind)}
                  className="bg-card hover:bg-muted focus-visible:ring-ring/30 flex flex-col gap-1 border p-3 text-left outline-none focus-visible:ring-2 [&_svg]:size-4"
                >
                  <span className="flex items-center gap-2 text-sm font-medium">{option.icon}{option.label}</span>
                  <span className="text-muted-foreground text-xs">{option.help}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <form onSubmit={submit} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>New {label} channel</DialogTitle>
              <DialogDescription>
                {kind === "slack" ? "First the channel, then the Slack app from its manifest." : KINDS.find(option => option.kind === kind)!.help}
              </DialogDescription>
            </DialogHeader>
            <ErrorAlert error={error} className="mb-0" />
            {kind === "email" && <EmailWarning />}
            <Field label="Name" htmlFor="channel-name">
              <Input id="channel-name" autoFocus placeholder="e.g. Support" value={name} onChange={event => setName(event.target.value)} />
            </Field>
            {kind === "telegram" && (
              <Field
                label="Bot token"
                htmlFor="channel-bot-token"
                hint={<>Message <a className="underline underline-offset-4" href="https://t.me/BotFather" target="_blank" rel="noreferrer">@BotFather</a>, send <code className="font-mono">/newbot</code>, and paste the token it gives you.</>}
              >
                <Input id="channel-bot-token" type="password" autoComplete="off" placeholder="123456789:AA…" className="font-mono text-xs"
                  value={botToken} onChange={event => setBotToken(event.target.value)} />
              </Field>
            )}
            {kind === "email" && (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Address (optional)" htmlFor="channel-address" hint="The part before the @; blank picks one.">
                  <Input id="channel-address" placeholder="support" className="font-mono text-xs" value={address} onChange={event => setAddress(event.target.value)} />
                </Field>
                <Field label="From name (optional)" htmlFor="channel-from-name">
                  <Input id="channel-from-name" placeholder="Support" value={fromName} onChange={event => setFromName(event.target.value)} />
                </Field>
              </div>
            )}
            <Field label="Definition (optional)" htmlFor="channel-definition">
              <Select value={definition} onValueChange={setDefinition}>
                <SelectTrigger id="channel-definition" className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>Runtime defaults</SelectItem>
                  {definitions.map(def => <SelectItem key={def.slug} value={def.slug}>{def.slug}</SelectItem>)}
                </SelectContent>
              </Select>
            </Field>
            <ScopeSelect kind={kind} value={scope} onChange={setScope} id="channel-scope" />
            {kind === "http" ? (
              <Field label="Signing secret (optional)" htmlFor="channel-secret" hint="Lets a server without an API key sign requests (X-CamelRun-Signature). With an API key, none is needed.">
                <Input id="channel-secret" type="password" autoComplete="off" value={secret} onChange={event => setSecret(event.target.value)} />
              </Field>
            ) : (
              <AccessEditor kind={kind} value={access} onChange={setAccess} idPrefix="channel" />
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setKind(undefined)}><ArrowLeft />Back</Button>
              <Button type="submit" disabled={busy || !!problem}>
                {busy && <Loader2 className="animate-spin" />}Create channel
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** What to do next with a channel just made (or just given its Slack credentials). */
function CreatedChannel({ channel, onUpdated }: { channel: Channel; onUpdated: (channel: Channel) => void }) {
  const kind = kindOf(channel);
  if (kind === "slack" && channel.status === "pending_credentials") return <SlackSetup channel={channel} onConnected={onUpdated} />;
  return (
    <div className="flex flex-col gap-4">
      {kind === "email" && channel.address && <Field label="Address"><CopyValue value={channel.address} label="Copy address" /></Field>}
      {kind === "email" && <EmailWarning />}
      {channel.pairingCode && <PairingPanel kind={kind} pairUrl={channel.pairUrl} code={channel.pairingCode} expiresAt={channel.pairingExpiresAt} />}
      {kind !== "http" && !channel.pairingCode && channel.access?.mode === "anyone" && (
        <p className="text-muted-foreground text-sm">Anyone can message it now; there is no owner to pair.</p>
      )}
      {kind === "http" && (
        <>
          <Field label="Webhook URL"><CopyValue value={channel.webhookUrl} label="Copy webhook URL" /></Field>
          <div className="flex flex-col gap-2">
            <Label>Send a message</Label>
            <CodeBlock language="curl" code={curlExample(channel.webhookUrl)} />
            <p className="text-muted-foreground text-xs">The response carries the agent's reply.{channel.scope === "user" ? " Each endUser gets an agent of its own." : ""}</p>
          </div>
        </>
      )}
    </div>
  );
}

// ---- Detail ----

type ChannelDetail = Channel & { summary?: ChannelSummary };

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[9rem_1fr] items-start gap-3 py-1.5 text-sm">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

function Section({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 border-t pt-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{title}</h3>
        {actions}
      </div>
      {children}
    </section>
  );
}

function SettingsEditor({ channel, onSaved }: { channel: Channel; onSaved: () => void }) {
  const kind = channel.adapter!;
  const initialMode = channel.access?.mode ?? CHANNEL_ACCESS[kind][0] ?? "owner";
  const [scope, setScope] = useState<ChannelScope>(channel.scope ?? CHANNEL_SCOPES[kind][0]!);
  const [access, setAccess] = useState<AccessState>({
    mode: initialMode, allow: (channel.access?.allow ?? []).join(", "), confirmed: initialMode === "anyone",
  });
  const [limits, setLimits] = useState<Record<keyof ChannelLimits, string>>(() => {
    const out = {} as Record<keyof ChannelLimits, string>;
    for (const field of LIMIT_FIELDS) out[field.key] = String(channel.limits?.[field.key] ?? "");
    return out;
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);

  const hasAccess = kind !== "http";
  const problem = hasAccess ? accessProblem(access) : undefined;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (problem) return;
    const limitBody: Partial<ChannelLimits> = {};
    for (const field of LIMIT_FIELDS) {
      const value = Number(limits[field.key]);
      if (limits[field.key].trim() && value !== channel.limits?.[field.key]) limitBody[field.key] = value;
    }
    setBusy(true);
    setError(undefined);
    setSaved(false);
    try {
      await api(channelPath(channel.id), {
        method: "PATCH",
        body: {
          scope,
          ...(hasAccess ? { access: accessBody(access) } : {}),
          ...(Object.keys(limitBody).length ? { limits: limitBody } : {}),
        },
      });
      setSaved(true);
      onSaved();
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <ErrorAlert error={error} className="mb-0" />
      <ScopeSelect kind={kind} value={scope} onChange={setScope} id={`scope-${channel.id}`} />
      {hasAccess && <AccessEditor kind={kind} value={access} onChange={setAccess} idPrefix={`edit-${channel.id}`} />}
      <fieldset className="grid gap-3 sm:grid-cols-2">
        <legend className="mb-2 text-xs font-medium">Limits</legend>
        {LIMIT_FIELDS.map(field => (
          <Field key={field.key} label={field.label} htmlFor={`limit-${field.key}-${channel.id}`}>
            <Input id={`limit-${field.key}-${channel.id}`} type="number" min="1" className="font-mono text-xs"
              value={limits[field.key]} onChange={event => setLimits(current => ({ ...current, [field.key]: event.target.value }))} />
          </Field>
        ))}
      </fieldset>
      <div className="flex items-center gap-3">
        <Button type="submit" variant="outline" disabled={busy || !!problem}>{busy && <Loader2 className="animate-spin" />}Save settings</Button>
        {saved && <span className="text-muted-foreground text-xs">Saved.</span>}
      </div>
    </form>
  );
}

function TestPanel({ channelId }: { channelId: string }) {
  const [text, setText] = useState("");
  const [result, setResult] = useState<ChannelTestResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      setResult(await api<ChannelTestResult>(`${channelPath(channelId)}/test`, { method: "POST", body: { text } }));
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <p className="text-muted-foreground text-xs">Runs the channel's agent on a private test conversation. Nothing is posted to the platform.</p>
      <ErrorAlert error={error} className="mb-0" />
      <Label htmlFor={`test-${channelId}`} className="sr-only">Test message</Label>
      <Textarea id={`test-${channelId}`} rows={3} placeholder="Write a message as a sender would…" value={text} onChange={event => setText(event.target.value)} />
      <div><Button type="submit" variant="outline" disabled={busy || !text.trim()}>{busy && <Loader2 className="animate-spin" />}Send</Button></div>
      {result && (
        <div className="bg-card border p-3">
          <div className="text-muted-foreground mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <Badge variant="outline">{result.status}</Badge>
            <span className="font-mono">{(result.ms / 1000).toFixed(1)} s</span>
            <span className="font-mono">{result.runId}</span>
          </div>
          <p className="text-sm whitespace-pre-wrap">{result.reply || <span className="text-muted-foreground">No reply text.</span>}</p>
        </div>
      )}
    </form>
  );
}

function EventLog({ channelId }: { channelId: string }) {
  const res = useApi<{ events: ChannelEvent[]; undelivered: ChannelUndeliveredPart[] }>(`${channelPath(channelId)}/events?limit=100`);
  const events = res.data?.events;
  const undelivered = res.data?.undelivered ?? [];
  return (
    <Section
      title="Event log"
      actions={<Button size="sm" variant="outline" onClick={() => void res.reload()} disabled={res.loading}><RefreshCw />Refresh</Button>}
    >
      <ErrorAlert error={res.error} className="mb-0" />
      {undelivered.length > 0 && (
        <div className="border-destructive flex flex-col gap-2 border bg-[var(--tint-danger)] p-3">
          <p className="text-sm font-medium">{undelivered.length} undelivered {undelivered.length === 1 ? "reply" : "replies"}</p>
          <p className="text-muted-foreground text-xs">
            uncertain: the platform may or may not have received it; camelRun does not re-send it. failed: the platform refused it, or it gave up retrying.
          </p>
          <ul className="flex flex-col gap-1">
            {undelivered.map(part => (
              <li key={part.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <Badge variant="destructive">{part.state}</Badge>
                <span className="text-muted-foreground">{formatAgo(part.createdAt)}</span>
                {part.conversation && <span className="font-mono">{part.conversation}</span>}
                <span className="text-muted-foreground">{part.attempts} {part.attempts === 1 ? "attempt" : "attempts"}</span>
                {part.error && <span className="font-mono">{part.error}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!events ? (
        res.error ? null : <Skeleton className="h-20 w-full" />
      ) : events.length === 0 ? (
        <p className="text-muted-foreground text-sm">No events yet. Messages, runs and sends show up here.</p>
      ) : (
        <div className="bg-card max-h-80 overflow-y-auto border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Event</TableHead>
                <TableHead>Outcome</TableHead>
                <TableHead className="hidden sm:table-cell">Conversation</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {events.map(event => (
                <TableRow key={event.id}>
                  <TableCell className="text-muted-foreground text-xs whitespace-nowrap" title={formatTime(event.at)}>{formatAgo(event.at)}</TableCell>
                  <TableCell className="font-mono text-xs">{event.type}</TableCell>
                  <TableCell className="text-xs">
                    <span className="font-mono">{event.outcome ?? "—"}</span>
                    {event.detail && <span className="text-muted-foreground block max-w-60 truncate" title={event.detail}>{event.detail}</span>}
                  </TableCell>
                  <TableCell className="hidden max-w-40 truncate font-mono text-xs sm:table-cell">{event.conversation ?? "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </Section>
  );
}

function ChannelDetailDialog({ channelId, onClose, onChanged }: { channelId: string; onClose: () => void; onChanged: () => void }) {
  const res = useApi<ChannelDetail>(channelPath(channelId));
  const [pairing, setPairing] = useState<ChannelPairing>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const channel = res.data;

  async function act(run: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await run();
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const refresh = async () => {
    await res.reload();
    onChanged();
  };

  const legacy = channel ? isLegacyChannel(channel) : false;
  const kind = channel ? kindOf(channel) : undefined;
  const pairs = !!channel && !legacy && kind !== "http";
  const account = channel?.account ?? {};
  const accountLabel = account.username ? `@${account.username}` : account.team ?? Object.values(account)[0];

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{channel?.name ?? "Channel"}</DialogTitle>
          <DialogDescription className="font-mono">{channelId}</DialogDescription>
        </DialogHeader>
        <ErrorAlert error={res.error ?? error} className="mb-0" />
        {!channel ? (
          res.error ? null : <Skeleton className="h-40 w-full" />
        ) : (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-1">
              <KindBadges channel={channel} />
              <StatusBadge channel={channel} />
            </div>
            {channel.deprecation && (
              <Alert>
                <AlertTriangle />
                <AlertTitle>Legacy channel</AlertTitle>
                <AlertDescription>{channel.deprecation}</AlertDescription>
              </Alert>
            )}
            <dl className="flex flex-col">
              {channel.statusReason && <DetailRow label="Status reason"><span className="font-mono text-xs">{channel.statusReason}</span></DetailRow>}
              <DetailRow label="Definition"><span className="font-mono text-xs">{channel.definition ?? "Runtime defaults"}</span></DetailRow>
              {channel.scope && <DetailRow label="Scope">{SCOPE_LABEL[channel.scope] ?? channel.scope}</DetailRow>}
              {channel.access && kind !== "http" && (
                <DetailRow label="Access">
                  {ACCESS_LABEL[channel.access.mode]}
                  {channel.access.allow.length > 0 && <span className="text-muted-foreground block font-mono text-xs">{channel.access.allow.join(", ")}</span>}
                </DetailRow>
              )}
              {pairs && (
                <DetailRow label="Owner">
                  {channel.summary?.paired || channel.access?.owner
                    ? <>Paired <span className="text-muted-foreground font-mono text-xs">{channel.summary?.owner ?? channel.access?.owner}</span></>
                    : <span className="text-muted-foreground">Not paired</span>}
                </DetailRow>
              )}
              {accountLabel && <DetailRow label="Account"><span className="font-mono text-xs">{accountLabel}{account.username && account.team ? ` · ${account.team}` : ""}</span></DetailRow>}
              {channel.credentials && Object.keys(channel.credentials).length > 0 && (
                <DetailRow label="Credentials">
                  {Object.entries(channel.credentials).map(([key, value]) => (
                    <div key={key} className="font-mono text-xs"><span className="text-muted-foreground">{key}</span> {value}</div>
                  ))}
                </DetailRow>
              )}
              {channel.address && <DetailRow label="Address"><CopyValue value={channel.address} label="Copy address" /></DetailRow>}
              <DetailRow label="Webhook URL"><CopyValue value={channel.webhookUrl} label="Copy webhook URL" /></DetailRow>
              {channel.outboundUrl && <DetailRow label="Reply URL"><span className="font-mono text-xs break-all">{channel.outboundUrl}</span></DetailRow>}
              {channel.summary && (
                <DetailRow label="Conversations">
                  <span className="font-mono">{channel.summary.conversations}</span>
                  {channel.summary.pending > 0 && <span className="text-muted-foreground"> · {channel.summary.pending} sending</span>}
                </DetailRow>
              )}
              <DetailRow label="Created">{formatTime(channel.createdAt)}</DetailRow>
            </dl>

            {!legacy && (
              <div className="flex flex-wrap gap-2">
                {pairs && channel.status === "active" && (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(async () => {
                    setPairing(await api<ChannelPairing>(`${channelPath(channel.id)}/pair`, { method: "POST" }));
                  })}>New pairing link</Button>
                )}
                {channel.status === "disabled" ? (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(async () => {
                    await api(channelPath(channel.id), { method: "PATCH", body: { status: "active" } });
                    await refresh();
                  })}>Enable</Button>
                ) : channel.status === "active" ? (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(async () => {
                    await api(channelPath(channel.id), { method: "PATCH", body: { status: "disabled" } });
                    await refresh();
                  })}>Disable</Button>
                ) : null}
              </div>
            )}
            {pairing && <PairingPanel kind={kind!} pairUrl={pairing.pairUrl} code={pairing.code} expiresAt={pairing.expiresAt} />}

            {kind === "slack" && channel.status === "pending_credentials" && (
              <Section title="Connect Slack">
                <SlackSetup channel={channel} onConnected={updated => {
                  if (updated.pairingCode) setPairing({ code: updated.pairingCode, expiresAt: updated.pairingExpiresAt ?? 0, pairUrl: updated.pairUrl ?? null });
                  void refresh();
                }} />
              </Section>
            )}

            {kind === "http" && (
              <Section title="Send a message">
                <CodeBlock language="curl" code={curlExample(channel.webhookUrl)} />
              </Section>
            )}

            {!legacy && (
              <Section title="Settings">
                <SettingsEditor key={`${channel.scope}-${channel.access?.mode}`} channel={channel} onSaved={() => void refresh()} />
              </Section>
            )}

            <Section title="Test">
              <TestPanel channelId={channel.id} />
            </Section>

            <EventLog channelId={channel.id} />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ---- Page ----

export function ChannelsPage() {
  const channelsRes = useApi<{ channels: Channel[] }>("/v2/channels");
  const defsRes = useApi<{ definitions: Definition[] }>("/v2/definitions");
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const channels = channelsRes.data?.channels;
  const add = <Button size="sm" onClick={() => setCreating(true)}><Plus />Add channel</Button>;

  return (
    <>
      <PageHeader
        title="Channels"
        docs="channels"
        description="Reach your agents from Telegram, Slack, email or your own server. Each conversation gets a durable agent."
        actions={add}
      />
      <ErrorAlert error={channelsRes.error ?? error} />
      {notice && (
        <Alert className="mb-4">
          <AlertTriangle />
          <AlertTitle>Deleted, with a loose end</AlertTitle>
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}
      {!channels ? (
        <Skeleton className="h-32 w-full" />
      ) : channels.length === 0 ? (
        <EmptyState icon={<MessageCircle />} title="No channels" action={add}>
          A channel connects a Telegram bot, a Slack app, an email address or your own server to an agent definition.
        </EmptyState>
      ) : (
        <div className="bg-card border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="hidden md:table-cell">Scope</TableHead>
                <TableHead className="hidden md:table-cell">Access</TableHead>
                <TableHead className="hidden lg:table-cell">Owner</TableHead>
                <TableHead className="hidden lg:table-cell">Created</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {channels.map(channel => {
                const legacy = isLegacyChannel(channel);
                return (
                  <TableRow key={channel.id}>
                    <TableCell>
                      <button type="button" className="text-left font-medium hover:underline hover:underline-offset-4" onClick={() => setSelected(channel.id)}>
                        {channel.name}
                      </button>
                      <div className="text-muted-foreground font-mono text-[11px]">{channel.definition ?? "default"}</div>
                    </TableCell>
                    <TableCell><KindBadges channel={channel} /></TableCell>
                    <TableCell><StatusBadge channel={channel} /></TableCell>
                    <TableCell className="hidden text-xs md:table-cell">{legacy ? "—" : channel.scope ?? "—"}</TableCell>
                    <TableCell className="hidden text-xs md:table-cell">
                      {legacy || channel.adapter === "http" || !channel.access ? "—" : ACCESS_LABEL[channel.access.mode]}
                    </TableCell>
                    <TableCell className="hidden text-xs lg:table-cell">{ownerLabel(channel)}</TableCell>
                    <TableCell className="text-muted-foreground hidden text-xs lg:table-cell">{formatTime(channel.createdAt)}</TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-1">
                        <Button size="xs" variant="outline" onClick={() => setSelected(channel.id)}>Details</Button>
                        <ConfirmButton
                          size="xs"
                          label="Delete"
                          title={`Delete “${channel.name}”?`}
                          description={legacy
                            ? "Inbound requests to this channel will return 404. Existing agent conversations remain intact."
                            : "camelRun removes its webhook from the platform and stops answering. Existing agent conversations remain intact."}
                          confirm="Delete channel"
                          onConfirm={async () => {
                            setError(undefined);
                            setNotice(undefined);
                            try {
                              const result = await api<{ deleted: boolean; disconnected?: boolean; disconnectError?: string }>(channelPath(channel.id), { method: "DELETE" });
                              if (result.disconnectError || result.disconnected === false) {
                                setNotice(`camelRun could not remove the webhook from ${KIND_LABEL[kindOf(channel)] ?? "the platform"}${result.disconnectError ? `: ${result.disconnectError}` : ""}. Remove it there to stop deliveries.`);
                              }
                              await channelsRes.reload();
                            } catch (caught) {
                              setError((caught as Error).message);
                            }
                          }}
                        />
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
      {creating && (
        <AddChannelDialog
          definitions={defsRes.data?.definitions ?? []}
          onClose={() => setCreating(false)}
          onCreated={() => void channelsRes.reload()}
        />
      )}
      {selected && (
        <ChannelDetailDialog
          channelId={selected}
          onClose={() => setSelected(undefined)}
          onChanged={() => void channelsRes.reload()}
        />
      )}
    </>
  );
}
