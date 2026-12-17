import { useMemo, useState } from "react";
import { Combobox } from "@base-ui/react/combobox";
import { Check, ChevronsUpDown, Search } from "lucide-react";
import { usePreview } from "@/lib/preview";
import { cn, PIXEL_STYLE } from "@/lib/utils";

/** One row of a `DefinitionCombobox`. */
export interface DefinitionOption {
  value: string;
  /** Its name: a definition's slug or an agent's key (in Geist Mono with `mono`), or words ("No definition"). */
  label: string;
  mono?: boolean;
  /** Muted words after the name in the list: "support-triage runs on it". */
  meta?: string;
  /** Muted words after the name in the closed field, once chosen: "a copy". */
  chosenMeta?: string;
  /** The group it's listed under ("Definitions"). Rows without one come first, above a rule. */
  group?: string;
  /** More words a search finds it by, besides its name (the agents that run on a definition). */
  keywords?: string;
}

interface OptionGroup {
  value: string;
  items: DefinitionOption[];
}

const TOP = "__top__";

const matches = (option: DefinitionOption, query: string) => {
  const needle = query.trim().toLowerCase();
  return !needle || `${option.label} ${option.keywords ?? ""}`.toLowerCase().includes(needle);
};

/**
 * Pick a definition (or whatever else the page offers beside them): a 32px field, like `ModelCombobox`, that opens a
 * searchable list at the field's width. Rows without a group sit first, above a rule ("No definition"); then each group
 * under its pixel label, in the order the options give. A row is its name, in Geist Mono for slugs and keys, and muted
 * words after it. The page decides the options; the field shows the chosen one's name and its `chosenMeta`.
 */
export function DefinitionCombobox({
  value, onChange, options, id, placeholder = "Pick one", searchPlaceholder, label,
  empty = "Nothing matches.", loading, disabled, className, ...aria
}: {
  value: string;
  onChange: (value: string) => void;
  options: DefinitionOption[];
  id?: string;
  /** The closed field with nothing chosen. */
  placeholder?: string;
  searchPlaceholder?: string;
  /** The list's name, for screen readers. */
  label?: string;
  /** Said when a search finds nothing. */
  empty?: string;
  /** The page is still reading what to offer: said under the rows it has. */
  loading?: string;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
}) {
  // The new console's preview calls definitions agents.
  const preview = usePreview();
  searchPlaceholder ??= preview ? "Search agents" : "Search definitions";
  label ??= preview ? "Agents" : "Definitions";
  const [query, setQuery] = useState("");
  const groups = useMemo<OptionGroup[]>(() => {
    const out: OptionGroup[] = [];
    for (const option of options) {
      const key = option.group ?? TOP;
      const group = out.find(item => item.value === key);
      if (group) group.items.push(option);
      else out.push({ value: key, items: [option] });
    }
    return out.sort((a, b) => Number(b.value === TOP) - Number(a.value === TOP));
  }, [options]);
  const selected = options.find(option => option.value === value) ?? null;

  return (
    <Combobox.Root<DefinitionOption>
      items={groups}
      value={selected}
      onValueChange={next => {
        // Choosing the chosen row again keeps it.
        if (next) onChange((next as DefinitionOption).value);
        setQuery("");
      }}
      onOpenChange={open => {
        if (!open) setQuery("");
      }}
      inputValue={query}
      onInputValueChange={setQuery}
      filter={matches}
      itemToStringLabel={option => option.label}
      itemToStringValue={option => option.value}
      isItemEqualToValue={(a, b) => a.value === b.value}
      disabled={disabled}
      autoHighlight
    >
      <Combobox.Trigger
        id={id}
        {...aria}
        className={cn(
          "border-input bg-input/20 hover:bg-input/40 data-popup-open:border-ring aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 dark:bg-input/30 dark:hover:bg-input/50 flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 border px-2.5 text-left text-[13px]/5 outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring transition-[background-color,border-color,box-shadow] disabled:cursor-not-allowed disabled:opacity-50",
          className,
        )}
      >
        <Combobox.Value>
          {(option: DefinitionOption | null) => option
            ? (
              <span className="min-w-0 flex-1 truncate">
                <span className={cn(option.mono && "font-mono")}>{option.label}</span>
                {option.chosenMeta && <span className="text-muted-foreground"> · {option.chosenMeta}</span>}
              </span>
            )
            : <span className="text-placeholder min-w-0 flex-1 truncate">{placeholder}</span>}
        </Combobox.Value>
        <ChevronsUpDown className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
      </Combobox.Trigger>
      <Combobox.Portal>
        <Combobox.Positioner className="z-50 outline-none" sideOffset={4} align="start" collisionPadding={8}>
          <Combobox.Popup
            data-slot="combobox-content"
            aria-label={label}
            className="bg-popover text-popover-foreground data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=top]:slide-in-from-bottom-2 flex w-(--anchor-width) max-w-(--available-width) min-w-64 origin-(--transform-origin) flex-col border shadow-md outline-none duration-100 dark:border-strong/40"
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
            <Combobox.List className="max-h-[min(20rem,calc(var(--available-height)-4rem))] scroll-py-1 overflow-y-auto overscroll-contain p-1 empty:hidden">
              {(group: OptionGroup) => (
                <Combobox.Group
                  key={group.value}
                  items={group.items}
                  className={cn("pb-1 last:pb-0", group.value === TOP && "mb-1 border-b last:mb-0 last:border-b-0")}
                >
                  {group.value !== TOP && (
                    <Combobox.GroupLabel
                      className="text-muted-foreground px-2 pt-2 pb-1 text-[10px] leading-none tracking-[0.18em] uppercase select-none"
                      style={PIXEL_STYLE}
                    >
                      {group.value}
                    </Combobox.GroupLabel>
                  )}
                  <Combobox.Collection>
                    {(option: DefinitionOption) => <OptionRow key={option.value} option={option} />}
                  </Combobox.Collection>
                </Combobox.Group>
              )}
            </Combobox.List>
            {loading && <div className="text-muted-foreground border-t px-3 py-2.5 text-[13px]/5">{loading}</div>}
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  );
}

function OptionRow({ option }: { option: DefinitionOption }) {
  return (
    <Combobox.Item
      value={option}
      className="data-highlighted:bg-accent data-highlighted:text-accent-foreground grid min-h-8 cursor-default grid-cols-[0.875rem_minmax(0,1fr)] items-center gap-x-2 px-2 py-1.5 text-[13px]/5 outline-none select-none"
    >
      <Combobox.ItemIndicator className="flex items-center">
        <Check className="size-3.5" aria-hidden="true" />
      </Combobox.ItemIndicator>
      <span className="col-start-2 min-w-0 break-words text-pretty">
        <span className={cn(option.mono && "font-mono")}>{option.label}</span>
        {option.meta && <span className="text-muted-foreground"> · {option.meta}</span>}
      </span>
    </Combobox.Item>
  );
}
