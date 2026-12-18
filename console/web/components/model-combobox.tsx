import { useModelCatalog } from "@/lib/client/models";
import { useMemo, useState, type ReactNode } from "react";
import { Combobox } from "@base-ui/react/combobox";
import { Check, ChevronsUpDown, Search, X } from "lucide-react";
import { isStarterModel, onStarterCredit, starterModelOf } from "@/components/billing-banner";
import { useApi, type Billing, type Model, type ProviderEntry } from "@/lib/api";
import { useBillingContext, useLocalCreditNotice } from "@/lib/billing-context";
import { followsDefault } from "@/lib/default-model";
import { formatPricePerMillion } from "@/lib/format";
import { Link } from "@/lib/router";
import { keyProviders, providerName } from "@/lib/providers";
import { cn, PIXEL_STYLE } from "@/lib/utils";

/** Both creation sheets offer the same way back to the account default. */
export function StarterModelNote({ billing, canAddCredit, after }: {
  billing?: Billing; canAddCredit: boolean; after: "creating" | "saving";
}) {
  return (
    <p className="text-muted-foreground text-xs/4">
      Won't run on starter credit — {canAddCredit ? "add credit or a model key" : "ask an admin to add credit or add a model key"} after {after},
      or use Account default (<span className="font-mono whitespace-nowrap">{starterModelOf(billing)}</span>).
    </p>
  );
}

interface ModelGroup {
  value: string;
  items: Model[];
}

/** An id typed or pasted by hand ("openrouter/meta/muse-ember"): the API takes any `provider/model` it can route. */
function typedModel(id: string): Model {
  const [provider, ...rest] = id.split("/");
  return { id, provider, modelId: rest.join("/"), input: [], cost: { input: 0, output: 0 }, available: true };
}

const TYPED = "__typed__";
const DEFAULT = "__default__";
const FOOTER_LINK = "text-foreground underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

/** A null price without an OpenRouter pricing note is an alias on the account's own key. */
export const isOwnModel = (model: Model, own: ReadonlySet<string>) =>
  (model.cost === null && !model.pricingNote) || keyProviders(model.provider).some(provider => own.has(provider));

type StarterStatus = "Starter credit" | "Your key" | "Paid credit or key";
const statusClass = (status: StarterStatus) => status === "Paid credit or key" ? "text-muted-foreground" : "text-foreground font-medium";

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
 * It loads the model catalog itself; pass `models` when the page already has them.
 */
export function ModelCombobox({
  value, onChange, models: given, defaultOption, id, placeholder = "Default model", clearable = true, disabled, className,
  billing, canAddCredit, ownProviders, keyScoped, uncoveredNote, ...aria
}: {
  value: string;
  onChange: (value: string) => void;
  models?: Model[];
  billing?: Billing;
  canAddCredit?: boolean;
  ownProviders?: ReadonlySet<string>;
  keyScoped?: boolean;
  uncoveredNote?: ReactNode;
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
  const context = useBillingContext();
  const effectiveBilling = billing ?? context.billing;
  const allowAddCredit = canAddCredit ?? context.canAddCredit;
  const starterOnly = !!effectiveBilling && onStarterCredit(effectiveBilling) && !keyScoped;
  const starterModel = starterModelOf(effectiveBilling);
  const providers = useApi<{ providers: ProviderEntry[] }>(starterOnly && !ownProviders ? "/v2/providers" : undefined);
  const own = useMemo(() => ownProviders ?? new Set(providers.data?.providers?.map(entry => entry.provider.toLowerCase())), [ownProviders, providers.data]);
  const loaded = useModelCatalog({}, !given);
  // Keep the name selected by the user, including aliases that can change targets.
  const catalog = given ?? loaded.data;
  const models = useMemo(() => catalog?.flatMap(model => [
    model,
    ...(model.aliases ?? []).map(id => ({ ...model, id, modelId: id })),
  ]), [catalog]);
  const [query, setQuery] = useState("");

  const groups = useMemo<ModelGroup[]>(() => {
    function rank(model: Model) {
      if (!model.available) return 3;
      if (starterOnly && isOwnModel(model, own)) return 1;
      if (starterOnly && isStarterModel(model.id, effectiveBilling)) return 0;
      return 2;
    }
    const groupRank = (group: ModelGroup) => rank(group.items[0]);
    const byProvider = new Map<string, Model[]>();
    for (const model of models ?? []) {
      const name = providerName(model.provider);
      byProvider.set(name, [...(byProvider.get(name) ?? []), model]);
    }
    return [...byProvider.entries()]
      .map(([name, items]) => ({
        value: name,
        items: items.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id)),
      }))
      // Providers the account can use come first.
      .sort((a, b) => groupRank(a) - groupRank(b) || a.value.localeCompare(b.value));
  }, [models, starterOnly, effectiveBilling, own]);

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
  const defaultModel = defaultOption?.model;
  const defaultStatus = starterOnly && defaultModel && !defaultOption?.note
    ? isStarterModel(defaultModel, effectiveBilling) ? "Starter credit"
      : isOwnModel(byId.get(defaultModel) ?? typedModel(defaultModel), own) ? "Your key" : "Paid credit or key"
    : undefined;
  const uncovered = starterOnly && !providers.loading && selected && !isDefault && !followsDefault(value)
    && !isStarterModel(value, effectiveBilling) && !isOwnModel(selected, own);
  useLocalCreditNotice(!!uncovered && !!uncoveredNote);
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
      {uncovered && uncoveredNote}
      <Combobox.Portal>
        <Combobox.Positioner className="z-50 outline-none" sideOffset={4} align="start" collisionPadding={8}>
          <Combobox.Popup
            data-slot="combobox-content"
            aria-label="Models"
            className="bg-popover text-popover-foreground data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=top]:slide-in-from-bottom-2 flex max-h-(--available-height) w-(--anchor-width) max-w-(--available-width) min-w-80 origin-(--transform-origin) flex-col border shadow-md outline-none duration-100 dark:border-strong/40"
          >
            <div className="flex shrink-0 items-center gap-2 border-b px-2.5">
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
                    {() => <DefaultRow key={DEFAULT} option={defaultOption} status={defaultStatus} />}
                  </Combobox.Collection>
                </Combobox.Group>
              ) : (
                <Combobox.Group key={group.value} items={group.items} className="pb-1 last:pb-0">
                  <Combobox.GroupLabel
                    className="text-muted-foreground px-2 pt-2 pb-1 text-[10px] leading-none tracking-[0.18em] uppercase select-none"
                    style={PIXEL_STYLE}
                  >
                    {group.value === TYPED ? "Your id" : group.value}
                  </Combobox.GroupLabel>
                  <Combobox.Collection>
                    {(model: Model) => {
                      const typed = group.value === TYPED;
                      const status = starterOnly && !typed && model.available
                        ? isOwnModel(model, own) ? "Your key" : isStarterModel(model.id, effectiveBilling) ? "Starter credit" : "Paid credit or key"
                        : undefined;
                      return <ModelRow key={model.id} model={model} typed={typed} status={status} />;
                    }}
                  </Combobox.Collection>
                </Combobox.Group>
              )}
            </Combobox.List>
            {starterOnly && (
              <div className="text-muted-foreground shrink-0 border-t px-3 py-2 text-xs/4">
                Starter credit covers <span className="text-foreground font-mono wrap-anywhere">{starterModel}</span>.{" "}
                {allowAddCredit
                  ? <><Link to="settings/billing?add=credit" className={FOOTER_LINK}>Add credit</Link> or <Link to="models" className={FOOTER_LINK}>add a model key</Link> for others.</>
                  : <>Ask an admin to add credit, or <Link to="models" className={FOOTER_LINK}>add a model key</Link> for others.</>}
              </div>
            )}
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  );
}

/** "Account default" and, in mono on the right, the model it runs on today. */
function DefaultRow({ option, status }: { option: DefaultOption; status?: StarterStatus }) {
  return (
    <Combobox.Item
      value={DEFAULT_ITEM}
      disabled={option.disabled}
      className={cn(
        "data-disabled:text-muted-foreground data-disabled:cursor-not-allowed data-highlighted:bg-accent data-highlighted:text-accent-foreground grid min-h-8 cursor-default items-center gap-x-2 gap-y-0.5 px-2 py-1.5 text-[13px]/5 outline-none select-none",
        status ? "grid-cols-[0.875rem_auto_minmax(0,1fr)]" : "grid-cols-[0.875rem_minmax(0,1fr)] sm:grid-cols-[0.875rem_minmax(0,1fr)_auto]",
      )}
    >
      <Combobox.ItemIndicator className="flex items-center">
        <Check className="size-3.5" aria-hidden="true" />
      </Combobox.ItemIndicator>
      <span className="col-start-2 truncate">{option.label}</span>
      <span className={cn(
        "text-muted-foreground col-start-3 truncate text-xs/4",
        status ? "text-right" : "max-w-48 max-sm:col-start-2 max-sm:max-w-none",
        !option.note && "font-mono",
      )}>
        {option.note ?? option.model}
      </span>
      {status && <span className={cn("col-start-2 col-span-2 text-xs/4", statusClass(status))}>{status}</span>}
    </Combobox.Item>
  );
}

function ModelRow({ model, typed, status }: { model: Model; typed: boolean; status?: StarterStatus }) {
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
      <span className={cn("col-start-2 truncate font-mono", !model.available || status === "Paid credit or key" ? "text-muted-foreground" : status && "text-foreground")}>
        {status ? model.id : <>{prefix && <span className="text-muted-foreground">{prefix}</span>}{model.modelId || model.id}</>}
      </span>
      <span className="text-muted-foreground col-start-3 text-xs/4 whitespace-nowrap max-sm:col-start-2">
        {status ? <span className={statusClass(status)}>{status}</span> : typed ? "Use this id" : model.available ? price : unavailableLabel(model)}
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
