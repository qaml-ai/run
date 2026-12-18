import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { AlertTriangle, Copy, FileCode, ListChecks, Loader2, Pencil, Plus, Trash2, X } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyCell, Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Advanced } from "@/components/advanced";
import { EmptyState, ErrorAlert, PageHeader } from "@/components/common";
import { InfoTip } from "@/components/info-tip";
import { ModelCombobox, StarterModelNote } from "@/components/model-combobox";
import { RelativeTime } from "@/components/relative-time";
import { RowMenu } from "@/components/row-menu";
import { useSheetGuard } from "@/components/sheet-guard";
import { ToolPicker } from "@/components/tool-picker";
import { CredentialFields, McpCredential } from "@/components/credential-fields";
import { agentNameText } from "@/components/agent-name";
import { UsedByCell, type UsedByAgent } from "@/components/used-by";
import { useAgentIndex } from "@/lib/agent-index";
import { isChannelTestAgent, listedAgents } from "@/lib/agents";
import {
  api, ApiError, useApi,
  type AgentDetail, type AgentSummary, type BuiltinSuite, type Channel, type Definition, type DefinitionConfig, type McpServerSpec,
} from "@/lib/api";
import { useBillingContext } from "@/lib/billing-context";
import { revealSoon } from "@/lib/focus";
import { plural } from "@/lib/format";
import { usePreview } from "@/lib/preview";
import { navigate, useSearch } from "@/lib/router";
import { useAccountDefault } from "@/lib/default-model";
import { DEFAULT_TOOLS } from "@/lib/tools";
import { cn, isHttpUrl, sameItems } from "@/lib/utils";

/** The config fields this form shows. Saving replaces them; every other field of the saved definition is kept. */
const EDITED_FIELDS = ["model", "keyScope", "instructions", "builtins", "mcpServers", "spendLimitUsd"] as const;

/** What reads return in place of a saved secret. Sent back unchanged, the API keeps the saved value. */
const REDACTED = "***";

/** The same amount typed two ways ("25", "25.00"), or the same text when either isn't a number. */
const sameAmount = (a: string, b: string) =>
  a.trim() === b.trim() || (a.trim() !== "" && b.trim() !== "" && Number(a) === Number(b));

// ---- MCP servers as editable rows

interface HeaderRow {
  id: number;
  name: string;
  /** What the person typed; empty for a saved value they haven't replaced. */
  value: string;
  /** The name a hidden saved value is stored under. The API keeps it only while the header and its server keep their names. */
  saved?: string;
}
interface ServerRow {
  id: number;
  name: string;
  url: string;
  headers: HeaderRow[];
  credential?: string;
  /** Comma-separated tool names; empty allows every tool. */
  allowTools: string;
  /** The saved server this row came from: fields the row doesn't show (auth, audience, …) are kept from it. */
  original?: McpServerSpec;
}

let nextRowId = 1;
const rowId = () => nextRowId++;

function serverRows(servers: McpServerSpec[] | undefined): ServerRow[] {
  return (servers ?? []).map(server => ({
    id: rowId(),
    name: server.name ?? "",
    url: server.url ?? "",
    headers: Object.entries(server.headers ?? {}).map(([name, value]) =>
      value === REDACTED ? { id: rowId(), name, value: "", saved: name } : { id: rowId(), name, value: String(value) }),
    allowTools: (server.allowTools ?? []).join(", "),
    original: server,
  }));
}

/**
 * The rows as the API's `mcpServers`. A row's unshown fields (auth, audience, …) come from the latest saved copy of
 * its server (`fresh`, matched by the name it had when the form opened), else from the copy the form opened with.
 */
function rowsToServers(rows: ServerRow[], fresh?: McpServerSpec[]): McpServerSpec[] {
  return rows.map(row => {
    const base = row.original ? fresh?.find(server => server.name === row.original!.name) ?? row.original : undefined;
    const { headers: _headers, allowTools: _allowTools, auth, ...kept } = base ?? ({} as Partial<McpServerSpec>);
    const headers = Object.fromEntries(row.headers.filter(h => h.name.trim()).map(h => [h.name.trim(), keepsSaved(h) ? REDACTED : h.value]));
    const allowTools = row.allowTools.split(/[\s,]+/).filter(Boolean);
    return {
      ...kept,
      name: row.name.trim(),
      url: row.url.trim(),
      ...(row.credential ? { auth: { type: "credential" as const, credential: row.credential } }
        : row.credential === undefined && auth ? { auth } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(allowTools.length ? { allowTools } : {}),
    };
  });
}

/** A header left as its hidden saved value. */
const keepsSaved = (header: HeaderRow) => header.saved !== undefined && header.value === "";

const renamed = (row: ServerRow) => !!row.original && row.name.trim() !== row.original.name;

function origin(url: string | undefined) {
  try {
    return url ? new URL(url.trim()).origin : null;
  } catch {
    return null;
  }
}

/** The API never sends a saved value to another host. */
const movedHost = (row: ServerRow) => !!row.original && origin(row.url) !== origin(row.original.url);

/**
 * Saved values match by server and header name, on the same host, so a renamed or moved one has nothing to keep: its
 * value must be typed again.
 */
const lostHeader = (row: ServerRow, header: HeaderRow) =>
  keepsSaved(header) && !!header.name.trim() && (renamed(row) || movedHost(row) || header.name.trim() !== header.saved);

/** A URL with a hidden part ("***") is kept only exactly as it was read, under the same server name. */
const lostUrl = (row: ServerRow) => row.url.includes(REDACTED) && (renamed(row) || row.url.trim() !== row.original?.url);

const rowInvalid = (row: ServerRow) =>
  !row.name.trim() || !isHttpUrl(row.url) || lostUrl(row) || row.headers.some(header => lostHeader(row, header));

/** Agents a person made, for "start from an agent": channel conversations (`ch_…`) are left out. */
export const ownAgents = (agents: AgentSummary[] | undefined) => (agents ?? []).filter(agent => !agent.key.startsWith("ch_"));

/**
 * An agent's setup as a definition's config (one GET of that agent). Reads mask MCP server and custom tool secrets
 * ("***"), so those are left out rather than saved masked; `skipped` says which.
 */
export async function agentSetup(agentId: string): Promise<{ key: string; config: DefinitionConfig; skipped: string[] }> {
  const agent = await api<AgentDetail>(`/v2/agents/${encodeURIComponent(agentId)}`);
  const masked = (value: unknown) => JSON.stringify(value ?? null).includes("***");
  const skipped: string[] = [];
  const config: DefinitionConfig = {
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.instructions ? { instructions: agent.instructions } : {}),
    builtins: agent.builtins ?? [],
    ...(agent.keyScope ? { keyScope: agent.keyScope } : {}),
    ...(typeof agent.spendLimitUsd === "number" ? { spendLimitUsd: agent.spendLimitUsd } : {}),
    ...(agent.skills?.length ? { skills: agent.skills } : {}),
    ...(agent.dreaming?.enabled ? { dreaming: agent.dreaming } : {}),
  };
  if (agent.mcpServers?.length) {
    if (masked(agent.mcpServers)) skipped.push("MCP servers");
    else config.mcpServers = agent.mcpServers;
  }
  if (agent.tools?.length) {
    if (masked(agent.tools)) skipped.push("custom tools");
    else config.tools = agent.tools;
  }
  // The agent's limits come along as they are (an empty tool list included), so an agent made from the copy has no
  // more tools, hosts or write access than this one and asks for the same approvals.
  for (const [field, label] of POLICY_FIELDS) {
    const value = agent[field];
    if (value === undefined || value === null) continue;
    if (masked(value)) skipped.push(label);
    else (config as Record<string, unknown>)[field] = value;
  }
  return { key: agent.key, config, skipped };
}

const POLICY_FIELDS = [
  ["builtinTools", "tool list"],
  ["approvalRequired", "approval list"],
  ["network", "network policy"],
  ["workspace", "workspace access"],
  ["sandbox", "sandbox environment"],
] as const satisfies ReadonlyArray<readonly [keyof AgentDetail & keyof DefinitionConfig, string]>;

// ---- the form

type Editing = { mode: "new" } | { mode: "edit"; definition: Definition } | { mode: "copy"; definition: Definition };

export function DefinitionSheet({
  editing,
  definitions,
  agents,
  usedBy,
  onClose,
  onSaved,
  onEdit,
}: {
  editing: Editing;
  definitions?: Definition[];
  /** For "start from an agent" in a new definition. */
  agents?: AgentSummary[];
  /** How many agents and channels use it, when editing. */
  usedBy?: { agents: number; channels: number };
  onClose: () => void;
  onSaved: () => void;
  onEdit: (definition: Definition) => void;
}) {
  const { mode } = editing;
  // In the new console's preview a definition is called an agent, and an agent a session.
  const preview = usePreview();
  const thing = preview ? "agent" : "definition";
  const source = mode === "new" ? undefined : editing.definition;
  const cfg: DefinitionConfig = source?.config ?? {};
  const startSlug = mode === "copy" ? `${source!.slug}-copy` : source?.slug ?? "";
  // A new definition starts with the same tools as a new agent.
  const startTools = mode === "new" ? DEFAULT_TOOLS : cfg.builtins ?? [];
  const startSpend = cfg.spendLimitUsd !== undefined ? String(cfg.spendLimitUsd) : "";
  const [slug, setSlug] = useState(startSlug);
  // A definition with this name that the list didn't show, found by the check right before creating.
  const [taken, setTaken] = useState<Definition>();
  const [model, setModel] = useState(cfg.model ?? "");
  const { billing, canAddCredit } = useBillingContext();
  const accountDefault = useAccountDefault();
  const [instructions, setInstructions] = useState(cfg.instructions ?? "");
  const [builtins, setBuiltins] = useState<BuiltinSuite[]>(startTools);
  const [spend, setSpend] = useState(startSpend);
  const [keySet, setKeySet] = useState(cfg.keyScope ?? "");
  const [servers, setServers] = useState<ServerRow[]>(() => serverRows(cfg.mcpServers));
  const [serversTouched, setServersTouched] = useState(false);
  const [credentials, setCredentials] = useState<DefinitionConfig["credentials"]>();
  const [advanced, setAdvanced] = useState(false);
  const advancedRef = useRef<HTMLDivElement>(null);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // A new definition started from an agent: the agent's whole setup, so fields this form doesn't show come along.
  const [fromAgent, setFromAgent] = useState("");
  const [base, setBase] = useState<DefinitionConfig>();
  const [copying, setCopying] = useState(false);
  const [skipped, setSkipped] = useState<string[]>([]);
  const startable = mode === "new" ? ownAgents(agents) : [];

  // PUT /v2/definitions/:slug replaces an existing definition, so creating never uses a taken name.
  const name = slug.trim();
  const listed = mode !== "edit" && name ? definitions?.find(def => def.slug === name) : undefined;
  const conflict = mode === "edit" ? undefined : listed ?? (taken?.slug === name ? taken : undefined);

  const spendInvalid = spend.trim() !== "" && !(Number.isFinite(Number(spend)) && Number(spend) >= 0);
  const serversInvalid = serversTouched && servers.some(rowInvalid);
  const invalid = spendInvalid || serversInvalid;

  // Anything typed or picked is an edit: every way out but Save asks before dropping it.
  const edited = !!fromAgent || serversTouched || credentials !== undefined || model !== (cfg.model ?? "") || instructions.trim() !== (cfg.instructions ?? "").trim()
    || !sameItems(builtins, startTools) || !sameAmount(spend, startSpend) || keySet.trim() !== (cfg.keyScope ?? "");
  const dirty = name !== startSlug || edited;
  const guard = useSheetGuard(
    dirty,
    onClose,
    mode === "edit" ? `Your edits to ${source!.slug} haven't been saved.` : `Your new ${thing} hasn't been created.`,
    { busy },
  );

  /** Opening Advanced at the foot of a long form scrolls it up, so what opened is in view. */
  function openAdvanced(open: boolean) {
    setAdvanced(open);
    if (open) revealSoon(() => advancedRef.current, "start");
  }

  /** Fill the form from an agent's setup ("" starts blank again). */
  async function startFrom(agentId: string) {
    setFromAgent(agentId);
    setError(undefined);
    if (!agentId) {
      setBase(undefined);
      setSkipped([]);
      fill({ builtins: DEFAULT_TOOLS });
      return;
    }
    setCopying(true);
    try {
      const setup = await agentSetup(agentId);
      setBase(setup.config);
      setSkipped(setup.skipped);
      fill(setup.config);
      setSlug(current => current.trim() ? current : setup.key);
    } catch (caught) {
      setError((caught as Error).message);
      setFromAgent("");
    } finally {
      setCopying(false);
    }
  }

  function fill(config: DefinitionConfig) {
    setModel(config.model ?? "");
    setInstructions(config.instructions ?? "");
    setBuiltins(config.builtins ?? []);
    setSpend(config.spendLimitUsd !== undefined ? String(config.spendLimitUsd) : "");
    setKeySet(config.keyScope ?? "");
    setServers(serverRows(config.mcpServers));
    setServersTouched(false);
    setCredentials(undefined);
  }

  function editServers(next: (rows: ServerRow[]) => ServerRow[]) {
    setServers(next);
    setServersTouched(true);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    setChecked(true);
    if (!name || conflict) return;
    if (invalid) {
      openAdvanced(true);
      return;
    }
    const fields = (freshServers?: McpServerSpec[]) => {
      const mcpServers = serversTouched ? rowsToServers(servers, freshServers) : undefined;
      return {
        ...(model.trim() ? { model: model.trim() } : {}),
        ...(keySet.trim() ? { keyScope: keySet.trim() } : {}),
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
        builtins,
        ...(credentials !== undefined ? { credentials } : {}),
        ...(mcpServers?.length ? { mcpServers } : {}),
        ...(spend.trim() ? { spendLimitUsd: Number(spend) } : {}),
      } as Record<string, unknown>;
    };
    setBusy(true);
    setError(undefined);
    try {
      const path = `/v2/definitions/${encodeURIComponent(name)}`;
      let config = fields();
      // PUT replaces the whole config, so start from the latest saved copy (or the agent this one starts from): fields
      // this form doesn't show survive. MCP servers count as shown only once their rows were edited.
      const fresh = source ? (await api<Definition>(`/v2/definitions/${encodeURIComponent(source.slug)}`)).config : base;
      if (fresh) {
        const body = fields(fresh.mcpServers);
        const preserved: Record<string, unknown> = { ...fresh };
        for (const field of EDITED_FIELDS) if (field !== "mcpServers" || serversTouched) delete preserved[field];
        if ("model" in body) delete preserved.modelNeedsChoosing;
        config = { ...preserved, ...body };
      }
      if (mode !== "edit") {
        try {
          const existing = await api<Definition>(path);
          setTaken(existing);
          return;
        } catch (caught) {
          if (!(caught instanceof ApiError && caught.status === 404)) throw caught;
        }
      }
      // A copy's hidden saved values ("***") are kept from the definition it copies.
      const secretsFrom = mode === "copy" ? `?secretsFrom=${encodeURIComponent(source!.slug)}` : "";
      await api(path + secretsFrom, { method: "PUT", body: config });
      onSaved();
      onClose();
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open onOpenChange={guard.onOpenChange}>
      <SheetContent>
        {guard.prompt}
        <form onSubmit={save} noValidate className="flex min-h-0 flex-1 flex-col">
          <SheetHeader>
            <SheetTitle className="break-words">{mode === "edit" ? (preview ? `Edit ${source!.slug}` : source!.slug) : `New ${thing}`}</SheetTitle>
            <SheetDescription>
              {mode === "edit"
                ? preview
                  ? <>{usedByText(usedBy)} Sessions already started from it keep their setup; new sessions and channel conversations get your changes.</>
                  : <>{usedByText(usedBy)} Agents already made from it keep their setup; new agents and channel conversations get your changes.</>
                : mode === "copy"
                  ? <>Starts as a copy of <span className="text-foreground font-mono">{source!.slug}</span>, including settings this form doesn't show.</>
                  : `Save a model, instructions and tools once, then start any number of ${preview ? "sessions" : "agents"} from it.`}
            </SheetDescription>
          </SheetHeader>
          <SheetBody>
            <ErrorAlert error={error} className="mb-0" />
            {startable.length > 0 && (
              <div className="grid gap-2">
                <Label htmlFor="definition-from" optional>{preview ? "Start from a session" : "Start from an agent"}</Label>
                <div className="flex items-center gap-2">
                  <Select value={fromAgent} onValueChange={value => void startFrom(value)} disabled={copying}>
                    <SelectTrigger id="definition-from" className="w-full min-w-0 flex-1"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="">Start blank</SelectItem>
                      {startable.map(agent => <SelectItem key={agent.id} value={agent.id}><span className="font-mono">{agent.key}</span></SelectItem>)}
                    </SelectContent>
                  </Select>
                  {copying && <Loader2 className="text-muted-foreground size-4 animate-spin" aria-label="Copying its setup" />}
                </div>
                <p className="text-muted-foreground text-xs/4">
                  {skipped.length
                    ? `Copied its model, instructions and tools. Its ${skipped.join(" and ")} weren't copied, because their keys can't be read back: add them under Advanced.`
                    : preview
                      ? "Copies a session's model, instructions, tools and limits. Later changes to that session won't apply here."
                      : "Copies an agent's model, instructions, tools and limits. Later changes to that agent won't apply here."}
                </p>
              </div>
            )}
            <div className="grid gap-2">
              <Label htmlFor="definition-name">Name</Label>
              <Input
                id="definition-name"
                autoFocus={mode !== "edit"}
                disabled={mode === "edit"}
                placeholder="e.g. support-bot"
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                value={slug}
                aria-invalid={conflict || (checked && !name) ? true : undefined}
                aria-describedby="definition-name-help"
                onChange={event => setSlug(event.target.value)}
              />
              {conflict ? (
                <p id="definition-name-help" role="alert" className="text-destructive text-xs/4">
                  {preview ? "An agent" : "A definition"} named {conflict.slug} already exists.{" "}
                  <button type="button" className="text-foreground cursor-pointer underline underline-offset-4" onClick={() => (edited ? guard.confirm(() => onEdit(conflict)) : onEdit(conflict))}>Edit it</button>
                </p>
              ) : checked && !name ? (
                <p id="definition-name-help" role="alert" className="text-destructive text-xs/4">Give it a name.</p>
              ) : (
                <p id="definition-name-help" className="text-muted-foreground text-xs/4">
                  {mode === "edit"
                    ? preview ? "Names can't change." : "Names can't change. Duplicate it to save it under another name."
                    : <>Your code and channels pick {preview ? "an agent" : "a definition"} by this name (<code className="font-mono">definition</code> in the API).</>}
                </p>
              )}
            </div>
            <div className="grid gap-2">
              <Label htmlFor="definition-model">Model</Label>
              <ModelCombobox
                id="definition-model"
                keyScoped={!!keySet.trim()}
                uncoveredNote={<StarterModelNote billing={billing} canAddCredit={canAddCredit} after="saving" />}
                value={model}
                onChange={setModel}
                defaultOption={{ label: "Account default", model: accountDefault, value: "" }}
              />
              {cfg.modelNeedsChoosing && !model && (
                <p className="text-foreground flex gap-1.5 text-xs/4">
                  <AlertTriangle className="mt-px size-3.5 shrink-0" aria-hidden="true" />
                  <span>This came from camelRun v1 with <code className="font-mono">{cfg.modelNeedsChoosing}</code>, which isn't offered now. Pick a model, or keep the account default.</span>
                </p>
              )}
            </div>
            <div className="grid gap-2">
              <Label htmlFor="definition-instructions">Instructions</Label>
              <Textarea
                id="definition-instructions"
                rows={5}
                className="min-h-28"
                placeholder="You answer customer questions about orders. Be brief and friendly."
                value={instructions}
                onChange={event => setInstructions(event.target.value)}
              />
            </div>
            <div className="grid gap-2">
              <span className="text-[13px]/5 font-medium">Tools</span>
              <ToolPicker value={builtins} onChange={setBuiltins} />
              {preview && !!cfg.tools?.length && (
                <p className="text-muted-foreground text-xs/4 text-pretty">
                  Its own tools ({cfg.tools.map(tool => tool.name).join(", ")}) are set from your code. Saving keeps them.
                </p>
              )}
            </div>
            <Advanced
              ref={advancedRef}
              open={advanced}
              onOpenChange={openAdvanced}
              contents="helper agent spend limit, model key set, MCP servers"
              className="scroll-mt-5 border-t pt-4"
            >
              <div className="grid gap-5 sm:grid-cols-2">
                <div className="grid content-start gap-2">
                  <Label htmlFor="definition-spend" optional>Helper agent spend limit</Label>
                  <div className="relative">
                    <span aria-hidden="true" className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 font-mono text-[13px]">$</span>
                    <Input
                      id="definition-spend"
                      inputMode="decimal"
                      placeholder="10.00"
                      className="pl-6 font-mono"
                      value={spend}
                      aria-invalid={spendInvalid || undefined}
                      onChange={event => setSpend(event.target.value)}
                    />
                  </div>
                  <p className={cn("text-xs/4", spendInvalid ? "text-destructive" : "text-muted-foreground")}>
                    {spendInvalid ? "Use an amount of $0 or more." : "What each task it hands to a helper agent may spend. Empty is $10."}
                  </p>
                </div>
                <div className="grid content-start gap-2">
                  <div className="flex items-center gap-1">
                    <Label htmlFor="definition-key-set" optional>Model key set</Label>
                    <InfoTip label="About model key sets" docs="models-and-keys">
                      Your own model keys can be saved in named sets on the Models page. Agents made from this definition use the set you name here, and its keys pay for their model calls.
                    </InfoTip>
                  </div>
                  <Input
                    id="definition-key-set"
                    autoComplete="off"
                    spellCheck={false}
                    className="font-mono"
                    value={keySet}
                    onChange={event => setKeySet(event.target.value)}
                  />
                  <p className="text-muted-foreground text-xs/4">Leave it empty to use your account's model keys.</p>
                </div>
              </div>
              <CredentialFields value={credentials ?? cfg.credentials ?? []} onChange={setCredentials} />
              <McpServersField rows={servers} attachments={credentials ?? cfg.credentials ?? []} checked={checked || serversTouched} onChange={editServers} />
            </Advanced>
          </SheetBody>
          <SheetFooter>
            <Button type="button" variant="outline" onClick={() => guard.confirm(onClose)}>Cancel</Button>
            <Button type="submit" disabled={busy || !!conflict}>
              {busy && <Loader2 className="animate-spin" />}{mode === "edit" ? "Save" : `Create ${thing}`}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}

function McpServersField({ rows, attachments, checked, onChange }: {
  rows: ServerRow[];
  attachments: NonNullable<DefinitionConfig["credentials"]>;
  checked: boolean;
  onChange: (next: (rows: ServerRow[]) => ServerRow[]) => void;
}) {
  const update = (id: number, patch: Partial<ServerRow>) => onChange(all => all.map(row => (row.id === id ? { ...row, ...patch } : row)));
  return (
    <div className="grid gap-2" role="group" aria-labelledby="definition-mcp-label">
      <div className="flex items-center gap-1">
        <span id="definition-mcp-label" className="text-[13px]/5 font-medium">MCP servers</span>
        <InfoTip label="About MCP servers" docs="tools" docsLabel="Tools docs">
          An MCP server is another service that offers tools over the Model Context Protocol. Agents see its tools next to the built-in ones.
        </InfoTip>
      </div>
      {rows.length === 0 && <p className="text-muted-foreground text-xs/4">Connect tools from another service, such as your own API or a code host.</p>}
      {rows.map((row, index) => {
        const missing = checked && (!row.name.trim() || !isHttpUrl(row.url));
        const urlLost = checked && lostUrl(row);
        const urlHidden = row.url.includes(REDACTED);
        const savedHeaders = row.headers.some(header => header.saved !== undefined);
        const headersLost = checked && row.headers.some(header => lostHeader(row, header));
        return (
          <div key={row.id} className="bg-card grid gap-3 border p-3">
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
              <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
                <div className="grid min-w-0 gap-1.5">
                  <Label htmlFor={`mcp-${row.id}-name`} className="text-xs">Server name</Label>
                  <Input
                    id={`mcp-${row.id}-name`}
                    placeholder="github"
                    autoComplete="off"
                    spellCheck={false}
                    className="font-mono"
                    value={row.name}
                    aria-invalid={checked && !row.name.trim() ? true : undefined}
                    onChange={event => update(row.id, { name: event.target.value })}
                  />
                </div>
                <div className="grid min-w-0 gap-1.5">
                  <Label htmlFor={`mcp-${row.id}-url`} className="text-xs">URL</Label>
                  <Input
                    id={`mcp-${row.id}-url`}
                    type="url"
                    placeholder="https://example.com/mcp"
                    autoComplete="off"
                    spellCheck={false}
                    className="font-mono"
                    value={row.url}
                    aria-invalid={(checked && !isHttpUrl(row.url)) || urlLost ? true : undefined}
                    aria-describedby={urlHidden ? `mcp-${row.id}-url-help` : undefined}
                    onChange={event => update(row.id, { url: event.target.value })}
                  />
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground hover:text-foreground mt-6"
                aria-label={`Remove MCP server ${row.name.trim() || index + 1}`}
                onClick={() => onChange(all => all.filter(other => other.id !== row.id))}
              >
                <Trash2 />
              </Button>
            </div>
            {missing && <p role="alert" className="text-destructive -mt-1 text-xs/4">Add a name and a URL starting with https://, or remove this server.</p>}
            {urlHidden && !missing && (
              urlLost ? (
                <p id={`mcp-${row.id}-url-help`} role="alert" className="text-destructive -mt-1 text-xs/4">
                  Type the whole URL again. The hidden part can't be kept once the URL or the server name changes.
                </p>
              ) : (
                <p id={`mcp-${row.id}-url-help`} className="text-muted-foreground -mt-1 text-xs/4">
                  The part shown as *** is saved and hidden. Leave the URL as it is to keep it.
                </p>
              )
            )}
            {row.original?.auth?.type !== "runtime" && !row.headers.some(h => /^(authorization|host)$/i.test(h.name.trim())) && (
              <McpCredential name={row.name || "MCP"} attachments={attachments}
                value={row.credential ?? row.original?.auth?.credential ?? ""} onChange={credential => update(row.id, { credential })} />
            )}
            <div className="grid gap-1.5">
              <span className="text-xs/5 font-medium">Headers</span>
              {row.headers.map(header => (
                <div key={header.id} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] gap-2">
                  <Input
                    aria-label="Header name"
                    placeholder="Authorization"
                    autoComplete="off"
                    spellCheck={false}
                    className="font-mono"
                    value={header.name}
                    onChange={event => update(row.id, { headers: row.headers.map(h => (h.id === header.id ? { ...h, name: event.target.value } : h)) })}
                  />
                  <Input
                    aria-label="Header value"
                    type="password"
                    placeholder={header.saved !== undefined ? "Saved, hidden" : "Bearer …"}
                    autoComplete="off"
                    className="font-mono"
                    value={header.value}
                    aria-invalid={checked && lostHeader(row, header) ? true : undefined}
                    aria-describedby={savedHeaders ? `mcp-${row.id}-headers-help` : undefined}
                    onChange={event => update(row.id, { headers: row.headers.map(h => (h.id === header.id ? { ...h, value: event.target.value } : h)) })}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="text-muted-foreground hover:text-foreground"
                    aria-label={`Remove header ${header.name.trim() || ""}`.trim()}
                    onClick={() => update(row.id, { headers: row.headers.filter(h => h.id !== header.id) })}
                  >
                    <X />
                  </Button>
                </div>
              ))}
              {savedHeaders && (
                headersLost ? (
                  <p id={`mcp-${row.id}-headers-help`} role="alert" className="text-destructive text-xs/4">
                    {renamed(row)
                      ? "A renamed server can't keep its saved header values. Type them again, or change the name back."
                      : movedHost(row)
                        ? "Saved header values aren't sent to a new host. Type them again, or change the URL back."
                        : "A renamed header can't keep its saved value. Type the value again, or change the name back."}
                  </p>
                ) : (
                  <p id={`mcp-${row.id}-headers-help`} className="text-muted-foreground text-xs/4">
                    Saved values stay hidden. Leave one empty to keep it, or type a new one.
                  </p>
                )
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-muted-foreground hover:text-foreground -ml-2.5 w-fit"
                onClick={() => update(row.id, { headers: [...row.headers, { id: rowId(), name: "", value: "" }] })}
              >
                <Plus data-icon="inline-start" />Add header
              </Button>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={`mcp-${row.id}-tools`} className="text-xs">Allowed tools</Label>
              <Input
                id={`mcp-${row.id}-tools`}
                placeholder="All of its tools"
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                value={row.allowTools}
                onChange={event => update(row.id, { allowTools: event.target.value })}
              />
              <p className="text-muted-foreground text-xs/4">Tool names, separated by commas. Leave it empty to allow every tool.</p>
            </div>
          </div>
        );
      })}
      <Button
        type="button"
        variant="outline"
        className="w-fit"
        onClick={() => onChange(all => [...all, { id: rowId(), name: "", url: "", headers: [], allowTools: "" }])}
      >
        <Plus data-icon="inline-start" />Add MCP server
      </Button>
    </div>
  );
}

// ---- the page

const count = (using: { agents: unknown[]; channels: unknown[] } | undefined) =>
  using && { agents: using.agents.length, channels: using.channels.length };

function usedByText(count: { agents: number; channels: number } | undefined) {
  if (!count) return "";
  const parts = [count.agents ? plural(count.agents, "agent") : "", count.channels ? plural(count.channels, "channel") : ""].filter(Boolean);
  return parts.length ? `Used by ${parts.join(" and ")}.` : "Nothing uses it yet.";
}

/** Built-in tools, then MCP servers and custom tools, as one list of names. */
function toolNames(config: DefinitionConfig) {
  return [
    ...(config.builtins ?? []).map(id => ({ name: id, kind: "" })),
    ...(config.mcpServers ?? []).map(server => ({ name: server.name, kind: "MCP server" })),
    ...(config.tools ?? []).map(tool => ({ name: tool.name, kind: "your tool" })),
  ];
}

function ModelCell({ config }: { config: DefinitionConfig }) {
  if (config.model) return <span className="font-mono text-xs">{config.model}</span>;
  if (config.modelNeedsChoosing) {
    return (
      <Tooltip>
        <TooltipTrigger render={<span />} className="inline-flex cursor-default items-center gap-1">
          <AlertTriangle className="size-3.5" aria-hidden="true" />Pick a model
        </TooltipTrigger>
        <TooltipContent side="top">Its camelRun v1 model, {config.modelNeedsChoosing}, isn't offered now. Until you pick one, agents use the account default.</TooltipContent>
      </Tooltip>
    );
  }
  return <span className="text-muted-foreground">Account default</span>;
}

function ToolsCell({ config }: { config: DefinitionConfig }) {
  const names = toolNames(config);
  if (!names.length) return <EmptyCell label="No tools" />;
  return (
    <Tooltip>
      <TooltipTrigger render={<span />} className="decoration-muted-foreground/50 cursor-default underline decoration-dotted underline-offset-4">
        {plural(names.length, "tool")}
      </TooltipTrigger>
      <TooltipContent side="top" className="py-1.5">
        <ul className="grid gap-0.5">
          {names.map(tool => (
            <li key={`${tool.kind}:${tool.name}`}>
              <span className="font-mono">{tool.name}</span>
              {tool.kind && <span className="text-muted-foreground"> · {tool.kind}</span>}
            </li>
          ))}
        </ul>
      </TooltipContent>
    </Tooltip>
  );
}

export function DefinitionsPage() {
  const definitionsRes = useApi<{ definitions: Definition[] }>("/v2/definitions");
  // Each whole list once (no per-item calls): which agents each definition made, from the console's one agent list,
  // and which channels answer with it.
  const index = useAgentIndex();
  const channelsRes = useApi<{ channels: Channel[] }>("/v2/channels");
  const [editing, setEditing] = useState<Editing>();
  const [deleting, setDeleting] = useState<Definition>();
  const [error, setError] = useState<string>();

  const list = definitionsRes.data?.definitions;
  const usedBy = useMemo(() => {
    const agents = new Map<string, UsedByAgent[]>();
    const named = channelsRes.data?.channels;
    for (const agent of index.agents ?? []) {
      // A channel's "Send a test message" makes an agent of its own; it isn't something the definition is used by.
      if (isChannelTestAgent(agent.key)) continue;
      // A channel's conversation reads as its channel and conversation, as on the Agents list.
      const user = { id: agent.id, key: agentNameText(agent.key, named) };
      if (agent.definition) agents.set(agent.definition, [...(agents.get(agent.definition) ?? []), user]);
    }
    const channels = new Map<string, string[]>();
    for (const channel of channelsRes.data?.channels ?? []) {
      if (channel.definition) channels.set(channel.definition, [...(channels.get(channel.definition) ?? []), channel.name]);
    }
    return { agents, channels };
  }, [index.agents, channelsRes.data]);
  // Channels that can't be listed only leave the count out; agents are what "Used by" waits for.
  // A large account's agents load in pages: the counts wait for the last one, so they never climb while you read.
  const known = !!index.agents && !index.walking && (!!channelsRes.data || !!channelsRes.error);
  const partial = known && !index.complete;
  const users = (slug: string) => (known ? { agents: usedBy.agents.get(slug) ?? [], channels: usedBy.channels.get(slug) ?? [] } : undefined);

  // `?edit=<slug>` (an agent's Details link here) opens that definition's sheet once the list is in, then leaves the URL.
  const wanted = new URLSearchParams(useSearch()).get("edit");
  useEffect(() => {
    if (!wanted || !list) return;
    const definition = list.find(def => def.slug === wanted);
    if (definition) setEditing({ mode: "edit", definition });
    const params = new URLSearchParams(location.search);
    params.delete("edit");
    const query = params.toString();
    history.replaceState(history.state, "", `${location.pathname}${query ? `?${query}` : ""}${location.hash}`);
    dispatchEvent(new PopStateEvent("popstate"));
  }, [wanted, list]);

  async function remove(definition: Definition) {
    setError(undefined);
    try {
      await api(`/v2/definitions/${encodeURIComponent(definition.slug)}`, { method: "DELETE" });
      await definitionsRes.reload();
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  const newButton = <Button onClick={() => setEditing({ mode: "new" })}><Plus data-icon="inline-start" />New definition</Button>;

  return (
    <>
      <PageHeader
        title="Definitions"
        info="A definition is a saved setup: a model, instructions and tools. Start agents and channels from it instead of repeating the setup in every request."
        docs="definitions"
        docsLabel="Definitions docs"
        description="Saved agent setups (model, instructions and tools) that many agents can share."
        actions={list?.length ? newButton : undefined}
      />
      <ErrorAlert error={definitionsRes.error ?? error} />
      {!list ? (
        definitionsRes.error ? null : <Skeleton className="h-48 w-full" />
      ) : list.length === 0 ? (
        <EmptyState icon={<FileCode />} title="No definitions yet" action={newButton} docs="definitions" docsLabel="Definitions docs">
          Save a model, instructions and tools once, then start any number of agents from it.
        </EmptyState>
      ) : (
        <TableFrame>
          <Table>
            <TableHeader className="max-sm:hidden">
              <TableRow className="hover:bg-transparent">
                <TableHead>Name</TableHead>
                <TableHead>Model</TableHead>
                <TableHead>Tools</TableHead>
                <TableHead>Used by</TableHead>
                <TableHead numeric>Updated</TableHead>
                <TableHead className="w-12"><span className="sr-only">Actions</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.map(definition => {
                const using = users(definition.slug);
                const tools = toolNames(definition.config).length;
                const open = () => setEditing({ mode: "edit", definition });
                return (
                  <TableRow key={definition.slug} className="cursor-pointer" onClick={open}>
                    <TableCell className="max-sm:w-full max-sm:max-w-0 sm:max-w-72">
                      <button
                        type="button"
                        className="group/name focus-visible:ring-ring focus-visible:ring-offset-background block max-w-full min-w-0 cursor-pointer text-left outline-none focus-visible:ring-2 focus-visible:ring-offset-2"
                        onClick={event => {
                          event.stopPropagation();
                          open();
                        }}
                      >
                        <TableName className="underline-offset-4 group-hover/name:underline">{definition.slug}</TableName>
                      </button>
                      <TableMeta className="sm:hidden">
                        {[
                          definition.config.model ?? (definition.config.modelNeedsChoosing ? "Pick a model" : "Account default"),
                          tools ? plural(tools, "tool") : undefined,
                        ].filter(Boolean).join(" · ")}
                      </TableMeta>
                    </TableCell>
                    <TableCell className="max-sm:hidden"><ModelCell config={definition.config} /></TableCell>
                    <TableCell className="max-sm:hidden"><ToolsCell config={definition.config} /></TableCell>
                    <TableCell className="max-sm:hidden">
                      {using ? <UsedByCell agents={using.agents} channels={using.channels} /> : <Skeleton className="h-4 w-16" />}
                    </TableCell>
                    <TableCell numeric className="text-muted-foreground max-sm:hidden"><RelativeTime value={definition.updatedAt} /></TableCell>
                    <TableCell className="text-right">
                      <RowMenu
                        label={`Actions for ${definition.slug}`}
                        items={[
                          { label: "Edit", icon: <Pencil />, onSelect: open },
                          { label: "Suggested evals", icon: <ListChecks />, onSelect: () => navigate(`evals?definitionSlug=${encodeURIComponent(definition.slug)}`) },
                          { label: "Duplicate", icon: <Copy />, onSelect: () => setEditing({ mode: "copy", definition }) },
                          { label: "Delete definition", icon: <Trash2 />, destructive: true, onSelect: () => setDeleting(definition) },
                        ]}
                      />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableFrame>
      )}
      {partial && !!list?.length && (
        <p className="text-muted-foreground mt-3 text-[13px]/5">
          Used by counts your {listedAgents(index.agents ?? []).length.toLocaleString("en-US")} most recently active agents, of{" "}
          {(index.total ?? 0).toLocaleString("en-US")}.
        </p>
      )}
      {editing && (
        <DefinitionSheet
          // A new key remounts the sheet, so "Edit it" opens the edit form with that definition's values.
          key={editing.mode === "new" ? "new" : `${editing.mode}:${editing.definition.slug}`}
          editing={editing}
          definitions={list}
          agents={index.agents && listedAgents(index.agents)}
          usedBy={editing.mode === "edit" ? count(users(editing.definition.slug)) : undefined}
          onClose={() => setEditing(undefined)}
          onSaved={() => void definitionsRes.reload()}
          onEdit={definition => setEditing({ mode: "edit", definition })}
        />
      )}
      <AlertDialog open={!!deleting} onOpenChange={open => { if (!open) setDeleting(undefined); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleting?.slug}?</AlertDialogTitle>
            <AlertDialogDescription>
              Agents made from it keep their setup. Channels that use it fall back to the default model with no tools.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => { if (deleting) void remove(deleting); }}>Delete definition</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
