import type { ReactNode } from "react";
import { RotateCw } from "lucide-react";
import { ErrorAlert } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { TableFrame } from "@/components/ui/table";
import { formatClock, formatDayLabel, formatElapsed } from "@/lib/time-words";
import type { ApiError } from "@/lib/client/request";

/**
 * The analytics store isn't answering (the API's 503). An ordinary state: one calm message in the chart's place, never
 * a broken chart, and never repeated under every section.
 */
export function WarehouseDown({ what, kept, onRetry, height }: {
  what: string; kept?: string; onRetry: () => void; height: number;
}) {
  return (
    <div role="status" className="flex flex-col items-start justify-center gap-1 border border-dashed px-5 py-6" style={{ minHeight: height }}>
      <p className="text-sm/5 font-medium">{what} aren't available right now</p>
      <p className="text-muted-foreground max-w-xl text-[13px]/5 text-pretty">
        They come from camelRun's analytics store, which isn't answering. Your agents keep running as usual.
        {kept ? " " + kept : ""}
      </p>
      <Button variant="outline" size="sm" className="mt-3 font-normal" onClick={onRetry}>
        <RotateCw className="size-3.5" />Try again
      </Button>
    </div>
  );
}

/** Any other failure: say what didn't load, with the API's words, and let them try again. */
export function LoadError({ what, error, onRetry }: { what: string; error: ApiError; onRetry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-2">
      <ErrorAlert className="mb-0" title={`${what} didn't load`} error={error} />
      <Button variant="outline" size="sm" className="font-normal" onClick={onRetry}>
        <RotateCw className="size-3.5" />Try again
      </Button>
    </div>
  );
}

/** A quiet line inside a frame when a view has nothing in this range. */
export function EmptyLine({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <TableFrame className="text-muted-foreground flex min-h-14 flex-wrap items-center justify-between gap-3 px-3 py-3 text-[13px]/5">
      <span>{children}</span>
      {action}
    </TableFrame>
  );
}

/** Notes about what the numbers cover. Only shown when they change how to read them. */
export function CoverageNotes({ dataStartsAt, lagMs, countedSince }: {
  dataStartsAt?: number; lagMs?: number; countedSince?: number;
}) {
  const notes = [
    dataStartsAt && `Analytics start ${formatDayLabel(dataStartsAt)} at ${formatClock(dataStartsAt)}, so earlier days show nothing.`,
    lagMs && `The newest runs are still arriving: the last ${formatElapsed(lagMs)} may be missing.`,
    countedSince && `Counted from the newest 20,000 runs, back to ${formatDayLabel(countedSince)} at ${formatClock(countedSince)}.`,
  ].filter(Boolean);
  if (!notes.length) return null;
  return <p className="text-muted-foreground text-[13px]/5">{notes.join(" ")}</p>;
}

export function ChartSkeleton({ height, figures = 3 }: { height: number; figures?: number }) {
  return (
    <div aria-hidden="true" className="bg-card grid border lg:grid-cols-[minmax(0,1fr)_minmax(260px,320px)]">
      <div className="flex flex-col gap-4 p-5">
        <Skeleton className="h-5 w-28 rounded-none" />
        <Skeleton className="w-full rounded-none" style={{ height }} />
      </div>
      {figures > 0 && (
        <div className="flex flex-col gap-6 border-t p-5 lg:border-t-0 lg:border-l">
          {Array.from({ length: figures }, (_, i) => (
            <div key={i} className="flex flex-col gap-2">
              <Skeleton className="h-4 w-16 rounded-none" />
              <Skeleton className="h-6 w-40 rounded-none" />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function TableSkeleton({ rows = 5 }: { rows?: number }) {
  return (
    <TableFrame aria-hidden="true">
      <div className="border-b px-3 py-3"><Skeleton className="h-4 w-1/3 rounded-none" /></div>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center justify-between gap-6 border-b px-3 py-4 last:border-b-0">
          <Skeleton className="h-4 w-40 rounded-none" />
          <Skeleton className="h-4 w-24 rounded-none" />
        </div>
      ))}
    </TableFrame>
  );
}

/** The loading line screen readers hear while skeletons show. */
export const Loading = ({ what }: { what: string }) => <span role="status" className="sr-only">Loading {what}</span>;
