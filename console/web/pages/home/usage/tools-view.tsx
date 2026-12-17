import { useState } from "react";
import { EmptyCell, Table, TableBody, TableFrame, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Parts } from "@/components/obs/issue-table";
import { openRuns } from "@/components/obs/drawers/runs-filter";
import { openDrawer } from "@/lib/drawers";
import type { IssueView } from "@/lib/issue-model";
import type { HomeState } from "@/lib/home-state";
import { formatChange, formatCount, formatPercent, formatSpend } from "@/lib/time-words";
import { ChartCard, DailyChart, type KeyItem } from "./daily-chart";
import type { ToolRow, Tools } from "./model";
import { Cell, DEFINITIONS, Defined, LinkRow, MetaLink, RowButton, SortHead, TableFooter } from "./obs-table";
import { formatDurationShort, periodWords, shareWords, spanLabel } from "./words";

type ToolSort = "calls" | "failed" | "slow" | "spend";
const SCALE_MS = 10_000;
const sorters: Record<ToolSort, (row: ToolRow) => number> = {
  calls: row => row.calls,
  failed: row => (row.calls ? row.failed / row.calls : 0),
  slow: row => row.p95Ms ?? -1,
  spend: row => row.spend,
};

/** The runs that called a tool in this range, whatever their outcome. */
export function openToolRuns(tool: string, { window, agent }: Pick<HomeState, "window" | "agent">) {
  openRuns({ calledTool: tool, since: window.since, until: window.until, agent });
}

/** A typical call in ink over the slowest 5% in grey, on one 0–10 s scale. A mark at the end: past the scale. */
function Lane({ p50, p95 }: { p50: number | null; p95: number | null }) {
  if (p50 == null || p95 == null) return null;
  const width = (ms: number) => `${Math.min(100, (ms / SCALE_MS) * 100)}%`;
  return (
    <span aria-hidden="true" className="relative block h-1.5 w-full min-w-20 bg-[var(--border)]">
      <span className="absolute inset-y-0 left-0 bg-[var(--chart-4)] dark:bg-[var(--chart-2)]" style={{ width: width(p95) }} />
      <span className="bg-foreground absolute inset-y-0 left-0" style={{ width: width(p50) }} />
      {p95 > SCALE_MS && <span className="bg-foreground absolute -inset-y-1 right-0 w-0.5" />}
    </span>
  );
}

function Failed({ row }: { row: ToolRow }) {
  if (!row.failed) return <span className="text-muted-foreground">0</span>;
  const rate = row.failed / row.calls;
  const share = rate < 0.001 ? "<0.1%" : formatPercent(rate, rate < 0.1 ? 1 : 0);
  return <>{formatCount(row.failed)} <span className="text-muted-foreground">· {share}</span></>;
}

/** By tool: calls a day with failures in red, then every tool the agents called. Rows open the runs that called it. */
export function ToolsView({ state, data, comparable, issues }: {
  state: HomeState; data: Tools; comparable: boolean;
  /** By tool, the issue its failed runs mostly belong to, named as the Issues list names it. */
  issues?: Map<string, IssueView>;
}) {
  const [sort, setSort] = useState<ToolSort>("calls");
  const words = periodWords(state);
  const rows = [...data.rows].sort((a, b) => sorters[sort](b) - sorters[sort](a) || a.tool.localeCompare(b.tool));
  const before = data.days.filter(day => !day.inRange).map(day => day.day);
  const during = data.days.filter(day => day.inRange).map(day => day.day);
  const keyItems: KeyItem[] = [
    ...(before.length ? [{ label: spanLabel(before), tone: "muted" as const }] : []),
    { label: spanLabel(during), tone: "strong" },
    { label: "Failed", tone: "error" },
  ];
  const chartRows = data.days.map(day => ({
    ...day,
    before: day.inRange ? 0 : day.calls - day.failed, beforeFailed: day.inRange ? 0 : day.failed,
    during: day.inRange ? day.calls - day.failed : 0, duringFailed: day.inRange ? day.failed : 0,
  }));
  const { current, previous } = data;
  const head = { sort, onSort: setSort };
  return (
    <div className="flex flex-col gap-4">
      <ChartCard
        title="Tool calls a day"
        keyItems={keyItems}
        figures={[
          {
            label: "Tool calls", value: formatCount(current.calls),
            note: comparable ? formatChange(current.calls, previous.calls, { then: words.then, kind: "count" }) : undefined,
          },
          { label: "Failed", value: formatCount(current.failed), note: current.calls ? `${formatPercent(current.failed / current.calls, 1)} of calls` : undefined },
          { label: "Spend on tools", value: formatSpend(current.spend) },
        ]}
      >
        <DailyChart
          rows={chartRows} height={120} empty="No tool calls on these days." ariaLabel="Tool calls a day, failed calls in red"
          series={[
            { key: "before", tone: "muted" }, { key: "beforeFailed", tone: "error", opacity: 0.45 },
            { key: "during", tone: "strong" }, { key: "duringFailed", tone: "error" },
          ]}
          max={Math.max(0, ...data.days.map(day => day.calls))}
          picked={state.day} onPick={state.setDay}
          tooltip={row => `${row.isToday ? "Today" : spanLabel([row.day])} · ${formatCount(row.calls)} calls · ${formatCount(row.failed)} failed`}
        />
      </ChartCard>
      {rows.length === 0 ? null : (
        <TableFrame>
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>Tool</TableHead>
                <SortHead label="Calls" value="calls" {...head} />
                <SortHead label="Failed" value="failed" {...head} />
                <SortHead label="Typical · slowest 5%" value="slow" {...head} className="w-[260px]" />
                <TableHead numeric><Defined tip={DEFINITIONS.toolShare}>Share of run time</Defined></TableHead>
                <SortHead label="Spend" value="spend" {...head} />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map(row => {
                const open = () => openToolRuns(row.tool, state);
                const issue = issues?.get(row.tool);
                return (
                  <LinkRow key={row.tool} onOpen={open} lines={issue ? 2 : 1}>
                    <Cell className="max-w-64">
                      <RowButton onClick={open} className="font-mono text-xs/5">{row.tool}</RowButton>
                      {issue && (
                        <MetaLink onClick={() => openDrawer("issue", issue.key)}>
                          Issue: <Parts parts={issue.title} />
                        </MetaLink>
                      )}
                    </Cell>
                    <Cell numeric>{formatCount(row.calls)}</Cell>
                    <Cell numeric><Failed row={row} /></Cell>
                    <Cell numeric>
                      <span className="flex items-center gap-3">
                        <Lane p50={row.p50Ms} p95={row.p95Ms} />
                        <span className="shrink-0 tabular-nums">
                          {row.p50Ms == null ? <EmptyCell /> : <>{formatDurationShort(row.p50Ms)} <span className="text-muted-foreground">· {formatDurationShort(row.p95Ms)}</span></>}
                        </span>
                      </span>
                    </Cell>
                    <Cell numeric>{row.shareOfRunTime == null ? <EmptyCell /> : shareWords(row.shareOfRunTime, 1)}</Cell>
                    <Cell numeric>{formatSpend(row.spend)}</Cell>
                  </LinkRow>
                );
              })}
            </TableBody>
          </Table>
          <TableFooter>
            Bars run from 0 to 10 s: dark is a typical call, light the slowest 5%, and a mark at the end means slower
            than 10 s. Spend is what a tool charged by itself, like web search fees. Click a row to see the runs that called it.
          </TableFooter>
        </TableFrame>
      )}
    </div>
  );
}
