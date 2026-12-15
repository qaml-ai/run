import { useState, type FormEvent, type ReactNode } from "react";
import { FlaskConical, Plus } from "lucide-react";
import { CodeBlock, ConfirmButton, EmptyState, ErrorAlert, PageHeader } from "@/components/common";
import { ConfirmChange, TestDialog } from "@/components/eval-actions";
import { useSheetGuard } from "@/components/sheet-guard";
import { StatusBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFrame, TableHead, TableHeader, TableMeta, TableName, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { api, useApi } from "@/lib/api";
import { formatCount, formatDateTime, formatDuration, formatUsd } from "@/lib/format";
import { Link, navigate, useSearch } from "@/lib/router";

type Experiment = {
  id: string; agentKey: string; candidate: object; candidatePercent: number; createdAt: number;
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

function State({ state, lifecycle }: Experiment) {
  return lifecycle === "Live" ? <StatusBadge tone="live">Live</StatusBadge>
    : <span className="text-muted-foreground text-[13px]">{lifecycle}
      {(state === "stopped" || state === "discarded") && ` · ${state}`}
    </span>;
}

export function ExperimentsPage() {
  const id = new URLSearchParams(useSearch()).get("id");
  return id && /^[\w-]+$/.test(id) ? <ExperimentDetail key={id} id={id} /> : <Experiments />;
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
          <DialogDescription>Saving a draft leaves all traffic on the current settings.</DialogDescription>
        </DialogHeader>
        <form className="grid min-w-0 gap-4" onSubmit={save}>
          <div className="grid gap-1.5">
            <Label htmlFor="target">Agent key</Label>
            <Input id="target" value={agent} onChange={e => setAgent(e.target.value)} required placeholder="support" />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="percent">Candidate traffic (%)</Label>
            <Input id="percent" type="number" min={0} max={100} step="any" value={percent} onChange={e => setPercent(e.target.value)} required />
            <p className="text-muted-foreground">Each actor stays in one arm. Without an actor, all runs share one assignment.</p>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="patch">Candidate changes (JSON)</Label>
            <Textarea id="patch" required spellCheck={false} className="max-h-52 font-mono" value={patch}
              onChange={e => setPatch(e.target.value)} placeholder='{"instructions":"Answer in one sentence."}' />
            <p className="text-muted-foreground">Replace instructions, model, thinkingLevel, builtins, builtinTools, tools or skills. Omitted fields stay unchanged.</p>
          </div>
          <ErrorAlert error={error} />
          <DialogFooter>
            <Button variant="outline" type="button" onClick={() => guard.confirm(close)}>Cancel</Button>
            <Button disabled={busy}>Save</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ExperimentDetail({ id }: { id: string }) {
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
          <PageHeader title={data.agentKey} status={<State {...data} />}
            description={<><code>{data.id}</code> · {100 - data.candidatePercent}% control · {data.candidatePercent}% candidate</>}
            actions={busy ? <span role="status">Updating…</span> : <>
              {(state === "draft" || state === "stopped") &&
                <ConfirmButton size="default" label="Discard" title="Discard this experiment?" confirm="Discard experiment"
                  description="The agent’s settings will stay unchanged. You can still see the results."
                  onConfirm={() => refresh(() => api(`/v2/experiments/${id}/discard`, { method: "POST" }))} />}
              {state === "draft" && <Button onClick={() => setTesting(true)}>Test</Button>}
              {state === "draft" && data.confirmation && <ConfirmChange action="Go live" subject={data.agentKey} patch={data.candidate} onConfirm={() => confirm("go-live")}>
                Assign {data.candidatePercent}% of actors to these changes on new live runs. The other {100 - data.candidatePercent}% keep current settings.
                Runs without an actor share one assignment. Stop ends new assignments.
              </ConfirmChange>}
              {state === "running" && <Button onClick={() => refresh(() => api(`/v2/experiments/${id}/stop`, { method: "POST" }))}>Stop</Button>}
              {state === "stopped" && data.confirmation && <ConfirmChange action="Apply" subject={data.agentKey} patch={data.candidate} onConfirm={() => confirm("apply")}>
                Replace these settings on the stored agent for all actors on future runs. Other settings stay unchanged.
              </ConfirmChange>}
              {data.canUndo && data.confirmation && <ConfirmChange action="Undo" subject={data.agentKey} patch={data.candidate} onConfirm={() => confirm("undo")}>
                Restore the previous settings for all actors on future runs. This reverses these changes and leaves traffic stopped.
              </ConfirmChange>}
            </>} />
          {(state === "draft" || state === "stopped" || state === "promoted") && !data.confirmation &&
            <p className="mb-4">camelRun is updating. Refresh to review changes to live traffic.</p>}
          {state === "promoted" && data.canUndo === false &&
            <p className="mb-4">There is no matching previous configuration to restore. Review the current settings before making another change.</p>}
          {testing && <TestDialog experiment={id} close={() => setTesting(false)} />}
          {data.evalRunId && <Link className="mb-4 block break-all underline" to={`evals?set=${encodeURIComponent(data.evalSet ?? "")}&run=${encodeURIComponent(data.evalRunId)}`}>Test results · {data.evalRunId}</Link>}
          <CodeBlock filename="Candidate changes" language="JSON" code={JSON.stringify(data.candidate, null, 2)} />
          <div className="mt-6 mb-3 flex items-center justify-between">
            <h2 className="font-semibold">Results</h2>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => refresh()}>Refresh</Button>
          </div>
          <ErrorAlert error={results.error} />
          {results.data && <Comparison {...results.data} />}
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

function Comparison({ control, candidate, significance }: Results) {
  const metric = (label: string, read: (arm: Arm) => ReactNode) => (
    <TableRow>
      <TableCell className="whitespace-normal">{label}</TableCell>
      <TableCell numeric>{read(control)}</TableCell>
      <TableCell numeric>{read(candidate)}</TableCell>
    </TableRow>
  );
  return (
    <>
      <p className="mb-3 text-sm">{significance}</p>
      <TableFrame>
        <Table className="max-sm:[&_td]:px-1.5 max-sm:[&_th]:px-1.5">
          <TableHeader>
            <TableRow><TableHead>Metric</TableHead><TableHead numeric>Control</TableHead><TableHead numeric>Candidate</TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {metric("Finished runs", a => formatCount(a.runs))}
            {metric("Completed", a => outcome(a.completed, a.completionRate))}
            {metric("Failed", a => outcome(a.failed, a.failureRate))}
            {metric("Runs with a goal hit", a => outcome(a.goalHits, a.goalRate))}
            {metric("Billed cost", a => formatUsd(a.costUsd))}
            {metric("Latency p50", a => formatDuration(a.p50Ms))}
            {metric("Latency p90", a => formatDuration(a.p90Ms))}
          </TableBody>
        </Table>
      </TableFrame>
      <p className="text-muted-foreground mt-3 text-[13px]/5">
        Rates use finished runs, including cancellations. Ranges show 95% Wilson intervals. Repeated runs by one actor can be correlated.
      </p>
    </>
  );
}
