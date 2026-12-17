import { Table, TableBody, TableFrame, TableHeader, TableMeta, TableRow } from "@/components/ui/table";
import { openDrawer } from "@/lib/drawers";
import { formatCount, formatSpend } from "@/lib/time-words";
import type { FailedSpend } from "../usage/model";
import { Cell, Defined, Head, LinkRow, RowButton, TotalRow } from "../usage/obs-table";
import { plural, shareWords } from "../usage/words";
import { causeName } from "./failure-causes";

/** What failed runs cost, each run once, under the issue its last error belongs to. Rows open that issue. */
export function FailedSpendTable({ data }: { data: FailedSpend }) {
  const { causes, other, total } = data;
  return (
    <TableFrame>
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <Head>Cause</Head>
            <Head numeric className="w-[14%]">Failed runs</Head>
            <Head numeric className="w-[18%]"><Defined tip="Its part of what failed runs cost, so the column adds up to 100%.">Share</Defined></Head>
            <Head numeric className="w-[16%]">Spend</Head>
          </TableRow>
        </TableHeader>
        <TableBody>
          {causes.map(cause => {
            const { tool, words } = causeName(cause);
            const open = () => openDrawer("issue", cause.key);
            return (
              <LinkRow key={cause.key} lines={2} onOpen={open}>
                <Cell className="max-w-0">
                  <RowButton onClick={open}>
                    {tool && <span className="font-mono text-xs/5">{tool}</span>}{tool ? " " + words : words}
                  </RowButton>
                  <TableMeta>{plural(cause.people, "person", "people")}</TableMeta>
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
