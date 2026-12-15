import { useEffect, useState, type FormEvent } from "react";
import { GitFork } from "lucide-react";
import { ErrorAlert } from "@/components/common";
import { Disclosure } from "@/components/disclosure";
import { ModelCombobox } from "@/components/model-combobox";
import { useSheetGuard } from "@/components/sheet-guard";
import { ToolPicker } from "@/components/tool-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { api, pollWhileVisible, useApi, type AgentDetail } from "@/lib/api";
import { formatUsdPrecise } from "@/lib/format";
import { navigate, useSearch } from "@/lib/router";
import { sameItems } from "@/lib/utils";

type Source = { agent: AgentDetail; runId: string };
type Point = { turn: number; atSeq: number; after: string };
type ReplayRun = {
  status: string;
  cancelling?: boolean;
  error?: { message: string };
  replay: { agentId: string; runId: string; turn: number; original: { text: string; calls: string[] } };
  results: {
    trial: number;
    status: string;
    outputExcerpt: string | null;
    metrics: { costUsd: number; costPending?: boolean };
    error?: { message: string };
    replay?: { calls: string[]; divergence?: { turn: number; expected: string[]; actual: string[]; reason?: string } };
  }[];
};

/** Keep the eval ID in the run link so refreshing or sharing it reopens the comparison. */
export function Replay({ agent, runId }: Source) {
  const [editing, setEditing] = useState(false);
  const id = new URLSearchParams(useSearch()).get("replay");
  return (
    <div className="grid gap-3">
      <Button variant="outline" className="justify-self-start" onClick={() => setEditing(true)}>
        <GitFork data-icon="inline-start" />Replay from a turn
      </Button>
      {editing && <ReplaySheet agent={agent} runId={runId} close={() => setEditing(false)} />}
      {id && /^evr_\w+$/.test(id) && <Comparison key={id} id={id} agent={agent} runId={runId} />}
    </div>
  );
}

function ReplaySheet({ agent, runId, close }: Source & { close: () => void }) {
  const path = `/v2/agents/${encodeURIComponent(agent.id)}/runs/${encodeURIComponent(runId)}`;
  const points = useApi<{ replayPoints: Point[] }>(`${path}?include=replayPoints`);
  const [turn, setTurn] = useState("");
  const first = String(points.data?.replayPoints?.[0]?.turn ?? "");
  const selected = turn || first;
  const [replaceInstructions, setReplaceInstructions] = useState(false);
  const [instructions, setInstructions] = useState("");
  const [model, setModel] = useState(agent.model);
  const [builtins, setBuiltins] = useState(agent.builtins);
  const [extra, setExtra] = useState("");
  const [trials, setTrials] = useState("1");
  const [budget, setBudget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const overrides = {
    ...(replaceInstructions && { instructions }),
    ...(model !== agent.model && { model }),
    ...(!sameItems(builtins, agent.builtins) && { builtins }),
  };
  const dirty = !!(selected !== first || instructions || extra || budget || trials !== "1" || Object.keys(overrides).length);
  const guard = useSheetGuard(dirty, close, "Your replay hasn't started.", { busy });

  async function start(event: FormEvent) {
    event.preventDefault();
    if (busy || !selected || !(Number(budget) > 0)) return;
    let options: unknown;
    try { options = JSON.parse(extra.trim() || "{}"); } catch { /* Report the expected shape below. */ }
    if (!options || typeof options !== "object" || Array.isArray(options)
      || Object.keys(options).some(key => !["builtins", "builtinTools", "skills", "tools", "thinkingLevel"].includes(key))) {
      setError("Enter a JSON object with builtins, builtinTools, skills, tools or thinkingLevel.");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const { id } = await api<{ id: string }>(`${path}/replay`, {
        method: "POST",
        body: { turn: Number(selected), overrides: { ...overrides, ...options }, tools: "recorded", trials: Number(trials), budget: { maxSpendUsd: Number(budget) } },
      });
      guard.release();
      close();
      navigate(`agents/${agent.id}/runs?run=${encodeURIComponent(runId)}&replay=${encodeURIComponent(id)}`, { replace: true });
    } catch (caught) {
      setError((caught as Error).message);
      setBusy(false);
    }
  }

  return (
    <Sheet open onOpenChange={guard.onOpenChange}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>Replay from a turn</SheetTitle>
          <SheetDescription>
            Start with the recorded prompt and tools and the agent’s current model.
            Each trial runs in isolation using recorded tool and web results. A call with no match stops that trial.
          </SheetDescription>
        </SheetHeader>
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={start}>
          <SheetBody>
            {points.error ? <ErrorAlert error={points.error} /> : !points.data ? <p>Loading turns…</p> :
              !selected ? <p>This run has no turns available for replay.</p> : (
              <>
                <div className="grid grid-cols-[minmax(0,1fr)] gap-2">
                  <Label htmlFor="replay-turn">Start at</Label>
                  <Select value={selected} onValueChange={setTurn}>
                    <SelectTrigger id="replay-turn" className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {points.data.replayPoints.map(point => (
                        <SelectItem key={point.atSeq} value={String(point.turn)}>Turn {point.turn} · after {point.after}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-2">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="replace-instructions">Replace recorded instructions</Label>
                    <Switch id="replace-instructions" checked={replaceInstructions} onCheckedChange={setReplaceInstructions} />
                  </div>
                  {replaceInstructions && <Textarea aria-label="Instructions" className="max-h-56" value={instructions}
                    placeholder="Write new instructions or leave empty to clear them." onChange={event => setInstructions(event.target.value)} />}
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="replay-model">Model</Label>
                  <ModelCombobox id="replay-model" value={model} onChange={setModel} clearable={false} />
                </div>
                <Disclosure title="Tools and skills" meta={overrides.builtins || extra ? "Customized" : "Recorded"}>
                  <p className="text-muted-foreground">
                    Changing tools rebuilds the tool list from the agent’s current settings, shown below.
                    Only matching recorded results are available.
                  </p>
                  <ToolPicker value={builtins} onChange={setBuiltins} />
                  <div className="grid gap-2">
                    <Label htmlFor="replay-extra" optional>Additional overrides as JSON</Label>
                    <p className="text-muted-foreground">
                      Replace builtinTools, skills or custom tools, or set thinkingLevel. Setting builtins here replaces
                      the choices above. Use [] to clear a list. Give only the name, description and parameters for each custom tool.
                    </p>
                    <Textarea id="replay-extra" className="font-mono" value={extra} onChange={event => setExtra(event.target.value)}
                      spellCheck={false} placeholder='{"builtinTools":["read"],"skills":[],"tools":[]}' />
                  </div>
                </Disclosure>
                <div className="grid grid-cols-2 gap-3">
                  <div className="grid gap-2">
                    <Label htmlFor="replay-trials">Trials</Label>
                    <Input type="number" id="replay-trials" required min={1} max={10} value={trials} onChange={event => setTrials(event.target.value)} />
                  </div>
                  <div className="grid gap-2">
                    <Label htmlFor="replay-budget">Total budget (USD)</Label>
                    <Input type="number" id="replay-budget" required step="any" min={0} value={budget} onChange={event => setBudget(event.target.value)} />
                  </div>
                  <p className="text-muted-foreground col-span-2">New model calls are billed. Reusing recorded results is free.</p>
                </div>
              </>
            )}
          </SheetBody>
          <ErrorAlert error={error} className="mx-5" />
          <SheetFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => guard.confirm(close)}>Cancel</Button>
            <Button type="submit" disabled={!selected || busy || !(Number(budget) > 0)}>{busy ? "Starting…" : "Start replay"}</Button>
          </SheetFooter>
        </form>
        {guard.prompt}
      </SheetContent>
    </Sheet>
  );
}

const callNames = (calls: string[]) => calls.join(" → ") || "No calls";

function Comparison({ agent, runId, id }: Source & { id: string }) {
  const { data, error, reload } = useApi<ReplayRun>(`/v2/evals/runs/${encodeURIComponent(id)}`);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string>();
  const matches = data?.replay?.agentId === agent.id && data.replay.runId === runId;
  const active = matches && (data.status === "queued" || data.status === "running");
  useEffect(() => {
    if (active) return pollWhileVisible(reload, 2_000);
  }, [active, reload]);

  async function cancel() {
    setCancelling(true);
    setCancelError(undefined);
    try {
      await api(`/v2/evals/runs/${encodeURIComponent(id)}/cancel`, { method: "POST", body: {} });
      await reload();
    } catch (caught) {
      setCancelError((caught as Error).message);
      setCancelling(false);
    }
  }

  if (!data) return error ? <ErrorAlert error={error} /> : <p>Loading replay…</p>;
  if (!matches) return <ErrorAlert error="This replay belongs to a different run." />;
  const original = data.replay.original;
  return (
    <section className="grid gap-3 break-words">
      <div className="flex items-center justify-between gap-2">
        <h3 role="status" className="font-medium">Replay from turn {data.replay.turn} · {data.status.replaceAll("_", " ")}</h3>
        {!active && data.results.some(r => r.metrics.costPending) &&
          <Button variant="outline" size="sm" onClick={() => void reload()}>Refresh costs</Button>}
        {active && <Button variant="outline" size="sm" disabled={cancelling || data.cancelling} onClick={cancel}>
          {cancelling || data.cancelling ? "Cancelling…" : "Cancel replay"}
        </Button>}
      </div>
      <ErrorAlert error={cancelError ?? error ?? data.error} />
      <div className="divide-y border">
        <div className="grid gap-1 p-3">
          <h4 className="font-medium">Original</h4>
          <p className="text-muted-foreground font-mono">{callNames(original.calls)}</p>
          <p className="whitespace-pre-wrap">{original.text || "No reply"}</p>
        </div>
        {data.results.map(trial => {
          const mismatch = trial.replay?.divergence;
          return (
            <div className="grid gap-1 p-3" key={trial.trial}>
              <h4 className="font-medium">
                Trial {trial.trial} · {trial.status.replaceAll("_", " ")} · {trial.metrics.costPending ? "Cost pending" : formatUsdPrecise(trial.metrics.costUsd)}
              </h4>
              {trial.replay && <p className="text-muted-foreground font-mono">{callNames(trial.replay.calls)}</p>}
              {mismatch && <p>Turn {mismatch.turn} had no match. {mismatch.reason} Recorded calls · {callNames(mismatch.expected)}. Trial calls · {callNames(mismatch.actual)}.</p>}
              {trial.error && <p className="text-destructive">{trial.error.message}</p>}
              {trial.outputExcerpt && <p className="whitespace-pre-wrap">{trial.outputExcerpt}</p>}
            </div>
          );
        })}
      </div>
    </section>
  );
}
