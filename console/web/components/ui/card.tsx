import * as React from "react"

import { cn } from "@/lib/utils"
import { styledSlot } from "./styled-slot"

/**
 * A panel: a titled box for charts and summaries (20px padding, 15/22 title, 13px body). Collections use a table
 * frame (`TableFrame`) instead, never a table inside a Card, and a Card never holds another Card. Both wear the same
 * 1px border.
 */
function Card({
  className,
  size = "default",
  ...props
}: React.ComponentProps<"div"> & { size?: "default" | "sm" }) {
  return (
    <div
      data-slot="card"
      data-size={size}
      className={cn("bg-card text-card-foreground group/card flex flex-col gap-4 overflow-hidden rounded-lg border py-5 text-[13px]/5 has-[>img:first-child]:pt-0 data-[size=sm]:gap-3 data-[size=sm]:py-4", className)}
      {...props}
    />
  )
}

const CardHeader = styledSlot(
  "div",
  "card-header",
  "gap-1 px-5 group-data-[size=sm]/card:px-4 [.border-b]:pb-5 group-data-[size=sm]/card:[.border-b]:pb-4 group/card-header @container/card-header grid auto-rows-min items-start has-data-[slot=card-action]:grid-cols-[1fr_auto] has-data-[slot=card-description]:grid-rows-[auto_auto]",
)

const CardTitle = styledSlot("div", "card-title", "text-[15px]/[22px] font-semibold")

const CardDescription = styledSlot("div", "card-description", "text-muted-foreground text-[13px]/[18px]")

const CardAction = styledSlot("div", "card-action", "col-start-2 row-span-2 row-start-1 self-start justify-self-end")

const CardContent = styledSlot("div", "card-content", "px-5 group-data-[size=sm]/card:px-4")

export {
  Card,
  CardHeader,
  CardTitle,
  CardAction,
  CardDescription,
  CardContent,
}
