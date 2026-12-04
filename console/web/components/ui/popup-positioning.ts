import type { Select } from "@base-ui/react/select"

export type PopupPositioning = Pick<Select.Positioner.Props,
  "side" | "sideOffset" | "align" | "alignOffset" | "collisionAvoidance" | "collisionBoundary" | "collisionPadding" | "sticky" | "arrowPadding"
>

/** Positioning belongs to the positioner. Refs, handlers, and other props belong to the popup. */
export function splitPopupPositioning<T extends PopupPositioning>({
  side, sideOffset, align, alignOffset, collisionAvoidance, collisionBoundary, collisionPadding = 8, sticky, arrowPadding, ...popup
}: T) {
  return {
    placement: { side, sideOffset, align, alignOffset, collisionAvoidance, collisionBoundary, collisionPadding, sticky, arrowPadding },
    popup,
  }
}
