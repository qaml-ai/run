import * as React from "react"
import { Dialog as SheetPrimitive } from "@base-ui/react/dialog"
import { XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { useReturnFocus } from "@/lib/focus"
import { cn } from "@/lib/utils"

/**
 * A panel that slides in from an edge: right (520px) for create and edit forms longer than three fields, left for the
 * phone navigation. On phones a right sheet rises from the bottom instead (max 90% of the screen), so a form keeps its
 * full width. Built on Base UI's Dialog: focus is trapped inside, Escape and a click outside close it, and focus goes
 * back to the trigger.
 *
 * Long forms: put the fields in `SheetBody` (it scrolls) and the buttons in `SheetFooter` (it stays put).
 */
function Sheet(props: SheetPrimitive.Root.Props) {
  return <SheetPrimitive.Root {...props} />
}

function SheetTrigger(props: SheetPrimitive.Trigger.Props) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />
}

function SheetClose(props: SheetPrimitive.Close.Props) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />
}

function SheetOverlay({ className, ...props }: Omit<SheetPrimitive.Backdrop.Props, "className"> & { className?: string }) {
  return (
    <SheetPrimitive.Backdrop
      data-slot="sheet-overlay"
      className={cn(
        "fixed inset-0 z-50 bg-black/60 transition-opacity duration-200 ease-out supports-backdrop-filter:backdrop-blur-xs data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-150",
        className
      )}
      {...props}
    />
  )
}

type SheetSide = "right" | "left" | "bottom" | "top"

const sides: Record<SheetSide, string> = {
  // Phones: a bottom sheet. From 640px: a 520px panel on the right.
  right:
    "inset-x-0 bottom-0 max-h-[90dvh] border-t data-starting-style:translate-y-full data-ending-style:translate-y-full sm:inset-x-auto sm:inset-y-0 sm:right-0 sm:h-dvh sm:max-h-none sm:w-full sm:max-w-[520px] sm:border-t-0 sm:border-l sm:data-starting-style:translate-x-full sm:data-starting-style:translate-y-0 sm:data-ending-style:translate-x-full sm:data-ending-style:translate-y-0",
  left: "inset-y-0 left-0 h-dvh w-[300px] max-w-[85vw] border-r data-starting-style:-translate-x-full data-ending-style:-translate-x-full",
  bottom: "inset-x-0 bottom-0 max-h-[90dvh] border-t data-starting-style:translate-y-full data-ending-style:translate-y-full",
  top: "inset-x-0 top-0 max-h-[90dvh] border-b data-starting-style:-translate-y-full data-ending-style:-translate-y-full",
}

function SheetContent({
  className,
  children,
  side = "right",
  showCloseButton = true,
  ...props
}: Omit<SheetPrimitive.Popup.Props, "className"> & {
  className?: string
  side?: SheetSide
  showCloseButton?: boolean
}) {
  const returnFocus = useReturnFocus()
  return (
    <SheetPrimitive.Portal>
      <SheetOverlay />
      <SheetPrimitive.Popup
        ref={returnFocus.ref}
        finalFocus={returnFocus.finalFocus}
        data-slot="sheet-content"
        data-side={side}
        className={cn(
          "bg-background text-foreground fixed z-50 flex flex-col text-[13px]/5 shadow-lg outline-none transition-transform duration-200 ease-out data-ending-style:duration-150 data-ending-style:ease-in",
          // A dialog opened on top (a channel's Reconnect) dims the sheet as the backdrop dims the page, as Dialog does.
          "data-nested-dialog-open:brightness-[0.3]",
          sides[side],
          className
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <SheetPrimitive.Close
            data-slot="sheet-close"
            render={<Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground absolute top-4 right-4" />}
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </SheetPrimitive.Close>
        )}
      </SheetPrimitive.Popup>
    </SheetPrimitive.Portal>
  )
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="sheet-header" className={cn("flex shrink-0 flex-col gap-1 border-b px-5 pt-5 pb-4 pr-14", className)} {...props} />
}

/** The scrolling middle of a sheet. */
function SheetBody({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="sheet-body" className={cn("flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain px-5 py-5", className)} {...props} />
}

/** Actions at the foot of a sheet: Cancel first, the primary last (rightmost; topmost on phones). */
function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("mt-auto flex shrink-0 flex-col-reverse gap-2 border-t px-5 py-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:flex-row sm:justify-end", className)}
      {...props}
    />
  )
}

function SheetTitle({ className, ...props }: Omit<SheetPrimitive.Title.Props, "className"> & { className?: string }) {
  return <SheetPrimitive.Title data-slot="sheet-title" className={cn("text-[15px]/[22px] font-semibold", className)} {...props} />
}

function SheetDescription({ className, ...props }: Omit<SheetPrimitive.Description.Props, "className"> & { className?: string }) {
  return <SheetPrimitive.Description data-slot="sheet-description" className={cn("text-muted-foreground text-[13px]/5", className)} {...props} />
}

export { Sheet, SheetTrigger, SheetClose, SheetContent, SheetHeader, SheetBody, SheetFooter, SheetTitle, SheetDescription }
