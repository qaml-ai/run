import { useEffect, useState, type FormEvent } from "react";
import { TestDialog } from "@/components/eval-actions";
import { ConfirmButton, EmptyState, ErrorAlert, TabIntro } from "@/components/common";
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
import { usePreview } from "@/lib/preview";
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
  const { data, error, reload } = useApi<{ sets: EvalSetSummary[] }>("/v2/evals/sets");
  const [editing, setEditing] = useState<EvalSet | "new">();
  if (!data) return error ? <ErrorAlert error={error} /> : <Skeleton className="h-36" />;
  const slug = query.get("set") || data.sets[0]?.slug;
  const item = data.sets.find(s => s.slug === slug);
  const run = query.get("run");

  async function refresh(target?: string) {
    setEditing(undefined);
    await reload();
    navigate(`evals?set${target ? "=" + encodeURIComponent(target) : ""}`);
  }

  return (
    <div className="grid gap-5 text-sm/5">
      <div className="flex flex-wrap gap-2">
        {!!data.sets.length && <Select value={slug} onValueChange={s => navigate(`evals?set=${encodeURIComponent(s)}`)}>
          <SelectTrigger aria-label="Eval set" className="max-w-full"><SelectValue /></SelectTrigger>
          <SelectContent>
            {data.sets.map(set => <SelectItem key={set.slug} value={set.slug}>{set.slug} · v{set.version} · {set.lifecycle}</SelectItem>)}
          </SelectContent>
        </Select>}
        <Button variant="outline" onClick={() => setEditing("new")}>New set</Button>
      </div>
      <ErrorAlert error={error} />
      {run && /^evr_\w+$/.test(run) ? <Results key={run} id={run} refreshSets={reload} /> :
        item ? <SetDetail key={item.slug + ":" + item.version} slug={item.slug} edit={setEditing} refresh={refresh} /> :
        !data.sets.length ? <EmptyState title="No eval sets">Accept a suggestion or create a set here.</EmptyState> : <ErrorAlert error="Eval set unavailable." />}
      {editing && <EditSet set={editing === "new" ? undefined : editing} close={() => setEditing(undefined)} saved={refresh} />}
    </div>
  );
}

function EditSet({ set, close, saved }: { set?: EvalSet; close: () => void; saved: (slug: string) => void }) {
  const preview = usePreview();
  const initial = JSON.stringify(set
    ? { name: set.name, description: set.description, defaults: set.defaults, cases: set.cases }
    : { cases: [{ id: "example", input: { prompt: "Say hello" }, graders: [{ type: "contains", value: "hello" }] }] }, null, 2);
  const [slug, setSlug] = useState(set?.slug ?? "");
  const [input, setInput] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const guard = useSheetGuard(input !== initial || (!set && !!slug), close, "Your eval set has unsaved changes.", { busy });

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    let body;
    try { body = JSON.parse(input); } catch { return setError("Enter a valid JSON object."); }
    setBusy(true);
    try {
      const result = await api<EvalSet>(`/v2/evals/sets/${encodeURIComponent(slug.trim())}`, {
        method: "PUT", body: { ...body, expectedVersion: set?.version ?? 0 },
      });
      guard.release();
      saved(result.slug);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={guard.onOpenChange}>
      <DialogContent mobile="sheet">
        {guard.prompt}
        <DialogHeader>
          <DialogTitle>{set ? `Edit ${set.slug} v${set.version}` : "New eval set"}</DialogTitle>
          <DialogDescription>Save writes the complete set. Test runs separately. {preview ? "Neither changes any agent or session." : "Neither action changes agent settings."}</DialogDescription>
        </DialogHeader>
        <form className="grid gap-3" onSubmit={save}>
          {!set && <><Label htmlFor="set-slug">Set slug</Label>
            <Input id="set-slug" required value={slug} disabled={busy} onChange={e => setSlug(e.target.value)} /></>}
          <Label htmlFor="set-json">Set and cases (JSON)</Label>
          <Textarea id="set-json" required className="max-h-[45vh] font-mono" spellCheck={false} value={input} disabled={busy} onChange={e => setInput(e.target.value)} />
          <ErrorAlert error={error} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => guard.confirm(close)}>Cancel</Button>
            <Button disabled={busy || !slug.trim()}>Save</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SetDetail({ slug, edit, refresh }: { slug: string; edit: (set: EvalSet) => void; refresh: () => void }) {
  const [failure, setFailure] = useState<string>();
  const [deleting, setDeleting] = useState(false);
  async function remove() {
    setDeleting(true);
    try {
      await api(`/v2/evals/sets/${encodeURIComponent(slug)}`, { method: "DELETE" });
      refresh();
    } catch (e) {
      setFailure((e as Error).message);
      setDeleting(false);
    }
  }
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
        <ErrorAlert error={failure} />
        <TabIntro action={!deleting && <div className="flex flex-wrap gap-2">
          <ConfirmButton size="default" label="Delete" title={`Delete ${set.slug}?`} confirm="Delete set"
            description="Everyone on this account will lose access to the set. This can’t be undone." onConfirm={remove} />
          <Button variant="outline" onClick={() => edit(set)}>Edit</Button>
          <Button onClick={() => setStarting(true)}>Test</Button>
        </div>}>
          <strong>{set.lifecycle}</strong> · {plural(set.cases.length, "case")} · Replays use recorded tool results. Prompt cases can call live tools.
        </TabIntro>
        <TableFrame className="divide-y">
          {set.cases.map(c => (
            <div key={c.id} className="grid gap-1 break-words px-3 py-2">
              <p className="font-medium">{c.id} · {set.lifecycle}</p>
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
                <p className="font-medium">{r.lifecycle} · {r.label || r.id} · v{r.evalSetVersion} · {r.status.replaceAll("_", " ")}</p>
                <p className="text-muted-foreground text-[13px]/5">{formatDateTime(r.createdAt)} · {r.variants.map(v => v.name).join(", ")}
                  {!!r.summary.length && ` · ${r.summary.reduce((n, v) => n + (v.diverged ?? 0), 0)} diverged`}</p>
              </Link>
            ))}
          </TableFrame> : <EmptyState title="No runs yet" />
        )}
        <Pager pages={pages} setPages={setPages} next={runs.data?.nextCursor} loading={runs.loading} />
      </section>
      {starting && <TestDialog set={set} close={() => setStarting(false)} />}
    </>
  );
}

function Results({ id, refreshSets }: { id: string; refreshSets: () => Promise<void> }) {
  const [pages, setPages] = useState<string[]>([]);
  const query = new URLSearchParams();
  if (pages.length) query.set("resultsCursor", pages.at(-1)!);
  const { data, loading, error, reload } = useApi<EvalRunView>(`/v2/evals/runs/${encodeURIComponent(id)}?${query}`);
  const active = data?.status === "queued" || data?.status === "running";
  useEffect(() => {
    if (active) return pollWhileVisible(reload, 2_000);
  }, [active, reload]);
  useEffect(() => {
    if (data?.lifecycle === "Tested") void refreshSets();
  }, [data?.lifecycle, refreshSets]);
  if (!data) return error ? <ErrorAlert error={error} /> : <Skeleton className="h-36" />;

  return (
    <section className="grid gap-3 break-words">
      <Link className="w-fit underline underline-offset-4" to={`evals?set=${encodeURIComponent(data.evalSet)}`}>Back to cases and runs</Link>
      <h2 className="font-medium">{data.lifecycle} · {data.label || data.id} · {data.evalSet} v{data.evalSetVersion} · {data.status.replaceAll("_", " ")} · {formatUsdPrecise(data.spend.totalUsd)}</h2>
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
