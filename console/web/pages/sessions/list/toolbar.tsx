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
  all: "All", running: "Running", waiting: "Waiting for an answer", failed: "Latest run failed", "handed-off": "Handed off",
  idle: "Idle", queued: "Queued",
};

/** The tabs in the row; the rest wait under More, so the row stays on one line. */
const IN_ROW: Show[] = ["all", "running", "waiting", "failed"];

/**
 * All · Running · Waiting for an answer · Latest run failed · More ▾ (Handed off, Idle, Queued), each with its count
 * (none while reading). Picking one under More puts its name and count on the button, picked. More holds Handed off
 * only when the API says which sessions were (`handoffs`), and Queued only when it gives each session's state
 * (`states`): without them those counts would be guesses.
 */
export function StatusTabs({ show, counts, handoffs, states, onChange }: {
  show: Show;
  counts?: Record<Show, number>;
  handoffs: boolean;
  states: boolean;
  onChange: (show: Show) => void;
}) {
  const known = { "handed-off": handoffs, queued: states } as Partial<Record<Show, boolean>>;
  const more = SHOWS.filter(value => !IN_ROW.includes(value) && (known[value] ?? true));
  const inMore = more.includes(show);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <ToggleGroup
        value={inMore ? [] : [show]}
        // A second click on the picked tab leaves it picked.
        onValueChange={value => { if (value[0]) onChange(value[0] as Show); }}
        aria-label="Status"
        className="flex-wrap"
      >
        {IN_ROW.map(value => (
          <ToggleGroupItem key={value} value={value} className="text-foreground font-normal">
            {SHOW_LABELS[value]}
            {counts && <span className="text-muted-foreground tabular-nums">{formatCount(counts[value])}</span>}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={(
            <Button
              variant="outline"
              aria-label={inMore ? `More statuses: ${SHOW_LABELS[show]}` : "More statuses"}
              className={cn(
                "data-popup-open:border-strong hover:border-strong h-8 shrink-0 gap-1.5 bg-transparent px-3 text-[13px]/5 font-normal dark:bg-transparent",
                inMore && "border-foreground data-popup-open:border-foreground hover:border-foreground bg-muted dark:bg-muted",
              )}
            />
          )}
        >
          {inMore ? SHOW_LABELS[show] : "More"}
          {inMore && counts && <span className="text-muted-foreground tabular-nums">{formatCount(counts[show])}</span>}
          <ChevronDown className="text-muted-foreground size-3.5" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-52">
          <DropdownMenuRadioGroup value={inMore ? show : ""} onValueChange={value => onChange(value as Show)}>
            {more.map(value => (
              <FilterRadioItem key={value} value={value}>
                <span className="flex-1">{SHOW_LABELS[value]}</span>
                {counts && <span className="text-muted-foreground ml-6 tabular-nums">{formatCount(counts[value])}</span>}
              </FilterRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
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

/** What a channel is called in the menu: its name, then its kind in words ("Support · Slack"). */
const CHANNEL_KINDS: Record<string, string> = { telegram: "Telegram", slack: "Slack", email: "Email", http: "Web chat" };
/** The kind in words, unless the name already says it ("Email"). */
const kindOf = (option: { name: string; kind: string }) => {
  const kind = CHANNEL_KINDS[option.kind];
  return kind && kind.toLowerCase() !== option.name.trim().toLowerCase() ? kind : undefined;
};
export type ChannelOption = { id: string; name: string; kind: string };

/**
 * "Channel ▾", or the picked channel's name in the picked style. Lists every channel the account has, since the list
 * can't say which of them have sessions. A channel that's since gone, still named in the address, stays pickable.
 */
export function ChannelMenu({ channel, channels, onChange }: {
  channel?: string;
  channels: ChannelOption[];
  onChange: (channel?: string) => void;
}) {
  const picked = channels.find(option => option.id === channel);
  const label = channel ? picked?.name ?? channel : "Channel";
  const items = channel && !picked ? [...channels, { id: channel, name: channel, kind: "" }] : channels;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={(
          <Button
            variant="outline"
            className={cn(
              "data-popup-open:border-strong hover:border-strong max-w-60 shrink-0 bg-transparent font-normal dark:bg-transparent",
              channel && "border-foreground data-popup-open:border-foreground hover:border-foreground bg-muted dark:bg-muted",
            )}
          />
        )}
      >
        <span className="truncate">{label}</span>
        <ChevronDown className="text-muted-foreground size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-[min(20rem,var(--available-height))] max-w-[calc(100vw-2rem)] min-w-48 overflow-y-auto">
        <DropdownMenuRadioGroup value={channel ?? ""} onValueChange={value => onChange((value as string) || undefined)}>
          <FilterRadioItem value="">All channels</FilterRadioItem>
          {items.length > 0 && <DropdownMenuSeparator />}
          {items.map(option => (
            <FilterRadioItem key={option.id} value={option.id}>
              <span className="truncate">{option.name}</span>
              {kindOf(option) && <span className="text-muted-foreground ml-2 shrink-0">{kindOf(option)}</span>}
            </FilterRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
