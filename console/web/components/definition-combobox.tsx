import { useMemo, useState } from "react";
import { Combobox } from "@base-ui/react/combobox";
import { ChevronsUpDown } from "lucide-react";
import { PickerPopup, PickerGroupLabel, PickerIndicator } from "./combobox-parts";
import { cn } from "@/lib/utils";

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
  value, onChange, options, id, placeholder = "Pick one", searchPlaceholder = "Search definitions", label = "Definitions",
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
      <PickerPopup label={label} searchPlaceholder={searchPlaceholder} className="min-w-64" empty={empty}>
        <Combobox.List className="max-h-[min(20rem,calc(var(--available-height)-4rem))] scroll-py-1 overflow-y-auto overscroll-contain p-1 empty:hidden">
          {(group: OptionGroup) => (
            <Combobox.Group
              key={group.value}
              items={group.items}
              className={cn("pb-1 last:pb-0", group.value === TOP && "mb-1 border-b last:mb-0 last:border-b-0")}
            >
              {group.value !== TOP && (
                <PickerGroupLabel>{group.value}</PickerGroupLabel>
              )}
              <Combobox.Collection>
                {(option: DefinitionOption) => <OptionRow key={option.value} option={option} />}
              </Combobox.Collection>
            </Combobox.Group>
          )}
        </Combobox.List>
        {loading && <div className="text-muted-foreground border-t px-3 py-2.5 text-[13px]/5">{loading}</div>}
      </PickerPopup>
    </Combobox.Root>
  );
}

function OptionRow({ option }: { option: DefinitionOption }) {
  return (
    <Combobox.Item
      value={option}
      className="data-highlighted:bg-accent data-highlighted:text-accent-foreground grid min-h-8 cursor-default grid-cols-[0.875rem_minmax(0,1fr)] items-center gap-x-2 px-2 py-1.5 text-[13px]/5 outline-none select-none"
    >
      <PickerIndicator />
      <span className="col-start-2 min-w-0 break-words text-pretty">
        <span className={cn(option.mono && "font-mono")}>{option.label}</span>
        {option.meta && <span className="text-muted-foreground"> · {option.meta}</span>}
      </span>
    </Combobox.Item>
  );
}
