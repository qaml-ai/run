import { EmptyCell, Table, TableBody, TableFrame, TableHead, TableHeader, TableMeta, TableRow } from "@/components/ui/table";
import { agentPath } from "@/lib/config-changes";
import { navigate } from "@/lib/router";
import { formatCount, formatPercent, formatSpend } from "@/lib/time-words";
import type { AgentRow, AgentRows } from "./model";
import { Cell, Change, DEFINITIONS, Defined, LinkRow, RowLink, TotalRow } from "./obs-table";
import { UNTITLED } from "./queries";
import { formatDurationShort } from "./words";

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
      {comparable && <Cell numeric><Change current={row.runs} previous={row.previousRuns} comparable={comparable} /></Cell>}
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
            <TableHead>Agent</TableHead>
            <TableHead numeric><Defined tip={DEFINITIONS.runs}>Runs</Defined></TableHead>
            {comparable && <TableHead numeric>{column}</TableHead>}
            <TableHead numeric>People</TableHead>
            <TableHead numeric><Defined tip={DEFINITIONS.failedRuns}>Failed</Defined></TableHead>
            <TableHead numeric><Defined tip={DEFINITIONS.typical}>Typical reply</Defined></TableHead>
            <TableHead numeric><Defined tip={DEFINITIONS.slowest}>Slowest 5%</Defined></TableHead>
            <TableHead numeric>Spend</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.rows.map(row => row.agent && row.agent !== UNTITLED ? (
            <LinkRow key={row.agent} lines={2} onOpen={() => navigate(agentPath(row.agent))}>
              <Cell className="max-w-64"><RowLink to={agentPath(row.agent)}>{row.agent}</RowLink></Cell>
              {cells(row)}
            </LinkRow>
          ) : (
            <TableRow key={row.agent} lines={2}>
              <Cell className="max-w-64">
                <span className="block text-sm/5 font-medium">{row.agent ? "Untitled agents" : "No agent"}</span>
                <TableMeta>{row.agent ? "One for each session started without an agent" : "Sessions not made from an agent"}</TableMeta>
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
