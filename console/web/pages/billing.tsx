import { useEffect, useRef, useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorAlert, LearnMore } from "@/components/common";
import { api, formatCost, formatNumber, formatUsd, type Billing, type LedgerEntry, type Me, type useApi } from "@/lib/api";
import { Link } from "@/lib/router";

const KIND_LABELS: Record<string, string> = {
  grant: "Credit grant",
  topup: "Credit top-up",
  purchase: "Purchase",
  usage: "Agent usage",
  adjustment: "Adjustment",
  refund: "Refund",
};

function AddCreditDialog({ onClose }: { onClose(): void }) {
  const [choice, setChoice] = useState("10");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const working = useRef(false);
  const attempt = useRef<{ amount: number; requestId: string } | null>(null);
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
    if (attempt.current?.amount !== amount) attempt.current = { amount, requestId: crypto.randomUUID() };
    try {
      const result = await api<{ url: string }>("/v2/billing/checkout", { body: { amountUsd: amount, requestId: attempt.current.requestId } });
      window.location.assign(result.url);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      working.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent>
        <form onSubmit={submit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>Add credit</DialogTitle>
            <DialogDescription>Pay on Stripe's checkout page. Credit appears here after the payment is confirmed.</DialogDescription>
          </DialogHeader>
          <ErrorAlert error={error} />
          <div className="flex flex-wrap gap-2">
            {[10, 25, 50, 100].map(value => (
              <Button key={value} type="button" size="sm" variant={choice === String(value) ? "default" : "outline"}
                disabled={busy} onClick={() => setChoice(String(value))}>${value}</Button>
            ))}
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="credit-amount">Amount (USD)</Label>
            <Input id="credit-amount" disabled={busy} inputMode="decimal" value={choice}
              onChange={event => setChoice(event.target.value.replace(/[^0-9.]/g, ""))} />
            <p className="text-muted-foreground text-xs">Between $5.00 and $1,000.00, in whole cents.</p>
          </div>
          {valid && (
            <dl className="bg-muted grid grid-cols-[1fr_auto] gap-1 border p-3 text-sm tabular-nums">
              <dt>Credit</dt><dd className="text-right font-mono">{formatUsd(amount)}</dd>
              <dt className="text-muted-foreground">Processing fee (5.5%)</dt><dd className="text-muted-foreground text-right font-mono">{formatUsd(fee)}</dd>
              <dt className="font-medium">Total</dt><dd className="text-right font-mono font-medium">{formatUsd(amount + fee)}</dd>
            </dl>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={!valid || busy}>{busy ? "Opening Stripe…" : "Continue to payment"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Activity({ entries }: { entries: LedgerEntry[] }) {
  return (
    <ul className="divide-y border-b">
      {entries.map(entry => (
        <li
          key={entry.id}
          className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 py-3 text-sm sm:grid-cols-[140px_minmax(0,1fr)_auto]"
        >
          <time
            dateTime={new Date(entry.createdAt).toISOString()}
            className="text-muted-foreground col-span-2 text-xs tabular-nums sm:col-span-1"
          >
            {new Date(entry.createdAt).toLocaleString(undefined, {
              month: "short",
              day: "numeric",
              hour: "numeric",
              minute: "2-digit",
            })}
          </time>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
            <span>{KIND_LABELS[entry.kind] ?? entry.kind}</span>
            {entry.note && <span className="text-muted-foreground break-words text-xs">{entry.note}</span>}
          </div>
          <span className={`text-right font-mono tabular-nums ${entry.amountUsd > 0 ? "font-semibold" : "text-muted-foreground"}`}>
            {entry.amountUsd > 0 ? "+" : ""}{formatUsd(entry.amountUsd)}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function BillingPage({ billing, me }: { billing: ReturnType<typeof useApi<Billing>>; me: Me }) {
  const data = billing.data;
  const [addingCredit, setAddingCredit] = useState(false);
  const [returned, setReturned] = useState(() => new URLSearchParams(window.location.search).get("checkout"));
  useEffect(() => {
    if (returned === "success") void billing.reload();
  }, [returned, billing.reload]);
  function dismissReturn() {
    const url = new URL(window.location.href);
    url.searchParams.delete("checkout");
    url.searchParams.delete("session");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    setReturned(null);
  }
  const monthPrefix = new Date().toISOString().slice(0, 7);
  const fallbackMonthSpend = (data?.usage ?? [])
    .filter(u => u.day.startsWith(monthPrefix))
    .reduce((sum, u) => sum + u.costUsd, 0);
  const monthSpend = data?.monthSpendUsd ?? fallbackMonthSpend;
  const starterCredit = Math.max(0, data?.starterCreditUsd ?? 0);
  const starterModel = data?.starterCreditModel ?? "azure/gpt-6-luna";
  const infraCredit = Math.max(0, data?.infraCreditUsd ?? 0);
  const starterHero = !!data && data.balanceUsd <= 0 && starterCredit > 0;
  const formatCap = (usd: number) => `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const entries = data?.recent ?? [];
  const tier = data?.tier ?? me.tier;

  return (
    <div className="mx-auto max-w-[760px]">
      <header className="mb-8">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h1 className="text-2xl font-semibold tracking-tight">Billing</h1>
          <Button onClick={() => setAddingCredit(true)}><Plus />Add credit</Button>
        </div>
        <p className="text-muted-foreground mt-2 text-sm">
          Prepaid credit for model tokens, running agent time (<span className="font-mono">$0.05/hr</span> while active; idle is free), and sandboxes.{" "}
          <LearnMore page="pricing" />
        </p>
      </header>
      <ErrorAlert error={billing.error} />
      {addingCredit && <AddCreditDialog onClose={() => setAddingCredit(false)} />}
      {(returned === "success" || returned === "cancelled") && (
        <p role="status" className="bg-muted mb-5 p-3 text-sm">
          {returned === "cancelled" ? "Checkout cancelled." : "Checkout completed. Credit appears after Stripe confirms payment."}{" "}
          {returned === "success" && <><button className="underline" onClick={() => void billing.reload()}>Refresh balance</button>{" · "}</>}
          <button className="underline" onClick={dismissReturn}>Dismiss</button>
        </p>
      )}
      {!data ? (
        <Skeleton className="h-64 w-full" />
      ) : (
        <>
          <section className="pb-6">
            <h2 className="text-muted-foreground text-xs">{starterHero ? "Starter credit" : "Prepaid balance"}</h2>
            <p className="mt-1 font-mono text-[44px] leading-tight font-medium tracking-tight">
              {formatUsd(starterHero ? starterCredit : data.balanceUsd)}
            </p>
            <p className="text-muted-foreground mt-2 text-sm">
              {starterHero ? (
                <>
                  Covers <span className="font-mono">{starterModel}</span> runs ·{" "}
                  <span className="font-mono">{formatUsd(data.balanceUsd)}</span> prepaid balance ·{" "}
                  <span className="font-mono">{formatCost(monthSpend)}</span> spent this month
                </>
              ) : (
                <>
                  <span className="font-mono">{formatCost(monthSpend)}</span> spent this month ·{" "}
                  {data.monthlyCapUsd > 0 ? <>monthly cap <span className="font-mono">{formatCap(data.monthlyCapUsd)}</span></> : "no monthly cap"}
                </>
              )}
            </p>
          </section>

          {(starterCredit > 0 || infraCredit > 0) && (
            <section className="border-t py-6">
              <h2 className="text-sm font-semibold">Included credits</h2>
              <dl className="mt-3 divide-y">
                {starterCredit > 0 && (
                  <div className="flex items-baseline justify-between gap-4 py-3 text-sm first:pt-0 last:pb-0">
                    <div className="min-w-0">
                      <dt className="font-medium">Starter credit</dt>
                      <dd className="text-muted-foreground mt-0.5 text-xs">
                        Covers tokens, agent time, and sandboxes on <span className="font-mono">{starterModel}</span>. Add credit to unlock all platform models.
                      </dd>
                    </div>
                    <dd className="shrink-0 font-mono text-sm font-medium tabular-nums">{formatUsd(starterCredit)}</dd>
                  </div>
                )}
                {infraCredit > 0 && (
                  <div className="flex items-baseline justify-between gap-4 py-3 text-sm first:pt-0 last:pb-0">
                    <div className="min-w-0">
                      <dt className="font-medium">Own-key compute credit</dt>
                      <dd className="text-muted-foreground mt-0.5 text-xs">
                        Covers running agent time and sandboxes when using your own provider key on{" "}
                        <Link className="underline underline-offset-4" to="models">Models &amp; keys</Link>.
                      </dd>
                    </div>
                    <dd className="shrink-0 font-mono text-sm font-medium tabular-nums">{formatUsd(infraCredit)}</dd>
                  </div>
                )}
              </dl>
            </section>
          )}

          <section className="border-t py-6">
            <div className="flex items-center gap-3">
              <h2 className="text-sm font-semibold">Usage tier</h2>
              <Badge variant="secondary">{tier}</Badge>
            </div>
            <p className="mt-2 text-sm">
              {data.busyAgents.limit === null
                ? "No limit on agents busy at once"
                : <>Up to {formatNumber(data.busyAgents.limit)} agents busy at once</>}
              <span className="text-muted-foreground"> · {formatNumber(data.busyAgents.busy)} busy now</span>
            </p>
            {data.rateLimitRpm !== undefined && (
              <p className="text-muted-foreground mt-2 text-xs">
                Up to {formatNumber(data.rateLimitRpm)} requests per minute. Need higher limits or credits? Contact{" "}
                <a className="underline" href="mailto:support@camelai.com">support@camelai.com</a>.
              </p>
            )}
          </section>

          <section className="border-t py-6">
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-sm font-semibold">Activity</h2>
              <p className="text-muted-foreground text-xs">Recent credit ledger entries</p>
            </div>
            {entries.length > 0 ? (
              <Activity entries={entries} />
            ) : (
              <p className="text-muted-foreground border-b py-4 text-sm">No credit movements recorded yet.</p>
            )}
          </section>
        </>
      )}
    </div>
  );
}
