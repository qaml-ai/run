"use client"

import * as React from "react"
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog"

import { useReturnFocus } from "@/lib/focus"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Loader2, XIcon } from "lucide-react"
import { styledSlot } from "./styled-slot"

function Dialog(props: DialogPrimitive.Root.Props) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />
}

function DialogTrigger(props: DialogPrimitive.Trigger.Props) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogClose(props: DialogPrimitive.Close.Props) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogDismiss({ slot }: { slot: "dialog-close" | "sheet-close" }) {
  return (
    <DialogPrimitive.Close
      data-slot={slot}
      render={<Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground absolute top-4 right-4" />}
    >
      <XIcon />
      <span className="sr-only">Close</span>
    </DialogPrimitive.Close>
  )
}

export function DialogSurface({ surface, children, showCloseButton, ...props }: React.ComponentProps<typeof DialogPrimitive.Popup> & {
  surface: "dialog" | "sheet"
  showCloseButton: boolean
}) {
  const returnFocus = useReturnFocus()
  const sheet = surface === "sheet"
  return (
    <DialogPrimitive.Portal data-slot={sheet ? undefined : "dialog-portal"}>
      {/* A nested dialog still dims what's underneath and keeps the pointer off it. */}
      <DialogPrimitive.Backdrop
        forceRender={sheet ? undefined : true}
        data-slot={`${surface}-overlay`}
        className={cn(sheet
          ? "fixed inset-0 z-50 bg-black/60 transition-opacity duration-200 ease-out supports-backdrop-filter:backdrop-blur-xs data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-150"
          : "data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 bg-black/70 duration-100 supports-backdrop-filter:backdrop-blur-xs fixed inset-0 isolate z-50")}
      />
      <DialogPrimitive.Popup ref={returnFocus.ref} finalFocus={returnFocus.finalFocus} data-slot={`${surface}-content`} {...props}>
        {children}
        {showCloseButton && <DialogDismiss slot={`${surface}-close`} />}
      </DialogPrimitive.Popup>
    </DialogPrimitive.Portal>
  )
}

/**
 * Under 640px a `mobile="sheet"` dialog sits on the bottom edge, full width, at most 90% tall, scrolling inside, with
 * its `DialogFooter` stuck to the bottom so the actions never scroll out of view. Use it for any dialog with a form.
 */
const mobileSheet =
  "max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:max-w-full max-sm:max-h-[90dvh] max-sm:translate-x-0 max-sm:translate-y-0 max-sm:overflow-y-auto max-sm:border-x-0 max-sm:border-b-0 max-sm:pb-[max(1.25rem,env(safe-area-inset-bottom))]"

function DialogContent({
  className,
  children,
  showCloseButton = true,
  mobile = "dialog",
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Popup> & {
  className?: string
  showCloseButton?: boolean
  /** On phones: stay a centred dialog (the default), or rise from the bottom as a sheet. */
  mobile?: "dialog" | "sheet"
}) {
  return (
    <DialogSurface surface="dialog" showCloseButton={showCloseButton} data-mobile={mobile}
      className={cn(
        "group/dialog bg-popover text-popover-foreground data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 grid max-w-[calc(100%-2rem)] gap-5 rounded-none border p-5 text-[13px]/5 shadow-lg duration-100 sm:max-w-md fixed top-1/2 left-1/2 z-50 w-full -translate-x-1/2 -translate-y-1/2",
        mobile === "sheet" && mobileSheet,
        className
      )}
      {...props}
    >
      {children}
    </DialogSurface>
  )
}

const DialogHeader = styledSlot("div", "dialog-header", "flex flex-col gap-1 pr-8")

export function DialogFormActions({ children, busy, onCancel, cancelDisabled, submitDisabled = busy, inlineIcon = true }: {
  children: React.ReactNode
  busy: boolean
  onCancel: () => void
  cancelDisabled?: boolean
  submitDisabled?: boolean
  inlineIcon?: boolean
}) {
  return (
    <DialogFooter>
      <Button type="button" variant="outline" disabled={cancelDisabled} onClick={onCancel}>Cancel</Button>
      <Button type="submit" disabled={submitDisabled}>
        {busy && <Loader2 className="animate-spin" data-icon={inlineIcon ? "inline-start" : undefined} />}
        {children}
      </Button>
    </DialogFooter>
  )
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        // In a phone bottom sheet the footer sticks to the bottom edge, over the fields that scroll under it.
        "group-data-[mobile=sheet]/dialog:max-sm:bg-popover group-data-[mobile=sheet]/dialog:max-sm:sticky group-data-[mobile=sheet]/dialog:max-sm:-bottom-[max(1.25rem,env(safe-area-inset-bottom))] group-data-[mobile=sheet]/dialog:max-sm:z-10 group-data-[mobile=sheet]/dialog:max-sm:-mx-5 group-data-[mobile=sheet]/dialog:max-sm:-mb-[max(1.25rem,env(safe-area-inset-bottom))] group-data-[mobile=sheet]/dialog:max-sm:border-t group-data-[mobile=sheet]/dialog:max-sm:px-5 group-data-[mobile=sheet]/dialog:max-sm:pt-3 group-data-[mobile=sheet]/dialog:max-sm:pb-[max(1.25rem,env(safe-area-inset-bottom))]",
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close render={<Button variant="outline" />}>Close</DialogPrimitive.Close>
      )}
    </div>
  )
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title> & { className?: string }) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn("text-[15px]/[22px] font-semibold", className)}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description> & { className?: string }) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-muted-foreground *:[a]:hover:text-foreground text-sm/5 *:[a]:underline *:[a]:underline-offset-4", className)}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
}
