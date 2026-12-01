import * as React from "react"
import { ToggleGroup as ToggleGroupPrimitive } from "@base-ui/react/toggle-group"
import { Toggle as TogglePrimitive } from "@base-ui/react/toggle"

import { cn } from "@/lib/utils"

type ToggleSize = "default" | "sm"

const ToggleGroupContext = React.createContext<ToggleSize>("default")

/**
 * A joined row of choices for toolbars and filters ("All · Running"). The chosen item is outlined in ink on the muted
 * ground, never filled black. `value` is an array (Base UI); for one choice pass `[value]` and read `value[0]`.
 * Without `multiple`, the chosen item can't be switched off, so the group always has a value.
 */
function ToggleGroup({
  className,
  size = "default",
  multiple = false,
  onValueChange,
  children,
  ...props
}: Omit<ToggleGroupPrimitive.Props, "className"> & { className?: string; size?: ToggleSize }) {
  return (
    <ToggleGroupPrimitive
      data-slot="toggle-group"
      data-size={size}
      multiple={multiple}
      onValueChange={(value, details) => {
        if (!multiple && value.length === 0) return
        onValueChange?.(value, details)
      }}
      className={cn("inline-flex w-fit items-center data-vertical:flex-col", className)}
      {...props}
    >
      <ToggleGroupContext.Provider value={size}>{children}</ToggleGroupContext.Provider>
    </ToggleGroupPrimitive>
  )
}

function ToggleGroupItem({ className, ...props }: Omit<TogglePrimitive.Props, "className"> & { className?: string }) {
  const size = React.useContext(ToggleGroupContext)
  return (
    <TogglePrimitive
      data-slot="toggle-group-item"
      data-size={size}
      className={cn(
        "border-border text-muted-foreground relative -ml-px inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 border bg-transparent font-medium whitespace-nowrap outline-none transition-colors first:ml-0 hover:bg-muted hover:text-foreground focus-visible:z-20 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50 data-pressed:z-10 data-pressed:border-foreground data-pressed:bg-muted data-pressed:text-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
        size === "sm" ? "h-7 px-2.5 text-[13px]/5" : "h-8 px-3 text-[13px]/5",
        className
      )}
      {...props}
    />
  )
}

export { ToggleGroup, ToggleGroupItem }
