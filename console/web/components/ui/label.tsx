"use client"

import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * A field's name, 13px medium. `optional` ends it with "(optional)" in muted text, the one way the console marks a
 * field you can leave empty; helper text below says only what happens if you do.
 */
function Label({
  className,
  optional,
  children,
  ...props
}: React.ComponentProps<"label"> & { optional?: boolean }) {
  return (
    <label
      data-slot="label"
      className={cn(
        "gap-1.5 text-[13px] leading-5 font-medium group-data-[disabled=true]:opacity-50 peer-disabled:opacity-50 flex items-center select-none group-data-[disabled=true]:pointer-events-none peer-disabled:cursor-not-allowed",
        className
      )}
      {...props}
    >
      {children}
      {/* The space reads "Name (optional)" to screen readers; the flex gap does the spacing on screen. */}
      {optional && <>{" "}<OptionalMark /></>}
    </label>
  )
}

/** " (optional)" after a field's name, for labels that aren't a `Label`. */
function OptionalMark() {
  return <span data-slot="optional" className="text-muted-foreground font-normal">(optional)</span>
}

export { Label, OptionalMark }
