import * as React from "react";
import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { CheckIcon, ChevronRightIcon } from "lucide-react";
import { cn } from "@/lib/utils";

const DropdownMenu = (props: React.ComponentProps<typeof MenuPrimitive.Root>) => <MenuPrimitive.Root data-slot="dropdown-menu" {...props} />;
const DropdownMenuTrigger = (props: React.ComponentProps<typeof MenuPrimitive.Trigger>) => <MenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props} />;
const DropdownMenuGroup = (props: React.ComponentProps<typeof MenuPrimitive.Group>) => <MenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />;
const DropdownMenuRadioGroup = (props: React.ComponentProps<typeof MenuPrimitive.RadioGroup>) => <MenuPrimitive.RadioGroup data-slot="dropdown-menu-radio-group" {...props} />;
const DropdownMenuSub = (props: React.ComponentProps<typeof MenuPrimitive.SubmenuRoot>) => <MenuPrimitive.SubmenuRoot data-slot="dropdown-menu-sub" {...props} />;

const content = "bg-popover text-popover-foreground z-50 min-w-40 overflow-x-hidden overflow-y-auto border p-1 shadow-md outline-none dark:border-strong/40 max-h-(--available-height) origin-(--transform-origin) data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 duration-100";
const item = "data-highlighted:bg-accent data-highlighted:text-accent-foreground data-popup-open:bg-accent relative flex min-h-8 w-full cursor-default items-center gap-2.5 px-2.5 py-1.5 text-[13px]/5 outline-hidden select-none data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4";

type MenuContentProps = React.ComponentProps<typeof MenuPrimitive.Popup> &
  Pick<React.ComponentProps<typeof MenuPrimitive.Positioner>,
    "side" | "sideOffset" | "align" | "alignOffset" | "collisionAvoidance" | "collisionBoundary" | "collisionPadding" | "sticky" | "arrowPadding"
  > & { className?: string };

function MenuPopup({
  className, side, sideOffset = 0, align, alignOffset = 0,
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
        <MenuPrimitive.Popup className={cn(content, className)} {...props} />
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

function DropdownMenuContent({ sideOffset = 4, ...props }: MenuContentProps) {
  return <MenuPopup data-slot="dropdown-menu-content" sideOffset={sideOffset} {...props} />;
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

/** A choice of one; the check marks the selected row. */
function DropdownMenuRadioItem({ className, children, ...props }: React.ComponentProps<typeof MenuPrimitive.RadioItem> & { className?: string }) {
  return (
    <MenuPrimitive.RadioItem closeOnClick data-slot="dropdown-menu-radio-item" className={cn(item, "data-checked:bg-accent pr-8", className)} {...props}>
      {children}
      <span className="pointer-events-none absolute right-2.5 flex items-center"><MenuPrimitive.RadioItemIndicator><CheckIcon className="size-3.5" /></MenuPrimitive.RadioItemIndicator></span>
    </MenuPrimitive.RadioItem>
  );
}

/**
 * A Silkscreen section label, as table heads and eyebrows are set.
 * Must sit inside a DropdownMenuGroup.
 */
function DropdownMenuLabel({ className, ...props }: React.ComponentProps<typeof MenuPrimitive.GroupLabel> & { className?: string }) {
  return <MenuPrimitive.GroupLabel data-slot="dropdown-menu-label" className={cn("text-muted-foreground px-2.5 pt-2 pb-1 text-[10px] uppercase tracking-[0.3em]", className)} style={{ fontFamily: '"Silkscreen", monospace' }} {...props} />;
}

function DropdownMenuSeparator({ className, ...props }: React.ComponentProps<typeof MenuPrimitive.Separator> & { className?: string }) {
  return <MenuPrimitive.Separator data-slot="dropdown-menu-separator" className={cn("bg-border -mx-1 my-1 h-px", className)} {...props} />;
}

function DropdownMenuSubTrigger({ className, children, ...props }: React.ComponentProps<typeof MenuPrimitive.SubmenuTrigger> & { className?: string }) {
  return <MenuPrimitive.SubmenuTrigger data-slot="dropdown-menu-sub-trigger" className={cn(item, className)} {...props}>{children}<ChevronRightIcon className="ml-auto size-4" /></MenuPrimitive.SubmenuTrigger>;
}

function DropdownMenuSubContent({ className, ...props }: MenuContentProps) {
  return <MenuPopup data-slot="dropdown-menu-sub-content" className={cn("max-h-(--available-height)", className)} {...props} />;
}

export {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
};
