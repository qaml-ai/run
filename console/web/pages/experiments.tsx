import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { FlaskConical, Plus } from "lucide-react";
import { CodeBlock, ConfirmButton, EmptyState, ErrorAlert, PageHeader } from "@/components/common";
import { ConfirmChange, TestDialog } from "@/components/eval-actions";
import { useSheetGuard } from "@/components/sheet-guard";
import { StatusBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader,
  AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { api, useApi } from "@/lib/api";
import { formatCount, formatDateTime, formatDuration, formatUsd, joinWords } from "@/lib/format";
import { Link, navigate, useSearch } from "@/lib/router";
import { InlineLink } from "@/components/obs/inline-link";
import { StatusDot } from "@/components/obs/status-dot";
import { getExperimentResults, useExperiment, useExperiments } from "@/lib/client/experiments";
import { useRead } from "@/lib/client/request";
import { getSession } from "@/lib/client/sessions";
import type { Experiment as ListedExperiment, ExperimentResults, SessionDetail } from "@/lib/client/types";
import { usePreview } from "@/lib/preview";
import { cn } from "@/lib/utils";
import { formatDayLabel, formatPercent, formatRunCost } from "@/lib/time-words";

type Experiment = {
  id: string; agentKey: string; agentId?: string; candidate: object; candidatePercent: number; createdAt: number;
  state: "draft" | "running" | "stopped" | "promoted" | "discarded";
  lifecycle: "Draft" | "Tested" | "Live" | "Applied";
  confirmation?: string; canUndo?: boolean; evalRunId?: string; evalSet?: string;
};
type Rate = { rate: number | null; low: number | null; high: number | null };
type Arm = {
  runs: number; completed: number; failed: number; goalHits: number;
  costUsd: number; p50Ms: number | null; p90Ms: number | null;
  completionRate: Rate; failureRate: Rate; goalRate: Rate;
};
type Results = { control: Arm; candidate: Arm; significance: string };
const detail = (id: string) => `experiments?id=${encodeURIComponent(id)}`;
const detailPath = detail;

function State({ state, lifecycle }: Experiment) {
  return lifecycle === "Live" ? <StatusBadge tone="live">Live</StatusBadge>
    : <span className="text-muted-foreground text-[13px]">{lifecycle}
      {(state === "stopped" || state === "discarded") && ` · ${state}`}
    </span>;
}

export function ExperimentsPage() {
  const id = new URLSearchParams(useSearch()).get("id");
  const preview = usePreview();
  return id && /^[\w-]+$/.test(id) ? <ExperimentDetail key={id} id={id} preview={preview} />
    : preview ? <PreviewExperiments /> : <Experiments />;
}

function Experiments() {
  const [creating, setCreating] = useState(false);
  const [limit, setLimit] = useState(30);
  const { data, error, loading } = useApi<{ experiments: Experiment[] }>("/v2/experiments");
  const create = <Button onClick={() => setCreating(true)}><Plus />New experiment</Button>;
  const items = data?.experiments;
  return (
    <>
      <PageHeader title="Experiments" description="Compare an agent’s current settings with a candidate on live runs."
        actions={items?.length ? create : undefined} />
      <ErrorAlert error={error} />
      {loading ? <Skeleton className="h-36" /> : items && (items.length ? (
        <TableFrame>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Agent</TableHead><TableHead>State</TableHead><TableHead numeric>Candidate</TableHead>
                <TableHead numeric className="hidden sm:table-cell">Created</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.slice(0, limit).map(item => (
                <TableRow key={item.id} lines={2} className="cursor-pointer" onClick={() => navigate(detail(item.id))}>
                  <TableCell className="w-full max-w-0" onClick={e => { if (e.target instanceof HTMLAnchorElement) e.stopPropagation(); }}>
                    <TableName to={detail(item.id)}>{item.agentKey}</TableName>
                    <TableMeta>{item.id}</TableMeta>
                  </TableCell>
                  <TableCell><State {...item} /></TableCell>
                  <TableCell numeric>{item.candidatePercent}%</TableCell>
                  <TableCell numeric className="hidden sm:table-cell">{formatDateTime(item.createdAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {items.length > limit && <Button variant="ghost" className="w-full" onClick={() => setLimit(limit + 30)}>Show more</Button>}
        </TableFrame>
      ) : (
        <EmptyState title="No experiments yet" icon={<FlaskConical />} action={create}>
          Save a change to one agent. Test it on an eval set before you choose Go live.
        </EmptyState>
      ))}
      {creating && <CreateExperiment close={() => setCreating(false)} />}
    </>
  );
}

export function CreateExperiment({ close, initialPatch = "" }: { close: () => void; initialPatch?: string }) {
  const preview = usePreview();
  const [agent, setAgent] = useState("");
  const [percent, setPercent] = useState("50");
  const [patch, setPatch] = useState(initialPatch);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const guard = useSheetGuard(!!agent || patch !== initialPatch || percent !== "50", close, "Your draft hasn’t been saved.", { busy });

  async function save(event: FormEvent) {
    event.preventDefault();
    let candidate: unknown;
    try { candidate = JSON.parse(patch); } catch { return setError("Enter the candidate changes as a JSON object."); }
    setBusy(true);
    try {
      const { id } = await api<Experiment>("/v2/experiments", {
        method: "POST", body: { agentKey: agent.trim(), candidatePercent: Number(percent), candidate },
      });
      guard.release();
      close();
      navigate(detail(id));
    } catch (caught) {
      setError((caught as Error).message);
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={guard.onOpenChange}>
      <DialogContent mobile="sheet">
        {guard.prompt}
        <DialogHeader>
          <DialogTitle>New experiment</DialogTitle>
          <DialogDescription>{preview ? "Saving a draft changes nothing yet: every run keeps the session's current setup." : "Saving a draft leaves all traffic on the current settings."}</DialogDescription>
        </DialogHeader>
        <form className="grid min-w-0 gap-4" onSubmit={save}>
          <div className="grid gap-1.5">
            <Label htmlFor="target">{preview ? "Session key" : "Agent key"}</Label>
            <Input id="target" value={agent} onChange={e => setAgent(e.target.value)} required placeholder="support" />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="percent">{preview ? "Share of runs that get the change (%)" : "Candidate traffic (%)"}</Label>
            <Input id="percent" type="number" min={0} max={100} step="any" value={percent} onChange={e => setPercent(e.target.value)} required />
            <p className="text-muted-foreground">{preview ? "Runs are split by their actor, so one actor always gets the same side. Runs without an actor share one side." : "Each actor stays in one arm. Without an actor, all runs share one assignment."}</p>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="patch">{preview ? "The change (JSON)" : "Candidate changes (JSON)"}</Label>
            <Textarea id="patch" required spellCheck={false} className="max-h-52 font-mono" value={patch}
              onChange={e => setPatch(e.target.value)} placeholder='{"instructions":"Answer in one sentence."}' />
            <p className="text-muted-foreground">Replace instructions, model, thinkingLevel, builtins, builtinTools, tools or skills. Omitted fields stay unchanged.</p>
          </div>
          <ErrorAlert error={error} />
          <DialogFooter>
            <Button variant="outline" type="button" onClick={() => guard.confirm(close)}>Cancel</Button>
            <Button disabled={busy}>{preview ? "Save draft" : "Save"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ExperimentDetail({ id, preview }: { id: string; preview: boolean }) {
  const { data, error, reload } = useApi<Experiment>(`/v2/experiments/${id}`);
  const results = useApi<Results>(`/v2/experiments/${id}/results`);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [testing, setTesting] = useState(false);

  async function refresh(write?: () => Promise<unknown>) {
    setBusy(true);
    setFailure(undefined);
    try { await write?.(); } catch (caught) { setFailure((caught as Error).message); }
    await Promise.all([reload(), results.reload()]);
    setBusy(false);
  }

  const state = data?.state;
  const session = useRead(getSession, data?.agentId ?? "", undefined, preview && !!data?.agentId);
  const candidate = data?.candidate as Record<string, unknown> | undefined;
  const change = describeChange(candidate);
  const line = firstNewLine(candidate, session.data?.instructions);
  function confirm(action: "go-live" | "apply" | "undo") {
    return refresh(() => api(action === "go-live" ? `/v2/experiments/${id}/go-live` :
      action === "apply" ? `/v2/experiments/${id}/apply` : `/v2/experiments/${id}/undo`,
      { method: "POST", body: { confirm: data?.confirmation } }));
  }
  return (
    <>
      <Link to="experiments" className="text-muted-foreground mb-2 inline-block text-[13px] hover:underline">← Experiments</Link>
      <ErrorAlert error={failure ?? error} />
      {!data ? !error && <Skeleton className="h-36" /> : (
        <>
          <PageHeader title={preview ? line ?? change.title : data.agentKey}
            status={preview ? <PreviewStatus item={data as unknown as ListedExperiment} /> : <State {...data} />}
            description={preview
              ? <>{line && <>{[change.title, change.detail].filter(Boolean).join(" · ")}{" · "}</>}On session {data.agentId ? <InlineLink to={`sessions/${encodeURIComponent(data.agentId)}`}>{data.agentKey}</InlineLink> : data.agentKey}
                {" · "}{state === "running" ? `${data.candidatePercent}% of its runs get the change`
                  : state === "promoted" ? "Applied to every run"
                    : state === "stopped" ? "Stopped: every run uses its current setup"
                      : state === "discarded" ? "Discarded without applying"
                        : `When it goes live, ${data.candidatePercent}% of its runs get the change`}
                {" · "}<code>{data.id}</code></>
              : <><code>{data.id}</code> · {100 - data.candidatePercent}% control · {data.candidatePercent}% candidate</>}
            actions={busy ? <span role="status">Updating…</span> : preview ? <>
              {(state === "draft" || state === "stopped") &&
                <ConfirmButton size="default" label="Discard" title="Discard this experiment?" confirm="Discard"
                  description="This session keeps its current setup, and the experiment closes."
                  onConfirm={() => refresh(() => api(`/v2/experiments/${id}/discard`, { method: "POST" }))} />}
              {state === "draft" && data.lifecycle !== "Tested" && <Button onClick={() => setTesting(true)}>Test</Button>}
              {state === "draft" && data.confirmation && <ConfirmStep size="default" primary={data.lifecycle === "Tested"} label="Go live"
                title={`Go live on session “${data.agentKey}”?`} onConfirm={() => confirm("go-live")}
                description={`${data.candidatePercent}% of this session's new runs get these changes, and the rest keep its current setup.`} />}
              {state === "running" && <ConfirmStep size="default" label="Stop" title={`Stop the experiment on session “${data.agentKey}”?`}
                onConfirm={() => refresh(() => api(`/v2/experiments/${id}/stop`, { method: "POST" }))}
                description="New runs go back to the session's current setup. Then you can apply the change to every run, or discard it." />}
              {state === "stopped" && data.confirmation && <ConfirmStep size="default" primary label="Apply" title={`Apply to session “${data.agentKey}”?`}
                onConfirm={() => confirm("apply")} description="Every future run on this session gets these changes. Its other settings stay the same." />}
              {data.canUndo && data.confirmation && <ConfirmStep size="default" label="Undo apply" title={`Undo the change on session “${data.agentKey}”?`}
                onConfirm={() => confirm("undo")} description="Every future run on this session goes back to its previous settings. The experiment stays stopped." />}
            </> : <>
              {(state === "draft" || state === "stopped") &&
                <ConfirmButton size="default" label="Discard" title="Discard this experiment?" confirm="Discard experiment"
                  description="The agent’s settings will stay unchanged. You can still see the results."
                  onConfirm={() => refresh(() => api(`/v2/experiments/${id}/discard`, { method: "POST" }))} />}
              {state === "draft" && !(preview && data.lifecycle === "Tested") && <Button onClick={() => setTesting(true)}>Test</Button>}
              {state === "draft" && data.confirmation && <ConfirmChange action="Go live" subject={data.agentKey} patch={data.candidate} onConfirm={() => confirm("go-live")}>
                {preview ? <>{data.candidatePercent}% of this session's new runs get these changes, and the rest keep its current setup.</> : <>
                Assign {data.candidatePercent}% of actors to these changes on new live runs. The other {100 - data.candidatePercent}% keep current settings.
                Runs without an actor share one assignment. Stop ends new assignments.</>}
              </ConfirmChange>}
              {state === "running" && <Button onClick={() => refresh(() => api(`/v2/experiments/${id}/stop`, { method: "POST" }))}>Stop</Button>}
              {state === "stopped" && data.confirmation && <ConfirmChange action="Apply" subject={data.agentKey} patch={data.candidate} onConfirm={() => confirm("apply")}>
                {preview ? "Every future run on this session gets these changes. Its other settings stay the same." : "Replace these settings on the stored agent for all actors on future runs. Other settings stay unchanged."}
              </ConfirmChange>}
              {data.canUndo && data.confirmation && <ConfirmChange action="Undo" subject={data.agentKey} patch={data.candidate} onConfirm={() => confirm("undo")}>
                {preview ? "Every future run on this session goes back to its previous settings. The experiment stays stopped." : "Restore the previous settings for all actors on future runs. This reverses these changes and leaves traffic stopped."}
              </ConfirmChange>}
            </>} />
          {(state === "draft" || state === "stopped" || state === "promoted") && !data.confirmation &&
            <p className="mb-4">camelRun is updating. Refresh to review changes to live traffic.</p>}
          {state === "promoted" && data.canUndo === false &&
            <p className="mb-4">There is no matching previous configuration to restore. Review the current settings before making another change.</p>}
          {testing && <TestDialog experiment={id} close={() => setTesting(false)} />}
          {data.evalRunId && preview && <p className="mb-4 text-[13px]/5">
            {data.lifecycle === "Draft" ? "Testing" : "Tested"} on the {data.evalSet ?? "chosen"} eval set ·{" "}
            <InlineLink to={`evals?set=${encodeURIComponent(data.evalSet ?? "")}&run=${encodeURIComponent(data.evalRunId)}`}>See test results</InlineLink>
          </p>}
          {data.evalRunId && !preview && <Link className="mb-4 block break-all underline" to={`evals?set=${encodeURIComponent(data.evalSet ?? "")}&run=${encodeURIComponent(data.evalRunId)}`}>Test results · {data.evalRunId}</Link>}
          <CodeBlock filename={preview ? "The change" : "Candidate changes"} language="JSON" code={JSON.stringify(data.candidate, null, 2)} />
          {/* Under the preview, results show once the experiment has run live; Refresh only while it still runs. */}
          {(!preview || state === "running" || state === "stopped" || state === "promoted") && <>
            <div className="mt-6 mb-3 flex items-center justify-between">
              <h2 className="font-semibold">Results</h2>
              {(!preview || state === "running") && <Button variant="outline" size="sm" disabled={busy} onClick={() => refresh()}>Refresh</Button>}
            </div>
            <ErrorAlert error={results.error} />
            {results.data && <Comparison {...results.data} preview={preview} live={state === "running"} />}
          </>}
        </>
      )}
    </>
  );
}

const pct = (value: number) => (100 * value).toFixed(1) + "%";
function outcome(count: number, { rate, low, high }: Rate) {
  return <>
    {formatCount(count)}{rate != null && ` · ${pct(rate)}`}
    {low != null && high != null && <span className="text-muted-foreground block">{pct(low)}–{pct(high)}</span>}
  </>;
}

const VERDICT: Record<string, string> = {
  "Not significant yet": "Too early to call: the differences could still be chance.",
  "Completion intervals do not overlap": "The change finishes runs at a different rate, beyond chance.",
};

function Comparison({ control, candidate, significance, preview, live = false }: Results & { preview: boolean; live?: boolean }) {
  if (preview && !control.runs && !candidate.runs) {
    return <p className="text-muted-foreground text-[13px]/5">{live ? "No finished runs with the change yet." : "No finished runs with the change were recorded."}</p>;
  }
  const metric = (label: string, read: (arm: Arm) => ReactNode) => (
    <TableRow>
      <TableCell className="whitespace-normal">{label}</TableCell>
      <TableCell numeric>{read(control)}</TableCell>
      <TableCell numeric>{read(candidate)}</TableCell>
    </TableRow>
  );
  return (
    <>
      <p className="mb-3 text-sm">{preview ? VERDICT[significance] ?? significance : significance}</p>
      <TableFrame>
        <Table className="max-sm:[&_td]:px-1.5 max-sm:[&_th]:px-1.5">
          <TableHeader>
            {preview
              ? <TableRow><Head>Metric</Head><Head numeric>Current setup</Head><Head numeric>With the change</Head></TableRow>
              : <TableRow><TableHead>Metric</TableHead><TableHead numeric>Control</TableHead><TableHead numeric>Candidate</TableHead></TableRow>}
          </TableHeader>
          <TableBody>
            {metric("Finished runs", a => formatCount(a.runs))}
            {metric("Completed", a => outcome(a.completed, a.completionRate))}
            {metric("Failed", a => outcome(a.failed, a.failureRate))}
            {metric("Runs with a goal hit", a => outcome(a.goalHits, a.goalRate))}
            {preview
              ? metric("Spend per run", a => a.runs ? formatRunCost(a.costUsd / a.runs) : "–")
              : metric("Billed cost", a => formatUsd(a.costUsd))}
            {metric(preview ? "Typical reply" : "Latency p50", a => formatDuration(a.p50Ms))}
            {metric(preview ? "Slowest 10%" : "Latency p90", a => formatDuration(a.p90Ms))}
          </TableBody>
        </Table>
      </TableFrame>
      <p className="text-muted-foreground mt-3 text-[13px]/5">
        {preview
          ? "Rates count finished runs, cancelled ones included. The smaller figures show where the true rate probably is."
          : "Rates use finished runs, including cancellations. Ranges show 95% Wilson intervals. Repeated runs by one actor can be correlated."}
      </p>
    </>
  );
}

// ---- The preview's list: one row per experiment, its result, and the one next step. ----

const NOUNS: Record<string, string> = {
  instructions: "instructions", model: "model", thinkingLevel: "thinking level",
  tools: "tools", builtins: "tools", builtinTools: "tools", skills: "skills",
};
const shortModel = (id: string) => id.split("/").pop() ?? id;

/** What an experiment changes, in words: v2 experiments have no name, only the fields they replace. */
export function describeChange(candidate: Record<string, unknown> | undefined) {
  const fields = Object.keys(candidate ?? {}).filter(key => candidate?.[key] !== undefined);
  const nouns = [...new Set(fields.map(key => NOUNS[key] ?? "settings"))];
  const model = typeof candidate?.model === "string" ? candidate.model : undefined;
  const thinking = typeof candidate?.thinkingLevel === "string" ? candidate.thinkingLevel : undefined;
  return {
    title: nouns.length ? `New ${joinWords(nouns)}` : "No changes",
    detail: [model && `Model ${shortModel(model)}`, thinking && `Thinking ${thinking}`].filter(Boolean).join(" · ") || undefined,
  };
}

/**
 * The first line the change adds to the session's instructions, so the list reads as what each experiment tries.
 * Undefined when the change leaves the instructions alone or adds nothing new.
 */
export function firstNewLine(candidate: Record<string, unknown> | undefined, current = "") {
  const next = typeof candidate?.instructions === "string" ? candidate.instructions : undefined;
  if (!next) return;
  const clean = (line: string) => line.replace(/^[\s#>*-]+/, "").trim();
  const before = new Set(current.split("\n").map(clean).filter(Boolean));
  return next.split("\n").map(clean).find(line => line && !before.has(line));
}

const rate = (value: number | null) => value == null ? undefined : formatPercent(value, 1);

/**
 * The comparison in one line, the change first and today's setup in brackets: runs with the change, failures, and
 * typical reply when it moved.
 */
export function resultWords({ control, candidate }: ExperimentResults) {
  if (!candidate.runs && !control.runs) return "No finished runs yet";
  const failed = rate(candidate.failureRate.rate);
  const was = rate(control.failureRate.rate);
  const reply = candidate.p50Ms != null ? formatDuration(candidate.p50Ms) : undefined;
  const before = control.p50Ms != null ? formatDuration(control.p50Ms) : undefined;
  return [
    `${formatCount(candidate.runs)} ${candidate.runs === 1 ? "run" : "runs"} with the change`,
    failed && was && `${failed} failed (${was} without)`,
    reply && before && reply !== before && `typical reply ${reply} (${before} without)`,
  ].filter(Boolean).join(" · ");
}

// Each route is spelled out, so the API's route checks can match every call the console makes.
function write(id: string, action: "go-live" | "stop" | "apply", confirm?: string) {
  const at = encodeURIComponent(id);
  const path = action === "go-live" ? `/v2/experiments/${at}/go-live`
    : action === "stop" ? `/v2/experiments/${at}/stop` : `/v2/experiments/${at}/apply`;
  return api(path, { method: "POST", body: confirm ? { confirm } : undefined });
}

/** Table heads in the preview read as data: sentence case, muted, the body's face. */
function Head({ children, numeric, className }: { children: ReactNode; numeric?: boolean; className?: string }) {
  return <th className={cn("text-muted-foreground h-10 px-3 align-middle text-xs/4 font-medium whitespace-nowrap", numeric ? "text-right" : "text-left", className)}>{children}</th>;
}

function PreviewStatus({ item }: { item: ListedExperiment }) {
  if (item.lifecycle === "Live") return <StatusDot tone="live">Live</StatusDot>;
  // The other states line up with Live's word, with no dot: only live things are marked.
  return (
    <span className="text-muted-foreground inline-flex items-center gap-2 text-[13px]/5">
      <span aria-hidden="true" className="size-2 shrink-0" />
      {item.state === "discarded" ? "Discarded" : item.lifecycle}
    </span>
  );
}

function useExperimentSessions(items: ListedExperiment[]) {
  const read = useMemo(() => {
    const sessions = new Map<string, SessionDetail>();
    return async (ids: string[], signal?: AbortSignal) => {
      await Promise.allSettled(ids.map(async id => {
        if (!sessions.has(id)) sessions.set(id, await getSession(id, signal));
      }));
      return sessions;
    };
  }, []);
  return useRead(read, [...new Set(items.map(item => item.sessionId))]);
}

function PreviewExperiments() {
  const [creating, setCreating] = useState(false);
  const [limit, setLimit] = useState(30);
  const list = useExperiments();
  const items = list.data;
  const shown = items?.slice(0, limit) ?? [];
  const sessions = useExperimentSessions(shown);
  const create = <Button variant="outline" onClick={() => setCreating(true)}><Plus />New experiment</Button>;
  return (
    <>
      <PageHeader title="Experiments" description="Try a change on part of a session's runs before you apply it to all of them."
        actions={items?.length ? create : undefined} />
      <ErrorAlert error={list.error} />
      {list.loading ? <Skeleton className="h-36" /> : items && (items.length ? (
        <>
          <p className="text-muted-foreground -mt-2 mb-4 text-[13px]/5">
            Each experiment moves Draft › Tested › Live › Applied. While it's live, a share of the session's runs get the change.
          </p>
          <TableFrame>
            <Table>
              <TableHeader>
                <TableRow>
                  <Head className="w-[30%]">Experiment</Head>
                  <Head>Session</Head>
                  <Head>Status</Head>
                  <Head className="hidden w-[36%] md:table-cell">Result</Head>
                  <Head numeric className="hidden sm:table-cell">Created</Head>
                  <Head><span className="sr-only">Next step</span></Head>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map(item => <PreviewRow key={item.id} item={item} reloadList={list.reload}
                  session={sessions.data?.get(item.sessionId)} loading={sessions.loading} />)}
              </TableBody>
            </Table>
            {items.length > limit && <Button variant="ghost" className="w-full" onClick={() => setLimit(limit + 30)}>Show more</Button>}
          </TableFrame>
        </>
      ) : (
        <EmptyState title="No experiments yet" icon={<FlaskConical />} action={create}>
          Save a change to one session, test it on an eval set, then try it on part of its live runs.
        </EmptyState>
      ))}
      {creating && <CreateExperiment close={() => setCreating(false)} />}
    </>
  );
}

function PreviewRow({ item, reloadList, session, loading }: {
  item: ListedExperiment; reloadList: () => Promise<void>; session?: SessionDetail; loading: boolean;
}) {
  const detail = useExperiment(item.id);
  const ran = item.state === "running" || item.state === "stopped" || item.state === "promoted";
  // A hidden result column or a row below the fold needs no results request.
  const cell = useRef<HTMLTableCellElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!ran || !cell.current || visible) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setVisible(true);
    });
    observer.observe(cell.current);
    return () => observer.disconnect();
  }, [ran, visible]);
  const results = useRead(getExperimentResults, item.id, undefined, ran && visible);
  const candidate = detail.data?.candidate as Record<string, unknown> | undefined;
  const change = describeChange(candidate);
  const line = detail.data && firstNewLine(candidate, session?.instructions);
  const ready = detail.data && !loading;
  const open = detailPath(item.id);
  return (
    <TableRow lines={2} className="cursor-pointer" onClick={event => {
      if ((event.target as HTMLElement).closest("a,button,[role=dialog]")) return;
      navigate(open);
    }}>
      <TableCell className="max-w-0 whitespace-normal">
        {ready ? <Link to={open} className="text-foreground line-clamp-2 text-sm/5 font-medium text-pretty hover:underline">{line ?? change.title}</Link>
          : detail.error ? <TableName to={open}>{item.id}</TableName> : <Skeleton className="h-4 w-44" />}
        {/* Under a title taken from the instructions, say only what else changes. */}
        {ready && (line ? change.title !== "New instructions" || change.detail : true) && (
          <TableMeta>{line ? [change.title, change.detail].filter(Boolean).join(" · ") : change.detail ?? <span className="font-mono">{item.id}</span>}</TableMeta>
        )}
      </TableCell>
      <TableCell className="max-w-48">
        <span className="block truncate"><InlineLink to={`sessions/${encodeURIComponent(item.sessionId)}`}>{item.sessionKey}</InlineLink></span>
        <TableMeta>{session?.agent ?? (session ? "No agent" : "")}</TableMeta>
      </TableCell>
      <TableCell><PreviewStatus item={item} /></TableCell>
      <TableCell ref={cell} className="text-muted-foreground hidden whitespace-normal md:table-cell">
        <PreviewResult item={item} results={{ ...results, loading: !visible || results.loading }} />
      </TableCell>
      <TableCell numeric className="text-muted-foreground hidden sm:table-cell">{formatDayLabel(item.createdAt)}</TableCell>
      <TableCell numeric><NextStep item={item} detail={detail} reload={async () => { await Promise.all([reloadList(), detail.reload()]); }} /></TableCell>
    </TableRow>
  );
}

function PreviewResult({ item, results }: { item: ListedExperiment; results: { data?: ExperimentResults; error?: unknown; loading: boolean } }) {
  const evals = item.evalRunId && `evals?set=${encodeURIComponent(item.evalSet ?? "")}&run=${encodeURIComponent(item.evalRunId)}`;
  const set = item.evalSet ? <>the <span className="text-foreground">{item.evalSet}</span> eval set</> : "an eval set";
  if (item.state === "draft" || item.state === "discarded") {
    if (!evals) return <>{item.state === "discarded" ? "Discarded without applying" : "Not tested yet"}</>;
    return item.lifecycle === "Tested"
      ? <>Tested on {set} · <InlineLink to={evals}>See results</InlineLink></>
      : <>Testing on {set} · <InlineLink to={evals}>See progress</InlineLink></>;
  }
  if (results.loading) return <Skeleton className="h-4 w-56" />;
  const words = results.data && resultWords(results.data);
  const none = !results.data || words === "No finished runs yet";
  if (item.state === "promoted") return <>Applied to every run{!none && words ? <> · while live, {words}</> : null}</>;
  if (!results.data) return <>Results didn't load</>;
  return <>{item.state === "stopped" ? `Stopped · ${words}` : words}</>;
}

/** A row's next step, confirmed first. None of them deletes anything, so the confirm button isn't red. */
function ConfirmStep({ label, title, description, onConfirm, primary = false, size = "sm" }: {
  label: string; title: string; description: ReactNode; onConfirm: () => Promise<void>; primary?: boolean; size?: "sm" | "default";
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger render={<Button variant={primary ? "default" : "outline"} size={size} />}>{label}</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => void onConfirm()}>{label}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function NextStep({ item, detail, reload }: {
  item: ListedExperiment; detail: { data?: { confirmation?: string; candidate: unknown } }; reload: () => Promise<void>;
}) {
  const [testing, setTesting] = useState(false);
  const [failure, setFailure] = useState<string>();
  const confirmation = detail.data?.confirmation;
  async function run(action: "go-live" | "stop" | "apply") {
    setFailure(undefined);
    try { await write(item.id, action, action === "stop" ? undefined : confirmation); } catch (caught) { setFailure((caught as Error).message); }
    await reload();
  }
  const patch = <code className="bg-muted mt-3 block max-h-[30vh] overflow-auto p-2 text-left text-xs [overflow-wrap:anywhere] whitespace-pre-wrap">
    {JSON.stringify(detail.data?.candidate ?? {}, null, 2)}
  </code>;
  const step = item.state === "draft" && !item.evalRunId ? <Button size="sm" variant="outline" onClick={() => setTesting(true)}>Test</Button>
    : item.state === "draft" && item.lifecycle === "Tested" && confirmation
      ? <ConfirmStep label="Go live" title={`Go live on session “${item.sessionKey}”?`} onConfirm={() => run("go-live")}
        description={<>{item.candidatePercent}% of this session's new runs get these changes, and the rest keep its current setup.{patch}</>} />
      : item.state === "running"
        ? <ConfirmStep label="Stop" title={`Stop the experiment on session “${item.sessionKey}”?`} onConfirm={() => run("stop")}
          description="New runs go back to the session's current setup. Then you can apply the change to every run, or discard it." />
        : item.state === "stopped" && confirmation
          ? <ConfirmStep label="Apply" title={`Apply to session “${item.sessionKey}”?`} onConfirm={() => run("apply")}
            description={<>Every future run on this session gets these changes. Its other settings stay the same.{patch}</>} />
          : item.state === "promoted" ? <span className="text-muted-foreground text-[13px]/5">Done</span> : null;
  return (
    <span className="inline-flex flex-col items-end gap-1">
      {step}
      {failure && <span role="alert" className="text-destructive max-w-48 text-xs/4 whitespace-normal">{failure}</span>}
      {testing && <TestDialog experiment={item.id} close={() => setTesting(false)} />}
    </span>
  );
}
