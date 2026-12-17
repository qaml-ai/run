import type { ReactNode } from "react";
import { InlineLink } from "@/components/obs/inline-link";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatSpend } from "@/lib/time-words";
import type { CapView, Read } from "../usage/model";
import { LoadError } from "../usage/states";

const BILLING = "settings/billing";
const day = 86_400_000;
const utcDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const localDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const utcMonth = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" });
/** Whole dollars, for the cap (a setting) and for estimates, which shouldn't look more exact than they are. */
const dollars = (n: number) => formatSpend(n).replace(/\.\d\d$/, "");
const aboutTen = (n: number) => dollars(Math.round(n / 10) * 10);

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
  const data = cap.data;
  const header = (
    <div className="flex items-start justify-between gap-3">
      <h2 className="flex items-center gap-2 text-[15px]/[22px] font-semibold">
        Monthly cap
        {agent && (
          <Tooltip>
            <TooltipTrigger render={<span className="text-muted-foreground border px-1.5 text-xs/5 font-normal" />}>
              Account-wide
            </TooltipTrigger>
            <TooltipContent>The cap and credit cover every agent on your account, not just {agent}.</TooltipContent>
          </Tooltip>
        )}
      </h2>
      <span className="text-[13px]/5"><InlineLink to={BILLING}>{data?.monthlyCapUsd ? "Edit" : "Set a cap"}</InlineLink></span>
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
  const { monthSpendUsd: spent, monthlyCapUsd: limit, balanceUsd, autoTopUp, pace, projectedUsd, monthEndsAt } = data;
  const lastDay = utcDate.format(monthEndsAt - 1);
  const month = utcMonth.format(now);
  const reached = limit != null && spent >= limit;
  const daysTo = (amount: number) => (pace && pace.perDayUsd > 0 ? amount / pace.perDayUsd : null);
  const reachesIn = limit != null && !reached ? daysTo(limit - spent) : null;
  const overPace = projectedUsd != null && limit != null && projectedUsd > limit && reachesIn != null;
  const close = projectedUsd != null && limit != null && !overPace && projectedUsd >= limit * 0.98;
  const lasts = daysTo(balanceUsd);
  const paceLabel = pace && (pace.days === 7 ? "At the last 7 full days' pace" : `At the last ${pace.days} full days' pace`);
  return (
    <Card className="gap-0 px-5">
      {header}
      <div className="mt-4 flex flex-col gap-0.5">
        <span className="text-muted-foreground text-[13px]/5">{month} so far</span>
        <span className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-2xl/8 font-medium tabular-nums">{formatSpend(spent)}</span>
          <span className="text-muted-foreground text-[13px]/5">{limit != null ? `of your ${dollars(limit)} cap` : "No monthly cap is set"}</span>
        </span>
      </div>
      {limit != null && (
        <>
          <Meter used={spent / limit} projected={projectedUsd != null ? projectedUsd / limit : null} />
          <div className="text-muted-foreground mt-1.5 flex justify-between text-xs/4 tabular-nums"><span>$0</span><span>{dollars(limit)}</span></div>
          <div className="text-muted-foreground mt-3 flex flex-col gap-1 text-xs/4">
            <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="bg-foreground size-2" />Used by {localDate.format(now)}</span>
            {projectedUsd != null && (
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className="size-2 border border-[var(--muted-foreground)]" style={{ backgroundImage: "repeating-linear-gradient(135deg, var(--muted-foreground) 0 1px, transparent 1px 3px)" }} />
                Expected by {lastDay} at this pace
              </span>
            )}
          </div>
        </>
      )}
      <div className="mt-3">
        {limit != null && (
          <Fact label="Left this month" value={reached ? "None" : formatSpend(limit - spent)}
            note={reached ? `New runs can't start until ${utcDate.format(monthEndsAt)}` : undefined} />
        )}
        {pace && projectedUsd != null && !reached && (
          <Fact label={paceLabel} sub={`${dollars(pace.perDayUsd)} a day`}
            value={overPace ? `Reaches the cap around ${localDate.format(now + reachesIn! * day)}` : `About ${aboutTen(projectedUsd)} by ${lastDay}`}
            note={overPace ? "New runs stop at the cap" : close ? "Close to your cap" : undefined} />
        )}
        <Fact label="Prepaid credit" sub={formatSpend(balanceUsd)}
          value={autoTopUp ? "Tops up automatically" : lasts != null ? `Lasts to about ${localDate.format(now + lasts * day)}` : undefined}
          note={autoTopUp
            ? `Adds ${dollars(autoTopUp.amountUsd)} when it falls below ${dollars(autoTopUp.thresholdUsd)}`
            : <InlineLink to={BILLING}>Add credit</InlineLink>} />
      </div>
    </Card>
  );
}
