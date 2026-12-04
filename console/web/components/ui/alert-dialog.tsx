"use client"

import * as React from "react"
import { AlertDialog as AlertDialogPrimitive } from "@base-ui/react/alert-dialog"

import { useReturnFocus } from "@/lib/focus"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"

function AlertDialog({
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Root>) {
  return <AlertDialogPrimitive.Root data-slot="alert-dialog" {...props} />
}

function AlertDialogTrigger({
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Trigger>) {
  return (
    <AlertDialogPrimitive.Trigger data-slot="alert-dialog-trigger" {...props} />
  )
}

function AlertDialogPortal({
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Portal>) {
  return (
    <AlertDialogPrimitive.Portal data-slot="alert-dialog-portal" {...props} />
  )
}

function AlertDialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Backdrop> & { className?: string }) {
  return (
    // Drawn over a sheet or another dialog too (Base UI skips nested backdrops by default): it dims what's under the
    // question and keeps the pointer off it.
    <AlertDialogPrimitive.Backdrop
      forceRender
      data-slot="alert-dialog-overlay"
      className={cn("data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 bg-black/70 duration-100 supports-backdrop-filter:backdrop-blur-xs fixed inset-0 z-50", className)}
      {...props}
    />
  )
}

function AlertDialogContent({
  className,
  size = "default",
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Popup> & {
  className?: string
  size?: "default" | "sm"
}) {
  const returnFocus = useReturnFocus()
  return (
    <AlertDialogPortal>
      <AlertDialogOverlay />
      <AlertDialogPrimitive.Popup
        ref={returnFocus.ref}
        finalFocus={returnFocus.finalFocus}
        data-slot="alert-dialog-content"
        data-size={size}
        className={cn(
          "data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 bg-popover text-popover-foreground gap-5 rounded-none border p-5 shadow-lg duration-100 data-[size=default]:max-w-[calc(100%-2rem)] data-[size=sm]:max-w-72 data-[size=default]:sm:max-w-md group/alert-dialog-content fixed top-1/2 left-1/2 z-50 grid w-full -translate-x-1/2 -translate-y-1/2 outline-none",
          className
        )}
        {...props}
      />
    </AlertDialogPortal>
  )
}

function AlertDialogHeader({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-header"
      className={cn("grid grid-rows-[auto_1fr] place-items-center gap-1.5 text-center has-data-[slot=alert-dialog-media]:grid-rows-[auto_auto_1fr] has-data-[slot=alert-dialog-media]:gap-x-4 sm:group-data-[size=default]/alert-dialog-content:place-items-start sm:group-data-[size=default]/alert-dialog-content:text-left sm:group-data-[size=default]/alert-dialog-content:has-data-[slot=alert-dialog-media]:grid-rows-[auto_1fr]", className)}
      {...props}
    />
  )
}

function AlertDialogFooter({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 group-data-[size=sm]/alert-dialog-content:grid group-data-[size=sm]/alert-dialog-content:grid-cols-2 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    />
  )
}

function AlertDialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Title> & { className?: string }) {
  return (
    <AlertDialogPrimitive.Title
      data-slot="alert-dialog-title"
      className={cn("text-[15px]/[22px] font-semibold sm:group-data-[size=default]/alert-dialog-content:group-has-data-[slot=alert-dialog-media]/alert-dialog-content:col-start-2", className)}
      {...props}
    />
  )
}

function AlertDialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Description> & { className?: string }) {
  return (
    <AlertDialogPrimitive.Description
      data-slot="alert-dialog-description"
      className={cn("text-muted-foreground *:[a]:hover:text-foreground text-sm/5 text-balance md:text-pretty *:[a]:underline *:[a]:underline-offset-4", className)}
      {...props}
    />
  )
}

type AlertDialogButtonProps = Omit<React.ComponentProps<typeof AlertDialogPrimitive.Close>, "className" | "render"> &
  Pick<React.ComponentProps<typeof Button>, "className" | "render" | "variant" | "size">

function AlertDialogButton({
  closeSlot,
  className,
  render,
  variant,
  size = "default",
  ...props
}: AlertDialogButtonProps & { closeSlot: "alert-dialog-action" | "alert-dialog-cancel" }) {
  return (
    <AlertDialogPrimitive.Close
      data-slot={closeSlot}
      render={<Button variant={variant} size={size} render={render} />}
      className={cn(className)}
      {...props}
    />
  )
}

function AlertDialogAction({ variant = "default", ...props }: AlertDialogButtonProps) {
  return <AlertDialogButton {...props} closeSlot="alert-dialog-action" variant={variant} />
}

function AlertDialogCancel({ variant = "outline", ...props }: AlertDialogButtonProps) {
  return <AlertDialogButton {...props} closeSlot="alert-dialog-cancel" variant={variant} />
}

function AlertDialogConfirmation({ title, description, descriptionRender, confirm, cancel = "Cancel", variant, onConfirm }: {
  title: React.ReactNode
  description: React.ReactNode
  descriptionRender?: React.ComponentProps<typeof AlertDialogDescription>["render"]
  confirm: React.ReactNode
  cancel?: React.ReactNode
  variant?: AlertDialogButtonProps["variant"]
  onConfirm?: AlertDialogButtonProps["onClick"]
}) {
  return (
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription render={descriptionRender}>{description}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>{cancel}</AlertDialogCancel>
        <AlertDialogAction variant={variant} onClick={onConfirm}>{confirm}</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  )
}

export {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogConfirmation,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
}
