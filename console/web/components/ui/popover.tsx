import * as React from "react"
import { Popover as PopoverPrimitive } from "@base-ui/react/popover"

import { cn } from "@/lib/utils"
import { splitPopupPositioning, type PopupPositioning } from "./popup-positioning"

/**
 * A floating panel opened from a trigger: comboboxes, small forms, InfoTips. It opens on click, tap and Enter; with
 * `openOnHover` on the trigger it also opens on hover and the pointer can travel into it. Opening by keyboard moves
 * focus to the first control inside; Escape or a click outside closes it.
 */
function Popover(props: PopoverPrimitive.Root.Props) {
  return <PopoverPrimitive.Root {...props} />
}

function PopoverTrigger(props: PopoverPrimitive.Trigger.Props) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />
}

type PositionerProps = Pick<PopupPositioning, "side" | "sideOffset" | "align" | "alignOffset" | "collisionPadding">
  & Pick<PopoverPrimitive.Positioner.Props, "anchor">

function PopoverContent({
  className, side = "bottom", sideOffset = 6, align = "center", alignOffset = 0, anchor, ...props
}: Omit<PopoverPrimitive.Popup.Props, "className"> & PositionerProps & { className?: string }) {
  const { placement, popup } = splitPopupPositioning({ ...props, side, sideOffset, align, alignOffset })
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Positioner className="z-50 outline-none" {...placement} anchor={anchor}>
        <PopoverPrimitive.Popup
          data-slot="popover-content"
          className={cn(
            "bg-popover text-popover-foreground w-72 max-w-(--available-width) origin-(--transform-origin) border p-4 text-[13px]/5 shadow-md outline-none duration-100 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 dark:border-strong/40",
            className
          )}
          {...popup}
        />
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  )
}

function PopoverHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="popover-header" className={cn("mb-3 flex flex-col gap-0.5", className)} {...props} />
}

function PopoverTitle({ className, ...props }: Omit<PopoverPrimitive.Title.Props, "className"> & { className?: string }) {
  return <PopoverPrimitive.Title data-slot="popover-title" className={cn("text-sm/5 font-semibold", className)} {...props} />
}

function PopoverDescription({ className, ...props }: Omit<PopoverPrimitive.Description.Props, "className"> & { className?: string }) {
  return <PopoverPrimitive.Description data-slot="popover-description" className={cn("text-muted-foreground text-[13px]/5", className)} {...props} />
}

export { Popover, PopoverTrigger, PopoverContent, PopoverHeader, PopoverTitle, PopoverDescription }
