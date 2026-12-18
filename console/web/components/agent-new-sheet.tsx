import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, Loader2 } from "lucide-react";
import { Advanced } from "@/components/advanced";
import { AgentCode } from "@/components/agent-code";
import { ErrorAlert } from "@/components/common";
import { Disclosure } from "@/components/disclosure";
import { InfoTip } from "@/components/info-tip";
import { ModelCombobox, StarterModelNote } from "@/components/model-combobox";
import { useSheetGuard } from "@/components/sheet-guard";
import { ToolPicker } from "@/components/tool-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { createAgentSnippets, newAgentBody } from "@/lib/agent-code";
import { AGENT_IS, AGENT_PATTERNS } from "@/lib/agents";
import {
  api, ApiError, canonicalApiOrigin, useApi, type AgentSummary, type Billing, type BuiltinSuite, type Definition, type RepoRecord,
} from "@/lib/api";
import { useBillingContext } from "@/lib/billing-context";
import { Link, navigate } from "@/lib/router";
import { useAccountDefault } from "@/lib/default-model";
import { usePreview } from "@/lib/preview";
import { DEFAULT_TOOLS } from "@/lib/tools";
import { cn, sameItems } from "@/lib/utils";

const NONE = "none";

/**
 * Under the new console preview an instance is a session and a definition is an agent, so the sheet makes a session.
 * With the preview off every word stays as it was.
 */
const WORDS = {
  off: {
    title: "New agent", about: `${AGENT_IS} ${AGENT_PATTERNS}`, unsaved: "Your new agent hasn't been created.",
    path: "agents", nameTip: "Your code uses this name to find the agent. In the API it's the agent's", docs: "Agents docs",
    taken: "An agent named", missing: "Give the agent a name.", startFrom: "Start from a definition",
    uses: "Uses this definition's model, instructions and tools.", edit: "Edit definition",
    editHref: (slug: string) => `/console/definitions?edit=${encodeURIComponent(slug)}`,
    customized: "Your changes apply to this agent only.", asIs: "Use the definition as it is",
    repo: "Where the agent keeps its files. Pick an existing one to share files with other agents.",
    noName: "Give the agent a name, and the request that makes it shows here.",
    request: "One request that makes this agent, as the form stands.", prints: "the agent's ID", create: "Create agent",
  },
  on: {
    title: "New session",
    about: "A session is one ongoing conversation with its own memory and files. Make one per job, or one per user or ticket when each needs its own memory.",
    unsaved: "Your new session hasn't been created.",
    path: "sessions", nameTip: "Your code uses this name to find the session. In the API it's the session's", docs: "Sessions docs",
    taken: "A session named", missing: "Give the session a name.", startFrom: "Start from an agent",
    uses: "Uses this agent's model, instructions and tools.", edit: "Edit agent",
    editHref: (slug: string) => `/console/agents/${encodeURIComponent(slug)}`,
    customized: "Your changes apply to this session only.", asIs: "Use the agent as it is",
    repo: "Where the session keeps its files. Pick an existing one to share files with other sessions.",
    noName: "Give the session a name, and the request that makes it shows here.",
    request: "One request that makes this session, as the form stands.", prints: "the session's ID", create: "Create session",
  },
};
type Words = typeof WORDS.off;

/**
 * New agent, in a right sheet (a bottom sheet on phones): Name, an optional definition to start from ("Start blank"
 * without one), then Model, Instructions and Tools (files and web_fetch to begin with), with the repository under
 * "Advanced · repository", and "Create from code" closed at the foot: the request that makes this same agent, kept in
 * step with the form. A name that's taken never overwrites: the agents already loaded are checked as you type, and the
 * API is asked once more right before creating. On success it opens the new agent's chat.
 */
export function NewAgentSheet({ open, onOpenChange, agents, billing, canAddCredit }: {
  billing?: Billing;
  canAddCredit?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The agents the page already loaded, to catch a taken name while typing. */
  agents?: Pick<AgentSummary, "id" | "key">[];
}) {
  const context = useBillingContext();
  const words = WORDS[usePreview() ? "on" : "off"];
  // The form says whether it holds edits: every way out but Create then asks before dropping them.
  const [form, setForm] = useState<FormState>(IDLE);
  const close = () => onOpenChange(false);
  const guard = useSheetGuard(open && form.dirty, close, words.unsaved, { busy: form.busy });
  return (
    <Sheet open={open} onOpenChange={(next, details) => (next ? onOpenChange(true) : guard.onOpenChange(next, details))}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{words.title}</SheetTitle>
          <SheetDescription>{words.about}</SheetDescription>
        </SheetHeader>
        <NewAgentForm
          words={words}
          agents={agents}
          billing={billing ?? context.billing}
          canAddCredit={canAddCredit ?? context.canAddCredit}
          onState={setForm}
          onLeave={guard.release}
          onCancel={() => guard.confirm(close)}
          onCreated={id => {
            guard.release();
            close();
            navigate(`${words.path}/${id}`);
          }}
        />
        {guard.prompt}
      </SheetContent>
    </Sheet>
  );
}

type FormState = { dirty: boolean; busy: boolean };
const IDLE: FormState = { dirty: false, busy: false };

function NewAgentForm({ words, billing, canAddCredit, agents, onState, onLeave, onCancel, onCreated }: {
  words: Words;
  billing?: Billing;
  canAddCredit: boolean;
  agents?: Pick<AgentSummary, "id" | "key">[];
  /** Whether it holds edits, and whether creating is on its way. */
  onState: (state: FormState) => void;
  /** Leaving for a taken name's agent with nothing else typed: nothing to ask about. */
  onLeave: () => void;
  onCancel: () => void;
  onCreated: (id: string) => void;
}) {
  const [key, setKey] = useState("");
  // An agent with this name that the list didn't show, found by the check right before creating.
  const [taken, setTaken] = useState<{ name: string; id: string }>();
  const [missingName, setMissingName] = useState(false);
  const [definition, setDefinition] = useState(NONE);
  const [customize, setCustomize] = useState(false);
  const [model, setModel] = useState("");
  const [instructions, setInstructions] = useState("");
  const [builtins, setBuiltins] = useState<BuiltinSuite[]>(DEFAULT_TOOLS);
  const [repoId, setRepoId] = useState(NONE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // Gone (the sheet closed): a lookup still on its way must not go on to create (#1453).
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  // With no model chosen the agent follows the account default; the field says which model that is today.
  const accountDefault = useAccountDefault();
  const definitions = useApi<{ definitions: Definition[] }>("/v2/definitions");
  const repos = useApi<{ repos: RepoRecord[] }>("/v2/repos");

  // PUT /v2/agents/:key replaces an existing agent's config (it matches an id or a key), so a taken name never creates.
  const name = key.trim();
  const listed = name ? agents?.find(agent => agent.key === name || agent.id === name) : undefined;
  const conflict = listed ? { name, id: listed.id } : taken?.name === name ? taken : undefined;

  // Anything typed or picked is an edit.
  const edited = definition !== NONE || !!model.trim() || !!instructions.trim() || !sameItems(builtins, DEFAULT_TOOLS) || repoId !== NONE;
  const dirty = !!name || edited;
  useEffect(() => onState({ dirty, busy }), [dirty, busy]);
  useEffect(() => () => onState(IDLE), []);

  const chosen = definition === NONE ? undefined : definitions.data?.definitions.find(def => def.slug === definition);
  // With a definition, the agent takes its model, instructions and tools unless you customize them here.
  const ownSetup = definition === NONE || customize;
  // What Create agent sends, and what "Create from code" shows.
  const body = newAgentBody({
    definition: definition === NONE ? undefined : definition,
    ownSetup,
    model,
    instructions,
    builtins,
    repoId: repoId === NONE ? undefined : repoId,
  });

  function pickDefinition(slug: string) {
    setDefinition(slug);
    setCustomize(false);
    if (slug === NONE) {
      setModel("");
      setInstructions("");
      setBuiltins(DEFAULT_TOOLS);
    }
  }

  function startCustomizing() {
    const config = chosen?.config ?? {};
    setModel(config.model ?? "");
    setInstructions(config.instructions ?? "");
    setBuiltins(config.builtins ?? DEFAULT_TOOLS);
    setCustomize(true);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!name) {
      setMissingName(true);
      return;
    }
    if (conflict) return;
    setBusy(true);
    setError(undefined);
    try {
      const path = `/v2/agents/${encodeURIComponent(name)}`;
      try {
        const existing = await api<{ id: string }>(path);
        if (mounted.current) setTaken({ name, id: existing.id });
        return;
      } catch (caught) {
        if (!(caught instanceof ApiError && caught.status === 404)) throw caught;
      }
      if (!mounted.current) return;
      const created = await api<{ id: string }>(path, { method: "PUT", body });
      onCreated(created.id);
    } catch (caught) {
      if (mounted.current) setError((caught as Error).message);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const nameNote = conflict ? "agent-name-taken" : missingName && !name ? "agent-name-missing" : undefined;

  return (
    <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col">
      <SheetBody>
        <ErrorAlert error={error} className="mb-0" />
        <div className="grid gap-2">
          <div className="flex items-center gap-1">
            <Label htmlFor="agent-name">Name</Label>
            <InfoTip label="About the name" docs="concepts" docsLabel={words.docs}>
              {words.nameTip} <code>key</code>.
            </InfoTip>
          </div>
          <Input
            id="agent-name"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            placeholder="e.g. support-triage or ticket-123"
            className="font-mono"
            value={key}
            aria-invalid={nameNote ? true : undefined}
            aria-describedby={nameNote}
            onChange={event => {
              setKey(event.target.value);
              setMissingName(false);
            }}
          />
          {conflict ? (
            <p id="agent-name-taken" role="alert" className="text-destructive text-[13px]/5">
              {words.taken} {conflict.name} already exists.{" "}
              <Link
                to={`${words.path}/${conflict.id}`}
                className="text-foreground font-medium underline underline-offset-4"
                onClick={() => { if (!edited) onLeave(); }}
              >
                Open it
              </Link>
            </p>
          ) : missingName && !name ? (
            <p id="agent-name-missing" role="alert" className="text-destructive text-[13px]/5">{words.missing}</p>
          ) : null}
        </div>

        {(definition !== NONE || !!definitions.data?.definitions.length) && <div className="grid grid-cols-[minmax(0,1fr)] gap-2">
          <Label htmlFor="agent-definition" optional>{words.startFrom}</Label>
          <Select value={definition} onValueChange={value => pickDefinition(String(value))}>
            <SelectTrigger id="agent-definition" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>Start blank</SelectItem>
              {definitions.data?.definitions.map(def => (
                <SelectItem key={def.slug} value={def.slug}><span className="font-mono">{def.slug}</span></SelectItem>
              ))}
            </SelectContent>
          </Select>
          {definition !== NONE && !customize && (
            <div className="bg-card flex items-start justify-between gap-3 border px-3 py-2.5">
              <div className="min-w-0">
                <p className="text-[13px]/5">{words.uses}</p>
                <p className="text-muted-foreground text-[13px]/5 break-words">
                  {chosen?.config.model ? <span className="font-mono text-xs">{chosen.config.model}</span> : "Account default"}
                  {" · "}
                  <span className="whitespace-nowrap">{toolCount(chosen?.config.builtins?.length ?? 0)}</span>
                  {" · "}
                  {/* A new tab, so the agent you're making stays as you left it. */}
                  <a
                    href={words.editHref(definition)}
                    target="_blank"
                    rel="noreferrer"
                    className="text-foreground inline-flex items-center gap-0.5 whitespace-nowrap underline underline-offset-4"
                  >
                    {words.edit}
                    <ArrowUpRight className="size-3.5" aria-hidden="true" />
                    <span className="sr-only"> (opens in a new tab)</span>
                  </a>
                </p>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={startCustomizing}>Customize</Button>
            </div>
          )}
          {definition !== NONE && customize && (
            <p className="text-muted-foreground text-[13px]/5">
              {words.customized}{" "}
              <button type="button" className="text-foreground cursor-pointer font-medium underline underline-offset-4" onClick={() => setCustomize(false)}>
                {words.asIs}
              </button>
            </p>
          )}
        </div>}

        {ownSetup && (
          <>
            <div className="grid gap-2">
              <Label htmlFor="agent-model">Model</Label>
              <ModelCombobox
                id="agent-model"
                billing={billing}
                canAddCredit={canAddCredit}
                uncoveredNote={<StarterModelNote billing={billing} canAddCredit={canAddCredit} after="creating" />}
                value={model}
                onChange={setModel}
                defaultOption={{ label: "Account default", model: accountDefault, value: "" }}
              />
              {!model && <p className="text-muted-foreground text-xs/4">Changes when you change the account default.</p>}
            </div>
            <div className="grid gap-2">
              <Label htmlFor="agent-instructions" optional>Instructions</Label>
              <Textarea
                id="agent-instructions"
                rows={4}
                placeholder="You are a concise, helpful assistant."
                value={instructions}
                onChange={event => setInstructions(event.target.value)}
              />
            </div>
            <div className="grid gap-2">
              <span className="text-[13px]/5 font-medium">Tools</span>
              <ToolPicker value={builtins} onChange={setBuiltins} />
            </div>
          </>
        )}

        <Advanced contents="repository">
          <div className="grid gap-2">
            <Label htmlFor="agent-repo">Repository</Label>
            <Select value={repoId} onValueChange={value => setRepoId(String(value))}>
              <SelectTrigger id="agent-repo" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>A new one, made when it first saves a file</SelectItem>
                {repos.data?.repos.map(repo => (
                  <SelectItem key={repo.repoId} value={repo.repoId}><span className="font-mono">{repo.name}</span></SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-muted-foreground text-xs/4">{words.repo}</p>
          </div>
        </Advanced>

        <Disclosure title="Create from code" meta="curl, TypeScript, Python" reveal>
          {/* The request is a PUT, which replaces a taken name's setup: it shows only for a name that's free. */}
          {!name ? (
            <p className="text-muted-foreground text-[13px]/5">{words.noName}</p>
          ) : conflict ? (
            <p className="text-muted-foreground text-[13px]/5">
              This request would replace {conflict.name}'s setup, so it shows once the name is free.
            </p>
          ) : (
            <>
              <p className="text-muted-foreground text-[13px]/5">{words.request}</p>
              <AgentCode code={createAgentSnippets(canonicalApiOrigin(), name, body)} prints={words.prints} />
            </>
          )}
        </Disclosure>
      </SheetBody>
      <SheetFooter>
        {/* Creating can't be cancelled: the agent may already exist when it answers. */}
        <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>Cancel</Button>
        <Button type="submit" disabled={busy || !!conflict} className={cn(busy && "cursor-progress")}>
          {busy && <Loader2 className="animate-spin" data-icon="inline-start" />}
          {words.create}
        </Button>
      </SheetFooter>
    </form>
  );
}

export const toolCount = (n: number) => (n === 1 ? "1 tool" : `${n} tools`);
