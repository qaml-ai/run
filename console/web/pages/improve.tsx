import { useEffect, useState } from "react";
import { CodeBlock, ConfirmButton, ErrorAlert } from "@/components/common";
import { Disclosure } from "@/components/disclosure";
import { useSheetGuard } from "@/components/sheet-guard";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { waitingForUpdate } from "@/lib/updating";
import { api, ApiError, pollWhileVisible, useApi } from "@/lib/api";
import { formatDuration, formatUsd, plural } from "@/lib/format";

export interface ChangeSummary {
  id: string;
  revision: number;
  state: "draft" | "dismissed" | "applied";
  target: { agent?: string; definitionSlug?: string };
  configHash: string;
  kind: "instructions" | "tools" | "skills" | "model";
  reason: string;
  evalRunId?: string;
}

interface Result {
  status: string;
  evalSet?: string;
  version?: number;
  canApply: boolean;
  ranking?: {
    name: string; verdict: string; passed: number; planned: number; diverged: number; errored: number;
    skipped: number; protectedRegressions: string[]; lift: number | null; costUsd: number | null; latencyMs: number | null;
  }[];
  experimentDraft?: unknown;
}

export interface Improvement extends ChangeSummary {
  patch: Record<string, unknown>;
  benefit: string;
  risk: string;
  evidence: { runId: string; url: string; suggestionId?: string; accepted?: { slug: string; version: number; caseId: string } }[];
  result?: Result;
}

const pretty = (value: unknown) => JSON.stringify(value, null, 2);
const hints = {
  instructions: "Keep the instructions focused on this issue.",
  skills: "Add one existing skill by name.",
  model: "Choose an available catalog model from the same provider with compatible inputs.",
  tools: "Edit only the tool description.",
};

function SourceCase({ id }: { id: string }) {
  const [show, setShow] = useState(false);
  const source = useApi<{ summary: string; case: unknown }>(show ? `/v2/evals/suggestions/${encodeURIComponent(id)}` : undefined);
  return (
    <Disclosure title={`Suggested eval · ${id}`} open={show} onOpenChange={setShow}>
      <ErrorAlert error={source.error} />
      {source.data && <>
        <p className="break-words">{source.data.summary}</p>
        <CodeBlock code={pretty(source.data.case)} language="json" />
      </>}
    </Disclosure>
  );
}

function Comparison({ change }: { change: Improvement }) {
  const { result, evalRunId, id } = change;
  if (!evalRunId) return null;
  return (
    <section className="grid min-w-0 gap-2 break-words border-t pt-4">
      <h3 className="font-semibold" role="status">{result?.evalSet ? `${result.evalSet} v${result.version} · ${result.status}` : result?.status === "expired" ? "Test expired" : "Test"}</h3>
      <code className="text-muted-foreground break-all">{evalRunId}</code>
      {result?.ranking?.map(row => (
        <div key={row.name} className="border-l-2 pl-3">
          <p className="font-medium">{row.name === id ? "This change" : row.name === "baseline" ? "Unchanged" : row.name} · {row.verdict}</p>
          <p>{row.passed}/{row.planned} passed{row.lift != null && row.name !== "baseline" && ` · ${row.lift > 0 ? "+" : ""}${+(row.lift * 100).toFixed(2)} percentage points`}</p>
          <p>{row.diverged} diverged · {row.errored} errored · {row.skipped} skipped</p>
          <p className="text-muted-foreground">Mean cost {formatUsd(row.costUsd)} · Median latency {formatDuration(row.latencyMs)}</p>
          {!!row.protectedRegressions.length && <p className="text-destructive">Protected cases regressed · {row.protectedRegressions.join(", ")}</p>}
        </div>
      ))}
      {result?.ranking?.some(row => row.verdict === "inconclusive") &&
        <p>Small samples, mixed results or incomplete data can leave a comparison inconclusive.</p>}
      {result?.experimentDraft != null && (
        <Disclosure title="Live A/B draft" reveal>
          <p>Copy the draft to plan an experiment. No traffic has been assigned.</p>
          <CodeBlock code={pretty(result.experimentDraft)} language="json" />
        </Disclosure>
      )}
    </section>
  );
}

export function ImprovementSheet({ draft, candidates, onTest, onClose, onDone }: {
  draft: Improvement;
  candidates: ChangeSummary[];
  onTest: () => void;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [change, setChange] = useState(draft);
  const [patch, setPatch] = useState(() => pretty(draft.patch));
  const [slug, setSlug] = useState("");
  const [version, setVersion] = useState("");
  const [trials, setTrials] = useState("1");
  const [budget, setBudget] = useState("");
  const [others, setOthers] = useState<ChangeSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | Error>();
  const applied = change.state === "applied";
  const sets = useApi<{ sets: { slug: string; version: number; caseCount: number }[] }>(applied ? undefined : "/v2/evals/sets");
  const selected = sets.data?.sets.find(item => item.slug === slug);
  const { target, configHash, revision, result, evalRunId } = change;
  const id = encodeURIComponent(change.id);
  const subject = target.agent ? `agent ${target.agent}` : `definition ${target.definitionSlug}`;
  const alternatives = candidates.filter(c => c.id !== change.id && c.state === "draft" && c.configHash === configHash
    && c.target.agent === target.agent && c.target.definitionSlug === target.definitionSlug);
  const running = result?.status === "queued" || result?.status === "running";
  const verdict = result?.ranking?.find(row => row.name === change.id)?.verdict;
  const dirty = patch !== pretty(change.patch);
  const configuring = !!(slug || budget || trials !== "1" || others.length);
  const guard = useSheetGuard(dirty || configuring, onClose, "Your edits or test settings haven't been saved.", { busy });

  function clearSettings() {
    setBudget("");
    setSlug("");
    setVersion("");
    setTrials("1");
    setOthers([]);
  }

  useEffect(() => {
    if (!running) return;
    const controller = new AbortController();
    const stop = pollWhileVisible(async () => {
      if (waitingForUpdate(controller.signal)) return;
      try {
        const next = await api<Improvement>(`/v2/improvements/${id}`, { signal: controller.signal });
        if (next.revision !== revision || next.evalRunId !== evalRunId) throw new Error("Change updated. Close and reopen it to review.");
        if (!controller.signal.aborted) {
          setChange(next);
          setError(undefined);
        }
      } catch (e) {
        if (!controller.signal.aborted) setError((e as Error).message);
      }
    }, 3000);
    return () => { controller.abort(); stop(); };
  }, [id, revision, evalRunId, running]);

  async function update(action: "edit" | "dismiss" | "test" | "apply") {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (action === "dismiss") {
        await api(`/v2/improvements/${id}/dismiss`, { method: "POST", body: { revision } });
        onDone("Change dismissed.");
      } else if (action === "apply") {
        await api(`/v2/improvements/${id}/apply`, { method: "POST", body: { revision, evalRunId } });
        onDone(`Applied the change to ${subject}.`);
      } else if (action === "edit") {
        let parsed: unknown;
        try { parsed = JSON.parse(patch); } catch { throw new Error("Enter a valid JSON patch."); }
        const saved = await api<Improvement>(`/v2/improvements/${id}/edit`, { method: "POST", body: { revision, patch: parsed } });
        setChange(saved);
        setPatch(pretty(saved.patch));
      } else {
        if (!selected) throw new Error("Choose an eval set.");
        if (!(Number(budget) > 0)) throw new Error("Enter a positive total budget.");
        setChange(await api<Improvement>(`/v2/improvements/${id}/test`, {
          method: "POST", manualRetry: true,
          body: {
            revision, evalSet: selected.slug, version: Number(version || selected.version), trials: Number(trials),
            budget: { maxSpendUsd: Number(budget) },
            others: others.length ? others.map(({ id, revision }) => ({ id, revision })) : undefined,
          },
        }));
        clearSettings();
        onTest();
      }
    } catch (e) {
      setError(e instanceof ApiError && e.status === 409 ? e.message + " Review the latest revision or generate fresh suggestions." : e as Error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open onOpenChange={guard.onOpenChange}>
      <SheetContent>
        {guard.prompt}
        <SheetHeader>
          <SheetTitle className="break-words">{applied ? "Applied to" : "Improve"} {subject}</SheetTitle>
          <SheetDescription className="break-words">{change.reason}</SheetDescription>
        </SheetHeader>
        <SheetBody>
          <section className="grid gap-2 break-words">
            <p><strong>Expected benefit</strong> · {change.benefit}</p>
            <p><strong>Risk</strong> · {change.risk}</p>
            {change.evidence.map(({ runId, url, suggestionId, accepted }) => (
              <div key={runId} className="grid gap-1">
                <a href={url} target="_blank" rel="noreferrer" className="w-fit break-all underline underline-offset-4">Run {runId}</a>
                {suggestionId && <SourceCase id={suggestionId} />}
                {accepted && <p>Accepted in {accepted.slug} v{accepted.version} · {accepted.caseId}</p>}
              </div>
            ))}
          </section>
          <div className="grid gap-1.5">
            <Label htmlFor="improvement-patch">{applied ? "Applied" : "Proposed"} patch (JSON)</Label>
            <p className="text-muted-foreground break-all">Base <code>{configHash}</code> · Revision {revision}</p>
            <Textarea id="improvement-patch" className="max-h-64 font-mono" spellCheck={false} value={patch}
              readOnly={applied} disabled={busy || running} onChange={e => setPatch(e.target.value)} />
            {!applied && <p className="text-muted-foreground">{hints[change.kind]} Saving requires a new test before applying.</p>}
          </div>
          {!dirty && <Comparison change={change} />}
          {!applied && !dirty && !running && (
            <form className="grid gap-3 border-t pt-4" onSubmit={e => { e.preventDefault(); void update("test"); }}>
              <Label htmlFor="improve-set">Test against the unchanged configuration</Label>
              <Select value={slug} onValueChange={value => { setSlug(value); setVersion(""); }} disabled={busy}>
                <SelectTrigger id="improve-set" className="w-full"><SelectValue placeholder="Choose an eval set" /></SelectTrigger>
                <SelectContent>
                  {sets.data?.sets.map(s => <SelectItem key={s.slug} value={s.slug}>{s.slug} · v{s.version} · {plural(s.caseCount, "case")}</SelectItem>)}
                </SelectContent>
              </Select>
              {sets.data && !sets.data.sets.length && <p>Accept a suggested eval to create a set first.</p>}
              {!!alternatives.length && (
                <Disclosure title="Compare other changes" meta={`${others.length} of 3 selected`}>
                  <p>Each runs separately against the same baseline. Showing changes on this page with the same base.</p>
                  {alternatives.map(other => {
                    const checked = others.includes(other);
                    return (
                      <label key={other.id} className="flex items-start gap-2 break-words">
                        <Checkbox checked={checked} disabled={busy || (!checked && others.length >= 3)}
                          onCheckedChange={on => setOthers(on ? [...others, other] : others.filter(c => c !== other))} />
                        <span>{other.kind} · {other.reason} · <code>{other.id}</code></span>
                      </label>
                    );
                  })}
                </Disclosure>
              )}
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                <div className="grid gap-1.5">
                  <Label htmlFor="improve-version">Set version</Label>
                  <Input id="improve-version" type="number" min={1} max={selected?.version} disabled={busy || !selected}
                    placeholder={selected?.version.toString()} value={version} onChange={e => setVersion(e.target.value)} />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="improve-trials">Trials per case</Label>
                  <Input id="improve-trials" type="number" required min={1} max={10} disabled={busy} value={trials} onChange={e => setTrials(e.target.value)} />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="improve-budget">Total budget (USD)</Label>
                  <Input id="improve-budget" type="number" step="any" required min={0} disabled={busy} value={budget} onChange={e => setBudget(e.target.value)} />
                </div>
              </div>
              <p className="text-muted-foreground">New calls are billed. Ordinary evals can invoke live tools and code graders. Cases tagged <code>protected</code> must not regress.</p>
              <div className="flex flex-wrap gap-2">
                <Button disabled={busy || !sets.data?.sets.length} type="submit">Run comparison</Button>
                {configuring && <Button type="button" variant="outline" disabled={busy} onClick={clearSettings}>Reset test settings</Button>}
              </div>
            </form>
          )}
        </SheetBody>
        <ErrorAlert error={error ?? sets.error} className="mx-5 w-auto" />
        <SheetFooter>
          <Button variant="outline" disabled={busy} onClick={() => guard.confirm(onClose)}>Close</Button>
          {dirty ? <Button disabled={busy} onClick={() => void update("edit")}>Save change</Button>
            : !applied && !busy && !running && !configuring && <>
              <ConfirmButton size="default" label="Dismiss" title="Dismiss this change?" description="Scanning again won’t reopen it."
                confirm="Dismiss change" onConfirm={() => update("dismiss")} />
              {result?.canApply && evalRunId && <ConfirmButton size="default" label="Apply" title={`Apply to ${subject}?`}
                description={`Write revision ${revision} tested in ${evalRunId} (${verdict}). This updates only this ${target.agent ? "agent" : "definition"}. No experiment starts.`}
                confirm="Apply change" onConfirm={() => update("apply")} />}
            </>}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
