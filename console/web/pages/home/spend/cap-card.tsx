import { lasts } from "@/components/billing-banner";
import type { ReactNode } from "react";
import { InlineLink } from "@/components/obs/inline-link";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatSpend } from "@/lib/time-words";
import type { CapView, Read } from "../usage/model";
import { LoadError } from "../usage/states";
import { Defined } from "../usage/obs-table";

const BILLING = "settings/billing";
const day = 86_400_000;
const utcDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const localDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const utcMonth = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" });
/** Whole dollars, for the cap (a setting) and for estimates, which shouldn't look more exact than they are. */
const dollars = (n: number) => formatSpend(Math.round(n)).replace(/\.00$/, "");
const aboutTen = (n: number) => dollars(Math.round(n / 10) * 10);
/** "Dec 7–13", or "Nov 30–Dec 6" across a month, for UTC ledger days. */
function utcSpan(first: string, last: string) {
  const start = Date.parse(first), end = Date.parse(last);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const a = utcDate.format(start);
  if (first === last) return a;
  const b = utcDate.format(end);
  return a.slice(0, 3) === b.slice(0, 3) ? `${a}–${b.slice(4)}` : `${a}–${b}`;
}

function Fact({ label, sub, value, note }: { label: ReactNode; sub?: ReactNode; value: ReactNode; note?: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-t py-3 text-[13px]/5 first:border-t-0">
      <div className="flex min-w-0 flex-col">
        <span>{label}</span>
        {sub && <span className="text-muted-foreground">{sub}</span>}
      </div>
      <div className="flex flex-col items-end text-right">
        <span className="font-medium tabular-nums">{value}</span>
        {note && <span className="text-muted-foreground">{note}</span>}
      </div>
    </div>
  );
}

/** Used in ink, the rest of the month at this pace hatched, the cap at the end. */
function Meter({ used, projected }: { used: number; projected: number | null }) {
  const at = (n: number) => `${Math.min(100, Math.max(0, n * 100))}%`;
  return (
    <div aria-hidden="true" className="relative mt-4 h-2.5 bg-[var(--border)]">
      {projected != null && projected > used && (
        <div className="absolute inset-y-0" style={{
          left: at(used), width: `calc(${at(projected)} - ${at(used)})`,
          backgroundImage: "repeating-linear-gradient(135deg, var(--muted-foreground) 0 1px, transparent 1px 4px)",
        }} />
      )}
      <div className="bg-foreground absolute inset-y-0 left-0" style={{ width: at(used) }} />
      <div className="bg-foreground absolute -inset-y-1 right-0 w-px" />
    </div>
  );
}

/** Spend this month against the monthly cap, where it's heading at the recent pace, and how long credit lasts. */
export function CapCard({ cap, agent, now = Date.now() }: { cap: Read<CapView>; agent?: string; now?: number }) {
  if (!Number.isFinite(+new Date(now))) now = Date.now();
  const data = cap.data;
  const limit = data?.monthlyCapUsd ?? null;
  const spent = data?.monthSpendUsd ?? 0;
  const pace = data?.pace ?? null;
  const projectedUsd = data?.projectedUsd ?? null;
  const reached = limit != null && spent >= limit;
  const daysTo = (amount: number) => (pace && pace.perDayUsd > 0 ? amount / pace.perDayUsd : null);
  const reachesIn = limit != null && !reached ? daysTo(limit - spent) : null;
  const reachesAt = reachesIn === null ? NaN : +new Date(now + reachesIn * day);
  const overPace = projectedUsd != null && limit != null && projectedUsd > limit && Number.isFinite(reachesAt);
  const close = projectedUsd != null && limit != null && !overPace && projectedUsd >= limit * 0.98;
  // The action says what it does: raise the cap when it's close or will be reached, set one when there's none.
  const action = !data ? undefined : limit == null ? "Set a cap" : reached || overPace || close ? "Raise cap" : "Edit cap";
  const header = (
    <div className="flex items-start justify-between gap-3">
      <h2 className="flex items-center gap-2 text-[15px]/[22px] font-semibold">
        Monthly cap
        {agent && (
          <Tooltip>
            <TooltipTrigger render={<span tabIndex={0} className="text-muted-foreground border px-1.5 text-xs/5 font-normal outline-none focus-visible:ring-2 focus-visible:ring-ring" />}>
              Account-wide
            </TooltipTrigger>
            <TooltipContent>The cap and credit cover every agent on your account, not just {agent}.</TooltipContent>
          </Tooltip>
        )}
      </h2>
      {action && <span className="text-[13px]/5"><InlineLink to={BILLING}>{action}</InlineLink></span>}
    </div>
  );
  if (cap.error) {
    return <Card className="gap-4 px-5">{header}<LoadError what="Your monthly spend" error={cap.error} onRetry={cap.reload} /></Card>;
  }
  if (!data) {
    return (
      <Card className="gap-4 px-5" aria-busy="true">
        {header}
        <Skeleton className="h-8 w-40 rounded-none" />
        <Skeleton className="h-2.5 w-full rounded-none" />
        <Skeleton className="h-24 w-full rounded-none" />
      </Card>
    );
  }
  const { balanceUsd, starterCreditUsd, autoTopUp, creditDays } = data;
  const monthEndsAt = Number.isFinite(+new Date(data.monthEndsAt)) && data.monthEndsAt > now
    ? data.monthEndsAt : Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() + 1, 1);
  const lastDay = utcDate.format(monthEndsAt - 1);
  const month = utcMonth.format(now);
  // Whole dollars across the card (mock F): the cap is a round setting and the forecast is an estimate.
  const used = Math.round(spent);
  const onStarter = balanceUsd <= 0 && starterCreditUsd > 0;
  const credit = onStarter ? starterCreditUsd : balanceUsd;
  const paceDays = pace && utcSpan(pace.firstDay, pace.lastDay);
  return (
    <Card className="gap-0 px-5">
      {header}
      <div className="mt-4 flex flex-col gap-0.5">
        <span className="text-muted-foreground text-[13px]/5">{month} so far</span>
        <span className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-2xl/8 font-medium tabular-nums">{dollars(used)}</span>
          <span className="text-muted-foreground text-[13px]/5">
            {limit != null
              ? <>of your {dollars(limit)} <Defined tip={`When this month's spend reaches the cap, new runs stop until ${utcDate.format(monthEndsAt)}. You can raise it in Billing.`}>cap</Defined></>
              : "No monthly cap is set"}
          </span>
        </span>
      </div>
      {limit != null && (
        <>
          <Meter used={spent / limit} projected={projectedUsd != null ? projectedUsd / limit : null} />
          <div className="text-muted-foreground mt-1.5 flex justify-between text-xs/4 tabular-nums"><span>$0</span><span>{dollars(limit)}</span></div>
          {(spent > 0 || projectedUsd != null) && (
            <div className="text-muted-foreground mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs/4">
              <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="bg-foreground size-2" />Used by {localDate.format(now)}</span>
              {projectedUsd != null && !reached && (
                <span className="inline-flex items-center gap-1.5">
                  <span aria-hidden="true" className="size-2 border border-[var(--muted-foreground)]" style={{ backgroundImage: "repeating-linear-gradient(135deg, var(--muted-foreground) 0 1px, transparent 1px 3px)" }} />
                  Expected by {lastDay}
                </span>
              )}
            </div>
          )}
        </>
      )}
      {(reached || (paceDays && projectedUsd != null)) && (
        <p className="mt-4 text-[13px]/5 text-pretty">
          {reached ? <>
            <span className="font-medium">You've reached your cap.</span> New runs can't start until {utcDate.format(monthEndsAt)}.
          </> : overPace ? <>
            At {paceDays}'s pace of {dollars(pace!.perDayUsd)} a day, <span className="font-medium">spend reaches your cap
            around {localDate.format(reachesAt)}</span>. New runs then stop until {utcDate.format(monthEndsAt)}.
          </> : <>
            At {paceDays}'s pace of {dollars(pace!.perDayUsd)} a day, spend reaches about {aboutTen(projectedUsd!)} by {lastDay}
            {close ? <>, <span className="font-medium">just under your cap</span>. If it reaches the cap, new runs stop until {utcDate.format(monthEndsAt)}.</> : "."}
          </>}
        </p>
      )}
      <div className="mt-3">
        {limit != null && !reached && <Fact label="Left under the cap" value={dollars(limit - used)} />}
        <Fact label={onStarter ? "Starter credit" : "Prepaid credit"} sub={dollars(credit)}
          value={autoTopUp && !onStarter ? "Tops up automatically" : creditDays != null && creditDays > 0 ? `Lasts ${lasts(creditDays)}` : undefined}
          note={autoTopUp && !onStarter
            ? `Adds ${dollars(autoTopUp.amountUsd)} when it falls below ${dollars(autoTopUp.thresholdUsd)}`
            : <InlineLink to={BILLING}>Add credit</InlineLink>} />
      </div>
    </Card>
  );
}
