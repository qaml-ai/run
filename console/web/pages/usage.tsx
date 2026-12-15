import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ChartColumn, ChevronLeft, ChevronRight, Download, Plus } from "lucide-react";
import { DailyBars, LineLabel } from "@/components/charts";
import { EmptyState, ErrorAlert, PageHeader, Stats } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { api, ApiError, useApi, type AdmissionEventsSummary, type AgentUsage, type UsageByAgentResponse, type UsageDay, type UsageResponse, type UsageTotals } from "@/lib/api";
import { formatCount, formatDay, formatDuration, formatTokens, formatUsd, formatUsdPrecise } from "@/lib/format";
import { useSetupClosed } from "@/lib/onboarding";
import { Link, navigate, useSearch } from "@/lib/router";
import {
  agentPriorSpend, agentUsageCsv, callsChangeWords, changeWords, hasAgentSplit, rangeStart, shortChange, summarizeUsage, usageCsv, utcDay,
  type UsageDayTotals, type UsageLine, type UsageSummary,
} from "@/lib/usage";
import { cn } from "@/lib/utils";
import { AnalyticsSql } from "./analytics-sql";

/** Four short choices, so a segmented toggle rather than a menu. Days are UTC days, as the chart caption says. */
export const RANGES = [
  { days: 1, label: "Today" },
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
];
/** By agent comes first: which agent spends is the question people ask most. */
const TABS = { agent: "By agent", model: "By model", day: "By day" } as const;
type Tab = keyof typeof TABS;
/** Days per page in By day. */
export const DAY_PAGE = 30;
/** By agent shows the top few; "Show all" opens the rest of what one read returns, and anything past it is one summed row. */
export const TOP_AGENTS = 5;
export const AGENT_LIMIT = 100;

/** A token count, or a muted dash for none. */
const tokens = (value: number) => (value ? formatTokens(value) : <EmptyCell />);

function useUsageQuery() {
  const search = new URLSearchParams(useSearch());
  const days = RANGES.find(range => String(range.days) === search.get("days"))?.days ?? 30;
  const chosen = search.get("tab");
  const set = (name: string, value: string | undefined) => {
    const next = new URLSearchParams(location.search);
    if (value === undefined) next.delete(name);
    else next.set(name, value);
    const qs = next.toString();
    navigate(qs ? `usage?${qs}` : "usage", { replace: true });
  };
  return {
    days,
    tab: (chosen && chosen in TABS ? chosen : "agent") as Tab,
    setDays: (value: number) => set("days", value === 30 ? undefined : String(value)),
    setTab: (value: Tab) => set("tab", value === "agent" ? undefined : value),
  };
}

/** The newest UTC day with any spend or calls in a usage read. */
const lastActiveDay = (usage?: UsageResponse) =>
  usage?.days.filter(row => row.cost > 0 || row.responses > 0).map(row => row.day).sort().at(-1);

function downloadCsv(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  const link = Object.assign(document.createElement("a"), { href: url, download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** By agent's reads, and the range they cover. */
interface AgentReads {
  days: number;
  current?: UsageByAgentResponse;
  /** Twice the range, so each agent can say how its spend moved; missing for one day or when that read failed. */
  doubled?: UsageByAgentResponse;
  error?: ApiError;
}

/**
 * By agent's reads, made only while its tab is open: the range and, past one day, twice the range. That's one request
 * more for the tab, never one per agent. Both land together, so the figures and their change always come from the
 * same range; the last range's figures stay up while a new range loads.
 */
function useAgentUsage(days: number, open: boolean): AgentReads | undefined {
  const [reads, setReads] = useState<AgentReads>();
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const read = (range: number) => api<UsageByAgentResponse>(`/v2/usage?days=${range}&by=agent&limit=${AGENT_LIMIT}`, { signal: controller.signal });
    void Promise.allSettled([read(days), days > 1 ? read(2 * days) : undefined]).then(([range, doubled]) => {
      if (controller.signal.aborted) return;
      setReads(range.status === "rejected"
        ? { days, error: range.reason instanceof ApiError ? range.reason : new ApiError(0, String(range.reason)) }
        : { days, current: range.value, doubled: doubled.status === "fulfilled" ? doubled.value : undefined });
    });
    return () => controller.abort();
  }, [days, open]);
  return reads;
}

/** What the account spends, by agent, by model and by day, over a range the URL keeps (`?days=`, `?tab=`). */
export function UsagePage() {
  const { days, tab, setDays, setTab } = useUsageQuery();
  const usage = useApi<UsageResponse>(`/v2/usage?days=${2 * days}`);
  const agentReads = useAgentUsage(days, tab === "agent");
  const byAgent = agentReads?.current;
  const setupClosed = useSetupClosed();
  const summary = useMemo(() => (usage.data ? summarizeUsage(usage.data, days) : undefined), [usage.data, days]);
  const empty = summary && summary.lines.length === 0;
  // An empty range asks once for the past year, to tell "nothing yet" from "nothing lately" and say when spend last was.
  const needHistory = !!empty && !lastActiveDay(usage.data);
  const history = useApi<UsageResponse>(needHistory ? "/v2/usage?days=365" : undefined);
  const lastSpend = empty ? lastActiveDay(usage.data) ?? lastActiveDay(history.data) : undefined;
  const checking = needHistory && !history.data && !history.error;
  // Nothing in a year: no range to pick, no file to export.
  const fresh = empty && !checking && !lastSpend;

  return (
    <>
      <PageHeader
        title="Usage"
        info="Spend is what your agents used from your credit: model calls on included models, running time and tools. Calls on your own model key are billed by the provider."
        docs="pricing"
        docsLabel="Pricing docs"
        description="What your agents spend, by agent, model and day."
        actions={!fresh && (
          <>
            {/* On phones the range takes the row's full width and Export CSV goes under it. */}
            <ToggleGroup aria-label="Range" value={[String(days)]} onValueChange={value => setDays(Number(value[0]))} className="max-sm:w-full">
              {RANGES.map(range => (
                <ToggleGroupItem key={range.days} value={String(range.days)} className="max-sm:flex-1">{range.label}</ToggleGroupItem>
              ))}
            </ToggleGroup>
            <Button
              variant="outline"
              disabled={!summary || empty || (tab === "agent" && !hasAgentSplit(byAgent))}
              onClick={() => {
                const text = tab === "agent" ? hasAgentSplit(byAgent) && agentUsageCsv(byAgent) : summary && usageCsv(summary, tab);
                // By agent names the range its figures cover, which trails a new range until that one lands.
                if (text) downloadCsv(`camelrun-usage-${tab === "agent" ? agentReads?.days ?? days : days}d-by-${tab}.csv`, text);
              }}
            >
              <Download data-icon="inline-start" />Export CSV
            </Button>
          </>
        )}
      />
      <ErrorAlert error={usage.error} />

      {!summary || checking ? (
        usage.error ? null : <Loading />
      ) : fresh ? (
        <EmptyState
          icon={<ChartColumn />}
          title="No spend yet"
          docs="pricing"
          docsLabel="Pricing docs"
          action={setupClosed
            ? <Button render={<Link to="agents?new=1" />}><Plus data-icon="inline-start" />New agent</Button>
            : <Button render={<Link to="start" />}>Run your first agent</Button>}
        >
          Each model call shows up here with its tokens and cost.
        </EmptyState>
      ) : empty && lastSpend ? (
        <EmptyState
          icon={<ChartColumn />}
          title={days === 1 ? "Nothing spent today" : `Nothing spent in the last ${days} days`}
          action={days < 90 && Date.now() - Date.parse(lastSpend) < 89 * 86_400_000
            ? <Button onClick={() => setDays(90)}>Show the last 90 days</Button>
            : <Button render={<Link to="agents" />}>Go to agents</Button>}
        >
          Your agents last spent on {formatDay(lastSpend)}.
        </EmptyState>
      ) : (
        <>
          <Stats
            columns={3}
            items={[
              {
                label: "Spend",
                value: formatUsd(summary.totals.cost),
                extra: <Meta>{changeWords(summary.totals.cost, summary.prior, days)}</Meta>,
              },
              {
                // How calls moved, beside how spend moved: together they tell more work from pricier work. Today's
                // count is Overview's figure, and the Today range's here.
                label: "Model calls",
                value: formatCount(summary.totals.calls),
                extra: <Meta>{callsChangeWords(summary.totals.calls, summary.priorCalls, days)}</Meta>,
              },
              {
                label: "Tokens",
                value: formatTokens(summary.totals.input + summary.totals.output),
                extra: <Meta>{formatTokens(summary.totals.input)} in · {formatTokens(summary.totals.output)} out</Meta>,
              },
            ]}
          />

          {days > 1 && (
            <Card className="mb-10">
              <CardHeader>
                <CardTitle>Daily spend</CardTitle>
                <CardDescription>Days are UTC.</CardDescription>
              </CardHeader>
              <CardContent>
                <DailyBars
                  className="h-56"
                  today={summary.today}
                  bars={summary.daily.map(day => ({
                    day: day.day,
                    value: day.cost,
                    parts: day.lines.map(line => ({ key: line.key, label: line.label, value: line.cost, mono: line.kind === "model" })),
                  }))}
                />
              </CardContent>
            </Card>
          )}

          <Tabs value={tab} onValueChange={value => setTab(value as Tab)} className="gap-4">
            <TabsList variant="line" className="h-9 w-full justify-start gap-4 border-b px-0 pb-0">
              {(Object.keys(TABS) as Tab[]).map(key => (
                <TabsTrigger key={key} value={key} className="flex-none px-0 text-sm after:bottom-[-1px]">{TABS[key]}</TabsTrigger>
              ))}
            </TabsList>
            <TabsContent value="agent"><ByAgent reads={agentReads} today={summary.today} /></TabsContent>
            <TabsContent value="model"><ByModel summary={summary} /></TabsContent>
            <TabsContent value="day"><ByDay key={days} summary={summary} /></TabsContent>
          </Tabs>
        </>
      )}
      {!fresh && <SpendBreakdown days={days} />}
      <Limits days={days} />
      <AnalyticsSql />
    </>
  );
}

function Loading() {
  return (
    <>
      <div className="mb-8 grid grid-cols-2 gap-6 lg:grid-cols-3">
        {[0, 1, 2].map(at => (
          <div key={at} className="grid gap-2">
            <Skeleton className="h-4 w-20" />
            <Skeleton className="h-7 w-28" />
          </div>
        ))}
      </div>
      <Skeleton className="mb-10 h-80 w-full" />
      <Skeleton className="h-48 w-full" />
    </>
  );
}

function Meta({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground mt-1 text-[13px]/[18px]">{children}</p>;
}

/** Model calls for a model line; images say what they count; running time has none. */
function calls(line: UsageLine) {
  if (line.kind === "model") return formatCount(line.responses);
  if (line.kind === "image" && line.responses) return <span className="text-muted-foreground">{formatCount(line.responses)} images</span>;
  return <EmptyCell />;
}

/** Tokens for a line. Running time is billed by the hour, so it shows none. */
const lineTokens = (line: UsageLine, value: number) => (line.kind === "sandbox" ? <EmptyCell /> : tokens(value));

/** What one model call costs on average, to four places so cheap models still compare: "$0.0146". */
function perCall(line: UsageLine): string | undefined {
  if (line.kind !== "model" || !line.responses) return undefined;
  const each = line.cost / line.responses;
  return each > 0 && each < 0.0001 ? "<$0.0001" : `$${each.toFixed(4)}`;
}

/** "↑ 42%" against the range before, or a muted dash when there's nothing to compare. */
function Change({ line, summary }: { line: UsageLine; summary: UsageSummary }) {
  const change = shortChange(line.cost, summary.priorByLine[line.key]);
  return change === "–" ? <EmptyCell /> : <>{change}</>;
}

/** The phone's second line, the hidden columns that matter most: "1,060 calls · $0.0146 each". Tokens stay on wide screens. */
function lineSummary(line: UsageLine) {
  if (line.kind === "image") return line.responses ? `${formatCount(line.responses)} images` : "";
  if (line.kind !== "model") return "";
  const calls = `${formatCount(line.responses)} ${line.responses === 1 ? "call" : "calls"}`;
  return line.responses ? `${calls} · ${perCall(line)} each` : calls;
}

/** Running time closes a list of models, set apart by a darker rule: it's what agents cost while working, not a model. */
const RUNNING_RULE = "border-t border-strong";

function ByModel({ summary }: { summary: UsageSummary }) {
  // Today isn't over, so a one-day range has no fair "before" to compare with.
  const compare = summary.range > 1;
  const models = summary.lines.filter(line => line.kind !== "sandbox");
  const running = summary.lines.find(line => line.kind === "sandbox");
  return (
    <TableFrame>
      <Table>
        <TableHeader className="hidden sm:table-header-group">
          <TableRow className="hover:bg-transparent">
            <TableHead>Model</TableHead>
            <TableHead numeric>Model calls</TableHead>
            <TableHead numeric className="hidden md:table-cell">Input</TableHead>
            <TableHead numeric className="hidden md:table-cell">Output</TableHead>
            <TableHead numeric className="hidden lg:table-cell">Per call</TableHead>
            {compare && <TableHead numeric>Change</TableHead>}
            <TableHead numeric>Spend</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {models.map(line => <LineRow key={line.key} line={line} summary={summary} compare={compare} />)}
        </TableBody>
        {running && (
          <TableBody className={cn(models.length > 0 && RUNNING_RULE)}>
            <LineRow line={running} summary={summary} compare={compare} />
          </TableBody>
        )}
      </Table>
    </TableFrame>
  );
}

function LineRow({ line, summary, compare }: { line: UsageLine; summary: UsageSummary; compare: boolean }) {
  const second = lineSummary(line);
  return (
    // On phones a second line (calls, or the change under the spend) makes the row 52px.
    <TableRow className={cn("hover:bg-transparent", (second || compare) && "max-sm:h-13")}>
      <TableCell className="max-w-0 sm:w-[36%]">
        <LineLabel line={line} className="block" />
        {second && <TableMeta className="sm:hidden">{second}</TableMeta>}
      </TableCell>
      <TableCell numeric className="hidden font-mono sm:table-cell">{calls(line)}</TableCell>
      <TableCell numeric className="hidden font-mono md:table-cell">{lineTokens(line, line.input)}</TableCell>
      <TableCell numeric className="hidden font-mono md:table-cell">{lineTokens(line, line.output)}</TableCell>
      <TableCell numeric className="text-muted-foreground hidden font-mono lg:table-cell">{perCall(line) ?? <EmptyCell />}</TableCell>
      {compare && <TableCell numeric className="text-muted-foreground hidden sm:table-cell"><Change line={line} summary={summary} /></TableCell>}
      <TableCell numeric className="w-0 align-top sm:w-auto sm:align-middle">
        <span className="font-mono">{formatUsd(line.cost)}</span>
        {compare && <span className="text-muted-foreground block text-xs sm:hidden"><Change line={line} summary={summary} /></span>}
      </TableCell>
    </TableRow>
  );
}

/**
 * Widths shared by a day's row and its breakdown, so the figures line up. Both tables lay out automatically: the first
 * column (max-w-0) takes what the fixed figure columns leave, and columns hidden on phones simply drop out.
 */
const W = { calls: "w-32", tokens: "w-28", spend: "w-28" };

function ByDay({ summary }: { summary: UsageSummary }) {
  const days = useMemo(() => summary.daily.filter(day => day.lines.length > 0).reverse(), [summary]);
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(days.length / DAY_PAGE));
  const shown = Math.min(page, pages - 1);
  return (
    <TableFrame>
      <Table>
        <TableHeader className="hidden sm:table-header-group">
          <TableRow className="hover:bg-transparent">
            <TableHead>Day</TableHead>
            <TableHead numeric className={cn(W.calls, "hidden sm:table-cell")}>Model calls</TableHead>
            <TableHead numeric className={cn(W.tokens, "hidden md:table-cell")}>Input</TableHead>
            <TableHead numeric className={cn(W.tokens, "hidden md:table-cell")}>Output</TableHead>
            <TableHead numeric className={W.spend}>Spend</TableHead>
          </TableRow>
        </TableHeader>
        {days.slice(shown * DAY_PAGE, (shown + 1) * DAY_PAGE).map(day => (
          <DayGroup key={day.day} day={day} today={day.day === summary.today} />
        ))}
      </Table>
      {pages > 1 && (
        <nav aria-label="Pages" className="flex items-center justify-end gap-2 border-t px-3 py-3 text-[13px]">
          <span className="text-muted-foreground mr-2">Page {shown + 1} of {pages}</span>
          <Button size="sm" variant="outline" disabled={shown === 0} onClick={() => setPage(shown - 1)}>
            <ChevronLeft data-icon="inline-start" />Previous
          </Button>
          <Button size="sm" variant="outline" disabled={shown >= pages - 1} onClick={() => setPage(shown + 1)}>
            Next<ChevronRight data-icon="inline-end" />
          </Button>
        </nav>
      )}
    </TableFrame>
  );
}

// ---- By agent

/** A part of the range's spend: "34%", "<1%", or a dash when nothing was spent. */
function share(value: number, total: number) {
  if (!(total > 0) || !(value > 0)) return "–";
  const percent = (value / total) * 100;
  return percent < 1 ? "<1%" : `${Math.round(percent)}%`;
}

/** The models an agent used, its biggest first: "openai/gpt-5 + 2 more". */
function modelsText(agent: AgentUsage) {
  const [first, ...rest] = agent.models.filter(model => model.cost > 0 || model.responses > 0);
  if (!first) return "";
  return rest.length ? `${first.model} + ${rest.length} more` : first.model;
}

/** Spend on the days before the split began, from the daily rows, never more than the API counts as having no agent. */
function beforeSplit(days: UsageDay[], since: string, unattributed: UsageTotals): UsageTotals {
  const sum = { cost: 0, responses: 0, input: 0, output: 0, vmMs: 0, agentMs: 0 };
  for (const row of days) {
    if (row.day >= since) continue;
    sum.cost += row.cost;
    sum.responses += row.responses;
    sum.input += row.input;
    sum.output += row.output;
  }
  return {
    cost: Math.min(unattributed.cost, Number(sum.cost.toFixed(8))),
    responses: Math.min(unattributed.responses, sum.responses),
    input: Math.min(unattributed.input, sum.input),
    output: Math.min(unattributed.output, sum.output),
    vmMs: 0,
    agentMs: 0,
  };
}

function withoutTotals(total: UsageTotals, part: UsageTotals): UsageTotals {
  return {
    cost: Math.max(0, Number((total.cost - part.cost).toFixed(8))),
    responses: Math.max(0, total.responses - part.responses),
    input: Math.max(0, total.input - part.input),
    output: Math.max(0, total.output - part.output),
    vmMs: Math.max(0, total.vmMs - part.vmMs),
    agentMs: Math.max(0, total.agentMs - part.agentMs),
  };
}

/** The footnote's closing sentence, under every split table. */
const NOT_TIED = "Not tied to an agent: one-off runs, decisions, images and transcriptions.";

/**
 * Which agents spent, most first: the top few, then "Show all", then one row for what had no agent. Spend is split by
 * agent only from the day the account's data started recording it, and the note under the table says so, so an agent
 * never reads as $0 for days before that. Past one day each row says how its spend moved against the days before, as
 * By model does, wherever that can be worked out fairly; elsewhere a dash.
 */
function ByAgent({ reads, today }: { reads?: AgentReads; today: string }) {
  const [all, setAll] = useState(false);
  const data = reads?.current;
  // While an update rolls out (up to a day), the account's data can run code from before the split: not an error.
  const unavailable = !!data && !hasAgentSplit(data);
  if (unavailable) {
    return (
      <TableFrame className="text-muted-foreground px-3 py-6 text-center text-[13px]/5">
        Spend by agent isn't available on this account yet. Try again later today.
      </TableFrame>
    );
  }
  if (reads?.error) return <ErrorAlert error={reads.error} className="mb-0" />;
  if (!reads || !hasAgentSplit(data)) return <Skeleton className="h-48 w-full" />;

  // The range the figures cover, which trails the page's for a moment after a new range is picked.
  const { days } = reads;
  const { agents, otherAgents, unattributed, attributedSince } = data;
  const total = agents.reduce((sum, agent) => sum + agent.cost, 0) + (otherAgents?.cost ?? 0) + unattributed.cost;
  const shown = all ? agents : agents.slice(0, TOP_AGENTS);
  const more = agents.length > TOP_AGENTS;
  // The split began inside this range, its first day included (that day's spend before the split isn't an agent's).
  const partial = !!attributedSince && attributedSince >= rangeStart(today, days);
  // The API counts the days before the split as "no agent". Give them their own line, so the agents' own spend and
  // what truly has no agent (one-off runs, decisions, images) don't read as a large unexplained share.
  const before = partial ? beforeSplit(data.days, attributedSince!, unattributed) : undefined;
  const notTied = before ? withoutTotals(unattributed, before) : unattributed;
  const hasSpend = (totals: UsageTotals | undefined) => !!totals && (totals.cost > 0 || totals.responses > 0);
  const prior = agentPriorSpend(data, reads.doubled, days, today);
  // The split began on or after the first of the days before: they can't be compared, and the note says why.
  const tooRecent = days > 1 && !!attributedSince && attributedSince >= rangeStart(today, 2 * days);
  // A Change column only when there's something to compare: today isn't over (a one-day range has none, as in By
  // model), and a column of dashes says nothing the note doesn't.
  const compare = days > 1 && !!prior;
  const columns = compare ? 6 : 5;
  const figures = { total, compare, comparable: !!prior };

  return (
    <>
      <TableFrame>
        <Table>
          <TableHeader className="hidden sm:table-header-group">
            <TableRow className="hover:bg-transparent">
              <TableHead>Agent</TableHead>
              <TableHead numeric className="w-30">Model calls</TableHead>
              <TableHead numeric className="hidden w-24 md:table-cell">Tokens</TableHead>
              <TableHead numeric className="w-20">Share</TableHead>
              {compare && <TableHead numeric className="w-24">Change</TableHead>}
              <TableHead numeric className="w-28">Spend</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {agents.length === 0 && (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={columns} className="text-muted-foreground">
                  {partial ? `No agent has spent since ${formatDay(attributedSince!)}.` : "No agent spent in this range."}
                </TableCell>
              </TableRow>
            )}
            {shown.map(agent => (
              <AgentRow key={agent.agentId} agent={agent} {...figures} prior={prior?.agents.get(agent.agentId)} />
            ))}
            {(all || !more) && otherAgents && otherAgents.count > 0 && (
              // Not the same agents as in the days before, so no change.
              <TotalsRow
                label={`${formatCount(otherAgents.count)} more ${otherAgents.count === 1 ? "agent" : "agents"}`}
                totals={otherAgents}
                {...figures}
              />
            )}
            {more && (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={columns} className="py-1.5">
                  <Button variant="ghost" size="sm" className="-ml-2.5" aria-expanded={all} onClick={() => setAll(value => !value)}>
                    {/* Past the list's length the rest are one summed row, so "all" would overpromise. */}
                    {all ? `Show the top ${TOP_AGENTS}` : otherAgents ? `Show the top ${agents.length}` : `Show all ${agents.length} agents`}
                  </Button>
                </TableCell>
              </TableRow>
            )}
          </TableBody>
          {(hasSpend(notTied) || hasSpend(before)) && (
            <TableBody className={cn((agents.length > 0 || otherAgents) && RUNNING_RULE)}>
              {hasSpend(notTied) && (
                <TotalsRow label="Not tied to an agent" totals={notTied} {...figures} prior={prior?.unattributed} />
              )}
              {before && hasSpend(before) && (
                <TotalsRow label={`Before ${formatDay(attributedSince!)}`} totals={before} {...figures} />
              )}
            </TableBody>
          )}
        </Table>
      </TableFrame>
      <p className="text-muted-foreground mt-3 max-w-2xl text-[13px]/[18px]">
        {!attributedSince
          ? "Spend isn't split by agent yet: it starts with your agents' next runs."
          : partial
            ? `Spend is split by agent from ${formatDay(attributedSince)}, so spend before then has a line of its own${days > 1 ? " and there's nothing to compare with yet" : ""}. ${NOT_TIED}`
            : tooRecent
              ? `Spend is split by agent from ${formatDay(attributedSince)}, too recently to compare with the ${days} days before. ${NOT_TIED}`
              : NOT_TIED}
      </p>
    </>
  );
}

/** "↑ 42%" against the days before, "New", or a muted dash where there's no fair figure to compare with. */
function SpendChange({ cost, prior }: { cost: number; prior: number | undefined }) {
  const change = prior === undefined ? "–" : shortChange(cost, prior);
  return change === "–" ? <EmptyCell /> : <>{change}</>;
}

/** The phone's second line, for the columns it hides: "242 calls · 38% of spend". */
function phoneLine(totals: UsageTotals, total: number) {
  const calls = `${formatCount(totals.responses)} ${totals.responses === 1 ? "call" : "calls"}`;
  const portion = share(totals.cost, total);
  return portion === "–" ? calls : `${calls} · ${portion} of spend`;
}

interface FigureProps {
  total: number;
  /** Whether the table has a Change column. */
  compare: boolean;
  /**
   * Whether any row can be compared. When none can, phones leave the line under the spend out rather than repeat a
   * dash on every row; the note under the table says why.
   */
  comparable: boolean;
  /** Spend in the days before; undefined where it can't be known fairly. */
  prior?: number;
}

function AgentRow({ agent, ...figures }: FigureProps & { agent: AgentUsage }) {
  const models = modelsText(agent);
  return (
    // Phones always carry the second line (calls and share), so the row is 52px there.
    <TableRow lines={models || agent.deleted ? 2 : 1} className="hover:bg-transparent max-sm:h-13">
      <TableCell className="max-w-0">
        {agent.deleted
          ? <span className="text-muted-foreground block truncate font-mono text-xs">{agent.agentId}</span>
          : <TableName to={`agents/${encodeURIComponent(agent.agentId)}`}>{agent.agentKey ?? agent.agentId}</TableName>}
        {/* Wide screens name the models it used; phones, which have no calls or share column, say those. */}
        <TableMeta className="truncate">
          {agent.deleted
            ? "Deleted agent"
            : <span className="font-mono text-xs max-sm:hidden">{models}</span>}
          <span className="sm:hidden">{agent.deleted && " · "}{phoneLine(agent, figures.total)}</span>
        </TableMeta>
      </TableCell>
      <Figures totals={agent} {...figures} />
    </TableRow>
  );
}

/** A summed row (the agents past the list, or what had no agent): a muted name, the same figures. */
function TotalsRow({ label, totals, ...figures }: FigureProps & { label: string; totals: UsageTotals }) {
  return (
    <TableRow className="hover:bg-transparent max-sm:h-13">
      <TableCell className="max-w-0">
        <span className="text-muted-foreground block truncate">{label}</span>
        <TableMeta className="truncate sm:hidden">{phoneLine(totals, figures.total)}</TableMeta>
      </TableCell>
      <Figures totals={totals} {...figures} />
    </TableRow>
  );
}

/** A row's figures. Phones keep the spend, and under it the change, as By model does. */
function Figures({ totals, total, compare, comparable, prior }: FigureProps & { totals: UsageTotals }) {
  const portion = share(totals.cost, total);
  return (
    <>
      <TableCell numeric className="hidden font-mono sm:table-cell">{totals.responses ? formatCount(totals.responses) : <EmptyCell />}</TableCell>
      <TableCell numeric className="hidden font-mono md:table-cell">{tokens(totals.input + totals.output)}</TableCell>
      <TableCell numeric className="text-muted-foreground hidden font-mono sm:table-cell">{portion === "–" ? <EmptyCell /> : portion}</TableCell>
      {compare && <TableCell numeric className="text-muted-foreground hidden sm:table-cell"><SpendChange cost={totals.cost} prior={prior} /></TableCell>}
      <TableCell numeric className="w-0 align-top sm:w-auto sm:align-middle">
        <span className="font-mono">{formatUsd(totals.cost)}</span>
        {comparable && <span className="text-muted-foreground block text-xs sm:hidden"><SpendChange cost={totals.cost} prior={prior} /></span>}
      </TableCell>
    </>
  );
}

/** Lines up a breakdown's names with the day's date: the cell's 12px, then the chevron and its gap. */
const UNDER_DATE = "pl-[34px]";

/** A day's totals; opening it slides down what each model spent that day, running time last. */
function DayGroup({ day, today }: { day: UsageDayTotals; today: boolean }) {
  const [open, setOpen] = useState(false);
  const models = day.lines.filter(line => line.kind !== "sandbox").length;
  return (
    <Collapsible open={open} onOpenChange={setOpen} render={<tbody />} className="border-b last:border-b-0">
      <TableRow
        data-open={open || undefined}
        className="hover:bg-muted/50 data-open:bg-muted/40 cursor-pointer border-0 max-sm:h-13"
        onClick={event => {
          if (!(event.target as HTMLElement).closest("button")) setOpen(value => !value);
        }}
      >
        <TableCell className="max-w-0">
          <CollapsibleTrigger
            className="focus-visible:ring-ring flex w-full min-w-0 cursor-pointer items-center gap-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            <ChevronRight
              aria-hidden="true"
              className={cn("text-muted-foreground size-4 shrink-0 transition-transform duration-150 ease-out motion-reduce:transition-none", open && "rotate-90")}
            />
            <span className="text-sm/5 font-medium">{formatDay(day.day)}</span>
            {today && <span className="text-muted-foreground">· so far</span>}
            <span className="sr-only">, show spend by model</span>
          </CollapsibleTrigger>
          <TableMeta className="pl-5.5 sm:hidden">
            {formatCount(day.calls)} {day.calls === 1 ? "call" : "calls"} · {models} {models === 1 ? "model" : "models"}
          </TableMeta>
        </TableCell>
        <TableCell numeric className={cn(W.calls, "hidden font-mono sm:table-cell")}>{formatCount(day.calls)}</TableCell>
        <TableCell numeric className={cn(W.tokens, "hidden font-mono md:table-cell")}>{tokens(day.input)}</TableCell>
        <TableCell numeric className={cn(W.tokens, "hidden font-mono md:table-cell")}>{tokens(day.output)}</TableCell>
        <TableCell numeric className={cn(W.spend, "align-top font-mono sm:align-middle")}>{formatUsd(day.cost)}</TableCell>
      </TableRow>
      <tr>
        <td colSpan={5} className="p-0">
          <CollapsibleContent>
            <table className="bg-muted/80 w-full text-[13px]/5">
              <tbody>
                {day.lines.map(line => {
                  const second = lineSummary(line);
                  return (
                    <tr
                      key={line.key}
                      className={cn(
                        "h-11 border-t",
                        line.kind === "sandbox" && models > 0 ? "border-strong" : "border-dashed",
                        second && "max-sm:h-13",
                      )}
                    >
                      <td className={cn("max-w-0 py-1.5 pr-3", UNDER_DATE)}>
                        <LineLabel line={line} className="text-muted-foreground block" />
                        {second && <TableMeta className="sm:hidden">{second}</TableMeta>}
                      </td>
                      <td className={cn(W.calls, "text-muted-foreground hidden px-3 py-1.5 text-right font-mono tabular-nums sm:table-cell")}>{calls(line)}</td>
                      <td className={cn(W.tokens, "text-muted-foreground hidden px-3 py-1.5 text-right font-mono tabular-nums md:table-cell")}>{lineTokens(line, line.input)}</td>
                      <td className={cn(W.tokens, "text-muted-foreground hidden px-3 py-1.5 text-right font-mono tabular-nums md:table-cell")}>{lineTokens(line, line.output)}</td>
                      <td className={cn(W.spend, "text-muted-foreground px-3 py-1.5 text-right align-top font-mono tabular-nums sm:align-middle")}>{formatUsd(line.cost)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </CollapsibleContent>
        </td>
      </tr>
    </Collapsible>
  );
}

const spendColumns = { Definition: "definition_slug", Tool: "tool_name", User: "user_id" };
type SpendGroup = keyof typeof spendColumns;

function SpendBreakdown({ days }: { days: number }) {
  const [group, setGroup] = useState<SpendGroup>();
  return (
    <section className="mt-8 space-y-3">
      <div>
        <h2 className="text-[15px]/[22px] font-semibold">Spend breakdown</h2>
        <Meta>Definition and user show the full cost of finished runs. Tool shows only direct tool charges.</Meta>
      </div>
      <ToggleGroup aria-label="Group spend by" value={group ? [group] : []} onValueChange={value => setGroup(value[0] as SpendGroup)}>
        {Object.keys(spendColumns).map(name => <ToggleGroupItem key={name} value={name}>{name}</ToggleGroupItem>)}
      </ToggleGroup>
      {group && <SpendRows key={group + days} group={group} days={days} />}
    </section>
  );
}

interface SpendResult {
  rows: { label: string | null; spend: number | null }[];
  cut: boolean;
  coverage: {
    note?: string; dataStartAt: string | null; queueDepth: number | null; deliveryFailures: number | null; deliveryDrops: number | null;
    costs: { pendingCount: number | null; unresolvedCount: number | null; unpricedCount: number | null; estimatedCount: number | null };
  };
}

function SpendRows({ group, days }: { group: SpendGroup; days: number }) {
  const [result, setResult] = useState<SpendResult>();
  const [error, setError] = useState<string>();
  const now = Date.now();
  const start = utcDay(now, days - 1);
  const sql = `SELECT NULLIF(${spendColumns[group]}, '') AS label, SUM(cost_usd) AS spend
    FROM ${group === "Tool" ? "calls WHERE call_kind = 'tool' AND" : "runs WHERE"}
    ts >= '${start}T00:00:00.000Z' AND ts < '${utcDay(now, -1)}T00:00:00.000Z'
    GROUP BY 1 ORDER BY spend DESC NULLS LAST, label`;
  useEffect(() => {
    const controller = new AbortController();
    void api<SpendResult>("/v2/analytics/sql", { body: { sql }, signal: controller.signal })
      .then(setResult, err => { if (!controller.signal.aborted) setError(String(err)); });
    return () => controller.abort();
  }, [sql]);

  if (error) return <ErrorAlert title="Spend breakdown unavailable" error={error} />;
  if (!result) return <Skeleton className="h-10 w-full" />;
  const { rows, cut, coverage: c } = result;
  const incomplete = !c.dataStartAt || c.dataStartAt.slice(0, 10) > start || c.queueDepth || c.deliveryFailures || c.deliveryDrops
    || c.costs.pendingCount || c.costs.unresolvedCount || c.costs.unpricedCount || c.costs.estimatedCount;
  return (
    <>
      <Meta>
        {cut && `Only the highest spending groups are shown (${rows.length}). `}
        {c.note || (incomplete ? "Coverage may be incomplete or include provisional costs." : "Recent activity may still be arriving.")}
      </Meta>
      {!rows.length ? <Meta>No records for this range.</Meta> : (
        <TableFrame>
          <Table>
            <TableHeader><TableRow><TableHead>{group}</TableHead><TableHead numeric>Spend</TableHead></TableRow></TableHeader>
            <TableBody>
              {rows.map(({ label, spend }) => (
                <TableRow key={label ?? ""}>
                  <TableCell className="max-w-0"><TableName>{label || "Unattributed"}</TableName></TableCell>
                  <TableCell numeric className="w-28 font-mono">{formatUsdPrecise(spend)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableFrame>
      )}
    </>
  );
}

function useAdmissionEventsSummary(days: number) {
  return useApi<AdmissionEventsSummary>(`/v2/admission-events/summary?days=${days}&groupBy=kind`);
}

function Limits({ days }: { days: number }) {
  const { data, error } = useAdmissionEventsSummary(days);
  const totals = data?.totals;
  const wait = (ms: number | null) => ms === null ? <EmptyCell /> : formatDuration(ms);
  return (
    <Card className="mt-8">
      <CardHeader>
        <CardTitle>Limits</CardTitle>
        {error ? <CardDescription>Limits are unavailable.</CardDescription> : totals?.events === 0 && (
          <CardDescription>No concurrency, rate, queue, or browser limits hit in this window.</CardDescription>
        )}
      </CardHeader>
      {!error && (!totals ? <CardContent><Skeleton className="h-5 w-full" /></CardContent> : totals.events > 0 && (
        <CardContent>
          <Stats items={[
            { label: "Refused", value: formatCount(totals.refused) },
            { label: "Queued", value: formatCount(totals.queued) },
            { label: "Expired", value: formatCount(totals.expired) },
            { label: "p90 wait", value: wait(totals.p90WaitMs) },
          ]} />
          <TableFrame>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Kind</TableHead>
                  <TableHead numeric>Events</TableHead>
                  <TableHead numeric>Avg wait</TableHead>
                  <TableHead numeric>p90 wait</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.groups.map(group => (
                  <TableRow key={group.key}>
                    <TableCell>{group.key.replaceAll("_", " ")}</TableCell>
                    <TableCell numeric className="font-mono">{formatCount(group.events)}</TableCell>
                    <TableCell numeric className="font-mono">{wait(group.avgWaitMs)}</TableCell>
                    <TableCell numeric className="font-mono">{wait(group.p90WaitMs)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableFrame>
        </CardContent>
      ))}
    </Card>
  );
}
