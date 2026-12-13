import { useMemo, type MouseEvent, type ReactNode } from "react";
import { Activity, ArrowRight, Plus } from "lucide-react";
import { DailyBars, LineLabel, ShareBar, shortModel } from "@/components/charts";
import { AgentModel } from "@/components/agent-model";
import { AgentName } from "@/components/agent-name";
import { EmptyState, ErrorAlert, PageHeader, Stats } from "@/components/common";
import { RelativeTime } from "@/components/relative-time";
import { Status } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { useApi, type AgentList, type AgentSummary, type Billing, type Channel, type UsageResponse } from "@/lib/api";
import { useAgentIndex, waitingCount } from "@/lib/agent-index";
import { listedAgents } from "@/lib/agents";
import { formatCount, formatUsd } from "@/lib/format";
import { useSetupClosed } from "@/lib/onboarding";
import { Link, navigate } from "@/lib/router";
import { agentStatus, byLastRun, latestRunFailed } from "@/lib/status";
import { changeWords, shortChange, summarizeUsage, type UsageLine } from "@/lib/usage";
import { cn } from "@/lib/utils";
import { errorLabel } from "@/pages/agent/errors";

const RANGE = 30;
const WEEK = 7 * 86_400_000;
/** Rows in Top models, running time and "N more models" included: as many as fit beside the chart. */
const TOP_ROWS = 6;
const AGENT_ROWS = 8;

/**
 * Home once setup is done: is everything OK, and what is it costing. First four figures, then the last 30 days of spend
 * beside the models behind it, then the agents, running first, with how many wait for a reply. Failures are said once,
 * in the Failed · 24h figure, which links to them: no panel or list order repeats them. Credit lives in the sidebar.
 */
export function OverviewPage({ billing }: { billing?: Billing }) {
  const usage = useApi<UsageResponse>(`/v2/usage?days=${2 * RANGE}`);
  // The console's one agent list, shared with the Agents page and the sidebar; a channel's test agent isn't listed.
  const index = useAgentIndex({ pollMs: 10_000 });
  // Channel names, so an agent a channel made reads as its channel and conversation.
  const channels = useApi<{ channels: Channel[] }>("/v2/channels").data?.channels;
  const setupClosed = useSetupClosed();
  const agents = useMemo(() => index.agents && listedAgents(index.agents), [index.agents]);
  const summary = useMemo(() => (usage.data ? summarizeUsage(usage.data, RANGE) : undefined), [usage.data]);
  const sorted = useMemo(() => agents && [...agents].sort(byLastRun), [agents]);
  // Waiting for a reply is a normal state, mostly for someone else to end (the person in a channel conversation, a
  // user of the account's app), and the list doesn't say whose: no panel, one quiet link in the agents panel to the
  // Agents list, which reads each one's question and says who replies.
  const waiting = waitingCount(index, agents);

  // Figures wait for both reads, so spend never flashes $0.00 before the page knows the account is quiet.
  const ready = summary && (agents || index.error) ? summary : undefined;
  // Nothing at all in 60 days of usage: there is nothing to chart yet. A run that fails before its first model call
  // spends nothing, so a failure in the last day keeps the figures: Failed · 24h is where Overview says it.
  const quiet = ready && agents && ready.lines.length === 0 && ready.prior <= 0 && !index.failures24h?.agents;

  return (
    <>
      <PageHeader
        title="Overview"
        info={`Figures cover all your agents: what's running this minute, which failed in the last 24 hours, and spend over the last ${RANGE} days, by UTC day. For more, Usage breaks spend down by agent, by model and by day, and each agent's page lists its runs.`}
        docs="pricing"
        docsLabel="Pricing docs"
        description={`What's running now, and what your agents cost over the last ${RANGE} days.`}
      />
      <ErrorAlert error={usage.error ?? index.error} />

      {quiet ? (
        <QuietAccount setupClosed={setupClosed} dormant={!!agents?.some(agent => Date.now() - agent.createdAt > 2 * RANGE * 86_400_000)} />
      ) : (
        <>
          <Figures summary={ready} agents={agents} total={index.complete ? undefined : index.total} failures={index.failures24h} billing={billing} />
          {/* Halves at 1024, where a third is too narrow for a model's name beside its change and spend; 2:1 from 1280. */}
          <div className="mb-4 grid grid-cols-1 gap-4 lg:grid-cols-2 xl:grid-cols-3">
            <SpendPanel summary={ready} />
            <TopModels summary={ready} />
          </div>
        </>
      )}

      {(!quiet || !!agents?.length) && <AgentsPanel agents={sorted} channels={channels} waiting={waiting} />}
    </>
  );
}

type Summary = ReturnType<typeof summarizeUsage>;

function Figures({ summary, agents, total, failures, billing }: {
  summary?: Summary;
  agents?: AgentSummary[];
  /** Every agent the account has, from the server; `agents` can hold fewer. */
  total?: number;
  failures?: AgentList["failures24h"];
  billing?: Billing;
}) {
  // Holding a slot, which is what the plan's limit counts.
  const running = agents?.filter(agent => agent.running).length;
  const limit = billing?.busyAgents.limit;
  const active = agents?.filter(agent => Date.now() - agent.updatedAt < WEEK).length;
  const loading = <Skeleton className="mt-1 h-7 w-16" />;
  return (
    <Stats
      items={[
        {
          label: `Spend · ${RANGE} days`,
          value: summary ? formatUsd(summary.totals.cost) : loading,
          extra: summary && <Meta>{changeWords(summary.totals.cost, summary.prior, RANGE)}</Meta>,
        },
        {
          label: "Model calls today",
          value: summary ? formatCount(summary.callsToday) : loading,
          extra: <Meta>Since 00:00 UTC</Meta>,
        },
        {
          // "2 of 10": the figure, then the plan's limit, in one value; the line under it says what the limit is.
          label: "Running now",
          value: running === undefined ? loading : (
            <>
              {formatCount(running)}
              {limit != null && <span className="text-muted-foreground text-base font-normal"> of {formatCount(limit)}</span>}
            </>
          ),
          // What "of 10" means, in the line itself: no (i) to open for it.
          extra: limit != null && <Meta>Your plan runs up to {formatCount(limit)} at once</Meta>,
        },
        // Agents with a failed run in the last day, in alert red above 0 and linking to them. A server from before run
        // status reports no failures: the slot shows the agent count, as it did.
        failures ? {
          label: "Failed · 24h",
          // "2 agents" in the figure (agents with a failed run), and the way to them on the line under it: one number for
          // one problem, so no count of runs beside it.
          value: (
            <>
              <span className={cn(failures.agents > 0 && "text-destructive")}>{formatCount(failures.agents)}</span>
              <span className="text-muted-foreground text-base font-normal"> {failures.agents === 1 ? "agent" : "agents"}</span>
            </>
          ),
          extra: failures.agents > 0
            ? <Meta><MoreLink to="agents?show=failed">Show them</MoreLink></Meta>
            : <Meta>No failed runs</Meta>,
        } : {
          label: "Agents",
          value: agents ? (
            <Link to="agents" className="decoration-foreground/30 underline-offset-4 hover:underline">
              {formatCount(total ?? agents.length)}
            </Link>
          ) : loading,
          extra: active !== undefined && agents?.length ? <Meta>{active ? `${formatCount(active)} active this week` : "None active this week"}</Meta> : undefined,
        },
      ]}
    />
  );
}

function Meta({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn("text-muted-foreground mt-1 text-[13px]/[18px]", className)}>{children}</p>;
}

function SpendPanel({ summary }: { summary?: Summary }) {
  return (
    <Card className="xl:col-span-2">
      <CardHeader>
        <CardTitle>Daily spend</CardTitle>
        <CardDescription>Last {RANGE} days. Days are UTC.</CardDescription>
        <CardAction><MoreLink to="usage">Usage</MoreLink></CardAction>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col">
        {!summary ? (
          <Skeleton className="min-h-44 flex-1" />
        ) : summary.totals.cost <= 0 ? (
          <p className="text-muted-foreground flex min-h-44 flex-1 items-center justify-center text-[13px]">
            Nothing spent in the last {RANGE} days.
          </p>
        ) : (
          <DailyBars
            className="flex-1"
            today={summary.today}
            bars={summary.daily.map(day => ({
              day: day.day,
              value: day.cost,
              parts: day.lines.map(line => ({ key: line.key, label: line.label, value: line.cost, mono: line.kind === "model" })),
            }))}
          />
        )}
      </CardContent>
    </Card>
  );
}

function TopModels({ summary }: { summary?: Summary }) {
  const all = summary?.lines.filter(line => line.cost > 0) ?? [];
  // Running time isn't a model: it keeps its own last row, under a rule.
  const running = all.find(line => line.kind === "sandbox");
  const models = all.filter(line => line.kind !== "sandbox");
  // Six rows fit beside the chart; past that, the top models and one row for the rest, so the panel always adds up to
  // the spend figure.
  const room = TOP_ROWS - (running ? 1 : 0);
  const shown = models.length > room ? models.slice(0, room - 1) : models;
  const rest = models.slice(shown.length);
  const change = (line: UsageLine) => summary && shortChange(line.cost, summary.priorByLine[line.key]);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Top models</CardTitle>
        <CardDescription>By spend, last {RANGE} days, vs the {RANGE} before.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col">
        {!summary ? (
          <Skeleton className="min-h-44 flex-1" />
        ) : all.length === 0 ? (
          <p className="text-muted-foreground flex min-h-44 flex-1 items-center justify-center text-[13px]">Nothing spent in the last {RANGE} days.</p>
        ) : (
          <ul className="grid grid-cols-1 gap-3.5">
            {shown.map(line => (
              <ModelRow key={line.key} total={summary.totals.cost} cost={line.cost} change={change(line)}>
                <LineLabel line={line} short />
              </ModelRow>
            ))}
            {rest.length > 0 && (
              <ModelRow total={summary.totals.cost} cost={rest.reduce((sum, line) => sum + line.cost, 0)}>
                <span className="text-muted-foreground">{rest.length} more models</span>
              </ModelRow>
            )}
            {running && (
              <ModelRow total={summary.totals.cost} cost={running.cost} change={change(running)} className="border-t pt-3.5">
                <LineLabel line={running} />
              </ModelRow>
            )}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/** One line of Top models: its name, how it moved against the 30 days before, its spend, and its share as a bar. */
function ModelRow({ children, cost, total, change, className }: {
  children: ReactNode; cost: number; total: number; change?: string; className?: string;
}) {
  return (
    // grid-cols-1 is minmax(0, 1fr) (here and on the list): a long model name truncates instead of pushing the change
    // and the spend past the card's edge, as it did at 1024 and 1280.
    <li className={cn("grid grid-cols-1 gap-1.5", className)}>
      <div className="flex items-baseline gap-3 text-[13px]/5">
        <span className="flex min-w-0 flex-1">{children}</span>
        {change && <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{change}</span>}
        <span className="shrink-0 font-mono tabular-nums">{formatUsd(cost)}</span>
      </div>
      <ShareBar value={cost} total={total} />
    </li>
  );
}

/**
 * A table's panel: its title row sits at the table's own 12px inset, so the title lines up with the first column.
 * Agents waiting for a reply, or whose latest run failed, keep their place by last run; the title row says how many
 * wait and links to them, sorted out by who answers.
 */
function AgentsPanel({ agents, channels, waiting }: {
  agents?: AgentSummary[];
  channels?: readonly Channel[];
  /** How many agents wait for a reply; undefined while unknown. */
  waiting?: number;
}) {
  const open = (event: MouseEvent<HTMLTableRowElement>, agent: AgentSummary) => {
    if ((event.target as HTMLElement).closest("a, button")) return;
    navigate(`agents/${agent.id}`);
  };
  return (
    <TableFrame>
      <div className="flex items-start justify-between gap-3 border-b px-3 py-3.5 max-sm:flex-col">
        <div className="grid gap-0.5">
          <h2 className="text-[15px]/[22px] font-semibold">Agents</h2>
          <p className="text-muted-foreground text-[13px]/[18px]">What's running first, then by last run.</p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-1 max-sm:justify-start">
          {!!waiting && <MoreLink to="agents?show=waiting">{formatCount(waiting)} waiting for a reply</MoreLink>}
          <MoreLink to="agents">All agents</MoreLink>
        </div>
      </div>
      {!agents ? (
        <div className="grid gap-3 p-3">
          <Skeleton className="h-5 w-full" />
          <Skeleton className="h-5 w-full" />
          <Skeleton className="h-5 w-2/3" />
        </div>
      ) : agents.length === 0 ? (
        <div className="flex flex-col items-start gap-3 px-3 py-5 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-muted-foreground text-[13px]/5">No agents right now. Ones you create here or from your code show up in this list.</p>
          <Button variant="outline" size="sm" render={<Link to="agents?new=1" />}><Plus data-icon="inline-start" />New agent</Button>
        </div>
      ) : (
        <Table>
          <TableHeader className="hidden sm:table-header-group">
            <TableRow className="hover:bg-transparent">
              <TableHead>Agent</TableHead>
              <TableHead className="w-36">Status</TableHead>
              <TableHead>Model</TableHead>
              <TableHead numeric className="w-32">Last run</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {agents.slice(0, AGENT_ROWS).map(agent => (
              // On phones the row carries a second line (model · last run), so it is 52px there. Model ids drop their
              // provider, as in Top models above.
              <TableRow key={agent.id} className="cursor-pointer max-sm:h-13" onClick={event => open(event, agent)}>
                <TableCell className="max-w-0 sm:w-[36%]">
                  <TableName to={`agents/${agent.id}`}><AgentName agentKey={agent.key} channels={channels} /></TableName>
                  {/* The Agents list's order: model, then when it last ran. */}
                  <TableMeta className="flex items-baseline gap-1 sm:hidden">
                    <span className="min-w-0 truncate font-mono text-xs"><AgentModel agent={agent} short={shortModel} suffix={false} /></span>
                    {agent.latestRun && <span className="shrink-0">· <LastRun agent={agent} /></span>}
                  </TableMeta>
                </TableCell>
                <TableCell className="w-0 text-right sm:w-auto sm:text-left">
                  <Status status={agentStatus(agent)} />
                </TableCell>
                <TableCell className="text-muted-foreground hidden max-w-0 truncate font-mono text-xs sm:table-cell">
                  <AgentModel agent={agent} short={shortModel} />
                </TableCell>
                <TableCell numeric className="text-muted-foreground hidden whitespace-nowrap sm:table-cell">
                  {agent.latestRun ? <LastRun agent={agent} /> : <EmptyCell label="No run reported yet" />}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </TableFrame>
  );
}

/** When an agent last ran, after its failure's class when that run failed: "Model error · 2m ago". */
function LastRun({ agent }: { agent: AgentSummary }) {
  const run = agent.latestRun;
  if (!run) return null;
  return latestRunFailed(agent) ? <>{errorLabel(run.error?.code)} · <RelativeTime value={run.at} /></> : <RelativeTime value={run.at} />;
}

/** A link that names where it goes, with an arrow: "All agents →". */
function MoreLink({ to, children }: { to: string; children: ReactNode }) {
  return (
    <Link
      to={to}
      className="text-foreground decoration-foreground/30 hover:decoration-foreground focus-visible:ring-ring inline-flex items-center gap-1 text-[13px]/5 font-medium whitespace-nowrap underline underline-offset-4 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      {children}
      <ArrowRight className="size-3.5" aria-hidden="true" />
    </Link>
  );
}

/** No usage in 60 days: one strip with the one thing to do next. */
function QuietAccount({ setupClosed, dormant }: { setupClosed: boolean; dormant: boolean }) {
  return (
    <EmptyState
      className="mb-4"
      icon={<Activity />}
      title={dormant ? `Nothing has run in the last ${RANGE} days` : "Nothing has run yet"}
      docs="quickstart"
      docsLabel="Quickstart docs"
      action={
        setupClosed
          ? <Button render={<Link to="agents?new=1" />}><Plus data-icon="inline-start" />New agent</Button>
          : <Button render={<Link to="start" />}>Run your first agent</Button>
      }
    >
      {dormant
        ? "Spend, model calls and running agents show up here when your agents run again."
        : "Once an agent runs, its spend, model calls and status show up here."}
    </EmptyState>
  );
}
