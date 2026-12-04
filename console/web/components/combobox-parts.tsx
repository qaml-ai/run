import type { ComponentProps, ReactNode } from "react";
import { Combobox } from "@base-ui/react/combobox";
import { Check, ChevronsUpDown, Search } from "lucide-react";
import { PIXEL_STYLE } from "@/components/brand";
import { cn } from "@/lib/utils";

export function PickerTrigger<T>({ children, placeholder, invalidRing, className, ...trigger }: Omit<ComponentProps<typeof Combobox.Trigger>, "children" | "className"> & {
  children: (value: T) => ReactNode; placeholder: string; invalidRing?: boolean; className?: string;
}) {
  return (
    <Combobox.Trigger {...trigger}
      className={cn(
        "border-input bg-input/20 hover:bg-input/40 data-popup-open:border-ring aria-invalid:border-destructive dark:bg-input/30 dark:hover:bg-input/50 flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 border px-2.5 text-left text-[13px]/5 outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring transition-[background-color,border-color,box-shadow] disabled:cursor-not-allowed disabled:opacity-50",
        invalidRing && "aria-invalid:ring-2 aria-invalid:ring-destructive/20", className,
      )}>
      <Combobox.Value>
        {(value: T | null) => value ? children(value) : <span className="text-placeholder min-w-0 flex-1 truncate">{placeholder}</span>}
      </Combobox.Value>
      <ChevronsUpDown className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
    </Combobox.Trigger>
  );
}

export function PickerList({ className, ...props }: Omit<ComponentProps<typeof Combobox.List>, "className"> & { className: string }) {
  return <Combobox.List className={cn(className, "scroll-py-1 overflow-y-auto overscroll-contain p-1 empty:hidden")} {...props} />;
}

export function PickerGroup<T>({ items, label, className, children }: {
  items: T[]; label?: ReactNode; className: string; children: (item: T) => ReactNode;
}) {
  return (
    <Combobox.Group items={items} className={className}>
      {label !== undefined && <PickerGroupLabel>{label}</PickerGroupLabel>}
      <Combobox.Collection>{children}</Combobox.Collection>
    </Combobox.Group>
  );
}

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
