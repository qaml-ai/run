import type { ComponentProps, ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";
import { TableCell, TableHead, TableRow } from "@/components/ui/table";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";
import { changeCell } from "./words";

/**
 * Mock F's table heads: Figtree 12/16, muted, sentence case (the data type decision of 2026-12-14), in place of the
 * console's Silkscreen heads. The shared head sets Silkscreen inline, so the family is overridden with !important.
 */
export function Head({ className, ...props }: ComponentProps<typeof TableHead>) {
  return <TableHead className={cn("!font-sans text-xs/4 font-medium tracking-normal normal-case", className)} {...props} />;
}

/** A sortable head: ↓ on the sorted column, ↕ on the others. Sorting is always biggest first. */
export function SortHead<T extends string>({ label, value, sort, onSort, numeric = true, className }: {
  label: string; value: T; sort: T; onSort: (value: T) => void; numeric?: boolean; className?: string;
}) {
  const on = sort === value;
  return (
    <Head numeric={numeric} className={className} aria-sort={on ? "descending" : undefined}>
      <button type="button" onClick={() => onSort(value)} aria-pressed={on}
        className={cn("hover:text-foreground focus-visible:ring-ring inline-flex cursor-pointer items-center gap-1 outline-none focus-visible:ring-2",
          on && "text-foreground")}>
        {label}
        {on ? <ArrowDown aria-hidden="true" className="size-3" /> : <ChevronsUpDown aria-hidden="true" className="text-placeholder size-3" />}
      </button>
    </Head>
  );
}

/** "↑ 12%" in a change column. Ink either way: more runs or spend isn't good or bad by itself. */
export function Change({ current, previous, comparable = true }: {
  current: number; previous: number | null | undefined; comparable?: boolean;
}) {
  if (!comparable) return <span className="text-muted-foreground">–<span className="sr-only">Can't compare</span></span>;
  const { text, direction } = changeCell(current, previous);
  const Icon = direction === "up" ? ArrowUp : direction === "down" ? ArrowDown : undefined;
  return (
    <span className="inline-flex items-center justify-end gap-1 tabular-nums">
      {Icon && <Icon aria-hidden="true" className="size-3" />}
      {direction === "up" && <span className="sr-only">Up </span>}
      {direction === "down" && <span className="sr-only">Down </span>}
      {text}
    </span>
  );
}

/** A row that opens something: the whole row is the target, with the name as its keyboard stop. */
export function LinkRow({ onOpen, lines = 1, className, children, ...props }: Omit<ComponentProps<typeof TableRow>, "onClick"> & {
  onOpen?: () => void;
}) {
  return (
    <TableRow lines={lines} onClick={onOpen} className={cn(onOpen && "cursor-pointer", className)} {...props}>
      {children}
    </TableRow>
  );
}

/** The bold, unlinked Total row. */
export function TotalRow({ children }: { children: ReactNode }) {
  return <TableRow className="hover:bg-transparent font-medium [&>td]:py-3">{children}</TableRow>;
}

/** A quiet line under a table, inside its frame: counts on the left, links on the right. */
export function TableFooter({ children, links }: { children?: ReactNode; links?: ReactNode }) {
  return (
    <div className="text-muted-foreground flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t px-3 py-3 text-[13px]/5">
      <div className="min-w-0">{children}</div>
      {links && <div className="flex items-center gap-5">{links}</div>}
    </div>
  );
}

const rowTarget = "text-foreground decoration-muted-foreground hover:decoration-foreground focus-visible:ring-ring block max-w-full cursor-pointer truncate text-left text-sm/5 font-medium underline decoration-dashed underline-offset-[3px] outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background";

/** A table name that is a real button, so keyboard users reach the row's target. */
export function RowButton({ onClick, children, className }: { onClick: () => void; children: ReactNode; className?: string }) {
  return (
    <button type="button" onClick={event => { event.stopPropagation(); onClick(); }}
      className={cn(rowTarget, className)}>
      {children}
    </button>
  );
}

/** The same, for a row that goes to another page. */
export function RowLink({ to, children, className }: { to: string; children: ReactNode; className?: string }) {
  return (
    <Link to={to} onClick={event => event.stopPropagation()} className={cn(rowTarget, "w-fit", className)}>{children}</Link>
  );
}

export { TableCell as Cell };
