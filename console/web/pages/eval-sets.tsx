import { useEffect, useState, type FormEvent } from "react";
import { EmptyState, ErrorAlert, TabIntro } from "@/components/common";
import { Disclosure } from "@/components/disclosure";
import { failedTurn, TrialDetails } from "@/components/replay";
import { useSheetGuard } from "@/components/sheet-guard";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { RefLink, TableFrame } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { api, pollWhileVisible, useApi } from "@/lib/api";
import { formatDateTime, formatUsdPrecise, plural } from "@/lib/format";
import { Link, navigate, runPath } from "@/lib/router";
import type { EvalCase, EvalRunView, EvalSet, EvalSetSummary } from "../../../v2/worker/src/evals/types";

function CaseSource({ source, failedAt }: { source: EvalCase["source"]; failedAt?: number }) {
  if (!source) return <>Prompt only</>;
  const { agentId, runId, turn } = source;
  return (
    <>
      Replay from turn {turn} · {failedAt && failedAt !== turn && `Failed at turn ${failedAt} · `}
      <RefLink to={runPath(agentId, runId, failedAt ?? turn)}>{runId}</RefLink>
    </>
  );
}

export function EvalSets({ query }: { query: URLSearchParams }) {
  const { data, error } = useApi<{ sets: EvalSetSummary[] }>("/v2/evals/sets");
  if (!data) return error ? <ErrorAlert error={error} /> : <Skeleton className="h-36" />;
  if (!data.sets.length) return <EmptyState title="No eval sets">Accept a suggestion to create your first set.</EmptyState>;
  const slug = query.get("set") || data.sets[0].slug;
  const run = query.get("run");
  return (
    <div className="grid gap-5 text-sm/5">
      <Select value={slug} onValueChange={s => navigate(`evals?set=${encodeURIComponent(s)}`)}>
        <SelectTrigger aria-label="Eval set" className="max-w-full"><SelectValue /></SelectTrigger>
        <SelectContent>
          {data.sets.map(set => <SelectItem key={set.slug} value={set.slug}>{set.slug} · v{set.version}</SelectItem>)}
        </SelectContent>
      </Select>
      {run && /^evr_\w+$/.test(run) ? <Results key={run} id={run} /> :
        data.sets.some(s => s.slug === slug) ? <SetDetail key={slug} slug={slug} /> : <ErrorAlert error="Eval set unavailable." />}
    </div>
  );
}

function SetDetail({ slug }: { slug: string }) {
  const { data: set, error } = useApi<EvalSet>(`/v2/evals/sets/${encodeURIComponent(slug)}`);
  const [starting, setStarting] = useState(false);
  const [pages, setPages] = useState<string[]>([]);
  const query = new URLSearchParams({ evalSet: slug });
  if (pages.length) query.set("cursor", pages.at(-1)!);
  const runs = useApi<{ runs: EvalRunView[]; nextCursor?: string }>(`/v2/evals/runs?${query}`);
  if (!set) return error ? <ErrorAlert error={error} /> : <Skeleton className="h-36" />;
  return (
    <>
      <section>
        <TabIntro action={<Button onClick={() => setStarting(true)}>Run eval</Button>}>
          {plural(set.cases.length, "case")} · Replays use recorded tool results. Prompt cases can call live tools.
        </TabIntro>
        <TableFrame className="divide-y">
          {set.cases.map(c => (
            <div key={c.id} className="grid gap-1 break-words px-3 py-2">
              <p className="font-medium">{c.id}</p>
              <p className="text-muted-foreground text-[13px]/5"><CaseSource source={c.source} /></p>
              <Disclosure title="Prompt and graders" meta={c.input.prompt}>
                <p className="whitespace-pre-wrap">{c.input.prompt}</p>
                <pre className="text-xs whitespace-pre-wrap">{JSON.stringify({ graders: c.graders ?? set.defaults.graders, expected: c.expected }, null, 2)}</pre>
              </Disclosure>
            </div>
          ))}
        </TableFrame>
      </section>
      <section>
        <h2 className="mb-3 font-semibold">Runs</h2>
        <ErrorAlert error={runs.error} />
        {runs.loading ? <Skeleton className="h-24" /> : runs.data && (
          runs.data.runs.length ? <TableFrame className="divide-y">
            {runs.data.runs.map(r => (
              <Link key={r.id} to={`evals?set=${encodeURIComponent(slug)}&run=${encodeURIComponent(r.id)}`} className="hover:bg-muted/50 block px-3 py-2 break-words">
                <p className="font-medium">{r.label || r.id} · v{r.evalSetVersion} · {r.status.replaceAll("_", " ")}</p>
                <p className="text-muted-foreground text-[13px]/5">{formatDateTime(r.createdAt)} · {r.variants.map(v => v.name).join(", ")}
                  {!!r.summary.length && ` · ${r.summary.reduce((n, v) => n + (v.diverged ?? 0), 0)} diverged`}</p>
              </Link>
            ))}
          </TableFrame> : <EmptyState title="No runs yet" />
        )}
        <Pager pages={pages} setPages={setPages} next={runs.data?.nextCursor} loading={runs.loading} />
      </section>
      {starting && <StartEval set={set} close={() => setStarting(false)} />}
    </>
  );
}

const baseline = '[{"name":"baseline","config":{}}]';

function StartEval({ set, close }: { set: EvalSet; close: () => void }) {
  const [variants, setVariants] = useState(baseline);
  const [budget, setBudget] = useState("");
  const [trials, setTrials] = useState("1");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | Error>();
  const guard = useSheetGuard(!!budget || trials !== "1" || variants !== baseline, close, "Your eval hasn’t started.", { busy });

  async function start(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    let configs: unknown;
    try { configs = JSON.parse(variants); } catch { /* Show the expected format below. */ }
    if (!Array.isArray(configs) || !configs.length) return setError("Enter a JSON array of variants.");
    if (!(Number(budget) > 0)) return setError("Enter a budget above zero.");
    setBusy(true);
    try {
      const { id } = await api<EvalRunView>("/v2/evals/runs", {
        method: "POST", manualRetry: true, body: { evalSet: set.slug, version: set.version, variants: configs, trials: Number(trials), budget: { maxSpendUsd: Number(budget) } },
      });
      guard.release();
      navigate(`evals?set=${encodeURIComponent(set.slug)}&run=${encodeURIComponent(id)}`);
    } catch (e) {
      setError(e as Error);
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={guard.onOpenChange}>
      <DialogContent mobile="sheet">
        {guard.prompt}
        <DialogHeader>
          <DialogTitle className="break-words">Run {set.slug} v{set.version}</DialogTitle>
          <DialogDescription>
            Each variant sends the recorded conversation through the selected turn to its model.
            Use providers approved for this data. Prompt cases can use live tools. New model calls and judges are billed.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={start} className="grid gap-4">
          <div className="grid gap-2">
            <Label htmlFor="eval-variants">Variants (JSON)</Label>
            <Textarea id="eval-variants" className="font-mono" value={variants} onChange={event => setVariants(event.target.value)} spellCheck={false} />
            <p className="text-muted-foreground">Give each variant a name and either config or agent with overrides. The first is the baseline. Replays use the variant model and recorded settings. Set instructions, skills or tools explicitly to compare changes.</p>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="grid gap-2">
              <Label htmlFor="eval-trials">Trials per case</Label>
              <Input id="eval-trials" type="number" required min={1} max={10} value={trials} onChange={event => setTrials(event.target.value)} />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="eval-budget">Total budget (USD)</Label>
              <Input id="eval-budget" type="number" required min={0} step="any" value={budget} onChange={event => setBudget(event.target.value)} />
            </div>
          </div>
          <ErrorAlert error={error} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => guard.confirm(close)}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? "Starting…" : "Start eval"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Results({ id }: { id: string }) {
  const [pages, setPages] = useState<string[]>([]);
  const query = new URLSearchParams();
  if (pages.length) query.set("resultsCursor", pages.at(-1)!);
  const { data, loading, error, reload } = useApi<EvalRunView>(`/v2/evals/runs/${encodeURIComponent(id)}?${query}`);
  const active = data?.status === "queued" || data?.status === "running";
  useEffect(() => {
    if (active) return pollWhileVisible(reload, 2_000);
  }, [active, reload]);
  if (!data) return error ? <ErrorAlert error={error} /> : <Skeleton className="h-36" />;

  return (
    <section className="grid gap-3 break-words">
      <Link className="w-fit underline underline-offset-4" to={`evals?set=${encodeURIComponent(data.evalSet)}`}>Back to cases and runs</Link>
      <h2 className="font-medium">{data.label || data.id} · {data.evalSet} v{data.evalSetVersion} · {data.status.replaceAll("_", " ")} · {formatUsdPrecise(data.spend.totalUsd)}</h2>
      {!active && data.results?.some(t => t.metrics?.costPending) &&
        <Button className="w-fit" variant="outline" size="sm" onClick={() => void reload()}>Costs pending · Refresh</Button>}
      <ErrorAlert error={error ?? data.error ?? undefined} />
      {data.summary.map(v => (
        <p key={v.name}>
          <strong>{v.name}</strong> · {v.passed} passed · {v.failed} failed · {v.diverged ?? 0} diverged · {plural(v.runErrors + v.graderErrors, "error")} · {v.skipped} skipped
        </p>
      ))}
      {!!data.results?.length && <TableFrame className="divide-y">
        {data.results.map(trial => (
          <div key={JSON.stringify([trial.variant, trial.caseId, trial.trial])} className="grid gap-1 p-3">
            <h3 className="font-medium">{trial.caseId} · {trial.variant} · Trial {trial.trial} · {trial.status.replaceAll("_", " ")}</h3>
            <p className="text-muted-foreground text-[13px]/5"><CaseSource source={trial.source} failedAt={failedTurn(trial)} /></p>
            <TrialDetails trial={trial} />
            {trial.graders.map(g => <p className="text-muted-foreground" key={g.id}>{g.id} · {g.status} {g.explanation}</p>)}
          </div>
        ))}
      </TableFrame>}
      <Pager pages={pages} setPages={setPages} next={data.resultsNextCursor} loading={loading} />
    </section>
  );
}

function Pager({ pages, setPages, next, loading }: {
  pages: string[]; setPages: (pages: string[]) => void; next?: string | null; loading: boolean;
}) {
  if (!pages.length && !next) return null;
  return (
    <div className="mt-3 flex justify-end gap-2">
      <Button variant="outline" disabled={!pages.length || loading} onClick={() => setPages(pages.slice(0, -1))}>Previous</Button>
      <Button variant="outline" disabled={!next || loading} onClick={() => next && setPages([...pages, next])}>Next</Button>
    </div>
  );
}
