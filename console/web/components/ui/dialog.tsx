"use client"

import * as React from "react"
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog"

import { useReturnFocus } from "@/lib/focus"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { XIcon } from "lucide-react"

function Dialog({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />
}

function DialogTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Backdrop> & { className?: string }) {
  return (
    <DialogPrimitive.Backdrop
      data-slot="dialog-overlay"
      className={cn("data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 bg-black/70 duration-100 supports-backdrop-filter:backdrop-blur-xs fixed inset-0 isolate z-50", className)}
      {...props}
    />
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
  const returnFocus = useReturnFocus()
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Popup
        ref={returnFocus.ref}
        finalFocus={returnFocus.finalFocus}
        data-slot="dialog-content"
        data-mobile={mobile}
        className={cn(
          "group/dialog bg-popover text-popover-foreground data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 grid max-w-[calc(100%-2rem)] gap-5 rounded-none border p-5 text-[13px]/5 shadow-lg duration-100 sm:max-w-md fixed top-1/2 left-1/2 z-50 w-full -translate-x-1/2 -translate-y-1/2",
          // A dialog opened on top of this one (a confirm over a reveal) dims it as the backdrop (black at 70%) dims the
          // page. A filter, not an overlay, so it also reaches the border a scrolling phone sheet clips.
          "data-nested-dialog-open:brightness-[0.3]",
          mobile === "sheet" && mobileSheet,
          className
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            render={<Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground absolute top-4 right-4" />}
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Popup>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-1 pr-8", className)}
      {...props}
    />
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
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
