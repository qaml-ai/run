import * as React from "react"
import { RadioGroup as RadioGroupPrimitive } from "@base-ui/react/radio-group"
import { Radio as RadioPrimitive } from "@base-ui/react/radio"

import { cn } from "@/lib/utils"

/** A choice of one. Arrow keys move between options. Wrap each item and its words in a `<label>`. */
function RadioGroup({ className, ...props }: Omit<RadioGroupPrimitive.Props, "className"> & { className?: string }) {
  return <RadioGroupPrimitive data-slot="radio-group" className={cn("grid gap-2.5", className)} {...props} />
}

/**
 * A square radio: an outlined 16px box with a solid 6px ink square centred in it when chosen (squares everywhere, per
 * the brand). A Checkbox fills its box and shows a check, so the two never look alike.
 */
function RadioGroupItem({ className, ...props }: Omit<RadioPrimitive.Root.Props, "className"> & { className?: string }) {
  return (
    <RadioPrimitive.Root
      data-slot="radio-group-item"
      className={cn(
        "peer border-input bg-background inline-flex size-4 shrink-0 cursor-pointer items-center justify-center border outline-none transition-[border-color,box-shadow] hover:border-strong focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background aria-invalid:border-destructive data-checked:border-foreground data-disabled:cursor-not-allowed data-disabled:opacity-50 dark:bg-input/30",
        className
      )}
      {...props}
    >
      <RadioPrimitive.Indicator data-slot="radio-group-indicator" className="bg-foreground block size-1.5" />
    </RadioPrimitive.Root>
  )
}

/**
 * A whole card as one option, for choosing a kind before its fields (New channel: Slack, Email, HTTP; New key: Full or
 * Limited access). The chosen card gets a 2px ink border and a filled 8px ink square in its top-right corner; there is
 * no radio box, so a card never reads as a checkbox.
 */
function RadioGroupCard({
  className,
  icon,
  title,
  description,
  children,
  ...props
}: Omit<RadioPrimitive.Root.Props, "className" | "title"> & {
  className?: string
  icon?: React.ReactNode
  title: React.ReactNode
  description?: React.ReactNode
}) {
  return (
    <RadioPrimitive.Root
      data-slot="radio-group-card"
      render={<div />}
      className={cn(
        "group/radio-card bg-card relative flex min-w-0 cursor-pointer flex-col gap-1 border p-4 pr-9 text-left outline-none transition-[border-color,box-shadow] hover:border-strong focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-checked:border-foreground data-checked:shadow-[inset_0_0_0_1px_var(--foreground)] data-disabled:cursor-not-allowed data-disabled:opacity-50",
        className
      )}
      {...props}
    >
      <RadioPrimitive.Indicator aria-hidden="true" className="bg-foreground absolute top-3 right-3 block size-2" />
      {icon && <span className="text-foreground mb-1 [&_svg]:size-5">{icon}</span>}
      <span className="text-sm/5 font-medium">{title}</span>
      {description && <span className="text-muted-foreground text-[13px]/5">{description}</span>}
      {children}
    </RadioPrimitive.Root>
  )
}

export { RadioGroup, RadioGroupItem, RadioGroupCard }
