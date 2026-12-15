import { useState, type FormEvent, type ReactNode } from "react";
import { ConfirmButton, ErrorAlert } from "@/components/common";
import { useSheetGuard } from "@/components/sheet-guard";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { api, useApi } from "@/lib/api";
import { navigate } from "@/lib/router";
import type { EvalRunView, EvalSetSummary } from "../../../v2/worker/src/evals/types";

export function ConfirmChange({ action, subject, patch, children, onConfirm }: {
  action: "Go live" | "Apply" | "Undo"; subject: string; patch: object; children: ReactNode; onConfirm: () => Promise<void>;
}) {
  return (
    <ConfirmButton size="default" label={action} confirm={action} title={`${action} ${action === "Go live" ? "on" : "for"} ${subject}?`}
      description={<>
        {children}
        <code className="bg-muted mt-3 block max-h-[30vh] overflow-auto p-2 text-left text-xs break-all whitespace-pre-wrap">
          {JSON.stringify(patch, null, 2)}
        </code>
      </>} onConfirm={onConfirm} />
  );
}

type SetRef = Pick<EvalSetSummary, "slug" | "version">;

const baseline = '[{"name":"baseline","config":{}}]';

export function TestDialog({ set, experiment, close }: { close: () => void } & (
  { set: SetRef; experiment?: never } | { experiment: string; set?: never }
)) {
  const sets = useApi<{ sets: EvalSetSummary[] }>(experiment ? "/v2/evals/sets" : undefined);
  const [slug, setSlug] = useState("");
  const selected = set ?? sets.data?.sets.find(s => s.slug === slug);
  const [variants, setVariants] = useState(baseline);
  const [budget, setBudget] = useState("");
  const [trials, setTrials] = useState("1");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | Error>();
  const guard = useSheetGuard(!!budget || !!slug || trials !== "1" || variants !== baseline, close, "Your eval hasn’t started.", { busy });

  async function start(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!selected) return setError("Choose an eval set.");
    let configs: unknown;
    try { configs = JSON.parse(variants); } catch { /* Show the expected format below. */ }
    if (!Array.isArray(configs) || !configs.length) return setError("Enter a JSON array of variants.");
    if (!(Number(budget) > 0)) return setError("Enter a budget above zero.");
    setBusy(true);
    try {
      const body = { evalSet: selected.slug, version: selected.version, budget: { maxSpendUsd: Number(budget) } };
      const { id } = experiment
        ? await api<EvalRunView>(`/v2/experiments/${experiment}/test`, { method: "POST", manualRetry: true, body })
        : await api<EvalRunView>("/v2/evals/runs", { method: "POST", manualRetry: true, body: { ...body, variants: configs, trials: Number(trials) } });
      guard.release();
      navigate(`evals?set=${encodeURIComponent(selected.slug)}&run=${encodeURIComponent(id)}`);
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
          <DialogTitle className="break-words">Test {set ? `${set.slug} v${set.version}` : "the current settings and candidate"}</DialogTitle>
          <DialogDescription>
            This leaves live traffic and agent settings unchanged. Replays send the conversation through the selected turn to each model.
            Use providers approved for this data. Prompt cases can use live tools. New model calls and judges are billed.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={start} className="grid gap-4">
          {experiment ? <div className="grid gap-2">
            <Label htmlFor="test-set">Eval set</Label>
            <Select value={slug} onValueChange={setSlug} disabled={busy}>
              <SelectTrigger id="test-set"><SelectValue placeholder="Choose a set" /></SelectTrigger>
              <SelectContent>
                {sets.data?.sets.map(s => <SelectItem key={s.slug} value={s.slug}>{s.slug} · v{s.version}</SelectItem>)}
              </SelectContent>
            </Select>
            {sets.data && !sets.data.sets.length && <p>Save an eval set first.</p>}
          </div> : <div className="grid gap-2">
            <Label htmlFor="eval-variants">Variants (JSON)</Label>
            <Textarea id="eval-variants" className="font-mono" value={variants} onChange={event => setVariants(event.target.value)} spellCheck={false} />
            <p className="text-muted-foreground">Give each variant a name and either config or agent with overrides. The first is the baseline. Replays use the variant model and recorded settings. Set instructions, skills or tools explicitly to compare changes.</p>
          </div>}
          <div className="grid grid-cols-2 gap-3">
            {!experiment && <div className="grid gap-2">
              <Label htmlFor="eval-trials">Trials per case</Label>
              <Input id="eval-trials" type="number" required min={1} max={10} value={trials} onChange={event => setTrials(event.target.value)} />
            </div>}
            <div className="grid gap-2">
              <Label htmlFor="eval-budget">Total budget (USD)</Label>
              <Input id="eval-budget" type="number" required min={0} step="any" value={budget} onChange={event => setBudget(event.target.value)} />
            </div>
          </div>
          <ErrorAlert error={error ?? sets.error} />
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => guard.confirm(close)}>Cancel</Button>
            <Button type="submit" disabled={busy || !selected}>Test</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
