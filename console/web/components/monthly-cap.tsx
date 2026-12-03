import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Info, Loader2, TriangleAlert } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { daysLeft, lasts, onStarterCredit, spendRate, starterCredit } from "@/components/billing-banner";
import { ErrorAlert } from "@/components/common";
import { InfoTip } from "@/components/info-tip";
import { Money } from "@/components/money";
import { RelativeTime } from "@/components/relative-time";
import { SettingsRow, SettingsRows, SettingsSection } from "@/components/settings-section";
import { StatusBadge } from "@/components/status";
import { api, type Billing, type CapChange } from "@/lib/api";
import { capReached, nextMonthStart, wholeDollars } from "@/lib/billing";
import { revealFirstInvalid } from "@/lib/focus";
import { formatDay, formatUsd } from "@/lib/format";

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

/** A row's value: the fact in ink, a muted second line under it. */
function Value({ first, second }: { first: ReactNode; second?: ReactNode }) {
  return (
    <span className="grid gap-0.5">
      <span className="text-foreground flex flex-wrap items-center gap-x-2 gap-y-1">{first}</span>
      {second && <span>{second}</span>}
    </span>
  );
}

function Changed({ change }: { change: CapChange }) {
  const who = change.by === "console" ? "you"
    : change.by === "support" ? "camelRun support"
      : change.keyPrefix ? <>an API key (<span className="font-mono">{`…${change.keyPrefix.replace(/(\.\.\.|…)$/, "").slice(-4)}`}</span>)</> : "an API key";
  return <>Changed by {who} <RelativeTime value={change.at} /></>;
}

function CapRow({ billing, spend, onChange }: { billing: Billing; spend: number | undefined; onChange(): void }) {
  const control = billing.monthlyCapControl;
  const cap = billing.monthlyCapUsd;
  const reached = capReached(billing, spend);
  const label = (
    <>
      Monthly cap
      {control?.selfServe ? (
        <InfoTip label="About the monthly cap" docs="pricing">
          When this month's spend reaches the cap, new runs can't start until the 1st (UTC). API keys that can change
          billing can lower it; only the console can raise it.
        </InfoTip>
      ) : (
        <InfoTip label="About the monthly cap">
          camelRun manages this account's billing, so camelRun support sets its cap.
        </InfoTip>
      )}
    </>
  );
  const spent = spend === undefined ? <Skeleton className="inline-block h-3.5 w-16" /> : <Money usd={spend} />;
  const over = spend !== undefined && cap > 0 && spend > cap;
  const value = (
    <Value
      first={<>
        <span>
          {cap <= 0 ? <>No monthly cap · {spent} spent this month</>
            : over ? <>{spent} spent this month · <Money usd={cap} /> cap</>
              : <>{spent} of <Money usd={cap} /> spent this month</>}
        </span>
        {reached && <StatusBadge tone="attention">Reached</StatusBadge>}
      </>}
      second={control?.selfServe === false
        ? <>Managed by camelRun. To change it, email <Support />.</>
        : (reached || control?.lastChange) && <>
          {reached && `New runs can't start until ${nextMonthStart()} (UTC)`}
          {reached && control?.lastChange && " · "}
          {control?.lastChange && <Changed change={control.lastChange} />}
        </>}
    />
  );
  if (!control?.selfServe) return <SettingsRow label={label}>{value}</SettingsRow>;
  return (
    <SettingsRow label={label} action>
      {value}
      {/* On phones the button sits under the value, whatever the value's length. */}
      <div className="flex flex-wrap gap-2 max-sm:basis-full">
        <Button variant={reached ? "default" : "outline"} onClick={onChange}>{reached ? "Raise cap" : cap > 0 ? "Change" : "Set cap"}</Button>
      </div>
    </SettingsRow>
  );
}

/**
 * The monthly cap, in its own section under Credit, when the server reports `monthlyCapControl`. A self-serve account
 * changes it here; camelRun-managed billing shows it read-only. Older servers leave the field out, and then the cap
 * stays in the Credit card's footer as before.
 */
export function MonthlyCapSection({ billing, spend, reload }: { billing: Billing; spend: number | undefined; reload(): Promise<void> }) {
  const [changing, setChanging] = useState(false);
  const control = billing.monthlyCapControl;
  if (!control) return null;
  return (
    <SettingsSection
      title="Spending"
      description={control.selfServe ? "Set the most your agents can spend in a month." : "The most your agents can spend in a month."}
    >
      <SettingsRows>
        <CapRow billing={billing} spend={spend} onChange={() => setChanging(true)} />
      </SettingsRows>
      {changing && <CapDialog billing={billing} spend={spend} onClose={() => setChanging(false)} reload={reload} />}
    </SettingsSection>
  );
}

// ---------------------------------------------------------------- the dialog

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


type CapChangeKind = "none" | "raise" | "set" | "lower";

const DAY_MS = 86_400_000;

/**
 * Change the monthly cap. The block under the field is the confirmation: it says what the new cap does, when agents
 * reach it at the recent spend, and whether credit runs out first. The API checks the same numbers again when it saves.
 */
function CapDialog({ billing, spend, onClose, reload }: {
  billing: Billing; spend: number | undefined; onClose(): void; reload(): Promise<void>;
}) {
  const current = billing.monthlyCapUsd;
  const [value, setValue] = useState(current > 0 ? String(current) : "");
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [edited, setEdited] = useState(false);
  // The page may have been open a while: read this month's spend again so the block below is current.
  useEffect(() => { void reload(); }, [reload]);
  // Until it's edited, the field follows the cap that reload brings (it may have changed elsewhere).
  useEffect(() => {
    if (!edited) setValue(current > 0 ? String(current) : "");
  }, [current, edited]);

  // The cap counts every dollar spent, so its rate does too (not only what credit paid for).
  const rate = spendRate(billing.usage);
  const perDay = rate.kind === "rate" ? rate.perDayUsd : undefined;
  const creditUsd = onStarterCredit(billing) ? starterCredit(billing) : billing.balanceUsd;
  const creditDays = daysLeft(billing, creditUsd);
  const spent = spend ?? 0;
  const reached = capReached(billing, spend);
  const next = wholeDollars(value);
  const empty = value.trim() === "";
  const valid = next !== undefined && next >= 1;
  const changed = valid && next !== current;
  const tooHigh = changed && next > SELF_SERVE_MAX;
  const fromSupport = current > SELF_SERVE_MAX;

  let kind: CapChangeKind = "none";
  if (changed && !tooHigh) kind = current <= 0 ? "set" : next > current ? "raise" : "lower";
  // A cap at or under this month's spend leaves no room: new runs can't start until the 1st.
  const stops = kind !== "none" && next! <= spent;
  const room = kind === "none" ? 0 : Math.max(0, next! - spent);
  const now = Date.now();
  const today = new Date(now);
  const reset = Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1);
  const daysToCap = perDay ? room / perDay : undefined;
  const reachAt = daysToCap !== undefined ? now + daysToCap * DAY_MS : Infinity;
  const withinMonth = reachAt < reset;
  const soon = withinMonth && daysToCap! < 1;
  const creditFirst = creditUsd > 0 && creditUsd < room;
  const until = `${nextMonthStart()} (UTC)`;
  const backAbove = fromSupport && <> To go back above $10,000, email <Support />.</>;

  let tone: "default" | "warning" | "destructive" = "default";
  let consequence: ReactNode;
  if (kind === "none") {
    if (reached && !tooHigh) {
      // What it takes to start again, before anything is typed.
      const rest = perDay ? Math.ceil(spent + perDay * (reset - now) / DAY_MS) : undefined;
      tone = "warning";
      consequence = <>
        Your agents reached this cap, so new runs can't start until {until} unless you raise it above <Money usd={spent} />.
        {rest !== undefined && rest <= SELF_SERVE_MAX && <> At your recent spend, a cap of <Money usd={rest} /> lasts to the end of the month.</>}
      </>;
    }
  } else if (stops && kind === "raise") {
    tone = "warning";
    consequence = <>This month's spend is already <Money usd={spent} />, so new runs stay stopped until {until}. Enter more than <Money usd={spent} /> to let them start.</>;
  } else if (stops) {
    tone = "destructive";
    consequence = <>You've already spent <Money usd={spent} /> this month. Saving stops new runs now, until {until}.{backAbove}</>;
  } else {
    if (soon || (kind === "lower" && withinMonth)) tone = "warning";
    const credit = creditFirst && <>
      {" "}Your credit (<Money usd={creditUsd} />) runs out {withinMonth ? "before that" : "first"}
      {creditDays !== undefined && <>, in {spanWords(creditDays)}</>}.
    </>;
    consequence = <>
      Your agents can spend up to <Money usd={room} /> more this month.
      {withinMonth && (soon
        ? <> At your recent spend, they reach the cap in {spanWords(daysToCap!)}, and new runs then can't start until {until}.</>
        : <> At your recent spend, they reach it around {formatDay(new Date(reachAt).toISOString().slice(0, 10))}, and new runs then can't start until {until}.</>)}
      {credit}
      {backAbove}
    </>;
  }
  const block = consequence && (
    <Alert variant={tone}>
      {tone === "default" ? <Info /> : <TriangleAlert />}
      <AlertDescription className="text-foreground">{consequence}</AlertDescription>
    </Alert>
  );

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (valid && !changed) {
      // Nothing to save.
      onClose();
      return;
    }
    if (!valid || tooHigh) {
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
    : kind === "set" ? (stops ? "Set and stop new runs" : `Set to ${formatUsd(next)}`)
      : kind === "lower" ? (stops ? "Lower and stop new runs" : `Lower to ${formatUsd(next)}`)
        : "Save";
  const fieldError = tooHigh
    ? <>The most you can set here is $10,000. For more, email <Support />.</>
    : checked && empty ? "Enter a cap, like 50."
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
              <DollarField id="monthly-cap" label="Monthly cap" value={value} onChange={text => { setEdited(true); setValue(text); }} disabled={busy} error={fieldError}
                help={fromSupport
                  ? <>camelRun support set this cap. You can set it to $10,000 or less here; to go above $10,000 again, email <Support />.</>
                  : <>Whole dollars, $1 to $10,000. For more, email <Support />.</>}
              />
              <p className="text-muted-foreground text-[13px]/5">
                Spent this month: <Money usd={spent} />
                {perDay !== undefined && <> · recent spend <Money usd={perDay} /> a day</>}
              </p>
            </div>
            <Reveal show={!!block}>{block}</Reveal>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="default" disabled={busy}>
              {busy ? <><Loader2 className="animate-spin" />Saving…</> : label}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
