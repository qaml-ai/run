import { useMemo, useState } from "react";
import { Combobox } from "@base-ui/react/combobox";
import { Check, ChevronsUpDown, Search, X } from "lucide-react";
import { PIXEL_STYLE } from "@/components/brand";
import { useApi, type Model } from "@/lib/api";
import { formatPricePerMillion } from "@/lib/format";
import { Link } from "@/lib/router";
import { providerName } from "@/lib/providers";
import { cn } from "@/lib/utils";

interface ModelGroup {
  value: string;
  items: Model[];
}

/** An id typed or pasted by hand ("openrouter/meta/muse-ember"): the API takes any `provider/model` it can route. */
function typedModel(id: string): Model {
  const [provider, ...rest] = id.split("/");
  const or = provider === "openrouter";
  return { id, provider, modelId: rest.join("/"), input: [], cost: or ? null : { input: 0, output: 0 }, ...(or ? { pricingNote: "At cost via OpenRouter", pricingUrl: "https://openrouter.ai/models" } : {}), available: true };
}

const TYPED = "__typed__";
const DEFAULT = "__default__";

/** The default the field can stand for, shown as "Account default (azure/gpt-6-luna)". */
export interface DefaultOption {
  /** "Account default" or "Platform default". */
  label: string;
  /** What it runs on today; undefined while that loads. */
  model?: string;
  /** The value that means the default: "" (send no model) or "camelrun/default" (store it, to follow). */
  value: string;
  /** Not offered (an agent whose model key set can't run it); `note` says why, in place of the model. */
  disabled?: boolean;
  note?: string;
}

/** The list's first row: the default itself, not a model. */
const DEFAULT_ITEM: Model = { id: DEFAULT, provider: "", modelId: "", input: [], cost: null, available: true };

/**
 * Pick a model: a 32px field that opens a searchable list grouped by provider. Each row shows the model id in Geist
 * Mono and its price per million tokens ("$3 / $15 per 1M"); models that need the account's own provider key are shown
 * but can't be picked ("Needs your key"). Any `provider/model` id can be pasted, since the API routes ids it doesn't
 * list (OpenRouter's, for one). An empty value means the account's default model; the × clears back to it. Where a
 * model is required (an agent always has one), pass `clearable={false}`.
 *
 * With `defaultOption`, the default is a row of its own at the top ("Account default", and the model it runs on
 * today), and the field names it when chosen. Its `value` is what the field holds for it.
 *
 * It loads `/v2/models` itself; pass `models` when the page already has them.
 */
export function ModelCombobox({ value, onChange, models: given, defaultOption, id, placeholder = "Default model", clearable = true, disabled, className, ...aria }: {
  value: string;
  onChange: (value: string) => void;
  models?: Model[];
  defaultOption?: DefaultOption;
  id?: string;
  placeholder?: string;
  /** Show the × that empties the field (back to the default model). */
  clearable?: boolean;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-invalid"?: boolean;
}) {
  const loaded = useApi<Model[]>(given ? undefined : "/v2/models");
  const models = given ?? loaded.data;
  const [query, setQuery] = useState("");

  const groups = useMemo<ModelGroup[]>(() => {
    const byProvider = new Map<string, Model[]>();
    for (const model of models ?? []) {
      const name = providerName(model.provider);
      byProvider.set(name, [...(byProvider.get(name) ?? []), model]);
    }
    return [...byProvider.entries()]
      .map(([name, items]) => ({
        value: name,
        items: items.sort((a, b) => Number(b.available) - Number(a.available) || a.id.localeCompare(b.id)),
      }))
      // Providers the account can use come first.
      .sort((a, b) => Number(b.items[0].available) - Number(a.items[0].available) || a.value.localeCompare(b.value));
  }, [models]);

  const byId = useMemo(() => new Map((models ?? []).map(model => [model.id, model])), [models]);
  const typed = query.trim();
  const offerTyped = typed.includes("/") && !/\s/.test(typed) && !byId.has(typed);
  const items = [
    ...(defaultOption ? [{ value: DEFAULT, items: [DEFAULT_ITEM] }] : []),
    ...(offerTyped ? [{ value: TYPED, items: [typedModel(typed)] }] : []),
    ...groups,
  ];
  const isDefault = !!defaultOption && value === defaultOption.value;
  const selected = isDefault ? DEFAULT_ITEM : value ? (byId.get(value) ?? typedModel(value)) : null;
  // The default row is found by its words and by the model it runs on.
  const label = (model: Model) => (model.id === DEFAULT ? `${defaultOption?.label ?? ""} ${defaultOption?.model ?? ""}` : model.id);

  return (
    <Combobox.Root<Model>
      items={items}
      value={selected}
      onValueChange={next => {
        const picked = (next as Model | null)?.id;
        onChange(picked === DEFAULT ? defaultOption!.value : picked ?? defaultOption?.value ?? "");
        setQuery("");
      }}
      inputValue={query}
      onInputValueChange={setQuery}
      itemToStringLabel={label}
      itemToStringValue={model => model.id}
      isItemEqualToValue={(a, b) => a.id === b.id}
      disabled={disabled}
      autoHighlight
    >
      <div className={cn("relative w-full min-w-0", className)}>
        <Combobox.Trigger
          id={id}
          {...aria}
          className="border-input bg-input/20 hover:bg-input/40 data-popup-open:border-ring aria-invalid:border-destructive dark:bg-input/30 dark:hover:bg-input/50 flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 border px-2.5 text-left text-[13px]/5 outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring transition-[background-color,border-color,box-shadow] disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Combobox.Value>
            {(model: Model | null) => model?.id === DEFAULT && defaultOption
              ? (
                <span className={cn("min-w-0 flex-1 truncate", clearable && "pr-6")}>
                  {defaultOption.label}
                  {defaultOption.model && <> <span className="text-muted-foreground font-mono">({defaultOption.model})</span></>}
                </span>
              )
              : model
                ? <span className={cn("min-w-0 flex-1 truncate font-mono", clearable && "pr-6")}>{model.id}</span>
                : <span className="text-placeholder min-w-0 flex-1 truncate">{placeholder}</span>}
          </Combobox.Value>
          <ChevronsUpDown className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
        </Combobox.Trigger>
        {clearable && value && !isDefault && !disabled && (
          <Combobox.Clear
            aria-label={defaultOption ? `Use the ${defaultOption.label.toLowerCase()}` : "Use the default model"}
            className="text-muted-foreground hover:text-foreground hover:bg-muted focus-visible:ring-ring absolute top-1 right-8 flex size-6 cursor-pointer items-center justify-center outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            <X className="size-3.5" aria-hidden="true" />
          </Combobox.Clear>
        )}
      </div>
      <Combobox.Portal>
        <Combobox.Positioner className="z-50 outline-none" sideOffset={4} align="start" collisionPadding={8}>
          <Combobox.Popup
            data-slot="combobox-content"
            aria-label="Models"
            className="bg-popover text-popover-foreground data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=top]:slide-in-from-bottom-2 flex w-(--anchor-width) max-w-(--available-width) min-w-80 origin-(--transform-origin) flex-col border shadow-md outline-none duration-100 dark:border-strong/40"
          >
            <div className="flex items-center gap-2 border-b px-2.5">
              <Search className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
              <Combobox.Input
                placeholder="Search, or paste a model id"
                className="placeholder:text-placeholder h-9 w-full min-w-0 bg-transparent font-mono text-base/5 outline-none placeholder:font-sans md:text-[13px]/5"
              />
            </div>
            <Combobox.Empty>
              <div className="text-muted-foreground px-3 py-6 text-center text-[13px]/5">
                {models
                  ? <>No model matches that. A full id such as <code className="text-foreground font-mono">openrouter/meta/muse-ember</code> works too.</>
                  : "Loading models…"}
              </div>
            </Combobox.Empty>
            <Combobox.List className="max-h-[min(20rem,calc(var(--available-height)-6rem))] scroll-py-1 overflow-y-auto overscroll-contain p-1 empty:hidden">
              {(group: ModelGroup) => group.value === DEFAULT && defaultOption ? (
                <Combobox.Group key={DEFAULT} items={group.items} className="mb-1 border-b pb-1 last:mb-0 last:border-b-0 last:pb-0">
                  <Combobox.Collection>
                    {() => <DefaultRow key={DEFAULT} option={defaultOption} />}
                  </Combobox.Collection>
                </Combobox.Group>
              ) : (
                <Combobox.Group key={group.value} items={group.items} className="pb-1 last:pb-0">
                  <div className="flex items-center justify-between gap-2 px-2 pt-2 pb-1">
                    <Combobox.GroupLabel
                      className="text-muted-foreground text-[10px] leading-none tracking-[0.18em] uppercase select-none"
                      style={PIXEL_STYLE}
                    >
                      {group.value === TYPED ? "Your id" : group.value}
                    </Combobox.GroupLabel>
                    {group.items[0]?.pricingUrl && (
                      <a
                        href={group.items[0].pricingUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        onMouseDown={event => event.stopPropagation()}
                        onClick={event => event.stopPropagation()}
                        className="text-muted-foreground hover:text-foreground font-sans text-[10px] leading-none underline underline-offset-4"
                      >
                        openrouter.ai/models
                      </a>
                    )}
                  </div>
                  <Combobox.Collection>
                    {(model: Model) => <ModelRow key={model.id} model={model} typed={group.value === TYPED} />}
                  </Combobox.Collection>
                </Combobox.Group>
              )}
            </Combobox.List>
            <div className="text-muted-foreground border-t px-3 py-2 text-xs/4">
              Some models run only on your own provider key.{" "}
              <Link to="settings/models" className="text-foreground underline underline-offset-4 whitespace-nowrap">Add a key</Link>
            </div>
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  );
}

/** "Account default" and, in mono on the right, the model it runs on today. */
function DefaultRow({ option }: { option: DefaultOption }) {
  return (
    <Combobox.Item
      value={DEFAULT_ITEM}
      disabled={option.disabled}
      className="data-disabled:text-muted-foreground data-disabled:cursor-not-allowed data-highlighted:bg-accent data-highlighted:text-accent-foreground grid min-h-8 cursor-default grid-cols-[0.875rem_minmax(0,1fr)] items-center gap-x-2 gap-y-0.5 px-2 py-1.5 text-[13px]/5 outline-none select-none sm:grid-cols-[0.875rem_minmax(0,1fr)_auto] sm:gap-y-2"
    >
      <Combobox.ItemIndicator className="flex items-center">
        <Check className="size-3.5" aria-hidden="true" />
      </Combobox.ItemIndicator>
      <span className="col-start-2 truncate">{option.label}</span>
      <span className={cn("text-muted-foreground col-start-3 max-w-48 truncate text-xs/4 max-sm:col-start-2 max-sm:max-w-none", !option.note && "font-mono")}>{option.note ?? option.model}</span>
    </Combobox.Item>
  );
}

function ModelRow({ model, typed }: { model: Model; typed: boolean }) {
  // A null cost is either an OpenRouter pass-through model (which has pricingNote) or the account's own alias.
  const price = model.pricingNote ?? (model.cost ? formatPricePerMillion(model.cost) : "Your key");
  const prefix = model.modelId && model.id.endsWith(model.modelId) ? model.id.slice(0, model.id.length - model.modelId.length) : "";
  return (
    <Combobox.Item
      value={model}
      disabled={!model.available}
      className="data-highlighted:bg-accent data-highlighted:text-accent-foreground grid min-h-8 cursor-default grid-cols-[0.875rem_minmax(0,1fr)] items-center gap-x-2 gap-y-0.5 px-2 py-1.5 text-[13px]/5 outline-none select-none sm:grid-cols-[0.875rem_minmax(0,1fr)_auto] sm:gap-y-2 data-disabled:cursor-not-allowed"
    >
      <Combobox.ItemIndicator className="flex items-center">
        <Check className="size-3.5" aria-hidden="true" />
      </Combobox.ItemIndicator>
      <span className={cn("col-start-2 truncate font-mono", !model.available && "text-muted-foreground")}>
        {prefix && <span className="text-muted-foreground">{prefix}</span>}
        {model.modelId || model.id}
      </span>
      <span className="text-muted-foreground col-start-3 text-xs/4 whitespace-nowrap max-sm:col-start-2">
        {typed ? "Use this id" : model.available ? price : unavailableLabel(model)}
      </span>
    </Combobox.Item>
  );
}

/** Why a model can't be picked, in a few words. */
function unavailableLabel(model: Model) {
  switch (model.unavailableReason) {
    case "retired":
      return "Retired";
    case "model_retired":
      return model.replacement ? `Retired · use ${model.replacement}` : "Retired";
    case undefined:
    case "no_tenant_key":
    case "scope_excludes_platform":
      return "Needs your key";
    default:
      return "Unavailable";
  }
}
