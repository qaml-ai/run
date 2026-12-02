import { cva, type VariantProps } from "class-variance-authority"
import { useRender } from "@base-ui/react/use-render"
import { mergeProps } from "@base-ui/react/merge-props"

import { cn } from "@/lib/utils"

/**
 * The console's control scale (console/DESIGN.md): `lg` 40px/14px for first-run steps, `default` 32px/13px for page
 * header actions, dialog footers and empty states, `sm` 28px/13px for toolbars and inline actions, `icon` 32 and
 * `icon-sm` 28 for row menus and copy buttons. Inputs and select triggers match `default`. Adjacent controls share a size.
 */
const buttonVariants = cva(
  "group/button inline-flex shrink-0 cursor-pointer items-center justify-center whitespace-nowrap rounded-md border border-transparent bg-clip-padding text-[13px]/5 font-medium outline-none select-none transition-[color,background-color,border-color,box-shadow,opacity] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/30 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/85",
        outline: "border-border bg-background text-foreground hover:bg-muted aria-expanded:bg-muted dark:bg-input/30 dark:hover:bg-input/60 dark:aria-expanded:bg-input/60",
        secondary: "bg-secondary text-secondary-foreground hover:bg-accent aria-expanded:bg-accent",
        ghost: "text-foreground hover:bg-muted aria-expanded:bg-muted dark:hover:bg-muted/70",
        // Alert red darkened for white words: 85% measures 4.87:1 (#ce3c2f), hover 73% 6.8:1 (#a82f25), in both themes
        // (the token is the same in each). No tint, no wash.
        destructive: "bg-[color-mix(in_oklab,var(--destructive)_85%,black)] text-white hover:bg-[color-mix(in_oklab,var(--destructive)_73%,black)] aria-expanded:bg-[color-mix(in_oklab,var(--destructive)_73%,black)]",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        lg: "h-10 gap-2 px-4 text-sm/5 has-data-[icon=inline-end]:pr-3.5 has-data-[icon=inline-start]:pl-3.5",
        default: "h-8 gap-1.5 px-3 has-data-[icon=inline-end]:pr-2.5 has-data-[icon=inline-start]:pl-2.5",
        sm: "h-7 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-3.5",
        icon: "size-8",
        "icon-sm": "size-7 [&_svg:not([class*='size-'])]:size-3.5",
        "icon-lg": "size-10",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  render,
  ref,
  type,
  ...props
}: useRender.ComponentProps<"button"> & VariantProps<typeof buttonVariants>) {
  const buttonProps = {
    "data-slot": "button",
    "data-variant": variant,
    "data-size": size,
    className: cn(buttonVariants({ variant, size, className })),
    // Keep the native form default when no type was supplied.
    type,
  }
  return useRender({
    defaultTagName: "button",
    render,
    ref,
    props: mergeProps<"button">(buttonProps, props),
  })
}

export { Button, buttonVariants }
