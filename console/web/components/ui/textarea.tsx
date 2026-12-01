import * as React from "react"

import { cn } from "@/lib/utils"

/** Grows with its content; same border, text and focus as `Input`. */
function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "border-input bg-input/20 dark:bg-input/30 placeholder:text-placeholder flex field-sizing-content min-h-16 w-full resize-none rounded-md border px-2.5 py-1.5 text-base/5 transition-[color,border-color,box-shadow] outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring md:text-[13px]/5 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 disabled:cursor-not-allowed disabled:opacity-50",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
