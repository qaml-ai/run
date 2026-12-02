import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { CircleCheck, Info, Loader2, Plus, TriangleAlert } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PixelButton } from "@/components/ui/pixel-button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableName, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  AutoTopUpSection, BillingDialogs, CapRow, readStripeExit, rememberStripeExit, type BillingDialog, type StripeExit,
} from "@/components/auto-top-up";
import { ChargingMessage, creditState, creditUsage, lasts, onStarterCredit, spendRate, STARTER_MODEL, starterCredit } from "@/components/billing-banner";
import { ErrorAlert, PageHeader } from "@/components/common";
import { Money } from "@/components/money";
import { InfoTip } from "@/components/info-tip";
import { SettingsEmpty, SettingsRow, SettingsRows, SettingsSection, SettingsSections } from "@/components/settings-section";
import { StatusBadge } from "@/components/status";
import { api, ApiError, pollWhileVisible, useApi, type AutoTopUp, type Billing, type LedgerEntry, type Me, type UsageResponse } from "@/lib/api";
import { autoTopUpOf, capReached, cardKey, cardName, nextMonthStart } from "@/lib/billing";
import { formatDateTime, formatUsd } from "@/lib/format";
import { Link, useSearch } from "@/lib/router";
import { planLabel } from "@/lib/status";
import { cn } from "@/lib/utils";

const KIND_LABELS: Record<string, string> = {
  grant: "Credit grant",
  topup: "Credit added",
  purchase: "Credit added",
  usage: "Agent usage",
  adjustment: "Adjustment",
  refund: "Refund",
};

/** Four amounts on the 1-2-5 steps; any other goes in the field. */
const PRESETS = ["10", "20", "50", "100"];
const SUPPORT = "support@camelai.com";
/** Running time, billed while an agent works on a run (AGENT_TIME_USD_PER_HOUR in v2/worker/src/pi/models.ts). */
const AGENT_HOUR = 0.05;


const LINK = "text-foreground decoration-foreground/30 hover:decoration-foreground underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

function AddCreditDialog({ auto, balanceUsd, reached, onClose }: {
  /** Auto top-up, when it's available: with no card saved, the payment can save one for it. */
  auto?: AutoTopUp;
  balanceUsd: number;
  reached: boolean;
  onClose(): void;
}) {
  const [choice, setChoice] = useState("10");
  const [saveCard, setSaveCard] = useState(false);
  const offerCard = !!auto && !auto.card;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const working = useRef(false);
  const attempt = useRef<{ amount: number; saveCard: boolean; requestId: string } | null>(null);
  const amount = Number(choice);
  const cents = Math.round(amount * 100);
  const valid = choice.trim() !== "" && Number.isFinite(amount)
    && Math.abs(amount * 100 - cents) < 1e-6 && amount >= 5 && amount <= 1000;
  const fee = Math.round(cents * 550 / 10_000) / 100;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (working.current || !valid) return;
    working.current = true;
    setBusy(true);
    setError(undefined);
    // The same amount retried keeps its request id, so a slow first attempt can't buy twice.
    const saving = offerCard && saveCard;
    if (attempt.current?.amount !== amount || attempt.current.saveCard !== saving) {
      attempt.current = { amount, saveCard: saving, requestId: crypto.randomUUID() };
    }
    try {
      const result = await api<{ url: string }>("/v2/billing/checkout", {
        body: { amountUsd: amount, requestId: attempt.current.requestId, ...(saving ? { saveCard: true } : {}) },
      });
      rememberStripeExit(auto, balanceUsd);
      window.location.assign(result.url);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      working.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent mobile="sheet">
        <form onSubmit={submit} className="grid gap-5">
          <DialogHeader>
            <DialogTitle>Add credit</DialogTitle>
            <DialogDescription>Pay on Stripe's checkout page. Credit appears here after the payment is confirmed.</DialogDescription>
          </DialogHeader>
          <ErrorAlert error={error} title="Checkout didn't open" className="mb-0" />
          {reached && <Alert variant="warning">
            <TriangleAlert />
            <AlertDescription>Your monthly cap is reached, so new credit won't start runs until you raise the cap or {nextMonthStart()} (UTC).</AlertDescription>
          </Alert>}
          <ToggleGroup
            value={PRESETS.includes(choice) ? [choice] : []}
            onValueChange={value => { if (value[0]) setChoice(value[0]); }}
            disabled={busy}
            aria-label="Amount"
            className="w-full"
          >
            {PRESETS.map(value => <ToggleGroupItem key={value} value={value} className="flex-1 font-mono">${value}</ToggleGroupItem>)}
          </ToggleGroup>
          <div className="grid gap-2">
            <Label htmlFor="credit-amount">Amount (USD)</Label>
            <Input id="credit-amount" className="font-mono placeholder:font-sans" disabled={busy} inputMode="decimal" value={choice}
              onChange={event => setChoice(event.target.value.replace(/[^0-9.]/g, ""))} />
            <p className="text-muted-foreground text-xs/4">From $5 to $1,000.</p>
          </div>
          {valid && (
            <dl className="bg-muted grid grid-cols-[1fr_auto] gap-y-1 border p-3 text-[13px]/5 tabular-nums">
              <dt>Credit</dt><dd className="pl-4 text-right font-mono">{formatUsd(amount)}</dd>
              <dt className="text-muted-foreground">Processing fee (5.5%)</dt><dd className="text-muted-foreground pl-4 text-right font-mono">{formatUsd(fee)}</dd>
              <dt className="mt-1 border-t pt-2 font-medium">Total</dt><dd className="mt-1 border-t pt-2 pl-4 text-right font-mono font-medium">{formatUsd(amount + fee)}</dd>
            </dl>
          )}
          {offerCard && (
            <label className="flex cursor-pointer items-start gap-2.5 text-[13px]/5">
              <Checkbox className="mt-0.5" checked={saveCard} disabled={busy} onCheckedChange={checked => setSaveCard(checked === true)} />
              <span className="grid gap-0.5">
                <span className="font-medium">Save this card for auto top-up</span>
                <span className="text-muted-foreground text-xs/4 text-pretty">Next, you'll choose when auto top-up adds credit.</span>
              </span>
            </label>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <PixelButton type="submit" disabled={!valid || busy} loading={busy}>{busy ? "Opening Stripe…" : "Continue to payment"}</PixelButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function describe(entry: LedgerEntry) {
  if (entry.kind === "topup" || entry.kind === "purchase") return entry.note === "Auto top-up" ? "Auto top-up" : "Credit added";
  if (entry.kind === "usage") return KIND_LABELS.usage;
  return entry.note?.trim() || KIND_LABELS[entry.kind] || entry.kind;
}

interface ActivityRow { id: string; at: number; kind: string; description: string; charges: number; amountUsd: number }

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

/** Newest first. Usage is charged per model call, so a day's run of usage charges reads as one row. */
function activityRows(entries: LedgerEntry[]): ActivityRow[] {
  const rows: ActivityRow[] = [];
  for (const entry of [...entries].sort((a, b) => b.createdAt - a.createdAt)) {
    const last = rows.at(-1);
    if (entry.kind === "usage" && last?.kind === "usage" && sameDay(last.at, entry.createdAt)) {
      last.charges += 1;
      last.amountUsd += entry.amountUsd;
      continue;
    }
    rows.push({ id: entry.id, at: entry.createdAt, kind: entry.kind, description: describe(entry), charges: 1, amountUsd: entry.amountUsd });
  }
  return rows;
}

function Amount({ value }: { value: number }) {
  return (
    <span className={cn("font-mono tabular-nums", value > 0 ? "text-foreground font-medium" : "text-muted-foreground")}>
      {value > 0 ? "+" : ""}{formatUsd(value)}
    </span>
  );
}

function Activity({ entries }: { entries: LedgerEntry[] }) {
  const rows = activityRows(entries);
  return (
    <SettingsSection
      title="Activity"
      description={<>Credit added and spent, newest first. For spend by day and model, see <Link to="usage" className={LINK}>Usage</Link>.</>}
    >
      {rows.length === 0 ? (
        <SettingsEmpty>Nothing yet. Credit you add, and what your agents spend, shows up here.</SettingsEmpty>
      ) : (
        <TableFrame>
          <Table>
            <TableHeader className="hidden sm:table-header-group">
              <TableRow className="hover:bg-transparent">
                <TableHead>Description</TableHead>
                <TableHead numeric className="w-44">Date</TableHead>
                <TableHead numeric className="w-32">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map(row => (
                <TableRow key={row.id} className="max-sm:h-auto">
                  <TableCell className="max-sm:py-2.5 max-sm:whitespace-normal sm:max-w-0">
                    <TableName className="max-sm:break-words max-sm:whitespace-normal">
                      {row.description}
                      {row.charges > 1 && <span className="text-muted-foreground font-normal"> · {row.charges} charges</span>}
                    </TableName>
                    <span className="text-muted-foreground block text-[13px]/[18px] tabular-nums sm:hidden">{formatDateTime(row.at)}</span>
                  </TableCell>
                  <TableCell numeric className="text-muted-foreground hidden sm:table-cell">{formatDateTime(row.at)}</TableCell>
                  <TableCell numeric className="max-sm:pt-2.5 max-sm:align-top"><Amount value={row.amountUsd} /></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableFrame>
      )}
    </SettingsSection>
  );
}

/** Back from Stripe: what the address says happened there. */
interface Arrival {
  checkout?: "success" | "cancelled";
  card?: "saved" | "cancelled";
  session?: string;
}

function arrivalFrom(search: string): Arrival | null {
  const params = new URLSearchParams(search);
  const checkout = params.get("checkout");
  const card = params.get("card");
  const arrival: Arrival = {
    ...(checkout === "success" || checkout === "cancelled" ? { checkout } : {}),
    ...(card === "saved" || card === "cancelled" ? { card } : {}),
    ...(params.get("session") ? { session: params.get("session")! } : {}),
  };
  return arrival.checkout || arrival.card ? arrival : null;
}

/** How long a returned card may take to show before the notice stops waiting, and how often it looks meanwhile. */
const CARD_WAIT_MS = 20_000;
const CARD_POLL_MS = 2_000;

/**
 * The notice back from Stripe, worded from what the page finds: a checkout (credit appears once Stripe confirms it), a
 * card saved (on its way, saved, or auto top-up now on or back on), or a page left without saving.
 */
function StripeReturn({ arrival, auto, before, cardShown, waitedOut, disputed, superseded, settingsPending, credited, onRefresh, onTurnOn, onDismiss }: {
  arrival: Arrival;
  auto: AutoTopUp | undefined;
  /** Auto top-up as this tab left for Stripe, when it remembers. */
  before: StripeExit | undefined;
  /** The card saved on Stripe shows on this page now. */
  cardShown: boolean;
  /** Waited long enough for the card without seeing it. */
  waitedOut: boolean;
  disputed: boolean;
  superseded: boolean;
  settingsPending: boolean;
  credited: boolean;
  onRefresh(): void;
  onTurnOn(): void;
  onDismiss(): void;
}) {
  const card = auto?.card;
  const name = card ? cardName(card) : "Your card";
  const wasPaused = before?.status === "paused";
  const nowPaused = auto?.status === "paused";
  const live = auto?.status === "on" || auto?.status === "charging" || auto?.status === "capped";
  let icon: ReactNode = <CircleCheck />;
  let title: string;
  let description: ReactNode;
  let refresh = false;
  let turnOn = false;
  const pendingCredit = credited ? "" : "Credit appears after Stripe confirms payment.";
  if (disputed) {
    icon = <TriangleAlert />;
    title = "Card not saved";
    description = <>This card has a payment dispute, so auto top-up can't use it. Save a different card, or email <a href={`mailto:${SUPPORT}`}>{SUPPORT}</a>.</>;
  } else if (superseded) {
    icon = <Info />;
    turnOn = auto?.status === "off" && !auto.card;
    if (arrival.checkout === "success") {
      title = "Payment received, card not saved";
      description = <>Another card setup was started after this one, so this card wasn't saved for auto top-up. {credited
        ? "Your payment's credit has been added." : "Your payment's credit appears once Stripe confirms it."}</>;
      refresh = !credited;
    } else {
      title = "Card not saved";
      description = "Another card setup was started after this one, so this card wasn't saved. Nothing was charged.";
    }
  } else if (arrival.checkout === "success") {
    title = "Credit added";
    refresh = !credited;
    if (arrival.card !== "saved") description = pendingCredit;
    else if (!cardShown) description = credited ? "Stripe is confirming it. This takes a few seconds." : "Credit and your saved card appear after Stripe confirms payment.";
    else if (auto?.status === "off") description = "Your card is saved. Choose when auto top-up adds credit.";
    else if (wasPaused && nowPaused) description = "Your card is confirmed. Auto top-up turns back on once this payment's credit arrives.";
    else {
      const cardNotice = wasPaused ? "Your card is confirmed and auto top-up is back on." : "Your card is saved for auto top-up.";
      description = [pendingCredit, cardNotice].filter(Boolean).join(" ");
    }
  } else if (arrival.checkout === "cancelled") {
    icon = <Info />;
    title = "Checkout cancelled";
    description = "Nothing was charged.";
  } else if (arrival.card === "cancelled") {
    icon = <Info />;
    title = "Card not saved";
    description = `Nothing was charged.${!auto ? ""
      : nowPaused ? " Auto top-up is still paused."
        : card ? " Your card is unchanged."
          : " Auto top-up is still off."}`;
  } else if (!cardShown && !waitedOut) {
    icon = <Loader2 className="motion-safe:animate-spin" />;
    title = "Saving your card";
    description = "Stripe is confirming it. This takes a few seconds.";
  } else if (!cardShown) {
    icon = <Info />;
    title = "Your card isn't showing yet";
    description = <>Stripe may still be confirming it. Refresh in a minute; if it's still missing, email <a href={`mailto:${SUPPORT}`}>{SUPPORT}</a>.</>;
    refresh = true;
  } else if (live && wasPaused) {
    title = "Card saved";
    description = `${name} is your card now, and auto top-up is back on.`;
  } else if (live && !(before?.status === "on" || before?.status === "charging" || before?.status === "capped")) {
    title = "Auto top-up is on";
    description = <>When credit falls below <Money usd={auto.thresholdUsd} />, {name} is charged <Money usd={auto.chargeUsd} /> to add <Money usd={auto.amountUsd} />.{auto.status === "charging" && " Charging now."}</>;
  } else {
    title = "Card saved";
    description = `${name} is your card now.`;
    turnOn = auto?.status === "off";
  }
  return (
    <Alert role="status" className="mb-6">
      {icon}
      <AlertTitle>{title}</AlertTitle>
      {description && <AlertDescription>{description}
        {settingsPending && " Your auto top-up settings are saved; it turns on when the card shows."}
      </AlertDescription>}
      <AlertAction>
        {refresh && <Button size="sm" variant="outline" onClick={onRefresh}>Refresh</Button>}
        {turnOn && <Button size="sm" variant="outline" onClick={onTurnOn}>Turn on auto top-up</Button>}
        <Button size="sm" variant="ghost" onClick={onDismiss}>Dismiss</Button>
      </AlertAction>
    </Alert>
  );
}

/**
 * This UTC month's spend, counted the way the Usage page counts it: every usage row's cost. It reads /v2/usage because
 * GET /v2/billing's `usage` holds only its latest 90 day-by-model rows, which leaves a busy account's month short.
 */
function spentThisMonth(usage: UsageResponse | undefined, now = Date.now()) {
  if (!usage) return undefined;
  const first = `${new Date(now).toISOString().slice(0, 7)}-01`;
  return usage.days.filter(row => row.day >= first).reduce((sum, row) => sum + row.cost, 0);
}

/**
 * How long the credit shown lasts at the recent spend, under its figure. Calm when there's too little to go by: too
 * early in the first days, the quiet days when nothing was spent, and nothing at all before the first spend.
 */
function Runway({ billing, amount, suffix }: {
  billing: Billing;
  amount: number;
  /** Whether auto top-up refills it ("· Auto top-up on"), after the line or as the line when there's nothing to say. */
  suffix?: ReactNode;
}) {
  const rate = spendRate(creditUsage(billing));
  if (rate.kind === "none") return suffix ? <p className="mt-1 flex flex-wrap items-center gap-x-1 text-[13px]/5">{suffix}</p> : null;
  const tip = rate.kind === "rate"
    ? <>Your agents spent <Money usd={rate.perDayUsd} /> a day on average over the last {rate.days} full days. Busier days use it faster.</>
    : rate.kind === "early"
      ? "After three full days of use, this says how long your credit lasts at your recent spend."
      : "Nothing was spent, so there's no recent spend to go by.";
  return (
    <p className="mt-1 flex flex-wrap items-center gap-1 text-[13px]/5">
      <span>
        {rate.kind === "rate" ? `Lasts ${lasts(amount / rate.perDayUsd)} at your recent spend`
          : rate.kind === "early" ? "Too early to tell how long it lasts"
            : `Nothing spent in the ${rate.days} days before today`}
      </span>
      <InfoTip label="About how long credit lasts">{tip}</InfoTip>
      {suffix && <span className="text-muted-foreground inline-flex items-center gap-1 whitespace-nowrap"><span aria-hidden="true">·</span>{suffix}</span>}
    </p>
  );
}

/** "Auto top-up on" after the runway line while it refills credit, or a link to why it's paused. Nothing while off. */
function AutoTopUpSuffix({ auto }: { auto: AutoTopUp | undefined }) {
  if (!auto || auto.status === "off") return null;
  if (auto.status === "capped") return <span className="text-muted-foreground">Auto top-up resumes {nextMonthStart()}</span>;
  if (auto.status !== "paused") return <span className="text-muted-foreground">Auto top-up on</span>;
  return <BillingSectionLink>Auto top-up paused</BillingSectionLink>;
}

function BillingSectionLink({ children }: { children: ReactNode }) {
  return (
    <a
      href="#auto-top-up"
      onClick={event => {
        event.preventDefault();
        const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        document.getElementById("auto-top-up")?.scrollIntoView({ block: "start", behavior: smooth ? "smooth" : "auto" });
      }}
      className={cn(LINK, "text-muted-foreground inline-flex items-center gap-1.5")}
    >
      <span aria-hidden="true" className="bg-destructive size-1.5 shrink-0" />
      {children}
    </a>
  );
}

/** What starter credit is, beside its figure. */
function StarterTip({ model }: { model: string }) {
  return (
    <InfoTip label="About starter credit">
      New accounts get starter credit to try camelRun. It pays for model calls and running time of agents on{" "}
      <span className="font-mono">{model}</span>; other included models need credit you add.
    </InfoTip>
  );
}

export function BillingPage({ billing, me }: { billing: ReturnType<typeof useApi<Billing>>; me: Me }) {
  const data = billing.data;
  // The billing summary carries this month's spend. Older servers don't: then count it from usage, where 31 UTC days
  // always reach back to the 1st of this month.
  const usage = useApi<UsageResponse>(data && data.monthSpendUsd === undefined ? "/v2/usage?days=31" : undefined);
  const search = useSearch();
  const { reload } = billing;
  const [dialog, setDialog] = useState<BillingDialog>();
  const auto = data?.monthlyCapControl?.selfServe ? autoTopUpOf(data) : undefined;

  // Back from Stripe. A saved card is pulled from Stripe once (card/sync), so it shows without waiting for Stripe's
  // event; then billing is read again and the notice says what it finds.
  const [arrival, setArrival] = useState(() => arrivalFrom(window.location.search));
  const [before] = useState(() => (arrival ? readStripeExit() : undefined));
  const [synced, setSynced] = useState<"pending" | "ok" | "failed" | "disputed" | "superseded">(() => (arrival?.card === "saved" ? "pending" : "failed"));
  const syncing = useRef(false);
  useEffect(() => {
    if (!arrival || syncing.current) return;
    syncing.current = true;
    if (arrival.card !== "saved" || !arrival.session) {
      if (arrival.card === "saved") setSynced("failed");
      if (arrival.checkout === "success" || arrival.card) void reload();
      return;
    }
    void (async () => {
      let result: typeof synced = "ok";
      try {
        await api("/v2/billing/card/sync", { body: { session: arrival.session } });
      } catch (error) {
        result = "failed";
        if (error instanceof ApiError && error.status === 409) {
          if (error.code === "card_disputed") result = "disputed";
          if (error.code === "card_setup_superseded") result = "superseded";
        }
      }
      await reload();
      setSynced(result);
    })();
  }, [arrival, reload]);
  // The card counts as shown once the pull saved it, or once billing shows a card that wasn't there on the way out.
  const cardShown = !!auto?.card && (synced === "ok"
    || (synced === "failed" && (before === undefined || cardKey(auto.card) !== before.card)));
  const openedSetup = useRef(false);
  useEffect(() => {
    if (openedSetup.current || arrival?.checkout !== "success" || arrival.card !== "saved" || !cardShown || auto?.status !== "off") return;
    openedSetup.current = true;
    setDialog("auto");
  }, [arrival, cardShown, auto?.status]);
  const [credited, setCredited] = useState(false);
  useEffect(() => {
    if (arrival?.checkout === "success" && before?.balanceUsd != null && data && data.balanceUsd > before.balanceUsd) setCredited(true);
  }, [arrival, before, data]);
  const [waitedOut, setWaitedOut] = useState(false);
  const cardPending = arrival?.card === "saved" && (synced === "ok" || synced === "failed") && !cardShown;
  const waiting = cardPending && !waitedOut;
  useEffect(() => {
    if (!waiting) return;
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started >= CARD_WAIT_MS) setWaitedOut(true);
      else void reload();
    }, CARD_POLL_MS);
    return () => clearInterval(timer);
  }, [waiting, reload]);

  // A charge takes seconds: look again every few while one is under way, for a minute at most.
  const charging = auto?.status === "charging";
  useEffect(() => {
    if (!charging) return;
    const stop = pollWhileVisible(() => void reload(), 3_000);
    const enough = setTimeout(stop, 60_000);
    return () => {
      stop();
      clearTimeout(enough);
    };
  }, [charging, reload]);

  // Links into this page open its dialogs, then drop their param: ?add=credit (every "Add credit" in the console),
  // ?card=replace and ?card=confirm (the auto top-up banner's fixes), ?cap=change (the monthly cap banner).
  const loaded = !!data;
  useEffect(() => {
    const params = new URLSearchParams(search);
    const card = params.get("card");
    const wanted: Record<string, BillingDialog | undefined> = {};
    if (params.get("add") === "credit") wanted.add = "credit";
    if (card === "replace" || card === "confirm") wanted.card = card === "replace" ? "card" : "confirm";
    if (params.get("cap") === "change") wanted.cap = "cap";
    const keys = Object.keys(wanted);
    if (!keys.length) return;
    // The card and cap dialogs need billing first; Add credit opens at once.
    if (!loaded && keys.some(key => key !== "add")) return;
    const open = wanted.add ?? wanted.card ?? wanted.cap;
    if (open) setDialog(open);
    for (const key of keys) params.delete(key);
    const query = params.toString();
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, [search, loaded]);

  function dismissReturn() {
    const url = new URL(window.location.href);
    for (const param of ["checkout", "card", "session"]) url.searchParams.delete(param);
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
    setArrival(null);
  }

  const monthSpend = data?.monthSpendUsd ?? spentThisMonth(usage.data);
  const reached = !!data && capReached(data, monthSpend);
  useEffect(() => {
    if (loaded && window.location.hash === "#auto-top-up") document.getElementById("auto-top-up")?.scrollIntoView?.();
  }, [loaded]);
  const rate = data ? spendRate(dialog === "cap" ? data.usage : creditUsage(data)) : undefined;
  const perDay = rate?.kind === "rate" ? rate.perDayUsd : undefined;
  const tier = data?.tier ?? me.tier;
  const infra = Math.max(0, data?.infraCreditUsd ?? 0);
  const starter = data ? starterCredit(data) : 0;
  const starterModel = data?.starterCreditModel ?? STARTER_MODEL;
  // A new account with no credit of its own leads with its starter credit, as the sidebar does.
  const onStarter = !!data && onStarterCredit(data);
  const empty = !!data && data.balanceUsd <= 0 && !onStarter;
  // The sidebar's rule: under a floor, or less than a week at the recent spend.
  const low = !!data && creditState(data) === "low";
  const limit = data?.busyAgents.limit;

  return (
    <>
      <PageHeader
        title="Billing"
        info={<>
          <p>You buy credit ahead, and your agents' usage draws it down. There's no subscription.</p>
        </>}
        docs="pricing"
        description="Prepaid credit for your agents' model calls and running time."
      />
      <ErrorAlert error={billing.error} />
      {dialog === "credit" && <AddCreditDialog auto={auto} reached={reached} balanceUsd={data?.balanceUsd ?? me.balanceUsd} onClose={() => setDialog(undefined)} />}
      {data && dialog && dialog !== "credit" && (
        <BillingDialogs
          dialog={dialog}
          billing={data}
          spend={monthSpend}
          perDay={perDay}
          onOpen={setDialog}
          onClose={() => setDialog(undefined)}
          reload={reload}
        />
      )}
      {arrival && (
        <StripeReturn
          arrival={arrival}
          auto={auto}
          before={before}
          cardShown={cardShown}
          waitedOut={waitedOut}
          disputed={synced === "disputed"}
          superseded={synced === "superseded"}
          settingsPending={cardPending && !!before?.setupWithSettings}
          credited={credited}
          onRefresh={() => void reload()}
          onTurnOn={() => setDialog("auto")}
          onDismiss={dismissReturn}
        />
      )}
      {!data ? (
        billing.error ? null : <Skeleton className="h-48 w-full" />
      ) : (
        <SettingsSections>
          <SettingsSection
            title="Credit"
            description={<>
              Model calls on included models bill at the prices in <Link to="settings/models" className={LINK}>Models</Link>;
              running time is <Money usd={AGENT_HOUR} /> an hour while an agent works, and nothing while it's idle.
            </>}
          >
            <Card>
              <CardContent className="flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
                <div className="min-w-0">
                  <p className="text-muted-foreground text-[13px]/[18px]">{onStarter ? "Starter credit" : "Credit balance"}</p>
                  <p className="mt-1 flex flex-wrap items-baseline gap-x-3 font-mono text-[40px] leading-[48px] font-medium tracking-tight tabular-nums">
                    {formatUsd(onStarter ? starter : data.balanceUsd)}
                    {!reached && low && (
                      <span className="text-muted-foreground flex items-center gap-1.5 self-center font-sans text-[13px]/5 font-normal tracking-normal">
                        <span aria-hidden="true" className="bg-destructive size-1.5" />Running low
                      </span>
                    )}
                  </p>
                  {onStarter && (
                    <p className="mt-1 flex items-center gap-1 text-[13px]/5">
                      <span>For agents on <span className="font-mono">{starterModel}</span></span>
                      <StarterTip model={starterModel} />
                    </p>
                  )}
                  {reached ? (
                    <p className="mt-1 text-[13px]/5"><BillingSectionLink>Monthly cap reached · New runs can't start until {nextMonthStart()} (UTC)</BillingSectionLink></p>
                  ) : !empty && (
                    <Runway
                      billing={data}
                      amount={onStarter ? starter : data.balanceUsd}
                      suffix={auto && auto.status !== "off" ? <AutoTopUpSuffix auto={auto} /> : undefined}
                    />
                  )}
                  {!onStarter && starter > 0 && (
                    <p className="mt-1 flex items-center gap-1 text-[13px]/5">
                      <span>
                        <span className="font-mono tabular-nums">+{formatUsd(starter)}</span> starter credit for agents on{" "}
                        <span className="font-mono">{starterModel}</span>
                      </span>
                      <StarterTip model={starterModel} />
                    </p>
                  )}
                  {infra > 0 && (
                    <p className="mt-1 flex items-center gap-1 text-[13px]/5">
                      <span><span className="font-mono tabular-nums">+{formatUsd(infra)}</span> for agents using your own model key</span>
                      <InfoTip label="About free credit">
                        It pays for the running time of agents that call models with your own provider key. Included models still need credit.
                      </InfoTip>
                    </p>
                  )}
                  {empty && (!reached || charging) && (auto?.status === "charging" ? (
                    // Credit is on its way: no call to add more.
                    <p role="status" className="mt-3 flex items-start gap-2 text-[13px]/5">
                      <Loader2 aria-hidden="true" className="text-muted-foreground mt-0.5 size-4 shrink-0 motion-safe:animate-spin" />
                      <span><ChargingMessage auto={auto} /></span>
                    </p>
                  ) : (
                    <p role="status" className="mt-3 flex items-start gap-2 text-[13px]/5">
                      {infra > 0
                        ? <Info aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                        : <TriangleAlert aria-hidden="true" className="text-destructive mt-0.5 size-4 shrink-0" />}
                      <span>
                        {infra > 0
                          ? "Included models need credit. Agents on your own model key still run."
                          : <>Your credit is <Money usd={data.balanceUsd} />. Agents on included models can't run until you add credit.</>}
                      </span>
                    </p>
                  ))}
                </div>
                <div className="flex shrink-0 flex-col items-start gap-2 sm:items-end">
                  <Button variant={reached || (data.balanceUsd <= 0 && charging) ? "outline" : "default"} onClick={() => setDialog("credit")}><Plus data-icon="inline-start" />Add credit</Button>
                  {empty && (
                    <Link to="settings/models" className={cn(LINK, "text-[13px]/5")}>
                      {infra > 0 ? "or add a model key" : "or use your own model key"}
                    </Link>
                  )}
                </div>
              </CardContent>
            </Card>
          </SettingsSection>
          {auto && <AutoTopUpSection auto={auto} billing={data} spend={monthSpend} onOpen={setDialog} reload={reload} />}
          <SettingsSection
            id={auto ? undefined : "auto-top-up"}
            title="Plan and limits"
            description={<>What your account can run. {!auto ? "Change the monthly cap here; to raise another limit, email" : "To raise a limit, email"} <a href={`mailto:${SUPPORT}`} className={LINK}>{SUPPORT}</a>.</>}
          >
            <SettingsRows>
              {!auto && <CapRow billing={data} spend={monthSpend} withAuto={false} onOpen={setDialog} />}
              <SettingsRow label="Plan"><StatusBadge tone="outline">{planLabel(tier)}</StatusBadge></SettingsRow>
              <SettingsRow label={<>
                Running at once
                <InfoTip label="About running at once">
                  How many agents can work on a run at the same time. When all are busy, new runs wait in line.
                </InfoTip>
              </>}>
                {limit == null ? "No limit" : `Up to ${limit}`}
              </SettingsRow>
              {data.rateLimitRpm !== undefined && (
                <SettingsRow label="API requests">{data.rateLimitRpm.toLocaleString("en-US")} a minute</SettingsRow>
              )}
            </SettingsRows>
          </SettingsSection>
          <Activity entries={data.recent ?? []} />
        </SettingsSections>
      )}
    </>
  );
}
