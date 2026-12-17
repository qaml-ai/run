import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { CircleCheck, Info, Plus, TriangleAlert, Users } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PixelButton } from "@/components/ui/pixel-button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableName, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { AutoTopUpSection } from "@/components/auto-top-up";
import { creditState, creditUsage, lasts, onStarterCredit, spendRate, STARTER_MODEL, starterCredit } from "@/components/billing-banner";
import { ErrorAlert, PageHeader } from "@/components/common";
import { InfoTip } from "@/components/info-tip";
import { MonthlyCapSection } from "@/components/monthly-cap";
import { capReached, nextMonthStart } from "@/lib/billing";
import { SettingsEmpty, SettingsRow, SettingsRows, SettingsSection, SettingsSections } from "@/components/settings-section";
import { StatusBadge } from "@/components/status";
import { api, useApi, type Billing, type LedgerEntry, type Me, type UsageResponse } from "@/lib/api";
import { formatDateTime, formatUsd } from "@/lib/format";
import { Link, useSearch } from "@/lib/router";
import { planLabel } from "@/lib/status";
import { isAdmin, joinWords, memberName, TEAM_PATH, teamsOn, type Team } from "@/lib/team";
import { inlineLinkStyle } from "@/components/obs/inline-link";
import { usePreview } from "@/lib/preview";
import { useLimits } from "@/lib/client/limits";
import { cn } from "@/lib/utils";

// A checkout (or credit support adds) is "Credit added": "top-up" is kept for the automatic kind.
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
const AGENT_HOUR = "$0.05";


const LINK = "text-foreground decoration-foreground/30 hover:decoration-foreground underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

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
    // The same amount retried keeps its request id, so a slow first attempt can't buy twice.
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
      <DialogContent mobile="sheet">
        <form onSubmit={submit} className="grid gap-5">
          <DialogHeader>
            <DialogTitle>Add credit</DialogTitle>
            <DialogDescription>Pay on Stripe's checkout page. Credit appears here after the payment is confirmed.</DialogDescription>
          </DialogHeader>
          <ErrorAlert error={error} title="Checkout didn't open" className="mb-0" />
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
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <PixelButton type="submit" disabled={!valid || busy} loading={busy}>{busy ? "Opening Stripe…" : "Continue to payment"}</PixelButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A member's Billing: they see the team's credit and spending, and admins change them. Said once, at the top, naming
 * the admins when the team has loaded; the buttons that change billing aren't shown.
 */
function AdminsManageBilling({ team }: { team?: Team }) {
  const admins = (team?.members ?? []).filter(member => member.role === "admin" && !member.you).map(memberName);
  return (
    <Alert role="note" className="mb-6">
      <Users />
      <AlertTitle>Admins manage billing</AlertTitle>
      <AlertDescription>
        You can see the team's credit and spending. To add credit or change these settings, ask {admins.length ? joinWords(admins, "or") : "an admin"}.
      </AlertDescription>
    </Alert>
  );
}

/** What a ledger entry says, once: its own note when it has one, else what kind of change it is. */
const describe = (entry: LedgerEntry, preview = false) =>
  entry.kind === "usage" ? (preview ? "Usage" : KIND_LABELS.usage) : entry.note?.trim() || KIND_LABELS[entry.kind] || entry.kind;

interface ActivityRow { id: string; at: number; kind: string; description: string; charges: number; amountUsd: number }

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

/** Newest first. Usage is charged per model call, so a day's run of usage charges reads as one row. */
function activityRows(entries: LedgerEntry[], preview = false): ActivityRow[] {
  const rows: ActivityRow[] = [];
  for (const entry of [...entries].sort((a, b) => b.createdAt - a.createdAt)) {
    const last = rows.at(-1);
    if (entry.kind === "usage" && last?.kind === "usage" && sameDay(last.at, entry.createdAt)) {
      last.charges += 1;
      last.amountUsd += entry.amountUsd;
      continue;
    }
    rows.push({ id: entry.id, at: entry.createdAt, kind: entry.kind, description: describe(entry, preview), charges: 1, amountUsd: entry.amountUsd });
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
  const preview = usePreview();
  const rows = activityRows(entries, preview);
  return (
    <SettingsSection
      title="Activity"
      description={<>Credit added and spent, newest first. For spend by day and model, see <Link to="usage" className={LINK}>Usage</Link>.</>}
    >
      {rows.length === 0 ? (
        <SettingsEmpty>{preview ? "Nothing yet. Credit you add, and what your sessions spend, shows up here." : "Nothing yet. Credit you add, and what your agents spend, shows up here."}</SettingsEmpty>
      ) : (
        <TableFrame>
          <Table>
            <TableHeader className="hidden sm:table-header-group">
              {preview ? (
                <TableRow className="hover:bg-transparent">
                  <Head>Description</Head>
                  <Head numeric className="w-44">Date</Head>
                  <Head numeric className="w-32">Amount</Head>
                </TableRow>
              ) : (
                <TableRow className="hover:bg-transparent">
                  <TableHead>Description</TableHead>
                  <TableHead numeric className="w-44">Date</TableHead>
                  <TableHead numeric className="w-32">Amount</TableHead>
                </TableRow>
              )}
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

function CheckoutReturn({ result, onRefresh, onDismiss }: { result: "success" | "cancelled"; onRefresh: () => void; onDismiss: () => void }) {
  return (
    <Alert role="status" className="mb-6">
      {result === "success" ? <CircleCheck /> : <Info />}
      <AlertTitle>{result === "success" ? "Checkout complete" : "Checkout cancelled"}</AlertTitle>
      <AlertDescription>
        {result === "success" ? "Credit appears after Stripe confirms payment." : "Nothing was charged."}
      </AlertDescription>
      <AlertAction>
        {result === "success" && <Button size="sm" variant="outline" onClick={onRefresh}>Refresh balance</Button>}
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
function Runway({ billing, amount }: { billing: Billing; amount: number }) {
  const preview = usePreview();
  const rate = spendRate(creditUsage(billing));
  if (rate.kind === "none") return null;
  const tip = rate.kind === "rate"
    ? <>{preview ? "You spent" : "Your agents spent"} <span className="font-mono">{formatUsd(rate.perDayUsd)}</span> a day on average over the last {rate.days} full days. Busier days use it faster.</>
    : rate.kind === "early"
      ? "After three full days of use, this says how long your credit lasts at your recent spend."
      : "Nothing was spent, so there's no recent spend to go by.";
  return (
    <p className="mt-1 flex items-center gap-1 text-[13px]/5">
      <span>
        {rate.kind === "rate" ? `Lasts ${lasts(amount / rate.perDayUsd)} at your recent spend`
          : rate.kind === "early" ? "Too early to tell how long it lasts"
            : `Nothing spent in the ${rate.days} days before today`}
      </span>
      <InfoTip label="About how long credit lasts">{tip}</InfoTip>
    </p>
  );
}

/** What starter credit is, beside its figure. */
function StarterTip({ model }: { model: string }) {
  const units = usePreview() ? "sessions" : "agents";
  return (
    <InfoTip label="About starter credit">
      New accounts get starter credit to try camelRun. It pays for model calls and running time of {units} on{" "}
      <span className="font-mono">{model}</span>. Other models on our keys need credit you add; with your own provider key, starter
      credit pays for running time of {units} on any model.
    </InfoTip>
  );
}

export function BillingPage({ billing, me }: { billing: ReturnType<typeof useApi<Billing>>; me: Me }) {
  const preview = usePreview();
  const units = preview ? "sessions" : "agents";
  const data = billing.data;
  // The billing summary carries this month's spend. Older servers don't: then count it from usage, where 31 UTC days
  // always reach back to the 1st of this month.
  const usage = useApi<UsageResponse>(data && data.monthSpendUsd === undefined ? "/v2/usage?days=31" : undefined);
  const search = useSearch();
  const [addingCredit, setAddingCredit] = useState(false);
  const [returned, setReturned] = useState(() => new URLSearchParams(window.location.search).get("checkout"));
  useEffect(() => {
    if (returned === "success") void billing.reload();
  }, [returned, billing.reload]);

  // Every "Add credit" link in the console lands here with ?add=credit: open the dialog, then drop the param. A member
  // can't add credit, so for them the page's notice says who can.
  const admin = isAdmin(me);
  const team = useApi<Team>(admin ? undefined : TEAM_PATH);
  useEffect(() => {
    const params = new URLSearchParams(search);
    if (params.get("add") !== "credit") return;
    if (admin) setAddingCredit(true);
    params.delete("add");
    const query = params.toString();
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, [search, admin]);

  function dismissReturn() {
    const url = new URL(window.location.href);
    url.searchParams.delete("checkout");
    url.searchParams.delete("session");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
    setReturned(null);
  }

  const monthSpend = data?.monthSpendUsd ?? spentThisMonth(usage.data);
  // The cap, not credit, stops new runs: Raise cap (under Spending) is then the one primary action.
  const reached = !!data && capReached(data, monthSpend);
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
  // "Raise your limit" links land here with ?from=limit: the limit is what they came for.
  const fromLimit = preview && new URLSearchParams(search).get("from") === "limit";

  return (
    <>
      <PageHeader
        title="Billing"
        info={<>
          <p>{preview ? "You buy credit ahead, and every run draws it down." : "You buy credit ahead, and your agents' usage draws it down."} There's no subscription.</p>
        </>}
        docs="pricing"
        description={preview ? "Your credit, and how much your account can run at the same time." : "Prepaid credit for your agents' model calls and running time."}
      />
      <ErrorAlert error={billing.error} />
      {!admin && <AdminsManageBilling team={team.data} />}
      {addingCredit && <AddCreditDialog onClose={() => setAddingCredit(false)} />}
      {fromLimit && <LimitContext account={me.tenantId} />}
      {(returned === "success" || returned === "cancelled") && (
        <CheckoutReturn result={returned} onRefresh={() => void billing.reload()} onDismiss={dismissReturn} />
      )}
      {!data ? (
        billing.error ? null : <Skeleton className="h-48 w-full" />
      ) : (
        <SettingsSections>
          <SettingsSection
            title="Credit"
            description={<>
              Model calls on included models bill at the prices in <Link to="models" className={LINK}>Models</Link>;
              running time is {AGENT_HOUR} an hour while {preview ? "a session" : "an agent"} works, and nothing while it's idle.
            </>}
          >
            <Card>
              <CardContent className="flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
                <div className="min-w-0">
                  <p className="text-muted-foreground text-[13px]/[18px]">{onStarter ? "Starter credit" : "Credit balance"}</p>
                  <p className="mt-1 flex flex-wrap items-baseline gap-x-3 font-mono text-[40px] leading-[48px] font-medium tracking-tight tabular-nums">
                    {formatUsd(onStarter ? starter : data.balanceUsd)}
                    {low && (
                      <span className="text-muted-foreground flex items-center gap-1.5 self-center font-sans text-[13px]/5 font-normal tracking-normal">
                        <span aria-hidden="true" className="bg-destructive size-1.5" />Running low
                      </span>
                    )}
                  </p>
                  {onStarter && (
                    <p className="mt-1 flex items-center gap-1 text-[13px]/5">
                      <span>For {units} on <span className="font-mono">{starterModel}</span></span>
                      <StarterTip model={starterModel} />
                    </p>
                  )}
                  {!empty && <Runway billing={data} amount={onStarter ? starter : data.balanceUsd} />}
                  {reached && (
                    // Credit isn't what stops runs now: say so here, beside Add credit.
                    <p role="status" className="mt-3 flex items-start gap-2 text-[13px]/5">
                      <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                      <span>Your monthly cap is reached, so new runs can't start until {nextMonthStart()} (UTC). Raise it under Spending.</span>
                    </p>
                  )}
                  {!onStarter && starter > 0 && (
                    <p className="mt-1 flex items-center gap-1 text-[13px]/5">
                      <span>
                        <span className="font-mono tabular-nums">+{formatUsd(starter)}</span> starter credit for {units} on{" "}
                        <span className="font-mono">{starterModel}</span>
                      </span>
                      <StarterTip model={starterModel} />
                    </p>
                  )}
                  {infra > 0 && (
                    <p className="mt-1 flex items-center gap-1 text-[13px]/5">
                      <span><span className="font-mono tabular-nums">+{formatUsd(infra)}</span> for {units} using your own model key</span>
                      <InfoTip label="About free credit">
                        It pays for the running time of {units} that call models with your own provider key. Included models still need credit.
                      </InfoTip>
                    </p>
                  )}
                  {empty && (
                    <p role="status" className="mt-3 flex items-start gap-2 text-[13px]/5">
                      {infra > 0
                        ? <Info aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                        : <TriangleAlert aria-hidden="true" className="text-destructive mt-0.5 size-4 shrink-0" />}
                      <span>
                        {infra > 0
                          ? `Included models need credit. ${preview ? "Sessions" : "Agents"} on your own model key still run.`
                          : `Your credit is ${formatUsd(0)}. ${preview ? "Sessions" : "Agents"} on included models can't run until you add credit.`}
                      </span>
                    </p>
                  )}
                  {/* Without the cap section (older servers), the cap stays here. */}
                  {!data.monthlyCapControl && (
                    <div className="text-muted-foreground mt-3 flex flex-wrap items-center gap-x-1 text-[13px]/[18px]">
                      {monthSpend !== undefined ? (
                        <>
                          <span><span className="font-mono tabular-nums">{formatUsd(monthSpend)}</span> spent this month</span>
                          <span aria-hidden="true">·</span>
                        </>
                      ) : !usage.error && (
                        <>
                          <Skeleton className="h-3.5 w-32" />
                          <span aria-hidden="true">·</span>
                        </>
                      )}
                      {data.monthlyCapUsd > 0 ? (
                        <>
                          <span>Monthly cap <span className="font-mono tabular-nums">{formatUsd(data.monthlyCapUsd)}</span></span>
                          <InfoTip label="About the monthly cap">
                            Once this month's spend reaches the cap, new runs stop until next month. To change it, email <a href={`mailto:${SUPPORT}`} className={LINK}>{SUPPORT}</a>.
                          </InfoTip>
                        </>
                      ) : (
                        <span>No monthly cap</span>
                      )}
                    </div>
                  )}
                </div>
                {(admin || empty) && (
                  <div className="flex shrink-0 flex-col items-start gap-2 sm:items-end">
                    {admin && <Button variant={reached || fromLimit ? "outline" : "default"} onClick={() => setAddingCredit(true)}><Plus data-icon="inline-start" />Add credit</Button>}
                    {empty && (
                      <Link to="models" className={cn(LINK, "text-[13px]/5")}>
                        {admin ? (infra > 0 ? "or add a model key" : "or use your own model key") : (infra > 0 ? "Add a model key" : "Use your own model key")}
                      </Link>
                    )}
                  </div>
                )}
              </CardContent>
            </Card>
          </SettingsSection>
          {preview && <SessionLimit billing={data} highlight={fromLimit} account={me.tenantId} />}
          <MonthlyCapSection billing={data} spend={monthSpend} reload={billing.reload} canChange={admin} />
          {data.autoTopUp && <AutoTopUpSection state={data.autoTopUp} billing={data} reload={billing.reload} canChange={admin} />}
          {!preview && <SettingsSection
            title="Plan and limits"
            description={<>{teamsOn(me) ? "What the team can run." : "What your account can run."} To raise a limit, email <a href={`mailto:${SUPPORT}`} className={LINK}>{SUPPORT}</a>.</>}
          >
            <SettingsRows>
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
          </SettingsSection>}
          <Activity entries={data.recent ?? []} />
        </SettingsSections>
      )}
    </>
  );
}

/** An email to support that already says which account, and its current limit. */
const moreSessions = (account: string, limit?: number | null) => `mailto:${SUPPORT}?subject=${encodeURIComponent("More sessions at the same time")}&body=${
  encodeURIComponent(`Account ID: ${account}\n${limit != null ? `Current limit: ${limit} sessions at the same time\n` : ""}How many do you need, and for what?\n`)}`;

/**
 * The preview's limits. The concurrency limit is set per account by camelRun, not by credit or a plan, so the way to
 * raise it is to ask.
 */
function SessionLimit({ billing, highlight, account }: { billing: Billing; highlight: boolean; account: string }) {
  const limit = billing.busyAgents.limit;
  return (
    <div>
      <SettingsSection title="Limits">
        <SettingsRows className={cn("transition-colors", highlight && "bg-accent")}>
          <SettingsRow label="Sessions at the same time" action>
            <span>
              {limit == null ? "No limit" : <>
                <span className="text-foreground font-medium tabular-nums">{limit.toLocaleString("en-US")}</span>
                {" · "}Runs past that wait in a queue for a free slot.
              </>}
            </span>
            {limit != null && <a href={moreSessions(account, limit)} className={cn(inlineLinkStyle, "shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-ring")}>Need more? Contact us</a>}
          </SettingsRow>
          {billing.rateLimitRpm !== undefined && (
            <SettingsRow label="API requests">{billing.rateLimitRpm.toLocaleString("en-US")} a minute</SettingsRow>
          )}
        </SettingsRows>
      </SettingsSection>
    </div>
  );
}

/** Table heads in the preview read as data: sentence case, muted, the body's face. */
function Head({ children, numeric, className }: { children: ReactNode; numeric?: boolean; className?: string }) {
  return <th className={cn("text-muted-foreground h-10 px-3 align-middle text-xs/4 font-medium whitespace-nowrap", numeric ? "text-right" : "text-left", className)}>{children}</th>;
}

/**
 * Arriving from "Raise your limit": how busy the account is now, and the one way to raise the limit. Credit doesn't
 * change it, so this says so instead of suggesting a purchase.
 */
function LimitContext({ account }: { account: string }) {
  const { data } = useLimits();
  const now = data?.concurrentSessions;
  const busy = now && now.limit != null
    ? `${now.busy.toLocaleString("en-US")} of ${now.limit.toLocaleString("en-US")} sessions are busy now${now.queued
      ? `, and ${now.queued.toLocaleString("en-US")} ${now.queued === 1 ? "run is" : "runs are"} waiting for a free slot` : ""}. `
    : "";
  return (
    <Alert role="status" className="mb-6">
      <Info />
      <AlertTitle>Raising your limit</AlertTitle>
      <AlertDescription>
        {busy}camelRun sets how many sessions each account can run at the same time, and adding credit doesn't change it.
        To raise yours, <a href={moreSessions(account, now?.limit)} className={inlineLinkStyle}>contact us</a>.
      </AlertDescription>
    </Alert>
  );
}
