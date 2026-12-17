import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle, ArrowRight, Copy, MessageSquare, KeyRound, Pencil, PlugZap, Plus, Power, Trash2,
} from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, RefLink, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { EmptyState, ErrorAlert, TabIntro } from "@/components/common";
import { InfoTip } from "@/components/info-tip";
import { RelativeTime } from "@/components/relative-time";
import { RowMenu, type RowMenuItem } from "@/components/row-menu";
import { SheetEditsProvider, useSheetGuard } from "@/components/sheet-guard";
import { Status, StatusBadge } from "@/components/status";
import { api, isLegacyChannel, useApi, type AgentSummary, type Channel, type Definition } from "@/lib/api";
import { revealSoon } from "@/lib/focus";
import { usePreview } from "@/lib/preview";
import { useSearch } from "@/lib/router";
import { cn } from "@/lib/utils";
import {
  KINDS, KIND_ORDER, channelPath, definitionPath, kindOf, kindLabel, platformOf, KindIcon, inboundUrl, emailAddress, accountLine,
  botLink, switchable, channelStatus, attentionRank, offSentence, accessSummary, disconnected, DoneLine, copyLinkItem,
} from "./shared";
import { type HeldCode, heldCode } from "./pairing";
import { type Intent, ChannelView } from "./sheet";
import { EditChannelSheet, type Starting, type ViewHandlers, NewChannelSheet } from "./form";

// ---- the page

function setChannelParam(id: string | undefined) {
  const url = new URL(location.href);
  if (url.searchParams.get("channel") === (id ?? null)) return;
  if (id === undefined) url.searchParams.delete("channel");
  else url.searchParams.set("channel", id);
  // Whether Activity was open belongs to the channel that was.
  url.searchParams.delete("activity");
  history.replaceState(history.state, "", url);
}

export function ChannelsPage() {
  const preview = usePreview();
  const search = useSearch();
  const channelsRes = useApi<{ channels: Channel[] }>("/v2/channels");
  const defsRes = useApi<{ definitions: Definition[] }>("/v2/definitions");
  // Add channel, maybe with a kind (the empty state), or prefilled to replace an older Slack channel.
  const [creating, setCreating] = useState<Starting & { createdId?: string }>();
  // The agent list is only for "copy an agent's setup" in Add channel: fetched once, when that opens.
  const agentsRes = useApi<{ agents: AgentSummary[] }>(creating ? "/v2/agents" : undefined);
  // The open channel; `from: "edit"` when Edit sent it back (focus returns to its Edit button), with what was saved.
  const [open, setOpen] = useState<{ channel: Channel; intent?: Intent; from?: "edit"; notice?: string }>();
  // Editing, and whether to go back to the channel's sheet after.
  const [editing, setEditing] = useState<{ channel: Channel; back: boolean }>();
  const [deleting, setDeleting] = useState<Channel>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  // Saved from the row menu's Edit (Edit from a channel's sheet says it there): said above the list until the next action.
  const [saved, setSaved] = useState<string>();
  useEffect(() => {
    if (open || creating || editing || deleting) setSaved(undefined);
  }, [open, creating, editing, deleting]);
  // Pairing codes made while this page is open: the API never shows a code again, so a sheet opened again keeps it here.
  const [pairings, setPairings] = useState<Record<string, HeldCode>>({});

  const channels = useMemo(() => {
    const list = channelsRes.data?.channels;
    return list && [...list].sort((a, b) => attentionRank(a) - attentionRank(b) || a.name.localeCompare(b.name));
  }, [channelsRes.data]);
  const reload = () => void channelsRes.reload();

  const shownId = open?.channel.id ?? (editing?.back ? editing.channel.id : creating?.createdId);
  const previousId = useRef(shownId);
  useLayoutEffect(() => {
    function syncChannel() {
      if (location.pathname.replace(/\/+$/, "") !== "/console/integrations/channels") return;
      // Sheet actions update this entry. Add and Edit own it until they close.
      if (previousId.current !== shownId || creating || editing) {
        previousId.current = shownId;
        setChannelParam(shownId);
        return;
      }
      // A deep link waits for the list, and keeps any intent or focus on an already open sheet.
      if (!channels) return;
      const id = new URLSearchParams(location.search).get("channel");
      // The URL already names the sheet that's open (one the list may not have yet, like a channel just added).
      if (id === (shownId ?? null)) return;
      const channel = id === null ? undefined : channels.find(item => item.id === id);
      if (id !== null && !channel) setChannelParam(undefined);
      if (channel?.id !== shownId) setOpen(channel && { channel });
    }
    syncChannel();
    // After a silent replace, Back can return to the same search useSearch last saw.
    if (location.search === search) return;
    addEventListener("popstate", syncChannel);
    return () => removeEventListener("popstate", syncChannel);
  }, [shownId, channels, creating, editing, search]);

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
      if (creating?.createdId === channel.id) setCreating(undefined);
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
    items.push(copyLinkItem(channel));
    items.push({ label: "Delete channel", description: `Stops it for good; its ${preview ? "sessions" : "agents"} keep their conversations.`, icon: <Trash2 />, destructive: true, onSelect: () => setDeleting(channel) });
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
        Each Telegram or Slack message, email or HTTP request starts a run, which spends your credit.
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
      {saved && <div className="mb-4"><DoneLine>{saved}</DoneLine></div>}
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
          Connect Telegram, Slack, email or your own app. Each conversation gets {preview ? "a session" : "an agent"} that remembers it.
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
                          {account && <> · <span className={cn(channel.adapter === "email" && "font-mono text-xs")}>{account}</span></>}
                        </span>
                        {/* Outside the part that's cut short on a phone: its tip explains it. */}
                        {legacy && <span className="shrink-0">· legacy</span>}
                        {/* A click on the tip (or in it) stays there instead of opening the row. */}
                        {legacy && (
                          <span className="-my-1 shrink-0" onClick={event => event.stopPropagation()}>
                            <InfoTip label="What legacy means" docs="channels">
                              An older kind of channel. It can't be turned off or limited, and new features need a new channel.
                            </InfoTip>
                          </span>
                        )}
                      </TableMeta>
                    </TableCell>
                    <TableCell className="max-sm:hidden"><StatusWithTip channel={channel} /></TableCell>
                    <TableCell className="max-sm:hidden">
                      {channel.access && !legacy && kind !== "http" ? accessSummary(channel) : <EmptyCell label="No access settings" />}
                    </TableCell>
                    <TableCell className="max-sm:hidden">
                      {channel.definition
                        ? <RefLink to={definitionPath(channel.definition, preview)}>{channel.definition}</RefLink>
                        : <EmptyCell label={preview ? "Default model only" : "No definition"} />}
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
          onClose={() => setOpen(undefined)}
          initialFocus={() => (open.from === "edit" ? document.getElementById(`edit-${open.channel.id}`) : null) ?? true}
        >
          {confirm => (
            <ChannelView
              key={open.channel.id}
              listed={open.channel}
              intent={open.intent}
              notice={open.notice}
              pairing={pairings[open.channel.id]}
              onPairing={pairing => setPairing(open.channel.id, pairing)}
              {...handlers}
              // Done, Edit and New Slack channel leave the view: keys pasted in it ask first.
              onClose={() => confirm(() => setOpen(undefined))}
              onEdit={channel => confirm(() => handlers.onEdit(channel))}
              onNewSlack={from => confirm(() => handlers.onNewSlack(from))}
            />
          )}
        </ChannelSheet>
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
            else setSaved(`Saved ${updated?.name ?? editing.channel.name}.`);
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
            setCreating(current => current === creating ? { ...current, createdId: channel.id } : current);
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
              {deleting && deleteSentence(deleting)} The {preview ? "sessions" : "agents"} it made keep their conversations.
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

/**
 * A channel's own sheet. Keys pasted in a step inside it (Slack's) ask before anything drops them: Escape, a click
 * outside, and what `children` sends through `confirm`.
 */
function ChannelSheet({ onClose, initialFocus, children }: {
  onClose: () => void;
  initialFocus: () => HTMLElement | true;
  children: (confirm: (then: () => void) => void) => ReactNode;
}) {
  const guard = useSheetGuard(false, onClose, "");
  return (
    <Sheet open onOpenChange={guard.onOpenChange}>
      <SheetContent initialFocus={initialFocus}>
        {guard.prompt}
        <SheetEditsProvider value={guard.report}>{children(guard.confirm)}</SheetEditsProvider>
      </SheetContent>
    </Sheet>
  );
}

/** What a state that isn't Ready means, and what fixes it: the list's hover (and focus) on its status. */
function statusTip(channel: Channel): string | undefined {
  const platform = platformOf(channel) ?? "its platform";
  switch (channelStatus(channel).label) {
    case "Needs setup": return `It isn't connected to ${platform} yet. Open it to finish setup.`;
    case "Not paired": return "Nobody has paired with it, so it answers no one yet. Open it to pair.";
    case "Disconnected": return disconnected(channel) && channel.statusReason === "app_uninstalled"
      ? "Slack disconnected it: the app was uninstalled. Open it to reconnect."
      : `${platform} stopped accepting its bot token. Open it to reconnect.`;
    case "Can't reply": return "This older Slack channel has nowhere to post replies. Open it to replace it.";
    case "Off": return `You turned it off. ${offSentence(channel)}`;
    default: return undefined;
  }
}

function StatusWithTip({ channel }: { channel: Channel }) {
  const status = channelStatus(channel);
  const tip = statusTip(channel);
  if (!tip) return <Status status={status} />;
  return (
    <Tooltip>
      <TooltipTrigger
        delay={300}
        render={<span tabIndex={0} />}
        className="focus-visible:ring-ring focus-visible:ring-offset-background inline-flex cursor-default outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
      >
        <Status status={status} />
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-64">{tip}</TooltipContent>
    </Tooltip>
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
