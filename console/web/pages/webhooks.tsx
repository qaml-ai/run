import { useState, type FormEvent } from "react";
import { ChevronRight, Copy, Loader2, Plus, Trash2, Webhook as WebhookIcon } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Advanced } from "@/components/advanced";
import { CodeBlock, EmptyState, ErrorAlert, TabIntro } from "@/components/common";
import { Status, StatusBadge } from "@/components/status";
import { RelativeTime } from "@/components/relative-time";
import { RowMenu } from "@/components/row-menu";
import { SecretReveal } from "@/components/secret-reveal";
import { api, useApi, type Webhook, type WebhookDelivery } from "@/lib/api";
import { revealFirstInvalid } from "@/lib/focus";
import { STATUS, type StatusDisplay } from "@/lib/status";
import { cn } from "@/lib/utils";

/** The events people pick from, by the names deliveries carry in `type`. "All events" sends `*`. */
const EVENTS = [
  { type: "run.completed", label: "Run finished" },
  { type: "run.failed", label: "Run failed" },
  { type: "run.input_required", label: "Run waiting for a reply" },
] as const;

const OTHER_EVENTS: Record<string, string> = {
  "run.cancelled": "Run stopped",
  "run.started": "Run started",
  "run.resumed": "Run resumed",
};

/** Opt-in repository events: not included in `*`, so endpoints must list them explicitly. */
const OPT_IN_EVENTS = [
  { type: "repo.checkpoint", label: "Repo checkpoint" },
  { type: "repo.forked", label: "Repo forked" },
  { type: "repo.restored", label: "Repo restored" },
] as const;

/** "run.completed" and "run_completed" are the same event to the API. */
const normalize = (type: string) => type.replace(/^agent\./, "").replaceAll(".", "_");

function eventLabel(type: string) {
  if (type === "*") return "All events";
  const known = [
    ...EVENTS,
    ...OPT_IN_EVENTS,
    ...Object.entries(OTHER_EVENTS).map(([t, label]) => ({ type: t, label })),
  ].find(event => normalize(event.type) === normalize(type));
  return known?.label ?? type;
}

const eventsText = (events: string[] | undefined) => {
  const list = events?.length ? events : ["*"];
  if (!list.includes("*")) return list.map(eventLabel).join(", ");
  const extras = list.filter(type => type !== "*").map(eventLabel);
  return extras.length ? ["All events", ...extras].join(", ") : "All events";
};

/**
 * A webhook's state in the console's status words: Failed (a red badge) when its latest delivery failed, and the normal
 * states as muted words, as Channels has them: Ready, or Off when nothing is sent.
 */
export function webhookStatus(hook: Webhook): StatusDisplay {
  if (!hook.enabled) return { tone: null, label: "Off" };
  if (hook.lastDelivery && !hook.lastDelivery.ok) return STATUS.failed;
  return { tone: null, label: "Ready" };
}

/** What went wrong with a delivery, in plain words: "Server error (500)", "No answer in 10 seconds". */
export function deliveryProblem(delivery: WebhookDelivery): string {
  switch (delivery.error) {
    case "timeout": return "No answer in 10 seconds";
    case "redirect": return "Redirect not followed";
    case "invalid_webhook_url": return "Blocked URL";
    case "network": return "Couldn't connect";
  }
  const status = delivery.status ?? Number(/^http_(\d{3})$/.exec(delivery.error ?? "")?.[1] ?? 0);
  if (status >= 500) return `Server error (${status})`;
  if (status === 404) return "Not found (404)";
  if (status === 401 || status === 403) return `Not allowed (${status})`;
  if (status === 429) return "Too many requests (429)";
  if (status) return `Refused (${status})`;
  return delivery.error ?? "Not delivered";
}

/** Failing webhooks first, then the newest. */
const byAttention = (a: Webhook, b: Webhook) =>
  Number(webhookStatus(b).tone === "destructive") - Number(webhookStatus(a).tone === "destructive") || b.createdAt - a.createdAt;

/** The latest delivery: quiet when it worked, the problem and how long it has gone on when it didn't. */
function LastDelivery({ hook }: { hook: Webhook }) {
  const last = hook.lastDelivery;
  // Missing while the account's data still runs code from before delivery status (it fills in within a day).
  if (last === undefined) return <EmptyCell label="Not reported yet" />;
  if (last === null) return <EmptyCell label="Nothing sent yet" />;
  if (last.ok) return <span className="text-muted-foreground">Delivered · <RelativeTime value={last.at} /></span>;
  const failures = Math.max(1, hook.consecutiveFailures ?? 1);
  return (
    <>
      <span className="block truncate">{deliveryProblem(last)} · <RelativeTime value={last.at} /></span>
      <TableMeta>
        {failures === 1 ? "1 failed attempt" : `${failures} failed attempts in a row`}
        {/* Successes are recorded only since delivery status began, so no success on record isn't "never". */}
        {hook.lastSuccessAt ? <> · last delivered <RelativeTime value={hook.lastSuccessAt} /></> : null}
      </TableMeta>
    </>
  );
}

/** The status cell. Off says why, since the only way back on is to add the URL again. */
function WebhookState({ hook }: { hook: Webhook }) {
  const status = webhookStatus(hook);
  if (hook.enabled) return <Status status={status} />;
  return (
    <Tooltip>
      <TooltipTrigger render={<span />} className="cursor-default"><Status status={status} /></TooltipTrigger>
      <TooltipContent side="top">Nothing is sent to this URL. To get events again, delete it and add it again.</TooltipContent>
    </Tooltip>
  );
}

const VERIFY = `import { createHmac, timingSafeEqual } from "node:crypto";

// X-CamelRun-Signature: t=1764547200,v1=5f2c…
export function isFromCamelRun(rawBody: string, header: string, secret: string) {
  const { t, v1 = "" } = Object.fromEntries(header.split(",").map(part => part.split("=")));
  const expected = createHmac("sha256", secret).update(\`\${t}.\${rawBody}\`).digest("hex");
  const recent = Math.abs(Date.now() / 1000 - Number(t)) < 300;
  return recent && v1.length === expected.length && timingSafeEqual(Buffer.from(v1), Buffer.from(expected));
}`;

const PAYLOAD = `{
  "id": "evt_9f3a1c2d",
  "type": "run.completed",
  "tenantId": "tnt_51c0e2a7d4b98f36",
  "createdAt": 1764547200000,
  "data": { "agentKey": "support-triage", "runId": "run_4b7e0a91", "text": "Refund issued for order 1042." }
}`;

/** Whether two event lists are the same set, as POST /v2/webhooks compares them ([] is every event, `*`). */
function sameEvents(a: readonly string[] | null, b: readonly string[]): boolean {
  if (!a) return false;
  const key = (list: readonly string[]) => [...new Set(list.length ? list : ["*"])].sort().join("\n");
  return key(a) === key(b);
}

function CreateWebhookDialog({ existing, onClose, onCreated }: { existing?: Webhook[]; onClose: () => void; onCreated: () => void }) {
  const [url, setUrl] = useState("");
  const [all, setAll] = useState(true);
  const [events, setEvents] = useState<string[]>([]);
  const [optInEvents, setOptInEvents] = useState<string[]>([]);
  const [ownSecret, setOwnSecret] = useState("");
  const [checked, setChecked] = useState(false);
  // `secret` is missing when POST /v2/webhooks returned a webhook that already existed (200): same URL and events.
  const [created, setCreated] = useState<Webhook & { secret?: string; existed: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const urlError = !/^https?:\/\/\S+$/i.test(url.trim()) ? "Use a URL that starts with https://." : undefined;
  const selectedRun = EVENTS.map(e => e.type).filter(type => events.includes(type));
  const selectedOptIn = OPT_IN_EVENTS.map(e => e.type).filter(type => optInEvents.includes(type));
  const eventsError = !all && selectedRun.length === 0 && selectedOptIn.length === 0 ? "Pick at least one event." : undefined;
  const chosen = all ? ["*", ...selectedOptIn] : [...selectedRun, ...selectedOptIn];
  const sameUrl = url.trim() ? (existing ?? []).filter(hook => hook.url === url.trim()) : [];
  // The API returns an enabled webhook with the same URL and events instead of adding one (POST /v2/webhooks is idempotent).
  const sameWebhook = sameUrl.some(hook => hook.enabled && sameEvents(hook.events, chosen));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setChecked(true);
    if (urlError || eventsError) {
      revealFirstInvalid(event.currentTarget);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const hook = await api<Webhook & { secret?: string }>("/v2/webhooks", {
        method: "POST",
        body: {
          url: url.trim(),
          events: chosen,
          ...(ownSecret.trim() ? { secret: ownSecret.trim() } : {}),
        },
      });
      // Decided now: onCreated reloads `existing`, which then lists a new webhook too.
      setCreated({ ...hook, existed: !hook.secret || !!existing?.some(other => other.id === hook.id) });
      onCreated();
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent mobile="sheet">
        {created?.existed ? (
          <>
            <DialogHeader>
              <DialogTitle>This webhook already exists</DialogTitle>
              <DialogDescription>
                It already sends these events to this URL, so nothing was added. Its signing secret was shown when it was added.
                If you lost it, delete the webhook and add it again.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter><Button variant="outline" onClick={onClose}>Done</Button></DialogFooter>
          </>
        ) : created?.secret ? (
          <>
            <DialogHeader>
              <DialogTitle>Copy your signing secret now</DialogTitle>
              <DialogDescription>You won't see it again. If you lose it, delete this webhook and add it again.</DialogDescription>
            </DialogHeader>
            <SecretReveal value={created.secret} docs="events" docsLabel="Webhooks docs">
              Keep it on your server, and check each delivery's <code className="text-foreground font-mono text-xs">X-CamelRun-Signature</code> header with it before you trust the event.
            </SecretReveal>
            <DialogFooter><Button variant="outline" onClick={onClose}>Done</Button></DialogFooter>
          </>
        ) : (
          <form onSubmit={submit} noValidate className="grid gap-5">
            <DialogHeader>
              <DialogTitle>Add webhook</DialogTitle>
              <DialogDescription>We POST a signed JSON event to your URL each time one of these happens.</DialogDescription>
            </DialogHeader>
            <ErrorAlert error={error} className="mb-0" />
            <div className="grid gap-2">
              <Label htmlFor="webhook-url">Endpoint URL</Label>
              <Input
                id="webhook-url"
                type="url"
                autoFocus
                autoComplete="off"
                spellCheck={false}
                placeholder="https://example.com/hooks/camelrun"
                className="font-mono"
                value={url}
                aria-invalid={checked && urlError ? true : undefined}
                onChange={event => setUrl(event.target.value)}
              />
              {checked && urlError
                ? <p role="alert" className="text-destructive text-xs/4">{urlError}</p>
                : sameWebhook
                  ? <p className="text-muted-foreground text-xs/4">This URL already gets these events. Adding it again keeps the one you have.</p>
                  : sameUrl.length > 0 && <p className="text-muted-foreground text-xs/4">You already send events to this URL. An event both webhooks take arrives twice.</p>}
            </div>
            <div className="grid gap-2" role="group" aria-labelledby="webhook-events-label">
              <span id="webhook-events-label" className="text-[13px]/5 font-medium">Events</span>
              <div className="bg-card divide-y border">
                <label className="hover:bg-muted/60 flex cursor-pointer items-center gap-3 px-3 py-2.5 text-[13px]/5 transition-colors">
                  <Checkbox checked={all} onCheckedChange={on => setAll(on)} />
                  <span className="font-medium">All events</span>
                </label>
                {EVENTS.map(entry => (
                  <label
                    key={entry.type}
                    className={cn("hover:bg-muted/60 flex cursor-pointer items-center gap-3 px-3 py-2.5 text-[13px]/5 transition-colors", all && "pointer-events-none opacity-50")}
                  >
                    <Checkbox
                      checked={all || events.includes(entry.type)}
                      disabled={all}
                      onCheckedChange={on => setEvents(current => (on ? [...current, entry.type] : current.filter(type => type !== entry.type)))}
                    />
                    <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-3">
                      <span>{entry.label}</span>
                      <code className="text-muted-foreground font-mono text-xs">{entry.type}</code>
                    </span>
                  </label>
                ))}
                {OPT_IN_EVENTS.map(entry => (
                  <label
                    key={entry.type}
                    className="hover:bg-muted/60 flex cursor-pointer items-center gap-3 px-3 py-2.5 text-[13px]/5 transition-colors"
                  >
                    <Checkbox
                      checked={optInEvents.includes(entry.type)}
                      onCheckedChange={on => setOptInEvents(current => (on ? [...current, entry.type] : current.filter(type => type !== entry.type)))}
                    />
                    <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-3">
                      <span>{entry.label}</span>
                      <code className="text-muted-foreground font-mono text-xs">{entry.type}</code>
                    </span>
                  </label>
                ))}
              </div>
              {checked && eventsError
                ? <p role="alert" className="text-destructive text-xs/4">{eventsError}</p>
                : <p className="text-muted-foreground text-xs/4">All events also covers runs that start or are stopped. Repository events are opt-in and not included in All events.</p>}
            </div>
            <Advanced contents="signing secret">
              <div className="grid gap-2">
                <Label htmlFor="webhook-secret" optional>Signing secret</Label>
                <Input
                  id="webhook-secret"
                  type="password"
                  autoComplete="off"
                  className="font-mono"
                  placeholder="We'll make one"
                  value={ownSecret}
                  onChange={event => setOwnSecret(event.target.value)}
                />
                <p className="text-muted-foreground text-xs/4">Leave it empty and we'll make one. Set your own only if your endpoint already checks it.</p>
              </div>
            </Advanced>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
              <Button type="submit" disabled={busy}>{busy && <Loader2 className="animate-spin" data-icon="inline-start" />}Add webhook</Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function VerifyHelp() {
  return (
    <Collapsible className="mt-4">
      <CollapsibleTrigger className="group/verify text-muted-foreground hover:text-foreground data-panel-open:text-foreground focus-visible:ring-ring flex cursor-pointer items-center gap-1.5 text-left text-[13px]/5 font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background">
        <ChevronRight className="size-3.5 shrink-0 transition-transform duration-150 group-data-panel-open/verify:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
        What a delivery looks like, and how to check it
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="grid gap-4 pt-4 text-[13px]/5">
          <p className="text-muted-foreground max-w-2xl">
            Each delivery is a POST with a JSON body. Its headers name the event (<code className="text-foreground font-mono text-xs">X-CamelRun-Event</code>) and
            the delivery (<code className="text-foreground font-mono text-xs">X-CamelRun-Delivery</code>), and sign the body with your secret
            (<code className="text-foreground font-mono text-xs">X-CamelRun-Signature</code>). Answer with a 2xx status; if your server errors, we try again later.
          </p>
          <div className="grid min-w-0 gap-4 lg:grid-cols-2">
            <CodeBlock code={PAYLOAD} filename="Body" language="json" />
            <CodeBlock code={VERIFY} filename="verify.ts" language="typescript" />
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function WebhooksPage() {
  const webhooksRes = useApi<{ webhooks: Webhook[] }>("/v2/webhooks");
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<Webhook>();
  const [error, setError] = useState<string>();

  const webhooks = webhooksRes.data?.webhooks;

  async function remove(hook: Webhook) {
    setError(undefined);
    try {
      await api(`/v2/webhooks/${encodeURIComponent(hook.id)}`, { method: "DELETE" });
      await webhooksRes.reload();
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  const newButton = <Button onClick={() => setCreating(true)}><Plus data-icon="inline-start" />Add webhook</Button>;

  return (
    <>
      <TabIntro action={webhooks?.length ? newButton : undefined}>
        When a run finishes, fails or needs input, we send a signed event to your URL.
      </TabIntro>
      <ErrorAlert error={webhooksRes.error ?? error} />
      {!webhooks ? (
        webhooksRes.error ? null : <Skeleton className="h-48 w-full" />
      ) : webhooks.length === 0 ? (
        <EmptyState icon={<WebhookIcon />} title="No webhooks yet" action={newButton} docs="events" docsLabel="Webhooks docs">
          Get told when a run finishes, fails or needs input, instead of waiting on the request.
        </EmptyState>
      ) : (
        <>
          <TableFrame>
            <Table>
              <TableHeader className="max-sm:hidden">
                <TableRow className="hover:bg-transparent">
                  <TableHead>Endpoint</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Events</TableHead>
                  <TableHead>Last delivery</TableHead>
                  <TableHead numeric>Added</TableHead>
                  <TableHead className="w-12"><span className="sr-only">Actions</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {[...webhooks].sort(byAttention).map(hook => {
                  const status = webhookStatus(hook);
                  const failed = status.tone === "destructive" && hook.lastDelivery;
                  return (
                    <TableRow key={hook.id} lines={failed ? 2 : 1} className="max-sm:h-13">
                      <TableCell className="max-sm:w-full max-sm:max-w-0 max-sm:py-2.5 sm:max-w-xs">
                        <TableName className="min-w-0">{hook.url}</TableName>
                        {/* Phones have no Status or Last delivery column: a failure leads the line, as a badge; a delivery
                            that worked leads it in words, before the events. */}
                        <TableMeta className="flex min-w-0 items-center gap-1.5 sm:hidden">
                          {failed && <StatusBadge status={status} />}
                          <span className="min-w-0 truncate">
                            {failed
                              ? <>{deliveryProblem(failed)} · <RelativeTime value={failed.at} /></>
                              : <>
                                {!hook.enabled && "Off · "}
                                {hook.enabled && hook.lastDelivery?.ok && <>Delivered <RelativeTime value={hook.lastDelivery.at} /> · </>}
                                {eventsText(hook.events)}
                              </>}
                          </span>
                        </TableMeta>
                      </TableCell>
                      <TableCell className="max-sm:hidden"><WebhookState hook={hook} /></TableCell>
                      <TableCell className="max-sm:hidden">{eventsText(hook.events)}</TableCell>
                      <TableCell className="max-w-64 max-sm:hidden"><LastDelivery hook={hook} /></TableCell>
                      <TableCell numeric className="text-muted-foreground max-sm:hidden"><RelativeTime value={hook.createdAt} /></TableCell>
                      <TableCell className="text-right max-sm:align-top max-sm:pt-2.5">
                        <RowMenu
                          label={`Actions for ${hook.url}`}
                          items={[
                            { label: "Copy URL", icon: <Copy />, onSelect: () => void navigator.clipboard?.writeText(hook.url) },
                            { label: "Delete webhook", description: "Stops events to this URL right away.", icon: <Trash2 />, destructive: true, onSelect: () => setDeleting(hook) },
                          ]}
                        />
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </TableFrame>
          <VerifyHelp />
        </>
      )}
      {creating && <CreateWebhookDialog existing={webhooks} onClose={() => setCreating(false)} onCreated={() => void webhooksRes.reload()} />}
      <AlertDialog open={!!deleting} onOpenChange={open => { if (!open) setDeleting(undefined); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this webhook?</AlertDialogTitle>
            <AlertDialogDescription>
              We stop sending events to <span className="text-foreground font-mono text-xs break-all">{deleting?.url}</span> right away.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => { if (deleting) void remove(deleting); }}>Delete webhook</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
