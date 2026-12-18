import { Parts } from "@/components/obs/issue-table";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableFrame, TableHead, TableHeader, TableMeta, TableRow } from "@/components/ui/table";
import { openDrawer } from "@/lib/drawers";
import type { HomeState } from "@/lib/home-state";
import { formatCount, formatSpend } from "@/lib/time-words";
import type { FailedSpend, FailureCause } from "../usage/model";
import { Cell, Defined, LinkRow, RowButton, TotalRow } from "../usage/obs-table";
import { shareWords } from "../usage/words";
import { useIssueViews } from "./failure-causes";

/** A cause the Issues list doesn't have (it didn't load): what the errors recorded, plainly. */
function Recorded({ cause }: { cause: FailureCause }) {
  const category = cause.category.replaceAll("_", " ");
  return cause.tool ? <><code className="font-mono text-xs">{cause.tool}</code> {category}</> : <>{category || "Unknown error"}</>;
}

/**
 * What failed runs cost, each run once, under the issue its last error belongs to. Each cause is named as the Issues
 * list names its issue, with the same second line, and opens that issue.
 */
export function FailedSpendTable({ data, state }: { data: FailedSpend; state: Pick<HomeState, "window" | "agent"> }) {
  const { causes, other, total } = data;
  const issues = useIssueViews(state);
  return (
    <TableFrame>
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Cause</TableHead>
            <TableHead numeric className="w-[14%]">Failed runs</TableHead>
            <TableHead numeric className="w-[18%]"><Defined tip="This cause's part of what all failed runs cost, so the column adds up to 100%.">Share of spend</Defined></TableHead>
            <TableHead numeric className="w-[16%]">Spend</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {causes.map(cause => {
            const issue = issues.byKey?.get(cause.key);
            const open = () => openDrawer("issue", cause.key);
            return (
              <LinkRow key={cause.key} lines={2} onOpen={open}>
                <Cell className="max-w-0">
                  {issues.loading ? (
                    <><Skeleton className="h-4 w-64 max-w-full rounded-none" /><Skeleton className="mt-1.5 h-3 w-40 max-w-full rounded-none" /></>
                  ) : (
                    <>
                      <RowButton onClick={open}>{issue ? <Parts parts={issue.title} /> : <Recorded cause={cause} />}</RowButton>
                      {issue && <TableMeta>{issue.kind} · <Parts parts={issue.detail} /></TableMeta>}
                    </>
                  )}
                </Cell>
                <Cell numeric>{formatCount(cause.failedRuns)}</Cell>
                <Cell numeric>{shareWords(cause.spend, total.spend)}</Cell>
                <Cell numeric>{formatSpend(cause.spend)}</Cell>
              </LinkRow>
            );
          })}
          {other.failedRuns > 0 && (
            <TableRow lines={2}>
              <Cell className="max-w-0">
                <span className="block text-sm/5 font-medium">Not part of an issue</span>
                <TableMeta>One-off failures, or no recorded cause</TableMeta>
              </Cell>
              <Cell numeric>{formatCount(other.failedRuns)}</Cell>
              <Cell numeric>{shareWords(other.spend, total.spend)}</Cell>
              <Cell numeric>{formatSpend(other.spend)}</Cell>
            </TableRow>
          )}
          <TotalRow>
            <Cell>Total</Cell>
            <Cell numeric>{formatCount(total.failedRuns)}</Cell>
            <Cell numeric>100%</Cell>
            <Cell numeric>{formatSpend(total.spend)}</Cell>
          </TotalRow>
        </TableBody>
      </Table>
    </TableFrame>
  );
}
