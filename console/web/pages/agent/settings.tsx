import { elicitation } from "@/lib/elicitation";
import { useModelCatalog } from "@/lib/client/models";
import { RunLimitFields } from "@/components/run-limits";
import { SandboxSize } from "@/components/sandbox-size";
import { WebProviderPicker } from "@/components/web-providers";
import { useEffect, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { Check, ChevronRight, Loader2 } from "lucide-react";
import { CopyButton } from "@/components/common";
import { InfoTip } from "@/components/info-tip";
import { ModelCombobox } from "@/components/model-combobox";
import { ToolPicker } from "@/components/tool-picker";
import { CredentialFields, McpCredential } from "@/components/credential-fields";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { InlineLink } from "@/components/obs/inline-link";
import { getAgent } from "@/lib/client/agents";
import { useRead } from "@/lib/client/request";
import { EmptyCell } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { ApiError, useApi, type AccountSettings, type AgentDetail } from "@/lib/api";
import { agentPath } from "@/lib/config-changes";
import { FOLLOW_DEFAULT, modelForDraft, useAccountDefault } from "@/lib/default-model";
import { formatDate } from "@/lib/format";
import { providerName } from "@/lib/providers";
import { Link } from "@/lib/router";
import { unlistedTools } from "@/lib/tools";
import { branchName, cn } from "@/lib/utils";
import {
  draftAfterSave, draftEdits, saveAgentSettings, withBearer,
  type SettingsDraft, type SettingsField,
} from "./settings-save";

const amountText = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(2));

/** Where the session's setup came from. Link to the agent's page, or say plainly that it's gone. */
function StartedFrom({ slug }: { slug: string }) {
  const source = useRead(getAgent, slug);
  const gone = source.error?.status === 404;
  const name = <span className="font-mono">{slug}</span>;
  return (
    <p className="text-muted-foreground text-[13px]/5">
      Started from the{" "}
      {gone ? name : <InlineLink to={agentPath(slug)}>{name}</InlineLink>}{" "}
      {gone ? "agent (deleted). Changes here apply to this session only."
        : "agent. Changes here apply to this session only."}
    </p>
  );
}

/**
 * The agent's own settings: what it's told, which model answers, what tools it has and how much its helper agents
 * may spend. One Save bar for all of them. Then the facts that don't change here, and the Danger zone.
 */
export function AgentSettings({ agent, sessionConfig, draft, onDraftChange, onSaved, onClear, onDelete }: {
  agent: AgentDetail;
  sessionConfig?: boolean;
  draft: SettingsDraft;
  /** The agent page's state setter: saves reconcile against the latest draft, not the one they started from. */
  onDraftChange: Dispatch<SetStateAction<SettingsDraft>>;
  onSaved: () => Promise<unknown>;
  onClear: () => void;
  onDelete: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const account = useApi<AccountSettings>("/v2/settings");
  const accountDefault = useAccountDefault();
  // An agent in a model key set calls providers with that set's keys only: its picker shows what the set can run, and
  // the account default isn't offered when the set has no key for it.
  const scope = agent.keyScope ?? null;
  const { data: scopedModels, error: catalogError } = useModelCatalog({ include: "unavailable", keyScope: scope || undefined }, !!scope);
  const awaitingScope = !!scope && !scopedModels;
  const defaultInScope = scope && accountDefault ? scopedModels?.find(entry => entry.id === accountDefault) : undefined;
  const defaultBlocked = !!defaultInScope && !defaultInScope.available;
  const blockedProvider = accountDefault ? providerName(accountDefault.split("/")[0] ?? "") : "";
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 4_000);
    return () => clearTimeout(timer);
  }, [saved]);

  const set = (patch: SettingsDraft) => {
    onDraftChange(current => ({ ...current, ...patch }));
    setError(undefined);
    setSaved(false);
  };

  const instructions = draft.instructions ?? agent.instructions;
  const model = draft.model ?? modelForDraft(agent.model);
  const builtins = draft.builtins ?? agent.builtins;
  const spendLimit = draft.spendLimit ?? amountText(agent.spendLimitUsd);

  const { changed, problems } = draftEdits(agent, draft);
  const invalid = !!problems.model || !!problems.spendLimit || !!problems.runLimits || problems.sandbox;
  const dirty = Object.keys(changed).length > 0 || invalid;
  // The model and spend limit only change between runs; the API refuses while one is active.
  const waiting = agent.lastRun?.status === "input_required";
  // What the run waits on: an approval unless every open input is a question, or a sign-in (perhaps someone else's).
  const asks = agent.lastRun?.inputs?.filter(input => input.status === "pending") ?? [];
  const waitsOn = asks.length > 0 && asks.every(input => input.kind === "question")
    ? asks.some(input => elicitation(input.prompt)?.mode === "url") ? "a sign-in" : "your answer" : "your approval";
  const busy = agent.status === "running" || waiting;
  const waitForRun = busy && (changed.model !== undefined || changed.spendLimitUsd !== undefined);

  async function save() {
    if (!dirty || invalid || waitForRun) return;
    setSaving(true);
    setError(undefined);
    const submitted = { ...draft };
    try {
      const result = await saveAgentSettings(agent, changed, undefined, sessionConfig);
      if (result.saved.length) await onSaved();
      onDraftChange(current => draftAfterSave(current, submitted, result.saved));
      if (result.failed) setError(failureText(agent, result.saved, result.failed.error));
      else setSaved(true);
    } finally {
      setSaving(false);
    }
  }

  const extras = connectedExtras(agent);
  const attachments = draft.credentials ?? agent.credentials ?? [];
  const servers = draft.mcpServers ?? agent.mcpServers;

  return (
    <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <form
          className="grid min-w-0 gap-4 xl:col-start-1"
          onSubmit={event => {
            event.preventDefault();
            void save();
          }}
        >
          {agent.definition && <StartedFrom slug={agent.definition} />}

          <Section title="Instructions" description="What the agent is told before every run: its job, its tone, what to avoid." htmlFor="settings-instructions">
            <Textarea
              id="settings-instructions"
              rows={8}
              className="min-h-40 text-sm/6 md:text-sm/6"
              placeholder="You are a concise, helpful assistant."
              value={instructions}
              onChange={event => set({ instructions: event.target.value })}
            />
          </Section>

          <Section title="Model" description="Which model answers. It can change between runs, not during one." htmlFor="settings-model">
            <div className="max-w-md">
              <ModelCombobox
                id="settings-model"
                value={model}
                onChange={value => set({ model: value })}
                models={scope ? scopedModels ?? [] : undefined}
                disabled={awaitingScope}
                defaultOption={{
                  label: "Account default",
                  model: accountDefault,
                  value: FOLLOW_DEFAULT,
                  ...(defaultBlocked && model !== FOLLOW_DEFAULT ? { disabled: true, note: `Needs a ${blockedProvider} key in ${scope}` } : {}),
                }}
                placeholder="Pick a model"
                clearable={false}
                aria-invalid={problems.model ? true : undefined}
              />
            </div>
            {awaitingScope ? (
              <p role={catalogError ? "alert" : "status"} className="text-muted-foreground mt-2 text-xs/4">
                {catalogError ? `Could not load models for ${scope}.` : "Loading models…"}
              </p>
            ) : problems.model ? (
              <p role="alert" className="text-destructive mt-2 text-xs/4">{problems.model}</p>
            ) : model === FOLLOW_DEFAULT && defaultBlocked ? (
              <p className="text-foreground mt-2 text-xs/4">
                Follows the account default, but its model key set <span className="font-mono">{scope}</span> has no {blockedProvider} key,
                so its runs fail. Pick a model it can run, or add the key in{" "}
                <Link to="models" className="underline underline-offset-4">Models</Link>.
              </p>
            ) : model === FOLLOW_DEFAULT ? (
              <p className="text-muted-foreground mt-2 text-xs/4">
                Follows the account default. Change it in{" "}
                <Link to="models" className="text-foreground underline underline-offset-4">Models</Link>.
              </p>
            ) : defaultBlocked ? (
              // Not offered: it would be refused.
              <p className="text-muted-foreground mt-2 text-xs/4">
                Has a model of its own. Its model key set <span className="font-mono">{scope}</span> has no {blockedProvider} key, so it
                can't use the account default (<span className="font-mono">{accountDefault}</span>).
              </p>
            ) : (
              // A quiet way back to the default for an agent with a model of its own.
              <p className="text-muted-foreground mt-2 flex flex-wrap items-center gap-x-1.5 text-xs/4">
                Has a model of its own.
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="text-foreground h-auto min-h-6 px-0 text-xs/4 underline"
                  aria-label={accountDefault ? `Use account default (${accountDefault})` : "Use account default"}
                  onClick={() => set({ model: FOLLOW_DEFAULT })}
                >
                  Use account default{accountDefault && <span className="text-muted-foreground font-mono">({accountDefault})</span>}
                </Button>
              </p>
            )}
          </Section>

          <Section title="Tools" description="What the agent can do while it works.">
            <WebProviderPicker agent value={draft.webProviders === undefined ? agent.webProviders : draft.webProviders}
              onChange={webProviders => set({ webProviders })} />
            <p className="mb-3 text-sm text-muted-foreground">Connected providers enable web tools automatically. An account-wide disable always applies.</p>
            {agent.builtinTools && (
              <p className="mb-3 break-words text-sm">
                The builtinTools allowlist limits the selected suites to {agent.builtinTools.join(", ") || "no tools"}.
                {" "}Set builtinTools to null via the API or MCP to clear it.
              </p>
            )}
            <ToolPicker value={builtins} onChange={next => set({ builtins: next })} />
            {extras.length > 0 && (
              <div className="mt-4">
                <div className="flex items-center gap-1">
                  <p className="text-[13px]/5 font-medium">Also connected</p>
                  <InfoTip label="About tools set from code" docs="tools" docsLabel="Tools docs">
                    {sessionConfig ? "Edit custom tools and MCP servers with camelrun v3 sessions config." : "These come from the agent's config in the API."}
                    {" "}You can change MCP bearer credentials below.
                  </InfoTip>
                </div>
                <ul className="mt-2 divide-y border">
                  {extras.map(extra => (
                    <li key={`${extra.kind}:${extra.name}`} className="flex min-w-0 items-baseline gap-3 px-3 py-2.5">
                      <span className="text-foreground shrink-0 font-mono text-[13px]/5">{extra.name}</span>
                      <span className="text-muted-foreground min-w-0 truncate text-[13px]/5">{extra.detail}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </Section>

          <Section title="Credentials" description="These apply to this agent. Inherited credentials come from its definition.">
            <div className="grid gap-3">
              <CredentialFields value={attachments} onChange={credentials => set({ credentials })} />
              {servers.map(server => {
                const original = agent.mcpServers.find(s => s.name === server.name && s.url === server.url);
                if (!original || server.auth?.type === "runtime" || "vaultOAuth" in server || "vaultWag" in server) return null;
                const headers = Object.keys(original.headers ?? {}).map(key => key.toLowerCase());
                if (headers.includes("host")) return null;
                return <McpCredential key={server.name} name={server.name} attachments={attachments} value={server.auth?.credential ?? ""}
                  replacesHeader={headers.includes("authorization")}
                  onChange={key => set({ mcpServers: servers.map(s => s === server ? withBearer(original, key) : s) })} />;
              })}
            </div>
          </Section>

          <Section title="Workspace" description="Choose the resources available to commands in this session.">
            <SandboxSize saved={agent.sandbox} draft={draft.sandbox} onChange={sandbox => set({ sandbox })} />
          </Section>

          <Section title="Run limits" description="For this agent’s own runs. Leave a field blank to inherit the account default or type unlimited to disable that limit.">
            <RunLimitFields saved={agent.runLimits} inherited={account.data?.runLimits} draft={draft.runLimits}
              errors={problems.runLimits} onChange={runLimits => set({ runLimits })} />
            {account.error && <p className="mt-2 text-sm text-muted-foreground">Account defaults unavailable. Hints show platform defaults.</p>}
          </Section>

          <Card className="gap-0 py-0">
            <Collapsible open={advancedOpen || !!problems.spendLimit} onOpenChange={setAdvancedOpen}>
              <CollapsibleTrigger className="group/advanced hover:bg-muted/40 focus-visible:ring-ring flex w-full cursor-pointer items-center gap-2 px-5 py-4 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset">
                <ChevronRight className="text-muted-foreground size-4 shrink-0 transition-transform duration-150 group-data-panel-open/advanced:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
                <span className="text-[15px]/[22px] font-semibold">Advanced</span>
                <span className="text-muted-foreground min-w-0 truncate text-[13px]/5">
                  · helper agent spend limit{!advancedOpen && draft.spendLimit !== undefined && ", edited"}
                </span>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div className="grid gap-2 border-t px-5 py-5">
                  <div className="flex items-center gap-1">
                    <label htmlFor="settings-spend" className="text-[13px]/5 font-medium">Helper agent spend limit</label>
                    {/* The agent's spendLimitUsd caps each run it starts on a helper (delegate, spawn_agent, send_message). */}
                    <InfoTip label="About the helper agent spend limit" docs="tools" docsLabel="Tools docs">
                      With the <code>delegate</code> tool, this agent hands parts of a task to helper agents. Each task it hands
                      over stops once it has spent this much. It doesn't cap this agent's own runs: pass <code>spendLimitUsd</code> when
                      you start one.
                    </InfoTip>
                  </div>
                  <div className="relative w-36">
                    <span aria-hidden="true" className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 font-mono text-[13px]">$</span>
                    <Input
                      id="settings-spend"
                      inputMode="decimal"
                      autoComplete="off"
                      className="pl-6 font-mono tabular-nums"
                      value={spendLimit}
                      aria-invalid={problems.spendLimit ? true : undefined}
                      onChange={event => set({ spendLimit: event.target.value })}
                    />
                  </div>
                  {problems.spendLimit && <p role="alert" className="text-destructive text-xs/4">{problems.spendLimit}</p>}
                  {!problems.spendLimit && !builtins.includes("delegate") && (
                    <p className="text-muted-foreground text-xs/4">
                      It starts helper agents only with the <span className="font-mono">delegate</span> tool, which is off.
                    </p>
                  )}
                </div>
              </CollapsibleContent>
            </Collapsible>
          </Card>

          {/* While the coding-tool card shows, the bar rises above it (`--nudge-room`). Below xl the bar runs the column's
              width, to the edge the card ends on; from xl the card sits under Details instead. */}
          {(dirty || saved || error) && (
            <div className="bg-background/95 supports-backdrop-filter:bg-background/80 sticky bottom-0 z-10 -mx-4 border-t px-4 py-3 backdrop-blur max-xl:bottom-[var(--nudge-room,0px)] md:mx-0 md:border md:px-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                <p role="status" className={cn("flex-1 text-[13px]/5", error && "text-destructive")}>
                  {error
                    ?? (waitForRun
                      ? waiting
                        ? <>The model and helper agent spend limit can only change between runs. Save comes back when this run ends. It's waiting for {waitsOn} in <Link to={`sessions/${agent.id}`} className="font-medium underline underline-offset-4">Chat</Link>.</>
                        : `${agent.key} is running. The model and helper agent spend limit can only change between runs; Save comes back when this run ends.`
                      : invalid
                        ? "Fix the field marked above to save."
                        : dirty
                          ? "Unsaved changes"
                          : <span className="inline-flex items-center gap-1.5"><Check className="size-4" aria-hidden="true" />Saved. Changes apply from the next run.</span>)}
                </p>
                {dirty && (
                  <div className="flex gap-2 max-sm:*:flex-1">
                    <Button type="button" variant="outline" disabled={saving} onClick={() => { onDraftChange({}); setError(undefined); }}>
                      Discard
                    </Button>
                    <Button type="submit" disabled={saving || invalid || waitForRun}>
                      {saving && <Loader2 className="animate-spin" data-icon="inline-start" />}
                      Save changes
                    </Button>
                  </div>
                )}
              </div>
            </div>
          )}
        </form>

        {/* What the page doesn't already say: the name is the title and the definition is linked above, so neither repeats. */}
        <Card className="min-w-0 xl:sticky xl:top-8 xl:col-start-2 xl:row-span-2 xl:row-start-1 xl:self-start">
          <CardHeader>
            <CardTitle>Details</CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="grid gap-3.5 text-[13px]/5">
              <Detail label="Agent ID" info="Your code can reach the agent by this ID or by its name.">
                <span className="flex min-w-0 items-center gap-0.5">
                  <span className="truncate font-mono text-xs/5">{middle(agent.id)}</span>
                  <CopyButton value={agent.id} label="Copy agent ID" className="-my-1" />
                </span>
              </Detail>
              {/* A channel's agent is titled by its channel and conversation: its name, which code uses, is only here. */}
              {agent.key.startsWith("ch_") && (
                <Detail label="Name" info="Your code reaches the agent by this name.">
                  <span className="flex min-w-0 items-center gap-0.5">
                    <span className="truncate font-mono text-xs/5">{agent.key}</span>
                    <CopyButton value={agent.key} label="Copy name" className="-my-1" />
                  </span>
                </Detail>
              )}
              <Detail label="Repository">
                {agent.repoId ? (
                  <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
                    <Link to={`sessions/${agent.id}/files`} className="underline underline-offset-4">Open files</Link>
                    <span className="text-muted-foreground font-mono text-xs/5">{branchName(agent.branch || "refs/heads/main")}</span>
                  </span>
                ) : <EmptyCell label="None yet" />}
              </Detail>
              {agent.keyScope && (
                <Detail label="Model key set" info="Model calls use the provider keys saved under this model key set. Change it from your code.">
                  <span className="font-mono text-xs/5">{agent.keyScope}</span>
                </Detail>
              )}
              <Detail label="While running" info="Messages sent while the agent is running wait for that run to end. Then each gets a run of its own, or the waiting ones run together as one. Change it from your code.">
                {queueText(agent.queue)}
              </Detail>
              <Detail label="Messages">{agent.messageCount.toLocaleString("en-US")}</Detail>
              <Detail label="Created">{formatDate(agent.createdAt)}</Detail>
            </dl>
          </CardContent>
        </Card>

        <Card className="min-w-0 xl:col-start-1">
          <CardHeader>
            <CardTitle>Danger zone</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-0 divide-y p-0">
            <DangerRow title="Clear conversation" description="Deletes every message, so the next run starts fresh. Files, settings and schedules stay.">
              <Button variant="outline" onClick={onClear}>Clear conversation</Button>
            </DangerRow>
            <DangerRow title="Delete agent" description="Deletes the agent with its conversation, runs and schedules. Its repository stays.">
              <Button variant="destructive" onClick={onDelete}>Delete agent</Button>
            </DangerRow>
          </CardContent>
        </Card>

    </div>
  );
}

function Section({ title, description, htmlFor, info, children }: {
  title: string;
  description: string;
  htmlFor?: string;
  info?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-1">
          <CardTitle>{htmlFor ? <label htmlFor={htmlFor}>{title}</label> : title}</CardTitle>
          {info && <InfoTip label={`About ${title.toLowerCase()}`}>{info}</InfoTip>}
        </div>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

function DangerRow({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 px-5 py-4 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <p className="text-[13px]/5 font-medium">{title}</p>
        <p className="text-muted-foreground text-[13px]/5">{description}</p>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function Detail({ label, info, children }: { label: string; info?: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7.5rem_minmax(0,1fr)] items-baseline gap-3">
      <dt className="text-muted-foreground flex items-center gap-0.5">
        {label}
        {info && <InfoTip label={`About ${label.toLowerCase()}`} className="-my-1">{info}</InfoTip>}
      </dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

/**
 * What happens to messages sent while the agent runs (its `queue`): each waits for a run of its own, or the waiting
 * ones run as one. A batching agent first gathers for its window, which the agent holds to 5 seconds at most.
 */
export function queueText(queue: AgentDetail["queue"]): string {
  if (queue.mode !== "batch") return "New messages wait, one run each";
  const ms = Math.min(queue.windowMs, 5_000);
  const window = ms >= 1000 ? `${Math.round(ms / 100) / 10}s` : `${ms}ms`;
  return `New messages wait, then run as one${ms > 0 ? `, gathered for ${window}` : ""}`;
}

/** A long id with its middle left out ("agt_22ec…48735"); the copy button copies all of it. */
const middle = (id: string) => (id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-5)}` : id);

/** Tools the form can't change: custom tools, MCP servers, and built-ins the console doesn't list. */
function connectedExtras(agent: AgentDetail) {
  const host = (url: string) => {
    try {
      return new URL(url).host;
    } catch {
      return "";
    }
  };
  return [
    ...agent.mcpServers.map(server => ({ kind: "mcp", name: server.name, detail: `MCP server${host(server.url) ? ` · ${host(server.url)}` : ""}` })),
    ...agent.tools.map(tool => ({ kind: "tool", name: tool.name, detail: tool.description || "Custom tool" })),
    ...unlistedTools(agent.builtins).map(name => ({ kind: "builtin", name, detail: "Built-in tool" })),
  ];
}

/** Why a save stopped, in plain words, and what did save before it. */
function failureText(agent: AgentDetail, saved: SettingsField[], error: Error) {
  const names: Record<SettingsField, string> = { sandbox: "the sandbox size", credentials: "the credentials", mcpServers: "the MCP servers", runLimits: "the run limits", model: "the model", spendLimitUsd: "the helper agent spend limit", instructions: "the instructions", builtins: "the tools", webProviders: "the web providers" };
  const before = saved.length ? `Saved ${saved.map(field => names[field]).join(" and ")}. ` : "";
  const code = error instanceof ApiError ? error.code : undefined;
  const status = error instanceof ApiError ? error.status : undefined;
  const why = code === "agent_busy"
    ? `${agent.key} has a run in progress, so the rest didn't save. Try again when it ends.`
    : code === "model_changed" || code === "spend_limit_changed"
      ? "Someone changed this agent while you were editing. Discard, check the new values, and try again."
      : status === 404
        ? "This agent no longer exists."
        : error.message;
  return before + why;
}
