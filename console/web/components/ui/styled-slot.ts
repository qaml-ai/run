import { createElement, type JSX } from "react";
import { cn } from "@/lib/utils";

/** A styled HTML element that still accepts the native attributes and ref. */
export function styledSlot<Tag extends keyof HTMLElementTagNameMap & keyof JSX.IntrinsicElements>(tag: Tag, slot: string, baseClassName: string) {
  return function StyledSlot({ className, ...props }: JSX.IntrinsicElements[Tag]) {
    return createElement(tag, { "data-slot": slot, className: cn(baseClassName, className), ...props });
  };
}
