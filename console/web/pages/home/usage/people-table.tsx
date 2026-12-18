import { InlineLink } from "@/components/obs/inline-link";
import { EmptyCell, Table, TableBody, TableFrame, TableHead, TableHeader, TableMeta, TableRow } from "@/components/ui/table";
import { openDrawer } from "@/lib/drawers";
import { formatAgo, formatCount, formatDayLabel, formatSpend } from "@/lib/time-words";
import type { People, PeopleSort, PersonRow } from "./model";
import { Cell, DEFINITIONS, Defined, LinkRow, RowButton, SortHead, TableFooter } from "./obs-table";
import { plural } from "./words";

const sortWords: Record<PeopleSort, string> = { runs: "by runs", spend: "by spend", lastSeen: "by last seen" };

function agentLine(row: PersonRow) {
  if (!row.agent) return undefined;
  return row.agentCount > 1 ? `${row.agent} and ${plural(row.agentCount - 1, "other agent", "other agents")}` : row.agent;
}

/** By person: the most active people in the range. Each row opens that person. */
export function PeopleTable({ data, sort, onSort, people, shown, onMore, onFewer }: {
  data: People; sort: PeopleSort; onSort: (sort: PeopleSort) => void;
  /** Everyone with a run in the range. */
  people: number; shown: number; onMore?: () => void; onFewer?: () => void;
}) {
  const head = { sort, onSort };
  const rows = data.rows.slice(0, shown);
  const summary = [
    plural(people, "person", "people"),
    data.newPeople !== undefined && `${formatCount(data.newPeople)} new`,
    rows.length < people && `top ${formatCount(rows.length)} ${sortWords[sort]}`,
  ].filter(Boolean).join(" · ");
  return (
    <TableFrame>
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Person</TableHead>
            <TableHead numeric>First seen</TableHead>
            <SortHead label="Runs" value="runs" {...head} />
            <TableHead numeric><Defined tip={DEFINITIONS.goals}>Goals reached</Defined></TableHead>
            <SortHead label="Spend" value="spend" {...head} />
            <SortHead label="Last seen" value="lastSeen" {...head} />
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map(row => {
            const open = () => openDrawer("person", row.id);
            const agent = agentLine(row);
            return (
              <LinkRow key={row.id} lines={agent ? 2 : 1} onOpen={open}>
                <Cell className="max-w-80">
                  <RowButton onClick={open}>{row.id}</RowButton>
                  {agent && <TableMeta>{agent}</TableMeta>}
                </Cell>
                <Cell numeric>{row.firstSeen ? formatDayLabel(row.firstSeen) : <EmptyCell label="Not known" />}</Cell>
                <Cell numeric>{formatCount(row.runs)}</Cell>
                <Cell numeric>{formatCount(row.goalHits)}</Cell>
                <Cell numeric>{formatSpend(row.spend)}</Cell>
                <Cell numeric>{formatAgo(row.lastSeen)}</Cell>
              </LinkRow>
            );
          })}
        </TableBody>
      </Table>
      <TableFooter links={(onMore || onFewer) && (
        <>
          {onFewer && <InlineLink onClick={onFewer}>Show fewer</InlineLink>}
          {onMore && <InlineLink onClick={onMore}>Show 25 more</InlineLink>}
        </>
      )}>
        {summary}
      </TableFooter>
    </TableFrame>
  );
}
