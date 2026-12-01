import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

/**
 * One alert, three tones, all on the card ground with a 1px border (no washes): `default` says something worth
 * knowing, `warning` needs the reader's attention (an ink rule), `destructive` is an error or an empty balance (an
 * alert-red rule and icon). The text stays ink and muted: red text is too faint to read on paper.
 */
const alertVariants = cva(
  "group/alert relative grid w-full gap-0.5 border bg-card px-3.5 py-3 text-left text-[13px]/5 text-card-foreground has-[>svg]:grid-cols-[auto_1fr] gap-x-2.5 sm:has-data-[slot=alert-action]:grid-cols-[1fr_auto] sm:has-[>svg]:has-data-[slot=alert-action]:grid-cols-[auto_1fr_auto] *:[svg]:row-span-2 *:[svg]:mt-0.5 *:[svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "*:[svg]:text-muted-foreground",
        warning: "border-l-3 border-l-foreground *:[svg]:text-foreground",
        destructive: "border-l-3 border-l-destructive *:[svg]:text-destructive",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

function Alert({
  className,
  variant,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof alertVariants>) {
  return (
    <div
      data-slot="alert"
      data-variant={variant ?? "default"}
      role="alert"
      className={cn(alertVariants({ variant }), className)}
      {...props}
    />
  )
}

function AlertTitle({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-title"
      className={cn(
        "font-medium text-foreground group-has-[>svg]/alert:col-start-2 [&_a]:underline [&_a]:underline-offset-4",
        className
      )}
      {...props}
    />
  )
}

function AlertDescription({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-description"
      className={cn(
        "text-muted-foreground text-[13px]/5 text-pretty group-has-[>svg]/alert:col-start-2 [&_p:not(:last-child)]:mb-2 [&_a]:text-foreground [&_a]:underline [&_a]:underline-offset-4",
        className
      )}
      {...props}
    />
  )
}

/** Buttons at the alert's right edge, vertically centred (under the text on phones); use `sm` buttons. */
function AlertAction({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-action"
      className={cn("mt-2 flex flex-wrap items-center gap-2 group-has-[>svg]/alert:col-start-2 sm:row-span-2 sm:row-start-1 sm:mt-0 sm:self-center sm:pl-2 sm:col-start-2 sm:group-has-[>svg]/alert:col-start-3", className)}
      {...props}
    />
  )
}

export { Alert, AlertTitle, AlertDescription, AlertAction, alertVariants }
