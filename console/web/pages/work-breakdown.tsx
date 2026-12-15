import { useState } from "react";
import { ErrorAlert, useCopyFeedback } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";

interface Plan {
  chunks: {
    id: string; scope: string; paths: string[]; dependsOn: string[]; modelClass: string; deliverable: string;
    acceptance: { evalSet: string; version: number; caseIds: string[]; check: string; fullSet: boolean };
  }[];
}

export function WorkBreakdown({ agent, definitionSlug }: { agent?: string; definitionSlug?: string }) {
  const [plan, setPlan] = useState<Plan>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { copied, copy } = useCopyFeedback();

  async function compute(data: FormData) {
    setBusy(true);
    try {
      const ids = String(data.get("cases")).trim();
      let change;
      try {
        change = JSON.parse(String(data.get("change")));
      } catch {
        throw new Error("Enter valid JSON for the proposed change.");
      }
      const { id, target, patch } = change ?? {};
      setPlan(await api<Plan>("/v2/evals/work-breakdown", {
        method: "POST",
        body: { id, target, patch, evalSet: String(data.get("set")).trim(), version: Number(data.get("version")),
          caseIds: ids ? ids.split(/[,\s]+/) : undefined },
      }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="mb-6 rounded-md border p-4 text-sm">
      <summary className="cursor-pointer font-medium">Plan parallel work</summary>
      <p className="my-3 text-muted-foreground">Paste a suggestion or edit the example. Omit credentials. Planning won’t run evals or change the agent.</p>
      <form onSubmit={e => { e.preventDefault(); void compute(new FormData(e.currentTarget)); }}
        onChange={() => { setPlan(undefined); setError(undefined); }}>
        <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-3">
          <Label className="grid sm:col-span-3">Proposed change (JSON)
            <Textarea name="change" required rows={6} className="font-mono" defaultValue={JSON.stringify({
              target: agent ? { agent } : definitionSlug ? { definitionSlug } : { agent: "" },
              patch: { instructions: "Confirm order status before replying." },
            }, null, 2)} />
          </Label>
          <Label className="grid">Eval set<Input name="set" required placeholder="support" /></Label>
          <Label className="grid">Version<Input name="version" type="number" min={1} required /></Label>
          <Label className="grid">Case IDs<Input name="cases" placeholder="All cases by default" /></Label>
          <Button className="w-fit" type="submit">{busy ? "Planning…" : "Create breakdown"}</Button>
        </fieldset>
      </form>
      <ErrorAlert error={error} />
      {plan && <>
        <div className="mt-4 flex items-center justify-between">
          <strong>Work chunks</strong>
          <Button variant="outline" onClick={() => void copy(JSON.stringify(plan, null, 2)).catch(() => setError("Could not copy the plan."))}>
            {copied ? "Copied" : "Copy as JSON"}
          </Button>
        </div>
        <ol className="divide-y break-words">
          {plan.chunks.map(({ id, modelClass, scope, paths, dependsOn, acceptance: a, deliverable }) => (
            <li className="space-y-1 py-3" key={id}>
              <strong>{id} · {modelClass}</strong>
              <p>{scope}</p>
              <code>{paths.join(", ")}</code>
              <p>{dependsOn.length ? "After " + dependsOn.join(", ") : "Independent"} · Return {deliverable}</p>
              <p className="text-muted-foreground">{a.evalSet} v{a.version} · {a.fullSet && "Full set · "}{a.caseIds.join(", ")}. {a.check}</p>
            </li>
          ))}
        </ol>
      </>}
    </details>
  );
}
