import { useModelCatalog } from "@/lib/client/models";
import { RunLimitFields } from "@/components/run-limits";
import { parseLimits, type LimitDraft } from "@/lib/run-limits";
import { WebProviderPicker } from "@/components/web-providers";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Check, ChevronDown, ChevronsUpDown, KeyRound, Loader2, Plus, Search, Trash2 } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { balanceNoticeShows, isStarterModel, onStarterCredit, starterCredit, starterModelOf } from "@/components/billing-banner";
import { isOwnModel } from "@/components/model-combobox";
import { Advanced } from "@/components/advanced";
import { CopyButton, ErrorAlert, PageHeader } from "@/components/common";
import { InfoTip } from "@/components/info-tip";
import { RelativeTime } from "@/components/relative-time";
import { RowMenu } from "@/components/row-menu";
import { SettingsEmpty, SettingsSection, SettingsSections } from "@/components/settings-section";
import { Tag } from "@/components/status";
import { UsedByAgentsCell, type AgentModelUse } from "@/components/used-by";
import { api, useApi, type Billing, type Model, type ProviderEntry } from "@/lib/api";
import { useBillingContext } from "@/lib/billing-context";
import { useAgents } from "@/lib/client/agents";
import { followsDefault, useAccountDefault } from "@/lib/default-model";
import { revealFirstInvalid } from "@/lib/focus";
import { formatPricePerMillion, formatTokens, formatUsd } from "@/lib/format";
import { usePreview } from "@/lib/preview";
import { Link, useSearch } from "@/lib/router";
import { canonicalKeyProvider, configurable, PROVIDERS, providerName, secretLabel } from "@/lib/providers";
import { cn } from "@/lib/utils";
import { DefaultModelSection } from "./default-model";

const API_STYLES = [
  ["openai-chat", "OpenAI Chat Completions"],
  ["openai-responses", "OpenAI Responses"],
  ["openai-codex", "OpenAI Codex"],
  ["anthropic", "Anthropic Messages"],
  ["gemini", "Gemini"],
] as const;

/** The list shows this many models until it's filtered or you ask for all. */
const FIRST_PAGE = 100;


const providerPath = (provider: string, keySet: string) => keySet
  ? `/v2/key-scopes/${encodeURIComponent(keySet)}/providers/${encodeURIComponent(provider)}`
  : `/v2/providers/${encodeURIComponent(provider)}`;

type Access =
  | { kind: "included" | "starter" | "paid-credit" | "own" | "needs-key" }
  | { kind: "retired" | "unavailable"; why: string };

/** Why a model can't run, in plain words, for the tooltip on "Unavailable". */
const UNAVAILABLE_WHY: Partial<Record<NonNullable<Model["unavailableReason"]>, string>> = {
  platform_key_missing: "It isn't offered on included keys right now.",
  unpriced: "It has no price yet, so it can't run on credit.",
  not_offered_by_provider: "The provider no longer offers it.",
  batch_only: "It only takes batch jobs, which agents don't use.",
  context_unknown: "Your provider key needs to declare its context window first.",
};

/** Included (your credit), your key, or why not. Matches the model picker's words. */
function accessOf(model: Model, own: Set<string>, preview: boolean, starter?: Billing): Access {
  if (model.available) {
    if (isOwnModel(model, own)) return { kind: "own" };
    if (starter && isStarterModel(model.id, starter)) return { kind: "starter" };
    return { kind: starter ? "paid-credit" : "included" };
  }
  switch (model.unavailableReason) {
    case undefined:
    case "no_tenant_key":
    case "scope_excludes_platform":
      return { kind: "needs-key" };
    case "retired":
      return { kind: "retired", why: "Kept so past usage still bills. Agents can't use it." };
    case "model_retired":
      return {
        kind: "retired",
        why: `Its provider retired it${model.retiredOn ? ` on ${model.retiredOn}` : ""}, so ${preview ? "runs" : "agents"} on it fail.${model.replacement ? ` Use ${model.replacement}.` : ""} Past usage keeps its price.`,
      };
    default:
      return { kind: "unavailable", why: UNAVAILABLE_WHY[model.unavailableReason] ?? "Agents can't use it right now." };
  }
}

/** "$3 / $15" per million tokens in and out; "Free" at zero; nothing when your provider bills it. */
function price(cost: NonNullable<Model["cost"]>) {
  if (cost.input === 0 && cost.output === 0) return "Free";
  return formatPricePerMillion(cost).replace(/ per 1M$/, "");
}

function AccessCell({ access, showStarterUi, onAddKey }: { access: Access; showStarterUi: boolean; onAddKey?: () => void }) {
  switch (access.kind) {
    case "included":
      return <span className="text-muted-foreground">Included</span>;
    case "starter":
      return <span className="text-foreground font-medium">Starter credit</span>;
    case "own":
      return <span className={showStarterUi ? "text-foreground font-medium" : "text-muted-foreground"}>Your key</span>;
    case "paid-credit":
    case "needs-key":
      return (
        <span className="text-muted-foreground">
          {access.kind === "paid-credit" ? "Paid credit or key" : "Needs your key"}
          {onAddKey && <> ·{" "}
            <button
              type="button"
              onClick={onAddKey}
              className="text-foreground decoration-foreground/30 hover:decoration-foreground focus-visible:ring-ring cursor-pointer font-medium underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              Add key
            </button>
          </>}
        </span>
      );
    default:
      return (
        <Tooltip>
          <TooltipTrigger delay={200} render={<span />} className="text-muted-foreground cursor-default underline decoration-dotted underline-offset-4">
            {access.kind === "retired" ? "Retired" : "Unavailable"}
          </TooltipTrigger>
          <TooltipContent side="top">{access.why}</TooltipContent>
        </Tooltip>
      );
  }
}

/**
 * A searchable list of providers in a popover: type to filter, arrows to move, Enter to choose. A provider with two
 * kinds of key says which each is ("OpenAI · API key", "ChatGPT plan · access token").
 */
function ProviderPicker({ id, value, onChange, configured, invalid }: {
  id: string;
  value: string;
  onChange: (provider: string) => void;
  configured: Set<string>;
  /** Its error's id, when a submit found no provider chosen. */
  invalid?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const search = query.trim().toLowerCase();
  const matches = PROVIDERS.filter(provider =>
    !search || `${provider.name} ${provider.hint ?? ""} ${provider.id}`.toLowerCase().includes(search));
  const chosen = PROVIDERS.find(provider => provider.id === value);
  const optionId = (provider: string) => `${listId}-${provider}`;

  useEffect(() => {
    const current = matches[active];
    if (open && current) document.getElementById(optionId(current.id))?.scrollIntoView({ block: "nearest" });
  }, [active, open, query]);

  function choose(provider: string) {
    onChange(provider);
    setOpen(false);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!matches.length) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive(index => (index + step + matches.length) % matches.length);
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      setActive(event.key === "Home" ? 0 : Math.max(0, matches.length - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (matches[active]) choose(matches[active].id);
    }
  }

  return (
    <Popover
      open={open}
      onOpenChange={next => {
        setOpen(next);
        if (next) {
          setQuery("");
          setActive(Math.max(0, PROVIDERS.findIndex(provider => provider.id === value)));
        }
      }}
    >
      <PopoverTrigger
        id={id}
        render={<button type="button" />}
        aria-invalid={invalid ? true : undefined}
        aria-describedby={invalid}
        className="border-input bg-input/20 hover:bg-input/40 data-popup-open:border-ring aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 dark:bg-input/30 dark:hover:bg-input/50 flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 border px-2.5 text-left text-[13px]/5 outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring transition-[background-color,border-color,box-shadow]"
      >
        {value ? (
          <span className="min-w-0 flex-1 truncate">
            {providerName(value)}
            {chosen?.hint && <span className="text-muted-foreground"> · {chosen.hint}</span>}
          </span>
        ) : <span className="text-muted-foreground min-w-0 flex-1 truncate">Choose a provider</span>}
        <ChevronsUpDown className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={4} initialFocus={input} className="w-(--anchor-width) min-w-64 p-0">
        <div className="flex items-center gap-2 border-b px-2.5">
          <Search className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
          <input
            ref={input}
            role="combobox"
            aria-label="Search providers"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={matches[active] ? optionId(matches[active].id) : undefined}
            placeholder="Search providers"
            value={query}
            onChange={event => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            className="placeholder:text-placeholder h-9 w-full min-w-0 bg-transparent text-base/5 outline-none md:text-[13px]/5"
          />
        </div>
        <div role="listbox" id={listId} aria-label="Providers" className="max-h-[min(16rem,calc(var(--available-height)-3rem))] scroll-py-1 overflow-y-auto overscroll-contain p-1">
          {matches.length === 0 && <p className="text-muted-foreground px-3 py-6 text-center text-[13px]/5">No provider matches that.</p>}
          {matches.map((provider, index) => (
            <div
              key={provider.id}
              id={optionId(provider.id)}
              role="option"
              aria-selected={provider.id === value}
              data-highlighted={index === active ? "" : undefined}
              onMouseMove={() => setActive(index)}
              onClick={() => choose(provider.id)}
              className="data-highlighted:bg-accent data-highlighted:text-accent-foreground grid min-h-8 cursor-default grid-cols-[0.875rem_minmax(0,1fr)_auto] items-center gap-2 px-2 py-1.5 text-[13px]/5 select-none"
            >
              {provider.id === value ? <Check className="size-3.5" aria-hidden="true" /> : <span />}
              <span className="truncate">
                {provider.name}
                {provider.hint && <span className="text-muted-foreground"> · {provider.hint}</span>}
              </span>
              <span className="text-muted-foreground text-xs/4">{configured.has(provider.id) ? "Added" : ""}</span>
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface KeyDialogTarget {
  /** Preselected provider ("Add key" from a model row). */
  provider?: string;
  /** The key being replaced. */
  replacing?: ProviderEntry;
}

function KeyDialog({ target, keySet, configured, onClose, onSaved }: {
  target: KeyDialogTarget;
  keySet: string;
  configured: Set<string>;
  onClose: () => void;
  onSaved: (keySet: string) => void;
}) {
  const preview = usePreview();
  const replacing = target.replacing;
  const [provider, setProvider] = useState(replacing?.provider ?? target.provider ?? "");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(replacing?.baseUrl ?? "");
  const [apiStyle, setApiStyle] = useState<string>(replacing?.apiStyle ?? "default");
  const [set, setSet] = useState(keySet);
  const [advanced, setAdvanced] = useState(Boolean(replacing?.baseUrl || replacing?.apiStyle || keySet));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // Checked on Save, like every other form: each missing field says so beside it, and the first takes focus.
  const [checked, setChecked] = useState(false);
  const scraper = provider === "context" || provider === "firecrawl";
  const custom = provider === "custom";
  const name = provider ? providerName(provider) : "";
  const secret = provider ? secretLabel(provider) : "Provider API key";
  const fieldId = useId();
  const providerError = checked && !provider ? "Choose a provider." : undefined;
  const keyError = checked && !apiKey.trim()
    ? PROVIDERS.find(entry => entry.id === provider)?.secret ? `Paste your ${secret}.` : "Paste the API key."
    : undefined;
  const urlError = checked && custom && !baseUrl.trim() ? "Add your endpoint's base URL." : undefined;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setChecked(true);
    if (!provider || !apiKey.trim() || (custom && !baseUrl.trim())) {
      revealFirstInvalid(event.currentTarget);
      return;
    }
    setBusy(true);
    setError(undefined);
    const targetSet = set.trim();
    try {
      await api(providerPath(provider, targetSet), {
        method: "PUT",
        body: {
          apiKey: apiKey.trim(),
          ...(!scraper && baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
          // "Provider's default" clears a style the replaced key had; a new key just leaves it out.
          ...(scraper ? {} : apiStyle !== "default" ? { apiStyle } : replacing?.apiStyle ? { apiStyle: null } : {}),
        },
      });
      onSaved(targetSet);
      onClose();
    } catch (caught) {
      setError((caught as Error).message);
      setBusy(false);
    }
  }

  const baseUrlField = (
    <div className="grid gap-2">
      <Label htmlFor={`${fieldId}-url`} optional={!custom}>Base URL</Label>
      <Input
        id={`${fieldId}-url`}
        className="font-mono placeholder:font-sans"
        autoComplete="off"
        placeholder={custom ? "https://models.example.com/v1" : "The provider's own address"}
        value={baseUrl}
        aria-invalid={urlError ? true : undefined}
        aria-describedby={urlError ? `${fieldId}-url-error` : undefined}
        onChange={event => setBaseUrl(event.target.value)}
      />
      {urlError
        ? <p id={`${fieldId}-url-error`} role="alert" className="text-destructive text-xs/4">{urlError}</p>
        : (
          <p className="text-muted-foreground text-xs/4">
            {custom ? "Your OpenAI-compatible endpoint." : "Set it to send calls through a proxy or gateway."}
          </p>
        )}
    </div>
  );

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent mobile="sheet">
        <form onSubmit={save} noValidate className="grid gap-5">
          <DialogHeader>
            <DialogTitle>{replacing ? `Replace ${name} key` : name ? `Add ${name} key` : "Add provider key"}</DialogTitle>
            <DialogDescription>Stored encrypted. You won't see it again; you can replace or remove it.</DialogDescription>
          </DialogHeader>
          <ErrorAlert error={error} title="The key wasn't saved" className="mb-0" />
          {!replacing && (
            <div className="grid gap-2">
              <Label htmlFor={`${fieldId}-provider`}>Provider</Label>
              <ProviderPicker
                id={`${fieldId}-provider`}
                value={provider}
                onChange={setProvider}
                configured={configured}
                invalid={providerError ? `${fieldId}-provider-error` : undefined}
              />
              {providerError
                ? <p id={`${fieldId}-provider-error`} role="alert" className="text-destructive text-xs/4">{providerError}</p>
                : configured.has(provider) && (
                  <p className="text-muted-foreground text-xs/4">You already have a key for {name}. Saving replaces it.</p>
                )}
            </div>
          )}
          <div className="grid gap-2">
            <Label htmlFor={`${fieldId}-key`}>{secret}</Label>
            <Input
              id={`${fieldId}-key`}
              type="password"
              autoComplete="off"
              autoFocus={!!replacing || !!target.provider}
              className="font-mono placeholder:font-sans"
              value={apiKey}
              aria-invalid={keyError ? true : undefined}
              aria-describedby={keyError ? `${fieldId}-key-error` : undefined}
              onChange={event => setApiKey(event.target.value)}
            />
            {keyError && <p id={`${fieldId}-key-error`} role="alert" className="text-destructive text-xs/4">{keyError}</p>}
          </div>
          {custom && baseUrlField}
          <Advanced
            contents={scraper ? "model key set" : custom ? "API style, model key set" : "base URL, API style, model key set"}
            open={advanced}
            onOpenChange={setAdvanced}
          >
            {!scraper && <>
              {!custom && baseUrlField}
              <div className="grid gap-2">
                <div className="flex items-center gap-1">
                  <Label htmlFor={`${fieldId}-style`}>API style</Label>
                  <InfoTip label="About API style">
                    The request format your endpoint expects. Leave it on the provider's default unless your base URL speaks another.
                  </InfoTip>
                </div>
                <Select value={apiStyle} onValueChange={setApiStyle}>
                  <SelectTrigger id={`${fieldId}-style`} className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="default">Provider's default</SelectItem>
                    {API_STYLES.map(([style, label]) => <SelectItem key={style} value={style}>{label}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            </>}
            <div className="grid gap-2">
              <div className="flex items-center gap-1">
                <Label htmlFor={`${fieldId}-set`} optional>Model key set</Label>
                <InfoTip label="About model key sets" docs="models-and-keys">
                  <p>A model key set holds separate provider keys for one group of {preview ? "sessions" : "agents"}, such as one customer's.</p>
                  <p>{preview ? "Sessions" : "Agents"} that use the set (<code>keyScope</code> in the API) call providers with its keys only, never the included ones.</p>
                </InfoTip>
              </div>
              <Input
                id={`${fieldId}-set`}
                className="font-mono placeholder:font-sans"
                autoComplete="off"
                placeholder={preview ? "Leave empty for every session" : "Leave empty for every agent"}
                disabled={!!replacing}
                value={set}
                onChange={event => setSet(event.target.value)}
              />
            </div>
          </Advanced>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy}>
              {busy && <Loader2 className="animate-spin" />}Save key
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Open the keys of one model key set. There's no list of sets, so you name it. */
function KeySetDialog({ onOpen, onClose }: { onOpen: (keySet: string) => void; onClose: () => void }) {
  const preview = usePreview();
  const [value, setValue] = useState("");
  const [checked, setChecked] = useState(false);
  const id = useId();
  const missing = checked && !value.trim();
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent mobile="sheet">
        <form
          noValidate
          className="grid gap-5"
          onSubmit={event => {
            event.preventDefault();
            setChecked(true);
            if (!value.trim()) {
              revealFirstInvalid(event.currentTarget);
              return;
            }
            onOpen(value.trim());
            onClose();
          }}
        >
          <DialogHeader>
            <DialogTitle>Open a model key set</DialogTitle>
            <DialogDescription>
              A model key set holds separate provider keys for one group of {preview ? "sessions" : "agents"}, such as one customer's. See its keys and the models its {preview ? "sessions" : "agents"} can use.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor={id}>Model key set</Label>
            <Input
              id={id}
              autoFocus
              className="font-mono placeholder:font-sans"
              placeholder="org_42"
              autoComplete="off"
              value={value}
              aria-invalid={missing ? true : undefined}
              aria-describedby={missing ? `${id}-error` : undefined}
              onChange={event => setValue(event.target.value)}
            />
            {missing && <p id={`${id}-error`} role="alert" className="text-destructive text-xs/4">Name the model key set to open.</p>}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit">Open</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function OwnKeys({ providers, keySet, showStarterUi, onAdd, onReplace, onRemove, onKeySet }: {
  showStarterUi: boolean;
  providers?: ProviderEntry[];
  keySet: string;
  onAdd: () => void;
  onReplace: (entry: ProviderEntry) => void;
  onRemove: (entry: ProviderEntry) => void;
  onKeySet: (keySet: string) => void;
}) {
  const preview = usePreview();
  const [opening, setOpening] = useState(false);
  return (
    <SettingsSection
      title={
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          Your own model keys
          {keySet && <Tag className="font-normal">model key set: {keySet}</Tag>}
        </span>
      }
      description={keySet
        ? `${preview ? "Sessions" : "Agents"} in model key set ${keySet} call providers with these keys only.`
        : "Use your own provider account: calls bill to it instead of your credit, and models that need your key become available."}
      actions={<>
        <Button variant="outline" onClick={onAdd}><Plus data-icon="inline-start" />Add provider key</Button>
        <RowMenu
          size="icon"
          label="More for your own model keys"
          items={[keySet
            ? { label: preview ? "Back to keys for every session" : "Back to keys for every agent", description: `Leave model key set ${keySet}.`, onSelect: () => onKeySet("") }
            : { label: "Open a model key set", description: preview ? "Keys kept for one group of sessions." : "Keys kept for one group of agents.", onSelect: () => setOpening(true) }]}
        />
      </>}
    >
      {!providers ? (
        <Skeleton className="h-11 w-full" />
      ) : providers.length === 0 ? (
        <SettingsEmpty>{keySet ? `No keys in model key set ${keySet} yet.` : showStarterUi ? "No keys yet." : "No keys yet. Included models bill your credit."}</SettingsEmpty>
      ) : (
        <TableFrame>
          <Table>
            <TableHeader className="hidden sm:table-header-group">
              <TableRow className="hover:bg-transparent">
                <TableHead>Provider</TableHead>
                <TableHead numeric className="w-40">Updated</TableHead>
                <TableHead className="w-12"><span className="sr-only">Actions</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {providers.map(entry => (
                <TableRow key={entry.provider} lines={entry.baseUrl ? 2 : 1} className="max-sm:h-auto">
                  <TableCell className="max-w-0 max-sm:py-2.5 max-sm:whitespace-normal">
                    <TableName>{providerName(entry.provider)}</TableName>
                    {entry.baseUrl && (
                      <TableMeta className="max-sm:break-all max-sm:whitespace-normal">
                        Through <span className="font-mono text-xs">{entry.baseUrl}</span>
                      </TableMeta>
                    )}
                    <TableMeta className="sm:hidden">Updated <RelativeTime value={entry.updatedAt} /></TableMeta>
                  </TableCell>
                  <TableCell numeric className="text-muted-foreground hidden sm:table-cell"><RelativeTime value={entry.updatedAt} /></TableCell>
                  <TableCell className="w-12 text-right max-sm:pt-2.5 max-sm:align-top">
                    <RowMenu
                      label={`Actions for your ${providerName(entry.provider)} key`}
                      items={[
                        { label: "Replace key", icon: <KeyRound />, onSelect: () => onReplace(entry) },
                        { label: "Remove key", icon: <Trash2 />, destructive: true, onSelect: () => onRemove(entry) },
                      ]}
                    />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableFrame>
      )}
      {opening && <KeySetDialog onOpen={onKeySet} onClose={() => setOpening(false)} />}
    </SettingsSection>
  );
}

/** "$3 / $15", an OpenRouter pass-through link, or a muted dash when your provider bills it. */
function PriceCell({ model }: { model: Model }) {
  if (model.pricingNote) {
    return (
      <a href={model.pricingUrl ?? "https://openrouter.ai/models"} target="_blank" rel="noopener noreferrer" className="text-muted-foreground hover:text-foreground focus-visible:ring-ring font-sans text-xs underline underline-offset-4 whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background">
        {model.pricingNote}
      </a>
    );
  }
  if (model.cost) return <>{price(model.cost)}</>;
  return (
    <Tooltip>
      <TooltipTrigger delay={200} render={<span />} className="cursor-default font-sans">
        <EmptyCell label="Billed by your provider" />
      </TooltipTrigger>
      <TooltipContent side="top"><span className="font-sans">Your provider bills it; camelRun doesn't.</span></TooltipContent>
    </Tooltip>
  );
}

interface ModelListProps {
  starter?: Billing;
  models?: Model[];
  savedDefault?: string;
  own: Set<string>;
  keySet: string;
  onAddKey: (provider: string) => void;
}

// Mount only in preview so the current console never requests definitions for this table.
function PreviewModelList(props: ModelListProps) {
  const agents = useAgents();
  const initialDefault = useAccountDefault();
  const accountDefault = props.savedDefault ?? initialDefault;
  const byModel = useMemo(() => {
    if (!agents.data) return;
    const index = new Map<string, AgentModelUse[]>();
    for (const { slug, config } of agents.data) {
      const agent = { slug, followsDefault: followsDefault(config.model) };
      const id = agent.followsDefault ? accountDefault : config.model?.trim();
      if (!id) return; // Still waiting for the account default.
      const users = index.get(id);
      if (users) users.push(agent);
      else index.set(id, [agent]);
    }
    return index;
  }, [agents.data, accountDefault]);

  function agentsFor(model: Model) {
    if (!byModel) return;
    const bySlug = new Map<string, AgentModelUse>();
    for (const id of [model.id, ...(model.aliases ?? [])]) {
      for (const agent of byModel.get(id) ?? []) {
        if (!agent.followsDefault || !bySlug.has(agent.slug)) bySlug.set(agent.slug, agent);
      }
    }
    return [...bySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug));
  }

  return <ModelList {...props} accountDefault={accountDefault} agentsFor={agents.error && !agents.data ? undefined : agentsFor} />;
}

function ModelList({ models, own, keySet, onAddKey, accountDefault, agentsFor, starter }: ModelListProps & {
  accountDefault?: string;
  agentsFor?: (model: Model) => AgentModelUse[] | undefined;
}) {
  const preview = usePreview();
  const [provider, setProvider] = useState("all");
  const [query, setQuery] = useState("");
  const showStarterUi = !!starter;
  const [filter, setFilter] = useState<"ready" | "available" | "all">("available");
  const show = !showStarterUi && filter === "ready" ? "available" : filter;
  const [everything, setEverything] = useState(false);

  const providers = useMemo(
    () => [...new Set((models ?? []).map(model => model.provider))].sort((a, b) => providerName(a).localeCompare(providerName(b))),
    [models],
  );
  const search = query.trim().toLowerCase();
  const shown = useMemo(
    () => (models ?? [])
      .filter(model =>
        (provider === "all" || model.provider === provider) &&
        (show === "all" || model.available) &&
        (!search || `${model.id} ${model.aliases?.join(" ") ?? ""} ${providerName(model.provider)}`.toLowerCase().includes(search)))
      .map(model => {
        const access = accessOf(model, own, preview, starter);
        const rank = !starter ? Number(!model.available)
          : access.kind === "starter" ? 0 : access.kind === "own" ? 1 : access.kind === "paid-credit" ? 2 : 3;
        return { model, access, rank };
      })
      .filter(({ rank }) => show !== "ready" || rank < 2)
      // Keep the catalog's order within each access group.
      .sort((a, b) => a.rank - b.rank),
    [models, provider, show, search, own, preview, starter],
  );
  const filtered = provider !== "all" || search !== "";
  const visible = filtered || everything ? shown : shown.slice(0, FIRST_PAGE);
  const hidden = shown.length - visible.length;

  return (
    <SettingsSection
      title="Prices and access"
      description={showStarterUi
        ? "Prices per million tokens, input / output. Paid credit covers offered models, or add a provider key to have your provider bill you instead."
        : `${keySet ? `As ${preview ? "sessions" : "agents"} in model key set ${keySet} see them. ` : ""}Included models bill your credit at these prices per million tokens, input / output. On your own key, your provider bills you instead.`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:w-64">
          <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2" aria-hidden="true" />
          <Input aria-label="Search models" placeholder="Search models" className="pl-8" value={query} onChange={event => setQuery(event.target.value)} />
        </div>
        <Select value={provider} onValueChange={setProvider}>
          <SelectTrigger aria-label="Provider" className="w-44"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All providers</SelectItem>
            {providers.map(id => <SelectItem key={id} value={id}>{providerName(id)}</SelectItem>)}
          </SelectContent>
        </Select>
        <ToggleGroup value={[show]} onValueChange={value => setFilter(value[0] as typeof filter)} aria-label="Which models" className="sm:ml-auto">
          {showStarterUi && <ToggleGroupItem value="ready">Ready now</ToggleGroupItem>}
          <ToggleGroupItem value="available">{showStarterUi ? "With credit" : "Available"}</ToggleGroupItem>
          <ToggleGroupItem value="all">All</ToggleGroupItem>
        </ToggleGroup>
      </div>
      {!models ? (
        <Skeleton className="h-72 w-full" />
      ) : (
        <TableFrame>
          <Table>
            <TableHeader className="hidden sm:table-header-group">
              <TableRow className="hover:bg-transparent">
                <TableHead>Model</TableHead>
                {agentsFor && (
                  <TableHead className="hidden w-60 md:table-cell">
                    <span className="inline-flex items-center gap-1">
                      Used by
                      <InfoTip label="About used by">
                        <p>The agents set to this model. Agents that don't name a model use the account default, so they're listed on its row.</p>
                        <p>Sessions set to a different model than their agent aren't listed.</p>
                      </InfoTip>
                    </span>
                  </TableHead>
                )}
                <TableHead numeric className="hidden w-24 lg:table-cell">Max output</TableHead>
                <TableHead numeric className="w-36">Per 1M tokens</TableHead>
                <TableHead className={showStarterUi ? "w-52" : "w-44"}>
                  <span className="inline-flex items-center gap-1">
                    Access
                    <InfoTip label="About access" docs="models-and-keys">
                      {starter
                        ? <p>Starter credit covers <span className="font-mono text-xs">{starterModelOf(starter)}</span>. Other models need paid credit or a provider key.</p>
                        : <p>Included models run on camelRun's provider keys and bill your credit at the provider's price.</p>}
                      <p>Your key: your provider bills you, and your credit pays only for running time.</p>
                    </InfoTip>
                  </span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map(({ model, access }) => {
                const keyProvider = canonicalKeyProvider(model.provider);
                const addKey = configurable(keyProvider) ? () => onAddKey(keyProvider) : undefined;
                const cell = <AccessCell access={access} showStarterUi={showStarterUi} onAddKey={addKey} />;
                const muted = access.kind === "retired" || access.kind === "unavailable";
                return (
                  <TableRow key={model.id} lines={2} className="group/row max-sm:h-auto">
                    <TableCell className="max-w-0 max-sm:py-2.5 max-sm:whitespace-normal">
                      {/* A model id is Geist Mono, even as the row's name. The copy button fits the 20px line, so the row stays 52px. */}
                      <div className="flex min-w-0 items-center gap-1">
                        <TableName className={cn("font-mono text-[13px]/5 max-sm:break-all max-sm:whitespace-normal", muted && "text-muted-foreground")}>{model.id}</TableName>
                        <CopyButton
                          value={model.id}
                          label={`Copy ${model.id}`}
                          className="shrink-0 sm:size-5 sm:opacity-40 sm:group-hover/row:opacity-100 sm:focus-visible:opacity-100"
                        />
                      </div>
                      <TableMeta>
                        {/* First, so a narrow Model column never cuts it off. */}
                        {accountDefault && (model.id === accountDefault || model.aliases?.includes(accountDefault)) && "Account default · "}
                        {[providerName(model.provider), ...(model.aliases ?? []), model.reasoning && "Reasoning", model.input.includes("image") && "Reads images"].filter(Boolean).join(" · ")}
                        {/* Below 1024px the Max output column gives its width to the id, and says it here. */}
                        {model.maxTokens ? <span className="lg:hidden"> · {formatTokens(model.maxTokens)} max output</span> : null}
                      </TableMeta>
                      <div className="text-[13px]/[18px] sm:hidden">
                        {model.pricingNote ? (
                          <span className="text-muted-foreground"><PriceCell model={model} /> · </span>
                        ) : model.cost ? (
                          <span className="text-muted-foreground">
                            <span className="font-mono text-xs">{price(model.cost)}</span>{price(model.cost) === "Free" ? "" : " per 1M"} ·{" "}
                          </span>
                        ) : null}
                        {cell}
                      </div>
                    </TableCell>
                    {agentsFor && (
                      <TableCell className="hidden w-60 md:table-cell">
                        <UsedByAgentsCell agents={agentsFor(model)} />
                      </TableCell>
                    )}
                    <TableCell numeric className="text-muted-foreground hidden font-mono text-xs lg:table-cell">
                      {model.maxTokens ? formatTokens(model.maxTokens) : <EmptyCell className="font-sans" />}
                    </TableCell>
                    <TableCell numeric className="hidden font-mono text-xs sm:table-cell"><PriceCell model={model} /></TableCell>
                    <TableCell className="hidden sm:table-cell">{cell}</TableCell>
                  </TableRow>
                );
              })}
              {visible.length === 0 && (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={agentsFor ? 5 : 4} className="text-muted-foreground py-10 text-center whitespace-normal">
                    {show === "all" ? "No model matches. Try another search or provider."
                      : show === "ready" ? "No model ready right now matches. Try With credit or All, or add a provider key."
                      : showStarterUi ? "No model matching With credit. Try All, or another provider."
                      : "No available model matches. Try All, or another provider."}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
          {hidden > 0 && (
            <button
              type="button"
              onClick={() => setEverything(true)}
              className="text-muted-foreground hover:text-foreground hover:bg-muted/50 focus-visible:ring-ring flex h-11 w-full cursor-pointer items-center justify-center gap-1 border-t text-[13px]/5 font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset"
            >
              Show all {shown.length} models
              <ChevronDown className="size-3.5" aria-hidden="true" />
            </button>
          )}
        </TableFrame>
      )}
    </SettingsSection>
  );
}

function ContextConnection({ hasKey }: { hasKey: boolean }) {
  const status = useApi<{ oauth: { connected: boolean; configured: boolean; status: string } }>("/v2/providers/context");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const oauth = status.data?.oauth;
  const [confirming, setConfirming] = useState(false);
  const pending = oauth?.status === "pending_revocation";
  async function disconnect() {
    setBusy(true);
    setError(undefined);
    try {
      await api("/v2/providers/context/oauth", { method: "DELETE" });
      await status.reload();
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsSection title="Context.dev"
      description="Search, read, extract and capture pages on your Context.dev credits. A saved Context.dev key takes priority over OAuth."
      actions={oauth?.connected || pending
        ? <Button variant="outline" disabled={busy} onClick={() => pending ? void disconnect() : setConfirming(true)}>
            {pending ? "Retry disconnect" : "Disconnect Context.dev"}
          </Button>
        : <Button id="context-dev" variant="outline" disabled={!oauth?.configured}
            onClick={() => window.location.assign("/console/auth/context/start")}>Connect with Context.dev</Button>}>
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect Context.dev?</AlertDialogTitle>
            <AlertDialogDescription>
              This revokes the connection on all devices that share it. Saved API keys stay in place.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={disconnect}>Disconnect</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <ErrorAlert error={status.error ?? error} />
      {oauth && <p className="text-muted-foreground text-sm">
        {hasKey && "API key saved. "}{pending ? "Disconnected locally. Retry to revoke access on Context.dev."
          : oauth.status === "reconnect_required" ? "Reconnect required. Connect with Context.dev again."
          : oauth.connected ? "OAuth connected." : oauth.configured ? "OAuth disconnected." : "OAuth is unavailable on this deployment."}
      </p>}
    </SettingsSection>
  );
}

export function ModelsPage({ billing, canAddCredit }: { billing?: Billing; canAddCredit?: boolean } = {}) {
  const context = useBillingContext();
  const effectiveBilling = billing ?? context.billing;
  const allowAddCredit = canAddCredit ?? context.canAddCredit;
  const search = useSearch();
  const preview = usePreview();
  const [savedDefault, setSavedDefault] = useState<string>();
  const [keySet, setKeySet] = useState("");
  const showStarterUi = !!effectiveBilling && onStarterCredit(effectiveBilling) && !keySet;
  const providersPath = keySet ? `/v2/key-scopes/${encodeURIComponent(keySet)}/providers` : "/v2/providers";
  const settings = useApi<import("@/lib/api").AccountSettings>("/v2/settings");
  const [limitDraft, setLimitDraft] = useState<LimitDraft>({});
  const [savingLimits, setSavingLimits] = useState(false);
  const [limitError, setLimitError] = useState<string>();
  const limits = parseLimits(settings.data?.runLimits, limitDraft);
  const [savingWeb, setSavingWeb] = useState(false);
  const providersRes = useApi<{ providers: ProviderEntry[] }>(providersPath);
  const modelsRes = useModelCatalog({ include: "unavailable", keyScope: keySet || undefined });
  const [dialog, setDialog] = useState<KeyDialogTarget>();
  const [removing, setRemoving] = useState<ProviderEntry>();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    const params = new URLSearchParams(search);
    const raw = params.get("addKey");
    if (raw === null) return;
    const provider = canonicalKeyProvider(raw);
    if (configurable(provider)) {
      setKeySet("");
      setDialog({ provider });
    }
    params.delete("addKey");
    history.replaceState(history.state, "", location.pathname + (params.size ? "?" + params : "") + location.hash);
    dispatchEvent(new PopStateEvent("popstate"));
  }, [search]);

  // While another key set loads, show nothing rather than the last set's keys (their menus would act on the new set).
  const providers = providersRes.loading ? undefined : providersRes.data?.providers;
  const own = useMemo(() => new Set((providers ?? []).map(entry => entry.provider.toLowerCase())), [providers]);

  const reload = () => {
    void providersRes.reload();
    void modelsRes.reload();
  };

  async function remove(entry: ProviderEntry) {
    setError(undefined);
    try {
      await api(providerPath(entry.provider, keySet), { method: "DELETE" });
      reload();
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  async function saveLimits(event: FormEvent) {
    event.preventDefault();
    if (limits.changed === undefined || !settings.data || savingLimits) return;
    setSavingLimits(true);
    setLimitError(undefined);
    try {
      await api("/v2/settings", { method: "PATCH", body: { runLimits: limits.changed } });
      await settings.reload();
      setLimitDraft({});
    } catch (caught) {
      setLimitError((caught as Error).message);
    } finally {
      setSavingLimits(false);
    }
  }

  const List = preview ? PreviewModelList : ModelList;
  const removingName = removing ? providerName(removing.provider) : "";

  return (
    <>
      <PageHeader
        title="Models"
        info={<>
          <p>Included models run on camelRun's provider keys and bill your credit at the provider's price.</p>
          <p>Add your own key for a provider to have it bill you instead, and to use models that need your key.</p>
        </>}
        docs="models-and-keys"
        description="The model your agents use by default, every model they can use, and what each costs."
      />
      {showStarterUi && !balanceNoticeShows(effectiveBilling) && (
        <Alert variant="default" className="mb-6">
          <AlertTitle>
            Starter credit covers <span className="font-mono text-xs wrap-anywhere sm:whitespace-nowrap">{starterModelOf(effectiveBilling)}</span>
          </AlertTitle>
          <AlertDescription>
            <span className="font-mono text-xs">{formatUsd(starterCredit(effectiveBilling))}</span> left.{" "}
            {allowAddCredit
              ? "Add credit for other models, or add a provider key below."
              : "Ask an admin to add credit for other models, or add a provider key below."}
          </AlertDescription>
          {allowAddCredit && (
            <AlertAction>
              <Button variant="outline" size="sm" render={<Link to="settings/billing?add=credit" />}>Add credit</Button>
            </AlertAction>
          )}
        </Alert>
      )}
      <ErrorAlert error={providersRes.error ?? modelsRes.error ?? error} />
      <SettingsSections>
        {/* Account-wide, so not while a model key set is open. */}
        {!keySet && (
          <DefaultModelSection
            billing={effectiveBilling}
            canAddCredit={allowAddCredit}
            ownProviders={own}
            creditNotice={showStarterUi || (!!effectiveBilling && balanceNoticeShows(effectiveBilling))}
            onAddKey={provider => setDialog({ provider })}
            onSaved={preview ? setSavedDefault : undefined}
          />
        )}
        <OwnKeys
          showStarterUi={showStarterUi}
          providers={providers}
          keySet={keySet}
          onAdd={() => setDialog({})}
          onReplace={entry => setDialog({ replacing: entry })}
          onRemove={entry => { setRemoving(entry); setConfirming(true); }}
          onKeySet={setKeySet}
        />
        {!keySet && <SettingsSection title="Default run limits"
          description={`${preview ? "Agents, sessions" : "Agents"} and individual runs can override these defaults. Leave a field blank for the platform default or type unlimited to disable that limit.`}>
          <form onSubmit={saveLimits} className="grid gap-4">
            <RunLimitFields saved={settings.data?.runLimits} draft={limitDraft} errors={limits.errors}
              disabled={savingLimits || !settings.data} onChange={setLimitDraft} />
            <ErrorAlert error={limitError} />
            <Button className="justify-self-start" type="submit" disabled={savingLimits || !settings.data || limits.changed === undefined}>
              {savingLimits && <Loader2 className="animate-spin" data-icon="inline-start" />}
              Save run limits
            </Button>
          </form>
        </SettingsSection>}
        {!keySet && <SettingsSection title="Web tools" description="Choose which connected accounts to try before standard search or direct page reads. Disabling web tools applies to every agent.">
          <WebProviderPicker value={settings.data?.webProviders} disabled={savingWeb || !settings.data}
            onChange={async webProviders => {
              setSavingWeb(true);
              setError(undefined);
              try {
                await api("/v2/settings", { method: "PATCH", body: { webProviders } });
                await settings.reload();
              } catch (caught) {
                setError((caught as Error).message);
              } finally {
                setSavingWeb(false);
              }
            }} />
          <ErrorAlert error={settings.error} />
        </SettingsSection>}
        {!keySet && <ContextConnection hasKey={own.has("context")} />}
        <List
          starter={showStarterUi ? effectiveBilling : undefined}
          models={modelsRes.data}
          savedDefault={savedDefault}
          own={own}
          keySet={keySet}
          onAddKey={provider => setDialog({ provider })}
        />
      </SettingsSections>
      {dialog && (
        <KeyDialog
          target={dialog}
          keySet={keySet}
          configured={own}
          onClose={() => setDialog(undefined)}
          onSaved={savedTo => {
            if (savedTo !== keySet) setKeySet(savedTo);
            else reload();
          }}
        />
      )}
      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove your {removingName} key?</AlertDialogTitle>
            <AlertDialogDescription>
              {removing?.provider === "context" || removing?.provider === "firecrawl"
                ? `web_fetch will skip this ${removingName} key and use the next available option.`
                : keySet
                ? `${preview ? "Sessions" : "Agents"} in model key set ${keySet} can't use ${removingName} models until you add a key again.`
                : `${removingName} models that are included go back to billing your credit. Models that need your key stop working.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => { if (removing) void remove(removing); }}>Remove key</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
