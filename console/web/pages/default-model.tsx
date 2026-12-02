import { useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, Check, ChevronRight, Loader2 } from "lucide-react";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Skeleton } from "@/components/ui/skeleton";
import { RefLink } from "@/components/ui/table";
import { InfoTip } from "@/components/info-tip";
import { ModelCombobox } from "@/components/model-combobox";
import { SettingsSection } from "@/components/settings-section";
import { api, ApiError, useApi, type AccountSettings, type AgentList, type AgentSummary, type Me, type Model } from "@/lib/api";
import { FOLLOW_DEFAULT, followsDefault } from "@/lib/default-model";
import { Link } from "@/lib/router";
import { providerName } from "@/lib/providers";
import { cn } from "@/lib/utils";

/** Agents switched at once by the bulk switch. */
const PARALLEL = 4;

const agents = (n: number) => (n === 1 ? "1 agent" : `${n} agents`);
const providerOf = (model: string) => model.split("/")[0] ?? "";
/** A model id in running text: mono, never broken inside. */
const Id = ({ children }: { children: string }) => <span className="font-mono text-xs whitespace-nowrap">{children}</span>;

interface SwitchResult {
  switched: number;
  busy: AgentSummary[];
  failed: { agent: AgentSummary; message: string }[];
}

/**
 * Settings › Models: the account default. New agents use it, and so do agents that follow it (`camelrun/default`);
 * agents with a model of their own keep theirs, and the line under the picker offers to switch them, behind a confirm
 * that says how many (not those in a model key set, whose keys may not cover it). With none set it is the platform
 * default. A change applies from each agent's next run. A default that can't run says why and what fixes it, and
 * nothing offers to move more agents onto it. An account whose runtime hasn't updated yet can't set one, and says so.
 */
export function DefaultModelSection({ ownKeys, onAddKey }: {
  /** Providers the account has its own key for: starter credit doesn't matter for them. */
  ownKeys: Set<string>;
  onAddKey: (provider: string) => void;
}) {
  const settingsRes = useApi<AccountSettings>("/v2/settings");
  const agentsRes = useApi<AgentList>("/v2/agents");
  const me = useApi<Me>("/v2/me").data;
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<SwitchResult>();

  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 4_000);
    return () => clearTimeout(timer);
  }, [saved]);

  const settings = settingsRes.data;
  // An account object from before the setting (503), or a server without the route (404): nothing to set yet.
  const notYet = !settings && (settingsRes.error?.status === 503 || settingsRes.error?.status === 404);
  const current = settings?.defaultModel ?? "";
  const value = draft ?? current;
  const dirty = draft !== undefined && draft !== current;
  const list = agentsRes.data?.agents ?? [];
  const following = list.filter(agent => followsDefault(agent.model)).length;
  const own = list.filter(agent => !followsDefault(agent.model));
  // An agent in a model key set calls providers with that set's keys only, which may not cover the default: it's
  // switched from its own settings, not in bulk.
  const pinned = own.filter(agent => !agent.keyScope);
  const scoped = own.filter(agent => agent.keyScope);
  // Starter credit pays for one model; another needs credit or the account's own key for its provider.
  const starterOnly = !!me && me.balanceUsd <= 0 && (me.starterCreditUsd ?? 0) > 0 && !!me.starterCreditModel;
  const starterBlocked = starterOnly && !!value && value !== me?.starterCreditModel && !ownKeys.has(providerOf(value));
  const cannotRun = !!settings && !dirty && settings.defaultModelAvailable === false;
  const target = value || settings?.platformDefaultModel || "";

  async function save() {
    setSaving(true);
    setError(undefined);
    try {
      await api<AccountSettings>("/v2/settings", { method: "PATCH", body: { defaultModel: value || null } });
      await settingsRes.reload();
      setDraft(undefined);
      setSaved(true);
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsSection
      title={
        <span className="inline-flex items-center gap-1">
          Account default
          <InfoTip label="About the account default" docs="models-and-keys">
            <p>API runs that don't name a model use it too. Decisions keep their own model.</p>
            <p>A change applies from each agent's next run. A run under way keeps its model.</p>
          </InfoTip>
        </span>
      }
      description="New agents use it, and so do agents that follow it. Agents with a model of their own keep theirs."
    >
      <Card className="gap-0 py-0">
        {notYet ? (
          <p className="text-muted-foreground px-5 py-4 text-[13px]/5">
            You can choose one here once your account finishes updating, within a day.
            {me?.defaultModel && <> Until then, agents that follow the default use <span className="text-foreground"><Id>{me.defaultModel}</Id></span>.</>}
          </p>
        ) : !settings && settingsRes.error ? (
          <p role="alert" className="text-destructive px-5 py-4 text-[13px]/5">The account default didn't load. {settingsRes.error.message}</p>
        ) : !settings ? (
          <div className="px-5 py-4"><Skeleton className="h-8 w-full max-w-md" /></div>
        ) : (
          <>
            <div className="grid gap-2 px-5 py-4">
              {/* Phones: picker, what the change does, then the buttons. Wider: picker and buttons, the words under. */}
              <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                <ModelCombobox
                  className="sm:max-w-md"
                  aria-label="Account default"
                  value={value}
                  clearable={false}
                  onChange={next => {
                    setDraft(next);
                    setError(undefined);
                    setSaved(false);
                  }}
                  defaultOption={{ label: "Platform default", model: settings.platformDefaultModel, value: "" }}
                />
                {dirty && (
                  <div className="flex gap-2 max-sm:order-last max-sm:*:flex-1">
                    <Button variant="outline" disabled={saving} onClick={() => { setDraft(undefined); setError(undefined); }}>Cancel</Button>
                    <Button disabled={saving} onClick={() => void save()}>
                      {saving && <Loader2 className="animate-spin" data-icon="inline-start" />}
                      Save
                    </Button>
                  </div>
                )}
                {(error || dirty || saved) && (
                  <p role={error ? "alert" : "status"} className={cn("text-xs/4 sm:order-last sm:basis-full", error ? "text-destructive" : "text-muted-foreground")}>
                    {statusText({ error, dirty, saved, following, target })}
                  </p>
                )}
              </div>
              {cannotRun && (
                <Warning action={needsKey(settings.defaultModelUnavailableReason)
                  ? <Button variant="outline" size="sm" onClick={() => onAddKey(providerOf(current || settings.effectiveDefaultModel))}>Add {providerName(providerOf(current || settings.effectiveDefaultModel))} key</Button>
                  : undefined}>
                  {unavailableText(current || settings.effectiveDefaultModel, settings.defaultModelUnavailableReason)}
                </Warning>
              )}
              {!cannotRun && starterBlocked && (
                <Warning action={<Button variant="outline" size="sm" render={<Link to="settings/billing" />}>Add credit</Button>}>
                  Your starter credit only pays for <Id>{me!.starterCreditModel!}</Id>. Agents that follow the default can't run on <Id>{value}</Id> until you add credit or a key.
                </Warning>
              )}
            </div>
            {/* Nothing offers to move more agents onto a default that can't run, or while a change is unsaved. */}
            {!dirty && !cannotRun && !starterBlocked && (own.length > 0 || result) && (
              <div className="flex flex-col gap-2 border-t px-5 py-3 sm:flex-row sm:items-center sm:justify-between">
                {result ? <SwitchResultLine result={result} /> : (
                  <p className="text-muted-foreground text-[13px]/5">
                    {own.length === 1 ? "1 agent has a model of its own." : `${own.length} agents have a model of their own.`}
                    {scoped.length > 0 && pinned.length > 0 && ` ${pinned.length} can switch.`}
                    {pinned.length === 0 && ` ${own.length === 1 ? "It uses" : "They use"} a model key set: switch ${own.length === 1 ? "it" : "them"} from ${own.length === 1 ? "its" : "their"} settings.`}
                  </p>
                )}
                {pinned.length > 0 && (
                  <Button variant="outline" size="sm" className="shrink-0" onClick={() => { setResult(undefined); setConfirming(true); }}>
                    {pinned.length === 1 && own.length === 1 ? "Switch it to the default" : `Switch ${pinned.length} to the default`}
                  </Button>
                )}
              </div>
            )}
          </>
        )}
      </Card>
      {confirming && settings && (
        <SwitchDialog
          pinned={pinned}
          scoped={scoped}
          target={settings.effectiveDefaultModel}
          onClose={() => setConfirming(false)}
          onDone={done => {
            setResult(done);
            setConfirming(false);
            void agentsRes.reload();
          }}
        />
      )}
    </SettingsSection>
  );
}

const needsKey = (reason: Model["unavailableReason"]) => reason === undefined || reason === "no_tenant_key" || reason === "scope_excludes_platform";

/** Why the default can't run and what fixes it, for the warning under the picker. */
function unavailableText(model: string, reason: Model["unavailableReason"]): ReactNode {
  const id = <Id>{model}</Id>;
  if (needsKey(reason)) {
    const name = providerName(providerOf(model));
    return <>{id} needs your {name} key, so agents that follow the default can't run. Add your {name} key or pick another model.</>;
  }
  const why = reason === "retired" ? "is retired"
    : reason === "not_offered_by_provider" ? "is no longer offered by its provider"
      : reason === "unpriced" ? "has no price yet, so it can't run on credit"
        : "isn't offered right now";
  return <>{id} {why}, so agents that follow the default can't run. Pick another model.</>;
}

/** What a change does (with how many agents it moves), that it saved, or why it didn't. */
function statusText({ error, dirty, saved, following, target }: {
  error?: string; dirty: boolean; saved: boolean; following: number; target: string;
}): ReactNode {
  if (error) return error;
  if (dirty) {
    return following > 0
      ? <>{agents(following)} that follow the default switch to <Id>{target}</Id> at their next run.</>
      : <>New agents use <Id>{target}</Id> from now on.</>;
  }
  if (saved) return <span className="inline-flex items-center gap-1"><Check className="size-3.5" aria-hidden="true" />Saved. Agents that follow the default use it from their next run.</span>;
  return null;
}

/** A warning under the picker, with the one action that fixes it. */
function Warning({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <p className="text-foreground flex gap-1.5 text-xs/4">
        <AlertTriangle className="text-destructive mt-px size-3.5 shrink-0" aria-hidden="true" />
        <span>{children}</span>
      </p>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

/** How the last switch went, naming the agents that were busy or refused. */
function SwitchResultLine({ result }: { result: SwitchResult }) {
  const named = (list: AgentSummary[]) => {
    const shown = list.slice(0, 3);
    return (
      <>
        {shown.map((agent, index) => (
          <span key={agent.id}>
            {index > 0 && (index === shown.length - 1 && list.length <= 3 ? " and " : ", ")}
            <RefLink to={`agents/${agent.id}/settings`}>{agent.key}</RefLink>
          </span>
        ))}
        {list.length > 3 && ` and ${list.length - 3} more`}
      </>
    );
  };
  const { switched, busy, failed } = result;
  return (
    <p role="status" className="text-[13px]/5">
      {!busy.length && !failed.length && <Check className="mr-1 inline size-3.5 align-[-2px]" aria-hidden="true" />}
      {switched > 0 && `Switched ${agents(switched)}. `}
      {busy.length > 0 && <>{named(busy)} {busy.length === 1 ? "is" : "are"} busy: switch {busy.length === 1 ? "it when its run ends" : "them when their runs end"}. </>}
      {failed.length > 0 && <>{named(failed.map(entry => entry.agent))} didn't switch: {failed[0].message}</>}
    </p>
  );
}

/**
 * Confirm, then switch each agent with a model of its own to `camelrun/default`, a few at a time. An agent with a run
 * in progress refuses (its model changes only between runs) and is reported, not retried.
 */
function SwitchDialog({ pinned, scoped, target, onClose, onDone }: {
  pinned: AgentSummary[];
  /** Left out: agents in a model key set. */
  scoped: AgentSummary[];
  target: string;
  onClose: () => void;
  onDone: (result: SwitchResult) => void;
}) {
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(0);
  const one = pinned.length === 1;

  async function run() {
    setRunning(true);
    const queue = [...pinned];
    const out: SwitchResult = { switched: 0, busy: [], failed: [] };
    let finished = 0;
    async function worker() {
      for (let agent = queue.shift(); agent; agent = queue.shift()) {
        try {
          await api(`/v2/agents/${encodeURIComponent(agent.id)}/model`, {
            method: "PATCH",
            body: { model: FOLLOW_DEFAULT, expectedModel: agent.model },
          });
          out.switched += 1;
        } catch (caught) {
          if (caught instanceof ApiError && caught.code === "agent_busy") out.busy.push(agent);
          else out.failed.push({ agent, message: (caught as Error).message });
        }
        setDone(++finished);
      }
    }
    await Promise.all(Array.from({ length: Math.min(PARALLEL, pinned.length) }, worker));
    onDone(out);
  }

  return (
    <AlertDialog open onOpenChange={open => { if (!open && !running) onClose(); }}>
      <AlertDialogContent>
        <AlertDialogHeader className="place-items-start text-left">
          <AlertDialogTitle>{one ? `Switch ${pinned[0].key} to the account default?` : `Switch ${pinned.length} agents to the account default?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {one ? "From its next run it uses " : "From their next run they use "}
            <span className="text-foreground"><Id>{target}</Id></span>
            {one ? ", and follows the default when you change it. Its own model choice is replaced." : ", and follow the default when you change it. Their own model choices are replaced."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {scoped.length > 0 && (
          <p className="text-muted-foreground min-w-0 text-[13px]/5">
            {scoped.length === 1
              ? <><RefLink to={`agents/${scoped[0].id}/settings`}>{scoped[0].key}</RefLink> stays as it is: it uses a model key set. Switch it from its settings.</>
              : `${scoped.length} agents in a model key set stay as they are. Switch them from their settings.`}
          </p>
        )}
        {!one && (
          <Collapsible className="min-w-0">
            <CollapsibleTrigger className="group/which text-muted-foreground hover:text-foreground focus-visible:ring-ring flex cursor-pointer items-center gap-1 text-[13px]/5 outline-none focus-visible:ring-2">
              <ChevronRight className="size-3.5 transition-transform duration-150 group-data-panel-open/which:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
              Show the {pinned.length} agents
            </CollapsibleTrigger>
            <CollapsibleContent>
              <ul className="mt-2 max-h-48 divide-y overflow-y-auto overscroll-contain border">
                {pinned.map(agent => (
                  // Phones: the name, then its model under it, so neither is cut.
                  <li key={agent.id} className="flex min-w-0 justify-between gap-x-3 gap-y-0.5 px-3 py-2 max-sm:flex-col sm:items-baseline">
                    <span className="min-w-0 truncate font-mono text-xs/5">{agent.key}</span>
                    <span className="text-muted-foreground min-w-0 truncate font-mono text-xs/5 sm:text-right">{agent.model}</span>
                  </li>
                ))}
              </ul>
            </CollapsibleContent>
          </Collapsible>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={running}>Cancel</AlertDialogCancel>
          <Button disabled={running} onClick={() => void run()}>
            {running && <Loader2 className="animate-spin" data-icon="inline-start" />}
            {running ? `Switching… ${done} of ${pinned.length}` : one ? "Switch agent" : `Switch ${pinned.length} agents`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
