import { Fragment, useEffect, useState, type ReactNode } from "react";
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
import { api, ApiError, useApi, type AccountSettings, type AgentPage, type AgentSummary, type Billing, type Me } from "@/lib/api";
import { useBillingContext } from "@/lib/billing-context";
import { FOLLOW_DEFAULT, followsDefault } from "@/lib/default-model";
import { formatCount } from "@/lib/format";
import { usePreview } from "@/lib/preview";
import { Link } from "@/lib/router";
import { canonicalKeyProvider, providerName } from "@/lib/providers";
import { cn } from "@/lib/utils";

/** Agents switched at once by the bulk switch. */
const PARALLEL = 4;
/** Agents per page when the switch walks every agent. */
const PAGE = 200;

const agents = (n: number, preview = false) => n === 1
  ? (preview ? "1 session" : "1 agent")
  : `${formatCount(n)} ${preview ? "sessions" : "agents"}`;
const providerOf = (model: string) => model.split("/")[0] ?? "";
/**
 * A model id in running text: mono, never broken inside from 640px up. On phones a long one (OpenRouter's run past 40
 * characters, wider than the card) may break rather than push the page sideways.
 */
const Id = ({ children }: { children: string }) => <span className="font-mono text-xs wrap-anywhere sm:whitespace-nowrap">{children}</span>;

type Reason = AccountSettings["defaultModelUnavailableReason"];

interface SwitchResult {
  switched: number;
  /** A run in progress: the model changes only between runs. */
  busy: AgentSummary[];
  /** Its model key set has no key for the default's provider. */
  refused: AgentSummary[];
  /** Someone changed its model meanwhile. */
  changed: AgentSummary[];
  failed: { agent: AgentSummary; message: string }[];
}

/** Every agent, a page at a time in a stable order (no cap); the same agent twice is kept once. */
async function everyAgent(onProgress: (loaded: number, total: number) => void): Promise<AgentSummary[]> {
  const byId = new Map<string, AgentSummary>();
  let cursor: string | undefined;
  do {
    const page = await api<AgentPage>(`/v2/agents?limit=${PAGE}&order=id${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    for (const agent of page.agents) byId.set(agent.id, agent);
    onProgress(byId.size, Math.max(page.total ?? 0, byId.size));
    cursor = page.nextCursor;
  } while (cursor);
  return [...byId.values()];
}

/**
 * Models: the account default. New agents use it, and so do agents that follow it (`camelrun/default`);
 * agents with a model of their own keep theirs, and the line under the picker (counted on the server, every agent)
 * offers to switch them, behind a confirm that says how many. Agents in a model key set keep their model: its keys may
 * not cover the default. With none set it is the platform default, or on starter credit the model that credit pays
 * for. A change applies from each agent's next run. A default that can't run says why and what fixes it, and nothing
 * offers to move more agents onto it. An account whose runtime hasn't updated yet can't set one, and says so.
 */
export function DefaultModelSection({ onAddKey, onSaved, billing, canAddCredit, ownProviders, creditNotice }: {
  billing?: Billing;
  canAddCredit?: boolean;
  ownProviders?: ReadonlySet<string>;
  creditNotice?: boolean;
  onAddKey: (provider: string) => void;
  onSaved?: (model: string) => void;
}) {
  const preview = usePreview();
  const context = useBillingContext();
  const allowAddCredit = canAddCredit ?? context.canAddCredit;
  const settingsRes = useApi<AccountSettings>("/v2/settings");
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
  const counts = settings?.agents;
  const switchable = counts ? counts.ownModel - counts.ownModelInKeySet : 0;
  // With none chosen: starter credit's model while the account has only starter credit, else the platform's.
  const fallback = settings?.starterCreditModel ?? settings?.platformDefaultModel ?? "";
  const cannotRun = !!settings && !dirty && settings.defaultModelAvailable === false;
  const target = value || fallback;

  async function save() {
    setSaving(true);
    setError(undefined);
    try {
      const updated = await api<AccountSettings>("/v2/settings", { method: "PATCH", body: { defaultModel: value || null } });
      onSaved?.(updated.effectiveDefaultModel);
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
            <p>A change applies from each {preview ? "session's" : "agent's"} next run. A run under way keeps its model.</p>
            {preview && <p>A session made from an agent is set to that agent's model, so it doesn't follow the default.</p>}
          </InfoTip>
        </span>
      }
      description={preview
        ? "Agents and sessions that don't name a model use it. Those set to a model keep theirs."
        : "New agents use it, and so do agents that follow it. Agents with a model of their own keep theirs."}
    >
      <Card className="gap-0 py-0">
        {notYet ? (
          <p className="text-muted-foreground px-5 py-4 text-[13px]/5">
            You can choose one here once your account finishes updating, within a day.
            {me?.defaultModel && <> Until then, {preview ? "sessions" : "agents"} that follow the default use <span className="text-foreground"><Id>{me.defaultModel}</Id></span>.</>}
          </p>
        ) : !settings && settingsRes.error ? (
          <p role="alert" className="text-destructive px-5 py-4 text-[13px]/5">The account default didn't load. {settingsRes.error.message}</p>
        ) : !settings ? (
          <div className="px-5 py-4"><Skeleton className="h-8 w-full max-w-md" /></div>
        ) : (
          <>
            <div className="grid gap-2 px-5 py-4">
              {/* Phones: picker, what the change does, then the buttons. Wider: picker and buttons, the words under. min-w-0 keeps a long model id inside the card: the picker truncates it. */}
              <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                <ModelCombobox
                  className="sm:max-w-md"
                  aria-label="Account default"
                  billing={billing ?? context.billing}
                  canAddCredit={allowAddCredit}
                  ownProviders={ownProviders}
                  value={value}
                  clearable={false}
                  onChange={next => {
                    setDraft(next);
                    setError(undefined);
                    setSaved(false);
                  }}
                  defaultOption={{
                    label: settings.starterCreditModel && settings.starterCreditModel !== settings.platformDefaultModel
                      ? "Starter credit's model"
                      : "Platform default",
                    model: fallback,
                    value: "",
                  }}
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
                {(error || dirty || saved || (!value && settings.starterCreditModel)) && (
                  <p role={error ? "alert" : "status"} className={cn("text-xs/4 sm:order-last sm:basis-full", error ? "text-destructive" : "text-muted-foreground")}>
                    {statusText({ error, dirty, saved, following: counts?.followDefault ?? 0, target, starter: !value ? settings : undefined }, preview, allowAddCredit, creditNotice)}
                  </p>
                )}
              </div>
              {cannotRun && (
                <Warning action={
                  settings.defaultModelUnavailableReason === "starter_credit_only"
                    ? allowAddCredit && !creditNotice && <Button variant="outline" size="sm" render={<Link to="settings/billing?add=credit" />}>Add credit</Button>
                    : needsKey(settings.defaultModelUnavailableReason)
                      ? <Button variant="outline" size="sm" onClick={() => onAddKey(canonicalKeyProvider(providerOf(current || settings.effectiveDefaultModel)))}>Add {providerName(providerOf(current || settings.effectiveDefaultModel))} key</Button>
                      : undefined
                }>
                  {unavailableText(current || settings.effectiveDefaultModel, settings.defaultModelUnavailableReason, settings.starterCreditModel, preview, allowAddCredit)}
                </Warning>
              )}
            </div>
            {/* Nothing offers to move more agents onto a default that can't run, or while a change is unsaved. */}
            {!dirty && !cannotRun && counts && (counts.ownModel > 0 || result) && (
              <div className="flex flex-col gap-2 border-t px-5 py-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="grid min-w-0 gap-1">
                  {result && <SwitchResultBlock result={result} target={settings.effectiveDefaultModel} />}
                  {counts.ownModel > 0 && <OwnModelLine own={counts.ownModel} inKeySet={counts.ownModelInKeySet} />}
                </div>
                {switchable > 0 && (
                  <Button variant="outline" size="sm" className="shrink-0" onClick={() => { setResult(undefined); setConfirming(true); }}>
                    {switchable === 1 && counts.ownModel === 1
                      ? "Switch it to the default"
                      : preview ? `Switch ${formatCount(switchable)} ${switchable === 1 ? "session" : "sessions"} to the default` : `Switch ${formatCount(switchable)} to the default`}
                  </Button>
                )}
              </div>
            )}
          </>
        )}
      </Card>
      {confirming && settings && (
        <SwitchDialog
          expected={switchable}
          target={settings.effectiveDefaultModel}
          onClose={() => setConfirming(false)}
          onDone={done => {
            setResult(done);
            setConfirming(false);
            void settingsRes.reload();
          }}
        />
      )}
    </SettingsSection>
  );
}

const needsKey = (reason: Reason) => reason === undefined || reason === "no_tenant_key" || reason === "scope_excludes_platform";

/** Why the default can't run and what fixes it, for the warning under the picker. */
function unavailableText(model: string, reason: Reason, starterModel?: string, preview = false, canAddCredit = true): ReactNode {
  const id = <Id>{model}</Id>;
  if (reason === "starter_credit_only") {
    return <>Your starter credit only pays for {starterModel ? <Id>{starterModel}</Id> : "one model"}. {preview ? "Sessions" : "Agents"} that follow the default can't run on {id} until you {canAddCredit ? "add credit or a key" : "ask an admin to add credit or add a key"}.</>;
  }
  if (needsKey(reason)) {
    const name = providerName(providerOf(model));
    return <>{id} needs your {name} key, so {preview ? "sessions" : "agents"} that follow the default can't run. Add your {name} key or pick another model.</>;
  }
  const why = reason === "retired" || reason === "model_retired" ? "is retired"
    : reason === "not_offered_by_provider" ? "is no longer offered by its provider"
      : reason === "unpriced" ? "has no price yet, so it can't run on credit"
        : "isn't offered right now";
  return <>{id} {why}, so {preview ? "sessions" : "agents"} that follow the default can't run. Pick another model.</>;
}

/** What a change does (with how many agents it moves), that it saved, why it didn't, or what starter credit means. */
function statusText({ error, dirty, saved, following, target, starter }: {
  error?: string; dirty: boolean; saved: boolean; following: number; target: string; starter?: AccountSettings;
}, preview = false, canAddCredit = true, creditNotice = false): ReactNode {
  if (error) return error;
  if (dirty) {
    return following > 0
      ? <>{agents(following, preview)} that follow the default switch to <Id>{target}</Id> at their next run.</>
      : <>{preview ? "Agents and sessions that don't name a model" : "New agents"} use <Id>{target}</Id> from now on.</>;
  }
  if (saved) return <span className="inline-flex items-center gap-1"><Check className="size-3.5" aria-hidden="true" />Saved. {preview ? "Sessions" : "Agents"} that follow the default use it from their next run.</span>;
  if (starter?.starterCreditModel) {
    if (starter.platformDefaultModel && starter.platformDefaultModel !== starter.starterCreditModel) {
      return <>Your starter credit pays for <Id>{starter.starterCreditModel}</Id>, so that's what {preview ? "sessions" : "agents"} that follow the default run on. Once {canAddCredit ? "you add" : "an admin adds"} credit, they move to <Id>{starter.platformDefaultModel}</Id>.</>;
    }
    return <>Your starter credit pays for <Id>{starter.starterCreditModel}</Id>, which is the platform default.{!creditNotice && (canAddCredit
      ? " Add credit or a provider key to run other models."
      : " Ask an admin to add credit or add a provider key to run other models.")}</>;
  }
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

/** "9 agents have a model of their own. 1 uses a model key set, so it keeps its model." Counted on the server. */
function OwnModelLine({ own, inKeySet }: { own: number; inKeySet: number }) {
  const preview = usePreview();
  const description = preview
    ? (own === 1 ? "is set to a model, so it doesn't follow the default." : "are set to a model, so they don't follow the default.")
    : (own === 1 ? "has a model of its own." : "have a model of their own.");
  const keySet = inKeySet === 0 ? ""
    : inKeySet === own ? (own === 1 ? " It uses a model key set, so it keeps its model." : " They use model key sets, so they keep theirs.")
      : inKeySet === 1 ? " 1 uses a model key set, so it keeps its model."
        : ` ${formatCount(inKeySet)} use model key sets, so they keep theirs.`;
  return (
    <p className="text-muted-foreground text-[13px]/5">
      {agents(own, preview)} {description}{keySet}
    </p>
  );
}

/**
 * Names in running text, each a link to the agent's settings: three of them, then "and N more" with every name behind
 * a fold, so a long list never hides who was left out.
 */
function Names({ list }: { list: AgentSummary[] }) {
  const preview = usePreview();
  const shown = list.slice(0, 3);
  const link = (agent: AgentSummary) => <RefLink key={agent.id} to={`${preview ? "sessions" : "agents"}/${agent.id}/settings`}>{agent.key}</RefLink>;
  return (
    <>
      {shown.map((agent, index) => (
        <span key={agent.id}>
          {index > 0 && (index === shown.length - 1 && list.length <= 3 ? " and " : ", ")}
          {link(agent)}
        </span>
      ))}
      {list.length > 3 && <> and {formatCount(list.length - 3)} more</>}
    </>
  );
}

/** "Show the 412 agents": every one, in a scrolling list. */
function Fold({ label, list, detail }: { label: string; list: AgentSummary[]; detail?: (agent: AgentSummary) => string }) {
  const preview = usePreview();
  return (
    <Collapsible className="min-w-0">
      <CollapsibleTrigger className="group/fold text-muted-foreground hover:text-foreground focus-visible:ring-ring flex cursor-pointer items-center gap-1 text-[13px]/5 outline-none focus-visible:ring-2">
        <ChevronRight className="size-3.5 transition-transform duration-150 group-data-panel-open/fold:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
        {label}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="mt-2 max-h-48 divide-y overflow-y-auto overscroll-contain border">
          {list.map(agent => (
            // Phones: the name, then its model under it, so neither is cut.
            <li key={agent.id} className="flex min-w-0 justify-between gap-x-3 gap-y-0.5 px-3 py-2 max-sm:flex-col sm:items-baseline">
              <RefLink to={`${preview ? "sessions" : "agents"}/${agent.id}/settings`} className="min-w-0 truncate">{agent.key}</RefLink>
              {detail && <span className="text-muted-foreground min-w-0 truncate font-mono text-xs/5 sm:text-right">{detail(agent)}</span>}
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** How the last switch went: how many moved, then who didn't and why, by name. */
function SwitchResultBlock({ result, target }: { result: SwitchResult; target: string }) {
  const preview = usePreview();
  const { switched, busy, refused, changed, failed } = result;
  const clean = !busy.length && !refused.length && !changed.length && !failed.length;
  const them = (n: number, one: string, many: string) => (n === 1 ? one : many);
  return (
    <div role="status" className="grid gap-1 text-[13px]/5">
      <p>
        {clean && <Check className="mr-1 inline size-3.5 align-[-2px]" aria-hidden="true" />}
        {switched > 0 ? `Switched ${agents(switched, preview)} to the default.` : preview ? "No session switched." : "No agent switched."}
      </p>
      {busy.length > 0 && (
        <p><Names list={busy} /> {them(busy.length, "is", "are")} busy: switch {them(busy.length, "it when its run ends", "them when their runs end")}.</p>
      )}
      {refused.length > 0 && (
        <p>
          <Names list={refused} /> can't follow the default: {them(refused.length, "its model key set has", "their model key sets have")} no key for <Id>{target}</Id>.
        </p>
      )}
      {changed.length > 0 && (
        <p><Names list={changed} /> changed while switching: check {them(changed.length, "it", "them")} and switch again.</p>
      )}
      {failed.length > 0 && (
        <p><Names list={failed.map(entry => entry.agent)} /> didn't switch: {failed[0].message}</p>
      )}
      {[busy, refused, changed, failed].some(list => list.length > 3) && (
        <Fold label={preview ? "Show every session that didn't switch" : "Show every agent that didn't switch"} list={[...busy, ...refused, ...changed, ...failed.map(entry => entry.agent)]} />
      )}
    </div>
  );
}

/** Which sessions change model, and which only start following the default. */
function SwitchDetails({ sessions, target }: { sessions: AgentSummary[]; target: string }) {
  const counts = new Map<string, number>();
  for (const session of sessions) {
    const model = session.model.trim();
    counts.set(model, (counts.get(model) ?? 0) + 1);
  }
  const same = counts.get(target) ?? 0;
  counts.delete(target);
  const moving = [...counts].sort(([a, left], [b, right]) => right - left || a.localeCompare(b));
  const one = sessions.length === 1;
  const id = (model: string) => <span className="text-foreground"><Id>{model}</Id></span>;

  return (
    <p>
      {!moving.length ? (
        one ? <>It already uses {id(target)}; from now on it also follows the default.</>
          : <>They already use {id(target)}; from now on they also follow the default.</>
      ) : one ? (
        <>It moves to a different model, from {id(moving[0][0])}.</>
      ) : (
        <>
          {formatCount(sessions.length - same)} move to a different model:{" "}
          {moving.map(([model, count], index) => (
            <Fragment key={model}>
              {index > 0 && (index === moving.length - 1 ? " and " : ", ")}
              {count} from {id(model)}
            </Fragment>
          ))}.
          {same > 0 && <> The other {same} already {same === 1 ? "uses" : "use"} {id(target)}.</>}
        </>
      )}
      {sessions.some(session => session.definition != null) && (one
        ? " Its agent keeps its model, so new sessions still start on it."
        : " Their agents keep their models, so new sessions still start on those.")}
    </p>
  );
}

/**
 * Confirm, then switch every agent with a model of its own (outside a model key set) to `camelrun/default`, a few at a
 * time. It first walks every agent, a page at a time: the count on the page is the server's, and the switch reaches all
 * of them. An agent with a run in progress refuses (its model changes only between runs), as does one whose model key
 * set has no key for the default; both are named, not retried.
 */
function SwitchDialog({ expected, target, onClose, onDone }: {
  /** The server's count, shown while the list loads. */
  expected: number;
  target: string;
  onClose: () => void;
  onDone: (result: SwitchResult) => void;
}) {
  const preview = usePreview();
  const [list, setList] = useState<AgentSummary[]>();
  const [loaded, setLoaded] = useState({ done: 0, total: 0 });
  const [loadError, setLoadError] = useState<string>();
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(0);

  useEffect(() => {
    let live = true;
    everyAgent((n, total) => { if (live) setLoaded({ done: n, total }); })
      .then(all => { if (live) setList(all); })
      .catch(caught => { if (live) setLoadError((caught as Error).message); });
    return () => { live = false; };
  }, []);

  const own = list?.filter(agent => !followsDefault(agent.model)) ?? [];
  const pinned = own.filter(agent => !agent.keyScope);
  const scoped = own.filter(agent => agent.keyScope);
  const n = list ? pinned.length : expected;
  const one = n === 1 && !!list;
  const plural = preview ? "sessions" : "agents";

  async function run() {
    setRunning(true);
    const queue = [...pinned];
    const out: SwitchResult = { switched: 0, busy: [], refused: [], changed: [], failed: [] };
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
          const code = caught instanceof ApiError ? caught.code : undefined;
          if (code === "agent_busy") out.busy.push(agent);
          else if (code === "model_unavailable") out.refused.push(agent);
          else if (code === "model_changed") out.changed.push(agent);
          else out.failed.push({ agent, message: (caught as Error).message });
        }
        setDone(++finished);
      }
    }
    await Promise.all(Array.from({ length: Math.min(PARALLEL, pinned.length) }, worker));
    onDone(out);
  }

  const body = (
    <>
      {one ? "From its next run it uses " : "From their next run they use "}
      <span className="text-foreground"><Id>{target}</Id></span>
      {one ? ", and follows the default when you change it. " : ", and follow the default when you change it. "}
      {preview
        ? `The model ${one ? "it" : "each"} was set to is replaced, even one that came from its agent.`
        : one ? "Its own model choice is replaced." : "Their own model choices are replaced."}
    </>
  );
  return (
    <AlertDialog open onOpenChange={open => { if (!open && !running) onClose(); }}>
      <AlertDialogContent>
        <AlertDialogHeader className="place-items-start text-left">
          <AlertDialogTitle>{one ? `Switch ${pinned[0].key} to the account default?` : `Switch ${formatCount(n)} ${plural} to the account default?`}</AlertDialogTitle>
          <AlertDialogDescription render={preview ? <div className="grid gap-2" /> : undefined}>
            {preview ? <p>{body}</p> : body}
            {preview && list && n > 0 && <SwitchDetails sessions={pinned} target={target} />}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {loadError ? (
          <p role="alert" className="text-destructive text-[13px]/5">The {plural} didn't load. {loadError}</p>
        ) : !list ? (
          <p className="text-muted-foreground flex items-center gap-2 text-[13px]/5">
            <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            Finding the {plural}{loaded.total > 0 ? `… ${formatCount(loaded.done)} of ${formatCount(loaded.total)}` : preview && "…"}
          </p>
        ) : (
          <>
            {scoped.length > 0 && (
              <div className="grid min-w-0 gap-2">
                <p className="text-muted-foreground min-w-0 text-[13px]/5">
                  {scoped.length === 1
                    ? <><RefLink to={`${plural}/${scoped[0].id}/settings`}>{scoped[0].key}</RefLink> keeps its model: it uses a model key set, whose keys may not cover the default. Switch it from its settings.</>
                    : `${formatCount(scoped.length)} ${plural} in model key sets keep their model: those keys may not cover the default. Switch them from their settings.`}
                </p>
                {scoped.length > 1 && <Fold label={`Show the ${formatCount(scoped.length)} in model key sets`} list={scoped} detail={agent => agent.keyScope ?? ""} />}
              </div>
            )}
            {n > 1 && <Fold label={`Show the ${formatCount(n)} ${plural}`} list={pinned} detail={agent => agent.model} />}
            {n === 0 && <p className="text-muted-foreground text-[13px]/5">No {preview ? "session" : "agent"} left to switch: the rest use model key sets.</p>}
          </>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={running}>{n === 0 && list ? "Close" : "Cancel"}</AlertDialogCancel>
          {!(list && n === 0) && (
            <Button disabled={running || !list} onClick={() => void run()}>
              {running && <Loader2 className="animate-spin" data-icon="inline-start" />}
              {running ? `Switching ${formatCount(done)} of ${formatCount(n)}…` : one ? (preview ? "Switch session" : "Switch agent") : `Switch ${formatCount(n)} ${plural}`}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
