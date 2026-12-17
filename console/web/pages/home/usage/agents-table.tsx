import { EmptyCell, Table, TableBody, TableFrame, TableHeader, TableMeta, TableRow } from "@/components/ui/table";
import { navigate } from "@/lib/router";
import { formatCount, formatPercent, formatSpend } from "@/lib/time-words";
import type { AgentRow, AgentRows } from "./model";
import { Cell, Change, DEFINITIONS, Defined, Head, LinkRow, RowLink, TotalRow } from "./obs-table";
import { formatDurationShort } from "./words";

const agentHref = (slug: string) => `agents/${encodeURIComponent(slug)}`;

function Failed({ row }: { row: AgentRow }) {
  return (
    <>
      <span className="block tabular-nums">{formatCount(row.failedRuns)}</span>
      {row.failedRuns > 0 && <TableMeta className="tabular-nums">{formatPercent(row.failedRuns / row.runs, 1)} of runs</TableMeta>}
    </>
  );
}

const duration = (ms: number | null) => formatDurationShort(ms) ?? <EmptyCell />;

/** By agent: one row an agent with runs in the range or the one before, then the total. Rows open the agent. */
export function AgentsTable({ data, column, comparable }: { data: AgentRows; column: string; comparable: boolean }) {
  const cells = (row: AgentRow) => (
    <>
      <Cell numeric>{formatCount(row.runs)}</Cell>
      <Cell numeric><Change current={row.runs} previous={row.previousRuns} comparable={comparable} /></Cell>
      <Cell numeric>{row.people || !row.runs ? formatCount(row.people) : <span className="text-muted-foreground">No person</span>}</Cell>
      <Cell numeric className="py-2"><Failed row={row} /></Cell>
      <Cell numeric>{duration(row.p50Ms)}</Cell>
      <Cell numeric>{duration(row.p95Ms)}</Cell>
      <Cell numeric>{formatSpend(row.spend)}</Cell>
    </>
  );
  return (
    <TableFrame>
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <Head>Agent</Head>
            <Head numeric><Defined tip={DEFINITIONS.runs}>Runs</Defined></Head>
            <Head numeric>{column}</Head>
            <Head numeric>People</Head>
            <Head numeric><Defined tip={DEFINITIONS.failedRuns}>Failed</Defined></Head>
            <Head numeric><Defined tip={DEFINITIONS.typical}>Typical reply</Defined></Head>
            <Head numeric><Defined tip={DEFINITIONS.slowest}>Slowest 5%</Defined></Head>
            <Head numeric>Spend</Head>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.rows.map(row => row.agent ? (
            <LinkRow key={row.agent} lines={2} onOpen={() => navigate(agentHref(row.agent))}>
              <Cell className="max-w-64"><RowLink to={agentHref(row.agent)}>{row.agent}</RowLink></Cell>
              {cells(row)}
            </LinkRow>
          ) : (
            <TableRow key="" lines={2}>
              <Cell className="max-w-64">
                <span className="block text-sm/5 font-medium">No agent</span>
                <TableMeta>Sessions not made from an agent</TableMeta>
              </Cell>
              {cells(row)}
            </TableRow>
          ))}
          {data.rows.length > 1 && (
            <TotalRow>
              <Cell>Total</Cell>
              {cells(data.total)}
            </TotalRow>
          )}
        </TableBody>
      </Table>
    </TableFrame>
  );
}
