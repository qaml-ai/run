"use client"

import * as React from "react"

import { Link } from "@/lib/router"
import { cn } from "@/lib/utils"

/**
 * The console's one table standard (console/DESIGN.md), for every collection:
 *
 * - Rows are 44px at least (`TableRow`), 52px with a second line (`TableRow lines={2}`). Cells are inset 12px on both
 *   sides, the first and last cell included, whether the table sits bare or in a titled panel.
 * - The row's own name, in the first column, is Figtree 14/500 (`TableName`); its second line is muted 13px
 *   (`TableMeta`). Identifiers in other columns (model ids, definition names, key prefixes, refs) are Geist Mono 12px.
 * - A reference to another object (an agent, a definition, a repository) is a `RefLink`: plain mono text, underlined
 *   on hover, that opens it.
 * - Numbers and times are right-aligned in tabular figures (`numeric` on the head and its cells), and a column keeps one
 *   alignment on every page.
 * - An empty cell is a muted en dash (`EmptyCell`), never blank, "-", "None" or "Never".
 *
 * Rows that stack into cards on phones (`max-sm:grid`/`max-sm:block`) add `max-sm:h-auto`, since a row's height is
 * only a minimum while it is a table row.
 */

/**
 * The frame every collection sits in: the same 1px border and card ground as a `Card`, with the table flush to its
 * edges. Never put a table inside a Card.
 */
function TableFrame({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="table-frame" className={cn("bg-card min-w-0 border", className)} {...props} />
}

function Table({ className, ...props }: React.ComponentProps<"table">) {
  return (
    <div data-slot="table-container" className="relative w-full overflow-x-auto">
      <table
        data-slot="table"
        className={cn("w-full caption-bottom text-[13px]/5", className)}
        {...props}
      />
    </div>
  )
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn("[&_tr]:h-10 [&_tr]:border-b", className)}
      {...props}
    />
  )
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return (
    <tbody
      data-slot="table-body"
      className={cn("[&_tr:last-child]:border-0", className)}
      {...props}
    />
  )
}

function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
  return (
    <tfoot
      data-slot="table-footer"
      className={cn("bg-muted/50 border-t font-medium [&>tr]:last:border-b-0", className)}
      {...props}
    />
  )
}

/**
 * 44px at least; `lines={2}` for a row whose name has a second line (52px). While the row's menu is open the row stays
 * tinted, so a menu that opens upward over other rows still shows whose it is.
 */
function TableRow({ className, lines = 1, ...props }: React.ComponentProps<"tr"> & { lines?: 1 | 2 }) {
  return (
    <tr
      data-slot="table-row"
      data-lines={lines}
      className={cn(
        "hover:bg-muted/50 has-data-popup-open:bg-muted data-[state=selected]:bg-muted border-b transition-colors",
        lines === 2 ? "h-13" : "h-11",
        className
      )}
      {...props}
    />
  )
}

/** A column head in Silkscreen. `numeric` right-aligns it over a column of numbers or times. */
function TableHead({ className, style, numeric, ...props }: React.ComponentProps<"th"> & { numeric?: boolean }) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        "text-muted-foreground h-10 px-3 text-left align-middle text-[0.625rem] uppercase tracking-[0.18em] whitespace-nowrap [&:has([role=checkbox])]:pr-0",
        numeric && "text-right",
        className
      )}
      style={{ ...style, fontFamily: '"Silkscreen", monospace' }}
      {...props}
    />
  )
}

/** 12px in from both sides. `numeric` right-aligns it in tabular figures. */
function TableCell({ className, numeric, ...props }: React.ComponentProps<"td"> & { numeric?: boolean }) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        "px-3 py-1.5 align-middle whitespace-nowrap [&:has([role=checkbox])]:pr-0",
        numeric && "text-right tabular-nums",
        className
      )}
      {...props}
    />
  )
}

function TableCaption({
  className,
  ...props
}: React.ComponentProps<"caption">) {
  return (
    <caption
      data-slot="table-caption"
      className={cn("text-muted-foreground mt-4 text-[13px]", className)}
      {...props}
    />
  )
}

/**
 * The row's own name, first column: Figtree 14/500, truncated. With `to` it is the row's link (the whole row usually
 * opens the same place).
 */
function TableName({ to, className, children, ...props }: React.ComponentProps<"span"> & { to?: string }) {
  const look = "block min-w-0 truncate text-sm/5 font-medium text-foreground"
  if (to) {
    return (
      <Link
        to={to}
        data-slot="table-name"
        className={cn(look, "w-fit max-w-full outline-none hover:underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background", className)}
      >
        {children}
      </Link>
    )
  }
  return <span data-slot="table-name" className={cn(look, className)} {...props}>{children}</span>
}

/** The muted second line under a row's name (13/18), truncated. */
function TableMeta({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="table-meta" className={cn("text-muted-foreground block min-w-0 truncate text-[13px]/[18px]", className)} {...props} />
}

/** An empty cell: a muted en dash, read as "None". */
function EmptyCell({ label = "None", className }: { label?: string; className?: string }) {
  return (
    <span data-slot="empty-cell" className={cn("text-muted-foreground", className)}>
      <span aria-hidden="true">–</span>
      <span className="sr-only">{label}</span>
    </span>
  )
}

/**
 * A reference to another object in a table cell (or a meta line): its name in Geist Mono 12px, plain until hovered,
 * then underlined; it opens that object. Clicks don't reach a clickable row.
 */
function RefLink({ to, className, children, ...props }: Omit<React.ComponentProps<"a">, "href"> & { to: string }) {
  return (
    <Link
      to={to}
      data-slot="ref-link"
      {...props}
      onClick={event => {
        event.stopPropagation()
        props.onClick?.(event)
      }}
      className={cn(
        "text-foreground inline-block max-w-full truncate align-bottom font-mono text-xs/5 underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        className
      )}
    >
      {children}
    </Link>
  )
}

export {
  TableFrame,
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
  TableName,
  TableMeta,
  EmptyCell,
  RefLink,
}
