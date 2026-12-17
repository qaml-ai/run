import type { ReactNode } from "react";
import { DropdownMenuRadioItem } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

export function FilterRadioItem({ value, children, className }: { value: string; children: ReactNode; className?: string }) {
  return (
    <DropdownMenuRadioItem value={value} className={cn(
      "pr-2.5 pl-9 data-checked:bg-transparent data-highlighted:bg-accent [&>span:last-child]:right-auto [&>span:last-child]:left-3",
      className,
    )}>
      {children}
    </DropdownMenuRadioItem>
  );
}
