import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Copy, Loader2, Pencil, Plus, Power, Trash2 } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { SheetBody, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { RefLink } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ErrorAlert } from "@/components/common";
import { Disclosure } from "@/components/disclosure";
import { InfoTip } from "@/components/info-tip";
import { RelativeTime } from "@/components/relative-time";
import { RowMenu, type RowMenuItem } from "@/components/row-menu";
import { Status } from "@/components/status";
import { api, isLegacyChannel, useApi, type Channel, type ChannelPairing, type ChannelSummary } from "@/lib/api";
import { slackChannelMessageSeen, slackRejectingSignature } from "@/lib/channel-activity";
import { revealSoon } from "@/lib/focus";
import { formatDateTime } from "@/lib/format";
import { usePreview } from "@/lib/preview";
import {
  channelPath, definitionPath, kindOf, kindLabel, platformOf, DAY_MS, KindIcon, inboundUrl, emailAddress, accountLine, botLink,
  pairs, ownerNeeded, pairingOptional, needsPairing, cantReply, disconnected, switchable, channelStatus,
  emailReachHelp, slackReachLine, offSentence, ownerDomain, extraAllowed, accessSummary, scopeLabel, limitsLine,
  CREDENTIAL_LABEL, howItWorks, CopyField, DoneLine, useTabVisible, readFlag, writeFlag, readNumber, writeNumber, copyLinkItem,
} from "./shared";
import { type HeldCode, heldCode, ownerWords, whoPairs, PairingPanel } from "./pairing";
import { SlackChecklist, SlackConnectionActions, slackRefusalText, SlackReinstallBanner } from "./slack";
import { ReconnectDialog, type ReconnectReason } from "./dialogs";
import { HttpSteps, SlackWebhookSteps, CantDoYet } from "./how-to";
import { TestPanel, type EventsResponse, eventsPath, ActivityList } from "./activity";

// ---- a channel, top to bottom

/** The id of the newest reply in the log that didn't arrive (ids only grow), 0 for none. */
const newestUndelivered = (read: EventsResponse) => Math.max(0, ...read.undelivered.map(part => part.id));

type ChannelDetail = Channel & { summary?: ChannelSummary };

/** What the sheet of a channel made just now adds: the copied setup, and the older channel it replaces. */
export interface JustAdded {
  copied?: { slug: string; skipped: string[] };
  replaces?: Channel;
  /** An HTTP channel made with a signing secret (shown once, a step before). */
  secret?: boolean;
}

/** What opening a channel asks for first: a pairing code, or the Reconnect dialog (from the list's row menu). */
export type Intent = "pair" | "reconnect";

/**
 * One channel's sheet contents (header, body, footer), inside a `SheetContent` its opener owns: the list's sheet, or
 * the Add channel sheet once the channel exists, so that sheet never slides out and back in.
 */
export function ChannelView({ listed, pairing, onPairing, created, intent, notice, onClose, onEdit, onDelete, onNewSlack, onChanged }: {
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
  const preview = usePreview();
  const [local, setLocal] = useState<Channel>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [reconnecting, setReconnecting] = useState(false);
  // Slack's requests fail the signing-secret check, token check, or reinstall: the dialog to paste the app's keys again.
  const [fixingKeys, setFixingKeys] = useState<ReconnectReason>();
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
  // Activity being open is part of the channel's URL (`&activity=1`), so Back from a run it links to, or a reload, finds
  // it open again. Only where the URL names this channel: the list's sheet, or Add channel's once the channel is made.
  const urlNamesIt = () => new URLSearchParams(location.search).get("channel") === listed.id;
  const [activityOpen, setActivityOpenState] = useState(() => urlNamesIt() && new URLSearchParams(location.search).get("activity") === "1");
  const restoredActivity = useRef(activityOpen);
  function setActivityOpen(open: boolean) {
    setActivityOpenState(open);
    if (!urlNamesIt()) return;
    const url = new URL(location.href);
    if (open) url.searchParams.set("activity", "1");
    else url.searchParams.delete("activity");
    history.replaceState(history.state, "", url);
  }
  useEffect(() => {
    // Opened again with Activity open: take the person back down to it.
    if (restoredActivity.current) revealSoon(() => document.getElementById(`activity-${listed.id}`), "start");
  }, [listed.id]);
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
  // Re-read the channel while its sheet is open and the tab is in view, so its conversation count and undelivered
  // replies stay current: every 10 seconds, or every 3 while a code this page shows waits to be used.
  const res = useApi<ChannelDetail>(channelPath(listed.id), tabVisible ? (live ? 3_000 : 10_000) : undefined);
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
  // Dismissing the alert remembers, in this browser, the newest reply that hadn't arrived: the alert comes back only for
  // a newer one. Counts can't tell new from old (old ones leave the log as new ones come), so a channel with a dismissal
  // reads the log's ids whenever its count changes. Activity keeps its "N not delivered" either way.
  const dismissedKey = `camelrun:undelivered-dismissed:${listed.id}`;
  const [dismissedId, setDismissedId] = useState(() => readNumber(dismissedKey));
  // Since the dismissal: the newest id, and how many arrived after it (unknown when the log didn't load).
  const [since, setSince] = useState<{ newest: number; count?: number }>();
  useEffect(() => {
    if (!dismissedId || undelivered === 0) return;
    let cancelled = false;
    api<EventsResponse>(eventsPath(listed)).then(
      read => {
        if (!cancelled) setSince({ newest: newestUndelivered(read), count: read.undelivered.filter(part => part.id > dismissedId).length });
      },
      // The log didn't load: show the alert rather than hide a new one.
      () => { if (!cancelled) setSince({ newest: Number.MAX_SAFE_INTEGER }); },
    );
    return () => { cancelled = true; };
  }, [dismissedId, undelivered, listed]);
  const undeliveredAlert = undelivered > 0 && (!dismissedId || (!!since && since.newest > dismissedId));
  // After a dismissal, the alert counts only the replies that are new since.
  const newSince = dismissedId && since?.count !== undefined ? since.count : undefined;

  async function dismissUndelivered() {
    let newest: number | undefined;
    try {
      newest = newestUndelivered(await api<EventsResponse>(eventsPath(channel)));
      writeNumber(dismissedKey, newest);
    } catch {
      // Not remembered: it stays away while this sheet is open.
    }
    // The keyboard moves to Activity (which still counts them) before the alert and its button go.
    const activity = document.getElementById(`activity-${channel.id}`)?.querySelector("button");
    activity?.focus({ preventScroll: true });
    setSince(newest === undefined ? undefined : { newest, count: 0 });
    setDismissedId(newest ?? Number.MAX_SAFE_INTEGER);
    revealSoon(() => activity, "nearest");
  }
  const address = emailAddress(channel);
  const credentials = Object.entries(channel.credentials ?? {});
  const fromName = typeof channel.settings?.fromName === "string" ? channel.settings.fromName : undefined;
  const reconnectable = disconnected(channel) && (channel.adapter === "slack" || channel.adapter === "telegram");

  // Slack's checklist ticks from the event log (re-read every 5 seconds while it shows) until people reach the app: a
  // message from a Slack channel, or any conversation besides the owner's pairing DM. Once seen, it's remembered here.
  const slackApp = channel.adapter === "slack" && !legacy && !disconnected(channel) && channel.status !== "disabled";
  const activeSlack = channel.adapter === "slack" && !legacy && channel.status === "active";
  const missingSlackScopes = activeSlack ? (channel.setup?.missingScopes ?? []) : [];
  const autoCheckedId = useRef<string | undefined>(undefined);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const [autoCheckError, setAutoCheckError] = useState<string>();
  const [autoCheckBusy, setAutoCheckBusy] = useState(false);
  useEffect(() => {
    if (!activeSlack || !channel.setup?.permissionsUnknown || autoCheckedId.current === channel.id) return;
    autoCheckedId.current = channel.id;
    let cancelled = false;
    let settled = false;
    setAutoCheckBusy(true);
    setAutoCheckError(undefined);
    api<Channel>(channelPath(channel.id), { method: "PATCH", body: { check: true } }).then(
      updated => {
        settled = true;
        if (cancelled) return;
        setAutoCheckBusy(false);
        changed(updated);
      },
      caught => {
        settled = true;
        if (cancelled) return;
        setAutoCheckBusy(false);
        setAutoCheckError(slackRefusalText(caught).message);
      },
    );
    return () => {
      cancelled = true;
      if (!settled && autoCheckedId.current === channel.id) {
        autoCheckedId.current = undefined;
        setAutoCheckBusy(false);
      }
    };
  }, [activeSlack, channel.id, channel.setup?.permissionsUnknown]);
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
    autoCheckedId.current = updated.id;
    setAutoCheckError(undefined);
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
  ) : unpaired && !pairInChecklist ? pairAlert : undeliveredAlert && !pending ? (
    <Alert variant="warning">
      <AlertTriangle />
      <AlertTitle>
        {newSince ? `${newSince} new ${newSince === 1 ? "reply" : "replies"} not delivered` : `${undelivered} ${undelivered === 1 ? "reply" : "replies"} not delivered`}
      </AlertTitle>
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
        <Button size="sm" variant="ghost" onClick={() => void dismissUndelivered()}>Dismiss</Button>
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
          ? "It has no signing secret, so requests need your API key. To sign requests instead, add a new channel with a secret."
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
          // Wrapped, not cut off: on a phone a long name would otherwise end in "…" with no way to read the rest.
          ? <RefLink to={definitionPath(channel.definition, preview)} className="whitespace-normal [overflow-wrap:anywhere]">{channel.definition}</RefLink>
          : <span>{preview ? "Default model only" : "No definition"} <span className="text-muted-foreground">{preview ? "(no instructions or tools)" : "(default model, no instructions)"}</span></span>}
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
            {scopeLabel(channel.scope, kind, preview)}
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
      {channel.adapter === "slack" && channel.account?.username && (
        <>
          <dt className="text-muted-foreground">Bot user</dt>
          <dd className="min-w-0 truncate font-mono text-xs/5">@{channel.account.username}</dd>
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
  menu.push(copyLinkItem(channel));
  menu.push({ label: "Delete channel", description: `Stops it for good; its ${preview ? "sessions" : "agents"} keep their conversations.`, icon: <Trash2 />, destructive: true, onSelect: () => onDelete(channel) });

  const description = [kindLabel(channel), accountLine(channel), legacy ? "legacy" : undefined].filter(Boolean).join(" · ");
  const howTo = kind === "http" || legacy;

  return (
    <>
      <SheetHeader>
        <div className="flex min-w-0 items-center gap-2.5">
          <SheetTitle tabIndex={-1} className="flex min-w-0 items-center gap-2 outline-none">
            <KindIcon kind={kind} className="text-foreground" />
            <span className="min-w-0 break-words">{channel.name}</span>
          </SheetTitle>
          <Status status={status} className="shrink-0" />
          <RowMenu label={`More actions for ${channel.name}`} items={menu} align="end" className="-my-1 ml-auto shrink-0" />
        </div>
        <div className="flex min-w-0 items-center gap-1">
          <SheetDescription className="min-w-0 truncate">{description}</SheetDescription>
          <InfoTip label={`How ${kindLabel(channel)} channels work`} docs="channels">{howItWorks(channel, preview)}</InfoTip>
        </div>
      </SheetHeader>
      <SheetBody>
        <ErrorAlert error={error} title={channel.status === "disabled" ? "It didn't turn on" : "It didn't turn off"} className="mb-0" />
        <ErrorAlert error={res.error} title="This channel didn't load" className="mb-0" />
        <ErrorAlert error={showSlackChecklist ? slackEvents.error : undefined} title="Slack's progress didn't load" className="mb-0" />
        {alert}
        {just}
        {autoCheckError && (
          <Alert variant="destructive">
            <AlertTriangle />
            <AlertTitle>Slack connection check failed</AlertTitle>
            <AlertDescription>{autoCheckError}</AlertDescription>
            <AlertAction>
              <Button
                size="sm"
                variant="outline"
                disabled={autoCheckBusy}
                onClick={() => {
                  setAutoCheckBusy(true);
                  setAutoCheckError(undefined);
                  api<Channel>(channelPath(channel.id), { method: "PATCH", body: { check: true } }).then(
                    updated => {
                      if (!mountedRef.current) return;
                      setAutoCheckBusy(false);
                      changed(updated);
                    },
                    caught => {
                      if (!mountedRef.current) return;
                      setAutoCheckBusy(false);
                      setAutoCheckError(slackRefusalText(caught).message);
                    },
                  );
                }}
              >
                {autoCheckBusy && <Loader2 data-icon="inline-start" className="animate-spin" />}Check connection
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setFixingKeys("token")}>Paste the keys again</Button>
            </AlertAction>
          </Alert>
        )}
        {missingSlackScopes.length > 0 && (
          <SlackReinstallBanner
            channel={channel}
            missingScopes={missingSlackScopes}
            onChecked={updated => {
              if ((updated.setup?.missingScopes?.length ?? 0) === 0) {
                setJustDone(
                  updated.setup?.permissionsUnknown
                    ? "Connection verified."
                    : "Connection verified. All Slack permissions are granted.",
                );
              }
              changed(updated);
            }}
            onFixKeys={() => setFixingKeys("reinstall")}
          />
        )}
        {created?.copied && (
          <p className="text-muted-foreground text-[13px]/5 text-pretty">
            {preview ? "The session's setup is saved as the agent" : "The agent's setup is saved as the definition"}{" "}
            <RefLink to={definitionPath(created.copied.slug, preview)}>{created.copied.slug}</RefLink>; edit it to change how this channel answers.
            {created.copied.skipped.length ? ` Its ${created.copied.skipped.join(" and ")} weren't copied, because their keys can't be read back: add them to the ${preview ? "agent" : "definition"}.` : ""}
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
            onFixKeys={reason => setFixingKeys(reason ?? "signature")}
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
          {activeSlack && <SlackConnectionActions channel={channel} onChecked={changed} />}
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
          reason={fixingKeys}
          onClose={() => setFixingKeys(undefined)}
          onReconnected={updated => {
            const reason = fixingKeys;
            setFixingKeys(undefined);
            setJustDone(
              reason === "signature"
                ? "Keys saved. Slack's next message is checked with the new signing secret."
                : reason === "reinstall"
                  ? (!updated.setup?.missingScopes?.length && !updated.setup?.permissionsUnknown
                    ? "Keys saved. All Slack permissions are granted."
                    : "Keys saved.")
                  : "Keys saved. Connection verified.",
            );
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
