import * as React from "react"

import { cn } from "@/lib/utils"

/** 32px, matching the `default` Button. Phones get 16px text so iOS doesn't zoom into the field. */
function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "border-input bg-input/20 dark:bg-input/30 placeholder:text-placeholder file:text-foreground h-8 w-full min-w-0 rounded-md border px-2.5 py-1 text-base/5 transition-[color,border-color,box-shadow] outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring md:text-[13px]/5 file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-[13px] file:font-medium aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    />
  )
}

export { Input }
