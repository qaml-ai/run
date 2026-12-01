import type * as React from "react"
import { Avatar as AvatarPrimitive } from "@base-ui/react/avatar"

import { cn } from "@/lib/utils"

type AvatarSize = "sm" | "default" | "lg"

const sizes: Record<AvatarSize, string> = {
  sm: "size-5 text-[8px]",
  default: "size-6 text-[10px]",
  lg: "size-8 text-[11px]",
}

/**
 * A square portrait, 24px by default (20 `sm`, 32 `lg`). Without an image, the fallback shows initials in Silkscreen
 * on the muted ground; use `initials()` to make them.
 */
function Avatar({ className, size = "default", ...props }: Omit<AvatarPrimitive.Root.Props, "className"> & { className?: string; size?: AvatarSize }) {
  return (
    <AvatarPrimitive.Root
      data-slot="avatar"
      data-size={size}
      className={cn("bg-muted text-foreground relative inline-flex shrink-0 items-center justify-center overflow-hidden border select-none", sizes[size], className)}
      {...props}
    />
  )
}

function AvatarImage({ className, ...props }: Omit<AvatarPrimitive.Image.Props, "className"> & { className?: string }) {
  return <AvatarPrimitive.Image data-slot="avatar-image" className={cn("size-full object-cover", className)} {...props} />
}

function AvatarFallback({ className, style, ...props }: Omit<AvatarPrimitive.Fallback.Props, "className" | "style"> & { className?: string; style?: React.CSSProperties }) {
  return (
    <AvatarPrimitive.Fallback
      data-slot="avatar-fallback"
      className={cn("flex size-full items-center justify-center pl-[0.1em] leading-none uppercase", className)}
      style={{ ...style, fontFamily: '"Silkscreen", monospace' }}
      {...props}
    />
  )
}

/** Up to two initials from a name or an email: "Maya Okafor" -> "MO", "maya@northwind.dev" -> "M". */
function initials(name: string | null | undefined): string {
  const words = (name ?? "").replace(/@.*$/, "").split(/[\s._-]+/).filter(Boolean)
  if (!words.length) return "?"
  return (words.length === 1 ? words[0].slice(0, 1) : words[0].slice(0, 1) + words[words.length - 1].slice(0, 1)).toUpperCase()
}

export { Avatar, AvatarImage, AvatarFallback, initials }
