import type { ReactNode } from "react";
import { MoreHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

export interface RowMenuItem {
  label: string;
  /** One line under the label: what it does ("Copy this agent with its history and files"). */
  description?: string;
  icon?: ReactNode;
  onSelect: () => void;
  /** Delete and the like: listed last, after a separator, with a red icon. */
  destructive?: boolean;
  disabled?: boolean;
}

/**
 * The `…` at the end of a table row (or beside a page title): a 28px ghost button that opens the row's actions.
 * Ordinary items come first, destructive ones last after a separator. Clicks inside never reach a clickable row.
 *
 *   <RowMenu label="Actions for support-triage" items={[
 *     { label: "Open", onSelect: open },
 *     { label: "Duplicate", description: "Copy this agent with its history and files.", onSelect: duplicate },
 *     { label: "Delete", icon: <Trash2 />, destructive: true, onSelect: confirmDelete },
 *   ]} />
 */
export function RowMenu({ items, label = "More actions", align = "end", size = "icon-sm", className }: {
  items: RowMenuItem[];
  /** The trigger's name for screen readers: "Actions for support-triage". */
  label?: string;
  align?: "start" | "center" | "end";
  size?: "icon-sm" | "icon";
  className?: string;
}) {
  const ordinary = items.filter(item => !item.destructive);
  const destructive = items.filter(item => item.destructive);
  const described = items.some(item => item.description);
  // When any item has an icon, every label starts in the same column.
  const iconed = items.some(item => item.icon);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="ghost" size={size} aria-label={label} className={cn("text-muted-foreground hover:text-foreground data-popup-open:bg-muted data-popup-open:text-foreground", className)} />}
        onClick={event => event.stopPropagation()}
      >
        <MoreHorizontal />
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className={described ? "w-72" : "min-w-44"} onClick={event => event.stopPropagation()}>
        {ordinary.map(item => <Row key={item.label} item={item} iconed={iconed} />)}
        {ordinary.length > 0 && destructive.length > 0 && <DropdownMenuSeparator />}
        {destructive.map(item => <Row key={item.label} item={item} iconed={iconed} />)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Row({ item, iconed }: { item: RowMenuItem; iconed: boolean }) {
  return (
    <DropdownMenuItem
      variant={item.destructive ? "destructive" : "default"}
      disabled={item.disabled}
      onClick={() => item.onSelect()}
      className={cn(item.description && "items-start py-2")}
    >
      {iconed && <span aria-hidden="true" className={cn("text-muted-foreground flex size-4 shrink-0 [&_svg]:size-4", item.description && "mt-0.5")}>{item.icon}</span>}
      <span className="flex min-w-0 flex-col">
        <span>{item.label}</span>
        {item.description && <span className="text-muted-foreground text-xs/4 mt-0.5 whitespace-normal">{item.description}</span>}
      </span>
    </DropdownMenuItem>
  );
}
