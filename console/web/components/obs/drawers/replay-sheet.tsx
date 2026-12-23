import { useState, type FormEvent } from "react";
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
import type { BuiltinSuite } from "@/lib/api";
import { startReplay, useReplayPoints } from "@/lib/client/replay";
import type { SessionDetail } from "@/lib/client/types";
import { modelForDraft } from "@/lib/default-model";
import { openDrawer } from "@/lib/drawers";
import { sameItems } from "@/lib/utils";

const EXTRA_KEYS = ["builtins", "builtinTools", "skills", "tools", "thinkingLevel"];

/**
 * "Replay from a turn": start a finished run over at a turn you pick, with the prompt and tool results it recorded, and
 * see what the agent does now. A trial that asks for a tool result nobody recorded stops there. The replay needs a spend
 * limit, asked for in plain words; it opens as its own drawer, where the comparison lives.
 */
export function ReplaySheet({ session, runId, close }: { session: SessionDetail; runId: string; close: () => void }) {
  const points = useReplayPoints({ session: session.id, run: runId });
  const choices = points.data;
  const [turn, setTurn] = useState("");
  const selected = turn || String(choices?.[0]?.turn ?? "");
  const [replaceInstructions, setReplaceInstructions] = useState(false);
  const [instructions, setInstructions] = useState("");
  const startModel = modelForDraft(session.model);
  const [model, setModel] = useState(startModel);
  const [builtins, setBuiltins] = useState(session.builtins as BuiltinSuite[]);
  const [extra, setExtra] = useState("");
  const [trials, setTrials] = useState("1");
  const [limit, setLimit] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const overrides = {
    ...(replaceInstructions && { instructions }),
    ...(model !== startModel && { model }),
    ...(!sameItems(builtins, session.builtins) && { builtins }),
  };
  const dirty = !!((turn && turn !== String(choices?.[0]?.turn)) || instructions || extra || limit || trials !== "1" || Object.keys(overrides).length);
  const guard = useSheetGuard(dirty, close, "Your replay hasn't started.", { busy });
  const spend = Number(limit);

  async function start(event: FormEvent) {
    event.preventDefault();
    if (busy || !selected) return;
    if (!(spend > 0)) {
      setError("Enter a spend limit above $0, so the replay knows when to stop.");
      document.getElementById("replay-limit")?.focus();
      return;
    }
    if (!Number.isInteger(Number(trials)) || Number(trials) < 1 || Number(trials) > 10) {
      setError("Trials is a whole number from 1 to 10.");
      document.getElementById("replay-trials")?.focus();
      return;
    }
    let options: unknown;
    try { options = JSON.parse(extra.trim() || "{}"); } catch { /* Report the expected shape below. */ }
    if (!options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).some(key => !EXTRA_KEYS.includes(key))) {
      setError("Enter a JSON object with builtins, builtinTools, skills, tools or thinkingLevel.");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const { id } = await startReplay({ session: session.id, run: runId }, {
        turn: Number(selected), overrides: { ...overrides, ...options }, trials: Number(trials), maxSpendUsd: spend,
      });
      guard.release();
      close();
      openDrawer("replay", id);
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
            Starts over at the turn you pick, with the prompt and the tool results this run recorded, on the model
            below. If a trial asks for a result that wasn't recorded, it stops there.
          </SheetDescription>
        </SheetHeader>
        <form noValidate className="flex min-h-0 flex-1 flex-col" onSubmit={start}>
          <SheetBody>
            {points.error ? <ErrorAlert error={points.error} /> : !choices ? <p className="text-muted-foreground">Loading turns…</p> :
              !selected ? <p className="text-muted-foreground">This run has no turn to replay from.</p> : (
              <>
                <div className="grid gap-2">
                  <Label htmlFor="replay-turn">Start at</Label>
                  <Select value={selected} onValueChange={value => setTurn(value)}>
                    <SelectTrigger id="replay-turn" className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {choices.map(point => (
                        <SelectItem key={point.atSeq} value={String(point.turn)}>Turn {point.turn} · after {point.after}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="replay-model">Model</Label>
                  <ModelCombobox id="replay-model" value={model} onChange={setModel} clearable={false} />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="grid gap-2">
                    <Label htmlFor="replay-limit">Spend limit (USD)</Label>
                    <Input type="number" id="replay-limit" step="any" min={0} inputMode="decimal" value={limit}
                      aria-describedby="replay-limit-about" onChange={event => setLimit(event.target.value)} />
                  </div>
                  <div className="grid gap-2">
                    <Label htmlFor="replay-trials">Trials</Label>
                    <Input type="number" id="replay-trials" min={1} max={10} value={trials} onChange={event => setTrials(event.target.value)} />
                  </div>
                  <p id="replay-limit-about" className="text-muted-foreground col-span-2 text-[13px]/5">
                    The most this replay may spend, all trials together. Each trial is a fresh try from the same turn. New
                    model calls are billed; reusing recorded results is free.
                  </p>
                </div>
                <div className="grid gap-2">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="replace-instructions">Replace the recorded instructions</Label>
                    <Switch id="replace-instructions" checked={replaceInstructions} onCheckedChange={setReplaceInstructions} />
                  </div>
                  {replaceInstructions && <Textarea aria-label="Instructions" className="max-h-56" value={instructions}
                    placeholder="Write new instructions, or leave this empty to clear them." onChange={event => setInstructions(event.target.value)} />}
                </div>
                <Disclosure title="Tools and skills" meta={overrides.builtins || extra ? "Changed" : "As recorded"}>
                  <p className="text-muted-foreground">
                    Changing tools rebuilds the list from the agent's current settings, shown below. Only recorded results
                    are available.
                  </p>
                  <ToolPicker value={builtins} onChange={setBuiltins} />
                  <div className="grid gap-2">
                    <Label htmlFor="replay-extra" optional>More changes as JSON</Label>
                    <p className="text-muted-foreground">
                      Replace builtinTools, skills or custom tools, or set thinkingLevel. Setting builtins here replaces the
                      choices above. Use [] to clear a list. Give a custom tool only its name, description and parameters.
                    </p>
                    <Textarea id="replay-extra" className="font-mono" value={extra} onChange={event => setExtra(event.target.value)}
                      spellCheck={false} placeholder='{"builtinTools":["read"],"skills":[],"tools":[]}' />
                  </div>
                </Disclosure>
              </>
            )}
          </SheetBody>
          <ErrorAlert error={error} className="mx-5" />
          <SheetFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => guard.confirm(close)}>Cancel</Button>
            <Button type="submit" disabled={!selected || busy}>{busy ? "Starting…" : "Start replay"}</Button>
          </SheetFooter>
        </form>
        {guard.prompt}
      </SheetContent>
    </Sheet>
  );
}
