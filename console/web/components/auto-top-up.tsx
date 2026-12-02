import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { CircleCheck, Info, Loader2, TriangleAlert } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PixelButton } from "@/components/ui/pixel-button";
import { Skeleton } from "@/components/ui/skeleton";
import { lasts } from "@/components/billing-banner";
import { ErrorAlert } from "@/components/common";
import { InfoTip } from "@/components/info-tip";
import { Money } from "@/components/money";
import { RowMenu } from "@/components/row-menu";
import { RelativeTime } from "@/components/relative-time";
import { SettingsRow, SettingsRows, SettingsSection } from "@/components/settings-section";
import { StatusBadge } from "@/components/status";
import { api, ApiError, type AutoTopUp, type AutoTopUpOff, type Billing, type BillingConfirmationEffect, type BillingControls, type CapChange } from "@/lib/api";
import {
  autoTopUpOf, CARD_PAUSES, capReached, capRoom, cardExpiry, cardKey, cardName, chargeNow, chargeUsd, feeUsd, nextMonthStart,
  remainingTopUps, suggestedSettings, timesUsd, wholeDollars, type ChargeNow,
} from "@/lib/billing";
import { revealFirstInvalid } from "@/lib/focus";
import { formatDate, formatDay, formatUsd } from "@/lib/format";

/** The dialogs Billing opens: auto top-up, the monthly cap, a card to save, remove or confirm, and Add credit. */
export type BillingDialog = "auto" | "cap" | "card" | "remove" | "confirm" | "credit";

const SUPPORT = "support@camelai.com";
const SELF_SERVE_MAX = 10_000;
const LINK = "text-foreground decoration-foreground/30 hover:decoration-foreground underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";
const Support = () => <a href={`mailto:${SUPPORT}`} className={LINK}>{SUPPORT}</a>;

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** A length of time in words, hours under a day: "about 6 hours", "about a day", "about 5 days". */
function spanWords(days: number) {
  if (days >= 1) return lasts(days);
  const hours = Math.round(days * 24);
  return hours < 1 ? "less than an hour" : `about ${plural(hours, "hour")}`;
}
const sentence = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

/** The API's words carry an instruction for scripts ("Send confirm: true to apply it."); the dialog asks itself. */
const forPeople = (message: string) => message.replace(/\s*Send confirm: true to apply it\.?\s*$/, "");

/** The 409 that asks to confirm a consequence, with what the API worked out. */
function confirmation(error: unknown) {
  if (!(error instanceof ApiError) || error.status !== 409 || error.code !== "confirmation_required") return undefined;
  const effect = (error.body as { effect?: BillingConfirmationEffect } | undefined)?.effect;
  return { chargesNow: effect?.chargesNow, message: forPeople(effect?.message ?? error.message) };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A block that animates in and out (150ms height and opacity), keeping its last words while it closes. */
function Reveal({ show, children }: { show: boolean; children: ReactNode }) {
  const last = useRef<ReactNode>(null);
  if (show) last.current = children;
  return (
    <Collapsible open={show}>
      <CollapsibleContent><div className="pt-4">{last.current}</div></CollapsibleContent>
    </Collapsible>
  );
}

export function ChargeWarning({ show, children }: { show: boolean; children: ReactNode }) {
  return (
    <Reveal show={show}>
      <Alert variant="warning">
        <TriangleAlert />
        <AlertDescription className="text-foreground">{children}</AlertDescription>
      </Alert>
    </Reveal>
  );
}

/** Credit, fee and what the card is charged, as Add credit shows them. */
function ChargeBreakdown({ amountUsd, total }: { amountUsd: number; total: string }) {
  return (
    <dl className="bg-muted grid grid-cols-[1fr_auto] gap-y-1 border p-3 text-[13px]/5 tabular-nums">
      <dt>Credit</dt><dd className="pl-4 text-right font-mono">{formatUsd(amountUsd)}</dd>
      <dt className="text-muted-foreground">Processing fee (5.5%)</dt><dd className="text-muted-foreground pl-4 text-right font-mono">{formatUsd(feeUsd(amountUsd))}</dd>
      <dt className="mt-1 border-t pt-2 font-medium">{total}</dt><dd className="mt-1 border-t pt-2 pl-4 text-right font-mono font-medium">{formatUsd(chargeUsd(amountUsd))}</dd>
    </dl>
  );
}

// ---------------------------------------------------------------- leaving for Stripe and coming back

const EXIT_KEY = "camelrun:billing:stripe-exit";

/** What auto top-up looked like as this tab left for Stripe, so the notice on return can say what changed. */
export interface StripeExit { status: AutoTopUp["status"] | null; card: string | null; balanceUsd?: number; setupWithSettings?: boolean }

export function rememberStripeExit(auto: AutoTopUp | undefined, balanceUsd: number, setupWithSettings = false) {
  try {
    sessionStorage.setItem(EXIT_KEY, JSON.stringify({ status: auto?.status ?? null, card: cardKey(auto?.card), balanceUsd, setupWithSettings } satisfies StripeExit));
  } catch {
    // Private windows can refuse storage; the notice then words itself from what it finds.
  }
}

export function readStripeExit(): StripeExit | undefined {
  try {
    const raw = sessionStorage.getItem(EXIT_KEY);
    return raw ? JSON.parse(raw) as StripeExit : undefined;
  } catch {
    return undefined;
  }
}

/** Sends the browser to a Stripe page the API made, remembering what it left. */
function leaveForStripe(url: string, billing: Billing, setupWithSettings = false) {
  rememberStripeExit(autoTopUpOf(billing), billing.balanceUsd, setupWithSettings);
  window.location.assign(url);
}

/** Add credit and Confirm card both open a payment checkout. Its request id and confirmation belong to one order. */
export function useCreditCheckout(amountUsd: number, saveCard: boolean, auto: AutoTopUp | undefined, balanceUsd: number) {
  const [order, setOrder] = useState<{
    amountUsd: number; saveCard: boolean; requestId: string; asked?: ReturnType<typeof confirmation>;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const working = useRef(false);
  if (order && (order.amountUsd !== amountUsd || order.saveCard !== saveCard)) setOrder(undefined);

  async function openCheckout() {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(undefined);
    const payment = order ?? { amountUsd, saveCard, requestId: crypto.randomUUID() };
    if (!order) setOrder(payment);
    try {
      const { url } = await api<{ url: string }>("/v2/billing/checkout", {
        body: { amountUsd, requestId: payment.requestId, ...(saveCard && { saveCard: true }), ...(order?.asked && { confirm: true }) },
      });
      rememberStripeExit(auto, balanceUsd);
      window.location.assign(url);
    } catch (caught) {
      const asked = confirmation(caught);
      if (asked?.chargesNow && saveCard) setOrder({ ...payment, asked });
      else setError(messageOf(caught));
      working.current = false;
      setBusy(false);
    }
  }

  const asked = order?.asked;
  const label = busy ? "Opening Stripe…" : asked?.chargesNow ? `Pay, then charge ${formatUsd(asked.chargesNow.chargeUsd)}` : "Continue to payment";
  return { openCheckout, busy, error, message: asked?.message, label };
}

// ---------------------------------------------------------------- the section

const OFF_WORDS: Record<AutoTopUpOff, string> = {
  refund: "Turned off after an auto top-up charge was refunded",
  dispute: "Turned off after a card dispute; the card was removed",
  api_key: "Turned off with an API key",
  support: "Turned off by camelRun support",
  card_removed: "Turned off when the card was removed",
};

/** The two settings as a sentence: "Below $10.00, add $50.00". */
function Settings({ auto }: { auto: AutoTopUp }) {
  if (auto.thresholdUsd == null || auto.amountUsd == null) return <>On</>;
  return <>Below <Money usd={auto.thresholdUsd} />, add <Money usd={auto.amountUsd} /></>;
}

/** A row's value: the fact in ink, a muted second line under it. */
function Value({ first, second }: { first: ReactNode; second?: ReactNode }) {
  return (
    <span className="grid gap-0.5">
      <span className="text-foreground flex flex-wrap items-center gap-x-2 gap-y-1">{first}</span>
      {second && <span>{second}</span>}
    </span>
  );
}

function inFlightCreditUsd(auto: AutoTopUp | undefined) {
  return auto?.status === "charging" && auto.charging ? auto.charging.amountUsd : 0;
}

function AutoTopUpRow({ auto, billing, spend, busy, onOpen, onTurnOff }: {
  auto: AutoTopUp; billing: Billing; spend: number | undefined; busy: boolean;
  onOpen(dialog: BillingDialog): void; onTurnOff(): void;
}) {
  const label = (
    <>
      Auto top-up
      <InfoTip label="About auto top-up">
        When your credit falls below your chosen level, auto top-up adds credit and charges your card for it, plus a 5.5% fee.
        In a calendar month it adds at most your monthly cap in credit, and it stops for the month once your spend plus your
        credit reaches the cap. If a charge fails, auto top-up pauses and this page says why.
      </InfoTip>
    </>
  );
  if (auto.status === "off") {
    return (
      <SettingsRow label={label} action>
        <Value
          first="Off"
          second={auto.offReason && <>{OFF_WORDS[auto.offReason]}{auto.offAt ? ` · ${formatDate(auto.offAt)}` : ""}</>}
        />
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => onOpen("auto")}>Turn on</Button>
        </div>
      </SettingsRow>
    );
  }
  const cap = billing.monthlyCapUsd;
  const credit = billing.balanceUsd;
  const left = auto.amountUsd && spend !== undefined
    ? Math.min(auto.remainingThisMonth.topUps, remainingTopUps(cap, spend, credit + inFlightCreditUsd(auto), auto.monthCreditUsd, auto.amountUsd))
    : auto.remainingThisMonth.topUps;
  const remaining = left > 0 ? `Up to ${left} more ${left === 1 ? "top-up" : "top-ups"} this month` : "No more top-ups this month";
  const reached = cap > 0 && spend !== undefined && spend >= cap;
  const second = auto.status === "charging" ? (
    // Muted, not signal blue: blue means an agent at work.
    <span className="inline-flex items-center gap-1.5">
      <Loader2 aria-hidden="true" className="size-3.5 shrink-0 motion-safe:animate-spin" />
      <span>Charging <Money usd={auto.charging?.chargeUsd ?? auto.chargeUsd} /> to add <Money usd={auto.charging?.amountUsd ?? auto.amountUsd} />…</span>
    </span>
  ) : auto.status === "capped" ? (
    reached
      ? `Resumes ${nextMonthStart()}: the monthly cap is reached`
      : spend !== undefined && capRoom(cap, spend, billing.balanceUsd) > 0
        ? "No more top-ups this month"
        : `Resumes ${nextMonthStart()}: your credit already reaches the monthly cap`
  ) : auto.status === "paused" ? (
    "Paused"
  ) : remaining;
  return (
    <SettingsRow label={label} action>
      <Value first={<span><Settings auto={auto} /></span>} second={second} />
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={busy} onClick={() => onOpen("auto")}>Edit</Button>
        <Button variant="outline" disabled={busy} onClick={onTurnOff}>{busy ? "Turning off…" : "Turn off"}</Button>
      </div>
    </SettingsRow>
  );
}

function cardExpired(card: NonNullable<AutoTopUp["card"]>, auto: AutoTopUp) {
  return auto.pausedReason === "card_expired" || Date.UTC(card.expYear, card.expMonth) <= Date.now();
}

function CardRow({ auto, onOpen }: { auto: AutoTopUp; onOpen(dialog: BillingDialog): void }) {
  const card = auto.card;
  const paused = auto.status === "paused" ? auto.pausedReason : undefined;
  return (
    <SettingsRow label="Card" action>
      <Value first={card ? `${cardName(card)}, ${cardExpired(card, auto) ? "expired" : "expires"} ${cardExpiry(card)}` : "No card saved"} />
      <div className="flex flex-wrap items-center gap-2">
        {paused !== "card_expired" && paused !== "card_missing" && (
          <Button variant="outline" onClick={() => onOpen("card")}>{card ? "Replace" : "Add card"}</Button>
        )}
        {card && <RowMenu size="icon" items={[{ label: "Remove card…", destructive: true, onSelect: () => onOpen("remove") }]} />}
      </div>
    </SettingsRow>
  );
}

function Changed({ change }: { change: CapChange }) {
  const who = change.by === "console" ? "you"
    : change.by === "support" ? "camelRun support"
      : change.keyPrefix ? <>an API key (<span className="font-mono">{`…${change.keyPrefix.replace(/(\.\.\.|…)$/, "").slice(-4)}`}</span>)</> : "an API key";
  return <>Changed by {who} <RelativeTime value={change.at} /></>;
}

export function CapRow({ billing, spend, withAuto, onOpen }: {
  billing: Billing; spend: number | undefined; withAuto: boolean; onOpen(dialog: BillingDialog): void;
}) {
  const control = billing.monthlyCapControl;
  const cap = billing.monthlyCapUsd;
  const reached = capReached(billing, spend);
  const label = (
    <>
      Monthly cap
      {control?.selfServe ? (
        <InfoTip label="About the monthly cap" docs="pricing">
          When this month's spend reaches the cap, new runs can't start until the 1st (UTC).
          {withAuto && " The cap also bounds auto top-up: it adds credit only while your spend plus your credit is under the cap."}
        </InfoTip>
      ) : (
        <InfoTip label="About the monthly cap">
          {control ? "This account is billed inside camelRun. To change the cap, ask the camelRun team."
            : <>Once this month's spend reaches the cap, new runs stop until next month. To change it, email <Support />.</>}
        </InfoTip>
      )}
    </>
  );
  const spent = spend === undefined ? <Skeleton className="inline-block h-3.5 w-16" /> : <Money usd={spend} />;
  const value = (
    <Value
      first={<>
        <span>{cap > 0 ? <>{spent} of <Money usd={cap} /> spent this month</> : <>No monthly cap · {spent} spent this month</>}</span>
        {reached && <StatusBadge tone="attention">Reached</StatusBadge>}
      </>}
      second={control?.selfServe === false
        ? <>Managed by camelRun. To change it, email <Support />.</>
        : (reached || control?.lastChange) && <>
          {reached && `New runs can't start until ${nextMonthStart()}`}
          {reached && control?.lastChange && " · "}
          {control?.lastChange && <Changed change={control.lastChange} />}
        </>}
    />
  );
  if (!control?.selfServe) return <SettingsRow label={label}>{value}</SettingsRow>;
  return (
    <SettingsRow label={label} action>
      {value}
      <div className="flex flex-wrap gap-2">
        <Button variant={reached ? "default" : "outline"} onClick={() => onOpen("cap")}>{reached ? "Raise cap" : cap > 0 ? "Change" : "Set cap"}</Button>
      </div>
    </SettingsRow>
  );
}

/** Auto top-up's pause, above the rows: why, and the fix. */
function PausedAlert({ auto, billing, spend, busy, onOpen, onResume }: {
  auto: AutoTopUp; billing: Billing; spend: number | undefined; busy: boolean;
  onOpen(dialog: BillingDialog): void; onResume(charging: boolean): void;
}) {
  const reason = auto.pausedReason;
  if (!reason) return null;
  const card = auto.card;
  const name = card ? cardName(card) : "Your card";
  const below = auto.thresholdUsd ?? 0;
  // Resuming turns it back on; whether that charges at once is worked out as the API does.
  const charge = card && auto.amountUsd
    ? chargeNow({ creditUsd: billing.balanceUsd, capUsd: billing.monthlyCapUsd, spendUsd: spend ?? 0, monthCreditUsd: auto.monthCreditUsd, belowUsd: below, amountUsd: auto.amountUsd })
    : undefined;
  const retry = (declined: string) => <>{declined} {charge
    ? <>Try again charges <Money usd={charge.totalUsd} /> now<Chain charge={charge} /></>
    : <>Resume to try again when credit falls below <Money usd={below} /></>}, or replace the card below.</>;
  const description: Record<typeof reason, ReactNode> = {
    card_declined: retry(`${name} was declined.`),
    insufficient_funds: retry(`${name} was declined for insufficient funds.`),
    authentication_required: `Your bank wants you to approve charges on ${name}. Pay once on Stripe to confirm the card; auto top-up then turns back on once that payment's credit arrives.`,
    card_expired: `${name} has expired${card ? ` (${cardExpiry(card)})` : ""}. Save a new card to turn auto top-up back on.`,
    card_missing: "There's no card saved. Save one to turn auto top-up back on.",
    needs_review: <>Your <Money usd={auto.chargeUsd} /> auto top-up charge{auto.pausedAt && <> of {formatDate(auto.pausedAt)}</>} didn't confirm, and camelRun support is checking it.
      If it went through, its <Money usd={auto.amountUsd} /> of credit is added; if not, nothing was taken. Nothing more is charged until
      then; adding credit yourself is a separate charge.</>,
    no_cap: "Auto top-up needs a monthly cap. Set one to turn it back on.",
  };
  const tried = ["card_declined", "insufficient_funds", "authentication_required", "card_expired"].includes(reason)
    ? auto.pausedAt ?? auto.lastCharge?.at : undefined;
  const fix = (label: string, dialog: BillingDialog) => <Button size="sm" variant="outline" onClick={() => onOpen(dialog)}>{label}</Button>;
  return (
    <Alert variant={billing.balanceUsd <= 0 ? "destructive" : "warning"}>
      <TriangleAlert />
      <AlertTitle>Auto top-up is paused</AlertTitle>
      <AlertDescription>
        <p>{description[reason]}</p>
        {tried && <p className="text-[13px]/5">Last tried <RelativeTime value={tried} /></p>}
      </AlertDescription>
      {reason !== "needs_review" && <AlertAction>
        {(reason === "card_declined" || reason === "insufficient_funds") && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => onResume(!!charge)}>
            {busy ? (charge ? "Trying…" : "Resuming…") : charge ? "Try again" : "Resume"}
          </Button>
        )}
        {reason === "authentication_required" && fix("Confirm card", "confirm")}
        {reason === "card_expired" && fix("Replace card", "card")}
        {reason === "card_missing" && fix("Add card", "card")}
        {reason === "no_cap" && fix("Set monthly cap", "cap")}
      </AlertAction>}
    </Alert>
  );
}

/** The controls for accounts with self-serve auto top-up. */
export function AutoTopUpSection({ auto, billing, spend, onOpen, reload }: {
  auto: AutoTopUp;
  billing: Billing;
  spend: number | undefined;
  onOpen(dialog: BillingDialog): void;
  reload(): Promise<void>;
}) {
  const [busy, setBusy] = useState<"off" | "resume">();
  const [error, setError] = useState<{ title: string; message: string }>();

  const [success, setSuccess] = useState<{ amountUsd: number; chargeUsd: number; card: string }>();
  const retry = useRef<{ previousCharge?: number; sawCharging: boolean } | null>(null);
  useEffect(() => {
    const attempt = retry.current;
    if (!attempt) return;
    if (auto.status === "charging") {
      attempt.sawCharging = true;
    } else {
      retry.current = null;
      const last = auto.lastCharge;
      if (attempt.sawCharging && auto.status === "on" && auto.card && last?.status === "succeeded" && last.at !== attempt.previousCharge) {
        setSuccess({ amountUsd: last.amountUsd, chargeUsd: last.chargeUsd, card: cardName(auto.card) });
      }
    }
  }, [auto]);

  async function change(kind: "off" | "resume", chargesNow = false) {
    if (busy) return;
    setBusy(kind);
    retry.current = null;
    setSuccess(undefined);
    setError(undefined);
    try {
      // Resuming says beside its button whether it charges now, so it always confirms.
      const result = await api<BillingControls>("/v2/billing", {
        method: "PATCH",
        body: kind === "off" ? { autoTopUp: { enabled: false } } : { autoTopUp: { enabled: true }, confirm: true },
      });
      if (chargesNow) {
        retry.current = {
          previousCharge: auto.lastCharge?.status === "succeeded" ? auto.lastCharge.at : undefined,
          sawCharging: result?.autoTopUp?.status === "charging",
        };
      }
      await reload();
    } catch (caught) {
      retry.current = null;
      setError({ title: kind === "off" ? "Auto top-up didn't turn off" : "Auto top-up is still paused", message: messageOf(caught) });
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <SettingsSection
      id="auto-top-up"
      title="Auto top-up and monthly cap"
      description="Charge your card when credit runs low, and set the most your agents can spend in a month."
    >
      {success && (
        <Alert role="status">
          <CircleCheck />
          <AlertDescription>Auto top-up added <Money usd={success.amountUsd} />. {success.card} was charged <Money usd={success.chargeUsd} />.</AlertDescription>
          <AlertAction><Button size="sm" variant="ghost" onClick={() => setSuccess(undefined)}>Dismiss</Button></AlertAction>
        </Alert>
      )}
      {auto.status === "paused" && (
        <PausedAlert auto={auto} billing={billing} spend={spend} busy={busy === "resume"} onOpen={onOpen} onResume={chargesNow => void change("resume", chargesNow)} />
      )}
      {error && <ErrorAlert error={error.message} title={error.title} className="mb-0" />}
      <SettingsRows>
        <AutoTopUpRow auto={auto} billing={billing} spend={spend} busy={busy === "off"} onOpen={onOpen} onTurnOff={() => void change("off")} />
        {(auto.card || auto.pausedReason === "card_missing") && <CardRow auto={auto} onOpen={onOpen} />}
        <CapRow billing={billing} spend={spend} withAuto onOpen={onOpen} />
      </SettingsRows>
    </SettingsSection>
  );
}

// ---------------------------------------------------------------- dialogs

/** A whole-dollar field with "$" inside it. Keep the decimal point until validation. */
function DollarField({ id, label, value, onChange, help, error, disabled }: {
  id: string; label: string; value: string; onChange(value: string): void; help: ReactNode; error?: ReactNode; disabled?: boolean;
}) {
  return (
    <div className="grid content-start gap-2">
      <Label htmlFor={id}>{label}</Label>
      <div className="relative">
        <span aria-hidden="true" className="text-muted-foreground pointer-events-none absolute inset-y-0 left-2.5 flex items-center font-mono text-base/5 md:text-[13px]/5">$</span>
        <Input
          id={id}
          inputMode="decimal"
          autoComplete="off"
          className="pl-6 font-mono tabular-nums"
          value={value}
          disabled={disabled}
          aria-invalid={error ? true : undefined}
          aria-describedby={`${id}-help`}
          onChange={event => onChange(event.target.value.replace(/[ ,]/g, ""))}
        />
      </div>
      {error
        ? <p id={`${id}-help`} role="alert" className="text-destructive text-xs/4">{error}</p>
        : <p id={`${id}-help`} className="text-muted-foreground text-xs/4 text-pretty">{help}</p>}
    </div>
  );
}

interface DialogProps {
  billing: Billing;
  auto: AutoTopUp;
  spend: number | undefined;
  /** The recent spend a day, when there's enough to go by. */
  perDay: number | undefined;
  onOpen(dialog: BillingDialog): void;
  onClose(): void;
  reload(): Promise<void>;
}

function Chain({ charge }: { charge: ChargeNow }) {
  return charge.topUps > 1 ? <> ({charge.topUps} top-ups of <Money usd={charge.eachUsd} />, adding <Money usd={charge.creditAddedUsd} /> of credit)</> : null;
}

function SaveCardDescription({ charge, credit, below, resumes }: {
  charge?: ChargeNow; credit: number; below: number; resumes?: boolean;
}) {
  return <>You'll save a card on Stripe's page. {charge
    ? <>Once it's saved, auto top-up turns {resumes ? "back on" : "on"} and charges it <Money usd={charge.totalUsd} /><Chain charge={charge} />, because your credit (<Money usd={credit} />) is under <Money usd={below} />.</>
    : "Nothing is charged there."}</>;
}

function chargeSentence(credit: number, below: number, charge: ChargeNow, turningOn: boolean, name: string) {
  return <>Your credit (<Money usd={credit} />) is below <Money usd={below} />, so {turningOn ? "turning this on" : "saving"} charges <Money usd={charge.totalUsd} /> to {name} now{charge.topUps > 1 &&
    <>: {charge.topUps} top-ups of <Money usd={charge.eachUsd} /></>}, adding <Money usd={charge.creditAddedUsd} /> of credit.</>;
}

function AmountAboveCap({ cap }: { cap: number }) {
  return <>Auto top-up can't add more than your monthly cap (<Money usd={cap} />) in a month. Lower the amount or raise the cap.</>;
}

/** Turn on auto top-up, or change its two amounts. */
function AutoTopUpDialog({ billing, auto, spend, perDay, onOpen, onClose, reload }: DialogProps) {
  const turningOn = !auto.enabled;
  const card = auto.card;
  // Turning on with no card saves one on Stripe first; the amounts apply once it's saved. Editing never leaves.
  const viaStripe = turningOn && !card;
  const [initial] = useState(() => {
    // Turning it back on keeps the amounts it had; the first time, they come from the recent spend.
    const suggested = suggestedSettings(perDay);
    return { belowUsd: auto.thresholdUsd ?? suggested.belowUsd, amountUsd: auto.amountUsd ?? suggested.amountUsd };
  });
  const [below, setBelow] = useState(String(initial.belowUsd));
  const [add, setAdd] = useState(String(initial.amountUsd));
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | string>();
  /** What the API said saving charges now, when it saw more than this page did. */
  const [asked, setAsked] = useState<{ charge?: ChargeNow; message: string }>();

  const belowUsd = wholeDollars(below);
  const amountUsd = wholeDollars(add);
  const belowOk = belowUsd !== undefined && belowUsd >= 1 && belowUsd <= 1000;
  const credit = billing.balanceUsd;
  const cap = billing.monthlyCapUsd;
  const aboveCap = cap > 0 && amountUsd !== undefined && amountUsd > cap;
  const amountInRange = amountUsd !== undefined && amountUsd >= 5 && amountUsd <= 1000;
  const underThreshold = belowOk && amountUsd !== undefined && amountUsd < belowUsd;
  const minimum = underThreshold ? `$${belowUsd.toLocaleString("en-US")}` : undefined;
  const thresholdHelp = minimum && `Add at least ${minimum}, so one top-up brings your credit back to ${minimum} or more, even from $0.`;
  const amountOk = amountInRange && !aboveCap && !underThreshold;
  const spent = spend ?? 0;
  const name = card ? cardName(card) : "your card";
  // After saving it's on and not paused, unless it's paused now (editing keeps a pause). A charge already under way
  // isn't joined by another.
  const charges = belowOk && amountOk && auto.status !== "paused" && auto.status !== "charging"
    ? chargeNow({ creditUsd: credit, capUsd: cap, spendUsd: spent, monthCreditUsd: auto.monthCreditUsd, belowUsd, amountUsd })
    : undefined;
  const charge = asked ? asked.charge : charges;
  const left = amountOk ? remainingTopUps(cap, spent, credit + inFlightCreditUsd(auto), auto.monthCreditUsd, amountUsd) : 0;

  const helper = (usd: number | undefined, ok: boolean, range: string, warnUnderHalfDay: boolean) => {
    if (!perDay || !ok || usd === undefined) return range;
    const days = usd / perDay;
    if (warnUnderHalfDay && days < 0.5) return `${sentence(spanWords(days))} at your recent spend, little time to fix a declined card.`;
    return `${sentence(spanWords(days))} at your recent spend.`;
  };

  const fieldError = (value: string, ok: boolean, rangeError: string) => {
    if (!checked || ok) return undefined;
    return wholeDollars(value) === undefined && value.includes(".") ? "Use whole dollars, like 50." : rangeError;
  };

  function amountError() {
    const rangeError = fieldError(add, amountInRange, "Enter whole dollars from $5 to $1,000.");
    if (rangeError) return rangeError;
    if (aboveCap) return <AmountAboveCap cap={cap} />;
    if (checked) return thresholdHelp;
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!belowOk || !amountOk) {
      setChecked(true);
      revealFirstInvalid(event.currentTarget);
      return;
    }
    if (cap <= 0) return;
    if (!turningOn && belowUsd === auto.thresholdUsd && amountUsd === auto.amountUsd) {
      onClose();
      return;
    }
    setBusy(true);
    setError(undefined);
    // The console confirms only what this dialog has said: the charge now, or what the API asked about.
    const confirm = charge || asked ? { confirm: true } : {};
    try {
      if (viaStripe) {
        const { url } = await api<{ url: string }>("/v2/billing/card", { body: { autoTopUp: { thresholdUsd: belowUsd, amountUsd }, ...confirm } });
        leaveForStripe(url, billing, true);
        return;
      }
      await api("/v2/billing", {
        method: "PATCH",
        body: { autoTopUp: turningOn ? { enabled: true, thresholdUsd: belowUsd, amountUsd } : { thresholdUsd: belowUsd, amountUsd }, ...confirm },
      });
      await reload();
      onClose();
    } catch (caught) {
      const asking = confirmation(caught);
      if (asking) {
        // Credit or spend moved since this page loaded: show what the API worked out, and let the next click confirm it.
        setAsked({
          charge: asking.chargesNow ? {
            topUps: asking.chargesNow.topUps, eachUsd: chargeUsd(amountUsd), totalUsd: asking.chargesNow.chargeUsd,
            creditAddedUsd: timesUsd(asking.chargesNow.topUps, amountUsd),
          } : undefined,
          message: asking.message,
        });
        void reload();
      } else if (caught instanceof ApiError && caught.code === "amount_above_monthly_cap") {
        setAsked(undefined);
        setError(caught);
        void reload();
      } else {
        setError(messageOf(caught));
      }
      setBusy(false);
    }
  }

  const busyLabel = viaStripe ? "Opening Stripe…" : turningOn ? "Turning on…" : "Saving…";
  const label = viaStripe ? (charge ? `Save card, then charge ${formatUsd(charge.totalUsd)}` : "Continue to Stripe")
    : turningOn ? (charge ? `Turn on and charge ${formatUsd(charge.totalUsd)}` : "Turn on")
      : charge ? `Save and charge ${formatUsd(charge.totalUsd)}` : "Save";

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent mobile="sheet">
        <form onSubmit={submit} className="grid gap-5" noValidate>
          <DialogHeader>
            <DialogTitle>{turningOn ? "Turn on auto top-up" : "Auto top-up"}</DialogTitle>
          </DialogHeader>
          <ErrorAlert error={error instanceof ApiError ? { message: <AmountAboveCap cap={cap} /> } : error} title={turningOn ? "Auto top-up didn't turn on" : "Changes weren't saved"} className="mb-0" />
          <div>
            <div className="grid gap-4 sm:grid-cols-2">
              <DollarField
                id="auto-below"
                label="When credit falls below"
                value={below}
                onChange={value => { setBelow(value); setAsked(undefined); }}
                disabled={busy}
                help={helper(belowUsd, belowOk, "From $1 to $1,000.", true)}
                error={fieldError(below, belowOk, "Enter whole dollars from $1 to $1,000.")}
              />
              <DollarField
                id="auto-add"
                label="Add"
                value={add}
                onChange={value => { setAdd(value); setAsked(undefined); setError(undefined); }}
                disabled={busy}
                help={thresholdHelp ?? helper(amountUsd, amountOk, "From $5 to $1,000.", false)}
                error={amountError()}
              />
            </div>
            <ChargeWarning show={!!charge || !!asked}>
              {charge && belowUsd !== undefined
                ? viaStripe ? <SaveCardDescription charge={charge} credit={credit} below={belowUsd} />
                  : chargeSentence(credit, belowUsd, charge, turningOn, name)
                : asked?.message}
            </ChargeWarning>
            <Reveal show={amountOk}>
              {amountOk && <ChargeBreakdown amountUsd={amountUsd} total="Each charge" />}
            </Reveal>
            <Reveal show={amountOk && (cap <= 0 || left <= 3)}>
              {amountOk && (cap > 0 ? (
                <p className="text-muted-foreground text-[13px]/5 text-pretty">
                  Your <Money usd={cap} /> monthly cap allows {left > 0
                    ? <>{left === 1 ? "1 more top-up" : `up to ${left} more top-ups`} this month: <Money usd={timesUsd(left, amountUsd)} /> of credit, <Money usd={timesUsd(left, chargeUsd(amountUsd))} /> charged with fees.</>
                    : <>no more top-ups this month. They start again {nextMonthStart()}.</>}
                </p>
              ) : (
                <Alert variant="warning">
                  <TriangleAlert />
                  <AlertTitle>Set a monthly cap first</AlertTitle>
                  <AlertDescription>It limits what auto top-up can charge.</AlertDescription>
                  <AlertAction>
                    <Button type="button" size="sm" variant="outline" onClick={() => onOpen("cap")}>Set monthly cap</Button>
                  </AlertAction>
                </Alert>
              ))}
            </Reveal>
            {(!viaStripe || !charge) && <p className="text-muted-foreground pt-4 text-[13px]/5 text-pretty">
              {card
                ? <>Card: <span className="text-foreground">{cardName(card)}</span>, {cardExpired(card, auto) ? "expired" : "expires"} {cardExpiry(card)}</>
                : viaStripe ? <SaveCardDescription credit={credit} below={belowUsd ?? 0} /> : "No card saved."}
            </p>}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy || (amountOk && cap <= 0)}>{busy ? <><Loader2 className="animate-spin" />{busyLabel}</> : label}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type CapChangeKind = "none" | "raise" | "set" | "lower" | "blocks";

/** Change the monthly cap. The block under the field is the confirmation: it says what the new cap does. */
function CapDialog({ billing, spend, perDay, onClose, reload }: Omit<DialogProps, "auto" | "onOpen">) {
  const auto = autoTopUpOf(billing);
  const current = billing.monthlyCapUsd;
  const [value, setValue] = useState(current > 0 ? String(current) : "");
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const next = wholeDollars(value);
  const spent = spend ?? 0;
  const credit = billing.balanceUsd;
  const valid = next !== undefined && next >= 1;
  const changed = next !== current;
  const tooHigh = valid && changed && next > SELF_SERVE_MAX;
  const amount = auto?.amountUsd ?? 0;
  const canTopUp = !!auto?.card && amount > 0 && (auto.status === "on" || auto.status === "charging" || auto.status === "capped");

  let kind: CapChangeKind = "none";
  if (valid && changed && !tooHigh) {
    if (next <= spent) kind = "blocks";
    else if (!current) kind = "set";
    else kind = next > current ? "raise" : "lower";
  }
  const room = valid ? Math.max(0, next - spent) : 0;
  const topUps = valid && canTopUp ? remainingTopUps(next, spent, credit + inFlightCreditUsd(auto), auto.monthCreditUsd, amount) : 0;
  const topUpEffect = topUps > 0
    ? <>add up to {topUps} more {topUps === 1 ? "top-up" : "top-ups"} (<Money usd={timesUsd(topUps, amount)} /> of credit, <Money usd={timesUsd(topUps, chargeUsd(amount))} /> with fees).</>
    : <>add no more top-ups this month.</>;
  const now = new Date();
  const daysToCap = perDay ? room / perDay : undefined;
  const projected = daysToCap !== undefined ? now.getTime() + daysToCap * 86_400_000 : Infinity;
  const withinMonth = projected < Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const soon = daysToCap !== undefined && daysToCap < 1;
  const warning = withinMonth && (kind === "lower" || (kind === "set" && soon));
  const inProgress = auto?.status === "charging" && auto.charging?.sentToStripe
    ? <><Money usd={auto.charging.chargeUsd} /> charge to add <Money usd={auto.charging.amountUsd} /> is already under way and can't be stopped.</>
    : null;
  let topUpNote: ReactNode;
  if (kind === "lower" && inProgress) {
    topUpNote = <> A {inProgress} After it, auto top-up {topUps === 0 ? "won't charge again this month." : <>can {topUpEffect}</>}</>;
  } else if (canTopUp) {
    topUpNote = warning && topUps === 0 && !soon ? " Auto top-up won't charge again this month." : <> Auto top-up can {topUpEffect}</>;
  }

  let consequence: ReactNode;
  if (kind === "blocks") {
    consequence = <>You've spent <Money usd={spent} /> this month, so new runs can't start until {nextMonthStart()} (UTC).
      {inProgress ? <> Auto top-up stops too, but a {inProgress}</> : auto?.enabled && " Auto top-up stops too."}</>;
  } else if (warning) {
    consequence = <>
      {soon
        ? <>At your recent spend, agents reach this cap in {spanWords(daysToCap)}.</>
        : <>At your recent spend you'll reach it around {formatDay(new Date(projected).toISOString().slice(0, 10))}.</>}
      {" "}New runs then can't start until {nextMonthStart()} (UTC).
      {topUpNote}
    </>;
  } else if (kind !== "none") {
    const ending = kind === "lower" ? <>.{topUpNote}</>
      : canTopUp ? <>, and auto top-up can {topUpEffect}</> : ".";
    consequence = <>Your agents can spend up to <Money usd={room} /> more this month{ending}</>;
  }
  const block = consequence && (
    <Alert variant={kind === "blocks" ? "destructive" : warning ? "warning" : "default"}>
      {kind === "blocks" || warning ? <TriangleAlert /> : <Info />}
      <AlertDescription className="text-foreground">{consequence}</AlertDescription>
    </Alert>
  );

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!valid || tooHigh || !changed) {
      setChecked(true);
      revealFirstInvalid(event.currentTarget);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      // The block above the button said what this does, so it's confirmed.
      await api("/v2/billing", { method: "PATCH", body: { monthlyCapUsd: next, confirm: true } });
      await reload();
      onClose();
    } catch (caught) {
      setError(messageOf(caught));
      setBusy(false);
    }
  }

  // With no cap yet, any cap is set, not lowered.
  const label = kind === "raise" ? `Raise to ${formatUsd(next)}`
    : kind === "set" ? `Set to ${formatUsd(next)}`
      : kind === "lower" ? `Lower to ${formatUsd(next)}`
        : kind === "blocks" ? (current === 0 ? "Set and stop new runs" : "Lower and stop new runs") : "Save";
  const fieldError = tooHigh
    ? <>Above $10,000, email <Support />.</>
    : checked && !changed ? "Enter a new cap."
      : checked && !valid ? "Use whole dollars, like 50." : undefined;

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent mobile="sheet">
        <form onSubmit={submit} className="grid gap-5" noValidate>
          <DialogHeader>
            <DialogTitle>Monthly cap</DialogTitle>
            <DialogDescription>
              The most your agents can spend in a calendar month. When spend reaches it, new runs can't start until the 1st (UTC).
            </DialogDescription>
          </DialogHeader>
          <ErrorAlert error={error} title="The monthly cap wasn't changed" className="mb-0" />
          <div>
            <div className="grid gap-2">
              <DollarField id="monthly-cap" label="Monthly cap" value={value} onChange={setValue} disabled={busy} error={fieldError}
                help={current > SELF_SERVE_MAX
                  ? <>camelRun support set this cap. You can lower it here; to go above $10,000 again, email <Support />.</>
                  : <>Whole dollars, $1 to $10,000. For more, email <Support />.</>}
              />
              {capReached(billing, spend) && !changed && <Alert variant="warning">
                <TriangleAlert />
                <AlertDescription>Your agents reached this cap. New runs can't start until {nextMonthStart()} (UTC).</AlertDescription>
              </Alert>}
              <p className="text-muted-foreground text-[13px]/5">
                Spent this month: <Money usd={spent} />
                {perDay !== undefined && <> · recent spend <Money usd={perDay} /> a day</>}
              </p>
            </div>
            <Reveal show={!!block}>{block}</Reveal>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button
              type="submit"
              variant="default"
              disabled={busy}
            >
              {busy ? <><Loader2 className="animate-spin" />Saving…</> : label}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Replace the saved card, or save one: both on Stripe's page, which charges nothing itself. */
function CardDialog({ billing, auto, spend, onClose }: DialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const card = auto.card;
  // Saving a card resumes a pause for a card reason, and that can charge at once.
  const resumes = auto.status === "paused" && !!auto.pausedReason && CARD_PAUSES.has(auto.pausedReason);
  const below = auto.thresholdUsd ?? 0;
  const charge = (resumes || auto.status === "on") && auto.amountUsd
    ? chargeNow({ creditUsd: billing.balanceUsd, capUsd: billing.monthlyCapUsd, spendUsd: spend ?? 0, monthCreditUsd: auto.monthCreditUsd, belowUsd: below, amountUsd: auto.amountUsd })
    : undefined;

  async function go() {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const { url } = await api<{ url: string }>("/v2/billing/card", { body: charge ? { confirm: true } : {} });
      leaveForStripe(url, billing);
    } catch (caught) {
      setError(messageOf(caught));
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent mobile="sheet">
        <DialogHeader>
          <DialogTitle>{card ? "Replace card" : "Add card"}</DialogTitle>
          <DialogDescription>
            <SaveCardDescription charge={charge} credit={billing.balanceUsd} below={below} resumes={resumes} />
          </DialogDescription>
        </DialogHeader>
        <ErrorAlert error={error} title="Stripe didn't open" className="mb-0" />
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button disabled={busy} onClick={() => void go()}>{busy ? "Opening Stripe…" : charge ? <>Save card, then charge <Money usd={charge.totalUsd} /></> : "Continue to Stripe"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Forget the saved card. It's a delete with nothing to fill in, so it asks in an AlertDialog. */
function RemoveCardDialog({ billing, perDay, auto, onClose, reload }: DialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const name = auto.card ? cardName(auto.card) : "the card";

  async function remove() {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await api("/v2/billing/card", { method: "DELETE" });
      await reload();
      onClose();
    } catch (caught) {
      setError(messageOf(caught));
      setBusy(false);
    }
  }

  return (
    <AlertDialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove {name}?</AlertDialogTitle>
          <AlertDialogDescription>
            {auto.status !== "off"
              ? <>Auto top-up turns off too, and you'll add credit yourself.{perDay && <> Your <Money usd={billing.balanceUsd} /> lasts {lasts(billing.balanceUsd / perDay)} at your recent spend.</>}</>
              : "It's no longer saved. You can save a card again any time."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ErrorAlert error={error} title="The card wasn't removed" className="mb-0" />
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
            {busy ? <><Loader2 className="animate-spin" />Removing…</> : "Remove card"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** A card the bank wants approved: one payment on Stripe with the cardholder there confirms it and resumes auto top-up. */
function ConfirmCardDialog({ billing, auto, onClose }: DialogProps) {
  const amountUsd = auto.amountUsd ?? 0;
  const { busy, error, openCheckout, message, label } = useCreditCheckout(amountUsd, true, auto, billing.balanceUsd);

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent mobile="sheet">
        <DialogHeader>
          <DialogTitle>Confirm your card</DialogTitle>
          <DialogDescription>
            Your bank wants you to approve this card. Pay once on Stripe's page; that confirms the card and turns auto top-up back on.
          </DialogDescription>
        </DialogHeader>
        <ErrorAlert error={error} title="Checkout didn't open" className="mb-0" />
        <div>
          <ChargeBreakdown amountUsd={amountUsd} total="Total" />
          <ChargeWarning show={!!message}>{message}</ChargeWarning>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
          <PixelButton disabled={busy} loading={busy} onClick={() => void openCheckout()}>{label}</PixelButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The dialog Billing has open, if it's one of these. Add credit is the page's own. */
export function BillingDialogs({ dialog, ...props }: Omit<DialogProps, "auto"> & { dialog: BillingDialog | undefined }) {
  const auto = autoTopUpOf(props.billing);
  if (dialog === "cap" && props.billing.monthlyCapControl?.selfServe) return <CapDialog {...props} />;
  if (!auto || !props.billing.monthlyCapControl?.selfServe) return null;
  if (dialog === "auto") return <AutoTopUpDialog {...props} auto={auto} />;
  if (dialog === "card") return <CardDialog {...props} auto={auto} />;
  if (dialog === "remove" && auto.card) return <RemoveCardDialog {...props} auto={auto} />;
  if (dialog === "confirm" && auto.card && auto.amountUsd && auto.pausedReason === "authentication_required") {
    return <ConfirmCardDialog {...props} auto={auto} />;
  }
  return null;
}
