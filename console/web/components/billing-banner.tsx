import { useEffect, useState } from "react";
import { Money } from "@/components/money";
import { ChevronRight, Info, Loader2, TriangleAlert } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import { type AutoTopUp, type AutoTopUpOff, type AutoTopUpPause, type Billing } from "@/lib/api";
import { autoTopUpOf, capReached, cardName, nextMonthStart, PAUSES } from "@/lib/billing";
import { formatUsd } from "@/lib/format";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";

/** Under $2 credit is low whatever the spend; at $0 agents on included models stop. */
const LOW_USD = 2;
/** Starter credit is low under 20 cents whatever the spend. */
export const STARTER_LOW_USD = 0.2;
/** Credit that lasts less than this many days at the recent spend is low too. */
export const LOW_DAYS = 7;
/** The one model starter credit pays for when the API doesn't name it. */
export const STARTER_MODEL = "azure/gpt-6-luna";

/** The recent spend is the average over at most this many full UTC days before today... */
const RATE_DAYS = 7;
/** ...and only once spending began at least this many full days ago: before that, it's too early to tell. */
const RATE_MIN_DAYS = 3;
const DAY_MS = 86_400_000;

/** Free credit for the running time of agents that use the account's own model key (GET /v2/billing). */
const infraCredit = (billing: Billing) => Math.max(0, billing.infraCreditUsd ?? 0);

/** A new account's starter credit: it pays for agents on one model only (`starterCreditModel`). */
export const starterCredit = (billing: Billing) => Math.max(0, billing.starterCreditUsd ?? 0);

/** No credit of its own yet, but starter credit left: agents on the starter model still run, and that's the figure to show. */
export const onStarterCredit = (billing: Billing) => billing.balanceUsd <= 0 && starterCredit(billing) > 0;

/**
 * How fast credit is going, from the day-by-model spend GET /v2/billing already returns (`usage`, its last 30 days), so
 * the shell's one billing read is enough:
 * - `none`: nothing spent in that time;
 * - `early`: spending began less than three full days ago, too soon to call a rate;
 * - `quiet`: nothing spent over the days the rate would cover;
 * - `rate`: the average a day over the last `days` full UTC days (seven, or fewer since spending began).
 * Today is left out: it's only part of a day.
 */
export type SpendRate =
  | { kind: "none" }
  | { kind: "early" }
  | { kind: "quiet"; days: number }
  | { kind: "rate"; days: number; perDayUsd: number };

const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

export function spendRate(usage: Billing["usage"] | undefined, now = Date.now()): SpendRate {
  const spent = (usage ?? []).filter(row => row.costUsd > 0);
  if (!spent.length) return { kind: "none" };
  const today = utcDay(now);
  const first = spent.reduce((earliest, row) => (row.day < earliest ? row.day : earliest), today);
  const since = Math.round((Date.parse(today) - Date.parse(first)) / DAY_MS);
  if (since < RATE_MIN_DAYS) return { kind: "early" };
  const days = Math.min(RATE_DAYS, since);
  const from = utcDay(Date.parse(today) - days * DAY_MS);
  const total = spent.filter(row => row.day >= from && row.day < today).reduce((sum, row) => sum + row.costUsd, 0);
  return total > 0 ? { kind: "rate", days, perDayUsd: total / days } : { kind: "quiet", days };
}

/** A rough length of time, for how long credit lasts: "less than a day", "about 5 days", "about 3 weeks", "over a year". */
export function lasts(days: number): string {
  if (days < 1) return "less than a day";
  const whole = Math.round(days);
  if (whole <= 1) return "about a day";
  if (whole < 14) return `about ${whole} days`;
  if (whole < 60) return `about ${Math.round(whole / 7)} weeks`;
  if (whole < 365) return `about ${Math.round(whole / 30)} months`;
  return "over a year";
}

/**
 * The spend that comes out of the credit shown. Starter credit pays for its one model first: on starter credit only
 * that model's spend counts, and with credit of your own and starter credit left, that model's spend doesn't.
 */
export function creditUsage(billing: Billing): Billing["usage"] {
  const left = starterCredit(billing);
  if (!left) return billing.usage;
  const model = billing.starterCreditModel ?? STARTER_MODEL;
  const onStarter = onStarterCredit(billing);
  return billing.usage?.filter(row => (row.model === model) === onStarter);
}

/** How many days `amount` lasts at the recent spend, when there is one to go by. */
export function daysLeft(billing: Billing, amount: number, now = Date.now()): number | undefined {
  const rate = spendRate(creditUsage(billing), now);
  return rate.kind === "rate" ? amount / rate.perDayUsd : undefined;
}

/**
 * Whether the account's own credit refills before it runs out, so it's never called low (the sidebar's "· low",
 * Billing's "Running low"): auto top-up is on or charging. Capped and paused don't refill, so they can be low.
 */
export const refillsItself = (billing: Billing) => {
  const status = autoTopUpOf(billing)?.status;
  return status === "on" || status === "charging";
};

type CreditState = "ok" | "low" | "empty";
/**
 * Empty at $0 (unless starter credit is left). Low under a floor ($2, or 20 cents of starter credit), or when the
 * credit shown lasts less than a week at the recent spend: a fast spend makes it low sooner, a slow one never later.
 * Credit that refills itself is never low.
 */
export function creditState(billing: Billing, now = Date.now()): CreditState {
  if (capReached(billing)) return "ok";
  const starter = onStarterCredit(billing);
  if (!starter && billing.balanceUsd <= 0) return "empty";
  if (!starter && refillsItself(billing)) return "ok";
  const amount = starter ? starterCredit(billing) : billing.balanceUsd;
  const underFloor = starter ? amount <= STARTER_LOW_USD : amount < LOW_USD;
  const days = daysLeft(billing, amount, now);
  return underFloor || (days !== undefined && days < LOW_DAYS) ? "low" : "ok";
}

/** The credit the sidebar shows: starter credit while an account runs on it, otherwise its own. */
const shown = (billing: Billing) =>
  onStarterCredit(billing) ? { label: "Starter credit", amount: starterCredit(billing) } : { label: "Credit", amount: billing.balanceUsd };

/**
 * The red pixel: low credit, or none left with nothing else to run on. An empty balance with free credit
 * for your own model key is calmer: agents on that key still run.
 */
const warns = (billing: Billing) => {
  if (autoTopUpOf(billing)?.status === "charging") return false;
  const state = creditState(billing);
  return state === "low" || (state === "empty" && infraCredit(billing) === 0);
};

const Pixel = () => <span aria-hidden="true" className="bg-destructive size-1.5 shrink-0" />;

/**
 * The sidebar's credit row: one line that links to Settings › Billing, in every state. At $0 it keeps its red pixel
 * and no button of its own: the out-of-credit notice at the top of the page is the one place that says Add credit.
 */
export function CreditRow({ billing }: { billing?: Billing }) {
  if (!billing) {
    return <div className="flex h-8 items-center px-2.5 text-[13px]"><span className="text-muted-foreground">Credit</span></div>;
  }
  const state = creditState(billing);
  const credit = shown(billing);
  return (
    <Link
      to="settings/billing"
      className="hover:bg-muted focus-visible:ring-ring flex h-8 items-center gap-2 pr-1.5 pl-2.5 text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset"
    >
      <span className="text-muted-foreground">{credit.label}</span>
      <span className="ml-auto flex items-center gap-1.5 font-mono tabular-nums">
        {warns(billing) && <Pixel />}
        {formatUsd(credit.amount)}
        {state === "low" && <span className="text-muted-foreground font-sans">· low</span>}
      </span>
      <ChevronRight aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
    </Link>
  );
}

/** The mobile top bar's credit chip: the figure, with the red pixel when it needs attention. */
export function CreditChip({ billing }: { billing?: Billing }) {
  if (!billing) return null;
  const state = creditState(billing);
  const credit = shown(billing);
  return (
    <Link
      to="settings/billing"
      aria-label={`${credit.label} ${formatUsd(credit.amount)}${state === "low" ? ", low" : ""}`}
      className="border-border hover:bg-muted focus-visible:ring-ring flex h-8 items-center gap-1.5 border px-2.5 font-mono text-[13px] tabular-nums outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      {warns(billing) && <Pixel />}
      <span className="text-muted-foreground font-sans">{credit.label}</span>
      {formatUsd(credit.amount)}
    </Link>
  );
}

/** Where each pause's fix lives on Billing, as the banner's first button; Add credit follows unless it's the fix. */
const OPEN_BILLING = { label: "Open Billing", to: "settings/billing#auto-top-up" };
const PAUSE_FIX: Record<AutoTopUpPause, { label: string; to: string }> = {
  card_declined: OPEN_BILLING,
  insufficient_funds: OPEN_BILLING,
  card_expired: { label: "Replace card", to: "settings/billing?card=replace" },
  card_missing: { label: "Add card", to: "settings/billing?card=replace" },
  authentication_required: { label: "Confirm card", to: "settings/billing?card=confirm" },
  no_cap: { label: "Set monthly cap", to: "settings/billing?cap=change" },
  needs_review: OPEN_BILLING,
};

function PauseActions({ reason }: { reason: AutoTopUpPause }) {
  const fix = PAUSE_FIX[reason];
  return (
    <AlertAction>
      <Link to={fix.to} className={cn(buttonVariants({ size: "sm" }))}>{fix.label}</Link>
      {reason !== "needs_review" && <Link to="settings/billing?add=credit" className={cn(buttonVariants({ size: "sm", variant: "outline" }))}>
        Add credit
      </Link>}
    </AlertAction>
  );
}

const OFF_REASON: Partial<Record<AutoTopUpOff, string>> = {
  dispute: "It was turned off after a card dispute, and the card was removed",
  refund: "It was turned off after an auto top-up charge was refunded",
  support: "camelRun support turned it off",
  api_key: "It was turned off with an API key",
};

export function ChargingMessage({ auto, shell = false }: { auto: AutoTopUp; shell?: boolean }) {
  const [firstSeen] = useState(Date.now);
  const since = auto.charging?.since ?? firstSeen;
  const [elapsedSince, setElapsedSince] = useState<number>();
  useEffect(() => {
    const timer = setTimeout(() => setElapsedSince(since), Math.max(0, since + 60_000 - Date.now()));
    return () => clearTimeout(timer);
  }, [since]);
  return <>Auto top-up is charging {auto.card ? cardName(auto.card) : "your card"} <Money usd={auto.charging?.chargeUsd ?? auto.chargeUsd} /> to add <Money usd={auto.charging?.amountUsd ?? auto.amountUsd} /> of credit.
    New runs on included models can't start until it lands.{shell && " You don't need to add credit."}
    {(elapsedSince === since || Date.now() - since >= 60_000) && " This is taking longer than usual; if it fails, Billing says why."}</>;
}

/** One notice in the shell. Billing shows these states alongside their controls. */
export function BalanceAlert({ billing, hide, hideEmpty }: {
  billing?: Billing;
  hide?: boolean;
  /** Leave out the out-of-credit notice only: Get started's step 1 says it beside its disabled Send. */
  hideEmpty?: boolean;
}) {
  if (!billing || hide) return null;
  const auto = autoTopUpOf(billing);
  const paused = auto?.status === "paused" ? auto.pausedReason : undefined;
  const empty = billing.balanceUsd <= 0;
  const infra = infraCredit(billing);
  if (capReached(billing)) {
    return (
      <Alert variant="warning" className="mb-6">
        <TriangleAlert />
        <AlertTitle>Monthly cap reached</AlertTitle>
        <AlertDescription>Your <Money usd={billing.monthlyCapUsd} /> monthly cap is reached. New runs on included models can't start until {nextMonthStart()} (UTC). To keep going now, raise it.</AlertDescription>
        <AlertAction>
          <Link to="settings/billing?cap=change" className={cn(buttonVariants({ size: "sm" }))}>Raise monthly cap</Link>
        </AlertAction>
      </Alert>
    );
  }
  if (paused) {
    if (empty && hideEmpty && !onStarterCredit(billing)) return null;
    const outOfCredit = empty && !onStarterCredit(billing) && paused !== "needs_review";
    const under = auto?.thresholdUsd != null && billing.balanceUsd < auto.thresholdUsd;
    return (
      <Alert variant={empty ? "destructive" : "warning"} className="mb-6">
        <TriangleAlert />
        <AlertTitle>{outOfCredit ? (infra > 0 ? "Included models need credit" : "You're out of credit") : "Auto top-up is paused"}</AlertTitle>
        <AlertDescription>
          {paused === "needs_review"
            ? "camelRun support is checking your last auto top-up charge. Nothing more is charged until then."
            : outOfCredit ? <>Auto top-up is paused: {PAUSES[paused].clause}. Agents on included models can't run until you fix it or add credit.</>
              : under ? <>{PAUSES[paused].banner}, and your credit is down to <Money usd={billing.balanceUsd} />. Agents on included models stop when it runs out.</>
                : <>{PAUSES[paused].banner}. Auto top-up won't add credit until you fix it.</>}
        </AlertDescription>
        <PauseActions reason={paused} />
      </Alert>
    );
  }
  const offReason = auto?.status === "off" && auto.offReason && OFF_REASON[auto.offReason];
  if (offReason && auto.thresholdUsd != null && billing.balanceUsd < auto.thresholdUsd) {
    return (
      <Alert variant="warning" className="mb-6">
        <TriangleAlert />
        <AlertTitle>Auto top-up is off</AlertTitle>
        <AlertDescription>{offReason}. Your credit is down to <Money usd={billing.balanceUsd} />.</AlertDescription>
        <AlertAction><Link to={OPEN_BILLING.to} className={cn(buttonVariants({ size: "sm" }))}>{OPEN_BILLING.label}</Link></AlertAction>
      </Alert>
    );
  }
  if (onStarterCredit(billing)) {
    // Starter credit still pays for its one model: quiet until it runs low (nearly spent, or going fast).
    if (creditState(billing) !== "low") return null;
    const days = daysLeft(billing, starterCredit(billing));
    return (
      <Alert variant="warning" className="mb-6">
        <Info />
        <AlertTitle>Your starter credit is running low</AlertTitle>
        <AlertDescription>
          <Money usd={starterCredit(billing)} /> left for agents on{" "}
          <span className="font-mono">{billing.starterCreditModel ?? STARTER_MODEL}</span>
          {days !== undefined && <>, {lasts(days)} at your recent spend</>}. Add credit to keep them running and use every
          included model.
        </AlertDescription>
        <AlertAction>
          <Link to="settings/billing?add=credit" className={cn(buttonVariants({ size: "sm" }))}>
            Add credit
          </Link>
        </AlertAction>
      </Alert>
    );
  }
  if (!empty || hideEmpty) return null;
  if (auto?.status === "charging") {
    return (
      <Alert className="mb-6">
        <Loader2 className="motion-safe:animate-spin" />
        <AlertTitle>Adding credit</AlertTitle>
        <AlertDescription><ChargingMessage auto={auto} shell /></AlertDescription>
      </Alert>
    );
  }
  return (
    // No credit at all is an error (red). With free credit for your own model key, agents on it still run: a warning.
    <Alert variant={infra > 0 ? "warning" : "destructive"} className="mb-6">
      {infra > 0 ? <Info /> : <TriangleAlert />}
      <AlertTitle>{infra > 0 ? "Included models need credit" : "You're out of credit"}</AlertTitle>
      <AlertDescription>
        {infra > 0
          ? <>You also have <Money usd={infra} /> of free credit for agents that use your own model key.</>
          : "Agents on included models can't run until you add more."}
      </AlertDescription>
      <AlertAction>
        <Link to="settings/billing?add=credit" className={cn(buttonVariants({ size: "sm" }))}>
          Add credit
        </Link>
        <Link to="settings/models" className={cn(buttonVariants({ size: "sm", variant: "outline" }))}>
          {infra > 0 ? "Add a model key" : "Use your own model key"}
        </Link>
      </AlertAction>
    </Alert>
  );
}
