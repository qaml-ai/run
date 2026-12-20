import { useState, type ReactNode } from "react";
import { ErrorAlert } from "@/components/common";
import { runsDrawerValue } from "@/components/obs/drawers/runs-filter";
import { InlineLink } from "@/components/obs/inline-link";
import { StatusDot } from "@/components/obs/status-dot";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableRow } from "@/components/ui/table";
import { useSessionTotals, type useSessionRuns } from "@/lib/client/sessions";
import type { Run, RunStatus, SessionSchedule } from "@/lib/client/types";
import { openDrawer } from "@/lib/drawers";
import { formatClock, formatCount, formatPercent, formatSpend } from "@/lib/time-words";
import { TableFooter } from "../list/table";
import { nextRunWords } from "./conversation/words";

/** Nights at a time. */
const PAGE = 14;
/** Runs closer than this belong to one batch: a night's runs start minutes apart, nights a day apart. */
const GAP_MS = 6 * 3_600_000;
const DAY_MS = 86_400_000;
const OPEN = new Set<RunStatus>(["queued", "running", "input_required"]);

/**
 * A job on one schedule that fires once a day (a cron at one minute of one hour, any weekdays, or every 24 hours): its
 * runs come in a batch a day, so its Runs tab lists them by batch. A second schedule would mix batches.
 */
export function runsDaily(schedules: readonly SessionSchedule[]): boolean {
  const enabled = schedules.filter(s => s.enabled);
  if (enabled.length !== 1) return false;
  const [schedule] = enabled;
  if (schedule.intervalSeconds) return schedule.intervalSeconds === 86_400;
  const fields = schedule.cron?.trim().split(/\s+/);
  return fields?.length === 5 && /^\d+$/.test(fields[0]) && /^\d+$/.test(fields[1]) && fields[2] === "*" && fields[3] === "*";
}

/** A daily job that's due every day of the week, so a day without a batch is a day it didn't run. */
function dueEveryDay(schedules: readonly SessionSchedule[]): boolean {
  const schedule = schedules.find(s => s.enabled);
  if (!schedule || !runsDaily(schedules)) return false;
  return !!schedule.intervalSeconds || schedule.cron?.trim().split(/\s+/)[4] === "*";
}

export type Batch = {
  start: number; end: number; runs: number; failed: number; stopped: number; spend: number; running: number; waiting: number;
};

/**
 * The session's runs in batches, newest first: a batch is runs that started within 6 hours of the one before. When the
 * read stopped short of the session's first run (`truncated`), its oldest batch may be missing runs, so it's left out.
 */
export function groupBatches(runs: readonly Run[], truncated: boolean): Batch[] {
  const sorted = [...runs].sort((a, b) => a.startedAt - b.startedAt);
  const batches: Batch[] = [];
  let current: Batch | undefined;
  for (const run of sorted) {
    if (!current || run.startedAt - current.end > GAP_MS) {
      current = { start: run.startedAt, end: run.startedAt, runs: 0, failed: 0, stopped: 0, spend: 0, running: 0, waiting: 0 };
      batches.push(current);
    }
    current.end = run.startedAt;
    current.runs++;
    if (run.status === "failed") current.failed++;
    if (run.status === "cancelled") current.stopped++;
    if (run.status === "input_required") current.waiting++;
    else if (OPEN.has(run.status)) current.running++;
    if (Number.isFinite(run.costUsd)) current.spend += run.costUsd;
  }
  if (truncated) batches.shift();
  return batches.reverse();
}

/** A row: a batch, or a day an every-day job had none (`at`: when it would have started, as its neighbour did). */
type Row = { kind: "batch"; batch: Batch } | { kind: "missed"; at: number };

/**
 * The batches with the days between them that had none, newest first. Only for a job due every day, and only inside
 * what was read: between two batches, and after the newest one up to the last time it was due (`lastDue`).
 */
export function withMissedDays(batches: readonly Batch[], { everyDay, lastDue }: { everyDay: boolean; lastDue?: number }): Row[] {
  const rows: Row[] = [];
  // Days from the one before `newerDay` back to just after `olderDay`, at the time of day its neighbour started.
  const missed = (newerDay: number, olderDay: number, offset: number) => {
    for (let day = shiftDay(newerDay, -1); day > olderDay; day = shiftDay(day, -1)) rows.push({ kind: "missed", at: day + offset });
  };
  const offsetOf = (at: number) => at - startOfDay(at);
  const newest = batches[0];
  if (everyDay && newest && lastDue !== undefined && lastDue > newest.end + GAP_MS) {
    missed(shiftDay(startOfDay(lastDue), 1), startOfDay(newest.start), offsetOf(newest.start));
  }
  batches.forEach((batch, at) => {
    rows.push({ kind: "batch", batch });
    const older = batches[at + 1];
    if (everyDay && older) missed(startOfDay(batch.start), startOfDay(older.start), offsetOf(batch.start));
  });
  return rows;
}

const hourOf = (at: number) => new Date(at).getHours();
const atNight = (at: number) => hourOf(at) >= 18 || hourOf(at) < 6;
const weekdayDate = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric" });
const startOfDay = (at: number) => shiftDay(at, 0);
/** Local midnight `days` days from the day of `at`. */
function shiftDay(at: number, days: number) {
  const date = new Date(at);
  return +new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

/**
 * What a batch is called. Overnight: the most recent night is "Last night" (a 2 AM run this morning, or one late
 * yesterday evening), one this evening is "Tonight". By day: "Today", "Yesterday". Otherwise "Sun, Dec 13".
 */
export function batchLabel(start: number, now: number, night: boolean): string {
  const days = Math.round((startOfDay(now) - startOfDay(start)) / 86_400_000);
  if (night) {
    if (days === 0) return hourOf(start) >= 18 ? "Tonight" : "Last night";
    if (days === 1 && hourOf(start) >= 18) return "Last night";
  } else {
    if (days === 0) return "Today";
    if (days === 1) return "Yesterday";
  }
  return weekdayDate.format(start);
}

/** The middle batch size: "about 35 runs a night". */
function typicalRuns(batches: readonly Batch[]) {
  const sizes = batches.map(batch => batch.runs).sort((a, b) => a - b);
  return sizes[Math.floor(sizes.length / 2)];
}

/** The session's live run, which the runs index may not hold yet (a run paused on an approval isn't indexed). */
export type LiveRun = { id: string; startedAt: number; waiting: boolean };

/**
 * A nightly job's Runs tab, as mock F's: one row a night with its runs, failures and spend, newest first, each
 * opening that night's runs. Counts come from the runs index; spend is what those runs cost. For a job due every day,
 * a night it didn't run gets its own row.
 */
export function NightRuns({ sessionId, createdAt, schedules, index, live }: {
  sessionId: string;
  createdAt: number;
  schedules: readonly SessionSchedule[];
  /** The session's runs from the index, which the page already reads to tell a job from a person's session. */
  index: ReturnType<typeof useSessionRuns>;
  live?: LiveRun;
}) {
  const { last7 } = useSessionTotals(sessionId, createdAt);
  const [limit, setLimit] = useState(PAGE);
  // Read once, so the labels hold still while the tab is open.
  const [now] = useState(() => Date.now());

  if (index.error && !index.runs.length) return <ErrorAlert error={index.error} />;
  const batches = index.loading ? undefined : groupBatches(index.runs, index.truncated);
  const night = !batches?.length || batches.filter(batch => atNight(batch.start)).length * 2 >= batches.length;
  const unit = night ? "night" : "day";

  if (batches && !batches.length) {
    const next = nextRunWords(schedules);
    return (
      <p className="text-muted-foreground border px-4 py-6 text-center text-[13px]/5">
        No runs yet.{next && ` The next one starts ${next}.`}
      </p>
    );
  }

  // The live run, when the index doesn't have it yet, belongs to the batch it started in.
  const liveIn = live && !index.byId.has(live.id)
    ? batches?.find(batch => live.startedAt >= batch.start - GAP_MS && live.startedAt <= batch.end + GAP_MS) : undefined;
  const nextDue = schedules.find(schedule => schedule.enabled)?.nextDueAt;
  const lastDue = nextDue && nextDue - DAY_MS <= now ? nextDue - DAY_MS : undefined;
  const rows = batches && withMissedDays(batches, { everyDay: dueEveryDay(schedules), lastDue });

  const facts: ReactNode[] = [];
  if (batches && batches.length >= 3) facts.push(`About ${formatCount(typicalRuns(batches))} runs a ${unit}`);
  if (last7) facts.push(<span className="tabular-nums">{formatSpend(last7.spend)} in the last 7 days</span>);
  const shown = rows?.slice(0, limit);
  const more = rows ? Math.min(PAGE, rows.length - limit) : 0;

  return (
    <>
      <p className="text-muted-foreground mb-3 flex min-h-5 flex-wrap gap-x-2 text-[13px]/5">
        {facts.map((fact, at) => (
          <span key={at} className="inline-flex gap-2">
            {at > 0 && <span aria-hidden="true">·</span>}
            {fact}
          </span>
        ))}
      </p>
      <TableFrame aria-busy={shown ? undefined : true}>
        <Table className="table-fixed">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>{night ? "Night" : "Day"}</TableHead>
              <TableHead numeric className="w-[18%]">Runs</TableHead>
              <TableHead numeric className="w-[18%]">Failed</TableHead>
              <TableHead numeric className="w-[18%]">Spend</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown
              ? shown.map((row, at) => row.kind === "missed"
                ? <MissedRow key={`${at}:${row.at}`} label={batchLabel(row.at, now, night)} />
                : (
                  <BatchRow
                    key={`${at}:${row.batch.start}`} sessionId={sessionId} batch={row.batch} now={now}
                    label={batchLabel(row.batch.start, now, night)} live={row.batch === liveIn ? live : undefined}
                  />
                ))
              : Array.from({ length: 6 }, (_, at) => <SkeletonRow key={at} />)}
          </TableBody>
        </Table>
        {rows && shown && (
          <TableFooter action={more > 0 && <InlineLink onClick={() => setLimit(current => current + PAGE)}>Show {formatCount(more)} more</InlineLink>}>
            {footerWords(shown.length, rows.length, unit, index.truncated)}
          </TableFooter>
        )}
      </TableFrame>
    </>
  );
}

function footerWords(shown: number, total: number, unit: "night" | "day", truncated: boolean) {
  if (shown < total || truncated) {
    return shown === 1 ? `The most recent ${unit}. Open it to see its runs.` : `The ${formatCount(shown)} most recent ${unit}s. Open one to see its runs.`;
  }
  return shown === 1 ? `1 ${unit} so far. Open it to see its runs.` : `All ${formatCount(shown)} ${unit}s. Open one to see its runs.`;
}

/** "Started 2:00 AM"; under "Last night", with "today" or "yesterday", so the day is never in doubt. */
function startedWords(start: number, now: number, label: string) {
  const days = Math.round((startOfDay(now) - startOfDay(start)) / DAY_MS);
  const day = label === "Last night" ? (days === 0 ? " today" : " yesterday") : "";
  return `Started ${formatClock(start)}${day}`;
}

function BatchRow({ sessionId, batch, label, now, live }: { sessionId: string; batch: Batch; label: string; now: number; live?: LiveRun }) {
  // Its runs: from the first one's start to just past the last one's.
  const open = () => openDrawer("runs", runsDrawerValue({ session: sessionId, since: batch.start, until: batch.end + 1 }));
  const waiting = batch.waiting + (live?.waiting ? 1 : 0);
  const running = batch.running + (live && !live.waiting ? 1 : 0);
  // A live run the index doesn't have yet isn't in the counts: it's one more.
  const more = live ? "more " : "";
  const notes = [
    startedWords(batch.start, now, label),
    batch.stopped > 0 && `${formatCount(batch.stopped)} stopped`,
    waiting > 0 && `${formatCount(waiting)} ${more}waiting for an answer`,
    running > 0 && `${formatCount(running)} ${more}still running`,
  ].filter(Boolean);
  return (
    <TableRow
      lines={2}
      className="hover:bg-accent cursor-pointer"
      onClick={event => {
        if (event.defaultPrevented || (event.target as HTMLElement).closest("a, button")) return;
        open();
      }}
    >
      <TableCell>
        <div className="truncate text-sm/5 font-medium"><InlineLink onClick={open}>{label}</InlineLink></div>
        <TableMeta className="mt-px">{notes.join(" · ")}</TableMeta>
      </TableCell>
      <TableCell numeric>{formatCount(batch.runs)}</TableCell>
      <TableCell numeric>
        {batch.failed ? (
          <span className="inline-flex justify-end">
            <StatusDot tone="error">{formatCount(batch.failed)} · {formatPercent(batch.failed / batch.runs, 1)}</StatusDot>
          </span>
        ) : <span className="text-muted-foreground">0</span>}
      </TableCell>
      <TableCell numeric>{formatSpend(batch.spend)}</TableCell>
    </TableRow>
  );
}

/** A day an every-day job didn't run: said plainly, with nothing to open. */
function MissedRow({ label }: { label: string }) {
  const none = <span className="text-muted-foreground">–</span>;
  return (
    <TableRow lines={2} className="hover:bg-transparent">
      <TableCell>
        <div className="text-muted-foreground truncate text-sm/5">{label}</div>
        <TableMeta className="mt-px">Didn't run</TableMeta>
      </TableCell>
      <TableCell numeric>{none}</TableCell>
      <TableCell numeric>{none}</TableCell>
      <TableCell numeric>{none}</TableCell>
    </TableRow>
  );
}

function SkeletonRow() {
  return (
    <TableRow lines={2} className="hover:bg-transparent">
      <TableCell>
        <Skeleton className="h-3 w-24" />
        <Skeleton className="mt-2.5 h-2 w-32" />
      </TableCell>
      <TableCell numeric><Skeleton className="ml-auto h-3 w-8" /></TableCell>
      <TableCell numeric><Skeleton className="ml-auto h-3 w-12" /></TableCell>
      <TableCell numeric><Skeleton className="ml-auto h-3 w-14" /></TableCell>
    </TableRow>
  );
}
