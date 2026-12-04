import * as React from "react";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { cn } from "@/lib/utils";

const DropdownMenu = (props: React.ComponentProps<typeof MenuPrimitive.Root>) => <MenuPrimitive.Root data-slot="dropdown-menu" {...props} />;
const DropdownMenuTrigger = (props: React.ComponentProps<typeof MenuPrimitive.Trigger>) => <MenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props} />;

const content = "bg-popover text-popover-foreground z-50 min-w-40 overflow-x-hidden overflow-y-auto border p-1 shadow-md outline-none dark:border-strong/40 max-h-(--available-height) origin-(--transform-origin) data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 duration-100";
const item = "data-highlighted:bg-accent data-highlighted:text-accent-foreground data-popup-open:bg-accent relative flex min-h-8 w-full cursor-default items-center gap-2.5 px-2.5 py-1.5 text-[13px]/5 outline-hidden select-none data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4";

type MenuContentProps = React.ComponentProps<typeof MenuPrimitive.Popup> &
  Pick<React.ComponentProps<typeof MenuPrimitive.Positioner>,
    "side" | "sideOffset" | "align" | "alignOffset" | "collisionAvoidance" | "collisionBoundary" | "collisionPadding" | "sticky" | "arrowPadding"
  > & { className?: string };

function DropdownMenuContent({
  className, side, sideOffset = 4, align, alignOffset = 0,
  collisionAvoidance, collisionBoundary, collisionPadding = 8, sticky, arrowPadding, ...props
}: MenuContentProps) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner
        className="z-50 outline-none"
        side={side}
        sideOffset={sideOffset}
        align={align}
        alignOffset={alignOffset}
        collisionAvoidance={collisionAvoidance}
        collisionBoundary={collisionBoundary}
        collisionPadding={collisionPadding}
        sticky={sticky}
        arrowPadding={arrowPadding}
      >
        <MenuPrimitive.Popup data-slot="dropdown-menu-content" className={cn(content, className)} {...props} />
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

/**
 * `variant="destructive"`: the icon turns alert red and the highlight takes the danger tint. The words stay ink,
 * since red text is too faint on paper. Put destructive items last, after a separator.
 */
function DropdownMenuItem({ className, variant = "default", ...props }: React.ComponentProps<typeof MenuPrimitive.Item> & { className?: string; variant?: "default" | "destructive" }) {
  return (
    <MenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-variant={variant}
      className={cn(item, "data-[variant=destructive]:data-highlighted:bg-[var(--tint-danger)] data-[variant=destructive]:[&_svg]:text-destructive", className)}
      {...props}
    />
  );
}

function DropdownMenuSeparator({ className, ...props }: React.ComponentProps<typeof MenuPrimitive.Separator> & { className?: string }) {
  return <MenuPrimitive.Separator data-slot="dropdown-menu-separator" className={cn("bg-border -mx-1 my-1 h-px", className)} {...props} />;
}

export {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
};
