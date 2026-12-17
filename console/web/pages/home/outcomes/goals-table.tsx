import { InlineLink, inlineLinkStyle } from "@/components/obs/inline-link";
import { EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableName, TableRow } from "@/components/ui/table";
import { GOALS_GUIDE } from "@/lib/docs";
import { formatCount } from "@/lib/time-words";
import { type GoalRow } from "./data";
import { Bone, GoalWords, LoadError } from "./parts";
import { formatShare, goalHow, shareChange } from "./words";

const yourGoals = (n: number) => n === 1 ? "your goal" : `any of your ${n} goals`;
const listing = (names: string[]) => names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names.at(-1);

/**
 * One line in place of the table: no goals, or none that apply under the agent filter. The console can't make goals,
 * so it says where they're made and links to how they work.
 */
export function NoGoals({ agent }: { agent?: string }) {
  return (
    <TableFrame className="flex min-h-14 flex-wrap items-center gap-x-1.5 gap-y-1 px-4 py-3 text-sm/5">
      <span>{agent ? `${agent} has no goals.` : "No goals yet."} Goals are set with the API or your coding tool</span>
      <span aria-hidden="true" className="text-muted-foreground">·</span>
      <a href={GOALS_GUIDE} target="_blank" rel="noreferrer" className={inlineLinkStyle + " focus-visible:ring-ring outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background"}>
        How goals work<span className="sr-only"> (opens in a new tab)</span>
      </a>
    </TableFrame>
  );
}

/** A goal per row, measured over people until goal tries exist: who it applies to, who reached it, the share. */
export function GoalsTable({ rows, loading, failed, unavailable, onRetry, vs, agent, when, onOpen }: {
  rows?: GoalRow[]; loading: boolean; failed: boolean; unavailable?: boolean; onRetry: () => void;
  vs: string; agent?: string; when: string; onOpen: (slug: string) => void;
}) {
  if (unavailable) {
    return (
      <TableFrame className="px-4 py-4">
        <p role="status" className="text-muted-foreground text-[13px]/5">
          Goals can't be counted right now. Your agents are running normally.{" "}
          <InlineLink onClick={() => void onRetry()}>Try again</InlineLink>
        </p>
      </TableFrame>
    );
  }
  if (failed) return <TableFrame className="px-4 py-4"><LoadError what="your goals" onRetry={onRetry} /></TableFrame>;
  if (loading || !rows) {
    return (
      <TableFrame className="flex flex-col gap-3 px-3 py-4">
        {[0, 1, 2].map(i => <Bone key={i} className="h-8 w-full" />)}
      </TableFrame>
    );
  }
  // Under an agent filter, a goal this agent never reached in either period is only noise in the table.
  const quiet = agent ? rows.filter(r => !r.current.reached && !r.previous.reached) : [];
  const shown = rows.filter(r => !quiet.includes(r));
  if (!shown.length) {
    return (
      <TableFrame className="flex min-h-14 items-center px-4 py-3 text-sm/5">
        <span>{agent} didn't reach {yourGoals(rows.length)} {when}.</span>
      </TableFrame>
    );
  }
  // When every goal applies to the same people, the description names the number once instead of a repeated column.
  const peopleDiffer = new Set(shown.map(r => r.current.eligible)).size > 1;
  const late = shown.filter(r => r.goal.matcher.kind === "customer_event");
  return (
    <TableFrame>
      <Table className="table-fixed">
        <colgroup>
          <col className="w-[22%]" /><col />{peopleDiffer && <col className="w-[10%]" />}<col className="w-[10%]" /><col className="w-[9%]" /><col className="w-[18%]" />
        </colgroup>
        <TableHeader>
          <TableRow>
            <TableHead>Goal</TableHead>
            <TableHead>How it's counted</TableHead>
            {peopleDiffer && <TableHead numeric>People</TableHead>}
            <TableHead numeric>Reached</TableHead>
            <TableHead numeric>Share</TableHead>
            <TableHead numeric>{vs}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {shown.map(({ goal, current, previous }) => {
            const change = shareChange(current.rate, previous.rate);
            return (
              <TableRow key={goal.slug} lines={2} className="cursor-pointer" onClick={() => onOpen(goal.slug)}>
                <TableCell>
                  <TableName>
                    <button type="button" className={inlineLinkStyle + " focus-visible:ring-ring cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-offset-2"}
                      onClick={event => { event.stopPropagation(); onOpen(goal.slug); }}>
                      {goal.name || goal.slug}
                    </button>
                  </TableName>
                </TableCell>
                <TableCell className="text-muted-foreground truncate">
                  <GoalWords words={goalHow(goal)} />
                </TableCell>
                {peopleDiffer && <TableCell numeric>{current.eligible === undefined ? <EmptyCell label="Not counted" /> : formatCount(current.eligible)}</TableCell>}
                <TableCell numeric>{formatCount(current.reached)}</TableCell>
                <TableCell numeric>{formatShare(current.rate)}</TableCell>
                <TableCell numeric className="text-muted-foreground">
                  {change ? <>{change.arrow && <span aria-hidden="true" className="mr-1">{change.arrow}</span>}
                    <span className="sr-only">{change.arrow === "↓" ? "down " : change.arrow === "↑" ? "up " : ""}</span>{change.text}</> : "–"}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {late.length > 0 && (
        <p className="text-muted-foreground border-t px-3 py-3 text-[13px]/5">
          {listing(late.map(r => r.goal.name || r.goal.slug))} can still be reached after a run ends, so {late.length === 1 ? "its" : "their"} latest numbers can rise.
        </p>
      )}
      {quiet.length > 0 && (
        <p className="text-muted-foreground border-t px-3 py-3 text-[13px]/5">
          {agent} reached none of these {when}: {listing(quiet.map(r => r.goal.name || r.goal.slug))}.
        </p>
      )}
    </TableFrame>
  );
}
