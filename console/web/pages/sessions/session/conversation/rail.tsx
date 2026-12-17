import type { ReactNode } from "react";
import { InlineLink } from "@/components/obs/inline-link";
import type { PersonDetail, SessionSchedule } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import { formatDayLabel, formatSpend } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { scheduleWords } from "../live";
import { allSessionsLabel, nextRunWords, plural } from "./words";

type Totals = { runs: number; spend: number };

/**
 * The card beside the conversation: who the session is for, or the schedule a job runs on. With nothing to say about
 * the person beyond the session's ID and start (which the header and the Runs tab have), there's no card.
 */
export function Rail({ className, ...props }: (
  | {
    job: false;
    /** The person's full name or the session's name, as the header shows it. */
    title: string;
    /** Their first name, for "All of Clara's sessions". */
    name?: string;
    personId?: string; person?: PersonDetail; sessions?: number; startedAt: number;
  }
  | { job: true; schedules: readonly SessionSchedule[] }
) & { sessionId: string; last7?: Totals; className?: string }) {
  const rows: [string, ReactNode][] = [];
  let title = "Schedule";
  let footer: ReactNode;
  if (props.job) {
    const cadence = scheduleWords(props.schedules);
    const next = nextRunWords(props.schedules);
    if (cadence) rows.push(["Runs", cadence]);
    if (next) rows.push(["Next run", next]);
    rows.push(["Session ID", <span className="font-mono text-xs break-all">{props.sessionId}</span>]);
  } else {
    const { name, personId, person, sessions } = props;
    title = props.title;
    if (personId) {
      rows.push(["Person ID", (
        <InlineLink onClick={() => openDrawer("person", personId)}>
          <span className="font-mono text-xs break-all">{personId}</span>
        </InlineLink>
      )]);
    }
    // The name in the title is one of them already.
    const aliases = person?.aliases.filter(alias => alias !== title && alias !== name && alias.trim()) ?? [];
    if (aliases.length) rows.push(["Also known as", <span className="break-words">{aliases.join(", ")}</span>]);
    if (person?.firstSeen) rows.push(["First seen", formatDayLabel(person.firstSeen)]);
    rows.push(["Session ID", <span className="font-mono text-xs break-all">{props.sessionId}</span>]);
    rows.push(["Started", formatDayLabel(props.startedAt)]);
    if (personId && sessions !== undefined && sessions >= 2) {
      footer = <InlineLink onClick={() => openDrawer("person", personId)}>{allSessionsLabel(name)}</InlineLink>;
    }
  }
  // A run is counted once it ends: a quiet week, or one whose only run is still live, says nothing here.
  if (props.last7?.runs) {
    rows.push(["Last 7 days", <span className="tabular-nums">{plural(props.last7.runs, "run", "runs")} · {formatSpend(props.last7.spend)}</span>]);
  }
  if (!props.job && rows.every(([label]) => label === "Session ID" || label === "Started") && !footer) return null;
  return (
    <aside aria-label={title} className={cn("bg-card border p-4 text-[13px]/5", className)}>
      <h2 className="truncate text-sm/5 font-semibold">{title}</h2>
      <dl className="mt-2.5 grid grid-cols-[96px_minmax(0,1fr)] gap-x-3 gap-y-1.5 sm:max-xl:grid-cols-[96px_minmax(0,1fr)_96px_minmax(0,1fr)]">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0">{value}</dd>
          </div>
        ))}
      </dl>
      {footer && <p className="mt-3">{footer}</p>}
    </aside>
  );
}
