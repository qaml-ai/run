import { useEffect, useRef, type Ref } from "react";
import { ChevronDown, Search, X } from "lucide-react";
import { FilterRadioItem } from "@/components/obs/filter-radio-item";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { formatCount } from "@/lib/time-words";
import { cn } from "@/lib/utils";
import { SHOWS, type Show } from "../model";

/** Full width and tall, as mock F's: "/" focuses it from anywhere on the page, × clears it while it has text. */
export function SearchBox({ value, onChange, inputRef }: {
  value: string;
  onChange: (value: string) => void;
  inputRef: Ref<HTMLInputElement>;
}) {
  const own = useRef<HTMLInputElement>(null);
  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], [role=dialog], [role=menu]")) return;
      event.preventDefault();
      own.current?.focus();
    }
    document.addEventListener("keydown", focusSearch);
    return () => document.removeEventListener("keydown", focusSearch);
  }, []);
  return (
    <label className="border-strong focus-within:border-foreground focus-within:ring-foreground flex h-13 cursor-text items-center gap-3 border pr-3 pl-4 focus-within:ring-1">
      <Search aria-hidden="true" className="text-foreground size-5 shrink-0" />
      <input
        ref={node => {
          own.current = node;
          if (typeof inputRef === "function") inputRef(node);
          else if (inputRef) inputRef.current = node;
        }}
        type="search"
        aria-label="Search sessions"
        placeholder="Search by session name or ID"
        autoComplete="off"
        spellCheck={false}
        value={value}
        onChange={event => onChange(event.target.value)}
        className="placeholder:text-placeholder h-full min-w-0 flex-1 bg-transparent text-base/6 outline-none [&::-webkit-search-cancel-button]:appearance-none"
      />
      {value ? (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Clear search"
          className="text-muted-foreground hover:text-foreground"
          onClick={() => {
            onChange("");
            own.current?.focus();
          }}
        >
          <X className="size-4" />
        </Button>
      ) : (
        <kbd aria-hidden="true" className="text-muted-foreground mr-1 border px-1.5 font-sans text-xs/[18px] max-sm:hidden">/</kbd>
      )}
    </label>
  );
}

export const SHOW_LABELS: Record<Show, string> = {
  all: "All", running: "Running", waiting: "Waiting for an answer", queued: "Queued", failed: "Latest run failed", idle: "Idle",
};

/** All · Running · Waiting for an answer · Queued · Latest run failed · Idle, each with its count (none while reading). */
export function StatusTabs({ show, counts, onChange }: {
  show: Show;
  counts?: Record<Show, number>;
  onChange: (show: Show) => void;
}) {
  return (
    <ToggleGroup value={[show]} onValueChange={value => onChange(value[0] as Show)} aria-label="Status" className="flex-wrap">
      {SHOWS.map(value => value === "queued" && !counts?.queued && show !== value ? null : (
        <ToggleGroupItem key={value} value={value} className="text-foreground font-normal">
          {SHOW_LABELS[value]}
          {counts && <span className="text-muted-foreground tabular-nums">{formatCount(counts[value])}</span>}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

/** "Agent ▾", or the picked agent's slug in the picked style. Only agents with sessions are listed. */
export function AgentMenu({ agent, slugs, onChange, triggerRef }: {
  agent?: string;
  slugs: string[];
  onChange: (agent?: string) => void;
  triggerRef?: Ref<HTMLButtonElement>;
}) {
  const items = agent && !slugs.includes(agent) ? [...slugs, agent] : slugs;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        ref={triggerRef}
        render={(
          <Button
            variant="outline"
            className={cn(
              "data-popup-open:border-strong hover:border-strong max-w-60 shrink-0 bg-transparent font-normal dark:bg-transparent",
              agent && "border-foreground data-popup-open:border-foreground hover:border-foreground bg-muted dark:bg-muted",
            )}
          />
        )}
      >
        <span className="truncate">{agent ?? "Agent"}</span>
        <ChevronDown className="text-muted-foreground size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-[min(20rem,var(--available-height))] max-w-[calc(100vw-2rem)] min-w-48 overflow-y-auto">
        <DropdownMenuRadioGroup value={agent ?? ""} onValueChange={value => onChange((value as string) || undefined)}>
          <FilterRadioItem value="">All agents</FilterRadioItem>
          {items.length > 0 && <DropdownMenuSeparator />}
          {items.map(slug => <FilterRadioItem key={slug} value={slug}><span className="truncate">{slug}</span></FilterRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
