import type { ReactNode } from "react";
import { Combobox } from "@base-ui/react/combobox";
import { Check, Search } from "lucide-react";
import { PIXEL_STYLE } from "@/components/brand";
import { cn } from "@/lib/utils";

export function PickerPopup({ label, searchPlaceholder, className, empty, children }: {
  label: string;
  searchPlaceholder: string;
  className: string;
  empty: ReactNode;
  children: ReactNode;
}) {
  return (
    <Combobox.Portal>
      <Combobox.Positioner className="z-50 outline-none" sideOffset={4} align="start" collisionPadding={8}>
        <Combobox.Popup
          data-slot="combobox-content"
          aria-label={label}
          className={cn("bg-popover text-popover-foreground data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=top]:slide-in-from-bottom-2 flex w-(--anchor-width) max-w-(--available-width) origin-(--transform-origin) flex-col border shadow-md outline-none duration-100 dark:border-strong/40", className)}
        >
          <div className="flex items-center gap-2 border-b px-2.5">
            <Search className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
            <Combobox.Input
              placeholder={searchPlaceholder}
              className="placeholder:text-placeholder h-9 w-full min-w-0 bg-transparent font-mono text-base/5 outline-none placeholder:font-sans md:text-[13px]/5"
            />
          </div>
          <Combobox.Empty>
            <div className="text-muted-foreground px-3 py-6 text-center text-[13px]/5">{empty}</div>
          </Combobox.Empty>
          {children}
        </Combobox.Popup>
      </Combobox.Positioner>
    </Combobox.Portal>
  );
}

export function PickerGroupLabel({ children }: { children: ReactNode }) {
  return (
    <Combobox.GroupLabel
      className="text-muted-foreground px-2 pt-2 pb-1 text-[10px] leading-none tracking-[0.18em] uppercase select-none"
      style={PIXEL_STYLE}
    >
      {children}
    </Combobox.GroupLabel>
  );
}

export function PickerIndicator() {
  return (
    <Combobox.ItemIndicator className="flex items-center">
      <Check className="size-3.5" aria-hidden="true" />
    </Combobox.ItemIndicator>
  );
}
