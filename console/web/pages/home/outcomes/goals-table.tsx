import { inlineLinkStyle, InlineLink } from "@/components/obs/inline-link";
import { Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableName, TableRow } from "@/components/ui/table";
import { formatCount } from "@/lib/time-words";
import type { GoalRow } from "./data";
import { Bone, GoalWords, LoadError } from "./parts";
import { formatRate, goalHow, rateChange } from "./words";

const listing = (names: string[]) => names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " and " + names.at(-1);

/** One line in place of the table: no goals, or none that apply under the agent filter. */
export function NoGoals({ agent }: { agent?: string }) {
  return (
    <TableFrame className="flex min-h-14 items-center justify-between gap-4 px-4 py-3 text-sm/5">
      <span>{agent ? `${agent} has no goals.` : "No goals yet."} Goals come from your evals.</span>
      <span className="shrink-0 text-[13px]/5"><InlineLink to="evals">Open Evals</InlineLink></span>
    </TableFrame>
  );
}

export function GoalsTable({ rows, loading, failed, onRetry, vs, agent, when, onOpen }: {
  rows?: GoalRow[]; loading: boolean; failed: boolean; onRetry: () => void;
  vs: string; agent?: string; when: string; onOpen: (slug: string) => void;
}) {
  if (failed) return <TableFrame className="px-4 py-4"><LoadError what="your goals" onRetry={onRetry} /></TableFrame>;
  if (loading || !rows) {
    return (
      <TableFrame className="flex flex-col gap-3 px-3 py-4">
        {[0, 1, 2].map(i => <Bone key={i} className="h-8 w-full" />)}
      </TableFrame>
    );
  }
  // Under an agent filter, a goal this agent never reached in either period is only noise in the table.
  const quiet = agent ? rows.filter(r => !r.current.reachedRuns && !r.previous.reachedRuns) : [];
  const shown = rows.filter(r => !quiet.includes(r));
  if (!shown.length) {
    return (
      <TableFrame className="flex min-h-14 items-center px-4 py-3 text-sm/5">
        {agent} reached none of your goals {when}.
      </TableFrame>
    );
  }
  return (
    <TableFrame>
      <Table className="table-fixed">
        <colgroup>
          <col className="w-[20%]" /><col /><col className="w-[13%]" /><col className="w-[10%]" /><col className="w-[9%]" /><col className="w-[17%]" />
        </colgroup>
        <TableHeader>
          <TableRow>
            <TableHead>Goal</TableHead>
            <TableHead>How it's counted</TableHead>
            <TableHead numeric>Runs it applies to</TableHead>
            <TableHead numeric>Reached</TableHead>
            <TableHead numeric>Rate</TableHead>
            <TableHead numeric>{vs}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {shown.map(({ goal, current, previous }) => {
            const change = rateChange(current.rate, previous.rate);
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
                <TableCell numeric>{formatCount(current.eligibleRuns)}</TableCell>
                <TableCell numeric>{formatCount(current.reachedRuns)}</TableCell>
                <TableCell numeric>{formatRate(current.rate)}</TableCell>
                <TableCell numeric className="text-muted-foreground">
                  {change ? <>{change.arrow && <span aria-hidden="true" className="mr-1">{change.arrow}</span>}
                    <span className="sr-only">{change.arrow === "↓" ? "down " : change.arrow === "↑" ? "up " : ""}</span>{change.text}</> : "–"}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {quiet.length > 0 && (
        <p className="text-muted-foreground border-t px-3 py-3 text-[13px]/5">
          {agent} reached none of these {when}: {listing(quiet.map(r => r.goal.name || r.goal.slug))}.
        </p>
      )}
    </TableFrame>
  );
}
