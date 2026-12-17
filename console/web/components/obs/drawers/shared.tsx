import { useEffect, useMemo, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { homeFilters } from "@/lib/home-filters";
import { rangeWindow } from "@/lib/home-state";
import { useSearch } from "@/lib/router";
import { formatDayLabel, formatDayRange } from "@/lib/time-words";
import type { Bounds } from "@/lib/client/types";

const dayMs = 86_400_000;
const two = (n: number) => String(n).padStart(2, "0");
export const localDay = (ts: number) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};
const midnight = (ts: number, offset = 0) => {
  const d = new Date(ts);
  return +new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset);
};

/** Home's range and picked day when the drawer opens on Home; elsewhere the last 7 days. */
export function useDrawerWindow(): Bounds {
  const search = useSearch();
  return useMemo(() => {
    const params = new URLSearchParams(search);
    const { range } = homeFilters(params);
    const { since, until } = rangeWindow(range, Date.now(), params.get("day") || undefined);
    return { since, until };
  }, [search]);
}

/** "today so far", "on Dec 13", "in the last 7 days", "on Dec 8–14". */
export function whenPhrase({ since, until }: Bounds, now = Date.now()) {
  const recent = now - until < 60_000 && until <= now + 60_000;
  const today = midnight(now);
  if (recent && since === today) return "today so far";
  const lastDay = localDay(until - 1);
  // Part of today, from a link made earlier: "earlier today", never "on Today".
  if (localDay(since) === lastDay) return lastDay === localDay(now) ? "earlier today" : `on ${formatDayLabel(since, now)}`;
  const days = Math.round((midnight(until - 1) - since) / dayMs) + 1;
  if (recent && since === midnight(now, 1 - days)) return `in the last ${days} days`;
  return `on ${formatDayRange(localDay(since), lastDay)}`;
}

/** The same window in fewer words, beside a number: "today", "in 7 days", "on Dec 13". */
export function shortWhen(window: Bounds, now = Date.now()) {
  return whenPhrase(window, now).replace(" so far", "").replace("in the last ", "in ");
}

/** Back from a run returns to the row it came from: the list's scroll, and focus on that row. */
export function useReturnToPlace(ready: boolean) {
  useEffect(() => {
    if (!ready) return;
    const place = history.state?.drawerPlace as { run: string; scroll: number } | undefined;
    if (!place) return;
    // After the sheet has moved focus into its body.
    const timer = setTimeout(() => {
      const body = document.querySelector<HTMLElement>("[data-slot=sheet-body]");
      if (body) body.scrollTop = place.scroll;
      body?.querySelector<HTMLElement>(`[data-run="${CSS.escape(place.run)}"]`)?.focus({ preventScroll: true });
    }, 60);
    return () => clearTimeout(timer);
  }, [ready]);
}

/** "Dec 8–14, 2026" for prompts, so a pasted question names its dates. */
export function promptDates({ since, until }: Bounds) {
  const first = localDay(since);
  const last = localDay(until - 1);
  const year = last.slice(0, 4);
  const range = formatDayRange(first, last);
  return first.startsWith(year) ? `${range}, ${year}` : range;
}

export const possessive = (name?: string) => !name ? "my camelRun account's" : name.endsWith("s") ? `${name}'` : `${name}'s`;
export const promptLead = (team?: string) => `Use the camelRun MCP server to look at ${possessive(team)}`;

/** A calm message in place of a drawer's content: what happened, and at most one way forward. */
export function DrawerMessage({ title, children, action }: { title?: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="bg-card border px-5 py-6">
      {title && <p className="text-sm/5 font-medium">{title}</p>}
      <p className={title ? "text-muted-foreground mt-1 text-[13px]/5" : "text-muted-foreground text-[13px]/5"}>{children}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function RetryButton({ onClick }: { onClick: () => void }) {
  return <Button variant="outline" size="sm" onClick={onClick}>Try again</Button>;
}

/** Stand-ins shaped like what's coming: a meta line, the actions, then rows. */
export function DrawerSkeleton({ rows = 6, heading = false }: { rows?: number; heading?: boolean }) {
  return (
    <div aria-hidden="true">
      {heading && <Skeleton className="mb-4 h-4 w-16 rounded-none" />}
      <div className="bg-card border">
        <div className="h-10 border-b" />
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex h-13 items-center gap-4 border-b px-3 last:border-0">
            <div className="min-w-0 flex-1 space-y-2">
              <Skeleton className="h-3 rounded-none" style={{ width: `${45 + ((i * 17) % 35)}%` }} />
              <Skeleton className="h-2.5 w-1/4 rounded-none opacity-60" />
            </div>
            <Skeleton className="h-3 w-12 rounded-none" />
            <Skeleton className="h-3 w-14 rounded-none" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function ActionsSkeleton() {
  return <span aria-hidden="true" className="flex gap-2"><Skeleton className="h-8 w-36 rounded-none" /><Skeleton className="h-8 w-32 rounded-none opacity-60" /></span>;
}

/** An ID inside a sentence, so a typo is easy to spot. */
export function Code({ children }: { children: ReactNode }) {
  return <code className="text-foreground font-mono text-xs/5 break-all">{children}</code>;
}

export function MetaSkeleton() {
  return (
    <span aria-hidden="true" className="flex flex-col gap-2 pt-1">
      <Skeleton className="h-3 w-72 rounded-none" />
      <Skeleton className="h-3 w-56 rounded-none opacity-60" />
    </span>
  );
}

/** Words joined with the mock's quiet middle dot. */
export function Dots({ children }: { children: ReactNode[] }) {
  const parts = children.filter(part => part !== undefined && part !== null && part !== false && part !== "");
  return (
    <>
      {parts.map((part, i) => (
        <span key={i}>
          {i > 0 && <span aria-hidden="true" className="text-muted-foreground/60 px-1.5">·</span>}
          {part}
        </span>
      ))}
    </>
  );
}
