import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowRight, ExternalLink, Loader2 } from "lucide-react";
import { AgentMarkdown } from "@/components/agent-markdown";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ErrorAlert } from "@/components/common";
import { RelativeTime } from "@/components/relative-time";
import { Status, StatusBadge } from "@/components/status";
import {
  api, isLegacyChannel, useApi, type Channel, type ChannelEvent, type ChannelTestResult, type ChannelUndeliveredPart,
} from "@/lib/api";
import { activityRows, rowAgentKey, type ActivityRow } from "@/lib/channel-activity";
import { revealSoon } from "@/lib/focus";
import { formatDateTime, formatDuration, formatUsdPrecise } from "@/lib/format";
import { usePreview } from "@/lib/preview";
import { Link } from "@/lib/router";
import { runStatus } from "@/lib/status";
import { cn } from "@/lib/utils";
import { channelPath, kindOf, platformOf, thingOf, DoneLine } from "./shared";

// ---- test it

export function TestPanel({ channel, onTested }: { channel: Channel; onTested: () => void }) {
  const preview = usePreview();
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
          Runs this channel's agent {preview ? "in a private test session" : "on a private test conversation"}. {platform ? `Nothing is sent to ${platform}.` : "Nothing is sent out."}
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
            {typeof result.costUsd === "number" && (
              <>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums" title={result.status === "input_required" ? "Cost so far: the run goes on after the answer" : undefined}>
                  {formatUsdPrecise(result.costUsd)}{result.status === "input_required" ? " so far" : ""}
                </span>
              </>
            )}
            {result.agentId && (
              <>
                <span aria-hidden="true">·</span>
                <Link to={`${preview ? "sessions" : "agents"}/${encodeURIComponent(result.agentId)}/runs?run=${encodeURIComponent(result.runId)}`} className="text-foreground underline-offset-4 hover:underline">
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

export type EventsResponse = { events: ChannelEvent[]; undelivered: ChannelUndeliveredPart[] };

export const eventsPath = (channel: Channel) => `${channelPath(channel.id)}/events?limit=100`;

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
    // The person who wrote answers it here, in the conversation: normal, not an alarm.
    case "needs_input": return <Word>Waiting</Word>;
    case "replying": return <Word>Replying</Word>;
    case "no_reply": return <Word>No reply</Word>;
    case "run_failed": return <StatusBadge tone="destructive">Failed</StatusBadge>;
    case "answered": return <Word>Answered</Word>;
    case "started": return <Word>Started</Word>;
    case "not_allowed": return <Word>Not allowed</Word>;
    case "over_limit": return <Word>Over a limit</Word>;
    case "context": return <Word>Read as context</Word>;
    case "refused": return <Word>Refused</Word>;
    default: return <Word>Received</Word>;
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
    case "needs_input": return "The agent asked a question or for an approval, and waits for a reply in the conversation.";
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

export function ActivityList({ channel, refresh, showUndelivered, onChanged }: {
  channel: Channel;
  /** Bumped after a test: read again now. */
  refresh: number;
  /** Bumped by the undelivered alert's Show: scroll to the first reply that didn't arrive. */
  showUndelivered: number;
  onChanged: () => void;
}) {
  const preview = usePreview();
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
    const to = `${preview ? "sessions" : "agents"}/${encodeURIComponent(agent)}/runs${runId ? `?run=${encodeURIComponent(runId)}` : ""}`;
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
            <TooltipTrigger delay={300} render={<span tabIndex={0} />} className="focus-visible:ring-ring cursor-default outline-none focus-visible:ring-2">{text}</TooltipTrigger>
            <TooltipContent side="top">{place.mono ? `${place.id}: ${place.words}` : place.id}</TooltipContent>
          </Tooltip>
        );
      }
      case "test": return "Test from the console";
      case "pairing": return "Pairing message";
      case "answer": return "Answer to the agent's question";
      case "settings": return settingsWords(channel, row);
      case "forwarding": return row.address ? `Gmail asks to confirm forwarding from ${row.address}` : "Gmail asks to confirm forwarding";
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
      case "forwarding":
        return row.code
          ? { word: <span className="text-foreground font-mono text-xs/5 tabular-nums select-all">Code: {row.code}</span>, reason: "Enter this code in Gmail's forwarding settings to finish. No agent saw this mail." }
          : { word: <Word>No code</Word>, reason: "The confirmation mail had no code camelRun could read. No agent saw it. Ask Gmail to send it again." };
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
                    {/* Who they are, as far as the log can say: shown, not only in the tooltip, since Allow lets them in. */}
                    {canAllow && <span>Telegram user <span className="text-foreground font-mono">{sender}</span></span>}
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
            <AlertDialogDescription render={<div className="grid gap-2" />}>
              <p>
                Telegram user <span className="text-foreground font-mono">{allowing?.sender}</span> wrote at {allowing ? formatDateTime(allowing.at) : ""}.
                The bot answers them from their next message, on your credit.
              </p>
              <p>
                Only allow someone you asked to message the bot. To check it's them, ask for their user ID: messaging{" "}
                <a href="https://t.me/userinfobot" target="_blank" rel="noreferrer" className="text-foreground inline-flex items-center gap-0.5 underline underline-offset-4">@userinfobot<ExternalLink className="size-3" aria-hidden="true" /></a> on Telegram shows it.
              </p>
              {channel.access?.mode !== "allowlist" && <p>Who can use it changes from Only me to Allowlist: you, and the people on the list.</p>}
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
